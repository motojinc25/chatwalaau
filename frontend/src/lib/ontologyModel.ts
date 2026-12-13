/**
 * The ontology editing model (CTR-0169 v3 / CTR-0173 v5, PRP-0198 / PRP-0200, UDR-0180 / UDR-0182).
 *
 * The backend serves a STATEMENT-COMPLETE, resource-centric projection: every
 * quad of the ontology is one statement `{p, o, g?}` of the resource for its
 * subject, with every term typed (RDF 1.2 Term JSON). `g` names the statement's
 * named graph; absent = the default graph (UDR-0182 D1). One resource per subject
 * across all graphs. This module is the ONE
 * place in the frontend that maps those statements to canvas views (entities,
 * datatype properties, relationship edges) and turns canvas / inspector edits
 * into statement edits (UDR-0180 D4). It never parses or serializes RDF text
 * (UDR-0084 D6).
 *
 * Every edit changes only the statements it addresses (UDR-0180 D1): a displayed
 * label is ONE statement, and editing it keeps its language, datatype and
 * direction; other values are untouched; nothing is synthesized.
 *
 * Pure and dependency-free on purpose: the invariant suite runs it under Node.
 */

// ---- Vocabulary ----------------------------------------------------------------

export const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'
export const RDFS = 'http://www.w3.org/2000/01/rdf-schema#'
export const OWL = 'http://www.w3.org/2002/07/owl#'
export const XSD = 'http://www.w3.org/2001/XMLSchema#'
export const CW = 'https://chatwalaau.com/ontology#'

export const RDF_TYPE = `${RDF}type`
export const RDF_REIFIES = `${RDF}reifies`
export const RDF_FIRST = `${RDF}first`
export const RDF_REST = `${RDF}rest`
export const RDF_NIL = `${RDF}nil`
export const RDF_LANG_STRING = `${RDF}langString`
export const RDF_DIR_LANG_STRING = `${RDF}dirLangString`
export const RDFS_LABEL = `${RDFS}label`
export const RDFS_COMMENT = `${RDFS}comment`
export const RDFS_DOMAIN = `${RDFS}domain`
export const RDFS_RANGE = `${RDFS}range`
export const OWL_CLASS = `${OWL}Class`
export const OWL_OBJECT_PROPERTY = `${OWL}ObjectProperty`
export const OWL_DATATYPE_PROPERTY = `${OWL}DatatypeProperty`
export const OWL_ON_DATATYPE = `${OWL}onDatatype`
export const RDFS_CLASS = `${RDFS}Class`
export const RDFS_DATATYPE = `${RDFS}Datatype`
export const RDFS_SUB_CLASS_OF = `${RDFS}subClassOf`
export const RDFS_SUB_PROPERTY_OF = `${RDFS}subPropertyOf`
export const RDF_PROPERTY = `${RDF}Property`
export const XSD_STRING = `${XSD}string`
export const XSD_DECIMAL = `${XSD}decimal`
export const XSD_BOOLEAN = `${XSD}boolean`
export const CW_X = `${CW}x`
export const CW_Y = `${CW}y`
export const CW_EMOJI = `${CW}emoji`
export const CW_COLOR = `${CW}color`
export const CW_CARDINALITY = `${CW}cardinality`
export const CW_IS_KEY = `${CW}isKey`

export const CARDINALITIES = ['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many'] as const
export const DEFAULT_CARDINALITY = 'one-to-many'

// ---- Types (CTR-0169 v2) ---------------------------------------------------------

export type Direction = 'ltr' | 'rtl'

export type Term =
  | { type: 'iri'; value: string }
  | { type: 'bnode'; value: string }
  | { type: 'literal'; value: string; datatype: string; language?: string; direction?: Direction }
  | { type: 'triple'; s: Term; p: string; o: Term }

/** A graph name: an IRI or a blank node (UDR-0182 D1). */
export type GraphTerm = Extract<Term, { type: 'iri' | 'bnode' }>

export interface Statement {
  p: string
  o: Term
  /** The named graph; absent = the default graph. */
  g?: GraphTerm
}

/**
 * A statement as an edit carries it: `g` undefined = keep the edited statement's
 * graph (or, for an added statement, the editor's target graph); `g: null` = the
 * default graph.
 */
export interface StatementInput {
  p: string
  o: Term
  g?: GraphTerm | null
}

/** What the canvas and the search show: every graph, the default graph, or one named graph. */
export type GraphScope = 'all' | 'default' | GraphTerm

export type Role = 'entity' | 'object_property' | 'datatype_property' | 'other'

export interface Resource {
  term: Term
  role: Role
  statements: Statement[]
}

export interface PrefixDecl {
  prefix: string
  iri: string
}

export interface OntologyDocument {
  prefixes: PrefixDecl[]
  base: string | null
  version: string | null
}

export interface OntologyModel {
  document: OntologyDocument
  resources: Resource[]
  /** Named graphs known to the editor (from GET, plus graphs the user added). */
  graphs?: GraphTerm[]
  /** Editor state, never sent: the graph new statements go into (null = default). */
  targetGraph?: GraphTerm | null
}

export interface Diagnostic {
  kind: string
  s: Term
  p: string
  o: Term
  g?: GraphTerm
}

export const EMPTY_MODEL: OntologyModel = {
  document: { prefixes: [], base: null, version: null },
  resources: [],
  graphs: [],
  targetGraph: null,
}

// ---- Term helpers ------------------------------------------------------------------

export function iri(value: string): Term {
  return { type: 'iri', value }
}

export function bnode(value: string): Term {
  return { type: 'bnode', value }
}

/** A literal; with a language it is rdf:langString (or rdf:dirLangString with a direction). */
export function literal(
  value: string,
  options: { datatype?: string; language?: string; direction?: Direction } = {},
): Term {
  if (options.language) {
    return options.direction
      ? {
          type: 'literal',
          value,
          datatype: RDF_DIR_LANG_STRING,
          language: options.language,
          direction: options.direction,
        }
      : { type: 'literal', value, datatype: RDF_LANG_STRING, language: options.language }
  }
  return { type: 'literal', value, datatype: options.datatype || XSD_STRING }
}

/** A canonical, N-Triples-like key: equal keys <=> equal terms. */
export function termKey(term: Term): string {
  switch (term.type) {
    case 'iri':
      return `<${term.value}>`
    case 'bnode':
      return `_:${term.value}`
    case 'literal':
      return `${JSON.stringify(term.value)}^^<${term.datatype}>${term.language ? `@${term.language.toLowerCase()}` : ''}${
        term.direction ? `--${term.direction}` : ''
      }`
    case 'triple':
      return `<<( ${termKey(term.s)} <${term.p}> ${termKey(term.o)} )>>`
  }
}

export function termEquals(a: Term, b: Term): boolean {
  return termKey(a) === termKey(b)
}

/** The key of a statement's graph ('' = the default graph). */
export function graphKey(g: GraphTerm | null | undefined): string {
  return g ? termKey(g) : ''
}

export function statementEquals(a: Statement, b: Statement): boolean {
  return a.p === b.p && termEquals(a.o, b.o) && graphKey(a.g) === graphKey(b.g)
}

/** The same triple (predicate and object), whatever the graph. */
export function sameTriple(a: Statement, b: Statement): boolean {
  return a.p === b.p && termEquals(a.o, b.o)
}

/** The triple term a statement of `subject` denotes (what a reifier points to). */
export function asTriple(subject: Term, statement: Statement): Term {
  return { type: 'triple', s: subject, p: statement.p, o: statement.o }
}

export function localName(value: string): string {
  const hash = value.split('#')
  const tail = hash[hash.length - 1].split('/')
  return tail[tail.length - 1] || value
}

/** A prefixed name when a declared prefix matches (longest namespace wins). */
export function compactIri(value: string, prefixes: PrefixDecl[]): string {
  let best: PrefixDecl | null = null
  for (const decl of prefixes) {
    if (value.startsWith(decl.iri) && (!best || decl.iri.length > best.iri.length)) best = decl
  }
  if (!best) return `<${value}>`
  const local = value.slice(best.iri.length)
  return /^[\p{L}\p{N}_-]*$/u.test(local) ? `${best.prefix}:${local}` : `<${value}>`
}

/** Expand `prefix:local`, `<iri>` or an absolute IRI; null when unresolvable. */
export function expandIri(text: string, prefixes: PrefixDecl[]): string | null {
  const value = text.trim()
  if (!value) return null
  if (value.startsWith('<') && value.endsWith('>')) return value.slice(1, -1) || null
  const colon = value.indexOf(':')
  if (colon >= 0) {
    const decl = prefixes.find((p) => p.prefix === value.slice(0, colon))
    if (decl) return decl.iri + value.slice(colon + 1)
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) return value
  }
  return null
}

