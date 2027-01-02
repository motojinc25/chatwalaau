// Renders one fenced `openui-lang` block of an assistant answer (CTR-0302, CTR-0012, PRP-0291, UDR-0271 D6).
//
// Loaded lazily by MarkdownRenderer. The program is parsed with the ChatWalaʻau library: invalid statements are
// dropped and the rest renders, so a block grows statement by statement while the answer streams. With no root
// (yet), or when a renderer throws, the block shows as a normal code block. Button actions become user turns through
// the chat's host (PRP-0292, UDR-0272 D2 / D3). Stage 3 (PRP-0294, UDR-0274 D5): a toolProvider exists ONLY while this
// is the latest idle answer, so a Query runs there and nowhere else -- older answers, shared links, previews and a
// streaming answer show the Query defaults. The same tool and arguments are fetched at most once a minute.
// PRP-0297 (UDR-0277 D3): a failed Query is held, not reported to the library (no console error); the visual is
// dimmed under "Live data could not be loaded" and Retry asks again for every held call.
// PRP-0298 (UDR-0278 D1): a Query that reads another Query waits while that one is in flight or failed, so it never
// fetches with the upstream's previous result (the last city's coordinates under the new city's name).
// PRP-0299 (UDR-0279 D1): while interactive, the block keeps what it shows now ($variables and live Query data) for
// the chat's next question (visualState.ts).
import './devtools-guard'

import { Renderer } from '@openuidev/react-lang'
import { Code, LayoutDashboard } from 'lucide-react'
import { Component, type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { CodeBlock } from '@/components/CodeBlock'
import { Button } from '@/components/ui/button'
import {
  BlockActionContext,
  type BlockActions,
  composeActionMessage,
  type FormEntry,
  OpenUIHostContext,
  OpenUIMessageContext,
  OpenUIStreamingContext,
  openSafeUrl,
  useOpenUIInteractive,
} from './interaction'
import { openuiLibrary } from './library'
import { EMPTY_GRAPH, type QueryGraph, queryGraph, statementsOf, upstreamOf } from './queryGraph'
import { dropVisualState, formatVisualState, setVisualState } from './visualState'

interface BoundaryProps {
  fallback: ReactNode
  children: ReactNode
  /** A new value clears a failure, so the next program (more streamed text, an edit) is tried again. */
  resetKey: string
}

class RenderBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidUpdate(prev: BoundaryProps) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false })
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

/** The shortest time between two fetches of the same tool and arguments by one visual (UDR-0274 D5). */
export const QUERY_FLOOR_MS = 60_000

/** An MCP-style tool result for OpenUI's extractToolResult: the data, or an error with the server's message. */
type ToolResult = { structuredContent?: unknown; content: { type: 'text'; text: string }[]; isError?: boolean }

type PendingCall = {
  name: string
  args: Record<string, unknown>
  /** The Query statements the call may come from (several when they use the same tool, UDR-0278 D2). */
  statements: string[]
  settle: (result: ToolResult) => void
}

/**
 * How a Query is named in the visual state (PRP-0299): its statement and tool; the tool and its arguments when several
 * statements use the tool (v0.252.1); the tool alone when the program does not name it.
 */
function queryLabel(call: { name: string; args: Record<string, unknown>; statements: string[] }): string {
  if (call.statements.length === 1) return `${call.statements[0]} (${call.name})`
  return call.statements.length ? `${call.name} ${JSON.stringify(call.args)}` : call.name
}

function asToolResult(data: unknown): ToolResult {
  return data === null || data === undefined ? { content: [] } : { structuredContent: data, content: [] }
}

/** True when the program names a root statement, i.e. the Renderer has something to draw. */
function hasRoot(source: string): boolean {
  return /^\s*root\s*=/m.test(source)
}

