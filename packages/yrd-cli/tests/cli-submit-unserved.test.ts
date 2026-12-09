/**
 * @reach fs-walk <fixture-only: submit runs against a temporary local repository and service root>
 * @failure 2026-12-06 (hh 41167, @chief eecada2a, @cto 08437e94): `yrd submit` from beorn/ahpd, a repository no queue
 *          service runs for, wrote its request file into a queue directory nothing reads and printed "submit
 *          requested locally". The change waited forever and nothing said so.
 * @level   l2 (the public CLI submit against a real repository and a real service root on disk)
 * @consumer seats running yrd submit in a repository that does not land through Yrd, or whose service is down
 * @testonly none
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import {
  HEARTBEAT_GRACE_MS,
  listQueueIntents,
  QUEUE_HEALTH_DOCUMENT,
  ROUND_LOCK,
  settleQueueIntent,
  stageQueueIntent,
} from "@yrd/queue-core"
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
useFixtureService({ served: false })

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

async function submitting(...args: string[]) {
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-unserved-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "submit-unserved@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, "readme.txt"), "a repository\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "initial main"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  await git(["checkout", "--quiet", "-b", "task/change"])
  writeFileSync(join(work, "change.txt"), "a change\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "task/change"])
  const run = async (...extra: string[]) => {
    let stdout = ""
    let stderr = ""
    const io: YrdCliIO = {
      localBranchProtections: null,
      color: false,
      cwd: work,
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    }
    const exitCode = await runYrdProcess(
      [process.execPath, YRD_ENTRY, "submit", "task/change", "--submitter", "@dev/1", ...args, ...extra],
      io,
    )
    return { exitCode, stdout, stderr }
  }
  return { work, run }
}

/**
 * Every path under the service root that belongs to this test's repository. The root is shared with the other test
 * files of the run, so the rest of it moves; each queue directory is named by its repository's path, and this
 * repository's path holds the test's own temporary directory name.
 */
function everything(root: string, own: string): readonly string[] {
  if (!existsSync(root)) return []
  return (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.includes(own)).sort()
}

it("refuses a repository whose queue no service has ever run, and writes nothing, the queue directory included", async () => {
  const { work, run } = await submitting()
  // The dry run is refused the same way, and it is also what lets the test learn the service root with nothing filed.
  const dry = await run("--dry-run")
  expect(dry.exitCode, dry.stdout + dry.stderr).not.toBe(0)
  expect(dry.stderr).toMatch(/has no queue: no Yrd round has ever run for it/u)
  const { workdir, resolution } = await resolveQueueWorkdir(work, "main", process.env)
  const own = basename(dirname(work))
  expect(workdir).toContain(own)
  expect(everything(resolution.root, own)).toEqual([])
  expect(existsSync(workdir)).toBe(false)

  const refused = await run()

  expect(refused.exitCode, refused.stdout + refused.stderr).not.toBe(0)
  expect(refused.stdout).not.toContain("submit requested locally")
  expect(refused.stderr).toMatch(/has no queue: no Yrd round has ever run for it/u)
  expect(refused.stderr).toContain("nothing was submitted")
  expect(refused.stderr).toContain(join(workdir, QUEUE_HEALTH_DOCUMENT))
  expect(refused.stderr).toContain(join(workdir, ROUND_LOCK))
  expect(everything(resolution.root, own)).toEqual([])
  expect(existsSync(workdir)).toBe(false)
}, 60_000)

it("accepts a queue whose service has gone quiet, and says how long ago it last wrote", async () => {
  const { work, run } = await submitting()
  await run("--dry-run")
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)
  markQueueServed(workdir)
  const quiet = new Date(Date.now() - HEARTBEAT_GRACE_MS - 42 * 60_000)
  utimesSync(join(workdir, QUEUE_HEALTH_DOCUMENT), quiet, quiet)

  const accepted = await run()

  expect(accepted.exitCode, accepted.stdout + accepted.stderr).toBe(0)
  expect(accepted.stdout).toContain("submit requested locally")
  expect(accepted.stderr).toMatch(/last showed a round 4[67] min ago, so its service may be down; the request waits/u)
  expect(listQueueIntents(workdir)).toHaveLength(1)
}, 60_000)

it("accepts a queue that has only ever run single rounds: the round lock alone shows it is served", async () => {
  const { work, run } = await submitting()
  await run("--dry-run")
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)
  mkdirSync(workdir, { recursive: true })
  writeFileSync(join(workdir, ROUND_LOCK), "{}\n")

  const accepted = await run()

  expect(accepted.exitCode, accepted.stdout + accepted.stderr).toBe(0)
  expect(accepted.stdout).toContain("submit requested locally")
  expect(accepted.stderr).not.toContain("may be down")
  expect(listQueueIntents(workdir)).toHaveLength(1)
}, 60_000)

/**
 * @failure 2026-12-08 (@dev/16 d4f3b33d, @chief): after a submit was settled refused, resubmitting the same branch
 *          printed the same "submit requested locally (request <id>)" line as a fresh filing, so a caller reading a
 *          stale refusal could not tell that a new request stood. The request did reach the queue; the words said
 *          nothing new had happened.
 * @level   l2 (the public CLI against a real service root)
 * @consumer seats resubmitting a head after a refused submit
 * @testonly none
 */
it("a resubmit after a refused request names the settled receipt it supersedes", async () => {
  const { work, run } = await submitting()
  await run("--dry-run")
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)
  markQueueServed(workdir)

  const first = await run()
  expect(first.exitCode, first.stderr).toBe(0)
  const [file] = listQueueIntents(workdir)
  expect(file).toBeDefined()
  const settled = settleQueueIntent(stageQueueIntent(file!), {
    kind: "refused",
    reason: "task/change: a withdrawal already stands; this local submit will not reopen it",
    at: "2026-12-08T06:56:21.226Z",
  })
  expect(existsSync(settled)).toBe(true)

  const again = await run()
  expect(again.exitCode, again.stderr).toBe(0)
  expect(again.stdout).toContain("submit requested locally")
  expect(again.stderr).toContain(
    `request ${basename(file!, ".json")} supersedes the refused submit request for task/change`,
  )
  expect(again.stderr).toContain("settled at 2026-12-08T06:56:21.226Z: task/change: a withdrawal already stands")
  expect(listQueueIntents(workdir)).toHaveLength(1)
}, 60_000)
