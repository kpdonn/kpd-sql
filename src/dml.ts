import { ColumnDeclaration, expandSelection, operand } from "./expr.ts"
import type {
  AnyExpr,
  CheckCondition,
  Column,
  ConditionArg,
  Expr,
  ExprNode,
  Flatten,
  MergeParams,
  Meta,
  NamesOf,
  OtherNames,
  Outside,
  OutType,
  Param,
  Selectable,
  SelectionMeta,
  SelectionRecord,
} from "./expr.ts"
import { runCompiled } from "./plugin.ts"
import type { CompiledQuery, ParamArgs, SqlPlugin, Statement } from "./plugin.ts"
import type { AnyTable, ColumnDefs } from "./table.ts"
import type { Simplify, UnionToIntersection } from "./type-utils.ts"

// ---------------------------------------------------------------------------
// What the SQL printer sees

export interface InsertNode {
  readonly sqlKind: "insert"
  readonly table: AnyTable
  /** Every row has the same keys; `undefined` means DEFAULT. */
  readonly columns: readonly Column[]
  readonly rows: readonly (readonly (ExprNode | Param | undefined)[])[]
  readonly returning: readonly ColumnDeclaration[] | undefined
}

export interface UpdateNode {
  readonly sqlKind: "update"
  readonly table: AnyTable
  readonly assignments: readonly (readonly [Column, ExprNode | Param])[]
  readonly where: ExprNode | undefined
  readonly returning: readonly ColumnDeclaration[] | undefined
}

export interface DeleteNode {
  readonly sqlKind: "delete"
  readonly table: AnyTable
  readonly where: ExprNode | undefined
  readonly returning: readonly ColumnDeclaration[] | undefined
}

// ---------------------------------------------------------------------------
// Types

/** An expression that may be written into a column of type `T`, reading only the tables in `Scope`. */
type ValueExpr<T, Scope extends string> = Expr<
  T,
  Meta & { tables: Scope; agg: false },
  string
>

type RequiredKeys<C extends ColumnDefs> = {
  [K in keyof C]: C[K]["_opt"] extends true ? never : K
}[keyof C]

/**
 * A row for INSERT: columns that are nullable or have a database default may
 * be left out, the rest are required. Each value is the column's own type, a
 * parameter, or an expression (which, in an INSERT, has no row to read from).
 *
 * The union is spelled out in place, rather than through an alias, so that an
 * error names the three things that would have been accepted.
 */
export type InsertRow<C extends ColumnDefs> = Simplify<
  { [K in RequiredKeys<C>]: C[K]["_type"] | Param | ValueExpr<C[K]["_type"], never> } & {
    [K in Exclude<keyof C, RequiredKeys<C>>]?:
      C[K]["_type"] | Param | ValueExpr<C[K]["_type"], never>
  }
>

export type UpdateSet<C extends ColumnDefs, A extends string> = {
  [K in keyof C]?: C[K]["_type"] | Param | ValueExpr<C[K]["_type"], A>
}

/**
 * Generic inference skips excess-property checks, so do it by hand: `V` when
 * every key is a column, and otherwise `V` with a message in place of each
 * value whose key is not one.
 */
type OnlyColumns<V, C> = [Exclude<keyof V, keyof C>] extends [never]
  ? V
  : {
      [K in keyof V]: K extends keyof C
        ? V[K]
        : `This table has no column "${K & string}"`
    }

type ValueParams<V, C extends ColumnDefs> = V extends unknown
  ? {
      [K in keyof V]: V[K] extends Param<infer PN>
        ? { [P in PN]: K extends keyof C ? C[K]["_type"] : never }
        : V[K] extends Expr<any, infer M, any>
          ? M["params"]
          : {}
    }[keyof V]
  : never

type WriteParams<P, V, C extends ColumnDefs> = MergeParams<
  P,
  Simplify<UnionToIntersection<ValueParams<V, C>>>
>

type CheckDmlWhere<W extends ConditionArg, A extends string> = CheckCondition<
  W,
  [Outside<W["_meta"]["tables"], A>] extends [never]
    ? true extends W["_meta"]["agg"]
      ? "Aggregate functions are not allowed in where()"
      : W
    : `Table "${Outside<W["_meta"]["tables"], A>}" is not the table being modified`
>

type CheckReturning<I, R extends readonly unknown[], Index, A extends string> =
  string extends NamesOf<I> ? I : CheckNamedReturning<I, R, Index, A>

