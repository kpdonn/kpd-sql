import { DeleteBuilder, InsertBuilder, UpdateBuilder } from "./dml.ts"
import {
  ColumnDeclaration,
  expandSelection,
  Literal,
  Logical,
  markSqlParts,
  Ordering,
  Param,
} from "./expr.ts"
import type {
  AnyColumn,
  AnyExpr,
  CheckCondition,
  Column,
  ConditionArg,
  ExprNode,
  Flatten,
  MergeParams,
  Meta,
  NamesOf,
  NotGrouped,
  OtherNames,
  Outside,
  OutType,
  Selectable,
  SelectionMeta,
  SelectionRecord,
  Subquery,
  Ungrouped,
} from "./expr.ts"
import { runCompiled } from "./plugin.ts"
import type { CompiledQuery, ParamArgs, SqlPlugin } from "./plugin.ts"
import { tableFromColumns, writeTarget } from "./table.ts"
import type {
  AnyFrom,
  AnyTable,
  ColumnDefs,
  DefsOfRow,
  FromNode,
  Table,
  WriteTarget,
} from "./table.ts"
import type { Assign, Simplify } from "./type-utils.ts"

// ---------------------------------------------------------------------------
// Type-level state

/**
 * Everything the type system remembers about a SELECT while it is being
 * built. Each builder method returns a builder with an updated `State`.
 */
export interface State {
  /** Tables declared by `with()`, reachable as `db.table.<alias>`. */
  with: Record<string, AnyTable>
  /** Aliases in FROM whose rows are always present. */
  from: string
  /** Aliases in FROM on the optional side of an outer join. */
  optional: string
  /** Parameters `execute()` will ask for. */
  params: object
  /** `"alias.column"` for each GROUP BY column; `never` without GROUP BY. */
  grouped: string
  /** Aliases whose primary key is in GROUP BY, which makes all their columns selectable. */
  groupedPk: string
  /** The shape of one result row. */
  row: object
  /** Whether this is an aggregate query (it has GROUP BY, or an aggregate in its SELECT list). */
  agg: boolean
  /** Columns selected outside any aggregate call. */
  bare: string
  /** `"alias.column"` for each table column that is itself an entry of the SELECT list. */
  cols: string
  /** Whether this is a SELECT DISTINCT. */
  distinct: boolean
}

export interface EmptyState {
  with: {}
  from: never
  optional: never
  params: {}
  grouped: never
  groupedPk: never
  row: {}
  agg: false
  bare: never
  cols: never
  distinct: false
}

/** A subquery starts empty but can see the enclosing query's tables. */
type SubqueryState<S extends State> = Assign<
  EmptyState,
  { with: S["with"]; from: S["from"]; optional: S["optional"] }
>

// ---------------------------------------------------------------------------
// Checks. Each resolves to the argument's own type when it is fine, and to a
// string literal type, which nothing is assignable to and which reads as an
// error message, when it is not.

type Scope<S extends State> = S["from"] | S["optional"]

type NotInFrom<TN extends string> = `Table "${TN}" is not in the FROM clause`
type MustGroup<Col extends string> =
  `Column "${Col}" must appear in groupBy() or be used in an aggregate function`
type NeedsName = 'This expression has no output name; give it one with .as("name")'

/** Column references allowed outside aggregates in a grouped query. */
type Groupable<S extends State> = S["grouped"] | `${S["groupedPk"]}.${string}`

type IsGrouped<S extends State> = [S["grouped"]] extends [never] ? false : true

/** Tables whose columns may come back NULL. See `Ungrouped`. */
type Optional<S extends State> =
  S["optional"] | (IsGrouped<S> extends true ? never : Ungrouped)

type Aggregated<S extends State, C extends readonly unknown[]> =
  IsGrouped<S> extends true
    ? true
    : true extends S["agg"] | SelectionMeta<C>["agg"]
      ? true
      : false

type CheckWhere<C extends ConditionArg, S extends State> = CheckCondition<
  C,
  [Outside<C["_meta"]["tables"], Scope<S>>] extends [never]
    ? true extends C["_meta"]["agg"]
      ? "Aggregate functions are not allowed in where(); use having()"
      : C
    : NotInFrom<Outside<C["_meta"]["tables"], Scope<S>>>
>