export default function OpenUIBlock({ source, language }: { source: string; language: string }) {
  const [view, setView] = useState<'visual' | 'code'>('visual')
  // A root that names an unknown component parses to nothing: show the code instead of an empty box.
  const [empty, setEmpty] = useState(false)
  const code = <CodeBlock language={language} value={source} />
  const renderable = useMemo(() => hasRoot(source), [source])

  // Stage 2 (PRP-0292, UDR-0272 D2 / D3): a continue_conversation action becomes ONE user turn through the chat's
  // host, and only while this is the latest idle answer; open_url opens http(s) only; every other step is ignored.
  const host = useContext(OpenUIHostContext)
  const interactive = useOpenUIInteractive()
  // PRP-0295 (UDR-0275 D1): while the answer streams, the program is partial -- the library defers its errors.
  const streaming = useContext(OpenUIStreamingContext)
  const staged = useRef<{ formName: string | undefined; entries: FormEntry[] } | null>(null)

  // Stage 3: Queries run through the chat's host, only while interactive (UDR-0274 D5).
  const fetched = useRef(new Map<string, { at: number; data: unknown }>())
  const [queryFailed, setQueryFailed] = useState(false)
  // PRP-0298 (UDR-0278 D1): which Query reads which, from the parsed program.
  const graph = useRef<QueryGraph>(EMPTY_GRAPH)
  // PRP-0297 (UDR-0277 D3): failed calls waiting for Retry, by tool and arguments.
  const held = useRef(new Map<string, PendingCall>())
  // PRP-0298 (UDR-0278 D1): calls waiting for an upstream Query (in flight or failed), by tool and arguments.
  const deferred = useRef(new Map<string, PendingCall>())
  const inflight = useRef(new Map<string, number>())
  const [heldCount, setHeldCount] = useState(0)
  const [retrying, setRetrying] = useState(false)
  // PRP-0299 (UDR-0279 D1): what the visual shows now, for the chat's next question.
  const declared = useRef<Record<string, unknown>>({})
  const chosen = useRef<Record<string, unknown>>({})
  const live = useRef(new Map<string, unknown>())
  const [stateTick, setStateTick] = useState(0)
  const query = host?.query
  const engine = useMemo(() => {
    if (!interactive || !query) return null

    const record = (call: Omit<PendingCall, 'settle'>, data: unknown) => {
      const label = queryLabel(call)
      live.current.delete(label)
      live.current.set(label, data)
      // v0.252.1: results of a tool that several statements use are named by their arguments; keep only the latest one
      // per statement, so a changed city replaces the last one instead of piling up.
      if (call.statements.length > 1) {
        const prefix = `${call.name} {`
        const same = [...live.current.keys()].filter((k) => k.startsWith(prefix))
        for (const old of same.slice(0, Math.max(0, same.length - call.statements.length))) live.current.delete(old)
      }
      setStateTick((n) => n + 1)
    }

    // PRP-0298 (UDR-0278 D1): while a Query this one reads is in flight or failed, the library hands this one the
    // upstream's PREVIOUS result (for example the last city's coordinates). Such a call waits instead of fetching
    // data for the wrong input. A call that may come from several statements (the same tool, UDR-0278 D2) waits for
    // the upstreams of all of them.
    const waitsForUpstream = (statements: string[]) => {
      if (!statements.length) return false
      const upstream = upstreamOf(graph.current, statements)
      if (upstream.size === 0) return false
      for (const id of inflight.current.keys()) if (upstream.has(id)) return true
      for (const call of held.current.values()) if (call.statements.some((id) => upstream.has(id))) return true
      return false
    }

    // Once an upstream settled, the library sends the downstream call again with the new values (that call replaces
    // the waiting one). A waiting call whose values did not change is sent here, after the library had its turn.
    let releasing = false
    const release = () => {
      if (releasing) return
      releasing = true
      setTimeout(() => {
        releasing = false
        for (const [key, call] of [...deferred.current]) {
          if (waitsForUpstream(call.statements)) continue
          deferred.current.delete(key)
          void answer(key, call).then(call.settle)
        }
      }, 0)
    }

    const fetchNow = async (key: string, call: Omit<PendingCall, 'settle'>): Promise<ToolResult> => {
      const { statements } = call
      for (const id of statements) inflight.current.set(id, (inflight.current.get(id) ?? 0) + 1)
      try {
        const data = await query(call.name, call.args)
        fetched.current.set(key, { at: Date.now(), data })
        setQueryFailed(false)
        record(call, data)
        release()
        return asToolResult(data)
      } catch {
        // PRP-0297 (UDR-0277 D3): a tool failure is expected (a slow upstream service). Returning an error would make
        // the library log it to the console; the call is held instead and settles when Retry succeeds. Until then
        // the library keeps the previous data or the defaults, and the visual is dimmed under the error line.
        return new Promise<ToolResult>((settle) => {
          held.current.set(key, { ...call, settle })
          setHeldCount(held.current.size)
        })
      } finally {
        for (const id of statements) {
          const left = (inflight.current.get(id) ?? 1) - 1
          if (left > 0) inflight.current.set(id, left)
          else inflight.current.delete(id)
        }
      }
    }

    // The same tool and arguments are fetched at most once a minute.
    const answer = (key: string, call: Omit<PendingCall, 'settle'>): Promise<ToolResult> => {
      const last = fetched.current.get(key)
      if (last && Date.now() - last.at < QUERY_FLOOR_MS) {
        record(call, last.data)
        return Promise.resolve(asToolResult(last.data))
      }
      return fetchNow(key, call)
    }

    const callTool = async ({ name, arguments: given }: { name: string; arguments?: Record<string, unknown> }) => {
      const args = given ?? {}
      // PRP-0295 (UDR-0275 D3): an empty argument means an upstream Query failed or has no such field; asking the
      // server would only fail. The call is left pending (never settled), so the library keeps showing the previous
      // data or the defaults and logs nothing; when the arguments change, the next call replaces it. The visual
      // shows the error line.
      if (Object.values(args).some((v) => v === null || v === undefined)) {
        setQueryFailed(true)
        return new Promise<ToolResult>(() => {})
      }
      const key = `${name}\u0000${JSON.stringify(args)}`
      const statements = statementsOf(graph.current, name, args, { ...declared.current, ...chosen.current })
      // A new call of a statement replaces its waiting one (the library no longer wants that result). Only when both
      // are tied to that one statement: a waiting call of another statement of the same tool must still be sent.
      if (statements.length === 1) {
        const [only] = statements
        for (const [k, call] of [...deferred.current]) {
          if (call.statements.length === 1 && call.statements[0] === only) deferred.current.delete(k)
        }
      }
      if (waitsForUpstream(statements)) {
        return new Promise<ToolResult>((settle) => {
          deferred.current.set(key, { name, args, statements, settle })
        })
      }
      return answer(key, { name, args, statements })
    }

    const retry = async () => {
      setRetrying(true)
      for (const [key, call] of [...held.current]) {
        try {
          const data = await query(call.name, call.args)
          fetched.current.set(key, { at: Date.now(), data })
          held.current.delete(key)
          record(call, data)
          call.settle(asToolResult(data))
        } catch {
          // Still failing: stays held for the next Retry.
        }
      }
      setHeldCount(held.current.size)
      setRetrying(false)
      release()
    }

    return { toolProvider: { callTool }, retry }
  }, [interactive, query])
  const toolProvider = engine?.toolProvider ?? null
  const failed = interactive && (queryFailed || heldCount > 0)

  // PRP-0299 (UDR-0279 D1): keep the visual's state for the chat's next question while this is the latest idle answer.
  const blockKey = useId()
  const threadId = host?.threadId ?? null
  const messageId = useContext(OpenUIMessageContext)
  // biome-ignore lint/correctness/useExhaustiveDependencies: stateTick and heldCount mark changes of the refs read here.
  useEffect(() => {
    if (!interactive || !threadId || !messageId) {
      dropVisualState(blockKey)
      return
    }
    const variables = { ...declared.current, ...chosen.current }
    const changed = Object.entries(chosen.current).some(
      ([name, value]) => JSON.stringify(value) !== JSON.stringify(declared.current[name]),
    )
    const failedLabels = [...new Set([...held.current.values()].map(queryLabel))]
    const text = formatVisualState({ variables, live: [...live.current], failed: failedLabels, changed })
    setVisualState(blockKey, threadId, messageId, text)
  }, [interactive, threadId, messageId, blockKey, stateTick, heldCount])
  useEffect(() => () => dropVisualState(blockKey), [blockKey])
  const actions = useMemo<BlockActions>(
    () => ({
      stage: (formName, entries) => {
        staged.current = { formName, entries }
      },
    }),
    [],
  )
  const onAction = (event: {
    type: string
    params?: Record<string, unknown>
    humanFriendlyMessage?: string
    formName?: string
  }) => {
    if (event.type === 'open_url') {
      if (interactive) openSafeUrl(event.params?.url)
      return
    }
    if (event.type !== 'continue_conversation') return
    const form = staged.current
    staged.current = null
    if (!interactive || !host) return
    const entries = form && form.formName === event.formName ? form.entries : []
    const text = composeActionMessage(event.humanFriendlyMessage ?? '', entries, event.params?.context)
    if (text) host.send(text)
  }

  if (!renderable) return code

  return (
    <div className="my-4" data-testid="openui-block">
      <div className={view === 'visual' && !empty ? '' : 'hidden'}>
        <RenderBoundary resetKey={source} fallback={code}>
          <BlockActionContext.Provider value={actions}>
            <div
              className={`openui-visual flex flex-col gap-3${failed ? ' opacity-60' : ''}`}
              data-testid="openui-visual"
              data-stale={failed ? 'true' : undefined}>
              <Renderer
                response={source}
                library={openuiLibrary}
                isStreaming={streaming}
                onAction={onAction}
                toolProvider={toolProvider}
                onParseResult={(result) => {
                  setEmpty(!result?.root)
                  graph.current = queryGraph(result?.queryStatements)
                  declared.current = result?.stateDeclarations ?? {}
                }}
                onStateUpdate={(state) => {
                  // PRP-0299 (UDR-0279 D1): the $variables the user set (form fields are not part of it).
                  const next: Record<string, unknown> = {}
                  for (const [name, value] of Object.entries(state)) if (name.startsWith('$')) next[name] = value
                  chosen.current = next
                  setStateTick((n) => n + 1)
                }}
              />
            </div>
          </BlockActionContext.Provider>
        </RenderBoundary>
      </div>
      {view === 'visual' && !empty && failed ? (
        <div className="mt-1 flex items-center gap-2 text-muted-foreground text-xs">
          <span data-testid="openui-query-error">Live data could not be loaded</span>
          {heldCount > 0 ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs"
              disabled={retrying}
              onClick={() => void engine?.retry()}
              data-testid="openui-query-retry">
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
      {view === 'visual' && empty ? code : null}
      <div className={view === 'code' ? '' : 'hidden'}>{code}</div>
      <div className="mt-1 flex items-center justify-end gap-1">
        <Button
          variant="ghost"
          size="icon"
          className={`h-6 w-6 ${view === 'visual' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
          onClick={() => setView('visual')}
          aria-label="Show visual">
          <LayoutDashboard className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className={`h-6 w-6 ${view === 'code' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
          onClick={() => setView('code')}
          aria-label="Show code">
          <Code className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  )
}
