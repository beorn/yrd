/** One event queue run with a journaled preamble. */
import { mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type { Process } from "@yrd/process"
import { validateScripts } from "./program-root.ts"
import type { CheckSpec } from "./check.ts"
import type { Notifier, QueueConfig, Target } from "./config.ts"
import {
  createEventStore,
  gitIn,
  resolveGitSelection,
  type Git,
  type GitInvocationOptions,
  type GitObservation,
  type GitSelection,
} from "./git.ts"
import { queueFormat, queueRef } from "./events.ts"
import { eventQueueRun } from "./event-run.ts"
import { EventRefsAcquireExhausted } from "./event-read.ts"
import { removeEmptyWorktreeRunDirectory } from "./worktree.ts"
import { openLog, type LogRecord, type QueueRunLog } from "./log.ts"
import { overrideLine, type OverrideEntry, type OverrideTable } from "./override.ts"
import type { PauseRecord } from "./pause.ts"
import { BEYOND_REFRESH_LIMIT, remoteCallsClosingRecord, traceRemoteCalls } from "./remote-calls.ts"
import { remoteUrl, type GitAuthCure } from "./remote.ts"
import type { Change } from "./refs.ts"
import type { PlumbingLog } from "./worktree.ts"
export { readSuperMergeResult } from "./verifying.ts"

export type QueueRunOptions = Readonly<{
  reportGitAuthCure?: (event: GitAuthCure) => void
  /** The declaration resolved once by the command/service entry. */
  selection?: GitSelection
  /** The working repository the run reads and writes through. */
  repo: string
  /**
   * Whether `repo` is the queue's OWN clone, and may be given the submodule
   * stores every compose borrows from. Only `resolveQueueLocation` knows, so
   * only it may say; a run against a seat's checkout leaves that tree alone.
   */
  populateReference?: boolean
  /** The branch the queue merges on, at the remote holding it: `<remote>#<branch>`. */
  target: Target
  /** The target commit whose declaration supplied this round's config and checks. */
  targetSha: string
  /**
   * The one change this round works, and no other: `yrd merge`. It is judged
   * and merged wherever it stands in line, so a stuck change ahead of it does
   * not cut its line; the line this round works holds only the change named.
   */
  only?: Change
  /**
   * #41727: what the service's previous round read when it found nothing to take. A round whose opening listing
   * still matches it, with nothing owed by the clock or a local file, ends after that listing. Memory only: a
   * restarted service runs its first round in full.
   */
  idle?: IdleRound
  /**
   * #41802: a close request standing in the workdir is work a round owes even when the opening listing is idle.
   * The skip below ends a round before its cleanup, and cleanup is the only path that consumes close requests on
   * an idle queue, so without this a standing request waits for the next unrelated merge.
   */
  closeRequestsStanding?: () => boolean
  /** The automatic round's configured width. A direct caller without a declaration keeps width one. */
  train?: number
  /** The checks the target declares, read from the target commit by the caller. A check with no `on` runs at merge. */
  checks: readonly CheckSpec[]
  /** The checkout omissions declared by the target for author and compose environments. */
  environments?: QueueConfig["environments"]
  /** Target-declared paths whose publication requires a review by the host authority. */
  publicationReviewPaths?: readonly string[]
  /** Target-declared paths that need the same verdict but may land in a batch (`verdict-paths`). */
  verdictPaths?: readonly string[]
  /** The target's `verdict-seat:` (@cto d22c6eab), handed to the verdict reader; absent, @cto alone. */
  verdictSeat?: string
  readPublicationVerdict?: (
    receipt: string,
    head: string,
    proveEquivalent: (
      name: string,
    ) => Promise<{ kind: "equivalent"; head: string } | { kind: "refuse"; reason: string }>,
    /**
     * The commits the submitted head carries, repository by repository (#40714, @cto d1671064): the reader
     * checks a delegated verdict's reviewer against them, so authorship is proven rather than taken on trust.
     */
    readAuthorship: () => Promise<
      readonly {
        repository: string
        commit: string
        author: string
        actorSessions: readonly string[]
      }[]
    >,
    /**
     * What `proveEquivalent` closes over, as plain values (#41679, @cto 76f9dcca): a host that judges in a child
     * process from the current revision proves equivalence there itself, read-only, with `proveCommitEquivalence`.
     */
    equivalence: Readonly<{ gitDir: string; submitted: string; base: string; candidate: string }>,
    /** The target's declared verdict seat from its main tip, or undefined: @cto alone (d22c6eab). */
    verdictSeat?: string,
  ) => Promise<
    | {
        kind: "go"
        journalPath: string
        approvedHead: string
        /** The reviewer and verdict a delegated GO rests on (#40714). */ delegation?: {
          reviewer: string
          verdictId: string
        }
        /** The revision the reader ran from (#41679). */ readerRevision?: string
      }
    | { kind: "refuse"; reason: string }
  >
  /**
   * hh #45105 (@cto e4907ce9): the newest verified Tribe verdict per reviewer for a head, asked only where the
   * round carries no verdict receipt of its own, so a REVISE sitting on record is not invisible to the merge
   * (ea3c9218 merged 15 s after one). `rows` is newest first, one per reviewer, and already classified by the
   * host from a verdict's leading word: only `GO`, `REVISE` or `NO-GO` followed by the full head sha counts, so a
   * prose mention of another head, or a verdict naming a branch, never blocks or clears this head.
   * Any reviewer's newest REVISE or NO-GO blocks; only that same reviewer's later GO clears it. Undefined asks
   * nothing and the change merges as today. A reader that throws is asked again, and one that still cannot answer
   * refuses the change by name: a fault in the reader is never read as "no verdict".
   */
  readLatestVerdict?: (
    head: string,
    gitDir: string,
  ) => Promise<
    | { kind: "none" }
    | {
        kind: "verdicts"
        rows: readonly Readonly<{ verdictId: string; author: string; word: "GO" | "REVISE" | "NO-GO" }>[]
      }
  >
  /** The target's `setup:`: one shell command run in every worktree this run makes, before any check runs in it. */
  setup?: string
  /** The target's `derive:`: run once in each composed merge before it is verified (derive.ts). */
  derive?: string
  /** The root files the target's `derive-root-paths:` lets that command regenerate, carried on the derive's carrier. */
  deriveRootPaths?: readonly string[]
  /** The target's retained-environment teardown; event queues refuse it until #25065 defines its event evidence. */
  teardown?: string
  /** The blob the checks were read from, recorded on every checked record. */
  configBlob: string
  /** The queue workdir: its logs, its worktrees and its durable stores; on the root filesystem. */
  workdir: string
  /** #41244: how a round-end sweep starts the detached notify drain; production leaves it absent. */
  spawnDrain?: (input: Readonly<{ argv: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }>) => void
  /**
   * The one generic temp root the round narrows every check child to (27721). Resolved ONCE by the command
   * entry from an ordinary supplied `TMPDIR`, and `<workdir>/tmp` when none was supplied; the queue core
   * carries it and never re-derives it, so no caller can quietly reintroduce a `<workdir>/tmp` fallback.
   */
  tempRoot: string
  /** Receives every log record as it is written, for the human rendering. */
  render?: (record: LogRecord) => void
  /**
   * Caller-owned cleanup after the core's entire disposal scope. The journal
   * is complete only after this returns; later writes invalidate its projection.
   */
  afterRun?: (outcome: QueueRunOutcome) => Promise<void>
  /** The logger the worktree plumbing narrates to; pass one only at trace. */
  plumbing?: PlumbingLog
  git?: Git
  process?: Process
  env?: NodeJS.ProcessEnv
  /** Which check tier to run: normal (default) or long. */
  tier?: "normal" | "long"
  /** No-progress event-chain CAS budget. Defaults to 5,000ms in a queue run instead of Gitomic's 30,000ms: five seconds without a landed writer is a retryable round, not a healthy burst. */
  retryBudgetMs?: number
  /** Service round interval plus 60 seconds; defaults to 75 seconds for one-shot runs. */
  branchDeletionGraceMs?: number
  /** Injected clock for testing stop windows; defaults to Date.now. */
  now?: () => number
  /**
   * The override table this round is judged under (25296): expired, then read,
   * by the CALLER before the run starts, so the header carries it without a Git
   * call ahead of it. The service always passes it; absent is a caller that
   * read no override ref, which holds no check off and fences nothing.
   */
  overrides?: OverrideTable
  /** The entries whose `expired` record the caller wrote for this round; journaled after the header, and notified. */
  overridesExpired?: readonly OverrideEntry[]
  /** The entries whose half-window reminder the caller recorded for this round; notified once (25296). */
  overridesReminded?: readonly OverrideEntry[]
  /** Skip every check declared in .yrd.yml and merge with git machinery only: `yrd merge --no-check`. */
  noCheck?: boolean
  /**
   * hh #43233 (@cto bf5a0524, a19c8fd2): while the service defers its relaunch for a runtime pin move, a change that
   * itself touches one of `paths` stays waiting this round, set aside with `reason`, so nothing on the loaded code
   * judges it. The outcome names it in `held`, and the service relaunches before the next round.
   */
  hold?: Readonly<{ paths: readonly string[]; reason: string }>
  /** Recipients for event ending and direct-merge notices. */
  notify?: readonly Notifier[]
  /**
   * A foreground round, started by a person (`queue run`, `yrd merge`). Under a line stop only a foreground round that
   * also names `only` (`yrd merge <branch>`) may pick; a bare `queue run` takes intake and picks nothing (#43240).
   */
  foreground?: boolean
  /**
   * The standing stop this round read from the line's ops record, reported
   * before the round decides anything with it (#38740). The service states its
   * health document from this reading and only this reading, so a page can
   * never carry a stop that the round in force has already seen lifted.
   */
  onLineStop?: (stop: PauseRecord | undefined) => void | Promise<void>
}>

/** What a round read of its line, for the service's stall judgement (25669). */
export type RoundLine = Readonly<{
  waiting: number
  oldest?: Readonly<{ branch: string; openedAt: string }>
  lastJudgedAt?: string
  /** A repeatedly refused publication, from this round's durable journal. */
  casRefused?: Readonly<{ branch: string; ref: string; marker: string; count: number }>
}>

export type QueueRunOutcome = Readonly<{
  observation: GitObservation
  exitCode: 0 | 1 | 2
  log: string
  run: string
  /** The target captured at round start, and the config blob the checks came from. */
  base: string
  config: string
  /** The target after the run. */
  target: string
  /** What a ring stopped this round for, before any merge could be made, when one did. */
  stopped?: Readonly<{ ring: string; says: string; what: unknown }>
  merged: readonly string[]
  /** What became of each merged change's task branch on origin, deleted or kept and why (25568). */
  branches?: readonly string[]
  failed: readonly string[]
  stuck: readonly string[]
  /** Stuck changes still holding while an operator pause stopped this round; no new judgement occurred. */
  pendingStuck?: readonly string[]
  deferred: readonly string[]
  /** The commits on the target's first-parent line that the queue did not put there, reported this run (E5). */
  directMerges: readonly string[]
  /**
   * The line as this round read it (25669): how many changes wait, the oldest of
   * them by opening, and when the queue last judged a change (the latest merged
   * or failed ending on any chain, read from the chains so a relaunched service
   * knows it too). The service loop judges a stall from it. Absent when the round
   * ended before it read the line (a paused line), and on the legacy format.
   */
  line?: RoundLine
  /** Present and true when this round ran with --no-check. */
  noCheck?: boolean
  /** hh #43233: the changes this round left waiting under `hold`, in line order. */
  held?: readonly string[]
  /**
   * hh #41283 phase 0(k): the changes this round itself merged, in order, without the ones it only observed already
   * on the target (`merged` holds both). Absent on a round that ended before it read the line.
   */
  roundMerged?: readonly string[]
  /**
   * hh #41283 phase 0(k): the queued changes this round read and left waiting (not merged, failed or stuck by it),
   * so the after-lock conflict notice reads no change chain again. Absent on a round scoped to one change
   * (`yrd merge`), which reads only its own, and on a round that ended before it read the line.
   */
  waiting?: readonly WaitingChange[]
  /** #41727: set when this round took nothing and left nothing waiting; the service hands it to its next round. */
  idle?: IdleRound
}>

/**
 * #41727 (@cto 29227969): an empty round's reading. `run` is the round that last read the queue in full, `fingerprint`
 * its opening listing of the target and the queue's own refs (less the runner ref the service rewrites every round),
 * `overrides` the override table it read, and `line` the line it reported.
 */
export type IdleRound = Readonly<{ run: string; fingerprint: string; overrides: OverrideTable; line: RoundLine }>

/** One change a round left waiting, as the conflict notice needs it (hh #41283 phase 0(k)). */
export type WaitingChange = Readonly<{ branch: string; head: string; submitter?: string; issue?: string }>

/**
 * #42230 (@cto 0a4fcd77, f5ca1873): THE one question every piece of after-merge housekeeping asks before it runs — the
 * round's archive, the retire-request intake, the post-merge close pass and the held-event recovery (#43238). It runs
 * only when nothing waits and the line is not paused: a round with changes merges, publishes and exits, and a paused
 * line holds no lock for housekeeping. A pass that runs for a while asks again between steps, with a fresh reading.
 */
export type HousekeepingReading = Readonly<{ paused: boolean; waiting: number }>

export function housekeepingMayRun(reading: HousekeepingReading): boolean {
  return !reading.paused && reading.waiting === 0
}

/**
 * The same question over a finished round. A round that failed, was stopped (a pause included), or never read the
 * line (a round scoped to one change reads only its own, so `waiting` is absent) does not qualify.
 */
export function roundHousekeepingMayRun(outcome: Pick<QueueRunOutcome, "exitCode" | "stopped" | "waiting">): boolean {
  if (outcome.exitCode !== 0 || outcome.waiting === undefined) return false
  return housekeepingMayRun({ paused: outcome.stopped !== undefined, waiting: outcome.waiting.length })
}

/** True when every declared check is off (--no-check, or all checks declared run "true") (25716 row 5). When no checks are declared, returns false so any declared setup can still run. */
export function allDeclaredChecksOff(options: QueueRunOptions): boolean {
  if (options.noCheck === true) return true
  if (options.checks.length === 0) return false
  return options.checks.every((check) => check.run === "true")
}

/** An authority read failed outside any one change's responsibility. */
export class QueueAuthorityUnreadable extends Error {
  constructor(
    readonly authority: string,
    readonly readError: unknown,
    readonly publicationError?: unknown,
  ) {
    const cause =
      publicationError === undefined
        ? readError
        : new AggregateError([publicationError, readError], `${authority}: publication and remote reread both failed`)
    super(`${authority} could not be read: ${readError instanceof Error ? readError.message : String(readError)}`, {
      cause,
    })
    this.name = "QueueAuthorityUnreadable"
  }
}

function gitInvocationOptions(options: QueueRunOptions, log: QueueRunLog): GitInvocationOptions {
  return {
    ...(options.env === undefined ? {} : { env: options.env }),
    openOutput: log.openGitOutput,
    onInvocation: log.writeGitInvocation,
    onReadRetry: (notice) => log.write({ kind: "warning", reason: "retried", ...notice }),
  }
}

function nowMs(options: QueueRunOptions): number {
  return options.now !== undefined ? options.now() : Date.now()
}

/** Caller cleanup failed after the round judged; never a failure to judge. */
export class QueueRunAfterRunFailed extends Error {
  constructor(
    readonly outcome: QueueRunOutcome,
    cause: unknown,
  ) {
    super(`caller cleanup for ${outcome.run} failed: ${String(cause)}`, { cause })
    this.name = "QueueRunAfterRunFailed"
  }
}

export async function queueRun(options: QueueRunOptions): Promise<QueueRunOutcome> {
  const log = openLog(join(options.workdir, "logs"), undefined, options.render)
  try {
    const outcome = await queueRunWithLog(options, log)
    try {
      await options.afterRun?.(outcome)
    } catch (cause) {
      throw new QueueRunAfterRunFailed(outcome, cause)
    }
    return outcome
  } catch (error) {
    if (error instanceof EventRefsAcquireExhausted) {
      log.write({ kind: "warning", subject: "round-read-failed", refs: error.refs, reason: error.message })
    }
    throw error
  } finally {
    // Both the core disposal scope and caller cleanup have finished, even on throw.
    log.finish()
  }
}

async function queueRunWithLog(options: QueueRunOptions, log: QueueRunLog): Promise<QueueRunOutcome> {
  await using resources = new AsyncDisposableStack()
  const runWorktrees = join(options.workdir, "worktrees", log.id)
  resources.defer(() => {
    // The queue owns this scaffold; settledBaseCommit also serves callers
    // whose worktree path has unrelated parent directories.
    removeEmptyWorktreeRunDirectory(join(runWorktrees, "compose", "base"))
    removeEmptyWorktreeRunDirectory(join(runWorktrees, "compose"))
    removeEmptyWorktreeRunDirectory(runWorktrees)
  })
  // THE JOURNAL OPENS WITH ITS HEADER, before the first journaled Git call and
  // before anything here can throw. Every field below is known from the run's
  // options, so there is nothing to wait for: the run row carries the gitlink
  // (the target's commit) and the config blob the checks were read from. Each
  // change CONSIDERED writes its own row with its decision when the run has
  // made one; a change that ended in an earlier run is history, and this run
  // claims nothing about it.
  //
  // The header used to be written after the Git preamble because it carried
  // `queue`, which is computable only once the remote URL is read — so every
  // run that threw in that preamble left a journal with no header at all, and
  // both readers called that a malformed journal rather than a run that died
  // early (@i/10-yrd/24470). The queue name is now its own record below, which
  // also marks the preamble complete, and a headerless journal is structurally
  // impossible.
  // `pid` is here because the run's OTHER pid, the one `claimWorktrees` writes,
  // does not exist yet and will not until line ~476 — after the whole Git
  // preamble. A reader asking "did this run die in its preamble, or is it
  // executing one right now?" has nothing else to ask during exactly the window
  // the question matters in, and answering it from the absence of a worktree
  // would call a healthy run three seconds old a dead one.
  log.write({
    base: options.targetSha,
    checks: options.checks.map((check) => check.name),
    effectiveChecks:
      options.noCheck === true
        ? options.checks.map(() => "off")
        : options.checks.map((check) => (check.run === "true" ? "off" : check.name)),
    config: options.configBlob,
    kind: "run",
    gitlink: options.targetSha,
    ...(options.noCheck === true ? { noCheck: true } : {}),
    // Every override entry this round reads, active or expired, one line each
    // (25296 C5): the journal says a check was off before any change says so.
    overrides: (options.overrides?.entries ?? []).map((entry) => overrideLine(entry, nowMs(options))),
    pid: process.pid,
    target: options.target.branch,
  })
  // THE ROUND'S REMOTE CALLS (25570 row 3). Every git process the round starts, yrd's own, Gitomic's and
  // git-super's children, writes git's trace2 event log under the run's own directory, and one `remote-calls`
  // row counts them when the round ends, however it ends. The capture is carried in the round's own explicit
  // environment, never written into process.env (25626, @cto C1): every Git, Gitomic backend and git-super spawn
  // below is built from `options.env`, so an omitted one becomes this process's environment plus the capture, and
  // housekeeping running beside the round in the same process stays out of it. A check's environment is built,
  // never inherited, so a check's own git is not counted here.
  // `seams` is what makes the row answer "who": without it `YRD_SEAM` is not among the variables git records,
  // and every millisecond lands in `seam.unattributed` — the round counted its remote time and could not name a
  // caller for one line of it (29697 row 1). The labels are set by the round's own call sites.
  const traceDirectory = join(options.workdir, "logs", log.id, "trace2")
  const traced = traceRemoteCalls(traceDirectory, {
    refresh: true,
    seams: true,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  options = { ...options, env: { ...(options.env ?? process.env), ...traced.env } }
  resources.defer(() => {
    try {
      log.write(remoteCallsClosingRecord(traced.end(), traceDirectory, BEYOND_REFRESH_LIMIT))
    } catch (error) {
      // The count is evidence about the round, never its outcome: an unreadable trace is a named warning row.
      log.write({
        kind: "warning",
        subject: "remote-calls",
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  })
  const gitOptions = gitInvocationOptions(options, log)
  const selection =
    options.selection ?? (await resolveGitSelection(options.repo, { process: options.process, env: options.env }))
  options = { ...options, selection }
  const selected = gitIn(options.repo, options.process, selection, gitOptions)
  const git = options.git ?? selected
  const hooksPath = queueHooksPath(options.workdir)
  const url = await remoteUrl(git, options.target.remote)
  const store = createEventStore(options.repo, options.target.remote, selection, selected.backend)
  if ((await queueFormat(store, options.target.branch)) !== "event") {
    throw new Error(
      `${url}#${options.target.branch} in ${options.repo}: expected event queue ref ${queueRef(options.target.branch)}; legacy queue authority is retired`,
    )
  }
  return await eventQueueRun(options, { git, gitOptions, hooksPath, log, selected, url })
}
/**
 * Time one step of the round that is neither a check nor a program, so the
 * journal never goes silent across it (@i/10-yrd/25303 box 1): a `step` row as
 * it starts, and one with `end` and `ms` as it ends, `threw` when it threw. A
 * compose is one git-super process whose settle rows are written only after it
 * returns; without these rows it was a 20 to 28 s silence on the garage.
 */
export async function timedStep<T>(
  log: Pick<QueueRunLog, "write">,
  about: Readonly<
    { name: string; phase: string } & ({ branch: string; head: string } | { target: string; base: string })
  >,
  work: () => Promise<T>,
): Promise<T> {
  const start = new Date().toISOString()
  const began = performance.now()
  log.write({ ...about, kind: "step", start })
  const ended = (threw: boolean) =>
    log.write({
      ...about,
      end: new Date().toISOString(),
      kind: "step",
      ms: Math.round(performance.now() - began),
      start,
      ...(threw ? { threw: true } : {}),
    })
  try {
    const result = await work()
    ended(false)
    return result
  } catch (error) {
    ended(true)
    throw error
  }
}

/**
 * The queue-owned empty hooks directory every reset and checkout runs with, under one workdir. A
 * round and an out-of-round notification share it, so both refuse it the same way when it is not
 * empty: a hook there would run inside a tree the queue is about to judge or hand to a notifier.
 */
export function queueHooksPath(workdir: string): string {
  const hooksPath = join(workdir, "hooks-disabled")
  mkdirSync(hooksPath, { recursive: true })
  const hooks = readdirSync(hooksPath).sort()
  if (hooks.length > 0) {
    throw new Error(
      `queue-owned hooks path ${hooksPath} is not empty (${hooks.join(", ")}); remove the named entries before starting another queue round`,
    )
  }
  return hooksPath
}

/** A change as a person reads it: the branch and twelve characters of the head, the trailer's spelling shortened. */
export function short(branch: string, head: string): string {
  return `${branch}@${head.slice(0, 12)}`
}

/**
 * A check's scripts come from the target, never from the branch (§ The queue
 * run: check authority lives on the protected side). The check declares them as
 * `scripts:`, files or directories of the repository; each is restored from
 * the base commit into the worktree before the check runs, so a change that
 * rewrites the check it is judged by is judged by the target's version all the
 * same. The merge commit, already made, keeps the branch's edit: it merges, and
 * judges the next change. A declared path the base does not carry is loud,
 * because a check that silently ran the branch's copy would be the hole itself.
 */
export async function restoreScripts(
  run: Readonly<{
    git: Git
    targetSha: string
    process?: Process
    selection?: GitSelection
    gitOptions?: GitInvocationOptions
  }>,
  spec: CheckSpec,
  cwd: string,
): Promise<void> {
  await validateScripts(run, spec)
  const scripts = spec.scripts ?? []
  if (scripts.length === 0) return
  const selection =
    run.selection ?? (await resolveGitSelection(cwd, { process: run.process, env: run.gitOptions?.env }))
  const wt = gitIn(cwd, run.process, selection, run.gitOptions)
  for (const path of scripts) {
    await wt(["checkout", "--quiet", run.targetSha, "--", path])
  }
}
