"""Ontology metrics by the OWL 2 Structural Specification (PRP-0280, UDR-0260).

Counts the stored file AS STATED (all graphs together, no imports, no entailment):

* entities per OWL 2 kind -- Declared (a declaration triple in the file, never the namespace),
  Referenced only (used in a position that gives the kind) and Signature (D2);
* the common axioms, read from the RDF with the reverse mapping; blank-node class expressions and
  ``rdf:List`` cells belong to the axiom that refers to them (D3);
* every triple in exactly one bucket -- in axioms, ontology header, undeclared property (a predicate with
  no OWL kind; never guessed) or not mapped -- so the numbers always add up to the triple count (D4).

One pass over the quads; nothing is stored (D5). The pass also records which triples made each number, so the
evidence of every count can be shown (PRP-0281, UDR-0261 D2; ``metrics_evidence``).
"""

from __future__ import annotations

from collections import Counter
from typing import Any

METRICS_VERSION = 1
BASIS = "owl2-structural"
LIST_CAP = 50

RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
RDFS = "http://www.w3.org/2000/01/rdf-schema#"
OWL = "http://www.w3.org/2002/07/owl#"
XSD = "http://www.w3.org/2001/XMLSchema#"

RDF_TYPE = f"{RDF}type"
RDF_FIRST = f"{RDF}first"
RDF_REST = f"{RDF}rest"
RDF_NIL = f"{RDF}nil"

ENTITY_KINDS = ("Class", "ObjectProperty", "DataProperty", "AnnotationProperty", "NamedIndividual", "Datatype")
UNKNOWN_PROPERTY = "Property (kind unknown)"

# rdf:type objects that declare an entity (D2). rdf:Property declares a property of unknown kind.
DECLARATION_TYPES = {
    f"{OWL}Class": "Class",
    f"{RDFS}Class": "Class",
    f"{OWL}ObjectProperty": "ObjectProperty",
    f"{OWL}DatatypeProperty": "DataProperty",
    f"{OWL}AnnotationProperty": "AnnotationProperty",
    f"{OWL}NamedIndividual": "NamedIndividual",
    f"{RDFS}Datatype": "Datatype",
    f"{RDF}Property": UNKNOWN_PROPERTY,
}

# Characteristics that only an object property can have (they also give the kind).
OBJECT_CHARACTERISTICS = {
    f"{OWL}InverseFunctionalProperty": "InverseFunctionalObjectProperty",
    f"{OWL}ReflexiveProperty": "ReflexiveObjectProperty",
    f"{OWL}IrreflexiveProperty": "IrreflexiveObjectProperty",
    f"{OWL}SymmetricProperty": "SymmetricObjectProperty",
    f"{OWL}AsymmetricProperty": "AsymmetricObjectProperty",
    f"{OWL}TransitiveProperty": "TransitiveObjectProperty",
}
FUNCTIONAL = f"{OWL}FunctionalProperty"

BUILTIN_ANNOTATION_PROPERTIES = frozenset(
    {
        f"{RDFS}label",
        f"{RDFS}comment",
        f"{RDFS}seeAlso",
        f"{RDFS}isDefinedBy",
        f"{OWL}versionInfo",
        f"{OWL}deprecated",
        f"{OWL}priorVersion",
        f"{OWL}backwardCompatibleWith",
        f"{OWL}incompatibleWith",
    }
)

# Blank-node structures that are an axiom of their own (their subject is the axiom's node).
STRUCTURE_TYPES = frozenset(
    {
        f"{OWL}AllDisjointClasses",
        f"{OWL}AllDisjointProperties",
        f"{OWL}AllDifferent",
        f"{OWL}NegativePropertyAssertion",
        f"{OWL}Axiom",
        f"{OWL}Annotation",
    }
)
EXPRESSION_TYPES = frozenset({f"{OWL}Restriction", f"{OWL}Class", f"{RDFS}Datatype"})

