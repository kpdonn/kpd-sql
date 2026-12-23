import type { Jsonify, SqlType } from "./sql-types.ts"
import { computedFrom, computedNumber, sqlTypeOfValue, t } from "./sql-types.ts"
import type { IsUnion, NullOf, Simplify, UnionToIntersection } from "./type-utils.ts"

// ---------------------------------------------------------------------------
// What the type system knows about an expression

/**
 * The facts tracked for every expression. All of it is phantom: these types
 * exist so that `from()`, `columns()`, `groupBy()` and `execute()` can check
 * an expression against the query around it.
 */
export interface Meta {
  /** Alias of every table mentioned. Must be covered by the FROM clause. */
  tables: string
  /** Named parameters that `execute()` will have to be given. */
  params: object
  /** `"alias.column"` for every column mentioned outside an aggregate call. Checked against GROUP BY. */
  bare: string
  /** Whether an aggregate function appears anywhere inside. */
  agg: boolean
  /**
   * What can turn the value into NULL from the outside: the aliases of tables
   * it reads (NULL once that table is on the optional side of an outer join),
   * and `Ungrouped` for aggregates that are NULL over zero rows.
   */
  nulls: string
}

/** The meta of something that mentions no table and needs no parameter. */
export interface NoMeta {
  tables: never
  params: {}
  bare: never
  agg: false
  nulls: never
}

/**
 * A stand-in table name. `sum(x)` over no rows is NULL, which can only happen
 * in a query without GROUP BY, so aggregates list this in `nulls` and the
 * builder treats it as an optional table exactly when there is no GROUP BY.
 */
export type Ungrouped = "(no GROUP BY)"

export type MergeParams<A, B> = Simplify<A & B>

// The `& {}` on the types below is cosmetic: it makes the compiler print the
// resulting object (`{ tables: "pet" | "visit"; … }`) rather than the alias
// that produced it (`Merge<ColumnMeta<…>, ColumnMeta<…>>`).

export type Merge<A extends Meta, B extends Meta> = {
  tables: A["tables"] | B["tables"]
  params: MergeParams<A["params"], B["params"]>
  bare: A["bare"] | B["bare"]
  agg: A["agg"] | B["agg"]
  nulls: A["nulls"] | B["nulls"]
} & {}

type WithNulls<M extends Meta, Nulls extends string> = {
  tables: M["tables"]
  params: M["params"]
  bare: M["bare"]
  agg: M["agg"]
  nulls: Nulls
} & {}

/** The meta of an aggregate call over something with meta `M`. */
type AggMeta<M extends Meta, Nulls extends string> = {
  tables: M["tables"]
  params: M["params"]
  bare: never
  agg: true
  nulls: Nulls
} & {}

type ParamMeta<PN extends string, T> = {
  tables: never
  params: { [K in PN]: T }
  bare: never
  agg: false
  nulls: never
} & {}

/**
 * The tables an expression mentions that `Scope` does not cover. A table whose
 * alias is only known as `string` cannot be checked, so it is let through.
 */
export type Outside<Tables extends string, Scope extends string> = string extends Tables
  ? never
  : Exclude<Tables, Scope>

/** The bare column references that `Allowed` does not cover, with the same leniency. */
export type NotGrouped<
  Bare extends string,
  Allowed extends string,
> = `${string}.${string}` extends Bare ? never : Exclude<Bare, Allowed>

export type ColumnMeta<TN extends string, K extends string> = {
  tables: TN
  params: {}
  bare: `${TN}.${K}`
  agg: false
  nulls: TN
}

// ---------------------------------------------------------------------------
// Telling SQL from data

/**
 * Marks the classes whose instances are pieces of SQL. It is a symbol on the
 * prototype because that is something data cannot have: a property such as
 * `sqlKind` could just as well be a key of a JSON document being stored.
 */
const sqlPart = Symbol("kpd-sql part")

export function markSqlParts(...classes: readonly { readonly prototype: object }[]) {
  for (const { prototype } of classes) {
    Object.defineProperty(prototype, sqlPart, { value: true })
  }
}

/** The only test of whether something is SQL or a value to be bound. */
export function isSqlPart(value: unknown): value is { readonly sqlKind: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { [sqlPart]?: unknown })[sqlPart] === true
  )
}

// ---------------------------------------------------------------------------
// Operands

/** A named placeholder whose type is decided by where it is used. */
export class Param<out PN extends string = string> {
  readonly sqlKind = "param"
  readonly name: PN
  constructor(name: PN) {
    this.name = name
  }
}

/** Anything that may sit on the other side of an operator from an `Expr<T>`. */
export type Operand<T> =
  Expr<NonNullable<T> | null, Meta, string> | NonNullable<T> | Param

type OperandType<V> = V extends Expr<infer U, any, any> ? U : never

