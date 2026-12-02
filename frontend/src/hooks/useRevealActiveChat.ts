/**
 * The session sidebar scrolls to the open chat (PRP-0272, UDR-0253).
 *
 * - D1: the target is the open chat only when it is stored (the caller passes null otherwise).
 * - D2: revealed when the sidebar opens and when the target changes, once per chat while the
 *   sidebar stays open, and never when the change came from a click on a row of this sidebar.
 * - D3: a row already in view does not move; otherwise its top goes 8 px below the list's top.
 *   Only the list container scrolls (never scrollIntoView).
 * - D4: a folder chat opens its folder; a root chat opens the Chats section and loads at most
 *   REVEAL_MAX_EXTRA_PAGES more pages while its row is missing.
 * - D5: the operator scrolling or pressing on the list drops a reveal still waiting.
 */
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'

export const REVEAL_TOP_GAP_PX = 8
export const REVEAL_MAX_EXTRA_PAGES = 10

export interface RevealTarget {
  threadId: string
  folderId: string | null
}

interface Pending {
  threadId: string
  folderId: string | null
  pagesLeft: number
}

interface Options {
  target: RevealTarget | null
  /** The list's scroll container; rows inside it carry data-thread-id. */
  listRef: RefObject<HTMLElement | null>
  /** Changes whenever loaded rows change, so a waiting reveal looks again. */
  rowsVersion: unknown
  hasMoreSessions: boolean
  isLoadingMoreSessions: boolean
  onLoadMoreSessions: () => void
  /** Expand the Folders section and this folder. */
  openFolder: (folderId: string) => void
  /** Expand the Chats section. */
  openChats: () => void
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Returns the wrapper a row click calls before switching, so that switch is not revealed (D2). */
export function useRevealActiveChat({
  target,
  listRef,
  rowsVersion,
  hasMoreSessions,
  isLoadingMoreSessions,
  onLoadMoreSessions,
  openFolder,
  openChats,
}: Options): (threadId: string) => void {
  const clickedRef = useRef<string | null>(null)
  const revealedRef = useRef<Set<string>>(new Set())
  const pendingRef = useRef<Pending | null>(null)
  const scrolledOnceRef = useRef(false)
  const [attempt, setAttempt] = useState(0)

  const markRowClick = useCallback((threadId: string) => {
    clickedRef.current = threadId
  }, [])

  const threadId = target?.threadId ?? null
  const folderId = target?.folderId ?? null

  // D1/D2: a new target starts a reveal unless it was clicked here or already revealed.
  useEffect(() => {
    if (threadId === null) {
      pendingRef.current = null
      return
    }
    const clicked = clickedRef.current === threadId
    clickedRef.current = null
    if (clicked) revealedRef.current.add(threadId)
    if (revealedRef.current.has(threadId)) {
      pendingRef.current = null
      return
    }
    pendingRef.current = { threadId, folderId, pagesLeft: REVEAL_MAX_EXTRA_PAGES }
    // D4: make the row exist.
    if (folderId) openFolder(folderId)
    else openChats()
    setAttempt((n) => n + 1)
  }, [threadId, folderId, openFolder, openChats])

  // D3/D4: look for the row after every change of the loaded rows.
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt and rowsVersion only re-run the look
  useEffect(() => {
    const pending = pendingRef.current
    const list = listRef.current
    if (!pending || !list) return
    const row = list.querySelector<HTMLElement>(`[data-thread-id="${window.CSS.escape(pending.threadId)}"]`)
    if (row) {
      pendingRef.current = null
      revealedRef.current.add(pending.threadId)
      const listBox = list.getBoundingClientRect()
      const rowBox = row.getBoundingClientRect()
      const smooth = scrolledOnceRef.current && !prefersReducedMotion()
      scrolledOnceRef.current = true
      if (rowBox.top >= listBox.top && rowBox.bottom <= listBox.bottom) return
      const top = Math.max(0, list.scrollTop + rowBox.top - listBox.top - REVEAL_TOP_GAP_PX)
      list.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' })
      return
    }
    // A folder chat waits for its folder's rows; a root chat loads the next page (bounded).
    if (pending.folderId || !hasMoreSessions || isLoadingMoreSessions || pending.pagesLeft <= 0) return
    pending.pagesLeft -= 1
    onLoadMoreSessions()
  }, [attempt, rowsVersion, hasMoreSessions, isLoadingMoreSessions, onLoadMoreSessions, listRef])

  // D5: the operator wins over a reveal still waiting.
  useEffect(() => {
    const list = listRef.current
    if (!list) return
    const drop = () => {
      pendingRef.current = null
    }
    list.addEventListener('wheel', drop, { passive: true })
    list.addEventListener('touchstart', drop, { passive: true })
    list.addEventListener('pointerdown', drop)
    return () => {
      list.removeEventListener('wheel', drop)
      list.removeEventListener('touchstart', drop)
      list.removeEventListener('pointerdown', drop)
    }
  }, [listRef])

  return markRowClick
}
