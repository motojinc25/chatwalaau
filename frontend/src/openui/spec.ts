// The ChatWalaʻau OpenUI component library v1 -- names, props, descriptions and the prompt preamble
// (CTR-0302, PRP-0291, UDR-0271 D3 / D4).
//
// This file is the ONE source of the library. `library.tsx` adds the React renderers to these specs, and
// `pnpm openui:prompt` (scripts/openui-prompt.mjs) generates backend/src/app/openui/openui_prompt.md from it,
// recording this file's SHA-256 on the first line. Change this file -> run `pnpm openui:prompt` -> commit both.
//
// Node runs this file directly (type stripping), so it imports only `zod`, uses no JSX, no path aliases and no
// TypeScript-only runtime syntax (no enums, no namespaces).
//
// Compatibility (UDR-0271 D3): answers are stored as text and rendered again later. NEVER remove or rename a
// component, and NEVER remove, reorder or make required an argument. Append new arguments as optional.
import { z } from 'zod'

export const OPENUI_LIBRARY_ID = 'chatwalaau'
export const OPENUI_ROOT = 'Stack'

const Tone = z.enum(['neutral', 'info', 'success', 'warning', 'danger'])
const Series = z.object({ name: z.string(), values: z.array(z.number()) })

export const StackProps = z.object({
  children: z.array(z.any()),
  direction: z.enum(['column', 'row']).optional(),
})
export const GridProps = z.object({ children: z.array(z.any()), columns: z.number().optional() })
export const CardProps = z.object({
  title: z.string(),
  children: z.array(z.any()),
  description: z.string().optional(),
})
export const TabProps = z.object({ label: z.string(), children: z.array(z.any()) })
export const TabsProps = z.object({ tabs: z.array(TabProps) })
export const HeadingProps = z.object({ text: z.string(), level: z.enum(['1', '2', '3']).optional() })
export const TextProps = z.object({ text: z.string() })
export const MetricProps = z.object({
  label: z.string(),
  value: z.union([z.string(), z.number()]),
  unit: z.string().optional(),
  delta: z.string().optional(),
  trend: z.enum(['up', 'down', 'flat']).optional(),
})
export const BadgeProps = z.object({ text: z.string(), tone: Tone.optional() })
export const ProgressProps = z.object({ label: z.string(), value: z.number(), max: z.number().optional() })
export const TableProps = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.union([z.string(), z.number(), BadgeProps, ProgressProps]))),
  caption: z.string().optional(),
})
export const BarChartProps = z.object({
  labels: z.array(z.string()),
  series: z.array(Series),
  title: z.string().optional(),
  stacked: z.boolean().optional(),
  horizontal: z.boolean().optional(),
})
export const LineChartProps = z.object({
  labels: z.array(z.string()),
  series: z.array(Series),
  title: z.string().optional(),
})
export const PieChartProps = z.object({
  labels: z.array(z.string()),
  values: z.array(z.number()),
  title: z.string().optional(),
  donut: z.boolean().optional(),
})
export const CalloutProps = z.object({ text: z.string(), tone: Tone.optional(), title: z.string().optional() })
export const ListProps = z.object({ items: z.array(z.string()), ordered: z.boolean().optional() })
export const KeyValueProps = z.object({
  pairs: z.array(z.object({ key: z.string(), value: z.union([z.string(), z.number()]) })),
})
export const TimelineProps = z.object({
  items: z.array(
    z.object({
      title: z.string(),
      time: z.string().optional(),
      text: z.string().optional(),
      tone: Tone.optional(),
    }),
  ),
})

/** Every component in prompt order: name -> [props, description]. Only ever append (UDR-0271 D3). */
export const OPENUI_COMPONENTS = {
  Stack: [StackProps, 'Vertical (default) or horizontal layout; the root of every program.'],
  Grid: [GridProps, 'Responsive grid, 2 columns by default (1 to 4), e.g. for Metric tiles or Cards.'],
  Card: [CardProps, 'A titled box that groups components.'],
  Tabs: [TabsProps, 'Tabbed panels; each item is a Tab.'],
  Tab: [TabProps, 'One panel of Tabs.'],
  Heading: [HeadingProps, 'A section heading, level 1 to 3 (default 2).'],
  Text: [TextProps, 'A paragraph. Inline Markdown works: **bold**, *italic*, `code`, [links](https://...).'],
  Metric: [MetricProps, 'A KPI tile: label, large value, optional unit, change text and trend arrow.'],
  Table: [TableProps, 'A table; one inner array per row, cells in column order. A cell may be a Badge or Progress.'],
  BarChart: [BarChartProps, 'Bar chart; each series has one value per label.'],
  LineChart: [LineChartProps, 'Line chart for a trend over ordered labels such as dates.'],
  PieChart: [PieChartProps, 'Pie or donut chart for the parts of a whole.'],
  Callout: [CalloutProps, 'A highlighted note, tip, warning or result.'],
  Badge: [BadgeProps, 'A small status label.'],
  List: [ListProps, 'A bulleted or numbered list.'],
  Progress: [ProgressProps, 'A progress bar: value out of max (default 100).'],
  KeyValue: [KeyValueProps, 'Label and value pairs, e.g. a specification sheet.'],
  Timeline: [TimelineProps, 'Steps or events in order.'],
} as const

/** ChatWalaʻau's own preamble; the library inline-mode text is never used (UDR-0271 D4, RES-0017 F4). */
export const OPENUI_PREAMBLE = `# Visual answers (OpenUI)

This chat can render visual blocks written in openui-lang. When a table, a chart, KPI tiles, a comparison, a status overview or a timeline would help the reader more than prose, add ONE fenced code block whose language tag is openui-lang to your Markdown answer, and write the explanation as normal Markdown before or after it. The chat shows the block as a visual in place of the code.

Do NOT use openui-lang for short or conversational answers, for source code the user asked for, for plain explanations, or when the user asks for plain text or Markdown. Keep Mermaid diagrams in mermaid blocks.

Every openui-lang block is a complete program on its own that starts with root = Stack(...); never send only changed statements. Use only the components listed below. The program cannot fetch data or run actions, so write the values into it. Write labels in the language of the conversation.`

/** Options for library.prompt(): our preamble, no inline mode, no tools (display only, UDR-0271 D7). */
export const OPENUI_PROMPT_OPTIONS = { preamble: OPENUI_PREAMBLE, inlineMode: false, toolCalls: false }
