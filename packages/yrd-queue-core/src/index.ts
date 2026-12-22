/**
 * The queue's core: one store, which is the git repository.
 *
 * A branch is its ref at the queue's remote. Event queues have one queue chain
 * and one change chain per branch under `refs/yrd/<queue>/`; their status is a
 * fold over those events. A legacy queue ref is refused with its name.
 *
 * This package is the replacement core of the [plan](../../../../pm/@i/10-yrd/plan.md)
 * § Milestones M4. It reuses the git wrapper, submodule materialization, the
 * check driver and the notifier unchanged, and the incumbent `queue.ts` is
 * untouched until the flag day at M5 retires it whole.
 *
 * **This file lists what is imported from outside the package, and nothing
 * else.** It carried 84 names for 41 that anybody imports — genesis constants,
 * worktree plumbing, the log writer, the shapes of arguments nobody names —
 * and every one of them read as a promise the package was not keeping. A name
 * a consumer needs is one line to add back; a name nobody needs is a surface
 * that has to keep working. `mergeBase` is deliberately NOT here: the two
 * modules that use it are inside this package and import `./git.ts`, which is
 * their path, not this one.
 */

export {
  archivedChangesPrefix,
  changeName,
  classifyQueueRef,
  changesRef,
  encodeQueueComponent,
  parseChangeName,
  parseChangeRef,
  pauseRef,
  queueRefPrefix,
  runIndexRef,
  runnerRef,
  refOfChange,
} from "./refs.ts"
export {
  formatRunnerClaim,
  judgeRunnerClaim,
  judgeRunnerDeadline,
  judgeRunnerDue,
  parseRunnerClaim,
  RUNNER_CLAIM_STATES,
  RUNNER_STATES,
} from "./runner-claim.ts"
export type {
  RunnerClaim,
  RunnerClaimJudgment,
  RunnerClaimState,
  RunnerDeadlineJudgment,
  RunnerDueJudgment,
} from "./runner-claim.ts"
export type { Change } from "./refs.ts"
export type { QueueRefKind } from "./refs.ts"
export { formatQueueKey, parseQueueKey } from "./queue-key.ts"
export {
  SCP_LIKE,
  formatQueueAddress,
  formatStoredQueueAddress,
  formatYrdCopyLink,
  formatYrdUri,
  hasHumanQueueBranch,
  legacyQueueDirectory,
  legacyQueueRoot,
  parseQueueAddress,
  parseRunAddress,
  parseYrdUri,
  queueDirectory,
  queueRoot,
} from "./address.ts"
export type {
  LocalQueueAddress,
  QueueAddress,
  RemoteQueueAddress,
  RunAddress,
  YrdChangeUri,
  YrdCopyLink,
  YrdQueueUri,
  YrdRunUri,
  YrdUri,
} from "./address.ts"
export {
  anchorPreviewCustody,
  PREVIEW_MAX_AGE_MS,
  PREVIEW_REF_ROOT,
  previewCloneKey,
  previewSubjectPrefix,
  retirePreviewSubject,
} from "./preview-custody.ts"
export { activateRunIndex, lookupRunIndex, runIndexPath, RUN_INDEX_CODES } from "./run-index.ts"
export type { RunIndexLookup, RunIndexRecord } from "./run-index.ts"
export {
  CHANGE_EVENT_TYPES,
  CHANGE_STATUSES,
  EVENT_TRAILERS,
  QueueEventShapeUnreadable,
  isQueueEventShapeUnreadable,
  adoptedChange,
  admissionWarningReason,
  appendChangeEvent,
  appendNumberedChangeEvent,
  archiveQueue,
  appendNumberedPublishedMerge,
  acceptsMergedLocalRetirement,
  keptLinkAdmits,
  changeInput,
  createEventQueue,
  createLocalEventStore,
  decide,
  expireQueueOverrides,
  drop,
  previewRetire,
  DropRetireRefused,
  evolve,
  enumerateChangeSegments,
  initial,
  isOpen,
  listChangeHistories,
  listChanges,
  readBranchHistory,
  queueFormat,
  queueRef,
  queueResumedAfter,
  readChangeEvents,
  readIssueEffect,
  issueProviderId,
  trailerEffectId,
  readEventQueue,
  readEventOps,
  readEventOpsWithRefs,
  readEventQueueWithChanges,
  readStatus,
  resetQueueFormatCache,
  setBranchIgnored,
  writeQueueEvent,
  writeQueueOverride,
} from "./events.ts"
export { Conflict } from "./git.ts"
export type { Event } from "./git.ts"
export type {
  AdvancedDrop,
  AppliedIssueEffect,
  CancellationReason,
  ChangeEventType,
  ChangeStatus,
  EventChange,
  EventQueue,
  QueueLocation,
  LocalQueueReadStore,
  QueueReadStore,
  SetBranchIgnoredRequest,
  DropRequest,
  DropPreview,
  Dropped,
} from "./events.ts"
export { eventListRows, eventRows } from "./event-table.ts"
export { transientPush5xxOf } from "./transient-push.ts"
export { assertPlainEventQueueConfig } from "./event-config.ts"
export { DIRECT_MERGE, mergedBy, mergedByRun, trailer, trailers } from "./git.ts"
export { EventRefsAcquireExhausted, EventRefsMoved } from "./event-read.ts"
export { incidentIn, incidentLine, incidentLines, incidentTrailers } from "./incident.ts"
export type { Incident } from "./incident.ts"
export {
  configValue,
  createEventStore,
  createLegacyBackend,
  openReader,
  executableFor,
  runnerFor,
  selectionFor,
  gitIn,
  listRefs,
  openEvents,
  readRemoteCommit,
  readRemoteCommits,
  isAncestor,
  gitlinkRows,
  mergeChangesNothing,
  reconstructibleFromMain,
  seamProcess,
  refAt,
  resolveGitSelection,
  type GitSelection,
  type GitRunner,
  type GitObservation,
  type Git,
  type ReconstructedCommit,
  type Reconstruction,
} from "./git.ts"
export { patchEquivalentOffTarget } from "./retirement-content-proof.ts"
export {
  checkLogPath,
  checkTrailer,
  checksOf,
  readCheckTrailer,
  runCheck,
  skippedChecks,
  DEFAULT_CHECK_BOUND_MS,
  effectiveCheckTimeoutMs,
  STEP_BOUNDS_MS,
  STEP_STATES,
  roundBoundMs,
  TRANSPORT_RETRY_LIMIT,
} from "./check.ts"
export type { CheckedNow, CheckedTree, CheckResult, CheckRun, CheckSpec, CheckView } from "./check.ts"
export {
  CHANGE_REF_DIAGNOSTICS,
  LOG_KINDS,
  journalKey,
  openLog,
  readJournalSource,
  readJournals,
  readJournalLine,
  readJournalProjection,
  readRetainedFile,
  FULL_READ_RUNS_MS,
  READ_HORIZON_MS,
  readRunLog,
  runDiedInPreamble,
  runId,
  runStartedAt,
} from "./log.ts"
export type {
  JournalCheck,
  JournalCommand,
  JournalProjectionFallback,
  JournalProjectionFallbackSummary,
  JournalRun,
  JournalSummary,
  JournalStep,
  Journals,
  LogRecord,
} from "./log.ts"
export { declaredPrivateSubmodules, refuseMovedPrivateGitlinks } from "./private-submodules.ts"
export {
  checkedTree,
  claimWorktrees,
  discardWorktree,
  freshWorktree,
  prepareWorktree,
  registeredWorktrees,
  removeWorktreeRunScaffold,
  runSetup,
  SetupFailed,
  worktreeWithoutSubmodules,
} from "./worktree.ts"
export {
  GIT_SUPER_ABSENT_STORE,
  GitlinkNotOnRemote,
  isRepositoryAt,
  populateReferenceStores,
  ReferenceUnpopulated,
  walkRecordedClosure,
} from "./reference.ts"
export type { PopulateReference, RecordedGitlink, ReferenceStore } from "./reference.ts"
export {
  housekeepingMayRun,
  queueRun,
  QueueAuthorityUnreadable,
  QueueRunAfterRunFailed,
  roundHousekeepingMayRun,
} from "./run.ts"
export { LegacyOverridePresent, QueueRunEventRetryExhausted } from "./event-run.ts"
export type {
  HousekeepingReading,
  IdleRound,
  QueueRunOptions,
  QueueRunOutcome,
  RoundLine,
  WaitingChange,
} from "./run.ts"
export {
  ENDINGS,
  normalizedRemote,
  onceEachHistoricalKey,
  parseConfig,
  queueName,
  readConfig,
  targetName,
} from "./config.ts"
export { parseDuration } from "./duration.ts"
export type { Ending, Notifier, QueueConfig, QueueHealthConfig, Target, Workflow } from "./config.ts"
export { assertWorkflowName, WORKFLOW_NAME } from "./config.ts"
export { clocks, endingInstants, subjects, watchRows, watchRowKey } from "./table.ts"
export type { Clocks, NextOwner, Row, WatchRow, WatchRowOptions } from "./table.ts"
export { resolveRemote } from "./remote.ts"
export { DRAFT_EXCLUDED_PREFIXES, DRAFT_WINDOW_MS, readDrafts } from "./drafts.ts"
export type { Draft, DraftReading } from "./drafts.ts"
export { directMergeLine, eventDirectMergeCommits } from "./direct.ts"
export {
  refuseTarget,
  collectMovedGitlinks,
  importSubmitIntent,
  inspectSubmit,
  prepareSubmit,
  inspectSubmitAtHead,
  freshnessLine,
  submit,
  // oxlint-disable-next-line typescript/no-deprecated -- #41245 keeps this alias for env-commands and branch-retirement until they move to issuesOf; the index is its one export route
  issueOf,
  issueCandidatesOf,
  issueBindingsOf,
  auditIssueReferencesOf,
  bodyLineClosingReferencesOf,
  closingReferencesOf,
  refuseUntargetableClosingValues,
  refuseUntargetableBinding,
  refuseUntargetableBodyLineClosings,
  isBodyLineIssueKey,
} from "./submit.ts"
export { PRE_SUBMIT_SKIPPED } from "./submit.ts"
export { pinCarrierName, preparePinCarrier, PinCarrierConflict } from "./pin-carrier.ts"
export type { PinCarrierPin, PreparedPinCarrier } from "./pin-carrier.ts"
export type {
  AdmissionOutcome,
  MovedGitlink,
  AdmissionVerdict,
  PreSubmitVerdict,
  IssueCandidate,
  IssueResolution,
  IssueSameness,
  SameIssue,
  Submitted,
  Prepared,
  SubmitGitlink,
  SubmitVerification,
} from "./submit.ts"
export { withdraw, NothingToWithdraw, WithdrawDeferred } from "./withdraw.ts"
export type { WithdrawRequest, Withdrawn, WithdrawnChange } from "./withdraw.ts"
export {
  listQueueIntents,
  listQueueIntentsInRequestOrder,
  listStagedQueueIntents,
  queueIntentFile,
  QueueIntentConflictError,
  readQueueIntent,
  settleQueueIntent,
  settleWaitingSubmit,
  markWithdrawn,
  withdrawnSince,
  settledQueueIntentFile,
  submitIntentById,
  stageQueueIntent,
  unstageQueueIntent,
  writeQueueIntent,
  REQUEST_INTENT_DIRNAME,
  requestIntentDirectory,
  requestIntentFile,
  listRetireIntents,
  listStagedRetireIntents,
  retireIntentFile,
  retireRequestFor,
  retireRequestLine,
  standingSubmitRequests,
  quarantineUnreadableIntents,
  listQuarantinedRequests,
  UNREADABLE_INTENT_DIRNAME,
  quarantinedRequestEffect,
  type QuarantinedRequest,
  submitIntentFile,
  submitRequestFor,
  submitRequestLine,
  type SubmitRequestReading,
  listLegacyWithdrawIntents,
  readLegacyWithdrawIntent,
  settleLegacyWithdrawIntent,
  deferLegacyWithdrawIntent,
  WITHDRAW_INTENT_MAX_ATTEMPTS,
  LegacyWithdrawShapeError,
  type LegacyWithdrawIntent,
  type WithdrawOutcome,
  type RetireIntent,
  type RetireOutcome,
  type RetireRequestReading,
  QUEUE_WAKE_FILENAME,
  queueWakeMark,
  wakeQueue,
} from "./withdraw-intents.ts"
export type { QueueIntent, StoredQueueIntent, SubmitIntent, SubmitOutcome } from "./withdraw-intents.ts"
export {
  appendFixesMainMarkJournal,
  fixesMainMarkJournal,
  decideFixesMainMark,
  FIXES_MAIN_MARK_DIRNAME,
  FIXES_MAIN_MARK_EXPIRY_MS,
  fixesMainMarkDirectory,
  fixesMainMarkFile,
  fixesMainMarkLine,
  readFixesMainMark,
  setAsideUnreadableFixesMainMark,
  settleFixesMainMark,
  writeFixesMainMark,
} from "./fixes-main-mark.ts"
export type {
  FixesMainMark,
  FixesMainMarkDecision,
  FixesMainMarkOutcome,
  FixesMainMarkSettled,
} from "./fixes-main-mark.ts"
export {
  missingVerdictReason,
  proveCommitEquivalence,
  reviewPublication,
  submittedPublicationPath,
  LANDED_WALK_CAP,
  type LandedProbe,
  verdictGatedPaths,
} from "./publication-review.ts"
export { QueuePaused, QueueNotPaused, liftLine, pauseLine, stopFact, stuckCures } from "./pause.ts"
export type { PauseCause, PauseRecord, PauseKind, StopFact } from "./pause.ts"
export {
  NO_OVERRIDES,
  OVERRIDE_MAX_HOURS,
  OverrideRefused,
  isActive as isOverrideActive,
  overrideFacts,
  overrideLine,
  parseUntil,
  stateAt as overrideStateAt,
} from "./override.ts"
export type {
  OverrideActor,
  OverrideEntry,
  OverrideFact,
  OverrideState,
  OverrideTable,
  OverrideWrite,
} from "./override.ts"
export {
  dispatchNotifications,
  hears,
  holdQueueNotifyTree,
  notifyEnvRetired,
  notifyOutbox,
  notifyOutsideRound,
  outboxesDue,
  outboxHolds,
  OUTBOX_EVERY_MS,
  notifyConflict,
  notifyPostMergeAbandoned,
  notifyWorkflowPage,
  notifyRetiredRoot,
  overrideNotice,
} from "./with-notify.ts"
export type {
  ConflictNotice,
  EnvRetiredNotice,
  OutboxNotice,
  OutboxUnreadable,
  NotifyDelivery,
  NotifyRecord,
  OutsideRound,
  OverrideNotice,
  PostMergeAbandonedNotice,
  WorkflowPageNotice,
  RetiredRootNotice,
} from "./with-notify.ts"

