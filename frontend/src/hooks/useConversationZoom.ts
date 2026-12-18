import { createContext, useCallback, useContext, useMemo, useState } from 'react'

/**
 * Conversation zoom (CTR-0299, PRP-0285 / UDR-0265).
 *
 * The conversation column and the composer are enlarged with CSS `zoom`, so their width and their text grow
 * together and every line breaks where it broke at 100 % (D1). The level used is the largest level not above the
 * chosen one whose column still fits the chat area (D2); on the narrow tier there is no zoom (D3). Only the chosen
 * level is saved, per browser (D4).
 */

/** localStorage key of the chosen level (UDR-0265 D4). */
export const CONVERSATION_ZOOM_STORAGE_KEY = 'chatwalaau:conversation-zoom'

/** The levels, in percent (UDR-0265 D2). */
export const ZOOM_LEVELS = [100, 110, 125, 150, 175, 200] as const

/** The chat column's width at 100 %: Tailwind `max-w-3xl` (48 rem). */
export const CHAT_COLUMN_PX = 768

export interface ConversationZoomApi {
  /** The level the person chose, in percent. */
  chosen: number
  /** The level in use: the chosen one capped by the chat area's width (100 on the narrow tier). */
  used: number
  /** `used / 100`, the value for the CSS `zoom` property. */
  factor: number
  /** True on a wide screen, where the control is offered. */
  available: boolean
  canZoomIn: boolean
  canZoomOut: boolean
  zoomIn: () => void
  zoomOut: () => void
  reset: () => void
  /** The chat area's width in px, reported by ChatPanel's ResizeObserver (0 = not measured yet). */
  setAvailableWidth: (px: number) => void
}

/** Default: no zoom, so a component outside the provider renders as before. */
export const ConversationZoomContext = createContext<ConversationZoomApi>({
  chosen: 100,
  used: 100,
  factor: 1,
  available: false,
  canZoomIn: false,
  canZoomOut: false,
  zoomIn: () => {},
  zoomOut: () => {},
  reset: () => {},
  setAvailableWidth: () => {},
})

export function useConversationZoom(): ConversationZoomApi {
  return useContext(ConversationZoomContext)
}

/** A level whose column fits `width` px. */
export function fits(level: number, width: number): boolean {
  return (CHAT_COLUMN_PX * level) / 100 <= width
}

/** The level used for a chosen level in a chat area of `width` px (UDR-0265 D2). */
export function usedLevel(chosen: number, width: number): number {
  let used = 100
  for (const level of ZOOM_LEVELS) {
    if (level <= chosen && fits(level, width)) used = level
  }
  return used
}

/** The saved level; anything but a known level, or a storage that throws, reads as 100. */
export function readChosenLevel(): number {
  try {
    const raw = window.localStorage.getItem(CONVERSATION_ZOOM_STORAGE_KEY)
    const value = raw === null ? 100 : Number(raw)
    return (ZOOM_LEVELS as readonly number[]).includes(value) ? value : 100
  } catch {
    return 100
  }
}

function saveChosenLevel(level: number): void {
  try {
    if (level === 100) window.localStorage.removeItem(CONVERSATION_ZOOM_STORAGE_KEY)
    else window.localStorage.setItem(CONVERSATION_ZOOM_STORAGE_KEY, String(level))
  } catch {
    // Storage unavailable: the level holds for this page only.
  }
}

/** The state behind ConversationZoomContext, mounted by ChatPage. `narrow` turns the zoom off (UDR-0265 D3). */
export function useConversationZoomState(narrow: boolean): ConversationZoomApi {
  const [chosen, setChosen] = useState<number>(readChosenLevel)
  const [width, setWidth] = useState(0)

  const choose = useCallback((level: number) => {
    setChosen(level)
    saveChosenLevel(level)
  }, [])

  const available = !narrow
  const used = available && width > 0 ? usedLevel(chosen, width) : 100
  const next = ZOOM_LEVELS.find((l) => l > used)
  const prev = [...ZOOM_LEVELS].reverse().find((l) => l < used)
  const canZoomIn = available && next !== undefined && fits(next, width)
  const canZoomOut = available && prev !== undefined

  const zoomIn = useCallback(() => {
    if (canZoomIn && next !== undefined) choose(next)
  }, [canZoomIn, next, choose])
  const zoomOut = useCallback(() => {
    if (canZoomOut && prev !== undefined) choose(prev)
  }, [canZoomOut, prev, choose])
  const reset = useCallback(() => choose(100), [choose])
  const setAvailableWidth = useCallback((px: number) => setWidth(Math.max(0, Math.floor(px))), [])

  return useMemo(
    () => ({
      chosen,
      used,
      factor: used / 100,
      available,
      canZoomIn,
      canZoomOut,
      zoomIn,
      zoomOut,
      reset,
      setAvailableWidth,
    }),
    [chosen, used, available, canZoomIn, canZoomOut, zoomIn, zoomOut, reset, setAvailableWidth],
  )
}