# The rows in display order: (group, kind). Groups: class, object_property, data_property, assertion and
# unknown_kind are logical; declaration and annotation are not (Protege's totals).
AXIOM_ROWS: tuple[tuple[str, str], ...] = (
    ("class", "SubClassOf"),
    ("class", "EquivalentClasses"),
    ("class", "DisjointClasses"),
    ("class", "DisjointUnion"),
    ("class", "HasKey"),
    ("object_property", "SubObjectPropertyOf"),
    ("object_property", "SubPropertyChainOf"),
    ("object_property", "EquivalentObjectProperties"),
    ("object_property", "DisjointObjectProperties"),
    ("object_property", "InverseObjectProperties"),
    ("object_property", "ObjectPropertyDomain"),
    ("object_property", "ObjectPropertyRange"),
    ("object_property", "FunctionalObjectProperty"),
    ("object_property", "InverseFunctionalObjectProperty"),
    ("object_property", "ReflexiveObjectProperty"),
    ("object_property", "IrreflexiveObjectProperty"),
    ("object_property", "SymmetricObjectProperty"),
    ("object_property", "AsymmetricObjectProperty"),
    ("object_property", "TransitiveObjectProperty"),
    ("data_property", "SubDataPropertyOf"),
    ("data_property", "EquivalentDataProperties"),
    ("data_property", "DisjointDataProperties"),
    ("data_property", "DataPropertyDomain"),
    ("data_property", "DataPropertyRange"),
    ("data_property", "FunctionalDataProperty"),
    ("assertion", "ClassAssertion"),
    ("assertion", "ObjectPropertyAssertion"),
    ("assertion", "DataPropertyAssertion"),
    ("assertion", "NegativeObjectPropertyAssertion"),
    ("assertion", "NegativeDataPropertyAssertion"),
    ("assertion", "SameIndividual"),
    ("assertion", "DifferentIndividuals"),
    ("unknown_kind", "SubPropertyOf (kind unknown)"),
    ("unknown_kind", "PropertyDomain (kind unknown)"),
    ("unknown_kind", "PropertyRange (kind unknown)"),
    ("declaration", "Declaration"),
    ("annotation", "AnnotationAssertion"),
    ("annotation", "SubAnnotationPropertyOf"),
    ("annotation", "AnnotationPropertyDomain"),
    ("annotation", "AnnotationPropertyRange"),
)
GROUP_OF = {kind: group for group, kind in AXIOM_ROWS}
LOGICAL_GROUPS = frozenset({"class", "object_property", "data_property", "assertion", "unknown_kind"})

# Bucket names (D4).
IN_AXIOMS, HEADER, UNDECLARED, UNMAPPED = "in_axioms", "header", "undeclared", "unmapped"

# Fillers inside a class expression: the object's kind follows the restricted property.
_CLASS_LISTS = (f"{OWL}unionOf", f"{OWL}intersectionOf")
_FILLERS = (f"{OWL}someValuesFrom", f"{OWL}allValuesFrom", f"{OWL}onClass", f"{OWL}onDataRange")


