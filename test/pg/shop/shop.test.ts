import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest"
import * as tsql from "../../../src/index.ts"
import { PgPlugin, t } from "../../../src/index.ts"
import { database } from "../database.ts"
import { Customer, Order, OrderLine, Product } from "./tables.ts"

/**
 * Everything the 2018 library did not have. Each test pins down three things
 * about one query: the SQL it prints, the rows Postgres returns for it, and
 * (through `expectTypeOf`, checked by `tsc`) that the row type inferred for it
 * describes those rows exactly.
 */

let pool: PGlite
const db = tsql.init(PgPlugin.init({ query: (text, values) => pool.query(text, values) }))

beforeAll(async () => {
  pool = await database("shop/postgres-shop-init.sql")
})

afterAll(async () => {
  await pool.close()
})

describe("ordering and paging", () => {
  it("orderBy, limit and a parameterised offset", async () => {
    const query = db
      .from(Product)
      .columns([Product.name, Product.stock])
      .orderBy([Product.stock.desc, Product.name])
      .limit(2)
      .offset(tsql.param("skip"))

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "product"."name" as "name",
      "product"."stock" as "stock"
      FROM
      "product"
      ORDER BY "product"."stock" DESC, "product"."name" ASC
      LIMIT $1
      OFFSET $2"
    `)

    const rows = await query.execute({ skip: 1 })
    expectTypeOf(rows).toEqualTypeOf<{ name: string; stock: number }[]>()
    expect(rows).toEqual([
      { name: "Mouse", stock: 40 },
      { name: "Keyboard", stock: 12 },
    ])
  })

  it("nulls first / nulls last", async () => {
    const query = db
      .from(Product)
      .columns([Product.sku])
      .orderBy([Product.weightMg.desc.nullsLast])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "product"."sku" as "sku"
      FROM
      "product"
      ORDER BY "product"."weight_mg" DESC NULLS LAST"
    `)
    expect((await query.execute()).map(row => row.sku)).toEqual([
      "MN-03",
      "KB-01",
      "HS-05",
      "MS-02",
      "CB-04",
    ])
  })

  it("distinct", async () => {
    const query = db
      .from(Order)
      .columns([Order.customerId])
      .distinct()
      .orderBy([Order.customerId])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT DISTINCT
      "order"."customer_id" as "customerId"
      FROM
      "order"
      ORDER BY "order"."customer_id" ASC"
    `)
    expect(await query.execute()).toEqual([
      { customerId: 1 },
      { customerId: 2 },
      { customerId: 3 },
      { customerId: 4 },
    ])
  })
})

describe("joins", () => {
  it("joins a table to itself through an alias", async () => {
    const Referrer = Customer.as("referrer")
    const query = db
      .from(Customer.leftJoin(Referrer, Customer.referredBy.eq(Referrer.id)))
      .columns([
        Customer.name,
        Referrer.name.as("referrer"),
        Referrer.id.isNull.as("organic"),
        tsql.coalesce(Referrer.name, "nobody").as("thanks"),
      ])
      .orderBy([Customer.id])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "customer"."name" as "name",
      "referrer"."name" as "referrer",
      "referrer"."id" IS NULL as "organic",
      COALESCE("referrer"."name", $1) as "thanks"
      FROM
      ( "customer" LEFT JOIN "customer" "referrer" ON "customer"."referred_by" = "referrer"."id" )
      ORDER BY "customer"."id" ASC"
    `)

    const rows = await query.execute()
    // `referrer` is nullable because of the left join. `organic` and `thanks`
    // read the same nullable table but cannot themselves be NULL.
    expectTypeOf(rows).toEqualTypeOf<
      { name: string; referrer: string | null; organic: boolean; thanks: string }[]
    >()
    expect(rows).toEqual([
      { name: "Ada", referrer: null, organic: true, thanks: "nobody" },
      { name: "Brook", referrer: "Ada", organic: false, thanks: "Ada" },
      { name: "Casey", referrer: "Ada", organic: false, thanks: "Ada" },
      { name: "Devon", referrer: "Brook", organic: false, thanks: "Brook" },
      { name: "Emery", referrer: null, organic: true, thanks: "nobody" },
    ])
  })

  it("right join makes the left side nullable", async () => {
    const query = db
      .from(Order.rightJoin(Customer, Order.customerId.eq(Customer.id)))
      .columns([Customer.name, Order.id.as("orderId")])
      .where(Customer.id.in(tsql.param("ids")))
      .orderBy([Customer.id, Order.id])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "customer"."name" as "name",
      "order"."id" as "orderId"
      FROM
      ( "order" RIGHT JOIN "customer" ON "order"."customer_id" = "customer"."id" )
      WHERE "customer"."id" = ANY ($1)
      ORDER BY "customer"."id" ASC, "order"."id" ASC"
    `)

    const rows = await query.execute({ ids: [4, 5] })
    expectTypeOf(rows).toEqualTypeOf<{ name: string; orderId: number | null }[]>()
    expect(rows).toEqual([
      { name: "Devon", orderId: 5 },
      { name: "Emery", orderId: null },
    ])
  })

  it("full join makes both sides nullable", async () => {
    const query = db
      .from(Customer.fullJoin(Order, Order.customerId.eq(Customer.id)))
      .columns([Customer.name, Order.placedOn])
      .where(tsql.or(Order.id.isNull, Customer.vip.eq(true)))
      .orderBy([Customer.id, Order.id])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "customer"."name" as "name",
      "order"."placed_on" as "placedOn"
      FROM
      ( "customer" FULL JOIN "order" ON "order"."customer_id" = "customer"."id" )
      WHERE ("order"."id" IS NULL) OR ("customer"."vip" = $1)
      ORDER BY "customer"."id" ASC, "order"."id" ASC"
    `)

    const rows = await query.execute()
    expectTypeOf(rows).toEqualTypeOf<{ name: string | null; placedOn: Date | null }[]>()
    expect(rows.map(row => [row.name, row.placedOn?.toISOString().slice(0, 10)])).toEqual(
      [
        ["Ada", "2024-04-01"],
        ["Ada", "2024-08-15"],
        ["Devon", "2025-02-14"],
        ["Emery", undefined],
      ]
    )
  })
})

