"""Ontology Management REST API (CTR-0171, PRP-0105, UDR-0084).

    GET    /api/ontology/catalog            -- list the catalog (also the SPA probe)
    POST   /api/ontology/catalog            -- create an ontology (name + description)
    PATCH  /api/ontology/catalog/{id}       -- rename (name and/or description), SHACL block
    PUT    /api/ontology/catalog/order      -- reorder the catalog (PRP-0213, UDR-0195 D8)
    DELETE /api/ontology/catalog/{id}       -- delete (backup-then-remove)
    POST   /api/ontology/import             -- import Turtle / TriG / N-Triples / N-Quads /
                                               RDF-XML / JSON-LD (UDR-0182 D6)
    GET    /api/ontology/{id}               -- the JSON projection (CTR-0169 v3)
    PUT    /api/ontology/{id}               -- save the projection (backup + atomic)
    POST   /api/ontology/{id}/statements    -- explicit statement operations (UDR-0182 D9)
    POST   /api/ontology/{id}/parse         -- a file's projection for a merge; writes
                                               nothing (PRP-0213, UDR-0195 D2)
    POST   /api/ontology/{id}/table/inspect -- a CSV / TSV file's columns, rows and a
                                               suggested mapping; writes nothing (PRP-0217)
    POST   /api/ontology/{id}/table/preview -- convert + SHACL + row attribution; writes
                                               nothing (UDR-0199 D2, D6-D9)
    GET    /api/ontology/{id}/table/mappings          -- the saved table mappings (D4)
    PUT    /api/ontology/{id}/table/mappings/{name}   -- save one named mapping
    DELETE /api/ontology/{id}/table/mappings/{name}   -- remove one named mapping
    GET    /api/ontology/{id}/export        -- download (?format=; lossy formats refused, D7)
    POST   /api/ontology/{id}/query         -- read-only SPARQL (SELECT/CONSTRUCT/ASK), scoped,
                                               with an entailment mode (UDR-0191 D1)
    POST   /api/ontology/{id}/nl-query      -- natural language -> SPARQL -> execute, scoped
    GET    /api/ontology/{id}/history       -- versions, newest first (UDR-0184 D2)
    GET    /api/ontology/{id}/history/{version}/diff     -- statement diff (D4)
    GET    /api/ontology/{id}/history/{version}/file     -- download a version
    POST   /api/ontology/{id}/history/{version}/restore  -- restore a version (D5)
    GET    /api/ontology/trash              -- deleted ontologies (D6)
    POST   /api/ontology/trash/{id}/restore -- restore a deleted ontology under its id
    GET    /api/ontology/import-map         -- the owl:imports mapping table (UDR-0189 D3)
    PUT    /api/ontology/import-map         -- replace the mapping table
    GET    /api/ontology/{id}/imports       -- imports, their resolution, imported vocabulary (D6)
    GET    /api/ontology/{id}/importers     -- the ontologies that import this one (D9)
    GET    /api/ontology/{id}/entailment    -- the stored entailment results' state per mode
                                               (UDR-0193 D12)
    GET    /api/ontology/{id}/entailment/findings   -- OWL 2 RL inconsistencies (D13)
    GET    /api/ontology/{id}/entailment/statements -- inferred statements for the views (D17)
    POST   /api/ontology/{id}/explain       -- why a statement is inferred / an
                                               inconsistency holds (D14 / D15)
    GET    /api/ontology/{id}/shacl         -- SHACL validation state and result groups
                                               (PRP-0212, UDR-0194 D9)
    GET    /api/ontology/{id}/shacl/results -- the stored SHACL results, filtered and paged

PATCH /catalog/{id} also takes the ``shacl`` block (UDR-0194 D1). With strict mode on,
PUT /{id} and POST /{id}/statements refuse a version with SHACL violations (422
``shacl_violations``) unless ``shacl_override`` is true (D13).

Every endpoint depends on ``verify_api_key`` (CTR-0083; loopback bypass) --
the mutations and the query POSTs are gated per invariant 7, the GETs follow
the read convention. The whole surface returns 404 unless ONTOLOGY_ENABLED so
the SPA can gate its launcher icon by probing the catalog (UDR-0084 D12).

The frontend never parses RDF: GET/PUT carry the CTR-0169 v2 statement-complete
projection and this module delegates the codec to ``app.ontology.vocabulary``
(UDR-0084 D6, UDR-0180 D2). Import is validate-then-commit (full pyoxigraph parse +
the ONTOLOGY_MAX_FILE_BYTES cap) and stores canonical Turtle WITH the source's
prefixes / base / VERSION (UDR-0084 D10, UDR-0180 D6). GET returns a ``revision``
(SHA-256 of the stored file); a PUT carrying a different one is refused with 409
``stale_revision`` before anything is written (UDR-0180 D8).

Searches run in worker processes with time limits (CTR-0171 v11, UDR-0193 D3-D6:
422 ``query_timeout``, 503 ``query_worker_failed``; a caller that disconnects stops its
search). Parsing, loading, serializing and writing run in worker threads, never on
the event loop; every "check revision -> read -> apply -> write" holds the
ontology's write lock (CTR-0170 v4 / CTR-0171 v6, UDR-0183 D4). ``POST /statements``
with ``on_stale: "rebase"`` applies a request made against an older revision to the
current file, refusing it with 409 ``stale_conflict`` when it touches statements
that are gone (D5); fresh blank-node labels are renamed on every save (D6).
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Literal

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field

from app.auth import verify_api_key
from app.core.config import settings
from app.ontology import entailment, formats, history, imports, namespaces, nl, store, workers
from app.ontology.operations import StaleConflict, StatementNotFound, apply_operations
from app.ontology.vocabulary import (
    PROJECTION_VERSION,
    ProjectionError,
    RemoteContextError,
    import_document,
    is_named,
    new_document_turtle,
    projection_to_text,
    read_dataset,
    turtle_to_projection,
    write_document,
)

if TYPE_CHECKING:
    from collections.abc import Callable

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/ontology", tags=["Ontology"])

# CTR-0169 v1 body keys: refused by PUT (422 legacy_projection) rather than ignored.
_LEGACY_PROJECTION_KEYS = frozenset({"entities", "relationships", "extra_turtle"})


class _ImportRejected(ValueError):
    """No supported format could parse the upload (422; nothing is written)."""


def _require_enabled() -> None:
    if not settings.ontology_enabled:
        raise HTTPException(status_code=404, detail={"error": "ontology_disabled"})


def _entry_or_404(ontology_id: str) -> dict[str, str]:
    entry = store.get_entry(ontology_id)
    if entry is None:
        raise HTTPException(status_code=404, detail={"error": "ontology_not_found"})
    return entry


class OntologyCreate(BaseModel):
    name: str = Field(default="", max_length=200)
    # The catalog description is the disambiguation key the agent tool uses to
    # pick the right ontology (UDR-0084 D3) -- encourage a meaningful one.
    description: str = Field(default="", max_length=2000)
    # PRP-0218 (UDR-0200 D4 / D5): one of them, or neither (decided once, then fixed).
    short_name: str | None = Field(default=None, max_length=200)
    ontology_iri: str | None = Field(default=None, max_length=400)


class OntologyRename(BaseModel):
    # At least one of name/description/shacl must be present (validated in the handler).
    name: str | None = Field(default=None, max_length=200)
    description: str | None = Field(default=None, max_length=2000)
    # PRP-0212 (UDR-0194 D1): the SHACL validation block; null removes it.
    shacl: dict[str, Any] | None = None
    # PRP-0218 (UDR-0200 D6): {short_name} or {ontology_iri}, ONCE for an entry without one.
    namespace: dict[str, Any] | None = None


class QueryRequest(BaseModel):
    sparql: str = Field(min_length=1, max_length=20000)
    # "all" (default: the canvas default, PRP-0200 Q4), "default", or one graph as
    # Term JSON (iri / bnode) -- UDR-0182 D4.
    scope: Any = None
    # Include the owl:imports closure (UDR-0189 D5); omitted = the App Settings default.
    imports: bool | None = None
    # PRP-0209 / UDR-0191 D1, PRP-0210: "simple" (omitted), "rdfs" or "owl-rl".
    entailment: str | None = Field(default=None, max_length=32)


class NlQueryRequest(BaseModel):
    question: str = Field(min_length=1, max_length=4000)
    scope: Any = None
    imports: bool | None = None
    entailment: str | None = Field(default=None, max_length=32)


class ImportMapEntry(BaseModel):
    iri: str = Field(min_length=1, max_length=4000)
    ontology_id: str = Field(min_length=1, max_length=64)


class ImportMapSave(BaseModel):
    entries: list[ImportMapEntry] = Field(default_factory=list, max_length=1000)


class StatementOperations(BaseModel):
    """``POST /{id}/statements`` (UDR-0182 D9): ordered operations against a revision."""

    revision: str = Field(min_length=1)
    operations: list[Any] = Field(default_factory=list)
    # "rebase": a request made against an older revision is applied to the current
    # file when it still fits (UDR-0183 D5); "refuse" (default) keeps 409 stale_revision.
    on_stale: Literal["refuse", "rebase"] = "refuse"
    # Blank-node labels this client created; renamed when the file uses them (D6).
    fresh_blank_nodes: list[str] = Field(default_factory=list)
    # PRP-0212 (UDR-0194 D13): save although strict mode finds SHACL violations.
    shacl_override: bool = False


class ProjectionSave(BaseModel):
    """The CTR-0169 v2 / v3 projection as saved by the editor (full state, UDR-0180 D8)."""

    # Unknown keys are kept so a v1-shaped body (entities / relationships /
    # extra_turtle) can be REFUSED instead of silently saving an empty ontology.
    model_config = ConfigDict(extra="allow")

    document: dict[str, Any] = Field(default_factory=dict)
    resources: list[dict[str, Any]] = Field(default_factory=list)
    # The revision the editor loaded; a mismatch refuses the save (409 stale_revision).
    revision: str | None = None
    # 3 = the client knows statement graphs (``g``); required on a dataset (UDR-0182 D2).
    projection_version: int | None = None
    # PRP-0212 (UDR-0194 D13): save although strict mode finds SHACL violations.
    shacl_override: bool = False


_STALE_REVISION = {
    "error": "stale_revision",
    "message": "The ontology was changed after you opened it. Reload it to see the latest version.",
}


def _check_revision(ontology_id: str, revision: str | None) -> None:
    """409 ``stale_revision`` when ``revision`` is not the stored file's (UDR-0180 D8).

    Callers hold ``store.write_lock(ontology_id)`` up to their write (UDR-0183 D4).
    """
    if revision is None:
        return
    current = store.revision_of(store.read_ontology_bytes(ontology_id) or b"")
    if revision != current:
        raise HTTPException(status_code=409, detail=_STALE_REVISION)


def _scope_or_422(value: Any) -> Any:
    try:
        return store.parse_scope(value)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail={"error": "invalid_scope", "message": str(exc)}) from exc


def _entailment_or_422(value: Any) -> str:
    try:
        return entailment.parse_mode(value)
    except entailment.EntailmentError as exc:
        raise HTTPException(status_code=422, detail=exc.detail) from exc


def _search_error(exc: Exception) -> HTTPException | None:
    """The HTTP answer of a search lane failure (UDR-0193 D4-D6), None when not one of them."""
    if isinstance(exc, workers.QueryTimeout):
        return HTTPException(status_code=422, detail=exc.detail)
    if isinstance(exc, workers.QueryStopped):
        return HTTPException(status_code=422, detail={"error": "query_stopped", "message": "The search was stopped."})
    if isinstance(exc, workers.WorkerFailed):
        return HTTPException(status_code=503, detail={"error": "query_worker_failed", "message": str(exc)})
    if isinstance(exc, entailment.EntailmentError):
        return HTTPException(status_code=422, detail=exc.detail)
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail={"error": "ontology_not_found"})
    return None


def _strict_check(ontology_id: str, text: str, dataset: bool, override: bool) -> dict[str, Any] | None:
    """Strict mode (PRP-0212, UDR-0194 D13): validate the text before it is written.

    Runs under the caller's write lock, in a search worker, bounded by
    ``ontology_shacl_strict_timeout_seconds``. Violations without ``override`` raise 422
    ``shacl_violations`` (nothing is written). A check that does not finish lets the
    save through (operator Q5): the answer says so. None = strict mode is off.
    """
    config = store.shacl_config(store.get_entry(ontology_id))
    if config is None or not config.get("strict"):
        return None
    setting = "ontology_shacl_strict_timeout_seconds"
    limit = max(0, int(settings.ontology_shacl_strict_timeout_seconds)) or None
    payload = {"ontology_id": ontology_id, "text": text, "dataset": dataset}
    try:
        outcome = workers.run_blocking("shacl_candidate", payload, timeout=limit)
    except workers.QueryTimeout:
        return {
            "checked": False,
            "reason": "timeout",
            "message": f"The SHACL check did not finish within {limit} s (App Settings: {setting}); saved without it.",
        }
    except Exception as exc:
        logger.warning("strict SHACL check of %s failed", ontology_id, exc_info=True)
        return {"checked": False, "reason": "failed", "message": f"The SHACL check failed ({exc}); saved without it."}
    if not outcome.get("checked"):
        reason = outcome.get("reason") or "unchecked"
        why = outcome.get("message") or reason
        return {
            "checked": False,
            "reason": reason,
            "message": f"The SHACL check could not run ({why}); saved without it.",
        }
    count = int(outcome.get("violation_count") or 0)
    if count and not override:
        raise HTTPException(
            status_code=422,
            detail={
                "error": "shacl_violations",
                "count": count,
                "results": outcome.get("violations") or [],
                "message": (
                    f"This version has {count} SHACL violation(s), and strict mode is on for this "
                    "ontology. Nothing was saved. Fix them, or save anyway."
                ),
            },
        )
    return {"checked": True, "violations": count, "overridden": bool(count and override)}


def _save(ontology_id: str, text: str, dataset: bool, entry: dict[str, Any] | None = None) -> str | None:
    """Write through the store (backup + atomic; ``.ttl`` / ``.trig`` switch, UDR-0182 D3).

    ``entry`` adds to the history log line (kind, counts; UDR-0184 D1).
    """
    try:
        return store.save_ontology_text(ontology_id, text, dataset=dataset, history=entry)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except OSError as exc:
        logger.warning("ontology save failed: %s", ontology_id, exc_info=True)
        raise HTTPException(status_code=500, detail=f"Could not save the ontology: {exc}") from exc


# ---- IRI namespaces (PRP-0218, UDR-0200) ------------------------------------------


def _namespace_error(exc: namespaces.NamespaceError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=exc.detail)


def _iri_base() -> str:
    """The ``ontology_iri_base`` App Setting in force (an invalid value -> the default, D1)."""
    return namespaces.current_base(settings.ontology_iri_base)


def _decider(short_name: Any, ontology_iri: Any) -> Callable[[str], dict[str, Any] | None]:
    """Check the request now (422 before any write) and give the per-id block factory (D4)."""
    base = _iri_base()
    try:
        namespaces.decide("ont_000000000000", short_name=short_name, ontology_iri=ontology_iri, base=base)
    except namespaces.NamespaceError as exc:
        raise _namespace_error(exc) from exc
    decided: dict[str, dict[str, Any] | None] = {}

    def block_for(entry_id: str) -> dict[str, Any] | None:
        if entry_id not in decided:
            decided[entry_id] = namespaces.decide(entry_id, short_name=short_name, ontology_iri=ontology_iri, base=base)
        return decided[entry_id]

    return block_for


def _parse_base(ns: namespaces.Namespace) -> str:
    """The base for relative IRIs of an uploaded file (UDR-0181 D6, UDR-0200 D8)."""
    return ns.ontology if ns.fixed else ns.vocabulary


def _with_iri(entry: dict[str, Any]) -> dict[str, Any]:
    """An entry plus ``base_iri`` (the vocabulary namespace, unchanged meaning) and ``iri`` (D10)."""
    ns = store.namespace_of(entry["id"], entry)
    return {**entry, "base_iri": ns.vocabulary, "iri": ns.to_json()}


@router.get("/catalog", dependencies=[Depends(verify_api_key)])
async def list_catalog() -> dict:
    """List the ontology catalog. 404 when the feature is disabled (SPA probe)."""
    _require_enabled()
    base = _iri_base()
    return {
        "ontologies": store.read_catalog(),
        # PRP-0218 (UDR-0200 D10): the New ontology dialog previews the IRIs from these.
        "iri_base": base,
        "iri_base_is_default": namespaces.is_default_base(base),
    }


@router.post("/catalog", dependencies=[Depends(verify_api_key)])
async def create_ontology(body: OntologyCreate) -> dict:
    """Create a new, empty ontology (consumes CTR-0083)."""
    _require_enabled()
    block_for = _decider(body.short_name, body.ontology_iri)

    def initial(entry_id: str) -> str:
        ns = namespaces.of(entry_id, block_for(entry_id))
        if not ns.fixed:
            return new_document_turtle(ns.vocabulary)
        return new_document_turtle(ns.vocabulary, ontology_iri=ns.ontology, data_namespace=ns.individuals)

    try:
        entry = store.create_ontology(body.name, body.description, initial_turtle=initial, namespace=block_for)
    except namespaces.NamespaceError as exc:
        raise _namespace_error(exc) from exc
    return _with_iri(entry)


@router.patch("/catalog/{ontology_id}", dependencies=[Depends(verify_api_key)])
async def rename_ontology(ontology_id: str, body: OntologyRename) -> dict:
    """Rename a catalog item's name and/or description (consumes CTR-0083).

    Additive catalog CRUD gap fill (PRP-0116): the id and the graph projection
    are UNCHANGED -- only the catalog entry's name/description move. It is a
    mutating endpoint and consumes CTR-0083 (invariant 7).
    """
    _require_enabled()
    shacl_given = "shacl" in body.model_fields_set
    if body.name is None and body.description is None and not shacl_given and body.namespace is None:
        raise HTTPException(status_code=422, detail="Provide name, description, shacl and/or namespace")
    _entry_or_404(ontology_id)
    block = _shacl_block_or_422(ontology_id, body.shacl) if shacl_given else None
    entry: dict[str, Any] | None = None
    if body.namespace is not None:
        # PRP-0218 (UDR-0200 D6): once, for an entry without one; statements are not rewritten.
        entry = await _set_namespace(ontology_id, body.namespace)
    if body.name is not None or body.description is not None:
        entry = store.rename_ontology(ontology_id, name=body.name, description=body.description)
        if entry is None:  # raced with a delete
            raise HTTPException(status_code=404, detail={"error": "ontology_not_found"})
    if shacl_given:
        entry = await run_in_threadpool(store.set_shacl, ontology_id, block)
        if entry is None:
            raise HTTPException(status_code=404, detail={"error": "ontology_not_found"})
    assert entry is not None
    return _with_iri(entry)


async def _set_namespace(ontology_id: str, raw: dict[str, Any]) -> dict[str, Any]:
    unknown = sorted(set(raw) - {"short_name", "ontology_iri"})
    if unknown:
        raise HTTPException(
            status_code=422,
            detail={"error": "invalid_namespace", "message": f"Unknown field(s): {', '.join(unknown)}."},
        )
    try:
        decided = namespaces.decide(
            ontology_id, short_name=raw.get("short_name"), ontology_iri=raw.get("ontology_iri"), base=_iri_base()
        )
        if decided is None:
            raise namespaces.NamespaceError(
                "invalid_namespace",
                "Give a short name (with an IRI base of your own in App Settings) or a full ontology IRI.",
            )
        entry = await run_in_threadpool(store.set_namespace, ontology_id, decided)
    except namespaces.NamespaceError as exc:
        raise _namespace_error(exc) from exc
    if entry is None:
        raise HTTPException(status_code=404, detail={"error": "ontology_not_found"})
    return entry


class CatalogOrder(BaseModel):
    # The catalog ids in the wanted order (UDR-0195 D8); unknown ids are ignored.
    ids: list[str] = Field(max_length=10_000)


@router.put("/catalog/order", dependencies=[Depends(verify_api_key)])
async def reorder_catalog(body: CatalogOrder) -> dict:
    """Reorder the catalog (PRP-0213, UDR-0195 D7 / D8): the list order IS the order.

    Idempotent bulk set: unknown ids are ignored, catalog ids missing from ``ids`` are
    appended in their prior relative order.
    """
    _require_enabled()
    entries = await run_in_threadpool(store.reorder_catalog, body.ids)
    return {"ontologies": entries}


def _shacl_block_or_422(ontology_id: str, raw: dict[str, Any] | None) -> dict[str, Any] | None:
    """The PATCH ``shacl`` block, checked strictly (the reader is tolerant; UDR-0194 D1)."""

    def refuse(message: str) -> HTTPException:
        return HTTPException(status_code=422, detail={"error": "invalid_shacl", "message": message})

    if raw is None:
        return None
    allowed = {"shapes_graphs", "shapes_ontologies", "inference", "strict"}
    unknown = sorted(set(raw) - allowed)
    if unknown:
        raise refuse(f"Unknown field(s): {', '.join(unknown)}.")
    graphs = raw.get("shapes_graphs") or []
    ontologies = raw.get("shapes_ontologies") or []
    if not isinstance(graphs, list) or not isinstance(ontologies, list):
        raise refuse("shapes_graphs and shapes_ontologies are lists.")
    normalized = store.normalize_shacl(raw, ontology_id) or {}
    for item in graphs:
        text = str(item or "").strip().removeprefix("<").removesuffix(">")
        if text not in normalized.get("shapes_graphs", []):
            raise refuse(f"Not a graph IRI: {item!r}.")
    if len(graphs) > store.MAX_SHAPES_GRAPHS:
        raise refuse(f"At most {store.MAX_SHAPES_GRAPHS} shapes graphs.")
    if len(ontologies) > store.MAX_SHAPES_ONTOLOGIES:
        raise refuse(f"At most {store.MAX_SHAPES_ONTOLOGIES} shapes ontologies.")
    for item in ontologies:
        if item == ontology_id:
            raise refuse("An ontology cannot be its own shapes ontology; declare a shapes graph instead.")
        if store.get_entry(str(item)) is None:
            raise refuse(f"Unknown ontology: {item!r}.")
    inference = raw.get("inference", "none")
    if inference not in store.SHACL_INFERENCE:
        raise refuse(f"inference is one of {', '.join(store.SHACL_INFERENCE)}.")
    if "strict" in raw and not isinstance(raw["strict"], bool):
        raise refuse("strict is true or false.")
    return normalized


@router.delete("/catalog/{ontology_id}", dependencies=[Depends(verify_api_key)])
async def delete_ontology(ontology_id: str) -> dict:
    """Delete an ontology: backup-then-remove + catalog entry removal (UDR-0084 D10)."""
    _require_enabled()
    _entry_or_404(ontology_id)
    await run_in_threadpool(store.delete_ontology, ontology_id)
    return {"deleted": True, "id": ontology_id}


def _parse_upload(data: bytes, filename: str, base_iri: str) -> tuple[str, int, bool, str]:
    """Parse an upload with the import's parsers: (text, quad count, is a dataset, format).

    Tries the formats the file name suggests (UDR-0182 D6); relative IRIs of a source
    without a declared base resolve against ``base_iri`` (UDR-0181 D6). Raises
    ``_ImportRejected`` when no format reads it and ``RemoteContextError`` for a remote
    JSON-LD context (never fetched). Writes nothing.
    """
    import pyoxigraph as ox

    errors: list[str] = []
    for fmt in formats.import_formats(filename):
        try:
            text, quad_count, dataset = import_document(
                data, fmt, rdfxml=fmt == ox.RdfFormat.RDF_XML, base_iri=base_iri
            )
        except RemoteContextError:
            raise
        except Exception as exc:  # syntax error for this format -- try the next
            errors.append(f"{fmt}: {exc}")
            continue
        return text, quad_count, dataset, str(fmt)
    raise _ImportRejected(f"Not a valid RDF document. {' / '.join(errors[:1])}")


@router.post("/import", dependencies=[Depends(verify_api_key)])
async def import_ontology(
    file: UploadFile = File(...),
    name: str = Form(default=""),
    description: str = Form(default=""),
    short_name: str = Form(default=""),
    ontology_iri: str = Form(default=""),
) -> dict:
    """Import an RDF file in any supported format (validate-then-commit).

    The upload is fully parsed with pyoxigraph BEFORE anything is written, then
    stored as canonical Turtle -- or TriG when it holds a named graph -- under a NEW
    catalog id (UDR-0084 D10 / IMPORT-1, UDR-0182 D3 / D6), keeping the source's
    prefixes / base / VERSION (UDR-0180 D6). Parsing goes through
    ``pyoxigraph.parse`` (never a Store), so lexical forms stay exact. A remote
    JSON-LD ``@context`` is refused (422 ``remote_context_unsupported``), never fetched.
    """
    _require_enabled()
    data = await file.read()
    if len(data) > settings.ontology_max_file_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"File is {len(data)} bytes but the limit is {settings.ontology_max_file_bytes} bytes",
        )

    counted: list[int] = []
    datasets: list[bool] = []
    block_for = _decider(short_name, ontology_iri)

    def convert(entry_id: str) -> str:
        # Relative IRIs of a source without a declared base resolve against the new
        # ontology's own base (UDR-0181 D6; its ontology IRI when it has a stored
        # namespace, UDR-0200 D8). Runs before anything is written: a failure here
        # leaves no file and no catalog entry.
        base = _parse_base(namespaces.of(entry_id, block_for(entry_id)))
        text, quad_count, dataset, _ = _parse_upload(data, file.filename or "", base)
        counted.append(quad_count)
        datasets.append(dataset)
        return text

    display_name = name.strip() or (file.filename or "").rsplit(".", 1)[0] or "Imported ontology"
    try:
        entry = await run_in_threadpool(
            store.create_ontology,
            display_name,
            description,
            initial_turtle=convert,
            dataset=lambda: datasets[0],
            history_kind="import",
            namespace=block_for,
        )
    except namespaces.NamespaceError as exc:
        raise _namespace_error(exc) from exc
    except _ImportRejected as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RemoteContextError as exc:
        raise HTTPException(
            status_code=422,
            detail={"error": "remote_context_unsupported", "url": exc.url, "message": str(exc)},
        ) from exc
    logger.info("ontology imported: %s (%d statements)", entry["id"], counted[0])
    return {**_with_iri(entry), "triple_count": counted[0]}


@router.post("/{ontology_id}/parse", dependencies=[Depends(verify_api_key)])
async def parse_file(ontology_id: str, file: UploadFile = File(...)) -> dict:
    """Parse a file for a merge into this ontology; NOTHING is written (PRP-0213, UDR-0195 D2).

    The upload's parsers and guards (size limit 413, format detection, a remote JSON-LD
    ``@context`` refused with 422 ``remote_context_unsupported``); relative IRIs resolve
    against THIS ontology's base. Returns the CTR-0169 v3 projection of the file plus
    ``dataset``, ``format`` and ``statement_count``. It writes nothing.
    """
    _require_enabled()
    _entry_or_404(ontology_id)
    data = await file.read()
    if len(data) > settings.ontology_max_file_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"File is {len(data)} bytes but the limit is {settings.ontology_max_file_bytes} bytes",
        )

    def work() -> dict[str, Any]:
        base = _parse_base(store.namespace_of(ontology_id))
        text, _, dataset, fmt = _parse_upload(data, file.filename or "", base)
        projection = turtle_to_projection(text.encode("utf-8"))
        return {
            **projection,
            "dataset": dataset,
            "format": fmt,
            "statement_count": projection["quad_count"],
        }

    try:
        return await run_in_threadpool(work)
    except _ImportRejected as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RemoteContextError as exc:
        raise HTTPException(
            status_code=422,
            detail={"error": "remote_context_unsupported", "url": exc.url, "message": str(exc)},
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"Not a valid RDF document. {exc}") from exc


# ---- Table import (CTR-0171 v14, CTR-0247, PRP-0217 / UDR-0199) ----------------------


async def _read_table_upload(file: UploadFile) -> bytes:
    data = await file.read()
    if len(data) > settings.ontology_max_file_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"File is {len(data)} bytes but the limit is {settings.ontology_max_file_bytes} bytes",
        )
    return data


def _table_error(exc: Exception) -> HTTPException | None:
    from app.ontology import tables

    if isinstance(exc, tables.TableError):
        status = 409 if exc.code == "stale_revision" else 422
        return HTTPException(status_code=status, detail=exc.detail)
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail={"error": "ontology_not_found"})
    return None


def _table_max_rows() -> int:
    return max(1, int(settings.ontology_table_max_rows))


@router.post("/{ontology_id}/table/inspect", dependencies=[Depends(verify_api_key)])
async def inspect_table(
    ontology_id: str,
    file: UploadFile = File(...),
    encoding: str = Form(default="auto"),
    delimiter: str = Form(default="auto"),
    header_row: int = Form(default=1),
    class_iri: str = Form(default="", alias="class"),
) -> dict:
    """Read a CSV / TSV file: encoding, delimiter, columns, row count, first rows, and a
    suggested mapping for ``class`` (UDR-0199 D4 / D5). Writes nothing."""
    from app.ontology import tables

    _require_enabled()
    _entry_or_404(ontology_id)
    data = await _read_table_upload(file)
    try:
        return await run_in_threadpool(
            tables.inspect,
            ontology_id,
            data,
            file.filename or "",
            encoding=encoding,
            delimiter=delimiter,
            header_row=header_row,
            class_iri=class_iri.strip() or None,
            max_rows=_table_max_rows(),
        )
    except Exception as exc:
        mapped = _table_error(exc)
        if mapped is not None:
            raise mapped from exc
        raise


@router.post("/{ontology_id}/table/preview", dependencies=[Depends(verify_api_key)])
async def preview_table(
    ontology_id: str,
    file: UploadFile = File(...),
    mapping: str = Form(...),
    revision: str = Form(default=""),
) -> dict:
    """Convert a table with a mapping, validate the stored model plus the rows with the
    ontology's SHACL configuration and trace every result to its rows (UDR-0199 D6-D9).

    Writes nothing (D2). 409 ``stale_revision`` when ``revision`` is
    not the stored one. A validation that does not finish (time limit) answers the
    conversion with ``shacl.checked = false`` (D9: importing then needs an explicit choice).
    """
    import json

    from app.ontology import tables

    _require_enabled()
    _entry_or_404(ontology_id)
    data = await _read_table_upload(file)
    try:
        mapping_raw = json.loads(mapping)
    except ValueError as exc:
        raise HTTPException(
            status_code=422, detail={"error": "invalid_mapping", "message": f"The mapping is not JSON: {exc}"}
        ) from exc
    payload = {
        "ontology_id": ontology_id,
        "data": data,
        "filename": file.filename or "",
        "mapping": mapping_raw,
        "revision": revision.strip() or None,
        "max_rows": _table_max_rows(),
    }
    setting = "ontology_shacl_build_timeout_seconds"
    limit = max(0, int(settings.ontology_shacl_build_timeout_seconds)) or None
    try:
        return await run_in_threadpool(workers.run_blocking, "table_preview", payload, timeout=limit)
    except workers.QueryTimeout:
        unchecked = {
            "checked": False,
            "reason": "timeout",
            "message": f"The SHACL check did not finish within {limit} s (App Settings: {setting}).",
        }
    except Exception as exc:
        mapped = _table_error(exc) or _search_error(exc)
        if mapped is not None:
            raise mapped from exc
        raise
    try:
        return await run_in_threadpool(
            tables.preview,
            ontology_id,
            data,
            payload["filename"],
            mapping_raw,
            payload["revision"],
            max_rows=payload["max_rows"],
            validate=False,
            unchecked=unchecked,
        )
    except Exception as exc:
        mapped = _table_error(exc)
        if mapped is not None:
            raise mapped from exc
        raise


@router.get("/{ontology_id}/table/mappings", dependencies=[Depends(verify_api_key)])
async def list_table_mappings(ontology_id: str) -> dict:
    """The saved table mappings of the ontology (UDR-0199 D4)."""
    _require_enabled()
    _entry_or_404(ontology_id)
    return {"mappings": await run_in_threadpool(store.read_mappings, ontology_id)}


@router.put("/{ontology_id}/table/mappings/{name}", dependencies=[Depends(verify_api_key)])
async def save_table_mapping(ontology_id: str, name: str, body: dict[str, Any]) -> dict:
    """Save or replace one named mapping (validated against CTR-0247)."""
    from app.ontology import tables

    _require_enabled()
    _entry_or_404(ontology_id)
    try:
        mapping = tables.validate_mapping({**body, "name": name}, require_name=True)
    except tables.TableError as exc:
        raise HTTPException(status_code=422, detail=exc.detail) from exc
    return await run_in_threadpool(store.save_mapping, ontology_id, mapping)


@router.delete("/{ontology_id}/table/mappings/{name}", dependencies=[Depends(verify_api_key)])
async def delete_table_mapping(ontology_id: str, name: str) -> dict:
    """Remove one named mapping; 404 when there is none."""
    _require_enabled()
    _entry_or_404(ontology_id)
    if not await run_in_threadpool(store.delete_mapping, ontology_id, name):
        raise HTTPException(status_code=404, detail={"error": "mapping_not_found"})
    return {"deleted": name}


# ---- History and trash (CTR-0171 v7, UDR-0184) ---------------------------------


class RestoreRequest(BaseModel):
    # The revision the editor shows; a different current file refuses the restore (409).
    revision: str = Field(min_length=1)


def _version_or_404(fn: Any, *args: Any, **kwargs: Any) -> Any:
    try:
        return fn(*args, **kwargs)
    except history.VersionNotFound as exc:
        raise HTTPException(status_code=404, detail={"error": "version_not_found"}) from exc


def _parse_backup(data: bytes) -> tuple[str, bool]:
    """A version's text and whether it is a dataset; 422 when it is not valid RDF."""
    try:
        quads, _ = read_dataset(data) if data.strip() else ([], {})
    except ValueError as exc:
        raise HTTPException(
            status_code=422, detail={"error": "invalid_version", "message": f"Not a valid RDF document: {exc}"}
        ) from exc
    return data.decode("utf-8"), any(is_named(q) for q in quads)


