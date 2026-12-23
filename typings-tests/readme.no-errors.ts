/**
 * The code in README.md, so that it cannot drift from the library. When a
 * snippet here has to change, the README has to change with it.
 */
import { expectTypeOf } from "vitest"
import {
  column,
  count,
  exists,
  init,
  jsonAgg,
  param,
  PgPlugin,
  sql,
  sum,
  t,
  table,
} from "../src/index.ts"
import type { Queryable } from "../src/index.ts"
import { Customer, Order, OrderLine, Product } from "../test/pg/shop/tables.ts"

declare const pool: Queryable

// -- A taste ------------------------------------------------------------------

const Author = table({
  name: "author",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    name: column(t.text),
    country: column(t.text).nullable(),
  },
})

const Book = table({
  name: "book",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    authorId: column(t.int, "author_id"),
    title: column(t.text),
    published: column(t.int),
    copiesSold: column(t.bigint, "copies_sold").hasDefault(),
  },
})

const db = init(PgPlugin.init(pool)) // a pg Pool or Client, or a PGlite instance

export async function taste() {
  const catalogue = await db
    .from(Author.leftJoin(Book, Book.authorId.eq(Author.id)))
    .groupBy([Author.id])
    .columns([
      Author.name,
      Author.country,
      count(Book.id).as("books"),
      sum(Book.copiesSold).as("sold"),
      jsonAgg("titles", [Book.title, Book.published]),
    ])
    .orderBy([Author.name])
    .execute()

  expectTypeOf(catalogue).toEqualTypeOf<
    {
      name: string
      country: string | null // declared nullable
      books: number // count() is never NULL
      sold: bigint | null // an int8 sum; NULL for an author with no books
      titles: { title: string | null; published: number | null }[] // left-joined
    }[]
  >()

  db.from(Author.leftJoin(Book, Book.authorId.eq(Author.id)))
    .groupBy([Author.country])
    // @ts-expect-error Column "author.name" must appear in groupBy() or be used in an aggregate function

    .columns([Author.name, Author.country, count(Book.id).as("books")])
}

// -- The rest of the API, briefly ---------------------------------------------

export async function rest() {
  // Parameters. Each name becomes a required key of execute(), with the type
  // of whatever it was compared with or written to.
  const query = db
    .from(Product)
    .columns([Product.sku])
    .where(Product.stock.gte(param("min")).and(Product.name.ilike(param("pattern"))))
  await query.execute({ min: 3, pattern: "%board%" })

  // Self-joins through aliases.
  const Referrer = Customer.as("referrer")
  db.from(Customer.leftJoin(Referrer, Customer.referredBy.eq(Referrer.id))).columns([
    Customer.name,
    Referrer.name.as("referrer"),
  ])

  // Correlated subqueries. `sq` is a builder that can see the outer tables.
  db.from(Customer)
    .columns([Customer.name])
    .where(sq =>
      exists(sq.from(Order).columns([Order.id]).where(Order.customerId.eq(Customer.id)))
    )

  // A query as a table: in FROM with .as(), or shared with with().
  const perOrder = db
    .from(OrderLine)
    .groupBy([OrderLine.orderId])
    .columns([OrderLine.orderId, sum(OrderLine.quantity).as("items")])
    .as("perOrder")
  db.from(Order.join(perOrder, perOrder.orderId.eq(Order.id))).columns([
    Order.id,
    perOrder.items,
  ])

  // Writes. Without returning(), execute() resolves to the affected row count.
  await db
    .insertInto(Product)
    .values({ sku: "KB-02", name: "Keyboard", price: "89.50" })
    .execute()
  await db
    .update(Product)
    .set({ stock: Product.stock.plus(param("delivered")) })
    .where(Product.sku.eq("KB-02"))
    .returning([Product.stock])
    .execute({ delivered: 10 })
  await db.deleteFrom(Product).where(Product.stock.eq(0)).execute()

  // The escape hatch: raw SQL with a declared result type. Interpolated
  // expressions are printed, interpolated values are bound.
  sql(t.text)`upper(${Product.sku}) || ${"!"}`.as("shout")
}
