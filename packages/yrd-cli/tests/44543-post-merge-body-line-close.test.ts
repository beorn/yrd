/**
 * @reach fs-walk <fixture-only: a temporary bare remote and a real author clone with an issues.yml>
 * @failure A merged change left its issue open because its `Closes:` line sat in a paragraph before
 *          `Co-Authored-By:`, where Git does not read it as a trailer (hightea #44486, dev #44456, hightea #44542 on
 *          2026-12-11): the closer retried three times, paged, and the submitter closed it by hand.
 * @level l2 (the real `yrd queue up` service against a bare remote and an issues.yml provider)
 * @consumer Yrd post-merge closer reading closing intent from a merged commit's body line (hh 44543, @cto 184cf09e)
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { safeRemoveSync } from "removely"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import type { IssueEventLaunch, IssueEventLaunchInput } from "../src/issue-event-edge.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { createEventStore, createEventQueue, readConfig, submit } from "@yrd/queue-core"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

const fakeProvider = join(import.meta.dirname, "support", "fake-issues-provider.ts")
const CO_AUTHOR = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"

/** One queue on a bare remote and an author clone whose provider resolves a raw to itself and logs each close key. */
const world = async () => {
  const root = mkdtempSync(join(tmpdir(), "yrd-44543-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const repo = join(root, "author")
  const workdir = join(root, "queue")
  mkdirSync(workdir)
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, repo])
  const git = gitIn(repo)
  const closeCalls = join(root, "close-calls.tsv")
  await git(["config", "user.email", "provider@yrd.test"])
  await git(["config", "user.name", "fixture"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(repo, ".yrd.yml"), "{}")
  writeFileSync(
    join(repo, "issues.yml"),
    JSON.stringify({
      resolve: [process.execPath, fakeProvider, "resolve", "<raw>"],
      close: [
        "sh",
        "-c",
        'printf "%s\\t%s\\n" "$1" "$3" >> "$4"; printf \'{"applied":true}\\n\'',
        "close",
        "<key>",
        "<reason>",
        "<id>",
        closeCalls,
      ],
      event: ["sh", "-c", "exit 0", "event", "<kind>", "<raw>", "<source>", "<text>", "<id>"],
    }),
  )
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "queue"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { remote: "origin", branch: "main" })
  if (config === undefined) throw new Error("fixture queue lost config")
  await createEventQueue(createEventStore(repo, "origin", git.selection), "main", target, config, new Date())
  return { repo, workdir, git, closeCalls }
}

const closedKeys = (path: string): string[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\t")[0] as string)
    : []

/** Commit `message` on `branch`, submit it, and run the queue service until `settled` holds after its merge. */
const land = async (branch: string, message: string, settled: (diagnostics: string) => void) => {
  const fixture = await world()
  const { repo, workdir, git } = fixture
  await git(["checkout", "--quiet", "-b", branch, "origin/main"])
  writeFileSync(join(repo, "change.txt"), `${branch}\n`)
  await git(["add", "change.txt"])
  await git(["commit", "--quiet", "-m", message])
  await submit(git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
  await git(["checkout", "--quiet", "main"])
  const launch = (input: IssueEventLaunchInput): IssueEventLaunch => ({
    launched: true,
    log: `${input.workdir}/logs/issue-events/${input.opId}.log`,
  })
  const stop = new AbortController()
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            if (!outcome.merged.includes(branch)) return
            await vi.waitFor(() => settled(diagnostics.join("")), { timeout: 20000 })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: launch, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }
  return { ...fixture, said: diagnostics.join("") }
}

it(
  "a closing line with no colon is reported with the colon form and closes nothing (hh 45185)",
  async () => {
    const branch = "task/colonless-close"
    const message = `fix: the reader\n\nCloses #45185\n\n${CO_AUTHOR}`
    const { closeCalls, said } = await land(branch, message, (diagnostics) =>
      expect(diagnostics).toMatch(/closer did not run/u),
    )
    expect(closedKeys(closeCalls), said).toEqual([])
    expect(said).toContain("Closes #45185 at ")
    expect(said).toContain('CURE: write "Closes: #45185"')
    expect(said).not.toContain("outside the Git trailer block")
  },
  180_000,
)

it(
  "prose that names no issue number is not read as a closing line with no colon (hh 45185)",
  async () => {
    const branch = "task/prose-no-colon"
    const message = `fix: the reader\n\nFixes @cto finding\n\n${CO_AUTHOR}`
    const { closeCalls, said } = await land(branch, message, (diagnostics) =>
      expect(diagnostics).toMatch(/names no issue/u),
    )
    expect(closedKeys(closeCalls)).toEqual([])
    expect(said).not.toContain("closer did not run")
  },
  180_000,
)

it.each([
  ["hightea #44486", "#44486"],
  ["dev #44456", "44456"],
])(
  "a Closes: paragraph before Co-Authored-By closes its issue (%s shape)",
  async (_shape, issue) => {
    const branch = `task/body-line-${issue.replace("#", "")}`
    const message = `fix: the change\n\nCloses: ${issue}\n\n${CO_AUTHOR}`
    const { closeCalls, said } = await land(branch, message, (diagnostics) =>
      expect(diagnostics).toMatch(/closed from a body line|closer did not run/u),
    )
    expect(closedKeys(closeCalls), said).toEqual([issue])
    expect(said).toContain(`Closes: ${issue}`)
    expect(said).toContain("closed from a body line, not a trailer")
    expect(said).not.toContain("closer did not run")
  },
  180_000,
)

it.each([
  ["a prose mention", "this closes the gap in the reader"],
  ["a quoted closing line", "> Closes: #44486"],
  [
    "a revert's quoted message",
    "This reverts commit 0123456789abcdef0123456789abcdef01234567, whose message read:\nCloses: #44486",
  ],
])(
  "%s closes nothing (hh 44543)",
  async (shape, body) => {
    const subject = shape.startsWith("a revert") ? 'Revert "fix: the reader"' : "fix: the reader"
    const message = `${subject}\n\n${body}\n\n${CO_AUTHOR}`
    // The revert carries an unquoted-looking closing line, so the closer says it did not run (or, unfixed, closes it);
    // the other two carry no closing line at all, so the landing ends with its merged event naming no issue.
    const settledBy = shape.startsWith("a revert") ? /closer did not run|closed from a body line/u : /names no issue/u
    const { closeCalls, said } = await land(`task/${shape.replace(/[^a-z]+/gu, "-")}`, message, (diagnostics) =>
      expect(diagnostics).toMatch(settledBy),
    )
    expect(closedKeys(closeCalls)).toEqual([])
    expect(said).not.toContain("closed from a body line")
  },
  180_000,
)

it.each(["Closes: the gap in the reader", "Fixes: flake", "Closes: it"])(
  "a body line %s names no issue key, so submit refuses it before the merge (hh 44543)",
  async (line) => {
    const fixture = await world()
    const branch = "task/no-issue-key"
    await fixture.git(["checkout", "--quiet", "-b", branch, "origin/main"])
    await fixture.git(["commit", "--quiet", "--allow-empty", "-m", `fix: the reader\n\n${line}\n\n${CO_AUTHOR}`])
    await expect(
      submit(fixture.git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } }),
    ).rejects.toThrow(`issue binding ${JSON.stringify(line.slice(line.indexOf(": ") + 2))} at `)
  },
)
