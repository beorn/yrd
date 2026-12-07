/**
 * @failure the pending-notify journal stops being last-row-wins per `endingId:entry`, or the round's "already
 *          queued" answer misses a state, so a merge queues a second notice or loses its first-queued place
 *          after a kill (hh 41244).
 * @level   l3 (a real journal file under its own fixture workdir)
 * @consumer queue operator and merge-queue notification recipient
 * @reach   fs-walk <fixture-only: the journal file under its own fixture workdir>
 * @testonly none
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  appendPendingNotify,
  notifyPendingBytes,
  notifyPendingPath,
  type PendingNotifyRow,
  pendingStates,
  readPendingNotifies,
} from "../src/notify-pending.ts"

/** Rows not yet delivered, read the way the drain reads them. */
const pendingNotifies = (workdir: string) =>
  readPendingNotifies(workdir).filter((row) => row.state === "queued" || row.state === "delivering")

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workdir(): string {
  const root = mkdtempSync(join(tmpdir(), "yrd-notify-pending-"))
  roots.push(root)
  return join(root, "queue")
}

function row(key: string, state: PendingNotifyRow["state"], extra: Partial<PendingNotifyRow> = {}): PendingNotifyRow {
  const [eventId, entry] = key.split(":")
  if (eventId === undefined || entry === undefined) throw new Error(`${key} is not endingId:entry`)
  return {
    key,
    state,
    branch: "task/thing",
    targetSha: "a".repeat(40),
    eventId,
    entry,
    notice: {
      record: "merged",
      change: `task/thing@${"b".repeat(40)}`,
      endingId: eventId,
      endedAt: "2026-12-06T00:00:00.000Z",
    },
    queuedAt: "2026-12-06T00:00:01.000Z",
    ...extra,
  }
}

describe("the pending-notify journal", () => {
  it("is empty before anything is queued", () => {
    const dir = workdir()
    expect(readPendingNotifies(dir)).toEqual([])
    expect(pendingNotifies(dir)).toEqual([])
    expect(pendingStates(dir).size).toBe(0)
  })

  it("keeps one row per key, the last state winning, in first-queued order", () => {
    const dir = workdir()
    appendPendingNotify(dir, row("e1:recorder", "queued"))
    appendPendingNotify(dir, row("e1:release", "queued"))
    appendPendingNotify(dir, row("e1:recorder", "delivering"))
    appendPendingNotify(dir, row("e1:recorder", "delivered", { result: "delivered" }))
    const rows = readPendingNotifies(dir)
    expect(rows.map((each) => [each.key, each.state, each.result])).toEqual([
      ["e1:recorder", "delivered", "delivered"],
      ["e1:release", "queued", undefined],
    ])
  })

  it("hands the drain only rows still owed a delivery", () => {
    const dir = workdir()
    appendPendingNotify(dir, row("e1:recorder", "queued"))
    appendPendingNotify(dir, row("e2:recorder", "delivering"))
    appendPendingNotify(dir, row("e3:recorder", "delivered", { result: "delivered" }))
    appendPendingNotify(dir, row("e4:recorder", "failed", { result: "failed", reason: "exit 1" }))
    expect(pendingNotifies(dir).map((each) => each.key)).toEqual(["e1:recorder", "e2:recorder"])
  })

  it("answers every state for the round, so a settled row is never queued twice", () => {
    const dir = workdir()
    appendPendingNotify(dir, row("e1:recorder", "delivered", { result: "delivered" }))
    appendPendingNotify(dir, row("e2:recorder", "failed", { result: "refused", reason: "ambiguous" }))
    const states = pendingStates(dir)
    expect(states.get("e1:recorder")?.state).toBe("delivered")
    expect(states.get("e2:recorder")).toMatchObject({ state: "failed", result: "refused", reason: "ambiguous" })
  })

  it("refuses a row that is not JSON, naming the file and the line", () => {
    const dir = workdir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(notifyPendingPath(dir), "{not json\n")
    expect(() => readPendingNotifies(dir)).toThrow(/not JSON/u)
  })

  it("refuses a row missing its identity, naming what is absent", () => {
    const dir = workdir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(notifyPendingPath(dir), `${JSON.stringify({ key: "e1:recorder", state: "queued" })}\n`)
    expect(() => readPendingNotifies(dir)).toThrow(
      /missing its key, branch, state, eventId, entry, targetSha or notice/u,
    )
  })

  it("reports zero bytes only for a journal that does not exist, never for a stat it could not make", () => {
    const dir = workdir()
    // A journal that was never written is empty, not an error.
    expect(notifyPendingBytes(dir)).toBe(0)
  })

  it.skipIf(process.getuid?.() === 0)(
    "raises a stat error other than ENOENT, naming the journal, instead of calling it empty",
    () => {
      const dir = workdir()
      mkdirSync(dir, { recursive: true })
      writeFileSync(notifyPendingPath(dir), `${JSON.stringify(row("e1:recorder", "queued"))}\n`)
      // A parent with no permissions makes stat fail with EACCES, a real defect an empty journal must not hide.
      chmodSync(dir, 0o000)
      try {
        expect(() => notifyPendingBytes(dir)).toThrow(/cannot stat the notify-pending journal/u)
      } finally {
        chmodSync(dir, 0o755)
      }
    },
  )
})