/**
 * What an operand adds to the meta of the expression it becomes part of.
 *
 * The first branch is there for error quality. When an argument is not a
 * valid operand, inference gives up and sets `V` to its whole constraint,
 * `Operand<T>`. Computing a meta from that would yield "mentions some table,
 * may contain an aggregate", and whatever the result is passed to next would
 * report a second, baffling error on top of the real one.
 */
type OperandMeta<V, T> = [Operand<T>] extends [V]
  ? NoMeta
  : V extends Expr<any, infer M, any>
    ? M
    : V extends Param<infer PN>
      ? ParamMeta<PN, NonNullable<T>>
      : NoMeta

/** The result of a binary operator producing `R` from an `Expr<T, M>` and an operand `V`. */
type Binary<R, T, M extends Meta, V> = Expr<
  R | NullOf<T> | NullOf<OperandType<V>>,
  Merge<M, OperandMeta<V, T>>,
  never
> & {}

/** A boolean expression: what WHERE, ON and HAVING take. */
export type Condition<M extends Meta = Meta> = Expr<boolean | null, M, string>

/**
 * The type-level face of a finished SELECT, as far as expressions care:
 * what one row looks like and which parameters it needs.
 */
export interface Subquery<out Row = unknown, out P extends object = object> {
  readonly sqlKind: "selectStatement"
  readonly _row: Row
  readonly _params: P
}

type SubqueryMeta<Q> =
  Q extends Subquery<any, infer P>
    ? { tables: never; params: P; bare: never; agg: false; nulls: never }
    : NoMeta

type InMeta<V, T> =
  V extends Param<infer PN> ? ParamMeta<PN, NonNullable<T>[]> : SubqueryMeta<V>

/** The type of the one column a subquery selects; `never` for a list or a parameter. */
type SubqueryColumn<V> = V extends Subquery<infer Row> ? Row[keyof Row] : never

type CheckIn<V, T> =
  V extends Subquery<infer Row>
    ? IsUnion<keyof Row> extends true
      ? "A subquery used with in() must select exactly one column"
      : [keyof Row] extends [never]
        ? "A subquery used with in() must select exactly one column"
        : [Row[keyof Row]] extends [T | null]
          ? V
          : "The subquery's column type does not match the left-hand side of in()"
    : V

// ---------------------------------------------------------------------------
// Expr

/** SQL as it is; anything else as a bound value. */
export function operand(value: unknown): ExprNode | Param {
  return isSqlPart(value) ? (value as ExprNode | Param) : new Literal(value)
}

/**
 * What `.not` returns: a prefix for the comparison that follows it, and nothing
 * else. It is not an expression, so it cannot be used where one is expected
 * with the negation left hanging. To negate a finished condition, wrap it in
 * `not(…)`.
 */
export interface NotPrefix<out T, out M extends Meta> extends Pick<
  Expr<T, M, string>,
  | "_type"
  | "_meta"
  | "eq"
  | "ne"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "in"
  | "between"
  | "isNull"
  | "isNotNull"
> {
  like<V extends Operand<string>>(
    this: NotPrefix<string | null, Meta>,
    pattern: V
  ): Binary<boolean, T, M, V>
  ilike<V extends Operand<string>>(
    this: NotPrefix<string | null, Meta>,
    pattern: V
  ): Binary<boolean, T, M, V>
}

/**
 * What a parameter that takes a condition is constrained to. It admits a
 * dangling `.not` only so that `CheckCondition` can say what is wrong with it.
 */
export type ConditionArg = Condition | NotPrefix<unknown, Meta>

type DanglingNot =
  "Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)"

/**
 * `Checked` when `C` is a condition. When the argument is nothing of the kind,
 * inference sets `C` to its whole constraint, and `Condition` is then the
 * expected type to report: running the checks on it would complain about an
 * aggregate that is not there.
 */
export type CheckCondition<C, Checked = C> = [ConditionArg] extends [C]
  ? Condition
  : [C] extends [Condition]
    ? Checked
    : DanglingNot

/** The meta of a condition, or nothing much if `CheckCondition` has already rejected it. */
type ConditionMeta<C extends ConditionArg> = [ConditionArg] extends [C]
  ? NoMeta
  : C["_meta"]

/**
 * A SQL value expression.
 *
 * - `T` is its TypeScript type.
 * - `M` is everything the query builder needs to know about it; see `Meta`.
 * - `N` is the name it will have as an output column, or `never` until one is
 *   given with `.as()`.
 */
export abstract class Expr<
  out T = unknown,
  out M extends Meta = Meta,
  out N extends string = string,
