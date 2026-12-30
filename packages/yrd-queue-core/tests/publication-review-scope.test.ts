/**
 * @failure  The two-way-door split inverts silently: a reversible change is pushed through protected review,
 *           or a one-way-door path (migrations, queue/daemon source, hooks, guards, settings) rides a batch
 *           or merges without the verdict its target declared. docs/config.md states both halves; nothing
 *           pinned them, and `publication-review-paths` and the batch singleton list are different reads.
 *           A removed component (git-super reason "removed") refused the whole comparison, so no submodule
 *           removal could pass protected review (#41039); it is compared-to-absent and stays in the path set.
 * @level    l1 (stubbed git, real classification)
 * @consumer queue operator, @cto review seam, every reversible and every one-way-door change
 * @testonly none
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { testGitIn } from "../../../tests/support/test-git-in.ts"
import type { Git } from "../src/git.ts"
import { readCompleteGitSuperDiff } from "../src/git.ts"
import {
  LANDED_WALK_CAP,
  missingVerdictReason,
  reviewPublication,
  singletonPublicationPath,
  submittedPublicationPath,
} from "../src/publication-review.ts"

const BASE = "1111111111111111111111111111111111111111"
const CANDIDATE = "2222222222222222222222222222222222222222"
const TARGET = "3333333333333333333333333333333333333333"
const VERDICT = "44444444-4444-4444-4444-444444444444"

/** A git that answers the two reads review scope needs: the merge base and git-super's diff inventory. */
function scopeGit(composed: readonly string[], own: readonly string[] = composed): Git {
  let diffs = 0
  return async (args) => {
    if (args[0] === "merge-base") return `${BASE}\n`
    if (args.join(" ") === "rev-parse --absolute-git-dir") return "/repo/.git\n"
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
  it.each(["tools/fast-check.ts", "packages/web/src/hooks/use-room.ts"])("admits %s to a batch", async (path) => {
    expect(await singletonPublicationPath(scopeGit([path]), [], change())).toBeUndefined()
  })

  it.each([
    ["a migration", "db/migrations/0042_init.ts"],
    ["a migration file", "sql/migration-0007.sql"],
    ["the queue declaration", ".yrd.yml"],
    ["a git hook", ".githooks/pre-commit"],
    ["an agent hook", ".agents/hooks/stop.sh"],
    ["a nested agent hook", "tools/agent-rig/hooks/on-stop.sh"],
    ["agent settings", ".claude/settings.local.json"],
    ["agent hook registration", ".agents/settings.json"],
    ["queue source", "packages/yrd-queue-core/src/check.ts"],
    ["check selection source", "packages/yrd-scope/src/check.ts"],
    ["process control source", "packages/yrd-process/src/pid.ts"],
    ["bay source", "packages/yrd-bay/src/worktree.ts"],
    ["daemon source", "packages/habd/src/main.ts"],
    ["a component's daemon source", "ag/packages/habd/src/runtime.ts"],
    ["a guard", "tools/no-raw-deletes.guard.ts"],
  ])("sends %s to a round of its own", async (_label, path) => {
    expect(await singletonPublicationPath(scopeGit([path]), [], change())).toBe(path)
  })

  it("judges the round's final diff alone", async () => {
    let diffs = 0
    const git: Git = async (args) => {
      if (args.join(" ") === "rev-parse --absolute-git-dir") return "/repo/.git\n"
      if (args.includes("super")) {
        if (++diffs > 1) throw new Error("a second diff read")
        return JSON.stringify({
          paths: ["tools/fast-check.ts", "packages/yrd-cli/src/cli.ts"],
          notCompared: [],
          consultedRepositories: [{ path: "." }],
        })
      }
      throw new Error(`unexpected git invocation: ${args.join(" ")}`)
    }
    expect(await singletonPublicationPath(git, [], change())).toBe("packages/yrd-cli/src/cli.ts")
  })

  it("takes the target's declared paths as one-way doors too", async () => {
    expect(await singletonPublicationPath(scopeGit(["docs/locked.md"]), ["docs/locked.md"], change())).toBe(
      "docs/locked.md",
    )
  })

  it("refuses loudly when the final diff cannot be read", async () => {
    const git: Git = async (args) => {
      if (args.includes("super")) throw new Error(`the final diff could not be read: ${args.join(" ")}`)
      throw new Error(`unexpected git invocation: ${args.join(" ")}`)
    }
    await expect(singletonPublicationPath(git, [], change())).rejects.toThrow(/final diff could not be read/u)
  })
})

