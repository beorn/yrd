/**
 * @failure hh 42951: a busy line still slept the idle interval between rounds. On 2026-12-09 the hightea service
 *          (`--interval 120`) ended round q-20261209T143723173Z-685bbe65 at 06:42:42 PST with changes waiting, and the
 *          next round opened at 06:44:52, while a production fix waited. A round that merged already went again at
 *          once; a round whose read lost a ref race ("the service retries at its next interval"), or one that only
 *          failed changes, waited the whole interval.
 * @level   l1 (the service's wait policy after a round)
 * @consumer the hightea and dev queue services and every submitter waiting behind a busy line
 * @testonly none
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { wakeQueue } from "@yrd/queue-core"
import {
  IDLE_UNTIL_WAKE_MS,
  READY_SLEEP_MS,
  RACE_RETRY_MS,
  sleepAfter,
  sleepAfterRace,
  sleepUntilWoken,
} from "../src/queue-core-commands.ts"
import type { YrdCliIO } from "../src/types.ts"

const INTERVAL = 120_000
const waiting = [{ branch: "task/next", head: "a".repeat(40) }]
type Round = Parameters<typeof sleepAfter>[0]
const outcome = (over: Partial<Round> & { stuck?: readonly string[] }): Round => ({ merged: [], failed: [], ...over })

it("a round that failed changes and left others waiting goes again at once", () => {
  expect(sleepAfter(outcome({ failed: ["task/bad"], waiting }), INTERVAL)).toBe(READY_SLEEP_MS)
})

it("a round that merged still goes again at once, and an idle or unmoved line waits the interval", () => {
  expect(sleepAfter(outcome({ merged: ["task/good"] }), INTERVAL)).toBe(READY_SLEEP_MS)
  expect(sleepAfter(outcome({ waiting: [] }), INTERVAL)).toBe(INTERVAL)
  // #43969: an empty round already read the line. The interval must not start another one.
  const now = 1_700_000_000_000
  const entry = {
    check: "one-way",
    state: "active" as const,
    until: new Date(now + 60_000),
    by: "@dev/luna3",
    verified: true,
    reason: "hold",
    record: "abc",
    setAt: new Date(now - 10_000),
  }
  const idle = {
    run: "q-idle",
    fingerprint: "same",
    overrides: { sha: undefined, entries: [entry] },
    line: { waiting: 0 },
  }
  // Halfway from setAt to until is 25s ahead, and that reminder has not been sent.
  expect(sleepAfter(outcome({ waiting: [], idle }), INTERVAL, now)).toBe(25_000)
  expect(
    sleepAfter(
      outcome({ waiting: [], idle: { ...idle, overrides: { sha: undefined, entries: [{ ...entry, remindedAt: new Date(now) }] } } }),
      INTERVAL,
      now,
    ),
  ).toBe(60_000)
  expect(
    sleepAfter(outcome({ waiting: [], idle: { ...idle, overrides: { sha: undefined, entries: [] } } }), INTERVAL, now),
  ).toBe(IDLE_UNTIL_WAKE_MS)
  expect(
    sleepAfter(outcome({ waiting: [], idle: { ...idle, overrides: { sha: undefined, entries: [] } } }), 0, now),
  ).toBe(0)
  // Nothing moved: waiting changes that a stuck or deferred round could not pick wait the interval, never a hot loop.
  expect(sleepAfter(outcome({ stuck: ["task/stuck"], waiting }), INTERVAL)).toBe(INTERVAL)
  expect(sleepAfter(outcome({ failed: ["task/bad"], waiting: [] }), INTERVAL)).toBe(INTERVAL)
})

it("a read that lost a ref race retries within the race bound, never longer than the interval", () => {
  expect(sleepAfterRace(INTERVAL)).toBe(RACE_RETRY_MS)
  expect(RACE_RETRY_MS).toBeLessThanOrEqual(15_000)
  expect(sleepAfterRace(5_000)).toBe(5_000)
})

/**
 * @failure hh 43226 (@cto 4063bd3a): round q-20261210T010128350Z-95bfa710 (dev, 17:01 PST) set the rest of its train aside
 *          behind a batch-singleton with 18 changes waiting; a deferring round slept the 120 s interval. A round that set work aside
 *          left that work ready, so it goes again at once. A round stopped by a pause or a stop still waits the interval.
 */