> {
  declare readonly _type: T
  declare readonly _meta: M
  abstract readonly sqlKind: string

  /** Output column name. Undefined at runtime while `N` is `never`. */
  readonly _name: N
  /** Known for columns and typed expressions; drives result decoding and casts. */
  readonly sqlType: SqlType<unknown> | undefined
  /**
   * Set by `.not`: the comparison built next from this expression is negated.
   * The comparison takes the flag off, so one that reaches the printer is a
   * negation that would otherwise be lost, and the printer throws.
   */
  protected readonly _negated: boolean = false

  constructor(name: string | undefined, sqlType: SqlType<unknown> | undefined) {
    this._name = name as N
    this.sqlType = sqlType
  }

  protected clone(patch: object): this {
    return Object.assign(Object.create(Object.getPrototypeOf(this)), this, patch)
  }

  private finish(condition: ExprNode): any {
    return this._negated ? new Not(condition) : condition
  }

  private compare(op: ComparisonOp, other: unknown): any {
    return this.finish(
      new Comparison(op, this.clone({ _negated: false }) as any, operand(other))
    )
  }

  /** Names the expression as an output column. */
  as<const N2 extends string>(name: N2): Expr<T, M, N2> {
    return this.clone({ _name: name }) as unknown as Expr<T, M, N2>
  }

  /**
   * Negates the comparison that follows: `Type.name.not.eq("cat")`. To negate
   * a condition that is already built, use `not(condition)`.
   */
  get not(): NotPrefix<T, M> {
    return this.clone({ _negated: !this._negated }) as any
  }

  /** For the printer; see `_negated`. */
  static hasPendingNot(expr: AnyExpr): boolean {
    return expr._negated
  }

  eq<V extends Operand<T>>(other: V): Binary<boolean, T, M, V> {
    return this.compare("=", other)
  }
  ne<V extends Operand<T>>(other: V): Binary<boolean, T, M, V> {
    return this.compare("<>", other)
  }
  lt<V extends Operand<T>>(other: V): Binary<boolean, T, M, V> {
    return this.compare("<", other)
  }
  lte<V extends Operand<T>>(other: V): Binary<boolean, T, M, V> {
    return this.compare("<=", other)
  }
  gt<V extends Operand<T>>(other: V): Binary<boolean, T, M, V> {
    return this.compare(">", other)
  }
  gte<V extends Operand<T>>(other: V): Binary<boolean, T, M, V> {
    return this.compare(">=", other)
  }

  like<V extends Operand<string>>(
    this: Expr<string | null, Meta, string>,
    pattern: V
  ): Binary<boolean, T, M, V> {
    return (this as Expr).compare("LIKE", pattern)
  }
  ilike<V extends Operand<string>>(
    this: Expr<string | null, Meta, string>,
    pattern: V
  ): Binary<boolean, T, M, V> {
    return (this as Expr).compare("ILIKE", pattern)
  }

  /**
   * `= ANY (…)` against a list, an array-valued parameter, or a one-column
   * subquery. (The SQL is `= ANY` rather than `IN` because a whole array binds
   * as a single prepared-statement parameter.)
   *
   * NULL, rather than false, when nothing matches and the subquery returned a
   * NULL.
   */
  in<V extends readonly NonNullable<T>[] | Param | Subquery>(
    values: CheckIn<V, T>
  ): Expr<
    boolean | NullOf<T> | NullOf<SubqueryColumn<V>>,
    Merge<M, InMeta<V, T>>,
    never
  > {
    // Copied, so that changing the array afterwards does not change the query.
    const right = operand(Array.isArray(values) ? [...values] : values)
    return this.finish(new In(this.clone({ _negated: false }) as any, right as any))
  }

  between<Lo extends Operand<T>, Hi extends Operand<T>>(
    low: Lo,
    high: Hi
  ): Expr<
    boolean | NullOf<T> | NullOf<OperandType<Lo>> | NullOf<OperandType<Hi>>,
    Merge<Merge<M, OperandMeta<Lo, T>>, OperandMeta<Hi, T>>,
    never
  > {
    return this.finish(
      new Between(this.clone({ _negated: false }) as any, operand(low), operand(high))
    )
  }

  get isNull(): Expr<boolean, WithNulls<M, never>, never> {
    return this.finish(new NullCheck(this.clone({ _negated: false }) as any, true))
  }
  get isNotNull(): Expr<boolean, WithNulls<M, never>, never> {
    return this.finish(new NullCheck(this.clone({ _negated: false }) as any, false))
  }

  and<C extends ConditionArg>(
    this: Condition,
    other: CheckCondition<C>
  ): Expr<boolean | NullOf<T | C["_type"]>, Merge<M, ConditionMeta<C>>, never> {
    return new Logical("AND", this as any, other as any) as any
  }
  or<C extends ConditionArg>(
    this: Condition,
    other: CheckCondition<C>
  ): Expr<boolean | NullOf<T | C["_type"]>, Merge<M, ConditionMeta<C>>, never> {
    return new Logical("OR", this as any, other as any) as any
  }

  plus<V extends Operand<T>>(this: Numeric, other: V): Binary<NonNullable<T>, T, M, V> {
    return new Arithmetic("+", this as any, operand(other)) as any
  }
  minus<V extends Operand<T>>(this: Numeric, other: V): Binary<NonNullable<T>, T, M, V> {
    return new Arithmetic("-", this as any, operand(other)) as any
  }
  times<V extends Operand<T>>(this: Numeric, other: V): Binary<NonNullable<T>, T, M, V> {
    return new Arithmetic("*", this as any, operand(other)) as any
  }
  dividedBy<V extends Operand<T>>(
    this: Numeric,
    other: V
  ): Binary<NonNullable<T>, T, M, V> {
    return new Arithmetic("/", this as any, operand(other)) as any
  }

  /** `CAST(… AS type)`. NULL stays NULL. */
  cast<U>(type: SqlType<U>): Expr<U | NullOf<T>, M, never> {
    return new Cast(this as any, type) as any
  }

  get asc(): Ordering<this> {
    return new Ordering(this, "ASC", undefined)
  }
  get desc(): Ordering<this> {
    return new Ordering(this, "DESC", undefined)
  }
}

