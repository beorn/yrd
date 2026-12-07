/**
 * @reach fs-walk <fixture-only: queue watch scans a temporary remote and log workdir>
 * @failure  A watch that cannot be trusted to END is a watch nobody scripts
 *           against: the retired monitor exited 0 whatever became of the
 *           change, so a seat waiting on `yrd watch <branch>` learned nothing
 *           from its exit and had to grep the output. A watch given a change
 *           runs to that change's ending and exits with the ending's own code,
 *           exactly as `yrd check` does (plan.md:150).
 * @level    l2 (a real remote and a clone under a temporary root;
 *           `coreQueueCommand` driven directly, no process boundary)
 * @consumer a seat scripting `yrd watch my-branch && deploy` · the operator
 *           reading the live table
 */

import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import { fillStatusStore } from "./support/status-store.ts"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  archiveQueue,
  archivedChangesPrefix,
  changeInput,
  changesRef,
  createEventQueue,
  createEventStore,
  readConfig,
  readChangeEvents,
  readEventQueue,
  formatRunnerClaim,
  pauseRef,
  queueRef,
  runnerRef,
  writeQueueEvent,
  readJournals,
  submit,
  settleWithdrawIntent,
  stageWithdrawIntent,
  withdrawIntentFile,
  writeQueueIntent,
  type Git,
} from "@yrd/queue-core"
import { openEvents } from "gitomic/events"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { openLog, runId, runStartedAt } from "../../yrd-queue-core/src/log.ts"
import { runYrdProcess } from "../src/cli.ts"
import { formatStoredQueueAddress } from "../src/address.ts"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import type { YrdCliIO } from "../src/types.ts"
import { stageInfo, type ChangeDetail } from "../src/watch-detail.tsx"
import { runIdentifier, runShortName } from "../src/watch-format.ts"
import type { WatchSnapshot, WatchSource } from "../src/watch-pane.tsx"
import { readRunnerFacts, runnerLine } from "../src/watch-runner.ts"
import type { WatchRow } from "../src/watch-rows.ts"

type PaneProps = Readonly<{
  snapshot: WatchSnapshot
  sources?: readonly WatchSource[]
  open?: (row: WatchRow) => Promise<ChangeDetail>
  load?: (request?: Readonly<{ draftWindow: "7d" | "all" }>) => Promise<WatchSnapshot>
  onEnding?: (code: 0 | 1 | 2) => void
}>
const rendered: {
  snapshot: WatchSnapshot | undefined
  sources?: readonly WatchSource[]
  open: PaneProps["open"]
  load: PaneProps["load"]
  onEnding?: PaneProps["onEnding"]
  onWait?: () => Promise<void>
  unmount: ReturnType<typeof vi.fn>
} = vi.hoisted(() => ({
  load: undefined,
  unmount: vi.fn(),
  open: undefined,
  snapshot: undefined,
}))
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()) }))
vi.mock("silvery/runtime", async (original) => ({
  ...(await original<typeof import("silvery/runtime")>()),
  run: async (element: Readonly<{ props: PaneProps }>) => {
    rendered.sources = element.props.sources
    rendered.snapshot = element.props.snapshot
    rendered.open = element.props.open
    rendered.load = element.props.load
    rendered.onEnding = element.props.onEnding
    return {
      unmount: rendered.unmount,
      waitUntilExit: async () => {
        await rendered.onWait?.()
      },
    }
  },
}))

const declaredQueues = vi.hoisted(
  () =>
    [] as {
      serviceName: string
      repository: { name: string; path: string }
      queue: { base: string }
      owner: string
    }[],
)
vi.mock("@yrd/queue-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@yrd/queue-core")>()
  return {
    ...actual,
    get yrdQueueRunnerDeclarations() {
      return declaredQueues
    },
  }
})

function renderedSnapshot(): WatchSnapshot | undefined {
  return rendered.snapshot
}

type ExecutionDocument<T> = { local: true; value: T } | { local: false; why: string }
type HistoricalRun = Readonly<{
  id: string
  branch: string
  at: string
  startedAt?: string
  decision?: string
  checks: readonly { log?: string }[]
}>

/** The local execution read, narrowed the way a reader must before using it (#28522). */
function localExecution<T>(execution: ExecutionDocument<T>): T {
  if (execution.local !== true) throw new Error(execution.why)
  return execution.value
}

/** The detail the pane would open for each row: the loader the command handed it, called as the pane would. */
async function renderedDetails(snapshot: WatchSnapshot): Promise<readonly ChangeDetail[]> {
  const open = rendered.open
  if (open === undefined) throw new Error("interactive watch rendered no detail loader")
  return Promise.all(snapshot.rows.map((row) => open(row)))
}

const roots: string[] = []
const gitSuperBin = resolve(Bun.resolveSync("git-super", import.meta.dirname), "../../bin")

// Rows assert commit authors. The queue names its OWN commits yrd and never inherits an ambient identity
// (D14), so a fixture standing in for a person states that person to the caller's Git (see `elsewhere`); the
// exported seat identity is still lifted so no unrelated row inherits a seat, and put back after.
const GIT_IDENTITY = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const
const liftedIdentity = new Map<string, string>()
beforeAll(() => {
  for (const key of GIT_IDENTITY) {
    const value = process.env[key]
    if (value === undefined) continue
    liftedIdentity.set(key, value)
    delete process.env[key]
  }
})

afterAll(() => {
  for (const [key, value] of liftedIdentity) process.env[key] = value
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

type Capture = Readonly<{ io: YrdCliIO; stdout(): string; stderr(): string }>

function capture(cwd: string): Capture {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      localBranchProtections: null,
      color: false,
      cwd,
      stderr(text) {
        stderr += text
      },
      stdout(text) {
        stdout += text
      },
    },
    stderr: () => stderr,
    stdout: () => stdout,
  }
}

type World = Readonly<{ git: Git; work: string; workdir: string }>

/**
 * A bare remote whose `main` declares one check, and a clone of it. The check
 * passes or fails on a file the change itself carries, so a test decides an
 * ending by what it commits rather than by stubbing anything.
 */
async function world(check = "test -f pass.txt"): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-watch-"))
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
  writeFileSync(join(work, ".yrd.yml"), `checks:\n  - verify:\n      run: ${check}\n`)
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  const w = { git, work, workdir }
  // Since 25041 a queue is its event ref: submit refuses a target without one.
  await createWorldEventQueue(w)
  return w
}

/** A change on its own branch, submitted; `passes` decides what the declared check will say about it. */
async function change(w: World, branch: string, passes: boolean): Promise<void> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  if (passes) writeFileSync(join(w.work, "pass.txt"), "pass\n")
  else writeFileSync(join(w.work, `${branch.replace(/\//gu, "-")}.txt`), "no pass file\n")
  await w.git(["add", "."])
  await w.git(["commit", "--quiet", "-m", `${branch} does its work`])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch,
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
  })
}

/** One queue round, so the changes reach an ending before the watch reads them. */
async function drain(w: World): Promise<void> {
  const run = capture(w.work)
  await coreQueueCommand(
    w.work,
    run.io,
    { command: "run" },
    {
      json: true,
      workdir: w.workdir,
      // The root runner seals ambient PATH. Declare the real merge dependency
      // in this fixture's child environment, as the queue-core run suite does.
      env: { ...process.env, PATH: [gitSuperBin, process.env.PATH ?? ""].join(delimiter) },
    },
  )
}

/**
 * A Git executable that moves a ref EXACTLY at the fetch boundary — the one
 * instant between a listing's advertisement and its fetch — and passes every
 * other call, and the real result, straight through. It counts the fetches that
 * name `names`; while fewer than `moves` have run (one by default,
 * `Number.POSITIVE_INFINITY` to keep a queue hot for every attempt) it moves
 * `ref` between `from` and `to`, alternating each time. `moved()` reads the
 * moves back for a row to assert the race happened. A listing handed the
 * executable as its `selection` meets a race that is caused, never faked.
 */
function movingOnFetchGit(
  w: World,
  options: Readonly<{
    remote: string
    ref: string
    from: string
    to: string
    names: string
    moves?: number
  }>,
): Readonly<{ executable: string; moved(): number }> {
  const count = join(w.workdir, "moving-git-count")
  const executable = join(w.workdir, "moving-git.ts")
  writeFileSync(
    executable,
    `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args.includes("fetch") && args.some((arg) => arg.includes(${JSON.stringify(options.names)}))) {
  const before = existsSync(${JSON.stringify(count)}) ? Number(readFileSync(${JSON.stringify(count)}, "utf8")) : 0
  const next = before + 1
  writeFileSync(${JSON.stringify(count)}, String(next))
  if (next <= ${String(options.moves ?? 1)}) {
    const moving = next % 2 === 1
    const applied = Bun.spawnSync(["git", "--git-dir", ${JSON.stringify(options.remote)}, "update-ref", ${JSON.stringify(options.ref)}, moving ? ${JSON.stringify(options.to)} : ${JSON.stringify(options.from)}, moving ? ${JSON.stringify(options.from)} : ${JSON.stringify(options.to)}], { stdout: "pipe", stderr: "pipe" })
    if (applied.exitCode !== 0) throw new Error(new TextDecoder().decode(applied.stderr))
  }
}
const result = Bun.spawnSync(["git", ...args], { stdin: "inherit", stdout: "pipe", stderr: "pipe" })
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
process.exit(result.exitCode)
`,
  )
  chmodSync(executable, 0o755)
  return {
    executable,
    moved: () => Math.min(fs.existsSync(count) ? Number(readFileSync(count, "utf8")) : 0, options.moves ?? 1),
  }
}