@router.get("/trash", dependencies=[Depends(verify_api_key)])
async def list_trash() -> dict:
    """Deleted ontologies that can be restored (UDR-0184 D6); expired ones are removed."""
    _require_enabled()
    return {"deleted": await run_in_threadpool(history.trash)}


@router.post("/trash/{ontology_id}/restore", dependencies=[Depends(verify_api_key)])
async def restore_deleted(ontology_id: str) -> dict:
    """Recreate a deleted ontology under its SAME id from its newest backup (D6)."""
    _require_enabled()

    def work() -> dict[str, Any]:
        backups = history.list_backups(ontology_id)
        if not backups or store.get_entry(ontology_id) is not None:
            if store.get_entry(ontology_id) is not None:
                raise HTTPException(status_code=409, detail={"error": "ontology_exists"})
            raise HTTPException(status_code=404, detail={"error": "ontology_not_found"})
        newest = backups[0]
        text, dataset = _parse_backup(history.read_version(ontology_id, newest.name))
        try:
            return store.restore_deleted_ontology(ontology_id, text, dataset=dataset, restored_from=newest.name)
        except FileExistsError as exc:
            raise HTTPException(status_code=409, detail={"error": "ontology_exists"}) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    entry = await run_in_threadpool(work)
    return _with_iri(entry)