export type AnyExpr = Expr<unknown, Meta, string>
/** The `& {}` makes errors spell this out instead of saying "of type 'Numeric'". */
type Numeric = Expr<number | bigint | null, Meta, string> & {}
/** An expression with no aggregate call inside. */
export type Scalar<T = unknown> = Expr<T, Meta & { agg: false }, string>

/**
 * The parameter type of an aggregate function: `E` when it is a `T` with no
 * aggregate inside, and otherwise something that says what is wrong with it.
 */
type AggArg<E extends AnyExpr, T> = true extends E["_meta"]["agg"]
  ? boolean extends E["_meta"]["agg"]
    ? E extends Expr<T, Meta, string>
      ? E
      : Expr<T, Meta, string>
    : "Aggregate function calls cannot be nested"
  : E extends Expr<T, Meta, string>
    ? E
    : Expr<T, Meta, string>

/** One entry of an ORDER BY list: `Pet.name.asc`, `count().desc.nullsLast`. */
export class Ordering<out E extends AnyExpr = AnyExpr> {
  readonly sqlKind = "ordering"
  readonly expr: E
  readonly direction: "ASC" | "DESC"
  readonly nulls: "FIRST" | "LAST" | undefined
  constructor(expr: E, direction: "ASC" | "DESC", nulls: "FIRST" | "LAST" | undefined) {
    this.expr = expr
    this.direction = direction
    this.nulls = nulls
  }
  get nullsFirst(): Ordering<E> {
    return new Ordering(this.expr, this.direction, "FIRST")
  }
  get nullsLast(): Ordering<E> {
    return new Ordering(this.expr, this.direction, "LAST")
  }
}

// ---------------------------------------------------------------------------
// Nodes
//
// The runtime tree is deliberately loosely typed (`Expr<any, any, any>`): the
// precise types live on the public methods and functions that build nodes.

type Loose = Expr<any, any, any>

/** A column of a table (or of a CTE, or of a derived table). */
export class Column<
  out TN extends string = string,
  out K extends string = string,
  out T = unknown,
  out PK extends boolean = boolean,
  out N extends string = K,
> extends Expr<T, ColumnMeta<TN, K>, N> {
  readonly sqlKind = "column"
  declare readonly _pk: PK
  /** The property name this column has on its table object. */
  readonly key: K
  /** The column's name in the database. */
  readonly dbName: string
  readonly _tableAs: TN
  readonly isPrimaryKey: boolean

  constructor(
    tableAs: TN,
    key: K,
    dbName: string,
    sqlType: SqlType<unknown> | undefined,
    isPrimaryKey: boolean,
    name: string = key
  ) {
    super(name, sqlType)
    this._tableAs = tableAs
    this.key = key
    this.dbName = dbName
    this.isPrimaryKey = isPrimaryKey
  }

  override as<const N2 extends string>(name: N2): Column<TN, K, T, PK, N2> {
    return this.clone({ _name: name }) as unknown as Column<TN, K, T, PK, N2>
  }
}

export type AnyColumn = Column<string, string, unknown, boolean, string>

/** A JavaScript value, sent to the database as a bound parameter. */
export class Literal extends Expr<any, any, any> {
  readonly sqlKind = "literal"
  readonly value: unknown
  constructor(value: unknown, sqlType?: SqlType<unknown>) {
    super(undefined, sqlType)
    this.value = value
  }
}

