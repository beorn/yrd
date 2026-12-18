/**
 * @failure  A change that touches no verdict-gated path merges over a REVISE already on record: the round read no
 *           verdict at all on its non-verdict path, so ea3c9218 merged fifteen seconds after a REVISE.
 * @level    l1 (stubbed git, real classification)
 * @consumer queue operator, @cto review seam, every change that touches no protected path
 * @testonly none
 */

import { afterEach, describe, expect, it } from "vitest"
import type { Git } from "../src/git.ts"
import { reviewPublication } from "../src/publication-review.ts"

const BASE = "1111111111111111111111111111111111111111"
const CANDIDATE = "2222222222222222222222222222222222222222"
const TARGET = "3333333333333333333333333333333333333333"
const GATED = "docs/locked.md"

/** A git that answers the two reads review scope needs: the merge base and git-super's diff inventory. */
function scopeGit(composed: readonly string[]): Git {
  return async (args) => {
    if (args[0] === "merge-base") return `${BASE}\n`
    if (args.join(" ") === "rev-parse --absolute-git-dir") return "/repo/.git\n"
    if (args.includes("super")) {
      return JSON.stringify({ paths: composed, notCompared: [], consultedRepositories: [{ path: "." }] })
    }
    throw new Error(`unexpected git invocation: ${args.join(" ")}`)
  }
}

function change(receipt?: string) {
  return { head: CANDIDATE, candidate: CANDIDATE, targetParent: TARGET, receipt }
}

const REVISE = { verdictId: "8d2c1f3a-0000-4000-8000-000000000001", author: "@cto/hightea", word: "REVISE" as const }
const GO = { verdictId: "8d2c1f3a-0000-4000-8000-000000000002", author: "@cto/hightea", word: "GO" as const }
const OTHER_GO = { verdictId: "8d2c1f3a-0000-4000-8000-000000000003", author: "@cpo/plat", word: "GO" as const }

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

describe("reviewPublication on a path that carries no verdict", () => {
  it("refuses the merge when the head's newest verdict on record is a REVISE, naming it and its author", async () => {
    const asked: unknown[][] = []
    const review = await reviewPublication(
      scopeGit(["tools/fast-check.ts"]),
      {
        publicationReviewPaths: [GATED],
        readLatestVerdict: async (...args) => {
          asked.push(args)
          return { kind: "verdicts", rows: [REVISE] }
        },
      },
      change(),
    )
    expect(review).toMatchObject({
      kind: "refuse",
      reason: expect.stringContaining(`REVISE ${REVISE.verdictId} from ${REVISE.author}`),
    })
    expect(asked).toEqual([[CANDIDATE, "/repo/.git"]])
  })

  it("merges when that reviewer's later GO is the newest row", async () => {
    const review = await reviewPublication(
      scopeGit(["tools/fast-check.ts"]),
      { publicationReviewPaths: [GATED], readLatestVerdict: async () => ({ kind: "verdicts", rows: [GO] }) },
      change(),
    )
    expect(review).toBeUndefined()
  })

  it("keeps the first row per reviewer, so a newer REVISE is not cleared by an older GO from the same seat", async () => {
    const review = await reviewPublication(
      scopeGit(["tools/fast-check.ts"]),
      {
        publicationReviewPaths: [GATED],
        readLatestVerdict: async () => ({ kind: "verdicts", rows: [REVISE, GO] }),
      },
      change(),
    )
    expect(review).toMatchObject({ kind: "refuse", reason: expect.stringContaining(REVISE.verdictId) })
  })

  it("does not let another reviewer's GO clear the blocking REVISE", async () => {
    const review = await reviewPublication(
      scopeGit(["tools/fast-check.ts"]),
      {
        publicationReviewPaths: [GATED],
        readLatestVerdict: async () => ({ kind: "verdicts", rows: [OTHER_GO, REVISE] }),
      },
      change(),
    )
    expect(review).toMatchObject({ kind: "refuse", reason: expect.stringContaining(REVISE.author) })
  })

  it("merges with no verdict on record", async () => {
    const review = await reviewPublication(
      scopeGit(["tools/fast-check.ts"]),
      { publicationReviewPaths: [GATED], readLatestVerdict: async () => ({ kind: "none" }) },
      change(),
    )
    expect(review).toBeUndefined()
  })

  it("refuses the change, loudly, when the reader cannot answer", async () => {
    captureStderr()
    const review = await reviewPublication(
      scopeGit(["tools/fast-check.ts"]),
      {
        publicationReviewPaths: [GATED],
        readLatestVerdict: async () => {
          throw new Error("the journal is unreadable")
        },
      },
      change(),
    )
    expect(review).toMatchObject({ kind: "refuse", reason: expect.stringContaining("the journal is unreadable") })
    expect(writes.join("")).toContain("the latest-verdict reader failed")
    expect(writes.join("")).toContain("the journal is unreadable")
  }, 15_000)

  it("never asks the latest-verdict reader when the head touches a gated path", async () => {
    let asked = 0
    const review = await reviewPublication(
      scopeGit([GATED]),
      {
        publicationReviewPaths: [GATED],
        readLatestVerdict: async () => {
          asked += 1
          return { kind: "none" }
        },
      },
      change(),
    )
    expect(asked).toBe(0)
    expect(review).toMatchObject({ kind: "refuse", reason: expect.stringContaining(GATED) })
  })

  it("does not consult the reader when the target declares no review paths at all", async () => {
    let asked = 0
    const review = await reviewPublication(
      scopeGit([GATED]),
      {
        readLatestVerdict: async () => {
          asked += 1
          return { kind: "none" }
        },
      },
      change(),
    )
    expect(review).toBeUndefined()
    expect(asked).toBe(0)
  })
})
