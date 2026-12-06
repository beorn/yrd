/**
 * @failure  The operator's spelling is `yrd list`; the CLI's was `yrd queue
 *           list`. A missing alias is a refusal at the prompt ("unknown
 *           command 'list'") for the one read the operator makes most, and an
 *           alias that is a second implementation drifts from the canonical
 *           command the first time either grows a flag.
 * @consumer the operator at the prompt (2026-09-04: "yrd list = yrd queue
 *           list") · the /yrd skill, which keeps `yrd queue list` canonical
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { isFlockHeld, tryAcquireFlock } from "@bearly/flock"
import { submit } from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { YRD_ENTRY, useFixtureService } from "./support/yrd-entry.ts"
import { resolveQueueLocation } from "../src/queue-location.ts"
import { workdirOf } from "../src/workdir.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import { fillStatusStore } from "./support/status-store.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>

/** One change as the published projection states it. */
type PublishedChange = Readonly<{ branch: string }>

/** `yrd list --json` schemaVersion 2: the published projection beside this machine's reads. */
type ListDocument = Readonly<{
  schemaVersion: number
  source: string
  asOf: string
  published: Readonly<{
    changes: readonly PublishedChange[]
    stopped: unknown
    pause: unknown
    overrides: readonly unknown[]
    runner: Record<string, unknown>
  }>
  execution: Readonly<{ local: true; value: Record<string, unknown> }> | Readonly<{ local: false; why: string }>
  localRunner: Readonly<{ local: true; value: Record<string, unknown> }> | Readonly<{ local: false; why: string }>
  observation: Record<string, unknown>
  scope?: string
}>

function parseDocument(text: string): ListDocument {
  return JSON.parse(text) as ListDocument
}

/** The CLI as the shell runs it: argv in, exit code and both streams out. */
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

/** A bare remote whose `main` declares the queue, a clone of it, and one change submitted from the clone. */
async function queueWithOneChange(hosted?: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-list-alias-"))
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
  await git(["remote", "set-head", "origin", "main"])
  if (hosted !== undefined) {
    const transport = join(root, "transport.gitconfig")
    await git(["config", "--file", transport, `url.${remote}.insteadOf`, hosted])
    await git(["config", `url.${remote}.insteadOf`, hosted])
    await git(["remote", "set-url", "origin", hosted])
    vi.stubEnv("GIT_CONFIG_GLOBAL", transport)
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1")
  }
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
  mkdirSync(join(root, "queue"), { recursive: true })
  // The read under test is the local one: fill the store the way the queue tick does (cto b9269c70).
  await fillStatusStore(work)
  return work
}

/** The `--json` reading with this machine's journal reads removed, so two readings compare. */
function timeless(json: string): unknown {
  const { execution: _execution, localRunner: _localRunner, ...rest } = parseDocument(json)
  return rest
}

