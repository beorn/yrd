/**
 * @failure  A person cannot see a workflow's hold, end it, or run a workflow by hand; or a hand run or a clear is
 *           recorded under an actor the caller typed rather than the launcher's identity (hh #42032, @cto 5678640d).
 * @level    l1
 * @consumer `yrd workflow show | run | clear-hold`
 * @reach    fs-walk <fixture-only: a temporary repository and its queue workdir; no CODE checkout is walked>
 * @testonly none
 */
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY } from "./support/yrd-entry.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

const roots: string[] = []

afterAll(() => {
  for (const root of roots) safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
})
afterEach(() => {
  vi.unstubAllEnvs()
})

type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>

async function yrd(cwd: string, ...args: string[]): Promise<Ran> {
  let stdout = ""
  let stderr = ""
  const io: YrdCliIO = {
    localBranchProtections: null,
    color: false,
    cwd,
    stderr(text) {
      stderr += text
    },
    stdout(text) {
      stdout += text
    },
  }
  const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], io)
  return {
    exitCode,
    report: `yrd ${args.join(" ")} exited ${String(exitCode)}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
    stderr,
    stdout,
  }
}

/** A declared queue whose `release` workflow records who started it and exits with the code its fixture file names. */
async function queueWithARelease(): Promise<Readonly<{ work: string; head: string; out: string; code: string }>> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-workflow-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const out = join(root, "started-by.txt")
  const code = join(root, "exit-code.txt")
  writeFileSync(code, "0")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(
    join(work, ".yrd.yml"),
    "checks:\n  - verify:\n      run: test -f pass.txt\n" +
      "workflows:\n  - release:\n      on: [merged]\n" +
      `      run: 'printf "%s %s\\n" "$YRD_WORKFLOW_STARTED_BY" "$YRD_WORKFLOW_MERGE_SHA" > ${out}; echo "release refused"; exit "$(cat ${code})"'\n` +
      "      timeout: 1m\n",
  )
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares a release workflow"])
  await git(["push", "--quiet", "origin", "main"])
  await birthEventQueue(work)
  const head = (await git(["rev-parse", "HEAD"])).trim()
  return { work, head, out, code }
}

describe("yrd workflow (hh #42032)", () => {
  it("refuses a hand run with no launcher identity, and takes none from an argument", async () => {
    const { work, out } = await queueWithARelease()
    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "")
    const run = await yrd(work, "workflow", "run", "release")
    expect(run.exitCode, run.report).toBe(1)
    expect(run.stderr).toContain("needs an authenticated actor, and YRD_DEFAULT_SUBMITTER is unset")
    expect(() => readFileSync(out, "utf8")).toThrow()
    const named = await yrd(work, "workflow", "run", "release", "--by", "@cto")
    expect(named.exitCode, named.report).not.toBe(0)
  })

  it("runs a workflow by hand on the target's head under the launcher's identity", async () => {
    const { work, head, out } = await queueWithARelease()
    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "@dev/7")
    const run = await yrd(work, "workflow", "run", "release")
    expect(run.exitCode, run.report).toBe(0)
    expect(run.stdout).toBe(`release on ${head.slice(0, 12)} by @dev/7: done\n`)
    expect(readFileSync(out, "utf8")).toBe(`@dev/7 ${head}\n`)
    const show = await yrd(work, "workflow", "show")
    expect(show.stdout, show.report).toBe("release: idle\n")
  })

  /** @failure `yrd workflow clear-hold ../x` reaches a .json outside <workdir>/workflows (@cto cd5f9efe). */
  it("refuses a workflow name that is not a slug on both verbs, naming it", async () => {
    const { work } = await queueWithARelease()
    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "@dev/7")
    const clear = await yrd(work, "workflow", "clear-hold", "../x")
    expect(clear.exitCode, clear.report).toBe(1)
    expect(clear.stderr).toContain('workflow name "../x" is not a slug')
    const run = await yrd(work, "workflow", "run", "../x")
    expect(run.exitCode, run.report).toBe(1)
    expect(run.stderr).toContain('workflow name "../x" is not a slug')
  })

  it("names the declared workflows when asked for one that is not", async () => {
    const { work } = await queueWithARelease()
    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "@dev/7")
    const run = await yrd(work, "workflow", "run", "deploy")
    expect(run.exitCode, run.report).toBe(1)
    expect(run.stderr).toContain("declares no workflow deploy (it declares release)")
  })

  it("shows a hold, refuses its clear without an identity, and clears it with one", async () => {
    const { work, head, code } = await queueWithARelease()
    writeFileSync(code, "5")
    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "@dev/7")
    const run = await yrd(work, "workflow", "run", "release")
    expect(run.exitCode, run.report).toBe(1)
    expect(run.stdout).toContain(": hold")

    const show = await yrd(work, "workflow", "show", "--json")
    const shown = JSON.parse(show.stdout) as {
      workflows: Array<{ name: string; hold?: { mergeSha: string; reason: string } }>
    }
    expect(shown.workflows[0], show.report).toMatchObject({
      name: "release",
      hold: { mergeSha: head, reason: "release refused" },
    })

    // A held workflow refuses another hand run rather than running over the hold.
    const again = await yrd(work, "workflow", "run", "release")
    expect(again.exitCode, again.report).toBe(1)

    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "")
    const refused = await yrd(work, "workflow", "clear-hold", "release")
    expect(refused.exitCode, refused.report).toBe(1)
    expect(refused.stderr).toContain("YRD_DEFAULT_SUBMITTER is unset")

    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "@dev/7")
    const cleared = await yrd(work, "workflow", "clear-hold", "release")
    expect(cleared.exitCode, cleared.report).toBe(0)
    expect(cleared.stdout).toContain(`cleared release's hold (set `)
    expect(cleared.stdout).toContain(`on ${head.slice(0, 12)}: release refused)`)
    const after = await yrd(work, "workflow", "show")
    expect(after.stdout, after.report).not.toContain("HELD")
  })
})