def _import_map_payload() -> dict[str, Any]:
    names = {e["id"]: e["name"] for e in store.read_catalog()}
    return {
        "entries": [
            {"iri": iri, "ontology_id": oid, "ontology_name": names.get(oid)}
            for iri, oid in imports.read_import_map().items()
        ]
    }


# Declared before /{ontology_id} so "import-map" is never read as an id.
@router.get("/import-map", dependencies=[Depends(verify_api_key)])
async def get_import_map() -> dict:
    """The owl:imports mapping table: import IRI -> catalog ontology (UDR-0189 D3)."""
    _require_enabled()
    return await run_in_threadpool(_import_map_payload)


@router.put("/import-map", dependencies=[Depends(verify_api_key)])
async def save_import_map(body: ImportMapSave) -> dict:
    """Replace the mapping table: absolute IRIs, each once, mapped to existing ontologies."""
    import pyoxigraph as ox

    _require_enabled()
    known = {e["id"] for e in await run_in_threadpool(store.read_catalog)}
    seen: set[str] = set()
    entries: list[dict[str, str]] = []
    for position, item in enumerate(body.entries):
        iri = item.iri.strip()
        try:
            ox.NamedNode(iri)
        except ValueError as exc:
            raise HTTPException(
                status_code=422, detail={"error": "invalid_iri", "message": f"entries/{position}: {exc}"}
            ) from exc
        if ":" not in iri:
            raise HTTPException(
                status_code=422, detail={"error": "invalid_iri", "message": f"entries/{position}: not absolute"}
            )
        if iri in seen:
            raise HTTPException(
                status_code=422, detail={"error": "duplicate_iri", "message": f"entries/{position}: {iri}"}
            )
        if item.ontology_id not in known:
            raise HTTPException(
                status_code=422,
                detail={"error": "ontology_not_found", "message": f"entries/{position}: {item.ontology_id}"},
            )
        seen.add(iri)
        entries.append({"iri": iri, "ontology_id": item.ontology_id})
    try:
        await run_in_threadpool(imports.write_import_map, entries)
    except OSError as exc:
        logger.warning("import map save failed", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Could not save the mapping table: {exc}") from exc
    return await run_in_threadpool(_import_map_payload)


def _imports_payload(ontology_id: str) -> dict[str, Any]:
    resolver = imports.Resolver()
    header = resolver.header(ontology_id)
    closure = imports.compute_closure(ontology_id, resolver=resolver)
    vocabulary, counts = imports.vocabulary_of(closure)
    items = []
    for item in closure.items:
        target = (item.get("ontology") or {}).get("id")
        if item["status"] == "resolved" and target:
            item = {**item, "statements": counts.get(target)}
        items.append(item)
    names = {oid: entry["name"] for oid, entry in resolver.entries.items()}
    return {
        "ontology_iri": header.ontology_iris[0] if header.ontology_iris else None,
        "ontology_iris": list(header.ontology_iris),
        "version_iris": list(header.version_iris),
        "catalog_iri": imports.catalog_iri(ontology_id),
        "closure": [
            {"id": x.ontology_id, "name": names.get(x.ontology_id), "iri": x.iri, "revision": x.revision}
            for x in closure.loaded
        ],
        "imports": items,
        "vocabulary": vocabulary,
        "notices": closure.notices,
        "include_imports_default": store.include_imports(None),
    }


@router.get("/{ontology_id}/imports", dependencies=[Depends(verify_api_key)])
async def get_imports(ontology_id: str) -> dict:
    """The imports of an ontology, how each resolved, and the imported vocabulary (UDR-0189).

    Read-only: nothing here is ever written into the ontology (D6), and no import IRI is
    fetched (D1).
    """
    _require_enabled()
    _entry_or_404(ontology_id)
    return await run_in_threadpool(_imports_payload, ontology_id)


@router.get("/{ontology_id}/importers", dependencies=[Depends(verify_api_key)])
async def get_importers(ontology_id: str) -> dict:
    """The catalog ontologies that import this one directly (shown before a delete, D9)."""
    _require_enabled()
    _entry_or_404(ontology_id)
    return {"importers": await run_in_threadpool(imports.importers_of, ontology_id)}


@router.get("/{ontology_id}/history", dependencies=[Depends(verify_api_key)])
async def list_history(ontology_id: str) -> dict:
    """The versions of an ontology, newest first, labelled from the history log (D2)."""
    _require_enabled()
    _entry_or_404(ontology_id)
    rows = await run_in_threadpool(history.versions, ontology_id)
    return {
        "versions": rows,
        "retention": {
            "keep_recent": settings.ontology_history_keep_recent,
            "keep_days": settings.ontology_history_keep_days,
            "max_mb": settings.ontology_history_max_mb,
        },
    }


@router.get("/{ontology_id}/history/{version}/diff", dependencies=[Depends(verify_api_key)])
async def diff_version(
    ontology_id: str,
    version: str,
    against: str = "previous",
    offset: int = 0,
    limit: int = history.DIFF_DEFAULT_LIMIT,
) -> dict:
    """``added`` / ``removed`` statements of ``version`` against previous / current / a version (D4)."""
    _require_enabled()
    _entry_or_404(ontology_id)
    try:
        return await run_in_threadpool(
            _version_or_404, history.version_diff, ontology_id, version, against, offset=offset, limit=limit
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail={"error": "invalid_version", "message": str(exc)}) from exc


@router.get("/{ontology_id}/history/{version}/file", dependencies=[Depends(verify_api_key)])
async def download_version(ontology_id: str, version: str) -> Response:
    """One version as stored (Turtle or TriG)."""
    _require_enabled()
    entry = _entry_or_404(ontology_id)
    data = await run_in_threadpool(_version_or_404, history.read_version, ontology_id, version)
    is_trig = store.is_dataset(entry) if version == history.CURRENT else ".trig.bak-" in version
    fmt = formats.EXPORT_FORMATS["trig" if is_trig else "turtle"]
    safe_name = "".join(c if c.isalnum() or c in "-_ " else "_" for c in entry["name"]).strip() or ontology_id
    stamp = version.rsplit("-", 1)[-1] if version != history.CURRENT else "current"
    return Response(
        content=data,
        media_type=f"{fmt.media_type}; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}-{stamp}{fmt.extension}"'},
    )


@router.post("/{ontology_id}/history/{version}/restore", dependencies=[Depends(verify_api_key)])
async def restore_version(ontology_id: str, version: str, body: RestoreRequest) -> dict:
    """Restore a whole version through the normal save path (UDR-0184 D5).

    Revision check (409 ``stale_revision``), parse check (422), backup of the current
    file, size cap, ``.ttl`` / ``.trig`` by content, cache dropped, history ``restore``
    line. The replaced state becomes the newest backup, so a restore can be undone.
    """
    _require_enabled()
    _entry_or_404(ontology_id)
    if version == history.CURRENT:
        raise HTTPException(status_code=422, detail={"error": "invalid_version", "message": "Pick an earlier version."})

    def work() -> tuple[str, str | None]:
        with store.write_lock(ontology_id):
            _check_revision(ontology_id, body.revision)
            text, dataset = _parse_backup(_version_or_404(history.read_version, ontology_id, version))
            backup = _save(ontology_id, text, dataset, {"kind": "restore", "restored_from": version})
        return text, backup

    text, backup = await run_in_threadpool(work)
    logger.info("ontology restored: %s from %s (backup=%s)", ontology_id, version, backup)
    return {
        "saved": True,
        "id": ontology_id,
        "backup": backup,
        "revision": store.revision_of(text.encode("utf-8")),
    }


def _render_export(data: bytes, fmt: Any) -> tuple[bytes, dict[str, Any]]:
    """Parse, check, write and verify one export (a worker thread; UDR-0183 D4)."""
    quads, document = read_dataset(data)
    return formats.serialize(quads, document, fmt), document


@router.get("/{ontology_id}/export", dependencies=[Depends(verify_api_key)])
async def export_ontology(ontology_id: str, format: str | None = None) -> Response:
    """Download the ontology (UDR-0182 D7).

    Without ``format`` the stored file as is: Turtle for a graph, TriG for a dataset.
    With ``format`` (turtle / trig / rdfxml / jsonld / ntriples / nquads) the content is
    checked against what the format can carry -- refused with 422
    ``export_unsupported_content`` (reasons + examples) rather than dropped -- then
    written, parsed back and compared (422 ``export_verification_failed`` on a
    mismatch). ``X-Ontology-Export-Notes`` names what the format drops that is not RDF
    content (prefixes, base).
    """
    _require_enabled()
    entry = _entry_or_404(ontology_id)
    data = await run_in_threadpool(store.read_ontology_bytes, ontology_id) or b""
    safe_name = "".join(c if c.isalnum() or c in "-_ " else "_" for c in entry["name"]).strip() or ontology_id
    if format is None:
        fmt = formats.EXPORT_FORMATS["trig" if store.is_dataset(entry) else "turtle"]
        return Response(
            content=data,
            media_type=f"{fmt.media_type}; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{safe_name}{fmt.extension}"'},
        )
    fmt = formats.EXPORT_FORMATS.get(format)
    if fmt is None:
        raise HTTPException(
            status_code=422,
            detail={
                "error": "unknown_format",
                "message": f"format must be one of {', '.join(formats.EXPORT_FORMATS)}",
            },
        )
    try:
        content, document = await run_in_threadpool(_render_export, data, fmt)
    except formats.ExportRefused as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "error": "export_unsupported_content",
                "format": fmt.name,
                "reasons": exc.reasons,
                "message": str(exc),
            },
        ) from exc
    except formats.ExportVerificationFailed as exc:
        logger.warning("ontology export verification failed: %s (%s): %s", ontology_id, fmt.name, exc)
        raise HTTPException(
            status_code=422,
            detail={"error": "export_verification_failed", "format": fmt.name, "message": str(exc)},
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    headers = {"Content-Disposition": f'attachment; filename="{safe_name}{fmt.extension}"'}
    export_notes = formats.notes(fmt, document)
    if export_notes:
        headers["X-Ontology-Export-Notes"] = " ".join(export_notes)
    return Response(content=content, media_type=f"{fmt.media_type}; charset=utf-8", headers=headers)


@router.post("/{ontology_id}/query", dependencies=[Depends(verify_api_key)])
async def run_query(ontology_id: str, body: QueryRequest, request: Request) -> dict:
    """Run a READ-ONLY SPARQL query (SELECT / CONSTRUCT / ASK / DESCRIBE) in a search worker."""
    _require_enabled()
    _entry_or_404(ontology_id)
    scope = _scope_or_422(body.scope)
    mode = _entailment_or_422(body.entailment)
    try:
        nl.ensure_read_only(body.sparql)
        return await workers.query(
            ontology_id,
            scope=scope,
            imports=body.imports,
            sparql=body.sparql,
            mode=mode,
            budget=workers.Budget(workers.SCREEN),
            is_gone=request.is_disconnected,
        )
    except Exception as exc:
        mapped = _search_error(exc)
        if mapped is not None:
            raise mapped from exc
        if isinstance(exc, ValueError):
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        raise


@router.post("/{ontology_id}/nl-query", dependencies=[Depends(verify_api_key)])
async def run_nl_query(ontology_id: str, body: NlQueryRequest, request: Request) -> dict:
    """Natural language -> SPARQL (via the CTR-0102 chokepoint) -> execute.

    The generated SPARQL is returned to the caller (the UI places it into the
    SPARQL editor for refinement) and validated read-only BEFORE execution
    (UDR-0084 D8). The schema summary and the execution run in a search worker under
    the screen time limit; the model call is not counted (UDR-0193 D4).
    """
    _require_enabled()
    _entry_or_404(ontology_id)
    mode = _entailment_or_422(body.entailment)
    scope = _scope_or_422(body.scope)
    budget = workers.Budget(workers.SCREEN)
    try:
        schema = await workers.summary(
            ontology_id, scope=scope, imports=body.imports, budget=budget, is_gone=request.is_disconnected
        )
    except Exception as exc:
        mapped = _search_error(exc)
        if mapped is not None:
            raise mapped from exc
        raise
    try:
        sparql = await nl.generate_sparql(body.question, schema)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=f"NL to SPARQL failed: {exc}") from exc
    except Exception as exc:  # provider/network failure -- keep the message short
        logger.warning("nl-query completion failed for %s", ontology_id, exc_info=True)
        raise HTTPException(status_code=502, detail="The SPARQL generation model call failed.") from exc
    try:
        result = await workers.query(
            ontology_id,
            scope=scope,
            imports=body.imports,
            sparql=sparql,
            mode=mode,
            budget=budget,
            is_gone=request.is_disconnected,
        )
    except Exception as exc:
        mapped = _search_error(exc)
        if mapped is not None:
            raise mapped from exc
        if isinstance(exc, ValueError):
            # Surface the generated (broken) query so the user can fix it in the editor.
            return {"sparql": sparql, "kind": "error", "error": str(exc)}
        raise
    return {"sparql": sparql, **result}


