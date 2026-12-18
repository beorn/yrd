/**
 * @failure A latest-verdict reader that times out or exits badly is read as
 *          "no verdict" and the change merges as today.
 * @level l1 (publication review against a stub reader)
 * @consumer Yrd's queue rounds and the verdicts they judge before a merge.
 */

import { describe, expect, it } from "vitest"
import { LATEST_VERDICT_ATTEMPTS, latestVerdictReview } from "../src/publication-review.ts"

const git = async (args: readonly string[]) => (args[0] === "rev-parse" ? "/repo/.git\n" : "")
const change = { head: "a".repeat(40) } as unknown as Parameters<typeof latestVerdictReview>[2]

describe("a latest-verdict reader that cannot answer", () => {
  it("is asked again, and a later answer judges", async () => {
    let calls = 0
    const review = await latestVerdictReview(git as never, {
      readLatestVerdict: async () => {
        calls += 1
        if (calls < 2) throw new Error("gate reader latest-verdict did not answer within 20000 ms")
        return { kind: "none" }
      },
    }, change)
    expect(review).toBeUndefined()
    expect(calls).toBe(2)
  }, 10_000)

  it("refuses the change by name after the cap, and never merges as today", async () => {
    let calls = 0
    const review = await latestVerdictReview(git as never, {
      readLatestVerdict: async () => {
        calls += 1
        throw new Error("gate reader latest-verdict did not answer within 20000 ms")
      },
    }, change)
    expect(calls).toBe(LATEST_VERDICT_ATTEMPTS)
    expect(review).toEqual({
      kind: "refuse",
      reason: `the latest-verdict reader did not answer for ${change.head} after ${LATEST_VERDICT_ATTEMPTS} attempts: gate reader latest-verdict did not answer within 20000 ms`,
    })
  }, 15_000)

  it("still refuses a head whose newest verdict is REVISE", async () => {
    const review = await latestVerdictReview(git as never, {
      readLatestVerdict: async () => ({ kind: "verdicts", rows: [{ verdictId: "v1", author: "@cto", word: "REVISE" }] }),
    }, change)
    expect(review).toMatchObject({ kind: "refuse" })
  })
})
