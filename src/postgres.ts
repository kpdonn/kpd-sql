import type { GroupBy, SelectNode, WithClause } from "./builder.ts"
import type { DeleteNode, InsertNode, UpdateNode } from "./dml.ts"
import { Expr, isSqlPart } from "./expr.ts"
import type { ColumnDeclaration, ExprNode, Ordering, Param } from "./expr.ts"
import type { CompiledQuery, QueryResult, Slot, SqlPlugin, Statement } from "./plugin.ts"
import { t } from "./sql-types.ts"
import type { FromNode } from "./table.ts"

/**
 * The slice of a Postgres client this plugin needs. A `pg` `Pool` or `Client`
 * fits, and so does a PGlite instance.
 */
export interface Queryable {
  query(
    text: string,
    values?: any[]
  ): Promise<{ rows: any[]; rowCount?: number | null; affectedRows?: number }>
}

export class PgPlugin implements SqlPlugin {
  private readonly db: Queryable

  static init(db: Queryable): PgPlugin {
    return new PgPlugin(db)
  }

  private constructor(db: Queryable) {
    this.db = db
  }

  compile(statement: Statement): CompiledQuery {
    const printer = new Printer()
    const text = printer.statement(statement)
    const outputs =
      statement.sqlKind === "selectStatement"
        ? statement.state.selColumns
        : (statement.returning ?? [])
    const decoders = outputs.flatMap(({ col }) =>
      col.sqlType?.decode ? [[col._name, col.sqlType.decode] as const] : []
    )
    return { text, slots: printer.slots, decoders }
  }

  async run(text: string, values: readonly unknown[]): Promise<QueryResult> {
    const result = await this.db.query(text, [...values])
    return {
      rows: result.rows,
      rowCount: result.rowCount ?? result.affectedRows ?? result.rows.length,
    }
  }
}

type SqlPart =
  | ExprNode
  | Param
  | ColumnDeclaration
  | Ordering
  | FromNode
  | WithClause
  | GroupBy
  | SelectNode

const maxNameBytes = 63
const utf8 = new TextEncoder()

function ident(name: string): string {
  // Postgres would cut it short, and the column would come back under another name.
  if (utf8.encode(name).length > maxNameBytes) {
    throw new Error(
      `"${name}" is too long for a name: Postgres keeps only the first ${maxNameBytes} bytes`
    )
  }
  return `"${name.replaceAll('"', '""')}"`
}

/** For error messages. Leaves the value out, since it may be somebody's data. */
const describe = (it: unknown) =>
  isSqlPart(it) ? it.sqlKind : it === null ? "null" : typeof it

const text = (value: string) => `'${value.replaceAll("'", "''")}'`

class Printer {
  readonly slots: Slot[] = []
  private readonly paramNumbers = new Map<string, number>()

  /** Every JavaScript value becomes a placeholder; nothing is ever spliced into the SQL. */
  private bindValue(value: unknown): string {
    this.slots.push({ value })
    return `$${this.slots.length}`
  }

  /** A named parameter keeps one number however often it appears. */
  private bindParam(name: string): string {
    let n = this.paramNumbers.get(name)
    if (n === undefined) {
      this.slots.push({ param: name })
      n = this.slots.length
      this.paramNumbers.set(name, n)
    }
    return `$${n}`
  }

  private list(parts: readonly SqlPart[], separator = ", "): string {
    return parts.map(part => this.print(part)).join(separator)
  }

  /**
   * Prints an operand of a comparison, IN, BETWEEN, IS NULL or arithmetic.
   * One that is itself a condition is parenthesised: `a = b > c` is a syntax
   * error, and `a AND b = c` means something else.
   */
  private operand(it: SqlPart): string {
    switch (it.sqlKind) {
      case "comparison":
      case "in":
      case "between":
      case "nullCheck":
      case "not":
      case "logical":
        return `(${this.print(it)})`
      default:
        return this.print(it)
    }
  }

  /** A field of a `json_build_object`. JSON would turn a numeric into a double. */
  private jsonField(col: ExprNode): string {
    const value = this.print(col)
    return col.sqlType === t.numeric ? `CAST(${value} AS text)` : value
  }

  statement(it: Statement): string {
    switch (it.sqlKind) {
      case "selectStatement":
        return this.print(it)
      case "insert":
        return this.insert(it)
      case "update":
        return this.update(it)
      case "delete":
        return this.delete(it)
    }
  }

