import { useCallback, useEffect, useRef, useState } from 'react'
import { deleteTranslation, type Language, languageKey, rememberLanguage, translateAnswer } from '@/lib/translation'
import type { AnswerTranslation, ChatMessage } from '@/types/chat'

const ORIGINAL = 'original'

/** One page of an answer: the original, or a translation that is stored or being written. */
export interface AnswerPage {
  key: string
  lang: string
  name: string
  text: string
  stored?: AnswerTranslation
  running?: boolean
}

export type UpdateTranslations = (
  messageId: string,
  update: (pages: AnswerTranslation[]) => AnswerTranslation[],
) => void

interface Running {
  language: Language
  text: string
}

/**
 * The pages of one answer (CTR-0296, PRP-0274, UDR-0254 D5). The shown page is view state of this
 * message only: an opened chat always starts on the original.
 */
export function useAnswerTranslation(
  threadId: string | undefined,
  message: ChatMessage,
  onUpdate: UpdateTranslations | undefined,
) {
  const [current, setCurrent] = useState(ORIGINAL)
  const [running, setRunning] = useState<Running | null>(null)
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const messageId = message.id

  // Leaving the chat stops the translation; an unfinished one is never saved.
  useEffect(() => () => abortRef.current?.abort(), [])

  const pages: AnswerPage[] = [{ key: ORIGINAL, lang: '', name: 'Original', text: message.content }]
  for (const page of message.translations ?? []) {
    pages.push({ key: page.lang, lang: page.lang, name: page.name, text: page.text, stored: page })
  }
  if (running) {
    const key = languageKey(running.language)
    const writing: AnswerPage = {
      key,
      lang: key,
      name: running.language.name,
      text: running.text,
      running: true,
    }
    const replaced = pages.findIndex((p) => p.key === key)
    if (replaced === -1) pages.push(writing)
    else pages[replaced] = writing
  }
  const index = Math.max(
    0,
    pages.findIndex((p) => p.key === current),
  )

  const start = useCallback(
    async (language: Language) => {
      if (!threadId || !onUpdate || abortRef.current) return
      const controller = new AbortController()
      abortRef.current = controller
      const key = languageKey(language)
      setError(null)
      setRunning({ language, text: '' })
      setCurrent(key)
      rememberLanguage(language)
      let text = ''
      try {
        const page = await translateAnswer(
          threadId,
          messageId,
          language,
          (delta) => {
            text += delta
            setRunning({ language, text })
          },
          controller.signal,
        )
        onUpdate(messageId, (prev) =>
          prev.some((p) => p.lang === page.lang) ? prev.map((p) => (p.lang === page.lang ? page : p)) : [...prev, page],
        )
        // The server's key is the stored one.
        setCurrent((shown) => (shown === key ? page.lang : shown))
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'The translation failed.')
      } finally {
        abortRef.current = null
        setRunning(null)
      }
    },
    [threadId, messageId, onUpdate],
  )

  const stop = useCallback(() => abortRef.current?.abort(), [])

  const remove = useCallback(
    async (page: AnswerTranslation) => {
      if (!threadId || !onUpdate) return
      setError(null)
      try {
        await deleteTranslation(threadId, messageId, page.id)
        onUpdate(messageId, (prev) => prev.filter((p) => p.id !== page.id))
        setCurrent(ORIGINAL)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'The translation could not be deleted.')
      }
    },
    [threadId, messageId, onUpdate],
  )

  const dismissError = useCallback(() => setError(null), [])

  return {
    pages,
    index,
    page: pages[index],
    isRunning: running !== null,
    error,
    dismissError,
    show: setCurrent,
    start,
    stop,
    remove,
  }
}

export type AnswerTranslationState = ReturnType<typeof useAnswerTranslation>
