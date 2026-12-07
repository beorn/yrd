/**
 * @reach fs-walk <fixture-only: a temporary bare remote and an author clone>
 * @failure A change whose `Closes:` line sits outside Git's trailer block (a later `Co-Authored-By:` paragraph
 *          ends the block) was admitted and merged, and only the closer named it afterwards. Submit now refuses
 *          that shape before admission (8dbffaa2c, hh #41103); this test holds the refusal and its message.
 * @level l2 (the real submit against a bare remote)
 * @consumer Yrd submit admission refusing a body closing line (hh 41103)
 * @testonly none
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { safeRemoveSync } from "removely"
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

it("refuses a closing line outside the trailer block at submit, naming the branch and the commit", async () => {
  const { repo, git } = await world()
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
  const refused = await submit(git, "origin", {
    branch: "task/orphan",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  }).then(
    () => undefined,
    (error: unknown) => error as Error,
  )
  expect(refused, "a closing line outside the trailer block is refused before admission").toBeInstanceOf(Error)
  expect(refused?.message).toBe(
    `Closes: issue-orphan at ${landed} is in the body, not the last paragraph of task/orphan; ` +
      "move it under Co-Authored-By with no blank line between, then resubmit. " +
      "Without an editor, save the message after the blank line to <file> and run:\n" +
      "  git commit --amend -F <file>\n\n" +
      "test(rooms): a post the room never answers reaches the page composer as a refusal\n\n" +
      "Co-Authored-By: Fixture <fixture@yrd.test>\nCloses: issue-orphan",
  )
}, 60_000)
