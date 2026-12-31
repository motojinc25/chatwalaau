// Which Query of a visual reads which (PRP-0298, UDR-0278 D1, CTR-0302 v8).
//
// The OpenUI parser lists every Query statement with the Queries its tool name and arguments read (`waitFor`, with
// value statements already inlined). The block's tool provider only sees a tool name and arguments, so a call is tied
// to its statement by the tool name: when two Query statements use the same tool, that tool's calls are tied to none
// (they are never held back and never hold others back).

export interface QueryStatementLike {
  statementId: string
  toolAST: unknown
  waitFor?: string[]
}

export interface QueryGraph {
  /** Tool name -> its one Query statement, or null when several statements use the tool. */
  byTool: Map<string, string | null>
  /** Statement -> the Query statements it reads directly. */
  reads: Map<string, string[]>
}

export const EMPTY_GRAPH: QueryGraph = { byTool: new Map(), reads: new Map() }

function literalTool(ast: unknown): string | null {
  if (ast && typeof ast === 'object' && (ast as { k?: unknown }).k === 'Str') {
    const v = (ast as { v?: unknown }).v
    return typeof v === 'string' ? v : null
  }
  return null
}

export function queryGraph(statements: readonly QueryStatementLike[] | null | undefined): QueryGraph {
  if (!statements?.length) return EMPTY_GRAPH
  const byTool = new Map<string, string | null>()
  const reads = new Map<string, string[]>()
  for (const s of statements) {
    reads.set(s.statementId, s.waitFor ?? [])
    const tool = literalTool(s.toolAST)
    if (tool === null) continue
    byTool.set(tool, byTool.has(tool) ? null : s.statementId)
  }
  return { byTool, reads }
}

export function statementOf(graph: QueryGraph, tool: string): string | null {
  return graph.byTool.get(tool) ?? null
}

/** Every Query statement the given one reads, directly or through others. */
export function upstreamOf(graph: QueryGraph, statement: string): Set<string> {
  const seen = new Set<string>()
  const stack = [...(graph.reads.get(statement) ?? [])]
  while (stack.length) {
    const id = stack.pop() as string
    if (seen.has(id) || id === statement) continue
    seen.add(id)
    stack.push(...(graph.reads.get(id) ?? []))
  }
  return seen
}
