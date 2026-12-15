/**
 * The evidence of one metric (CTR-0173 v23, PRP-0281 / UDR-0261).
 *
 * The saved file as an expanded TriG listing (one triple per line, from GET /api/ontology/{id}/metrics/source)
 * with the groups of one count highlighted (GET .../metrics/evidence?item=). The server records the groups in the
 * same pass that counts, so the number of groups is the count; this dialog never counts. View only.
 */

import { Check, ChevronDown, ChevronUp, Copy, Loader2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { compactIri, type PrefixDecl } from '@/lib/ontologyModel'
import { cn } from '@/lib/utils'

export interface MetricsSource {
  revision: string
  format: 'trig'
  available: boolean
  triples: number
  lines: string[]
  reason?: string
}

export interface MetricsEvidence {
  revision: string
  item: string
  unit: string
  count: number
  groups: { label: string | null; lines: number[] }[]
}

/** What a clicked count is: its item key and how the dialog names it. */
export interface EvidenceRequest {
  item: string
  title: string
}

const LINE_HEIGHT = 18
const OVERSCAN = 30

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    const detail = body?.detail
    const error = new Error(
      typeof detail === 'string' ? detail : (detail?.message ?? 'Failed to load the evidence'),
    ) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  return (await res.json()) as T
}

function plural(count: number, unit: string): string {
  if (count === 1) return `1 ${unit}`
  return `${count} ${unit === 'iri' ? 'IRIs' : unit === 'entity' ? 'entities' : `${unit}s`}`
}