class _Graph:
    """The file's triples (deduplicated across graphs) with a subject index."""

    def __init__(self, quads: list[Any]) -> None:
        import pyoxigraph as ox

        self.ox = ox
        seen_quads: set[str] = set()
        seen: set[str] = set()
        graphs: set[str] = set()
        self.triples: list[tuple[Any, str, Any]] = []
        # The distinct quads in file order, and the triple index of each distinct triple (the evidence listing).
        self.quads: list[Any] = []
        self.index_of: dict[str, int] = {}
        for quad in quads:
            identity = str(quad)
            if identity in seen_quads:
                continue
            seen_quads.add(identity)
            self.quads.append(quad)
            if not isinstance(quad.graph_name, ox.DefaultGraph):
                graphs.add(str(quad.graph_name))
            key = str(quad.triple)
            if key in seen:
                continue
            seen.add(key)
            self.index_of[key] = len(self.triples)
            self.triples.append((quad.subject, quad.predicate.value, quad.object))
        self.quad_count = len(seen_quads)
        self.named_graphs = len(graphs)
        self.by_subject: dict[str, list[int]] = {}
        for index, (s, _p, _o) in enumerate(self.triples):
            self.by_subject.setdefault(str(s), []).append(index)
        self.bucket: list[str | None] = [None] * len(self.triples)

    def iri(self, term: Any) -> str | None:
        return term.value if isinstance(term, self.ox.NamedNode) else None

    def is_blank(self, term: Any) -> bool:
        return isinstance(term, self.ox.BlankNode)

    def is_literal(self, term: Any) -> bool:
        return isinstance(term, self.ox.Literal)

    def values(self, subject: Any, predicate: str) -> list[Any]:
        return [self.triples[i][2] for i in self.by_subject.get(str(subject), []) if self.triples[i][1] == predicate]

    def types(self, subject: Any) -> set[str]:
        return {v.value for v in self.values(subject, RDF_TYPE) if isinstance(v, self.ox.NamedNode)}

    def items(self, head: Any) -> list[Any]:
        """The members of an rdf:List (cycles and broken lists stop the walk)."""
        out: list[Any] = []
        seen: set[str] = set()
        node = head
        while self.is_blank(node) and str(node) not in seen:
            seen.add(str(node))
            out.extend(self.values(node, RDF_FIRST))
            rest = self.values(node, RDF_REST)
            node = rest[0] if rest else None
        return out


