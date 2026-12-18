import { Minus, Plus, ZoomIn } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useConversationZoom } from '@/hooks/useConversationZoom'
import { cn } from '@/lib/utils'

/**
 * The Conversation size control (CTR-0299, PRP-0285 / UDR-0265 D5).
 *
 * Immediately left of Privacy Screen on /chat, wide screens only. An icon at 100 %, the icon and the level in use
 * otherwise. The menu stays open while `-` / `+` are pressed, so the person watches the conversation grow. There is
 * no keyboard shortcut: Ctrl + / Ctrl - stay the browser's own zoom.
 */
export function ConversationZoomControl() {
  const zoom = useConversationZoom()
  if (!zoom.available) return null
  const zoomed = zoom.used !== 100
  const capped = zoom.chosen > zoom.used

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size={zoomed ? 'sm' : 'icon'}
          className={cn(
            'h-8 text-muted-foreground hover:text-foreground',
            zoomed ? 'gap-1 px-2 text-xs font-medium tabular-nums' : 'w-8',
          )}
          title="Conversation size"
          aria-label={zoomed ? `Conversation size ${zoom.used}%` : 'Conversation size'}
          data-testid="conversation-zoom-open">
          <ZoomIn className="h-4 w-4" />
          {zoomed && <span>{zoom.used}%</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel>Conversation size</DropdownMenuLabel>
        <div className="flex items-center justify-between gap-2 px-2 py-1">
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={!zoom.canZoomOut}
            onClick={zoom.zoomOut}>
            <Minus className="h-4 w-4" />
          </Button>
          <span className="text-sm font-medium tabular-nums" aria-live="polite" data-testid="conversation-zoom-level">
            {zoom.used}%
          </span>
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8"
            aria-label="Zoom in"
            title={zoom.canZoomIn ? 'Zoom in' : 'The conversation already fills the width'}
            disabled={!zoom.canZoomIn}
            onClick={zoom.zoomIn}>
            <Plus className="h-4 w-4" />
          </Button>
        </div>
        {capped && (
          <p className="px-2 pb-1 text-xs text-muted-foreground" data-testid="conversation-zoom-capped">
            Chosen {zoom.chosen}%, this window fits {zoom.used}%
          </p>
        )}
        <p className="px-2 pb-1 text-xs text-muted-foreground">
          The conversation and the input grow wider with the text, so lines break as before.
        </p>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={zoom.chosen === 100} onSelect={zoom.reset}>
          Reset to 100%
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