describe("event queue observation refusals", () => {
  /** @failure @cto ad1865f6: a local read showed a change with a standing withdraw intent as still
   *          open, so the caller who withdrew it read the queue as ignoring the request.
   * @level l2 @consumer a seat that filed a withdraw intent and reads the queue locally
   */
  it("projects a standing withdraw intent as withdrawn in list JSON, before the queue's next tick", async () => {
    const w = await world()
    await change(w, "task/pending-withdraw", true)
    const head = (await w.git(["rev-parse", "task/pending-withdraw"])).trim()
    const before = capture(w.work)
    expect(await coreQueueCommand(w.work, before.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    type Listing = { published: { changes: readonly { branch: string; state: string; reason?: string }[] } }
    const open = JSON.parse(before.stdout()) as Listing
    expect(open.published.changes.find((row) => row.branch === "task/pending-withdraw")?.state).toBe("queued")

    writeQueueIntent(w.workdir, {
      intent: "withdraw",
      queue: "main",
      branch: "task/pending-withdraw",
      head,
      requester: "@dev/2",
      uid: process.getuid?.() ?? 0,
      at: new Date().toISOString(),
      reason: "the seat filed it and reads back",
    })

    const after = capture(w.work)
    expect(await coreQueueCommand(w.work, after.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const listed = JSON.parse(after.stdout()) as Listing
    expect(listed.published.changes.find((row) => row.branch === "task/pending-withdraw")).toMatchObject({
      state: "cancelled",
      reason: "withdrawn (awaiting the queue's next tick)",
    })

    // A settled "superseded" intent names the old head on the new head's row, so the request
    // does not seem to have vanished once the queue no longer shows it as standing.
    const oldHead = "1".repeat(40)
    settleWithdrawIntent(stageWithdrawIntent(withdrawIntentFile(w.workdir, "main", "task/pending-withdraw")), {
      kind: "superseded",
      intentHead: oldHead,
      queueHead: head,
      at: new Date().toISOString(),
    })
    const resubmitted = capture(w.work)
    expect(
      await coreQueueCommand(w.work, resubmitted.io, { command: "list" }, { json: true, workdir: w.workdir }),
    ).toBe(0)
    const current = JSON.parse(resubmitted.stdout()) as {
      published: { changes: readonly { branch: string; state: string; diagnostic?: string }[] }
    }
    expect(current.published.changes.find((row) => row.branch === "task/pending-withdraw")).toMatchObject({
      state: "queued",
      diagnostic: expect.stringContaining(`withdraw for ${oldHead.slice(0, 12)} superseded by ${head.slice(0, 12)}`),
    })
  })

  // AC4: reader-level fallback facts were invisible in the actual list/watch
  // outputs. One real command journey proves JSON facts, human narration and
  // watch deduplication without adding a test-only production surface.
  it("names raw journal fallback in list JSON and never again across watch refreshes", async () => {
    const w = await world()
    // The read is scoped to the rounds this listing names (@i/10-yrd/28799),
    // so the journal that carries the fallback has to be a round of a listed
    // change. Its projection is moved aside — the inode is preserved, so the
    // completed read below still reuses it — to put the read on the raw path.
    await change(w, "task/fallback", false)
    await drain(w)
    const logs = join(w.workdir, "logs")
    const run = readdirSync(logs)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .at(-1)!
      .slice(0, -".jsonl".length)
    const artifact = join(logs, `${run}.projection.json`)
    const held = `${artifact}.held`
    renameSync(artifact, held)
    const json = capture(w.work)
    expect(await coreQueueCommand(w.work, json.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const listed = JSON.parse(json.stdout()) as {
      execution: ExecutionDocument<{
        fallbacks?: { count: number; reasons: readonly { reason: string; count: number; example: string }[] }
        unread?: number
      }>
      localRunner: ExecutionDocument<{ projectionFallbackReport?: { run: string; reason: string } }>
    }
    const execution = localExecution(listed.execution)
    // ONE counted fact per reason, never one entry per round: the whole point
    // of 28799 is that 3,006 of these are the same sentence.
    expect(execution.fallbacks).toMatchObject({ count: 1, reasons: [{ reason: "missing", count: 1 }] })
    expect(execution.fallbacks?.reasons[0]?.example).toContain(`${run}.projection.json`)
    // The journal read above already persisted the rebuilt projection
    // (28908), so the runner header read later in the same command finds it
    // present; the fallback is named once, in the journal facts.
    expect(localExecution(listed.localRunner).projectionFallbackReport).toBeUndefined()
    expect(json.stderr()).toBe("")

    // The first read rebuilt the facts and persisted the projection (28908),
    // so every read after it finds the projection present: no notice, in
    // either format, however often a watch refreshes.
    const unlinkedJournal = join(
      logs,
      `q-${new Date(Date.now() - 60_000).toISOString().replaceAll(/[-:.]/gu, "")}-unlinked.jsonl`,
    )
    writeFileSync(unlinkedJournal, "")
    const human = capture(w.work)
    expect(await coreQueueCommand(w.work, human.io, { command: "list" }, { workdir: w.workdir })).toBe(0)
    expect(human.stderr()).not.toContain("the projection was missing")
    expect(human.stderr()).toContain(
      "normal selection scoping — pass 'yrd queue show <branch>' or 'yrd queue show --all' to read other rounds",
    )
    rmSync(unlinkedJournal)
    expect(fs.existsSync(artifact)).toBe(true)
    const watched = capture(w.work)
    rendered.onWait = async () => {
      if (rendered.load === undefined) throw new Error("watch supplied no refresh loader")
      await rendered.load()
      await rendered.load()
    }
    try {
      expect(
        await coreQueueCommand(
          w.work,
          watched.io,
          { command: "list", watch: true },
          { interactive: true, workdir: w.workdir },
        ),
      ).toBe(0)
      expect(watched.stderr()).not.toContain("the projection was missing")
    } finally {
      rendered.onWait = undefined
    }
    renameSync(held, artifact)
    const completed = capture(w.work)
    expect(await coreQueueCommand(w.work, completed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(
      0,
    )
    const completedDocument = JSON.parse(completed.stdout()) as typeof listed
    expect(localExecution(completedDocument.execution).fallbacks).toBeUndefined()
    expect(localExecution(completedDocument.localRunner).projectionFallbackReport).toBeUndefined()
  })

  // 29994: a run that is still provisioning has not written its projection yet.
  // Naming that `missing` reads as a broken instrument, and two seats correctly
  // stopped the line over it in 25 minutes. The word is only claimed when the
  // run's OWN facts prove it: its journal is still open and the round lock was
  // taken at or before that run's start. The runner's `provisioning` state alone
  // proves nothing — a released round leaves its lock body naming a live service,
  // so it survives between rounds (measured on hh-dev, 2026-10-18).
  it("names a provisioning run's unwritten projection, and keeps missing for a completed run (29994)", async () => {
    const w = await world()
    await change(w, "task/provisioning", false)
    await drain(w)
    const logs = join(w.workdir, "logs")
    const run = readdirSync(logs)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .at(-1)!
      .slice(0, -".jsonl".length)
    const completedLines = readFileSync(join(logs, `${run}.jsonl`), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
    // A run the listing does not read — no change event points at it — and newer
    // than the round just drained, so the runner's own read falls back to a raw
    // journal whose projection artifact does not exist yet.
    const startedAt = runStartedAt(run)!.getTime() + 1
    const pending = runId(new Date(startedAt))
    const lock = (since: number): void =>
      writeFileSync(
        join(w.workdir, "round.lock"),
        JSON.stringify({ pid: process.pid, command: "yrd", since: new Date(since).toISOString() }),
      )
    const list = async (): Promise<{
      state: string
      projectionFallback?: { run: string; reason: string; runnerState?: string }
    }> => {
      const out = capture(w.work)
      expect(await coreQueueCommand(w.work, out.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
      const document = JSON.parse(out.stdout()) as {
        published: { runner: { state: string } }
        localRunner: ExecutionDocument<{ projectionFallbackReport?: { run: string; reason: string } }>
      }
      return {
        state: document.published.runner.state,
        projectionFallback: localExecution(document.localRunner).projectionFallbackReport,
      }
    }

    // An open journal — its closing `remote-calls` row is not written yet — in
    // its own round's lock window: the projection is simply not there yet.
    writeFileSync(
      join(logs, `${pending}.jsonl`),
      completedLines.filter((line) => (JSON.parse(line) as { kind?: string }).kind !== "remote-calls").join("\n") +
        "\n",
    )
    lock(startedAt - 2_000)
    const provisioning = await list()
    // The word is no longer read from the lock, so the state reads
    // idle; the not-yet-written relabel now stands on the run-owned proof in
    // projectionFallbackReport alone (open journal, lock at or before start).
    expect(provisioning.state).toBe("idle")
    expect(provisioning.projectionFallback).toMatchObject({
      run: pending,
      reason: "not-yet-written",
      runnerState: "idle",
    })

    // The same run finished (it wrote `remote-calls`) while a newer round holds
    // the lock. Its absent projection is a fault and must stay `missing`, with
    // the runner state only as context (@yrd/29994 review).
    writeFileSync(join(logs, `${pending}.jsonl`), completedLines.join("\n") + "\n")
    lock(startedAt + 60_000)
    const newerRound = await list()
    // The newer round's lock body no longer supplies the word at all,
    // so the state is the journal's own reading and the missing projection
    // carries no runnerState context.
    expect(newerRound.state).toBe("idle")
    expect(newerRound.projectionFallback).toMatchObject({
      run: pending,
      reason: "missing",
    })
    expect(newerRound.projectionFallback?.runnerState).toBe("idle")

    // The completed run's OWN lock body still on disk (the between-rounds case):
    // the lock predates the run's start, and the closing row still decides.
    lock(startedAt - 2_000)
    const betweenRounds = await list()
    expect(betweenRounds.projectionFallback).toMatchObject({
      run: pending,
      reason: "missing",
    })
    expect(betweenRounds.projectionFallback?.runnerState).toBe("idle")

    // The same run finished with an unreadable trace: run.ts replaces the
    // closing `remote-calls` row with a warning under that subject, and that is
    // proof the round ended too. The own lingering lock must not resurrect the
    // not-yet-written word (@yrd/29994 review).
    writeFileSync(
      join(logs, `${pending}.jsonl`),
      completedLines
        .map((line) => {
          const record = JSON.parse(line) as { kind?: string; run?: string; at?: string }
          return record.kind === "remote-calls"
            ? JSON.stringify({
                kind: "warning",
                subject: "remote-calls",
                reason: "trace2 log unreadable",
                run: record.run,
                at: record.at,
              })
            : line
        })
        .join("\n") + "\n",
    )
    lock(startedAt - 2_000)
    const unreadableTrace = await list()
    expect(unreadableTrace.projectionFallback).toMatchObject({
      run: pending,
      reason: "missing",
    })
    expect(unreadableTrace.projectionFallback?.runnerState).toBe("idle")

    // 30401: a concurrent unrelated `drop --local --release-checkout` journal at
    // the same instant (or newer) must never be named as the queue entry's or
    // runner's projectionFallback.
    const dropId = `${pending.slice(0, -8)}zzzzzzzz`
    writeFileSync(
      join(logs, `${dropId}.jsonl`),
      `${JSON.stringify({ kind: "run", run: dropId, at: new Date(startedAt).toISOString(), target: "origin#main", command: "drop --local --release-checkout" })}\n` +
        `${JSON.stringify({ kind: "queue", run: dropId, at: new Date(startedAt).toISOString(), queue: "origin#main" })}\n`,
    )
    const withConcurrentDrop = await list()
    expect(withConcurrentDrop.projectionFallback).toMatchObject({
      run: pending,
      reason: "missing",
    })
    expect(withConcurrentDrop.projectionFallback?.run).not.toBe(dropId)
  })

  // Queue list built the claim-bearing runner one line above the state
  // derivation and then read the state from the claim-less local facts, so the
  // JSON printed the published claim beside a state word that never saw it —
  // measured on hh-dev as state "provisioning" over claim State "idle" in five
  // consecutive samples, the only provisioning evidence being a lingering
  // round-lock body. The state in the document must be the merged runner's.
  it("reads the list JSON runner state from the claim-bearing runner, not the local facts", async () => {
    const w = await world()
    await change(w, "task/claim-state", false)
    await drain(w)
    // The runner's own published claim, fresh, saying idle: a parentless root
    // commit on the runner ref, in the publisher's own format.
    const now = new Date()
    const claim = formatRunnerClaim({
      host: "queue-host",
      pid: process.pid,
      started: now.toISOString(),
      at: now.toISOString(),
      beatMs: 60_000,
      state: "idle",
      since: now.toISOString(),
    })
    const tree = (await w.git(["hash-object", "-t", "tree", "/dev/null"])).trim()
    const claimCommit = (await w.git(["commit-tree", tree, "-m", claim])).trim()
    await w.git(["push", "--quiet", "origin", `${claimCommit}:${runnerRef("main")}`])
    // The between-rounds residue: a released round's lock body, still naming a
    // live pid (this process), left on disk after the round ended.
    writeFileSync(
      join(w.workdir, "round.lock"),
      JSON.stringify({ pid: process.pid, command: "yrd", since: new Date(Date.now() - 60_000).toISOString() }),
    )
    const out = capture(w.work)
    expect(await coreQueueCommand(w.work, out.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const listed = JSON.parse(out.stdout()) as {
      published: { runner: { state: string; signal: string; claim?: { State: string } } }
    }
    expect(listed.published.runner.signal).toBe("fresh")
    expect(listed.published.runner.state).toBe(listed.published.runner.claim?.State)
    expect(listed.published.runner.state).not.toBe("provisioning")
  })

  // AC (28918): a source-changed artifact is repaired ONLY once its round's
  // writer is proven gone, and the proof is made by the CLI and injected into
  // the reader. The journal header's pid is edited to name no process — the
  // state every finished run of an exited runner is in — which also makes the
  // artifact source-changed, so the next read must rebuild and persist it.
  it("repairs, through the list read, a source-changed journal whose round's writer is gone (28918)", async () => {
    const w = await world()
    await change(w, "task/terminal", false)
    await drain(w)
    const logs = join(w.workdir, "logs")
    const run = readdirSync(logs)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .at(-1)!
      .slice(0, -".jsonl".length)
    const journalPath = join(logs, `${run}.jsonl`)
    const artifact = join(logs, `${run}.projection.json`)
    const lines = readFileSync(journalPath, "utf8").split("\n")
    const header = JSON.parse(lines[0]!) as Record<string, unknown>
    lines[0] = JSON.stringify({ ...header, pid: 2_000_000_000 })
    writeFileSync(journalPath, lines.join("\n"))
    const before = readFileSync(artifact, "utf8")

    const json = capture(w.work)
    expect(await coreQueueCommand(w.work, json.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const listed = JSON.parse(json.stdout()) as {
      execution: ExecutionDocument<{
        fallbacks?: { count: number; reasons: readonly { reason: string }[]; persisted?: number }
      }>
    }
    expect(localExecution(listed.execution).fallbacks).toMatchObject({
      count: 1,
      reasons: [{ reason: "source-changed", count: 1 }],
      persisted: 1,
    })
    expect(readFileSync(artifact, "utf8")).not.toBe(before)

    // One repair per terminal journal: the next read finds the projection present.
    const again = capture(w.work)
    expect(await coreQueueCommand(w.work, again.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(
      localExecution(
        (JSON.parse(again.stdout()) as { execution: ExecutionDocument<{ fallbacks?: unknown }> }).execution,
      ).fallbacks,
    ).toBeUndefined()
  })

  // 28799 review finding 1: the raw fallback has NO cutoff. An old round can be
  // the only journal a currently listed change has, so a bound that reached it
  // would drop that change's fact while the page still read complete. The
  // change's own round here is older than 256 unprojected rounds naming none.
  it("reads a listed change's own journal raw however many newer unprojected rounds precede it", async () => {
    const w = await world()
    await change(w, "task/old-fact", false)
    await drain(w)
    const head = (await w.git(["rev-parse", "task/old-fact"])).trim()
    const logs = join(w.workdir, "logs")
    // The listed change's OWN journal, with no `finish()` so it carries no
    // disposable projection, and OLDER than every round written below.
    const own = openLog(logs, () => new Date(Date.now() - 300 * 60_000))
    own.write({ kind: "run", target: "main", queue: "main" })
    own.write({ kind: "message", branch: "task/old-fact", head, says: "failed", to: "notify", delivered: true })
    const ownPath = join(logs, `${own.id}.jsonl`)
    // 256 rounds NEWER than the change's own, none of them naming a change.
    const newer: string[] = []
    for (let offset = 1; offset <= 256; offset++) {
      const notice = openLog(logs, () => new Date(Date.now() + offset * 60_000))
      notice.write({ kind: "run", target: "main", queue: "main" })
      notice.write({ kind: "message", says: "this round names no change", to: "notify", delivered: true })
      // No `finish()`: these rounds never wrote a disposable projection.
      newer.push(join(logs, `${notice.id}.jsonl`))
    }
    const read = vi.spyOn(fs, "readFileSync")
    try {
      const listing = capture(w.work)
      expect(
        await coreQueueCommand(w.work, listing.io, { command: "list", all: true }, { json: true, workdir: w.workdir }),
      ).toBe(0)
      const document = JSON.parse(listing.stdout()) as {
        published: { changes: { branch: string; state: string }[] }
        execution: ExecutionDocument<{ dir: string; unread?: number }>
      }
      const execution = localExecution(document.execution)
      const row = document.published.changes.find(({ branch }) => branch === "task/old-fact")
      expect(row).toBeDefined()
      expect(execution.dir).toBe(logs)
      // Nothing in the window was left unread, and every unprojected round —
      // the change's own among the 256 newer ones — was parsed RAW.
      expect(execution.unread).toBeUndefined()
      expect(read.mock.calls.map(([path]) => String(path))).toContain(ownPath)
      expect(newer.filter((path) => read.mock.calls.some(([call]) => String(call) === path))).toHaveLength(256)
      // The fact itself reached the row. A cutoff that reached this round would
      // have left the change reading its Git-derived state instead, while the
      // page still read complete.
      expect(row?.state).toBe("failed")
    } finally {
      read.mockRestore()
    }
  })

  // AC2/3/5: the command's two readers must both skip completed raw journals.
  // Reader-unit tests cannot see a hidden raw read or inflated decision count
  // in list/watch composition, so use one real failed run and two notice rounds.
  it("completed list and watch skip raw journals and count one failure across notice-only rounds", async () => {
    const w = await world()
    await change(w, "task/failure", false)
    await drain(w)
    const head = (await w.git(["rev-parse", "task/failure"])).trim()
    const logs = join(w.workdir, "logs")
    for (let attempt = 0; attempt < 2; attempt++) {
      const notice = openLog(logs, () => new Date(Date.now() + attempt + 1))
      notice.write({ kind: "run", target: "main", queue: "main" })
      notice.write({ kind: "message", branch: "task/failure", head, says: "failed", to: "notify", delivered: true })
      notice.finish()
    }
    const paths = new Set(
      readdirSync(logs)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => join(logs, name)),
    )
    expect(paths.size).toBe(3)
    const read = vi.spyOn(fs, "readFileSync")
    try {
      const listed = capture(w.work)
      expect(await coreQueueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
      const document = JSON.parse(listed.stdout()) as {
        published: { changes: { branch: string; state: string }[] }
        execution: ExecutionDocument<{ fallbacks?: unknown }>
      }
      expect(document.published.changes.filter((row) => row.branch === "task/failure")).toHaveLength(1)
      expect(document.published.changes[0]?.state).toBe("failed")
      expect(localExecution(document.execution).fallbacks).toBeUndefined()
      const watched = capture(w.work)
      rendered.onWait = async () => {
        if (rendered.load === undefined) throw new Error("watch supplied no refresh loader")
        const refreshed = await rendered.load()
        expect(refreshed.decisions).toHaveLength(1)
      }
      try {
        expect(
          await coreQueueCommand(
            w.work,
            watched.io,
            { command: "list", watch: true },
            { interactive: true, workdir: w.workdir },
          ),
        ).toBe(0)
        expect(rendered.snapshot?.decisions).toHaveLength(1)
      } finally {
        rendered.onWait = undefined
      }
      expect(read.mock.calls.filter(([path]) => paths.has(String(path)))).toHaveLength(0)
      const item = rendered.snapshot?.rows.find(({ row }) => row.branch === "task/failure")
      const open = rendered.sources?.[0]?.open ?? rendered.open
      if (item === undefined || open === undefined) {
        throw new Error("watch did not expose its listed row and detail opener")
      }
      const detail = await open(item)
      expect(detail.journal?.id).toBe(item.run?.id ?? item.row.run)
      expect(detail.journal?.steps.length).toBeGreaterThan(0)
      expect(read.mock.calls.filter(([path]) => paths.has(String(path)))).toHaveLength(1)
    } finally {
      read.mockRestore()
    }
  })

  /** @failure Event queue stats could report success after Git-Super refused its root observation.
   * @level l2 @consumer operator reading queue list and queue stats from the same event queue
   */
  it("event list and stats refuse an invalid root observation", async () => {
    const w = await world()

    const executable = join(w.workdir, "invalid-observer.sh")
    const selected = resolve(Bun.resolveSync("git-super", import.meta.dirname), "../../bin/git-super")
    const invalid = JSON.stringify({
      version: 1,
      outcome: "invalid",
      message: "fixture observation is invalid",
      notices: [],
    })
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = super ] && [ "$2" = observe ]; then printf '%s' '${invalid}'; exit 2; fi
exec '${selected.replaceAll("'", "'\\''")}' "$@"
`,
    )
    chmodSync(executable, 0o755)
    const options = {
      json: true,
      workdir: w.workdir,
      selection: { executable, contract: "root-v1" as const, scope: "local" as const, origin: "fixture" },
    }
    const listed = capture(w.work)
    expect(await coreQueueCommand(w.work, listed.io, { command: "list" }, options)).toBe(2)
    const listedDocument = JSON.parse(listed.stdout()) as { observation: { outcome: string } }
    expect(listedDocument.observation).toMatchObject({ outcome: "invalid" })

    const stats = capture(w.work)
    expect(await coreQueueCommand(w.work, stats.io, { command: "stats" }, options)).toBe(2)
    expect(stats.stderr()).toContain("fixture observation is invalid")
    expect(stats.stdout()).toBe("")
  })
})

describe("yrd watch, the ending's exit code", () => {
  /**
   * @failure A normal queue advance between the ref advertisement and event read kills JSON watch (27946).
   * @level l2 @consumer a submitter waiting for its selected change to merge
   * Existing fence and stale-pane tests never advance a real remote ref between reads.
   * The retry must not fetch unrelated history again (27957); reaching the ending alone missed that cost.
   * Archive custody, queue-only movement and successive stale branches exercise the same acquisition contract.
   * A mid-read malformed event remains a named invalid row; static invalid-chain coverage misses this retry.
   * Existing rows miss those transition shapes; no production seam is added.
   * Both default recent selection and --all must retain these fences; full-scope rows alone miss the selector.
   * The selected Git executable only schedules the real ref update; it fabricates no Git result or event.
   */
  it.each(
    (
      ["advance", "archive", "queue", "two-moves", "malformed", "disappear", "diverge", "diverge-kept"] as const
    ).flatMap((movement) => [
      { movement, scope: "default", all: false },
      { movement, scope: "all", all: true },
    ]),
  )("handles $movement during its $scope event listing", async ({ movement, all }) => {
    const w = await world()
    const branch = "task/advancing"
    await change(w, branch, true)
    const succeeds = ["advance", "archive", "queue", "two-moves", "malformed"].includes(movement)
    if (succeeds) await change(w, "task/unrelated", true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const ref = changesRef("main", branch)
    const chain = await openEvents({ ...store, ref, writer: "yrd" })
    const before = await chain.head()
    if (before === null) throw new Error("submitted fixture change has no event tip")
    const commit = (await w.git(["rev-parse", branch])).trim()
    await chain.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit })], { expect: before })
    const after = await chain.head()
    if (after === null) throw new Error("merged fixture change has no event tip")
    const remote = join(dirname(w.work), "remote.git")
    await w.git(["--git-dir", remote, "update-ref", ref, before, after])
    let divergent = commit
    if (movement === "diverge" || movement === "diverge-kept") {
      const unrelated = await openEvents({ ...store, ref: "refs/yrd/test/divergent", writer: "yrd" })
      await unrelated.append(
        [
          changeInput("opened", {
            queueTip: queue.tip,
            at: new Date(),
            commit: movement === "diverge-kept" ? before : commit,
            by: "yrd",
          }),
        ],
        {
          expect: null,
        },
      )
      const tip = await unrelated.head()
      if (tip === null) throw new Error("divergent fixture chain has no event tip")
      divergent = tip
    }
    let updates = [
      movement === "disappear" ? `delete ${ref} ${before}` : `update ${ref} ${succeeds ? after : divergent} ${before}`,
    ]
    if (movement === "malformed") {
      await w.git(["--git-dir", remote, "update-ref", ref, after, before])
      // Valid event framing, malformed Yrd data: no required queue/time/commit properties.
      await chain.append([{ type: "merged" }], { expect: after })
      const malformed = await chain.head()
      if (malformed === null) throw new Error("malformed fixture change has no event tip")
      await w.git(["--git-dir", remote, "update-ref", ref, before, malformed])
      updates = [`update ${ref} ${malformed} ${before}`]
    } else if (movement === "archive") {
      // Build custody with the real archive actuator, then replay its atomic remote transition during the read.
      await w.git(["--git-dir", remote, "update-ref", ref, after, before])
      const archived = await archiveQueue(store, "main", {
        dryRun: false,
        at: new Date(Date.now() + 8 * 86_400_000),
        by: "fixture",
        limit: 1,
      })
      expect(archived.readbacks.map((entry) => entry.branch)).toEqual([branch])
      const cold = `${archivedChangesPrefix("main")}${branch}`
      const coldTip = (await w.git(["--git-dir", remote, "rev-parse", cold])).trim()
      await w.git(["--git-dir", remote, "update-ref", "-d", cold, coldTip])
      await w.git(["--git-dir", remote, "update-ref", ref, before])
      updates = [`delete ${ref} ${before}`, `create ${cold} ${coldTip}`]
    } else if (movement === "queue") {
      // The selected change is already merged; only queue history moves across its advertised fence.
      await w.git(["--git-dir", remote, "update-ref", ref, after, before])
      const next = await writeQueueEvent(store, "main", {
        type: "observed",
        commit,
        by: "yrd-run",
        at: new Date(),
      })
      await w.git(["--git-dir", remote, "update-ref", queueRef("main"), queue.tip, next])
      updates = [`update ${queueRef("main")} ${next} ${queue.tip}`]
    } else if (movement === "two-moves") {
      const otherRef = changesRef("main", "task/unrelated")
      const other = await openEvents({ ...store, ref: otherRef, writer: "yrd" })
      const otherBefore = await other.head()
      if (otherBefore === null) throw new Error("second fixture change has no event tip")
      const otherCommit = (await w.git(["rev-parse", "task/unrelated"])).trim()
      await other.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit: otherCommit })], {
        expect: otherBefore,
      })
      const otherAfter = await other.head()
      if (otherAfter === null) throw new Error("second merged fixture change has no event tip")
      await w.git(["--git-dir", remote, "update-ref", otherRef, otherBefore, otherAfter])
      // Both stale histories must settle at successive fences, with one refresh for each branch.
      updates.push(`update ${otherRef} ${otherAfter} ${otherBefore}`)
    }

    const marker = join(w.workdir, "advanced")
    const fetches = join(w.workdir, "fetches.jsonl")
    const executable = join(w.workdir, "advancing-git.ts")
    writeFileSync(
      executable,
      `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args.includes("fetch")) {
  appendFileSync(${JSON.stringify(fetches)}, JSON.stringify(args) + "\\n")
}
const result = Bun.spawnSync(["git", ...args], { stdin: "inherit", stdout: "pipe", stderr: "pipe" })
if (result.exitCode === 0 && args.includes("ls-remote") && args.includes("refs/*") && !existsSync(${JSON.stringify(marker)})) {
  const moved = Bun.spawnSync(["git", "--git-dir", ${JSON.stringify(remote)}, "update-ref", "--stdin"], { stdin: Buffer.from(${JSON.stringify("start\n" + updates.join("\n") + "\nprepare\ncommit\n")}), stdout: "pipe", stderr: "pipe" })
  if (moved.exitCode !== 0) throw new Error(new TextDecoder().decode(moved.stderr))
  writeFileSync(${JSON.stringify(marker)}, "advanced")
}
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
process.exit(result.exitCode)
`,
    )
    chmodSync(executable, 0o755)
    const run = capture(w.work)
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 5_000)
    const watched = coreQueueCommand(
      w.work,
      run.io,
      {
        command: "list",
        all,
        terms: [branch],
        watch: movement !== "malformed",
        stop: stop.signal,
        intervalSeconds: 1,
      },
      {
        json: true,
        workdir: w.workdir,
        selection: { executable, contract: "native", scope: "default", origin: "real-Git race fixture" },
      },
    ).finally(() => clearTimeout(deadline))
    if (!succeeds) {
      await expect(watched).rejects.toThrow(
        new RegExp(
          `${movement === "disappear" ? "disappeared" : "diverged"} during event list: .*${before}.*${movement === "disappear" ? "absent" : divergent}`,
        ),
      )
      expect(readFileSync(marker, "utf8")).toBe("advanced")
      return
    }
    await expect(watched).resolves.toBe(0)
    expect(readFileSync(marker, "utf8")).toBe("advanced")
    const notices = run
      .stderr()
      .split("\n")
      .filter((line) => line.includes("advanced during event list"))
    expect(notices).toHaveLength(movement === "two-moves" ? 2 : 1)
    for (const notice of notices) expect(notice).toMatch(/read .+, observed .+, current .+/u)
    const rounds =
      movement === "malformed"
        ? [JSON.parse(run.stdout())]
        : run
            .stdout()
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
    expect(rounds.at(-1)).toMatchObject({
      published: { changes: [{ branch, state: movement === "malformed" ? "invalid" : "merged" }] },
    })
    if (movement === "malformed") {
      expect(rounds.at(-1)).toMatchObject({
        published: { changes: [{ ref, diagnostic: expect.stringContaining(ref) }] },
      })
      expect(run.stderr()).toContain("is malformed")
      expect(run.stderr()).toContain("needs Queue:")
    }
    const fetched = readFileSync(fetches, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
    // One initial full listing may acquire this chain; retrying the selected change must not acquire it again.
    // Count native acquisitions so the contract is independent of when progress narration is emitted.
    const unrelatedAcquisitions = fetched
      .flat()
      .filter((arg) => arg.includes("refs/yrd/") && arg.includes("task/unrelated")).length
    expect(unrelatedAcquisitions).toBeLessThanOrEqual(movement === "two-moves" ? 2 : 1)
    if (movement === "queue") {
      expect(fetched.flat().filter((arg) => arg.includes("refs/yrd/") && arg.includes(branch))).toHaveLength(1)
    }
  })

  /**
   * @failure A second change's event refs moving between the watcher's own
   *          advertisement and its fetch killed the watch with exit 2 (28941).
   *          The multi-prefix reader refuses to mix an advertisement with a
   *          later fetch and says "retry the reading", but the listing never
   *          retried that refusal, so an ordinary queue advance — another
   *          change landing on the same queue — ended a reviewer's watcher.
   * @level    l2 (a real remote and a clone under a temporary root;
   *           `coreQueueCommand` driven directly, no process boundary)
   * @consumer a seat waiting on `yrd list <branch> --watch` while other changes
   *           land on the same queue; it re-inventories instead of exiting.
   */
  it("re-inventories when another change's ref moves between the advertisement and the fetch", async () => {
    const w = await world()
    const branch = "task/watched"
    await change(w, branch, true)
    await change(w, "task/unrelated", true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    // The WATCHED change reaches its ending at its advertised tip, so a watch
    // that survives the unrelated move ends on this round with the ending's code.
    const ref = changesRef("main", branch)
    const chain = await openEvents({ ...store, ref, writer: "yrd" })
    const before = await chain.head()
    if (before === null) throw new Error("submitted fixture change has no event tip")
    const commit = (await w.git(["rev-parse", branch])).trim()
    await chain.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit })], { expect: before })
    const after = await chain.head()
    if (after === null) throw new Error("merged fixture change has no event tip")
    const remote = join(dirname(w.work), "remote.git")
    // The watched change is already at its merged tip on the remote: nothing
    // about it moves, so a surviving watch ends on its first round.

    // A SECOND change whose ref moves exactly between the reader's advertisement
    // and its fetch: advertised at the old tip, fetched at the new one.
    const otherRef = changesRef("main", "task/unrelated")
    const other = await openEvents({ ...store, ref: otherRef, writer: "yrd" })
    const otherBefore = await other.head()
    if (otherBefore === null) throw new Error("second fixture change has no event tip")
    const otherCommit = (await w.git(["rev-parse", "task/unrelated"])).trim()
    await other.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit: otherCommit })], {
      expect: otherBefore,
    })
    const otherAfter = await other.head()
    if (otherAfter === null) throw new Error("second merged fixture change has no event tip")
    // Advertised at the submitted tip; the executable moves it to the merged
    // tip exactly when the reader fetches.
    await w.git(["--git-dir", remote, "update-ref", otherRef, otherBefore, otherAfter])

    // The selected Git executable only schedules the real ref update at the
    // fetch boundary; it fabricates no Git result or event.
    const moving = movingOnFetchGit(w, {
      remote,
      ref: otherRef,
      from: otherBefore,
      to: otherAfter,
      names: "task/unrelated",
    })
    const run = capture(w.work)
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 5_000)
    const watched = coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: [branch], watch: true, stop: stop.signal, intervalSeconds: 1 },
      {
        json: true,
        workdir: w.workdir,
        selection: {
          executable: moving.executable,
          contract: "native",
          scope: "default",
          origin: "fetch-race fixture",
        },
      },
    ).finally(() => clearTimeout(deadline))
    // The watch survives the unrelated move and reaches ITS change's ending.
    await expect(watched).resolves.toBe(0)
    expect(moving.moved()).toBe(1)
    const rounds = run
      .stdout()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { published: { changes: readonly { branch: string; state: string }[] } })
    expect(rounds.at(-1)).toMatchObject({ published: { changes: [{ branch, state: "merged" }] } })
  })

  it("local drop retires a landed branch without acquiring a moving unrelated change", async () => {
    // Local retirement owns one branch. The watch race fixture makes its
    // unrelated inventory move real; an exact read need not acquire it at all.
    const w = await world()
    const branch = "task/landed-local-drop"
    const tip = (await w.git(["rev-parse", "main"])).trim()
    await w.git(["branch", branch, tip])
    await change(w, "task/unrelated", true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const ref = changesRef("main", "task/unrelated")
    const chain = await openEvents({ ...store, ref, writer: "yrd" })
    const before = await chain.head()
    if (before === null) throw new Error("unrelated submitted fixture has no event tip")
    const otherTip = (await w.git(["rev-parse", "task/unrelated"])).trim()
    await chain.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit: otherTip })], {
      expect: before,
    })
    const after = await chain.head()
    if (after === null) throw new Error("unrelated merged fixture has no event tip")
    const remote = join(dirname(w.work), "remote.git")
    await w.git(["--git-dir", remote, "update-ref", ref, before, after])
    const moving = movingOnFetchGit(w, { remote, ref, from: before, to: after, names: "task/unrelated" })
    const run = capture(w.work)
    await expect(
      coreQueueCommand(
        w.work,
        run.io,
        { command: "drop-local", branch, tip, by: "@dev/4" },
        {
          json: true,
          workdir: w.workdir,
          selection: {
            executable: moving.executable,
            contract: "native",
            scope: "default",
            origin: "local-drop unrelated-ref race fixture",
          },
        },
      ),
    ).resolves.toBe(0)
    const result: unknown = JSON.parse(run.stdout())
    expect(result).toMatchObject({ removed: [{ branch, head: tip }], kept: [], failed: [] })
    expect((await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim()).toBe("")
    expect((await w.git(["rev-parse", "task/unrelated"])).trim()).toBe(otherTip)
    expect(moving.moved()).toBe(0)
  })

  it("local drop keeps its own branch when the expected tip moves after inventory", async () => {
    const w = await world()
    const branch = "task/moving-local-drop"
    const tip = (await w.git(["rev-parse", "main"])).trim()
    await w.git(["branch", branch, tip])
    await change(w, "task/new-work", true)
    const next = (await w.git(["rev-parse", "task/new-work"])).trim()
    const run = capture(w.work)
    let moved = false
    run.io.localBranchProtections = async () => {
      if (!moved) {
        await w.git(["update-ref", `refs/heads/${branch}`, next, tip])
        moved = true
      }
      return { protections: [], evidence: [] }
    }
    // 30266: the branch was kept, so the command must not report success.
    await expect(
      coreQueueCommand(
        w.work,
        run.io,
        { command: "drop-local", branch, tip, by: "@dev/4" },
        { json: true, workdir: w.workdir },
      ),
    ).resolves.toBe(1)
    expect(moved).toBe(true)
    expect(JSON.parse(run.stdout())).toMatchObject({
      removed: [],
      kept: [
        {
          branch,
          head: tip,
          detail: `local ref ${fs.realpathSync(join(w.work, ".git"))}#refs/heads/${branch}: branch moved: expected ${tip}, found ${next}; branch kept`,
        },
      ],
      failed: [],
    })
    expect((await w.git(["rev-parse", branch])).trim()).toBe(next)
  })

  /**
   * @failure A selected ref that moves inside EVERY advertisement-to-fetch
   *          window is a re-inventory that can never agree; an unbounded loop
   *          with no output is the silent shape, so it gives up LOUDLY, naming
   *          the attempt count and the refs that kept moving (28941, @cto's
   *          bound ruling). A one-shot has no next tick, so it ends the command.
   * @level    l2 (a real remote and a clone under a temporary root;
   *           `coreQueueCommand` driven directly, no process boundary)
   * @consumer a caller running `yrd list <branch>` while a hot queue outruns one
   *           reading; it fails counted, and `runYrdProcess` maps the thrown
   *           error to the exit 2 the command already took for this conflict.
   */
  it("gives up loudly with the attempt count when a selected ref moves on every fetch", async () => {
    const w = await world()
    const branch = "task/watched"
    // The watched change stays QUEUED: only the other change moves, so the only
    // reason the reading cannot agree is the one this bead is about.
    await change(w, branch, true)
    await change(w, "task/unrelated", true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const remote = join(dirname(w.work), "remote.git")
    // A second change's ref with two valid tips to alternate between.
    const otherRef = changesRef("main", "task/unrelated")
    const other = await openEvents({ ...store, ref: otherRef, writer: "yrd" })
    const otherBefore = await other.head()
    if (otherBefore === null) throw new Error("second fixture change has no event tip")
    const otherCommit = (await w.git(["rev-parse", "task/unrelated"])).trim()
    await other.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit: otherCommit })], {
      expect: otherBefore,
    })
    const otherAfter = await other.head()
    if (otherAfter === null) throw new Error("second merged fixture change has no event tip")
    // Advertised at the submitted tip; the executable moves it at EVERY fetch,
    // so no advertisement can ever match the fetch that follows it.
    await w.git(["--git-dir", remote, "update-ref", otherRef, otherBefore, otherAfter])
    const moving = movingOnFetchGit(w, {
      remote,
      ref: otherRef,
      from: otherBefore,
      to: otherAfter,
      names: "task/unrelated",
      moves: Number.POSITIVE_INFINITY,
    })
    const run = capture(w.work)
    const oneShot = coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: [branch] },
      {
        workdir: w.workdir,
        selection: {
          executable: moving.executable,
          contract: "native",
          scope: "default",
          origin: "fetch-race fixture",
        },
      },
    )
    await expect(oneShot).rejects.toThrow(
      /event refs moved after the selected inventory 8 times in a row; giving up: refs\/yrd\/main\/changes\/task\/unrelated/u,
    )
    // A recovered race is no longer narrated per attempt (29386): no retry line is written, and the
    // exhaustion travels as the thrown error above — whose message names the count and the refs, and
    // which the process layer prints for the operator.
    expect(run.stderr()).not.toContain("(retry")
  })

  /**
   * @failure A watch is a LOOP: a queue advancing faster than one listing can
   *          read it must not end it. The exhaustion is said and the watch takes
   *          its next tick, then reaches the change's own ending (28941, @cto's
   *          ruling that a hot queue must never end a watch).
   * @level    l2 (a real remote and a clone under a temporary root;
   *           `coreQueueCommand` driven directly, no process boundary)
   * @consumer a seat waiting on `yrd list <branch> --watch` while other changes
   *           land on the same queue; the watch outlives every exhaustion.
   */
  it("keeps watching past an exhaustion and reaches the change's ending", async () => {
    const w = await world()
    const branch = "task/watched"
    await change(w, branch, true)
    await change(w, "task/unrelated", true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const remote = join(dirname(w.work), "remote.git")
    // The WATCHED change is already merged on the remote: nothing about it
    // moves, so once the queue rests the watch ends on its change's ending.
    const ref = changesRef("main", branch)
    const chain = await openEvents({ ...store, ref, writer: "yrd" })
    const before = await chain.head()
    if (before === null) throw new Error("submitted fixture change has no event tip")
    const commit = (await w.git(["rev-parse", branch])).trim()
    await chain.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit })], { expect: before })
    // A SECOND change's ref moves inside the first eight advertisement-to-fetch
    // windows — exactly the readings one listing takes — and then rests, so the
    // next round can agree and read the watched ending.
    const otherRef = changesRef("main", "task/unrelated")
    const other = await openEvents({ ...store, ref: otherRef, writer: "yrd" })
    const otherBefore = await other.head()
    if (otherBefore === null) throw new Error("second fixture change has no event tip")
    const otherCommit = (await w.git(["rev-parse", "task/unrelated"])).trim()
    await other.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit: otherCommit })], {
      expect: otherBefore,
    })
    const otherAfter = await other.head()
    if (otherAfter === null) throw new Error("second merged fixture change has no event tip")
    await w.git(["--git-dir", remote, "update-ref", otherRef, otherBefore, otherAfter])
    const moving = movingOnFetchGit(w, {
      remote,
      ref: otherRef,
      from: otherBefore,
      to: otherAfter,
      names: "task/unrelated",
      moves: 8,
    })
    const run = capture(w.work)
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 10_000)
    const watched = coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: [branch], watch: true, stop: stop.signal, intervalSeconds: 1 },
      {
        json: true,
        workdir: w.workdir,
        selection: {
          executable: moving.executable,
          contract: "native",
          scope: "default",
          origin: "fetch-race fixture",
        },
      },
    ).finally(() => clearTimeout(deadline))
    // The watch says the exhaustion once and then reaches ITS change's ending.
    await expect(watched).resolves.toBe(0)
    expect(run.stderr()).toContain("8 times in a row")
    const rounds = run
      .stdout()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { published: { changes: readonly { branch: string; state: string }[] } })
    expect(rounds.at(-1)).toMatchObject({ published: { changes: [{ branch, state: "merged" }] } })
  })

  it("names a moved queue ref on stderr and reaches the change's ending on the next watch tick", async () => {
    const w = await world()
    const branch = "task/watched"
    await change(w, branch, true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const remote = join(dirname(w.work), "remote.git")
    const ref = changesRef("main", branch)
    const chain = await openEvents({ ...store, ref, writer: "yrd" })
    const before = await chain.head()
    if (before === null) throw new Error("submitted fixture change has no event tip")
    const commit = (await w.git(["rev-parse", branch])).trim()
    await chain.append([changeInput("merged", { queueTip: queue.tip, at: new Date(), commit })], { expect: before })
    const queueBefore = queue.tip
    const queueAfter = await writeQueueEvent(store, "main", {
      type: "paused",
      by: "yrd",
      reason: "concurrent queue event",
      at: new Date(),
    })
    await w.git(["--git-dir", remote, "update-ref", queueRef("main"), queueBefore, queueAfter])
    const moving = movingOnFetchGit(w, {
      remote,
      ref: queueRef("main"),
      from: queueBefore,
      to: queueAfter,
      names: pauseRef("main"),
      moves: 2,
    })
    const run = capture(w.work)
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 10_000)
    const watched = coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: [branch], watch: true, requireMatch: true, stop: stop.signal, intervalSeconds: 1 },
      {
        json: true,
        workdir: w.workdir,
        selection: {
          executable: moving.executable,
          contract: "native",
          scope: "default",
          origin: "fetch-race fixture",
        },
      },
    ).finally(() => clearTimeout(deadline))
    await expect(watched).resolves.toBe(0)
    expect(moving.moved()).toBe(2)
    expect(run.stderr()).toBe(
      `yrd: ${queueRef("main")} moved from ${queueAfter} to ${queueBefore} during listing; retry the read\n`,
    )
    const rounds = run
      .stdout()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { published: { changes: readonly { branch: string; state: string }[] } })
    expect(rounds.at(-1)).toMatchObject({ published: { changes: [{ branch, state: "merged" }] } })
  })

  it("keeps ticking when the queue ref moves on every round and ends only through stop", async () => {
    const w = await world()
    const branch = "task/watched"
    await change(w, branch, true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const remote = join(dirname(w.work), "remote.git")
    const queueBefore = queue.tip
    const queueAfter = await writeQueueEvent(store, "main", {
      type: "paused",
      by: "yrd",
      reason: "concurrent queue event",
      at: new Date(),
    })
    await w.git(["--git-dir", remote, "update-ref", queueRef("main"), queueBefore, queueAfter])
    const moving = movingOnFetchGit(w, {
      remote,
      ref: queueRef("main"),
      from: queueBefore,
      to: queueAfter,
      names: pauseRef("main"),
      moves: Number.POSITIVE_INFINITY,
    })
    const stop = new AbortController()
    let stderr = ""
    let stdout = ""
    let lines = 0
    const io: YrdCliIO = {
      localBranchProtections: null,
      color: false,
      cwd: w.work,
      stderr(text) {
        stderr += text
        lines += 1
        if (lines >= 2) stop.abort()
      },
      stdout(text) {
        stdout += text
      },
    }
    const deadline = setTimeout(() => stop.abort(), 10_000)
    const watched = coreQueueCommand(
      w.work,
      io,
      { command: "list", terms: [branch], watch: true, requireMatch: true, stop: stop.signal, intervalSeconds: 1 },
      {
        json: true,
        workdir: w.workdir,
        selection: {
          executable: moving.executable,
          contract: "native",
          scope: "default",
          origin: "fetch-race fixture",
        },
      },
    ).finally(() => clearTimeout(deadline))
    await expect(watched).resolves.toBe(0)
    expect(stdout).toBe("")
    expect(stderr.trim().split("\n")).toEqual([
      `yrd: ${queueRef("main")} moved from ${queueAfter} to ${queueBefore} during listing; retry the read`,
      `yrd: ${queueRef("main")} moved from ${queueAfter} to ${queueBefore} during listing; retry the read`,
    ])
  })

  it("refuses a one-shot listing with exit 2 when the queue ref moves during the read", async () => {
    const w = await world()
    const branch = "task/watched"
    await change(w, branch, true)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const remote = join(dirname(w.work), "remote.git")
    const queueBefore = queue.tip
    const queueAfter = await writeQueueEvent(store, "main", {
      type: "paused",
      by: "yrd",
      reason: "concurrent queue event",
      at: new Date(),
    })
    await w.git(["--git-dir", remote, "update-ref", queueRef("main"), queueBefore, queueAfter])
    const moving = movingOnFetchGit(w, {
      remote,
      ref: queueRef("main"),
      from: queueBefore,
      to: queueAfter,
      names: pauseRef("main"),
      moves: 2,
    })
    await w.git(["config", "yrd.git", JSON.stringify({ executable: moving.executable, contract: "native" })])
    const run = capture(w.work)
    await expect(runYrdProcess([process.execPath, "yrd", "list", "--fresh", branch], run.io)).resolves.toBe(2)
    expect(moving.moved()).toBe(2)
    expect(run.stderr()).toBe(
      `yrd: ${queueRef("main")} moved from ${queueAfter} to ${queueBefore} during listing; retry the read\n`,
    )
  })

  // The producer owns its protocol; ordinary Git calls still use the real
  // selected executable. These defects cross run creation and the watch lifecycle.
  it("a malformed observation cannot poison the next watch with a headerless run journal", async () => {
    const w = await world()
    const executable = join(w.workdir, "malformed-observer.sh")
    const selected = resolve(Bun.resolveSync("git-super", import.meta.dirname), "../../bin/git-super")
    writeFileSync(
      executable,
      `#!/bin/sh
if [ "$1" = super ] && [ "$2" = observe ]; then printf 'malformed'; exit 0; fi
exec '${selected.replaceAll("'", "'\\''")}' "$@"
`,
    )
    chmodSync(executable, 0o755)
    const ran = capture(w.work)
    expect(
      await coreQueueCommand(
        w.work,
        ran.io,
        { command: "run" },
        {
          json: true,
          workdir: w.workdir,
          selection: { executable, contract: "root-v1", scope: "local", origin: "fixture" },
        },
      ),
    ).toBe(2)
    expect(ran.stdout()).toContain("observation")
    const watched = capture(w.work)
    expect(
      await coreQueueCommand(
        w.work,
        watched.io,
        { command: "list" },
        {
          workdir: w.workdir,
        },
      ),
    ).toBe(0)
    expect(watched.stdout()).toContain("main")
  })

  it.each([false, true])(
    "an invalid observation on a later interactive refresh ends the watch with exit 2 (selected=%s)",
    async (selectedChange) => {
      const w = await world()
      if (selectedChange) await change(w, "task/selected", true)
      const executable = join(w.workdir, "changing-observer.sh")
      const selected = resolve(Bun.resolveSync("git-super", import.meta.dirname), "../../bin/git-super")
      const state = join(w.workdir, "observed")
      const first = JSON.stringify({ version: 1, outcome: "observed", message: "fixture first read", notices: [] })
      const next = JSON.stringify({
        version: 1,
        outcome: "invalid",
        message: "fixture observation is invalid",
        notices: [],
      })
      writeFileSync(
        executable,
        `#!/bin/sh
if [ "$1" = super ] && [ "$2" = observe ]; then
  if [ -f '${state}' ]; then printf '%s' '${next}'; exit 2; fi
  touch '${state}'; printf '%s' '${first}'; exit 0
fi
exec '${selected.replaceAll("'", "'\\''")}' "$@"
`,
      )
      chmodSync(executable, 0o755)
      rendered.unmount.mockClear()
      rendered.onWait = async () => {
        expect(rendered.snapshot?.observation).toMatchObject({ outcome: "observed" })
        if (rendered.load === undefined) throw new Error("the watch did not supply its refresh loader")
        await rendered.load()
        expect(rendered.unmount).toHaveBeenCalledTimes(1)
        // A pane refresh can report its row ending after the loader settled;
        // it must not overwrite the invalid observation's command outcome.
        rendered.onEnding?.(0)
      }
      const watched = capture(w.work)
      try {
        expect(
          await coreQueueCommand(
            w.work,
            watched.io,
            { command: "list", watch: true, ...(selectedChange ? { terms: ["task/selected"] } : {}) },
            {
              interactive: true,
              workdir: w.workdir,
              selection: { executable, contract: "root-v1", scope: "local", origin: "fixture" },
            },
          ),
        ).toBe(2)
        expect(watched.stderr()).toContain("fixture observation is invalid")
      } finally {
        rendered.onWait = undefined
      }
    },
  )

  it("the queue's checking event names the run that checks it, the link a branch-scoped show reads (28615)", async () => {
    // Yrd CI #521: show reads only event-linked journals (59c8e735d1), and the checking event named no run, so a
    // check still running read NOT RUN; until the change ended, nothing on its history named the run.
    const w = await world()
    const branch = "task/linked"
    await change(w, branch, false)
    await drain(w)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const chain = await openEvents({ ...store, ref: changesRef("main", branch), writer: "yrd" })
    const tip = await chain.head()
    if (tip === null) throw new Error("the drained change has no event tip")
    const events = await readChangeEvents(store, "main", branch, tip)
    const runOf = (type: string) =>
      events.find((event) => event.type === type)?.props.find(([name]) => name === "Run")?.[1]
    expect(events.map(({ type }) => type)).toEqual(expect.arrayContaining(["verifying", "checking", "failed"]))
    expect(runOf("checking"), JSON.stringify(events.map(({ type, props }) => [type, props]))).toBeDefined()
    expect(runOf("checking")).toBe(runOf("failed"))
    expect(readdirSync(join(w.workdir, "logs"))).toContain(`${runOf("checking") ?? "?"}.jsonl`)
  })

  it("says whether a running check's log is not written, empty, or readable in plain show", async () => {
    // 24212: preserving the journal's path alone advertised future output as
    // readable now. Exercise the CLI while the check has no ending record.
    const w = await world()
    const branch = "task/running"
    await change(w, branch, true)
    const head = (await w.git(["rev-parse", branch])).trim()
    const base = (await w.git(["rev-parse", "main"])).trim()
    const log = join(w.workdir, "verify.log")
    const journal = openLog(join(w.workdir, "logs"))
    journal.write({ base, checks: ["verify"], kind: "run", queue: "test", target: "main" })
    journal.write({
      branch,
      head,
      kind: "check",
      log,
      name: "verify",
      phase: "submit",
      start: new Date().toISOString(),
    })
    // As the queue does: its checking event names the run, the one link a branch-scoped show reads (28615).
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const ref = changesRef("main", branch)
    const chain = await openEvents({ ...store, ref, writer: "yrd" })
    const before = await chain.head()
    if (before === null) throw new Error("submitted fixture change has no event tip")
    await chain.append(
      [
        changeInput("verifying", { queueTip: queue.tip, at: new Date(), commit: head }),
        changeInput("checking", { queueTip: queue.tip, at: new Date(), run: journal.id }),
      ],
      { expect: before },
    )

    for (const [body, expected] of [
      [undefined, `running, but no log at ${log} on this machine; the queue writes its logs where it runs`],
      // A check's log is created before its child starts, so an empty file is
      // what a running check ordinarily looks like in its first seconds — and
      // it has to still read as running, not as a check that said nothing.
      ["", `running; its log at ${log} is empty so far`],
      ["first output\n", `      log ${log}`],
    ] as const) {
      if (body !== undefined) writeFileSync(log, body)
      const shown = capture(w.work)
      expect(await coreQueueCommand(w.work, shown.io, { command: "show", branch }, { workdir: w.workdir })).toBe(0)
      expect(shown.stdout()).toContain("verify running")
      expect(shown.stdout()).toContain(expected)
      if (body === undefined || body === "") expect(shown.stdout()).not.toContain(`      log ${log}\n`)
      // "nothing written yet" is gone from the source with this change, so
      // asserting its absence could no longer fail. The guard it stood for is
      // the live one: a log the pane can read must not also be reported missing.
      else expect(shown.stdout()).not.toContain("no log at")
      // 34923: a missing log names the gzip copy it also looked for.
      if (body === undefined) expect(shown.stdout()).toContain(`${log}.gz`)
    }
  })

  /**
   * @failure A merged change's warnings vanish or print raw JSON in human views,
   *          or readable fallback text replaces the original diagnostics in JSON.
   * @level l3 (CLI/controller wiring, temporary Git remote and clone, captured I/O;
   *           the interactive renderer is mocked, with no live queue)
   * @consumer operators reading list/latest/show/watch and scripts consuming list JSON
   */
  it("exits 0 for a change the queue merged", async () => {
    const w = await world()
    await change(w, "task/good", true)
    await drain(w)
    // 24202's bookkeeping-warning rows went with the legacy change-ref writes they described (25041; @dev/2
    // ruling 5a6e80ea (3)): event mode writes no change ref, so no such warning exists to show.
    const run = capture(w.work)

    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: ["task/good"], watch: true },
      { workdir: w.workdir },
    )

    expect(exit, run.stdout()).toBe(0)
    expect(run.stdout()).toContain("task/good")
    expect(run.stdout()).toContain("merged")
    for (const request of [
      { command: "list" as const, terms: ["task/good"] },
      { command: "list" as const, latest: true, terms: ["task/good"] },
      { command: "show" as const, branch: "task/good" },
    ]) {
      const human = capture(w.work)
      expect(await coreQueueCommand(w.work, human.io, request, { workdir: w.workdir })).toBe(0)
      expect(human.stdout()).toContain("merged")
    }
  })

  it("exits 1 for a change the queue failed, so a seat can script on it", async () => {
    const w = await world()
    await change(w, "task/bad", false)
    await drain(w)
    const run = capture(w.work)

    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: ["task/bad"], watch: true },
      { workdir: w.workdir },
    )

    expect(exit, run.stdout()).toBe(1)
    expect(run.stdout()).toContain("failed")
  })

  it("exits 2 for a change the queue could not judge", async () => {
    // A check the shell cannot find is the queue's own ground, not the
    // submitter's, so its ending is stuck (check.ts: exit 127 is `missing`).
    const w = await world("this-command-does-not-exist-anywhere")
    await change(w, "task/unjudgeable", true)
    await drain(w)
    const run = capture(w.work)

    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: ["task/unjudgeable"], watch: true },
      { workdir: w.workdir },
    )

    expect(exit, run.stdout()).toBe(2)
    expect(run.stdout()).toContain("stuck")
  })

  it("refuses a selector that matches nothing rather than waiting forever for a change that is not there", async () => {
    const w = await world()
    await change(w, "task/good", true)
    const run = capture(w.work)

    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: ["no-such-branch"], watch: true },
      { workdir: w.workdir },
    )

    expect(exit).toBe(2)
    // What was asked for, where it was looked for, and what the read leaves
    // out — on stderr, not inferred by the reader from an empty table.
    expect(run.stderr()).toContain("no-such-branch")
    expect(run.stderr()).toContain("older than 24 h are not read; --all reads them")
  })

  it("keeps refreshing with no selector, because there is no ending to run to, and stops on the signal", async () => {
    const w = await world()
    await change(w, "task/good", true)
    const run = capture(w.work)
    const stop = new AbortController()
    stop.abort()

    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", intervalSeconds: 1, stop: stop.signal, watch: true },
      { workdir: w.workdir },
    )

    expect(exit, run.stdout()).toBe(0)
    expect(run.stdout()).toContain("task/good")
  })
})