export function MetricsEvidenceDialog(props: {
  ontologyId: string
  request: EvidenceRequest
  dirty: boolean
  prefixes: PrefixDecl[]
  /** The listing already loaded for this revision (kept by the Metrics tab between clicks). */
  source: MetricsSource | null
  onSource: (source: MetricsSource | null) => void
  onClose: () => void
}) {
  const { ontologyId, request, source, onSource } = props
  const [evidence, setEvidence] = useState<MetricsEvidence | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [current, setCurrent] = useState(0)
  const [copied, setCopied] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewHeight, setViewHeight] = useState(480)
  const viewRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    let cancelled = false
    setError(null)
    setEvidence(null)
    setCurrent(0)
    const load = async (): Promise<void> => {
      try {
        if (!source) {
          // The listing first; this effect runs again with it.
          const listing = await getJson<MetricsSource>(`/api/ontology/${ontologyId}/metrics/source`)
          if (!cancelled) onSource(listing)
          return
        }
        if (!source.available) return
        const query = new URLSearchParams({ item: request.item, revision: source.revision })
        const found = await getJson<MetricsEvidence>(`/api/ontology/${ontologyId}/metrics/evidence?${query}`)
        if (!cancelled) setEvidence(found)
      } catch (err) {
        if (cancelled) return
        // The file was saved since the listing was loaded: load the new listing, then the groups again.
        if ((err as { status?: number }).status === 409) {
          onSource(null)
          return
        }
        setError(err instanceof Error ? err.message : 'Failed to load the evidence')
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [ontologyId, request.item, source, onSource])

  // Every highlighted line -> the index of its group (the current group is drawn stronger).
  const groupOfLine = useMemo(() => {
    const map = new Map<number, number>()
    evidence?.groups.forEach((group, index) => {
      for (const line of group.lines) if (!map.has(line)) map.set(line, index)
    })
    return map
  }, [evidence])
  const currentLines = useMemo(() => new Set(evidence?.groups[current]?.lines ?? []), [evidence, current])

  // Scroll the current group into view (a few lines of context above it).
  useEffect(() => {
    const first = evidence?.groups[current]?.lines[0]
    const view = viewRef.current
    if (first === undefined || !view) return
    view.scrollTop = Math.max(0, (first - 3) * LINE_HEIGHT)
    setScrollTop(view.scrollTop)
  }, [evidence, current])

  const listed = source?.available === true
  useEffect(() => {
    const view = viewRef.current
    if (!view || !listed) return
    const observer = new ResizeObserver(() => setViewHeight(view.clientHeight || 480))
    observer.observe(view)
    return () => observer.disconnect()
  }, [listed])

  const lines = source?.available ? source.lines : []
  const start = Math.max(0, Math.floor(scrollTop / LINE_HEIGHT) - OVERSCAN)
  const end = Math.min(lines.length, Math.ceil((scrollTop + viewHeight) / LINE_HEIGHT) + OVERSCAN)
  const total = evidence?.groups.length ?? 0
  const group = evidence?.groups[current]
  const label = group?.label ? compactIri(group.label.split(' (')[0], props.prefixes) : null

  const copy = () => {
    void navigator.clipboard?.writeText(lines.join('\n')).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-5xl" data-testid="metrics-evidence">
        <DialogHeader>
          <DialogTitle>Evidence: {request.title}</DialogTitle>
          <DialogDescription>
            The saved file as expanded TriG, one triple per line; line numbers are of this listing, not of the file.
            Each highlighted block is one counted item.
            {props.dirty && ' Unsaved changes are not shown.'}
          </DialogDescription>
        </DialogHeader>

        {error && <p className="text-xs text-red-600">{error}</p>}
        {source && !source.available && <p className="text-xs text-zinc-600">{source.reason}</p>}
        {!error && (!source || (source.available && !evidence)) && (
          <p className="flex items-center gap-1 text-xs text-zinc-500">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading the evidence...
          </p>
        )}

        {evidence && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold" data-testid="evidence-count">
              {plural(evidence.count, evidence.unit)}
            </span>
            {total > 0 && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 px-1.5"
                  aria-label="Previous item"
                  disabled={current === 0}
                  onClick={() => setCurrent((value) => Math.max(0, value - 1))}>
                  <ChevronUp className="h-3.5 w-3.5" />
                </Button>
                <span className="tabular-nums" data-testid="evidence-position">
                  {current + 1} / {total}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-6 px-1.5"
                  aria-label="Next item"
                  disabled={current >= total - 1}
                  onClick={() => setCurrent((value) => Math.min(total - 1, value + 1))}>
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
                {label && (
                  <span className="truncate text-zinc-600" title={group?.label ?? undefined}>
                    {label}
                  </span>
                )}
                {group && group.lines.length > 1 && <span className="text-zinc-500">({group.lines.length} lines)</span>}
              </>
            )}
            <Button size="sm" variant="ghost" className="ml-auto h-6 px-2 text-xs" onClick={copy}>
              {copied ? <Check className="mr-1 h-3 w-3" /> : <Copy className="mr-1 h-3 w-3" />}
              Copy listing
            </Button>
          </div>
        )}

        {source?.available && (
          <section
            ref={viewRef}
            aria-label="Evidence listing"
            className="min-h-[200px] flex-1 overflow-auto rounded border bg-zinc-50 font-mono text-[11px]"
            style={{ height: '60vh' }}
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}>
            <div style={{ height: lines.length * LINE_HEIGHT, position: 'relative' }}>
              {lines.slice(start, end).map((text, offset) => {
                const line = start + offset
                const hit = groupOfLine.has(line)
                const isCurrent = currentLines.has(line)
                return (
                  <div
                    key={line}
                    data-line={line}
                    data-hit={hit ? 'true' : undefined}
                    data-current={isCurrent ? 'true' : undefined}
                    className={cn(
                      'absolute right-0 left-0 flex whitespace-pre',
                      isCurrent ? 'bg-amber-200' : hit ? 'bg-amber-50' : '',
                    )}
                    style={{ top: line * LINE_HEIGHT, height: LINE_HEIGHT, lineHeight: `${LINE_HEIGHT}px` }}>
                    <span className="w-12 shrink-0 pr-2 text-right text-zinc-400 select-none">{line + 1}</span>
                    <span>{text}</span>
                  </div>
                )
              })}
            </div>
          </section>
        )}
      </DialogContent>
    </Dialog>
  )
}