class _Counter:
    def __init__(self, graph: _Graph) -> None:
        self.g = graph
        self.declared: dict[str, set[str]] = {kind: set() for kind in (*ENTITY_KINDS, UNKNOWN_PROPERTY)}
        self.referenced: dict[str, set[str]] = {kind: set() for kind in (*ENTITY_KINDS, UNKNOWN_PROPERTY)}
        self.axioms: Counter[str] = Counter()
        self.expressions = 0
        self.axiom_annotations = 0
        self.ontology_annotations = 0
        self.imports = 0
        self.undeclared: Counter[str] = Counter()
        self.unmapped: Counter[str] = Counter()
        self.consumed: set[str] = set()
        self.ontologies: set[str] = set()
        self.kinds: dict[str, str] = {}
        # Evidence (UDR-0261 D2): the triple being read, the axiom group it opens, and the triples of each number.
        self.at: int | None = None
        self.group: list[int] | None = None
        self.decl_at: dict[str, dict[str, list[int]]] = {kind: {} for kind in (*ENTITY_KINDS, UNKNOWN_PROPERTY)}
        self.ref_at: dict[str, dict[str, list[int]]] = {kind: {} for kind in (*ENTITY_KINDS, UNKNOWN_PROPERTY)}
        self.axiom_groups: dict[str, list[list[int]]] = {}
        self.expression_groups: list[list[int]] = []
        self.annotated_groups: list[list[int]] = []
        self.header_annotations: list[int] = []
        self.header_imports: list[int] = []
        self.undeclared_at: dict[str, list[int]] = {}
        self.unmapped_at: dict[str, list[int]] = {}

    # ---- kinds ------------------------------------------------------------------------

    def _collect_declarations(self) -> None:
        g = self.g
        for index, (s, p, o) in enumerate(g.triples):
            subject, value = g.iri(s), g.iri(o)
            if p != RDF_TYPE or subject is None or value is None:
                continue
            if value == f"{OWL}Ontology":
                self.ontologies.add(str(s))
            elif value in DECLARATION_TYPES:
                self.declared[DECLARATION_TYPES[value]].add(subject)
                self.decl_at[DECLARATION_TYPES[value]].setdefault(subject, []).append(index)
            elif value in OBJECT_CHARACTERISTICS:
                self.kinds.setdefault(subject, "object")
        for subject in self.declared["ObjectProperty"]:
            self.kinds[subject] = "object"
        for subject in self.declared["DataProperty"]:
            self.kinds.setdefault(subject, "data")
        for subject in self.declared["AnnotationProperty"]:
            self.kinds.setdefault(subject, "annotation")
        for subject in BUILTIN_ANNOTATION_PROPERTIES:
            self.kinds.setdefault(subject, "annotation")
        # A property related to a known one by subPropertyOf / equivalentProperty / inverseOf takes its kind.
        for s, p, o in g.triples:
            a, b = g.iri(s), g.iri(o)
            if a is None or b is None:
                continue
            if p == f"{OWL}inverseOf":
                for x in (a, b):
                    self.kinds.setdefault(x, "object")
            elif p in (f"{RDFS}subPropertyOf", f"{OWL}equivalentProperty") and a in self.kinds:
                self.kinds.setdefault(b, self.kinds[a])

    def kind(self, prop: Any) -> str | None:
        value = self.g.iri(prop)
        return self.kinds.get(value) if value else None

    def _site(self, kind: str, value: str) -> None:
        sites = self.ref_at[kind].setdefault(value, [])
        if self.at is not None and self.at not in sites:
            sites.append(self.at)

    def ref(self, kind: str, term: Any) -> None:
        value = self.g.iri(term)
        if value is not None:
            self.referenced[kind].add(value)
            self._site(kind, value)

    def ref_property(self, term: Any) -> None:
        kind = self.kind(term)
        target = {"object": "ObjectProperty", "data": "DataProperty", "annotation": "AnnotationProperty"}.get(
            kind or ""
        )
        if target:
            self.ref(target, term)

    def ref_literal(self, term: Any) -> None:
        if self.g.is_literal(term) and not term.language:
            datatype = term.datatype.value
            if datatype not in (f"{XSD}string", f"{RDF}langString"):
                self.referenced["Datatype"].add(datatype)
                self._site("Datatype", datatype)

    # ---- buckets ----------------------------------------------------------------------

    def take(self, index: int, bucket: str) -> None:
        if self.g.bucket[index] is None:
            self.g.bucket[index] = bucket
            if bucket == IN_AXIOMS and self.group is not None:
                self.group.append(index)

    def consume(self, node: Any, role: str = "class") -> None:
        """Put a blank node's structure (list cells, class expression) in the referring axiom."""
        g = self.g
        if not g.is_blank(node) or str(node) in self.consumed:
            return
        self.consumed.add(str(node))
        types = g.types(node)
        if types & {f"{OWL}Restriction", f"{OWL}Class"} or any(
            g.values(node, p) for p in (*_CLASS_LISTS, f"{OWL}complementOf", f"{OWL}oneOf", f"{OWL}onProperty")
        ):
            self.expressions += 1
            self.expression_groups.append(list(g.by_subject.get(str(node), [])))
        prop = (g.values(node, f"{OWL}onProperty") or [None])[0]
        if prop is not None:
            self.ref_property(prop)
        outer = self.at
        for index in g.by_subject.get(str(node), []):
            _s, p, o = g.triples[index]
            self.at = index
            self.take(index, IN_AXIOMS)
            if p == RDF_FIRST:
                self._ref_role(role, o)
            elif p == RDF_REST:
                self.consume(o, role)
            elif p in _CLASS_LISTS or p == f"{OWL}complementOf":
                self.operand(o, "class")
            elif p == f"{OWL}oneOf":
                self.consume(o, "individual" if role == "class" else "literal")
            elif p in _FILLERS:
                filler = "datatype" if self.kind(prop) == "data" or p == f"{OWL}onDataRange" else "class"
                self.operand(o, filler)
            elif p == f"{OWL}hasValue":
                if self.kind(prop) == "data":
                    self.ref_literal(o)
                else:
                    self.ref("NamedIndividual", o)
            elif p == f"{OWL}inverseOf":
                self.ref("ObjectProperty", o)
            elif g.is_blank(o):
                self.consume(o, role)
            else:
                self.ref_literal(o)
        self.at = outer

    def _ref_role(self, role: str, term: Any) -> None:
        if role == "class":
            self.ref("Class", term)
        elif role == "datatype":
            self.ref("Datatype", term)
        elif role == "individual":
            self.ref("NamedIndividual", term)
        elif role == "property":
            self.ref_property(term)
        elif role == "object_property":
            self.ref("ObjectProperty", term)
        if self.g.is_blank(term):
            self.consume(term, role)

    def operand(self, term: Any, role: str = "class") -> None:
        """One side of a class axiom: a named class or a class expression."""
        if self.g.is_blank(term):
            self.consume(term, role)
        else:
            self._ref_role(role, term)

    def axiom(self, kind: str, index: int) -> None:
        self.axioms[kind] += 1
        self.group = []
        self.axiom_groups.setdefault(kind, []).append(self.group)
        self.take(index, IN_AXIOMS)

    # ---- passes -----------------------------------------------------------------------

    def run(self) -> None:
        g = self.g
        self._collect_declarations()
        # The ontology header.
        for index, (s, p, o) in enumerate(g.triples):
            if str(s) not in self.ontologies:
                continue
            self.at, self.group = index, None
            self.take(index, HEADER)
            if p == f"{OWL}imports":
                self.imports += 1
                self.header_imports.append(index)
            elif p != RDF_TYPE and self.kind_of_predicate(p) == "annotation":
                self.ontology_annotations += 1
                self.header_annotations.append(index)
                self.ref("AnnotationProperty", g.ox.NamedNode(p))
                self.ref_literal(o)
        # Structures that are an axiom of their own (blank-node subjects).
        for index, (s, p, o) in enumerate(g.triples):
            if p == RDF_TYPE and g.is_blank(s) and g.iri(o) in STRUCTURE_TYPES and str(s) not in self.consumed:
                self.at, self.group = index, None
                self._structure(s, g.iri(o) or "", index)
        # Named subjects first, so a referred blank node is consumed before it is looked at alone.
        order = [i for i, (s, _p, _o) in enumerate(g.triples) if not g.is_blank(s)]
        order += [i for i, (s, _p, _o) in enumerate(g.triples) if g.is_blank(s)]
        for index in order:
            if g.bucket[index] is None:
                self.at, self.group = index, None
                self._statement(index)
        self.group = None
        for index, (_s, p, o) in enumerate(g.triples):
            self.at = index
            if g.bucket[index] in (IN_AXIOMS, HEADER):
                self.ref_literal(o)
            if g.bucket[index] is None:
                g.bucket[index] = UNMAPPED
            if g.bucket[index] == UNMAPPED:
                self.unmapped[p] += 1
                self.unmapped_at.setdefault(p, []).append(index)
        self.at = None

    def kind_of_predicate(self, predicate: str) -> str | None:
        return self.kinds.get(predicate)

    def _structure(self, node: Any, kind: str, type_index: int) -> None:
        g = self.g
        members = g.values(node, f"{OWL}members") or g.values(node, f"{OWL}distinctMembers")
        if kind == f"{OWL}AllDisjointClasses" and members:
            self.axiom("DisjointClasses", type_index)
            self.consume(node, "class")
        elif kind == f"{OWL}AllDisjointProperties" and members:
            first = (g.items(members[0]) or [None])[0]
            self.axiom(
                "DisjointDataProperties" if self.kind(first) == "data" else "DisjointObjectProperties", type_index
            )
            self.consume(node, "property")
        elif kind == f"{OWL}AllDifferent" and members:
            self.axiom("DifferentIndividuals", type_index)
            self.consume(node, "individual")
        elif kind == f"{OWL}NegativePropertyAssertion":
            prop = (g.values(node, f"{OWL}assertionProperty") or [None])[0]
            data = bool(g.values(node, f"{OWL}targetValue")) or self.kind(prop) == "data"
            self.axiom("NegativeDataPropertyAssertion" if data else "NegativeObjectPropertyAssertion", type_index)
            for source in g.values(node, f"{OWL}sourceIndividual"):
                self.ref("NamedIndividual", source)
            for target in g.values(node, f"{OWL}targetIndividual"):
                self.ref("NamedIndividual", target)
            if prop is not None:
                self.ref_property(prop)
            self.consume(node, "individual")
        elif kind in (f"{OWL}Axiom", f"{OWL}Annotation") and g.values(node, f"{OWL}annotatedSource"):
            # An annotated axiom: the annotations belong to the axiom; they add no axiom of their own.
            self.axiom_annotations += 1
            self.group = []
            self.annotated_groups.append(self.group)
            self.take(type_index, IN_AXIOMS)
            self.consume(node, "annotation")

    def _statement(self, index: int) -> None:
        g = self.g
        s, p, o = g.triples[index]
        subject_blank = g.is_blank(s)
        if subject_blank and (g.types(s) & EXPRESSION_TYPES or g.values(s, RDF_FIRST)):
            return  # an orphan class expression or list cell: not mapped
        if p == RDF_TYPE:
            value = g.iri(o)
            if value in DECLARATION_TYPES and not subject_blank:
                self.axiom("Declaration", index)
            elif value in OBJECT_CHARACTERISTICS:
                self.axiom(OBJECT_CHARACTERISTICS[value], index)
                self.ref("ObjectProperty", s)
            elif value == FUNCTIONAL:
                data = self.kind(s) == "data"
                self.axiom("FunctionalDataProperty" if data else "FunctionalObjectProperty", index)
                self.ref("DataProperty" if data else "ObjectProperty", s)
            elif value is not None and (value.startswith(OWL) or value.startswith(RDFS) or value.startswith(RDF)):
                return  # a structural type out of place: not mapped
            else:
                self.axiom("ClassAssertion", index)
                self.operand(o)
                self.ref("NamedIndividual", s)
            return
        handler = _CLASS_AXIOMS.get(p)
        if handler is not None:
            if p == f"{OWL}equivalentClass" and g.iri(s) in self.declared["Datatype"]:
                return  # a datatype definition: not mapped
            self.axiom(handler, index)
            self.operand(s)
            if p == f"{OWL}disjointUnionOf":
                self.consume(o, "class")
            else:
                self.operand(o)
            return
        if p in _PROPERTY_AXIOMS:
            self._property_axiom(index, s, p, o)
            return
        if p in (f"{OWL}sameAs", f"{OWL}differentFrom"):
            self.axiom("SameIndividual" if p == f"{OWL}sameAs" else "DifferentIndividuals", index)
            self.ref("NamedIndividual", s)
            self.ref("NamedIndividual", o)
            return
        if p == f"{OWL}hasKey":
            self.axiom("HasKey", index)
            self.operand(s)
            self.consume(o, "property")
            return
        if p == f"{OWL}propertyChainAxiom":
            self.axiom("SubPropertyChainOf", index)
            self.ref("ObjectProperty", s)
            self.consume(o, "object_property")
            return
        kind = self.kind_of_predicate(p)
        if kind == "annotation":
            self.axiom("AnnotationAssertion", index)
            self.ref("AnnotationProperty", g.ox.NamedNode(p))
            if g.is_blank(o):
                self.consume(o, "annotation")
            return
        if kind == "object" and not g.is_literal(o):
            self.axiom("ObjectPropertyAssertion", index)
            self.ref("ObjectProperty", g.ox.NamedNode(p))
            self.ref("NamedIndividual", s)
            self.ref("NamedIndividual", o)
            return
        if kind == "data" and g.is_literal(o):
            self.axiom("DataPropertyAssertion", index)
            self.ref("DataProperty", g.ox.NamedNode(p))
            self.ref("NamedIndividual", s)
            return
        if kind is None and not p.startswith((RDF, RDFS, OWL)):
            self.take(index, UNDECLARED)
            self.undeclared[p] += 1
            self.undeclared_at.setdefault(p, []).append(index)
            if p not in self.declared[UNKNOWN_PROPERTY]:
                self.referenced[UNKNOWN_PROPERTY].add(p)
                self._site(UNKNOWN_PROPERTY, p)
            return
        # Anything else (a kind mismatch, an unknown OWL construct): not mapped.

    def _property_axiom(self, index: int, s: Any, p: str, o: Any) -> None:
        g = self.g
        kind = self.kind(s)
        if p == f"{OWL}inverseOf":
            if g.is_blank(s):
                return  # an inverse property expression: belongs to the axiom that uses it
            self.axiom("InverseObjectProperties", index)
            self.ref("ObjectProperty", s)
            self.ref("ObjectProperty", o)
            return
        if p == f"{RDFS}subPropertyOf":
            kind = kind or self.kind(o)
            name = {
                "object": "SubObjectPropertyOf",
                "data": "SubDataPropertyOf",
                "annotation": "SubAnnotationPropertyOf",
            }.get(kind or "", "SubPropertyOf (kind unknown)")
            self.axiom(name, index)
            self.ref_property(s)
            self.ref_property(o)
            return
        if p == f"{OWL}equivalentProperty":
            kind = kind or self.kind(o)
            if kind not in ("object", "data"):
                return
            self.axiom("EquivalentDataProperties" if kind == "data" else "EquivalentObjectProperties", index)
            self.ref_property(s)
            self.ref_property(o)
            return
        if p == f"{OWL}propertyDisjointWith":
            kind = kind or self.kind(o)
            if kind not in ("object", "data"):
                return
            self.axiom("DisjointDataProperties" if kind == "data" else "DisjointObjectProperties", index)
            self.ref_property(s)
            self.ref_property(o)
            return
        domain = p == f"{RDFS}domain"
        if kind == "object":
            self.axiom("ObjectPropertyDomain" if domain else "ObjectPropertyRange", index)
            self.ref("ObjectProperty", s)
            self.operand(o)
        elif kind == "data":
            self.axiom("DataPropertyDomain" if domain else "DataPropertyRange", index)
            self.ref("DataProperty", s)
            self.operand(o, "class" if domain else "datatype")
        elif kind == "annotation":
            self.axiom("AnnotationPropertyDomain" if domain else "AnnotationPropertyRange", index)
            self.ref("AnnotationProperty", s)
        else:
            self.axiom("PropertyDomain (kind unknown)" if domain else "PropertyRange (kind unknown)", index)
            if domain:
                self.operand(o)
            elif g.is_blank(o):
                self.consume(o)