describe("what a watch says it looked at", () => {
  it("names the journal directory it read and that there was none, rather than showing a blank where a fact belongs", async () => {
    const w = await world()
    await change(w, "task/good", true)
    const run = capture(w.work)

    // No queue ran on this machine, so `<workdir>/logs` does not exist and
    // every journal-derived field is absent. G5: say where you looked.
    await coreQueueCommand(w.work, run.io, { command: "list" }, { workdir: w.workdir })

    expect(run.stdout()).toContain(join(w.workdir, "logs"))
    expect(run.stdout()).toContain("no run journal was read")
  })

  it("says how many changes a filter matched and out of how many", async () => {
    const w = await world()
    await change(w, "task/good", true)
    await change(w, "task/other", false)
    const run = capture(w.work)

    await coreQueueCommand(w.work, run.io, { command: "list", terms: ["task/good"] }, { workdir: w.workdir })

    expect(run.stdout()).toContain("1 of 2 change(s) match task/good")
  })

  it("carries the journal reading in the JSON too, so a consumer can tell no journal from nothing running", async () => {
    const w = await world()
    await change(w, "task/good", true)
    const run = capture(w.work)

    await coreQueueCommand(w.work, run.io, { command: "list", all: true }, { json: true, workdir: w.workdir })

    const listed = JSON.parse(run.stdout().trim()) as Readonly<{
      schemaVersion: number
      execution: ExecutionDocument<unknown>
    }>
    // A directory this machine cannot see is local:false naming what it looked
    // for and where — never a readable empty execution.
    expect(listed.schemaVersion).toBe(2)
    expect(listed.execution).toEqual({ local: false, why: `run journal not found at ${join(w.workdir, "logs")}` })
  })

  // 24408: one short row from `waiting()` — an incident code with none of its
  // five sibling authority fields — took `yrd list`, `queue list`, `queue
  // show` and the watch down for that journal's whole seven-day window, while
  // the queue itself was healthy and merging. The reader and table tests prove
  // the degrade in process; only this one proves that the command a seat
  // actually runs exits 0, still prints its table, names the skipped row where
  // a human reads it, and hands the same defect to a `--json` consumer.
  it("renders the table and names the journal row it could not read, instead of refusing", async () => {
    const w = await world()
    await change(w, "task/good", true)
    await change(w, "task/other", true)
    const head = (await w.git(["rev-parse", "task/good"])).trim()
    const journal = openLog(join(w.workdir, "logs"))
    journal.write({ base: "aaa", checks: ["verify"], kind: "run", queue: "test", target: "main" })
    journal.write({ branch: "task/good", code: "gitlink-off-main", decision: "stuck", head, kind: "change" })

    const human = capture(w.work)
    expect(await coreQueueCommand(w.work, human.io, { command: "list", all: true }, { workdir: w.workdir })).toBe(0)
    // Both changes are on the page: the defective one is a ROW, not an omission.
    expect(human.stdout()).toContain("task/good")
    expect(human.stdout()).toContain("task/other")
    expect(human.stderr()).toContain("incomplete incident")
    expect(human.stderr()).toContain("missing subject")
    expect(human.stderr()).toContain("the row was skipped — fix the writer (26230)")

    const json = capture(w.work)
    await coreQueueCommand(w.work, json.io, { command: "list", all: true }, { json: true, workdir: w.workdir })
    const listed = JSON.parse(json.stdout().trim()) as Readonly<{
      published: Readonly<{
        changes: readonly Readonly<{
          branch: string
          state: string
          next?: Readonly<{ because: string }>
        }>[]
      }>
      execution: ExecutionDocument<{
        malformed?: readonly Readonly<{ run: string; key: string; message: string }>[]
        coverage?: Readonly<{ malformed?: readonly Readonly<Record<string, unknown>>[] }>
        runs: readonly Readonly<{ id: string; branch: string; malformed?: readonly string[] }>[]
      }>
    }>
    const execution = localExecution(listed.execution)
    // The raw keyed entry stays in malformed; the selected/outside-filter
    // verdict is the reader's own note, so it rides in coverage.
    expect(execution.malformed).toEqual([
      {
        branch: "task/good",
        head,
        key: `task/good@${head}`,
        message: expect.stringContaining("missing subject"),
        reason: "malformed journal row; change identity is known but Run-to-segment linkage is unrecorded",
        run: journal.id,
        state: "queued",
      },
    ])
    expect(execution.coverage?.malformed).toEqual([
      expect.objectContaining({ key: `task/good@${head}`, selected: true }),
    ])
    // Counted, not omitted: a listing that hid the defective change would still
    // satisfy every assertion about the defect itself (@cto rider 2).
    expect(listed.published.changes.map((change) => change.branch)).toEqual(["task/good", "task/other"])
    const row = listed.published.changes.find((change) => change.branch === "task/good")
    // Its own state, from its own records — the journal defect changes nothing.
    expect(row?.state).toBe("queued")
    // The row's skipped records are this run's journal defect, carried on the run.
    const defect = execution.runs.find((run) => run.id === journal.id)
    expect(defect?.malformed?.[0]).toContain("incomplete incident")
    expect(defect?.malformed?.[0]).toContain("missing subject")
    // The journal-derived cure is not a published fact: the run carries the
    // defect, coverage names why it is unlinkable, and the human page above
    // still says "the row was skipped — fix the writer (26230)".
    expect(row?.next?.because).toBeUndefined()
    expect(execution.coverage?.malformed?.[0]?.["reason"]).toContain("Run-to-segment linkage is unrecorded")
    expect(
      execution.runs.filter((run) => run.branch === "task/other").every((run) => run.malformed === undefined),
    ).toBe(true)
    // Narration is stderr's; the product a consumer parses stays on stdout.
    expect(json.stderr()).toBe("")

    // Selecting the healthy change keeps its rows filtered while retaining
    // the counted warning and named facts for the outside-filter defect.
    const selectedJson = capture(w.work)
    await coreQueueCommand(
      w.work,
      selectedJson.io,
      { command: "list", all: true, terms: ["task/other"] },
      { json: true, workdir: w.workdir },
    )
    const selected = JSON.parse(selectedJson.stdout()) as {
      published: { changes: readonly { branch: string }[] }
      execution: ExecutionDocument<{
        absent?: string
        coverage?: Readonly<{ malformed?: readonly { key: string }[] }>
      }>
    }
    const selectedExecution = localExecution(selected.execution)
    expect(selected.published.changes.map((change) => change.branch)).toEqual(["task/other"])
    expect
      .soft(selectedExecution.coverage?.malformed ?? [])
      .toEqual([expect.objectContaining({ key: `task/good@${head}`, selected: false })])
    expect.soft(selectedExecution.absent).toMatch(/global.*\b1\b.*malformed/i)
    expect
      .soft(selectedExecution.absent)
      .toContain(`yrd 'list' '--all' '--json' '--queue' '${join(dirname(w.work), "remote.git")}#main'`)
    expect.soft(JSON.stringify(selectedExecution)).toContain(`task/good@${head}`)

    const selectedHuman = capture(w.work)
    await coreQueueCommand(
      w.work,
      selectedHuman.io,
      { command: "list", all: true, terms: ["task/other"] },
      { workdir: w.workdir },
    )
    expect(selectedHuman.stdout()).toContain("task/other")
    expect(selectedHuman.stdout()).not.toContain("task/good")
    expect.soft(selectedHuman.stderr()).toContain(`task/good@${head}`)
    expect.soft(selectedHuman.stderr()).toMatch(/global.*\b1\b.*malformed/i)
    expect
      .soft(selectedHuman.stderr())
      .toContain(`yrd 'list' '--all' '--json' '--queue' '${join(dirname(w.work), "remote.git")}#main'`)
  })

  it("puts submit- and merge-round checks into a merged change's interactive detail", async () => {
    const w = await world()
    writeFileSync(
      join(w.work, ".yrd.yml"),
      [
        "checks:",
        "  - repeated:",
        "      run: test -f pass.txt",
        "      on: [submit, merge]",
        "  - submit-only:",
        "      run: test -f pass.txt",
        "      on: submit",
        "  - merge-only:",
        "      run: test -f pass.txt",
        "      on: merge",
        "",
      ].join("\n"),
    )
    await w.git(["commit", "--quiet", "-am", "declare checks in both phases"])
    await w.git(["push", "--quiet", "origin", "main"])
    await change(w, "task/good", true)
    await drain(w)
    rendered.snapshot = undefined

    const run = capture(w.work)
    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: ["task/good"], watch: true },
      { interactive: true, workdir: w.workdir },
    )

    expect(exit).toBe(0)
    const snapshot = renderedSnapshot()
    if (snapshot === undefined) throw new Error("interactive watch rendered no snapshot")
    const [detail] = await renderedDetails(snapshot)
    if (detail === undefined) throw new Error("interactive watch rendered no change detail")
    // Each measured occurrence survives, including the same name in two
    // phases; CTO b55a973f forbids collapsing the candidate/comparator pair.
    expect(detail.checks.map((check) => [check.name, check.phase, check.state])).toEqual([
      ["repeated", "submit", "passed"],
      ["submit-only", "submit", "passed"],
      ["repeated", "merge", "passed"],
      ["merge-only", "merge", "passed"],
    ])
    expect(detail.checks.find((check) => check.name === "repeated" && check.phase === "submit")?.log).toContain(
      "/submit/",
    )
    expect(detail.checks.find((check) => check.name === "repeated" && check.phase === "merge")?.log).toContain(
      "/merge/",
    )
  })

  it("keeps each historical run's result and output in JSON, text, and interactive detail", async () => {
    // One real change, judged twice on one head: the check goes stuck (exit
    // 127, so yrd-check-unresolved) and stops the line, then an operator's
    // explicit run judges it again and it sticks again, with a log of its own
    // (the andon, operator 2026-09-16: no guard retires a second unresolved
    // check any more). Each run's row must keep its own result and artifact;
    // historical-run-rows-use-latest-result was the reader relabelling the old
    // row with the newest run's.
    const w = await world()
    const control = join(w.workdir, "check.sh")
    // The first run's check writes colors before it goes missing: the raw log
    // below must keep them, while the pane's `output` must not (a chalk
    // background inside a Text is a strict-render refusal).
    writeFileSync(control, "printf 'FIRST_RUN_MISSING \\033[30m\\033[45m slow \\033[49m\\033[39m\\n'\nexit 127\n")
    writeFileSync(join(w.work, ".yrd.yml"), `checks:\n  - verify:\n      run: ${JSON.stringify(`sh ${control}`)}\n`)
    await w.git(["commit", "--quiet", "-am", "declare an external check the queue cannot run"])
    await w.git(["push", "--quiet", "origin", "main"])
    await change(w, "task/history", false)

    const runOptions = {
      json: true,
      workdir: w.workdir,
      env: { ...process.env, PATH: [gitSuperBin, process.env.PATH ?? ""].join(delimiter) },
    }
    const first = capture(w.work)
    expect(await coreQueueCommand(w.work, first.io, { command: "run" }, runOptions)).toBe(2)
    const firstId = (JSON.parse(first.stdout()) as { run: string }).run
    const before = capture(w.work)
    await coreQueueCommand(w.work, before.io, { command: "list" }, { json: true, workdir: w.workdir })
    const beforeDocument = JSON.parse(before.stdout()) as {
      published: { changes: Record<string, unknown>[] }
      execution: ExecutionDocument<{ runs: readonly HistoricalRun[] }>
    }
    const original = beforeDocument.published.changes.find((row) => row["branch"] === "task/history")!
    expect(original.state).toBe("stuck")
    const originalRun = localExecution(beforeDocument.execution).runs.find((run) => run.id === firstId)
    expect(originalRun).toBeDefined()
    const originalLog = originalRun?.checks.at(-1)?.log
    expect(readFileSync(String(originalLog), "utf8")).toBe(
      "FIRST_RUN_MISSING \u001b[30m\u001b[45m slow \u001b[49m\u001b[39m\n",
    )

    // Still missing, and saying so differently: the second judgement writes a
    // log of its own, so a reader that borrowed the first run's artifact for the
    // newest row, or the newest for the old one, is caught either way.
    writeFileSync(control, "printf 'SECOND_RUN_MISSING\\n'\nexit 127\n")
    await coreQueueCommand(w.work, capture(w.work).io, { by: "@chief", command: "resume" }, { workdir: w.workdir })
    const second = capture(w.work)
    expect(await coreQueueCommand(w.work, second.io, { command: "run" }, runOptions)).toBe(2)
    const secondId = (JSON.parse(second.stdout()) as { run: string }).run
    const listed = capture(w.work)
    await coreQueueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })
    const listedDocument = JSON.parse(listed.stdout()) as {
      published: { changes: Record<string, unknown>[] }
      execution: ExecutionDocument<{ runs: readonly HistoricalRun[] }>
    }
    const rows = listedDocument.published.changes.filter((row) => row["branch"] === "task/history")
    // A published listing names the change once; its runs are the execution read.
    expect(rows).toHaveLength(1)
    expect(rows[0], listed.stdout()).toMatchObject({ state: "stuck", run: secondId })
    expect(rows.some((row) => "runResult" in row || "runOf" in row)).toBe(false)
    const runs = localExecution(listedDocument.execution).runs.filter((run) => run.branch === "task/history")
    expect(runs).toHaveLength(2)
    const old = runs.find((run) => run.id === firstId)!
    const latest = runs.find((run) => run.id === secondId)!
    expect(old.decision, listed.stdout()).toBe("stuck")
    expect(latest.decision, listed.stdout()).toBe("stuck")
    const oldLog = old.checks.at(-1)?.log
    const latestLog = latest.checks.at(-1)?.log
    expect(oldLog).toBe(originalLog)
    expect(old.at).toBe(originalRun?.at)
    expect(readFileSync(String(oldLog), "utf8")).toBe(
      "FIRST_RUN_MISSING \u001b[30m\u001b[45m slow \u001b[49m\u001b[39m\n",
    )
    // The newest run judged the change itself, so its artifact is its own and
    // never the run's before it.
    expect(latestLog).not.toBe(oldLog)
    expect(readFileSync(String(latestLog), "utf8")).toBe("SECOND_RUN_MISSING\n")

    const plain = capture(w.work)
    await coreQueueCommand(w.work, plain.io, { command: "list" }, { workdir: w.workdir })
    // ONE row per change on the page, however many runs judged it (S1): the
    // page says where a change stands and the runs are in `--json` above and
    // in the change's own detail below. The runner's row carries a clock like
    // any row now, and while the line is stopped it names the change it
    // stopped at, so it is told apart by its own word and not by its shape.
    const pageLines = plain.stdout().split("\n")
    // The reason line is the composed diagnosis, cut to the column, so the change's row is found by
    // its branch and state.
    const stuckIndex = pageLines.findIndex((line) => line.includes("task/history") && line.includes("◌ stuck"))
    expect(stuckIndex, plain.stdout()).toBeGreaterThanOrEqual(0)
    const changeLine = pageLines[stuckIndex]?.includes("task/history")
      ? pageLines[stuckIndex]
      : pageLines[stuckIndex - 1]
    expect(changeLine, plain.stdout()).toContain("task/history")
    expect(
      pageLines.some((line) => line.includes("RUNNER")) && pageLines.some((line) => line.includes("stopped")),
      plain.stdout(),
    ).toBe(true)
    // QUEUE / RUN names the latest attempt as `1 · main#…` (ia.md); historical
    // run ids stay in `--json` and in the change's own detail, not as extra rows.
    expect(changeLine, plain.stdout()).toContain(runIdentifier(secondId).slice(0, 16))

    rendered.snapshot = undefined
    const interactive = capture(w.work)
    expect(
      await coreQueueCommand(
        w.work,
        interactive.io,
        { command: "list", watch: true, terms: ["task/history"] },
        { interactive: true, workdir: w.workdir },
      ),
      interactive.stderr(),
    ).toBe(0)
    const snapshot = renderedSnapshot()
    if (snapshot === undefined) throw new Error("interactive list rendered no snapshot")
    // ONE row, and it opens on the WHOLE account: `judgementOf` keeps every
    // record when the row names no run (queue-core-commands.ts), so collapsing
    // the rows cost the SELECTOR between two runs and not the evidence. That
    // is the property worth a test, because it is the one that would rot in
    // silence.
    expect(snapshot.rows.map((entry) => entry.row.run)).toEqual([secondId])
    const details = await renderedDetails(snapshot)
    expect(details).toHaveLength(1)
    // The row stands for its whole change, so its detail is scoped by NO run
    // and every run's `Check:` trailers are in hand (measured: four packed,
    // two per run). `checksOf` still gives a check declared in ONE phase a
    // single slot — its own final say, deliberately (queue-core check.ts) — so
    // what the pane shows is the newest judgement's output. The older run's
    // output is NOT lost: it is in the `--json` rows above, each with its own
    // log, and in that log on disk.
    expect(details[0]?.checks.map((check) => check.log)).toEqual([latestLog])
    expect(details[0]?.checks[0]).toMatchObject({ state: "stuck", log: latestLog, output: "SECOND_RUN_MISSING\n" })
    expect(readFileSync(String(oldLog), "utf8")).toContain("FIRST_RUN_MISSING")
  })
})

