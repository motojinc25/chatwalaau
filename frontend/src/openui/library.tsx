// The ChatWalaʻau OpenUI component library: the React renderers for the specs in spec.ts (CTR-0302, PRP-0291,
// UDR-0271 D3). v2 adds Button, Form and fields (controls.tsx, PRP-0292). No bindings or tool calls (UDR-0272 D6).
//
// Everything is drawn with the app's Tailwind tokens (light and dark) and recharts, which the app already ships.
import './devtools-guard'

import { type ComponentRenderer, createLibrary, defineComponent } from '@openuidev/react-lang'
import { ArrowDownRight, ArrowRight, ArrowUpRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import {
  Bar,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  Pie,
  BarChart as RBarChart,
  ResponsiveContainer,
  LineChart as RLineChart,
  PieChart as RPieChart,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import type { z } from 'zod'
import { cn } from '@/lib/utils'
import {
  ButtonView,
  CheckboxGroupView,
  CheckboxView,
  DateFieldView,
  FormView,
  NumberFieldView,
  RadioGroupView,
  SelectView,
  TextFieldView,
} from './controls'
import {
  type BadgeProps,
  type BarChartProps,
  type CalloutProps,
  type CardProps,
  type GridProps,
  type HeadingProps,
  type KeyValueProps,
  type LineChartProps,
  type ListProps,
  type MetricProps,
  OPENUI_COMPONENTS,
  OPENUI_LIBRARY_ID,
  OPENUI_ROOT,
  type PieChartProps,
  type ProgressProps,
  type StackProps,
  type TableProps,
  type TabProps,
  type TabsProps,
  type TextProps,
  type TimelineProps,
} from './spec'

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

const CHART_COLORS = [1, 2, 3, 4, 5].map((n) => `hsl(var(--chart-${n}))`)

const TONE_SOFT: Record<Tone, string> = {
  neutral: 'border-border bg-muted/50 text-foreground',
  info: 'border-blue-500/40 bg-blue-500/10 text-blue-900 dark:text-blue-100',
  success: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-900 dark:text-emerald-100',
  warning: 'border-amber-500/50 bg-amber-500/10 text-amber-900 dark:text-amber-100',
  danger: 'border-red-500/40 bg-red-500/10 text-red-900 dark:text-red-100',
}

const TONE_DOT: Record<Tone, string> = {
  neutral: 'bg-muted-foreground',
  info: 'bg-blue-500',
  success: 'bg-emerald-500',
  warning: 'bg-amber-500',
  danger: 'bg-red-500',
}

function tone(value: unknown): Tone {
  return typeof value === 'string' && value in TONE_SOFT ? (value as Tone) : 'neutral'
}

function arr<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

/**
 * The ONE way a model value becomes text (PRP-0295, UDR-0275 D2): a string as written, a number localized, a boolean
 * as text, null as nothing, an array joined with ", ", an object as compact JSON (cut at 200 characters). A cut
 * statement while an answer streams, or a Query result of another shape, must never throw in a renderer.
 */
export function toText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value.toLocaleString() : String(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(toText).join(', ')
  let json: string
  try {
    json = JSON.stringify(value) ?? ''
  } catch {
    json = String(value)
  }
  return json.length > 200 ? `${json.slice(0, 197)}...` : json
}

/** True for a component the Renderer can draw (an element node), not a plain data object. */
function isElement(value: unknown): boolean {
  return value !== null && typeof value === 'object' && typeof (value as { typeName?: unknown }).typeName === 'string'
}

/** Inline Markdown only (bold, italic, code, links, strike); links open in a new tab like MarkdownRenderer. */
function InlineMarkdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      allowedElements={['p', 'strong', 'em', 'code', 'a', 'del', 'br']}
      unwrapDisallowed
      components={{
        p: ({ children }) => <>{children}</>,
        code: ({ children }) => (
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.8125rem]">{children}</code>
        ),
        a: ({ href, children }) => (
          <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
            {children}
          </a>
        ),
      }}>
      {text}
    </ReactMarkdown>
  )
}

/** Recharts rows from labels + series: [{ label, <series name>: value, ... }]. */
function chartRows(labels: string[], series: { name: string; values: number[] }[]) {
  return labels.map((label, i) => {
    const row: Record<string, string | number> = { label }
    for (const s of series) row[s.name] = arr<number>(s.values)[i] ?? 0
    return row
  })
}

