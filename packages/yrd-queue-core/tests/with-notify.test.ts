/**
 * @failure hh #43659: a round that ran out of time before a check told the submitter the change needed the
 *          nightly long check, so they waited for a run that was never the cure. The one message an ending sends
 *          now keeps a stop-time deferral apart from a check's own long-tier projection.
 * @level   l1 (the message composed for a deferred ending)
 * @consumer the queue submitter and supervisor
 * @testonly none
 */
import { describe, expect, it } from "vitest"
import { messageFor } from "../src/with-notify.ts"

describe("43659: the deferred message keeps stop-time and long-tier apart", () => {
  it("a stop-time deferral names the next ordinary round and never the long check", () => {
    const text = messageFor("deferred", {
      branch: "task/43659-stop-time",
      head: "a".repeat(40),
      subject: "the round ran out of time before this check started; the next round runs it",
      stopTime: true,
    })
    expect(text).toContain("ran out of time")
    expect(text).toContain("next round runs it")
    expect(text).not.toContain("long check")
  })

  it("a check's own projection keeps the long-check wording", () => {
    const text = messageFor("deferred", {
      branch: "task/43659-long",
      head: "b".repeat(40),
      subject: "verify deferred (projection exceeded)",
      projectedMs: 3_600_000,
      boundMs: 1_800_000,
    })
    expect(text).toContain("waits for long check")
    expect(text).not.toContain("ran out of time")
  })
})