  private print(it: SqlPart): string {
    // The types rule both of these out. If they were bypassed, stop here: the
    // first would put a caller's data into the SQL, and the second would run
    // the query without the negation it was written with.
    if (!isSqlPart(it)) {
      throw new Error(`This is not a SQL expression: ${describe(it)}`)
    }
    if (it instanceof Expr && Expr.hasPendingNot(it)) {
      throw new Error(
        "Nothing follows .not: put a comparison after it, as in x.not.eq(y), or negate a whole condition with not(condition)"
      )
    }
    switch (it.sqlKind) {
      case "join":
        return `( ${this.print(it.left)} ${it.joinType} ${this.print(it.right)} ON ${this.print(it.onCondition)} )`
      case "table": {
        const source =
          it._source.kind === "derived"
            ? `(${this.print(it._source.query as SelectNode)})`
            : ident(it._table)
        return it._source.kind !== "derived" && it._table === it._tableAs
          ? source
          : `${source} ${ident(it._tableAs)}`
      }
      case "literal":
        return it.sqlType
          ? `CAST(${this.bindValue(it.value)} AS ${it.sqlType.pgName})`
          : this.bindValue(it.value)
      case "param":
        return this.bindParam(it.name)
      case "typedParam":
        return `CAST(${this.bindParam(it.param.name)} AS ${it.sqlType!.pgName})`
      case "not":
        return `NOT (${this.print(it.target)})`
      case "logical":
        return `(${this.print(it.left)}) ${it.op} (${this.print(it.right)})`
      case "column":
        return `${ident(it._tableAs)}.${ident(it.dbName)}`
      case "columnDeclaration":
        return `${this.print(it.col)} as ${ident(it.col._name)}`
      case "comparison":
        return `${this.operand(it.left)} ${it.op} ${this.operand(it.right)}`
      case "in":
        return `${this.operand(it.left)} = ANY (${this.print(it.right as SqlPart)})`
      case "between":
        return `${this.operand(it.target)} BETWEEN ${this.operand(it.low)} AND ${this.operand(it.high)}`
      case "nullCheck":
        return `${this.operand(it.target)} IS ${it.isNullCheck ? "NULL" : "NOT NULL"}`
      case "exists":
        return `EXISTS (${this.print(it.query as SelectNode)})`
      case "arithmetic":
        return `(${this.operand(it.left)} ${it.op} ${this.operand(it.right)})`
      case "cast":
        return `CAST(${this.print(it.target)} AS ${it.to.pgName})`
      case "coalesce":
        return `COALESCE(${this.list(it.args)})`
      case "rawSql":
        // Parenthesised, so the fragment keeps its meaning whatever operator it
        // lands next to, and for the same reason so is a condition placed in it.
        return `(${it.strings
          .map((chunk, i) => {
            const value = it.values[i]
            return value ? chunk + this.operand(value) : chunk
          })
          .join("")})`
      case "aggregate": {
        const call = `${it.funcName}(${it.arg ? this.print(it.arg) : "*"})`
        return it.castTo ? `CAST(${call} AS ${it.castTo.pgName})` : call
      }
      case "jsonAggregate":
        return `${it.funcName}(json_build_object(${it._aggColumns
          .map(x => `${text(x.col._name)}, ${this.jsonField(x.col)}`)
          .join(", ")}))`
      case "groupBy":
        return this.list(it.columns)
      case "ordering":
        return [
          this.print(it.expr as ExprNode),
          it.direction,
          it.nulls && `NULLS ${it.nulls}`,
        ]
          .filter(Boolean)
          .join(" ")
      case "withClause":
        return `${ident(it.alias)} AS (${this.print(it.withQuery)})`
      case "selectStatement":
        return this.select(it)
      default:
        throw new Error(`This cannot be printed here: ${describe(it)}`)
    }
  }

  private select({ state }: SelectNode): string {
    if (!state.selFrom) throw new Error("A query needs from() before it can be printed")
    return [
      state.selWith.length > 0 ? `WITH ${this.list(state.selWith)}` : "",
      state.selDistinct ? "SELECT DISTINCT" : "SELECT",
      this.list(state.selColumns, ",\n"),
      "FROM",
      this.print(state.selFrom),
      state.selWhere ? `WHERE ${this.print(state.selWhere)}` : "",
      state.selGroupBy ? `GROUP BY ${this.print(state.selGroupBy)}` : "",
      state.selHaving ? `HAVING ${this.print(state.selHaving)}` : "",
      state.selOrderBy.length > 0 ? `ORDER BY ${this.list(state.selOrderBy)}` : "",
      state.selLimit ? `LIMIT ${this.print(state.selLimit)}` : "",
      state.selOffset ? `OFFSET ${this.print(state.selOffset)}` : "",
    ]
      .filter(line => line.length > 0)
      .join("\n")
  }

  private target(table: InsertNode["table"], as: string): string {
    return table._table === table._tableAs
      ? ident(table._table)
      : `${ident(table._table)}${as}${ident(table._tableAs)}`
  }

  private returning(cols: readonly ColumnDeclaration[] | undefined): string {
    return cols ? `RETURNING\n${this.list(cols, ",\n")}` : ""
  }

  private insert(it: InsertNode): string {
    const rows = it.rows.map(
      row => `(${row.map(value => (value ? this.print(value) : "DEFAULT")).join(", ")})`
    )
    return [
      `INSERT INTO ${this.target(it.table, " AS ")}`,
      it.columns.length > 0
        ? `(${it.columns.map(col => ident(col.dbName)).join(", ")})\nVALUES\n${rows.join(",\n")}`
        : "DEFAULT VALUES",
      this.returning(it.returning),
    ]
      .filter(line => line.length > 0)
      .join("\n")
  }

  private update(it: UpdateNode): string {
    return [
      `UPDATE ${this.target(it.table, " ")}`,
      `SET ${it.assignments
        .map(([col, value]) => `${ident(col.dbName)} = ${this.print(value)}`)
        .join(", ")}`,
      it.where ? `WHERE ${this.print(it.where)}` : "",
      this.returning(it.returning),
    ]
      .filter(line => line.length > 0)
      .join("\n")
  }

  private delete(it: DeleteNode): string {
    return [
      `DELETE FROM ${this.target(it.table, " ")}`,
      it.where ? `WHERE ${this.print(it.where)}` : "",
      this.returning(it.returning),
    ]
      .filter(line => line.length > 0)
      .join("\n")
  }
}