/**
 * @failure  A branch pushed and never submitted was nowhere in `yrd list` or the watch (@i/10-yrd/24196,
 *           A2-set-v3 Q1 and F3). The page and the watch's loader now read the drafts through the one
 *           derivation: the drafts of the last seven days this clone can date are rows, and a head it has
 *           never read is counted apart. `w` asks the loader for every draft, the unread ones as marked rows.
 *           The first sight of an unread head fetches it ONCE, in the watch's loader and never in a redraw,
 *           so the next round can say who pushed it; `yrd list` fetches nothing; `--json` carries no draft.
 * @level    l2 (a real remote, a second clone pushing heads this clone never fetched, the pane's own loader)
 * @consumer the operator reading the draft rows, and every `yrd list --json` reader
 */
describe("the drafts a watch reads (24196)", () => {
  it("counts a head it has not read, fetches it once before the next round and dates it then, lists every draft marked when asked, and leaves --json without a draft", async () => {
    const w = await world()
    await change(w, "task/one", true)
    // A draft this clone holds: pushed, never submitted.
    await w.git(["checkout", "--quiet", "-b", "task/here", "main"])
    writeFileSync(join(w.work, "here.txt"), "here\n")
    await w.git(["add", "."])
    await w.git(["commit", "--quiet", "-m", "task/here waits for a submit"])
    await w.git(["checkout", "--quiet", "main"])
    await w.git(["push", "--quiet", "origin", "task/here"])
    // Drafts pushed from a second clone, whose heads this clone never fetched.
    const root = dirname(w.work)
    const other = join(root, "other")
    await gitIn(root)(["clone", "--quiet", join(root, "remote.git"), other])
    // The caller DELIBERATELY authors as grace; yrd replaces every identity it merely inherited, so a
    // person's clone passes `author` rather than putting GIT_AUTHOR_* in an env the runner would overwrite.
    const elsewhere = gitIn(other, undefined, undefined, { author: { name: "grace", email: "grace@yrd.test" } })
    // A person's clone here. The queue authors its OWN commits as yrd and never inherits an ambient identity
    // (D14), so a step that stands in for a person names that person to the caller's Git.
    await elsewhere(["config", "user.email", "grace@yrd.test"])
    await elsewhere(["config", "user.name", "grace"])
    const pushElsewhere = async (branch: string): Promise<string> => {
      await elsewhere(["checkout", "--quiet", "-b", branch, "origin/main"])
      writeFileSync(join(other, `${branch.replaceAll("/", "-")}.txt`), `${branch}\n`)
      await elsewhere(["add", "."])
      await elsewhere(["commit", "--quiet", "-m", `${branch} from elsewhere`])
      await elsewhere(["push", "--quiet", "origin", branch])
      return (await elsewhere(["rev-parse", "HEAD"])).trim()
    }
    const firstSeen = await pushElsewhere("task/first-seen")
    const readHere = async (sha: string): Promise<boolean> =>
      w.git(["cat-file", "-e", `${sha}^{commit}`]).then(
        () => true,
        () => false,
      )

    const page = capture(w.work)
    expect(
      await coreQueueCommand(w.work, page.io, { command: "list", all: true }, { workdir: w.workdir }),
      page.stderr(),
    ).toBe(0)
    const json = capture(w.work)
    expect(
      await coreQueueCommand(w.work, json.io, { command: "list" }, { json: true, workdir: w.workdir }),
      json.stderr(),
    ).toBe(0)
    const listed = {
      draftRow: page
        .stdout()
        .split("\n")
        .some((line) => line.includes("◇ draft") && line.includes("task/here")),
      fetched: await readHere(firstSeen),
      json: (
        JSON.parse(json.stdout()) as { published: { changes: readonly { branch: string }[] } }
      ).published.changes.map((entry) => entry.branch),
      queueLine: page.stdout().includes("1 draft (7d), 1 not yet read"),
    }

    const drafts = (snapshot: WatchSnapshot | undefined) => ({
      counted: snapshot?.drafts,
      rows: (snapshot?.rows ?? [])
        .filter((item) => item.row.state === "draft")
        .map((item) => ({ author: item.row.author, branch: item.row.branch }))
        .sort((left, right) => left.branch.localeCompare(right.branch)),
    })
    const watched: Record<string, unknown> = {}
    rendered.onWait = async () => {
      const load = rendered.load
      if (load === undefined) throw new Error("the watch did not supply its refresh loader")
      watched["first"] = drafts(rendered.snapshot)
      // Pushed after the first round, so its first sight is the next round.
      await pushElsewhere("task/later")
      watched["all"] = drafts(await load({ draftWindow: "all" }))
      watched["week"] = drafts(await load({ draftWindow: "7d" }))
    }
    const pane = capture(w.work)
    try {
      expect(
        await coreQueueCommand(
          w.work,
          pane.io,
          { command: "list", watch: true, all: true },
          { interactive: true, workdir: w.workdir },
        ),
        pane.stderr(),
      ).toBe(0)
    } finally {
      rendered.onWait = undefined
    }

    const here = { author: "yrd", branch: "task/here" }
    expect({ listed, watched }).toEqual({
      listed: { draftRow: true, fetched: false, json: ["task/one"], queueLine: true },
      watched: {
        // Seven days: the draft this clone can date is a row; the head it never read is counted apart.
        first: { counted: { older: 0, unread: 1, window: "7d" }, rows: [here] },
        // Every draft: the head first seen a round ago was fetched before this round and is dated now;
        // the one pushed since is a marked row, not yet read.
        all: {
          counted: { older: 0, unread: 1, window: "all" },
          rows: [{ author: "grace", branch: "task/first-seen" }, here, { author: undefined, branch: "task/later" }],
        },
        // Back to seven days: every head has been seen once and read, so nothing is left unread.
        week: {
          counted: { older: 0, unread: 0, window: "7d" },
          rows: [{ author: "grace", branch: "task/first-seen" }, here, { author: "grace", branch: "task/later" }],
        },
      },
    })
  })
})

