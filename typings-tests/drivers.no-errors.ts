/**
 * The Postgres plugin asks its driver for one method. These are the drivers
 * it is meant to accept as they come, with no adapter.
 */
import type { PGlite, Transaction } from "@electric-sql/pglite"
import type { Client, Pool, PoolClient } from "pg"
import { PgPlugin } from "../src/index.ts"
import type { Queryable } from "../src/index.ts"

declare const pool: Pool
declare const client: Client
declare const poolClient: PoolClient
declare const pglite: PGlite
declare const transaction: Transaction

PgPlugin.init(pool)
PgPlugin.init(client)
PgPlugin.init(poolClient)
PgPlugin.init(pglite)
// Inside `pglite.transaction(async tx => …)`, queries built on `tx` run in that transaction.
PgPlugin.init(transaction)

// Anything else with the same shape will do.
const custom: Queryable = {
  async query(text, values) {
    void [text, values]
    return { rows: [], rowCount: 0 }
  },
}
PgPlugin.init(custom)
