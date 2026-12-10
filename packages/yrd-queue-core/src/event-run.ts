/** Run a change from the event projection, leasing its merge with the queue. */
import { mkdirSync, readFileSync } from "node:fs"
import { hostname } from "node:os"
import { dirname, join } from "node:path"
import {
  pidPresence,
  sweepOrphanedProcessGroups,
  type GroupSweepRow,
  type ProcessGroupRecordRequest,
} from "@yrd/process"
import { readCommitSubmodules } from "git-super/commit-graph"
import { Conflict, PublicationRejected, RetriesExhausted, openEvents, trailer } from "./git.ts"
import {
  isTransientPushHold,
  matchTransientPush5xx,
  publishWithTransientRetry,
  transientPush5xxOf,
  TRANSIENT_PUSH_HOLD,
  type TransientPush5xx,
  type TransientPushAttempt,
} from "./transient-push.ts"
import { readEventChain, readEventsAbove, readRetainedEvent, type AlsoRead } from "./event-read.ts"

import {
  appendChangeEvent,
  appendChangeEvents,
  appendNumberedChangeEvent,
  appendNumberedChangeEvents,
  type ChangeWrite,
  archiveRoundChains,
  ARCHIVE_MIN_AGE_DAYS,
  roundArchiveCandidates,
  type RoundArchive,
  type RoundChains,
  changesRef,
  enumerateChangeSegments,
  expireQueueOverrides,
  EVENT_TRAILERS,
  listChangeHistories,
  publishedBatchDecision,
  publishedMergeDecision,
  readChangeEvents,
  queueEventsAbove,
  queueResumedAfter,
  queueRef,
  readEventOps,
  readEventOpsWithRefs,
  readEventQueueWithChain,
  project,
  readStatus,
  QUEUE_RUN_WRITER,
  singleLineTrailer,
  writeQueueEvent,
  isArchiveReadbackFailure,
  type EventCheck,
  type EventChange,
  type EventQueue,
  type NotifyFloor,
  type QueueLocation,
} from "./events.ts"
import { eventRows } from "./event-table.ts"
import { NothingToWithdraw, withdraw } from "./withdraw.ts"
import {
  listStagedWithdrawIntents,
  listWithdrawIntents,
  readWithdrawIntent,
  settleWithdrawIntent,
  stageWithdrawIntent,
  unstageWithdrawIntent,
  withdrawIntentFile,
  type WithdrawIntent,
  withdrawIntentFor,
  unreadableWithdrawFor,
  type WithdrawOutcome,
} from "./withdraw-intents.ts"
import { assertPlainEventQueueRun } from "./event-config.ts"
import { eventDirectMergeCommits } from "./direct.ts"
import { createEventStore, selectionFor, listRefs, seamProcess, withWorkflowPublication, type Event } from "./git.ts"
import {
  boundKilledWithoutVerdict,
  CHECK_RESULT_MARKER,
  checkLogPath,
  effectiveCheckTimeoutMs,
  readCheckTrailer,
  runCheck,
  TRANSPORT_RETRY_LIMIT,
  type CheckResult,
} from "./check.ts"
import { InvalidQueueConfig, UnknownConfigKey, queueName, readConfig } from "./config.ts"
import { composeCheckout } from "./compose-checkout.ts"
import {
  gitlinkRows,
  isAncestor,
  offTheTarget,
  readRemoteCommit,
  type Git,
  type GitInvocationOptions,
  type GitRunner,
} from "./git.ts"
import {
  readJournalLine,
  readRetainedFile,
  recentCasRefusalStreak,
  recentCasRefusals,
  recentPublicationNotLanded,
  recentPublicationRejected,
  type LogWrite,
  type QueueRunLog,
} from "./log.ts"
import {
  ProgramSubjectSetupFailed,
  programRootCheck,
  recordProgramEnd,
  recordProgramResult,
  recordProgramStart,
  recordProgramVerdict,
  recordSynthesizedPassResults,
} from "./program-root.ts"
import { archivedChangesPrefix, pauseRef, queueRefPrefix, runIndexRef, runnerRef } from "./refs.ts"
import { verifyCandidate } from "./verifying.ts"
import { revertedPathsFinding, revertedPathsReason, revertGuardAction } from "./revert-guard.ts"
import { publishCheckedChildren, type ChildPublication } from "./publication.ts"
import { remoteSeam, withRemoteSeam as labelRemoteSeam } from "./remote-calls.ts"
import { heldRunIndexRead } from "./run-index.ts"
import { SETUP, SetupFailed, discardWorktree } from "./worktree.ts"
import { installInputsChanged } from "./install-inputs.ts"
import { decideFixesMainMark, readFixesMainMark, settleFixesMainMark, type FixesMainMark } from "./fixes-main-mark.ts"
import { WorktreePool } from "./pool.ts"
import { DERIVE, DeriveFailed } from "./derive.ts"
import {
  allDeclaredChecksOff,
  QueueAuthorityUnreadable,
  restoreScripts,
  roundHousekeepingMayRun,
  short,
  timedStep,
  type IdleRound,
  type QueueRunOptions,
  type QueueRunOutcome,
  type RoundLine,
} from "./run.ts"
import {
  dispatchNotifications,
  isChargedFailure,
  messageFor,
  notifyOutsideRound,
  overrideNotice,
  sameFailureDetail,
  sameFailureReason,
} from "./with-notify.ts"
import type { NotifyRecord } from "./with-notify.ts"
import { appendPendingNotify, pendingStates } from "./notify-pending.ts"
import { changeName } from "./refs.ts"
import { setupStuckCode, setupStuckNext, transportFaultIn } from "./setup-transport.ts"
import { incidentTrailers, type Incident } from "./incident.ts"
import { readRootChanges, type RootChanges } from "./root-changes.ts"
import { reviewPublication } from "./publication-review.ts"
import { mergedBy } from "./git.ts"
import { settledBaseCommit } from "./settled-base.ts"
import { narrowingOf } from "./narrowing.ts"

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function endingTime(event: Event, context: string): string {
  const time = event.props.find(([key]) => key === EVENT_TRAILERS.time)?.[1]
  if (time === undefined || !Number.isFinite(Date.parse(time))) {
    throw new Error(`${context}: ending event ${event.id} has no valid Time`)
  }
  return time
}

/**
 * The failing checks' identity for a notice: every failing `Check:` row's name,
 * exit and verdict, with the volatile fields (attempt, phase, ms, log) dropped,
 * sorted by name and joined with `; ` (24735 row 5). All of them, so row order
 * never changes the identity. Absent when the ending carries no failing row,
 * where the comparison stays on the `reason`.
 */
function failureIdentity(event: Event): string | undefined {
  // A validated event's rows always carry exit and result (`checkedRows` in
  // events.ts refuses one that does not), so the fallback below is unreachable.
  const identities = event.props
    .filter(([key]) => key === EVENT_TRAILERS.check)
    .map(([, value]) => readCheckTrailer(value))
    .filter((row) => row.result === "fail")
    .map((row) => `${row.name} exit=${row.exit ?? ""} result=${row.result ?? ""}`)
  if (identities.length === 0) return undefined
  return [...identities].sort((left, right) => left.localeCompare(right)).join("; ")
}

/** Exact set equality between a declared name set and a recorded name list. */
function sameNameSet(declared: ReadonlySet<string>, recorded: readonly string[]): boolean {
  return declared.size === recorded.length && recorded.every((name) => declared.has(name))
}

/**
 * Every ending id already stamped exactly at `instant` (27198): branch endings
 * from the change histories AND the queue's own `observed` direct-merge events.
 * This is the tie set a freshly added notify entry mints with, so an ending at
 * the boundary is judged by whether it existed at the mint or arrived after it.
 */
function stampedEndingIds(
  instant: Date,
  histories: ReadonlyMap<string, Readonly<{ events: readonly Event[] }>>,
  queueEvents: readonly Event[],
): ReadonlySet<string> {
  const iso = instant.toISOString()
  const stamped = (event: Event): boolean => event.props.find(([key]) => key === EVENT_TRAILERS.time)?.[1] === iso
  const ids = new Set<string>()
  for (const event of queueEvents) {
    if (event.type === "observed" && stamped(event)) ids.add(event.id)
  }
  for (const history of histories.values()) {
    for (const event of history.events) if (stamped(event)) ids.add(event.id)
  }
  return ids
}
import { repairMissingBranchHeads } from "./remote.ts"
import { decideOverrideClock, isActive, type OverrideTable } from "./override.ts"
import { QueuePaused, stuckCures } from "./pause.ts"

const DEFAULT_QUEUE_RUN_RETRY_BUDGET_MS = 5_000
/** How old an untouched Equal component main's refresh may be and still be reused by a round's compose (#43222). */
export const COMPOSE_MAIN_REFRESH_MAX_AGE_MINUTES = 60
// A merge republishes over queue-ref movers that are only `notified` rows at most this many times per publish.
const NOTIFIED_PUBLISH_RETRIES = 3
const COMPONENT_RECOMPOSE_LIMIT = 3
/** #41727 (@cto c87c2223): how far the skip check walks a moved change ref looking for receipts only. */
const RECEIPT_WALK_LIMIT = 20
const COMPONENT_FORWARD_MOVE_REASON = "component main moved forward after judgment: "
// If all journals are live service rounds at its 120s interval, 128 cover
// 4h16m, over 42 times the three-refusal page threshold. Manual runs and check
// journals can shorten the span, so exhaustion is named, never a clean reset.
const CAS_HISTORY_BUDGET_NAME = "cas-history-journals"
const CAS_HISTORY_JOURNAL_BUDGET = 128
type ExhaustedCasHistory = NonNullable<ReturnType<typeof recentCasRefusalStreak>["windowExhausted"]>

function childPushRetryText({ state, detail }: ChildPublication): string {
  // A stale lease is a known push refusal. The holder lookup and the independent ancestry read can both report 5xx.
  if (state !== "refused" || detail?.code === "destination-changed") return ""
  return detail?.message ?? ""
}

/** A definite no-progress event-chain refusal at one of the run's own transaction sites. */
export class QueueRunEventRetryExhausted extends Error {
  override readonly name = "QueueRunEventRetryExhausted"

  constructor(
    readonly site: "notified" | "expire-overrides" | "observed" | "stuck-release" | "notify-floors",
    readonly ref: string,
    readonly marker: string,
    readonly count: number,
    readonly budgetMs: number,
    readonly firstAt: string,
    cause: RetriesExhausted,
    readonly windowExhausted?: ExhaustedCasHistory,
  ) {
    const history =
      windowExhausted === undefined
        ? `${count} consecutive rounds`
        : `at least ${count} consecutive rounds; first observed at ${firstAt}; earlier refusals may lie beyond ` +
          `the ${windowExhausted.name} budget (${windowExhausted.journals} journals), oldest read ${windowExhausted.oldestFile}`
    super(`${ref} at ${marker}: ${site} did not land within ${budgetMs}ms (${history})`, { cause })
  }
}

/** An obsolete authority ref must be removed before this queue can judge a round. */
export class LegacyOverridePresent extends Error {
  override readonly name = "LegacyOverridePresent"

  constructor(
    readonly ref: string,
    readonly oid: string,
  ) {
    super(`legacy override ref ${ref} at ${oid} remains; @chief must verify, fold or delete it`)
  }
}

/**
 * The change-ref event publication exhausted its in-round 5xx retry budget (28793).
 *
 * Reported, not thrown past the round: the change loop's catch maps it to a HOLD
 * (exit 0 + unhealthy health doc) in ONE place, never exit 2, so a persistent
 * remote error cannot stop a supervised line. The event that would record a stuck
 * status rides the SAME atomic push that just failed, so this hold is recorded
 * locally only and the queue retries the publication on its own cadence.
 */
class ChangeRefPublicationHeld extends Error {
  override readonly name = "ChangeRefPublicationHeld"

  constructor(
    readonly branch: string,
    readonly marker: string,
    readonly ref: string,
    readonly hit: TransientPush5xx,
    options: { cause: unknown },
  ) {
    super(
      `${branch}: ${TRANSIENT_PUSH_HOLD} on the change-ref publication for ${ref} at ${marker}: ${hit.line}`,
      options,
    )
  }
}

function discardedJudgementReason(current: EventChange, error: unknown): string {
  const failed = error instanceof Error ? error.message : String(error)
  return current.ending === undefined
    ? `change advanced to ${current.status} at ${current.tip ?? "no tip"} while this round judged it: ${failed}`
    : `change ended ${current.ending.kind} at ${current.ending.id} while this round judged it: ${failed}`
}

/** Keep every diagnostic character while meeting Gitomic's single-line trailer contract (one helper, #38594). */
function trailerReason(reason: string): string {
  const written = singleLineTrailer(reason.trim())
  if (written === "") throw new Error("notification failure has no reason to retain")
  return written
}

/**
 * The half of `eventNoticeOwed` a caller can decide WITHOUT the ending event: a recorded notice settles the
 * entry, and so does a floor that calls this ending old. Everything else — the migration marker, the ending's own
 * `Time:` — lives on the ending, so a `false` here is the caller's signal to go and read for it (29729).
 */
export function noticeSettledLocally(
  eventId: string,
  notices: EventChange["notices"],
  recipient: string,
  floor: Readonly<{ notBefore: Date; present: ReadonlySet<string> }>,
): boolean {
  if (notices?.[`${eventId}:${recipient}`] !== undefined) return true
  return floor.present.has(eventId)
}

/**
 * Whether one entry is still owed a notice for an ending (27198).
 *
 * A migrated ending was already told by the old queue. A fresh ending needs its
 * own receipt, AND must clear the entry's high-water mark: an ending stamped at
 * or after `notBefore`, and not named by `present` (the ids already stamped
 * exactly at `notBefore`), is owed. `present` resolves the same-millisecond tie:
 * an ending that already existed at the mint instant is OLD, one recorded after
 * it — even in the same millisecond — is NEW.
 *
 * `noticeSettledLocally` is the part of this answer that needs no ending; the rest needs it.
 */
export function eventNoticeOwed(
  ending: Pick<Event, "id" | "props">,
  notices: EventChange["notices"],
  recipient: string,
  floor: Readonly<{ notBefore: Date; present: ReadonlySet<string> }>,
): boolean {
  if (ending.props.some(([key]) => key === "Migrated-From")) return false
  if (noticeSettledLocally(ending.id, notices, recipient, floor)) return false
  const time = ending.props.find(([key]) => key === EVENT_TRAILERS.time)?.[1]
  if (time === undefined || !Number.isFinite(Date.parse(time))) {
    throw new Error(`ending event ${ending.id} has no valid Time: to weigh against its notify floor`)
  }
  return Date.parse(time) >= floor.notBefore.getTime()
}

/**
 * What the round knows of its own queue ref without reading it again (29729, @cto a787e279): the
 * projection the round already holds, advanced by each of its own writes. `tip` is the tip the round
 * believes it is writing on — a marker keying the CAS-refused streak, never the CAS base, which Gitomic
 * takes from the live ref and re-projects on every attempt, so a rival's move is absorbed by the retry.
 *
 * These facts go STALE, and another round is what makes them stale: the round lock is a per-workdir flock, so a
 * second round on another clone or host holds a different one and can record a notice between this round's read
 * and its tell (@cto 2005254e, B1). So only the half that decides nothing on its own — `noticeSettledLocally` —
 * is decided from here; a notice this state does not already settle is re-decided on a fresh read before it is told.
 *
 * Residual, named not hidden (@cto 2005254e): `noticeSettledLocally` decides from a recorded notice and the
 * notify floor's present set only. An entry settled by anything else — a `Migrated-From` move, or a
 * `Time:` before the recipient's floor — therefore costs one fresh read every round and never tells.
 * TRIGGER: a second merged-direct recipient, because every historical entry becomes that kind the day it is
 * added. Not live today: the six observed entries each carry a `supervisor` notice, and `supervisor` is the
 * only merged-direct recipient. CURE: carry each entry's ending props from the seed — they never change
 * once written — and decide with `eventNoticeOwed` itself. The after side's `seam.noticeOwed` count is
 * the measurement that would show it.
 */
type KnownQueue = {
  tip: string
  observed: Record<string, Readonly<{ id: string; branch?: string }>>
  notices: Record<
    string,
    Readonly<{ id: string; for: string; to: string; result: "delivered" | "refused" | "failed"; reason?: string }>
  >
}

/**
 * The state a direct notice is decided on must still map this commit to the observed event it wrote (29729). A
 * round takes this on the FRESH read it makes before an owed notice's tell, never on the state it seeded from
 * (@cto 2005254e): the seed is exactly what a rival round on another workdir can leave behind, so this is how a
 * ref rewritten out from under the round stays a loud refusal instead of a skipped or doubled notice.
 */
export function observedEntryHeld(
  known: Readonly<{ observed: Readonly<Record<string, Readonly<{ id: string }>>> }>,
  commit: string,
  eventId: string,
): boolean {
  return known.observed[commit]?.id === eventId
}

type SettledNotice = Readonly<{ result: "delivered" | "refused" | "failed"; reason?: string }>

/**
 * One retry budget and one journal shape for branch and direct event notices, and #41244's one dispatch per ending:
 * every owed entry travels in a single dispatch, so the one environment (a checkout only when an entry declares
 * `tree: true`) is prepared and returned once, entries still run in declaration order, and a failed entry is retried
 * alone without re-preparing it. The timing fields name what the notify step cost, which the round journal never did.
 */
async function settleEventNotices(
  context: Readonly<{
    options: QueueRunOptions
    git: Git
    target: string
    log: QueueRunLog
    url: string
    queue: string
  }>,
  entries: NonNullable<QueueRunOptions["notify"]>,
  kind: Parameters<typeof dispatchNotifications>[1],
  record: Parameters<typeof dispatchNotifications>[2][number],
  message: Readonly<{ about: string; branch: string; head: string; id: string; text: string }>,
): Promise<Map<string, SettledNotice>> {
  const { options, git, target, log, url, queue } = context
  const settled = new Map<string, SettledNotice>()
  let pending = entries.map((entry) => entry.name)
  for (let attempt = 1; attempt <= 2 && pending.length > 0; attempt++) {
    const delivering = entries.filter((entry) => pending.includes(entry.name))
    const deliveries = await dispatchNotifications(
      {
        git,
        repo: options.repo,
        targetSha: target,
        workdir: options.workdir,
        tempRoot: options.tempRoot,
        notify: delivering,
        setup: options.setup,
        env: options.env,
        populateReference: options.populateReference,
        reportGitAuthCure: options.reportGitAuthCure,
        process: options.process,
      },
      kind,
      [record],
    )
    const answered = new Set<string>()
    for (const delivered of deliveries) {
      answered.add(delivered.name)
      log.write({
        kind: "message",
        ...message,
        says: kind,
        to: delivered.name,
        delivered: delivered.delivery === "sent",
        ...(delivered.failure === undefined ? {} : { error: delivered.failure }),
        ...(delivered.refused === undefined ? {} : { refused: delivered.refused }),
        ...(delivered.prepareMs === undefined ? {} : { prepareMs: Math.round(delivered.prepareMs) }),
        ...(delivered.entryMs === undefined ? {} : { entryMs: Math.round(delivered.entryMs) }),
        ...(delivered.returnMs === undefined ? {} : { returnMs: Math.round(delivered.returnMs) }),
      })
      if (delivered.delivery === "sent") {
        settled.set(delivered.name, { result: "delivered" })
      } else if (delivered.refused !== undefined) {
        settled.set(delivered.name, { result: "refused", reason: trailerReason(delivered.refused) })
      } else if (attempt === 2) {
        settled.set(delivered.name, {
          result: "failed",
          reason: trailerReason(delivered.failure ?? `notify ${delivered.name} gave no delivery receipt`),
        })
      } else {
        continue
      }
      pending = pending.filter((name) => name !== delivered.name)
    }
    const silent = pending.filter((name) => !answered.has(name))
    if (silent.length > 0) {
      throw new Error(
        `event queue ${url}#${queue}: ${message.branch} expected notify recipient ${silent.join(", ")}, got none`,
      )
    }
  }
  return settled
}

/**
 * The pid a round's own journal header names, which is the liveness fact the
 * runner already reads (watch-runner's `.pid`/`kill -0` test). A round that
 * died leaves the file; one still executing answers for it (#38855).
 */
function roundHeaderPid(
  workdir: string,
  run: string,
): Readonly<{ kind: "pid"; pid?: number } | { kind: "unreadable"; reason: string }> {
  const path = join(workdir, "logs", `${run}.jsonl`)
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { kind: "unreadable", reason: `round journal ${path} cannot be read: ${String(error)}` }
    }
    // Retention compresses a finished round to its `.gz` copy; a round still
    // holding a change in `merging` is never old enough to be compressed, so
    // this branch reads it only to say why it could not.
    try {
      text = readRetainedFile(path).toString("utf8")
    } catch (retainedError) {
      return { kind: "unreadable", reason: `round journal ${path} cannot be read: ${String(retainedError)}` }
    }
  }
  const first = text.split("\n", 1)[0] ?? ""
  const read = readJournalLine(first, 1)
  if (read.value === undefined) {
    return { kind: "unreadable", reason: `round journal ${path} ${read.malformed ?? "has no first record"}` }
  }
  if (read.value.kind !== "run") {
    return { kind: "unreadable", reason: `round journal ${path} opens with ${read.value.kind}, not a run header` }
  }
  const pid = read.value.pid
  return { kind: "pid", ...(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}) }
}

type PreparedEventRound = Readonly<{
  git: Git
  gitOptions: GitInvocationOptions
  hooksPath: string
  log: QueueRunLog
  selected: GitRunner
  url: string
}>

/**
 * #41727 (@cto 8da0b29e): set by a round that merged and left nothing waiting. It lists the queue afresh after the
 * round, and hands on an idle reading only when that listing shows nothing this round did not know.
 */
type AfterWork = {
  check?: () => Promise<IdleRound | undefined>
  /**
   * #42230 (@cto 239efcf4): the round's archive, run after its merge and judge writes so no merge waits on it. Given a
   * reason (hh #43238), it moves nothing and records the deferral instead.
   */
  archive?: (deferred?: string) => Promise<void>
}

/** hh #43238 (@cto 34da7a73): how long the archive may owe a chain before a deferral says so as a warning. */
const ARCHIVE_STARVED_AFTER_MS = 24 * 3_600_000
/** ...and how often that warning is repeated while it stands. */
const ARCHIVE_STARVED_EVERY_MS = 3_600_000

/**
 * hh #43238: each queue's deferrals since its archive last ran in this process (the service runs its rounds
 * in-process), so the warning can count rounds and say itself once an hour. A restart starts the count again; the
 * "since" survives it, because it comes from the chains themselves. A by-hand scoped `yrd merge` is its own process:
 * its count starts empty, so past the 24 h it says the warning once per run (@cto accepted, 12-09).
 */
const archiveDeferrals = new Map<string, Readonly<{ rounds: number; warnedAt?: number }>>()

/**
 * hh #43238 (@cto 34da7a73): the record of one deferred archive. A busy line could defer it for ever while the
 * backlog grows, so once the oldest chain the archive owes has been owed for {@link ARCHIVE_STARVED_AFTER_MS} it is a
 * warning, once per {@link ARCHIVE_STARVED_EVERY_MS}: "archive deferred since <ISO>, N rounds; backlog M". The since
 * is that chain's ending plus the archive's minimum age, from the round's own reading; M is the round's eligible
 * count. Neither costs a read.
 */
function archiveDeferral(key: string, reason: string, owed: RoundArchive, at: Date): LogWrite {
  const held = archiveDeferrals.get(key)
  const rounds = (held?.rounds ?? 0) + 1
  const oldest = owed.moves[0]?.candidate
  const owedForMs = oldest === undefined ? undefined : oldest.ageMs - ARCHIVE_MIN_AGE_DAYS * 86_400_000
  const since = owedForMs === undefined ? undefined : new Date(at.getTime() - owedForMs).toISOString()
  const starved =
    owedForMs !== undefined &&
    owedForMs > ARCHIVE_STARVED_AFTER_MS &&
    (held?.warnedAt === undefined || at.getTime() - held.warnedAt >= ARCHIVE_STARVED_EVERY_MS)
  const warnedAt = starved ? at.getTime() : held?.warnedAt
  archiveDeferrals.set(key, { rounds, ...(warnedAt === undefined ? {} : { warnedAt }) })
  const record = {
    subject: "round-archive-deferred",
    reason,
    rounds,
    eligible: owed.eligible,
    ...(since === undefined ? {} : { since }),
  }
  return starved
    ? {
        kind: "warning",
        ...record,
        message: `archive deferred since ${since}, ${String(rounds)} rounds; backlog ${String(owed.eligible)}`,
      }
    : { kind: "observation", ...record }
}

export async function eventQueueRun(options: QueueRunOptions, prepared: PreparedEventRound): Promise<QueueRunOutcome> {
  const afterWork: AfterWork = {}
  const outcome = await eventQueueRound(options, prepared, afterWork)
  // Before the idle check: that check lists the queue afresh, so the archive's moves are in the reading it hands on.
  if (afterWork.archive !== undefined && outcome.exitCode !== 2) {
    // hh #43238 (@cto 99101295, 0a4fcd77): the archive is housekeeping, and the round lock is held until this returns.
    // It runs only in a round that leaves nothing waiting on an unpaused line, judged from the round's own reading with
    // no read of its own; a waiting change or a pause defers it to the next such round, whose selection finds the same
    // chains. On hh-dev one archive publish took ~80 s (500 chains), and `yrd merge` on a paused line waited it out.
    if (roundHousekeepingMayRun(outcome)) await afterWork.archive()
    else {
      await afterWork.archive(
        outcome.stopped !== undefined
          ? `the ${outcome.stopped.ring} ring stopped this round`
          : outcome.waiting === undefined
            ? "this round read only its own change"
            : outcome.exitCode !== 0
              ? `this round exited ${String(outcome.exitCode)}`
              : `${String(outcome.waiting.length)} change(s) wait`,
      )
    }
  }
  if (outcome.idle !== undefined || afterWork.check === undefined) return outcome
  const idle = await afterWork.check()
  return idle === undefined ? outcome : { ...outcome, idle }
}

/** The changes ref of a listed ref, or undefined for every other ref. */
function listedChangeBranch(ref: string, changesPrefix: string): string | undefined {
  return ref.startsWith(changesPrefix) ? ref.slice(changesPrefix.length) : undefined
}

