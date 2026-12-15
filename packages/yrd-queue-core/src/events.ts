/** Yrd's event meaning. Gitomic owns the commits and CAS; this module owns the fold. */
import { createHash } from "node:crypto"

import { shellQuote } from "git-super/shell-command"
import { Conflict, RetriesExhausted } from "./git.ts"
import { dropTrackingRefs, retireOriginBranch } from "./origin-branch-retirement.ts"
import { readCommitSubmodules, type CommitGitlink } from "git-super/commit-graph"
import { listRefs, openEvents, trailers } from "./git.ts"
import { publishWithTransientRetry } from "./transient-push.ts"
import {
  readEventChain,
  readEventChains,
  readRetainedEvent,
  readRetainedEvents,
  selectCurrentChangeRefs,
  type AlsoRead,
  type RecentEventReadOptions,
} from "./event-read.ts"
import type { AlsoRef, Appended, Decide, Event, EventInput, GitomicBackend, Oid, RefUpdate } from "./git.ts"

import {
  assertBranch,
  archivedChangesPrefix,
  changesRef,
  classifyQueueRef,
  pauseRef,
  queueRef,
  queueRefPrefix,
  runIndexRef,
  type Change,
} from "./refs.ts"
export { queueRef } from "./refs.ts"
export { changesRef } from "./refs.ts"
import type { PauseRecord } from "./pause.ts"
import { assertPlainEventQueueConfig } from "./event-config.ts"
import { createLegacyBackend, gitIn, seamProcess, isAncestor, mergeChangesNothing } from "./git.ts"
import { patchEquivalentOffTarget } from "./retirement-content-proof.ts"
import type { Git, GitSelection } from "./git.ts"
import type { QueueConfig } from "./config.ts"
import { checkTrailer, readCheckTrailer } from "./check.ts"
import type { CheckResult } from "./check.ts"
import { decodeOps, encodeOps, OPS_SELF, type OpsState } from "./ops-state.ts"
import {
  decideOverride,
  decideOverrideClock,
  type OverrideDecision,
  type OverrideEntry,
  type OverrideTable,
  type OverrideWrite,
} from "./override.ts"
import { deleteCandidateRefsForShas } from "./candidate-refs.ts"
import { queueReadWithRunIndex, stageRunIndexEntry, writeRunIndexGenesis, type RunIndexIdentity } from "./run-index.ts"

export const CHANGE_STATUSES = [
  "draft",
  "queued",
  "verifying",
  "checking",
  "merging",
  "merged",
  "failed",
  "stuck",
  "cancelled",
] as const
export type ChangeStatus = (typeof CHANGE_STATUSES)[number]
const CHANGE_ENDINGS = ["merged", "failed", "cancelled"] as const satisfies readonly ChangeStatus[]
export type ChangeEnding = (typeof CHANGE_ENDINGS)[number]
export type CancellationReason = "resubmitted" | "dropped" | "deleted" | "unrecorded" | "withdrawn"
const LANDING_IN_PROGRESS = "landing in progress; resubmit after merged/failed/stuck, resume if runner gone"

/**
 * #38594: a Reason trailer that keeps every diagnostic character while meeting Gitomic's single-line contract.
 * Gitomic refuses C0 controls, DEL, U+2028 and U+2029 in a trailer value; a failure text such as git's
 * "send-pack: unexpected disconnect…\nfatal: the remote end hung up" carried a newline into the Reason, the write
 * threw, and the whole queue stopped instead of the one change failing. Each refused character is written as its
 * JSON escape, so the text survives whole and an already-escaped value is unchanged.
 */
export function singleLineTrailer(value: string): string {
  return value.replace(/[\x00-\x1f\x7f\u2028\u2029]/gu, (char) => {
    // JSON escapes C0 controls but leaves DEL, U+2028 and U+2029 raw; those take the \uXXXX form.
    const escaped = JSON.stringify(char).slice(1, -1)
    return escaped === char ? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}` : escaped
  })
}

export const EVENT_TRAILERS = {
  by: "By",
  recipient: "Recipient",
  commit: "Commit",
  issue: "Issue",
  issues: "Issues",
  queue: "Queue",
  reason: "Reason",
  admissionOutput: "Admission-Output",
  warningKind: "Warning-Kind",
  time: "Time",
  check: "Check",
  base: "Base",
  config: "Config",
  retried: "Retried",
  retryReason: "Retry-Reason",
  stopTime: "Stop-Time",
  checkName: "Check-Name",
  phase: "Phase",
  projectedMs: "ProjectedMs",
  boundMs: "BoundMs",
  for: "For",
  branch: "Branch",
  to: "To",
  result: "Result",
  key: "Key",
  run: "Run",
  floors: "Floors",
  gitlinks: "Gitlinks",
  componentAuthors: "Component-Authors",
  submitterProvenance: "Submitter-Provenance",
  ctoVerdict: "Cto-Verdict",
  issueEffect: "Issue-Effect",
  tip: "Tip",
  uniqueCommits: "Unique-Commits",
  target: "Target",
  replaces: "Replaces",
} as const
const COMMIT_OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u
/** Only the run path that atomically publishes the target may write merged with this producer. */
export const QUEUE_RUN_WRITER = "yrd-run"
/** Producer named by every state-neutral adoption of an old-format ending. */
export const YRD_ADOPTER_WRITER = "yrd-adopter"

/**
 * Raised when an event on a queue chain cannot be decoded or validated because
 * the reading CLI does not recognize the event type, snapshot format, or writer
 * validation rule written by a newer queue runner.
 */
export class QueueEventShapeUnreadable extends Error {
  readonly ref: string
  readonly eventId?: string
  readonly eventType?: string

  constructor(message: string, options?: { ref?: string; eventId?: string; eventType?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "QueueEventShapeUnreadable"
    this.ref = options?.ref ?? ""
    this.eventId = options?.eventId
    this.eventType = options?.eventType
  }
}

export function isQueueEventShapeUnreadable(error: unknown): error is QueueEventShapeUnreadable {
  if (
    error instanceof QueueEventShapeUnreadable ||
    (error instanceof Error && error.name === "QueueEventShapeUnreadable")
  ) {
    return true
  }
  if (error instanceof Error) {
    return (
      error.message.includes("unknown queue event") ||
      /merge-fenced event [0-9a-f]+ needs writer/u.test(error.message) ||
      /merge-fenced event [0-9a-f]+ needs ops-cutover/u.test(error.message) ||
      /merge-fenced event [0-9a-f]+ changed effective ops state/u.test(error.message) ||
      /unknown Ops: version/u.test(error.message) ||
      error.message.includes("unknown Yrd change event")
    )
  }
  return false
}

export const CHANGE_EVENT_TYPES = [
  "opened",
  "admission-warning",
  "verifying",
  "checking",
  "merging",
  "merged",
  "failed",
  "stuck",
  "deferred",
  "cancelled",
  "ignored",
  "unignored",
  "notified",
  "adopted",
  "archived",
  "retained",
] as const
export const ARCHIVE_MIN_AGE_DAYS = 7
export type ChangeEventType = (typeof CHANGE_EVENT_TYPES)[number]

function assertChangeEventType(type: string): asserts type is ChangeEventType {
  if (!CHANGE_EVENT_TYPES.some((known) => known === type)) {
    throw new TypeError(`cannot write unknown Yrd change event ${type}`)
  }
}

/** Submit-time authorship, independent of the component pin eventually composed at land. */
export type ComponentAuthor = Readonly<{ path: string; branch: string; tip: string }>

export type EventChange = Readonly<{
  status: ChangeStatus
  /** The submitted commit, or the last head when a branch was dropped before any submit. */
  commit?: string
  /** The landing commit on target when merged. */
  merge?: string
  /** Exact component pins from this ending's published root; absent on old merged events. */
  landedGitlinks?: readonly CommitGitlink[]
  /** Exact attached child branches observed at submit; absent on old or unattributed submissions. */
  componentAuthors?: readonly ComponentAuthor[]
  /** The last verified composition, kept by its verifying event. */
  candidate?: string
  issue?: string
  /** Every issue the opening row binds, in history order (#41245); rows written before it read as `[issue]`. */
  issues?: readonly string[]
  submitter?: string
  /** Exact Tribe message ID offered by the author when opening this head. */
  ctoVerdict?: string
  since?: Date
  at?: Date
  endedAt?: Date
  tip?: string
  /** This chain's latest ending, including the event that recorded it. */
  ending?: { kind: ChangeEnding; id: string }
  /** The latest verdict a notification may name; a stuck verdict leaves the change open. */
  lastNotifiable?: Readonly<{ id: string; kind: ChangeEnding | "deferred" | "stuck" }>
  reason?: string
  /** A readable historical chain with no opened event; the fold remains authoritative. */
  diagnostic?: string
  /**
   * The latest admitted `reverted-paths` warning (#28195): the event that carries it, and the
   * raw `Reason:` that event stores. A `reverted-paths` reason is kept HERE, out of {@link
   * EventChange.diagnostic}, because it is the one diagnostic a listing summarises from the
   * reason’s own payload instead of folding ~100 KB of gap prose per row; the stored `Reason:` on
   * the event is unchanged, and `show` renders it in full.
   */
  admissionWarning?: Readonly<{
    kind: "reverted-paths"
    event: string
    reason: string
  }>
  ignored?: Readonly<{ reason: string; by: string }>
  /** The owner's drop of a head past its recorded commit, as the ending that dropped it records it (30683). */
  advancedDrop?: AdvancedDrop
  deferred?: Readonly<{
    id: string
    check: string
    phase: "submit" | "merge"
    reason: string
    projectedMs: number
    boundMs: number
    /**
     * The round reached its stop time before the check started, so nothing ran
     * and there is no projection (#43659). Kept on the record because the next
     * normal round must pick it up again: only a deferral that a check itself
     * projected waits for the long tier.
     */
    stopTime?: true
    at: Date
  }>
  /** Historical phase instants exist only on an adopted old ending. */
  adoptedPhases?: Readonly<{ verifying?: Date; checking?: Date; merging?: Date }>
  /** The target merge retained by an adopted old ending, not the branch's current merge. */
  adoptedMerge?: string
  /** Genuine old-format decision evidence carried by the adopted event. */
  adoptedBase?: string
  adoptedConfig?: string
  adoptedChecks?: readonly string[]
  notices?: Readonly<
    Record<string, Readonly<{ for: string; to: string; result: "delivered" | "refused" | "failed"; reason?: string }>>
  >
  run?: string
}>

export const initial: EventChange = Object.freeze({ status: "draft" })

export type EventCheck = Readonly<{ run: CheckResult; attempt: number; phase: "submit" | "merge"; tier?: "long" }>
export type DeferredWrite = Readonly<{
  check: string
  phase: "submit" | "merge"
  reason: string
  projectedMs: number
  boundMs: number
  /** The check never started: the round ran out of time before it (#43659). */
  stopTime?: true
}>
export type NoticeWrite = Readonly<{
  for: string
  to: string
  result: "delivered" | "refused" | "failed"
  key: string
  reason?: string
}>

/**
 * A completed provider write, retained as neutral history on an existing event chain.
 * Queue facts share completion across branches; branch facts remain readable history.
 * mergeCommitterTime is syntax-checked here; the writer must bind it to the named merge commit.
 */
export type AppliedIssueEffect = Readonly<{
  kind: "issue-effect-v1"
  mergedEvent: Oid
  mergeSha: Oid
  mergeCommitterTime: string
  verb: "close" | "comment"
  semanticEnding?: "completed" | "not_planned"
  /** The key, or space-separated keys, the provider resolved; history only, never an identity when `trailer` is set. */
  issueKey: string
  /**
   * The closing trailer value this effect answers, as the parser read it (29630, @cto baa5a4f1). When set, the
   * providerId is {@link trailerEffectId}, so a resend is refused by what the merge says, not by another store's ids.
   */
  trailer?: string
  providerId: string
  declaration: Readonly<{ path: "issues.yml"; blob: Oid }>
}>

/** A merge's effect identity for one closing trailer value: the merge and what it says, never a provider key (29630). */
export function trailerEffectId(
  mergeSha: string,
  verb: AppliedIssueEffect["verb"],
  semanticEnding: AppliedIssueEffect["semanticEnding"],
  trailer: string,
): string {
  return `yrd1-${createHash("sha256")
    .update(JSON.stringify([mergeSha, verb, semanticEnding ?? null, { trailer }]))
    .digest("hex")}`
}

/** Stable provider replay identity, shared by the effect writer and stored-effect reader. */
export function issueProviderId(
  mergeSha: string,
  verb: AppliedIssueEffect["verb"] | "resolve",
  semanticEnding: AppliedIssueEffect["semanticEnding"],
  issueKey: string,
): string {
  return `yrd1-${createHash("sha256")
    .update(JSON.stringify([mergeSha, verb, semanticEnding ?? null, issueKey]))
    .digest("hex")}`
}

export type SubmitterProvenance = Readonly<{ name: string; source: "explicit" | "default"; launchIdentity?: string }>

type ChangeInputDetails = Readonly<{
  queueTip: string
  at: Date
  commit?: string
  issue?: string
  /** Every issue a row binds, in history order; `issue` stays the first so single-key readers keep working (#41245). */
  issues?: readonly string[]
  by?: string
  recipient?: string
  reason?: string
  warningKind?: "policy-warning" | "reverted-paths"
  title?: string
  content?: string
  checks?: readonly EventCheck[]
  base?: string
  config?: string
  retry?: Readonly<{ retried: 1; reason?: string }>
  deferred?: DeferredWrite
  notice?: NoticeWrite
  issueEffect?: AppliedIssueEffect
  run?: string
  landedGitlinks?: readonly CommitGitlink[]
  componentAuthors?: readonly ComponentAuthor[]
  submitterProvenance?: SubmitterProvenance
  ctoVerdict?: string
  /** On opened only: the full sha of the queued head it replaces, written once the submit checked with Git that the
   * new head merges main onto it (41358). */
  replaces?: string
  advanced?: AdvancedDrop
}>

/**
 * The owner's drop of a head that advanced past its recorded commit (30683): that head, how many of its commits
 * the target lacked, and the target ref at the commit that was read. The owner's reason is the event's content.
 */
export type AdvancedDrop = Readonly<{
  tip: string
  uniqueCommits: number
  target: Readonly<{ ref: string; tip: string }>
}>

/** An advanced drop's three trailers go together, on a dropped event that keeps both its commits (30683). */
function readAdvancedDrop(event: EventShape): AdvancedDrop | undefined {
  const tip = prop(event, EVENT_TRAILERS.tip)
  const count = prop(event, EVENT_TRAILERS.uniqueCommits)
  const target = prop(event, EVENT_TRAILERS.target)
  if (tip === undefined && count === undefined && target === undefined) return undefined
  const at = target?.lastIndexOf("@") ?? -1
  const ref = target?.slice(0, Math.max(at, 0))
  const targetTip = target?.slice(at + 1)
  if (
    event.type !== "cancelled" ||
    prop(event, EVENT_TRAILERS.reason) !== "dropped" ||
    tip === undefined ||
    !COMMIT_OID.test(tip) ||
    !event.links.includes(tip) ||
    tip === keptCommit(event) ||
    count === undefined ||
    !/^[1-9][0-9]{0,15}$/u.test(count) ||
    ref === undefined ||
    !ref.startsWith("refs/") ||
    targetTip === undefined ||
    !COMMIT_OID.test(targetTip)
  ) {
    throw new Error(
      `event ${event.id} has an invalid advanced drop: Tip:, Unique-Commits: and Target: <ref>@<sha> go together ` +
        `on a dropped cancelled event that keeps both Commit: and Tip:`,
    )
  }
  return { tip, uniqueCommits: Number(count), target: { ref, tip: targetTip } }
}

/** Landing proof is deletion authority, so malformed persisted pins must never become an empty list. */
function checkedLandedGitlinks(value: unknown): readonly CommitGitlink[] {
  if (!Array.isArray(value)) throw new TypeError("Gitlinks: must be a JSON array")
  const seen = new Set<string>()
  return value.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || !("path" in entry) || !("target" in entry)) {
      throw new TypeError("Gitlinks: needs path and target on every pin")
    }
    const { path, target } = entry
    if (
      typeof path !== "string" ||
      path.includes("\\") ||
      path.includes("\0") ||
      path.split("/").some((part) => part === "" || part === "." || part === "..") ||
      seen.has(path)
    ) {
      throw new TypeError("Gitlinks: needs unique root-relative component paths")
    }
    if (typeof target !== "string" || !COMMIT_OID.test(target)) {
      throw new TypeError(`Gitlinks: ${path} needs a full commit oid`)
    }
    seen.add(path)
    return { path, target }
  })
}

function readLandedGitlinks(event: EventShape): readonly CommitGitlink[] | undefined {
  const value = prop(event, EVENT_TRAILERS.gitlinks)
  if (value === undefined) return undefined
  if (event.type !== "merged") throw new Error(`event ${event.id}: Gitlinks: belongs on merged`)
  try {
    return checkedLandedGitlinks(JSON.parse(value))
  } catch (cause) {
    throw new Error(
      `event ${event.id}: malformed Gitlinks: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }
}