// #43888 ruling (a): the gate reads the final diff only. A head that merged main carries main's
// protected commits in its history; only what the change itself publishes may need the GO.
describe("a merged-main head publishes only its own diff's protected paths", () => {
  const roots: string[] = []
  afterAll(() => {
    // raw-delete-allow: this describe's own mkdtemp repositories
    for (const root of roots) rmSync(root, { force: true, recursive: true })
  })

  async function mergedMain() {
    const root = mkdtempSync(join(tmpdir(), "yrd-43888-merge-"))
    roots.push(root)
    const git = testGitIn(root)
    await git(["init", "--quiet", "--initial-branch=main"])
    await git(["config", "user.email", "queue@yrd.test"])
    await git(["config", "user.name", "yrd"])
    const commit = async (path: string, body = `${path}\n`): Promise<string> => {
      writeFileSync(join(root, path), body)
      await git(["add", path])
      await git(["commit", "--quiet", "-m", path])
      return (await git(["rev-parse", "HEAD"])).trim()
    }
    await commit("init.txt")
    await git(["checkout", "--quiet", "-b", "feature"])
    // The branch's first commit later lands on main, so the two sides end up sharing two
    // merge bases (the branch commit and the older main commit): the #43739 criss-cross.
    const shared = await commit("shared.ts")
    await commit("own.ts")
    await git(["checkout", "--quiet", "main"])
    const landed = await commit("gated.ts")
    await git(["merge", "--quiet", "--no-ff", "--no-edit", shared])
    const advanced = await commit("after.txt")
    await git(["checkout", "--quiet", "feature"])
    // The branch merges the landed protected commit, older than the target's tip. A read that unions
    // every merge base (the branch commit) sees main's gated.ts as if the change published it.
    await git(["merge", "--quiet", "--no-ff", "--no-edit", landed])
    const merged = (await git(["rev-parse", "HEAD"])).trim()
    const later = await commit("later.ts")
    const touch = await commit("gated.ts", "feature's own change\n")
    return { git, shared, landed, advanced, merged, later, touch }
  }

  it("asks for no GO when main brought the protected path and the change does not touch it", async () => {
    const r = await mergedMain()
    const review = await reviewPublication(
      r.git,
      { publicationReviewPaths: ["gated.ts"] },
      { head: r.merged, candidate: r.merged, targetParent: r.advanced, receipt: undefined },
    )
    expect(review).toBeUndefined()
    // Submit's earlier read says the same: no verdict is asked for a path main brought in.
    expect(await submittedPublicationPath(r.git, ["gated.ts"], r.merged, [r.advanced])).toBeUndefined()
  })

  it("asks for no GO either once the branch has commits after that merge", async () => {
    const r = await mergedMain()
    expect(await submittedPublicationPath(r.git, ["gated.ts"], r.later, [r.advanced])).toBeUndefined()
    const landed = async (commit: string) => commit === r.shared
    expect(await submittedPublicationPath(r.git, ["gated.ts"], r.later, [r.landed], { landed })).toBeUndefined()
  })

  it("still refuses when the change's own diff touches the protected path", async () => {
    const r = await mergedMain()
    const review = await reviewPublication(
      r.git,
      { publicationReviewPaths: ["gated.ts"] },
      { head: r.touch, candidate: r.touch, targetParent: r.advanced, receipt: undefined },
    )
    expect(review).toEqual({ kind: "refuse", reason: missingVerdictReason("gated.ts") })
    expect(await submittedPublicationPath(r.git, ["gated.ts"], r.touch, [r.advanced])).toBe("gated.ts")
  })
})

/** A git that answers the same two reads with a component inventory that names what it could not compare. */
function removalGit(paths: readonly string[], notCompared: readonly unknown[]): Git {
  return async (args) => {
    if (args[0] === "merge-base") return `${BASE}\n`
    if (args.includes("super")) return JSON.stringify({ paths, notCompared, consultedRepositories: [{ path: "." }] })
    throw new Error(`unexpected git invocation: ${args.join(" ")}`)
  }
}

const removed = { path: "vendor/terminfo.dev", reason: "removed", message: "component removed, not compared" }