/**
 * @failure  24196 times an ended row by its ending record, never the notice sent after it, and carried that
 *           instant on the row as `endingAt`. `yrd queue show --json` spreads the row into its document, so the
 *           display fact became a new JSON field, where A2-set-v3 holds every `--json` document byte-identical.
 * @level    l2 (a real remote, a real queue round, both JSON documents a row reaches)
 * @consumer every `yrd list --json` and `yrd queue show --json` reader
 */
describe("the ending instant the table times a row by (24196)", () => {
  it("is never a field of a --json document: neither list nor show carries endingAt", async () => {
    const w = await world()
    await change(w, "task/good", true)
    await drain(w)

    const documents: { command: string; endingAt: unknown; state: unknown }[] = []
    for (const request of [
      { command: "list" as const, terms: ["task/good"] },
      { command: "show" as const, branch: "task/good" },
    ]) {
      const json = capture(w.work)
      expect(await coreQueueCommand(w.work, json.io, request, { json: true, workdir: w.workdir }), json.stderr()).toBe(
        0,
      )
      const [row] = (JSON.parse(json.stdout()) as { published: { changes: Record<string, unknown>[] } }).published
        .changes
      documents.push({ command: request.command, endingAt: row?.["endingAt"], state: row?.["state"] })
    }

    expect(documents).toEqual([
      { command: "list", endingAt: undefined, state: "merged" },
      { command: "show", endingAt: undefined, state: "merged" },
    ])
  })
})