_CLASS_AXIOMS = {
    f"{RDFS}subClassOf": "SubClassOf",
    f"{OWL}equivalentClass": "EquivalentClasses",
    f"{OWL}disjointWith": "DisjointClasses",
    f"{OWL}disjointUnionOf": "DisjointUnion",
}
_PROPERTY_AXIOMS = frozenset(
    {
        f"{RDFS}subPropertyOf",
        f"{OWL}equivalentProperty",
        f"{OWL}propertyDisjointWith",
        f"{OWL}inverseOf",
        f"{RDFS}domain",
        f"{RDFS}range",
    }
)


def _capped(counter: Counter[str], key: str) -> tuple[list[dict[str, Any]], bool]:
    rows = [{key: name, "count": count} for name, count in sorted(counter.items(), key=lambda kv: (-kv[1], kv[0]))]
    return rows[:LIST_CAP], len(rows) > LIST_CAP


def entity_sets(counter: _Counter) -> dict[str, tuple[set[str], set[str]]]:
    """Per entity kind (and the unknown-kind property row when it has entries): (declared, referenced only)."""
    out: dict[str, tuple[set[str], set[str]]] = {}
    for kind in ENTITY_KINDS:
        declared = counter.declared[kind]
        out[kind] = (declared, (declared | counter.referenced[kind]) - declared)
    kinds_known = set().union(*(counter.declared[k] | counter.referenced[k] for k in ENTITY_KINDS))
    unknown_declared = counter.declared[UNKNOWN_PROPERTY] - set(counter.kinds)
    unknown_referenced = counter.referenced[UNKNOWN_PROPERTY] - kinds_known - unknown_declared
    if unknown_declared or unknown_referenced:
        out[UNKNOWN_PROPERTY] = (unknown_declared, unknown_referenced)
    return out