export function formatDecimal(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

// ---- Resources ---------------------------------------------------------------------

export function resourceKey(resource: Resource): string {
  return termKey(resource.term)
}

/** Ranges that make an rdf:Property an attribute, besides xsd: and declared datatypes (UDR-0185 D1). */
export const LITERAL_RANGES = new Set([
  `${RDFS}Literal`,
  RDF_LANG_STRING,
  RDF_DIR_LANG_STRING,
  `${RDF}JSON`,
  `${RDF}HTML`,
  `${RDF}XMLLiteral`,
  `${RDF}PlainLiteral`,
])

/** True for a term typed rdfs:Datatype or carrying owl:onDatatype (a datatype restriction). */
export function declaresDatatype(statements: Statement[]): boolean {
  return statements.some(
    (s) => s.p === OWL_ON_DATATYPE || (s.p === RDF_TYPE && s.o.type === 'iri' && s.o.value === RDFS_DATATYPE),
  )
}

/** Answers "does the model declare the term with this key as a datatype?". */
export type DatatypeLookup = (key: string) => boolean

const NO_DATATYPES: DatatypeLookup = () => false

export function isLiteralRange(term: Term, isDatatype: DatatypeLookup = NO_DATATYPES): boolean {
  if (term.type === 'iri' && (LITERAL_RANGES.has(term.value) || term.value.startsWith(XSD))) return true
  return (term.type === 'iri' || term.type === 'bnode') && isDatatype(termKey(term))
}

/**
 * The display role of a resource (UDR-0185 D1) -- the same rules table the backend
 * runs on GET (`classify_role`); `tests/fixtures/ontology_roles/cases.json` pins
 * both (D2). Never stored, never written.
 */
export function roleOf(term: Term, statements: Statement[], isDatatype: DatatypeLookup = NO_DATATYPES): Role {
  if (term.type !== 'iri') return 'other'
  const types = new Set(
    statements.filter((s) => s.p === RDF_TYPE && s.o.type === 'iri').map((s) => (s.o as { value: string }).value),
  )
  if (types.has(OWL_CLASS) || (types.has(RDFS_CLASS) && !types.has(RDFS_DATATYPE))) return 'entity'
  if (types.has(OWL_OBJECT_PROPERTY)) return 'object_property'
  if (types.has(OWL_DATATYPE_PROPERTY)) return 'datatype_property'
  if (types.has(RDF_PROPERTY)) {
    const ranges = statements.filter((s) => s.p === RDFS_RANGE).map((s) => s.o)
    if (ranges.length === 0) return 'other'
    return ranges.every((r) => isLiteralRange(r, isDatatype)) ? 'datatype_property' : 'object_property'
  }
  return 'other'
}

/** Every resource with its role, classified against the whole list (UDR-0185 D1 / D2). */
export function classifyResources(resources: Resource[]): Resource[] {
  const datatypes = new Set(resources.filter((r) => declaresDatatype(r.statements)).map(resourceKey))
  const isDatatype: DatatypeLookup = (key) => datatypes.has(key)
  return resources.map((r) => {
    const role = roleOf(r.term, r.statements, isDatatype)
    return role === r.role ? r : { ...r, role }
  })
}

export function findResource(model: OntologyModel, key: string): Resource | undefined {
  return model.resources.find((r) => resourceKey(r) === key)
}

export function iriObjects(resource: Resource | undefined, predicate: string): string[] {
  if (!resource) return []
  return resource.statements
    .filter((s) => s.p === predicate && s.o.type === 'iri')
    .map((s) => (s.o as { value: string }).value)
}

function objects(resource: Resource | undefined, predicate: string): Term[] {
  return resource ? resource.statements.filter((s) => s.p === predicate).map((s) => s.o) : []
}

/**
 * The index of the literal shown for `predicate`: untagged / xsd:string first,
 * then English, then the first by language tag. -1 when there is none.
 */
export function pickLiteralIndex(resource: Resource | undefined, predicate: string): number {
  if (!resource) return -1
  let best = -1
  let bestRank = Number.POSITIVE_INFINITY
  let bestTag = ''
  resource.statements.forEach((s, index) => {
    if (s.p !== predicate || s.o.type !== 'literal') return
    const tag = (s.o.language ?? '').toLowerCase()
    const rank = !tag ? 0 : tag === 'en' || tag.startsWith('en-') ? 1 : 2
    if (rank < bestRank || (rank === bestRank && rank === 2 && tag < bestTag)) {
      best = index
      bestRank = rank
      bestTag = tag
    }
  })
  return best
}

export function displayLiteral(resource: Resource | undefined, predicate: string): string {
  const index = pickLiteralIndex(resource, predicate)
  if (!resource || index < 0) return ''
  return (resource.statements[index].o as { value: string }).value
}

/** Other literal values of `predicate` (shown as language chips next to the displayed one). */
export function otherLiterals(resource: Resource | undefined, predicate: string): Term[] {
  const index = pickLiteralIndex(resource, predicate)
  if (!resource) return []
  return resource.statements
    .filter((s, i) => s.p === predicate && s.o.type === 'literal' && i !== index)
    .map((s) => s.o)
}

function firstNumber(resource: Resource | undefined, predicate: string): number | null {
  for (const term of objects(resource, predicate)) {
    if (term.type !== 'literal') continue
    const value = Number(term.value)
    if (term.value.trim() !== '' && Number.isFinite(value)) return value
  }
  return null
}

function isTrue(term: Term): boolean {
  return term.type === 'literal' && ['true', '1'].includes(term.value.trim().toLowerCase())
}

// ---- Canvas views ---------------------------------------------------------------

export interface DatatypePropertyView {
  iri: string
  key: string
  label: string
  /** The single IRI range, or null when the range is absent, multiple or an expression. */
  rangeIri: string | null
  /** True when a range exists but is not a single IRI (a class expression or several ranges). */
  rangeIsExpression: boolean
  isKey: boolean
  /** Listed under more than one entity (several domains = their intersection in OWL). */
  shared: boolean
}

export interface EntityView {
  iri: string
  key: string
  label: string
  comment: string
  emoji: string
  color: string
  x: number | null
  y: number | null
  properties: DatatypePropertyView[]
}

export interface RelationshipEdgeView {
  id: string
  iri: string
  key: string
  source: string
  target: string
  label: string
  cardinality: string
}

function withExtra(entities: Set<string>, extra: Set<string> | undefined): Set<string> {
  if (!extra || extra.size === 0) return entities
  return new Set([...entities, ...extra])
}

export function entityIris(model: OntologyModel): Set<string> {
  return new Set(
    model.resources
      .filter((r) => r.role === 'entity' && r.term.type === 'iri')
      .map((r) => (r.term as { value: string }).value),
  )
}

export function datatypePropertyView(resource: Resource, entities: Set<string>): DatatypePropertyView {
  const value = (resource.term as { value: string }).value
  const ranges = objects(resource, RDFS_RANGE)
  const domains = iriObjects(resource, RDFS_DOMAIN).filter((d) => entities.has(d))
  return {
    iri: value,
    key: resourceKey(resource),
    label: displayLiteral(resource, RDFS_LABEL) || localName(value),
    rangeIri: ranges.length === 1 && ranges[0].type === 'iri' ? ranges[0].value : null,
    rangeIsExpression: ranges.length > 1 || (ranges.length === 1 && ranges[0].type !== 'iri'),
    isKey: objects(resource, CW_IS_KEY).some(isTrue),
    shared: domains.length > 1,
  }
}

export function entityViews(model: OntologyModel): EntityView[] {
  const entities = entityIris(model)
  const propertiesByEntity = new Map<string, DatatypePropertyView[]>()
  for (const resource of model.resources) {
    if (resource.role !== 'datatype_property') continue
    const view = datatypePropertyView(resource, entities)
    for (const domain of new Set(iriObjects(resource, RDFS_DOMAIN))) {
      if (!entities.has(domain)) continue
      const list = propertiesByEntity.get(domain) ?? []
      list.push(view)
      propertiesByEntity.set(domain, list)
    }
  }
  return model.resources
    .filter((r) => r.role === 'entity')
    .map((resource) => {
      const value = (resource.term as { value: string }).value
      return {
        iri: value,
        key: resourceKey(resource),
        label: displayLiteral(resource, RDFS_LABEL) || localName(value),
        comment: displayLiteral(resource, RDFS_COMMENT),
        emoji: displayLiteral(resource, CW_EMOJI),
        color: displayLiteral(resource, CW_COLOR),
        x: firstNumber(resource, CW_X),
        y: firstNumber(resource, CW_Y),
        properties: (propertiesByEntity.get(value) ?? []).sort((a, b) => a.iri.localeCompare(b.iri)),
      }
    })
}

/**
 * One edge per (domain entity, range entity) pair of every object property (UDR-0180 D5).
 * `extra` adds the imported classes drawn as faded nodes (UDR-0189 D8).
 */
export function relationshipEdges(model: OntologyModel, extra?: Set<string>): RelationshipEdgeView[] {
  const entities = withExtra(entityIris(model), extra)
  const edges: RelationshipEdgeView[] = []
  for (const resource of model.resources) {
    if (resource.role !== 'object_property') continue
    const value = (resource.term as { value: string }).value
    const sources = [...new Set(iriObjects(resource, RDFS_DOMAIN))].filter((d) => entities.has(d))
    const targets = [...new Set(iriObjects(resource, RDFS_RANGE))].filter((r) => entities.has(r))
    const label = displayLiteral(resource, RDFS_LABEL) || localName(value)
    const cardinality = displayLiteral(resource, CW_CARDINALITY) || DEFAULT_CARDINALITY
    for (const source of sources) {
      for (const target of targets) {
        edges.push({
          id: `${value}|${source}|${target}`,
          iri: value,
          key: resourceKey(resource),
          source,
          target,
          label,
          cardinality,
        })
      }
    }
  }
  return edges
}

// ---- Class hierarchy (UDR-0185 D3 / D5 / D6) -----------------------------------------

export interface SubclassEdgeView {
  id: string
  /** The subclass (edge source). */
  source: string
  /** The superclass (edge target, the arrow end). */
  target: string
}

/**
 * One "is a" edge per IRI `S rdfs:subClassOf O` where both are entities (blank-node
 * superclasses are not drawn). `extra` adds the faded imported classes (UDR-0189 D8).
 */
export function subclassEdges(model: OntologyModel, extra?: Set<string>): SubclassEdgeView[] {
  const entities = withExtra(entityIris(model), extra)
  const seen = new Set<string>()
  const edges: SubclassEdgeView[] = []
  for (const resource of model.resources) {
    if (resource.role !== 'entity' || resource.term.type !== 'iri') continue
    const source = resource.term.value
    for (const target of iriObjects(resource, RDFS_SUB_CLASS_OF)) {
      const id = `isa|${source}|${target}`
      if (!entities.has(target) || seen.has(id)) continue
      seen.add(id)
      edges.push({ id, source, target })
    }
  }
  return edges
}

/** Add `sub rdfs:subClassOf sup` (one statement; a self link is refused, an existing one is kept as is). */
export function addSubclassOf(model: OntologyModel, sub: string, sup: string): OntologyModel {
  if (sub === sup) return model
  return applyStatementEdit(model, termKey(iri(sub)), {
    index: null,
    statement: { p: RDFS_SUB_CLASS_OF, o: iri(sup) },
  })
}

/** Remove the `sub rdfs:subClassOf sup` statement(s) the canvas shows for `scope`. */
export function removeSubclassOf(
  model: OntologyModel,
  sub: string,
  sup: string,
  scope: GraphScope = 'all',
): OntologyModel {
  const key = termKey(iri(sub))
  return withResource(model, key, (r) => {
    if (!r) return null
    const statements = r.statements.filter(
      (s) => !(s.p === RDFS_SUB_CLASS_OF && s.o.type === 'iri' && s.o.value === sup && inScope(s, scope)),
    )
    return statements.length === 0 ? null : { ...r, statements }
  })
}

/** The IRI superclasses of an entity, and the entities naming it as theirs. */
export function classHierarchy(model: OntologyModel, entityIri: string): { supers: string[]; subs: string[] } {
  const supers = [...new Set(iriObjects(findResource(model, termKey(iri(entityIri))), RDFS_SUB_CLASS_OF))]
  const subs = model.resources
    .filter((r) => r.term.type === 'iri' && iriObjects(r, RDFS_SUB_CLASS_OF).includes(entityIri))
    .map((r) => (r.term as { value: string }).value)
  return { supers: supers.sort(), subs: [...new Set(subs)].sort() }
}

// PRP-0212 (UDR-0194 D12): the SHACL vocabulary is a W3C vocabulary too -- sh:NodeShape is
// neither an undeclared class nor a class of individuals.
const SH_NAMESPACE = 'http://www.w3.org/ns/shacl#'
const RESERVED_NAMESPACES = [RDF, RDFS, OWL, XSD, SH_NAMESPACE]
const CLASS_USE_PREDICATES = new Set([RDFS_SUB_CLASS_OF, RDFS_DOMAIN, RDFS_RANGE])

/**
 * IRIs used as classes (either side of rdfs:subClassOf, an rdfs:domain / rdfs:range
 * object) that the ontology does not declare: not drawn (UDR-0185 D5), marked in
 * the inspector. Literal-like ranges and the rdf / rdfs / owl / xsd namespaces are
 * never counted, nor terms the imported vocabulary declares (`declaredElsewhere`,
 * UDR-0189 D7).
 */
export function undeclaredClasses(model: OntologyModel, declaredElsewhere?: Set<string>): Set<string> {
  const entities = withExtra(entityIris(model), declaredElsewhere)
  const datatypes = new Set(model.resources.filter((r) => declaresDatatype(r.statements)).map(resourceKey))
  const isDatatype: DatatypeLookup = (key) => datatypes.has(key)
  const out = new Set<string>()
  const consider = (term: Term) => {
    if (term.type !== 'iri' || entities.has(term.value) || isLiteralRange(term, isDatatype)) return
    if (RESERVED_NAMESPACES.some((ns) => term.value.startsWith(ns))) return
    out.add(term.value)
  }
  for (const resource of model.resources) {
    for (const statement of resource.statements) {
      if (!CLASS_USE_PREDICATES.has(statement.p)) continue
      consider(statement.o)
      if (statement.p === RDFS_SUB_CLASS_OF) consider(resource.term)
    }
  }
  return out
}

/** True when this statement uses (or, for rdfs:subClassOf, is made by) an undeclared class. */
export function usesUndeclaredClass(undeclared: Set<string>, subject: Term, statement: Statement): boolean {
  if (!CLASS_USE_PREDICATES.has(statement.p)) return false
  if (statement.o.type === 'iri' && undeclared.has(statement.o.value)) return true
  return statement.p === RDFS_SUB_CLASS_OF && subject.type === 'iri' && undeclared.has(subject.value)
}

// ---- Vocabulary style for new terms (UDR-0185 D4) --------------------------------------

export type VocabularyStyle = 'owl' | 'rdfs'

/** OWL when anything uses the owl: namespace; else RDFS when rdfs:Class / rdf:Property is declared; else OWL. */
export function vocabularyStyle(model: OntologyModel): VocabularyStyle {
  let rdfs = false
  for (const resource of model.resources) {
    for (const s of resource.statements) {
      if (s.p.startsWith(OWL)) return 'owl'
      if (s.p !== RDF_TYPE || s.o.type !== 'iri') continue
      if (s.o.value.startsWith(OWL)) return 'owl'
      if (s.o.value === RDFS_CLASS || s.o.value === RDF_PROPERTY) rdfs = true
    }
  }
  return rdfs ? 'rdfs' : 'owl'
}

/** How the toolbar explains the detected style. */
export function vocabularyStyleReason(style: VocabularyStyle, model: OntologyModel): string {
  if (style === 'rdfs') return 'This ontology uses RDFS only (rdfs:Class / rdf:Property), so new terms are RDFS too.'
  return model.resources.length === 0
    ? 'New terms use OWL (owl:Class, owl:ObjectProperty, owl:DatatypeProperty).'
    : 'This ontology uses OWL terms, so new terms are OWL too.'
}

/** How many statements use each blank node as their object (nesting is for count 1). */
export function blankReferenceCounts(model: OntologyModel): Map<string, number> {
  const counts = new Map<string, number>()
  for (const resource of model.resources) {
    for (const statement of resource.statements) {
      if (statement.o.type === 'bnode') {
        const key = termKey(statement.o)
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
  }
  return counts
}

/**
 * Keys of the resources the canvas draws (entities, their properties, drawable
 * relationships). `extra` adds the faded imported classes (UDR-0189 D8).
 */
export function canvasResourceKeys(model: OntologyModel, extra?: Set<string>): Set<string> {
  const entities = withExtra(entityIris(model), extra)
  const keys = new Set<string>()
  for (const resource of model.resources) {
    if (resource.role === 'entity') keys.add(resourceKey(resource))
    else if (resource.role === 'datatype_property') {
      if (iriObjects(resource, RDFS_DOMAIN).some((d) => entities.has(d))) keys.add(resourceKey(resource))
    }
  }
  for (const edge of relationshipEdges(model, extra)) keys.add(edge.key)
  return keys
}

/**
 * The resources listed in the inspector's Resources tab (UDR-0180 D9): everything
 * the canvas does not draw, except blank nodes referenced exactly once, which are
 * shown nested where they are used. The tab passes `individuals: false`: individuals
 * live in the Data view (UDR-0187 D8, UDR-0180 amendment A4).
 */
export function inspectorResources(
  model: OntologyModel,
  options: { individuals?: boolean; extraEntities?: Set<string> } = {},
): Resource[] {
  const drawn = canvasResourceKeys(model, options.extraEntities)
  const refs = blankReferenceCounts(model)
  const withIndividuals = options.individuals ?? true
  return model.resources.filter((r) => {
    const key = resourceKey(r)
    if (drawn.has(key)) return false
    if (!withIndividuals && isIndividual(r)) return false
    return !(r.term.type === 'bnode' && refs.get(key) === 1)
  })
}

// ---- Graphs (UDR-0182 D1 / D4) -------------------------------------------------------

/** Every named graph: the known ones first, then any a statement uses (first-seen order). */
export function graphsOf(model: OntologyModel): GraphTerm[] {
  const out = new Map<string, GraphTerm>()
  for (const g of model.graphs ?? []) out.set(termKey(g), g)
  for (const resource of model.resources) {
    for (const statement of resource.statements) {
      if (statement.g && !out.has(termKey(statement.g))) out.set(termKey(statement.g), statement.g)
    }
  }
  return [...out.values()]
}

export function inScope(statement: Statement, scope: GraphScope): boolean {
  if (scope === 'all') return true
  if (scope === 'default') return !statement.g
  return graphKey(statement.g) === termKey(scope)
}

const LAYOUT_PREDICATES = new Set([CW_X, CW_Y])

/**
 * The model without the statements of `hidden` graphs (graph keys), layout kept: the
 * declared SHACL shapes graphs are not drawn as data (PRP-0212, UDR-0194 D12).
 */
export function withoutGraphs(model: OntologyModel, hidden: Set<string>): OntologyModel {
  if (hidden.size === 0) return model
  const resources: Resource[] = []
  for (const resource of model.resources) {
    const kept = resource.statements.filter((s) => !s.g || !hidden.has(termKey(s.g)))
    if (kept.length === 0) continue
    if (kept.every((s) => LAYOUT_PREDICATES.has(s.p)) && kept.length < resource.statements.length) continue
    resources.push(kept.length === resource.statements.length ? resource : { ...resource, statements: kept })
  }
  return { ...model, resources: classifyResources(resources) }
}

/**
 * The model the canvas draws for a graph selection: only statements in `scope`,
 * plus the layout statements (always in the default graph, UDR-0182 D3). Resources
 * with nothing left are hidden, never removed from the real model.
 */
export function scopeModel(model: OntologyModel, scope: GraphScope): OntologyModel {
  if (scope === 'all') return model
  const resources: Resource[] = []
  for (const resource of model.resources) {
    const kept = resource.statements.filter((s) => inScope(s, scope))
    if (kept.length === 0) continue
    const layout = resource.statements.filter((s) => LAYOUT_PREDICATES.has(s.p) && !kept.includes(s))
    resources.push({ ...resource, statements: [...kept, ...layout] })
  }
  return { ...model, resources: classifyResources(resources) }
}

/** True when the triple of statement `index` of `key` is asserted again in another graph. */
export function assertedElsewhere(model: OntologyModel, key: string, index: number): boolean {
  const resource = findResource(model, key)
  const statement = resource?.statements[index]
  if (!resource || !statement) return false
  return resource.statements.some((s, i) => i !== index && sameTriple(s, statement))
}

/** A statement with `g` resolved (undefined -> `fallback`, null -> the default graph). */
function resolveGraph(input: StatementInput, fallback: GraphTerm | null | undefined): Statement {
  const g = input.g === undefined ? fallback : input.g
  return g ? { p: input.p, o: input.o, g } : { p: input.p, o: input.o }
}

// ---- Edits (all pure; each returns a new model) -----------------------------------

function withResource(
  model: OntologyModel,
  key: string,
  update: (resource: Resource | undefined) => Resource | null,
): OntologyModel {
  const index = model.resources.findIndex((r) => resourceKey(r) === key)
  const current = index >= 0 ? model.resources[index] : undefined
  const next = update(current)
  const resources = [...model.resources]
  if (next === null) {
    if (index >= 0) resources.splice(index, 1)
  } else {
    // Reclassify only the edited resource, looking its ranges up in the model (UDR-0185 D2).
    const isDatatype: DatatypeLookup = (k) => {
      const found = k === key ? next : resources.find((r) => resourceKey(r) === k)
      return found ? declaresDatatype(found.statements) : false
    }
    const normalized = { ...next, role: roleOf(next.term, next.statements, isDatatype) }
    if (index >= 0) resources[index] = normalized
    else resources.push(normalized)
  }
  // A datatype declaration changed: every rdf:Property may change kind (D2).
  const datatypeBefore = current ? declaresDatatype(current.statements) : false
  const datatypeAfter = next ? declaresDatatype(next.statements) : false
  if (datatypeBefore !== datatypeAfter) return { ...model, resources: classifyResources(resources) }
  return { ...model, resources }
}

function termFromKey(model: OntologyModel, key: string): Term | null {
  const found = findResource(model, key)
  if (found) return found.term
  if (key.startsWith('<') && key.endsWith('>')) return iri(key.slice(1, -1))
  if (key.startsWith('_:')) return bnode(key.slice(2))
  return null
}

/** A statement edit: index null = add, statement null = remove. */
export interface StatementEdit {
  index: number | null
  statement: StatementInput | null
}

/** Reifiers pointing at the statement `index` of `key` (resources with rdf:reifies <<( s p o )>>). */
export function reifiersOf(model: OntologyModel, key: string, index: number): string[] {
  const resource = findResource(model, key)
  const statement = resource?.statements[index]
  if (!resource || !statement) return []
  const target = termKey(asTriple(resource.term, statement))
  return model.resources
    .filter((r) => r.statements.some((s) => s.p === RDF_REIFIES && termKey(s.o) === target))
    .map(resourceKey)
}

/**
 * Apply one statement edit. When `followReifiers` is true and the edited statement
 * is reified, every `rdf:reifies` triple term pointing at the old statement is
 * re-pointed at the new one (PRP-0198 Q4: the default) -- unless the old triple is
 * still asserted in another graph, whose occurrence the reifiers may describe
 * (UDR-0182 D9).
 *
 * Graphs: an edited statement keeps its graph unless the edit names one; an added
 * statement goes into the editor's target graph, except layout (`cw:x` / `cw:y`),
 * which always stays in the default graph (UDR-0182 D3).
 */
export function applyStatementEdit(
  model: OntologyModel,
  key: string,
  edit: StatementEdit,
  followReifiers = true,
): OntologyModel {
  const subject = termFromKey(model, key)
  if (!subject) return model
  const before = edit.index !== null ? findResource(model, key)?.statements[edit.index] : undefined
  const fallback = before ? before.g : LAYOUT_PREDICATES.has(edit.statement?.p ?? '') ? null : model.targetGraph
  const after = edit.statement ? resolveGraph(edit.statement, fallback) : null
  let next = withResource(model, key, (resource) => {
    const statements = [...(resource?.statements ?? [])]
    if (edit.index === null) {
      if (after && !statements.some((s) => statementEquals(s, after))) statements.push(after)
    } else if (after === null) {
      statements.splice(edit.index, 1)
    } else {
      statements[edit.index] = after
    }
    if (statements.length === 0) return null
    return { term: resource?.term ?? subject, role: resource?.role ?? 'other', statements }
  })
  const stillAsserted = before
    ? (findResource(next, key)?.statements.some((s) => sameTriple(s, before)) ?? false)
    : false
  if (followReifiers && before && after && !stillAsserted) {
    const oldKey = termKey(asTriple(subject, before))
    const replacement = asTriple(subject, after)
    next = {
      ...next,
      resources: next.resources.map((r) =>
        r.statements.some((s) => s.p === RDF_REIFIES && termKey(s.o) === oldKey)
          ? {
              ...r,
              statements: r.statements.map((s) =>
                s.p === RDF_REIFIES && termKey(s.o) === oldKey ? { ...s, o: replacement } : s,
              ),
            }
          : r,
      ),
    }
  }
  return next
}

/** The edit that sets the DISPLAYED literal of `predicate` to `text` (keeps language / datatype / direction). */
export function displayedLiteralEdit(
  resource: Resource | undefined,
  predicate: string,
  text: string,
): StatementEdit | null {
  const index = pickLiteralIndex(resource, predicate)
  if (index < 0 || !resource) {
    return text ? { index: null, statement: { p: predicate, o: literal(text) } } : null
  }
  if (!text) return { index, statement: null }
  const current = resource.statements[index].o as Extract<Term, { type: 'literal' }>
  if (current.value === text) return null
  return { index, statement: { p: predicate, o: { ...current, value: text } } }
}

/** The edit that sets the FIRST object of `predicate` (or adds it); null removes that one statement. */
export function firstObjectEdit(
  resource: Resource | undefined,
  predicate: string,
  term: Term | null,
): StatementEdit | null {
  const index = resource ? resource.statements.findIndex((s) => s.p === predicate) : -1
  if (index < 0) return term ? { index: null, statement: { p: predicate, o: term } } : null
  if (term === null) return { index, statement: null }
  if (termEquals((resource as Resource).statements[index].o, term)) return null
  return { index, statement: { p: predicate, o: term } }
}

export function applyEdits(model: OntologyModel, key: string, edits: (StatementEdit | null)[]): OntologyModel {
  let next = model
  for (const edit of edits) if (edit) next = applyStatementEdit(next, key, edit, true)
  return next
}

/** Write `cw:x` / `cw:y` of an entity (only ever called for a user layout action, UDR-0180 D7). */
export function setPosition(model: OntologyModel, entityIri: string, x: number, y: number): OntologyModel {
  const key = termKey(iri(entityIri))
  let next = model
  const xEdit = firstObjectEdit(findResource(next, key), CW_X, literal(formatDecimal(x), { datatype: XSD_DECIMAL }))
  if (xEdit) next = applyStatementEdit(next, key, xEdit)
  const yEdit = firstObjectEdit(findResource(next, key), CW_Y, literal(formatDecimal(y), { datatype: XSD_DECIMAL }))
  if (yEdit) next = applyStatementEdit(next, key, yEdit)
  return next
}

/** Add statements to a resource; statements without a graph go into the target graph (layout: default). */
export function addResource(model: OntologyModel, term: Term, statements: StatementInput[]): OntologyModel {
  const resolved = statements.map((s) => resolveGraph(s, LAYOUT_PREDICATES.has(s.p) ? null : model.targetGraph))
  return withResource(model, termKey(term), (resource) => {
    const merged = [...(resource?.statements ?? [])]
    for (const statement of resolved) if (!merged.some((s) => statementEquals(s, statement))) merged.push(statement)
    return { term, role: 'other', statements: merged }
  })
}

export function removeResource(model: OntologyModel, key: string): OntologyModel {
  return withResource(model, key, () => null)
}

/**
 * Rewrite the statements of `subject`: drop those `drop` matches, then add `add` (no
 * duplicates). A subject left without statements is removed. Used by the Shapes table
 * (PRP-0212, UDR-0194 D11) -- statements it does not touch are kept as they are.
 */
export function rewriteStatements(
  model: OntologyModel,
  subject: Term,
  drop: (statement: Statement) => boolean,
  add: Statement[],
): OntologyModel {
  return withResource(model, termKey(subject), (resource) => {
    const kept = (resource?.statements ?? []).filter((s) => !drop(s))
    for (const statement of add) if (!kept.some((s) => statementEquals(s, statement))) kept.push(statement)
    if (kept.length === 0) return null
    return { term: subject, role: resource?.role ?? 'other', statements: kept }
  })
}

export function createEntity(
  model: OntologyModel,
  entityIri: string,
  label: string,
  x: number,
  y: number,
  style: VocabularyStyle = 'owl',
): OntologyModel {
  return addResource(model, iri(entityIri), [
    { p: RDF_TYPE, o: iri(style === 'rdfs' ? RDFS_CLASS : OWL_CLASS) },
    { p: RDFS_LABEL, o: literal(label) },
    { p: CW_X, o: literal(formatDecimal(x), { datatype: XSD_DECIMAL }) },
    { p: CW_Y, o: literal(formatDecimal(y), { datatype: XSD_DECIMAL }) },
  ])
}

export function createRelationship(
  model: OntologyModel,
  relIri: string,
  source: string,
  target: string,
  style: VocabularyStyle = 'owl',
): OntologyModel {
  return addResource(model, iri(relIri), [
    { p: RDF_TYPE, o: iri(style === 'rdfs' ? RDF_PROPERTY : OWL_OBJECT_PROPERTY) },
    { p: RDFS_LABEL, o: literal('relates to') },
    { p: RDFS_DOMAIN, o: iri(source) },
    { p: RDFS_RANGE, o: iri(target) },
    { p: CW_CARDINALITY, o: literal(DEFAULT_CARDINALITY) },
  ])
}

export function createDatatypeProperty(
  model: OntologyModel,
  propIri: string,
  domain: string,
  style: VocabularyStyle = 'owl',
): OntologyModel {
  return addResource(model, iri(propIri), [
    { p: RDF_TYPE, o: iri(style === 'rdfs' ? RDF_PROPERTY : OWL_DATATYPE_PROPERTY) },
    { p: RDFS_LABEL, o: literal('property') },
    { p: RDFS_DOMAIN, o: iri(domain) },
    { p: RDFS_RANGE, o: iri(XSD_STRING) },
  ])
}

/** Toggle the KEY attribute: on adds `cw:isKey true`, off removes the true-valued statements only. */
export function setIsKey(model: OntologyModel, propIri: string, on: boolean): OntologyModel {
  const key = termKey(iri(propIri))
  const resource = findResource(model, key)
  if (!resource) return model
  if (on) {
    if (resource.statements.some((s) => s.p === CW_IS_KEY && isTrue(s.o))) return model
    return applyStatementEdit(model, key, {
      index: null,
      statement: { p: CW_IS_KEY, o: literal('true', { datatype: XSD_BOOLEAN }) },
    })
  }
  return withResource(model, key, (r) =>
    r ? { ...r, statements: r.statements.filter((s) => !(s.p === CW_IS_KEY && isTrue(s.o))) } : null,
  )
}

// ---- Property characteristics (UDR-0186 D3 / D4) -------------------------------------

/** The seven OWL property characteristics, each one `p rdf:type <iri>` statement. */
export const CHARACTERISTICS = [
  { key: 'functional', label: 'Functional', iri: `${OWL}FunctionalProperty` },
  { key: 'inverseFunctional', label: 'Inverse functional', iri: `${OWL}InverseFunctionalProperty` },
  { key: 'transitive', label: 'Transitive', iri: `${OWL}TransitiveProperty` },
  { key: 'symmetric', label: 'Symmetric', iri: `${OWL}SymmetricProperty` },
  { key: 'asymmetric', label: 'Asymmetric', iri: `${OWL}AsymmetricProperty` },
  { key: 'reflexive', label: 'Reflexive', iri: `${OWL}ReflexiveProperty` },
  { key: 'irreflexive', label: 'Irreflexive', iri: `${OWL}IrreflexiveProperty` },
] as const

export type Characteristic = (typeof CHARACTERISTICS)[number]['key']

function characteristicIri(characteristic: Characteristic): string {
  return (CHARACTERISTICS.find((c) => c.key === characteristic) as { iri: string }).iri
}

function isCharacteristicStatement(statement: Statement, typeIri: string): boolean {
  return statement.p === RDF_TYPE && statement.o.type === 'iri' && statement.o.value === typeIri
}

/** The characteristics a property has: its rdf:type statement exists in any graph. */
export function propertyCharacteristics(resource: Resource | undefined): Set<Characteristic> {
  const out = new Set<Characteristic>()
  if (!resource) return out
  for (const c of CHARACTERISTICS) {
    if (resource.statements.some((s) => isCharacteristicStatement(s, c.iri))) out.add(c.key)
  }
  return out
}

/** The graphs holding a characteristic's statements (null = the default graph), for the tooltip. */
export function characteristicGraphs(
  resource: Resource | undefined,
  characteristic: Characteristic,
): (GraphTerm | null)[] {
  if (!resource) return []
  const typeIri = characteristicIri(characteristic)
  return resource.statements.filter((s) => isCharacteristicStatement(s, typeIri)).map((s) => s.g ?? null)
}

/**
 * Turn a characteristic on (add ONE `rdf:type` statement in the target graph) or off
 * (remove that characteristic's `rdf:type` statements in every graph). Nothing else
 * changes; roles are unaffected (UDR-0186 D3).
 */
export function setCharacteristic(
  model: OntologyModel,
  propIri: string,
  characteristic: Characteristic,
  on: boolean,
): OntologyModel {
  const key = termKey(iri(propIri))
  const resource = findResource(model, key)
  if (!resource) return model
  const typeIri = characteristicIri(characteristic)
  const has = resource.statements.some((s) => isCharacteristicStatement(s, typeIri))
  if (on) {
    if (has) return model
    return applyStatementEdit(model, key, { index: null, statement: { p: RDF_TYPE, o: iri(typeIri) } })
  }
  if (!has) return model
  return withResource(model, key, (r) =>
    r ? { ...r, statements: r.statements.filter((s) => !isCharacteristicStatement(s, typeIri)) } : null,
  )
}

/** Notices for a set of characteristics: contradictions and OWL 2 DL limits; never a refusal (D4). */
export function characteristicNotices(set: Set<Characteristic>): string[] {
  const notices: string[] = []
  if (set.has('symmetric') && set.has('asymmetric')) {
    notices.push('Symmetric and Asymmetric contradict each other.')
  }
  if (set.has('reflexive') && set.has('irreflexive')) {
    notices.push('Reflexive and Irreflexive contradict each other.')
  }
  if (set.has('transitive')) {
    const limited = CHARACTERISTICS.filter(
      (c) =>
        (c.key === 'functional' ||
          c.key === 'inverseFunctional' ||
          c.key === 'asymmetric' ||
          c.key === 'irreflexive') &&
        set.has(c.key),
    ).map((c) => c.label)
    if (limited.length > 0) {
      notices.push(
        `OWL 2 DL does not allow a Transitive property to also be ${limited.join(', ')}: reasoners may reject this.`,
      )
    }
  }
  return notices
}

/** Remove a datatype property from ONE entity: drop that domain, or the property when it was the last one. */
export function removePropertyFromEntity(model: OntologyModel, propIri: string, entityIri: string): OntologyModel {
  const key = termKey(iri(propIri))
  const resource = findResource(model, key)
  if (!resource) return model
  const domains = iriObjects(resource, RDFS_DOMAIN)
  if (domains.filter((d) => d !== entityIri).length === 0) return removeResource(model, key)
  return withResource(model, key, (r) =>
    r
      ? {
          ...r,
          statements: r.statements.filter(
            (s) => !(s.p === RDFS_DOMAIN && s.o.type === 'iri' && s.o.value === entityIri),
          ),
        }
      : null,
  )
}

function mentions(term: Term, target: string): boolean {
  if (term.type === 'iri') return term.value === target
  if (term.type === 'triple') return mentions(term.s, target) || mentions(term.o, target)
  return false
}

function isPropertyLink(resource: Resource, statement: Statement): boolean {
  return (
    (resource.role === 'datatype_property' || resource.role === 'object_property') &&
    (statement.p === RDFS_DOMAIN || statement.p === RDFS_RANGE)
  )
}

/**
 * Statements of OTHER resources that refer to the entity and survive its deletion
 * (instances, rdfs:subClassOf, ...). Property domain / range links are handled by
 * the delete rules and are not counted (PRP-0198 Q3).
 */
export function externalReferenceCount(model: OntologyModel, entityIri: string): number {
  const key = termKey(iri(entityIri))
  let count = 0
  for (const resource of model.resources) {
    if (resourceKey(resource) === key) continue
    for (const statement of resource.statements) {
      if (isPropertyLink(resource, statement)) continue
      if (statement.p === entityIri || mentions(statement.o, entityIri)) count += 1
    }
  }
  return count
}

/**
 * Delete an entity (PRP-0198 2.4): its own statements go; a datatype property whose
 * only domain it was goes, otherwise only that domain link; an object property
 * loses the domain / range links naming it and goes only when it has no drawable
 * pair left. Statements of other resources that refer to it are KEPT.
 */
export function deleteEntity(model: OntologyModel, entityIri: string): OntologyModel {
  const entityKey = termKey(iri(entityIri))
  const remaining = new Set(entityIris(model))
  remaining.delete(entityIri)
  let next = removeResource(model, entityKey)
  for (const resource of model.resources) {
    const key = resourceKey(resource)
    if (key === entityKey) continue
    const links = resource.statements.filter(
      (s) => isPropertyLink(resource, s) && s.o.type === 'iri' && s.o.value === entityIri,
    )
    if (links.length === 0) continue
    const kept = resource.statements.filter((s) => !links.includes(s))
    let drop = false
    if (resource.role === 'datatype_property') {
      drop = !kept.some((s) => s.p === RDFS_DOMAIN)
    } else {
      const sources = kept.filter((s) => s.p === RDFS_DOMAIN && s.o.type === 'iri' && remaining.has(s.o.value))
      const targets = kept.filter((s) => s.p === RDFS_RANGE && s.o.type === 'iri' && remaining.has(s.o.value))
      drop = sources.length === 0 || targets.length === 0
    }
    next = drop ? removeResource(next, key) : withResource(next, key, (r) => (r ? { ...r, statements: kept } : null))
  }
  return next
}

/** All blank-node labels in use (the term editor offers them; new ones must not collide). */
export function blankLabels(model: OntologyModel): Set<string> {
  const labels = new Set<string>()
  const visit = (term: Term) => {
    if (term.type === 'bnode') labels.add(term.value)
    else if (term.type === 'triple') {
      visit(term.s)
      visit(term.o)
    }
  }
  for (const resource of model.resources) {
    visit(resource.term)
    for (const statement of resource.statements) {
      visit(statement.o)
      if (statement.g) visit(statement.g)
    }
  }
  for (const g of model.graphs ?? []) visit(g)
  return labels
}

/** A fresh blank-node label: `n` + random suffix, unique in the model. */
export function mintBlankLabel(model: OntologyModel): string {
  const taken = blankLabels(model)
  for (;;) {
    const label = `n${Math.random().toString(36).slice(2, 10)}`
    if (!taken.has(label)) return label
  }
}

/** The items of an RDF collection starting at `head`, or null when it is not a well-formed list. */
export function listItems(model: OntologyModel, head: Term): Term[] | null {
  const items: Term[] = []
  const seen = new Set<string>()
  let node: Term = head
  for (;;) {
    if (node.type === 'iri' && node.value === RDF_NIL) return items
    if (node.type !== 'bnode') return null
    const key = termKey(node)
    if (seen.has(key)) return null
    seen.add(key)
    const cell = findResource(model, key)
    const first = objects(cell, RDF_FIRST)
    const rest = objects(cell, RDF_REST)
    if (!cell || first.length !== 1 || rest.length !== 1 || cell.statements.length !== 2) return null
    items.push(first[0])
    node = rest[0]
  }
}

// ---- Annotations (reifiers; UDR-0182 D8) ----------------------------------------------

/** A fresh reifier IRI in the ontology's namespace: `<base>r-<8 hex>` (PRP-0200 Q5). */
export function mintReifierIri(model: OntologyModel, base: string): string {
  const taken = new Set(model.resources.map((r) => termKey(r.term)))
  for (;;) {
    let hex = ''
    for (let i = 0; i < 8; i += 1) hex += Math.floor(Math.random() * 16).toString(16)
    const candidate = `${base}r-${hex}`
    if (!taken.has(termKey(iri(candidate)))) return candidate
  }
}

/**
 * Annotate statement `index` of `key`: the reifier gets `rdf:reifies <<( s p o )>>`
 * in the statement's graph, plus an optional first annotation in the same graph.
 */
export function annotateStatement(
  model: OntologyModel,
  key: string,
  index: number,
  reifierIri: string,
  annotation: { p: string; o: Term } | null,
): OntologyModel {
  const resource = findResource(model, key)
  const statement = resource?.statements[index]
  if (!resource || !statement) return model
  const g = statement.g ?? null
  const statements: StatementInput[] = [{ p: RDF_REIFIES, o: asTriple(resource.term, statement), g }]
  if (annotation) statements.push({ ...annotation, g })
  return addResource(model, iri(reifierIri), statements)
}

/**
 * Remove statement `index` of `key`. With `deleteAnnotations`, the reifiers of its
 * triple lose that `rdf:reifies` link and a reifier left without one loses all its
 * statements -- unless the triple is still asserted in another graph (UDR-0182 D9).
 */
export function removeStatement(
  model: OntologyModel,
  key: string,
  index: number,
  deleteAnnotations: boolean,
): OntologyModel {
  const resource = findResource(model, key)
  const statement = resource?.statements[index]
  if (!resource || !statement) return model
  let next = applyStatementEdit(model, key, { index, statement: null }, false)
  if (!deleteAnnotations || assertedElsewhere(model, key, index)) return next
  const target = termKey(asTriple(resource.term, statement))
  for (const reifier of model.resources) {
    const links = reifier.statements.filter((s) => s.p === RDF_REIFIES && termKey(s.o) === target)
    if (links.length === 0) continue
    const keepsAnother = reifier.statements.some((s) => s.p === RDF_REIFIES && !links.includes(s))
    next = withResource(next, resourceKey(reifier), (r) =>
      r && keepsAnother
        ? { ...r, statements: r.statements.filter((s) => !links.some((link) => statementEquals(link, s))) }
        : null,
    )
  }
  return next
}

// ---- Statement saves (CTR-0173 v6, UDR-0183 D6 / D7) ---------------------------------

/** One statement as `POST /statements` carries it (`g` absent = the default graph). */
export interface QuadStatement {
  s: Term
  p: string
  o: Term
  g?: GraphTerm
}

export interface StatementOperation extends QuadStatement {
  op: 'add' | 'remove'
}

/** What the editor loaded (or last saved): the save diff is taken against it. */
export interface SaveBase {
  statements: Map<string, QuadStatement>
  document: string
}

/** Every statement of the model by an exact (s, p, o, g) key. */
export function statementSet(model: OntologyModel): Map<string, QuadStatement> {
  const out = new Map<string, QuadStatement>()
  for (const resource of model.resources) {
    const s = termKey(resource.term)
    for (const statement of resource.statements) {
      const key = `${s} <${statement.p}> ${termKey(statement.o)} ${graphKey(statement.g)}`
      out.set(
        key,
        statement.g
          ? { s: resource.term, p: statement.p, o: statement.o, g: statement.g }
          : { s: resource.term, p: statement.p, o: statement.o },
      )
    }
  }
  return out
}

/** The document (prefixes, base, VERSION) as a comparable string. */
export function documentKey(document: OntologyDocument): string {
  return JSON.stringify([document.prefixes, document.base, document.version])
}

export function saveBase(model: OntologyModel): SaveBase {
  return { statements: statementSet(model), document: documentKey(model.document) }
}

function visitLabels(term: Term, out: Set<string>): void {
  if (term.type === 'bnode') out.add(term.value)
  else if (term.type === 'triple') {
    visitLabels(term.s, out)
    visitLabels(term.o, out)
  }
}

function statementLabels(statement: QuadStatement, out: Set<string>): void {
  visitLabels(statement.s, out)
  visitLabels(statement.o, out)
  if (statement.g) visitLabels(statement.g, out)
}

/**
 * The changes since `base` as statement operations: every removed statement, then
 * every added one, plus the blank-node labels this editor created (labels the base
 * does not use), which the server renames when the file uses them (UDR-0183 D6).
 * Reifier follow-ups are already statements of the model, so they travel as well.
 */
export function diffStatements(
  base: Map<string, QuadStatement>,
  model: OntologyModel,
): { operations: StatementOperation[]; freshBlankNodes: string[] } {
  const current = statementSet(model)
  const operations: StatementOperation[] = []
  for (const [key, statement] of base) {
    if (!current.has(key)) operations.push({ op: 'remove', ...statement })
  }
  const added: QuadStatement[] = []
  for (const [key, statement] of current) {
    if (!base.has(key)) {
      operations.push({ op: 'add', ...statement })
      added.push(statement)
    }
  }
  const known = new Set<string>()
  for (const statement of base.values()) statementLabels(statement, known)
  const fresh = new Set<string>()
  for (const statement of added) statementLabels(statement, fresh)
  return { operations, freshBlankNodes: [...fresh].filter((label) => !known.has(label)).sort() }
}

/** The model with blank-node labels renamed by the server (`{ old: new }`). */
export function renameBlankNodes(model: OntologyModel, renamed: Record<string, string>): OntologyModel {
  if (Object.keys(renamed).length === 0) return model
  const rename = <T extends Term>(term: T): T => {
    if (term.type === 'bnode' && term.value in renamed) return { ...term, value: renamed[term.value] }
    if (term.type === 'triple') return { ...term, s: rename(term.s), o: rename(term.o) }
    return term
  }
  return {
    ...model,
    resources: model.resources.map((resource) => ({
      ...resource,
      term: rename(resource.term),
      statements: resource.statements.map((statement) =>
        statement.g
          ? { ...statement, o: rename(statement.o), g: rename(statement.g) }
          : { ...statement, o: rename(statement.o) },
      ),
    })),
    graphs: model.graphs?.map((g) => rename(g)),
    targetGraph: model.targetGraph ? rename(model.targetGraph) : model.targetGraph,
  }
}

/** The model as the PUT body carries it (roles and editor state are not sent; CTR-0169 v3). */
export function toPayload(model: OntologyModel): {
  projection_version: 3
  document: OntologyDocument
  resources: { term: Term; statements: Statement[] }[]
} {
  return {
    projection_version: 3,
    document: model.document,
    resources: model.resources.map((r) => ({ term: r.term, statements: r.statements })),
  }
}

/** Read a GET body into a model (roles re-derived so client and server agree). */
export function fromProjection(data: {
  document?: Partial<OntologyDocument>
  resources?: Resource[]
  graphs?: GraphTerm[]
}): OntologyModel {
  return {
    document: {
      prefixes: data.document?.prefixes ?? [],
      base: data.document?.base ?? null,
      version: data.document?.version ?? null,
    },
    resources: classifyResources(data.resources ?? []),
    graphs: data.graphs ?? [],
    targetGraph: null,
  }
}

// ---- Individuals: the Data view (UDR-0187) -------------------------------------------

export const OWL_NAMED_INDIVIDUAL = `${OWL}NamedIndividual`
const OWL_UNION_OF = `${OWL}unionOf`

function reservedIri(value: string): boolean {
  return RESERVED_NAMESPACES.some((ns) => value.startsWith(ns))
}

/**
 * The classes an individual is asserted to belong to: its `rdf:type` IRIs outside the
 * rdf / rdfs / owl / xsd namespaces (UDR-0187 D1). No inference.
 */
export function individualClasses(resource: Resource): string[] {
  const out: string[] = []
  for (const s of resource.statements) {
    if (s.p !== RDF_TYPE || s.o.type !== 'iri') continue
    const value = s.o.value
    if (reservedIri(value) || out.includes(value)) continue
    out.push(value)
  }
  return out
}

/** An individual: typed by a class outside the reserved namespaces, or by owl:NamedIndividual (D1). */
export function isIndividual(resource: Resource): boolean {
  return resource.statements.some(
    (s) => s.p === RDF_TYPE && s.o.type === 'iri' && (s.o.value === OWL_NAMED_INDIVIDUAL || !reservedIri(s.o.value)),
  )
}

export interface IndividualIndex {
  /** Class IRI -> its individuals (direct `rdf:type` only), in model order. */
  members: Map<string, Resource[]>
  /** Classes used as a type that the ontology does not declare (the "Not declared" group), sorted. */
  undeclared: string[]
  /** Individuals typed only `owl:NamedIndividual` (the "No class" group). */
  noClass: Resource[]
  /** Every individual's key. */
  keys: Set<string>
}

/**
 * One pass over the model: who belongs to which class (memoize per model; UDR-0187 D9).
 * A class the imported vocabulary declares is not "Not declared" (UDR-0189 D11).
 */
export function individualIndex(model: OntologyModel, imported?: ImportedIndex): IndividualIndex {
  const entities = withExtra(entityIris(model), imported?.classes)
  const members = new Map<string, Resource[]>()
  const undeclared = new Set<string>()
  const noClass: Resource[] = []
  const keys = new Set<string>()
  for (const resource of model.resources) {
    if (!isIndividual(resource)) continue
    keys.add(resourceKey(resource))
    const classes = individualClasses(resource)
    if (classes.length === 0) noClass.push(resource)
    for (const cls of classes) {
      const list = members.get(cls)
      if (list) list.push(resource)
      else members.set(cls, [resource])
      if (!entities.has(cls)) undeclared.add(cls)
    }
  }
  return { members, undeclared: [...undeclared].sort(), noClass, keys }
}

export interface ClassTree {
  /** Entities with no entity superclass, plus one entry per otherwise unreachable cycle. */
  roots: string[]
  /** Entity -> its entity subclasses (asserted IRI rdfs:subClassOf), sorted. */
  children: Map<string, string[]>
}

/**
 * The Data view's class tree (UDR-0187 D2): asserted IRI `rdfs:subClassOf` between
 * entities. A class with several superclasses appears under each; the renderer
 * stops at a class already on the current path, so cycles are cut. With imports, the
 * imported classes the ontology refers to and their imported superclasses join the
 * tree, with their imported subClassOf (UDR-0189 D11).
 */
export function classTree(model: OntologyModel, imported?: ImportedIndex): ClassTree {
  const relevant = imported ? relevantImportedClasses(model, imported) : new Set<string>()
  const entities = withExtra(entityIris(model), relevant)
  const children = new Map<string, string[]>()
  const hasSuper = new Set<string>()
  const importedResources = [...relevant].map((v) => imported?.byIri.get(v)).filter((r) => r !== undefined)
  for (const resource of [...model.resources, ...importedResources]) {
    if (resource.role !== 'entity' || resource.term.type !== 'iri') continue
    const sub = resource.term.value
    for (const sup of new Set(iriObjects(resource, RDFS_SUB_CLASS_OF))) {
      if (!entities.has(sup) || sup === sub) continue
      hasSuper.add(sub)
      const list = children.get(sup)
      if (!list) children.set(sup, [sub])
      else if (!list.includes(sub)) list.push(sub)
    }
  }
  for (const list of children.values()) list.sort()
  const sorted = [...entities].sort()
  const roots = sorted.filter((e) => !hasSuper.has(e))
  // A cycle with no way in from a root would vanish: its first class becomes a root.
  const reached = new Set<string>()
  const visit = (start: string) => {
    const stack = [start]
    while (stack.length > 0) {
      const cls = stack.pop() as string
      if (reached.has(cls)) continue
      reached.add(cls)
      for (const child of children.get(cls) ?? []) stack.push(child)
    }
  }
  for (const root of roots) visit(root)
  for (const cls of sorted) {
    if (reached.has(cls)) continue
    roots.push(cls)
    visit(cls)
  }
  return { roots, children }
}

export interface MemberRow {
  resource: Resource
  /** The class the row is listed for (the selected class, or the subclass it came from). */
  cls: string
}

/**
 * The rows of a class's table: its individuals, plus (when `includeSubclasses`) those
 * of every asserted subclass, each individual once. Display only: nothing is inferred
 * or stored (UDR-0187 D2).
 */
export function classMembers(
  index: IndividualIndex,
  tree: ClassTree,
  cls: string,
  includeSubclasses: boolean,
): MemberRow[] {
  const rows: MemberRow[] = []
  const seen = new Set<string>()
  const visited = new Set<string>()
  const queue = [cls]
  while (queue.length > 0) {
    const current = queue.shift() as string
    if (visited.has(current)) continue
    visited.add(current)
    for (const resource of index.members.get(current) ?? []) {
      const key = resourceKey(resource)
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ resource, cls: current })
    }
    if (includeSubclasses) queue.push(...(tree.children.get(current) ?? []))
  }
  return rows
}

/** The classes and all their asserted IRI superclasses, own and imported (cycle-safe). */
export function superclassClosure(model: OntologyModel, classes: string[], imported?: ImportedIndex): Set<string> {
  const out = new Set<string>()
  const stack = [...classes]
  while (stack.length > 0) {
    const cls = stack.pop() as string
    if (out.has(cls)) continue
    out.add(cls)
    stack.push(...iriObjects(findResource(model, termKey(iri(cls))), RDFS_SUB_CLASS_OF))
    stack.push(...iriObjects(imported?.byIri.get(cls), RDFS_SUB_CLASS_OF))
  }
  return out
}

export interface DataColumn {
  predicate: string
  label: string
  /** Declared by the schema (a domain covers the class); false = only used by the data. */
  inSchema: boolean
  /** The property's single IRI range, if any (drives the input). */
  range: string | null
  /** Values are resources (an object property, or a class range), not literals. */
  objectValued: boolean
  functional: boolean
}

const DATA_HIDDEN_PREDICATES = new Set([RDF_TYPE, RDFS_LABEL])

function domainCovers(model: OntologyModel, domain: Term, classes: Set<string>): boolean {
  if (domain.type === 'iri') return classes.has(domain.value)
  if (domain.type !== 'bnode') return false
  const union = findResource(model, termKey(domain))?.statements.find((s) => s.p === OWL_UNION_OF)
  if (!union) return false
  return (listItems(model, union.o) ?? []).some((t) => t.type === 'iri' && classes.has(t.value))
}

function columnFor(
  resource: Resource | undefined,
  predicate: string,
  inSchema: boolean,
  isDatatype: DatatypeLookup,
): DataColumn {
  const ranges = resource ? resource.statements.filter((s) => s.p === RDFS_RANGE).map((s) => s.o) : []
  const range = ranges.length === 1 && ranges[0].type === 'iri' ? ranges[0].value : null
  const objectValued =
    resource?.role === 'object_property' ||
    (resource?.role !== 'datatype_property' && range !== null && !isLiteralRange(iri(range), isDatatype))
  return {
    predicate,
    label: displayLiteral(resource, RDFS_LABEL) || localName(predicate),
    inSchema,
    range,
    objectValued,
    functional: propertyCharacteristics(resource).has('functional'),
  }
}

/**
 * The table's columns after the IRI and label columns (UDR-0187 D3): first the
 * properties whose rdfs:domain is one of `classes` or an asserted superclass (an
 * owl:unionOf domain counts when it lists one), then every other predicate the rows
 * use, marked not in schema. rdf:type, rdfs:label and the cw: layout terms are not columns.
 * Imported properties whose domain covers the classes are schema columns too (UDR-0189 D11).
 */
export function dataColumns(
  model: OntologyModel,
  classes: string[],
  rows: Resource[],
  imported?: ImportedIndex,
): DataColumn[] {
  const covered = superclassClosure(model, classes, imported)
  const datatypes = new Set(model.resources.filter((r) => declaresDatatype(r.statements)).map(resourceKey))
  const isDatatype: DatatypeLookup = (k) => datatypes.has(k)
  const schema: DataColumn[] = []
  const inSchema = new Set<string>()
  for (const resource of [...model.resources, ...(imported?.properties ?? [])]) {
    if (resource.term.type !== 'iri') continue
    const predicate = resource.term.value
    if (DATA_HIDDEN_PREDICATES.has(predicate) || inSchema.has(predicate)) continue
    const domains = resource.statements.filter((s) => s.p === RDFS_DOMAIN).map((s) => s.o)
    if (!domains.some((d) => domainCovers(model, d, covered))) continue
    inSchema.add(predicate)
    schema.push(columnFor(resource, predicate, true, isDatatype))
  }
  const used: DataColumn[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const s of row.statements) {
      if (DATA_HIDDEN_PREDICATES.has(s.p) || s.p.startsWith(CW) || inSchema.has(s.p) || seen.has(s.p)) continue
      seen.add(s.p)
      const known = findResource(model, termKey(iri(s.p))) ?? imported?.byIri.get(s.p)
      used.push(columnFor(known, s.p, false, isDatatype))
    }
  }
  const byLabel = (a: DataColumn, b: DataColumn) =>
    a.label.localeCompare(b.label) || a.predicate.localeCompare(b.predicate)
  return [...schema.sort(byLabel), ...used.sort(byLabel)]
}

