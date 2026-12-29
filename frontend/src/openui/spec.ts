// The ChatWalaʻau OpenUI component library v1 -- names, props, descriptions and the prompt preamble
// (CTR-0302, PRP-0291, UDR-0271 D3 / D4).
//
// This file is the ONE source of the library. `library.tsx` adds the React renderers to these specs, and
// `pnpm openui:prompt` (scripts/openui-prompt.mjs) generates backend/src/app/openui/openui_prompt.md from it,
// recording this file's SHA-256 on the first line. Change this file -> run `pnpm openui:prompt` -> commit both.
//
// Node runs this file directly (type stripping), so it imports only `zod` and `@openuidev/lang-core` (for the
// action() prop type), uses no JSX, no path aliases and no TypeScript-only runtime syntax (no enums, no namespaces).
//
// Compatibility (UDR-0271 D3): answers are stored as text and rendered again later. NEVER remove or rename a
// component, and NEVER remove, reorder or make required an argument. Append new arguments as optional.
import { action, markReactive } from '@openuidev/lang-core'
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

// ---- Library v2: interaction (PRP-0292, UDR-0272 D1). A field's label is its key in the sent message. ----
// Library v3 (PRP-0294, UDR-0274 D6) appends `value`, a $variable binding, as the LAST optional argument of the
// fields in OPENUI_BINDABLE. The base prompt leaves it out (scripts/openui-prompt.mjs), so its text is unchanged.

/** A prop that accepts a `$variable` (shown as `$binding<type>` in the prompt; read with useStateField). */
const bound = <T extends z.ZodType>(schema: T): T => {
  markReactive(schema)
  return schema
}

export const ButtonProps = z.object({
  label: z.string(),
  action: action().optional(),
  variant: z.enum(['primary', 'secondary']).optional(),
})
export const FormProps = z.object({ name: z.string(), fields: z.array(z.any()), buttons: z.array(ButtonProps) })
export const TextFieldProps = z.object({
  label: z.string(),
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
  multiline: z.boolean().optional(),
  defaultValue: z.string().optional(),
  value: bound(z.string().optional()),
})
export const NumberFieldProps = z.object({
  label: z.string(),
  unit: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  required: z.boolean().optional(),
  defaultValue: z.number().optional(),
  value: bound(z.number().optional()),
})
export const SelectProps = z.object({
  label: z.string(),
  options: z.array(z.string()),
  required: z.boolean().optional(),
  defaultValue: z.string().optional(),
  value: bound(z.string().optional()),
})
export const RadioGroupProps = SelectProps.extend({})
export const CheckboxGroupProps = z.object({
  label: z.string(),
  options: z.array(z.string()),
  defaultValues: z.array(z.string()).optional(),
})
export const CheckboxProps = z.object({
  label: z.string(),
  defaultChecked: z.boolean().optional(),
  value: bound(z.boolean().optional()),
})
export const DateFieldProps = z.object({
  label: z.string(),
  required: z.boolean().optional(),
  defaultValue: z.string().optional(),
  value: bound(z.string().optional()),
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
  Button: [ButtonProps, 'A button. A click sends its action message (or, without an action, its label) as the user.'],
  Form: [FormProps, 'Input fields and the buttons that send them; a button sends its message with the filled values.'],
  TextField: [TextFieldProps, 'Text input; multiline for longer text.'],
  NumberField: [NumberFieldProps, 'Number input with an optional unit and range.'],
  Select: [SelectProps, 'Dropdown: pick one of many options.'],
  RadioGroup: [RadioGroupProps, 'Pick one of a few options.'],
  CheckboxGroup: [CheckboxGroupProps, 'Pick any number of options.'],
  Checkbox: [CheckboxProps, 'A single yes / no choice.'],
  DateField: [DateFieldProps, 'A date (YYYY-MM-DD).'],
} as const

/** The fields whose last argument `value` binds a $variable (library v3, UDR-0274 D6); left out of the base prompt. */
export const OPENUI_BINDABLE = ['TextField', 'NumberField', 'Select', 'RadioGroup', 'Checkbox', 'DateField'] as const

/**
 * ChatWalaʻau's own preamble; the library inline-mode text is never used (UDR-0271 D4, RES-0017 F4). The size,
 * repetition and form sentences come from the live check (UDR-0273 D1 / D2, RES-0018): measure a change with
 * assets/tools/openui-eval before shipping it (UDR-0273 D4).
 */
export const OPENUI_PREAMBLE = `# Visual answers (OpenUI)

This chat can render visual blocks written in openui-lang. When a table, a chart, KPI tiles, a comparison, a status overview or a timeline would help the reader more than prose, add ONE fenced code block whose language tag is openui-lang to your Markdown answer, and write the explanation as normal Markdown before or after it. The chat shows the block as a visual in place of the code. Size the block to the content: a few numbers need one chart or a few Metric tiles, not a dashboard. Let the visual carry the figures and use the prose for the takeaway; do not repeat the same figures or lists in both.

Do NOT use openui-lang for short or conversational answers, for source code the user asked for, for plain explanations, or when the user asks for plain text or Markdown. Keep Mermaid diagrams in mermaid blocks.

Every openui-lang block is a complete program on its own that starts with root = Stack(...); never send only changed statements. Use only the components listed below. The program cannot fetch data, so write the values into it. Write labels in the language of the conversation.

When you need the user to choose, or you ask for two or more details, add Buttons or a Form instead of a list of questions. A click sends the button's message (with the form's filled values) as the user's next message, so write the message as the user would say it, for example Button("Plan A", @ToAssistant("Let's go with plan A")). The context of @ToAssistant is shown to the user too, never hidden. Only the latest answer can be used. Never ask for passwords, keys or other secrets in a form.`

/**
 * Options for library.prompt(): our preamble, no inline mode, no tools (no Query / Mutation, UDR-0272 D6), no
 * $variable bindings (about 3,300 more characters every turn; they come with stage 3, UDR-0273 D5).
 */
export const OPENUI_PROMPT_OPTIONS = { preamble: OPENUI_PREAMBLE, inlineMode: false, toolCalls: false, bindings: false }

/**
 * Library-generated prompt text that contradicts a ChatWalaʻau rule, and its replacement (UDR-0273 D3).
 * scripts/openui-prompt.mjs applies each pair to library.prompt() and FAILS when the library text does not occur
 * exactly once, so a library upgrade that rewrites it cannot pass silently. Kept here so the digest covers it.
 */
export const OPENUI_PROMPT_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  // UDR-0272 D2: the context is added to the visible message, never hidden.
  [
    'The optional context is any value (object, array, string, number) passed to the assistant as hidden data',
    'The optional context is a short value added to the message in parentheses, which the user sees too',
  ],
]

