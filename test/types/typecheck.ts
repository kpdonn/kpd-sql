import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

/**
 * Runs the real compiler over `typings-tests/` and reads back what it said.
 *
 * In 2018 this used `ts.createProgram`. TypeScript 7 is a native binary with
 * no in-process compiler API of that shape, so the harness now does what a
 * person would: run `tsc` and read the output.
 */

export const root = path.resolve(import.meta.dirname, "../..")
export const typingsDir = path.join(root, "typings-tests")

export interface Diagnostic {
  file: string
  line: number
  column: number
  code: number
  /** The headline and every indented "because…" line under it. */
  lines: string[]
}

export function typecheck(): Diagnostic[] {
  const tsc = path.join(root, "node_modules/typescript/bin/tsc")
  const result = spawnSync(
    process.execPath,
    [tsc, "-p", typingsDir, "--pretty", "false"],
    {
      cwd: root,
      encoding: "utf8",
    }
  )
  if (result.error) throw result.error

  const diagnostics: Diagnostic[] = []
  for (const line of result.stdout.split("\n")) {
    const head = /^(.+?)\((\d+),(\d+)\): error TS(\d+): (.*)$/.exec(line)
    if (head) {
      diagnostics.push({
        file: path.basename(head[1]!),
        line: Number(head[2]),
        column: Number(head[3]),
        code: Number(head[4]),
        lines: [head[5]!],
      })
    } else if (line.startsWith(" ") && diagnostics.length > 0) {
      diagnostics.at(-1)!.lines.push(line.trim())
    } else if (line.trim().length > 0) {
      throw new Error(`Unexpected compiler output: ${line}`)
    }
  }
  return diagnostics
}

/** The custom messages are string literal types, so the compiler prints them with escaped quotes. */
export const plain = (message: string) => message.replaceAll('\\"', '"')

export interface Case {
  /** Line of the first `// expect:` comment. */
  start: number
  /** Line after the last line of the case. */
  end: number
  expected: string[]
}

/**
 * A case starts at a run of `// expect: <text>` comments and lasts until the
 * next one. `<text>` has to appear in a diagnostic reported inside the case.
 */
export function readCases(file: string): Case[] {
  const lines = fs.readFileSync(path.join(typingsDir, file), "utf8").split("\n")
  const cases: Case[] = []
  lines.forEach((text, index) => {
    const marker = /^\s*\/\/ expect: (.+)$/.exec(text)
    if (!marker) return
    const previous = cases.at(-1)
    if (previous && previous.start + previous.expected.length === index + 1) {
      previous.expected.push(marker[1]!)
    } else {
      if (previous) previous.end = index + 1
      cases.push({ start: index + 1, end: lines.length + 1, expected: [marker[1]!] })
    }
  })
  return cases
}

/** The diagnostics for one file as a page a person can review. */
export function report(file: string, diagnostics: Diagnostic[]): string {
  const source = fs.readFileSync(path.join(typingsDir, file), "utf8").split("\n")
  const blocks = diagnostics.map(d => {
    const code = source[d.line - 1]!
    const indent = code.length - code.trimStart().length
    return [
      `${file}:${d.line}:${d.column}`,
      `    ${code.trimStart()}`,
      `    ${" ".repeat(d.column - 1 - indent)}^`,
      ...d.lines.map((text, depth) =>
        `${"  ".repeat(depth)}TS${d.code}: ${text}`.replace(/^(\s+)TS\d+: /, "$1")
      ),
    ].join("\n")
  })
  return blocks.join("\n\n") + "\n"
}