export interface CellValue {
  /** The statement's index in its resource (the edit address). */
  index: number
  term: Term
  g: GraphTerm | null
}

/** Every value of `predicate` on the individual, one per statement (UDR-0187 D4). */
export function cellValues(resource: Resource | undefined, predicate: string): CellValue[] {
  if (!resource) return []
  const out: CellValue[] = []
  resource.statements.forEach((s, index) => {
    if (s.p === predicate) out.push({ index, term: s.o, g: s.g ?? null })
  })
  return out
}

/** The same term with a new lexical form (a literal keeps datatype, language and direction) or a new IRI. */
export function relexical(term: Term, text: string): Term {
  if (term.type === 'literal') return { ...term, value: text }
  if (term.type === 'iri') return iri(text)
  return term
}

/** Add one value: one statement in the target graph (D4). */
export function addValue(model: OntologyModel, key: string, predicate: string, term: Term): OntologyModel {
  return applyStatementEdit(model, key, { index: null, statement: { p: predicate, o: term } })
}

/** Remove one value: that statement only (D4). */
export function removeValue(model: OntologyModel, key: string, index: number): OntologyModel {
  return applyStatementEdit(model, key, { index, statement: null })
}

/** Change one value: that statement, staying in its own graph (D4). */
export function replaceValue(model: OntologyModel, key: string, index: number, term: Term): OntologyModel {
  const statement = findResource(model, key)?.statements[index]
  if (!statement || termEquals(statement.o, term)) return model
  return applyStatementEdit(model, key, { index, statement: { p: statement.p, o: term } })
}