function checkedComponentAuthors(value: unknown): readonly ComponentAuthor[] {
  try {
    if (!Array.isArray(value)) throw new TypeError("must be a JSON array")
    const authors = value.map((entry: unknown) => {
      if (
        typeof entry !== "object" ||
        entry === null ||
        !("path" in entry) ||
        !("branch" in entry) ||
        !("tip" in entry)
      ) {
        throw new TypeError("needs path, branch and tip on every author")
      }
      if (typeof entry.branch !== "string") throw new TypeError("needs a branch name")
      assertBranch(entry.branch)
      return { path: entry.path, branch: entry.branch, target: entry.tip }
    })
    // Authorship uses the same strict root-relative paths and full object ids as landing proof.
    return checkedLandedGitlinks(authors).map(({ path, target }, index) => {
      const author = authors[index]
      if (author === undefined) throw new TypeError(`missing author at ${path}`)
      return { path, branch: author.branch, tip: target }
    })
  } catch (cause) {
    throw new TypeError(`Component-Authors: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
}

function readComponentAuthors(event: EventShape): readonly ComponentAuthor[] | undefined {
  const value = prop(event, EVENT_TRAILERS.componentAuthors)
  if (value === undefined) return undefined
  if (event.type !== "opened") throw new Error(`event ${event.id}: Component-Authors: belongs on opened`)
  try {
    return checkedComponentAuthors(JSON.parse(value))
  } catch (cause) {
    throw new Error(
      `event ${event.id}: malformed Component-Authors: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }
}

/** The bounded decision evidence; legacy causal trailers stay in changeInput. */
function evidenceProps(type: ChangeEventType, details: ChangeInputDetails): [string, string][] {
  if (details.checks !== undefined && !["merging", "failed", "stuck", "deferred"].includes(type)) {
    throw new TypeError(`${type} cannot carry Check: rows`)
  }
  if (type === "merging" && details.checks?.some(({ run }) => run.result !== "pass")) {
    throw new TypeError("merging Check: rows must all pass")
  }
  if (
    details.checks?.length &&
    (details.base === undefined || details.config === undefined || details.commit === undefined)
  ) {
    throw new TypeError(`${type} Check: rows need Base:, Config: and kept Commit:`)
  }
  if (type === "deferred" && details.deferred === undefined) {
    throw new TypeError("deferred needs check and window detail")
  }
  if (type === "notified" && details.notice === undefined && details.issueEffect === undefined) {
    throw new TypeError("notified needs notice or issue-effect detail")
  }
  if (details.deferred !== undefined) {
    if (type !== "deferred" || details.commit === undefined) throw new TypeError("deferred needs kept Commit:")
    if (details.reason !== details.deferred.reason) throw new TypeError("deferred Reason: must match its detail")
    if (details.deferred.check.trim() === "" || !["submit", "merge"].includes(details.deferred.phase)) {
      throw new TypeError("deferred needs a check name and phase")
    }
    if (![details.deferred.projectedMs, details.deferred.boundMs].every((ms) => Number.isSafeInteger(ms) && ms >= 0)) {
      throw new TypeError("deferred needs nonnegative window milliseconds")
    }
    if (details.deferred.stopTime !== undefined && details.deferred.stopTime !== true) {
      throw new TypeError("deferred Stop-Time: is written as 1 or not at all")
    }
  }
  if (details.notice !== undefined) {
    if (type !== "notified" || details.issueEffect !== undefined) {
      throw new TypeError("notice detail belongs on notified and cannot share an issue effect")
    }
    if (details.notice.key !== `${details.notice.for}:${details.notice.to}`) {
      throw new TypeError("notified has invalid Key:")
    }
    if (details.notice.result !== "delivered" && details.reason !== details.notice.reason) {
      throw new TypeError("refused or failed notice needs matching Reason:")
    }
  }
  if (details.issueEffect !== undefined) {
    if (type !== "notified" || details.notice !== undefined) {
      throw new TypeError("issue effect belongs on notified and cannot share a notice")
    }
    if (details.reason !== undefined) throw new TypeError("issue effect cannot carry Reason:")
    checkedIssueEffect(details.issueEffect, "changeInput")
  }
  if (details.retry !== undefined && type !== "stuck") throw new TypeError("Retried: belongs on stuck")
  if (
    details.retry !== undefined &&
    !details.checks?.some(({ attempt }) => attempt === 2) &&
    details.retry.reason === undefined
  ) {
    throw new TypeError("Retried: 1 needs a second Check: attempt or Retry-Reason:")
  }
  if (
    details.retry !== undefined &&
    details.retry.reason === undefined &&
    !details.checks?.some(({ attempt }) => attempt === 1)
  ) {
    throw new TypeError("Retried: 1 needs the first Check: attempt or Retry-Reason:")
  }
  const props: [string, string][] = []
  if (details.base !== undefined) props.push([EVENT_TRAILERS.base, details.base])
  if (details.config !== undefined) props.push([EVENT_TRAILERS.config, details.config])
  for (const check of details.checks ?? []) props.push([EVENT_TRAILERS.check, checkTrailer(check.run, check)])
  if (details.retry !== undefined) {
    props.push([EVENT_TRAILERS.retried, "1"])
    if (details.retry.reason !== undefined) props.push([EVENT_TRAILERS.retryReason, details.retry.reason])
  }
  if (details.deferred !== undefined) {
    const detail = details.deferred
    props.push([EVENT_TRAILERS.checkName, detail.check], [EVENT_TRAILERS.phase, detail.phase])
    props.push(
      [EVENT_TRAILERS.projectedMs, String(detail.projectedMs)],
      [EVENT_TRAILERS.boundMs, String(detail.boundMs)],
    )
    if (detail.stopTime === true) props.push([EVENT_TRAILERS.stopTime, "1"])
  }
  if (details.notice !== undefined) {
    const notice = details.notice
    props.push([EVENT_TRAILERS.for, notice.for], [EVENT_TRAILERS.to, notice.to])
    props.push([EVENT_TRAILERS.result, notice.result], [EVENT_TRAILERS.key, notice.key])
  }
  if (details.issueEffect !== undefined) {
    props.push([EVENT_TRAILERS.issueEffect, JSON.stringify(checkedIssueEffect(details.issueEffect, "changeInput"))])
  }
  return props
}

/** Construct Yrd's required causal trailers; a recorded commit is always kept. */
export function changeInput(type: ChangeEventType, details: ChangeInputDetails): EventInput {
  assertChangeEventType(type)
  if (type === "adopted") throw new TypeError("adopted is historical; the migration writer is retired")
  if (type === "archived") throw new TypeError("archived needs the exact custody audit; use archiveQueue")
  if (!COMMIT_OID.test(details.queueTip)) throw new TypeError(`Queue: must name a commit oid, got ${details.queueTip}`)
  if (Number.isNaN(details.at.getTime())) throw new TypeError("Time: needs a valid instant")
  if (
    (type === "opened" || type === "verifying" || type === "merging" || type === "retained") &&
    details.commit === undefined
  ) {
    throw new TypeError(`${type} needs Commit:`)
  }
  if ((type === "opened" || type === "retained") && (details.by === undefined || details.by.trim() === "")) {
    throw new TypeError(`${type} needs By:`)
  }
  if (type === "retained" && (details.reason === undefined || details.reason.trim() === "")) {
    throw new TypeError("retained needs Reason:")
  }
  if (details.recipient !== undefined) {
    if (type !== "cancelled") throw new TypeError("Recipient: belongs on cancelled")
    if (details.recipient.trim() === "") throw new TypeError("Recipient: cannot be empty")
  }
  if ((type === "ignored" || type === "unignored") && (details.by === undefined || details.by.trim() === "")) {
    throw new TypeError(`yrd-ignore-event-malformed: ${type} needs By:`)
  }
  if (type === "ignored" && (details.reason === undefined || details.reason.trim() === "")) {
    throw new TypeError("yrd-ignore-reason-required: ignored needs Reason:")
  }
  if (type === "unignored" && details.reason !== undefined) {
    throw new TypeError("yrd-ignore-reason-conflict: unignored cannot carry Reason:")
  }
  if (details.commit !== undefined && !COMMIT_OID.test(details.commit)) {
    throw new TypeError(`Commit: must name a commit oid, got ${details.commit}`)
  }
  if (details.issue !== undefined && details.issue.trim() === "") throw new TypeError("Issue: cannot be empty")
  if (details.issues !== undefined) {
    if (details.issues.length === 0) throw new TypeError("Issues: must name at least one issue")
    if (details.issue !== details.issues[0]) {
      throw new TypeError(`Issues: must start with the row's Issue: ${String(details.issue)}`)
    }
    const seen = new Set<string>()
    for (const issue of details.issues) {
      if (issue.trim() === "" || issue !== issue.trim() || /[\u0000-\u001f\u007f]/u.test(issue)) {
        throw new TypeError("Issues: needs nonempty single-line values without surrounding whitespace")
      }
      if (seen.has(issue)) throw new TypeError(`Issues: repeats ${issue}`)
      seen.add(issue)
    }
  }
  const policyOutput = type === "admission-warning" && details.warningKind !== "reverted-paths"
  if (details.reason !== undefined && (policyOutput ? details.reason.length === 0 : details.reason.trim() === "")) {
    throw new TypeError("Reason: cannot be empty")
  }
  if (type === "admission-warning" && (details.commit === undefined || details.reason === undefined)) {
    throw new TypeError("admission-warning needs Commit: and Reason:")
  }
  if (details.warningKind !== undefined && type !== "admission-warning") {
    throw new TypeError("Warning-Kind: belongs on admission-warning")
  }
  if (details.advanced !== undefined) {
    const { tip, uniqueCommits, target } = details.advanced
    if (type !== "cancelled" || details.reason !== "dropped") {
      throw new TypeError("Tip: belongs on a dropped cancelled event")
    }
    if (details.commit === undefined || !COMMIT_OID.test(tip) || tip === details.commit) {
      throw new TypeError("Tip: must name the advanced head beside a different Commit:")
    }
    if (!Number.isSafeInteger(uniqueCommits) || uniqueCommits < 1) {
      throw new TypeError("Unique-Commits: must count at least one commit the target lacks")
    }
    if (!target.ref.startsWith("refs/") || !COMMIT_OID.test(target.tip)) {
      throw new TypeError("Target: must name <ref>@<commit oid>")
    }
    if (details.content === undefined || details.content.trim() === "") {
      throw new TypeError("an advanced drop needs the owner's reason as its content")
    }
  }
  const props: [string, string][] = [
    [EVENT_TRAILERS.queue, details.queueTip],
    [EVENT_TRAILERS.time, details.at.toISOString()],
  ]
  if (details.commit !== undefined) props.push([EVENT_TRAILERS.commit, details.commit])
  if (details.issue !== undefined) props.push([EVENT_TRAILERS.issue, details.issue])
  for (const issue of details.issues ?? []) props.push([EVENT_TRAILERS.issues, issue])
  if (details.by !== undefined) props.push([EVENT_TRAILERS.by, details.by])
  if (details.recipient !== undefined) props.push([EVENT_TRAILERS.recipient, details.recipient])
  if (details.reason !== undefined) {
    if (policyOutput) {
      props.push([
        EVENT_TRAILERS.reason,
        details.warningKind === "policy-warning"
          ? "target admission policy output recorded in Admission-Output"
          : "target admission could not judge; full reason recorded in Admission-Output",
      ])
      props.push([
        EVENT_TRAILERS.admissionOutput,
        JSON.stringify(details.reason).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029"),
      ])
    } else props.push([EVENT_TRAILERS.reason, singleLineTrailer(details.reason)])
  }
  if (details.warningKind !== undefined) props.push([EVENT_TRAILERS.warningKind, details.warningKind])
  if (details.run !== undefined) props.push([EVENT_TRAILERS.run, details.run])
  if (details.advanced !== undefined) {
    const { tip, uniqueCommits, target } = details.advanced
    props.push(
      [EVENT_TRAILERS.tip, tip],
      [EVENT_TRAILERS.uniqueCommits, String(uniqueCommits)],
      [EVENT_TRAILERS.target, `${target.ref}@${target.tip}`],
    )
  }
  if (details.landedGitlinks !== undefined) {
    if (type !== "merged") throw new TypeError("Gitlinks: belongs on merged")
    props.push([EVENT_TRAILERS.gitlinks, JSON.stringify(checkedLandedGitlinks(details.landedGitlinks))])
  }
  if (details.componentAuthors !== undefined) {
    if (type !== "opened") throw new TypeError("Component-Authors: belongs on opened")
    props.push([EVENT_TRAILERS.componentAuthors, JSON.stringify(checkedComponentAuthors(details.componentAuthors))])
  }
  if (details.submitterProvenance !== undefined) {
    if (type !== "opened" || details.submitterProvenance.name !== details.by) {
      throw new TypeError("Submitter-Provenance belongs on opened and must name its By value")
    }
    props.push([EVENT_TRAILERS.submitterProvenance, JSON.stringify(details.submitterProvenance)])
  }
  if (details.replaces !== undefined) {
    if (type !== "opened") throw new TypeError("Replaces: belongs on opened")
    if (!COMMIT_OID.test(details.replaces)) {
      throw new TypeError(`Replaces: must name the replaced head's full commit oid, got ${details.replaces}`)
    }
    props.push([EVENT_TRAILERS.replaces, details.replaces])
  }
  if (details.ctoVerdict !== undefined) {
    if (type !== "opened") throw new TypeError("Cto-Verdict: belongs on opened")
    props.push([EVENT_TRAILERS.ctoVerdict, details.ctoVerdict])
  }
  props.push(...evidenceProps(type, details))
  return {
    type,
    props,
    // An advanced drop keeps the recorded commit and the advanced head (30683).
    ...(details.commit === undefined
      ? {}
      : { keeps: details.advanced === undefined ? [details.commit] : [details.commit, details.advanced.tip] }),
    ...(details.title === undefined ? {} : { title: details.title }),
    ...(details.content === undefined ? {} : { content: details.content }),
  }
}

type EventShape = Pick<Event, "id" | "type" | "props" | "links"> & Partial<Pick<Event, "writer">>

/** The opening links its verdict receipt and its immutable submitted commit in one event. */
export function readCtoVerdict(event: EventShape): string | undefined {
  const values = event.props.filter(([key]) => key === EVENT_TRAILERS.ctoVerdict)
  if (values.length > 1 || (values.length === 1 && event.type !== "opened")) {
    throw new Error(`event ${event.id}: Cto-Verdict must occur at most once, on opened`)
  }
  return values[0]?.[1]
}

export function readSubmitterProvenance(event: EventShape): SubmitterProvenance | undefined {
  const value = prop(event, EVENT_TRAILERS.submitterProvenance)
  if (value === undefined) return undefined
  try {
    const { name, source, launchIdentity } = JSON.parse(value) as Record<string, unknown>
    if (
      event.type !== "opened" ||
      typeof name !== "string" ||
      !name.trim() ||
      name !== prop(event, EVENT_TRAILERS.by) ||
      (source !== "explicit" && source !== "default") ||
      (launchIdentity !== undefined &&
        (source !== "explicit" || typeof launchIdentity !== "string" || !launchIdentity.trim()))
    ) {
      throw new Error("expected the opened submitter with its identity source")
    }
    return { name, source, ...(launchIdentity === undefined ? {} : { launchIdentity }) }
  } catch (cause) {
    throw new Error(`event ${event.id}: malformed Submitter-Provenance`, { cause })
  }
}

/** What the queue projection reads; a not-yet-written event is validated in this shape, never as a full Event. */
type QueueEventShape = EventShape & Pick<Event, "parent" | "writer">

function prop(event: EventShape, key: string): string | undefined {
  let found: EventShape["props"][number] | undefined
  for (const trailer of event.props) {
    if (trailer[0] !== key) continue
    if (found !== undefined) throw new Error(`event ${event.id} repeats ${key}:`)
    found = trailer
  }
  return found?.[1]
}

function requiredProp(event: EventShape, key: string): string {
  const value = prop(event, key)
  if (value === undefined || value.trim() === "") throw new Error(`event ${event.id} (${event.type}) needs ${key}:`)
  return value
}

/** The flattened ordered issue stack a row records; rows written before #41245 carry only `Issue:`. */
function stackedIssuesOf(event: EventShape): readonly string[] | undefined {
  const stacked = trailers(event, EVENT_TRAILERS.issues)
  const single = prop(event, EVENT_TRAILERS.issue)
  if (stacked.length === 0) return single === undefined ? undefined : [single]
  if (single === undefined || stacked[0] !== single) {
    throw new Error(`event ${event.id} ${EVENT_TRAILERS.issues}: must start with its ${EVENT_TRAILERS.issue}:`)
  }
  return stacked
}

/** The supplied policy text; old records retain their original Reason semantics. */
export function admissionWarningReason(event: EventShape): string {
  const reason = requiredProp(event, EVENT_TRAILERS.reason)
  const encoded = prop(event, EVENT_TRAILERS.admissionOutput)
  if (encoded === undefined) return reason
  if (event.type !== "admission-warning" || prop(event, EVENT_TRAILERS.warningKind) === "reverted-paths") {
    throw new Error(`event ${event.id} has Admission-Output outside a policy admission warning`)
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(encoded)
  } catch (cause) {
    throw new Error(`event ${event.id} has invalid Admission-Output: expected a JSON string`, { cause })
  }
  if (typeof decoded !== "string" || decoded.length === 0) {
    throw new Error(`event ${event.id} has invalid Admission-Output: expected a nonempty string`)
  }
  return decoded
}

function checkedIssueEffect(value: unknown, where: string): AppliedIssueEffect {
  const refuse = (detail: string): never => {
    throw new Error(`${where} has invalid ${EVENT_TRAILERS.issueEffect}: ${detail}`)
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) refuse("expected an object")
  const raw = value as Record<string, unknown>
  if (raw.kind !== "issue-effect-v1") refuse("unknown kind")
  if (
    typeof raw.mergedEvent !== "string" ||
    !COMMIT_OID.test(raw.mergedEvent) ||
    typeof raw.mergeSha !== "string" ||
    !COMMIT_OID.test(raw.mergeSha)
  ) {
    refuse("mergedEvent and mergeSha must be commit ids")
  }
  if (
    typeof raw.mergeCommitterTime !== "string" ||
    Number.isNaN(Date.parse(raw.mergeCommitterTime)) ||
    new Date(raw.mergeCommitterTime).toISOString() !== raw.mergeCommitterTime
  ) {
    refuse("mergeCommitterTime must be an ISO instant")
  }
  if (raw.verb !== "close" && raw.verb !== "comment") refuse("verb must be close or comment")
  if (raw.verb === "close") {
    if (raw.semanticEnding !== "completed" && raw.semanticEnding !== "not_planned") {
      refuse("close needs semanticEnding completed or not_planned")
    }
  } else if (raw.semanticEnding !== undefined) {
    refuse("comment cannot carry semanticEnding")
  }
  if (typeof raw.issueKey !== "string" || raw.issueKey.trim() === "") refuse("issueKey must be nonempty")
  if (raw.trailer !== undefined && (typeof raw.trailer !== "string" || raw.trailer.trim() === "")) {
    refuse("trailer must be nonempty when present")
  }
  if (typeof raw.providerId !== "string") refuse("providerId must be a string")
  if (typeof raw.declaration !== "object" || raw.declaration === null || Array.isArray(raw.declaration)) {
    refuse("declaration must name its committed source")
  }
  const declaration = raw.declaration as Record<string, unknown>
  if (declaration.path !== "issues.yml" || typeof declaration.blob !== "string" || !COMMIT_OID.test(declaration.blob)) {
    refuse("declaration needs issues.yml and a blob id")
  }
  const expectedId =
    raw.trailer === undefined
      ? issueProviderId(
          raw.mergeSha as string,
          raw.verb as AppliedIssueEffect["verb"],
          raw.semanticEnding as AppliedIssueEffect["semanticEnding"],
          raw.issueKey as string,
        )
      : trailerEffectId(
          raw.mergeSha as string,
          raw.verb as AppliedIssueEffect["verb"],
          raw.semanticEnding as AppliedIssueEffect["semanticEnding"],
          raw.trailer as string,
        )
  if (raw.providerId !== expectedId) refuse(`providerId must be ${expectedId}`)
  const expectedKeys = [
    "kind",
    "mergedEvent",
    "mergeSha",
    "mergeCommitterTime",
    "verb",
    ...(raw.semanticEnding === undefined ? [] : ["semanticEnding"]),
    "issueKey",
    ...(raw.trailer === undefined ? [] : ["trailer"]),
    "providerId",
    "declaration",
  ].sort()
  if (JSON.stringify(Object.keys(raw).sort()) !== JSON.stringify(expectedKeys)) refuse("unexpected fields")
  if (JSON.stringify(Object.keys(declaration).sort()) !== JSON.stringify(["blob", "path"])) {
    refuse("unexpected declaration fields")
  }
  return {
    kind: "issue-effect-v1",
    mergedEvent: raw.mergedEvent as Oid,
    mergeSha: raw.mergeSha as Oid,
    mergeCommitterTime: raw.mergeCommitterTime as string,
    verb: raw.verb as AppliedIssueEffect["verb"],
    ...(raw.semanticEnding === undefined
      ? {}
      : { semanticEnding: raw.semanticEnding as AppliedIssueEffect["semanticEnding"] }),
    issueKey: raw.issueKey as string,
    ...(raw.trailer === undefined ? {} : { trailer: raw.trailer as string }),
    providerId: raw.providerId as string,
    declaration: { path: "issues.yml", blob: declaration.blob as Oid },
  }
}

export function readIssueEffect(event: EventShape): AppliedIssueEffect | undefined {
  const serialized = prop(event, EVENT_TRAILERS.issueEffect)
  if (serialized === undefined) return undefined
  if (event.type !== "notified") {
    throw new Error(`event ${event.id}: ${EVENT_TRAILERS.issueEffect}: belongs on notified`)
  }
  for (const field of [
    EVENT_TRAILERS.for,
    EVENT_TRAILERS.to,
    EVENT_TRAILERS.key,
    EVENT_TRAILERS.result,
    EVENT_TRAILERS.reason,
  ]) {
    if (prop(event, field) !== undefined) throw new Error(`event ${event.id}: issue effect cannot carry ${field}:`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(serialized)
  } catch (cause) {
    throw new Error(`event ${event.id}: malformed ${EVENT_TRAILERS.issueEffect}: ${String(cause)}`, { cause })
  }
  const effect = checkedIssueEffect(parsed, `event ${event.id}`)
  if (JSON.stringify(effect) !== serialized) {
    throw new Error(`event ${event.id}: ${EVENT_TRAILERS.issueEffect}: must use canonical JSON`)
  }
  return effect
}

function positiveMs(event: EventShape, key: string): number {
  const written = requiredProp(event, key)
  const value = Number(written)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`event ${event.id} needs ${key}: as nonnegative milliseconds`)
  }
  return value
}

function checkedRows(event: EventShape): void {
  const rows = event.props
    .filter(([key]) => key === EVENT_TRAILERS.check)
    .map(([, value]) => {
      const header = value.split(" log=", 1)[0] ?? ""
      const seen = new Set<string>()
      for (const field of header.split(" ").slice(1)) {
        const key = field.split("=", 1)[0]
        if (key === undefined || !["exit", "ms", "result", "attempt", "phase", "tier"].includes(key)) continue
        if (seen.has(key)) throw new Error(`event ${event.id} Check: repeats ${key}`)
        seen.add(key)
      }
      const tier = /(?:^| )tier=([^ ]*)(?: |$)/u.exec(header)?.[1]
      if (tier !== undefined && tier !== "long") throw new Error(`event ${event.id} Check: has invalid tier=${tier}`)
      return readCheckTrailer(value)
    })
  if (rows.length > 0 && !["merging", "failed", "stuck", "deferred"].includes(event.type)) {
    throw new Error(`event ${event.id} (${event.type}) cannot carry Check: rows`)
  }
  for (const row of rows) {
    if (
      row.name === "" ||
      row.result === undefined ||
      row.attempt === undefined ||
      row.phase === undefined ||
      row.exit === undefined ||
      row.ms === undefined
    ) {
      throw new Error(`event ${event.id} has a malformed Check: row`)
    }
    if (event.type === "merging" && row.result !== "pass") {
      throw new Error(`event ${event.id} merging Check: rows must all pass`)
    }
  }
  if (rows.length > 0) {
    requiredProp(event, EVENT_TRAILERS.base)
    requiredProp(event, EVENT_TRAILERS.config)
    keptCommit(event)
  }
  if (
    event.type === "deferred" &&
    !rows.some(
      (row) =>
        row.result === "deferred" &&
        row.name === prop(event, EVENT_TRAILERS.checkName) &&
        row.phase === prop(event, EVENT_TRAILERS.phase),
    )
  ) {
    throw new Error(`event ${event.id} deferred needs its matching Check: name, phase and verdict`)
  }
  const retried = prop(event, EVENT_TRAILERS.retried)
  if (retried !== undefined) {
    if (event.type !== "stuck" || retried !== "1") throw new Error(`event ${event.id} has invalid Retried:`)
    if (!rows.some((row) => row.attempt === 2) && prop(event, EVENT_TRAILERS.retryReason) === undefined) {
      throw new Error(`event ${event.id} Retried: 1 needs second attempt or Retry-Reason:`)
    }
    if (!rows.some((row) => row.attempt === 1) && prop(event, EVENT_TRAILERS.retryReason) === undefined) {
      throw new Error(`event ${event.id} Retried: 1 needs first Check: attempt or Retry-Reason:`)
    }
  }
}

function requireCause(event: EventShape): Date {
  const queue = prop(event, EVENT_TRAILERS.queue)
  if (queue === undefined || !COMMIT_OID.test(queue)) {
    throw new Error(`event ${event.id} (${event.type}) needs Queue: naming the queue chain tip`)
  }
  const time = prop(event, EVENT_TRAILERS.time)
  if (time === undefined || Number.isNaN(Date.parse(time)) || new Date(time).toISOString() !== time) {
    throw new Error(`event ${event.id} (${event.type}) needs Time: as an ISO instant`)
  }
  return new Date(time)
}

function keptCommit(event: EventShape): string {
  const commit = prop(event, "Commit")
  if (commit === undefined) throw new Error(`event ${event.id} (${event.type}) needs Commit:`)
  if (!event.links.includes(commit)) throw new Error(`event ${event.id} (${event.type}) must keep Commit: ${commit}`)
  return commit
}

function endingRefusal(state: EventChange, event: EventShape): never {
  const ending = state.ending
  if (ending === undefined) throw new Error(`event ${event.id} (${event.type}) needs an open change`)
  throw new Error(`event ${event.id} (${event.type}) follows ${ending.kind} at ${ending.id}; open a new change first`)
}

function advanceChange(
  state: EventChange,
  event: EventShape,
  type: "verifying" | "checking" | "merging" | "stuck",
  next: EventChange,
): EventChange {
  if (state.status === "stuck" && type !== "verifying") {
    throw new Error(`event ${event.id} (${type}) cannot advance a stuck change; merge or cancel it`)
  }
  if (!isOpen(state.status)) return endingRefusal(state, event)
  if (type === "checking" && state.status !== "verifying") {
    throw new Error(`event ${event.id} checking needs verifying, found ${state.status}`)
  }
  if (type === "merging" && state.status !== "checking") {
    throw new Error(`event ${event.id} merging needs checking, found ${state.status}`)
  }
  if (type === "merging" && keptCommit(event) !== state.candidate) {
    throw new Error(`event ${event.id} merging must keep verified candidate ${state.candidate ?? "absent"}`)
  }
  if (
    type === "stuck" &&
    event.props.some(([key]) => key === EVENT_TRAILERS.check) &&
    keptCommit(event) !== state.candidate
  ) {
    throw new Error(`event ${event.id} stuck must keep checked candidate ${state.candidate ?? "absent"}`)
  }
  if (type === "verifying" && !["queued", "verifying", "checking", "merging", "stuck"].includes(state.status)) {
    throw new Error(
      `event ${event.id} verifying needs queued, verifying, checking, merging or stuck, found ${state.status}`,
    )
  }
  return {
    ...next,
    status: type,
    candidate: type === "verifying" ? keptCommit(event) : state.candidate,
    reason: prop(event, EVENT_TRAILERS.reason),
    ...(type === "verifying" ? { deferred: undefined, lastNotifiable: undefined } : {}),
    ...(type === "stuck" ? { lastNotifiable: { id: event.id, kind: "stuck" as const } } : {}),
    ...(prop(event, EVENT_TRAILERS.run) !== undefined
      ? { run: prop(event, EVENT_TRAILERS.run) }
      : state.run !== undefined
        ? { run: state.run }
        : {}),
  }
}

function deferChange(state: EventChange, event: EventShape, next: EventChange, at: Date): EventChange {
  if (state.status !== "checking") throw new Error(`event ${event.id} deferred needs checking, found ${state.status}`)
  if (keptCommit(event) !== state.candidate) {
    throw new Error(`event ${event.id} deferred must keep verified candidate ${state.candidate ?? "absent"}`)
  }
  const phase = requiredProp(event, EVENT_TRAILERS.phase)
  if (phase !== "submit" && phase !== "merge") {
    throw new Error(`event ${event.id} has invalid Phase:`)
  }
  const reason = requiredProp(event, EVENT_TRAILERS.reason)
  const stopTime = prop(event, EVENT_TRAILERS.stopTime)
  if (stopTime !== undefined && stopTime !== "1") {
    throw new Error(`event ${event.id} has invalid Stop-Time: ${stopTime}`)
  }
  return {
    ...next,
    status: "queued",
    reason,
    lastNotifiable: { id: event.id, kind: "deferred" },
    deferred: {
      id: event.id,
      check: requiredProp(event, EVENT_TRAILERS.checkName),
      phase,
      reason,
      projectedMs: positiveMs(event, EVENT_TRAILERS.projectedMs),
      boundMs: positiveMs(event, EVENT_TRAILERS.boundMs),
      ...(stopTime === "1" ? { stopTime: true as const } : {}),
      at,
    },
  }
}

function settleNotice(state: EventChange, event: EventShape): EventChange {
  const forEvent = requiredProp(event, EVENT_TRAILERS.for)
  if (state.lastNotifiable?.id !== forEvent) {
    throw new Error(`event ${event.id} notified needs For: matching the last notifiable event`)
  }
  const to = requiredProp(event, EVENT_TRAILERS.to)
  const key = requiredProp(event, EVENT_TRAILERS.key)
  if (key !== `${forEvent}:${to}`) throw new Error(`event ${event.id} has invalid notice Key:`)
  if (state.notices?.[key] !== undefined) throw new Error(`event ${event.id} notice key already settled: ${key}`)
  const result = requiredProp(event, EVENT_TRAILERS.result)
  if (result !== "delivered" && result !== "refused" && result !== "failed") {
    throw new Error(`event ${event.id} has invalid notice Result:`)
  }
  const reason = prop(event, EVENT_TRAILERS.reason)
  if (result !== "delivered" && (reason === undefined || reason.trim() === "")) {
    throw new Error(`event ${event.id} ${result} notice needs Reason:`)
  }
  if (result === "delivered" && reason !== undefined) {
    throw new Error(`event ${event.id} delivered notice cannot carry Reason:`)
  }
  return {
    ...state,
    tip: event.id,
    notices: {
      ...state.notices,
      [key]: {
        for: forEvent,
        to,
        result,
        ...(reason === undefined ? {} : { reason }),
      },
    },
  }
}

function diagnose(state: EventChange, message: string): EventChange {
  return { ...state, diagnostic: state.diagnostic === undefined ? message : `${state.diagnostic}; ${message}` }
}

