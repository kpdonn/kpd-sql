import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * The `.snap` files in this directory are the Jest snapshots committed in
 * April 2018, untouched. They were produced by the original implementation
 * talking to a Postgres 10 server.
 *
 * This test holds today's snapshots (written by the same test bodies, running
 * on the rewritten library against PGlite) up against them:
 *
 * - the SQL text has to be identical, character for character;
 * - the result rows have to be the same set, except for the two places where
 *   the 2018 library returned something other than what its types promised.
 *   Those are spelled out in `repair2018` below.
 */

const here = import.meta.dirname

const pairs = [
  ["pgSelects.test.ts.snap", "../pg/petclinic/__snapshots__/pgSelects.test.ts.snap"],
  [
    "pgCollegeSelects.test.ts.snap",
    "../pg/college/__snapshots__/pgCollegeSelects.test.ts.snap",
  ],
] as const

/** Snapshot files are JavaScript: a series of `exports[name] = \`...\`` statements. */
function loadSnapshots(file: string): Record<string, string> {
  const exports: Record<string, string> = {}
  new Function("exports", fs.readFileSync(path.resolve(here, file), "utf8"))(exports)
  return exports
}

// --- a reader for pretty-format output, enough for rows of scalars and nested json --------

function parseScalar(raw: string): unknown {
  const s = raw.replace(/,$/, "")
  if (s === "null") return null
  if (s === "undefined") return undefined
  if (s === "true" || s === "false") return s === "true"
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
  if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(s)) return new Date(s)
  if (s.startsWith('"') && s.endsWith('"'))
    return s.slice(1, -1).replace(/\\(["\\])/g, "$1")
  if (s.endsWith("[]")) return []
  if (s.endsWith("{}")) return {}
  throw new Error(`Cannot read snapshot value: ${raw}`)
}

function parseValue(first: string, lines: string[], pos: { i: number }): unknown {
  if (first.endsWith("[")) {
    const items: unknown[] = []
    while (!/^\],?$/.test(lines[pos.i]!))
      items.push(parseValue(lines[pos.i++]!, lines, pos))
    pos.i++
    return items
  }
  if (first.endsWith("{")) {
    const obj: Record<string, unknown> = {}
    while (!/^\},?$/.test(lines[pos.i]!)) {
      const [, key, rest] = /^"([^"]+)": (.*)$/.exec(lines[pos.i++]!)!
      obj[key!] = parseValue(rest!, lines, pos)
    }
    pos.i++
    return obj
  }
  return parseScalar(first)
}

function parsePretty(source: string): unknown {
  const lines = source
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.length > 0)
  return parseValue(lines[0]!, lines, { i: 1 })
}

// --- normalisation ----------------------------------------------------------------------

/** The 2018 snapshots escaped quotes inside strings; vitest does not. */
function sqlOf(snapshot: string, escaped: boolean): string {
  const body = snapshot.trim().slice(1, -1)
  return escaped ? body.replace(/\\(["\\])/g, "$1") : body
}

const centralDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" })

/**
 * What has to be done to a 2018 row before it can be compared with a 2026 one.
 *
 * 1. `count(*)` and `sum(int)` are `int8` in Postgres, which node-postgres
 *    hands back as a string. The 2018 types said `number`; the 2018 runtime
 *    said `"20"`. The rewrite decodes them, so the old value is converted.
 * 2. A `date` column came back as a JS Date at midnight in the machine's
 *    zone (US Central, going by the 05:00Z/06:00Z offsets in the file).
 *    PGlite puts it at midnight UTC. Both are reduced to the calendar date.
 */
function repair2018(value: unknown, key?: string): unknown {
  if (value instanceof Date) return centralDate.format(value)
  if ((key === "count" || key === "sum") && typeof value === "string")
    return Number(value)
  return normalise(value, repair2018)
}

function tidy2026(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  return normalise(value, tidy2026)
}

/** Neither result set was ordered, so arrays are compared as multisets. */
function normalise(
  value: unknown,
  leaf: (value: unknown, key?: string) => unknown
): unknown {
  if (Array.isArray(value)) {
    return value
      .map(item => leaf(item))
      .sort((a, b) => order(JSON.stringify(a), JSON.stringify(b)))
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => order(a, b))
        .map(([key, item]) => [key, leaf(item, key)])
    )
  }
  return value
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

// ------------------------------------------------------------------------------------------

describe.each(pairs)("2018 snapshot %s", (legacyFile, currentFile) => {
  const legacy = loadSnapshots(legacyFile)
  // Jest joined describe and test names with a space; vitest uses " > ".
  const current = Object.fromEntries(
    Object.entries(loadSnapshots(currentFile)).map(([name, body]) => [
      name.replace(" > ", " "),
      body,
    ])
  )

  it("covers the same queries", () => {
    expect(Object.keys(current).sort()).toEqual(Object.keys(legacy).sort())
  })

  it.each(Object.keys(legacy).filter(name => name.endsWith(" 1")))(
    "%s: same SQL",
    name => {
      expect(sqlOf(current[name]!, false)).toBe(sqlOf(legacy[name]!, true))
    }
  )

  it.each(Object.keys(legacy).filter(name => name.endsWith(" 2")))(
    "%s: same rows",
    name => {
      expect(tidy2026(parsePretty(current[name]!))).toEqual(
        repair2018(parsePretty(legacy[name]!))
      )
    }
  )
})