export { conflictingFiles, conflictPassLine, findConflicts, noticeConflicts, readTold } from "./conflict-notice.ts"
export { preflightQueueGitConfig, queueTransportUrl, remoteHead, remoteUrl, type GitAuthCure } from "./remote.ts"
export { preflightGitProcess } from "./preflight-git-process.ts"

export {
  absentHealthDocument,
  believableHealthDocument,
  HEARTBEAT_GRACE_MS,
  HEARTBEAT_INTERVAL_MS,
  parseQueueHealthDocument,
  QUEUE_HEALTH_DOCUMENT,
  QUEUE_HEALTH_SCHEMA,
  queueHealthExitCode,
  gracefulStopHealthDocument,
  exitedHealthDocument,
  unreadableQueueHealthDocument,
  relaunchStalledHealthDocument,
  ROUND_BUDGET_MS,
  ROUND_LOCK,
  DEFAULT_STALL_AFTER_MS,
  lineStall,
  roundHealthDocument,
  serviceStoppedLine,
  HELD_ISSUE_EVENTS_CODE,
  HELD_ISSUE_EVENTS_PENDING_MAX_MS,
  withHeldIssueEvents,
  OPEN_CLOSE_CODE,
  OPEN_CLOSE_PAGES_AFTER_MS,
  withOpenCloses,
  MISSING_ISSUE_VERBS_CODE,
  ISSUES_DECLARATION_GAP_VERB,
  withMissingIssueVerbs,
  STALL_AFTER_FLOOR_MS,
  STALLED_LINE_CODE,
  STUCK_RECORD_CODE,
  unreadableHealthDocument,
  withLineFlow,
  writtenHealthDocument,
} from "./service-health.ts"
export type {
  FlowReading,
  HealthHeartbeat,
  HealthWriter,
  LineFlow,
  LineStall,
  HeldIssueEvents,
  HeldIssueEventsFact,
  MissingIssueVerb,
  OpenClose,
  OpenCloses,
  MissingIssueVerbs,
  QueueHealthDocument,
  QueueHealthFailure,
  QueueHealthState,
  QueueHealthVerdict,
  ServiceIntentFact,
  ServiceExitFact,
  StallThreshold,
} from "./service-health.ts"

