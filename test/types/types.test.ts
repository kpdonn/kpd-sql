import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"
import { plain, readCases, report, typecheck, typingsDir } from "./typecheck.ts"

/**
 * Most of what this library does happens at compile time, so most of its
 * tests are files that either must compile or must not.
 *
 * - `*.no-errors.ts` has to type-check cleanly.
 * - `*.expect-errors.ts` is a list of mistakes. Each one names the error it
 *   should get, has to get it, and may not get any other.
 *
 * The full compiler output for the second kind is also kept as a text file
 * under `typings-tests/__errors__`, because whether an error message is any
 * good is something a person has to read to judge.
 */

const diagnostics = typecheck()
const files = fs.readdirSync(typingsDir).filter(name => name.endsWith(".ts"))
const mustFail = files.filter(name => name.endsWith(".expect-errors.ts"))
const mustPass = files.filter(name => !mustFail.includes(name))

describe("files that must compile", () => {
  it.each(mustPass)("%s", file => {
    expect(
      report(
        file,
        diagnostics.filter(d => d.file === file)
      )
    ).toBe("\n")
  })
})

describe.each(mustFail)("%s", file => {
  const mine = diagnostics.filter(d => d.file === file)
  const cases = readCases(file)

  it("has cases", () => {
    expect(cases.length).toBeGreaterThan(0)
  })

  it.each(cases)("line $start: $expected", ({ start, end, expected }) => {
    const inside = mine.filter(d => d.line >= start && d.line < end)
    const texts = inside.map(d => plain(d.lines.join("\n")))

    for (const wanted of expected) {
      expect(
        texts.some(text => text.includes(wanted)),
        `no error containing: ${wanted}`
      ).toBe(true)
    }
    // Nothing unexpected either: a second, unrelated error on the same query
    // is exactly the kind of noise these types are trying not to make.
    const stray = texts.filter(text => !expected.some(wanted => text.includes(wanted)))
    expect(stray).toEqual([])
  })

  it("reports nothing outside its cases", () => {
    const first = cases[0]?.start ?? 0
    expect(mine.filter(d => d.line < first)).toEqual([])
  })

  it("error messages", async () => {
    await expect(report(file, mine)).toMatchFileSnapshot(
      path.join(typingsDir, "__errors__", file.replace(/\.ts$/, ".txt"))
    )
  })
})
