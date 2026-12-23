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
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { basename, dirname, join, relative, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { tryAcquireFlock } from "@bearly/flock"
import * as gitomic from "gitomic"
import * as removely from "removely"
import * as gitSuperWorktree from "git-super/worktree"
import { openEvents } from "gitomic/events"
import {
  appendChangeEvent,
  changeInput,
  createEventQueue,
  createEventStore,
  createLocalEventStore,
  changesRef,
  formatRunnerClaim,
  parseRunnerClaim,
  parseQueueHealthDocument,
  pauseRef,
  queueRef,
  runnerRef,
  roundBoundMs,
  QUEUE_HEALTH_DOCUMENT,
  queueHealthExitCode,
  readConfig,
  readEventQueue,
  readEventOps,
  readRemoteCommit,
  readRunLog,
  readBranchHistory,
  readStatus,
  ROUND_LOCK,
  runId,
  runIndexRef,
  setBranchIgnored,
  submit,
  selectionFor,
  trailer,
  watchRows,
  writeQueueEvent,
  writeQueueOverride,
  writeFixesMainMark,
  writeQueueIntent,
  queueWakeMark,
  stageQueueIntent,
  readQueueIntent,
  listQueueIntents,
  requestIntentDirectory,
  readLegacyWithdrawIntent,
  type Git,
  type QueueHealthDocument,
  type QueueRunOutcome,
  type GitRunner,
} from "@yrd/queue-core"
import * as queueCore from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { createLogger, type ConditionalLogger, type Event } from "loggily"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY, useFixtureService } from "./support/yrd-entry.ts"
import { coreQueueCommand, endingCode } from "../src/queue-core-commands.ts"
import { environmentInventory } from "../src/env-commands.ts"
import {
  closeRequestFile,
  listCloseRequests,
  readCloseRequest,
  stageCloseRequest,
  writeCloseRequest,
  writeReleaseRequest,
} from "../src/env-close-requests.ts"
import { workdirOf } from "../src/workdir.ts"
import { changesSuffix } from "../src/watch-list.tsx"
import { readQueueHealth, SERVICE } from "../src/queue-health.ts"
import { readRunnerFacts } from "../src/watch-runner.ts"
import { resolveQueueLocation } from "../src/queue-location.ts"
import { transientPushRetry } from "../../yrd-queue-core/src/transient-push.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"
import type { WatchSource } from "../src/watch-pane.tsx"
import { installSelectedGit } from "./support/selected-git.ts"
import { fillStatusStore } from "./support/status-store.ts"

// A mutable facade, so a test can catch each health document at the rename
// that publishes it. Every call passes through to the real filesystem.
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()) }))
vi.mock("removely", async (original) => ({ ...(await original<typeof import("removely")>()) }))
vi.mock("git-super/worktree", async (original) => ({ ...(await original<typeof import("git-super/worktree")>()) }))
vi.mock("@yrd/queue-core", async (original) => ({ ...(await original<typeof import("@yrd/queue-core")>()) }))

// A submodule at a local path: git refuses file transport for submodule clones
// unless every git in the chain is told. Every git runner below and the
// queue's own git children read this process's environment when they are
// made, so it is said here, first.
process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const roots: string[] = []

// The native close's admission reads removely's process census (28120). Host process churn is not these rows'
// subject: a same-UID process mid-exit reads unreadable and keeps the close on a busy host (28126). Every row
// injects an idle host, no rows and complete coverage; a row that needs a holder mocks inspectProcessCwds.
let idleCensus: removely.ProcessCensus<"same-uid"> | undefined
beforeAll(async () => {
  if (process.platform !== "linux") return
  const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
  idleCensus = { ...observed, rows: [], coverage: { ...observed.coverage, complete: true, unreadable: [] } }
})
beforeEach(() => {
  if (idleCensus !== undefined) vi.spyOn(removely, "inspectProcessCensus").mockResolvedValue(idleCensus)
})
/** Every queue command a test started, so cleanup can stop it even when the test timed out first (31335). */
const live: { stop: AbortController; done: Promise<unknown> }[] = []

/**
 * A queue command for this file: every run is registered with a stop cleanup owns. A service run's own `stop` is
 * joined with it, so cleanup can end a loop whose test timed out before the test could; a one-shot command just
 * settles. Call sites use `queueCommand`, or `tracked` around a copy imported from another checkout, never a bare
 * `coreQueueCommand`, so a new test cannot leave a loop unregistered.
 */
function tracked(command: typeof coreQueueCommand): typeof coreQueueCommand {
  return (repo, io, request, options) => {
    const own = new AbortController()
    const joined =
      "stop" in request && request.stop !== undefined
        ? ({ ...request, stop: AbortSignal.any([request.stop, own.signal]) } as typeof request)
        : request
    const done = command(repo, io, joined, options)
    live.push({ stop: own, done })
    return done
  }
}
const queueCommand = tracked(coreQueueCommand)

/** How long cleanup waits for aborted runs to finish before leaving their roots for the suite's end. */
const SERVICE_STOP_GRACE_MS = 5_000
/** Roots, and the runs that still held them, left for the suite's end. */
const deferred: { roots: string[]; runs: Promise<unknown>[] }[] = []

/** Abort runs, then wait for all of them together, bounded by the grace; true when every run settled. */
async function stopRuns(runs: readonly { stop: AbortController; done: Promise<unknown> }[]): Promise<boolean> {
  if (runs.length === 0) return true
  for (const { stop } of runs) stop.abort()
  let timer: ReturnType<typeof setTimeout> | undefined
  const settled = await Promise.race([
    Promise.all(runs.map(({ done }) => done.catch(() => undefined))).then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), SERVICE_STOP_GRACE_MS)
    }),
  ])
  clearTimeout(timer)
  return settled
}

/**
 * Release each test's Git fixtures instead of accumulating one suite-sized cleanup hook. A test that timed out never
 * stopped its loop, so stop every run first and delete the roots only once all have settled; roots a run still holds
 * after the grace are deleted at the suite's end instead of under a live writer.
 */
async function releaseFixtures(): Promise<void> {
  const runs = live.splice(0)
  const released = roots.splice(0)
  if (await stopRuns(runs)) {
    for (const root of released) rmSync(root, { force: true, recursive: true })
    return
  }
  deferred.push({ roots: released, runs: runs.map(({ done }) => done) })
}

afterEach(async () => {
  await releaseFixtures()
  vi.unstubAllEnvs()
  if (idleCensus !== undefined) vi.mocked(removely.inspectProcessCensus).mockRestore()
})
afterAll(async () => {
  // These runs were aborted at their test's end; give them one more grace before their roots go.
  for (const { roots: held, runs } of deferred.splice(0)) {
    await stopRuns(runs.map((done) => ({ stop: new AbortController(), done })))
    for (const root of held) rmSync(root, { force: true, recursive: true })
  }
})

// A selected event change must keep the watch open through every working phase.
describe("event watch selector endings", () => {
  it("waits through working phases and reports each ending", () => {
    for (const phase of ["queued", "verifying", "checking", "merging"] as const) {
      expect(endingCode([phase])).toBeUndefined()
    }
    expect(endingCode(["merged"])).toBe(0)
    expect(endingCode(["failed"])).toBe(1)
    expect(endingCode(["cancelled"])).toBe(1)
    expect(endingCode(["stuck"])).toBe(2)
    expect(endingCode(["merged", "checking"])).toBeUndefined()
  })
})
// Resolve the queue's declared dependency; the CLI need not install a second copy.
const queueCoreEntry = Bun.resolveSync("@yrd/queue-core", import.meta.dirname)
const gitSuperBin = resolve(Bun.resolveSync("git-super", dirname(queueCoreEntry)), "../../bin")

type Capture = Readonly<{ io: YrdCliIO; stdout(): string; stderr(): string }>

function capture(cwd: string): Capture {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      localBranchProtections: null,
      cwd,
      color: false,
      stdout(text) {
        stdout += text
      },
      stderr(text) {
        stderr += text
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

/** The JSON records the command wrote, one per line. */
function records(run: Capture): readonly Record<string, unknown>[] {
  return run
    .stdout()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

type ExecutionDocument<T> = { local: true; value: T } | { local: false; why: string }

/** The local execution read, narrowed the way a reader must before using it (#28522). */
function localExecution<T>(execution: ExecutionDocument<T>): T {
  if (execution.local !== true) throw new Error(execution.why)
  return execution.value
}

/** Every environment-cleanup observation row under one fixture root, wherever its run log landed. */
function allCleanupRows(root: string, depth = 0): readonly Record<string, unknown>[] {
  if (depth > 12) return []
  const rows: Record<string, unknown>[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) rows.push(...allCleanupRows(path, depth + 1))
    else if (entry.name.endsWith(".jsonl")) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.startsWith("{")) continue
        const row = JSON.parse(line) as Record<string, unknown>
        if (row.scope === "environment-cleanup") rows.push(row)
      }
    }
  }
  return rows
}

/** The rows that carry the service's own CWD census receipt. */
function cleanupRows(root: string): readonly Record<string, unknown>[] {
  return allCleanupRows(root).filter((row) => row.census !== undefined)
}

/** Observe the asynchronous round cleanup before a fixture stops its service. */
async function waitForEnvironmentCleanup(workdir: string, run: string): Promise<void> {
  await vi.waitFor(
    () => {
      const dir = join(workdir, "logs", "post-merge")
      // 30105: one housekeeping journal per service start. Attribution is
      // POSITIONAL: a round's rows follow its own `observation` marker, and
      // every row carries the journal's id rather than the queue run's.
      const rows = (existsSync(dir) ? readdirSync(dir) : [])
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readRunLog(dir, name.slice(0, -".jsonl".length)))
      const marker = rows.findIndex((row) => row.kind === "observation" && row.queueRun === run)
      const nextMarker = rows.findIndex(
        (row, index) => index > marker && row.kind === "observation" && typeof row.queueRun === "string",
      )
      const own = rows.slice(marker + 1, nextMarker === -1 ? undefined : nextMarker)
      expect(
        marker >= 0 && own.some((row) => row.registry !== undefined && typeof row.remaining === "number"),
        `completed cleanup after the marker for queue run ${run}`,
      ).toBe(true)
    },
    { timeout: 30_000 },
  )
}

/** Exercise retirement rules after the independently tested opening grace. */
async function ageOpening(path: string): Promise<void> {
  const gitDir = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
  const recordPath = join(gitDir, "yrd-open.json")
  const opening = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>
  writeFileSync(
    recordPath,
    JSON.stringify({
      ...opening,
      at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      // A bay opened with --expires is held by the clock until its instant; aging it past its grace must
      // age that permission too, or the keep-rule would hold a bay these rounds mean to be eligible.
      ...(opening.expiresAt === undefined ? {} : { expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
    }),
  )
}

/** A logger that keeps every row it is handed, so a test can read what the service said and at what level. */
function logRows(): Readonly<{
  log: ConditionalLogger
  rows: readonly Readonly<{ level: string; message: string }>[]
}> {
  const rows: Readonly<{ level: string; message: string }>[] = []
  const log = createLogger("test", [
    { level: "info" },
    {
      write: (entry: Event) => {
        if (entry.kind === "log") rows.push({ level: entry.level, message: entry.message })
      },
    },
  ])
  return { log, rows }
}

const DECLARATION = "{}\n"

/**
 * How many 0.05 s turns a fixture shell waits to be released before it gives up
 * and exits: 120 s, above this file's longest test timeout (60 s). A fixture
 * that waits without a bound outlives the run whenever the test dies before
 * releasing it, and that leak is what km-infra's test-fixture-process-leaks
 * guard reads; a bound under the timeout would cut a legitimate wait short
 * instead.
 */
const FIXTURE_WAIT_TURNS = 2400

/** The lines of a fixture's bounded wait: turn until `test` stops holding, then give up loudly. */
function waitingFor(test: string, why: string): readonly string[] {
  return [
    "turns=0",
    `while ${test}; do`,
    "  turns=$((turns + 1))",
    `  if [ "$turns" -gt ${String(FIXTURE_WAIT_TURNS)} ]; then`,
    `    echo "${why}" >&2`,
    "    exit 1",
    "  fi",
    "  sleep 0.05",
    "done",
  ]
}

async function identity(git: Git): Promise<void> {
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
}

type World = Readonly<{
  git: Git
  /** The clone the service runs in, on `main`. */
  work: string
  /** Where the queue writes; under the world, so nothing lands elsewhere. */
  workdir: string
}>

/** A bare remote whose `main` declares the queue, and a clone of it. */
async function world(eventQueue = true, declaration = DECLARATION): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-up-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await identity(git)
  // Kept environments must not collide across independent fixture worlds.
  await git(["config", "worktree.poolRoot", join(root, "worktrees")])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), declaration)
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  if (eventQueue) {
    const target = (await git(["rev-parse", "HEAD"])).trim()
    const config = await readConfig(git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture target lost its declaration")
    await createEventQueue(createEventStore(work, "origin", git.selection), "main", target, config, new Date())
  }
  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  return { git, work, workdir }
}

/** @failure A local request needs a queue consumer; the old synchronous submit tests cannot prove intake.
 * hh #41036 (@cto 2c18e11f): the refusal reaches an entry on failed alone, once an entry on both, and never one on neither.
 * @level l2 @consumer queue-run local intake and crash recovery
 */
it("consumes a staged local submit before picking and archives a named source refusal", async () => {
  const entry = (name: string, on: string) =>
    `  - ${name}:\n      on: [${on}]\n      run: cat >> "$YRD_TEST_NOTICES.${name}"\n`
  const w = await world(
    true,
    `notify:\n${entry("both", "submit-refused, failed")}${entry("failedonly", "failed")}${entry("neither", "merged")}`,
  )
  const notices = join(dirname(w.work), "notifications.jsonl")
  const authorPath = join(dirname(w.work), "author")
  await w.git(["clone", "--quiet", w.work, authorPath])
  const author = gitIn(authorPath)
  await identity(author)
  await author(["checkout", "--quiet", "-b", "task/local-request"])
  writeFileSync(join(authorPath, "local.txt"), "authored locally\n")
  await author(["add", "local.txt"])
  await author(["commit", "--quiet", "-m", "local submission"])
  const head = (await author(["rev-parse", "HEAD"])).trim()
  const input = {
    intent: "submit" as const,
    queue: "main",
    branch: "task/local-request",
    head,
    authorPath,
    submitter: "@dev/2",
    uid: process.getuid!(),
    at: new Date().toISOString(),
  }
  const filed = writeQueueIntent(w.workdir, input)
  stageQueueIntent(filed.file)
  const missing = writeQueueIntent(w.workdir, { ...input, branch: "task/gone", authorPath: join(authorPath, "gone") })
  const run = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      run.io,
      { command: "run" },
      { workdir: w.workdir, populateReference: true, env: { ...process.env, YRD_TEST_NOTICES: notices } },
    ),
    run.stderr(),
  ).toBe(0)
  expect(listQueueIntents(w.workdir)).toEqual([])
  expect(readQueueIntent(join(dirname(filed.file), ".settled", basename(filed.file)))).toMatchObject({
    intent: "submit",
    outcome: { kind: "submitted", head },
  })
  expect(readQueueIntent(join(dirname(missing.file), ".settled", basename(missing.file)))).toMatchObject({
    intent: "submit",
    outcome: { kind: "refused", reason: expect.stringContaining("not found at") },
  })
  expect(run.stderr()).toContain("task/gone")
  const heard = (name: string) =>
    (existsSync(`${notices}.${name}`) ? readFileSync(`${notices}.${name}`, "utf8").trim().split("\n") : [])
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { record: string })
      .filter((notice) => notice.record === "submit-refused")
  expect(heard("neither")).toEqual([])
  expect(heard("failedonly")).toHaveLength(1)
  const notifications = heard("both")
  expect(notifications).toEqual([
    expect.objectContaining({
      record: "submit-refused",
      change: `task/gone@${head}`,
      submitter: input.submitter,
      endingId: expect.stringContaining(basename(missing.file, ".json")),
      reason: expect.stringContaining("not found at"),
    }),
  ])
  expect((await w.git(["for-each-ref", "--format=%(refname)", changesRef("main", "task/gone")])).trim()).toBe("")
  const state = await readStatus(createEventStore(w.work, "origin", selectionFor(w.git)), "main", input.branch)
  expect(state.status).toBe("merged")
  expect((await author(["rev-parse", `refs/heads/${input.branch}`])).trim()).toBe(head)
})

it.each([
  ["the oldest request", undefined, "task/one", "task/two"],
  ["the marked request", "task/two", "task/two", "task/one"],
])("takes in every standing request in one round, %s first", async (_, marked, first, second) => {
  const w = await world()
  const authorPath = join(dirname(w.work), "author")
  await w.git(["clone", "--quiet", w.work, authorPath])
  const author = gitIn(authorPath)
  await identity(author)
  for (const [i, branch] of ["task/one", "task/two"].entries()) {
    await author(["checkout", "--quiet", "-b", branch, "origin/main"])
    writeFileSync(join(authorPath, `${String(i)}.txt`), "x\n")
    await author(["add", "."])
    await author(["commit", "--quiet", "-m", branch])
    const head = (await author(["rev-parse", "HEAD"])).trim()
    const at = new Date(Date.now() + i * 1000).toISOString()
    const uid = process.getuid!()
    writeQueueIntent(w.workdir, {
      intent: "submit",
      queue: "main",
      branch,
      head,
      authorPath,
      submitter: "@dev/2",
      uid,
      at,
    })
    if (branch === marked) {
      const mark = { kind: "fixes-main", queue: "main", branch, head, cures: "a live fault", by: "@dev/2", at } as const
      writeFixesMainMark(w.workdir, mark)
    }
  }
  const store = createEventStore(w.work, "origin", selectionFor(w.git))
  const round = async () => {
    const run = capture(w.work)
    expect(
      await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir, populateReference: true }),
      run.stderr(),
    ).toBe(0)
    return run.stderr()
  }
  const said = await round()
  const takenIn = said
    .split("\n")
    .filter((line) => line.startsWith("yrd: queued "))
    .map((line) => line.split(" ")[2])
  expect(takenIn).toEqual([first, second])
  expect((await readStatus(store, "main", first)).status).toBe("merged")
  expect((await readStatus(store, "main", second)).status).toBe("merged")
  await w.git(["fetch", "--quiet", "origin", "+refs/*:refs/seen/*"])
  const opened = await w.git(["log", "--format=%B", "--glob=refs/seen/*"])
  expect(opened).toContain('Submitter-Provenance: {"name":"@dev/2","source":"explicit"}')
  expect(listQueueIntents(w.workdir)).toEqual([])
})

/** @failure A local submit left in a non-owned queue workdir aborts every ordinary round.
 * @level l2 @consumer queue-run request intake
 * The owned-clone intake journey never exercises the refusal before the per-request handler.
 */
it("settles a local submit refused by a non-owned checkout and completes the queue round", async () => {
  const w = await world()
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const filed = writeQueueIntent(w.workdir, {
    intent: "submit",
    queue: "main",
    branch: "task/foreign-request",
    head,
    authorPath: w.work,
    submitter: "@dev/2",
    uid: process.getuid!(),
    at: new Date().toISOString(),
  })
  const run = capture(w.work)
  expect(await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir }), run.stderr()).toBe(0)
  expect(listQueueIntents(w.workdir)).toEqual([])
  expect(readQueueIntent(join(dirname(filed.file), ".settled", basename(filed.file)))).toMatchObject({
    outcome: { kind: "refused", reason: expect.stringContaining("needs the queue-owned clone") },
  })
  expect(run.stderr()).toContain("task/foreign-request")
  expect((await w.git(["rev-parse", "HEAD"])).trim()).toBe(head)
})

/** One committed task branch off main in the world's checkout, submitted to the queue; answers its head. */
async function submitTask(w: World, branch: string, file: string): Promise<string> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  writeFileSync(join(w.work, file), `${file}\n`)
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", file])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  const submitted = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      submitted.io,
      { branch, command: "submit", submitter: "@dev/2" },
      { workdir: w.workdir },
    ),
    submitted.stderr(),
  ).toBe(0)
  return head
}

/** Whether `head` is on origin's main. */
async function landed(w: World, head: string): Promise<boolean> {
  await w.git(["fetch", "--quiet", "origin", "main"])
  return w.git(["merge-base", "--is-ancestor", head, "FETCH_HEAD"]).then(
    () => true,
    () => false,
  )
}

/** @failure #43240: a hand `yrd queue run` merged changes while the line was paused (@cto 9043a868).
 * @level l2 @consumer queue operator draining by hand under a pause
 * The pause tests drive `up` (which honored the pause) or resume before running; none ran a bare foreground round.
 */
it("a bare queue run on a paused line takes intake, picks nothing, and says who paused and how to land one", async () => {
  const w = await world()
  const paused = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      paused.io,
      { by: "@chief", command: "pause", reason: "main is red" },
      { workdir: w.workdir },
    ),
    paused.stderr(),
  ).toBe(0)
  const head = await submitTask(w, "task/one", "one.txt")

  const run = capture(w.work)
  run.io.formatYrdCommand = (argv) => `host-yrd ${argv.join(" ")}`
  expect(await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir }), run.stderr()).toBe(0)

  expect(await landed(w, head)).toBe(false)
  // @cto f00a7624: the round-level hold reads "held this round: <reason>", one shape for every hold.
  expect(run.stderr()).toMatch(
    /yrd: held this round: line paused by @chief at \S+: main is red; land one change with `yrd merge <branch>`/u,
  )
  expect(run.stderr()).toContain("host-yrd merge <branch>")
})

/** @failure #43240: under a pause only a NAMED round may land, and it lands that change and no other (@cto 9043a868).
 * @level l2 @consumer operator landing one change with `yrd merge` on a stopped line
 * The paused-run test proves a bare run picks nothing; this proves the named exemption survives and stays one change.
 */
it("yrd merge on a paused line lands the named change and leaves the rest queued", async () => {
  const w = await world()
  const paused = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      paused.io,
      { by: "@chief", command: "pause", reason: "main is red" },
      { workdir: w.workdir },
    ),
    paused.stderr(),
  ).toBe(0)
  const one = await submitTask(w, "task/one", "one.txt")
  const two = await submitTask(w, "task/two", "two.txt")

  const merged = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      merged.io,
      { branch: "task/one", command: "merge", submitter: "@dev/2" },
      { workdir: w.workdir },
    ),
    merged.stderr(),
  ).toBe(0)

  expect(await landed(w, one)).toBe(true)
  expect(await landed(w, two)).toBe(false)
  const listed = capture(w.work)
  expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
  expect(records(listed)[0]).toMatchObject({
    published: {
      changes: expect.arrayContaining([
        expect.objectContaining({ branch: "task/two", state: "queued" }),
        expect.objectContaining({ branch: "task/one", state: "merged" }),
      ]),
    },
  })
})

/** The target's declaration taken away at the remote: a queue that is no longer there. */
async function undeclare(w: World): Promise<void> {
  await w.git(["rm", "--quiet", ".yrd.yml"])
  await w.git(["commit", "--quiet", "-m", "the queue's declaration, taken away"])
  await w.git(["push", "--quiet", "origin", "main"])
}

