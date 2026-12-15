"""The evidence of the ontology metrics (PRP-0281, UDR-0261).

* The listing (D1): the SAVED file in expanded TriG -- one triple per line, the document's prefixes, ``a`` for
  ``rdf:type``, the default graph then each named graph in a ``GRAPH`` block, statements by subject in file order
  and a blank node's statements indented right after the statement that refers to it.
* The items (D2): for every clickable count, one group per counted thing, taken from the counting pass itself
  (``metrics.count``), so the number of groups always equals the count of ``GET /{id}/metrics``.

Nothing is stored on disk; the last few revisions are kept in memory (D3).
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass, field
import re
import threading
from typing import Any

from app.ontology import metrics as m

EVIDENCE_MAX_TRIPLES = 50_000
CACHE_SIZE = 4
FORMAT = "trig"
_MAX_INDENT = 12

# A local name that can follow a prefix as written here (a safe subset of Turtle's PN_LOCAL).
_LOCAL = re.compile(r"(?:[A-Za-z0-9_](?:[A-Za-z0-9_.\-]*[A-Za-z0-9_\-])?)?")


class UnknownItem(KeyError):
    """An item key that names no count of this file."""


@dataclass
class Evidence:
    revision: str
    triples: int
    available: bool
    reason: str | None = None
    lines: list[str] = field(default_factory=list)
    # The listing lines of each distinct triple (several when it is stated in several graphs).
    triple_lines: list[list[int]] = field(default_factory=list)
    # item key -> (unit, [(label, triple indexes)])
    items: dict[str, tuple[str, list[tuple[str | None, list[int]]]]] = field(default_factory=dict)

    def item(self, key: str) -> dict[str, Any]:
        if key not in self.items:
            raise UnknownItem(key)
        unit, groups = self.items[key]
        out = []
        for label, triples in groups:
            lines = sorted({line for index in triples for line in self.triple_lines[index]})
            out.append({"label": label, "lines": lines})
        return {"item": key, "unit": unit, "count": len(out), "groups": out}


# ---- the listing (D1) -------------------------------------------------------------------


class _Writer:
    def __init__(self, ox: Any, prefixes: list[dict[str, str]]) -> None:
        self.ox = ox
        # Longest namespace first, so the most specific prefix wins.
        self.prefixes = sorted(
            ((p["prefix"], p["iri"]) for p in prefixes if p.get("iri")), key=lambda pair: -len(pair[1])
        )
        self.blank: dict[str, str] = {}

    def iri(self, value: str) -> str:
        for prefix, namespace in self.prefixes:
            if value.startswith(namespace) and _LOCAL.fullmatch(value[len(namespace) :]):
                return f"{prefix}:{value[len(namespace) :]}"
        return f"<{value}>"

    def term(self, term: Any) -> str:
        ox = self.ox
        if isinstance(term, ox.NamedNode):
            return self.iri(term.value)
        if isinstance(term, ox.BlankNode):
            key = str(term)
            if key not in self.blank:
                self.blank[key] = f"_:b{len(self.blank) + 1}"
            return self.blank[key]
        if isinstance(term, ox.Literal):
            if term.language or term.datatype.value == f"{m.XSD}string":
                return str(term)
            return f"{ox.Literal(term.value)}^^{self.iri(term.datatype.value)}"
        if isinstance(term, ox.Triple):
            return f"<< {self.term(term.subject)} {self.term(term.predicate)} {self.term(term.object)} >>"
        return str(term)

    def statement(self, quad: Any) -> str:
        predicate = "a" if quad.predicate.value == m.RDF_TYPE else self.iri(quad.predicate.value)
        return f"{self.term(quad.subject)} {predicate} {self.term(quad.object)} ."


def _layout(ox: Any, quads: list[Any]) -> list[tuple[int, Any]]:
    """(depth, quad) in listing order: subjects in file order, a blank node's statements under their referrer."""
    by_subject: dict[str, list[Any]] = {}
    order: list[str] = []
    for quad in quads:
        key = str(quad.subject)
        if key not in by_subject:
            by_subject[key] = []
            order.append(key)
        by_subject[key].append(quad)
    referred = {str(q.object) for q in quads if isinstance(q.object, ox.BlankNode) and str(q.object) in by_subject}
    emitted: set[str] = set()
    out: list[tuple[int, Any]] = []

    def block(key: str) -> None:
        emitted.add(key)
        stack = [(iter(by_subject[key]), 0)]
        while stack:
            items, depth = stack[-1]
            quad = next(items, None)
            if quad is None:
                stack.pop()
                continue
            out.append((depth, quad))
            child = str(quad.object)
            if isinstance(quad.object, ox.BlankNode) and child in by_subject and child not in emitted:
                emitted.add(child)
                # A list's next cell stays at the same depth; anything else is one level deeper.
                stack.append((iter(by_subject[child]), depth if quad.predicate.value == m.RDF_REST else depth + 1))

    for key in order:
        if key not in emitted and key not in referred:
            block(key)
    for key in order:  # blank nodes only reachable through a cycle
        if key not in emitted:
            block(key)
    return out


