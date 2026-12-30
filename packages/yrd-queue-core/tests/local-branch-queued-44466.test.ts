/**
 * @failure `yrd env close` under the seat sandbox could not delete the environment's branch: git takes the common
 * dir's packed-refs.lock for every ref delete and the sandbox keeps that directory read-only, so the retirement failed
 * and the branch was left with nothing recording it (hh#44466 part 4). `yrd drop --local` failed the same way, with
 * no environment to file on; it now holds the tip under refs/yrd-local/<queue>/dropped/<branch> first (hh#43896 2c).
 * @level l2 (real repository, a common dir git may not create packed-refs.lock in, the shared retirement policy over
 * git-super's removeBranch)
 * @consumer `yrd env close` (retireMergedRootAuthor) and `yrd drop --local`; the shared-main updater drains the request
 * @testonly none
 * retire-when: the seat sandbox grants ref deletes in the common dir, or env close stops retiring its branch.
 * The run.test.ts retirement cases always take the lock, so none sees a queued outcome or its report.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

    // hh#43896 2c (@cto 1c964529): `yrd drop --local` in a sandboxed seat has no environment. It holds the tip under
    // refs/yrd-local/<queue>/dropped/<branch> (a loose ref, reflog naming seat and reason) and queues on that hold.
    it("holds the tip under the dropped namespace, then queues the delete on that hold", async () => {
      const { work, git, branch, tip, log, input, logs } = await deniedLockRepository()
      const gitDir = join(work, ".git")
      const config = readFileSync(join(gitDir, "config"), "utf8")
      const dropped = `refs/yrd-local/main/dropped/${branch}`

      const result = await retireLocalBranch({
        ...input,
        actor: "@dev/fixer",
        reason: "scratch work",
        queueRefDelete: { hold: { commonDirectory: gitDir, queue: "main" } },
      })
      log.finish()

      expect(result).toMatchObject({ outcome: "queued", held: dropped })
      expect(result.detail).toContain(`${dropped} holds the tip`)
      expect(await refAt(git, `refs/heads/${branch}`)).toBe(tip)
      await git(["merge-base", "--is-ancestor", tip, dropped])
      expect(existsSync(join(gitDir, dropped))).toBe(true)
      const reflog = readFileSync(join(gitDir, "logs", dropped), "utf8")
      expect(reflog).toContain(`yrd local drop ${branch} by @dev/fixer: scratch work`)
      expect(existsSync(join(gitDir, "packed-refs"))).toBe(false)
      expect(readFileSync(join(gitDir, "config"), "utf8")).toBe(config)
      const [request] = listRefDeleteRequests(gitDir)
      const filed = readRefDeleteRequest(request ?? "")
      expect(filed).toMatchObject({ ref: `refs/heads/${branch}`, tip, requester: "@dev/fixer", held: dropped })
      expect(filed.env).toBeUndefined()
      const rows = readRunLog(logs, log.id).filter((row) => row.kind === "local-branch-retirement")
      expect(rows.at(-1)).toMatchObject({ outcome: "queued", request, held: dropped })
    })

    it("fails loudly, naming the dropped ref's path, and queues nothing when the hold cannot be written", async () => {
      const { work, git, branch, tip, input } = await deniedLockRepository()
      const gitDir = join(work, ".git")
      const dropped = `refs/yrd-local/main/dropped/${branch}`
      // An earlier drop of a branch named `task` holds the ref's parent path, so git cannot create this one.
      await git(["update-ref", "refs/yrd-local/main/dropped/task", tip])

      const result = await retireLocalBranch({
        ...input,
        queueRefDelete: { hold: { commonDirectory: gitDir, queue: "main" } },
      })
      input.log.finish()

      expect(result.outcome).toBe("failed")
      expect(result.reason).toContain(join(gitDir, dropped))
      expect(result.reason).toContain("no delete queued")
      expect(await refAt(git, `refs/heads/${branch}`)).toBe(tip)
      expect(listRefDeleteRequests(gitDir)).toEqual([])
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

it.each(["is an alias of the branch itself", "goes after its last read"])(
  "keeps a branch whose kept name %s",
  async (how) => {
    const { work, git, branch, tip, input } = await deniedLockRepository()
    const gitDir = join(work, ".git")
    chmodSync(gitDir, 0o755)
    const dropped = `refs/yrd-local/main/dropped/${branch}`
    const alias = how.startsWith("is an alias")
    if (alias) await git(["symbolic-ref", dropped, `refs/heads/${branch}`])
    let gone = false
    const racing = Object.assign(async (args: readonly string[], stdin?: string) => {
      if (!alias && args.includes("symbolic-ref") && args.includes(`refs/heads/${branch}`)) {
        await git(["update-ref", "-d", dropped])
        gone = true
      }
      return await git(args, stdin)
    }, git)
    const keep = { commonDirectory: gitDir, queue: "main" }
    const disposition = {
      kind: "landed" as const,
      target: tip,
      proof: { kind: "content" as const, via: "patch-id" as const, keep },
    }
    const result = await retireLocalBranch({ ...input, git: racing, disposition })
    input.log.finish()

    expect(result.outcome, JSON.stringify(result)).toBe(alias ? "kept" : "failed")
    expect(`${result.reason} ${result.detail}`).toContain(alias ? "is an alias of" : dropped)
    expect(gone).toBe(!alias)
    expect(await refAt(git, `refs/heads/${branch}`)).toBe(tip)
  },
)
