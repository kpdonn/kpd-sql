import { AllCols, Column, markSqlParts } from "./expr.ts"
import type {
  CheckCondition,
  ConditionArg,
  ExprNode,
  MergeParams,
  Outside,
} from "./expr.ts"
import { ColumnDef } from "./sql-types.ts"

export type ColumnDefs = Record<string, ColumnDef>

/** The column objects a table with alias `A` exposes: `Student.firstName`, … */
export type TableColumns<A extends string, C extends ColumnDefs> = {
  readonly [K in keyof C & string]: Column<A, K, C[K]["_type"], C[K]["_pk"]>
}

// ---------------------------------------------------------------------------
// Things that can appear in FROM

type TablesIn<F extends AnyFrom> = F["_required"] | F["_optional"]

type AlreadyJoined<TN extends string> =
  `Table "${TN}" is already part of this FROM clause; give one of them another name with .as("…")`

/** The right-hand side of a join must not reuse an alias from the left. */
type NoDup<R extends AnyFrom, Existing extends string> = [
  Extract<TablesIn<R>, Existing>,
] extends [never]
  ? R
  : AlreadyJoined<Extract<TablesIn<R>, Existing>>

/** An ON condition may only mention the tables being joined, and no aggregates. */
type On<C extends ConditionArg, Scope extends string> = CheckCondition<
  C,
  [Outside<C["_meta"]["tables"], Scope>] extends [never]
    ? true extends C["_meta"]["agg"]
      ? "Aggregate functions are not allowed in a join condition"
      : C
    : `Table "${Outside<C["_meta"]["tables"], Scope>}" is not part of this join`
>

type JoinParams<P, R extends AnyFrom, C extends ConditionArg> = MergeParams<
  MergeParams<P, R["_fromParams"]>,
  C["_meta"]["params"]
>

/**
 * A table, or tables joined together.
 *
 * - `RT`: aliases whose rows are always present ("required tables").
 * - `OT`: aliases on the optional side of an outer join. Every column read
 *   from one of these comes out as `T | null`.
 * - `P`: parameters used by ON conditions and derived tables.
 */
export abstract class FromTable<
  out RT extends string = string,
  out OT extends string = string,
  out P extends object = object,
> {
  declare readonly _required: RT
  declare readonly _optional: OT
  declare readonly _fromParams: P
  abstract readonly sqlKind: "table" | "join"

  /** INNER JOIN. */
  join<R extends AnyFrom, C extends ConditionArg>(
    right: NoDup<R, RT | OT>,
    on: On<C, RT | OT | TablesIn<R>>
  ): Join<RT | R["_required"], OT | R["_optional"], JoinParams<P, R, C>> {
    return new Join("JOIN", this as any, right as any, on as any)
  }

  /** LEFT JOIN: everything on the right becomes optional. */
  leftJoin<R extends AnyFrom, C extends ConditionArg>(
    right: NoDup<R, RT | OT>,
    on: On<C, RT | OT | TablesIn<R>>
  ): Join<RT, OT | TablesIn<R>, JoinParams<P, R, C>> {
    return new Join("LEFT JOIN", this as any, right as any, on as any)
  }

  /** RIGHT JOIN: everything on the left becomes optional. */
  rightJoin<R extends AnyFrom, C extends ConditionArg>(
    right: NoDup<R, RT | OT>,
    on: On<C, RT | OT | TablesIn<R>>
  ): Join<R["_required"], RT | OT | R["_optional"], JoinParams<P, R, C>> {
    return new Join("RIGHT JOIN", this as any, right as any, on as any)
  }

  /** FULL JOIN: both sides become optional. */
  fullJoin<R extends AnyFrom, C extends ConditionArg>(
    right: NoDup<R, RT | OT>,
    on: On<C, RT | OT | TablesIn<R>>
  ): Join<never, RT | OT | TablesIn<R>, JoinParams<P, R, C>> {
    return new Join("FULL JOIN", this as any, right as any, on as any)
  }
}

export type AnyFrom = FromTable<string, string, object>

export type JoinType = "JOIN" | "LEFT JOIN" | "RIGHT JOIN" | "FULL JOIN"

export class Join<
  out RT extends string = string,
  out OT extends string = string,
  out P extends object = object,
> extends FromTable<RT, OT, P> {
  readonly sqlKind = "join"
  readonly joinType: JoinType
  readonly left: FromNode
  readonly right: FromNode
  readonly onCondition: ExprNode

  constructor(
    joinType: JoinType,
    left: FromNode,
    right: FromNode,
    onCondition: ExprNode
  ) {
    super()
    this.joinType = joinType
    this.left = left
    this.right = right
    this.onCondition = onCondition
  }
}

// ---------------------------------------------------------------------------
// Tables

