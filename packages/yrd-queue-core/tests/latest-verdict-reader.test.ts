/**
 * @failure A latest-verdict reader that times out or exits badly is read as
 *          "no verdict" and the change merges as today.
 * @level l1 (publication review against a stub reader)
 * @consumer Yrd's queue rounds and the verdicts they judge before a merge.
 */

import { afterEach, describe, expect, it } from "vitest"
import type { Git } from "../src/git.ts"
import { LATEST_VERDICT_ATTEMPTS, latestVerdictReview } from "../src/publication-review.ts"

const git: Git = async (args) => (args[0] === "rev-parse" ? "/repo/.git\n" : "")
const HEAD = "a".repeat(40)
const change = { head: HEAD, candidate: HEAD, targetParent: "b".repeat(40), receipt: undefined }

const writes: string[] = []
const stderrWrite = process.stderr.write.bind(process.stderr)
afterEach(() => {
  process.stderr.write = stderrWrite
  writes.length = 0
})
function captureStderr(): void {
  process.stderr.write = ((chunk: unknown) => {
    writes.push(String(chunk))
    return true
  }) as typeof process.stderr.write
}

describe("a latest-verdict reader that cannot answer", () => {
  it("is asked again, and a later answer judges", async () => {
    captureStderr()
    let calls = 0
    const review = await latestVerdictReview(git, {
      readLatestVerdict: async () => {
        calls += 1
        if (calls < 2) throw new Error("gate reader latest-verdict did not answer within 20000 ms")
        return { kind: "none" }
      },
    }, change)
    expect(review).toBeUndefined()
    expect(calls).toBe(2)
    expect(writes.join("")).toContain("(attempt 1 of 3)")
  }, 10_000)

  it("refuses the change by name after the cap, and never merges as today", async () => {
    captureStderr()
    let calls = 0
    const review = await latestVerdictReview(git, {
      readLatestVerdict: async () => {
        calls += 1
        throw new Error("gate reader latest-verdict did not answer within 20000 ms")
      },
    }, change)
    expect(calls).toBe(LATEST_VERDICT_ATTEMPTS)
    expect(writes.join("")).toContain(`(attempt ${LATEST_VERDICT_ATTEMPTS} of ${LATEST_VERDICT_ATTEMPTS})`)
    expect(review).toEqual({
      kind: "refuse",
      reason: `the latest-verdict reader did not answer for ${change.head} after ${LATEST_VERDICT_ATTEMPTS} attempts: gate reader latest-verdict did not answer within 20000 ms`,
    })
  }, 15_000)

  it("still refuses a head whose newest verdict is REVISE", async () => {
    const review = await latestVerdictReview(git, {
      readLatestVerdict: async () => ({ kind: "verdicts", rows: [{ verdictId: "v1", author: "@cto", word: "REVISE" }] }),
    }, change)
    expect(review).toMatchObject({ kind: "refuse" })
  })
})