/** Pure fold. An unknown kind keeps known state and the selected tip; malformed known transitions fail. */
export function evolve(state: EventChange, event: EventShape): EventChange {
  if (!CHANGE_EVENT_TYPES.some((known) => known === event.type)) {
    return diagnose({ ...state, tip: event.id }, `unknown Yrd change event ${event.type} at ${event.id}`)
  }
  if (event.type === "adopted") {
    adoptedChange(event)
    return { ...state, tip: event.id }
  }
  const at = requireCause(event)
  const landedGitlinks = readLandedGitlinks(event)
  const componentAuthors = readComponentAuthors(event)
  const ctoVerdict = readCtoVerdict(event)
  const issueEffect = event.type === "notified" ? readIssueEffect(event) : undefined
  checkedRows(event)
  const recipients = event.props.filter(([key]) => key === EVENT_TRAILERS.recipient)
  if (recipients.length > 1) throw new Error(`event ${event.id} repeats ${EVENT_TRAILERS.recipient}:`)
  if (recipients.length === 1 && event.type !== "cancelled") {
    throw new Error(`event ${event.id} carries ${EVENT_TRAILERS.recipient}: on ${event.type}; it belongs on cancelled`)
  }
  if (event.props.some(([key]) => key === "Status")) {
    throw new Error(`event ${event.id} stores Status:; status must be a fold`)
  }
  if (
    state.status === "merging" &&
    event.type !== "merged" &&
    event.type !== "failed" &&
    event.type !== "stuck" &&
    event.type !== "verifying" &&
    issueEffect === undefined
  ) {
    throw new Error(`event ${event.id}: ${LANDING_IN_PROGRESS}`)
  }
  const next = { ...state, at, tip: event.id }
  switch (event.type) {
    case "opened": {
      if (isOpen(state.status)) throw new Error(`event ${event.id} opens a second change before the first ends`)
      const submitter = prop(event, EVENT_TRAILERS.by)
      if (submitter === undefined || submitter.trim() === "") throw new Error(`event ${event.id} opened needs By:`)
      const {
        ignored: _previousIgnore,
        deferred: _previousDeferred,
        notices: _previousNotices,
        lastNotifiable: _previousNotifiable,
        diagnostic: _previousDiagnostic,
        admissionWarning: _previousAdmissionWarning,
        run: _previousRun,
        landedGitlinks: _previousGitlinks,
        componentAuthors: _previousComponentAuthors,
        ctoVerdict: _previousCtoVerdict,
        advancedDrop: _previousAdvancedDrop,
        ...fresh
      } = next
      return {
        ...fresh,
        status: "queued",
        commit: keptCommit(event),
        candidate: undefined,
        issue: prop(event, EVENT_TRAILERS.issue),
        issues: stackedIssuesOf(event),
        submitter,
        since: at,
        endedAt: undefined,
        ending: undefined,
        reason: undefined,
        run: undefined,
        ...(componentAuthors === undefined ? {} : { componentAuthors }),
        ...(ctoVerdict === undefined ? {} : { ctoVerdict }),
      }
    }
    case "admission-warning": {
      if (!isOpen(state.status)) return endingRefusal(state, event)
      const head = keptCommit(event)
      if (head !== state.commit) {
        throw new Error(
          `event ${event.id} admission-warning keeps ${head}, expected submitted head ${state.commit ?? "absent"}`,
        )
      }
      const reason = admissionWarningReason(event)
      const warningKind = prop(event, EVENT_TRAILERS.warningKind)
      // 27363: a second admitted kind beside the policy warning. `reverted-paths`
      // names the compose revert detector's durable finding; an old reader must
      // admit it before any writer emits it, and anything else is still refused.
      if (warningKind !== undefined && warningKind !== "policy-warning" && warningKind !== "reverted-paths") {
        throw new Error(`event ${event.id} admission-warning has unknown Warning-Kind: ${warningKind}`)
      }
      const admitted: "policy-warning" | "reverted-paths" | "cannot-judge" = warningKind ?? "cannot-judge"
      // #28195: the revert detector’s reason is the one warning a listing summarises, so it is kept
      // STRUCTURED — kind, the event that carries it, the reason — and stays out of `diagnostic`.
      // `diagnostic` keeps its un-foldable sentences; the raw `Reason:` remains the stored record.
      if (admitted === "reverted-paths") {
        return { ...next, admissionWarning: { kind: admitted, event: event.id, reason } }
      }
      const guidance =
        prop(event, EVENT_TRAILERS.admissionOutput) === undefined
          ? admitted === "policy-warning"
            ? "policy warning"
            : "could not judge"
          : admitted === "policy-warning"
            ? "target policy warning (recorded guidance)"
            : "target policy could not judge (recorded guidance)"
      return diagnose(next, `admission ${guidance} ${head.slice(0, 12)}: ${reason}`)
    }
    case "verifying":
    case "checking":
    case "merging":
    case "stuck":
      return advanceChange(state, event, event.type, next)
    case "deferred":
      return deferChange(state, event, next, at)
    case "notified":
      return issueEffect === undefined ? settleNotice(state, event) : { ...state, tip: event.id }
    case "retained": {
      if (state.status !== "merged" || state.ending?.kind !== "merged" || state.endedAt === undefined) {
        throw new Error(`event ${event.id} retained needs a merged ending; got ${state.status}`)
      }
      const commit = keptCommit(event)
      if (!COMMIT_OID.test(commit)) throw new Error(`event ${event.id} retained Commit: must name a commit oid`)
      requiredProp(event, EVENT_TRAILERS.by)
      requiredProp(event, EVENT_TRAILERS.reason)
      // Retention records custody, not another ending or a change to its factual clock and metadata.
      return { ...state, tip: event.id }
    }
    case "archived": {
      if ((state.status !== "merged" && state.status !== "cancelled") || state.endedAt === undefined) {
        throw new Error(`event ${event.id} cannot archive ${state.status}`)
      }
      const ref = requiredProp(event, "Archive-Ref")
      const age = positiveMs(event, "Archive-AgeMs")
      if (
        !ref.startsWith("refs/yrd/") ||
        !ref.includes("/changes/") ||
        requiredProp(event, "Archive-Tip") !== state.tip ||
        requiredProp(event, "Archive-State") !== state.status ||
        requiredProp(event, "Archive-EndedAt") !== state.endedAt.toISOString() ||
        age !== at.getTime() - state.endedAt.getTime()
      ) {
        throw new Error(`event ${event.id} has an invalid archive custody audit`)
      }
      return { ...state, tip: event.id }
    }
    case "failed":
    case "cancelled": {
      const reason = prop(event, "Reason")
      // An advanced drop describes only the ending that records it (30683).
      const advancedDrop = readAdvancedDrop(event)
      const { advancedDrop: _previousAdvancedDrop, ...ended } = next
      const advancedRecord = advancedDrop === undefined ? {} : { advancedDrop }
      // Dropping a branch records the last head being deleted even when no
      // change was open. This is also the first event for an unsubmitted branch.
      if (!isOpen(state.status) && event.type === "cancelled" && reason === "dropped") {
        // A branch cleanup cannot turn a landed change back into cancelled.
        if (state.status === "merged") return endingRefusal(state, event)
        return {
          ...ended,
          status: "cancelled",
          commit: state.commit ?? keptCommit(event),
          issue: undefined,
          submitter: undefined,
          since: undefined,
          ending: { kind: "cancelled", id: event.id },
          lastNotifiable: { kind: "cancelled", id: event.id },
          endedAt: at,
          reason,
          ...advancedRecord,
        }
      }
      if (!isOpen(state.status)) return endingRefusal(state, event)
      if (
        event.type === "failed" &&
        event.props.some(([key]) => key === EVENT_TRAILERS.check) &&
        keptCommit(event) !== state.candidate
      ) {
        throw new Error(`event ${event.id} failed must keep checked candidate ${state.candidate ?? "absent"}`)
      }
      if (event.type === "cancelled") {
        const recipient = prop(event, EVENT_TRAILERS.recipient)
        if (recipient !== undefined && recipient.trim() === "") {
          throw new Error(`event ${event.id} cancelled has empty ${EVENT_TRAILERS.recipient}:`)
        }
        const migrated = event.props
          .filter(([key]) => key === "Migrated-From")
          .some(([, value]) => {
            const source = /@([0-9a-f]{40}(?:[0-9a-f]{24})?)$/u.exec(value)?.[1]
            return source !== undefined && event.links.includes(source)
          })
        if (
          reason !== "resubmitted" &&
          reason !== "dropped" &&
          reason !== "deleted" &&
          reason !== "withdrawn" &&
          (reason !== "unrecorded" || !migrated)
        ) {
          throw new Error(
            `event ${event.id} cancelled needs Reason: resubmitted, dropped, deleted, withdrawn or evidenced unrecorded`,
          )
        }
        if (reason === "dropped" || reason === "deleted") keptCommit(event)
      }
      return {
        ...ended,
        status: event.type,
        ending: { kind: event.type, id: event.id },
        lastNotifiable: { kind: event.type, id: event.id },
        endedAt: at,
        reason,
        ...advancedRecord,
        ...(prop(event, EVENT_TRAILERS.run) !== undefined
          ? { run: prop(event, EVENT_TRAILERS.run) }
          : state.run !== undefined
            ? { run: state.run }
            : {}),
      }
    }
    case "merged":
      // A merge observed on main is ground truth even after a recorded ending.
      if (state.commit === undefined) throw new Error(`event ${event.id} merged needs an opened change`)
      if (state.status === "merging" && state.candidate === undefined) {
        throw new Error(`event ${event.id} merged needs the verified candidate`)
      }
      const kept = keptCommit(event)
      if (state.status === "merging" && kept !== state.candidate) {
        throw new Error(`event ${event.id} merged must keep candidate ${state.candidate}`)
      }
      if (
        state.status !== "merging" &&
        kept !== state.commit &&
        kept !== state.candidate &&
        prop(event, EVENT_TRAILERS.reason) !== `observed on target at ${kept}`
      ) {
        throw new Error(
          `event ${event.id} merged must keep submitted commit ${state.commit}, candidate ${state.candidate ?? "absent"}, or name its observed target commit`,
        )
      }
      return {
        ...next,
        status: "merged",
        merge: kept,
        landedGitlinks,
        candidate: state.candidate ?? kept,
        ending: { kind: "merged", id: event.id },
        lastNotifiable: { kind: "merged", id: event.id },
        endedAt: at,
        reason: prop(event, "Reason"),
        ...(prop(event, EVENT_TRAILERS.run) !== undefined
          ? { run: prop(event, EVENT_TRAILERS.run) }
          : state.run !== undefined
            ? { run: state.run }
            : {}),
      }
    case "ignored": {
      const reason = prop(event, "Reason")
      const by = prop(event, "By")
      if (reason === undefined || reason.trim() === "") {
        throw new Error(`yrd-ignore-event-malformed: event ${event.id} ignored needs Reason:`)
      }
      if (by === undefined || by.trim() === "") {
        throw new Error(`yrd-ignore-event-malformed: event ${event.id} ignored needs By:`)
      }
      if (!isOpen(state.status)) {
        throw new Error(
          `yrd-ignore-change-ended: event ${event.id} ignored follows ${state.status} at ${state.ending?.id ?? state.tip}`,
        )
      }
      if (state.ignored !== undefined) {
        throw new Error(`yrd-ignore-state-unchanged: event ${event.id} change is already ignored at ${state.tip}`)
      }
      return { ...next, ignored: { reason, by } }
    }
    case "unignored": {
      if (prop(event, "Reason") !== undefined) {
        throw new Error(`yrd-ignore-event-malformed: event ${event.id} unignored cannot carry Reason:`)
      }
      const by = prop(event, "By")
      if (by === undefined || by.trim() === "") {
        throw new Error(`yrd-ignore-event-malformed: event ${event.id} unignored needs By:`)
      }
      if (!isOpen(state.status)) {
        throw new Error(
          `yrd-ignore-change-ended: event ${event.id} unignored follows ${state.status} at ${state.ending?.id ?? state.tip}`,
        )
      }
      if (state.ignored === undefined) {
        throw new Error(`yrd-ignore-state-unchanged: event ${event.id} change is already not ignored at ${state.tip}`)
      }
      const { ignored: _previousIgnore, ...unignored } = next
      return unignored
    }
    default:
      throw new QueueEventShapeUnreadable(`unknown Yrd change event ${event.type} at ${event.id}`, {
        eventId: event.id,
        eventType: event.type,
      })
  }
}

/** Whether a change with this status is still open: in line, or somewhere between verifying and merged. */
export function isOpen(status: ChangeStatus): boolean {
  return (
    status === "queued" || status === "verifying" || status === "checking" || status === "merging" || status === "stuck"
  )
}

function pending(input: EventInput): EventShape {
  return { id: "pending", type: input.type, props: input.props ?? [], links: input.keeps ?? [] }
}

/** The state `inputs` leave once appended to a chain whose state is `state`: what every reader will fold. */
export function decidedState(state: EventChange, inputs: readonly EventInput[]): EventChange {
  return inputs.reduce((folded, input) => evolve(folded, pending(input)), state)
}

/** Decide an append from the current chain; a second submit cancels then opens. */
export function decide(events: readonly Event[], input: EventInput): readonly EventInput[] {
  assertChangeEventType(input.type)
  const state = events.reduce(evolve, initial)
  if (input.type === "opened" && isOpen(state.status)) {
    const cause = (input.props ?? []).filter(([key]) => key === EVENT_TRAILERS.queue || key === EVENT_TRAILERS.time)
    const cancelled: EventInput = { type: "cancelled", props: [...cause, [EVENT_TRAILERS.reason, "resubmitted"]] }
    evolve(evolve(state, pending(cancelled)), pending(input))
    return [cancelled, input]
  }
  evolve(state, pending(input))
  return [input]
}

/**
 * One notify entry's high-water mark (27198): endings stamped at or after
 * `notBefore`, and not named by `present`, are still owed a notice. `present` is
 * the tie set of ending ids already stamped exactly at `notBefore`, so a
 * same-millisecond boundary is deterministic.
 */
export type NotifyFloor = Readonly<{ notBefore: Date; present: ReadonlySet<string> }>

/** One `notify-floors` snapshot, as written: the per-name instants and their tie sets. */
export type NotifyFloorsSnapshot = Readonly<Record<string, Readonly<{ notBefore: Date; present: readonly string[] }>>>

export type QueueLocation = Readonly<{
  repo: string
  remote: string
  selection: GitSelection
  backend: GitomicBackend
  /** Passed through to Gitomic's event-chain retry loop; a run chooses its own default. */
  retryBudgetMs?: number
}>
/** A snapshot already refreshed into local refs. It has no remote to publish to. */
export type LocalQueueReadStore = Readonly<{
  repo: string
  selection: GitSelection
  backend: GitomicBackend
  remote?: never
}>
export type QueueReadStore = QueueLocation | LocalQueueReadStore

export function createLocalEventStore(
  repo: string,
  selection: GitSelection,
  backend: GitomicBackend = createLegacyBackend(selection.executable),
): LocalQueueReadStore {
  return { repo, selection, backend }
}
export type DropRequest = Readonly<{
  queue: string
  branch: string
  by: string
  note?: string
  recipient?: string
  issue?: string
  /** Local retirement of this exact tip: an event on origin's chain keeps it; the remote branch and
   * candidate refs stay intact (30683). `advanced` is the owner's drop of a tip past the recorded
   * commit: its dropped event keeps both commits and records what the target lacks. */
  local?: Readonly<{ tip: string; advanced?: Omit<AdvancedDrop, "tip"> }>
  /** Retire this exact origin tip without changing an already-terminal history. */
  retire?: Readonly<{ tip: string }>
  /** Optional host policy; absence means a standalone caller with no host policy. */
  protections?: (head: string, issue?: string) => Promise<readonly string[]>
  /** The caller's checkout, whose tracking ref goes with an origin retirement (31457). */
  trackingRepo?: string
}>
export type Dropped = Readonly<{
  queue: string
  branch: string
  head: string
  /** The change chain holding `event`. */
  ref: string
  /** Event keeping head exactly or through ancestry; main custody may instead name the historical ending. */
  event: string
  main?: Readonly<{ ref: string; tip: string }>
}>
export type DropPreview = Readonly<{
  queue: string
  branch: string
  head: string
  dryRun: true
}>
export class DropRetireRefused extends Error {}
export type SetBranchIgnoredRequest = Readonly<
  { queue: string; branch: string; by: string } & ({ ignored: true; reason: string } | { ignored: false })
>

type EventQueueProjection = Readonly<{
  created: string
  /** Derived from the created event's kept commit. This is the queue's start, not legacy run.ts's resolved .yrd.yml declaration. */
  declaration: Oid
  tip: string
  /** The authority switch for pause and override state; absent while their legacy refs remain authoritative. */
  opsCutover?: string
  /** Complete operational state from the latest ops event, once cut over. */
  ops?: OpsState
  pause?: Readonly<{ id: string; at: Date; reason: string; by: string; cause: "operator" | "maintenance" }>
  observed: Readonly<Record<string, Readonly<{ id: string; branch?: string }>>>
  /** Completed provider actions shared by every branch replay in this queue. */
  issueEffects: Readonly<Record<string, Readonly<{ id: string; effect: AppliedIssueEffect }>>>
  notices: Readonly<
    Record<string, Readonly<{ id: string; for: string; to: string; result: NoticeWrite["result"]; reason?: string }>>
  >
  /** Present once the chain reaches 75% of a measured remaining limit; omitted when no limit remains. */
  writePressure?: Readonly<{
    count: number
    limit: number
    warningAt: number
    recent24h: number
    recent48h: number
    projectedCrossing: string | null
    projectionReason?: string
  }>
  /** The latest `notify-floors` snapshot, replaced wholesale; absent until a run records one. */
  notifyFloors?: Readonly<Record<string, NotifyFloor>>
}>

const validatedQueue = Symbol("validated event queue")
export type EventQueue = EventQueueProjection & Readonly<{ [validatedQueue]: true }>
const queueLocations = new WeakMap<
  EventQueue,
  Readonly<{ repo: string; remote: string | undefined; queue: string; backend?: GitomicBackend }>
>()

function assertQueueLocation(store: QueueReadStore, queue: string, knownQueue: EventQueue): void {
  const location = queueLocations.get(knownQueue)
  if (
    location?.repo !== store.repo ||
    location.remote !== store.remote ||
    location.queue !== queue ||
    location.backend !== store.backend
  ) {
    throw new Error(`validated queue must come from the same location: ${store.remote}#${queue} in ${store.repo}`)
  }
}

/** The first event declares a queue and keeps the commit carrying .yrd.yml. */
export async function createEventQueue(
  store: QueueLocation,
  queue: string,
  commit: string,
  config: QueueConfig,
  at: Date,
): Promise<string> {
  const ref = queueRef(queue)
  if (!COMMIT_OID.test(commit)) throw new TypeError(`Commit: must name a commit oid, got ${commit}`)
  if (Number.isNaN(at.getTime())) throw new TypeError("Time: needs a valid instant")
  if (config === undefined) {
    throw new Error(
      `cannot create event queue ${queue} at ${commit}: the pinned commit has no declared QueueConfig; declare checks in .yrd.yml at that commit before creating an event queue`,
    )
  }
  if (config.target.remote !== store.remote || config.target.branch !== queue) {
    throw new Error(
      `cannot create event queue ${store.remote}#${queue}: QueueConfig targets ${config.target.remote}#${config.target.branch}`,
    )
  }
  let blob: string
  try {
    blob = await store.backend.head(store.repo, `${commit}:.yrd.yml`)
  } catch (cause) {
    throw new Error(
      `cannot create event queue ${queue} at ${commit}: the pinned .yrd.yml could not be validated in ${store.repo}; declare checks there and restore its public objects before creating an event queue`,
      { cause },
    )
  }
  if (blob !== config.blob) {
    throw new Error(
      `cannot create event queue ${queue} at ${commit}: config blob ${config.blob} does not match ${commit}:.yrd.yml at ${blob}`,
    )
  }
  assertPlainEventQueueConfig(config, "create")
  const indexTip = await writeRunIndexGenesis(store, at)
  const result = await (
    await openEvents({ ...store, ref, writer: "yrd" })
  ).append(
    [
      {
        type: "created",
        props: [
          [EVENT_TRAILERS.commit, commit],
          [EVENT_TRAILERS.time, at.toISOString()],
          ["Ops", encodeOps({ overrides: [] })],
        ],
        keeps: [commit],
      },
    ],
    { expect: null, also: [{ ref: runIndexRef(queue), expect: null, oid: indexTip }] },
  )
  const created = result.events[0]?.id
  if (created === undefined) throw new Error(`${ref} in ${store.repo}: created event was not written`)
  return created
}

/** Read and validate the queue declaration and its current operator stop. */
export async function readEventQueue(
  store: QueueReadStore,
  queue: string,
  options: Readonly<{ knownQueue?: EventQueue }> = {},
): Promise<EventQueue> {
  return (await readEventQueueWithChain(store, queue, options)).queue
}

/**
 * The queue's projection AND the chain it was projected from, out of ONE read of the ref (29729). A round that
 * owes a direct notice needs both halves: the notice the chain records, and the ending event's own trailers to
 * weigh against the recipient's floor. Together they are what a second read of the same ref used to buy.
 */
export async function readEventQueueWithChain(
  store: QueueReadStore,
  queue: string,
  options: Readonly<{ knownQueue?: EventQueue }> = {},
): Promise<Readonly<{ queue: EventQueue; events: readonly Event[] }>> {
  if (options.knownQueue !== undefined) assertQueueLocation(store, queue, options.knownQueue)
  const ref = queueRef(queue)
  const chain = await openEvents({ ...store, ref })
  const events = await readEventChain(chain)
  return { queue: await eventQueueFromHistory(store, queue, events, chain, options.knownQueue), events }
}

/** One validation/reuse policy for an already-read chain or an already-acquired immutable tip. */
async function eventQueueFromHistory(
  store: QueueReadStore,
  queue: string,
  eventsOrTip: readonly Event[] | Oid,
  chain: Awaited<ReturnType<typeof openEvents>>,
  knownQueue?: EventQueue,
): Promise<EventQueue> {
  if (knownQueue !== undefined) assertQueueLocation(store, queue, knownQueue)
  if (typeof eventsOrTip === "string" && knownQueue?.tip === eventsOrTip) return knownQueue
  const events = typeof eventsOrTip === "string" ? await readEventChain(chain, eventsOrTip) : eventsOrTip
  const ref = queueRef(queue)
  const projected = projectEventQueue(events, ref, store.repo)
  const positions = new Map(events.map((event, index) => [event.id, index]))
  const knownPosition = knownQueue === undefined ? undefined : positions.get(knownQueue.tip)
  // The acquired queue ref retains these exact objects through extra parents.
  // Decode only each immutable anchor; never discover or fetch other branch refs.
  const readAnchors = new Map<string, Event>()
  const checked: { id: string; effect: AppliedIssueEffect; effectPosition: number | undefined }[] = []
  for (const { id, effect } of Object.values(projected.issueEffects)) {
    const effectPosition = positions.get(id)
    // A retained snapshot tip proves an identical immutable prefix. The full fold above still checks duplicates.
    if (
      knownPosition !== undefined &&
      effectPosition !== undefined &&
      effectPosition <= knownPosition &&
      knownQueue?.issueEffects[effect.providerId]?.id === id
    ) {
      continue
    }
    checked.push({ id, effect, effectPosition })
  }
  // #43200: every anchor still to check comes from ONE exact read, then each is checked as before.
  const wanted = [...new Set(checked.map(({ effect }) => effect.mergedEvent))]
  for (const anchor of await readRetainedEvents(chain, wanted)) readAnchors.set(anchor.id, anchor)
  for (const { id, effect, effectPosition } of checked) {
    const anchor = readAnchors.get(effect.mergedEvent)
    if (anchor === undefined) throw new Error(`retained event ${effect.mergedEvent}: exact event was not readable`)
    assertIssueEffectAnchor(ref, id, effect, anchor, positions, effectPosition)
  }
  const result: EventQueue = {
    ...projected,
    [validatedQueue]: true,
  }
  queueLocations.set(result, { repo: store.repo, remote: store.remote, queue, backend: store.backend })
  return result
}

/** The reader and sole queue writer share the same immutable retained-anchor proof. */
function assertIssueEffectAnchor(
  ref: string,
  id: string,
  effect: AppliedIssueEffect,
  anchor: Event,
  positions: ReadonlyMap<string, number>,
  effectPosition: number | undefined,
): void {
  if (anchor.type !== "merged") {
    throw new Error(`${ref}: issue effect ${id} does not retain an actual merged event ${effect.mergedEvent}`)
  }
  if (keptCommit(anchor) !== effect.mergeSha) {
    throw new Error(`${ref}: issue effect ${id} mergeSha does not match merged event ${effect.mergedEvent}`)
  }
  const cause = prop(anchor, EVENT_TRAILERS.queue)
  const causePosition = cause === undefined ? undefined : positions.get(cause)
  if (causePosition === undefined || effectPosition === undefined || causePosition >= effectPosition) {
    throw new Error(`${ref}: issue effect ${id} merged event ${effect.mergedEvent} has no earlier queue cause`)
  }
}

