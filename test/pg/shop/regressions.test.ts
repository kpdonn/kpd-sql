import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest"
import * as tsql from "../../../src/index.ts"
import { column, PgPlugin, t, table } from "../../../src/index.ts"
import { database } from "../database.ts"
import { Customer, Order, OrderLine, Product } from "./tables.ts"

/**
 * Bugs that were found by review rather than by a test, each with the test
 * that would have found it.
 */

let pool: PGlite
const db = tsql.init(PgPlugin.init({ query: (text, values) => pool.query(text, values) }))

// Its own database, so the reads always see the seed data.
let scratch: PGlite
const write = tsql.init(
  PgPlugin.init({ query: (text, values) => scratch.query(text, values) })
)

beforeAll(async () => {
  pool = await database("shop/postgres-shop-init.sql")
  scratch = await database("shop/postgres-shop-init.sql")
})

afterAll(async () => {
  await pool.close()
  await scratch.close()
})

/** Names of the customers a condition holds for, in id order. */
const namesWhere = async (condition: tsql.Condition) =>
  (
    await db
      .from(Customer)
      .columns([Customer.name])
      .where(condition as any)
      .orderBy([Customer.id])
      .execute()
  ).map(row => row.name)

/** The SQL of a condition on its own. */
const printed = (condition: tsql.Condition) =>
  db
    .from(Customer)
    .columns([Customer.id])
    .where(condition as any)
    .toSql()
    .split("WHERE ")[1]

describe("data is never mistaken for SQL", () => {
  const lookalikes: { newsletter: boolean }[] = [
    {
      newsletter: true,
      sqlKind: "rawSql",
      strings: ["(SELECT '{\"pwned\": true}'::jsonb)"],
      values: [],
    } as { newsletter: boolean },
    { newsletter: true, sqlKind: "literal", value: "42" } as { newsletter: boolean },
    { newsletter: true, sqlKind: "square" } as { newsletter: boolean },
  ]

  it.each(lookalikes)("update() %j", async prefs => {
    const query = write
      .update(Customer)
      .set({ prefs })
      .where(Customer.id.eq(1))
      .returning([Customer.prefs])
    expect(query.toSql()).toContain('SET "prefs" = $1\n')
    expect(await query.execute()).toEqual([{ prefs }])
  })

  it.each(lookalikes)("insertInto() and eq() %j", async prefs => {
    const email = JSON.stringify(prefs)
    const insert = write
      .insertInto(Customer)
      .values({ email, name: "Lookalike", prefs })
      .returning([Customer.prefs])
    expect(insert.toSql()).toContain("($1, $2, $3)")
    expect(await insert.execute()).toEqual([{ prefs }])

    const find = write
      .from(Customer)
      .columns([Customer.prefs])
      .where(Customer.prefs.eq(prefs).and(Customer.email.eq(email)))
    expect(find.toSql()).toContain('"customer"."prefs" = $1')
    expect(await find.execute()).toEqual([{ prefs }])
  })

  it("a plain object where SQL is required is refused, not printed", () => {
    const forged = { sqlKind: "rawSql", strings: ["true"], values: [] } as any
    const from = write.from(Customer).columns([Customer.id])
    expect(() => from.where(forged).toSql()).toThrow("not a SQL expression")
    expect(() => from.where(Customer.vip.and(forged) as any).toSql()).toThrow(
      "not a SQL expression"
    )
    expect(() => from.where(tsql.exists(forged) as any).toSql()).toThrow(
      "not a SQL expression"
    )
    expect(() => write.deleteFrom(Customer).where(forged).toSql()).toThrow(
      "not a SQL expression"
    )
  })
})