/** A named parameter with a declared type, usable anywhere an expression is. */
export class TypedParam extends Expr<any, any, any> {
  readonly sqlKind = "typedParam"
  readonly param: Param
  constructor(param: Param, sqlType: SqlType<unknown>) {
    super(undefined, sqlType)
    this.param = param
  }
}

export type ComparisonOp = "=" | "<>" | "<" | "<=" | ">" | ">=" | "LIKE" | "ILIKE"

export class Comparison extends Expr<any, any, any> {
  readonly sqlKind = "comparison"
  readonly op: ComparisonOp
  readonly left: ExprNode
  readonly right: ExprNode | Param
  constructor(op: ComparisonOp, left: ExprNode, right: ExprNode | Param) {
    super(undefined, t.bool)
    this.op = op
    this.left = left
    this.right = right
  }
}

export class In extends Expr<any, any, any> {
  readonly sqlKind = "in"
  readonly left: ExprNode
  readonly right: Literal | Param | { readonly sqlKind: "selectStatement" }
  constructor(left: ExprNode, right: In["right"]) {
    super(undefined, t.bool)
    this.left = left
    this.right = right
  }
}

export class Between extends Expr<any, any, any> {
  readonly sqlKind = "between"
  readonly target: ExprNode
  readonly low: ExprNode | Param
  readonly high: ExprNode | Param
  constructor(target: ExprNode, low: ExprNode | Param, high: ExprNode | Param) {
    super(undefined, t.bool)
    this.target = target
    this.low = low
    this.high = high
  }
}

export class NullCheck extends Expr<any, any, any> {
  readonly sqlKind = "nullCheck"
  readonly target: ExprNode
  readonly isNullCheck: boolean
  constructor(target: ExprNode, isNullCheck: boolean) {
    super(undefined, t.bool)
    this.target = target
    this.isNullCheck = isNullCheck
  }
}

export class Not extends Expr<any, any, any> {
  readonly sqlKind = "not"
  readonly target: ExprNode
  constructor(target: ExprNode) {
    super(undefined, t.bool)
    this.target = target
  }
}

export class Logical extends Expr<any, any, any> {
  readonly sqlKind = "logical"
  readonly op: "AND" | "OR"
  readonly left: ExprNode
  readonly right: ExprNode
  constructor(op: "AND" | "OR", left: ExprNode, right: ExprNode) {
    super(undefined, t.bool)
    this.op = op
    this.left = left
    this.right = right
  }
}

export class Exists extends Expr<any, any, any> {
  readonly sqlKind = "exists"
  readonly query: { readonly sqlKind: "selectStatement" }
  constructor(query: Exists["query"]) {
    super(undefined, t.bool)
    this.query = query
  }
}

export class Arithmetic extends Expr<any, any, any> {
  readonly sqlKind = "arithmetic"
  readonly op: "+" | "-" | "*" | "/"
  readonly left: ExprNode
  readonly right: ExprNode | Param
  constructor(op: Arithmetic["op"], left: ExprNode, right: ExprNode | Param) {
    // Not simply the left operand's type: `int4 - numeric` is a numeric.
    super(undefined, computedFrom(left.sqlType))
    this.op = op
    this.left = left
    this.right = right
  }
}

export class Cast extends Expr<any, any, any> {
  readonly sqlKind = "cast"
  readonly target: ExprNode
  readonly to: SqlType<unknown>
  constructor(target: ExprNode, to: SqlType<unknown>) {
    super(undefined, to)
    this.target = target
    this.to = to
  }
}

export class Coalesce extends Expr<any, any, any> {
  readonly sqlKind = "coalesce"
  readonly args: readonly (ExprNode | Param)[]
  constructor(args: readonly (ExprNode | Param)[]) {
    // The arguments agree on a TypeScript type but not always on a SQL one, so
    // take the type of one that needs decoding, if any does.
    const types = args.map(arg => (arg instanceof Expr ? arg.sqlType : undefined))
    super(undefined, types.find(type => type?.decode) ?? types[0])
    this.args = args
  }
}

/** A fragment written with the `sql` template tag. */
export class RawSql extends Expr<any, any, any> {
  readonly sqlKind = "rawSql"
  readonly strings: readonly string[]
  readonly values: readonly ExprNode[]
  constructor(
    strings: readonly string[],
    values: readonly ExprNode[],
    sqlType: SqlType<unknown>
  ) {
    super(undefined, sqlType)
    this.strings = strings
    this.values = values
  }
}

export class Aggregate extends Expr<any, any, any> {
  readonly sqlKind = "aggregate"
  readonly funcName: string
  /** Undefined means `*`, as in `count(*)`. */
  readonly arg: ExprNode | undefined
  /** Set when the function's own result type is not the one wanted. */
  readonly castTo: SqlType<unknown> | undefined
  constructor(
    funcName: string,
    arg: ExprNode | undefined,
    sqlType: SqlType<unknown> | undefined,
    castTo?: SqlType<unknown>
  ) {
    super(funcName, sqlType)
    this.funcName = funcName
    this.arg = arg
    this.castTo = castTo
  }
}