type EventOps = Readonly<{
  source: "event"
  queue: EventQueue
  pause?: PauseRecord
  stop?: PauseRecord
  overrides: OverrideTable
}>

/** Read event authority and refuse every retired legacy pause ref. */
export async function readEventOpsWithRefs(
  store: QueueReadStore,
  _git: Git,
  queue: string,
  _targetSha: string,
  listed?: Readonly<{ refs: ReadonlyMap<string, Oid> }>,
  options: Readonly<{
    knownQueue?: EventQueue
    /** The queue and retired pause refs as this process fetched them by name moments ago, objects included (28867 B1). */
    fetched?: ReadonlyMap<string, Oid>
  }> = {},
): Promise<Readonly<{ ops: EventOps; listedQueueTip: string | null }>> {
  const knownQueue = options.knownQueue
  if (knownQueue !== undefined) assertQueueLocation(store, queue, knownQueue)
  let acquiredRefs: ReadonlyMap<string, Oid> | undefined
  let projected: EventQueue
  if (store.remote !== undefined && (listed === undefined || knownQueue !== undefined)) {
    const ref = queueRef(queue)
    const fenceRef = pauseRef(queue)
    const where = `${store.remote}#${queue} in ${store.repo}`
    if (store.backend.fetchRefs === undefined) {
      throw new TypeError(
        `${where}: backend cannot fetch queue ${ref} and retired legacy ref ${fenceRef}; admission refused. Use a Gitomic backend with fetchRefs`,
      )
    }
    try {
      acquiredRefs =
        options.fetched ??
        (await store.backend.fetchRefs(store.repo, [ref, fenceRef], store.remote, { absent: "omit" }))
    } catch (cause) {
      throw new Error(
        `${where}: could not fetch queue ${ref} and retired legacy ref ${fenceRef}: ${String(cause)}; admission refused. Check the fetch failure and retry`,
        { cause },
      )
    }
    const tip = acquiredRefs.get(ref)
    if (tip === undefined) {
      throw new Error(`${where}: required queue ref ${ref} is missing; admission refused. Check the queue declaration`)
    }
    const chain = await openEvents({ ...store, ref })
    projected = await eventQueueFromHistory(store, queue, tip, chain, knownQueue)
  } else if (knownQueue !== undefined && store.remote === undefined) {
    const chain = await openEvents({ ...store, ref: queueRef(queue) })
    projected = await eventQueueFromHistory(store, queue, (await chain.head()) ?? [], chain, knownQueue)
    acquiredRefs = listed?.refs ?? (await listRefs(queueRefPrefix(queue), store))
  } else {
    projected = await readEventQueue(store, queue)
  }
  if (projected.opsCutover === undefined || projected.ops === undefined) {
    if (store.remote === undefined) {
      throw new Error(`${store.repo}: local status cannot read pre-cutover ops; use --fresh`)
    }
    throw new Error(
      `${store.remote}#${queue}: ${queueRef(queue)} has no event ops authority; expected an ops-cutover event`,
    )
  }
  const refs = acquiredRefs ?? listed?.refs ?? (await listRefs(queueRefPrefix(queue), store))
  const legacyRef = pauseRef(queue)
  const legacyOid = refs.get(legacyRef)
  if (legacyOid !== undefined) {
    const remedy =
      store.remote === undefined
        ? "read fresh upstream authority for the exact leased retirement command"
        : `after the reviewed retirement preflight, delete this exact tip with git -C ${shellQuote(store.repo)} push --atomic ${shellQuote(`--force-with-lease=${legacyRef}:${legacyOid}`)} ${shellQuote(store.remote)} ${shellQuote(`:${legacyRef}`)}`
    throw new Error(
      `${store.remote ?? store.repo}#${queue}: retired legacy pause ref ${legacyRef} at ${legacyOid}; ${remedy}`,
    )
  }
  const stop = await eventLineStop(store, queue, projected.ops.pause)
  return {
    ops: {
      source: "event",
      queue: projected,
      pause: projected.ops.pause,
      stop,
      overrides: { sha: projected.tip, entries: projected.ops.overrides },
    },
    listedQueueTip: refs.get(queueRef(queue)) ?? null,
  }
}

/** Read event ops under the queue event authority. */
export async function readEventOps(
  store: QueueReadStore,
  git: Git,
  queue: string,
  targetSha: string,
  options: Readonly<{ knownQueue?: EventQueue }> = {},
): Promise<EventOps> {
  return (await readEventOpsWithRefs(store, git, queue, targetSha, undefined, options)).ops
}

/** The event equivalent of the legacy stuck-stop derivation. */
async function eventLineStop(
  store: QueueReadStore,
  queue: string,
  pause: PauseRecord | undefined,
): Promise<PauseRecord | undefined> {
  if (pause?.kind !== "paused") return undefined
  if (pause.cause === "operator" || pause.cause === "maintenance" || pause.change === undefined) return pause
  const ref = changesRef(queue, pause.change.branch)
  // 28867 C1 (@cto 0d28de34): the history reader previewRetirement uses, one exact fetch of the hot and cold refs.
  // A stuck pause names a live chain: an archived or absent one is the same defect it was.
  const selected = await readBranchHistory(store, queue, pause.change.branch)
  if (selected.history === undefined || selected.ref !== ref) {
    throw new Error(`${ref}: stuck queue pause ${pause.sha} has no change events`)
  }
  const { events, state } = selected.history
  if (state.commit !== pause.change.head || !isOpen(state.status)) return undefined
  const stuckAt =
    pause.change.event === undefined
      ? events.findLastIndex((event) => event.type === "stuck")
      : events.findIndex((event) => event.id === pause.change?.event)
  if (stuckAt < 0) throw new Error(`${ref}: stuck queue pause ${pause.sha} has no stuck change event`)
  if (events[stuckAt]?.type !== "stuck") {
    throw new Error(`${ref}: stuck queue pause ${pause.sha} names a non-stuck event ${pause.change.event}`)
  }
  return events.slice(stuckAt + 1).some((event) => CHANGE_ENDINGS.some((ending) => ending === event.type))
    ? undefined
    : pause
}

/** Whether the queue was resumed after the latest stuck event's Queue: trailer anchor. */
export async function queueResumedAfter(
  store: QueueLocation,
  queue: string,
  branch: string,
  history: ChangeHistory | undefined,
): Promise<boolean> {
  const stuck = history?.events.findLast((event) => event.type === "stuck")
  if (stuck === undefined) {
    throw new Error(`event queue ${store.remote}#${queue}: stuck change ${branch} has no stuck event`)
  }
  const ref = queueRef(queue)
  const events = await readEventChain(await openEvents({ ...store, ref }))
  projectEventQueue(events, ref, store.repo)
  const cause = prop(stuck, EVENT_TRAILERS.queue)
  const index = events.findIndex((event) => event.id === cause)
  if (index < 0) throw new Error(`${stuck.id} names Queue: ${cause ?? "missing"} outside ${ref}`)
  return events.slice(index + 1).some((event) => event.type === "resumed")
}

export type WriteQueueEvent =
  | Readonly<{
      type: "paused"
      reason: string
      by: string
      at: Date
      cause?: "operator" | "maintenance"
      change?: never
      next?: never
    }>
  | Readonly<{
      type: "paused"
      reason: string
      by: string
      at: Date
      cause: "stuck"
      change: Change & Readonly<{ event: string }>
      next?: string
    }>
  | Readonly<{ type: "resumed"; reason: string; by: string; at: Date }>
  | Readonly<{ type: "observed"; commit: string; branch?: string; by: string; at: Date }>
  | Readonly<{ type: "notified"; notice: NoticeWrite; issueEffect?: never; by: string; at: Date }>
  | Readonly<{
      type: "notified"
      issueEffect: AppliedIssueEffect
      notice?: never
      by: typeof QUEUE_RUN_WRITER
      at: Date
    }>
  | Readonly<{ type: "notify-floors"; floors: NotifyFloorsSnapshot; by: string; at: Date }>

const STUCK_RELEASE_PREFIX = "yrd-stuck-release:"

function isStuckReleaseReason(reason: string): boolean {
  return (
    reason.startsWith(STUCK_RELEASE_PREFIX) &&
    /^[0-9a-f]{40}(?:[0-9a-f]{24})? .+/u.test(reason.slice(STUCK_RELEASE_PREFIX.length))
  )
}

/** Append a queue stop under Gitomic's CAS; retries fold the current chain again. */
export async function writeQueueEvent(store: QueueLocation, queue: string, write: WriteQueueEvent): Promise<string> {
  const ref = queueRef(queue)
  if ((write.type === "paused" || write.type === "resumed") && write.reason.trim() === "") {
    throw new TypeError(`${write.type} needs Reason:`)
  }
  if (Number.isNaN(write.at.getTime())) throw new TypeError("Time: needs a valid instant")
  if (write.type === "notified" && write.issueEffect !== undefined) {
    if (write.notice !== undefined) throw new TypeError("issue effect cannot carry ordinary notice detail")
    if (write.by !== QUEUE_RUN_WRITER) throw new TypeError("issue effect requires yrd-run writer")
    checkedIssueEffect(write.issueEffect, ref)
  }
  const chain = await openEvents({ ...store, ref, writer: write.by })
  let existing: string | undefined
  const decide: Decide = async (events) => {
    const current = projectEventQueue(events, ref, store.repo)
    if ((write.type === "paused" || write.type === "resumed") && current.opsCutover === undefined) {
      throw new Error(`${ref}: ${write.type} needs ops-cutover; pre-cutover pause and release authoring is retired`)
    }
    if (write.type === "observed") existing = current.observed[write.commit]?.id
    if (write.type === "notified") {
      existing =
        write.issueEffect === undefined
          ? current.notices[write.notice.key]?.id
          : current.issueEffects[write.issueEffect.providerId]?.id
    }
    if (write.type === "notify-floors") {
      // A CAS retry folds the chain again; a snapshot already at this exact tip is the same write, not a second one.
      const encoded = encodeNotifyFloors(write.floors)
      if (current.notifyFloors !== undefined && encodeNotifyFloors(current.notifyFloors) === encoded) {
        existing = current.tip
      }
    }
    if (existing !== undefined) return []
    const details: [string, string][] = []
    let keeps: string[] | undefined
    if (write.type === "observed") {
      details.push([EVENT_TRAILERS.commit, write.commit], [EVENT_TRAILERS.reason, "direct"])
      if (write.branch !== undefined) details.push([EVENT_TRAILERS.branch, write.branch])
      keeps = [write.commit]
    } else if (write.type === "notified" && write.issueEffect !== undefined) {
      const anchor = await readRetainedEvent(chain, write.issueEffect.mergedEvent)
      assertIssueEffectAnchor(
        ref,
        "pending",
        write.issueEffect,
        anchor,
        new Map(events.map((event, index) => [event.id, index])),
        events.length,
      )
      details.push([EVENT_TRAILERS.issueEffect, JSON.stringify(checkedIssueEffect(write.issueEffect, ref))])
      keeps = [write.issueEffect.mergedEvent]
    } else if (write.type === "notified") {
      details.push(
        [EVENT_TRAILERS.for, write.notice.for],
        [EVENT_TRAILERS.to, write.notice.to],
        [EVENT_TRAILERS.result, write.notice.result],
        [EVENT_TRAILERS.key, write.notice.key],
      )
      if (write.notice.reason !== undefined) details.push([EVENT_TRAILERS.reason, write.notice.reason])
    } else if (write.type === "notify-floors") {
      details.push([EVENT_TRAILERS.floors, encodeNotifyFloors(write.floors)])
    } else {
      details.push([EVENT_TRAILERS.reason, write.reason])
      if (current.opsCutover !== undefined) {
        if (current.ops === undefined) throw new Error(`${ref}: ops-cutover has no effective state`)
        const standing = await eventLineStop(store, queue, current.ops.pause)
        if (write.type === "paused" && standing !== undefined) {
          if (
            write.cause === "stuck" &&
            standing.cause === "stuck" &&
            standing.change?.branch === write.change.branch &&
            standing.change.head === write.change.head &&
            standing.change.event === write.change.event &&
            standing.reason === write.reason
          ) {
            existing = standing.sha
            return []
          }
          throw new Error(`${ref}: queue is already paused at ${standing.sha}`)
        }
        if (write.type === "resumed" && standing === undefined) {
          throw new Error(`${ref}: queue is not paused`)
        }
        if (write.type === "paused" && current.ops.pause !== undefined) {
          details.push(["Replaces", current.ops.pause.sha])
        }
        const next: OpsState =
          write.type === "paused"
            ? {
                pause: {
                  kind: "paused",
                  sha: OPS_SELF,
                  at: write.at,
                  reason: write.reason,
                  by: write.by,
                  cause: write.cause ?? "operator",
                  ...(write.cause !== "stuck"
                    ? {}
                    : { change: write.change, ...(write.next === undefined ? {} : { next: write.next }) }),
                },
                overrides: current.ops.overrides,
              }
            : { overrides: current.ops.overrides }
        details.push(["Ops", encodeOps(next)])
      }
    }
    const input: EventInput = {
      type: write.type,
      props: [[EVENT_TRAILERS.queue, current.tip], [EVENT_TRAILERS.time, write.at.toISOString()], ...details],
      ...(keeps === undefined ? {} : { keeps }),
    }
    const pending: QueueEventShape = {
      id: "pending",
      parent: current.tip,
      links: input.keeps ?? [],
      type: input.type,
      props: input.props ?? [],
      writer: write.by,
    }
    projectEventQueue([...events, pending], ref, store.repo)
    return [input]
  }
  // ONE funnel for a queue-event publication (28805, @cto): a persistent GitHub
  // 5xx on the queue ref's push used to throw bare, so a reader could not tell
  // "the event did not land" from "the answer is unknown". The funnel retries it
  // and, when a 500 arrived AFTER the push landed, returns the staged event
  // rather than re-running the write. Exhaustion is the CALLER's decision.
  const result = await publishWithTransientRetry<Appended>(
    (prepared) =>
      chain.transact(decide, `${write.type} ${queue}`, {
        afterStage: (staged) => {
          prepared({ head: staged.next, events: staged.events, retries: 0 })
          return Promise.resolve()
        },
      }),
    {
      repository: store.remote,
      ref,
      landed: async (landed) => {
        const fetchRefs = store.backend.fetchRefs?.bind(store.backend)
        if (fetchRefs === undefined) throw new Error("Gitomic backend lacks fetchRefs for the queue-event landed probe")
        return (await fetchRefs(store.repo, ref, store.remote)).get(ref) === landed.head ? landed : undefined
      },
    },
  )
  const written = existing ?? result.events[0]?.id
  if (written === undefined) throw new Error(`${ref} in ${store.repo}: ${write.type} event was not written`)
  return written
}

/** Write a merge-check override on the queue event ref after ops-cutover. */
export async function writeQueueOverride(
  store: QueueLocation,
  queue: string,
  write: OverrideWrite,
  declared: readonly string[],
  at: Date,
): Promise<Readonly<{ kind: OverrideDecision["kind"]; record: OverrideTable; replaced?: OverrideEntry }>> {
  if (Number.isNaN(at.getTime())) throw new TypeError("override Time: needs a valid instant")
  const ref = queueRef(queue)
  const chain = await openEvents({ ...store, ref, writer: write.actor.by })
  let decision: OverrideDecision | undefined
  const result = await chain.transact((events) => {
    const current = projectEventQueue(events, ref, store.repo)
    if (current.opsCutover === undefined || current.ops === undefined) {
      throw new Error(`${ref}: override event needs ops-cutover; legacy override Record is still authoritative`)
    }
    decision = decideOverride(
      { sha: current.tip, entries: current.ops.overrides },
      write,
      declared,
      at,
      `${store.remote} ${ref}`,
    )
    const next: OpsState = { ...current.ops, overrides: decision.entries }
    const type = `override-${decision.kind}`
    const props: [string, string][] = [
      [EVENT_TRAILERS.queue, current.tip],
      [EVENT_TRAILERS.time, at.toISOString()],
      [EVENT_TRAILERS.check, write.check],
      [EVENT_TRAILERS.reason, decision.reason],
      ["Ops", encodeOps(next)],
    ]
    if (write.kind === "off") props.push(["Until", write.until.toISOString()])
    const input: EventInput = { type, props }
    const pending: QueueEventShape = {
      id: "pending",
      parent: current.tip,
      links: [],
      type,
      props,
      writer: decision.by,
    }
    // The pending id stands for the event's own record in the prepared state.
    projectEventQueue([...events, pending], ref, store.repo)
    return [input]
  }, `override ${write.check} ${queue}`)
  const event = result.events[0]
  if (event === undefined || decision === undefined) throw new Error(`${ref}: override event was not written`)
  const state = readOpsEvent(event, ref)
  return {
    kind: decision.kind,
    record: { sha: event.id, entries: state.overrides },
    ...(decision.replaced === undefined ? {} : { replaced: decision.replaced }),
  }
}

/** Record due expirations and half-window reminders before a round snapshots ops. */
export async function expireQueueOverrides(
  store: QueueLocation,
  queue: string,
  now: number,
  by: string,
): Promise<Readonly<{ table: OverrideTable; expired: readonly OverrideEntry[]; reminded: readonly OverrideEntry[] }>> {
  if (!Number.isFinite(now)) throw new TypeError("override clock needs a finite time")
  if (by.trim() === "") throw new TypeError("override clock needs an actor")
  const ref = queueRef(queue)
  const chain = await openEvents({ ...store, ref, writer: by })
  let planned: ReturnType<typeof decideOverrideClock> | undefined
  let captured: EventQueueProjection | undefined
  const result = await chain.transact((events) => {
    const current = projectEventQueue(events, ref, store.repo)
    if (current.opsCutover === undefined || current.ops === undefined) {
      throw new Error(`${ref}: override clock event needs ops-cutover`)
    }
    captured = current
    planned = decideOverrideClock({ sha: current.tip, entries: current.ops.overrides }, now)
    if (planned.expired.length === 0 && planned.reminded.length === 0) return []
    const type = planned.expired.length > 0 ? "override-expired" : "override-reminded"
    const props: [string, string][] = [
      [EVENT_TRAILERS.queue, current.tip],
      [EVENT_TRAILERS.time, new Date(now).toISOString()],
      [EVENT_TRAILERS.reason, "override clock transition"],
      ...planned.expired.map((entry): [string, string] => [EVENT_TRAILERS.check, entry.check]),
      ...planned.reminded.map((entry): [string, string] => ["Reminded", entry.check]),
      ["Ops", encodeOps({ ...current.ops, overrides: planned.entries })],
    ]
    const pending: QueueEventShape = {
      id: "pending",
      parent: current.tip,
      links: [],
      type,
      props,
      writer: by,
    }
    projectEventQueue([...events, pending], ref, store.repo)
    return [{ type, props }]
  }, `override clock ${queue}`)
  if (planned === undefined || captured?.ops === undefined) throw new Error(`${ref}: override clock made no decision`)
  const event = result.events[0]
  const entries = event === undefined ? captured.ops.overrides : readOpsEvent(event, ref).overrides
  const table: OverrideTable = { sha: event?.id ?? captured.tip, entries }
  const written = (entry: OverrideEntry): OverrideEntry => entries.find((next) => next.check === entry.check) ?? entry
  return { table, expired: planned.expired.map(written), reminded: planned.reminded.map(written) }
}

function createdQueueDetails(event: QueueEventShape, ref: string): Pick<EventQueueProjection, "declaration" | "pause"> {
  if (event.type !== "created") throw new Error(`${ref}: first event ${event.id} must be created`)
  const declaration = keptCommit(event)
  if (prop(event, EVENT_TRAILERS.queue) !== undefined) {
    throw new Error(`${ref}: created event ${event.id} cannot name a preceding Queue:`)
  }
  const reason = prop(event, "Start-Paused")
  const cause = prop(event, "Pause-Cause") ?? "operator"
  if (cause !== "operator" && cause !== "maintenance") {
    throw new Error(`${ref}: created event ${event.id} has an unreadable Pause-Cause: ${cause}`)
  }
  if (reason === undefined) {
    if (prop(event, "Pause-Cause") !== undefined) throw new Error(`${ref}: Pause-Cause: needs Start-Paused:`)
    return { declaration }
  }
  if (reason.trim() === "" || event.writer === null) {
    throw new Error(`${ref}: created event ${event.id} needs a nonempty Start-Paused: and writer`)
  }
  return {
    declaration,
    pause: { id: event.id, at: new Date(requiredProp(event, EVENT_TRAILERS.time)), reason, by: event.writer, cause },
  }
}