/**
 * @failure JSON list/show erase the merged event's own OID while its run journal has not written merge yet.
 * @level l2 (real event store and journal writes through both command lenses)
 * @consumer queue watch polling JSON, list/show readers and the human watch table
 * The table contract cannot catch command lens selection or raw-journal cache behavior.
 */
describe("a merged event before its journal catches up", () => {
  it("keeps list, show and the human table on the same OID across the later journal write", async () => {
    const w = await world()
    const branch = "task/event-before-journal"
    await change(w, branch, true)
    const head = (await w.git(["rev-parse", branch])).trim()
    await w.git(["merge", "--ff-only", branch])
    await w.git(["push", "--quiet", "origin", "main"])
    const journal = openLog(join(w.workdir, "logs"))
    journal.write({ kind: "run", target: "main", queue: "main" })
    journal.write({ kind: "change", branch, head, decision: "merged", reason: "merge checks passed" })
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queue = await readEventQueue(store, "main")
    const chain = await openEvents({ ...store, ref: changesRef("main", branch), writer: "yrd" })
    await chain.append(
      [
        changeInput("merged", {
          queueTip: queue.tip,
          at: new Date(),
          commit: head,
          run: journal.id,
          reason: "merge checks passed",
        }),
      ],
      { expect: await chain.head() },
    )

    for (const phase of ["event only", "journal caught up"]) {
      const documents: { command: string; run: unknown; merge: unknown }[] = []
      for (const request of [
        { command: "list" as const, terms: [branch] },
        { command: "show" as const, branch },
      ]) {
        const out = capture(w.work)
        expect(await coreQueueCommand(w.work, out.io, request, { json: true, workdir: w.workdir }), out.stderr()).toBe(
          0,
        )
        const [row] = (JSON.parse(out.stdout()) as { published: { changes: Record<string, unknown>[] } }).published
          .changes
        documents.push({ command: request.command, run: row?.["run"], merge: row?.["merge"] })
      }
      expect(documents, phase).toEqual([
        { command: "list", run: journal.id, merge: head },
        { command: "show", run: journal.id, merge: head },
      ])
      const human = capture(w.work)
      expect(
        await coreQueueCommand(
          w.work,
          human.io,
          { command: "list", terms: [branch], watch: true },
          {
            interactive: true,
            workdir: w.workdir,
          },
        ),
        human.stderr(),
      ).toBe(0)
      expect(renderedSnapshot()?.rows.find(({ row }) => row.branch === branch)?.row.merge, phase).toBe(head)
      if (phase === "event only") journal.write({ kind: "merge", branch, head, commit: head })
    }
  })
})