describe("grouping", () => {
  const lines = Customer.join(Order, Order.customerId.eq(Customer.id)).join(
    OrderLine,
    OrderLine.orderId.eq(Order.id)
  )

  it("having, and ordering by an aggregate", async () => {
    const items = tsql.sum(OrderLine.quantity)
    const query = db
      .from(lines)
      .groupBy([Customer.id])
      .having(items.gt(tsql.param("moreThan")))
      .columns([Customer.name, items.as("items"), tsql.count().as("lines")])
      .orderBy([items.desc])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "customer"."name" as "name",
      sum("order_line"."quantity") as "items",
      count(*) as "lines"
      FROM
      ( ( "customer" JOIN "order" ON "order"."customer_id" = "customer"."id" ) JOIN "order_line" ON "order_line"."order_id" = "order"."id" )
      GROUP BY "customer"."id"
      HAVING sum("order_line"."quantity") > $1
      ORDER BY sum("order_line"."quantity") DESC"
    `)

    const rows = await query.execute({ moreThan: 3 })
    // Grouped, inner-joined, over a NOT NULL column: this sum cannot be NULL.
    expectTypeOf(rows).toEqualTypeOf<{ name: string; items: number; lines: number }[]>()
    expect(rows).toEqual([
      { name: "Devon", items: 7, lines: 3 },
      { name: "Ada", items: 5, lines: 3 },
    ])
  })

  it("aggregates without GROUP BY are NULL over zero rows, and typed that way", async () => {
    const query = db
      .from(Product)
      .columns([
        tsql.count(),
        tsql.sum(Product.stock),
        tsql.avg(Product.stock),
        tsql.max(Product.price),
      ])
      .where(Product.stock.gt(tsql.param("stockOver")))

    const totals = await query.execute({ stockOver: 10 })
    expectTypeOf(totals).toEqualTypeOf<
      { count: number; sum: number | null; avg: number | null; max: string | null }[]
    >()
    expect(totals).toEqual([{ count: 3, sum: 252, avg: 84, max: "89.50" }])

    expect(await query.execute({ stockOver: 1_000_000 })).toEqual([
      { count: 0, sum: null, avg: null, max: null },
    ])
  })

  it("json_agg over a left join, grouped by primary key", async () => {
    const query = db
      .from(Customer.leftJoin(Order, Order.customerId.eq(Customer.id)))
      .groupBy([Customer.id])
      .columns([
        // Selectable without being grouped: `id` is the primary key.
        Customer.name,
        tsql.count(Order.id).as("orders"),
        tsql.jsonAgg("history", [Order.id, Order.placedOn, Order.note]),
      ])
      .where(Customer.id.gte(4))
      .orderBy([Customer.id])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "customer"."name" as "name",
      count("order"."id") as "orders",
      json_agg(json_build_object('id', "order"."id", 'placedOn', "order"."placed_on", 'note', "order"."note")) as "history"
      FROM
      ( "customer" LEFT JOIN "order" ON "order"."customer_id" = "customer"."id" )
      WHERE "customer"."id" >= $1
      GROUP BY "customer"."id"
      ORDER BY "customer"."id" ASC"
    `)

    const rows = await query.execute()
    // Inside JSON a date is a string, and the left join makes every field nullable.
    expectTypeOf(rows).toEqualTypeOf<
      {
        name: string
        orders: number
        history: { id: number | null; placedOn: string | null; note: string | null }[]
      }[]
    >()
    expect(rows).toEqual([
      {
        name: "Devon",
        orders: 1,
        history: [{ id: 5, placedOn: "2025-02-14", note: null }],
      },
      {
        name: "Emery",
        orders: 0,
        history: [{ id: null, placedOn: null, note: null }],
      },
    ])
  })
})