describe("a component the diff removed (#41039)", () => {
  it("is compared-to-absent: its path is returned instead of refusing the whole comparison", async () => {
    const diff = await readCompleteGitSuperDiff(removalGit(["tools/gone.ts"], [removed]), TARGET, CANDIDATE)
    expect(diff.paths).toContain("tools/gone.ts")
    // The removal is a change TO the path, in both spellings, so a glob for the submodule and one for its
    // contents each see it (Bun.Glob: "vendor/x" does not match "vendor/x/**", and that does not match "vendor/x").
    expect(diff.paths).toContain("vendor/terminfo.dev")
    expect(diff.paths).toContain("vendor/terminfo.dev/")
  })

  it("still requires review when a publication-review glob names the removed submodule", async () => {
    const verdict = await reviewPublication(
      removalGit([], [removed]),
      { publicationReviewPaths: ["vendor/terminfo.dev"] },
      change(),
    )
    expect(verdict).toEqual({
      kind: "refuse",
      reason: expect.stringMatching(/^vendor\/terminfo\.dev needs a GO for this exact head/u),
    })
  })

  it("still requires review when the glob names the removed submodule's contents", async () => {
    const verdict = await reviewPublication(
      removalGit([], [removed]),
      { publicationReviewPaths: ["vendor/terminfo.dev/**"] },
      change(),
    )
    expect(verdict).toEqual({
      kind: "refuse",
      reason: expect.stringMatching(/^vendor\/terminfo\.dev\/ needs a GO for this exact head/u),
    })
  })

  it("stays out of review when nothing declared covers the removal", async () => {
    expect(
      await reviewPublication(removalGit([], [removed]), { publicationReviewPaths: ["docs/locked.md"] }, change()),
    ).toBeUndefined()
  })

  it.each([["absent"], ["excluded"], ["unreadable"], ["inconsistent"]])(
    "still refuses an unread component whose reason is %s",
    async (reason) => {
      const entry = { path: "vendor/dependency", reason, message: `component ${reason}, not compared` }
      await expect(readCompleteGitSuperDiff(removalGit([], [entry]), TARGET, CANDIDATE)).rejects.toThrow(
        new RegExp(`replay comparison left an unread component: .*"${reason}"`, "u"),
      )
    },
  )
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
      reason: expect.stringMatching(/^docs\/locked\.md needs a GO for this exact head/u),
    })
    expect(verdict).toEqual({ kind: "refuse", reason: expect.stringMatching(/--cto-verdict/u) })
  })

  it("passes a protected path to the verdict reader and keeps its go", async () => {
    const asked: string[] = []
    const handed: unknown[] = []
    const verdict = await reviewPublication(
      scopeGit([".yrd.yml"]),
      {
        publicationReviewPaths: ["**/.yrd.yml"],
        readPublicationVerdict: async (receipt, head, _prove, _readAuthorship, equivalence) => {
          asked.push(`${receipt}@${head}`)
          handed.push(equivalence)
          return go()
        },
      },
      change(VERDICT),
    )
    expect(asked).toEqual([`${VERDICT}@${CANDIDATE}`])
    // #41679: the prover's inputs as plain values, so a host judging in a child process proves there itself.
    expect(handed).toEqual([{ gitDir: "/repo/.git", submitted: CANDIDATE, base: TARGET, candidate: CANDIDATE }])
    expect(verdict).toMatchObject({ kind: "go", receipt: VERDICT })
  })

  it("hands the reader the target's declared verdict seat, and none when it declares none (@cto d22c6eab)", async () => {
    const seats: (string | undefined)[] = []
    for (const verdictSeat of ["@cto/hightea", undefined]) {
      await reviewPublication(
        scopeGit([".yrd.yml"]),
        {
          publicationReviewPaths: ["**/.yrd.yml"],
          ...(verdictSeat === undefined ? {} : { verdictSeat }),
          readPublicationVerdict: async (_receipt, _head, _prove, _readAuthorship, _equivalence, seat) => {
            seats.push(seat)
            return go()
          },
        },
        change(VERDICT),
      )
    }
    expect(seats).toEqual(["@cto/hightea", undefined])
  })

  it("hands the reader the change's own commits as authorship (#40714)", async () => {
    const commit = "a".repeat(40)
    const git: Git = async (args) => {
      if (args[0] === "merge-base") return `${BASE}\n`
      if (args.join(" ") === "rev-parse --absolute-git-dir") return "/repo/.git\n"
      if (args.includes("super")) {
        return JSON.stringify({ paths: [".yrd.yml"], notCompared: [], consultedRepositories: [{ path: "." }] })
      }
      if (args.includes("log")) {
        // The change's own range, read with the root's trailers, never a second repository.
        expect(args).toContain(`^${TARGET}`)
        expect(args.slice(-1)).toEqual(["--"])
        return `${commit}\0Bun Author\0sess-1\x1fsess-2\0`
      }
      throw new Error(`unexpected git invocation: ${args.join(" ")}`)
    }
    let authorship: unknown
    const verdict = await reviewPublication(
      git,
      {
        publicationReviewPaths: ["**/.yrd.yml"],
        readPublicationVerdict: async (_receipt, _head, _prove, readAuthorship) => {
          authorship = await readAuthorship()
          return go()
        },
      },
      change(VERDICT),
    )
    expect(authorship).toEqual([{ repository: ".", commit, author: "Bun Author", actorSessions: ["sess-1", "sess-2"] }])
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

  it("gates a verdict-paths path with the same words, and does not make it a singleton (hh 41357)", async () => {
    const declared = { verdictPaths: ["**"] }
    expect(await reviewPublication(scopeGit(["docs/readme.md"]), declared, change())).toEqual({
      kind: "refuse",
      reason:
        "docs/readme.md needs a GO for this exact head from a reader the target's .yrd.yml names beside its path list; submit with --cto-verdict <message-id>",
    })
    expect(
      await reviewPublication(
        scopeGit(["docs/readme.md"]),
        { ...declared, readPublicationVerdict: go },
        change(VERDICT),
      ),
    ).toMatchObject({ kind: "go", receipt: VERDICT })
    // The batch singleton list reads publication-review-paths only; verdict-paths never reaches it.
    expect(await singletonPublicationPath(scopeGit(["docs/readme.md"]), [], change())).toBeUndefined()
  })

  it("has no verdict gate at all when the target declares no protected paths", async () => {
    expect(
      await reviewPublication(scopeGit([".yrd.yml"]), { publicationReviewPaths: undefined }, change()),
    ).toBeUndefined()
  })
})