/** The target's declaration replaced with `text` at the remote: a mechanic's edit, as the service sees it. */
async function redeclare(w: World, text: string): Promise<void> {
  writeFileSync(join(w.work, ".yrd.yml"), text)
  await w.git(["commit", "--quiet", "-am", "the target's declaration, edited"])
  await w.git(["push", "--quiet", "origin", "main"])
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

type GitlinkWorld = World &
  Readonly<{
    /** The submodule's commit the root records at start. */
    a: string
    /** The submodule's next commit, on its main; the root does not record it yet. */
    b: string
    /** The real CLI loaded from this world's submodule, not an injected gitlink. */
    command: typeof coreQueueCommand
  }>

/**
 * A submodule whose main is `a` then `b`; a root whose main records the submodule
 * at `a`. Modelled on the queue core's own gitlink case: `b` is on the
 * submodule's main, so candidate settling accepts a change that records it.
 */
async function gitlinkWorld(
  sourceReadFailure = false,
  eventQueue = true,
  launcher: boolean | "untracked" | "symlink" | "older entry" = false,
): Promise<GitlinkWorld> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-up-gitlink-"))
  roots.push(root)
  // Ownership comes from hosted identities; Git transports these fixture URLs locally.
  process.env.GIT_CONFIG_COUNT = "3"
  process.env.GIT_CONFIG_KEY_1 = `url.${join(root, "submodule.git")}.insteadOf`
  process.env.GIT_CONFIG_VALUE_1 = "https://git-super.test/owned/submodule.git"
  process.env.GIT_CONFIG_KEY_2 = `url.${join(root, "remote.git")}.insteadOf`
  process.env.GIT_CONFIG_VALUE_2 = "https://git-super.test/owned/root.git"
  const seed = gitIn(root)

  const submodule = join(root, "submodule.git")
  const submoduleWork = join(root, "submodule-work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", submodule])
  await seed(["clone", "--quiet", submodule, submoduleWork])
  const cg = gitIn(submoduleWork)
  await identity(cg)
  await cg(["remote", "set-url", "origin", "https://git-super.test/owned/submodule.git"])
  await cg(["checkout", "--quiet", "-b", "main"])
  cpSync(resolve(import.meta.dirname, "../src"), join(submoduleWork, "packages/yrd-cli/src"), { recursive: true })
  // The runtime reads its version from the package manifest beside src (version.ts imports ../package.json).
  cpSync(resolve(import.meta.dirname, "../package.json"), join(submoduleWork, "packages/yrd-cli/package.json"))
  writeFileSync(join(submoduleWork, "lib.txt"), "a\n")
  await cg(["add", "lib.txt", "packages"])
  await cg(["commit", "--quiet", "-m", "a"])
  const a = (await cg(["rev-parse", "HEAD"])).trim()
  await cg(["push", "--quiet", "origin", "main"])

  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await identity(git)
  await git(["remote", "set-url", "origin", "https://git-super.test/owned/root.git"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), DECLARATION)
  if (launcher) {
    mkdirSync(join(work, "tools"))
    writeFileSync(join(work, "tools/yrd-runtime.mjs"), "// launcher a\n")
    if (launcher !== "untracked") await git(["add", "tools/yrd-runtime.mjs"])
  }
  // The root records the submodule at its main as it stands now: `a`.
  await git(["submodule", "add", "--quiet", "https://git-super.test/owned/submodule.git", "submodule"])
  await git(["add", ".yrd.yml", ".gitmodules", "submodule"])
  await git(["commit", "--quiet", "-m", "main, with the submodule at a"])
  await git(["push", "--quiet", "origin", "main"])
  if (eventQueue) {
    const target = (await git(["rev-parse", "HEAD"])).trim()
    const config = await readConfig(git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the gitlink fixture target lost its declaration")
    await createEventQueue(createEventStore(work, "origin", git.selection), "main", target, config, new Date())
  }

  // The submodule's main moves on to `b`; the root still records `a`.
  writeFileSync(join(submoduleWork, "lib.txt"), "b\n")
  await cg(["commit", "--quiet", "-am", "b"])
  const b = (await cg(["rev-parse", "HEAD"])).trim()
  await cg(["push", "--quiet", "origin", "main"])

  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  const cli = join(work, "submodule/packages/yrd-cli")
  symlinkSync(resolve(import.meta.dirname, "../node_modules"), join(cli, "node_modules"), "dir")
  if (sourceReadFailure) {
    // Leave real source files readable but make HEAD unborn: rev-parse must
    // fail, not turn an embedded service into an unchecked standalone one.
    await gitIn(join(work, "submodule"))(["symbolic-ref", "HEAD", "refs/heads/unborn-runtime"])
  }
  const originalEntry = process.argv[1]
  if (launcher === "symlink") {
    const link = join(root, "entry.mjs")
    symlinkSync(join(work, "tools/yrd-runtime.mjs"), link)
    process.argv[1] = link
  } else if (launcher === "older entry") {
    const entryRoot = join(root, "loaded-entry")
    await git(["clone", "--quiet", remote, entryRoot])
    process.argv[1] = join(entryRoot, "tools/yrd-runtime.mjs")
    writeFileSync(join(work, "tools/yrd-runtime.mjs"), "// launcher already newer in the runtime checkout\n")
    await git(["commit", "--quiet", "-am", "runtime checkout ahead of loaded entry landing"])
    await git(["push", "--quiet", "origin", "main"])
  } else if (launcher) process.argv[1] = join(work, "tools/yrd-runtime.mjs")
  try {
    const command = tracked((await import(join(cli, "src/queue-core-commands.ts"))).coreQueueCommand)
    return { a, b, command, git, work, workdir }
  } finally {
    if (originalEntry === undefined) process.argv.splice(1, 1)
    else process.argv[1] = originalEntry
  }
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
async function submitPlain(w: GitlinkWorld, branch: string): Promise<void> {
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
    // Same bounded population as the live 105-KEEP occurrence; native registrations and event histories are real.
    for (let index = 0; index < 105; index++) {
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
      await startup("first-105")
      expect(historyReads, "registered KEEP roots require no repeated post-environment history walks").toEqual([])
      await startup("restart-105")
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
    const expired = join(workdir, "logs", "q-20250101T000000000Z-deadbeef")
    fs.mkdirSync(join(expired, "git"), { recursive: true })
    writeFileSync(join(expired, "git", "1.stdout.bin"), "cited\n")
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
  it.each([false, true])(
    "consumes a filed close request without discarding a host-held environment: %s",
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
      const census = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const stop = new AbortController()
      const run = capture(w.work)
      run.io.liveEnvironmentUse = async (target?: string) =>
        held && target === environment.path ? [{ path: target, reason: "active owner acquired after filing" }] : []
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
        expect(existsSync(environment.path), run.stderr()).toBe(held)
        // #41802 (a)+(b) c2 (@cto 76a8ecde (b)): a host-held environment's close request is not retired — it stays
        // STANDING, bounded and named, so the seat's in-flight use does not erase who asked for the close.
        expect(existsSync(file), run.stderr()).toBe(held)
        const outcome = allCleanupRows(workdir).find(
          (row) => row.result === (held ? "kept" : "closed") && typeof row.request === "object",
        )
        expect(outcome, JSON.stringify(allCleanupRows(workdir))).toBeDefined()
        expect(outcome?.path).toBe(environment.path)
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
    writeCloseRequest(workdir, request(second))
    const secondStaged = stageCloseRequest(closeRequestFile(workdir, second))
    writeCloseRequest(workdir, request(second))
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
   *          including a symlinked home, while a personal bay now checking
   *          out the change must survive.
   * @level l2
   * @consumer the seat whose change just landed and whose env should delete itself
   * @testonly none
   */
  it.each(
    [
      { bay: "21122-merge", closes: true, linkedRoot: false },
      { bay: "21122-personal", closes: false, linkedRoot: false },
      { bay: "21122-merge", closes: true, linkedRoot: true, requester: "@dev/13" },
      // AC1: an exact merged job is terminal even inside the ordinary opening grace.
      { bay: "21122-merge", closes: true, linkedRoot: false, fresh: true },
      { bay: "21122-merge", closes: false, linkedRoot: false, fresh: true, advanced: true },
      { bay: "21122-merge", closes: false, linkedRoot: true, liveUse: true },
      { bay: "21122-merge", closes: false, linkedRoot: false, failingReader: true },
      { bay: "21122-merge", closes: false, linkedRoot: false, invalidReader: true },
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
    "a merge closes only its original environment ($bay, linked root $linkedRoot, fresh $fresh, advanced $advanced, live use $liveUse, failed reader $failingReader, invalid reader $invalidReader)",
    async ({ bay, closes, linkedRoot, fresh, advanced, liveUse, failingReader, invalidReader, requester }) => {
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
          [
            "bun",
            "yrd",
            "env",
            "open",
            "--bay",
            bay,
            "--expires",
            "1d",
            "--json",
            ...(bay === "21122-personal" ? ["--keep"] : []),
          ],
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
    {
      label: "--issue still files",
      leaf: "21122-issue-only",
      open: ["--issue", "21122-issue-only"],
      unlinkRecord: false,
      closes: true,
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
          // #38198: this environment's whole head is on origin/main and its worktree is clean, so git-super writes
          // NO retained copy — there is no manifest, and the absence is a recorded receipt, never a silent gap.
          expect(run.stderr(), "a published clean head writes no retained copy").not.toContain(
            "retained environment removal proof ",
          )
          expect(run.stderr()).toMatch(
            /retained environment removal kept no copy: every head is on [^;]*refs\/remotes\/origin\/main and the worktree is clean/u,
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

  /** @failure Program-root setup starts were rejected as undeclared checks, killing the resident service. @level l2 */
  it("accepts the declared setup of a program-root check in a live round", async () => {
    const w = await world()
    await redeclare(
      w,
      'setup: "true"\nchecks:\n  - verify:\n      programRoot: true\n      run: test -d "$YRD_PROGRAM_ROOT"\n  - setup-program-target-foo:\n      run: test -d "$YRD_REPO"\n',
    )
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    await w.git(["checkout", "--quiet", "-b", "task/program-setup", "main"])
    writeFileSync(join(w.work, "program-setup.txt"), "change\n")
    await w.git(["add", "program-setup.txt"])
    await w.git(["commit", "--quiet", "-m", "a program-root candidate"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/program-setup",
      submitter: "@dev/5",
      target: { branch: "main", remote: "origin" },
    })
    const stop = new AbortController()
    const run = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: () => stop.abort(),
        },
        { json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)
  })

  /** @failure Stopping inside a planned round left Deadline and Due on a stopped claim, so publication refused it. @level l2 */
  it("relinquishes an active round with a valid stopped claim", async () => {
    const w = await world()
    await redeclare(w, "checks:\n  - hold:\n      on: [submit]\n      run: sleep 3\n")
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
      "train: 1\nchecks:\n  - hold:\n      on: [submit]\n      run: sleep 5\n      timeoutMs: 1800000\n      long:\n        timeoutMs: 5400000\n",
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
          const normalDue = roundBoundMs(
            [
              {
                name: "hold",
                run: "sleep 5",
                on: ["submit"],
                timeoutMs: 30 * 60_000,
                long: { timeoutMs: 90 * 60_000 },
              },
            ],
            undefined,
            1,
            "normal",
          )
          const longDue = roundBoundMs(
            [
              {
                name: "hold",
                run: "sleep 5",
                on: ["submit"],
                timeoutMs: 30 * 60_000,
                long: { timeoutMs: 90 * 60_000 },
              },
            ],
            undefined,
            1,
            "long",
          )
          expect(normalDue).toBeLessThan(longDue)
          expect(Date.parse(claim.due) - Date.parse(claim.round)).toBe(normalDue)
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

  /**
   * @failure A carrier needing the runs index exits terminally when the older queue has events but no runs ref.
   * @level l2 (real Git remote and the service loop)
   * @consumer Hab's Yrd service and @chief, who activates the index after the carrier lands
   */
  it.each([false, true])(
    "waits on a missing remote runs index, then runs after activation without relaunch (portableRemote=%s, 26229)",
    async (portableRemote) => {
      const w = await world()
      const queue = "release"
      const remote = join(dirname(w.work), "remote.git")
      const address = `yrd-precondition.test/org/queue@${queue}`
      const target = (await w.git(["rev-parse", "HEAD"])).trim()
      const config = await readConfig(w.git, target, { branch: queue, remote: "origin" })
      if (config === undefined) throw new Error("activation fixture declaration is absent")
      await w.git(["push", "--quiet", "origin", `${target}:refs/heads/${queue}`])
      await createEventQueue(
        createEventStore(w.work, "origin", gitIn(w.work).selection),
        queue,
        target,
        config,
        new Date(),
      )
      const mainIndex = (await w.git(["ls-remote", "--refs", "origin", runIndexRef("main")])).trim()
      if (portableRemote) {
        await w.git(["config", `url.file://${remote}.insteadOf`, "https://yrd-precondition.test/org/queue.git"])
        await w.git(["remote", "set-url", "origin", "https://yrd-precondition.test/org/queue.git"])
      }
      const eventsRef = queueRef(queue)
      const indexRef = runIndexRef(queue)
      await w.git(["push", "--quiet", "origin", `:${indexRef}`])
      expect(await w.git(["ls-remote", "--refs", "origin", eventsRef])).toContain(eventsRef)
      expect(await w.git(["ls-remote", "--refs", "origin", indexRef])).toBe("")
      const run = capture(w.work)
      const commands: { argv: readonly string[]; cwd: string; recipe: string }[] = []
      run.io.formatYrdCommand = (argv, cwd) => {
        const recipe = `cd ${shellQuote(cwd)} && ${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dirname, "../../../bin/yrd.ts"))} ${argv.map(shellQuote).join(" ")}`
        commands.push({ argv, cwd, recipe })
        return recipe
      }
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
        { queue, workdir: w.workdir },
      ).finally(() => {
        settled = true
      })
      try {
        await vi.waitFor(
          async () => {
            const health = await readQueueHealth(w.workdir, SERVICE)
            expect(health, run.stderr()).toMatchObject({
              state: "unhealthy",
              verdict: { kind: "running" },
              error: { code: "queue-remote-precondition-missing", cause: expect.stringContaining(indexRef) },
            })
            expect(health.error?.resolution.join(" ")).toContain("Activate the run index")
            expect(health.error?.resolution.join(" ")).not.toMatch(/@chief|yrd runs activate/u)
            expect(health.error?.cause).not.toMatch(/@chief|yrd runs activate/u)
          },
          { timeout: 5_000 },
        )
        expect(settled, run.stderr()).toBe(false)
        expect(rounds).toBe(0)
        const logs = join(w.workdir, "logs")
        // No round ran: the only log may be the housekeeping journal, written at every start and carrying the runner
        // ref push timing (hh #42229) before any round.
        expect((existsSync(logs) ? readdirSync(logs) : []).filter((entry) => entry !== "post-merge")).toEqual([])
        await delay(700)
        expect((await readQueueHealth(w.workdir, SERVICE)).error?.code).toBe("queue-remote-precondition-missing")

        // A transport failure is unknown, not evidence that the index is still
        // absent. Exercise the same remote read while its fixture remote is down.
        const offline = `${remote}.offline`
        renameSync(remote, offline)
        try {
          await vi.waitFor(
            async () => {
              const health = await readQueueHealth(w.workdir, SERVICE)
              expect(health.facts?.roundReadFailure).toMatchObject({ ref: indexRef, count: expect.any(Number) })
              expect(health.error?.code).not.toBe("queue-remote-precondition-missing")
            },
            { timeout: 5_000 },
          )
        } finally {
          renameSync(offline, remote)
        }
        expect(rounds).toBe(0)
        // Exercise the operator's exact step, not a direct call to its core.
        const previous = { global: process.env.GIT_CONFIG_GLOBAL, state: process.env.XDG_STATE_HOME }
        const global = join(dirname(w.work), "gitconfig")
        writeFileSync(global, `[url "file://${remote}"]\n\tinsteadOf = https://yrd-precondition.test/org/queue.git\n`)
        process.env.GIT_CONFIG_GLOBAL = global
        process.env.XDG_STATE_HOME = join(dirname(w.work), "state")
        try {
          if (portableRemote) {
            expect(commands).toHaveLength(1)
            const action = commands[0]!
            expect(action).toMatchObject({ argv: ["runs", "activate", address], cwd: w.work })
            expect(run.stdout()).toContain(action.recipe)
            const child = Bun.spawn(["/bin/sh", "-c", action.recipe], {
              cwd: dirname(w.work),
              env: { ...process.env, GIT_CONFIG_GLOBAL: global, XDG_STATE_HOME: join(dirname(w.work), "state") },
              stdout: "pipe",
              stderr: "pipe",
            })
            const [code, stdout, stderr] = await Promise.all([
              child.exited,
              new Response(child.stdout).text(),
              new Response(child.stderr).text(),
            ])
            expect(code, stderr).toBe(0)
            expect(stdout).toContain(indexRef)
          } else {
            expect(commands).toEqual([])
            expect(run.stdout()).toContain("no portable remote address")
            const activated = capture(w.work)
            expect(
              await runYrdProcess([process.execPath, YRD_ENTRY, "runs", "activate", address], activated.io),
              activated.stderr(),
            ).toBe(0)
            expect(activated.stdout()).toContain(indexRef)
          }
          expect((await w.git(["ls-remote", "--refs", "origin", runIndexRef("main")])).trim()).toBe(mainIndex)
        } finally {
          if (previous.global === undefined) delete process.env.GIT_CONFIG_GLOBAL
          else process.env.GIT_CONFIG_GLOBAL = previous.global
          if (previous.state === undefined) delete process.env.XDG_STATE_HOME
          else process.env.XDG_STATE_HOME = previous.state
        }
        expect(await service, run.stderr()).toBe(0)
        expect(rounds).toBe(1)
        expect(await w.git(["ls-remote", "--refs", "origin", indexRef])).toContain(indexRef)
        expect((await readQueueHealth(w.workdir, SERVICE)).state).toBe("healthy")
      } finally {
        stop.abort()
        await service.catch(() => undefined)
      }
    },
    20_000,
  )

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
    const liveSources: WatchSource[] = []
    expect(
      await queueCommand(
        w.work,
        listedIO,
        { command: "list", watch: true },
        {
          workdir: w.workdir,
          watchSource: (source) => liveSources.push(source),
        },
      ),
    ).toBe(0)
    // The production source must carry the viewer formatter into the live
    // pane; component-only callback fixtures cannot prove this boundary.
    expect(liveSources).toHaveLength(1)
    expect(liveSources[0]?.formatCommand?.(["queue", "resume"])).toBe(
      `viewer ${listCwd} yrd queue resume --queue ${selectedQueue}`,
    )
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
      expect(run.stderr()).toContain("The queue runs it; submit does not")
      expect(run.stderr()).toContain("Run with a current build of Yrd to apply it")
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
      expect(run.stderr()).toContain("Run with a current build of Yrd to apply it")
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
      extra: Readonly<{ relaunchDeferCapMs?: number }> = {},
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
            ...extra,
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
    const relaunchUnder = async (owed: boolean, deliverAfterMs: number | undefined, capMs: number) => {
      const w = await gitlinkWorld()
      await submitGitlink(w, "task/gitlink", w.b)
      await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.a])
      const run = capture(w.work)
      const lock: { held: ReturnType<typeof tryAcquireFlock> } = { held: null }
      let deliveredAt: number | undefined
      const exit = await w.command(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          relaunchDrainWaitCapMs: capMs,
          afterRound: async () => {
            await w.git(["merge", "--ff-only", "origin/main"])
            await gitIn(join(w.work, "submodule"))(["checkout", "--quiet", w.b])
            // A drain the round's sweep started, still running when the gitlink moves.
            lock.held = tryAcquireFlock(queueCore.notifyDrainLock(w.workdir), { createParent: true, body: "" })
            expect(lock.held).not.toBeNull()
            queueCore.appendPendingNotify(w.workdir, owedRow(owed ? "queued" : "delivered"))
            if (owed && deliverAfterMs !== undefined) {
              // The drain delivers, then keeps running (and holding its lock) to write receipts.
              setTimeout(() => {
                deliveredAt = Date.now()
                queueCore.appendPendingNotify(w.workdir, owedRow("delivered"))
              }, deliverAfterMs)
            }
          },
        },
        { json: true, workdir: w.workdir },
      )
      const exitedAt = Date.now()
      const drainStillRuns = queueCore.notifyDrainRunning(w.workdir)
      lock.held?.release()
      expect(exit, run.stderr()).toBe(0)
      expect(records(run)[1]).toMatchObject({ exitCode: 0, reason: "gitlink-moved" })
      return { exitedAt, deliveredAt, drainStillRuns, stderr: run.stderr() }
    }

    // Still delivering: the exit comes after the delivery, while the drain still runs for its receipts.
    const delivering = await relaunchUnder(true, 6_000, 30_000)
    expect(delivering.deliveredAt).toBeDefined()
    expect(delivering.exitedAt).toBeGreaterThanOrEqual(delivering.deliveredAt ?? Number.POSITIVE_INFINITY)
    expect(delivering.drainStillRuns).toBe(true)
    expect(delivering.stderr).not.toContain("still owes deliveries")

    // Only receipts left: nothing is waited for.
    const receiptsOnly = await relaunchUnder(false, undefined, 30_000)
    expect(receiptsOnly.drainStillRuns).toBe(true)
    expect(receiptsOnly.stderr).not.toContain("still owes deliveries")

    // A delivery that outlives the cap: the runner still relaunches, and says that it ended the drain.
    const stuck = await relaunchUnder(true, undefined, 1_000)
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
    await target.git(["checkout", "--quiet", "main"])
    await submit(target.git, "origin", { branch, submitter: "fixture", target: { branch: "main", remote: "origin" } })

    const component = gitIn(join(runtime.work, "submodule"))
    await component(["fetch", "--quiet", "origin", "main"])
    const run = capture(target.work)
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
      { env: { ...process.env, YRD_RELAUNCH_SOURCE: runtime.work }, json: true, workdir: target.workdir },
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
    expect(records(run).at(-1), run.stderr()).toMatchObject({
      exitCode: 0,
      from: runtime.a,
      gitlink: "submodule",
      reason: "gitlink-moved",
      to: runtime.b,
    })
    expect(rounds).toBe(2)
  }, 30_000)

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

describe("yrd queue list, the table", () => {
  it("a direct target commit is named as unchecked by default and is a row in --all JSON and text (E5)", async () => {
    const w = await world()
    // The queue's history starts at its first record, so there is one change
    // before the direct merge: a queue that has judged nothing has no history
    // and reports nothing (direct.ts).
    await w.git(["checkout", "--quiet", "-b", "task/first", "main"])
    writeFileSync(join(w.work, "first.txt"), "first\n")
    await w.git(["add", "first.txt"])
    await w.git(["commit", "--quiet", "-m", "task/first"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/first",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    // The target moves around the queue: one commit after that, pushed.
    writeFileSync(join(w.work, "direct.txt"), "direct\n")
    await w.git(["add", "direct.txt"])
    await w.git(["commit", "--quiet", "-m", "direct.txt around the queue"])
    await w.git(["push", "--quiet", "origin", "main"])
    const direct = (await w.git(["rev-parse", "HEAD"])).trim()
    const sentence = `main moved around the queue at ${direct.slice(0, 12)} (direct.txt around the queue)`

    const compact = capture(w.work)
    expect(await queueCommand(w.work, compact.io, { command: "list" }, { workdir: w.workdir })).toBe(0)
    expect(compact.stdout()).not.toContain("→ direct")
    expect(compact.stdout()).toMatch(
      /^As of \d\d:\d\d · open changes and the last 24 hours · --all shows everything\s*$/mu,
    )
    const compactJson = capture(w.work)
    expect(await queueCommand(w.work, compactJson.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(compactJson)[0]?.scope).toContain("direct target commits were not checked; use --all for full scope")

    const asJson = capture(w.work)
    expect(
      await queueCommand(w.work, asJson.io, { command: "list", all: true }, { json: true, workdir: w.workdir }),
    ).toBe(0)
    const listed = records(asJson)[0] as Readonly<{ published: { changes: readonly Record<string, unknown>[] } }>
    expect(listed.published.changes).toMatchObject([
      { branch: "task/first", state: "queued" },
      { branch: "main", head: direct, reason: sentence, state: "direct" },
    ])

    const asText = capture(w.work)
    expect(await queueCommand(w.work, asText.io, { command: "list", all: true }, { workdir: w.workdir })).toBe(0)
    // On the page: its own row — the direct glyph and word in STATUS, TASK
    // leading with the commit's subject then the target branch (ia.md);
    // the sentence is the JSON's `reason`, above.
    const directLine = asText
      .stdout()
      .split("\n")
      .find((line) => line.includes("→ direct"))
    expect(directLine, asText.stdout()).toBeDefined()
    expect(directLine).toContain("direct.txt around the queue")
    expect(directLine).toMatch(/\bmain\b/u)
  })
})

/**
 * `queue run`, `queue up` and `queue list` on one stuck fixture (@i/10-yrd/24141).
 *
 * `run` used to forward `queueRun`'s exit code without ever naming what a
 * stuck round could not do about it; `up` and `list` already carried the same
 * information (the ladder for the first, the incident for the second). One
 * fixture, three commands, and every one of them must agree: the branch is
 * `task/stuck`, its state is `stuck`, and its cure is the same sentence
 * wherever it is read.
 */
/**
 * A setup that fails for as long as a fault marker exists.
 *
 * Deliberately NOT "fails the first N times": a round runs setup more than
 * once — a candidate's failure is re-run on the settled base to decide whose
 * failure it is — so a counting fixture encodes an implementation detail and
 * silently stops reproducing the fault when that detail changes. The fault is
 * a CONDITION here, exactly as a code host being unreachable is, and the test
 * clears the condition at the moment it wants to.
 */
/**
 * A setup that fails while its marker exists with a line that is NOT a
 * transport signature, so the queue reads a broken repository rather than an
 * outage: stuck, and never retried. Every run is counted, so a case can say
 * how many judgements the queue made.
 */
function brokenSetup(dir: string): Readonly<{ command: string; clear: () => void; runs: () => number }> {
  const marker = join(dir, "setup-broken")
  const counter = join(dir, "setup-runs.log")
  const script = join(dir, "broken-setup.sh")
  writeFileSync(marker, "the lockfile does not match\n")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `echo "$(pwd)" >> ${counter}`,
      `if [ -f ${marker} ]; then`,
      "  echo 'error: lockfile had changes, but lockfile is frozen' >&2",
      "  exit 1",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)
  return {
    command: script,
    clear: () => rmSync(marker, { force: true }),
    runs: () => {
      try {
        return readFileSync(counter, "utf8").split("\n").filter(Boolean).length
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0
        throw error
      }
    },
  }
}

function faultySetup(dir: string): Readonly<{ command: string; clear: () => void }> {
  const marker = join(dir, "code-host-unreachable")
  const script = join(dir, "faulty-setup.sh")
  writeFileSync(marker, "the code host is down\n")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `if [ -f ${marker} ]; then`,
      "  echo 'fatal: unable to access https://example.invalid/: The requested URL returned error: 504' >&2",
      "  exit 128",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)
  return { command: script, clear: () => rmSync(marker, { force: true }) }
}

describe("yrd queue show names the queue it read (@i/10-yrd/24050)", () => {
  it("an empty answer says which queue at which remote was read, on the page and in --json", async () => {
    const w = await world()
    await w.git(["checkout", "--quiet", "-b", "task/one", "main"])
    writeFileSync(join(w.work, "one.txt"), "one\n")
    await w.git(["add", "one.txt"])
    await w.git(["commit", "--quiet", "-m", "one"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/one",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })

    const page = capture(w.work)
    expect(await queueCommand(w.work, page.io, { command: "show", branch: "task/ghost" }, { workdir: w.workdir })).toBe(
      0,
    )
    const json = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        json.io,
        { command: "show", branch: "task/ghost" },
        { json: true, workdir: w.workdir },
      ),
    ).toBe(0)

    const shown = records(json)[0] as { queue?: unknown; published: { changes: unknown[] } }
    expect(shown.published.changes).toEqual([])
    expect(typeof shown.queue).toBe("string")
    expect(String(shown.queue)).toContain("main")
    // The same identity on the page as in the JSON, beside the branch it did not find.
    expect(`${page.stdout()}${page.stderr()}`).toContain(`no change for task/ghost on ${String(shown.queue)}`)

    // A found change carries the same top-level identity, so a reader never
    // has to look inside a row to learn what was queried.
    const found = capture(w.work)
    expect(
      await queueCommand(w.work, found.io, { command: "show", branch: "task/one" }, { json: true, workdir: w.workdir }),
    ).toBe(0)
    expect((records(found)[0] as { queue?: unknown }).queue).toBe(shown.queue)
  })
})

describe("yrd queue run, up and list agree on a stuck change (@i/10-yrd/24141)", () => {
  it("26175: names the same branch and cure whichever of the three commands reports it", async () => {
    const w = await world()
    // A setup that cannot reach its remote: it sticks the same way on every
    // judgement, retried once inside the round and then written, and that is
    // the ground the three commands must agree on. (This fixture once avoided an
    // unresolved check because a guard retired the second one; the andon removed
    // that guard, and the fixture keeps the fault whose cure text is literal.)
    const fault = faultySetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    await w.git(["checkout", "--quiet", "-b", "task/stuck", "main"])
    writeFileSync(join(w.work, "stuck.txt"), "stuck\n")
    await w.git(["add", "stuck.txt"])
    await w.git(["commit", "--quiet", "-m", "stuck"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/stuck",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    // setup-transport.ts's own literal, reproduced rather than imported: a
    // change here that silently drifts from its wording is exactly the
    // disagreement this test exists to catch.
    const cure = "nothing here is the change's fault: setup could not reach a remote"

    // AC1 + AC2: `run` takes the change, cannot get past it, ends 2, and
    // names the branch and the cure on stderr.
    const ranRun = capture(w.work)
    expect(await queueCommand(w.work, ranRun.io, { command: "run" }, { workdir: w.workdir })).toBe(2)
    // Pin the complete valid-incident line; normalize only fixture identities.
    expect(
      ranRun
        .stderr()
        .split("\n")
        .filter((line) => line.startsWith("yrd: stuck task/stuck:"))
        .map((line) =>
          line
            .replaceAll(dirname(w.work), "<root>")
            .replaceAll(/q-\d{8}T\d{9}Z-[0-9a-f]+/gu, "<run>")
            .replaceAll(/\b[0-9a-f]{40}\b/gu, "<head>")
            .replaceAll(/\b[0-9a-f]{12}\b/gu, "<commit>"),
        ),
    ).toEqual([
      "yrd: stuck task/stuck: setup stuck on candidate; settled base setup failed; setup stuck for <commit>: exit 128 (exit 128 is not a verdict); log <root>/queue/checks/task/stuck@<head>/<run>/attempt-2/submit/setup.log; http-5xx: fatal: unable to access https://example.invalid/: The requested URL returned error: 504 [yrd-setup-unreachable]; via: setup in yrd queue main [<run>]; evidence: <root>/queue/logs/<run>.jsonl; recorded guidance: nothing here is the change's fault: setup could not reach a remote (http-5xx), and the round's one retry could not either; once the remote answers, resume the queue; four ways out of the line: withdraw task/stuck (end the change), submit a replacement head for task/stuck that clears this reason (the same content sticks on the same ground), merge a queued fix (it runs alone on the stopped line, then task/stuck is judged once more), or resume the queue once it is repaired; until one of them, the line stays stopped; inspect: cd '<root>/work' && yrd 'queue' 'show' 'task/stuck' '--queue' '<root>/remote.git#main'; resume: cd '<root>/work' && yrd 'queue' 'resume' '--reason' '<why>' '--queue' '<root>/remote.git#main'; withdraw: cd '<root>/work' && yrd 'queue' 'withdraw' 'task/stuck' '--queue' '<root>/remote.git#main'; retry after repair: cd '<root>/work' && yrd 'merge' 'task/stuck' '--queue' '<root>/remote.git#main'",
    ])

    // AC3: `up`, pointed at the same still-stuck change, names the same branch
    // and the same cure.
    //
    // It does so without judging it again: `run` stopped the line (the andon,
    // operator 2026-09-16), so every `up` round HOLDS the stop, and the branch
    // and the cure arrive on the stop's own line and on the page. This block
    // once asserted exit 2, then (@i/10-yrd/24395) a backoff ladder climbing
    // across stuck rounds; both were the step-over written down. 24141's
    // subject — the three commands agreeing on the branch and the cure — is
    // what is asserted here.
    const ranUp = capture(w.work)
    const stop = new AbortController()
    const documents: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        ranUp.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterHealth: (document) => {
            documents.push(document)
            // Two rounds, so the second proves the first did not end the loop.
            if (documents.length === 2) stop.abort()
          },
        },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    expect(ranUp.stderr()).toContain("task/stuck")
    expect(ranUp.stderr()).toContain(cure)
    expect(documents.map((document) => document.state)).toEqual(["unhealthy", "unhealthy"])
    expect(documents[0]?.error?.cause).toContain("task/stuck")
    expect(documents[0]?.error?.resolution.join("\n")).toContain(cure)
    expect(documents[0]?.verdict).toEqual({ kind: "running" })
    // And the same document is on disk where the declared probe reads it.
    expect(await readQueueHealth(w.workdir, SERVICE)).toEqual(documents[1])

    // AC3: `list` already named this branch and this cure before `run` and
    // `up` did (this file's "renders one stored lossless incident" case); the
    // same fixture must show the identical code and cure through `list` too.
    const listed = capture(w.work)
    expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const document = records(listed)[0] as {
      published: { changes: readonly Record<string, unknown>[] }
      execution: ExecutionDocument<{ runs: readonly Record<string, unknown>[] }>
    }
    const rows = document.published.changes
    const row = rows.find((entry) => entry.branch === "task/stuck")
    expect(row, JSON.stringify(rows)).toMatchObject({ state: "stuck" })
    // The code and the cure are the run's recorded incident facts, carried by
    // execution, never a published row field.
    const stuckRun = localExecution(document.execution).runs.find((entry) => entry.branch === "task/stuck")
    const incident = stuckRun?.incident as { code?: string; next?: string } | undefined
    expect(incident?.code).toBe("yrd-setup-unreachable")
    expect(String(incident?.next)).toContain(cure)
  })
})

/**
 * @failure  A stuck change is stepped over by the service: the loop re-runs the
 *           fault on a backoff ladder, the page promises to clear itself when a
 *           round comes back clear, and a fault that clears by itself resumes
 *           the line with nobody having looked. The operator's ruling
 *           (2026-09-16) is the andon: STUCK means fail loud and fix — the line
 *           stops, the service stays up and pages, and only an act lifts it
 *           (@i/10-yrd/a-unattended/stuck-stops-the-line).
 * @level    l2 (a real remote and a clone under a temporary root; the loop driven
 *           directly, no process boundary)
 * @consumer the supervisor, which reads the declared health probe and pages on
 *           unhealthy-while-running without restarting · the seat that page wakes
 */
describe("a stuck change stops the line; the service stays up and pages (the andon, operator 2026-09-16)", () => {
  /** One change waiting in the line, so a round has something to merge. */
  async function oneChange(w: World, branch: string): Promise<string> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    return head
  }

  /** Catch the local clone up to a target the service has since advanced. */
  async function catchUp(w: World): Promise<void> {
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
  }

  /** @failure 24570: a timed-out check could be reported as a clock stall instead of the queue's stop page.
   * @level l2 @consumer the supervisor reading the service health document
   */
  it("a timed-out check stops the line and pages through the existing stop", async () => {
    const w = await world()
    await redeclare(w, "checks:\n  - hang:\n      on: [submit]\n      run: sleep 20\n      timeoutMs: 1000\n")
    const head = await oneChange(w, "task/hung-check")
    const stop = new AbortController()
    const documents: QueueHealthDocument[] = []
    const timeout = setTimeout(() => stop.abort(), 25_000)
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
            afterHealth: (document) => {
              documents.push(document)
              if (document.error?.code === "queue-round-stuck") stop.abort()
            },
          },
          { json: true, workdir: w.workdir },
        ),
        run.stderr(),
      ).toBe(0)
    } finally {
      clearTimeout(timeout)
      stop.abort()
    }
    expect(records(run)[0]).toMatchObject({ exitCode: 2, stuck: ["task/hung-check"] })
    expect(documents.some((document) => document.error?.code === "queue-round-stuck")).toBe(true)
    const page = await readQueueHealth(w.workdir, SERVICE)
    expect(page).toMatchObject({
      state: "unhealthy",
      verdict: { kind: "running" },
      error: { code: "queue-round-stuck", cause: expect.stringContaining(`task/hung-check@${head}`) },
    })
  }, 40_000)

  // ACCEPTANCE: one round judges the stuck change and stops the line; every
  // later round holds it — no setup runs again, nothing is judged or merged —
  // while the process stays alive and the page stays open with the cures.
  it("one round judges the stuck change, later rounds hold the line, and the page names the cures", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    const head = await oneChange(w, "task/stuck")

    const run = capture(w.work)
    run.io.formatYrdCommand = (argv) => `host-selected ${argv.join(" ")}`
    const stdout = run.io.stdout
    run.io.stdout = (text) => {
      stdout(text)
      const outcome = JSON.parse(text) as { stuck?: unknown; log?: unknown }
      if (!Array.isArray(outcome.stuck) || outcome.stuck.length === 0 || typeof outcome.log !== "string") return
      // Corrupt the completed run's diagnostic before the CLI reads it back;
      // a valid writer fixture alone cannot exercise the malformed-record cure.
      const lines = readFileSync(outcome.log, "utf8").trimEnd().split("\n")
      writeFileSync(
        outcome.log,
        lines
          .map((line) => {
            const record = JSON.parse(line) as Record<string, unknown>
            return record.kind === "change" && record.decision === "stuck"
              ? JSON.stringify({ ...record, code: 7 })
              : line
          })
          .join("\n") + "\n",
      )
    }
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: (document) => {
          seen.push(document)
          // Three rounds: the one that stuck, and two intervals of holding.
          if (seen.length === 3) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )

    // Exit 0: the loop was STOPPED by the test, never ended by the fault.
    expect(exit, run.stderr()).toBe(0)
    // ONE judgement: the candidate's setup and its settled base's, and nothing after.
    expect(fault.runs()).toBe(2)
    const rounds = records(run)
    const selectedQueue = `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`
    const stuckLines = run
      .stderr()
      .split("\n")
      .filter((line) => line.startsWith("yrd: stuck task/stuck:"))
      .map((line) => line.replace(String(rounds[0]?.log), "<log>").replaceAll(selectedQueue, "<queue>"))
    // A whole line catches duplicated lift text and missing host-selected cures.
    expect(stuckLines).toEqual([
      "yrd: stuck task/stuck: not a string: code in this run's log (<log>); inspect: host-selected queue show task/stuck --queue <queue>; resume: host-selected queue resume --reason <why> --queue <queue>; withdraw: host-selected queue withdraw task/stuck --queue <queue>; retry after repair: host-selected merge task/stuck --queue <queue>",
    ])
    expect(rounds).toHaveLength(3)
    expect(rounds[0]).toMatchObject({ exitCode: 2, merged: [], stuck: ["task/stuck"] })
    for (const later of rounds.slice(1)) {
      expect(later).toMatchObject({
        merged: [],
        stuck: [],
        stopped: { ring: "pause", what: { cause: "stuck", change: { branch: "task/stuck", head } } },
      })
    }
    // THE PAGE, every round, and never one that promises to clear by itself.
    expect(seen.map((document) => document.state)).toEqual(["unhealthy", "unhealthy", "unhealthy"])
    for (const document of seen) {
      expect(document.verdict).toEqual({ kind: "running" })
      expect(document.error?.code).toBe("queue-round-stuck")
      expect(document.error?.cause).toContain(`task/stuck@${head}`)
      const body = document.error?.resolution.join("\n") ?? ""
      expect(body).toContain("withdraw task/stuck")
      expect(body).toContain("clears this reason")
      expect(body).toContain("resume the queue")
      expect(body).not.toContain(w.work)
      expect(body).not.toMatch(/clears on its own|next round|resets the spacing/u)
      expect(document.facts).toMatchObject({ stopped: { by: "yrd", cause: "stuck", change: `task/stuck@${head}` } })
      expect(document.facts?.stuckRounds).toBeUndefined()
    }
    expect(await readQueueHealth(w.workdir, SERVICE)).toEqual(seen.at(-1))
  })

  /**
   * @failure #38740: a resume lifted the stuck page while the loop slept, and
   * the round that then ran restated it — `queue health` read `queue-round-stuck`
   * for the merged change while the line was checking and merging. The page
   * must state the stop the round in force read, not the one its sleep carried.
   * @level l2 @consumer the supervisor reading the declared health probe
   */
  it("clears the stuck page from the stop the next round reads, not the one its sleep carried", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    // The check that runs only after the resume: it marks that the round is in
    // force, then holds it open long enough for the probe's own reading to be
    // taken while the line is working.
    const started = join(w.workdir, "slow-check-started")
    const slow = join(w.workdir, "slow-check.sh")
    writeFileSync(slow, ["#!/bin/sh", `touch '${started}'`, "sleep 1", ""].join("\n"))
    chmodSync(slow, 0o755)
    await redeclare(w, `setup: ${fault.command}\nchecks:\n  - slow:\n      run: ${slow}\n      timeoutMs: 30000\n`)
    await oneChange(w, "task/stuck")

    const run = capture(w.work)
    const stop = new AbortController()
    const safety = setTimeout(() => stop.abort(), 30_000)
    const documents: QueueHealthDocument[] = []
    /** The probe's own reading, taken while the resumed round is in force. */
    const samples: QueueHealthDocument[] = []
    let sampling = true
    const sampler = (async () => {
      while (sampling) {
        if (existsSync(started)) samples.push(await readQueueHealth(w.workdir, SERVICE))
        await delay(25)
      }
    })()
    let resume: Promise<unknown> | undefined
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 1,
            stop: stop.signal,
            heartbeatIntervalMs: 100,
            heartbeatGraceMs: 500,
            afterHealth: (document) => {
              documents.push(document)
              // The line stopped on the broken setup. Repair it and lift the
              // stop the way an operator does, while the loop sleeps.
              if (document.error?.code === "queue-round-stuck" && resume === undefined) {
                fault.clear()
                resume = writeQueueEvent(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", {
                  type: "resumed",
                  reason: "the setup's lockfile is repaired",
                  by: "@chief",
                  at: new Date(),
                })
              }
              // One round that ran after the resume ended with no page: the line moved.
              if (
                resume !== undefined &&
                document.error === undefined &&
                (document.facts?.flow as { roundOpen?: unknown } | undefined)?.roundOpen === undefined &&
                documents.some((entry) => entry.error?.code === "queue-round-stuck")
              ) {
                stop.abort()
              }
            },
          },
          { json: true, workdir: w.workdir },
        ),
        run.stderr(),
      ).toBe(0)
    } finally {
      sampling = false
      clearTimeout(safety)
      stop.abort()
      await sampler
      await resume
    }

    // The resume landed and the line moved: the change was judged again and merged.
    expect(
      records(run).some((outcome) => Array.isArray(outcome.merged) && outcome.merged.includes("task/stuck")),
      run.stderr(),
    ).toBe(true)
    expect(samples.length, run.stderr()).toBeGreaterThan(0)
    // THE PROBE, while that round was in force: no page, no stop. The stale
    // queue-round-stuck page and its "stopped by yrd" fact are exactly what a
    // reader saw while the line was checking and merging.
    expect(samples.filter((page) => page.error?.code === "queue-round-stuck")).toEqual([])
    expect(samples.filter((page) => page.facts?.stopped != null)).toEqual([])
    // And the round-end document states the line running.
    expect(documents.at(-1)?.error).toBeUndefined()
    expect(documents.at(-1)?.facts?.stopped).toBeNull()
  }, 40_000)

  /** @failure 25041: a process can die after writing the stuck change event and before writing its queue stop.
   * @level l2 @consumer Hab's yrd service and queue list
   */
  it("repairs a missing event stop on the first round after a stuck event", async () => {
    const w = await world(false)
    const target = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", target, config, new Date())
    const branch = "task/crash-gap"
    const head = await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    expect((await readEventOps(store, gitIn(w.work), "main", target)).stop).toBeUndefined()

    const first = capture(w.work)
    expect(await queueCommand(w.work, first.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(2)
    const pause = (await readEventOps(store, gitIn(w.work), "main", target)).stop
    expect(pause).toMatchObject({ cause: "stuck", change: { branch, head }, reason: "repair needed" })
    // #43240 (@cto 9043a868): a bare `queue run` no longer crosses the stop to re-judge the stuck change; the stop
    // holds it, as it holds the service, and the round says so. The repaired stop is still not written twice.
    const second = capture(w.work)
    expect(await queueCommand(w.work, second.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(second.stderr()).toContain(`held this round: line stuck on ${branch}`)
    expect((await readEventOps(store, gitIn(w.work), "main", target)).stop?.sha).toBe(pause?.sha)
  })

  // NO TIMER EVER RESUMES A STOPPED LINE. The fault clears while the line is
  // stopped, and the line stays stopped; `yrd queue resume` is the act, the
  // page clears on it, and the change merges in the round after.
  it("a fault that clears does not resume the line by itself; resume does, and the next round merges", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    await oneChange(w, "task/after-the-fault")

    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 1) fault.clear()
          if (seen.length === 3) {
            const resumed = capture(w.work)
            expect(
              await queueCommand(
                w.work,
                resumed.io,
                { by: "@chief", command: "resume", reason: "setup repaired" },
                { workdir: w.workdir },
              ),
            ).toBe(0)
          }
          if (document.state === "healthy") stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )

    expect(exit, run.stderr()).toBe(0)
    const states = seen.map((document) => document.state)
    expect(states.slice(0, 3), JSON.stringify(states)).toEqual(["unhealthy", "unhealthy", "unhealthy"])
    expect(states.at(-1)).toBe("healthy")
    // The cleared fault ran nothing while the line was stopped.
    expect(fault.runs()).toBeGreaterThanOrEqual(2)
    const rounds = records(run)
    const merged = rounds.filter((row) => Array.isArray(row.merged) && (row.merged as unknown[]).length > 0)
    expect(merged, run.stdout()).toHaveLength(1)
    expect(merged[0]?.merged).toEqual(["task/after-the-fault"])
    // Only after the resume: the three rounds before it held the line.
    expect(rounds.indexOf(merged[0]!)).toBeGreaterThanOrEqual(3)
  })

  // @failure 25041: waiting for a moved checkout can hide a stuck change from the service health reader.
  it("keeps pending stuck changes in health while waiting for a checkout", async () => {
    const w = await gitlinkWorld(false, false)
    const target = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", target, config, new Date())
    const branch = "task/stuck-before-checkout"
    await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    await writeQueueEvent(store, "main", { type: "paused", at: new Date(), by: "@chief", reason: "repair" })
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
        afterHealth: async (document) => {
          rounds += 1
          if (rounds !== 1) return
          expect(document.facts?.stuckChanges).toEqual([branch])
          await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
          await w.git(["commit", "--quiet", "-m", "target moves while the line is stuck"])
          await w.git(["push", "--quiet", "origin", "main"])
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("waiting for checkout"), { timeout: 20_000 })
      const waiting = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as QueueHealthDocument
      expect(rounds).toBe(1)
      expect(waiting.facts?.waitingForCheckout).toBe("submodule")
      expect(waiting.facts?.stuckChanges).toEqual([branch])
    } finally {
      stop.abort()
      await service
    }
  }, 60_000)

  /** @failure 25041: a stuck event change can have no legacy pause to resume.
   * @level l2 @consumer queue operator and Hab's yrd service
   */
  it("resumes a pre-cutover stuck event change without a legacy pause", async () => {
    const w = await world(false)
    const target = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", target, config, new Date())
    const branch = "task/stuck-without-pause"
    await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    expect((await readEventQueue(store, "main")).ops?.pause).toBeUndefined()

    const service = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        service.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterHealth: (document) => {
            seen.push(document)
            stop.abort()
          },
        },
        { json: true, workdir: w.workdir },
      ),
      service.stderr(),
    ).toBe(0)
    expect(seen[0]?.error?.resolution.join(" ")).toContain("resume the queue")

    const resumed = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        resumed.io,
        { by: "@chief", command: "resume", reason: "repaired" },
        { workdir: w.workdir },
      ),
      resumed.stderr(),
    ).toBe(0)
    const releaseEvents = await (await openEvents({ ...store, ref: queueRef("main") })).events({ limit: 1024 })
    expect(releaseEvents.slice(-2).map((event) => event.type)).toEqual(["paused", "resumed"])
    const after = capture(w.work)
    expect(await queueCommand(w.work, after.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(after)[0]).toMatchObject({ exitCode: 0, merged: [branch] })
  }, 60_000)

  // @failure 25041: a resume needlessly scans every change history and refuses a sound named stop.
  it("resumes the named stuck change without scanning an unrelated unreadable history", async () => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queueTip = (await readEventQueue(store, "main")).tip
    const branch = "task/readable-stuck"
    const head = await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    const event = await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    await writeQueueEvent(store, "main", {
      type: "paused",
      by: "yrd",
      cause: "stuck",
      change: { branch, head, event },
      reason: "repair needed",
      at: new Date(),
    })
    await (
      await openEvents({ ...store, ref: changesRef("main", "task/unreadable"), writer: "yrd" })
    ).append([changeInput("failed", { queueTip, at: new Date(), reason: "no opened event" })], { expect: null })
    const resumed = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        resumed.io,
        { by: "@chief", command: "resume", reason: "repaired" },
        { workdir: w.workdir },
      ),
      resumed.stderr(),
    ).toBe(0)
    expect(
      (await readEventOps(store, gitIn(w.work), "main", (await w.git(["rev-parse", "main"])).trim())).stop,
    ).toBeUndefined()
  }, 60_000)

  // What no round can fix still ends the service: a round that cannot even
  // read its queue has no change to stop the line on, so the loop has nothing
  // to hold and ends 2, which stays down and pages non-relaunchable.
  it("a round that cannot read its own queue ends the service with exit 2", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: () => {
          rounds += 1
          // A stray hook in the queue-owned hooks path: every later round refuses to start.
          if (rounds === 1) {
            mkdirSync(join(w.workdir, "hooks-disabled"), { recursive: true })
            writeFileSync(join(w.workdir, "hooks-disabled", "pre-push"), "#!/bin/sh\n")
          }
          if (rounds === 3) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(2)
    expect(rounds).toBe(1)
    expect(run.stdout()).toContain("hooks path")
  })

  // ACCEPTANCE (c), the NEGATIVE CONTROL. Exit 2 must survive for what no round
  // can fix. Without this, "the loop never exits" would be indistinguishable
  // from "the loop cannot exit", and a queue whose declaration is gone would
  // spin forever instead of paging non-relaunchable.
  it("still exits 2 when the target no longer carries a declaration", async () => {
    const w = await world()
    const run = capture(w.work)
    let rounds = 0
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        afterHealth: async () => {
          rounds += 1
          // The declaration goes away AFTER a first round has run, so the exit
          // is proved to come from the unreadable declaration and not from a
          // service that never started.
          if (rounds !== 1) return
          await catchUp(w)
          await undeclare(w)
        },
      },
      { workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(2)
    expect(rounds).toBe(1)
    expect(run.stdout()).toContain("no longer carries a .yrd.yml")
  })

  // A permanent exit states its detected cause in the service's last document.
  it("writes the unreadable declaration into the stopped row's last document", async () => {
    const w = await world()
    const run = capture(w.work)
    let rounds = 0
    await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        afterHealth: async () => {
          rounds += 1
          if (rounds !== 1) return
          await catchUp(w)
          await undeclare(w)
        },
      },
      { workdir: w.workdir },
    )
    expect(rounds).toBe(1)
    const left = await readQueueHealth(w.workdir, SERVICE)
    expect(left).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: { serviceExited: { kind: "declaration-unreadable", exitCode: 2 } },
    })
    expect(left.facts?.serviceExited).toMatchObject({ detail: expect.stringContaining("no longer carries a .yrd.yml") })
  })
})