/** Wraps an expression for the SELECT list: `<expr> as "<name>"`. */
export class ColumnDeclaration {
  readonly sqlKind = "columnDeclaration"
  readonly col: ExprNode
  constructor(col: ExprNode) {
    this.col = col
  }
}

export class JsonAggregate<
  out N extends string = string,
  out Shape = unknown,
  out M extends Meta = Meta,
> extends Expr<JsonRows<Shape, never>, M, N> {
  readonly sqlKind = "jsonAggregate"
  /** The un-flattened selection, so the row type can be recomputed once the outer joins are known. */
  declare readonly _jsonShape: Shape
  readonly funcName = "json_agg"
  readonly _aggColumns: readonly ColumnDeclaration[]
  constructor(name: string, aggColumns: readonly ColumnDeclaration[]) {
    super(name, undefined)
    this._aggColumns = aggColumns
  }

  /** Stays a `JsonAggregate`, so an outer join still makes its fields nullable. */
  override as<const N2 extends string>(name: N2): JsonAggregate<N2, Shape, M> {
    return this.clone({ _name: name }) as unknown as JsonAggregate<N2, Shape, M>
  }
}

export type ExprNode =
  | Column
  | Literal
  | TypedParam
  | Comparison
  | In
  | Between
  | NullCheck
  | Not
  | Logical
  | Exists
  | Arithmetic
  | Cast
  | Coalesce
  | RawSql
  | Aggregate
  | JsonAggregate

// ---------------------------------------------------------------------------
// Selections: what `columns([...])` and `jsonAgg(name, [...])` accept

/** Every column of a table at once: `Student["*"]`. */
export class AllCols<
  out TN extends string = string,
  out C extends Record<string, AnyExpr> = Record<string, AnyExpr>,
> {
  readonly sqlKind = "allCols"
  readonly _tableAs: TN
  readonly columns: C
  constructor(tableAs: TN, columns: C) {
    this._tableAs = tableAs
    this.columns = columns
  }
}

markSqlParts(Expr, Param, Ordering, ColumnDeclaration, AllCols)

export type Selectable = AnyExpr | AllCols

/** The output names an item contributes. */
export type NamesOf<I> =
  I extends AllCols<any, infer C>
    ? keyof C & string
    : I extends Expr<any, any, infer N>
      ? N
      : never

/** The output names contributed by every item of the tuple other than the one at index `I`. */
export type OtherNames<C extends readonly unknown[], I> = {
  [J in keyof C]: J extends I ? never : NamesOf<C[J]>
}[number]

/** The expressions an item stands for. */
export type Flatten<I> = I extends AllCols<any, infer C> ? C[keyof C] : I

/**
 * Turns `[Student["*"], Class.semesterId, sum(...)]` into
 * `{ id: Column; firstName: Column; ...; semesterId: Column; sum: Expr }`.
 */
export type SelectionRecord<C extends readonly unknown[]> = {
  [E in Flatten<C[number]> as NamesOf<E>]: E
} & {}

/**
 * The TypeScript type of `E` as an output column, given `Opt`: the aliases of
 * the tables that are on the optional side of an outer join in this query.
 */
export type OutType<E, Opt extends string> = E extends {
  readonly _jsonShape: infer Shape
  readonly _meta: infer M extends Meta
}
  ? JsonRows<Shape, Opt> | NullWhen<M, Opt>
  : E extends Expr<infer T, infer M, any>
    ? T | NullWhen<M, Opt>
    : never

type NullWhen<M extends Meta, Opt extends string> = [M["nulls"] & Opt] extends [never]
  ? never
  : null

export type JsonRows<Shape, Opt extends string> = {
  -readonly [K in keyof Shape]: Jsonify<OutType<Shape[K], Exclude<Opt, Ungrouped>>>
}[] & {}

/** A message that shows up as the "expected type" in a compile error. */
type NeedsName = 'This expression has no output name; give it one with .as("name")'

type CheckJsonItem<I, C extends readonly unknown[], Index> =
  string extends NamesOf<I>
    ? I
    : [NamesOf<I>] extends [never]
      ? NeedsName
      : [Extract<NamesOf<I>, OtherNames<C, Index>>] extends [never]
        ? [Flatten<I>] extends [Scalar]
          ? I
          : "Aggregate function calls cannot be nested"
        : `Duplicate key "${Extract<NamesOf<I>, OtherNames<C, Index>>}" in jsonAgg()`

type CheckJson<C extends readonly unknown[]> = {
  [I in keyof C]: CheckJsonItem<C[I], C, I>
}

