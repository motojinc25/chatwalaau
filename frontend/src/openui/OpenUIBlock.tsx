// Renders one fenced `openui-lang` block of an assistant answer (CTR-0302, CTR-0012, PRP-0291, UDR-0271 D6).
//
// Loaded lazily by MarkdownRenderer. The program is parsed with the ChatWalaʻau library: invalid statements are
// dropped and the rest renders, so a block grows statement by statement while the answer streams. With no root
// (yet), or when a renderer throws, the block shows as a normal code block. No toolProvider: no Query / Mutation
// (UDR-0272 D6); button actions become user turns through the chat's host (PRP-0292, UDR-0272 D2 / D3).
import './devtools-guard'

import { Renderer } from '@openuidev/react-lang'
import { Code, LayoutDashboard } from 'lucide-react'
import { Component, type ReactNode, useContext, useMemo, useRef, useState } from 'react'
import { CodeBlock } from '@/components/CodeBlock'
import { Button } from '@/components/ui/button'
import {
  BlockActionContext,
  type BlockActions,
  composeActionMessage,
  type FormEntry,
  OpenUIHostContext,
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
  const staged = useRef<{ formName: string | undefined; entries: FormEntry[] } | null>(null)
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
            <div className="openui-visual flex flex-col gap-3" data-testid="openui-visual">
              <Renderer
                response={source}
                library={openuiLibrary}
                isStreaming={false}
                onAction={onAction}
                onParseResult={(result) => setEmpty(!result?.root)}
              />
            </div>
          </BlockActionContext.Provider>
        </RenderBoundary>
      </div>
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