/**
 * #41727 (@cto 8da0b29e, (c)): what moved between two idle fingerprints, one `<ref> added|removed|moved` per ref, so
 * a round that runs because "the opening listing moved" names what moved.
 */
export function fingerprintMoves(before: string, after: string): string[] {
  const parse = (text: string): Map<string, string> =>
    new Map(
      text
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => {
          const at = line.lastIndexOf(" ")
          return [line.slice(0, at), line.slice(at + 1)] as const
        }),
    )
  const was = parse(before)
  const now = parse(after)
  const moves: string[] = []
  for (const [ref, oid] of now) {
    const prior = was.get(ref)
    if (prior === undefined) moves.push(`${ref} added`)
    else if (prior !== oid) moves.push(`${ref} moved`)
  }
  for (const ref of was.keys()) if (!now.has(ref)) moves.push(`${ref} removed`)
  return moves.sort()
}

async function readRoundOpeningChains(
  store: QueueLocation,
  queue: string,
  also: AlsoRead,
  listed: ReadonlyMap<string, string> | undefined,
  timing: { fetchMs?: number; walkMs?: number },
) {
  const backend = store.backend
  const fetchRefs = backend.fetchRefs?.bind(backend)
  if (fetchRefs === undefined) throw new TypeError("remote event reading requires a fetch-capable backend")
  let fetchMs = 0
  let acquiredAt: number | undefined
  const openingStore = {
    ...store,
    backend: {
      ...backend,
      fetchRefs: async (...args: Parameters<typeof fetchRefs>) => {
        const start = performance.now()
        try {
          const tips = await fetchRefs(...args)
          acquiredAt = performance.now()
          return tips
        } finally {
          fetchMs += performance.now() - start
        }
      },
    },
  }
  const chains = await listChangeHistories(openingStore, queue, {
    branches: "all",
    hotOnly: true,
    also,
    ...(listed === undefined ? {} : { listed }),
  })
  // The last successful fetch leaves the tips in the local store. Queue ops are read after this walk.
  if (acquiredAt !== undefined) {
    timing.fetchMs = Math.round(fetchMs)
    timing.walkMs = Math.round(performance.now() - acquiredAt)
  }
  return chains
}

