"""Answer translation API (CTR-0295, PRP-0274, UDR-0254).

``POST /api/sessions/{thread_id}/translations`` streams one translation as Server-Sent Events
(``delta`` / ``done`` / ``error``) and saves it only when it is complete.
``DELETE /api/sessions/{thread_id}/translations/{message_id}/{translation_id}`` removes one page.
Neither changes ``updated_at``, ``message_count`` or ``messages``.
"""

from collections.abc import AsyncIterator
from datetime import UTC, datetime
import json
import logging
from typing import Any
import uuid

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.agui.keepalive import with_keepalive
from app.auth import verify_api_key
from app.session import translation
from app.session.router import _read_session_or_404, _session_model, _update_session_or_error

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/sessions", tags=["Sessions"])


class TranslateRequest(BaseModel):
    message_id: str
    #: The language's name as the model is told it, for example "Japanese".
    name: str
    #: BCP 47 code of a listed language; empty for a name the user typed.
    lang: str = ""


def _sse(event: dict[str, Any]) -> str:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"


def _language(body: TranslateRequest) -> tuple[str, str]:
    """``(lang key, language name)``; a typed language gets the key ``x:<name>``."""
    name = " ".join(body.name.split())
    if not translation.LANG_NAME.fullmatch(name):
        raise HTTPException(status_code=422, detail="Invalid language name")
    if not body.lang:
        return f"x:{name.casefold()}", name
    if len(body.lang) > 35 or not translation.LANG_CODE.fullmatch(body.lang):
        raise HTTPException(status_code=422, detail="Invalid language code")
    return body.lang, name


def _save_page(thread_id: str, message_id: str, page: dict[str, Any]) -> None:
    """Store a finished page; a page of the same language is replaced in place."""
    refused = ""

    def store(data: dict[str, Any]) -> bool:
        nonlocal refused
        message = translation.find_answer(data, message_id)
        if message is None or translation.source_hash(translation.message_text(message)) != page["source_hash"]:
            refused = "The answer changed while it was being translated. Please try again."
            return False
        pages = translation.pages_of(data, message_id)
        index = next((i for i, p in enumerate(pages) if p.get("lang") == page["lang"]), None)
        if index is not None:
            pages[index] = page
        elif len(pages) >= translation.MAX_PER_MESSAGE:
            refused = f"An answer can have {translation.MAX_PER_MESSAGE} translations. Delete one first."
            return False
        else:
            pages.append(page)
        translation.set_pages(data, message_id, pages)
        return True

    _update_session_or_error(thread_id, store)
    if refused:
        raise translation.TranslationError(refused)


@router.post("/{thread_id}/translations", dependencies=[Depends(verify_api_key)])
async def translate_answer(thread_id: str, body: TranslateRequest) -> StreamingResponse:
    """Translate one stored answer and stream it."""
    from app.agent.temporary import is_temporary

    lang, name = _language(body)
    data = await run_in_threadpool(_read_session_or_404, thread_id)
    message = translation.find_answer(data, body.message_id)
    if message is None:
        raise HTTPException(status_code=404, detail="This answer is not saved, so it cannot be translated")
    text = translation.message_text(message)
    if len(text) > translation.MAX_SOURCE_CHARS:
        raise HTTPException(status_code=413, detail="This answer is too long to translate")
    if not translation.mask(text).has_text():
        raise HTTPException(status_code=422, detail="This answer has no text to translate")
    pages = translation.pages_of(data, body.message_id)
    if len(pages) >= translation.MAX_PER_MESSAGE and all(p.get("lang") != lang for p in pages):
        raise HTTPException(
            status_code=409,
            detail=f"An answer can have {translation.MAX_PER_MESSAGE} translations. Delete one first.",
        )
    model = translation.resolve_model(message, _session_model(data))
    # A temporary chat's id never reaches the ledger (UDR-0136 D9).
    ledger_thread = None if is_temporary(thread_id) else thread_id

    async def events() -> AsyncIterator[str]:
        result = translation.Translated()
        try:
            async for delta in translation.translate(
                text, language=name, model=model, thread_id=ledger_thread, result=result
            ):
                yield _sse({"type": "delta", "text": delta})
            page = {
                "id": uuid.uuid4().hex,
                "lang": lang,
                "name": name,
                "text": result.text,
                "model": model,
                "source_hash": translation.source_hash(text),
                "created_at": datetime.now(UTC).isoformat(),
            }
            await run_in_threadpool(_save_page, thread_id, body.message_id, page)
        except translation.TranslationError as exc:
            yield _sse({"type": "error", "message": str(exc)})
        except HTTPException as exc:
            logger.warning("translation of session %s was not saved: %s", thread_id, exc.detail)
            yield _sse({"type": "error", "message": "The translation could not be saved. Please try again."})
        except Exception:
            logger.exception("translation failed for session %s (model=%s)", thread_id, model)
            yield _sse({"type": "error", "message": "The translation failed. Please try again."})
        else:
            yield _sse({"type": "done", "translation": page})

    return StreamingResponse(
        with_keepalive(events()),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.delete("/{thread_id}/translations/{message_id}/{translation_id}", dependencies=[Depends(verify_api_key)])
def delete_translation(thread_id: str, message_id: str, translation_id: str) -> dict[str, str]:
    """Delete one page. Idempotent: a page that is already gone is not an error."""

    def remove(data: dict[str, Any]) -> bool:
        pages = translation.pages_of(data, message_id)
        kept = [p for p in pages if p["id"] != translation_id]
        if len(kept) == len(pages):
            return False
        translation.set_pages(data, message_id, kept)
        return True

    _update_session_or_error(thread_id, remove)
    return {"status": "deleted", "thread_id": thread_id}
