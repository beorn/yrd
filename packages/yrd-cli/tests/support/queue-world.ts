/**
 * A queue to run against: a bare remote whose `main` declares it, a clone, and the end of every run a case started.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest"
import * as removely from "removely"
import { createEventQueue, createEventStore, readConfig, readRunLog, type Git } from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../../tests/support/test-git-in.ts"
import { createLogger, type ConditionalLogger, type Event } from "loggily"
import { useFixtureService } from "./yrd-entry.ts"
import { coreQueueCommand } from "../../src/queue-core-commands.ts"
import type { YrdCliIO } from "../../src/types.ts"

// A submodule at a local path: git refuses file transport for submodule clones
// unless every git in the chain is told. Every git runner below and the
// queue's own git children read this process's environment when they are
// made, so it is said here, first.
process.env.GIT_CONFIG_COUNT = "1"

process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"

process.env.GIT_CONFIG_VALUE_0 = "always"

export const roots: string[] = []

// The native close's admission reads removely's process census (28120). Host process churn is not these rows'
// subject: a same-UID process mid-exit reads unreadable and keeps the close on a busy host (28126). Every row
// injects an idle host, no rows and complete coverage; a row that needs a holder mocks inspectProcessCwds.
export let idleCensus: removely.ProcessCensus<"same-uid"> | undefined

/** Every queue command a test started, so cleanup can stop it even when the test timed out first (31335). */
export const live: { stop: AbortController; done: Promise<unknown> }[] = []

/**
 * A queue command for this file: every run is registered with a stop cleanup owns. A service run's own `stop` is
 * joined with it, so cleanup can end a loop whose test timed out before the test could; a one-shot command just
 * settles. Call sites use `queueCommand`, or `tracked` around a copy imported from another checkout, never a bare
 * `coreQueueCommand`, so a new test cannot leave a loop unregistered.
 */
export function tracked(command: typeof coreQueueCommand): typeof coreQueueCommand {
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

export const queueCommand = tracked(coreQueueCommand)

/** How long cleanup waits for aborted runs to finish before leaving their roots for the suite's end. */
export const SERVICE_STOP_GRACE_MS = 5_000

/** Roots, and the runs that still held them, left for the suite's end. */
export const deferred: { roots: string[]; runs: Promise<unknown>[] }[] = []

/** Abort runs, then wait for all of them together, bounded by the grace; true when every run settled. */
export async function stopRuns(runs: readonly { stop: AbortController; done: Promise<unknown> }[]): Promise<boolean> {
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
export async function releaseFixtures(): Promise<void> {
  const runs = live.splice(0)
  const released = roots.splice(0)
  if (await stopRuns(runs)) {
    for (const root of released) rmSync(root, { force: true, recursive: true })
    return
  }
  deferred.push({ roots: released, runs: runs.map(({ done }) => done) })
}

export type Capture = Readonly<{ io: YrdCliIO; stdout(): string; stderr(): string }>

export function capture(cwd: string): Capture {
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
export function records(run: Capture): readonly Record<string, unknown>[] {
  return run
    .stdout()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** Every environment-cleanup observation row under one fixture root, wherever its run log landed. */
export function allCleanupRows(root: string, depth = 0): readonly Record<string, unknown>[] {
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

/** Observe the asynchronous round cleanup before a fixture stops its service. */
export async function waitForEnvironmentCleanup(workdir: string, run: string): Promise<void> {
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
export async function ageOpening(path: string): Promise<void> {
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
export function logRows(): Readonly<{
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

export const DECLARATION = "{}\n"

/**
 * How many 0.05 s turns a fixture shell waits to be released before it gives up
 * and exits: 120 s, above this file's longest test timeout (60 s). A fixture
 * that waits without a bound outlives the run whenever the test dies before
 * releasing it, and that leak is what km-infra's test-fixture-process-leaks
 * guard reads; a bound under the timeout would cut a legitimate wait short
 * instead.
 */
export const FIXTURE_WAIT_TURNS = 2400

/** The lines of a fixture's bounded wait: turn until `test` stops holding, then give up loudly. */
export function waitingFor(test: string, why: string): readonly string[] {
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

export async function identity(git: Git): Promise<void> {
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
}

export type World = Readonly<{
  git: Git
  /** The clone the service runs in, on `main`. */
  work: string
  /** Where the queue writes; under the world, so nothing lands elsewhere. */
  workdir: string
}>

/** A bare remote whose `main` declares the queue, and a clone of it. */
export async function world(eventQueue = true, declaration = DECLARATION): Promise<World> {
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

/** Whether `head` is on origin's main. */
export async function landed(w: World, head: string): Promise<boolean> {
  await w.git(["fetch", "--quiet", "origin", "main"])
  return w.git(["merge-base", "--is-ancestor", head, "FETCH_HEAD"]).then(
    () => true,
    () => false,
  )
}

/** The target's declaration taken away at the remote: a queue that is no longer there. */
export async function undeclare(w: World): Promise<void> {
  await w.git(["rm", "--quiet", ".yrd.yml"])
  await w.git(["commit", "--quiet", "-m", "the queue's declaration, taken away"])
  await w.git(["push", "--quiet", "origin", "main"])
}

/** The target's declaration replaced with `text` at the remote: a mechanic's edit, as the service sees it. */
export async function redeclare(w: World, text: string): Promise<void> {
  writeFileSync(join(w.work, ".yrd.yml"), text)
  await w.git(["commit", "--quiet", "-am", "the target's declaration, edited"])
  await w.git(["push", "--quiet", "origin", "main"])
}

export type GitlinkWorld = World &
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
export async function gitlinkWorld(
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
  cpSync(resolve(import.meta.dirname, "../../src"), join(submoduleWork, "packages/yrd-cli/src"), { recursive: true })
  // The runtime reads its version from the package manifest beside src (version.ts imports ../package.json).
  cpSync(resolve(import.meta.dirname, "../../package.json"), join(submoduleWork, "packages/yrd-cli/package.json"))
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
  symlinkSync(resolve(import.meta.dirname, "../../node_modules"), join(cli, "node_modules"), "dir")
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

/** Call once per test file: an idle host for the cleanup's process census, and an end for every run and root. */
export function useQueueWorlds(): void {
  useFixtureService()
  beforeAll(async () => {
    if (process.platform !== "linux") return
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    idleCensus = { ...observed, rows: [], coverage: { ...observed.coverage, complete: true, unreadable: [] } }
  })
  beforeEach(() => {
    if (idleCensus !== undefined) vi.spyOn(removely, "inspectProcessCensus").mockResolvedValue(idleCensus)
  })
  afterEach(async () => {
    await releaseFixtures()
    vi.useRealTimers()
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
}
