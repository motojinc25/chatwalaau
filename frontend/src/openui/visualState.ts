// The state of the latest visual answer, sent once with the next question (PRP-0299, UDR-0279 D1 / D2, CTR-0302 v9).
//
// Each interactive OpenUIBlock (only the latest idle answer has one) keeps here what it shows now: the values of its
// $variables and the live data its Queries read. The next user turn takes this chat's entries (each once) and sends
// them as ONE AG-UI context entry `openui_visual:<answer message id>`; the backend adds it to that turn for the model
// (app/openui/visual_state.py) and the save keeps the text beside the question (shown there, never sent again).

/** The description prefix the backend recognizes (app/openui/visual_state.py). */
export const OPENUI_VISUAL_CONTEXT_PREFIX = 'openui_visual:'
/** The longest text sent, in characters (the backend accepts up to 4,000). */
export const VISUAL_STATE_MAX_CHARS = 2_000
/** The longest single value in the text, in characters. */
export const VISUAL_STATE_VALUE_CHARS = 600

interface Entry {
  threadId: string
  messageId: string
  text: string
}

const entries = new Map<string, Entry>()

/** Keep (or with an empty text, drop) one block's state, keyed by the block. */
export function setVisualState(blockKey: string, threadId: string, messageId: string, text: string): void {
  if (text.trim()) entries.set(blockKey, { threadId, messageId, text })
  else entries.delete(blockKey)
}

/** Forget one block's state (it is no longer the latest answer, or it left the page). */
export function dropVisualState(blockKey: string): void {
  entries.delete(blockKey)
}

/** Take this chat's states for the next question (each is sent once); null when there is none. */
export function takeVisualState(threadId: string | null): { messageId: string; text: string } | null {
  if (!threadId) return null
  const taken: Entry[] = []
  for (const [key, entry] of entries) {
    if (entry.threadId !== threadId) continue
    taken.push(entry)
    entries.delete(key)
  }
  if (taken.length === 0) return null
  const text = cut(taken.map((e) => e.text).join('\n\n'), VISUAL_STATE_MAX_CHARS)
  return { messageId: taken[0].messageId, text }
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function valueText(value: unknown): string {
  let text: string
  try {
    text = typeof value === 'string' ? JSON.stringify(value) : (JSON.stringify(value) ?? String(value))
  } catch {
    text = String(value)
  }
  return cut(text, VISUAL_STATE_VALUE_CHARS)
}

export interface VisualStateParts {
  /** `$name` -> current value. */
  variables: Record<string, unknown>
  /** Label (statement, with the tool) -> the latest live result. */
  live: [label: string, data: unknown][]
  /** Labels of Queries whose live data could not be loaded. */
  failed: string[]
  /** True once the user changed a $variable from the value the answer wrote. */
  changed: boolean
}

/** The text the model reads; empty while the visual still shows only what the answer wrote. */
export function formatVisualState(parts: VisualStateParts): string {
  const lines: string[] = []
  const vars = Object.entries(parts.variables)
  if (vars.length > 0) {
    lines.push('Choices:')
    for (const [name, value] of vars) lines.push(`- ${name} = ${valueText(value)}`)
  }
  if (parts.live.length > 0) {
    lines.push('Live data:')
    for (const [label, data] of parts.live) lines.push(`- ${label}: ${valueText(data)}`)
  }
  if (parts.failed.length > 0) lines.push(`Could not be loaded (old values shown): ${parts.failed.join(', ')}`)
  if (!parts.changed && parts.live.length === 0 && parts.failed.length === 0) return ''
  return lines.join('\n')
}
