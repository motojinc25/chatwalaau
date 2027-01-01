import { ChevronDown, ChevronRight, ListTree } from 'lucide-react'
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { usePrivacyScreen } from '@/hooks/usePrivacyScreen'
import { convertMafMessages } from '@/hooks/useSession'
import { formatSessionDateTime } from '@/lib/datetime'
import { cn } from '@/lib/utils'
import type { ChatMessage, VersionTree, VersionTreePoint, VersionTreeVersion } from '@/types/chat'

/** A row of the outline: a point's header or one of its versions. */
type Row =
  | { kind: 'point'; key: string; point: VersionTreePoint; depth: number }
  | { kind: 'version'; key: string; point: VersionTreePoint; version: VersionTreeVersion; depth: number }

interface Preview {
  key: string
  earlierTurns: number
  messages: ChatMessage[]
}

// Version ids are hex; the parent id follows the first '@'.
const rowKey = (parentId: string, versionId: string) => `${versionId}@${parentId}`

function pointTitle(point: VersionTreePoint): string {
  if (point.parent_id === '') return 'At the start'
  return point.versions[0]?.kind === 'answer' ? `Answer to turn ${point.turn}` : `After turn ${point.turn}`
}

function turnsText(n: number): string {
  return n === 1 ? '1 turn' : `${n} turns`
}

function flatten(point: VersionTreePoint | null, depth: number, collapsed: Set<string>, out: Row[]): void {
  if (!point) return
  out.push({ kind: 'point', key: `p:${point.parent_id}`, point, depth })
  for (const version of point.versions) {
    out.push({ kind: 'version', key: rowKey(point.parent_id, version.id), point, version, depth })
    if (version.next && !collapsed.has(version.id)) flatten(version.next, depth + 1, collapsed, out)
  }
}

function countPoints(point: VersionTreePoint | null): number {
  if (!point) return 0
  return 1 + point.versions.reduce((sum, v) => sum + countPoints(v.next), 0)
}

function findPoint(point: VersionTreePoint | null, parentId: string): VersionTreePoint | null {
  if (!point) return null
  if (point.parent_id === parentId) return point
  for (const v of point.versions) {
    const found = findPoint(v.next, parentId)
    if (found) return found
  }
  return null
}

/**
 * The Version tree dialog (CTR-0018 v8, PRP-0284, UDR-0264 D4): every version of the chat as an outline on the left,
 * computed by the server (`GET /versions/tree`), and the selected version's branch to its end on the right
 * (`GET /versions/preview`), read only. `Show this version` makes it the conversation (`onShow`, one write through
 * `POST /versions/select-path`). The size and layout follow the Decision log.
 */