describe(".not", () => {
  it("negates the comparison that follows it", async () => {
    const conditions = [
      [Customer.id.not.eq(1), "NOT ($c = $1)"],
      [Customer.id.not.in([1, 2]), "NOT ($c = ANY ($1))"],
      [Customer.id.not.between(1, 2), "NOT ($c BETWEEN $1 AND $2)"],
      [Customer.id.not.isNull, "NOT ($c IS NULL)"],
    ] as const
    for (const [condition, sql] of conditions) {
      expect(printed(condition)).toBe(sql.replace("$c", '"customer"."id"'))
    }
    expect(printed(Customer.name.not.like("A%"))).toBe('NOT ("customer"."name" LIKE $1)')
    expect(await namesWhere(Customer.name.not.ilike("%e%"))).toEqual(["Ada", "Brook"])

    expectTypeOf(Customer.referredBy.not.eq(1)._type).toEqualTypeOf<boolean | null>()
    expectTypeOf(Customer.referredBy.not.isNull._type).toEqualTypeOf<boolean>()
  })

  it("is spent by that comparison", () => {
    expect(printed(Customer.id.not.eq(1).and(Customer.vip))).toBe(
      '(NOT ("customer"."id" = $1)) AND ("customer"."vip")'
    )
  })

  it("not() nests", async () => {
    expect(printed(tsql.not(tsql.not(Customer.vip)))).toBe('NOT (NOT ("customer"."vip"))')
    expect(await namesWhere(tsql.not(tsql.not(Customer.vip)))).toEqual(["Ada", "Devon"])
  })

  it("with nothing after it is refused, not dropped, if the types were bypassed", () => {
    const pending = Customer.vip.not as any
    const dangling = "Nothing follows .not"
    const from = db.from(Customer)
    expect(() => from.columns([Customer.id]).where(pending).toSql()).toThrow(dangling)
    expect(() => from.columns([pending]).toSql()).toThrow(dangling)
    expect(() => from.columns([pending.as("n")]).toSql()).toThrow(dangling)
    expect(() => printed(pending.and(Customer.vip))).toThrow(dangling)
    expect(() => printed(Customer.vip.eq(pending))).toThrow(dangling)
    expect(() => printed(tsql.not(pending))).toThrow(dangling)
    expect(() => printed((Customer.id.eq(1).not as any).as("x"))).toThrow(dangling)
    expect(() =>
      write
        .deleteFrom(OrderLine)
        .where(OrderLine.orderId.eq(1).not as any)
        .toSql()
    ).toThrow(dangling)
  })
})

describe("conditions as operands are parenthesised", () => {
  const vip = '"customer"."vip"'
  const ref = '"customer"."referred_by"'
  const id = '"customer"."id"'
  const everyone = ["Ada", "Brook", "Casey", "Devon", "Emery"]

  it.each<[string, tsql.Condition, string[]]>([
    [
      `((${vip}) AND (${ref} IS NULL)) = $1`,
      Customer.vip.and(Customer.referredBy.isNull).eq(false),
      ["Brook", "Casey", "Devon", "Emery"],
    ],
    [
      `((${ref} = $1) OR (${ref} = $2)) IS NULL`,
      Customer.referredBy.eq(1).or(Customer.referredBy.eq(2)).isNull,
      ["Ada", "Emery"],
    ],
    [
      `(NOT (${ref} = $1)) IS NULL`,
      tsql.not(Customer.referredBy.eq(1)).isNull,
      ["Ada", "Emery"],
    ],
    [
      `((${vip}) OR (${ref} IS NULL)) = ANY ($1)`,
      Customer.vip.or(Customer.referredBy.isNull).in([false]),
      ["Brook", "Casey"],
    ],
    [`(NOT (${vip})) = ANY ($1)`, tsql.not(Customer.vip).in([true, false]), everyone],
    [
      `((${vip}) AND (${ref} IS NULL)) BETWEEN $1 AND $2`,
      Customer.vip.and(Customer.referredBy.isNull).between(false, false),
      ["Brook", "Casey", "Devon", "Emery"],
    ],
    [
      `(${vip} = $1) BETWEEN $2 AND $3`,
      Customer.vip.eq(true).between(false, true),
      everyone,
    ],
    [
      `${vip} = (${ref} IS NULL)`,
      Customer.vip.eq(Customer.referredBy.isNull),
      ["Ada", "Brook", "Casey"],
    ],
    [
      `${vip} = (${id} > $1)`,
      Customer.vip.eq(Customer.id.gt(3)),
      ["Brook", "Casey", "Devon"],
    ],
    [`(${id} > $1) = $2`, Customer.id.gt(3).eq(false), ["Ada", "Brook", "Casey"]],
    [
      `${vip} BETWEEN $1 AND (${id} = $2)`,
      Customer.vip.between(false, Customer.id.eq(1)),
      ["Ada", "Brook", "Casey", "Emery"],
    ],
    [
      `(${id} = ANY ($1)) = (${id} BETWEEN $2 AND $3)`,
      Customer.id.in([1, 2]).eq(Customer.id.between(2, 3)),
      ["Brook", "Devon", "Emery"],
    ],
  ])("%s", async (sql, condition, names) => {
    expect(printed(condition)).toBe(sql)
    expect(await namesWhere(condition)).toEqual(names)
  })

  it("also when interpolated into a sql fragment", async () => {
    const either = Customer.vip.or(Customer.referredBy.isNull)
    const neither = tsql.sql(t.bool)`NOT ${either}`
    expect(printed(neither)).toBe(`(NOT ((${vip}) OR (${ref} IS NULL)))`)
    expect(await namesWhere(neither)).toEqual(["Brook", "Casey"])
  })
})