/**
 * @failure  A stopped line refuses work, so a fix that would unstick it cannot
 *           even be queued behind the stop, and a plan of the shape "submit
 *           while stopped, resume when it lands" deadlocks. The operator's
 *           condition (2026-09-16): submits are accepted while the line is
 *           stopped IFF that causes no problem — so a submit runs no check, and
 *           the change is judged only once the stop lifts.
 * @level    l2 (a real remote and a clone; the commands driven directly)
 * @consumer every submitter whose change arrives while the line is stopped
 */
describe("a stopped line still takes work (the andon, operator 2026-09-16)", () => {
  it("a submit on a stuck-stopped line is accepted, echoes the stop, runs no check, and is judged once the stop lifts", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    for (const name of ["stuck", "late"]) {
      await w.git(["checkout", "--quiet", "-b", `task/${name}`, "main"])
      writeFileSync(join(w.work, `${name}.txt`), `${name}\n`)
      await w.git(["add", `${name}.txt`])
      await w.git(["commit", "--quiet", "-m", name])
      await w.git(["checkout", "--quiet", "main"])
    }
    const stuckHead = (await w.git(["rev-parse", "task/stuck"])).trim()
    const lateHead = (await w.git(["rev-parse", "task/late"])).trim()
    await submit(w.git, "origin", {
      branch: "task/stuck",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    const stuckRound = capture(w.work)
    const roundCommands: { argv: readonly string[]; cwd: string }[] = []
    stuckRound.io.cwd = dirname(w.work)
    stuckRound.io.formatYrdCommand = (argv, cwd) => {
      roundCommands.push({ argv, cwd })
      return "host-stuck-round-action"
    }
    expect(await queueCommand(w.work, stuckRound.io, { command: "run" }, { workdir: w.workdir })).toBe(2)
    // Pin the complete valid-incident line; normalize only fixture identities.
    expect(
      stuckRound
        .stderr()
        .split("\n")
        .filter((line) => line.startsWith("yrd: stuck task/stuck:"))
        .map((line) =>
          line
            .replaceAll(dirname(w.work), "<root>")
            .replaceAll(/q-\d{8}T\d{9}Z-[0-9a-f]+/gu, "<run>")
            .replaceAll(/\b[0-9a-f]{40}\b/gu, "<head>")
            .replaceAll(/\b[0-9a-f]{12}\b/gu, "<commit>"),
        ),
    ).toEqual([
      "yrd: stuck task/stuck: setup fail on candidate; settled base setup failed; setup fail for <commit>: exit 1; log <root>/queue/checks/task/stuck@<head>/<run>/attempt-1/submit/setup.log [yrd-setup-unusable]; via: setup in yrd queue main [<run>]; evidence: <root>/queue/logs/<run>.jsonl; recorded guidance: repair the queue setup, then resume the queue; four ways out of the line: withdraw task/stuck (end the change), submit a replacement head for task/stuck that clears this reason (the same content sticks on the same ground), merge a queued fix (it runs alone on the stopped line, then task/stuck is judged once more), or resume the queue once it is repaired; until one of them, the line stays stopped; inspect: host-stuck-round-action; resume: host-stuck-round-action; withdraw: host-stuck-round-action; retry after repair: host-stuck-round-action",
    ])
    const roundQueue = `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`
    for (const argv of [
      ["queue", "show", "task/stuck"],
      ["queue", "withdraw", "task/stuck"],
      ["merge", "task/stuck"],
      ["queue", "resume", "--reason", "<why>"],
    ]) {
      expect(roundCommands).toContainEqual({ argv: [...argv, "--queue", roundQueue], cwd: dirname(w.work) })
    }
    const judgedBefore = fault.runs()

    for (const dryRun of [true, false]) {
      const accepted = capture(w.work)
      const commands: { argv: readonly string[]; cwd: string }[] = []
      accepted.io.formatYrdCommand = (argv, cwd) => {
        commands.push({ argv, cwd })
        return "host-stuck-remedy"
      }
      expect(
        await queueCommand(
          w.work,
          accepted.io,
          { branch: "task/late", command: "submit", dryRun, submitter: "@dev/3" },
          { json: true, workdir: w.workdir },
        ),
        accepted.stderr(),
      ).toBe(0)
      // The echo: who stopped the line, why, and what lifts it.
      expect(records(accepted)[0]).toMatchObject({
        stopped: { by: "yrd", cause: "stuck", change: `task/stuck@${stuckHead}` },
      })
      expect(accepted.stderr()).toContain(`task/stuck@${stuckHead}`)
      expect(accepted.stderr()).toContain("recorded guidance:")
      expect(accepted.stderr()).toContain("host-stuck-remedy")
      const queue = `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`
      expect(commands).toContainEqual({ argv: ["queue", "withdraw", "task/stuck", "--queue", queue], cwd: w.work })
      expect(commands).toContainEqual({
        argv: ["queue", "resume", "--reason", "<why>", "--queue", queue],
        cwd: w.work,
      })
    }
    // Opened, and nothing more: no check ran at submit.
    expect(
      await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/late"),
    ).toMatchObject({
      commit: lateHead,
      status: "queued",
    })
    expect(fault.runs()).toBe(judgedBefore)

    // The stop lifts by an act — the stuck change withdrawn — and the late change is judged normally.
    fault.clear()
    expect(
      await queueCommand(
        w.work,
        capture(w.work).io,
        { branch: "task/stuck", by: "@chief", command: "withdraw" },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    const ran = capture(w.work)
    expect(await queueCommand(w.work, ran.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(ran)[0]).toMatchObject({ merged: ["task/late"], stuck: [] })
    const late = await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/late")
    expect(late.status).toBe("merged")
    expect(late.ending?.kind).toBe("merged")
  })

  it("list --json says stopped: null while the line runs, and names the stop while it is stopped", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)

    const running = capture(w.work)
    expect(await queueCommand(w.work, running.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(running)[0]).toHaveProperty("published.stopped", null)

    await redeclare(w, `setup: ${fault.command}\n`)
    await w.git(["checkout", "--quiet", "-b", "task/stuck", "main"])
    writeFileSync(join(w.work, "stuck.txt"), "stuck\n")
    await w.git(["add", "stuck.txt"])
    await w.git(["commit", "--quiet", "-m", "stuck"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/stuck",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    expect(await queueCommand(w.work, capture(w.work).io, { command: "run" }, { workdir: w.workdir })).toBe(2)

    const stuck = capture(w.work)
    expect(await queueCommand(w.work, stuck.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const stopped = (records(stuck)[0] as { published: { stopped: Record<string, unknown> } }).published.stopped
    expect(stopped).toEqual({ by: "yrd", cause: "stuck", change: `task/stuck@${head}`, since: expect.any(String) })
    expect(Number.isNaN(Date.parse(String(stopped.since)))).toBe(false)

    // An operator's stop names nobody's change.
    await queueCommand(w.work, capture(w.work).io, { by: "@chief", command: "resume" }, { workdir: w.workdir })
    await queueCommand(
      w.work,
      capture(w.work).io,
      { by: "@chief", command: "pause", reason: "inspecting" },
      { workdir: w.workdir },
    )
    const paused = capture(w.work)
    expect(await queueCommand(w.work, paused.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    expect((records(paused)[0] as { published: { stopped: unknown } }).published.stopped).toEqual({
      by: "@chief",
      cause: "operator",
      change: null,
      since: expect.any(String),
    })
  })
})

/**
 * @failure  The loop writes its document only when a round ENDS, so freshness
 *           rides on a round budget: a live round longer than the budget reads
 *           overdue, a dead writer's document is believed for the whole budget,
 *           a first round leaves no document at all, and nothing in the file says
 *           WHICH process wrote it — so the supervisor refuses or trusts a start
 *           on a document nobody may still be writing (@i/4-supervision/24523,
 *           D2 and D6 as refined, F1–F4).
 * @level    l2 (a real remote and a clone under a temporary root; the loop driven
 *           directly, every published document caught at the rename that
 *           publishes it)
 * @consumer hab, which decides from `facts.runner` whether a start may proceed
 *           and whether the child it spawned is ready · the page an overdue
 *           document opens
 */
describe("the service keeps its document fresh and names its writer (24523)", () => {
  /**
   * The heartbeat at test scale. The behaviour under test is the same at a
   * tenth of a second as at production's cadence, and a test that waited out
   * the real one would be deleted rather than fixed (the `relaunchWaitCapMs`
   * precedent).
   */
  const HEARTBEAT = { heartbeatIntervalMs: 100, heartbeatGraceMs: 500 } as const
  /** How long one write is believed: interval plus grace, and nothing else (F4). */
  const WINDOW = HEARTBEAT.heartbeatIntervalMs + HEARTBEAT.heartbeatGraceMs

  /** One health document as it was published, and whether the held round's setup had begun by then. */
  type Published = Readonly<{ at: number; document: QueueHealthDocument; setupStarted: boolean }>

  /**
   * Every health document the service publishes, in order, caught at the rename
   * that makes it the probe's: the writer stages the file, then renames it into
   * place. Sampling the file instead misses whatever the next write replaces
   * before the next look, and "every write carries X" is then a claim only
   * about the writes somebody happened to see.
   */
  async function publishedHealth(
    workdir: string,
    started?: string,
  ): Promise<Readonly<{ writes: readonly Published[]; [Symbol.dispose](): void }>> {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
    const path = join(workdir, "service-health.json")
    const writes: Published[] = []
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path) {
        writes.push({
          at: Date.now(),
          document: JSON.parse(actual.readFileSync(from, "utf8")) as QueueHealthDocument,
          setupStarted: started !== undefined && actual.existsSync(started),
        })
      }
      actual.renameSync(from, to)
    })
    return { writes, [Symbol.dispose]: () => rename.mockRestore() }
  }

  /** The same document, by its serialized form: what the probe reads is JSON. */
  function same(left: QueueHealthDocument | undefined, right: QueueHealthDocument | undefined): boolean {
    return JSON.stringify(left) === JSON.stringify(right)
  }

  /** What a heartbeat carries unchanged from the document it re-writes: everything but the clocks. */
  function stateOf(document: QueueHealthDocument | undefined): unknown {
    return {
      error: document?.error,
      schema: document?.schema,
      service: document?.service,
      state: document?.state,
      stopped: document?.facts?.stopped,
      verdict: document?.verdict,
    }
  }

  /**
   * hab's reader of a document's writer (`observedExternalOwner`), restated as
   * assertions because this package cannot import the host that vendors it: a
   * running verdict for this service, a pid that is a safe integer above 1,
   * `startedAt` and `lastTickAt` that both parse with `lastTickAt` at or after
   * `startedAt`, and a command that is not empty. Then D2's values: this
   * process, its own start from the runtime, the instant of this write, its argv.
   */
  function expectRunner(document: QueueHealthDocument | undefined): void {
    const why = JSON.stringify(document)
    expect(document?.service, why).toBe(SERVICE)
    expect(document?.verdict, why).toEqual({ kind: "running" })
    const runner = document?.facts?.runner as Record<string, unknown> | undefined
    expect(runner, `facts.runner is missing from ${why}`).toBeTypeOf("object")
    const { command, lastTickAt, pid, startedAt } = runner ?? {}
    expect(Number.isSafeInteger(pid) && (pid as number) > 1, why).toBe(true)
    expect(typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt)), why).toBe(true)
    expect(typeof lastTickAt === "string" && Number.isFinite(Date.parse(lastTickAt)), why).toBe(true)
    expect(Date.parse(String(lastTickAt)) >= Date.parse(String(startedAt)), why).toBe(true)
    expect(typeof command === "string" && command.trim() !== "", why).toBe(true)
    expect(runner, why).toEqual({
      command: process.argv.join(" "),
      lastTickAt: document?.facts?.writtenAt,
      pid: process.pid,
      startedAt: new Date(performance.timeOrigin).toISOString(),
    })
  }

  /** A setup that holds its round open until the test releases it, and leaves a mark when it begins. */
  function heldSetup(dir: string): Readonly<{ command: string; started: string; release: () => void }> {
    const started = join(dir, "held-setup-started")
    const released = join(dir, "held-setup-released")
    const script = join(dir, "held-setup.sh")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        `echo "$(pwd)" >> ${started}`,
        ...waitingFor(`[ ! -f ${released} ]`, "held-setup: the test never released this round; giving up"),
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    return { command: script, started, release: () => writeFileSync(released, "released\n") }
  }

  /** One change waiting in the line, so a round has something to judge. */
  async function oneChange(w: World, branch: string): Promise<string> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    return head
  }

  /**
   * Two rounds over an empty line, with an explicit wake after observing an
   * idle heartbeat. The service stops after the second round.
   *
   * `roundEnds` holds the index of each round's own write. A round publishes
   * its document and hands it to `afterHealth` with nothing awaited between,
   * so the write just before the hook runs is that round's, whatever else the
   * document carries.
   */
  async function idleService(): Promise<
    Readonly<{
      exit: number
      stderr: string
      roundEnds: readonly number[]
      workdir: string
      writes: readonly Published[]
    }>
  > {
    const w = await world()
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const roundEnds: number[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 1,
        stop: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
        ...HEARTBEAT,
        afterHealth: () => {
          roundEnds.push(published.writes.length - 1)
          if (roundEnds.length === 2) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    let exit: number
    try {
      const wake = vi
        .waitFor(
          () => {
            expect(roundEnds, run.stderr()).toHaveLength(1)
            expect(published.writes.length, "heartbeat after the empty round").toBeGreaterThan(roundEnds[0]! + 1)
          },
          { timeout: 6_000 },
        )
        .then(() => queueCore.wakeQueue(w.workdir))
      exit = (await Promise.all([service, wake]))[0]
    } finally {
      stop.abort()
      await service
    }
    // The instrument, before anything is concluded from it: both rounds' own writes were caught.
    expect(
      roundEnds.filter((index) => index >= 0),
      run.stderr(),
    ).toHaveLength(2)
    // THE WRITER HAS STOPPED. Whatever is published from here on was written
    // by a loop that already returned (F2: the heartbeat is cleared on the way out).
    const written = published.writes.length
    await delay(3 * HEARTBEAT.heartbeatIntervalMs)
    expect(published.writes, "documents published after the loop returned").toHaveLength(written)
    return { exit, roundEnds, stderr: run.stderr(), workdir: w.workdir, writes: [...published.writes] }
  }

  it("publishes a new deadline at each merging step, even while State stays merging", async () => {
    const w = await world()
    await oneChange(w, "task/deadline-steps")
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: () => stop.abort(),
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    const merging = published.writes
      .map(({ document }) => ({ phase: document.facts?.runnerPhase, claim: document.facts?.runnerClaim }))
      .filter(
        ({ claim }) => typeof claim === "object" && claim !== null && "state" in claim && claim.state === "merging",
      )
    expect(merging.map(({ phase }) => phase)).toContain("publish")
    expect(merging.map(({ phase }) => phase)).toContain("merge")
    for (const { phase, claim } of merging) {
      expect(phase).toEqual(expect.any(String))
      expect(claim).toMatchObject({ since: expect.any(String), deadline: expect.any(String) })
      if (typeof claim !== "object" || claim === null || !("since" in claim) || !("deadline" in claim)) continue
      expect(Date.parse(String(claim.deadline)) - Date.parse(String(claim.since))).toBe(30 * 60_000)
    }
  }, 30_000)

  // T1 (D6 as refined). A round is held open for three staleness windows —
  // the test-scale stand-in for a round past ROUND_BUDGET_MS, which 31 of
  // 289 measured rounds were. Freshness comes from the writer writing, never
  // from a budget on how long a round may take.
  it("a round held open past its staleness window stays fresh while the heartbeat runs", async () => {
    const w = await world()
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: async (document) => {
          seen.push(document)
          // Round 1 found the line empty and ended at once. Round 2 gets a
          // change, and its setup holds it open until the test lets go.
          if (seen.length === 1) await oneChange(w, "task/long")
          else stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      const heldSince = Date.now()
      const readings: string[] = []
      while (Date.now() - heldSince < 3 * WINDOW) {
        const reading = await readQueueHealth(w.workdir, SERVICE)
        readings.push(reading.error?.code ?? reading.state)
        await delay(25)
      }
      expect(seen, "round 2 is still open").toHaveLength(1)
      // The instrument, before anything is concluded from it: round 1's own write was caught.
      expect(published.writes.filter((write) => write.at < heldSince).length, run.stderr()).toBeGreaterThan(0)
      // What the supervisor reads, at real time, for the whole hold: the loop's
      // own verdict, never overdue and never absent.
      expect(readings.filter((reading) => reading !== "healthy")).toEqual([])
      // And it is the heartbeat that keeps it so: documents keep being written
      // while no round ends, each carrying round 1's verdict unchanged.
      const beats = published.writes.filter((write) => write.at >= heldSince)
      expect(beats.length, "documents written while round 2 was held open").toBeGreaterThanOrEqual(2)
      for (const beat of beats) expect(stateOf(beat.document)).toEqual(stateOf(seen[0]))
      held.release()
      expect(await service, run.stderr()).toBe(0)
      expect(seen).toHaveLength(2)
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /** @failure 29381: a real event ref move between inventory and fetch exited the service with 2.
   *          29386 moved the fresh re-inventory into the one reader, so a race shorter than the
   *          bound is re-read INSIDE the round — no read-failed round at all — and only a race that
   *          outlasts the bound still fails: a foreground run refuses, a service takes a read-failed
   *          round and retries at its next interval. The genuine-stop semantics are unchanged.
   *          33710: each exhausted round must retain its cause and moving refs in its own journal;
   *          stderr and current health alone lose the historical count when service output rotates.
   * @level l2 @consumer Hab supervisor and the submitter waiting for a fresh queue judgment */
  it.each([
    { command: "up", fault: "ref-race", moves: 4, mode: "recover" },
    { command: "run", fault: "ref-race", moves: 4, mode: "recover" },
    { command: "up", fault: "unrelated-error", moves: 4, mode: "refuse" },
    { command: "up", fault: "fetch-ref-race", moves: 4, mode: "recover" },
    { command: "up", fault: "fetch-ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-up" },
    { command: "run", fault: "fetch-ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-run" },
    { command: "up", fault: "ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-up" },
    { command: "run", fault: "ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-run" },
  ] as const)(
    "$command handles an inventory $fault (bound $moves) without weakening genuine stops",
    async ({ command, fault, moves: moveLimit, mode }) => {
      const w = await world()
      const branches = ["task/inventory-a", "task/inventory-b"]
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      const remote = join(dirname(w.work), "remote.git")
      const tips: { ref: string; before: string; after: string }[] = []
      for (const branch of branches) {
        const head = await oneChange(w, branch)
        const queued = await readStatus(store, "main", branch)
        if (queued.tip === undefined) throw new Error("submitted fixture has no event tip")
        const after = await appendChangeEvent(store, "main", branch, queued.tip, {
          type: "verifying",
          at: new Date(),
          commit: head,
        })
        const ref = changesRef("main", branch)
        await w.git(["--git-dir", remote, "update-ref", ref, queued.tip, after])
        tips.push({ ref, before: queued.tip, after })
      }
      // 33449: move a real ref AFTER Gitomic's own advertisement, inside its native
      // fetch operation. The older ref-race rows only move before that operation.
      const moveCount = join(w.work, "fetch-race-count")
      const racingGit = join(w.work, "fetch-race-git")
      const nativeGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
      const tip = tips[0]!
      writeFileSync(moveCount, "0")
      writeFileSync(
        racingGit,
        `#!/bin/sh
case " $* " in
  *" ls-remote "*)
    ${shellQuote(nativeGit)} "$@" || exit "$?"
    n=$(cat ${shellQuote(moveCount)})
    if [ "$n" -lt ${Number.isFinite(moveLimit) ? moveLimit : 1000000} ]; then
      if [ "$((n % 2))" -eq 0 ]; then next=${shellQuote(tip.after)}; old=${shellQuote(tip.before)}
      else next=${shellQuote(tip.before)}; old=${shellQuote(tip.after)}; fi
      ${shellQuote(nativeGit)} --git-dir ${shellQuote(remote)} update-ref ${shellQuote(tip.ref)} "$next" "$old" || exit "$?"
      echo "$((n + 1))" > ${shellQuote(moveCount)}
    fi
    ;;
  *) exec ${shellQuote(nativeGit)} "$@" ;;
esac
`,
      )
      chmodSync(racingGit, 0o755)
      const originalBackend = gitomic.createShellBackend
      let moves = 0
      let moving = Promise.resolve()
      using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
        const backend = originalBackend(options)
        const fetch =
          fault === "fetch-ref-race"
            ? originalBackend({ ...options, gitExecutable: racingGit }).fetchRefs
            : backend.fetchRefs
        if (fetch === undefined) throw new Error("fixture needs Gitomic native ref acquisition")
        return {
          ...backend,
          fetchRefs: async (...args: Parameters<typeof fetch>) => {
            const [, refs] = args
            // Cleanup and a round can acquire refs concurrently. Only the fixture's
            // native move injector is serial: two callers must not reuse one CAS turn.
            const previous = moving
            let releaseMove!: () => void
            moving = new Promise<void>((resolve) => {
              releaseMove = resolve
            })
            await previous
            try {
              if (fault === "fetch-ref-race") {
                try {
                  // Optional absent refs are valid inventory members. More than 256
                  // names select Gitomic's advertised, batched acquisition path.
                  if (typeof refs !== "string" && refs.includes(tips[0]!.ref)) {
                    // 42230: a caller's listing would stand in for Gitomic's own first advertisement, and this
                    // row moves the ref after THAT advertisement (33449); Gitomic lists for itself here. The
                    // caller-listing path has its own vendor row (gitomic multi.test.ts, hh 42230).
                    const { listed: _callerListing, ...ownAdvertisement } = args[3] ?? {}
                    return await fetch(
                      args[0],
                      [...refs, ...Array.from({ length: 257 }, (_, i) => `refs/yrd/main/changes/task/absent-${i}`)],
                      args[2],
                      ownAdvertisement,
                    )
                  }
                  if (backend.fetchRefs === undefined) throw new Error("fixture lost native fetch")
                  return await backend.fetchRefs(...args)
                } finally {
                  moves = Number(readFileSync(moveCount, "utf8"))
                }
              }
              if (moves < moveLimit && refs.includes(tips[0]!.ref)) {
                if (fault === "unrelated-error") throw new Error("unrelated inventory read failure")
                const tip = tips[moves % tips.length]!
                const forward = Math.floor(moves / tips.length) % 2 === 0
                await w.git([
                  "--git-dir",
                  remote,
                  "update-ref",
                  tip.ref,
                  forward ? tip.after : tip.before,
                  forward ? tip.before : tip.after,
                ])
                moves++
              }
            } finally {
              releaseMove()
            }
            return fetch(...args)
          },
        }
      })
      const stop = new AbortController()
      const deadline = setTimeout(() => stop.abort(), 20_000)
      const run = capture(w.work)
      const seen: QueueHealthDocument[] = []
      const outcomes: QueueRunOutcome[] = []
      const readFailures = (): readonly QueueHealthDocument[] =>
        seen.filter((document) => document.facts?.roundReadFailure !== undefined)
      let exit: YrdCliExitCode
      try {
        exit = await queueCommand(
          w.work,
          run.io,
          {
            command,
            intervalSeconds: 0,
            stop: stop.signal,
            afterHealth: (document) => {
              seen.push(document)
              // A permanently moving inventory never merges: stop once the failure is proven twice.
              if (mode === "exhaust-up" && readFailures().length >= 2) stop.abort()
            },
            afterRound: (outcome) => {
              outcomes.push(outcome)
              if (branches.every((branch) => outcomes.some((round) => round.merged.includes(branch)))) stop.abort()
            },
          },
          { json: true, workdir: w.workdir },
        )
      } finally {
        clearTimeout(deadline)
        stop.abort()
      }
      const diagnostic = `${run.stdout()}\n${run.stderr()}`
      if (mode === "exhaust-run" || mode === "exhaust-up") {
        const logs = join(w.workdir, "logs")
        const expectedJournals = mode === "exhaust-up" ? 2 : 1
        // 42502: the second read-failed round's journal is written by its own round end,
        // which under parallel load lands after queueCommand returns; wait for the writer
        // instead of reading the directory once.
        const readJournals = () =>
          readdirSync(logs)
            .filter((name) => name.startsWith("q-") && name.endsWith(".jsonl"))
            .map((name) => readRunLog(logs, name.slice(0, -".jsonl".length)))
        let journals = readJournals()
        await vi.waitFor(
          () => {
            journals = readJournals()
            expect(journals).toHaveLength(expectedJournals)
          },
          { timeout: 15_000, interval: 50 },
        )
        for (const journal of journals) {
          const failures = journal.filter((row) => row.subject === "round-read-failed")
          expect(failures).toHaveLength(1)
          expect(failures[0]).toMatchObject({
            kind: "warning",
            refs: [tips[fault === "fetch-ref-race" ? 0 : 1]!.ref],
            reason: expect.stringContaining("event refs moved after the selected inventory 8 times in a row"),
          })
          expect(String(failures[0]!.reason)).not.toContain("publication failed")
        }
      }
      if (mode === "refuse") {
        expect(diagnostic).toContain("unrelated inventory read failure")
        expect(exit, diagnostic).toBe(2)
        expect(outcomes).toHaveLength(0)
        return
      }
      if (mode === "exhaust-run") {
        // A foreground run has no next interval, so the exhausted re-read still refuses.
        expect(diagnostic).toContain("event refs moved after the selected inventory")
        expect(exit, diagnostic).toBe(2)
        expect(outcomes).toHaveLength(0)
        return
      }
      expect(exit, `${diagnostic}\nactual native ref moves: ${moves}`).toBe(0)
      if (mode === "recover") {
        // The bounded race is re-read inside the one reader: every move is consumed there, no round
        // ever reports a read failure, and the line still lands.
        expect(moves).toBe(4)
        expect(readFailures()).toEqual([])
        // Only the service loop states each round's outcome; a foreground run has no next round, so
        // its non-refusal (exit 0 above) is the evidence that the race was consumed inside it.
        if (command === "up") {
          expect(outcomes.flatMap((outcome) => outcome.merged)).toEqual(expect.arrayContaining(branches))
        } else {
          expect(outcomes).toEqual([])
        }
        return
      }
      // exhaust-up: the race outlasts the bound, so each round fails read-failed — counted on one
      // stable queue ref and named with the moving ref — while the service stays up and paced.
      const failed = readFailures()
      const failures = failed.map(
        (document) => document.facts?.roundReadFailure as { ref?: string; error?: string; count?: number } | undefined,
      )
      expect(failures.map((failure) => failure?.count)).toEqual([1, 2])
      expect(failures.map((failure) => failure?.ref)).toEqual([queueRef("main"), queueRef("main")])
      for (const failure of failures) expect(String(failure?.error)).toContain("event refs moved")
      expect(outcomes).toEqual([])
    },
    30_000,
  )

  // @failure 33946: reboot left an empty loose object in the queue's workdir clone while health looked healthy.
  // @level l2 @consumer existing queue service-health document; transport injection misses local object corruption.
  it("reports a stopped service and corruption cause when its local declaration object becomes unreadable", async () => {
    const w = await world()
    const oid = (await w.git(["rev-parse", "HEAD:.yrd.yml"])).trim()
    const objectPath = resolve(
      w.work,
      (await w.git(["rev-parse", "--git-path", `objects/${oid.slice(0, 2)}/${oid.slice(2)}`])).trim(),
    )
    const original = readFileSync(objectPath)
    const originalMode = statSync(objectPath).mode
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 20_000)
    const run = capture(w.work)
    let corrupted = false
    let corruptionError: unknown
    let exit: number | undefined
    let failure: unknown
    let published: QueueHealthDocument | undefined
    try {
      try {
        exit = await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterHealth: async (document) => {
              if (!corrupted && document.state === "healthy") {
                // Git stores loose objects read-only; only this private fixture is made writable.
                chmodSync(objectPath, originalMode | 0o200)
                writeFileSync(objectPath, "")
                corrupted = true
                try {
                  await w.git(["cat-file", "-p", oid])
                } catch (error) {
                  corruptionError = error
                }
              } else if (document.state === "unhealthy") {
                stop.abort()
              }
            },
          },
          { json: true, workdir: w.workdir },
        )
      } catch (error) {
        failure = error
      }
      published = parseQueueHealthDocument(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    } finally {
      clearTimeout(deadline)
      stop.abort()
      if (corrupted) writeFileSync(objectPath, original)
      chmodSync(objectPath, originalMode)
    }
    const diagnostic = `${run.stderr()}\n${run.stdout()}\n${failure instanceof Error ? failure.message : String(failure ?? "")}\n${JSON.stringify(published)}`
    expect(corrupted, diagnostic).toBe(true)
    expect(String(corruptionError), diagnostic).toMatch(/(?:object[^\n]*(?:empty|corrupt)|unable to read[^\n]*object)/i)
    expect(exit, diagnostic).toBe(2)
    expect(published, diagnostic).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: {
          kind: "declaration-unreadable",
          exitCode: 2,
          detail: expect.stringMatching(/object[^\n]*(?:empty|corrupt)/i),
        },
      },
    })
  }, 60_000)

  // @failure 33946: an ordinary round exception must not leave a healthy running document after exit 2.
  // @level l2 @consumer the stored queue health reader after a terminal round failure.
  it("records a stopped round-failed document when an ordinary round throws after a healthy round", async () => {
    const w = await world()
    const originalRun = queueCore.queueRun
    let rounds = 0
    using _round = vi.spyOn(queueCore, "queueRun").mockImplementation(async (options) => {
      if (++rounds === 2) throw new Error("fixture ordinary round failure")
      return originalRun(options)
    })
    const run = capture(w.work)
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
      },
      { json: true, workdir: w.workdir },
    )
    const health = parseQueueHealthDocument(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    expect(rounds, run.stdout()).toBe(2)
    expect(exit, run.stdout()).toBe(2)
    expect(health).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: {
          kind: "round-failed",
          exitCode: 2,
          detail: expect.stringContaining("fixture ordinary round failure"),
        },
      },
    })
  }, 60_000)

  // @failure 33946: corrupt staged event objects must not leave a failing publication loop healthy.
  // @level l2 @consumer Hab's queue health reader; transport throws do not exercise native corrupt-object failures.
  it("reports unhealthy during native publication object corruption and recovers after restoration", async () => {
    const w = await world()
    const branch = "task/object-recovery"
    const head = await oneChange(w, branch)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const ref = changesRef("main", branch)
    const originals = new Map<string, { bytes: Buffer; mode: number }>()
    const errors: string[] = []
    const seen: QueueHealthDocument[] = []
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 20_000)
    const run = capture(w.work)
    let restored = false
    let resumed = false
    let failure: unknown
    let exit: number | undefined
    let finalHealth: QueueHealthDocument | undefined
    const restore = () => {
      for (const [path, original] of originals) {
        chmodSync(path, original.mode | 0o200)
        writeFileSync(path, original.bytes)
        chmodSync(path, original.mode)
      }
    }
    const originalBackend = gitomic.createShellBackend
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      if (publish === undefined) throw new Error("fixture needs Gitomic publish")
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          const update = updates.find((update) => update.ref === ref)
          if (!restored && update?.oid && updates.some((update) => update.ref === "refs/heads/main")) {
            const oid = update.oid
            const path = resolve(
              w.work,
              (await w.git(["rev-parse", "--git-path", `objects/${oid.slice(0, 2)}/${oid.slice(2)}`])).trim(),
            )
            if (!originals.has(path)) originals.set(path, { bytes: readFileSync(path), mode: statSync(path).mode })
            chmodSync(path, statSync(path).mode | 0o200)
            writeFileSync(path, "")
          }
          try {
            return await publish(repo, updates, remote)
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error))
            throw error
          }
        },
      }
    })
    try {
      try {
        exit = await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterHealth: async (document) => {
              seen.push(document)
              if (!restored && document.state === "unhealthy") {
                expect(await readStatus(store, "main", branch)).toMatchObject({
                  commit: head,
                  status: "stuck",
                  reason: expect.stringMatching(/object[^\n]*(?:empty|corrupt)/i),
                })
                expect(document.facts).toMatchObject({
                  stopped: { by: "yrd", cause: "stuck", change: `${branch}@${head}` },
                })
                restore()
                restored = true
              } else if (restored && !resumed) {
                expect(document.state).toBe("unhealthy")
                const repair = capture(w.work)
                expect(
                  await queueCommand(
                    w.work,
                    repair.io,
                    {
                      by: "@chief",
                      command: "resume",
                      reason: "private corrupt object restored",
                    },
                    { workdir: w.workdir },
                  ),
                  repair.stderr(),
                ).toBe(0)
                resumed = true
              } else if (resumed && document.state === "healthy") {
                stop.abort()
              }
            },
          },
          { json: true, workdir: w.workdir },
        )
      } catch (error) {
        failure = error
      }
      finalHealth = parseQueueHealthDocument(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    } finally {
      clearTimeout(deadline)
      stop.abort()
      restore()
    }
    const diagnostic = `${run.stderr()}\n${run.stdout()}\n${String(failure ?? "")}\n${JSON.stringify({ exit, finalHealth, errors, seen })}`
    expect(originals.size, diagnostic).toBeGreaterThan(0)
    expect(errors.join("\n"), diagnostic).toMatch(/object[^\n]*(?:empty|corrupt)/i)
    const unhealthy = seen.find((document) => document.state === "unhealthy")
    expect(unhealthy, diagnostic).toMatchObject({ state: "unhealthy", verdict: { kind: "running" } })
    expect(JSON.stringify(unhealthy), diagnostic).toMatch(/object[^\n]*(?:empty|corrupt)/i)
    expect(restored, diagnostic).toBe(true)
    expect(resumed, diagnostic).toBe(true)
    expect(exit, diagnostic).toBe(0)
    expect(seen.at(-1)?.state, diagnostic).toBe("healthy")
    expect(await readStatus(store, "main", branch), diagnostic).toMatchObject({
      commit: head,
      status: "merged",
      ending: { kind: "merged" },
    })
  }, 60_000)

  /** @failure 45460: a refused sweep was invisible even after the next heartbeat.
   * @level l2 @consumer Hab health probe and queue list/watch reader
   */
  it("shows the first refused sweep and last delivery in health and the listing until recovery", async () => {
    const w = await world()
    const journal = queueCore.notifyDrainLogPath(w.workdir)
    mkdirSync(dirname(journal), { recursive: true })
    const first = "2026-12-15T05:10:00.000Z"
    const again = "2026-12-15T05:12:00.000Z"
    const before = "2026-12-15T04:54:15.000Z"
    const after = "2026-12-15T07:06:07.000Z"
    const reason = "helper changed; restart test-queue"
    const append = (row: object) => fs.appendFileSync(journal, JSON.stringify(row) + "\n")
    append({ kind: "delivery", at: before, outcome: "delivered" })
    append({ kind: "receipt", at: before, reason: "x".repeat(70000) })
    append({ kind: "sweep-refused", at: first, reason })
    append({ kind: "sweep-refused", at: again, reason })
    append({ kind: "delivery", at: again, outcome: "failed" })
    const stop = new AbortController()
    const run = capture(w.work)
    const health: QueueHealthDocument[] = []
    const listings: string[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async () => {
          health.push(await readQueueHealth(w.workdir, SERVICE))
          const view = capture(w.work)
          expect(await queueCommand(w.work, view.io, { command: "list" }, { workdir: w.workdir })).toBe(0)
          listings.push(view.stdout().replace(/\s+/gu, " "))
          if (health.length === 3) return stop.abort()
          if (health.length === 2) {
            append({ kind: "sweep-refused", at: after, reason })
            append({ kind: "delivery", at: after, outcome: "failed" })
            append({ kind: "sweep", at: after, launchMs: 5 })
            return
          }
          append({ kind: "delivery", at: after, outcome: "delivered" })
          append({ kind: "sweep", at: after, launchMs: 5 })
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(health[0]).toMatchObject({
      state: "unhealthy",
      verdict: { kind: "running" },
      facts: { lastDelivery: before, lastSweep: { kind: "refused", at: again, since: first, reason } },
    })
    expect(listings[0]).toContain(`notices: last delivered ${before}`)
    expect(listings[0]).toContain(`notices stalled since ${first}`)
    expect(listings[0]).toContain("restart test-queue")
    expect(health[1]).toMatchObject({
      state: "healthy",
      facts: { lastDelivery: after, lastSweep: { kind: "ok", at: after } },
    })
    expect(listings[1]).toContain(`notices: last delivered ${after}`)
    expect(listings[1]).not.toContain("notices stalled")
    expect(health[2]?.facts?.lastDelivery).toBe(after)
    expect(listings[2]).not.toContain("restart test-queue")
  })

  /** @failure 25708: three unreadable publication witnesses killed the service while its health stayed stale.
   * @level l2 @consumer Hab health probe and queue list/watch reader
   */
  it("keeps the service alive through repeated failed remote-read rounds, pages once, and clears after recovery", async () => {
    const w = await world(false)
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
    const branch = "task/read-recovery"
    await oneChange(w, branch)
    const ref = changesRef("main", branch)
    const originalBackend = gitomic.createShellBackend
    let failures = 0
    let unreadable = false
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      const listRefs = backend.listRefs
      if (publish === undefined || listRefs === undefined) {
        throw new Error("fixture needs Gitomic remote refs and publish")
      }
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          if (
            failures < 4 &&
            updates.some((update) => update.ref === ref) &&
            updates.some((update) => update.ref === "refs/heads/main")
          ) {
            failures++
            unreadable = true
            throw new Error("injected publication transport outage")
          }
          return publish(repo, updates, remote)
        },
        listRefs: async (repo, prefix, remote) => {
          if (unreadable && prefix === ref) {
            unreadable = false
            throw new Error("injected remote reread outage")
          }
          return listRefs(repo, prefix, remote)
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    const seen: QueueHealthDocument[] = []
    let listing = ""
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 3) {
            expect((await readRunnerFacts(w.workdir)).service).toMatchObject({
              kind: "beating",
              readFailure: { ref, error: "injected remote reread outage", count: 3 },
            })
            const view = capture(w.work)
            expect(await queueCommand(w.work, view.io, { command: "list" }, { workdir: w.workdir })).toBe(0)
            listing = `${view.stdout()}\n${view.stderr()}`
          }
        },
        afterRound: (outcome) => {
          expect(outcome.merged).toContain(branch)
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(failures).toBe(4)
    expect(seen.map((document) => (document.facts?.roundReadFailure as { count?: number } | undefined)?.count)).toEqual(
      [1, 2, 3, 4, undefined],
    )
    expect(seen.map((document) => document.state)).toEqual(["healthy", "healthy", "unhealthy", "unhealthy", "healthy"])
    expect(seen[2]?.error?.cause).toContain(ref)
    expect(seen[3]?.error?.code).toBe(seen[2]?.error?.code)
    expect(listing).toContain(ref)
    expect(listing).toContain("injected remote reread outage")
    const logs = readdirSync(join(w.workdir, "logs")).filter((name) => name.endsWith(".jsonl"))
    expect(
      logs.some((name) =>
        readFileSync(join(w.workdir, "logs", name), "utf8").includes('"subject":"round-read-failed"'),
      ),
    ).toBe(true)
  }, 60_000)

  /** @failure 25736: the first three event-chain retry exhaustions killed up before it read the line.
   * @level l2 @consumer Hab health probe and queue watch
   */
  it("keeps up alive and pages repeated event retry exhaustion before its first line reading", async () => {
    const w = await world(false)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", commit, config, new Date())
    const earlier = new Date(Date.now() - 3_600_000)
    await writeQueueOverride(
      store,
      "main",
      {
        kind: "off",
        check: "verify",
        until: new Date(Date.now() - 1_000),
        reason: "expired fixture",
        actor: { by: "operator", verified: true },
      },
      ["verify"],
      earlier,
    )
    const ref = queueRef("main")
    // An older refusal is real, but lies beyond the bounded journal window.
    // The service must name that uncertainty and still page after three new rounds.
    const marker = (await readEventQueue(store, "main")).tip
    const logs = join(w.workdir, "logs")
    mkdirSync(logs, { recursive: true })
    const oldAt = new Date(Date.now() - 3_600_000)
    const oldRun = runId(oldAt)
    writeFileSync(
      join(logs, `${oldRun}.jsonl`),
      `${JSON.stringify({ kind: "warning", run: oldRun, at: oldAt.toISOString(), subject: "cas-refused", ref, marker })}\n`,
    )
    const newer = Date.now() - 1_800_000
    for (let index = 0; index < 129; index++) {
      writeFileSync(join(logs, `${runId(new Date(newer + index * 1_000))}.jsonl`), "")
    }
    const originalBackend = gitomic.createShellBackend
    let refused = 0
    let hold = true
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      if (publish === undefined) throw new Error("fixture needs Gitomic publish")
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          if (hold && updates.some((update) => update.ref === ref)) {
            refused++
            throw new gitomic.Conflict(`injected unchanged-tip refusal for ${ref}`, { refs: [ref] })
          }
          return publish(repo, updates, remote)
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    const seen: QueueHealthDocument[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 1) await delay(100)
          if (seen.length === 3) {
            expect((await readRunnerFacts(w.workdir)).service).toMatchObject({
              kind: "beating",
              flow: { casRefused: { ref, site: "expire-overrides", count: 3, budgetMs: 5_000 } },
            })
            hold = false
          }
        },
        afterRound: () => stop.abort(),
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(refused).toBeGreaterThanOrEqual(3)
    expect(seen).toHaveLength(4)
    expect(seen.map((document) => document.state)).toEqual(["healthy", "healthy", "unhealthy", "healthy"])
    expect(seen[2]?.error?.code).toBe("queue-line-stalled")
    expect((seen[2]?.facts?.flow as { stalledForMs?: number } | undefined)?.stalledForMs).toBeGreaterThanOrEqual(75)
    expect(seen[2]?.error?.cause).toContain("line not read this round")
    const firstRefusal = (seen[0]?.facts?.flow as { casRefused?: { firstAt?: string } } | undefined)?.casRefused
    const thirdRefusal = (seen[2]?.facts?.flow as { casRefused?: { firstAt?: string } } | undefined)?.casRefused
    expect(firstRefusal?.firstAt).toBeDefined()
    expect(thirdRefusal?.firstAt).toBe(firstRefusal?.firstAt)
    const refusalRows = readdirSync(logs)
      .filter((name) => name.startsWith("q-") && name.endsWith(".jsonl"))
      .flatMap((name) => readRunLog(logs, name.slice(0, -".jsonl".length)))
      .filter((row) => row.kind === "warning" && row.subject === "cas-refused" && row.site === "expire-overrides")
      .sort((a, b) => a.at.localeCompare(b.at))
    expect(refusalRows.map((row) => row.count)).toEqual([1, 2, 3])
    expect(refusalRows[0]).toMatchObject({
      windowBudget: "cas-history-journals",
      windowBudgetJournals: 128,
      windowExhausted: expect.stringMatching(/^q-/u),
    })
    expect(refusalRows[2]).toMatchObject({
      windowBudget: "cas-history-journals",
      windowBudgetJournals: 128,
      windowExhausted: expect.stringMatching(/^q-/u),
    })
    expect(run.stderr()).toContain("cas-history-journals budget (128 journals)")
    expect(seen[2]?.error?.cause).toContain("earlier refusals may lie beyond the cas-history-journals 128 files scan")
    expect(seen[2]?.facts?.flow).not.toHaveProperty("waiting")
    expect((seen[2]?.facts?.flow as { casRefused?: object } | undefined)?.casRefused).not.toHaveProperty("branch")
    expect(seen[3]?.facts?.flow).toHaveProperty("waiting")
    expect(seen[3]?.facts?.flow).not.toHaveProperty("casRefused")
    expect(run.stderr()).toContain("the service retries within 15 s")
  }, 60_000)

  /** @failure 25708: the read-failed retry must not turn unrelated runner faults into an endless healthy loop.
   * @level l2 @consumer Hab supervisor
   */
  it("keeps an unrelated thrown round error terminal", async () => {
    const w = await world()
    const hooks = join(w.workdir, "hooks-disabled")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(join(hooks, "unexpected-hook"), "fixture\n")
    const run = capture(w.work)
    const exit = await queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0 },
      { json: true, workdir: w.workdir },
    )
    expect(exit).toBe(2)
    expect(run.stdout()).toContain("hooks-disabled")
    expect(run.stdout()).toContain("remove the named entries")
    expect(run.stdout()).toContain("another queue round")
    expect(run.stdout()).not.toContain("then run yrd queue run")
  })

  /** @failure A mirror-lock finalizer failure hides the original remote acquisition fault, or its own failure is swallowed.
   * @level l2 @consumer Hab-supervised queue command diagnostics
   * Two independently failing public owners are required: the ordinary terminal-error
   * control above cannot witness the finally path replacing a prior exit result.
   */
  it("retains the remote fault when status invalidation also fails", async () => {
    const w = await world()
    const remote = new Error(
      "git ls-remote failed (128): error: RPC failed; curl 92 HTTP/2 stream 5 reset by server (error 0x8 CANCEL)",
    )
    const finalizer = new Error("status stamp could not be invalidated: mirror repo.lock wait expired")
    const round = vi.spyOn(queueCore, "queueRun").mockRejectedValue(remote)
    const invalidation = vi.spyOn(queueCore, "invalidateMirrorStamp").mockRejectedValue(finalizer)
    const run = capture(w.work)
    try {
      await expect(
        queueCommand(w.work, run.io, { command: "up", intervalSeconds: 0 }, { json: true, workdir: w.workdir }),
      ).rejects.toBe(finalizer)
      expect(round).toHaveBeenCalledOnce()
      expect(invalidation).toHaveBeenCalledOnce()
      expect(run.stdout()).toContain(remote.message)
      expect(records(run)).toContainEqual(
        expect.objectContaining({ exitCode: 2, why: expect.stringContaining(remote.message) }),
      )
    } finally {
      invalidation.mockRestore()
      round.mockRestore()
    }
  })

  it("refreshes the status store and keeps yrd-refreshed-at after idle and merging up rounds (#42713)", async () => {
    const w = await world()
    const storePath = join(w.workdir, "repo")
    const stampPath = join(storePath, queueCore.MIRROR_REFRESHED_AT)
    const remote = (await w.git(["remote", "get-url", "origin"])).trim()
    const runOneUpRound = async () => {
      const stop = new AbortController()
      const run = capture(w.work)
      const code = await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 120,
          stop: stop.signal,
          afterRound: () => stop.abort(),
        },
        { workdir: w.workdir },
      )
      expect(code, run.stderr()).toBe(0)
    }

    await runOneUpRound()
    expect(existsSync(stampPath)).toBe(true)
    const idleInstant = queueCore.mirrorReadInstant(storePath)
    expect(idleInstant).toBeInstanceOf(Date)
    const idleStamp = JSON.parse(readFileSync(stampPath, "utf8")) as {
      asOf?: string
      remote?: string
      refspecs?: string[]
    }
    expect(idleStamp.asOf).toBe(idleInstant?.toISOString())
    expect(idleStamp.remote).toBe("origin")
    expect(queueCore.queueStatusRefspecs("main").every((ref) => idleStamp.refspecs?.includes(ref))).toBe(true)
    const idleList = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        idleList.io,
        { command: "list" },
        { json: true, workdir: w.workdir, localStatusStore: { path: storePath, transport: remote } },
      ),
      idleList.stderr(),
    ).toBe(0)
    expect(JSON.parse(idleList.stdout())).toMatchObject({
      source: "local",
      remote: "not refreshed",
      asOf: idleInstant?.toISOString(),
    })

    const branch = "task/42713-idle-stamp"
    await w.git(["checkout", "--quiet", "-b", branch, "origin/main"])
    writeFileSync(join(w.work, "42713.txt"), "stamp\n")
    await w.git(["add", "42713.txt"])
    await w.git(["commit", "--quiet", "-m", "add 42713"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["push", "--quiet", "origin", branch])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/19", target: { branch: "main", remote: "origin" } })
    await runOneUpRound()
    expect(existsSync(stampPath)).toBe(true)
    const mergedInstant = queueCore.mirrorReadInstant(storePath)
    expect(mergedInstant).toBeInstanceOf(Date)
    expect(mergedInstant!.getTime()).toBeGreaterThanOrEqual(idleInstant!.getTime())
    const localStore = createLocalEventStore(storePath, gitIn(w.work).selection)
    expect((await readBranchHistory(localStore, "main", branch)).history?.state).toMatchObject({
      status: "merged",
      commit: head,
    })
  })

  /** @failure 25946: a second change-ref write between the rival status and its selected history read
   * escaped as an unexpected round error and ended the supervised service with exit 2.
   * The discard must carry the second tip, not the stale status read before that write.
   * @level l2 @consumer Hab's yrd service
   */
  it("keeps up alive when a rival advances the change after its status read", async () => {
    const w = await world(false)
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
    const branch = "task/rival-after-status"
    await oneChange(w, branch)
    const ref = changesRef("main", branch)
    const rivalStore = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const originalBackend = gitomic.createShellBackend
    let firstWrite = false
    let secondWrite = false
    let ignoredTip: string | undefined
    let resumedTip: string | undefined
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      const readHistory = backend.readHistory
      if (publish === undefined || readHistory === undefined) {
        throw new Error("fixture needs Gitomic history and publish")
      }
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          if (!firstWrite && remote === "origin" && updates.some((update) => update.ref === ref)) {
            firstWrite = true
            await setBranchIgnored(rivalStore, { queue: "main", branch, by: "@chief", ignored: true, reason: "rival" })
            ignoredTip = (await readStatus(rivalStore, "main", branch)).tip
          }
          return publish(repo, updates, remote)
        },
        readHistory: async (repo, tips, options) => {
          const history = await readHistory(repo, tips, options)
          if (!secondWrite && ignoredTip !== undefined && tips.length === 1 && tips[0] === ignoredTip) {
            // The selected status still describes ignoredTip; the rival moves it before the next read.
            secondWrite = true
            await setBranchIgnored(rivalStore, { queue: "main", branch, by: "@chief", ignored: false })
            resumedTip = (await readStatus(rivalStore, "main", branch)).tip
          }
          return history
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    const exit = await queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
      { json: true, workdir: w.workdir },
    )
    expect(firstWrite).toBe(true)
    expect(secondWrite).toBe(true)
    expect(resumedTip).toBeDefined()
    expect(resumedTip).not.toBe(ignoredTip)
    expect((await readStatus(rivalStore, "main", branch)).ignored).toBeUndefined()
    expect(exit, `${run.stderr()}\n${run.stdout()}`).toBe(0)
    expect(records(run)).toHaveLength(1)
    expect(records(run)[0]).toMatchObject({ exitCode: 0, merged: [], stuck: [] })
    // Since 57d0645e8 (41355) the round leases the change chain from prePick and does not re-read its history
    // before the push, so the rival is caught by that lease, never by a history-read warning: the round discards
    // the change at the rival's tip and up stays alive.
    const log = readRunLog(join(w.workdir, "logs"), String(records(run)[0]?.run))
    expect(log).toContainEqual(
      expect.objectContaining({ kind: "discarded", branch, reason: expect.stringContaining(`at ${resumedTip} while`) }),
    )
    expect(log.filter((row) => row.kind === "discarded" && row.branch === branch)).toHaveLength(1)
  }, 60_000)

  // 25669 row 2: an event round held open is named on each beat with the phase
  // its own journal says it is in, so `yrd queue health` says where it is.
  it("the beats of an open event round name its phase, from the round's own journal", async () => {
    const w = await world(false)
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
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
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 1) await oneChange(w, "task/long")
          else stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      const heldSince = Date.now()
      const openOf = (document: QueueHealthDocument): unknown =>
        (document.facts?.flow as { roundOpen?: unknown } | undefined)?.roundOpen
      await vi.waitFor(
        () => {
          const beats = published.writes.filter((write) => write.at >= heldSince)
          expect(beats.map((beat) => openOf(beat.document)).at(-1), run.stderr()).toMatchObject({
            phase: expect.stringContaining("setup"),
          })
        },
        { timeout: 10_000 },
      )
      held.release()
      expect(await service, run.stderr()).toBe(0)
      // The round's end clears it: a closed round has no phase.
      expect(openOf(seen.at(-1) as QueueHealthDocument)).toBeUndefined()
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // 25669: the FIRST round after a start has no flow in the loop yet, and it is
  // the round the 09-24 cut-over stood still in. Its own journalled line makes
  // it judgeable: the beats state the waiting count and the phase it is in.
  // C8/33944: reader-only damage tests cannot prove the resident continues,
  // completes its real round, and starts again on the same damaged files.
  it("the first round survives journal damage, names it, and a fresh owner starts on the same files", async () => {
    const w = await world(false)
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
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
    await oneChange(w, "task/first")
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    let completedRun: string | undefined
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterRound: (outcome) => {
          completedRun = outcome.run
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      const heldSince = Date.now()
      await vi.waitFor(
        () => {
          const last = published.writes.filter((write) => write.at >= heldSince).at(-1)
          expect(last?.document.state, "the first owner's readiness is published").toBe("healthy")
          expect(last?.document.facts?.flow, run.stderr()).toMatchObject({
            oldestWaiting: { branch: "task/first" },
            roundOpen: { phase: expect.stringContaining("setup") },
            waiting: 1,
          })
        },
        { timeout: 10_000 },
      )
      const beforeDamage = await readRunnerFacts(w.workdir)
      const firstRun = beforeDamage.latest?.id
      const active = beforeDamage.latest?.activeStep
      expect(firstRun, "the real owner has opened its journal").toBeDefined()
      expect(active?.name, "the actual setup is still held").toContain("setup")
      const path = join(w.workdir, "logs", `${firstRun}.jsonl`)
      const original = readFileSync(path)
      let offset = 0
      const spans = original
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const start = offset
          offset += Buffer.byteLength(line) + 1
          return { start, end: offset, row: JSON.parse(line) as Record<string, unknown> }
        })
      const erased = spans.find((span) => span.row.kind === "queue")
      const survivor = spans.find(
        (span) => span.row.kind === active?.kind && span.row.name === active?.name && span.row.end === undefined,
      )
      expect(erased, "the writer supplies a non-header record to overwrite").toBeDefined()
      expect(survivor, "a later actual step, not a fabricated record, must survive").toBeDefined()
      expect(erased!.end).toBeLessThanOrEqual(survivor!.start)
      const damaged = Buffer.concat([original, Buffer.alloc(32)])
      damaged.fill(0, erased!.start, erased!.end)
      writeFileSync(path, damaged)
      expect(readFileSync(path).subarray(survivor!.start, survivor!.end)).toEqual(
        original.subarray(survivor!.start, survivor!.end),
      )
      const damagedSince = Date.now()
      const listed = capture(w.work)
      expect(
        await queueCommand(w.work, listed.io, { command: "list", all: true }, { json: true, workdir: w.workdir }),
        listed.stderr(),
      ).toBe(0)
      const document = records(listed)[0] as { execution: ExecutionDocument<unknown> }
      const diagnostic = JSON.stringify(localExecution(document.execution))
      expect(diagnostic, "the public queue read must name the damaged record").toContain("leading NUL bytes")
      expect(diagnostic).toContain(firstRun)
      await vi.waitFor(
        () => {
          const last = published.writes.filter((write) => write.at >= damagedSince).at(-1)
          expect(last?.document.state, "the damaged owner stays healthy while the real check is held").toBe("healthy")
          expect(last?.document.facts?.flow, run.stderr()).toMatchObject({
            roundOpen: { phase: expect.stringContaining("setup") },
          })
        },
        { timeout: 10_000 },
      )
      expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.name).toBe(active?.name)
      held.release()
      await vi.waitFor(() => expect(completedRun, "the damaged first round actually completes").toBe(firstRun), {
        timeout: 20_000,
      })
      expect(await service, run.stderr()).toBe(0)
      const restarted = capture(w.work)
      const nextStop = new AbortController()
      let freshRound: string | undefined
      let freshHealth: QueueHealthDocument | undefined
      try {
        expect(
          await queueCommand(
            w.work,
            restarted.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: nextStop.signal,
              afterHealth: (document) => {
                freshHealth = document
              },
              afterRound: (outcome) => {
                freshRound = outcome.run
                nextStop.abort()
              },
            },
            { json: true, workdir: w.workdir },
          ),
          restarted.stderr(),
        ).toBe(0)
        expect(freshRound, "the second owner produces a new round, not the first run's history").toBeDefined()
        expect(freshRound).not.toBe(firstRun)
        expect(freshHealth?.state, "the new owner's readiness is published").toBe("healthy")
      } finally {
        nextStop.abort()
      }
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // T2 (F4). ONE freshness rule for every write, event-driven and heartbeat
  // alike, so overdue means exactly one thing: the writer stopped writing.
  it("a writer that stops writing reads overdue only after interval plus grace, never before", async () => {
    const { exit, stderr, workdir, writes } = await idleService()
    expect(exit, stderr).toBe(0)
    for (const { document } of writes) {
      const declared = Date.parse(String(document.facts?.staleAfter)) - Date.parse(String(document.facts?.writtenAt))
      expect(declared, `staleAfter - writtenAt in ${JSON.stringify(document)}`).toBe(WINDOW)
    }
    // The document left on disk is the last one published: the probe below reads the writer's final word.
    const last = writes.at(-1)?.document
    expect(same(last, parseQueueHealthDocument(readFileSync(join(workdir, "service-health.json"), "utf8")))).toBe(true)
    const writtenAt = Date.parse(String(last?.facts?.writtenAt))
    const at = (ms: number) => new Date(writtenAt + ms)
    // Believed through the instant interval plus grace runs out...
    expect((await readQueueHealth(workdir, SERVICE, at(WINDOW))).error?.code).toBeUndefined()
    // ...and overdue the millisecond after, whatever the round budget says.
    expect((await readQueueHealth(workdir, SERVICE, at(WINDOW + 1))).error?.code).toBe("queue-round-overdue")
  }, 30_000)

  // T3 (@cto amendment 2). A stuck change stops the line and the service holds
  // it. Every document across the hold, heartbeats included, reads the stop and
  // pages it — never overdue, which would say the writer died.
  it("a stopped line reads stopped, never overdue, across a long hold, heartbeat writes included", async () => {
    const w = await world()
    // Publication is a separate boundary from the pure health builder: a
    // producer-local formatter must not bind the shared document to this clone.
    const viewer = join(dirname(w.work), "health-viewer")
    await gitIn(dirname(w.work))(["clone", "--quiet", w.work, viewer])
    const viewerHealth = join(viewer, "health")
    mkdirSync(viewerHealth)
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    const head = await oneChange(w, "task/stuck")
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    run.io.formatYrdCommand = (argv, cwd) => `producer-host ${cwd} yrd ${argv.join(" ")}`
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const roundEnds: number[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        // Three seconds between holding rounds: idle time only a heartbeat
        // covers, since it outlasts the 1.6s window below. The grace is wider
        // than HEARTBEAT's so a loaded CI runner holding this in-process loop
        // for ~0.5s reads as a slow writer, not an overdue one (26352).
        intervalSeconds: 3,
        stop: stop.signal,
        heartbeatIntervalMs: HEARTBEAT.heartbeatIntervalMs,
        heartbeatGraceMs: 1_500,
        afterHealth: (document) => {
          seen.push(document)
          roundEnds.push(published.writes.length - 1)
          // The round that stuck, and two that hold the stop.
          if (seen.length === 3) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(seen.length, run.stderr()).toBeGreaterThan(0), { timeout: 20_000 })
      const bytes = readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8")
      expect(bytes, "published health must not contain the producing clone's command context").not.toContain(w.work)
      expect(bytes).not.toContain("producer-host")
      writeFileSync(join(viewerHealth, QUEUE_HEALTH_DOCUMENT), bytes)
      const remoteReading = await readQueueHealth(viewerHealth, SERVICE, new Date(String(seen[0]?.facts?.writtenAt)))
      expect(remoteReading.error?.code).toBe("queue-round-stuck")
      expect(remoteReading.error?.resolution).toEqual(seen[0]?.error?.resolution)
      expect(remoteReading.facts?.stopped).toEqual(seen[0]?.facts?.stopped)
      const heldSince = Date.now()
      const readings: QueueHealthDocument[] = []
      while (seen.length < 3) {
        readings.push(await readQueueHealth(w.workdir, SERVICE))
        await delay(25)
      }
      expect(await service, run.stderr()).toBe(0)
      expect(
        roundEnds.filter((index) => index >= 0),
        "the recorder caught every round's own write",
      ).toHaveLength(3)
      const stopped = { by: "yrd", cause: "stuck", change: `task/stuck@${head}`, since: expect.any(String) }
      expect(seen[0]?.error?.code).toBe("queue-round-stuck")
      expect(seen[0]?.facts?.stopped).toEqual(stopped)
      // The supervisor's reading, every 25ms of the hold: the stop's page, never an overdue one.
      expect(readings.length).toBeGreaterThan(0)
      expect([...new Set(readings.map((reading) => reading.error?.code ?? reading.state))]).toEqual([
        "queue-round-stuck",
      ])
      for (const reading of readings) expect(reading.facts?.stopped).toEqual(stopped)
      // The idle time was covered by heartbeats, and every one carried the stop.
      const beats = published.writes.filter((write, index) => write.at >= heldSince && !roundEnds.includes(index))
      expect(beats.length, "heartbeat documents published while the stopped line was held").toBeGreaterThanOrEqual(2)
      for (const beat of beats) expect(stateOf(beat.document)).toEqual(stateOf(seen[0]))
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // T4, the loop's own writes (D2). hab decides from `facts.runner` whether a
  // start may proceed; a document without it reads as absent identity, which
  // is today's conflict. The start, each heartbeat and each round's end name
  // their writer.
  it("every document names its writer in hab's shape: the start, each heartbeat, each round end", async () => {
    const { exit, roundEnds, stderr, writes } = await idleService()
    expect(exit, stderr).toBe(0)
    for (const { document } of writes) expectRunner(document)
    // Not vacuously: each kind of write was among them.
    const [firstRoundEnd = -1] = roundEnds
    expect(firstRoundEnd, "documents published before round 1 ended").toBeGreaterThan(0)
    expect(
      writes.length - firstRoundEnd - roundEnds.length,
      "heartbeat documents published after round 1 ended",
    ).toBeGreaterThan(0)
  }, 30_000)

  /**
   * A relaunch that waits for a checkout which does not come: the target
   * records b, the runtime's own checkout stays at a, and the stall alarm fires
   * on a 50ms cap. Once it has, the checkout lands and the loop exits 0.
   */
  async function stalledRelaunch(): Promise<Readonly<{ exit: number; output: string; writes: readonly Published[] }>> {
    const w = await gitlinkWorld()
    await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
    await w.git(["commit", "--quiet", "-m", "target records b, checkout does not follow"])
    await w.git(["push", "--quiet", "origin", "main"])
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const service = w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        relaunchWaitCapMs: 50,
        ...HEARTBEAT,
        afterRound: () => stop.abort(),
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("relaunch-wait-stalled"), { timeout: 8000 })
      const waitingAt = Date.now()
      const writesBeforeHold = published.writes.length
      // The checkout is deliberately unchanged for two belief windows. This
      // checks the wait's heartbeat, separately from cleanup after exit decision.
      await delay(2 * WINDOW)
      const duringWait = published.writes.slice(writesBeforeHold)
      expect(duringWait.length, "health publications continue while the checkout is unchanged").toBeGreaterThan(1)
      const latest = duringWait.at(-1)?.document
      for (const { document } of duringWait) {
        expect(document.facts).toMatchObject({
          waitingForCheckout: "submodule",
          waitingTarget: w.b,
          waitingCheckoutHead: w.a,
        })
      }
      expect(Date.parse(String(latest?.facts?.writtenAt))).toBeGreaterThan(waitingAt)
      expect(Date.parse(String(latest?.facts?.staleAfter))).toBeGreaterThan(Date.now())
      const sub = gitIn(join(w.work, "submodule"))
      await sub(["fetch", "--quiet", "origin", "main"])
      await sub(["checkout", "--quiet", w.b])
      const exit = await service
      return { exit, output: `${run.stdout()}\n${run.stderr()}`, writes: [...published.writes] }
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }

  // T4, the relaunch wait's writes (D2). The wait replaces a round and writes
  // its own documents — the announcement and the stall page — and a start gate
  // reading either must find the writer named there too.
  it("the relaunch wait's documents, the announcement and the stall page, name their writer too", async () => {
    const { exit, output, writes } = await stalledRelaunch()
    expect(exit, output).toBe(0)
    const announced = writes.filter(
      ({ document }) => document.state === "healthy" && document.facts?.waitingForCheckout === "submodule",
    )
    const stalled = writes.filter(({ document }) => document.error?.code === "queue-relaunch-stalled")
    expect(announced.length, "relaunch-wait announcements published").toBeGreaterThan(0)
    expect(stalled.length, "relaunch-stalled pages published").toBeGreaterThan(0)
    expect(String(stalled[0]?.document.error?.cause ?? "")).toContain("next landing tick")
    expect(String(stalled[0]?.document.error?.cause ?? "")).toContain("landing-batch")
    for (const { document } of writes) expectRunner(document)
  }, 30_000)

  // F3. The stall page is the one document that never said whether the line is
  // stopped, and the stop fact is always present precisely so that its absence
  // can never be read as running (pause.ts `stopFact`). It carries the last
  // known stop, which on a line nothing stopped is none.
  it("the relaunch-stalled page carries the stop fact, like every other document", async () => {
    const { exit, output, writes } = await stalledRelaunch()
    expect(exit, output).toBe(0)
    const stalled = writes.filter(({ document }) => document.error?.code === "queue-relaunch-stalled")
    expect(stalled.length, "relaunch-stalled pages published").toBeGreaterThan(0)
    for (const { document } of stalled) expect(document.facts, JSON.stringify(document)).toHaveProperty("stopped", null)
  }, 30_000)

  // 31335. A test that times out leaves its loop running; vitest then runs afterEach, which used to delete the
  // fixture root under it. The loop journaled into the missing root and printed "could not journal warning", so the
  // output guard reported the same test a second time. Cleanup must stop the loop before the root goes.
  /** @failure Fixture cleanup deleted a root a still-running service journals into. @level l2 */
  it("fixture release stops a still-running service before deleting its root, so it writes nothing after", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    let firstHealth!: () => void
    const healthy = new Promise<void>((resolve) => (firstHealth = resolve))
    let settled = false
    const service = queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, ...HEARTBEAT, afterHealth: () => firstHealth() },
      { json: true, workdir: w.workdir },
    ).finally(() => {
      settled = true
    })
    await healthy
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      // What afterEach runs when this test's own body has timed out: the test never aborted its stop.
      await releaseFixtures()
      const writtenDuringRelease = stderr.mock.calls.map(([chunk]) => String(chunk)).join("")
      expect(settled, "release ended the loop before it returned").toBe(true)
      expect(existsSync(w.workdir), "the root is gone once release returns").toBe(false)
      await service.catch(() => undefined)
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join("")
      expect(written, "the loop wrote nothing after its fixture root was released").toBe(writtenDuringRelease)
      expect(written).not.toContain("could not journal")
    } finally {
      stderr.mockRestore()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // T5 (F1). Before round 1 opens the loop has already written. Without it,
  // hab's readiness (D5) waits out a long first round against an absence or a
  // predecessor's document.
  it("writes its first document at start, before round 1 opens, saying the line runs", async () => {
    const w = await world()
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
    await oneChange(w, "task/first")
    using published = await publishedHealth(w.workdir, held.started)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: (document) => {
          seen.push(document)
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      expect(seen, "round 1 is still open").toHaveLength(0)
      // What readiness reads while round 1 is open: this loop's own document, not an absence.
      const reading = await readQueueHealth(w.workdir, SERVICE)
      expect(reading.state, JSON.stringify(reading)).toBe("healthy")
      const [first] = published.writes
      expect(first?.setupStarted, "the first document was published before round 1's setup began").toBe(false)
      expect(first?.document).toMatchObject({
        state: "healthy",
        verdict: { kind: "running" },
        facts: { stopped: null },
      })
      expectRunner(first?.document)
      held.release()
      expect(await service, run.stderr()).toBe(0)
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // 25430 witness. The supervisor writes its stop intent BEFORE the signal; the
  // service's termination handler reads it and leaves one last document naming
  // who stopped it and why, then re-raises. The port stands in for SIGTERM: a
  // real one would end the test runner.
  it("a graceful stop writes its supervisor's stop reason into the last document, then re-raises", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-")), "intent.json")
    const at = new Date().toISOString()
    writeFileSync(intentFile, `${JSON.stringify({ verb: "stop", by: "@chief", reason: "cutover", at })}\n`)
    let terminate: (() => void) | undefined
    let reraised = 0
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt: at,
          stop: stop.signal,
          ...HEARTBEAT,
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
          afterHealth: (document) => {
            seen.push(document)
            terminate?.()
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(reraised).toBe(1)
    expect(terminate, "the handler unsubscribed itself before re-raising").toBeUndefined()
    // The start read the same file and found a STOP record: keyed on the verb,
    // it is not this start's reason, so the default stands.
    expect(seen[0]?.facts).toMatchObject({ serviceStarted: { reason: "started" } })
    expect(seen[0]?.facts?.serviceStarted).not.toHaveProperty("by")
    const last = JSON.parse(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8")) as QueueHealthDocument
    expect(last).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceStopped: { by: "@chief", reason: "cutover", since: at },
        why: `stopped by @chief since ${at}: cutover`,
      },
    })
    expect(last.facts).not.toHaveProperty("staleAfter")
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({ state: "absent" })
  }, 30_000)

  /** @failure A signal without a supervisor stop intent was labeled as a graceful stop with no reason. @level l2 */
  it("writes an uncommanded SIGTERM as a terminal signal, then re-raises", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    let terminate: ((signal?: NodeJS.Signals) => void) | undefined
    let reraised: NodeJS.Signals | undefined
    let subscribedAfterSignal = false
    const env = { ...process.env }
    delete env.HAB_UNIT_INTENT_FILE
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          terminate: {
            on: (handler) => {
              terminate = handler
              return () => {
                terminate = undefined
              }
            },
            reraise: (signal) => {
              reraised = signal
            },
          },
          afterHealth: () => {
            terminate?.("SIGTERM")
            subscribedAfterSignal = terminate !== undefined
            stop.abort()
          },
        },
        { env, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)
    expect(subscribedAfterSignal, "the next signal must use the process default while publication is pending").toBe(
      false,
    )
    expect(reraised).toBe("SIGTERM")
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({
      state: "absent",
      facts: { serviceExited: { kind: "signal", signal: "SIGTERM" } },
    })
  }, 30_000)

  // 25430 fix-forward (@cto 16ab7d00). A stop intent written before this process
  // started (stale from a prior run), or one with a missing or unparseable `at`,
  // is rejected as "no intent": the last document names the uncommanded signal
  // and the rejected intent, without borrowing yesterday's operator reason.
  it("a stale or unparseable stop intent leaves a terminal signal, never an invented graceful stop", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-stale-")), "intent.json")
    // Stale: written yesterday before this process started.
    const staleAt = "2026-09-23T20:00:00.000Z"
    const startedAt = new Date().toISOString()
    writeFileSync(
      intentFile,
      `${JSON.stringify({ verb: "stop", by: "@chief", reason: "yesterday maintenance", at: staleAt })}\n`,
    )
    let terminate: (() => void) | undefined
    let reraised = 0
    const run = capture(w.work)
    const stop = new AbortController()
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt,
          stop: stop.signal,
          ...HEARTBEAT,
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
          afterHealth: () => {
            terminate?.()
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(reraised).toBe(1)
    const lastStale = JSON.parse(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8")) as QueueHealthDocument
    expect(lastStale).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: {
          kind: "signal",
          signal: "SIGTERM",
          detail: expect.stringContaining("before this process started"),
        },
      },
    })
    expect(lastStale.facts?.serviceStopped).toBeUndefined()

    // Missing / unparseable at: also treated as no intent (no fallback to now)
    const stop2 = new AbortController()
    const run2 = capture(w.work)
    writeFileSync(intentFile, `${JSON.stringify({ verb: "stop", by: "@chief", reason: "no timestamp" })}\n`)
    expect(
      await queueCommand(
        w.work,
        run2.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt,
          stop: stop2.signal,
          ...HEARTBEAT,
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
          afterHealth: () => {
            terminate?.()
            stop2.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run2.stderr(),
    ).toBe(0)

    const lastMissingAt = JSON.parse(
      readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"),
    ) as QueueHealthDocument
    expect(lastMissingAt).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: { kind: "signal", signal: "SIGTERM", detail: expect.stringContaining("no valid timestamp") },
      },
    })
    expect(lastMissingAt.facts?.serviceStopped).toBeUndefined()
  }, 30_000)

  // 25466. `hab up yrd --reason` writes the start intent before the spawn; the
  // first document this start writes names who started it and why.
  it("the first document after a start with a reason carries that start's by and reason", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-")), "intent.json")
    const at = new Date().toISOString()
    writeFileSync(intentFile, `${JSON.stringify({ verb: "start", by: "@chief", reason: "cutover restart", at })}\n`)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt: at,
          stop: stop.signal,
          ...HEARTBEAT,
          afterHealth: (document) => {
            seen.push(document)
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(seen[0]?.facts).toMatchObject({ serviceStarted: { by: "@chief", reason: "cutover restart", since: at } })
  }, 30_000)

  // 25502. A start intent states its own freshness bound; a respawn without a
  // fresh intent reads as no intent, attributing the runner to plain "started".
  it("a respawn without a fresh intent reads as no intent (25502)", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-")), "intent.json")
    const at = "2026-09-24T07:00:00.000Z"
    writeFileSync(
      intentFile,
      `${JSON.stringify({ verb: "start", by: "@chief", reason: "cutover restart", at, freshnessSeconds: 60 })}\n`,
    )
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const respawnStartedAt = "2026-09-24T07:01:10.000Z" // 70s later > 60s bound
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt: respawnStartedAt,
          stop: stop.signal,
          ...HEARTBEAT,
          afterHealth: (document) => {
            seen.push(document)
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(seen[0]?.facts?.serviceStarted).toEqual({ reason: "started", since: respawnStartedAt })
    expect(seen[0]?.facts?.serviceStarted).not.toHaveProperty("by")
  }, 30_000)

  // T5, the stop half (F1). A line already stopped at start says so from the
  // first document: `stopped: null` for the length of round 1 would be the lie
  // the always-present stop fact exists to prevent.
  it("the first document names a stop that already stands at start", async () => {
    const w = await world()
    expect(
      await queueCommand(
        w.work,
        capture(w.work).io,
        { by: "@chief", command: "pause", reason: "inspecting" },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const roundEnds: number[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: (document) => {
          seen.push(document)
          roundEnds.push(published.writes.length - 1)
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    const [roundEnd = -1] = roundEnds
    expect(roundEnd, "the recorder caught round 1's own write").toBeGreaterThanOrEqual(0)
    const stopped = { by: "@chief", cause: "operator", change: null, since: expect.any(String) }
    expect(seen[0]?.facts?.stopped).toEqual(stopped)
    const beforeRound = published.writes.slice(0, roundEnd)
    expect(beforeRound.length, "documents published before round 1 ended").toBeGreaterThan(0)
    for (const { document } of beforeRound) {
      expect(document.facts?.stopped, JSON.stringify(document)).toEqual(seen[0]?.facts?.stopped)
    }
  }, 30_000)
})

/**
 * @failure  A code host having a bad minute and a change that must never merge
 *           are recorded with the SAME reason, `yrd-setup-unusable`, so a person
 *           reading the queue cannot tell an outage from a break — and the
 *           fleet's only delivery mechanism stops on either. Measured
 *           2026-09-11: one GitHub 504 during `bun install` cost 19m47s
 *           (@i/10-yrd/24486 rows 2 and 3).
 * @level    l2 (a real remote, a clone, and a real setup command that fails)
 * @consumer whoever reads `yrd queue list` during an outage · the submitter who
 *           would otherwise go looking for a defect in their own change
 */
describe("an unreachable remote is recorded as its own reason (@i/10-yrd/24486)", () => {
  /** A setup that fails, printing whatever the test wants it to print. */
  function failingSetup(dir: string, name: string, line: string): string {
    const script = join(dir, `${name}.sh`)
    writeFileSync(script, ["#!/bin/sh", `echo '${line}' >&2`, "exit 1", ""].join("\n"))
    chmodSync(script, 0o755)
    return script
  }

  /** The stored reason for the one change in the line, as `queue list` reports it. */
  async function reasonFor(w: World, branch: string): Promise<Readonly<{ reason?: string; guidance?: string }>> {
    const listed = capture(w.work)
    expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const document = records(listed)[0] as {
      published: { changes: readonly Record<string, unknown>[] }
      execution: ExecutionDocument<{ runs: readonly Record<string, unknown>[] }>
    }
    const rows = document.published.changes
    const row = rows.find((entry) => entry.branch === branch)
    expect(row, JSON.stringify(rows)).toBeDefined()
    // The recorded guidance is the run's own `next`, carried by execution.
    const run = localExecution(document.execution).runs.find((entry) => entry.branch === branch)
    const incident = run?.incident as { code?: string; next?: string } | undefined
    return {
      // A run's own code is the stored reason; the published row's prose is
      // the event fold's fallback when no run recorded one.
      reason: incident?.code ?? (run?.reason as string | undefined) ?? (row?.reason as string | undefined),
      guidance: incident?.next,
    }
  }

  async function roundWithSetup(w: World, branch: string, setup: string): Promise<void> {
    await redeclare(w, `setup: ${setup}\n`)
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "work.txt"), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    const run = capture(w.work)
    expect(await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir })).toBe(2)
  }

  // ROW 2. The measured specimen, reproduced: the record says the remote could
  // not be reached, and says which signature it saw.
  it("26175: says yrd-setup-unreachable, and names the signature it matched", async () => {
    const w = await world()
    const line = "error: GET https://api.github.com/repos/beorn/verify-publishable/tarball/ef92031daa - 504"
    await roundWithSetup(w, "task/upstream-504", failingSetup(w.workdir, "upstream-504", line))
    const stored = await reasonFor(w, "task/upstream-504")
    expect(stored.reason).toBe("yrd-setup-unreachable")
    // And it tells the submitter their change is not the problem, which is the
    // whole point of separating the two reasons.
    expect(String(stored.guidance)).toContain("nothing here is the change's fault")
    expect(String(stored.guidance)).toContain("http-5xx")
  })

  // ROW 3, THE NEGATIVE CONTROL, and the half that matters: a setup failure that
  // is not transport-shaped must still be billed exactly as before. A classifier
  // that is too generous does not fail loudly — it relabels real breaks as
  // outages, and then they are retried forever instead of being fixed.
  it("26175: a real break still says yrd-setup-unusable and still tells you to repair it", async () => {
    const w = await world()
    const line = "error: lockfile had changes, but lockfile is frozen"
    await roundWithSetup(w, "task/real-break", failingSetup(w.workdir, "real-break", line))
    const stored = await reasonFor(w, "task/real-break")
    expect(stored.reason).toBe("yrd-setup-unusable")
    expect(String(stored.guidance)).toContain("repair the queue setup")
    expect(String(stored.guidance)).not.toContain("nothing here is the change's fault")
  })

  // The distinction yrd already paid for one layer up, asserted here too: a
  // remote that ANSWERED 404 holds an answer, not a fault. Retrying it forever
  // would stop the queue on a component commit that never left somebody's bay.
  it("26175: a 404 is an answer, not an unreachable remote", async () => {
    const w = await world()
    const line = "error: GET https://api.github.com/repos/beorn/x/tarball/deadbeef - 404"
    await roundWithSetup(w, "task/answered-404", failingSetup(w.workdir, "answered-404", line))
    expect((await reasonFor(w, "task/answered-404")).reason).toBe("yrd-setup-unusable")
  })
})

