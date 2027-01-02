// Which Query of a visual reads which (PRP-0298, UDR-0278 D1 / D2, CTR-0302 v8 / v10).
//
// The OpenUI parser lists every Query statement with the Queries its tool name and arguments read (`waitFor`, with
// value statements already inlined). The block's tool provider only sees a tool name and arguments, so a call is tied
// to the statements it may come from: the statements of that tool whose argument names match the call, whose literal
// argument values (strings, numbers, booleans) equal the call's, and whose arguments written as a bare $variable equal
// that variable's current value (v0.252.1, UDR-0278 D2). The library updates the $variables before it evaluates the
// Queries again, so the current values are the ones the call was made with. When several statements remain (two
// Queries of the same tool with the same values), the call is treated as coming from each of them: it waits while an
// upstream of any of them is in flight or failed, and it holds back the readers of every one of them.

export interface QueryStatementLike {
  statementId: string
  toolAST: unknown
  argsAST?: unknown
  waitFor?: string[]
}

type Literal = string | number | boolean

interface StatementArgs {
  /** The argument names, or null when the arguments are not written as an object. */
  keys: string[] | null
  /** The arguments written as a literal value. */
  literals: Record<string, Literal>
  /** The arguments written as a bare $variable: argument name -> variable name. */
  states: Record<string, string>
}

export interface QueryGraph {
  /** Tool name -> the Query statements that use it, in program order. */
  byTool: Map<string, string[]>
  /** Statement -> the Query statements it reads directly. */
  reads: Map<string, string[]>
  /** Statement -> its argument names and literal values. */
  args: Map<string, StatementArgs>
}

export const EMPTY_GRAPH: QueryGraph = { byTool: new Map(), reads: new Map(), args: new Map() }

function literalTool(ast: unknown): string | null {
  if (ast && typeof ast === 'object' && (ast as { k?: unknown }).k === 'Str') {
    const v = (ast as { v?: unknown }).v
    return typeof v === 'string' ? v : null
  }
  return null
}

function literalOf(ast: unknown): { ok: true; value: Literal } | { ok: false } {
  if (!ast || typeof ast !== 'object') return { ok: false }
  const { k, v } = ast as { k?: unknown; v?: unknown }
  if ((k === 'Str' && typeof v === 'string') || (k === 'Num' && typeof v === 'number')) return { ok: true, value: v }
  if (k === 'Bool' && typeof v === 'boolean') return { ok: true, value: v }
  return { ok: false }
}

function statementArgs(ast: unknown): StatementArgs {
  const entries = ast && typeof ast === 'object' ? (ast as { k?: unknown; entries?: unknown }).entries : undefined
  const none: StatementArgs = { keys: null, literals: {}, states: {} }
  if ((ast as { k?: unknown } | null)?.k !== 'Obj' || !Array.isArray(entries)) return none
  const keys: string[] = []
  const literals: Record<string, Literal> = {}
  const states: Record<string, string> = {}
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') return none
    keys.push(entry[0])
    const literal = literalOf(entry[1])
    if (literal.ok) literals[entry[0]] = literal.value
    const node = entry[1] as { k?: unknown; n?: unknown } | null
    if (node?.k === 'StateRef' && typeof node.n === 'string') states[entry[0]] = node.n
  }
  return { keys, literals, states }
}

export function queryGraph(statements: readonly QueryStatementLike[] | null | undefined): QueryGraph {
  if (!statements?.length) return EMPTY_GRAPH
  const byTool = new Map<string, string[]>()
  const reads = new Map<string, string[]>()
  const args = new Map<string, StatementArgs>()
  for (const s of statements) {
    reads.set(s.statementId, s.waitFor ?? [])
    args.set(s.statementId, statementArgs(s.argsAST))
    const tool = literalTool(s.toolAST)
    if (tool === null) continue
    byTool.set(tool, [...(byTool.get(tool) ?? []), s.statementId])
  }
  return { byTool, reads, args }
}

function matches(written: StatementArgs | undefined, given: Record<string, unknown>): boolean {
  if (!written?.keys) return true
  const names = Object.keys(given)
  if (names.length !== written.keys.length || !written.keys.every((k) => Object.hasOwn(given, k))) return false
  return Object.entries(written.literals).every(([k, v]) => given[k] === v)
}

/** A $variable's value as the library evaluates it (a bound field stores `{value, componentType}`). */
function stateValue(state: Record<string, unknown>, name: string): { ok: true; value: unknown } | { ok: false } {
  const key = Object.hasOwn(state, name) ? name : Object.hasOwn(state, `$${name}`) ? `$${name}` : null
  if (key === null) return { ok: false }
  const raw = state[key]
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw ? raw.value : raw
  return { ok: true, value }
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

function matchesState(
  written: StatementArgs | undefined,
  given: Record<string, unknown>,
  state: Record<string, unknown>,
) {
  return Object.entries(written?.states ?? {}).every(([arg, name]) => {
    const current = stateValue(state, name)
    return !current.ok || sameValue(given[arg], current.value)
  })
}

/**
 * The Query statements a call of `tool` with `args` may come from; `state` holds the current $variables. A narrowing
 * that leaves no statement is not applied (the program or the state changed under the call), so the call still waits
 * for every statement of the tool rather than for none.
 */
export function statementsOf(
  graph: QueryGraph,
  tool: string,
  args: Record<string, unknown> = {},
  state: Record<string, unknown> = {},
): string[] {
  const all = graph.byTool.get(tool) ?? []
  if (all.length < 2) return all
  const written = all.filter((id) => matches(graph.args.get(id), args))
  if (!written.length) return all
  const current = written.filter((id) => matchesState(graph.args.get(id), args, state))
  return current.length ? current : written
}

/** Every Query statement the given ones read, directly or through others. */
export function upstreamOf(graph: QueryGraph, statements: string | readonly string[]): Set<string> {
  const from = typeof statements === 'string' ? [statements] : statements
  const seen = new Set<string>()
  const stack = from.flatMap((s) => graph.reads.get(s) ?? [])
  while (stack.length) {
    const id = stack.pop() as string
    if (seen.has(id)) continue
    seen.add(id)
    stack.push(...(graph.reads.get(id) ?? []))
  }
  // A statement is never its own upstream (a cycle is the parser's error, UDR-0278 D1).
  if (from.length === 1) seen.delete(from[0])
  return seen
}
