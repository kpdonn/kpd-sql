/**
 * Mistakes in SELECT queries, each with the error it should get.
 * `typings-tests/__errors__/select.expect-errors.txt` has the full compiler output.
 */
import * as tsql from "../src/index.ts"
import { column, t, table } from "../src/index.ts"
import { Customer, Order, OrderLine, Product } from "../test/pg/shop/tables.ts"

declare const db: tsql.Db

async function fromAndJoin() {
  // expect: Table "customer" is already part of this FROM clause; give one of them another name with .as("…")
  db.from(Customer.join(Customer, Customer.referredBy.eq(Customer.id)))

  // expect: Table "product" is not part of this join
  db.from(Customer.join(Order, Order.customerId.eq(Product.id)))

  // expect: is not assignable to parameter of type 'Operand<string>'
  db.from(Customer.join(Order, Customer.name.eq(Order.id)))

  // expect: Aggregate functions are not allowed in a join condition
  db.from(Customer.join(Order, tsql.count().eq(Order.id)))

  const perOrder = db
    .from(OrderLine)
    .groupBy([OrderLine.orderId])
    .columns([OrderLine.orderId, tsql.count()])
    .as("perOrder")

  // expect: Table "order_line" is not part of this join
  db.from(Order.join(perOrder, OrderLine.orderId.eq(Order.id)))

  // expect: Property 'quantity' does not exist
  db.from(Order.join(perOrder, perOrder.quantity.eq(Order.id)))
}

async function where() {
  // expect: Table "order" is not in the FROM clause
  db.from(Customer).where(Order.id.eq(1))

  // expect: Aggregate functions are not allowed in where(); use having()
  db.from(Customer).where(tsql.count().gt(1))

  // expect: Argument of type 'null' is not assignable to parameter of type 'Operand<number | null>'
  db.from(Customer).where(Customer.referredBy.eq(null))

  // expect: Type 'string' is not assignable to type 'number'
  db.from(Customer).where(Customer.id.in(["1", "2"]))

  // expect: A subquery used with in() must select exactly one column
  db.from(Customer).where(
    Customer.id.in(db.from(Order).columns([Order.id, Order.customerId]))
  )

  // expect: The subquery's column type does not match the left-hand side of in()
  db.from(Customer).where(Customer.id.in(db.from(Order).columns([Order.note])))

  // expect: The 'this' context of type 'Column<"customer", "id", number, true, "id">' is not assignable to method's 'this' of type 'Expr<string | null, Meta, string>'
  db.from(Customer).where(Customer.id.like("1%"))

  // expect: The 'this' context of type 'Column<"customer", "name", string, false, "name">' is not assignable to method's 'this' of type 'Expr<number | bigint | null, Meta, string>'
  db.from(Customer).columns([Customer.name.plus(1).as("more")])
}

async function dangling() {
  // `.not` belongs to the comparison after it. With none, it would do nothing.
  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.from(Customer).where(Customer.vip.not)

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.from(Customer).where(Customer.id.eq(1).not)

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.from(Customer).where(Customer.vip.and(Customer.id.eq(1).not))

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.from(Customer).where(tsql.or(Customer.vip, Customer.id.eq(1).not))

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.from(Customer).where(tsql.not(Customer.vip.not))

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.from(Customer.join(Order, Order.customerId.eq(Customer.id).not))

  // expect: Nothing follows .not; put a comparison after it, or negate a whole condition with not(condition)
  db.from(Order).groupBy([Order.id]).having(tsql.count().gt(1).not)

  // expect: Property 'and' does not exist on type 'NotPrefix<
  db.from(Customer).where(Customer.vip.not.and(Customer.id.eq(1)))

  // expect: Property 'as' does not exist on type 'NotPrefix<
  db.from(Customer).columns([Customer.vip.not.as("n")])

  // expect: Property 'not' does not exist on type 'NotPrefix<
  db.from(Customer).where(Customer.vip.not.not.eq(true))

  // expect: Type 'NotPrefix<boolean, ColumnMeta<"customer", "vip">>' is not assignable to type 'Selectable'
  db.from(Customer).columns([Customer.vip.not])

  // expect: is not assignable to parameter of type 'Operand<boolean>'
  db.from(Customer).where(Customer.vip.eq(Customer.vip.not))

  // The comparisons themselves are as strict as they are without it.
  // expect: is not assignable to method's 'this' of type 'NotPrefix<string | null, Meta>'
  db.from(Customer).where(Customer.id.not.like("1%"))

  // expect: Argument of type 'string' is not assignable to parameter of type 'Operand<number>'
  db.from(Customer).where(Customer.id.not.eq("1"))

  // Something that is no condition at all is told so, and nothing else.
  // expect: Argument of type 'number' is not assignable to parameter of type 'Condition<Meta>
  db.from(Customer).where(5)

  // expect: Argument of type 'number' is not assignable to parameter of type 'Condition<Meta>
  db.from(Customer).where(Customer.vip.and(5))
}