def _listing(graph: m._Graph, document: dict[str, Any]) -> tuple[list[str], list[list[int]]]:
    ox = graph.ox
    writer = _Writer(ox, document.get("prefixes") or [])
    lines = [f"@prefix {prefix}: <{namespace}> ." for prefix, namespace in sorted(writer.prefixes)]
    triple_lines: list[list[int]] = [[] for _ in graph.triples]
    graphs: dict[str, list[Any]] = {}
    default: list[Any] = []
    names: dict[str, Any] = {}
    for quad in graph.quads:
        if isinstance(quad.graph_name, ox.DefaultGraph):
            default.append(quad)
        else:
            key = str(quad.graph_name)
            names.setdefault(key, quad.graph_name)
            graphs.setdefault(key, []).append(quad)

    def emit(quads: list[Any], indent: str) -> None:
        for depth, quad in _layout(ox, quads):
            triple_lines[graph.index_of[str(quad.triple)]].append(len(lines))
            lines.append(indent + "  " * min(depth, _MAX_INDENT) + writer.statement(quad))

    if default:
        if lines:
            lines.append("")
        emit(default, "")
    for key, quads in graphs.items():
        if lines:
            lines.append("")
        lines.append(f"GRAPH {writer.term(names[key])} {{")
        emit(quads, "  ")
        lines.append("}")
    return lines, triple_lines


# ---- the items (D2) ---------------------------------------------------------------------


def _items(graph: m._Graph, counter: m._Counter) -> dict[str, tuple[str, list[tuple[str | None, list[int]]]]]:
    items: dict[str, tuple[str, list[tuple[str | None, list[int]]]]] = {}

    def sites(kind: str, iri: str, declared: bool, referenced: bool) -> list[int]:
        found: list[int] = []
        if declared:
            found += counter.decl_at[kind].get(iri, [])
        if referenced:
            found += counter.ref_at[kind].get(iri, [])
        return sorted(set(found))

    totals: dict[str, list[tuple[str | None, list[int]]]] = {"declared": [], "referenced": [], "signature": []}
    for kind, (declared, referenced) in m.entity_sets(counter).items():
        columns = {
            "declared": [(iri, sites(kind, iri, True, False)) for iri in sorted(declared)],
            "referenced": [(iri, sites(kind, iri, False, True)) for iri in sorted(referenced)],
            "signature": [(iri, sites(kind, iri, True, True)) for iri in sorted(declared | referenced)],
        }
        for column, groups in columns.items():
            items[f"entities:{kind}:{column}"] = ("entity", groups)
            totals[column] += groups
    for column, groups in totals.items():
        items[f"entities:total:{column}"] = ("entity", groups)

    totals_of: dict[str, list[tuple[str | None, list[int]]]] = {
        "logical": [],
        "declarations": [],
        "annotation": [],
    }
    for group, kind in m.AXIOM_ROWS:
        groups = [(None, list(g)) for g in counter.axiom_groups.get(kind, [])]
        if not groups:
            continue
        items[f"axiom:{kind}"] = ("axiom", groups)
        if group in m.LOGICAL_GROUPS:
            totals_of["logical"] += groups
        elif group == "declaration":
            totals_of["declarations"] += groups
        elif group == "annotation":
            totals_of["annotation"] += groups
    for name, groups in totals_of.items():
        items[f"axioms:{name}"] = ("axiom", groups)
    items["axioms:total"] = ("axiom", totals_of["logical"] + totals_of["declarations"] + totals_of["annotation"])
    items["expressions"] = ("expression", [(None, list(g)) for g in counter.expression_groups])
    items["annotated_axioms"] = ("axiom", [(None, list(g)) for g in counter.annotated_groups])
    items["ontology:annotations"] = ("annotation", [(None, [i]) for i in counter.header_annotations])
    items["ontology:imports"] = ("import", [(None, [i]) for i in counter.header_imports])

    every = range(len(graph.triples))
    for bucket in (m.IN_AXIOMS, m.HEADER, m.UNDECLARED, m.UNMAPPED):
        items[f"triples:{bucket}"] = ("triple", [(None, [i]) for i in every if graph.bucket[i] == bucket])
    items["triples:total"] = ("triple", [(None, [i]) for i in every])
    for iri, indexes in counter.undeclared_at.items():
        items[f"undeclared:{iri}"] = ("triple", [(None, [i]) for i in indexes])
    for iri, indexes in counter.unmapped_at.items():
        items[f"unmapped:{iri}"] = ("triple", [(None, [i]) for i in indexes])

    individuals = counter.declared["NamedIndividual"] | counter.referenced["NamedIndividual"]
    items["notes:undeclared_individuals"] = (
        "entity",
        [
            (iri, sites("NamedIndividual", iri, False, True))
            for iri in sorted(individuals - counter.declared["NamedIndividual"])
        ],
    )
    for iri, kinds in m.punned_kinds(counter).items():
        found = sorted({i for kind in kinds for i in sites(kind, iri, True, True)})
        items[f"punned:{iri}"] = ("iri", [(f"{iri} ({', '.join(kinds)})", found)])
    return items


def build(data: bytes, revision: str) -> Evidence:
    """The listing and every item of one stored file; ValueError on a syntax error."""
    from app.ontology.vocabulary import read_dataset

    quads, document = read_dataset(data)
    graph, counter = m.count(quads)
    total = len(graph.triples)
    if total > EVIDENCE_MAX_TRIPLES:
        return Evidence(
            revision=revision,
            triples=total,
            available=False,
            reason=f"The file has {total} triples; evidence is listed for up to {EVIDENCE_MAX_TRIPLES}.",
        )
    lines, triple_lines = _listing(graph, document)
    return Evidence(
        revision=revision,
        triples=total,
        available=True,
        lines=lines,
        triple_lines=triple_lines,
        items=_items(graph, counter),
    )


_cache: OrderedDict[str, Evidence] = OrderedDict()
_lock = threading.Lock()


def evidence_of(data: bytes, revision: str) -> Evidence:
    """``build`` with a small per-revision cache (a revision is the file's hash, so it never goes stale)."""
    with _lock:
        hit = _cache.get(revision)
        if hit is not None:
            _cache.move_to_end(revision)
            return hit
    built = build(data, revision)
    with _lock:
        _cache[revision] = built
        _cache.move_to_end(revision)
        while len(_cache) > CACHE_SIZE:
            _cache.popitem(last=False)
    return built