type CheckNamedReturning<I, R extends readonly unknown[], Index, A extends string> = [
  NamesOf<I>,
] extends [never]
  ? 'This expression has no output name; give it one with .as("name")'
  : [Extract<NamesOf<I>, OtherNames<R, Index>>] extends [never]
    ? Flatten<I> extends infer E extends AnyExpr
      ? [Outside<E["_meta"]["tables"], A>] extends [never]
        ? true extends E["_meta"]["agg"]
          ? "Aggregate functions are not allowed in returning()"
          : I
        : `Table "${Outside<E["_meta"]["tables"], A>}" is not the table being modified`
      : never
    : `Duplicate output column "${Extract<NamesOf<I>, OtherNames<R, Index>>}"`

type ReturningRow<R extends readonly unknown[]> =
  SelectionRecord<R> extends infer Rec
    ? { -readonly [K in keyof Rec]: OutType<Rec[K], never> }
    : never

type ReturningArg<R extends readonly unknown[], A extends string> = {
  [I in keyof R]: CheckReturning<R[I], R, I, A>
}

/** Without `returning()`, a write resolves to the number of rows it touched. */
type WriteResult<Row> = [Row] extends [never] ? number : Row[]

type Runnable = "toSql" | "execute"

// ---------------------------------------------------------------------------
// Shared runtime

abstract class WriteBuilder<P extends object, Row> {
  protected readonly plugin: SqlPlugin
  private compiled: CompiledQuery | undefined

  constructor(plugin: SqlPlugin) {
    this.plugin = plugin
  }

  protected abstract node(): Statement

  toSql(): string {
    return this.compile().text
  }

  execute(...args: ParamArgs<P>): Promise<WriteResult<Row>> {
    const hasRows = (this.node() as { returning?: unknown }).returning !== undefined
    return runCompiled(this.plugin, this.compile(), args[0]).then(result =>
      hasRows ? result.rows : result.rowCount
    ) as any
  }

  private compile(): CompiledQuery {
    return (this.compiled ??= this.plugin.compile(this.node()))
  }
}

function columnOf(table: AnyTable, key: string): Column {
  const col = (table._tableColumns as Record<string, Column>)[key]
  if (!col) throw new Error(`Table "${table._table}" has no column "${key}"`)
  return col
}

// ---------------------------------------------------------------------------
// INSERT

export class InsertBuilder<
  A extends string,
  C extends ColumnDefs,
  P extends object,
  Row,
> extends WriteBuilder<P, Row> {
  private readonly table: AnyTable
  private readonly rows: readonly Record<string, unknown>[]
  private readonly returned: readonly ColumnDeclaration[] | undefined

  constructor(
    plugin: SqlPlugin,
    table: AnyTable,
    rows: readonly Record<string, unknown>[],
    returned: readonly ColumnDeclaration[] | undefined
  ) {
    super(plugin)
    this.table = table
    this.rows = rows
    this.returned = returned
  }

  /** One or more rows: `.values(a)`, `.values(a, b)`, `.values(...many)`. */
  values<const V extends readonly InsertRow<C>[]>(
    ...rows: { [I in keyof V]: OnlyColumns<V[I], C> }
  ): Pick<
    InsertBuilder<A, C, WriteParams<P, V[number], C>, never>,
    "returning" | Runnable
  > {
    if (rows.length === 0) throw new Error("values() needs at least one row")
    return new InsertBuilder(
      this.plugin,
      this.table,
      rows as unknown as Record<string, unknown>[],
      this.returned
    ) as any
  }

  returning<const R extends readonly [Selectable, ...Selectable[]]>(
    cols: ReturningArg<R, A>
  ): Pick<
    InsertBuilder<
      A,
      C,
      MergeParams<P, SelectionMeta<R>["params"]>,
      Simplify<ReturningRow<R>>
    >,
    Runnable
  > {
    return new InsertBuilder(
      this.plugin,
      this.table,
      this.rows,
      expandSelection(cols as readonly unknown[])
    )
  }

  protected node(): InsertNode {
    const keys = [
      ...new Set(
        this.rows.flatMap(row => Object.keys(row).filter(key => row[key] !== undefined))
      ),
    ]
    if (keys.length === 0 && this.rows.length > 1) {
      // DEFAULT VALUES inserts one row. For more, some column has to be named.
      keys.push(...Object.keys(this.table._tableColumns).slice(0, 1))
    }
    return {
      sqlKind: "insert",
      table: this.table,
      columns: keys.map(key => columnOf(this.table, key)),
      rows: this.rows.map(row =>
        keys.map(key => (row[key] === undefined ? undefined : operand(row[key])))
      ),
      returning: this.returned,
    }
  }
}

