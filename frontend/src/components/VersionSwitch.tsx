import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { VersionPoint } from '@/types/chat'

/**
 * The Versions bar (CTR-0018 v6, PRP-0282, UDR-0262 D7): `< Version 2 / 3 >` under the first message of the shown
 * version -- the question of an edit, the answer of a regenerate -- or at the end of the chat when that version is
 * still empty. The arrows move by creation order and make that version the one the conversation continues from.
 * Its label and wording keep it apart from the translation pager (`Answer pages`).
 */
export function VersionSwitch({
  point,
  disabled,
  onSelect,
}: {
  point: VersionPoint
  disabled?: boolean
  onSelect: (parentId: string, versionId: string) => void
}) {
  const { ids, current } = point
  const iconClass = 'h-6 w-6 text-muted-foreground hover:text-foreground'
  return (
    <nav
      aria-label="Versions"
      data-testid="version-switch"
      data-parent-id={point.parentId}
      className="flex items-center gap-1 pr-4 pb-1 pl-14 text-xs text-muted-foreground">
      <Button
        variant="ghost"
        size="icon"
        className={iconClass}
        disabled={disabled || current === 0}
        onClick={() => onSelect(point.parentId, ids[current - 1])}
        title="Previous version"
        aria-label="Previous version">
        <ChevronLeft className="h-3.5 w-3.5" />
      </Button>
      <span className="tabular-nums" aria-live="polite">
        Version {current + 1} / {ids.length}
      </span>
      <Button
        variant="ghost"
        size="icon"
        className={iconClass}
        disabled={disabled || current === ids.length - 1}
        onClick={() => onSelect(point.parentId, ids[current + 1])}
        title="Next version"
        aria-label="Next version">
        <ChevronRight className="h-3.5 w-3.5" />
      </Button>
      {point.anchorId === null && <span>This version has no messages yet.</span>}
    </nav>
  )
}
