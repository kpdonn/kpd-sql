import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as tsql from "../../../src/index.ts"
import { PgPlugin } from "../../../src/index.ts"
import { database } from "../database.ts"
import { Customer, Order, OrderLine, Product } from "./tables.ts"

/**
 * Do the types and Postgres agree about what is wrong?
 *
 * Every query here is one the types reject. Each carries a `@ts-expect-error`,
 * so `tsc` fails if the types ever start accepting it, and each is then run
 * anyway, to check that Postgres refuses it too, with the SQLSTATE the type
 * error stands for. A type error that Postgres would not back up is a check
 * that is stricter than SQL; those are listed at the bottom, on purpose.
 */

let pool: PGlite
const db = tsql.init(PgPlugin.init({ query: (text, values) => pool.query(text, values) }))

beforeAll(async () => {
  pool = await database("shop/postgres-shop-init.sql")
})

afterAll(async () => {
  await pool.close()
})

type Runnable = { toSql(): string; execute(...args: never[]): Promise<unknown> }

const run = (query: Runnable) => (query.execute as () => Promise<unknown>).call(query)

function rejected(sqlState: string, name: string, build: () => Runnable) {
  it(`${sqlState} ${name}`, async () => {
    await expect(run(build())).rejects.toMatchObject({ code: sqlState })
  })
}

describe("grouping_error", () => {
  rejected("42803", "a selected column that is neither grouped nor aggregated", () =>
    db
      .from(Order)
      .groupBy([Order.customerId])
      // @ts-expect-error Column "order.note" must appear in groupBy() or be used in an aggregate function
      .columns([Order.customerId, Order.note])
  )

  rejected("42803", "a bare column next to an aggregate, with no GROUP BY at all", () =>
    // @ts-expect-error Column "order.id" must appear in groupBy() or be used in an aggregate function
    db.from(Order).columns([Order.id, tsql.count()])
  )

  rejected("42803", "having() on an ungrouped column", () =>
    db
      .from(Order)
      .groupBy([Order.customerId])
      // @ts-expect-error Column "order.note" must appear in groupBy() or be used in an aggregate function
      .having(Order.note.isNotNull)
      .columns([Order.customerId])
  )

  rejected("42803", "orderBy() on an ungrouped column", () =>
    db
      .from(Order)
      .groupBy([Order.customerId])
      .columns([Order.customerId])
      // @ts-expect-error Column "order.placedOn" must appear in groupBy() or be used in an aggregate function
      .orderBy([Order.placedOn])
  )

  rejected(
    "42803",
    "grouping by a primary key does not cover another table's columns",
    () =>
      db
        .from(Customer.join(Order, Order.customerId.eq(Customer.id)))
        .groupBy([Customer.id])
        // @ts-expect-error Column "order.note" must appear in groupBy() or be used in an aggregate function
        .columns([Customer.name, Order.note])
  )

  rejected("42803", "an aggregate in where()", () =>
    db
      .from(Order)
      .columns([Order.id])
      // @ts-expect-error Aggregate functions are not allowed in where(); use having()
      .where(tsql.count().gt(1))
  )

  rejected("42803", "an aggregate in a join condition", () =>
    db
      // @ts-expect-error Aggregate functions are not allowed in a join condition
      .from(Customer.join(Order, tsql.count().eq(Order.id)))
      .columns([Customer.id])
  )

  rejected("42803", "an aggregate inside an aggregate", () =>
    // @ts-expect-error Aggregate function calls cannot be nested
    db.from(Order).columns([tsql.sum(tsql.count())])
  )

  rejected("42803", "an aggregate in returning()", () =>
    db
      .update(Product)
      .set({ stock: 1 })
      .allRows()
      // @ts-expect-error Aggregate functions are not allowed in returning()
      .returning([tsql.count()])
  )
})

describe("undefined_table, duplicate_alias", () => {
  rejected("42P01", "a column of a table that is not in FROM", () =>
    // @ts-expect-error Table "customer" is not in the FROM clause
    db.from(Order).columns([Order.id, Customer.name])
  )

  rejected("42P01", "where() on a table that is not in FROM", () =>
    db
      .from(Order)
      .columns([Order.id])
      // @ts-expect-error Table "customer" is not in the FROM clause
      .where(Customer.vip.eq(true))
  )

  rejected("42P01", "a join condition that reaches outside the join", () =>
    db
      // @ts-expect-error Table "product" is not part of this join
      .from(Customer.join(Order, Order.customerId.eq(Product.id)))
      .columns([Customer.id])
  )

  rejected("42P01", "an aliased table referred to by its original name", () => {
    const o = Order.as("o")
    // @ts-expect-error Table "order" is not in the FROM clause
    return db.from(o).columns([Order.id])
  })

  rejected("42P01", "an UPDATE whose where() reads another table", () =>
    db
      .update(Product)
      .set({ stock: 1 })
      // @ts-expect-error Table "order_line" is not the table being modified
      .where(OrderLine.quantity.eq(1))
  )

  rejected("42712", "the same table twice in FROM without an alias", () =>
    db
      // @ts-expect-error Table "customer" is already part of this FROM clause
      .from(Customer.join(Customer, Customer.referredBy.eq(Customer.id)))
      .columns([Customer.id])
  )

  rejected("42712", "two CTEs with one name", () =>
    db
      .with("orders", db.from(Order).columns([Order.id]))
      // @ts-expect-error This query already has a with() named "orders"
      .with("orders", db.from(Order).columns([Order.id]))
      .select()
      .from(Customer)
      .columns([Customer.id])
  )
})

