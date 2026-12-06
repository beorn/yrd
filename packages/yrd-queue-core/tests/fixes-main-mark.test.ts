/**
 * @failure 2026-12-06 (queue-30s phase 0(e), @cto design section 9, rulings d3797538 and 8d30443e): a change that
 *          cures a broken main waited behind every change submitted before it; the mark that puts it first must stand
 *          once per queue, bind to one head, and settle with its outcome so it never carries over.
 * @level   l1 (the mark file and the round's decision, on a temporary workdir)
 * @consumer the queue round (event-run.ts) and `yrd queue mark`
 * @testonly none
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  decideFixesMainMark,
  fixesMainMarkFile,
  readFixesMainMark,
  settleFixesMainMark,
  writeFixesMainMark,
  type FixesMainMark,
} from "../src/fixes-main-mark.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

function workdir(): string {
  const root = mkdtempSync(join(tmpdir(), "yrd-fixes-main-"))
  roots.push(root)
  return root
}

const HEAD = "a".repeat(40)
const OTHER = "b".repeat(40)
function mark(overrides: Partial<FixesMainMark> = {}): FixesMainMark {
  return {
    kind: "fixes-main",
    queue: "main",
    branch: "task/cure",
    head: HEAD,
    cures: "main's typecheck is red since 1b85f06b",
    by: "@chief",
    at: "2026-12-06T19:40:00.000Z",
    ...overrides,
  }
}

describe("the fixes-main mark file", () => {
  it("stands once per queue: a second mark is refused naming the first, the same mark again is the same mark", () => {
    const dir = workdir()
    expect(writeFixesMainMark(dir, mark()).alreadyStood).toBe(false)
    expect(readFixesMainMark(dir, "main")).toEqual(mark())
    expect(writeFixesMainMark(dir, mark({ at: "2026-12-06T19:41:00.000Z" })).alreadyStood).toBe(true)
    expect(() => writeFixesMainMark(dir, mark({ branch: "task/other", head: OTHER, by: "@dev/fixer" }))).toThrow(
      /already stands on queue main: task\/cure@aaaaaaaaaaaa marked fixes-main by @chief .*yrd queue mark --clear/u,
    )
    // Another queue in the same workdir has its own mark.
    expect(writeFixesMainMark(dir, mark({ queue: "next" })).alreadyStood).toBe(false)
  })

  it("refuses a mark with no full head, no cure or no named marker", () => {
    const dir = workdir()
    expect(() => writeFixesMainMark(dir, mark({ head: "abc123" }))).toThrow(/not a full commit id/u)
    expect(() => writeFixesMainMark(dir, mark({ cures: " " }))).toThrow(/name the red or outage/u)
    expect(() => writeFixesMainMark(dir, mark({ by: "unknown" }))).toThrow(/--submitter/u)
    expect(existsSync(fixesMainMarkFile(dir, "main"))).toBe(false)
  })

  it("settles to a .settled file carrying the outcome, and only the mark the caller decided on", () => {
    const dir = workdir()
    writeFixesMainMark(dir, mark())
    expect(settleFixesMainMark(dir, mark({ at: "2026-12-06T00:00:00.000Z" }), "merged", "a different filing")).toBe(
      undefined,
    )
    expect(readFixesMainMark(dir, "main")).toEqual(mark())
    const settled = settleFixesMainMark(dir, mark(), "merged", "task/cure merged")
    expect(settled).toMatch(/\.settled$/u)
    expect(JSON.parse(readFileSync(settled!, "utf8"))).toMatchObject({ ...mark(), outcome: "merged", detail: "task/cure merged" })
    expect(readFixesMainMark(dir, "main")).toBeUndefined()
    expect(settleFixesMainMark(dir, mark(), "merged", "twice")).toBeUndefined()
  })
})

describe("what a round does with the standing mark", () => {
  const markers = ["@chief", "@dev/fixer"]
  it("applies it to the waiting change at the head it names", () => {
    expect(decideFixesMainMark(mark(), markers, { status: "queued", commit: HEAD }, true)).toEqual({
      kind: "apply",
      branch: "task/cure",
    })
  })
  it("refuses a marker the declaration does not list, or any marker when it lists none", () => {
    expect(decideFixesMainMark(mark({ by: "@dev/3" }), markers, { status: "queued", commit: HEAD }, true)).toMatchObject({
      kind: "settle",
      outcome: "refused",
      detail: expect.stringContaining("@dev/3 is not in the target's .yrd.yml fixes-main-markers"),
    })
    expect(decideFixesMainMark(mark(), undefined, { status: "queued", commit: HEAD }, true)).toMatchObject({
      kind: "settle",
      outcome: "refused",
      detail: expect.stringContaining("declares no fixes-main-markers"),
    })
  })
  it("clears it when the branch moved to a new head, so it never carries to code nobody marked", () => {
    expect(decideFixesMainMark(mark(), markers, { status: "queued", commit: OTHER }, true)).toMatchObject({
      kind: "settle",
      outcome: "superseded",
    })
  })
  it("settles it when the change ended, and keeps it while the change is not yet in line", () => {
    expect(decideFixesMainMark(mark(), markers, { status: "merged", commit: HEAD }, false)).toMatchObject({
      outcome: "merged",
    })
    expect(decideFixesMainMark(mark(), markers, { status: "failed", commit: HEAD }, false)).toMatchObject({
      outcome: "ended",
    })
    expect(decideFixesMainMark(mark(), markers, undefined, false)).toMatchObject({ kind: "wait" })
    expect(decideFixesMainMark(mark(), markers, { status: "merging", commit: HEAD }, false)).toMatchObject({
      kind: "wait",
    })
  })
})