const DOUBLE_FORM = /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|[+-]?INF|NaN)$/
const LEXICAL_FORMS: Record<string, RegExp> = {
  [`${XSD}integer`]: /^[+-]?\d+$/,
  [`${XSD}nonNegativeInteger`]: /^\+?\d+$/,
  [`${XSD}decimal`]: /^[+-]?(\d+(\.\d*)?|\.\d+)$/,
  [`${XSD}double`]: DOUBLE_FORM,
  [`${XSD}float`]: DOUBLE_FORM,
  [`${XSD}boolean`]: /^(true|false|1|0)$/,
  [`${XSD}date`]: /^-?\d{4,}-\d{2}-\d{2}(Z|[+-]\d{2}:\d{2})?$/,
  [`${XSD}dateTime`]: /^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/,
}

/** A notice when a literal's lexical form does not fit its datatype; never a refusal (UDR-0180 D8). */
export function lexicalNotice(term: Term): string | null {
  if (term.type !== 'literal') return null
  const form = LEXICAL_FORMS[term.datatype]
  if (!form || form.test(term.value)) return null
  return `"${term.value}" is not a valid ${localName(term.datatype)}; it is kept as written.`
}

/** A notice when a Functional property holds more than one value (UDR-0187 D4). */
export function functionalNotice(column: DataColumn, count: number): string | null {
  if (!column.functional || count <= 1) return null
  return `${column.label} is Functional but has ${count} values.`
}