async function grouping() {
  // expect: Table "order" is not in the FROM clause
  db.from(Customer).groupBy([Order.customerId])

  // expect: Column "order.note" must appear in groupBy() or be used in an aggregate function
  db.from(Order).groupBy([Order.customerId]).having(Order.note.isNotNull)

  // expect: Column "order.placedOn" must appear in groupBy() or be used in an aggregate function
  db.from(Order)
    .groupBy([Order.customerId])
    .columns([Order.customerId, tsql.count()])
    .orderBy([Order.placedOn])

  // expect: Cannot order a query that selects no aggregates by an aggregate
  db.from(Order).columns([Order.id]).orderBy([tsql.count().desc])

  // expect: Table "customer" is not in the FROM clause
  db.from(Order).columns([Order.id]).orderBy([Customer.name])

  // An aggregate added by a second columns() call turns the query into an
  // aggregate query, which the column selected by the first call does not survive.
  // expect: Column "order.id" must appear in groupBy() or be used in an aggregate function
  db.from(Order).columns([Order.id]).columns([tsql.count()])

  // expect: Aggregate function calls cannot be nested
  db.from(Order).columns([tsql.sum(tsql.count())])

  // expect: is not assignable to parameter of type 'Expr<number | bigint | null, Meta, string>'
  db.from(Product).columns([tsql.sum(Product.name)])

  // expect: is not assignable to parameter of type 'Expr<string | number | bigint | Date | null, Meta, string>'
  db.from(Customer).columns([tsql.min(Customer.vip)])

  // expect: is not assignable to parameter of type 'Expr<string | number | bigint | Date | null, Meta, string>'
  db.from(Customer).columns([tsql.max(Customer.prefs)])

  // expect: Aggregate function calls cannot be nested
  db.from(Order).columns([tsql.max(tsql.count())])

  // expect: coalesce() cannot take a jsonAgg(); select it as it is and replace null in JavaScript
  db.from(Order).columns([
    tsql.coalesce(tsql.jsonAgg("orders", [Order.id]), []).as("orders"),
  ])
}

async function selectList() {
  // expect: This expression has no output name; give it one with .as("name")
  db.from(Product).columns([Product.stock.times(2)])

  // expect: Argument of type '[]' is not assignable to parameter of type 'readonly [Selectable, ...Selectable[]]'
  db.from(Product).columns([])

  // expect: Duplicate output column "id"
  db.from(Product).columns([Product.id]).columns([Product.id])

  // expect: Argument of type 'string' is not assignable to parameter of type 'number | Param<string>'
  db.from(Product).columns([Product.id]).limit("5")

  // expect: SELECT DISTINCT can only be ordered by columns in its select list
  db.from(Order).columns([Order.customerId]).distinct().orderBy([Order.placedOn])

  // The same column under another name is fine; an expression over it is not.
  db.from(Order)
    .columns([Order.customerId.as("who")])
    .distinct()
    .orderBy([Order.customerId.desc])
  // expect: SELECT DISTINCT can only be ordered by columns in its select list
  db.from(Product)
    .columns([Product.stock])
    .distinct()
    .orderBy([Product.stock.times(2)])

  // expect: Property 'where' does not exist on type 'AfterOrderBy<
  db.from(Product).columns([Product.id]).orderBy([Product.id]).where(Product.id.eq(1))

  // expect: Property 'orderBy' does not exist on type 'AfterLimit<
  db.from(Product).columns([Product.id]).limit(1).orderBy([Product.id])

  // expect: Property 'nope' does not exist on type '{ recent:
  db.with("recent", db.from(Order).columns([Order.id])).select(sq =>
    sq.from(sq.table.nope)
  )

  // expect: A query used in with() must select at least one column
  db.with("recent", db.from(Order))

  // expect: This query already has a with() named "recent"
  db.with("recent", db.from(Order).columns([Order.id])).with(
    "recent",
    db.from(Order).columns([Order.note])
  )

  // expect: A subquery used with exists() must select at least one column
  db.from(Customer).where(sq => tsql.exists(sq.from(Order)))
}

async function results() {
  const Referrer = Customer.as("referrer")
  const rows = await db
    .from(Customer.leftJoin(Referrer, Customer.referredBy.eq(Referrer.id)))
    .columns([Customer.name, Referrer.name.as("referrer")])
    .execute()

  // A left-joined column is nullable, and the row type says so.
  // expect: Type 'string | null' is not assignable to type 'string'
  const referrer: string = rows[0]!.referrer

  // expect: Property 'email' does not exist on type '{ name: string; referrer: string | null; }'
  rows[0]!.email

  const [total] = await db
    .from(Product)
    .columns([tsql.sum(Product.stock)])
    .execute()
  // With no GROUP BY, sum() over zero rows is NULL.
  // expect: Type 'number | null' is not assignable to type 'number'
  const sum: number = total!.sum
}

async function renamedJson() {
  const rows = await db
    .from(Customer.leftJoin(Order, Order.customerId.eq(Customer.id)))
    .groupBy([Customer.id])
    .columns([tsql.jsonAgg("orders", [Order.id]).as("history")])
    .execute()

  // A new name does not make the left join go away.
  // expect: Type 'number | null' is not assignable to type 'number'
  const id: number = rows[0]!.history[0]!.id
}

async function parameters() {
  const query = db
    .from(Product)
    .columns([Product.id])
    .where(Product.sku.eq(tsql.param("sku")).and(Product.stock.gt(tsql.param("min"))))

  // expect: Expected 1 arguments, but got 0
  query.execute()

  // expect: Property 'min' is missing in type '{ sku: string; }' but required in type '{ min: number; sku: string; }'
  query.execute({ sku: "KB-01" })

  // expect: Type 'string' is not assignable to type 'number'
  query.execute({ sku: "KB-01", min: "3" })

  // A name used at two different types can never be satisfied.
  // expect: Type 'number' is not assignable to type 'never'
  db.from(Product)
    .columns([Product.id])
    .where(Product.sku.eq(tsql.param("x")).and(Product.stock.gt(tsql.param("x"))))
    .execute({ x: 1 })
}

function tables() {
  // expect: "join" cannot be a column name: table objects already have a member with that name
  table({ name: "broken", columns: { id: column(t.int), join: column(t.text) } })
}
