/**
 * @reach fs-walk <fixture-only: a temporary bare remote, a real author clone and its queue workdir>
 * @failure A round merges and the declared workflow never runs, runs on another commit, or holds without anyone
 *          being told, so production sits on an old release while the queue looks green (hh #42032).
 * @level l2 (the real `yrd queue up` service against a bare remote)
 * @consumer the `workflows:` runner the up service owns, and the notify entry that hears `workflow-page`
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { safeRemoveSync } from "removely"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { createEventQueue, createEventStore, readConfig, readWorkflowState, submit } from "@yrd/queue-core"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

it("runs the workflow on the merge a round made, and a hold reaches the workflow-page entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "yrd-42032-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const repo = join(root, "author")
  const workdir = join(root, "queue")
  const ran = join(root, "ran.txt")
  const paged = join(root, "paged.jsonl")
  mkdirSync(workdir)
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, repo])
  const git = gitIn(repo)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "fixture"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(
    join(repo, ".yrd.yml"),
    JSON.stringify({
      workflows: [
        {
          release: {
            on: ["merged"],
            run: `printf "%s %s\\n" "$YRD_WORKFLOW_MERGE_SHA" "$YRD_WORKFLOW_BY" >> ${ran}; echo "migration GO missing"; exit 5`,
            timeout: "1m",
          },
        },
      ],
      notify: [{ pager: { on: ["workflow-page"], run: `cat >> ${paged}; echo >> ${paged}` } }],
    }),
  )
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "queue declares a release workflow"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { remote: "origin", branch: "main" })
  if (config === undefined) throw new Error("fixture queue lost config")
  await createEventQueue(createEventStore(repo, "origin", git.selection), "main", target, config, new Date())

  await git(["checkout", "--quiet", "-b", "task/ship", "origin/main"])
  writeFileSync(join(repo, "feature.txt"), "shipped\n")
  await git(["add", "feature.txt"])
  await git(["commit", "--quiet", "-m", "feat: a change to release"])
  await submit(git, "origin", {
    branch: "task/ship",
    submitter: "@dev/7",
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
            if (!merged.includes("task/ship")) return
            await vi.waitFor(() => expect(existsSync(paged)).toBe(true), { timeout: 30_000 })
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

  const published = (await git(["ls-remote", "origin", "refs/heads/main"])).split("\t")[0] ?? ""
  // It ran once, on the merge the round published, and was not started by hand.
  expect(readFileSync(ran, "utf8").trim().split("\n"), diagnostics.join(" ")).toEqual([`${published} merge`])
  const hold = readWorkflowState(workdir, "release").hold
  expect(hold).toMatchObject({ mergeSha: published, reason: "migration GO missing" })
  const page = JSON.parse(readFileSync(paged, "utf8").trim().split("\n")[0] ?? "{}") as Record<string, unknown>
  expect(page).toMatchObject({
    record: "workflow-page",
    workflow: "release",
    mergeSha: published,
    outcome: "hold",
    reason: "migration GO missing",
    exit: 5,
  })
}, 180_000)