# ---- Stored entailment, consistency, inferred statements, Explain (UDR-0193) -----------


@router.get("/{ontology_id}/entailment", dependencies=[Depends(verify_api_key)])
async def entailment_status(ontology_id: str, scope: str | None = None, imports: bool | None = None) -> dict:
    """Per mode, the state of the stored entailment result of a key (UDR-0193 D12)."""
    from app.ontology import entailment_jobs

    _require_enabled()
    _entry_or_404(ontology_id)
    parsed = _scope_or_422(scope)
    try:
        return await run_in_threadpool(entailment_jobs.status, ontology_id, parsed, imports)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail={"error": "ontology_not_found"}) from exc


@router.get("/{ontology_id}/entailment/findings", dependencies=[Depends(verify_api_key)])
async def entailment_findings(
    ontology_id: str, mode: str = "owl-rl", scope: str | None = None, imports: bool | None = None
) -> dict:
    """The inconsistencies of the stored result of a key, all of them (UDR-0193 D13)."""
    from app.ontology import inferred_views

    _require_enabled()
    _entry_or_404(ontology_id)
    parsed = _scope_or_422(scope)
    chosen = _entailment_or_422(mode)
    try:
        return await run_in_threadpool(inferred_views.findings, ontology_id, parsed, imports, chosen)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail={"error": "ontology_not_found"}) from exc