/**
 * Create an individual (UDR-0187 D6): exactly `<iri> rdf:type <class>` in the target
 * graph, plus `rdfs:label` only when a label is given. Never owl:NamedIndividual.
 */
export function createIndividual(model: OntologyModel, individualIri: string, cls: string, label = ''): OntologyModel {
  const statements: StatementInput[] = [{ p: RDF_TYPE, o: iri(cls) }]
  if (label.trim()) statements.push({ p: RDFS_LABEL, o: literal(label.trim()) })
  return addResource(model, iri(individualIri), statements)
}

function mentionsTerm(term: Term, target: Term): boolean {
  if (term.type === 'triple') return mentionsTerm(term.s, target) || mentionsTerm(term.o, target)
  return termEquals(term, target)
}

export interface IndividualReferences {
  /** The individual's own statements (all graphs). */
  own: number
  /** Statements of other resources whose object is the individual or a triple term mentioning it. */
  references: number
  /** How many other resources hold those statements. */
  resources: number
  /** Reifiers that lose their rdf:reifies link but keep their other statements (annotations). */
  keptAnnotations: number
}

/** What deleting an individual removes (UDR-0187 D7) -- the confirmation's counts. */
export function individualReferences(model: OntologyModel, key: string): IndividualReferences {
  const resource = findResource(model, key)
  const result: IndividualReferences = {
    own: resource?.statements.length ?? 0,
    references: 0,
    resources: 0,
    keptAnnotations: 0,
  }
  if (!resource) return result
  for (const other of model.resources) {
    if (resourceKey(other) === key) continue
    const hits = other.statements.filter((s) => mentionsTerm(s.o, resource.term))
    if (hits.length === 0) continue
    result.references += hits.length
    result.resources += 1
    if (hits.some((s) => s.p === RDF_REIFIES) && hits.length < other.statements.length) result.keptAnnotations += 1
  }
  return result
}

