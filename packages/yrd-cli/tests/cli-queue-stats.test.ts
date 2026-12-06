/**
 * @failure  `yrd queue stats` is the retro's and pm-metrics' source: a flag
 *           that parses wrong, a JSON that is not the documented shape, or a
 *           document cut at 64 KiB on its way into a file makes twelve seats
 *           count by hand again (@i/10-yrd/24164; the cut measured by @dev/3
 *           on `yrd queue list --json | jq`, 2a71e626).
 * @consumer the operator's retro · pm-metrics (@hh/tooling/pm-metrics)
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { submit } from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY } from "./support/yrd-entry.ts"
import { workdirOf } from "../src/workdir.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import { fillStatusStore } from "./support/status-store.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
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

/**
 * A bare remote whose main declares the queue, a clone, one change submitted
 * from it, and one branch pushed without a submit (plan E2): the smallest
 * queue with every number the stats command counts.
 */
async function queueWithOneChangeAndOnePush(options: Readonly<{ journals?: boolean }> = {}): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-stats-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), "checks:\n  - verify:\n      run: test -f pass.txt\n")
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  await birthEventQueue(work)
  await git(["checkout", "--quiet", "-b", "task/one", "main"])
  writeFileSync(join(work, "pass.txt"), "pass\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "task/one does its work"])
  await git(["checkout", "--quiet", "main"])
  await submit(git, "origin", {
    branch: "task/one",
    submitter: "@dev/10",
    target: { branch: "main", remote: "origin" },
  })
  // Pushed, never submitted: at the remote, no change ref.
  await git(["checkout", "--quiet", "-b", "task/pushed-only", "main"])
  writeFileSync(join(work, "note.txt"), "pushed only\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "task/pushed-only is pushed and never submitted"])
  await git(["push", "--quiet", "origin", "task/pushed-only"])
  await git(["checkout", "--quiet", "main"])
  // A machine that ran the queue has this directory; an empty one is a readable
  // population with no runs there, which is not the same as an absent resource.
  if (options.journals !== false) {
    mkdirSync(join(await workdirOf(git, { cwd: work }), "logs"), { recursive: true })
  }
  await fillStatusStore(work)
  return work
}

describe("yrd queue stats through the process entry", () => {
  it("counts the change rows of an event-format queue", async () => {
    const work = await queueWithOneChangeAndOnePush()
    const listed = await yrd(work, "queue", "list", "--json")
    expect(listed.exitCode, listed.report).toBe(0)
    const changes = (JSON.parse(listed.stdout) as { published: { changes: readonly { branch: string }[] } }).published
      .changes
    const ran = await yrd(work, "queue", "stats", "--json")
    expect(ran.exitCode, ran.report).toBe(0)
    const stats = JSON.parse(ran.stdout) as {
      executionStats: { local: true; value: { total: { changes: number; branches: number } } }
      pushedNeverSubmitted: { count: number }
    }
    expect(changes.map((change) => change.branch)).toContain("task/one")
    expect(stats.executionStats.local, ran.report).toBe(true)
    expect(stats.executionStats.value.total.changes).toBe(changes.length)
    expect(stats.executionStats.value.total.branches).toBe(1)
    expect(stats.pushedNeverSubmitted.count).toBe(1)
    expect(ran.stderr).not.toContain("changed to event format during legacy read")
  })

  /** @failure A machine with no run journal reported counted zeros as if it had measured the queue (@i/10-yrd/28522).
   * @level l3 @consumer the retro and pm-metrics reading `queue stats` from a machine that never ran the queue
   */
  it("answers counts this machine cannot support as local:false with the reason, never as zeros", async () => {
    const work = await queueWithOneChangeAndOnePush({ journals: false })
    const ran = await yrd(work, "queue", "stats", "--json")
    expect(ran.exitCode, ran.report).toBe(0)
    const document = JSON.parse(ran.stdout) as {
      executionStats: { local: boolean; why?: string }
    }
    expect(document.executionStats.local, ran.report).toBe(false)
    expect(document.executionStats.why).toContain("run journal not found at")
    // The v1 root slots are gone with no alias, and no zero stands in their place.
    expect(Object.keys(document)).not.toContain("total")
    expect(Object.keys(document)).not.toContain("groups")
    // Everything the refs publish still answers: the window, its provenance, the drafts.
    expect(document).toMatchObject({ schemaVersion: 2, by: "submitter" })
  })

  /** @failure Event stats counted drafts outside the requested committer-date window.
   * @level l3 @consumer operator using queue stats for the default week or a historical window
   */
  it("applies the draft window to pushed-only branches on an event queue", async () => {
    const work = await queueWithOneChangeAndOnePush()
    const git = gitIn(work)
    await git(["checkout", "--quiet", "-b", "task/old-pushed-only", "main"])
    writeFileSync(join(work, "old-note.txt"), "old pushed-only branch\n")
    await git(["add", "old-note.txt"])
    const oldDate = new Date("2020-01-01T00:00:00.000Z").toISOString()
    const dated = gitIn(work, undefined, undefined, {
      env: { ...process.env, GIT_AUTHOR_DATE: oldDate, GIT_COMMITTER_DATE: oldDate },
    })
    await dated(["commit", "--quiet", "-m", "old pushed-only branch"])
    await git(["push", "--quiet", "origin", "task/old-pushed-only"])
    await git(["checkout", "--quiet", "main"])
    // Stats reads the queue-owned store (hh #40878); the tick would carry this push into it.
    await fillStatusStore(work)

    const recent = await yrd(work, "queue", "stats", "--json")
    expect(recent.exitCode, recent.report).toBe(0)
    const recentDrafts = (JSON.parse(recent.stdout) as { pushedNeverSubmitted: { count: number } }).pushedNeverSubmitted
    expect(recentDrafts.count).toBe(1)

    const historical = await yrd(work, "queue", "stats", "--json", "--since", "2019-01-01T00:00:00.000Z")
    expect(historical.exitCode, historical.report).toBe(0)
    const historicalDrafts = (JSON.parse(historical.stdout) as { pushedNeverSubmitted: { count: number } })
      .pushedNeverSubmitted
    expect(historicalDrafts.count).toBe(2)
  })

  it("prints the table with the queue line, the submitter line and the pushed-never-submitted count", async () => {
    const work = await queueWithOneChangeAndOnePush()
    const ran = await yrd(work, "queue", "stats")
    expect(ran.exitCode, ran.report).toBe(0)
    const lines = ran.stdout.trimEnd().split("\n")
    expect(lines[0]).toContain("#main · stats at ")
    expect(lines[0]).toContain("the default 24 h")
    expect(lines[0]).toContain("by submitter")
    // One change, queued: in line, no verdict yet.
    expect(lines[2]).toMatch(/^queue\s+1\s+1\s+0\s+0\s+0\s+0\s+1\s+0\s+1\s+0\s+0\s+—\s+—$/u)
    expect(lines[3]).toMatch(/^@dev\/10\s+1\b/u)
    expect(ran.stdout).toContain("pushed, never submitted: 1 (oldest tip committed 0:0")
  })

  it("--json is the documented document: queue name, window, total, groups, pushed refs; --by branch groups by branch", async () => {
    const work = await queueWithOneChangeAndOnePush()
    const ran = await yrd(work, "queue", "stats", "--json", "--since", "1d", "--by", "branch")
    expect(ran.exitCode, ran.report).toBe(0)
    const document = JSON.parse(ran.stdout) as {
      queue: string
      schemaVersion: number
      at: string
      since: string
      defaultWindow: boolean
      by: string
      executionStats: {
        local: true
        value: {
          total: {
            rows: number
            changes: number
            branches: number
            latency: { count: number }
            decisions: Record<string, number>
          }
          groups: readonly { key: string; rows: number }[]
        }
      }
      pushedNeverSubmitted: {
        ageBasis: string
        count: number
        ageUnknown: number
        refs: readonly { branch: string; commitAgeMs?: number }[]
      }
    }
    expect(document.queue).toMatch(/remote\.git#main$/u)
    expect(document.schemaVersion, ran.report).toBe(2)
    // The counts are this machine's journal read of the queue, not a published
    // fact: they ride under `executionStats`, and the v1 root slots are gone.
    expect(Object.keys(document)).not.toContain("total")
    expect(Object.keys(document)).not.toContain("groups")
    expect(document.executionStats.local, ran.report).toBe(true)
    expect(document.defaultWindow).toBe(false)
    expect(new Date(document.at).getTime() - new Date(document.since).getTime()).toBe(86_400_000)
    expect(document.by).toBe("branch")
    const { total, groups } = document.executionStats.value
    expect(total).toMatchObject({ branches: 1, changes: 1, inLine: 1, merged: 0, rows: 1 })
    expect(total.decisions).toEqual({
      checked: 0,
      duplicates: 0,
      failed: 0,
      merged: 0,
      stuck: 0,
      unclassified: 0,
    })
    expect(groups).toEqual([expect.objectContaining({ key: "task/one", rows: 1 })])
    expect(document.pushedNeverSubmitted.ageBasis).toBe("tip committer date")
    expect(document.pushedNeverSubmitted.count).toBe(1)
    expect(document.pushedNeverSubmitted.ageUnknown).toBe(0)
    expect(document.pushedNeverSubmitted.refs[0]?.branch).toBe("task/pushed-only")
    expect(typeof document.pushedNeverSubmitted.refs[0]?.commitAgeMs).toBe("number")
  })

  it("--since takes a commit this repository has, and refuses what it cannot read, naming the forms", async () => {
    const work = await queueWithOneChangeAndOnePush()
    const byCommit = await yrd(work, "queue", "stats", "--json", "--since", "main")
    expect(byCommit.exitCode, byCommit.report).toBe(0)
    const parsed = JSON.parse(byCommit.stdout) as {
      defaultWindow: boolean
      since: string
      sinceFrom: { asked?: string; kind: string }
    }
    expect(parsed.defaultWindow).toBe(false)
    expect(parsed.sinceFrom).toEqual({ asked: "main", kind: "commit" })
    // The window is main's committer date, exactly: rederivable from git.
    const gitOut = Bun.spawnSync(["git", "-C", work, "log", "-1", "--format=%ct", "main"]).stdout.toString().trim()
    expect(new Date(parsed.since).getTime()).toBe(Number(gitOut) * 1000)
    const text = await yrd(work, "queue", "stats", "--since", "main")
    expect(text.stdout.trimEnd().split("\n").at(-1)).toContain(
      `SINCE = ${parsed.since}, from --since main (that commit's committer date)`,
    )

    const refused = await yrd(work, "queue", "stats", "--since", "nope")
    expect(refused.exitCode).toBe(2)
    expect(refused.stderr).toContain("--since nope is not a duration (3h, 45m, 2d, 1w), an instant, or a commit")

    const badBy = await yrd(work, "queue", "stats", "--by", "author")
    expect(badBy.exitCode).toBe(2)
    expect(badBy.stderr).toContain("--by takes submitter or branch, not author")
  })

  it("fails loudly when a resolved --since commit has an invalid timestamp", async () => {
    const work = await queueWithOneChangeAndOnePush()
    const git = gitIn(work)
    const tree = (await git(["rev-parse", "main^{tree}"])).trim()
    const malformed = (
      await git(
        ["hash-object", "--literally", "-t", "commit", "-w", "--stdin"],
        `tree ${tree}\nauthor yrd <queue@yrd.test> 0 +0000\ncommitter yrd <queue@yrd.test> nope +0000\n\ninvalid time\n`,
      )
    ).trim()

    const invalid = await yrd(work, "queue", "stats", "--since", malformed)
    expect(invalid.exitCode, invalid.report).toBe(2)
    expect(invalid.stderr).toContain(`commit ${malformed}: git returned invalid committer timestamp`)
  })
})