function projectEventQueue(events: readonly QueueEventShape[], ref: string, repo: string): EventQueueProjection {
  const first = events[0]
  if (first === undefined) throw new Error(`missing event queue chain ${ref} in ${repo}`)
  if (first.parent !== null) {
    throw new Error(`event queue chain ${ref} in ${repo} did not reach genesis; refusing a partial read`)
  }
  let previous: string | undefined
  let declaration: string | undefined
  let pause: EventQueueProjection["pause"]
  let release: { id: string; reason: string } | undefined
  let opsCutover: string | undefined
  let ops: OpsState | undefined
  // The held state's encoding, made once per state rather than once per merge fence (28925).
  let opsText: { of: OpsState; text: string } | undefined
  const heldOpsText = (held: OpsState): string => {
    if (opsText === undefined || opsText.of !== held) opsText = { of: held, text: encodeOps(held) }
    return opsText.text
  }
  let notifyFloors: EventQueueProjection["notifyFloors"]
  const observed: Record<string, { id: string; branch?: string }> = {}
  const issueEffects: Record<string, { id: string; effect: AppliedIssueEffect }> = {}
  const notices: Record<
    string,
    { id: string; for: string; to: string; result: NoticeWrite["result"]; reason?: string }
  > = {}
  for (const [index, event] of events.entries()) {
    if (index === 0) {
      const created = createdQueueDetails(event, ref)
      declaration = created.declaration
      pause = created.pause
    } else {
      if (prop(event, "Start-Paused") !== undefined) throw new Error(`${ref}: Start-Paused: belongs only on created`)
      if (prop(event, "Pause-Cause") !== undefined) throw new Error(`${ref}: Pause-Cause: belongs only on created`)
      if (prop(event, EVENT_TRAILERS.queue) !== previous) {
        throw new Error(`${ref}: event ${event.id} (${event.type}) needs Queue: ${previous}`)
      }
    }
    const time = prop(event, EVENT_TRAILERS.time)
    if (time === undefined || Number.isNaN(Date.parse(time)) || new Date(time).toISOString() !== time) {
      throw new Error(`${ref}: event ${event.id} (${event.type}) needs Time: as an ISO instant`)
    }
    if (event.props.some(([key]) => key === "Status")) throw new Error(`${ref}: event ${event.id} stores Status:`)
    const issueEffect = readIssueEffect(event)
    switch (event.type) {
      case "created":
        if (index !== 0) throw new Error(`${ref}: event ${event.id} declares a second queue`)
        if (prop(event, "Ops") !== undefined) {
          ops = readOpsEvent(event, ref)
          opsCutover = event.id
        }
        break
      case "ops-cutover":
        if (opsCutover !== undefined) throw new Error(`${ref}: event ${event.id} declares a second ops cutover`)
        if (release !== undefined) {
          throw new Error(`${ref}: event ${event.id} cuts over during unfinished stuck release ${release.id}`)
        }
        ops = readOpsEvent(event, ref)
        opsCutover = event.id
        break
      case "paused": {
        const reason = prop(event, EVENT_TRAILERS.reason)
        if (reason === undefined || reason.length === 0) {
          throw new Error(`${ref}: paused event ${event.id} needs Reason:`)
        }
        if (event.writer === null) throw new Error(`${ref}: paused event ${event.id} needs a writer`)
        if (opsCutover === undefined) {
          if (pause !== undefined) throw new Error(`${ref}: event ${event.id} pauses an already paused queue`)
          if (release !== undefined) {
            throw new Error(`${ref}: event ${event.id} pauses during unfinished stuck release ${release.id}`)
          }
          if (isStuckReleaseReason(reason)) {
            release = { id: event.id, reason }
          } else {
            pause = { id: event.id, at: new Date(time), reason, by: event.writer, cause: "operator" }
          }
        } else {
          if (ops?.pause !== undefined && prop(event, "Replaces") !== ops.pause.sha) {
            throw new Error(
              `${ref}: event ${event.id} pauses an already paused queue without Replaces: ${ops.pause.sha}`,
            )
          }
          if (ops?.pause === undefined && prop(event, "Replaces") !== undefined) {
            throw new Error(`${ref}: event ${event.id} names Replaces: without an earlier pause`)
          }
          const next = readOpsEvent(event, ref)
          if (
            next.pause?.kind !== "paused" ||
            next.pause.sha !== event.id ||
            (next.pause.cause !== "operator" && next.pause.cause !== "maintenance" && next.pause.cause !== "stuck") ||
            next.pause.reason !== reason ||
            next.pause.by !== event.writer ||
            next.pause.at.toISOString() !== time
          ) {
            throw new Error(`${ref}: paused event ${event.id} has an inconsistent Ops: snapshot`)
          }
          ops = next
        }
        break
      }
      case "resumed":
        if (prop(event, EVENT_TRAILERS.reason) === undefined) {
          throw new Error(`${ref}: resumed event ${event.id} needs Reason:`)
        }
        if (opsCutover === undefined) {
          // Historical writers could emit a lone resume. Keep decoding old
          // history, including validation of any preceding release pair.
          if (release !== undefined && prop(event, EVENT_TRAILERS.reason) !== release.reason) {
            throw new Error(`${ref}: resumed event ${event.id} does not complete stuck release ${release.id}`)
          }
          release = undefined
          pause = undefined
        } else {
          if (ops?.pause === undefined) throw new Error(`${ref}: event ${event.id} resumes a running queue`)
          const next = readOpsEvent(event, ref)
          if (next.pause !== undefined) throw new Error(`${ref}: resumed event ${event.id} must clear Ops: pause`)
          ops = next
        }
        break
      case "merge-fenced": {
        if (opsCutover === undefined || ops === undefined) {
          throw new QueueEventShapeUnreadable(`${ref}: merge-fenced event ${event.id} needs ops-cutover`, {
            ref,
            eventId: event.id,
            eventType: event.type,
          })
        }
        // A fence repeats the held snapshot: text byte-identical to the held state's encoding IS that state, so it is
        // not decoded. Any other text is decoded and compared, so a change still refuses. 6,707 of 6,717 live fences
        // repeat it, and decoding each cost about 100 MB of the fold (28925).
        const snapshots = event.props.filter(([name]) => name === "Ops")
        const held = heldOpsText(ops)
        const next = snapshots.length === 1 && snapshots[0]?.[1] === held ? ops : readOpsEvent(event, ref)
        if (next !== ops && encodeOps(next) !== held) {
          throw new QueueEventShapeUnreadable(`${ref}: merge-fenced event ${event.id} changed effective ops state`, {
            ref,
            eventId: event.id,
            eventType: event.type,
          })
        }
        if (event.writer !== QUEUE_RUN_WRITER) {
          throw new QueueEventShapeUnreadable(
            `${ref}: merge-fenced event ${event.id} needs writer ${QUEUE_RUN_WRITER}`,
            { ref, eventId: event.id, eventType: event.type },
          )
        }
        const merged = requiredProp(event, EVENT_TRAILERS.for)
        if (!COMMIT_OID.test(merged) || !event.links.includes(merged)) {
          throw new Error(`${ref}: merge-fenced event ${event.id} must keep its merged For: event ${merged}`)
        }
        requiredProp(event, EVENT_TRAILERS.branch)
        const commit = requiredProp(event, EVENT_TRAILERS.commit)
        if (!COMMIT_OID.test(commit)) throw new Error(`${ref}: merge-fenced event ${event.id} has invalid Commit:`)
        ops = next
        break
      }
      case "override-set":
      case "override-replaced":
      case "override-clear": {
        if (opsCutover === undefined || ops === undefined) {
          throw new Error(`${ref}: ${event.type} event ${event.id} needs ops-cutover`)
        }
        const next = readOpsEvent(event, ref)
        validateOverrideEvent(event, ops, next, ref)
        ops = next
        break
      }
      case "override-expired":
      case "override-reminded": {
        if (opsCutover === undefined || ops === undefined) {
          throw new Error(`${ref}: ${event.type} event ${event.id} needs ops-cutover`)
        }
        const next = readOpsEvent(event, ref)
        const planned = decideOverrideClock({ sha: previous, entries: ops.overrides }, new Date(time).getTime())
        if (
          (planned.expired.length === 0 && planned.reminded.length === 0) ||
          (planned.expired.length > 0 ? "override-expired" : "override-reminded") !== event.type ||
          encodeOps(next) !== encodeOps({ ...ops, overrides: planned.entries })
        ) {
          throw new Error(`${ref}: ${event.type} event ${event.id} has an inconsistent Ops: clock snapshot`)
        }
        const named = (key: string) => event.props.filter(([name]) => name === key).map(([, value]) => value)
        if (
          JSON.stringify(named(EVENT_TRAILERS.check)) !== JSON.stringify(planned.expired.map((entry) => entry.check)) ||
          JSON.stringify(named("Reminded")) !== JSON.stringify(planned.reminded.map((entry) => entry.check))
        ) {
          throw new Error(`${ref}: ${event.type} event ${event.id} names different checks from Ops:`)
        }
        ops = next
        break
      }
      case "configured":
      case "started":
      case "stopped":
        break
      case "notify-floors": {
        if (event.writer !== QUEUE_RUN_WRITER) {
          throw new Error(`${ref}: notify-floors event ${event.id} needs writer ${QUEUE_RUN_WRITER}`)
        }
        notifyFloors = readNotifyFloorsEvent(event, ref)
        break
      }
      case "observed": {
        if (event.writer !== QUEUE_RUN_WRITER) {
          throw new Error(`${ref}: observed event ${event.id} needs writer ${QUEUE_RUN_WRITER}`)
        }
        const commit = keptCommit(event)
        if (!COMMIT_OID.test(commit)) throw new Error(`${ref}: observed event ${event.id} has invalid Commit:`)
        if (prop(event, EVENT_TRAILERS.reason) !== "direct") {
          throw new Error(`${ref}: observed event ${event.id} needs Reason: direct`)
        }
        if (observed[commit] !== undefined) throw new Error(`${ref}: duplicate observed Commit: ${commit}`)
        const branch = prop(event, EVENT_TRAILERS.branch)
        if (branch !== undefined) assertBranch(branch)
        observed[commit] = { id: event.id, ...(branch === undefined ? {} : { branch }) }
        break
      }
      case "notified": {
        if (event.writer !== QUEUE_RUN_WRITER) {
          throw new Error(`${ref}: notified event ${event.id} needs writer ${QUEUE_RUN_WRITER}`)
        }
        if (issueEffect !== undefined) {
          if (event.links.length !== 1 || event.links[0] !== issueEffect.mergedEvent) {
            throw new Error(`${ref}: issue effect ${event.id} must keep its merged event ${issueEffect.mergedEvent}`)
          }
          if (issueEffects[issueEffect.providerId] !== undefined) {
            throw new Error(`${ref}: duplicate issue effect ${issueEffect.providerId}`)
          }
          issueEffects[issueEffect.providerId] = { id: event.id, effect: issueEffect }
          break
        }
        const forEvent = requiredProp(event, EVENT_TRAILERS.for)
        const to = requiredProp(event, EVENT_TRAILERS.to)
        const key = requiredProp(event, EVENT_TRAILERS.key)
        const result = requiredProp(event, EVENT_TRAILERS.result)
        if (!Object.values(observed).some(({ id }) => id === forEvent)) {
          throw new Error(`${ref}: notified event ${event.id} has no observed For: ${forEvent}`)
        }
        if (key !== `${forEvent}:${to}`) throw new Error(`${ref}: notified event ${event.id} has invalid Key:`)
        if (result !== "delivered" && result !== "refused" && result !== "failed") {
          throw new Error(`${ref}: notified event ${event.id} has invalid Result:`)
        }
        if (notices[key] !== undefined) throw new Error(`${ref}: duplicate notified Key: ${key}`)
        const reason = prop(event, EVENT_TRAILERS.reason)
        if (result !== "delivered" && (reason === undefined || reason.trim() === "")) {
          throw new Error(`${ref}: notified event ${event.id} needs Reason:`)
        }
        notices[key] = { id: event.id, for: forEvent, to, result, ...(reason === undefined ? {} : { reason }) }
        break
      }
      default:
        throw new QueueEventShapeUnreadable(`${ref}: unknown queue event ${event.type} at ${event.id}`, {
          ref,
          eventId: event.id,
          eventType: event.type,
        })
    }
    previous = event.id
  }
  if (previous === undefined) throw new Error(`missing event queue tip ${ref} in ${repo}`)
  if (declaration === undefined) throw new Error(`${ref}: missing declaration commit`)
  return {
    created: first.id,
    declaration,
    tip: previous,
    observed,
    issueEffects,
    notices,
    ...(pause === undefined ? {} : { pause }),
    ...(opsCutover === undefined ? {} : { opsCutover }),
    ...(ops === undefined ? {} : { ops }),
    ...(notifyFloors === undefined ? {} : { notifyFloors }),
  }
}

/** A notify entry's name, as the declaration spells it: no whitespace and no `:`, which the `Key:` trailer separates on. */
const NOTIFIER_NAME = /^[^\s:]+$/u

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Decode one `notify-floors` snapshot. Malformed JSON, an unreadable name,
 * a non-round-tripping instant or a bad tie set raises `QueueEventShapeUnreadable`
 * — never a silent empty floor (27198).
 */
function readNotifyFloorsEvent(event: QueueEventShape, ref: string): NonNullable<EventQueueProjection["notifyFloors"]> {
  function unreadable(message: string, cause?: unknown): never {
    throw new QueueEventShapeUnreadable(`${ref}: notify-floors event ${event.id} ${message}`, {
      ref,
      eventId: event.id,
      eventType: event.type,
      ...(cause === undefined ? {} : { cause }),
    })
  }
  const raw = requiredProp(event, EVENT_TRAILERS.floors)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (cause) {
    unreadable("has unreadable Floors: JSON", cause)
  }
  if (!isJsonRecord(parsed)) unreadable("Floors: must be a JSON object of per-entry floors")
  // A null-prototype record so a notify name that happens to be `__proto__`
  // is an ordinary own key, never a silent prototype change that drops it.
  const floors = Object.create(null) as Record<string, NotifyFloor>
  for (const [name, value] of Object.entries(parsed)) {
    if (!NOTIFIER_NAME.test(name)) unreadable(`Floors: names an unreadable notify entry ${JSON.stringify(name)}`)
    if (!isJsonRecord(value)) unreadable(`Floors: entry ${name} must be an object`)
    const { notBefore, present } = value
    if (typeof notBefore !== "string") {
      unreadable(`Floors: entry ${name} needs notBefore as a round-tripping ISO instant`)
    }
    const instant = new Date(notBefore)
    if (Number.isNaN(instant.getTime()) || instant.toISOString() !== notBefore) {
      unreadable(`Floors: entry ${name} needs notBefore as a round-tripping ISO instant`)
    }
    if (!Array.isArray(present) || present.some((id) => typeof id !== "string" || !COMMIT_OID.test(id))) {
      unreadable(`Floors: entry ${name} needs present as a list of canonical ending ids`)
    }
    const endingIds = present as string[]
    if (new Set(endingIds).size !== endingIds.length) {
      unreadable(`Floors: entry ${name} repeats an ending id in present`)
    }
    floors[name] = { notBefore: instant, present: new Set(endingIds) }
  }
  return floors
}

/** One deterministic encoding for a snapshot, so a replayed write is byte-identical and dedups. */
export function encodeNotifyFloors(
  floors: Readonly<Record<string, Readonly<{ notBefore: Date; present: readonly string[] | ReadonlySet<string> }>>>,
): string {
  const ordered = Object.create(null) as Record<string, { notBefore: string; present: readonly string[] }>
  for (const name of Object.keys(floors).sort()) {
    const floor = floors[name]
    if (floor === undefined) continue
    ordered[name] = { notBefore: floor.notBefore.toISOString(), present: [...floor.present] }
  }
  return JSON.stringify(ordered)
}

function readOpsEvent(event: QueueEventShape, ref: string): OpsState {
  const values = event.props.filter(([name]) => name === "Ops").map(([, value]) => value)
  if (values.length !== 1) {
    throw new QueueEventShapeUnreadable(
      `${ref}: ${event.type} event ${event.id} needs exactly one complete Ops: snapshot`,
      { ref, eventId: event.id, eventType: event.type },
    )
  }
  try {
    return decodeOps(values[0] ?? "", event.id, `${ref}: ${event.type} event ${event.id}`)
  } catch (error) {
    if (error instanceof Error && error.message.includes("unknown Ops: version")) {
      throw new QueueEventShapeUnreadable(error.message, {
        ref,
        eventId: event.id,
        eventType: event.type,
        cause: error,
      })
    }
    throw error
  }
}

function validateOverrideEvent(event: QueueEventShape, before: OpsState, after: OpsState, ref: string): void {
  const check = requiredProp(event, EVENT_TRAILERS.check)
  const reason = requiredProp(event, EVENT_TRAILERS.reason)
  if (event.writer === null) throw new Error(`${ref}: ${event.type} event ${event.id} needs writer`)
  if (encodeOps({ ...before, overrides: [] }) !== encodeOps({ ...after, overrides: [] })) {
    throw new Error(`${ref}: ${event.type} event ${event.id} changed the pause`)
  }
  const old = before.overrides.find((entry) => entry.check === check)
  const now = after.overrides.find((entry) => entry.check === check)
  const others = (entries: readonly OverrideEntry[]) =>
    encodeOps({ overrides: entries.filter((entry) => entry.check !== check) })
  if (others(before.overrides) !== others(after.overrides)) {
    throw new Error(`${ref}: ${event.type} event ${event.id} changed another check`)
  }
  if (event.type === "override-clear") {
    if (old === undefined || now !== undefined) {
      throw new Error(`${ref}: ${event.type} event ${event.id} has no check to clear`)
    }
    return
  }
  if (event.type === "override-set" && old !== undefined) {
    throw new Error(`${ref}: override-set event ${event.id} replaces a standing entry`)
  }
  if (event.type === "override-replaced" && old === undefined) {
    throw new Error(`${ref}: override-replaced event ${event.id} has no standing entry`)
  }
  if (
    now === undefined ||
    now.record !== event.id ||
    now.state !== "active" ||
    now.by !== event.writer ||
    now.reason !== reason ||
    now.setAt.toISOString() !== requiredProp(event, EVENT_TRAILERS.time) ||
    now.until.toISOString() !== requiredProp(event, "Until")
  ) {
    throw new Error(`${ref}: ${event.type} event ${event.id} has an inconsistent Ops: snapshot`)
  }
}

const formatCache = new Map<string, "event">()

/** Reset the process-wide queue format cache (for tests). */
export function resetQueueFormatCache(): void {
  formatCache.clear()
}

export type QueueFormat = "event" | "legacy" | "empty"

/** One advertisement selects the format. An event queue with no changes is empty. Cached once per process. Empty is never cached. */
export async function queueFormat(
  store: QueueReadStore,
  queue: string,
  options: Readonly<{ fetched?: ReadonlyMap<string, Oid> }> = {},
): Promise<QueueFormat> {
  const key = `${store.repo}#${store.remote ?? ""}#${queue}`
  const cached = formatCache.get(key)
  if (cached !== undefined) return cached
  // 28867 B1 (@cto 0d28de34): a caller that just fetched the queue ref by name feeds it to this one classifier. An
  // absent queue ref still lists the prefix: only that listing tells an empty queue from a legacy one.
  const fetchedTip = options.fetched?.get(queueRef(queue))
  const refs =
    fetchedTip === undefined ? await listRefs(queueRefPrefix(queue), store) : new Map([[queueRef(queue), fetchedTip]])
  if (refs.size === 0) return "empty"
  if (refs.has(queueRef(queue))) {
    formatCache.set(key, "event")
    return "event"
  }
  const names = [...refs.keys()]
  const where = `${store.remote ?? store.repo}#${queue}`
  if (names.every((ref) => classifyQueueRef(queue, ref) === "change")) return "legacy"
  throw new Error(
    `${where} has unexpected refs under ${queueRefPrefix(queue)}: ${names.join(", ")}; expected ${queueRef(queue)} or an empty listing`,
  )
}

/**
 * Read one existing branch chain; a missing selected chain is a data error. A caller that already read the
 * queue once for a whole pass passes it as `knownQueue`, so the full queue-chain read does not run once per
 * branch: a post-merge cleanup pass over 197 merged branches spent 11 minutes projecting the queue before its
 * first environment close (hh 41966).
 */
export async function readStatus(
  store: QueueLocation,
  queue: string,
  branch: string,
  options: Readonly<{ knownQueue?: EventQueue }> = {},
): Promise<EventChange> {
  if (options.knownQueue === undefined) await readEventQueue(store, queue)
  const ref = changesRef(queue, branch)
  const { history } = await readBranchHistory(store, queue, branch)
  if (history === undefined) throw new Error(`missing event chain ${ref} in ${store.repo}`)
  return history.state
}

/** Toggle one open change's attributed ignore overlay under its selected chain tip. */
export async function setBranchIgnored(store: QueueLocation, request: SetBranchIgnoredRequest): Promise<void> {
  const { queue, branch, by } = request
  if (request.ignored !== true && request.ignored !== false) {
    throw new TypeError(`yrd-ignore-event-malformed: ${branch}: ignored must be true or false`)
  }
  if (typeof by !== "string" || by.trim() === "") {
    throw new TypeError(`yrd-ignore-event-malformed: ${branch}: By: must name the actor`)
  }
  if (request.ignored) {
    if (typeof request.reason !== "string" || request.reason.trim() === "") {
      throw new TypeError(`yrd-ignore-reason-required: ${branch}: ignoring an open change requires --reason <text>`)
    }
  } else if ("reason" in request) {
    throw new TypeError(`yrd-ignore-reason-conflict: ${branch}: unignore does not accept --reason`)
  }
  const ref = changesRef(queue, branch)
  const queueTip = (await readEventQueue(store, queue)).tip
  const chain = await openEvents({ ...store, ref, writer: by })
  const selectedTip = await chain.head()
  if (selectedTip === null) {
    throw new Error(`yrd-ignore-change-missing: ${branch}: ${ref} is absent in ${store.repo}; submit the branch first`)
  }
  const state = project(await readEventChain(chain), ref, store.repo)
  if (!isOpen(state.status)) {
    throw new Error(
      `yrd-ignore-change-ended: ${branch}: change ended ${state.status} at ${state.ending?.id ?? selectedTip}; only an open change can be ignored`,
    )
  }
  if (state.status === "merging") {
    throw new Error(
      `yrd-ignore-change-landing: ${branch}: the change is landing; retry after it settles as merged, failed or stuck`,
    )
  }
  if ((state.ignored !== undefined) === request.ignored) {
    throw new Error(
      `yrd-ignore-state-unchanged: ${branch}: change is already ${request.ignored ? "ignored" : "not ignored"} at ${selectedTip}`,
    )
  }
  const type = request.ignored ? "ignored" : "unignored"
  const input = changeInput(type, {
    queueTip,
    at: new Date(),
    by,
    ...(request.ignored ? { reason: request.reason } : {}),
  })
  evolve(state, pending(input))
  const result = await chain.append([input], { expect: selectedTip })
  if (result.events.length !== 1 || result.events[0]?.type !== type) {
    throw new Error(`${ref} in ${store.repo}: ${type} event was not written`)
  }
}

/** Read the history selected by a table row; refuse a changed tip instead of showing another snapshot. */
export async function readChangeEvents(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
): Promise<readonly Event[]> {
  return (await readSelectedHistory(store, queue, branch, selectedTip)).events
}

/** Keep a selected snapshot's custody ref with its events for exact-lease writes. */
async function readSelectedHistory(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
): Promise<Readonly<{ ref: string; events: readonly Event[] }>> {
  const { ref, history } = await readBranchHistory(store, queue, branch)
  if (history === undefined) throw new Error(`missing event chain for ${queue}/${branch} in ${store.repo}`)
  const { events, state } = history
  if (state.tip !== selectedTip) {
    throw new Conflict(`${ref} moved after the selected reading: expected ${selectedTip}, read ${state.tip}`, {
      refs: [ref],
    })
  }
  return { ref, events }
}

/** Write one run decision against the row it judged; a rival tip discards that judgement. */
export type ChangeWrite = Readonly<{
  type: Exclude<ChangeEventType, "opened">
  at: Date
  commit?: string
  issue?: string
  reason?: string
  title?: string
  content?: string
  checks?: readonly EventCheck[]
  base?: string
  config?: string
  retry?: Readonly<{ retried: 1; reason?: string }>
  deferred?: DeferredWrite
  notice?: NoticeWrite
  issueEffect?: never
  run?: string
  writer?: string
  landedGitlinks?: readonly CommitGitlink[]
  /** #27363: the admitted `admission-warning` kinds; every other event refuses it. */
  warningKind?: "policy-warning" | "reverted-paths"
  /** A target or branch ref moved in the same CAS publish as this event. */
  also?: readonly AlsoRef[]
  /** Stage dependent refs after the change event has its exact oid, before one atomic publish. */
  prepareAlso?: (event: Oid) => Promise<readonly AlsoRef[]>
}>

export async function appendChangeEvent(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  write: ChangeWrite,
  onPrepared?: (oid: Oid, runNumber?: number) => void,
  held?: RoundChains,
): Promise<string> {
  assertChangeWriter(queue, write)
  return (await appendHeld(held, store, queue, branch, selectedTip, write, onPrepared)).event
}

/**
 * #42228 (queue 30 s phase 0(g2), the 2B plan @cto GO bb68d2c8): append consecutive events to one change chain as
 * ONE leased push, judged in order against the chain before anything is staged. The round writes verifying and
 * checking this way; each later write is a plain event (no `also`, no `prepareAlso`, not `stuck`, the same
 * writer). Returns the written ids in order; `onPrepared` gets the head (the last one) and all of them.
 */
export async function appendChangeEvents(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  writes: readonly [ChangeWrite, ...ChangeWrite[]],
  onPrepared?: PreparedEvents,
  held?: RoundChains,
): Promise<readonly string[]> {
  const [write, ...then] = writes
  for (const one of writes) assertChangeWriter(queue, one)
  return (await appendHeld(held, store, queue, branch, selectedTip, write, onPrepared, undefined, then)).events
}

/** #42228: the numbered form of appendChangeEvents, for a pair that is the round's first append. */
export async function appendNumberedChangeEvents(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  writes: readonly [ChangeWrite, ...ChangeWrite[]],
  identity: RunIndexIdentity,
  onPrepared?: PreparedEvents,
  held?: RoundChains,
): Promise<Readonly<{ events: readonly string[]; number: number }>> {
  const [write, ...then] = writes
  for (const one of writes) assertChangeWriter(queue, one)
  const result = await appendHeld(held, store, queue, branch, selectedTip, write, onPrepared, identity, then)
  if (result.number === undefined) throw new Error(`${runIndexRef(queue)}: numbered publication returned no run number`)
  return { events: result.events, number: result.number }
}

/** Called once the events are staged, before the push: the head, its run number when numbered, and every staged id. */
export type PreparedEvents = (oid: Oid, runNumber?: number, events?: readonly Oid[]) => void

/**
 * What one round already holds of the chains it writes (41283 slice 2B): the queue tip it read, and each change chain
 * as its own last append left it. An append whose selected tip is the held chain's last event stages on that
 * reading and goes out as its one leased push, with no queue read and no chain fetch before it. The lease is the
 * fence: a foreign event on the chain refuses the push, the held chain is dropped, and the refusal is the same
 * `Conflict` a fresh reading gives. `Queue:` on these events names a tip of the queue chain and nothing reads it
 * as the newest one; a `stuck` event, whose `Queue:` IS leased, always reads the queue afresh.
 */
export type RoundChains = Readonly<{
  queueTip: () => Oid | undefined
  chains: Map<string, HeldChain>
  /**
   * #42942 (8de2c40b part 2): the run-index tip the round's opening queue read fetched beside the queue tip. A numbered
   * append on a held chain stages on it and leases the index ref AND the queue ref at the tips the round read, so it
   * makes no read of its own; a moved ref of either kind refuses and the append retries on a fresh read.
   */
  runIndexTip?: () => Oid | undefined
}>
export type HeldChain = Readonly<{ ref: string; events: readonly Event[] }>