/**
 * Delete an individual (UDR-0187 D7): its own statements and every statement of
 * another resource whose object is it or a triple term mentioning it, in all graphs.
 * A reifier keeps its other statements (its annotations); a resource left with no
 * statement disappears.
 */
export function deleteIndividual(model: OntologyModel, key: string): OntologyModel {
  const resource = findResource(model, key)
  if (!resource) return model
  let changed = false
  const resources: Resource[] = []
  for (const other of model.resources) {
    if (resourceKey(other) === key) continue
    const kept = other.statements.filter((s) => !mentionsTerm(s.o, resource.term))
    if (kept.length === other.statements.length) {
      resources.push(other)
      continue
    }
    changed = true
    if (kept.length > 0) resources.push({ ...other, statements: kept })
  }
  return { ...model, resources: changed ? classifyResources(resources) : resources }
}

// ---- Schema checks (UDR-0188) ---------------------------------------------------------

const OWL_ANNOTATION_PROPERTY = `${OWL}AnnotationProperty`
const OWL_FUNCTIONAL_PROPERTY = `${OWL}FunctionalProperty`

export type CheckCode =
  | 'undeclared_class'
  | 'subclass_cycle'
  | 'subproperty_cycle'
  | 'self_subclass'
  | 'kind_conflict'
  | 'ill_typed_literal'
  | 'characteristic_notice'
  | 'functional_values'
  | 'missing_domain'
  | 'missing_range'
  | 'orphan_declaration'
  | 'duplicate_label'
  | 'unresolved_import'
  | 'ambiguous_import'
  | 'import_over_limit'
  | 'import_cycle'
  // PRP-0211 (UDR-0193 D13): from the backend's stored OWL 2 RL result, not computed here.
  | 'owl_inconsistency'
  | 'owl_consistency_unchecked'
  // PRP-0212 (UDR-0194 D9): from the backend's stored SHACL validation result.
  | 'shacl_violation'
  | 'shacl_warning'
  | 'shacl_info'
  | 'shacl_shapes_error'
  | 'shacl_unchecked'
  | 'shacl_unsupported'

export type CheckSeverity = 'warning' | 'info'

/** The catalogue, in display order (UDR-0188 D2). */
export const CHECKS: readonly { code: CheckCode; severity: CheckSeverity; title: string }[] = [
  { code: 'owl_inconsistency', severity: 'warning', title: 'Inconsistent (OWL 2 RL)' },
  { code: 'shacl_violation', severity: 'warning', title: 'SHACL violations' },
  { code: 'shacl_shapes_error', severity: 'warning', title: 'Shapes that are not valid SHACL' },
  { code: 'undeclared_class', severity: 'warning', title: 'Undeclared classes' },
  { code: 'unresolved_import', severity: 'warning', title: 'Imports not in the catalog' },
  { code: 'ambiguous_import', severity: 'warning', title: 'Ambiguous imports' },
  { code: 'import_over_limit', severity: 'warning', title: 'Imports over the limit' },
  { code: 'subclass_cycle', severity: 'warning', title: 'Subclass cycles' },
  { code: 'subproperty_cycle', severity: 'warning', title: 'Subproperty cycles' },
  { code: 'kind_conflict', severity: 'warning', title: 'Kind conflicts' },
  { code: 'ill_typed_literal', severity: 'warning', title: 'Values that do not fit their datatype' },
  { code: 'characteristic_notice', severity: 'warning', title: 'Property characteristic notices' },
  { code: 'functional_values', severity: 'warning', title: 'Functional properties with several values' },
  { code: 'self_subclass', severity: 'info', title: 'Self "is a" links' },
  { code: 'missing_domain', severity: 'info', title: 'Properties without a domain' },
  { code: 'missing_range', severity: 'info', title: 'Properties without a range' },
  { code: 'orphan_declaration', severity: 'info', title: 'Orphan declarations' },
  { code: 'duplicate_label', severity: 'info', title: 'Duplicate labels' },
  { code: 'import_cycle', severity: 'info', title: 'Import cycles' },
  { code: 'owl_consistency_unchecked', severity: 'info', title: 'Consistency (OWL 2 RL)' },
  { code: 'shacl_warning', severity: 'info', title: 'SHACL warnings' },
  { code: 'shacl_info', severity: 'info', title: 'SHACL notes' },
  { code: 'shacl_unchecked', severity: 'info', title: 'Validation (SHACL)' },
  { code: 'shacl_unsupported', severity: 'info', title: 'SHACL constructs ignored (SPARQL, SHACL-AF)' },
]

/** One removable statement a cycle or self-loop finding offers to delete. */
export interface CheckEdge {
  sub: string
  sup: string
  /** rdfs:subClassOf or rdfs:subPropertyOf. */
  p: string
}

export interface Finding {
  code: CheckCode
  severity: CheckSeverity
  /** Stable within the code (what "Ignore" remembers, UDR-0188 D5). */
  key: string
  /** What the finding is about; the first is the one to select. */
  subjects: Term[]
  message: string
  /** undeclared_class: the IRI's namespace and whether it is one of the ontology's own. */
  namespace?: string
  own?: boolean
  /** Cycles and self-loops: the statements that can be removed one at a time. */
  edges?: CheckEdge[]
  /** missing_domain / missing_range: the property is not drawn on the canvas. */
  notDrawn?: boolean
  /** Import findings: the import IRI (opens the Imports dialog, UDR-0189 D7). */
  importIri?: string
  /** owl_inconsistency: the stored finding's key for Explain (PRP-0211, UDR-0193 D15). */
  explainKey?: string
  /** owl_inconsistency: the named graph it was found in (shown), null = the merge. */
  graphLabel?: string | null
  /** owl_inconsistency / shacl_*: computed from the last SAVED version while the model has edits. */
  stale?: boolean
  /** shacl_violation / shacl_warning / shacl_info: one group of results (PRP-0212, UDR-0194 D9). */
  shacl?: ShaclFindingInfo
}

/** The (shape, path, constraint) group a SHACL finding stands for. */
export interface ShaclFindingInfo {
  severity: 'violation' | 'warning' | 'info'
  /** The node shape, as N-Triples and as shown (null: the shape is unknown). */
  shape: { nt: string; shown: string } | null
  path: string | null
  component: string
  constraint: string | null
  /** Results in the group and focus nodes beyond the chips listed. */
  count: number
  more: number
  /** Focus nodes that exist only in an imported ontology. */
  imported: number
}

