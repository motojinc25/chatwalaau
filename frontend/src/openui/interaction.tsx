// OpenUI interaction, stage 2 (CTR-0302 v2, PRP-0292, UDR-0272).
//
// - OpenUIHostContext: the chat that renders the answer (ChatPanel) sends a visual answer's action as a user turn,
//   the MCP App ui/message pattern (McpAppHost), and runs its Queries (stage 3, PRP-0294). Absent on shared links
//   and in previews: nothing can be sent or fetched there.
// - OpenUIInteractiveContext: ChatMessageItem sets it to true only for the chat's last message when it is an
//   assistant message and the chat is idle (D3). Every control is disabled otherwise.
// - BlockActionContext: per OpenUIBlock, a Form hands its checked values to the block's onAction (labels are the
//   keys, D1) because the OpenUI form store carries field names only.
// - composeActionMessage: the ONE text the chat shows and the model reads (D2).
import { createContext, useContext } from 'react'

export interface OpenUIHost {
  /** Send the text as a user turn; false when refused (the chat is busy). */
  send: (text: string) => boolean
  /**
   * Run a visual's Query through the server (CTR-0303, PRP-0294, UDR-0274 D4): the tool's JSON data, or a thrown
   * Error with the server's message. Absent where no chat can be asked (shared links, previews).
   */
  query?: (tool: string, args: Record<string, unknown>) => Promise<unknown>
  /** The chat the answer belongs to (PRP-0299): the visual's state is kept for this chat's next question. */
  threadId?: string | null
}

export const OpenUIHostContext = createContext<OpenUIHost | null>(null)
export const OpenUIInteractiveContext = createContext(false)
/**
 * True while this message is the answer being streamed (PRP-0295, UDR-0275 D1): OpenUIBlock passes it to the Renderer
 * as isStreaming, so a cut statement is not reported as an error and Queries wait for the whole program.
 */
export const OpenUIStreamingContext = createContext(false)
/** The id of the answer that holds the block (PRP-0299, UDR-0279 D1): its visual state is sent under this id. */
export const OpenUIMessageContext = createContext<string | null>(null)

/** True when this visual's controls may be used: a host exists and the message is the latest, idle answer. */
export function useOpenUIInteractive(): boolean {
  const host = useContext(OpenUIHostContext)
  const interactive = useContext(OpenUIInteractiveContext)
  return host !== null && interactive
}

export type FormEntry = [label: string, value: string]

export interface BlockActions {
  /** Called by a Form button right before it triggers its action: the form's filled values, in field order. */
  stage: (formName: string | undefined, entries: FormEntry[]) => void
}

export const BlockActionContext = createContext<BlockActions | null>(null)

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/

function contextEntries(context: unknown): string[] {
  if (context === undefined || context === null || context === '') return []
  if (typeof context === 'string' || typeof context === 'number' || typeof context === 'boolean') {
    return [String(context)]
  }
  if (Array.isArray(context))
    return [context.map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(', ')]
  if (typeof context === 'object') {
    return Object.entries(context as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
  }
  return []
}

/**
 * The user turn a click sends (D2): the message, then the filled values as `label: value` and the action's context,
 * in parentheses -- full-width `（、）` when the message has CJK characters, otherwise `( , )`.
 */
export function composeActionMessage(message: string, entries: FormEntry[], context?: unknown): string {
  const base = message.trim()
  const parts = [
    ...entries.filter(([, v]) => v.trim() !== '').map(([label, v]) => (v === label ? label : `${label}: ${v}`)),
    ...contextEntries(context),
  ]
  if (parts.length === 0) return base
  const cjk = CJK.test(base) || (!base && parts.some((p) => CJK.test(p)))
  const body = parts.join(cjk ? '、' : ', ')
  if (!base) return body
  return cjk ? `${base}（${body}）` : `${base} (${body})`
}

/** `open_url` opens only http(s) URLs, in a new tab without opener or referrer (D2). */
export function openSafeUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  window.open(parsed.href, '_blank', 'noopener,noreferrer')
  return true
}