export { transportFaultIn } from "./setup-transport.ts"
export type { TransportFault } from "./setup-transport.ts"

export { runtimeGitlinkPath } from "./runtime-gitlink.ts"
export type { RuntimeGitlinkDecision, RuntimeGitlinkOff, RuntimeGitlinkPath } from "./runtime-gitlink.ts"

export {
  YRD_RUNTIME_COMPONENTS,
  YRD_RUNTIME_OWN_COMPONENT,
  YRD_RUNTIME_ENTRY,
  yrdEntryRevisionArgs,
} from "./runtime-components.ts"

export { programRootCheck } from "./program-root.ts"

export {
  BEYOND_REFRESH_LIMIT,
  REMOTE_CAPTURE_VARIABLE,
  readRemoteCalls,
  remoteCallsLine,
  roundRemoteCallsRow,
  traceRemoteCalls,
  withRemoteSeam,
} from "./remote-calls.ts"
export type { RemoteCalls, SshCall, SshOwnership } from "./remote-calls.ts"
export {
  MIRROR_LOCK_WAIT_MS,
  MIRROR_REFRESHED_AT,
  invalidateMirrorStamp,
  mirrorLocation,
  mirrorReadInstant,
  refreshQueueStatusStore,
  queueStatusRefspecs,
  mirrorRefreshedAt,
  MirrorUnavailable,
  refreshDeclaredMirrors,
  refreshMirror,
} from "./mirror.ts"
export { applyQueueIdentity, declaredQueueIdentity, UNDECLARED_QUEUE_IDENTITY } from "./queue-identity.ts"
export type { QueueIdentity } from "./queue-identity.ts"
export type {
  MirrorLocation,
  MirrorRefresh,
  MirrorSkip,
  RefreshDeclaredOptions,
  RefreshMirrorOptions,
} from "./mirror.ts"

