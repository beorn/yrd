/**
 * @failure hh #40878: the hh-dev queue's first App-route run stopped with "git-super carrier: git commit-tree ...
 *          unable to auto-detect email address": the credential policy drops inherited GIT_AUTHOR_* and cuts
 *          global config, so a queue commit had no author unless the queue-owned store carried one.
 * @level   l2 (real repositories, the real policy environment, a real derive carrier and a real merge commit)
 * @consumer the queue round's `before` (queue-core-commands.ts), which writes the declared actor every round
 * @testonly none
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { gitTransportEnvironment } from "@yrd/process"
import { composeGitlinkCarrier } from "git-super/gitlink-carrier"
import { createLocalGitProcess } from "git-super/process"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { applyQueueIdentity, declaredQueueIdentity, type QueueIdentity } from "../src/queue-identity.ts"

const roots: string[] = []
// raw-delete-allow: this test's own mkdtemp roots under tmpdir(); vendor/yrd has no removely dependency (mirror.test.ts does the same)
afterAll(() => roots.forEach((root) => rmSync(root, { force: true, recursive: true })))

/** A caller environment that WOULD supply a human author, plus the queue's credential policy over it. */
const POLICY = gitTransportEnvironment(
  {
    ...process.env,
    GIT_AUTHOR_NAME: "A Human",
    GIT_AUTHOR_EMAIL: "human@example.invalid",
    GIT_COMMITTER_NAME: "A Human",
    GIT_COMMITTER_EMAIL: "human@example.invalid",
  },
  "!f() { printf 'quit=1\\n\\n'; }; f",
)

const raw = (cwd: string, args: string[], env: NodeJS.ProcessEnv = POLICY, input?: string): string => {
  const run = spawnSync("git", args, { cwd, env, encoding: "utf8", ...(input === undefined ? {} : { input }) })
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`)
  return run.stdout.trim()
}

/** A store with one commit, built outside the policy (the fixture has its own identity). */
function store(): Readonly<{ repo: string; base: string }> {
  const root = mkdtempSync(join(tmpdir(), "yrd-queue-identity-"))
  roots.push(root)
  const fixture = {
    ...process.env,
    GIT_AUTHOR_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "f@x",
    GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "f@x",
  }
  const repo = join(root, "repo")
  raw(root, ["init", "-q", "-b", "main", repo], fixture)
  writeFileSync(join(repo, "README"), "root\n")
  raw(repo, ["add", "README"], fixture)
  raw(repo, ["commit", "-q", "-m", "base"], fixture)
  return { repo, base: raw(repo, ["rev-parse", "HEAD"], fixture) }
}

/** The declared identity these rows commit as. */
const YRD: QueueIdentity = { name: "yrd", email: "yrd@hab1" }

const authorOf = (repo: string, commit: string) => raw(repo, ["log", "-1", "--format=%an <%ae>|%cn <%ce>", commit])

describe("the queue commits as its declared event actor (hh #40878)", () => {
  it("a fresh store: the derive carrier and a merge commit both record the declared actor, never the caller's", async () => {
    const { repo, base } = store()
    const applied = await applyQueueIdentity(gitIn(repo), YRD)
    expect(applied.corrected).toEqual(["user.name", "user.email"])

    const carrier = await composeGitlinkCarrier({
      git: createLocalGitProcess(POLICY),
      repo,
      base,
      pins: [],
      files: [
        { path: "derived", mode: "100644", blob: raw(repo, ["hash-object", "-w", "--stdin"], undefined, "derived\n") },
      ],
      message: "derive: derived root file\n",
    })
    expect(authorOf(repo, carrier.commit)).toBe("yrd <yrd@hab1>|yrd <yrd@hab1>")

    raw(repo, ["switch", "-q", "-c", "task/x", base])
    writeFileSync(join(repo, "change"), "x\n")
    raw(repo, ["add", "change"])
    raw(repo, ["commit", "-q", "-m", "change"])
    raw(repo, ["switch", "-q", "main"])
    raw(repo, ["merge", "-q", "--no-ff", "-m", "merge task/x into main", "task/x"])
    expect(authorOf(repo, "HEAD")).toBe("yrd <yrd@hab1>|yrd <yrd@hab1>")
  })

  it("without the declared identity the same carrier fails exactly as the live run did", async () => {
    const { repo, base } = store()
    await expect(
      composeGitlinkCarrier({
        git: createLocalGitProcess(POLICY),
        repo,
        base,
        pins: [],
        files: [
          {
            path: "derived",
            mode: "100644",
            blob: raw(repo, ["hash-object", "-w", "--stdin"], undefined, "derived\n"),
          },
        ],
        message: "derive: derived root file\n",
      }),
    ).rejects.toThrow(/commit-tree .*(auto-detect email|Please tell me who you are)/s)
  })

  it("a store hand-set to another name is corrected on the next round; the stopgap's same values stay as they are", async () => {
    const { repo } = store()
    const git = gitIn(repo)
    await git(["config", "--local", "user.name", "Someone Else"])
    await git(["config", "--local", "user.email", "yrd@hab1"])
    const corrected = await applyQueueIdentity(git, YRD)
    expect(corrected.corrected).toEqual(["user.name"])
    expect(raw(repo, ["config", "--local", "--get", "user.name"])).toBe("yrd")

    const again = await applyQueueIdentity(git, YRD)
    expect(again.corrected).toEqual([])
    expect(raw(repo, ["config", "--local", "--get-regexp", "^user\\."]).split("\n")).toEqual([
      "user.name yrd",
      "user.email yrd@hab1",
    ])
  })

  it("the declaration names the identity; an undeclared event-actor names none, so nothing is written", () => {
    expect(declaredQueueIdentity("yrd", "hab1")).toEqual(YRD)
    for (const missing of [undefined, " "]) expect(declaredQueueIdentity(missing, "hab1")).toBeUndefined()
  })
})
