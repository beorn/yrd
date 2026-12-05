/**
 * @reach fs-walk <fixture-only: submit refusal runs against a temporary local repository>
 * @failure Local submit claims admission, a conflicting request loses its refusal,
 *          or merge publishes an unqueued author branch instead of requiring local submit.
 * @level   l2 (the public CLI, a real remote and a real event queue)
 * @consumer seats running yrd submit when their branch conflicts with the target
 * @testonly none
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { changesRef, listQueueIntents, readQueueIntent, type SubmitIntent } from "@yrd/queue-core"
import { afterAll, describe, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY, useFixtureService } from "./support/yrd-entry.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import { resolveQueueWorkdir } from "../src/queue-location.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const roots: string[] = []
type SubmitReceipt = SubmitIntent & Readonly<{ requested: true; id: string; file: string }>
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

type World = Readonly<{ root: string; remote: string; work: string }>

async function yrd(
  work: string,
  ...args: string[]
): Promise<Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>> {
  let stdout = ""
  let stderr = ""
  const io: YrdCliIO = {
    localBranchProtections: null,
    color: false,
    cwd: work,
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
  }
  const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], io)
  return { exitCode, stdout, stderr, report: `yrd ${args.join(" ")} exited ${exitCode}\n${stdout}\n${stderr}` }
}

async function world(): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-conflict-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])

  const git = gitIn(work)
  await git(["config", "user.email", "submit-conflict@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])

  writeFileSync(join(work, ".yrd.yml"), "checks:\n  - verify:\n      run: test -f .yrd.yml\n")
  writeFileSync(join(work, "conflict.txt"), "base\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "initial main"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  // Since 25041 a queue is its event ref: submit refuses a target without one.
  await birthEventQueue(work, "main", { localStore: false })
  return { root, remote, work }
}

describe("yrd submit refusal when the branch conflicts with the target (28928)", () => {
  it("records a local request, then archives the queue's named merge-conflict without opening a change", async () => {
    const w = await world()
    const git = gitIn(w.work)

    // The branch moves conflict.txt one way...
    await git(["checkout", "--quiet", "-b", "task/conflict"])
    writeFileSync(join(w.work, "conflict.txt"), "branch side\n")
    await git(["add", "conflict.txt"])
    await git(["commit", "--quiet", "-m", "task/conflict: branch side"])

    // ...and the target moves the SAME line the other way.
    await git(["checkout", "--quiet", "main"])
    writeFileSync(join(w.work, "conflict.txt"), "main side\n")
    await git(["add", "conflict.txt"])
    await git(["commit", "--quiet", "-m", "main moves the same line"])
    await git(["push", "--quiet", "origin", "main"])

    const requested = await yrd(w.work, "submit", "task/conflict", "--submitter", "@dev/luna1", "--json")
    expect(requested.exitCode, requested.report).toBe(0)
    const receipt = JSON.parse(requested.stdout) as SubmitReceipt
    expect(receipt).toMatchObject({ requested: true, branch: "task/conflict" })
    expect(
      await git(["ls-remote", "--refs", "origin", "refs/heads/task/conflict", changesRef("main", "task/conflict")]),
    ).toBe("")
    const res = await yrd(w.work, "queue", "run", "--queue", "main")
    expect(`${res.stdout}${res.stderr}`).toContain("cannot be composed")
    expect(`${res.stdout}${res.stderr}`).toContain("merge-conflict")
    expect(res.stderr).toContain(receipt.file)
    expect(readQueueIntent(join(dirname(receipt.file), ".settled", basename(receipt.file)))).toMatchObject({
      outcome: { kind: "refused", reason: expect.stringContaining("merge-conflict") },
    })
    expect(await git(["ls-remote", "--refs", "origin", "refs/heads/task/conflict"])).toBe("")
  })

  /** @failure Merge bypasses the local submit boundary and publishes an unqueued author head.
   * @level l2 @consumer yrd merge callers with a local draft
   * Conflict refusal alone cannot distinguish a publication attempt from a local-submit cure.
   */
  it("requires a local submit for an unqueued head and preserves already-merged readback", async () => {
    const w = await world()
    const git = gitIn(w.work)
    const branch = "task/local-draft"
    await git(["checkout", "--quiet", "-b", branch])
    writeFileSync(join(w.work, "draft.txt"), "local draft\n")
    await git(["add", "draft.txt"])
    await git(["commit", "--quiet", "-m", "draft"])
    const before = await git(["ls-remote", "--refs", "origin"])
    const refused = await yrd(w.work, "merge", branch)
    expect(refused.exitCode, refused.report).toBe(2)
    expect(refused.stderr).toContain(`yrd submit '${branch}' --queue`)
    expect(await git(["ls-remote", "--refs", "origin"])).toBe(before)
    const { workdir } = await resolveQueueWorkdir(w.work, "main", process.env)
    expect(listQueueIntents(workdir)).toEqual([])

    const requested = await yrd(w.work, "submit", branch, "--json")
    expect(requested.exitCode, requested.report).toBe(0)
    const consumed = await yrd(w.work, "queue", "run", "--queue", "main", "--json")
    expect(consumed.exitCode, consumed.report).toBe(0)
    expect(JSON.parse(consumed.stdout)).toMatchObject({ merged: [branch] })
    const already = await yrd(w.work, "merge", branch, "--json")
    expect(already.exitCode, already.report).toBe(0)
    expect(JSON.parse(already.stdout)).toMatchObject({ branch, state: "merged" })
  })
})