describe("subqueries", () => {
  it("correlated EXISTS", async () => {
    const query = db
      .from(Customer)
      .columns([Customer.name])
      .where(sq =>
        tsql.exists(
          sq
            .from(Order)
            .columns([Order.id])
            .where(Order.customerId.eq(Customer.id).and(Order.note.isNotNull))
        )
      )
      .orderBy([Customer.name])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "customer"."name" as "name"
      FROM
      "customer"
      WHERE EXISTS (SELECT
      "order"."id" as "id"
      FROM
      "order"
      WHERE ("order"."customer_id" = "customer"."id") AND ("order"."note" IS NOT NULL))
      ORDER BY "customer"."name" ASC"
    `)
    expect(await query.execute()).toEqual([{ name: "Ada" }, { name: "Casey" }])
  })

  it("a query as a table in FROM", async () => {
    const perOrder = db
      .from(OrderLine)
      .groupBy([OrderLine.orderId])
      .columns([OrderLine.orderId, tsql.sum(OrderLine.quantity).as("items")])
      .where(OrderLine.quantity.gte(tsql.param("minQuantity")))
      .as("perOrder")

    const query = db
      .from(Order.leftJoin(perOrder, perOrder.orderId.eq(Order.id)))
      .columns([Order.id, perOrder.items])
      .orderBy([Order.id])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "order"."id" as "id",
      "perOrder"."items" as "items"
      FROM
      ( "order" LEFT JOIN (SELECT
      "order_line"."order_id" as "orderId",
      sum("order_line"."quantity") as "items"
      FROM
      "order_line"
      WHERE "order_line"."quantity" >= $1
      GROUP BY "order_line"."order_id") "perOrder" ON "perOrder"."orderId" = "order"."id" )
      ORDER BY "order"."id" ASC"
    `)

    // The parameter used inside the derived table surfaces on the outer query.
    const rows = await query.execute({ minQuantity: 2 })
    expectTypeOf(rows).toEqualTypeOf<{ id: number; items: number | null }[]>()
    expect(rows).toEqual([
      { id: 1, items: null },
      { id: 2, items: 3 },
      { id: 3, items: 2 },
      { id: 4, items: null },
      { id: 5, items: 6 },
    ])
  })

  it("a CTE joined to itself", async () => {
    const query = db
      .with(
        "spend",
        db
          .from(Order.join(OrderLine, OrderLine.orderId.eq(Order.id)))
          .groupBy([Order.customerId])
          .columns([Order.customerId, tsql.sum(OrderLine.quantity).as("items")])
      )
      .select(sq => {
        const mine = sq.table.spend
        const theirs = sq.table.spend.as("other")
        return sq
          .from(mine.join(theirs, mine.items.lt(theirs.items)))
          .groupBy([mine.customerId])
          .columns([mine.customerId, tsql.count().as("outspentBy")])
          .orderBy([mine.customerId])
      })

    expect(query.toSql()).toMatchInlineSnapshot(`
      "WITH "spend" AS (SELECT
      "order"."customer_id" as "customerId",
      sum("order_line"."quantity") as "items"
      FROM
      ( "order" JOIN "order_line" ON "order_line"."order_id" = "order"."id" )
      GROUP BY "order"."customer_id")
      SELECT
      "spend"."customerId" as "customerId",
      count(*) as "outspentBy"
      FROM
      ( "spend" JOIN "spend" "other" ON "spend"."items" < "other"."items" )
      GROUP BY "spend"."customerId"
      ORDER BY "spend"."customerId" ASC"
    `)
    expect(await query.execute()).toEqual([
      { customerId: 1, outspentBy: 1 },
      { customerId: 2, outspentBy: 2 },
      { customerId: 3, outspentBy: 3 },
    ])
  })
})