// ---- Stage 3: Query and $variables (PRP-0294, UDR-0274). ----

/**
 * Options of the QUERY prompt artifact (openui_prompt_query.md): $variables, expressions and built-in functions on,
 * library tool calls OFF -- `toolCalls: true` would always teach Mutation (UDR-0274 D1, D7). Query is taught by
 * OPENUI_QUERY_GUIDE instead, and the server appends the run's "Tools for Query" list.
 */
export const OPENUI_QUERY_PROMPT_OPTIONS = { ...OPENUI_PROMPT_OPTIONS, bindings: true }

/** ChatWalaʻau's Query section, appended to the query artifact (read only: no Mutation, no @Run; UDR-0274 D1, D5). */
export const OPENUI_QUERY_GUIDE = `## Query (live data, read only)

A visual in your latest answer can read live data from a tool listed under "Tools for Query":

\`\`\`
$city = "Tokyo"
cityField = Select("City", ["Tokyo", "Osaka"], false, null, $city)
now = Query("tool_name", {city: $city}, {temperature: 7.5, description: "Clear"})
tile = Metric("Temperature", now.temperature, "°C", now.description)
\`\`\`

- First argument: the tool name. Second: its arguments; they may use $variables. Third: the defaults.
- The defaults are shown until the tool answers, and they are ALL that older answers and shared links ever show. Call the tool yourself first, then put the real values you got into the defaults (a few rows of a list are enough), and use the same data shape the tool returns.
- Each tool under "Tools for Query" shows its result after "->". Read fields with exactly that path (for example geo.coordinates.latitude), give the defaults the same shape, and chain Queries by passing a field of one Query into the arguments of the next.
- Read results with dot access: now.temperature; on a list, rows.title gives the title of every row. Use @Each, @Filter, @Count and the other built-ins to build tables and figures from them.
- Bind a field to a $variable with its last argument (Select, RadioGroup, TextField, NumberField, DateField, Checkbox). Changing the field re-runs every Query that uses the $variable.
- When the user wants data from a listed tool to stay current ("latest", "live", "up to date"), show it with Query, even as a table: write the values you read as the defaults instead of fixed values.
- A fourth argument refreshes every N seconds: use it only when the user asks for live updates, and never below 60.
- Query only reads. There are no write operations: never use Mutation or @Run.
- Use only the tools listed under "Tools for Query", with their argument names. If none fits, write the values into the program as usual.`

/** Query-artifact-only replacements of preamble text that would contradict Query (UDR-0274 D7). */
export const OPENUI_QUERY_PROMPT_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  [
    'The program cannot fetch data, so write the values into it.',
    'The program fetches live data only with Query (see "Query" below); otherwise write the values into it.',
  ],
]