@router.get("/{ontology_id}/entailment/statements", dependencies=[Depends(verify_api_key)])
async def entailment_statements(
    ontology_id: str, mode: str = "rdfs", scope: str | None = None, imports: bool | None = None
) -> dict:
    """The inferred statements the canvas and the Data view draw (UDR-0193 D17)."""
    _require_enabled()
    _entry_or_404(ontology_id)
    parsed = _scope_or_422(scope)
    chosen = _entailment_or_422(mode)
    payload = {"ontology_id": ontology_id, "scope": parsed, "imports": imports, "mode": chosen}
    try:
        return await workers.run("statements", payload, budget=workers.Budget(workers.SCREEN))
    except Exception as exc:
        mapped = _search_error(exc)
        if mapped is not None:
            raise mapped from exc
        raise


class ExplainRequest(BaseModel):
    mode: str = Field(default="rdfs", max_length=32)
    # Term JSON {s, p, o, graph?} -- exactly one of statement / finding (a finding key).
    statement: dict[str, Any] | None = None
    finding: str | None = Field(default=None, max_length=64)
    scope: Any = None
    imports: bool | None = None


@router.post("/{ontology_id}/explain", dependencies=[Depends(verify_api_key)])
async def explain_statement(ontology_id: str, body: ExplainRequest, request: Request) -> dict:
    """Why an inferred statement or an inconsistency holds (UDR-0193 D14 / D15)."""
    _require_enabled()
    _entry_or_404(ontology_id)
    scope = _scope_or_422(body.scope)
    mode = _entailment_or_422(body.mode)
    if mode == entailment.SIMPLE:
        raise HTTPException(status_code=422, detail={"error": "explain_mode", "message": "Pick rdfs or owl-rl."})
    if (body.statement is None) == (body.finding is None):
        raise HTTPException(
            status_code=422,
            detail={"error": "explain_target", "message": "Give exactly one of statement or finding."},
        )
    try:
        return await workers.explain(
            ontology_id,
            scope=scope,
            imports=body.imports,
            mode=mode,
            statement=body.statement,
            finding=body.finding,
            budget=workers.Budget(workers.SCREEN),
            is_gone=request.is_disconnected,
        )
    except Exception as exc:
        mapped = _search_error(exc)
        if mapped is not None:
            raise mapped from exc
        if isinstance(exc, ValueError):
            code = getattr(exc, "code", "explain_invalid")
            raise HTTPException(status_code=422, detail={"error": code, "message": str(exc)}) from exc
        raise