export interface CheckContext {
  /** The catalog's minting base and other bases that count as the ontology's own namespaces. */
  bases?: string[]
  /** Backend diagnostics of the loaded file (ill-typed literals, CTR-0169). */
  diagnostics?: Diagnostic[]
  /** The imported vocabulary (its declarations count as declared, UDR-0189 D7). */
  imported?: ImportedIndex
  /** The import list of `GET /{id}/imports` (unresolved, ambiguous, over the limit, cycles). */
  imports?: ImportItem[]
}

/** An IRI's namespace: everything up to the last `#` or `/`. */
export function namespaceOf(value: string): string {
  const cut = Math.max(value.lastIndexOf('#'), value.lastIndexOf('/'))
  return cut >= 0 ? value.slice(0, cut + 1) : value
}

/**
 * The ontology's own namespaces (UDR-0188 D3): the given bases, the document base, the
 * empty prefix `:` and the namespaces of the classes it declares.
 */
export function ownNamespaces(model: OntologyModel, bases: string[] = []): Set<string> {
  const out = new Set<string>()
  for (const base of [...bases, model.document.base ?? '']) if (base) out.add(namespaceOf(base))
  const empty = model.document.prefixes.find((p) => p.prefix === '')
  if (empty) out.add(namespaceOf(empty.iri))
  for (const cls of entityIris(model)) out.add(namespaceOf(cls))
  return out
}

/** Declare a class (UDR-0188 D3): exactly one `rdf:type` statement in the target graph. */
export function declareClass(model: OntologyModel, classIri: string, style: VocabularyStyle = 'owl'): OntologyModel {
  return applyStatementEdit(model, termKey(iri(classIri)), {
    index: null,
    statement: { p: RDF_TYPE, o: iri(style === 'rdfs' ? RDFS_CLASS : OWL_CLASS) },
  })
}

/** Remove the `sub <p> sup` statement(s) a cycle or self-loop finding names (every graph). */
export function removeCheckEdge(model: OntologyModel, edge: CheckEdge): OntologyModel {
  return withResource(model, termKey(iri(edge.sub)), (r) => {
    if (!r) return null
    const statements = r.statements.filter((s) => !(s.p === edge.p && s.o.type === 'iri' && s.o.value === edge.sup))
    return statements.length === 0 ? null : { ...r, statements }
  })
}

/** Strongly connected components (Tarjan, iterative) of a directed graph. */
function stronglyConnected(nodes: string[], next: Map<string, string[]>): string[][] {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const out: string[][] = []
  let counter = 0
  for (const start of nodes) {
    if (index.has(start)) continue
    const work: { node: string; i: number }[] = [{ node: start, i: 0 }]
    index.set(start, counter)
    low.set(start, counter)
    counter += 1
    stack.push(start)
    onStack.add(start)
    while (work.length > 0) {
      const frame = work[work.length - 1]
      const targets = next.get(frame.node) ?? []
      if (frame.i < targets.length) {
        const target = targets[frame.i]
        frame.i += 1
        if (!index.has(target)) {
          index.set(target, counter)
          low.set(target, counter)
          counter += 1
          stack.push(target)
          onStack.add(target)
          work.push({ node: target, i: 0 })
        } else if (onStack.has(target)) {
          low.set(frame.node, Math.min(low.get(frame.node) as number, index.get(target) as number))
        }
        continue
      }
      work.pop()
      if (work.length > 0) {
        const parent = work[work.length - 1].node
        low.set(parent, Math.min(low.get(parent) as number, low.get(frame.node) as number))
      }
      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = []
        let member = ''
        do {
          member = stack.pop() as string
          onStack.delete(member)
          component.push(member)
        } while (member !== frame.node)
        out.push(component)
      }
    }
  }
  return out
}

function cycleFindings(model: OntologyModel, predicate: string, code: CheckCode, noun: string): Finding[] {
  const next = new Map<string, string[]>()
  const findings: Finding[] = []
  const selfSeen = new Set<string>()
  for (const resource of model.resources) {
    if (resource.term.type !== 'iri') continue
    const sub = resource.term.value
    for (const sup of iriObjects(resource, predicate)) {
      if (sup === sub) {
        if (selfSeen.has(sub)) continue
        selfSeen.add(sub)
        findings.push({
          code: 'self_subclass',
          severity: 'info',
          key: `${predicate}|${sub}`,
          subjects: [iri(sub)],
          message: `${localName(sub)} is declared ${noun} of itself (always true; can be removed).`,
          edges: [{ sub, sup, p: predicate }],
        })
        continue
      }
      const list = next.get(sub)
      if (!list) next.set(sub, [sup])
      else if (!list.includes(sup)) list.push(sup)
    }
  }
  const nodes = [...new Set([...next.keys(), ...[...next.values()].flat()])].sort()
  for (const component of stronglyConnected(nodes, next)) {
    if (component.length < 2) continue
    const members = new Set(component)
    const sorted = [...component].sort()
    const edges: CheckEdge[] = []
    for (const sub of sorted) {
      for (const sup of next.get(sub) ?? []) if (members.has(sup)) edges.push({ sub, sup, p: predicate })
    }
    findings.push({
      code,
      severity: 'warning',
      key: sorted.join(' '),
      subjects: sorted.map((v) => iri(v)),
      message: `${sorted.map(localName).join(', ')} form a cycle, so they are all equivalent. Did you mean ${
        predicate === RDFS_SUB_CLASS_OF ? 'owl:equivalentClass' : 'owl:equivalentProperty'
      }?`,
      edges,
    })
  }
  return findings
}

const PROPERTY_TYPES = new Set([RDF_PROPERTY, OWL_OBJECT_PROPERTY, OWL_DATATYPE_PROPERTY])
const DESCRIPTIVE_PREDICATES = new Set([RDF_TYPE, RDFS_LABEL, RDFS_COMMENT])

function typeSet(resource: Resource): Set<string> {
  return new Set(
    resource.statements
      .filter((s) => s.p === RDF_TYPE && s.o.type === 'iri')
      .map((s) => (s.o as { value: string }).value),
  )
}

function collectIris(term: Term, into: (value: string) => void): void {
  if (term.type === 'iri') into(term.value)
  else if (term.type === 'triple') {
    collectIris(term.s, into)
    into(term.p)
    collectIris(term.o, into)
  }
}

/**
 * Every finding about the model (UDR-0188 D1 / D2): read-only, all graphs, warning or
 * info. Patterns the catalogue does not name are never reported; legal RDFS / OWL
 * patterns (cycles, missing domains) are notices, not errors.
 */
export function runChecks(model: OntologyModel, context: CheckContext = {}): Finding[] {
  const findings: Finding[] = []
  const entities = withExtra(entityIris(model), context.imported?.declared)
  const datatypes = new Set(model.resources.filter((r) => declaresDatatype(r.statements)).map(resourceKey))
  const isDatatype: DatatypeLookup = (k) => datatypes.has(k)

  // One pass: who mentions whom, which predicates are used.
  const mentionedByOther = new Set<string>()
  const usedPredicates = new Set<string>()
  for (const resource of model.resources) {
    const self = resource.term.type === 'iri' ? resource.term.value : null
    for (const s of resource.statements) {
      usedPredicates.add(s.p)
      collectIris(s.o, (value) => {
        if (value !== self) mentionedByOther.add(value)
      })
    }
  }

  // undeclared_class
  const own = ownNamespaces(model, context.bases ?? [])
  const usage = new Map<string, { how: string; by: Term }>()
  const consider = (value: Term, how: string, by: Term) => {
    if (value.type !== 'iri' || entities.has(value.value) || usage.has(value.value)) return
    if (reservedIri(value.value) || isLiteralRange(value, isDatatype)) return
    usage.set(value.value, { how, by })
  }
  for (const resource of model.resources) {
    for (const s of resource.statements) {
      if (s.p === RDFS_SUB_CLASS_OF) {
        consider(s.o, 'as a superclass', resource.term)
        consider(resource.term, 'as a subclass', resource.term)
      } else if (s.p === RDFS_DOMAIN) consider(s.o, 'as a domain', resource.term)
      else if (s.p === RDFS_RANGE) consider(s.o, 'as a range', resource.term)
      else if (s.p === RDF_TYPE && s.o.type === 'iri' && !reservedIri(s.o.value) && !datatypes.has(termKey(s.o))) {
        consider(s.o, 'as a type', resource.term)
      }
    }
  }
  for (const [value, use] of [...usage].sort(([a], [b]) => a.localeCompare(b))) {
    const namespace = namespaceOf(value)
    findings.push({
      code: 'undeclared_class',
      severity: 'warning',
      key: value,
      subjects: termEquals(iri(value), use.by) ? [iri(value)] : [iri(value), use.by],
      message: `${localName(value)} is used ${use.how} but not declared as a class, so it is not drawn.`,
      namespace,
      own: own.has(namespace),
    })
  }

  // Cycles and self-loops
  findings.push(...cycleFindings(model, RDFS_SUB_CLASS_OF, 'subclass_cycle', 'a subclass'))
  findings.push(...cycleFindings(model, RDFS_SUB_PROPERTY_OF, 'subproperty_cycle', 'a subproperty'))

  const drawn = canvasResourceKeys(
    model,
    context.imported ? referencedImportedClasses(model, context.imported) : undefined,
  )
  const functional = new Set<string>()
  const labelGroups = new Map<string, Term[]>()
  for (const resource of model.resources) {
    if (resource.term.type !== 'iri') continue
    const value = resource.term.value
    const types = typeSet(resource)

    // kind_conflict (class / individual punning is allowed and not reported)
    const kinds = [OWL_OBJECT_PROPERTY, OWL_DATATYPE_PROPERTY, OWL_ANNOTATION_PROPERTY].filter((t) => types.has(t))
    if (kinds.length >= 2) {
      findings.push({
        code: 'kind_conflict',
        severity: 'warning',
        key: `${value}|property`,
        subjects: [resource.term],
        message: `${localName(value)} is declared as ${kinds.map(localName).join(' and ')}; OWL 2 DL allows only one kind of property.`,
      })
    }
    if ((types.has(OWL_CLASS) || types.has(RDFS_CLASS)) && types.has(RDFS_DATATYPE)) {
      findings.push({
        code: 'kind_conflict',
        severity: 'warning',
        key: `${value}|class`,
        subjects: [resource.term],
        message: `${localName(value)} is declared as both a class and a datatype.`,
      })
    }

    if (types.has(OWL_FUNCTIONAL_PROPERTY)) functional.add(value)

    // characteristic_notice
    const characteristics = propertyCharacteristics(resource)
    characteristicNotices(characteristics).forEach((notice, i) => {
      findings.push({
        code: 'characteristic_notice',
        severity: 'warning',
        key: `${value}|${i}`,
        subjects: [resource.term],
        message: `${localName(value)}: ${notice}`,
      })
    })

    // missing_domain / missing_range (declared properties; not annotation properties)
    const isProperty =
      resource.role === 'object_property' ||
      resource.role === 'datatype_property' ||
      [...PROPERTY_TYPES].some((t) => types.has(t))
    if (isProperty) {
      const notDrawn = !drawn.has(resourceKey(resource))
      if (!resource.statements.some((s) => s.p === RDFS_DOMAIN)) {
        findings.push({
          code: 'missing_domain',
          severity: 'info',
          key: value,
          subjects: [resource.term],
          message: `${localName(value)} has no rdfs:domain${notDrawn ? ' (not drawn on the canvas)' : ''}.`,
          notDrawn,
        })
      }
      if (!resource.statements.some((s) => s.p === RDFS_RANGE)) {
        findings.push({
          code: 'missing_range',
          severity: 'info',
          key: value,
          subjects: [resource.term],
          message: `${localName(value)} has no rdfs:range${notDrawn ? ' (not drawn on the canvas)' : ''}.`,
          notDrawn,
        })
      }
    }

    // orphan_declaration: nothing else mentions it, it is no predicate, and its own
    // statements only describe it (type, label, comment, layout, literal annotations).
    const declared = resource.role === 'entity' || isProperty || types.has(OWL_ANNOTATION_PROPERTY)
    if (declared && !reservedIri(value) && !mentionedByOther.has(value) && !usedPredicates.has(value)) {
      const connected = resource.statements.some(
        (s) => !DESCRIPTIVE_PREDICATES.has(s.p) && !s.p.startsWith(CW) && s.o.type !== 'literal',
      )
      if (!connected) {
        findings.push({
          code: 'orphan_declaration',
          severity: 'info',
          key: value,
          subjects: [resource.term],
          message: `${localName(value)} is declared but nothing in this ontology uses or refers to it.`,
        })
      }
    }

    // duplicate_label (classes and properties)
    if (resource.role !== 'other' || isProperty) {
      for (const s of resource.statements) {
        if (s.p !== RDFS_LABEL || s.o.type !== 'literal') continue
        const text = s.o.value.trim()
        if (!text) continue
        const group = `${text}@${(s.o.language ?? '').toLowerCase()}`
        const list = labelGroups.get(group)
        if (!list) labelGroups.set(group, [resource.term])
        else if (!list.some((t) => termEquals(t, resource.term))) list.push(resource.term)
      }
    }
  }
  for (const [group, terms] of [...labelGroups].sort(([a], [b]) => a.localeCompare(b))) {
    if (terms.length < 2) continue
    findings.push({
      code: 'duplicate_label',
      severity: 'info',
      key: group,
      subjects: terms,
      message: `${terms.length} terms share the label "${group.slice(0, group.lastIndexOf('@'))}".`,
    })
  }

  // ill_typed_literal and functional_values (every subject)
  const seenLiteral = new Set<string>()
  const present = (subject: Term, predicate: string, object: Term) =>
    findResource(model, termKey(subject))?.statements.some((s) => s.p === predicate && mentionsTerm(s.o, object)) ??
    false
  for (const resource of model.resources) {
    const counts = new Map<string, number>()
    for (const s of resource.statements) {
      if (functional.has(s.p)) counts.set(s.p, (counts.get(s.p) ?? 0) + 1)
      if (s.o.type !== 'literal') continue
      const notice = lexicalNotice(s.o)
      if (!notice) continue
      const key = `${termKey(resource.term)} ${s.p} ${termKey(s.o)}`
      if (seenLiteral.has(key)) continue
      seenLiteral.add(key)
      findings.push({ code: 'ill_typed_literal', severity: 'warning', key, subjects: [resource.term], message: notice })
    }
    for (const [p, count] of counts) {
      if (count < 2) continue
      findings.push({
        code: 'functional_values',
        severity: 'warning',
        key: `${termKey(resource.term)} ${p}`,
        subjects: [resource.term],
        message: `${localName(p)} is Functional but ${termKey(resource.term)} has ${count} values.`,
      })
    }
  }
  for (const d of context.diagnostics ?? []) {
    if (d.kind !== 'ill_typed_literal') continue
    const key = `${termKey(d.s)} ${d.p} ${termKey(d.o)}`
    if (seenLiteral.has(key) || !present(d.s, d.p, d.o)) continue
    seenLiteral.add(key)
    const lexical = d.o.type === 'literal' ? d.o.value : termKey(d.o)
    const datatype = d.o.type === 'literal' ? localName(d.o.datatype) : 'its datatype'
    findings.push({
      code: 'ill_typed_literal',
      severity: 'warning',
      key,
      subjects: [d.s],
      message: `"${lexical}" is not a valid ${datatype}; it is kept as written.`,
    })
  }

  findings.push(...importFindings(context.imports ?? []))

  const order = new Map(CHECKS.map((c, i) => [c.code, i]))
  return findings.sort((a, b) => (order.get(a.code) as number) - (order.get(b.code) as number))
}