// hh 42525 (@cto f3060f89): @dev/12's a303b907 sat on c3d0a6b8, merged minutes earlier; the author's local main still
// predated that merge, so submit asked a GO for git-state-mutation-sink.ts, a file only the landed parent changed.
describe("submit's review base when the local target is stale", () => {
  const roots: string[] = []
  afterAll(() => {
    // raw-delete-allow: this describe's own mkdtemp repositories
    for (const root of roots) rmSync(root, { force: true, recursive: true })
  })

  async function staleTarget() {
    const root = mkdtempSync(join(tmpdir(), "yrd-submit-review-base-"))
    roots.push(root)
    const git = testGitIn(root)
    await git(["init", "--quiet", "--initial-branch=main"])
    await git(["config", "user.email", "queue@yrd.test"])
    await git(["config", "user.name", "yrd"])
    const commit = async (path: string): Promise<string> => {
      writeFileSync(join(root, path), `${path}\n`)
      await git(["add", path])
      await git(["commit", "--quiet", "-m", path])
      return (await git(["rev-parse", "HEAD"])).trim()
    }
    const stale = await commit("init.txt")
    const landedParent = await commit("gated.ts")
    const head = await commit("own.ts")
    return { git, stale, landedParent, head }
  }

  it("takes the newest landed commit of the head's own history as the base, and says so", async () => {
    const r = await staleTarget()
    expect(await submittedPublicationPath(r.git, ["gated.ts"], r.head, [r.stale])).toBe("gated.ts")
    const lines: string[] = []
    const gated = await submittedPublicationPath(r.git, ["gated.ts"], r.head, [r.stale], {
      landed: async (commit) => commit === r.landedParent,
      report: (line) => lines.push(line),
    })
    expect(gated).toBeUndefined()
    expect(lines).toEqual([
      `publication paths from ${r.landedParent.slice(0, 12)} (already landed per the queue clone), not the local target ${r.stale.slice(0, 12)}`,
    ])
  })

  it("asks for a GO when the change takes back a protected file that has just landed", async () => {
    const r = await staleTarget()
    await r.git(["revert", "--no-edit", r.landedParent])
    const head = (await r.git(["rev-parse", "HEAD"])).trim()
    const landed = async (commit: string) => commit === r.landedParent
    expect(await submittedPublicationPath(r.git, ["gated.ts"], head, [r.stale], { landed })).toBe("gated.ts")
  })

  it("keeps the local base, naming why, when nothing landed or the clone cannot answer", async () => {
    const r = await staleTarget()
    const lines: string[] = []
    expect(
      await submittedPublicationPath(r.git, ["gated.ts"], r.head, [r.stale], {
        landed: async () => false,
        report: (line) => lines.push(line),
      }),
    ).toBe("gated.ts")
    expect(
      await submittedPublicationPath(r.git, ["gated.ts"], r.head, [r.stale], {
        landed: async () => {
          throw new Error("no origin/main in the clone")
        },
        report: (line) => lines.push(line),
      }),
    ).toBe("gated.ts")
    expect(lines).toEqual([
      `none of the head's 2 own commit(s) has landed per the queue clone; publication paths from the local target ${r.stale.slice(0, 12)}`,
      `the queue clone could not say what has landed (no origin/main in the clone); publication paths from the local target ${r.stale.slice(0, 12)}`,
    ])
    expect(LANDED_WALK_CAP).toBe(64)
  })
})