describe("expressions", () => {
  it("raw SQL, arithmetic, casts, typed parameters and literal values", async () => {
    const query = db
      .from(Product)
      .columns([
        tsql.sql(t.text)`upper(${Product.sku}) || ${"!"}`.as("shout"),
        Product.stock.times(2).plus(tsql.param("bonus")).as("boosted"),
        Product.price.cast(t.float).as("price"),
        tsql.param("label", t.text).as("label"),
        tsql.val(1, t.int).as("one"),
      ])
      .where(
        Product.name.ilike("%o%").and(Product.stock.between(1, tsql.param("atMost")))
      )
      .orderBy([Product.id])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      (upper("product"."sku") || $1) as "shout",
      (("product"."stock" * $2) + $3) as "boosted",
      CAST("product"."price" AS float8) as "price",
      CAST($4 AS text) as "label",
      CAST($5 AS int4) as "one"
      FROM
      "product"
      WHERE ("product"."name" ILIKE $6) AND ("product"."stock" BETWEEN $7 AND $8)
      ORDER BY "product"."id" ASC"
    `)

    const rows = await query.execute({ bonus: 1, label: "x", atMost: 50 })
    expectTypeOf(rows).toEqualTypeOf<
      { shout: string; boosted: number; price: number; label: string; one: number }[]
    >()
    expect(rows).toEqual([
      { shout: "KB-01!", boosted: 25, price: 89.5, label: "x", one: 1 },
      { shout: "MS-02!", boosted: 81, price: 24.99, label: "x", one: 1 },
      { shout: "MN-03!", boosted: 7, price: 329, label: "x", one: 1 },
    ])
  })

  it("and(), or(), not() and comparison operators", async () => {
    const query = db
      .from(Product)
      .columns([Product.sku])
      .where(
        tsql.and(
          tsql.or(Product.stock.lt(5), Product.stock.gte(200)),
          tsql.not(Product.sku.like("HS%")),
          Product.price.cast(t.float).ne(0)
        )
      )
      .orderBy([Product.sku])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "product"."sku" as "sku"
      FROM
      "product"
      WHERE ((("product"."stock" < $1) OR ("product"."stock" >= $2)) AND (NOT ("product"."sku" LIKE $3))) AND (CAST("product"."price" AS float8) <> $4)
      ORDER BY "product"."sku" ASC"
    `)
    expect(await query.execute()).toEqual([{ sku: "CB-04" }, { sku: "MN-03" }])
  })
})

describe("values on the wire", () => {
  it("come back as the TypeScript type each column declares", async () => {
    const [monitor] = await db
      .from(Product)
      .columns([Product.weightMg, Product.price])
      .where(Product.sku.eq("MN-03"))
      .execute()
    // int8 past 2^53 survives, and numeric stays a string so it survives too.
    expect(monitor).toEqual({ weightMg: 9007199254740993n, price: "329.00" })

    const [ada] = await db
      .from(Customer)
      .columns([Customer.vip, Customer.joinedAt, Customer.prefs])
      .where(Customer.email.eq("ada@example.com"))
      .execute()
    expectTypeOf(ada!).toEqualTypeOf<{
      vip: boolean
      joinedAt: Date
      prefs: { newsletter: boolean } | null
    }>()
    expect(ada).toEqual({
      vip: true,
      joinedAt: new Date("2024-01-05T09:00:00Z"),
      prefs: { newsletter: true },
    })

    const [{ total } = { total: null }] = await db
      .from(Product)
      .columns([tsql.sum(Product.weightMg).as("total")])
      .execute()
    expectTypeOf(total).toEqualTypeOf<bigint | null>()
    expect(total).toBe(9007199254740993n + 780000n + 95000n + 310000n)
  })
})