export type SelectionMeta<C extends readonly unknown[]> =
  Flatten<C[number]> extends infer E extends AnyExpr
    ? {
        tables: E["_meta"]["tables"]
        params: Simplify<UnionToIntersection<E["_meta"]["params"]>>
        bare: E["_meta"]["bare"]
        agg: E["_meta"]["agg"]
        nulls: E["_meta"]["nulls"]
      }
    : NoMeta

export function expandSelection(items: readonly unknown[]): ColumnDeclaration[] {
  return items.flatMap(item =>
    item instanceof AllCols
      ? Object.values(item.columns).map(col => new ColumnDeclaration(col as ExprNode))
      : [new ColumnDeclaration(item as ExprNode)]
  )
}

// ---------------------------------------------------------------------------
// Functions

type ParamNameMustBeLiteral = "param() needs a string literal, so the name can be tracked"

/**
 * A named placeholder: `Vet.lastName.eq(param("vetLastName"))`. Its type comes
 * from what it is compared with, and `execute()` then demands
 * `{ vetLastName: string }`.
 *
 * Passing a SQL type as well makes a free-standing expression:
 * `param("limit", t.int)`.
 */
export function param<const PN extends string>(
  name: string extends PN ? ParamNameMustBeLiteral : PN
): Param<PN>
export function param<const PN extends string, T>(
  name: string extends PN ? ParamNameMustBeLiteral : PN,
  type: SqlType<T>
): Expr<T, ParamMeta<PN, T>, never>
export function param(name: string, type?: SqlType<unknown>): unknown {
  const p = new Param(name)
  return type ? new TypedParam(p, type) : p
}

/**
 * A JavaScript value as an expression. It is sent as a bound parameter, never
 * spliced into the SQL.
 *
 * It is cast to a SQL type, because in a SELECT list, say, Postgres would
 * otherwise take it for text: `val(1)` prints `CAST($1 AS int4)`. The type is
 * worked out from the value unless you give one, as in `val("9.99", t.numeric)`.
 */
export function val<T>(value: T): Expr<T, NoMeta, never>
export function val<T>(value: NoInfer<T>, type: SqlType<T>): Expr<T, NoMeta, never>
export function val(value: unknown, type?: SqlType<unknown>): unknown {
  return new Literal(value, type ?? sqlTypeOfValue(value))
}

type AllMeta<Cs extends readonly AnyExpr[]> = {
  tables: Cs[number]["_meta"]["tables"]
  params: Simplify<UnionToIntersection<Cs[number]["_meta"]["params"]>>
  bare: Cs[number]["_meta"]["bare"]
  agg: Cs[number]["_meta"]["agg"]
  nulls: Cs[number]["_meta"]["nulls"]
}

type AllConditionMeta<Cs extends readonly ConditionArg[]> = {
  tables: ConditionMeta<Cs[number]>["tables"]
  params: Simplify<UnionToIntersection<ConditionMeta<Cs[number]>["params"]>>
  bare: ConditionMeta<Cs[number]>["bare"]
  agg: ConditionMeta<Cs[number]>["agg"]
  nulls: ConditionMeta<Cs[number]>["nulls"]
}

function fold(op: "AND" | "OR", conditions: readonly unknown[]): any {
  const [first, ...rest] = conditions
  return rest.reduce<ExprNode>(
    (acc, cond) => new Logical(op, acc, cond as unknown as ExprNode),
    first as unknown as ExprNode
  )
}

export function and<const Cs extends readonly [ConditionArg, ...ConditionArg[]]>(
  ...conditions: { [I in keyof Cs]: CheckCondition<Cs[I]> }
): Expr<boolean | NullOf<Cs[number]["_type"]>, AllConditionMeta<Cs>, never> {
  return fold("AND", conditions)
}

export function or<const Cs extends readonly [ConditionArg, ...ConditionArg[]]>(
  ...conditions: { [I in keyof Cs]: CheckCondition<Cs[I]> }
): Expr<boolean | NullOf<Cs[number]["_type"]>, AllConditionMeta<Cs>, never> {
  return fold("OR", conditions)
}

export function not<C extends ConditionArg>(
  condition: CheckCondition<C>
): Expr<boolean | NullOf<C["_type"]>, ConditionMeta<C>, never> {
  return new Not(condition as unknown as ExprNode) as any
}

type NonEmptyRow<Q> =
  Q extends Subquery<infer Row>
    ? [keyof Row] extends [never]
      ? "A subquery used with exists() must select at least one column"
      : Q
    : Q

/** `EXISTS (subquery)`. */
export function exists<Q extends Subquery>(
  query: NonEmptyRow<Q>
): Expr<boolean, SubqueryMeta<Q>, never> {
  return new Exists(query as Exists["query"]) as any
}