export {
  CANDIDATE_REF_NAMESPACE,
  SOURCE_CANDIDATE_REF_NAMESPACE,
  candidateRefFor,
  candidateRefsFor,
  deleteCandidateRefsForShas,
  isCandidateRef,
  sourceCandidateRefFor,
  sweepCandidateRefs,
} from "./candidate-refs.ts"
export type {
  CandidateRefDiscovered,
  CandidateRefSweepResult,
  DeleteCandidateRefResult,
  SweepCandidateRefsOptions,
} from "./candidate-refs.ts"

export {
  CHECK_REF_NAMESPACE,
  BRANCH_CHECK_REF_NAMESPACE,
  isCheckRef,
  removeCheckRef,
  sweepCheckRefs,
} from "./check-refs.ts"

export { yrdQueueRunnerDeclarations } from "./runner-declarations.ts"
export type { YrdQueueRunnerDeclaration } from "./runner-declarations.ts"
export { localCustodyRef, retireLocalBranch } from "./local-branch-retirement.ts"
export { retireOriginBranch } from "./origin-branch-retirement.ts"
export type { OriginRetirementAuthority } from "./origin-branch-retirement.ts"
export type { LocalBranchRetirement, LocalBranchRetirementResult } from "./local-branch-retirement.ts"

export { isLocal, localAbsent, localCollectionAnswer, localSourceState, localValue } from "./local.ts"
export type { Local, LocalSource, LocalSourceState } from "./local.ts"
export { executionAnswer, executionOf, publishedChange, SCHEMA_VERSION } from "./read-model.ts"
export type { Execution, PublishedChange } from "./read-model.ts"