def punned_kinds(counter: _Counter) -> dict[str, list[str]]:
    """The IRIs used as more than one entity kind, with their kinds."""
    of_kind: dict[str, list[str]] = {}
    for kind in ENTITY_KINDS:
        for value in counter.declared[kind] | counter.referenced[kind]:
            of_kind.setdefault(value, []).append(kind)
    return {iri: kinds for iri, kinds in of_kind.items() if len(kinds) > 1}


def count(quads: list[Any]) -> tuple[_Graph, _Counter]:
    """Run the counting pass; the graph and the counter keep the evidence (UDR-0261 D2)."""
    graph = _Graph(quads)
    counter = _Counter(graph)
    counter.run()
    return graph, counter


def compute(quads: list[Any]) -> dict[str, Any]:
    """The CTR-0171 v17 metrics of a parsed file (``vocabulary.read_dataset`` quads)."""
    graph, counter = count(quads)

    buckets = Counter(graph.bucket)
    undeclared, undeclared_cut = _capped(counter.undeclared, "iri")
    unmapped, unmapped_cut = _capped(counter.unmapped, "predicate")

    entities = [
        {
            "kind": kind,
            "declared": len(declared),
            "referenced": len(referenced),
            "signature": len(declared | referenced),
        }
        for kind, (declared, referenced) in entity_sets(counter).items()
    ]

    rows = [{"group": group, "kind": kind, "count": counter.axioms[kind]} for group, kind in AXIOM_ROWS]
    rows = [row for row in rows if row["count"]]
    logical = sum(row["count"] for row in rows if row["group"] in LOGICAL_GROUPS)
    declarations = counter.axioms["Declaration"]
    annotation = sum(row["count"] for row in rows if row["group"] == "annotation")

    punned = sorted(
        ({"iri": iri, "kinds": kinds} for iri, kinds in punned_kinds(counter).items()), key=lambda r: r["iri"]
    )
    individuals = counter.declared["NamedIndividual"] | counter.referenced["NamedIndividual"]

    return {
        "metrics_version": METRICS_VERSION,
        "basis": BASIS,
        "triples": {
            "total": len(graph.triples),
            "quads": graph.quad_count,
            "named_graphs": graph.named_graphs,
            IN_AXIOMS: buckets[IN_AXIOMS],
            HEADER: buckets[HEADER],
            UNDECLARED: buckets[UNDECLARED],
            UNMAPPED: buckets[UNMAPPED],
            "undeclared_properties": undeclared,
            "unmapped_predicates": unmapped,
            "truncated": undeclared_cut or unmapped_cut,
        },
        "entities": entities,
        "axioms": {
            "rows": rows,
            "logical": logical,
            "declarations": declarations,
            "annotation": annotation,
            "total": logical + declarations + annotation,
            "anonymous_class_expressions": counter.expressions,
            "axiom_annotations": counter.axiom_annotations,
        },
        "ontology": {"annotations": counter.ontology_annotations, "imports": counter.imports},
        "notes": {
            "undeclared_individuals": len(individuals - counter.declared["NamedIndividual"]),
            "punned": punned[:LIST_CAP],
            "punned_truncated": len(punned) > LIST_CAP,
        },
    }


def metrics_of(data: bytes) -> dict[str, Any]:
    """Parse a stored Turtle / TriG file and count it; ValueError on a syntax error."""
    from app.ontology.vocabulary import read_dataset

    quads, _document = read_dataset(data)
    return compute(quads)