@router.get("/{ontology_id}/shacl", dependencies=[Depends(verify_api_key)])
async def shacl_status(ontology_id: str, compute: bool = False) -> dict:
    """The SHACL validation state of the current version, with its result groups (UDR-0194 D9).

    ``compute=true`` asks for a missing result: queued as a job when the job engine runs,
    else validated now in a search worker (screen time limit).
    """
    from app.ontology import shacl_jobs

    _require_enabled()
    _entry_or_404(ontology_id)
    try:
        current = await run_in_threadpool(shacl_jobs.status, ontology_id)
        if compute and current["configured"] and current["state"] == "missing":
            if shacl_jobs.active():
                job = await shacl_jobs.submit(ontology_id, reason="request")
                current.update(state="queued", job_id=job.id)
            else:
                await workers.run("shacl", {"ontology_id": ontology_id}, budget=workers.Budget(workers.SCREEN))
                current = await run_in_threadpool(shacl_jobs.status, ontology_id)
        return current
    except KeyError as exc:
        raise HTTPException(status_code=404, detail={"error": "ontology_not_found"}) from exc
    except Exception as exc:
        mapped = _search_error(exc)
        if mapped is not None:
            raise mapped from exc
        raise


@router.get("/{ontology_id}/shacl/results", dependencies=[Depends(verify_api_key)])
async def shacl_results_page(
    ontology_id: str,
    severity: str | None = None,
    shape: str | None = None,
    path: str | None = None,
    component: str | None = None,
    focus: str | None = None,
    offset: int = 0,
    limit: int = 100,
) -> dict:
    """The stored results of the current version, filtered and paged (UDR-0194 D9).

    ``shape`` and ``focus`` are terms in N-Triples (as results carry them); ``limit`` is
    at most 500.
    """
    from app.ontology import shacl_results

    _require_enabled()
    _entry_or_404(ontology_id)
    if severity is not None and severity not in ("violation", "warning", "info"):
        raise HTTPException(status_code=422, detail={"error": "invalid_severity", "message": severity})
    offset = max(0, offset)
    limit = max(1, min(500, limit))

    def page() -> dict[str, Any]:
        config = store.shacl_config(store.get_entry(ontology_id))
        if config is None:
            return {"state": "not_configured", "total": 0, "items": []}
        key = shacl_results.key_for(ontology_id, config)
        record = shacl_results.lookup(key)
        if record is None or record.get("state") != shacl_results.READY:
            return {"state": (record or {}).get("state", "missing"), "total": 0, "items": []}
        items = [
            item
            for item in shacl_results.load_results(key)
            if (severity is None or item["severity"] == severity)
            and (shape is None or (item.get("shape") or {}).get("nt") == shape)
            and (path is None or item.get("path") == path)
            and (component is None or item.get("component") == component)
            and (focus is None or item["focus"]["nt"] == focus)
        ]
        return {
            "state": record["state"],
            "revision": record.get("revision"),
            "total": len(items),
            "truncated": bool(record.get("truncated")),
            "offset": offset,
            "items": items[offset : offset + limit],
        }

    try:
        return await run_in_threadpool(page)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail={"error": "ontology_not_found"}) from exc


