/**
 * @reach fs-walk <fixture-only: submit runs against temporary local repositories and a service root>
 * @failure 2026-12-10 (hh 43649, @chief dff22882, @dev/28): from a Hightea worktree, bare `yrd submit` named
 *          `@in main -- bun yrd`, which reads shared main; the next refusal said to commit a branch that
 *          already has a full commit in the author's own checkout. The refusal named no way to select it.
 * @level   l2 (the public CLI submit against real repositories and a real service root)
 * @consumer seats submitting a branch from a worktree when the run was moved to another checkout
 * @testonly none
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { resolveQueueWorkdir } from "../src/queue-location.ts"
import type { YrdCliIO } from "../src/types.ts"
import { YRD_ENTRY, markQueueServed, useFixtureService } from "./support/yrd-entry.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
// oxlint-disable-next-line react-hooks/rules-of-hooks -- a vitest fixture, not a React hook
useFixtureService({ served: true })

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

/** A served queue fixture with two checkouts: `selected` (this run's) and `owning` (the caller's, holding the branch). */
async function twoCheckouts() {
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-wrong-checkout-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const selected = join(root, "selected")
  const owning = join(root, "owning")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, selected])
  const selectedGit = gitIn(selected)
  await selectedGit(["config", "user.email", "submit-wrong-checkout@yrd.test"])
  await selectedGit(["config", "user.name", "yrd"])
  writeFileSync(join(selected, "readme.txt"), "a repository\n")
  await selectedGit(["add", "."])
  await selectedGit(["commit", "--quiet", "-m", "initial main"])
  await selectedGit(["push", "--quiet", "origin", "main"])
  await selectedGit(["remote", "set-head", "origin", "main"])
  await seed(["clone", "--quiet", remote, owning])
  const owningGit = gitIn(owning)
  await owningGit(["config", "user.email", "submit-wrong-checkout@yrd.test"])
  await owningGit(["config", "user.name", "yrd"])
  await owningGit(["checkout", "--quiet", "-b", "task/change"])
  writeFileSync(join(owning, "change.txt"), "a change\n")
  await owningGit(["add", "."])
  await owningGit(["commit", "--quiet", "-m", "task/change"])
  const { workdir } = await resolveQueueWorkdir(selected, "main", process.env)
  markQueueServed(workdir)
  const run = async (caller: string, branch: string) => {
    let stdout = ""
    let stderr = ""
    const io: YrdCliIO = {
      localBranchProtections: null,
      color: false,
      cwd: selected,
      // The host launcher's own form (tools/yrd-runtime.mjs), so the test asserts the command a seat can type.
      formatYrdCommand: (argv, cwd) =>
        `cd ${cwd} && @in ${cwd} -- bun /landing/tools/yrd-runtime.mjs yrd ${argv.join(" ")}`,
      callerCwd: caller,
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    }
    const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, "submit", branch, "--submitter", "@dev/28"], io)
    return { exitCode, stdout, stderr }
  }
  return { selected: realpathSync(selected), owning: realpathSync(owning), run }
}

it("names the checkout it read and the command that selects the caller's owning worktree", async () => {
  const { selected, owning, run } = await twoCheckouts()

  const refused = await run(owning, "task/change")

  expect(refused.exitCode, refused.stdout + refused.stderr).not.toBe(0)
  expect(refused.stdout).not.toContain("submit requested locally")
  expect(refused.stderr).toContain(`task/change in ${selected} has no full commit head`)
  expect(refused.stderr).toContain(`${owning} is the checkout that holds the branch`)
  expect(refused.stderr).toContain(
    `cd ${owning} && @in ${owning} -- bun /landing/tools/yrd-runtime.mjs yrd submit task/change --submitter @dev/28`,
  )
}, 60_000)

it("keeps the plain missing-branch refusal when no checkout holds the branch", async () => {
  const { owning, run } = await twoCheckouts()

  const refused = await run(owning, "task/absent")

  expect(refused.exitCode, refused.stdout + refused.stderr).not.toBe(0)
  expect(refused.stderr).toContain("local branch task/absent")
  expect(refused.stderr).toContain("has no full commit head; commit it before submitting")
  expect(refused.stderr).not.toContain("is the checkout that holds the branch")
}, 60_000)
