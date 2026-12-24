import 'katex/dist/katex.min.css'

import { Check, Copy } from 'lucide-react'
import { lazy, memo, Suspense, useCallback, useMemo, useRef, useState } from 'react'
import type { Components, Options as MarkdownOptions } from 'react-markdown'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { CodeBlock } from '@/components/CodeBlock'
import { MermaidBlock } from '@/components/MermaidBlock'
import { FoldableHeading, FoldSection } from '@/components/markdown/HeadingFold'
import rehypeHeadingSections from '@/components/markdown/rehypeHeadingSections'
import { remarkCjkStrongEmphasisRescue } from '@/components/markdown/remarkCjkStrongEmphasisRescue'
import { Button } from '@/components/ui/button'
import { WorkspaceFileLink, WorkspaceImage } from '@/components/WorkspaceFileLink'
import { isWorkspaceRefUrl, makeWorkspaceUrlTransform, normalizeWorkspaceLinkTarget } from '@/lib/workspace-ref'

// CTR-0302 (PRP-0291, UDR-0271 D6): an `openui-lang` / `openui` fence renders as a visual. Lazy, so the OpenUI
// renderer and the component library stay out of the main bundle; the code view shows while it loads.
const OpenUIBlock = lazy(() => import('@/openui/OpenUIBlock'))
const OPENUI_LANGUAGES = new Set(['openui-lang', 'openui'])

interface MarkdownRendererProps {
  content: string
  /**
   * CTR-0012 v1.12 (PRP-0197, UDR-0179 D3): fold H1 to H3 sections. Opt-in;
   * only the non-structured assistant message body passes it. Off, the
   * pipeline and the DOM are exactly as before.
   */
  foldHeadings?: boolean
}

/**
 * remark-math v6 creates math/inlineMath mdast nodes but does NOT register
 * toHast handlers with remark-rehype. Without these, mdast-util-to-hast
 * drops math nodes and rehype-katex never sees them.
 *
 * We provide the handlers via remarkRehypeOptions to convert:
 *   inlineMath -> <code class="language-math math-inline">
 *   math       -> <pre><code class="language-math math-display">
 * which is the format rehype-katex expects.
 */
const remarkRehypeOptions = {
  handlers: {
    // biome-ignore lint/suspicious/noExplicitAny: mdast node types are loosely typed
    inlineMath(_state: any, node: { value: string }) {
      return {
        type: 'element' as const,
        tagName: 'code',
        properties: { className: ['language-math', 'math-inline'] },
        children: [{ type: 'text' as const, value: node.value }],
      }
    },
    // biome-ignore lint/suspicious/noExplicitAny: mdast node types are loosely typed
    math(_state: any, node: { value: string }) {
      return {
        type: 'element' as const,
        tagName: 'pre',
        properties: {},
        children: [
          {
            type: 'element' as const,
            tagName: 'code',
            properties: { className: ['language-math', 'math-display'] },
            children: [{ type: 'text' as const, value: node.value }],
          },
        ],
      }
    },
  },
}

function TableBlock({ children, ...props }: React.HTMLAttributes<HTMLTableElement>) {
  const tableRef = useRef<HTMLTableElement>(null)
  const [copied, setCopied] = useState(false)

  const handleCopy = useCallback(async () => {
    const table = tableRef.current
    if (!table) return

    const rows = table.querySelectorAll('tr')
    const lines: string[] = []
    for (const row of rows) {
      const cells = row.querySelectorAll('th, td')
      const values = Array.from(cells).map((c) => (c.textContent ?? '').trim())
      lines.push(`| ${values.join(' | ')} |`)
      // Add separator after header row
      if (row.parentElement?.tagName === 'THEAD') {
        lines.push(`| ${values.map(() => '---').join(' | ')} |`)
      }
    }
    await navigator.clipboard.writeText(lines.join('\n'))
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }, [])

  return (
    <div className="group/table relative my-2 overflow-auto">
      <Button
        variant="ghost"
        size="icon"
        className="absolute right-1 top-1 z-10 h-7 w-7 opacity-0 transition-opacity group-hover/table:opacity-100"
        onClick={handleCopy}
        aria-label="Copy table as Markdown">
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </Button>
      <table ref={tableRef} className="w-full border-collapse border border-border text-sm" {...props}>
        {children}
      </table>
    </div>
  )
}