/**
 * @failure  A stopped line has no way out but a person's hand. The fix that
 *           would unstick it waits in line BEHIND the stuck change, which a
 *           stopped line never reaches; the one verb that runs work out of turn,
 *           `yrd queue run`, takes the whole line in order; so the operator
 *           either resumes a queue that is still broken or pushes the fix around
 *           the queue.
 * @level    l2 (a real remote and a clone; the CLI driven as the shell runs it,
 *           argv in and exit code out, with the queue's workdir named inside the
 *           world)
 * @consumer the operator, who asked to "run yrd merge without even running a
 *           queue" (2026-09-16) · every seat unsticking a stopped line · every
 *           submitter whose change waits behind a stuck one
 */
describe("yrd merge, the verb beside submit (ADR-0015 decision 5)", () => {
  type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>

  /** The CLI as the shell runs it, standing in the world's clone: argv in, exit code and both streams out. */
  async function yrd(w: World, ...args: string[]): Promise<Ran> {
    const run = capture(w.work)
    const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], run.io)
    return {
      exitCode,
      report: `yrd ${args.join(" ")} exited ${String(exitCode)}\n--- stdout ---\n${run.stdout()}\n--- stderr ---\n${run.stderr()}`,
      stderr: run.stderr(),
      stdout: run.stdout(),
    }
  }

  /**
   * This file's world with the queue's workdir named in the clone's own config,
   * so every queue command the shell runs keeps its owned clone, journal and
   * worktrees inside the world and never under the host's state directory.
   */
  async function verbWorld(eventQueue = true): Promise<World> {
    const w = await world(eventQueue)
    await w.git(["config", "yrd.workdir", w.workdir])
    vi.stubEnv("YRD_WORKDIR", w.workdir)
    await w.git(["remote", "set-head", "origin", "main"])
    return w
  }

  /** A branch off main carrying one file of its own, not submitted; answers its head. */
  async function branchWith(w: World, branch: string, file: string): Promise<string> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, file), `${file}\n`)
    await w.git(["add", file])
    await w.git(["commit", "--quiet", "-m", `${branch}: ${file}`])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    return head
  }

  it("merges a submitted branch with the same explicit opaque issue binding", async () => {
    const w = await verbWorld()
    await branchWith(w, "task/26050", "change.txt")
    await w.git(["checkout", "--quiet", "task/26050"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "first binding\n\nRefs: @km/storage/26050-full"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "repeat binding\n\nRefs: @km/storage/26050-full"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/26050",
      submitter: "fixture",
      target: { branch: "main", remote: "origin" },
    })
    const merged = await yrd(w, "merge", "task/26050")
    expect(merged.exitCode, merged.report).toBe(0)
    expect(await onMain(w, head)).toBe(true)
  })

  // hh 43062: `yrd submit` prints "submit requested locally (request <id>)", and a seat handed that id to merge.
  // Merge refused with "run yrd submit '<id>'", a command that reads the id as a branch and fails. A request id the
  // queue's intake records resolves to the branch it names, and merge proceeds on that branch.
  it("merges by a local submit request id, resolving it to the branch the request names (#43062)", async () => {
    const w = await verbWorld()
    const head = await submitted(w, "task/43062", "request-id.txt")
    const { file } = writeQueueIntent(await workdirOf(w.git, { cwd: w.work }), {
      intent: "submit",
      queue: "main",
      branch: "task/43062",
      head,
      authorPath: w.work,
      submitter: "@dev/4",
      uid: process.getuid?.() ?? 0,
      at: new Date().toISOString(),
    })
    const id = basename(file, ".json")
    expect(id).toMatch(/^submit-43062-[0-9a-f]{8}$/)

    const merged = await yrd(w, "merge", id)

    expect(merged.stderr, merged.report).not.toContain(`run yrd submit ${shellQuote(id)}`)
    expect(merged.stderr, merged.report).toContain(`request ${id} names task/43062`)
    expect(merged.exitCode, merged.report).toBe(0)
    expect(await onMain(w, head), merged.report).toBe(true)
  })

  // hh #43242: in the 12-09 hand drain, `yrd merge task/43104 --json` merged and then spent 13 min in its post-merge
  // close pass. Its stderr never said the change merged: the only line a watcher could wait for was the per-environment
  // "after terminal ending of <branch>", which a change with no environment of its own never gets. A stop in that pass
  // left `queue list` reading merged changes as queued, because nothing but the service's tick refreshes the store the
  // list answers from. The merge names its own ending on stderr, and the store names the merge, before cleanup runs.
  it("says its own change merged on stderr under --json, and refreshes the store the list reads (#43242)", async () => {
    const w = await verbWorld()
    const branch = "task/43242-no-env"
    const head = await submitted(w, branch, "no-env.txt")
    await fillStatusStore(w.work)
    const listRepo = join(await workdirOf(w.git, { cwd: w.work }), "repo")
    const listStore = createLocalEventStore(listRepo, gitIn(w.work).selection)
    const listed = async () => (await readBranchHistory(listStore, "main", branch)).history?.state.status
    expect(await listed()).toBe("queued")

    const merged = await yrd(w, "merge", branch, "--json")

    expect(merged.exitCode, merged.report).toBe(0)
    const landing = await mainAt(w)
    const endings = merged.stderr.split("\n").filter((line) => line.includes(`${branch}@${head} merged`))
    expect.soft(endings, merged.report).toEqual([`yrd: ${branch}@${head} merged at ${landing.slice(0, 12)}`])
    expect(await listed(), merged.report).toBe("merged")
    expect(queueCore.mirrorReadInstant(listRepo), merged.report).toBeInstanceOf(Date)
  })

  /** The same branch, submitted. */
  async function submitted(w: World, branch: string, file: string): Promise<string> {
    const head = await branchWith(w, branch, file)
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    return head
  }

  /** The remote's main, fetched. */
  async function mainAt(w: World): Promise<string> {
    const tip = await readRemoteCommit(w.git, "origin", "refs/heads/main")
    if (tip === undefined) throw new Error("the world's remote carries no main")
    return tip
  }

  /** Whether the remote's main carries `head`: the one reading of merged that no record can fake. */
  async function onMain(w: World, head: string): Promise<boolean> {
    return (await w.git(["merge-base", head, await mainAt(w)])).trim() === head
  }

  /** The same event stop that queue list and the runner read. */
  async function stopOf(w: World): Promise<unknown> {
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const { stop } = await readEventOps(store, w.git, "main", await mainAt(w))
    return stop === undefined
      ? null
      : {
          by: stop.by,
          cause: stop.cause,
          change: stop.change === undefined ? null : `${stop.change.branch}@${stop.change.head}`,
        }
  }

  /**
   * A check the target declares at submit whose verdict the tree decides: it
   * fails (exit 1) while the tree carries `fails.txt`, cannot judge (exit 2,
   * stuck) until the tree carries `repaired.txt`, and never while the tree
   * carries `sticks-again.txt`. Every judgement appends the worktree it ran in,
   * so a case can count how often one head was judged.
   */
  function gate(w: World): Readonly<{ declaration: string; judgements: (subject: string) => number }> {
    const log = join(dirname(w.workdir), "gate-judgements.log")
    const script = join(dirname(w.workdir), "gate.sh")
    writeFileSync(log, "")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        // The pooled tree (#28503) is ONE directory for every change, so the
        // path no longer names the judged change; the change's own file does.
        `if [ -e stuck.txt ]; then echo "subject=stuck" >> "${log}"; else echo "subject=fix" >> "${log}"; fi`,
        "if [ -f fails.txt ]; then echo 'this tree fails the gate' >&2; exit 1; fi",
        "if [ -f repaired.txt ] && [ ! -f sticks-again.txt ]; then exit 0; fi",
        "echo 'the gate cannot judge this tree: it needs repaired.txt and no sticks-again.txt' >&2",
        "exit 2",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    return {
      declaration: `checks:\n  - gate:\n      on: [submit]\n      run: ${script}\n`,
      judgements: (subject) =>
        readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line === `subject=${subject}`).length,
    }
  }

  // ACCEPTANCE: the exit is the named change's state once merge is done — 1 when
  // it ended failed, 0 when its head is on the target, 2 for anything else.
  it.each([
    { file: "fails.txt", ending: "failed", exit: 1, verdict: "fails its check" },
    { file: "cannot-judge.txt", ending: "stuck", exit: 2, verdict: "has a check that cannot judge it" },
    { file: "passes.txt", ending: "merged", exit: 0, verdict: "passes" },
    { file: "deferred.txt", ending: "queued", exit: 2, verdict: "defers its check" },
  ])("a change that $verdict reads $ending, and yrd merge exits $exit", async ({ file, ending, exit }) => {
    const w = await verbWorld()
    const script = join(dirname(w.workdir), "verdict.sh")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        "if [ -f fails.txt ]; then echo 'this change fails the verdict' >&2; exit 1; fi",
        "if [ -f cannot-judge.txt ]; then echo 'the verdict cannot judge this change' >&2; exit 2; fi",
        'if [ -f deferred.txt ]; then echo \'YRD-CHECK-RESULT {"result":"deferred","reason":"too wide","projectedMs":3600000,"boundMs":1800000}\'; exit 3; fi',
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    await redeclare(
      w,
      `checks:\n  - verdict:\n      on: [submit]\n      run: ${script}\n      long: {timeoutMs: 5400000}\n`,
    )
    const head = await submitted(w, "task/judged", file)

    // The queue has admitted the head; merge judges that existing change.
    const merged = await yrd(w, "merge", "task/judged")

    const judged = await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/judged")
    expect(judged, merged.report).toMatchObject({ commit: head, status: ending })
    expect(merged.exitCode, merged.report).toBe(exit)
    if (ending === "queued") {
      // A deferred merge is the live retry boundary; prior ending rows never
      // reach it, so they cannot catch a bare command losing host/cwd/queue.
      const retry = capture(w.work)
      retry.io.cwd = dirname(w.work)
      const commands: { argv: readonly string[]; cwd: string }[] = []
      retry.io.formatYrdCommand = (argv, cwd) => {
        commands.push({ argv, cwd })
        return "host-selected-merge-retry"
      }
      expect(
        await queueCommand(
          w.work,
          retry.io,
          { command: "merge", branch: "task/judged", submitter: "test-submitter" },
          { workdir: w.workdir },
        ),
      ).toBe(2)
      expect.soft(retry.stderr()).toContain("host-selected-merge-retry")
      expect.soft(commands).toContainEqual({
        argv: ["merge", "task/judged", "--queue", `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`],
        cwd: dirname(w.work),
      })
      const unavailable = capture(w.work)
      expect(
        await queueCommand(
          w.work,
          unavailable.io,
          { command: "merge", branch: "task/not-submitted", submitter: "test-submitter" },
          { workdir: w.workdir },
        ),
      ).toBe(2)
      expect.soft(unavailable.stderr()).toContain("run yrd submit 'task/not-submitted' --queue")
      expect.soft(unavailable.stderr()).not.toContain("run yrd merge")
    }
  })

  // ACCEPTANCE: on a line a stuck change stopped, the fix that sits BEHIND it
  // merges through every check, then the stuck head is judged exactly once more
  // on the repaired target, and its passing lifts the stop.
  it("merging the fix re-judges the stuck head once, and the stop lifts when it passes", async () => {
    const w = await verbWorld()
    const check = gate(w)
    await redeclare(w, check.declaration)
    const stuckHead = await submitted(w, "task/stuck", "stuck.txt")
    const fixHead = await branchWith(w, "task/fix", "repaired.txt")
    const stuck = await yrd(w, "queue", "run", "--json")
    expect(stuck.exitCode, stuck.report).toBe(2)
    expect(await stopOf(w)).toMatchObject({ by: "yrd", cause: "stuck", change: `task/stuck@${stuckHead}` })
    expect(check.judgements("stuck"), readFileSync(join(dirname(w.workdir), "gate-judgements.log"), "utf8")).toBe(1)

    await submit(w.git, "origin", {
      branch: "task/fix",
      submitter: "fixture",
      target: { branch: "main", remote: "origin" },
    })
    const merged = await yrd(w, "merge", "task/fix")

    expect(await onMain(w, fixHead), merged.report).toBe(true)
    expect(check.judgements("stuck"), merged.report).toBe(2)
    expect(await onMain(w, stuckHead), merged.report).toBe(true)
    expect(await stopOf(w)).toBeNull()
    expect(merged.exitCode, merged.report).toBe(0)
  })

  // 25687. On an event queue, yrd merge's postcondition reads the event chain
  // through the same reader as queue show (readEventListing), and a merged round
  // exits 0 naming the landing sha.
  it("on an event queue, yrd merge merges the change, exits 0, and names the landing sha in the output line (#25687)", async () => {
    const w = await verbWorld(false)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", commit, config, new Date())
    const head = await submitted(w, "task/event-merge", "event.txt")
    const queued = await readStatus(store, "main", "task/event-merge")
    const verifying = await appendChangeEvent(store, "main", "task/event-merge", queued.tip!, {
      type: "verifying",
      at: new Date(),
      commit: head,
    })
    await appendChangeEvent(store, "main", "task/event-merge", verifying, {
      type: "checking",
      at: new Date(),
    })
    // Advance main so the landing merge commit differs from the verified candidate head
    writeFileSync(join(w.work, "prior.txt"), "prior\n")
    await w.git(["add", "prior.txt"])
    await w.git(["commit", "--quiet", "-m", "prior"])
    await w.git(["push", "--quiet", "origin", "main"])
    // Delete local branch so inLineState must locate the standing change in checking
    await w.git(["branch", "-D", "task/event-merge"])

    const merged = await yrd(w, "merge", "task/event-merge")

    expect(merged.exitCode, merged.report).toBe(0)
    const tip = await mainAt(w)
    expect(await onMain(w, head)).toBe(true)
    expect(tip).not.toBe(head)
    expect(merged.stdout, merged.report).toContain(`task/event-merge@${head} merged at ${tip.slice(0, 12)}`)

    const again = await yrd(w, "merge", "task/event-merge")
    expect(again.exitCode, again.report).toBe(0)
    expect(again.stdout, again.report).toContain(
      `task/event-merge@${head} is already merged into origin#main; nothing to merge`,
    )

    const jsonAgain = await yrd(w, "merge", "--json", "task/event-merge")
    expect(jsonAgain.exitCode, jsonAgain.report).toBe(0)
    const parsedAgain = JSON.parse(jsonAgain.stdout) as Record<string, unknown>
    expect(parsedAgain.landing).toBe(tip)
  })

  // 25937 (P3). On an event queue, yrd merge --json for a stuck change must not report
  // a candidate commit as its landing, and the Merge trailer must not be emitted.
  it("on an event queue, yrd merge --json on a stuck change does not report a landing (#25937)", async () => {
    const w = await verbWorld(false)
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
    const script = join(dirname(w.workdir), "verdict.sh")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        "if [ -f cannot-judge.txt ]; then echo 'the verdict cannot judge this change' >&2; exit 2; fi",
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    await redeclare(w, `checks:\n  - verdict:\n      on: [submit]\n      run: ${script}\n`)
    const head = await submitted(w, "task/event-stuck", "cannot-judge.txt")
    const merged = await yrd(w, "merge", "--json", "task/event-stuck")

    expect(merged.exitCode, merged.report).toBe(2)
    const lines = merged.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const parsed = lines.at(-1)!
    expect(parsed.state, merged.report).toBe("stuck")
    expect(parsed.landing, merged.report).toBeUndefined()
    expect("landing" in parsed, merged.report).toBe(false)
  })
})