describe("decoding follows the declared type", () => {
  const total = 9007199254740993n + 780000n + 95000n + 310000n

  it("sum() over a derived column that Postgres widened", async () => {
    const perOrder = db
      .from(OrderLine)
      .groupBy([OrderLine.orderId])
      .columns([
        OrderLine.orderId,
        tsql.count().as("lines"),
        tsql.sum(OrderLine.quantity).as("items"),
      ])
      .as("perOrder")
    const rows = await db
      .from(perOrder)
      .columns([
        tsql.sum(perOrder.lines).as("lines"),
        tsql.sum(perOrder.items).as("items"),
      ])
      .execute()
    expectTypeOf(rows).toEqualTypeOf<{ lines: number | null; items: number | null }[]>()
    expect(rows).toEqual([{ lines: 9, items: 16 }])
  })

  it("sum() over a derived sum(bigint) loses no digits", async () => {
    const perProduct = db
      .from(Product)
      .groupBy([Product.id])
      .columns([Product.id, tsql.sum(Product.weightMg).as("weight")])
      .as("perProduct")
    const rows = await db
      .from(perProduct)
      .columns([tsql.sum(perProduct.weight)])
      .execute()
    expectTypeOf(rows).toEqualTypeOf<{ sum: bigint | null }[]>()
    expect(rows).toEqual([{ sum: total }])
  })

  it("sum(bigint) is an int8, so arithmetic on it stays whole", async () => {
    const query = db
      .from(Product)
      .columns([
        tsql.sum(Product.weightMg),
        tsql.sum(Product.weightMg).dividedBy(2n).as("half"),
      ])
    expect(query.toSql()).toBe(
      'SELECT\nCAST(sum("product"."weight_mg") AS int8) as "sum",\n' +
        '(CAST(sum("product"."weight_mg") AS int8) / $1) as "half"\nFROM\n"product"'
    )
    const rows = await query.execute()
    expectTypeOf(rows).toEqualTypeOf<{ sum: bigint | null; half: bigint | null }[]>()
    expect(rows).toEqual([{ sum: total, half: total / 2n }])
  })

  it("arithmetic and coalesce() whose operands differ in SQL type", async () => {
    const rows = await db
      .from(Product.join(OrderLine, OrderLine.productId.eq(Product.id)))
      .groupBy([Product.id])
      .columns([
        Product.stock.minus(tsql.avg(OrderLine.quantity)).as("left"),
        tsql.coalesce(Product.stock, tsql.avg(OrderLine.quantity)).as("either"),
      ])
      .where(Product.id.eq(1))
      .execute()
    expectTypeOf(rows).toEqualTypeOf<{ left: number; either: number }[]>()
    expect(rows).toEqual([{ left: 10.5, either: 12 }])
  })

  describe("with a driver that returns int8 as a string, as node-postgres does", () => {
    let pg: PGlite
    const strings = tsql.init(
      PgPlugin.init({ query: (text, values) => pg.query(text, values) })
    )

    beforeAll(async () => {
      pg = await database("shop/postgres-shop-init.sql", {
        parsers: { 20: (raw: string) => raw },
      })
    })

    afterAll(async () => {
      await pg.close()
    })

    it("the driver does do that", async () => {
      expect((await pg.query("SELECT 1::int8 AS n")).rows).toEqual([{ n: "1" }])
    })

    it("aggregates", async () => {
      const rows = await strings
        .from(Product)
        .columns([
          tsql.count(),
          tsql.sum(Product.stock).as("sumInt"),
          tsql.sum(Product.weightMg).as("sumBigint"),
          tsql.avg(Product.stock),
          tsql.min(Product.weightMg),
          tsql.max(Product.weightMg),
        ])
        .execute()
      expectTypeOf(rows).toEqualTypeOf<
        {
          count: number
          sumInt: number | null
          sumBigint: bigint | null
          avg: number | null
          min: bigint | null
          max: bigint | null
        }[]
      >()
      expect(rows).toEqual([
        {
          count: 5,
          sumInt: 255,
          sumBigint: total,
          avg: 51,
          min: 95000n,
          max: 9007199254740993n,
        },
      ])
    })

    it("arithmetic, coalesce() and val()", async () => {
      const rows = await strings
        .from(Product)
        .groupBy([Product.id])
        .columns([
          Product.stock.plus(tsql.count()).as("plus"),
          tsql.coalesce(Product.stock, tsql.count()).as("either"),
          tsql.coalesce(Product.weightMg, 0n).as("weight"),
          Product.weightMg.times(2n).as("double"),
          tsql.val(7n).as("seven"),
        ])
        .where(Product.id.eq(1))
        .execute()
      expectTypeOf(rows).toEqualTypeOf<
        {
          plus: number
          either: number
          weight: bigint
          double: bigint | null
          seven: bigint
        }[]
      >()
      expect(rows).toEqual([
        { plus: 13, either: 12, weight: 780000n, double: 1560000n, seven: 7n },
      ])
    })
  })
})

