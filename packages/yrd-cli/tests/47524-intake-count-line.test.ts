/**
 * @failure hh 47524: the queue line drew "0 waiting" while 20 local submit requests stood unimported for an hour
 *          (2026-12-22 15:02–15:52 PST): a standing request is no published row, so nothing on the page counted it.
 * @level   l1 (the queue line's words over a snapshot)
 * @consumer the hightea queue's page and every reader waiting behind unimported requests
 * @testonly none
 */
import { expect, it } from "vitest"
import { queueLine } from "../src/watch-frame.tsx"
import type { WatchSnapshot } from "../src/watch-pane.tsx"

const at = new Date("2026-12-22T16:00:00Z")
const snapshot = (requested: number): WatchSnapshot => ({
  at,
  queue: "github.com/hallohuman/hightea#main",
  queues: [],
  rows: [],
  unfiltered: [],
  requested,
})

it("says this host's standing requests beside the waiting changes, and stays quiet at zero", () => {
  expect(queueLine(snapshot(19), at, 200)).toBe("0 waiting · 19 not yet taken in")
  expect(queueLine(snapshot(0), at, 200)).toBe("0 waiting")
})
