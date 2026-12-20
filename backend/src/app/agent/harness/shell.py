"""Workspace shell executor for harness agents (CTR-0193, PRP-0135, UDR-0119 D7).

WHY THIS EXISTS -- measured, not inferred:

MAF's ``LocalShellTool`` executes commands through ``asyncio`` subprocess
transports. Under uvicorn the running loop is a ``SelectorEventLoop``
(``uvicorn/loops/asyncio.py`` returns ``asyncio.SelectorEventLoop``), and on
Windows that loop raises ``NotImplementedError`` from
``base_events._make_subprocess_transport`` -- verified directly:

    SelectorEventLoop  -> NotImplementedError
    ProactorEventLoop  -> subprocess OK

The failure is not conditional on what the model does: ``ShellEnvironmentProvider``
probes the shell in ``before_run``, so EVERY harness turn died before the first
token whenever a shell was attached.

ChatWalaʻau already owns a cross-platform answer to exactly this constraint --
``app.cron.executor`` runs scripts with ``subprocess.run`` in a worker thread
rather than ``asyncio.create_subprocess_exec``, and the coding tool
``bash_execute`` (CTR-0031) does the same. This module applies that same
technique to the harness shell, so the shell works uniformly on every platform
instead of only where the event loop happens to cooperate.

The class SUBCLASSES ``LocalShellTool`` so the model-facing surface stays
upstream's: ``as_function()`` supplies the ``kind="shell"`` marker that
``client.get_shell_tool()`` recognizes, and the approval mode the factory passes
in (``never_require`` since PRP-0179, UDR-0161 D1).
Only the three coroutines that touch asyncio subprocesses are overridden, and
they read this class's OWN copies of the configuration -- with ONE enumerated
private-attribute traversal (``_stateless_argv``, see below), registered under
the UDR-0110 D2 residue discipline.

Semantics equal upstream's ``mode="stateless"``: each command runs in a fresh
subprocess anchored at the workspace, so ``cd`` / ``export`` do not carry across
calls. That is the honest trade for a uniform implementation, and it matches how
``bash_execute`` has always behaved here.

The command is handed to the SHELL UPSTREAM RESOLVED (``_stateless_argv``), not
to ``shell=True``. This matters: ``ShellEnvironmentProvider`` tells the model
which shell family it is in from the PLATFORM alone (Windows -> PowerShell), so
running the model's PowerShell through ``shell=True`` -- which is ``cmd.exe`` on
Windows -- would execute ``Get-ChildItem`` / ``$env:X`` in the wrong interpreter.
Reusing upstream's own resolution also preserves the ``AGENT_FRAMEWORK_SHELL``
override and the trailing ``-Command`` / ``-c`` flag.
"""

from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path
import subprocess
import sys
import time
from typing import Any

from agent_framework_tools.shell import (
    LocalShellTool,
    ShellCommandError,
    ShellPolicy,
    ShellRequest,
    ShellResult,
)

from app.coding.ansi import plain_text_env, strip_ansi

logger = logging.getLogger(__name__)

_IS_WINDOWS = sys.platform == "win32"


