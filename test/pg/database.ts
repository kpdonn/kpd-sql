import { PGlite } from "@electric-sql/pglite"
import type { PGliteOptions } from "@electric-sql/pglite"
import * as fs from "node:fs"
import * as path from "node:path"

/**
 * A fresh in-process Postgres, loaded from one of the init scripts next to
 * the tests. PGlite is the real Postgres compiled to WASM, so the SQL the
 * builder prints is judged by the real parser and planner without anything
 * having to be installed or started.
 */
export async function database(
  initScript: string,
  options: PGliteOptions = {}
): Promise<PGlite> {
  const pg = new PGlite(options)
  await pg.exec(fs.readFileSync(path.resolve(import.meta.dirname, initScript), "utf8"))
  return pg
}