describe("jsonAgg", () => {
  it("renamed with as() keeps the nullability a left join gave its fields", async () => {
    const rows = await db
      .from(Customer.leftJoin(Order, Order.customerId.eq(Customer.id)))
      .groupBy([Customer.id])
      .columns([tsql.jsonAgg("orders", [Order.id, Order.note]).as("history")])
      .where(Customer.id.eq(5))
      .execute()
    expectTypeOf(rows).toEqualTypeOf<
      { history: { id: number | null; note: string | null }[] }[]
    >()
    expect(rows).toEqual([{ history: [{ id: null, note: null }] }])
  })

  it("a numeric arrives as the string its type promises", async () => {
    const query = db
      .from(Product)
      .columns([tsql.jsonAgg("products", [Product.sku, Product.price, Product.stock])])
      .where(Product.id.eq(3))
    expect(query.toSql()).toContain(
      `json_build_object('sku', "product"."sku", 'price', CAST("product"."price" AS text), 'stock', "product"."stock")`
    )
    const rows = await query.execute()
    expectTypeOf(rows).toEqualTypeOf<
      { products: { sku: string; price: string; stock: number }[] | null }[]
    >()
    expect(rows).toEqual([{ products: [{ sku: "MN-03", price: "329.00", stock: 3 }] }])
  })
})

describe("in()", () => {
  it("over a nullable subquery column can be NULL", async () => {
    const Ref = Customer.as("ref")
    const rows = await db
      .from(Customer)
      .columns([
        Customer.name,
        Customer.id.in(db.from(Ref).columns([Ref.referredBy])).as("refers"),
        Customer.id.in(db.from(Ref).columns([Ref.id])).as("exists"),
      ])
      .orderBy([Customer.id])
      .execute()
    expectTypeOf(rows).toEqualTypeOf<
      { name: string; refers: boolean | null; exists: boolean }[]
    >()
    expect(rows.map(row => [row.name, row.refers])).toEqual([
      ["Ada", true],
      ["Brook", true],
      ["Casey", null],
      ["Devon", null],
      ["Emery", null],
    ])
  })

  it("keeps the values it was given, not the array", async () => {
    const ids = [1, 2]
    const query = db
      .from(Customer)
      .columns([Customer.name])
      .where(Customer.id.in(ids))
      .orderBy([Customer.id])
    ids.push(3)
    expect(await query.execute()).toEqual([{ name: "Ada" }, { name: "Brook" }])
  })
})