describe("parameters", () => {
  const query = db
    .from(Product)
    .columns([Product.sku])
    .where(Product.stock.gte(tsql.param("n")).and(Product.id.lte(tsql.param("n"))))
    .orderBy([Product.id])

  it("one placeholder per name, however often it is used", async () => {
    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "product"."sku" as "sku"
      FROM
      "product"
      WHERE ("product"."stock" >= $1) AND ("product"."id" <= $1)
      ORDER BY "product"."id" ASC"
    `)
    expect(await query.execute({ n: 3 })).toEqual([
      { sku: "KB-01" },
      { sku: "MS-02" },
      { sku: "MN-03" },
    ])
  })

  it("refuses to run without them, if the types were bypassed", async () => {
    const untyped = query as unknown as { execute(args?: object): Promise<unknown> }
    await expect(untyped.execute({})).rejects.toThrow('Missing value for parameter "n"')
  })
})

describe("names", () => {
  it("are quoted, whatever is in them", async () => {
    const query = db
      .from(Customer)
      .groupBy([Customer.id])
      .columns([
        Customer.name.as('we"ird; DROP TABLE customer; --'),
        tsql.jsonAgg("it's", [Customer.id.as("o'clock")]),
      ])
      .where(Customer.id.eq(1))

    expect(query.toSql()).toMatchInlineSnapshot(`
      "SELECT
      "customer"."name" as "we""ird; DROP TABLE customer; --",
      json_agg(json_build_object('o''clock', "customer"."id")) as "it's"
      FROM
      "customer"
      WHERE "customer"."id" = $1
      GROUP BY "customer"."id""
    `)
    expect(await query.execute()).toEqual([
      { 'we"ird; DROP TABLE customer; --': "Ada", "it's": [{ "o'clock": 1 }] },
    ])
  })
})

describe("writes", () => {
  // Its own database, so the reads above always see the seed data.
  let scratch: PGlite
  const write = tsql.init(
    PgPlugin.init({ query: (text, values) => scratch.query(text, values) })
  )

  beforeAll(async () => {
    scratch = await database("shop/postgres-shop-init.sql")
  })

  afterAll(async () => {
    await scratch.close()
  })

  it("insert: defaults may be omitted, and returning() types the result", async () => {
    const query = write
      .insertInto(Product)
      .values(
        { sku: "PD-06", name: "Mouse pad", price: "4.00" },
        { sku: tsql.param("sku"), name: "Dock", price: "120.00", stock: 2, weightMg: 5n }
      )
      .returning([Product.id, Product.sku, Product.stock, Product.weightMg])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "INSERT INTO "product"
      ("sku", "name", "price", "stock", "weight_mg")
      VALUES
      ($1, $2, $3, DEFAULT, DEFAULT),
      ($4, $5, $6, $7, $8)
      RETURNING
      "product"."id" as "id",
      "product"."sku" as "sku",
      "product"."stock" as "stock",
      "product"."weight_mg" as "weightMg""
    `)

    const rows = await query.execute({ sku: "DK-07" })
    expectTypeOf(rows).toEqualTypeOf<
      { id: number; sku: string; stock: number; weightMg: bigint | null }[]
    >()
    expect(rows).toEqual([
      { id: 6, sku: "PD-06", stock: 0, weightMg: null },
      { id: 7, sku: "DK-07", stock: 2, weightMg: 5n },
    ])
  })

  it("update: values can be expressions over the row", async () => {
    const query = write
      .update(Product)
      .set({
        stock: Product.stock.plus(tsql.param("delivered")),
        name: "Docking station",
      })
      .where(Product.sku.eq("DK-07"))
      .returning([Product.name, Product.stock])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "UPDATE "product"
      SET "stock" = ("product"."stock" + $1), "name" = $2
      WHERE "product"."sku" = $3
      RETURNING
      "product"."name" as "name",
      "product"."stock" as "stock""
    `)
    expect(await query.execute({ delivered: 10 })).toEqual([
      { name: "Docking station", stock: 12 },
    ])
  })

  it("without returning(), a write resolves to the number of rows it touched", async () => {
    const restock = write.update(Product).set({ stock: 1 }).where(Product.stock.eq(0))
    const touched = await restock.execute()
    expectTypeOf(touched).toEqualTypeOf<number>()
    expect(touched).toBe(2)

    const remove = write.deleteFrom(Product).where(Product.sku.in(["PD-06", "DK-07"]))
    expect(remove.toSql()).toMatchInlineSnapshot(`
      "DELETE FROM "product"
      WHERE "product"."sku" = ANY ($1)"
    `)
    expect(await remove.execute()).toBe(2)
  })

  it("touching every row has to be asked for by name", async () => {
    const everything = write.update(OrderLine).set({ quantity: 1 })
    // No where() yet, so there is nothing to run.
    expectTypeOf(everything).not.toHaveProperty("execute")
    expect(await everything.allRows().execute()).toBe(9)
    expect(await write.deleteFrom(OrderLine).allRows().execute()).toBe(9)
  })

  it("quotes reserved words and aliases the target table", async () => {
    const o = Order.as("o")
    const query = write
      .update(o)
      .set({ note: tsql.param("note") })
      .where(o.id.eq(1))
      .returning([o.note])

    expect(query.toSql()).toMatchInlineSnapshot(`
      "UPDATE "order" "o"
      SET "note" = $1
      WHERE "o"."id" = $2
      RETURNING
      "o"."note" as "note""
    `)
    const rows = await query.execute({ note: null })
    expectTypeOf(rows).toEqualTypeOf<{ note: string | null }[]>()
    expect(rows).toEqual([{ note: null }])
  })
})