function ChartFrame({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <figure className="rounded-lg border border-border bg-card p-3">
      {title ? <figcaption className="mb-2 font-medium text-sm">{toText(title)}</figcaption> : null}
      <div className="h-64 w-full text-xs">{children}</div>
    </figure>
  )
}

const tooltipStyle = {
  contentStyle: {
    background: 'hsl(var(--popover))',
    border: '1px solid hsl(var(--border))',
    borderRadius: 6,
    color: 'hsl(var(--popover-foreground))',
  },
}

type R<T extends z.ZodType> = ComponentRenderer<z.infer<T>>

const StackView: R<typeof StackProps> = ({ props, renderNode }) => (
  <div className={cn('flex gap-3', props.direction === 'row' ? 'flex-row flex-wrap items-start' : 'flex-col')}>
    {renderNode(props.children)}
  </div>
)

const GridView: R<typeof GridProps> = ({ props, renderNode }) => {
  const cols = Math.min(4, Math.max(1, Math.round(Number(props.columns) || 2)))
  const colClass = { 1: 'sm:grid-cols-1', 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-3', 4: 'sm:grid-cols-4' }[cols]
  return <div className={cn('grid grid-cols-1 gap-3', colClass)}>{renderNode(props.children)}</div>
}

const CardView: R<typeof CardProps> = ({ props, renderNode }) => (
  <section className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3">
    <div>
      <h4 className="font-semibold text-sm">{toText(props.title)}</h4>
      {props.description ? <p className="text-muted-foreground text-xs">{toText(props.description)}</p> : null}
    </div>
    <div className="flex flex-col gap-2">{renderNode(props.children)}</div>
  </section>
)

const TabView: R<typeof TabProps> = ({ props, renderNode }) => (
  <div className="flex flex-col gap-3">{renderNode(props.children)}</div>
)

const TabsView: R<typeof TabsProps> = ({ props, renderNode }) => {
  const tabs = arr<{ props?: { label?: string } }>(props.tabs)
  const [active, setActive] = useState(0)
  const current = Math.min(active, Math.max(0, tabs.length - 1))
  return (
    <div className="flex flex-col gap-3">
      <div role="tablist" className="flex flex-wrap gap-1 border-border border-b">
        {tabs.map((tab, i) => (
          <button
            // biome-ignore lint/suspicious/noArrayIndexKey: tabs have no id; their order is their identity
            key={i}
            type="button"
            role="tab"
            aria-selected={i === current}
            onClick={() => setActive(i)}
            className={cn(
              '-mb-px border-b-2 px-3 py-1.5 text-sm',
              i === current
                ? 'border-primary font-medium text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}>
            {toText(tab?.props?.label) || `Tab ${i + 1}`}
          </button>
        ))}
      </div>
      {tabs[current] ? <div role="tabpanel">{renderNode(tabs[current])}</div> : null}
    </div>
  )
}

const HeadingView: R<typeof HeadingProps> = ({ props }) => {
  const level = props.level ?? '2'
  const cls =
    level === '1' ? 'text-lg font-semibold' : level === '3' ? 'text-sm font-semibold' : 'text-base font-semibold'
  return <div className={cls}>{toText(props.text)}</div>
}

const TextView: R<typeof TextProps> = ({ props }) => (
  <p className="text-sm leading-relaxed">
    <InlineMarkdown text={toText(props.text)} />
  </p>
)

const MetricView: R<typeof MetricProps> = ({ props }) => {
  const Arrow = props.trend === 'up' ? ArrowUpRight : props.trend === 'down' ? ArrowDownRight : ArrowRight
  const trendColor =
    props.trend === 'up' ? 'text-emerald-600' : props.trend === 'down' ? 'text-red-600' : 'text-muted-foreground'
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-card p-3">
      <span className="truncate text-muted-foreground text-xs">{toText(props.label)}</span>
      <span className="font-semibold text-2xl tabular-nums">
        {toText(props.value)}
        {props.unit ? (
          <span className="ml-1 font-normal text-muted-foreground text-sm">{toText(props.unit)}</span>
        ) : null}
      </span>
      {props.delta || props.trend ? (
        <span className={cn('flex items-center gap-1 text-xs', trendColor)}>
          {props.trend ? <Arrow className="h-3.5 w-3.5" /> : null}
          {toText(props.delta)}
        </span>
      ) : null}
    </div>
  )
}

const BadgeView: R<typeof BadgeProps> = ({ props }) => (
  <span
    className={cn(
      'inline-flex items-center rounded-full border px-2 py-0.5 font-medium text-xs',
      TONE_SOFT[tone(props.tone)],
    )}>
    {toText(props.text)}
  </span>
)

const ProgressView: R<typeof ProgressProps> = ({ props }) => {
  const max = Number(props.max) > 0 ? Number(props.max) : 100
  const pct = Math.min(100, Math.max(0, (Number(props.value) / max) * 100))
  return (
    <div className="flex min-w-[8rem] flex-col gap-1">
      <div className="flex justify-between gap-2 text-xs">
        <span className="truncate">{toText(props.label)}</span>
        <span className="text-muted-foreground tabular-nums">{Math.round(pct)}%</span>
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}>
        <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

const TableView: R<typeof TableProps> = ({ props, renderNode }) => {
  const columns = arr<string>(props.columns)
  const rows = arr<unknown[]>(props.rows)
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full border-collapse text-sm">
        {props.caption ? (
          <caption className="caption-bottom px-2 py-1.5 text-left text-muted-foreground text-xs">
            {toText(props.caption)}
          </caption>
        ) : null}
        <thead className="bg-muted">
          <tr>
            {columns.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: columns may repeat a label
              <th key={i} className="border-border border-b px-3 py-2 text-left font-semibold">
                {toText(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no id
            <tr key={r} className="even:bg-muted/30">
              {arr<unknown>(row).map((cell, c) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: cells have no id
                <td key={c} className="border-border border-b px-3 py-2 align-top">
                  {isElement(cell) ? renderNode(cell) : toText(cell)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const BarChartView: R<typeof BarChartProps> = ({ props }) => {
  const series = arr<{ name: string; values: number[] }>(props.series)
  const data = chartRows(arr<string>(props.labels), series)
  const horizontal = props.horizontal === true
  return (
    <ChartFrame title={props.title}>
      <ResponsiveContainer width="100%" height="100%">
        <RBarChart data={data} layout={horizontal ? 'vertical' : 'horizontal'}>
          <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
          {horizontal ? (
            <>
              <XAxis type="number" stroke="hsl(var(--muted-foreground))" />
              <YAxis type="category" dataKey="label" width={96} stroke="hsl(var(--muted-foreground))" />
            </>
          ) : (
            <>
              <XAxis dataKey="label" stroke="hsl(var(--muted-foreground))" />
              <YAxis stroke="hsl(var(--muted-foreground))" />
            </>
          )}
          <Tooltip {...tooltipStyle} />
          {series.length > 1 ? <Legend /> : null}
          {series.map((s, i) => (
            <Bar
              key={s.name}
              dataKey={s.name}
              fill={CHART_COLORS[i % CHART_COLORS.length]}
              stackId={props.stacked ? 'stack' : undefined}
              isAnimationActive={false}
            />
          ))}
        </RBarChart>
      </ResponsiveContainer>
    </ChartFrame>
  )
}

const LineChartView: R<typeof LineChartProps> = ({ props }) => {
  const series = arr<{ name: string; values: number[] }>(props.series)
  const data = chartRows(arr<string>(props.labels), series)
  return (
    <ChartFrame title={props.title}>
      <ResponsiveContainer width="100%" height="100%">
        <RLineChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
          <XAxis dataKey="label" stroke="hsl(var(--muted-foreground))" />
          <YAxis stroke="hsl(var(--muted-foreground))" />
          <Tooltip {...tooltipStyle} />
          {series.length > 1 ? <Legend /> : null}
          {series.map((s, i) => (
            <Line
              key={s.name}
              type="monotone"
              dataKey={s.name}
              stroke={CHART_COLORS[i % CHART_COLORS.length]}
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
            />
          ))}
        </RLineChart>
      </ResponsiveContainer>
    </ChartFrame>
  )
}

const PieChartView: R<typeof PieChartProps> = ({ props }) => {
  const labels = arr<string>(props.labels)
  const values = arr<number>(props.values)
  const data = labels.map((name, i) => ({ name, value: Number(values[i]) || 0 }))
  return (
    <ChartFrame title={props.title}>
      <ResponsiveContainer width="100%" height="100%">
        <RPieChart>
          <Tooltip {...tooltipStyle} />
          <Legend />
          <Pie
            data={data}
            dataKey="value"
            nameKey="name"
            innerRadius={props.donut ? '55%' : 0}
            outerRadius="80%"
            isAnimationActive={false}>
            {data.map((d, i) => (
              <Cell key={d.name} fill={CHART_COLORS[i % CHART_COLORS.length]} />
            ))}
          </Pie>
        </RPieChart>
      </ResponsiveContainer>
    </ChartFrame>
  )
}

const CalloutView: R<typeof CalloutProps> = ({ props }) => (
  <div className={cn('rounded-lg border px-3 py-2 text-sm', TONE_SOFT[tone(props.tone)])}>
    {props.title ? <div className="mb-0.5 font-semibold">{toText(props.title)}</div> : null}
    <InlineMarkdown text={toText(props.text)} />
  </div>
)

const ListView: R<typeof ListProps> = ({ props }) => {
  const items = arr<string>(props.items)
  const Tag = props.ordered ? 'ol' : 'ul'
  return (
    <Tag className={cn('ml-5 flex flex-col gap-0.5 text-sm', props.ordered ? 'list-decimal' : 'list-disc')}>
      {items.map((item, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: items may repeat
        <li key={i}>
          <InlineMarkdown text={toText(item)} />
        </li>
      ))}
    </Tag>
  )
}

const KeyValueView: R<typeof KeyValueProps> = ({ props }) => (
  <dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-4 gap-y-1 text-sm">
    {arr<{ key: string; value: string | number }>(props.pairs).map((p, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: keys may repeat
      <div key={i} className="contents">
        <dt className="text-muted-foreground">{toText(p?.key)}</dt>
        <dd className="tabular-nums">{toText(p?.value)}</dd>
      </div>
    ))}
  </dl>
)

const TimelineView: R<typeof TimelineProps> = ({ props }) => (
  <ol className="relative ml-2 flex flex-col gap-3 border-border border-l pl-4">
    {arr<{ title: string; time?: string; text?: string; tone?: string }>(props.items).map((item, i) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: events have no id
      <li key={i} className="relative text-sm">
        <span
          className={cn('-left-[1.3rem] absolute top-1.5 h-2.5 w-2.5 rounded-full', TONE_DOT[tone(item?.tone)])}
          aria-hidden
        />
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium">{toText(item?.title)}</span>
          {item?.time ? <span className="text-muted-foreground text-xs">{toText(item.time)}</span> : null}
        </div>
        {item?.text ? (
          <div className="text-muted-foreground">
            <InlineMarkdown text={toText(item.text)} />
          </div>
        ) : null}
      </li>
    ))}
  </ol>
)

const RENDERERS: Record<keyof typeof OPENUI_COMPONENTS, ComponentRenderer<never>> = {
  Stack: StackView,
  Grid: GridView,
  Card: CardView,
  Tabs: TabsView,
  Tab: TabView,
  Heading: HeadingView,
  Text: TextView,
  Metric: MetricView,
  Table: TableView,
  BarChart: BarChartView,
  LineChart: LineChartView,
  PieChart: PieChartView,
  Callout: CalloutView,
  Badge: BadgeView,
  List: ListView,
  Progress: ProgressView,
  KeyValue: KeyValueView,
  Timeline: TimelineView,
  // Library v2 (PRP-0292): interaction.
  Button: ButtonView,
  Form: FormView,
  TextField: TextFieldView,
  NumberField: NumberFieldView,
  Select: SelectView,
  RadioGroup: RadioGroupView,
  CheckboxGroup: CheckboxGroupView,
  Checkbox: CheckboxView,
  DateField: DateFieldView,
}

/** The library in spec order; every spec has exactly one renderer (the Record type enforces it). */
export const openuiLibrary = createLibrary({
  id: OPENUI_LIBRARY_ID,
  root: OPENUI_ROOT,
  components: (Object.keys(OPENUI_COMPONENTS) as (keyof typeof OPENUI_COMPONENTS)[]).map((name) => {
    const [props, description] = OPENUI_COMPONENTS[name]
    return defineComponent({ name, props, description, component: RENDERERS[name] as ComponentRenderer })
  }),
})