async function appendHeld(
  held: RoundChains | undefined,
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  write: ChangeWrite,
  onPrepared?: PreparedEvents,
  numbered?: RunIndexIdentity,
  then: readonly ChangeWrite[] = [],
): Promise<Readonly<{ event: string; events: readonly string[]; number?: number }>> {
  if (held === undefined) {
    return appendDecision(store, queue, branch, selectedTip, write, onPrepared, numbered, undefined, undefined, then)
  }
  const chain = held.chains.get(branch)
  const queueTip = held.queueTip()
  // `stuck` leases the queue ref itself, so it reads it. A numbered append keeps the held chain and still reads the
  // queue with the run index (appendDecision); only the chain read goes (#41355, @cto 8de2c40b).
  const indexTip = numbered === undefined ? undefined : held.runIndexTip?.()
  const kept =
    chain !== undefined && queueTip !== undefined && chain.events.at(-1)?.id === selectedTip && write.type !== "stuck"
      ? { ...chain, queueTip, ...(indexTip === undefined ? {} : { indexTip }) }
      : undefined
  try {
    const written = await appendDecision(
      store,
      queue,
      branch,
      selectedTip,
      write,
      onPrepared,
      numbered,
      undefined,
      kept,
      then,
    )
    held.chains.set(branch, written.chain)
    return written
  } catch (error) {
    held.chains.delete(branch)
    // The lease refused a held reading: say it as the fresh reading does, naming the ref and the tip it moved to.
    if (kept !== undefined && error instanceof Conflict) await readSelectedHistory(store, queue, branch, selectedTip)
    throw error
  }
}

function assertChangeWriter(queue: string, write: ChangeWrite): void {
  if (write.issueEffect !== undefined) {
    throw new TypeError(
      `branch issue-effect authoring is retired; use writeQueueEvent on ${queueRef(queue)} with writer yrd-run`,
    )
  }
  if (write.writer === QUEUE_RUN_WRITER) {
    throw new TypeError(`${QUEUE_RUN_WRITER} writer is reserved for an atomic published merge`)
  }
}

/** Allocate a run number in the same leased push as this round's first change event. */
export async function appendNumberedChangeEvent(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  write: ChangeWrite,
  identity: RunIndexIdentity,
  onPrepared?: (oid: Oid, runNumber?: number) => void,
  held?: RoundChains,
): Promise<Readonly<{ event: string; number: number }>> {
  assertChangeWriter(queue, write)
  const result = await appendHeld(held, store, queue, branch, selectedTip, write, onPrepared, identity)
  if (result.number === undefined) throw new Error(`${runIndexRef(queue)}: numbered publication returned no run number`)
  return { event: result.event, number: result.number }
}

/** The sole event append that attributes a merge to this queue run; both refs are leased. */
export async function appendPublishedMerge(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  request: Readonly<{
    at: Date
    commit: Oid
    targetExpect: Oid
    queueTip: Oid
    reason?: string
    run?: string
    /** Prepared legacy pause/override fences while those refs remain authoritative. */
    opsFences?: readonly AlsoRef[]
  }>,
  onPrepared?: (oid: Oid, runNumber?: number) => void,
): Promise<string> {
  return (await publishedMergeDecision(store, queue, branch, selectedTip, request, onPrepared)).event
}

/** Allocate a number when a merge is the round's first durable publication. */
export async function appendNumberedPublishedMerge(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  request: Parameters<typeof appendPublishedMerge>[4],
  identity: RunIndexIdentity,
  onPrepared?: (oid: Oid, runNumber?: number) => void,
): Promise<Readonly<{ event: string; number: number }>> {
  const result = await publishedMergeDecision(store, queue, branch, selectedTip, request, onPrepared, identity)
  if (result.number === undefined) throw new Error(`${runIndexRef(queue)}: numbered merge returned no run number`)
  return { event: result.event, number: result.number }
}

/**
 * The queue events written above `from` up to and including `to`, oldest first, read from the local copy of the
 * queue ref a fresh ops read just fetched. Undefined when `from` is not among the newest `limit` events at `to`
 * (the ref was rewritten, or more moved than a caller should weigh): the caller treats that as an unknown mover.
 */
export async function queueEventsAbove(
  store: QueueReadStore,
  queue: string,
  from: Oid,
  to: Oid,
  limit = 32,
): Promise<readonly Event[] | undefined> {
  const events = await readEventChain(await openEvents({ ...store, ref: queueRef(queue) }), to, limit)
  const at = events.findIndex((event) => event.id === from)
  return at < 0 ? undefined : events.slice(at + 1)
}

/** Internal round publisher. Its prepared result identifies the queue fence in the same atomic write. */
export async function publishedMergeDecision(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  request: Parameters<typeof appendPublishedMerge>[4],
  onPrepared?: (oid: Oid, runNumber: number | undefined, queueTip: Oid) => void,
  numbered?: RunIndexIdentity,
): Promise<Readonly<{ event: string; number?: number; queueTip: Oid; chain: HeldChain }>> {
  if (request.commit === request.targetExpect) {
    throw new TypeError(`published merge needs the target to move from ${request.targetExpect}`)
  }
  const selectedQueue = await readMergeFence(store, queue, request.queueTip, request.opsFences)
  const git = gitIn(store.repo, undefined, store.selection)
  let queueTip = request.queueTip
  const written = await appendDecision(
    store,
    queue,
    branch,
    selectedTip,
    {
      ...(await mergeWrite(store, git, request)),
      also: [
        { ref: `refs/heads/${queue}`, expect: request.targetExpect, oid: request.commit },
        ...(request.opsFences ?? []),
      ],
      prepareAlso: async (merged) => {
        queueTip = await stageMergeFences(store, queue, selectedQueue, [{ branch, merged, ...request }])
        return [{ ref: queueRef(queue), expect: request.queueTip, oid: queueTip }]
      },
    },
    (oid, runNumber) => onPrepared?.(oid, runNumber, queueTip),
    numbered,
  )
  return { ...written, queueTip }
}

type BatchMember = Readonly<{
  branch: string
  head: Oid
  candidate: Oid
  checkedTip: Oid
  checks: readonly EventCheck[]
  config: string
}>

/** Publish the checked final tip and each member's complete decision in one leased push. */
export async function publishedBatchDecision(
  store: QueueLocation,
  queue: string,
  members: readonly BatchMember[],
  request: Readonly<{
    at: Date
    targetExpect: Oid
    checkedTip: Oid
    queueTip: Oid
    run: string
    reason: string
    opsFences?: readonly RefUpdate[]
  }>,
  onPrepared?: (publication: Readonly<{ events: readonly Oid[]; queueTip: Oid }>) => void,
): Promise<Readonly<{ events: readonly Oid[]; queueTip: Oid }>> {
  const publish = store.backend.publish
  if (publish === undefined) throw new Error(`${queueRef(queue)}: Gitomic backend lacks atomic publication`)
  if (members.length < 2 || members.at(-1)?.candidate !== request.checkedTip) {
    throw new Error(`${queueRef(queue)}: the batch must end at its checked tip ${request.checkedTip}`)
  }
  const selected = await readMergeFence(store, queue, request.queueTip, request.opsFences)
  const git = gitIn(store.repo, undefined, store.selection)
  const updates: RefUpdate[] = [...(request.opsFences ?? [])]
  const merges: { branch: string; merged: Oid; commit: Oid; at: Date }[] = []
  const { reason } = request
  let base = request.targetExpect
  for (const member of members) {
    const { branch, head, candidate, checkedTip, checks, config } = member
    const [parent, source] = (await git(["show", "-s", "--format=%P", candidate])).trim().split(/\s+/u)
    if (parent !== base || source !== head) {
      throw new Error(`${branch}: batch candidate ${candidate} does not merge ${head} onto ${base}`)
    }
    const { ref, events } = await readSelectedHistory(store, queue, branch, checkedTip)
    const state = events.reduce(evolve, initial)
    if (state.commit !== head) throw new Error(`${ref} at ${checkedTip}: expected submitted head ${head}`)
    const merging = changeWriteInput(selected.tip, {
      type: "merging",
      at: request.at,
      commit: candidate,
      base,
      config,
      checks,
      reason,
      run: request.run,
    })
    const merged = changeWriteInput(
      selected.tip,
      await mergeWrite(store, git, {
        at: request.at,
        commit: candidate,
        reason,
        run: request.run,
      }),
    )
    evolve(evolve(state, pending(merging)), pending(merged))
    const chain = await openEvents({ ...store, ref, writer: QUEUE_RUN_WRITER })
    const staged = await chain.stage([merging, merged], { expect: checkedTip })
    updates.push({ ref, expect: checkedTip, oid: staged.head })
    merges.push({ branch, merged: staged.head, commit: candidate, at: request.at })
    base = candidate
  }
  const queueTip = await stageMergeFences(store, queue, selected, merges)
  updates.push(
    { ref: queueRef(queue), expect: request.queueTip, oid: queueTip },
    { ref: `refs/heads/${queue}`, expect: request.targetExpect, oid: request.checkedTip },
  )
  const result = { events: merges.map(({ merged }) => merged), queueTip }
  onPrepared?.(result)
  await publish.call(store.backend, store.repo, updates, store.remote)
  return result
}

async function readMergeFence(
  store: QueueLocation,
  queue: string,
  expected: Oid,
  opsFences: readonly AlsoRef[] | undefined,
): Promise<Awaited<ReturnType<typeof readEventQueue>>> {
  const selectedQueue = await readEventQueue(store, queue)
  if (selectedQueue.tip !== expected) {
    throw new Conflict(
      `${queueRef(queue)} moved before published merge: expected ${expected}, read ${selectedQueue.tip}`,
      {
        refs: [queueRef(queue)],
      },
    )
  }
  if (selectedQueue.opsCutover !== undefined && opsFences?.length) {
    throw new Error(`${queueRef(queue)}: legacy ops fences supplied after ops-cutover`)
  }
  if (selectedQueue.opsCutover === undefined && opsFences === undefined) {
    throw new Error(`${queueRef(queue)}: published merge lacks legacy pause and override fences before ops-cutover`)
  }
  return selectedQueue
}

async function mergeWrite(
  store: QueueLocation,
  git: Git,
  request: Readonly<{ at: Date; commit: Oid; reason?: string; run?: string }>,
): Promise<ChangeWrite> {
  const landedGitlinks = (await readCommitSubmodules(seamProcess(git, store.repo), store.repo, request.commit)).map(
    ({ path, target }) => ({ path, target }),
  )
  return {
    type: "merged",
    at: request.at,
    commit: request.commit,
    landedGitlinks,
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    ...(request.run === undefined ? {} : { run: request.run }),
    writer: QUEUE_RUN_WRITER,
  }
}

async function stageMergeFences(
  store: QueueLocation,
  queue: string,
  selected: Awaited<ReturnType<typeof readEventQueue>>,
  merges: readonly Readonly<{ branch: string; merged: Oid; commit: Oid; at: Date }>[],
): Promise<Oid> {
  if (selected.opsCutover === undefined || selected.ops === undefined) return selected.tip
  const held = encodeOps(selected.ops)
  const events = await openEvents({ ...store, ref: queueRef(queue), writer: QUEUE_RUN_WRITER })
  let tip = selected.tip
  for (const { branch, merged, commit, at } of merges) {
    const staged = await events.stage(
      [
        {
          type: "merge-fenced",
          keeps: [merged],
          props: [
            [EVENT_TRAILERS.queue, tip],
            [EVENT_TRAILERS.time, at.toISOString()],
            [EVENT_TRAILERS.for, merged],
            [EVENT_TRAILERS.branch, branch],
            [EVENT_TRAILERS.commit, commit],
            ["Ops", held],
          ],
        },
      ],
      { expect: tip },
    )
    tip = staged.head
  }
  return tip
}

function changeWriteInput(queueTip: Oid, write: ChangeWrite): EventInput {
  return changeInput(write.type, {
    queueTip,
    at: write.at,
    ...(write.commit === undefined ? {} : { commit: write.commit }),
    ...(write.landedGitlinks === undefined ? {} : { landedGitlinks: write.landedGitlinks }),
    ...(write.issue === undefined ? {} : { issue: write.issue }),
    ...(write.reason === undefined ? {} : { reason: write.reason }),
    ...(write.title === undefined ? {} : { title: write.title }),
    ...(write.content === undefined ? {} : { content: write.content }),
    ...(write.checks === undefined ? {} : { checks: write.checks }),
    ...(write.base === undefined ? {} : { base: write.base }),
    ...(write.config === undefined ? {} : { config: write.config }),
    ...(write.retry === undefined ? {} : { retry: write.retry }),
    ...(write.warningKind === undefined ? {} : { warningKind: write.warningKind }),
    ...(write.deferred === undefined ? {} : { deferred: write.deferred }),
    ...(write.notice === undefined ? {} : { notice: write.notice }),
    ...(write.run === undefined ? {} : { run: write.run }),
  })
}

async function appendDecision(
  store: QueueLocation,
  queue: string,
  branch: string,
  selectedTip: string,
  write: ChangeWrite,
  onPrepared?: PreparedEvents,
  numbered?: RunIndexIdentity,
  retry?: Readonly<{ deadline: number; attempts: number; budgetMs: number }>,
  kept?: HeldChain & Readonly<{ queueTip: Oid; indexTip?: Oid }>,
  then: readonly ChangeWrite[] = [],
): Promise<Readonly<{ event: string; events: readonly string[]; number?: number; chain: HeldChain }>> {
  for (const later of then) {
    // #42228: a later write rides the first write's push and lease; it adds no ref and no fence of its own.
    if (
      later.type === "stuck" ||
      later.also !== undefined ||
      later.prepareAlso !== undefined ||
      later.writer !== write.writer
    ) {
      throw new TypeError(
        `${changesRef(queue, branch)}: a ${later.type} after ${write.type} in one push must be a plain event`,
      )
    }
  }
  // #42942 (8de2c40b part 2, @cto 728bafae): a numbered append on a held chain whose round fetched the run index at
  // open stages on the tips the round read and leases both refs at them; otherwise it reads the queue with the run
  // index afresh, as every numbered append did before. The index entry then records the queue tip the round read at
  // open: firstQueueTip is display only (runs show) and a verifying or checking Queue: is checked for format only.
  const heldIndex = numbered === undefined ? undefined : kept?.indexTip
  const indexRead = numbered === undefined || heldIndex !== undefined ? undefined : queueReadWithRunIndex(store, queue)
  const queueTip =
    kept !== undefined && indexRead === undefined
      ? kept.queueTip
      : (await readEventQueue(indexRead?.store ?? store, queue)).tip
  const { ref, events: history } = kept ?? (await readSelectedHistory(store, queue, branch, selectedTip))
  const first = decide(history, changeWriteInput(queueTip, write))
  if (first.length !== 1) {
    throw new Error(`${changesRef(queue, branch)}: a run decision wrote ${first.length} events`)
  }
  // #42228: judge each later write on the state the earlier ones leave; an illegal step throws before any staging.
  const laterInputs = then.map((later) => changeWriteInput(queueTip, later))
  for (const input of laterInputs) assertChangeEventType(input.type)
  if (laterInputs.length > 0) decidedState(history.reduce(evolve, initial), [...first, ...laterInputs])
  const planned = [...first, ...laterInputs]
  const writtenIds = (events: readonly Event[]): readonly string[] => {
    if (events.length !== planned.length) {
      throw new Error(`${ref} in ${store.repo}: ${planned.length} events planned, ${events.length} written`)
    }
    return events.map((event) => event.id)
  }
  // A stuck event's Queue: must still be the queue tip when it is published.
  // Otherwise a concurrent resume could appear after that tip but before stuck.
  const also =
    write.type === "stuck"
      ? [{ ref: queueRef(queue), expect: queueTip, oid: queueTip }, ...(write.also ?? [])]
      : write.also
  const chain = await openEvents({ ...store, ref, writer: write.writer ?? "yrd" })
  if (numbered !== undefined) {
    const indexRef = runIndexRef(queue)
    if (
      numbered.id === "" ||
      numbered.host === "" ||
      numbered.actor === "" ||
      Number.isNaN(Date.parse(numbered.startedAt))
    ) {
      throw new TypeError(`${indexRef}: run identity needs id, startedAt, host and actor`)
    }
    if (indexRead === undefined && heldIndex === undefined) {
      throw new Error(`${indexRef}: numbered queue read was absent`)
    }
    const indexTip = heldIndex ?? indexRead!.tip()
    const staged = await chain.stage(planned, { expect: selectedTip })
    const updates = [...(also ?? []), ...((await write.prepareAlso?.(staged.head)) ?? [])]
    // A held reading is fenced on the queue ref as well: a foreign queue append since the round's open refuses here
    // instead of going through unseen. A fresh reading leases only the index, as before.
    const fence =
      heldIndex === undefined || updates.some((update) => update.ref === queueRef(queue))
        ? []
        : [{ ref: queueRef(queue), expect: queueTip, oid: queueTip }]
    const index = await stageRunIndexEntry(store, queue, indexTip, numbered, queueTip, write.at)
    // The staged head AND the run number it consumed are one atomic push; a
    // caller probing a transport failure needs both (28793).
    onPrepared?.(
      staged.head,
      index.number,
      staged.events.map((event) => event.id),
    )
    try {
      await staged.publish({ also: [{ ref: indexRef, expect: indexTip, oid: index.next }, ...fence, ...updates] })
    } catch (error) {
      if (
        error instanceof Conflict &&
        error.refs.length > 0 &&
        error.refs.every((lost) => lost === indexRef || lost === queueRef(queue))
      ) {
        const budgetMs = retry?.budgetMs ?? store.retryBudgetMs ?? 30_000
        const deadline = retry?.deadline ?? Date.now() + budgetMs
        if (Date.now() >= deadline) throw new RetriesExhausted((retry?.attempts ?? 0) + 1, budgetMs, { cause: error })
        // The retry is the whole push: every write in `then` rides it too (#42228, @dev/5 c128bc61). The chain is
        // read afresh, as before: `kept` stays off the retry.
        return appendDecision(
          store,
          queue,
          branch,
          selectedTip,
          write,
          onPrepared,
          numbered,
          { deadline, attempts: (retry?.attempts ?? 0) + 1, budgetMs },
          undefined,
          then,
        )
      }
      throw error
    }
    const ids = writtenIds(staged.events)
    return { event: ids[0]!, events: ids, number: index.number, chain: { ref, events: [...history, ...staged.events] } }
  }
  // A transport error can arrive after the atomic push landed. The merge
  // publisher needs the exact event OID before that call so its remote read can
  // distinguish this attempt from another writer with identical trailers.
  const result =
    onPrepared === undefined && write.prepareAlso === undefined
      ? await chain.append(planned, { expect: selectedTip, ...(also === undefined ? {} : { also }) })
      : await (async () => {
          const staged = await chain.stage(planned, { expect: selectedTip })
          const prepared = await write.prepareAlso?.(staged.head)
          onPrepared?.(
            staged.head,
            undefined,
            staged.events.map((event) => event.id),
          )
          const updates = [...(also ?? []), ...(prepared ?? [])]
          return staged.publish(updates.length === 0 ? {} : { also: updates })
        })()
  const written = result.events.findLast((event) => event.type === write.type)?.id
  if (written === undefined) throw new Error(`${ref} in ${store.repo}: ${write.type} event was not written`)
  return {
    event: then.length === 0 ? written : writtenIds(result.events)[0]!,
    events: then.length === 0 ? [written] : writtenIds(result.events),
    chain: { ref, events: [...history, ...result.events] },
  }
}

/** End a branch and publish its disposition atomically: remote deletion, or the event that keeps a local tip. */
export async function drop(store: QueueLocation, request: DropRequest): Promise<Dropped> {
  try {
    return await dropBranch(store, request)
  } catch (cause) {
    if (request.local === undefined) throw cause
    throw new Error(
      `${request.branch}@${request.local.tip} at ${store.remote}: ${cause instanceof Error ? cause.message : String(cause)}; local refs kept`,
      { cause },
    )
  }
}

/** Judge an exact origin retirement without publishing custody or removing refs. */
export async function previewRetire(
  store: QueueLocation,
  request: DropRequest & Readonly<{ retire: Readonly<{ tip: string }> }>,
): Promise<DropPreview> {
  const judged = await judgeDropBranch(store, request, true)
  return { queue: request.queue, branch: request.branch, head: judged.head, dryRun: true }
}

/** A chain read back from the pushed store does not hold the event its writer wrote. */
export class ChainCustodyMismatch extends Error {}

/**
 * The last read before a kept commit's branch name goes: re-read the change chain from the pushed store and
 * require that its ref holds `event` and that the event keeps every commit in `keeps` as a Git parent.
 * Both the retained `--retire` path and local retirement call this one readback (30432, 30683).
 */
export async function readKeptCustody(
  store: QueueLocation,
  expected: Readonly<{ queue: string; branch: string; ref: string; event: string; keeps: readonly string[] }>,
): Promise<ChangeHistory> {
  const observed = await readBranchHistory(store, expected.queue, expected.branch)
  const keeping = observed.history?.events.find((event) => event.id === expected.event)
  const unkept = expected.keeps.filter((commit) => keeping?.links.includes(commit) !== true)
  if (observed.history === undefined || observed.ref !== expected.ref || keeping === undefined || unkept.length > 0) {
    throw new ChainCustodyMismatch(
      `${expected.branch} at ${store.remote}: expected ${expected.ref} to hold event ${expected.event} keeping ` +
        `${expected.keeps.join(", ")}; read ${observed.ref}@${observed.history?.state.tip ?? "absent"}` +
        (keeping === undefined ? ` without that event` : unkept.length > 0 ? ` with ${unkept.join(", ")} unkept` : ""),
    )
  }
  return observed.history
}

/** A retire tip is kept when it equals a link, or `isAncestor` says it is an ancestor of one. */
export async function keptLinkAdmits(git: Git, head: string, kept: readonly string[]): Promise<boolean> {
  if (kept.includes(head)) return true
  for (const link of kept) {
    if (await isAncestor(git, head, link)) return true
  }
  return false
}

/** Explicit local abandonment may retain a merged descendant without changing its ended history.
 * Requested-tip checks belong to the retirement callers; this checks only the merged-local exception.
 */
export async function acceptsMergedLocalRetirement(
  git: Git,
  input: Readonly<{
    local: boolean
    head: string
    change: Pick<EventChange, "status" | "commit"> | undefined
  }>,
): Promise<boolean> {
  if (!input.local || input.change?.status !== "merged" || input.change.commit === undefined) {
    return false
  }
  return isAncestor(git, input.change.commit, input.head)
}

async function dropBranch(store: QueueLocation, request: DropRequest): Promise<Dropped> {
  return (await judgeDropBranch(store, request)).apply()
}