// ---------------------------------------------------------------------------
// UPDATE

export class UpdateBuilder<
  A extends string,
  C extends ColumnDefs,
  P extends object,
  Row,
> extends WriteBuilder<P, Row> {
  private readonly table: AnyTable
  private readonly assignments: readonly (readonly [Column, ExprNode | Param])[]
  private readonly condition: ExprNode | undefined
  private readonly returned: readonly ColumnDeclaration[] | undefined

  constructor(
    plugin: SqlPlugin,
    table: AnyTable,
    assignments: readonly (readonly [Column, ExprNode | Param])[],
    condition: ExprNode | undefined,
    returned: readonly ColumnDeclaration[] | undefined
  ) {
    super(plugin)
    this.table = table
    this.assignments = assignments
    this.condition = condition
    this.returned = returned
  }

  /**
   * The new values. Nothing can run until `where()` or `allRows()` has been
   * called: an UPDATE of every row has to be asked for by name.
   */
  set<const V extends UpdateSet<C, A>>(
    values: OnlyColumns<V, C>
  ): Pick<UpdateBuilder<A, C, WriteParams<P, V, C>, never>, "where" | "allRows"> {
    const assignments = Object.entries(values as Record<string, unknown>)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [columnOf(this.table, key), operand(value)] as const)
    if (assignments.length === 0) throw new Error("set() needs at least one column")
    return new UpdateBuilder(
      this.plugin,
      this.table,
      assignments,
      this.condition,
      this.returned
    )
  }

  where<W extends ConditionArg>(
    condition: CheckDmlWhere<W, A>
  ): Pick<
    UpdateBuilder<A, C, MergeParams<P, W["_meta"]["params"]>, never>,
    "returning" | Runnable
  > {
    return new UpdateBuilder(
      this.plugin,
      this.table,
      this.assignments,
      condition as unknown as ExprNode,
      this.returned
    ) as any
  }

  /** Update every row in the table. */
  allRows(): Pick<UpdateBuilder<A, C, P, never>, "returning" | Runnable> {
    return this as any
  }

  returning<const R extends readonly [Selectable, ...Selectable[]]>(
    cols: ReturningArg<R, A>
  ): Pick<
    UpdateBuilder<
      A,
      C,
      MergeParams<P, SelectionMeta<R>["params"]>,
      Simplify<ReturningRow<R>>
    >,
    Runnable
  > {
    return new UpdateBuilder(
      this.plugin,
      this.table,
      this.assignments,
      this.condition,
      expandSelection(cols as readonly unknown[])
    )
  }

  protected node(): UpdateNode {
    return {
      sqlKind: "update",
      table: this.table,
      assignments: this.assignments,
      where: this.condition,
      returning: this.returned,
    }
  }
}

// ---------------------------------------------------------------------------
// DELETE

export class DeleteBuilder<
  A extends string,
  C extends ColumnDefs,
  P extends object,
  Row,
> extends WriteBuilder<P, Row> {
  declare readonly _columns: C
  private readonly table: AnyTable
  private readonly condition: ExprNode | undefined
  private readonly returned: readonly ColumnDeclaration[] | undefined

  constructor(
    plugin: SqlPlugin,
    table: AnyTable,
    condition: ExprNode | undefined,
    returned: readonly ColumnDeclaration[] | undefined
  ) {
    super(plugin)
    this.table = table
    this.condition = condition
    this.returned = returned
  }

  where<W extends ConditionArg>(
    condition: CheckDmlWhere<W, A>
  ): Pick<
    DeleteBuilder<A, C, MergeParams<P, W["_meta"]["params"]>, never>,
    "returning" | Runnable
  > {
    return new DeleteBuilder(
      this.plugin,
      this.table,
      condition as unknown as ExprNode,
      this.returned
    ) as any
  }

  /** Delete every row in the table. */
  allRows(): Pick<DeleteBuilder<A, C, P, never>, "returning" | Runnable> {
    return this as any
  }

  returning<const R extends readonly [Selectable, ...Selectable[]]>(
    cols: ReturningArg<R, A>
  ): Pick<
    DeleteBuilder<
      A,
      C,
      MergeParams<P, SelectionMeta<R>["params"]>,
      Simplify<ReturningRow<R>>
    >,
    Runnable
  > {
    return new DeleteBuilder(
      this.plugin,
      this.table,
      this.condition,
      expandSelection(cols as readonly unknown[])
    )
  }

  protected node(): DeleteNode {
    return {
      sqlKind: "delete",
      table: this.table,
      where: this.condition,
      returning: this.returned,
    }
  }
}