const components: Components = {
  code({ className, children, node: _, ...props }) {
    // `[\w-]` so a hyphenated tag such as `openui-lang` is read whole (CTR-0302).
    const match = /language-([\w-]+)/.exec(className || '')
    const value = String(children).replace(/\n$/, '')

    if (!match) {
      return (
        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.8125rem]" {...props}>
          {children}
        </code>
      )
    }

    const language = match[1]

    if (language === 'mermaid') {
      return <MermaidBlock chart={value} />
    }

    if (OPENUI_LANGUAGES.has(language)) {
      return (
        <Suspense fallback={<CodeBlock language={language} value={value} />}>
          <OpenUIBlock source={value} language={language} />
        </Suspense>
      )
    }

    return <CodeBlock language={language} value={value} />
  },

  pre({ children }) {
    return <>{children}</>
  },

  // CTR-0012 v1.11 (PRP-0166 / PRP-0168, UDR-0150 D4/D9): a workspace file
  // reference is dispatched to WorkspaceFileLink and NEVER written into an href.
  // Since v1.11 a plain RELATIVE target (`output/pdf/x.pdf`) counts too -- a model
  // that ignores the `workspace:` guidance would otherwise produce a dead link.
  // A `workspace:` / `sandbox:` target whose path is rejected (`..`, drive letter)
  // renders as its plain label.
  a({ href, children, node: _, ...props }) {
    const path = normalizeWorkspaceLinkTarget(href)
    if (path) return <WorkspaceFileLink path={path}>{children}</WorkspaceFileLink>
    if (isWorkspaceRefUrl(href)) return <span>{children}</span>
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-600 no-underline hover:underline text-[0.8125rem]"
        {...props}>
        {children}
      </a>
    )
  },

  // CTR-0012 v1.11 (PRP-0166 / PRP-0168): a workspace image is fetched through
  // CTR-0136 /raw and shown via an object URL; the reference never reaches `src`.
  // A generated image (`/api/uploads/...`) is ROOTED, so it is never captured here.
  img({ src, alt, node: _, ...props }) {
    const path = typeof src === 'string' ? normalizeWorkspaceLinkTarget(src) : null
    if (path) return <WorkspaceImage path={path} alt={alt} />
    if (typeof src === 'string' && isWorkspaceRefUrl(src)) return <span>{alt}</span>
    return <img src={src} alt={alt} {...props} />
  },

  table({ children, node: _, ...props }) {
    return <TableBlock {...props}>{children}</TableBlock>
  },

  thead({ children, node: _, ...props }) {
    return (
      <thead className="bg-muted" {...props}>
        {children}
      </thead>
    )
  },

  th({ children, node: _, ...props }) {
    return (
      <th className="border border-border px-3 py-2 text-left font-semibold" {...props}>
        {children}
      </th>
    )
  },

  td({ children, node: _, ...props }) {
    return (
      <td className="border border-border px-3 py-2" {...props}>
        {children}
      </td>
    )
  },

  // CTR-0012 v1.6 (PRP-0055): compact density. Tightened block-level
  // margins so a single viewport shows more content. HR is the most
  // visible win because Markdown `---` previously rendered as a 2rem
  // chasm under Tailwind prose defaults.
  p({ children, node: _, ...props }) {
    return (
      <p className="mb-2 last:mb-0" {...props}>
        {children}
      </p>
    )
  },

  // CTR-0012 v1.12 (PRP-0197, UDR-0179 D4): an H1 to H3 that opens a fold
  // section renders its chevron toggle; any other heading renders exactly as
  // before (FoldableHeading re-adds `first:mt-0` for it).
  h1({ children, node: _, ...props }) {
    return (
      <FoldableHeading as="h1" className="mt-4 mb-2 text-2xl font-bold" {...props}>
        {children}
      </FoldableHeading>
    )
  },

  h2({ children, node: _, ...props }) {
    return (
      <FoldableHeading as="h2" className="mt-4 mb-2 text-xl font-bold" {...props}>
        {children}
      </FoldableHeading>
    )
  },

  h3({ children, node: _, ...props }) {
    return (
      <FoldableHeading as="h3" className="mt-3 mb-1.5 text-lg font-semibold" {...props}>
        {children}
      </FoldableHeading>
    )
  },

  // CTR-0012 v1.12 (PRP-0197, UDR-0179 D2): only rehypeHeadingSections emits
  // `section`, and only when `foldHeadings` is on.
  section({ children, node: _, ...props }) {
    return <FoldSection {...props}>{children}</FoldSection>
  },

  ul({ children, node: _, ...props }) {
    return (
      <ul className="mb-2 ml-6 list-disc last:mb-0" {...props}>
        {children}
      </ul>
    )
  },

  ol({ children, node: _, ...props }) {
    return (
      <ol className="mb-2 ml-6 list-decimal last:mb-0" {...props}>
        {children}
      </ol>
    )
  },

  li({ children, node: _, ...props }) {
    return (
      <li className="mb-0.5" {...props}>
        {children}
      </li>
    )
  },

  blockquote({ children, node: _, ...props }) {
    return (
      <blockquote className="my-2 border-l-4 border-border pl-4 italic text-muted-foreground" {...props}>
        {children}
      </blockquote>
    )
  },

  hr({ node: _, ...props }) {
    return <hr className="my-3 border-border" {...props} />
  },
}

