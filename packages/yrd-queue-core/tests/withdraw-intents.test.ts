/**
 * @failure  A local submit or retire request must share one store and lifecycle, so recovery and
 *           archive work the same for both, and an intent that IS filed is never dropped silently.
 * @level    l2 (hermetic queue workdir, real files)
 * @consumer queue operator, the round's request intake
 * @testonly none
 * @reach fs-walk <fixture-only: reads the temporary queue workdir this test creates>
 */

import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  listQueueIntents,
  listQueueIntentsInRequestOrder,
  listLegacyWithdrawIntents,
  quarantinedRequestEffect,
  quarantineUnreadableIntents,
  QueueIntentConflictError,
  readQueueIntent,
  settleLegacyWithdrawIntent,
  settleQueueIntent,
  stageQueueIntent,
  standingSubmitRequests,
  submitIntentFile,
  submitRequestFor,
  submitRequestIsNewer,
  submitRequestLine,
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

it("a submit request says where a branch stands only while its latest change doesn't show it (47386)", () => {
  const minute = (n: number) => new Date(Date.UTC(2026, 11, 28, 20, n))
  const [head, other] = ["a".repeat(40), "b".repeat(40)]
  const [requestedAt, at] = [minute(3).toISOString(), minute(5).toISOString()]
  const waiting = { id: "submit-one", file: "/submit-one.json", submitter: "@dev/9", requestedAt, head }
  const submitted = { ...waiting, outcome: { kind: "submitted", head, at } } as const
  const refused = { ...waiting, outcome: { kind: "refused", reason: "no", at } } as const
  const change = (of: string, opened: number, ended?: number) => ({
    head: of,
    since: minute(opened),
    ...(ended === undefined ? {} : { endedAt: minute(ended) }),
  })
  for (const [what, request, latest, newer] of [
    ["it waits", waiting, change(head, 1, 6), true],
    ["no change at all", submitted, undefined, true],
    ["a history nobody can read", submitted, { head }, false],
    ["refused, with a history nobody can read", refused, { head }, true],
    ["the change it opened", submitted, change(head, 4), false],
    ["that change, merged", submitted, change(head, 4, 6), false],
    ["that change, ended before the request was settled", submitted, change(head, 4, 4), false],
    ["the same head already waited", submitted, change(head, 1), false],
    ["the same head already waited, and merged since", submitted, change(head, 1, 6), false],
    ["the same head had failed before", submitted, change(head, 1, 2), true],
    ["the same head failed before the queue took the request", submitted, change(head, 1, 4), true],
    ["dropped since that change failed", submitted, { head, endedAt: minute(7) }, false],
    ["dropped before the request", submitted, { head, endedAt: minute(2) }, true],
    ["another head, from before", submitted, change(other, 1), true],
    ["another head, submitted since", submitted, change(other, 6), false],
    ["refused since the merge", refused, change(other, 1, 2), true],
    ["refused while an older head waits", refused, change(other, 1), true],
    ["refused, and that older head merged since", refused, change(other, 1, 6), true],
    ["submitted another way since", refused, change(head, 6), false],
  ] as const) {
    expect(submitRequestIsNewer(request, latest), what).toBe(newer)
  }
})

it("finds a request while it waits, while it is imported and after it was settled, one per branch (49129)", () => {
  const dir = workdir()
  const at = (minute: number) => `2026-12-05T12:0${minute}:00.000Z`
  const file = (branch: string, minute = 1) => writeQueueIntent(dir, submit({ branch, at: at(minute) })).file
  const since = new Date(Date.now() - 60_000)
  const found = (from?: Date) =>
    standingSubmitRequests(dir, "main", from).requested.map((one) => [one.branch, one.outcome?.kind ?? "stands"])
  const settle = (branch: string) =>
    settleQueueIntent(stageQueueIntent(file(branch)), { kind: "submitted", head: "a".repeat(40), at: at(2) })

  const waits = file("task/waits")
  const staged = stageQueueIntent(file("task/imported"))
  copyFileSync(waits, join(dirname(staged), basename(waits)))
  settle("task/taken-in")
  utimesSync(settle("task/taken-in-long-ago"), new Date(0), new Date(0))
  settle("task/again")
  file("task/again", 3)
  const standing = [
    ["task/waits", "stands"],
    ["task/again", "stands"],
    ["task/imported", "stands"],
  ]
  expect(found()).toEqual(standing)
  expect(found(since)).toEqual([...standing, ["task/taken-in", "submitted"]])
  const imported = submitRequestFor(dir, "main", "task/imported")
  expect(submitRequestLine(imported!)).toContain("the queue is importing it now")
})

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

  /** @failure #43911 took the `withdraw` intent kind away, so a withdraw filed by an older yrd was set aside as a
   *          dropped SUBMIT and the change it meant to stop still merged (@cto post-merge review, c349dd247b41).
   * @level l2 @consumer the round's request intake, reading a file another yrd version wrote
   */
  it("reads a legacy withdraw request instead of setting it aside, and settles it with its outcome", () => {
    const dir = workdir()
    const file = join(dir, "state", "yrd", "withdraw-requests", "task-legacy-1234abcd.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        intent: "withdraw",
        queue: "main",
        branch: "task/legacy",
        requester: "@dev/11",
        uid: 3001,
        at: "2026-12-06T09:00:00.000Z",
        reason: "superseded",
      }),
    )
    expect(quarantineUnreadableIntents(dir)).toEqual([])
    expect(listLegacyWithdrawIntents(dir)).toEqual([
      { file, intent: expect.objectContaining({ intent: "withdraw", branch: "task/legacy" }) },
    ])
    expect(standingSubmitRequests(dir, "main").unreadable).toEqual([])
    const staged = stageQueueIntent(file)
    const settled = settleLegacyWithdrawIntent(staged, {
      kind: "withdrawn",
      head: "c".repeat(40),
      requester: "@dev/11",
      at: "2026-12-06T09:05:00.000Z",
    })
    expect(listLegacyWithdrawIntents(dir)).toEqual([])
    expect(JSON.parse(readFileSync(settled, "utf8"))).toMatchObject({
      intent: "withdraw",
      branch: "task/legacy",
      outcome: { kind: "withdrawn" },
    })
  })

  it("finds a legacy withdraw a dead round left staged", () => {
    const dir = workdir()
    const file = join(dir, "state", "yrd", "withdraw-requests", "task-staged-1234abcd.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ intent: "withdraw", queue: "main", branch: "task/staged", requester: "@dev/11", uid: 3001, at: "2026-12-06T09:00:00.000Z" }),
    )
    const staged = stageQueueIntent(file)
    expect(listLegacyWithdrawIntents(dir).map((row) => row.file)).toEqual([staged])
  })

  it("sets aside a withdraw request it cannot act on, as a withdraw, not a dropped submit", () => {
    const dir = workdir()
    const file = join(dir, "state", "yrd", "withdraw-requests", "task-broken-1234abcd.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ intent: "withdraw", queue: "main", uid: 3001, at: "2026-12-06T09:00:00.000Z" }))
    const moved = quarantineUnreadableIntents(dir)
    expect(moved).toHaveLength(1)
    expect(moved[0]).toMatchObject({ kind: "withdraw", from: file })
    expect(quarantinedRequestEffect(moved[0]!)).toMatch(/older yrd was not honoured/u)
  })
})