type CheckGrouped<E extends { readonly _meta: Meta }, S extends State, Ok> = [
  Outside<E["_meta"]["tables"], Scope<S>>,
] extends [never]
  ? [NotGrouped<E["_meta"]["bare"], Groupable<S>>] extends [never]
    ? Ok
    : MustGroup<NotGrouped<E["_meta"]["bare"], Groupable<S>>>
  : NotInFrom<Outside<E["_meta"]["tables"], Scope<S>>>

type CheckGroupByItem<G, S extends State> = G extends AnyColumn
  ? [Outside<G["_tableAs"], Scope<S>>] extends [never]
    ? G
    : NotInFrom<Outside<G["_tableAs"], Scope<S>>>
  : "groupBy() takes table columns"

/**
 * A name only known as `string` cannot be checked. That covers columns of
 * dynamically built tables, and also the stand-in types the compiler falls
 * back to when it cannot infer the list at all (an empty array, say), where
 * running the checks would produce an error about something else entirely.
 */
type CheckItem<I, C extends readonly unknown[], Index, S extends State> =
  string extends NamesOf<I> ? I : CheckNamedItem<I, C, Index, S>

type CheckNamedItem<I, C extends readonly unknown[], Index, S extends State> = [
  NamesOf<I>,
] extends [never]
  ? NeedsName
  : [Extract<NamesOf<I>, OtherNames<C, Index> | keyof S["row"]>] extends [never]
    ? Flatten<I> extends infer E extends AnyExpr
      ? [Outside<E["_meta"]["tables"], Scope<S>>] extends [never]
        ? Aggregated<S, C> extends true
          ? [NotGrouped<S["bare"] | E["_meta"]["bare"], Groupable<S>>] extends [never]
            ? I
            : MustGroup<NotGrouped<S["bare"] | E["_meta"]["bare"], Groupable<S>>>
          : I
        : NotInFrom<Outside<E["_meta"]["tables"], Scope<S>>>
      : never
    : `Duplicate output column "${Extract<NamesOf<I>, OtherNames<C, Index> | keyof S["row"]>}"`

/** `"alias.column"` for each entry of a SELECT list that is a table column and nothing more. */
type SelectedColumns<C extends readonly unknown[]> =
  Flatten<C[number]> extends infer E
    ? E extends Column<infer TN, infer K, any, any, any>
      ? `${TN}.${K}`
      : never
    : never

type DistinctOrder = "SELECT DISTINCT can only be ordered by columns in its select list"

type CheckOrderItem<O, S extends State> = (
  O extends Ordering<infer E> ? E : O
) extends infer E extends AnyExpr
  ? string extends E["_meta"]["tables"]
    ? O
    : S["distinct"] extends true
      ? // Postgres wants every ORDER BY expression of a DISTINCT query to be in
        // the select list. Columns are the ones that can be recognised there.
        E extends Column<infer TN, infer K, any, any, any>
        ? [`${TN}.${K}`] extends [S["cols"]]
          ? O
          : DistinctOrder
        : DistinctOrder
      : S["agg"] extends true
        ? CheckGrouped<E, S, O>
        : [Outside<E["_meta"]["tables"], Scope<S>>] extends [never]
          ? true extends E["_meta"]["agg"]
            ? "Cannot order a query that selects no aggregates by an aggregate"
            : O
          : NotInFrom<Outside<E["_meta"]["tables"], Scope<S>>>
  : never

type CheckCteName<A extends string, S extends State> = A extends keyof S["with"]
  ? `This query already has a with() named "${A}"`
  : A

type CheckCte<Q extends Subquery> = [keyof Q["_row"]] extends [never]
  ? "A query used in with() must select at least one column"
  : Q

type PkTables<Col> = Col extends Column<infer TN, any, any, true, any> ? TN : never

type RowOf<C extends readonly unknown[], S extends State> =
  SelectionRecord<C> extends infer R
    ? { -readonly [K in keyof R]: OutType<R[K], Optional<S>> }
    : never

type OrderParams<O extends readonly unknown[]> = SelectionMeta<{
  [I in keyof O]: O[I] extends Ordering<infer E> ? E : O[I]
}>["params"]

type CountParams<V> = V extends Param<infer PN> ? { [K in PN]: number } : {}

