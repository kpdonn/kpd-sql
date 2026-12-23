/**
 * Mistakes in INSERT, UPDATE and DELETE, each with the error it should get.
 * `typings-tests/__errors__/write.expect-errors.txt` has the full compiler output.
 */
import * as tsql from "../src/index.ts"
import { Customer, Order, OrderLine, Product } from "../test/pg/shop/tables.ts"

declare const db: tsql.Db

async function insert() {
  // `price` is NOT NULL and has no default.
  // expect: Property 'price' is missing
  db.insertInto(Product).values({ sku: "A", name: "a" })

  // expect: Type 'number' is not assignable to type 'string | Param<string> | ValueExpr<string, never>'
  db.insertInto(Product).values({ sku: "A", name: "a", price: 1 })

  // expect: This table has no column "colour"
  db.insertInto(Product).values({ sku: "A", name: "a", price: "1", colour: "red" })

  // `stock` is NOT NULL, even though it may be left out.
  // expect: Type 'null' is not assignable to type 'number | Param<string> | ValueExpr<number, never>'
  db.insertInto(Product).values({ sku: "A", name: "a", price: "1", stock: null })

  // An INSERT has no existing row to read from.
  // expect: Type 'Column<"product", "stock", number, false, "stock">' is not assignable to type 'number | Param<string> | ValueExpr<number, never>'
  db.insertInto(Product).values({ sku: "A", name: "a", price: "1", stock: Product.stock })

  // No values() yet, so there is nothing to run.
  // expect: Property 'execute' does not exist
  db.insertInto(Product).execute()

  const insert = db
    .insertInto(Product)
    .values({ sku: tsql.param("sku"), name: "a", price: "1" })

  // The parameter takes the type of the column it is written into.
  // expect: Type 'number' is not assignable to type 'string'
  insert.execute({ sku: 1 })

  // expect: Table "customer" is not the table being modified
  insert.returning([Customer.id])

  // expect: Duplicate output column "id"
  insert.returning([Product.id, Product.id])

  // Without returning(), the result is a row count.
  // expect: Property 'length' does not exist on type 'number'
  ;(await insert.execute({ sku: "A" })).length
}

async function update() {
  // expect: Property 'execute' does not exist
  db.update(Product).set({ stock: 1 }).execute()

  // expect: Property 'where' does not exist
  db.update(Product).where(Product.id.eq(1))

  // expect: Type 'string' is not assignable to type 'number | Param<string> | ValueExpr<number, "product">'
  db.update(Product).set({ stock: "many" })

  // expect: This table has no column "colour"
  db.update(Product).set({ stock: 1, colour: "red" })

  // expect: 'colour' does not exist in type
  db.update(Product).set({ colour: "red" })

  // expect: Type 'Column<"order_line", "quantity", number, false, "quantity">' is not assignable to type 'number | Param<string> | ValueExpr<number, "product">'
  db.update(Product).set({ stock: OrderLine.quantity })

  // expect: Table "order" is not the table being modified
  db.update(Product).set({ stock: 1 }).where(Order.id.eq(1))

  // expect: Aggregate functions are not allowed in where()
  db.update(Product).set({ stock: 1 }).where(tsql.count().gt(1))

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.update(Product).set({ stock: 1 }).where(Product.id.eq(1).not)

  // expect: is not assignable to type 'boolean | Param<string> | ValueExpr<boolean, "customer">'
  db.update(Customer).set({ vip: Customer.vip.not })

  // An aliased target is known by its alias only.
  const p = Product.as("p")
  // expect: Table "product" is not the table being modified
  db.update(p).set({ stock: 1 }).where(Product.id.eq(1))

  // expect: Aggregate functions are not allowed in returning()
  db.update(Product).set({ stock: 1 }).allRows().returning([tsql.count()])

  const restock = db
    .update(Product)
    .set({ stock: Product.stock.plus(tsql.param("delivered")) })
    .where(Product.sku.eq(tsql.param("sku")))

  // expect: Property 'sku' is missing in type '{ delivered: number; }' but required in type '{ delivered: number; sku: string; }'
  restock.execute({ delivered: 1 })
}

async function remove() {
  // expect: Property 'execute' does not exist
  db.deleteFrom(Product).execute()

  // expect: Table "order" is not the table being modified
  db.deleteFrom(Product).where(Order.id.eq(1))

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.deleteFrom(OrderLine).where(OrderLine.orderId.eq(1).not)

  const rows = await db
    .deleteFrom(Order)
    .where(Order.id.eq(1))
    .returning([Order.note])
    .execute()

  // expect: Type 'string | null' is not assignable to type 'string'
  const note: string = rows[0]!.note
}

async function targets() {
  const { recent } = db.with("recent", db.from(Order).columns([Order.id])).table

  // expect: "recent" is a query, not a table, so it cannot be written to
  db.insertInto(recent).values({ id: 1 })

  // expect: "recent" is a query, not a table, so it cannot be written to
  db.update(recent).set({ id: 1 }).where(recent.id.eq(2))

  // expect: "derived" is a query, not a table, so it cannot be written to
  db.deleteFrom(db.from(Order).columns([Order.id]).as("derived")).allRows()
}