@router.get("/{ontology_id}/metrics", dependencies=[Depends(verify_api_key)])
async def ontology_metrics(ontology_id: str) -> dict:
    """OWL 2 counts of the saved file as stated: entities, axioms, triple buckets (PRP-0280, UDR-0260)."""
    from app.ontology.metrics import metrics_of

    _require_enabled()
    _entry_or_404(ontology_id)
    data = await run_in_threadpool(store.read_ontology_bytes, ontology_id) or b""
    try:
        counted = await run_in_threadpool(metrics_of, data)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {**counted, "revision": store.revision_of(data)}


async def _metrics_evidence(ontology_id: str) -> Any:
    from app.ontology.metrics_evidence import evidence_of

    _require_enabled()
    _entry_or_404(ontology_id)
    data = await run_in_threadpool(store.read_ontology_bytes, ontology_id) or b""
    try:
        return await run_in_threadpool(evidence_of, data, store.revision_of(data))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{ontology_id}/metrics/source", dependencies=[Depends(verify_api_key)])
async def ontology_metrics_source(ontology_id: str) -> dict:
    """The saved file as an expanded TriG listing, one triple per line (PRP-0281, UDR-0261 D1)."""
    evidence = await _metrics_evidence(ontology_id)
    body: dict[str, Any] = {
        "revision": evidence.revision,
        "format": "trig",
        "available": evidence.available,
        "triples": evidence.triples,
        "lines": evidence.lines,
    }
    if evidence.reason:
        body["reason"] = evidence.reason
    return body