// ---------------------------------------------------------------------------
// Stages: which methods are visible at each point in the chain.
//
// Every step returns the same class, seen through a different keyhole. In
// 2018 that took a helper type with a conditional per key and a second mapped
// type on top; key remapping with `as` (TS 4.1) does it in one. Each stage is
// spelled out as its own mapped type, rather than through a shared helper, so
// that errors name the stage: "Property 'groupBy' does not exist on type
// 'AfterColumns<…>'".

/** What every stage carries besides methods: enough to be used as a subquery. */
type Carried = "sqlKind" | "_row" | "_params"
type Run = "toSql" | "execute" | "as"
type B<S extends State> = SqlBuilder<S>

export type BeforeSelect<S extends State> = {
  [
    K in keyof B<S> as K extends Carried | "table" | "with" | "select" | "from"
      ? K
      : never
  ]: B<S>[K]
}
export type BeforeFrom<S extends State> = {
  [K in keyof B<S> as K extends Carried | "table" | "from" ? K : never]: B<S>[K]
}
export type AfterFrom<S extends State> = {
  [
    K in keyof B<S> as K extends Carried | "where" | "groupBy" | "columns" ? K : never
  ]: B<S>[K]
}
/** After a `where()` that came before `columns()`. */
export type AfterFilter<S extends State> = {
  [K in keyof B<S> as K extends Carried | "groupBy" | "columns" ? K : never]: B<S>[K]
}
export type AfterGroupBy<S extends State> = {
  [K in keyof B<S> as K extends Carried | "having" | "columns" ? K : never]: B<S>[K]
}
export type AfterHaving<S extends State> = {
  [K in keyof B<S> as K extends Carried | "columns" ? K : never]: B<S>[K]
}
export type AfterColumns<S extends State> = {
  [
    K in keyof B<S> as K extends
      Carried | "columns" | "where" | "distinct" | "orderBy" | "limit" | "offset" | Run
      ? K
      : never
  ]: B<S>[K]
}
/** After a `where()` that came after `columns()`, which is the order this library started with. */
export type AfterWhere<S extends State> = {
  [
    K in keyof B<S> as K extends
      Carried | "distinct" | "orderBy" | "limit" | "offset" | Run
      ? K
      : never
  ]: B<S>[K]
}
export type AfterOrderBy<S extends State> = {
  [K in keyof B<S> as K extends Carried | "limit" | "offset" | Run ? K : never]: B<S>[K]
}
export type AfterLimit<S extends State> = {
  [K in keyof B<S> as K extends Carried | "offset" | Run ? K : never]: B<S>[K]
}
export type AfterOffset<S extends State> = {
  [K in keyof B<S> as K extends Carried | Run ? K : never]: B<S>[K]
}

/** What `init()` returns: the starting point for every statement. */
export type Db = {
  [
    K in keyof B<EmptyState> as K extends
      "table" | "with" | "select" | "from" | "insertInto" | "update" | "deleteFrom"
      ? K
      : never
  ]: B<EmptyState>[K]
}

type Filtered<S extends State> = [keyof S["row"]] extends [never]
  ? AfterFilter<S>
  : AfterWhere<S>

// ---------------------------------------------------------------------------
// Runtime state

export class WithClause {
  readonly sqlKind = "withClause"
  readonly alias: string
  readonly withQuery: SelectNode
  constructor(alias: string, withQuery: SelectNode) {
    this.alias = alias
    this.withQuery = withQuery
  }
}

export class GroupBy {
  readonly sqlKind = "groupBy"
  readonly columns: readonly ExprNode[]
  constructor(columns: readonly ExprNode[]) {
    this.columns = columns
  }
}

export interface BuilderState {
  readonly selWith: readonly WithClause[]
  readonly selFrom: FromNode | undefined
  readonly selColumns: readonly ColumnDeclaration[]
  readonly selDistinct: boolean
  readonly selWhere: ExprNode | undefined
  readonly selGroupBy: GroupBy | undefined
  readonly selHaving: ExprNode | undefined
  readonly selOrderBy: readonly Ordering[]
  readonly selLimit: Literal | Param | undefined
  readonly selOffset: Literal | Param | undefined
}

const initialState: BuilderState = {
  selWith: [],
  selFrom: undefined,
  selColumns: [],
  selDistinct: false,
  selWhere: undefined,
  selGroupBy: undefined,
  selHaving: undefined,
  selOrderBy: [],
  selLimit: undefined,
  selOffset: undefined,
}