describe("insertInto() with rows that set nothing", () => {
  const Ticket = table({
    name: "ticket",
    columns: {
      id: column(t.int).primaryKey().hasDefault(),
      note: column(t.text).nullable(),
    },
  })

  beforeAll(async () => {
    await scratch.exec(
      "CREATE TABLE ticket (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, note text DEFAULT 'new')"
    )
  })

  it("inserts every one of them", async () => {
    const query = write.insertInto(Ticket).values({}, {}, {}).returning([Ticket["*"]])
    expect(query.toSql()).toBe(
      'INSERT INTO "ticket"\n("id")\nVALUES\n(DEFAULT),\n(DEFAULT),\n(DEFAULT)\n' +
        'RETURNING\n"ticket"."id" as "id",\n"ticket"."note" as "note"'
    )
    expect(await query.execute()).toEqual([
      { id: 1, note: "new" },
      { id: 2, note: "new" },
      { id: 3, note: "new" },
    ])
  })

  it("a single one is DEFAULT VALUES", async () => {
    const query = write.insertInto(Ticket).values({})
    expect(query.toSql()).toBe('INSERT INTO "ticket"\nDEFAULT VALUES')
    expect(await query.execute()).toBe(1)
  })
})

describe("val()", () => {
  it("without a type takes one from the value", async () => {
    const when = new Date("2024-01-05T09:00:00Z")
    const query = db
      .from(Customer)
      .columns([
        tsql.val(1).as("int"),
        tsql.val(3_000_000_000).as("big"),
        tsql.val(1.5).as("fraction"),
        tsql.val(2n ** 60n).as("bigint"),
        tsql.val(true).as("bool"),
        tsql.val("x").as("text"),
        tsql.val(when).as("when"),
        tsql.val(10).gt(tsql.val(9)).as("more"),
      ])
      .limit(1)
    expect(query.toSql().match(/CAST\(\$\d+ AS \w+\)/g)).toEqual([
      "CAST($1 AS int4)",
      "CAST($2 AS float8)",
      "CAST($3 AS float8)",
      "CAST($4 AS int8)",
      "CAST($5 AS bool)",
      "CAST($6 AS text)",
      "CAST($7 AS timestamptz)",
      "CAST($8 AS int4)",
      "CAST($9 AS int4)",
    ])
    const rows = await query.execute()
    expectTypeOf(rows).toEqualTypeOf<
      {
        int: number
        big: number
        fraction: number
        bigint: bigint
        bool: boolean
        text: string
        when: Date
        more: boolean
      }[]
    >()
    expect(rows).toEqual([
      {
        int: 1,
        big: 3_000_000_000,
        fraction: 1.5,
        bigint: 2n ** 60n,
        bool: true,
        text: "x",
        when,
        more: true,
      },
    ])
  })

  it("leaves values it has no type for, and plain operands, as bare placeholders", () => {
    expect(printed(Customer.prefs.eq(tsql.val({ newsletter: true })))).toBe(
      '"customer"."prefs" = $1'
    )
    expect(printed(Customer.id.eq(1))).toBe('"customer"."id" = $1')
  })
})

describe("mistakes caught before Postgres sees them", () => {
  it("writing to a CTE or a derived table", () => {
    const query = write.from(Product).columns([Product.id, Product.stock])
    const derived = query.as("derived")
    // @ts-expect-error "derived" is a query, not a table
    expect(() => write.insertInto(derived)).toThrow('"derived" is a query, not a table')
    // @ts-expect-error "derived" is a query, not a table
    expect(() => write.update(derived)).toThrow('"derived" is a query, not a table')
    // @ts-expect-error "again" is a query, not a table
    expect(() => write.deleteFrom(derived.as("again"))).toThrow("is a query, not a table")

    const cte = write.with("cte", query).table.cte
    // @ts-expect-error "cte" is a query, not a table
    expect(() => write.deleteFrom(cte)).toThrow('"cte" is a query, not a table')
  })

  it("a name longer than Postgres keeps", async () => {
    const select = (name: string) => db.from(Customer).columns([tsql.count().as(name)])
    const longest = "x".repeat(63)
    expect(await select(longest).execute()).toEqual([{ [longest]: 5 }])
    expect(() => select("x".repeat(64)).toSql()).toThrow("63 bytes")
    // The limit is in bytes: 32 characters, 64 bytes.
    expect(() => select("é".repeat(32)).toSql()).toThrow("63 bytes")
  })
})