async function judgeDropBranch(
  store: QueueLocation,
  request: DropRequest,
  dryRun = false,
): Promise<Readonly<{ head: string; apply: () => Promise<Dropped> }>> {
  const { queue, branch } = request
  const format = await queueFormat(store, queue)
  if (format === "legacy") {
    throw new Error(
      `${store.remote}#${queue} uses a legacy Record ref; expected ${queueRef(queue)}; this event reader cannot drop legacy changes`,
    )
  }
  if (format !== "event") {
    throw new Error(`drop needs an event queue at ${store.remote}#${queue}; expected ${queueRef(queue)}`)
  }
  const queueTip = (await readEventQueue(store, queue)).tip
  const { ref, history: selected } = await readBranchHistory(store, queue, branch)
  const chain = await openEvents({ ...store, ref, writer: request.by })
  const selectedTip = selected?.state.tip ?? null
  if (selected !== undefined && selectedTip === null) {
    throw new Error(`${ref} in ${store.repo}: selected history has no tip`)
  }
  const history = selected?.events ?? []
  const state = selected?.state ?? initial
  const branchRef = `refs/heads/${branch}`
  const local = request.local
  const retiringDraft = request.retire !== undefined && state.status === "draft" && state.ending === undefined
  let retirementTip = selectedTip
  let retainedEvent: string | undefined
  let main: Dropped["main"]
  const receiptEvent = async (head: string, held?: Dropped["main"]): Promise<string> => {
    if (retainedEvent !== undefined) return retainedEvent
    const exact = history.findLast((event) => event.links.includes(head))
    if (exact !== undefined) return exact.id
    if (held !== undefined && state.ending !== undefined) return state.ending.id
    const git = gitIn(store.repo, undefined, store.selection)
    for (const event of history.toReversed()) {
      if (await keptLinkAdmits(git, head, event.links)) return event.id
    }
    throw new ChainCustodyMismatch(`${branch}@${head}: no event on ${ref}@${selectedTip} keeps the admitted tip`)
  }
  if (request.retire !== undefined) {
    if (local !== undefined) throw new Error(`${branch}: choose origin retirement or local retirement`)
    if (!COMMIT_OID.test(request.retire.tip) || !request.note?.trim()) {
      throw new Error(
        `${branch}: drop --retire needs a full --tip and nonempty --reason; received --tip ${JSON.stringify(request.retire.tip)}`,
      )
    }
    if (!retiringDraft && (state.ending === undefined || isOpen(state.status) || selectedTip === null)) {
      throw new DropRetireRefused(`${branch}: drop --retire requires an already-ended change; found ${state.status}`)
    }
  }
  if (local !== undefined && !COMMIT_OID.test(local.tip)) {
    throw new TypeError(`local retirement ${branch}: expected a full commit oid, received ${JSON.stringify(local.tip)}`)
  }
  const advanced = local?.advanced
  // The owner's advanced drop follows a cancelled, merged or failed ending alike (30683, 30999, 37360).
  const advancedEnded =
    (state.status === "cancelled" && state.ending?.kind === "cancelled") ||
    (state.status === "merged" && state.ending?.kind === "merged") ||
    (state.status === "failed" && state.ending?.kind === "failed")
  if (
    advanced !== undefined &&
    (state.commit === undefined || state.commit === local?.tip || !advancedEnded || !request.note?.trim())
  ) {
    throw new Error(
      `${branch}: an advanced drop needs a cancelled, merged or failed change whose recorded commit differs from ${local?.tip}, and a nonempty --reason`,
    )
  }
  // A failed change advances only by descent or by a rebuild whose patches the target already holds: a rewritten
  // branch past it is a different change (37360, 30683 V1; 44388 proves a pure-residue rebuild).
  if (advanced !== undefined && state.status === "failed" && state.commit !== undefined && local !== undefined) {
    const git = gitIn(store.repo, undefined, store.selection)
    if (
      !(await isAncestor(git, state.commit, local.tip)) &&
      !(await patchEquivalentOffTarget(git, advanced.target.tip, local.tip))
    ) {
      throw new Error(
        `${branch}@${local.tip}: an advanced drop past a failed change needs its recorded commit ${state.commit} as an ancestor; this is a different change`,
      )
    }
  }
  const fetchRefs = store.backend.fetchRefs
  if (fetchRefs === undefined) throw new Error("Gitomic backend lacks fetchRefs for dropped branch commit")
  const mainRef = `refs/heads/${queue}`
  // A merged change's tip that fresh published main contains needs neither an event nor an
  // archive for custody (ADR-0018 amendment, line 69); its origin retirement leases main (30683).
  const publishedMainHolds = async (tip: string): Promise<Readonly<{ ref: string; tip: string }> | undefined> => {
    if (state.status !== "merged" || local !== undefined) return undefined
    const contains = store.backend.isAncestor
    if (contains === undefined) throw new Error(`${branch}: backend cannot read fresh published-main ancestry`)
    const target = (await fetchRefs(store.repo, mainRef, store.remote)).get(mainRef)
    if (target === undefined) throw new Error(`${branch}: published ${mainRef} is absent at ${store.remote}`)
    return (await contains(store.repo, tip, target)) ? { ref: mainRef, tip: target } : undefined
  }
  const head = local?.tip ?? (await fetchRefs(store.repo, branchRef, store.remote)).get(branchRef)
  // #44482: origin lacking the ref is not the whole answer. When the local repo still has the branch, name the
  // --local form and the tip it found, so the reader is never left guessing the working command.
  const localOnlyTip =
    head === undefined && local === undefined ? (await listRefs(branchRef, store)).get(branchRef) : undefined
  const localOnlyHint =
    localOnlyTip === undefined
      ? ""
      : `; local ${branchRef} is at ${localOnlyTip}, so retry with --local --tip ${localOnlyTip} --issue <id> --reason <why> --submitter <seat>`
  if (request.retire !== undefined && head !== request.retire.tip) {
    const wanted = request.retire.tip
    if (head === undefined && state.ending !== undefined && (await listRefs(ref, store)).get(ref) === selectedTip) {
      const held = await publishedMainHolds(wanted)
      // A rerun after the branch went: an event on the unchanged chain keeps the exact tip (30683).
      if (held !== undefined || history.some((event) => event.links.includes(wanted))) {
        // A branch retired before 31457 kept its tracking ref; the rerun removes it at the proven tip only.
        const event = await receiptEvent(wanted, held)
        return {
          head: wanted,
          apply: async () => {
            await dropTrackingRefs(store, request.trackingRepo, branch, wanted)
            return {
              queue,
              branch,
              head: wanted,
              ref,
              event,
              ...(held === undefined ? {} : { main: held }),
            }
          },
        }
      }
    }
    throw new Error(
      `${branchRef}: expected ${wanted} at ${store.remote}, found ${head ?? "absent"}; ` +
        `no event on ${ref}@${selectedTip ?? "absent"} keeps ${wanted}`,
    )
  }
  const protectDraft = async (): Promise<void> => {
    if (!retiringDraft || head === undefined) return
    const reasons = await request.protections?.(head, state.issue)
    if (reasons !== undefined && reasons.length > 0) throw new Error(`${branch}: kept: ${reasons.join("; ")}`)
  }
  if (retiringDraft) {
    await protectDraft()
    if (head === undefined) throw new Error(`${branch}: draft retirement lost its exact head`)
    const target = (await fetchRefs(store.repo, mainRef, store.remote)).get(mainRef)
    if (target === undefined) throw new Error(`${branch}: published ${mainRef} is absent at ${store.remote}`)
    const git = gitIn(store.repo, undefined, store.selection)
    if (!(await isAncestor(git, head, target)) && !(await mergeChangesNothing(git, target, head))) {
      throw new DropRetireRefused(
        `${branch}@${head}: merging into fresh ${mainRef}@${target} changes main; keep this draft or explicitly abandon its unmerged work with a reason`,
      )
    }
    main = { ref: mainRef, tip: target }
  }
  let mainCustody: Readonly<{ ref: string; tip: string }> | undefined
  let retainHead: { head: string; ending: NonNullable<EventChange["ending"]> } | undefined
  if (state.ending !== undefined && head !== undefined && selectedTip !== null) {
    const git = gitIn(store.repo, undefined, store.selection)
    const kept = history.flatMap((event) => event.links)
    mainCustody = await publishedMainHolds(head)
    const keptByLink = mainCustody !== undefined || (await keptLinkAdmits(git, head, kept))
    const merged = state.status === "merged" && state.ending.kind === "merged"
    if (
      !keptByLink &&
      advanced === undefined &&
      !(merged && request.retire !== undefined) &&
      !(await acceptsMergedLocalRetirement(git, { local: local !== undefined, head, change: state }))
    ) {
      const lastKept = kept.at(-1)
      throw new Error(
        `${branchRef} at ${head} on ${store.remote} has already ended ${state.ending.kind}; its last kept link is ${lastKept ?? "none"}. ` +
          `The branch is deletable when its head equals, or is an ancestor of, a kept link (kept-link retirement, 25671). ` +
          (state.status === "merged"
            ? `For explicit merged-head retirement, retry with --retire --tip ${head} --reason <why>; ` +
              `Yrd writes a retained event that keeps the head (30432, 30683).`
            : `This ${state.status} ending cannot retire an unkept head.`),
      )
    }
    // A local retirement ends with an event whose links include its exact tip; one already written is reused.
    const keeping = local === undefined ? undefined : history.findLast((event) => event.links.includes(head))
    if (keeping !== undefined) {
      return { head, apply: () => Promise.resolve({ queue, branch, head, ref, event: keeping.id }) }
    }
    // A merged change's head that no link keeps, or a local tip, gets a retained event that keeps it (30432, 30683).
    if (merged && (!keptByLink || local !== undefined)) {
      const reasons = await request.protections?.(head, state.issue)
      if (reasons !== undefined && reasons.length > 0) throw new Error(`${branch}: kept: ${reasons.join("; ")}`)
      retainHead = { head, ending: state.ending }
    }
  }
  const alreadyDropped = state.status === "cancelled" && state.reason === "dropped"
  const retiringEnded = state.ending !== undefined && !alreadyDropped && state.status !== "merged"
  const note = request.note?.trim()
  const protections = request.protections
  if (dryRun && request.retire !== undefined) {
    if (!retiringDraft && (head === undefined || retirementTip === null || state.ending === undefined)) {
      throw new Error(`${branch}: terminal retirement lost its exact head or ending`)
    }
    if (head !== undefined) {
      const reasons = await protections?.(head, state.issue)
      if (reasons !== undefined && reasons.length > 0) throw new Error(`${branch}: kept: ${reasons.join("; ")}`)
      if (!retiringDraft && retainHead === undefined) await receiptEvent(head, mainCustody)
    }
  }
  if (head === undefined && !alreadyDropped && !retiringEnded) {
    const disposition = isOpen(state.status)
      ? "its open change must end cancelled (deleted) by the deleted-branch observer"
      : state.ending === undefined
        ? "there is no branch to drop"
        : `its change already ended ${state.ending.kind} at ${state.ending.id}; there is no branch to drop`
    throw new Error(
      `${branchRef} in ${store.repo}${store.remote === undefined ? "" : ` at ${store.remote}`} is absent; ${disposition}${localOnlyHint}`,
    )
  }
  const judgedHead = head ?? state.commit
  if (judgedHead === undefined) throw new Error(`${ref} in ${store.repo}: dropped change has no kept head`)
  return {
    head: judgedHead,
    apply: async () => {
      if (retainHead !== undefined) {
        const admitted = retainHead
        const head = admitted.head
        const input = changeInput("retained", {
          queueTip,
          at: new Date(),
          commit: head,
          by: request.by,
          reason: request.note,
          title: `retained ${branch}`,
        })
        const retained = await chain.append(decide(history, input), { expect: selectedTip })
        const written = retained.events.findLast((event) => event.type === "retained")?.id
        if (written === undefined) throw new Error(`${ref} in ${store.repo}: retained event was not written`)
        const observed = await readKeptCustody(store, { queue, branch, ref, event: written, keeps: [head] })
        const event = observed.events.at(-1)
        if (
          observed.state.tip !== written ||
          event?.type !== "retained" ||
          keptCommit(event) !== head ||
          observed.state.status !== "merged" ||
          observed.state.ending?.kind !== "merged" ||
          observed.state.ending.id !== admitted.ending.id ||
          observed.state.endedAt?.getTime() !== state.endedAt?.getTime()
        ) {
          throw new Error(
            `${branch}@${head} at ${store.remote}: retained custody did not read back at ${ref}@${written}; ` +
              `observed ${observed.state.tip ?? "absent"} with ending ${observed.state.ending?.id ?? "absent"}; ` +
              `branch removal was not attempted; inspect the retained history before retrying`,
          )
        }
        if (local !== undefined) return { queue, branch, head, ref, event: written }
        retirementTip = written
        retainedEvent = written
      }
      // Every caller retires the observed head, so mainCustody is that head's: published main's
      // custody leases main; any other ended head is kept by an event on its chain (30683).
      const retire = async (eventTip: string, keptHead: string): Promise<Pick<Dropped, "main">> => {
        if (mainCustody !== undefined && keptHead !== head) {
          throw new Error(`${branch}: published-main custody was proven for ${head}, not ${keptHead}`)
        }
        await retireOriginBranch(store, {
          branch,
          head: keptHead,
          authority:
            mainCustody === undefined
              ? { kind: "event", ref, tip: eventTip }
              : { kind: "published-main", ...mainCustody },
          protections: protections === undefined ? undefined : () => protections(keptHead, state.issue),
          ...(request.trackingRepo === undefined ? {} : { trackingRepo: request.trackingRepo }),
        })
        await deleteCandidateRefsForShas(gitIn(store.repo, undefined, store.selection), store.repo, store.remote, [
          keptHead,
        ])
        return mainCustody === undefined ? {} : { main: mainCustody }
      }
      if (request.retire !== undefined && !retiringDraft) {
        if (head === undefined || retirementTip === null || state.ending === undefined) {
          throw new Error(`${branch}: terminal retirement lost its exact head or ending`)
        }
        return {
          queue,
          branch,
          head,
          ref,
          event: await receiptEvent(head, mainCustody),
          ...(await retire(retirementTip, head)),
        }
      }
      if (retiringEnded && !note) {
        throw new Error(`${ref} in ${store.repo}: dropping an ended change requires --reason`)
      }
      if (head === undefined) {
        if (alreadyDropped && state.ending !== undefined) {
          const ending = history.findLast((event) => event.id === state.ending?.id)
          if (ending === undefined) {
            throw new Error(`${ref} in ${store.repo}: missing dropped ending ${state.ending.id}`)
          }
          return { queue, branch, ref, event: ending.id, head: keptCommit(ending) }
        }
        if (!retiringEnded) {
          const disposition = isOpen(state.status)
            ? `its open change must end cancelled (deleted) by the deleted-branch observer`
            : state.ending === undefined
              ? `there is no branch to drop`
              : `its change already ended ${state.ending.kind} at ${state.ending.id}; there is no branch to drop`
          throw new Error(
            `${branchRef} in ${store.repo}${store.remote === undefined ? "" : ` at ${store.remote}`} is absent; ${disposition}${localOnlyHint}`,
          )
        }
      }
      // A local retirement reaching here writes a dropped event that keeps its exact tip.
      if (state.ending !== undefined && !retiringEnded && local === undefined) {
        if (head === undefined) throw new Error(`${branchRef} in ${store.repo}: ended branch is absent`)
        if (selectedTip === null) throw new Error(`${ref} in ${store.repo}: ended change has no chain tip`)
        if (store.backend.publish === undefined) {
          throw new Error("Gitomic backend lacks publish for dropped branch deletion")
        }
        return {
          queue,
          branch,
          head,
          ref,
          event: await receiptEvent(head, mainCustody),
          ...(await retire(selectedTip, head)),
        }
      }
      const at = new Date()
      // An advanced drop's Commit: stays the recorded commit; its Tip: is the head it also keeps (30683).
      const keptHead = advanced !== undefined || (retiringEnded && local === undefined) ? state.commit : head
      if (keptHead === undefined) throw new Error(`${ref} in ${store.repo}: dropped change has no kept head`)
      const input = changeInput("cancelled", {
        queueTip,
        at,
        commit: keptHead,
        reason: "dropped",
        by: request.by,
        ...(request.recipient === undefined ? {} : { recipient: request.recipient }),
        title: `dropped ${branch}`,
        ...(note === undefined ? {} : { content: note }),
        ...(advanced === undefined || head === undefined ? {} : { advanced: { ...advanced, tip: head } }),
      })
      const planned =
        selectedTip === null
          ? [
              changeInput("opened", {
                queueTip,
                at,
                commit: keptHead,
                by: request.by,
                ...(request.issue === undefined ? {} : { issue: request.issue }),
              }),
              input,
            ]
          : decide(history, input)
      await protectDraft()
      const result = await chain.append(planned, {
        expect: selectedTip,
        // The event keeps H, so this branch delete only removes its name; a local retirement leaves origin's branch.
        ...(head === undefined || local !== undefined
          ? {}
          : {
              also: [
                ...(main === undefined ? [] : [{ ref: main.ref, expect: main.tip, oid: main.tip }]),
                { ref: branchRef, expect: head, oid: retiringEnded ? head : null },
              ],
            }),
      })
      const written = result.events.findLast((event) => event.type === "cancelled")?.id
      if (written === undefined) throw new Error(`${ref} in ${store.repo}: dropped event was not written`)
      if (local !== undefined) return { queue, branch, ref, event: written, head: local.tip }
      if (retiringEnded && head !== undefined) {
        return { queue, branch, ref, event: written, head: keptHead, ...(await retire(written, head)) }
      }
      if (head !== undefined) {
        // The append above leased and deleted origin's branch at head; its tracking ref goes too (31457).
        await dropTrackingRefs(store, request.trackingRepo, branch, head)
        await deleteCandidateRefsForShas(gitIn(store.repo, undefined, store.selection), store.repo, store.remote, [
          head,
        ])
      }
      return { queue, branch, ref, event: written, head: keptHead, ...(main === undefined ? {} : { main }) }
    },
  }
}

type ChangeHistory = Readonly<{ state: EventChange; events: readonly Event[] }>
type ArchiveCandidate = Readonly<{
  branch: string
  ref: string
  tip: string
  state: "merged" | "cancelled"
  ageMs: number
  endedAt: string
  coldRef: string
}>

/**
 * #42230 (@cto 29b0cf3a, 16606160): the most chains one queue round moves to the archive, in one publish. The largest
 * size that keeps the round's archive step well under a minute: on a scratch copy of hh-dev's queue refs (12-09) one
 * publish plus read-back took 2.5 s for 50, 17.5 s for 500 and 33.9 s for 1000 (about 34 ms a chain), and the live
 * remote adds about 19 s a publish (50 took 21.9 s live). At 50 the 11,000-chain backlog took ~17 h of rounds.
 * Back to 50 (@cto ac5ff821, b478fb93): live, 500 cost the round 76-95 s, not the predicted ~37 s, and the round does
 * not end until the archive does, so every merge waited on it. 50 costs 12-20 s. This stays the cap until the archive
 * runs only in rounds where nothing waits (#42230); the backlog then drains in those rounds.
 */
export const ROUND_ARCHIVE_CAP = 50

type ArchiveReadback = Readonly<{
  branch: string
  ref: string
  previousTip: string
  coldRef: string
  coldTip: string
  hotTip: null
  readAt: string
}>

/** The safe endings among hot histories at least `retentionMs` old, oldest first: what an archive pass may move. */
function selectArchiveCandidates(
  hot: Iterable<readonly [string, ChangeHistory | undefined]>,
  queue: string,
  policy: Readonly<{ at: Date; retentionMs: number; states: readonly ("merged" | "cancelled")[] }>,
): { candidates: ArchiveCandidate[]; examined: number; protected: number; recent: number } {
  const hotPrefix = `${queueRefPrefix(queue)}/changes/`
  const coldPrefix = archivedChangesPrefix(queue)
  const candidates: ArchiveCandidate[] = []
  let examined = 0,
    protectedCount = 0,
    recent = 0
  for (const [branch, history] of hot) {
    examined++
    const ref = `${hotPrefix}${branch}`
    if (history === undefined || history.state.tip === undefined) throw new Error(`${ref}: archive history has no tip`)
    const state = history.state
    if ((state.status !== "merged" && state.status !== "cancelled") || state.ignored !== undefined) {
      protectedCount++
      continue
    }
    if (!policy.states.includes(state.status)) continue
    if (state.endedAt === undefined) throw new Error(`${ref}: ended ${state.status} has no ending time`)
    const ageMs = policy.at.getTime() - state.endedAt.getTime()
    if (ageMs < policy.retentionMs) {
      recent++
      continue
    }
    candidates.push({
      branch,
      ref,
      tip: history.state.tip,
      state: state.status,
      ageMs,
      endedAt: state.endedAt.toISOString(),
      coldRef: `${coldPrefix}${branch}`,
    })
  }
  candidates.sort((a, b) => a.endedAt.localeCompare(b.endedAt) || a.ref.localeCompare(b.ref))
  return { candidates, examined, protected: protectedCount, recent }
}

/**
 * Move ended chains to the archive in ONE atomic publish: each cold chain created with its archived event, each hot
 * ref deleted at its read tip, and the queue ref leased at `queueTip`. Any moved ref refuses the whole batch.
 * Returns the cold heads published, in order.
 */
async function publishArchiveMoves(
  store: QueueLocation,
  queue: string,
  queueTip: string,
  moves: readonly Readonly<{ candidate: ArchiveCandidate; events: readonly Event[] }>[],
  request: Readonly<{ at: Date; by: string }>,
): Promise<string[]> {
  const publish = store.backend.publish
  if (publish === undefined) throw new TypeError(`${queue}: backend cannot publish atomic archive custody`)
  const heads: string[] = []
  const updates: RefUpdate[] = []
  for (const { candidate, events } of moves) {
    const input: EventInput = {
      type: "archived",
      props: [
        ["Queue", queueTip],
        ["Time", request.at.toISOString()],
        ["By", request.by],
        ["Archive-Ref", candidate.ref],
        ["Archive-Tip", candidate.tip],
        ["Archive-State", candidate.state],
        ["Archive-EndedAt", candidate.endedAt],
        ["Archive-AgeMs", String(candidate.ageMs)],
      ],
    }
    const chain = await openEvents({ ...store, ref: candidate.coldRef, writer: request.by })
    const staged = await chain.stage(decide(events, input), { expect: candidate.tip })
    heads.push(staged.head)
    updates.push(
      { ref: candidate.coldRef, expect: "0".repeat(staged.head.length), oid: staged.head },
      { ref: candidate.ref, expect: candidate.tip, oid: null },
    )
  }
  updates.push({ ref: queueRef(queue), expect: queueTip, oid: queueTip })
  await publish(store.repo, updates, store.remote)
  return heads
}

/**
 * An archive publish landed and its read-back then failed or disagreed (#42230 F3, @cto bd4b0837): the refs moved,
 * and the message names what moved. A round meeting it fails loud; a refusal before anything moved is another error.
 * Callers tell the two apart by this type, never by the message text, so rewording it cannot make the loud path quiet.
 */
export class ArchiveReadbackError extends Error {
  override readonly name = "ArchiveReadbackError"
}

/** Whether `error`, or any error in its cause chain, is an {@link ArchiveReadbackError}. */
export function isArchiveReadbackFailure(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 32; current = current.cause, depth += 1) {
    if (current instanceof ArchiveReadbackError) return true
  }
  return false
}

/** One listing proves every move of a batch: each cold ref at its published head, each hot ref gone. */
async function readBackArchiveMoves(
  store: QueueLocation,
  moves: readonly Readonly<{ candidate: ArchiveCandidate }>[],
  heads: readonly string[],
): Promise<ArchiveReadback[]> {
  const readRefs = store.backend.listRefs
  if (readRefs === undefined) throw new TypeError(`${store.repo}: backend cannot read back archive custody`)
  const named = moves.map(({ candidate }) => `${candidate.coldRef} and ${candidate.ref}`).join(", ")
  let observed: ReadonlyMap<string, string>
  try {
    observed = await readRefs(store.repo, "refs/", store.remote)
  } catch (cause) {
    throw new ArchiveReadbackError(
      `archive-custody-readback: ${named} at ${store.remote} could not be read (${String(cause)}); published ${heads.join(", ")}, previous ${moves.map(({ candidate }) => candidate.tip).join(", ")}; stop and page the queue owner`,
      { cause },
    )
  }
  const readAt = new Date().toISOString()
  return moves.map(({ candidate }, index) => {
    const head = heads[index]
    const coldTip = observed.get(candidate.coldRef)
    const hotTip = observed.get(candidate.ref)
    if (head === undefined || coldTip !== head || hotTip !== undefined) {
      throw new ArchiveReadbackError(
        `archive-custody-readback: ${candidate.coldRef} expected ${head}, read ${coldTip ?? "absent"}; ${candidate.ref} expected absent, read ${hotTip ?? "absent"}; previous ${candidate.tip}; stop and page the queue owner`,
      )
    }
    return {
      branch: candidate.branch,
      ref: candidate.ref,
      previousTip: candidate.tip,
      coldRef: candidate.coldRef,
      coldTip,
      hotTip: null,
      readAt,
    }
  })
}

/** What one queue round would archive: see {@link archiveRoundChains}. Pure: it reads nothing. */
export type RoundArchive = Readonly<{
  eligible: number
  moves: readonly Readonly<{ candidate: ArchiveCandidate; events: readonly Event[] }>[]
}>

/**
 * #42230 (@cto 29b0cf3a): the ended live chains a round already read whose ending is ARCHIVE_MIN_AGE_DAYS old, oldest
 * first, at most `cap`. The round reads only live chains, so these are what keep that read from growing.
 */
export function roundArchiveCandidates(
  histories: ReadonlyMap<string, ChangeHistory>,
  queue: string,
  at: Date,
  cap = ROUND_ARCHIVE_CAP,
): RoundArchive {
  const { candidates } = selectArchiveCandidates(histories, queue, {
    at,
    retentionMs: ARCHIVE_MIN_AGE_DAYS * 86_400_000,
    states: ["merged", "cancelled"],
  })
  const moves = candidates.slice(0, cap).map((candidate) => {
    const history = histories.get(candidate.branch)
    if (history === undefined) throw new Error(`${candidate.ref}: selected archive history disappeared`)
    return { candidate, events: history.events }
  })
  return { eligible: candidates.length, moves }
}

/**
 * #42230: move a round's selection to the archive with no read of its own: one atomic publish that leases the queue
 * tip the round holds, then one readback. A refusal moves nothing, and the next round selects again.
 */
export async function archiveRoundChains(
  store: QueueLocation,
  queue: string,
  selection: RoundArchive,
  request: Readonly<{ queueTip: string; at: Date; by: string }>,
): Promise<readonly ArchiveReadback[]> {
  if (selection.moves.length === 0) return []
  const heads = await publishArchiveMoves(store, queue, request.queueTip, selection.moves, request)
  return readBackArchiveMoves(store, selection.moves, heads)
}