// ---- owl:imports (UDR-0189) --------------------------------------------------------------

export const OWL_ONTOLOGY = `${OWL}Ontology`
export const OWL_IMPORTS = `${OWL}imports`

export type ImportStatus = 'resolved' | 'builtin' | 'missing' | 'ambiguous' | 'cycle' | 'self' | 'over_limit'

/** One import of the closure as `GET /{id}/imports` returns it (CTR-0171 v8). */
export interface ImportItem {
  iri: string
  subject: Term
  graph: GraphTerm | null
  /** The import IRI of the ontology that declares this import (null = this ontology). */
  parent: string | null
  parent_id: string
  direct: boolean
  status: ImportStatus
  match: 'map' | 'builtin' | 'catalog' | 'ontology_iri' | 'version_iri' | null
  ontology: { id: string; name: string } | null
  candidates: { id: string; name: string }[]
  statements: number | null
}

/** An imported class, property, datatype or annotation property (read-only, D6). */
export interface ImportedResource extends Resource {
  /** The catalog id of the ontology it comes from. */
  source: string
}

export interface ImportsInfo {
  ontology_iri: string | null
  ontology_iris: string[]
  catalog_iri: string
  closure: { id: string; name: string | null; iri: string; revision: string }[]
  imports: ImportItem[]
  vocabulary: ImportedResource[]
  notices: string[]
  include_imports_default: boolean
}

/** The imported vocabulary, indexed. Kept beside the model, never inside it (D6). */
export interface ImportedIndex {
  byIri: Map<string, ImportedResource>
  /** Every IRI the imported vocabulary declares (classes, properties, datatypes, ...). */
  declared: Set<string>
  /** The imported classes (role entity). */
  classes: Set<string>
  /** The imported object and datatype properties. */
  properties: ImportedResource[]
  /** Source catalog id -> ontology name. */
  sources: Map<string, string>
}

export const EMPTY_IMPORTED: ImportedIndex = {
  byIri: new Map(),
  declared: new Set(),
  classes: new Set(),
  properties: [],
  sources: new Map(),
}

/** Index `GET /{id}/imports` (first declaration wins when two imported files share an IRI). */
export function importedIndex(info: ImportsInfo | null | undefined): ImportedIndex {
  if (!info || info.vocabulary.length === 0) return EMPTY_IMPORTED
  const byIri = new Map<string, ImportedResource>()
  for (const resource of info.vocabulary) {
    if (resource.term.type !== 'iri' || byIri.has(resource.term.value)) continue
    byIri.set(resource.term.value, resource)
  }
  const classes = new Set<string>()
  const properties: ImportedResource[] = []
  for (const [value, resource] of byIri) {
    if (resource.role === 'entity') classes.add(value)
    else if (resource.role === 'object_property' || resource.role === 'datatype_property') properties.push(resource)
  }
  const sources = new Map<string, string>()
  for (const item of info.closure) sources.set(item.id, item.name ?? item.id)
  return { byIri, declared: new Set(byIri.keys()), classes, properties, sources }
}

/**
 * Where an IRI shown as a link leads (PRP-0280 Amendment B, UDR-0188 amended): a resource of this file, a term of
 * an imported ontology of the catalog, or an external term that is only referenced (nothing to open).
 */
export type TermReach = 'local' | 'imported' | 'external'

export function termReach(model: OntologyModel, value: string, imported?: ImportedIndex | null): TermReach {
  if (findResource(model, termKey({ type: 'iri', value }))) return 'local'
  if (imported?.byIri.has(value)) return 'imported'
  return 'external'
}

/** The source ontology's name of an imported term (empty when it is not imported). */
export function importedSourceName(imported: ImportedIndex, value: string): string {
  const resource = imported.byIri.get(value)
  return resource ? (imported.sources.get(resource.source) ?? resource.source) : ''
}

/**
 * The imported classes the ontology refers to (UDR-0189 D8): an `rdfs:subClassOf`
 * object, the `rdfs:domain` / `rdfs:range` of an own resource, or an own individual's
 * type -- and not declared by the ontology itself. These are drawn as faded nodes.
 */
export function referencedImportedClasses(model: OntologyModel, imported: ImportedIndex): Set<string> {
  const out = new Set<string>()
  if (imported.classes.size === 0) return out
  const own = entityIris(model)
  const consider = (term: Term) => {
    if (term.type === 'iri' && imported.classes.has(term.value) && !own.has(term.value)) out.add(term.value)
  }
  for (const resource of model.resources) {
    for (const s of resource.statements) {
      if (s.p === RDFS_SUB_CLASS_OF || s.p === RDFS_DOMAIN || s.p === RDFS_RANGE || s.p === RDF_TYPE) consider(s.o)
    }
  }
  return out
}

/** The referenced imported classes plus their imported superclasses (the Data view tree, D11). */
export function relevantImportedClasses(model: OntologyModel, imported: ImportedIndex): Set<string> {
  const out = new Set<string>()
  const own = entityIris(model)
  const stack = [...referencedImportedClasses(model, imported)]
  for (const cls of own) stack.push(...iriObjects(findResource(model, termKey(iri(cls))), RDFS_SUB_CLASS_OF))
  while (stack.length > 0) {
    const cls = stack.pop() as string
    if (out.has(cls) || own.has(cls) || !imported.classes.has(cls)) continue
    out.add(cls)
    stack.push(...iriObjects(imported.byIri.get(cls), RDFS_SUB_CLASS_OF))
  }
  return out
}

export interface ImportedClassView extends EntityView {
  /** The source ontology's name (shown under the label). */
  sourceName: string
}

/**
 * The faded nodes (D8): one per referenced imported class, labelled from the imported
 * vocabulary, listing the OWN datatype properties whose domain it is. Never positioned
 * by statements (x / y stay null: the automatic layout places them, nothing is written).
 */
export function importedClassViews(
  model: OntologyModel,
  imported: ImportedIndex,
  refs: Set<string>,
): ImportedClassView[] {
  const entities = withExtra(entityIris(model), refs)
  const views: ImportedClassView[] = []
  for (const value of [...refs].sort()) {
    const resource = imported.byIri.get(value)
    if (!resource) continue
    const properties = model.resources
      .filter((r) => r.role === 'datatype_property' && iriObjects(r, RDFS_DOMAIN).includes(value))
      .map((r) => datatypePropertyView(r, entities))
      .sort((a, b) => a.iri.localeCompare(b.iri))
    views.push({
      iri: value,
      key: termKey(iri(value)),
      label: displayLiteral(resource, RDFS_LABEL) || localName(value),
      comment: displayLiteral(resource, RDFS_COMMENT),
      emoji: '',
      color: '',
      x: null,
      y: null,
      properties,
      sourceName: importedSourceName(imported, value),
    })
  }
  return views
}

/**
 * The term pickers' imported options (D11): IRIs of imported classes (or properties)
 * with their source, sorted, minus the ones the ontology itself declares.
 */
export function importedOptions(
  model: OntologyModel,
  imported: ImportedIndex,
  kind: 'class' | 'property',
): { iri: string; source: string }[] {
  const own = new Set(
    model.resources.filter((r) => r.term.type === 'iri').map((r) => (r.term as { value: string }).value),
  )
  const values =
    kind === 'class' ? [...imported.classes] : imported.properties.map((r) => (r.term as { value: string }).value)
  return values
    .filter((v) => !own.has(v))
    .sort()
    .map((v) => ({ iri: v, source: importedSourceName(imported, v) }))
}

/** The Checks findings about imports (UDR-0189 D7): one per import IRI and status. */
export function importFindings(items: ImportItem[]): Finding[] {
  const findings: Finding[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const code: CheckCode | null =
      item.status === 'missing'
        ? 'unresolved_import'
        : item.status === 'ambiguous'
          ? 'ambiguous_import'
          : item.status === 'over_limit'
            ? 'import_over_limit'
            : item.status === 'cycle'
              ? 'import_cycle'
              : null
    if (!code || seen.has(`${code}|${item.iri}`)) continue
    seen.add(`${code}|${item.iri}`)
    const via = item.direct ? '' : ` (imported by <${item.parent ?? ''}>)`
    const message =
      code === 'unresolved_import'
        ? `<${item.iri}>${via} is not in the catalog, so it is not included. Map it to a catalog ontology in Imports.`
        : code === 'ambiguous_import'
          ? `<${item.iri}>${via} matches ${item.candidates.map((c) => c.name).join(', ')}; nothing is included until you map it in Imports.`
          : code === 'import_over_limit'
            ? `<${item.iri}>${via} was not loaded: the import closure reached its limit (App Settings > Ontology).`
            : `<${item.iri}>${via} leads back into the imports already followed; the cycle is cut.`
    findings.push({
      code,
      severity: code === 'import_cycle' ? 'info' : 'warning',
      key: item.iri,
      subjects: [item.subject],
      message,
      importIri: item.iri,
    })
  }
  return findings
}

/**
 * Add an import (D9): `<self> owl:imports <target>` in the DEFAULT graph, preceded by
 * `<self> a owl:Ontology` when the file has no ontology header. `self` is the file's
 * ontology IRI, else its catalog IRI.
 */
export function addImport(model: OntologyModel, selfIri: string, target: string, hasHeader: boolean): OntologyModel {
  const inDefault: OntologyModel = { ...model, targetGraph: null }
  let next = inDefault
  if (!hasHeader)
    next = applyStatementEdit(next, termKey(iri(selfIri)), {
      index: null,
      statement: { p: RDF_TYPE, o: iri(OWL_ONTOLOGY) },
    })
  next = applyStatementEdit(next, termKey(iri(selfIri)), { index: null, statement: { p: OWL_IMPORTS, o: iri(target) } })
  return { ...next, targetGraph: model.targetGraph }
}

/** Remove one import (D9): exactly that `owl:imports` statement, in its graph; the header stays. */
export function removeImport(
  model: OntologyModel,
  subject: Term,
  target: string,
  graph: GraphTerm | null,
): OntologyModel {
  const key = termKey(subject)
  const resource = findResource(model, key)
  if (!resource) return model
  const index = resource.statements.findIndex(
    (s) => s.p === OWL_IMPORTS && s.o.type === 'iri' && s.o.value === target && graphKey(s.g) === graphKey(graph),
  )
  if (index < 0) return model
  return applyStatementEdit(model, key, { index, statement: null })
}
