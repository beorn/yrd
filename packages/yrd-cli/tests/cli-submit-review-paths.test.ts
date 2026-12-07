/**
 * @reach fs-walk <fixture-only: submit runs against a temporary local repository>
 * @failure 2026-12-05 (hh 41086, @chief 7c0f955e): three changes touching a path the queue gates on an exact-head
 *          CTO GO were submitted without --cto-verdict and failed only at merge, after their checks had run.
 * @level   l2 (the public CLI, a real remote and a real event queue)
 * @consumer seats running yrd submit on a change that touches a review-gated path
 * @testonly none
 */

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listQueueIntents } from "@yrd/queue-core"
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
// oxlint-disable-next-line react-hooks/rules-of-hooks -- a vitest fixture, not a React hook
useFixtureService()

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

const VERDICT = "b9eca590-76c8-457a-a45a-d010e3f3801d"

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

/** A queue whose declaration gates `gated/**`, with one branch that changes `path`. */
async function world(branch: string, path: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-review-paths-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "submit-review@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(
    join(work, ".yrd.yml"),
    "publication-review-paths:\n  - gated/**\nverdict-paths:\n  - batched/**\nchecks:\n  - verify:\n      run: test -f .yrd.yml\n",
  )
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "initial main"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  await birthEventQueue(work, "main", { localStore: false })
  await git(["checkout", "--quiet", "-b", branch])
  mkdirSync(join(work, path, ".."), { recursive: true })
  writeFileSync(join(work, path), "changed\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", `${branch} changes ${path}`])
  return work
}

const filed = async (work: string): Promise<number> =>
  listQueueIntents((await resolveQueueWorkdir(work, "main", process.env)).workdir).length

describe("yrd submit names a missing --cto-verdict before anything is queued (hh 41086)", () => {
  it("refuses a gated path without --cto-verdict, naming the path and the flag, and files nothing", async () => {
    const work = await world("task/gated", "gated/core.ts")
    const refused = await yrd(work, "submit", "task/gated", "--submitter", "@dev/5", "--json")
    expect(refused.exitCode, refused.report).not.toBe(0)
    expect(refused.stderr, refused.report).toContain(
      "gated/core.ts requires an exact-head CTO GO or a GO for a proven equivalent; submit with --cto-verdict <message-id>",
    )
    expect(refused.stderr, refused.report).toContain("nothing was submitted")
    expect(await filed(work)).toBe(0)
  })

  it("files the same change when --cto-verdict names the GO", async () => {
    const work = await world("task/gated", "gated/core.ts")
    const sent = await yrd(work, "submit", "task/gated", "--submitter", "@dev/5", "--cto-verdict", VERDICT, "--json")
    expect(sent.exitCode, sent.report).toBe(0)
    expect(JSON.parse(sent.stdout)).toMatchObject({ requested: true, branch: "task/gated", review: VERDICT })
    expect(await filed(work)).toBe(1)
  })

  it("refuses a verdict-paths path without --cto-verdict the same way, and files it with one (hh 41357)", async () => {
    const work = await world("task/batched", "batched/page.ts")
    const refused = await yrd(work, "submit", "task/batched", "--submitter", "@dev/5", "--json")
    expect(refused.exitCode, refused.report).not.toBe(0)
    expect(refused.stderr, refused.report).toContain("batched/page.ts requires an exact-head CTO GO")
    expect(await filed(work)).toBe(0)
    const sent = await yrd(work, "submit", "task/batched", "--submitter", "@dev/5", "--cto-verdict", VERDICT, "--json")
    expect(sent.exitCode, sent.report).toBe(0)
    expect(await filed(work)).toBe(1)
  })

  it("asks for no flag when the change touches no gated path", async () => {
    const work = await world("task/open", "open/readme.md")
    const sent = await yrd(work, "submit", "task/open", "--submitter", "@dev/5", "--json")
    expect(sent.exitCode, sent.report).toBe(0)
    expect(await filed(work)).toBe(1)
  })

  it("says the same at --dry-run, so a seat can ask before it submits", async () => {
    const work = await world("task/gated", "gated/core.ts")
    const refused = await yrd(work, "submit", "task/gated", "--submitter", "@dev/5", "--dry-run")
    expect(refused.exitCode, refused.report).not.toBe(0)
    expect(refused.stderr, refused.report).toContain("gated/core.ts requires an exact-head CTO GO")
  })
})