async function eventQueueRound(
  options: QueueRunOptions,
  prepared: PreparedEventRound,
  afterWork: AfterWork,
): Promise<QueueRunOutcome> {
  assertPlainEventQueueRun(options, options)
  const queue = options.target.branch
  /** #43240: `yrd merge <branch>`, the one round a line stop does not hold (@cto 9043a868). */
  const namedRound = options.foreground === true && options.only !== undefined
  // #42942 (8de2c40b part 2): every queue read the round makes brings the run index along (heldRunIndexRead), so the
  // round's one numbered append stages on the index and queue tips it already holds and makes no read of its own.
  // The round keeps ONE store object, wrapped once here: a queue projection remembers the backend it was read through
  // and assertQueueLocation refuses a later read through another.
  const indexed = heldRunIndexRead(
    {
      ...createEventStore(
        options.repo,
        options.target.remote,
        options.selection ?? selectionFor(prepared.selected),
        prepared.selected.backend,
      ),
      retryBudgetMs: options.retryBudgetMs ?? DEFAULT_QUEUE_RUN_RETRY_BUDGET_MS,
    },
    queue,
  )
  const store = indexed.store
  const { git, gitOptions, hooksPath, log, selected, url } = prepared
  /**
   * One `remote` row for a remote call the round makes outside a timed step (queue-30s phase 0(d)): the calling
   * line's site, when it began and how long it took, `threw` when it ended by throwing. Timed here, at Yrd's own
   * call, so it holds for every transport: the closing `remote-calls` row counts ssh children from git's trace
   * and reads 0 on an HTTPS remote, where each call waits seconds on a credential helper that no row named.
   */
  type RemoteTiming = Readonly<{ branch?: string; fetchMs?: number; walkMs?: number }>
  const timedRemote = async <T>(site: string, work: () => T | Promise<T>, about: RemoteTiming = {}): Promise<T> => {
    const start = new Date().toISOString()
    const began = performance.now()
    const ended = (threw: boolean): void => {
      const ms = Math.round(performance.now() - began)
      log.write({ kind: "remote", site, ...about, start, ms, ...(threw ? { threw: true } : {}) })
    }
    try {
      const value = await work()
      ended(false)
      return value
    } catch (error) {
      ended(true)
      throw error
    }
  }
  /** Label a remote call with its site and time it, unless a step already names and times it. */
  const withRemoteSeam = <T>(site: string, work: () => T | Promise<T>, about?: RemoteTiming): Promise<T> =>
    remoteSeam() === undefined
      ? timedRemote(site, () => labelRemoteSeam(site, work), about)
      : Promise.resolve(labelRemoteSeam(site, work))
  /** The gap filler of remote-calls.ts, timed: a step's own name and timing win wherever one is current. */
  const withRemoteSeamGap = <T>(site: string, work: () => T | Promise<T>): Promise<T> =>
    remoteSeam() === undefined ? timedRemote(site, () => labelRemoteSeam(site, work)) : Promise.resolve(work())
  const plumbing = {
    ...options.plumbing,
    journal: (record: Parameters<QueueRunLog["write"]>[0]) => {
      log.write(record)
      options.plumbing?.journal?.(record)
    },
  }
  // #28503 slice 2: one warm check tree per (repository, ref, role) for the whole
  // queue, instead of one made and torn down per phase and per change.
  const pool = new WorktreePool({
    reportGitAuthCure: options.reportGitAuthCure,
    workdir: options.workdir,
    ref: queue,
    repo: options.repo,
    git,
    hooksPath,
    process: options.process,
    env: options.env,
    selection: options.selection,
    gitOptions,
    populateReference: options.populateReference,
    plumbing,
  })
  const runIdentity = { id: log.id, startedAt: new Date().toISOString(), host: hostname(), actor: "yrd" }
  const writeStuck = (
    branch: string,
    head: string,
    cause: Readonly<{ code: string; subject: string; via: string; next: string; saw?: string }>,
  ): void => {
    const incident: Incident = {
      code: cause.code,
      subject: cause.subject.replace(/\s+/gu, " ").trim(),
      via: `${cause.via} in yrd queue ${queue} [${log.id}]`,
      evidence: log.path,
      next: `${cause.next}; ${stuckCures(branch)}`,
    }
    incidentTrailers(incident)
    log.write({
      kind: "change",
      branch,
      head,
      decision: "stuck",
      reason: incident.subject,
      ...incident,
      ...(cause.saw === undefined ? {} : { saw: cause.saw }),
    })
  }
  const runTransaction = async <T>(
    site: QueueRunEventRetryExhausted["site"],
    marker: string,
    operation: () => Promise<T>,
    runnerMarkerAt?: Date,
  ): Promise<T> => {
    try {
      // The transaction's own site names this store write where no step is current (29697, @cto R2): a gap
      // filler, so a step's label still wins wherever one is set and what stays unnamed stays measured.
      return await withRemoteSeamGap(site, operation)
    } catch (error) {
      if (!(error instanceof RetriesExhausted)) throw error
      const ref = queueRef(queue)
      // Only an event this runner wrote shares the journal clock. A queue tip
      // from another writer has no safe Time: bound, so scan a named file budget.
      const prior = recentCasRefusalStreak(
        dirname(log.path),
        ref,
        marker,
        runnerMarkerAt ?? new Date(0),
        runnerMarkerAt === undefined
          ? { name: CAS_HISTORY_BUDGET_NAME, journals: CAS_HISTORY_JOURNAL_BUDGET }
          : undefined,
      )
      const count = prior.count + 1
      const written = log.write({
        kind: "warning",
        subject: "cas-refused",
        site,
        ref,
        marker,
        count,
        budgetMs: error.budgetMs,
        ...(prior.windowExhausted === undefined
          ? {}
          : {
              windowExhausted: prior.windowExhausted.oldestFile,
              windowBudget: prior.windowExhausted.name,
              windowBudgetJournals: prior.windowExhausted.journals,
            }),
        reason:
          `${ref} at ${marker}: ${site} made no progress within its ${error.budgetMs}ms CAS retry budget; the next service interval retries` +
          (prior.windowExhausted === undefined
            ? ""
            : `; ${prior.windowExhausted.name} budget (${prior.windowExhausted.journals} journals) exhausted at ` +
              `${prior.windowExhausted.oldestFile}; count is at least ${String(count)}`),
      })
      const firstAt = prior.firstAt ?? written.at
      throw new QueueRunEventRetryExhausted(
        site,
        ref,
        marker,
        count,
        error.budgetMs,
        firstAt,
        error,
        prior.windowExhausted,
      )
    }
  }
  const owned = new Set<string>()
  let runNumber: number | undefined
  // The exact event (and the run number it consumed) staged by an append through
  // the funnel. The landed probe reads it to tell "the push landed anyway" from
  // "a rival moved the ref" without re-staging (28793, @cto).
  type StagedEvent = Readonly<{ oid: string; number?: number; events?: readonly string[] }>
  type StagedMerge = StagedEvent & Readonly<{ queueTip: string }>
  const recordRunNumber = (number: number): void => {
    if (runNumber !== undefined) throw new Error(`${runIndexRef(queue)}: run ${log.id} was numbered twice`)
    runNumber = number
    log.write({ kind: "run-number", number, queue, ref: runIndexRef(queue) })
  }
  /**
   * #42942: one `remote-split` row per numbered append, splitting its wait into the remote reads it made (the queue
   * and run-index read), the local staging up to the prepared callback, and the push after it. `prepares` above 1
   * means a lease refusal retried the whole append; that retry's read and staging fall inside `pushMs`. `local`
   * names the backend calls inside the staging as "method:ms:calls", slowest first.
   */
  const numberedSplit = (site: string) => {
    const began = performance.now()
    let readMs = 0
    let reads = 0
    let prepares = 0
    let stagedAt: number | undefined
    const local: Record<string, { ms: number; calls: number }> = {}
    return {
      // A fresh backend object per call is safe here: the append path passes no knownQueue, so assertQueueLocation
      // (events.ts) never compares this backend's identity, and HeldChain keeps no backend (@dev/5 6901f196).
      store: (location: QueueLocation): QueueLocation => {
        const fetchRefs = location.backend.fetchRefs
        if (fetchRefs === undefined) return location
        const timedFetch: typeof fetchRefs = async (...call) => {
          const start = performance.now()
          try {
            return await fetchRefs.apply(location.backend, call)
          } finally {
            if (stagedAt === undefined) {
              readMs += performance.now() - start
              reads++
            }
          }
        }
        // #42942 slice 3: every other backend call before the prepared callback is local work inside stageMs (ref and
        // history reads, tree and blob reads, object and commit writes); time each by its method name. publish is the
        // push itself and stays out.
        // A method that returns no promise (readHistoryEdges' async iterable) is passed through untimed.
        const backend: Record<string, unknown> = { ...location.backend, fetchRefs: timedFetch }
        for (const [name, method] of Object.entries(location.backend)) {
          if (typeof method !== "function" || name === "fetchRefs" || name === "publish") continue
          backend[name] = (...call: unknown[]): unknown => {
            const start = performance.now()
            const result = (method as (...args: unknown[]) => unknown).apply(location.backend, call)
            if (!(result instanceof Promise)) return result
            return result.finally(() => {
              if (stagedAt !== undefined) return
              const spent = (local[name] ??= { ms: 0, calls: 0 })
              spent.ms += performance.now() - start
              spent.calls++
            })
          }
        }
        return { ...location, backend: backend as unknown as QueueLocation["backend"] }
      },
      staged:
        <Args extends readonly unknown[]>(callback: (...staged: Args) => void) =>
        (...staged: Args): void => {
          prepares++
          stagedAt ??= performance.now()
          callback(...staged)
        },
      timed: async <T>(work: () => Promise<T>): Promise<T> => {
        let threw = false
        try {
          return await work()
        } catch (error) {
          threw = true
          throw error
        } finally {
          const ended = performance.now()
          const prepared = stagedAt ?? ended
          log.write({
            kind: "remote-split",
            site,
            readMs: Math.round(readMs),
            reads,
            stageMs: Math.round(prepared - began - readMs),
            pushMs: Math.round(ended - prepared),
            // One "method:ms:calls" entry per backend method, slowest first. Summed per method, so calls made in
            // parallel can add up past stageMs; stageMs less their sum is the in-process work (decisions, parsing)
            // when they ran one after another.
            local: Object.entries(local)
              .sort(([, a], [, b]) => b.ms - a.ms)
              .map(([name, spent]) => `${name}:${Math.round(spent.ms)}:${spent.calls}`),
            prepares,
            ...(threw ? { threw: true } : {}),
          })
        }
      },
    }
  }
  const appendOwnedChangeOnce = async (
    prepared: (staged: StagedEvent) => void,
    site: string,
    then: readonly ChangeWrite[],
    ...args: Parameters<typeof appendChangeEvent>
  ): Promise<StagedEvent> => {
    // Early failures can precede checking, whose marker normally carries Run.
    // Preserve their actual round identity without changing other decisions.
    const write = args[4].type === "failed" && args[4].run === undefined ? { ...args[4], run: log.id } : args[4]
    const onPrepared = (oid: string, number?: number): void => {
      prepared({ oid, ...(number === undefined ? {} : { number }) })
    }
    // The site is the name of the line that decided this append (29697, @cto R2), handed in by the caller like
    // runTransaction's site. A name written here would label all twenty-one of those lines at once, and a line
    // added later would be labelled without anyone choosing it.
    if (then.length > 0) {
      // #42228: the pair is one leased push; the head is its last event and every id is the round's own.
      const writes = [write, ...then] as const
      const onStaged = (oid: string, number?: number, events?: readonly string[]): void => {
        prepared({ oid, ...(number === undefined ? {} : { number }), ...(events === undefined ? {} : { events }) })
      }
      if (runNumber !== undefined) {
        const events = await withRemoteSeamGap(site, () =>
          appendChangeEvents(args[0], args[1], args[2], args[3], writes, onStaged, roundChains),
        )
        return { oid: events.at(-1)!, events }
      }
      const split = numberedSplit(site)
      const numbered = await split.timed(() =>
        withRemoteSeamGap(site, () =>
          appendNumberedChangeEvents(
            split.store(args[0]),
            args[1],
            args[2],
            args[3],
            writes,
            runIdentity,
            split.staged(onStaged),
            roundChains,
          ),
        ),
      )
      recordRunNumber(numbered.number)
      roundHeld.numbered = true
      return { oid: numbered.events.at(-1)!, events: numbered.events, number: numbered.number }
    }
    if (runNumber !== undefined) {
      return {
        oid: await withRemoteSeamGap(site, () =>
          appendChangeEvent(args[0], args[1], args[2], args[3], write, onPrepared, roundChains),
        ),
      }
    }
    const split = numberedSplit(site)
    const written = await split.timed(() =>
      withRemoteSeamGap(site, () =>
        appendNumberedChangeEvent(
          split.store(args[0]),
          args[1],
          args[2],
          args[3],
          write,
          runIdentity,
          split.staged(onPrepared),
          roundChains,
        ),
      ),
    )
    recordRunNumber(written.number)
    roundHeld.numbered = true
    return { oid: written.event, number: written.number }
  }
  // A GitHub 5xx on the change-ref push (refs/yrd/<queue>/changes/<branch>) is a
  // transient remote error, not a judgement (28793). The merge publication has been
  // retried in-round since 27995, but this append — the event that moves the change
  // ref on submit, verifying, checking and every ending, and the queue and run-index
  // refs riding in the same atomic push — was bare: one 5xx threw out of the round,
  // the round could not judge, and the service exited 2, which is off Hab's relaunch
  // allowlist, so the line stopped with nothing relaunching it. Retry it the same
  // way, bounded, counting each attempt into the round log; an unrecognized refusal
  // and a 4xx still propagate on the first attempt. A 500 that ARRIVED AFTER the push
  // landed is not a failure at all: the landed probe reads the remote and returns the
  // staged event, so the retry neither fails the lease nor appends a second event.
  // Exhaustion is a HOLD, mapped once in the change loop's catch, never exit 2.
  const appendOwnedChange = async (site: string, ...args: Parameters<typeof appendChangeEvent>): Promise<string> =>
    (await appendOwnedChanges(site, [], ...args)).at(-1)!
  /** #42228: `then` rides the same leased push as the event in `args`; returns every written id, oldest first. */
  const appendOwnedChanges = async (
    site: string,
    then: readonly ChangeWrite[],
    ...args: Parameters<typeof appendChangeEvent>
  ): Promise<readonly string[]> => {
    changeRefWrittenThisRound = true
    const [, evQueue, evBranch, evMarker] = args
    const ref = changesRef(evQueue, evBranch)
    let staged: StagedEvent
    try {
      staged = await publishWithTransientRetry<StagedEvent>(
        (prepared) => appendOwnedChangeOnce(prepared, site, then, ...args),
        {
          repository: options.target.remote,
          ref,
          note: (attempt: TransientPushAttempt, probeError?: string): void => {
            log.write({
              kind: "warning",
              subject: "transient-push-5xx",
              branch: evBranch,
              ref,
              marker: evMarker,
              attempt: attempt.attempt,
              requestId: attempt.requestId,
              line: attempt.line,
              repository: attempt.repository,
              ...(probeError === undefined ? {} : { probeError }),
            })
          },
          landed: async (candidate): Promise<StagedEvent | undefined> => {
            // The probe names itself, on its caller's line (29697, @cto R2). A step that already names this
            // publication still wins: a gap name never overwrites one.
            const remote = await withRemoteSeamGap("changeLandedProbe", () =>
              readRemoteCommit(git, options.target.remote, ref),
            )
            if (remote === undefined || remote !== candidate.oid) return undefined
            if (runNumber === undefined && candidate.number !== undefined) {
              recordRunNumber(candidate.number)
            }
            return candidate
          },
        },
      )
    } catch (error) {
      const hit = transientPush5xxOf(error)
      if (hit !== undefined) throw new ChangeRefPublicationHeld(evBranch, evMarker, ref, hit, { cause: error })
      throw error
    }
    // The landed probe can return a staged event without re-running the append,
    // so name it here too: a later reconcile in this round reads `owned`.
    const written = staged.events ?? [staged.oid]
    for (const oid of written) owned.add(oid)
    return written
  }
  const appendOwnedMergeOnce = async (
    prepared: (staged: StagedMerge) => void,
    branch: string,
    selectedTip: string,
    request: Parameters<typeof publishedMergeDecision>[4],
  ): Promise<StagedMerge> => {
    const written = await publishedMergeDecision(
      store,
      queue,
      branch,
      selectedTip,
      request,
      (oid, number, queueTip) => prepared({ oid, number, queueTip }),
      runNumber === undefined ? runIdentity : undefined,
    )
    if (written.number !== undefined) recordRunNumber(written.number)
    // The merged event is this round's own append too: the notice's status read finds the chain still held (2C).
    roundChains.chains.set(branch, written.chain)
    return { oid: written.event, number: written.number, queueTip: written.queueTip }
  }
  const rivalOrThrow = async (
    branch: string,
    selectedTip: string,
    current: EventChange,
    error: unknown,
  ): Promise<EventChange> => {
    if (error instanceof PublicationRejected) throw error
    if (current.tip === selectedTip) throw error
    if (current.tip === undefined) {
      throw new Error(`event queue ${url}#${queue}: publication-unknown for ${branch}: current chain has no tip`, {
        cause: error,
      })
    }
    let latest = current
    let history: readonly Event[]
    try {
      history = await readHistory(branch, current.tip, "rivalHistory")
    } catch (readError) {
      const ref = changesRef(queue, branch)
      if (!(readError instanceof Conflict) || readError.refs.length !== 1 || readError.refs[0] !== ref) {
        throw readError
      }
      // A rival may advance again between our status and its selected history.
      // Re-read once inside this round; a second move is still a loud error.
      latest = await readChange(branch, "rivalStatus")
      if (latest.tip === undefined || latest.tip === current.tip) throw readError
      log.write({
        kind: "warning",
        subject: "change-ref-moved-during-history-read",
        branch,
        ref,
        expected: current.tip,
        actual: latest.tip,
        reason: readError.message,
      })
      history = await readHistory(branch, latest.tip, "rivalHistory")
    }
    const at = history.findIndex((event) => event.id === selectedTip)
    const successor = at < 0 ? undefined : history[at + 1]?.id
    if (successor !== undefined && owned.has(successor)) throw error
    if (successor !== undefined && error instanceof Conflict) return latest
    throw new Error(
      `event queue ${url}#${queue}: publication-unknown for ${branch} after ${selectedTip}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  log.write({ kind: "queue", queue: queueName(options.target, url) })
  const prefix = queueRefPrefix(queue)
  // Defined before its first use, below. It carries no name (29697, @cto R2): the name belongs on the caller's
  // line, because a name written here would attribute every caller of it at once.
  const refsList = (ref: string) => listRefs(ref, store)
  // ONE listing opens the round (queue-30s phase 0(g), @cto 2cba9878). It was three: the queue's refs, the target,
  // and later every branch head, each its own remote call and its own wait on the credential helper. The three
  // answers are slices of this one advertisement. Every read that guards a write, confirms a deletion or follows
  // a lost lease stays live below; only inventory reads take the listing.
  const listedAtOpen = await withRemoteSeamGap("roundListing", () => refsList("refs/"))
  // Set by the round's first append to a change chain: from then on the opening listing no longer describes them.
  let changeRefWrittenThisRound = false
  // 41283 slice 2B: what this round holds of the chains it writes, so an append is one leased push (see RoundChains).
  const roundHeld: { queueTip: string | undefined; numbered: boolean } = { queueTip: undefined, numbered: false }
  // The index tip the round's latest queue read fetched; once the round's one numbered append has written, none.
  const roundChains: RoundChains = {
    queueTip: () => roundHeld.queueTip,
    chains: new Map(),
    runIndexTip: () => (roundHeld.numbered ? undefined : indexed.tip()),
  }
  const listedUnder = (under: string): Map<string, string> =>
    new Map([...listedAtOpen].filter(([ref]) => ref.startsWith(under)))
  const advertised = listedUnder(prefix)
  const legacyRef = `${prefix}/override`
  const legacyOid = advertised.get(legacyRef)
  if (legacyOid !== undefined) throw new LegacyOverridePresent(legacyRef, legacyOid)
  const targetRef = `refs/heads/${queue}`
  const target = listedAtOpen.get(targetRef)
  if (target === undefined) throw new Error(`event queue ${url}#${queue}: missing target ${targetRef}`)
  if (target !== options.targetSha) {
    throw new Error(
      `event queue ${url}#${queue}: target moved from ${options.targetSha} to ${target}; start a new round`,
    )
  }
  // #41727: what a listing says about the queue: the target and every ref the queue owns, live or archived, less
  // the runner ref, which the service rewrites around every round, and the run index, which moves only with a change.
  const fingerprintOf = (listing: ReadonlyMap<string, string>, targetOid: string): string =>
    [
      `${targetRef} ${targetOid}`,
      ...[...listing]
        .filter(
          ([ref]) =>
            (ref.startsWith(`${prefix}/`) || ref.startsWith(archivedChangesPrefix(queue))) &&
            ref !== runnerRef(queue) &&
            ref !== runIndexRef(queue),
        )
        .map(([ref, oid]) => `${ref} ${oid}`)
        .sort(),
    ].join("\n")
  const idleFingerprint = fingerprintOf(listedAtOpen, target)
  /** THE LINE's journal row (25669): one writer for the full round and the round #41727 ends after its listing. */
  const journalLine = (line: RoundLine): void => {
    log.write({
      kind: "observation",
      subject: "line",
      waiting: line.waiting,
      ...(line.oldest === undefined ? {} : { oldestBranch: line.oldest.branch, oldestOpenedAt: line.oldest.openedAt }),
      ...(line.lastJudgedAt === undefined ? {} : { lastJudgedAt: line.lastJudgedAt }),
    })
  }
  /** #41727: the override table and the full-read round an empty outcome hands on; set where the round reads them. */
  const idleRead: { overrides?: OverrideTable; run?: string } = {}
  const observation = await selected.observe({
    version: 1,
    root: { remote: url, targetRef, targetOid: target },
    checked: [],
    fence: { prefixes: [`${prefix}/`], refs: [...advertised].map(([ref, oid]) => ({ ref, oid })) },
  })
  log.write({
    kind: "observation",
    contract: observation.contract,
    message: observation.message,
    ...(observation.contract === "native" ? {} : { outcome: observation.outcome }),
  })
  let directMerges: readonly string[] = []
  const deferredChanges: string[] = []
  const heldChanges: string[] = []
  /** The line as this round read it (25669), stated on every outcome once the line is read. */
  const read: { line?: RoundLine } = {}
  const branches: string[] = []
  /**
   * `timedStep` under the round's remote seam: the step's own name labels every remote call it starts, so the
   * round's `remote-calls` row answers "who" and not only "how much" (29697 row 1). The seam rides the async
   * scope, so a git-super child started inside the step inherits it (git.ts `seamEnvironment`).
   */
  const seamStep = <T>(
    about: Readonly<
      { name: string; phase: string } & ({ branch: string; head: string } | { target: string; base: string })
    >,
    work: () => Promise<T>,
  ): Promise<T> => timedStep(log, about, () => labelRemoteSeam(about.name, work))
  /**
   * The round's own store reads (29697, @cto R2), each taking the site name of the line that asks for it, like
   * runTransaction's site. The name is never written here: a name on this line would cover every caller at once,
   * so a read added later would be labelled without anyone choosing it. `site` may be left off where a step that
   * already names the read wraps the call, and a read nothing names stays in the unattributed row.
   */
  const readChange = (branch: string, site?: string) =>
    site === undefined
      ? readStatus(store, queue, branch)
      : withRemoteSeamGap(site, () => readStatus(store, queue, branch))
  // queue-30s slice 2C (41283): the status read before a publication and before a notice was the queue read and a
  // fetch of the whole chain, 4 to 16 s each on the live queue, for a chain this round wrote last and still holds.
  // One listing of the chain's ref answers the only question the read is there for, "is the chain still where this
  // round left it". Equal tips: the held chain IS the remote chain, and its projection is the status. Any other
  // answer drops the held chain and reads afresh, exactly as before.
  const readHeldChange = async (branch: string, site: string): Promise<EventChange> => {
    const chain = roundChains.chains.get(branch)
    const tip = chain?.events.at(-1)?.id
    if (chain !== undefined && tip !== undefined && chain.ref === changesRef(queue, branch)) {
      const remote = (await withRemoteSeamGap(site, () => refsList(chain.ref))).get(chain.ref)
      if (remote === tip) return project(chain.events, chain.ref, store.repo)
      roundChains.chains.delete(branch)
    }
    return readChange(branch, site)
  }
  /**
   * #41727 (@cto c87c2223): the notify drain appends a `notified` receipt to a merged change's chain after the round
   * that merged it, and a submit moves that same ref, so the listing alone cannot tell them apart. The chain's own
   * history can: walk each moved change ref back from its listed tip, at most RECEIPT_WALK_LIMIT events, and accept
   * the move only when every event above the idle reading's tip is a receipt. Anything else, an added or removed ref,
   * a ref outside the change chains, an old tip the walk does not reach, or a tip that moved again, runs the round.
   */
  const onlyReceiptsMoved = async (
    before: string,
    moves: readonly string[],
  ): Promise<Readonly<{ refs: readonly string[] }> | Readonly<{ why: string }>> => {
    const was = new Map(
      before
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => [line.slice(0, line.lastIndexOf(" ")), line.slice(line.lastIndexOf(" ") + 1)] as const),
    )
    const changesPrefix = `${prefix}/changes/`
    const refs: string[] = []
    for (const move of moves) {
      const ref = move.slice(0, move.lastIndexOf(" "))
      const listed = listedAtOpen.get(ref)
      const from = was.get(ref)
      if (!move.endsWith(" moved") || !ref.startsWith(changesPrefix) || listed === undefined || from === undefined) {
        return { why: move }
      }
      const chain = await openEvents({ ...store, ref })
      const events = await withRemoteSeamGap("roundReceiptWalk", () => readEventsAbove(chain, from, RECEIPT_WALK_LIMIT))
      if (events[0]?.id !== listed) return { why: `${ref} moved again while it was read` }
      if (events.at(-1)?.parent !== from) {
        return { why: `${ref}: ${from} is not within ${String(RECEIPT_WALK_LIMIT)} events below ${listed}` }
      }
      const other = events.find((event) => event.type !== "notified")
      if (other !== undefined) return { why: `${ref}: a ${other.type} event moved it` }
      refs.push(ref)
    }
    return { refs }
  }
  const readHistory = (branch: string, tip: string, site: string) =>
    withRemoteSeamGap(site, () => readChangeEvents(store, queue, branch, tip))
  const readOps = (site?: string) =>
    site === undefined
      ? readEventOps(store, git, queue, target)
      : withRemoteSeamGap(site, () => readEventOps(store, git, queue, target))
  const deleteMergedBranch = async (branch: string, head?: string): Promise<void> => {
    if (head === undefined) {
      log.write({ branch, kind: "branch-kept", saw: "unread", reason: "no submitted commit recorded" })
      branches.push(`kept ${branch}: no submitted commit recorded`)
      return
    }
    const ref = `refs/heads/${branch}`
    try {
      const publishMergedBranch = store.backend.publish
      if (publishMergedBranch === undefined) {
        throw new Error("Gitomic backend lacks publish for merged branch deletion")
      }
      await withRemoteSeam("retire", () =>
        publishMergedBranch.call(store.backend, store.repo, [{ ref, expect: head, oid: null }], options.target.remote),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      let saw: string
      try {
        saw = (await withRemoteSeam("retire", () => readRemoteCommit(git, options.target.remote, ref))) ?? "absent"
      } catch (readError) {
        saw = `unread (${readError instanceof Error ? readError.message : String(readError)})`
      }
      const why =
        saw === "absent"
          ? "already gone"
          : saw === head
            ? `the delete failed: ${message}`
            : saw.startsWith("unread")
              ? `the delete failed and its branch is ${saw}: ${message}`
              : `moved to ${saw.slice(0, 12)}`
      log.write({ branch, head, kind: "branch-kept", saw, ...(saw === "absent" ? {} : { error: message }) })
      branches.push(`kept ${branch} (merged at ${head.slice(0, 12)}): ${why}`)
      return
    }
    log.write({ branch, head, kind: "branch-deleted" })
    branches.push(`deleted ${branch} at ${head.slice(0, 12)}, merged`)
  }

  /**
   * Settles a change whose `merging` round died (#38855, @cto 4b259503). A round
   * that dies between its `merging` event and its landing leaves the change owned
   * by nothing: no later round re-picks it, and it is counted in line around it.
   * This runs under the lock every round already holds, before the round picks
   * anything, and reuses the runner's own liveness fact (the journal header's pid,
   * `kill -0`); it adds no timer, watcher or state. The settle is evidence, never
   * age: the candidate's ancestry against the target decides merged or re-queued.
   * A check that cannot be read leaves the change exactly where it is, and names
   * itself, so nothing is retried silently.
   */
  const checkGroupDir = join(options.workdir, "check-groups")
  const checkGroupRecord = (labels: Readonly<Record<string, string>>): ProcessGroupRecordRequest => ({
    dir: checkGroupDir,
    labels,
  })
  const stopOrphanedCheckGroups = async (): Promise<void> => {
    const outcome = await sweepOrphanedProcessGroups(checkGroupDir)
    const fields = (row: GroupSweepRow) => ({
      pgid: row.pgid,
      branch: row.labels.branch ?? "unknown",
      head: row.labels.head ?? "unknown",
      round: row.labels.round ?? "unknown",
      phase: row.labels.phase ?? "unknown",
      check: row.labels.check ?? "unknown",
      reason: row.reason,
    })
    for (const row of outcome.signalled) {
      log.write({ kind: "orphan", subject: "check-group", decision: "stopped", signal: row.signal, ...fields(row) })
    }
    for (const row of outcome.dropped) {
      log.write({ kind: "orphan", subject: "check-group", decision: "retired", ...fields(row) })
    }
    // A live runner's own check is the expected case; every other kept record is unproven and named.
    for (const row of outcome.kept) {
      if (row.reason.endsWith("is still running")) continue
      log.write({ kind: "warning", subject: "orphan-check-group-unproven", ...fields(row) })
    }
    for (const row of outcome.unreadable) {
      log.write({ kind: "warning", subject: "orphan-check-group-unreadable", path: row.path, reason: row.reason })
    }
  }
  const settleOrphanedMerging = async (changes: Map<string, EventChange>): Promise<void> => {
    const unreadable = (branch: string, run: string | undefined, why: string): void => {
      log.write({ kind: "warning", subject: "orphan-check-unreadable", branch, round: run ?? "none", reason: why })
    }
    // A snapshot: the loop sets entries of the map it walks.
    for (const [branch, change] of Array.from(changes)) {
      if (change.status !== "merging") continue
      const run = change.run
      if (run === undefined) {
        unreadable(branch, undefined, "orphan check unreadable: the merging change records no round")
        continue
      }
      const header = roundHeaderPid(options.workdir, run)
      if (header.kind === "unreadable") {
        unreadable(branch, run, `orphan check unreadable: ${header.reason}`)
        continue
      }
      if (header.pid === undefined) {
        unreadable(branch, run, "orphan check unreadable: the round's header names no pid")
        continue
      }
      if (pidPresence(header.pid) === "present") continue
      const commit = change.commit
      const tip = change.tip
      const candidate = change.candidate ?? commit
      if (candidate === undefined || commit === undefined || tip === undefined) {
        unreadable(branch, run, "orphan check unreadable: the merging change records no candidate or tip")
        continue
      }
      let landed: boolean
      try {
        landed = await withRemoteSeamGap("orphanAncestry", () => isAncestor(git, commit, target))
      } catch (error) {
        unreadable(branch, run, `orphan check unreadable: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      // A submission already on the target is not orphaned work: this same round's
      // observed-merge reading settles it, with the delivery intersection as its
      // evidence, a few steps below. Only the other half needs a writer here: a
      // change that never landed and whose round is gone.
      if (landed) continue
      const reason = `merging round ${run} (pid ${String(header.pid)}) lost its process; re-queued`
      const want = "verifying"
      const written = await appendOwnedChange("orphanSettleWrite", store, queue, branch, tip, {
        type: want,
        at: new Date(),
        commit: candidate,
        reason,
        title: `${want} ${branch}`,
        run: log.id,
      })
      const after = await readChange(branch, "orphanSettleRead")
      if (after.status !== want || after.tip !== written) {
        throw new Error(
          `yrd queue ${queue}: orphan settle for ${branch} wrote ${written} but read back ${after.status} at ${after.tip ?? "no tip"}`,
        )
      }
      changes.set(branch, after)
      log.write({ kind: "change", branch, head: change.commit, decision: want, reason })
    }
  }
  // hh #41283 phase 0(k): what this round merged itself, and the line it read, for the outcome's `roundMerged` and
  // `waiting`. The line is set once it is read; a round that ends before that carries neither.
  const roundMerges: string[] = []
  let roundRead:
    | readonly Readonly<{
        branch: string
        status: string
        commit?: string
        submitter?: string
        issue?: string
      }>[]
    | undefined = undefined
  const result = (
    exitCode: 0 | 1 | 2,
    merged: string[] = [],
    failed: string[] = [],
    stuck: string[] = [],
    deferred: string[] = [],
    stopped?: QueueRunOutcome["stopped"],
    targetAfter = target,
  ): QueueRunOutcome => {
    // #41727 (@cto 8da0b29e): a round that merged, failed nothing and left nothing it read waiting hands on an idle
    // reading too, taken from a listing made after it, never from its opening one (keepIdleAfterWork).
    const lineNow = read.line
    afterWork.check =
      exitCode === 0 &&
      options.only === undefined &&
      stopped === undefined &&
      merged.length > 0 &&
      failed.length + stuck.length === 0 &&
      roundRead !== undefined &&
      lineNow !== undefined &&
      idleRead.overrides !== undefined &&
      !roundRead.some(
        (change) => change.status === "queued" && change.commit !== undefined && !merged.includes(change.branch),
      )
        ? () => keepIdleAfterWork(targetAfter, lineNow)
        : undefined
    return resultOf(exitCode, merged, failed, stuck, deferred, stopped, targetAfter)
  }
  const resultOf = (
    exitCode: 0 | 1 | 2,
    merged: string[],
    failed: string[],
    stuck: string[],
    deferred: string[],
    stopped: QueueRunOutcome["stopped"],
    targetAfter: string,
  ): QueueRunOutcome => ({
    observation,
    base: options.targetSha,
    config: options.configBlob,
    exitCode,
    log: log.path,
    run: log.id,
    target: targetAfter,
    merged,
    failed,
    stuck,
    deferred: [...new Set([...deferredChanges, ...deferred])],
    directMerges,
    ...(heldChanges.length === 0 ? {} : { held: [...heldChanges] }),
    ...(read.line === undefined ? {} : { line: read.line }),
    ...(roundRead === undefined ? {} : { roundMerged: [...roundMerges] }),
    ...(roundRead === undefined || options.only !== undefined
      ? {}
      : {
          waiting: roundRead
            .filter(
              (change) =>
                change.status === "queued" &&
                change.commit !== undefined &&
                !merged.includes(change.branch) &&
                !failed.includes(change.branch) &&
                !stuck.includes(change.branch),
            )
            .map((change) => ({
              branch: change.branch,
              head: change.commit ?? "",
              ...(change.submitter === undefined ? {} : { submitter: change.submitter }),
              ...(change.issue === undefined ? {} : { issue: change.issue }),
            })),
        }),
    ...(branches.length === 0 ? {} : { branches: [...branches] }),
    ...(stopped === undefined ? {} : { stopped }),
    ...(exitCode === 0 &&
    options.only === undefined &&
    stopped === undefined &&
    read.line?.waiting === 0 &&
    merged.length + failed.length + stuck.length === 0 &&
    idleRead.overrides !== undefined
      ? {
          idle: {
            run: idleRead.run ?? log.id,
            fingerprint: idleFingerprint,
            overrides: idleRead.overrides,
            line: read.line,
          } satisfies IdleRound,
        }
      : {}),
  })
  /**
   * #41727 (@cto 8da0b29e): after a round that merged with nothing left waiting, list the queue again. Every live
   * change ref must be where the round opened it or where the round itself left it; a submit that landed during the
   * round moved a ref the round never saw, so no reading is handed on and the next poll reads in full. The override
   * table is read after that listing, so a table written before it cannot be older than the fingerprint.
   */
  const keepIdleAfterWork = async (targetAfter: string, line: RoundLine): Promise<IdleRound | undefined> => {
    const closing = await withRemoteSeamGap("roundCloseListing", () => refsList("refs/"))
    const notKept = (reason: string): undefined => {
      log.write({ kind: "observation", subject: "idle-not-kept", reason })
      return undefined
    }
    const closingTarget = closing.get(targetRef)
    if (closingTarget !== targetAfter) {
      return notKept(`the target reads ${closingTarget ?? "absent"} after the round, not ${targetAfter}`)
    }
    const changesPrefix = `${prefix}/changes/`
    const unknown = [...closing]
      .filter(([ref, oid]) => {
        const branch = listedChangeBranch(ref, changesPrefix)
        if (branch === undefined) return false
        const held = roundChains.chains.get(branch)
        const heldTip = held?.ref === ref ? held.events.at(-1)?.id : undefined
        return oid !== heldTip && oid !== listedAtOpen.get(ref)
      })
      .map(([ref]) => ref)
    if (unknown.length > 0) {
      return notKept(`a change ref moved during the round that it did not write: ${unknown.slice(0, 5).join(", ")}`)
    }
    const overrides = (await readOps("roundCloseOps")).overrides
    log.write({ kind: "observation", subject: "idle-kept-after-work", target: targetAfter })
    return {
      run: log.id,
      fingerprint: fingerprintOf(closing, closingTarget),
      overrides,
      line: { waiting: 0, ...(line.lastJudgedAt === undefined ? {} : { lastJudgedAt: line.lastJudgedAt }) },
    }
  }
  // The run records one `notify-floors` snapshot before any delivery; every name it
  // declares then has a floor. A missing floor is a loud error, never a silent skip.
  let notifyFloors: EventQueue["notifyFloors"]
  const floorFor = (name: string): NotifyFloor => {
    const floor = notifyFloors?.[name]
    if (floor === undefined) {
      throw new Error(
        `event queue ${url}#${queue}: notify entry ${name} has no recorded notify-floors high-water mark; a run records one before it delivers any ending`,
      )
    }
    return floor
  }
  /**
   * Tell an ending's notify entries. A merged notice is timed by its own `notify` step; every other ending's notice
   * was untimed (queue-30s phase 0(d)) and is one `remote` row, site `notify.<kind>`.
   */
  const tell = (
    branch: string,
    kind: "merged" | "failed" | "stuck" | "deferred" | "cancelled",
    eventId: string,
    existingEnding?: Event,
    freshMergedEnding = false,
  ): Promise<void> => {
    if ((options.notify?.length ?? 0) === 0) return Promise.resolve()
    const work = (): Promise<void> => tellNow(branch, kind, eventId, existingEnding, freshMergedEnding)
    return kind === "merged" ? work() : timedRemote(`notify.${kind}`, work, { branch })
  }
  const tellNow = async (
    branch: string,
    kind: "merged" | "failed" | "stuck" | "deferred" | "cancelled",
    eventId: string,
    existingEnding?: Event,
    freshMergedEnding = false,
  ): Promise<void> => {
    if ((options.notify?.length ?? 0) === 0) return
    const change = await readHeldChange(branch, "noticeStatus")
    if (change.commit === undefined) {
      throw new Error(`event queue ${url}#${queue}: ${branch} notice has no submitted commit`)
    }
    if (change.lastNotifiable?.id !== eventId || change.lastNotifiable.kind !== kind) {
      throw new Error(`event queue ${url}#${queue}: ${branch} notice lost its ${kind} event ${eventId}`)
    }
    let tip = change.tip
    if (tip === undefined) throw new Error(`event queue ${url}#${queue}: ${branch} notice has no chain tip`)
    // A fresh merged notice uses the immutable event acquired by noticeStatus.
    // Later resubmissions are still protected by the exact noticeWrite CAS.
    const ending =
      existingEnding ??
      (freshMergedEnding && kind === "merged"
        ? await readRetainedEvent(await openEvents({ ...store, ref: changesRef(queue, branch) }), eventId)
        : (await readHistory(branch, tip, "noticeHistory")).find((event) => event.id === eventId))
    if (ending === undefined) {
      throw new Error(`event queue ${url}#${queue}: ${branch} notice has no ${kind} event ${eventId}`)
    }
    const merge = kind === "merged" ? ending.props.find(([key]) => key === "Commit")?.[1] : undefined
    if (kind === "merged" && merge === undefined) {
      throw new Error(`event queue ${url}#${queue}: ${branch} merged event ${eventId} has no kept Commit`)
    }
    // Count branch failures, not failed checks: a verifier refusal before any check still counts.
    const failedEvents =
      kind === "failed"
        ? (await readHistory(branch, tip, "noticeHistory")).filter(
            (event) =>
              event.type === "failed" &&
              isChargedFailure(event.props.find(([key]) => key === EVENT_TRAILERS.reason)?.[1]),
          )
        : undefined
    const failures = failedEvents?.length
    const priorReason =
      failedEvents !== undefined
        ? sameFailureReason(
            failedEvents
              .filter((event) => event.id !== eventId)
              .map((event) => event.props.find(([key]) => key === EVENT_TRAILERS.reason)?.[1]),
          )
        : undefined
    // The cause beside the reason: the failing checks' identity, and the one
    // every prior charged failure of this branch carried. Both are sent with
    // the record and folded apart, so the notifier's hold turns on reason AND
    // detail and can only fire less often (24735 row 5).
    const detail = failedEvents === undefined ? undefined : failureIdentity(ending)
    const priorDetail =
      failedEvents === undefined
        ? undefined
        : sameFailureDetail(failedEvents.filter((event) => event.id !== eventId).map((event) => failureIdentity(event)))
    const head = change.commit
    const text = messageFor(kind, {
      branch,
      head,
      subject: change.reason ?? kind,
      ...(kind === "merged" ? { merge } : {}),
      ...(kind === "deferred"
        ? {
            projectedMs: change.deferred?.projectedMs,
            boundMs: change.deferred?.boundMs,
            stopTime: change.deferred?.stopTime,
          }
        : {}),
    })
    // A resubmission that lands while a notice is being delivered opens a new change above this ending (26989).
    // Its `opened` clears the ending's notices, so no `notified` can be recorded above it any more: the notice is
    // delivered and logged as unrecorded, and the new submission stays queued for its own round.
    let resubmitted: string | undefined
    // #41244: a merged notice leaves the merge loop. One journal row per (ending, entry) is written before the
    // step returns and a detached drain delivers it under the pooled notify tree, so a merge no longer pays ~50 s
    // of delivery. The journal's `endingId:entry` key is read here, before writing, so a later round that re-reads
    // the same ending (no `notified` row exists for it) queues nothing twice. failed/stuck/submit-refused stay
    // inline: rare, small, and the submitter wants them at once.
    const queuedStates = kind === "merged" ? pendingStates(options.workdir) : undefined
    const mergedRecord =
      kind === "merged"
        ? ({
            record: "merged",
            change: changeName({ branch, head }),
            endingId: eventId,
            endedAt: endingTime(ending, `event queue ${url}#${queue}: ${branch}`),
            ...(change.issue === undefined ? {} : { issue: change.issue }),
            ...(change.submitter === undefined ? {} : { submitter: change.submitter }),
            ...(merge === undefined ? {} : { merge }),
          } as NotifyRecord)
        : undefined
    // Non-merged endings written by this round cannot carry migration provenance.
    // Existing endings and merged notices use the actual event.
    const owed = (options.notify ?? []).filter(
      (entry) => entry.on.includes(kind) && eventNoticeOwed(ending, change.notices, entry.name, floorFor(entry.name)),
    )
    // #41244: every owed entry of this ending travels in ONE dispatch, in declaration order, so the environment is
    // prepared and returned once.
    const finals =
      owed.length === 0 || queuedStates !== undefined
        ? new Map<string, SettledNotice>()
        : await settleEventNotices(
            { options, git, target, log, url, queue },
            owed,
            kind,
            {
              record: kind,
              change: changeName({ branch, head }),
              endingId: eventId,
              endedAt: endingTime(ending, `event queue ${url}#${queue}: ${branch}`),
              ...(change.issue === undefined ? {} : { issue: change.issue }),
              ...(change.submitter === undefined ? {} : { submitter: change.submitter }),
              ...(kind === "merged"
                ? { merge }
                : {
                    reason: kind === "cancelled" ? "branch absent from remote" : (change.reason ?? kind),
                    log: log.path,
                  }),
              ...(kind === "failed"
                ? {
                    failures,
                    ...(priorReason === undefined ? {} : { priorReason }),
                    ...(detail === undefined ? {} : { detail }),
                    ...(priorDetail === undefined ? {} : { priorDetail }),
                  }
                : {}),
              ...(kind === "deferred"
                ? {
                    projectedMs: change.deferred?.projectedMs,
                    boundMs: change.deferred?.boundMs,
                    stopTime: change.deferred?.stopTime,
                  }
                : {}),
            },
            { about: branch, branch, head, id: eventId, text },
          )
    for (const entry of owed) {
      const key = `${eventId}:${entry.name}`
      // A merged ending pays no dispatch here: every owed entry is one journal row, written before the step returns.
      if (queuedStates !== undefined && mergedRecord !== undefined) {
        if (!queuedStates.has(key)) {
          appendPendingNotify(options.workdir, {
            key,
            state: "queued",
            branch,
            targetSha: target,
            eventId,
            entry: entry.name,
            notice: mergedRecord,
            queuedAt: new Date().toISOString(),
          })
          log.write({ kind: "notice-queued", branch, head, for: eventId, to: entry.name, key })
        }
        continue
      }
      const final = finals.get(entry.name)
      if (final === undefined) {
        throw new Error(`event queue ${url}#${queue}: ${branch} notice ${entry.name} has no final result`)
      }
      if (resubmitted === undefined) {
        try {
          tip = await appendOwnedChange("noticeWrite", store, queue, branch, tip, {
            type: "notified",
            at: new Date(),
            ...(final.reason === undefined ? {} : { reason: final.reason }),
            notice: {
              for: eventId,
              to: entry.name,
              key,
              result: final.result,
              ...(final.reason === undefined ? {} : { reason: final.reason }),
            },
          })
          continue
        } catch (error) {
          // Any other move, and a chain that cannot even be read back, stops the run with the conflict itself.
          resubmitted = error instanceof Conflict ? await openedAfter(branch, tip).catch(() => undefined) : undefined
          if (resubmitted === undefined) throw error
        }
      }
      log.write({
        kind: "notice-unrecorded",
        branch,
        head,
        for: eventId,
        to: entry.name,
        result: final.result,
        opened: resubmitted,
      })
    }
  }
  const finishPublishedMerge = async ({
    branch: mergedBranch,
    head,
    candidate,
    marker,
    ending,
    freshNotice,
    recovered,
    clearTransientHold,
  }: Readonly<{
    branch: string
    head: string
    candidate: string
    marker: string
    ending: string
    freshNotice?: boolean
    recovered?: boolean
    clearTransientHold?: boolean
  }>): Promise<void> => {
    const change = { branch: mergedBranch, head }
    const ref = changesRef(queue, mergedBranch)
    if (clearTransientHold === true) {
      log.write({
        kind: "observation",
        subject: "transient-push-hold-cleared",
        ...change,
        ref,
        marker,
        reason: "held 5xx publication landed",
      })
    }
    const detail = recovered === true ? { reason: "landed after unknown publication response" } : {}
    log.write({ kind: "merge", ...change, commit: candidate, ref, marker, ...detail })
    log.write({ kind: "change", ...change, decision: "merged", ...detail })
    roundMerges.push(mergedBranch)
    await deleteMergedBranch(mergedBranch, head)
    // The merge's own record and its branch come first; the notice is never on the way to them. #41244: for a merged
    // ending tell() appends one journal row per owed entry before returning — no `notify` step, no delivery, no hold.
    await tell(mergedBranch, "merged", ending, undefined, freshNotice)
  }
  /**
   * The `opened` event directly above `expected` on this change's chain, when a new submission is what moved it;
   * otherwise undefined, and the caller's conflict stands. A tip moved any other way is still the loud stop.
   */
  const openedAfter = async (branch: string, expected: string): Promise<string | undefined> => {
    const latest = await readChange(branch, "openedStatus")
    if (latest.tip === undefined || latest.tip === expected) return undefined
    const history = await readHistory(branch, latest.tip, "openedHistory")
    const at = history.findIndex((event) => event.id === expected)
    const next = at < 0 ? undefined : history[at + 1]
    return next !== undefined && next.type === "opened" && !owned.has(next.id) ? next.id : undefined
  }
  /**
   * Tell the recipients of one direct merge (29729, @cto 2005254e). Every entry the round's own known state can
   * settle — a recorded notice, or a floor that calls this ending old — is settled there for free, so a round
   * whose direct merges are all notified reads the queue ref ZERO times. An entry that state does NOT settle earns
   * exactly one fresh read, and the guard and the owed decision are both taken again on what that read says: a
   * rival round that recorded the notice between this round's read and this tell is seen and stays quiet, so the
   * window is the one notify command base had, never the seed-to-write span.
   */
  const tellDirect = async (knownQueue: KnownQueue, commit: string, eventId: string): Promise<void> => {
    const ref = queueRef(queue)
    for (const entry of options.notify ?? []) {
      if (!entry.on.includes("merged-direct")) continue
      const key = `${eventId}:${entry.name}`
      if (noticeSettledLocally(eventId, knownQueue.notices, entry.name, floorFor(entry.name))) continue
      const fresh = await withRemoteSeamGap("noticeOwed", () => readEventQueueWithChain(store, queue))
      // The read IS the known state from here on: it is newer than the round's seed, and it is the state this
      // decision, the guard and the next CAS marker are all taken on.
      knownQueue.tip = fresh.queue.tip
      knownQueue.observed = { ...fresh.queue.observed }
      knownQueue.notices = { ...fresh.queue.notices }
      if (!observedEntryHeld(knownQueue, commit, eventId)) {
        throw new Error(`event queue ${url}#${queue}: direct notice lost observed ${commit} at ${eventId}`)
      }
      const observed = fresh.events.find((event) => event.id === eventId)
      if (observed?.type !== "observed") {
        throw new Error(
          `${ref} in ${store.repo}: direct notice event ${eventId} is ${observed?.type ?? "absent"}, expected observed`,
        )
      }
      if (!eventNoticeOwed(observed, knownQueue.notices, entry.name, floorFor(entry.name))) continue
      const final = (
        await settleEventNotices(
          { options, git, target, log, url, queue },
          [entry],
          "merged-direct",
          {
            record: "merged-direct",
            change: commit,
            endingId: eventId,
            endedAt: endingTime(observed, `event queue ${url}#${queue}`),
          },
          {
            about: queue,
            branch: queue,
            head: commit,
            id: eventId,
            text: `direct merge ${commit} observed on ${queue}`,
          },
        )
      ).get(entry.name)
      if (final === undefined) {
        throw new Error(`event queue ${url}#${queue}: direct notice for ${entry.name} has no final result`)
      }
      // The write's own result is the tip the round believes it is writing on next: on an append it is the
      // new tip; on a no-op a rival wrote that exact key first, and the round keeps what the write returned.
      const written = await runTransaction("notified", knownQueue.tip, () =>
        writeQueueEvent(store, queue, {
          type: "notified",
          by: "yrd-run",
          at: new Date(),
          notice: {
            for: eventId,
            to: entry.name,
            key,
            result: final.result,
            ...(final.reason === undefined ? {} : { reason: final.reason }),
          },
        }),
      )
      knownQueue.tip = written
      knownQueue.notices[key] = {
        id: written,
        for: eventId,
        to: entry.name,
        result: final.result,
        ...(final.reason === undefined ? {} : { reason: final.reason }),
      }
    }
  }
  if (observation.contract === "root-v1" && observation.outcome !== "observed") {
    return result(observation.outcome === "invalid" ? 2 : 0)
  }

  // #41727 (@cto 29227969): the previous round found nothing to take, and this listing says nothing it read has moved,
  // so readOps, the override clock and the chain fetch would read only what it read. Time and local files can still
  // owe a round with no ref moving (the census on #41727): an override coming due, a standing fixes-main mark (its
  // 2 h expiry), a withdraw intent, filed or left staged, or a standing env-close request (#41802: cleanup runs only
  // from a round, so a skip would strand the request until an unrelated merge). Each runs the round in full. An
  // orphaned check group is local and is stopped here exactly as every round stops it.
  const idle = options.idle
  if (idle !== undefined && options.only === undefined) {
    const clock = decideOverrideClock(idle.overrides, options.now?.() ?? Date.now())
    const moved = idle.fingerprint === idleFingerprint ? [] : fingerprintMoves(idle.fingerprint, idleFingerprint)
    const receipts = moved.length === 0 ? { refs: [] } : await onlyReceiptsMoved(idle.fingerprint, moved)
    const owed =
      "why" in receipts
        ? "the opening listing moved since the last empty round"
        : clock.expired.length + clock.reminded.length > 0
          ? "an override is due to expire or be reminded"
          : readFixesMainMark(options.workdir, queue) !== undefined
            ? "a fixes-main mark stands"
            : listWithdrawIntents(options.workdir).length + listStagedWithdrawIntents(options.workdir).length > 0
              ? "a withdraw intent is filed"
              : options.closeRequestsStanding?.() === true
                ? "a standing env-close request"
                : undefined
    if (owed === undefined) {
      await stopOrphanedCheckGroups()
      log.write({
        kind: "observation",
        subject: "round-skipped",
        matched: idle.run,
        reason: "the opening listing matches the last empty round's, and nothing is due",
        ...("why" in receipts || receipts.refs.length === 0 ? {} : { receiptsOnly: receipts.refs.slice(0, 12) }),
      })
      journalLine(idle.line)
      read.line = idle.line
      idleRead.overrides = idle.overrides
      idleRead.run = idle.run
      return result(0)
    }
    // (c) (@cto 8da0b29e): name what moved, so a ref that moves without changing what can be taken shows itself.
    log.write({
      kind: "observation",
      subject: "round-not-skipped",
      matched: idle.run,
      reason: owed,
      ...(moved.length === 0 ? {} : { moved: moved.slice(0, 12), movedCount: moved.length }),
      ...("why" in receipts ? { movedBy: receipts.why } : {}),
    })
  }
  // #42230 (@cto 82ccd513): the round open is one fetch. The queue and retired pause refs ride the fetch of the change
  // chains, fenced against the same opening listing, and the ops are read from those tips. Before, the queue refs
  // and the chains were two calls (roundOpen 6.0 s, prePick 12.2 s medians over 264 hh-dev rounds), and only the
  // override clock ran between them, which writes the queue ref alone and re-reads the ops itself (below).
  const openingRefs: AlsoRead = { refs: [queueRef(queue), pauseRef(queue)], seen: new Map() }
  const openingTiming: { fetchMs?: number; walkMs?: number } = {}
  const opened = await withRemoteSeam(
    "roundOpen",
    async () => {
      const chains = await readRoundOpeningChains(
        store,
        queue,
        openingRefs,
        changeRefWrittenThisRound ? undefined : listedAtOpen,
        openingTiming,
      )
      const fetched = new Map<string, string>()
      for (const [ref, oid] of openingRefs.seen) if (oid !== null) fetched.set(ref, oid)
      const { ops } = await readEventOpsWithRefs(store, git, queue, target, undefined, { fetched })
      return { chains, ops }
    },
    openingTiming,
  )
  let operational = opened.ops
  // No override can expire or need a reminder when the table is empty. Keep
  // the round's injected clock for its stop window until a clock act is due.
  const clock =
    operational.overrides.entries.length === 0
      ? { expired: [], reminded: [] }
      : await runTransaction("expire-overrides", operational.queue.tip, () =>
          expireQueueOverrides(store, queue, options.now?.() ?? Date.now(), "yrd"),
        )
  for (const [action, entries] of [
    ["expired", clock.expired],
    ["reminder", clock.reminded],
  ] as const) {
    for (const entry of entries) {
      const notice = overrideNotice(entry, action, `${queue}@${target}`, log.id)
      let deliveries: Awaited<ReturnType<typeof notifyOutsideRound>>
      try {
        deliveries = await notifyOutsideRound(
          {
            git,
            repo: options.repo,
            targetSha: target,
            workdir: options.workdir,
            tempRoot: options.tempRoot,
            notify: options.notify ?? [],
            ...(options.setup === undefined ? {} : { setup: options.setup }),
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.populateReference === undefined ? {} : { populateReference: options.populateReference }),
            reportGitAuthCure: options.reportGitAuthCure,
            ...(options.process === undefined ? {} : { process: options.process }),
          },
          notice,
        )
      } catch (error) {
        deliveries = [
          {
            notice,
            name: "notify",
            delivery: "failed",
            failure: error instanceof Error ? error.message : String(error),
          },
        ]
      }
      for (const told of deliveries) {
        log.write({
          kind: "message",
          says: "override",
          action,
          check: entry.check,
          id: entry.record,
          to: told.name,
          delivered: told.delivery === "sent",
          ...(told.failure === undefined ? {} : { error: told.failure }),
          ...(told.refused === undefined ? {} : { refused: told.refused }),
        })
      }
    }
  }
  // The pre-pick read was four to five remote calls, 22 s of the first measured round (queue-30s phase 0(g) slice 2,
  // @cto 279ce54c), then the one fetch of the change chains, which #42230 folded into the round open above. The
  // operational state is read again only when the override clock ran, the one thing since the open that writes the
  // queue; it writes no change chain, so the chains the open read still stand.
  if (operational.overrides.entries.length > 0) operational = await withRemoteSeam("prePick", () => readOps())
  let queueState = operational.queue
  idleRead.overrides = operational.overrides
  roundHeld.queueTip = operational.queue.tip
  const { histories, invalid } = opened.chains
  // #41355 (@cto 8de2c40b, 8fa253f0): the round holds what prePick just read, so a branch's first append (the
  // numbered verifying among them, 14 s against checking's 4 s) leases that chain instead of reading it again. Only a
  // live changes/ chain whose tip is the opening listing's is seeded, never an archived one; appendHeld still uses a
  // chain only while it ends at the caller's selected tip, and a refused lease drops it and re-reads.
  for (const [branch, history] of histories) {
    const ref = changesRef(queue, branch)
    const tip = history.events.at(-1)?.id
    if (tip !== undefined && listedAtOpen.get(ref) === tip && !roundChains.chains.has(branch)) {
      roundChains.chains.set(branch, { ref, events: history.events })
    }
  }
  // #42230 (@cto 29b0cf3a, 239efcf4): the round reads only live chains, and archives the ended ones it just read once
  // their ending is ARCHIVE_MIN_AGE_DAYS old, at most ROUND_ARCHIVE_CAP a round in one publish. It runs LAST, after
  // the round's merge and judge writes (eventQueueRun), so a merge never waits on it. The round's writes move the
  // queue tip, so the lease reads it once then. A refusal (nothing moved) is said once in this round's record and the
  // next round tries again; it never fails the round. A read-back failure is different (#42230 review F3): the publish
  // already moved refs it could not confirm, and the hot-only rounds after it never look at them again, so it is
  // recorded with what moved and then fails the run, after the round's own writes are done.
  // The selection and its clock read wait for the after-work too: the round's own clock reads come first.
  afterWork.archive = async (deferred) => {
    const archiveAt = new Date(options.now?.() ?? Date.now())
    const toArchive = roundArchiveCandidates(histories, queue, archiveAt)
    const deferralKey = `${store.repo}\0${queue}`
    if (deferred !== undefined) {
      log.write(archiveDeferral(deferralKey, deferred, toArchive, archiveAt))
      return
    }
    archiveDeferrals.delete(deferralKey)
    if (toArchive.moves.length === 0) return
    try {
      const moved = await withRemoteSeam("roundArchive", async () => {
        const queueTip = (await refsList(queueRef(queue))).get(queueRef(queue))
        if (queueTip === undefined) throw new Error(`${queueRef(queue)} is absent at the archive's lease`)
        return archiveRoundChains(store, queue, toArchive, { queueTip, at: archiveAt, by: QUEUE_RUN_WRITER })
      })
      for (const { branch } of moved) roundChains.chains.delete(branch)
      log.write({ kind: "observation", subject: "round-archived", moved: moved.length, eligible: toArchive.eligible })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (isArchiveReadbackFailure(error)) {
        log.write({ kind: "warning", subject: "round-archive-unverified", eligible: toArchive.eligible, reason })
        throw new Error(
          `round archive published but its read-back failed; the round's merges are recorded; what moved: ${reason}`,
          { cause: error },
        )
      }
      log.write({ kind: "warning", subject: "round-archive-failed", eligible: toArchive.eligible, reason })
    }
  }
  // 27198: ONE queue-level `notify-floors` snapshot per run, before any ending
  // delivery. The first snapshot is a migration: it mints every declared name at
  // the queue's created instant, and refuses loudly unless the declared name set
  // EQUALS the creation declaration's, so a name added later is never mistaken
  // for one that has legitimate pending debt. A later snapshot keeps a retained
  // name's floor, mints an added name at NOW (with the ending ids already stamped
  // there), and drops an absent name.
  // A run entered with NO notify option at all (not the queue's declaration,
  // which is always a list) neither mints nor wipes a floor; a run whose
  // declaration removed the LAST entry still enters, so its empty set is
  // recorded rather than silently skipping the write. The FIRST migration
  // (known === undefined) therefore enters even for an explicit EMPTY
  // declaration: the creation declaration must be read either way - to REFUSE a
  // mismatch loudly, or to record the valid empty baseline - never skipped
  // because both name sets happen to be empty. With floors already recorded a
  // steady-state run enters only when the declared set CHANGED, so an identical
  // snapshot is not re-written every run.
  const declaredNames = new Set((options.notify ?? []).map((entry) => entry.name))
  const known = queueState.notifyFloors
  const recordedNames = known === undefined ? [] : Object.keys(known)
  if (options.notify !== undefined) {
    if (known === undefined || !sameNameSet(declaredNames, recordedNames)) {
      const ref = queueRef(queue)
      const chainEvents = await withRemoteSeamGap("notifyFloorsChainRead", async () =>
        readEventChain(await openEvents({ ...store, ref })),
      )
      const now = new Date(options.now?.() ?? Date.now())
      const floors = Object.create(null) as Record<string, Readonly<{ notBefore: Date; present: readonly string[] }>>
      if (known === undefined) {
        const creation = await readConfig(git, queueState.declaration, options.target)
        const creationNames = (creation?.notify ?? []).map((entry) => entry.name)
        if (!sameNameSet(declaredNames, creationNames)) {
          throw new Error(
            `event queue ${url}#${queue}: cannot record the first notify-floors snapshot — declared notify entries ` +
              `(${[...declaredNames].sort().join(", ") || "none"}) differ from the queue's creation declaration ` +
              `(${[...creationNames].sort().join(", ") || "none"}); an explicit, reviewed migration baseline is required`,
          )
        }
        const created = chainEvents.find((event) => event.id === queueState.created)
        if (created === undefined) {
          throw new Error(`event queue ${url}#${queue}: created event ${queueState.created} is missing from ${ref}`)
        }
        const createdAt = new Date(endingTime(created, `${ref} created`))
        for (const name of declaredNames) floors[name] = { notBefore: createdAt, present: [] }
      } else {
        const present = stampedEndingIds(now, histories, chainEvents)
        for (const name of declaredNames) {
          const prior = known[name]
          floors[name] =
            prior === undefined
              ? { notBefore: now, present: [...present] }
              : { notBefore: prior.notBefore, present: [...prior.present] }
        }
      }
      await runTransaction("notify-floors", queueState.tip, () =>
        writeQueueEvent(store, queue, {
          type: "notify-floors",
          by: QUEUE_RUN_WRITER,
          at: now,
          floors,
        }),
      )
      operational = await withRemoteSeam("floorsRefresh", () => readOps())
      queueState = operational.queue
    }
    notifyFloors = queueState.notifyFloors
  }
  // 29729: the direct-notice loop settles from the projection the round has just read (readOps, above), advanced
  // by the round's own writes, and reads the queue ref only for the entry that state says is still owed a notice
  // (@cto 2005254e). A round whose direct merges are all notified reads it zero times.
  const knownQueue: KnownQueue = {
    tip: queueState.tip,
    observed: { ...queueState.observed },
    notices: { ...queueState.notices },
  }
  for (const [commit, observed] of Object.entries(queueState.observed)) {
    await tellDirect(knownQueue, commit, observed.id)
  }
  for (const [branch, defect] of invalid) {
    log.write({
      kind: "observation",
      subject: "invalid-change-chain",
      branch,
      ref: defect.ref,
      tip: defect.tip,
      error: defect.error,
    })
  }
  const changes = new Map([...histories].map(([branch, history]) => [branch, history.state]))

  /**
   * Consume the durable withdraw intents (@cto ad1865f6).
   *
   * A caller that could not hold the round's credential files its INTENT under
   * the queue workdir; this is the only consumer. It runs the EXISTING withdraw
   * lifecycle — the same one a credentialed `yrd queue withdraw` runs — so a
   * withdrawn change is cancelled, its refs retired, by one code path. It reads
   * at round start and again immediately before a merge is published, so a
   * change that was about to land is stopped instead.
   *
   * A file a dead round left in `.processing` is restored and retried. When the
   * lifecycle cannot reach the remote, the intent STAYS and the journal names
   * the ref it could not retire, so the next round retries. A change already
   * merged settles "too late" with its merge commit; an incomplete origin-branch
   * retirement settles the leftover ref. Nothing is ever dropped silently.
   */
  const settleWithdrawIntents = async (only?: string): Promise<void> => {
    for (const staged of listStagedWithdrawIntents(options.workdir)) {
      let intent
      try {
        intent = readWithdrawIntent(staged)
      } catch (error) {
        log.write({ kind: "observation", subject: "withdraw-intent-unreadable", file: staged, error: messageOf(error) })
        continue
      }
      if (intent === undefined || intent.queue !== queue) continue
      if (only !== undefined && only !== intent.branch) continue
      unstageWithdrawIntent(staged, withdrawIntentFile(options.workdir, intent.queue, intent.branch))
      log.write({ kind: "observation", subject: "withdraw-intent-restored", branch: intent.branch, file: staged })
    }
    for (const file of listWithdrawIntents(options.workdir)) {
      let intent
      try {
        intent = readWithdrawIntent(file)
      } catch (error) {
        log.write({ kind: "observation", subject: "withdraw-intent-unreadable", file, error: messageOf(error) })
        continue
      }
      if (intent === undefined || intent.queue !== queue) continue
      const branch = intent.branch
      if (only !== undefined && only !== branch) continue
      const ref = changesRef(queue, branch)
      const staged = stageWithdrawIntent(file)
      const settle = (outcome: WithdrawOutcome): void => {
        settleWithdrawIntent(staged, outcome)
        log.write({
          kind: "observation",
          subject: "withdraw-intent",
          branch,
          head: intent.head,
          outcome: outcome.kind,
          ...(outcome.kind === "too-late" ? { mergedAs: outcome.mergedAs } : {}),
          ...(outcome.kind === "leftover-ref" ? { ref: outcome.ref, reason: outcome.reason } : {}),
          ...(outcome.kind === "refused" ? { reason: outcome.reason } : {}),
        })
        // A withdrawn head gives up its fixes-main mark (@dev/fixer 528a64ad): the queue holds one mark, and a mark
        // left on a head its author took back refused every other cure until the 2 h expiry. "too-late" (it merged)
        // and "superseded" (a new head) are left to the round's own mark decision, which names them.
        if (outcome.kind !== "too-late" && outcome.kind !== "superseded") releaseWithdrawnMark(intent)
      }
      // P0 @chief 86e06524: a branch with no change chain is no change to withdraw. Reading its status throws
      // "missing event chain", which aborted the round with the intent staged, and the next round restored and
      // retried it forever: one mistaken request stopped the whole line. It settles as refused, by name.
      let chain: string | undefined
      try {
        chain = (await refsList(ref)).get(ref)
      } catch (error) {
        unstageWithdrawIntent(staged, file)
        log.write({ kind: "observation", subject: "withdraw-intent-held", branch, ref, error: messageOf(error) })
        continue
      }
      if (chain === undefined) {
        settle({ kind: "refused", reason: `no such change ${branch}`, at: new Date().toISOString() })
        continue
      }
      if (intent.head !== undefined) {
        // A NEW head is a NEW submission (@cto 9cab4601): the intent named one head, and
        // leaving it standing would refuse the replacement every round — a wedge.
        const seen = await readChange(branch, "withdrawIntentHead")
        if (seen.commit !== intent.head) {
          settle({
            kind: "superseded",
            intentHead: intent.head,
            queueHead: seen.commit ?? "(no submitted commit)",
            at: new Date().toISOString(),
          })
          changes.set(branch, seen)
          continue
        }
      }
      try {
        const taken = await withdraw(git, options.target.remote, {
          branch,
          by: intent.requester,
          target: { remote: options.target.remote, branch: queue },
          ...(intent.reason === undefined ? {} : { reason: intent.reason }),
        })
        const one = taken.withdrawn[0]
        if (one === undefined) throw new Error(`withdrawal of ${branch} reported no withdrawn change`)
        const at = new Date().toISOString()
        if (one.remoteRemoved) {
          settle({ kind: "withdrawn", head: one.head, remoteRemoved: true, at })
        } else {
          settle({
            kind: "leftover-ref",
            ref: `refs/heads/${branch}`,
            reason: one.retirementError ?? "origin branch not proven removed",
            at,
          })
        }
      } catch (error) {
        if (!(error instanceof NothingToWithdraw)) {
          // Unreachable or refusing remote: the change was not touched, so the intent stays
          // open and the journal names what the round could not reach.
          unstageWithdrawIntent(staged, file)
          log.write({ kind: "observation", subject: "withdraw-intent-held", branch, ref, error: messageOf(error) })
          continue
        }
        const current = await readChange(branch, "withdrawIntentStatus")
        const at = new Date().toISOString()
        if (current.status === "merged" && current.merge !== undefined) {
          settle({ kind: "too-late", mergedAs: current.merge, at })
        } else if (current.status === "merged") {
          unstageWithdrawIntent(staged, file)
          log.write({
            kind: "observation",
            subject: "withdraw-intent-held",
            branch,
            ref,
            reason: "the change reads merged but records no merge commit; the intent is kept",
          })
          continue
        } else {
          settle({ kind: "already-ended", status: current.status, at })
        }
      }
      changes.set(branch, await readChange(branch, "withdrawIntentStatus"))
    }
  }

  /** Settles the standing fixes-main mark as cleared when the withdrawal names its branch and head; never stalls a round. */
  function releaseWithdrawnMark(intent: WithdrawIntent): void {
    try {
      const mark = readFixesMainMark(options.workdir, queue)
      if (mark === undefined || mark.branch !== intent.branch) return
      if (intent.head !== undefined && intent.head !== mark.head) return
      const detail = `${mark.branch} was withdrawn by ${intent.requester}${intent.reason === undefined ? "" : `: ${intent.reason}`}`
      const file = settleFixesMainMark(options.workdir, mark, "cleared", detail)
      if (file === undefined) return
      log.write({
        kind: "observation",
        subject: "fixes-main-settled",
        branch: mark.branch,
        head: mark.head,
        by: mark.by,
        cures: mark.cures,
        markedAt: mark.at,
        outcome: "cleared",
        detail,
        file,
      })
    } catch (error) {
      log.write({
        kind: "warning",
        subject: "fixes-main-settle-failed",
        branch: intent.branch,
        outcome: "cleared",
        error: messageOf(error),
        next: "the mark stands; `yrd queue mark --clear` withdraws it",
      })
    }
  }

  /**
   * The one pre-landing gate (@cto 9cab4601): an intent standing against this branch stops
   * the landing of a NEW head until the lifecycle settles it, and blocks the landing
   * outright when the lifecycle could not complete.
   */
  const stopIfWithdrawn = async (
    branch: string,
    head: string,
    subject: string,
  ): Promise<QueueRunOutcome | undefined> => {
    const unreadable = unreadableWithdrawFor(options.workdir, queue, branch)
    if (unreadable !== undefined) {
      // A change already in flight when its withdraw was set aside: it stops here, as a standing withdraw would.
      log.write({
        kind: "warning",
        subject,
        branch,
        head,
        file: unreadable.file,
        reason: `merges held: unreadable withdraw request ${unreadable.file}; remove or repair it`,
      })
      return result(failed.length > 0 ? 1 : 0, observedMerged, failed)
    }
    if (withdrawIntentFor(options.workdir, queue, branch) === undefined) return undefined
    await settleWithdrawIntents(branch)
    const after = changes.get(branch) ?? (await readChange(branch, "withdrawIntentStatus"))
    changes.set(branch, after)
    // An intent the lifecycle could not complete still blocks the merge: an unreachable
    // remote must never be a reason to land the change the caller withdrew.
    const stillStanding = withdrawIntentFor(options.workdir, queue, branch) !== undefined
    log.write({ kind: "observation", subject, branch, head, status: after.status, stillStanding })
    return after.status === "cancelled" || stillStanding
      ? result(failed.length > 0 ? 1 : 0, observedMerged, failed)
      : undefined
  }

  // #38855: settle a change whose merging round died BEFORE this round picks
  // anything. The lock is already held here (every round-runner takes it), and
  // the test is the runner's own; a foreground `yrd merge` names one change and
  // picks nothing, so it leaves the rest of the line alone.
  if (options.only === undefined) await settleOrphanedMerging(changes)
  // @cto ad1865f6: an intent filed before the round starts is acted on BEFORE this round
  // picks anything, so a withdrawn change is never judged. Single-change runs leave the rest alone.
  if (options.only === undefined) await settleWithdrawIntents()
  // #24052: stop a check group a SIGKILLed runner left behind BEFORE this round starts checks of its own. Only a
  // group whose writer is gone and whose identity still proves it is signalled; a live runner's checks are kept.
  await stopOrphanedCheckGroups()
  // WHEN THE QUEUE LAST JUDGED A CHANGE (25669): the latest merged or failed
  // ending on any chain, read from the chains themselves so a relaunched service
  // knows it without having watched it happen. A cancel is a person's act, not the
  // line flowing, and does not count.
  let lastJudgedMs: number | undefined
  for (const change of changes.values()) {
    const kind = change.ending?.kind
    if ((kind === "merged" || kind === "failed") && change.endedAt !== undefined) {
      lastJudgedMs = Math.max(lastJudgedMs ?? 0, change.endedAt.getTime())
    }
  }
  // #42940: a merged notice is queued on the local journal and receipted later by the drain, so until then the chain
  // still owes it. tellNow would read the chain (noticeStatus), find every owed key queued, and write nothing; the
  // status re-read after it (observedStatus) then cost 6-15 s per change, all before the pick. Read the journal once.
  const queuedNotices = pendingStates(options.workdir)
  for (const [branch, change] of changes) {
    const latest = change.lastNotifiable
    if (latest !== undefined && (latest.kind !== "cancelled" || change.reason === "deleted")) {
      const history = histories.get(branch)
      const ending = history?.events.find((event) => event.id === latest.id)
      if (ending === undefined) {
        throw new Error(`event queue ${url}#${queue}: ${branch} has no event ${latest.id} for its latest notice`)
      }
      const owedEntries = (options.notify ?? []).filter(
        (entry) =>
          entry.on.includes(latest.kind) && eventNoticeOwed(ending, change.notices, entry.name, floorFor(entry.name)),
      )
      const allQueued =
        latest.kind === "merged" && owedEntries.every((entry) => queuedNotices.has(`${latest.id}:${entry.name}`))
      if (owedEntries.length > 0 && !allQueued) {
        await tell(branch, latest.kind, latest.id, ending)
        changes.set(branch, await readChange(branch, "observedStatus"))
      }
    }
  }
  const direct = await eventDirectMergeCommits(
    git,
    queue,
    target,
    queueState.declaration,
    histories,
    new Set(Object.keys(knownQueue.observed)),
  )
  directMerges = direct.map((commit) => commit.commit)
  let directMarkerAt: Date | undefined
  for (const commit of direct) {
    const observedAt = new Date()
    const observed = await runTransaction(
      "observed",
      knownQueue.tip,
      () =>
        writeQueueEvent(store, queue, {
          type: "observed",
          commit: commit.commit,
          ...(commit.branch === undefined ? {} : { branch: commit.branch }),
          by: "yrd-run",
          at: observedAt,
        }),
      directMarkerAt,
    )
    knownQueue.tip = observed
    knownQueue.observed[commit.commit] = {
      id: observed,
      ...(commit.branch === undefined ? {} : { branch: commit.branch }),
    }
    directMarkerAt = observedAt
    log.write({
      kind: "merged-direct",
      branch: queue,
      commit: commit.commit,
      gitlinks: commit.gitlinks,
      parents: commit.parents,
      subject: commit.subject,
      why: commit.why,
    })
    await tellDirect(knownQueue, commit.commit, observed)
  }
  if (direct.length > 0) {
    operational = await withRemoteSeam("afterDirect", () => readOps())
    queueState = operational.queue
  }
  // #38740: the stop this round read, reported before the round acts on it, so
  // the service's page states the stop in force rather than the one its sleep
  // carried in. A resume lands here: this read says none, and the page clears.
  await options.onLineStop?.(operational.stop)
  // #43240 (@cto 9043a868): a stop holds every round but a NAMED one. Only `yrd merge <branch>` (a foreground round
  // with `only`) lands under it; a bare foreground `queue run` takes its intake above and picks nothing here.
  if (operational.stop !== undefined && !namedRound) {
    log.write({ kind: "pause", reason: operational.stop.reason, by: operational.stop.by, sha: operational.stop.sha })
    const pendingStuck: string[] = []
    for (const [branch, history] of histories) {
      if (
        history.state.status === "stuck" &&
        !(await withRemoteSeamGap("resumeRead", () => queueResumedAfter(store, queue, branch, history)))
      ) {
        pendingStuck.push(branch)
      }
    }
    // @cto f00a7624: every round-level hold says "held this round: <reason>", so one reader counts them all.
    const stop = operational.stop
    const line = stop.change === undefined ? `paused by ${stop.by}` : `stuck on ${changeName(stop.change)}`
    const says =
      `held this round: line ${line} at ${stop.at.toISOString()}: ${stop.reason}; ` +
      "land one change with `yrd merge <branch>`"
    return { ...result(0, [], [], [], [], { ring: "pause", says, what: stop }), pendingStuck }
  }
  // #43240: a round already past its stop time (--stop-after / --stop-at) took its intake above and picks nothing;
  // every change it did not pick stays queued for the next round.
  if (options.stopAtMs !== undefined && (options.now?.() ?? Date.now()) >= options.stopAtMs) {
    const says = "held this round: past the stop time (--stop-after/--stop-at)"
    return result(0, [], [], [], [], { ring: "stop-time", says, what: { stopAtMs: options.stopAtMs } })
  }
  const observedMerged: string[] = []
  // Failed submissions remain observable when their exact tip lands on target.
  const OBSERVABLE_STATUSES = new Set<EventChange["status"]>([
    "queued",
    "verifying",
    "checking",
    "merging",
    "stuck",
    "failed",
  ])
  const observable = [...changes].filter(
    (entry): entry is [string, EventChange & { commit: string; tip: string }] =>
      OBSERVABLE_STATUSES.has(entry[1].status) && entry[1].commit !== undefined && entry[1].tip !== undefined,
  )
  const offTarget = await offTheTarget(git, [...new Set(observable.map(([, change]) => change.commit))], target)
  const onTarget = observable.filter(([, change]) => !offTarget.has(change.commit))
  // An ancestor excludes fewer target commits than its descendant. Record lower
  // stacked changes first, independent of branch names or commit timestamps.
  const ordered = await Promise.all(
    onTarget.map(async (entry) => {
      const count =
        onTarget.length < 2 ? "0" : (await git(["rev-list", "--count", `${entry[1].commit}..${target}`])).trim()
      const distance = Number(count)
      if (count === "" || !Number.isSafeInteger(distance) || distance < 0) {
        throw new Error(
          `${entry[0]}@${entry[1].commit}: invalid target distance to ${target}: ${JSON.stringify(count)}`,
        )
      }
      return { entry, distance }
    }),
  )
  ordered.sort((left, right) => right.distance - left.distance)
  const deliveredCommits = new Set<string>()
  // #42230 review F4 (@cto 5262b5a3): the round reads only live chains, but an observed change's recorded base can rest
  // on a delivery older than the archive's age: branch B opened below A's merge, A ended and was archived, then B's
  // commit lands on target. So a round that observes one reads the archived chains too, as every round did before
  // #42230. A round with nothing observed on target, nearly all of them, still reads nothing archived.
  const deliveredFrom =
    ordered.length === 0
      ? []
      : (await withRemoteSeam("observedRead", () => listChangeHistories(store, queue, { branches: "all" }))).histories
  for (const [branch, history] of deliveredFrom) {
    for (const segment of enumerateChangeSegments(history.events, changesRef(queue, branch), store.repo)) {
      for (const event of segment.events) {
        if (event.type !== "merged") continue
        const point = trailer(event, "Commit")
        if (point === undefined) throw new Error(`validated merged event ${event.id} has no Commit`)
        deliveredCommits.add(point)
        deliveredCommits.add(segment.head)
      }
    }
  }
  for (const {
    entry: [branch, change],
  } of ordered) {
    const range = `${change.commit}..${target}`
    const [ancestryRows, firstParentRows] = await Promise.all([
      git(["rev-list", "--reverse", "--topo-order", "--ancestry-path", "--parents", range]),
      git(["rev-list", "--first-parent", range]),
    ])
    const ancestry = ancestryRows
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.trim().split(/\s+/u))
    const firstParents = new Set(
      firstParentRows
        .trim()
        .split("\n")
        .filter((line) => line !== ""),
    )
    const row = ancestry.find(([commit]) => commit !== undefined && firstParents.has(commit))
    if (change.commit !== target && row === undefined) {
      throw new Error(
        `${branch}: observed source ${change.commit} is on target ${target} but has no delivery intersection (${ancestry.length} ancestry rows, ${firstParents.size} first-parent rows)`,
      )
    }
    const merge = row?.[1] === change.commit ? change.commit : (row?.[0] ?? change.commit)
    const opened = histories
      .get(branch)
      ?.events.findLast((event) => event.type === "opened" && trailer(event, "Commit") === change.commit)
    let sourceBase = opened === undefined ? undefined : trailer(opened, "Base")
    if (sourceBase !== undefined) {
      const introduced = (await git(["rev-list", "--topo-order", `${sourceBase}..${change.commit}`])).trim().split("\n")
      const deliveredBase = introduced.find((point) => deliveredCommits.has(point))
      if (deliveredBase !== undefined) {
        if (!(await isAncestor(git, deliveredBase, change.commit))) {
          throw new Error(
            `${branch}: recorded delivered source ${deliveredBase} is not an ancestor of submitted head ${change.commit}`,
          )
        }
        sourceBase = deliveredBase
      }
    }
    const selectedTip = change.tip
    try {
      const landedGitlinks = (await readCommitSubmodules(seamProcess(git, options.repo), options.repo, merge)).map(
        ({ path, target }) => ({ path, target }),
      )
      const written = await appendOwnedChange("mergedWrite", store, queue, branch, selectedTip, {
        type: "merged",
        at: new Date(),
        commit: merge,
        ...(sourceBase === undefined ? {} : { base: sourceBase }),
        landedGitlinks,
        reason: `observed on target at ${merge}`,
        title: `merged ${branch}`,
        run: log.id,
      })
      const ended = await readChange(branch, "offTargetStatus")
      if (ended.status !== "merged" || ended.tip !== written || ended.ending?.id !== written) {
        throw new Error(
          `event queue ${url}#${queue}: observed merge for ${branch} wrote ${written} but read back ${ended.status} at ${ended.tip ?? "no tip"}`,
        )
      }
      changes.set(branch, ended)
      deliveredCommits.add(merge)
      deliveredCommits.add(change.commit)
      observedMerged.push(branch)
      await tell(branch, "merged", written)
      log.write({
        kind: "change",
        branch,
        head: change.commit,
        decision: "merged",
        reason: `already on target at ${merge}`,
      })
      await deleteMergedBranch(branch, change.commit)
    } catch (error) {
      let current
      try {
        current = await readChange(branch, "offTargetStatus")
      } catch (readError) {
        throw new AggregateError(
          [error, readError],
          `event queue ${url}#${queue}: ${branch} observed-merge decision failed and its current chain could not be read`,
        )
      }
      current = await rivalOrThrow(branch, selectedTip, current, error)
      changes.set(branch, current)
      log.write({
        kind: "discarded",
        branch,
        head: change.commit,
        reason: `change advanced to ${current.status} at ${current.tip ?? "no tip"} while this round recorded its target merge: ${error instanceof Error ? error.message : String(error)}`,
      })
      if (current.status === "merged") {
        if (current.merge === undefined) throw new Error(`validated merged change ${branch} has no merge commit`)
        if (current.commit === undefined) throw new Error(`validated merged change ${branch} has no submitted head`)
        deliveredCommits.add(current.merge)
        deliveredCommits.add(current.commit)
        observedMerged.push(branch)
      }
    }
  }
  const open: {
    branch: string
    status: string
    since: Date
    commit: string
    tip: string
    reason?: string
    issue?: string
    submitter?: string
  }[] = []
  for (const row of eventRows(changes)) {
    if (row.position === undefined) continue
    const branch = row.branch
    if (options.only !== undefined && (options.only.branch !== branch || options.only.head !== row.head)) continue
    const change = changes.get(branch)
    if (change === undefined) throw new Error(`event queue ${url}#${queue}: missing projected change ${branch}`)
    // #43659: only a deferral the LONG tier owns waits for it. A stop-time
    // deferral is a change no check judged, so the plain normal tier must run
    // it again in the next round instead of stranding it.
    if (options.tier === "long") {
      if (change.deferred === undefined) continue
    } else if (change.deferred !== undefined && change.deferred.stopTime !== true) {
      continue
    }
    if (change.since === undefined || change.commit === undefined || change.tip === undefined) {
      throw new Error(`event queue ${url}#${queue}: open change ${branch} lacks its opening time, commit or tip`)
    }
    open.push({
      branch,
      status: row.state,
      since: change.since,
      commit: change.commit,
      tip: change.tip,
      reason: change.reason,
      issue: change.issue,
      submitter: change.submitter,
    })
  }
  const endDeletedChange = async (selected: (typeof open)[number]): Promise<void> => {
    const { branch, commit: head } = selected
    let tip = selected.tip
    try {
      tip = await appendOwnedChange("cancelledWrite", store, queue, branch, tip, {
        type: "cancelled",
        at: new Date(),
        commit: head,
        reason: "deleted",
        title: `${branch} absent from remote`,
      })
      const ended = await readChange(branch, "deletedStatus")
      if (ended.status !== "cancelled" || ended.reason !== "deleted" || ended.commit !== head || ended.tip !== tip) {
        throw new Error(
          `event queue ${url}#${queue}: deleted branch ${branch} wrote ${tip} but read back ${ended.status} at ${ended.tip ?? "no tip"}`,
        )
      }
      log.write({ kind: "change", branch, head, decision: "cancelled", reason: "branch absent from remote" })
      await tell(branch, "cancelled", tip)
    } catch (error) {
      let current
      try {
        current = await readChange(branch, "deletedStatus")
      } catch (readError) {
        throw new AggregateError(
          [error, readError],
          `event queue ${url}#${queue}: ${branch} deletion decision failed and its current chain could not be read`,
        )
      }
      current = await rivalOrThrow(branch, tip, current, error)
      log.write({
        kind: "discarded",
        branch,
        head,
        reason: `change advanced to ${current.status} at ${current.tip ?? "no tip"} while this round ended its deleted branch: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  const repaired = await repairMissingBranchHeads(
    // The round's opening listing. A branch it lacks is confirmed by the exact live probe below before the change
    // is treated as deleted, exactly as an omission from the old broad listing was.
    listedUnder("refs/heads/"),
    open.map(({ branch, since }) => ({ branch, openedAt: since.getTime() })),
    store.remote,
    (exact) => withRemoteSeamGap("headRepairProbe", () => refsList(exact)),
    options.now ?? Date.now,
    options.branchDeletionGraceMs,
  )
  log.write({
    kind: "observation",
    subject: "branch-list-omissions",
    count: repaired.omissions.length,
    branches: repaired.omissions.map((row) => row.branch),
  })
  for (const row of repaired.omissions) log.write({ kind: "observation", subject: "branch-list-omission", ...row })
  const branchHeads = repaired.heads
  const unconfirmed = new Set(repaired.omissions.filter((row) => row.protected).map((row) => row.branch))
  const remaining: typeof open = []
  for (const selectedChange of open) {
    // A merging marker owns this chain until its frozen landing settles, even
    // when the submitter deleted the branch name during a killed run.
    if (
      selectedChange.status === "merging" ||
      unconfirmed.has(selectedChange.branch) ||
      branchHeads.has(`refs/heads/${selectedChange.branch}`)
    ) {
      remaining.push(selectedChange)
    } else {
      await endDeletedChange(selectedChange)
    }
  }
  // THE LINE, journaled on every round (25669, @cto d3af5793): the waiting count
  // is the number the stall threshold is tuned from, and the service reads the
  // same reading off the outcome.
  const oldest = remaining.reduce<(typeof remaining)[number] | undefined>(
    (earliest, change) => (earliest === undefined || change.since < earliest.since ? change : earliest),
    undefined,
  )
  const roundLine: RoundLine = {
    waiting: remaining.length,
    ...(oldest === undefined ? {} : { oldest: { branch: oldest.branch, openedAt: oldest.since.toISOString() } }),
    ...(lastJudgedMs === undefined ? {} : { lastJudgedAt: new Date(lastJudgedMs).toISOString() }),
  }
  journalLine(roundLine)
  read.line = roundLine
  const writeStuckStop = async (
    branch: string,
    head: string,
    event: string,
    reason: string,
    next?: string,
  ): Promise<void> => {
    const current = await readOps("stuckOpsRead")
    if (
      current.stop?.cause === "stuck" &&
      current.stop.change?.branch === branch &&
      current.stop.change.head === head
    ) {
      if (current.stop.change.event === undefined || current.stop.change.event === event) return
    }
    if (current.stop !== undefined) {
      log.write({
        kind: "observation",
        subject: "stuck-stop-held-by-another-pause",
        branch,
        head,
        standing: current.stop.sha,
      })
      return
    }
    await withRemoteSeamGap("stuckPausedWrite", () =>
      writeQueueEvent(store, queue, {
        type: "paused",
        at: new Date(),
        by: "yrd",
        cause: "stuck",
        change: { branch, head, event },
        reason,
        next: next === undefined ? stuckCures(branch) : `${next}; ${stuckCures(branch)}`,
      }),
    )
  }
  let transientProbe: string | undefined
  const standing = remaining.find((change) => change.status === "stuck")
  if (standing !== undefined) {
    const retryNamedStuck =
      options.foreground === true && options.only?.branch === standing.branch && options.only.head === standing.commit
    const retryTransient = isTransientPushHold(standing.reason)
    if (
      !retryNamedStuck &&
      !retryTransient &&
      !(await withRemoteSeamGap("resumeRead", () =>
        queueResumedAfter(store, queue, standing.branch, histories.get(standing.branch)),
      ))
    ) {
      const stuckEvent = histories.get(standing.branch)?.events.findLast((event) => event.type === "stuck")
      if (stuckEvent === undefined) {
        throw new Error(`${changesRef(queue, standing.branch)}: standing stuck has no event`)
      }
      await writeStuckStop(
        standing.branch,
        standing.commit,
        stuckEvent.id,
        standing.reason ?? "queue could not judge this change",
      )
      writeStuck(standing.branch, standing.commit, {
        code: "yrd-stuck-held",
        subject: standing.reason ?? "queue could not judge this change",
        via: "held change",
        next: "inspect the standing stuck event and repair its cause before resuming the queue",
      })
      return result(2, observedMerged, [], [standing.branch])
    }
    if (retryTransient) {
      transientProbe = standing.branch
      log.write({
        kind: "observation",
        subject: "transient-push-probe",
        branch: standing.branch,
        head: standing.commit,
        reason: standing.reason,
      })
    } else {
      log.write({
        kind: "observation",
        subject: "queue-resumed",
        branch: standing.branch,
        head: standing.commit,
        reason: "queue resumed",
      })
    }
  }
  // queue-30s phase 0(e), @cto design section 9: a change marked `fixes-main` goes next among the waiting changes,
  // after a standing stuck change and after the round already running (this round reads the mark at its start). The
  // mark binds to the head it names; every round that reads it says what it did in the journal, which is the audit
  // record of the self-declared marker. A one-change `yrd merge` round leaves the mark for the line.
  let markedFirst = remaining
  if (options.only === undefined) {
    let mark: FixesMainMark | undefined
    try {
      mark = readFixesMainMark(options.workdir, queue)
    } catch (error) {
      log.write({
        kind: "warning",
        subject: "fixes-main-unreadable",
        error: messageOf(error),
        next: "the round goes on unmarked; `yrd queue mark --clear` moves the unreadable mark aside",
      })
    }
    if (mark !== undefined) {
      const marked = mark
      const waiting = remaining.find((change) => change.branch === marked.branch)
      const decision = decideFixesMainMark(
        marked,
        options.fixesMainMarkers,
        changes.get(marked.branch),
        waiting !== undefined,
      )
      const said = { branch: marked.branch, head: marked.head, by: marked.by, cures: marked.cures, markedAt: marked.at }
      if (decision.kind === "apply" && waiting !== undefined) {
        // A change already merging (left in the line by the orphan check) keeps its place ahead of the mark.
        const merging = remaining.filter((change) => change.status === "merging" && change !== waiting)
        markedFirst = [
          ...merging,
          waiting,
          ...remaining.filter((change) => change !== waiting && !merging.includes(change)),
        ]
        log.write({ kind: "observation", subject: "fixes-main-first", ...said })
      } else if (decision.kind === "wait") {
        log.write({ kind: "observation", subject: "fixes-main-waiting", ...said, detail: decision.detail })
      } else if (decision.kind === "settle") {
        // A string is the settled file; undefined, another hand got there first; null, the settle failed (warned above).
        let settled: string | undefined | null
        try {
          settled = settleFixesMainMark(options.workdir, marked, decision.outcome, decision.detail)
        } catch (error) {
          // A mark never stalls a round (@cto d3797538, @dev/5 0b70278f): the failed settle is said and retried next round.
          log.write({
            kind: "warning",
            subject: "fixes-main-settle-failed",
            ...said,
            outcome: decision.outcome,
            error: messageOf(error),
            next: "the next round decides again; `yrd queue mark` shows what stands",
          })
          settled = null
        }
        if (typeof settled === "string") {
          log.write({
            kind: "observation",
            subject: "fixes-main-settled",
            ...said,
            outcome: decision.outcome,
            detail: decision.detail,
            file: settled,
          })
        } else if (settled === undefined) {
          log.write({
            kind: "observation",
            subject: "fixes-main-unsettled",
            ...said,
            detail: "another hand settled or replaced the mark first",
          })
        }
      }
    }
  }
  // hh 42589 (@cto a44f5c7d): a withdraw request set aside unread may have withdrawn this branch, so its merge waits
  // until someone removes or repairs it; the rest of the line goes on. Said every round it holds.
  markedFirst = markedFirst.filter((change) => {
    const unreadable = unreadableWithdrawFor(options.workdir, queue, change.branch)
    if (unreadable === undefined) return true
    log.write({
      kind: "warning",
      subject: "merge-held-unreadable-withdraw",
      branch: change.branch,
      file: unreadable.file,
      reason: `merges held: unreadable withdraw request ${unreadable.file}; remove or repair it`,
    })
    return false
  })
  // hh #43233 (@cto bf5a0524, a19c8fd2): while the service defers its relaunch for a runtime pin move, a change whose
  // own commits touch one of those pins stays waiting: the code that would judge it is older than the queue code
  // already on the target. It is set aside with the hold's reason (the train's own row), and the service relaunches
  // before the next round, where the new code merges it. Its own commits are the merge base with the target to its
  // head, so a change cut before the move is not held for the move itself.
  const hold = options.hold
  if (hold !== undefined && hold.paths.length > 0 && target !== undefined) {
    const kept: typeof markedFirst = []
    for (const change of markedFirst) {
      const head = change.commit
      if (head !== undefined) {
        const base = (await git(["merge-base", target, head])).trim()
        const touched = (await git(["diff", "--name-only", "--no-renames", base, head, "--", ...hold.paths])).trim()
        if (touched !== "") {
          heldChanges.push(change.branch)
          deferredChanges.push(change.branch)
          log.write({
            kind: "observation",
            subject: "train-member-set-aside",
            branch: change.branch,
            head,
            reason: hold.reason,
            movesTo: "next round",
          })
          continue
        }
      }
      kept.push(change)
    }
    markedFirst = kept
  }
  const line =
    standing === undefined
      ? markedFirst
      : [standing, ...markedFirst.filter((change) => change.branch !== standing.branch)]
  roundRead = line
  const failed: string[] = []
  const holdTransientPublication = async (
    branch: string,
    head: string,
    marker: string,
    hit: TransientPush5xx,
    via: string,
    already: Readonly<{ status: string; reason?: string }>,
  ): Promise<QueueRunOutcome> => {
    const request = hit.requestId === undefined ? "" : `; Request ID: ${hit.requestId}`
    const oneLine =
      `${branch}: ${TRANSIENT_PUSH_HOLD} on ${via} at ${marker}: ${hit.line}${request}; ` +
      "the queue retries this publication on its own cadence"
    if (already.status === "stuck" && isTransientPushHold(already.reason)) {
      log.write({
        kind: "warning",
        subject: "transient-push-5xx",
        branch,
        head,
        marker,
        requestId: hit.requestId,
        line: hit.line,
        reason: "hold remains; probe still 5xx",
      })
      return result(0, observedMerged, failed, [branch])
    }
    if (via === "change-ref publication") {
      // The atomic push that would carry a stuck event IS the one that just
      // failed (28793): record the hold locally, do not push again, and let the
      // next round retry the publication. The change keeps its standing status.
      writeStuck(branch, head, {
        code: "yrd-publication-5xx",
        subject: oneLine,
        via,
        next: "nothing: the queue retries this publication on its own cadence; no resume is needed",
        saw: hit.line,
      })
      return result(0, observedMerged, failed, [branch])
    }
    const ended = await appendOwnedChange("heldPublicationWrite", store, queue, branch, marker, {
      type: "stuck",
      at: new Date(),
      reason: oneLine,
    })
    await tell(branch, "stuck", ended)
    writeStuck(branch, head, {
      code: "yrd-publication-5xx",
      subject: oneLine,
      via,
      next: "nothing: the queue retries this publication on its own cadence; no resume is needed",
      saw: hit.line,
    })
    return result(0, observedMerged, failed, [branch])
  }
  let publishQueueTip = queueState.tip
  // Reuse a fresh tip only when the entire gap consists of notification records.
  const publishOverNotifications = async <T>(
    branch: string,
    head: string,
    attempt: (queueTip: string) => Promise<T>,
  ): Promise<T> => {
    for (let retries = 0; ; retries++) {
      try {
        return await attempt(publishQueueTip)
      } catch (error) {
        if (
          retries >= NOTIFIED_PUBLISH_RETRIES ||
          !(error instanceof Conflict) ||
          !error.refs.includes(queueRef(queue)) ||
          error.refs.includes(changesRef(queue, branch))
        ) {
          throw error
        }
        const fresh = await readOps("notifiedRetryOpsRead")
        if (fresh.queue.tip === publishQueueTip) throw error
        const movers = await withRemoteSeamGap("notifiedRetryMovers", () =>
          queueEventsAbove(store, queue, publishQueueTip, fresh.queue.tip),
        )
        if (movers === undefined || movers.length === 0 || movers.some((event) => event.type !== "notified")) {
          throw error
        }
        log.write({
          kind: "warning",
          subject: "queue-notified-retry",
          branch,
          head,
          ref: queueRef(queue),
          expected: publishQueueTip,
          actual: fresh.queue.tip,
          notified: movers.length,
          attempt: retries + 1,
          reason: `${queueRef(queue)} advanced from ${publishQueueTip} to ${fresh.queue.tip} by ${String(movers.length)} notified event(s) only while judging ${branch}; publishing again on the fresh tip`,
        })
        operational = fresh
        publishQueueTip = fresh.queue.tip
      }
    }
  }
  const stopRejectedMerge = async (
    branch: string,
    head: string,
    marker: string,
    parent: string,
    rejection: Readonly<{ reason: string; remoteReasons: readonly string[] }>,
  ): Promise<QueueRunOutcome> => {
    const ref = changesRef(queue, branch)
    const description =
      `${branch}: remote rejected merge publication for ${ref} at ${marker}, target parent ${parent}: ` +
      `${rejection.reason}; reasons: ${rejection.remoteReasons.join("; ")}`
    const oneLine = description.replace(/\s+/gu, " ").trim()
    let ended: string
    try {
      ended = await appendOwnedChange("rejectedMergeWrite", store, queue, branch, marker, {
        type: "stuck",
        at: new Date(),
        reason: oneLine,
      })
    } catch (stuckError) {
      if (stuckError instanceof Conflict) {
        log.write({
          kind: "discarded",
          branch,
          head,
          ref,
          marker,
          reason: `remote rejected the merge, then a rival moved ${ref} before its stuck event: ${stuckError.message}`,
        })
        return result(failed.length > 0 ? 1 : 0, observedMerged, failed)
      }
      if (!(stuckError instanceof PublicationRejected)) throw stuckError
      log.write({
        kind: "warning",
        subject: "publication-rejected-stuck-refused",
        branch,
        head,
        ref,
        marker,
        targetParent: parent,
        reason: `merge refusal: ${rejection.reason}; stuck event refusal: ${stuckError.message}`,
      })
      return result(2, observedMerged, failed, [branch])
    }
    try {
      await writeStuckStop(branch, head, ended, oneLine)
    } catch (stuckError) {
      if (!(stuckError instanceof PublicationRejected)) throw stuckError
      log.write({
        kind: "warning",
        subject: "publication-rejected-stuck-refused",
        branch,
        head,
        ref,
        marker,
        targetParent: parent,
        reason: `merge refusal: ${rejection.reason}; pause event refusal: ${stuckError.message}`,
      })
      return result(2, observedMerged, failed, [branch])
    }
    await tell(branch, "stuck", ended)
    writeStuck(branch, head, {
      code: "yrd-publication-rejected",
      subject: oneLine,
      via: "merge publication",
      next: "repair the remote rejection, then resume the queue",
      saw: rejection.remoteReasons.join("; "),
    })
    return result(2, observedMerged, failed, [branch])
  }
  const rejectMergePublication = async (
    branch: string,
    head: string,
    marker: string,
    parent: string,
    current: Readonly<{ status: string; reason?: string }>,
    error: PublicationRejected,
  ): Promise<QueueRunOutcome> => {
    const ref = changesRef(queue, branch)
    const hit = matchTransientPush5xx([error.message, error.detail, ...error.reasons].join("\n"))
    if (hit !== undefined) {
      return holdTransientPublication(branch, head, marker, hit, "merge publication", current)
    }
    log.write({
      kind: "warning",
      subject: "publication-rejected",
      branch,
      head,
      ref,
      marker,
      targetParent: parent,
      reason: error.message,
      remoteReasons: error.reasons,
    })
    return stopRejectedMerge(branch, head, marker, parent, { reason: error.message, remoteReasons: error.reasons })
  }
  const noteVerifiedVerdict = (
    branch: string,
    head: string,
    review: Extract<NonNullable<Awaited<ReturnType<typeof reviewPublication>>>, { kind: "go" }>,
  ): void => {
    const equivalence =
      review.approvedHead === head
        ? ""
        : `; approved ${review.approvedHead} ≡ submitted ${head} (same files; target, review class and evidence unchanged)`
    log.write({
      kind: "observation",
      subject: "publication-cto-verdict",
      branch,
      head,
      approvedHead: review.approvedHead,
      verdictId: review.receipt,
      reason: `verified CTO verdict ${review.receipt} from ${review.journalPath}${equivalence}${review.readerRevision === undefined ? "" : ` (gate reader at ${review.readerRevision})`}`,
    })
  }
  const publish = async (
    branch: string,
    head: string,
    candidate: string,
    marker: string,
    reason?: string,
    freshInRound = false,
  ): Promise<QueueRunOutcome | undefined> => {
    const current = await readHeldChange(branch, "publishStatus")
    if (current.tip !== marker) {
      log.write({
        kind: "discarded",
        branch,
        head,
        reason: discardedJudgementReason(current, "marker moved before child publication"),
      })
      return result(failed.length > 0 ? 1 : 0, observedMerged, failed)
    }
    // @cto ad1865f6: the intent is read AGAIN here, immediately before this merge would be
    // published, so a change withdrawn while its checks ran is stopped instead of landing.
    const stopped = await stopIfWithdrawn(branch, head, "withdraw-intent-before-publish")
    if (stopped !== undefined) return stopped
    const parent = (await git(["show", "-s", "--format=%P", candidate])).trim().split(/\s+/u)[0]
    if (parent === undefined || parent === "") throw new Error(`candidate ${candidate} has no target parent`)
    const ref = changesRef(queue, branch)
    const review = await reviewPublication(
      git,
      { ...options, target: { ...options.target, remote: url } },
      { head, candidate, targetParent: parent, receipt: current.ctoVerdict },
    )
    if (review?.kind === "refuse") {
      const refusal = `${branch}@${head}: @gate/yrd-cto-verdict ${review.reason.replace(/\s+/gu, " ")}`
      const ended = await appendOwnedChange("publicationReviewRefused", store, queue, branch, marker, {
        type: "failed",
        at: new Date(),
        reason: refusal,
      })
      await tell(branch, "failed", ended)
      log.write({ kind: "change", branch, head, decision: "failed", reason: refusal })
      failed.push(branch)
      return result(1, observedMerged, failed)
    }
    if (review?.kind === "go") noteVerifiedVerdict(branch, head, review)
    const workflowApproval =
      review?.kind === "go" && review.workflows !== undefined
        ? {
            remote: options.target.remote,
            ref: `refs/heads/${queue}`,
            head,
            candidate,
            base: parent,
            expect: parent,
            receipt: review.receipt,
          }
        : undefined
    if (current.since === undefined) throw new Error(`${ref} at ${marker} has no opened time for rejection history`)
    const priorRejection = recentPublicationRejected(dirname(log.path), ref, marker, parent, current.since)
    if (
      priorRejection !== undefined &&
      matchTransientPush5xx([priorRejection.reason, ...priorRejection.remoteReasons].join("\n")) === undefined
    ) {
      return stopRejectedMerge(branch, head, marker, parent, priorRejection)
    }
    const noteTransient = (attempt: TransientPushAttempt, probeError?: string): void => {
      log.write({
        kind: "warning",
        subject: "transient-push-5xx",
        branch,
        head,
        ref,
        marker,
        attempt: attempt.attempt,
        requestId: attempt.requestId,
        line: attempt.line,
        repository: attempt.repository,
        ...(probeError === undefined ? {} : { probeError }),
      })
    }
    let child
    try {
      child = await publishWithTransientRetry(
        () =>
          seamStep({ branch, head, name: "publish", phase: "merge" }, () =>
            publishCheckedChildren({
              reportGitAuthCure: options.reportGitAuthCure,
              git,
              cwd: options.repo,
              candidate,
              remote: options.target.remote,
              branch: queue,
              marker: { ref: changesRef(queue, branch), tip: marker },
              process: options.process,
              env: options.env,
              hooksPath,
              gitOptions,
            }),
          ),
        {
          repository: options.repo,
          ref,
          text: childPushRetryText,
          note: noteTransient,
        },
      )
    } catch (error) {
      const after = await readChange(branch, "publishedStatus")
      const rival = await rivalOrThrow(branch, marker, after, error)
      log.write({ kind: "discarded", branch, head, reason: discardedJudgementReason(rival, error) })
      return result(failed.length > 0 ? 1 : 0, observedMerged, failed)
    }
    let refusal: string | undefined
    if (child.state === "recompose") {
      // Count the recorded deferrals for this submission, including across service restarts.
      const history = await readHistory(branch, marker, "componentRecomposeHistory")
      const opened = history.findLastIndex((event) => event.type === "opened")
      const priorMoves = history.slice(opened + 1).flatMap((event) => {
        if (event.type !== "verifying") return []
        const recorded = event.props.find(([key]) => key === EVENT_TRAILERS.reason)?.[1]
        return recorded?.startsWith(COMPONENT_FORWARD_MOVE_REASON) ? [recorded] : []
      })
      const reason = trailerReason(`${COMPONENT_FORWARD_MOVE_REASON}${child.evidence}`)
      if (priorMoves.length < COMPONENT_RECOMPOSE_LIMIT) {
        await appendOwnedChange("frozenComponentWrite", store, queue, branch, marker, {
          type: "verifying",
          at: new Date(),
          commit: candidate,
          reason,
        })
        log.write({ kind: "change", branch, head, decision: "deferred", reason })
        return result(failed.length > 0 ? 1 : 0, observedMerged, failed, [], [branch])
      }
      const moves = [...priorMoves, reason].map((recorded) => recorded.slice(COMPONENT_FORWARD_MOVE_REASON.length))
      refusal = `component recomposition limit (${COMPONENT_RECOMPOSE_LIMIT}) reached: ${moves.join(" | ")}`
    } else if (child.state === "refused") {
      const hit = matchTransientPush5xx(childPushRetryText(child))
      if (hit !== undefined) {
        return holdTransientPublication(branch, head, marker, hit, "component publication", current)
      }
      refusal = child.evidence
    }
    if (refusal !== undefined) {
      const description =
        `${branch}: frozen component publication for ${candidate} refused: ${refusal}; ` +
        "repair the named component remote/ref, then resume the queue"
      const oneLine = description.replace(/\s+/gu, " ").trim()
      const ended = await appendOwnedChange("refusedPublicationWrite", store, queue, branch, marker, {
        type: "stuck",
        at: new Date(),
        reason: oneLine,
      })
      await writeStuckStop(branch, head, ended, oneLine)
      await tell(branch, "stuck", ended)
      writeStuck(branch, head, {
        code: "yrd-publication-refused",
        subject: oneLine,
        via: "component publication",
        next: "repair the named component remote/ref, then resume the queue",
        saw: refusal,
      })
      return result(2, observedMerged, failed, [branch])
    }
    let preparedMerge: StagedMerge | undefined
    let ended: string | undefined
    try {
      const stagedMerge = await publishWithTransientRetry<StagedMerge>(
        (prepared) =>
          seamStep({ branch, head, name: "merge", phase: "merge" }, () =>
            publishOverNotifications(branch, head, (queueTip) =>
              withWorkflowPublication(workflowApproval, () =>
                appendOwnedMergeOnce(
                  (staged) => {
                    preparedMerge = staged
                    prepared(staged)
                  },
                  branch,
                  marker,
                  {
                    at: new Date(),
                    commit: candidate,
                    targetExpect: parent,
                    queueTip,
                    run: log.id,
                    ...(reason === undefined ? {} : { reason }),
                  },
                ),
              ),
            ),
          ),
        {
          repository: options.target.remote,
          ref,
          note: noteTransient,
          // The same ambiguous-5xx probe the change path carries (28793, @cto): a
          // 500 after the atomic push landed returns the staged merge instead of
          // re-running it, so the merge is never duplicated nor the lease lost.
          landed: async (candidate) => {
            const remote = await withRemoteSeamGap("mergeLandedProbe", () =>
              readRemoteCommit(git, options.target.remote, ref),
            )
            if (remote === undefined || remote !== candidate.oid) return undefined
            if (runNumber === undefined && candidate.number !== undefined) {
              recordRunNumber(candidate.number)
            }
            return candidate
          },
        },
      )
      // The landed probe can return a staged merge without re-running the append,
      // so name it here too: rivalOrThrow reads `owned` to tell this round's own
      // merge from a rival's in a later same-round conflict on the change ref.
      owned.add(stagedMerge.oid)
      // Both refs moved in the same leased write. A later slot still compares
      // against this exact fence, so a competing operator change can win.
      publishQueueTip = stagedMerge.queueTip
      ended = stagedMerge.oid
    } catch (error) {
      if (error instanceof QueuePaused) {
        // The operator stopped the line after this round read its authority. Hold it as state, not a stuck run.
        log.write({ kind: "pause", reason: error.pause.reason, by: error.pause.by, sha: error.pause.sha })
        return result(failed.length > 0 ? 1 : 0, observedMerged, failed, [], [branch], {
          ring: "pause",
          says: error.pause.reason,
          what: error.pause,
        })
      }
      if (error instanceof PublicationRejected) {
        return rejectMergePublication(branch, head, marker, parent, current, error)
      }
      // Stage/write failures have no candidate event to reconcile and must
      // keep their original error. Only a publication attempt can be unknown.
      if (preparedMerge === undefined && !(error instanceof Conflict)) throw error
      if (error instanceof Conflict && error.refs.includes(queueRef(queue)) && !error.refs.includes(ref)) {
        const fresh = await readOps("publishOpsRead")
        if (fresh.queue.tip === publishQueueTip) throw error
        log.write({
          kind: "warning",
          subject: "queue-lease-lost",
          branch,
          head,
          ref: queueRef(queue),
          expected: publishQueueTip,
          actual: fresh.queue.tip,
          reason: `${queueRef(queue)} advanced from ${publishQueueTip} to ${fresh.queue.tip} while judging ${branch}: ${error.message}`,
        })
        if (fresh.stop !== undefined && !namedRound) {
          log.write({ kind: "pause", reason: fresh.stop.reason, by: fresh.stop.by, sha: fresh.stop.sha })
          return result(0, observedMerged, failed, [], [branch], {
            ring: "pause",
            says: fresh.stop.reason,
            what: fresh.stop,
          })
        }
        // A resume or override changes the authority used to judge this candidate.
        // The next service round rechecks it against the fresh operational state.
        return result(0, observedMerged, failed, [], [branch])
      }
      // A lease refusal on the queue tip is an authority change, not a transport
      // failure on this change chain. A lost target lease is the root race the
      // moved-target branch below records as `verifying` and retries. A Conflict
      // with no named refs has an unknown outcome, so it needs the readback below.
      if (
        error instanceof Conflict &&
        error.refs.length > 0 &&
        !error.refs.includes(ref) &&
        !error.refs.includes(targetRef)
      ) {
        throw error
      }
      let after: EventChange
      try {
        const present = (await withRemoteSeamGap("conflictChainReadback", () => refsList(ref))).get(ref)
        if (present === undefined) {
          log.write({
            kind: "warning",
            subject: "inconsistent-missing-chain",
            branch,
            head,
            ref,
            marker,
            reason: `${ref} disappeared after publication of ${branch} at ${marker}: ${error instanceof Error ? error.message : String(error)}`,
          })
          return undefined
        }
        after = await readChange(branch, "postMergeStatus")
      } catch (readError) {
        log.write({
          kind: "warning",
          subject: "round-read-failed",
          branch,
          head,
          ref,
          reason: `publication failed: ${error instanceof Error ? error.message : String(error)}; remote reread failed: ${readError instanceof Error ? readError.message : String(readError)}`,
        })
        throw new QueueAuthorityUnreadable(ref, readError, error)
      }
      if (after.tip !== marker) {
        if (after.tip === undefined) {
          log.write({
            kind: "warning",
            subject: "inconsistent-missing-chain",
            branch,
            head,
            ref,
            marker,
            reason: `${ref} has no tip after publication of ${branch} at ${marker}`,
          })
          return undefined
        }
        let successor: string | undefined
        try {
          const history = await readHistory(branch, after.tip, "afterHistory")
          const at = history.findIndex((event) => event.id === marker)
          successor = at < 0 ? undefined : history[at + 1]?.id
        } catch (readError) {
          log.write({
            kind: "warning",
            subject: "round-read-failed",
            branch,
            head,
            ref,
            reason: `publication failed: ${error instanceof Error ? error.message : String(error)}; remote reread failed: ${readError instanceof Error ? readError.message : String(readError)}`,
          })
          throw new QueueAuthorityUnreadable(ref, readError, error)
        }
        if (preparedMerge !== undefined && successor === preparedMerge.oid) {
          const mergedSha = preparedMerge.oid
          owned.add(mergedSha)
          publishQueueTip = preparedMerge.queueTip
          if (runNumber === undefined && preparedMerge.number !== undefined) recordRunNumber(preparedMerge.number)
          await finishPublishedMerge({ branch, head, candidate, marker, ending: mergedSha, recovered: true })
          return result(failed.length > 0 ? 1 : 0, [...observedMerged, branch], failed, [], [], undefined, candidate)
        }
        if (successor === undefined) {
          log.write({
            kind: "warning",
            subject: "inconsistent-change-chain",
            branch,
            head,
            ref,
            marker,
            actual: after.tip,
            reason: `${ref} advanced to ${after.tip} but its history has no successor after ${marker}; publication error: ${error instanceof Error ? error.message : String(error)}`,
          })
          return undefined
        }
        log.write({
          kind: "discarded",
          branch,
          head,
          ref: changesRef(queue, branch),
          expected: marker,
          actual: after.tip,
          reason: discardedJudgementReason(after, error),
        })
        return undefined
      }
      const movedTarget = (await withRemoteSeamGap("movedTargetReadback", () => refsList(targetRef))).get(targetRef)
      if (movedTarget === undefined) {
        throw new Error(`event queue ${url}#${queue}: target disappeared after component publication`, { cause: error })
      }
      if (movedTarget === parent) {
        const typedRefusal = error instanceof Conflict && error.refs.includes(ref)
        if (after.since === undefined) throw new Error(`${ref} at ${marker} has no opened time for bounded CAS history`)
        const count =
          (typedRefusal
            ? recentCasRefusals(dirname(log.path), ref, marker, after.since)
            : recentPublicationNotLanded(dirname(log.path), ref, marker, after.since)) + 1
        const cause = error instanceof Error ? error.message : String(error)
        const warning =
          `${branch}: publication ${typedRefusal ? "CAS refused" : "did not land"} for ${ref} at ${marker} (${String(count)} consecutive); ` +
          `target ${targetRef} remains ${parent}; retry after this round: ${cause}`
        log.write({
          kind: "warning",
          subject: typedRefusal ? "cas-refused" : "publication-not-landed",
          branch,
          head,
          ref,
          marker,
          expected: marker,
          actual: after.tip,
          count,
          reason: warning,
        })
        if (count >= 3) {
          if (typedRefusal) {
            if (read.line === undefined) throw new Error(`${ref} refused publication before the line was read`)
            read.line = { ...read.line, casRefused: { branch, ref, marker, count } }
          } else {
            const stuckReason = trailerReason(
              `${branch}: publication did not land for ${ref} at ${marker} in ${String(count)} consecutive rounds: ${cause}`,
            )
            const ended = await appendOwnedChange("frozenComponentWrite", store, queue, branch, marker, {
              type: "stuck",
              at: new Date(),
              reason: stuckReason,
            })
            await writeStuckStop(branch, head, ended, stuckReason)
            await tell(branch, "stuck", ended)
            writeStuck(branch, head, {
              code: "yrd-publication-refused",
              subject: stuckReason,
              via: "merge publication",
              next: "inspect the publication refusal and remote refs, then resume the queue",
            })
            return result(2, observedMerged, failed, [branch])
          }
        }
        return undefined
      }
      // Name every lease the publication lost, so a record whose queue tip also
      // moved says so beside the target (@cto on 0bdd02ff62).
      const lost = error instanceof Conflict && error.refs.length > 0 ? `; lease lost on ${error.refs.join(", ")}` : ""
      await appendOwnedChange("movedTargetWrite", store, queue, branch, marker, {
        type: "verifying",
        at: new Date(),
        commit: candidate,
        reason: `root target moved after component publication from ${parent} to ${movedTarget}; components at frozen sources${lost}`,
      })
      log.write({
        kind: "change",
        branch,
        head,
        decision: "deferred",
        reason: "root target moved after component publication",
      })
      return result(failed.length > 0 ? 1 : 0, observedMerged, failed, [], [branch], undefined, movedTarget)
    }
    if (ended === undefined) throw new Error(`${changesRef(queue, branch)}: merged publication returned no event`)
    await finishPublishedMerge({
      branch,
      head,
      candidate,
      marker,
      ending: ended,
      freshNotice: freshInRound,
      clearTransientHold: transientProbe === branch,
    })
    return result(failed.length > 0 ? 1 : 0, [...observedMerged, branch], failed, [], [], undefined, candidate)
  }
  type SelectedChange = (typeof line)[number]
  type PreparedChange = Readonly<{
    selectedChange: SelectedChange
    candidate: string
    verifyingTip: string
    tip: string
    base: string
    raises: RootChanges["changes"]
    singletonReason?: string
  }>
  type CombinedCheckFailure = Readonly<{ combinedCheckFailure: string }>
  type CheckPhase = "submit" | "merge"
  type PreparedChecks = Readonly<{
    phase?: CheckPhase
    mergeBase?: string
    installInputsMoved?: boolean
    logPrefix?: string
    combined?: true
  }>
  type PassingChange = Readonly<{
    selectedChange: SelectedChange
    candidate: string
    tip: string
    evidence: { checks: EventCheck[]; base: string; config: string; commit: string; run: string }
    installInputsMoved: boolean
    reason?: string
  }>
  const passing: PassingChange[] = []
  const pendingStop: { write?: () => Promise<void> } = {}
  let earlierBatchCandidates = false
  const judgeWithEarlierBatch = async <T>(hasEarlier: boolean, judge: () => Promise<T>): Promise<T> => {
    earlierBatchCandidates = hasEarlier
    try {
      return await judge()
    } finally {
      earlierBatchCandidates = false
    }
  }
  const writeJudgementStuckStop = async (...args: Parameters<typeof writeStuckStop>): Promise<void> => {
    if (passing.length === 0 && !earlierBatchCandidates) await writeStuckStop(...args)
    // The stopped change already has its own durable ending. Recording its
    // line stop after publication lets the earlier passing prefix finish under
    // the same queue lease, and still lets a competing operator stop win.
    else pendingStop.write = () => writeStuckStop(...args)
  }
  const reconcileJudgement = async (
    error: unknown,
    selectedChange: SelectedChange,
    tip: string,
  ): Promise<QueueRunOutcome | undefined> => {
    const { branch, commit: head } = selectedChange
    if (error instanceof QueueAuthorityUnreadable) throw error
    // A persistent change-ref 5xx holds the round before another remote read.
    if (error instanceof ChangeRefPublicationHeld) {
      return holdTransientPublication(
        error.branch,
        head,
        error.marker,
        error.hit,
        "change-ref publication",
        selectedChange,
      )
    }
    let current
    try {
      current = await readChange(branch, "finalStatus")
    } catch (readError) {
      throw new AggregateError(
        [error, readError],
        `event queue ${url}#${queue}: ${branch} decision failed and its current chain could not be read`,
      )
    }
    current = await rivalOrThrow(branch, tip, current, error)
    changes.set(branch, current)
    log.write({
      kind: "discarded",
      branch,
      head,
      reason: discardedJudgementReason(current, error),
    })
    return undefined
  }
  const prepareChange = async (
    selectedChange: SelectedChange,
    base: string,
    preparation: "serial" | "serial-recheck" | "batch" = "serial",
  ): Promise<PreparedChange | QueueRunOutcome | undefined> => {
    const { branch, commit: head } = selectedChange
    if (unconfirmed.has(branch) && selectedChange.status !== "merging") {
      log.write({ kind: "observation", subject: "branch-confirmation-pending", branch, head })
      return result(failed.length > 0 ? 1 : 0, observedMerged, failed, [], [branch])
    }
    let tip = selectedChange.tip
    if (options.stopAtMs !== undefined && (options.now?.() ?? Date.now()) >= options.stopAtMs) {
      return result(0, observedMerged, [], [], [branch])
    }
    const branchRef = `refs/heads/${branch}`
    // The round already holds this branch's head (its opening listing, or the exact probe that repaired it), so a
    // branch it saw is not listed again per member (queue-30s phase 0(g)). One it did not see is probed live.
    if (
      selectedChange.status !== "merging" &&
      !branchHeads.has(branchRef) &&
      !(await withRemoteSeamGap("branchPresence", () => refsList(branchRef))).has(branchRef)
    ) {
      await endDeletedChange({ ...selectedChange, tip })
      return undefined
    }
    if (selectedChange.status === "merging") {
      const candidate = changes.get(branch)?.candidate
      if (candidate === undefined) {
        throw new Error(`event queue ${url}#${queue}: merging ${branch} lost its checked candidate`)
      }
      return publish(branch, head, candidate, tip, selectedChange.reason)
    }
    log.write({ kind: "change", branch, head, ...(base === target ? {} : { base }) })
    const recheck = preparation === "serial-recheck"
    const worktreeName = branch.replaceAll("/", "_") + (recheck ? "-serial-recheck" : "")
    const path = join(options.workdir, "worktrees", log.id, worktreeName)
    mkdirSync(join(options.workdir, "worktrees", log.id), { recursive: true })
    let verified: Awaited<ReturnType<typeof verifyCandidate>>
    try {
      const checkout = await composeCheckout(git, options, base, head, (reason) =>
        log.write({ kind: "observation", subject: "compose-checkout", branch, head, reason }),
      )
      verified = await seamStep({ branch, head, name: "compose", phase: "submit" }, () =>
        verifyCandidate({
          git,
          repo: options.repo,
          // A verifying event with a reason records a lost publication lease.
          // Re-judgment must observe current component mains even when the old pin was cached.
          noFetch: selectedChange.status !== "verifying" || selectedChange.reason === undefined,
          // An untouched Equal component main refreshed within the hour is reused: the 10-minute default expired
          // between rounds and refetched every component's main, 13 of a round's 14 compose fetches (#43222, @cto
          // 896b6d32). A main moved outside this queue is still raised, within an hour; git-super names each reuse.
          mainRefreshMaxAgeMinutes: COMPOSE_MAIN_REFRESH_MAX_AGE_MINUTES,
          targetHead: base,
          ...(base === target ? {} : { predecessor: base }),
          head,
          path,
          ...(preparation === "batch" ? { batchReviewPaths: options.publicationReviewPaths ?? [] } : {}),
          // The target's `derive:` regenerates what the merged gitlinks decide, inside this compose (27176); a
          // derive that fails ends the change stuck below, the queue's, never the submitter's.
          ...(options.derive === undefined
            ? {}
            : {
                derive: {
                  run: options.derive,
                  ...(options.deriveRootPaths === undefined ? {} : { rootPaths: options.deriveRootPaths }),
                  logDir: join(
                    options.workdir,
                    "checks",
                    `${branch}@${head}`,
                    log.id,
                    recheck ? "serial-compose" : "compose",
                  ),
                  tmpdir: options.tempRoot,
                },
              }),
          message: [
            `merge ${short(branch, head)} into ${queue}`,
            "",
            `Change: ${changeName({ branch, head })}`,
            `Merged-By: ${mergedBy(queue, log.id)}`,
            ...(selectedChange.issue === undefined ? [] : [`Issue: ${selectedChange.issue}`]),
            ...(selectedChange.submitter === undefined ? [] : [`Submitter: ${selectedChange.submitter}`]),
          ].join("\n"),
          process: options.process,
          env: options.env,
          hooksPath,
          ...(checkout === undefined ? {} : { afterMerge: checkout.afterMerge }),
          timed: (name, work) => timedStep(log, { branch, head, phase: "submit", name }, work),
          worktree: {
            ...(checkout === undefined ? {} : { omitCheckoutDirectories: checkout.directories }),
            reportGitAuthCure: options.reportGitAuthCure,
            plumbing,
            env: options.env,
            gitOptions,
            populateReference: options.populateReference,
            process: options.process,
            selection: options.selection,
          },
        }),
      )
    } catch (error) {
      if (!(error instanceof DeriveFailed)) throw error
      const reason = `${DERIVE} stopped the compose: ${error.why}`
      const ended = await appendOwnedChange("deriveFailedWrite", store, queue, branch, tip, {
        type: "stuck",
        at: new Date(),
        reason,
      })
      await writeJudgementStuckStop(branch, head, ended, reason)
      await tell(branch, "stuck", ended)
      writeStuck(branch, head, {
        code: "yrd-derive-failed",
        subject: reason,
        via: `${DERIVE} in the compose of ${short(branch, head)}`,
        next: "read the derive log, repair the derive command or what it reads, then resume the queue",
      })
      return result(2, observedMerged, failed, [branch])
    }
    if (verified.state === "verified" && verified.verifying.derived !== undefined) {
      const { derived } = verified.verifying
      log.write({
        kind: "observation",
        subject: DERIVE,
        reason: `${derived.subject}: ${derived.submodules.map((row) => `${row.path} ${row.from.slice(0, 12)}..${row.to.slice(0, 12)}`).join(", ")}; composed ${derived.composed.slice(0, 12)} -> ${verified.verifying.candidate.slice(0, 12)} via carrier ${derived.carrier.slice(0, 12)}`,
      })
    }
    try {
      if (verified.state === "failed") {
        await seamStep({ branch, head, name: "remove", phase: "deprovision" }, () =>
          discardWorktree(verified.failedWorktree),
        )
        if (
          verified.verifying.detail.code === "merge-train-predecessor-mismatch" &&
          verified.verifying.detail.phase === "train-component-base"
        ) {
          log.write({
            kind: "observation",
            subject: "train-predecessor-refused",
            branch,
            head,
            base,
            reason: verified.verifying.detail.message,
          })
          return result(0, observedMerged, failed, [], [branch])
        }
        if (preparation === "batch" && base !== target) {
          log.write({
            kind: "observation",
            subject: "batch-compose-deferred",
            branch,
            head,
            base,
            reason: verified.verifying.detail.message,
          })
          // Only this member waits for the next round; the train goes on without it (queue phase 0 (h)).
          deferredChanges.push(branch)
          return undefined
        }
        const ended = await appendOwnedChange("verificationFailedWrite", store, queue, branch, tip, {
          type: "failed",
          at: new Date(),
          reason: verified.verifying.detail.message,
        })
        await tell(branch, "failed", ended)
        log.write({ kind: "change", branch, head, decision: "failed" })
        failed.push(branch)
        return undefined
      }
      const candidate = verified.verifying.candidate
      if (base !== target) {
        log.write({ kind: "observation", subject: "train-predecessor", branch, head, base, candidate })
      }
      let candidateConfig: Awaited<ReturnType<typeof readConfig>>
      try {
        candidateConfig = await readConfig(git, candidate, options.target)
      } catch (error) {
        if (!(error instanceof InvalidQueueConfig)) throw error
        const reason =
          error.cause instanceof UnknownConfigKey
            ? `${error.message}; the candidate is read by the running Yrd parser: if this key is intentional, land parser support first and run a Yrd version that recognizes it before submitting the config change`
            : error.message
        const ended = await appendOwnedChange("checksFailedWrite", store, queue, branch, tip, {
          type: "failed",
          at: new Date(),
          reason,
        })
        await tell(branch, "failed", ended)
        log.write({ kind: "change", branch, head, decision: "failed", reason })
        failed.push(branch)
        return undefined
      }
      // #27363: the compose revert detector's durable finding, and — under an explicit
      // `revert-guard: refuse` — the named stick BEFORE the merge CAS. The two decisions are
      // independent (#28000): a `bounded`-only proof is silent by design, so an admission warning
      // is written only when the report has something to say, while the refusal `refuse` promises
      // must still stick on any gap — bounded included, because a bounded search can hide a revert.
      const revertReport = verified.verifying.reverted
      const revertFinding = revertedPathsFinding(revertReport)
      const revertAction = revertGuardAction(revertReport, candidateConfig?.revertGuard ?? "observe")
      if (revertFinding !== undefined) {
        tip = await appendOwnedChange("revertedPathsWrite", store, queue, branch, tip, {
          type: "admission-warning",
          at: new Date(),
          commit: head,
          reason: revertFinding.reason,
          warningKind: "reverted-paths",
          title: `admission reverted paths ${short(branch, head)}`,
        })
        log.write({ kind: "observation", subject: "revert-guard", reason: revertFinding.reason })
      }
      if (revertAction === "stick") {
        // `stick` implies a report: the policy table only refuses on a named hit or gap. The named
        // fragment comes from the report itself, so a bounded refusal names the bound it reached.
        const named =
          revertReport === undefined ? "the guard could not name its proof" : revertedPathsReason(revertReport)
        const reason = `revert-guard stopped the compose: ${named}`
        const ended = await appendOwnedChange("revertGuardWrite", store, queue, branch, tip, {
          type: "stuck",
          at: new Date(),
          reason,
        })
        await writeJudgementStuckStop(branch, head, ended, reason)
        await tell(branch, "stuck", ended)
        writeStuck(branch, head, {
          code: "yrd-revert-guard-refused",
          subject: reason,
          via: `revert-guard in the compose of ${short(branch, head)}`,
          next: "read the revert-guard stop reason, repair the compose or lift the change, then resume the queue",
        })
        return result(2, observedMerged, failed, [branch])
      }
      const raises = (await readRootChanges(git, candidate))?.changes ?? []
      // The run that checks it, named on the checking event: a branch-scoped show reads only event-linked journals
      // (28615), so a check still running is found through this trailer before any ending event names the run.
      // #42228: verifying and checking are one leased push of two events (the 2B plan, @cto GO bb68d2c8).
      const at = new Date()
      const [verifyingTip, checkingTip] = await appendOwnedChanges(
        "verifyingWrite",
        [{ type: "checking", at, run: log.id }],
        store,
        queue,
        branch,
        tip,
        { type: "verifying", at, commit: candidate },
      )
      if (verifyingTip === undefined || checkingTip === undefined) {
        throw new Error(`${changesRef(queue, branch)}: the verifying and checking push returned no pair`)
      }
      tip = checkingTip
      const { singletonReason } = verified.verifying
      return {
        selectedChange,
        candidate,
        verifyingTip,
        tip,
        base,
        raises,
        ...(singletonReason === undefined ? {} : { singletonReason }),
      }
    } catch (error) {
      return reconcileJudgement(error, selectedChange, tip)
    }
  }
  const judgePreparedChange = async (
    { selectedChange, candidate, tip, base, raises }: PreparedChange,
    scope: PreparedChecks = {},
  ): Promise<PassingChange | QueueRunOutcome | CombinedCheckFailure | undefined> => {
    const { branch, commit: head } = selectedChange
    try {
      const results: EventCheck[] = []
      let attemptedRetry = false
      let decisionResults: EventCheck[] = []
      let skippedByOverride = new Set<string>()
      let setupDecision:
        | { kind: "failed" | "stuck"; reason: string; fault?: ReturnType<typeof transportFaultIn> }
        | undefined
      const attributeCandidateSetup = async (
        error: SetupFailed,
        phase: "submit" | "merge",
        attempt: number,
        tmpdir: string,
        programCheck?: string,
      ): Promise<NonNullable<typeof setupDecision>> => {
        if (options.setup === undefined) {
          throw new Error(`event queue ${url}#${queue}: ${branch} setup failed without a setup declaration`, {
            cause: error,
          })
        }
        let ground: "passed" | "failed" = "failed"
        let baseFailure: SetupFailed | undefined
        try {
          const baseCommit = await settledBaseCommit({
            reportGitAuthCure: options.reportGitAuthCure,
            git,
            repo: options.repo,
            targetSha: base,
            raises,
            candidate,
            ...(options.deriveRootPaths === undefined ? {} : { rootPaths: options.deriveRootPaths }),
            path: join(
              options.workdir,
              "worktrees",
              log.id,
              "compose",
              "base",
              `${branch.replaceAll("/", "_")}-${String(attempt)}`,
            ),
            branch,
            plumbing,
            env: options.env,
            gitOptions,
            populateReference: options.populateReference,
            process: options.process,
            selection: options.selection,
          })
          const baseTree = await pool.borrow({
            role: "base",
            commit: baseCommit,
            targetSha: base,
            note: (cause) => log.write({ kind: "warning", branch, head, reason: cause }),
            setup: {
              run: options.setup,
              logDir: join(
                options.workdir,
                "checks",
                `${branch}@${head}`,
                log.id,
                `attempt-${String(attempt)}`,
                "base",
              ),
              tmpdir,
            },
          })
          try {
            await pool.give(baseTree)
          } catch (error) {
            log.write({
              branch,
              head,
              kind: "warning",
              reason: `settled-base cleanup failed after attribution: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
          ground = "passed"
        } catch (baseError) {
          if (!(baseError instanceof SetupFailed)) {
            throw new AggregateError(
              [error, baseError],
              `event queue ${url}#${queue}: ${branch} setup failed and its base could not be judged`,
            )
          }
          baseFailure = baseError
        }
        results.push({
          run: error.ran.result,
          attempt,
          phase,
          ...(options.tier === "long" ? { tier: "long" as const } : {}),
        })
        if (programCheck !== undefined) {
          recordProgramVerdict(
            { log },
            { branch, head, name: `${SETUP}-program-subject-${programCheck}`, phase },
            error.ran.result,
            ground === "passed" ? "submitter" : "queue",
          )
        }
        let fault: ReturnType<typeof transportFaultIn>
        let logProblem: string | undefined
        if (ground === "failed") {
          try {
            fault = transportFaultIn(
              [
                readFileSync(error.ran.result.log, "utf8"),
                baseFailure === undefined ? "" : readFileSync(baseFailure.ran.result.log, "utf8"),
              ].join("\n"),
            )
          } catch (readError) {
            logProblem = `setup log unavailable for transport attribution: ${readError instanceof Error ? readError.message : String(readError)}`
          }
        }
        return {
          kind: ground === "passed" ? "failed" : "stuck",
          reason: `setup ${error.ran.result.result} on candidate; settled base setup ${ground}; ${error.message.replace(/\s+/gu, " ")}${logProblem === undefined ? "" : `; ${logProblem}`}`,
          ...(fault === undefined ? {} : { fault }),
        }
      }
      // #28503 slice 1: whether this candidate moves anything `setup:` reads. Read
      // once for the change; a phase with no check of its own runs setup only when
      // the candidate's OWN install inputs moved, since the target's install has
      // already proved the rest. A name-only diff: no blob hashing, no checkout.
      const installInputsMoved =
        options.noCheck === true || options.setup === undefined
          ? false
          : (scope.installInputsMoved ?? (await installInputsChanged(git, base, candidate)))
      // A declaration that names NO check at all is the exception: its setup is
      // then the round's whole work, and skipping it would quietly make the
      // declaration inert rather than merely cheap.
      const setupIsTheOnlyWork = options.setup !== undefined && options.checks.length === 0
      const phases: readonly CheckPhase[] = scope.phase === undefined ? ["submit", "merge"] : [scope.phase]
      const attemptDir = (attempt: number): string => `${scope.logPrefix ?? ""}attempt-${String(attempt)}`
      for (let attempt = 1; attempt <= 1 + TRANSPORT_RETRY_LIMIT; attempt++) {
        const startOfAttempt = results.length
        skippedByOverride = new Set()
        for (const phase of phases) {
          const checkBase = phase === "merge" ? (scope.mergeBase ?? base) : base
          if (options.noCheck === true) {
            continue
          }
          if (allDeclaredChecksOff(options)) {
            if (phase === "merge") {
              const logDir = join(options.workdir, "checks", `${branch}@${head}`, log.id, attemptDir(attempt), phase)
              const synthesized = recordSynthesizedPassResults({
                log,
                branch,
                head,
                phase,
                logDir,
                checks: options.checks,
              })
              for (const checked of synthesized) {
                results.push({
                  run: checked,
                  attempt,
                  phase,
                })
              }
            }
            continue
          }
          const checks = options.checks.filter((check) => {
            if (check.run === "true" || !(check.on ?? ["merge"]).includes(phase)) return false
            const overridden =
              phase === "merge" &&
              operational.overrides.entries.some(
                (entry) => entry.check === check.name && isActive(entry, options.now?.() ?? Date.now()),
              )
            if (overridden) skippedByOverride.add(check.name)
            return !overridden
          })
          // A phase with no check of its own materializes a tree for one reason
          // only: early discovery that the candidate's own install inputs broke
          // provisioning (#28503). When the candidate moves none of what `setup:`
          // reads, the target's own install is the proof and the phase runs
          // nothing — unless the declaration names no check at all, where the
          // setup IS the work and skipping it would make the declaration inert.
          if (checks.length === 0 && !setupIsTheOnlyWork && !installInputsMoved) continue
          const logDir = join(options.workdir, "checks", `${branch}@${head}`, log.id, attemptDir(attempt), phase)
          const tmpdir = options.tempRoot
          const setupAbout = { branch, head, name: SETUP, phase }
          let worktree
          try {
            worktree = await seamStep({ branch, head, name: "prepare", phase }, () =>
              pool.borrow({
                role: "candidate",
                commit: candidate,
                targetSha: checkBase,
                note: (cause) => log.write({ kind: "warning", branch, head, reason: cause }),
                ...(options.setup === undefined ? {} : { setup: { run: options.setup, logDir, tmpdir } }),
                starting: ({ log: path, start }) => recordProgramStart({ log }, { ...setupAbout, start, log: path }),
                record: ({ result: setupResult, start, end }) =>
                  recordProgramResult({ log }, { ...setupAbout, start, end }, setupResult),
                reused: ({ since }) => log.write({ kind: "setup-reused", branch, head, phase, since }),
              }),
            )
          } catch (error) {
            if (!(error instanceof SetupFailed)) throw error
            if (scope.combined === true) return { combinedCheckFailure: error.message }
            setupDecision = await attributeCandidateSetup(error, phase, attempt, tmpdir)
            break
          }
          try {
            for (const check of checks) {
              const evidencePhase = phase
              if (options.stopAtMs !== undefined && (options.now?.() ?? Date.now()) >= options.stopAtMs) {
                results.push({
                  run: {
                    name: check.name,
                    result: "deferred",
                    exit: 0,
                    durationMs: 0,
                    log: "",
                    why: "stop-time",
                    // Nothing ran, so there is no bound spent. A normal-tier stop-time deferral has no
                    // projection at all (#43659); a long-tier one stays long-owned, so its long bound is the
                    // one thing that still holds (see the deferred write below).
                    projectedMs: options.tier === "long" ? effectiveCheckTimeoutMs(check, "long") : 0,
                    boundMs: 0,
                  },
                  attempt,
                  phase: evidencePhase,
                  ...(options.tier === "long" ? { tier: "long" as const } : {}),
                })
                break
              }
              let checked: CheckResult
              if (check.programRoot === true) {
                try {
                  checked = await programRootCheck({
                    reportGitAuthCure: options.reportGitAuthCure,
                    plumbing,
                    queueRun: true,
                    git,
                    repo: options.repo,
                    targetSha: checkBase,
                    tree: worktree.tree,
                    spec: check,
                    branch,
                    head,
                    phase: evidencePhase,
                    root: join(options.workdir, "worktrees", log.id, "program", phase, String(attempt), check.name),
                    logDir,
                    tmpdir,
                    log,
                    setup: options.setup,
                    env: options.env,
                    process: options.process,
                    selection: options.selection,
                    gitOptions,
                    populateReference: options.populateReference,
                    tier: options.tier,
                  })
                } catch (error) {
                  if (!(error instanceof ProgramSubjectSetupFailed)) throw error
                  if (scope.combined === true) return { combinedCheckFailure: error.message }
                  setupDecision = await attributeCandidateSetup(error.setup, phase, attempt, tmpdir, check.name)
                  break
                }
              } else {
                await restoreScripts(
                  { git, targetSha: checkBase, process: options.process, selection: options.selection, gitOptions },
                  check,
                  worktree.path,
                )
                const start = new Date().toISOString()
                const about = { branch, head, name: check.name, phase: evidencePhase, start }
                recordProgramStart({ log }, { ...about, log: checkLogPath(logDir, check.name) })
                checked = await runCheck({
                  queueRun: true,
                  cwd: worktree.path,
                  tree: worktree.tree,
                  logDir,
                  tmpdir,
                  spec: check,
                  process: options.process,
                  env: options.env,
                  tier: options.tier,
                  groupRecord: checkGroupRecord({ branch, head, round: log.id, phase: evidencePhase }),
                })
                recordProgramResult({ log }, { ...about, end: new Date().toISOString() }, checked)
              }
              results.push({
                run: checked,
                attempt,
                phase: evidencePhase,
                ...(options.tier === "long" ? { tier: "long" as const } : {}),
              })
              if (checked.result !== "pass") break
            }
          } finally {
            if (worktree !== undefined) {
              try {
                await seamStep({ branch, head, name: "remove", phase: "deprovision" }, () => pool.give(worktree))
              } catch (error) {
                log.write({
                  kind: "warning",
                  branch,
                  head,
                  reason: `returning the check tree to the pool failed: ${error instanceof Error ? error.message : String(error)}`,
                })
              }
            }
          }
          if (setupDecision !== undefined || results.slice(startOfAttempt).some(({ run }) => run.result !== "pass")) {
            break
          }
        }
        decisionResults = results.slice(startOfAttempt)
        if (setupDecision !== undefined) {
          if (attempt === 1 && setupDecision.kind === "stuck" && setupDecision.fault !== undefined) {
            attemptedRetry = true
            log.write({
              kind: "warning",
              branch,
              head,
              reason: "retried",
              remote: setupDecision.fault.signature,
              subject: setupDecision.fault.line,
            })
            setupDecision = undefined
            continue
          }
          break
        }
        const stoppedThisAttempt = decisionResults.find(({ run }) => run.result !== "pass")
        if (attempt === 1 && stoppedThisAttempt?.run.result === "stuck") {
          const check = stoppedThisAttempt.run
          let checkLog = ""
          try {
            checkLog = readFileSync(check.log, "utf8")
          } catch (error) {
            log.write({
              kind: "warning",
              branch,
              head,
              reason: `retry attribution could not read check log ${check.log}: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
          const fault = transportFaultIn(`${checkLog}\n${check.why ?? ""}`)
          if (fault !== undefined) {
            attemptedRetry = true
            log.write({
              kind: "warning",
              branch,
              head,
              reason: "retried",
              remote: fault.signature,
              subject: fault.line,
            })
            continue
          }
          // #38739: the bound killed the check before it named a verdict — an
          // unmeasured run, not a judgment. It gets the same single rerun a
          // transport fault does; only the rerun's second verdictless kill stops
          // the line, and a rerun that names pass/fail is the line's answer.
          if (boundKilledWithoutVerdict(check)) {
            attemptedRetry = true
            log.write({
              kind: "warning",
              branch,
              head,
              reason: "retried",
              check: check.name,
              cause: `ran past its bound with no usable ${CHECK_RESULT_MARKER}`,
            })
            continue
          }
        }
        break
      }
      const stopped = decisionResults.find(({ run }) => run.result !== "pass")
      const stoppedCheck = stopped?.run
      if (scope.combined === true && stoppedCheck !== undefined) {
        return {
          combinedCheckFailure: `${stoppedCheck.name}: ${stoppedCheck.why ?? stoppedCheck.result} (${stoppedCheck.log})`,
        }
      }
      /**
       * #38908: a check that ran BEFORE the stopped one, in the same phase, and
       * judged it — the phase's verdict already exists, so a bound kill on top
       * of it is unmeasured about this change rather than about the queue.
       */
      const judgedEarlierInPhase =
        stopped !== undefined &&
        decisionResults
          .slice(0, decisionResults.indexOf(stopped))
          .some((prior) => prior.phase === stopped.phase && prior.run.result === "pass")
      if (setupDecision !== undefined) {
        const ended = await appendOwnedChange("setupDecisionWrite", store, queue, branch, tip, {
          type: setupDecision.kind,
          at: new Date(),
          commit: candidate,
          base,
          config: options.configBlob,
          checks: attemptedRetry && setupDecision.kind === "stuck" ? results : decisionResults,
          reason: setupDecision.reason,
          ...(attemptedRetry && setupDecision.kind === "stuck" ? { retry: { retried: 1 as const } } : {}),
        })
        if (setupDecision.kind === "stuck") {
          await writeJudgementStuckStop(branch, head, ended, setupDecision.reason, setupStuckNext(setupDecision.fault))
        }
        await tell(branch, setupDecision.kind, ended)
        if (setupDecision.kind === "stuck") {
          writeStuck(branch, head, {
            code: setupStuckCode(setupDecision.fault),
            subject: `${setupDecision.reason}${setupDecision.fault === undefined ? "" : `; ${setupDecision.fault.signature}: ${setupDecision.fault.line}`}`,
            via: "setup",
            next: setupStuckNext(setupDecision.fault),
          })
        } else {
          log.write({ kind: "change", branch, head, decision: setupDecision.kind, reason: setupDecision.reason })
        }
        if (setupDecision.kind === "stuck") return result(2, observedMerged, failed, [branch])
        failed.push(branch)
        return undefined
      }
      const evidence: { checks: EventCheck[]; base: string; config: string; commit: string; run: string } = {
        checks: attemptedRetry && stoppedCheck?.result === "stuck" ? results : decisionResults,
        base: stopped?.phase === "submit" ? base : (scope.mergeBase ?? base),
        config: options.configBlob,
        commit: candidate,
        run: log.id,
      }
      if (stoppedCheck?.result === "fail") {
        // A raised gitlink belongs to the queue's settled ground. Re-run the
        // declared phase through this check on target + raises, without the
        // submitter's authored content, before charging the submitter.
        if (raises.length > 0 && stopped !== undefined) {
          const offer = await narrowingOf(stoppedCheck.log)
          if (offer.kind === "refused") {
            log.write({
              kind: "narrowing",
              branch,
              head,
              name: stoppedCheck.name,
              reason: offer.why,
              scope: "full",
            })
          }
          const baseScope = offer.kind === "narrowed" ? ("narrowed" as const) : ("full" as const)
          const extraEnv = {
            ...(offer.kind === "narrowed" ? offer.env : {}),
            YRD_CHECK_SCOPE: "settled-base-attribution",
          }
          const baseLogDir = join(
            options.workdir,
            "checks",
            `${branch}@${head}`,
            log.id,
            `attempt-${String(stopped.attempt)}`,
            "base",
          )
          const baseTmpdir = options.tempRoot
          let baseFailure: CheckResult | undefined
          let baseProblem: string | undefined
          let baseWorktree
          try {
            const baseCommit = await settledBaseCommit({
              reportGitAuthCure: options.reportGitAuthCure,
              git,
              repo: options.repo,
              targetSha: base,
              raises,
              candidate,
              ...(options.deriveRootPaths === undefined ? {} : { rootPaths: options.deriveRootPaths }),
              path: join(
                options.workdir,
                "worktrees",
                log.id,
                "compose",
                "base",
                `${branch.replaceAll("/", "_")}-${String(stopped.attempt)}`,
              ),
              branch,
              plumbing,
              env: options.env,
              gitOptions,
              populateReference: options.populateReference,
              process: options.process,
              selection: options.selection,
            })
            baseWorktree = await pool.borrow({
              role: "base",
              commit: baseCommit,
              targetSha: base,
              note: (cause) => log.write({ kind: "warning", branch, head, reason: cause }),
              ...(options.setup === undefined
                ? {}
                : { setup: { run: options.setup, logDir: baseLogDir, tmpdir: baseTmpdir } }),
            })
            const phaseChecks = decisionResults.filter(({ phase }) => phase === stopped.phase)
            for (const row of phaseChecks) {
              const check = options.checks.find(({ name }) => name === row.run.name)
              if (check === undefined) {
                throw new Error(
                  `the declared ${stopped.phase} check ${row.run.name} disappeared before base attribution`,
                )
              }
              // Earlier checks can prepare the ground for the failed check.
              // Only the failed check receives the scope it offered.
              const scope = row.run.name === stoppedCheck.name ? baseScope : "full"
              const checkEnv =
                row.run.name === stoppedCheck.name ? extraEnv : { YRD_CHECK_SCOPE: "settled-base-attribution" }
              let checked: CheckResult
              if (check.programRoot === true) {
                checked = await programRootCheck({
                  reportGitAuthCure: options.reportGitAuthCure,
                  plumbing,
                  queueRun: true,
                  git,
                  repo: options.repo,
                  targetSha: base,
                  tree: baseWorktree.tree,
                  spec: check,
                  branch,
                  head,
                  phase: "base",
                  root: join(
                    options.workdir,
                    "worktrees",
                    log.id,
                    "program",
                    "base",
                    String(stopped.attempt),
                    check.name,
                  ),
                  logDir: baseLogDir,
                  tmpdir: baseTmpdir,
                  log,
                  setup: options.setup,
                  env: options.env,
                  extraEnv: checkEnv,
                  scope,
                  process: options.process,
                  selection: options.selection,
                  gitOptions,
                  populateReference: options.populateReference,
                  tier: options.tier,
                })
              } else {
                await restoreScripts(
                  { git, targetSha: base, process: options.process, selection: options.selection, gitOptions },
                  check,
                  baseWorktree.path,
                )
                const start = new Date().toISOString()
                const about = { branch, head, name: check.name, phase: "base", scope, start }
                recordProgramStart({ log }, { ...about, log: checkLogPath(baseLogDir, check.name) })
                checked = await runCheck({
                  queueRun: true,
                  cwd: baseWorktree.path,
                  tree: baseWorktree.tree,
                  logDir: baseLogDir,
                  tmpdir: baseTmpdir,
                  spec: check,
                  process: options.process,
                  env: options.env,
                  extraEnv: checkEnv,
                  tier: options.tier,
                  groupRecord: checkGroupRecord({ branch, head, round: log.id, phase: "base" }),
                })
                const endedAbout = { ...about, end: new Date().toISOString() }
                recordProgramEnd({ log }, endedAbout, checked)
                recordProgramVerdict({ log }, endedAbout, checked, "queue")
              }
              if (checked.result !== "pass") {
                baseFailure = checked
                break
              }
            }
          } catch (error) {
            baseProblem = error instanceof Error ? error.message : String(error)
          } finally {
            if (baseWorktree !== undefined) {
              try {
                await pool.give(baseWorktree)
              } catch (error) {
                log.write({
                  kind: "warning",
                  branch,
                  head,
                  reason: `settled-base cleanup failed after attribution: ${error instanceof Error ? error.message : String(error)}`,
                })
              }
            }
          }
          if (baseProblem !== undefined || baseFailure !== undefined) {
            const baseUnresolved = baseProblem !== undefined || baseFailure?.result !== "fail"
            const code = baseUnresolved ? "yrd-check-unresolved" : "yrd-settled-base-check-failed"
            const reason =
              baseProblem !== undefined
                ? `${stoppedCheck.name} failed on candidate; settled base could not be judged: ${baseProblem}`
                : `${stoppedCheck.name} failed on candidate; settled base ${baseFailure?.name} ${baseFailure?.result} (log ${baseFailure?.log})`
            const ended = await appendOwnedChange("stuckWrite", store, queue, branch, tip, {
              type: "stuck",
              at: new Date(),
              ...evidence,
              reason,
            })
            await writeJudgementStuckStop(branch, head, ended, reason)
            await tell(branch, "stuck", ended)
            writeStuck(branch, head, {
              code,
              subject: reason,
              via: `check ${stoppedCheck.name} on the settled base`,
              next: "inspect the named settled-base check log and raised component, repair the cause, then resume the queue",
            })
            return result(2, observedMerged, failed, [branch])
          }
        }
        const ended = await appendOwnedChange("stoppedFailedWrite", store, queue, branch, tip, {
          type: "failed",
          at: new Date(),
          ...evidence,
          reason: `${stoppedCheck.name} failed (exit ${String(stoppedCheck.exit)}; log ${stoppedCheck.log})`,
        })
        await tell(branch, "failed", ended)
        log.write({
          kind: "change",
          branch,
          head,
          decision: "failed",
          reason: `${stoppedCheck.name} exited ${String(stoppedCheck.exit)}`,
        })
        failed.push(branch)
        return undefined
      }
      if (stoppedCheck?.result === "stuck") {
        // A bound kill is named as one (@cto dd0e43f2): "<check> killed at the 420 s bound…", never "could not judge".
        const boundKilled = stoppedCheck.exit === "timeout" && stoppedCheck.why !== undefined
        const reason = boundKilled
          ? `${stoppedCheck.name} ${stoppedCheck.why} (log ${stoppedCheck.log})`
          : `${stoppedCheck.name} could not judge (${stoppedCheck.why ?? `exit ${String(stoppedCheck.exit)}`}; log ${stoppedCheck.log})`
        // #38908: the one rerun (#38739) was spent on the same verdictless
        // bound kill, and an earlier check in this phase already judged the
        // change — a 5 min 56 s site build passes at load 45 and is killed at
        // 7 min at load 99. What is unmeasured is this change's own run, not
        // the queue's ground, so withdraw it with the kill's reason as a failed
        // check is withdrawn and let the line move. A bound kill with no
        // earlier verdict in its phase is still unmeasured ground and still
        // stops the line.
        if (boundKilled && judgedEarlierInPhase) {
          const withdrawn = await appendOwnedChange("stoppedFailedWrite", store, queue, branch, tip, {
            type: "failed",
            at: new Date(),
            ...evidence,
            // @cto on #38908: the submitter must be told what to DO about a kill it can neither
            // reproduce nor repair — the bound is the host's as much as the change's.
            reason: `${reason}. Killed at its bound under that host load: resubmit when the load is lower, or the check needs a longer bound`,
          })
          await tell(branch, "failed", withdrawn)
          log.write({
            kind: "change",
            branch,
            head,
            decision: "failed",
            reason: `${stoppedCheck.name} was killed at its bound on both attempts`,
          })
          failed.push(branch)
          return undefined
        }
        const ended = await appendOwnedChange("retriedStuckWrite", store, queue, branch, tip, {
          type: "stuck",
          at: new Date(),
          ...evidence,
          ...(attemptedRetry ? { retry: { retried: 1 as const } } : {}),
          // The change's reason is the composed diagnosis, so status says why it is stuck (26089);
          // the code travels on the stuck record below.
          reason,
        })
        await writeJudgementStuckStop(branch, head, ended, reason)
        await tell(branch, "stuck", ended)
        writeStuck(branch, head, {
          code: "yrd-check-unresolved",
          subject: reason,
          via: `check ${stoppedCheck.name}`,
          next: "inspect the named check log and repair the check or its environment, then resume the queue",
        })
        return result(2, observedMerged, failed, [branch])
      }
      if (stoppedCheck?.result === "deferred") {
        // #43659: a round that ran out of time did not defer to the long tier;
        // nothing ran and no projection exists. Its record is marked stop-time
        // so the plain wording names the next round, the normal tier takes it
        // again, and the check's absent log is never written as an empty
        // `log ` fragment.
        // A stop-time inside a LONG-tier round keeps the change long-owned (@cto 61d044ca): marking it
        // stop-time would hand a long-owned change to the next normal round, which would only project it over
        // the normal bound and bounce it back — one wasted round and a second notice.
        const stopTime = stoppedCheck.why === "stop-time" && options.tier !== "long"
        const logPart = stoppedCheck.log === "" ? "" : `; log ${stoppedCheck.log}`
        const reason = stopTime
          ? "the round ran out of time before this check started; the next round runs it"
          : `${stoppedCheck.name} deferred (${stoppedCheck.why ?? "outside normal window"}${logPart})`
        const ended = await appendOwnedChange("deferredWrite", store, queue, branch, tip, {
          type: "deferred",
          at: new Date(),
          ...evidence,
          reason,
          deferred: {
            check: stoppedCheck.name,
            phase: stopped?.phase ?? "merge",
            reason,
            projectedMs: stoppedCheck.projectedMs ?? 0,
            boundMs: stoppedCheck.boundMs ?? 0,
            ...(stopTime ? { stopTime: true as const } : {}),
          },
        })
        await tell(branch, "deferred", ended)
        log.write({ kind: "change", branch, head, decision: "deferred", reason })
        deferredChanges.push(branch)
        return undefined
      }
      const passedRuns = decisionResults.filter(
        ({ run }) =>
          run.result === "pass" && options.checks.some((check) => check.name === run.name && check.run !== "true"),
      )
      // A check that runs in both the submit and the merge phase passes twice, so the
      // names are deduped: the row must read as the set of checks that ran, not as a
      // replay log (32043). "no test step" is deliberately NOT appended — the check set
      // is declared per repository in `.yrd.yml`, so any claim about tests is an
      // inference over a name; the names themselves are the fact a reader needs.
      const passedChecks = [...new Set(passedRuns.map(({ run }) => run.name))]
      const passedLogs = passedRuns.map(({ run }) => run.log)
      const skippedChecks = options.checks.flatMap((check) => {
        if (options.noCheck === true) return [`${check.name} (no-check mode)`]
        if (check.run === "true") return [`${check.name} (configured off)`]
        if (skippedByOverride.has(check.name)) return [`${check.name} (merge override)`]
        return []
      })
      const checkReason =
        [
          ...(passedChecks.length === 0
            ? []
            : [`merge checks passed (${passedChecks.join(", ")}); logs: ${passedLogs.join(", ")}`]),
          ...(skippedChecks.length === 0 ? [] : [`skipped checks: ${skippedChecks.join(", ")}`]),
        ].join("; ") || undefined
      return {
        selectedChange,
        candidate,
        tip,
        evidence,
        installInputsMoved,
        ...(checkReason === undefined ? {} : { reason: checkReason }),
      }
    } catch (error) {
      return reconcileJudgement(error, selectedChange, tip)
    }
  }
  const judgeChange = async (
    selectedChange: SelectedChange,
    base: string,
  ): Promise<PassingChange | QueueRunOutcome | undefined> => {
    const prepared = await prepareChange(selectedChange, base)
    if (prepared === undefined || "exitCode" in prepared) return prepared
    const judged = await judgePreparedChange(prepared)
    if (judged !== undefined && "combinedCheckFailure" in judged) {
      throw new Error(`${selectedChange.branch}: serial check returned a combined result`)
    }
    return judged
  }
  const land = async ({
    selectedChange,
    candidate,
    tip: checkedTip,
    evidence,
    reason,
  }: PassingChange): Promise<QueueRunOutcome | undefined> => {
    const { branch, commit: head } = selectedChange
    // @cto ad1865f6: the intent is read before the merging marker is written, so a change
    // withdrawn while its checks ran is cancelled instead of being left mid-landing.
    const stopped = await stopIfWithdrawn(branch, head, "withdraw-intent-before-merge")
    if (stopped !== undefined) return stopped
    let tip = checkedTip
    try {
      tip = await appendOwnedChange("mergingWrite", store, queue, branch, tip, {
        type: "merging",
        at: new Date(),
        ...evidence,
        ...(reason === undefined ? {} : { reason }),
      })
      return await publish(branch, head, candidate, tip, reason, true)
    } catch (error) {
      return reconcileJudgement(error, selectedChange, tip)
    }
  }
  const trainWidth = options.only === undefined ? options.train : 1
  let slots = trainWidth === undefined ? line : line.slice(0, Math.min(trainWidth, 4))
  const deferSuffix = (branch: string, suffix: readonly SelectedChange[], reason: string): void => {
    if (suffix.length === 0) return
    const branches = suffix.map((change) => change.branch)
    deferredChanges.push(...branches)
    log.write({ kind: "observation", subject: "train-suffix-deferred", branch, branches, reason })
  }
  // hh #43226 (@cto a7436d4a, 4063bd3a): a member after the first that must land alone is set aside, and the members
  // behind it go on composing on the last passing candidate. Nothing in it lands this round, so it leads the next
  // round, where it lands alone; it cannot starve behind a stream of trains.
  const setAside = (slot: SelectedChange, reason: string): void => {
    deferredChanges.push(slot.branch)
    log.write({
      kind: "observation",
      subject: "train-member-set-aside",
      branch: slot.branch,
      head: slot.commit,
      reason,
      movesTo: "next round",
    })
  }
  const judgeSerialPrefix = async (
    prefix: readonly PreparedChange[],
    submitChecks: ReadonlyMap<string, readonly EventCheck[]>,
  ): Promise<QueueRunOutcome> => {
    let landedTarget = target
    const finishSerial = (outcome: QueueRunOutcome, index: number): QueueRunOutcome => {
      const suffix = prefix.slice(index + 1).map(({ selectedChange }) => selectedChange.branch)
      return {
        ...outcome,
        target: outcome.target === target ? landedTarget : outcome.target,
        deferred: [...new Set([...outcome.deferred, ...suffix])],
      }
    }
    for (const [index, prepared] of prefix.entries()) {
      const { selectedChange, tip } = prepared
      const sameBase = prepared.base === landedTarget
      const submitted = sameBase ? submitChecks.get(selectedChange.branch) : undefined
      const candidate = sameBase
        ? prepared
        : await prepareChange({ ...selectedChange, tip, status: "checking" }, landedTarget, "serial-recheck")
      if (candidate === undefined) continue
      if ("exitCode" in candidate) return finishSerial(candidate, index)
      const judged = await judgePreparedChange(candidate, {
        ...(submitted === undefined ? {} : { phase: "merge" }),
        ...(sameBase ? {} : { logPrefix: "serial-recheck-" }),
      })
      if (judged === undefined) {
        if (deferredChanges.includes(selectedChange.branch)) {
          deferSuffix(
            selectedChange.branch,
            prefix.slice(index + 1).map((member) => member.selectedChange),
            "judgement deferred the earliest remaining change",
          )
          break
        }
        continue
      }
      if ("exitCode" in judged) return finishSerial(judged, index)
      if ("combinedCheckFailure" in judged) throw new Error(judged.combinedCheckFailure)
      const landed = await land(
        submitted === undefined
          ? judged
          : {
              ...judged,
              evidence: { ...judged.evidence, checks: [...submitted, ...judged.evidence.checks] },
            },
      )
      if (!landed?.merged.includes(selectedChange.branch)) {
        const outcome =
          landed ?? result(0, observedMerged, failed, [], [selectedChange.branch], undefined, landedTarget)
        return finishSerial(outcome, index)
      }
      observedMerged.push(selectedChange.branch)
      landedTarget = landed.target
    }
    return result(failed.length > 0 ? 1 : 0, observedMerged, failed, [], [], undefined, landedTarget)
  }
  const finishBeforeBatchStop = async (
    prefix: readonly PreparedChange[],
    submissions: ReadonlyMap<string, readonly EventCheck[]>,
    terminal: QueueRunOutcome | undefined,
  ): Promise<QueueRunOutcome> => {
    if (terminal !== undefined && pendingStop.write === undefined && (terminal.stuck.length > 0 || terminal.stopped)) {
      const branches = prefix.map(({ selectedChange }) => selectedChange.branch)
      if (branches.length > 0) {
        log.write({
          kind: "observation",
          subject: "train-prefix-deferred",
          branches,
          reason: terminal.stopped?.says ?? `publication of ${terminal.stuck.join(", ")} is held`,
        })
      }
      return { ...terminal, deferred: [...new Set([...branches, ...terminal.deferred, ...deferredChanges])] }
    }
    const earlier = await judgeSerialPrefix(prefix, submissions)
    await pendingStop.write?.()
    if (terminal === undefined) return earlier
    return result(
      terminal.exitCode > earlier.exitCode ? terminal.exitCode : earlier.exitCode,
      observedMerged,
      failed,
      [...earlier.stuck, ...terminal.stuck],
      [...earlier.deferred, ...terminal.deferred],
      terminal.stopped ?? earlier.stopped,
      earlier.target,
    )
  }
  if (slots.length > 1 && trainWidth !== undefined) {
    const prepared: PreparedChange[] = []
    const childChanges: PreparedChange[] = []
    const submissions = new Map<string, EventCheck[]>()
    let base = target
    let installInputsMoved = false
    // A member that ends in preparation (failed, gone, or not composing on its predecessor) leaves the train and the
    // members behind it go on (queue phase 0 (h)), so "first" means the first member still in the train.
    let alone = false
    for (const [index, slot] of slots.entries()) {
      const { branch, commit: head } = slot
      const leading = prepared.length === 0
      const verdict = changes.get(branch)?.ctoVerdict
      // A change that carries a verdict lands alone, unless the target declares `verdict-paths`: there every
      // change carries one, and the batch reads each member's verdict itself before it lands (below).
      const verdictAlone = verdict !== undefined && options.verdictPaths === undefined
      if (verdictAlone && !leading && slot.status !== "merging") {
        setAside(slot, "verdict-carrying change, target declares no verdict-paths")
        continue
      }
      // A member still merging keeps the suffix behind it: its marker names the base it finishes on, and a train
      // landing first would move that base (the serial loop refuses "existing merging marker needs its recorded base").
      if (slot.status === "merging" || verdictAlone) {
        // hh #41357 (@cto a43ebe23): the reason names which of the two causes it is, so a measurement can count them.
        deferSuffix(
          branch,
          slots.slice(leading ? index + 1 : index),
          slot.status === "merging"
            ? "candidate is mid-merge and finishes alone"
            : "verdict-carrying change, target declares no verdict-paths",
        )
        if (leading) {
          slots = [slot]
          alone = true
        }
        break
      }
      if (base !== target && (await isAncestor(git, head, base))) {
        deferSuffix(branch, slots.slice(index), "submitted head is contained by the unpublished predecessor")
        break
      }
      const current = await judgeWithEarlierBatch(prepared.length > 0, () => prepareChange(slot, base, "batch"))
      if (current === undefined) {
        log.write({ kind: "observation", subject: "train-member-dropped", branch, head, base })
        continue
      }
      if ("exitCode" in current) {
        deferSuffix(branch, slots.slice(index + 1), "candidate could not be prepared")
        return finishBeforeBatchStop(prepared, submissions, current)
      }
      if (current.singletonReason !== undefined) {
        log.write({ kind: "observation", subject: "batch-singleton", branch, head, reason: current.singletonReason })
        if (!leading) {
          setAside(slot, current.singletonReason)
          continue
        }
        deferSuffix(branch, slots.slice(index + 1), current.singletonReason)
        return judgeSerialPrefix([current], new Map())
      }
      // Preparing the next slot writes its checking marker. Settle this submit phase first so a stop leaves the suffix untouched.
      const checked = await judgeWithEarlierBatch(prepared.length > 0, () =>
        judgePreparedChange(current, { phase: "submit" }),
      )
      if (checked === undefined || "exitCode" in checked) {
        deferSuffix(branch, slots.slice(index + 1), "submit judgement ended the batch")
        return finishBeforeBatchStop(prepared, submissions, checked)
      }
      if ("combinedCheckFailure" in checked) throw new Error(checked.combinedCheckFailure)
      submissions.set(branch, checked.evidence.checks)
      installInputsMoved ||= checked.installInputsMoved
      prepared.push(current)
      if ((await gitlinkRows(git, base, current.candidate)).length > 0) childChanges.push(current)
      base = current.candidate
    }
    // Every member left the train: none is judged again by the serial loop below this round.
    if (prepared.length === 0 && !alone) return finishBeforeBatchStop(prepared, submissions, undefined)
    const first = prepared[0]
    const last = prepared.at(-1)
    if (first !== undefined && last !== undefined) {
      if (prepared.length === 1) return judgeSerialPrefix(prepared, submissions)
      const combined = await judgePreparedChange(last, {
        phase: "merge",
        mergeBase: target,
        installInputsMoved,
        logPrefix: "combined-",
        combined: true,
      })
      if (combined === undefined || "exitCode" in combined) {
        return (
          combined ??
          result(
            failed.length > 0 ? 1 : 0,
            observedMerged,
            failed,
            [],
            prepared.map((row) => row.selectedChange.branch),
          )
        )
      }
      if ("combinedCheckFailure" in combined) {
        log.write({
          kind: "observation",
          subject: "combined-check-failed",
          branch: last.selectedChange.branch,
          head: last.selectedChange.commit,
          base: target,
          candidate: last.candidate,
          reason: combined.combinedCheckFailure,
        })
        return judgeSerialPrefix(prepared, submissions)
      }
      // `verdict-paths` (41357, @cto 0948aa44): the one verdict read of the batch path, after every check and just
      // before anything is published, so a missing verdict and a NO-GO that arrived while the checks ran both stop
      // the batch. The serial path then lands the members before the refused one and fails that one by name.
      if (options.verdictPaths !== undefined) {
        for (const { selectedChange, candidate, base: targetParent } of prepared) {
          const { branch, commit: head } = selectedChange
          const receipt = changes.get(branch)?.ctoVerdict
          const review = await reviewPublication(
            git,
            { ...options, target: { ...options.target, remote: url } },
            { head, candidate, targetParent, receipt },
          )
          if (review?.kind === "refuse") {
            log.write({ kind: "observation", subject: "batch-verdict-refused", branch, head, reason: review.reason })
            return judgeSerialPrefix(prepared, submissions)
          }
          if (review?.kind === "go") {
            if (review.workflows !== undefined) return judgeSerialPrefix(prepared, submissions)
            noteVerifiedVerdict(branch, head, review)
          }
        }
      }
      for (const { selectedChange, candidate, verifyingTip, tip } of childChanges) {
        const { branch, commit: head } = selectedChange
        const ref = changesRef(queue, branch)
        let child: ChildPublication
        try {
          child = await publishWithTransientRetry(
            () =>
              seamStep({ branch, head, name: "publish", phase: "merge" }, () =>
                publishCheckedChildren({
                  reportGitAuthCure: options.reportGitAuthCure,
                  git,
                  cwd: options.repo,
                  candidate,
                  remote: options.target.remote,
                  branch: queue,
                  marker: { ref, tip, verifying: verifyingTip },
                  process: options.process,
                  env: options.env,
                  hooksPath,
                  gitOptions,
                }),
              ),
            { repository: options.repo, ref, text: childPushRetryText },
          )
        } catch (error) {
          const current = await readChange(branch, "batchChildStatus")
          if (current.tip === tip) throw error
          log.write({ kind: "discarded", branch, head, reason: discardedJudgementReason(current, error) })
          return result(
            failed.length > 0 ? 1 : 0,
            observedMerged,
            failed,
            [],
            prepared.map((row) => row.selectedChange.branch),
          )
        }
        if (child.state !== "published") {
          log.write({ kind: "observation", subject: "batch-child-publication", branch, head, reason: child.evidence })
          return judgeSerialPrefix(prepared, submissions)
        }
      }
      const members = prepared.map(({ selectedChange, candidate, tip }) => ({
        branch: selectedChange.branch,
        head: selectedChange.commit,
        candidate,
        checkedTip: tip,
        checks: [...(submissions.get(selectedChange.branch) ?? []), ...combined.evidence.checks],
        config: options.configBlob,
      }))
      const { branch, commit: head } = last.selectedChange
      const ranMergeChecks = combined.evidence.checks.some(({ run }) =>
        options.checks.some((check) => check.name === run.name && check.run !== "true"),
      )
      const batchReason = [
        ranMergeChecks
          ? `combined merge checks passed at ${last.candidate} from ${target}`
          : `combined tip ${last.candidate} from ${target} with no merge checks run`,
        combined.reason,
      ]
        .filter(Boolean)
        .join("; ")
      type BatchPublication = Awaited<ReturnType<typeof publishedBatchDecision>>
      let staged: BatchPublication | undefined
      const readBackBatch = async (expected: BatchPublication): Promise<BatchPublication | undefined> => {
        const seen = await Promise.all(
          members.map(async ({ branch }, index) => {
            const current = await readChange(branch, "batchPublicationStatus")
            if (current.tip === undefined) return false
            if (current.tip === expected.events[index]) return true
            const history = await readHistory(branch, current.tip, "batchPublicationHistory")
            return history.some((event) => event.id === expected.events[index] && event.type === "merged")
          }),
        )
        if (seen.every((present) => !present)) return undefined
        if (seen.some((present) => !present)) {
          throw new Error(`${targetRef}: atomic batch ${last.candidate} has only some of its merge receipts`)
        }
        return expected
      }
      let landed: BatchPublication
      try {
        landed = await publishWithTransientRetry(
          (prepared) =>
            seamStep({ branch, head, name: "merge", phase: "merge" }, () =>
              publishOverNotifications(branch, head, (queueTip) =>
                publishedBatchDecision(
                  store,
                  queue,
                  members,
                  {
                    at: new Date(),
                    targetExpect: target,
                    checkedTip: last.candidate,
                    queueTip,
                    run: log.id,
                    reason: batchReason,
                  },
                  (value) => {
                    staged = value
                    prepared(value)
                  },
                ),
              ),
            ),
          { repository: options.target.remote, ref: targetRef, landed: readBackBatch },
        )
      } catch (error) {
        const recovered = staged === undefined ? undefined : await readBackBatch(staged)
        if (recovered !== undefined) {
          log.write({
            kind: "observation",
            subject: "batch-publication-recovered",
            branch,
            head,
            candidate: last.candidate,
          })
          landed = recovered
        } else {
          if (error instanceof PublicationRejected) {
            const transient = transientPush5xxOf(error)
            if (transient === undefined) {
              log.write({
                kind: "warning",
                subject: "batch-publication-rejected",
                branch,
                head,
                candidate: last.candidate,
                reason: error.message,
                remoteReasons: error.reasons,
              })
              return judgeSerialPrefix(prepared, submissions)
            }
            const { branch: firstBranch, commit: firstHead } = first.selectedChange
            deferSuffix(
              firstBranch,
              prepared.slice(1).map((member) => member.selectedChange),
              "batch publication did not land",
            )
            const current = await readChange(firstBranch, "batchRejectedStatus")
            if (current.tip !== first.tip) {
              log.write({ kind: "discarded", branch: firstBranch, head: firstHead, reason: error.message })
              return result(failed.length > 0 ? 1 : 0, observedMerged, failed, [], [firstBranch])
            }
            return holdTransientPublication(firstBranch, firstHead, first.tip, transient, "merge publication", current)
          }
          if (!(error instanceof Conflict) && !(error instanceof QueuePaused)) throw error
          const [actualTarget, fresh] = await Promise.all([
            withRemoteSeamGap("batchTargetReadback", () => readRemoteCommit(git, options.target.remote, targetRef)),
            readOps("batchOpsReadback"),
          ])
          if (actualTarget === undefined) {
            throw new Error(`${targetRef} disappeared during batch publication`, { cause: error })
          }
          log.write({ kind: "discarded", branch, head, reason: error.message })
          const stop = fresh.stop
          if (stop !== undefined) log.write({ kind: "pause", reason: stop.reason, by: stop.by, sha: stop.sha })
          return result(
            failed.length > 0 ? 1 : 0,
            observedMerged,
            failed,
            [],
            members.map((member) => member.branch),
            stop === undefined ? undefined : { ring: "pause", says: stop.reason, what: stop },
            actualTarget,
          )
        }
      }
      publishQueueTip = landed.queueTip
      for (const [index, member] of members.entries()) {
        const ending = landed.events[index]
        if (ending === undefined) throw new Error(`${member.branch}: batch publication omitted its merge event`)
        owned.add(ending)
        const { branch, head, candidate, checkedTip: marker } = member
        await finishPublishedMerge({ branch, head, candidate, marker, ending, freshNotice: true })
        observedMerged.push(branch)
      }
      // A member dropped earlier in the train as failed keeps the round's exit 1 (@cto 21284e14).
      return result(failed.length > 0 ? 1 : 0, observedMerged, failed, [], [], undefined, last.candidate)
    }
  }
  let terminal: QueueRunOutcome | undefined
  let composeBase = target
  for (const [index, selectedChange] of slots.entries()) {
    const { branch, status } = selectedChange
    if (status === "merging" && passing.length > 0) {
      deferSuffix(branch, slots.slice(index), "existing merging marker needs its recorded base")
      break
    }
    if (composeBase !== target && (await isAncestor(git, selectedChange.commit, composeBase))) {
      // Only a published target can prove this change was already integrated.
      // Leave its ending to the next round's normal reconciliation.
      deferSuffix(branch, slots.slice(index), "submitted head is contained by the unpublished predecessor")
      break
    }
    const judged = await judgeChange(selectedChange, composeBase)
    if (judged === undefined || "exitCode" in judged) {
      if (trainWidth === undefined && judged === undefined) continue
      if (judged !== undefined && (trainWidth === undefined || status === "merging")) return judged
      terminal = judged
      deferSuffix(branch, slots.slice(index + 1), "judgement ended the train before the suffix was composed")
      break
    }
    // The older direct queueRun callers have no declaration and still scan
    // past failed changes to land at most one. Declared rounds freeze a train.
    if (trainWidth === undefined) {
      const published = await land(judged)
      if (published !== undefined) return published
      continue
    }
    passing.push(judged)
    composeBase = judged.candidate
  }

  let landedTarget = target
  for (const [index, judged] of passing.entries()) {
    const { branch } = judged.selectedChange
    const published = await land(judged)
    if (published !== undefined && published.merged.includes(branch)) {
      observedMerged.push(branch)
      landedTarget = published.target
      continue
    }
    if (published !== undefined) terminal = published
    deferSuffix(
      branch,
      passing.slice(index + 1).map((item) => item.selectedChange),
      "publication did not land its base",
    )
    break
  }
  await pendingStop.write?.()
  const outcome = result(
    terminal?.exitCode ?? (failed.length > 0 ? 1 : 0),
    observedMerged,
    failed,
    [...(terminal?.stuck ?? [])],
    [...(terminal?.deferred ?? [])],
    terminal?.stopped,
    terminal !== undefined && terminal.target !== target ? terminal.target : landedTarget,
  )
  if (trainWidth === undefined || outcome.deferred.length < 2) return outcome
  const deferred = new Set(outcome.deferred)
  const deferredInOrder = slots.map((slot) => slot.branch).filter((branch) => deferred.delete(branch))
  return { ...outcome, deferred: [...deferredInOrder, ...deferred] }
}