/** What the SQL printer sees of a SELECT. */
export interface SelectNode {
  readonly sqlKind: "selectStatement"
  readonly state: BuilderState
}

// ---------------------------------------------------------------------------
// The builder

/**
 * Builds a SELECT. Immutable: every method returns a new builder.
 *
 * You never hold a bare `SqlBuilder`; you hold one of the stage types above,
 * which expose only the methods that make sense next.
 */
export class SqlBuilder<S extends State> implements Subquery<S["row"], S["params"]> {
  readonly sqlKind = "selectStatement"
  declare readonly _row: S["row"]
  declare readonly _params: S["params"]

  readonly state: BuilderState
  private readonly plugin: SqlPlugin
  private readonly withTables: Record<string, AnyTable>
  private compiled: CompiledQuery | undefined

  private constructor(
    state: BuilderState,
    plugin: SqlPlugin,
    withTables: Record<string, AnyTable>
  ) {
    this.state = state
    this.plugin = plugin
    this.withTables = withTables
  }

  static _init(plugin: SqlPlugin): SqlBuilder<EmptyState> {
    return new SqlBuilder(initialState, plugin, {})
  }

  private next(patch: Partial<BuilderState>, withTables = this.withTables): any {
    return new SqlBuilder({ ...this.state, ...patch }, this.plugin, withTables)
  }

  /** Tables declared with `with()`. */
  get table(): S["with"] {
    return this.withTables as S["with"]
  }

  /**
   * Declares a common table expression. The query's output columns become the
   * columns of `db.table.<alias>`.
   */
  with<const A extends string, Q extends Subquery>(
    alias: CheckCteName<A, S>,
    query: CheckCte<Q>
  ): BeforeSelect<
    Assign<
      S,
      {
        with: Simplify<S["with"] & { [K in A]: Table<A, A, DefsOfRow<Q["_row"]>> }>
        params: MergeParams<S["params"], Q["_params"]>
      }
    >
  > {
    const select = query as unknown as SelectNode
    const cteTable = tableFromColumns(
      alias,
      select.state.selColumns.map(it => it.col),
      { kind: "cte" }
    )
    return this.next(
      { selWith: [...this.state.selWith, new WithClause(alias, select)] },
      { ...this.withTables, [alias]: cteTable }
    )
  }

  /**
   * Reads well at the start of a chain and otherwise does nothing; with a
   * callback, hands over a builder that can see the `with()` tables.
   */
  select(): BeforeFrom<S>
  select<Q>(build: (sq: BeforeFrom<S>) => Q): Q
  select(build?: (sq: any) => unknown): unknown {
    return build ? build(this) : this
  }

  from<F extends AnyFrom>(
    source: F
  ): AfterFrom<
    Assign<
      S,
      {
        from: S["from"] | F["_required"]
        optional: S["optional"] | F["_optional"]
        params: MergeParams<S["params"], F["_fromParams"]>
      }
    >
  > {
    return this.next({ selFrom: source as unknown as FromNode })
  }

  /**
   * Takes a condition, or a function from a subquery builder to a condition.
   * The subquery builder can see this query's tables, so it can correlate.
   */
  where<C extends ConditionArg>(
    condition: CheckWhere<C, S> | ((sq: BeforeFrom<SubqueryState<S>>) => CheckWhere<C, S>)
  ): Filtered<Assign<S, { params: MergeParams<S["params"], C["_meta"]["params"]> }>> {
    const cond = (
      typeof condition === "function"
        ? condition(new SqlBuilder(initialState, this.plugin, this.withTables) as any)
        : condition
    ) as ExprNode
    const selWhere = this.state.selWhere
      ? new Logical("AND", this.state.selWhere, cond)
      : cond
    return this.next({ selWhere })
  }

  /**
   * Grouping by a table's primary key makes every column of that table
   * selectable, as in Postgres.
   */
  groupBy<const G extends readonly [AnyColumn, ...AnyColumn[]]>(cols: {
    [I in keyof G]: CheckGroupByItem<G[I], S>
  }): AfterGroupBy<
    Assign<
      S,
      { grouped: G[number]["_meta"]["bare"]; groupedPk: PkTables<G[number]>; agg: true }
    >
  > {
    return this.next({ selGroupBy: new GroupBy(cols as unknown as ExprNode[]) })
  }

