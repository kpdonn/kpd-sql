import type { GroupBy, SelectNode, WithClause } from "./builder.ts"
import type { DeleteNode, InsertNode, UpdateNode } from "./dml.ts"
import type { ColumnDeclaration, ExprNode, Ordering, Param } from "./expr.ts"
import type { CompiledQuery, QueryResult, Slot, SqlPlugin, Statement } from "./plugin.ts"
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
    const text = printer.print(statement)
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
  | InsertNode
  | UpdateNode
  | DeleteNode

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`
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

  print(it: SqlPart): string {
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
        return `${this.print(it.left)} ${it.op} ${this.print(it.right)}`
      case "in":
        return `${this.print(it.left)} = ANY (${this.print(it.right as SqlPart)})`
      case "between":
        return `${this.print(it.target)} BETWEEN ${this.print(it.low)} AND ${this.print(it.high)}`
      case "nullCheck":
        return `${this.print(it.target)} IS ${it.isNullCheck ? "NULL" : "NOT NULL"}`
      case "exists":
        return `EXISTS (${this.print(it.query as SelectNode)})`
      case "arithmetic":
        return `(${this.print(it.left)} ${it.op} ${this.print(it.right)})`
      case "cast":
        return `CAST(${this.print(it.target)} AS ${it.to.pgName})`
      case "coalesce":
        return `COALESCE(${this.list(it.args)})`
      case "rawSql":
        // Parenthesised, so the fragment keeps its meaning whatever operator it lands next to.
        return `(${it.strings
          .map((chunk, i) => {
            const value = it.values[i]
            return value ? chunk + this.print(value) : chunk
          })
          .join("")})`
      case "aggregate":
        return `${it.funcName}(${it.arg ? this.print(it.arg) : "*"})`
      case "jsonAggregate":
        return `${it.funcName}(json_build_object(${it._aggColumns
          .map(x => `${text(x.col._name)}, ${this.print(x.col)}`)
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
      case "insert":
        return this.insert(it)
      case "update":
        return this.update(it)
      case "delete":
        return this.delete(it)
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
