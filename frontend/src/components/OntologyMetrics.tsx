/**
 * Ontology metrics (CTR-0173 v20, PRP-0280 / UDR-0260).
 *
 * The right pane's Metrics tab: the OWL 2 counts of the SAVED file as stated (no imports, no
 * inference) from GET /api/ontology/{id}/metrics -- entities (declared / referenced only / signature),
 * the common axioms with Protege's totals, and the triple buckets that always add up to the total.
 * The server does the counting; this pane only shows it. It reloads on every new revision.
 *
 * PRP-0281 (CTR-0173 v23, UDR-0261): every non-zero count is a button that opens its evidence -- the saved file as
 * an expanded TriG listing with the triples of that count highlighted, one group per counted item.
 */

import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { type EvidenceRequest, MetricsEvidenceDialog, type MetricsSource } from '@/components/OntologyMetricsEvidence'
import { compactIri, type PrefixDecl } from '@/lib/ontologyModel'

export interface OntologyMetrics {
  metrics_version: number
  revision: string
  basis: string
  triples: {
    total: number
    quads: number
    named_graphs: number
    in_axioms: number
    header: number
    undeclared: number
    unmapped: number
    undeclared_properties: { iri: string; count: number }[]
    unmapped_predicates: { predicate: string; count: number }[]
    truncated: boolean
  }
  entities: { kind: string; declared: number; referenced: number; signature: number }[]
  axioms: {
    rows: { group: string; kind: string; count: number }[]
    logical: number
    declarations: number
    annotation: number
    total: number
    anonymous_class_expressions: number
    axiom_annotations: number
  }
  ontology: { annotations: number; imports: number }
  notes: { undeclared_individuals: number; punned: { iri: string; kinds: string[] }[]; punned_truncated: boolean }
}

export const AXIOM_GROUPS: { id: string; label: string }[] = [
  { id: 'class', label: 'Class axioms' },
  { id: 'object_property', label: 'Object property axioms' },
  { id: 'data_property', label: 'Data property axioms' },
  { id: 'assertion', label: 'Individual axioms' },
  { id: 'unknown_kind', label: 'Property axioms (kind unknown)' },
  { id: 'declaration', label: 'Declarations' },
  { id: 'annotation', label: 'Annotation axioms' },
]

const ENTITY_LABELS: Record<string, string> = {
  Class: 'Class',
  ObjectProperty: 'Object property',
  DataProperty: 'Data property',
  AnnotationProperty: 'Annotation property',
  NamedIndividual: 'Named individual',
  Datatype: 'Datatype',
}

function Section(props: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">{props.title}</h3>
      {props.children}
    </section>
  )
}

/** Opens the evidence of one count (PRP-0281). */
type OpenEvidence = (item: string, title: string) => void

function EvidenceButton(props: { value: number; item: string; title: string; open: OpenEvidence }) {
  if (props.value === 0) return <>{props.value}</>
  return (
    <button
      type="button"
      className="tabular-nums underline decoration-zinc-300 decoration-dotted underline-offset-2 hover:text-sky-700"
      title={`Show the evidence for ${props.title}`}
      data-evidence={props.item}
      onClick={() => props.open(props.item, props.title)}>
      {props.value}
    </button>
  )
}

function Num(props: { value: number; strong?: boolean; item?: string; title?: string; open?: OpenEvidence }) {
  return (
    <td className={`px-2 py-0.5 text-right tabular-nums ${props.strong ? 'font-semibold' : ''}`}>
      {props.item && props.open ? (
        <EvidenceButton value={props.value} item={props.item} title={props.title ?? props.item} open={props.open} />
      ) : (
        props.value
      )}
    </td>
  )
}