/**
 * Convert LaTeX-style delimiters (\[...\] and \(...\)) to standard
 * math delimiters ($$...$$ and $...$) that remark-math recognizes.
 * Some AI models output formulas using LaTeX delimiters.
 *
 * PRP-0156 (UDR-0134 D1/D2): the replacements MUST stay in replacer-function
 * form. A replacement STRING is a pattern in which `$` is an escape character,
 * so the literal `'$$'` emits ONE dollar sign -- which is how `\[...\]` shipped
 * as INLINE math from v0.6.0 (PRP-0006) until v0.143.2. A replacer function's
 * return value is inserted verbatim, so the delimiter written here is the
 * delimiter emitted. Do NOT "simplify" these back to string literals.
 *
 * Display math must reach remark-math as a FLOW construct: `$$` is consumed
 * during block-level parsing and therefore protects its own content, whereas
 * `$` is resolved only after block parsing has run -- so a formula containing
 * a line pair such as `X\n=` is claimed by CommonMark as a setext heading and
 * the delimiters can never pair.
 */
function preprocessMath(text: string): string {
  let processed = text.replace(/\\\[/g, () => '$$').replace(/\\\]/g, () => '$$')
  processed = processed.replace(/\\\(/g, () => '$').replace(/\\\)/g, () => '$')
  return processed
}

/**
 * CTR-0012 v1.10 (PRP-0166, UDR-0150 D4): react-markdown's default URL transform
 * blanks every scheme outside its safe set -- which is what neutralizes a
 * `javascript:` link in model output, so it stays in force for every other URL.
 * Only `workspace:` and `sandbox:` (CTR-0207) are preserved, and only so the `a` /
 * `img` components above can dispatch them to a fetch; they never reach the DOM.
 */
export const urlTransform = makeWorkspaceUrlTransform(defaultUrlTransform)

// `unified` is not a direct dependency, so the plugin-list type comes from react-markdown.
type PluggableList = NonNullable<MarkdownOptions['rehypePlugins']>

const remarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkCjkStrongEmphasisRescue]
const katexPlugin: PluggableList[number] = [rehypeKatex, { throwOnError: false, trust: true, strict: false }]
const rehypePlugins: PluggableList = [katexPlugin]
// PRP-0197 (UDR-0179 D2): the section step runs LAST, and only when folding is on.
const rehypePluginsWithFold: PluggableList = [katexPlugin, rehypeHeadingSections]

function MarkdownRendererImpl({ content, foldHeadings = false }: MarkdownRendererProps) {
  // CTR-0012 v1.6 (PRP-0055): compact body text size and leading for
  // higher information density on a single viewport.
  // PRP-0074 (UDR-0050, Tier 1): memoize the delimiter preprocessing so it is
  // not recomputed on a re-render that leaves `content` unchanged.
  const processed = useMemo(() => preprocessMath(content), [content])
  return (
    <div className="text-[15px] leading-[1.55] [&>*:last-child]:mb-0">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={foldHeadings ? rehypePluginsWithFold : rehypePlugins}
        remarkRehypeOptions={remarkRehypeOptions}
        urlTransform={urlTransform}
        components={components}>
        {processed}
      </ReactMarkdown>
    </div>
  )
}

// PRP-0074 (UDR-0050, Tier 1): memoize on `content` so a static message never
// re-runs the remark/rehype + KaTeX pipeline when an unrelated message streams.
// PRP-0197 (UDR-0179 D7): fold state is NOT a prop -- it reaches the sections
// through HeadingFoldContext, so a fold toggle never re-runs the pipeline.
export const MarkdownRenderer = memo(MarkdownRendererImpl)
