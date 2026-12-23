/**
 * SQL data types.
 *
 * In 2018 this library borrowed io-ts codecs (`t.number`, `t.string`) purely as
 * a way to say "this column is a number". Nothing ever ran them. These are the
 * native replacement: a descriptor knows its Postgres name and, when the driver
 * does not already hand back the TypeScript type we promise, how to get there.
 */
export interface SqlType<out T> {
  /** Postgres type name. Used by `cast()`. */
  readonly pgName: string
  /**
   * Converts the driver's value into `T`. Only present where drivers disagree
   * with the declared type: node-postgres returns `int8` as a string, PGlite
   * returns a number or a BigInt depending on size.
   */
  readonly decode?: (raw: unknown) => T
  /** Phantom carrier for `T`. Never set. */
  readonly _type?: T
}

/** The TypeScript type a `SqlType` produces. */
export type TypeOf<S> = S extends SqlType<infer T> ? T : never

function type<T>(pgName: string, decode?: (raw: unknown) => T): SqlType<T> {
  return decode ? { pgName, decode } : { pgName }
}

const toBigInt = (raw: unknown) => BigInt(raw as string | number | bigint)

/**
 * The built-in SQL types. Kept under the name `t` because that is what the
 * original table definitions imported io-ts as: `column(t.number, "id")`
 * becomes `column(t.int, "id")`.
 */
export const t = {
  int: type<number>("int4"),
  /** `int8`. Always a JS `bigint`, whatever the driver returns. */
  bigint: type<bigint>("int8", toBigInt),
  float: type<number>("float8"),
  /** Arbitrary precision, so it stays a string rather than losing digits to a double. */
  numeric: type<string>("numeric", String),
  text: type<string>("text"),
  bool: type<boolean>("bool"),
  uuid: type<string>("uuid"),
  date: type<Date>("date"),
  timestamp: type<Date>("timestamp"),
  timestamptz: type<Date>("timestamptz"),
  json: <T = unknown>() => type<T>("json"),
  jsonb: <T = unknown>() => type<T>("jsonb"),
} as const

/**
 * Types that only come out of aggregates: Postgres widens `count(*)` and
 * `sum(int4)` to `int8`, and `avg()` to `numeric`, but for those a JS number
 * is what people expect.
 */
export const widened = {
  int8AsNumber: type<number>("int8", Number),
  numericAsNumber: type<number>("numeric", Number),
  numericAsBigInt: type<bigint>("numeric", toBigInt),
} as const

/**
 * What a value of type `T` looks like after a round trip through `json_agg`.
 * JSON has no dates and no 64-bit integers, so they come back as strings and
 * numbers: the driver's type parsers never see inside a JSON document.
 */
export type Jsonify<T> = T extends Date
  ? string
  : T extends bigint
    ? number
    : T extends readonly (infer U)[]
      ? Jsonify<U>[]
      : T extends object
        ? { [K in keyof T]: Jsonify<T[K]> }
        : T

// ---------------------------------------------------------------------------
// Column definitions

/**
 * A column as declared inside `table({ columns })`.
 *
 * - `T` is the TypeScript type, including `null` once `.nullable()` is called.
 * - `PK` records `.primaryKey()`. GROUP BY uses it: grouping by a table's
 *   primary key makes every other column of that table selectable, exactly
 *   the functional-dependency rule Postgres applies.
 * - `Opt` records whether INSERT may leave the column out.
 */
export class ColumnDef<
  out T = unknown,
  out PK extends boolean = boolean,
  out Opt extends boolean = boolean,
> {
  declare readonly _type: T
  declare readonly _pk: PK
  declare readonly _opt: Opt

  readonly sqlType: SqlType<unknown>
  readonly dbName: string | undefined
  readonly isPrimaryKey: boolean
  readonly isNullable: boolean
  readonly isOptional: boolean

  constructor(
    sqlType: SqlType<unknown>,
    dbName: string | undefined,
    flags: { pk?: boolean; nullable?: boolean; optional?: boolean } = {}
  ) {
    this.sqlType = sqlType
    this.dbName = dbName
    this.isPrimaryKey = flags.pk ?? false
    this.isNullable = flags.nullable ?? false
    this.isOptional = flags.optional ?? false
  }

  private with(flags: {
    pk?: boolean
    nullable?: boolean
    optional?: boolean
  }): ColumnDef<any, any, any> {
    return new ColumnDef(this.sqlType, this.dbName, {
      pk: this.isPrimaryKey,
      nullable: this.isNullable,
      optional: this.isOptional,
      ...flags,
    })
  }

  /** The column may hold NULL. Its type gains `| null` and INSERT may omit it. */
  nullable(): ColumnDef<T | null, PK, true> {
    return this.with({ nullable: true, optional: true })
  }

  /** The column is the table's (single-column) primary key. */
  primaryKey(): ColumnDef<T, true, Opt> {
    return this.with({ pk: true })
  }

  /** The database fills the column in (DEFAULT, IDENTITY, serial), so INSERT may omit it. */
  hasDefault(): ColumnDef<T, PK, true> {
    return this.with({ optional: true })
  }
}

/**
 * Declares a column: `column(t.text, "first_name")`.
 *
 * `dbName` defaults to the property name the column is declared under.
 */
export function column<T>(
  sqlType: SqlType<T>,
  dbName?: string
): ColumnDef<T, false, false> {
  return new ColumnDef(sqlType, dbName)
}
