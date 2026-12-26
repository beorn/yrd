/**
 * @failure 2026-12-21 (hh 47345, @cto 8704c99f): hightea merged 90b0568e and 907975c24e with no colleague PASS. The
 *          rule lived only in a .yrd.yml comment; nothing read it.
 * @level   l2 (the public CLI submit against real local repositories and a real service root)
 * @consumer every submit to a queue that declares pass-required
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

const PASS_ID = "0a0a0a0a-0000-4000-8000-000000000000"
const AUTHOR_PASS_ID = "0d0d0d0d-0000-4000-8000-000000000000"

async function fixture(yrdYml: string | undefined, message = "task/change", issuesYml?: string) {
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-pass-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await gitIn(root)(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await gitIn(root)(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "submit-pass@yrd.test"])
  writeFileSync(join(work, "readme.txt"), "a repository\n")
  if (yrdYml !== undefined) writeFileSync(join(work, ".yrd.yml"), yrdYml)
  if (issuesYml !== undefined) writeFileSync(join(work, "issues.yml"), issuesYml)
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "initial main"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  await git(["checkout", "--quiet", "-b", "task/change"])
  writeFileSync(join(work, "change.txt"), "a change\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", message])
  const head = (await git(["rev-parse", "HEAD"])).trim()
  const author = (await git(["log", "-1", "--format=%an"])).trim()
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)
  markQueueServed(workdir)
  await gitIn(root)(["clone", "--quiet", remote, join(workdir, "repo")])
  const asked: { receipt: string; head: string; author: string }[] = []
  const run = async (...extra: string[]) => {
    let stdout = ""
    let stderr = ""
    const io: YrdCliIO = {
      localBranchProtections: null,
      readPassVerdict: async (receipt, submitted, author) => {
        asked.push({ receipt, head: submitted, author })
        return receipt === PASS_ID
          ? { kind: "pass", sender: "@dev/fixer" }
          : { kind: "refuse", reason: `--pass ${receipt} is from ${author}, who wrote this head` }
      },
      color: false,
      cwd: realpathSync(work),
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    }
    const argv = [process.execPath, YRD_ENTRY, "submit", "task/change", "--submitter", "@dev/8", "--queue", "main"]
    const exitCode = await runYrdProcess([...argv, ...extra], io)
    return { exitCode, out: stdout + stderr, stdout }
  }
  return { git, run, head, author, asked }
}

it("a queue that declares pass-required refuses a head without --pass, and admits one with a colleague's PASS", async () => {
  // 47630: the declaration also names an event this Yrd no longer has. It is said once, and the rest still counts.
  const { run, head, author, asked } = await fixture(
    "pass-required: true\nnotify:\n  - gone: {on: [retired-root-written], run: 'true'}\n",
  )
  const missing = await run()
  expect(missing.exitCode, missing.out).not.toBe(0)
  expect(missing.out.match(/gone: retired-root-written/gu), missing.out).toHaveLength(1)
  expect(missing.out).toContain(
    `this queue requires --pass <message id>: a colleague’s PASS verdict naming head ${head}`,
  )
  expect(missing.stdout).not.toContain("submit requested locally")
  const own = await run("--pass", AUTHOR_PASS_ID)
  expect(own.exitCode, own.out).not.toBe(0)
  expect(own.out).toContain("who wrote this head; nothing was submitted")
  const passed = await run("--pass", PASS_ID)
  expect(passed.exitCode, passed.out).toBe(0)
  expect(passed.out).toContain(`--pass ${PASS_ID} is @dev/fixer’s PASS for ${head.slice(0, 12)}`)
  expect(asked.at(-1)).toEqual({ receipt: PASS_ID, head, author })
}, 60_000)

it("a queue without pass-required submits a head with no --pass as before", async () => {
  const { run, asked } = await fixture(undefined)
  const submitted = await run()
  expect(submitted.exitCode, submitted.out).toBe(0)
  expect(submitted.stdout).toContain("submit requested locally")
  expect(asked).toHaveLength(0)
}, 60_000)

/** @failure 47868: from Dec 6 to 23, submit and its dry run accepted 46 changes that the queue then refused over their issue line. */
it.each([
  ["two issues in one commit", "Refs: 47867\nRefs: 47868", [], "conflicting issue bindings for task/change"],
  ["more than one word", "Refs: hh #47867", [], 'issue binding "hh #47867" at'],
  ["another issue than the commit's", "Refs: 47867", ["--issue", "47868"], "declared issue 47868 conflicts with 47867"],
])(
  "an issue line with %s is refused before anything is requested, in a dry run too",
  async (_, line, args, reason) => {
    const { git, run } = await fixture(undefined, `task/change\n\n${line}`)
    for (const dryRun of [["--dry-run"], []]) {
      const refused = await run(...args, ...dryRun)
      expect(refused.exitCode, refused.out).not.toBe(0)
      expect(refused.out).toContain(reason)
      expect(refused.stdout).toBe("")
    }
    await git(["update-ref", "-d", "refs/remotes/origin/main"])
    await git(["update-ref", "-d", "refs/heads/main"])
    const unread = await run(...args)
    expect(unread.exitCode, unread.out).toBe(0)
    expect(unread.out).toContain("so the issue line and review-gated paths were not checked at submit")
  },
  60_000,
)

it.each([
  ["is away", ["/no/such/provider", "<raw>"], true],
  ["gives up by itself", ["sh", "-c", "echo 'km: result budget exceeded' >&2; exit 3", "km", "<raw>"], true],
  ["knows one of two issues", ["sh", "-c", `[ "$1" != 47866 ] && printf '{"keys":["%s"]}' "$1"`, "km", "<raw>"], true],
  ["knows no such issue", ["sh", "-c", "echo 'no item matches' >&2; exit 1", "km", "<raw>"], false],
] as const)(
  "submit leaves the issue line to the queue unless the store answers; it %s",
  async (_, resolve, goesOn) => {
    const { git, run } = await fixture(undefined, "one\n\nRefs: 47867", JSON.stringify({ resolve }))
    await git(["commit", "--quiet", "--allow-empty", "-m", "two\n\nRefs: 47866"])
    const submitted = await run("--issue", "47868")
    expect(submitted.exitCode === 0, submitted.out).toBe(goesOn)
    expect(submitted.out).toContain("declared issue 47868 conflicts with 47867")
    expect(submitted.out.includes("submit goes on, because the issue store gave no answer here")).toBe(goesOn)
  },
  60_000,
)

/** @failure 48532: on Dec 24 a submit with a right number and wrong words was accepted, and its merge note never reached the issue. */
it("a submit goes to the issue its number names and says which, and is refused when the store has none", async () => {
  const answer = `[ "$1" = "#47867" ] && echo '{"keys":["@i/47867-a-new-title"]}' || { echo "no item matches \\"$1\\"" >&2; exit 3; }`
  const { run } = await fixture(undefined, "one", JSON.stringify({ resolve: ["sh", "-c", answer, "km", "<raw>"] }))
  const renamed = await run("--issue", "@i/47867-the-old-title", "--dry-run")
  expect(renamed.exitCode, renamed.out).toBe(0)
  expect(renamed.out).toContain("yrd: this change goes to @i/47867-a-new-title")
  const unknown = await run("--issue", "#99999")
  expect(unknown.exitCode, unknown.out).not.toBe(0)
  expect(unknown.out).toContain('no item matches "#99999"; nothing was submitted')
  expect(unknown.stdout).toBe("")
}, 60_000)
