import { shellQuote } from "git-super/shell-command"
import { inspectCheckoutGitMetadata } from "git-super"
import { readCommitPath } from "git-super/commit-graph"
import {
  existsSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { tryAcquireFlock, type FlockHandle } from "@bearly/flock"
import type { ConditionalLogger } from "loggily"
import { adaptProcessGit, createProcess, gitFailure, pidPresence, processStartIdentity } from "@yrd/process"
import { readIssueDisplay } from "./issue-resolver.ts"
import { issueComparer, namesNoBead, samenessDetail } from "./issue-sameness.ts"
import { formatYrdCommand } from "./command-format.ts"
import {
  type AbandonedPostMerge,
  createPostMerge,
  type PostMergeCleanupEnd,
  readPostMergeIssueDiagnostics,
} from "./post-merge.ts"
import { repositoryHere } from "./declaration.ts"
import { createEnvironmentCleanup, environmentBytes, type ClosedEnvironment } from "./env-cleanup.ts"
import { readEnvIssueState, type EnvIssueState } from "./env-issue-state.ts"
import { ENV_CLOSE_QUEUED_EXIT, environmentInventory } from "./env-commands.ts"
import { processTerminate, type TerminatePort } from "./terminate.ts"
import {
  captureMergedComponentAuthors,
  componentRetirementOwner,
  retireMergedComponentAuthors,
  retireMergedRootAuthor,
  releaseRetainedCheckouts,
  retireComponentBranch,
  retireIssueBranches,
  readBranchProtections,
  advancedDrop,
  dropCommitCount,
  discardActorNote,
  type AdvancedRecord,
  componentDropHint,
  componentsHoldingBranch,
  retentionOf,
} from "./branch-retirement.ts"
import {
  holdsJudgeCommand,
  ROUND_OUTPUT_WINDOW_MS,
  type RetentionPace,
  sweepRoundOutputInRound,
  verdictProblem,
} from "./log-retention.ts"
import { RETIRED_ROOT_CUTOVER, retiredRootBeside, retiredRootSweep } from "./retired-root.ts"
import { runAdmission } from "./admission.ts"
import { runPreSubmit } from "./pre-submit.ts"
import {
  CHANGE_REF_DIAGNOSTICS,
  DRAFT_WINDOW_MS,
  EVENT_TRAILERS,
  FULL_READ_RUNS_MS,
  trailer,
  trailers,
  archivedChangesPrefix,
  archiveQueue,
  assertPlainEventQueueConfig,
  changeName,
  listQueueIntentsInRequestOrder,
  listStagedQueueIntents,
  queueIntentFile,
  readFixesMainMark,
  readQueueIntent,
  submitIntentById,
  settleQueueIntent,
  settleWaitingSubmit,
  markWithdrawn,
  stageQueueIntent,
  unstageQueueIntent,
  importSubmitIntent,
  preflightQueueGitConfig,
  isQueueEventShapeUnreadable,
  listRetireIntents,
  listStagedRetireIntents,
  retireIntentFile,
  retireRequestFor,
  retireRequestLine,
  listLegacyWithdrawIntents,
  readLegacyWithdrawIntent,
  settleLegacyWithdrawIntent,
  deferLegacyWithdrawIntent,
  WITHDRAW_INTENT_MAX_ATTEMPTS,
  standingSubmitRequests,
  quarantineUnreadableIntents,
  listQuarantinedRequests,
  quarantinedRequestEffect,
  submitRequestFor,
  submitRequestLine,
  checksOf,
  claimWorktrees,
  directMergeLine,
  drop,
  previewRetire,
  acceptsMergedLocalRetirement,
  retireLocalBranch,
  isAncestor as isAncestorOf,
  pauseLine,
  eventDirectMergeCommits,
  eventListRows,
  eventRows,
  enumerateChangeSegments,
  EventRefsAcquireExhausted,
  EventRefsMoved,
  isOpen,
  type ChangeStatus,
  createEventStore,
  createLocalEventStore,
  runnerFor,
  selectionFor,
  listRefs,
  queueFormat,
  pauseRef,
  queueRef,
  queueRefPrefix,
  parseChangeRef,
  changesRef,
  readChangeEvents,
  readBranchHistory,
  listChangeHistories,
  readEventQueue,
  readEventOps,
  readEventOpsWithRefs,
  readEventQueueWithChanges,
  setBranchIgnored,
  transientPush5xxOf,
  writeQueueEvent,
  writeQueueOverride,
  prepareWorktree,
  checkedTree,
  programRootCheck,
  openLog,
  gitIn,
  incidentIn,
  incidentLine,
  journalKey,
  normalizedRemote,
  queueName,
  resolveGitSelection,
  queueRun,
  LegacyOverridePresent,
  QueueAuthorityUnreadable,
  QueueRunAfterRunFailed,
  QueueRunEventRetryExhausted,
  onceEachHistoricalKey,
  readConfig,
  readJournals,
  readRunLog,
  runStartedAt,
  readRetainedFile,
  readStatus,
  remoteHead,
  remoteUrl,
  subjects,
  targetName,
  runCheck,
  DEFAULT_CHECK_BOUND_MS,
  effectiveCheckTimeoutMs,
  STEP_BOUNDS_MS,
  STEP_STATES,
  roundBoundMs,
  inspectSubmit,
  prepareSubmit,
  inspectSubmitAtHead,
  preparePinCarrier,
  PinCarrierConflict,
  freshnessLine,
  readRemoteCommit,
  readRemoteCommits,
  mirrorReadInstant,
  refreshQueueStatusStore,
  invalidateMirrorStamp,
  applyQueueIdentity,
  declaredQueueIdentity,
  UNDECLARED_QUEUE_IDENTITY,
  refAt,
  readDrafts,
  submit,
  withdraw,
  NothingToWithdraw,
  WithdrawDeferred,
  DropRetireRefused,
  sweepCandidateRefs,
  sweepCheckRefs,
  liftLine,
  OverrideRefused,
  overrideFacts,
  overrideLine,
  parseUntil,
  type OverrideFact,
  type OverrideEntry,
  type EnvRetiredNotice,
  type PostMergeAbandonedNotice,
  type OutboxNotice,
  type NotifyRecord,
  type OutsideRound,
  type RetiredRootNotice,
  type QueueReadStore,
  type OverrideTable,
  type PinCarrierPin,
  type PreparedPinCarrier,
  hears,
  conflictPassLine,
  noticeConflicts,
  notifyOutsideRound,
  notifyRetiredRoot,
  notifyEnvRetired,
  notifyPostMergeAbandoned,
  notifyWorkflowPage,
  type WorkflowPage,
  type WorkflowPageNotice,
  notifyOutbox,
  drainPendingNotifies,
  drainSweptAt,
  requeueFailedNotifies,
  notifyDrainLogPath,
  notifyDrainDue,
  notifiesAwaitingDrain,
  notifyDrainRunning,
  recordNotifyReceipt,
  sweepNotifyDrain,
  outboxesDue,
  OUTBOX_EVERY_MS,
  dispatchNotifications,
  overrideNotice,
  HEARTBEAT_GRACE_MS,
  HEARTBEAT_INTERVAL_MS,
  QUEUE_HEALTH_DOCUMENT,
  READ_HORIZON_MS,
  ROUND_BUDGET_MS,
  ROUND_LOCK,
  relaunchStalledHealthDocument,
  roundHealthDocument,
  withHeldIssueEvents,
  withOpenCloses,
  withMissingIssueVerbs,
  withLineFlow,
  type FlowReading,
  type LineFlow,
  gracefulStopHealthDocument,
  exitedHealthDocument,
  writtenHealthDocument,
  runtimeGitlinkPath,
  YRD_RUNTIME_COMPONENTS,
  YRD_RUNTIME_ENTRY,
  yrdEntryRevisionArgs,
  stopFact,
  QueuePaused,
  QueueNotPaused,
  type CheckResult,
  type CheckSpec,
  type CheckView,
  type Journals,
  type JournalRun,
  type JournalSummary,
  publishedChange,
  SCHEMA_VERSION,
  executionOf,
  readJournalSource,
  localAbsent,
  localValue,
  type Execution,
  type Local,
  type LocalSource,
  type Git,
  type IssueResolution,
  type AdmissionOutcome,
  type Submitted,
  type GitRunner,
  type GitObservation,
  type GitSelection,
  type HealthWriter,
  type LogRecord,
  type QueueConfig,
  type EmitOutcome,
  type WorkflowEmitRefusal,
  type WorkflowJournalRow,
  type WorkflowMerge,
  createWorkflows,
  queueWorkflowMerge,
  type HeldIssueEventsFact,
  type OpenCloses,
  type MissingIssueVerbs,
  type QueueHealthDocument,
  type ServiceExitFact,
  type ServiceIntentFact,
  type IdleRound,
  type QueueRunOutcome,
  type RunnerClaim,
  type RoundLine,
  type PauseRecord,
  type RuntimeGitlinkOff,
  type Change,
  type EventChange,
  type Event,
  type EventQueue,
  type DraftReading,
  type JournalCommand,
  type Row,
  type StopFact,
  remoteCallsLine,
  roundRemoteCallsRow,
  traceRemoteCalls,
  withRemoteSeam,
  lookupRunIndex,
  runIndexRef,
  runIndexPath,
  RUN_INDEX_CODES,
  openEvents,
  discardWorktree,
  holdQueueNotifyTree,
  removeWorktreeRunScaffold,
  type SubmitGitlink,
  queueWakeMark,
  wakeQueue,
  registeredWorktrees,
} from "@yrd/queue-core"
import {
  formatQueueAddress,
  formatStoredQueueAddress,
  parseQueueAddress,
  parseRunAddress,
  shownQueueAddress,
} from "./address.ts"
import { readUnitIntent } from "./unit-intent.ts"
import { noticeLine } from "./watch-notice.ts"
import { FILTER_FIELDS, eventNoticeLines, filterRows, rowLine, watchRows, type WatchRow } from "./watch-rows.ts"
import type { ChangeDetail, CheckPanel, DiffText } from "./watch-detail.tsx"

import type { DraftWindow, WatchQueue } from "./watch-list.tsx"
import type { WatchSnapshot, WatchSource } from "./watch-pane.tsx"
import { runOf } from "./watch-run.ts"
import { stripAnsi } from "@silvery/ansi"
import {
  STATE_WORDS,
  clock,
  diagnosticLines,
  firstLine,
  mediaDuration,
  revertWarningLine,
  timingLine,
} from "./watch-format.ts"
import {
  projectionFallbackReport,
  readRunHeader,
  readRunnerFacts,
  readRunnerService,
  type RunnerFacts,
} from "./watch-runner.ts"
import { runnerOf } from "./watch-runner-reading.ts"
import {
  readPublishedRunner,
  readRunnerLiveness,
  recordRunnerPush,
  RunnerPublisher,
  type RunnerLiveness,
} from "./runner-publication.ts"
import { decisionsOfRows, type RunDecision } from "./watch-stats.ts"
import { formatQueueStats, parseSince, queueStats, type SinceOrigin, type StatsBy } from "./queue-stats.ts"
import { formatQueueLs, groupOfRow, queueLs, filterLsRows, LS_FILTER_FIELDS } from "./queue-ls.ts"
import type { YrdCliExitCode, YrdCliIO } from "./types.ts"
import { SERVICE, noticeHealth, writeQueueHealth } from "./queue-health.ts"

const START_SERVICE_COMMAND = `hab up ${SERVICE}`
const CHECK_SERVICE_COMMAND = `hab ps ${SERVICE}`

// Whole-history issue fanout caused three host OOMs; cap total reads before
// starting the batch, so its count cap is also its concurrency cap (29673).
const ISSUE_DISPLAY_READ_CAP = 4

import { queueTempRoot, workdirOf } from "./workdir.ts"
import { usableCloseRequests } from "./env-close-requests.ts"
import { originHead, retainedComponentStoreHere } from "./queue-location.ts"
import {
  formatDeclarationSkewCure,
  formatUnknownNotifyEventWarning,
  formatUnknownTopLevelKeyWarning,
} from "./version.ts"
import {
  launchIssueEvent,
  submittedIssueEvent,
  type IssueEventLauncher,
  type IssueEventRecoveryClock,
  type IssueEventSubmitter,
} from "./issue-event-edge.ts"

function issueOutput(io: YrdCliIO, branch: string, resolution: IssueResolution | undefined) {
  if (resolution === undefined) {
    io.stderr(`yrd: WARNING: ${branch} has no issue link; no explicit issue binding was found\n`)
    return {}
  }
  return {
    issue: resolution.issue,
    ...(resolution.issues.length < 2 ? {} : { issues: resolution.issues }),
    issueSource: resolution.source,
    ...(resolution.commit === undefined ? {} : { issueCommit: resolution.commit }),
  }
}

/**
 * hh #38766 (@cto e0638180): a change that was just submitted records one `submitted` fact on the issue it names, so
 * the timeline has both ends of the change and not only the merge. The provider write costs ~35 s against a healthy km
 * and is unbounded while km holds its write lane, so it runs in a detached child (issue-event-edge.ts) and this returns
 * at once: the submit never waits for it and never fails on it. A launch that could not start is said here, by name.
 */
async function launchSubmitEvent(input: {
  readonly io: YrdCliIO
  readonly git: GitRunner
  readonly repo: string
  readonly workdir: string
  readonly env: NodeJS.ProcessEnv | undefined
  readonly targetRemote: string
  readonly targetBranch: string
  readonly submitted: Readonly<{
    branch: string
    head: string
    targetHead: string
    opened: string
    retry: boolean
    issue?: IssueResolution
    submitterProvenance?: IssueEventSubmitter
  }>
  readonly actor?: string
  readonly launch?: IssueEventLauncher
}): Promise<void> {
  const { submitted } = input
  if (submitted.issue === undefined) {
    input.io.stderr(`yrd: ${submitted.branch} names no issue, so no submitted event was written for it\n`)
    return
  }
  let issues: readonly string[] = submitted.issue.issues
  let declarationCommit = submitted.targetHead
  let url: string
  try {
    url = await remoteUrl(input.git, input.targetRemote)
    if (submitted.retry) {
      const store = createEventStore(input.repo, input.targetRemote, input.git.selection, input.git.backend)
      const retained = await readBranchHistory(store, input.targetBranch, submitted.branch)
      const opening = retained.history?.events.find((event) => event.id === submitted.opened && event.type === "opened")
      const base = opening === undefined ? undefined : trailer(opening, "Base")
      const originalIssue = opening === undefined ? undefined : trailer(opening, "Issue")
      const original = opening === undefined ? [] : trailers(opening, EVENT_TRAILERS.issues)
      const originalIssues = original.length > 0 ? original : originalIssue === undefined ? [] : [originalIssue]
      if (base === undefined || originalIssues.length === 0) {
        throw new Error(`opening ${submitted.opened} has no original issue or provider pin`)
      }
      declarationCommit = base
      issues = originalIssues
    }
  } catch (error) {
    input.io.stderr(
      `yrd: submitted event for ${issues.join(", ")} not launched: original operation could not be resolved: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    )
    return
  }
  for (const issue of issues) {
    const outcome = (input.launch ?? launchIssueEvent)({
      ...submittedIssueEvent(submitted.branch, submitted.head, issue, url),
      ...(submitted.submitterProvenance === undefined ? {} : { submitter: submitted.submitterProvenance }),
      ...(input.actor === undefined ? {} : { actor: input.actor }),
      projectRoot: input.repo,
      declaration: { repository: input.repo, commit: declarationCommit, target: submitted.targetHead },
      cwd: input.repo,
      workdir: input.workdir,
      env: input.env ?? process.env,
    })
    if (!outcome.launched) {
      input.io.stderr(`yrd: submitted event for ${issue} not launched: ${outcome.why}\n`)
    }
  }
}

/**
 * How long the relaunch may wait for the shared checkout before it says so.
 *
 * The round budget, deliberately: this wait REPLACES a round, so the service
 * should not wait unannounced for longer than a round was allowed to take. Past
 * it the wait is no longer "the updater is a moment behind" — it is a checkout
 * that is not coming, and the difference has to reach a person rather than
 * accumulate. The heartbeat keeps the waiting document fresh meanwhile; this cap
 * is the alarm, not the freshness.
 */
const RELAUNCH_WAIT_CAP_MS = ROUND_BUDGET_MS

/**
 * How long a relaunch exit waits for a running notify drain to deliver its notices (hh 42545). The drain stays in the
 * runner's process group (41937), so exiting under it kills it, and its notices wait for the next runner's first
 * round. The wait covers delivery only: on Hightea a drain delivers its rows in about ten seconds and then spends one to
 * four minutes writing receipts (2026-12-08), which the next runner's first round finishes (hh 42517). Past the cap
 * the runner relaunches anyway and says so.
 */
const RELAUNCH_DRAIN_WAIT_CAP_MS = 60_000

/**
 * How long a runtime pin move may wait for an empty line before the runner relaunches between rounds anyway (hh #43233,
 * @cto bf5a0524). Until then rounds go on on the loaded code; a busy line still gets the new code within this bound.
 */
const RELAUNCH_DEFER_CAP_MS = 30 * 60_000

/**
 * The bound on the one provider read that asks whether a given-up close's issue already ended (hh 44543). A read past
 * it answers "unreadable", and the give-up pages as before.
 */
const ABANDONED_ISSUE_READ_TIMEOUT_MS = 30_000

// Observe this module's checkout when it loads, before declaration fetching or
// any later queue call. A later disk HEAD is projection state, not loaded code.
const sourceDirectory = dirname(fileURLToPath(import.meta.url))
// The launcher remains in its entry landing even when it imports shared-main Yrd (28817).
// Resolve this path once: a later symlink promotion must not relabel loaded code.
const launcherAtLoad = await (async () => {
  let root: string | undefined
  try {
    const entry = process.argv[1]
    if (entry === undefined) return { root, error: "loaded launcher revision: process.argv[1] is absent" }
    root = dirname(dirname(realpathSync(entry)))
    await using child = createProcess()
    const result = await adaptProcessGit(child, { timeoutMs: 5000 }).run({
      repo: root,
      args: yrdEntryRevisionArgs("HEAD", YRD_RUNTIME_ENTRY),
    })
    if (result.code !== 0 || result.timedOut || result.signal || result.failure) {
      return { root, error: `loaded launcher revision at ${root}: ${gitFailure(result, 5000)}` }
    }
    const revision = result.stdout.trim()
    return revision === ""
      ? { root, error: `loaded launcher revision at ${root}: git rev-list returned empty output` }
      : { root, revision }
  } catch (error) {
    return { root, error: `loaded launcher revision at ${root ?? "unresolved entry"}: ${String(error)}` }
  }
})()

async function launcherRevision(git: Git, ref: string, label: string): Promise<{ revision?: string; error?: string }> {
  try {
    const revision = (await git(yrdEntryRevisionArgs(ref, YRD_RUNTIME_ENTRY))).trim()
    return revision === "" ? { error: `${label}: git rev-list ${ref} returned empty output` } : { revision }
  } catch (error) {
    return { error: `${label}: ${String(error)}` }
  }
}

const sourceAtLoad = await (async () => {
  await using process = createProcess()
  const source = adaptProcessGit(process, { timeoutMs: 5000 })
  try {
    // The SUPERPROJECT is read here, beside the checkout, because it is the
    // same kind of fact: what this runtime IS, observed once at module load.
    // It is what decides the relaunch exit (@i/10-yrd/24515) — the question is
    // "what path does this runtime occupy in its own superproject", never
    // "where is the queue working today".
    //
    // An empty answer is normal and not a failure: a standalone clone of yrd
    // has no superproject, so `--show-superproject-working-tree` prints
    // nothing and exits 0.
    const [checkout, head, superproject] = await Promise.all([
      source.run({ repo: sourceDirectory, args: ["rev-parse", "--show-toplevel"] }),
      source.run({ repo: sourceDirectory, args: ["rev-parse", "--verify", "HEAD^{commit}"] }),
      source.run({ repo: sourceDirectory, args: ["rev-parse", "--show-superproject-working-tree"] }),
    ])
    for (const result of [checkout, head, superproject]) {
      if (result.code !== 0 || result.timedOut || result.signal || result.failure) {
        throw new Error(`source Git in ${sourceDirectory}: ${gitFailure(result, 5000)}`)
      }
    }
    const superprojectRoot = superproject.stdout.trim()
    // RULING 3(a) (27886, @cto 2026-10-07): the declared in-process component
    // vector, read at module load from the superproject this runtime runs from
    // — the same instant, and the same kind of fact, as the own path's checkout
    // and HEAD above. A declared path this superproject does not record is not
    // a component of this world and is absent from the vector; the set the
    // bundle actually reaches is pinned by runtime-components.test.ts.
    let components: readonly Readonly<{ path: string; sha: string }>[] = []
    let componentsError: string | undefined
    // CORRECTION 1 (@cto 27886 ruling 3(a), 2026-10-07): the LOADED pin of a declared component is its own
    // checkout's HEAD at this instant — the same rule the own path above already follows. ls-tree supplies
    // MEMBERSHIP only. On the mutable undeclared source (24515) the updater can move the superproject's
    // RECORD before it moves the checkout, so a recorded pin read as "loaded" claims code this process is
    // NOT running: the next target equals the record, the exit never arms, and the loop keeps running the old
    // dependency silently. Loaded physical, and WARN where the two disagree.
    const componentsDrift: { path: string; loaded: string; recorded: string }[] = []
    const componentsUnreadable: string[] = []
    if (superprojectRoot !== "") {
      const listed = await source.run({
        repo: superprojectRoot,
        args: ["ls-tree", "-z", "HEAD", "--", ...YRD_RUNTIME_COMPONENTS],
      })
      if (listed.code !== 0 || listed.timedOut || listed.signal || listed.failure) {
        // Never silent: the exit still arms on the own path, but the vector is
        // short and gitlinkOf says so where a reader sees it.
        componentsError = `git ls-tree HEAD in ${superprojectRoot}: ${gitFailure(listed, 5000)}`
      } else {
        const resolved: { path: string; sha: string }[] = []
        for (const row of gitlinks(listed.stdout)) {
          const componentHead = await source.run({
            repo: join(superprojectRoot, row.path),
            args: ["rev-parse", "--verify", "HEAD^{commit}"],
          })
          if (componentHead.code !== 0 || componentHead.timedOut || componentHead.signal || componentHead.failure) {
            // The checkout cannot be read, so nothing may be claimed about what this process loaded: keep the
            // recorded pin and say so loudly rather than inventing a loaded value.
            componentsUnreadable.push(`${row.path}: ${gitFailure(componentHead, 5000)}`)
            resolved.push({ path: row.path, sha: row.sha })
            continue
          }
          const loaded = componentHead.stdout.trim()
          if (loaded !== row.sha) componentsDrift.push({ path: row.path, loaded, recorded: row.sha })
          resolved.push({ path: row.path, sha: loaded })
        }
        components = resolved
      }
    }
    return {
      checkout: checkout.stdout.trim(),
      sha: head.stdout.trim(),
      superproject: superprojectRoot,
      components,
      componentsError,
      componentsDrift,
      componentsUnreadable,
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
})()

export type CoreQueueCommand =
  | Readonly<{
      command: "submit"
      branch?: string
      submitter: string
      eventSubmitter?: IssueEventSubmitter
      issue?: string
      ctoVerdict?: string
      dryRun?: boolean
      prepare?: boolean
      pins?: readonly PinCarrierPin[]
    }>
  | Readonly<{ command: "pause"; by: string; reason: string; cause?: "operator" | "maintenance" }>
  /** #41244: deliver the merged notices a round queued instead of paying for them, in journal order. */
  | Readonly<{ command: "drain-notify"; requeueFailed?: string }>
  | Readonly<{ command: "resume"; by: string; reason?: string }>
  | Readonly<{
      command: "override"
      action: "off" | "clear" | "list"
      check?: string
      until?: string
      reason?: string
      by: string
      verified: boolean
    }>
  | Readonly<{ command: "withdraw"; branch: string; by: string; reason?: string; recipient?: string }>
  | Readonly<{
      command: "drop"
      branch: string
      by: string
      reason?: string
      recipient?: string
      retire?: Readonly<{ tip: string; discard?: boolean; issue?: string; supersededBy?: string; dryRun?: true }>
    }>
  | Readonly<{
      command: "drop-issue"
      issue: string
      by: string
      reason?: string
      recipient?: string
      submodules?: boolean
      dryRun?: boolean
      apply?: boolean
    }>
  | Readonly<{
      command: "drop-local"
      discard?: boolean
      /** With discard: the full commit that superseded the discarded tip (@cto 44e1fa74). */
      supersededBy?: string
      releaseCheckout?: boolean
      submodules?: boolean
      dryRun?: boolean
      apply?: boolean
      branch: string
      tip: string
      issue?: string
      by: string
      reason?: string
      recipient?: string
      authorRepo?: string
    }>
  | Readonly<{ command: "ignore"; branch: string; by: string; reason: string }>
  | Readonly<{ command: "unignore"; branch: string; by: string }>
  | Readonly<{ command: "run"; tier?: "normal" | "long" }>
  | Readonly<{
      command: "archive"
      dryRun: boolean
      by: string
      minAgeDays?: number
      state?: "merged" | "cancelled"
      limit?: number
    }>
  | Readonly<{
      command: "sweep-candidates"
      remote?: string
      dryRun?: boolean
      batchSize?: number
    }>
  | Readonly<{
      command: "merge"
      branch: string
      submitter: string
      issue?: string
      /**
       * The author's checkout, which a change that is not open is submitted
       * from; absent when the command runs outside a clone, which can merge
       * only a change already in line.
       */
      author?: Readonly<{ repo: string; selection: GitSelection; remote?: string }>
      noCheck?: boolean
    }>
  | Readonly<{
      command: "up"
      intervalSeconds?: number
      stop?: AbortSignal
      /** Process start time override for test witnesses (25502). Defaults to performance.timeOrigin. */
      startedAt?: string | Date
      /**
       * The gitlink carrying this yrd. Absent, its physical path and the
       * checkout observed at module load are used, even if the target moved
       * ahead. A test can name them without running from a submodule checkout.
       */
      gitlink?: Readonly<{ path: string; sha: string }>
      /**
       * How long the relaunch waits for the shared checkout before it ends
       * stuck. Defaults to {@link RELAUNCH_WAIT_CAP_MS}.
       *
       * A test names it for one reason only: the production cap is ten minutes,
       * and a test that actually waited that long would be deleted rather than
       * fixed the first time it was slow. The BEHAVIOUR under test is the same
       * at 50ms and at ten minutes.
       */
      relaunchWaitCapMs?: number
      /**
       * How long the relaunch exit waits for a running notify drain. Defaults to {@link RELAUNCH_DRAIN_WAIT_CAP_MS};
       * a test names it for the reason it names `relaunchWaitCapMs`.
       */
      relaunchDrainWaitCapMs?: number
      /**
       * How long a runtime pin move defers its relaunch while changes wait. Defaults to {@link RELAUNCH_DEFER_CAP_MS};
       * a test names it for the reason it names `relaunchWaitCapMs`.
       */
      relaunchDeferCapMs?: number
      /**
       * How long the loop waits on another round's lock before it logs the wait
       * as long. Defaults to `ROUND_BUDGET_MS`. A test names it for the reason
       * it names `relaunchWaitCapMs`: the behaviour past the budget is the same
       * at 50ms and at ten minutes.
       */
      roundLockStallMs?: number
      /**
       * How often the loop restates its health document. Defaults to
       * {@link HEARTBEAT_INTERVAL_MS}.
       *
       * A test names it, and the grace below, for the reason it names
       * `relaunchWaitCapMs`: the production heartbeat is a minute and its grace
       * five, and the behaviour under test — a document that stays fresh while
       * its writer lives, and goes overdue once it stops — is the same at a
       * tenth of a second.
       */
      heartbeatIntervalMs?: number
      /** How long past its next heartbeat the document is still believed. Defaults to {@link HEARTBEAT_GRACE_MS}. */
      heartbeatGraceMs?: number
      /** Awaited after each round, before the gitlink is read; a test mutates the world or stops the service here. */
      afterRound?: (outcome: QueueRunOutcome) => void | Promise<void>
      /**
       * Awaited after EVERY round, including every round that holds a stopped
       * line, with the document that round wrote.
       *
       * It is the seam that sees the PAGE: a stuck change stops the line and the
       * service stays up holding it (the andon, operator 2026-09-16), so a test
       * reads the page here and stops the service through `stop`. A test
       * without it would hold a stopped line forever, which is the correct
       * behaviour and an untestable one.
       */
      afterHealth?: (document: QueueHealthDocument) => void | Promise<void>
      /**
       * The process's termination signal, as a port (25430). Defaults to this
       * process's SIGTERM and a re-raise of it; a test supplies its own, since
       * a real SIGTERM would end the test runner.
       */
      terminate?: TerminatePort
    }>
  | Readonly<{
      command: "list"
      /** Case-insensitive OR terms over the branch, the subject, the run and the failure (S2.12). */
      terms?: readonly string[]
      /** One row per change instead of one per run (S2.13). */
      latest?: boolean
      /** Refresh until an ending, or until stopped: `yrd queue list --watch`, and `yrd watch` (README 1069). */
      watch?: boolean
      /** Seconds between refreshes while watching; the default is 5. */
      intervalSeconds?: number
      /** Stops the watch; a test ends the loop with it, a terminal ends it with a signal. */
      stop?: AbortSignal
      /**
       * Exit 1 instead of 0 when a filter term matches no rows, for a caller who
       * wants a zero treated as failure. Default stays exit 0: a filter term
       * matching zero rows is user input producing an empty result, not an
       * invariant violation, and this keeps every existing script working
       * (@chief ruling, 2026-09-07, a-state-name-filters-to-zero-rows-and-exit-zero AC1).
       * Only the one-shot reading honours it; `watch` already refuses louder
       * (exit 2) when a selector matches nothing, which this does not change.
       */
      requireMatch?: boolean
      /** Show ended event segments beyond the default read horizon. */
      all?: boolean
      /** Include unsubmitted branch heads on event queues. */
      drafts?: boolean
    }>
  | Readonly<{
      command: "show"
      branch?: string
      all?: boolean
      markdown?: boolean
      compact?: boolean
      noAnnotations?: boolean
      currentDeliveryScope?: string
    }>
  | Readonly<{
      command: "stats"
      /** `3h`, an instant, or a commit: rows decided before it and refs whose tip is older are outside the window. */
      since?: string
      /** The grouping under the whole-queue line: `submitter` (default) or `branch`. */
      by?: StatsBy
      /** The instant the stats are at; a test pins it, the CLI takes the clock. */
      now?: Date
    }>
  | Readonly<{ command: "check"; names: readonly string[] }>
  | Readonly<{
      command: "ls"
      terms?: readonly string[]
      now?: Date
      requireMatch?: boolean
    }>

/** What each command is called when it has to say it needs a queue. */
const NAMED: Readonly<Record<CoreQueueCommand["command"], string>> = {
  check: "check",
  archive: "queue archive",
  drop: "drop",
  "drain-notify": "queue drain-notify",
  "drop-issue": "drop --issue",
  "drop-local": "drop --local",
  ignore: "ignore",
  ls: "queue ls",
  pause: "queue pause",
  list: "queue list",
  merge: "merge",
  override: "queue override",
  run: "queue run",
  show: "queue show",
  stats: "queue stats",
  submit: "submit",
  unignore: "unignore",
  resume: "queue resume",
  "sweep-candidates": "queue sweep-candidates",
  up: "queue up",
  withdraw: "queue withdraw",
}

/**
 * The environment a command's Git reads, and, for a submit that pushes, its remote-call count said on stderr
 * when disposed (25570 row 3); the trace directory goes with it. Any other command gets `env` back untouched.
 * The capture travels only in the returned environment, never in process.env (25626, @cto C1): an omitted `env`
 * becomes this process's environment plus the capture, so the submit's own Git keeps it and nothing else does.
 */
function submitCalls(
  request: CoreQueueCommand,
  env: NodeJS.ProcessEnv | undefined,
  io: YrdCliIO,
): Readonly<{ env: NodeJS.ProcessEnv | undefined }> & Disposable {
  if (request.command !== "submit" || request.dryRun === true) return { env, [Symbol.dispose]: () => undefined }
  const directory = mkdtempSync(join(tmpdir(), "yrd-submit-trace2-"))
  const traced = traceRemoteCalls(directory, { seams: true, refresh: true, ...(env === undefined ? {} : { env }) })
  return {
    env: { ...(env ?? process.env), ...traced.env },
    [Symbol.dispose]() {
      try {
        const calls = traced.end()
        io.stderr(`yrd: submit remote calls: ${remoteCallsLine(calls)}\n`)
        io.stderr(`yrd: submit remote call detail: ${JSON.stringify(roundRemoteCallsRow(calls))}\n`)
      } catch (error) {
        io.stderr(`yrd: submit remote calls unknown: ${error instanceof Error ? error.message : String(error)}\n`)
      }
    },
  }
}

/** Classify only the established index reader's result; remote errors remain failed reads. */
async function readRunIndexPrecondition(
  store: Parameters<typeof lookupRunIndex>[0],
  queue: string,
): Promise<Readonly<{ kind: "ready" }> | Readonly<{ kind: "missing" | "corrupt" | "failed-read"; message: string }>> {
  try {
    await lookupRunIndex(store, queue, 1)
    return { kind: "ready" }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith(`${RUN_INDEX_CODES.missing}:`)) return { kind: "missing", message }
    if (message.startsWith(`${RUN_INDEX_CODES.corrupt}:`)) return { kind: "corrupt", message }
    return { kind: "failed-read", message }
  }
}

/**
 * Run one queue command on the new core.
 *
 * A repository whose declaration does not select this core is refused HERE,
 * with the one line that cures it. Until M6 this answered `undefined` and every
 * one of the six call sites in cli.ts carried its own `?? notSelected(...)` —
 * six chances to forget, for a fallthrough to an incumbent that no longer
 * exists.
 */
export async function coreQueueCommand(
  repo: string,
  io: YrdCliIO,
  request: CoreQueueCommand,
  options: Readonly<{
    json?: boolean
    env?: NodeJS.ProcessEnv
    workdir?: string
    /** The queue branch selected by the CLI; absent means origin/HEAD. */
    queue?: string
    /** Explicit submission destination; the author checkout remains the source. */
    remote?: string
    log?: ConditionalLogger
    /** Fixed from the command's first queue read through every service round. */
    selection?: GitSelection
    /** A terminal with a keyboard on the other end: the watch draws its pane instead of printing rounds. */
    interactive?: boolean
    /** Hand the existing interactive reader to a pane composing several queues. */
    watchSource?: (source: WatchSource) => void
    /** One-shot list/show opt-in: an existing queue-owned clone, never a writer's authority. */
    localStatusStore?: Readonly<{ path: string; transport: string }>
    /**
     * Explicit project root: `show` uses its committed issues.yml for display; writer commands opt in
     * to automatic issue closing. Absent, neither display reads nor automatic closes run.
     */
    projectRoot?: string
    /**
     * How a merged item event starts (hh #38766): production leaves this absent and the detached child is launched.
     * A test names its own launcher so a merge round is proven without spawning a CLI.
     */
    launchEvent?: IssueEventLauncher
    /** hh 41167: a test shortens the write's attempt budget that startup recovery waits out before it asks. */
    issueEventClock?: IssueEventRecoveryClock
    /**
     * Whether `repo` is the queue's own clone (`QueueLocation.owned`). Only
     * then may a compose populate the submodule stores it borrows from;
     * composing from a seat's checkout leaves that tree exactly as it found it.
     */
    populateReference?: boolean
    /** #41244: how the round-end sweep starts the detached notify drain; production leaves it absent. */
    spawnDrain?: (input: Readonly<{ argv: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }>) => void
  }> = {},
): Promise<YrdCliExitCode> {
  /**
   * The selected queue branch carries no declaration, so it runs no queue.
   *
   * `ref` is whatever was resolved — an explicit `--queue <repo>#<branch>` or
   * the default `origin/HEAD` of `repo` — and this function cannot tell which:
   * by the time a caller reaches here, `resolveQueueLocation` has already
   * turned an omitted `--queue` into a concrete branch name (queue-location.ts),
   * so an addressed miss and a repository that never declared one at all
   * produce the identical call. The cure below is worded to hold for both.
   */
  const noQueueOnTarget = async (ref: string): Promise<YrdCliExitCode> => {
    let cleanup = ""
    if (request.command === "drop-local" || request.command === "drop-issue") {
      const store = retainedComponentStoreHere(io.cwd)
      cleanup =
        store === undefined
          ? "For retained-checkout cleanup, run from the superproject that vendors it.\n"
          : request.command === "drop-local"
            ? `This is a cold retained store with no live checkout, so there is nothing to release. Retire the branch from the store itself:\n` +
              `cd ${shellQuote(store)} && yrd ${[
                "drop",
                request.branch,
                "--local",
                "--tip",
                request.tip,
                ...(request.issue === undefined ? [] : ["--issue", request.issue]),
                ...(request.reason === undefined ? [] : ["--reason", request.reason]),
              ]
                .map(shellQuote)
                .join(" ")}\n`
            : `This is a cold retained store with no live checkout: run the issue-scoped local drop from ${store}.\n`
      const authorRepo = store === undefined ? repositoryHere(io.cwd) : undefined
      if (authorRepo !== undefined) {
        let owner: string | undefined
        try {
          const authorGit = gitIn(authorRepo, undefined, selection, { env })
          owner = (await authorGit(["rev-parse", "--show-superproject-working-tree"])).trim()
        } catch (cause) {
          cleanup =
            `For retained-checkout cleanup, cannot read the author superproject at ${authorRepo}: ${cause instanceof Error ? cause.message : String(cause)}. ` +
            "Run from the superproject that vendors it.\n"
        }
        if (owner !== undefined) {
          const root = owner === "" ? authorRepo : owner
          const ownBranch = owner === "" && request.command === "drop-local"
          const command = formatYrdCommand(
            io,
            [
              "drop",
              ownBranch ? request.branch : "<root-branch>",
              "--local",
              "--tip",
              ownBranch ? request.tip : "<root-tip>",
              "--issue",
              request.issue ?? "<issue>",
              "--reason",
              request.reason ?? "<why>",
              "--release-checkout",
              "--submodules",
            ],
            root,
          )
          cleanup =
            `For retained-checkout cleanup, preview from the author repository's owning root: ${command}\n` +
            "Use the root branch and its exact tip, review the receipt, then repeat with --apply.\n"
        }
      }
    }
    io.stderr(
      `yrd: ${NAMED[request.command]} needs a queue, and ${ref} carries no .yrd.yml. ` +
        "The queue's config lives on the queue branch itself. Point at a different one with " +
        "--queue <repo>#<branch>, or, if this repository is a submodule with none of its own, " +
        "the superproject that vendors it gates the change instead, by checking the gitlink, " +
        `not a declaration here. Repository: ${repo}.\n` +
        cleanup,
    )
    return 2
  }
  // A SUBMIT SAYS WHAT IT COST (25570 row 3): every git process from here on, this command's own, Gitomic's and
  // each moved submodule's, writes git's trace2 log, and one stderr line counts the remote calls and ssh logins
  // when the command ends, however it ends. Traced before the first Git below is built, which is when it reads
  // its environment. A dry run pushes nothing and is not counted.
  using traced = submitCalls(request, options.env, io)
  const env = { ...(traced.env ?? process.env) }
  if (
    request.command === "show" &&
    request.noAnnotations === true &&
    (request.compact !== true ||
      request.all !== true ||
      options.json !== true ||
      request.branch !== undefined ||
      request.markdown === true)
  ) {
    io.stderr("yrd: queue show --no-annotations requires --all --json --compact without a branch or --markdown\n")
    return 2
  }
  if (
    request.command === "show" &&
    request.markdown === true &&
    (request.branch === undefined || request.all === true || options.json === true || options.projectRoot !== undefined)
  ) {
    io.stderr("yrd: queue show --markdown requires one branch and excludes --all, --json and --project-root\n")
    return 2
  }
  // The caller's own checkout, kept before a local status store replaces `repo`: a commit the caller names
  // (stats --since <commit>) is theirs, and the store holds only what the queue tick fetched (hh #40878).
  const callerRepo = repo
  if (options.localStatusStore !== undefined) {
    if (
      request.command !== "list" &&
      request.command !== "show" &&
      request.command !== "ls" &&
      request.command !== "stats"
    ) {
      throw new Error("the local queue status store is only for list/show/ls/stats")
    }
    if (!existsSync(options.localStatusStore.path)) {
      throw new Error(`queue status store ${options.localStatusStore.path} is absent`)
    }
    repo = options.localStatusStore.path
  }
  if (options.populateReference === true) await preflightQueueGitConfig(repo, env, io.reportGitAuthCure)
  const selection = options.selection ?? (await resolveGitSelection(repo, { env }))
  const git = gitIn(repo, undefined, selection, { env })
  const log = options.log?.child("queue")
  const remote = options.remote ?? "origin"
  const queue = options.queue ?? (await withRemoteSeam("originHead", () => originHead(git)))
  const target = { branch: queue, remote }
  const targetLabel = `${remote}/${queue}`
  // This document reads one exact event chain, before mirror refresh, declaration,
  // drafts, issue display or the whole-queue listing. Only Markdown reaches stdout.
  if (request.command === "show" && request.markdown === true && request.branch !== undefined) {
    const branch = request.branch
    const store = createEventStore(repo, remote, selection, git.backend)
    const selected = await readBranchHistory(store, queue, branch, { maxEvents: 50 })
    const history = selected.history
    if (history === undefined) throw new Error(`${selected.ref} in ${repo}: no event history for ${branch}`)
    const now = history.state.at
    if (now === undefined) throw new Error(`${selected.ref} in ${repo}: event history has no recorded time`)
    const segments = enumerateChangeSegments(history.events, selected.ref, repo)
    const rows = eventListRows(new Map([[branch, segments.map((segment) => segment.state)]]), [], {
      all: true,
      now,
    }).document.map(({ position: _position, ...row }) => row)
    // As in ordinary single-branch show, a one-branch fold knows no merge-line
    // position. JSON fences preserve every other row value without Markdown
    // interpolation; authored backticks, pipes and HTML stay literal data.
    const scope = {
      branch,
      ref: selected.ref,
      tip: history.state.tip,
      complete: true,
      events: history.events.length,
      maxEvents: 50,
    }
    io.stdout(
      `# Yrd change history\n\n${jsonFence(JSON.stringify(scope, null, 2))}\n\n## Changes\n\n${jsonFence(JSON.stringify(rows, null, 2))}\n`,
    )
    return 0
  }
  const localStatus = options.localStatusStore
  let statusAsOf: string | undefined
  if (localStatus !== undefined) {
    const actual = await remoteUrl(git, remote)
    if (actual !== localStatus.transport) {
      throw new Error(`queue status store ${repo} has ${remote} ${actual}, expected ${localStatus.transport}`)
    }
    // A READ NEVER FETCHES (@cto b9269c70): the queue's own records in this store are the authority for queue
    // state, and only the service's own tick fetches, on its existing route. The read takes the last completed
    // refresh's acquisition instant from the store's own refresh record, so an unreachable remote cannot fail a
    // read and a store that was never refreshed reads as unknown rather than as if it were current. `--fresh` is
    // the one path that asks the remote.
    statusAsOf = mirrorReadInstant(repo)?.toISOString()
    // "Unknown without refresh", said out loud: a store this machine has never read carries no record of this
    // queue at all, so there is nothing to answer from. That is a refusal that names the fix, never an empty queue
    // and never a fetch a read is not allowed to make (@cto b9269c70). Any ref under the queue's own prefix is a
    // record — the event marker, a change chain, or a legacy per-change ref the refusal below still names — so a
    // store this machine HAS read is never called cold.
    const knownRefs = await listRefs(`${queueRefPrefix(queue)}/`, createLocalEventStore(repo, selection, git.backend))
    if (knownRefs.size === 0) {
      throw new Error(
        `this machine has never read ${remote}#${queue}: ${repo} holds no ${queueRef(queue)} and no change refs, ` +
          "so queue state is unknown without refresh. Run " +
          `\`${formatQueueCommand(io, actual, ["queue", request.command, "--fresh"])}\` ` +
          "to ask the remote, or let the queue service's next tick refresh this store.",
      )
    }
  }
  const statusSource = localStatus === undefined ? "remote" : "local"
  const statusFact = () =>
    statusSource === "local"
      ? { source: statusSource, remote: "not refreshed", ...(statusAsOf === undefined ? {} : { asOf: statusAsOf }) }
      : { source: statusSource, asOf: statusAsOf ?? new Date().toISOString() }
  const statusLine = (): string => {
    if (statusSource === "local") {
      return statusAsOf === undefined
        ? "queue state as of unknown (local; remote not refreshed)"
        : `queue state as of ${statusAsOf} (local; remote not refreshed)`
    }
    const asOf = statusAsOf ?? new Date().toISOString()
    const ageMs = Date.now() - Date.parse(asOf)
    return `Source: ${statusSource}; as of ${asOf}${ageMs < 120_000 ? "" : ` (${Math.floor(ageMs / 1000)}s old)`}.`
  }
  /** The same instant as a page says it: the hour, its day once that is not today, its age once over two minutes. */
  const pageAsOf = (): string => {
    if (statusSource === "local" && statusAsOf === undefined) {
      return "As of an unknown time (this machine's copy has no refresh time)"
    }
    const now = new Date()
    const at = statusAsOf === undefined ? now : new Date(statusAsOf)
    const day = at.toDateString() === now.toDateString() ? "" : `${at.toDateString().slice(4, 10)} `
    const ageMs = now.getTime() - at.getTime()
    return `As of ${day}${clock(at)}${ageMs < 120_000 ? "" : ` (${mediaDuration(ageMs)} old)`}`
  }
  const statusEventStore = (eventRemote: string): QueueReadStore =>
    localStatus === undefined
      ? createEventStore(repo, eventRemote, selection, git.backend)
      : createLocalEventStore(repo, selection, git.backend)
  const refuseMissingEventMarker = async (eventRemote: string, name: string): Promise<never> => {
    const prefix = queueRefPrefix(name)
    const refs = await listRefs(`${prefix}/`, statusEventStore(eventRemote))
    if (refs.size === 0) {
      throw new Error(`no queue exists at ${prefix}/ in queue status store ${repo}: observed no refs under that prefix`)
    }
    const legacy = [...refs.keys()].find((ref) => parseChangeRef(name, ref) !== undefined)
    const observed =
      legacy === undefined
        ? `no event marker ${queueRef(name)} and no legacy change ref under ${prefix}/`
        : `no event marker ${queueRef(name)}; observed legacy change ref ${legacy}`
    throw new Error(`queue status store ${repo} has ${observed}; use --fresh for this reading`)
  }
  type CapturedDeclaration = Readonly<{ config: QueueConfig; oid: string; fetched?: ReadonlyMap<string, string> }>
  // The commands that EXECUTE the target's declaration read it strictly: a key they
  // cannot read is a step they would skip. Every other command only addresses the
  // queue — submit, list, show, ls, stats, withdraw, drop, pause, resume, ignore,
  // unignore, override, sweep-candidates — and tolerates a key newer than its own
  // parser, out loud (27187; the `derive:` landing of 2026-10-02 refused every
  // older environment's submit).
  const RUNS_THE_DECLARATION: ReadonlySet<CoreQueueCommand["command"]> = new Set<CoreQueueCommand["command"]>([
    "up",
    "run",
    "merge",
    "check",
  ])
  // 29630: a key only past declarations should carry is said out loud on the declaration in force, never run; once per
  // process, since the service re-reads the declaration every round.
  const historicalKeys = onceEachHistoricalKey((cure) => io.stderr(`yrd: .yrd.yml ${cure} (${targetLabel}).\n`))
  // The target's declaration as the target holds it now: fetched, read in full
  // and held to its keys, then the remote it names resolved. Undefined when the
  // target carries no `.yrd.yml` at all — there is no queue there; a
  // declaration that exists and cannot be read throws. One reading serves a
  // one-shot command; the service reads again before every round, so an edit at
  // the target takes effect on the next round.
  const declaration = async (): Promise<CapturedDeclaration | undefined> => {
    // 28867 B1 (@cto 0d28de34): one exact fetch reads the target with its queue ref and retired pause ref, so the
    // format check and submit's admission reuse it instead of reading the same origin twice more.
    const fetched =
      localStatus === undefined
        ? await readRemoteCommits(git, remote, [`refs/heads/${queue}`, queueRef(queue), pauseRef(queue)])
        : undefined
    const oid = fetched === undefined ? await refAt(git, `refs/heads/${queue}`) : fetched.get(`refs/heads/${queue}`)
    if (oid === undefined) throw new Error(`the target ${targetLabel} is not at ${remote}`)
    let declared: QueueConfig | undefined
    try {
      declared = await readConfig(
        git,
        oid,
        target,
        RUNS_THE_DECLARATION.has(request.command)
          ? { historicalKeys }
          : {
              historicalKeys,
              newerKeys: (keys) => {
                io.stderr(formatUnknownTopLevelKeyWarning(targetLabel, NAMED[request.command], keys))
              },
              unknownNotifyEvents: (unknown) => {
                io.stderr(formatUnknownNotifyEventWarning(targetLabel, NAMED[request.command], unknown))
              },
            },
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      // A read that only ADDRESSES the queue (submit and the other queue-addressing
      // verbs) downgrades an unknown TOP-level key to a warning (27187/27796) and an
      // unknown `notify[].on` event to a warning plus a skipped entry, since the entry
      // still fires for the events this reader knows and never fires an all-unknown one
      // (28619). A newer value inside a key this Yrd DOES know that is not a notify
      // event — and a merely malformed value — still refuses; the bare "cannot be read"
      // line then named neither the cure nor how to tell a newer declaration from a
      // merely malformed one, so an older base had no path forward (28510). Name both,
      // as a MECHANISM and not a guessed cause (the same refusal fires for a bad
      // declaration). A read that RUNS the declaration keeps today's line: the queue is
      // the reader that must know every key, and it is not the older one.
      const skew = RUNS_THE_DECLARATION.has(request.command)
        ? ""
        : formatDeclarationSkewCure(targetLabel, NAMED[request.command])
      throw new Error(
        `the declaration at ${targetLabel} cannot be read: ${detail}${skew} Repository: ${repo}; caller: ${io.cwd}.`,
        {
          cause: error,
        },
      )
    }
    if (declared === undefined) return undefined
    return { config: declared, oid, ...(fetched === undefined ? {} : { fetched }) }
  }
  const captured = await withRemoteSeam("declaration", declaration)
  if (
    (request.command === "drop-local" && !request.releaseCheckout) ||
    (request.command === "drop" && request.retire !== undefined)
  ) {
    const tip = request.command === "drop-local" ? request.tip : request.retire?.tip
    if (tip !== undefined) {
      // 388xx: --repo names the author store; the branch lives in the checkout that names it, not in the queue clone.
      const namedAuthorRepo =
        request.command === "drop-local" && request.authorRepo !== undefined ? resolve(request.authorRepo) : undefined
      const authorRepo = namedAuthorRepo ?? retainedComponentStoreHere(io.cwd) ?? repositoryHere(io.cwd)
      if (authorRepo === undefined) {
        throw new Error("drop --local requires the authoring repository as cwd, or name it with --repo <path>")
      }
      const report = await retireComponentBranch({
        repo: authorRepo,
        git: gitIn(authorRepo, undefined, selection, { env }),
        selection,
        env,
        io,
        destination: request.command === "drop-local" ? "local" : "origin",
        targetDeclared: captured !== undefined,
        sameIssue: issueComparer({
          projectRoot: authorRepo,
          cwd: authorRepo,
          ...(env === undefined ? {} : { env }),
          stderr: (text) => io.stderr(text),
        }),
        request:
          request.command === "drop-local"
            ? {
                branch: request.branch,
                tip: request.tip,
                by: request.by,
                issue: request.issue,
                reason: request.reason,
                discard: request.discard,
                ...(request.supersededBy === undefined ? {} : { supersededBy: request.supersededBy }),
              }
            : {
                branch: request.branch,
                tip,
                by: request.by,
                reason: request.reason,
                ...(request.retire?.discard ? { discard: true } : {}),
                ...(request.retire?.issue === undefined ? {} : { issue: request.retire.issue }),
                ...(request.retire?.supersededBy === undefined ? {} : { supersededBy: request.retire.supersededBy }),
                ...(request.retire?.dryRun ? { dryRun: true as const } : {}),
              },
      }).catch((cause: unknown) => {
        throw new Error(
          `${authorRepo}: component retirement failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          { cause },
        )
      })
      if (report !== undefined) {
        let summary: string
        if (request.command === "drop" && request.retire?.dryRun) {
          const eligible = report.eligible
          if (eligible === undefined) {
            throw new Error("origin retirement preview returned no eligibility judgment")
          }
          summary = [
            `origin retirement preview in ${authorRepo}: eligible ${eligible.length}, kept ${report.kept.length}, failed ${report.failed.length}`,
            ...eligible.map((row) =>
              [
                `${row.branch}: eligible at ${row.head}`,
                row.reason,
                ...("uniqueCommits" in row ? [`${row.uniqueCommits} unique commits`] : []),
              ].join("; "),
            ),
          ].join("\n")
        } else {
          summary = `${request.command === "drop-local" ? "local" : "origin"} retirement in ${authorRepo}: retired ${report.removed.length}, kept ${report.kept.length}, failed ${report.failed.length}`
        }
        emit(
          io,
          options.json,
          report,
          [
            summary,
            ...report.removed.flatMap((row) =>
              !("headMove" in row) || row.headMove === undefined
                ? []
                : [
                    `${row.branch}: HEAD detached at ${row.headMove.after.detached} (was ${row.headMove.before.symbolic})`,
                  ],
            ),
            ...report.kept.map(
              (row) => `${row.branch}: ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`,
            ),
            ...report.failed.map((row) => `${row.branch}: ${row.reason}`),
          ].join("\n"),
        )
        return report.failed.length === 0 && (report.kept.length === 0 || report.removed.length > 0) ? 0 : 1
      }
    }
  }
  if (request.command === "drop-local" && request.releaseCheckout && retainedComponentStoreHere(io.cwd) === undefined) {
    const authorRepo = repositoryHere(io.cwd)
    if (authorRepo !== undefined) {
      const authorGit = gitIn(authorRepo, undefined, selection, { env })
      const inTreeOwner =
        captured === undefined
          ? await authorGit(["rev-parse", "--show-superproject-working-tree"]).then(
              (out) => out.trim(),
              () => undefined,
            )
          : ""
      const componentParent =
        inTreeOwner === ""
          ? await componentRetirementOwner({
              repo: authorRepo,
              git: authorGit,
              selection,
              env,
              targetDeclared: captured !== undefined,
            })
          : undefined
      if (componentParent !== undefined) {
        const targetBranch = await remoteHead(authorGit, "origin")
        if (
          !request.issue?.trim() ||
          !request.reason?.trim() ||
          !request.by.trim() ||
          request.branch === targetBranch ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(request.tip)
        ) {
          throw new Error(
            "drop --release-checkout requires a non-target branch, exact full tip, actor, issue and reason",
          )
        }
        if (request.apply && request.dryRun) throw new Error("choose --dry-run or --apply")
        const ownerWorkdir =
          options.workdir ?? (await workdirOf(componentParent.ownerGit, { cwd: componentParent.owner, env }))
        const log = openLog(componentParent.logDirectory ?? join(ownerWorkdir, "logs"))
        log.write({
          kind: "run",
          command: "drop --local --release-checkout",
          target: `origin/${componentParent.queue}`,
          ...(componentParent.config === undefined ? {} : { config: componentParent.config.blob }),
        })
        log.write({ kind: "queue", queue: `origin/${componentParent.queue}` })
        try {
          const report = await releaseRetainedCheckouts({
            repo: authorRepo,
            git: authorGit,
            selection,
            env,
            io,
            log,
            queue: targetBranch,
            remote: "origin",
            sameIssue: issueComparer({
              projectRoot: authorRepo,
              cwd: authorRepo,
              ...(env === undefined ? {} : { env }),
              stderr: (text) => io.stderr(text),
            }),
            workdir: ownerWorkdir,
            componentStore: true,
            request: { ...request, issue: request.issue, reason: request.reason },
          })
          emit(
            io,
            options.json,
            report,
            `checkout release in ${authorRepo}: eligible ${report.eligible.length}, retired ${report.removed.length}, already retired ${report.alreadyRetired.length}, kept ${report.kept.length}, queued ${report.delegated.length}, failed ${report.failed.length}; ${report.apply ? "applied" : "preview; use --apply"}\n` +
              [...report.eligible, ...report.removed, ...report.kept, ...report.delegated, ...report.failed]
                .map(
                  (row) =>
                    `${row.repo} ${row.branch}: ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`,
                )
                .join("\n"),
          )
          if (report.failed.length > 0) return 1
          if (report.delegated.length > 0) return ENV_CLOSE_QUEUED_EXIT
          if (report.needsDelegation.length > 0) return 1
          return report.apply && report.kept.length > 0 ? 1 : 0
        } finally {
          log.finish()
        }
      }
    }
  }
  if (captured === undefined) {
    return await noQueueOnTarget(targetLabel)
  }
  // A queue-backed root branch has a route for explicit discard intent: the dropped event keeps the exact tip
  // before the name goes (33188), so --discard here is a withdrawal decision, never a loss of custody. Only the
  // origin retirement form stays refused; it writes no local custody at all.
  if (request.command === "drop" && request.retire?.discard) {
    throw new Error(
      "--discard does not apply to origin retirement in a queue-backed checkout: --retire keeps the exact tip as an " +
        "event parent and discards nothing local; to retire the local name after a withdrawal, run " +
        "drop <branch> --local --discard --tip <full-commit> --reason <why> --submitter <agent>",
    )
  }
  const config = captured.config
  const eventStore = createEventStore(repo, config.target.remote, selection, git.backend)
  // The fetched refs describe `remote`/`queue`; they stand in only for a declaration that targets that same queue.
  const fetchedQueue =
    captured.fetched !== undefined && config.target.remote === remote && config.target.branch === queue
      ? captured.fetched
      : undefined
  // A local status read (list, show, ls) checks the format on the mirror it reads, in its own command path; asking
  // the remote here too cost a network round trip against a mirror refreshed seconds earlier (28925).
  if (localStatus === undefined) {
    const advertisedFormat = await withRemoteSeam("queueFormat", () =>
      queueFormat(eventStore, config.target.branch, fetchedQueue === undefined ? {} : { fetched: fetchedQueue }),
    )
    switch (advertisedFormat) {
      case "legacy":
        throw new Error(
          `${config.target.remote}#${config.target.branch} uses a legacy Record ref; expected ${queueRef(config.target.branch)}`,
        )
      case "event":
      case "empty":
        break
      default: {
        const unreachable: never = advertisedFormat
        throw new Error(`${config.target.remote}#${config.target.branch} classified ${String(unreachable)}`)
      }
    }
  }
  const workdir = options.workdir ?? (await workdirOf(git, { env }))
  const cleanupEnvironments = createEnvironmentCleanup()
  mkdirSync(workdir, { recursive: true })
  // One generic temp root, resolved here and carried down (27721). The queue core never re-derives it: a
  // supplied TMPDIR is adopted verbatim, and an absent one keeps today's `<workdir>/tmp`.
  const tempRoot = queueTempRoot(workdir, env ?? process.env)
  const admissionFor = (declared: CapturedDeclaration) => {
    const admission = declared.config.admission
    if (admission === undefined) return undefined
    return (issue: string, branch: string, head: string, targetHead: string) =>
      runAdmission(
        git,
        repo,
        workdir,
        targetHead,
        admission,
        { issue, branch, head },
        env ?? process.env,
        options.populateReference,
        io.reportGitAuthCure,
      )
  }
  const admit = admissionFor(captured)
  const preSubmitFor = (declared: CapturedDeclaration) => {
    const names = declared.config.preSubmit
    if (names === undefined) return undefined
    return (branch: string, head: string) =>
      runPreSubmit(git, repo, declared.config.checks, names, { branch, head }, env ?? process.env)
  }
  const invalidateStatusSnapshot = async (): Promise<void> => {
    // The queue-owned clone is the list/show reader. A remote write can leave
    // its refs and 60-second stamp behind, so its next read must fetch once.
    await invalidateMirrorStamp(join(workdir, "repo"), await remoteUrl(git, config.target.remote))
  }
  // The queue-owned store is what every reader answers from (@cto b9269c70): the service's tick and `yrd merge`, which
  // already hold this queue's credential route, keep it true through the same refresh, lock and stamp a reader used to
  // take. A store inside the window costs no fetch; a refresh that cannot reach the remote is said out loud and never
  // stops the line or the merge.
  const refreshStatusStore = async (target: Readonly<{ remote: string; branch: string }>): Promise<void> => {
    const storePath = join(workdir, "repo")
    try {
      await refreshQueueStatusStore({
        storePath,
        url: await remoteUrl(git, target.remote),
        queue: target.branch,
        gitIn: (cwd) => gitIn(cwd, undefined, selection, { env, timeoutMs: 60_000 }),
        maxAgeMs: 60_000,
        onWait: ({ lock, holder }) => {
          io.stderr(`yrd: ${lock}: waiting for mirror refresh; recorded holder: ${holder}\n`)
        },
      })
    } catch (cause) {
      io.stderr(
        `yrd: queue status store ${storePath} not refreshed this round; readers answer from its last ` +
          `refresh: ${String(cause)}\n`,
      )
      log?.warn?.(`queue status store not refreshed: ${String(cause)}`)
    }
  }
  const directWriter =
    request.command === "pause" ||
    request.command === "resume" ||
    request.command === "withdraw" ||
    (request.command === "drop" && request.retire?.dryRun !== true) ||
    (request.command === "drop-issue" && request.dryRun !== true) ||
    (request.command === "drop-local" && (!request.releaseCheckout || request.apply)) ||
    request.command === "ignore" ||
    request.command === "unignore" ||
    (request.command === "submit" && request.dryRun !== true) ||
    (request.command === "archive" && !request.dryRun) ||
    (request.command === "override" && request.action !== "list")
  await using _invalidateAfterWriter = {
    async [Symbol.asyncDispose](): Promise<void> {
      if (directWriter) await invalidateStatusSnapshot()
    },
  }

  /** The one shape a command that could not judge answers with (plan § The queue run). */
  const stuck = (why: string): YrdCliExitCode => {
    emit(io, options.json, { exitCode: 2, failed: [], merged: [], stuck: [], why }, `stuck: ${why}`)
    return 2
  }
  /**
   * One queue run, emitted. Undefined is the one exit site from the caller's
   * side: a run that could not even judge — a bad invocation, a remote that
   * cannot be read — is stuck, has no change to stop the line on, and has
   * already said so.
   */
  type ReadFailedRound = Readonly<{
    kind: "read-failed"
    ref: string
    error: QueueAuthorityUnreadable | EventRefsAcquireExhausted
  }>
  type RetryExhaustedRound = Readonly<{ kind: "retry-exhausted"; error: QueueRunEventRetryExhausted }>
  type LegacyOverrideRound = Readonly<{ kind: "legacy-override-present"; error: LegacyOverridePresent }>
  type CleanupOutcome = Pick<QueueRunOutcome, "run" | "log" | "base" | "merged" | "target">
  /**
   * One housekeeping journal per service start, shared by the startup catch-up and every round's cleanup (30105).
   * Before this, each merged round opened its own logs/post-merge file — about 1,700 a day, none of them read.
   * The separation from the round journal stays: cleanup still cannot stale a completed round's projection.
   *
   * ONE header per journal, written as it opens: readers take the FIRST `run` row as the run (log.ts:228), so a
   * header per round would read as one run and silently ignore every later round's fields. Each round, and the
   * startup, adds an `observation` marker carrying its `command` and `queueRun` instead.
   *
   * Attribution is by POSITION, which rests on the post-merge worker running one cleanup at a time
   * (post-merge.ts:614-626). A coalesced nudge already files two rounds' branches under the later cleanup
   * (post-merge.ts:631-637); nothing finer than that is claimed here.
   */
  let housekeepingLog: ReturnType<typeof openLog> | undefined
  // Retention candidates with nothing more owed (34923): finished, kept plain, or named unproven. Held for this
  // service start, so a running queue never re-examines them; a restart examines them afresh.
  const retentionSettled = new Set<string>()
  // When the target declares a holds judge (34952), its last judged pass: at most one per spacing, this service start.
  const retentionPace: RetentionPace = {}
  const withNotifier = async <T>(notify: () => Promise<T>): Promise<T> => {
    // Recovery runs in after-round housekeeping, outside the scope that held
    // this lock for the round's verdict. A later round can hold it independently.
    const hold = await holdQueueNotifyTree(workdir)
    try {
      return await notify()
    } finally {
      hold.release()
    }
  }
  const housekeepingFor = (): ReturnType<typeof openLog> => {
    if (housekeepingLog !== undefined) return housekeepingLog
    const opened = openLog(join(workdir, "logs", "post-merge"))
    opened.write({ kind: "run", command: "post-merge housekeeping" })
    housekeepingLog = opened
    return opened
  }
  const recoverExpiredStages = async (
    holds: readonly string[],
    now: Date,
    authorRepo: string,
    signal?: AbortSignal,
  ) => {
    const recover = io.recoverStagedWorktrees
    if (recover === undefined || signal?.aborted) return
    const worktrees = join(workdir, "worktrees")
    try {
      if (!existsSync(worktrees)) return
      const cutoff = now.getTime() - ROUND_OUTPUT_WINDOW_MS
      const owners = new Map<string, number>()
      for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
        const started = runStartedAt(entry.name)
        if (!entry.isDirectory() || started === undefined || started.getTime() > cutoff) continue
        const run = join(worktrees, entry.name)
        const marker = join(run, ".pid")
        try {
          const claimed = existsSync(marker) ? Number(readFileSync(marker, "utf8").trim()) : undefined
          if (claimed !== undefined && (!Number.isSafeInteger(claimed) || claimed <= 0)) {
            throw new Error(`invalid run owner in '${marker}'`)
          }
          const journal = [join(workdir, "logs"), join(workdir, "logs", "check")]
            .map((directory) => join(directory, `${entry.name}.jsonl`))
            .find((path) => existsSync(path) || existsSync(`${path}.gz`))
          const recorded = journal === undefined ? undefined : readRunHeader(journal).pid
          if (claimed !== undefined && recorded !== undefined && claimed !== recorded) {
            throw new Error(`run owner disagrees between '${marker}' and '${journal}'`)
          }
          const pid = recorded ?? claimed
          if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pidPresence(pid) === "absent") {
            owners.set(run, pid)
          }
        } catch (cause) {
          io.stderr(`yrd: staged worktree recovery kept '${run}': ${String(cause)}\n`)
        }
      }
      if (owners.size === 0) return
      const judge = holdsJudgeCommand({ argv: holds, cwd: repo, env, roots: [worktrees] })
      await recover({
        runs: [...owners.keys()].sort(),
        repositories: [
          ...new Set([repo, authorRepo, ...(options.projectRoot === undefined ? [] : [options.projectRoot])]),
        ],
        nowMs: now.getTime(),
        quiescenceMs: ROUND_OUTPUT_WINDOW_MS,
        async permit(staged, original) {
          const candidates = [staged, original].map((path) => ({ path, kind: "removal" as const }))
          const verdicts = await judge(candidates)
          const problem = verdictProblem(candidates, verdicts)
          if (problem !== undefined) throw new Error(problem)
          for (const verdict of verdicts) {
            if (verdict.held) {
              io.stderr(`yrd: staged worktree '${staged}' held by '${verdict.path}': ${verdict.proof}\n`)
            }
          }
          const [name = ""] = relative(worktrees, staged).split(sep, 1)
          const run = join(worktrees, name)
          const pid = owners.get(run)
          return pid !== undefined && pidPresence(pid) === "absent" && verdicts.every((verdict) => !verdict.held)
        },
        report: (line) => io.stderr(`yrd: ${line}\n`),
        withNotifier,
        ...(signal === undefined ? {} : { signal: signal }),
      })
    } catch (cause) {
      io.stderr(`yrd: staged worktree recovery failed in '${worktrees}': ${String(cause)}\n`)
    }
  }
  const cleanupAfterRound = async (
    outcome: CleanupOutcome,
    declared: CapturedDeclaration,
    render: (record: LogRecord) => void,
    // #42288: set only for the startup catch-up; it aborts when a round's cleanup is queued. Only the close-request pass
    // honours it, between closes, and its standing requests stay filed: that pass is the one that runs to a ten-minute
    // budget. The bounded branch loops, cursor batch and stage recovery finish as they always did. `onYielded` hears
    // whether that pass actually stopped on it, so a catch-up that ran to its end is never queued again.
    yieldTo?: AbortSignal,
    onYielded?: () => void,
  ): Promise<void> => {
    const config = declared.config
    const authorRepo = repositoryHere(io.cwd) ?? repo
    // A merged bay must close before its branch is judged for retirement.
    // The round is already durable and its flock released.
    const retirementLog: Parameters<typeof retireLocalBranch>[0]["log"] = {
      write(record) {
        const row = { ...record, run: outcome.run, at: new Date().toISOString() }
        appendFileSync(outcome.log, `${JSON.stringify(row)}\n`)
        render(row)
        return row
      },
    }
    const authorGit = gitIn(authorRepo, undefined, selection, { env })
    const componentAuthors: Awaited<ReturnType<typeof captureMergedComponentAuthors>>[number][] = []
    /**
     * hh 41966: the queue is fixed once the round is durable, so every status read in this pass shares one
     * projection. `readStatus` otherwise re-read the whole queue chain per merged branch — 197 branches cost
     * 11 minutes before the pass reached its first environment close. Unreadable here, each read falls back to
     * its own read and fails as loudly as before.
     */
    let queueSnapshot: EventQueue | undefined
    try {
      queueSnapshot = await readEventQueue(eventStore, config.target.branch)
    } catch (error) {
      retirementLog.write({
        kind: "warning",
        scope: "local-branch-retirement",
        reason: `queue snapshot kept: ${String(error)}`,
      })
    }
    const knownQueue = queueSnapshot === undefined ? {} : { knownQueue: queueSnapshot }
    if (outcome.merged.length > 0) {
      try {
        // Capture native identities before cleanup can destroy their checkout metadata.
        await authorGit(["fetch", "--no-tags", await remoteUrl(git, config.target.remote), outcome.target])
        // #42288: one registry read for the whole pass, taken on first need, never one per merged branch.
        let registry: ReturnType<typeof registeredWorktrees> | undefined
        const readRegistry = (): ReturnType<typeof registeredWorktrees> => (registry ??= registeredWorktrees(authorGit))
        for (const branch of outcome.merged) {
          if (postMergeSignal?.aborted) break
          const change = await readStatus(eventStore, config.target.branch, branch, knownQueue)
          let base = outcome.base
          if (change.componentAuthors?.length) {
            if (change.merge === undefined) throw new Error(`${branch}: merged history has no component landing commit`)
            const parent = await refAt(authorGit, `${change.merge}^1`)
            if (parent === undefined) throw new Error(`${branch}: landing ${change.merge} has no readable parent`)
            base = parent
          }
          componentAuthors.push(
            ...(await captureMergedComponentAuthors({
              repo: authorRepo,
              git: authorGit,
              selection,
              env,
              branch,
              change,
              base,
              target: outcome.target,
              log: retirementLog,
              readRegistry,
            })),
          )
        }
      } catch (error) {
        retirementLog.write({
          kind: "warning",
          scope: "local-branch-retirement",
          reason: `component capture kept: ${String(error)}`,
        })
      }
    }
    // Environment cleanup runs to a between-environment stop boundary and retires
    // component authors from the proofs it obtained. A handoff before or during
    // cleanup leaves unvisited rows, pending close requests and open consumer work
    // for the next round via the persisted cursor and startup catch-up.
    if (!postMergeSignal?.aborted) {
      // The teller only collects while cleanup closes; the flush after it
      // returns sends every collected tell in one dispatch — still inside
      // cleanupAfterRound (round durable, flock released), outside the
      // close budget. The finally keeps the tells for closes that already
      // happened even when cleanup itself fails partway.
      const teller = envRetiredTeller({
        notify: config.notify,
        where: `${config.target.remote}#${config.target.branch}`,
        readChange: (branch) => readClosedChange(eventStore, config.target.branch, branch),
        tell: (retired) =>
          tellEnvRetired(
            { config, git, repo, targetSha: outcome.target, workdir, tempRoot, env },
            retired,
            outcome.run,
            io,
          ),
        io,
      })
      let proofs: Awaited<ReturnType<typeof cleanupEnvironments>>
      try {
        proofs = await cleanupEnvironments({
          repo,
          git,
          config,
          workdir,
          outcome,
          io,
          env,
          selection,
          ...(postMergeSignal === undefined ? {} : { stop: postMergeSignal }),
          ...(yieldTo === undefined ? {} : { yieldTo }),
          ...(onYielded === undefined ? {} : { onYielded }),
          onEnvironmentClosed: teller,
          // 29772: the round reruns a delegated release itself, --apply, under the same admission.
          releaseCheckout: async (filed) => {
            const filedGit = gitIn(filed.path, undefined, selection, { env })
            const componentParent = await componentRetirementOwner({
              repo: filed.path,
              git: filedGit,
              selection,
              env,
              targetDeclared: true,
            })
            return releaseRetainedCheckouts({
              repo: filed.path,
              git: filedGit,
              selection,
              env,
              io,
              log: retirementLog,
              queue: componentParent !== undefined ? await remoteHead(filedGit, "origin") : config.target.branch,
              remote: componentParent !== undefined ? "origin" : config.target.remote,
              sameIssue: issueComparer({
                projectRoot: filed.path,
                cwd: filed.path,
                ...(env === undefined ? {} : { env }),
                stderr: (text) => io.stderr(text),
              }),
              componentStore: componentParent !== undefined,
              request: { ...filed.release, apply: true },
            })
          },
        })
      } finally {
        await teller.flush()
      }
      await retireMergedComponentAuthors({
        authors: componentAuthors,
        proofs,
        selection,
        env,
        actor: env?.YRD_DEFAULT_SUBMITTER?.trim() || "yrd",
        io,
        log: retirementLog,
        store: eventStore,
        queue: config.target.branch,
      })
    }
    if (outcome.merged.length > 0) {
      // Environment cleanup has returned (possibly stopped early at a between-environment boundary). Native
      // registration alone already requires KEEP; rediscover it once per cleanup, before repeating each
      // branch's terminal history and host protection reads (#29662).
      // This snapshot can only keep a ref. Every other root still takes the full fresh retirement path below.
      let rowHoldingBranches: Map<string, { path: string; head: string }> | undefined
      try {
        const inventory = await environmentInventory(authorRepo, authorGit, workdir)
        const held = new Map<string, { path: string; head: string }>()
        for (const row of inventory.rows) {
          if (row.head === undefined || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(row.head)) {
            throw new Error(`native inventory has no exact HEAD for ${row.path}`)
          }
          if (row.branch !== undefined) held.set(row.branch, { path: row.path, head: row.head })
        }
        rowHoldingBranches = held
      } catch (error) {
        const reason = `root retirement native inventory unavailable in ${authorRepo} (workdir ${workdir}): ${String(error)}; running full root retirement checks`
        retirementLog.write({ kind: "warning", scope: "local-branch-retirement", reason })
        io.stderr(`yrd: ${reason}\n`)
      }
      const skippedRoots: string[] = []
      try {
        for (const branch of outcome.merged) {
          try {
            const held = rowHoldingBranches?.get(branch)
            if (held !== undefined) {
              if (postMergeSignal?.aborted) {
                skippedRoots.push(branch)
                retirementLog.write({
                  kind: "warning",
                  branch,
                  scope: "local-branch-retirement",
                  reason: "root retirement skipped during shutdown; left to startup catch-up",
                })
              } else {
                const detail = `branch is checked out at ${held.path}; branch kept`
                retirementLog.write({
                  kind: "local-branch-retirement",
                  repo: authorRepo,
                  branch,
                  head: held.head,
                  actor: env?.YRD_DEFAULT_SUBMITTER?.trim() || "yrd",
                  outcome: "kept",
                  reason: detail,
                  detail,
                })
                io.stderr(`yrd: ${branch}@${held.head} kept: ${detail}\n`)
              }
              continue
            }
            const change = await readStatus(eventStore, config.target.branch, branch, knownQueue)
            await retireMergedRootAuthor({
              repo: authorRepo,
              git: authorGit,
              actor: env?.YRD_DEFAULT_SUBMITTER?.trim() || "yrd",
              branch,
              change,
              base: outcome.base,
              target: outcome.target,
              io,
              log: retirementLog,
              store: eventStore,
              queue: config.target.branch,
            })
          } catch (error) {
            retirementLog.write({
              kind: "warning",
              branch,
              scope: "local-branch-retirement",
              reason: String(error),
            })
          }
        }
      } catch (error) {
        // The merge is durable; a housekeeping failure cannot undo its result.
        retirementLog.write({ kind: "warning", scope: "local-branch-retirement", reason: String(error) })
      }
      if (skippedRoots.length > 0) {
        io.stderr(
          `yrd: ${skippedRoots.length} root retirements left to startup catch-up: ${JSON.stringify(skippedRoots.slice(0, 3))}\n`,
        )
      }
    }
    // The round ALSO drains its own raw output, one ROUND_REMOVAL_BATCH per
    // round (28499, @cto 2026-10-10T22:53Z), beside cleanupEnvironments: both
    // are post-judgment disposal. A disposal step must never stop the merge
    // line (@cto 2026-10-10T23:16Z): the sweep reports every failure on stderr
    // and in its row and RETURNS, so the round's outcome stands and the service
    // keeps running instead of exiting into Hab's restart budget.
    // The same sweep gzip-compresses what it keeps, bounded per round (34923).
    // A target that declares `retention.holds` (34952, @cto 72645433) has every destructive unit of the pass judged
    // first, by its argv run in the queue repo, under the queue's env.
    const holds = config.retention?.holds
    const now = new Date()
    const retention = await sweepRoundOutputInRound({
      workdir,
      now,
      settled: retentionSettled,
      ...(holds === undefined
        ? {}
        : {
            holds: holdsJudgeCommand({
              argv: holds,
              cwd: repo,
              env,
              roots: [join(workdir, "logs"), join(workdir, "checks")],
            }),
            pace: retentionPace,
          }),
    })
    if (retention !== undefined && retention.holdsFailure === undefined && holds !== undefined) {
      await recoverExpiredStages(holds, now, authorRepo, postMergeSignal)
    }
  }

  let roundCleanup: ((merged: readonly string[]) => Promise<void>) | undefined
  let startupCatchup = request.command === "up"
  const codeIdentity = "error" in sourceAtLoad ? `unavailable: ${sourceAtLoad.error}` : sourceAtLoad.sha
  const postMergeStop = new AbortController()
  const postMergeSignal =
    request.command === "up"
      ? request.stop === undefined
        ? postMergeStop.signal
        : AbortSignal.any([request.stop, postMergeStop.signal])
      : undefined
  // Declared BEFORE postMerge so it disposes AFTER it: the post-merge worker drains first and the housekeeping
  // journal is finished only then, never while a cleanup can still append (post-merge.ts:642-651, log.ts:283).
  using housekeepingJournal = {
    [Symbol.dispose]: (): void => {
      housekeepingLog?.finish()
      housekeepingLog = undefined
    },
  }
  // The binding IS the disposal slot; the object holds no state of its own.
  void housekeepingJournal
  /**
   * What this process's startup recovery holds; every line health document it writes states it (hh 41164): pending
   * from this start until recovery reports, then its count, 0 included, never left out (hh 42551).
   */
  let heldIssueEvents: HeldIssueEventsFact = { state: "pending", since: new Date().toISOString() }
  /** Verbs the start-time declaration read found missing; every line health document it writes states them (hh 41193). */
  let missingIssueVerbs: MissingIssueVerbs | undefined
  /** Closes the post-merge runner still carries after a failure; every line document states them (hh 41733). */
  let openCloses: OpenCloses | undefined
  /**
   * Startup recovery runs beside the first round and can report after that round wrote its document; the `up`
   * loop sets this so the fact is stated then, not only at the next round's end (hh 41164).
   */
  let restateLineHealth: (() => void) | undefined
  await using postMerge =
    request.command === "up" || request.command === "run" || request.command === "merge"
      ? createPostMerge({
          held: (held) => {
            heldIssueEvents = held
            restateLineHealth?.()
          },
          missing: (missing) => {
            missingIssueVerbs = missing
            restateLineHealth?.()
          },
          open: (open) => {
            openCloses = open
            restateLineHealth?.()
          },
          workdir,
          cwd: repo,
          env,
          ...(config.eventActor === undefined ? {} : { eventActor: config.eventActor }),
          stop: postMergeSignal,
          git,
          store: eventStore,
          // hh #38766: production launches the detached child; a caller may name its own launcher, as the fixtures do.
          ...(options.launchEvent === undefined ? {} : { launchEvent: options.launchEvent }),
          ...(options.issueEventClock === undefined ? {} : { issueEventClock: options.issueEventClock }),
          report: (message) => io.stderr("yrd: " + message + "\n"),
          // A branch whose issue update failed every carried attempt reaches a reader over the notify rail
          // (37513, @cto 68bee3e1): the declaration's post-merge-abandoned entry decides who.
          abandoned: (context, given) =>
            tellPostMergeAbandoned(
              { config, git, repo, targetSha: context.target, workdir, tempRoot, env },
              given,
              (branch) => readClosedChange(eventStore, config.target.branch, branch),
              io,
              // hh 44543: the give-up asks the provider first, so an issue closed by hand meanwhile pages nobody.
              (issue) =>
                readEnvIssueState({
                  issue,
                  projectRoot: context.projectRoot ?? repo,
                  cwd: repo,
                  ...(env === undefined ? {} : { env }),
                  timeoutMs: ABANDONED_ISSUE_READ_TIMEOUT_MS,
                }),
            ),
          cleanup: async (
            context: {
              code: string
              config: string
              repo: string
              queue: string
              target: string
              base: string
              merged: readonly string[]
              mergedEvents?: readonly string[]
              startupEvents?: Readonly<{ target: string; observedAt: number }>
              catchup?: boolean
              staleCloses?: ReturnType<ReturnType<typeof createPostMerge>["recover"]>
              projectRoot?: string
              queueBranch: string
              remote: string
              /** hh #39534: the round's declaration value, `null` when it names none; absent when none was read. */
              eventActor?: string | null
              cleanup: (merged: readonly string[], yieldTo?: AbortSignal) => Promise<PostMergeCleanupEnd | void>
            },
            yieldTo?: AbortSignal,
          ) => context.cleanup(context.merged, yieldTo),
        })
      : undefined
  /**
   * hh #42032 (@cto 76b51267, 7e1b8acc): `workflows:` runs are the long-lived service's own children, never a one-shot
   * command's. A round that merged hands its merge to the runner (`up`) or only queues it (`run`, `merge`), and the
   * service's next pass starts it. The declaration a round read is the one each later run uses.
   */
  let workflowConfig: QueueConfig = config
  let workflowRepo: string | undefined
  const workflowRepoOf = async (): Promise<string> =>
    (workflowRepo ??= normalizedRemote(await remoteUrl(git, config.target.remote)))
  let workflowLog: ReturnType<typeof openLog> | undefined
  const workflowJournal = (row: WorkflowJournalRow): void => {
    workflowLog ??= openLog(join(workdir, "logs", "workflows"))
    workflowLog.write(row)
  }
  /**
   * hh #43303 (@cto 61e5ad8d): the merge's `yrd.queue.merged` event, appended to the habitat's inbox. Its id is the
   * merge sha — the 40-hex the inbox accepts — so a repeat hands over a duplicate, never a second fire.
   *
   * @cto verdict on a4f71eb5: a refused append returns `ok: false` with a normalized cause, so the runner journals
   * it and wakes the supervisor rather than only printing stderr. The cause names why, never prose a page would have
   * to parse.
   */
  const emitWorkflowMerge = (merge: WorkflowMerge, eventId?: string): EmitOutcome => {
    const root = (env ?? process.env)["HAB_SESSION_HABITAT_ROOT"]
    if (root === undefined || root === "") {
      return {
        ok: false,
        cause: "habitat-root-unset",
        reason: "HAB_SESSION_HABITAT_ROOT is unset, so the event has nowhere to go",
      }
    }
    const event = {
      specversion: "1.0",
      // #43303 (@cto 740d14ea): a resume after a cleared hold carries that clear's id, so a second
      // hold-and-clear of the same merge is a new event; a merge's own emit keeps the merge sha.
      id: eventId ?? merge.mergeSha,
      source: "yrd",
      type: "yrd.queue.merged",
      subject: merge.repo,
      time: merge.mergedAt,
      data: merge,
    }
    const appended = Bun.spawnSync(["hab", "--hab-dir", root, "inbox", "append", "--source", "yrd"], {
      stdin: new TextEncoder().encode(JSON.stringify(event)),
      stdout: "pipe",
      stderr: "pipe",
    })
    if (appended.exitCode !== 0) {
      const said = appended.stderr.toString().trim()
      return {
        ok: false,
        cause: `hab-inbox-append:${String(appended.exitCode)}`,
        reason: said === "" ? `hab inbox append exited ${String(appended.exitCode)}` : said,
      }
    }
    return { ok: true }
  }
  /**
   * @cto verdict on a4f71eb5 (the receipt-refused shape from #43304): one refused emit pages the queue's supervisor
   * once per cause, naming the workflows and merge sha. It rides the `receipt-refused` ending, which #43304's
   * supervisor entry names, so no new .yrd.yml ending is needed here. True when an entry took the page.
   */
  const wakeWorkflowEmitRefused = async (refusal: WorkflowEmitRefusal): Promise<boolean> => {
    const handed = await dispatchNotifications(
      outsideRoundOf({ config: workflowConfig, git, repo, targetSha: refusal.mergeSha, workdir, tempRoot, env }),
      "receipt-refused",
      [
        {
          record: "receipt-refused",
          cause: refusal.cause,
          reason: `workflow ${refusal.workflows.join(", ")} on merge ${refusal.mergeSha}: ${refusal.reason}`,
          log: join(workdir, "logs", "workflows"),
          rows: 1,
          endingId: `receipt-refused:${refusal.cause}:${refusal.mergeSha}`,
          endedAt: new Date().toISOString(),
        },
      ],
    )
    return handed.some((each) => each.delivery === "sent")
  }
  await using workflows =
    request.command === "up"
      ? createWorkflows({
          workdir,
          cwd: repo,
          workflows: () => workflowConfig.workflows ?? [],
          ...(env === undefined ? {} : { env }),
          emit: emitWorkflowMerge,
          wake: wakeWorkflowEmitRefused,
          stop: postMergeSignal,
          journal: workflowJournal,
          page: (page) =>
            tellWorkflowPage(
              { config: workflowConfig, git, repo, targetSha: page.mergeSha, workdir, tempRoot, env },
              page,
              io,
            ),
          report: (message) => io.stderr("yrd: " + message + "\n"),
        })
      : undefined
  const handMergeToWorkflows = async (declared: QueueConfig, mergeSha: string): Promise<void> => {
    workflowConfig = declared
    const declaredWorkflows = declared.workflows ?? []
    if (declaredWorkflows.length === 0) return
    const merge = { repo: await workflowRepoOf(), mergeSha, mergedAt: new Date().toISOString() }
    if (workflows !== undefined) await workflows.nudge(merge)
    else queueWorkflowMerge(workdir, declaredWorkflows, merge, workflowJournal)
  }
  /**
   * hh #41283 queue-30s phase 0(k) (@cto f790215b, b0d50293): the conflict checks a round that moved main started
   * after it released the round lock, one at a time (@dev/5 9efad136). The next round never waits for one; the command
   * waits for them only as it ends.
   */
  const conflictPasses = conflictPassLine()
  await using conflictNoticesDrained = {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      await conflictPasses.drained()
    },
  }
  // The binding IS the disposal slot; the object holds no state of its own.
  void conflictNoticesDrained
  // #41727 (@cto 29227969): the last automatic round's empty reading, in memory only; a restart reads in full.
  let idleRound: IdleRound | undefined
  /** hh #43233: while a runtime pin move defers its relaunch, the paths a round must not judge a change touching. */
  let relaunchHold: Readonly<{ paths: readonly string[]; reason: string }> | undefined
  const oneRound = async (
    declared: CapturedDeclaration,
    only?: Change,
    tier?: "normal" | "long",
    noCheck?: boolean,
    onRecord?: (record: LogRecord) => void,
    onTerminalExit?: (kind: ServiceExitFact["kind"], detail: string) => void,
    onLineStop?: (stop: PauseRecord | undefined) => void | Promise<void>,
  ): Promise<QueueRunOutcome | ReadFailedRound | RetryExhaustedRound | LegacyOverrideRound | undefined> => {
    let outcome: QueueRunOutcome
    try {
      assertPlainEventQueueConfig(config, "run")
      const baseOptions = runOptions(
        repo,
        declared,
        workdir,
        tempRoot,
        selection,
        options.env,
        options.log,
        options.populateReference,
      )
      // A round that throws hands nothing on: the next one reads in full.
      const handed = idleRound
      if (only === undefined) idleRound = undefined
      outcome = await queueRun({
        ...baseOptions,
        reportGitAuthCure: io.reportGitAuthCure,
        ...(io.readPublicationVerdict === undefined ? {} : { readPublicationVerdict: io.readPublicationVerdict }),
        ...(io.readLatestVerdict === undefined ? {} : { readLatestVerdict: io.readLatestVerdict }),
        ...(onRecord === undefined
          ? {}
          : {
              render: (record: LogRecord) => {
                baseOptions.render(record)
                onRecord(record)
              },
            }),
        branchDeletionGraceMs:
          Math.max(1, request.command === "up" ? (request.intervalSeconds ?? 15) : 15) * 1000 + 60_000,
        foreground: request.command === "run" || request.command === "merge",
        ...(only === undefined ? {} : { only }),
        ...(tier === undefined ? {} : { tier }),
        ...(noCheck === undefined ? {} : { noCheck }),
        ...(onLineStop === undefined ? {} : { onLineStop }),
        ...(only === undefined && handed !== undefined ? { idle: handed } : {}),
        ...(only === undefined && relaunchHold !== undefined ? { hold: relaunchHold } : {}),
      })
      if (only === undefined) idleRound = outcome.idle
      roundCleanup = async (merged) => {
        // The queue journal is complete. Housekeeping owns one shared log per
        // service start, so later cleanup cannot stale its projection and
        // several rounds do not mint a file each (30105). This marker is the
        // round's position in that journal; it is never a header.
        const cleanupLog = housekeepingFor()
        cleanupLog.write({
          kind: "observation",
          scope: "housekeeping",
          command: "post-merge cleanup",
          config: declared.config.blob,
          target: targetLabel,
          queueRun: outcome.run,
        })
        // Every row in this journal carries the journal's own id; a round is
        // found by its marker's position, never by a foreign run id. The
        // journal is finished by the disposable registered above, after the
        // post-merge worker drains, whatever the command is.
        await cleanupAfterRound(
          { ...outcome, run: cleanupLog.id, log: cleanupLog.path, merged },
          declared,
          baseOptions.render,
        )
      }
    } catch (error) {
      // Cleanup used to run outside this catch. Keep its original process
      // failure path: the round judged, so reporting stuck() would be false.
      if (error instanceof QueueRunAfterRunFailed) throw error.cause
      if (isQueueEventShapeUnreadable(error)) throw error
      if (error instanceof LegacyOverridePresent && request.command === "up") {
        return { kind: "legacy-override-present", error }
      }
      if (error instanceof QueueRunEventRetryExhausted && request.command === "up") {
        io.stderr(
          `yrd: ${error.message}; the service retries within ${String(RACE_RETRY_MS / 1000)} s, a race and not an idle line (hh #42951)\n`,
        )
        return { kind: "retry-exhausted", error }
      }
      // A refused inventory has blamed no change (29381, ADR-0015). Reuse
      // the service's read-failure lifecycle; a stable queue key counts races
      // even when a different subset of change refs moves on the next attempt.
      if (error instanceof EventRefsAcquireExhausted && request.command === "up") {
        io.stderr(
          `yrd: ${error.message}; the service retries within ${String(RACE_RETRY_MS / 1000)} s, a race and not an idle line (hh #42951)\n`,
        )
        return { kind: "read-failed", ref: queueRef(config.target.branch), error }
      }
      if (error instanceof QueueAuthorityUnreadable && error.publicationError !== undefined) {
        io.stderr(
          `yrd: round failed reading ${error.authority}: ${error.readError instanceof Error ? error.readError.message : String(error.readError)}; publication failed: ${error.publicationError instanceof Error ? error.publicationError.message : String(error.publicationError)}; the service retries at its next interval\n`,
        )
        return { kind: "read-failed", ref: error.authority, error }
      }
      const detail = `the queue run could not judge: ${error instanceof Error ? error.message : String(error)}`
      onTerminalExit?.("round-failed", detail)
      stuck(detail)
      // silent-fallback-allow: stuck() emitted the full run failure; undefined only makes the command exit 2.
      return undefined
    }
    emit(io, options.json, outcome, describeRun(outcome))
    // Naming the branch is `describeRun`'s; naming what fixes it is this
    // round's own log, which the ending that stuck it already wrote in full
    // (run.ts `end()`). `queue list` and `queue show` render the same stored
    // incident with `incidentLine`; a stuck round names it the same way on
    // stderr, so "stuck task/one" is never the whole story a person gets
    // (@i/10-yrd/24141 AC2).
    if (outcome.stuck.length > 0) {
      const queue = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
      const command = (argv: readonly string[]): string => formatQueueCommand(io, queue, argv)
      for (const line of stuckCureLines(outcome, command)) io.stderr(`yrd: ${line}\n`)
    }
    // A round that HOLDS a stuck stop judged nothing, so it has no stuck line
    // of its own; it names the stop it held and the cures, so a service log
    // read at any round says what the line waits on and what lifts it.
    const held = outcome.stopped?.ring === "pause" ? (outcome.stopped.what as PauseRecord) : undefined
    if (outcome.stuck.length === 0 && held?.change !== undefined) {
      io.stderr(`yrd: ${await stopGuidance(held)}\n`)
    }
    return outcome
  }

  /** The stop a submit is accepted under, said where the submitter reads it: who, why, and what lifts it. */
  const stopGuidance = async (stop: PauseRecord): Promise<string> => {
    const queue = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
    const command = (argv: readonly string[]): string => formatQueueCommand(io, queue, argv)
    return `${liftLine(stop, config.target.remote, config.target.branch)}; ${stopActions(stop, false, command)}`
  }
  /**
   * #43240 (@cto 9043a868, f00a7624): a bare `queue run` a line stop held picked nothing. Say the round's hold (who
   * stopped the line, when, why, and that `yrd merge <branch>` lands one change), then the commands as run here.
   */
  const sayHeldRun = async (outcome: QueueRunOutcome): Promise<void> => {
    if (outcome.stopped?.ring !== "pause") return
    const stop = outcome.stopped.what as PauseRecord
    const queue = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
    const command = (argv: readonly string[]): string => formatQueueCommand(io, queue, argv)
    io.stderr(
      `yrd: ${outcome.stopped.says}; queue run picks nothing while the line is stopped; ` +
        `merge: ${command(["merge", "<branch>"])}; ${stopActions(stop, false, command)}\n`,
    )
  }
  const echoStop = async (stop: PauseRecord | undefined): Promise<void> => {
    if (stop === undefined) return
    io.stderr(
      `yrd: accepted while the line is stopped — ${pauseLine(stop)}; ` +
        `the change waits in line and is judged once the stop lifts; ${await stopGuidance(stop)}\n`,
    )
  }
  const submitWithInspection = async (
    author: Parameters<typeof submit>[0],
    remote: string,
    submission: Parameters<typeof submit>[2],
    imported?: Parameters<typeof submit>[3],
  ): Promise<Submitted> => {
    try {
      return await submit(author, remote, submission, imported)
    } catch (error) {
      if (transientPush5xxOf(error) !== undefined) {
        const queue = formatStoredQueueAddress(queueName(submission.target, await remoteUrl(author, remote)))
        io.stderr(
          `Inspect the submission before retrying: ${formatQueueCommand(io, queue, ["queue", "show", submission.branch, "--json"])}\n`,
        )
      }
      throw error
    }
  }
  const echoAdmission = (outcome: AdmissionOutcome, dryRun = false): void => {
    if (outcome.kind === "warn") {
      io.stderr(
        `yrd: TARGET POLICY WARNING (recorded guidance): ${outcome.reason}; ${dryRun ? "dry run would proceed without publishing" : "submit proceeds with a recorded change warning"}\n`,
      )
    }
    if (outcome.kind === "cannot-judge") {
      io.stderr(
        `yrd: TARGET POLICY CANNOT JUDGE (recorded guidance): ${outcome.reason}; ${dryRun ? "dry run would proceed without publishing" : "submit proceeds with a recorded change warning"}\n`,
      )
    }
  }
  const echoRevertWarning = (submitted: Submitted): void => {
    const revert = submitted.revertWarning
    if (revert === undefined) return
    io.stderr(
      `yrd: REVERTED PATHS: ${revert.reason}; the compose put a target advance back (coverage ${revert.coverage}, ` +
        `${String(revert.count)} path(s)); recorded as admission-warning ${revert.event}\n`,
    )
  }
  const echoComponentAuthors = (published: Awaited<ReturnType<typeof prepareSubmit>>["published"]): void => {
    for (const row of published) {
      if (row.authorUnavailable !== undefined) io.stderr(`yrd: ${row.authorUnavailable}\n`)
    }
  }
  const notifyAdmissionWarning = async (submitted: Submitted, submitter: string): Promise<void> => {
    const warning = submitted.admissionWarning
    if (warning === undefined) return
    try {
      const deliveries = await dispatchNotifications(
        {
          git,
          repo,
          targetSha: captured.oid,
          workdir,
          tempRoot,
          notify: config.notify,
          setup: config.setup,
          env: env ?? process.env,
          populateReference: options.populateReference,
          reportGitAuthCure: io.reportGitAuthCure,
        },
        "admission-warning",
        [
          {
            record: "admission-warning",
            change: `${submitted.branch}@${submitted.head}`,
            endingId: warning.event,
            endedAt: warning.at,
            submitter,
            ...(submitted.issue === undefined ? {} : { issue: submitted.issue.issue }),
            reason: warning.reason,
          },
        ],
      )
      for (const delivery of deliveries) {
        if (delivery.delivery !== "sent") {
          io.stderr(
            `yrd: admission-warning ${warning.event} notification ${delivery.name} ${delivery.delivery}: ${delivery.failure ?? "no target notify entry declared"}\n`,
          )
        }
      }
    } catch (cause) {
      io.stderr(`yrd: admission-warning ${warning.event} notification could not run: ${String(cause)}\n`)
    }
  }

  /**
   * #43911 follow-up (@cto post-merge review 2026-12-11, c349dd247b41): a yrd older than the queue-controls drop
   * files `{intent: "withdraw"}` into this same intake. The kind is gone, so without this the file is set aside as a
   * dropped SUBMIT and the change it meant to stop still merges. A readable withdraw request runs here, once, through
   * the one `withdraw()` path with the requester as By: and today's protections; the file settles with its outcome,
   * so a refusal is kept and said, never dropped.
   */
  const consumeWithdrawIntents = async (declared: CapturedDeclaration): Promise<void> => {
    const queue = declared.config.target.branch
    for (const { file, intent } of listLegacyWithdrawIntents(workdir)) {
      if (intent.queue !== queue) continue
      const staged = basename(dirname(file)) === ".processing" ? file : stageQueueIntent(file)
      const at = (): string => new Date().toISOString()
      try {
        const taken = await withdraw(git, declared.config.target.remote, {
          branch: intent.branch,
          by: intent.requester,
          target: declared.config.target,
          ...(intent.head === undefined ? {} : { expectedHead: intent.head }),
          protections: async (tip, issue) =>
            (await readBranchProtections(io, { repo, branch: intent.branch, tip, issue })).protections,
          ...(intent.reason === undefined ? {} : { reason: intent.reason }),
        })
        const one = taken.withdrawn[0]
        if (one === undefined) throw new Error(`withdrawal of ${intent.branch} answered no changed branch`)
        settleLegacyWithdrawIntent(staged, {
          kind: "withdrawn",
          head: one.head,
          requester: intent.requester,
          at: at(),
        })
        io.stderr(
          `yrd: withdrew ${intent.branch} at ${one.head} for ${intent.requester} from local request ${file}` +
            ` (a withdraw request filed by an older yrd)\n`,
        )
        if (one.retirementError !== undefined) io.stderr(`yrd: ${one.retirementError}\n`)
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause)
        if (readLegacyWithdrawIntent(staged) === undefined) throw cause
        if (cause instanceof NothingToWithdraw) {
          settleLegacyWithdrawIntent(staged, { kind: "absent", requester: intent.requester, at: at() })
          io.stderr(`yrd: withdraw request ${file} for ${intent.branch}: ${reason}\n`)
          continue
        }
        // #44393 (@cto post-merge review of 8e3b8aa): a temporary refusal stays standing for the next round; the
        // request must not be dropped for good because a landing or a remote read was in flight. Bounded, so a
        // persistent condition still settles as a final refusal that names its attempts.
        if (cause instanceof WithdrawDeferred) {
          const attempts = (intent.attempts ?? 0) + 1
          if (attempts < WITHDRAW_INTENT_MAX_ATTEMPTS) {
            const left = deferLegacyWithdrawIntent(staged, { at: at(), reason })
            io.stderr(
              left.standing
                ? `yrd: withdraw request ${file} for ${intent.branch} deferred (attempt ${String(attempts)} of ${String(WITHDRAW_INTENT_MAX_ATTEMPTS)}): ${reason}; left standing at ${left.file} for the next round\n`
                : `yrd: withdraw request ${file} for ${intent.branch} refused after deferral: a newer request stands in its slot; settled at ${left.file}\n`,
            )
            continue
          }
          const final = `${reason} (after ${String(attempts)} temporary refusals over successive rounds)`
          settleLegacyWithdrawIntent(staged, { kind: "refused", reason: final, requester: intent.requester, at: at() })
          io.stderr(
            `yrd: withdraw request ${file} for ${intent.branch} refused: ${final}; the change was not stopped\n`,
          )
          continue
        }
        settleLegacyWithdrawIntent(staged, { kind: "refused", reason, requester: intent.requester, at: at() })
        io.stderr(`yrd: withdraw request ${file} for ${intent.branch} refused: ${reason}; the change was not stopped\n`)
      }
    }
  }

  /**
   * hh 41081 (@cto 26ed4b36, 4286f8d5): a seat's retire request, run under the round lock by the service with the ONE
   * `drop --retire` path, the requester as By:, and today's custody rules unchanged. A tip the branch no longer has
   * settles `moved` naming both and removes nothing; a branch already gone settles `absent`; any refusal of the
   * drop path is recorded word for word as `refused`. Every outcome names who asked.
   */
  const consumeRetireIntents = async (declared: CapturedDeclaration): Promise<void> => {
    const queue = declared.config.target.branch
    for (const staged of listStagedRetireIntents(workdir)) {
      const intent = readQueueIntent(staged)
      if (intent?.intent !== "retire" || intent.queue !== queue) continue
      if (!unstageQueueIntent(staged, retireIntentFile(workdir, intent.queue, intent.branch))) {
        throw new Error(
          `retire request ${staged} could not be restored: a standing request occupies its slot; inspect both`,
        )
      }
    }
    for (const file of listRetireIntents(workdir)) {
      const intent = readQueueIntent(file)
      if (intent?.intent !== "retire" || intent.queue !== queue) continue
      const staged = stageQueueIntent(file)
      const requester = intent.requester
      const at = (): string => new Date().toISOString()
      try {
        const remoteHead = await readRemoteCommit(git, declared.config.target.remote, `refs/heads/${intent.branch}`)
        if (remoteHead === undefined) {
          settleQueueIntent(staged, { kind: "absent", requester, at: at() })
          io.stderr(`yrd: retire request ${file}: ${intent.branch} is already gone\n`)
          continue
        }
        if (remoteHead !== intent.head) {
          settleQueueIntent(staged, { kind: "moved", intentHead: intent.head, remoteHead, requester, at: at() })
          io.stderr(
            `yrd: retire request ${file}: ${intent.branch} is at ${remoteHead}, not the requested ${intent.head}; nothing removed\n`,
          )
          continue
        }
        let said = ""
        const code = await coreQueueCommand(
          repo,
          { ...io, stdout: () => {}, stderr: (text) => (said += text) },
          {
            command: "drop",
            branch: intent.branch,
            by: requester,
            reason: intent.reason,
            retire: {
              tip: intent.head,
              ...(intent.issue === undefined ? {} : { issue: intent.issue }),
              ...(intent.supersededBy === undefined ? {} : { supersededBy: intent.supersededBy }),
            },
          },
          { ...options, json: true },
        )
        if (code === 0) {
          settleQueueIntent(staged, { kind: "retired", head: intent.head, requester, at: at() })
          io.stderr(`yrd: retired ${intent.branch} at ${intent.head} for ${requester} from local request ${file}\n`)
        } else {
          const reason = said.trim().replace(/^yrd: /u, "") || `drop --retire exited ${String(code)} with no reason`
          settleQueueIntent(staged, { kind: "refused", reason, requester, at: at() })
          io.stderr(`yrd: retire request ${file} for ${intent.branch} refused: ${reason}\n`)
        }
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause)
        if (readQueueIntent(staged) === undefined) throw cause
        settleQueueIntent(staged, { kind: "refused", reason, requester, at: at() })
        io.stderr(`yrd: retire request ${file} for ${intent.branch} refused: ${reason}\n`)
        if (isQueueEventShapeUnreadable(cause)) throw cause
      }
    }
  }

  /** Local intent is consumed under the round lock; only this queue-owned clone publishes. */
  const consumeSubmitIntents = async (declared: CapturedDeclaration): Promise<void> => {
    const queue = declared.config.target.branch
    for (const staged of listStagedQueueIntents(workdir)) {
      const intent = readQueueIntent(staged)
      if (intent?.intent !== "submit" || intent.queue !== queue) continue
      if (!unstageQueueIntent(staged, queueIntentFile(workdir, intent))) {
        throw new Error(
          `submit request ${staged} could not be restored: a standing request occupies its slot; inspect both requests`,
        )
      }
    }
    let marked: string | undefined
    try {
      marked = readFixesMainMark(workdir, queue)?.branch
    } catch (error) {
      io.stderr(`yrd: submit intake keeps request order: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    const requests = listQueueIntentsInRequestOrder(workdir)
      .map((file) => ({ file, intent: readQueueIntent(file) }))
      .toSorted((a, b) => Number(b.intent?.branch === marked) - Number(a.intent?.branch === marked))
    for (const { file } of requests) {
      const intent = readQueueIntent(file)
      if (intent?.intent !== "submit" || intent.queue !== queue) continue
      const staged = stageQueueIntent(file)
      try {
        if (options.populateReference !== true) {
          throw new Error(`submit request ${file} needs the queue-owned clone; ${repo} is not declared as that clone`)
        }
        const imported = await importSubmitIntent(git, repo, intent, declared.oid, {
          env: env ?? process.env,
          reportGitAuthCure: io.reportGitAuthCure,
        })
        const submitted = await submitWithInspection(
          git,
          declared.config.target.remote,
          {
            branch: intent.branch,
            head: intent.head,
            submitter: intent.submitter,
            submitterProvenance: { name: intent.submitter, source: "explicit" },
            target: declared.config.target,
            expectedTargetHead: declared.oid,
            ...(intent.issue === undefined ? {} : { issue: intent.issue }),
            ...(intent.review === undefined ? {} : { ctoVerdict: intent.review }),
            sameIssue: issueComparer({
              projectRoot: repo,
              cwd: repo,
              env: env ?? process.env,
              stderr: (text) => io.stderr(text),
            }),
            admit: admissionFor(declared),
          },
          imported,
        )
        settleQueueIntent(staged, { kind: "submitted", head: submitted.head, at: new Date().toISOString() })
        io.stderr(`yrd: queued ${intent.branch} at ${submitted.head} from local request ${file}\n`)
        await notifyAdmissionWarning(submitted, intent.submitter)
        await launchSubmitEvent({
          io,
          git,
          repo,
          workdir,
          env,
          targetRemote: declared.config.target.remote,
          targetBranch: queue,
          submitted,
          ...(declared.config.eventActor === undefined ? {} : { actor: declared.config.eventActor }),
          ...(options.launchEvent === undefined ? {} : { launch: options.launchEvent }),
        })
        await echoStop(submitted.stop)
        echoAdmission(submitted.admission)
        echoRevertWarning(submitted)
        echoComponentAuthors(submitted.published)
      } catch (cause) {
        // A request is not queue authority. Preserve its named failure in the same archive;
        // the published change chain remains authoritative if a transport reply was lost.
        const reason = cause instanceof Error ? cause.message : String(cause)
        if (readQueueIntent(staged) === undefined) throw cause
        const at = new Date().toISOString()
        const receipt = settleQueueIntent(staged, { kind: "refused", reason, at })
        io.stderr(
          `yrd: local submit request ${file} for ${intent.branch}@${intent.head} failed: ${reason}; receipt ${receipt}; inspect the queue before retrying\n`,
        )
        try {
          const deliveries = await dispatchNotifications(
            {
              git,
              repo,
              targetSha: declared.oid,
              workdir,
              tempRoot,
              notify: declared.config.notify,
              setup: declared.config.setup,
              env: env ?? process.env,
              populateReference: options.populateReference,
              reportGitAuthCure: io.reportGitAuthCure,
            },
            "submit-refused",
            [
              {
                record: "submit-refused",
                change: `${intent.branch}@${intent.head}`,
                endingId: `submit-refused:${basename(file, ".json")}:${intent.at}`,
                endedAt: at,
                submitter: intent.submitter,
                ...(intent.issue === undefined ? {} : { issue: intent.issue }),
                reason,
                log: receipt,
              },
            ],
          )
          for (const delivery of deliveries) {
            if (delivery.delivery !== "sent") {
              io.stderr(
                `yrd: submit-refused ${file} notification ${delivery.name} ${delivery.delivery}: ${delivery.failure ?? "no target notify entry declared"}; receipt ${receipt}\n`,
              )
            }
          }
        } catch (notificationCause) {
          io.stderr(
            `yrd: submit-refused ${file} notification could not run: ${String(notificationCause)}; receipt ${receipt}\n`,
          )
        }
        if (isQueueEventShapeUnreadable(cause)) throw cause
      }
    }
  }

  /**
   * This process as the round lock's body names it, beside when it took the
   * lock: diagnostic bytes for a waiter, judged nowhere. The start is the
   * runtime's own, as the health document's writer states it; the boot and
   * start tick are the pair a supervisor compares by equality (24340).
   */
  const lockHolder: Omit<RoundLockHolder, "since"> = {
    command: process.argv.join(" "),
    host: hostname(),
    pid: process.pid,
    startedAt: new Date(performance.timeOrigin).toISOString(),
    ...processStartIdentity(process.pid),
  }

  /**
   * ONE ROUND AT A TIME in this workdir (andon phase 2, the round lock). Every
   * round-runner — `queue up`, `queue run` and `merge` — runs its round
   * through here, and this is the whole order, with no branch for whether it
   * waited: take the lock, read the declaration, `before` (the service's
   * reload), run the round, release. `only` scopes the round to one change.
   *
   * The lock is a kernel flock on the workdir's {@link ROUND_LOCK} file, held
   * on one descriptor for the round. The kernel releases it when that
   * descriptor closes, which a holder that exits or dies does whatever it
   * leaves running, so nothing here judges whether a holder is alive. The
   * file's body names the holder (command, pid, host, start, and when it took
   * the lock) only so a waiter can say whose round it waits for; it is judged
   * nowhere. Between a take and its body's write, a waiter can read the body
   * of the holder before, and says the new holder once it reads it.
   *
   * The declaration is read under the lock, so a round never judges a target
   * captured before it waited. The lock is released before the caller does
   * anything with the outcome, so a document, a hook or a sleep after a round
   * never holds the next runner up.
   *
   * A runner in the foreground names the holder on stderr when it starts
   * waiting, and once more past the round budget; the service passes
   * `waiting` to put the wait on its health document as a fact instead, and
   * stays healthy. Neither ever takes the lock over.
   */
  /**
   * Start the detached notify drain when the journal owes a row and no drain runs. Called when a round begins and
   * again when it ends (hh 42517): the drain stays in the runner's process group (41937), so a runner relaunch kills
   * a drain mid-journal, and a sweep at round end alone left its rows waiting a whole round (4.5 min on Hightea,
   * 2026-12-08 15:10 PST) or, on a quiet queue, until the next merge (57 min). The child is handed THIS round's queue
   * address and project root, so a non-default-branch queue drains its own journal rather than a default branch's
   * (review 41244). Never throws: a failed sweep must not mask the round's result.
   */
  const sweepDueDrain = async (): Promise<void> => {
    try {
      // Resolve the address only when a drain is actually due, so a quiet round pays no extra remote read.
      if (notifyDrainDue(workdir)) {
        sweepNotifyDrain({
          workdir,
          repo,
          queue: formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote))),
          ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
          ...(options.env === undefined ? {} : { env: options.env }),
          ...(options.spawnDrain === undefined ? {} : { spawn: options.spawnDrain }),
        })
      }
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).replace(/\s+/gu, " ").trim()
      io.stderr(
        `WARN yrd notify drain: ${targetLabel} in ${workdir} could not start (${reason}). ` +
          "Queued notices wait for the next round\n",
      )
    }
  }

  const lockedRound = async (
    round: Readonly<{
      before?: (declared: CapturedDeclaration) => Promise<YrdCliExitCode | undefined>
      only?: Change
      tier?: "normal" | "long"
      stallMs?: number
      stop?: AbortSignal
      noCheck?: boolean
      onRecord?: (record: LogRecord) => void
      onTerminalExit?: (kind: ServiceExitFact["kind"], detail: string) => void
      onLineStop?: (stop: PauseRecord | undefined) => void | Promise<void>
      waiting?: Readonly<{
        onWait: (wait: RoundLockWait) => void
        onStall: (wait: RoundLockWait & Readonly<{ waitedMs: number }>) => void
      }>
    }> = {},
  ): Promise<
    | Readonly<{ declared: CapturedDeclaration; outcome: QueueRunOutcome }>
    | ReadFailedRound
    | RetryExhaustedRound
    | LegacyOverrideRound
    | YrdCliExitCode
  > => {
    // Read through a call each time: the signal flips while the lock is waited for.
    const stopped = (): boolean => round.stop?.aborted === true
    if (stopped()) return 0
    const lockPath = join(workdir, ROUND_LOCK)
    const take = (): FlockHandle | null =>
      tryAcquireFlock(lockPath, { body: `${JSON.stringify({ ...lockHolder, since: new Date().toISOString() })}\n` })
    let lock = take()
    if (lock === null) {
      const onWait =
        round.waiting?.onWait ??
        ((wait: RoundLockWait) => {
          io.stderr(
            `yrd: waiting for the round lock in ${workdir}: ${lockHolderLine(wait)}; this round runs when that one ends\n`,
          )
        })
      const onStall =
        round.waiting?.onStall ??
        ((wait: RoundLockWait & Readonly<{ waitedMs: number }>) => {
          io.stderr(
            `yrd: still waiting after ${mediaDuration(wait.waitedMs)} for the round lock in ${workdir}: ` +
              `${lockHolderLine(wait)}. A round that runs this long is still judging or is wedged, and its own ` +
              "output says which; nothing takes the lock over, so this waits until that process releases it or exits\n",
          )
        })
      const stallMs = round.stallMs ?? ROUND_BUDGET_MS
      const waitingSince = new Date()
      let named: string | undefined
      let stalled = false
      try {
        while (lock === null) {
          const holder = lockHolderOf(lockBody(lockPath))
          const wait: RoundLockWait = { holder, waitingSince }
          // Said once for each holder a waiter reads, not once per look.
          const reading = holder === undefined ? "unnamed" : `${String(holder.pid)} ${holder.since}`
          if (reading !== named) {
            named = reading
            onWait(wait)
          }
          const waitedMs = Date.now() - waitingSince.getTime()
          if (!stalled && waitedMs >= stallMs) {
            stalled = true
            onStall({ ...wait, waitedMs })
          }
          await delay(ROUND_LOCK_POLL_MS, undefined, { signal: round.stop })
          lock = take()
        }
      } catch (error) {
        if (stopped()) return 0
        throw error
      }
    }
    const invalidatesStatus =
      request.command === "up" || request.command === "run" || request.command === "merge"
    let needsInvalidation = false
    let intakeError: unknown
    try {
      let declared: CapturedDeclaration | undefined
      try {
        declared = await declaration()
      } catch (error) {
        const detail = `the target's declaration cannot be read: ${error instanceof Error ? error.message : String(error)}`
        round.onTerminalExit?.("declaration-unreadable", detail)
        return stuck(detail)
      }
      if (declared === undefined) {
        const detail = `${targetLabel} no longer carries a .yrd.yml`
        round.onTerminalExit?.("declaration-unreadable", detail)
        return stuck(detail)
      }
      const before = await round.before?.(declared)
      if (before !== undefined) return before
      // A drain a relaunch killed restarts here, not a whole round later (hh 42517).
      await sweepDueDrain()
      needsInvalidation = true
      // A legacy withdraw request is READ by the intake, so it runs before the quarantine: set-aside is only for what
      // no consumer can act on, and a withdraw must win or refuse loudly (#43911 follow-up, @cto c349dd247b41).
      await consumeWithdrawIntents(declared)
      // hh 42589 (@cto 8f87813f): a request no consumer can parse is set aside before any consumer reads one, so one
      // corrupt file never stops every round on this host. ls and the health document name it until it is removed.
      for (const row of quarantineUnreadableIntents(workdir)) {
        io.stderr(
          `yrd: set aside unreadable ${row.kind} request ${row.from} as ${row.file} (${String(row.size)} bytes, ` +
            `written ${row.mtime}): ${row.reason}; ${quarantinedRequestEffect(row)}; find its writer in the submit ` +
            `log by that time\n`,
        )
      }
      if (round.only === undefined) await consumeSubmitIntents(declared)
      if (round.only === undefined) await consumeRetireIntents(declared)
      let outcome: Awaited<ReturnType<typeof oneRound>>
      needsInvalidation = false
      try {
        outcome = await oneRound(
          declared,
          round.only,
          round.tier,
          round.noCheck,
          round.onRecord,
          round.onTerminalExit,
          round.onLineStop,
        )
      } finally {
        // An otherwise empty round can still publish queue observations or
        // cleanup. Long foreground runs repeat rounds before command exit.
        if (invalidatesStatus) {
          await invalidateStatusSnapshot()
        }
      }
      if (outcome !== undefined && !("kind" in outcome)) {
        const cleanup = roundCleanup
        lock.release()
        lock = null
        const checkConflicts =
          (outcome.roundMerged?.length ?? 0) > 0 &&
          outcome.target !== outcome.base &&
          declared.config.notify.some((entry) => hears(entry.on, "conflict"))
        if (checkConflicts && outcome.waiting === undefined) {
          // A round scoped to one change (`yrd merge`) read no other change, so it has none to merge against main;
          // said once here, and the next round that moves main checks every waiting head.
          housekeepingFor().write({
            kind: "observation",
            subject: "conflict-check-skipped",
            queueRun: outcome.run,
            main: outcome.target,
            reason: "a round scoped to one change reads no other waiting change",
          })
        } else if (checkConflicts && outcome.waiting !== undefined) {
          // Everything the pass reads is fixed now: it may start after a later round has begun.
          const round = outcome
          const journal = housekeepingFor()
          const outside = {
            ...outsideRoundOf({
              config: declared.config,
              git,
              repo,
              targetSha: round.target,
              workdir,
              tempRoot,
              ...(env === undefined ? {} : { env }),
              ...(options.populateReference === undefined ? {} : { populateReference: options.populateReference }),
            }),
            reportGitAuthCure: io.reportGitAuthCure,
          }
          conflictPasses.start(
            () => noticeConflicts(outside, round.waiting ?? [], round.roundMerged ?? [], journal, round.run),
            () =>
              journal.write({
                kind: "observation",
                subject: "conflict-check-superseded",
                queueRun: round.run,
                main: round.target,
                reason: "a newer round moved main before this check started; the newer check covers it",
              }),
          )
        }
        if (cleanup !== undefined) {
          postMerge?.nudge({
            code: codeIdentity,
            config: declared.config.blob,
            repo,
            queue: targetLabel,
            target: outcome.target,
            base: outcome.base,
            merged: outcome.merged,
            // hh #39534: the round's declaration was read here, so its absent key is `null` — the default actor —
            // never `undefined`, which would say this round read no declaration and fall back to the queue's start.
            eventActor: declared.config.eventActor ?? null,
            ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
            queueBranch: config.target.branch,
            remote: config.target.remote,
            cleanup,
          })
        }
        // hh #42032: a round that moved main hands its new main to every `workflows:` entry on merged. The run is
        // never awaited here; a refusal to queue it is said and leaves the merge standing.
        if ((outcome.roundMerged?.length ?? 0) > 0 && outcome.target !== outcome.base) {
          try {
            await handMergeToWorkflows(declared.config, outcome.target)
          } catch (error) {
            io.stderr(
              `yrd: could not hand ${outcome.target.slice(0, 12)} to its workflows: ${error instanceof Error ? error.message : String(error)}\n`,
            )
          }
        }
      }
      if (outcome !== undefined && !("kind" in outcome)) startupCatchup = false
      return outcome === undefined ? 2 : "kind" in outcome ? outcome : { declared, outcome }
    } catch (error) {
      if (needsInvalidation) {
        intakeError = error
        io.stderr(
          `yrd: round intake failed before round execution: ${error instanceof Error ? error.message : String(error)}\n`,
        )
      }
      throw error
    } finally {
      try {
        if (needsInvalidation && invalidatesStatus) {
          await invalidateStatusSnapshot()
        }
      } catch (finalizer) {
        if (intakeError !== undefined) {
          throw new AggregateError(
            [intakeError, finalizer],
            "round intake failed and status invalidation also failed",
          )
        }
        throw finalizer
      } finally {
        lock?.release()
      }
      // #41244: merged notices left the merge step, so the round returns without them; start the detached drain
      // now that the lock is free. Detached and unref'd: the round never waits for a delivery.
      await sweepDueDrain()
    }
  }

  /** Where one change stands now, and the stop that same reading derives. */
  const readChangeNow = async (change: Change) => {
    const target = await readRemoteCommit(git, config.target.remote, `refs/heads/${config.target.branch}`)
    if (target === undefined) throw new Error(`the target ${targetLabel} is not at ${config.target.remote}`)
    const reading = await readEventListing(git, config, repo, workdir, target, eventStore, {
      onIssueDiagnosticsUnavailable: (message) => io.stderr("yrd: " + message + "\n"),
      all: true,
      forceFresh: true,
    })
    const selected = reading.changes.get(change.branch)
    const row = reading.all.find((candidate) => candidate.branch === change.branch)
    const state = selected?.status ?? row?.state
    if (state === undefined) {
      throw new Error(`${changeName(change)} is not at ${targetLabel} after its round: its change ref is gone`)
    }
    const landing = state === "merged" ? (selected?.merge ?? row?.merge) : undefined
    const head = selected?.commit ?? row?.head ?? change.head
    return {
      entry: {
        change: { branch: change.branch, head },
        reading: {
          state,
          trailers: landing === undefined ? [] : [["Merge", landing] as const],
          kind: state,
          merge: landing,
        },
      },
      state,
      stop: reading.pause,
      landing,
    }
  }

  /**
   * Why a round that worked one change left it in line, from that round's own
   * journal: the lease that moved when the merge was pushed, naming which one,
   * or that the round never reached it.
   */
  const notMerged = (outcome: QueueRunOutcome, change: Change): string => {
    const decided = readRunLog(join(workdir, "logs"), outcome.run).findLast(
      (record) =>
        record.kind === "change" &&
        record.branch === change.branch &&
        record.head === change.head &&
        typeof record.reason === "string",
    )
    const saw = typeof decided?.saw === "string" && decided.saw !== "gone" ? ` to ${decided.saw.slice(0, 12)}` : ""
    switch (decided?.reason) {
      case "target-moved":
        return `the target ${targetLabel} moved${saw} after this round read it at ${outcome.base.slice(0, 12)}, so the merge was not pushed`
      case "branch-moved":
        return `the branch ${change.branch} moved off ${change.head.slice(0, 12)} after this round read it, so the merge was not pushed`
      case "change-ref-moved":
        return "the change's own record ref moved after this round read it, so the merge was not pushed"
      case "pause-moved":
        return "the queue's pause record moved after this round read it, so the merge was not pushed"
      case "override-moved":
        return `the queue's merge-check override moved${saw} after this round read it, so the merge was not pushed; the next round judges it under the new table`
      case undefined:
        return outcome.stopped === undefined
          ? "this round did not reach it"
          : `this round stopped before it: ${outcome.stopped.says}`
      default:
        return `this round left it there (${String(decided?.reason)})`
    }
  }

  switch (request.command) {
    case "ignore":
    case "unignore": {
      if (request.command === "unignore" && "reason" in request) {
        throw new TypeError(`yrd-ignore-reason-conflict: ${request.branch}: unignore does not accept --reason`)
      }
      const eventStore = createEventStore(repo, config.target.remote, selection, git.backend)
      if ((await queueFormat(eventStore, config.target.branch)) !== "event") {
        io.stderr(`yrd: ${request.command} needs an event queue at ${config.target.remote}#${config.target.branch}\n`)
        return 1
      }
      await setBranchIgnored(eventStore, {
        queue: config.target.branch,
        branch: request.branch,
        by: request.by,
        ...(request.command === "ignore"
          ? { ignored: true as const, reason: request.reason }
          : { ignored: false as const }),
      })
      if (request.command === "unignore") {
        // hh pmr-02 #3 (@cto 2026-12-11): an unignored change is landable again, but an idle queue sleeps
        // until a submit wakes it (up to 24 h). Ignored changes have no line position, so the only change
        // may be this one. Wake on the same try/stderr shape the override path uses; the unignore stands.
        try {
          wakeQueue(workdir)
        } catch (cause) {
          const why = cause instanceof Error ? cause.message : String(cause)
          io.stderr(
            `yrd: ${request.branch} is unignored but the queue at ${workdir} could not be woken: ${why}; a later wake runs it\n`,
          )
        }
      }
      const result = {
        branch: request.branch,
        ignored: request.command === "ignore" ? { reason: request.reason, by: request.by } : null,
      }
      emit(
        io,
        options.json,
        result,
        request.command === "ignore"
          ? `ignored ${request.branch} by ${request.by}: ${request.reason}`
          : `unignored ${request.branch} by ${request.by}`,
      )
      return 0
    }
    case "drop-local":
    case "drop-issue": {
      // 388xx: --repo names the author store, so the branch is resolved in the checkout that owns it, not in the
      // queue s clone or in whatever directory the caller happened to stand in.
      const named =
        request.command === "drop-local" && request.authorRepo !== undefined ? resolve(request.authorRepo) : undefined
      const authorRepo = named ?? repositoryHere(io.cwd)
      if (authorRepo === undefined) {
        throw new Error(
          `${NAMED[request.command]} requires the authoring repository as cwd, or name it with --repo <path>`,
        )
      }
      const authorGit = gitIn(authorRepo, undefined, selection, { env })
      const sameIssue = issueComparer({
        projectRoot: authorRepo,
        cwd: authorRepo,
        ...(env === undefined ? {} : { env }),
        stderr: (text) => io.stderr(text),
      })
      const mode =
        request.command === "drop-issue"
          ? "Issue cleanup inspects the author store and its own component checkouts, plus any other component this issue names. Another worktree's copy is not searched; yrd env close retires an environment's own branches. --dry-run previews. --apply and --submodules are accepted compatibility flags."
          : "Local branch cleanup keeps the exact tip in an event or on the target before deleting its local name."
      if (request.command === "drop-local" && request.releaseCheckout) {
        if (
          !request.issue?.trim() ||
          !request.reason?.trim() ||
          !request.by.trim() ||
          request.branch === config.target.branch ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(request.tip)
        ) {
          throw new Error(
            "drop --release-checkout requires a non-target branch, exact full tip, actor, issue and reason",
          )
        }
        if (request.apply && request.dryRun) throw new Error("choose --dry-run or --apply")
        const log = openLog(join(workdir, "logs"))
        log.write({ kind: "run", command: "drop --local --release-checkout", target: targetLabel, config: config.blob })
        log.write({ kind: "queue", queue: targetLabel })
        try {
          const report = await releaseRetainedCheckouts({
            repo: authorRepo,
            git: authorGit,
            selection,
            env,
            io,
            log,
            queue: config.target.branch,
            remote: config.target.remote,
            sameIssue,
            workdir,
            request: { ...request, issue: request.issue, reason: request.reason },
          })
          emit(
            io,
            options.json,
            report,
            `checkout release in ${authorRepo}: eligible ${report.eligible.length}, retired ${report.removed.length}, already retired ${report.alreadyRetired.length}, kept ${report.kept.length}, queued ${report.delegated.length}, failed ${report.failed.length}; ${report.apply ? "applied" : "preview; use --apply"}\n` +
              [...report.eligible, ...report.removed, ...report.kept, ...report.delegated, ...report.failed]
                .map(
                  (row) =>
                    `${row.repo} ${row.branch}: ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`,
                )
                .join("\n"),
          )
          // 29772 (@cto c8d7113d): a hold this caller cannot certify never exits 0. Queued is 4, as env close;
          // an uncertified preview is 1, and its detail names --apply as the cure. An --apply that kept any
          // row did not do what was asked: 1 (@cto 585d1eac); a preview reporting the same hold stays 0.
          if (report.failed.length > 0) return 1
          if (report.delegated.length > 0) return ENV_CLOSE_QUEUED_EXIT
          if (report.needsDelegation.length > 0) return 1
          return report.apply && report.kept.length > 0 ? 1 : 0
        } finally {
          log.finish()
        }
      }
      if (request.command === "drop-issue") {
        const report = await retireIssueBranches({
          authorRepo,
          git: authorGit,
          remote: await remoteUrl(git, config.target.remote),
          selection,
          env,
          io,
          request: { ...request, apply: request.dryRun !== true },
          config,
          workdir,
          mode,
          targetLabel,
          command: NAMED[request.command],
          sameIssue,
        })
        emit(
          io,
          options.json,
          report,
          `issue ${report.issue}: inspected ${report.counts.inspected} repositories in ${authorRepo}, ${report.counts.notMaterialized} not materialized; eligible ${report.eligible.length}, retired ${report.removed.length}, kept ${report.kept.length}, failed ${report.failed.length}, gone ${report.gone.length}\n${report.mode}` +
            report.notMaterialized
              .map((row) => `\nSkipped ${row.repo}: not materialized (checkout Git pointer and private store absent)`)
              .join("") +
            report.gone
              .map((row) =>
                row.adminDirectoryExists
                  ? `\n${row.path}: gone (worktree admin directory ${row.adminDirectory} still exists; module stores were not inspected)`
                  : `\n${row.path}: gone (no admin directory under ${row.adminParent} points at it; module stores were not inspected)`,
              )
              .join("") +
            report.excluded
              .map(
                (row) =>
                  `\n${row.repo}: excluded ${row.target} target, ${row.unrelated} unrelated, ${row.unnumbered} unnumbered${row.unnumbered > 0 ? " (named below)" : ""}`,
              )
              .join("") +
            report.unnumbered
              .map(
                (row) =>
                  `\n${row.repo} ${row.branch}: unnumbered (${row.head}, last author ${row.lastAuthor ?? "unread"}; ${row.detail})`,
              )
              .join("") +
            [...report.eligible, ...report.removed, ...report.kept, ...report.failed]
              .map(
                (row) =>
                  `\n${row.repo} ${row.branch}: ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`,
              )
              .join(""),
        )
        return report.failed.length === 0 ? 0 : 1
      }
      const issue = request.issue
      // 33188: this store declares a queue, so the dropped event below keeps the exact tip and the local name is
      // all that goes. The explicit decision is still asked for in full, and its reason is what the event records.
      if (request.command === "drop-local" && request.discard === true) {
        if ((request.reason ?? "").trim() === "") {
          throw new Error(
            "drop --local --discard requires --reason <why>: the dropped event records why the withdrawn tip is worthless",
          )
        }
      }
      const supersededBy = request.command === "drop-local" ? request.supersededBy : undefined
      if (supersededBy !== undefined) {
        if (request.command !== "drop-local" || request.discard !== true) {
          throw new Error("--superseded-by requires drop <branch> --local --discard")
        }
        // An undo pointer the object store cannot resolve could never restore the discard, so it is refused first.
        try {
          await authorGit(["cat-file", "-e", `${supersededBy}^{commit}`])
        } catch (cause) {
          throw new Error(`--superseded-by ${supersededBy} is not a commit in ${authorRepo}: ${String(cause)}`, {
            cause,
          })
        }
      }
      if (request.branch === config.target.branch || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(request.tip)) {
        throw new Error("drop --local requires a non-target branch and a full expected commit oid")
      }
      const eventStore = createEventStore(
        authorRepo,
        await remoteUrl(git, config.target.remote),
        selection,
        git.backend,
      )
      const reading = await Promise.all([
        readEventQueue(eventStore, config.target.branch),
        readBranchHistory(eventStore, config.target.branch, request.branch, { invalid: "return" }),
      ]).then(([queue, selected]) => ({
        queue,
        histories: new Map(selected.history === undefined ? [] : [[request.branch, selected.history]]),
        invalid: new Map(selected.invalid === undefined ? [] : [[request.branch, selected.invalid]]),
      }))
      const heads = await listRefs("refs/heads/", createLocalEventStore(authorRepo, selection, git.backend))
      if (!heads.has(`refs/heads/${request.branch}`)) {
        // 30277 (@cto 594bb887): absent here but live in a component is a drop aimed at the wrong repository, not
        // a no-op, so it names every component holding the branch and fails.
        const held = await componentsHoldingBranch(authorRepo, authorGit, selection, env, request.branch)
        if (held.length > 0) {
          const argv = [
            "drop",
            request.branch,
            "--local",
            "--tip",
            request.tip,
            ...(request.issue === undefined ? [] : ["--issue", request.issue]),
            ...(request.reason === undefined ? [] : ["--reason", request.reason]),
            "--submitter",
            request.by,
          ]
          const detail = `refs/heads/${request.branch} is absent in ${authorRepo}; nothing was removed; ${componentDropHint(io, request.branch, held, argv)}`
          const report = {
            branch: request.branch,
            repo: authorRepo,
            apply: true,
            mode,
            examined: heads.size,
            excluded: 0,
            eligible: [],
            removed: [],
            kept: [],
            failed: [],
            components: held,
            detail,
          }
          emit(io, options.json, report, `branch ${request.branch}: ${detail}`)
          // Like a kept branch (30266): nothing was removed, so the receipt does not report success.
          return 1
        }
        // #42849: a host wrapper ran Yrd in authorRepo while the caller stood in another checkout that holds the
        // branch (@in main from /hh/hightea). That is a drop aimed at the wrong repository, not a retry: name the
        // checkout read and the one holding the branch, and fail.
        const callerRepo = named === undefined && io.callerCwd !== undefined ? repositoryHere(io.callerCwd) : undefined
        if (callerRepo !== undefined && callerRepo !== authorRepo) {
          const callerHeads = await listRefs("refs/heads/", createLocalEventStore(callerRepo, selection))
          if (callerHeads.has(`refs/heads/${request.branch}`)) {
            const detail =
              `not found in ${authorRepo}: refs/heads/${request.branch} is absent in the checkout this drop read, but ` +
              `${callerRepo}, where you ran it, holds it; nothing was removed; drop it there with ` +
              `yrd drop ${request.branch} --local --repo ${callerRepo} --tip ${request.tip}`
            emit(
              io,
              options.json,
              {
                branch: request.branch,
                repo: authorRepo,
                apply: true,
                mode,
                examined: heads.size,
                excluded: 0,
                eligible: [],
                removed: [],
                kept: [],
                failed: [],
                detail,
              },
              `branch ${request.branch}: ${detail}`,
            )
            return 1
          }
        }
        // Ruled 2026-10-19 (28385 area 11): when the branch is already absent the requested
        // post-condition holds, so an idempotent retry reports a no-op instead of failing. The
        // exact-tip guard above still runs whenever the ref exists, so a live branch is never
        // dropped on a stale or mistyped expectation. #42849: the line leads with the checkout it read.
        const detail = `not found in ${authorRepo}: refs/heads/${request.branch} is absent there, already gone from that checkout; nothing was removed`
        const report = {
          branch: request.branch,
          repo: authorRepo,
          apply: true,
          mode,
          examined: heads.size,
          excluded: 0,
          eligible: [],
          removed: [],
          kept: [],
          failed: [],
          detail,
        }
        emit(io, options.json, report, `branch ${request.branch}: ${detail}`)
        return 0
      }
      const target = await readRemoteCommit(authorGit, eventStore.remote, `refs/heads/${config.target.branch}`)
      if (target === undefined) {
        throw new Error(`${NAMED[request.command]}: target ${eventStore.remote}#${config.target.branch} is absent`)
      }
      const log = openLog(join(workdir, "logs"))
      log.write({
        kind: "run",
        command: NAMED[request.command],
        target: targetLabel,
        base: target,
        config: config.blob,
        pid: process.pid,
      })
      log.write({ kind: "queue", queue: `${eventStore.remote}#${config.target.branch}` })
      type Row = {
        branch: string
        head: string
        reason: string
        detail?: string
        archiveRef?: string
        recovery?: string
        /** A queued delete's request file and the dropped ref that holds its tip (hh#43896 2c). */
        request?: string
        held?: string
      }
      const eligible: Row[] = []
      const removed: Row[] = []
      /** Filed for the shared-main updater: the name still exists, its tip already held under dropped/. */
      const queued: Row[] = []
      const kept: Row[] = []
      const failed: Row[] = []
      let excluded = 0
      /** Loud once in stderr and in the JSON report when a landed tip's binding resolved to no bead (@cto c95d0a0d). */
      let bindingUnresolved: string | undefined
      try {
        for (const [ref, head] of heads) {
          const branch = ref.slice("refs/heads/".length)
          if (branch === config.target.branch || branch !== request.branch) {
            excluded++
            continue
          }
          const change = reading.histories.get(branch)?.state
          const row = { branch, head }
          const invalid = reading.invalid.get(branch)
          if (invalid !== undefined) {
            failed.push({ ...row, reason: "unreadable", detail: `${invalid.ref}@${invalid.tip}: ${invalid.error}` })
            continue
          }
          if (change?.diagnostic !== undefined) {
            failed.push({ ...row, reason: "unreadable", detail: change.diagnostic })
            continue
          }
          const bound = change?.issue ?? issue
          // 38941: a recorded binding the provider says names no bead is not a conflicting binding, so an explicit
          // --issue naming a present bead stands in for it and the rebinding is recorded on the dropped event.
          let rebound: Readonly<{ from: string; to: string }> | undefined
          if (issue !== undefined && bound !== undefined) {
            const judged = await sameIssue(bound, issue)
            if (!judged.same) {
              if (bound !== issue && namesNoBead(judged, bound) && !namesNoBead(judged, issue)) {
                rebound = { from: bound, to: issue }
              } else {
                kept.push({
                  ...row,
                  reason: "mismatch",
                  detail: `recorded issue ${bound} differs from requested ${issue}${samenessDetail(bound, issue, judged)}`,
                })
                continue
              }
            }
          }
          if (head !== request.tip) {
            kept.push({
              ...row,
              reason: "advanced",
              detail: `current tip ${head} differs from requested tip ${request.tip}; if ${head} is the tip to retire, rerun with --tip ${head}, otherwise the branch gained commits after you read it`,
            })
            continue
          }
          // An archive ref is not custody: only an event that keeps the tip retires it (30683).
          let advanced: AdvancedRecord | undefined
          const history = reading.histories.get(branch)
          if (
            history !== undefined &&
            change?.commit !== undefined &&
            change.commit !== head &&
            !(change.status === "merged" && history.events.some((event) => event.links.includes(head))) &&
            !(await acceptsMergedLocalRetirement(authorGit, { local: true, head, change }))
          ) {
            // The owner may drop it with a reason; the dropped event then keeps both commits (30683).
            // 33188: --discard is the same owner call for a withdrawn tip whose content will never be submitted,
            // and the dropped event still keeps it — the tip is journalled, so this path loses no custody.
            const unlocked = await advancedDrop(authorGit, {
              repo: authorRepo,
              branch,
              head,
              history,
              queue: config.target.branch,
              target,
              targetLabel,
              by: request.by,
              ...(request.discard === true ? { discard: true as const } : {}),
              ...(request.reason === undefined ? {} : { reason: request.reason }),
            })
            if ("detail" in unlocked) {
              kept.push({
                ...row,
                reason: "advanced",
                detail: `current tip ${head} differs from recorded change tip ${change.commit}${unlocked.detail}`,
              })
              continue
            }
            advanced = unlocked.advanced
          }
          const uniqueCommits = advanced?.uniqueCommits ?? (await dropCommitCount(authorGit, head, target))
          // 33188 follow-up (@cto 2026-11-10): a discard by a seat outside the change's own actors still passes,
          // but the dropped event's content and this receipt must say who did it and what the chain recorded.
          const discardNote =
            request.discard === true
              ? discardActorNote({
                  by: request.by,
                  queue: config.target.branch,
                  ...(history === undefined ? {} : { history }),
                })
              : undefined
          const reason = request.reason ?? "explicit local branch cleanup"
          // The dropped event's content is the reason, so the superseding commit rides there beside the kept tip.
          const notes = [
            ...(discardNote === undefined ? [] : [discardNote]),
            ...(supersededBy === undefined ? [] : [`superseded by ${supersededBy}`]),
            ...(rebound === undefined ? [] : [`rebound from ${rebound.from} to ${rebound.to} by ${request.by}`]),
          ]
          // #39255 (@cto b3b69ea0, ruling B): a drop that names --local never publishes a never-submitted branch.
          // Custody goes to origin when origin already knows the branch or tip — a change chain for it, its target,
          // or one of its branches; otherwise the dropped event stays in this repo's common git dir, nothing pushed.
          // A submitted change's advanced tip still writes its dropped event to the existing chain (30683, 37360).
          const originHolds =
            history !== undefined ||
            (await isAncestorOf(authorGit, head, target)) ||
            (
              await authorGit([
                "for-each-ref",
                "--contains",
                head,
                "--format=%(refname)",
                `refs/remotes/${config.target.remote}/`,
              ])
            ).trim() !== ""
          const { commonDirectory } = await inspectCheckoutGitMetadata(authorRepo)
          const localCustody = originHolds ? undefined : { commonDirectory }
          // hh#43896 2c (@cto 1c964529, follow-up a43b5c73): a seat whose sandbox may not create packed-refs.lock
          // queues the delete for the shared-main updater once the dropped namespace holds the tip — ONLY when
          // commonDirectory is a store an updater actually drains, matched by real path. Standalone clones and
          // component checkouts keep the loud failure instead of promising an updater that never reads their spool.
          const realCommonDirectory = realpathSync(commonDirectory)
          const updaterDrainsStore = (io.refDeleteDrainStores ?? []).some(
            (store) => existsSync(store) && realpathSync(store) === realCommonDirectory,
          )
          const result = await retireLocalBranch({
            repo: authorRepo,
            git: authorGit,
            branch,
            tip: head,
            actor: request.by,
            owner: change?.submitter,
            // 38941: the tombstone names the issue that now owns the work; the note above keeps the old binding.
            issue: rebound === undefined ? bound : rebound.to,
            reason: notes.length === 0 ? reason : `${reason} (${notes.join("; ")})`,
            ...(supersededBy === undefined ? {} : { supersededBy }),
            dryRun: false,
            log,
            ...(updaterDrainsStore
              ? { queueRefDelete: { hold: { commonDirectory, queue: config.target.branch } } }
              : {}),
            protections: async () => {
              const read = await readBranchProtections(io, {
                repo: authorRepo,
                branch,
                tip: head,
                issue: bound,
                // @cto 44e1fa74: tell the host this is the explicit discard and which --issue it carries, so a free-text
                // binding equal to it exactly reads only the branch-drop authority; a differing --issue was kept above.
                // 38941: a recorded binding that names no bead, stood in for by a present --issue, is the same
                // declaration, and the host must read the present issue's holds instead of refusing.
                ...(request.discard === true && issue !== undefined ? { discard: { issue } } : {}),
                ...(rebound === undefined ? {} : { rebind: { issue: rebound.to } }),
              })
              bindingUnresolved = read.bindingUnresolved
              return read.protections
            },
            disposition: {
              kind: "closed",
              store: eventStore,
              queue: config.target.branch,
              target,
              ...(advanced === undefined ? {} : { advanced }),
              ...(localCustody === undefined ? {} : { localCustody }),
            },
          })
          const output = {
            ...row,
            reason: result.reason,
            ...(result.outcome === "removed"
              ? {
                  detail: `tip ${head}; ${uniqueCommits} unique commits relative to ${targetLabel}@${target}${result.detail === undefined ? "" : `; ${result.detail}`}`,
                }
              : result.detail === undefined
                ? {}
                : { detail: result.detail }),
            ...(result.archiveRef === undefined ? {} : { archiveRef: result.archiveRef }),
            // 33188: an explicit withdrawal reads as one on the receipt, and names the event that kept the tip.
            ...(request.discard === true && result.outcome === "removed"
              ? {
                  intent: "local-discard" as const,
                  actor: request.by,
                  ...(supersededBy === undefined ? {} : { supersededBy }),
                }
              : {}),
            // The event that keeps the tip lives on the change chain at origin (30683).
            ...(result.outcome === "removed" && result.event !== undefined && localCustody !== undefined
              ? {
                  // #39255: the tip never left this repo; its local custody ref keeps it, so no fetch is needed.
                  custody: `${localCustody.commonDirectory}#${result.event.ref}`,
                  recovery: `git -C ${shellQuote(authorRepo)} branch ${shellQuote(branch)} ${shellQuote(head)}`,
                }
              : result.outcome === "removed" && result.event !== undefined
                ? {
                    recovery:
                      `git -C ${shellQuote(authorRepo)} fetch ${shellQuote(eventStore.remote)} ${shellQuote(result.event.ref)}` +
                      ` && git -C ${shellQuote(authorRepo)} branch ${shellQuote(branch)} ${shellQuote(head)}`,
                  }
                : {}),
          }
          if (result.outcome === "eligible") eligible.push(output)
          else if (result.outcome === "removed") removed.push(output)
          else if (result.outcome === "failed") failed.push({ ...output, reason: "failed", detail: result.reason })
          else if (result.outcome === "queued" && result.held !== undefined && result.request !== undefined) {
            queued.push({ ...output, reason: "queued", request: result.request, held: result.held })
          } else kept.push({ ...output, reason: "held" })
        }
      } finally {
        log.finish()
      }
      if (bindingUnresolved !== undefined) io.stderr(`yrd: ${bindingUnresolved}\n`)
      if (kept.length > 0) {
        const { commonDirectory } = await inspectCheckoutGitMetadata(authorRepo)
        for (const row of kept) {
          row.detail = `local ref ${commonDirectory}#refs/heads/${row.branch}: ${row.detail ?? row.reason}`
        }
      }
      const report = {
        branch: request.branch,
        repo: authorRepo,
        apply: true,
        mode,
        examined: heads.size,
        excluded,
        eligible,
        removed,
        ...(queued.length === 0 ? {} : { queued }),
        kept,
        failed,
        ...(bindingUnresolved === undefined ? {} : { bindingUnresolved }),
      }
      emit(
        io,
        options.json,
        report,
        `branch ${request.branch}: inspected ${heads.size} local branches in ${authorRepo}; excluded ${excluded} target or out-of-scope branches; eligible ${eligible.length}, retired ${removed.length}${queued.length === 0 ? "" : `, queued ${queued.length}`}, kept ${kept.length}, failed ${failed.length}\n${report.mode}` +
          [...eligible, ...removed, ...kept, ...failed]
            .map((row) => `\n${row.branch}: ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`)
            .join("") +
          // hh#43896 2c (@cto 1c964529): the name is not deleted yet, so the line says who deletes it and what holds the tip.
          queued
            .map(
              (row) =>
                `\nqueued: ${row.branch} at ${row.head} held at ${row.held}; the updater deletes the name (request ${row.request})`,
            )
            .join(""),
      )
      // 30266 — a kept branch is not a retirement. A caller that trusts exit 0 records
      // the branch as retired while it still resolves, so the receipt must not report
      // success when the requested deletion did not happen.
      // A queued delete is not kept: its tip is held under dropped/ and the updater deletes the name (hh#43896 2c).
      const deleted = removed.length > 0 || queued.length > 0
      return failed.length === 0 && (kept.length === 0 || deleted) ? 0 : 1
    }
    case "drop": {
      const eventStore = createEventStore(repo, config.target.remote, selection, git.backend)
      const countTarget = await readRemoteCommit(git, eventStore.remote, `refs/heads/${config.target.branch}`)
      if (countTarget === undefined) {
        throw new Error(`drop: target ${eventStore.remote}#${config.target.branch} is absent`)
      }
      let retirementCount: number | undefined
      // 38941: an explicit --issue stands in for a recorded binding the provider says names no bead, and the rebinding
      // is recorded on the dropped event. A binding that does resolve and differs still refuses, before any mutation.
      let retireRebind: Readonly<{ from: string; to: string }> | undefined
      if (request.retire !== undefined) {
        if (request.retire.issue !== undefined) {
          const { history } = await readBranchHistory(eventStore, config.target.branch, request.branch)
          const recorded = history?.state.issue
          if (recorded !== undefined && recorded !== request.retire.issue) {
            const judged = await issueComparer({
              projectRoot: repo,
              cwd: repo,
              ...(env === undefined ? {} : { env }),
              stderr: (text) => io.stderr(text),
            })(recorded, request.retire.issue)
            if (judged.same) retireRebind = { from: recorded, to: request.retire.issue }
            else if (!namesNoBead(judged, recorded) || namesNoBead(judged, request.retire.issue)) {
              throw new Error(
                `recorded issue ${recorded} differs from requested ${request.retire.issue}` +
                  `${samenessDetail(recorded, request.retire.issue, judged)}`,
              )
            } else retireRebind = { from: recorded, to: request.retire.issue }
          }
        }
        // Hydrate the origin tip (or a completed drop's keeping history) before counting in this replica.
        if ((await readRemoteCommit(git, eventStore.remote, `refs/heads/${request.branch}`)) === undefined) {
          const { history } = await readBranchHistory(eventStore, config.target.branch, request.branch)
          if (history === undefined) {
            const origin = await remoteUrl(git, eventStore.remote)
            const remedy = formatYrdCommand(
              io,
              ["drop", request.branch, "--local", "--tip", request.retire.tip],
              repositoryHere(io.cwd) ?? io.cwd,
            )
            io.stderr(
              `yrd: ${request.branch}: no published branch or change history was found at ${origin}#${config.target.branch}; ` +
                `for a never-pushed/local-only branch, run from its author checkout: ${remedy}\n`,
            )
            return 2
          }
        }
        retirementCount = await dropCommitCount(git, request.retire.tip, countTarget)
      }
      let dropped: Awaited<ReturnType<typeof drop>>
      // The event store is Yrd's private replica; the caller's checkout holds the tracking ref its readers see (31457).
      const trackingRepo = repositoryHere(io.cwd)
      try {
        const dropRequest: Parameters<typeof drop>[1] = {
          queue: config.target.branch,
          branch: request.branch,
          by: request.by,
          ...(trackingRepo === undefined ? {} : { trackingRepo }),
          ...(request.retire === undefined ? {} : { retire: request.retire }),
          protections: async (tip, issue) =>
            (
              await readBranchProtections(io, {
                repo,
                branch: request.branch,
                tip,
                issue,
                ...(retireRebind === undefined ? {} : { rebind: { issue: retireRebind.to } }),
              })
            ).protections,
          ...(request.reason === undefined
            ? {}
            : {
                note:
                  retireRebind === undefined
                    ? request.reason
                    : `${request.reason} (rebound from ${retireRebind.from} to ${retireRebind.to} by ${request.by})`,
              }),
          ...(request.recipient === undefined ? {} : { recipient: request.recipient }),
        }
        if (request.retire?.dryRun) {
          const preview = await previewRetire(eventStore, { ...dropRequest, retire: request.retire })
          emit(
            io,
            options.json,
            { ...preview, uniqueCommits: retirementCount },
            `eligible ${request.branch} at ${preview.head}; ${retirementCount} unique commits relative to ${targetLabel}@${countTarget}`,
          )
          return 0
        }
        dropped = await drop(eventStore, dropRequest)
      } catch (error) {
        if (error instanceof DropRetireRefused) {
          const queue = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
          const remedy = formatQueueCommand(io, queue, ["drop", request.branch, "--reason", request.reason ?? "<why>"])
          io.stderr(`yrd: ${error.message}; to end and drop this branch now: ${remedy}\n`)
          return 2
        }
        if (request.retire !== undefined) {
          // 30277: say which checkout and origin the retire resolved (`repo` is the queue's state replica), and name
          // any component of that checkout that holds the branch.
          const checkout = repositoryHere(io.cwd)
          const held =
            checkout === undefined
              ? []
              : await componentsHoldingBranch(
                  checkout,
                  gitIn(checkout, undefined, selection, { env }),
                  selection,
                  env,
                  request.branch,
                )
          const origin = await remoteUrl(git, config.target.remote)
          const argv = [
            "drop",
            request.branch,
            "--retire",
            "--tip",
            request.retire.tip,
            ...(request.reason === undefined ? [] : ["--reason", request.reason]),
            "--submitter",
            request.by,
          ]
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}; resolved repository ${checkout ?? repo}, origin ${origin}` +
              (held.length === 0 ? "" : `; ${componentDropHint(io, request.branch, held, argv)}`),
            { cause: error },
          )
        }
        throw error
      }
      let uniqueCommits: number
      try {
        uniqueCommits = retirementCount ?? (await dropCommitCount(git, dropped.head, countTarget))
      } catch (cause) {
        throw new Error(
          `drop of ${request.branch}@${dropped.head} completed; its unique-commit count against ${countTarget} could not be read: ${String(cause)}`,
          { cause },
        )
      }
      emit(
        io,
        options.json,
        { ...dropped, uniqueCommits },
        `dropped ${request.branch} at ${dropped.head}; ${uniqueCommits} unique commits relative to ${targetLabel}@${countTarget}; ` +
          (dropped.main === undefined
            ? `kept by event ${dropped.event.slice(0, 12)}`
            : `kept by published main ${dropped.main.ref}@${dropped.main.tip}; event ${dropped.event.slice(0, 12)}`),
      )
      return 0
    }
    case "pause":
    case "resume": {
      const emitPauseResult = async (pause: PauseRecord): Promise<void> => {
        if (request.command === "pause") {
          emit(io, options.json, pause, pauseLine(pause))
          return
        }
        const status = await readRunnerService(workdir)
        const running =
          status.kind === "beating" ? true : status.kind === "stopped" || status.kind === "absent" ? false : null
        const health =
          status.kind === "beating"
            ? status.state
            : status.kind === "absent" || (status.kind === "stopped" && status.graceful)
              ? "absent"
              : status.kind === "unreadable"
                ? "unknown"
                : "unhealthy"
        const healthDetail =
          status.kind === "beating"
            ? status.state === "healthy"
              ? ""
              : " (unhealthy)"
            : status.kind === "absent"
              ? " (no health document)"
              : status.kind === "unreadable"
                ? " (unreadable health document)"
                : ` (${status.why})`
        const service = {
          running,
          health,
          ...(running === false ? { start: START_SERVICE_COMMAND } : {}),
          ...(running === null || (status.kind === "stopped" && !status.graceful)
            ? { check: CHECK_SERVICE_COMMAND }
            : {}),
        }
        const line =
          running === true
            ? `${SERVICE} service is running${healthDetail}`
            : running === false
              ? `${SERVICE} service is stopped${healthDetail}; run ${START_SERVICE_COMMAND}`
              : `${SERVICE} service status is unknown${healthDetail}; inspect with ${CHECK_SERVICE_COMMAND}; if stopped run ${START_SERVICE_COMMAND}`
        emit(io, options.json, { ...pause, service }, `${pauseLine(pause)}; ${line}`)
      }
      try {
        const eventStore = createEventStore(repo, config.target.remote, selection, git.backend)
        const current = await readEventOps(eventStore, git, config.target.branch, captured.oid)
        const standing = current.stop
        if (request.command === "pause" && standing !== undefined) {
          throw new QueuePaused(standing, config.target.remote, config.target.branch)
        }
        if (request.command === "resume" && standing === undefined) throw new QueueNotPaused()
        const at = new Date()
        const reason = request.command === "pause" ? request.reason : (request.reason ?? "pause lifted")
        const id = await writeQueueEvent(
          eventStore,
          config.target.branch,
          request.command === "pause"
            ? { type: "paused", reason, by: request.by, at, cause: request.cause ?? "operator" }
            : { type: "resumed", reason, by: request.by, at },
        )
        const written: PauseRecord = {
          kind: request.command === "pause" ? "paused" : "resumed",
          sha: id,
          at,
          reason,
          by: request.by,
          cause: request.command === "pause" ? (request.cause ?? "operator") : "operator",
        }
        await emitPauseResult(written)
        return 0
      } catch (error) {
        if (error instanceof QueuePaused || error instanceof QueueNotPaused) {
          io.stderr(
            `yrd: ${error instanceof QueuePaused ? `${pauseLine(error.pause)}; ${await stopGuidance(error.pause)}` : error.message}\n`,
          )
          return 1
        }
        // Exhaustion is this caller's decision (28805): a persistent GitHub 5xx on
        // the queue-event publish is ambiguous, not a judgement. Fail loud, naming
        // the ambiguity, so the operator reads the standing state before retrying.
        const exhausted = transientPush5xxOf(error)
        if (exhausted !== undefined) {
          const queue = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
          const inspect = formatQueueCommand(io, queue, ["queue", "list", "--json"])
          io.stderr(
            `yrd: GitHub returned ${exhausted.line} on the ${request.command} of ${targetLabel}; ` +
              `it may or may not have been recorded. Read the standing pause state (${inspect}) before retrying.\n`,
          )
          return 1
        }
        throw error
      }
    }
    case "override": {
      const eventOps = await readEventOps(eventStore, git, config.target.branch, captured.oid)
      const now = Date.now()
      if (request.action === "list") {
        const table = eventOps.overrides
        emit(
          io,
          options.json,
          { overrides: overrideFacts(table, now), record: table.sha ?? null },
          table.entries.length === 0
            ? `no merge-check overrides on ${targetLabel}`
            : table.entries.map((entry) => overrideLine(entry, now)).join("\n"),
        )
        return 0
      }
      try {
        // The declared merge checks, read from the FETCHED target's `.yrd.yml`
        // (captured above), never a local clone's copy.
        const declaredMerge = config.checks
          .filter((spec) => (spec.on ?? ["merge"]).includes("merge"))
          .map((spec) => spec.name)
        const actor = { by: request.by, verified: request.verified }
        const write =
          request.action === "off"
            ? ({
                actor,
                check: request.check ?? "",
                kind: "off",
                reason: request.reason ?? "",
                until: parseUntil(request.until ?? "", now),
              } as const)
            : ({ actor, check: request.check ?? "", kind: "clear", reason: request.reason ?? "" } as const)
        const written = await writeQueueOverride(eventStore, config.target.branch, write, declaredMerge, new Date(now))
        try {
          wakeQueue(workdir)
        } catch (cause) {
          const why = cause instanceof Error ? cause.message : String(cause)
          io.stderr(
            `yrd: override ${request.check ?? ""} stands but the queue at ${workdir} could not be woken: ${why}; a later wake runs it\n`,
          )
        }
        const standing = written.record.entries.find((entry) => entry.check === request.check)
        // The page is the override's side effect, never its condition (@cto
        // ccd8dfa8): a notifier that fails is said on stderr and journaled, and
        // the override it was telling about stands.
        // A clear's notice names the entry it ended, told by whoever ended it,
        // why, and the clear record itself.
        const noticed =
          standing ??
          (written.replaced === undefined
            ? undefined
            : {
                ...written.replaced,
                by: request.by,
                reason: request.reason ?? "",
                record: written.record.sha ?? written.replaced.record,
                verified: request.verified,
              })
        if (noticed === undefined) {
          throw new Error(
            `override write for '${request.check ?? ""}' returned neither a standing nor a cleared entry (record ${String(written.record.sha)})`,
          )
        }
        const told = await tellOverride(
          {
            config,
            git,
            repo,
            targetSha: captured.oid,
            workdir,
            tempRoot,
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.populateReference === undefined ? {} : { populateReference: options.populateReference }),
          },
          written.kind === "clear" ? "clear" : written.kind === "replaced" ? "replace" : "set",
          noticed,
          io,
        )
        const replaced = written.replaced === undefined ? "" : `; replaces ${overrideLine(written.replaced, now)}`
        emit(
          io,
          options.json,
          {
            kind: written.kind,
            told,
            overrides: overrideFacts(written.record, now),
            record: written.record.sha ?? null,
            ...(written.replaced === undefined ? {} : { replaces: written.replaced.record }),
          },
          standing === undefined
            ? declaredMerge.includes(request.check ?? "")
              ? `merge check ${request.check ?? ""} back on for ${targetLabel} (record ${String(written.record.sha).slice(0, 12)})`
              : `merge check ${request.check ?? ""} override cleared for ${targetLabel}; check is no longer declared (record ${String(written.record.sha).slice(0, 12)})`
            : `${overrideLine(standing, now)} on ${targetLabel} (record ${String(written.record.sha).slice(0, 12)})${replaced}`,
        )
        return 0
      } catch (error) {
        if (error instanceof OverrideRefused) {
          io.stderr(`yrd: ${error.message}\n`)
          return 1
        }
        throw error
      }
    }
    case "withdraw": {
      const trackingRepo = repositoryHere(io.cwd)
      const waiting = settleWaitingSubmit(
        workdir,
        config.target.branch,
        request.branch,
        `withdrawn by ${request.by} before the queue read it`,
        new Date().toISOString(),
      )
      if (waiting !== undefined) {
        io.stderr(`yrd: settled waiting submit request ${waiting} for ${request.branch}: withdrawn before the queue read it\n`)
      }
      try {
        const taken = await withdraw(git, config.target.remote, {
          branch: request.branch,
          by: request.by,
          target: config.target,
          ...(trackingRepo === undefined ? {} : { trackingRepo }),
          protections: async (tip, issue) =>
            (await readBranchProtections(io, { repo, branch: request.branch, tip, issue })).protections,
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.recipient === undefined ? {} : { recipient: request.recipient }),
          onCancelled: (branch, head) => {
            try {
              markWithdrawn(workdir, config.target.branch, branch, head, new Date().toISOString())
            } catch (cause) {
              io.stderr(`yrd: ${branch}: withdrawn, but a running check of it was not told to stop: ${String(cause)}\n`)
            }
          },
        })
        for (const one of taken.withdrawn) {
          if (one.retirementError !== undefined) io.stderr(`yrd: ${one.retirementError}\n`)
        }
        emit(
          io,
          options.json,
          taken,
          taken.withdrawn
            .map(
              (one) =>
                `withdrew ${changeName({ branch: one.branch, head: one.head })} from ${taken.queue}` +
                ` (record ${one.record.slice(0, 12)}); remote branch ${one.remoteRemoved ? "removed" : "not proven removed"}` +
                (one.recovery === undefined ? "" : `; recover locally: ${one.recovery}`),
            )
            .join("\n"),
        )
        const retired = taken.withdrawn.filter((one) => one.remoteRemoved).map((one) => one.branch)
        if (retired.length > 0) {
          let log: ReturnType<typeof openLog> | undefined
          try {
            log = openLog(join(workdir, "logs"))
            log.write({ kind: "run", command: "withdraw", config: config.blob, target: targetLabel })
            log.write({ kind: "queue", queue: `${eventStore.remote}#${config.target.branch}` })
            const authorRepo = repositoryHere(io.cwd) ?? repo
            const authorGit = gitIn(authorRepo, undefined, selection, { env })
            const target = await readRemoteCommit(authorGit, config.target.remote, `refs/heads/${config.target.branch}`)
            if (target === undefined) throw new Error(`${targetLabel}: published main custody is missing`)
            await cleanupEnvironments({
              repo,
              git,
              config,
              workdir,
              outcome: { run: log.id, log: log.path, merged: [], target },
              withdrawn: retired,
              io,
              env,
              selection,
              // No onEnvironmentClosed here: the withdrawn path returns before
              // the sweep and the request consumer (env-cleanup.ts), so a
              // callback would never run — and a withdrawn close is the
              // author's own act, not a retirement to announce (29720).
            })
            for (const branch of retired) {
              if ((await refAt(authorGit, `refs/heads/${branch}`)) === undefined) {
                log.write({ kind: "observation", scope: "local-branch-retirement", branch, result: "already-absent" })
                continue
              }
              const change = await readStatus(eventStore, config.target.branch, branch)
              const result = await retireMergedRootAuthor({
                repo: authorRepo,
                git: authorGit,
                actor: request.by,
                branch,
                change,
                base: target,
                target,
                io,
                log,
                store: eventStore,
                queue: config.target.branch,
              })
              if (result.outcome !== "removed") {
                io.stderr(
                  `yrd: ${branch}: withdrawn local author ${result.outcome}: ${result.detail ?? result.reason}\n`,
                )
              }
            }
          } catch (cause) {
            io.stderr(
              `yrd: ${taken.branch}: withdrawal completed; environment retirement incomplete: ${String(cause)}\n`,
            )
            return 0
          } finally {
            try {
              log?.finish()
            } catch (cause) {
              io.stderr(
                `yrd: ${taken.branch}: withdrawal completed; retirement journal could not finish: ${String(cause)}\n`,
              )
              return 0
            }
          }
        }
        return 0
      } catch (error) {
        if (error instanceof NothingToWithdraw && waiting !== undefined) {
          emit(
            io,
            options.json,
            { branch: request.branch, queue: config.target.branch, withdrawn: [], settledRequests: [{ branch: request.branch, request: waiting }] },
            `settled submit request ${waiting} for ${request.branch}; no queued change`,
          )
          return 0
        }
        if (error instanceof NothingToWithdraw) {
          const remedy =
            error.ended === true
              ? `; retire it with: ${formatQueueCommand(io, formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote))), ["drop", request.branch, "--retire", "--tip", "<observed-full-oid>", "--reason", "<why>"])}`
              : ""
          const importing = submitRequestFor(workdir, config.target.branch, request.branch)
          const busy =
            importing !== undefined && basename(dirname(importing.file)) === ".processing"
              ? `; the queue is importing submit request ${importing.id}: withdraw again once it shows in the queue`
              : ""
          io.stderr(`yrd: ${error.message}${remedy}${busy}\n`)
          return 1
        }
        throw error
      }
    }
    case "archive": {
      const result = await archiveQueue(
        createEventStore(repo, config.target.remote, selection, git.backend),
        config.target.branch,
        {
          dryRun: request.dryRun,
          by: request.by,
          at: new Date(),
          minAgeDays: request.minAgeDays,
          state: request.state,
          limit: request.limit,
        },
      )
      emit(
        io,
        options.json === true,
        result,
        `${result.queue}: examined ${result.examined} hot histories; protected ${result.protected}, recent ${result.recent}; ${result.eligible} eligible before cap; ${request.dryRun ? "would archive" : "archived"} ${request.dryRun ? result.candidates.length : result.archived.length}\n` +
          `bounds: age >= ${result.bounds.minAgeDays} days; states ${result.bounds.states.join(", ")}; limit ${result.bounds.limit ?? "unbounded"}\n` +
          result.candidates
            .map((row) => `${row.ref}@${row.tip} ${row.state} age ${row.ageMs}ms -> ${row.coldRef}`)
            .join("\n"),
      )
      return 0
    }
    case "sweep-candidates": {
      const remote = request.remote ?? config.target.remote
      let activeShas: Set<string>
      try {
        activeShas = new Set<string>()
        const events = await readEventQueueWithChanges(
          createEventStore(repo, remote, selection, git.backend),
          config.target.branch,
        )
        for (const [_, history] of events.histories) {
          if (
            history.state.status !== "merged" &&
            history.state.status !== "failed" &&
            history.state.status !== "cancelled"
          ) {
            if (history.state.commit !== undefined) activeShas.add(history.state.commit)
            if (history.state.candidate !== undefined) activeShas.add(history.state.candidate)
          }
        }
      } catch (error) {
        io.stderr(
          `yrd: sweep refused: could not inspect active queue changes: ${error instanceof Error ? error.message : String(error)}\n`,
        )
        return 1
      }
      const result = await sweepCandidateRefs(git, {
        repo,
        remote,
        dryRun: request.dryRun,
        batchSize: request.batchSize,
        activeShas,
      })
      emit(
        io,
        options.json,
        result,
        request.dryRun
          ? `scanned ${result.scanned} candidate refs (${result.live} active, ${result.reclaimable} reclaimable; dry run)`
          : `scanned ${result.scanned} candidate refs: deleted ${result.deleted.length} (${result.live} active, ${result.failed.length} failed)`,
      )
      return result.failed.length > 0 ? 1 : 0
    }
    case "submit": {
      if (request.prepare === true && request.dryRun === true) {
        throw new Error("--prepare writes permanent child refs and cannot be combined with --dry-run")
      }
      if (request.prepare === true && request.pins !== undefined) {
        throw new Error("--prepare cannot be combined with --gitlink; prepare an existing authored branch")
      }
      assertPlainEventQueueConfig(config, "submit")
      const sameIssue = issueComparer({
        projectRoot: repo,
        cwd: repo,
        ...(env === undefined ? {} : { env }),
        stderr: (text) => io.stderr(text),
      })
      if (request.pins !== undefined) {
        if (request.branch !== undefined) throw new Error("--gitlink does not take a branch operand")
        if (request.issue === undefined) throw new Error("--gitlink needs --issue <id>")
        if (options.populateReference !== true) throw new Error("--gitlink needs the queue-owned clone")
        const canonicalIssue = request.issue
        let prepared: PreparedPinCarrier
        try {
          prepared = await preparePinCarrier({
            git,
            repo,
            target: config.target,
            issue: canonicalIssue,
            pins: request.pins,
            env: env ?? process.env,
            reportGitAuthCure: io.reportGitAuthCure,
          })
        } catch (error) {
          if (!(error instanceof PinCarrierConflict)) throw error
          const queue = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
          const inspection = (() => {
            const holderKind = error.holderKind
            switch (holderKind) {
              case "change":
                return formatQueueCommand(io, queue, ["queue", "show", error.branch])
              case "branch":
                return `git -C ${shellQuote(repo)} ls-remote ${shellQuote(config.target.remote)} ${shellQuote(`refs/heads/${error.branch}`)}`
            }
            const unreachable: never = holderKind
            throw new Error(`pin carrier ${error.branch}: unknown holder kind ${String(unreachable)}`)
          })()
          io.stderr(`yrd: ${error.message}; inspect: ${inspection}\n`)
          return 2
        }
        const submission = {
          branch: prepared.branch,
          submitter: request.submitter,
          submitterProvenance: request.eventSubmitter,
          ...(request.ctoVerdict === undefined ? {} : { ctoVerdict: request.ctoVerdict }),
          target: config.target,
          expectedTargetHead: captured.oid,
          ...(fetchedQueue === undefined ? {} : { fetchedQueueRefs: fetchedQueue }),
          issue: canonicalIssue,
          sameIssue,
          admit,
        }
        if (request.dryRun === true) {
          const inspected = await withRemoteSeam("inspectSubmitAtHead", () =>
            inspectSubmitAtHead(git, config.target.remote, submission, prepared.head),
          )
          emit(
            io,
            options.json,
            {
              branch: prepared.branch,
              head: prepared.head,
              targetHead: prepared.targetHead,
              dryRun: true,
              verifying: inspected.verifying,
              admission: inspected.admission,
              freshness: freshnessLine(inspected.targetHead),
              stopped: stopFact(inspected.stop),
            },
            `would open ${changeName({ branch: prepared.branch, head: prepared.head })} on ${targetName(config.target)}; nothing was pushed; ${freshnessLine(inspected.targetHead)}` +
              formatDryRunGitlinks(
                inspected.verifying.state === "verified" ? inspected.verifying.gitlinks : undefined,
              ) +
              formatDryRunExcluded(inspected.verifying.state === "verified" ? inspected.verifying : undefined),
          )
          await echoStop(inspected.stop)
          echoAdmission(inspected.admission, true)
          return 0
        }
        await git(["update-ref", `refs/heads/${prepared.branch}`, prepared.head, "0".repeat(prepared.head.length)])
        const removeCarrierRef = async (): Promise<void> => {
          try {
            // Delete only the exact head we created; another cleanup may have removed it already.
            await git(["update-ref", "-d", `refs/heads/${prepared.branch}`, prepared.head])
          } catch (cleanup) {
            if ((await refAt(git, `refs/heads/${prepared.branch}`)) !== undefined) throw cleanup
          }
        }
        let submitted
        try {
          submitted = await submitWithInspection(git, config.target.remote, submission)
        } catch (cause) {
          try {
            await removeCarrierRef()
          } catch (cleanup) {
            throw new Error(
              `${prepared.branch}: submit refused: ${String(cause)}; generated carrier could not be removed: ${String(cleanup)}`,
              { cause },
            )
          }
          throw cause
        }
        try {
          // The carrier was pushed to the remote; remove the temporary local ref from
          // the queue clone so subsequent submissions or re-cuts do not collide on it.
          await removeCarrierRef()
        } catch (cleanup) {
          io.stderr(
            `${prepared.branch}: submitted successfully; local carrier ref cleanup failed (remaining ref preserved): ${String(cleanup)}\n`,
          )
        }
        await notifyAdmissionWarning(submitted, request.submitter)
        const { stop: acceptedUnder, ...accepted } = submitted
        await launchSubmitEvent({
          io,
          git,
          repo,
          workdir,
          env,
          targetRemote: config.target.remote,
          targetBranch: config.target.branch,
          submitted,
        })
        emit(
          io,
          options.json,
          { ...accepted, stopped: stopFact(acceptedUnder), ...issueOutput(io, prepared.branch, submitted.issue) },
          `${submitted.retry ? "retried" : "submitted"} ${prepared.branch} at ${submitted.head.slice(0, 12)} to ${targetName(config.target)}; ${freshnessLine(submitted.targetHead)}` +
            submitted.published
              .map((row) => `\n${row.state} ${row.path}@${row.sha.slice(0, 12)} at ${row.remote} ${row.ref}`)
              .join(""),
        )
        await echoStop(acceptedUnder)
        echoAdmission(submitted.admission)
        echoRevertWarning(submitted)
        echoComponentAuthors(submitted.published)
        return 0
      }
      const branch = request.branch ?? (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim()
      const submission = {
        branch,
        submitter: request.submitter,
        submitterProvenance: request.eventSubmitter,
        ...(request.ctoVerdict === undefined ? {} : { ctoVerdict: request.ctoVerdict }),
        target: config.target,
        expectedTargetHead: captured.oid,
        ...(fetchedQueue === undefined ? {} : { fetchedQueueRefs: fetchedQueue }),
        ...(request.issue === undefined ? {} : { issue: request.issue }),
        sameIssue,
        admit,
        preSubmit: preSubmitFor(captured),
      }
      // Operator and stuck stops accept submits (the andon, operator 2026-09-16).
      // A maintenance stop refuses in the shared inspection before this echo.
      if (request.prepare === true) {
        const prepared = await prepareSubmit(git, config.target.remote, submission)
        const { head, targetHead, base, published, admission, stop, issue } = prepared
        emit(
          io,
          options.json,
          {
            branch,
            head,
            targetHead,
            base,
            published,
            admission,
            stopped: stopFact(stop),
            ...issueOutput(io, branch, issue),
          },
          `prepared ${branch} at ${head}; inspected base ${base} against ${targetHead}; ${published.length} child retention receipts` +
            published.map((row) => `\n${row.state} ${row.path}@${row.sha} at ${row.remote} ${row.ref}`).join(""),
        )
        await echoStop(stop)
        echoComponentAuthors(published)
        if (admission.kind === "warn" || admission.kind === "cannot-judge") {
          io.stderr(
            `preparation target policy ${admission.kind === "warn" ? "warning" : "could not judge"} (recorded guidance): ${admission.reason}\n`,
          )
        }
        return 0
      }
      if (request.dryRun === true) {
        const inspected = await inspectSubmit(git, config.target.remote, submission)
        const { head, targetHead, verifying } = inspected
        const issue = inspected.issue
        emit(
          io,
          options.json,
          {
            change: changeName({ branch, head }),
            dryRun: true,
            verifying,
            admission: inspected.admission,
            submitter: request.submitter,
            target: targetName(config.target),
            targetHead,
            freshness: freshnessLine(targetHead),
            stopped: stopFact(inspected.stop),
            ...issueOutput(io, branch, issue),
          },
          `would open ${changeName({ branch, head })} on ${targetName(config.target)} for ${request.submitter}` +
            `${issue === undefined ? "" : ` (issue ${issue.issue})`}; nothing was pushed; ${freshnessLine(targetHead)}` +
            formatDryRunGitlinks(verifying.state === "verified" ? verifying.gitlinks : undefined) +
            formatDryRunExcluded(verifying.state === "verified" ? verifying : undefined),
        )
        await echoStop(inspected.stop)
        echoAdmission(inspected.admission, true)
        return 0
      }
      const submitted = await submitWithInspection(git, config.target.remote, submission)
      await notifyAdmissionWarning(submitted, request.submitter)
      await launchSubmitEvent({
        io,
        git,
        repo,
        workdir,
        env,
        targetRemote: config.target.remote,
        targetBranch: config.target.branch,
        submitted,
      })
      const { stop: acceptedUnder, ...accepted } = submitted
      emit(
        io,
        options.json,
        { ...accepted, stopped: stopFact(acceptedUnder), ...issueOutput(io, branch, submitted.issue) },
        `${submitted.retry ? "retried" : "submitted"} ${branch} at ${submitted.head.slice(0, 12)} to ${targetName(config.target)}; ${freshnessLine(submitted.targetHead)}` +
          // 24454: a moved gitlink's commit went to its submodule remote first; say where.
          submitted.published
            .map((row) => `\n${row.state} ${row.path}@${row.sha.slice(0, 12)} at ${row.remote} ${row.ref}`)
            .join(""),
      )
      await echoStop(acceptedUnder)
      echoAdmission(submitted.admission)
      echoRevertWarning(submitted)
      echoComponentAuthors(submitted.published)
      return 0
    }
    case "run": {
      if (request.tier === "long") {
        let worstExitCode: YrdCliExitCode = 0
        for (;;) {
          const ran = await lockedRound({ tier: request.tier })
          if (typeof ran === "number") return ran
          if ("kind" in ran) return 2
          await sayHeldRun(ran.outcome)
          const exitCode = ran.outcome.exitCode
          if (exitCode > worstExitCode) worstExitCode = exitCode
          if (exitCode === 2) return 2
          if (ran.outcome.merged.length === 0 && ran.outcome.failed.length === 0) break
        }
        return worstExitCode
      }
      // One round, exactly `up`'s own (0 pass, 1 fail, 2 stuck): `outcome.exitCode`
      // already carries that ladder, so forwarding it verbatim is the whole of
      // the contract — a round a stuck change stopped, doing no other work,
      // ends 2 here (run.ts's on-submit and on-merge steps set `exitCode: 2`
      // the moment anything comes back stuck, never 0). A run that could not
      // even judge answers 2 from the locked round, that same stuck, already
      // said by `stuck()` above (@i/10-yrd/24141 AC1).
      const ran = await lockedRound()
      if (typeof ran === "number") return ran
      if (!("kind" in ran)) await sayHeldRun(ran.outcome)
      return "kind" in ran ? 2 : ran.outcome.exitCode
    }
    case "merge": {
      // `yrd merge <branch>`: the branch's change merged NOW, ahead of the line
      // and on a stopped line too, in a foreground round that judges and merges
      // that change and no other (ADR-0015 decision 5).
      //
      // A change already open is merged on its standing, preserving a checked
      // verdict. A merged change is an answer: exit 0, nothing written and no
      // round run. A local draft must enter through the local submit request;
      // merge never publishes from the author's checkout.
      let { branch } = request
      let standing: { change: Change; reading: { state: Row["state"] }; landing?: string } | undefined
      const reading = await readEventListing(git, config, repo, workdir, captured.oid, eventStore, {
        all: true,
        onIssueDiagnosticsUnavailable: (message) => io.stderr("yrd: " + message + "\n"),
      })
      // `yrd submit` answers "request <id>"; handed that id, merge reads the branch the request names (hh 43062).
      if (!reading.changes.has(branch) && !reading.all.some((candidate) => candidate.branch === branch)) {
        const named = submitIntentById(workdir, branch)?.branch
        if (named !== undefined) {
          io.stderr(`yrd: request ${branch} names ${named}; merging ${named}\n`)
          branch = named
        }
      }
      const author =
        request.author === undefined
          ? undefined
          : gitIn(request.author.repo, undefined, request.author.selection, { env: options.env })
      const local = author === undefined ? undefined : await refAt(author, `refs/heads/${branch}`)
      const selected = reading.changes.get(branch)
      const row = reading.all.find((candidate) => candidate.branch === branch)
      const head = selected?.commit ?? row?.head
      const standingState = selected?.status ?? row?.state
      if (head !== undefined && standingState !== undefined) {
        const landing = standingState === "merged" ? (selected?.merge ?? row?.merge) : undefined
        if (local === undefined ? inLineState(standingState) || standingState === "merged" : head === local) {
          standing = { change: { branch, head }, reading: { state: standingState }, landing }
        }
      }
      if (standing?.reading.state === "merged") {
        emit(
          io,
          options.json,
          {
            branch,
            change: changeName(standing.change),
            exitCode: 0,
            state: "merged",
            ...(standing.landing === undefined ? {} : { landing: standing.landing }),
          },
          `${changeName(standing.change)} is already merged into ${targetName(config.target)}; nothing to merge`,
        )
        return 0
      }
      let change: Change
      if (standing !== undefined && inLineState(standing.reading.state)) {
        change = { branch, head: standing.change.head }
      } else {
        const queue = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
        io.stderr(
          `yrd: merge needs ${branch}${local === undefined ? "" : ` at ${local}`} admitted on ${targetName(config.target)}; ` +
            `run yrd submit ${shellQuote(branch)} --queue ${shellQuote(queue)} from its author checkout, then merge after the queue admits the local request\n`,
        )
        return 2
      }

      const merging = await lockedRound({ only: change, noCheck: request.noCheck })
      if (typeof merging === "number" || "kind" in merging) return 2
      let after = await readChangeNow(change)
      // A stopped line waits on a stuck change, and a change merged past it may
      // be the repair it waited for: its head is judged once more, in a round
      // of its own under a fresh declaration. Its verdict is its own; this
      // command's exit stays the named change's.
      const waitsOn = after.stop?.cause === "stuck" ? after.stop.change : undefined
      if (after.entry.reading.state === "merged" && waitsOn !== undefined && waitsOn.branch !== branch) {
        await lockedRound({ only: waitsOn })
        after = await readChangeNow(change)
      }

      // A stop that still stands is said, with the command that merges what it
      // waits on: the named change's exit never hides a stopped line.
      if (after.stop !== undefined) {
        io.stderr(`yrd: the line is still stopped — ${pauseLine(after.stop)}; ` + `${await stopGuidance(after.stop)}\n`)
      }
      const state = after.entry.reading.state
      const ending = endingCode([state])
      const landing = after.landing
      // hh #43242: the close pass after this command's own result can run for minutes, and a stop inside it must not
      // leave `queue list` reading this change as it stood before the round (a merge as queued). The service's tick is
      // the store's only other refresher, and a stopped line has none.
      await refreshStatusStore(config.target)
      const said = `${changeName(change)} ${state}${state === "merged" && landing !== undefined ? ` at ${landing.slice(0, 12)}` : ""}${request.noCheck === true ? " (checks skipped: --no-check)" : ""}`
      // hh #43242: under --json the result is on stdout, so stderr, the stream a watcher of a long merge reads, names
      // the change's own ending once, environment or none; the plain form already prints this line.
      if (options.json === true) io.stderr(`yrd: ${said}\n`)
      emit(
        io,
        options.json,
        {
          branch,
          change: changeName(change),
          exitCode: ending ?? 2,
          state,
          stopped: stopFact(after.stop),
          ...(landing === undefined ? {} : { landing }),
          ...(request.noCheck === true ? { noCheck: true } : {}),
        },
        said,
      )
      if (ending !== undefined) return ending
      // Still in line: checked and not merged, or never reached. Exit 2 and no
      // retry, naming why and the command that tries again.
      io.stderr(
        `yrd: ${changeName(change)} is still in line, ${state}: ${notMerged(merging.outcome, change)}; ` +
          `it keeps its place and the queue merges it in turn, or run ${formatQueueCommand(io, formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote))), ["merge", branch])} again\n`,
      )
      return 2
    }
    case "drain-notify": {
      const requeue = request.requeueFailed === undefined ? undefined : requeueFailedNotifies(workdir)
      if (requeue !== undefined) {
        // Say both halves: what went back in line, and what was left alone (delivered, already queued, or refused by
        // its entry), so a reader can see a second run before the drain spent nothing.
        io.stderr(
          `yrd: re-queued ${String(requeue.requeued)} failed notice row(s), one more delivery round each; ` +
            `skipped ${String(requeue.delivered + requeue.queued + requeue.refused)} (${String(requeue.delivered)} already delivered, ` +
            `${String(requeue.queued)} already queued, ${String(requeue.refused)} refused): ${request.requeueFailed}\n`,
        )
      }
      const summary = await drainPendingNotifies(
        {
          ...outsideRoundOf({
            config,
            git,
            repo,
            targetSha: captured.oid,
            workdir,
            tempRoot,
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.populateReference === undefined ? {} : { populateReference: options.populateReference }),
          }),
          reportGitAuthCure: io.reportGitAuthCure,
        },
        // The receipt the round used to write inline is caught up here, from the journal row the drain settled. The
        // sweep that started this drain names its time, so the drain's sweep row times the launch (42724).
        {
          record: (row) => recordNotifyReceipt(eventStore, config.target.branch, row),
          ...drainSweptAt(options.env ?? process.env),
        },
      )
      if (summary === undefined) {
        io.stderr("yrd: another notify drain holds the lock; this sweep leaves the queued rows to it\n")
        return 3
      }
      if (summary.firstFailure !== undefined) {
        const address = formatStoredQueueAddress(queueName(config.target, await remoteUrl(git, config.target.remote)))
        io.stderr(
          `WARN yrd notify drain: ${address}: ${String(summary.failed)} notice deliver${summary.failed === 1 ? "y" : "ies"} failed this drain; ` +
            `first: ${summary.firstFailure.entry} ${summary.firstFailure.ending} (${summary.firstFailure.branch}): ` +
            `${summary.firstFailure.reason.replace(/\s+/gu, " ").trim()}. Retry terminal rows once with yrd queue drain-notify --queue ${shellQuote(address)} --requeue-failed '<reason>'\n`,
        )
      }
      if (summary.unrecorded > 0) {
        io.stderr(
          `yrd: ${String(summary.unrecorded)} notice receipt(s) could not be recorded on their branch chain; each ` +
            `delivery stands and ${notifyDrainLogPath(workdir)} names each missing receipt by ending, entry and reason\n`,
        )
      }
      if (options.json === true) {
        io.stdout(`${JSON.stringify(summary)}\n`)
      } else {
        io.stdout(
          `drained ${String(summary.delivered)} delivered, ${String(summary.failed)} failed, ` +
            `${String(summary.left)} left, ${String(summary.unrecorded)} unrecorded ` +
            `(journal ${String(summary.journalBytes)} bytes)\n`,
        )
      }
      // A missing receipt is a loud outcome, not a quiet zero (#41244 review): the rows above name it and so does
      // the exit, so a caller that only reads the status still sees it.
      return summary.unrecorded > 0 ? 1 : 0
    }
    case "up": {
      // The service: the same round on a loop, what hab runs. A STUCK CHANGE
      // STOPS THE LINE and the service stays up holding it (the andon, operator
      // 2026-09-16): the round that stuck pauses the queue naming the change,
      // every later round stops at that pause and judges nothing, and the
      // health document pages until an act lifts it — the change withdrawn or
      // merged, or `yrd queue resume`. No timer resumes it. Its ONE permanent
      // exit, 2, is for what no round can hold the line on: the target's
      // declaration can no longer be read or is no longer there at all, the
      // runtime gitlink is absent, or a round could not even read its queue and
      // so has no change to stop on. Everything else it does on purpose — an
      // explicit AbortSignal stop request or a gitlink moving under it — exits 0,
      // which is on Hab's relaunch allowlist. A process signal bypasses this
      // return path and stays terminal under the service's `restart: "on-codes"`
      // declaration.
      const interval = (request.intervalSeconds ?? 15) * 1000
      // hh #40243: when each declared outbox was last handed over, so a full one is told once a minute, not every tick.
      const outboxTold = new Map<string, number>()
      // The declaration the last round read; the outbox look after it uses that round's `notify:`.
      let roundConfig: QueueConfig | undefined
      // Read through a call each time: the signal flips while the loop runs.
      const stopped = (): boolean => request.stop?.aborted === true || postMergeStop.signal.aborted
      // The supervisor declares the tree its NEXT launch will load. An absent
      // declaration preserves the mutable-checkout contract of 24515; a
      // present but unreadable declaration never falls back to that checkout.
      const relaunchSource = (options.env ?? process.env).YRD_RELAUNCH_SOURCE
      const readRelaunchSource = (): Readonly<{ resolved?: string; error?: string }> => {
        if (relaunchSource === undefined) return {}
        if (!isAbsolute(relaunchSource)) {
          return { error: "YRD_RELAUNCH_SOURCE must be a nonempty absolute path" }
        }
        try {
          const resolved = realpathSync(relaunchSource)
          if (!statSync(resolved).isDirectory()) return { error: `${resolved} is not a directory` }
          return { resolved }
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) }
        }
      }
      if (relaunchSource !== undefined) {
        const source = readRelaunchSource()
        if (source.error !== undefined) {
          const message = `yrd: relaunch source ${JSON.stringify(relaunchSource)} cannot be read at start: ${source.error}; rounds continue, but a pin move will wait and page until the source is readable`
          log?.warn?.(message)
          io.stderr(`${message}\n`)
        }
      }
      /** This process, as the supervisor identifies the writer of the document (24523 D2). */
      const writer: HealthWriter = {
        command: process.argv.join(" "),
        pid: process.pid,
        // The runtime's own start, so nothing here reads /proc: the supervisor
        // owns that reader and checks this against it.
        startedAt:
          request.startedAt !== undefined
            ? typeof request.startedAt === "string"
              ? request.startedAt
              : request.startedAt.toISOString()
            : new Date(performance.timeOrigin).toISOString(),
      }
      const heartbeat = {
        graceMs: request.heartbeatGraceMs ?? HEARTBEAT_GRACE_MS,
        intervalMs: request.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
      }
      /** The last document written, which every heartbeat restates with its clocks and the line's flow re-judged. */
      let stated: QueueHealthDocument | undefined
      const withNotices = noticeHealth(workdir)
      let publicationStatus = "unpublished: the runner has not attempted its remote claim"
      /**
       * THE LINE'S FLOW (25669), as the loop last knew it: read off each round's
       * outcome, marked open while a round runs, and judged against the declared
       * threshold on every write, the heartbeat's included. One home for the fact:
       * `queue list`, the watch and its runner line read it from the document.
       *
       * The port of the old core's flow instrument (08-10
       * queueProgressAuditFindings, 08-30 queue-liveness-wedged), deleted with that
       * core on 09-03 in b5b468037c; on 09-24 a line stood still for over an hour
       * while this document read healthy.
       */
      // Undefined until a round has READ the line: a count nobody took is not
      // zero waiting, and a legacy-format round reads none, so it states none.
      let flow: LineFlow | undefined
      let readFailure: Readonly<{ ref: string; error: string; count: number }> | undefined
      let chainPressure: Awaited<ReturnType<typeof readEventQueue>>["writePressure"]
      const setChainPressure = (pressure: typeof chainPressure): void => {
        if (chainPressure === undefined && pressure !== undefined) {
          log?.warn?.(
            `queue event chain has ${pressure.count}/${pressure.limit} events; remaining limit reaches its cap around ${pressure.projectedCrossing ?? "an unknown date (no growth in the last 48 hours)"}`,
          )
        }
        chainPressure = pressure
      }
      let threshold = { declared: config.health.declared, ms: config.health.stallAfterMs }
      // The service runs normal-tier rounds. Keep the runner's published bounds on that same tier.
      const upRoundTier = "normal" as const
      let activeChecks = config.checks
      let activeSetup = config.setup
      let activeTrain = config.train ?? 1
      const flowReading = (): FlowReading | undefined =>
        flow === undefined
          ? undefined
          : {
              flow: {
                ...flow,
                ...(flow.roundOpen === undefined || runnerPhase === undefined
                  ? {}
                  : { roundOpen: { ...flow.roundOpen, phase: runnerPhase } }),
              },
              threshold,
              claim: runnerClaim(),
            }
      /**
       * The open round's phase, from its own journal (25669 row 2), for the next
       * write to state: the heartbeat writes first and never waits on this read.
       * A journal that cannot say is stated with its reason, never left out.
       */
      //
      // THE FIRST ROUND AFTER A START has no flow yet, and it is the round the
      // 09-24 cut-over stood still in for fifty minutes. It journals its own line
      // before any check, and that reading is the flow until the round ends.
      let openedAt: string | undefined
      const notePhase = async (): Promise<void> => {
        const opened = openedAt
        if (opened === undefined) return
        const read = await roundPhase(workdir, new Date(opened))
        // The round ended while the journal was read: what it says is no longer news.
        if (openedAt !== opened) return
        const known =
          flow ??
          (read.line === undefined
            ? undefined
            : {
                waiting: read.line.waiting,
                ...(read.line.oldest === undefined ? {} : { oldestWaiting: read.line.oldest }),
                ...(read.line.lastJudgedAt === undefined ? {} : { lastJudgedAt: read.line.lastJudgedAt }),
              })
        if (known === undefined) return
        flow = { ...known, roundOpen: { startedAt: opened, ...read.open } }
      }
      /**
       * Leave the document where the declared health probe reads it, stamped
       * with this write's instant, its deadline and its writer, and answer with
       * the document as written.
       *
       * Best-effort ON PURPOSE, and this is the one place in this change where
       * that is the right call: a filesystem that cannot take the document must
       * not end the delivery service, which is the exact failure mode being
       * removed. It is not silent — the failure is logged and named — and the
       * probe keeps reading the last document written until that document's own
       * deadline, then reads it overdue, so a document that stopped being
       * written is visible as itself.
       */
      const writeHealth = (document: QueueHealthDocument): QueueHealthDocument => {
        const written = writtenHealthDocument(
          {
            ...document,
            facts: {
              ...document.facts,
              publication: publicationStatus,
              runnerClaim: runnerClaim(),
              ...(runnerPhase === undefined ? {} : { runnerPhase }),
              ...(relaunchSource === undefined
                ? {}
                : { relaunchSource: { declared: relaunchSource, ...readRelaunchSource() } }),
            },
          },
          writer,
          heartbeat,
          new Date(),
        )
        stated = written
        const health = withNotices(written)
        persistHealth(health)
        return health
      }
      /** The one atomic write, shared by the heartbeat's documents and the graceful stop's last one. */
      const persistHealth = (written: QueueHealthDocument): void => {
        try {
          // ONE writer for the document, atomic for the reason stated there; this
          // service and the start failure that has no loop share it.
          writeQueueHealth(workdir, written)
        } catch (error) {
          log?.warn?.(
            `could not write the service health document to ${join(workdir, QUEUE_HEALTH_DOCUMENT)}: ${
              error instanceof Error ? error.message : String(error)
            }; the declared health probe reads the last document written until its deadline, then reads it overdue`,
          )
        }
      }
      const terminalExit = (kind: ServiceExitFact["kind"], detail: string): YrdCliExitCode => {
        const exited = exitedHealthDocument(SERVICE, {
          kind,
          detail,
          exitCode: 2,
          at: new Date().toISOString(),
        })
        stated = exited
        persistHealth(exited)
        return stuck(detail)
      }
      const runnerBeatMs = Math.max(30_000, heartbeat.intervalMs)
      let runnerState: RunnerClaim["state"] = "idle"
      let holding: string | undefined
      let runnerSince = writer.startedAt
      let runnerDeadline: string | undefined
      let runnerPhase: string | undefined
      let roundPlan: Readonly<{ due: string; round: string; candidates: number }> | undefined
      const writerIdentity = processStartIdentity(writer.pid)
      const claimIdentity =
        writerIdentity.boot !== undefined &&
        writerIdentity.pidNamespace !== undefined &&
        writerIdentity.tick !== undefined
          ? { boot: writerIdentity.boot, pidNamespace: writerIdentity.pidNamespace, startTick: writerIdentity.tick }
          : {}
      const runnerClaim = (at: Date = new Date()): RunnerClaim => ({
        host: hostname(),
        pid: writer.pid,
        started: writer.startedAt,
        at: at.toISOString(),
        beatMs: runnerBeatMs,
        state: runnerState,
        ...(holding === undefined ? {} : { holding }),
        since: runnerSince,
        ...(runnerDeadline === undefined ? {} : { deadline: runnerDeadline }),
        ...(roundPlan === undefined ? {} : roundPlan),
        ...claimIdentity,
      })
      const stoppedRunnerClaim = (): RunnerClaim => {
        runnerState = "stopped"
        holding = undefined
        runnerSince = new Date().toISOString()
        runnerDeadline = undefined
        runnerPhase = undefined
        roundPlan = undefined
        return runnerClaim()
      }
      const stopPostMerge = async (): Promise<void> => {
        // Keep the runner claim until post-merge has stopped dispatch and its startup writer has exited.
        postMergeStop.abort()
        await postMerge?.[Symbol.asyncDispose]()
      }
      const publisher = new RunnerPublisher(
        git,
        config.target.remote,
        config.target.branch,
        (status) => {
          const recovering = publicationStatus.startsWith("failed ") || publicationStatus.startsWith("waiting ")
          publicationStatus =
            status.kind === "ok" ? `fresh at ${status.at}` : `${status.kind} ${status.cause} at ${status.at}`
          if (stated !== undefined && (status.kind !== "ok" || recovering)) writeHealth(stated)
        },
        (line) => {
          log?.warn?.(line)
          io.stderr(`yrd: ${line}\n`)
        },
        repo,
        {
          // #42229: the runner-ref pushes run outside every round's journal; this row is how they are counted.
          onPush: (push) =>
            recordRunnerPush(push, publisher.ref, {
              journal: housekeepingFor,
              info: log?.info === undefined ? undefined : (line, fields) => log.info?.(line, fields),
              warn: (line) => {
                log?.warn?.(line)
                io.stderr(`yrd: ${line}\n`)
              },
            }),
        },
      )
      /**
       * #43531: one pin-triggered relaunch takes both the moved-gitlink exit and the supervisor's signal, and the
       * loop's own shutdown takes a third path; each published the same stopped claim. The claim says this process
       * has stopped, so one process writes it once: a written claim settles it, and a failed attempt leaves the next
       * stop path free to try, which is how final cleanup still publishes after a failed immediate write.
       */
      let stoppedClaimWritten = false
      let stoppedClaimAttempt: Promise<boolean> | undefined
      const publishStoppedClaim = async (): Promise<boolean> => {
        for (;;) {
          if (stoppedClaimWritten) return true
          const joined = stoppedClaimAttempt
          if (joined === undefined) break
          const wrote = await joined.catch(() => false)
          if (wrote || stoppedClaimWritten) return wrote
        }
        const claim = stoppedRunnerClaim()
        const attempt = (async () => {
          try {
            await publisher.publish(claim)
            stoppedClaimWritten = publisher.publishedClaim === claim
          } finally {
            stoppedClaimAttempt = undefined
          }
          return stoppedClaimWritten
        })()
        stoppedClaimAttempt = attempt
        return attempt
      }
      const setRunnerState = (
        state: RunnerClaim["state"],
        selected?: string,
        phase?: string,
        since = new Date().toISOString(),
        boundMs?: number,
      ): void => {
        const bounded =
          state === "provisioning" || state === "checking" || state === "merging" || state === "deprovisioning"
        if (
          bounded &&
          (phase === undefined || boundMs === undefined || !Number.isSafeInteger(boundMs) || boundMs <= 0)
        ) {
          throw new Error(`bounded runner ${state} needs a named phase and positive declared bound`)
        }
        if (!bounded && (phase !== undefined || boundMs !== undefined)) {
          throw new Error(`unbounded runner ${state} cannot carry a phase deadline`)
        }
        if (runnerState === state && holding === selected && runnerPhase === phase && runnerSince === since) return
        if (!bounded) roundPlan = undefined
        runnerSince = since
        runnerState = state
        holding = selected
        runnerPhase = phase
        if (bounded) {
          if (boundMs === undefined) throw new Error(`bounded runner ${state} has no declared bound`)
          runnerDeadline = new Date(Date.parse(since) + boundMs).toISOString()
        } else {
          runnerDeadline = undefined
        }
        void publisher.publish(runnerClaim())
        if (bounded && stated !== undefined) writeHealth(lineDocument(lastStop, 0))
      }
      const recordRunnerState = (record: LogRecord): void => {
        if (record.kind === "observation" && record.subject === "line") {
          if (openedAt === undefined) throw new Error("line observation has no open round for its Due plan")
          if (roundPlan !== undefined) throw new Error("round Due plan was already published")
          if (typeof record.waiting !== "number" || !Number.isSafeInteger(record.waiting) || record.waiting < 0) {
            throw new Error(`line observation has invalid Candidates: ${String(record.waiting)}`)
          }
          if (record.waiting > 0) {
            const candidates = Math.min(record.waiting, activeTrain, 4)
            // A red combined check can still require the full serial allowance for every member.
            const checkAllowance = candidates + (candidates > 1 ? 1 : 0)
            roundPlan = {
              round: openedAt,
              due: new Date(
                Date.parse(openedAt) + roundBoundMs(activeChecks, activeSetup, checkAllowance, upRoundTier),
              ).toISOString(),
              candidates,
            }
            void publisher.publish(runnerClaim())
            if (stated !== undefined) writeHealth(lineDocument(lastStop, 0))
          }
          return
        }
        const selected =
          typeof record.branch === "string" && typeof record.head === "string"
            ? `${record.branch}@${record.head}`
            : undefined
        if (record.kind === "check" && record.end === undefined) {
          if (typeof record.name !== "string" || typeof record.start !== "string") {
            throw new Error("check start lacks a name or start instant for its runner deadline")
          }
          const boundMs = (() => {
            const programSetup =
              record.purpose === "program-root-setup"
                ? /^(?:setup-program-target-|setup-program-subject-)(.+)$/u.exec(record.name)?.[1]
                : undefined
            if (record.name === "setup" || record.purpose === "program-root-setup") {
              if (activeSetup === undefined) throw new Error("runner setup has no declaration for its bound")
              if (record.purpose === "program-root-setup" && programSetup === undefined) {
                throw new Error(`runner program-root setup ${record.name} has no declared check name`)
              }
              if (
                programSetup !== undefined &&
                !activeChecks.some((check) => check.name === programSetup && check.programRoot === true)
              ) {
                throw new Error(`runner program-root setup ${record.name} has no declared check`)
              }
              return DEFAULT_CHECK_BOUND_MS
            }
            const spec = activeChecks.find((check) => check.name === record.name)
            if (spec === undefined) throw new Error(`runner check ${record.name} has no declaration for its bound`)
            return effectiveCheckTimeoutMs(spec, upRoundTier)
          })()
          setRunnerState(
            record.name === "setup" || record.purpose === "program-root-setup" ? "provisioning" : "checking",
            selected,
            record.name,
            record.start,
            boundMs,
          )
        } else if (record.kind === "step" && record.end === undefined) {
          if (typeof record.name !== "string" || typeof record.start !== "string") {
            throw new Error("step start lacks a name or start instant for its runner deadline")
          }
          if (!Object.hasOwn(STEP_BOUNDS_MS, record.name)) {
            throw new Error(`runner step ${record.name} has no declared detection bound`)
          }
          const name = record.name as keyof typeof STEP_BOUNDS_MS
          setRunnerState(STEP_STATES[name], selected, name, record.start, STEP_BOUNDS_MS[name])
        }
      }
      const runnerConflictExit = (): YrdCliExitCode | undefined => {
        const conflict = publisher.conflict
        if (conflict === undefined) return undefined
        const cause = conflict.message
        const resolution = `Stop the other live runner named at ${publisher.ref} before restarting this service.`
        io.stderr(`yrd: runner-conflict: ${cause}. ${resolution}\n`)
        const base = lineDocument(lastStop, 0)
        writeHealth({
          ...base,
          state: "unhealthy",
          error: {
            code: "runner-conflict",
            cause,
            resolution: [resolution],
          },
          facts: {
            ...base.facts,
            "runner-conflict": `${conflict.other.host}/${String(conflict.other.pid)} ${conflict.other.started}`,
          },
        })
        return 2
      }
      // WHO STARTED IT AND WHY (25430): the supervisor's start intent when it
      // gave one, else the plain default, as resume's is "pause lifted". Keyed
      // on the verb, so a previous stop's record is never read as this start's.
      const startIntent = readUnitIntent("start", options.env ?? process.env, writer.startedAt)
      const serviceStarted: ServiceIntentFact =
        startIntent.kind === "intent" ? startIntent.fact : { reason: "started", since: writer.startedAt }
      const deployment =
        relaunchSource !== undefined && request.gitlink === undefined && "superproject" in sourceAtLoad
          ? sourceAtLoad.superproject
          : undefined
      const deploymentGit = deployment ? git.at(deployment) : undefined
      // Compare repository identities so a second clone of the same target still follows queue commits.
      const deploymentTarget =
        deploymentGit !== undefined &&
        (await deploymentGit(["remote"])).split("\n").includes("origin") &&
        normalizedRemote(await remoteUrl(deploymentGit, "origin")) !==
          normalizedRemote(await remoteUrl(git, config.target.remote))
      let deploymentSourceOff: RuntimeGitlinkOff | undefined
      const runtimeTarget = async (queueOid: string): Promise<RuntimePinTarget | undefined> => {
        if (!deploymentTarget) return { git, oid: queueOid, label: `captured target ${queueOid}` }
        try {
          const source = readRelaunchSource()
          if (source.resolved === undefined) throw new Error(source.error)
          const sourceGit = git.at(source.resolved)
          const oid = (await sourceGit(["rev-parse", "--verify", "HEAD^{commit}"])).trim()
          deploymentSourceOff = undefined
          return { git: sourceGit, oid, label: `deployment source ${source.resolved} at ${oid}` }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          const why = `cannot read runtime pins from deployment source ${JSON.stringify(relaunchSource)}: ${reason}`
          if (deploymentSourceOff?.why !== why) {
            log?.warn?.(why)
            io.stderr(`yrd: ${why}\n`)
          }
          deploymentSourceOff = { kind: "off", reason: "deployment-source-unreadable", why }
          return undefined
        }
      }
      // THE RELAUNCH EXIT, and whether it is armed (@i/10-yrd/24515). An
      // injected gitlink is a test's, and arms it by construction; otherwise
      // the runtime asks what path IT occupies in ITS OWN superproject.
      const identified: RuntimeGitlink | RuntimeGitlinkOff =
        request.gitlink === undefined
          ? await gitlinkOf(git, await runtimeTarget(captured.oid), log)
          : {
              kind: "gitlink",
              ...request.gitlink,
              // An injected gitlink is a one-component vector: a test names the
              // shas and has no tree to await (27886, ruling 3(a)).
              components: [{ path: request.gitlink.path, sha: request.gitlink.sha }],
            }
      // LOUD, because this is the defect: the old code returned undefined and
      // said so at INFO, and a capability that switches itself off where nobody
      // reads is indistinguishable from one that works. It went a month.
      if (identified.kind === "off") {
        log?.warn?.(identified.why, { relaunchExit: "off", reason: identified.reason })
        io.stderr(`yrd: ${identified.why}\n`)
      }
      const gitlink = identified.kind === "gitlink" ? identified : undefined
      let loadedLauncher = launcherAtLoad.revision
      let launcherRevisionError =
        gitlink?.checkout === undefined || gitlink.superproject === undefined ? undefined : launcherAtLoad.error
      let launcherErrorAnnounced: string | undefined
      /** A fact in every health document while the exit is disarmed, so a reader meets it without looking. */
      const relaunchOff = () => {
        const off = deploymentSourceOff ?? (identified.kind === "off" ? identified : undefined)
        return off === undefined ? {} : { relaunchExit: off.reason, relaunchExitWhy: off.why }
      }
      /**
       * THE PAGE READS THE STOP. What the loop writes for the line as `stop`
       * leaves it: at start, from the stop read then, and at every round's end,
       * from the stop that round derived (pause.ts `lineStop`) — one builder, so
       * the first document is exactly what a round end would have written.
       *
       * The disarmed exit is carried where a reader already looks. A warning is
       * read once, at the moment nobody is watching; a fact in the health
       * document is read every time anyone asks how this service is.
       */
      const lineDocument = (stop: PauseRecord | undefined, sleepMs: number): QueueHealthDocument => {
        const base = withOpenCloses(
          withMissingIssueVerbs(
            withHeldIssueEvents(
              roundHealthDocument(SERVICE, stop, sleepMs, new Date(), flowReading(), readFailure, lastStuck),
              heldIssueEvents,
            ),
            missingIssueVerbs,
          ),
          openCloses,
        )
        return {
          ...base,
          facts: {
            ...base.facts,
            ...relaunchOff(),
            ...(launcherRevisionError === undefined ? {} : { launcherRevisionError }),
            serviceStarted,
            ...(chainPressure === undefined ? {} : { eventChainPressure: chainPressure }),
            ...quarantinedRequestsFact(workdir),
          },
        }
      }
      // The last document, restated with the startup facts as they stand now. A stopping service's exit document
      // ("absent") is never overwritten by a line one.
      restateLineHealth = () => {
        if (stated === undefined || stated.state === "absent" || stopped()) return
        writeHealth(
          withOpenCloses(
            withMissingIssueVerbs(withHeldIssueEvents(stated, heldIssueEvents), missingIssueVerbs),
            openCloses,
          ),
        )
      }
      /**
       * The last stop the loop knows: read at start, then derived by every round.
       * Every document states it, the relaunch wait's included, because the fact
       * is always present and its absence can never be read as a running line.
       */
      let lastStop: PauseRecord | undefined
      let lastStuck: readonly string[] = []
      // A relaunch can beat the checkout updater. Do not run an old round or
      // spend the supervisor's restart budget repeatedly loading the old gitlink.
      //
      // RULING 3(a) (27886, @cto 2026-10-07): the exit and its bounded wait
      // follow EVERY declared in-process component, not the runtime's own
      // gitlink alone. A dependency-only promotion — vendor/bearly moved,
      // vendor/yrd untouched — has the same race, and exiting at once would
      // relaunch onto a landing still holding the old dependency, burning the
      // restart budget one round at a time. One wait, one cap, keyed to each
      // moved path; a declared path the target no longer records is the
      // absent-gitlink terminal, named for that path.
      /**
       * hh #43233 (@cto bf5a0524, a19c8fd2): a runtime pin move no longer stops the rounds behind it. Rounds go on on
       * the loaded code, and the runner relaunches between rounds once the relaunch source holds the target: at the
       * first round that leaves the line empty, or once the move has waited `relaunchDeferCapMs`. A change that touches
       * a moved pin is held by the round (`hold`), and a round that held one relaunches first, waiting as before.
       */
      type Deferral = Readonly<{ lineEmpty: boolean; held: boolean; wakeSeen?: ReturnType<typeof readWakeMark> }>
      let deferredMove: { key: string; seenAt: number } | undefined
      let deferralSaid: string | undefined
      /** Set when a reload let rounds go on: the next round's opening reload does not wait again. */
      let roundAllowed = false
      const reload = async (targetOid: string, defer?: Deferral): Promise<YrdCliExitCode | undefined> => {
        if (gitlink === undefined) return undefined
        const ownPath = gitlink.path
        const loadedOf = (path: string): string | undefined =>
          gitlink.components.find((component) => component.path === path)?.sha
        // CORRECTIONS 2 + 3 (@cto 27886 ruling 3(a), 2026-10-07). The WHOLE vector is re-classified at every
        // capture — the entry capture and every mid-wait re-capture — never only the paths that had already
        // moved. A newer target that newly moves a SECOND component must extend the SAME wait under the same
        // cap, or the loop exits onto a landing that still holds that component's old copy and burns a relaunch.
        // Absence is classified too:
        //   - the own path absent at the target is ALWAYS terminal (a move cannot be observed);
        //   - a dependency the target no longer records is PART OF THE MOVE when the own path also moved: the
        //     new runtime's own constant governs it, so await only the paths the target still records;
        //   - the same dependency when the own path did NOT move is terminal, and says WHAT happened.
        // `moved` is every component whose target pin differs from its LOADED pin (a retired dependency counts,
        // so the exit arms); `awaited` is the moved paths the target still records — the paths the wait reads.
        let targetPins = new Map<string, string | undefined>()
        let moved: RuntimeComponentPin[] = []
        let awaited: RuntimeComponentPin[] = []
        // #42737: a move whose diff touches only tests or docs changes nothing this runtime loads, so it relaunches
        // nothing. About one shared-main landing in four moved a watched pin, and many of those moved only tests;
        // each relaunch cost a round and its cleanups. The diff is read in the checkout the next launch loads; when it
        // cannot be read there (the target is not fetched yet, say), the move counts, exactly as before. Each
        // decision is cached per loaded..target pair and its skip is said once.
        const inertMoves = new Map<string, boolean>()
        const changesNothingLoaded = async (component: RuntimeComponentPin, target: string): Promise<boolean> => {
          const key = `${component.path}\0${component.sha}\0${target}`
          const known = inertMoves.get(key)
          if (known !== undefined) return known
          const root = relaunchSource === undefined ? gitlink.superproject : readRelaunchSource().resolved
          if (root === undefined) return false
          let names: string[]
          try {
            const diff = await gitIn(join(root, component.path), undefined, selection, { env: options.env })([
              "diff",
              "--name-only",
              // A rename prints only its new name; a runtime file moved under tests/ must still show its old path.
              "--no-renames",
              component.sha,
              target,
            ])
            names = diff.split("\n").filter((name) => name !== "")
          } catch (error) {
            // silent-fallback-allow: an unreadable diff keeps the move, so the runtime relaunches exactly as before,
            // and says why once.
            const line = `could not read ${component.path} ${component.sha.slice(0, 12)}..${target.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}; relaunching for it`
            inertMoves.set(key, false)
            log?.warn?.(line)
            io.stderr(`yrd: ${line}\n`)
            return false
          }
          const inert = names.length > 0 && names.every(isInertRuntimePath)
          inertMoves.set(key, inert)
          if (inert) {
            const line = `${component.path} moved ${component.sha.slice(0, 12)}..${target.slice(0, 12)} touching only tests or docs (${String(names.length)} files); not relaunching for it`
            log?.info?.(line)
            io.stderr(`yrd: ${line}\n`)
          }
          return inert
        }
        const classify = async ({ git: pinGit, oid, label }: RuntimePinTarget): Promise<YrdCliExitCode | undefined> => {
          targetPins = await gitlinkPinsAt(
            pinGit,
            oid,
            gitlink.components.map((component) => component.path),
          )
          const ownPin = targetPins.get(ownPath)
          if (ownPin === undefined) {
            return terminalExit(
              "gitlink-absent",
              `runtime gitlink ${ownPath} is absent at ${label}; restore it before restarting this service`,
            )
          }
          const retired = gitlink.components.filter(
            (component) => component.path !== ownPath && targetPins.get(component.path) === undefined,
          )
          if (retired.length > 0 && ownPin === loadedOf(ownPath)) {
            return terminalExit(
              "gitlink-absent",
              `${label} drops ${retired[0]?.path ?? "a declared component"}, which this unchanged runtime loads`,
            )
          }
          moved = gitlink.components.filter((component) => targetPins.get(component.path) !== component.sha)
          const live: RuntimeComponentPin[] = []
          for (const component of moved) {
            const target = targetPins.get(component.path)
            if (target === undefined || !(await changesNothingLoaded(component, target))) live.push(component)
          }
          moved = live
          awaited = moved.filter((component) => targetPins.get(component.path) !== undefined)
          // The same switch and explicit-injection break govern launcher and pins.
          // A failed baseline retries at its frozen root until success, then stays frozen.
          if (gitlink.checkout !== undefined && gitlink.superproject !== undefined) {
            launcherRevisionError = undefined
            if (loadedLauncher === undefined) {
              if (launcherAtLoad.root === undefined) launcherRevisionError = launcherAtLoad.error
              else {
                const baseline = await launcherRevision(
                  git.at(launcherAtLoad.root),
                  "HEAD",
                  `loaded launcher revision at ${launcherAtLoad.root}`,
                )
                loadedLauncher = baseline.revision
                launcherRevisionError = baseline.error
              }
            }
            if (loadedLauncher !== undefined) {
              const target = await launcherRevision(
                pinGit,
                oid,
                `target launcher revision at ${deploymentTarget ? label : repo}`,
              )
              launcherRevisionError = target.error
              if (target.revision !== undefined && target.revision !== loadedLauncher) {
                targetPins.set(YRD_RUNTIME_ENTRY, target.revision)
                const entry = { path: YRD_RUNTIME_ENTRY, sha: loadedLauncher }
                moved = [...moved, entry]
                awaited = [...awaited, entry]
              }
            }
            if (launcherRevisionError !== launcherErrorAnnounced) {
              if (launcherRevisionError !== undefined) {
                log?.warn?.(launcherRevisionError)
                io.stderr(
                  `yrd: ${launcherRevisionError}; launcher movement is unknown; component comparison remains active\n`,
                )
              }
              launcherErrorAnnounced = launcherRevisionError
            }
          }
          return undefined
        }
        const initialTarget = await runtimeTarget(targetOid)
        if (initialTarget === undefined) return undefined
        const entry = await classify(initialTarget)
        if (entry !== undefined) return entry
        if (moved.length === 0) {
          deferredMove = undefined
          relaunchHold = undefined
          return undefined
        }
        const targetPin = (path: string): string => targetPins.get(path) as string
        /** A target pin for display in the MOVED set: a retired dependency has none. */
        const pinValue = (path: string): string => targetPins.get(path) ?? "absent"
        // What the page and the exit name at their head: the runtime's own path when it moved, else the first moved
        // in the constant's order — derived from the CURRENT moved set on every read, never captured once. A
        // mid-wait re-capture that un-moves the old head and moves another component must name the NEW one, or the
        // exit emits gitlink=<old path> with from==to and the waiting facts name a path nothing moved (@cto 27886
        // follow-up, bfc715c5).
        const primaryComponent = (): RuntimeComponentPin =>
          moved.find((component) => component.path === ownPath) ?? (moved[0] as RuntimeComponentPin)
        const deferKey = moved.map((component) => `${component.path}@${pinValue(component.path)}`).join(" ")
        if (deferredMove?.key !== deferKey) deferredMove = { key: deferKey, seenAt: Date.now() }
        relaunchHold = {
          paths: moved.map((component) => component.path),
          reason: `held this round: runner relaunch pending (target ${pinValue(primaryComponent().path).slice(0, 12)})`,
        }
        const deferCapMs = request.relaunchDeferCapMs ?? RELAUNCH_DEFER_CAP_MS
        const sayDeferral = (why: string): void => {
          if (deferralSaid === `${deferKey}:${why}`) return
          deferralSaid = `${deferKey}:${why}`
          log?.info?.(
            `runtime pins moved (${deferKey}); rounds go on on the loaded code: ${why}; a change touching a moved pin waits for the relaunch`,
          )
        }
        // Changes still wait and none touches a moved pin: they merge on the loaded code, until the cap.
        if (defer !== undefined && !defer.held && !defer.lineEmpty && Date.now() - deferredMove.seenAt < deferCapMs) {
          roundAllowed = true
          sayDeferral(
            `the relaunch waits for an empty line, or ${String(Math.round(deferCapMs / 60_000))} min after the move was seen`,
          )
          return undefined
        }
        // An empty line waits for the relaunch source as before, but a change submitted during the wait (the wake file)
        // gets a round now, on the loaded code under the hold, instead of waiting out the promotion.
        // The mark the round before saw: a change submitted after its line read, even before this wait, gets a round.
        const wakeAtWait = defer !== undefined && "wakeSeen" in defer ? defer.wakeSeen : readWakeMark(workdir, io)
        // A promoted tree's component checkout, or why it is not materialized yet (hh #27886). An unmaterialized
        // submodule is an empty directory, where Git answers for the superproject instead: its toplevel must be the
        // checkout itself, or the head read is the landing's, not the component's.
        const readCheckoutHead = async (checkoutPath: string): Promise<{ checkout?: string; missing?: string }> => {
          let answer: string
          try {
            answer = await gitIn(checkoutPath, undefined, selection, { env: options.env })([
              "rev-parse",
              "--show-toplevel",
              "HEAD^{commit}",
            ])
          } catch (error) {
            return { missing: `${checkoutPath}: ${error instanceof Error ? error.message : String(error)}` }
          }
          const [toplevel, head] = answer.trim().split("\n")
          if (toplevel === undefined || head === undefined || head === "") {
            return { missing: `${checkoutPath}: git rev-parse gave no head` }
          }
          let own: boolean
          try {
            own = realpathSync(toplevel) === realpathSync(checkoutPath)
          } catch {
            own = false
          }
          return own
            ? { checkout: head }
            : { missing: `${checkoutPath} is no checkout of its own: Git answers for ${toplevel}` }
        }
        let announced: string | undefined
        // THE WAIT IS BOUNDED NOW (@cto 2026-09-11, on @i/10-yrd/24515). Before
        // the relaunch exit was repaired this loop never ran in production; it
        // now runs on every vendor/yrd move, and it ended only when the shared
        // checkout caught up. If the updater stalls, or that checkout is
        // detached, drifted or ahead, an unbounded wait runs NO ROUNDS and
        // writes NO DOCUMENT — and the first sign is an overdue answer twelve
        // minutes later that says "overdue" without saying why. Trading stale
        // code for no rounds is the right trade; doing it quietly is not.
        const waitStartedAt = Date.now()
        const waitCapMs = request.relaunchWaitCapMs ?? RELAUNCH_WAIT_CAP_MS
        let alarmDueAt = waitStartedAt + waitCapMs
        let stalls = 0
        let waitingFacts: Readonly<Record<string, unknown>> = {}
        for (;;) {
          // An explicitly supplied gitlink has no physical checkout to await.
          if (gitlink.checkout === undefined || gitlink.superproject === undefined) break
          const superproject = gitlink.superproject
          // An undeclared source is the mutable checkout of 24515. A declared
          // source is the tree the supervisor will load on its next launch;
          // resolve it on every check so an atomic pointer promotion is seen.
          const source = readRelaunchSource()
          const projectedRoot = relaunchSource === undefined ? superproject : source.resolved
          let sourceError = relaunchSource === undefined ? undefined : source.error
          const readings: {
            path: string
            projected?: string
            checkout?: string
            missing?: string
            checkoutPath: string
          }[] = []
          if (projectedRoot !== undefined && sourceError === undefined) {
            try {
              for (const component of awaited) {
                const checkoutPath = join(projectedRoot, component.path)
                if (component.path === YRD_RUNTIME_ENTRY) {
                  const entry = await launcherRevision(
                    gitIn(projectedRoot, undefined, selection, { env: options.env }),
                    "HEAD",
                    `promoted launcher revision at ${projectedRoot}`,
                  )
                  if (entry.error !== undefined) sourceError = entry.error
                  readings.push({ path: component.path, projected: entry.revision, checkoutPath })
                  continue
                }
                const projected = await gitlinkAt(
                  gitIn(projectedRoot, undefined, selection, { env: options.env }),
                  "HEAD",
                  component.path,
                )
                const checkout = await readCheckoutHead(checkoutPath)
                // An undeclared source is the mutable checkout, whose paths are always materialized: unreadable
                // there is the error it always was.
                if (checkout.missing !== undefined && relaunchSource === undefined) throw new Error(checkout.missing)
                readings.push({ path: component.path, projected, checkoutPath, ...checkout })
              }
            } catch (error) {
              if (relaunchSource === undefined) throw error
              sourceError = error instanceof Error ? error.message : String(error)
            }
          }
          const readingOf = (
            path: string,
          ): { projected?: string; checkout?: string; missing?: string; checkoutPath: string } | undefined =>
            readings.find((reading) => reading.path === path)
          // EVEN ONE PATH NOT YET THERE HOLDS THE WAIT. The projected source and
          // the physical checkout must carry the target pin for EVERY moved path
          // before a relaunch can be trusted to load the target.
          const settled =
            sourceError === undefined &&
            readings.length === awaited.length &&
            awaited.every((component) => {
              const reading = readingOf(component.path)
              return (
                reading !== undefined &&
                reading.projected === targetPin(component.path) &&
                (component.path === YRD_RUNTIME_ENTRY || reading.checkout === targetPin(component.path))
              )
            })
          if (settled) break
          // Each moved path with its loaded, target and projected pins: a wait
          // that says only "waiting" sends a reader to all of them at once.
          const detail = awaited
            .map((component) => {
              const reading = readingOf(component.path)
              if (component.path === YRD_RUNTIME_ENTRY) {
                return `${component.path} at ${reading?.checkoutPath ?? projectedRoot}: loaded ${component.sha.slice(0, 12)}, target ${targetPin(component.path).slice(0, 12)}, source revision ${reading?.projected?.slice(0, 12) ?? "unreadable"}`
              }
              return (
                `${component.path} at ${reading?.checkoutPath ?? join(superproject, component.path)}: ` +
                `loaded ${component.sha.slice(0, 12)}, target ${targetPin(component.path).slice(0, 12)}, ` +
                `source gitlink ${reading?.projected?.slice(0, 12) ?? "absent"}, ` +
                (reading?.missing === undefined
                  ? `checkout ${reading?.checkout?.slice(0, 12) ?? "unreadable"}`
                  : `checkout not materialized yet (${reading.missing})`)
              )
            })
            .join("; ")
          // hh #27886: a promoted tree whose checkout is not materialized yet holds the wait; the line names each one
          // and the head it must hold, first, so nobody reads it as the old landing.
          const unmaterialized = readings
            .filter((reading) => reading.missing !== undefined)
            .map((reading) => `${reading.checkoutPath} (head ${reading.projected?.slice(0, 12) ?? "absent"})`)
          const notYet = unmaterialized.length === 0 ? "" : `not materialized yet: ${unmaterialized.join(", ")}; `
          const state = `${projectedRoot}:${detail}:${sourceError}`
          // The facts this check read, written to health on EVERY check (hh #27886): a wait whose text did not change
          // must still never leave health describing an older check, such as the landing before a promotion.
          // `believableHealthDocument` preserves `facts` when it turns a stale document unhealthy, so these are what
          // an overdue answer explains itself with. The legacy single-path keys (waitingForCheckout and friends) name
          // the HEAD path; `waitingComponents` carries every moved path.
          const componentFacts = awaited.map((component) => {
            const reading = readingOf(component.path)
            return {
              path: component.path,
              loaded: component.sha,
              target: targetPin(component.path),
              sourceGitlink: reading?.projected ?? "absent",
              checkout: reading?.checkoutPath ?? join(superproject, component.path),
              checkoutHead: reading?.checkout ?? "unreadable",
              ...(reading?.missing === undefined ? {} : { notMaterialized: reading.missing }),
            }
          })
          const primaryReading = readingOf(primaryComponent().path)
          waitingFacts = {
            ...relaunchOff(),
            waitingForCheckout: primaryComponent().path,
            waitingTarget: targetPin(primaryComponent().path),
            waitingLocalGitlink: primaryReading?.projected ?? "absent",
            waitingCheckout: primaryReading?.checkoutPath ?? join(superproject, primaryComponent().path),
            waitingCheckoutHead: primaryReading?.checkout ?? "unreadable",
            waitingComponents: componentFacts,
            ...(unmaterialized.length === 0 ? {} : { waitingNotMaterialized: unmaterialized }),
            ...(relaunchSource === undefined
              ? {}
              : {
                  waitingSourceDeclared: relaunchSource,
                  waitingSourceResolved: projectedRoot ?? "unavailable",
                  ...(sourceError === undefined ? {} : { waitingSourceError: sourceError }),
                }),
          }
          if (state !== announced) {
            const waiting =
              relaunchSource === undefined
                ? `waiting for checkout: ${notYet}${detail}; no queue round will run until the checkout updater materializes the target`
                : `waiting for relaunch source ${JSON.stringify(relaunchSource)} (running from ${superproject}, resolved source ${projectedRoot ?? "unavailable"}${sourceError === undefined ? "" : `, read failed: ${sourceError}`}): ${notYet}${detail}; no queue round will run until the declared source holds the target`
            // WARN, not info: while this is announced the delivery service is
            // doing nothing, and an INFO line is where the last capability that
            // switched itself off hid for a month.
            log?.warn?.(waiting, {
              checkout: readingOf(primaryComponent().path)?.checkoutPath,
              gitlink: primaryComponent().path,
              projected: readingOf(primaryComponent().path)?.projected,
              target: targetPin(primaryComponent().path),
            })
            emit(
              io,
              options.json,
              {
                reason: "waiting-for-checkout",
                gitlink: primaryComponent().path,
                from: gitlink.sha,
                to: targetPin(primaryComponent().path),
                projected: primaryReading?.projected,
                checkout: primaryReading?.checkout ?? "unreadable",
                ...(moved.length === 1
                  ? {}
                  : {
                      moved: moved.map((component) => ({
                        path: component.path,
                        from: component.sha,
                        to: pinValue(component.path),
                      })),
                    }),
                message: waiting,
              },
              waiting,
            )
            announced = state
          }
          if (stopped()) return 0
          // THE CAP IS AN ALARM, NOT AN ENDING (@cto, reviewing the first cut of
          // this). Ending here was wrong twice over, and the second way is the
          // one worth remembering:
          //
          // - `stuck()` returns 2, and `relaunchExitCodes` is [0, 1], so exit 2
          //   is TERMINAL. The service would stay down — while the text it wrote
          //   promised "the service relaunches on its own".
          // - Worse, `roundHealthDocument` always writes verdict `running`. So it
          //   would leave behind unhealthy+running and exit; after a terminal
          //   exit the only cure is `hab up`, and hab's pre-spawn gate refuses
          //   exactly unhealthy+running. That is the deadlock measured at 15:31Z
          //   on 2026-09-11, which was broken only by deleting the document by
          //   hand. A cap whose ending refuses its own named cure is worse than
          //   no cap.
          //
          // Staying alive makes the promise true instead: hab pages on
          // unhealthy-while-running WITHOUT restarting, the process keeps
          // waiting and runs no stale round, and when the checkout lands the
          // exit-0 path below relaunches it. habd respawns that directly and
          // never runs the admission probe, so the gate above is never met.
          // The stall page's cause, as this check reads it (hh #27886: rewritten on every check, so its seconds and
          // its source are this check's, never the alarm's).
          const why = (): string =>
            `waited ${String(Math.round((Date.now() - waitStartedAt) / 1000))}s for the target to land and it has not: ${notYet}${detail}. ` +
            `This process runs from ${superproject}${relaunchSource === undefined ? "" : ` and the declared source resolves to ${projectedRoot ?? "unavailable"}`}. ` +
            `${sourceError === undefined ? "" : `Source read failed: ${sourceError}. `}` +
            `No queue round is running and none will until every moved path holds its target. ` +
            `The next landing tick carries ${awaited.map((component) => component.path).join(", ")}; landing-batch is only the 30-minute unconditional pass. ` +
            `Once it does the service relaunches on its own — no restart, and nothing to delete.`
          if (Date.now() >= alarmDueAt) {
            const stalled = why()
            log?.warn?.(stalled, {
              checkout: primaryReading?.checkoutPath,
              gitlink: primaryComponent().path,
              projected: primaryReading?.projected,
              target: targetPin(primaryComponent().path),
            })
            // `running` is TRUE here and that is the whole point: this process is
            // alive and still waiting, which is what makes the page a page rather
            // than a tombstone.
            stalls += 1
            emit(
              io,
              options.json,
              {
                checkout: primaryReading?.checkout ?? "unreadable",
                from: gitlink.sha,
                gitlink: primaryComponent().path,
                message: stalled,
                projected: primaryReading?.projected,
                reason: "relaunch-wait-stalled",
                to: targetPin(primaryComponent().path),
              },
              stalled,
            )
            // Re-armed rather than one-shot, so a long stall stays a FRESH
            // measurement instead of ageing into a generic overdue answer.
            alarmDueAt = Date.now() + waitCapMs
          }
          // Health on EVERY check (hh #27886). Before the first alarm the line is alive and waiting; after it, the
          // stall page is ITS OWN DOCUMENT, not `roundHealthDocument`'s stuck branch. That branch's prose is about
          // ROUNDS — read the round's record, the next round runs in N ms, the loop will run it by itself — and all
          // three are false while waiting on a checkout. A page whose resolution lines contradict its own cause is
          // what operators followed on the evening of 2026-09-11 (@cto).
          if (stalls === 0) {
            const alive = roundHealthDocument(SERVICE, lastStop, waitCapMs, new Date(), undefined, undefined, lastStuck)
            writeHealth({ ...alive, facts: { ...alive.facts, ...waitingFacts } })
          } else {
            writeHealth(
              relaunchStalledHealthDocument(
                SERVICE,
                {
                  checkout: relaunchSource ?? gitlink.checkout,
                  path: primaryComponent().path,
                  sha: targetPin(primaryComponent().path),
                },
                why(),
                waitingFacts,
                stalls,
                waitCapMs,
                new Date(),
                lastStop,
              ),
            )
          }
          try {
            await delay(1000, undefined, { signal: request.stop })
          } catch (error) {
            if (stopped()) return 0
            throw error
          }
          if (wakeAtWait !== WAKE_UNREAD && readWakeMark(workdir, io) !== wakeAtWait) {
            roundAllowed = true
            sayDeferral("a change was submitted while the relaunch source catches up")
            return undefined
          }
          if (!deploymentTarget) {
            const latest = await declaration()
            if (latest === undefined) {
              return terminalExit("declaration-unreadable", `${targetLabel} no longer carries a .yrd.yml`)
            }
            targetOid = latest.oid
          }
          // CORRECTION 2: the re-capture classifies the WHOLE vector against the new target, not only the paths
          // that had already moved — a newer target that also moves another component extends THIS wait under the
          // same cap. A re-capture that un-moves everything (the target returned to what we load) needs no
          // relaunch at all, so the round runs on the code it already has.
          const latestTarget = await runtimeTarget(targetOid)
          if (latestTarget === undefined) continue
          const recaptured = await classify(latestTarget)
          if (recaptured !== undefined) return recaptured
          if (moved.length === 0) return undefined
        }
        // The drain this runner started dies with it (41937): let it deliver first, bounded (hh 42545). Receipts are
        // not waited for: the next runner's first round writes the ones this drain leaves (hh 42517).
        const deliveryOwed = (): boolean =>
          notifyDrainRunning(workdir) &&
          notifiesAwaitingDrain(workdir).some((row) => row.state === "queued" || row.state === "delivering")
        // hh #27886: the steps between the target landing and the exit run no round and can be long (a post-merge pass
        // ends first), so health names the step, never the wait that has already ended.
        const landedAt = new Date().toISOString()
        const handoff = (step: string): void => {
          const alive = roundHealthDocument(SERVICE, lastStop, waitCapMs, new Date(), undefined, undefined, lastStuck)
          writeHealth({ ...alive, facts: { ...alive.facts, relaunchHandoff: { landedAt, step } } })
        }
        handoff(
          deliveryOwed()
            ? "the target landed; the notify drain delivers first, then post-merge stops, then this process exits for relaunch"
            : "the target landed; post-merge stops, then this process exits for relaunch",
        )
        if (deliveryOwed()) {
          const drainCapMs = request.relaunchDrainWaitCapMs ?? RELAUNCH_DRAIN_WAIT_CAP_MS
          const drainWaitStartedAt = Date.now()
          log?.info?.(
            `a notify drain is delivering: the relaunch waits up to ${String(Math.round(drainCapMs / 1000))} s for its deliveries`,
          )
          let owed = true
          while (owed && Date.now() - drainWaitStartedAt < drainCapMs) {
            try {
              await delay(1000, undefined, { signal: request.stop })
            } catch (error) {
              if (stopped()) return 0
              throw error
            }
            owed = deliveryOwed()
          }
          if (owed) {
            const message =
              `yrd: the notify drain still owes deliveries after ${String(Math.round(drainCapMs / 1000))} s; relaunching ` +
              "ends it, and the next runner's first round starts it again"
            log?.warn?.(message)
            io.stderr(`${message}\n`)
          } else {
            log?.info?.(`the notify drain delivered after ${String(Date.now() - drainWaitStartedAt)} ms; relaunching`)
          }
        }
        const exitFrom = primaryComponent().sha
        const exitTo = targetPin(primaryComponent().path)
        const movedLine = moved
          .map(
            (component) =>
              `${component.path} ${component.sha.slice(0, 12)} -> ${pinValue(component.path).slice(0, 12)}`,
          )
          .join(", ")
        const movedMessage = `gitlink moved from ${exitFrom.slice(0, 12)} to ${exitTo.slice(0, 12)}: exiting for relaunch`
        log?.info?.(`${movedMessage} [${movedLine}]`, { from: exitFrom, gitlink: primaryComponent().path, to: exitTo })
        emit(
          io,
          options.json,
          {
            exitCode: 0,
            from: exitFrom,
            gitlink: primaryComponent().path,
            reason: "gitlink-moved",
            to: exitTo,
            ...(moved.length === 1
              ? {}
              : {
                  moved: moved.map((component) => ({
                    path: component.path,
                    from: component.sha,
                    to: pinValue(component.path),
                  })),
                }),
          },
          movedMessage,
        )
        handoff("stopping post-merge: waits for its running pass to end, then this process exits for relaunch")
        await stopPostMerge()
        await publishStoppedClaim()
        return 0
      }
      // THE LINE AS IT STANDS AT START, read from the queue event chain and written before round 1 opens
      // (24523 F1). A supervisor waiting for this process's own document reads
      // it now instead of waiting out a long first round against its
      // predecessor's, and a stuck stop that stands writes the stuck page, so a
      // relaunch continues the page rather than clearing it and opening it again.
      // A stop that cannot be read is what a round that cannot read its queue
      // already is: stuck, exit 2, and no document claiming a state nobody read.
      try {
        const operational = await readEventOps(eventStore, git, config.target.branch, captured.oid)
        lastStop = operational.stop
        setChainPressure(operational.queue.writePressure)
      } catch (error) {
        return stuck(
          `the line's stop cannot be read at start: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (lastStop !== undefined) {
        runnerState = "paused"
        runnerSince = new Date().toISOString()
      }
      let beat: ReturnType<typeof setInterval> | undefined
      const startupAbort = new AbortController()
      // THE SIGNAL EXIT (25430, 24570). A signal carries no reason. When the
      // supervisor wrote a current stop intent first, the last document says
      // who stopped the service. Without one, it names the terminal signal and
      // the missing or invalid intent. Synchronous from start to re-raise, and the
      // heartbeat is cleared first, so nothing writes over the last document.
      // Under @cto 16ab7d00, readUnitIntent verifies the intent's `at` is at or
      // after writer.startedAt so a previous stop's intent is never read.
      // A SIGKILL runs none of this: its last document ages into the overdue
      // reading, which says the service stopped outside a graceful stop.
      const terminate = request.terminate ?? processTerminate
      const offTerminate = terminate.on((received) => {
        // A stopped claim can wait on a hung remote write. Unsubscribe now so
        // a second signal uses the process default instead of re-entering this
        // handler while the first publish is pending.
        offTerminate()
        startupAbort.abort()
        postMergeStop.abort()
        if (beat !== undefined) clearInterval(beat)
        const intent = readUnitIntent("stop", options.env ?? process.env, writer.startedAt)
        const signal = received ?? "SIGTERM"
        if (intent.kind === "none") {
          log?.warn?.(`stopping without a recorded reason: ${intent.why}`)
          const exited = exitedHealthDocument(SERVICE, {
            kind: "signal",
            detail: `${signal} arrived without a stop intent: ${intent.why}`,
            signal,
            at: new Date().toISOString(),
          })
          stated = exited
          persistHealth(exited)
        } else {
          const graceful = gracefulStopHealthDocument(SERVICE, intent.fact, lastStop)
          stated = graceful
          persistHealth(graceful)
        }
        // The signal's exit must await the existing Process owner: detached
        // provider children would otherwise survive the supervisor's restart.
        void stopPostMerge()
          .then(() => (publisher.owns ? publishStoppedClaim() : undefined))
          .then(
            () => terminate.reraise(signal),
            (error) => {
              io.stderr(`yrd: graceful post-merge disposal failed before ${signal}: ${String(error)}\n`)
              terminate.reraise(signal)
            },
          )
      })
      try {
        writeHealth(lineDocument(lastStop, 0))
        await publisher.publish(runnerClaim())
        const startupSignal =
          request.stop === undefined ? startupAbort.signal : AbortSignal.any([startupAbort.signal, request.stop])
        // A candidate owns no claim and may run no round. Re-read the remote
        // ref through Publisher until this writer has won the exact-tip CAS.
        while (!publisher.owns) {
          const startupConflict = runnerConflictExit()
          if (startupConflict !== undefined) return startupConflict
          if (stopped() || startupAbort.signal.aborted) return 0
          await delay(Math.min(15_000, runnerBeatMs), undefined, { signal: startupSignal }).catch((error) => {
            if (!startupSignal.aborted) throw error
          })
          if (stopped() || startupAbort.signal.aborted) return 0
          await publisher.publish(runnerClaim())
        }
        // THE HEARTBEAT (24523 D6): one timer for the whole loop, restating
        // the last document through rounds, idle sleeps and a stopped line.
        let nextRunnerBeat = Date.now() + runnerBeatMs
        beat = setInterval(() => {
          const reading = flowReading()
          if (stated !== undefined) {
            writeHealth(
              reading === undefined ? stated : withLineFlow(stated, lastStop, reading, new Date(), readFailure),
            )
          }
          if (Date.now() >= nextRunnerBeat) {
            nextRunnerBeat = Date.now() + runnerBeatMs
            void publisher.publish(runnerClaim())
          }
          void notePhase()
        }, heartbeat.intervalMs)
        /**
         * A round the service waits for — a `yrd merge` or `yrd queue run` in the
         * same workdir — is stated where the service is read: the holder as a
         * fact on the document when the wait begins, cleared by the round this
         * service then runs. The document stays HEALTHY however long the wait
         * lasts. A long round is not a fault, whoever runs it (24523 F4: round
         * length is not a deadline), so past the budget the wait is logged and
         * pages nobody.
         */
        let lockWaitStated = false
        // hh #40878 (@cto 5e313b8c): read once per run; it addresses the declared event actor in every round.
        const queueHost = hostname()
        const requiredRunIndex = runIndexRef(config.target.branch)
        let runIndexReady = false
        let runIndexWaitAnnounced = false
        let legacyOverrideHeld: string | undefined
        const waiting = {
          onWait: (wait: RoundLockWait): void => {
            lockWaitStated = true
            log?.info?.(`waiting for the round lock in ${workdir}: ${lockHolderLine(wait)}`)
            const alive = lineDocument(lastStop, 0)
            writeHealth({ ...alive, facts: { ...alive.facts, waitingForRoundLock: lockWaitFact(wait) } })
          },
          onStall: (wait: RoundLockWait & Readonly<{ waitedMs: number }>): void => {
            log?.warn?.(
              `waited ${mediaDuration(wait.waitedMs)} for the round lock in ${workdir}: ${lockHolderLine(wait)}`,
            )
          },
        }
        // One incident per retired root: dispatch when the root's observation
        // changes, never on every tick, and retry a failed delivery rather than
        // remember it as said (28481 layer 3, @cto 6eb10b57, @dev/2 review).
        let retiredRootSaid: string | undefined
        let retiredRootNamed: string | undefined
        for (;;) {
          // What the wake file said before this round: a request filed while the round runs wakes the next one at once.
          const wakeSeen = readWakeMark(workdir, io)
          const conflict = runnerConflictExit()
          if (conflict !== undefined) return conflict
          // A carrier that needs a remote ref owns its own startup condition.
          // Keep the process and heartbeat alive while an existing
          // queue awaits run-index activation; no round may allocate a number before it exists.
          if (!runIndexReady) {
            const precondition = await readRunIndexPrecondition(eventStore, config.target.branch)
            if (precondition.kind === "ready") {
              runIndexReady = true
              readFailure = undefined
              if (runIndexWaitAnnounced) writeHealth(lineDocument(lastStop, 0))
            } else {
              if (precondition.kind === "corrupt") return stuck(precondition.message)
              if (precondition.kind === "missing") {
                readFailure = undefined
                const why = `${requiredRunIndex} at ${config.target.remote} is absent for the existing queue; no round will run until its run index is activated after the code carrier lands`
                if (!runIndexWaitAnnounced) {
                  log?.warn?.(why, { ref: requiredRunIndex, remote: config.target.remote })
                  let human = why
                  if (options.json !== true) {
                    const selected = parseQueueAddress(
                      queueName(config.target, await remoteUrl(git, config.target.remote)),
                    )
                    human +=
                      selected.kind === "remote"
                        ? `\nActivate this queue: ${formatYrdCommand(io, ["runs", "activate", formatQueueAddress(selected)], io.cwd)}`
                        : "\nThe selected repository has no portable remote address for activation; use its portable repository and queue identity after the carrier lands."
                  }
                  emit(
                    io,
                    options.json,
                    { reason: "remote-precondition-missing", ref: requiredRunIndex, message: why },
                    human,
                  )
                  runIndexWaitAnnounced = true
                }
                const alive = lineDocument(lastStop, 0)
                const document = writeHealth({
                  ...alive,
                  state: "unhealthy",
                  error: {
                    code: "queue-remote-precondition-missing",
                    cause: why,
                    resolution: [
                      "Activate the run index for this queue after its code carrier lands.",
                      "No restart is needed. This service re-reads the remote ref and starts rounds when it appears.",
                    ],
                  },
                  facts: {
                    ...alive.facts,
                    reasonKey: `remote-precondition:${requiredRunIndex}`,
                    waitingForRef: requiredRunIndex,
                  },
                })
                await request.afterHealth?.(document)
              } else {
                // The reader could not tell whether the ref exists. Carry this
                // through the ordinary failed-read rail, never as "missing".
                readFailure = {
                  ref: requiredRunIndex,
                  error: precondition.message,
                  count: readFailure?.ref === requiredRunIndex ? readFailure.count + 1 : 1,
                }
                const document = writeHealth(lineDocument(lastStop, interval))
                await request.afterHealth?.(document)
              }
              if (stopped()) return 0
              await delay(Math.min(15_000, Math.max(1000, interval)), undefined, { signal: request.stop }).catch(
                (delayError) => {
                  if (!stopped()) throw delayError
                },
              )
              if (stopped()) return 0
              continue
            }
          }
          // One fresh startup catch-up, after the existing run-index precondition.
          // Provider position is its own; cleanup reads native Git facts and holds.
          if (startupCatchup) {
            const recovered = postMerge?.recover() ?? []
            const declared = await declaration()
            if (declared !== undefined) {
              // Housekeeping evidence is not a queue round; keep it outside the round reader's population.
              const startupLog = housekeepingFor()
              startupLog.write({
                kind: "observation",
                scope: "housekeeping",
                command: "post-merge startup",
                config: declared.config.blob,
                target: targetLabel,
              })
              const staleCloseWarning = (branch: string, mergedEvent: string, detail: string): void => {
                const reason = `stale close recovery failed for ${JSON.stringify(branch)} merged event ${JSON.stringify(mergedEvent)}: ${detail}`
                startupLog.write({ kind: "warning", branch, scope: "post-merge", reason })
                io.stderr(`yrd: ${reason}\n`)
              }
              const staleCloses = Map.groupBy(
                recovered.filter(({ branch, mergedEvent }) => {
                  try {
                    // Validate each hint before it can enter the batched native history read.
                    changesRef(declared.config.target.branch, branch)
                    return true
                  } catch (cause) {
                    staleCloseWarning(branch, mergedEvent, String(cause))
                    return false
                  }
                }),
                ({ branch }) => branch,
              )
              const merged: string[] = []
              const retry: (typeof recovered)[number][] = []
              const recoveryWarning = (branch: string | undefined, cause: unknown): void => {
                const reason = `startup terminal cleanup recovery unavailable: ${String(cause)}`
                startupLog.write({ kind: "warning", branch, scope: "local-branch-retirement", reason })
                io.stderr(`yrd: ${branch === undefined ? targetLabel : branch}: ${reason}\n`)
              }
              try {
                const authorRepo = repositoryHere(io.cwd) ?? repo
                const authorGit = gitIn(authorRepo, undefined, selection, { env })
                const inventory = await environmentInventory(authorRepo, authorGit, workdir)
                const branches = new Set(
                  inventory.rows.flatMap((row) => (row.branch === undefined ? [] : [row.branch])),
                )
                const candidates = new Set([...branches, ...staleCloses.keys()])
                const histories = await listChangeHistories(eventStore, declared.config.target.branch, {
                  branches: [...candidates],
                })
                for (const branch of candidates) {
                  const stale = staleCloses.get(branch) ?? []
                  try {
                    const error = histories.errors.get(branch)
                    if (error !== undefined) throw error
                    const defect = histories.invalid.get(branch)
                    if (defect !== undefined) throw new Error(`${defect.ref}@${defect.tip}: ${defect.error}`)
                    const history = histories.histories.get(branch)
                    for (const hint of stale) {
                      const { mergedEvent } = hint
                      // A planned close names no event yet (hh 41228): any native merged event on the branch proves
                      // the delivery its row was planned for, and the pass re-reads which segment carries the trailers.
                      const matched =
                        mergedEvent === ""
                          ? history?.events.some((event) => event.type === "merged") === true
                          : history?.events.some((event) => event.type === "merged" && event.id === mergedEvent) ===
                            true
                      if (matched) {
                        retry.push(hint)
                      } else {
                        staleCloseWarning(branch, mergedEvent, "no matching native merge event")
                      }
                    }
                    if (!branches.has(branch)) continue
                    if (history?.state.status !== "merged") continue
                    if (history.state.commit === undefined || history.state.tip === undefined) {
                      throw new Error("merged history has no exact submitted head and event tip")
                    }
                    const event = history.events.findLast(({ type }) => type === "merged")
                    if (event === undefined) throw new Error("merged history has no merged event")
                    merged.push(branch)
                  } catch (cause) {
                    // delete-fallback-allow: merged only loses unproved terminal candidates; worktrees is independently allocated and claimed in the exclusive check case, unreachable from this up loop.
                    for (const { mergedEvent } of stale) staleCloseWarning(branch, mergedEvent, String(cause))
                    if (branches.has(branch)) recoveryWarning(branch, cause)
                  }
                }
              } catch (cause) {
                // delete-fallback-allow: merged only loses unproved terminal candidates; worktrees is independently allocated and claimed in the exclusive check case, unreachable from this up loop.
                recoveryWarning(undefined, cause)
              }
              postMerge?.nudge({
                code: codeIdentity,
                config: declared.config.blob,
                repo,
                queue: targetLabel,
                target: declared.oid,
                base: declared.oid,
                merged: [...new Set([...merged, ...retry.map(({ branch }) => branch)])],
                mergedEvents: [],
                startupEvents: { target: declared.oid, observedAt: Date.now() },
                catchup: true,
                staleCloses: retry,
                eventActor: declared.config.eventActor ?? null,
                ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
                queueBranch: declared.config.target.branch,
                remote: declared.config.target.remote,
                cleanup: async (acted, yieldTo) => {
                  let yielded = false
                  await cleanupAfterRound(
                    {
                      run: startupLog.id,
                      log: startupLog.path,
                      base: declared.oid,
                      target: declared.oid,
                      merged: acted.filter((branch) => merged.includes(branch)),
                    },
                    declared,
                    () => {},
                    yieldTo,
                    () => {
                      yielded = true
                    },
                  )
                  return { yielded }
                },
              })
              startupCatchup = false
            }
          }
          // The declaration again under the lock, as the target holds it now: a
          // correct edit at the target is the next round's, never a restart's.
          if (lastStop === undefined) {
            setRunnerState("provisioning", undefined, "prepare", new Date().toISOString(), STEP_BOUNDS_MS.prepare)
          }
          const ran = await lockedRound({
            tier: upRoundTier,
            before: async (declared) => {
              await refreshStatusStore(declared.config.target)
              // hh #40878: every queue commit takes its author from this store's local config (the credential
              // policy cuts inherited GIT_* and global config), so the round writes the declared actor there
              // first, correcting a hand-set value. An undeclared actor writes nothing and says so every round.
              const identity = declaredQueueIdentity(declared.config.eventActor, queueHost)
              if (identity === undefined) {
                log?.warn?.(UNDECLARED_QUEUE_IDENTITY)
              } else {
                const applied = await applyQueueIdentity(
                  gitIn(join(workdir, "repo"), undefined, selection, { env }),
                  identity,
                )
                const identityLine = `queue identity ${identity.name} <${identity.email}>${
                  applied.corrected.length === 0 ? "" : ` (corrected ${applied.corrected.join(", ")})`
                }`
                log?.info?.(identityLine, { ...identity, corrected: applied.corrected })
                if (applied.corrected.length > 0) io.stderr(`yrd: ${identityLine}\n`)
              }
              // The round opens now, judged against the threshold THIS round's
              // declaration carries, so an edit to health.stallAfter is the next
              // round's, like every other key.
              threshold = { declared: declared.config.health.declared, ms: declared.config.health.stallAfterMs }
              roundConfig = declared.config
              activeChecks = declared.config.checks
              activeSetup = declared.config.setup
              activeTrain = declared.config.train ?? 1
              openedAt = new Date().toISOString()
              roundPlan = undefined
              setRunnerState("provisioning", undefined, "line-read", openedAt, STEP_BOUNDS_MS["line-read"])
              if (flow !== undefined) flow = { ...flow, roundOpen: { startedAt: openedAt } }
              if (lockWaitStated) {
                lockWaitStated = false
                writeHealth(lineDocument(lastStop, 0))
              }
              // A round a reload let go on opens without waiting again; any other opening waits as before.
              const opening = roundAllowed ? { lineEmpty: false, held: false } : undefined
              roundAllowed = false
              return reload(declared.oid, opening)
            },
            stallMs: request.roundLockStallMs,
            stop: request.stop,
            waiting,
            onRecord: recordRunnerState,
            onTerminalExit: (kind, detail) => {
              const exited = exitedHealthDocument(SERVICE, {
                kind,
                detail,
                exitCode: 2,
                at: new Date().toISOString(),
              })
              stated = exited
              persistHealth(exited)
            },
            // #38740: the page is the STOP IN FORCE, and the round in force is
            // the only reader that can say what that is. A resume lands while
            // this loop sleeps, so a stop read at the last round's end is not
            // evidence about this one; when the round reports a different stop,
            // the page is restated from it now and the heartbeats this round
            // writes carry that, never the lifted queue-round-stuck page.
            onLineStop: async (stop) => {
              const previous = lastStop
              lastStop = stop
              if (previous?.sha === stop?.sha) return
              // A lifted (or replaced) stop no longer holds the stuck set it
              // named; the round end restates any change still stuck under it.
              if (stop?.cause !== "stuck") lastStuck = []
              const document = writeHealth(lineDocument(stop, interval))
              await request.afterHealth?.(document)
            },
          })
          const afterRoundConflict = runnerConflictExit()
          if (afterRoundConflict !== undefined) return afterRoundConflict
          if (typeof ran === "number") return ran
          if ("kind" in ran) {
            if (ran.kind === "legacy-override-present") {
              readFailure = undefined
              setRunnerState("idle")
              openedAt = undefined
              const { ref, oid } = ran.error
              const why = `${ref} at ${oid} remains on ${config.target.remote}; no queue round will run while it exists`
              if (legacyOverrideHeld !== `${ref}@${oid}`) {
                log?.warn?.(why, { ref, oid, remote: config.target.remote })
                io.stderr(`yrd: ${why}; verify, fold or delete the ref\n`)
                legacyOverrideHeld = `${ref}@${oid}`
              }
              const alive = lineDocument(lastStop, 0)
              const document = writeHealth({
                ...alive,
                state: "unhealthy",
                error: {
                  code: "legacy-override-present",
                  cause: why,
                  resolution: [
                    `Verify, fold or delete ${ref} at ${oid} before this queue judges another round.`,
                    "No restart is needed. This service re-reads the remote ref and resumes when it is absent.",
                  ],
                },
                facts: {
                  ...alive.facts,
                  reasonKey: `legacy-override:${ref}@${oid}`,
                  legacyOverrideRef: ref,
                  legacyOverrideOid: oid,
                },
              })
              await request.afterHealth?.(document)
              if (stopped()) return 0
              await delay(Math.min(15_000, Math.max(1000, interval)), undefined, { signal: request.stop }).catch(
                (error) => {
                  if (!stopped()) throw error
                },
              )
              if (stopped()) return 0
              continue
            }
            legacyOverrideHeld = undefined
            if (ran.kind === "retry-exhausted") {
              readFailure = undefined
              setRunnerState("idle")
              openedAt = undefined
              flow = flowAfterRetryExhaustion(flow, ran.error, new Date())
              const document = writeHealth(lineDocument(lastStop, sleepAfterRace(interval)))
              await request.afterHealth?.(document)
              if (stopped()) return 0
              await delay(sleepAfterRace(interval), undefined, { signal: request.stop }).catch((error) => {
                if (!stopped()) throw error
              })
              if (stopped()) return 0
              continue
            }
            const message =
              ran.error instanceof EventRefsAcquireExhausted
                ? ran.error.message
                : ran.error.readError instanceof Error
                  ? ran.error.readError.message
                  : String(ran.error.readError)
            readFailure = {
              ref: ran.ref,
              error: message,
              count: readFailure?.ref === ran.ref ? readFailure.count + 1 : 1,
            }
            setRunnerState("idle")
            openedAt = undefined
            // hh #42951: a refused inventory is a lost ref race, retried soon; an unreadable authority waits the interval.
            const readWait = ran.error instanceof EventRefsAcquireExhausted ? sleepAfterRace(interval) : interval
            const document = writeHealth(lineDocument(lastStop, readWait))
            await request.afterHealth?.(document)
            if (stopped()) return 0
            await delay(readWait, undefined, { signal: request.stop }).catch((error) => {
              if (!stopped()) throw error
            })
            if (stopped()) return 0
            continue
          }
          legacyOverrideHeld = undefined
          readFailure = undefined
          const { declared, outcome } = ran
          if (!stopped()) await refreshStatusStore(declared.config.target)

          // The round derived whether the line is stopped and said so on its
          // outcome; the document states that and nothing more. A stuck stop is
          // unhealthy for every round that holds it and clears on the first round
          // after an act lifts it. The hook sees the document as written, with
          // nothing awaited between the write and the call.
          // pmr-02 #4: a notice the round's own sweep could not start (a drain still held the lock) is due now;
          // tell sleepAfter so an idle round keeps the interval instead of sleeping until the next submit.
          // A journal that cannot be read must not fail the round; the round-end sweep names that error itself.
          let notifyDue = false
          try {
            notifyDue = notifyDrainDue(workdir)
          } catch (error: unknown) {
            // The drain journal only decides how soon this round sleeps again, so its failure keeps the full
            // interval instead of failing the round; name it here rather than swallowing it.
            // delete-fallback-allow: notifyDue is read only by sleepAfter; a failed read cannot add a worktree or a check ref, so the cleanup deletes never grow
            io.stderr(
              `yrd: drain journal in ${workdir} was not read; this round keeps the full interval: ${error instanceof Error ? error.message : String(error)}\n`,
            )
            notifyDue = false
          }
          const sleepMs = sleepAfter(outcome, interval, Date.now(), notifyDue)
          lastStop =
            outcome.stuck.length > 0
              ? (await readEventOps(eventStore, git, config.target.branch, outcome.target)).stop
              : outcome.stopped?.ring === "pause"
                ? (outcome.stopped.what as PauseRecord)
                : undefined
          const latestQueue = await readEventQueue(eventStore, config.target.branch)
          setChainPressure(latestQueue.writePressure)
          lastStuck = outcome.pendingStuck ?? outcome.stuck
          setRunnerState(lastStuck.length > 0 ? "stuck" : lastStop === undefined ? "idle" : "paused")
          openedAt = undefined
          flow = flowAfterRound(flow, outcome, new Date())
          const document = writeHealth(lineDocument(lastStop, sleepMs))
          await request.afterHealth?.(document)
          if (stopped()) return 0
          // hh #40243 (@cto 0fbb9b46): after every round, stopped line or not, an outbox holding an undelivered page
          // goes to its entry under this service's own identity; a P0 never waits for the next merge.
          const outboxContext: OutsideRoundTellContext = {
            config: roundConfig ?? config,
            git,
            repo,
            targetSha: outcome.target,
            workdir,
            tempRoot,
            env,
          }
          await tellOutboxes(outboxContext, outboxTold, io)
          if (stopped()) return 0
          // hh #42032: every pass, a run the service ended during holds (fail closed), and every unheld pending merge
          // starts; this is how a merge a one-shot round queued, or one behind a cleared hold, runs.
          workflowConfig = roundConfig ?? config
          try {
            await workflows?.recover()
          } catch (error) {
            io.stderr(`yrd: workflows: ${error instanceof Error ? error.message : String(error)}\n`)
          }
          if (stopped()) return 0

          await request.afterRound?.(outcome)
          // The retired-root sweep, once per tick (28481 layer 3, @cto 6eb10b57):
          // the `%23` sibling of this queue root is never written by this code,
          // so any live write there is a client still on the pre-27065 builder.
          // One incident per root — a repeat inside a state is an upsert — and
          // the clearing edge when the newest write ages past a day.
          const retiredRoot = sweepRetiredRoot(workdir)
          if (retiredRoot !== undefined && retiredRoot.unreadable.length > 0) {
            // An incomplete census is a named instrument failure — it may not pass
            // for quiet, and it may not withdraw a standing incident. Name it once
            // per shape; the page below still goes when there is one to send
            // (28481 layer 3, @dev/2 review).
            const key = retiredRootUnreadableKey(
              retiredRoot.kind === "page" ? retiredRoot.notice.root : retiredRoot.root,
              retiredRoot.unreadable,
            )
            if (key !== retiredRootNamed) {
              io.stderr(
                `yrd: the retired root could not be fully read (${retiredRoot.unreadable.join(", ")});` +
                  (retiredRoot.kind === "page"
                    ? " the page names the newest READABLE write, which may not be the newest\n"
                    : " withholding the clearing edge rather than clearing a standing incident on an incomplete census\n"),
              )
              retiredRootNamed = key
            }
          }
          if (retiredRoot?.kind === "page") {
            retiredRootSaid = await sayRetiredRoot(retiredRootSaid, retiredRoot, (reading) =>
              tellRetiredRoot(
                {
                  config,
                  git,
                  repo,
                  targetSha: outcome.target,
                  workdir,
                  tempRoot,
                  ...(env === undefined ? {} : { env }),
                  ...(options.populateReference === undefined ? {} : { populateReference: options.populateReference }),
                },
                reading,
                io,
              ),
            )
          }
          // The gitlink, at the target as this round left it: the round that merged
          // the change moving this yrd's own gitlink is the last one this code runs.
          const after = await reload(outcome.target, {
            lineEmpty: (outcome.waiting?.length ?? 0) === 0,
            held: (outcome.held?.length ?? 0) > 0,
            wakeSeen,
          })
          if (after !== undefined) return after
          if (stopped()) return 0
          // hh #42637: an outbox filled during the sleep is handed over when due, not after the next round. Measured
          // on yrd-hightea (--interval 120): a test-first ask waited 5m45s for the round after it, while .yrd.yml
          // promises "at most once a minute even with no merge".
          const wakeBy = Date.now() + sleepMs
          let outboxLookedAt = 0
          const outboxDue = (): boolean => {
            const now = Date.now()
            if (now - outboxLookedAt < OUTBOX_LOOK_MS) return false
            outboxLookedAt = now
            // A copy: only tellOutboxes records a handover.
            return outboxesDue(outboxContext.config.notify, new Map(outboxTold), now).due.length > 0
          }
          for (;;) {
            const woke = await sleepUntilWoken(
              workdir,
              wakeSeen,
              Math.max(0, wakeBy - Date.now()),
              io,
              request.stop,
              outboxDue,
            )
            if (woke !== "outbox" || stopped()) break
            await tellOutboxes(outboxContext, outboxTold, io)
          }
          if (stopped()) return 0
        }
      } finally {
        if (beat !== undefined) clearInterval(beat)
        offTerminate()
        const stopping = stopped()
        await stopPostMerge()
        if (stopping && publisher.owns && publisher.conflict === undefined) {
          await publishStoppedClaim()
        }
      }
    }
    case "list": {
      /**
       * Journal defects already narrated by this invocation. One-shot, plain
       * watch and interactive pane all refresh through `round` below, so this
       * is the one place a defect is stated, and stated once.
       */
      const said = new Set<string>()
      /**
       * One reading of the queue, rendered. Everything the list and the watch
       * show comes from here, so a refresh cannot show a different table from
       * the one a plain `queue list` would print at the same instant.
       *
       * The commits that went around the queue are rows too (E5), judged at
       * the same captured declaration as the queue reading, so the rows and
       * the reading share one tip and no second reading can disagree with it.
       */
      const listingRequest = request
      type ListingRound<Run extends JournalSummary = JournalRun> = Readonly<{
        rows: readonly WatchRow[]
        /** Every row of the reading in the same lens, whatever the selector narrowed `rows` to. */
        unfiltered: readonly WatchRow[]
        /** The rows that are changes: every row but the drafts, which the document, the selector and the ending never count. */
        changes: readonly WatchRow[]
        observation: GitObservation
        data: unknown
        queue: string
        queues: readonly WatchQueue[]
        pause?: string
        journalAbsent?: string
        /** What was queried and what was left out, when a filter narrowed the rows. */
        scope?: string
        /** The newest run journal and its process, for the RUNNER box. */
        runner: RunnerFacts
        /** Every decision the rows carry, one per run per change and unfiltered, for the STATS box. */
        decisions: readonly RunDecision[]
        /** The rows hold no ending before this instant; absent when --all read everything. */
        readSince?: Date
        /** The queue read the rows came from, so a detail opened later reads the same tip. */
        eventChanges: ReadonlyMap<string, EventChange>
        eventInvalid: EventListingResult["invalid"]
        journals: Journals<Run>
        /** The stop that stands, as the reading derived it. */
        stopped: StopFact | null
        /** The merge-check override table, active and expired entries alike (25296); empty on an event queue. */
        overrides: readonly OverrideFact[]
        /** Which drafts the rows list, the heads of the drafts this repository has not read, and how many older ones fold into a count. */
        drafts?: Readonly<{ window: DraftWindow; unread: readonly string[]; older: number }>
        /** This host's standing submit requests, which no round has imported yet (the intake, not the published queue). */
        requested: number
      }>
      function round(
        declared: CapturedDeclaration,
        draftWindow?: DraftWindow,
        detail?: "include",
      ): Promise<ListingRound>
      function round(
        declared: CapturedDeclaration,
        draftWindow: DraftWindow | undefined,
        detail: "omit",
      ): Promise<ListingRound<JournalSummary>>
      async function round(
        declared: CapturedDeclaration,
        draftWindow: DraftWindow = "7d",
        detail: "include" | "omit" = "include",
      ): Promise<ListingRound<JournalSummary>> {
        const request = listingRequest
        // JSON keeps one row per opened segment and per local run. The human
        // table keeps each branch's current segment only.
        const selectedStore = statusEventStore(declared.config.target.remote)
        if (
          localStatus !== undefined &&
          (await queueFormat(selectedStore, declared.config.target.branch)) === "legacy"
        ) {
          await refuseMissingEventMarker(declared.config.target.remote, declared.config.target.branch)
        }
        const reading = await readEventListing(git, declared.config, repo, workdir, declared.oid, selectedStore, {
          onIssueDiagnosticsUnavailable: (message) => io.stderr("yrd: " + message + "\n"),
          all: request.all,
          ...(request.all === true || request.drafts === true ? {} : { recent: { env } }),
          drafts: request.drafts,
          draftWindow,
          journalDetail: detail,
          onRetry: (message) => io.stderr(message),
        })
        const { journals, all, drafts, observation } = reading
        // 47524: a standing request is no published row, so the line counts it beside the waiting changes (`yrd ls` names them).
        const requested = standingSubmitRequests(workdir, config.target.branch).requested.length
        // The run-history lens is for stats and watch detail. List is the
        // current head of each branch in both output formats; JSON expands
        // that head by run unless --latest selects its single row.
        const unfiltered = watchRows(all, { journals, perRun: options.json === true })
        const listed = watchRows(all, { journals, perRun: options.json === true, latest: request.latest })
        const changes = filterRows(listed, request.terms ?? []).filter((item) => item.row.state !== "draft")
        const rows = filterRows(watchRows(all, { journals }), request.terms ?? [])
        // The published lens: the event projection only, never a journal overlay.
        // Runs are carried once, in execution, so `--json` no longer duplicates a
        // change per run it had on this machine (#28522).
        const publishedRows = filterRows(watchRows(all), request.terms ?? [])
        const documentRows =
          request.drafts === true ? publishedRows : publishedRows.filter((item) => item.row.state !== "draft")
        const diagnosticKeys =
          request.terms === undefined || request.terms.length === 0
            ? undefined
            : new Set(
                changes.flatMap((item) => [
                  journalKey(item.row.branch, item.row.head),
                  ...(item.run === undefined ? [] : [journalKey(item.run.branch, item.run.head)]),
                ]),
              )
        const queue = queueName(config.target, await remoteUrl(git, config.target.remote))
        const diagnostics = journalDiagnostics(journals, diagnosticKeys, () =>
          formatQueueCommand(io, formatStoredQueueAddress(queue), [
            "list",
            ...(request.all === true ? ["--all"] : []),
            ...(request.drafts === true ? ["--drafts"] : []),
            "--json",
          ]),
        )
        if (options.json !== true) narrateJournalReading(io, diagnostics.facts, said, diagnostics.omitted)
        // The stop the reading DERIVED, never the tip's kind: a stuck stop whose
        // change has left the line is over, and a reader must not see it.
        const pause = reading.pause
        const stopped = stopFact(pause)
        const published = await readPublishedRunner(
          git,
          repo,
          config.target.branch,
          config.target.remote,
          reading.runnerTip,
        )
        const localRunner = await readRunnerFacts(workdir)
        const runner: RunnerFacts = { ...localRunner, published }
        const runnerState = runnerOf({ unfiltered, runner, stopped }, new Date()).state
        // The runner's own word decides whether an absent projection is a fault
        // or simply a run that has not written it yet (@yrd/29994).
        const projectionFallback = projectionFallbackReport(localRunner.projectionFallback, localRunner, runnerState)
        // The table and stop come from the same authority read as this listing.
        const overrides = overrideFacts(reading.overrides, Date.now())
        // What was queried, where it looked, and what it left out — said on the
        // screen, not left for the reader to infer from an empty table. Zero
        // rows also names the fields the term was checked against, so a state
        // name that found nothing is told it WAS considered, not skipped —
        // the same message on `--json` as on the page (AC1,
        // a-state-name-filters-to-zero-rows-and-exit-zero).
        const filteredScope =
          request.terms === undefined || request.terms.length === 0
            ? undefined
            : `${String(documentRows.length)} of ${String(listed.filter((item) => item.row.state !== "draft").length)} change(s) match ${request.terms.join(" or ")}` +
              (documentRows.length === 0 ? `. Checked ${FILTER_FIELDS}.` : "")
        const baseScope =
          reading.acquisition === undefined
            ? `Read event change chains in ${queueRefPrefix(config.target.branch)}/changes/ and ${archivedChangesPrefix(config.target.branch)}, branch heads at ${config.target.remote}, and direct target commits after the queue declaration.`
            : `Read ${reading.acquisition.read} of ${reading.acquisition.retained} retained change histories: every nonterminal change and endings within 24 h by recorded ending Time. Global history diagnostics and direct target commits were not checked; use --all for full scope. Draft branches and unlinked journals were not read.`
        const ignoreScope =
          config.ignore.length === 0
            ? undefined
            : `Excluded draft heads matching .yrd.yml ignore: ${config.ignore.map((pattern) => JSON.stringify(pattern)).join(", ")}.`
        const scope = [filteredScope, statusLine(), baseScope, ignoreScope]
          .filter((part) => part !== undefined)
          .join(" ")
        // The page says it in one line, the filter's result first; `--json` keeps the full account (operator,
        // 2026-12-22).
        const pageScope = [
          filteredScope,
          pageAsOf(),
          ...(reading.acquisition === undefined
            ? ["every change, draft branch and direct commit", ignoreScope]
            : ["open changes and the last 24 hours", "--all shows everything"]),
        ]
          .filter((part) => part !== undefined)
          .join(" · ")
        // The journal read's own coverage notes ride inside execution: they are
        // observations of this read, not facts about any change.
        const journal = journalFact(diagnostics)
        const { dir: journalDir, malformed: journalMalformed, ...journalNotes } = journal
        void journalDir
        void journalMalformed
        const execution =
          reading.execution.local === true
            ? localValue({ ...reading.execution.value, ...journalNotes })
            : reading.execution
        // Published runner health and this machine's read stay apart: the merged
        // `runner` above feeds the RUNNER box, while the wire carries the ref's
        // own answer in `published.runner` and the local facts in `localRunner`.
        const { published: _runnerRef, ...localRunnerFacts } = localRunner
        void _runnerRef
        return {
          observation,
          data: {
            schemaVersion: SCHEMA_VERSION,
            ...statusFact(),
            published: {
              // #28195: a listing states a row's warning in ONE summary line — counts by kind, the
              // coverage verdict, the admission-warning event — built from the row's structured notice
              // and never from the reason's prose. `yrd queue show` renders the stored reason in full.
              changes: documentRows.map((item) => {
                const row = publishedChange(item.row)
                return item.row.revertWarning === undefined
                  ? row
                  : { ...row, diagnosticSummary: revertWarningLine(item.row) }
              }),
              stopped,
              // The everyday reader of a stopped line: always present, null while
              // the line runs, so a stop can never be read as absent.
              pause: pause ?? null,
              // Always present: an empty array is "no overrides", never an absent field.
              overrides,
              // The runner ref is read with the queue refs, so it is available on
              // every machine; its own signal variants carry its absence. `state`
              // is the reader-clock judgment over that claim, not a stored value.
              runner: { ...published, state: runnerState },
            },
            execution,
            // This machine's runner read, with the fallback verdict the RUNNER
            // box used to carry only in JSON. Published health stays in
            // published.runner; neither overrides the other.
            localRunner: localValue({
              ...localRunnerFacts,
              ...(projectionFallback === undefined ? {} : { projectionFallbackReport: projectionFallback }),
            }),
            observation,
            scope,
          },
          eventChanges: reading.changes,
          eventInvalid: reading.invalid,
          journals,
          queue,
          // Pre-M8 a repository has exactly one queue: the target's branch, on
          // this repository. M8 turns this list of one into N.
          queues: [{ branch: config.target.branch, label: config.target.branch, path: repo }],
          runner,
          // Every row, per run, whatever the filter: the box counts the queue,
          // not the view, and a change checked twice made two decisions.
          decisions: decisionsOfRows(unfiltered),
          ...(request.all === true ? {} : { readSince: new Date(Date.now() - READ_HORIZON_MS) }),
          ...(pause === undefined ? {} : { pause: pauseLine(pause) }),
          ...(diagnostics.facts.absent === undefined ? {} : { journalAbsent: diagnostics.facts.absent }),
          scope: pageScope,
          rows,
          unfiltered,
          changes,
          stopped,
          overrides,
          requested,
          ...(drafts === undefined
            ? {}
            : {
                drafts: {
                  unread: drafts.undated.map((draft) => draft.head),
                  window: draftWindow,
                  older: drafts.older ?? 0,
                },
              }),
        }
      }
      /**
       * The first sight of the draft heads this repository has not read:
       * fetched ONCE, here in the watch's loader and never in a redraw, so the
       * next round can say who pushed them and when. A head is tried once
       * whether the fetch works or not, so one that cannot be fetched stays
       * "not yet read" rather than failing every round.
       *
       * The heads go in one fetch. One head the remote will not serve (a
       * branch deleted since the round read it) fails that whole fetch, so a
       * failed batch is split in two and each half fetched apart, down to one
       * head: that head alone stays unread, at about two fetches per halving.
       * Two halves that both fail may be the remote's failure rather than a
       * head's, so the remote is asked whether it answers at all before either
       * is split again: a remote that went away costs three fetches and one
       * question, however many heads there are. What stays unread is thrown as
       * ONE error, for the caller to say once. `yrd list` and `yrd queue stats`
       * fetch nothing.
       */
      const sighted = new Set<string>()
      const sightDrafts = async (one: Readonly<{ drafts?: Readonly<{ unread: readonly string[] }> }>) => {
        const fresh = (one.drafts?.unread ?? []).filter((head) => !sighted.has(head))
        if (fresh.length === 0) return
        for (const head of fresh) sighted.add(head)
        let why: unknown
        const worked = async (argv: readonly string[]): Promise<boolean> => {
          try {
            await git(argv)
            return true
          } catch (error) {
            why = error
            return false
          }
        }
        const fetched = (heads: readonly string[]): Promise<boolean> =>
          worked([
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--refmap=",
            config.target.remote,
            ...heads,
          ])
        const answers = (): Promise<boolean> =>
          worked(["ls-remote", "--refs", config.target.remote, `refs/heads/${config.target.branch}`])
        /** The heads of a batch that failed which the remote will not serve, each half tried on its own. */
        const refused = async (heads: readonly string[]): Promise<readonly string[]> => {
          if (heads.length === 1) return heads
          const middle = Math.ceil(heads.length / 2)
          const failed: (readonly string[])[] = []
          for (const half of [heads.slice(0, middle), heads.slice(middle)]) {
            if (!(await fetched(half))) failed.push(half)
          }
          if (failed.length === 2 && !(await answers())) return heads
          const unread: string[] = []
          for (const half of failed) unread.push(...(await refused(half)))
          return unread
        }
        if (await fetched(fresh)) return
        const unread = await refused(fresh)
        if (unread.length === 0) return
        const named = unread.slice(0, 3).map((head) => head.slice(0, 12))
        throw new Error(
          `${String(unread.length)} draft head(s) could not be fetched and stay not yet read ` +
            `(${named.join(", ")}${unread.length > named.length ? ", …" : ""}): ${firstLine(why)}`,
          { cause: why },
        )
      }
      /**
       * The page a human reads, drawn by the watch's own components once
       * (watch-print.tsx): the pause first, the queue's name, the pills, the
       * table in the state colours, the RUNNER box. Reached through a dynamic
       * import so that `--json` and every command that prints no table never
       * load React or silvery's renderer (the cold-graph test pins it).
       */
      const page = async (one: Awaited<ReturnType<typeof round>>): Promise<string> => {
        const { printListing } = await import("./watch-print.tsx")
        const single = one.rows.length === 1 ? one.rows[0] : undefined
        const snapshot = await snapshotOf(one, repositoryHere(io.cwd), selection)
        const formatCommand = (argv: readonly string[]) =>
          formatQueueCommand(io, formatStoredQueueAddress(snapshot.queue), argv)
        const listing = await printListing(snapshot, {
          formatCommand,
          color: io.color === true,
          columns: io.columns ?? 120,
          ...(one.scope === undefined ? {} : { scope: one.scope }),
          ...(single === undefined
            ? {}
            : {
                // Timed at the reading's own instant, as the row's cell is, so the two say one number.
                trailer: [noticeLine(single.row, single.run !== undefined), timingLine(single.row, snapshot.at)].filter(
                  (part) => part !== "",
                ),
              }),
        })
        // Append after the bounded terminal render: recorded warnings must never be clipped by its height.
        const warnedBranches = new Set(
          one.rows.flatMap((item) => (item.row.diagnostic === undefined ? [] : [item.row.branch])),
        )
        const recordedWarningBranches = new Set(
          one.rows.flatMap((item) =>
            (item.row.diagnostics ?? journalFor(item, one.journals)?.diagnostics)?.length ? [item.row.branch] : [],
          ),
        )
        return [
          listing,
          ...one.rows.flatMap((item) => diagnosticLines(item.row, journalFor(item, one.journals))),
          ...[...warnedBranches].map((branch) => `Raw events: ${formatCommand(["queue", "show", branch, "--json"])}`),
          ...[...recordedWarningBranches].map(
            (branch) => `Inspect matching rows: ${formatCommand(["queue", "list", "--all", "--json", branch])}`,
          ),
        ].join("\n")
      }

      if (request.watch !== true) {
        const one = await round(captured, undefined, "omit")
        if (options.json === true) emit(io, true, one.data, "")
        else {
          // The read leaves its garbage (journal text, decoded histories) uncollected, and drawing stacks its own on
          // top: one full collection here took the peak from 439–459 MB to 396–397 MB at the same CPU (28925).
          Bun.gc(true)
          io.stdout(`${await page(one)}\n`)
        }
        if (one.observation.contract === "root-v1" && one.observation.outcome === "invalid") return 2
        // Exit 0 by default even when the filter matched nothing (AC1 ruling):
        // backward compatible, and reversible with one flag rather than a
        // silent break for every existing caller. `--require-match` is that
        // flag, opting a caller into treating the same zero as failure.
        if (request.requireMatch === true && selectedNothing(request.terms, one.changes)) return 1
        return 0
      }

      // A terminal with a keyboard on the other end gets the pane. It is
      // reached through a dynamic import so that `yrd --version`, `yrd submit`
      // and every one-shot queue command never load React or the reconciler at
      // all — the same separation the retired build script named, restored
      // with it.
      if ((options.interactive === true || options.watchSource !== undefined) && options.json !== true) {
        const first = await round(captured, undefined, "omit")
        if (first.observation.contract === "root-v1" && first.observation.outcome === "invalid") {
          io.stderr(`${first.observation.message}\n`)
          return 2
        }
        if (selectedNothing(request.terms, first.changes)) {
          io.stderr(missedSelector(request.terms ?? [], first.queue, first.changes.length))
          return 2
        }
        let ending: YrdCliExitCode | undefined
        // The queue read the LAST round made: a detail opened between rounds
        // reads the same tips the table shows, never a fresher or staler one.
        let eventChanges = first.eventChanges
        let eventInvalid = first.eventInvalid
        let journals = first.journals
        let seen: Readonly<{ drafts?: Readonly<{ unread: readonly string[] }> }> = first
        const formatCommand = (argv: readonly string[]) =>
          formatQueueCommand(io, formatStoredQueueAddress(first.queue), argv)
        const initialSnapshot = await snapshotOf(first, repositoryHere(io.cwd), selection)
        const source: WatchSource = {
          id: first.queue,
          label: formatStoredQueueAddress(first.queue),
          formatCommand,
          resolveRunAddress: async (operand) => {
            const selected = parseQueueAddress(first.queue)
            if (selected.kind !== "remote") {
              throw new Error(`${first.queue}: a local queue has no portable run address`)
            }
            const full = operand.startsWith("#") ? `${formatQueueAddress(selected)}${operand}` : operand
            const address = parseRunAddress(full)
            if (address.queue.canonical !== selected.canonical) {
              throw new Error(`${address.canonical}: selected queue is ${formatQueueAddress(selected)}`)
            }
            const lookup = await lookupRunIndex(
              createEventStore(repo, config.target.remote, selectionFor(git), runnerFor(git).backend),
              address.queue.queue,
              address.number,
            )
            if (lookup.kind === "unknown") {
              throw new Error(
                `${RUN_INDEX_CODES.unknown}: ${address.canonical} has no entry at ${runIndexRef(address.queue.queue)}:${runIndexPath(address.number)} on ${address.queue.transport}; index high-water is ${lookup.knownThrough} (gaps may exist)`,
              )
            }
            return {
              canonical: address.canonical,
              id: lookup.record.id,
              number: lookup.number,
              startedAt: lookup.record.startedAt,
            }
          },
          load: async (asked) => {
            const refreshed = await declaration()
            if (refreshed === undefined) throw new Error(`${targetLabel} no longer carries a .yrd.yml`)
            await sightDrafts(seen)
            const next = await round(refreshed, asked?.draftWindow, "omit")
            seen = next
            if (next.observation.contract === "root-v1" && next.observation.outcome === "invalid") {
              ending = 2
              if (options.watchSource !== undefined) throw new Error(next.observation.message)
              app.unmount()
              io.stderr(`${next.observation.message}\n`)
            }
            eventChanges = next.eventChanges
            eventInvalid = next.eventInvalid
            journals = next.journals
            return snapshotOf(next, repositoryHere(io.cwd), selection)
          },
          loadDiff: (item) => readDiff(git, config, item),
          loadCommandOutput: (command) => Promise.resolve(readCommandOutput(command)),
          open: async (item) => {
            const summary = journalFor(item, journals)
            const detailJournals =
              summary === undefined
                ? undefined
                : readJournals(join(workdir, "logs"), {
                    runIds: [summary.id],
                    branch: summary.branch,
                    runTerminal: (id) => terminalJournalRuns.has(id),
                  })
            if (detailJournals !== undefined) narrateJournalReading(io, detailJournals, said)
            const journal = detailJournals === undefined ? undefined : journalFor(item, detailJournals)
            const journalNote =
              summary === undefined || journal !== undefined
                ? undefined
                : (detailJournals?.absent ??
                  `${summary.branch}@${summary.head}: journal detail unavailable in selected run ${summary.id}; no matching run facts were read`)
            if (item.row.state === "direct") {
              return {
                row: item.row,
                run: runOf(item.row, config.target.branch, [], item.run?.id ?? item.row.run, item.run?.number),
                checks: [],
                ...(journal === undefined ? {} : { journal }),
                ...(journalNote === undefined ? {} : { note: journalNote }),
              }
            }
            const selected = eventChanges.get(item.row.branch)
            const defect = eventInvalid.get(item.row.branch)
            if (defect !== undefined) {
              return Promise.resolve({
                row: item.row,
                run: runOf(item.row, config.target.branch, [], item.run?.id ?? item.row.run, item.run?.number),
                checks: [],
                note: `Raw events: ${formatCommand(["queue", "show", item.row.branch, "--json"])}`,
              })
            }
            if (selected === undefined) throw new Error(`event change ${item.row.branch} left the selected listing`)
            const detail = await openEventDetail(
              git,
              config,
              item,
              config.target.branch,
              repo,
              selected,
              journal,
              workdir,
            )
            const diagnostics = item.row.diagnostics ?? journal?.diagnostics
            const notes = [
              detail.note,
              journalNote,
              ...(item.row.diagnostic === undefined
                ? []
                : [`Raw events: ${formatCommand(["queue", "show", item.row.branch, "--json"])}`]),
              ...(diagnostics?.length
                ? [`Inspect matching rows: ${formatCommand(["queue", "list", "--all", "--json", item.row.branch])}`]
                : []),
            ].filter((note) => note !== undefined)
            return notes.length === 0
              ? detail
              : {
                  ...detail,
                  ...(diagnostics === undefined ? {} : { row: { ...detail.row, diagnostics } }),
                  note: notes.join("; "),
                }
          },
          snapshot: initialSnapshot,
        }
        if (options.watchSource !== undefined) {
          options.watchSource(source)
          return 0
        }
        const { WatchPane } = await import("./watch-pane.tsx")
        const { run } = await import("silvery/runtime")
        const { createElement } = await import("react")
        const { WATCH_RUN_OPTIONS } = await import("./watch-run-options.ts")
        using _crash = await (await import("./watch-crash-record.ts")).installWatchCrashRecord()
        const app = await run(
          createElement(WatchPane, {
            ...source,
            snapshot: initialSnapshot,
            intervalMs: Math.max(1, request.intervalSeconds ?? 5) * 1000,
            onEnding:
              request.terms === undefined || request.terms.length === 0
                ? undefined
                : (code) => {
                    if (ending !== undefined) return
                    ending = code
                    app.unmount()
                  },
          }),
          WATCH_RUN_OPTIONS,
        )
        await app.waitUntilExit()
        return ending ?? 0
      }

      // The watch. A selector runs to an ending and exits with the ending's
      // code, exactly as `yrd check` does (0 pass, 1 fail, 2 stuck); with no
      // selector there is nothing to run TO, so it refreshes until it is
      // stopped and exits 0.
      const selected = request.terms !== undefined && request.terms.length > 0
      const interval = Math.max(1, request.intervalSeconds ?? 5) * 1000
      const stopped = (): boolean => request.stop?.aborted === true
      let first = true
      let declared = captured
      /** Wait out one interval, then re-read the declaration the next tick reads. */
      const pauseAndRefresh = async (): Promise<YrdCliExitCode | undefined> => {
        await new Promise((resolve) => {
          setTimeout(resolve, interval)
        })
        if (stopped()) return 0
        const refreshed = await declaration()
        if (refreshed === undefined) return noQueueOnTarget(targetLabel)
        declared = refreshed
        return undefined
      }
      /**
       * One listing round, taking the ONE failure a watch survives (28941): a
       * queue too hot for a single reading says the exhaustion and the loop takes
       * its next tick — a watch is a LOOP and a hot queue must never end one.
       * Every other failure still ends the watch.
       */
      const roundOrSayExhausted = async (): Promise<ListingRound<JournalSummary> | undefined> => {
        try {
          return await round(declared, undefined, "omit")
        } catch (error) {
          if (!(error instanceof EventRefsAcquireExhausted || error instanceof EventRefsMoved)) throw error
          io.stderr(`yrd: ${error.message}\n`)
          return undefined
        }
      }
      for (;;) {
        const one = await roundOrSayExhausted()
        if (one === undefined) {
          const ended = await pauseAndRefresh()
          if (ended !== undefined) return ended
          continue
        }
        // A selector that matches nothing would otherwise wait forever for a
        // change that is not there. It is refused loudly, with what was asked
        // for and where it was looked for.
        if (first && selectedNothing(request.terms, one.changes)) {
          io.stderr(missedSelector(request.terms ?? [], one.queue, one.changes.length))
          return 2
        }
        first = false
        // A real terminal is redrawn in place; a pipe or a test keeps every
        // round, because a watch whose output is being read later is a log —
        // and a log's rounds carry the instant they were printed: the
        // `updated HH:MM:SS` stamp of the retired watch (item 30), under the
        // queue's name, where the live pane shows the RUNNER timer instead.
        if (io.color === true) io.stdout("\u001b[H\u001b[2J")
        if (options.json === true) emit(io, true, one.data, "")
        else io.stdout(`${stampRound(await page(one), shownQueueAddress(one.queue), new Date())}\n`)
        if (one.observation.contract === "root-v1" && one.observation.outcome === "invalid") return 2
        if (selected) {
          const ending = endingCode(one.changes.map((row) => row.row.state))
          if (ending !== undefined) return ending
        }
        if (stopped()) return 0
        const ended = await pauseAndRefresh()
        if (ended !== undefined) return ended
        // The drafts are not what a selector waits on: a head that cannot be
        // fetched is said, once, and never ends the watch or changes its code.
        await sightDrafts(one).catch((error: unknown) => {
          io.stderr(`yrd: ${firstLine(error)}\n`)
        })
      }
    }
    case "check": {
      // `yrd check <name>`: the named checks as the target declares them, run
      // in a FRESH WORKTREE OF HEAD exactly as a queue run does, in the
      // queue's order and stopping where the queue would stop. The exit is the
      // result: 0 pass, 1 fail, 2 stuck.
      //
      // It ran in the invoking tree until this was measured. A checkout whose
      // dependencies are symlinked from elsewhere judges that checkout rather
      // than the commit: an uncommitted `error TS2322` there failed
      // `yrd check typecheck` while HEAD was clean, and a worktree of HEAD
      // would have passed. That is the whole point of the command — a seat
      // must be able to see what the queue will see — so the invoking tree is
      // exactly the one place it must not look.
      const specs = request.names.map((name) => {
        const spec = config.checks.find((check) => check.name === name)
        if (spec === undefined) {
          throw new Error(
            `${name} is not a check the target declares (declared: ${config.checks.map((check) => check.name).join(", ") || "none"})`,
          )
        }
        return spec
      })
      // Every name is resolved before a worktree is built: an unknown check
      // should refuse instantly, not after materializing submodules.
      const head = (await git(["rev-parse", "HEAD"])).trim()
      // Uncommitted work is NOT judged, and saying so is the point. Silently
      // measuring HEAD while a seat believes its working tree was checked is
      // the same class of mismatch this command exists to remove.
      const dirty = (await git(["status", "--porcelain", "--untracked-files=no"])).trim()
      const unjudged =
        dirty === ""
          ? ""
          : `\n${String(dirty.split("\n").length)} uncommitted path(s) were NOT judged; this measured HEAD ${head.slice(0, 12)}`
      // One run of checks, under the one layout a queue run writes (run.ts):
      // its worktree at `<workdir>/worktrees/<run>/check/<sha12>`, its logs at
      // `<workdir>/checks/<change>/<run>/check/<name>.log`, its temporary files
      // under `<workdir>/tmp`. The run id is what keeps two of them apart, so a
      // check log is written once and never replaced — two seats checking at
      // once, or one seat checking twice, keep both readings instead of the
      // second silently overwriting the first (24101).
      //
      // The change is the one this checkout would submit: the branch it stands
      // on at the head it stands at, so a seat's own check and the queue's own
      // read of the same change sit at the same path. A detached HEAD says
      // `HEAD` and is still a name nothing else takes.
      // Local check witnesses are retained without creating a queue admission history.
      const journal = openLog(join(workdir, "logs", "check"))
      const run = journal.id
      // THE HEADER FIRST, as a queue run writes its own (@i/10-yrd/24470). All
      // five fields are known before the log is even open, so a check that
      // throws while materializing its tree leaves a journal that still says
      // which change at which base it was for, rather than one a reader has to
      // call malformed.
      journal.write({
        kind: "run",
        command: "check",
        target: targetLabel,
        base: captured.oid,
        config: config.blob,
        head,
        pid: process.pid,
      })
      const gitOptions = {
        env: options.env,
        openOutput: journal.openGitOutput,
        onInvocation: journal.writeGitInvocation,
      }
      const checkGit = gitIn(repo, undefined, selection, gitOptions)
      const materializations: Array<{
        path: string
        mode: "full" | "sparse"
        omittedPaths: readonly string[]
        omittedTrackedFiles: number
        allocatedBytes: number | "unknown"
        allocationFailure?: string
        role?: "program" | "subject"
      }> = []
      let plannedOmissions: readonly string[] | undefined
      const recordMaterialization = async (
        path: string,
        omittedPaths: readonly string[],
        omittedTrackedFiles: number,
        role?: "program" | "subject",
      ): Promise<void> => {
        const started = Date.now()
        let allocationFailure: string | undefined
        const allocatedBytes = await environmentBytes(path, (reason) => {
          allocationFailure = reason
        })
        const receipt = {
          path,
          mode: omittedPaths.length === 0 ? ("full" as const) : ("sparse" as const),
          omittedPaths,
          omittedTrackedFiles,
          allocatedBytes,
          ...(allocationFailure === undefined ? {} : { allocationFailure }),
          ...(role === undefined ? {} : { role }),
        }
        materializations.push(receipt)
        journal.write({ kind: "step", name: "check materialization", head, ms: Date.now() - started, ...receipt })
      }
      try {
        const tree = await checkedTree(repo, captured.oid, undefined, selection, gitOptions)
        if (tree.candidate !== head) throw new Error(`check subject moved: expected ${head}, read ${tree.candidate}`)
        const pathGit = {
          run: async (request: { repo: string; args: readonly string[] }) => ({
            code: 0,
            stdout: await checkGit.at(request.repo)(request.args),
            stderr: "",
          }),
        }
        const declaredDirectories = new Set<string>()
        for (const spec of specs) {
          if (spec.programRoot === true) continue
          for (const directory of spec.omitCheckoutDirectories ?? []) {
            if (declaredDirectories.has(directory)) continue
            const entry = await readCommitPath(pathGit, repo, head, directory).catch((error: unknown) => {
              throw new Error(
                `${spec.name}: omitCheckoutDirectories cannot read path ${JSON.stringify(directory)} at ${head}: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              )
            })
            if (entry?.type !== "tree") {
              throw new Error(
                `${spec.name}: omitCheckoutDirectories path ${JSON.stringify(directory)} not a directory in tree at ${head}`,
              )
            }
            declaredDirectories.add(directory)
          }
        }
        const omissions = [...declaredDirectories]
          .filter((directory) =>
            specs.every((spec) => spec.programRoot !== true && spec.omitCheckoutDirectories?.includes(directory)),
          )
          .sort()
        plannedOmissions = omissions
        const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim()
        const logDir = join(workdir, "checks", changeName({ branch, head }), run, "check")
        // The worktrees root of this run, claimed before anything is made in it:
        // a queue run reaps the worktrees of runs that are no longer alive, and
        // reads a directory with no pid file as one of them (worktree.ts).
        const worktrees = join(workdir, "worktrees", run)
        mkdirSync(worktrees, { recursive: true })
        claimWorktrees(worktrees)
        // Prepared exactly as a queue run prepares one: materialized, the
        // declaration's setup run once, and told the same three values.
        let prepared: Awaited<ReturnType<typeof prepareWorktree>> | undefined
        const results: CheckResult[] = []
        try {
          for (const spec of specs) {
            let result: CheckResult
            if (spec.programRoot === true) {
              result = await programRootCheck({
                git: checkGit,
                repo,
                targetSha: captured.oid,
                tree,
                spec,
                branch,
                head,
                phase: "check",
                root: join(worktrees, "program", "check", head.slice(0, 12), spec.name),
                logDir,
                tmpdir: tempRoot,
                log: journal,
                env: options.env,
                selection,
                gitOptions,
                populateReference: options.populateReference,
                reportGitAuthCure: io.reportGitAuthCure,
                plumbing: options.log?.child("worktree"),
                setup: config.setup,
                observeWorktree: (path, role) => recordMaterialization(path, [], 0, role),
              })
            } else {
              // Legacy checks keep their existing shared HEAD tree and shell semantics.
              // An opted-in-only invocation must not prepare an unused third root.
              if (prepared === undefined) {
                prepared = await prepareWorktree(checkGit, repo, head, join(worktrees, "check", head.slice(0, 12)), {
                  env: options.env,
                  populateReference: options.populateReference,
                  reportGitAuthCure: io.reportGitAuthCure,
                  selection,
                  gitOptions,
                  plumbing: options.log?.child("worktree"),
                  targetSha: captured.oid,
                  ...(omissions.length === 0 ? {} : { omitCheckoutDirectories: omissions }),
                  ...(config.setup === undefined ? {} : { setup: { logDir, run: config.setup, tmpdir: tempRoot } }),
                })
                await recordMaterialization(prepared.path, omissions, prepared.omittedTrackedFiles ?? 0)
              }
              result = await runCheck({
                cwd: prepared.path,
                env: options.env,
                logDir,
                spec,
                tmpdir: tempRoot,
                tree: prepared.tree,
              })
            }
            results.push(result)
            if (result.result !== "pass") break
          }
        } finally {
          try {
            if (prepared !== undefined) {
              try {
                await discardWorktree(prepared)
              } catch (error: unknown) {
                // Cleanup retains its refused tree; it cannot replace the check's own verdict.
                io.stderr(
                  `yrd: check worktree ${prepared.path} was not removed: ${error instanceof Error ? error.message : String(error)}; inspect the retained worktree before retrying cleanup\n`,
                )
              }
            }
          } finally {
            // 28661 C4: this used to be `rmSync(worktrees, { recursive: true })`, which walked straight past
            // the private-store refusal `discardWorktree` just reported and deleted the kept checkout anyway.
            removeWorktreeRunScaffold(worktrees)
          }
        }
        emit(
          io,
          options.json,
          {
            checks: results,
            command: "check",
            head,
            materializations,
            ...(dirty === "" ? {} : { uncommitted: dirty.split("\n").length }),
          },
          `${results.map((result) => `${result.name} ${result.result} exit=${String(result.exit)} ${String(result.durationMs)} ms (log ${result.log})${result.why === undefined ? "" : `: ${result.why}`}`).join("\n")}${unjudged}${materializations.map(({ mode, omittedTrackedFiles, allocatedBytes, allocationFailure, role, omittedPaths }) => `\ncheckout${role === undefined ? "" : ` ${role}`} ${mode}, ${omittedTrackedFiles} omitted tracked files, ${allocatedBytes} allocated bytes${omittedPaths.length === 0 ? "" : ` (${omittedPaths.join(", ")})`}${allocationFailure === undefined ? "" : ` (${allocationFailure})`}`).join("")}`,
        )
        return results.some((result) => result.result === "stuck")
          ? 2
          : results.some((result) => result.result === "fail")
            ? 1
            : 0
      } catch (error) {
        journal.write({
          kind: "warning",
          head,
          name: "check",
          reason: error instanceof Error ? error.message : String(error),
          ...(materializations.length === 0 && plannedOmissions !== undefined
            ? {
                mode: plannedOmissions.length === 0 ? "full" : "sparse",
                requestedOmissions: plannedOmissions,
                allocatedBytes: "unknown",
              }
            : {}),
        })
        throw error
      } finally {
        // A sweep that cannot run must not replace the check's verdict, so it is reported, never thrown and never
        // swallowed: the refs it could not list stay behind until the next check's opening sweep (27258 AC2).
        await sweepCheckRefs(checkGit).catch((error: unknown) => {
          io.stderr(
            `yrd: check refs were not swept; refs/yrd-check/* may remain until the next yrd check: ${error instanceof Error ? error.message : String(error)}\n`,
          )
        })
      }
    }
    case "stats": {
      // The same reading `queue list` prints, then the numbers (@i/10-yrd/24164):
      // one row per run per change, exactly the rows the watch and the list
      // show, so a stat can never disagree with the table it summarizes.
      const now = request.now ?? new Date()
      // `--since` is exactly one instant: a duration back from now, an instant
      // as written, or a commit's COMMITTER date; the stats carry which.
      let window: Readonly<{ since: Date; sinceFrom: SinceOrigin }> | undefined
      if (request.since !== undefined) {
        const parsed = parseSince(request.since, now)
        if (parsed !== undefined) {
          window = { since: parsed.at, sinceFrom: { asked: request.since, kind: parsed.kind } }
        } else {
          const committed = await instantOfCommit(
            repo === callerRepo ? git : gitIn(callerRepo, undefined, selection, { env }),
            request.since,
          )
          if (committed === undefined) {
            io.stderr(
              `yrd: --since ${request.since} is not a duration (3h, 45m, 2d, 1w), an instant, or a commit this repository has\n`,
            )
            return 2
          }
          window = { since: committed, sinceFrom: { asked: request.since, kind: "commit" } }
        }
      }
      // Stats applies its own --since window to the drafts below, so it reads every draft (26014), and reads the
      // run journals of that same window, so a decision inside it is never left uncounted (28925).
      const statsSince = window?.since ?? new Date(now.getTime() - READ_HORIZON_MS)
      // hh #40878: stats reads the local store like list, so it checks the format on that store as list does.
      const statsStore = statusEventStore(config.target.remote)
      if (localStatus !== undefined && (await queueFormat(statsStore, config.target.branch)) === "legacy") {
        await refuseMissingEventMarker(config.target.remote, config.target.branch)
      }
      const reading = await readEventListing(git, config, repo, workdir, captured.oid, statsStore, {
        onIssueDiagnosticsUnavailable: (message) => io.stderr("yrd: " + message + "\n"),
        all: true,
        draftWindow: "all",
        journalSinceMs: now.getTime() - statsSince.getTime(),
      })
      if (reading.observation.contract === "root-v1" && reading.observation.outcome === "invalid") {
        io.stderr(`${reading.observation.message}\n`)
        return 2
      }
      const { journals } = reading
      // The counts below are read from the same rows; a row the journal could
      // not be read for must not make an understated stat look measured.
      if (options.json !== true) narrateJournalReading(io, journals, new Set())
      // Per RUN: `queue stats` counts decisions, and one change can carry several.
      const rows = watchRows(reading.document, {
        journals,
        perRun: true,
      })
      // Pushed, never submitted: the drafts (the KPI ruling on 24163), from the
      // one derivation over this same reading and the same window. Nothing is
      // fetched, so a head never read here counts as undated.
      const draftSince = statsSince
      const drafts = {
        dated: reading.drafts.dated.filter((draft) => {
          if (draft.committedAt === undefined) {
            throw new Error(`event draft ${draft.branch}@${draft.head} has no committer date`)
          }
          return draft.committedAt >= draftSince
        }),
        undated: reading.drafts.undated,
      }
      const stats = queueStats(rows, [...drafts.dated, ...drafts.undated], {
        now,
        ...window,
        ...(request.by === undefined ? {} : { by: request.by }),
      })
      const name = queueName(config.target, await remoteUrl(git, config.target.remote))
      // The counts ride inside `executionStats`, marked with whether this machine's
      // journal read could support them: an absent or unreadable journal makes the
      // derived aggregate local:false with the read's own reason, while the window,
      // the drafts and their provenance stay published facts (#28522).
      const { total, groups, ...publishedStats } = stats
      const journal = journalFact(journalDiagnostics(reading.journals))
      const { dir: journalDir, malformed: journalMalformed, ...journalNotes } = journal
      void journalDir
      void journalMalformed
      const execution =
        reading.execution.local === true
          ? localValue({ ...reading.execution.value, ...journalNotes })
          : reading.execution
      const executionStats =
        reading.execution.local === true ? localValue({ total, groups }) : localAbsent(reading.execution.why)
      emit(
        io,
        options.json,
        {
          schemaVersion: SCHEMA_VERSION,
          queue: name,
          ...publishedStats,
          execution,
          executionStats,
          observation: reading.observation,
        },
        formatQueueStats(stats, name),
      )
      return 0
    }
    case "ls": {
      const selectedStore = statusEventStore(config.target.remote)
      if (localStatus !== undefined && (await queueFormat(selectedStore, config.target.branch)) === "legacy") {
        await refuseMissingEventMarker(config.target.remote, config.target.branch)
      }
      const reading = await readEventListing(git, config, repo, workdir, captured.oid, selectedStore, {
        onIssueDiagnosticsUnavailable: (message) => io.stderr("yrd: " + message + "\n"),
        all: true,
        drafts: true,
        draftWindow: "all",
        // #38870: the listing prints no command or step, so a summary read serves it — and a summary read is served by
        // the compact projection instead of the raw journal, which is 1/16th the bytes (8 kB against 129 kB here).
        // It was `include`, so every round in the window paid a full raw read: 1.1 GB per call on a 14-row queue.
        journalDetail: "omit",
        // #38870: and it opens only the rounds its PRINTED rows name — the fold sees 14,445 changes, the page shows
        // 288. A round the page cannot draw is counted as unread by the narration, never read to prove it absent.
        journalRowIncluded: (row) => groupOfRow(row, request.now ?? new Date()) !== undefined,
        issueDiagnosticsNotBefore: new Date((request.now ?? new Date()).getTime() - READ_HORIZON_MS),
      })
      if (options.json !== true) narrateJournalReading(io, reading.journals, new Set())
      if (reading.observation.contract === "root-v1" && reading.observation.outcome === "invalid") return 2

      const unfiltered = watchRows<JournalSummary>(reading.all, { journals: reading.journals })
      const filtered = filterLsRows(unfiltered, request.terms ?? [])

      const queue = queueName(config.target, await remoteUrl(git, config.target.remote))
      const baseScope = `Read event change chains in ${queueRefPrefix(config.target.branch)}/changes/ and ${archivedChangesPrefix(config.target.branch)}, branch heads at ${config.target.remote}, and direct target commits after the queue declaration.`
      const ignoreScope =
        config.ignore.length === 0
          ? undefined
          : `Excluded draft heads matching .yrd.yml ignore: ${config.ignore.map((pattern) => JSON.stringify(pattern)).join(", ")}.`
      const filteredScope =
        request.terms === undefined || request.terms.length === 0
          ? undefined
          : `${String(filtered.length)} of ${String(unfiltered.length)} change(s) match ${request.terms.join(" or ")}` +
            (filtered.length === 0 ? `. Checked ${LS_FILTER_FIELDS}.` : "")
      const scopeParts = [filteredScope, statusLine(), baseScope, ignoreScope].filter((part) => part !== undefined)
      const scope = scopeParts.length === 0 ? undefined : scopeParts.join(" ")

      const lsResult = queueLs(filtered, {
        queueName: queue,
        scope,
        now: request.now,
        /** #38870: the rounds this read did not open stay named, never counted as read. */
        ...(reading.journals.unread === undefined ? {} : { unreadRounds: reading.journals.unread }),
      })

      // hh 42589 (@chief 5b8feaf4): a local submit request is the only record until a round imports it, so ls names
      // it in its own section instead of leaving the branch in none (it read as a silent drop for 4m45s).
      const terms = request.terms ?? []
      const standing = standingSubmitRequests(workdir, config.target.branch)
      const requested = standing.requested.filter(
        (row) => terms.length === 0 || terms.some((term) => row.branch.includes(term)),
      )
      // An unreadable file has no branch to filter by, so it is always listed.
      const unreadable = [
        ...standing.unreadable,
        ...listQuarantinedRequests(workdir).map((row) => ({
          file: row.file,
          reason: `set aside ${row.at} as a ${row.kind} (${quarantinedRequestEffect(row)}): ${row.reason}`,
        })),
      ]
      if (options.json === true) {
        emit(
          io,
          true,
          {
            ...lsResult,
            requested: requested.map((row) => localValue(row)),
            unreadableRequests: unreadable.map((row) => localValue(row)),
          },
          "",
        )
      } else {
        io.stdout(`${formatQueueLs(lsResult)}\n`)
        if (requested.length > 0) {
          const lines = requested.map(
            (row) =>
              `  ${row.branch}  ${row.head.slice(0, 12)}  ${row.submitter}  filed ${row.requestedAt} (request ${row.id})`,
          )
          io.stdout(
            `requested: ${String(requested.length)} local submit request(s) no round has imported yet (this host's ` +
              `intake, not the published queue)\n${lines.join("\n")}\n`,
          )
        }
        if (unreadable.length > 0) {
          io.stdout(
            `requested, unreadable: ${String(unreadable.length)} local request file(s) this host cannot read; ` +
              `inspect or remove each\n${unreadable.map((row) => `  unreadable request ${row.file}: ${row.reason}`).join("\n")}\n`,
          )
        }
      }

      if (request.requireMatch === true && selectedNothing(request.terms, filtered)) return 1
      return 0
    }
    case "show": {
      const scopeFile = request.currentDeliveryScope
      let currentOpenIssues: EventListingOptions["currentOpenIssues"]
      if (scopeFile !== undefined) {
        const resolveScope = io.resolveCurrentDeliveryScope
        if (
          request.compact !== true ||
          request.all !== true ||
          options.json !== true ||
          localStatus === undefined ||
          request.branch !== undefined ||
          request.markdown === true ||
          resolveScope === undefined
        ) {
          io.stderr(
            "yrd: queue show --current-delivery-scope requires --all --json --compact and a host scope reader on the local queue mirror\n",
          )
          return 2
        }
        currentOpenIssues = (archivedIssueIds) => resolveScope(scopeFile, archivedIssueIds)
      }
      if (request.compact === true && (request.all !== true || options.json !== true || request.branch !== undefined)) {
        io.stderr("yrd: queue show --compact requires --all --json without a branch\n")
        return 2
      }
      if (request.all === true && request.branch !== undefined) {
        io.stderr("yrd: queue show --all cannot take a branch\n")
        return 2
      }
      if (request.all === true && options.json !== true) {
        io.stderr("yrd: queue show --all requires --json\n")
        return 2
      }
      if (request.all !== true && request.branch === undefined) {
        io.stderr("yrd: queue show needs a branch or --all --json\n")
        return 2
      }
      if (options.json !== true) io.stdout(`${statusLine()}\n`)
      {
        const selectedStore = statusEventStore(config.target.remote)
        if (localStatus !== undefined && (await queueFormat(selectedStore, config.target.branch)) === "legacy") {
          await refuseMissingEventMarker(config.target.remote, config.target.branch)
        }
        const reading = await readEventListing(git, config, repo, workdir, captured.oid, selectedStore, {
          onIssueDiagnosticsUnavailable: (message) => io.stderr("yrd: " + message + "\n"),
          all: true,
          directHistory: request.all === true,
          ...(currentOpenIssues === undefined ? {} : { currentOpenIssues }),
          ...(request.compact === true ? { skipJournals: true } : {}),
          ...(request.noAnnotations === true ? { noAnnotations: true } : {}),
          ...(request.all === true ? {} : { branch: request.branch }),
        })
        if (reading.observation.contract === "root-v1" && reading.observation.outcome === "invalid") {
          io.stderr(`${reading.observation.message}\n`)
          return 2
        }
        const name = queueName(config.target, await remoteUrl(git, config.target.remote))
        const branches =
          request.all === true
            ? [
                ...new Set([
                  ...reading.history.keys(),
                  ...reading.all.filter((row) => row.state !== "direct").map((row) => row.branch),
                ]),
              ].sort()
            : [request.branch as string]
        const changeHistories = branches.flatMap((branch) => {
          const selected = reading.changes.get(branch)
          const history = reading.history.get(branch)
          if (selected !== undefined && (selected.tip === undefined || history === undefined || history.length === 0)) {
            throw new Error(`event listing for ${branch} lost its selected change history`)
          }
          if (history !== undefined) {
            return history.map(({ row, events }, index) => ({
              ...row,
              queue: config.target.branch,
              events,
              ...(index === 0 ? { notices: selected?.notices ?? {} } : {}),
            }))
          }
          const row = reading.all.find((candidate) => candidate.branch === branch)
          if (row === undefined) {
            if (reading.invalid.has(branch)) throw new Error(`event listing for ${branch} lost its invalid row`)
            return []
          }
          return [
            {
              ...row,
              queue: config.target.branch,
              events: reading.invalid.get(branch)?.events ?? [],
            },
          ]
        })
        const directHistories =
          request.all === true
            ? reading.all
                .filter((row) => row.state === "direct")
                .map((row) => ({ ...row, queue: config.target.branch, events: [] }))
            : []
        const histories = [...changeHistories, ...directHistories]
        const scope =
          reading.currentScope !== undefined
            ? `current: ${reading.currentScope.openIssueCount} open IDs, ${reading.currentScope.archivedChainCount} archived chains read. Read every live chain. Historical direct accounting is outside this reading.`
            : request.all === true
              ? `Read all event change chains in ${queueRefPrefix(config.target.branch)}/changes/ and ${archivedChangesPrefix(config.target.branch)}, and direct target commits at ${config.target.remote}; draft branches are outside this reading.`
              : `Read ${changesRef(config.target.branch, request.branch as string)} and ${archivedChangesPrefix(config.target.branch)}${request.branch as string} at ${config.target.remote}; draft branches are outside this reading.`
        if (request.compact === true) {
          emit(
            io,
            true,
            {
              schemaVersion: SCHEMA_VERSION,
              ...statusFact(),
              queue: name,
              detail: "compact",
              ...(request.noAnnotations === true ? { omitted: ["subjects", "postMergeIssueDiagnostics"] } : {}),
              published: {
                // The event chains and their ids only: a compact reading names what the
                // refs record, and its scope says neither checks nor journals were read.
                changes: histories.map(({ events, ...history }) => ({
                  ...publishedChange(history),
                  events: events.map(({ id }) => ({ id })),
                })),
                stopped: stopFact(reading.pause),
              },
              execution: reading.execution,
              localRunner: localValue(await readRunnerFacts(workdir)),
              observation: reading.observation,
              scope: `${scope} Event IDs are included; check views and run journals were not read.`,
            },
            "",
          )
          return 0
        }
        const views = new Map<Row, Readonly<{ checks: readonly CheckView[]; note?: string }>>()
        for (const history of histories) {
          const run = reading.journals.runs.get(journalKey(history.branch, history.head))?.[0]
          const live =
            run?.running === undefined
              ? undefined
              : {
                  name: run.running.name,
                  ...(run.running.log === undefined ? {} : { log: run.running.log }),
                }
          if (history.format === "event") {
            views.set(history, await eventCheckViews(git, config, history, history.events, live, run?.checks, workdir))
          } else {
            const declared = await declarationFor(git, config, history.base)
            views.set(history, {
              checks: checksOf([], endingOf(history), declared.checks, live, run?.checks),
              ...(declared.note === undefined ? {} : { note: declared.note }),
            })
          }
        }
        const selectedBranches = new Set(branches)
        const historicalDiagnostics = new Set(
          histories.flatMap((row) => (row.diagnostic === undefined ? [] : [row.diagnostic])),
        )
        const projectedWarnings =
          options.json === true
            ? []
            : reading.all.flatMap((row) =>
                row.diagnostic === undefined || !selectedBranches.has(row.branch)
                  ? []
                  : [{ branch: row.branch, diagnostic: row.diagnostic }],
              )
        const extraDiagnostics = [...new Set(projectedWarnings.map((row) => row.diagnostic))]
          .filter((diagnostic) => !historicalDiagnostics.has(diagnostic))
          .map((diagnostic) => `  diagnostic: ${diagnostic}`)
        const inspectionLines =
          options.json === true
            ? []
            : [...new Set(projectedWarnings.map((row) => row.branch))].map(
                (branch) =>
                  `Raw events: ${formatQueueCommand(io, formatStoredQueueAddress(name), ["queue", "show", branch, "--json"])}`,
              )
        // The published histories keep their event chains, endings and the checks the
        // refs declare; the journal read's own notes and this machine's runner read
        // ride beside them, marked local, so neither can be mistaken for a published
        // fact (#28522).
        const journal = journalFact(journalDiagnostics(reading.journals))
        const { dir: journalDir, malformed: journalMalformed, ...journalNotes } = journal
        const retireRequest =
          request.branch === undefined ? undefined : retireRequestFor(workdir, config.target.branch, request.branch)
        // hh 42589 (@chief 5b8feaf4): a submit request that no round has imported yet is the only record of it.
        const submitRequest =
          request.branch === undefined ? undefined : submitRequestFor(workdir, config.target.branch, request.branch)
        const requestLines = [
          ...(submitRequest === undefined ? [] : [`${request.branch}: ${submitRequestLine(submitRequest)}`]),
          ...(retireRequest === undefined ? [] : [`${request.branch}: ${retireRequestLine(retireRequest)}`]),
        ]
        void journalDir
        void journalMalformed
        const execution =
          reading.execution.local === true
            ? localValue({ ...reading.execution.value, ...journalNotes })
            : reading.execution
        emit(
          io,
          options.json,
          {
            schemaVersion: SCHEMA_VERSION,
            ...statusFact(),
            queue: name,
            published: {
              changes: histories.map((history) => {
                const view = views.get(history)
                const { events, ...row } = history
                return {
                  ...publishedChange(row),
                  events,
                  ...(view?.checks === undefined || view.checks.length === 0 ? {} : { checks: view.checks }),
                  ...(view?.note === undefined ? {} : { checksNote: view.note }),
                }
              }),
              stopped: stopFact(reading.pause),
            },
            execution,
            localRunner: localValue(await readRunnerFacts(workdir)),
            ...(submitRequest === undefined ? {} : { submitRequest: localValue(submitRequest) }),
            ...(retireRequest === undefined ? {} : { retireRequest: localValue(retireRequest) }),
            observation: reading.observation,
            scope,
          },
          histories.length === 0 && requestLines.length > 0
            ? requestLines.join("\n")
            : histories.length === 0
              ? `no change for ${request.branch} on ${name}. ${scope}`
              : [
                  ...requestLines,
                  histories
                    .map((history, index) => {
                      const { events, ...row } = history
                      const view = views.get(history)
                      // #28195: the row’s stored diagnostic is its reverted-paths reason, and `show` renders
                      // that reason in FULL exactly once, from the event that carries it. The raw event line
                      // below states the same finding as the one-line summary, so the report is neither
                      // dropped nor printed twice; `list` shows that one line and never the full reason.
                      const reverted = events.flatMap((event) => {
                        if (event.type !== "admission-warning") return []
                        if (event.props.find(([key]) => key === "Warning-Kind")?.[1] !== "reverted-paths") return []
                        const reason = event.props.find(([key]) => key === "Reason")?.[1]
                        return reason === undefined ? [] : [reason]
                      })
                      return [
                        rowLine({ row }),
                        ...(view?.note === undefined ? [] : [`  (${view.note})`]),
                        ...(view?.checks ?? []).flatMap(checkLines),
                        ...(row.diagnostic === undefined ? [] : [`  diagnostic: ${row.diagnostic}`]),
                        ...(reverted.length === 0 ? [] : [`  diagnostic: ${reverted.join("; ")}`]),
                        `  queue: ${config.target.branch}`,
                        // #41915 (@cto f2c0bb3b): the GO this opening holds, by its Tribe id, newest submit's.
                        ...events
                          .flatMap((event) => event.props.filter(([key]) => key === "Cto-Verdict").map(([, id]) => id))
                          .slice(-1)
                          .map((id) => `  verdict: Tribe ${id}, the GO this opening holds`),
                        ...events.map((event) => {
                          const at = event.props.find(([key]) => key === "Time")?.[1]
                          const reason = event.props.find(([key]) => key === "Reason")?.[1]
                          const summarised =
                            event.type === "admission-warning" &&
                            event.props.find(([key]) => key === "Warning-Kind")?.[1] === "reverted-paths"
                          // A warning the row’s own `diagnostic:` line already states is not repeated here: a
                          // reverted-paths reason is printed there in full, and a policy or could-not-judge
                          // sentence is folded into it. The raw JSON keeps every stored Reason verbatim.
                          // The folded sentence is matched as a WHOLE `; `-separated segment that names the
                          // admission and ends at the reason, never a bare substring: a short event reason
                          // that merely occurs inside a longer, unrelated diagnostic must still print.
                          const stated =
                            reason !== undefined &&
                            (reverted.includes(reason) ||
                              (row.diagnostic !== undefined &&
                                row.diagnostic
                                  .split("; ")
                                  .some((part) => part.startsWith("admission ") && part.endsWith(`: ${reason}`))))
                          const detail = summarised
                            ? row.revertWarning === undefined
                              ? "the stored reason is the diagnostic above"
                              : revertWarningLine(row)
                            : stated
                              ? "the stored reason is the diagnostic above"
                              : reason
                          return `  ${at ?? "Time absent"} ${event.type}${event.writer == null ? "" : ` by ${event.writer}`}${detail === undefined ? "" : ` — ${detail}`}`
                        }),
                        ...(index !== 0 ||
                        request.branch === undefined ||
                        reading.changes.get(request.branch) === undefined
                          ? []
                          : eventNoticeLines(reading.changes.get(request.branch) as EventChange)),
                      ].join("\n")
                    })
                    .join("\n"),
                  ...extraDiagnostics,
                  ...inspectionLines,
                ].join("\n"),
        )
        const projectRoot = options.projectRoot
        if (projectRoot === undefined) return 0
        if (request.all === true) {
          io.stderr(
            `yrd: issue display: skipped for --all; choose one branch and its issues.yml project root for at most ${ISSUE_DISPLAY_READ_CAP} issue reads\n`,
          )
          return 0
        }
        // Histories are newest-first. Select the entire bounded batch only
        // after queue output; creating a promise already starts its read.
        const keys = [...new Set(histories.flatMap((row) => (row.issue === undefined ? [] : [row.issue])))]
        const selectedKeys = keys.slice(0, ISSUE_DISPLAY_READ_CAP)
        const omitted = keys.length - selectedKeys.length
        if (omitted > 0) {
          io.stderr(
            `yrd: issue display: omitted ${omitted} older distinct issue${omitted === 1 ? "" : "s"}; showing at most ${ISSUE_DISPLAY_READ_CAP}\n`,
          )
        }
        // readIssueDisplay returns failures as values, preserving siblings.
        const displayReads = selectedKeys.map(async (key) => ({
          key,
          display: await readIssueDisplay({ key, projectRoot, cwd: repo, stderr: (text) => io.stderr(text), env }),
        }))
        for (const { key, display } of await Promise.all(displayReads)) {
          io.stderr(
            display.available
              ? `yrd: issue info ${key}: ${JSON.stringify(display.data)}\n`
              : `yrd: issue ${key}: ${display.reason}\n`,
          )
        }
        return 0
      }
    }
  }
}

/**
 * Identify the embedded runtime by checkout PATH, never by target SHA equality:
 * the target may already record the new gitlink while this module still runs the
 * old one. An external/standalone installation is explicitly outside this fence.
 * The runtime target holds the commit already captured from its owning repository.
 */
async function gitlinkOf(
  git: Git,
  target: RuntimePinTarget | undefined,
  log: ConditionalLogger | undefined,
): Promise<RuntimeGitlink | RuntimeGitlinkOff> {
  const source = sourceAtLoad
  if ("error" in source) {
    // A BROKEN EMBEDDED INSTALL STILL REFUSES TO START, unchanged. The
    // queue-relative test survives HERE and only here: it is a sufficient
    // condition for "this runtime was deployed as part of the tree being
    // checked, and its git is unreadable", which is a broken install whatever
    // the arming question says. What it must never again be is the ARMING
    // decision itself — that is @i/10-yrd/24515, and it now lives in
    // `runtimeGitlinkPath`, which is not given the queue's location at all.
    const root = (await git(["rev-parse", "--show-toplevel"])).trim()
    const location = relative(root, sourceDirectory).split(sep).join("/")
    if (location !== ".." && !location.startsWith("../")) {
      throw new Error(
        `cannot identify embedded runtime at ${sourceDirectory} inside queue checkout ${root}: ${source.error}; repair the source checkout before restarting`,
      )
    }
    // Otherwise: a runtime with no readable git is a standalone or packaged
    // install, which legitimately has no gitlink to watch.
    return {
      kind: "off",
      reason: "no-source-checkout",
      why: `the relaunch exit is off: this yrd at ${sourceDirectory} runs from no readable git checkout: ${source.error}`,
    }
  }
  const decided = runtimeGitlinkPath(source.checkout, source.superproject)
  if (decided.kind === "off") return decided
  const { path } = decided
  if (target !== undefined) {
    const recorded = await gitlinkAt(target.git, target.oid, path)
    if (recorded === undefined) {
      return {
        kind: "off",
        reason: "target-records-no-gitlink",
        why: `the relaunch exit is off: this yrd runs at ${path} of ${source.superproject}, but the ${target.label} records no gitlink there, so a move cannot be observed`,
      }
    }
    log?.info?.(`runtime ${path} observed at module load: ${source.sha}; ${target.label} records ${recorded}`)
  }
  // RULING 3(a) (27886): the vector the exit and its wait follow. The own path
  // is first and carries the LOADED pin this process actually runs; a declared
  // path this superproject records follows, with the pin that superproject's
  // HEAD records and the checkout its next launch reads.
  const components: RuntimeComponentPin[] = [
    { path, sha: source.sha, checkout: source.checkout },
    ...source.components
      .filter((component) => component.path !== path)
      .map((component) => ({
        path: component.path,
        sha: component.sha,
        checkout: join(source.superproject, component.path),
      })),
  ]
  if (source.componentsError !== undefined) {
    log?.warn?.(
      `the declared runtime-component vector is short: ${source.componentsError}; the relaunch exit watches ${components
        .map((component) => component.path)
        .join(", ")}`,
      { runtimeComponents: components.map((component) => component.path) },
    )
  } else {
    log?.info?.(
      `runtime component vector at module load: ${components
        .map((component) => `${component.path}@${component.sha.slice(0, 12)}`)
        .join(", ")}`,
      { runtimeComponents: components.map((component) => component.path) },
    )
  }
  // CORRECTION 1 (@cto 27886 ruling 3(a)): say where the physical checkout and the superproject's record disagree at
  // load. The checkout is the loaded pin, so a target equal to the RECORD still arms the wait on the checkout.
  for (const drift of source.componentsDrift) {
    log?.warn?.(
      `runtime component ${drift.path} drifted at module load: its checkout HEAD is ${drift.loaded.slice(0, 12)} but ` +
        `the superproject records ${drift.recorded.slice(0, 12)}; the LOADED pin is the checkout, so a target equal to ` +
        `the record still arms the relaunch wait on the checkout`,
      { runtimeComponent: drift.path, loaded: drift.loaded, recorded: drift.recorded },
    )
  }
  for (const unreadable of source.componentsUnreadable) {
    log?.warn?.(`runtime component checkout unreadable at module load: ${unreadable}`, { runtimeComponent: unreadable })
  }
  return {
    kind: "gitlink",
    path,
    sha: source.sha,
    checkout: source.checkout,
    superproject: source.superproject,
    components,
  }
}

/** One declared in-process component of the runtime's vector (27886, ruling 3(a)). */
type RuntimeComponentPin = Readonly<{
  /** Root-relative path of the component in the superproject. */
  path: string
  /** The pin this process loaded for it. */
  sha: string
  /** The working tree its next launch reads. Absent for an injected gitlink. */
  checkout?: string
}>

type RuntimePinTarget = Readonly<{ git: Git; oid: string; label: string }>

/** This runtime's own gitlink, once identified. */
type RuntimeGitlink = Readonly<{
  kind: "gitlink"
  path: string
  sha: string
  /** Absent for an injected gitlink: a test names the shas and has no tree to await. */
  checkout?: string
  /** The working tree that RECORDS this runtime, and whose projection the wait follows. */
  superproject?: string
  /**
   * The declared component vector the exit and its wait follow, own path first
   * (27886, @cto ruling 3(a)). Never empty: an injected gitlink is one entry.
   */
  components: readonly RuntimeComponentPin[]
}>

/** The gitlink at `path` in `commit`, or undefined when there is none there. */
async function gitlinkAt(git: Git, commit: string, path: string): Promise<string | undefined> {
  return gitlinks(await git(["ls-tree", "-z", commit, "--", path])).find((row) => row.path === path)?.sha
}

/**
 * Every declared path's gitlink at one commit, from ONE `ls-tree -z` listing (@cto 27886 ruling 3(a), nit).
 * The reload loop re-reads the whole vector at every capture, so a per-path read would fork one git per
 * component per round; one listing answers the vector. A path the commit does not record maps to undefined.
 */
async function gitlinkPinsAt(
  git: Git,
  commit: string,
  paths: readonly string[],
): Promise<Map<string, string | undefined>> {
  const pins = new Map<string, string | undefined>(paths.map((path) => [path, undefined]))
  for (const row of gitlinks(await git(["ls-tree", "-z", commit, "--", ...paths]))) pins.set(row.path, row.sha)
  return pins
}

/** The gitlink rows of one `ls-tree -z` listing: mode 160000, a commit at a path. */
function gitlinks(listing: string): readonly Readonly<{ path: string; sha: string }>[] {
  const rows: Readonly<{ path: string; sha: string }>[] = []
  for (const row of listing.split("\0")) {
    const [meta, path] = row.split("\t")
    const [mode, , sha] = (meta ?? "").split(" ")
    if (mode === "160000" && path !== undefined && sha !== undefined) rows.push({ path, sha })
  }
  return rows
}

/** The outside-round facts every tell outside a round is built from. */
export type OutsideRoundTellContext = Readonly<{
  config: QueueConfig
  git: Git
  repo: string
  targetSha: string
  workdir: string
  tempRoot: string
  env?: NodeJS.ProcessEnv
  populateReference?: boolean
}>

type TellDelivery = Readonly<{
  name: string
  delivery: string
  failure?: string
  notice?: NotifyRecord
  stderr?: string
}>

/** The `OutsideRound` every outside-round tell dispatches through, built once here. */
function outsideRoundOf(context: OutsideRoundTellContext): OutsideRound {
  return {
    git: context.git,
    notify: context.config.notify,
    repo: context.repo,
    targetSha: context.targetSha,
    workdir: context.workdir,
    tempRoot: context.tempRoot,
    ...(context.config.setup === undefined ? {} : { setup: context.config.setup }),
    ...(context.env === undefined ? {} : { env: context.env }),
    ...(context.populateReference === undefined ? {} : { populateReference: context.populateReference }),
  }
}

/**
 * Run one outside-round dispatch and say, on stderr, what each entry
 * answered — the one shape the override, retired-root and env-retired tells
 * share (29720 review). Never throws: a thrown dispatch is one failed
 * delivery named "notify", exactly as each caller spelled it before.
 */
async function handToEntries(
  context: OutsideRoundTellContext,
  run: (outside: OutsideRound) => Promise<readonly TellDelivery[]>,
  wording: Readonly<{ none: (each: TellDelivery) => string; failed: (each: TellDelivery) => string }>,
  io: YrdCliIO,
): Promise<readonly TellDelivery[]> {
  let handed: readonly TellDelivery[]
  try {
    handed = await run({ ...outsideRoundOf(context), reportGitAuthCure: io.reportGitAuthCure })
  } catch (error) {
    handed = [{ delivery: "failed", failure: error instanceof Error ? error.message : String(error), name: "notify" }]
  }
  for (const each of handed) {
    if (each.delivery === "none") io.stderr(wording.none(each))
    else if (each.delivery === "failed") io.stderr(wording.failed(each))
  }
  return handed
}

/** Where the verb journals each override notice it handed out: beside the run journals, never among them (`logs/*.jsonl` are runs). */
const OVERRIDE_NOTIFY_JOURNAL = "override-notify.jsonl"

/**
 * Hand one override notice to the declared `notify:` entries that want
 * `override`, say each outcome on stderr, and journal it. Never throws: the
 * override is written already, and the page is its side effect (@cto ccd8dfa8).
 * No entry wanting the event is said once, naming the override chain as the
 * record that stands in its place.
 */
async function tellOverride(
  context: OutsideRoundTellContext,
  action: "set" | "clear" | "replace",
  entry: OverrideEntry,
  io: YrdCliIO,
): Promise<readonly TellDelivery[]> {
  const { config } = context
  const notice = overrideNotice(entry, action, `${config.target.branch}@${context.targetSha}`)
  const handed = await handToEntries(
    context,
    (outside) => notifyOutsideRound(outside, notice),
    {
      none: () =>
        `yrd: no notify entry in .yrd.yml wants override events, so nobody was told; the override's own record ${entry.record.slice(0, 12)} is the notice\n`,
      failed: (told) =>
        `yrd: could not tell ${told.name} about the override (it stands): ${told.failure ?? "no reason given"}\n`,
    },
    io,
  )
  try {
    appendFileSync(
      join(context.workdir, OVERRIDE_NOTIFY_JOURNAL),
      `${JSON.stringify({ at: new Date().toISOString(), notice, told: handed })}\n`,
    )
  } catch (error) {
    io.stderr(
      `yrd: could not journal the override notice in ${join(context.workdir, OVERRIDE_NOTIFY_JOURNAL)}: ${error instanceof Error ? error.message : String(error)}\n`,
    )
  }
  return handed
}

/**
 * How long a retired root's newest write may stand before its incident clears
 * (@cto 6eb10b57): a write older than a day is no live writer, so the page is
 * the emitter's to withdraw. The root itself is never drained or removed.
 */
const RETIRED_ROOT_CLEAR_MS = 24 * 60 * 60 * 1000

/** A retired-root tick that has a page to send: the state, the record, and what it could not read. */
export type RetiredRootReading = Readonly<{
  kind: "page"
  active: boolean
  notice: RetiredRootNotice
  /** Paths the census could not read; non-empty means `notice` names the newest READABLE write. */
  unreadable: readonly string[]
}>

/**
 * A retired root the census could not fully read while finding nothing readable
 * to page. The walk cannot prove the root is quiet, so no clearing edge may be
 * sent and the standing incident stays (28481 layer 3, @dev/2 review of the
 * unreadable subtree).
 */
export type RetiredRootReadingBlocked = Readonly<{ kind: "withheld"; root: string; unreadable: readonly string[] }>

/** The key that names one unreadable census, so it is reported once per shape, not per tick. */
export function retiredRootUnreadableKey(root: string, unreadable: readonly string[]): string {
  return `unreadable\u0000${root}\u0000${[...unreadable].sort().join("\u0000")}`
}

/**
 * The observation identity of one retired-root tick: whether the page stands or
 * clears, and the newest write's instant. A repeat of the SAME observation is
 * not re-dispatched — the wire would upsert one row and not wake — while a
 * later write, or a later episode after a clear, is a new observation and does
 * dispatch (@dev/2 review, 28481 layer 3).
 */
export function retiredRootObservation(reading: RetiredRootReading): string {
  return `${reading.active ? "live" : "clear"}\u0000${reading.notice.writtenAt}`
}

/**
 * Carry one reading to the notify entries and answer what the caller should
 * remember as said: the observation key once it was delivered, or the previous
 * key when the delivery failed, so the next tick restates it instead of
 * suppressing the incident forever (@dev/2 review, 28481 layer 3).
 */
export async function sayRetiredRoot(
  said: string | undefined,
  reading: RetiredRootReading,
  tell: (reading: RetiredRootReading) => Promise<boolean>,
): Promise<string | undefined> {
  const observation = retiredRootObservation(reading)
  if (observation === said) return said
  return (await tell(reading)) ? observation : said
}

/**
 * The retired-root sweep (28481 layer 3, @cto 6eb10b57): once per tick the
 * service looks beside its OWN queue root for the pre-cutover `%23` sibling and
 * decides whether a client is still writing it. `workdir` is the queue root, so
 * the retired root is its own sibling with the tilde boundary re-escaped — the
 * address-based detector cannot be used here without re-deriving the host
 * workdir, and the sibling rule is exact.
 *
 * A post-cutover write within the clear window is `active`; one older than the
 * window is the clearing edge; a root with no post-cutover write is a leftover
 * and says nothing. One incident per root: the caller dispatches on a new
 * observation and a repeat of the same one is an upsert on the wire. A census
 * that could not read part of the root withholds (`RetiredRootReadingBlocked`):
 * it never sends the clearing edge, because the write it cannot see may be the
 * newest one.
 */
export function sweepRetiredRoot(workdir: string): RetiredRootReading | RetiredRootReadingBlocked | undefined {
  const root = retiredRootBeside(workdir)
  if (root === undefined) return undefined
  const sweep = retiredRootSweep(root)
  const blocked = sweep.unreadable.length > 0
  // Nothing readable would be a page: with a complete census that is a leftover
  // (or an empty root) and says nothing. An incomplete one cannot prove quiet, so
  // it withholds instead of reporting the clear.
  if (sweep.newest === undefined || !sweep.live) {
    return blocked ? { kind: "withheld", root, unreadable: sweep.unreadable } : undefined
  }
  const active = Date.now() - sweep.newest.mtimeMs < RETIRED_ROOT_CLEAR_MS
  // The clearing edge is the one claim an incomplete census may not make: a fresh
  // write in an unreadable subtree would be invisible here.
  if (!active && blocked) return { kind: "withheld", root, unreadable: sweep.unreadable }
  return {
    kind: "page",
    active,
    unreadable: sweep.unreadable,
    notice: {
      record: "retired-root-written",
      root: sweep.root,
      address: root.slice(root.lastIndexOf("/") + 1),
      path: sweep.newest.path,
      writtenAt: new Date(sweep.newest.mtimeMs).toISOString(),
      cutover: RETIRED_ROOT_CUTOVER,
      branches: sweep.branches,
      active,
    },
  }
}

/**
 * Hand one retired-root reading to the declaration's notify entries and say, on
 * stderr, what each answered. Never throws: a failed entry is a failed delivery,
 * and the next tick that changes observation restates the incident. Answers
 * whether every entry was carried — a failed entry leaves the observation
 * unremembered so the next tick retries it (@dev/2 review, 28481 layer 3).
 */
async function tellRetiredRoot(
  context: OutsideRoundTellContext,
  reading: RetiredRootReading,
  io: YrdCliIO,
): Promise<boolean> {
  const handed = await handToEntries(
    context,
    (outside) => notifyRetiredRoot(outside, reading.notice),
    {
      none: () =>
        "yrd: no notify entry in .yrd.yml wants retired-root-written, so nobody was told;" +
        ` the ${reading.active ? "live" : "cleared"} retired root ${reading.notice.address} is on the record\n`,
      failed: (each) =>
        `yrd: could not tell ${each.name} about the retired root ${reading.notice.address}: ${each.failure ?? "no reason given"}\n`,
    },
    io,
  )
  // Forward any structured JSONL alert observation emitted by the notifier entry onto yrd's stderr so Hab's stdio.log
  // captures it without yrd duplicating the formatter (#31086, @cto 58deaf4e).
  for (const each of handed) {
    if (each.delivery !== "sent" || each.stderr === undefined) continue
    for (const line of each.stderr.split("\n")) {
      const trimmed = line.trim()
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) io.stderr(`${trimmed}\n`)
    }
  }
  return handed.every((each) => each.delivery !== "failed")
}

/**
 * Hand each declared outbox that holds an entry to its notify entry, at most once every OUTBOX_EVERY_MS per entry,
 * under this service's own identity (hh #40243, @cto 0fbb9b46). Never throws and never gates the line: an unreadable
 * outbox or a failed delivery is said on stderr, and the directory keeps its entries for the next look.
 */
async function tellOutboxes(
  context: OutsideRoundTellContext,
  told: Map<string, number>,
  io: YrdCliIO,
  nowMs: number = Date.now(),
): Promise<void> {
  const { due, unreadable } = outboxesDue(context.config.notify, told, nowMs)
  for (const each of unreadable) {
    io.stderr(
      `yrd: could not read ${each.entry}'s outbox ${each.outbox}, so nothing in it was handed over: ${each.error}\n`,
    )
  }
  for (const entry of due) {
    const at = new Date(nowMs).toISOString()
    const notice: OutboxNotice = {
      record: "outbox",
      outbox: entry.outbox,
      endingId: `outbox:${entry.name}:${at}`,
      endedAt: at,
    }
    const handed = await handToEntries(
      context,
      (outside) => notifyOutbox(outside, entry, notice),
      {
        none: () =>
          `yrd: ${entry.name}'s outbox ${entry.outbox} holds undelivered entries, but the entry does not want outbox\n`,
        failed: (each) =>
          `yrd: ${entry.name} did not deliver its outbox ${entry.outbox}; its entries stay for the next look in ${String(OUTBOX_EVERY_MS / 1000)}s: ${each.failure ?? "no reason given"}\n`,
      },
      io,
    )
    if (handed.every((each) => each.delivery === "sent")) {
      io.stderr(`yrd: handed ${entry.name} its outbox ${entry.outbox}\n`)
    }
  }
}

/**
 * Tell the declaration's notify entries which merged branches the post-merge runner stopped carrying after
 * every allowed attempt failed (37513, @cto 68bee3e1), one dispatch for the set. Never throws and never gates:
 * the merges stand. A change the chain cannot read is still told, by branch alone; nobody wanting the occasion
 * is said on stderr against every branch, so the give-up never reads as delivered.
 */
async function tellPostMergeAbandoned(
  context: OutsideRoundTellContext,
  given: readonly AbandonedPostMerge[],
  readChange: (branch: string) => Promise<EventChange | undefined>,
  io: YrdCliIO,
  readIssueState: (issue: string) => Promise<EnvIssueState>,
): Promise<void> {
  const notices: PostMergeAbandonedNotice[] = []
  for (const each of given) {
    let change: EventChange | undefined
    try {
      change = await readChange(each.branch)
    } catch (error) {
      io.stderr(`yrd: could not read ${each.branch}'s change for its post-merge-abandoned notice: ${String(error)}\n`)
    }
    // hh 44543: dev #44456 was paged twice after its submitter had closed it by hand. An issue the provider shows
    // ended owes no close, so it is said here and paged to nobody; any other answer, unreadable included, still pages.
    if (change?.issue !== undefined) {
      const state = await readIssueState(change.issue)
      if (state.kind !== "keep") {
        io.stderr(
          `yrd: ${each.branch}'s issue ${change.issue} is already ${state.kind}, so its given-up post-merge update ` +
            `pages nobody (evidence ${each.evidence})\n`,
        )
        continue
      }
    }
    notices.push({
      record: "post-merge-abandoned",
      change: each.branch,
      endingId: `post-merge-abandoned:${each.evidence}:${each.branch}`,
      endedAt: new Date().toISOString(),
      ...(change?.submitter === undefined ? {} : { submitter: change.submitter }),
      ...(change?.issue === undefined ? {} : { issue: change.issue }),
      ...(change?.merge === undefined ? {} : { merge: change.merge }),
      reason: each.reason,
      log: each.evidence,
      attempts: each.attempts,
    })
  }
  if (notices.length === 0) return
  const branchOf = (each: TellDelivery): string =>
    each.notice?.record === "post-merge-abandoned" ? each.notice.change : given.map(({ branch }) => branch).join(", ")
  await handToEntries(
    context,
    (outside) => notifyPostMergeAbandoned(outside, notices),
    {
      none: (each) =>
        `yrd: no notify entry in .yrd.yml wants post-merge-abandoned, so nobody was told that ${branchOf(each)}'s issue update was given up on\n`,
      failed: (each) =>
        `yrd: could not tell ${each.name} that ${branchOf(each)}'s issue update was given up on: ${each.failure ?? "no reason given"}\n`,
    },
    io,
  )
}

/**
 * hh #42032 (@cto 7e1b8acc): a workflow run's page (exit 4) or its hold (exit 5, any other exit, a timeout, a run cut
 * off) reaches the `notify:` entries that name `workflow-page`. Never gates: the merge stands. A page nobody hears is
 * said on stderr, and a delivery that fails throws, so the runner journals workflow-page-failed.
 */
export async function tellWorkflowPage(
  context: OutsideRoundTellContext,
  page: WorkflowPage,
  io: YrdCliIO,
): Promise<void> {
  const notice: WorkflowPageNotice = {
    record: "workflow-page",
    ...page,
    endingId: `workflow-page:${page.workflow}:${page.mergeSha}:${page.outcome}`,
    endedAt: new Date().toISOString(),
  }
  const what = `workflow ${page.workflow} ${page.outcome === "hold" ? "is held" : "paged"} on ${page.mergeSha.slice(0, 12)} (${page.reason})`
  const handed = await handToEntries(
    context,
    (outside) => notifyWorkflowPage(outside, [notice]),
    {
      none: () => `yrd: no notify entry in .yrd.yml wants workflow-page, so nobody was told: ${what}\n`,
      failed: (each) => `yrd: could not tell ${each.name} that ${what}: ${each.failure ?? "no reason given"}\n`,
    },
    io,
  )
  const failed = handed.filter((each) => each.delivery === "failed")
  if (failed.length > 0) {
    throw new Error(`${what}: ${failed.map((each) => `${each.name}: ${each.failure ?? "failed"}`).join("; ")}`)
  }
}

/** The one line a retirement nobody wants env-retired for gets, whoever notices first. */
function noEnvRetiredEntryLine(path: string): string {
  return `yrd: no notify entry in .yrd.yml wants env-retired, so nobody was told; the retired environment ${path} is on the record\n`
}

/**
 * readStatus's own reads without its throw: the no-chain case is the
 * reader's own result (an undefined history), never matched message text.
 */
export function readClosedChange(
  store: Parameters<typeof readBranchHistory>[0],
  queue: string,
  branch: string,
): Promise<EventChange | undefined> {
  return withRemoteSeam("envRetiredHistory", async () => {
    await readEventQueue(store, queue)
    const { history } = await readBranchHistory(store, queue, branch)
    return history?.state
  })
}

/** One retirement the teller has established may be told: the close, and the merged change it retired for. */
type ToldRetirement = Readonly<{
  closed: Readonly<{ branch: string; head?: string; path: string; proof: NonNullable<ClosedEnvironment["proof"]> }>
  change: EventChange
}>

/**
 * The round's env-retired teller (29720, @cto REVISE 0773295f): subscribers
 * are checked before ANY chain read, the no-chain case comes from the
 * reader's own result (an undefined change), and only a merged change is
 * told — a withdrawn close is the author's own act and "now that it has
 * landed" would be false for it. Every skip names the path and the reason.
 *
 * The callback itself only collects: one cleanup pass retires several
 * environments, and telling is one worktree preparation per dispatch, so
 * the caller flushes once after cleanup returns and every collected tell
 * travels in that one dispatch — outside the close budget, never gating a
 * close. A flush with nothing collected tells nobody and prepares nothing.
 */
export function envRetiredTeller(deps: {
  notify: QueueConfig["notify"]
  /** Where the change record is read, named in the no-record skip (e.g. `origin#main`). */
  where: string
  readChange: (branch: string) => Promise<EventChange | undefined>
  tell: (retired: readonly ToldRetirement[]) => Promise<void>
  io: YrdCliIO
}): ((closed: ClosedEnvironment) => Promise<void>) & Readonly<{ flush: () => Promise<void> }> {
  const pending: ToldRetirement[] = []
  const collect = async (closed: ClosedEnvironment): Promise<void> => {
    if (!deps.notify.some((entry) => entry.on.includes("env-retired"))) {
      deps.io.stderr(noEnvRetiredEntryLine(closed.path))
      return
    }
    if (closed.branch === undefined) {
      deps.io.stderr(`yrd: environment ${closed.path} retired; no env-retired tell (branch not named)\n`)
      return
    }
    if (closed.proof === undefined) {
      deps.io.stderr(`yrd: environment ${closed.path} retired; no env-retired tell (proof not named)\n`)
      return
    }
    const change = await deps.readChange(closed.branch)
    if (change === undefined) {
      deps.io.stderr(
        `yrd: environment ${closed.path} retired; no change record for ${closed.branch} at ${deps.where}, nobody to tell\n`,
      )
      return
    }
    if (change.status !== "merged") {
      deps.io.stderr(
        `yrd: environment ${closed.path} retired for ${closed.branch} (${change.status}); no env-retired tell (merged changes only)\n`,
      )
      return
    }
    pending.push({ closed: { ...closed, branch: closed.branch, proof: closed.proof }, change })
  }
  return Object.assign(collect, {
    flush: async (): Promise<void> => {
      if (pending.length === 0) return
      await deps.tell(pending.splice(0))
    },
  })
}

/**
 * Tell the declaration's notify entries that post-merge cleanup retired these
 * merged changes' author environments (29720), so each author hears where
 * the folder went instead of finding it gone — one dispatch for the whole
 * cleanup pass, so its worktree is prepared once. Never throws and never
 * gates: the closes already happened. The caller has already established
 * each change MERGED and that branch and proof can be named — every other
 * close is skipped there, by name. Each delivery names its own notice, so a
 * failure is said against its own environment; a dispatch that threw whole
 * is said against every environment it carried.
 */
async function tellEnvRetired(
  context: OutsideRoundTellContext,
  retired: readonly ToldRetirement[],
  run: string,
  io: YrdCliIO,
): Promise<void> {
  const notices: EnvRetiredNotice[] = retired.map(({ closed, change }) => {
    // #38198: a copy that was kept prints its manifest and window; a close that proved the copy unnecessary prints
    // the reason and the refs that proved it. The author hears where the work is either way.
    const retention = retentionOf(closed.proof)
    return {
      record: "env-retired",
      change: `${closed.branch}@${closed.head ?? change.commit ?? ""}`,
      endingId: `${run}:${closed.path}`,
      endedAt: new Date().toISOString(),
      ...(change.submitter === undefined ? {} : { submitter: change.submitter }),
      ...(change.issue === undefined ? {} : { issue: change.issue }),
      ...(change.merge === undefined ? {} : { merge: change.merge }),
      environment: closed.path,
      ...(retention?.kind === "retained"
        ? {
            proof: retention.manifest,
            ...(retention.retainUntil === undefined ? {} : { retainUntil: retention.retainUntil }),
          }
        : {}),
      ...(retention?.kind === "not-retained"
        ? { notRetained: { reason: retention.reason, provedBy: retention.provedBy } }
        : {}),
    }
  })
  const environmentOf = (each: TellDelivery): string =>
    each.notice?.record === "env-retired"
      ? each.notice.environment
      : retired.map(({ closed }) => closed.path).join(", ")
  await handToEntries(
    context,
    (outside) => notifyEnvRetired(outside, notices),
    {
      none: (each) => noEnvRetiredEntryLine(environmentOf(each)),
      failed: (each) =>
        `yrd: could not tell ${each.name} about the retired environment ${environmentOf(each)}: ${each.failure ?? "no reason given"}\n`,
    },
    io,
  )
}

function runOptions(
  repo: string,
  declared: Readonly<{ config: QueueConfig; oid: string }>,
  workdir: string,
  tempRoot: string,
  selection: GitSelection,
  env?: NodeJS.ProcessEnv,
  log?: ConditionalLogger,
  populateReference?: boolean,
) {
  const { config, oid } = declared
  return {
    checks: config.checks,
    ...(config.environments === undefined ? {} : { environments: config.environments }),
    ...(config.publicationReviewPaths === undefined ? {} : { publicationReviewPaths: config.publicationReviewPaths }),
    ...(config.verdictPaths === undefined ? {} : { verdictPaths: config.verdictPaths }),
    ...(config.verdictSeat === undefined ? {} : { verdictSeat: config.verdictSeat }),
    configBlob: config.blob,
    env,
    populateReference,
    selection,
    notify: config.notify,
    // git-super narrates which submodule it borrowed and how long each phase
    // took; that is trace-level plumbing, so it gets a logger only at trace.
    plumbing: log?.trace === undefined ? undefined : log.child("submodules"),
    render: renderer(log),
    repo,
    // A fresh worktree has submodules and no dependencies; `setup:` is what
    // finishes it, once per worktree, before any check runs in it.
    setup: config.setup,
    // `derive:` regenerates what the merged gitlinks decide, inside the queue's compose (27176).
    ...(config.derive === undefined ? {} : { derive: config.derive }),
    ...(config.deriveRootPaths === undefined ? {} : { deriveRootPaths: config.deriveRootPaths }),
    teardown: config.teardown,
    target: config.target,
    targetSha: oid,
    train: config.train,
    tempRoot,
    workdir,
    // #41802: a close request standing in the workdir is work even when the queue listing is idle, so the round
    // cannot skip before the cleanup that would consume it. #42232: a request its last attempt already put back
    // standing is not work until it changes, or one unclosable request runs full rounds forever.
    closeRequestsStanding: () => usableCloseRequests(workdir).length > 0,
  }
}

/**
 * The human line is a rendering of the log record, and the CLI's own logger is the
 * one place it is rendered: one debug row per queue decision (trace for Git evidence, warn for refused
 * change-record writes), named by the log record's kind,
 * at the level the invocation resolved (`--log-level`, `LOG_LEVEL`, `-v`),
 * never a second format and never a second reading of the environment. No
 * host logger, no rendering: the JSONL file is what happened either way, and
 * a logger root of this file's own would create spans the stage accounting
 * never counts.
 */
function renderer(root: ConditionalLogger | undefined): (record: LogRecord) => void {
  if (root === undefined) return () => {}
  const base = root.child("queue")
  const byKind = new Map<string, ConditionalLogger>()
  return (record) => {
    let log = byKind.get(record.kind)
    if (log === undefined) {
      log = base.child(record.kind)
      byKind.set(record.kind, log)
    }
    const { kind, run: _run, at: _at, ...rest } = record
    if (kind === "change" && Object.values(CHANGE_REF_DIAGNOSTICS).some((reason) => reason === rest.reason)) {
      log.warn?.(summarize(kind, rest), rest)
      return
    }
    if (kind === "git") {
      log.trace?.(summarize(kind, rest), rest)
      return
    }
    // A conditional logger has no debug method below its level: nothing to render.
    log.debug?.(summarize(kind, rest), rest)
  }
}

export function summarize(kind: string, rest: Readonly<Record<string, unknown>>): string {
  const where = [rest.branch, typeof rest.head === "string" ? rest.head.slice(0, 12) : undefined]
    .filter(Boolean)
    .join(" at ")
  switch (kind) {
    case "run": {
      // Every merge check an override held off this round, in the header's own
      // line: a round judged with a check off says so before any change does (25296 C5).
      const overrides = Array.isArray(rest.overrides) ? rest.overrides.map(String) : []
      return (
        `queue run at ${String(rest.target)} ${String(rest.gitlink).slice(0, 12)}` +
        (overrides.length === 0 ? "" : `; merge check ${overrides.join("; ")}`)
      )
    }
    case "skipped":
      return `${where}: merge check ${String(rest.check)} skipped: override ${String(rest.record).slice(0, 12)} by ${String(rest.by)}${rest.verified === true ? "" : " (claimed)"} until ${String(rest.until)}`
    case "override":
      return `merge check ${String(rest.check)} override ${String(rest.record)}: ${String(rest.reason)}`
    case "change":
      if (typeof rest.text === "string") return rest.text
      return `${where}: ${String(rest.decision ?? rest.state)}`
    case "check":
    case "step": {
      // Two rows per check or step: `ms` is the end row's, and its absence is the
      // start row, the one that says a long check is running rather than hung.
      // A run's own step (the queue read) names its target, not a change.
      const about =
        where !== "" || typeof rest.target !== "string"
          ? where
          : [rest.target, typeof rest.base === "string" ? rest.base.slice(0, 12) : undefined]
              .filter(Boolean)
              .join(" at ")
      // A step git-super timed inside a compose names its owner, so its `merge`
      // is never read as the queue's merge phase.
      const name = typeof rest.within === "string" ? `${rest.within}/${String(rest.name)}` : String(rest.name)
      return rest.ms === undefined
        ? `${name} started for ${about}`
        : `${name} ran for ${about} in ${String(rest.ms)} ms`
    }
    case "result":
      return `${String(rest.name)} ${String(rest.result)} for ${where}${rest.whose === undefined ? "" : `, ${String(rest.whose)}'s`}`
    case "settle":
      // Legacy reader only (28899): no producer since 884d23eb; the last
      // retained settle row was written 2026-09-24 and 2,504 remain in
      // retained queue journals. Delete with the validator branches in
      // yrd-queue-core log.ts once no retained journal holds a settle row.
      // The arrow form says a pin MOVED. A nested pin left behind its own main
      // did not move, and rendering it as a raise would put a landing in the log
      // that never happened.
      switch (rest.state) {
        case "left-off-main":
          return `${where}: ${String(rest.path)} ${String(rest.from).slice(0, 12)} left off submodule main ${String(rest.to).slice(0, 12)}`
        case "kept-behind":
          return `${where}: ${String(rest.path)} ${String(rest.from).slice(0, 12)} kept behind submodule main ${String(rest.to).slice(0, 12)}`
        // A COMPOSED pin has two sources and no single "from": the merge joined
        // the component main with the change's pin. Rendering it through the
        // arrow form below would read as an ordinary raise and lose the one
        // fact that matters, which is that this commit is the merge's own.
        case "merged":
          return `${where}: ${String(rest.path)} merged submodule main ${String(rest.from).slice(0, 12)} with ${String(rest.to).slice(0, 12)} as ${String(rest.merged).slice(0, 12)}`
        default:
          return `${where}: ${String(rest.path)} ${String(rest.from).slice(0, 12)} -> ${String(rest.to).slice(0, 12)} (submodule main)`
      }
    case "merge":
      return `${where} merged as ${String(rest.commit).slice(0, 12)}`
    case "branch-deleted":
      return `${where}: deleted the merged task branch on origin`
    case "branch-kept":
      return `${where}: kept the merged task branch on origin; the lease saw ${String(rest.saw)}`
    case "message":
      return `told ${String(rest.to)} about ${where}`
    case "reap":
      return `reaped the worktree ${String(rest.path)} of the run ${String(rest.of)}: ${String(rest.why)}`
    case "pause":
      return `${String(rest.state)} by ${String(rest.by)} since ${String(rest.since)}: ${String(rest.reason)}`
    case "observation":
      return String(rest.text ?? rest.message)
    case "merged-direct":
      return directMergeLine({
        commit: String(rest.commit),
        gitlinks: Array.isArray(rest.gitlinks) ? rest.gitlinks.map(String) : [],
        subject: String(rest.subject),
        target: String(rest.branch),
      })
    default:
      return kind
  }
}

/**
 * A round's one summary line: the RESULT only (#29679 defect 3). How the round
 * OBSERVED the queue is a diagnostic with its own routes — the
 * `yrd:queue:observation` DEBUG row, and the `invalid` observation's stderr
 * line — so it is never appended to what the round did. A note that prints on
 * every clean round reads as a failure.
 */
export function describeRun(
  outcome: Readonly<{
    exitCode: number
    merged: readonly string[]
    branches?: readonly string[]
    failed: readonly string[]
    stuck: readonly string[]
    directMerges: readonly string[]
    log: string
    stopped?: Readonly<{ says: string }>
    noCheck?: boolean
  }>,
): string {
  const words = ["pass", "fail", "stuck"][outcome.exitCode] ?? String(outcome.exitCode)
  const parts = [
    outcome.merged.length > 0
      ? `${STATE_WORDS.merged.word} ${outcome.merged.join(", ")}${outcome.noCheck === true ? " (checks skipped: --no-check)" : ""}`
      : undefined,
    ...(outcome.branches ?? []),
    outcome.failed.length > 0 ? `${STATE_WORDS.failed.word} ${outcome.failed.join(", ")}` : undefined,
    outcome.stuck.length > 0 ? `${STATE_WORDS.stuck.word} ${outcome.stuck.join(", ")}` : undefined,
    outcome.directMerges.length > 0
      ? `${String(outcome.directMerges.length)} ${outcome.directMerges.length === 1 ? "commit" : "commits"} around the queue at ${outcome.directMerges.map((sha) => sha.slice(0, 12)).join(", ")}`
      : undefined,
    outcome.stopped === undefined
      ? undefined
      : outcome.merged.length === 0
        ? `${outcome.stopped.says}; no merge was made`
        : outcome.stopped.says,
  ].filter((part): part is string => part !== undefined)
  return `${words}: ${parts.length === 0 ? "nothing to do" : parts.join("; ")} (log ${outcome.log})`
}

function formatQueueCommand(io: YrdCliIO, queue: string, argv: readonly string[]): string {
  return formatYrdCommand(io, [...argv, "--queue", queue], io.cwd)
}

function stopActions(
  stop: Readonly<{ change?: Readonly<{ branch: string }> }>,
  includeInspect: boolean,
  command: (argv: readonly string[]) => string,
): string {
  const branch = stop.change?.branch
  return [
    ...(includeInspect && branch !== undefined ? [`inspect: ${command(["queue", "show", branch])}`] : []),
    `resume: ${command(["queue", "resume", "--reason", "<why>"])}`,
    ...(branch === undefined
      ? []
      : [`withdraw: ${command(["queue", "withdraw", branch])}`, `retry after repair: ${command(["merge", branch])}`]),
  ].join("; ")
}

/**
 * One line per change this round ended stuck, naming the cure the way
 * `queue list`/`queue show` already render a stuck row's incident
 * (the shared `incidentLine` formatter) — `queue run`'s own summary line
 * names only the branch (@i/10-yrd/24141 AC2).
 *
 * Read from this round's own log rather than the remote: the `end()` step
 * that pushed a change to `stuck` wrote the complete incident to `outcome.log`
 * in the same call (event-run.ts), so this is that run's own record of why, never a
 * second, possibly-later reading of the change ref.
 */
function stuckCureLines(outcome: QueueRunOutcome, command: (argv: readonly string[]) => string): readonly string[] {
  if (outcome.stuck.length === 0) return []
  const rows = readFileSync(outcome.log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  return outcome.stuck.map((branch) => {
    const row = rows.find(
      (record) => record.kind === "change" && record.decision === "stuck" && record.branch === branch,
    )
    const reading = incidentIn(row ?? {})
    const actions = stopActions({ change: { branch } }, true, command)
    if (reading.kind === "incident") return `stuck ${branch}: ${incidentLine(reading.incident)}; ${actions}`
    const reason = reading.kind === "malformed" ? reading.reason : "no incident"
    return `stuck ${branch}: ${reason} in this run's log (${outcome.log}); ${actions}`
  })
}

/** Shortest sleep while work is ready: not a hot loop, and nothing beside a merge. */
export const READY_SLEEP_MS = 1000

/**
 * How long an empty round waits for a submit's wake file (#43969). A lost wake
 * costs this once, not another empty round on the interval.
 */
export const IDLE_UNTIL_WAKE_MS = 24 * 60 * 60 * 1000
/**
 * The line's flow once a round has ended (25669). The round's own reading of the
 * line wins: how many wait, the oldest of them, and the last judgement it read
 * off the chains. A change this round merged, failed or recorded stuck is a
 * judgement at the round's end, which the chains the round read before acting
 * cannot yet show. A round that ended before reading its line (a paused line)
 * keeps the last reading. No round is open any more.
 */
export function flowAfterRound(
  previous: LineFlow | undefined,
  outcome: QueueRunOutcome,
  now: Date,
): LineFlow | undefined {
  // The line as this round read it, or as the last round that read it did; a
  // round that read nothing (a paused line, a legacy-format round) moves no count.
  const read =
    outcome.line === undefined
      ? previous === undefined
        ? undefined
        : { oldest: previous.oldestWaiting, waiting: previous.waiting }
      : { oldest: outcome.line.oldest, waiting: outcome.line.waiting }
  if (read === undefined) return undefined
  const ended = now.toISOString()
  const judgedNow = outcome.merged.length + outcome.failed.length + outcome.stuck.length > 0
  const lastJudgedAt = [outcome.line?.lastJudgedAt, judgedNow ? ended : undefined, previous?.lastJudgedAt]
    .filter((at): at is string => at !== undefined)
    .reduce<string | undefined>((latest, at) => (latest === undefined || at > latest ? at : latest), undefined)
  const oldestWaiting = read.oldest
  return {
    waiting: read.waiting,
    lastRoundEndedAt: ended,
    ...(oldestWaiting === undefined ? {} : { oldestWaiting }),
    ...(lastJudgedAt === undefined ? {} : { lastJudgedAt }),
    ...(outcome.line?.casRefused !== undefined
      ? { casRefused: outcome.line.casRefused }
      : previous?.casRefused !== undefined &&
          previous.casRefused.site === undefined &&
          previous.casRefused.branch !== undefined &&
          !outcome.merged.includes(previous.casRefused.branch)
        ? { casRefused: previous.casRefused }
        : {}),
  }
}

/** A pre-line event transaction failed; preserve only facts the service actually read. */
export function flowAfterRetryExhaustion(
  previous: LineFlow | undefined,
  error: QueueRunEventRetryExhausted,
  now: Date,
): LineFlow {
  const same = previous?.casRefused?.ref === error.ref && previous.casRefused.marker === error.marker
  return {
    ...(previous?.waiting === undefined ? {} : { waiting: previous.waiting }),
    ...(previous?.oldestWaiting === undefined ? {} : { oldestWaiting: previous.oldestWaiting }),
    ...(previous?.lastJudgedAt === undefined ? {} : { lastJudgedAt: previous.lastJudgedAt }),
    lastRoundEndedAt: now.toISOString(),
    casRefused: {
      ref: error.ref,
      marker: error.marker,
      count: error.count,
      site: error.site,
      budgetMs: error.budgetMs,
      firstAt: same ? (previous.casRefused.firstAt ?? error.firstAt) : error.firstAt,
      ...(error.windowExhausted === undefined ? {} : { windowExhausted: error.windowExhausted }),
    },
  }
}

/** What the newest run journal says the open round is doing: its step and change, or why it cannot say. */
export async function roundPhase(
  workdir: string,
  since: Date,
): Promise<
  Readonly<{ open: Readonly<{ phase: string; branch?: string } | { phaseUnread: string }>; line?: RoundLine }>
> {
  try {
    const facts = await readRunnerFacts(workdir)
    const latest = facts.latest
    // A journal older than the round is a previous run's: it says nothing about this one.
    const current = latest !== undefined && latest.startedAt.getTime() >= since.getTime() - 1_000 ? latest : undefined
    const line = current?.line === undefined ? {} : { line: current.line }
    const step = current?.activeStep
    if (step === undefined) {
      const why =
        facts.absent ??
        (current === undefined
          ? `the newest run journal (${latest?.id ?? "none"}) predates this round, which started ${since.toISOString()}`
          : "the round's journal names no open step")
      return { open: { phaseUnread: why }, ...line }
    }
    return {
      open: { phase: `${step.phase} ${step.name}`, ...(step.branch === undefined ? {} : { branch: step.branch }) },
      ...line,
    }
  } catch (error) {
    return {
      open: {
        phaseUnread: `the run journal could not be read: ${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }
}

/** How often the sleep between rounds looks at the wake file: a submit starts a round within this, not the interval. */
export const WAKE_POLL_MS = 250
/** hh #42637: how often a sleeping service reads its declared outboxes; a directory read, so not every wake poll. */
export const OUTBOX_LOOK_MS = 1_000

/** The wake file's mark, or unread. `say` prints the failure once per sleep, then the caller retries the read. */
function readWakeMark(workdir: string, io: YrdCliIO, say = true): string | undefined | typeof WAKE_UNREAD {
  try {
    return queueWakeMark(workdir)
  } catch (error) {
    if (say) {
      const why = error instanceof Error ? error.message : String(error)
      io.stderr(
        `yrd: the queue's wake file in ${workdir} could not be read (${why}); retrying the read, not starting a round\n`,
      )
    }
    return WAKE_UNREAD
  }
}
const WAKE_UNREAD = Symbol("wake file unreadable")

/** Until a filed request rewrites the wake file, or `ms` at most. A failed read is retried; it does not end the sleep. */
export async function sleepUntilWoken(
  workdir: string,
  seen: string | undefined | typeof WAKE_UNREAD,
  ms: number,
  io: YrdCliIO,
  stop?: AbortSignal,
  outboxDue?: () => boolean,
): Promise<"woken" | "interval" | "stopped" | "outbox"> {
  const until = Date.now() + ms
  let said = false
  let blind = false
  for (;;) {
    if (stop?.aborted === true) return "stopped"
    if (outboxDue?.() === true) return "outbox"
    const mark = readWakeMark(workdir, io, !said)
    if (mark === WAKE_UNREAD) {
      said = true
      blind = true
    } else if (blind || mark !== seen) return "woken"
    const left = until - Date.now()
    if (left <= 0) return "interval"
    await delay(Math.min(WAKE_POLL_MS, left), undefined, { signal: stop }).catch((error: unknown) => {
      if (stop?.aborted !== true) throw error
    })
  }
}

/** The next override expiry or unsent half-window reminder, if either is still ahead. */
function nextIdleDutyMs(overrides: IdleRound["overrides"], now: number): number | undefined {
  let next: number | undefined
  for (const entry of overrides.entries) {
    if (entry.state !== "active") continue
    const until = entry.until.getTime()
    const half = entry.setAt.getTime() + (until - entry.setAt.getTime()) / 2
    const at = entry.remindedAt === undefined && half > now ? Math.min(half, until) : until
    if (at <= now) return now
    next = next === undefined ? at : Math.min(next, at)
  }
  return next
}

export function sleepAfter(
  outcome: Pick<QueueRunOutcome, "merged" | "failed" | "waiting"> &
    Partial<Pick<QueueRunOutcome, "deferred" | "stopped" | "idle">>,
  intervalMs: number,
  now = Date.now(),
  notifyDue = false,
): number {
  const waiting = (outcome.waiting?.length ?? 0) > 0
  // hh #42951: a round that only failed changes moved the line too; with changes still waiting it goes again at once.
  const moved = outcome.failed.length > 0 && waiting
  // hh #43226 (@cto 4063bd3a): work a round set aside for the next round is ready now, unless a ring stopped the round.
  const setAside = (outcome.deferred?.length ?? 0) > 0 && waiting && outcome.stopped === undefined
  const ready = outcome.merged.length > 0 || moved || setAside
  if (ready) return Math.min(intervalMs, READY_SLEEP_MS)
  // #43969: an empty round does not start the next one. A submit wakes it; a due override still does.
  // `--interval 0` stays a busy poll: tests and an explicit request still spin.
  if (outcome.idle !== undefined && outcome.stopped === undefined && intervalMs > 0) {
    const due = nextIdleDutyMs(outcome.idle.overrides, now)
    // hh pmr-02 #4 (@cto 2026-12-11): a notice written while a drain held the lock is skipped by that round's
    // sweep, and the next round is idle. Sleeping IDLE_UNTIL_WAKE_MS (24 h) would hold its "merged" notice
    // for an unrelated submit, so stay at the interval while any notice is due; an earlier duty still wins.
    const ceiling = notifyDue ? intervalMs : IDLE_UNTIL_WAKE_MS
    if (due === undefined) return ceiling
    return Math.min(ceiling, Math.max(READY_SLEEP_MS, due - now))
  }
  return intervalMs
}

/** hh #42951: the wait after a read that lost a ref race (retry-exhausted, refused inventory). */
export const RACE_RETRY_MS = 15_000

/**
 * A lost ref race is contention, not an idle line: other writers moved the queue while this round read it, which is
 * likeliest exactly when the line is busy. It retries within {@link RACE_RETRY_MS}, never longer than the interval.
 */
export function sleepAfterRace(intervalMs: number): number {
  return Math.min(intervalMs, RACE_RETRY_MS)
}

/** One printed round of the text watch, with `updated HH:MM:SS` under the queue's name (item 30). */
function stampRound(text: string, queue: string, at: Date): string {
  const stamp = `updated ${clock(at)}`
  const lines = text.split("\n")
  const name = lines.indexOf(queue)
  if (name === -1) return `${stamp}\n${text}`
  return [...lines.slice(0, name + 1), stamp, ...lines.slice(name + 1)].join("\n")
}

/** A selector was given and nothing answered to it: the one case a watch must refuse rather than wait out. */
function selectedNothing(terms: readonly string[] | undefined, rows: readonly WatchRow[]): boolean {
  return terms !== undefined && terms.length > 0 && rows.length === 0
}

/** What was asked for, where it was looked for, and what the read leaves out. */
function missedSelector(terms: readonly string[], queue: string, matched: number): string {
  return (
    `yrd: nothing in ${queue} matches ${terms.join(" or ")}. The queue read holds ${String(matched)} ` +
    "matching change(s); ended changes older than 24 h are not read; --all reads them.\n"
  )
}

/** One reading of the queue as the pane consumes it. */

/** Select check evidence from one opened segment, shared by history and watch detail. */
async function eventCheckViews(
  git: Git,
  config: QueueConfig,
  row: Row,
  events: EventHistoryRow["events"],
  live?: Parameters<typeof checksOf>[3],
  measured?: Parameters<typeof checksOf>[4],
  workdir?: string,
  adoptedBase?: string,
): Promise<Readonly<{ checks: readonly CheckView[]; note?: string }>> {
  const opened = events.findLastIndex((event) => event.type === "opened")
  const selected = opened === -1 ? events : events.slice(opened)
  const adopted = selected.length === 1 && selected[0]?.type === "adopted"
  const segment = adopted ? selected : selected.filter((event) => event.type !== "adopted")
  const values = (key: string): readonly string[] =>
    segment.flatMap((event) => event.props.filter(([name]) => name === key).map(([, value]) => value))
  const packed = values("Check")
  const judgment = segment.findLast((event) => event.props.some(([name]) => name === "Check"))
  const judgmentBase = judgment?.props.find(([name]) => name === (adopted ? "Adopted-Base" : "Base"))?.[1]
  const source = values("Migrated-From").at(-1)
  const noMigratedChecks = source !== undefined && packed.length === 0
  const declared = noMigratedChecks
    ? undefined
    : await declarationFor(git, config, judgmentBase ?? (packed.length > 0 ? adoptedBase : undefined))
  const decided = row.state === "merged" || row.state === "failed" || row.state === "stuck" || row.state === "cancelled"
  const views =
    declared === undefined
      ? []
      : checksOf(packed, endingOf(row), declared.checks, decided ? undefined : live, decided ? undefined : measured)
  const note =
    noMigratedChecks && source !== undefined
      ? `Migrated change has no check-step detail in its event history. Retained legacy record: ${source}. Old check logs: ${join(workdir ?? (await workdirOf(git)), "checks", changeName({ branch: row.branch, head: row.head }))} (if present on this machine).`
      : declared?.note
  return { checks: views, ...(note === undefined ? {} : { note }) }
}

/** Open exactly the event tip shown in the table, including every event in its history. */
export async function openEventDetail(
  git: Git,
  config: QueueConfig,
  item: WatchRow,
  label: string,
  repo: string,
  selected: EventChange,
  journal?: JournalRun,
  workdir?: string,
): Promise<ChangeDetail> {
  const { row } = item
  if (
    row.format !== "event" ||
    selected.commit !== row.head ||
    selected.status !== row.state ||
    selected.tip === undefined
  ) {
    throw new Error(`event detail for ${row.branch} disagrees with the selected table row`)
  }
  const events = await readChangeEvents(
    // #40878 (@cto post-merge review c49c746c): the runner's backend, so this queue-path store uses the queue's env, never process.env.
    createEventStore(repo, config.target.remote, selectionFor(git), runnerFor(git).backend),
    label,
    row.branch,
    selected.tip,
  )
  const { checks: views, note } = await eventCheckViews(
    git,
    config,
    row,
    events,
    row.live === undefined
      ? undefined
      : { name: row.live.check, ...(row.live.log === undefined ? {} : { log: row.live.log }) },
    item.run?.checks,
    workdir,
    selected.adoptedBase,
  )
  return {
    row,
    run: runOf(row, label, views, item.run?.id ?? row.run, item.run?.number),
    checks: views.map(readOutput),
    events,
    ...(journal === undefined ? {} : { journal }),
    ...(await headFacts(git, config, row)),
    ...(note === undefined ? {} : { note }),
  }
}

/** The base a change's own commits are counted and diffed from: the record's, else the target as it stands. */
async function baseOf(git: Git, config: QueueConfig, row: Row): Promise<string> {
  if (row.base !== undefined) return row.base
  return (await git(["merge-base", `refs/remotes/${config.target.remote}/${config.target.branch}`, row.head])).trim()
}

/** What git says about the head: body, the commits past the base, the diff's size, or why it says nothing. */
async function headFacts(
  git: Git,
  config: QueueConfig,
  row: Row,
): Promise<Pick<ChangeDetail, "body" | "commits" | "diffStat" | "gitAbsent">> {
  try {
    const base = await baseOf(git, config, row)
    const body = (await git(["log", "-1", "--format=%b", row.head])).trimEnd()
    const dates = (await git(["log", "--format=%cI", `${base}..${row.head}`]))
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => new Date(line))
      .filter((at) => !Number.isNaN(at.getTime()))
    const numstat = (await git(["diff", "--numstat", base, row.head])).split("\n").filter((line) => line.trim() !== "")
    let additions = 0
    let deletions = 0
    for (const line of numstat) {
      const [added, removed] = line.split("\t")
      additions += Number.parseInt(added ?? "0", 10) || 0
      deletions += Number.parseInt(removed ?? "0", 10) || 0
    }
    const last = dates[0]
    const first = dates.at(-1)
    return {
      ...(body === "" ? {} : { body }),
      commits: {
        count: dates.length,
        ...(first === undefined ? {} : { first }),
        ...(last === undefined ? {} : { last }),
      },
      diffStat: { additions, deletions, files: numstat.length },
    }
  } catch (error) {
    return {
      gitAbsent: `git could not read ${row.head.slice(0, 12)} here (${firstLine(error)}): the body, the commits and the diff are not shown`,
    }
  }
}

/** How much of a diff the fold holds: the head of it, so a generated-file change never becomes the pane's memory. */
const DIFF_HEAD_BYTES = 256 * 1024

/** The unified diff of a change against its base, read only when its fold opens. */
async function readDiff(git: Git, config: QueueConfig, item: WatchRow): Promise<DiffText> {
  try {
    const base = await baseOf(git, config, item.row)
    const text = await git(["diff", "--no-color", base, item.row.head])
    if (text.trim() === "") return { why: `git diff ${base.slice(0, 12)} ${item.row.head.slice(0, 12)} is empty` }
    if (text.length <= DIFF_HEAD_BYTES) return { text }
    return {
      text: `${text.slice(0, DIFF_HEAD_BYTES)}\n… ${String(text.length - DIFF_HEAD_BYTES)} more bytes not shown`,
    }
  } catch (error) {
    return { why: `git could not diff ${item.row.head.slice(0, 12)} here: ${firstLine(error)}` }
  }
}

async function snapshotOf(
  round: Readonly<{
    rows: readonly WatchRow[]
    unfiltered: readonly WatchRow[]
    queue: string
    queues: readonly WatchQueue[]
    pause?: string
    journalAbsent?: string
    observation: GitObservation
    runner: RunnerFacts
    decisions: readonly RunDecision[]
    readSince?: Date
    stopped: StopFact | null
    overrides?: readonly OverrideFact[]
    drafts?: Readonly<{ window: DraftWindow; unread: readonly string[]; older: number }>
    requested?: number
  }>,
  authorRepo: string | undefined,
  selection: Parameters<typeof createLocalEventStore>[1],
): Promise<WatchSnapshot> {
  // Fetched objects make a remote draft readable, but submit selects an actual
  // local branch in the invoking formatter's repository, not the queue reader.
  const heads =
    authorRepo !== undefined && round.unfiltered.some((item) => item.row.state === "draft")
      ? await listRefs("refs/heads/", createLocalEventStore(authorRepo, selection))
      : new Map<string, string>()
  const localDraft = (item: WatchRow): WatchRow => {
    const localHead = item.row.state === "draft" ? heads.get(`refs/heads/${item.row.branch}`) : undefined
    return localHead === undefined ? item : { ...item, localHead }
  }
  return {
    at: new Date(),
    observation: round.observation,
    decisions: round.decisions,
    ...(round.readSince === undefined ? {} : { readSince: round.readSince }),
    queue: round.queue,
    queues: round.queues,
    rows: round.rows.map(localDraft),
    unfiltered: round.unfiltered.map(localDraft),
    runner: round.runner,
    stopped: round.stopped,
    ...(round.overrides === undefined ? {} : { overrides: round.overrides }),
    ...(round.drafts === undefined
      ? {}
      : { drafts: { unread: round.drafts.unread.length, window: round.drafts.window, older: round.drafts.older } }),
    ...(round.requested === undefined ? {} : { requested: round.requested }),
    ...(round.pause === undefined ? {} : { pause: round.pause }),
    ...(round.journalAbsent === undefined ? {} : { journalAbsent: round.journalAbsent }),
  }
}

/** How much of one check's log the pane holds: the tail, so a huge log never becomes the pane's memory. */
const LOG_TAIL_BYTES = 64 * 1024

/**
 * A check with what its log actually holds. Every way there is no output has
 * its own sentence — no path recorded, the file is not on this machine, it
 * could not be read — because an empty pane that does not say what it looked
 * for is the failure this whole port is against.
 */
/**
 * One git command's output from the round's raw files (25441): stdout, then
 * stderr, each tail-limited like a check's log and cut at a line boundary, so
 * the first line shown is a whole one. The row is written when the command has
 * finished, so these files are complete. Missing here means this is not the
 * machine the queue runs on, and the sentence says where it looked.
 */
export function readCommandOutput(command: JournalCommand): DiffText {
  if (command.stdout === undefined) {
    // hh 38654: a clean invocation that only ran plumbing keeps no raw file, and that is a fact to state, never an
    // empty pane. The row still carries what a reader needs: what ran, how it exited, how long it took.
    if (command.output === "not-kept") {
      return {
        why: `output not kept (succeeded, plumbing): ${command.args.join(" ")} exited ${String(command.exit ?? 0)}${command.ms === undefined ? "" : ` in ${String(command.ms)} ms`}`,
      }
    }
    return { why: command.failure ?? "the journal names no output file for this command" }
  }
  const parts: string[] = []
  for (const path of [command.stdout, command.stderr]) {
    if (path === undefined) continue
    let bytes: Buffer
    try {
      bytes = readRetainedFile(path)
    } catch (error) {
      return {
        why:
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? `no output at ${path} on this machine; the queue writes its journal where it runs (looked for ${path} and ${path}.gz)`
            : `the output at ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    let text = bytes.toString("utf8")
    if (bytes.length > LOG_TAIL_BYTES) {
      const tail = bytes.subarray(bytes.length - LOG_TAIL_BYTES).toString("utf8")
      const firstBreak = tail.indexOf("\n")
      text = firstBreak === -1 ? tail : tail.slice(firstBreak + 1)
    }
    const clean = stripAnsi(text).trimEnd()
    if (clean !== "") parts.push(clean)
  }
  return { text: parts.join("\n") }
}

function readOutput(check: CheckView): CheckPanel {
  if (check.log === undefined) {
    return { ...check, why: "no log path is recorded for this check" }
  }
  try {
    const bytes = readRetainedFile(check.log)
    const size = bytes.length
    const text = bytes.toString("utf8")
    // A log is evidence, and its colors are not: vitest and friends write
    // chalk backgrounds, and a background inside a Text is a strict-render
    // refusal that took the whole pane down on 2026-09-05 (soak, minute one).
    const output = stripAnsi(size > LOG_TAIL_BYTES ? text.slice(-LOG_TAIL_BYTES) : text)
    // An empty log means two different things either side of a check's ending:
    // one that is still running has yet to write its first line, and one that
    // has ended never wrote one. Since a check's log is created before its
    // child starts (check.ts), the running case is now the ORDINARY reading of
    // a check in its first seconds, and a pane that drops the word `running`
    // there tells a watcher nothing about whether the queue is alive.
    if (output.trim() === "") {
      const why =
        check.state === "running"
          ? `running; its log at ${check.log} is empty so far`
          : `the log at ${check.log} is empty`
      return { ...check, why }
    }
    return { ...check, output }
  } catch (error) {
    const why =
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? check.state === "running"
          ? // A check's log is created before its child starts, so a running
            // check's log is never merely unwritten: it exists on the machine
            // the queue runs on. Missing HERE means this is not that machine,
            // which is the same fact the ended arm below reports.
            `running, but no log at ${check.log} on this machine; the queue writes its logs where it runs (looked for ${check.log} and ${check.log}.gz)`
          : `no log at ${check.log} on this machine; the queue writes its logs where it runs (looked for ${check.log} and ${check.log}.gz)`
        : `the log at ${check.log} could not be read: ${error instanceof Error ? error.message : String(error)}`
    return { ...check, why }
  }
}

const CHECK_GLYPH: Readonly<Record<CheckView["state"], string>> = {
  deferred: "\u263e",
  failed: "\u00d7",
  passed: "\u2713",
  running: "\u25c9",
  "not-run": "\u2212",
  stuck: "\u25cc",
  off: "\u2212",
  skipped: "\u2212",
  unmeasured: "\u2212",
}

function checkLines(check: CheckView): readonly string[] {
  const exit = check.result?.exit === undefined ? "" : ` exit=${check.result.exit}`
  const ms = check.result?.ms === undefined ? "" : ` ${mediaDuration(check.result.ms)}`
  const log =
    (check.state === "running" ? readOutput(check).why : undefined) ??
    (check.log === undefined ? undefined : `log ${check.log}`)
  const state =
    check.state === "not-run"
      ? " NOT RUN"
      : check.state === "off"
        ? " off"
        : check.state === "running"
          ? " running"
          : check.state === "unmeasured"
            ? " unmeasured — no result recorded"
            : ""
  return [
    `  ${CHECK_GLYPH[check.state]} ${check.name}${state}${exit}${ms}`,
    check.spec === undefined ? "      (the declaration does not name this check)" : `      $ ${check.spec.run}`,
    ...(log === undefined ? [] : [`      ${log}`]),
  ]
}

/** Whether an event change in this state holds a place in line. */
function inLineState(state: Row["state"]): boolean {
  return state === "queued" || state === "stuck" || state === "verifying" || state === "checking" || state === "merging"
}

/** How often a waiter tries the round lock again: well inside the service's shortest sleep, so a waiter wins the gap between two rounds. */
const ROUND_LOCK_POLL_MS = 200

/** The process holding the round lock, as the lock's body names it. */
type RoundLockHolder = Readonly<{
  command: string
  pid: number
  /** When it took the lock. */
  since: string
  host?: string
  /** The runtime's own start. */
  startedAt?: string
  /** `/proc/sys/kernel/random/boot_id`, when it could be read. */
  boot?: string
  /** The clock tick it started at, when it could be read. */
  tick?: number
}>

/** A wait for the round lock: the holder its body names, when it names one, and when the wait began. */
type RoundLockWait = Readonly<{ holder?: RoundLockHolder; waitingSince: Date }>

/** The round lock's body as a waiter reads it; undefined when the file is not there. */
function lockBody(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/**
 * The holder a round lock body names, or undefined when it names none: the
 * body is empty or half-written between a take and its write, and the waiter
 * says so and reads it again on its next look.
 */
function lockHolderOf(body: string | undefined): RoundLockHolder | undefined {
  if (body === undefined || body.trim() === "") return undefined
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    // silent-fallback-allow: a body caught mid-write names no holder yet; the
    // wait is stated as unnamed and the next look reads the body again.
    return undefined
  }
  const holder = value as Partial<Record<keyof RoundLockHolder, unknown>> | null
  if (
    typeof holder !== "object" ||
    holder === null ||
    typeof holder.command !== "string" ||
    typeof holder.pid !== "number" ||
    typeof holder.since !== "string"
  ) {
    return undefined
  }
  return holder as RoundLockHolder
}

/** The holder of the round lock, as a waiter names it. */
function lockHolderLine(wait: RoundLockWait): string {
  const { holder } = wait
  if (holder === undefined) return "a process holds it whose name the lock file does not carry yet"
  return `pid ${String(holder.pid)} (${holder.command}) has held it since ${holder.since}`
}

/**
 * The wait for the round lock, as the service's health document carries it,
 * and the one place it is shaped: the holder's command and pid, when it took
 * the lock, and when this service began waiting on it. A holder the body does
 * not name yet leaves only the wait's start.
 */
function lockWaitFact(wait: RoundLockWait): Readonly<Record<string, unknown>> {
  const waitingSince = wait.waitingSince.toISOString()
  if (wait.holder === undefined) return { waitingSince }
  const { command, pid, since } = wait.holder
  return { holder: { command, pid }, since, waitingSince }
}

/**
 * The code a watched set of changes ended with, or undefined while any of them
 * is still in line. It is `yrd check`'s own ladder — stuck beats failed beats
 * merged — because a watch is the same question asked over time, and the two
 * answering differently for one change is the whole failure this mirrors. A
 * withdrawn change stands on the failed rung: it did not land, and the next
 * move is its submitter's (@i/10-yrd/24492).
 */
export function endingCode(states: readonly Row["state"][]): YrdCliExitCode | undefined {
  if (
    states.some((state) => state === "queued" || state === "verifying" || state === "checking" || state === "merging")
  ) {
    return undefined
  }
  if (states.some((state) => state === "stuck")) return 2
  if (states.some((state) => state === "failed" || state === "cancelled")) return 1
  return 0
}

/** The URL a remote NAME stands for, which is what the queue calls itself to a stranger (config.ts). */

/** Preserve the run selected by this row's join, including the collapsed latest lens. */
function journalFor<Run extends JournalSummary>(item: WatchRow, journals: Journals<Run>): Run | undefined {
  const runId = item.run?.id ?? item.row.run ?? item.row.live?.run
  if (runId === undefined) return undefined
  const runs = journals.runs.get(journalKey(item.run?.branch ?? item.row.branch, item.run?.head ?? item.row.head))
  if (runs === undefined || runs.length === 0) return undefined
  return runs.find((run) => run.id === runId)
}

/**
 * Where the run journal was looked for, and what was found there — carried in
 * every JSON answer that has journal-derived fields in it, so a reader that
 * sees no `live` and no `run` can tell a queue with nothing running from a
 * machine that holds no journal at all.
 */
function journalFact({ facts, omitted }: ReturnType<typeof journalDiagnostics>) {
  const absent = [facts.absent, omitted].filter((part) => part !== undefined).join("; ")
  const coverage = {
    missingRunTrailers: (facts.missingRunTrailers ?? []).map((entry) => ({
      ...entry,
      state: entry.state ?? "unknown",
      expected: entry.expected === true,
      reason: entry.reason ?? "unresolved: no Run trailer and no recorded expectation metadata",
      selected: entry.selected ?? true,
    })),
    malformed: facts.malformed.map((entry) => ({
      ...entry,
      branch: entry.branch ?? "unknown",
      head: entry.head ?? "unknown",
      segment: entry.segment ?? "unknown",
      state: entry.state ?? "unknown",
      selected: entry.selected ?? true,
      reason:
        entry.reason ??
        (entry.branch === undefined
          ? "unattributable: no acquired change identity matches this journal row"
          : "malformed journal row for the acquired change segment"),
    })),
  }
  return {
    dir: facts.dir,
    ...(absent === "" ? {} : { absent }),
    ...(facts.malformed.length === 0 ? {} : { malformed: facts.malformed }),
    ...(facts.fallbacks === undefined ? {} : { fallbacks: facts.fallbacks }),
    ...(coverage.missingRunTrailers.length === 0 && coverage.malformed.length === 0 ? {} : { coverage }),
    ...(facts.unread === undefined
      ? {}
      : {
          unread: facts.unread,
          unreadReason:
            "unselected round journal files in this read window; selection opens only the linked runs, not unread records or no-Run event segments",
        }),
  }
}

/** Scope diagnostic presentation only; keep every acquired fact for JSON inspection. */
function journalDiagnostics<Run extends JournalSummary>(
  journals: Journals<Run>,
  selectedKeys?: ReadonlySet<string>,
  unfilteredCommand?: () => string,
): Readonly<{ facts: Journals<Run>; omitted?: string }> {
  const { missingRunTrailers = [], absent: baseAbsent, ...base } = journals
  const missing = missingRunTrailers.map((entry) => ({
    ...entry,
    selected:
      selectedKeys === undefined ? (entry.selected ?? true) : selectedKeys.has(journalKey(entry.branch, entry.head)),
  }))
  const malformed = base.malformed.map((entry) => ({
    ...entry,
    selected:
      entry.key === undefined || selectedKeys === undefined ? (entry.selected ?? true) : selectedKeys.has(entry.key),
  }))
  const selectedMissing = missing.filter((entry) => entry.selected && entry.expected !== true)
  const missingCount = missing.filter((entry) => !entry.selected && entry.expected !== true).length
  const malformedCount = malformed.filter((entry) => !entry.selected).length
  const omittedParts = [
    ...(missingCount === 0 ? [] : [`${String(missingCount)} missing-Run segment(s)`]),
    ...(malformedCount === 0 ? [] : [`${String(malformedCount)} malformed row(s)`]),
  ]
  const absent = [
    baseAbsent,
    ...selectedMissing.map(
      ({ branch, head, segment, state, reason }) =>
        `journal detail unavailable: ${branch}@${head}, state ${state ?? "unknown"}, segment ${segment ?? "without opening identity"}, has no Run trailer; ${reason ?? "expectation unknown"}; unlinked journal files were not searched`,
    ),
  ]
    .filter((part) => part !== undefined)
    .join("; ")
  return {
    facts: { ...base, missingRunTrailers: missing, malformed, ...(absent === "" ? {} : { absent }) },
    ...(omittedParts.length === 0
      ? {}
      : {
          omitted: `global journal incompleteness: ${omittedParts.join(", ")} outside or not attributable to the selected change identities; named facts are in execution.coverage; run ${unfilteredCommand?.()} for unfiltered diagnostics`,
        }),
  }
}

/**
 * Raw projection fallback and every unreadable journal row, said on stderr
 * the first time this command sees them. Narration keeps human stdout's
 * table intact; a `--json` consumer reads the same facts from
 * {@link journalFact} instead.
 *
 * The read survives one malformed row (24408) — and a skipped row that nobody
 * prints is exactly the silent error that degrading must not become. `said` is
 * scoped to one invocation, so a watch refreshing every few seconds states a
 * defect once while a NEW one still reaches the reader the round it appears.
 */
function narrateJournalReading(
  io: YrdCliIO,
  journals: Journals<JournalSummary>,
  said: Set<string>,
  omitted?: string,
): void {
  // ONE line, with its counts, whatever the window holds: every round of a
  // queue whose projections are absent falls back together, and 3,006 lines of
  // the same sentence is the cost this states instead (@i/10-yrd/28799).
  const parts = [
    ...(omitted === undefined ? [] : [omitted]),
    ...(journals.fallbacks?.reasons ?? []).map(
      ({ reason, count, example }) =>
        `the projection was ${reason} for ${String(count)} round(s) — those facts were rebuilt by reading their raw journals (e.g. ${example})`,
    ),
    // What the rebuild left behind, in the same breath: a persisted projection
    // never falls back again, and a write failure is named here with its first
    // error rather than re-deriving "missing" on every later read (28908).
    ...(journals.fallbacks === undefined ||
    (journals.fallbacks.persisted === undefined && journals.fallbacks.persistFailures === undefined)
      ? []
      : [
          `rebuilt ${String(journals.fallbacks.count)}, persisted ${String(journals.fallbacks.persisted ?? 0)}${
            journals.fallbacks.persistFailures === undefined
              ? ""
              : `, ${String(journals.fallbacks.persistFailures.count)} write(s) failed: ${journals.fallbacks.persistFailures.example}`
          }`,
        ]),
    ...(journals.unread === undefined || journals.unread === 0
      ? []
      : [
          `${String(journals.unread)} round(s) in the same window were not read: a selection opens only the runs its rows name, and the rest are counted here rather than read (normal selection scoping — pass 'yrd queue show <branch>' or 'yrd queue show --all' to read other rounds)`,
        ]),
  ]
  if (parts.length > 0) {
    const line = `yrd: run journals in ${journals.dir}: ${parts.join("; ")}\n`
    if (!said.has(line)) {
      said.add(line)
      io.stderr(line)
    }
  }
  for (const defect of journals.malformed) {
    const attribution = defect.key === undefined ? "" : ` for ${defect.key}, state ${defect.state ?? "unknown"}`
    const line = `yrd: run journal ${defect.run} has a row that could not be read${attribution}: ${defect.message}; the row was skipped — fix the writer (26230)\n`
    if (said.has(line)) continue
    said.add(line)
    io.stderr(line)
  }
}

/**
 * The declaration a change was JUDGED BY: the one at the commit its record
 * names in `Base:`, not whatever the target carries now. A change judged under
 * checks that have since been renamed must still show the checks it was
 * measured against.
 *
 * When that reading cannot be had — no `Base:` on the record, or the commit is
 * not in this repository — the target's own declaration stands in AND the note
 * says so, in the same breath, because a "not run" measured against the wrong
 * list is a claim nobody made.
 */
async function declarationFor(
  git: Git,
  config: QueueConfig,
  base: string | undefined,
): Promise<Readonly<{ checks: readonly CheckSpec[]; note?: string }>> {
  if (base === undefined) {
    return { checks: config.checks, note: "the record names no base, so these are the checks the target declares now" }
  }
  try {
    const at = await readConfig(git, base, config.target)
    if (at !== undefined) return { checks: at.checks }
    return {
      checks: config.checks,
      note: `${base.slice(0, 12)} carries no .yrd.yml, so these are the checks the target declares now`,
    }
  } catch (error) {
    return {
      checks: config.checks,
      note: `the declaration at ${base.slice(0, 12)} could not be read (${error instanceof Error ? error.message : String(error)}), so these are the checks the target declares now`,
    }
  }
}

/** How the change ended, in the word `checksOf` needs to judge its last check. */
function endingOf(row: Row): "merged" | "failed" | "stuck" | "open" {
  return row.state === "merged" || row.state === "failed" || row.state === "stuck" ? row.state : "open"
}

function areRefMapsEqual(
  a: ReadonlyMap<string, string> | undefined,
  b: ReadonlyMap<string, string> | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  if (a.size !== b.size) return false
  for (const [key, val] of a) {
    if (b.get(key) !== val) return false
  }
  return true
}

export type EventListingResult<Run extends JournalSummary = JournalRun> = Readonly<{
  format: "event"
  /** One status claim read with the queue refs, outside change authority and observation fences. */
  runnerTip?: string
  all: readonly Row[]
  document: readonly Row[]
  history: ReadonlyMap<string, readonly EventHistoryRow[]>
  journals: Journals<Run>
  /** The journal read as this machine's answer: absent and unreadable stay apart from a readable empty one. */
  execution: Local<Execution<Run>>
  drafts: DraftReading | undefined
  acquisition?: Readonly<{ read: number; retained: number }>
  currentScope?: NonNullable<Awaited<ReturnType<typeof readEventQueueWithChanges>>["currentScope"]>
  pause: PauseRecord | undefined
  overrides: OverrideTable
  changes: ReadonlyMap<string, EventChange>
  invalid: Awaited<ReturnType<typeof readEventQueueWithChanges>>["invalid"]
  observation: GitObservation
}>

type EventHistoryRow = Readonly<{
  row: Row
  events: readonly (Pick<Event, "id" | "type" | "props" | "links"> & Partial<Pick<Event, "writer">>)[]
}>

interface EventListingCache {
  queuePrefix: string
  queueRefs: ReadonlyMap<string, string>
  targetOid: string
  branchRefs: ReadonlyMap<string, string>
  lastHeadListingAt: number
  reading: EventListingResult<JournalSummary>
  draftWindow?: DraftWindow
}

const eventListingCaches = new Map<string, EventListingCache>()

/** Reset the process-wide event listing cache (for tests). */
export function clearEventListingCache(): void {
  eventListingCaches.clear()
}

/**
 * Run ids whose journal is proven terminal in THIS process (28918): a round
 * whose writer is gone can never grow its journal again, so the terminality
 * probe answers from here and never charges a dead round another claim read. A
 * journal whose repair then fails to persist is separately remembered by the
 * reader's failed-persist memo under its source.
 */
const terminalJournalRuns = new Set<string>()

/**
 * The "may this run's journal be rebuilt from raw" probe handed to the reader
 * (28918). The reader is forbidden to read liveness itself, so it is judged
 * here, in the CLI, from the runner claim and the live process — and injected
 * as a plain fact. Four verdicts (@cto fbb2f3a7):
 *
 *   - the claim shows a LIVE runner, and the run's own header names that
 *     runner's pid ................................. no repair: it may still write;
 *   - the claim shows a DEAD runner, and the run's own header names that
 *     runner's pid ................................. terminal, and remembered for
 *     the process, so a dead round never costs another claim read;
 *   - otherwise, the run's own header pid is GONE ... terminal;
 *   - otherwise, the header pid still exists ....... UNDECIDED — a RECYCLED pid
 *     cannot be told from a writer still finishing, so the artifact is left
 *     alone and the reason is REPORTED.
 *
 * The claim speaks ONLY for the run its own pid wrote. A round does not have to
 * run inside the service runner: `yrd merge <branch>` runs a change's checks and
 * merge in ITS own process (cli.ts), and that is the documented way out of a
 * STOPPED line — exactly when the service claim reads dead. Reading such a
 * growing round terminal would rebuild its projection mid-growth, the very
 * snapshot-over-growth the predicate forbids. So the per-run header pid decides
 * every run the claim does not name, however the claim reads.
 *
 * A journal that names no pid, or whose header cannot be read, is left alone
 * too: unproven is never read as terminal.
 */
export function runTerminalProbe(
  liveness: RunnerLiveness,
  dir: string,
  onLeftAlone: (message: string) => void,
): (id: string) => boolean {
  return (id) => {
    if (terminalJournalRuns.has(id)) return true
    const path = join(dir, `${id}.jsonl`)
    let pid: number | undefined
    try {
      // readRunHeader reads a gzip-retained `<id>.jsonl.gz` itself (34923).
      pid = readRunHeader(path).pid
    } catch (error) {
      onLeftAlone(
        `run ${id}: source-changed, left alone — ${liveness.why}; its header could not be read: ${String(error)}`,
      )
      return false
    }
    // The claim proves the writer's death only for the run that writer wrote.
    if (liveness.kind !== "unknown" && pid === liveness.pid) {
      if (liveness.kind === "live") return false
      terminalJournalRuns.add(id)
      return true
    }
    if (pid === undefined) {
      onLeftAlone(
        `run ${id}: source-changed, left alone — ${liveness.why}; its journal names no pid to judge the writer by`,
      )
      return false
    }
    // The run's own pid is judged on the LOCAL /proc. That is sound while this
    // workdir and its journals are host-local — the same assumption the runner
    // claim is held to above, where a claim from another host is `unknown`. A
    // run header carries no host to compare, so under a SHARED workdir this
    // fallback proves nothing across hosts and must be read as a guess.
    if (pidPresence(pid) === "present") {
      onLeftAlone(
        `run ${id}: source-changed, left alone — ${liveness.why}; its writer PID ${String(pid)} is present, so the round may still be finishing`,
      )
      return false
    }
    terminalJournalRuns.add(id)
    return true
  }
}

type EventListingOptions = Readonly<{
  all?: boolean
  /** The list consumer's captured environment for its live/recent history scope. */
  recent?: Readonly<{ env: NodeJS.ProcessEnv }>
  directHistory?: boolean
  currentOpenIssues?: NonNullable<Parameters<typeof readEventQueueWithChanges>[4]>["openIssueIds"]
  drafts?: boolean
  now?: number | Date
  forceFresh?: boolean
  draftWindow?: DraftWindow
  onRetry?: (message: string) => void
  /** Derived attempt failures are loud but cannot cancel authoritative queue work. */
  onIssueDiagnosticsUnavailable?: (message: string) => void
  /** Acquire only this change's hot/cold history and its event-linked journals. */
  branch?: string
  /** One-shot list omits command detail; watch and show keep eager detail. */
  journalDetail?: "include" | "omit"
  /** Compact history uses only the event chains and their IDs. */
  skipJournals?: boolean
  noAnnotations?: boolean
  /**
   * The rows this listing will print, when it knows them (#38870). Handing them over is also how a caller asks for a
   * narrow journal read: only the rounds these rows name are opened, and the rest are counted in `unread`, never read
   * to prove them absent. A listing reads the folds of every change it can see (14,445 here) but prints 288, so
   * without this every round in the window pays a read it cannot draw. Absent, every round in the window is read,
   * which is what a reader that must judge rounds no listed row names (a summary, `show --all`) needs.
   */
  journalRowIncluded?: (row: Row) => boolean
  /**
   * The oldest post-merge attempt a listing opens for its issue diagnostics (#38870). A listing that prints 24 h of
   * changes cannot show a diagnostic from an older merge; absent, every attempt file is read.
   */
  issueDiagnosticsNotBefore?: Date
  /** How far back an unwindowed read reads run journals; absent, {@link FULL_READ_RUNS_MS}. */
  journalSinceMs?: number
}>

/**
 * Where a local status mirror keeps origin's branch heads (#38711). Never `refs/heads/`: the mirror repository is
 * shared with the author worktrees, so updating `refs/heads/*` there force-resets whatever an author has not pushed.
 */
const MIRROR_HEADS_PREFIX = "refs/yrd-mirror/heads/"

/**
 * The branch heads a listing reads. A remote store advertises them directly; a local mirror has them under yrd's own
 * namespace and they are re-keyed to `refs/heads/<branch>` so every reader below keeps one ref shape.
 */
async function listQueueHeads(store: QueueReadStore): Promise<ReadonlyMap<string, string>> {
  if (store.remote !== undefined) return listRefs("refs/heads/", store)
  const mirrored = await listRefs(MIRROR_HEADS_PREFIX, store)
  return new Map([...mirrored].map(([ref, oid]) => [`refs/heads/${ref.slice(MIRROR_HEADS_PREFIX.length)}`, oid]))
}

/** Read an event queue through Gitomic and project its change chains and draft branch heads. */
export function readEventListing(
  git: GitRunner,
  config: QueueConfig,
  repo: string,
  workdir: string,
  targetOid: string,
  store: QueueReadStore,
  options: EventListingOptions & { all: true; journalDetail?: "include" },
): Promise<EventListingResult & { drafts: DraftReading }>
export function readEventListing(
  git: GitRunner,
  config: QueueConfig,
  repo: string,
  workdir: string,
  targetOid: string,
  store: QueueReadStore,
  options: EventListingOptions & { journalDetail: "omit" },
): Promise<EventListingResult<JournalSummary>>
export function readEventListing(
  git: GitRunner,
  config: QueueConfig,
  repo: string,
  workdir: string,
  targetOid: string,
  store: QueueReadStore,
  options?: EventListingOptions & { journalDetail?: "include" },
): Promise<EventListingResult>
export function readEventListing(
  git: GitRunner,
  config: QueueConfig,
  repo: string,
  workdir: string,
  targetOid: string,
  store: QueueReadStore,
  options: EventListingOptions,
): Promise<EventListingResult<JournalSummary>>
export async function readEventListing(
  git: GitRunner,
  config: QueueConfig,
  repo: string,
  workdir: string,
  targetOid: string,
  store: QueueReadStore,
  options: EventListingOptions = {},
): Promise<EventListingResult<JournalSummary>> {
  const queuePrefix = `${queueRefPrefix(config.target.branch)}/`
  const runnerRefName = `${queueRefPrefix(config.target.branch)}/runner`
  const changePrefix = `${queuePrefix}changes/`
  const coldPrefix = archivedChangesPrefix(config.target.branch)
  const recent = options.all === true || options.branch !== undefined ? undefined : options.recent
  const currentOpenIssues = options.currentOpenIssues
  const cacheKey = `${repo}#${config.target.remote}#${config.target.branch}#all:${options.all === true}#recent:${recent !== undefined}#directHistory:${options.directHistory === true}#drafts:${options.drafts === true}#branch:${JSON.stringify(options.branch)}#journalDetail:${options.skipJournals === true ? "skip" : (options.journalDetail ?? "include")}#noAnnotations:${options.noAnnotations === true}`
  const cache = currentOpenIssues === undefined ? eventListingCaches.get(cacheKey) : undefined
  const annotate = (reading: EventListingResult<JournalSummary>, notBefore?: Date) =>
    options.noAnnotations === true
      ? reading
      : withPostMergeIssueDiagnostics(reading, workdir, options.onIssueDiagnosticsUnavailable, notBefore)
  const nowMs =
    typeof options.now === "number" ? options.now : options.now instanceof Date ? options.now.getTime() : Date.now()
  const draftWindow = options.draftWindow ?? "7d"
  const draftWindowChanged = cache !== undefined && cache.draftWindow !== draftWindow
  const recentWindowExpired =
    recent !== undefined &&
    cache !== undefined &&
    cache.reading.all.some((row) => row.endedAt !== undefined && row.endedAt.getTime() < nowMs - READ_HORIZON_MS)
  const selectedRefs =
    options.branch === undefined
      ? undefined
      : [changesRef(config.target.branch, options.branch), `${coldPrefix}${options.branch}`]
  const journalsFor = async (
    history: EventListingResult["history"],
    rows: EventListingResult["all"],
  ): Promise<Readonly<{ journals: Journals<JournalSummary>; execution: Local<Execution<JournalSummary>> }>> => {
    const detail = options.journalDetail ?? "include"
    const dir = join(workdir, "logs")
    if (options.skipJournals === true) {
      const absent = "Compact history did not read run journals"
      return { journals: { dir, absent, malformed: [], runs: new Map() }, execution: localAbsent(absent) }
    }
    // A directory this process could not list is not the same as one that held
    // nothing (#28522): the ingress source travels with the read result below.
    const read = (
      runTerminal?: (id: string) => boolean,
    ): Readonly<{ journals: Journals<JournalSummary>; source: LocalSource<Journals<JournalSummary>> }> => {
      const judged = runTerminal === undefined ? {} : { runTerminal }
      const listed = new Set(
        rows
          .filter((row) => options.journalRowIncluded === undefined || options.journalRowIncluded(row))
          .map((row) => row.branch),
      )
      const segments =
        options.branch === undefined
          ? [...history].filter(([branch]) => listed.has(branch)).flatMap(([, entries]) => entries.slice(0, 1))
          : (history.get(options.branch) ?? [])
      const ids = segments.flatMap(({ events }) =>
        events.flatMap((event) => {
          const id = trailer(event, EVENT_TRAILERS.run)
          return id === undefined ? [] : [id]
        }),
      )
      const source: LocalSource<Journals<JournalSummary>> =
        options.branch === undefined && recent === undefined && options.journalRowIncluded === undefined
          ? readJournalSource(dir, { detail, sinceMs: options.journalSinceMs ?? FULL_READ_RUNS_MS, ...judged })
          : readJournalSource(dir, { runIds: ids, branch: options.branch, detail, ...judged })
      const journals: Journals<JournalSummary> =
        source.kind === "readable" || source.kind === "malformed-partial"
          ? source.value
          : { dir, malformed: [], runs: new Map() }
      // enumerateChangeSegments has already validated the complete event chain.
      // Only its own known opening and wholly pre-execution sequence prove an
      // expected absence; the resting state alone cannot erase prior execution.
      const missingRunTrailers = segments
        .filter(({ events }) => !events.some((event) => trailer(event, EVENT_TRAILERS.run) !== undefined))
        .map(({ row, events }) => {
          const opening = events[0]
          const preExecution =
            opening?.type === "opened" &&
            trailer(opening, EVENT_TRAILERS.commit) === row.head &&
            row.diagnostic === undefined &&
            events.every((event) =>
              ["opened", "verifying", "admission-warning", "ignored", "unignored", "cancelled", "notified"].includes(
                event.type,
              ),
            )
          const cancelled = events.filter((event) => event.type === "cancelled")
          const pending =
            preExecution && cancelled.length === 0 && (row.state === "queued" || row.state === "verifying")
          // Advanced local retirement appends another dropped custody event to an already-cancelled change.
          // Complete pre-execution history still proves expected absence when every cancellation is a drop, or a
          // `yrd withdraw`, which ends open work with reason "withdrawn" (withdraw.ts; 33323).
          const endings = cancelled.map((event) => trailer(event, EVENT_TRAILERS.reason))
          const ended =
            preExecution &&
            row.state === "cancelled" &&
            cancelled.length > 0 &&
            endings.every((reason) => reason === "dropped" || reason === "withdrawn")
          return {
            branch: row.branch,
            head: row.head,
            ...(opening === undefined ? {} : { segment: opening.id }),
            state: row.state,
            expected: pending || ended,
            reason: pending
              ? "pending Run linkage: complete recorded segment has not entered execution"
              : ended
                ? `${endings.includes("withdrawn") ? "withdrawn" : "dropped"} before execution: the submission opened ${trailer(opening!, EVENT_TRAILERS.time) ?? opening!.id.slice(0, 12)} has no execution event; an earlier submission of this branch may have run`
                : row.state === "failed"
                  ? "run not recorded (pre-fix row)"
                  : "unresolved: recorded history does not establish an expected pre-execution absence of a Run trailer",
          }
        })
      const acquired = [...history.values()].flat()
      const malformed = journals.malformed.map((entry) => {
        const identities = acquired.filter(({ row }) => journalKey(row.branch, row.head) === entry.key)
        const linked = identities.filter(({ events }) =>
          events.some((event) => trailer(event, EVENT_TRAILERS.run) === entry.run),
        )
        const matching = linked.length === 0 ? identities : linked
        const identity = identities[0]?.row
        const states = new Set(matching.map(({ row }) => row.state))
        const linkedSegment = linked.length === 1 ? linked[0]?.events[0]?.id : undefined
        return {
          ...entry,
          ...(identity === undefined ? {} : { branch: identity.branch, head: identity.head }),
          state: states.size === 1 ? (matching[0]?.row.state ?? "unknown") : "unknown",
          ...(linkedSegment === undefined ? {} : { segment: linkedSegment }),
          reason:
            identity === undefined
              ? "unattributable: no acquired change identity matches this journal row"
              : linked.length === 0
                ? "malformed journal row; change identity is known but Run-to-segment linkage is unrecorded"
                : linked.length > 1
                  ? "malformed journal row; segment is ambiguous across acquired histories, differing states remain unknown"
                  : "malformed journal row for the acquired change segment",
        }
      })
      return { journals: { ...journals, missingRunTrailers, malformed }, source }
    }
    // A source-changed artifact is repaired only when its round's writer is
    // proven gone (28918), and that proof costs a Git read of the runner claim.
    // The first read runs with the process memo alone — no claim read — so a
    // healthy queue (nothing source-changed) never pays for the question; the
    // reader consults the probe ONLY on a source-changed artifact, so whatever
    // it asks about is exactly what cannot be reused.
    const asked = new Set<string>()
    let outcome = read((id) => {
      asked.add(id)
      return terminalJournalRuns.has(id)
    })
    if (asked.size > 0 && ![...asked].every((id) => terminalJournalRuns.has(id))) {
      const left: string[] = []
      const liveness = await readRunnerLiveness(git, repo, config.target.branch, config.target.remote, runnerTip)
      const judged = read(runTerminalProbe(liveness, dir, (message) => left.push(message)))
      outcome =
        left.length === 0
          ? judged
          : {
              journals: {
                ...judged.journals,
                absent: [judged.journals.absent, ...left].filter((part) => part !== undefined).join("; "),
              },
              source: judged.source,
            }
    }
    const { journals, source } = outcome
    return {
      journals,
      execution:
        source.kind === "absent"
          ? localAbsent(`run journal not found at ${dir}`)
          : source.kind === "unreadable"
            ? localAbsent(source.why)
            : localValue(executionOf(journals)),
    }
  }

  const observe = async (qRefs: ReadonlyMap<string, string>, bRefs: ReadonlyMap<string, string>) =>
    git.observe({
      version: 1,
      root: {
        remote: await remoteUrl(git, config.target.remote),
        targetRef: `refs/heads/${config.target.branch}`,
        targetOid,
      },
      checked: [],
      fence: {
        // The runner beats independently. The observer compares every selected
        // prefix against the remote, so the broad queue prefix would still
        // fence the runner even after removing it from refs below.
        prefixes: [
          ...new Set([
            ...(selectedRefs === undefined ? ["refs/heads/", changePrefix, coldPrefix] : selectedRefs),
            ...[...qRefs.keys()].filter((ref) => !ref.startsWith(changePrefix) && !ref.startsWith(coldPrefix)),
          ]),
        ],
        refs: [...qRefs, ...bRefs].map(([ref, oid]) => ({ ref, oid })),
      },
    })

  // 1. Fetch event refs first. A local store keeps this one listing for the round: the chain selection and the ops
  // read take their refs from it instead of listing all 27k refs twice more (28925).
  let advertised: ReadonlyMap<string, string> | undefined = await listRefs("refs/", store)
  const sharesListing = store.remote === undefined
  const listedRefs = new Map(
    [...advertised].filter(([ref]) => ref.startsWith(queuePrefix) || ref.startsWith(coldPrefix)),
  )
  const runnerTip = listedRefs.get(runnerRefName)
  // A heartbeat moves on its own cadence. It must not invalidate change-state
  // caching or make an otherwise stable Git observation fence fail.
  const queueRefs = new Map(
    [...listedRefs].filter(
      ([ref]) =>
        ref !== runnerRefName &&
        (selectedRefs === undefined ||
          (!ref.startsWith(changePrefix) && !ref.startsWith(coldPrefix)) ||
          selectedRefs.includes(ref)),
    ),
  )

  const eventRefsUnchanged =
    cache !== undefined && cache.targetOid === targetOid && areRefMapsEqual(cache.queueRefs, queueRefs)

  const headListingRecent = cache !== undefined && nowMs - cache.lastHeadListingAt < 60_000

  const firstUndatedHead = cache?.reading.drafts?.undated[0]?.head
  const undatedDraftsFetched =
    firstUndatedHead !== undefined &&
    (await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${firstUndatedHead}\n`).then(
      (output) => output.trim().endsWith(" commit"),
      () => false,
    ))

  let openBranchDeleted = false
  if (cache !== undefined && eventRefsUnchanged && headListingRecent) {
    for (const [branch, change] of cache.reading.changes) {
      if (isOpen(change.status)) {
        const openedAt = change.since?.getTime() ?? 0
        if (nowMs - openedAt >= 60_000) {
          const branchRef = `refs/heads/${branch}`
          if (cache.branchRefs.has(branchRef)) {
            const current = await listRefs(branchRef, store)
            if (current.size === 0) {
              openBranchDeleted = true
              break
            }
          }
        }
      }
    }
  }

  // 2. An unchanged event-ref fetch reuses the last round if head listing is recent
  if (
    options?.forceFresh !== true &&
    !recentWindowExpired &&
    eventRefsUnchanged &&
    headListingRecent &&
    !openBranchDeleted &&
    !undatedDraftsFetched &&
    !draftWindowChanged
  ) {
    return annotate({
      ...cache.reading,
      ...(runnerTip === undefined ? { runnerTip: undefined } : { runnerTip }),
      observation: await observe(cache.queueRefs, cache.branchRefs),
      ...(await journalsFor(cache.reading.history, cache.reading.all)),
    })
  }

  // 3. Head listing: runs at most once a minute, or when event-ref fetch reports a change
  let branchRefs: ReadonlyMap<string, string>
  let headListingAt: number
  if (
    options?.forceFresh === true ||
    !eventRefsUnchanged ||
    !headListingRecent ||
    openBranchDeleted ||
    draftWindowChanged
  ) {
    branchRefs = options.branch === undefined && recent === undefined ? await listQueueHeads(store) : new Map()
    headListingAt = nowMs
  } else {
    branchRefs = cache.branchRefs
    headListingAt = cache.lastHeadListingAt
  }

  // If event refs were unchanged and branch heads also didn't change:
  if (
    options?.forceFresh !== true &&
    !recentWindowExpired &&
    eventRefsUnchanged &&
    !openBranchDeleted &&
    areRefMapsEqual(cache?.branchRefs, branchRefs) &&
    !undatedDraftsFetched &&
    !draftWindowChanged
  ) {
    cache.lastHeadListingAt = headListingAt
    return annotate({
      ...cache.reading,
      ...(runnerTip === undefined ? { runnerTip: undefined } : { runnerTip }),
      observation: await observe(cache.queueRefs, branchRefs),
      ...(await journalsFor(cache.reading.history, cache.reading.all)),
    })
  }

  // 4. Full read
  const metadataRead =
    recent === undefined
      ? undefined
      : {
          process: createProcess({ cwd: repo, env: recent.env }),
          selection: git.selection,
          env: recent.env,
          since: nowMs - READ_HORIZON_MS,
          maxBytes: 64 * 1024 * 1024,
          timeoutMs: 30_000,
        }
  await using _metadataOwner = metadataRead?.process
  // The multi-prefix reader takes a FRESH inventory itself when a selected ref moved between its
  // advertisement and its fetch, bounded, and throws a typed exhaustion when a hot queue will not
  // settle (29386, moved down from this listing). This listing takes whatever that one reader
  // returns; only the fence loop below still retries, and only per-branch fences.
  const readingBranch = options.branch
  const acquire =
    readingBranch === undefined
      ? () =>
          readEventQueueWithChanges(
            store,
            config.target.branch,
            metadataRead,
            sharesListing ? advertised : undefined,
            currentOpenIssues === undefined ? undefined : { openIssueIds: currentOpenIssues, git },
          )
      : () =>
          Promise.all([
            readEventQueue(store, config.target.branch),
            readBranchHistory(store, config.target.branch, readingBranch, { invalid: "return" }),
          ]).then(([queue, selected]) => ({
            queue,
            histories: new Map(selected.history === undefined ? [] : [[readingBranch, selected.history]]),
            invalid: new Map(selected.invalid === undefined ? [] : [[readingBranch, selected.invalid]]),
            currentScope: undefined,
          }))
  const acquired = await acquire()
  let queue = acquired.queue
  const histories = new Map(acquired.histories)
  const invalid = new Map(acquired.invalid)
  const changes = new Map([...histories].map(([branch, history]) => [branch, history.state]))
  // Keep this acquisition alive across fences. A moving history only needs its
  // own hot+cold read; restarting the listing reacquires every archived chain.
  // The inventory has selected its chains, so drop the 27k-ref listing: held to the end, it raised the peak that
  // drawing sets by 17 MB (28925).
  advertised = undefined
  // The first pass reads the shared listing's own inventory; a pass after a retry lists fresh.
  let inventoryShared = sharesListing
  for (;;) {
    try {
      // A scoped read omits old histories, but an advertised ref that vanished
      // before its second inventory must not become an ordinary empty result.
      // A shared listing is the chain inventory itself, so there is no second one.
      if (recent !== undefined && !inventoryShared) {
        const omitted = [...queueRefs].filter(([ref]) => {
          const branch = ref.startsWith(changePrefix)
            ? ref.slice(changePrefix.length)
            : ref.startsWith(coldPrefix)
              ? ref.slice(coldPrefix.length)
              : undefined
          return branch !== undefined && !changes.has(branch) && !invalid.has(branch)
        })
        if (omitted.length > 0) {
          const current = await listRefs("refs/", store)
          for (const [ref, tip] of omitted) {
            const branch = ref.startsWith(changePrefix) ? ref.slice(changePrefix.length) : ref.slice(coldPrefix.length)
            if (!current.has(changesRef(config.target.branch, branch)) && !current.has(`${coldPrefix}${branch}`)) {
              throw new EventListingMoved(ref, undefined, tip)
            }
          }
        }
      }
      assertEventListingFence(
        config.target.branch,
        queue,
        changes,
        queueRefs,
        invalid,
        currentOpenIssues === undefined ? recent === undefined : "live",
      )
      break
    } catch (error) {
      if (!(error instanceof EventListingMoved)) throw error
      inventoryShared = false
      const branch = error.ref.startsWith(changePrefix)
        ? error.ref.slice(changePrefix.length)
        : error.ref.startsWith(coldPrefix)
          ? error.ref.slice(coldPrefix.length)
          : undefined
      const selected =
        branch === undefined
          ? undefined
          : await readBranchHistory(store, config.target.branch, branch, { invalid: "return" })
      const nextQueue = branch === undefined ? await readEventQueue(store, config.target.branch) : undefined
      const current = selected?.history?.state.tip ?? selected?.invalid?.tip ?? nextQueue?.tip ?? null
      const evidence = `read ${error.read ?? "absent"}, observed ${error.observed ?? "absent"}, current ${current ?? "absent"}`
      if (current === null) throw new Error(`${error.ref} disappeared during event list: ${evidence}`)
      const events =
        selected?.history?.events ??
        selected?.invalid?.events ??
        (await (await openEvents({ ...store, ref: error.ref, writer: "yrd" })).events({ at: current, complete: true }))
      const lineage = new Set(events.map((event) => event.id))
      for (const tip of [error.read, error.observed]) {
        if (tip !== undefined && tip !== current && !lineage.has(tip)) {
          throw new Error(`${error.ref} diverged during event list: ${evidence}`)
        }
      }
      if (branch !== undefined && selected !== undefined) {
        if (selected.invalid !== undefined) {
          invalid.set(branch, selected.invalid)
          histories.delete(branch)
          changes.delete(branch)
        } else if (selected.history !== undefined) {
          histories.set(branch, selected.history)
          changes.set(branch, selected.history.state)
          invalid.delete(branch)
        }
        queueRefs.delete(changesRef(config.target.branch, branch))
        queueRefs.delete(`${coldPrefix}${branch}`)
        queueRefs.set(selected.ref, current)
      } else if (nextQueue !== undefined) {
        queue = nextQueue
        queueRefs.set(error.ref, current)
      }
      options.onRetry?.(
        selected?.invalid === undefined
          ? `${error.ref} advanced during event list: ${evidence}; reading again\n`
          : `${error.ref} advanced during event list and is malformed: ${evidence}; ${selected.invalid.error}\n`,
      )
    }
  }
  const directMerges =
    options.branch === undefined && recent === undefined && currentOpenIssues === undefined
      ? await eventDirectMergeCommits(git, config.target.branch, targetOid, queue.declaration, histories, new Set(), {
          allHistory: options.directHistory,
        })
      : []
  const listNow =
    options.now instanceof Date ? options.now : options.now !== undefined ? new Date(options.now) : new Date()
  const heads = new Map([...branchRefs].map(([ref, oid]) => [ref.slice("refs/heads/".length), oid]))
  const since = draftWindow === "all" ? undefined : new Date(listNow.getTime() - DRAFT_WINDOW_MS)
  const drafts =
    recent !== undefined
      ? undefined
      : options.branch === undefined
        ? await readDrafts(
            git,
            withoutIgnoredDraftHeads(
              {
                heads: new Map([...heads].filter(([branch]) => !invalid.has(branch))),
                changes: [...changes].flatMap(([branch, change]) =>
                  change.commit === undefined ? [] : [{ change: { branch, head: change.commit } }],
                ),
              },
              config.ignore,
            ),
            { targetSha: targetOid, since },
          )
        : { dated: [], undated: [], older: 0 }
  // Status comes only from the event fold (25041): a change whose branch is gone stays open
  // until a queue round records its ending, so a reader never shows a state no event holds.
  const segmentsByBranch = new Map(
    [...histories].map(
      ([branch, history]) =>
        [branch, enumerateChangeSegments(history.events, changesRef(config.target.branch, branch), repo)] as const,
    ),
  )
  const segmentStates = new Map(
    [...segmentsByBranch].map(([branch, segments]) => [branch, segments.map((segment) => segment.state)] as const),
  )
  const historyRows = new Map(
    [...segmentsByBranch].map(
      ([branch, segments]) =>
        [
          branch,
          segments
            .map((segment): EventHistoryRow => {
              const projected = eventRows(new Map([[branch, segment.state]]))[0]
              if (projected === undefined) {
                throw new Error(`event change ${branch} lost opened segment ${segment.opened}`)
              }
              // `position` is a place in the merge line, and this fold saw ONE branch:
              // its in-line set has a single member, so any position here is a constant
              // 1 that names no line. The whole-queue fold injects the real position
              // back exactly where the reading folded the whole queue (29342).
              const { position: _position, ...row } = projected
              return { row, events: segment.events }
            })
            .reverse(),
        ] as const,
    ),
  )
  const draftsToInclude =
    drafts === undefined ? [] : draftWindow === "all" ? [...drafts.dated, ...drafts.undated] : drafts.dated
  const selected = eventListRows(segmentStates, draftsToInclude, {
    all: options.all,
    drafts: options.drafts,
    now: listNow,
  })
  const invalidRows: Row[] = [...invalid].map(([branch, defect]) => ({
    branch,
    head: defect.tip,
    state: "invalid",
    format: "event",
    ref: defect.ref,
    tip: defect.tip,
    error: defect.error,
    diagnostic: `${defect.ref}@${defect.tip}: ${defect.error}`,
    subject: defect.error,
  }))
  const directRows: Row[] = directMerges
    .filter((commit) => options.all === true || listNow.getTime() - commit.at.getTime() <= READ_HORIZON_MS)
    .map((commit): Row => ({
      at: commit.at,
      head: commit.commit,
      branch: commit.target,
      reason: directMergeLine(commit),
      state: "direct",
      subject: commit.subject,
    }))
    .sort((left, right) => (right.at?.getTime() ?? 0) - (left.at?.getTime() ?? 0))
  const titles =
    options.noAnnotations === true
      ? new Map<string, string>()
      : await subjects(
          git,
          [...selected.table, ...selected.document, ...directRows].map((row) => row.head),
        )
  const titled = (rows: readonly Row[]) =>
    rows.map((row) => ({
      ...row,
      ...(row.state === "invalid" || titles.get(row.head) === undefined ? {} : { subject: titles.get(row.head) }),
    }))
  // `position` is "1-based place in line ... absent otherwise" (queue-core table.ts),
  // so only a fold of every changed branch can name one. `queue list` reads that fold;
  // a scoped `show <branch>` reads one branch and therefore states no position, while
  // `show --all` reads the whole queue and takes the same positions list reports (29342).
  const linePositions =
    options.branch === undefined
      ? new Map(
          [...selected.table, ...selected.document].flatMap((row) =>
            row.position === undefined ? [] : [[row.branch, row.position] as const],
          ),
        )
      : new Map<string, number>()
  const titledHistory = new Map(
    [...historyRows].map(
      ([branch, entries]) =>
        [
          branch,
          entries.map(({ row, events }, index) => {
            const titledRow = titled([row])[0] as Row
            const position = index === 0 ? linePositions.get(branch) : undefined
            return { row: position === undefined ? titledRow : { ...titledRow, position }, events }
          }),
        ] as const,
    ),
  )
  const all = titled([...selected.table, ...invalidRows, ...directRows])
  const document = titled([...selected.document, ...invalidRows, ...directRows])
  const observation = await observe(queueRefs, branchRefs)
  const operational =
    // The queue and pause refs come from this round's listing, as queueRefs holds them; it is live to the end anyway.
    (
      await readEventOpsWithRefs(
        store,
        git,
        config.target.branch,
        targetOid,
        sharesListing ? { refs: queueRefs } : undefined,
        {
          knownQueue: queue,
        },
      )
    ).ops
  if (operational.queue.tip !== queue.tip) {
    throw new EventRefsMoved(
      [queueRef(config.target.branch)],
      `${queueRef(config.target.branch)} moved from ${queue.tip} to ${operational.queue.tip} during listing; retry the read`,
    )
  }
  const reading: EventListingResult<JournalSummary> = {
    format: "event",
    ...(runnerTip === undefined ? {} : { runnerTip }),
    all,
    document,
    history: titledHistory,
    ...(await journalsFor(titledHistory, all)),
    drafts,
    pause: operational.stop,
    overrides: operational.overrides,
    changes,
    invalid,
    observation,
    ...(acquired.currentScope === undefined ? {} : { currentScope: acquired.currentScope }),
    ...(recent === undefined
      ? {}
      : {
          acquisition: {
            read: histories.size + invalid.size,
            retained: [...queueRefs.keys()].filter((ref) => ref.startsWith(changePrefix) || ref.startsWith(coldPrefix))
              .length,
          },
        }),
  }

  if (currentOpenIssues === undefined) {
    eventListingCaches.set(cacheKey, {
      queuePrefix,
      queueRefs,
      targetOid,
      branchRefs,
      lastHeadListingAt: headListingAt,
      reading,
      draftWindow,
    })
  }

  return annotate(reading, options.issueDiagnosticsNotBefore)
}

function withPostMergeIssueDiagnostics<Run extends JournalSummary>(
  reading: EventListingResult<Run>,
  workdir: string,
  reportUnavailable?: (message: string) => void,
  diagnosticsNotBefore?: Date,
): EventListingResult<Run> {
  const failures = readPostMergeIssueDiagnostics(workdir, reportUnavailable, {
    includeRefusals: true,
    ...(diagnosticsNotBefore === undefined ? {} : { notBefore: diagnosticsNotBefore }),
  })
  if (failures.length === 0) return reading
  type Failure = (typeof failures)[number]
  const matches = (failure: Failure, row: Row, events: readonly { id: string }[]) => {
    const fact = failure.submitted
    return fact === undefined
      ? row.merge === failure.mergeSha && events.some((event) => event.id === failure.mergedEvent)
      : row.head === fact.head && events.some((event) => event.id === fact.event)
  }
  const issueDiagnostic = (failure: Failure, historical = "") => {
    const fact = failure.submitted
    const event =
      fact === undefined
        ? `merged event ${failure.mergedEvent} at ${failure.mergeSha}`
        : `submitted event ${fact.event} at ${fact.head}`
    const outcome = failure.refused === true ? "refused" : "failed"
    return `issuesProvider call ${outcome} for ${historical}${event} (${failure.providerId}): ${failure.diagnostic}`
  }
  const byBranch = new Map<string, typeof failures>()
  for (const failure of failures) byBranch.set(failure.branch, [...(byBranch.get(failure.branch) ?? []), failure])
  const history = new Map(
    [...reading.history].map(([branch, entries]) => {
      const branchFailures = byBranch.get(branch) ?? []
      return [
        branch,
        entries.map(({ row, events }) => {
          const matched = branchFailures.filter((failure) => matches(failure, row, events))
          if (matched.length === 0) return { row, events }
          const added = matched.map((failure) => issueDiagnostic(failure))
          return { row: { ...row, diagnostic: [row.diagnostic, ...added].filter(Boolean).join("; ") }, events }
        }),
      ] as const
    }),
  )
  const decorate = (rows: readonly Row[]): readonly Row[] =>
    rows.map((row) => {
      const matched = (byBranch.get(row.branch) ?? []).filter((failure) =>
        history.get(row.branch)?.some((entry) => matches(failure, entry.row, entry.events)),
      )
      if (matched.length === 0) return row
      const added = matched.map((failure) => issueDiagnostic(failure, "historical "))
      return { ...row, diagnostic: [row.diagnostic, ...added].filter(Boolean).join("; ") }
    })
  return { ...reading, history, all: decorate(reading.all), document: decorate(reading.document) }
}

/** A history read and its final observation must name the same event tips. */
class EventListingMoved extends Error {
  constructor(
    readonly ref: string,
    readonly read: string | undefined,
    readonly observed: string | undefined,
  ) {
    super(
      read === undefined
        ? `${ref} appeared during event list at ${observed}; read the queue again`
        : `${ref} moved during event list: read ${read}, observed ${observed ?? "absent"}`,
    )
  }
}

export function assertEventListingFence(
  name: string,
  queue: Pick<EventQueue, "tip">,
  changes: ReadonlyMap<string, EventChange>,
  advertised: ReadonlyMap<string, string>,
  invalid: ReadonlyMap<string, Readonly<{ ref: string; tip: string }>> = new Map(),
  complete: boolean | "live" = true,
): void {
  const expected = new Map<string, string>([[queueRef(name), queue.tip]])
  for (const [branch, change] of changes) {
    if (change.tip === undefined) throw new Error(`event change ${branch} has no selected chain tip`)
    const hot = changesRef(name, branch)
    const cold = `${archivedChangesPrefix(name)}${branch}`
    if (advertised.has(hot) && advertised.has(cold)) throw new Error(`${branch} has both hot and cold histories`)
    expected.set(advertised.has(cold) ? cold : hot, change.tip)
  }
  for (const defect of invalid.values()) expected.set(defect.ref, defect.tip)
  const changePrefix = `${queueRefPrefix(name)}/changes/`
  const coldPrefix = archivedChangesPrefix(name)
  for (const [ref, tip] of expected) {
    if (advertised.get(ref) !== tip) {
      throw new EventListingMoved(ref, tip, advertised.get(ref))
    }
  }
  for (const [ref, tip] of advertised) {
    if (
      !expected.has(ref) &&
      ((complete && ref.startsWith(changePrefix)) || (complete === true && ref.startsWith(coldPrefix)))
    ) {
      throw new EventListingMoved(ref, undefined, tip)
    }
  }
}

/** Prefilter only advertised draft heads; a submitted change remains in the listing. */
function withoutIgnoredDraftHeads(
  source: Parameters<typeof readDrafts>[1],
  patterns: readonly string[],
): Parameters<typeof readDrafts>[1] {
  if (patterns.length === 0) return source
  const globs = patterns.map((pattern) => new Bun.Glob(pattern))
  return {
    heads: new Map([...source.heads].filter(([branch]) => !globs.some((glob) => glob.match(branch)))),
    changes: source.changes,
  }
}

/** A commit's committer instant; undefined only when the name is absent, while unreadable or malformed commits throw. */
async function instantOfCommit(git: Git, text: string): Promise<Date | undefined> {
  const commit = await refAt(git, text)
  if (commit === undefined) return undefined
  const seconds = (await git(["log", "-1", "--format=%ct", commit, "--"])).trim()
  if (!/^\d+$/u.test(seconds)) {
    throw new Error(`commit ${commit}: git returned invalid committer timestamp ${JSON.stringify(seconds)}`)
  }
  const milliseconds = Number(seconds) * 1000
  const instant = new Date(milliseconds)
  if (!Number.isSafeInteger(milliseconds) || Number.isNaN(instant.getTime())) {
    throw new Error(`commit ${commit}: git returned invalid committer timestamp ${JSON.stringify(seconds)}`)
  }
  return instant
}

function emit(io: YrdCliIO, json: boolean | undefined, data: unknown, human: string): void {
  if (json === true) io.stdout(`${JSON.stringify(data)}\n`)
  else io.stdout(`${human}\n`)
}

/**
 * The components a submit's candidate left out because nobody moved them (29560): the candidate was partial. Then one
 * line per unmoved component it materialized anyway, with git-super's reason (@cto 7015ba5e).
 */
function formatDryRunExcluded(
  verifying:
    | Readonly<{ excludedSubmodules?: readonly string[]; keptUnmoved?: readonly SubmitKeptUnmoved[] }>
    | undefined,
): string {
  const excluded = verifying?.excludedSubmodules ?? []
  const kept = verifying?.keptUnmoved ?? []
  return (
    (excluded.length === 0
      ? ""
      : `\ncandidate left out ${String(excluded.length)} unmoved component(s): ${excluded.join(", ")}`) +
    kept.map((row) => `\ncandidate keeps unmoved component ${row.path}: ${row.reason}`).join("")
  )
}

type SubmitKeptUnmoved = Readonly<{ path: string; reason: string }>

function formatDryRunGitlinks(gitlinks: readonly SubmitGitlink[] | undefined): string {
  if (gitlinks === undefined || gitlinks.length === 0) return ""
  const moved = gitlinks.filter(
    (row): row is Extract<SubmitGitlink, { state: Exclude<SubmitGitlink["state"], "not-run"> }> =>
      row.state !== "not-run",
  )
  if (moved.length === 0) return ""
  return moved
    .map((row) => {
      const authorHead = row.authorHead.slice(0, 12)
      const landingPin = row.landingPin.slice(0, 12)
      let note = ""
      if (row.state === "merged") {
        note = " (component merge happens at land)"
      } else if (row.state === "kept-ahead") {
        note = " (lands directly)"
      } else if (row.state === "raised") {
        note = " (raised to target)"
      } else if (row.state === "kept-behind") {
        note = " (kept behind)"
      } else if (row.state === "as-written") {
        note = " (as written)"
      } else if (row.state === "left-off-main") {
        note = " (left off main)"
      }
      return `\ncomponent ${row.path}: author head ${authorHead}, landing pin ${landingPin}${note}`
    })
    .join("")
}

/**
 * A Markdown JSON block whose fence is one backtick longer than the longest backtick run in its content (at least
 * three), so an authored reason holding ``` cannot close the block early (hh 41078).
 */
function jsonFence(content: string): string {
  const longest = Math.max(0, ...[...content.matchAll(/`+/gu)].map((run) => run[0].length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}json\n${content}\n${fence}`
}

/**
 * hh 42589 (@cto 8f87813f): set-aside requests, stated where the queue's health is already read. A fact, never a page:
 * the line keeps landing. The submitter cannot be named from an unparseable file; mtime and size identify it.
 */
function quarantinedRequestsFact(workdir: string): Readonly<Record<string, unknown>> {
  const rows = listQuarantinedRequests(workdir)
  if (rows.length === 0) return {}
  return {
    quarantinedRequests: {
      count: rows.length,
      files: rows.map((row) => ({ file: row.file, from: row.from, kind: row.kind, mtime: row.mtime, size: row.size })),
    },
  }
}

/** #42737: a path no runtime loads: a test, a spec, a test runner config, or documentation. */
export function isInertRuntimePath(name: string): boolean {
  return (
    /(^|\/)(tests?|__tests__|docs?)\//u.test(name) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/u.test(name) ||
    /\.md$/u.test(name) ||
    /(^|\/)vitest\.config\.[cm]?[jt]s$/u.test(name)
  )
}
