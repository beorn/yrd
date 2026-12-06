/**
 * @failure  The two-way-door split inverts silently: a reversible change is pushed through protected review,
 *           or a one-way-door path (migrations, queue/daemon source, hooks, guards, settings) rides a batch
 *           or merges without the verdict its target declared. docs/config.md states both halves; nothing
 *           pinned them, and `publication-review-paths` and the batch singleton list are different reads.
 * @level    l1 (stubbed git, real classification)
 * @consumer queue operator, @cto review seam, every reversible and every one-way-door change
 * @testonly none
 */

import { describe, expect, it } from "vitest"
import type { Git } from "../src/git.ts"
import { reviewPublication, singletonPublicationPath } from "../src/publication-review.ts"

const BASE = "1111111111111111111111111111111111111111"
const CANDIDATE = "2222222222222222222222222222222222222222"
const TARGET = "3333333333333333333333333333333333333333"
const VERDICT = "44444444-4444-4444-4444-444444444444"

/** A git that answers the two reads review scope needs: the merge base and git-super's diff inventory. */
function scopeGit(composed: readonly string[], own: readonly string[] = composed): Git {
  let diffs = 0
  return async (args) => {
    if (args[0] === "merge-base") return `${BASE}\n`
    if (args.includes("super")) {
      const paths = diffs++ === 0 ? composed : own
      return JSON.stringify({ paths, notCompared: [], consultedRepositories: [{ path: "." }] })
    }
    throw new Error(`unexpected git invocation: ${args.join(" ")}`)
  }
}

function change(receipt?: string) {
  return { head: CANDIDATE, candidate: CANDIDATE, targetParent: TARGET, receipt }
}

const go = async () => ({
  kind: "go" as const,
  receipt: VERDICT,
  journalPath: "/dev/null",
  approvedHead: CANDIDATE,
})

describe("singletonPublicationPath", () => {
  it("admits a reversible change to a batch", async () => {
    expect(await singletonPublicationPath(scopeGit(["tools/fast-check.ts"]), [], change())).toBeUndefined()
  })

  it.each([
    ["a migration", "db/migrations/0042_init.ts"],
    ["a migration file", "sql/migration-0007.sql"],
    ["the queue declaration", ".yrd.yml"],
    ["a git hook", ".githooks/pre-commit"],
    ["an agent hook", ".agents/hooks/stop.sh"],
    ["agent settings", ".claude/settings.local.json"],
    ["queue source", "packages/yrd-queue-core/src/check.ts"],
    ["daemon source", "packages/habd/src/main.ts"],
    ["a guard", "tools/no-raw-deletes.guard.ts"],
  ])("sends %s to a round of its own", async (_label, path) => {
    expect(await singletonPublicationPath(scopeGit([path]), [], change())).toBe(path)
  })

  it("judges the union of the composed diff and the change's own diff", async () => {
    const paths = ["tools/fast-check.ts", "packages/yrd-cli/src/cli.ts"]
    expect(await singletonPublicationPath(scopeGit(paths, ["tools/fast-check.ts"]), [], change())).toBe(paths[1])
  })

  it("takes the target's declared paths as one-way doors too", async () => {
    expect(await singletonPublicationPath(scopeGit(["docs/locked.md"]), ["docs/locked.md"], change())).toBe(
      "docs/locked.md",
    )
  })

  it("refuses to classify a change with no readable merge base", async () => {
    const git: Git = async (args) => {
      if (args[0] === "merge-base") return ""
      throw new Error(`unexpected git invocation: ${args.join(" ")}`)
    }
    await expect(singletonPublicationPath(git, [], change())).rejects.toThrow(/no readable merge base/u)
  })
})

describe("reviewPublication", () => {
  it("admits a reversible change with no review", async () => {
    expect(await reviewPublication(scopeGit(["tools/fast-check.ts"]), { publicationReviewPaths: [] }, change())).toBe(
      undefined,
    )
  })

  it("never consults a verdict reader for a reversible change", async () => {
    const verdict = await reviewPublication(
      scopeGit(["packages/km/src/read.ts"]),
      {
        publicationReviewPaths: [],
        readPublicationVerdict: async () => {
          throw new Error("a reversible change must not be sent to protected review")
        },
      },
      change(VERDICT),
    )
    expect(verdict).toBeUndefined()
  })

  it("refuses a path the target declares protected when no receipt is given", async () => {
    const verdict = await reviewPublication(
      scopeGit(["docs/locked.md"]),
      { publicationReviewPaths: ["docs/locked.md"] },
      change(),
    )
    expect(verdict).toEqual({
      kind: "refuse",
      reason: expect.stringMatching(/^docs\/locked\.md requires an exact-head CTO GO/u),
    })
    expect(verdict).toEqual({ kind: "refuse", reason: expect.stringMatching(/--cto-verdict/u) })
  })

  it("passes a protected path to the verdict reader and keeps its go", async () => {
    const asked: string[] = []
    const verdict = await reviewPublication(
      scopeGit([".yrd.yml"]),
      {
        publicationReviewPaths: ["**/.yrd.yml"],
        readPublicationVerdict: async (receipt, head) => {
          asked.push(`${receipt}@${head}`)
          return go()
        },
      },
      change(VERDICT),
    )
    expect(asked).toEqual([`${VERDICT}@${CANDIDATE}`])
    expect(verdict).toMatchObject({ kind: "go", receipt: VERDICT })
  })

  it("propagates a verdict reader's refusal", async () => {
    const verdict = await reviewPublication(
      scopeGit([".yrd.yml"]),
      {
        publicationReviewPaths: ["**/.yrd.yml"],
        readPublicationVerdict: async () => ({ kind: "refuse" as const, reason: "not an exact head" }),
      },
      change(VERDICT),
    )
    expect(verdict).toEqual({ kind: "refuse", reason: ".yrd.yml: not an exact head" })
  })

  it("has no verdict gate at all when the target declares no protected paths", async () => {
    expect(
      await reviewPublication(scopeGit([".yrd.yml"]), { publicationReviewPaths: undefined }, change()),
    ).toBeUndefined()
  })
})
