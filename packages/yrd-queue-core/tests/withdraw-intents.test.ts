/**
 * @failure  A local submit or retire request must share one store and lifecycle, so recovery and
 *           archive work the same for both, and an intent that IS filed is never dropped silently.
 * @level    l2 (hermetic queue workdir, real files)
 * @consumer queue operator, the round's request intake
 * @testonly none
 * @reach fs-walk <fixture-only: reads the temporary queue workdir this test creates>
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  listQueueIntents,
  listQueueIntentsInRequestOrder,
  QueueIntentConflictError,
  readQueueIntent,
  settleQueueIntent,
  stageQueueIntent,
  submitIntentFile,
  unstageQueueIntent,
  writeQueueIntent,
  type RetireIntent,
  type SubmitIntent,
} from "../src/withdraw-intents.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

function workdir(): string {
  const root = mkdtempSync(join(tmpdir(), "yrd-request-intent-"))
  roots.push(root)
  return root
}

function retire(overrides: Partial<RetireIntent> = {}): RetireIntent {
  return {
    intent: "retire",
    queue: "main",
    branch: "task/40637-diagnostics",
    head: "eab778f9990f0000000000000000000000000000",
    requester: "@dev/11",
    uid: 3001,
    at: "2026-12-04T23:00:00.000Z",
    reason: "superseded",
    ...overrides,
  }
}

function submit(overrides: Partial<SubmitIntent> = {}): SubmitIntent {
  return {
    intent: "submit",
    queue: "main",
    branch: "task/40637-diagnostics",
    head: "a".repeat(40),
    authorPath: "/author/checkout",
    submitter: "@dev/2",
    uid: 3001,
    at: "2026-12-05T12:00:00.000Z",
    ...overrides,
  }
}

describe("queue request intents", () => {
  it("keeps submit and retire separate through the shared request lifecycle", () => {
    const dir = workdir()
    const filedSubmit = writeQueueIntent(dir, submit())
    const filedRetire = writeQueueIntent(dir, retire())
    expect(filedRetire.file).not.toBe(filedSubmit.file)
    const staged = stageQueueIntent(filedSubmit.file)
    const settled = settleQueueIntent(staged, { kind: "submitted", head: "a".repeat(40), at: "2026-12-05T12:05:00.000Z" })
    expect(readQueueIntent(settled)).toMatchObject({ intent: "submit", outcome: { kind: "submitted" } })
    expect(readQueueIntent(filedRetire.file)?.intent).toBe("retire")
  })

  /** @failure Intake admitted requests in file-name order, so a later submit with an earlier name jumped the line (hh 41030).
   * @level l2 @consumer queue intake; the boundary order row proves the round, this pins the tie and the refusal.
   */
  it("lists requests by the time each records, by name only at one instant, and refuses an unreadable time", () => {
    const dir = workdir()
    const file = (branch: string, at: string): string =>
      writeQueueIntent(dir, submit({ branch, at, head: "a".repeat(40) })).file
    const zeta = file("task/zeta", "2026-12-07T10:00:00.000Z")
    const alpha = file("task/alpha", "2026-12-07T10:00:01.000Z")
    const mu = file("task/mu", "2026-12-07T10:00:02.000Z")
    const nu = file("task/nu", "2026-12-07T10:00:02.000Z")
    expect(listQueueIntentsInRequestOrder(dir)).toEqual([zeta, alpha, mu, nu])
    const late = file("task/late", "not a time")
    expect(() => listQueueIntentsInRequestOrder(dir)).toThrow(
      new RegExp(`${late.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")} records no readable request time`, "u"),
    )
  })

  /** @failure A malformed local submission must be named, never treated as an absent or valid request.
   * @level l2 @consumer queue intake reading files written by a different process
   */
  it("refuses a short SHA or non-local author path before writing and when reading", () => {
    const dir = workdir()
    expect(() => writeQueueIntent(dir, submit({ head: "abc123" }))).toThrow(/full.*SHA/)
    expect(() => writeQueueIntent(dir, submit({ authorPath: "https://example.com/repo" }))).toThrow(/absolute.*path/)
    expect(listQueueIntents(dir)).toEqual([])
    const file = join(dir, "bad-request.json")
    writeFileSync(file, JSON.stringify(submit({ head: "abc123" })))
    expect(() => readQueueIntent(file)).toThrow(/bad-request.json.*full.*SHA/)
  })

  it("files an intent, matches a re-file, and refuses a different head by name", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, retire())
    expect(first.alreadyStood).toBe(false)
    expect(writeQueueIntent(dir, retire()).alreadyStood).toBe(true)
    const moved = retire({ head: "b".repeat(40) })
    expect(() => writeQueueIntent(dir, moved)).toThrow(QueueIntentConflictError)
    expect(readQueueIntent(first.file)).toMatchObject({ head: retire().head })
  })

  it("refuses a file another uid wrote instead of overwriting it", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, retire())
    expect(() => writeQueueIntent(dir, retire({ uid: 4242 }))).toThrow(/written by uid 3001/)
    expect(readQueueIntent(first.file)?.uid).toBe(3001)
  })

  it("stages before acting so a crash leaves the intent findable, and a newer intent wins the slot", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, retire())
    const staged = stageQueueIntent(first.file)
    expect(listQueueIntents(dir)).toEqual([])
    const newer = writeQueueIntent(dir, retire({ reason: "still superseded" }))
    expect(unstageQueueIntent(staged, newer.file)).toBe(false)
    expect(readQueueIntent(newer.file)?.intent).toBe("retire")
  })

  it("settles a staged intent with its outcome and never deletes it", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, retire())
    const settled = settleQueueIntent(stageQueueIntent(first.file), {
      kind: "retired",
      head: retire().head,
      requester: "@dev/11",
      at: "2026-12-04T23:10:00.000Z",
    })
    expect(listQueueIntents(dir)).toEqual([])
    expect(JSON.parse(readFileSync(settled, "utf8"))).toMatchObject({
      branch: "task/40637-diagnostics",
      outcome: { kind: "retired" },
    })
  })

  /** @failure 2026-12-06 @dev/1, @chief 65383697: every settled receipt for a branch used one filename, so a retry's
   *          receipt overwrote the refusal before it; "what became of my first request" had no answer left on disk.
   * @level l1 @consumer a seat reading why an earlier request for the same branch was refused
   */
  it("keeps an earlier settled receipt when the same branch settles again", () => {
    const dir = workdir()
    const refusedAt = "2026-12-06T07:40:00.000Z"
    const first = settleQueueIntent(stageQueueIntent(writeQueueIntent(dir, retire()).file), {
      kind: "refused",
      reason: "no such change",
      requester: "@dev/11",
      at: refusedAt,
    })
    const second = settleQueueIntent(stageQueueIntent(writeQueueIntent(dir, retire()).file), {
      kind: "absent",
      requester: "@dev/11",
      at: "2026-12-06T07:54:00.000Z",
    })
    expect(second).toBe(first)
    const kept = readdirSync(join(dirname(second), ".earlier"))
    expect(kept).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(dirname(second), ".earlier", kept[0]!), "utf8"))).toMatchObject({
      branch: "task/40637-diagnostics",
      outcome: { kind: "refused", at: refusedAt },
    })
  })

  it("keeps a submit request file beside the shared directory's branch name", () => {
    const dir = workdir()
    expect(dirname(submitIntentFile(dir, "main", "task/x"))).toBe(join(dir, "state", "yrd", "withdraw-requests"))
  })
})