/**
 * @failure  A one-row page, which `yrd list <branch>` prints and a plain `yrd watch <branch>` prints every round,
 *           put `Age · Runtime · Wait time` under its row, each on a basis of its own, while the row's own cell
 *           said `waiting` (@i/10-yrd/24196, review finding 3). One word, one basis: the page's timing is the cell's.
 * @level    l2 (a real remote and a clone; the list command's own page)
 * @consumer a seat reading its own change under `yrd watch <branch>`, live or in a log
 */
describe("the timing a one-row page prints under its row (24196)", () => {
  it("is the row's own duration, in the cell's word and on its basis, never Age or Wait time", async () => {
    const w = await world()
    await change(w, "task/good", true)
    const page = capture(w.work)
    expect(
      await coreQueueCommand(w.work, page.io, { command: "list", terms: ["task/good"] }, { workdir: w.workdir }),
      page.stderr(),
    ).toBe(0)

    const lines = page.stdout().split("\n")
    const row = lines.find((line) => line.includes("task/good") && line.includes("○ queued")) ?? ""
    expect(row, page.stdout()).toContain("task/good")
    // AGE is real age; RUN is — with no attempt (item 5, 24196). The one-row timing line
    // under the row's notice (`○ queued #1` since 25041's event rows) is the cell's duration word, never Age or Wait time.
    expect(row.trimEnd(), page.stdout()).toMatch(/\d+:\d+ \/ —\s*$/u)
    const notice = lines.findIndex((line) => /^○ queued #\d/u.test(line))
    expect(lines[notice + 1]?.trim(), page.stdout()).toMatch(/^waiting \d/u)
    expect(page.stdout()).not.toContain("Age")
    expect(page.stdout()).not.toContain("Wait time")
  })
})

/**
 * @failure  Under a selector, the queue line and the RUNNER rail counted the view, while the stop, the unread
 *           drafts and STATS counted the whole queue (@i/10-yrd/24196, review finding 4): `yrd list task/x`,
 *           how a seat looks at its own change, read `1 waiting: 1 submitted` with other changes ahead of it,
 *           and dropped the drafts clause because the selector filtered the draft rows away.
 * @level    l2 (a real remote and a clone; the list command's own page, run journal written in place)
 * @consumer a seat waiting on its own change, reading how long the line ahead of it is
 */
describe("the queue line under a selector (24196)", () => {
  it("counts the whole line and every draft, and so does the RUNNER rail, whatever the selector shows", async () => {
    const w = await world()
    await change(w, "task/one", true)
    await change(w, "task/two", true)
    // A draft this clone holds, so it is dated: pushed, never submitted, and no selector term matches it.
    await w.git(["checkout", "--quiet", "-b", "task/here", "main"])
    writeFileSync(join(w.work, "here.txt"), "here\n")
    await w.git(["add", "."])
    await w.git(["commit", "--quiet", "-m", "task/here waits for a submit"])
    await w.git(["checkout", "--quiet", "main"])
    await w.git(["push", "--quiet", "origin", "task/here"])
    // A run journal that has not moved for twenty minutes still reads idle — no word is derived from an mtime — and the row says how many changes wait.
    const journal = openLog(join(w.workdir, "logs"))
    journal.write({ base: "aaa", checks: ["verify"], kind: "run", queue: "test", target: "main" })
    const quiet = new Date(Date.now() - 20 * 60 * 1000)
    utimesSync(journal.path, quiet, quiet)

    const page = capture(w.work)
    expect(
      await coreQueueCommand(
        w.work,
        page.io,
        { command: "list", all: true, terms: ["task/one"] },
        { workdir: w.workdir },
      ),
      page.stderr(),
    ).toBe(0)

    const lines = page.stdout().split("\n")
    expect(
      {
        queueLine: lines[lines.findIndex((line) => line.includes("YRD")) + 1]?.trim(),
        // The runner's ROW carries the count now, and it counts the QUEUE and
        // not the view: the selector shows one change, the row says two.
        rail: /nothing under a check, and \d+ in line/u.exec(page.stdout())?.[0],
        scope: lines.some((line) => line.includes("1 of 2 change(s) match task/one")),
      },
      page.stdout(),
    ).toEqual({
      queueLine: "2 waiting: 2 queued · 1 draft (7d)",
      rail: "nothing under a check, and 2 in line",
      scope: true,
    })
  })
})

/**
 * @failure  A plain `yrd watch <branch>` fetched the draft heads it had not read with nothing around the fetch, so
 *           a head the remote would not serve ended the watch the way a stuck change does, whatever became of the
 *           change the seat was waiting on. The loader also marked the whole batch read before its one fetch, so
 *           that one head left every head beside it unread (@i/10-yrd/24196, review finding 9).
 * @level    l2 (a real remote, two clones, and the plain watch loop over a Git that refuses one head)
 * @consumer a seat scripting `yrd watch my-branch && deploy`
 */
describe("a draft fetch that fails under a plain watch (24196)", () => {
  it("is said once, still fetches the heads the remote serves, and the watch exits with its own change's ending", async () => {
    const w = await world()
    await change(w, "task/good", true)
    // Two drafts pushed from a second clone, so this clone has read neither.
    const root = dirname(w.work)
    const other = join(root, "other")
    await gitIn(root)(["clone", "--quiet", join(root, "remote.git"), other])
    const elsewhere = gitIn(other, undefined, undefined, { author: { name: "grace", email: "grace@yrd.test" } })
    await elsewhere(["config", "user.email", "grace@yrd.test"])
    await elsewhere(["config", "user.name", "grace"])
    const pushElsewhere = async (branch: string): Promise<string> => {
      await elsewhere(["checkout", "--quiet", "-b", branch, "origin/main"])
      writeFileSync(join(other, `${branch.replaceAll("/", "-")}.txt`), `${branch}\n`)
      await elsewhere(["add", "."])
      await elsewhere(["commit", "--quiet", "-m", `${branch} from elsewhere`])
      await elsewhere(["push", "--quiet", "origin", branch])
      return (await elsewhere(["rev-parse", "HEAD"])).trim()
    }
    const served = await pushElsewhere("task/served")
    const refused = await pushElsewhere("task/refused")
    // The Git the watch runs: any call naming the refused head fails, as a remote that no longer has it answers.
    const realGit = Bun.which("git")
    if (realGit === null) throw new Error("no git on PATH for the fixture's wrapper")
    const executable = join(w.workdir, "refuses-one-head.sh")
    writeFileSync(
      executable,
      `#!/bin/sh
case " $* " in
  *" ${refused} "*) echo "fatal: remote error: upload-pack: not our ref ${refused}" >&2; exit 128 ;;
esac
exec '${realGit}' "$@"
`,
    )
    chmodSync(executable, 0o755)
    const readHere = async (sha: string): Promise<boolean> =>
      w.git(["cat-file", "-e", `${sha}^{commit}`]).then(
        () => true,
        () => false,
      )

    // Once the first round has printed, the watched change's branch is deleted and a queue round ends it: an
    // event change's status comes only from its events (25041), so a later watch round reads the runner's ending.
    const watched = capture(w.work)
    let printed = false
    let ended: Promise<void> | undefined
    const io: YrdCliIO = {
      ...watched.io,
      stdout(text) {
        watched.io.stdout(text)
        if (printed) return
        printed = true
        execFileSync(realGit, ["--git-dir", join(root, "remote.git"), "update-ref", "-d", "refs/heads/task/good"])
        ended = drain(w)
      },
    }
    // A reader confirms a missing branch only once its change is older than the deletion grace (at least
    // 60 s, 25541), so the watch reads from two minutes on. Only Date is faked: the 1 s interval stays real.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 })
    const exit = await coreQueueCommand(
      w.work,
      io,
      { command: "list", all: true, intervalSeconds: 1, terms: ["task/good"], watch: true },
      { selection: { contract: "native", executable, origin: "fixture", scope: "local" }, workdir: w.workdir },
    )
      .catch((error: unknown) => `threw: ${error instanceof Error ? error.message : String(error)}`)
      .finally(() => vi.useRealTimers())
    await ended

    expect(
      {
        exit,
        refused: await readHere(refused),
        said: watched
          .stderr()
          .split("\n")
          .filter((line) => line.includes(refused.slice(0, 12))).length,
        served: await readHere(served),
      },
      watched.stderr(),
    ).toEqual({ exit: 1, refused: false, said: 1, served: true })
  })
})

/** Create the event queue from the exact declaration commit on main. */
async function createWorldEventQueue(w: World, at = new Date()): Promise<string> {
  const commit = (await w.git(["rev-parse", "main"])).trim()
  const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error(`fixture target ${commit} lost .yrd.yml`)
  return createEventQueue(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", commit, config, at)
}

/**
 * @failure  An event queue round does not write step records, leaving the RUNNER
 *           and stage tabs with wrong stages or unearned "✓ passed" (25716).
 * @level    l2 (a real remote, clone, event queue, real queueRun, driving watch snapshot)
 * @consumer the operator reading live watch runnerLine and stage strip
 */
describe("event-queue runner stages end-to-end into runnerLine and stage strip (25716)", () => {
  it("drives createWorldEventQueue into runnerLine and the stage strip", async () => {
    const w = await world("test -f pass.txt")
    await change(w, "task/event-step", true)
    await drain(w)

    const journal = [...readJournals(join(w.workdir, "logs")).runs.values()][0]?.[0]
    if (journal === undefined) throw new Error("merged test run has no journal")

    const steps = journal.steps
    const stepNames = steps.map((s) => s.name)
    expect(stepNames).toContain("compose")
    expect(stepNames).toContain("prepare")
    expect(stepNames).toContain("remove")
    expect(stepNames).toContain("publish")
    expect(stepNames).toContain("merge")
    // Since #41244 the merged notice leaves the round for the detached drain, so the round journals no notify step.
    expect(stepNames).not.toContain("notify")

    // Run interactive watch to produce rendered.snapshot and open loader
    const run = capture(w.work)
    await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: ["task/event-step"], watch: true },
      { interactive: true, workdir: w.workdir },
    )

    const snapshot = renderedSnapshot()
    expect(snapshot).toBeDefined()
    if (snapshot === undefined) throw new Error("watch did not render a snapshot")

    // The runner facts reflect the completed event run
    const facts = await readRunnerFacts(w.workdir)
    // An active merge step in an event run reports merging · publishing root, not provisioning
    const mergeFacts: typeof facts = {
      ...facts,
      latest:
        facts.latest === undefined
          ? undefined
          : {
              ...facts.latest,
              alive: true,
              activeStep: {
                branch: "task/event-step",
                kind: "step",
                name: "merge",
                phase: "merge",
                start: new Date(snapshot.at.getTime() - 5_000),
              },
            },
    }
    const mergeLine = runnerLine(mergeFacts, snapshot.at)
    expect(mergeLine.state).toBe("merging")
    expect(mergeLine.subphase).toBe("publishing root")

    rmSync(join(w.workdir, "round.lock"), { force: true })
    const idleFacts = await readRunnerFacts(w.workdir)
    const idleLine = runnerLine(idleFacts, snapshot.at)
    expect(idleLine.state).toBe("idle")

    const details = await renderedDetails(snapshot)
    expect(details.length).toBeGreaterThan(0)
    const detail = details.find((d) => d.row.branch === "task/event-step")
    expect(detail).toBeDefined()
    if (detail === undefined) throw new Error("detail not found")

    // Every stage was journaled and passed — no stage says " not journaled"
    const prov = stageInfo(detail, "provisioning")
    expect(prov.state).toBe("passed")
    expect(prov.said).not.toContain("not journaled")

    const check = stageInfo(detail, "checking")
    expect(check.state).toBe("passed")

    const merge = stageInfo(detail, "merging")
    expect(merge.state).toBe("passed")
    expect(merge.said).not.toContain("not journaled")

    const deprov = stageInfo(detail, "deprovisioning")
    expect(deprov.state).toBe("passed")
    expect(deprov.said).not.toContain("not journaled")
  })

  it("shows no stages from a previous run for a newly queued change re-submitted at the same head (25716 P4)", async () => {
    const w = await world("test -f pass.txt")
    await change(w, "task/resubmit-step", false)
    await drain(w)

    // Verify a journal exists from the first run
    const journals = readJournals(join(w.workdir, "logs"))
    expect([...journals.runs.values()][0]?.length).toBeGreaterThan(0)

    // Re-submit the branch at the same head; it enters the queue anew without a run id
    await submit(w.git, "origin", {
      branch: "task/resubmit-step",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })

    const run = capture(w.work)
    await coreQueueCommand(
      w.work,
      run.io,
      { command: "list", terms: ["task/resubmit-step"], watch: true },
      { interactive: true, workdir: w.workdir },
    )

    const snapshot = renderedSnapshot()
    expect(snapshot).toBeDefined()
    if (snapshot === undefined) throw new Error("watch did not render a snapshot")

    const details = await renderedDetails(snapshot)
    // Find the queued row (the new submission that has not yet run)
    const queuedDetail = details.find((d) => d.row.branch === "task/resubmit-step" && d.row.state === "queued")
    expect(queuedDetail).toBeDefined()
    if (queuedDetail === undefined) throw new Error("queued detail not found")

    // The queued change does not inherit the previous run's journal or passed stages
    expect(queuedDetail.journal).toBeUndefined()
    const prov = stageInfo(queuedDetail, "provisioning")
    expect(prov.state).toBe("not-run")
    expect(prov.said).toBe(" not recorded")
  })

  // @i/10-yrd/25936: a merge round with every check off writes synthesized result records to run.log
  it("writes synthesized result records to run.log so yrd list --json carries startedAt and log, and journal has phase merge results (25936)", async () => {
    const w = await world('"true"')
    await change(w, "task/all-checks-off", false)
    await drain(w)

    // Check yrd list --json carries startedAt and log
    const run = capture(w.work)
    expect(await coreQueueCommand(w.work, run.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const json = JSON.parse(run.stdout().trim()) as {
      published: { changes: readonly Record<string, unknown>[] }
      execution: ExecutionDocument<{ runs: readonly HistoricalRun[] }>
    }
    const row = json.published.changes.find((c) => c["branch"] === "task/all-checks-off")
    expect(row).toBeDefined()
    expect(row?.state).toBe("merged")
    // The check's artifact is a journal fact: the run carries it, the published
    // change never does (#28522).
    const executed = localExecution(json.execution).runs.find((entry) => entry.branch === "task/all-checks-off")
    expect(executed?.startedAt).toBeDefined()
    expect(executed?.checks.at(-1)?.log).toBeDefined()

    // Check journal's result records carry phase "merge"
    const journalName = readdirSync(join(w.workdir, "logs")).find((name) => name.endsWith(".jsonl"))
    expect(journalName).toBeDefined()
    const journalRows = readFileSync(join(w.workdir, "logs", journalName!), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const mergeResults = journalRows.filter((r) => r.kind === "result" && r.phase === "merge")
    expect(mergeResults.length).toBeGreaterThan(0)
    expect(mergeResults[0]).toMatchObject({
      kind: "result",
      phase: "merge",
      result: "pass",
    })
  })
})

/** @failure Two real queues sharing a change identity were read from the caller clone and became indistinguishable.
 * @level l2 @consumer operator watching the declared queue fleet
 */
describe("bare watch declared queues", () => {
  it("reads independent snapshots and detail callbacks for the same head in two repository queues", async () => {
    const first = await world()
    await change(first, "task/shared", true)
    const root = dirname(first.work)
    const otherRemote = join(root, "other.git")
    const otherWork = join(root, "other")
    await first.git(["clone", "--quiet", "--mirror", join(root, "remote.git"), otherRemote])
    await first.git(["clone", "--quiet", otherRemote, otherWork])
    const otherGit = gitIn(otherWork)
    const second = { git: otherGit, work: otherWork, workdir: join(root, "other-queue") }
    const secondQueue = "release#queue"
    await otherGit(["branch", secondQueue, "main"])
    await otherGit(["push", "--quiet", "origin", secondQueue])
    await otherGit(["branch", "task/shared", "origin/task/shared"])
    await submit(otherGit, "origin", {
      branch: "task/shared",
      submitter: "test-submitter",
      target: { branch: secondQueue, remote: "origin" },
    })
    const withdrawn = capture(second.work)
    expect(
      await coreQueueCommand(
        second.work,
        withdrawn.io,
        {
          command: "withdraw",
          branch: "task/shared",
          by: "@dev/5",
          reason: "fixture second queue only",
        },
        { workdir: second.workdir, queue: secondQueue },
      ),
      withdrawn.stderr(),
    ).toBe(0)
    declaredQueues.push(
      {
        serviceName: "first",
        repository: { name: "first", path: first.work },
        queue: { base: "main" },
        owner: "@chief",
      },
      {
        serviceName: "second",
        repository: { name: "second", path: second.work },
        queue: { base: secondQueue },
        owner: "@chief",
      },
      {
        serviceName: "missing",
        repository: { name: "missing", path: join(root, "absent") },
        queue: { base: "main" },
        owner: "@chief",
      },
    )
    const inputTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY")
    const outputTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true })
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
    vi.stubEnv("XDG_STATE_HOME", join(root, "state"))
    // A watch reads each queue-owned store the service ticks fill (hh #40878); fill both the way it would.
    await fillStatusStore(first.work)
    await fillStatusStore(second.work, secondQueue)
    rendered.onWait = undefined
    try {
      const watched = capture(first.work)
      const viewerCwd = join(root, "viewer")
      mkdirSync(viewerCwd)
      expect(
        await runYrdProcess([process.execPath, "yrd", "watch"], {
          ...watched.io,
          cwd: viewerCwd,
          formatYrdCommand: (argv, cwd) => JSON.stringify({ argv, cwd }),
        }),
        watched.stderr(),
      ).toBe(0)
      const sources = rendered.sources
      expect(sources?.map((source) => source.id)).toEqual(["first#main", `second#${secondQueue}`, "missing#main"])
      const a = sources?.[0]
      const b = sources?.[1]
      if (b?.snapshot === undefined) throw new Error(`versioned queue was unreadable: ${b?.error}`)
      expect(b.snapshot.queue).toMatch(/^v2#/u)
      for (const source of [a, b]) {
        if (source?.snapshot === undefined) throw new Error("both declared queues must be readable")
        expect(JSON.parse(source.formatCommand?.(["queue", "resume"]) ?? "null")).toEqual({
          argv: ["queue", "resume", "--queue", formatStoredQueueAddress(source.snapshot.queue)],
          cwd: viewerCwd,
        })
      }
      expect(sources?.[2]?.error).toContain("absent")
      const aRow = a?.snapshot?.rows.find((item) => item.row.branch === "task/shared")
      const bRow = b?.snapshot?.rows.find((item) => item.row.branch === "task/shared")
      expect(aRow?.row.state).toBe("queued")
      expect(bRow?.row.state).toBe("cancelled")
      expect(aRow?.row.head).toBe(bRow?.row.head)
      expect(a?.snapshot?.queues[0]?.path).not.toBe(first.work)
      expect(b?.snapshot?.queues[0]?.path).not.toBe(second.work)
      if (aRow === undefined || bRow === undefined) throw new Error("both queues must expose task/shared")
      expect((await a?.open?.(aRow))?.row.state).toBe("queued")
      expect((await b?.open?.(bRow))?.row.state).toBe("cancelled")
      expect((await a?.load?.())?.rows.find((item) => item.row.branch === "task/shared")?.row.state).toBe("queued")
      expect((await b?.load?.())?.rows.find((item) => item.row.branch === "task/shared")?.row.state).toBe("cancelled")
      expect(JSON.parse(b.formatCommand?.(["queue", "resume"]) ?? "null")).toEqual({
        argv: ["queue", "resume", "--queue", `${otherRemote}@release%23queue`],
        cwd: viewerCwd,
      })
      await expect(sources?.[2]?.load?.()).rejects.toThrow("absent")
      await first.git(["clone", "--quiet", join(root, "remote.git"), join(root, "absent")])
      expect((await sources?.[2]?.load?.())?.rows.find((item) => item.row.branch === "task/shared")?.row.state).toBe(
        "queued",
      )
      const recovered = sources?.[2]
      expect(JSON.parse(recovered?.formatCommand?.(["queue", "resume"]) ?? "null")).toMatchObject({ cwd: viewerCwd })
      declaredQueues.length = 0
      const fallback = capture(first.work)
      expect(await runYrdProcess([process.execPath, "yrd", "watch"], fallback.io), fallback.stderr()).toBe(0)
      expect(rendered.sources).toBeUndefined()
      expect(rendered.snapshot?.rows.find((item) => item.row.branch === "task/shared")?.row.state).toBe("queued")
    } finally {
      declaredQueues.length = 0
      vi.unstubAllEnvs()
      if (inputTTY === undefined) Reflect.deleteProperty(process.stdin, "isTTY")
      else Object.defineProperty(process.stdin, "isTTY", inputTTY)
      if (outputTTY === undefined) Reflect.deleteProperty(process.stdout, "isTTY")
      else Object.defineProperty(process.stdout, "isTTY", outputTTY)
    }
  }, 60_000)
})