  having<C extends ConditionArg>(
    condition: CheckCondition<C, CheckGrouped<C, S, C>>
  ): AfterHaving<Assign<S, { params: MergeParams<S["params"], C["_meta"]["params"]> }>> {
    return this.next({ selHaving: condition as unknown as ExprNode })
  }

  /**
   * The SELECT list. Each entry is checked on its own, so a mistake is
   * reported on the entry that made it.
   */
  columns<const C extends readonly [Selectable, ...Selectable[]]>(cols: {
    [I in keyof C]: CheckItem<C[I], C, I, S>
  }): AfterColumns<
    Assign<
      S,
      {
        row: Simplify<S["row"] & RowOf<C, S>>
        params: MergeParams<S["params"], SelectionMeta<C>["params"]>
        agg: Aggregated<S, C>
        bare: S["bare"] | SelectionMeta<C>["bare"]
        cols: S["cols"] | SelectedColumns<C>
      }
    >
  > {
    return this.next({
      selColumns: [
        ...this.state.selColumns,
        ...expandSelection(cols as readonly unknown[]),
      ],
    })
  }

  /** SELECT DISTINCT. The select list is final after this. */
  distinct(): AfterWhere<Assign<S, { distinct: true }>> {
    return this.next({ selDistinct: true })
  }

  orderBy<
    const O extends readonly [AnyExpr | Ordering, ...(AnyExpr | Ordering)[]],
  >(items: { [I in keyof O]: CheckOrderItem<O[I], S> }): AfterOrderBy<
    Assign<S, { params: MergeParams<S["params"], OrderParams<O>> }>
  > {
    const selOrderBy = (items as readonly (AnyExpr | Ordering)[]).map(item =>
      item instanceof Ordering ? item : new Ordering(item, "ASC", undefined)
    )
    return this.next({ selOrderBy })
  }

  limit<V extends number | Param>(
    count: V
  ): AfterLimit<Assign<S, { params: MergeParams<S["params"], CountParams<V>> }>> {
    return this.next({ selLimit: count instanceof Param ? count : new Literal(count) })
  }

  offset<V extends number | Param>(
    count: V
  ): AfterOffset<Assign<S, { params: MergeParams<S["params"], CountParams<V>> }>> {
    return this.next({ selOffset: count instanceof Param ? count : new Literal(count) })
  }

  /** Turns the query into a table for another query's FROM: `(SELECT …) "alias"`. */
  as<const A extends string>(alias: A): Table<A, A, DefsOfRow<S["row"]>, S["params"]> {
    return tableFromColumns(
      alias,
      this.state.selColumns.map(it => it.col),
      { kind: "derived", query: this }
    ) as any
  }

  toSql(): string {
    return this.compile().text
  }

  execute(...args: ParamArgs<S["params"]>): Promise<S["row"][]> {
    return runCompiled(this.plugin, this.compile(), args[0]).then(
      result => result.rows
    ) as any
  }

  private compile(): CompiledQuery {
    return (this.compiled ??= this.plugin.compile(this))
  }

  // -------------------------------------------------------------------------
  // INSERT / UPDATE / DELETE

  insertInto<A extends string, C extends ColumnDefs>(
    table: WriteTarget<A, C>
  ): Pick<InsertBuilder<A, C, {}, never>, "values"> {
    return new InsertBuilder(
      this.plugin,
      writeTarget(table as unknown as AnyTable),
      [],
      undefined
    )
  }

  update<A extends string, C extends ColumnDefs>(
    table: WriteTarget<A, C>
  ): Pick<UpdateBuilder<A, C, {}, never>, "set"> {
    return new UpdateBuilder(
      this.plugin,
      writeTarget(table as unknown as AnyTable),
      [],
      undefined,
      undefined
    )
  }

  deleteFrom<A extends string, C extends ColumnDefs>(
    table: WriteTarget<A, C>
  ): Pick<DeleteBuilder<A, C, {}, never>, "where" | "allRows"> {
    return new DeleteBuilder(
      this.plugin,
      writeTarget(table as unknown as AnyTable),
      undefined,
      undefined
    )
  }
}

markSqlParts(WithClause, GroupBy, SqlBuilder)

/** Starts a query builder that prints and runs SQL through `plugin`. */
export function init(plugin: SqlPlugin): Db {
  return SqlBuilder._init(plugin)
}