@router.get("/{ontology_id}/metrics/evidence", dependencies=[Depends(verify_api_key)])
async def ontology_metrics_evidence(ontology_id: str, item: str, revision: str | None = None) -> dict:
    """One count's groups as line indexes into the listing of the same revision (UDR-0261 D2, D3)."""
    from app.ontology.metrics_evidence import UnknownItem

    evidence = await _metrics_evidence(ontology_id)
    if revision is not None and revision != evidence.revision:
        raise HTTPException(status_code=409, detail=_STALE_REVISION)
    if not evidence.available:
        raise HTTPException(status_code=422, detail=evidence.reason)
    try:
        return {"revision": evidence.revision, **evidence.item(item)}
    except UnknownItem as exc:
        raise HTTPException(status_code=422, detail=f"No metric is named {item!r}.") from exc


@router.get("/{ontology_id}", dependencies=[Depends(verify_api_key)])
async def get_ontology(ontology_id: str) -> dict:
    """The CTR-0169 v3 statement-complete projection plus the file ``revision``."""
    _require_enabled()
    entry = _entry_or_404(ontology_id)
    data = await run_in_threadpool(store.read_ontology_bytes, ontology_id) or b""
    try:
        projection = await run_in_threadpool(turtle_to_projection, data)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {**_with_iri(entry), "revision": store.revision_of(data), **projection}


@router.put("/{ontology_id}", dependencies=[Depends(verify_api_key)])
async def save_ontology(ontology_id: str, body: ProjectionSave) -> dict:
    """Save the projection: validate -> Turtle -> revision check -> backup -> atomic replace.

    The conversion runs in a worker thread; the revision check and the write run
    under the ontology's write lock, so no other save can interleave (UDR-0183 D4).
    """
    _require_enabled()
    _entry_or_404(ontology_id)
    legacy = sorted(set(body.model_extra or {}) & _LEGACY_PROJECTION_KEYS)
    if legacy:
        raise HTTPException(
            status_code=422,
            detail={
                "error": "legacy_projection",
                "message": f"The v1 projection fields {', '.join(legacy)} are no longer accepted; "
                "send {document, resources, revision} (CTR-0169 v2 / v3).",
            },
        )
    try:
        text, dataset = await run_in_threadpool(
            projection_to_text, {"document": body.document, "resources": body.resources}
        )
    except ProjectionError as exc:
        raise HTTPException(
            status_code=422,
            detail={"error": "invalid_projection", "pointer": exc.pointer, "message": exc.message},
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    def write() -> tuple[str | None, dict[str, Any] | None]:
        with store.write_lock(ontology_id):
            entry = _entry_or_404(ontology_id)
            if store.is_dataset(entry) and body.projection_version != PROJECTION_VERSION:
                # A client that does not know statement graphs would move every
                # named-graph statement into the default graph (UDR-0182 D2).
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error": "graph_unaware_client",
                        "message": "This ontology has named graphs. Save with projection_version 3 "
                        "(statements carry their graph as g), or reload the editor.",
                    },
                )
            _check_revision(ontology_id, body.revision)
            checked = _strict_check(ontology_id, text, dataset, body.shacl_override)
            history = {"shacl_override": True} if checked and checked.get("overridden") else None
            return _save(ontology_id, text, dataset, history), checked

    backup, checked = await run_in_threadpool(write)
    logger.info("ontology saved: %s (backup=%s)", ontology_id, backup)
    answer: dict[str, Any] = {
        "saved": True,
        "id": ontology_id,
        "backup": backup,
        "revision": store.revision_of(text.encode("utf-8")),
    }
    if checked is not None:
        answer["shacl"] = checked
    return answer


def _apply_and_save(ontology_id: str, body: StatementOperations) -> tuple[str, str | None, dict[str, Any]]:
    """Read -> (rebase) apply -> write under the write lock, in a worker thread (UDR-0183 D4-D6)."""
    with store.write_lock(ontology_id):
        data = store.read_ontology_bytes(ontology_id)
        if data is None:
            raise HTTPException(status_code=404, detail={"error": "ontology_not_found"})
        current = store.revision_of(data)
        stale = body.revision != current
        if stale and body.on_stale != "rebase":
            raise HTTPException(status_code=409, detail=_STALE_REVISION)
        quads, document = read_dataset(data)
        before = set(quads)
        try:
            quads, report = apply_operations(
                quads,
                body.operations,
                ontology_base=store.namespace_of(ontology_id).vocabulary,
                rebase=stale,
                fresh_blank_nodes=body.fresh_blank_nodes,
            )
        except StaleConflict as exc:
            exc.revision = current
            raise
        dataset = any(is_named(q) for q in quads)
        text = write_document(quads, document, trig=dataset)
        after = set(quads)
        checked = _strict_check(ontology_id, text, dataset, body.shacl_override)
        history: dict[str, Any] = {"kind": "statements", "added": len(after - before), "removed": len(before - after)}
        if checked and checked.get("overridden"):
            history["shacl_override"] = True
        backup = _save(ontology_id, text, dataset, history)
    report["rebased"] = stale
    if checked is not None:
        report["shacl"] = checked
    return text, backup, report


@router.post("/{ontology_id}/statements", dependencies=[Depends(verify_api_key)])
async def apply_statement_operations(ontology_id: str, body: StatementOperations) -> dict:
    """Apply explicit statement operations atomically (UDR-0182 D9).

    ``add`` / ``remove`` / ``replace`` (reifiers follow by default) / ``annotate``
    (a reifier with an IRI, minted as ``<base>r-<8 hex>`` when absent). Same guards
    and lossless writer as ``PUT``: a required revision (409
    ``stale_revision``), 422 with a pointer for a malformed operation, 422
    ``statement_not_found`` for a statement the file does not hold; nothing is
    written unless every operation applies.

    ``on_stale: "rebase"`` (UDR-0183 D5) applies a request made against an older
    revision to the current file: adding a present statement is skipped, touching a
    statement that is gone is 409 ``stale_conflict`` (listed, nothing written), and
    layout positions are last-writer-wins. ``fresh_blank_nodes`` are renamed when the
    file uses them (D6). The whole read -> apply -> write runs in a worker thread
    under the ontology's write lock (D4).
    """
    _require_enabled()
    _entry_or_404(ontology_id)
    try:
        text, backup, report = await run_in_threadpool(_apply_and_save, ontology_id, body)
    except StaleConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "stale_conflict",
                "revision": exc.revision,
                "conflicts": exc.conflicts,
                "count": exc.count,
                "message": (
                    f"{exc.count} change(s) touch statements that were removed or changed "
                    "after you opened the ontology. Nothing was saved."
                ),
            },
        ) from exc
    except StatementNotFound as exc:
        raise HTTPException(
            status_code=422,
            detail={"error": "statement_not_found", "pointer": exc.pointer, "message": str(exc)},
        ) from exc
    except ProjectionError as exc:
        raise HTTPException(
            status_code=422,
            detail={"error": "invalid_operation", "pointer": exc.pointer, "message": exc.message},
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    logger.info(
        "ontology statements applied: %s (%d ops, %d skipped, rebased=%s, backup=%s)",
        ontology_id,
        report["applied"],
        report["skipped"],
        report["rebased"],
        backup,
    )
    return {
        "saved": True,
        "id": ontology_id,
        "backup": backup,
        "revision": store.revision_of(text.encode("utf-8")),
        **report,
    }


__all__ = ["router"]