describe("`yrd list` is `yrd queue list`", () => {
  // 30420: a reader no longer waits on the mirror lock — it never fetches (@cto b9269c70). The one path that
  // locks is the queue service's own tick, so an operator must learn who holds it THERE, before the wait.
  it("names the recorded mirror-lock holder before release, on the tick that keeps the status store", async () => {
    try {
      const work = await queueWithOneChange("https://yrd-list.test/org/queue.git")
      const initial = await yrd(work, "queue", "list", "--json")
      expect(initial.exitCode, initial.report).toBe(0)
      const location = await resolveQueueLocation(work, undefined, process.env, "reader")
      const stampPath = join(location.workdir, "repo", "yrd-refreshed-at")
      const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>
      // Older than the tick's refresh window, so this round must actually refresh.
      writeFileSync(
        stampPath,
        JSON.stringify({ ...stamp, at: "2000-01-01T00:00:00.000Z", asOf: "2000-01-01T00:00:00.000Z" }),
      )
      const lock = join(location.workdir, "repo.lock")
      const command = "yrd fixture mirror refresh"
      const holder = tryAcquireFlock(lock, {
        body: JSON.stringify({ pid: process.pid, command, since: new Date().toISOString() }) + "\n",
      })
      if (holder === null) throw new Error("isolated mirror lock was already held")
      let stderr = ""
      let observedAt: number | undefined
      const started = performance.now()
      const stop = new AbortController()
      const waiting = coreQueueCommand(
        work,
        {
          localBranchProtections: null,
          color: false,
          cwd: work,
          stdout() {},
          stderr(text) {
            stderr += text
            if (stderr.includes(command) && observedAt === undefined) observedAt = performance.now()
          },
        },
        { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
        { json: true, workdir: await workdirOf(gitIn(work), { cwd: work }) },
      )
      let code: YrdCliExitCode
      try {
        // The 5s bound is the accepted user contract, not a fixture readiness limit.
        await expect.poll(() => observedAt, { timeout: 5000 }).toBeDefined()
        expect(stderr).toContain(command)
        expect(stderr).toContain(String(process.pid))
        expect(stderr).toContain(lock)
        expect(observedAt! - started).toBeLessThanOrEqual(5000)
        expect(isFlockHeld(lock)).toBe(true)
      } finally {
        holder.release()
        code = await waiting
      }
      expect(code!, stderr).toBe(0)
      // The round that followed publishes its own refs and so invalidates the store's stamp; the NEXT tick
      // refreshes it. What this test owns is the lock report and that the read still answers locally.
      const result = await yrd(work, "queue", "list", "--json")
      expect(result.exitCode, result.report).toBe(0)
      const document = parseDocument(result.stdout)
      expect(document.source).toBe("local")
      expect(
        document.published.changes.map((change) => change.branch),
        result.report,
      ).toContain("task/one")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("prints the same reading with the same exit code", async () => {
    const work = await queueWithOneChange()

    const canonical = await yrd(work, "queue", "list", "--json")
    const alias = await yrd(work, "list", "--json")

    expect(canonical.exitCode, canonical.report).toBe(0)
    expect(alias.exitCode, alias.report).toBe(canonical.exitCode)
    expect(timeless(alias.stdout)).toEqual(timeless(canonical.stdout))
    const rows = parseDocument(alias.stdout).published.changes
    expect(rows.map((row) => row.branch)).toEqual(["task/one"])
  })

  it("takes the same positional filters and the same flags", async () => {
    const work = await queueWithOneChange()

    const canonical = await yrd(work, "queue", "list", "--latest", "--json", "no-such-branch")
    const alias = await yrd(work, "list", "--latest", "--json", "no-such-branch")
    expect(alias.exitCode, alias.report).toBe(canonical.exitCode)
    expect(timeless(alias.stdout)).toEqual(timeless(canonical.stdout))

    // One option table, read from the help of each: the alias can never grow apart from the command.
    const flagsOf = (help: string): string[] =>
      [...help.matchAll(/^\s+(--[a-z-]+)/gmu)].map((match) => match[1] ?? "").sort()
    const canonicalHelp = await yrd(work, "queue", "list", "--help")
    const aliasHelp = await yrd(work, "list", "--help")
    expect(canonicalHelp.exitCode, canonicalHelp.report).toBe(0)
    expect(aliasHelp.exitCode, aliasHelp.report).toBe(0)
    expect(flagsOf(aliasHelp.stdout)).toEqual([
      "--all",
      "--drafts",
      "--fresh",
      "--interval",
      "--json",
      "--latest",
      "--queue",
      "--require-match",
      "--status",
      "--watch",
    ])
    expect(flagsOf(aliasHelp.stdout)).toEqual(flagsOf(canonicalHelp.stdout))
    expect(aliasHelp.stdout).toContain("[filter...]")
  })

  // hh #40878: `queue list --watch` (= `yrd watch`) and `queue stats` read the queue-owned store like every other
  // read. Before, both asked the remote: under the App credential helper that is one contents:write mint per call,
  // and a 5 s watch minted about twelve a minute. With the remote gone, both still answer; `--fresh` cannot.
  it("watch and stats answer from the local store with the remote unreachable; --fresh is the one remote read", async () => {
    const work = await queueWithOneChange()
    const withdrawn = await yrd(work, "withdraw", "task/one", "--submitter", "@dev/10", "--json")
    expect(withdrawn.exitCode, withdrawn.report).toBe(0)
    const ran = await yrd(work, "queue", "run", "--json")
    expect(ran.exitCode, ran.report).toBe(0)
    await fillStatusStore(work)
    const remote = join(work, "..", "remote.git")
    renameSync(remote, `${remote}.gone`)

    const watched = await yrd(work, "queue", "list", "--watch", "--interval", "1", "task/one")
    // The watched change is withdrawn, so the watch ends at once (exit 1: it ended without merging).
    expect(watched.stderr + watched.stdout, watched.report).not.toMatch(
      /does not appear to be a git repository|fatal: /u,
    )
    expect(watched.stdout, watched.report).toContain("(local; remote not refreshed)")
    expect(watched.stdout, watched.report).toContain("task/one")
    const stats = await yrd(work, "queue", "stats", "--json")
    expect(stats.exitCode, stats.report).toBe(0)

    const fresh = await yrd(work, "queue", "stats", "--json", "--fresh")
    expect(fresh.exitCode, fresh.report).not.toBe(0)
  })

  it("teaches aliases, the author workflow, and both submission spellings in help", async () => {
    const work = await queueWithOneChange()

    const help = await yrd(work, "--help")
    expect(help.exitCode, help.report).toBe(0)
    const aliases = help.stdout.slice(help.stdout.indexOf("Aliases:"), help.stdout.indexOf("Examples:"))
    expect(aliases).toMatch(/yrd list\s+yrd queue list/u)
    // The examples keep teaching the canonical form.
    expect(help.stdout).toContain("$ yrd queue list")

    // 24166: successful help parsing can stay green after its workflow or
    // submit explanation disappears. Assert the explanations at the CLI seam.
    expect(help.stdout).toContain("Workflow:")
    const workflow = help.stdout.slice(help.stdout.indexOf("Workflow:"), help.stdout.indexOf("Aliases:"))
    expect([...workflow.matchAll(/^\s+([1-5])\.\s+/gmu)].map((match) => match[1])).toEqual(["1", "2", "3", "4", "5"])
    const workflowText = workflow.replace(/\s+/gu, " ")
    for (const meaning of [
      "git fetch",
      "git rebase",
      "Verify and commit",
      "git super",
      "does not queue",
      "yrd submit",
    ]) {
      expect(workflowText).toContain(meaning)
    }

    for (const spelling of [["submit"], ["queue", "submit"]]) {
      const submitted = await yrd(work, ...spelling, "--help")
      expect(submitted.exitCode, submitted.report).toBe(0)
      expect(submitted.stdout).toContain("On submit:")
      const steps = submitted.stdout.slice(
        submitted.stdout.indexOf("On submit:"),
        submitted.stdout.indexOf("Before submitting:"),
      )
      expect([...steps.matchAll(/^\s+([1-5])\.\s+/gmu)].map((match) => match[1])).toEqual(["1", "2", "3"])
      const explanation = steps.replace(/\s+/gu, " ")
      for (const meaning of [
        "local branch and exact committed head",
        "no remote is contacted",
        "record a local submit request",
        "keep the author checkout and its commits available",
        "submit requested locally",
        "the queue later imports, validates and publishes",
      ]) {
        expect(explanation, submitted.report).toContain(meaning)
      }
    }
  })

  /** @failure The renamed flag changes the recorded actor or leaves an undocumented rebase path.
   * @level l2 @consumer agents submitting a change
   * The help assertions above cannot prove the flag reaches the command result.
   */
  it("accepts --submitter and reports the one-release --notify alias", async () => {
    const work = await queueWithOneChange()
    const canonical = await yrd(work, "submit", "task/one", "--dry-run", "--json", "--submitter", "@dev/7")
    expect(canonical.exitCode, canonical.report).toBe(0)
    expect(JSON.parse(canonical.stdout)).toMatchObject({ submitter: "@dev/7", requested: false, dryRun: true })
    expect(canonical.stdout).not.toContain("rebaseRequired")

    const alias = await yrd(work, "submit", "task/one", "--dry-run", "--json", "--notify", "@dev/7")
    expect(alias.exitCode, alias.report).toBe(0)
    expect(alias.stderr).toContain("`--notify` is now `--submitter`")
    expect(JSON.parse(alias.stdout)).toMatchObject({ submitter: "@dev/7", requested: false, dryRun: true })

    const help = await yrd(work, "submit", "--help")
    expect(help.stdout).toContain("--submitter <agent>")
    expect(help.stdout).toContain("deprecated alias for --submitter")
    expect(help.stdout.replace(/\s+/gu, " ")).toContain("--dry-run checks the local head and writes no request")
    expect(help.stdout).not.toContain("--rebase")

    const conflicting = await yrd(
      work,
      "submit",
      "task/one",
      "--dry-run",
      "--submitter",
      "@dev/7",
      "--notify",
      "@chief",
    )
    expect(conflicting.exitCode).toBe(2)
    expect(conflicting.stderr).toContain("--submitter and --notify name different submitters")
  })
})