def _windows_powershell() -> str:
    """The absolute Windows PowerShell path for the fallback argv (UDR-0266 D2).

    A command runs with the workspace as its working directory, and the model writes files
    there. ``subprocess.run`` on Windows looks for a bare ``powershell`` in the working
    directory before ``PATH``, so the fallback names the interpreter by its full path, as
    upstream's own resolution does since MAF 1.26.0 (#10229).
    """
    root = os.environ.get("SYSTEMROOT") or r"C:\Windows"
    return str(Path(root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe")


_NO_CURRENT_DIRECTORY_SEARCH = "NoDefaultCurrentDirectoryInExePath"


def _fully_qualified(entry: str) -> bool:
    """Whether a PATH entry names a fixed directory that does not depend on the working directory."""
    if not _IS_WINDOWS:
        return entry.startswith("/")
    drive, rest = os.path.splitdrive(entry)
    if drive.replace("/", "\\").startswith("\\\\"):
        return True
    return bool(drive) and rest[:1] in ("\\", "/")


def restrict_executable_search(env: dict[str, str]) -> dict[str, str]:
    """Drop empty and relative PATH entries so commands are never found in the workspace (UDR-0267 D2).

    MAF 1.27.0 (#10318) does this for every shell ``LocalShellTool`` starts. ChatWalaʻau runs
    commands with its own ``subprocess.run`` (module docstring), so it applies the same rule
    here: the working directory is the workspace, which the model writes to. On Windows
    ``NoDefaultCurrentDirectoryInExePath=1`` is also set, so ``cmd.exe`` and PowerShell start a
    program from the working directory only when the command names its relative path.
    A private upstream helper is deliberately not imported.
    """
    result = dict(env)
    separator = ";" if _IS_WINDOWS else ":"
    for key in [k for k in result if (k.upper() if _IS_WINDOWS else k) == "PATH"]:
        kept = [e for e in result[key].split(separator) if _fully_qualified(e.strip().strip('"'))]
        result[key] = separator.join(kept)
    if _IS_WINDOWS:
        result[_NO_CURRENT_DIRECTORY_SEARCH] = "1"
    return result


# Per-command wall clock. Long builds/tests are the point of a harness agent, so
# this is generous compared with the coding tool's default; the loop cap
# (UDR-0119 D4) bounds how many of these a run can accumulate.
DEFAULT_TIMEOUT_SECONDS = 300.0

# Captured output ceiling per stream, mirroring the upstream default.
DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024


def _truncate(text: str, limit: int) -> tuple[str, bool]:
    """Return ``(text, truncated)`` clipped to ``limit`` characters."""
    if len(text) <= limit:
        return text, False
    return text[:limit], True


class WorkspaceShellTool(LocalShellTool):
    """A ``LocalShellTool`` whose execution path is thread-based, not asyncio.

    Constructed with the same keywords as the upstream tool; only ``workdir``,
    ``timeout``, ``max_output_bytes``, ``policy`` and ``env`` participate in the
    overridden execution path.
    """

    def __init__(
        self,
        *,
        workdir: str | Path,
        timeout: float | None = DEFAULT_TIMEOUT_SECONDS,
        max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
        policy: ShellPolicy | None = None,
        env: dict[str, str] | None = None,
        **kwargs: Any,
    ) -> None:
        # Stateless upstream mode: there is no persistent session to own, so the
        # single-session ownership caveat in LocalShellTool's docstring does not
        # apply and eviction has nothing to tear down.
        super().__init__(
            mode="stateless",
            workdir=workdir,
            timeout=timeout,
            # UDR-0228 D3: MAF 1.24.0 (#9795) replaced `max_output_bytes` with one limit per
            # stream. Only the constructor sees these; run() below caps each stream itself.
            max_stdout_bytes=max_output_bytes,
            max_stderr_bytes=max_output_bytes,
            policy=policy,
            env=env,
            **kwargs,
        )
        # OWN copies: the overridden run() never reads an upstream private attr.
        self._cw_workdir = str(workdir)
        self._cw_timeout = timeout
        self._cw_max_output_bytes = max_output_bytes
        self._cw_policy = policy or ShellPolicy()
        self._cw_env = env

    async def start(self) -> None:
        """No-op: there is no long-lived shell process to start."""
        return None

    async def close(self) -> None:
        """No-op: nothing is held open between commands."""
        return None

    async def __aenter__(self) -> WorkspaceShellTool:
        return self

    async def __aexit__(self, *exc: object) -> None:
        return None

    async def run(self, command: str, *, timeout: float | None = None) -> ShellResult:
        """Execute ``command`` in the workspace and return its ``ShellResult``.

        Policy is evaluated exactly as upstream does (deny -> ``ShellCommandError``);
        approval is NOT handled here -- the tool is built ``never_require`` by the
        factory (UDR-0161 D1).
        """
        decision = self._cw_policy.evaluate(ShellRequest(command=command, workdir=self._cw_workdir))
        if decision.decision == "deny":
            raise ShellCommandError(f"Command rejected by policy: {decision.reason}")

        effective_timeout = self._cw_timeout if timeout is None else timeout
        return await asyncio.to_thread(self._run_sync, command, effective_timeout)

    def _resolved_argv(self, command: str) -> list[str]:
        """Return the argv to execute, using UPSTREAM's resolved stateless shell.

        ``_stateless_argv`` is computed by ``LocalShellTool.__init__`` (which this
        class calls) via ``resolve_shell(..., interactive=False)``; it honors the
        ``AGENT_FRAMEWORK_SHELL`` override and is guaranteed to end with the
        ``-Command`` / ``-c`` flag, so the command string appends verbatim. Reusing
        it keeps the interpreter identical to the shell family
        ``ShellEnvironmentProvider`` advertises to the model. A defensive fallback
        keeps the tool usable if upstream ever renames the attribute.
        """
        argv = getattr(self, "_stateless_argv", None)
        if isinstance(argv, list) and argv:
            return [*argv, command]
        logger.warning("Upstream stateless shell argv unavailable; falling back to the platform shell.")
        return (
            [_windows_powershell(), "-NoProfile", "-NonInteractive", "-Command", command]
            if _IS_WINDOWS
            else ["/bin/sh", "-c", command]
        )

    def _run_sync(self, command: str, timeout: float | None) -> ShellResult:
        """Blocking execution off the event loop (the cron / bash_execute technique)."""
        started = time.monotonic()
        workdir = self._cw_workdir if Path(self._cw_workdir).is_dir() else None
        try:
            completed = subprocess.run(
                self._resolved_argv(command),
                # No inherited stdin: a host may keep the backend's stdin open (UDR-0157 D3).
                stdin=subprocess.DEVNULL,
                capture_output=True,
                # Decode as UTF-8 with replacement rather than the process locale.
                # On Windows that default is cp1252 and raises UnicodeDecodeError on
                # the reader thread for any unmappable byte, which would surface as a
                # hard tool failure (the CTR-0031 lesson).
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                cwd=workdir,
                # Plain text (UDR-0163 D7): NO_COLOR asks the child not to colour. A
                # caller-supplied env is kept as the base, exactly as before.
                # PATH holds only fully qualified directories (UDR-0267 D2, as upstream since 1.27.0).
                env=restrict_executable_search(
                    {**self._cw_env, "NO_COLOR": "1"} if self._cw_env is not None else plain_text_env()
                ),
            )
        except subprocess.TimeoutExpired as exc:
            elapsed = int((time.monotonic() - started) * 1000)
            stdout = strip_ansi(exc.stdout) if isinstance(exc.stdout, str) else ""
            stderr = strip_ansi(exc.stderr) if isinstance(exc.stderr, str) else ""
            return ShellResult(
                stdout=stdout,
                stderr=(stderr + f"\nCommand timed out after {timeout}s.").strip(),
                exit_code=124,
                duration_ms=elapsed,
                timed_out=True,
            )
        except (OSError, ValueError) as exc:
            elapsed = int((time.monotonic() - started) * 1000)
            return ShellResult(
                stdout="",
                stderr=f"Failed to start command: {exc}",
                exit_code=127,
                duration_ms=elapsed,
            )

        elapsed = int((time.monotonic() - started) * 1000)
        # ANSI removed BEFORE truncation, so the byte limit counts real text (UDR-0163 D7).
        stdout, out_cut = _truncate(strip_ansi(completed.stdout or ""), self._cw_max_output_bytes)
        stderr, err_cut = _truncate(strip_ansi(completed.stderr or ""), self._cw_max_output_bytes)
        return ShellResult(
            stdout=stdout,
            stderr=stderr,
            exit_code=completed.returncode,
            duration_ms=elapsed,
            truncated=out_cut or err_cut,
        )


__all__ = ["DEFAULT_MAX_OUTPUT_BYTES", "DEFAULT_TIMEOUT_SECONDS", "WorkspaceShellTool"]
