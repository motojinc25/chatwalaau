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
import './devtools-guard'

import { Renderer } from '@openuidev/react-lang'
import { Code, LayoutDashboard } from 'lucide-react'
import { Component, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react'
import { CodeBlock } from '@/components/CodeBlock'
import { Button } from '@/components/ui/button'
import {
  BlockActionContext,
  type BlockActions,
  composeActionMessage,
  type FormEntry,
  OpenUIHostContext,
  OpenUIStreamingContext,
  openSafeUrl,
  useOpenUIInteractive,
} from './interaction'
import { openuiLibrary } from './library'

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
  // PRP-0297 (UDR-0277 D3): failed calls waiting for Retry, by tool and arguments.
  const held = useRef(
    new Map<string, { name: string; args: Record<string, unknown>; settle: (r: ToolResult) => void }>(),
  )
  const [heldCount, setHeldCount] = useState(0)
  const [retrying, setRetrying] = useState(false)
  const query = host?.query
  const toolProvider = useMemo(() => {
    if (!interactive || !query) return null
    return {
      callTool: async ({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) => {
        // PRP-0295 (UDR-0275 D3): an empty argument means an upstream Query failed or has no such field; asking the
        // server would only fail. The call is left pending (never settled), so the library keeps showing the previous
        // data or the defaults and logs nothing; when the arguments change, the next call replaces it. The visual
        // shows the error line.
        const empty = Object.values(args ?? {}).some((v) => v === null || v === undefined)
        if (empty) {
          setQueryFailed(true)
          return new Promise<ToolResult>(() => {})
        }
        const key = `${name}\u0000${JSON.stringify(args ?? {})}`
        const last = fetched.current.get(key)
        if (last && Date.now() - last.at < QUERY_FLOOR_MS) return asToolResult(last.data)
        try {
          const data = await query(name, args ?? {})
          fetched.current.set(key, { at: Date.now(), data })
          setQueryFailed(false)
          return asToolResult(data)
        } catch {
          // PRP-0297 (UDR-0277 D3): a tool failure is expected (a slow upstream service). Returning an error would make
          // the library log it to the console; the call is held instead and settles when Retry succeeds. Until then
          // the library keeps the previous data or the defaults, and the visual is dimmed under the error line.
          return new Promise<ToolResult>((settle) => {
            held.current.set(key, { name, args: args ?? {}, settle })
            setHeldCount(held.current.size)
          })
        }
      },
    }
  }, [interactive, query])
  const retry = useCallback(async () => {
    if (!query || retrying) return
    setRetrying(true)
    for (const [key, call] of [...held.current]) {
      try {
        const data = await query(call.name, call.args)
        fetched.current.set(key, { at: Date.now(), data })
        held.current.delete(key)
        call.settle(asToolResult(data))
      } catch {
        // Still failing: stays held for the next Retry.
      }
    }
    setHeldCount(held.current.size)
    setRetrying(false)
  }, [query, retrying])
  const failed = interactive && (queryFailed || heldCount > 0)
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
                onParseResult={(result) => setEmpty(!result?.root)}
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
              onClick={() => void retry()}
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
