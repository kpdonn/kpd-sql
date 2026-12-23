# kpd-sql

A SQL query builder for TypeScript and Postgres in which the type system knows
SQL's rules. A query that Postgres would reject for selecting an ungrouped
column, reading a table that is not in `FROM`, or comparing text with an
integer does not compile, and the error says which rule was broken. The rows
that come back are typed from the query, down to which columns a left join
made nullable.

It began in 2018 as an experiment written against a TypeScript nightly, and
was rewritten in 2026 on TypeScript 7. [What changed in between](#2018--2026)
is half the point of the repository. It is an experiment, not a product: it is
not on npm, and it covers the parts of SQL that were interesting to type.

## A taste

```ts
import { column, count, init, jsonAgg, param, PgPlugin, sum, t, table } from "kpd-sql"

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
```

Nothing in that is annotated, and `catalogue` is inferred as

```ts
type Catalogue = {
  name: string
  country: string | null // declared nullable
  books: number // count() is never NULL
  sold: bigint | null // an int8 sum; NULL for an author with no books
  titles: { title: string | null; published: number | null }[] // left-joined
}[]
```

`Author.name` and `Author.country` are selectable without being grouped
because the query groups by `author`'s primary key, which is the rule Postgres
applies. Group by `Author.country` instead and the same `columns()` call fails
on its first entry:

```
Type 'Column<"author", "name", string, false, "name">' is not assignable to type
'"Column \"author.name\" must appear in groupBy() or be used in an aggregate function"'.
```

[`examples/tour.ts`](examples/tour.ts) is a longer version that runs as it
stands, against an in-memory Postgres: `node examples/tour.ts`.

## What the compiler catches

Each row is a mistake, the message the compiler gives for it, and the error
Postgres raises if the query is forced through anyway.
[`test/pg/shop/agreement.test.ts`](test/pg/shop/agreement.test.ts) checks both
columns for every row: a `@ts-expect-error` proves the types reject the query,
and then the query is run to prove Postgres rejects it as well.

| Mistake                                                                              | Compile error                                                                                       | Postgres |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | -------- |
| Selecting, ordering by or filtering on an ungrouped column                           | `Column "order.note" must appear in groupBy() or be used in an aggregate function`                  | `42803`  |
| An aggregate in `where()`                                                            | `Aggregate functions are not allowed in where(); use having()`                                      | `42803`  |
| An aggregate in a join condition                                                     | `Aggregate functions are not allowed in a join condition`                                           | `42803`  |
| `sum(count())`                                                                       | `Aggregate function calls cannot be nested`                                                         | `42803`  |
| A column of a table that was never joined                                            | `Table "customer" is not in the FROM clause`                                                        | `42P01`  |
| A join condition that reads a table outside the join                                 | `Table "product" is not part of this join`                                                          | `42P01`  |
| The same table twice without an alias                                                | `Table "customer" is already part of this FROM clause; give one of them another name with .as("…")` | `42712`  |
| `Customer.name.eq(Order.id)`, `sum(Product.name)`, `min(Customer.vip)`, `id.like(…)` | an ordinary type mismatch, on the argument                                                          | `42883`  |
| Two `with()` queries of the same name                                                | `This query already has a with() named "orders"`                                                    | `42712`  |
| `in()` with a subquery of two columns                                                | `A subquery used with in() must select exactly one column`                                          | `42601`  |
| `SELECT DISTINCT` ordered by something it does not select                            | `SELECT DISTINCT can only be ordered by columns in its select list`                                 | `42P10`  |
| An `INSERT` that omits a `NOT NULL` column with no default                           | `Property 'price' is missing in type …`                                                             | `23502`  |
| `NULL` written to a `NOT NULL` column                                                | `Type 'null' is not assignable to type …`                                                           | `23502`  |
| `execute({ min: "plenty" })` for a parameter compared with an integer                | `Type 'string' is not assignable to type 'number'`                                                  | `22P02`  |

A few checks are stricter than SQL, deliberately:

- two output columns with the same name (`Duplicate output column "id"`): legal
  SQL, but a row object can hold only one of them;
- an `UPDATE` or `DELETE` cannot run until `where()` or `allRows()` has been
  called, so touching every row has to be asked for by name;
- an expression in a select list needs a name
  (`This expression has no output name; give it one with .as("name")`);
- `.not` has to be followed by a comparison, as in `Customer.id.not.eq(1)`. A
  finished condition is negated with `not(condition)`; `where(condition.not)`
  is a compile error, and an error thrown before anything is sent if the types
  were bypassed;
- `param()` takes a string literal, so that the name can become a key of what
  `execute()` asks for. Leaving a parameter out is a compile error
  (`Property 'min' is missing in type '{ sku: string; }' but required in type
'{ min: number; sku: string; }'`), and an error thrown before anything is
  sent if the types were bypassed.

The full, current list of messages, exactly as the compiler prints them, is in
[`typings-tests/__errors__`](typings-tests/__errors__). Those files are
snapshots: a change in wording, or a second error appearing where there was
one, fails the test suite.

## What comes back

**Nullability.** A column is `T | null` when it was declared `.nullable()`,
when its table is on the optional side of a `leftJoin`, `rightJoin` or
`fullJoin`, or when it comes through a CTE or derived table whose column was
nullable. An expression over a nullable operand is nullable too, as it is in
SQL: `Customer.referredBy.eq(1)` is `boolean | null`, because `NULL = 1` is
`NULL`. `x.in(subquery)` is nullable when the subquery's column is. `isNull`,
`isNotNull` and `coalesce(x, fallback)` are never nullable. `count()` is never
nullable; `sum`, `avg`, `min` and `max` are nullable in a query with no
`GROUP BY` (over zero rows they are `NULL`) and otherwise follow their argument.

**Values.** The Postgres plugin decodes each column to the TypeScript type it
declares, whatever the driver hands over:

| SQL type                       | TypeScript | Why                                                                                        |
| ------------------------------ | ---------- | ------------------------------------------------------------------------------------------ |
| `t.int`, `t.float`             | `number`   |                                                                                            |
| `t.bigint`                     | `bigint`   | drivers return `int8` as a string or a lossy number                                        |
| `t.numeric`                    | `string`   | arbitrary precision does not fit in a double                                               |
| `t.text`, `t.uuid`             | `string`   |                                                                                            |
| `t.bool`                       | `boolean`  |                                                                                            |
| `t.date`, `t.timestamp(tz)`    | `Date`     |                                                                                            |
| `t.json<T>()`, `t.jsonb<T>()`  | `T`        |                                                                                            |
| `count()`, `sum(int)`, `avg()` | `number`   | Postgres widens these to `int8` / `numeric`                                                |
| arithmetic on `number`s        | `number`   | `int4 - numeric` is a `numeric`                                                            |
| `sum(bigint)`                  | `bigint`   | Postgres widens it to `numeric`; it is cast back to `int8`, so a sum past 2^63 is an error |

Inside `jsonAgg`, values have been through JSON, and are typed that way: a
date is a `string` there, not a `Date`. A `t.numeric` is cast to text on the way
in, so it is the same `string` there as anywhere else.

## The rest of the API, briefly

```ts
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
```

Also there: `having`, `distinct`, `orderBy` with `.asc` / `.desc` /
`.nullsFirst` / `.nullsLast`, `limit` and `offset`; `eq ne lt lte gt gte like
ilike in between isNull isNotNull`, each also after `.not`; `plus minus times
dividedBy`; `cast`; `and()`, `or()`, `not()`, `coalesce()`, `val()`; `count sum
avg min max jsonAgg`.

Every value is sent as a bound parameter, never written into the SQL text. That
includes objects bound for a JSON column, whatever their keys are. `val(x)` also
casts its parameter, to a type taken from the JavaScript value unless one is
given: `val(1)` is an `int4` and `val("a")` is `text`, so a uuid or a numeric
needs `val("9.99", t.numeric)`.

Names (tables, columns, aliases, `jsonAgg` keys) are written as quoted
identifiers or string literals, with quotes escaped. An identifier longer than
63 bytes, which Postgres would cut short, is an error.

`PgPlugin.init()` takes anything with a `query(text, values)` method. A `pg`
`Pool`, `Client` or `PoolClient` fits as it is, and so do a PGlite instance and
a PGlite transaction
([`typings-tests/drivers.no-errors.ts`](typings-tests/drivers.no-errors.ts)).

## Where the types stop

- `sql` fragments are trusted: the type you declare is the type you get.
- `groupBy()` takes columns, not expressions.
- A `SELECT DISTINCT` can be ordered only by selected columns, although
  Postgres would also take a selected expression. Wrap the query with `.as()`
  and order the outer one.
- A table's primary key stops counting once the table has been through a CTE
  or derived table, so grouping by it there no longer covers the other columns.
- `jsonAgg` over a left join that matched nothing gives `[{ … all null … }]`,
  as `json_agg` does. The types say every field is nullable, but not that the
  array might be that one phantom row.
- `t.numeric` is a plain `string` to the type system, so it can be compared
  with, or coalesced to, text. Postgres rejects both.
- `Product.stock.gt(2.5)` compiles, and Postgres rejects a fraction for an
  integer column. TypeScript has one number type.
- A CTE's table object can be used in a query that does not carry its `with()`,
  and a CTE named like a real table shadows it.
- An output column of a CTE or derived table cannot be named like a table
  object's own members (`join`, `as`, …). That is an error thrown when the table
  is built, not a compile error.
- `jsonAgg` produces `json`, which has no equality in Postgres, so it cannot be
  used with `distinct()` or `orderBy()`. The types allow it.
- A `bigint` inside `jsonAgg` passes through JSON, and loses precision past
  2^53 like any other JSON number.
- Not here at all: `UNION`, window functions, `ON CONFLICT`, `INSERT … SELECT`,
  transactions (use the driver's, and build queries on its transaction
  object), and any database other than Postgres.

## 2018 → 2026

The 2018 version was written between March 16 and April 24, 2018, on
`typescript@2.9.0-dev.20180424`. Conditional types had been released a month
earlier. Its last commit updates to a nightly built the day after
[TypeScript#23592](https://github.com/microsoft/TypeScript/pull/23592) merged.
Most of what the language has since gained for this kind of code, the 2018
source had already built by hand.

### `& { "0": any }`

The 2018 `columns()` was declared like this (abridged):

```ts
columns<
  C extends ReadonlyArray<Column | AllCols<any, string>> &
    { [K in keyof T]: /* per-column checks */ } &
    { "0": any },
  T extends ColumnsObj<C> = ColumnsObj<C>
>(cols: C)
```

The checks need to look at each column separately: is _this one_ grouped, does
_this one_ share a name with any other. That requires `C` to be inferred as a
tuple, `[Col<"a">, Col<"b">]`. In 2018 an array literal was inferred as an
array, `(Col<"a"> | Col<"b">)[]`, in which the columns have lost their
positions and merged into a union. There was no `as const` (3.4) and there were
no `const` type parameters (5.0) to ask for anything else.

There was, however, a rule in the checker's source that the handbook did not
mention: an array literal is inferred as a tuple if the type it is being
checked against is "tuple-like", and a type is tuple-like if it has a property
named `"0"`.
Intersecting the constraint with `{ "0": any }` gives it one. The intersection
demands nothing of the argument that a non-empty array does not already have.
It exists to flip that switch.

Measured on that nightly:

```ts
declare function plain<C extends ReadonlyArray<Col<string>>>(cols: C): C
declare function tricked<C extends ReadonlyArray<Col<string>> & { "0": any }>(cols: C): C

plain([a, b]) //   (Col<"a"> | Col<"b">)[]
tricked([a, b]) // [Col<"a">, Col<"b">]
tricked([]) //     error: 'never[]' is not assignable to 'ReadonlyArray<Col<string>> & { "0": any; }'
```

The third line is a second use of the same trick: a select list cannot be
empty. Once `C` is a tuple, `TupleKeys<T> = Exclude<keyof T, keyof any[]>`
picks out `"0" | "1" | …`, which is how the 2018 code iterated a tuple before
mapped types learned to do it (3.1).

Today the same function is

```ts
columns<const C extends readonly [Selectable, ...Selectable[]]>(
  cols: { [I in keyof C]: CheckItem<C[I], C, I, S> }
)
```

`const` asks for the tuple. `[Selectable, ...Selectable[]]` says non-empty.
The mapped type runs over the tuple directly, and because it is the parameter
type rather than the constraint, each failed check is reported on the array
element that failed it.

### The other hand-built parts

| 2018                                                                                          | Now                                                                        | Since |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----- |
| `& { "0": any }` to get a tuple inferred                                                      | `const` type parameters                                                    | 5.0   |
| `Exclude<keyof T, keyof any[]>` to iterate a tuple                                            | mapped types over tuples                                                   | 3.1   |
| `type unknown = {} \| null \| undefined`                                                      | `unknown`                                                                  | 3.0   |
| `TblNames2 extends TblNames = TblNames`, a second type parameter to stop a position inferring | `NoInfer<T>`                                                               | 5.4   |
| `interface NoDuplicates<T> { "NO DUPLICATE KEYS ALLOWED": T }` as an error message            | template literal types: `` `Duplicate output column "${Name}"` ``          | 4.1   |
| `FuncWithNamesAndRest`, a conditional per key and then a second mapped type, to hide methods  | key remapping: `{ [K in keyof B as K extends Visible ? K : never]: B[K] }` | 4.1   |
| `Literal<T>`, which is `never` for a wide `string`, to keep unknown names out of the checks   | the same idea, kept, as `string extends Name ? … : …`                      |       |
| Column types and runtime decoding borrowed from io-ts                                         | a small `SqlType<T>` with an optional decoder, and no dependencies         |       |
| One 1,020-line `everything.ts`                                                                | separate modules, type-only imports, `erasableSyntaxOnly`                  | 5.8   |
| Variance worked out by the checker, structurally, every time                                  | `out` annotations on `Expr`, `Column` and the table types                  | 4.7   |

### What the error for one mistake looked like

The first case in the 2018 "must not compile" file selects a column that is
not in the `GROUP BY`. On the 2018 nightly:

```
Argument of type '[TableColumn<"class", "semesterId", false, number>]' is not assignable to
parameter of type 'ReadonlyArray<TableColumn<string, string, boolean, unknown> |
Aggregate<string, string, unknown> | CountAggregate<string, string> | JsonAggregate<string,
string, {}> | AllCols<any, string>> & { "0": never; } & { "0": any; }'.
```

The check worked, and its verdict is in there: `{ "0": never }`. On TypeScript
7, for the same line of the same file:

```
Type 'Column<"class", "semesterId", number, false, "semesterId">' is not assignable to type
'"Column \"class.semesterId\" must appear in groupBy() or be used in an aggregate function"'.
```

### What carried over, and what turned out to be wrong

The 2018 test queries are still here, with their bodies unchanged, in
[`test/pg/petclinic`](test/pg/petclinic) and [`test/pg/college`](test/pg/college),
and so are the Jest snapshots they produced in 2018
([`test/legacy-2018`](test/legacy-2018)).
[`parity.test.ts`](test/legacy-2018/parity.test.ts) holds the rewrite to them:
for all twelve queries the SQL printed today is character-for-character the SQL
printed then, and the rows are the same rows. The 29 queries that were meant
not to compile still do not, now each for a stated reason.

Typing more of SQL turned up places where the 2018 types and the database had
quietly disagreed:

- `jsonAgg` was typed as one object. `json_agg` returns an array.
- `count()` and `sum()` were typed `number` and arrived as strings, because
  that is how drivers return `int8`.
- `in(param("ids"))` typed the parameter as one value. It takes an array.
- Columns of a CTE lost the nullability a left join inside it had given them.
- Parameters used in a join condition were not asked for by `execute()`.
- `.as("alias")` on a column hid it from the `GROUP BY` check.

## Working on it

```sh
npm install
npm run check        # typecheck, tests, formatting
npm test             # tests only
node examples/tour.ts
```

Node 22.18 or later, which runs TypeScript files directly. There is nothing
else to install or start: the tests run
against [PGlite](https://pglite.dev), which is Postgres itself compiled to
WebAssembly, so every query is parsed, planned and executed by the real thing.

| Tests                                  | What they hold                                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `test/pg/petclinic`, `test/pg/college` | the 2018 queries, run and snapshotted                                                                                 |
| `test/legacy-2018/parity.test.ts`      | today's SQL and rows against the 2018 snapshots                                                                       |
| `test/pg/shop/shop.test.ts`            | everything added since: printed SQL, returned rows and (with `expectTypeOf`) the inferred row type                    |
| `test/pg/shop/regressions.test.ts`     | bugs found by review, each with the test that would have found it                                                     |
| `test/pg/shop/agreement.test.ts`       | the types and Postgres reject the same queries                                                                        |
| `test/types` over `typings-tests/`     | `*.no-errors.ts` compile cleanly; in `*.expect-errors.ts` every case fails with its expected message and nothing else |

The `expectTypeOf` and `@ts-expect-error` assertions inside the runtime tests
are checked by `npm run typecheck`, not by vitest, which strips types without
checking them. `npm run check` runs both.

## License

MIT
