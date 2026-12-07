/**
 * @failure  A caller that cannot reach the remote has no way to ask for a withdrawal, so a
 *           branch it wants gone outlives the request and the queue never learns it; and an
 *           intent that IS filed must never be dropped silently when its merge already landed.
 * @level    l2 (hermetic queue workdir, real files)
 * @consumer queue operator, the round's withdraw seam, dark-work watchdog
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
  readQueueIntent,
  settleQueueIntent,
  stageQueueIntent,
  unstageQueueIntent,
  writeQueueIntent,
  listStagedWithdrawIntents,
  listWithdrawIntents,
  pendingWithdrawBranches,
  readWithdrawIntent,
  settleWithdrawIntent,
  stageWithdrawIntent,
  supersededWithdrawals,
  unstageWithdrawIntent,
  WithdrawIntentConflictError,
  withdrawIntentFile,
  withdrawIntentFor,
  type WithdrawIntent,
  type SubmitIntent,
} from "../src/withdraw-intents.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

function workdir(): string {
  const root = mkdtempSync(join(tmpdir(), "yrd-withdraw-intent-"))
  roots.push(root)
  return root
}

function intent(overrides: Partial<WithdrawIntent> = {}): WithdrawIntent {
  return {
    intent: "withdraw",
    queue: "main",
    branch: "task/40637-diagnostics",
    head: "eab778f9990f",
    requester: "@dev/11",
    uid: 3001,
    at: "2026-12-04T23:00:00.000Z",
    reason: "superseded",
    ...overrides,
  }
}

describe("withdraw intents", () => {
  /** @failure Local submissions must share recovery and archive with withdrawals without cancelling the branch.
   * @level l2 @consumer queue intake; the old withdrawal-only tests cannot exercise mixed kinds.
   */
  it("keeps submit and withdraw separate through the shared request lifecycle", () => {
    const dir = workdir()
    const submit: SubmitIntent = {
      intent: "submit",
      queue: "main",
      branch: "task/40878",
      head: "a".repeat(40),
      authorPath: "/author/checkout",
      submitter: "@dev/2",
      issue: "40878",
      uid: 3001,
      at: "2026-12-05T12:00:00.000Z",
    }
    const first = writeQueueIntent(dir, submit)
    expect(writeQueueIntent(dir, { ...submit, at: "2026-12-05T12:01:00.000Z" })).toEqual({
      file: first.file,
      alreadyStood: true,
    })
    expect(() => writeQueueIntent(dir, { ...submit, head: "b".repeat(40) })).toThrow(/already stands/)
    expect(() => writeQueueIntent(dir, { ...submit, authorPath: "/other/checkout" })).toThrow(/already stands/)
    expect(pendingWithdrawBranches(dir, "main").size).toBe(0)
    expect(withdrawIntentFor(dir, "main", submit.branch)).toBeUndefined()
    const withdrawal = writeQueueIntent(dir, intent({ branch: submit.branch }))
    expect(new Set(listQueueIntents(dir))).toEqual(new Set([first.file, withdrawal.file]))
    expect(listWithdrawIntents(dir)).toEqual([withdrawal.file])
    const staged = stageQueueIntent(first.file)
    expect(readQueueIntent(staged)).toEqual(submit)
    expect(unstageQueueIntent(staged, first.file)).toBe(true)
    const settled = settleQueueIntent(stageQueueIntent(first.file), {
      kind: "submitted",
      head: submit.head,
      at: "2026-12-05T12:02:00.000Z",
    })
    expect(readQueueIntent(settled)).toMatchObject({
      intent: "submit",
      outcome: { kind: "submitted", head: submit.head },
    })
    expect(listQueueIntents(dir)).toEqual([withdrawal.file])
    expect(supersededWithdrawals(dir, "main").size).toBe(0)
  })

  /** @failure Intake admitted requests in file-name order, so a later submit with an earlier name jumped the line (hh 41030).
   * @level l2 @consumer queue intake; the boundary order row proves the round, this pins the tie and the refusal.
   */
  it("lists requests by the time each records, by name only at one instant, and refuses an unreadable time", () => {
    const dir = workdir()
    const submit = (branch: string, at: string): string =>
      writeQueueIntent(dir, {
        intent: "submit",
        queue: "main",
        branch,
        head: "a".repeat(40),
        authorPath: "/author/checkout",
        submitter: "@dev/2",
        uid: 3001,
        at,
      }).file
    const zeta = submit("task/zeta", "2026-12-07T10:00:00.000Z")
    const alpha = submit("task/alpha", "2026-12-07T10:00:01.000Z")
    const mu = submit("task/mu", "2026-12-07T10:00:02.000Z")
    const nu = submit("task/nu", "2026-12-07T10:00:02.000Z")
    expect(listQueueIntentsInRequestOrder(dir)).toEqual([zeta, alpha, mu, nu])
    const late = submit("task/late", "not a time")
    expect(() => listQueueIntentsInRequestOrder(dir)).toThrow(
      new RegExp(`${late.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")} records no readable request time`, "u"),
    )
  })

  /** @failure A malformed local submission must be named, never treated as an absent or valid request.
   * @level l2 @consumer queue intake reading files written by a different process
   */
  it("refuses a short SHA or non-local author path before writing and when reading", () => {
    const dir = workdir()
    const submit: SubmitIntent = {
      intent: "submit",
      queue: "main",
      branch: "task/40878",
      head: "abc123",
      authorPath: "/author/checkout",
      submitter: "@dev/2",
      uid: 3001,
      at: "2026-12-05T12:00:00.000Z",
    }
    expect(() => writeQueueIntent(dir, submit)).toThrow(/full.*SHA/)
    expect(() =>
      writeQueueIntent(dir, { ...submit, head: "a".repeat(40), authorPath: "https://example.com/repo" }),
    ).toThrow(/absolute.*path/)
    expect(listQueueIntents(dir)).toEqual([])
    const file = join(dir, "bad-request.json")
    writeFileSync(file, JSON.stringify(submit))
    expect(() => readQueueIntent(file)).toThrow(/bad-request.json.*full.*SHA/)
  })

  it("files an intent, matches a re-file, and refuses a different head by name", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, intent())
    expect(first.alreadyStood).toBe(false)
    expect(readWithdrawIntent(first.file)).toMatchObject({ branch: "task/40637-diagnostics", head: "eab778f9990f" })
    expect(withdrawIntentFor(dir, "main", "task/40637-diagnostics")).toBe(first.file)

    const again = writeQueueIntent(dir, intent({ requester: "@dev/2", at: "2026-12-04T23:05:00.000Z" }))
    expect(again).toEqual({ file: first.file, alreadyStood: true })
    expect(readWithdrawIntent(first.file)?.requester).toBe("@dev/11")

    let conflict: unknown
    try {
      writeQueueIntent(dir, intent({ head: "0123456789ab" }))
    } catch (error) {
      conflict = error
    }
    expect(conflict).toBeInstanceOf(WithdrawIntentConflictError)
    expect((conflict as WithdrawIntentConflictError).file).toBe(first.file)
    expect(readWithdrawIntent(first.file)?.head).toBe("eab778f9990f")
  })

  it("refuses a file another uid wrote instead of overwriting it", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, intent())
    expect(() => writeQueueIntent(dir, intent({ uid: 4242 }))).toThrow(/written by uid 3001/)
    expect(readWithdrawIntent(first.file)?.uid).toBe(3001)
  })

  it("stages before acting so a crash leaves the intent findable, and a newer intent wins the slot", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, intent())
    const staged = stageWithdrawIntent(first.file)
    expect(listWithdrawIntents(dir)).toEqual([])
    expect(listStagedWithdrawIntents(dir)).toEqual([staged])
    expect(readWithdrawIntent(staged)?.branch).toBe("task/40637-diagnostics")

    const newer = writeQueueIntent(dir, intent({ requester: "@dev/2", reason: "still superseded" }))
    expect(unstageWithdrawIntent(staged, newer.file)).toBe(false)
    expect(readWithdrawIntent(newer.file)?.requester).toBe("@dev/2")
    expect(listStagedWithdrawIntents(dir)).toEqual([staged])
  })

  it("settles a staged intent with its outcome and never deletes it", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, intent())
    const staged = stageWithdrawIntent(first.file)
    const settled = settleWithdrawIntent(staged, {
      kind: "too-late",
      mergedAs: "79acd0cd50bd6f3021e9eebeef7e29216a64b0d4",
      at: "2026-12-04T23:10:00.000Z",
    })
    expect(listStagedWithdrawIntents(dir)).toEqual([])
    expect(listWithdrawIntents(dir)).toEqual([])
    expect(JSON.parse(readFileSync(settled, "utf8"))).toMatchObject({
      branch: "task/40637-diagnostics",
      outcome: { kind: "too-late", mergedAs: "79acd0cd50bd6f3021e9eebeef7e29216a64b0d4" },
    })
    expect(withdrawIntentFile(dir, "main", "task/40637-diagnostics")).toBe(first.file)
  })

  /** @failure 2026-12-06 @dev/1, @chief 65383697: every settled receipt for a branch used one filename, so a retry's
   *          receipt overwrote the refusal before it; "what became of my first request" had no answer left on disk.
   * @level l1 @consumer a seat reading why an earlier request for the same branch was refused
   */
  it("keeps an earlier settled receipt when the same branch settles again", () => {
    const dir = workdir()
    const refusedAt = "2026-12-06T07:40:00.000Z"
    const first = settleQueueIntent(stageQueueIntent(writeQueueIntent(dir, intent()).file), {
      kind: "already-ended",
      status: "failed",
      at: refusedAt,
    })
    const second = settleQueueIntent(stageQueueIntent(writeQueueIntent(dir, intent()).file), {
      kind: "too-late",
      mergedAs: "79acd0cd50bd6f3021e9eebeef7e29216a64b0d4",
      at: "2026-12-06T07:54:00.000Z",
    })
    expect(second).toBe(first)
    expect(JSON.parse(readFileSync(second, "utf8"))).toMatchObject({ outcome: { kind: "too-late" } })
    const earlier = join(dirname(second), ".earlier")
    const kept = readdirSync(earlier)
    expect(kept).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(earlier, kept[0]!), "utf8"))).toMatchObject({
      branch: "task/40637-diagnostics",
      outcome: { kind: "already-ended", status: "failed", at: refusedAt },
    })
  })

  /** @failure @cto ad1865f6: a local read could not tell which branch a standing intent covers, and
   *          therefore showed a withdrawn change as still open until the queue's next tick.
   * @level l2 @consumer every local read that projects a pending withdrawal
   */
  it("names the branches a local read must project as withdrawn, for one queue only", () => {
    const dir = workdir()
    writeQueueIntent(dir, intent({ branch: "task/read-a" }))
    writeQueueIntent(dir, intent({ branch: "task/read-b", queue: "release" }))
    expect([...pendingWithdrawBranches(dir, "main")]).toEqual(["task/read-a"])
    expect([...pendingWithdrawBranches(dir, "release")]).toEqual(["task/read-b"])
    expect([...pendingWithdrawBranches(join(dir, "absent"), "main")]).toEqual([])
  })

  /** @failure @cto 9cab4601: a settled superseded intent left no trace on the new head, so the
   *          author could not tell why their withdrawal did not apply to their resubmission.
   * @level l2 @consumer the author who resubmitted a head after withdrawing the old one
   */
  it("names a settled supersede for the new head's branch, newest per branch", () => {
    const dir = workdir()
    const first = writeQueueIntent(dir, intent({ head: "a".repeat(40) }))
    settleWithdrawIntent(stageWithdrawIntent(first.file), {
      kind: "superseded",
      intentHead: "a".repeat(40),
      queueHead: "b".repeat(40),
      at: "2026-12-04T23:00:00.000Z",
    })
    const second = writeQueueIntent(dir, intent())
    settleWithdrawIntent(stageWithdrawIntent(second.file), {
      kind: "superseded",
      intentHead: "b".repeat(40),
      queueHead: "c".repeat(40),
      at: "2026-12-04T23:30:00.000Z",
    })
    expect([...supersededWithdrawals(dir, "main")]).toEqual([
      ["task/40637-diagnostics", { intentHead: "b".repeat(40), queueHead: "c".repeat(40) }],
    ])
    expect(supersededWithdrawals(dir, "release").size).toBe(0)
  })
})