it("a round that deferred work with changes waiting goes again at once, unless it was stopped", () => {
  const deferring = (over: Partial<Round>): Round => ({ merged: [], failed: [], ...over })
  expect(sleepAfter(deferring({ deferred: ["task/singleton"], waiting }), INTERVAL)).toBe(READY_SLEEP_MS)
  expect(sleepAfter(deferring({ deferred: ["task/singleton"], waiting: [] }), INTERVAL)).toBe(INTERVAL)
  expect(sleepAfter(deferring({ deferred: ["task/a"], waiting, stopped: { ring: "pause", says: "hold", what: undefined } }), INTERVAL)).toBe(INTERVAL)
})

const io = (dir: string, notes: string[]): YrdCliIO => ({
  cwd: dir,
  localBranchProtections: null,
  stdout() {},
  stderr(text) {
    notes.push(text)
  },
})

it("a failed wake read retries, and a later mark wakes well inside the idle wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yrd-wake-retry-"))
  const notes: string[] = []
  mkdirSync(join(dir, "wake"))
  const pending = sleepUntilWoken(dir, undefined, IDLE_UNTIL_WAKE_MS, io(dir, notes))
  await new Promise((resolve) => setTimeout(resolve, 50))
  rmSync(join(dir, "wake"), { recursive: true })
  writeFileSync(join(dir, "wake"), "recovered\n")
  const started = Date.now()
  await expect(pending).resolves.toBe("woken")
  expect(Date.now() - started).toBeLessThan(5_000)
  expect(notes.join("")).toContain("retrying the read, not starting a round")
  rmSync(dir, { recursive: true })
})

it("the first readable mark after an unreadable spell wakes once, even when it is unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yrd-wake-same-"))
  mkdirSync(join(dir, "wake"))
  const pending = sleepUntilWoken(dir, undefined, IDLE_UNTIL_WAKE_MS, io(dir, []))
  await new Promise((resolve) => setTimeout(resolve, 50))
  rmSync(join(dir, "wake"), { recursive: true })
  await expect(pending).resolves.toBe("woken")
  const healthy = sleepUntilWoken(dir, undefined, 300, io(dir, []))
  await expect(healthy).resolves.toBe("interval")
  rmSync(dir, { recursive: true })
})

it("an override wake ends an idle sleep, and the runner then waits the new duty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yrd-override-wake-"))
  const pending = sleepUntilWoken(dir, undefined, IDLE_UNTIL_WAKE_MS, io(dir, []))
  wakeQueue(dir)
  await expect(pending).resolves.toBe("woken")
  const now = 1_700_000_000_000
  const duty = 90_000
  expect(
    sleepAfter(
      outcome({
        waiting: [],
        idle: {
          run: "q-idle",
          fingerprint: "same",
          overrides: {
            sha: undefined,
            entries: [
              {
                check: "verify",
                state: "active",
                until: new Date(now + duty),
                by: "@dev/luna3",
                verified: true,
                reason: "hold",
                record: "abc",
                setAt: new Date(now - duty),
                remindedAt: new Date(now),
              },
            ],
          },
          line: { waiting: 0 },
        },
      }),
      INTERVAL,
      now,
    ),
  ).toBe(duty)
  rmSync(dir, { recursive: true })
})

/**
 * @failure hh pmr-02 #4 (@cto 2026-12-11): a notice written while a notify drain held the lock is skipped by that
 *          round's sweep; the next round was idle and slept IDLE_UNTIL_WAKE_MS (24 h), so the "merged" notice
 *          waited for an unrelated submit. The idle sleep must stay at the interval while a notice is due.
 * @level   l2 (the idle sleep policy after a round)
 * @consumer every submitter waiting on a merge notice
 * @testonly none
 */
it("an idle round with a notify drain due waits the interval, never the 24 h wake sleep", () => {
  const now = 1_700_000_000_000
  const idle = {
    run: "q-idle",
    fingerprint: "same",
    overrides: { sha: undefined, entries: [] },
    line: { waiting: 0 },
  }
  expect(sleepAfter(outcome({ waiting: [], idle }), INTERVAL, now, true)).toBe(INTERVAL)
  expect(sleepAfter(outcome({ waiting: [], idle }), INTERVAL, now, false)).toBe(IDLE_UNTIL_WAKE_MS)
  // A merge-check override that comes due sooner still wins over the interval.
  const entry = {
    check: "one-way",
    state: "active" as const,
    until: new Date(now + 60_000),
    by: "@dev/luna3",
    verified: true,
    reason: "hold",
    record: "abc",
    setAt: new Date(now - 10_000),
  }
  expect(
    sleepAfter(
      outcome({ waiting: [], idle: { ...idle, overrides: { sha: undefined, entries: [entry] } } }),
      INTERVAL,
      now,
      true,
    ),
  ).toBe(25_000)
})
