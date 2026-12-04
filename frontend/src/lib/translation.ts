import type { AnswerTranslation } from '@/types/chat'

/**
 * Answer translations (CTR-0295, PRP-0274, UDR-0254): the language list, the operator's pinned
 * and recent languages (kept in this browser), and the API client.
 */

export interface Language {
  /** BCP 47 code; empty for a language the user typed. */
  code: string
  /** English name, sent to the model. */
  name: string
  /** The language's own name, shown in the menu. */
  native: string
}

const LIST: [code: string, name: string, native: string][] = [
  ['en', 'English', 'English'],
  ['ja', 'Japanese', '日本語'],
  ['zh-Hans', 'Chinese (Simplified)', '简体中文'],
  ['zh-Hant', 'Chinese (Traditional)', '繁體中文'],
  ['ko', 'Korean', '한국어'],
  ['es', 'Spanish', 'Español'],
  ['fr', 'French', 'Français'],
  ['de', 'German', 'Deutsch'],
  ['pt-BR', 'Portuguese (Brazil)', 'Português (Brasil)'],
  ['pt', 'Portuguese (Portugal)', 'Português (Portugal)'],
  ['it', 'Italian', 'Italiano'],
  ['nl', 'Dutch', 'Nederlands'],
  ['ru', 'Russian', 'Русский'],
  ['uk', 'Ukrainian', 'Українська'],
  ['pl', 'Polish', 'Polski'],
  ['cs', 'Czech', 'Čeština'],
  ['ro', 'Romanian', 'Română'],
  ['hu', 'Hungarian', 'Magyar'],
  ['el', 'Greek', 'Ελληνικά'],
  ['sv', 'Swedish', 'Svenska'],
  ['da', 'Danish', 'Dansk'],
  ['nb', 'Norwegian', 'Norsk bokmål'],
  ['fi', 'Finnish', 'Suomi'],
  ['tr', 'Turkish', 'Türkçe'],
  ['ar', 'Arabic', 'العربية'],
  ['he', 'Hebrew', 'עברית'],
  ['fa', 'Persian', 'فارسی'],
  ['hi', 'Hindi', 'हिन्दी'],
  ['bn', 'Bengali', 'বাংলা'],
  ['th', 'Thai', 'ไทย'],
  ['vi', 'Vietnamese', 'Tiếng Việt'],
  ['id', 'Indonesian', 'Bahasa Indonesia'],
  ['ms', 'Malay', 'Bahasa Melayu'],
  ['fil', 'Filipino', 'Filipino'],
  ['haw', 'Hawaiian', 'ʻŌlelo Hawaiʻi'],
]

export const LANGUAGES: Language[] = LIST.map(([code, name, native]) => ({ code, name, native }))

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]))

/** The stored key of a language: its code, or `x:<name>` for a typed one (as the server makes it). */
export function languageKey(language: Language): string {
  return language.code || `x:${language.name.toLowerCase()}`
}

/** The name shown for a stored page: the language's own name, else the stored name. */
export function pageLabel(page: { lang: string; name: string }): string {
  return BY_CODE.get(page.lang)?.native ?? page.name
}

export function textDirection(lang: string): 'rtl' | 'auto' {
  return ['ar', 'he', 'fa', 'ur'].includes(lang.split('-')[0]) ? 'rtl' : 'auto'
}

/** Case-insensitive match on the own name, the English name and the code. */
export function searchLanguages(query: string): Language[] {
  const q = query.trim().toLowerCase()
  if (!q) return LANGUAGES
  return LANGUAGES.filter((l) => [l.native, l.name, l.code].some((s) => s.toLowerCase().includes(q)))
}

/** A language the user typed, or null when it cannot be a language name (the server's rule). */
export function typedLanguage(query: string): Language | null {
  const name = query.trim().replace(/\s+/g, ' ')
  return /^\p{L}[\p{L}\p{M}\p{N}_ '()\-.,]{0,39}$/u.test(name) ? { code: '', name, native: name } : null
}

// --- Pinned and recent languages (this browser only) -----------------------------------------

const PINNED_KEY = 'chatwalaau-translation-pinned'
const RECENT_KEY = 'chatwalaau-translation-recent'
const MAX_RECENT = 4

function readList(key: string): Language[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((entry): Language[] => {
      if (typeof entry !== 'string') return []
      const listed = BY_CODE.get(entry)
      if (listed) return [listed]
      const typed = entry.startsWith('x:') ? typedLanguage(entry.slice(2)) : null
      return typed ? [typed] : []
    })
  } catch {
    return []
  }
}