/** Manual custody transfer: one state-neutral audit and one exact atomic publish per ended chain. */
export async function archiveQueue(
  store: QueueLocation,
  queue: string,
  request: Readonly<{
    dryRun: boolean
    at: Date
    by: string
    minAgeDays?: number
    state?: "merged" | "cancelled"
    limit?: number
  }>,
): Promise<
  Readonly<{
    queue: string
    at: string
    retentionMs: number
    bounds: Readonly<{ minAgeDays: number; states: readonly ("merged" | "cancelled")[]; limit: number | null }>
    eligible: number
    examined: number
    protected: number
    recent: number
    candidates: readonly ArchiveCandidate[]
    archived: readonly string[]
    readbacks: readonly Readonly<{
      branch: string
      ref: string
      previousTip: string
      coldRef: string
      coldTip: string
      hotTip: null
      readAt: string
    }>[]
  }>
> {
  if (typeof request.dryRun !== "boolean") throw new TypeError("archive needs an explicit dryRun boolean")
  if (Number.isNaN(request.at.getTime()) || request.by.trim() === "") throw new TypeError("archive needs Time and By")
  const minAgeDays = request.minAgeDays === undefined ? ARCHIVE_MIN_AGE_DAYS : request.minAgeDays
  const retentionMs = minAgeDays * 86_400_000
  if (!Number.isSafeInteger(minAgeDays) || minAgeDays < ARCHIVE_MIN_AGE_DAYS || !Number.isSafeInteger(retentionMs)) {
    throw new TypeError(
      `archive --min-age must be an integer of at least ${ARCHIVE_MIN_AGE_DAYS} days within the supported duration range`,
    )
  }
  if (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit <= 0)) {
    throw new TypeError("archive --limit must be a positive integer")
  }
  if (request.state !== undefined && request.state !== "merged" && request.state !== "cancelled") {
    throw new TypeError("archive --state must be merged or cancelled")
  }
  const states: readonly ("merged" | "cancelled")[] =
    request.state === undefined ? ["merged", "cancelled"] : [request.state]
  const limit = request.limit === undefined ? null : request.limit
  const hotPrefix = `${queueRefPrefix(queue)}/changes/`
  const coldPrefix = archivedChangesPrefix(queue)
  const [authority, chains] = await Promise.all([
    readEventQueue(store, queue),
    readEventChains([hotPrefix, coldPrefix], store),
  ])
  const { histories, invalid } = projectChangeHistories(chains, [hotPrefix, coldPrefix], store.repo)
  for (const defect of invalid.values()) {
    throw new Error(`${defect.ref}@${defect.tip}: ${defect.error}; archive refused`)
  }
  const hot: [string, ChangeHistory | undefined][] = []
  for (const ref of chains.keys()) {
    if (ref.startsWith(hotPrefix)) hot.push([ref.slice(hotPrefix.length), histories.get(ref.slice(hotPrefix.length))])
  }
  const {
    candidates,
    examined,
    protected: protectedCount,
    recent,
  } = selectArchiveCandidates(hot, queue, {
    at: request.at,
    retentionMs,
    states,
  })
  const eligible = candidates.length
  if (limit !== null) candidates.splice(limit)
  const archived: string[] = []
  const readbacks: ArchiveReadback[] = []
  if (!request.dryRun) {
    if (store.backend.listRefs === undefined) throw new TypeError(`${queue}: backend cannot read back archive custody`)
    if (store.backend.publish === undefined) {
      throw new TypeError(`${queue}: backend cannot publish atomic archive custody`)
    }
    for (const candidate of candidates) {
      const history = histories.get(candidate.branch)
      if (history === undefined) throw new Error(`${candidate.ref}: selected archive history disappeared`)
      const move = [{ candidate, events: history.events }]
      try {
        archived.push(...(await publishArchiveMoves(store, queue, authority.tip, move, request)))
        readbacks.push(...(await readBackArchiveMoves(store, move, archived.slice(-1))))
      } catch (cause) {
        const message = `${queue}: archive stopped at ${candidate.ref} after ${archived.length}/${candidates.length} transfers: ${String(cause)}; custody-readbacks=${JSON.stringify(readbacks)}`
        if (cause instanceof Conflict) throw new Conflict(message, { refs: cause.refs, cause })
        throw new Error(message, { cause })
      }
    }
  }
  return {
    queue,
    at: request.at.toISOString(),
    retentionMs,
    bounds: { minAgeDays, states, limit },
    eligible,
    examined,
    protected: protectedCount,
    recent,
    candidates,
    archived,
    readbacks,
  }
}
export type InvalidChangeHistory = Readonly<{ ref: string; tip: string; error: string; events: readonly Event[] }>
type ChangeHistories = Readonly<{
  histories: ReadonlyMap<string, ChangeHistory>
  invalid: ReadonlyMap<string, InvalidChangeHistory>
}>

/** Exact hot+cold refs for one branch. Throws on an invalid chain, naming
 *  `ref@tip`, unless the listing opts into returning its existing invalid entry.
 *  `history` is undefined when the branch has no valid chain.
 *  Environment cleanup uses this so a round does not materialize every change
 *  chain under the queue prefixes (28011).
 *  With maxEvents, returns the complete chain only when it contains at most that
 *  many events; otherwise throws RangeError naming the ref and maxEvents. The
 *  reader uses one overflow event, never a clipped history. Omission retains
 *  the existing unbounded complete read and its acquisition call counts.
 *  The supported maxEvents range is 1 through 1023 (EVENT_READ_LIMIT - 1),
 *  leaving the overflow event within the existing Gitomic read ceiling. */
export async function readBranchHistory(
  store: QueueReadStore,
  queue: string,
  branch: string,
  options: Readonly<{ invalid?: "return"; branchTip?: boolean; maxEvents?: number }> = {},
): Promise<
  Readonly<{ ref: string; history: ChangeHistory | undefined; invalid?: InvalidChangeHistory; branchTip?: Oid | null }>
> {
  const prefixes = [`${queueRefPrefix(queue)}/changes/`, archivedChangesPrefix(queue)]
  const hot = changesRef(queue, branch)
  const cold = `${archivedChangesPrefix(queue)}${branch}`
  // 28867 B3 (@cto 0d28de34): a submit leases its branch at the remote tip; that tip rides this exact fetch.
  const branchRef = `refs/heads/${branch}`
  const also = options.branchTip === true ? { refs: [branchRef], seen: new Map<string, Oid | null>() } : undefined
  const chains = await readEventChains([hot, cold], store, undefined, also, undefined, options.maxEvents)
  const tip = also === undefined ? {} : { branchTip: also.seen.get(branchRef) ?? null }
  const { histories, invalid } = projectChangeHistories(chains, prefixes, store.repo)
  const defect = invalid.get(branch)
  if (defect !== undefined) {
    if (options.invalid === "return") return { ref: defect.ref, history: undefined, invalid: defect, ...tip }
    throw new Error(`${defect.ref}@${defect.tip}: ${defect.error}`)
  }
  return { ref: chains.has(cold) ? cold : hot, history: histories.get(branch), ...tip }
}

function projectChangeHistories(
  chains: ReadonlyMap<string, readonly Event[]>,
  prefixes: readonly string[],
  repo: string,
): ChangeHistories {
  const histories = new Map<string, ChangeHistory>()
  const invalid = new Map<string, InvalidChangeHistory>()
  for (const [ref, events] of chains) {
    const prefix = prefixes.find((part) => ref.startsWith(part))
    if (prefix === undefined) throw new Error(`unexpected change history ref ${ref}`)
    const branch = ref.slice(prefix.length)
    if (histories.has(branch) || invalid.has(branch)) {
      throw new Conflict(`branch ${branch} has both hot and cold histories; retry the reading`, { refs: [ref] })
    }
    try {
      histories.set(branch, { state: project(events, ref, repo), events })
    } catch (error) {
      const tip = events.at(-1)?.id
      if (tip === undefined) throw new Error(`${ref} in ${repo}: empty chain has no selected tip`, { cause: error })
      invalid.set(branch, { ref, tip, error: error instanceof Error ? error.message : String(error), events })
    }
  }
  return { histories, invalid }
}

/**
 * Read the validated queue, then its change chains, for a listing. A local listing passes its own `refs/` listing as
 * `listed`, so the chains are selected from it instead of a second listing of every ref (28925).
 */
export async function readEventQueueWithChanges(
  store: QueueReadStore,
  queue: string,
  recent?: RecentEventReadOptions,
  listed?: ReadonlyMap<string, Oid>,
  current?: Readonly<{ openIssueIds: ReadonlySet<string>; git: Git }>,
): Promise<Readonly<{ queue: EventQueue; currentScope?: { openIssueCount: number; archivedChainCount: number } } & ChangeHistories>> {
  const archivePrefix = archivedChangesPrefix(queue)
  const prefixes = [`${queueRefPrefix(queue)}/changes/`, archivePrefix]
  let inventory = listed
  let currentScope: { openIssueCount: number; archivedChainCount: number } | undefined
  if (current !== undefined) {
    if (recent !== undefined || store.remote !== undefined) {
      throw new TypeError("current delivery history requires the full local mirror listing")
    }
    inventory = await selectCurrentChangeRefs(listed ?? await listRefs("refs/", store), archivePrefix, current.openIssueIds, current.git)
    currentScope = {
      openIssueCount: current.openIssueIds.size,
      archivedChainCount: [...inventory.keys()].filter((ref) => ref.startsWith(archivePrefix)).length,
    }
  }
  // One after the other: run together, the whole queue chain and every tip's metadata were live at once, which set
  // the read's high-water mark even with a collection between phases (28925). The queue is read LAST: the chain read
  // takes most of a listing (48 s of 50 on the live queue), and a queue read before it went stale for that whole
  // time, so on a busy queue every watch round ended in "moved during listing" and printed nothing (33495). A queue
  // that moved after the listing's inventory is caught by the listing's fence, which reads it again.
  const chains = await readEventChains(prefixes, store, recent, undefined, inventory)
  const queueState = await readEventQueue(store, queue)
  return { queue: queueState, ...projectChangeHistories(chains, prefixes, store.repo), ...(currentScope === undefined ? {} : { currentScope }) }
}

/** Branch histories and projections from one batched remote fetch. */
export async function listChangeHistories(
  store: QueueLocation,
  queue: string,
  options: Readonly<{
    branches: "all" | readonly string[]
    knownQueue?: EventQueue
    /** The caller's own `refs/` listing of this store, for an "all" read: it selects the chains instead of a second listing. */
    listed?: ReadonlyMap<string, Oid>
    /**
     * #42230: refs fetched in the chain read's one call, fenced against the same listing, each tip landing in
     * `also.seen`. The round open passes the queue and pause refs and reads the queue from those tips with
     * readEventOpsWithRefs, which validates the queue chain, so this read skips its own queue check.
     */
    also?: AlsoRead
    /**
     * #42230 (@cto 29b0cf3a): read only the live `changes/` prefix of an "all" read, never the archive. A queue round
     * reads this way: 16,867 of the 16,976 chains it walked were ended, most long ago, and nothing a round does needs
     * an ending older than the archive's age. Status and detail reads keep both prefixes.
     */
    hotOnly?: boolean
  }>,
): Promise<ChangeHistories & Readonly<{ branches: "all" | readonly string[]; errors: ReadonlyMap<string, Error> }>> {
  if (options?.branches !== "all" && !Array.isArray(options?.branches)) {
    throw new TypeError('listChangeHistories requires explicit branches: "all" or a branch array')
  }
  if (options.also !== undefined && options.branches !== "all") {
    throw new TypeError('listChangeHistories reads refs alongside the chains only for an "all" read')
  }
  if (options.knownQueue === undefined && options.also === undefined) {
    if ((await queueFormat(store, queue)) !== "event") {
      throw new Error(`queue ${queue} in ${store.repo} has no event queue chain`)
    }
    await readEventQueue(store, queue)
  } else if (options.knownQueue !== undefined) {
    assertQueueLocation(store, queue, options.knownQueue)
  }
  const prefixes = [`${queueRefPrefix(queue)}/changes/`, archivedChangesPrefix(queue)]
  const errors = new Map<string, Error>()
  if (options.branches === "all") {
    const read = options.hotOnly === true ? prefixes.slice(0, 1) : prefixes
    const chains = await readEventChains(read, store, undefined, options.also, options.listed)
    return { branches: "all", ...projectChangeHistories(chains, read, store.repo), errors }
  }
  if (options.hotOnly === true) {
    throw new TypeError('listChangeHistories reads the live prefix alone only for an "all" read')
  }
  const branches = [...new Set<string>(options.branches)]
  const refs = branches.flatMap((branch) => [changesRef(queue, branch), `${archivedChangesPrefix(queue)}${branch}`])
  // An empty exact cohort must never turn into a prefix read. Acquire once, before isolating projections.
  const chains = refs.length === 0 ? new Map<string, Event[]>() : await readEventChains(refs, store)
  const histories = new Map<string, ChangeHistory>()
  const invalid = new Map<string, InvalidChangeHistory>()
  for (const branch of branches) {
    const selected = new Map<string, readonly Event[]>()
    for (const ref of [changesRef(queue, branch), `${archivedChangesPrefix(queue)}${branch}`]) {
      const events = chains.get(ref)
      if (events !== undefined) selected.set(ref, events)
    }
    try {
      const projected = projectChangeHistories(selected, prefixes, store.repo)
      for (const [name, history] of projected.histories) histories.set(name, history)
      for (const [name, defect] of projected.invalid) invalid.set(name, defect)
    } catch (cause) {
      errors.set(branch, cause instanceof Error ? cause : new Error(String(cause)))
    }
  }
  return { branches, histories, invalid, errors }
}

/** Branch projections for an event queue. */
export async function listChanges(store: QueueLocation, queue: string): Promise<ReadonlyMap<string, EventChange>> {
  const { histories, invalid } = await listChangeHistories(store, queue, { branches: "all" })
  for (const [branch, defect] of invalid) {
    throw new Error(`${branch}: ${defect.error}`)
  }
  return new Map([...histories].map(([branch, history]) => [branch, history.state]))
}

/** Queue publications and merges observed on the target, including older endings after a branch reopened. */
export function mergedHistoryCommits(histories: ReadonlyMap<string, ChangeHistory>): ReadonlySet<Oid> {
  const commits = new Set<Oid>()
  for (const { events } of histories.values()) {
    for (const event of events) {
      if (event.type === "merged") commits.add(keptCommit(event))
      if (event.type === "adopted") {
        const adopted = adoptedChange(event)
        if (adopted.state.status === "merged" && adopted.state.adoptedMerge !== undefined) {
          commits.add(adopted.state.adoptedMerge)
        }
      }
    }
  }
  return commits
}

function assertCompleteChangeChain(events: readonly Event[], ref: string, repo: string): void {
  if (events.length === 0) throw new Error(`empty event chain ${ref} in ${repo}`)
  if (events[0]?.parent !== null) {
    throw new Error(`event chain ${ref} in ${repo} exceeds 1024 events; refusing a partial status`)
  }
}

/** One opened head and its resting fold, including older heads on the same branch. */
export type ChangeSegment = Readonly<{
  opened: Oid
  head: Oid
  state: EventChange
  /** The events of this submission alone, including its opening and ending. */
  events: readonly EventShape[]
  /** Original record commits, in the order their migration events absorbed them. */
  sources: readonly Readonly<{ ref: string; oid: Oid }>[]
}>

/** The historical reading retained by an adopted event; it never changes the live fold. */
export function adoptedChange(event: EventShape): ChangeSegment {
  if (event.type !== "adopted") throw new Error(`event ${event.id} is not adopted`)
  requireCause(event)
  const one = (key: string, required = true): string | undefined => {
    const values = event.props.filter(([name]) => name === key).map(([, value]) => value)
    if (values.length > 1 || (required && (values.length !== 1 || values[0]?.trim() === ""))) {
      throw new Error(`adopted event ${event.id} needs exactly one ${key}: trailer`)
    }
    return values[0]
  }
  const head = one("Adopted-Head") as string
  if (!COMMIT_OID.test(head) || !event.links.includes(head)) {
    throw new Error(`adopted event ${event.id} does not keep Adopted-Head: ${head}`)
  }
  const opened = new Date(one("Adopted-Opened") as string)
  if (Number.isNaN(opened.getTime())) throw new Error(`adopted event ${event.id} has invalid Adopted-Opened:`)
  const status = one("Adopted-Status")
  if (status !== "merged" && status !== "failed" && status !== "cancelled") {
    throw new Error(`adopted event ${event.id} has invalid Adopted-Status: ${status}`)
  }
  const ended = new Date(one("Adopted-Ended") as string)
  if (Number.isNaN(ended.getTime())) throw new Error(`adopted event ${event.id} has invalid Adopted-Ended:`)
  if (one("By") !== YRD_ADOPTER_WRITER) throw new Error(`adopted event ${event.id} needs By: ${YRD_ADOPTER_WRITER}`)
  const sources = event.props
    .filter(([key]) => key === "Migrated-From")
    .map(([, value]) => {
      const split = value.lastIndexOf("@")
      const ref = value.slice(0, split)
      const oid = value.slice(split + 1)
      if (
        split <= 0 ||
        !ref.startsWith("refs/yrd/") ||
        !ref.endsWith(`@${head}`) ||
        !COMMIT_OID.test(oid) ||
        !event.links.includes(oid)
      ) {
        throw new Error(`adopted event ${event.id} has unkept or malformed Migrated-From: ${value}`)
      }
      return { ref, oid }
    })
  if (sources.length === 0) throw new Error(`adopted event ${event.id} needs Migrated-From:`)
  const reason = one("Adopted-Reason", false)
  if (reason !== undefined && reason.trim() === "") {
    throw new Error(`adopted event ${event.id} has empty Adopted-Reason:`)
  }
  if (
    status === "cancelled" &&
    reason !== "resubmitted" &&
    reason !== "dropped" &&
    reason !== "deleted" &&
    reason !== "withdrawn" &&
    reason !== "unrecorded"
  ) {
    throw new Error(`adopted event ${event.id} has invalid cancelled reason: ${reason}`)
  }
  const issue = one("Adopted-Issue", false)
  if (issue !== undefined && issue.trim() === "") throw new Error(`adopted event ${event.id} has empty Adopted-Issue:`)
  const submitter = one("Adopted-Submitter") as string
  const merge = one("Adopted-Merge", false)
  if (status === "merged" && (merge === undefined || !COMMIT_OID.test(merge) || !event.links.includes(merge))) {
    throw new Error(`adopted event ${event.id} does not keep its Adopted-Merge:`)
  }
  if (status !== "merged" && merge !== undefined) {
    throw new Error(`adopted event ${event.id} has Adopted-Merge: without a merged ending`)
  }
  const base = one("Adopted-Base", false)
  const config = one("Adopted-Config", false)
  for (const [key, value] of [
    ["Adopted-Base", base],
    ["Adopted-Config", config],
  ] as const) {
    if (value !== undefined && !COMMIT_OID.test(value)) throw new Error(`adopted event ${event.id} has invalid ${key}:`)
  }
  const checks = event.props
    .filter(([key]) => key === "Check")
    .map(([, value]) => {
      const read = readCheckTrailer(value)
      if (read.name === "" || read.exit === undefined || read.ms === undefined || read.log === undefined) {
        throw new Error(`adopted event ${event.id} has malformed Check: ${value}`)
      }
      return value
    })
  const phaseAt = (key: string): Date | undefined => {
    const value = one(key, false)
    if (value === undefined) return undefined
    const at = new Date(value)
    if (Number.isNaN(at.getTime())) throw new Error(`adopted event ${event.id} has invalid ${key}:`)
    return at
  }
  const phases = {
    verifying: phaseAt("Adopted-Verifying"),
    checking: phaseAt("Adopted-Checking"),
    merging: phaseAt("Adopted-Merging"),
  }
  const state: EventChange = {
    status,
    commit: head,
    submitter,
    since: opened,
    at: ended,
    tip: event.id,
    adoptedPhases: phases,
    adoptedChecks: checks,
    ...(merge === undefined ? {} : { merge, adoptedMerge: merge }),
    ...(base === undefined ? {} : { adoptedBase: base }),
    ...(config === undefined ? {} : { adoptedConfig: config }),
    ...(issue === undefined ? {} : { issue }),
    ...(reason === undefined ? {} : { reason }),
    endedAt: ended,
    ending: { kind: status, id: event.id },
  }
  return { opened: event.id, head, state, events: [event], sources }
}

/** Read every opened segment while leaving the normal list's current fold unchanged. */
export function enumerateChangeSegments(events: readonly Event[], ref: string, repo: string): readonly ChangeSegment[] {
  const beforeOpen: EventChange[] = []
  const state = foldChange(events, ref, repo, beforeOpen)
  const segments: ChangeSegment[] = []
  let openingIndex = 0
  let opened: Oid | undefined
  let ownEvents: Event[] = []
  let sources: Array<{ ref: string; oid: Oid }> = []
  const adopted: ChangeSegment[] = []
  const retain = (state: EventChange) => {
    if (opened === undefined) return
    if (state.commit === undefined) throw new Error(`${ref}: opened segment ${opened} has no Commit:`)
    segments.push({ opened, head: state.commit, state, events: ownEvents, sources })
  }
  for (const event of events) {
    if (event.type === "adopted") adopted.push(adoptedChange(event))
    if (event.type === "opened") {
      const previous = beforeOpen[openingIndex++]
      if (previous === undefined) throw new Error(`${ref}: change fold is missing the state before ${event.id}`)
      retain(previous)
      ownEvents = []
      sources = []
      opened = event.id
    }
    if (event.type === "adopted") continue
    ownEvents.push(event)
    for (const [key, value] of event.props) {
      if (key !== "Migrated-From") continue
      const split = value.lastIndexOf("@")
      const sourceRef = value.slice(0, split)
      const oid = value.slice(split + 1)
      if (split <= 0 || !sourceRef.startsWith("refs/yrd/") || !COMMIT_OID.test(oid) || !event.links.includes(oid)) {
        throw new Error(`${ref}: event ${event.id} has unkept or malformed Migrated-From: ${value}`)
      }
      sources.push({ ref: sourceRef, oid })
    }
  }
  retain(state)
  if (adopted.length > 0) {
    const current = segments.pop()
    // Adoption is appended to the event chain. Historical Opened is data,
    // never authority to reorder the chain's existing event identities.
    segments.push(...adopted)
    if (current !== undefined) segments.push(current)
  }
  if (opened === undefined && state.status === "cancelled" && state.commit !== undefined) {
    const first = events[0]
    if (first === undefined) throw new Error(`${ref} in ${repo}: empty chain has no opened segment`)
    segments.push({
      opened: first.id,
      head: state.commit,
      state: diagnose(state, `${ref}: malformed history has no opened event`),
      events: ownEvents,
      sources,
    })
  }
  return segments
}

export function project(events: readonly Event[], ref: string, repo: string): EventChange {
  const state = foldChange(events, ref, repo)
  return events.some((event) => event.type === "opened")
    ? state
    : diagnose(state, `${ref}: malformed history has no opened event`)
}

/** Validate a complete chain and keep segment boundaries when the caller needs history. */
function foldChange(events: readonly Event[], ref: string, repo: string, beforeOpen?: EventChange[]): EventChange {
  assertCompleteChangeChain(events, ref, repo)
  const state = events.reduce((current, event) => {
    if (event.type === "opened") beforeOpen?.push(current)
    return evolve(current, event)
  }, initial)
  const earlierMerges = new Map<string, string>()
  const issueEffectIds = new Set<string>()
  for (const event of events) {
    if (event.type === "merged") earlierMerges.set(event.id, keptCommit(event))
    const effect = readIssueEffect(event)
    if (effect === undefined) continue
    if (event.writer !== QUEUE_RUN_WRITER) {
      throw new Error(`${ref}: issue effect ${event.id} needs writer ${QUEUE_RUN_WRITER}`)
    }
    const mergeSha = earlierMerges.get(effect.mergedEvent)
    if (mergeSha === undefined) {
      throw new Error(`${ref}: issue effect ${event.id} does not name an earlier merged event ${effect.mergedEvent}`)
    }
    if (mergeSha !== effect.mergeSha) {
      throw new Error(`${ref}: issue effect ${event.id} mergeSha does not match merged event ${effect.mergedEvent}`)
    }
    if (issueEffectIds.has(effect.providerId)) {
      throw new Error(`${ref}: duplicate issue effect ${effect.providerId}`)
    }
    issueEffectIds.add(effect.providerId)
  }
  return state
}
