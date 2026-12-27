/**
 * @reach fs-walk <fixture-only: queue up runs copied real source against a temporary remote and workdir>
 * @failure  The service (`yrd queue up`) reads the target's declaration once,
 *           at start, and runs every later round on that reading: an edit at
 *           the target — a check added, a key mistyped, the switch removed —
 *           takes effect only after a restart, and a correct edit looks
 *           like a wrong one until then. And when the change it merges is the
 *           one that moves its own gitlink, it keeps running the old code against
 *           a target that records the new one: the relaunch onto the new gitlink is a
 *           person's job again (plan § Commands: the service's three exits;
 *           § Milestones M7).
 * @level    l2 (a real remote and a clone under a temporary root;
 *           `coreQueueCommand` driven directly, plus copied CLI activation recipes)
 * @consumer hab, which runs `yrd queue up` as the service and relaunches it on
 *           a gitlink-move exit · the mechanic, who edits the target's declaration and
 *           expects the next round to read it
 */

import * as fs from "node:fs"
import { execFileSync, spawn } from "node:child_process"
import { shellQuote } from "git-super/shell-command"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { basename, dirname, join, relative, resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { tryAcquireFlock } from "@bearly/flock"
import * as gitomic from "gitomic"
import * as removely from "removely"
import * as gitSuperWorktree from "git-super/worktree"
import { openEvents } from "gitomic/events"
import {
  changeInput,
  createEventQueue,
  createEventStore,
  changesRef,
  formatRunnerClaim,
  parseRunnerClaim,
  queueRef,
  runnerRef,
  roundBoundMs,
  readConfig,
  readEventQueue,
  readRemoteCommit,
  readRunLog,
  readStatus,
  ROUND_LOCK,
  submit,
  type QueueRunOutcome,
} from "@yrd/queue-core"
import * as queueCore from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { environmentInventory } from "../src/env-commands.ts"
import {
  closeRequestFile,
  listCloseRequests,
  readCloseRequest,
  restoreCloseRequest,
  stageCloseRequest,
  standCloseRequest,
  writeCloseRequest,
  writeReleaseRequest,
} from "../src/env-close-requests.ts"
import { workdirOf } from "../src/workdir.ts"
import { readQueueHealth, SERVICE } from "../src/queue-health.ts"
import { readRunnerFacts } from "../src/watch-runner.ts"
import { transientPushRetry } from "../../yrd-queue-core/src/transient-push.ts"
import { installSelectedGit } from "./support/selected-git.ts"
import { fillStatusStore } from "./support/status-store.ts"
import { capture, type Capture } from "./support/capture.ts"
import {
  roots,
  idleCensus,
  tracked,
  queueCommand,
  records,
  allCleanupRows,
  waitForEnvironmentCleanup,
  ageOpening,
  logRows,
  DECLARATION,
  waitingFor,
  identity,
  type World,
  world,
  undeclare,
  redeclare,
  type GitlinkWorld,
  gitlinkWorld,
  useQueueWorlds,
} from "./support/queue-world.ts"

// A mutable facade, so a test can catch each health document at the rename
// that publishes it. Every call passes through to the real filesystem.
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()) }))
vi.mock("removely", async (original) => ({ ...(await original<typeof import("removely")>()) }))
vi.mock("git-super/worktree", async (original) => ({ ...(await original<typeof import("git-super/worktree")>()) }))
vi.mock("@yrd/queue-core", async (original) => ({ ...(await original<typeof import("@yrd/queue-core")>()) }))
vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))

useQueueWorlds()

// Resolve the queue's declared dependency; the CLI need not install a second copy.
const queueCoreEntry = Bun.resolveSync("@yrd/queue-core", import.meta.dirname)

/** The rows that carry the service's own CWD census receipt. */
function cleanupRows(root: string): readonly Record<string, unknown>[] {
  return allCleanupRows(root).filter((row) => row.census !== undefined)
}

function seedExpiredRoundOutput(workdir: string): string {
  const expired = join(workdir, "logs", "q-20250101T000000000Z-deadbeef")
  fs.mkdirSync(join(expired, "git"), { recursive: true })
  writeFileSync(join(expired, "git", "1.stdout.bin"), "cited\n")
  return expired
}

/**
 * An issues.yml at the target whose `resolve` is `sh provider ready release <raw>`, so Yrd's post-merge closer holds
 * its attempt open on the first closing trailer it reads (run with --project-root); `close` is never reached.
 */
async function declareHeldCloser(w: World, provider: string, ready: string, release: string): Promise<void> {
  writeFileSync(
    join(w.work, "issues.yml"),
    JSON.stringify({
      resolve: ["sh", provider, ready, release, "<raw>"],
      close: ["sh", "-c", "exit 9", "close", "<key>", "<reason>", "<id>"],
    }),
  )
  await w.git(["add", "issues.yml"])
  await w.git(["commit", "--quiet", "-m", "the target declares a held issue closer"])
  await w.git(["push", "--quiet", "origin", "main"])
}

/**
 * A real, pushed submodule on the target's main, so an environment's dependency
 * object store exists and can lend objects to a sibling's store.
 */
async function addMaterializedDependency(w: World): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-up-submodule-"))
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
  writeFileSync(join(work, "READY"), "materialized\n")
  await git(["add", "READY"])
  await git(["commit", "--quiet", "-m", "seed materialized dependency"])
  await git(["push", "--quiet", "origin", "main"])
  await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", remote, "vendor/dependency"])
  await w.git(["commit", "--quiet", "-m", "add materialized dependency"])
  await w.git(["push", "--quiet", "origin", "main"])
}

/** A change that moves the submodule's gitlink to `sha`, submitted to the queue. */
async function submitGitlink(w: GitlinkWorld, branch: string, sha: string): Promise<void> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  const sub = gitIn(join(w.work, "submodule"))
  await sub(["fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*"])
  await sub(["checkout", "--quiet", sha])
  await w.git(["add", "submodule"])
  await w.git(["commit", "--quiet", "-m", `move the submodule gitlink to ${sha.slice(0, 12)}`])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
}

/** A change that touches no runtime pin, only a root file, submitted to the queue (hh #43233). */
async function submitPlain(w: World, branch: string): Promise<void> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  const file = `${branch.replaceAll("/", "-")}.txt`
  writeFileSync(join(w.work, file), `${branch}\n`)
  // Only its own file: a submodule checkout another fixture left moved must not ride along.
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", `${branch}: a root file only`])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
  queueCore.wakeQueue(w.workdir)
}

const STUCK = { exitCode: 2, failed: [], merged: [], stuck: [] }

type GitlinkVectorWorld = GitlinkWorld &
  Readonly<{
    /** The declared in-process component's root-relative path. */
    componentPath: string
    /** The component commit the root records at start. */
    c: string
    /** The component's next commit on its own main; the root does not record it yet. */
    d: string
    /** A SECOND declared component, for the re-capture and the retired-dependency cases. */
    secondPath: string
    /** The second component's commit the root records at start. */
    e: string
    /** The second component's next commit on its own main; the root does not record it yet. */
    f: string
  }>

/**
 * The dependency-only promotion, on the LOOP's side (27886, @cto ruling 3(a)):
 * the runtime's own gitlink at `submodule` stays put while a DECLARED in-process
 * component at `vendor/bearly` moves. The one-path exit this replaces never
 * armed here at all; the vector exit must, and its wait must follow the
 * COMPONENT's checkout — never the own path's.
 */
async function gitlinkVectorWorld(
  options: Readonly<{
    /**
     * Correction 1's world: the superproject's RECORD of `vendor/bearly` is moved to `d` before the runtime
     * module is imported, while its checkout stays at `c`. The loaded pin must be the checkout, so the exit
     * still arms on the checkout even though the target equals the record.
     */
    recordComponentAhead?: boolean
  }> = {},
): Promise<GitlinkVectorWorld> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-up-gitlink-vector-"))
  roots.push(root)
  const seed = gitIn(root)

  /** A submodule whose main gets its first commit now; `b` is minted after the root records `a`. */
  const seedSubmodule = async (
    name: string,
    withCliSource: boolean,
  ): Promise<{ a: string; b: string; bare: string; work: string }> => {
    const bare = join(root, `${name}.git`)
    const work = join(root, `${name}-work`)
    await seed(["init", "--quiet", "--bare", "--initial-branch=main", bare])
    await seed(["clone", "--quiet", bare, work])
    const cg = gitIn(work)
    await identity(cg)
    await cg(["checkout", "--quiet", "-b", "main"])
    if (withCliSource) {
      cpSync(resolve(import.meta.dirname, "../src"), join(work, "packages/yrd-cli/src"), { recursive: true })
      cpSync(resolve(import.meta.dirname, "../package.json"), join(work, "packages/yrd-cli/package.json"))
    }
    writeFileSync(join(work, "lib.txt"), "a\n")
    await cg(["add", "lib.txt", ...(withCliSource ? ["packages"] : [])])
    await cg(["commit", "--quiet", "-m", "a"])
    const a = (await cg(["rev-parse", "HEAD"])).trim()
    await cg(["push", "--quiet", "origin", "main"])
    return { a, b: "", bare, work }
  }

  const own = await seedSubmodule("submodule", true)
  const component = await seedSubmodule("bearly", false)
  const second = await seedSubmodule("loggily", false)

  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await identity(git)
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), DECLARATION)
  await git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", own.bare, "submodule"])
  await git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", component.bare, "vendor/bearly"])
  await git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", second.bare, "vendor/loggily"])
  await git(["add", ".yrd.yml", ".gitmodules", "submodule", "vendor/bearly", "vendor/loggily"])
  await git(["commit", "--quiet", "-m", "main: submodule at a, vendor/bearly and vendor/loggily at a"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error("the gitlink vector fixture target lost its declaration")
  await createEventQueue(createEventStore(work, "origin", git.selection), "main", target, config, new Date())

  // NOW each submodule's main moves on to `b`; the root still records `a` for both.
  const advance = async (sub: { work: string }): Promise<string> => {
    const cg = gitIn(sub.work)
    writeFileSync(join(sub.work, "lib.txt"), "b\n")
    await cg(["commit", "--quiet", "-am", "b"])
    const b = (await cg(["rev-parse", "HEAD"])).trim()
    await cg(["push", "--quiet", "origin", "main"])
    return b
  }
  const ownB = await advance(own)
  const componentB = await advance(component)
  const secondB = await advance(second)

  if (options.recordComponentAhead === true) {
    // The updater moved the RECORD of vendor/bearly to `d` before its checkout: at module load the superproject
    // records `d` while `work/vendor/bearly` still sits at `c`. The loaded pin must be `c`.
    await git(["update-index", "--cacheinfo", "160000", componentB, "vendor/bearly"])
    await git(["commit", "--quiet", "-m", "record vendor/bearly at d before its checkout moved"])
    await git(["push", "--quiet", "origin", "main"])
  }

  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  const cli = join(work, "submodule/packages/yrd-cli")
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(cli, "node_modules"), "dir")
  const command = tracked((await import(join(cli, "src/queue-core-commands.ts"))).coreQueueCommand)
  return {
    a: own.a,
    b: ownB,
    c: component.a,
    componentPath: "vendor/bearly",
    command,
    d: componentB,
    e: second.a,
    f: secondB,
    git,
    secondPath: "vendor/loggily",
    work,
    workdir,
  }
}