export {
  notifyDrainDue,
  notifyDrainLock,
  notifyDrainLogPath,
  notifyDrainRunning,
  drainPendingNotifies,
  drainSweptAt,
  requeueFailedNotifies,
  recordNotifyReceipt,
  sweepNotifyDrain,
} from "./notify-drain.ts"
export type { DrainLaunch, DrainLogRow, DrainSummary } from "./notify-drain.ts"
export { selfInvocation } from "./self-invocation.ts"
export {
  appendPendingNotify,
  notifiesAwaitingDrain,
  notifyPendingBytes,
  notifyPendingPath,
  pendingStates,
  readPendingNotifies,
} from "./notify-pending.ts"
export type { PendingNotifyReceipt, PendingNotifyRow, PendingNotifyState } from "./notify-pending.ts"
export {
  clearWorkflowHold,
  createWorkflows,
  queueWorkflowMerge,
  readWorkflowState,
  runWorkflowByHand,
  runWorkflowPending,
  runWorkflowsPending,
  WORKFLOW_EXIT,
  workflowLockPath,
  workflowStateNames,
  workflowsDirectory,
} from "./workflows.ts"
export type {
  EmitOutcome,
  WorkflowHold,
  WorkflowEmitRefusal,
  WorkflowJournalRow,
  WorkflowMerge,
  WorkflowOutcome,
  WorkflowPage,
  WorkflowPendingOutcome,
  WorkflowStarter,
  WorkflowState,
  WorkflowsOptions,
} from "./workflows.ts"