/** Where a table's rows come from when it is not a plain database table. */
export type TableSource =
  | { readonly kind: "base" }
  /** Declared by `with()`; referenced by name. */
  | { readonly kind: "cte" }
  /** A subquery in FROM, made with `query.as("alias")`. */
  | { readonly kind: "derived"; readonly query: { readonly sqlKind: "selectStatement" } }

export class TableImpl<
  out Name extends string = string,
  out Alias extends string = string,
  out C extends ColumnDefs = ColumnDefs,
  out P extends object = {},
> extends FromTable<Alias, never, P> {
  readonly sqlKind = "table"
  readonly _table: Name
  readonly _tableAs: Alias
  readonly _columnDefs: C
  readonly _tableColumns: TableColumns<Alias, C>
  readonly _source: TableSource

  constructor(
    name: Name,
    alias: Alias,
    columnDefs: C,
    source: TableSource = { kind: "base" }
  ) {
    super()
    this._table = name
    this._tableAs = alias
    this._columnDefs = columnDefs
    this._source = source

    const columns: Record<string, Column> = {}
    for (const [key, def] of Object.entries(columnDefs)) {
      if (key in this) {
        throw new Error(
          `"${key}" cannot be used as a column name on table "${name}": ${reserved}`
        )
      }
      columns[key] = new Column(
        alias,
        key,
        def.dbName ?? key,
        def.sqlType,
        def.isPrimaryKey
      )
    }
    this._tableColumns = columns as TableColumns<Alias, C>
    Object.assign(this, columns)
  }

  /** Every column, for `columns([Student["*"]])`. */
  get "*"(): AllCols<Alias, TableColumns<Alias, C>> {
    return new AllCols(this._tableAs, this._tableColumns)
  }

  /** The same table under another name, for self-joins: `Employee.as("manager")`. */
  as<const A extends string>(alias: A): Table<Name, A, C, P> {
    return new TableImpl(this._table, alias, this._columnDefs, this._source) as Table<
      Name,
      A,
      C,
      P
    >
  }
}

markSqlParts(FromTable)

const reserved = "table objects already have a member with that name"

export type ReservedName = keyof TableImpl

/**
 * A table: its own members plus one property per column.
 *
 * `Alias` is the name the table goes by inside a query. It is what every
 * scope check in the builder compares against.
 */
export type Table<
  Name extends string = string,
  Alias extends string = string,
  C extends ColumnDefs = ColumnDefs,
  P extends object = {},
> = TableImpl<Name, Alias, C, P> & TableColumns<Alias, C>

export type AnyTable = TableImpl<string, string, ColumnDefs, object>

export type FromNode = AnyTable | Join

type CheckColumnNames<C> = {
  [K in keyof C]: K extends ReservedName
    ? `"${K}" cannot be a column name: ${typeof reserved}`
    : C[K]
}

/**
 * Declares a table.
 *
 *     const Student = table({
 *       name: "student",
 *       columns: {
 *         id: column(t.int).primaryKey(),
 *         firstName: column(t.text, "first_name"),
 *         majorId: column(t.int, "major_id").nullable(),
 *       },
 *     })
 */
export function table<const N extends string, C extends ColumnDefs>(arg: {
  name: N
  columns: CheckColumnNames<C>
}): Table<N, N, C> {
  return new TableImpl(arg.name, arg.name, arg.columns as C) as Table<N, N, C>
}

/** Every column of a table. The same thing as `Table["*"]`. */
export function all<A extends string, C extends ColumnDefs>(
  tbl: TableImpl<string, A, C, object>
): AllCols<A, TableColumns<A, C>> {
  return tbl["*"]
}

/** Marks the columns of a CTE or derived table, which can be read but not written. */
interface Computed {
  readonly _computed: true
}

/** The column definitions of a table whose rows look like `Row`: how CTEs and derived tables are typed. */
export type DefsOfRow<Row> = {
  [K in keyof Row & string]: ColumnDef<Row[K], false, false> & Computed
}

/** The target of an INSERT, UPDATE or DELETE has to be a table in the database. */
export type WriteTarget<A extends string, C extends ColumnDefs> = [keyof C] extends [
  never,
]
  ? TableImpl<string, A, C>
  : [C[keyof C]] extends [Computed]
    ? `"${A}" is a query, not a table, so it cannot be written to`
    : TableImpl<string, A, C>

export function writeTarget(tbl: AnyTable): AnyTable {
  if (tbl._source.kind !== "base") {
    throw new Error(
      `"${tbl._tableAs}" is a query, not a table, so it cannot be written to`
    )
  }
  return tbl
}

export function tableFromColumns(
  alias: string,
  columns: readonly {
    readonly _name: string
    readonly sqlType: ColumnDef["sqlType"] | undefined
  }[],
  source: TableSource
): AnyTable {
  const defs: Record<string, ColumnDef> = {}
  for (const col of columns) {
    defs[col._name] = new ColumnDef(col.sqlType ?? { pgName: "unknown" }, col._name)
  }
  return new TableImpl(alias, alias, defs, source)
}