describe("undefined_function, datatype_mismatch", () => {
  rejected("42883", "comparing text with an integer column", () =>
    db
      .from(Customer.join(Order, Order.customerId.eq(Customer.id)))
      .columns([Customer.id])
      // @ts-expect-error Column<"order", "id", number…> is not an Operand<string>
      .where(Customer.name.eq(Order.id))
  )

  rejected("42883", "sum() of text", () =>
    // @ts-expect-error a text column is not an Expr<number | bigint | null, …>
    db.from(Product).columns([tsql.sum(Product.name)])
  )

  rejected("42883", "min() of a boolean", () =>
    // @ts-expect-error a boolean column is not an Expr<string | number | bigint | Date | null, …>
    db.from(Customer).columns([tsql.min(Customer.vip)])
  )

  rejected("42883", "max() of a JSON document", () =>
    // @ts-expect-error a jsonb column is not an Expr<string | number | bigint | Date | null, …>
    db.from(Customer).columns([tsql.max(Customer.prefs)])
  )

  rejected("42883", "like() on an integer", () =>
    db
      .from(Customer)
      .columns([Customer.name])
      // @ts-expect-error like() needs `this` to be text
      .where(Customer.id.like("1%"))
  )

  rejected("42883", "arithmetic on text", () =>
    // @ts-expect-error plus() needs `this` to be numeric
    db.from(Customer).columns([Customer.name.plus(1).as("more")])
  )

  rejected("42601", "in() with a subquery that selects two columns", () =>
    db
      .from(Customer)
      .columns([Customer.id])
      // @ts-expect-error A subquery used with in() must select exactly one column
      .where(Customer.id.in(db.from(Order).columns([Order.id, Order.customerId])))
  )

  rejected("42883", "in() with a subquery of another type", () =>
    db
      .from(Customer)
      .columns([Customer.id])
      // @ts-expect-error The subquery's column type does not match the left-hand side of in()
      .where(Customer.id.in(db.from(Order).columns([Order.note])))
  )

  rejected("22P02", "a value of the wrong type for its parameter", () => {
    const query = db
      .from(Product)
      .columns([Product.id])
      .where(Product.stock.gt(tsql.param("min")))
    return {
      toSql: () => query.toSql(),
      // @ts-expect-error Type 'string' is not assignable to type 'number'
      execute: () => query.execute({ min: "plenty" }),
    }
  })
})

describe("invalid_column_reference", () => {
  rejected("42P10", "SELECT DISTINCT ordered by a column it does not select", () =>
    db
      .from(Order)
      .columns([Order.customerId])
      .distinct()
      // @ts-expect-error SELECT DISTINCT can only be ordered by columns in its select list
      .orderBy([Order.placedOn])
  )

  rejected(
    "42P10",
    "SELECT DISTINCT ordered by an expression over a selected column",
    () =>
      db
        .from(Product)
        .columns([Product.stock])
        .distinct()
        // @ts-expect-error SELECT DISTINCT can only be ordered by columns in its select list
        .orderBy([Product.stock.times(2)])
  )
})

describe("not_null_violation", () => {
  rejected("23502", "an INSERT that leaves out a required column", () =>
    // @ts-expect-error Property 'price' is missing
    db.insertInto(Product).values({ sku: "A", name: "a" })
  )

  rejected("23502", "NULL written into a NOT NULL column", () =>
    // @ts-expect-error Type 'null' is not assignable
    db.update(Product).set({ stock: null }).allRows()
  )
})

describe("where the types are stricter than Postgres, deliberately", () => {
  it("two output columns with one name: legal SQL, but the row object could only hold one", async () => {
    const query = db
      .from(Order.join(Customer, Order.customerId.eq(Customer.id)))
      // @ts-expect-error Duplicate output column "id"
      .columns([Order.id, Customer.id])
    expect(await run(query)).toHaveLength(5)
  })

  it("UPDATE and DELETE without a where(): legal SQL, rarely what was meant", () => {
    const update = db.update(Product).set({ stock: 1 })
    // @ts-expect-error Property 'execute' does not exist until where() or allRows() is called
    update.execute
    // Only the types hold it back: the statement itself is complete.
    expect((update as unknown as Runnable).toSql()).not.toContain("WHERE")
  })
})
