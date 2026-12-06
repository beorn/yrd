/**
 * @reach fs-walk <fixture-only: a temporary bare remote, an author clone and a fake issues.yml provider>
 * @failure A merged change whose `Closes:` line sits outside Git's trailer block (a later `Co-Authored-By:`
 *          paragraph ends the block) is silently left open, and the merge still records the branch row `fulfilled`
 *          and post-merge `succeeded` — the hightea #41065 shape (2026-12-06, hh #41103).
 * @level l2 (the real `yrd queue up` service against a bare remote and an issues.yml provider)
 * @consumer Yrd post-merge closer classifying a landing that yields no closing reference (hh 41103)
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { safeRemoveSync } from "removely"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { createEventStore, createEventQueue, readConfig, submit } from "@yrd/queue-core"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

const fakeProvider = join(import.meta.dirname, "support", "fake-issues-provider.ts")

const world = async () => {
  const root = mkdtempSync(join(tmpdir(), "yrd-41103-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const repo = join(root, "author")
  const workdir = join(root, "queue")
  mkdirSync(workdir)
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, repo])
  const git = gitIn(repo)
  const closeCalls = join(root, "close-calls.jsonl")
  await git(["config", "user.email", "provider@yrd.test"])
  await git(["config", "user.name", "fixture"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(repo, ".yrd.yml"), JSON.stringify({}))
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
    }),
  )
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "queue"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { remote: "origin", branch: "main" })
  if (config === undefined) throw new Error("fixture queue lost config")
  const store = createEventStore(repo, "origin", git.selection)
  await createEventQueue(store, "main", target, config, new Date())
  return { root, repo, workdir, git, closeCalls }
}

const closedKeys = (path: string): string[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\t")[0] as string)
    : []

type Attempt = {
  status: string
  merged?: string[]
  issueActions: Array<{ status: string; diagnostic?: string; commit?: string }>
}
const attempts = (workdir: string): Attempt[] =>
  readdirSync(join(workdir, "post-merge"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(workdir, "post-merge", name), "utf8")) as Attempt)

it("names a closing line Git did not treat as a trailer instead of reporting the merge fulfilled", async () => {
  const { repo, workdir, git, closeCalls } = await world()
  await git(["checkout", "--quiet", "-b", "task/orphan"])
  writeFileSync(join(repo, "composer.txt"), "a post the room never answers is refused to the composer\n")
  await git(["add", "composer.txt"])
  await git([
    "commit",
    "--quiet",
    "-m",
    "test(rooms): a post the room never answers reaches the page composer as a refusal\n\nCloses: issue-orphan\n\nCo-Authored-By: Fixture <fixture@yrd.test>",
  ])
  const landed = (await git(["rev-parse", "HEAD"])).trim()
  await submit(git, "origin", {
    branch: "task/orphan",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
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
            merged.push(...outcome.merged)
            if (!merged.includes("task/orphan")) return
            // The close attempt is the post-merge worker's, after the round returns; abort only once it has written
            // its own record, or the attempt dies before reading anything.
            await vi.waitFor(
              () =>
                expect(
                  attempts(workdir).some(
                    (attempt) => attempt.merged?.includes("task/orphan") && attempt.status !== "running",
                  ),
                ).toBe(true),
              { timeout: 20000 },
            )
            stop.abort()
          },
        },
        { workdir, json: true, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  expect(merged).toContain("task/orphan")
  expect(closedKeys(closeCalls), "a line outside the trailer block is not closing intent yet").toEqual([])
  const named = attempts(workdir)
    .flatMap((attempt) => attempt.issueActions)
    .find((action) => action.status === "failed" && (action.diagnostic ?? "").includes("outside the Git trailer block"))
  expect(named, "the merge says why the closer read nothing").toBeDefined()
  expect(named?.diagnostic).toContain(landed.slice(0, 12))
  expect(named?.diagnostic).toContain("issue-orphan")
  expect(named?.diagnostic, "the message names the cure, not only the defect").toContain(
    "same last paragraph as Co-Authored-By",
  )
}, 180_000)
