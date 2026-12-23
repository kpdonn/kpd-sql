import type { SelectNode } from "./builder.ts"
import type { DeleteNode, InsertNode, UpdateNode } from "./dml.ts"

export type Statement = SelectNode | InsertNode | UpdateNode | DeleteNode

/** One `$n` placeholder: a value fixed when the query was built, or a parameter supplied at `execute()`. */
export type Slot = { readonly value: unknown } | { readonly param: string }

export interface CompiledQuery {
  readonly text: string
  /** `slots[n - 1]` says where the value for `$n` comes from. */
  readonly slots: readonly Slot[]
  /** Output columns whose driver representation needs converting to the declared type. */
  readonly decoders: readonly (readonly [
    column: string,
    decode: (raw: unknown) => unknown,
  ])[]
}

export interface QueryResult {
  rows: Record<string, unknown>[]
  rowCount: number
}

/**
 * A SQL dialect plus a way to run it. `compile` is pure; `run` talks to the
 * database.
 */
export interface SqlPlugin {
  compile(statement: Statement): CompiledQuery
  run(text: string, values: readonly unknown[]): Promise<QueryResult>
}

/** `execute()` takes no argument when there are no parameters, and exactly one when there are. */
export type ParamArgs<P> = {} extends P ? [] : [params: P]

export async function runCompiled(
  plugin: SqlPlugin,
  compiled: CompiledQuery,
  args: object | undefined
): Promise<QueryResult> {
  const given = (args ?? {}) as Record<string, unknown>
  const values = compiled.slots.map(slot => {
    if (!("param" in slot)) return slot.value
    if (!(slot.param in given)) {
      throw new Error(`Missing value for parameter "${slot.param}"`)
    }
    return given[slot.param]
  })

  const result = await plugin.run(compiled.text, values)
  if (compiled.decoders.length > 0) {
    for (const row of result.rows) {
      for (const [column, decode] of compiled.decoders) {
        const raw = row[column]
        if (raw !== null && raw !== undefined) row[column] = decode(raw)
      }
    }
  }
  return result
}
