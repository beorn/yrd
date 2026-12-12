/**
 * @failure `yrd env close` under the seat sandbox could not delete the environment's branch: git takes the common
 * dir's packed-refs.lock for every ref delete and the sandbox keeps that directory read-only, so the retirement failed
 * and the branch was left with nothing recording it (hh#44466 part 4).
 * @level l2 (real repository, a common dir git may not create packed-refs.lock in, the shared retirement policy over
 * git-super's removeBranch)
 * @consumer `yrd env close` (retireMergedRootAuthor); the shared-main updater drains the filed request
 * @testonly none
 * retire-when: the seat sandbox grants ref deletes in the common dir, or env close stops retiring its branch.
 * The run.test.ts retirement cases always take the lock, so none sees a queued outcome or its report.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { listRefDeleteRequests, readRefDeleteRequest } from "git-super/ref-delete-requests"
import { openLog, readRunLog, refAt, retireLocalBranch } from "../src/index.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) {
    chmodSync(join(root, "work", ".git"), 0o755)
    rmSync(root, { recursive: true, force: true })
  }
})

const env = { path: "/bays/probe", admin: "probe", bay: "probe", openedAt: "2026-12-11T10:00:00.000Z" }

async function deniedLockRepository() {
  const root = mkdtempSync(join(tmpdir(), "yrd-queued-44466-"))
  roots.push(root)
  const work = join(root, "work")
  await gitIn(root)(["init", "--quiet", "--initial-branch=main", work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  writeFileSync(join(work, "target.txt"), "base\n")
  await git(["add", "target.txt"])
  await git(["commit", "--quiet", "-m", "base"])
  const tip = (await git(["rev-parse", "HEAD"])).trim()
  const branch = "task/env-probe"
  await git(["branch", branch, tip])
  // What the sandbox refuses: creating the root packed-refs.lock that every ref delete takes (EACCES). A lock another
  // git merely holds is waited out, not queued (@cto pmr-1211-H row 6), so it no longer stands in for the sandbox.
  mkdirSync(join(work, ".git", "yrd-worktree-mutations"), { recursive: true })
  chmodSync(join(work, ".git"), 0o555)
  const log = openLog(join(root, "logs"))
  const input = {
    repo: work,
    git,
    branch,
    tip,
    actor: "@dev/fixer",
    reason: "merged",
    log,
    protections: async () => [],
    disposition: { kind: "merged" as const, base: tip, target: tip },
  }
  return { work, git, branch, tip, log, input, logs: join(root, "logs") }
}

// Root ignores directory modes, so it cannot see the refusal a sandboxed seat sees: skipped by name, not passed.
describe.skipIf(process.getuid?.() === 0)(
  "hh#44466 part 4: env close's branch delete under a refused packed-refs.lock",
  () => {
    it("files the delete for the shared-main updater and reports it queued, never removed", async () => {
      const { work, git, branch, tip, log, input, logs } = await deniedLockRepository()

      const result = await retireLocalBranch({ ...input, queueRefDelete: { env } })
      log.finish()

      expect(result.outcome).toBe("queued")
      expect(result.detail).toContain("queued for the shared-main updater")
      expect(result.detail).not.toMatch(/\b(deleted|removed)\b/u)
      expect(await refAt(git, `refs/heads/${branch}`)).toBe(tip)
      const [request] = listRefDeleteRequests(join(work, ".git"))
      expect(result.request).toBe(request)
      expect(readRefDeleteRequest(request ?? "")).toMatchObject({
        ref: `refs/heads/${branch}`,
        tip,
        requester: "@dev/fixer",
        reason: "merged",
        env,
      })
      // The journal row says queued and names the request, so a reader of the run never sees a deletion.
      const rows = readRunLog(logs, log.id).filter((row) => row.kind === "local-branch-retirement")
      expect(rows.at(-1)).toMatchObject({ outcome: "queued", request })
    })

    it("stays a loud failure with no environment link, and files nothing", async () => {
      const { work, git, branch, tip, input } = await deniedLockRepository()

      const result = await retireLocalBranch(input)
      input.log.finish()

      expect(result.outcome).toBe("failed")
      expect(result.reason).toContain("packed-refs.lock")
      expect(await refAt(git, `refs/heads/${branch}`)).toBe(tip)
      expect(existsSync(join(work, ".git", "yrd-worktree-mutations", "ref-deletes"))).toBe(false)
    })
  },
)