describe("yrd queue up, the service", () => {
  /**
   * @failure Restart forgets terminal cleanup after a durable merge interrupted its provider attempt,
   * @level l2
   * @consumer the author whose fresh recorded job must close after service restart
   * @testonly none
   */
  /**
   * @failure Ordinary startup repeats history/protection work for checked-out merged roots, or a KEEP snapshot
   *          hides a released/advanced root or an unavailable native inventory (#29662).
   * @level l2
   * @consumer Yrd startup issue updates and exact-head author retirement
   * @testonly none
   */
  it("startup reuses fresh native KEEP without hiding release, advance or inventory failure", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    const target = (await w.git(["rev-parse", "HEAD"])).trim()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queueTip = (await readEventQueue(store, "main")).tip
    if (queueTip === null) throw new Error("fixture queue has no tip")
    const authors: { branch: string; path: string }[] = []
    for (let index = 0; index < 12; index++) {
      const branch = `task/native-keep-${String(index).padStart(3, "0")}`
      const path = join(w.workdir, "environments", basename(branch))
      await w.git(["worktree", "add", "--quiet", "-b", branch, path, target])
      await w.git(["worktree", "lock", "--reason", "fixture explicit KEEP", path])
      const events = await openEvents({ ...store, ref: changesRef("main", branch), writer: "fixture" })
      const at = new Date()
      await events.append(
        [
          changeInput("opened", { queueTip, at, commit: target, by: "fixture" }),
          changeInput("merged", { queueTip, at, commit: target }),
        ],
        { expect: null },
      )
      authors.push({ branch, path })
    }
    const census = vi.spyOn(removely, "inspectProcessCwds").mockResolvedValue({
      complete: true,
      unreadable: [],
      mechanism: "proc",
      rows: [],
    })
    const realReadStatus = queueCore.readStatus
    const realInventory = queueCore.registeredWorktrees
    let afterEnvironment = false
    let fault: "unavailable" | "incomplete" | undefined
    let armedFault = false
    let liveRead = false
    const realAppend = fs.appendFileSync
    const writes = vi.spyOn(fs, "appendFileSync").mockImplementation((...args) => {
      realAppend(...args)
      if (!String(args[0]).startsWith(w.workdir) || typeof args[1] !== "string") return
      for (const line of args[1].split("\n").filter((line) => line.startsWith("{"))) {
        const row = JSON.parse(line) as Record<string, unknown>
        if (row.scope === "environment-cleanup" && typeof row.remaining === "number") {
          afterEnvironment = true
          armedFault = fault !== undefined
        }
      }
    })
    const historyReads: string[] = []
    const reads = vi.spyOn(queueCore, "readStatus").mockImplementation(async (...args) => {
      if (afterEnvironment && authors.some(({ branch }) => branch === args[2])) historyReads.push(args[2])
      return realReadStatus(...args)
    })
    const inventory = vi.spyOn(queueCore, "registeredWorktrees").mockImplementation(async (...args) => {
      const rows = await realInventory(...args)
      if (!afterEnvironment || !armedFault) return rows
      armedFault = false
      if (fault === "unavailable") throw new Error("fixture native inventory unavailable")
      return rows.map((row) => (row.branch === authors[3]!.branch ? { ...row, head: undefined } : row))
    })
    const journal = () => {
      const dir = join(w.workdir, "logs", "post-merge")
      return (existsSync(dir) ? readdirSync(dir) : [])
        .filter((name) => name.endsWith(".jsonl"))
        .sort()
        .flatMap((name) => readRunLog(dir, name.slice(0, -".jsonl".length)))
    }
    const release = async (index: number) => {
      await w.git(["worktree", "unlock", authors[index]!.path])
      await w.git(["worktree", "remove", authors[index]!.path])
    }
    const startup = async (label: string, mutate?: () => Promise<void>) => {
      afterEnvironment = false
      liveRead = false
      armedFault = false
      historyReads.length = 0
      const prior = journal().length
      const expected = (await environmentInventory(w.work, w.git, w.workdir)).rows.flatMap((row) =>
        row.branch === undefined ? [] : [row.branch],
      )
      const stop = new AbortController()
      const run = capture(w.work)
      run.io.liveEnvironmentUse = async () => {
        if (!liveRead) {
          liveRead = true
          await mutate?.()
        }
        return []
      }
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: async () => {
                await vi.waitFor(
                  () => {
                    const completed = new Set(
                      journal()
                        .slice(prior)
                        .filter((row) => row.kind === "local-branch-retirement")
                        .map((row) => row.branch),
                    )
                    expect(
                      expected.every((branch) => completed.has(branch)),
                      `${label}: every root is accounted for`,
                    ).toBe(true)
                  },
                  { timeout: 120_000 },
                )
                stop.abort()
              },
            },
            { json: true, workdir: w.workdir },
          ),
          run.stderr(),
        ).toBe(0)
      } finally {
        stop.abort()
      }
      return { rows: journal().slice(prior), stderr: run.stderr() }
    }
    try {
      await startup("first")
      expect(historyReads, "registered KEEP roots require no repeated post-environment history walks").toEqual([])
      await startup("restart")
      expect(historyReads, "restart derives fresh KEEP without replaying decisions").toEqual([])
      const advanced = (await w.git(["commit-tree", `${target}^{tree}`, "-p", target], "advanced author\n")).trim()
      const released = await startup("release-and-advance", async () => {
        await release(0)
        await release(1)
        await w.git(["update-ref", `refs/heads/${authors[2]!.branch}`, advanced, target])
      })
      expect(new Set(historyReads)).toEqual(new Set(authors.slice(0, 2).map(({ branch }) => branch)))
      for (const { branch } of authors.slice(0, 2)) {
        expect(released.rows).toContainEqual(expect.objectContaining({ branch, outcome: "removed" }))
        expect((await w.git(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`])).trim()).toBe("")
      }
      expect((await w.git(["rev-parse", `refs/heads/${authors[2]!.branch}`])).trim()).toBe(advanced)
      fault = "unavailable"
      const unavailable = await startup("unavailable-inventory", () => release(2))
      expect(unavailable.stderr).toContain("fixture native inventory unavailable")
      expect(
        unavailable.stderr.split("\n").filter((line) => line.includes("running full root retirement checks")),
      ).toHaveLength(1)
      expect(new Set(historyReads)).toEqual(new Set(authors.slice(2).map(({ branch }) => branch)))
      expect(unavailable.rows).toContainEqual(expect.objectContaining({ branch: authors[2]!.branch, outcome: "kept" }))
      expect((await w.git(["rev-parse", `refs/heads/${authors[2]!.branch}`])).trim()).toBe(advanced)
      fault = "incomplete"
      const incomplete = await startup("incomplete-inventory")
      expect(incomplete.stderr).toContain("native inventory has no exact HEAD")
      expect(
        incomplete.stderr.split("\n").filter((line) => line.includes("running full root retirement checks")),
      ).toHaveLength(1)
      expect(new Set(historyReads)).toEqual(new Set(authors.slice(3).map(({ branch }) => branch)))
      for (const { branch } of authors.slice(3)) {
        expect((await w.git(["rev-parse", `refs/heads/${branch}`])).trim()).toBe(target)
      }
    } finally {
      reads.mockRestore()
      inventory.mockRestore()
      writes.mockRestore()
      census.mockRestore()
    }
  }, 300_000)

  it.each(["held", "unheld"] as const)(
    "startup recovers terminal cleanup for a %s fresh recorded job merged before interruption",
    async (use) => {
      const w = await world()
      await w.git(["config", "yrd.workdir", w.workdir])
      const ready = join(w.workdir, "provider-ready")
      const release = join(w.workdir, "provider-release")
      const provider = join(w.workdir, "provider.sh")
      const script = ['touch "$1"', ...waitingFor('test ! -f "$2"', "restart fixture provider was not released")].join(
        "\n",
      )
      writeFileSync(provider, script)
      // Yrd's closer holds the first service's post-merge attempt: its resolve waits until the stop kills it (29630).
      await declareHeldCloser(w, provider, ready, release)
      await redeclare(w, JSON.stringify({ setup: ":" }))
      const branch = "task/restart-job"
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, "work.txt"), "merged job\n")
      await w.git(["add", "work.txt"])
      await w.git(["commit", "--quiet", "-m", "job closing one issue\n\nCloses: issue-restart-job"])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["checkout", "--quiet", "main"])
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", "--bay", "restart-job", "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const environment = (JSON.parse(opened.stdout()) as { path: string }).path
      const gitDir = (await gitIn(environment)(["rev-parse", "--absolute-git-dir"])).trim()
      expect(JSON.parse(readFileSync(join(gitDir, "yrd-open.json"), "utf8"))).toMatchObject({ lifetime: "job" })
      await gitIn(environment)(["checkout", "--quiet", branch])
      await submit(w.git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const census = vi.spyOn(removely, "inspectProcessCwds").mockResolvedValue({
        complete: true,
        unreadable: [],
        mechanism: "proc",
        rows: [],
      })
      const startupHistories = vi.spyOn(queueCore, "listChangeHistories")
      try {
        const stop = new AbortController()
        const first = capture(w.work)
        first.io.localBranchProtections = async () => ({ protections: [], evidence: [] })
        first.io.liveEnvironmentUse = async () => []
        expect(
          await queueCommand(
            w.work,
            first.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: async (outcome) => {
                await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 30_000 })
                expect(outcome.merged).toEqual([branch])
                stop.abort()
              },
            },
            { json: true, workdir, projectRoot: w.work },
          ),
          first.stderr(),
        ).toBe(0)
        const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
        const merged = await queueCore.readStatus(store, "main", branch)
        expect(merged.status).toBe("merged")
        // The closing trailer that lets Yrd's closer hold the attempt also binds the job's issue.
        expect(merged.issue).toBe("issue-restart-job")
        expect(existsSync(environment), "merge is durable while its pending cleanup is interrupted").toBe(true)
        // Another registered terminal branch makes startup's acquisition contract observable (31428).
        const olderBranch = "task/restart-older"
        const olderPath = join(workdir, "environments", "restart-older")
        await w.git(["worktree", "add", "--quiet", "-b", olderBranch, olderPath, head])
        const queueTip = (await readEventQueue(store, "main")).tip
        if (queueTip === null) throw new Error("fixture queue has no tip")
        await (
          await openEvents({ ...store, ref: `refs/yrd-archive/main/${olderBranch}`, writer: "fixture" })
        ).append(
          [
            changeInput("opened", { queueTip, at: new Date(), commit: head, by: "fixture" }),
            changeInput("merged", { queueTip, at: new Date(), commit: head }),
          ],
          { expect: null },
        )
        startupHistories.mockClear()
        writeFileSync(release, "go")
        const restarted = capture(w.work)
        restarted.io.localBranchProtections = async () => ({
          protections: ["fixture author hold"],
          evidence: [],
        })
        const holder = "slot lease pid 123 seat @dev/12 since 2026-10-01T00:00:00Z"
        restarted.io.liveEnvironmentUse = async (path) =>
          use === "held" && path === environment ? [{ path: environment, reason: holder }] : []
        const stopRestart = new AbortController()
        expect(
          await queueCommand(
            w.work,
            restarted.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stopRestart.signal,
              afterRound: async (outcome) => {
                expect(outcome.merged, "restart merges no new change").toEqual([])
                await waitForEnvironmentCleanup(workdir, outcome.run)
                stopRestart.abort()
              },
            },
            { json: true, workdir },
          ),
          restarted.stderr(),
        ).toBe(0)
        await w.git(["fetch", "--quiet", "origin", "main"])
        expect(await w.git(["merge-base", "--is-ancestor", head, "origin/main"])).toBe("")
        expect(existsSync(environment), restarted.stderr()).toBe(use === "held")
        const startupSelections = startupHistories.mock.calls.flatMap((args) =>
          Array.isArray(args[2]?.branches) ? [args[2].branches] : [],
        )
        expect(startupSelections).toHaveLength(1)
        expect(startupSelections[0]).toEqual(expect.arrayContaining([branch, olderBranch]))
        const attempts = readdirSync(join(workdir, "post-merge"))
          .filter((name) => name.endsWith(".json"))
          .map((name) => JSON.parse(readFileSync(join(workdir, "post-merge", name), "utf8")))
        expect(attempts).toContainEqual(
          expect.objectContaining({ merged: expect.arrayContaining([branch, olderBranch]) }),
        )
        const environmentRows = allCleanupRows(workdir).filter((row) => row.path === environment)
        expect(environmentRows.some((row) => row.result === "filed")).toBe(use === "unheld")
        if (use === "held") {
          const skipped = environmentRows.filter((row) => row.result === "skipped-held")
          expect(skipped).toHaveLength(1)
          expect(skipped[0]?.why).toContain(holder)
          expect(skipped[0]?.why).toContain("checked again at the next startup catch-up")
          expect(existsSync(closeRequestFile(workdir, environment))).toBe(false)
          expect(environmentRows.filter((row) => row.request !== undefined)).toEqual([])
        }
        expect(
          (await w.git(["rev-parse", `refs/heads/${branch}`])).trim(),
          "hold retains the released author ref",
        ).toBe(head)
        const logs = join(workdir, "logs")
        const heldRows = [logs, join(logs, "post-merge")].flatMap((dir) =>
          readdirSync(dir)
            .filter((name) => name.endsWith(".jsonl"))
            .flatMap((name) => readRunLog(dir, name.slice(0, -".jsonl".length))),
        )
        if (use === "unheld") {
          expect(heldRows).toContainEqual(
            expect.objectContaining({
              kind: "local-branch-retirement",
              branch,
              head,
              outcome: "kept",
              detail: "fixture author hold; branch kept",
            }),
          )
        }
      } finally {
        writeFileSync(release, "go")
        startupHistories.mockRestore()
        census.mockRestore()
      }
    },
    120_000,
  )

  /**
   * @failure A service start mints one housekeeping journal per merged round, and cleanup appends rows to a round journal whose final row was already written.
   * @level l2
   * @consumer the queue service operator reading logs/post-merge
   * @testonly none
   */
  it("keeps one housekeeping journal for the whole service start and never appends to a finished round journal (30105)", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "train: 1\nsetup: ':'\n")
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const branches = ["task/30105-first", "task/30105-second"]
    for (const [index, branch] of branches.entries()) {
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, `work-${index}.txt`), `${branch}\n`)
      await w.git(["add", `work-${index}.txt`])
      await w.git(["commit", "--quiet", "-m", `${branch} work`])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
    }
    const census = vi.spyOn(removely, "inspectProcessCwds").mockResolvedValue({
      complete: true,
      unreadable: [],
      mechanism: "proc",
      rows: [],
    })
    try {
      const stop = new AbortController()
      const roundRuns: string[] = []
      const finished = new Map<string, readonly Record<string, unknown>[]>()
      const io = capture(w.work)
      io.io.localBranchProtections = async () => ({ protections: [], evidence: [] })
      io.io.liveEnvironmentUse = async () => []
      expect(
        await queueCommand(
          w.work,
          io.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              // Every journal a previous round finished is still exactly what it
              // was: cleanup may never append after a round's own final row.
              for (const [run, rows] of finished) {
                expect(
                  readRunLog(join(workdir, "logs"), run),
                  `round journal ${run} unchanged by later cleanup`,
                ).toEqual(rows)
              }
              if (outcome.merged.length === 0) return
              roundRuns.push(outcome.run)
              finished.set(outcome.run, readRunLog(join(workdir, "logs"), outcome.run))
              await waitForEnvironmentCleanup(workdir, outcome.run)
              if (roundRuns.length === branches.length) stop.abort()
            },
          },
          { json: true, workdir },
        ),
        io.stderr(),
      ).toBe(0)
      expect(roundRuns).toHaveLength(branches.length)
      const housekeeping = readdirSync(join(workdir, "logs", "post-merge")).filter((name) => name.endsWith(".jsonl"))
      expect(housekeeping, "one housekeeping journal for the whole service start").toHaveLength(1)
      const rows = readRunLog(join(workdir, "logs", "post-merge"), housekeeping[0]!.slice(0, -".jsonl".length))
      // Condition 1: exactly one header. A second `run` row would read as one
      // run and silently ignore every later round's header fields.
      expect(
        rows.filter((row) => row.kind === "run"),
        "one header for the whole journal",
      ).toHaveLength(1)
      // Condition 3: finish() ran after the worker drained, so it persisted a
      // projection instead of refusing a source that changed while it read.
      expect(rows, "no journal-projection warning").not.toContainEqual(
        expect.objectContaining({ subject: "journal-projection" }),
      )
      for (const run of roundRuns) {
        expect(rows, `housekeeping journal carries the cleanup marker for ${run}`).toContainEqual(
          expect.objectContaining({ kind: "observation", command: "post-merge cleanup", queueRun: run }),
        )
        // Condition 2: attribution is positional. Every row carries the
        // journal's own id, so a round's rows are the ones between its marker
        // and the next marker; they must at least carry its cleanup.
        const marker = rows.findIndex((row) => row.kind === "observation" && row.queueRun === run)
        const nextMarker = rows.findIndex(
          (row, index) => index > marker && row.kind === "observation" && typeof row.queueRun === "string",
        )
        const own = rows.slice(marker + 1, nextMarker === -1 ? undefined : nextMarker)
        expect(marker, `marker position for ${run}`).toBeGreaterThan(0)
        expect(
          own.some((row) => row.scope === "environment-cleanup"),
          `environment-cleanup rows sit after the marker for ${run}`,
        ).toBe(true)
        // One home per truth: every row names this journal, never a foreign
        // run id, so the round is found only by the marker's position.
        expect(
          rows.every((row) => row.run === rows[0]!.run),
          "every row carries the journal's own id",
        ).toBe(true)
        expect(readRunLog(join(workdir, "logs"), run), `round journal ${run} ends as its own final row`).toEqual(
          finished.get(run),
        )
      }
    } finally {
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure The queue round removes expired round output the target still cites, because the round sweep never
   *          runs the target's declared `retention.holds` judge (34952).
   * @level l2
   * @consumer the hh-dev queue, whose .yrd.yml declares host-store-cleanup --judge-holds
   * @testonly none
   */
  it("a round runs the target's declared holds judge and keeps what it holds (34952)", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const judgeDir = mkdtempSync(join(tmpdir(), "yrd-cli-up-holds-"))
    roots.push(judgeDir)
    const asked = join(judgeDir, "asked.json")
    const judge = join(judgeDir, "judge.mjs")
    writeFileSync(
      judge,
      [
        "import { writeFileSync } from 'node:fs'",
        "const request = JSON.parse(await Bun.stdin.text())",
        `writeFileSync(${JSON.stringify(asked)}, JSON.stringify(request))`,
        "const verdicts = request.candidates.map((c) => ({ path: c.path, held: true, proof: 'cited by pm/x.md:1' }))",
        "process.stdout.write(JSON.stringify({ version: 1, verdicts, read: {} }))",
      ].join("\n"),
    )
    await redeclare(
      w,
      `setup: ':'\nretention:\n  holds: [${JSON.stringify(process.execPath)}, ${JSON.stringify(judge)}]\n`,
    )
    const expired = seedExpiredRoundOutput(workdir)
    const branch = "task/34952-holds"
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "work.txt"), `${branch}\n`)
    await w.git(["add", "work.txt"])
    await w.git(["commit", "--quiet", "-m", `${branch} work`])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
    const census = vi.spyOn(removely, "inspectProcessCwds").mockResolvedValue({
      complete: true,
      unreadable: [],
      mechanism: "proc",
      rows: [],
    })
    try {
      const stop = new AbortController()
      const io = capture(w.work)
      io.io.localBranchProtections = async () => ({ protections: [], evidence: [] })
      io.io.liveEnvironmentUse = async () => []
      expect(
        await queueCommand(
          w.work,
          io.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              if (outcome.merged.length === 0) return
              await vi.waitFor(() => expect(existsSync(asked), "the round's sweep asked the judge").toBe(true), {
                timeout: 60_000,
                interval: 100,
              })
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        io.stderr(),
      ).toBe(0)
      const request = JSON.parse(readFileSync(asked, "utf8")) as {
        version: number
        roots: string[]
        candidates: { path: string; kind: string }[]
      }
      expect(request.version).toBe(1)
      expect(request.roots).toEqual([join(workdir, "logs"), join(workdir, "checks")])
      expect(request.candidates).toContainEqual({ path: expired, kind: "removal" })
      expect(existsSync(expired), "the held directory survives the round").toBe(true)
    } finally {
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure A page the release worker could not send waits in its outbox until the next merge: an idle service
   *          never hands a holding outbox to its entry, or hands it every tick (hh #40243, @cto 0fbb9b46).
   * @level l2
   * @consumer a `notify:` entry declaring `outbox:` (Hightea's release-on-merge)
   * @testonly none
   */
  it("hands a holding outbox to its entry with no change merged, once per minute however many rounds run (40243)", async () => {
    // The queue is created from the declaration that names the entry, so its first notify-floors snapshot matches.
    const w = await world(false)
    await w.git(["config", "yrd.workdir", w.workdir])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const box = mkdtempSync(join(tmpdir(), "yrd-cli-up-outbox-"))
    roots.push(box)
    const outbox = join(box, "outbox")
    const told = join(box, "told.jsonl")
    fs.mkdirSync(outbox)
    writeFileSync(join(outbox, "page.json"), JSON.stringify({ to: "@pusher", reason: "dummy undelivered page" }))
    await redeclare(
      w,
      `setup: ':'\nnotify:\n  - pager:\n      on: [outbox]\n      outbox: ${outbox}\n      run: cat >> ${told}\n`,
    )
    const target = (await w.git(["rev-parse", "HEAD"])).trim()
    const declared = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (declared === undefined) throw new Error("the fixture target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      target,
      declared,
      new Date(),
    )
    const stop = new AbortController()
    const io = capture(w.work)
    io.io.localBranchProtections = async () => ({ protections: [], evidence: [] })
    io.io.liveEnvironmentUse = async () => []
    let rounds = 0
    let toldAfterFirst = false
    const mergedPerRound: number[] = []
    expect(
      await queueCommand(
        w.work,
        io.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            rounds += 1
            mergedPerRound.push(outcome.merged.length)
            if (rounds === 1) toldAfterFirst = existsSync(told)
            if (rounds >= 3) stop.abort()
          },
        },
        { json: true, workdir },
      ),
      `${io.stderr()}\n${io.stdout()}`,
    ).toBe(0)
    expect(mergedPerRound, "no change is merged in this world").toEqual([0, 0, 0])
    expect(toldAfterFirst, "the first idle round hands the outbox over").toBe(true)
    const lines = readFileSync(told, "utf8").trim().split("\n")
    expect(lines, "three rounds inside a minute tell once").toHaveLength(1)
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ record: "outbox", outbox })
    expect(io.stderr()).toContain(`yrd: handed pager its outbox ${outbox}`)
  }, 120_000)

  /**
   * @failure An outbox filled while the service sleeps waits out the whole interval and the next round: on yrd-hightea
   *          (--interval 120) a test-first ask waited 5m45s, against the declared "at most once a minute" (hh #42637).
   * @level l2
   * @consumer a `notify:` entry declaring `outbox:` (Hightea's release-on-merge, its asks and GO reads)
   * @testonly none
   */
  it("hands an outbox filled during a long sleep over within seconds, with no round run (42637)", async () => {
    const w = await world(false)
    await w.git(["config", "yrd.workdir", w.workdir])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const box = mkdtempSync(join(tmpdir(), "yrd-cli-up-outbox-sleep-"))
    roots.push(box)
    const outbox = join(box, "outbox")
    const told = join(box, "told.jsonl")
    fs.mkdirSync(outbox)
    await redeclare(
      w,
      `setup: ':'\nnotify:\n  - pager:\n      on: [outbox]\n      outbox: ${outbox}\n      run: cat >> ${told}\n`,
    )
    const target = (await w.git(["rev-parse", "HEAD"])).trim()
    const declared = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (declared === undefined) throw new Error("the fixture target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      target,
      declared,
      new Date(),
    )
    const stop = new AbortController()
    const io = capture(w.work)
    io.io.localBranchProtections = async () => ({ protections: [], evidence: [] })
    io.io.liveEnvironmentUse = async () => []
    let rounds = 0
    let filledAt = 0
    let handedAfterMs: number | undefined
    const watcher = setInterval(() => {
      if (filledAt > 0 && handedAfterMs === undefined && existsSync(told)) {
        handedAfterMs = Date.now() - filledAt
        stop.abort()
      }
    }, 50)
    const giveUp = setTimeout(() => stop.abort(), 30_000)
    try {
      expect(
        await queueCommand(
          w.work,
          io.io,
          {
            command: "up",
            // Ten minutes: only the outbox can end this sleep inside the test.
            intervalSeconds: 600,
            stop: stop.signal,
            afterRound: async () => {
              rounds += 1
              // The release worker queues its ask after the round, while the service sleeps.
              if (rounds === 1) {
                writeFileSync(join(outbox, "ask.json"), JSON.stringify({ to: "@pusher", reason: "test-first ask" }))
                filledAt = Date.now()
              }
            },
          },
          { json: true, workdir },
        ),
        `${io.stderr()}\n${io.stdout()}`,
      ).toBe(0)
    } finally {
      clearInterval(watcher)
      clearTimeout(giveUp)
    }
    expect(handedAfterMs, "the sleeping service hands the outbox over before the 30 s give-up").toBeDefined()
    expect(handedAfterMs ?? Number.POSITIVE_INFINITY).toBeLessThan(10_000)
    expect(rounds, "handed over from the sleep, not by a second round").toBe(1)
    expect(JSON.parse(readFileSync(told, "utf8").trim().split("\n")[0] ?? "")).toMatchObject({
      record: "outbox",
      outbox,
    })
  }, 60_000)

  /**
   * @failure An external declared use has no process cwd holder between
   *          commands, so automatic cleanup destroys its environment.
   * @level l2
   * @consumer the host declaring a persistent working directory
   * @testonly none
   */
  it("a declared seat cwd survives cleanup without a process holder", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const opened = capture(w.work)
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", head, "--bay", "declared-use", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const { path } = JSON.parse(opened.stdout()) as { path: string }
    const gitDir = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    const recordPath = join(gitDir, "yrd-open.json")
    const opening = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>
    writeFileSync(
      recordPath,
      JSON.stringify({
        ...opening,
        at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
        ...(opening.expiresAt === undefined ? {} : { expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
      }),
    )
    mkdirSync(join(path, "working"))
    const uses = vi.fn(async (_targetPath?: string) => [
      { path: join(path, "working"), reason: "declared working directory" },
    ])
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const alias = join(dirname(path), "declared-use-alias")
    symlinkSync(path, alias, "dir")
    const sibling = `${path}-neighbor`
    mkdirSync(sibling)
    try {
      const missingChild = join(alias, "not-created", "working")
      const missingOther = join(dirname(path), "retired-work", "not-created")
      const addresses = [join(path, "working"), path, alias, missingChild, sibling]
      for (const address of addresses) {
        // The reason NAMES the address, so each address here is a CHANGE of reason. A kept folder is written
        // once per change of reason per path, and that memory now outlives the process (#29679 row 5), so
        // addresses that resolve onto one environment with the SAME reason — the symlink alias below does —
        // are counted in the round footer and not reprinted. This test's subject is which addresses protect,
        // and the row it asserts on is the sweep saying it saw the use.
        uses.mockResolvedValue([
          { path: address, reason: `declared working directory (${address})` },
          ...(address === sibling ? [{ path: missingOther, reason: "retired declared working directory" }] : []),
        ])
        const stop = new AbortController()
        const run = capture(w.work)
        run.io.liveEnvironmentUse = uses
        const completedBefore = allCleanupRows(workdir).filter((row) => typeof row.remaining === "number").length
        const readsBefore = uses.mock.calls.filter(([targetPath]) => targetPath === undefined).length
        try {
          expect(
            await queueCommand(
              w.work,
              run.io,
              {
                command: "up",
                intervalSeconds: 0,
                stop: stop.signal,
                afterRound: async (outcome) => {
                  await waitForEnvironmentCleanup(workdir, outcome.run)
                  // 34928: the startup cleanup runs beside the first round, so on a loaded host the round's cleanup
                  // can finish first; stopping then left only one completed row (1 of 3 whole-file runs at load 61).
                  // Wait for both rows before stopping, bounded as the round wait is.
                  await vi.waitFor(
                    () =>
                      expect(
                        allCleanupRows(workdir).filter((row) => typeof row.remaining === "number").length -
                          completedBefore,
                        "startup and round cleanup both complete before the service stops",
                      ).toBeGreaterThanOrEqual(2),
                    { timeout: 30_000 },
                  )
                  stop.abort()
                },
              },
              { json: true, workdir },
            ),
            run.stderr(),
          ).toBe(0)
          const protects = address !== sibling
          expect(existsSync(path), run.stderr()).toBe(protects)
          if (protects) expect(run.stderr()).toContain("live use: declared working directory")
          else expect(run.stderr()).toContain("native retained removal proof accepted")
          const completed = allCleanupRows(workdir).filter((row) => typeof row.remaining === "number")
          expect(completed.length - completedBefore, "startup and round cleanup both complete").toBe(2)
          expect(
            uses.mock.calls.filter(([targetPath]) => targetPath === undefined).length - readsBefore,
            "one discovery read per completed nonempty cleanup",
          ).toBe(completed.filter((row) => row.result !== "none").length - completedBefore)
          expect(uses.mock.calls.filter(([targetPath]) => targetPath === path)).toHaveLength(protects ? 0 : 2)
        } finally {
          stop.abort()
        }
      }
    } finally {
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure Automatic cleanup destroys a clean environment between opening
   *          and its first edit, including time spent waiting for a review.
   * @level l2
   * @consumer the author starting work in an unheld environment
   * @testonly none
   */
  it("a newly opened environment survives cleanup inside the grace window and becomes eligible after it", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const opened = capture(w.work)
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", head, "--bay", "fresh-work", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const { path } = JSON.parse(opened.stdout()) as { path: string }
    const gitDir = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    const openingPath = join(gitDir, "yrd-open.json")
    const opening = JSON.parse(readFileSync(openingPath, "utf8")) as { at: string }
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const round = async (): Promise<Capture> => {
      const stop = new AbortController()
      const run = capture(w.work)
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
            { json: true, workdir },
          ),
          run.stderr(),
        ).toBe(0)
        return run
      } finally {
        stop.abort()
      }
    }
    try {
      const fresh = await round()
      expect(existsSync(path), fresh.stderr()).toBe(true)
      expect(fresh.stderr()).toContain(`fresh: opened ${opening.at}`)
      writeFileSync(
        openingPath,
        JSON.stringify({
          ...opening,
          at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
          ...("expiresAt" in opening && typeof opening.expiresAt === "string"
            ? { expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }
            : {}),
        }),
      )
      const aged = await round()
      expect(existsSync(path), aged.stderr()).toBe(false)
      expect(aged.stderr()).toContain("native retained removal proof accepted")
    } finally {
      census.mockRestore()
    }
  }, 120_000)

  it("re-proves a dirty environment every round and still keeps it", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "cached-retained", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const environment = JSON.parse(opened.stdout()) as { path: string }
    await ageOpening(environment.path)
    writeFileSync(join(environment.path, "dirty.txt"), "work to preserve\n")
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const native = gitSuperWorktree.createGitWorktreeStore
    let inspections = 0
    const factory = vi.spyOn(gitSuperWorktree, "createGitWorktreeStore").mockImplementation((options) => {
      const store = native(options)
      return {
        ...store,
        async inspectRemoval(...args) {
          inspections++
          return store.inspectRemoval(...args)
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    let rounds = 0
    let seenAtIdle = 0
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async () => {
              rounds++
              if (rounds === 2) {
                expect(inspections, "an unchanged idle pass re-proves removal").toBeGreaterThan(1)
                seenAtIdle = inspections
                await gitIn(environment.path)(["add", "dirty.txt"])
              }
              if (rounds === 3) stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(rounds).toBe(3)
      expect(inspections).toBeGreaterThan(seenAtIdle)
      expect(existsSync(environment.path)).toBe(true)
    } finally {
      stop.abort()
      factory.mockRestore()
      census.mockRestore()
    }
  })
  /**
   * @failure An idle first service round leaves eligible retained backlog environments behind.
   * @level l2
   * @consumer the operator whose unnamed detached environment has no authored issue bindings
   * @testonly none
   */
  it.each(["complete", "incomplete", "busy", "cleared-denial", "uncleared-denial"] as const)(
    "closes an unnamed retained backlog environment on its first idle round (%s)",
    async (coverage) => {
      const w = await world()
      await w.git(["config", "yrd.workdir", w.workdir])
      // The test pin's YRD_WORKDIR outranks git config; cleanupRows reads the declared root (hh 38659).
      vi.stubEnv("YRD_WORKDIR", undefined)
      await redeclare(w, "setup: ':'\n")
      await w.git(["fetch", "--quiet", "origin", "main"])
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", "unnamed-retained", "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const environment = JSON.parse(opened.stdout()) as { path: string }
      await ageOpening(environment.path)
      expect(existsSync(environment.path)).toBe(true)
      // The host may deny unrelated processes' CWDs. The projection is this
      // external capability boundary; queue, registry and retained removal stay real.
      let projection: removely.ProcessCwdProjection = {
        complete: coverage !== "incomplete",
        unreadable: [],
        mechanism: "proc",
        rows: coverage === "busy" ? [{ pid: process.pid, cwd: environment.path }] : [],
      }
      if (coverage === "cleared-denial" || coverage === "uncleared-denial") {
        // A denied same-UID cwd read, exactly as removely's census records it:
        // identity evidence (uid, comm, argv, denial code) and no readable row.
        // The caller must clear it with removely's own identity predicate, never
        // by trusting the argv an entry happens to carry. The UID is real, so
        // clearedByIdentity sees the same identity the production caller holds.
        const uid = process.getuid?.()
        if (uid === undefined) throw new Error("this queue case needs a real unix uid")
        projection = {
          complete: false,
          mechanism: "proc",
          rows: [],
          unreadable: [
            {
              pid: 4242,
              uid,
              comm: "bun",
              denied: ["process"],
              issues: [{ source: "process", resource: "cwd", reason: "denied", code: "EACCES" }],
              argv:
                coverage === "cleared-denial"
                  ? ["/usr/lib/systemd/systemd", "--user"]
                  : ["bun", "private-argument-must-not-be-reported"],
            },
          ],
        }
      }
      const census = vi.spyOn(removely, "inspectProcessCwds").mockResolvedValue(projection)
      try {
        const inventory = await environmentInventory(w.work, w.git, workdir)
        expect(
          inventory.rows.map((row) => row.path),
          JSON.stringify({
            environment,
            inventory,
            registered: await w.git(["worktree", "list", "--porcelain", "-z"]),
          }),
        ).toContain(environment.path)
        const stop = new AbortController()
        const run = capture(w.work)
        let rounds = 0
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: () => {
                rounds++
                stop.abort()
              },
            },
            { json: true, workdir },
          ),
          run.stderr(),
        ).toBe(0)
        expect(rounds, run.stdout() + run.stderr()).toBe(1)
        const allowsClose = coverage === "complete" || coverage === "cleared-denial"
        expect(existsSync(environment.path), run.stderr()).toBe(!allowsClose)
        const registration = await w.git(["worktree", "list", "--porcelain", "-z"])
        if (allowsClose) expect(registration).not.toContain(environment.path)
        else {
          expect(registration).toContain(environment.path)
          if (coverage === "busy") expect(run.stderr()).toContain("has CWD")
          else if (coverage === "uncleared-denial") {
            expect(run.stderr()).toContain("pid 4242 bun")
            expect(run.stderr()).toContain("EACCES")
            expect(run.stderr()).not.toContain("private-argument-must-not-be-reported")
          } else expect(run.stderr()).toContain("census proc incomplete")
        }
        // 22894 T7: the sweep's own closes (and its preserves) never file a
        // close request — delegation belongs to the direct verb alone.
        expect(listCloseRequests(workdir), run.stderr()).toEqual([])
        // The run record carries the service's own coverage receipt: rows,
        // unreadable rows, uncleared rows and completeness as this process read
        // them, which is the CWD ruling's acceptance evidence.
        const records = cleanupRows(w.workdir)
        expect(records.length, run.stderr()).toBeGreaterThan(0)
        // 0658070e added the walk telemetry: a closing round walks twice (walk 1, then the
        // pre-removal check) and records one decision age; a kept round walks once and records
        // none. Durations are native measurements, so only their shape is pinned.
        expect(records.at(-1)?.census, run.stderr()).toEqual({
          mechanism: "proc",
          complete: projection.complete,
          rows: projection.rows.length,
          unreadable: projection.unreadable.length,
          uncleared: coverage === "uncleared-denial" ? 1 : 0,
          calls: allowsClose ? 2 : 1,
          elapsed_ms: expect.any(Number),
          reader: { pid: process.pid, uid: expect.any(Number) },
          observed_at: expect.any(String),
          first_walk_ms: expect.any(Number),
          decision_ages_ms: allowsClose ? [expect.any(Number)] : [],
        })
      } finally {
        census.mockRestore()
      }
    },
  )

  /**
   * @failure 22894: a close request a caller filed because its own same-UID
   *          census could not certify the close is never consumed, so the
   *          environment waits for a human.
   * @level   l2
   * @consumer the seat whose sandbox scopes ptrace over other same-UID pids
   * @testonly none
   */
  it.each([false, true, "preview"] as const)(
    "consumes a filed close request locally and lists it from another repository: %s",
    async (held) => {
      const w = await world()
      await w.git(["config", "yrd.workdir", w.workdir])
      await redeclare(w, "setup: ':'\n")
      await w.git(["fetch", "--quiet", "origin", "main"])
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", "delegated-close", "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const environment = JSON.parse(opened.stdout()) as { path: string }
      const uid = process.getuid?.()
      if (uid === undefined) throw new Error("this queue case needs a real unix uid")
      const file = closeRequestFile(workdir, environment.path)
      const request = {
        name: basename(environment.path),
        path: environment.path,
        requester: "@dev/luna2",
        uid,
        at: new Date().toISOString(),
        intent: "close",
        predicate: "direct-admission",
        options: { noRehome: true },
        head: selected,
      } as const
      writeCloseRequest(workdir, request)
      const gone = environment.path + "-gone"
      writeCloseRequest(workdir, { ...request, path: gone, name: basename(gone) })
      const expired = seedExpiredRoundOutput(workdir)
      const loop = join(workdir, "loop")
      fs.symlinkSync(loop, loop)
      const unreadable = join(loop, "cannot-read")
      writeCloseRequest(workdir, { ...request, path: unreadable, name: basename(unreadable) })
      const census = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const stop = new AbortController()
      const run = capture(held === "preview" ? (await world()).work : w.work)
      const runs: string[] = []
      run.io.liveEnvironmentUse = async (target?: string) =>
        held === true && target === environment.path
          ? [{ path: target, reason: "active owner acquired after filing" }]
          : []
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: (outcome) => {
                runs.push(outcome.run)
                if (held !== "preview" || runs.length === 4) stop.abort()
              },
            },
            { json: true, workdir, projectRoot: w.work },
          ),
          run.stderr(),
        ).toBe(0)
        expect(existsSync(expired), "the round still sweeps expired output").toBe(false)
        if (held === "preview") {
          expect(runs).toHaveLength(4)
          for (const tick of runs.slice(2)) {
            expect(readRunLog(join(workdir, "logs"), tick)).toContainEqual(
              expect.objectContaining({ subject: "round-skipped" }),
            )
          }
          expect(allCleanupRows(workdir)).toContainEqual(
            expect.objectContaining({
              registry: w.work,
              closed: 0,
              pending: expect.arrayContaining([
                expect.objectContaining({ path: environment.path, state: "registered", head: selected }),
                expect.objectContaining({ path: gone, state: "gone" }),
                expect.objectContaining({ path: unreadable, state: "unreadable" }),
              ]),
            }),
          )
          expect(existsSync(environment.path)).toBe(true)
          expect(listCloseRequests(workdir)).toHaveLength(3)
          return
        }
        expect(allCleanupRows(workdir)).toContainEqual(
          expect.objectContaining({ path: unreadable, result: "unreadable" }),
        )
        expect(readCloseRequest(closeRequestFile(workdir, unreadable))?.triedAt).toBeDefined()
        expect(allCleanupRows(workdir)).toContainEqual(
          expect.objectContaining({ path: gone, result: "already-removed" }),
        )
        expect(existsSync(environment.path), run.stderr()).toBe(held)
        // #41802 (a)+(b) c2 (@cto 76a8ecde (b)): a host-held environment's close request is not retired — it stays
        // STANDING, bounded and named, so the seat's in-flight use does not erase who asked for the close.
        expect(existsSync(file), run.stderr()).toBe(held)
        const outcome = allCleanupRows(workdir).find(
          (row) => row.result === (held ? "kept" : "closed") && typeof row.request === "object",
        )
        expect(outcome, JSON.stringify(allCleanupRows(workdir))).toBeDefined()
        expect(outcome?.path).toBe(environment.path)
        if (!held) expect(outcome).toMatchObject({ head: selected, branch: null })
        expect(outcome?.request).toMatchObject({
          requester: "@dev/luna2",
          path: environment.path,
          head: selected,
          options: { noRehome: true },
        })
        if (held) {
          expect(JSON.stringify(outcome)).toContain("live use: active owner acquired after filing")
          expect(String(outcome?.why)).toContain("close refused 1 of 3; the request stands and is retried next round")
          expect((outcome?.request as { coverageAttempts?: number }).coverageAttempts).toBe(1)
        }
      } finally {
        stop.abort()
        census.mockRestore()
      }
    },
    120_000,
  )

  /**
   * @failure 22894: a request whose round ALSO cannot take a complete census is
   *          either retried forever (the file grows without bound) or dropped on
   *          the first refusal (the intent is lost without a record).
   * @level   l2
   * @consumer the operator whose workdir must not accumulate dead requests
   * @testonly none
   */
  it("retries a request whose close census is incomplete and keeps it standing at the bound (22894 T3, 37455-A)", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "delegated-retry", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const environment = JSON.parse(opened.stdout()) as { path: string }
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error("this queue case needs a real unix uid")
    const file = closeRequestFile(workdir, environment.path)
    writeCloseRequest(workdir, {
      name: basename(environment.path),
      path: environment.path,
      requester: "@dev/luna2",
      uid,
      at: new Date().toISOString(),
      intent: "close",
      predicate: "direct-admission",
      options: { noRehome: true },
      head: selected,
    })
    const roundCensus = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    // The round reads every pid; the CLOSE (the same-UID census) does not. This
    // is 22894's specimen, narrowed to the admission boundary.
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    vi.mocked(removely.inspectProcessCensus).mockResolvedValue({
      rows: [],
      coverage: {
        ...observed.coverage,
        complete: false,
        unreadable: [
          {
            pid: 4242,
            uid,
            comm: "bun",
            denied: ["process"],
            issues: [{ source: "process", resource: "cwd", reason: "denied", code: "EACCES" }],
            argv: ["bun", "private-argument-must-not-be-reported"],
          },
        ],
      },
    })
    const stop = new AbortController()
    let rounds = 0
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: () => {
              rounds++
              if (rounds === 3) stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const requestRows = allCleanupRows(workdir).filter((row) => typeof row.request === "object")
      // #41802 (@cto a842a026): once the round is told to stop, no close starts; the request it then meets is
      // left standing by name as deferred, never attempted and never dropped.
      const stopping = requestRows.filter((row) => row.result === "deferred")
      expect(
        stopping.every((row) => String(row.why).startsWith("stopping: ")),
        JSON.stringify(stopping),
      ).toBe(true)
      const rows = requestRows.filter((row) => row.result !== "deferred")
      // #37455-A (@cto 66909a0f): the bound keeps the request standing instead of retiring it, so the
      // environment is removed on the first round whose census certifies coverage — never forgotten
      // while the pid that blocked it is unreadable.
      expect(rows.length, JSON.stringify(rows)).toBeGreaterThanOrEqual(3)
      expect(rows.filter((row) => row.result === "kept").length, JSON.stringify(rows)).toBe(rows.length)
      expect(rows.filter((row) => row.result === "retired").length, JSON.stringify(rows)).toBe(0)
      const attempts = rows.map((row) => (row.request as { coverageAttempts?: number }).coverageAttempts)
      expect([...attempts].sort((left, right) => (left ?? 0) - (right ?? 0))).toEqual(
        rows.map((_, index) => Math.min(index + 1, 3)),
      )
      expect(existsSync(environment.path), run.stderr()).toBe(true)
      expect(existsSync(file), run.stderr()).toBe(true)
      // The request pass refuses rather than delegating, so no second request
      // file is ever written into the slot it just staged away: the standing
      // request is the same file, restored in place.
      expect(listCloseRequests(workdir), run.stderr()).toEqual([file])
      for (const row of rows) {
        expect((row.request as { coverageAttempts?: number }).coverageAttempts).toBeLessThanOrEqual(3)
      }
      // @cto 13:21 PST (@hh/var/@cto/do-20261114T1623/34329-retirement-diagnostic-ruling.md): the row
      // names the requested operation, the bound, the standing request's fate and the close's own
      // recorded options, and it carries no routing owner (ADR 0007).
      const capped = rows.find((row) => String(row.why).includes("bound"))
      const retirement = String(capped?.why)
      expect(retirement).toContain("coverage refused at the 3-round bound")
      expect(retirement).toContain("the request stands and is retried every round")
      expect(retirement).toContain("EACCES")
      expect(retirement).toContain("re-file the same close --no-rehome")
      expect(retirement).not.toMatch(/\bowner\b/i)
    } finally {
      stop.abort()
      roundCensus.mockRestore()
    }
  }, 120_000)

  describe("delegated release requests (29772)", () => {
    // A confined seat's --apply files the release; the round, whose census reads every same-UID pid, runs it.
    async function filedRelease(name: string, discard = false) {
      const w = await world()
      await w.git(["config", "yrd.workdir", w.workdir])
      await redeclare(w, "setup: ':'\n")
      await w.git(["fetch", "--quiet", "origin", "main"])
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", name, "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const environment = (JSON.parse(opened.stdout()) as { path: string }).path
      const branch = `task/29772-${name}`
      const inEnv = gitIn(environment)
      const commit = async (message: string) => {
        writeFileSync(join(environment, "payload.txt"), `${message}\n`)
        await inEnv(["add", "payload.txt"])
        await inEnv([
          "-c",
          "user.name=fixture",
          "-c",
          "user.email=fixture@test.invalid",
          "commit",
          "--quiet",
          "-m",
          message,
        ])
        return (await inEnv(["rev-parse", "HEAD"])).trim()
      }
      await inEnv(["checkout", "--quiet", "-b", branch])
      const tip = await commit("private committed work")
      const uid = process.getuid?.()
      if (uid === undefined) throw new Error("this queue case needs a real unix uid")
      const { file } = writeReleaseRequest(workdir, {
        intent: "release-checkout",
        name: basename(w.work),
        path: w.work,
        requester: "@dev/luna5",
        uid,
        at: new Date().toISOString(),
        predicate: "direct-admission",
        release: {
          branch,
          tip,
          issue: "29772",
          reason: "retain checkout",
          by: "@dev/luna5",
          submodules: false,
          ...(discard ? { discard: true } : {}),
        },
      })
      return { w, workdir, environment, branch, tip, file, inEnv, commit }
    }
    async function oneRound(w: Awaited<ReturnType<typeof world>>, workdir: string) {
      const roundCensus = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const stop = new AbortController()
      const run = capture(w.work)
      run.io.liveEnvironmentUse = async () => []
      run.io.localBranchProtections = async () => ({ protections: [], evidence: [] })
      try {
        const exit = await queueCommand(
          w.work,
          run.io,
          { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
          { json: true, workdir },
        )
        const rows = allCleanupRows(workdir).filter(
          (row) => (row.request as { intent?: string } | undefined)?.intent === "release-checkout",
        )
        return { exit, run, rows }
      } finally {
        stop.abort()
        roundCensus.mockRestore()
      }
    }

    /**
     * @failure 29772: a release request no caller here could certify stands forever, so the seat's branch is
     *          never released; the round must run it under its own complete census and keep the checkout bytes.
     * @level   l2
     * @consumer a Landlock-confined seat whose own census cannot read a same-UID pid
     * @testonly none
     */
    // 31936: if replay drops explicit discard intent, this queue-owned request
    // silently becomes ordinary root release. The ordinary case cannot catch it.
    it("preserves discard intent on replay and keeps a queue-owned branch", async () => {
      const filed = await filedRelease("discard-refused", true)
      const { exit, run, rows } = await oneRound(filed.w, filed.workdir)
      expect(exit, run.stderr()).toBe(0)
      expect(rows).toHaveLength(1)
      expect(String(rows[0]?.why)).toContain("--discard requires a component author checkout")
      expect((await filed.w.git(["rev-parse", `refs/heads/${filed.branch}`])).trim()).toBe(filed.tip)
      expect((await filed.inEnv(["symbolic-ref", "HEAD"])).trim()).toBe(`refs/heads/${filed.branch}`)
      expect(readFileSync(join(filed.environment, "payload.txt"), "utf8")).toBe("private committed work\n")
    }, 120_000)

    /**
     * @failure @cto 13:21 PST (34329): a retired release request reported as a generic close, or whose remedy
     *          says yrd env close, changes the operation the requester asked for.
     * @level   l2
     * @consumer the seat that filed a release and must be able to re-file the SAME intent
     * @testonly none
     */
    it("retires a release request after three incomplete-census rounds with the release remedy, not a close", async () => {
      const filed = await filedRelease("retire-release")
      const uid = process.getuid?.()
      if (uid === undefined) throw new Error("this queue case needs a real unix uid")
      const roundCensus = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
      vi.mocked(removely.inspectProcessCensus).mockResolvedValue({
        rows: [],
        coverage: {
          ...observed.coverage,
          complete: false,
          unreadable: [
            {
              pid: 5252,
              uid,
              comm: "bun",
              denied: ["process"],
              issues: [{ source: "process", resource: "cwd", reason: "denied", code: "EACCES" }],
              argv: ["bun", "private-argument-must-not-be-reported"],
            },
          ],
        },
      })
      const stop = new AbortController()
      let rounds = 0
      const run = capture(filed.w.work)
      run.io.liveEnvironmentUse = async () => []
      run.io.localBranchProtections = async () => ({ protections: [], evidence: [] })
      try {
        expect(
          await queueCommand(
            filed.w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: () => {
                rounds++
                if (rounds === 3) stop.abort()
              },
            },
            { json: true, workdir: filed.workdir },
          ),
          run.stderr(),
        ).toBe(0)
      } finally {
        stop.abort()
        roundCensus.mockRestore()
      }
      const rows = allCleanupRows(filed.workdir).filter(
        (row) => (row.request as { intent?: string } | undefined)?.intent === "release-checkout",
      )
      const retired = rows.find((row) => row.result === "retired")
      expect(retired, JSON.stringify(rows)).toBeDefined()
      const why = String(retired?.why)
      expect(why).toContain("release not performed:")
      expect(why).toContain("the census could not certify coverage in 3 rounds (bound 3)")
      expect(why).toContain("pending request retired")
      expect(why).toContain(
        `yrd drop ${filed.branch} --local --release-checkout --tip ${filed.tip} --issue 29772 --reason "retain checkout"`,
      )
      expect(why).not.toContain("yrd env close")
      expect(existsSync(filed.file), run.stderr()).toBe(false)
      // A retirement is not a release: the branch, its checkout bytes and the worktree all survive.
      expect(await filed.w.git(["for-each-ref", `refs/heads/${filed.branch}`])).toContain(filed.branch)
      expect((await filed.inEnv(["rev-parse", "HEAD"])).trim()).toBe(filed.tip)
      expect(readFileSync(join(filed.environment, "payload.txt"), "utf8")).toBe("private committed work\n")
    }, 180_000)

    it("releases the branch in the round and keeps the checkout bytes", async () => {
      const filed = await filedRelease("released")
      const { exit, run, rows } = await oneRound(filed.w, filed.workdir)
      expect(exit, run.stderr()).toBe(0)
      expect(
        rows.map((row) => row.result),
        JSON.stringify(rows),
      ).toEqual(["released"])
      expect(String(rows[0]?.why)).toContain("checkout bytes kept")
      expect(existsSync(filed.file), run.stderr()).toBe(false)
      expect(listCloseRequests(filed.workdir)).toEqual([])
      expect(await filed.w.git(["for-each-ref", `refs/heads/${filed.branch}`])).toBe("")
      expect(readFileSync(join(filed.environment, "payload.txt"), "utf8")).toBe("private committed work\n")
      expect((await filed.inEnv(["rev-parse", "HEAD"])).trim()).toBe(filed.tip)
    }, 120_000)

    /**
     * @failure 29772: the round's release admits a checkout a readable process still holds, or retries it
     *          forever; a readable holder retires the request at once, the holder named, the branch kept.
     * @level   l2
     * @consumer the seat whose live process is inside the checkout
     * @testonly none
     */
    it("retires the request at once, holder named, when a readable process holds the checkout", async () => {
      const filed = await filedRelease("held")
      const actual = await vi.importActual<typeof import("removely")>("removely")
      const observed = await actual.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
      const template = observed.rows.find((row) => row.sources.cwd?.availability === "readable")
      if (template === undefined || idleCensus === undefined) throw new Error("this case needs a readable census row")
      vi.mocked(removely.inspectProcessCensus).mockResolvedValue({
        ...idleCensus,
        rows: [
          {
            ...template,
            pid: 4343,
            ppid: 1,
            sources: { ...template.sources, cwd: { availability: "readable", value: filed.environment } },
          },
        ],
      } as never)
      const { exit, run, rows } = await oneRound(filed.w, filed.workdir)
      expect(exit, run.stderr()).toBe(0)
      expect(
        rows.map((row) => row.result),
        JSON.stringify(rows),
      ).toEqual(["retired"])
      expect(String(rows[0]?.why)).toContain(`process 4343 has CWD ${filed.environment}`)
      expect(existsSync(filed.file), run.stderr()).toBe(false)
      expect((await filed.w.git(["rev-parse", `refs/heads/${filed.branch}`])).trim()).toBe(filed.tip)
    }, 120_000)

    /**
     * @failure 29772: the round releases a branch that moved after the request was filed, retiring work the
     *          requester never saw; the tip is read first and a moved branch retires the request untouched.
     * @level   l2
     * @consumer the seat that kept working on the branch after filing
     * @testonly none
     */
    /**
     * @failure 29772 (@cto 585d1eac b): a tip the round cannot read (lock, permission, I/O) was journaled as
     *          stale-reference, so an operator concludes the branch moved; it is its own class, cause named.
     * @level   l2
     * @consumer the operator reading the round's journal
     * @testonly none
     */
    it("retires the request as unreadable, cause named, when the branch tip cannot be read", async () => {
      const filed = await filedRelease("unreadable")
      const actual = await vi.importActual<typeof import("@yrd/queue-core")>("@yrd/queue-core")
      const refAt = vi.spyOn(queueCore, "refAt").mockImplementation(async (git, ref, kind) => {
        if (ref === `refs/heads/${filed.branch}`) throw new Error("fixture: cannot read the ref while it is locked")
        return actual.refAt(git, ref, kind)
      })
      let round: Awaited<ReturnType<typeof oneRound>>
      try {
        round = await oneRound(filed.w, filed.workdir)
      } finally {
        refAt.mockRestore()
      }
      const { exit, run, rows } = round
      expect(exit, run.stderr()).toBe(0)
      expect(
        rows.map((row) => row.result),
        JSON.stringify(rows),
      ).toEqual(["unreadable"])
      expect(String(rows[0]?.why)).toContain("fixture: cannot read the ref while it is locked")
      expect(String(rows[0]?.why)).toContain("nothing applied")
      expect(existsSync(filed.file), run.stderr()).toBe(false)
      expect((await filed.w.git(["rev-parse", `refs/heads/${filed.branch}`])).trim()).toBe(filed.tip)
    }, 120_000)

    it("retires the request as stale-reference, nothing applied, when the branch moved after filing", async () => {
      const filed = await filedRelease("moved")
      const moved = await filed.commit("work after the request")
      const { exit, run, rows } = await oneRound(filed.w, filed.workdir)
      expect(exit, run.stderr()).toBe(0)
      expect(
        rows.map((row) => row.result),
        JSON.stringify(rows),
      ).toEqual(["stale-reference"])
      expect(String(rows[0]?.why)).toContain(`is ${moved}, not the requested tip ${filed.tip}`)
      expect(existsSync(filed.file), run.stderr()).toBe(false)
      expect((await filed.w.git(["rev-parse", `refs/heads/${filed.branch}`])).trim()).toBe(moved)
    }, 120_000)
  })

  /**
   * @failure 22894 fix 1: the cursor sweep's census pre-check passes and its own
   *          close then finds coverage incomplete, so the SERVICE files a close
   *          request, which a later round satisfies under the DIRECT predicate —
   *          a close nobody asked for, under the asked-for rule.
   * @level   l2
   * @consumer the operator whose env must survive a close no one requested
   * @testonly none
   */
  it("a sweep close whose own census is incomplete refuses and files no request (22894 fix 1)", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "unnamed-retained", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const environment = JSON.parse(opened.stdout()) as { path: string }
    await ageOpening(environment.path)
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error("this queue case needs a real unix uid")
    const roundCensus = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    vi.mocked(removely.inspectProcessCensus).mockResolvedValue({
      rows: [],
      coverage: {
        ...observed.coverage,
        complete: false,
        unreadable: [
          {
            pid: 4242,
            uid,
            comm: "bun",
            denied: ["process"],
            issues: [{ source: "process", resource: "cwd", reason: "denied", code: "EACCES" }],
            argv: ["bun", "private-argument-must-not-be-reported"],
          },
        ],
      },
    })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(existsSync(environment.path), run.stderr()).toBe(true)
      expect(listCloseRequests(workdir), run.stderr()).toEqual([])
      const rows = allCleanupRows(workdir).filter((row) => row.path === environment.path)
      expect(rows.length, run.stderr()).toBeGreaterThan(0)
      expect(
        rows.every((row) => row.request === undefined),
        JSON.stringify(rows),
      ).toBe(true)
      expect(
        rows.some((row) => String(row.why).includes("pid 4242")),
        JSON.stringify(rows),
      ).toBe(true)
    } finally {
      stop.abort()
      roundCensus.mockRestore()
    }
  }, 120_000)

  /**
   * @failure 22894 fix 3: a round that dies mid-close leaves its staged request
   *          behind, and nothing ever lists the staging directory, so the row is
   *          orphaned forever with no journal row.
   * @level   l2
   * @consumer the operator whose request must survive a service restart
   * @testonly none
   */
  it("names and re-evaluates a staged request a dead round left behind (22894 fix 3)", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error("this queue case needs a real unix uid")
    const open = async (bay: string): Promise<string> => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", selected, "--bay", bay, "--json", "--expires", "1d"], run.io),
        run.stderr(),
      ).toBe(0)
      return (JSON.parse(run.stdout()) as { path: string }).path
    }
    const request = (path: string) => ({
      name: basename(path),
      path,
      requester: "@dev/luna2",
      uid,
      at: new Date().toISOString(),
      intent: "close" as const,
      predicate: "direct-admission" as const,
      options: { noRehome: true },
      head: selected,
    })
    // A: staged, slot free (the round died mid-close). B: staged, and a
    // re-request already stands in its slot.
    const first = await open("delegated-staged")
    writeCloseRequest(workdir, request(first))
    const firstStaged = stageCloseRequest(closeRequestFile(workdir, first))
    const second = await open("delegated-superseded")
    writeCloseRequest(workdir, { ...request(second), options: { preserve: true } })
    const slot = closeRequestFile(workdir, second)
    const secondStaged = stageCloseRequest(slot)
    const newer = { ...request(second), requester: "@dev/luna3" }
    writeCloseRequest(workdir, newer)
    restoreCloseRequest(secondStaged, slot, 0)
    expect(readCloseRequest(slot)).toMatchObject(newer)
    standCloseRequest(secondStaged, slot, { since: newer.at })
    expect(readCloseRequest(slot)).toMatchObject(newer)
    expect(existsSync(firstStaged)).toBe(true)
    expect(existsSync(secondStaged)).toBe(true)
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    let rounds = 0
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              await waitForEnvironmentCleanup(workdir, outcome.run)
              rounds++
              if (rounds === 2) stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const rows = allCleanupRows(workdir).filter((row) => typeof row.request === "object")
      // The free slot is named and put back, then closed in the same round.
      expect(rows.filter((row) => row.result === "interrupted").length, JSON.stringify(rows)).toBe(1)
      // The occupied slot is named and its staged copy dropped, so the standing
      // re-request is the one that lives on.
      expect(rows.filter((row) => row.result === "interrupted-superseded").length, JSON.stringify(rows)).toBe(1)
      expect(rows.filter((row) => row.result === "closed").length, JSON.stringify(rows)).toBe(2)
      expect(existsSync(firstStaged), run.stderr()).toBe(false)
      expect(existsSync(secondStaged), run.stderr()).toBe(false)
      expect(existsSync(first), run.stderr()).toBe(false)
      expect(existsSync(second), run.stderr()).toBe(false)
      expect(listCloseRequests(workdir)).toEqual([])
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure Issue-looking names override native cleanup eligibility, or a
   *          held environment, an unmerged HEAD, or a borrowed store is removed.
   * @level l2
   * @consumer the operator whose ancestor environments retire while held,
   *           unmerged or borrowed work survives an idle queue round
   * @testonly none
   */
  it("closes ancestor environments regardless of issue-looking names and keeps native protections", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    // Issue-looking names do not license or prevent cleanup. Exact ancestry,
    // explicit holds and native borrower custody determine the result.
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const open = async (bay: string, extra: readonly string[] = []): Promise<string> => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", bay, "--json", ...extra, "--expires", "1d"],
          run.io,
        ),
        run.stderr(),
      ).toBe(0)
      const environment = JSON.parse(run.stdout()) as { path: string }
      await ageOpening(environment.path)
      expect(existsSync(environment.path)).toBe(true)
      return environment.path
    }
    const held = await open("held-retained", ["--hold", "operator asked"])
    const closedIssue = await open("27601-closed")
    const issueOpen = await open("27600-open")
    const unmerged = await open("unmerged-retained")
    await gitIn(unmerged)(["commit", "--quiet", "--allow-empty", "-m", "not on main yet"])
    const droppedUnmerged = await open("27602-dropped")
    await gitIn(droppedUnmerged)(["commit", "--quiet", "--allow-empty", "-m", "dropped but unique"])
    const borrowed = await open("borrowed-retained")
    const borrower = "sibling-retained-environment"
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const native = gitSuperWorktree.createGitWorktreeStore
    const factory = vi.spyOn(gitSuperWorktree, "createGitWorktreeStore").mockImplementation((options) => {
      const store = native(options)
      return {
        ...store,
        async inspectRemoval(path: string, inspectOptions?: Readonly<{ excludedSubmodules?: readonly string[] }>) {
          const inspection = await store.inspectRemoval(path, inspectOptions)
          return path === borrowed ? { ...inspection, borrowers: [borrower] } : inspection
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      // Withdrawal files only its own terminal intent; only the service sweeps
      // the unrelated, old, merged environment bound to the closed issue.
      const branch = "task/withdraw-no-environment"
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      await w.git(["commit", "--quiet", "--allow-empty", "-m", "withdraw this distinct change"])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", {
        branch,
        submitter: "@dev/4",
        target: { branch: "main", remote: "origin" },
      })
      const withdrawn = capture(w.work)
      expect(
        await queueCommand(
          w.work,
          withdrawn.io,
          { command: "withdraw", branch, by: "@dev/4" },
          { json: true, workdir },
        ),
        withdrawn.stderr(),
      ).toBe(0)
      expect(existsSync(closedIssue), withdrawn.stderr()).toBe(true)
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async () => {
              await vi.waitFor(() => expect([closedIssue, issueOpen].every((path) => !existsSync(path))).toBe(true), {
                timeout: 30_000,
              })
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const stderr = run.stderr()
      const registration = await w.git(["worktree", "list", "--porcelain", "-z"])
      expect(existsSync(closedIssue), stderr).toBe(false)
      expect(registration, stderr).not.toContain(closedIssue)
      expect(existsSync(issueOpen), stderr).toBe(false)
      expect(registration, stderr).not.toContain(issueOpen)
      for (const path of [held, unmerged, droppedUnmerged, borrowed]) {
        expect(existsSync(path), stderr).toBe(true)
        expect(registration, stderr).toContain(path)
      }
      expect(stderr).toContain("held: operator asked")
      expect(stderr).toContain("is not on target")
      expect(stderr).toContain(`borrowed by ${borrower}`)
    } finally {
      stop.abort()
      factory.mockRestore()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure 21122: MERGED must close the environment opened for that change,
   *          including a symlinked home.
   * @level l2
   * @consumer the seat whose change just landed and whose env should delete itself
   * @testonly none
   */
  it.each(
    [
      { closes: true, linkedRoot: true, requester: "@dev/13" },
      // AC1: an exact merged job is terminal even inside the ordinary opening grace.
      { closes: true, linkedRoot: false, fresh: true },
      { closes: false, linkedRoot: false, fresh: true, advanced: true },
      { closes: false, linkedRoot: true, liveUse: true },
      { closes: false, linkedRoot: false, failingReader: true },
      { closes: false, linkedRoot: false, invalidReader: true },
    ].map((row) => ({
      requester: undefined as string | undefined,
      fresh: false,
      advanced: false,
      liveUse: false,
      failingReader: false,
      invalidReader: false,
      ...row,
    })),
  )(
    "a merge closes only its original environment (linked root $linkedRoot, fresh $fresh, advanced $advanced, live use $liveUse, failed reader $failingReader, invalid reader $invalidReader)",
    async ({ closes, linkedRoot, fresh, advanced, liveUse, failingReader, invalidReader, requester }) => {
      const w = await world()
      if (linkedRoot) {
        const physical = join(dirname(w.work), "physical-bays")
        const alias = join(dirname(w.work), "alias-bays")
        mkdirSync(physical)
        symlinkSync(physical, alias, "dir")
        await w.git(["config", "worktree.poolRoot", alias])
      }
      await w.git(["config", "yrd.workdir", w.workdir])
      await redeclare(w, "setup: ':'\n")
      await w.git(["fetch", "--quiet", "origin", "main"])
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      const workdir = await workdirOf(w.git, { cwd: w.work })
      await w.git(["checkout", "--quiet", "-b", "task/21122-merge", "main"])
      writeFileSync(join(w.work, "21122-merge.txt"), "merged work\n")
      await w.git(["add", "21122-merge.txt"])
      await w.git(["commit", "--quiet", "-m", "bound change whose env must close on merge"])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", {
        branch: "task/21122-merge",
        submitter: "@dev/13",
        target: { branch: "main", remote: "origin" },
      })
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", "--bay", "21122-merge", "--expires", "1d", "--json"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const openedEnvironment = JSON.parse(opened.stdout()) as { path: string }
      const environment = { path: realpathSync(openedEnvironment.path) }
      if (linkedRoot) expect(environment.path).not.toBe(openedEnvironment.path)
      if (!fresh) await ageOpening(environment.path)
      // Same live checkout in all cases; the environment's opening differs.
      await gitIn(environment.path)(["checkout", "--quiet", "task/21122-merge"])
      // AC3: a new local commit is still active work although the submitted head lands.
      if (advanced) await gitIn(environment.path)(["commit", "--quiet", "--allow-empty", "-m", "next unsubmitted work"])
      expect(existsSync(environment.path)).toBe(true)
      const census = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const stop = new AbortController()
      const run = capture(w.work)
      let merged: readonly string[] = []
      if (liveUse || failingReader || invalidReader) {
        run.io.liveEnvironmentUse = vi.fn(async () => {
          if (failingReader) throw new Error("declaration read failed")
          if (invalidReader) return [{ path: "relative/working", reason: "declared work" }]
          return [{ path: openedEnvironment.path, reason: "declared work" }]
        })
      }
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: async (outcome) => {
                merged = outcome.merged
                await waitForEnvironmentCleanup(workdir, outcome.run)
                stop.abort()
              },
            },
            { json: true, workdir, env: { ...process.env, YRD_DEFAULT_SUBMITTER: requester } },
          ),
          run.stderr(),
        ).toBe(0)
        expect(merged, run.stderr()).toEqual(["task/21122-merge"])
        expect(existsSync(environment.path), run.stderr()).toBe(!closes)
        expect(listCloseRequests(workdir), run.stderr()).toEqual([])
        if (liveUse || failingReader || invalidReader) expect(run.io.liveEnvironmentUse).toHaveBeenCalledTimes(2)
        if (invalidReader) expect(run.stderr()).toContain("live environment-use reader unavailable")
        if (liveUse) expect(run.stderr()).toContain("live use: declared work")
        if (failingReader) {
          expect(run.stderr()).toContain("live environment-use reader unavailable: Error: declaration read failed")
        }
        const filed = allCleanupRows(workdir).filter((row) => row.result === "filed" && row.path === environment.path)
        expect(filed, JSON.stringify(allCleanupRows(workdir))).toHaveLength(closes ? 1 : 0)
        const closed = allCleanupRows(workdir).find((row) => row.result === "closed" && typeof row.request === "object")
        if (closes) {
          expect(closed, JSON.stringify(allCleanupRows(workdir))).toBeDefined()
          expect(closed?.path).toBe(environment.path)
          expect(closed?.request).toMatchObject({ requester: requester ?? "yrd" })
        } else {
          expect(closed, JSON.stringify(allCleanupRows(workdir))).toBeUndefined()
        }
      } finally {
        stop.abort()
        census.mockRestore()
      }
    },
    120_000,
  )

  /**
   * @failure MERGED-close treats `--bay` as standing or files terminal intent
   *          without recorded opening lifetime. General ancestry cleanup is
   *          independent and must carry its native removal proof.
   * @level l2
   * @consumer the seat whose job env should delete itself and whose standing
   *           home must survive the same merge
   * @testonly none
   */
  it.each([
    {
      label: "--keep standing survives merge",
      leaf: "21122-keep",
      open: ["--bay", "21122-keep", "--keep"],
      unlinkRecord: false,
      closes: false,
      why: "opening lifetime standing",
    },
    {
      label: "--bay --issue without --keep closes",
      leaf: "21122-issue-job",
      open: ["--bay", "21122-issue-job", "--issue", "21122-issue-job"],
      unlinkRecord: false,
      closes: true,
      observeStanding: process.platform === "linux",
      why: undefined,
    },
    {
      label: "unrecorded skips MERGED filing while the general ancestry sweep can close",
      leaf: "21122-unrecorded",
      open: ["--bay", "21122-unrecorded"],
      unlinkRecord: true,
      closes: false,
      generalSweepCloses: true,
      why: undefined,
    },
  ])(
    "opening lifetime $label",
    async ({ leaf, open, unlinkRecord, closes, why, generalSweepCloses, observeStanding }) => {
      const w = await world()
      await w.git(["config", "yrd.workdir", w.workdir])
      await redeclare(w, "setup: ':'\n")
      await w.git(["fetch", "--quiet", "origin", "main"])
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const branch = `task/${leaf}`
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, `${leaf}.txt`), "merged work\n")
      await w.git(["add", `${leaf}.txt`])
      await w.git(["commit", "--quiet", "-m", "bound change whose env must close on merge"])
      await w.git(["checkout", "--quiet", "main"])
      const opened = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", ...open, "--json", "--expires", "1d"], opened.io),
        opened.stderr(),
      ).toBe(0)
      const openedEnvironment = JSON.parse(opened.stdout()) as { path: string }
      const environment = { path: realpathSync(openedEnvironment.path) }
      await ageOpening(environment.path)
      if (unlinkRecord) {
        const gitDir = (await gitIn(environment.path)(["rev-parse", "--absolute-git-dir"])).trim()
        unlinkSync(join(gitDir, "yrd-open.json"))
        expect(existsSync(join(gitDir, "yrd-open.json")), "unrecorded opening has no standing lifetime").toBe(false)
      }
      await gitIn(environment.path)(["checkout", "--quiet", branch])
      const environmentHead = (await gitIn(environment.path)(["rev-parse", "HEAD"])).trim()
      const inspections: Awaited<
        ReturnType<ReturnType<typeof gitSuperWorktree.createGitWorktreeStore>["inspectRemoval"]>
      >[] = []
      const native = gitSuperWorktree.createGitWorktreeStore
      const factory = vi.spyOn(gitSuperWorktree, "createGitWorktreeStore").mockImplementation((options) => {
        const store = native(options)
        return {
          ...store,
          async inspectRemoval(
            ...args: Parameters<ReturnType<typeof gitSuperWorktree.createGitWorktreeStore>["inspectRemoval"]>
          ) {
            const inspection = await store.inspectRemoval(...args)
            if (args[0] === environment.path) inspections.push(inspection)
            return inspection
          },
        }
      })
      // Opening with --issue can add a binding commit; submit that exact job head.
      await submit(w.git, "origin", {
        branch,
        submitter: "@dev/13",
        target: { branch: "main", remote: "origin" },
      })
      expect(existsSync(environment.path)).toBe(true)
      const census = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const stop = new AbortController()
      const run = capture(w.work)
      if (generalSweepCloses) run.io.liveEnvironmentUse = vi.fn(async () => [])
      const completeCensus = observeStanding
        ? await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
        : undefined
      if (completeCensus !== undefined) {
        vi.mocked(removely.inspectProcessCensus).mockResolvedValue({
          ...completeCensus,
          coverage: { ...completeCensus.coverage, complete: false },
        })
      }
      let observedStanding: ReturnType<typeof readCloseRequest>
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: async (outcome) => {
                await waitForEnvironmentCleanup(workdir, outcome.run)
                if (completeCensus !== undefined && observedStanding === undefined) {
                  const file = closeRequestFile(workdir, environment.path)
                  const standing = readCloseRequest(file)
                  if (standing?.intent !== "close") throw new Error("expected the automatic close intent to stand")
                  expect(standing).toMatchObject({
                    head: environmentHead,
                    options: { noRehome: true },
                    ending: { remote: (await w.git(["remote", "get-url", "origin"])).trim(), queue: "main", branch },
                  })
                  expect(existsSync(environment.path)).toBe(true)
                  const bytes = readFileSync(file, "utf8")
                  const mtime = statSync(file).mtimeMs
                  const observe = capture(w.work)
                  expect(
                    await runYrdProcess(["bun", "yrd", "env", "close", environment.path, "--json"], observe.io),
                    observe.stderr(),
                  ).toBe(0)
                  expect(JSON.parse(observe.stdout())).toMatchObject({
                    queued: true,
                    closed: false,
                    path: environment.path,
                    alreadyQueued: true,
                    standing: {
                      requester: standing.requester,
                      at: standing.at,
                      options: standing.options,
                      ending: standing.ending,
                    },
                  })
                  expect(readCloseRequest(file)).toEqual(standing)
                  expect(readFileSync(file, "utf8")).toBe(bytes)
                  expect(statSync(file).mtimeMs).toBe(mtime)
                  observedStanding = standing
                  vi.mocked(removely.inspectProcessCensus).mockResolvedValue(completeCensus)
                  return
                }
                stop.abort()
              },
            },
            { json: true, workdir },
          ),
          run.stderr(),
        ).toBe(0)
        expect(existsSync(environment.path), run.stderr()).toBe(!(closes || generalSweepCloses))
        expect(listCloseRequests(workdir), run.stderr()).toEqual([])
        const filed = allCleanupRows(workdir).filter((row) => row.result === "filed" && row.path === environment.path)
        expect(filed, JSON.stringify(allCleanupRows(workdir))).toHaveLength(closes ? 1 : 0)
        if (!closes && why !== undefined) {
          expect(run.stderr()).toContain(why)
        }
        if (generalSweepCloses) {
          // No line may give the unrecorded opening as a reason. Since 34787 the close's removal proof echoes its
          // attribution, {"opening":"opening lifetime unrecorded"}: the record, not a reason. So every occurrence
          // must be in that record position, quoted reasons included (@dev/2, 34922).
          const stderr = run.stderr()
          const occurrences = [...stderr.matchAll(/opening lifetime unrecorded/g)].length
          const records = [...stderr.matchAll(/"opening":"opening lifetime unrecorded"/g)].length
          expect(occurrences, stderr).toBe(records)
        }
        const closed = allCleanupRows(workdir).find((row) => row.result === "closed" && row.path === environment.path)
        if (closes) {
          expect(closed, JSON.stringify(allCleanupRows(workdir))).toBeDefined()
          expect(closed?.path).toBe(environment.path)
          expect(closed?.request).toBeTypeOf("object")
          if (observeStanding) {
            if (observedStanding?.intent !== "close") {
              throw new Error("public close never observed the automatic intent")
            }
            expect(closed?.request).toMatchObject({
              requester: observedStanding.requester,
              at: observedStanding.at,
              head: environmentHead,
              options: { noRehome: true },
              ending: observedStanding.ending,
            })
          }
        } else if (generalSweepCloses) {
          expect(closed, JSON.stringify(allCleanupRows(workdir))).toBeDefined()
          expect(closed?.request, "independent sweep files no MERGED request").toBeUndefined()
          expect(closed?.why).toBe("native retained removal proof accepted")
          expect(run.stderr()).toContain("native retained removal proof accepted")
          expect(run.io.liveEnvironmentUse, "no declared live use").toHaveBeenCalled()
          expect(inspections.length, "actual native clean-root/component inspections").toBeGreaterThan(0)
          for (const inspection of inspections) {
            expect(inspection.records, "clean root/components").toEqual([])
            expect(inspection.notCompared, "complete native comparison").toEqual([])
            expect(inspection.borrowers, "no native borrower").toEqual([])
          }
          const manifests = [...run.stderr().matchAll(/retained environment removal proof (.+)/g)].map((match) =>
            JSON.parse(readFileSync(match[1]!, "utf8")),
          )
          expect(manifests).toContainEqual(
            expect.objectContaining({ path: environment.path, head: environmentHead, notCompared: [] }),
          )
          await w.git(["fetch", "--quiet", "origin", "main"])
          expect(
            await w.git(["merge-base", "--is-ancestor", environmentHead, "origin/main"]),
            "retained exact head is an ancestor of main",
          ).toBe("")
        } else {
          expect(closed, JSON.stringify(allCleanupRows(workdir))).toBeUndefined()
        }
      } finally {
        stop.abort()
        factory.mockRestore()
        census.mockRestore()
      }
    },
    120_000,
  )

  /**
   * @failure Issue metadata prevents cleanup of an exact ancestor environment.
   * @level l2
   * @consumer the operator expecting an ancestor environment to close
   * @testonly none
   */
  it("closes an ancestor environment without consulting issue status", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "21123-dropped", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const environment = JSON.parse(opened.stdout()) as { path: string }
    await ageOpening(environment.path)
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              await waitForEnvironmentCleanup(workdir, outcome.run)
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(existsSync(environment.path), run.stderr()).toBe(false)
      expect(listCloseRequests(workdir), run.stderr()).toEqual([])
      const closed = allCleanupRows(workdir).find((row) => row.path === environment.path && row.result === "closed")
      expect(closed, JSON.stringify(allCleanupRows(workdir))).toBeDefined()
      expect(closed?.request, "sweep close files no request").toBeUndefined()
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure Cleanup stops at its own preflight: when a live borrower appears
   *          only after that preflight snapshot, the native close returns a
   *          `kept: borrowed` result and cleanup reads it as a removal — or
   *          rejects it as unproven — instead of keeping the lender.
   * @level l2
   * @consumer the operator whose lender environment is closed out from under a
   *           sibling that still borrows its dependency object store
   * @testonly none
   */
  it("keeps the lender when only the close recheck finds its borrower", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await addMaterializedDependency(w)
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const openedLender = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "27601-lender", "--json", "--expires", "1d"],
        openedLender.io,
      ),
      openedLender.stderr(),
    ).toBe(0)
    const lender = (JSON.parse(openedLender.stdout()) as { path: string }).path
    await ageOpening(lender)
    const openedBorrower = capture(w.work)
    expect(
      await runYrdProcess(
        [
          "bun",
          "yrd",
          "env",
          "open",
          selected,
          "--bay",
          "borrower-held",
          "--hold",
          "parked sibling",
          "--json",
          "--expires",
          "1d",
        ],
        openedBorrower.io,
      ),
      openedBorrower.stderr(),
    ).toBe(0)
    const borrower = (JSON.parse(openedBorrower.stdout()) as { path: string }).path
    // A live loan: the borrower's dependency object store declares the lender's
    // objects as an alternate. The caller's preflight below is masked to stand
    // for the borrower arriving after its snapshot; the native close rechecks
    // under its own mutation lock and must find it.
    const lenderObjects = join(
      (await gitIn(join(lender, "vendor/dependency"))(["rev-parse", "--absolute-git-dir"])).trim(),
      "objects",
    )
    const borrowerGitDir = (
      await gitIn(join(borrower, "vendor/dependency"))(["rev-parse", "--absolute-git-dir"])
    ).trim()
    const altFile = join(borrowerGitDir, "objects", "info", "alternates")
    const existing = existsSync(altFile) ? readFileSync(altFile, "utf8") : ""
    writeFileSync(altFile, `${lenderObjects}\n${existing}`)
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const native = gitSuperWorktree.createGitWorktreeStore
    const factory = vi.spyOn(gitSuperWorktree, "createGitWorktreeStore").mockImplementation((options) => {
      const store = native(options)
      return {
        ...store,
        async inspectRemoval(path: string, inspectOptions?: Readonly<{ excludedSubmodules?: readonly string[] }>) {
          const inspection = await store.inspectRemoval(path, inspectOptions)
          return path === lender ? { ...inspection, borrowers: [] } : inspection
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              await waitForEnvironmentCleanup(workdir, outcome.run)
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const stderr = run.stderr()
      const registration = await w.git(["worktree", "list", "--porcelain", "-z"])
      expect(existsSync(lender), stderr).toBe(true)
      expect(registration, stderr).toContain(lender)
      expect(existsSync(borrower), stderr).toBe(true)
      expect(registration, stderr).toContain(borrower)
      // The keep is the close's own rechecked result, never the masked preflight.
      expect(stderr).toContain(`"kept":"${lender}"`)
      expect(stderr).toContain('"reason":"borrowed"')
      expect(stderr).toContain(`"borrowers":["${borrower}"]`)
      expect(readFileSync(altFile, "utf8")).toContain(lenderObjects)
    } finally {
      stop.abort()
      factory.mockRestore()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure A component commit's `Refs` trailer is read as the environment's
   *          own binding: an environment that root history binds to nothing is
   *          kept — or has its issue status consulted — on component-only
   *          evidence the ruling says must be counted, not widened.
   *          A stale component tracking ref must not hide its published HEAD.
   *          A fresh local proof must not depend on remote availability.
   *          A failed remote proof must retry when the remote recovers, even
   *          when the root target and tracked cleanup inputs are unchanged.
   *          A reachable remote that excludes the component HEAD must keep it.
   *          A published component HEAD must not hide an unpublished non-HEAD
   *          commit that exists only in the environment's private object store,
   *          whether a ref, only a reflog, or neither reaches it.
   * @level l2
   * @consumer the operator whose environment is held open by an issue named
   *           only inside a submodule, whose closure root history never records
   * @testonly none
   */
  it.each(["fresh", "stale", "local-only ref", "reflog-only", "dangling commit"] as const)(
    "requires component publication custody independently of component-only issue references (%s)",
    async (tracking) => {
      const w = await world()
      await w.git(["config", "yrd.workdir", w.workdir])
      await addMaterializedDependency(w)
      // The component's own commit names issue 27601; no root commit ever does, so
      // root-only binding must leave the environment unbound.
      const dependencyGit = gitIn(join(w.work, "vendor/dependency"))
      const staleDependencyHead = (await dependencyGit(["rev-parse", "HEAD"])).trim()
      await dependencyGit(["commit", "--quiet", "--allow-empty", "-m", "component-only binding", "-m", "Refs: 27601"])
      await dependencyGit(["push", "--quiet", "origin", "main"])
      await w.git(["add", "vendor/dependency"])
      await w.git(["commit", "--quiet", "-m", "record the moved component"])
      await w.git(["push", "--quiet", "origin", "main"])
      // The fixture's whole point: the component names 27601 and no root commit does.
      expect((await dependencyGit(["log", "-1", "--format=%B"])).trim()).toContain("Refs: 27601")
      expect(await w.git(["log", "--format=%B"])).not.toContain("27601")
      // Component issue references do not participate in native cleanup.
      await redeclare(w, "setup: ':'\n")
      await w.git(["fetch", "--quiet", "origin", "main"])
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", "component-only", "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const environment = (JSON.parse(opened.stdout()) as { path: string }).path
      // The remote already has this exact component, but this environment's
      // tracking ref still predates it, as in a long-lived inactive environment.
      const environmentDependencyGit = gitIn(join(environment, "vendor/dependency"))
      const publishedDependencyHead = (await environmentDependencyGit(["rev-parse", "HEAD"])).trim()
      if (tracking === "stale") {
        await environmentDependencyGit(["update-ref", "refs/remotes/origin/main", staleDependencyHead])
      }
      expect((await environmentDependencyGit(["rev-parse", "origin/main"])).trim()).toBe(
        tracking === "stale" ? staleDependencyHead : publishedDependencyHead,
      )
      expect(staleDependencyHead).not.toBe(publishedDependencyHead)
      expect((await environmentDependencyGit(["ls-remote", "origin", "refs/heads/main"])).trim().split(/\s+/)[0]).toBe(
        publishedDependencyHead,
      )
      const componentOrigin = (await environmentDependencyGit(["remote", "get-url", "origin"])).trim()
      const originGit = gitIn(componentOrigin)
      const privateComponentStore = (await environmentDependencyGit(["rev-parse", "--absolute-git-dir"])).trim()
      let unpublishedComponent: string | undefined
      let custodyBefore: Record<string, unknown> | undefined
      if (tracking !== "fresh" && tracking !== "stale") {
        // This non-HEAD commit belongs only to the temporary
        // environment store; the checked-out, published HEAD stays clean.
        unpublishedComponent = (
          await environmentDependencyGit(
            ["commit-tree", `${publishedDependencyHead}^{tree}`, "-p", publishedDependencyHead],
            `unpublished component work in ${environment}\n`,
          )
        ).trim()
        if (tracking !== "dangling commit") {
          await environmentDependencyGit([
            "update-ref",
            "--create-reflog",
            "refs/heads/local-only",
            unpublishedComponent,
          ])
          if (tracking === "reflog-only") {
            await environmentDependencyGit([
              "update-ref",
              "refs/heads/local-only",
              publishedDependencyHead,
              unpublishedComponent,
            ])
          }
        }
        const reachableFromRefs = (await environmentDependencyGit(["rev-list", "--all"])).trim().split("\n")
        const reachableWithReflogs = (await environmentDependencyGit(["rev-list", "--reflog", "--all"]))
          .trim()
          .split("\n")
        expect(reachableFromRefs.includes(unpublishedComponent)).toBe(tracking === "local-only ref")
        expect(reachableWithReflogs.includes(unpublishedComponent)).toBe(tracking !== "dangling commit")
        expect((await environmentDependencyGit(["rev-parse", "HEAD"])).trim()).toBe(publishedDependencyHead)
        expect(await gitIn(environment)(["status", "--porcelain", "--untracked-files=all"])).toBe("")
        expect(await environmentDependencyGit(["status", "--porcelain", "--untracked-files=all"])).toBe("")
        expect(await environmentDependencyGit(["cat-file", "-t", unpublishedComponent])).toBe("commit\n")
        const missing: { exitCode: number; detail: string }[] = []
        for (const store of [dependencyGit, originGit]) {
          expect(await store(["cat-file", "-t", publishedDependencyHead])).toBe("commit\n")
          const absent = await store(["cat-file", "-e", `${unpublishedComponent}^{commit}`]).catch((cause) => cause)
          if (
            typeof absent !== "object" ||
            absent === null ||
            !("exitCode" in absent) ||
            typeof absent.exitCode !== "number" ||
            !("detail" in absent) ||
            typeof absent.detail !== "string"
          ) {
            throw new Error("malformed missing-object fixture result", { cause: absent })
          }
          expect(absent).toMatchObject({
            exitCode: 128,
            detail: expect.stringContaining(`Not a valid object name ${unpublishedComponent}^{commit}`),
          })
          missing.push({ exitCode: absent.exitCode, detail: absent.detail })
        }
        custodyBefore = {
          variant: tracking,
          head: publishedDependencyHead,
          unpublishedComponent,
          reachableFromRefs,
          reachableWithReflogs,
          privateComponentStore,
          sharedStore: (await dependencyGit(["rev-parse", "--absolute-git-dir"])).trim(),
          origin: componentOrigin,
          sharedAndOriginMissing: missing,
          rootStatus: "",
          componentStatus: "",
        }
      }
      const unavailableOrigin = join(environment, "unavailable-component-origin.git")
      if (unpublishedComponent === undefined) {
        await environmentDependencyGit(["remote", "set-url", "origin", unavailableOrigin])
      }
      await ageOpening(environment)
      const census = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const stop = new AbortController()
      const run = capture(w.work)
      let rounds = 0
      let firstTarget: string | undefined
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: async (outcome) => {
                await waitForEnvironmentCleanup(workdir, outcome.run)
                rounds++
                if (tracking !== "stale") {
                  stop.abort()
                  return
                }
                if (rounds === 1) {
                  firstTarget = outcome.target
                  expect(existsSync(environment), run.stderr()).toBe(true)
                  expect(run.stderr()).toContain(unavailableOrigin)
                  expect(run.stderr()).toContain("origin refs/heads/main publication unproven")
                  // Rewind only this fixture's temporary bare remote, so its
                  // reachable main cannot prove custody of the component HEAD.
                  await gitIn(componentOrigin)([
                    "update-ref",
                    "refs/heads/main",
                    staleDependencyHead,
                    publishedDependencyHead,
                  ])
                  await environmentDependencyGit(["remote", "set-url", "origin", componentOrigin])
                } else {
                  expect(outcome.target, "remote recovery needs no root target change").toBe(firstTarget)
                  if (rounds === 2) {
                    expect(existsSync(environment), run.stderr()).toBe(true)
                    const refused = allCleanupRows(workdir)
                      .filter((row) => row.path === environment && row.result === "kept")
                      .at(-1)
                    expect(refused?.why).toContain("origin refs/heads/main publication unproven")
                    expect(refused?.why).toContain(publishedDependencyHead)
                    await gitIn(componentOrigin)([
                      "update-ref",
                      "refs/heads/main",
                      publishedDependencyHead,
                      staleDependencyHead,
                    ])
                  } else stop.abort()
                }
              },
            },
            { json: true, workdir },
          ),
          run.stderr(),
        ).toBe(0)
        expect(rounds).toBe(tracking === "stale" ? 3 : 1)
        const stderr = run.stderr()
        if (unpublishedComponent !== undefined) {
          const sharedReachable = (await dependencyGit(["rev-list", "--all"])).trim().split("\n")
          const originReachable = (await originGit(["rev-list", "--all"])).trim().split("\n")
          const retained = await Promise.all(
            [...stderr.matchAll(/retained environment removal proof (.+)/g)].map(async (match) => {
              const proof = JSON.parse(readFileSync(match[1]!, "utf8"))
              if (
                typeof proof !== "object" ||
                proof === null ||
                !("retained" in proof) ||
                (proof.retained !== null && typeof proof.retained !== "string") ||
                !("modules" in proof) ||
                typeof proof.modules !== "string"
              ) {
                throw new Error("malformed retained removal proof in fixture evidence")
              }
              if (proof.retained === null) return { manifest: match[1], proof }
              const retainedArgs = [
                "--git-dir",
                join(proof.retained, relative(proof.modules, privateComponentStore)),
                "--work-tree",
                w.work,
              ]
              const retainedCommitType = await dependencyGit([...retainedArgs, "cat-file", "-t", unpublishedComponent])
              const retainedRefs = await dependencyGit([...retainedArgs, "rev-list", "--all"])
              const retainedWithReflogs = await dependencyGit([...retainedArgs, "rev-list", "--reflog", "--all"])
              return {
                manifest: match[1],
                proof,
                retainedCommitType: retainedCommitType.trim(),
                retainedRefs: retainedRefs.trim().split("\n"),
                retainedWithReflogs: retainedWithReflogs.trim().split("\n"),
              }
            }),
          )
          const environmentRetained = existsSync(environment)
          const keptForCommit = allCleanupRows(workdir).findLast(
            (row) =>
              row.path === environment &&
              row.result === "kept" &&
              typeof row.why === "string" &&
              row.why.includes(unpublishedComponent),
          )
          // 37455-A (@cto 29f8631c): when every component head the environment holds is an ancestor of the published
          // branch, custody is proven by head ancestry and the receipt names the leftover object it drops instead of
          // keeping the environment for a reflog-only or dangling commit.
          const reachabilityNamesCommit = retained.some((entry) =>
            JSON.stringify(entry.proof).includes(unpublishedComponent),
          )
          expect(
            (environmentRetained && keptForCommit !== undefined) ||
              sharedReachable.includes(unpublishedComponent) ||
              originReachable.includes(unpublishedComponent) ||
              reachabilityNamesCommit,
            JSON.stringify({
              before: custodyBefore,
              after: { environmentRetained, keptForCommit, sharedReachable, originReachable, retained },
            }),
          ).toBe(true)
          return
        }
        expect(existsSync(environment), stderr).toBe(false)
        expect(await w.git(["worktree", "list", "--porcelain", "-z"]), stderr).not.toContain(environment)
        expect(stderr).not.toContain("27601")
      } finally {
        stop.abort()
        census.mockRestore()
      }
    },
    120_000,
  )

  /**
   * @failure Issue-association creation evidence blocks cleanup even though
   *          native ancestry proves the environment HEAD is already on target.
   * @level l2
   * @consumer the operator whose exact ancestor environment can retire
   *           independently of historical issue-association evidence
   * @testonly none
   */
  it("closes an ancestor environment without issue-association creation evidence", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "truncated-retained", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const environment = JSON.parse(opened.stdout()) as { path: string }
    await ageOpening(environment.path)
    // Expiry/truncation: the reflog still has entries, but no all-zero creation
    // line, so Git can no longer prove which commits this environment created.
    const environmentGit = gitIn(environment.path)
    const reflog = resolve(environment.path, (await environmentGit(["rev-parse", "--git-path", "logs/HEAD"])).trim())
    const head = (await environmentGit(["rev-parse", "HEAD"])).trim()
    writeFileSync(reflog, `${"a".repeat(40)} ${head} yrd <env@yrd.test> 1 +0000\tcommit: own binding\n`)
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              await waitForEnvironmentCleanup(workdir, outcome.run)
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(existsSync(environment.path), run.stderr()).toBe(false)
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).not.toContain(environment.path)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  })

  /**
   * @failure A historical branch name reintroduces issue-state eligibility
   *          for a detached environment whose exact HEAD is already on target.
   * @level l2
   * @consumer the operator whose clean branch-then-detached environment
   *           can retire by native ancestry
   * @testonly none
   */
  it("closes a branch-then-detached environment whose HEAD is on target", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "branchthen-retained", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const environment = JSON.parse(opened.stdout()) as { path: string }
    await ageOpening(environment.path)
    // The environment's own name carries no issue; only the branch it held does.
    // It moved to an issue-bound branch and was then detached, so the reflog is
    // the sole surviving record that it ever held task/27601-branchthen.
    const environmentGit = gitIn(environment.path)
    await environmentGit(["checkout", "--quiet", "-b", "task/27601-branchthen"])
    await environmentGit(["checkout", "--quiet", "--detach"])
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              await waitForEnvironmentCleanup(workdir, outcome.run)
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(existsSync(environment.path), run.stderr()).toBe(false)
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).not.toContain(environment.path)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  })

  /** @failure A candidate could run a round before acquiring its claim, or ignore shutdown while waiting. @level l2 */
  it("waits for an unproven local claim without a round and aborts without replacing it", async () => {
    const w = await world()
    const now = new Date().toISOString()
    const tree = (await w.git(["mktree"], "")).trim()
    const prior = (
      await w.git([
        "commit-tree",
        tree,
        "-m",
        formatRunnerClaim({
          host: hostname(),
          pid: process.pid,
          started: now,
          at: now,
          beatMs: 60_000,
          state: "idle",
          since: now,
        }),
      ])
    ).trim()
    await w.git(["push", "--quiet", "origin", `${prior}:${runnerRef("main")}`])
    const stop = new AbortController()
    const run = capture(w.work)
    const service = queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal },
      { workdir: w.workdir },
    )
    try {
      await vi.waitFor(
        async () => {
          expect((await readQueueHealth(w.workdir, SERVICE)).facts?.publication).toContain("waiting for")
        },
        { timeout: 5_000, interval: 50 },
      )
      expect(await readRemoteCommit(w.git, "origin", runnerRef("main"))).toBe(prior)
      const logDir = join(w.workdir, "logs")
      expect(existsSync(logDir) ? readdirSync(logDir) : []).toEqual([])
      stop.abort()
      expect(await service).toBe(0)
      expect(await readRemoteCommit(w.git, "origin", runnerRef("main"))).toBe(prior)
    } finally {
      stop.abort()
      await service
    }
  })

  /**
   * @failure A second live runner could start rounds despite a fresh claim, or exit without a terminal diagnostic.
   * @level l2 (real queue service, leased remote claim and health document)
   * @consumer Hab, which must keep the conflicting runner down and expose the named owner
   */
  it("exits without a round and names a fresh second runner in health", async () => {
    const w = await world()
    const now = new Date().toISOString()
    const tree = (await w.git(["mktree"], "")).trim()
    const rival = (
      await w.git([
        "commit-tree",
        tree,
        "-m",
        formatRunnerClaim({
          host: "other-host",
          pid: 7,
          started: now,
          at: now,
          beatMs: 60_000,
          state: "checking",
          since: now,
          deadline: new Date(Date.parse(now) + 30 * 60_000).toISOString(),
        }),
      ])
    ).trim()
    await w.git(["push", "--quiet", "origin", `${rival}:${runnerRef("main")}`])
    const run = capture(w.work)
    expect(await queueCommand(w.work, run.io, { command: "up", intervalSeconds: 0 }, { workdir: w.workdir })).toBe(2)
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({
      state: "unhealthy",
      error: { code: "runner-conflict" },
      facts: { "runner-conflict": `other-host/7 ${now}` },
    })
    expect(run.stderr()).toContain(
      "Stop the other live runner named at refs/yrd/main/runner before restarting this service.",
    )
    expect(run.stderr()).toContain(
      `yrd: runner-conflict: refs/yrd/main/runner: a fresh second runner other-host/7 started ${now} owns this queue`,
    )
    const logDir = join(w.workdir, "logs")
    expect(existsSync(logDir) ? readdirSync(logDir) : []).toEqual([])
  })

  /** @failure Stopping inside a planned round left Deadline and Due on a stopped claim, so publication refused it. @level l2 */
  it("relinquishes an active round with a valid stopped claim", async () => {
    const w = await world()
    await redeclare(w, "checks:\n  - hold:\n      on: [submit]\n      run: exec sleep 3\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    await w.git(["checkout", "--quiet", "-b", "task/stop-planned", "main"])
    writeFileSync(join(w.work, "stop-planned.txt"), "change\n")
    await w.git(["add", "stop-planned.txt"])
    await w.git(["commit", "--quiet", "-m", "candidate in a stopped round"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/stop-planned",
      submitter: "@dev/5",
      target: { branch: "main", remote: "origin" },
    })
    const stop = new AbortController()
    const run = capture(w.work)
    const service = queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(
        async () => {
          expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.kind).toBe("check")
        },
        { timeout: 15_000, interval: 100 },
      )
      stop.abort()
      expect(await service, run.stderr()).toBe(0)
      const tip = await readRemoteCommit(w.git, "origin", runnerRef("main"))
      if (tip === undefined) throw new Error("stopped runner claim is absent")
      const claim = parseRunnerClaim(await w.git(["show", "-s", "--format=%B", tip]))
      expect(claim.state).toBe("stopped")
      expect([claim.deadline, claim.due, claim.round, claim.candidates]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ])
    } finally {
      stop.abort()
      await service
    }
  }, 20_000)

  /**
   * @failure A long check kept its journal quiet, and the remote runner ref could age into silence while the service was healthy.
   * @level l2 (real queued check, remote ref and service loop)
   * @consumer an off-machine operator reading the published runner during a check
   */
  it("beats the remote claim during a long check without blocking the event loop for one Beat", async () => {
    const w = await world()
    await redeclare(
      w,
      "train: 1\nchecks:\n  - hold:\n      on: [submit]\n      run: sleep 5\n      timeoutMs: 1800000\n",
    )
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    for (const name of ["beat", "later-beat"]) {
      const branch = `task/${name}`
      const file = `${name}.txt`
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, file), `${name}\n`)
      await w.git(["add", file])
      await w.git(["commit", "--quiet", "-m", `queue fixture ${name}`])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", { branch, submitter: "@dev/5", target: { branch: "main", remote: "origin" } })
    }

    const stop = new AbortController()
    const run = capture(w.work)
    const stalls = monitorEventLoopDelay({ resolution: 20 })
    stalls.enable()
    // The Beat cadence has a thirty second floor (`runnerBeatMs = Math.max(30_000, heartbeat.intervalMs)`), so a
    // real check must outlive it for the remote ref to move while the check is active. Only Date is faked: the
    // service's own timer still ticks every 100 ms, the check still runs for real, and the stall instrument, which
    // reads hrtime, stays real.
    vi.useFakeTimers({ toFake: ["Date"] })
    const startedAt = Date.now()
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        heartbeatIntervalMs: 100,
        afterRound: () => stop.abort(),
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(
        async () => {
          const round = (await readRunnerFacts(w.workdir)).latest
          expect(round?.activeStep?.kind).toBe("check")
          expect(round?.line?.waiting).toBe(2)
        },
        { timeout: 15_000, interval: 100 },
      )
      const before = await readRemoteCommit(w.git, "origin", runnerRef("main"))
      expect(before).toBeDefined()
      // Past the beat floor the next 100 ms tick publishes a fresh claim: SET, not slept.
      vi.setSystemTime(startedAt + 31_000)
      await vi.waitFor(
        async () => {
          const tip = await readRemoteCommit(w.git, "origin", runnerRef("main"))
          if (tip === undefined) throw new Error("runner ref absent while check runs")
          const claim = parseRunnerClaim(await w.git(["show", "-s", "--format=%B", tip]))
          expect(claim).toMatchObject({
            state: "checking",
            deadline: expect.any(String),
            round: expect.any(String),
            due: expect.any(String),
            candidates: 1,
          })
          if (claim.deadline === undefined) throw new Error("checking claim has no declared Deadline")
          if (claim.round === undefined || claim.due === undefined) {
            throw new Error("checking claim has no round Due plan")
          }
          expect(Date.parse(claim.deadline) - Date.parse(claim.since)).toBe(30 * 60_000)
          expect(Date.parse(claim.due) - Date.parse(claim.round)).toBe(
            roundBoundMs([{ name: "hold", run: "sleep 5", on: ["submit"], timeoutMs: 30 * 60_000 }], undefined, 1),
          )
          expect((await readQueueHealth(w.workdir, SERVICE)).facts?.runnerClaim).toMatchObject({
            state: "checking",
            deadline: claim.deadline,
            round: claim.round,
            due: claim.due,
            candidates: 1,
          })
        },
        { timeout: 10_000, interval: 100 },
      )
      await vi.waitFor(
        async () => {
          expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.kind).toBe("check")
          expect(await readRemoteCommit(w.git, "origin", runnerRef("main"))).not.toBe(before)
        },
        { timeout: 36_000, interval: 500 },
      )
      expect(await service, run.stderr()).toBe(0)
      expect(stalls.max / 1_000_000, "maximum event-loop stall in milliseconds").toBeLessThan(30_000)
    } finally {
      stop.abort()
      await service
      stalls.disable()
      vi.useRealTimers()
    }
  }, 60_000)

  it("plans the round for the whole declared train width", async () => {
    const w = await world()
    const hold = join(w.workdir, "hold.sh")
    const release = join(w.workdir, "release")
    writeFileSync(hold, waitingFor(`test ! -f ${release}`, "the checks were never released").join("\n"))
    await redeclare(
      w,
      `train: 8\nchecks:\n  - hold:\n      on: [submit]\n      run: sh ${hold}\n      timeoutMs: 1800000\n`,
    )
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const names = ["five-a", "five-b", "five-c", "five-d", "five-e"]
    for (const name of names) {
      const branch = `task/${name}`
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, `${name}.txt`), `${name}\n`)
      await w.git(["add", `${name}.txt`])
      await w.git(["commit", "--quiet", "-m", `queue fixture ${name}`])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", { branch, submitter: "@dev/5", target: { branch: "main", remote: "origin" } })
    }

    const stop = new AbortController()
    const run = capture(w.work)
    const service = queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
      { json: true, workdir: w.workdir },
    )
    try {
      const normalDue = roundBoundMs(
        [{ name: "hold", run: `sh ${hold}`, on: ["submit"], timeoutMs: 30 * 60_000 }],
        undefined,
        names.length + 1,
      )
      await vi.waitFor(
        async () => {
          const round = (await readRunnerFacts(w.workdir)).latest
          expect(round?.activeStep?.kind).toBe("check")
          expect(round?.line?.waiting).toBe(names.length)
          const claim = (await readQueueHealth(w.workdir, SERVICE)).facts?.runnerClaim as
            | { state?: string; round?: string; due?: string; candidates?: number }
            | undefined
          expect(claim).toMatchObject({ state: "checking", candidates: names.length })
          if (claim?.round === undefined || claim.due === undefined) {
            throw new Error("checking claim has no round Due plan")
          }
          expect(Date.parse(claim.due) - Date.parse(claim.round)).toBe(normalDue)
        },
        { timeout: 40_000, interval: 200 },
      )
      writeFileSync(release, "go")
      expect(await service, run.stderr()).toBe(0)
    } finally {
      writeFileSync(release, "go")
      stop.abort()
      await service
    }
  }, 60_000)

  /**
   * @failure A pre-cutover writer recreates the legacy override ref; the new runner exits instead of holding the line visibly.
   * @level l2 (real Git remote and service loop)
   * @consumer Hab's Yrd service and the operator clearing the legacy ref
   * @testonly none
   */
  it("holds a legacy override ref with unhealthy health, then resumes after removal (26235)", async () => {
    const w = await world()
    const target = (await w.git(["rev-parse", "HEAD"])).trim()
    const legacyRef = "refs/yrd/main/override"
    await w.git(["push", "--quiet", "origin", `${target}:${legacyRef}`])

    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    let settled = false
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        heartbeatIntervalMs: 100,
        heartbeatGraceMs: 500,
        afterRound: () => {
          rounds += 1
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    ).finally(() => {
      settled = true
    })
    try {
      await vi.waitFor(
        async () => {
          const health = await readQueueHealth(w.workdir, SERVICE)
          expect(health).toMatchObject({
            state: "unhealthy",
            verdict: { kind: "running" },
            error: { code: "legacy-override-present", cause: expect.stringContaining(legacyRef) },
          })
          expect(health.error?.cause).toContain(target)
          expect(health.error?.resolution.join(" ")).not.toContain("@chief")
        },
        { timeout: 5_000 },
      )
      expect(settled, run.stderr()).toBe(false)
      expect(run.stderr()).not.toContain("@chief")
      expect(rounds).toBe(0)
      await w.git(["push", "--quiet", "origin", `:${legacyRef}`])
      expect(await service, run.stderr()).toBe(0)
      expect(rounds).toBe(1)
      expect((await readQueueHealth(w.workdir, SERVICE)).error?.code).not.toBe("legacy-override-present")
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 20_000)

  /** @failure A pause published while an event round judges a change is reported as stuck; Hab does not relaunch exit 2.
   * @level l2 @consumer Hab's yrd service and its health reader
   */
  it("holds an event queue paused while judging without ending the service (25920)", async () => {
    const w = await world(false)
    const pauseCheck = join(w.workdir, "pause-during-check.ts")
    writeFileSync(
      pauseCheck,
      `import { createEventStore, gitIn, readEventQueue, resolveGitSelection, writeQueueEvent } from ${JSON.stringify(queueCoreEntry)}\n` +
        `const git = gitIn(${JSON.stringify(w.work)}, undefined, await resolveGitSelection(${JSON.stringify(w.work)}))\n` +
        `const store = createEventStore(${JSON.stringify(w.work)}, "origin", git.selection)\n` +
        `if ((await readEventQueue(store, "main")).ops?.pause === undefined) {\n` +
        `  await writeQueueEvent(store, "main", { type: "paused", at: new Date(), by: "@chief", reason: "maintenance" })\n` +
        `}\n`,
    )
    await redeclare(w, `checks:\n  - gate:\n      on: [submit]\n      run: bun ${pauseCheck}\n`)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      commit,
      config,
      new Date(),
    )
    await w.git(["checkout", "--quiet", "-b", "task/pause-during-check", "main"])
    writeFileSync(join(w.work, "change.txt"), "change\n")
    await w.git(["add", "change.txt"])
    await w.git(["commit", "--quiet", "-m", "change"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/pause-during-check",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })

    const stop = new AbortController()
    const run = capture(w.work)
    let roundCount = 0
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async () => {
          roundCount += 1
          if (roundCount === 2) stop.abort()
        },
      },
      { workdir: w.workdir, json: true },
    )
    expect(exit, JSON.stringify({ stderr: run.stderr(), stdout: run.stdout(), roundCount })).toBe(0)
    expect(roundCount).toBe(2)
    const pause = (await readEventQueue(createEventStore(w.work, "origin", gitIn(w.work).selection), "main")).ops?.pause
    if (pause === undefined) throw new Error("the fixture's pause was not published")
    expect(pause).toMatchObject({ by: "@chief", kind: "paused" })
    expect(records(run)).toHaveLength(2)
    expect(readRunLog(join(w.workdir, "logs"), String(records(run)[0]?.run))).toContainEqual(
      expect.objectContaining({ kind: "pause", by: "@chief", reason: "maintenance", sha: pause.sha }),
    )
    for (const round of records(run)) {
      expect(round).toMatchObject({
        exitCode: 0,
        merged: [],
        stuck: [],
        stopped: { ring: "pause", what: { by: "@chief" } },
      })
    }
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({ facts: { stopped: { by: "@chief" } } })
  })

  // Both submit modes preserve fetch behavior while leaving an unbound branch unbound.
  it.each([true, false])("does not infer an issue from a branch name during submit (dryRun=%s)", async (dryRun) => {
    const w = await world()
    const branch = "task/24472-legacy"
    await w.git(["checkout", "--quiet", "-b", branch])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "legacy work without a binding"])
    const run = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        run.io,
        { branch, command: "submit", dryRun, submitter: "@dev/2" },
        { workdir: w.workdir, json: true },
      ),
    ).toBe(0)
    expect(run.stderr()).toContain("has no issue link")
    expect(records(run)[0]).not.toHaveProperty("issue")
    expect(records(run)[0]).not.toHaveProperty("issueSource")
    if (!dryRun) {
      expect(run.stderr()).toMatch(/seam\.declaration\.fetch=1/u)
      // 28867 B1: admission reads its ops from the declaration's one fetch, so it makes no fetch of its own.
      expect(run.stderr()).not.toMatch(/seam\.inspectSubmit\.fetch=/u)
      expect(run.stderr()).toMatch(/seam\.submitEvent\.(?:fetch|ls-remote)=/u)
      expect(run.stderr()).not.toContain("seam.unattributed.")
      expect(run.stderr()).not.toContain("seam.submit.setup.")
    }
  })

  /** @failure Submitting a change with no issue link admits silently without warning the submitter (27041).
   * @level l2 @consumer Yrd submit and its diagnostics
   */
  it.each([true, false])("warns loudly when submitted with no issue link (dryRun=%s) (27041)", async (dryRun) => {
    const w = await world()
    const branch = "task/unbound-feature"
    await w.git(["checkout", "--quiet", "-b", branch])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "feature without an issue link"])
    const run = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        run.io,
        { branch, command: "submit", dryRun, submitter: "@dev/2" },
        { workdir: w.workdir, json: true },
      ),
    ).toBe(0)
    expect(run.stderr()).toContain(`WARNING: ${branch}`)
    expect(run.stderr()).toContain("no issue link")
  })

  // THE OPERATOR'S CONDITION (2026-09-16): submits are accepted while the line
  // is stopped, echoing who stopped it, why, and what lifts it. This case used
  // to assert the refusal; its subject — what a pause does to a submit, said
  // where the submitter reads it — is unchanged.
  it("pause is visible, submit is accepted with the pause echoed, and resume lets the queue take it", async () => {
    const w = await world()
    await w.git(["checkout", "--quiet", "-b", "task/one", "main"])
    writeFileSync(join(w.work, "one.txt"), "one\n")
    await w.git(["add", "one.txt"])
    await w.git(["commit", "--quiet", "-m", "one"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])

    const opened = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        opened.io,
        { by: "@chief", command: "pause", reason: "49 new failures on main" },
        { json: true, workdir: w.workdir },
      ),
    ).toBe(0)
    expect(records(opened)[0]).toMatchObject({
      by: "@chief",
      cause: "operator",
      kind: "paused",
      reason: "49 new failures on main",
    })

    const duplicatePause = capture(w.work)
    const refusalCwd = dirname(w.work)
    duplicatePause.io.cwd = refusalCwd
    const refusalCommands: { argv: readonly string[]; cwd: string }[] = []
    duplicatePause.io.formatYrdCommand = (argv, cwd) => {
      refusalCommands.push({ argv, cwd })
      return "host-paused-refusal"
    }
    expect(
      await queueCommand(
        w.work,
        duplicatePause.io,
        { by: "operator", command: "pause", reason: "replace the active pause" },
        { workdir: w.workdir },
      ),
    ).toBe(1)
    // Pin the whole refusal: substring checks missed a repeated lift sentence.
    expect(
      duplicatePause.stderr().replace(/since .+?: 49 new failures on main/u, "since <time>: 49 new failures on main"),
    ).toBe(
      "yrd: paused by @chief since <time>: 49 new failures on main; resume queue main with a reason to check and merge work again; resume: host-paused-refusal\n",
    )
    expect(refusalCommands).toContainEqual({
      argv: [
        "queue",
        "resume",
        "--reason",
        "<why>",
        "--queue",
        `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`,
      ],
      cwd: refusalCwd,
    })

    for (const dryRun of [true, false]) {
      const accepted = capture(w.work)
      // A stopped submit must render its current action in the viewer's host
      // context; the old bare-command assertion could not detect its loss.
      const commands: { argv: readonly string[]; cwd: string }[] = []
      accepted.io.formatYrdCommand = (argv, cwd) => {
        commands.push({ argv, cwd })
        return "host-selected-resume"
      }
      expect(
        await queueCommand(
          w.work,
          accepted.io,
          { branch: "task/one", command: "submit", dryRun, submitter: "@dev/2" },
          { workdir: w.workdir },
        ),
        accepted.stderr(),
      ).toBe(0)
      expect(accepted.stderr()).toContain("paused by @chief")
      expect(accepted.stderr()).toContain("49 new failures on main")
      expect(accepted.stderr()).toContain("host-selected-resume")
      expect(commands).toContainEqual({
        argv: [
          "queue",
          "resume",
          "--reason",
          "<why>",
          "--queue",
          `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`,
        ],
        cwd: w.work,
      })
    }
    const ref = changesRef("main", "task/one")
    expect(await w.git(["ls-remote", "--refs", "origin", ref])).toContain(ref)

    const listed = capture(w.work)
    const listCwd = dirname(w.work)
    const displayedCommands: { argv: readonly string[]; cwd: string }[] = []
    const listedIO = {
      ...listed.io,
      cwd: listCwd,
      formatYrdCommand(argv: readonly string[], cwd: string) {
        displayedCommands.push({ argv, cwd })
        return `viewer ${cwd} yrd ${argv.join(" ")}`
      },
    }
    expect(await queueCommand(w.work, listedIO, { command: "list" }, { workdir: w.workdir })).toBe(0)
    // The pause is the loudest state on the page and it LEADS it, once; the
    // runner's row says the WORD paused and what lifts the stop, never the
    // record's own sentence a second time (watch-frame.tsx).
    const page = listed.stdout().split("\n")
    expect(page.filter((line) => line.includes("paused by @chief"))).toHaveLength(1)
    expect(page.findIndex((line) => line.includes("paused by @chief"))).toBeLessThan(
      page.findIndex((line) => line.includes("RUNNER")),
    )
    // There is no run journal and no health document in this workdir, and the
    // row still says `paused`: a stop record is a GIT fact and reads from any
    // clone, so it outranks every host-only rung. `?` here would hide the one
    // thing an operator most needs to see behind "I am not on that machine".
    // The row says the WORD and the cure; the record's own sentence is the loud
    // Borderless RUNNER puts `RUNNER` on its own title line (operator round-2 feedback Telegram 1cfdbd57);
    // the status row inside still names the WORD and the cure (24196).
    const runnerBoxStart = page.findIndex((line) => line.includes("RUNNER"))
    const runnerBoxEnd = page.findIndex((line, i) => i > runnerBoxStart && (line.includes("╰") || line.trim() === ""))
    const runnerBox = page.slice(runnerBoxStart, runnerBoxEnd === -1 ? undefined : runnerBoxEnd + 1).join("\n")
    expect(runnerBox, listed.stdout()).toContain("paused")
    const selectedQueue = `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`
    expect(displayedCommands).toContainEqual({
      argv: ["queue", "resume", "--queue", selectedQueue],
      cwd: listCwd,
    })
    expect(runnerBox.replace(/[│┃\s]/gu, ""), listed.stdout()).toContain(
      `to resume: viewer ${listCwd} yrd queue resume --queue ${selectedQueue}`.replace(/\s/gu, ""),
    )
    expect(runnerBox, listed.stdout()).not.toContain("refs/yrd/main/runner")
    const listedJson = capture(w.work)
    expect(await queueCommand(w.work, listedJson.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const pausedList = records(listedJson)[0]
    expect(pausedList).toMatchObject({
      published: {
        changes: [{ branch: "task/one" }],
        pause: { by: "@chief", kind: "paused", reason: "49 new failures on main" },
      },
    })

    const closed = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        closed.io,
        { by: "@chief", command: "resume", reason: "repair merged" },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    const listedResumed = capture(w.work)
    expect(await queueCommand(w.work, listedResumed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(
      0,
    )
    const resumedList = records(listedResumed)[0]
    expect(resumedList).toMatchObject({ published: { changes: [{ branch: "task/one" }], pause: null } })
    expect((resumedList?.published as { changes: unknown } | undefined)?.changes).toEqual(
      (pausedList?.published as { changes: unknown } | undefined)?.changes,
    )

    // A retry on a paused line is accepted too, without changing the selected event.
    const beforeRetry = await w.git(["ls-remote", "--refs", "origin", ref])
    expect(
      await queueCommand(
        w.work,
        capture(w.work).io,
        { by: "@chief", command: "pause", reason: "retry arrives while paused" },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    const retried = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        retried.io,
        { branch: "task/one", command: "submit", submitter: "@dev/2" },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    expect(retried.stderr()).toContain("retry arrives while paused")
    expect(await w.git(["ls-remote", "--refs", "origin", ref])).toBe(beforeRetry)
    // The budget of the service case above: accepted submits push where refused
    // ones did not, and under a loaded host this case measured 4-6 s, at the
    // 5 s default.
  }, 15_000)

  /** @failure 28805 addition 1, @cto: a persistent GitHub 5xx on the queue-event
   * publish is ambiguous — the pause MAY or MAY NOT have been recorded — so the
   * CLI must fail LOUD and name the ambiguity, never swallow it or read it as a
   * judgement. The landed probe shares the outage here, which settles the funnel
   * on the original 5xx at once.
   * @level l2 @consumer the operator running `yrd queue pause`/`resume`
   */
  it.each(["pause", "submit"] as const)(
    "fails loud with selected inspection when the %s publish exhausts a 5xx",
    async (operation) => {
      const sleep = transientPushRetry.sleep
      transientPushRetry.sleep = async () => {}
      const write = process.stderr.write.bind(process.stderr)
      process.stderr.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
        if (typeof encoding === "function") encoding()
        if (typeof callback === "function") callback()
        return true
      }) as typeof process.stderr.write
      try {
        const w = await world()
        const queue = "release"
        const target = (await w.git(["rev-parse", "HEAD"])).trim()
        const config = await readConfig(w.git, target, { branch: queue, remote: "origin" })
        if (config === undefined) throw new Error("pause fixture declaration is absent")
        await w.git(["push", "--quiet", "origin", `${target}:refs/heads/${queue}`])
        await createEventQueue(
          createEventStore(w.work, "origin", gitIn(w.work).selection),
          queue,
          target,
          config,
          new Date(),
        )
        const branch = "task/submit's-proof"
        if (operation === "submit") {
          await w.git(["checkout", "--quiet", "-b", branch, "main"])
          writeFileSync(join(w.work, "submit-change.txt"), "candidate\n")
          await w.git(["add", "submit-change.txt"])
          await w.git(["commit", "--quiet", "-m", "submit candidate"])
        }
        const ref = operation === "pause" ? queueRef(queue) : changesRef(queue, branch)
        const mainBefore = (await w.git(["ls-remote", "--refs", "origin", queueRef("main")])).trim()
        const github5xx = [
          "remote: Internal Server Error",
          "fatal: unable to access 'https://github.com/beorn/hh.git/': The requested URL returned error: 500",
        ].join("\n")
        const originalBackend = gitomic.createShellBackend
        let uploads = 0
        let outage = false
        using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
          const backend = originalBackend(options)
          const publish = backend.publish
          const fetchRefs = backend.fetchRefs
          if (publish === undefined || fetchRefs === undefined) {
            throw new Error("fixture needs Gitomic publish and ref reads")
          }
          return {
            ...backend,
            publish: async (repo, updates, remote) => {
              const landed = await publish(repo, updates, remote)
              if (updates.some((update) => update.ref === ref)) {
                uploads++
                outage = true
                // The push APPLIED; the 500 rides every response.
                throw new gitomic.PublicationRejected(updates, [github5xx], github5xx)
              }
              return landed
            },
            fetchRefs: async (repo, refs, remote, fetchOptions) => {
              const asked = Array.isArray(refs) ? refs : [refs]
              if (outage && asked.includes(ref)) throw new Error("fatal: Connection reset by peer")
              return fetchRefs(repo, refs, remote, fetchOptions)
            },
          }
        })
        const run = capture(w.work)
        const viewer = join(w.work, "inspection's cwd")
        mkdirSync(viewer)
        run.io.cwd = viewer
        const commands: { argv: readonly string[]; cwd: string; recipe: string }[] = []
        run.io.formatYrdCommand = (argv, cwd) => {
          const recipe = `cd ${shellQuote(cwd)} && ${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dirname, "../../../bin/yrd.ts"))} ${argv.map(shellQuote).join(" ")}`
          commands.push({ argv, cwd, recipe })
          return recipe
        }
        const request =
          operation === "pause"
            ? { by: "fixture", command: "pause" as const, reason: "repair" }
            : { branch, command: "submit" as const, submitter: "fixture" }
        const attempt = queueCommand(w.work, run.io, request, {
          queue,
          workdir: w.workdir,
        })
        if (operation === "pause") {
          expect(await attempt).toBe(1)
          expect(run.stderr()).toContain("GitHub returned Internal Server Error on the pause of")
          expect(run.stderr()).toContain("it may or may not have been recorded")
        } else {
          await expect(attempt).rejects.toThrow("it may or may not have been recorded")
        }
        // The probe failed, so the push was never re-run: exactly one attempt.
        expect(uploads).toBe(1)
        expect((await w.git(["ls-remote", "--refs", "origin", queueRef("main")])).trim()).toBe(mainBefore)
        const remote = (await w.git(["remote", "get-url", "origin"])).trim()
        const inspections =
          operation === "pause"
            ? commands
            : commands.filter(
                ({ argv }) =>
                  argv[0] === "queue" && argv[1] === "show" && argv[2] === branch && argv.includes("--json"),
              )
        expect(inspections).toHaveLength(1)
        expect(inspections[0]).toMatchObject({
          argv: [
            ...(operation === "pause" ? ["queue", "list", "--json"] : ["queue", "show", branch, "--json"]),
            "--queue",
            `${remote}#${queue}`,
          ],
          cwd: viewer,
        })
        const recipe = inspections[0]?.recipe
        if (recipe === undefined) throw new Error("pause inspection recipe is absent")
        expect(run.stderr()).toContain(
          operation === "pause"
            ? `Read the standing pause state (${recipe}) before retrying`
            : `Inspect the submission before retrying: ${recipe}`,
        )
        outage = false
        // The inspection is a READ on a host whose store the queue tick has not refreshed (this fixture drives
        // rounds directly); fill it the way that tick does, then the recipe must answer locally (@cto b9269c70).
        await fillStatusStore(w.work, queue, "origin", `${remote}#${queue}`)
        const inspected = execFileSync("bash", ["-c", recipe], {
          cwd: dirname(w.work),
          encoding: "utf8",
          env: { ...process.env, XDG_STATE_HOME: join(viewer, "inspection-state") },
        })
        if (operation === "pause") {
          expect(JSON.parse(inspected)).toMatchObject({ published: { pause: { kind: "paused", reason: "repair" } } })
        } else {
          expect(JSON.stringify(JSON.parse(inspected))).toContain(JSON.stringify(branch))
          const retried = capture(w.work)
          expect(await queueCommand(w.work, retried.io, request, { queue, json: true, workdir: w.workdir })).toBe(0)
          expect(records(retried)[0]).toMatchObject({ retry: true })
        }
        expect(uploads).toBe(1)
      } finally {
        process.stderr.write = write
        transientPushRetry.sleep = sleep
      }
    },
    15_000,
  )

  // 27187: the target's declaration is read by the SUBMITTER's Yrd. A key the
  // queue's newer parser reads and this one does not must not refuse the submit —
  // the queue runs the key, submit only addresses the queue — but it is said on
  // stderr, with the cure. Service rereads (`up`) stay strict: a key they cannot
  // read is a step they would skip.
  // First-submit queue creation rereads the declaration; an existing queue cannot cover that path.
  it.each([true, false])(
    "submit tolerates a top-level declaration key newer than its parser, out loud (existing queue: %s)",
    async (eventQueue) => {
      using creationWarning = vi.spyOn(console, "warn").mockImplementation(() => {})
      const w = await world(eventQueue)
      await redeclare(w, "later: bun tools/later.ts\n")
      const branch = "task/newer-key"
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, "change.txt"), "candidate\n")
      await w.git(["add", "change.txt"])
      await w.git(["commit", "--quiet", "-m", "a change against a newer declaration\n\nRefs: 27187"])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      const run = capture(w.work)
      await expect(
        queueCommand(
          w.work,
          run.io,
          { branch, command: "submit", submitter: "@dev/3" },
          { json: true, workdir: w.workdir },
        ),
      ).resolves.toBe(0)
      expect(records(run)[0]).toMatchObject({ head })
      expect(run.stderr()).toContain("has a key this environment's Yrd does not know: later:")
      expect(run.stderr()).toContain("submit goes on without it; the queue applies the names its own Yrd knows")
      expect(run.stderr()).toMatch(/yrd \S+\+\S+/)
      if (!eventQueue) {
        expect(creationWarning).toHaveBeenCalledWith(expect.stringContaining("newer declaration keys later:"))
      }
      // The service's own read of the same declaration refuses it: it would run the key.
      const up = capture(w.work)
      await expect(
        queueCommand(w.work, up.io, { command: "up", intervalSeconds: 0 }, { workdir: w.workdir }),
      ).rejects.toThrow(/the declaration at origin\/main cannot be read: \.yrd\.yml: unknown key later/u)
    },
    30_000,
  )

  // 28619: like a newer top-level key, a notify event the target declares and this
  // parser does not know must not refuse a submit — submit only addresses the queue,
  // and the entry still fires for the events this reader knows (an all-unknown entry
  // is skipped). It is said on stderr, with the cure. A read that RUNS the declaration
  // (`up`) stays strict: an event it cannot name is an entry it could not fire.
  it.each([true, false])(
    "submit tolerates a notify event newer than its parser, out loud (existing queue: %s)",
    async (eventQueue) => {
      using creationWarning = vi.spyOn(console, "warn").mockImplementation(() => {})
      const w = await world(eventQueue)
      await redeclare(w, "notify:\n  - submitter:\n      on: [future-ending]\n      run: bun tools/notify.ts\n")
      const branch = "task/newer-notify"
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, "change.txt"), "candidate\n")
      await w.git(["add", "change.txt"])
      await w.git(["commit", "--quiet", "-m", "a change against a newer declaration\n\nRefs: 28619"])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      const run = capture(w.work)
      await expect(
        queueCommand(
          w.work,
          run.io,
          { branch, command: "submit", submitter: "@dev/3" },
          { json: true, workdir: w.workdir },
        ),
      ).resolves.toBe(0)
      expect(records(run)[0]).toMatchObject({ head })
      expect(run.stderr()).toContain("submitter: future-ending")
      expect(run.stderr()).toMatch(/this environment's Yrd does not know/iu)
      expect(run.stderr()).toContain("submit goes on without it")
      expect(run.stderr()).toMatch(/yrd \S+\+\S+/)
      if (!eventQueue) {
        expect(creationWarning).toHaveBeenCalledWith(expect.stringContaining("notify events this"))
      }
      // The service's own read of the same declaration refuses it: it would run the event.
      const up = capture(w.work)
      await expect(
        queueCommand(w.work, up.io, { command: "up", intervalSeconds: 0 }, { workdir: w.workdir }),
      ).rejects.toThrow(
        /the declaration at origin\/main cannot be read: \.yrd\.yml notify\[0\] submitter: on: must be/u,
      )
    },
    30_000,
  )

  /**
   * @failure 28867 B1: a submit read the same origin three times before admission: the target for its declaration,
   * the queue prefix for its format, and the queue and pause refs again for admission ops.
   */
  it("a submit reads the target, queue and pause refs in one fetch before admission (28867)", async () => {
    const w = await world()
    const branch = "task/one-fetch"
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "change.txt"), "candidate\n")
    await w.git(["add", "change.txt"])
    await w.git(["commit", "--quiet", "-m", "one fetch\n\nRefs: 28867"])
    const run = capture(w.work)
    await expect(
      queueCommand(
        w.work,
        run.io,
        { branch, command: "submit", submitter: "@dev/8" },
        { json: true, workdir: w.workdir },
      ),
    ).resolves.toBe(0)
    const detail = run
      .stderr()
      .trimEnd()
      .split("\n")
      .find((line) => line.startsWith("yrd: submit remote call detail: "))
    const row = JSON.parse(detail!.slice("yrd: submit remote call detail: ".length)) as Record<string, unknown>
    expect(row["seam.declaration.fetch"], detail).toBe(1)
    // The format comes from that fetch, and admission reads its ops from it: neither seam reaches the remote.
    expect(
      Object.keys(row).filter((key) => key.startsWith("seam.queueFormat.")),
      detail,
    ).toEqual([])
    expect(
      Object.keys(row).filter((key) => key.startsWith("seam.inspectSubmit.") && !key.endsWith(".remote_ms")),
      detail,
    ).toEqual([])
  }, 30_000)

  /**
   * @failure 25626: submit's capture was written into process.env and only an explicitly supplied environment was
   *          handed the trace, so anything beside the submit that inherited process.env joined its count, and an
   *          omitted environment kept its own Git captured only through that same process-wide write.
   * @level   l3 (the real submit command, real git, beside a real inherited-env SSH child)
   * @consumer submit's remote-call summary and detail on stderr
   * @testonly none
   */
  it.each(["omitted", "provided"] as const)(
    "a submit counts its own Git and never an inherited-env process beside it, environment %s (25626)",
    async (given) => {
      const w = await world()
      const branch = `task/own-capture-${given}`
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, "change.txt"), "candidate\n")
      await w.git(["add", "change.txt"])
      await w.git(["commit", "--quiet", "-m", "own capture\n\nRefs: 25626"])
      const root = dirname(w.work)
      const ssh = join(root, "beside-ssh")
      writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n')
      chmodSync(ssh, 0o755)
      const elsewhere = join(root, "housekeeping")
      mkdirSync(elsewhere)
      execFileSync("git", ["init", "--quiet", elsewhere])
      // Beside the submit: each read takes no environment option, so it inherits process.env as it is right then.
      const script = `GIT_SSH_COMMAND='${ssh}' git ls-remote 'ssh://calls.invalid${join(root, "remote.git")}' refs/heads/main >/dev/null`
      let stopped = false
      let reads = 0
      let sawCapture = false
      const beside = (async () => {
        while (!stopped) {
          if (process.env.GIT_TRACE2_EVENT !== undefined || process.env.YRD_REMOTE_CAPTURE !== undefined) {
            sawCapture = true
          }
          await new Promise<void>((done, fail) => {
            const child = spawn("sh", ["-c", script], { cwd: elsewhere, stdio: "ignore" })
            child.once("error", fail)
            child.once("exit", (code) =>
              code === 0 ? done() : fail(new Error(`unrelated read exited ${String(code)}`)),
            )
          })
          reads++
        }
      })()
      const env = given === "provided" ? { ...process.env, YRD_CALLER_OWN: "kept" } : undefined
      const snapshot = env === undefined ? undefined : { ...env }
      const run = capture(w.work)
      try {
        await expect(
          queueCommand(
            w.work,
            run.io,
            { branch, command: "submit", submitter: "@dev/1" },
            { json: true, workdir: w.workdir, ...(env === undefined ? {} : { env }) },
          ),
        ).resolves.toBe(0)
      } finally {
        stopped = true
        await beside
      }
      expect(reads).toBeGreaterThan(0)
      expect(sawCapture).toBe(false)
      expect(env).toEqual(snapshot)
      const detail = run
        .stderr()
        .trimEnd()
        .split("\n")
        .find((line) => line.startsWith("yrd: submit remote call detail: "))
      expect(detail, run.stderr()).toBeDefined()
      const row = JSON.parse(detail!.slice("yrd: submit remote call detail: ".length)) as Record<string, unknown>
      // Its own Git is counted, whichever environment it was given: the declaration fetch and the push.
      expect(row["seam.declaration.fetch"], detail).toBe(1)
      expect(row.push, detail).toBe(1)
      expect(row.unreadable).toBe(0)
      // The submit's own remote is local, so any SSH child in its log would be the unrelated one: there are none.
      expect(row.ssh_children, detail).toBe(0)
      expect(row.beyond_refresh_calls).toEqual([])
      expect(row.excluded_calls).toEqual([])
    },
    60_000,
  )

  // Accepted: a legacy protected declaration and its absent successor cannot
  // open a submission; malformed LOCAL hints still diagnose and reach a valid
  // protected queue. Existing service rereads and parser-only tests miss this
  // command admission boundary and its no-write guarantee.
  it.each(["legacy protected declaration", "absent protected successor", "valid queue with malformed local hints"])(
    "protected declaration governs submission: %s",
    async (scenario) => {
      const w = await world()
      const valid = scenario === "valid queue with malformed local hints"
      // Gitomic's captured 14-byte declaration, unchanged from its old blob.
      const legacy = "landing: none\n"
      if (!valid) await redeclare(w, legacy)
      if (scenario === "absent protected successor") await undeclare(w)

      // Descend from the current target so freshness cannot explain refusal.
      const branch = "task/declaration"
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, ".yrd.yml"), valid ? "target: origin#main\nchecks: [{\n" : legacy)
      writeFileSync(join(w.work, "change.txt"), "candidate\n")
      await w.git(["add", ".yrd.yml", "change.txt"])
      await w.git(["commit", "--quiet", "-m", "candidate declaration\n\nRefs: 25000"])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      const beforeRemote = await w.git(["ls-remote", "--refs", "origin"])
      const beforeLocal = await w.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/yrd/main/"])
      const run = capture(w.work)
      const attempt = queueCommand(
        w.work,
        run.io,
        { branch, command: "submit", submitter: "@dev/3" },
        { json: true, workdir: w.workdir },
      )

      if (valid) {
        await expect(attempt).resolves.toBe(0)
        // Keep the aggregate count and the refresh split in the durable submit receipt.
        const stderrLines = run.stderr().trimEnd().split("\n")
        const summary = stderrLines.find((line) => line.startsWith("yrd: submit remote calls: "))
        const detail = stderrLines.find((line) => line.startsWith("yrd: submit remote call detail: "))
        expect(`${summary}\n`).toMatch(
          /^yrd: submit remote calls: processes=\d+ ssh_children=0 remote_ms=\d+ unreadable=0 (?=.*\bpush=1\b)[^\n]*\n$/u,
        )
        expect(detail).toMatch(/^yrd: submit remote call detail: /u)
        expect(JSON.parse(detail!.slice("yrd: submit remote call detail: ".length))).toMatchObject({
          refresh_boundary: "GIT_SUPER_PHASE=refresh on component-main fetch",
          refresh_ssh_children: 0,
          beyond_refresh_ssh_children: 0,
          refresh_calls: [],
          beyond_refresh_calls: [],
        })
        expect(records(run)[0]).toMatchObject({ head })
        const ref = changesRef("main", branch)
        const history = await (
          await openEvents({ ...createEventStore(w.work, "origin", gitIn(w.work).selection), ref })
        ).events()
        expect(history.map((event) => event.type)).toEqual(["opened"])
        expect(history[0]?.props.some(([key]) => key === "Target")).toBe(false)
        expect(await w.git(["ls-remote", "--refs", "origin", ref])).toContain(ref)
      } else {
        if (scenario === "legacy protected declaration") {
          await expect(attempt).rejects.toThrow(/\.yrd\.yml: unknown key landing/u)
        } else {
          await expect(attempt).resolves.toBe(2)
          expect(run.stderr()).toContain("submit needs a queue")
          expect(run.stderr()).toContain("origin/main carries no .yrd.yml")
          // Names the cure: re-address with --queue, or recognize a submodule
          // with no declaration of its own is gated by its superproject instead.
          expect(run.stderr()).toContain("--queue <repo>#<branch>")
          expect(run.stderr()).toContain("superproject")
        }
        expect(records(run)).toEqual([])
        expect(await w.git(["ls-remote", "--refs", "origin"])).toBe(beforeRemote)
        expect(await w.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/yrd/main/"])).toBe(beforeLocal)
      }
    },
  )

  it("refuses a target that moves mid-read, then judges under the next declaration", async () => {
    const w = await world()
    const checkLog = join(w.workdir, "fixed-target-checks.log")
    const checkA = join(w.workdir, "check-a.sh")
    const checkB = join(w.workdir, "check-b.sh")
    writeFileSync(checkA, `#!/bin/sh\nprintf 'A:%s\\n' "$YRD_BASE_SHA" >> "${checkLog}"\n`)
    writeFileSync(checkB, `#!/bin/sh\nprintf 'B:%s\\n' "$YRD_BASE_SHA" >> "${checkLog}"\n`)
    chmodSync(checkA, 0o755)
    chmodSync(checkB, 0o755)
    await redeclare(w, `checks:\n  - fixed:\n      run: ${checkA}\n      on: submit\n`)
    const a = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "-b", "task/one", a])
    writeFileSync(join(w.work, "one.txt"), "one\n")
    await w.git(["add", "one.txt"])
    await w.git(["commit", "--quiet", "-m", "one"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/one",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })

    // B exists at the remote but is not main yet. The upload-pack wrapper
    // advances main after the round's declaration A is captured and fetched,
    // immediately before the queue's broad advertisement. A round reads its
    // declaration once it holds the round lock, so what the service reads
    // before that — its start-up declaration and stop — is not counted.
    writeFileSync(join(w.work, ".yrd.yml"), `checks:\n  - fixed:\n      run: ${checkB}\n      on: submit\n`)
    await w.git(["commit", "--quiet", "-am", "declaration B"])
    const b = (await w.git(["rev-parse", "HEAD"])).trim()
    const configB = (await w.git(["rev-parse", `${b}:.yrd.yml`])).trim()
    await w.git(["push", "--quiet", "origin", `${b}:refs/testing/target-b`])
    const wrapper = join(w.workdir, "upload-pack-target-race.sh")
    const calls = join(w.workdir, "upload-pack-target-race.count")
    const moved = join(w.workdir, "upload-pack-target-race.moved")
    writeFileSync(
      wrapper,
      [
        "#!/bin/sh",
        `test -e "${join(w.workdir, ROUND_LOCK)}" || exec git-upload-pack "$@"`,
        // yrd runs some ls-remotes concurrently, so the count is one appended line per invocation (an append is
        // atomic; a read-then-rewrite counter can read a truncated file and fire twice), and the move is one-shot:
        // a noclobber create (O_EXCL) succeeds for exactly one invocation. Not mkdir: this host's uutils mkdir let
        // several concurrent callers win (@dev/review2 8035e6b3, 47be3aaf44 verdict).
        `printf 'x\\n' >> "${calls}"`,
        `count=$(wc -l < "${calls}")`,
        // An exact fetch may be skipped when A is already local. Invocation
        // two is therefore either that fetch or the queue advertisement; in
        // both cases A has already been declared and B precedes the queue read.
        `if test "$count" -ge 2 && (set -C; : > "${moved}") 2>/dev/null; then git --git-dir="$1" update-ref refs/heads/main ${b} ${a} || exit $?; fi`,
        'exec git-upload-pack "$@"',
        "",
      ].join("\n"),
    )
    chmodSync(wrapper, 0o755)
    await w.git(["config", "remote.origin.uploadpack", wrapper])

    const run = capture(w.work)
    const exit = await queueCommand(w.work, run.io, { command: "run" }, { json: true, workdir: w.workdir })
    expect(exit, run.stdout()).toBe(2)
    expect(
      readFileSync(calls, "utf8")
        .split("\n")
        .filter((line) => line !== "").length,
    ).toBeGreaterThanOrEqual(2)
    expect(records(run)).toEqual([{ ...STUCK, why: expect.stringContaining("target moved") as string }])
    expect(existsSync(checkLog)).toBe(false)

    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const retry = capture(w.work)
    expect(await queueCommand(w.work, retry.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(retry)[0]).toMatchObject({ base: b, config: configB, exitCode: 0, merged: ["task/one"] })
    expect(readFileSync(checkLog, "utf8")).toBe(`B:${b}\n`)
  })

  it("ends stuck when the target no longer carries a declaration at all", async () => {
    const w = await world()
    const run = capture(w.work)
    let rounds = 0

    const exit = await queueCommand(
      w.work,
      run.io,
      {
        afterRound: async () => {
          rounds += 1
          if (rounds === 1) await undeclare(w)
        },
        command: "up",
        intervalSeconds: 0,
      },
      { json: true, workdir: w.workdir },
    )

    expect(exit, run.stdout()).toBe(2)
    expect(rounds).toBe(1)
    expect(records(run)[1]).toEqual({ ...STUCK, why: "origin/main no longer carries a .yrd.yml" })
  })

  /** @failure The service exited permanently when its target removed the runtime gitlink, but its last document still said running. @level l2 */
  it("writes the absent runtime gitlink as its terminal cause", async () => {
    const w = await gitlinkWorld()
    const run = capture(w.work)
    let rounds = 0
    const exit = await w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        afterRound: async () => {
          rounds += 1
          if (rounds !== 1) return
          await w.git(["update-index", "--force-remove", "--", "submodule"])
          await w.git(["commit", "--quiet", "-m", "target removes runtime gitlink"])
          await w.git(["push", "--quiet", "origin", "main"])
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(2)
    expect(rounds).toBe(1)
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({
      state: "absent",
      facts: {
        serviceExited: {
          kind: "gitlink-absent",
          detail: expect.stringContaining("runtime gitlink submodule is absent"),
        },
      },
    })
  })

  /**
   * @failure A launcher-only target move never armed the component wait, so the old launcher kept taking rounds.
   * @level l2
   * @consumer Hab's supervised Yrd runner; existing pin cases never change the launcher file.
   */
  it.each(["old", "unreadable", "repointed argv"] as const)(
    "waits for a launcher-only move to reach the %s relaunch source, then exits 0 (30189)",
    async (projection) => {
      const w = await gitlinkWorld(false, true, projection === "repointed argv" ? "symlink" : true)
      const launcher = "tools/yrd-runtime.mjs"
      const loaded = (await w.git(["rev-list", "-1", "HEAD", "--", launcher])).trim()
      const source = join(dirname(w.work), "next-launch")
      await w.git(["clone", "--quiet", join(dirname(w.work), "remote.git"), source])
      const sourceGit = gitIn(source)
      if (projection === "unreadable") await sourceGit(["symbolic-ref", "HEAD", "refs/heads/unborn-launcher"])
      if (projection === "repointed argv") {
        await identity(sourceGit)
        await sourceGit(["checkout", "--quiet", "-b", "unlaunched"])
        writeFileSync(join(source, launcher), "// a different launcher behind the repointed argv path\n")
        await sourceGit(["commit", "--quiet", "-am", "unlaunched entry root"])
        const entryLink = join(dirname(w.work), "entry.mjs")
        unlinkSync(entryLink)
        symlinkSync(join(source, launcher), entryLink)
      }
      const run = capture(w.work)
      const stop = new AbortController()
      let rounds = 0
      let target = ""
      const service = w.command(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          relaunchWaitCapMs: 50,
          stop: stop.signal,
          afterRound: async () => {
            rounds += 1
            if (rounds > 1) {
              stop.abort()
              return
            }
            writeFileSync(join(w.work, launcher), "// launcher b\n")
            await w.git(["commit", "--quiet", "-am", "launcher only"])
            await w.git(["push", "--quiet", "origin", "main"])
            target = (await w.git(["rev-list", "-1", "HEAD", "--", launcher])).trim()
          },
        },
        { env: { ...process.env, YRD_RELAUNCH_SOURCE: source }, json: true, workdir: w.workdir },
      )
      try {
        const first = await Promise.race([
          service.then(() => "ended" as const),
          vi
            .waitFor(() => expect(run.stdout()).toContain("waiting for relaunch source"), { timeout: 20_000 })
            .then(() => "waiting" as const),
        ])
        expect(first, "launcher-only movement must hold before a second round").toBe("waiting")
        expect(rounds).toBe(1)
        if (projection === "unreadable") {
          await vi.waitFor(() => expect(run.stdout()).toContain("relaunch-wait-stalled"), { timeout: 20_000 })
          expect((await readQueueHealth(w.workdir, SERVICE)).facts?.waitingSourceError).toContain(
            "promoted launcher revision",
          )
          await sourceGit(["symbolic-ref", "HEAD", "refs/heads/main"])
        }
        if (projection === "repointed argv") await sourceGit(["checkout", "--quiet", "main"])
        expect((await sourceGit(["rev-list", "-1", "HEAD", "--", launcher])).trim()).toBe(loaded)
        await sourceGit(["fetch", "--quiet", "origin", "main"])
        await sourceGit(["merge", "--ff-only", "origin/main"])
        expect(await service, run.stderr()).toBe(0)
        expect(rounds).toBe(1)
        expect(records(run).at(-1)).toMatchObject({ exitCode: 0, from: loaded, to: target })
      } finally {
        stop.abort()
        await service
      }
    },
    60_000,
  )

  /** @failure Reading the mutable runtime checkout as the loaded launcher hides a move already present at startup.
   * @level l2 @consumer Yrd launched from a landing while its runtime imports shared main (28817). */
  it("uses the entry landing started with, even when the runtime checkout is newer (30189)", async () => {
    const w = await gitlinkWorld(false, true, "older entry")
    const entryGit = gitIn(join(dirname(w.work), "loaded-entry"))
    const loaded = (await entryGit(["rev-list", "-1", "HEAD", "--", "tools/yrd-runtime.mjs"])).trim()
    const target = (await w.git(["rev-list", "-1", "HEAD", "--", "tools/yrd-runtime.mjs"])).trim()
    expect(loaded).not.toBe(target)
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    const exit = await w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: () => {
          rounds += 1
          stop.abort()
        },
      },
      { env: { ...process.env, YRD_RELAUNCH_SOURCE: w.work }, json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(rounds).toBe(0)
    expect(records(run).at(-1)).toMatchObject({ exitCode: 0, from: loaded, to: target })
  }, 60_000)

  /** @failure An unreadable loaded launcher either stopped rounds or silently replaced its baseline later.
   * @level l2 @consumer The supervised queue; pin-only cases never read entry history. */
  it.each([false, true])(
    "keeps rounds on unreadable loaded launcher revision and freezes its first recovery (%s) (30189)",
    async (recover) => {
      const w = await gitlinkWorld(false, true, "untracked")
      const launcher = "tools/yrd-runtime.mjs"
      const run = capture(w.work)
      const stop = new AbortController()
      let rounds = 0
      let recovered = ""
      let target = ""
      const exit = await w.command(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async () => {
            rounds += 1
            if (!recover) {
              if (rounds === 2) stop.abort()
              return
            }
            if (rounds === 1) {
              await w.git(["add", launcher])
              await w.git(["commit", "--quiet", "-m", "launcher baseline recovers"])
              await w.git(["push", "--quiet", "origin", "main"])
              recovered = (await w.git(["rev-list", "-1", "HEAD", "--", launcher])).trim()
            } else if (rounds === 2) {
              writeFileSync(join(w.work, launcher), "// changed after baseline recovered\n")
              await w.git(["commit", "--quiet", "-am", "launcher moves after baseline recovery"])
              await w.git(["push", "--quiet", "origin", "main"])
              target = (await w.git(["rev-list", "-1", "HEAD", "--", launcher])).trim()
            } else stop.abort()
          },
        },
        { json: true, workdir: w.workdir },
      )
      expect(exit, run.stderr()).toBe(0)
      expect(rounds).toBe(2)
      expect(run.stderr().match(/loaded launcher revision/g)).toHaveLength(1)
      if (recover) expect(records(run).at(-1)).toMatchObject({ exitCode: 0, from: recovered, to: target })
      else {
        expect((await readQueueHealth(w.workdir, SERVICE)).facts?.launcherRevisionError).toContain(
          "loaded launcher revision",
        )
      }
    },
    60_000,
  )

  /** @failure Empty or failed boundary reads were mistaken for launcher movement and held healthy rounds.
   * @level l2 @consumer The queue runner; the existing unreadable-source row exercises path resolution only. */
  it.each([0, 73])(
    "keeps rounds on an unreadable target launcher revision (Git exit %s) (30189)",
    async (code) => {
      const w = await gitlinkWorld(false, true, true)
      const selected = await installSelectedGit(w.work)
      const script = readFileSync(selected.executable, "utf8")
      writeFileSync(
        selected.executable,
        script.replace(
          "const result = spawnSync",
          `if (args[0] === "rev-list" && args[2] !== "HEAD" && args.at(-1) === "tools/yrd-runtime.mjs") process.exit(${code});\nconst result = spawnSync`,
        ),
      )
      const run = capture(w.work)
      const stop = new AbortController()
      let rounds = 0
      const exit = await w.command(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: () => {
            if (++rounds === 2) stop.abort()
          },
        },
        { json: true, workdir: w.workdir },
      )
      expect(exit, run.stderr()).toBe(0)
      expect(rounds).toBe(2)
      expect(run.stderr().match(/target launcher revision/g)).toHaveLength(1)
      expect((await readQueueHealth(w.workdir, SERVICE)).facts?.launcherRevisionError).toContain(
        "target launcher revision",
      )
      expect(selected.readCalls().some((call) => call.args[0] === "rev-list")).toBe(true)
    },
    60_000,
  )

  /** @failure Watching root revision instead of owned source recycled Yrd on an unrelated km-only promotion.
   * @level l2 @consumer Hab's restart budget; this is distinct from declared-component movement. */
  it("keeps running across a km-only promotion (30189)", async () => {
    const w = await gitlinkWorld(false, true, true)
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    const exit = await w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async () => {
          if (++rounds === 2) {
            stop.abort()
            return
          }
          await w.git(["update-index", "--add", "--cacheinfo", "160000", w.b, "km"])
          await w.git(["commit", "--quiet", "-m", "only unrelated km pin moves"])
          await w.git(["push", "--quiet", "origin", "main"])
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(rounds).toBe(2)
    expect(records(run).some((row) => row.reason === "gitlink-moved")).toBe(false)
  }, 60_000)

  it("ends the loop, exit 0, when the round it ran merged the change that moves its own gitlink", async () => {
    const w = await gitlinkWorld()
    await submitGitlink(w, "task/gitlink", w.b)
    await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])
    const run = capture(w.work)

    const exit = await w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        afterRound: async () => {
          await w.git(["merge", "--ff-only", "origin/main"])
          await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.b])
        },
      },
      { json: true, workdir: w.workdir },
    )

    // Zero, not 18: Hab relaunches after allowlisted exits 0 and 1, and a gitlink
    // advance is the one thing the service is MEANT to end for. Exit 2 and process
    // signals stay terminal.
    const written = records(run)
    const logPath = written[0]?.log
    const runLog = typeof logPath === "string" ? readFileSync(logPath, "utf8") : "No queue log was reported"
    expect(exit, `${run.stdout()}\n${run.stderr()}\n${runLog}`).toBe(0)
    expect(written).toHaveLength(2)
    expect(written[0]).toMatchObject({ exitCode: 0, merged: ["task/gitlink"] })
    expect(written[1]).toEqual({ exitCode: 0, from: w.a, gitlink: "submodule", reason: "gitlink-moved", to: w.b })
    // The target really moved the gitlink: the exit reports the world, not the request.
    expect((await w.git(["ls-tree", "origin/main", "--", "submodule"])).trim()).toBe(`160000 commit ${w.b}\tsubmodule`)
  })

  /**
   * @failure hh #43531 (2026-12-10 11:25Z, the dev runner's housekeeping journal): one pin-triggered relaunch wrote
   *   the same stopped claim twice, 3.5 s apart — the moved-gitlink exit and the supervisor's signal each published it.
   * @level l2 (a real remote and the real CLI loaded from the world's submodule)
   * @consumer the runner's claim readers; a second stopped write is a false re-entry signal
   */
  it("publishes one stopped claim when a pin relaunch takes both the signal and the moved gitlink (#43531)", async () => {
    const w = await gitlinkWorld()
    await submitGitlink(w, "task/gitlink", w.b)
    await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])
    const run = capture(w.work)
    let terminate: ((signal?: NodeJS.Signals) => void) | undefined
    let reraised = 0
    const exit = await w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        terminate: {
          on: (handler) => {
            terminate = handler
            return () => {
              terminate = undefined
            }
          },
          reraise: () => {
            reraised += 1
          },
        },
        afterRound: async () => {
          // The supervisor's pin relaunch: its signal arrives, then the round sees the moved gitlink.
          terminate?.("SIGTERM")
          await w.git(["merge", "--ff-only", "origin/main"])
          await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.b])
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(reraised, "the signal handler re-raised after publishing").toBe(1)
    const dir = join(w.workdir, "logs", "post-merge")
    const rows = readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) => readRunLog(dir, name.slice(0, -".jsonl".length)))
    const stopped = rows.filter((row) => row.subject === "runner-push" && row.state === "stopped")
    expect(
      stopped.map((row) => row.outcome),
      "one stopped write, whoever asks",
    ).toEqual(["ok"])
  }, 60_000)

  /**
   * @failure hh #43531: the latch that writes one stopped claim must not swallow the stop state when the first write
   *   fails — the process would exit leaving a live-looking claim. The next stop path must publish after a failure.
   * @level l2 (a real remote and the real CLI loaded from the world's submodule)
   * @consumer the runner's claim readers; a failed stop write followed by no retry leaves the ref claiming a live run
   */
  it("publishes the stopped claim after a failed first write when a pin relaunch stops (#43531)", async () => {
    const w = await gitlinkWorld()
    await submitGitlink(w, "task/gitlink", w.b)
    await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])
    const run = capture(w.work)
    let terminate: ((signal?: NodeJS.Signals) => void) | undefined
    let reraised = 0
    const remote = join(dirname(w.work), "remote.git")
    const away = `${remote}.away`
    let restore: Promise<void> | undefined
    const exit = await w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        terminate: {
          on: (handler) => {
            terminate = handler
            return () => {
              terminate = undefined
            }
          },
          reraise: () => {
            reraised += 1
          },
        },
        afterRound: async () => {
          // The supervisor's pin relaunch: its signal arrives, then the round sees the moved gitlink. While the
          // first stopped write is on its way, the remote is gone, so that write fails and the next path must retry.
          terminate?.("SIGTERM")
          renameSync(remote, away)
          restore = (async () => {
            const deadline = Date.now() + 20_000
            while (!run.stderr().includes("runner publication failed") && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 25))
            }
            renameSync(away, remote)
          })()
          await w.git(["merge", "--ff-only", "origin/main"])
          await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.b])
        },
      },
      { json: true, workdir: w.workdir },
    )
    await restore
    expect(exit, run.stderr()).toBe(0)
    expect(reraised, "the signal handler re-raised after publishing").toBe(1)
    expect(run.stderr(), "the first stopped write really failed").toContain("runner publication failed")
    const dir = join(w.workdir, "logs", "post-merge")
    const rows = readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) => readRunLog(dir, name.slice(0, -".jsonl".length)))
    const stopped = rows.filter((row) => row.subject === "runner-push" && row.state === "stopped")
    expect(
      stopped.map((row) => row.outcome),
      "the failed first write is recorded, and one retry lands the stopped claim",
    ).toEqual(["failed", "ok"])
  }, 90_000)

  /**
   * @failure  hh #43233 (2026-12-09 16:12:47-16:17:38 PST, the dev runner's log): a merge that moved vendor/yrd stopped
   *           every round for ~4 min — ~2 min waiting for dev-rev promotion, a 60 s notify drain, ~2 min of restart —
   *           though the next heads touched no queue code. @cto bf5a0524: rounds keep running on the loaded code while
   *           the promotion lands, and the runner relaunches between rounds once the source holds the target: at the
   *           first empty line, or 30 min after the target was seen; a head that itself touches the runtime pin
   *           relaunches first.
   * @level    l2 (a real remote, the real CLI loaded from the world's submodule)
   * @consumer every merge waiting behind a runtime-pin move
   */
  describe("a runtime-pin move defers its relaunch to the line (43233)", () => {
    /** Run `up` until it ends, or until `boundMs` passes; then its records and the merge order. */
    const runUp = async (
      w: GitlinkWorld,
      afterRound: (outcome: QueueRunOutcome, round: number) => Promise<void>,
      boundMs = 30_000,
    ) => {
      const run = capture(w.work)
      const stop = new AbortController()
      const bound = setTimeout(() => stop.abort(), boundMs)
      let round = 0
      try {
        const exit = await w.command(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              round += 1
              await afterRound(outcome, round)
            },
          },
          { json: true, workdir: w.workdir },
        )
        return { exit, stopped: stop.signal.aborted, written: records(run), run }
      } finally {
        clearTimeout(bound)
      }
    }
    const promote = async (w: GitlinkWorld): Promise<void> => {
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.b])
    }
    const mergedInOrder = (written: readonly Record<string, unknown>[]): string[] =>
      written.flatMap((row) => (Array.isArray(row.merged) ? (row.merged as string[]) : []))
    const MOVED = (w: GitlinkWorld) => ({
      exitCode: 0,
      from: w.a,
      gitlink: "submodule",
      reason: "gitlink-moved",
      to: w.b,
    })

    // A round takes the whole line it reads, so the heads that wait behind a pin move are the ones submitted after
    // the round that merged it: these tests submit them from that round's afterRound.
    it("merges a later head that moves no runtime pin while the target is unpromoted, then relaunches", async () => {
      const w = await gitlinkWorld()
      await submitGitlink(w, "task/gitlink", w.b)
      await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])
      const result = await runUp(w, async (outcome, round) => {
        if (round === 1) await submitPlain(w, "task/plain")
        // Promotion lands only after the plain head merged: until then the target is unpromoted.
        if (outcome.merged.includes("task/plain")) await promote(w)
      })
      const detail = `${result.run.stdout()}\n${result.run.stderr()}`
      expect(result.stopped, `no relaunch and no second round within the bound\n${detail}`).toBe(false)
      expect(result.exit, detail).toBe(0)
      expect(mergedInOrder(result.written), detail).toEqual(["task/gitlink", "task/plain"])
      expect(result.written.at(-1), detail).toEqual(MOVED(w))
    })

    it("relaunches before the round of a later head that itself moves the runtime pin", async () => {
      const w = await gitlinkWorld()
      await submitGitlink(w, "task/gitlink", w.b)
      await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])
      const result = await runUp(w, async (_outcome, round) => {
        if (round !== 1) return
        // Cut from the root's main before the first merge, so it moves the pin itself.
        await submitGitlink(w, "task/gitlink-again", w.b)
        queueCore.wakeQueue(w.workdir)
        setTimeout(() => void promote(w), 2000)
      })
      const detail = `${result.run.stdout()}\n${result.run.stderr()}`
      expect(result.exit, detail).toBe(0)
      expect(mergedInOrder(result.written), detail).toEqual(["task/gitlink"])
      expect(result.written.at(-1), detail).toEqual(MOVED(w))
    })

    it("with a relaunch pending, merges the plain head and holds the pin move, queued, for the next runner", async () => {
      const w = await gitlinkWorld()
      await submitGitlink(w, "task/gitlink", w.b)
      await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])
      const result = await runUp(w, async (outcome, round) => {
        if (round === 1) {
          await submitGitlink(w, "task/gitlink-again", w.b)
          await submitPlain(w, "task/plain")
        }
        if (outcome.held?.includes("task/gitlink-again") === true) await promote(w)
      })
      const detail = `${result.run.stdout()}\n${result.run.stderr()}`
      expect(result.exit, detail).toBe(0)
      expect(mergedInOrder(result.written), detail).toEqual(["task/gitlink", "task/plain"])
      const holding = result.written.find((row) => Array.isArray(row.held))
      expect(holding?.held, detail).toEqual(["task/gitlink-again"])
      const journal = readFileSync(holding?.log as string, "utf8")
      expect(journal, detail).toContain('"subject":"train-member-set-aside"')
      expect(journal, detail).toContain(`held this round: runner relaunch pending (target ${w.b.slice(0, 12)})`)
      expect(result.written.at(-1), detail).toEqual(MOVED(w))
      // Held, never judged: it stays queued for the relaunched runner, which takes it like any waiting change. (The
      // relaunch itself cannot be run in this process: the module stays loaded at `a`.)
      expect(
        result.written.flatMap((row) => (Array.isArray(row.failed) ? row.failed : [])),
        detail,
      ).toEqual([])
      expect(
        result.written.flatMap((row) => (Array.isArray(row.stuck) ? row.stuck : [])),
        detail,
      ).toEqual([])
    })
  })

  /**
   * @failure  hh 42545 (2026-12-08 15:10 and 18:29 PST): the Hightea runner exited for a gitlink move 22 s into a
   *           notify drain it had started. The drain shares the runner's process group (41937), so it died
   *           mid-journal, and its notices waited for the next runner's first round, about 70 s later. A drain
   *           delivers in about ten seconds and then writes receipts for minutes, so the wait covers delivery only.
   * @level    l2 (a real remote, the real CLI; the drain is its real lock and journal row, held here)
   * @consumer every merged-notice recipient of a queue whose runner relaunches
   */
  it("waits for a running notify drain to deliver before it exits for a gitlink move, never for its receipts (42545)", async () => {
    const owedRow = (state: "queued" | "delivered") =>
      ({
        key: "e".repeat(40) + ":recorder",
        state,
        branch: "task/owed",
        targetSha: "d".repeat(40),
        eventId: "e".repeat(40),
        entry: "recorder",
        notice: {
          record: "merged",
          change: "task/owed@" + "d".repeat(40),
          endingId: "e".repeat(40),
          endedAt: new Date().toISOString(),
        },
        queuedAt: new Date().toISOString(),
        ...(state === "delivered" ? { result: "delivered", receipt: "pending" } : {}),
      }) satisfies Parameters<typeof queueCore.appendPendingNotify>[1]
    const w = await gitlinkWorld()
    const submodule = gitIn(join(w.work, "submodule"))
    await submodule(["fetch", "--quiet", "origin"])
    await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
    await w.git(["commit", "--quiet", "-m", "the target records the submodule at b"])
    await w.git(["push", "--quiet", "origin", "main"])
    const relaunchUnder = async (owed: boolean, delivers: boolean, capMs: number) => {
      await submodule(["checkout", "--quiet", w.a])
      queueCore.appendPendingNotify(w.workdir, owedRow(owed ? "queued" : "delivered"))
      const lock = tryAcquireFlock(queueCore.notifyDrainLock(w.workdir), { createParent: true, body: "" })
      expect(lock, "the fixture's drain holds the lock").not.toBeNull()
      const run = capture(w.work)
      const service = w.command(
        w.work,
        run.io,
        { command: "up", intervalSeconds: 0, relaunchWaitCapMs: 60_000, relaunchDrainWaitCapMs: capMs },
        { json: true, workdir: w.workdir },
      )
      await vi.waitFor(() => expect(run.stdout(), run.stderr()).toContain("waiting-for-checkout"), { timeout: 20_000 })
      await submodule(["checkout", "--quiet", w.b])
      let deliveredAt: number | undefined
      if (delivers) {
        // The drain delivers once the runner waits for it, then keeps running (and holding its lock) for its receipts.
        await vi.waitFor(
          async () => {
            const facts = (await readQueueHealth(w.workdir, SERVICE)).facts as
              | { relaunchHandoff?: { step?: string } }
              | undefined
            expect(facts?.relaunchHandoff?.step, run.stderr()).toContain("the notify drain delivers first")
          },
          { timeout: 20_000 },
        )
        deliveredAt = Date.now()
        queueCore.appendPendingNotify(w.workdir, owedRow("delivered"))
      }
      const exit = await service
      const exitedAt = Date.now()
      const drainStillRuns = queueCore.notifyDrainRunning(w.workdir)
      lock?.release()
      expect(exit, run.stderr()).toBe(0)
      expect(records(run).at(-1)).toMatchObject({ exitCode: 0, reason: "gitlink-moved" })
      return { exitedAt, deliveredAt, drainStillRuns, stderr: run.stderr() }
    }

    // Still delivering: the exit comes after the delivery, while the drain still runs for its receipts.
    const delivering = await relaunchUnder(true, true, 30_000)
    expect(delivering.deliveredAt).toBeDefined()
    expect(delivering.exitedAt).toBeGreaterThanOrEqual(delivering.deliveredAt ?? Number.POSITIVE_INFINITY)
    expect(delivering.drainStillRuns).toBe(true)
    expect(delivering.stderr).not.toContain("still owes deliveries")

    // Only receipts left: nothing is waited for.
    const receiptsOnly = await relaunchUnder(false, false, 30_000)
    expect(receiptsOnly.drainStillRuns).toBe(true)
    expect(receiptsOnly.stderr).not.toContain("still owes deliveries")

    // A delivery that outlives the cap: the runner still relaunches, and says that it ended the drain.
    const stuck = await relaunchUnder(true, false, 1_000)
    expect(stuck.drainStillRuns).toBe(true)
    expect(stuck.stderr).toContain("the notify drain still owes deliveries after 1 s; relaunching ends it")
  }, 180_000)

  /**
   * @failure  A DEPENDENCY-ONLY promotion was invisible to the relaunch exit.
   *           The exit armed on the runtime's own gitlink alone, so a landing
   *           that moved only `vendor/bearly` never tripped it: the loop kept
   *           running code whose dependency had already moved under it, and the
   *           supervisor never got the exit-0 relaunch it waits for. Ruling
   *           3(a) makes the exit (and its bounded wait) a vector.
   * @level    l2 (a real remote, two submodules, the real CLI)
   * @consumer hab, whose supervised yrd must actually move onto a promoted landing
   */
  it("exits 0 when only a DECLARED component moved, waiting on the COMPONENT's checkout", async () => {
    const w = await gitlinkVectorWorld()
    // The target records the component's next commit; the runtime's own path is untouched.
    await w.git(["update-index", "--cacheinfo", "160000", w.d, "vendor/bearly"])
    await w.git(["commit", "--quiet", "-m", "target records vendor/bearly at d"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    const stop = new AbortController()
    const service = w.command(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, relaunchWaitCapMs: 50 },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("waiting-for-checkout"), { timeout: 8000 })
      const health = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        facts?: Record<string, unknown>
      }
      // The wait followed the COMPONENT, not the runtime's own path: the whole
      // difference ruling 3(a) makes, and the fact the old exit could not state.
      expect(health.facts?.waitingForCheckout).toBe(w.componentPath)
      expect(health.facts?.waitingTarget).toBe(w.d)
      expect(health.facts?.waitingCheckout).toBe(join(w.work, w.componentPath))
      expect(health.facts?.waitingComponents).toEqual([expect.objectContaining({ path: w.componentPath, target: w.d })])
      // The component's checkout lands; the loop exits 0 for the supervisor.
      const component = gitIn(join(w.work, w.componentPath))
      await component(["fetch", "--quiet", "origin", "main"])
      await component(["checkout", "--quiet", w.d])
      const exit = await service
      expect(exit, run.stdout()).toBe(0)
      const written = records(run)
      expect(written.at(-1)).toMatchObject({
        exitCode: 0,
        gitlink: w.componentPath,
        reason: "gitlink-moved",
        to: w.d,
      })
      // The target really moved the component; the exit reports the world.
      expect((await w.git(["ls-tree", "origin/main", "--", w.componentPath])).trim()).toBe(
        `160000 commit ${w.d}\t${w.componentPath}`,
      )
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /**
   * @failure  Every landing that moved a watched component pin relaunched the runtime, even when the move touched
   *           only that component's tests or docs: about one shared-main landing in four, each costing a round and
   *           its cleanups (#42737). A move that changes nothing the runtime loads now relaunches nothing, and says so.
   * @level    l2 (a declared component, a real remote, the real CLI)
   * @consumer hab, whose supervised yrd stops relaunching on test-only landings
   */
  /** Mint a component commit on the loaded pin with `change`, record it at the target, and return its sha. */
  const recordComponentCommit = async (
    w: GitlinkVectorWorld,
    name: string,
    change: (scratch: string, side: ReturnType<typeof gitIn>) => Promise<void>,
  ): Promise<string> => {
    const checkout = join(w.work, w.componentPath)
    const bare = (await gitIn(checkout)(["remote", "get-url", "origin"])).trim()
    const scratch = join(w.workdir, "..", `bearly-${name}`)
    await w.git(["clone", "--quiet", bare, scratch])
    const side = gitIn(scratch)
    await identity(side)
    await side(["checkout", "--quiet", "-b", name, w.c])
    await change(scratch, side)
    await side(["commit", "--quiet", "-m", name])
    const sha = (await side(["rev-parse", "HEAD"])).trim()
    await side(["push", "--quiet", "origin", name])
    await gitIn(checkout)(["fetch", "--quiet", "origin", name])
    await w.git(["update-index", "--cacheinfo", "160000", sha, w.componentPath])
    await w.git(["commit", "--quiet", "-m", `target records vendor/bearly at ${name}`])
    await w.git(["push", "--quiet", "origin", "main"])
    return sha
  }

  /**
   * @failure  A move that RENAMES a runtime file into tests/ printed only the new, inert name, so the relaunch the
   *           runtime needed was skipped (@cto a231f150). The diff runs with --no-renames: the old path shows too.
   * @level    l2 (a declared component, a real remote, the real CLI)
   * @consumer hab, whose supervised yrd must still relaunch when a loaded file leaves
   */
  it("still waits to relaunch when a DECLARED component renamed a runtime file into tests", async () => {
    const w = await gitlinkVectorWorld()
    await recordComponentCommit(w, "rename-into-tests", async (scratch, side) => {
      mkdirSync(join(scratch, "tests"), { recursive: true })
      await side(["mv", "lib.txt", "tests/lib.txt"])
    })
    const run = capture(w.work)
    const stop = new AbortController()
    const service = w.command(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, relaunchWaitCapMs: 50 },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout(), run.stderr()).toContain("waiting-for-checkout"), { timeout: 8000 })
      expect(run.stderr()).not.toContain("touching only tests or docs")
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  it("does not exit when a DECLARED component moved only its tests", async () => {
    const w = await gitlinkVectorWorld()
    const testsOnly = await recordComponentCommit(w, "tests-only", async (scratch, side) => {
      mkdirSync(join(scratch, "tests"), { recursive: true })
      writeFileSync(join(scratch, "tests", "lib.test.ts"), "// a test only\n")
      await side(["add", "tests/lib.test.ts"])
    })
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    const service = w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        relaunchWaitCapMs: 50,
        afterRound: () => {
          rounds += 1
          if (rounds >= 2) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(rounds, `${run.stderr()}\n${run.stdout()}`).toBeGreaterThanOrEqual(2), {
        timeout: 20_000,
      })
      await service
      expect(
        records(run).some((record) => record.reason === "gitlink-moved"),
        run.stdout(),
      ).toBe(false)
      expect(run.stdout()).not.toContain("waiting-for-checkout")
      expect(run.stderr()).toContain(
        `${w.componentPath} moved ${w.c.slice(0, 12)}..${testsOnly.slice(0, 12)} touching only tests or docs (1 files); not relaunching for it`,
      )
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /**
   * @failure  A mid-wait re-capture re-read only the paths that had already
   *           moved. A newer target that ALSO moved a second declared component
   *           left this wait bound to the first alone, so the loop exited onto a
   *           landing that still held the second component's old copy and burned
   *           a relaunch. The whole vector is re-classified at every capture now
   *           (@cto 27886 ruling 3(a), correction 2).
   * @level    l2 (two declared components, a real remote, the real CLI)
   * @consumer hab, whose supervised yrd must not relaunch onto a half-moved landing
   */
  it("extends the wait when a re-capture newly moves a SECOND declared component", async () => {
    const w = await gitlinkVectorWorld()
    // The first target records the component's next commit; the second is untouched.
    await w.git(["update-index", "--cacheinfo", "160000", w.d, w.componentPath])
    await w.git(["commit", "--quiet", "-m", `target records ${w.componentPath} at d`])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    const stop = new AbortController()
    const service = w.command(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, relaunchWaitCapMs: 60_000 },
      { json: true, workdir: w.workdir },
    )
    try {
      // The first capture binds the wait to the FIRST component alone.
      await vi.waitFor(() => expect(run.stdout()).toContain("waiting-for-checkout"), { timeout: 8000 })
      // A NEWER target also records the second component's next commit. The
      // re-capture must extend the SAME wait to it under the same cap.
      await w.git(["update-index", "--cacheinfo", "160000", w.f, w.secondPath])
      await w.git(["commit", "--quiet", "-m", `target also records ${w.secondPath} at f`])
      await w.git(["push", "--quiet", "origin", "main"])
      await vi.waitFor(() => expect(run.stdout()).toContain(w.secondPath), { timeout: 8000 })
      const health = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        facts?: { waitingComponents?: { path: string }[] }
      }
      expect(
        health.facts?.waitingComponents?.map((component) => component.path).sort(),
        "the re-capture did not extend the wait to the second component",
      ).toEqual([w.componentPath, w.secondPath].sort())
      // BOTH checkouts must land before the one wait ends; then exit 0, both named.
      for (const [path, sha] of [
        [w.componentPath, w.d],
        [w.secondPath, w.f],
      ] as const) {
        const checkout = gitIn(join(w.work, path))
        await checkout(["fetch", "--quiet", "origin", "main"])
        await checkout(["checkout", "--quiet", sha])
      }
      const exit = await service
      expect(exit, run.stdout()).toBe(0)
      expect(records(run).at(-1)).toMatchObject({
        exitCode: 0,
        reason: "gitlink-moved",
        moved: [
          { path: w.componentPath, from: w.c, to: w.d },
          { path: w.secondPath, from: w.e, to: w.f },
        ],
      })
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /**
   * @failure  A dependency the target no longer records was read as a terminal
   *           absence even when the runtime's OWN path moved with it. On a
   *           landing that both moves the runtime and retires a dependency the
   *           old code exited 2 — a terminal the supervisor cannot cure — where
   *           the move itself was the point. It is PART OF THE MOVE now: the new
   *           runtime's own constant governs the dependency, and the wait reads
   *           only the paths the target still records (@cto 27886 ruling 3(a),
   *           correction 3).
   * @level    l2 (a real remote, a real gitlink move and a retired gitlink)
   * @consumer hab, whose supervised yrd must move onto a landing that drops a dependency
   */
  it("treats a retired dependency as PART OF THE MOVE when the own path also moved", async () => {
    const w = await gitlinkVectorWorld()
    // The target moves the runtime's OWN gitlink AND drops the dependency's.
    await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
    await w.git(["update-index", "--force-remove", "--", w.componentPath])
    await w.git(["commit", "--quiet", "-m", `target moves submodule to b and drops ${w.componentPath}`])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    const stop = new AbortController()
    const service = w.command(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, relaunchWaitCapMs: 60_000 },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("waiting-for-checkout"), { timeout: 8000 })
      // ONLY the paths the target still records are awaited: the retired dependency is read no more.
      const health = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        facts?: { waitingComponents?: { path: string }[] }
      }
      expect(
        health.facts?.waitingComponents?.map((component) => component.path),
        "the wait read a retired dependency the target no longer records",
      ).toEqual(["submodule"])
      // The runtime's OWN checkout lands; the wait ends even though the dependency is gone.
      const own = gitIn(join(w.work, "submodule"))
      await own(["fetch", "--quiet", "origin", "main"])
      await own(["checkout", "--quiet", w.b])
      const exit = await service
      expect(exit, run.stdout()).toBe(0)
      expect(records(run).at(-1)).toMatchObject({
        exitCode: 0,
        reason: "gitlink-moved",
        moved: [
          { path: "submodule", from: w.a, to: w.b },
          { path: w.componentPath, from: w.c, to: "absent" },
        ],
      })
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /**
   * @failure  The mirror of the row above: a dependency the target drops while
   *           the runtime's own path is UNCHANGED cannot be a move — no
   *           relaunch would load it. It is terminal, and the message must say
   *           WHAT happened instead of the generic absence (@cto 27886 ruling
   *           3(a), correction 3).
   * @level    l2 (a real remote, a retired gitlink, the real CLI)
   * @consumer the operator reading why a service stopped
   */
  it("ends terminally when the target drops a dependency the unchanged runtime loads", async () => {
    const w = await gitlinkVectorWorld()
    // The target drops the dependency while the runtime's own path is untouched.
    await w.git(["update-index", "--force-remove", "--", w.componentPath])
    await w.git(["commit", "--quiet", "-m", `target drops ${w.componentPath}, submodule unchanged`])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    const exit = await w.command(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, relaunchWaitCapMs: 1000 },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stdout()).toBe(2)
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({
      state: "absent",
      facts: {
        serviceExited: {
          kind: "gitlink-absent",
          detail: expect.stringContaining(`drops ${w.componentPath}, which this unchanged runtime loads`),
        },
      },
    })
  }, 30_000)

  /**
   * @failure  The LOADED pin of a declared component was read from the
   *           superproject's RECORD, so on the mutable undeclared source (24515)
   *           an updater that moved the record before the checkout made this
   *           process claim code it was NOT running: the target equalled the
   *           record, the exit never armed, and the loop kept running the old
   *           dependency silently. The loaded pin is the checkout's HEAD at
   *           module load; a target equal to the record still arms the wait, and
   *           the drift is warned (@cto 27886 ruling 3(a), correction 1).
   * @level    l2 (a record ahead of its checkout, the real CLI)
   * @consumer hab, whose supervised yrd must exit for a promotion it is not yet running
   */
  it("arms on the LOADED checkout when the record is already ahead", async () => {
    const w = await gitlinkVectorWorld({ recordComponentAhead: true })
    const run = capture(w.work)
    const stop = new AbortController()
    const { log, rows } = logRows()
    const service = w.command(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, relaunchWaitCapMs: 60_000 },
      { json: true, log, workdir: w.workdir },
    )
    try {
      // The drift is loud, and names the checkout as the loaded pin.
      await vi.waitFor(() => expect(rows.some((row) => row.message.includes("drifted at module load"))).toBe(true), {
        timeout: 8000,
      })
      expect(rows.some((row) => row.message.includes("the LOADED pin is the checkout"))).toBe(true)
      // The target equals the RECORD (d), yet the loaded checkout is c: the wait arms.
      await vi.waitFor(() => expect(run.stdout()).toContain("waiting-for-checkout"), { timeout: 8000 })
      const health = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        facts?: { waitingForCheckout?: string; waitingTarget?: string }
      }
      expect(health.facts?.waitingForCheckout).toBe(w.componentPath)
      expect(health.facts?.waitingTarget).toBe(w.d)
      // The checkout lands on the record; the wait ends and the loop exits 0.
      const component = gitIn(join(w.work, w.componentPath))
      await component(["fetch", "--quiet", "origin", "main"])
      await component(["checkout", "--quiet", w.d])
      const exit = await service
      expect(exit, run.stdout()).toBe(0)
      expect(records(run).at(-1)).toMatchObject({
        exitCode: 0,
        gitlink: w.componentPath,
        reason: "gitlink-moved",
        to: w.d,
      })
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /**
   * @failure  `primary` was computed ONCE after the entry classify while `moved` was reassigned on every re-capture.
   *           A re-capture that un-moved the head component and moved a different one left the exit, the waiting
   *           facts and the stalled page naming the OLD path — with from == to, since its target pin now equalled
   *           its loaded pin — and with no `moved` list to correct it (@cto 27886 follow-up, bfc715c5).
   * @level    l2 (two declared components, a real remote, the real CLI)
   * @consumer the operator reading which component a relaunch exit names
   */
  it("names the component a re-capture moved, never the one it un-moved", async () => {
    const w = await gitlinkVectorWorld()
    // The entry target moves the FIRST component's gitlink; the second is untouched.
    await w.git(["update-index", "--cacheinfo", "160000", w.d, w.componentPath])
    await w.git(["commit", "--quiet", "-m", `target records ${w.componentPath} at d`])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    const stop = new AbortController()
    const service = w.command(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, relaunchWaitCapMs: 60_000 },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("waiting-for-checkout"), { timeout: 8000 })
      // The re-capture UN-moves the first component (back to what we load) and moves the SECOND.
      await w.git(["update-index", "--cacheinfo", "160000", w.c, w.componentPath])
      await w.git(["update-index", "--cacheinfo", "160000", w.f, w.secondPath])
      await w.git(["commit", "--quiet", "-m", `target un-moves ${w.componentPath} and moves ${w.secondPath}`])
      await w.git(["push", "--quiet", "origin", "main"])
      await vi.waitFor(() => expect(run.stdout()).toContain(w.secondPath), { timeout: 8000 })
      const health = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        facts?: Record<string, unknown>
      }
      expect(health.facts?.waitingForCheckout, "the waiting facts still name the un-moved component").toBe(w.secondPath)
      expect(JSON.stringify(health.facts), "a fact still names the un-moved component").not.toContain(w.componentPath)
      // The second component's checkout lands; the exit names IT, with its real from and to.
      const second = gitIn(join(w.work, w.secondPath))
      await second(["fetch", "--quiet", "origin", "main"])
      await second(["checkout", "--quiet", w.f])
      const exit = await service
      expect(exit, run.stdout()).toBe(0)
      expect(records(run).at(-1)).toEqual({
        exitCode: 0,
        from: w.e,
        gitlink: w.secondPath,
        reason: "gitlink-moved",
        to: w.f,
      })
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /**
   * @failure  THE PRODUCTION CONFIGURATION, and no test had it. Every gitlink
   *           test above runs the queue from the SAME checkout the runtime
   *           lives in — which is what the pre-M8 deployment looked like. M8
   *           moved the queue into its own clone, the old identification asked
   *           whether the runtime sits inside the QUEUE checkout, the answer
   *           became "no" permanently, and the relaunch exit was silently off
   *           in production for a month (@i/10-yrd/24515). The change that
   *           broke it touched neither the function nor any test of it, because
   *           no test described the shape it broke.
   * @level    l2 (two clones of one root, the real CLI, a real gitlink move)
   * @consumer every seat whose landed yrd change is not actually running
   */
  it("exits 0 on a gitlink move when the QUEUE runs from a different clone than the runtime", async () => {
    const w = await gitlinkWorld()
    await submitGitlink(w, "task/gitlink-elsewhere", w.b)
    await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])

    // THE WHOLE POINT: the queue works from its own clone of the same root,
    // while the runtime keeps living in `w.work/submodule`. Superproject and
    // queue checkout are now two different directories, as in production.
    // Beside the world, NOT inside the queue workdir: the run owns that
    // directory and scans it for its own worktrees and journals.
    const queueClone = join(dirname(w.work), "queue-clone")
    await gitIn(dirname(w.work))(["clone", "--quiet", w.work, queueClone])
    await identity(gitIn(queueClone))
    await gitIn(queueClone)(["remote", "set-url", "origin", "https://git-super.test/owned/root.git"])
    await gitIn(queueClone)(["fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*"])
    // The queue borrows submodule objects from its own checkout, so that
    // checkout must carry a store for every gitlink. The refusal names this
    // exact command when it is missing, which is how this line was written.
    await gitIn(queueClone)(["submodule", "update", "--init", "--", "submodule"])

    const run = capture(queueClone)
    const stop = new AbortController()
    let rounds = 0
    const exit = await w.command(
      queueClone,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        // Every round, stuck ones included — a stuck round no longer ends the
        // loop, so without this the test hangs instead of reporting.
        afterHealth: () => {
          rounds += 1
          if (rounds >= 4) stop.abort()
        },
        afterRound: async () => {
          // The runtime's OWN superproject projects the move — which is the
          // tree this process would re-exec out of, and the one the wait must
          // follow. The queue clone advancing says nothing about it.
          await w.git(["fetch", "--quiet", "origin", "main"])
          await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
          await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.b])
        },
      },
      { json: true, workdir: w.workdir },
    )

    // EXIT 0, the allowlisted ending: hab relaunches, and the new pin runs. The
    // old identification returned undefined here and the loop ran on forever.
    const written = records(run)
    // The hang guard, and it is the failure this bead is about: with the exit
    // disarmed the loop runs forever and nothing says why. Four rounds means
    // the gitlink move was never seen.
    expect(rounds, `the loop never exited on the gitlink move; ${run.stdout()}\n${run.stderr()}`).toBeLessThan(4)
    expect(exit, `${run.stdout()}\n${run.stderr()}`).toBe(0)
    expect(written.at(-1)).toEqual({ exitCode: 0, from: w.a, gitlink: "submodule", reason: "gitlink-moved", to: w.b })
    // And the exit was never announced as disarmed.
    expect(run.stderr()).not.toContain("the relaunch exit is off")
  })

  it("finishes a foreign queue round before relaunching on a deployment pin move", async () => {
    const runtime = await gitlinkWorld()
    const target = await world()
    const branch = "task/foreign-queue-change"
    await target.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(target.work, "change.txt"), "foreign queue change\n")
    await target.git(["add", "change.txt"])
    await target.git(["commit", "--quiet", "-m", "change for the foreign queue"])
    const tip = (await target.git(["rev-parse", "HEAD"])).trim()
    await target.git(["checkout", "--quiet", "main"])
    await submit(target.git, "origin", { branch, submitter: "fixture", target: { branch: "main", remote: "origin" } })

    const component = gitIn(join(runtime.work, "submodule"))
    await component(["fetch", "--quiet", "origin", "main"])
    const run = capture(runtime.work)
    const stop = new AbortController()
    let rounds = 0
    const service = runtime.command(
      target.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async (outcome) => {
          rounds += 1
          if (rounds === 1) {
            expect(outcome.merged).toEqual([branch])
            writeFileSync(join(runtime.work, "notes.txt"), "a deployment change with the same runtime pin\n")
            await runtime.git(["add", "notes.txt"])
            await runtime.git(["commit", "--quiet", "-m", "unrelated deployment change"])
            await runtime.git(["push", "--quiet", "origin", "main"])
            return
          }
          if (rounds === 2) {
            await runtime.git(["update-index", "--cacheinfo", "160000", runtime.b, "submodule"])
            await runtime.git(["commit", "--quiet", "-m", "record the next runtime pin before materializing it"])
            await runtime.git(["push", "--quiet", "origin", "main"])
          } else stop.abort()
        },
      },
      {
        env: { ...process.env, YRD_RELAUNCH_SOURCE: runtime.work },
        json: true,
        workdir: target.workdir,
        projectRoot: target.work,
      },
    )

    try {
      await vi.waitFor(
        () =>
          expect(records(run), run.stderr()).toContainEqual(
            expect.objectContaining({ reason: "waiting-for-checkout", to: runtime.b, checkout: runtime.a }),
          ),
        { timeout: 10_000 },
      )
      expect(rounds).toBe(2)
      await component(["checkout", "--quiet", runtime.b])
      expect(await service, run.stderr()).toBe(0)
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }

    const store = createEventStore(target.work, "origin", gitIn(target.work).selection)
    expect((await readStatus(store, "main", branch)).status).toBe("merged")
    await expect(runtime.git(["cat-file", "-t", tip])).rejects.toThrow(/could not get object info|Not a valid object/i)
    expect(records(run).at(-1), run.stderr()).toMatchObject({
      exitCode: 0,
      from: runtime.a,
      gitlink: "submodule",
      reason: "gitlink-moved",
      to: runtime.b,
    })
    expect(rounds).toBe(2)
  }, 30_000)

  it("relaunches a busy foreign queue when the wait since the first newer version is over (47709)", async () => {
    const runtime = await gitlinkWorld()
    const target = await world(true, "train: 1\n")
    for (const branch of ["task/one", "task/two", "task/three"]) await submitPlain(target, branch)
    const component = gitIn(join(runtime.work, "submodule"))
    await identity(component)
    const merged: string[] = []
    const run = capture(target.work)
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true })
    try {
      const exit = await runtime.command(
        target.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (merged.length > 1) vi.setSystemTime(Date.now() + 31 * 60_000)
            writeFileSync(join(runtime.work, "submodule/lib.txt"), `version ${merged.length}\n`)
            await component(["commit", "--quiet", "-am", "a newer version"])
            await runtime.git(["commit", "--quiet", "-am", "run the newer version"])
          },
        },
        { env: { ...process.env, YRD_RELAUNCH_SOURCE: runtime.work }, json: true, workdir: target.workdir },
      )
      expect(exit, run.stderr()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
    expect(records(run).at(-1)).toMatchObject({ reason: "gitlink-moved", from: runtime.a })
    expect(merged).toEqual(["task/one", "task/two"])
  }, 90_000)

  it.each(["missing pin", "unreadable source"] as const)(
    "names a foreign deployment with a %s in health",
    async (mode) => {
      const runtime = await gitlinkWorld()
      const target = await world()
      const projected = join(dirname(runtime.work), "next-launch")
      if (mode === "missing pin") {
        await runtime.git(["worktree", "add", "--quiet", "--detach", projected, "HEAD"])
        const projection = gitIn(projected)
        await projection(["rm", "--quiet", "--cached", "submodule"])
        await projection(["commit", "--quiet", "-m", "deployment without the runtime pin"])
      }

      const run = capture(target.work)
      const stop = new AbortController()
      expect(
        await runtime.command(
          target.work,
          run.io,
          { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
          { env: { ...process.env, YRD_RELAUNCH_SOURCE: projected }, json: true, workdir: target.workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(await readQueueHealth(target.workdir, SERVICE)).toMatchObject({
        facts: {
          relaunchExit: mode === "missing pin" ? "target-records-no-gitlink" : "deployment-source-unreadable",
          relaunchExitWhy: expect.stringContaining(projected),
        },
      })
    },
    30_000,
  )

  // @cto's row, on @i/10-yrd/24515: the wait above used to have no time limit.
  // It never ran in production until the relaunch exit was repaired; now it
  // runs on every vendor/yrd move, and a shared checkout that is detached,
  // drifted or simply not coming would park the delivery service forever with
  // nothing said. The trade — no rounds rather than stale code — is right. The
  // silence was not.
  // @cto's row, on @i/10-yrd/24515: the wait above used to have no time limit.
  // It never ran in production until the relaunch exit was repaired; now it runs
  // on every vendor/yrd move, and a shared checkout that is detached, drifted or
  // simply not coming would park the delivery service forever with nothing said.
  //
  // THE CAP IS AN ALARM, NOT AN ENDING, and the first cut of this test asserted
  // the opposite. Ending on exit 2 would leave the service DOWN (exit 2 is not
  // in relaunchExitCodes) having just written unhealthy+running — the exact pair
  // hab's pre-spawn gate refuses, which is the deadlock measured at 15:31Z on
  // 2026-09-11 and broken only by deleting the document by hand.
  it("pages while it waits for a checkout that never comes, then relaunches when it lands", async () => {
    const w = await gitlinkWorld()
    // The target records b. The runtime's own checkout is left at a and NOBODY
    // projects it: the stalled-updater world, not a lagging one.
    await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
    await w.git(["commit", "--quiet", "-m", "target records b, checkout does not follow"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0

    const service = w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        // Fifty milliseconds stands in for ten minutes. What is under test is
        // that the wait ALARMS and keeps waiting, which does not depend on it.
        relaunchWaitCapMs: 50,
        afterRound: () => {
          rounds += 1
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )

    try {
      // THE PAGE, while the process is still alive. `running` is true and must
      // be: it is what makes this a page rather than a tombstone, and what lets
      // habd respawn later without meeting the admission gate.
      // The poll is on a one-second tick, so a 50ms cap still alarms on the NEXT
      // pass, not instantly. Default waitFor gives up at 1000ms and lands in the
      // race; the cap under test is the alarm, never the tick.
      await vi.waitFor(() => expect(run.stdout()).toContain("relaunch-wait-stalled"), { timeout: 8000 })
      const paged = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        state: string
        verdict: { kind: string }
        error?: { code?: string; cause?: string; resolution?: string[] }
        facts?: Record<string, unknown>
      }
      expect(paged.state).toBe("unhealthy")
      expect(paged.verdict.kind).toBe("running")
      // ITS OWN CODE. A stall is not a stuck round, and borrowing that code
      // brings prose about rounds with it.
      expect(paged.error?.code).toBe("queue-relaunch-stalled")
      // The STABLE key travels as a field and the prose as the cause — separate,
      // so a ladder counting stalls cannot be reset by wording that embeds a
      // moving sha.
      expect(paged.facts?.reasonKey).toBe("relaunch-wait:submodule")
      // And it names the checkout, not merely the fact of waiting: "stuck" that
      // does not say WHICH of the three is behind sends a reader to all three.
      expect(paged.error?.cause).toContain(join(w.work, "submodule"))

      // THE FACTS FROM THE START OF THE WAIT SURVIVE INTO THE PAGE. The first
      // cut of this rebuilt the document and destroyed them, which quietly
      // undid the reason they are written at all: `believableHealthDocument`
      // merges `facts`, so an overdue answer explains itself only if they are
      // still there.
      expect(paged.facts?.waitingForCheckout).toBe("submodule")
      expect(paged.facts?.waitingCheckout).toBe(join(w.work, "submodule"))
      expect(paged.facts?.waitingTarget).toBe(w.b)

      // AND THE ROUND PROSE IS GONE. Three lines of the stuck-round branch are
      // false here — read the round's record, the loop will run the next round
      // by itself, the next runs in N ms — and an operator following a
      // resolution line is how the evening of 2026-09-11 was lost.
      const resolution = (paged.error?.resolution ?? []).join(" ")
      expect(resolution).not.toContain("yrd queue list")
      expect(resolution).not.toContain("next round")
      // It names the source and pin that must meet before relaunch.
      expect(resolution).toContain(`Ensure ${join(w.work, "submodule")} contains submodule@${w.b}`)
      expect(resolution).toContain("No restart, and nothing to delete")
      // AND IT DOES NOT OVER-PROMISE. The page does not clear when the checkout
      // lands — the process exits 0 then and THIS document stays on disk until
      // the relaunched service writes its own, which it does as it starts
      // (24523 F1). I had written the easier, wrong version of that line and
      // @cto caught it.
      expect(resolution).toContain("clears when the relaunched service starts and writes its own document")
      // No prefix: a reader grepping the stuck-round code must not land here.
      expect(paged.error?.cause).not.toContain("yrd-round-stuck")
      expect(paged.facts).not.toHaveProperty("nextRoundInMs")
      // And it has not run a round on the stale code while waiting.
      expect(rounds).toBe(0)

      // THE CURE THE DOCUMENT NAMES, applied: the checkout lands.
      const sub = gitIn(join(w.work, "submodule"))
      await sub(["fetch", "--quiet", "origin", "main"])
      await sub(["checkout", "--quiet", w.b])

      // Exit 0 — the relaunch ending. No `hab up`, no deleting a file.
      expect(await service, `${run.stdout()}\n${run.stderr()}`).toBe(0)
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
    expect(rounds).toBe(0)
    expect(records(run).at(-1)).toEqual({
      exitCode: 0,
      from: w.a,
      gitlink: "submodule",
      reason: "gitlink-moved",
      to: w.b,
    })
  })

  /** @failure A stopped relaunch rechecks row-holding roots instead of leaving them to startup catch-up, or abandons whole retirement of the branch whose environment closed. @level l2 @consumer Hab's supervised Yrd service @testonly none */
  // Five real merge rounds and two immutable Git checkouts took 49 seconds in isolation and exhausted
  // the 60-second fixture watchdog in the vendor run. The individual handoff assertions still allow 8 seconds.
  it("waits for a promoted immutable landing, then exits 0 for Hab to launch it", async () => {
    const w = await gitlinkWorld()
    await w.git(["config", "yrd.workdir", w.workdir])
    await w.git(["config", "worktree.poolRoot", join(dirname(w.work), "environments")])
    const ready = join(w.workdir, "provider-ready")
    const releaseProvider = join(w.workdir, "provider-release")
    const provider = join(w.workdir, "provider.sh")
    writeFileSync(
      provider,
      ['touch "$1"', ...waitingFor('test ! -f "$2"', "promotion provider not released")].join("\n"),
    )
    // Yrd's closer holds the preparation's post-merge attempt: its resolve waits until the stop kills it (29630).
    // The final cleanup exercise needs two separate round endings to coalesce.
    await redeclare(w, "train: 1\n")
    await declareHeldCloser(w, provider, ready, releaseProvider)
    const home = join(dirname(w.work), "work-landings")
    mkdirSync(home)
    const aRoot = (await w.git(["rev-parse", "main"])).trim()
    const aLanding = join(home, aRoot)
    await w.git(["worktree", "add", "--quiet", "--detach", aLanding, aRoot])
    await gitIn(aLanding)(["submodule", "update", "--init", "--quiet", "--", "submodule"])
    const aCli = join(aLanding, "submodule/packages/yrd-cli")
    symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(aCli, "node_modules"), "dir")
    symlinkSync(aLanding, join(home, "current"), "dir")
    const fromLandingA = tracked((await import(join(aCli, "src/queue-core-commands.ts"))).coreQueueCommand)
    const primaryComponent = gitIn(join(w.work, "submodule"))
    await primaryComponent(["fetch", "--quiet", "origin", "main"])
    // This native root-queue fixture publishes B without advancing the primary
    // component's local main. Give the close sequence a real surviving witness;
    // a remote-tracking ref alone does not provide durable component custody.
    const componentPin = `refs/yrd/pins/${w.b}`
    await primaryComponent(["update-ref", componentPin, w.b])
    expect((await primaryComponent(["rev-parse", componentPin])).trim()).toBe(w.b)
    const authors: { branch: string; head: string; path: string; opening: string; gitDir: string }[] = []
    for (let index = 0; index < 3; index += 1) {
      const branch = `task/gitlink-landing-${String(index)}`
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, `job-${String(index)}.txt`), `${branch}\n`)
      await w.git(["add", `job-${String(index)}.txt`])
      if (index === 2) await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
      await w.git(["commit", "--quiet", "-m", `${branch}\n\nCloses: issue-landing-${String(index)}`])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["checkout", "--quiet", "main"])
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", "--bay", `gitlink-landing-${String(index)}`, "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const { path } = JSON.parse(opened.stdout()) as { path: string }
      await gitIn(path)(["checkout", "--quiet", branch])
      await gitIn(path)(["submodule", "update", "--init", "--quiet"])
      const gitDir = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
      const opening = readFileSync(join(gitDir, "yrd-open.json"), "utf8")
      expect(JSON.parse(opening)).toMatchObject({ lifetime: "job", bay: `gitlink-landing-${String(index)}` })
      authors.push({ branch, head, path, gitDir, opening })
      await submit(w.git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
    }
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const prepared = capture(w.work)
    prepared.io.localBranchProtections = async () => ({
      protections: ["preparation retains pending cleanup"],
      evidence: [],
    })
    prepared.io.liveEnvironmentUse = async () =>
      authors.map(({ path }) => ({ path, reason: "preparation retains pending cleanup" }))
    const prepareStop = new AbortController()
    const merged: string[] = []
    expect(
      await queueCommand(
        w.work,
        prepared.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: prepareStop.signal,
          afterRound: async (outcome) => {
            expect(outcome.failed, prepared.stderr()).toEqual([])
            expect(outcome.stuck, prepared.stderr()).toEqual([])
            merged.push(...outcome.merged)
            if (merged.length === 3) {
              await vi.waitFor(() => expect(existsSync(ready), prepared.stderr()).toBe(true), { timeout: 8000 })
              prepareStop.abort()
            }
          },
        },
        // The bare remote, not the clone: the clone's origin is a URL alias and its own main never advances here.
        { json: true, workdir: w.workdir, projectRoot: join(dirname(w.work), "remote.git") },
      ),
      prepared.stderr(),
    ).toBe(0)
    expect(merged.sort()).toEqual(authors.map(({ branch }) => branch).sort())
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    for (const author of authors) {
      expect((await readStatus(store, "main", author.branch)).status).toBe("merged")
      expect(existsSync(author.path), "preparation leaves every recorded environment recoverable").toBe(true)
      expect((await w.git(["rev-parse", `refs/heads/${author.branch}`])).trim()).toBe(author.head)
    }
    writeFileSync(releaseProvider, "go")

    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    let captureStarted = false
    const custodyReads: string[] = []
    let releaseCleanup!: () => void
    let releaseEnvironment: (() => void) | undefined
    let releaseRoundCapture: (() => void) | undefined
    let restoreRoundCapture = () => {}
    const cleanupHeld = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    const realReadStatus = queueCore.readStatus
    const captureRead = vi.spyOn(queueCore, "readStatus").mockImplementation(async (...args) => {
      const state = await realReadStatus(...args)
      if (!captureStarted && args[2] === authors[0]!.branch && state.status === "merged") {
        captureStarted = true
        await cleanupHeld
      }
      return state
    })
    run.io.liveEnvironmentUse = async () => []
    run.io.localBranchProtections = async ({ branch }) => {
      custodyReads.push(branch)
      const author = authors.find((candidate) => candidate.branch === branch)
      return {
        protections: author !== undefined && existsSync(author.path) ? ["native recovery environment remains"] : [],
        evidence: [],
      }
    }
    const service = fromLandingA(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        relaunchWaitCapMs: 50,
        afterRound: () => {
          rounds += 1
        },
      },
      { env: { ...process.env, YRD_RELAUNCH_SOURCE: join(home, "current") }, json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("relaunch-wait-stalled"), { timeout: 8000 })
      await vi.waitFor(() => expect(captureStarted, "capture has begun before environment cleanup").toBe(true), {
        timeout: 8000,
      })
      const paged = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        error?: { cause?: string; resolution?: string[] }
        facts?: { relaunchSource?: { declared: string; resolved?: string } }
      }
      const page = `${paged.error?.cause ?? ""} ${(paged.error?.resolution ?? []).join(" ")}`
      expect(page).toContain(aLanding)
      expect(page).toContain(join(home, "current"))
      expect(page).not.toContain(`Check out submodule@${w.b} in ${join(aLanding, "submodule")}`)
      expect(paged.facts?.relaunchSource).toEqual({ declared: join(home, "current"), resolved: aLanding })
      expect(rounds, "relaunch is detected before a new queue round").toBe(0)

      // A temporarily unreadable declared source keeps the old process alive
      // and says why; it must never fall back to A's immutable checkout.
      renameSync(join(home, "current"), join(home, "current.hold"))
      await vi.waitFor(
        () => expect(records(run).filter((record) => record.reason === "relaunch-wait-stalled")).toHaveLength(2),
        { timeout: 8000 },
      )
      const missingPage = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
        error?: { cause?: string }
      }
      expect(missingPage.error?.cause).toContain("Source read failed")
      expect(missingPage.error?.cause).toContain(join(home, "current"))
      expect(rounds).toBe(0)

      const bRoot = (await w.git(["rev-parse", "origin/main"])).trim()
      const bLanding = join(home, bRoot)
      await w.git(["worktree", "add", "--quiet", "--detach", bLanding, bRoot])
      // hh #27886: B is promoted BEFORE its component checkout is materialized (an empty submodule directory, where
      // Git answers for B itself). Health must describe this check's source, B, not the landing the wait began on,
      // and the wait line must name the checkout that is not there yet and the head it must hold.
      symlinkSync(bLanding, join(home, "current.next"), "dir")
      renameSync(join(home, "current.next"), join(home, "current"))
      const unmaterialized = join(bLanding, "submodule")
      await vi.waitFor(
        () => {
          const waiting = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
            facts?: { waitingSourceResolved?: string; waitingNotMaterialized?: string[] }
          }
          expect(waiting.facts?.waitingSourceResolved).toBe(bLanding)
          expect(waiting.facts?.waitingNotMaterialized).toEqual([`${unmaterialized} (head ${w.b.slice(0, 12)})`])
        },
        { timeout: 8000 },
      )
      expect(
        records(run).some(
          (record) =>
            record.reason === "waiting-for-checkout" &&
            String(record.message).includes(`not materialized yet: ${unmaterialized} (head ${w.b.slice(0, 12)})`),
        ),
        run.stdout(),
      ).toBe(true)
      expect(rounds).toBe(0)
      await gitIn(bLanding)(["submodule", "update", "--init", "--quiet", "--", "submodule"])
      await vi.waitFor(() => expect(records(run).some((record) => record.reason === "gitlink-moved")).toBe(true), {
        timeout: 8000,
      })
      // The target landed but the exit waits for post-merge (held here): health names that step, not the wait.
      await vi.waitFor(
        () => {
          const handing = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
            facts?: { relaunchHandoff?: { step?: string }; waitingSourceResolved?: string }
          }
          expect(handing.facts?.relaunchHandoff?.step).toMatch(/^stopping post-merge/u)
          expect(handing.facts?.waitingSourceResolved).toBeUndefined()
        },
        { timeout: 8000 },
      )
      let exited: number | undefined
      void service.then((code: number) => {
        exited = code
      })
      releaseCleanup()
      // The production failure drained for minutes; eight seconds leaves native
      // fixture Git ample time while still rejecting an unbounded handoff.
      await vi.waitFor(() => expect(exited, "handoff skips stopped row-holding root retirement").toBe(0), {
        timeout: 8000,
      })
      expect(await service, run.stdout()).toBe(0)
      expect(records(run).at(-1)).toEqual({
        exitCode: 0,
        from: w.a,
        gitlink: "submodule",
        reason: "gitlink-moved",
        to: w.b,
      })
      expect(rounds).toBe(0)
      captureRead.mockRestore()
      const inventory = await environmentInventory(w.work, gitIn(w.work), w.workdir)
      for (const author of authors) {
        expect(existsSync(author.path), "a capture-stopped attempt must not begin environment close").toBe(true)
        expect(inventory.rows).toContainEqual(expect.objectContaining({ path: author.path, branch: author.branch }))
        expect(readFileSync(join(author.gitDir, "yrd-open.json"), "utf8")).toBe(author.opening)
        expect((await w.git(["rev-parse", `refs/heads/${author.branch}`])).trim()).toBe(author.head)
      }
      expect(listCloseRequests(w.workdir), "a capture-stopped attempt files no close requests").toEqual([])
      expect(allCleanupRows(w.workdir).filter((row) => row.result === "filed")).toEqual([])
      expect.soft(custodyReads, "a stopped all-row startup must not begin any root retirement").toEqual([])
      const startupRetirement = join(w.workdir, "logs", "post-merge")
      const startupRows = readdirSync(startupRetirement)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readRunLog(startupRetirement, name.slice(0, -".jsonl".length)))
      for (const author of authors) {
        expect
          .soft(
            startupRows.some((row) => row.branch === author.branch && /startup catch-up/i.test(String(row.reason))),
            `skipped row-holding branch ${author.branch} is named for startup catch-up`,
          )
          .toBe(true)
      }
      const skippedStartup = run
        .stderr()
        .split("\n")
        .filter((line) => line.includes("root retirements left to startup catch-up"))
      expect(skippedStartup, "startup-only cleanup reports its skipped roots once").toHaveLength(1)
      expect(skippedStartup[0]).toContain("3 root retirements")
      for (const author of authors) expect(skippedStartup[0]).toContain(author.branch)
      const dropped = prepared
        .stderr()
        .split("\n")
        .filter((line) => /pending.*drop|drop.*pending/i.test(line))
        .join("\n")
      for (const author of authors) {
        expect(dropped, "dropped pending cleanup names its recoverable branches").toContain(author.branch)
      }
      const bCli = join(bLanding, "submodule/packages/yrd-cli")
      symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(bCli, "node_modules"), "dir")
      const fromLandingB = tracked((await import(join(bCli, "src/queue-core-commands.ts"))).coreQueueCommand)
      const successor = capture(w.work)
      // Keep one prior catch-up row so the later startup-capture case still has a row to observe.
      successor.io.liveEnvironmentUse = async () => [{ path: authors[0]!.path, reason: "prior startup catch-up row" }]
      let environmentStarted = false
      const environmentHeld = new Promise<void>((resolve) => {
        releaseEnvironment = resolve
      })
      const successorCustody: string[] = []
      successor.io.localBranchProtections = async ({ branch, retainedCheckout }) => {
        successorCustody.push(branch)
        if (!environmentStarted) {
          environmentStarted = true
          await environmentHeld
        }
        const author = authors.find((candidate) => candidate.branch === branch)
        return {
          protections:
            author !== undefined && existsSync(author.path) && retainedCheckout !== author.path
              ? ["native recovery environment remains"]
              : [],
          evidence: [],
        }
      }
      const successorStop = new AbortController()
      expect(
        await fromLandingB(
          w.work,
          successor.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: successorStop.signal,
            afterRound: async (outcome: QueueRunOutcome) => {
              expect(outcome.merged).toEqual([])
              await vi.waitFor(() => expect(environmentStarted).toBe(true), { timeout: 8000 })
              successorStop.abort()
              releaseEnvironment?.()
            },
          },
          { env: { ...process.env, YRD_RELAUNCH_SOURCE: join(home, "current") }, json: true, workdir: w.workdir },
        ),
        successor.stderr(),
      ).toBe(0)
      const closed = authors.filter(({ path }) => !existsSync(path))
      expect(
        closed.map(({ branch }) => branch),
        `a started attempt spends one consumer close allowance\n${successor.stderr()}`,
      ).toEqual([authors[1]!.branch])
      const remaining = authors.filter(({ path }) => existsSync(path))
      expect(
        remaining.map(({ branch }) => branch),
        "prior catch-up and deferred request rows remain available for startup",
      ).toEqual([authors[0]!.branch, authors[2]!.branch])
      const successorInventory = await environmentInventory(w.work, gitIn(w.work), w.workdir)
      for (const author of closed) {
        expect((await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${author.branch}`])).trim()).toBe("")
      }
      for (const author of remaining) {
        expect(successorInventory.rows).toContainEqual(
          expect.objectContaining({ path: author.path, branch: author.branch }),
        )
        expect(readFileSync(join(author.gitDir, "yrd-open.json"), "utf8")).toBe(author.opening)
        expect((await w.git(["rev-parse", `refs/heads/${author.branch}`])).trim()).toBe(author.head)
      }
      expect
        .soft(
          [...new Set(successorCustody)].sort(),
          "the stopped attempt completes the no-row branch without rechecking the row-holding roots",
        )
        .toEqual(closed.map(({ branch }) => branch).sort())
      const successorRows = readdirSync(startupRetirement)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readRunLog(startupRetirement, name.slice(0, -".jsonl".length)))
      for (const author of remaining) {
        expect
          .soft(
            successorRows.some((row) => row.branch === author.branch && /startup catch-up/i.test(String(row.reason))),
            `remaining branch ${author.branch} stays named and rediscoverable`,
          )
          .toBe(true)
      }
      // This is a real newly merged ROUND, not startup's inventory population.
      const mixed: { branch: string; head: string; path?: string; opening?: string; gitDir?: string }[] = []
      for (const withRow of [false, true]) {
        const branch = `task/stop-mixed-${withRow ? "row" : "no-row"}`
        await w.git(["checkout", "--quiet", "-b", branch, "origin/main"])
        writeFileSync(join(w.work, `${basename(branch)}.txt`), `${branch}\n`)
        await w.git(["add", `${basename(branch)}.txt`])
        await w.git(["commit", "--quiet", "-m", branch])
        const head = (await w.git(["rev-parse", "HEAD"])).trim()
        await w.git(["checkout", "--quiet", "main"])
        if (withRow) {
          const opened = capture(w.work)
          expect(
            await runYrdProcess(
              ["bun", "yrd", "env", "open", "--bay", "stop-mixed-row", "--json", "--expires", "1d"],
              opened.io,
            ),
            opened.stderr(),
          ).toBe(0)
          const { path } = JSON.parse(opened.stdout()) as { path: string }
          await gitIn(path)(["checkout", "--quiet", branch])
          await gitIn(path)(["submodule", "update", "--init", "--quiet"])
          const gitDir = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
          mixed.push({ branch, head, path, gitDir, opening: readFileSync(join(gitDir, "yrd-open.json"), "utf8") })
        } else mixed.push({ branch, head })
        await submit(w.git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
      }
      const noRow = mixed[0]!,
        rowHeld = mixed[1]!
      const rowBefore = await environmentInventory(w.work, gitIn(w.work), w.workdir)
      expect(rowBefore.rows.some((row) => row.branch === noRow.branch)).toBe(false)
      expect(rowBefore.rows).toContainEqual(expect.objectContaining({ path: rowHeld.path, branch: rowHeld.branch }))
      let roundCaptureStarted = false
      let startupCaptureStarted = false
      let releaseStartupCapture!: () => void
      let releaseMixedCapture!: () => void
      const startupHeld = new Promise<void>((resolve) => {
        releaseStartupCapture = resolve
      })
      const roundHeld = new Promise<void>((resolve) => {
        releaseMixedCapture = resolve
      })
      releaseRoundCapture = () => {
        releaseStartupCapture()
        releaseMixedCapture()
      }
      const readRoundStatus = queueCore.readStatus
      const roundRead = vi.spyOn(queueCore, "readStatus").mockImplementation(async (...args) => {
        const state = await readRoundStatus(...args)
        if (!startupCaptureStarted && args[2] === remaining[0]!.branch && state.status === "merged") {
          startupCaptureStarted = true
          await startupHeld
        }
        if (!roundCaptureStarted && args[2] === noRow.branch && state.status === "merged") {
          roundCaptureStarted = true
          await roundHeld
        }
        return state
      })
      restoreRoundCapture = () => roundRead.mockRestore()
      const mixedRun = capture(w.work)
      mixedRun.io.liveEnvironmentUse = async () => [
        ...remaining.map(({ path }) => ({ path, reason: "prior recovery row" })),
        { path: rowHeld.path!, reason: "mixed round recovery row" },
      ]
      const mixedCustody: string[] = []
      mixedRun.io.localBranchProtections = async ({ branch }) => {
        mixedCustody.push(branch)
        return { protections: branch === noRow.branch ? [] : ["native recovery environment remains"], evidence: [] }
      }
      const mixedStop = new AbortController()
      const mixedRounds: QueueRunOutcome[] = []
      const mixedMerged = new Set<string>()
      const mixedService = fromLandingB(
        w.work,
        mixedRun.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: mixedStop.signal,
          afterRound: async (outcome: QueueRunOutcome) => {
            if (!outcome.merged.some((branch) => mixed.some((item) => item.branch === branch))) return
            mixedRounds.push(outcome)
            for (const branch of outcome.merged) mixedMerged.add(branch)
            if (!mixed.every(({ branch }) => mixedMerged.has(branch))) return
            try {
              expect(startupCaptureStarted, "startup capture holds cleanup while both real rounds merge").toBe(true)
              releaseStartupCapture()
              await vi.waitFor(
                () => expect(roundCaptureStarted, "the coalesced round attempt reaches capture").toBe(true),
                { timeout: 8000 },
              )
            } finally {
              mixedStop.abort()
              releaseRoundCapture?.()
            }
          },
        },
        { env: { ...process.env, YRD_RELAUNCH_SOURCE: join(home, "current") }, json: true, workdir: w.workdir },
      )
      expect(await mixedService, mixedRun.stderr()).toBe(0)
      expect(mixedMerged, "both native submissions merged in actual queue rounds").toEqual(
        new Set(mixed.map(({ branch }) => branch)),
      )
      expect(mixedRounds).toHaveLength(2)
      const mixedAttempts = readdirSync(join(w.workdir, "post-merge"))
        .filter((name) => name.endsWith(".json"))
        .map(
          (name) =>
            JSON.parse(readFileSync(join(w.workdir, "post-merge", name), "utf8")) as { merged: readonly string[] },
        )
      expect(
        // Provider progress is independent of the held cleanup; the rounds may settle in separate attempts.
        mixed.every(({ branch }) => mixedAttempts.some((attempt) => attempt.merged.includes(branch))),
        "provider attempts cover both actual merges",
      ).toBe(true)
      const roundCleanupHeaders = readdirSync(startupRetirement)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readRunLog(startupRetirement, name.slice(0, -".jsonl".length)))
      expect(
        roundCleanupHeaders.some((entry) => entry.kind === "observation" && entry.queueRun === mixedRounds.at(-1)!.run),
        "cleanup names the newest actual queue run",
      ).toBe(true)
      roundRead.mockRestore()
      expect(
        (await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${noRow.branch}`])).trim(),
        "the no-row merged branch retires whole after stop",
      ).toBe("")
      expect(existsSync(rowHeld.path!), "the row-holding round branch stays recoverable").toBe(true)
      expect(readFileSync(join(rowHeld.gitDir!, "yrd-open.json"), "utf8")).toBe(rowHeld.opening)
      expect((await w.git(["rev-parse", `refs/heads/${rowHeld.branch}`])).trim()).toBe(rowHeld.head)
      expect
        .soft(
          mixedCustody.filter((branch) => branch === rowHeld.branch),
          "the actual stopped ROUND skips row-holding native root retirement",
        )
        .toEqual([])
      const mixedJournalRows = readdirSync(startupRetirement)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readRunLog(startupRetirement, name.slice(0, -".jsonl".length)))
      expect
        .soft(
          mixedJournalRows.some(
            (entry) => entry.branch === rowHeld.branch && /startup catch-up/i.test(String(entry.reason)),
          ),
          "actual round skip names its recoverable branch",
        )
        .toBe(true)
      const recovered = capture(w.work)
      recovered.io.liveEnvironmentUse = async () =>
        remaining.map(({ path }) => ({ path, reason: "prior recovery row" }))
      recovered.io.localBranchProtections = async ({ branch, retainedCheckout }) => ({
        protections: remaining.some((author) => author.branch === branch && retainedCheckout !== author.path)
          ? ["prior recovery row"]
          : [],
        evidence: [],
      })
      const recoverStop = new AbortController()
      expect(
        await fromLandingB(
          w.work,
          recovered.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: recoverStop.signal,
            afterRound: async (outcome: QueueRunOutcome) => {
              expect(outcome.merged).toEqual([])
              await vi.waitFor(
                () =>
                  expect(
                    existsSync(rowHeld.path!),
                    "successor re-derives and closes the mixed round's retained row",
                  ).toBe(false),
                { timeout: 8000 },
              )
              recoverStop.abort()
            },
          },
          { env: { ...process.env, YRD_RELAUNCH_SOURCE: join(home, "current") }, json: true, workdir: w.workdir },
        ),
        recovered.stderr(),
      ).toBe(0)
      expect((await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${rowHeld.branch}`])).trim()).toBe("")
    } finally {
      releaseCleanup()
      releaseEnvironment?.()
      releaseRoundCapture?.()
      restoreRoundCapture()
      captureRead.mockRestore()
      stop.abort()
      await service.catch(() => undefined)
      census.mockRestore()
    }
  }, 120_000)

  /** @failure A broken declared next-launch source silently selected the old mutable checkout at startup. @level l2 @consumer Hab's supervised Yrd service */
  it("reports an unreadable declared relaunch source at startup while rounds still run", async () => {
    const w = await gitlinkWorld()
    const source = join(dirname(w.work), "missing-current")
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    const exit = await w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: () => {
          rounds += 1
          stop.abort()
        },
      },
      { env: { ...process.env, YRD_RELAUNCH_SOURCE: source }, json: true, workdir: w.workdir },
    )
    expect(exit).toBe(0)
    expect(rounds).toBe(1)
    expect(run.stderr()).toContain(`relaunch source "${source}" cannot be read at start`)
    const document = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as {
      facts?: { relaunchSource?: { declared: string; error?: string } }
    }
    expect(document.facts?.relaunchSource?.declared).toBe(source)
    expect(document.facts?.relaunchSource?.error).toContain("ENOENT")
  })

  it.each(["stop", "project", "already projected"])("runs no stale round during checkout lag (%s)", async (ending) => {
    const w = await gitlinkWorld()
    // T1 includes the submodule checkout poll. Watching only queue outcomes
    // left its separate gitIn call free to lose the executable and environment.
    const selected = await installSelectedGit(w.work)
    // The recorded target moves first; the process still loads a from its checkout.
    await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
    await w.git(["commit", "--quiet", "-m", "target records b before local projection"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    const stop = new AbortController()
    const { log, rows } = logRows()
    let rounds = 0
    const project = async () => {
      const sub = gitIn(join(w.work, "submodule"))
      await sub(["fetch", "--quiet", "origin", "main"])
      await sub(["checkout", "--quiet", w.b])
    }
    // The module is already imported at a. Moving disk HEAD before up must not
    // re-label its cached code as b.
    if (ending === "already projected") await project()
    const service = w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: () => {
          rounds += 1
          stop.abort()
        },
      },
      {
        env: { ...process.env, YRD_SELECTED_TEST_MARKER: "reload-poll" },
        json: true,
        log,
        workdir: w.workdir,
      },
    )
    try {
      if (ending !== "already projected") {
        await vi.waitFor(() => expect(run.stdout()).toContain("waiting for checkout"), { timeout: 20_000 })
        expect(rounds).toBe(0)
        if (ending === "stop") stop.abort()
        else await project()
      }
      expect(await service).toBe(0)
    } finally {
      stop.abort()
      await service
    }
    expect(rounds).toBe(0)
    const checkoutReads = selected
      .readCalls()
      .filter(
        (call) =>
          call.cwd === join(w.work, "submodule") && call.args.join(" ") === "rev-parse --show-toplevel HEAD^{commit}",
      )
    expect(checkoutReads.length).toBeGreaterThan(0)
    expect(checkoutReads.every((call) => call.marker === "reload-poll")).toBe(true)
    expect(rows.some((row) => row.message.startsWith("the gitlink exit is off"))).toBe(false)
    expect(run.stdout()).toContain(w.a)
    expect(run.stdout()).toContain(w.b)
    if (ending !== "stop") {
      expect(records(run).at(-1)).toEqual({
        exitCode: 0,
        from: w.a,
        gitlink: "submodule",
        reason: "gitlink-moved",
        to: w.b,
      })
    }
  })

  it("refuses an embedded runtime whose source identity could not be read", async () => {
    const w = await gitlinkWorld(true)
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    await expect(
      w.command(
        w.work,
        run.io,
        {
          command: "up",
          stop: stop.signal,
          afterRound: () => {
            rounds += 1
            stop.abort()
          },
        },
        { json: true, workdir: w.workdir },
      ),
    ).rejects.toThrow("cannot identify embedded runtime")
    expect(rounds).toBe(0)
  })

  /**
   * CHANGED BY @i/10-yrd/24515, and the change is the bead. This asserted that
   * the exit is off because the runtime is not inside the QUEUE checkout —
   * which is the predicate that had been silently disarming the relaunch in
   * production for a month. It is no longer the question.
   *
   * The runtime is now identified by its own superproject, so in this world the
   * exit is off for an honest reason instead: the temporary target records no
   * gitlink at the path this runtime occupies. Same outcome, different
   * question, and the reason is one a person can act on.
   */
  it("a runtime whose target records no gitlink runs normally and says so LOUDLY", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    const { log, rows } = logRows()

    const exit = await queueCommand(
      w.work,
      run.io,
      { afterRound: () => stop.abort(), command: "up", intervalSeconds: 0, stop: stop.signal },
      { json: true, log, workdir: w.workdir },
    )

    expect(exit, run.stdout()).toBe(0)
    expect(records(run)).toHaveLength(1)
    // WARN, NOT INFO. The old line was an INFO that @cto could not find in
    // hab's session files at all, which is how a capability that had switched
    // itself off went a month without anyone noticing.
    const off = rows.filter((row) => row.message.startsWith("the relaunch exit is off"))
    expect(off, JSON.stringify(rows)).toHaveLength(1)
    expect(off[0]?.level).toBe("warn")
    // Inside hh a superproject records this runtime, so the captured target is what lacks the gitlink; a
    // standalone clone has no superproject at all, and the line says that instead.
    const yrdRoot = resolve(import.meta.dirname, "../../..")
    const superproject = execFileSync("git", ["-C", yrdRoot, "rev-parse", "--show-superproject-working-tree"], {
      encoding: "utf8",
    }).trim()
    expect(off[0]?.message).toContain(superproject === "" ? "no superproject records" : "records no gitlink")
    // And it reaches stderr too, so a person watching the service sees it
    // without a log level set.
    expect(run.stderr()).toContain("the relaunch exit is off")
  })
})