function writeList(key: string, languages: Language[]): void {
  try {
    // A typed name keeps its spelling here; only the comparison ignores case.
    localStorage.setItem(key, JSON.stringify(languages.map((l) => l.code || `x:${l.name}`)))
  } catch {
    // Storage is unavailable: the suggestions are simply not remembered.
  }
}

const without = (list: Language[], language: Language) => list.filter((l) => languageKey(l) !== languageKey(language))

export function pinnedLanguages(): Language[] {
  return readList(PINNED_KEY)
}

export function togglePinned(language: Language): void {
  const pinned = readList(PINNED_KEY)
  const rest = without(pinned, language)
  writeList(PINNED_KEY, rest.length === pinned.length ? [...pinned, language] : rest)
}

export function rememberLanguage(language: Language): void {
  writeList(RECENT_KEY, [language, ...without(readList(RECENT_KEY), language)].slice(0, MAX_RECENT))
}

function browserLanguages(): Language[] {
  return (navigator.languages ?? []).flatMap((tag): Language[] => {
    const [base, ...rest] = tag.split('-')
    let code = base
    if (base === 'zh') code = rest.some((r) => ['Hant', 'TW', 'HK', 'MO'].includes(r)) ? 'zh-Hant' : 'zh-Hans'
    else if (base === 'no') code = 'nb'
    const language = BY_CODE.get(tag) ?? BY_CODE.get(code)
    return language ? [language] : []
  })
}

/** Pinned first, then recently used, then the browser's languages; English when nothing else. */
export function suggestedLanguages(): Language[] {
  const unique = new Map<string, Language>()
  for (const l of [...pinnedLanguages(), ...readList(RECENT_KEY), ...browserLanguages(), LANGUAGES[0]]) {
    if (!unique.has(languageKey(l))) unique.set(languageKey(l), l)
  }
  return [...unique.values()]
}

// --- Stored pages ----------------------------------------------------------------------------

/** FNV-1a over UTF-16 code units; `app/session/translation.py` computes the same value. */
export function sourceHash(text: string): string {
  let value = 0x811c9dc5
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193) >>> 0
  return `${value.toString(16).padStart(8, '0')}-${text.length}`
}

/** One answer's pages from a session record; anything malformed is dropped. */
export function parseTranslations(value: unknown): AnswerTranslation[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((raw): AnswerTranslation[] => {
    const p = raw as Partial<AnswerTranslation> | null
    if (!p || typeof p.id !== 'string' || typeof p.text !== 'string' || typeof p.lang !== 'string') return []
    return [
      {
        id: p.id,
        lang: p.lang,
        name: typeof p.name === 'string' ? p.name : p.lang,
        text: p.text,
        model: typeof p.model === 'string' ? p.model : '',
        source_hash: typeof p.source_hash === 'string' ? p.source_hash : '',
      },
    ]
  })
}

// --- API -------------------------------------------------------------------------------------

async function failure(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: unknown }
    if (typeof body.detail === 'string') return body.detail
  } catch {
    // not JSON: the status says enough
  }
  return `The request failed (HTTP ${res.status}).`
}

/** Streams one translation; resolves with the saved page, throws with a message to show. */
export async function translateAnswer(
  threadId: string,
  messageId: string,
  language: Language,
  onDelta: (text: string) => void,
  signal: AbortSignal,
): Promise<AnswerTranslation> {
  const res = await fetch(`/api/sessions/${threadId}/translations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message_id: messageId, lang: language.code, name: language.name }),
    signal,
  })
  if (!res.ok || !res.body) throw new Error(await failure(res))
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const events = buffer.split('\n\n')
    buffer = events.pop() ?? ''
    for (const event of events) {
      if (!event.startsWith('data: ')) continue
      const data = JSON.parse(event.slice(6)) as {
        type: string
        text?: string
        message?: string
        translation?: unknown
      }
      if (data.type === 'delta') onDelta(data.text ?? '')
      else if (data.type === 'error') throw new Error(data.message)
      else if (data.type === 'done') {
        const [page] = parseTranslations([data.translation])
        if (page) return page
      }
    }
  }
  throw new Error('The connection was lost before the translation was complete. It may not have been saved.')
}

export async function deleteTranslation(threadId: string, messageId: string, translationId: string): Promise<void> {
  const res = await fetch(
    `/api/sessions/${threadId}/translations/${encodeURIComponent(messageId)}/${encodeURIComponent(translationId)}`,
    { method: 'DELETE' },
  )
  if (!res.ok) throw new Error(await failure(res))
}