export function VersionTreeDialog({
  threadId,
  parentId,
  disabled,
  onClose,
  onShow,
}: {
  threadId: string
  /** The point whose bar was clicked; null = closed. Its current version is selected first. */
  parentId: string | null
  disabled?: boolean
  onClose: () => void
  onShow: (parentId: string, versionId: string) => Promise<boolean>
}) {
  const { redact } = usePrivacyScreen()
  const open = parentId !== null
  const [tree, setTree] = useState<VersionTree | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())

  // Read the tree each time the dialog opens; select the clicked point's current version.
  useEffect(() => {
    if (parentId === null) return
    let cancelled = false
    setTree(null)
    setLoadError(null)
    setPreview(null)
    setCollapsed(new Set())
    fetch(`/api/sessions/${threadId}/versions/tree`)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const body = (await res.json()) as VersionTree
        if (cancelled) return
        setTree(body)
        const point = findPoint(body.root.next, parentId) ?? body.root.next
        const version = point?.versions.find((v) => v.is_current) ?? point?.versions[0]
        setSelected(point && version ? rowKey(point.parent_id, version.id) : null)
      })
      .catch(() => {
        if (!cancelled) setLoadError('The version tree could not be read. Close the dialog and try again.')
      })
    return () => {
      cancelled = true
    }
  }, [threadId, parentId])

  const rows = useMemo(() => {
    const out: Row[] = []
    flatten(tree?.root.next ?? null, 0, collapsed, out)
    return out
  }, [tree, collapsed])
  const versionRows = useMemo(
    () => rows.filter((r): r is Extract<Row, { kind: 'version' }> => r.kind === 'version'),
    [rows],
  )
  const current = versionRows.find((r) => r.key === selected) ?? null

  // Read the selected version's branch (the key carries its point and version).
  useEffect(() => {
    if (!selected || !tree) return
    let cancelled = false
    const at = selected.indexOf('@')
    const versionId = selected.slice(0, at)
    const pointId = selected.slice(at + 1)
    setPreviewError(null)
    const query = new URLSearchParams({ parent_id: pointId, version_id: versionId })
    fetch(`/api/sessions/${threadId}/versions/preview?${query}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const body = (await res.json()) as Record<string, unknown>
        if (cancelled) return
        setPreview({
          key: selected,
          earlierTurns: typeof body.earlier_turns === 'number' ? body.earlier_turns : 0,
          messages: convertMafMessages(
            (body.messages as Record<string, unknown>[]) ?? [],
            body.translations,
            body.context_excluded,
            body.visual_states,
          ),
        })
      })
      .catch(() => {
        if (!cancelled) setPreviewError('This version could not be read.')
      })
    return () => {
      cancelled = true
    }
  }, [threadId, selected, tree])

  // Keep the selected row in view (first of all when the dialog opens).
  useEffect(() => {
    if (selected) rowRefs.current.get(selected)?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const toggle = useCallback((versionId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(versionId)) next.delete(versionId)
      else next.add(versionId)
      return next
    })
  }, [])

  const show = useCallback(async () => {
    if (!current || current.version.shown || disabled || busy) return
    setBusy(true)
    const ok = await onShow(current.point.parent_id, current.version.id)
    setBusy(false)
    if (ok) onClose()
  }, [current, disabled, busy, onShow, onClose])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!current) return
    const at = versionRows.findIndex((r) => r.key === current.key)
    const move = (to: number) => {
      const row = versionRows[Math.max(0, Math.min(versionRows.length - 1, to))]
      if (!row) return
      setSelected(row.key)
      rowRefs.current.get(row.key)?.focus()
    }
    if (event.key === 'ArrowDown') move(at + 1)
    else if (event.key === 'ArrowUp') move(at - 1)
    else if (event.key === 'ArrowLeft' && current.version.next && !collapsed.has(current.version.id))
      toggle(current.version.id)
    else if (event.key === 'ArrowRight' && current.version.next && collapsed.has(current.version.id))
      toggle(current.version.id)
    else if (event.key === 'Enter') void show()
    else return
    event.preventDefault()
  }

  const shownPreview = preview && current && preview.key === current.key ? preview : null
  const points = countPoints(tree?.root.next ?? null)
  // A turn is out of context when its question is (PRP-0283); its answer follows.
  let outOfContext = false

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="flex h-[90vh] w-[90vw] max-w-[90vw] flex-col gap-0 p-0"
        data-testid="version-tree-dialog">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle className="flex items-center gap-2">
            <ListTree className="h-4 w-4" aria-hidden="true" />
            Version tree
          </DialogTitle>
          <DialogDescription>
            {tree ? `${tree.version_count} versions at ${points === 1 ? '1 point' : `${points} points`}. ` : ''}
            Choose a version to read its branch to the end; Show this version makes it the conversation the model
            continues.
          </DialogDescription>
        </DialogHeader>
        {loadError ? (
          <p role="alert" className="px-6 py-4 text-sm text-red-600">
            {loadError}
          </p>
        ) : !tree ? (
          <p className="flex-1 py-6 text-center text-sm text-muted-foreground">Reading the versions...</p>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <div
              role="tree"
              aria-label="Versions"
              tabIndex={-1}
              onKeyDown={onKeyDown}
              data-testid="version-tree"
              className="max-h-[40%] shrink-0 overflow-y-auto border-b py-2 md:max-h-none md:w-96 md:border-r md:border-b-0">
              <div className="px-3 py-1 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">Start</span>
                {tree.root.label && (
                  <span className="ml-2">&ldquo;{redact(tree.root.label, 'version-tree:root')}&rdquo;</span>
                )}
                {tree.root.turns > 0 && <span className="ml-2 tabular-nums">{turnsText(tree.root.turns)}</span>}
              </div>
              {rows.map((row) =>
                row.kind === 'point' ? (
                  <div
                    key={row.key}
                    className="px-3 pt-2 pb-0.5 text-[11px] font-semibold tracking-wide text-muted-foreground"
                    style={{ paddingLeft: `${0.75 + row.depth * 1.25}rem` }}>
                    {pointTitle(row.point)}
                  </div>
                ) : (
                  <div
                    key={row.key}
                    className="flex items-center"
                    style={{ paddingLeft: `${0.5 + row.depth * 1.25}rem` }}>
                    {row.version.next ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        className="flex h-5 w-5 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
                        onClick={() => toggle(row.version.id)}
                        aria-label={collapsed.has(row.version.id) ? 'Expand' : 'Collapse'}>
                        {collapsed.has(row.version.id) ? (
                          <ChevronRight className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        )}
                      </button>
                    ) : (
                      <span className="w-5 shrink-0" />
                    )}
                    <button
                      type="button"
                      role="treeitem"
                      aria-selected={row.key === selected}
                      aria-expanded={row.version.next ? !collapsed.has(row.version.id) : undefined}
                      tabIndex={row.key === selected ? 0 : -1}
                      data-testid="version-tree-row"
                      data-shown={row.version.shown || undefined}
                      ref={(el) => {
                        if (el) rowRefs.current.set(row.key, el)
                        else rowRefs.current.delete(row.key)
                      }}
                      onClick={() => setSelected(row.key)}
                      onDoubleClick={() => void show()}
                      className={cn(
                        'mr-2 flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1 text-left text-sm hover:bg-accent',
                        row.key === selected && 'bg-accent',
                      )}>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                        v{row.version.index + 1}
                      </span>
                      <span
                        className="shrink-0 rounded border px-1 text-[10px] text-muted-foreground"
                        title={
                          row.version.kind === 'question'
                            ? 'Starts with an edited question'
                            : row.version.kind === 'answer'
                              ? 'Starts with a regenerated answer'
                              : 'No messages yet'
                        }>
                        {row.version.kind === 'question' ? 'Q' : row.version.kind === 'answer' ? 'A' : '-'}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {row.version.kind === 'empty'
                          ? 'No messages yet'
                          : row.version.kind === 'question'
                            ? redact(row.version.label, `version-tree:${row.version.id}`)
                            : row.version.label}
                      </span>
                      {row.version.shown && (
                        <span className="shrink-0 rounded-full border border-primary/50 px-1.5 text-[10px] text-primary">
                          Shown
                        </span>
                      )}
                      {row.version.turns > 0 && (
                        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                          {turnsText(row.version.turns)}
                        </span>
                      )}
                    </button>
                  </div>
                ),
              )}
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="version-preview">
              {current && (
                <div className="border-b px-6 py-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    Version {current.version.index + 1} of {current.point.versions.length}
                  </span>
                  <span className="ml-2">{pointTitle(current.point).toLowerCase()}</span>
                  {current.version.created_at && (
                    <span className="ml-2">{formatSessionDateTime(current.version.created_at)}</span>
                  )}
                </div>
              )}
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-3">
                {previewError ? (
                  <p role="alert" className="text-sm text-red-600">
                    {previewError}
                  </p>
                ) : !shownPreview ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    {current ? 'Reading the version...' : 'Choose a version.'}
                  </p>
                ) : (
                  <>
                    {shownPreview.earlierTurns > 0 && (
                      <p className="mb-3 text-xs text-muted-foreground">
                        {shownPreview.earlierTurns === 1
                          ? '1 earlier turn'
                          : `${shownPreview.earlierTurns} earlier turns`}{' '}
                        before this version
                      </p>
                    )}
                    {shownPreview.messages.length === 0 && (
                      <p className="text-sm text-muted-foreground">This version has no messages yet.</p>
                    )}
                    {shownPreview.messages.map((m) => {
                      if (m.role === 'user') outOfContext = m.outOfContext === true
                      return (
                        <div
                          key={m.id}
                          data-testid="version-preview-message"
                          data-role={m.role}
                          className={cn('mb-3 rounded-md border px-3 py-2', outOfContext && 'opacity-60')}>
                          <div className="mb-1 flex items-center gap-2 text-[11px] font-semibold text-muted-foreground">
                            {m.role === 'user' ? 'You' : 'Assistant'}
                            {m.role === 'user' && m.outOfContext && (
                              <span className="rounded-full border px-1.5 font-normal">Not in context</span>
                            )}
                            {m.images && m.images.length > 0 && (
                              <span className="font-normal">
                                {m.images.length === 1 ? '1 image' : `${m.images.length} images`}
                              </span>
                            )}
                          </div>
                          {m.role === 'user' ? (
                            <p className="text-sm break-words whitespace-pre-wrap">
                              {redact(m.content, `version-preview:${m.id}`)}
                            </p>
                          ) : (
                            <div className="text-sm">
                              <MarkdownRenderer content={m.content} />
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </>
                )}
              </div>
              <div className="flex justify-end border-t px-6 py-3">
                <Button
                  size="sm"
                  onClick={() => void show()}
                  disabled={!current || current.version.shown || disabled || busy}
                  data-testid="version-tree-show">
                  {current?.version.shown ? 'Shown now' : 'Show this version'}
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