/**
 * @failure  Two rounds run at once in one queue workdir: the service's round and
 *           a foreground `yrd queue run` or `yrd merge` beside it judge the same
 *           change twice, race each other's records and lose at the lease, and a
 *           round that lost can exit 0 having merged nothing. Exclusion was prose
 *           in a skill, never a lock (andon phase 2 plan, finding D).
 * @level    l2 (a real remote and a clone; two rounds driven concurrently through
 *           `coreQueueCommand`, sharing one workdir as the service and a
 *           foreground command do)
 * @consumer the service and every seat that runs `yrd merge` or `yrd queue run`
 *           while it is up
 */
describe("one round at a time in a queue workdir (andon phase 2, the queue lock)", () => {
  it("two rounds started together never overlap, and each merges the first change it finds", async () => {
    const w = await world()
    const root = dirname(w.workdir)
    const inside = join(root, "a-round-is-inside")
    const holds = join(root, "holds.log")
    const overlaps = join(root, "overlaps.log")
    const hold = join(root, "hold.sh")
    writeFileSync(holds, "")
    writeFileSync(overlaps, "")
    // A merge-phase check that holds its round for a while and records any other
    // round's check that arrives while it is inside.
    // The mark is a noclobber create (O_EXCL), not mkdir: this host's uutils mkdir let
    // two concurrent callers both succeed, so a real overlap could go unrecorded.
    writeFileSync(
      hold,
      [
        "#!/bin/sh",
        `pwd >> "${holds}"`,
        `if ! (set -C; : > "${inside}") 2>/dev/null; then pwd >> "${overlaps}"; exit 0; fi`,
        "sleep 3",
        `rm -f "${inside}"`,
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(hold, 0o755)
    await redeclare(w, `train: 1\nchecks:\n  - hold:\n      run: ${hold}\n`)
    for (const name of ["one", "two"]) {
      await w.git(["checkout", "--quiet", "-b", `task/${name}`, "main"])
      writeFileSync(join(w.work, `${name}.txt`), `${name}\n`)
      await w.git(["add", `${name}.txt`])
      await w.git(["commit", "--quiet", "-m", name])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", {
        branch: `task/${name}`,
        submitter: "@dev/4",
        target: { branch: "main", remote: "origin" },
      })
    }

    const runs = [capture(w.work), capture(w.work)]
    const exits = await Promise.all(
      runs.map((run) => queueCommand(w.work, run.io, { command: "run" }, { json: true, workdir: w.workdir })),
    )
    const said = runs.map((run) => `${run.stdout()}${run.stderr()}`).join("\n---\n")

    expect(readFileSync(overlaps, "utf8"), said).toBe("")
    // Positive control: each round did a round's work in turn, one merge check and one merge each.
    expect(readFileSync(holds, "utf8").split("\n").filter(Boolean), said).toHaveLength(2)
    expect(exits, said).toEqual([0, 0])
    expect(runs.flatMap((run) => (records(run)[0]?.merged ?? []) as string[]).sort(), said).toEqual([
      "task/one",
      "task/two",
    ])
  }, 60_000)

  // O1 (phase B review). A round the service waits for is someone's work, not a
  // fault: the probe reads healthy for the whole wait, past the budget included,
  // and the document says whose round it waits for.
  it("while up waits on a held lock, its health document reads healthy and its facts name the holder", async () => {
    const w = await world()
    const holder = { command: "yrd merge task/elsewhere", pid: process.pid }
    const since = new Date().toISOString()
    // A holder in this process: the flock is taken once per process, so the service below waits on it.
    const held = tryAcquireFlock(join(w.workdir, ROUND_LOCK), { body: `${JSON.stringify({ ...holder, since })}\n` })
    if (held === null) throw new Error(`the round lock in ${w.workdir} is already held`)
    const { log, rows } = logRows()
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const stallMs = 50
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        // Heartbeats well inside the wait, so the fact is seen to survive them.
        heartbeatIntervalMs: 100,
        heartbeatGraceMs: 500,
        intervalSeconds: 0,
        roundLockStallMs: stallMs,
        stop: stop.signal,
        afterHealth: (document) => {
          seen.push(document)
          stop.abort()
        },
      },
      { json: true, log, workdir: w.workdir },
    )
    try {
      const waiting = { holder, since, waitingSince: expect.any(String) }
      await vi.waitFor(
        async () =>
          expect((await readQueueHealth(w.workdir, SERVICE)).facts?.waitingForRoundLock, run.stderr()).toEqual(waiting),
        { timeout: 20_000 },
      )
      const readings: QueueHealthDocument[] = []
      const from = Date.now()
      while (Date.now() - from < 10 * stallMs) {
        readings.push(await readQueueHealth(w.workdir, SERVICE))
        await delay(25)
      }
      // The instrument, before anything is concluded from it: the wait did run past its budget.
      expect(rows.filter((row) => row.level === "warn" && row.message.includes("for the round lock"))).toHaveLength(1)
      expect(seen, "round 1 has not run").toHaveLength(0)
      for (const reading of readings) {
        expect(reading, JSON.stringify(reading)).toMatchObject({
          facts: { waitingForRoundLock: waiting },
          state: "healthy",
          verdict: { kind: "running" },
        })
        expect(reading.error, JSON.stringify(reading)).toBeUndefined()
      }

      held.release()
      expect(await service, run.stderr()).toBe(0)
      // The round it waited for ran, and that round's document names no wait.
      expect(seen).toHaveLength(1)
      expect(seen[0]?.facts, JSON.stringify(seen[0])).not.toHaveProperty("waitingForRoundLock")
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // THE SCENARIO THE LOCK IS FOR: the service is inside a round with a slow
  // merge check, and a person merges another change beside it. The merge waits
  // and names what it waits on, runs its round only once the service's round has
  // ended, and its change is on the target before the service's next round
  // begins. The service's hook awaits the merge: the service released its lock
  // before the hook, and cannot start its next round until the hook returns.
  it("a yrd merge beside the service waits out the service's round, and lands before the service's next one", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    vi.stubEnv("YRD_WORKDIR", w.workdir)
    const root = dirname(w.workdir)
    const holding = join(root, "the-service-round-holds")
    const entered = join(root, "the-slow-check-entered")
    const slow = join(root, "slow.sh")
    // A merge-phase check that holds the round merging task/first while `holding`
    // exists, and says it began; every other merge it passes at once.
    writeFileSync(
      slow,
      [
        "#!/bin/sh",
        "[ -f first.txt ] || exit 0",
        `touch "${entered}"`,
        ...waitingFor(`[ -f "${holding}" ]`, "slow check: the test never stopped holding this round; giving up"),
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(slow, 0o755)
    writeFileSync(holding, "")
    await redeclare(w, `checks:\n  - slow:\n      run: ${slow}\n`)
    const heads = new Map<string, string>()
    for (const name of ["first", "second"]) {
      await w.git(["checkout", "--quiet", "-b", `task/${name}`, "main"])
      writeFileSync(join(w.work, `${name}.txt`), `${name}\n`)
      await w.git(["add", `${name}.txt`])
      await w.git(["commit", "--quiet", "-m", name])
      heads.set(name, (await w.git(["rev-parse", "HEAD"])).trim())
      await w.git(["checkout", "--quiet", "main"])
    }
    await submit(w.git, "origin", {
      branch: "task/first",
      submitter: "@dev/4",
      target: { branch: "main", remote: "origin" },
    })
    const second = heads.get("second") ?? ""
    const carries = async (commit: string, head: string): Promise<boolean> =>
      (await w.git(["merge-base", head, commit])).trim() === head

    // The service where `yrd merge` finds it: the queue's own clone and workdir.
    const location = await resolveQueueLocation(w.work, undefined, process.env)
    const stop = new AbortController()
    const service = capture(w.work)
    const merge = capture(w.work)
    // Assigned after `up` is listening; prefer-const cannot see that write.
    // eslint-disable-next-line prefer-const -- reassigned at merge spawn
    let merging: Promise<YrdCliExitCode> | undefined
    const rounds: QueueRunOutcome[] = []
    let merged: YrdCliExitCode | undefined
    let landedBeforeNextRound: boolean | undefined
    const running = queueCommand(
      location.repo,
      service.io,
      {
        afterRound: async (outcome) => {
          rounds.push(outcome)
          if (rounds.length === 1) {
            merged = await merging
            const tip = await readRemoteCommit(w.git, "origin", "refs/heads/main")
            landedBeforeNextRound = tip !== undefined && (await carries(tip, second))
          } else {
            stop.abort()
          }
        },
        command: "up",
        // Long, so the service's own cadence is never what lets the merge in.
        intervalSeconds: 3600,
        stop: stop.signal,
      },
      {
        json: true,
        populateReference: location.owned,
        queue: location.queue,
        selection: location.selection,
        workdir: location.workdir,
      },
    )

    // The service's round is inside its slow merge check, holding the lock.
    await vi.waitFor(() => expect(existsSync(entered), service.stderr()).toBe(true), { timeout: 20_000 })
    await submit(w.git, "origin", {
      branch: "task/second",
      submitter: "@dev/4",
      target: { branch: "main", remote: "origin" },
    })
    let settled = false
    merging = runYrdProcess([process.execPath, YRD_ENTRY, "merge", "task/second", "--queue", "main"], merge.io).finally(
      () => {
        settled = true
      },
    )
    await vi.waitFor(
      () => expect(settled || merge.stderr().includes("waiting for the round lock"), merge.stderr()).toBe(true),
      { timeout: 20_000 },
    )
    const said = (): string =>
      `--- service ---\n${service.stdout()}${service.stderr()}\n--- merge ---\n${merge.stdout()}${merge.stderr()}`
    // Waiting, not merged beside the service's round, and saying whom it waits on.
    expect(settled, said()).toBe(false)
    expect(merge.stderr()).toMatch(/waiting for the round lock in .+: pid \d+ \(.+\) has held it since \d{4}-/u)
    const tip = await readRemoteCommit(w.git, "origin", "refs/heads/main")
    expect(tip !== undefined && (await carries(tip, second)), said()).toBe(false)

    rmSync(holding)
    expect(await running, said()).toBe(0)
    expect(
      rounds.map((round) => round.merged),
      said(),
    ).toEqual([["task/first"], []])
    expect(merged, said()).toBe(0)
    expect(landedBeforeNextRound, said()).toBe(true)
    // The service's next round judged a target that already carried the merge.
    expect(await carries(rounds[1]?.base ?? "", second), said()).toBe(true)
  }, 60_000)
})

describe("yrd queue run --tier long", () => {
  it("continues after exit 1 so younger deferred changes judge and merge when older fails", async () => {
    const w = await world()
    const checkScript = join(w.workdir, "tier-check.sh")
    writeFileSync(
      checkScript,
      [
        "#!/bin/sh",
        'if [ "$YRD_CHECK_TIER" != "long" ]; then',
        '  echo \'YRD-CHECK-RESULT {"result":"deferred","reason":"too wide","projectedMs":3600000,"boundMs":1800000}\'',
        "  exit 3",
        "fi",
        "if [ -f fail-in-long.txt ]; then",
        "  exit 1",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(checkScript, 0o755)

    await redeclare(
      w,
      [
        "checks:",
        "  - tier-check:",
        `      run: ${checkScript}`,
        "      timeoutMs: 1800000",
        "      long:",
        "        timeoutMs: 5400000",
        "",
      ].join("\n"),
    )

    await w.git(["checkout", "--quiet", "-b", "task/older", "main"])
    writeFileSync(join(w.work, "fail-in-long.txt"), "fail\n")
    await w.git(["add", "fail-in-long.txt"])
    await w.git(["commit", "--quiet", "-m", "older change"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/older",
      submitter: "@dev/1",
      target: { branch: "main", remote: "origin" },
    })

    await w.git(["checkout", "--quiet", "-b", "task/younger", "main"])
    writeFileSync(join(w.work, "pass-in-long.txt"), "pass\n")
    await w.git(["add", "pass-in-long.txt"])
    await w.git(["commit", "--quiet", "-m", "younger change"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/younger",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })

    const normalRun = capture(w.work)
    expect(await queueCommand(w.work, normalRun.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect((records(normalRun)[0] as { deferred: string[] }).deferred).toEqual(["task/older", "task/younger"])

    // The older change's check moved it to the long tier. The train left the younger
    // change untouched, so its own deferred verdict is produced in the next normal round.
    const nextNormal = capture(w.work)
    expect(await queueCommand(w.work, nextNormal.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect((records(nextNormal)[0] as { deferred: string[] }).deferred).toEqual(["task/younger"])

    const listed = capture(w.work)
    expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const rows = (
      records(listed)[0] as { published: { changes: readonly Record<string, unknown>[] } }
    ).published.changes.filter((r) => r.branch !== "main")
    // Deferred is a queued change with a visible reason in the event model.
    expect(
      rows.map((r) => [r.branch, r.state, String(r.reason).includes("deferred"), r.malformed === undefined]).sort(),
    ).toEqual([
      ["task/older", "queued", true, true],
      ["task/younger", "queued", true, true],
    ])

    const longRun = capture(w.work)
    const exitCode = await queueCommand(
      w.work,
      longRun.io,
      { command: "run", tier: "long" },
      { json: true, workdir: w.workdir },
    )
    expect(exitCode).toBe(1)

    const listedAfter = capture(w.work)
    expect(await queueCommand(w.work, listedAfter.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const rowsAfter = (records(listedAfter)[0] as { published: { changes: readonly Record<string, unknown>[] } })
      .published.changes
    const olderRow = rowsAfter.find((r) => r.branch === "task/older")
    const youngerRow = rowsAfter.find((r) => r.branch === "task/younger")
    expect(olderRow?.state).toBe("failed")
    expect(youngerRow?.state).toBe("merged")
  })

  /**
   * @failure The round reads the worktree registry of the queue-owned clone it
   *          was handed instead of the repository the command stands in, so the
   *          author environments registered in the fleet's repository are
   *          invisible and the queue never closes them (27723 @cto scope
   *          ruling, 2026-10-06: the owning root is the command's own
   *          repository, never a hard-coded path).
   * @level l2
   * @consumer the operator whose fleet environments are registered in the
   *           shared main while the service stands in its own landing
   * @testonly none
   */
  it("closes an environment registered in the repository the command stands in, not the round's own clone", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    // A second working repository of the SAME remote: the fleet's registry, as
    // the service's landing is a worktree of the shared main's repository.
    const sibling = join(dirname(w.work), "sibling")
    await gitIn(w.work)(["clone", "--quiet", join(dirname(w.work), "remote.git"), sibling])
    const siblingGit = gitIn(sibling)
    await siblingGit(["config", "user.email", "queue@yrd.test"])
    await siblingGit(["config", "user.name", "yrd"])
    await siblingGit(["config", "yrd.workdir", w.workdir])
    const selected = (await siblingGit(["rev-parse", "HEAD"])).trim()
    const opened = capture(sibling)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "27601-closed", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const environment = (JSON.parse(opened.stdout()) as { path: string }).path
    await ageOpening(environment)
    // Only the repository the command stands in holds this environment.
    expect(await w.git(["worktree", "list", "--porcelain", "-z"])).not.toContain(environment)
    expect(await siblingGit(["worktree", "list", "--porcelain", "-z"])).toContain(environment)
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(sibling)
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
      expect(existsSync(environment), run.stderr()).toBe(false)
      expect(await siblingGit(["worktree", "list", "--porcelain", "-z"]), run.stderr()).not.toContain(environment)
      expect(allCleanupRows(workdir).find((row) => row.registry !== undefined)?.registry, run.stderr()).toBe(sibling)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure One round evaluates the whole registry at once — hundreds of
   *          environments, far past the 27723 cost bar (30 s, 400 spawns) — or
   *          the slice never resumes, so the backlog starves behind the batch.
   * @level l2
   * @consumer the operator whose queue must stay live while it works the
   *           fleet's backlog over several rounds
   * @testonly none
   */
  it("slices the first pass across rounds and resumes where it stopped", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const environments = join(workdir, "environments")
    mkdirSync(environments, { recursive: true })
    await w.git(["config", "worktree.poolRoot", environments])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const paths: string[] = []
    for (let index = 0; index < 16; index++) {
      const path = join(environments, `27600-open-${String(index)}`)
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", head, "--bay", basename(path), "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      expect((JSON.parse(opened.stdout()) as { path: string }).path).toBe(path)
      paths.push(path)
    }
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
            afterRound: async () => {
              rounds++
              await vi.waitFor(
                () =>
                  expect(
                    allCleanupRows(workdir).filter((row) => row.charged !== undefined).length,
                  ).toBeGreaterThanOrEqual(rounds),
                { timeout: 30_000 },
              )
              if (rounds === 2) stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const summaries = allCleanupRows(workdir).filter((row) => row.charged !== undefined)
      expect(summaries.length, run.stderr()).toBeGreaterThanOrEqual(2)
      expect(
        summaries.every((row) => Number(row.charged) <= 8),
        run.stderr(),
      ).toBe(true)
      expect(summaries[0]?.charged, run.stderr()).toBe(8)
      expect(summaries[0]?.deferred, run.stderr()).toBe(8)
      // The second round resumed where the first stopped, so between them every
      // environment in the registry was evaluated.
      for (const path of paths) expect(run.stderr(), `${path}\n${run.stderr()}`).toContain(path)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure Environment cleanup materializes every hot and archived change
   *          history each round, so RSS follows the whole event store rather
   *          than the registered environments (28011: +2.10 GiB in a 33 s
   *          cleanup on birth 104317135, round q-20261008T015811755Z-bd73ce6f).
   * @level l2
   * @consumer the resident `yrd queue up` process whose working set must stay
   *           inside one round's environments, not the fleet's change archive
   * @testonly none
   */
  it("cleanup does not materialize change histories unrelated to registered environments", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "train: 1\nsetup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    // A native ancestor is eligible for the old population sweep, but it is not
    // this attempt's terminal change or a registered author environment.
    const unrelated = "task/unrelated-ancestor"
    const unrelatedHead = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["branch", unrelated, unrelatedHead])
    const submittedHeads = new Map<string, string>()
    // The merged source needs its history for post-merge recording and safe
    // retirement. Keep it distinct from all eight unrelated queued histories.
    const sourceBranch = "task/cleanup-target"
    const noiseBranches = Array.from({ length: 8 }, (_, index) => `task/noise-${String(index).padStart(2, "0")}`)
    for (const branch of [sourceBranch, ...noiseBranches]) {
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
      await w.git(["add", "-A"])
      await w.git(["commit", "--quiet", "-m", branch])
      submittedHeads.set(branch, (await w.git(["rev-parse", "HEAD"])).trim())
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    }
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const environment = join(workdir, "environments", "27600-open")
    mkdirSync(join(workdir, "environments"), { recursive: true })
    await w.git(["worktree", "add", "--quiet", "--detach", environment, (await w.git(["rev-parse", "HEAD"])).trim()])
    const originalList = queueCore.listChangeHistories
    const listed: number[] = []
    const histories = vi.spyOn(queueCore, "listChangeHistories").mockImplementation(async (...args) => {
      const result = await originalList(...args)
      listed.push(result.histories.size)
      return result
    })
    const originalRead = queueCore.readBranchHistory
    const branches: string[] = []
    const reads = vi.spyOn(queueCore, "readBranchHistory").mockImplementation(async (...args) => {
      branches.push(args[2])
      return originalRead(...args)
    })
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(w.work)
    const protections = vi.fn<NonNullable<YrdCliIO["localBranchProtections"]>>(async () => ({
      protections: [],
      evidence: [],
    }))
    run.io.localBranchProtections = protections
    const merged: string[] = []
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
              merged.push(...outcome.merged)
              await waitForEnvironmentCleanup(workdir, outcome.run)
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(merged.length, "the real queue merges a submitted source").toBeGreaterThan(0)
      expect(merged, "the first round merges the distinct source, leaving every noise history unrelated").toEqual([
        sourceBranch,
      ])
      for (const branch of merged) {
        const head = submittedHeads.get(branch)
        expect(head, "the merged source has its recorded native submitted tip").toBeDefined()
        expect(
          (await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim(),
          "targeted cleanup retires the merged local source ref",
        ).toBe("")
      }
      expect(
        (await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${unrelated}`])).trim(),
        "post-merge cleanup preserves an unrelated ancestor ref",
      ).toBe(unrelatedHead)
      expect(
        protections.mock.calls.some(([input]) => input.branch === unrelated),
        "post-merge cleanup does not inspect protections for the unrelated branch population",
      ).toBe(false)
      expect(
        listed.length === 0 ? 0 : Math.max(...listed),
        `cleanup materialized unrelated histories ${JSON.stringify(listed)}\n${run.stderr()}`,
      ).toBeLessThanOrEqual(1)
      expect(
        branches.filter((branch) => branch.startsWith("task/noise-")),
        `cleanup read noise branches ${JSON.stringify(branches)}\n${run.stderr()}`,
      ).toEqual([])
    } finally {
      stop.abort()
      census.mockRestore()
      histories.mockRestore()
      reads.mockRestore()
    }
  }, 120_000)

  /**
   * @failure A corrupt provenance chain throws out of the round and skips a
   *          still-eligible sibling, or is treated as absence and the env is
   *          newly closed (28011: readBranchHistory throws; listChangeHistories
   *          used to isolate the defect in `invalid` and keep going).
   * @level l2
   * @consumer the resident `yrd queue up` process, which must keep one bad
   *           chain from aborting the sweep
   * @testonly none
   */
  it("a corrupt provenance chain keeps that env and still closes an eligible sibling", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queueTip = (await readEventQueue(store, "main")).tip
    await (
      await openEvents({ ...store, ref: changesRef("main", "task/corrupt"), writer: "yrd" })
    ).append([changeInput("failed", { queueTip, at: new Date(), reason: "no opened event" })], { expect: null })
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const open = async (bay: string): Promise<string> => {
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", bay, "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const path = (JSON.parse(opened.stdout()) as { path: string }).path
      await ageOpening(path)
      return path
    }
    const closedIssue = await open("27601-closed")
    const corrupt = await open("corrupt-retained")
    await gitIn(corrupt)(["checkout", "--quiet", "-b", "task/corrupt"])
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
      const stderr = run.stderr()
      expect(existsSync(closedIssue), stderr).toBe(false)
      expect(existsSync(corrupt), stderr).toBe(true)
      expect(stderr).toMatch(/change chain|needs an open change|unproven/u)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure Missing issue-association history blocks cleanup of an ancestor
   *          environment that has no native hold or unique work.
   * @level l2
   * @consumer the operator whose ancestor environment held an unsubmitted branch
   * @testonly none
   */
  it("closes an ancestor environment even when its provenance branch has no change chain", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const open = async (bay: string): Promise<string> => {
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", bay, "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const path = (JSON.parse(opened.stdout()) as { path: string }).path
      await ageOpening(path)
      return path
    }
    const closedIssue = await open("27601-closed")
    const absent = await open("absent-retained")
    await gitIn(absent)(["checkout", "--quiet", "-b", "task/27600-absent"])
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
            afterRound: async () => {
              await vi.waitFor(() => expect([closedIssue, absent].every((path) => !existsSync(path))).toBe(true), {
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
      expect(existsSync(closedIssue), stderr).toBe(false)
      expect(existsSync(absent), stderr).toBe(false)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure A restart forgets the sweep and re-evaluates the registry head
   *          forever, so under landing churn the tail starves; or a corrupt
   *          resume hint is ignored silently.
   * @level l2
   * @consumer the operator whose backlog must be swept even while the landing
   *           moves vendor/yrd under the running service
   * @testonly none
   */
  it("a restarted sweep resumes from its hint, and a corrupt hint restarts at 0 by name", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const environments = join(workdir, "environments")
    mkdirSync(environments, { recursive: true })
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    // Unique fixture work keeps the population stable independently of issue state.
    const head = (await w.git(["commit-tree", `${base}^{tree}`, "-p", base], "cursor fixture work\n")).trim()
    const paths: string[] = []
    for (let index = 0; index < 24; index++) {
      // Zero-padded: `git worktree list` sorts by path, so the registry order
      // must equal creation order for the slice assertions below.
      const path = join(environments, "27601-hint-" + String(index).padStart(2, "0"))
      await w.git(["worktree", "add", "--quiet", "--detach", path, head])
      paths.push(path)
    }
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    // 30105: every row of a service start carries that journal's own id, so a
    // cleanup batch is found by POSITION between its `charged` footer rows,
    // never by a run id. Each invocation opens a fresh journal; the newest one
    // is this invocation's.
    const journalRows = (): readonly Record<string, unknown>[] => {
      const dir = join(workdir, "logs", "post-merge")
      const names = (existsSync(dir) ? readdirSync(dir) : []).filter((name) => name.endsWith(".jsonl")).sort()
      const newest = names.at(-1)
      return newest === undefined ? [] : readRunLog(dir, newest.slice(0, -".jsonl".length))
    }
    // Only environment rows count: the sweep also logs cursor rows whose `path`
    // is the resume-hint file, and those are not environments evaluated.
    const envPrefix = environments + "/"
    const batches = (): string[][] => {
      const rows = journalRows()
      const footers = rows.flatMap((row, index) => (row.charged !== undefined ? [index] : []))
      return footers.map((footer, index) => {
        expect(rows[footer]!.charged, "each native cleanup batch stays within eight environments").toBeLessThanOrEqual(
          8,
        )
        const start = index === 0 ? 0 : footers[index - 1]! + 1
        return rows
          .slice(start, footer)
          .filter((row) => typeof row.path === "string" && (row.path as string).startsWith(envPrefix))
          .map((row) => String(row.path))
      })
    }
    const oneRound = async (): Promise<void> => {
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
                rounds++
                await waitForEnvironmentCleanup(workdir, outcome.run)
                if (rounds === 1) stop.abort()
              },
            },
            { json: true, workdir },
          ),
          run.stderr(),
        ).toBe(0)
      } finally {
        stop.abort()
      }
    }
    const hint = join(workdir, "state", "yrd", "environment-cleanup.json")
    try {
      await oneRound()
      expect(new Set(batches()[0]), "the first batch evaluates the head of the registry").toEqual(
        new Set(paths.slice(0, 8)),
      )
      expect(existsSync(hint), "the round writes its resume hint").toBe(true)
      const saved = JSON.parse(readFileSync(hint, "utf8")) as { cursorEnv: string }
      const offset = paths.findIndex((path) => basename(path) === saved.cursorEnv)
      expect(offset, "startup plus one round leave a nonzero persisted continuation").toBeGreaterThan(0)
      // A RESTART is a new command invocation: fresh cleanup state, same workdir.
      await oneRound()
      expect(new Set(batches()[0]), "the restarted sweep resumes at the persisted environment").toEqual(
        new Set(paths.slice(offset, offset + 8)),
      )
      // A corrupt hint is named with its path and starts at index 0.
      writeFileSync(hint, "{ not json")
      await oneRound()
      expect(new Set(batches()[0]), "a corrupt hint restarts its first batch at index 0").toEqual(
        new Set(paths.slice(0, 8)),
      )
      expect(
        allCleanupRows(workdir).some(
          (row) => row.result === "cursor-reset" && typeof row.path === "string" && row.path.includes(hint),
        ),
        "the corrupt hint is named with its path",
      ).toBe(true)
    } finally {
      census.mockRestore()
    }
  }, 120_000)
})

/**
 * A queue clone whose object store cannot be read (33946): every loose object
 * emptied, which is the incident's zero-byte `d952d609`, and the packs removed,
 * so the outcome does not depend on whether this clone happened to hold its
 * objects loose or packed. Both are corruptions of the mirror's own store, not
 * of the remote it reads.
 */
function unreadableObjectStore(repo: string): void {
  const objects = join(repo, ".git", "objects")
  for (const shared of readdirSync(objects)) {
    if (!/^[0-9a-f]{2}$/u.test(shared)) continue
    for (const name of readdirSync(join(objects, shared))) {
      const path = join(objects, shared, name)
      chmodSync(path, 0o644)
      writeFileSync(path, "")
    }
  }
  const pack = join(objects, "pack")
  if (!existsSync(pack)) return
  for (const name of readdirSync(pack)) {
    if (/\.(pack|idx)$/u.test(name)) unlinkSync(join(pack, name))
  }
}

describe("a service that cannot read its own queue clone pages instead of leaving the last healthy document (33946)", () => {
  /**
   * The reboot incident's Yrd arm: the mirror held a zero-byte object, this
   * service could not even resolve its own clone, and the document on disk was
   * the PREVIOUS service's — `state: healthy`, `publication: fresh at …` — so
   * nothing was told the queue was down. The failure happens in
   * `resolveQueueLocation`, before the loop that writes health ever runs, which
   * is why the page is written there rather than by a round.
   */
  it("writes an unhealthy document naming the Git failure, and the declared probe answers 2", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    vi.stubEnv("YRD_WORKDIR", w.workdir)
    // The CLI's own resolution creates the queue-owned clone the service serves;
    // the corruption is applied to the clone, never to the remote.
    const location = await resolveQueueLocation(w.work, "main", process.env)
    unreadableObjectStore(location.repo)
    const run = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "queue", "up", "--queue", "main", "--json"], run.io), run.stderr()).toBe(
      2,
    )
    const document = parseQueueHealthDocument(readFileSync(join(location.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    const why = JSON.stringify(document)
    expect(document?.service, why).toBe("yrd")
    expect(document?.state, why).toBe("unhealthy")
    expect(document?.verdict, why).toEqual({ kind: "stopped" })
    expect(document?.error?.code, why).toBe("queue-mirror-unreadable")
    expect(document?.error?.cause, why).toContain(location.workdir)
    expect(document?.facts?.why, why).toBeTypeOf("string")
    expect(document?.error?.resolution.length ?? 0, why).toBeGreaterThan(0)
    // The same document and the same ladder the declared probe reads: exit 2 is
    // what the supervisor pages on, so the page and the command agree.
    expect(queueHealthExitCode(document?.state ?? "unknown")).toBe(2)
    // Nothing is held: no round ran, so this is not the line's stop.
    expect(document?.facts?.stopped).toBeUndefined()
  }, 120_000)
})

/**
 * @failure #41727 (@dev/5 re-measure of #41357, 2026-12-07 01:30–04:59 PST): 121 of 163 Hightea rounds took nothing,
 *          3,249 s and 39% of round wall at a median 25 s each. An empty round still read the queue's operational state,
 *          ran the override clock and fetched every change chain (roundOpen 11 s, expire-overrides 2 s, prePick 15 s)
 *          after its opening listing had already said nothing moved since the last empty round.
 * @level l2 (the real `queue up` loop, a real remote and a real event queue)
 * @consumer the Hightea and hh-dev queue services, whose idle polls cost a full round each
 */
describe("#41727 an idle round with nothing changed since the last empty round ends after its listing", () => {
  /** The remote sites each round's journal records, in order. */
  function remoteSites(workdir: string, run: string): string[] {
    return readRunLog(join(workdir, "logs"), run)
      .filter((row) => row.kind === "remote")
      .map((row) => String((row as { site?: unknown }).site))
  }

  async function waitingChange(w: World, branch: string): Promise<void> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/5", target: { branch: "main", remote: "origin" } })
  }

  it("once an empty round reads in full, later idle rounds list and stop, naming the round they match", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    const runs: string[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async (outcome) => {
          runs.push(outcome.run)
          if (runs.length === 4) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(runs, run.stderr()).toHaveLength(4)
    const rowsOf = (id: string) => readRunLog(join(w.workdir, "logs"), id)
    // The instrument first: the opening round pays the full open, so its sites are recorded at all.
    expect(remoteSites(w.workdir, runs[0]!)).toContain("roundOpen")
    // A new queue's first round mints its notify floors, which moves the queue ref, so the next round reads in full
    // and says why: a write by an empty round is never mistaken for nothing having moved.
    expect(remoteSites(w.workdir, runs[1]!)).toContain("roundOpen")
    expect(
      rowsOf(runs[1]!).find((row) => row.kind === "observation" && row.subject === "round-not-skipped"),
    ).toMatchObject({ matched: runs[0], reason: "the opening listing moved since the last empty round" })
    for (const later of runs.slice(2)) {
      expect(remoteSites(w.workdir, later), later).toEqual(["roundListing"])
      const rows = rowsOf(later)
      expect(rows.find((row) => row.kind === "observation" && row.subject === "round-skipped")).toMatchObject({
        matched: runs[1],
      })
      expect(rows.find((row) => row.kind === "observation" && row.subject === "line")).toMatchObject({ waiting: 0 })
    }
  }, 120_000)

  it("a change submitted after an empty round runs the next round in full and merges", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    const runs: { run: string; merged: readonly string[] }[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async (outcome) => {
          runs.push({ run: outcome.run, merged: outcome.merged })
          if (runs.length === 1) await waitingChange(w, "task/41727-arrives")
          if (outcome.merged.length > 0 || runs.length === 4) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    const merging = runs.find((round) => round.merged.length > 0)
    expect(merging, run.stderr()).toBeDefined()
    expect(runs.indexOf(merging!)).toBe(1)
    expect(remoteSites(w.workdir, merging!.run)).toContain("roundOpen")
  }, 120_000)
})

it("settles the branch's waiting submit request when it is withdrawn, with or without a queued change", async () => {
  const w = await world()
  const queued = "task/queued-and-waiting"
  const head = await submitTask(w, queued, "queued.txt")
  const request = (branch: string) =>
    writeQueueIntent(w.workdir, {
      intent: "submit",
      queue: "main",
      branch,
      head,
      authorPath: w.work,
      submitter: "@dev/2",
      uid: process.getuid!(),
      at: new Date().toISOString(),
    }).file
  for (const branch of [queued, "task/only-waiting"]) {
    const file = request(branch)
    const withdrawn = capture(w.work)
    expect(
      await queueCommand(w.work, withdrawn.io, { command: "withdraw", branch, by: "@dev/2" }, { json: true, workdir: w.workdir }),
      withdrawn.stderr(),
    ).toBe(0)
    expect(existsSync(file), withdrawn.stderr()).toBe(false)
    if (branch !== queued) {
      expect(JSON.parse(withdrawn.stdout())).toMatchObject({ withdrawn: [], settledRequests: [{ branch, request: basename(file, ".json") }] })
    }
    expect(readQueueIntent(join(dirname(file), ".settled", basename(file)))).toMatchObject({
      branch,
      outcome: { kind: "refused", reason: "withdrawn by @dev/2 before the queue read it" },
    })
  }
  const store = createEventStore(w.work, "origin", selectionFor(w.git))
  expect((await readStatus(store, "main", queued))?.status).toBe("cancelled")
  const importing = stageQueueIntent(request("task/being-imported"))
  const busy = capture(w.work)
  expect(
    await queueCommand(w.work, busy.io, { command: "withdraw", branch: "task/being-imported", by: "@dev/2" }, { workdir: w.workdir }),
  ).toBe(1)
  expect(busy.stderr()).toContain(`the queue is importing submit request ${basename(importing, ".json")}: withdraw again once it shows in the queue`)
}, 120_000)

it("stops the running check of a change withdrawn mid-check and discards it, instead of judging it to the end", async () => {
  const w = await world()
  await redeclare(w, "checks:\n  - hold:\n      on: [submit]\n      run: sleep 40\n")
  await w.git(["fetch", "--quiet", "origin", "main"])
  await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
  const branch = "task/withdrawn-mid-check"
  await submitTask(w, branch, "mid-check.txt")
  const stop = new AbortController()
  const run = capture(w.work)
  const service = queueCommand(w.work, run.io, { command: "up", intervalSeconds: 0, stop: stop.signal }, { json: true, workdir: w.workdir })
  try {
    await vi.waitFor(async () => expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.kind).toBe("check"), {
      timeout: 15_000,
      interval: 100,
    })
    const withdrawn = capture(w.work)
    expect(
      await queueCommand(w.work, withdrawn.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
      withdrawn.stderr(),
    ).toBe(0)
    const asked = Date.now()
    await vi.waitFor(
      () => {
        const journals = readdirSync(join(w.workdir, "logs")).filter((name) => name.endsWith(".jsonl"))
        const lines = journals.flatMap((name) => readFileSync(join(w.workdir, "logs", name), "utf8").split("\n"))
        expect(lines.some((line) => line.includes('"kind":"discarded"') && line.includes(branch))).toBe(true)
      },
      { timeout: 20_000, interval: 200 },
    )
    expect(Date.now() - asked, run.stderr()).toBeLessThan(20_000)
  } finally {
    stop.abort()
    await service
  }
}, 60_000)

it("does not retry a check its withdraw stopped, even when the stopped run's log names a transport fault", async () => {
  const w = await world()
  await redeclare(w, "checks:\n  - hold:\n      on: [submit]\n      run: 'echo \"error: GET https://api.github.example/repos/x - 504\"; sleep 40'\n")
  await w.git(["fetch", "--quiet", "origin", "main"])
  await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
  const branch = "task/withdrawn-no-retry"
  await submitTask(w, branch, "no-retry.txt")
  const stop = new AbortController()
  const run = capture(w.work)
  const service = queueCommand(w.work, run.io, { command: "up", intervalSeconds: 0, stop: stop.signal }, { json: true, workdir: w.workdir })
  const journalLines = () =>
    readdirSync(join(w.workdir, "logs"))
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) => readFileSync(join(w.workdir, "logs", name), "utf8").split("\n"))
  try {
    await vi.waitFor(async () => expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.kind).toBe("check"), {
      timeout: 15_000,
      interval: 100,
    })
    const withdrawn = capture(w.work)
    expect(
      await queueCommand(w.work, withdrawn.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
      withdrawn.stderr(),
    ).toBe(0)
    await vi.waitFor(
      () => expect(journalLines().some((line) => line.includes('"kind":"discarded"') && line.includes(branch))).toBe(true),
      { timeout: 20_000, interval: 200 },
    )
    expect(journalLines().filter((line) => line.includes('"reason":"retried"') && line.includes(branch))).toEqual([])
  } finally {
    stop.abort()
    await service
  }
}, 60_000)

it("says which submission a withdrawn-before-execution record means, since an earlier one may have run", async () => {
  const w = await world()
  const branch = "task/withdrawn-before-execution"
  await submitTask(w, branch, "before.txt")
  const withdrawn = capture(w.work)
  expect(
    await queueCommand(w.work, withdrawn.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
    withdrawn.stderr(),
  ).toBe(0)
  const shown = capture(w.work)
  expect(await queueCommand(w.work, shown.io, { command: "show", branch }, { json: true, workdir: w.workdir }), shown.stderr()).toBe(0)
  expect(shown.stdout()).toMatch(
    /withdrawn before execution: the submission opened 20\d\d-[^ ]+ has no execution event; an earlier submission of this branch may have run/,
  )
}, 60_000)

/** @failure #44393 (@cto post-merge review of 8e3b8aa): a withdraw request filed by an older yrd during a landing was
 * settled as a permanent refusal, so the pending withdraw was dropped and the change it meant to stop merged.
 * @level l2 @consumer queue-run legacy withdraw intake
 * The intake settles every `withdraw()` error other than "nothing to withdraw"; a landing in progress is temporary.
 */
it("defers a legacy withdraw request during a landing and applies it once the landing settles open", async () => {
  const w = await world()
  const branch = "task/retry-withdraw"
  const head = await submitTask(w, branch, "retry.txt")
  const store = createEventStore(w.work, "origin", selectionFor(w.git))
  const queueTip = (await readEventQueue(store, "main")).tip
  const chain = await openEvents({ ...store, ref: changesRef("main", branch), writer: "yrd" })
  const at = new Date()
  await chain.append(
    [
      changeInput("verifying", { queueTip, at, commit: head }),
      changeInput("checking", { queueTip, at }),
      changeInput("merging", { queueTip, at, commit: head }),
    ],
    { expect: await chain.head() },
  )
  const paused = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      paused.io,
      { by: "@chief", command: "pause", reason: "landing inspection" },
      { workdir: w.workdir },
    ),
    paused.stderr(),
  ).toBe(0)
  const file = join(requestIntentDirectory(w.workdir), "withdraw-task-retry.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        intent: "withdraw",
        queue: "main",
        branch,
        head,
        requester: "@dev/2",
        uid: process.getuid!(),
        at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  )
  const first = capture(w.work)
  expect(await queueCommand(w.work, first.io, { command: "run" }, { workdir: w.workdir }), first.stderr()).toBe(0)
  expect(first.stderr()).toContain("deferred (attempt 1 of 3)")
  expect(first.stderr()).toContain("landing in progress")
  expect(readLegacyWithdrawIntent(file)).toMatchObject({ intent: "withdraw", branch, head, attempts: 1 })
  expect(existsSync(join(dirname(file), ".settled", basename(file)))).toBe(false)
  expect((await w.git(["ls-remote", "--refs", "origin", `refs/heads/${branch}`])).split("\t")[0]).toBe(head)
  // The landing settles open (stuck) rather than merged or ended, so the standing request can act on it.
  const afterLanding = (await readEventQueue(store, "main")).tip
  await chain.append(
    [changeInput("stuck", { queueTip: afterLanding, at: new Date(), commit: head, reason: "landing stalled" })],
    { expect: await chain.head() },
  )
  const second = capture(w.work)
  expect(await queueCommand(w.work, second.io, { command: "run" }, { workdir: w.workdir }), second.stderr()).toBe(0)
  expect(second.stderr()).toContain(`withdrew ${branch} at ${head}`)
  expect(readLegacyWithdrawIntent(file)).toBeUndefined()
  expect(readLegacyWithdrawIntent(join(dirname(file), ".settled", basename(file)))).toMatchObject({
    outcome: { kind: "withdrawn", head },
  })
  expect((await w.git(["ls-remote", "--refs", "origin", `refs/heads/${branch}`])).trim()).toBe("")
}, 120_000)
