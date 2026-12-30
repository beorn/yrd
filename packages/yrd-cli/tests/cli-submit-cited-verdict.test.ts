/**
 * @failure 2026-12-13 (hh 45064, @chief request, @cto/hightea ruling 8ffdcef0): hightea main 66c229f4 merged #45002
 *          citing Tribe verdict 61acca9a, whose text was an answer ("Then send the clean head"), not a GO. Submit
 *          never read the citation because the change touched no review-gated path, so the request carried it as
 *          `review` and nothing refused it.
 * @level   l2 (the public CLI submit against real local repositories and a real service root)
 * @consumer every submit that passes --cto-verdict; the merge gate keeps its own judge for gated changes
 * @reach   fs-walk <fixture-only: submit runs against temporary local repositories and a service root>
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

const ANSWER_ID = "61acca9a-0000-4000-8000-000000000000"
const GO_ID = "0b0b0b0b-0000-4000-8000-000000000000"
const OTHER_GO_ID = "0c0c0c0c-0000-4000-8000-000000000000"

/**
 * The merge gate's own reader, standing in with the shapes tools/yrd-cto-verdict.ts answers: a non-GO summary is a
 * refusal that names the verdict and its text; a GO names the head it approved.
 */
function verdictReader(head: string): NonNullable<YrdCliIO["readPublicationVerdict"]> {
  return async (id, submitted, _proveEquivalent, readAuthorship) => {
    if (id === ANSWER_ID) {
      return {
        kind: "refuse" as const,
        reason:
          `Tribe verdict ${id} from @cto does not start "GO <40-char sha>"; needs type=verdict from @cto whose ` +
          `summary starts 'GO <40-hex head sha>'; got type=answer, summary "Then send the clean head".`,
      }
    }
    if (id === OTHER_GO_ID) {
      return { kind: "go" as const, journalPath: "/test/tribe.db", approvedHead: "f".repeat(40) }
    }
    expect(await readAuthorship()).toEqual([{ repository: ".", commit: submitted, author: "yrd", actorSessions: [] }])
    return { kind: "go" as const, journalPath: "/test/tribe.db", approvedHead: head }
  }
}

/** A served queue fixture; `unservedTarget` leaves the clone with no origin/main so submit cannot read the target. */
async function fixture(options: { pushTarget: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-cited-verdict-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "submit-cited@yrd.test"])
  await git(["config", "user.name", "yrd"])
  writeFileSync(join(work, "readme.txt"), "a repository\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "initial main"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  if (!options.pushTarget) {
    // A clone whose origin/HEAD resolves, but with no `main` ref locally or at origin: the submit path that cannot
    // read review gating still owes the cited verdict a read.
    await git(["push", "--quiet", "origin", "main:base"])
    await git(["remote", "set-head", "origin", "base"])
    await git(["update-ref", "-d", "refs/remotes/origin/main"])
    await git(["update-ref", "-d", "refs/heads/main"])
  }
  await git(["checkout", "--quiet", "-b", "task/change"])
  writeFileSync(join(work, "change.txt"), "a change\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "task/change"])
  const head = (await git(["rev-parse", "HEAD"])).trim()
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)
  markQueueServed(workdir)
  const run = async (ctoVerdict: string) => {
    let stdout = ""
    let stderr = ""
    const io: YrdCliIO = {
      localBranchProtections: null,
      readPublicationVerdict: verdictReader(head),
      color: false,
      cwd: realpathSync(work),
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    }
    const exitCode = await runYrdProcess(
      [
        process.execPath,
        YRD_ENTRY,
        "submit",
        "task/change",
        "--submitter",
        "@dev/7",
        "--queue",
        "main",
        "--cto-verdict",
        ctoVerdict,
      ],
      io,
    )
    return { exitCode, stdout, stderr, head }
  }
  return { run }
}

it("refuses a cited verdict whose text is an answer, naming it and what it says", async () => {
  const { run } = await fixture({ pushTarget: true })

  const refused = await run(ANSWER_ID)

  expect(refused.exitCode, refused.stdout + refused.stderr).not.toBe(0)
  expect(refused.stdout).not.toContain("submit requested locally")
  expect(refused.stderr).toContain(ANSWER_ID)
  expect(refused.stderr).toContain("Then send the clean head")
  expect(refused.stderr).toContain("nothing was submitted")
}, 60_000)

it("refuses a cited GO that approves a different head", async () => {
  const { run } = await fixture({ pushTarget: true })

  const refused = await run(OTHER_GO_ID)

  expect(refused.exitCode, refused.stdout + refused.stderr).not.toBe(0)
  expect(refused.stderr).toContain(OTHER_GO_ID)
  expect(refused.stderr).toContain("f".repeat(40))
}, 60_000)

it("still submits when the cited verdict is a GO for the submitted head", async () => {
  const { run } = await fixture({ pushTarget: true })

  const submitted = await run(GO_ID)

  expect(submitted.exitCode, submitted.stdout + submitted.stderr).toBe(0)
  expect(submitted.stdout).toContain("submit requested locally")
}, 60_000)

it("reads the citation too when the author checkout has no local queue target", async () => {
  const { run } = await fixture({ pushTarget: false })

  const refused = await run(ANSWER_ID)

  expect(refused.exitCode, refused.stdout + refused.stderr).not.toBe(0)
  expect(refused.stderr).toContain(ANSWER_ID)
  expect(refused.stderr).toContain("Then send the clean head")
}, 60_000)