/**
 * COALESCE would hide the un-flattened selection that `OutType` needs. (And the
 * obvious fallback, `[]`, is not sent as JSON by every driver.)
 */
type CheckCoalesce<E> = E extends { readonly _jsonShape: unknown }
  ? "coalesce() cannot take a jsonAgg(); select it as it is and replace null in JavaScript"
  : E

/**
 * `COALESCE(value, fallback)`. With a literal or parameter fallback the result
 * can no longer be NULL, and no outer join can make it so.
 */
export function coalesce<E extends AnyExpr, V extends Operand<E["_type"]>>(
  value: CheckCoalesce<E>,
  fallback: V
): Expr<
  NonNullable<E["_type"]> | OperandType<V>,
  WithNulls<
    Merge<E["_meta"], OperandMeta<V, E["_type"]>>,
    OperandMeta<V, E["_type"]>["nulls"]
  >,
  never
> {
  return new Coalesce([value as unknown as ExprNode, operand(fallback)]) as any
}

export function count(): Expr<number, AggMeta<NoMeta, never>, "count">
export function count<E extends AnyExpr>(
  expr: AggArg<E, unknown>
): Expr<number, AggMeta<E["_meta"], never>, "count">
export function count(expr?: AnyExpr): unknown {
  return new Aggregate("count", expr as ExprNode | undefined, computedNumber)
}

/**
 * `sum(expr)`. NULL when every input is NULL, and when there are no inputs at
 * all, so the result type only loses its `| null` in a grouped query over
 * columns that cannot themselves be NULL.
 *
 * Postgres sums `int8` as `numeric`. That is cast back to `int8`, so that a
 * `bigint` here has the arithmetic of one.
 */
export function sum<E extends AnyExpr>(
  expr: AggArg<E, number | bigint | null>
): Expr<E["_type"], AggMeta<E["_meta"], E["_meta"]["nulls"] | Ungrouped>, "sum"> {
  const type = computedFrom((expr as AnyExpr).sqlType)
  return new Aggregate(
    "sum",
    expr as ExprNode,
    type,
    type === t.bigint ? type : undefined
  ) as any
}

export function avg<E extends AnyExpr>(
  expr: AggArg<E, number | bigint | null>
): Expr<
  number | NullOf<E["_type"]>,
  AggMeta<E["_meta"], E["_meta"]["nulls"] | Ungrouped>,
  "avg"
> {
  return new Aggregate("avg", expr as ExprNode, computedNumber) as any
}

// The types `min()` and `max()` take are the ones Postgres has them for, which
// leaves out `bool` and `json`. Spelled out twice so that an error lists them.

export function min<E extends AnyExpr>(
  expr: AggArg<E, number | bigint | string | Date | null>
): Expr<E["_type"], AggMeta<E["_meta"], E["_meta"]["nulls"] | Ungrouped>, "min"> {
  return new Aggregate("min", expr as ExprNode, (expr as AnyExpr).sqlType) as any
}

export function max<E extends AnyExpr>(
  expr: AggArg<E, number | bigint | string | Date | null>
): Expr<E["_type"], AggMeta<E["_meta"], E["_meta"]["nulls"] | Ungrouped>, "max"> {
  return new Aggregate("max", expr as ExprNode, (expr as AnyExpr).sqlType) as any
}

/**
 * `json_agg(json_build_object(...))`: the rows of a group as an array of
 * objects, typed from the columns listed.
 */
export function jsonAgg<const N extends string, const C extends readonly Selectable[]>(
  name: N,
  cols: CheckJson<C>
): JsonAggregate<N, SelectionRecord<C>, AggMeta<SelectionMeta<C>, Ungrouped>> {
  return new JsonAggregate(name, expandSelection(cols as readonly unknown[])) as any
}

type RawValue = AnyExpr | string | number | boolean | bigint | Date | null

type RawMeta<V extends readonly RawValue[]> = AllMeta<{
  [I in keyof V]: V[I] extends AnyExpr ? V[I] : Expr<unknown, NoMeta, never>
}>

/**
 * An escape hatch for SQL the builder has no method for:
 *
 *     sql(t.text)`lower(${Pet.name})`.as("lowerName")
 *
 * Interpolated expressions keep being tracked (tables, parameters, grouping);
 * interpolated JavaScript values are bound as parameters. The text itself is
 * trusted, so never build it from user input.
 */
export function sql<T>(type: SqlType<NonNullable<T>>) {
  return <const V extends readonly RawValue[]>(
    strings: TemplateStringsArray,
    ...values: V
  ): Expr<T, RawMeta<V>, never> =>
    new RawSql(
      [...strings],
      values.map(v => operand(v) as ExprNode),
      type
    ) as any
}