export function OntologyMetricsPane(props: {
  ontologyId: string | null
  revision: string | null
  dirty: boolean
  prefixes: PrefixDecl[]
}) {
  const { ontologyId, revision } = props
  const [metrics, setMetrics] = useState<OntologyMetrics | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [evidence, setEvidence] = useState<EvidenceRequest | null>(null)
  // The listing of the current revision, kept between clicks (PRP-0281).
  const [source, setSource] = useState<MetricsSource | null>(null)
  const open = useCallback<OpenEvidence>((item, title) => setEvidence({ item, title }), [])
  const onSource = useCallback((next: MetricsSource | null) => setSource(next), [])

  useEffect(() => {
    // A new revision (or ontology) has a new listing.
    void ontologyId
    void revision
    setSource(null)
  }, [ontologyId, revision])

  useEffect(() => {
    if (!ontologyId) {
      setMetrics(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    fetch(`/api/ontology/${ontologyId}/metrics`)
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => null)
          const detail = body?.detail
          throw new Error(typeof detail === 'string' ? detail : (detail?.message ?? 'Failed to count the ontology'))
        }
        return res.json()
      })
      .then((body) => {
        if (!cancelled) setMetrics(body as OntologyMetrics)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to count the ontology')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    // `revision` is a dependency on purpose: every save is counted again.
    void revision
    return () => {
      cancelled = true
    }
  }, [ontologyId, revision])

  if (!ontologyId) return <p className="p-3 text-xs text-zinc-500">Select an ontology to see its metrics.</p>
  if (error) return <p className="p-3 text-xs text-red-600">{error}</p>
  if (!metrics) {
    return (
      <p className="flex items-center gap-1 p-3 text-xs text-zinc-500">
        <Loader2 className="h-3 w-3 animate-spin" /> Counting...
      </p>
    )
  }
  const short = (iri: string) => compactIri(iri, props.prefixes)
  const t = metrics.triples
  const a = metrics.axioms
  const totals = metrics.entities.reduce(
    (sum, row) => ({
      declared: sum.declared + row.declared,
      referenced: sum.referenced + row.referenced,
      signature: sum.signature + row.signature,
    }),
    { declared: 0, referenced: 0, signature: 0 },
  )
  return (
    <div data-testid="ontology-metrics" className="space-y-4 overflow-auto p-3 text-xs">
      <div className="space-y-1 text-zinc-500">
        <p>
          Basis: OWL 2 structural specification (common axioms). Counts what the saved file states; imports and inferred
          statements are not counted.
        </p>
        {props.dirty && <p className="text-amber-700">Unsaved changes are not counted.</p>}
        {loading && (
          <p className="flex items-center gap-1">
            <Loader2 className="h-3 w-3 animate-spin" /> Counting the latest version...
          </p>
        )}
      </div>

      <Section title="Entities">
        <table className="w-full" aria-label="Entities">
          <thead className="text-zinc-500">
            <tr>
              <th className="px-2 py-0.5 text-left font-medium">Kind</th>
              <th className="px-2 py-0.5 text-right font-medium">Declared</th>
              <th className="px-2 py-0.5 text-right font-medium">Referenced only</th>
              <th className="px-2 py-0.5 text-right font-medium">Signature</th>
            </tr>
          </thead>
          <tbody>
            {metrics.entities.map((row) => {
              const label = ENTITY_LABELS[row.kind] ?? row.kind
              return (
                <tr key={row.kind} className="border-t">
                  <td className="px-2 py-0.5">{label}</td>
                  <Num
                    value={row.declared}
                    item={`entities:${row.kind}:declared`}
                    title={`${label}, declared`}
                    open={open}
                  />
                  <Num
                    value={row.referenced}
                    item={`entities:${row.kind}:referenced`}
                    title={`${label}, referenced only`}
                    open={open}
                  />
                  <Num
                    value={row.signature}
                    item={`entities:${row.kind}:signature`}
                    title={`${label}, signature`}
                    open={open}
                  />
                </tr>
              )
            })}
            <tr className="border-t font-semibold">
              <td className="px-2 py-0.5">Total</td>
              <Num
                value={totals.declared}
                strong
                item="entities:total:declared"
                title="Entities, declared"
                open={open}
              />
              <Num
                value={totals.referenced}
                strong
                item="entities:total:referenced"
                title="Entities, referenced only"
                open={open}
              />
              <Num
                value={totals.signature}
                strong
                item="entities:total:signature"
                title="Entities, signature"
                open={open}
              />
            </tr>
          </tbody>
        </table>
      </Section>

      <Section title="Axioms">
        <table className="w-full" aria-label="Axioms">
          <tbody>
            {AXIOM_GROUPS.map((group) => {
              const rows = a.rows.filter((row) => row.group === group.id)
              if (rows.length === 0) return null
              return [
                <tr key={group.id}>
                  <td colSpan={2} className="px-2 pt-2 text-[11px] font-medium text-zinc-500">
                    {group.label}
                  </td>
                </tr>,
                ...rows.map((row) => (
                  <tr key={row.kind} className="border-t">
                    <td className="px-2 py-0.5 pl-4">{row.kind}</td>
                    <Num value={row.count} item={`axiom:${row.kind}`} title={row.kind} open={open} />
                  </tr>
                )),
              ]
            })}
            <tr className="border-t-2">
              <td className="px-2 py-0.5 pt-2">Logical axioms</td>
              <Num value={a.logical} strong item="axioms:logical" title="Logical axioms" open={open} />
            </tr>
            <tr className="border-t">
              <td className="px-2 py-0.5">Declarations</td>
              <Num value={a.declarations} strong item="axioms:declarations" title="Declarations" open={open} />
            </tr>
            <tr className="border-t">
              <td className="px-2 py-0.5">Annotation axioms</td>
              <Num value={a.annotation} strong item="axioms:annotation" title="Annotation axioms" open={open} />
            </tr>
            <tr className="border-t font-semibold">
              <td className="px-2 py-0.5">Axioms</td>
              <Num value={a.total} strong item="axioms:total" title="Axioms" open={open} />
            </tr>
          </tbody>
        </table>
        <p className="text-zinc-500">
          Anonymous class expressions:{' '}
          <EvidenceButton
            value={a.anonymous_class_expressions}
            item="expressions"
            title="Anonymous class expressions"
            open={open}
          />
          {a.axiom_annotations > 0 && (
            <>
              {' '}
              · Annotated axioms:{' '}
              <EvidenceButton
                value={a.axiom_annotations}
                item="annotated_axioms"
                title="Annotated axioms"
                open={open}
              />
            </>
          )}{' '}
          · Ontology annotations:{' '}
          <EvidenceButton
            value={metrics.ontology.annotations}
            item="ontology:annotations"
            title="Ontology annotations"
            open={open}
          />{' '}
          · Imports:{' '}
          <EvidenceButton value={metrics.ontology.imports} item="ontology:imports" title="Imports" open={open} />
        </p>
      </Section>

      <Section title="Triples">
        <table className="w-full" aria-label="Triples">
          <tbody>
            <tr>
              <td className="px-2 py-0.5">In axioms</td>
              <Num value={t.in_axioms} item="triples:in_axioms" title="Triples in axioms" open={open} />
            </tr>
            <tr className="border-t">
              <td className="px-2 py-0.5">Ontology header</td>
              <Num value={t.header} item="triples:header" title="Ontology header triples" open={open} />
            </tr>
            <tr className="border-t">
              <td className="px-2 py-0.5">Undeclared property (no OWL kind)</td>
              <Num value={t.undeclared} item="triples:undeclared" title="Undeclared property triples" open={open} />
            </tr>
            <tr className="border-t">
              <td className="px-2 py-0.5">Not mapped</td>
              <Num value={t.unmapped} item="triples:unmapped" title="Not mapped triples" open={open} />
            </tr>
            <tr className="border-t-2 font-semibold">
              <td className="px-2 py-0.5">Triples</td>
              <Num value={t.total} strong item="triples:total" title="Triples" open={open} />
            </tr>
          </tbody>
        </table>
        {t.named_graphs > 0 && (
          <p className="text-zinc-500">
            {t.quads} quads across the default graph and {t.named_graphs} named graph{t.named_graphs === 1 ? '' : 's'}.
            A triple stated in several graphs is counted once.
          </p>
        )}
        {t.undeclared_properties.length > 0 && (
          <div>
            <p className="text-zinc-500">Properties used without a declaration (not counted as axioms):</p>
            <ul className="pl-4">
              {t.undeclared_properties.map((row) => (
                <li key={row.iri} title={row.iri}>
                  {short(row.iri)}{' '}
                  <span className="text-zinc-500">
                    (
                    <EvidenceButton
                      value={row.count}
                      item={`undeclared:${row.iri}`}
                      title={short(row.iri)}
                      open={open}
                    />
                    )
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {t.unmapped_predicates.length > 0 && (
          <div>
            <p className="text-zinc-500">Not mapped, by predicate:</p>
            <ul className="pl-4">
              {t.unmapped_predicates.map((row) => (
                <li key={row.predicate} title={row.predicate}>
                  {short(row.predicate)}{' '}
                  <span className="text-zinc-500">
                    (
                    <EvidenceButton
                      value={row.count}
                      item={`unmapped:${row.predicate}`}
                      title={`${short(row.predicate)} (not mapped)`}
                      open={open}
                    />
                    )
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {t.truncated && <p className="text-zinc-500">Only the first 50 entries of each list are shown.</p>}
      </Section>

      {(metrics.notes.undeclared_individuals > 0 || metrics.notes.punned.length > 0) && (
        <Section title="Notes">
          {metrics.notes.undeclared_individuals > 0 && (
            <p>
              <EvidenceButton
                value={metrics.notes.undeclared_individuals}
                item="notes:undeclared_individuals"
                title="Typed-only individuals"
                open={open}
              />{' '}
              individual
              {metrics.notes.undeclared_individuals === 1 ? ' is' : 's are'} typed but not declared as
              owl:NamedIndividual.
            </p>
          )}
          {metrics.notes.punned.length > 0 && (
            <div>
              <p>IRIs used as more than one kind:</p>
              <ul className="pl-4">
                {metrics.notes.punned.map((row) => (
                  <li key={row.iri} title={row.iri}>
                    <button
                      type="button"
                      className="underline decoration-zinc-300 decoration-dotted underline-offset-2 hover:text-sky-700"
                      title={`Show the evidence for ${short(row.iri)}`}
                      data-evidence={`punned:${row.iri}`}
                      onClick={() => open(`punned:${row.iri}`, `${short(row.iri)} (${row.kinds.join(', ')})`)}>
                      {short(row.iri)}
                    </button>{' '}
                    <span className="text-zinc-500">({row.kinds.join(', ')})</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Section>
      )}

      {evidence && (
        <MetricsEvidenceDialog
          ontologyId={ontologyId}
          request={evidence}
          dirty={props.dirty}
          prefixes={props.prefixes}
          source={source}
          onSource={onSource}
          onClose={() => setEvidence(null)}
        />
      )}
    </div>
  )
}

/** CTR-0171 v18: the phases of one search, timed on the server (PRP-0280 v0.236.1, UDR-0260 D6). */
export interface SearchTimings {
  server_ms: number
  wait_ms: number
  queue_ms: number
  load_ms: number
  entailment_ms: number
  query_ms: number
  graph: 'cached' | 'loaded'
  entailment: 'none' | 'cached' | 'stored' | 'computed'
  stated_quads: number
  inferred: number
}

const ENTAILMENT_STATE: Record<SearchTimings['entailment'], string> = {
  none: 'none',
  cached: 'reused from memory',
  stored: 'loaded from the stored result',
  computed: 'computed now',
}

export function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`
}

/**
 * The timing of a SPARQL search: the total from Run to the drawn result (measured here), the server's
 * phases, the cache state and the size searched (the answer's size is shown with the result). Collapsed to one
 * line until opened.
 */
export function SearchTimingsView(props: { timings: SearchTimings; totalMs: number }) {
  const t = props.timings
  const rest = Math.max(0, props.totalMs - t.server_ms)
  // A list, not a <table>: the result below is the pane's table (and what other checks look for).
  const row = (label: string, ms: number, note?: string, indent = true, strong = false) => (
    <div className={`flex justify-between border-t py-0.5 ${strong ? 'font-semibold' : ''}`}>
      <dt className={indent ? 'pl-4' : ''}>
        {label}
        {note && <span className="text-zinc-500"> ({note})</span>}
      </dt>
      <dd className="tabular-nums">{formatMs(ms)}</dd>
    </div>
  )
  return (
    <details data-testid="search-timings" className="mb-2 rounded border px-2 py-1 text-[11px]">
      <summary className="cursor-pointer text-zinc-600">
        Timing: {formatMs(props.totalMs)} total · server {formatMs(t.server_ms)}
      </summary>
      <dl aria-label="Search timing" className="mt-1 px-2">
        {row('Total (Run to drawn result)', props.totalMs, undefined, false, true)}
        {row('Server', t.server_ms, undefined, false)}
        {t.wait_ms > 0 && row('Waiting for the stored entailment', t.wait_ms)}
        {row('Queue and transfer', t.queue_ms)}
        {row('Load', t.load_ms, t.graph === 'cached' ? 'cached' : 'loaded now')}
        {row('Entailment', t.entailment_ms, ENTAILMENT_STATE[t.entailment])}
        {row('Query', t.query_ms, 'including result formatting')}
        {row('Network and render', rest, undefined, false)}
      </dl>
      <p className="mt-1 text-zinc-500">
        Searched {t.stated_quads} stated quads{t.inferred > 0 ? ` and ${t.inferred} inferred statements` : ''}.
      </p>
    </details>
  )
}
