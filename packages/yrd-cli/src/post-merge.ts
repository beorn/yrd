import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { atomicWriteFileSync } from "@bearly/durable-file"
import { createProcess } from "@yrd/process"
import {
  auditIssueReferencesOf,
  bodyLineClosingReferencesOf,
  changesRef,
  closingReferencesOf,
  enumerateChangeSegments,
  gitlinkRows,
  isRepositoryAt,
  readBranchHistory,
  readEventQueue,
  readEventQueueWithChanges,
  READ_HORIZON_MS,
  readIssueEffect,
  issueProviderId,
  trailerEffectId,
  writeQueueEvent,
  isAncestor,
  isOpen,
  remoteUrl,
  trailer,
  type AppliedIssueEffect,
  type ChangeStatus,
  type EventQueue,
  type GitRunner,
  type HeldIssueEvents,
  ISSUES_DECLARATION_GAP_VERB,
  type MissingIssueVerbs,
  type OpenClose,
  type OpenCloses,
  type QueueLocation,
} from "@yrd/queue-core"
import { ISSUES_CODES, ISSUES_DECLARATION_PATH, parseIssuesDeclaration } from "./issues/declaration.ts"
import {
  readIssueEventSubmitter,
  readIssuesDeclaration,
  runIssuesVerb,
  type IssuesCommandOutcome,
} from "./issues/run.ts"
import {
  issueEventEvidencePath,
  issueEventOperationId,
  issueEventSource,
  launchIssueEvent,
  recoverIssueEvent,
  ISSUE_EVENT_EDGE_TIMEOUT_MS,
  ISSUE_EVENT_RECOVERY_BUDGET_SPENT,
  ISSUE_EVENT_RECOVERY_PASS_BUDGET_MS,
  submittedIssueEvent,
  type IssueEventLaunch,
  type IssueEventLaunchInput,
  type IssueEventLauncher,
  type IssueEventReceipt,
  type IssueEventReceiptAsk,
  type IssueEventReceiptReader,
  type IssueEventRecoveryClock,
  issueEventReceiptAskKey,
  readIssueEventReceipt,
  queueActorEnvironment,
  readIssueEventReceipts,
} from "./issue-event-edge.ts"

// Real public Km CLI trial (2026-10-16, km-cli-trial.json): 1.246s for one
// closing action across two introduced commits, 0.739s unchanged catch-up.
// Allow 50/run at that measured whole-command cost (~62.3s), with nearly 2x
// margin. This is a bounded attempt, not a claim about worst-case workloads.
const UPDATE_TIMEOUT_MS = 120_000

/**
 * How many attempts one merged branch's post-merge issue update gets (37513, @cto 68bee3e1). A failed attempt's
 * branches ride the service's next attempt instead of waiting for a restart's catch-up; after this many failures the
 * service stops carrying the branch and names it to `abandoned`, so a person reruns the close.
 */
export const POST_MERGE_ATTEMPTS = 3

/** A merged branch the service stopped carrying: its attempts, the last failure, and that attempt's record. */
export type AbandonedPostMerge = Readonly<{ branch: string; attempts: number; reason: string; evidence: string }>

/** The record a give-up leaves beside the attempts (hh 41733), so recover() ends the branch instead of carrying it. */
type AbandonedRecord = Readonly<{ status: "abandoned"; abandonedAt: string } & AbandonedPostMerge>

const abandonedRecord = (each: AbandonedPostMerge): AbandonedRecord => ({
  status: "abandoned",
  abandonedAt: new Date().toISOString(),
  ...each,
})

/** Not `.json`: every reader of the attempts lists `.json` files, and a give-up is not an attempt. */
const ABANDONED_SUFFIX = ".abandoned"

/**
 * How long an attempt record stays evidence once recovery no longer carries its branch (hh #42618). A record is read
 * only to count a carried branch's failed attempts, to resume a stale close, or to hold a give-up; a settled branch's
 * record is history nobody re-reads. The dev queue kept every record since 2026-11-19 — 13,607 attempts, three files
 * each — and every start walked them all, so the start that reads them removes the ones past this age.
 */
const POST_MERGE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/**
 * A startup sweep's mark, beside the attempts so it survives a restart (hh #42618). Not `.json`: every attempt reader
 * lists `.json` files and would refuse this one as malformed, and not `.abandoned`, which names a give-up.
 */
const RECOVERY_PROGRESS_FILE = "recovery.progress"

const isAbandonedRecord = (value: unknown): value is AbandonedRecord =>
  typeof value === "object" &&
  value !== null &&
  (value as { status?: unknown }).status === "abandoned" &&
  typeof (value as { branch?: unknown }).branch === "string"

/** An issue event row: recovered by its own startup path (41164), never a close. */
const isEventRow = (action: object): boolean => (action as { verb?: unknown }).verb === "event"

/** What one attempt left owed: the branches its failure is charged to, and why. Empty when it settled. */
type AttemptOutcome = Readonly<{
  failed: readonly string[]
  held?: readonly string[]
  reason: string
  evidence: string
}>

/**
 * A provider refuses a replayed operation id whose recorded request differs from this attempt's: the identity moved
 * since the attempt that landed it (a key that changed between resolves, or a request rebuilt from the current
 * state). Only this refusal earns the one settled retry; every other failure is carried as before. #38947 gives the
 * refusal a typed code; until it lands, the sentence is the only thing a provider says (@cto 61719dc4 condition 1).
 */
const STATE_OPERATION_ID_MOVED = /already belongs to another request/u

/**
 * The settled retry's id suffix, and the reason it is a hyphen: km names its pending-publication ref after the
 * operation id, so an id must satisfy `[A-Za-z0-9][A-Za-z0-9._-]*` and never contain `..` or end in `.lock`. The
 * obvious `:settled` cannot name a ref, so every retry was refused before it could land — the branch stayed carried
 * and the closer re-escalated a close that had already applied (38844 via #38952). Deterministic, so a replay is
 * still one write.
 */
const SETTLED_RETRY_SUFFIX = "-settled"

/**
 * A fault that means the issues service was replaced under this round — a km daemon restart refuses the call or
 * kills it mid-read — not that the declaration is wrong. The read is retried behind a short gate instead of failing
 * the landing round (#39332). The round's own stop is never retried: that is the caller ending the round.
 */
const TRANSIENT_PROVIDER_FAULT =
  /operation was aborted|AbortError|ECONNREFUSED|connection refused|connection reset|temporarily unavailable/iu

/**
 * km's refusal while hab holds km-daemon desired-stopped on purpose (tools/km-cli-host.ts: "state-writer-stopped:
 * <socket>; desired stopped by <actor>, ..."). Not a fault of the close: it is HELD, spending no attempt, so a night of
 * queue restarts against a stopped writer never gives the close up and re-pages "gave up closing" (@chief 5d2aebbb:
 * 12 balls for 3 issues). It stays carried, line health names it once by its own code, and it closes when km answers.
 */
const STATE_WRITER_STOPPED = /provider ended with exit \d+: (?:error: [^:\n]*: )?state-writer-stopped: /u

/** The gates after the first answer: a replaced daemon answers again in seconds, and a real fault still fails. */
const PROVIDER_READ_GATE_MS = [400, 1_200] as const

/**
 * The issue id a path-form closing reference names: `@tent/@yrd/39292-yrd-run-logs-and-check-dirs` →
 * `39292-yrd-run-logs-and-check-dirs`. A closing trailer keeps the path the issue was filed at, and `km mv` retires
 * that path, so the recorded raw stops resolving while the issue still exists under its id (#39332).
 */
export function issueIdOfReference(value: string): string | undefined {
  const segments = value.split("/").filter((segment) => segment !== "")
  const last = segments.at(-1)
  if (last === undefined || segments.length === 1) return undefined
  return /^\d+(?:-|$)/u.test(last) ? last : undefined
}

/** A provider refusal saying the issue already ended: the replay's intent already holds, so it is a no-op success. */
const ISSUE_ALREADY_ENDED = /is already (?:closed|done)\b/iu

/** One issues read, retried across a service replacement (#39332). A healthy answer and the round's own stop are final. */
async function readProviderWithGate<Answer extends IssuesCommandOutcome>(
  stop: AbortSignal | undefined,
  read: () => Promise<Answer>,
): Promise<Answer> {
  for (let attempt = 0; ; attempt++) {
    const answer = await read()
    if (answer.ok) return answer
    const wait = PROVIDER_READ_GATE_MS[attempt]
    if (wait === undefined || stop?.aborted === true) return answer
    if (!TRANSIENT_PROVIDER_FAULT.test((answer as { message?: string }).message ?? "")) return answer
    await new Promise<void>((resolve) => {
      setTimeout(resolve, wait)
    })
  }
}

/**
 * A provider's stderr belongs to the attempt's own report, not the closer's process stream: the failure diagnostic
 * already carries its last line, and buffering the rest into whole reported lines keeps every chunk with the round's
 * evidence instead of escaping through the caller (yrd #38945).
 */
function reportedProviderStderr(report: (message: string) => void): (text: string) => void {
  let pending = ""
  return (chunk) => {
    pending += chunk
    const lines = pending.split("\n")
    pending = lines.pop() ?? ""
    for (const line of lines) {
      const text = line.trim()
      if (text !== "") report(`issuesProvider: ${text}`)
    }
  }
}

const failingStatus = (status: unknown): boolean =>
  status === "failed" || status === "unavailable" || status === "record-failed"

/**
 * The merged branches a failed attempt is charged to (37513). A failing action that names one of the attempt's
 * branches charges that branch alone; a failure that names none (`whole`: the update, an event write with no branch
 * row, the attempt itself), or a failed attempt whose actions name no branch of its own, charges every branch.
 */
export function chargedBranches(
  merged: readonly string[],
  actions: ReadonlyArray<Readonly<{ status?: unknown; branch?: unknown }>>,
  whole: boolean,
): readonly string[] {
  if (whole) return merged
  const named = new Set(
    actions
      .filter(({ status }) => failingStatus(status))
      .map(({ branch }) => branch)
      .filter((branch): branch is string => typeof branch === "string" && merged.includes(branch)),
  )
  return named.size === 0 ? merged : merged.filter((branch) => named.has(branch))
}

/**
 * The charged branches whose close km refused only as state-writer-stopped (@chief 5d2aebbb): each decided from that
 * branch's own failing actions, never the round's first diagnostic, so a mixed round neither excuses a real failure
 * nor charges a held close (@dev/4 45228ffc). A whole-attempt failure names no branch and holds none.
 */
export function heldBranches(
  failed: readonly string[],
  actions: ReadonlyArray<Readonly<{ status?: unknown; branch?: unknown; diagnostic?: unknown }>>,
  whole: boolean,
): readonly string[] {
  if (whole) return []
  return failed.filter((branch) => {
    const own = actions.filter((action) => action.branch === branch && failingStatus(action.status))
    return (
      own.length > 0 &&
      own.every((action) => typeof action.diagnostic === "string" && STATE_WRITER_STOPPED.test(action.diagnostic))
    )
  })
}

type Context = Readonly<{
  code: string
  config: string
  repo: string
  queue: string
  target: string
  /** The target this round's judgements were made against; merged item events need it (#31194). */
  base?: string
  merged: readonly string[]
  /** Startup can recover closes for landings whose merged events belong to an earlier attempt. */
  mergedEvents?: readonly string[]
  /** The startup target and its observation fence, independent of later live rounds and their author environments. */
  startupEvents?: Readonly<{ target: string; observedAt: number }>
  /**
   * #42288: set only on the service's startup catch-up, whose cleanup walks every merged environment branch and yields
   * to a round's cleanup. `startupEvents` cannot say this: a live round carries it too while startup recovery is open.
   */
  catchup?: boolean
  staleCloses?: readonly StaleClose[]
  projectRoot?: string
  queueBranch?: string
  /** The target's remote name; the `merged` item event names the repository by its URL. */
  remote?: string
  /**
   * This round's `event-actor` (hh #39534): the declaration the round merged against, which can differ from the one
   * the queue read at its start. A name is that declaration's value; `null` means the declaration was read and names
   * no `event-actor`, so the writer's default actor stands and withdrawing the key takes effect on the next round.
   * Undefined means this round read no declaration at all (a startup-recovery nudge), so the queue's own start-time
   * value keeps naming its writes. The two absences are distinct on purpose: a bare `undefined` cannot say which.
   */
  eventActor?: string | null
}>

type IssueDiagnostic = Readonly<{
  branch: string
  mergedEvent: string
  mergeSha: string
  providerId: string
  submitted?: Readonly<{ event: string; head: string }>
  diagnostic: string
  refused?: true
}>

type RefusedIssueTarget = Readonly<{ reason: string; declarationCommit: string; log: string }>

type StaleClose = Pick<IssueDiagnostic, "branch" | "mergedEvent" | "providerId"> & {
  /**
   * The abort named no close id (a resolve the queue's stop killed mid-flight, hh #41156): the branch resumes as a
   * whole attempt instead of a replay scoped to a close this attempt never ran.
   */
  resume?: true
}

type IssueAction = Omit<IssueDiagnostic, "diagnostic"> &
  (
    | { status: "fulfilled" }
    | {
        status: "skipped"
        reason?: string
        /** Set by the superseded-trailer rule (38978), so a skip that left an issue open can still be read. */
        commit?: string
        superseding?: readonly string[]
      }
    /** The write left with a detached child (hh #38766); `log` is where that child's own outcome lands. */
    | { status: "launched"; log: string }
    /**
     * A close planned before the pass read any history (hh 41228): the branch is named so a stop that aborts before
     * its closing trailers are read leaves recovery something to carry.
     */
    | { status: "pending"; reason?: string }
    /** The queue's stop ended the pass before this branch's closes ran (hh 41228). */
    | { status: "not-attempted"; reason?: string }
    /**
     * The provider settled the event without it landing (hh 41283, issue-event-edge's ended receipt, e.g. `withdrawn`):
     * recorded as information, never held, so it is a settled ending here.
     */
    | { status: "ended"; outcome: string; note: string; receiptDeclaredAt?: string; refusal?: RefusedIssueTarget }
    | { status: "failed" | "unavailable" | "record-failed"; diagnostic: string }
  )

/**
 * One pending close row per merged branch, written before anything reads history (hh 41228, @cto b606374b): a pass the
 * queue's stop ends before it reaches a branch's closing trailer still names that branch, so the next start carries it.
 * The row settles to fulfilled (closed, or nothing to close), failed, or not-attempted.
 */
const plannedCloses = (branches: readonly string[]): ReadonlyArray<Record<string, unknown>> =>
  [...new Set(branches)].map((branch) => ({
    verb: "close",
    branch,
    mergedEvent: "",
    mergeSha: "",
    providerId: "",
    status: "pending",
    reason: "planned before the pass read any history; its closing trailers are read when the pass reaches it",
  }))

/**
 * Settle each plan row from the close phase's own rows (hh 41228, @cto 797012b6/4fbe914e). A plan is done only when
 * the close phase wrote its branch-level completion row — the one after the last segment — so a stop between two keys
 * or a provider failure never reads as closed. A failed key row leaves the plan open as failed, and the next pass
 * retries only the keys whose exactly-once effect is still missing. A row that stays pending or not-attempted is what
 * recovery carries. An event write's row (`verb: "event"`) is a different write: it never proves or fails a close, so
 * a failed event row is excluded even when a caller hands the combined attempt rows (@dev/13's fourth case).
 */
export const settlePlanned = (
  planned: ReadonlyArray<Record<string, unknown>>,
  outcomes: ReadonlyArray<Record<string, unknown>>,
  stopped: boolean,
): ReadonlyArray<Record<string, unknown>> =>
  planned.map((row) => {
    // Only the close phase settles a planned close: a merged item event for the same branch is a different write.
    const rows = outcomes.filter((outcome) => outcome.branch === row.branch && outcome.verb !== "event")
    const failed = rows.find((outcome) => failingStatus(outcome.status))
    if (failed !== undefined) {
      return { ...row, status: "failed", diagnostic: String(failed.diagnostic ?? "a close row for this branch failed") }
    }
    // The branch loop writes one completion row after its last segment and declares it `phase: "complete"`. A
    // per-key success row is that key's exactly-once record, never proof that the whole branch finished; matching the
    // declared phase reads the writer's intent directly instead of inferring it from three empty fields.
    const complete = rows.some((outcome) => outcome.phase === "complete" && outcome.status === "fulfilled")
    if (complete) return { ...row, status: "fulfilled" }
    return {
      ...row,
      status: "not-attempted",
      reason: stopped
        ? "the queue's stop ended the pass before this branch's closes finished; startup recovery retries this branch"
        : "the pass ended before this branch's close phase wrote its completion row; startup recovery retries this branch",
    }
  })

const issueActionIdentity = (item: Omit<IssueDiagnostic, "diagnostic">): string =>
  JSON.stringify([item.branch, item.mergedEvent, item.mergeSha, item.providerId, item.submitted])

const refusedTargetIdentity = (item: Omit<IssueDiagnostic, "diagnostic">, declarationCommit: string): string =>
  `${issueActionIdentity(item)}@${declarationCommit}`

/** The same attempt decoder serves recovery and the read-only diagnostic projection. */
function readPostMergeAttempt(
  path: string,
): Readonly<{ value: Record<string, unknown>; actions: readonly IssueAction[] }> {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`post-merge attempt evidence unreadable at ${path}: ${String(error)}`)
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`post-merge attempt evidence malformed at ${path}: attempt is not an object`)
  }
  const attempt = raw as Record<string, unknown>
  const actions = attempt.issueActions === undefined ? [] : attempt.issueActions // legacy attempts predate issue actions
  if (!Array.isArray(actions)) {
    throw new Error(`post-merge attempt evidence malformed at ${path}: issueActions is not an array`)
  }
  for (const action of actions) {
    if (typeof action !== "object" || action === null || Array.isArray(action)) {
      throw new Error(`post-merge attempt evidence malformed at ${path}: issue action is not an object`)
    }
    const item = action as Record<string, unknown>
    if (
      typeof item.status !== "string" ||
      typeof item.branch !== "string" ||
      typeof item.mergedEvent !== "string" ||
      typeof item.mergeSha !== "string" ||
      typeof item.providerId !== "string"
    ) {
      throw new Error(
        `post-merge attempt evidence malformed at ${path}: issue action lacks status, branch, mergedEvent, mergeSha or providerId`,
      )
    }
    if (item.submitted !== undefined) {
      const submitted = item.submitted as Partial<NonNullable<IssueDiagnostic["submitted"]>> | null
      if (submitted === null || typeof submitted.event !== "string" || typeof submitted.head !== "string") {
        throw new Error(
          `post-merge attempt evidence malformed at ${path}: submitted issue action lacks the opening or head`,
        )
      }
    }
    // A planned close is written before the pass reads history (hh 41228), so it is a valid status even unsettled.
    if (item.status === "skipped" || item.status === "fulfilled") continue
    if (item.status === "pending" || item.status === "not-attempted") continue
    // The closer's launched writes (hh #38766) are read back here before the per-change view is built; a launched row
    // names the child's own log and has no diagnostic of its own, so it is a valid status, not a malformed one.
    if (item.status === "launched") {
      if (typeof item.log !== "string") {
        throw new Error(`post-merge attempt evidence malformed at ${path}: launched issue action lacks log`)
      }
      continue
    }
    // The issue-event edge's ended receipt (hh 41283) is written by the same pass that writes these rows; reading it as
    // unknown made the whole attempt unavailable to `yrd ls` and to the next pass's recovery (2026-12-08).
    if (item.status === "ended") {
      if (typeof item.outcome !== "string" || typeof item.note !== "string") {
        throw new Error(`post-merge attempt evidence malformed at ${path}: ended issue action lacks outcome or note`)
      }
      const refusal = item.refusal as Partial<RefusedIssueTarget> | null | undefined
      if (
        refusal !== undefined &&
        (item.outcome !== "refused" ||
          refusal === null ||
          typeof refusal.reason !== "string" ||
          typeof refusal.declarationCommit !== "string" ||
          typeof refusal.log !== "string")
      ) {
        throw new Error(
          `post-merge attempt evidence malformed at ${path}: refused issue action lacks reason, pin, or log`,
        )
      }
      continue
    }
    if (item.status !== "failed" && item.status !== "unavailable" && item.status !== "record-failed") {
      throw new Error(`post-merge attempt evidence malformed at ${path}: unknown issue action status ${item.status}`)
    }
    if (typeof item.diagnostic !== "string") {
      throw new Error(`post-merge attempt evidence malformed at ${path}: failed issue action lacks diagnostic`)
    }
  }
  return { value: attempt, actions: actions as IssueAction[] }
}

/** Read-only projection; unread derived attempts are reported, never replay authority. */
/** The creation instant an attempt file's name carries (`2026-10-24T08-57-45.354Z-…json`), or undefined. */
function postMergeAttemptOpenedAt(name: string): Date | undefined {
  const matched = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})Z/u.exec(name)
  if (matched === null) return undefined
  const [, day, hour, minute, second, millis] = matched
  const at = new Date(`${day}T${hour}:${minute}:${second}.${millis}Z`)
  return Number.isNaN(at.getTime()) ? undefined : at
}

export function readPostMergeIssueDiagnostics(
  workdir: string,
  reportUnavailable?: (message: string) => void,
  options: Readonly<{ notBefore?: Date; includeRefusals?: boolean }> = {},
): readonly IssueDiagnostic[] {
  const directory = join(workdir, "post-merge")
  if (!existsSync(directory)) return []
  const found = new Map<string, IssueDiagnostic>()
  let names: string[]
  try {
    names = readdirSync(directory).sort()
  } catch (error) {
    const diagnostic = `post-merge attempt evidence unreadable at ${directory}: ${String(error)}`
    if (reportUnavailable === undefined) throw new Error(diagnostic)
    reportUnavailable(diagnostic)
    return []
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    // #38870: a listing that prints 24 h of changes cannot show a diagnostic from an older merge, so it does not
    // open one. The attempt's own creation time is its file name; an unreadable name is still read, never skipped
    // on a guess.
    const openedAt = postMergeAttemptOpenedAt(name)
    if (options.notBefore !== undefined && openedAt !== undefined && openedAt < options.notBefore) continue
    const path = join(directory, name)
    let attempt: ReturnType<typeof readPostMergeAttempt>
    try {
      attempt = readPostMergeAttempt(path)
    } catch (error) {
      if (reportUnavailable === undefined) throw error
      reportUnavailable(String(error))
      continue
    }
    // #39306: a failed row's diagnostic is bounded, so the row names where the attempt kept the whole provider
    // output — the attempt's own stderr log, which took every `issuesProvider:` line the provider wrote.
    const providerOutput = typeof attempt.value.stderr === "string" ? attempt.value.stderr : undefined
    for (const item of attempt.actions) {
      const identity = issueActionIdentity(item)
      // A launched write has no outcome here to report (hh #38766): the detached child owns it, and its own `failed`
      // event on the issue is the notify. Only rows this process judged stay diagnostics.
      // hh 38978: a trailer the landing did not carry leaves the issue OPEN, so this skip is not a clean ending and
      // must reach the submitter the way a refusal does — queue diagnostics, not only the attempt log (@cto 5db8edbf).
      if (item.status === "skipped" && item.reason === "trailer-commit-superseded") {
        const tookBack = (item.superseding ?? []).map((sha) => sha.slice(0, 12)).join(", ")
        found.set(identity, {
          branch: item.branch,
          mergedEvent: item.mergedEvent,
          mergeSha: item.mergeSha,
          providerId: item.providerId,
          diagnostic: `${item.branch}@${item.mergeSha}: closing trailer commit ${String(item.commit ?? "?")} did not survive the landing — ${tookBack === "" ? "the landing changed nothing" : `${tookBack} took its change back`}; the issue was left open`,
        })
        continue
      }
      // hh #42881 (@cto 071ffd35): a pass whose budget did not reach an event asked its provider nothing. It is the
      // event's newest pass result, so an older pass's failure for it is no longer shown; it adds no failure of its own.
      if (item.status === "unavailable" && item.diagnostic.startsWith(ISSUE_EVENT_RECOVERY_BUDGET_SPENT)) {
        found.delete(identity)
        continue
      }
      if (options.includeRefusals && item.status === "ended" && item.refusal !== undefined) {
        const { reason, declarationCommit, log } = item.refusal
        found.delete(identity)
        found.set(refusedTargetIdentity(item, declarationCommit), {
          branch: item.branch,
          mergedEvent: item.mergedEvent,
          mergeSha: item.mergeSha,
          providerId: item.providerId,
          ...(item.submitted === undefined ? {} : { submitted: item.submitted }),
          refused: true,
          diagnostic: `${reason}\nDeclaration ${declarationCommit}; refusal note ${path}; provider log ${log}`,
        })
        continue
      }
      // A planned close is a placeholder, not a judgement about the issue (hh 41228): it settles before it is read.
      if (
        item.status === "skipped" ||
        item.status === "fulfilled" ||
        item.status === "launched" ||
        item.status === "pending" ||
        item.status === "not-attempted" ||
        item.status === "ended"
      ) {
        found.delete(identity)
        continue
      }
      found.set(identity, {
        branch: item.branch,
        mergedEvent: item.mergedEvent,
        mergeSha: item.mergeSha,
        providerId: item.providerId,
        ...(item.submitted === undefined ? {} : { submitted: item.submitted }),
        diagnostic:
          providerOutput === undefined || item.diagnostic.includes(`full provider output: ${providerOutput}`)
            ? item.diagnostic
            : `${item.diagnostic}; full provider output: ${providerOutput}`,
      })
    }
  }
  return [...found.values()]
}

/**
 * What the closer did with one component range a landing moved, said by name (29630, @cto 5a66fb46). Its outcome's
 * providerId is `component:<path>`, so a range read on a later attempt clears an earlier unresolved row.
 */
type ComponentUnread = Readonly<{
  unread: true
  component: string
  /** `unavailable` is a lost close until it is cured, so the attempt fails and is retried; `skipped` is a rule. */
  status: "unavailable" | "skipped" | "fulfilled"
  reason: "component-pin-unresolved" | "component-added" | "component-removed" | "component-read"
  diagnostic?: string
}>

/**
 * A trailer commit that did not survive its own landing (hh 38978): the landing's net diff over that commit's paths is
 * empty, so the change it names was reverted or removed again inside the same range. `superseding` names the commits
 * in the range that took the paths back, so a report can say which commit undid which.
 */
type Superseded = Readonly<{
  base: string
  landing: string
  superseding: readonly string[]
  /** `landing-empty` is the empty-commit case: nothing changed at all, so there is no commit to name. */
  why: "landing-empty" | "paths-taken-back"
}>

type ClosingReference = Readonly<{
  value: string
  commit: string
  trailer: string
  component?: string
  /** Present only when the commit's change did not survive: the closer leaves the issue open and says why. */
  superseded?: Superseded
  /** hh 44543: read from a body line Git did not treat as a trailer; the close says so when it lands. */
  bodyLine?: true
}>

/**
 * The paths one commit changed: against its first parent, a root commit against nothing. A merge is read against the
 * parent the landing's base already holds (hh 39213): a branch that merged main in before submit has main's later
 * landings on its first-parent side, and reading the merge against that parent named those landings as its own change
 * and then as the commits that took it back. Against the base-held parent, the merge's change is the branch's work.
 * A merge with no parent in the base keeps the first parent.
 */
async function changedPathsOf(git: GitRunner, commit: string, base: string) {
  const [, ...parents] = (await git(["rev-list", "--parents", "-n", "1", commit])).trim().split(" ")
  if (parents.length === 0) {
    const out = await git(["diff-tree", "--root", "--no-commit-id", "-r", "--name-only", "-z", "--no-renames", commit])
    return { paths: out.split("\0").filter((path) => path !== ""), against: undefined }
  }
  let against = parents[0] as string
  if (parents.length > 1) {
    for (const parent of parents) {
      if (await isAncestor(git, parent, base)) {
        against = parent
        break
      }
    }
  }
  const out = await git(["diff", "--name-only", "-z", "--no-renames", against, commit])
  return { paths: out.split("\0").filter((path) => path !== ""), against }
}

type Survival =
  | Readonly<{ survived: true; deliveredBy?: string }>
  | Readonly<{ survived: false; superseding: readonly string[]; why: "landing-empty" | "paths-taken-back" }>

/**
 * Whether a closing trailer's commit survived its landing (hh 38978, cdde7969): the landing's net diff, restricted to
 * the paths that commit changed, is not empty. An empty commit carries no paths of its own — seats use one to hold
 * nothing but a trailer — so for it the whole landing's net diff is the question instead (@cto 5db8edbf): a landing
 * that changed something closes, a landing that changed nothing closes nothing. The verdict is read from the same range
 * the trailers were read from, root or component, so a landing that reverted its own work cannot close what it did not
 * deliver.
 */
async function survivalOf(
  git: GitRunner,
  base: string,
  landing: string,
  commit: string,
  submitted?: string,
): Promise<Survival> {
  const { paths, against } = await changedPathsOf(git, commit, base)
  // `--literal-pathspecs` (@cto ea5c5f52): a path with `*`, `[` or a leading `:` is otherwise read as a glob or as
  // pathspec magic, which can match some other file and decide a reverted change survived.
  const same = async (left: string, right: string, scope = paths) =>
    left === right ||
    (await git([
      "--literal-pathspecs",
      "diff",
      "--ignore-submodules=none",
      "--name-only",
      "-z",
      "--no-renames",
      left,
      right,
      "--",
      ...scope,
    ])) === ""
  if (!(await same(base, landing))) return { survived: true }
  // An empty commit names no paths of its own, so no commit took anything back: the landing itself delivered nothing.
  if (paths.length === 0) return { survived: false, superseding: [], why: "landing-empty" }
  if (
    submitted !== undefined &&
    against !== undefined &&
    (await same(commit, submitted)) &&
    (await same(commit, base)) &&
    (await same(base, landing, []))
  ) {
    const touch = await git([
      "--literal-pathspecs",
      "log",
      "-1",
      "--first-parent",
      "--format=%H %P",
      base,
      "--",
      ...paths,
    ])
    const [delivery, parent] = touch.trim().split(" ")
    if (delivery && parent && !(await isAncestor(git, delivery, commit)) && (await same(against, parent))) {
      return { survived: true, deliveredBy: delivery }
    }
  }
  // `--full-history`, because default simplification prunes a commit whose path the tip no longer has — exactly the
  // supersession this reads for.
  const later = await git([
    "--literal-pathspecs",
    "log",
    "--format=%H",
    "--no-merges",
    "--full-history",
    `${commit}..${landing}`,
    "--",
    ...paths,
  ])
  return {
    survived: false,
    superseding: later
      .split("\n")
      .map((sha) => sha.trim())
      .filter((sha) => sha !== ""),
    why: "paths-taken-back",
  }
}

/**
 * The closing trailers in every component range a landing moved (29630, @cto 5a66fb46): each changed gitlink, from
 * its pin at the root range's base to its pin at the merge, nested components included. They are read from the queue
 * clone's own reference store for that component (`<queue clone>/<path>`), the store the landing's publication pushed
 * the component from, so nothing is fetched. A store or pin the clone cannot resolve is a named refusal, never a
 * skipped range, because a skipped range is a lost close. A component added or taken out by the landing has no range
 * of landed work; each is said by name too.
 */
async function* componentClosingReferences(
  git: GitRunner,
  store: string,
  from: string,
  to: string,
  branch: string,
  prefix = "",
): AsyncGenerator<ClosingReference | ComponentUnread, void> {
  for (const row of await gitlinkRows(git, from, to)) {
    const component = prefix === "" ? row.path : `${prefix}/${row.path}`
    if (row.oldMode !== "160000" || row.newMode !== "160000") {
      const added = row.oldMode !== "160000"
      yield {
        unread: true,
        component,
        status: "skipped",
        reason: added ? "component-added" : "component-removed",
        diagnostic: `${component} was ${added ? "added" : "taken out"} by this landing; it has no range of landed work to read`,
      }
      continue
    }
    const checkout = join(store, row.path)
    let old: string
    let unresolved: string | undefined
    try {
      old = (await git(["rev-parse", "--verify", "--end-of-options", `${from}:${row.path}`])).trim()
    } catch (cause) {
      old = ""
      unresolved = `its pin at ${from} cannot be read: ${String(cause)}`
    }
    const child = git.at(checkout)
    if (unresolved === undefined && !(await isRepositoryAt((cwd) => git.at(cwd), checkout))) {
      unresolved = `no component store at ${checkout}`
    }
    for (const pin of unresolved === undefined ? [old, row.sha] : []) {
      try {
        await child(["cat-file", "-e", `${pin}^{commit}`])
      } catch {
        // catch-cause-allow: `cat-file -e` answers "is this commit here" with its exit status alone, and absence is
        // the answer; it is reported below by store and sha as a named refusal, never dropped.
        unresolved = `${checkout} does not hold pin ${pin}`
        break
      }
    }
    if (unresolved !== undefined) {
      yield {
        unread: true,
        component,
        status: "unavailable",
        reason: "component-pin-unresolved",
        diagnostic: `${component} moved ${old === "" ? "?" : old}..${row.sha} and its closing trailers were not read: ${unresolved}`,
      }
      continue
    }
    for await (const reference of closingReferencesOf(child, [`${old}..${row.sha}`], branch)) {
      const survival = await survivalOf(child, old, row.sha, reference.commit)
      yield {
        ...reference,
        component,
        ...(survival.survived
          ? {}
          : { superseded: { base: old, landing: row.sha, superseding: survival.superseding, why: survival.why } }),
      }
    }
    yield { unread: true, component, status: "fulfilled", reason: "component-read" }
    yield* componentClosingReferences(child, checkout, old, row.sha, branch, component)
  }
}

/**
 * Trailer-shaped closing lines Git did not treat as trailers (hh 41103, first seen as hightea #41065): a `Closes:`
 * line is a trailer only inside Git's final trailer block, so a later paragraph such as `Co-Authored-By:` leaves it as
 * body text the closing reader never sees. Reading it here never authorizes a write; it names the line so a landing
 * that closed nothing cannot be reported fulfilled.
 */
async function orphanClosingLines(
  git: GitRunner,
  revisions: readonly string[],
  branch: string,
): Promise<Array<{ commit: string; trailer: string; value: string }>> {
  const lines: Array<{ commit: string; trailer: string; value: string }> = []
  for await (const reference of auditIssueReferencesOf(git, revisions, branch)) {
    if (reference.source !== "orphan-line" || reference.trailer === "Refs") continue
    lines.push({ commit: reference.commit, trailer: reference.trailer, value: reference.value })
  }
  return lines
}

async function closeMergedIssues(
  input: Readonly<{
    branches: readonly string[]
    staleCloses?: readonly StaleClose[]
    queue: string
    store: QueueLocation
    git: GitRunner
    projectRoot: string
    /**
     * The target this round published; every merge it delivered is its ancestor. Each declaration's ancestry is
     * proved against it, never the project root's local main, which a shared-main projection lets lag (hh 38606).
     */
    target: string
    workdir: string
    cwd: string
    env?: NodeJS.ProcessEnv
    /** The queue's own event identity (hh #39506), for the superseded-trailer event this path writes too. */
    eventActor?: string
    report: (message: string) => void
    stop?: AbortSignal
    knownQueue?: EventQueue
    /** The target's remote name, read only to name the repository on a superseded commit's event (38978). */
    remote?: string
    /** The issue-event edge, so a trailer the landing did not carry still leaves a merged event naming both commits. */
    launchEvent?: (input: IssueEventLaunchInput) => IssueEventLaunch
  }>,
): Promise<Readonly<{ outcomes: Array<Record<string, unknown>>; queue?: EventQueue }>> {
  const outcomes: Array<Record<string, unknown>> = []
  let completed = input.knownQueue
  // Each key's close in this round: true closed, false failed (29630).
  const closedKeys = new Map<string, boolean>()
  // The repository's own URL, read once, only to name it on an event for a superseded trailer (38978).
  let eventUrl: string | undefined
  let eventUrlUnreadable: string | undefined
  // Whether each landing's own declaration carries the `event` verb, read once per merge.
  const eventDeclared = new Map<string, boolean>()
  const staleByBranch = Map.groupBy(input.staleCloses ?? [], ({ branch }) => branch)

  // hh #43114 (@cto 1eecb143): a close an earlier pass owes runs before the rest. A catch-up names 258+ branches and a
  // stop mid-pass is normal, so walking them in merge order left #42867's resumed close at 178th, behind the stop.
  const owed = (branch: string): number => Number(staleByBranch.has(branch))
  for (const branch of [...new Set(input.branches)].toSorted((a, b) => owed(b) - owed(a))) {
    if (input.stop?.aborted) return { outcomes, queue: completed }
    try {
      const reading = await readBranchHistory(input.store, input.queue, branch)
      const history = reading.history
      if (history === undefined) throw new Error(`post-merge named branch ${branch} has no event history`)
      const segments = enumerateChangeSegments(history.events, reading.ref, input.store.repo)
      // A planned close names no event yet (hh 41228): it resumes every merged segment of its branch, the way a
      // stop-aborted resolve does, and is never treated as a replay scoped to one close.
      const branchStale = staleByBranch.get(branch) ?? []
      const resumeWhole = branchStale.filter(({ mergedEvent }) => mergedEvent === "")
      const staleByEvent = Map.groupBy(
        branchStale.filter(({ mergedEvent }) => mergedEvent !== ""),
        ({ mergedEvent }) => mergedEvent,
      )
      let mergedSegments = 0
      for (const segment of segments) {
        if (segment.state.status !== "merged" || segment.state.ending?.kind !== "merged") continue
        mergedSegments++
        const mergedEvent = segment.events.findLast((event) => event.type === "merged")
        const mergeSha = segment.state.merge
        if (mergedEvent === undefined || mergeSha === undefined) {
          throw new Error(`${branch}: merged segment ${segment.opened} has no actual merged event or merge SHA`)
        }
        const entries = [...(staleByEvent.get(mergedEvent.id) ?? []), ...resumeWhole]
        const selected = new Set(entries.map(({ providerId }) => providerId))
        // A resume entry names no close, so scoping the attempt to it would skip the close it exists to run.
        const scoped =
          staleByEvent.size > 0 && resumeWhole.length === 0 && entries.every((entry) => entry.resume !== true)
        if (scoped && selected.size === 0) continue
        try {
          const observed = trailer(mergedEvent, "Reason") === `observed on target at ${mergeSha}`
          if (observed && !(await isAncestor(input.git, segment.head, mergeSha))) {
            throw new Error(
              `${branch}@${mergeSha}: submitted head ${segment.head} is not an ancestor of its observed delivery`,
            )
          }
          const phase = segment.events.findLast(
            (event) => event.type === "merging" && trailer(event, "Base") !== undefined,
          )
          const base = observed
            ? trailer(mergedEvent, "Base")
            : phase === undefined
              ? undefined
              : trailer(phase, "Base")
          const pinnedBlob = (
            await input.git(["ls-tree", "--format=%(objectname)", mergeSha, "--", "issues.yml"])
          ).trim()
          if (pinnedBlob === "") {
            outcomes.push({
              branch,
              mergedEvent: mergedEvent.id,
              mergeSha,
              providerId: "",
              status: "skipped",
              reason: "issues.yml absent at the delivered merge",
            })
            continue
          }
          if (base === undefined || base === "") {
            const diagnostic = `${branch}@${mergeSha}: actual merged commit has no provable historical base; only the known submitted commit was inspected, no introduced range was invented`
            let references = 0
            for await (const reference of closingReferencesOf(input.git, ["-1", segment.head], branch)) {
              references++
              outcomes.push({
                branch,
                mergedEvent: mergedEvent.id,
                mergeSha,
                providerId: issueProviderId(mergeSha, "resolve", undefined, reference.value),
                status: "failed",
                reason: "missing-base",
                raw: reference.value,
                diagnostic,
              })
            }
            if (references === 0) {
              outcomes.push({
                branch,
                mergedEvent: mergedEvent.id,
                mergeSha,
                providerId: "",
                status: "unavailable",
                reason: "missing-base",
                diagnostic,
              })
            }
            input.report(diagnostic)
            continue
          }
          const rawCommitterTime = (await input.git(["show", "-s", "--format=%cI", mergeSha])).trim()
          if (rawCommitterTime === "" || Number.isNaN(Date.parse(rawCommitterTime))) {
            throw new Error(`${branch}@${mergeSha}: actual merge committer time is unreadable`)
          }
          const committerTime = new Date(rawCommitterTime).toISOString()
          for (const event of history.events) {
            const applied = readIssueEffect(event)
            if (
              applied?.mergedEvent === mergedEvent.id &&
              applied.mergeSha === mergeSha &&
              applied.declaration.blob !== pinnedBlob
            ) {
              throw new Error(
                `${branch}@${mergeSha}: applied declaration blob ${applied.declaration.blob} differs from pinned ${pinnedBlob}`,
              )
            }
          }
          const references = async function* (): AsyncGenerator<ClosingReference | ComponentUnread, void> {
            yield* closingReferencesOf(input.git, [`${base}..${observed ? segment.head : mergeSha}`], branch)
            if (observed && mergeSha !== segment.head) yield* closingReferencesOf(input.git, ["-1", mergeSha], branch)
            // hh 44543 (@cto 184cf09e): a closing line a later paragraph pushed out of the trailer block closes too.
            // After the trailers, so a value both carry is closed once, as a trailer.
            yield* bodyLineClosingReferencesOf(input.git, [`${base}..${observed ? segment.head : mergeSha}`], branch)
            if (observed && mergeSha !== segment.head) {
              yield* bodyLineClosingReferencesOf(input.git, ["-1", mergeSha], branch)
            }
            // 29630: every component range this landing moved, from the same base the root range starts at.
            yield* componentClosingReferences(input.git, input.store.repo, base, mergeSha, branch)
          }
          const refs = references()
          // One raw value is resolved once per landing, wherever it appears (root or component, @cto 5a66fb46).
          const resolvedRaw = new Set<string>()
          let closingReferences = 0
          for await (const reference of refs) {
            closingReferences++
            if (input.stop?.aborted) return { outcomes, queue: completed }
            if ("unread" in reference) {
              outcomes.push({
                branch,
                mergedEvent: mergedEvent.id,
                mergeSha,
                providerId: `component:${reference.component}`,
                status: reference.status,
                reason: reference.reason,
                component: reference.component,
                ...(reference.diagnostic === undefined ? {} : { diagnostic: reference.diagnostic }),
              })
              if (reference.status === "unavailable") input.report(`${branch}@${mergeSha}: ${reference.diagnostic}`)
              continue
            }
            if (resolvedRaw.has(reference.value)) continue
            resolvedRaw.add(reference.value)
            // hh 38978: a closing trailer whose commit the landing did not carry closes nothing. Decided before the
            // no-resend record, because a landing that reverted its own work is not a delivery of that work.
            const landing = observed ? segment.head : mergeSha
            const survival =
              reference.component === undefined
                ? await survivalOf(input.git, base, landing, reference.commit, observed ? undefined : segment.head)
                : undefined
            const superseded =
              reference.superseded ??
              (survival === undefined || survival.survived
                ? undefined
                : { base, landing, superseding: survival.superseding, why: survival.why })
            if (superseded !== undefined) {
              if (scoped) continue
              const tookBack =
                superseded.why === "landing-empty"
                  ? "the landing itself changed nothing"
                  : superseded.superseding.length === 0
                    ? "a later commit in the range"
                    : superseded.superseding.map((sha) => sha.slice(0, 12)).join(", ")
              const where = reference.component === undefined ? "" : ` in ${reference.component}`
              const said = `${branch}@${mergeSha}: ${reference.trailer}: ${reference.value} on ${reference.commit}${where} did not survive this landing — ${tookBack} took its change back; the issue is left open`
              input.report(said)
              let recorded: string | undefined
              // The same declaration that lets `merged` be written at all (recordMergedEvents), read here so a
              // project that declares no `event` verb is said plainly instead of failing inside the child.
              if (eventDeclared.get(mergeSha) === undefined) {
                try {
                  eventDeclared.set(mergeSha, await declaresEvent(input.git, mergeSha))
                } catch (cause) {
                  eventDeclared.set(mergeSha, false)
                  input.report(
                    `${branch}@${mergeSha}: issues.yml at the merge is unreadable, so the superseded-trailer event for ${reference.value} was not written: ${String(cause)}`,
                  )
                }
              }
              if (
                input.launchEvent !== undefined &&
                input.remote !== undefined &&
                eventDeclared.get(mergeSha) === true
              ) {
                if (eventUrl === undefined && eventUrlUnreadable === undefined) {
                  try {
                    eventUrl = await remoteUrl(input.git, input.remote)
                  } catch (cause) {
                    eventUrlUnreadable = String(cause)
                  }
                }
                if (eventUrl === undefined) {
                  input.report(
                    `${branch}@${mergeSha}: the superseded-trailer event for ${reference.value} was not written: remote ${input.remote} has no readable URL: ${String(eventUrlUnreadable)}`,
                  )
                } else {
                  const launch = input.launchEvent({
                    kind: "merged",
                    issue: reference.value,
                    source: mergedEventSource(eventUrl, mergeSha),
                    text: said,
                    opId: `${mergedEventOperationId(mergeSha)}-superseded-${reference.commit.slice(0, 12)}`,
                    projectRoot: input.projectRoot,
                    declaration: { repository: input.store.repo, commit: mergeSha, target: input.target },
                    cwd: input.cwd,
                    workdir: input.workdir,
                    env: input.env ?? process.env,
                    ...(input.eventActor === undefined ? {} : { actor: input.eventActor }),
                  })
                  recorded = launch.launched ? launch.log : undefined
                  if (!launch.launched) {
                    input.report(
                      `${branch}@${mergeSha}: the superseded-trailer event for ${reference.value} was not launched: ${launch.why}`,
                    )
                  }
                }
              }
              outcomes.push({
                branch,
                mergedEvent: mergedEvent.id,
                mergeSha,
                providerId: `${trailerEffectId(mergeSha, "close", "completed", reference.value)}-superseded`,
                status: "skipped",
                reason: "trailer-commit-superseded",
                commit: reference.commit,
                superseding: superseded.superseding,
                ...(reference.component === undefined ? {} : { component: reference.component }),
                ...(recorded === undefined ? {} : { log: recorded }),
              })
              continue
            }
            // 29630 (@cto baa5a4f1): the no-resend record is keyed on the merge and the trailer value it carries, and is
            // read before resolve, so an issue the provider re-keyed after a human reopened it is not closed again.
            const trailerId = trailerEffectId(mergeSha, "close", "completed", reference.value)
            completed = await readEventQueue(input.store, input.queue, { knownQueue: completed })
            const answered = completed.issueEffects[trailerId]
            if (answered !== undefined) {
              if (answered.effect.declaration.blob !== pinnedBlob) {
                throw new Error(
                  `${branch}@${mergeSha}: applied declaration blob ${answered.effect.declaration.blob} differs from pinned ${pinnedBlob}`,
                )
              }
              outcomes.push({
                branch,
                mergedEvent: mergedEvent.id,
                mergeSha,
                providerId: trailerId,
                status: "fulfilled",
              })
              continue
            }
            const resolveCall = {
              verb: "resolve",
              stderr: reportedProviderStderr(input.report),
              projectRoot: input.projectRoot,
              // The queue's own clone holds the delivered merge; the project root may not have fetched it yet (38780).
              declarationRepository: input.store.repo,
              declarationCommit: mergeSha,
              targetCommit: input.target,
              cwd: input.cwd,
              env: input.env,
              timeoutMs: UPDATE_TIMEOUT_MS,
              signal: input.stop,
              noProgressTimeoutMs: UPDATE_TIMEOUT_MS,
            } as const
            const resolved = await readProviderWithGate(input.stop, () =>
              runIssuesVerb({ ...resolveCall, args: [reference.value] }),
            )
            // #39332: a closing trailer keeps the path its issue was filed at, and `km mv` retires that path. The
            // issue still exists under its id, so the id from the recorded raw is resolved before this round fails.
            const movedId = resolved.ok ? undefined : issueIdOfReference(reference.value)
            const moved =
              movedId === undefined
                ? undefined
                : await readProviderWithGate(input.stop, () => runIssuesVerb({ ...resolveCall, args: [movedId] }))
            const answer = resolved.ok ? resolved : moved?.ok === true ? moved : undefined
            if (answer === undefined) {
              const providerId = issueProviderId(mergeSha, "resolve", undefined, reference.value)
              const recorded = resolved.ok ? "" : resolved.message
              const diagnostic =
                moved === undefined || moved.ok || movedId === undefined
                  ? recorded
                  : `${recorded}; by issue id ${movedId}: ${moved.message}`
              outcomes.push({
                branch,
                mergedEvent: mergedEvent.id,
                mergeSha,
                providerId,
                status: "failed",
                diagnostic,
                raw: reference.value,
              })
              input.report(`issuesProvider.resolve failed for ${branch}@${mergeSha}: ${diagnostic}`)
              continue
            }
            if (!resolved.ok && movedId !== undefined) {
              input.report(
                `${branch}@${mergeSha}: ${reference.value} no longer resolves; the trailer's issue id ${movedId} was resolved instead`,
              )
            }
            const keys = (answer.envelope.result as { keys: string[] }).keys
            // Resolving this same raw reference again clears its earlier derived failure,
            // independently of the opaque keys it now names. No applied effect is granted.
            outcomes.push({
              branch,
              mergedEvent: mergedEvent.id,
              mergeSha,
              providerId: issueProviderId(mergeSha, "resolve", undefined, reference.value),
              raw: reference.value,
              status: "fulfilled",
            })
            let keysClosed = true
            let declaration: Readonly<{ repository: string; commit: string }> | undefined
            const recovered = new Map<string, string>()
            let selectedHere = false
            for (const key of keys) {
              // km's operation id stays per key, so a provider replay inside its window is still one close.
              const providerId = issueProviderId(mergeSha, "close", "completed", key)
              const retry = selected.has(providerId)
              selectedHere ||= retry
              const earlier = closedKeys.get(providerId)
              if (earlier !== undefined) {
                if (!earlier) keysClosed = false
                continue
              }
              completed = await readEventQueue(input.store, input.queue, { knownQueue: completed })
              // An effect recorded per key before 29630 still answers that key for this merge.
              const fulfilled = completed.issueEffects[providerId]
              if (fulfilled !== undefined) {
                if (fulfilled.effect.declaration.blob !== pinnedBlob) {
                  throw new Error(
                    `${branch}@${mergeSha}: applied declaration blob ${fulfilled.effect.declaration.blob} differs from pinned ${pinnedBlob}`,
                  )
                }
                closedKeys.set(providerId, true)
                if (!scoped || retry) {
                  outcomes.push({ branch, mergedEvent: mergedEvent.id, mergeSha, providerId, status: "fulfilled" })
                }
                continue
              }
              if (scoped && !retry) {
                keysClosed = false
                continue
              }
              const closeIdentity = input.eventActor === undefined
                ? undefined
                : queueActorEnvironment(input.env ?? process.env, input.eventActor)
              if (closeIdentity !== undefined && "why" in closeIdentity) {
                closedKeys.set(providerId, false)
                keysClosed = false
                outcomes.push({ branch, mergedEvent: mergedEvent.id, mergeSha, providerId, status: "failed", diagnostic: closeIdentity.why })
                input.report(`issuesProvider.close ${JSON.stringify(key)} not attempted for ${branch}@${mergeSha}: ${closeIdentity.why}`)
                continue
              }
              const closeCall = {
                verb: "close",
                args: [key, "completed"],
                id: providerId,
                stderr: reportedProviderStderr(input.report),
                projectRoot: input.projectRoot,
                declarationRepository: input.store.repo,
                declarationCommit: mergeSha,
                targetCommit: input.target,
                cwd: input.cwd,
                env: closeIdentity?.env ?? input.env,
                signal: input.stop,
                timeoutMs: UPDATE_TIMEOUT_MS,
                noProgressTimeoutMs: UPDATE_TIMEOUT_MS,
              } as const
              const closed = await readProviderWithGate(input.stop, () => runIssuesVerb(closeCall))
              if (!closed.ok && ISSUE_ALREADY_ENDED.test(closed.message)) {
                // #39332: the replay's intent already holds — another closer ended the issue, or this merge's own
                // earlier attempt did — so the answer is a no-op success, not a provider failure that carries the
                // branch and re-escalates a close that already applied.
                input.report(
                  `${branch}@${mergeSha}: ${JSON.stringify(key)} is already ended, so the close replay is a no-op success`,
                )
                closedKeys.set(providerId, true)
                if (scoped) recovered.set(providerId, key)
                else outcomes.push({ branch, mergedEvent: mergedEvent.id, mergeSha, providerId, status: "fulfilled" })
                continue
              }
              if (!closed.ok) {
                const diagnostic = closed.message
                // A retry of this key can carry an identity that moved since the attempt that landed it: the
                // provider then refuses the id because the request recorded under it differs, and no effect was
                // written (the attempt died between the apply and its record). A fresh, deterministic id settles
                // it without re-deciding anything: closing an issue this merge already closed answers no-change,
                // and an issue still open is closed now, which is the same intent. One retry per key per attempt,
                // and the recorded effect below is what stops the carrying.
                let failure = diagnostic
                if (STATE_OPERATION_ID_MOVED.test(diagnostic)) {
                  const settled = await readProviderWithGate(input.stop, () =>
                    runIssuesVerb({ ...closeCall, id: `${providerId}${SETTLED_RETRY_SUFFIX}` }),
                  )
                  if (settled.ok) {
                    declaration = settled.envelope.declaration
                    if (scoped) recovered.set(providerId, key)
                    else {
                      closedKeys.set(providerId, true)
                      outcomes.push({ branch, mergedEvent: mergedEvent.id, mergeSha, providerId, status: "fulfilled" })
                    }
                    continue
                  }
                  // The retry's own failure is part of this attempt's evidence: the first refusal alone cannot say
                  // whether the retry was refused, lost, or never landed, and swallowing it hid why a carried branch
                  // never settled (#38952).
                  failure = `${diagnostic}; settled retry: ${settled.message}`
                }
                closedKeys.set(providerId, false)
                keysClosed = false
                outcomes.push({
                  branch,
                  mergedEvent: mergedEvent.id,
                  mergeSha,
                  providerId,
                  status: "failed",
                  diagnostic: failure,
                })
                input.report(`issuesProvider.close ${JSON.stringify(key)} failed for ${branch}@${mergeSha}: ${failure}`)
                continue
              }
              declaration = closed.envelope.declaration
              if (scoped) recovered.set(providerId, key)
              else {
                closedKeys.set(providerId, true)
                outcomes.push({ branch, mergedEvent: mergedEvent.id, mergeSha, providerId, status: "fulfilled" })
              }
            }
            if (survival?.survived && survival.deliveredBy !== undefined && keysClosed) {
              input.report(
                `${branch}@${mergeSha}: ${reference.trailer}: ${reference.value} already on ${input.queue} since ${survival.deliveredBy}`,
              )
            }
            if (reference.bodyLine === true && keysClosed) {
              input.report(
                `${branch}@${mergeSha}: ${reference.trailer}: ${reference.value} at ${reference.commit} closed from a ` +
                  "body line, not a trailer (a later paragraph, often Co-Authored-By, ends Git's trailer block)",
              )
            }
            // A trailer effect requires proof for every key. Scoped recovery can still prove each close it applied.
            if (scoped && !selectedHere) continue
            const effects: Array<{ providerId: string; issueKey: string; trailer?: string }> = [
              ...[...recovered].map(([providerId, issueKey]) => ({ providerId, issueKey })),
              { providerId: trailerId, issueKey: keys.join(" "), trailer: reference.value },
            ]
            for (const effect of effects) {
              const { providerId } = effect
              if (effect.trailer !== undefined && !keysClosed) continue
              try {
                const declarationBlob =
                  declaration === undefined
                    ? pinnedBlob
                    : (
                        await input.git.at(declaration.repository)(["rev-parse", `${declaration.commit}:issues.yml`])
                      ).trim()
                if (declarationBlob === "") throw new Error(`issues.yml blob is unreadable at ${declaration?.commit}`)
                const issueEffect: AppliedIssueEffect = {
                  kind: "issue-effect-v1",
                  mergedEvent: mergedEvent.id,
                  mergeSha,
                  mergeCommitterTime: committerTime,
                  verb: "close",
                  semanticEnding: "completed",
                  ...effect,
                  declaration: { path: "issues.yml", blob: declarationBlob },
                }
                try {
                  await writeQueueEvent(input.store, input.queue, {
                    type: "notified",
                    at: new Date(),
                    by: "yrd-run",
                    issueEffect,
                  })
                } catch (error) {
                  // A rival append or lost publication reply can already have fulfilled this identity.
                  completed = await readEventQueue(input.store, input.queue, { knownQueue: completed })
                  if (completed.issueEffects[providerId] === undefined) throw error
                }
                outcomes.push({
                  branch,
                  mergedEvent: mergedEvent.id,
                  mergeSha,
                  providerId,
                  status: "fulfilled",
                })
                if (effect.trailer === undefined) closedKeys.set(providerId, true)
              } catch (error) {
                keysClosed = false
                const diagnostic = `provider succeeded but applied effect could not be recorded: ${String(error)}`
                outcomes.push({
                  branch,
                  mergedEvent: mergedEvent.id,
                  mergeSha,
                  providerId,
                  status: "record-failed",
                  diagnostic,
                })
                input.report(`${branch}@${mergeSha}: ${diagnostic}`)
              }
            }
          }
          if (input.stop?.aborted) return { outcomes, queue: completed }
          // A closing line Git did not treat as a trailer, and whose value names no issue, yields no reference at
          // all (a body line that names one closes since hh 44543). Saying so is the difference between "closed" and
          // "nobody closed it" (hh 41103, first seen as hightea #41065: the issue stayed todo while the merge said
          // succeeded).
          const stranded =
            closingReferences === 0
              ? [
                  ...(await orphanClosingLines(input.git, [`${base}..${observed ? segment.head : mergeSha}`], branch)),
                  ...(observed && mergeSha !== segment.head
                    ? await orphanClosingLines(input.git, ["-1", mergeSha], branch)
                    : []),
                ]
              : []
          if (stranded.length > 0) {
            const diagnostic =
              `${branch}@${mergeSha}: closer did not run: ` +
              stranded
                .map(
                  ({ commit, trailer, value }) => `${trailer}: ${value} at ${commit} is outside the Git trailer block`,
                )
                .join("; ") +
              " (a later paragraph, often Co-Authored-By, ends the block); the issue is left open. " +
              "CURE: put Closes: in the same last paragraph as Co-Authored-By, with no blank line between them."
            outcomes.push({
              branch,
              mergedEvent: mergedEvent.id,
              mergeSha,
              providerId: "",
              status: "failed",
              diagnostic,
            })
            input.report(diagnostic)
          } else {
            outcomes.push({ branch, mergedEvent: mergedEvent.id, mergeSha, providerId: "", status: "fulfilled" })
          }
        } catch (error) {
          const diagnostic = String(error)
          outcomes.push({ branch, mergedEvent: mergedEvent.id, mergeSha, providerId: "", status: "failed", diagnostic })
          input.report(`${branch}@${mergeSha}: issue close failed: ${diagnostic}`)
        }
      }
      if (input.stop?.aborted) return { outcomes, queue: completed }
      if (mergedSegments === 0) {
        const observed =
          segments.length === 0
            ? "0 segments"
            : segments.map((segment) => `${segment.opened.slice(0, 12)}:${segment.state.status}`).join(", ")
        const diagnostic =
          `${branch}: post-merge close read no merged segment (${observed}); ` +
          `the next attempt or startup recovery retries once the merged event is visible`
        outcomes.push({
          branch,
          mergedEvent: "",
          mergeSha: "",
          providerId: "",
          status: "unavailable",
          reason: "no-merged-segment",
          diagnostic,
        })
        input.report(diagnostic)
        continue
      }
      outcomes.push({ branch, mergedEvent: "", mergeSha: "", providerId: "", status: "fulfilled", phase: "complete" })
    } catch (error) {
      const diagnostic = String(error)
      outcomes.push({ branch, mergedEvent: "", mergeSha: "", providerId: "", status: "unavailable", diagnostic })
      input.report(`${branch}: issue close history unavailable: ${diagnostic}`)
    }
  }
  return { outcomes, queue: completed }
}

/** Whether issues.yml at `commit` declares `event`, read with the interface's own parser. */
async function declaresEvent(git: GitRunner, commit: string): Promise<boolean> {
  const blob = (await git(["ls-tree", "--format=%(objectname)", commit, "--", ISSUES_DECLARATION_PATH])).trim()
  if (blob === "") return false
  const text = await git(["cat-file", "blob", blob])
  return parseIssuesDeclaration(text, `${commit}:${ISSUES_DECLARATION_PATH}`).event !== undefined
}

/**
 * The verbs the `issues.yml` at `commit` declares; undefined when the repository declares none. A queue with no
 * declaration does not use the issues interface (hh 41193's ruling reads "each issues.yml"), so absence is no gap.
 */
async function declaredIssueVerbs(git: GitRunner, commit: string): Promise<ReadonlySet<string> | undefined> {
  const blob = (await git(["ls-tree", "--format=%(objectname)", commit, "--", ISSUES_DECLARATION_PATH])).trim()
  if (blob === "") return undefined
  const text = await git(["cat-file", "blob", blob])
  const declaration = parseIssuesDeclaration(text, `${commit}:${ISSUES_DECLARATION_PATH}`)
  return new Set(Object.keys(declaration).filter((key) => key !== "createOptional"))
}

/**
 * The verbs Yrd's own queue calls on every change, and what a missing one costs (hh 41193, @cto 6f03b379). The
 * list is the ruling's: `event` loses merged and submitted events, `receipt` only holds startup recovery.
 */
const CALLED_ISSUE_VERBS: ReadonlyArray<Readonly<{ verb: string; cause: string; cure: string; losesEvents: boolean }>> =
  [
    {
      verb: "event",
      cause: "the issues provider declares no event verb, so merged and submitted events are skipped",
      cure: "declare event with the km event add argv; hh-dev's issues.yml is the reference shape",
      losesEvents: true,
    },
    {
      verb: "receipt",
      cause:
        "the issues provider declares no receipt verb, so startup recovery holds events it cannot confirm or replay",
      cure: "hh 41167: km answers the receipt envelope and issues.yml declares receipt",
      losesEvents: false,
    },
  ]

/** Every verb Yrd calls that `declared` omits, one cause each. Undefined when the declaration carries them all. */
export function missingIssueVerbs(
  declared: ReadonlySet<string>,
  repository: string,
  now: Date = new Date(),
): MissingIssueVerbs | undefined {
  const causes = CALLED_ISSUE_VERBS.filter((row) => !declared.has(row.verb)).map((row) => ({ ...row, repository }))
  if (causes.length === 0) return undefined
  return { at: now.toISOString(), causes }
}

/** One line for the service log in place of a diagnostic per event: each missing verb, its repository, and its cure. */
export function missingIssueVerbsLine(missing: MissingIssueVerbs): string {
  const causes = missing.causes
    .map(
      (row) =>
        `${row.verb === ISSUES_DECLARATION_GAP_VERB ? row.cause : `${row.verb} in ${row.repository} because ${row.cause}`} (${row.cure === undefined ? "NO CURE NAMED" : `cure: ${row.cure}`})${row.losesEvents ? "" : ", holds events only"}`,
    )
    .join("; ")
  return `issues declaration: ${String(missing.causes.length)} verb(s) Yrd calls are not declared: ${causes}`
}

/**
 * A declaration that exists and cannot be read or parsed, as a gap that loses events (hh 41193, @cto 50acc379):
 * nobody can tell whether `event` is declared, so assuming it is would be the silent case. It names the target and
 * the error, and its cure is the declaration itself.
 */
export function unreadableIssueDeclaration(
  target: string,
  repository: string,
  error: unknown,
  now: Date = new Date(),
): MissingIssueVerbs {
  return {
    at: now.toISOString(),
    causes: [
      {
        verb: ISSUES_DECLARATION_GAP_VERB,
        repository,
        cause: `${ISSUES_DECLARATION_PATH} at ${target} is unreadable: ${String(error)}`,
        cure: "fix the declaration",
        losesEvents: true,
      },
    ],
  }
}

/** The start-time declaration gap: the verbs it omits, or the unreadable declaration itself. Never throws. */
export async function declarationGap(
  git: GitRunner,
  target: string,
  repository: string,
  now: Date = new Date(),
): Promise<MissingIssueVerbs | undefined> {
  try {
    const declared = await declaredIssueVerbs(git, target)
    return declared === undefined ? undefined : missingIssueVerbs(declared, repository, now)
  } catch (error) {
    return unreadableIssueDeclaration(target, repository, error, now)
  }
}

/**
 * The `source` a `merged` event carries: the repository as the queue's name spells it, at the merge's 40-hex sha, e.g.
 * `github.com/beorn/hh-dev@<sha>` (operator ruling absorbed in #31194). km reads it with `parseEventRef`, the one
 * parser; #31194 acceptance row 6 holds the test that proves this form against it.
 */
export function mergedEventSource(url: string, mergeSha: string): string {
  return issueEventSource(url, mergeSha)
}

/**
 * The operation id a `merged` event is written under, so a retry writes nothing. km keys its replay record by a ref
 * named after the id, one ref segment with no colon, so the ruled `yrd:<kind>:<sha>` (@cto 721b42d7 condition 2) is
 * spelled with dashes; #31194 acceptance row 4 holds the test that proves this id against km's rule.
 */
/** A receipt read the provider's own process failed: km down, refusing reads, or crashed. */
const PROVIDER_UNREACHABLE = /yrd-issues-provider-failed: receipt (\S+)/u

/** How long one event may be held because the provider is unreachable before health pages (hh 41283). */
export const ISSUE_PROVIDER_OUTAGE_PAGES_AFTER_MS = 30 * 60_000

/**
 * Stamp a recovery answer with the instant this service first saw the provider unreachable for that event, and
 * forget the instant on any other answer. The stamp is what lets health tell one failed pass from a long outage.
 */
export function stampProviderOutage<A extends { status: string; diagnostic?: unknown }>(
  since: Map<string, number>,
  key: string,
  action: A,
  nowMs: number,
): A & { heldSince?: string } {
  if (action.status !== "unavailable" || !PROVIDER_UNREACHABLE.test(String(action.diagnostic))) {
    since.delete(key)
    return action
  }
  const first = since.get(key) ?? nowMs
  since.set(key, first)
  return { ...action, heldSince: new Date(first).toISOString() }
}

/**
 * Why startup recovery holds an event, and the cure in flight for it (hh 41164, @cto 64e0fb67). A cause that is
 * not in this table has no named cure, and the queue's health says so.
 */
const HELD_CAUSES: ReadonlyArray<Readonly<{ match: RegExp; cause: string; cure: string }>> = [
  // hh 41283 (@cto 5a234489): km being down for a pass is not a fault of the event. The next pass asks again, so
  // health stays healthy; an event still held this way after ISSUE_PROVIDER_OUTAGE_PAGES_AFTER_MS loses the cure.
  {
    match: PROVIDER_UNREACHABLE,
    cause: "the issues provider was unreachable for the receipt read",
    cure: "none needed: the next pass asks again; held this way for 30 minutes, it pages",
  },
  {
    match: /yrd-issues-verb-unsupported: receipt\b/u,
    cause: "the issues provider declares no receipt verb",
    cure: "hh 41167: km answers the receipt envelope and issues.yml declares receipt",
  },
  // hh 41283 (@dev/5 05:21): a writer lock gone without recorded custody is a question for the receipt read, not a
  // fault of the event. An applied answer settles it with no replay and no custody. Keep this match exact to the
  // unrecorded-custody phrase: any other custody loss must keep its own words and stay loud.
  {
    match: /no local writer lock at .*; prior writer custody was not recorded here/u,
    cause: "the event's writer lock is gone, so its prior writer custody cannot be proven",
    cure: "hh 41167: a declared receipt read answers whether the dead writer delivered this event; an answer of applied settles it, and a certified absence redelivers it under a fresh lock",
  },
  {
    match: /retained openings describe different requests for this original operation key/u,
    cause: "one head was submitted twice for a different issue or by a different author",
    cure: "hh 41168: the submitted key cannot tell the two requests apart; withdraw one and submit a new head",
  },
  // hh 41167 (@cto 3f599708): neither of these is a fault. The answer is not provable yet, and the next recovery asks.
  {
    match: /not yet provable: the original write's attempt window ends at /u,
    cause: "the event's write could still be inside its attempt window",
    cure: "none needed: the next recovery asks once the window has ended",
  },
  // hh 41249 (@cto 0837277b): a slow provider is not a fault of the event either; both are asked again next pass.
  {
    match: /receipt read timed out after /u,
    cause: `receipt read timed out after ${ISSUE_EVENT_EDGE_TIMEOUT_MS / 1000} s (km slow)`,
    cure: "none needed: the next pass asks again; hh 41212 owns km's read latency",
  },
  {
    match: /recovery budget spent: /u,
    cause: "recovery budget spent; the next pass continues",
    cure: "none needed: a pass spends at most its budget on receipt reads, and the next pass continues oldest first",
  },
  {
    match: /provider refused the receipt: /u,
    cause: "the issues provider could not yet prove the event applied or absent",
    cure: "none needed: the next recovery asks again; each diagnostic names the bound that was not proven",
  },
]

/** The held causes a later pass of the same service can cure by asking again (hh 41249). */
const ASKED_AGAIN_NEXT_PASS =
  /recovery budget spent: |receipt read timed out after |provider refused the receipt: |not yet provable: the original write's attempt window ends at |yrd-issues-provider-failed: receipt /u

/** Group the recovery actions that were held, by cause. Count 0 when recovery held nothing, never undefined (hh 42551). */
export function heldIssueEvents(actions: readonly Record<string, unknown>[], now: Date = new Date()): HeldIssueEvents {
  const rows = new Map<string, { cause: string; count: number; cure?: string }>()
  let count = 0
  for (const action of actions) {
    if (action.recovery !== true || (action.status !== "unavailable" && action.status !== "failed")) continue
    count++
    const diagnostic = typeof action.diagnostic === "string" ? action.diagnostic : ""
    let known = HELD_CAUSES.find((row) => row.match.test(diagnostic))
    // A long outage is a fault someone must cure: it names the provider and keeps no cure, so health pages.
    const heldSince = typeof action.heldSince === "string" ? Date.parse(action.heldSince) : Number.NaN
    const outage =
      known?.match === PROVIDER_UNREACHABLE && now.getTime() - heldSince >= ISSUE_PROVIDER_OUTAGE_PAGES_AFTER_MS
        ? `the issues provider ${PROVIDER_UNREACHABLE.exec(diagnostic)?.[1] ?? ""} has been unreachable for over 30 minutes`
        : undefined
    if (outage !== undefined) known = undefined
    // An unknown cause keeps its own words, without the one event's key, shas and evidence path.
    const cause =
      outage ??
      known?.cause ??
      (diagnostic
        .replace(typeof action.providerId === "string" && action.providerId !== "" ? `${action.providerId}: ` : "", "")
        .replace(/; (?:evidence|no local writer lock at) .*$/u, "")
        .replace(/\b[0-9a-f]{40}\b/gu, "<commit>")
        .slice(0, 200) ||
        "no diagnostic was recorded")
    const row = rows.get(cause) ?? { cause, count: 0, ...(known === undefined ? {} : { cure: known.cure }) }
    row.count++
    rows.set(cause, row)
  }
  if (count === 0) return { count: 0, at: now.toISOString(), causes: [] }
  return { count, at: now.toISOString(), causes: [...rows.values()].sort((a, b) => b.count - a.count) }
}

/** One line for the service log in place of every held event's own diagnostic. */
export function heldIssueEventsLine(held: HeldIssueEvents): string {
  const causes = held.causes
    .map(
      (row) =>
        `${String(row.count)} because ${row.cause} (${row.cure === undefined ? "NO CURE NAMED" : `cure: ${row.cure}`})`,
    )
    .join("; ")
  return `issue-event recovery: ${String(held.count)} event(s) held, neither confirmed nor replayed: ${causes}; each one's diagnostic is in this startup's post-merge record`
}

export function mergedEventOperationId(mergeSha: string): string {
  return issueEventOperationId("merged", mergeSha)
}

/**
 * The replay key of one change's merged issue event: the merge sha AND the merged event it was read from (hh #41167,
 * @cto cc54b0ee). The sha alone is not one change: every head whose content main already holds settles as merged at
 * main's tip, so several branches carry one merge sha, and the provider refused each write after the first as "the
 * id belongs to another request", and its `-failed` fallback with it. The event id is unique per chain event, so two
 * branches at one head still differ. Events written before this carry the bare `yrd-merged-<sha>`; a recovery that
 * asks for a receipt will not find those under this id, which costs nothing while no provider declares a receipt
 * verb (#41167) and falls outside the read horizon before one does.
 */
export function mergedIssueEventId(mergeSha: string, mergedEvent: string): string {
  return `${mergedEventOperationId(mergeSha)}-${mergedEvent.slice(0, 12)}`
}

/** The base every other one descends from, or undefined when two are unrelated: then none is earliest. */
async function earliestBase(git: GitRunner, bases: readonly string[]): Promise<string | undefined> {
  const distinct = [...new Set(bases)]
  for (const candidate of distinct) {
    let earliest = true
    for (const other of distinct) {
      if (other !== candidate && !(await isAncestor(git, candidate, other))) {
        earliest = false
        break
      }
    }
    if (earliest) return candidate
  }
  return undefined
}

/**
 * One `merged` item event per delivered change, on the issue the change names (@cto 721b42d7, #31194). Yrd passes
 * the change's issue value as it holds it and the provider resolves it; the event's time is the provider's write
 * time. Replay-safe under {@link mergedIssueEventId}. A failed call is reported and kept as derived evidence: it
 * never holds or undoes the merge, and nothing here closes an issue (#29630 is the one close writer). Nothing is read
 * while issues.yml at the round's target declares no `event`: no event could be written.
 *
 * A branch can merge again. Its history then holds each delivery, and an earlier one's event belongs to the attempt
 * of the round that merged it; rewriting it here would write it twice once km's replay window has passed. So only
 * the branch's latest delivery, or one this attempt's rounds delivered (its merge is not an ancestor of the earliest
 * round base), is written (@cto 8a9995af). The case this loses: a round's attempt never completes and the same
 * branch merges again before any catch-up, so the earlier event is skipped for good.
 */
async function recordMergedEvents(
  input: Readonly<{
    branches: readonly string[]
    startupEvents?: Context["startupEvents"]
    queue: string
    store: QueueLocation
    git: GitRunner
    remote: string
    /** The target this round published; every merge it delivered is its ancestor. */
    target: string
    /** The base of every round this attempt carries, at least one; the earliest is the one all others descend from. */
    bases: readonly string[]
    projectRoot?: string
    cwd: string
    /** Where the queue keeps its log tree: each launched write's own log is `<workdir>/logs/issue-events/<id>.log`. */
    workdir: string
    env?: NodeJS.ProcessEnv
    /** The queue's own event identity (hh #39506): the declaration's `event-actor`, when it names one. */
    eventActor?: string
    launchEvent: IssueEventLauncher
    issueEventClock?: IssueEventRecoveryClock
    /** What earlier passes of this service already settled or asked, so a later pass continues instead of repeating. */
    recovery?: IssueEventRecoveryProgress
    refusedTargets: ReadonlySet<string>
    report: (message: string) => void
    stop?: AbortSignal
  }>,
): Promise<RecordedEvents> {
  const outcomes: Array<Record<string, unknown>> = []
  const unrecorded: string[] = []
  const record = (outcome: Record<string, unknown>, why?: string): void => {
    outcomes.push({ verb: "event", ...outcome })
    const at =
      outcome.mergeSha === "" ? String(outcome.branch) : `${String(outcome.branch)}@${String(outcome.mergeSha)}`
    // A held recovery is counted by cause below; its own diagnostic stays in the post-merge record (41164).
    if (why !== undefined && outcome.recovery !== true) unrecorded.push(`${at} (${why})`)
  }
  // A branch-level outcome keeps its own id, so the close path's branch rows (providerId "") never clear it.
  const branchLevel = { mergedEvent: "", mergeSha: "", providerId: "yrd-merged", status: "unavailable" } as const
  // A change history is read only for a write it can feed. The declaration at each merge still decides that merge.
  let declared = false
  try {
    if (input.branches.length > 0) declared = await declaresEvent(input.git, input.target)
  } catch (error) {
    const diagnostic = `merged events not recorded: issues.yml at target ${input.target} is unreadable: ${String(error)}`
    for (const branch of new Set(input.branches)) record({ ...branchLevel, branch, diagnostic })
    input.report(diagnostic)
    return { outcomes, recover: nothingToRecover }
  }
  if (!declared && input.startupEvents === undefined) {
    const reason = `issues.yml declares no event at target ${input.target}`
    for (const branch of new Set(input.branches)) record({ ...branchLevel, branch, status: "skipped", reason })
    return { outcomes, recover: nothingToRecover }
  }
  let url: string
  try {
    url = await remoteUrl(input.git, input.remote)
  } catch (error) {
    const diagnostic = `merged events not recorded: remote ${input.remote} has no readable URL: ${String(error)}`
    for (const branch of new Set(input.branches)) record({ ...branchLevel, branch, diagnostic })
    input.report(diagnostic)
    return { outcomes, recover: nothingToRecover }
  }
  let base: string | undefined
  try {
    base = await earliestBase(input.git, input.bases)
  } catch (error) {
    const diagnostic = `merged events not recorded: round bases ${input.bases.join(", ")} are unreadable: ${String(error)}`
    for (const branch of new Set(input.branches)) record({ ...branchLevel, branch, diagnostic })
    input.report(diagnostic)
    return { outcomes, recover: nothingToRecover }
  }
  if (base === undefined) {
    // Coalesced rounds whose bases are unrelated: no earliest exists, and picking one could skip or rewrite an event.
    const diagnostic = `merged events not recorded: this attempt's round bases ${[...new Set(input.bases)].join(", ")} are unrelated; neither is an ancestor of the other`
    for (const branch of new Set(input.branches)) record({ ...branchLevel, branch, diagnostic })
    input.report(diagnostic)
    return { outcomes, recover: nothingToRecover }
  }
  const liveBranches = new Set(input.branches)
  const retained = new Map<string, ReturnType<typeof enumerateChangeSegments>>()
  const startup = input.startupEvents
  /** Whether this walk read the retained history at all: a walk that could not never prunes or clears the mark. */
  let retainedRead = startup === undefined
  if (startup !== undefined) {
    try {
      await using metadataProcess = createProcess({ cwd: input.store.repo, env: input.env })
      const reading = await readEventQueueWithChanges(input.store, input.queue, {
        process: metadataProcess,
        selection: input.git.selection,
        env: input.env ?? process.env,
        since: startup.observedAt - READ_HORIZON_MS,
        maxBytes: 64 * 1024 * 1024,
        timeoutMs: 30_000,
      })
      for (const [branch, defect] of reading.invalid) {
        input.report(`startup issue events held for ${branch}: ${defect.ref}@${defect.tip}: ${defect.error}`)
      }
      for (const [branch, history] of reading.histories) {
        retained.set(branch, enumerateChangeSegments(history.events, changesRef(input.queue, branch), input.store.repo))
      }
      retainedRead = true
    } catch (error) {
      retainedRead = false
      input.report(`startup issue events held: cannot read retained history for ${input.queue}: ${String(error)}`)
    }
  }
  const submittedConflicts = classifyConflictingSubmittedHeads(retained)
  let recorded = 0
  // hh 41249: recoveries are collected here and run after the walk, under one budget, least-asked and oldest first.
  const recoveries: Array<
    Readonly<{
      key: string
      at: number
      branch: string
      merged: boolean
      /** The event's own row identity, so a pass that does not ask it still supersedes its older rows (hh #42881). */
      identity?: Omit<IssueDiagnostic, "diagnostic">
      run: (
        clock: IssueEventRecoveryClock | undefined,
      ) => Promise<(Record<string, unknown> & { status: string; diagnostic?: unknown }) | undefined>
    }>
  > = []
  for (const branch of new Set([...retained.keys(), ...liveBranches])) {
    if (input.stop?.aborted) break
    const retainedSegments = retained.get(branch)
    const retainedOpenings = new Set(retainedSegments?.map(({ opened }) => opened))
    let segments: ReturnType<typeof enumerateChangeSegments>
    try {
      if (retainedSegments === undefined || liveBranches.has(branch)) {
        const reading = await readBranchHistory(input.store, input.queue, branch)
        if (reading.history === undefined) throw new Error(`post-merge named branch ${branch} has no event history`)
        segments = enumerateChangeSegments(reading.history.events, reading.ref, input.store.repo)
      } else {
        segments = retainedSegments
      }
    } catch (error) {
      record({ ...branchLevel, branch, diagnostic: String(error) }, "history unavailable")
      continue
    }
    const latest = segments.findLast(({ state }) => state.status === "merged" && state.ending?.kind === "merged")
    for (const segment of segments) {
      if (input.stop?.aborted) break
      if (startup !== undefined && retainedOpenings.has(segment.opened)) {
        const opening = segment.events.find((event) => event.id === segment.opened)
        const head = (opening === undefined ? undefined : trailer(opening, "Commit")) ?? segment.head
        const identity =
          opening?.type === "opened"
            ? {
                branch,
                mergedEvent: "",
                mergeSha: "",
                providerId: issueEventOperationId("submitted", head),
                submitted: { event: opening.id, head },
              }
            : undefined
        const pin = opening === undefined ? undefined : trailer(opening, "Base")
        if (
          identity === undefined ||
          pin === undefined ||
          !input.refusedTargets.has(refusedTargetIdentity(identity, pin))
        ) {
          recoveries.push({
            key: `submitted:${branch}:${segment.opened}`,
            at: Date.parse((opening === undefined ? undefined : trailer(opening, "Time")) ?? "") || 0,
            branch,
            merged: false,
            ...(identity === undefined ? {} : { identity }),
            run: (clock) => recoverSubmittedEvent(input, startup, branch, segment, url, submittedConflicts, clock),
          })
        }
      }
      if (segment.state.status !== "merged" || segment.state.ending?.kind !== "merged") continue
      const mergedEvent = segment.events.findLast((event) => event.type === "merged")
      const mergeSha = segment.state.merge
      if (mergedEvent === undefined || mergeSha === undefined) {
        const diagnostic = `${branch}: merged segment ${segment.opened} has no actual merged event or merge SHA`
        record({ ...branchLevel, branch, diagnostic }, "no merge SHA")
        continue
      }
      const providerId = mergedIssueEventId(mergeSha, mergedEvent.id)
      const identity = { branch, mergedEvent: mergedEvent.id, mergeSha, providerId }
      const observedAt = new Date(trailer(mergedEvent, "Time") ?? "")
      const recovering =
        startup !== undefined &&
        retainedOpenings.has(segment.opened) &&
        observedAt.getTime() >= startup.observedAt - READ_HORIZON_MS &&
        observedAt.getTime() <= startup.observedAt
      if (!recovering && (!liveBranches.has(branch) || !declared)) continue
      if (recovering && input.refusedTargets.has(refusedTargetIdentity(identity, mergeSha))) continue
      if (recovering) {
        try {
          if (!(await declaresEvent(input.git, mergeSha))) continue
        } catch (error) {
          const diagnostic = `${providerId}: cannot read the original provider declaration at ${mergeSha}: ${String(error)}`
          record({ ...identity, status: "unavailable", recovery: true, diagnostic }, diagnostic)
          continue
        }
      }
      if (!recovering && segment !== latest) {
        let before: boolean
        try {
          before = await isAncestor(input.git, mergeSha, base)
        } catch (error) {
          record({ ...identity, status: "failed", diagnostic: String(error) }, String(error))
          continue
        }
        if (before) {
          // What the code knows is the ancestry, never that the earlier event exists.
          record({
            ...identity,
            status: "skipped",
            reason: `not rewritten: merged at ${mergeSha} before this round's base`,
          })
          continue
        }
      }
      const issue = segment.state.issue
      if (issue === undefined || issue === "") {
        // Named only once the event is live at that merge; before then no change is counted.
        let live: boolean
        try {
          live = await declaresEvent(input.git, mergeSha)
        } catch (error) {
          record({ ...identity, status: "failed", diagnostic: String(error) }, String(error))
          continue
        }
        if (live) record({ ...identity, status: "skipped", reason: "no-issue" }, "names no issue")
        else record({ ...identity, status: "skipped", reason: "issues.yml declares no event at the merge" })
        continue
      }
      // hh #38766 (@cto 15f0394a, e72bc1a0): the write is launched, never awaited. One provider write costs ~35 s
      // against a healthy km and is unbounded while km holds its write lane; a merge round is serial, so waiting on it
      // slowed every merge. The child owns the outcome and says so itself: on failure it writes this branch's note,
      // by name, under `<id>-failed`, so the abandoned-issue rail hears it without the round holding still. hh #40485
      // (@cto e51bd987): that note is the machine's own, so it carries the reserved `maintenance` kind, which an
      // issue's last-change reader skips; the merged event itself keeps its kind.
      const event: IssueEventLaunchInput = {
        kind: "merged",
        issue,
        source: mergedEventSource(url, mergeSha),
        text: `${branch} merged at ${mergeSha}`,
        opId: providerId,
        projectRoot: input.projectRoot ?? input.cwd,
        declaration: {
          repository: input.store.repo,
          commit: mergeSha,
          target: recovering ? startup.target : input.target,
        },
        cwd: input.cwd,
        workdir: input.workdir,
        env: input.env ?? process.env,
        ...(input.eventActor === undefined ? {} : { actor: input.eventActor }),
        fallback: { kind: "maintenance", text: `${branch} merged event for ${mergeSha} did not land` },
      }
      if (recovering) {
        recoveries.push({
          key: `merged:${providerId}`,
          at: observedAt.getTime(),
          branch,
          merged: true,
          identity,
          run: async (clock) => ({
            ...identity,
            issue,
            recovery: true,
            ...(await recoverPinnedIssueEvent(event, observedAt, input.launchEvent, input.stop, clock)),
          }),
        })
        continue
      }
      const launched = input.launchEvent(event)
      if (launched.launched) {
        recorded++
        record({ ...identity, status: "launched", issue, log: launched.log })
      } else {
        record({ ...identity, status: "failed", issue, diagnostic: launched.why }, launched.why)
      }
    }
  }
  if (unrecorded.length > 0) {
    input.report(`merged events: ${recorded} recorded, ${unrecorded.length} not recorded: ${unrecorded.join("; ")}`)
  }
  // hh #43114 (@cto 1eecb143): the receipt reads below are slow (a cold read is ~144 s) and a stop or restart mid-pass
  // is normal, so the caller runs this round's closes first and only then asks for these.
  const walked = outcomes.length
  return { outcomes: outcomes.slice(), recover: async () => (await recoverHeld(), outcomes.slice(walked)) }
  async function recoverHeld(): Promise<void> {
    const progress = input.recovery ?? emptyRecoveryProgress()
    const asked = (key: string): number => progress.asked.get(key) ?? 0
    const passBudgetMs = input.issueEventClock?.passBudgetMs ?? ISSUE_EVENT_RECOVERY_PASS_BUDGET_MS
    const tick = input.issueEventClock?.now ?? Date.now
    let spentMs = 0
    const pending = recoveries
      .filter(({ key }) => !progress.settled.has(key))
      .sort((a, b) => asked(a.key) - asked(b.key) || a.at - b.at)
    // Batch reads and the fallback reads are bounded separately. Apply the batched answers even when fallback time is spent.
    const batched = await batchIssueEventReceipts(pending, input, passBudgetMs, async () => {
      if (startup === undefined) return false
      const read = await readIssuesDeclaration({
        cwd: input.cwd,
        projectRoot: input.projectRoot ?? input.cwd,
        ...(input.env === undefined ? {} : { env: input.env }),
        declarationRepository: input.store.repo,
        declarationCommit: startup.target,
        targetCommit: startup.target,
      })
      return read.ok && read.declaration["receipt-each"] !== undefined
    })
    for (const item of pending) {
      if (input.stop?.aborted) break
      if (spentMs >= passBudgetMs && !batched.answered.has(item.key)) {
        const diagnostic = `${ISSUE_EVENT_RECOVERY_BUDGET_SPENT}${Math.round(passBudgetMs / 1000)} s of receipt reads in this pass; the next pass continues`
        const row = item.identity ?? { ...branchLevel, branch: item.branch, providerId: item.key }
        record({ ...row, status: "unavailable", recovery: true, diagnostic }, diagnostic)
        continue
      }
      const started = tick()
      const answered = await item.run(batched.clock)
      spentMs += tick() - started
      const action =
        answered === undefined ? undefined : stampProviderOutage(progress.unreachableSince, item.key, answered, tick())
      progress.asked.set(item.key, asked(item.key) + 1)
      // Held is the only answer a later pass asks again; anything else is this service's last word on the event.
      if (action?.status !== "unavailable") progress.settled.add(item.key)
      // Only a provider answer is durable: a launch's outcome is its child's, and a stop may have killed it (hh #42618).
      if (action?.status === "fulfilled" || (action?.status === "ended" && action.refusal === undefined)) {
        progress.answered.add(item.key)
      }
      if (action === undefined) continue
      if (action.status === "fulfilled") {
        if (item.merged) recorded++
        record(action)
      } else if (action.status === "ended") {
        // The provider settled it (hh 41283): recorded as information, never held.
        record(action)
      } else {
        record(action, typeof action.diagnostic === "string" ? action.diagnostic : undefined)
      }
    }
    const held = heldIssueEvents(outcomes)
    if (held.count > 0) input.report(heldIssueEventsLine(held))
    // hh #42618: the mark outlives this service. Only a walk that read the retained history owns the durable copy: a
    // live round's set is that round's own events, and pruning the startup mark to them would re-ask every settled
    // event after the next restart. A stop or restart mid-pass is normal, so a walk it cut short keeps every key —
    // it never saw the branches it did not reach.
    if (startup !== undefined) {
      if (input.stop?.aborted === true) {
        // A stopped pass proves nothing the next service can rely on — its in-flight read may have been killed, and a
        // launch's custody is not ours to assume — so it leaves the last saved mark alone (hh #42618).
      } else if (!retainedRead) {
        // The walk could not read the history it resumes from: leave the mark exactly as the last good walk left it.
      } else if (recoveries.every(({ key }) => progress.answered.has(key))) {
        clearRecoveryProgress(input.workdir, input.report)
      } else {
        writeRecoveryProgress({
          workdir: input.workdir,
          queue: input.queue,
          progress,
          keys: new Set(recoveries.map(({ key }) => key)),
          report: input.report,
        })
      }
    }
  }
}

/**
 * A walk's merged events, and its held recoveries left to ask (hh #43114): `recover` runs their receipt reads and
 * returns only the rows they wrote.
 */
type RecordedEvents = Readonly<{
  outcomes: Array<Record<string, unknown>>
  recover: () => Promise<Array<Record<string, unknown>>>
}>

const nothingToRecover: RecordedEvents["recover"] = () => Promise.resolve([])

/**
 * hh #42881 (@cto 071ffd35): read a pass's receipts through one `receipt-each` child instead of one child per event.
 * First every pending recovery runs with a reader that only collects its ask (event key and window) and holds it,
 * which writes nothing: a held receipt launches no write. Then one batched read answers them all, and the pass runs
 * each recovery for real with a reader that answers from the batch, and reads one by one only what the batch did not
 * answer. A project that declares no `receipt-each` keeps the per-event reads; a batch that fails says so.
 */
async function batchIssueEventReceipts(
  pending: ReadonlyArray<
    Readonly<{ key: string; run: (clock: IssueEventRecoveryClock | undefined) => Promise<unknown> }>
  >,
  input: Pick<Parameters<typeof recordMergedEvents>[0], "issueEventClock" | "stop" | "report">,
  passBudgetMs: number,
  declaresBatch: () => Promise<boolean>,
): Promise<Readonly<{ clock: IssueEventRecoveryClock | undefined; answered: ReadonlySet<string> }>> {
  const unbatched = { clock: input.issueEventClock, answered: new Set<string>() }
  if (
    input.stop?.aborted ||
    pending.length < 2 ||
    input.issueEventClock?.readReceipt !== undefined ||
    !(await declaresBatch())
  ) {
    return unbatched
  }
  const asks: Array<IssueEventReceiptAsk & { item: string }> = []
  let collecting = ""
  const collect: IssueEventReceiptReader = (asked, window) => {
    asks.push({ input: asked, window, item: collecting })
    return Promise.resolve({ status: "held", reason: `${asked.opId}: collected for the pass's batched receipt read` })
  }
  for (const item of pending) {
    if (input.stop?.aborted) return unbatched
    collecting = item.key
    try {
      await item.run({ ...input.issueEventClock, readReceipt: collect })
    } catch (error) {
      input.report(
        `issue-event recovery: could not collect ${item.key} for the batch: ${String(error)}; it will be asked separately`,
      )
    }
  }
  if (asks.length < 2) return unbatched
  // One child, so at least the bound one receipt read has; at most the pass budget when that is larger.
  const read = await readIssueEventReceipts(asks, input.stop, Math.max(passBudgetMs, ISSUE_EVENT_EDGE_TIMEOUT_MS))
  if (read.unsupported === true) return unbatched
  if (read.failure !== undefined) {
    input.report(
      `issue-event recovery: one batched receipt read of ${asks.length} events failed (${read.failure}); ` +
        `${read.receipts.size} answered, the rest are asked one by one`,
    )
  }
  const answers: ReadonlyMap<string, IssueEventReceipt> = read.receipts
  const answered = new Set(
    asks.filter((ask) => answers.has(issueEventReceiptAskKey(ask.input.opId, ask.window))).map((ask) => ask.item),
  )
  const readReceipt: IssueEventReceiptReader = (asked, window, signal) =>
    Promise.resolve(answers.get(issueEventReceiptAskKey(asked.opId, window))).then(
      (answer) => answer ?? readIssueEventReceipt(asked, window, signal),
    )
  return { clock: { ...input.issueEventClock, readReceipt }, answered }
}

/**
 * A recovery sweep's progress across post-merge passes (hh 41249). The startup walk keeps it across restarts
 * (hh #42618): a settled event is never asked again, so a restart resumes from that mark instead of re-reading the
 * whole held backlog.
 */
export type IssueEventRecoveryProgress = {
  settled: Set<string>
  asked: Map<string, number>
  /** When this service first saw the provider unreachable for an event that is still held for it (hh 41283). */
  unreachableSince: Map<string, number>
  /**
   * Keys the provider itself answered (`fulfilled` or `ended`). Only these may outlive the service (hh #42618): a
   * `launched` write belongs to its detached child, and a stop mid-write leaves its outcome unknown, so a restart
   * must ask it again rather than read the launch as the service's last word.
   */
  answered: Set<string>
}

type RecoveryProgressFile = Readonly<{
  version: 1
  queue: string
  sweptAt: string
  settled: readonly string[]
  asked: Readonly<Record<string, number>>
  unreachableSince: Readonly<Record<string, number>>
}>

const emptyRecoveryProgress = (): IssueEventRecoveryProgress => ({
  settled: new Set(),
  asked: new Map(),
  unreachableSince: new Map(),
  answered: new Set(),
})

const numberEntries = (value: unknown): Map<string, number> =>
  new Map(
    Object.entries(value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number",
    ),
  )

/** The mark an earlier service left, or an empty one when none was written. An unreadable mark is said, never guessed. */
function readRecoveryProgress(workdir: string, report: (message: string) => void): IssueEventRecoveryProgress {
  const path = join(workdir, "post-merge", RECOVERY_PROGRESS_FILE)
  if (!existsSync(path)) return emptyRecoveryProgress()
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RecoveryProgressFile> | null
    if (raw === null || typeof raw !== "object" || raw.version !== 1) return emptyRecoveryProgress()
    const answered = new Set((Array.isArray(raw.settled) ? raw.settled : []).filter((key) => typeof key === "string"))
    return {
      settled: new Set(answered),
      asked: numberEntries(raw.asked),
      unreachableSince: numberEntries(raw.unreachableSince),
      answered,
    }
  } catch (error) {
    report(`post-merge recovery progress unreadable at ${path}: ${String(error)}; the sweep starts over`)
    return emptyRecoveryProgress()
  }
}

/**
 * Keep the mark a restart resumes from. `keys` is what the walk that just ran still owes: anything else is pruned, so
 * the file holds only what recovery needs. Undefined keeps every key — a walk a stop cut short did not see them all.
 */
function writeRecoveryProgress(
  input: Readonly<{
    workdir: string
    queue: string
    progress: IssueEventRecoveryProgress
    keys?: ReadonlySet<string>
    report: (message: string) => void
  }>,
): void {
  const { workdir, queue, progress, keys, report } = input
  const keep = (key: string): boolean => keys === undefined || keys.has(key)
  const record: RecoveryProgressFile = {
    version: 1,
    queue,
    sweptAt: new Date().toISOString(),
    settled: [...progress.answered].filter(keep),
    asked: Object.fromEntries([...progress.asked].filter(([key]) => keep(key))),
    unreachableSince: Object.fromEntries([...progress.unreachableSince].filter(([key]) => keep(key))),
  }
  const path = join(workdir, "post-merge", RECOVERY_PROGRESS_FILE)
  try {
    mkdirSync(join(workdir, "post-merge"), { recursive: true })
    atomicWriteFileSync(path, JSON.stringify(record) + "\n")
  } catch (error) {
    report(`post-merge recovery progress unwritable at ${path}: ${String(error)}; a restart asks these events again`)
  }
}

/** Nothing is owed any more: drop the mark, so the next start does not read a stale one. */
function clearRecoveryProgress(workdir: string, report: (message: string) => void): void {
  const path = join(workdir, "post-merge", RECOVERY_PROGRESS_FILE)
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch (error) {
    report(`post-merge recovery progress not removed at ${path}: ${String(error)}`)
  }
}

/**
 * hh #42618: a record is evidence only while recovery still owes its branch — the failed attempts that decide a
 * give-up, the stale-close rows that resume a branch, or an abandoned marker's end state. An attempt older than
 * {@link POST_MERGE_RETENTION_MS} whose branches are none of those is removed with its own stdout/stderr logs, and the
 * rule is said once, so a queue's evidence directory stops growing without bound.
 *
 * Give-up markers (`.abandoned`) are never candidates: recovery must never delete the record that ends a branch, so a
 * marker's survival does not depend on this keep set (@cto, hh #42618).
 */
function prunePostMergeEvidence(
  directory: string,
  attempts: ReadonlyArray<Readonly<{ name: string; at: Date; branches: readonly string[] }>>,
  keep: ReadonlySet<string>,
  report: (message: string) => void,
): void {
  const cutoff = Date.now() - POST_MERGE_RETENTION_MS
  let removed = 0
  for (const { name, at, branches } of attempts) {
    if (at.getTime() >= cutoff) continue
    if (branches.some((branch) => keep.has(branch))) continue
    for (const suffix of ["", ".stdout.log", ".stderr.log"]) {
      const path = join(directory, suffix === "" ? name : name.replace(/\.json$/u, suffix))
      try {
        if (existsSync(path)) unlinkSync(path)
      } catch (error) {
        report(`post-merge evidence not removed at ${path}: ${String(error)}`)
      }
    }
    removed++
  }
  if (removed > 0) {
    report(
      `post-merge evidence pruned: ${removed} record(s) older than ${String(Math.round(POST_MERGE_RETENTION_MS / 86_400_000))} days whose branches recovery no longer needs`,
    )
  }
}

/** What a retained segment must show to be compared: its head, optional folded status, and its events' types and properties. */
type RetainedOpening = Readonly<{
  head: string
  state?: Readonly<{ status: ChangeStatus }>
  events: ReadonlyArray<Parameters<typeof trailer>[0] & Readonly<{ type: string }>>
}>

type TerminalOpeningStatus = "cancelled" | "merged" | "failed"

function retainedOpeningTerminalStatus(segment: RetainedOpening): TerminalOpeningStatus | undefined {
  if (segment.state !== undefined) {
    if (isOpen(segment.state.status)) return undefined
    if (
      segment.state.status === "cancelled" ||
      segment.state.status === "merged" ||
      segment.state.status === "failed"
    ) {
      return segment.state.status
    }
    return undefined
  }
  const ending = segment.events.findLast(
    (event) => event.type === "cancelled" || event.type === "merged" || event.type === "failed",
  )
  return ending === undefined ? undefined : (ending.type as TerminalOpeningStatus)
}

type SubmittedHeadConflicts = Readonly<{
  /** Heads with conflicting retained openings where at least one opening is still open: held with withdraw/resubmit cure. */
  live: ReadonlySet<string>
  /**
   * hh 44099: heads with conflicting retained openings where every retained opening already ended (cancelled, failed, or
   * merged). Recovery records their terminal disposition as an ended row with no withdraw/resubmit instruction.
   */
  terminal: ReadonlyMap<string, readonly string[]>
}>

function classifyConflictingSubmittedHeads(
  retained: ReadonlyMap<string, readonly RetainedOpening[]>,
): SubmittedHeadConflicts {
  const groups = new Map<string, { signatures: Set<string>; openCount: number; dispositions: string[] }>()
  for (const [branch, segments] of retained) {
    for (const segment of segments) {
      const opening = segment.events.find((event) => event.type === "opened")
      if (opening === undefined || trailer(opening, "Issue") === undefined) continue
      const head = trailer(opening, "Commit") ?? segment.head
      const signature = JSON.stringify([
        branch,
        ...["Issue", "By", "Submitter-Provenance"].map((field) => trailer(opening, field)),
      ])
      const terminalStatus = retainedOpeningTerminalStatus(segment)
      const group = groups.get(head) ?? { signatures: new Set<string>(), openCount: 0, dispositions: [] }
      group.signatures.add(signature)
      if (terminalStatus === undefined) group.openCount++
      else group.dispositions.push(`${branch} (${terminalStatus})`)
      groups.set(head, group)
    }
  }
  const live = new Set<string>()
  const terminal = new Map<string, readonly string[]>()
  for (const [head, group] of groups) {
    if (group.signatures.size <= 1) continue
    if (group.openCount > 0) live.add(head)
    else terminal.set(head, group.dispositions)
  }
  return { live, terminal }
}

/**
 * The per-head key cannot distinguish two retained openings of one head that carry different requests.
 *
 * A request is the head, its branch, Issue, By and provenance. Base is where the target stood at that submit: a
 * fact about the moment, recorded on the opening and never compared, so a head submitted again after the target
 * moved is the same request (hh 41168, @cto 036481e5). When every conflicting opening for a head has already ended
 * (cancelled, failed, or merged), no withdraw or resubmit action remains (hh 44099), so only live conflicts stay here.
 */
export function conflictingSubmittedHeads(retained: ReadonlyMap<string, readonly RetainedOpening[]>): Set<string> {
  return new Set(classifyConflictingSubmittedHeads(retained).live)
}

/** An event the way a change segment hands it back: its Type, its identity, and the properties recovery reads. */
type SegmentEvent = Parameters<typeof trailer>[0] & Readonly<{ type: string; id?: string }>

/**
 * A segment whose opening `yrd drop` wrote for a branch it had to give a chain (hh 41999). Nothing was ever
 * submitted, so the opening names the change's issue but carries no `Base:`: no provider submit pinned a target.
 * Drop appends its `cancelled`/`Reason: dropped` event in the same write, immediately after the opening and keeping
 * its commit. Submit has written Base since cb7b1c755, so inside the read horizon an opening without Base is drop's
 * alone; startup recovery owes no submitted event for it and holds nothing.
 */
export function openingWrittenByDrop(segment: Readonly<{ opened: string; events: readonly SegmentEvent[] }>): boolean {
  const opening = segment.events.find((event) => event.id === segment.opened && event.type === "opened")
  if (opening === undefined || trailer(opening, "Base") !== undefined) return false
  const commit = trailer(opening, "Commit")
  const next = segment.events[segment.events.indexOf(opening) + 1]
  return (
    commit !== undefined &&
    next !== undefined &&
    next.type === "cancelled" &&
    trailer(next, "Reason") === "dropped" &&
    trailer(next, "Commit") === commit
  )
}

async function recoverSubmittedEvent(
  input: Parameters<typeof recordMergedEvents>[0],
  startup: NonNullable<Context["startupEvents"]>,
  branch: string,
  segment: ReturnType<typeof enumerateChangeSegments>[number],
  url: string,
  conflicts: SubmittedHeadConflicts,
  clock: IssueEventRecoveryClock | undefined = input.issueEventClock,
): Promise<
  (Omit<IssueDiagnostic, "diagnostic"> & { recovery: true } & Awaited<ReturnType<typeof recoverIssueEvent>>) | undefined
> {
  const opening = segment.events.find((event) => event.id === segment.opened && event.type === "opened")
  if (opening === undefined) return undefined
  const observedAt = new Date(trailer(opening, "Time") ?? "")
  if (observedAt.getTime() < startup.observedAt - READ_HORIZON_MS || observedAt.getTime() > startup.observedAt) {
    return undefined
  }
  const issue = trailer(opening, "Issue")
  if (issue === undefined) return undefined
  const head = trailer(opening, "Commit") ?? segment.head
  const payload = submittedIssueEvent(branch, head, issue, url)
  const identity = {
    branch,
    mergedEvent: "",
    mergeSha: "",
    providerId: payload.opId,
    submitted: { event: opening.id, head },
    recovery: true as const,
  }
  const held = (diagnostic: string) => ({
    ...identity,
    status: "unavailable" as const,
    diagnostic: `${payload.opId}: ${diagnostic}`,
  })
  if (conflicts.live.has(head)) {
    return held("retained openings describe different requests for this original operation key")
  }
  const terminalDispositions = conflicts.terminal.get(head)
  if (terminalDispositions !== undefined) {
    return {
      ...identity,
      status: "ended" as const,
      outcome: "conflict" as const,
      note:
        `the submitted event ${payload.opId} ended without replay: conflicting retained openings for ${head} are all ` +
        `terminal (${terminalDispositions.join(", ")}); nothing is held`,
    }
  }
  const base = trailer(opening, "Base")
  if (base === undefined) {
    // hh 41999: `yrd drop` gives a never-submitted branch its first chain by writing this opening itself; no
    // submit ever pinned a target, so no submitted event is owed and nothing is held.
    if (openingWrittenByDrop(segment)) return undefined
    return held("opening did not retain the provider's target pin")
  }
  try {
    if (!(await declaresEvent(input.git, base))) return undefined
  } catch (error) {
    return held(`cannot read the original provider declaration at ${base}: ${String(error)}`)
  }
  const rawSubmitter = trailer(opening, "Submitter-Provenance")
  const parsed = rawSubmitter === undefined ? undefined : readIssueEventSubmitter(rawSubmitter)
  if (parsed?.ok === false) return held(`opening's submitter provenance is invalid: ${parsed.problem}`)
  const submitter = parsed?.value
  if (submitter !== undefined && submitter.name !== trailer(opening, "By")) {
    return held("opening's submitter provenance does not match its author")
  }
  const launchInput = (destination: string) => ({
    ...submittedIssueEvent(branch, head, destination, url),
    projectRoot: input.projectRoot ?? input.cwd,
    declaration: { repository: input.store.repo, commit: base, target: startup.target },
    cwd: input.cwd,
    workdir: input.workdir,
    env: input.env ?? process.env,
    ...(submitter === undefined ? {} : { submitter }),
    ...(input.eventActor === undefined ? {} : { actor: input.eventActor }),
  })
  const recover = (destination: string) =>
    recoverPinnedIssueEvent(launchInput(destination), observedAt, input.launchEvent, input.stop, clock)
  return {
    ...identity,
    ...(await retrySubmittedNoteOnAuthoredTarget(input, branch, head, issue, await recover(issue), recover)),
  }
}

/** The provider's own words when the raw it was handed answers to nothing (hh 41164, @cto 34d0eb41). */
const NOTE_TARGET_NOT_FOUND = "State rail target not found: "

type IssueRefusalTarget = Readonly<{
  kind: "submitted" | "merged"
  opId: string
  issue: string
  workdir: string
  declarationCommit: string
  declarationRepository: string
}>

/** The recovery launcher runs under writer custody. Capture the result before its lease is released. */
async function recoverPinnedIssueEvent(
  event: IssueEventLaunchInput,
  observedAt: Date,
  launch: IssueEventLauncher,
  stop: AbortSignal | undefined,
  clock: IssueEventRecoveryClock | undefined,
) {
  const declaration = event.declaration
  if (declaration === undefined) return recoverIssueEvent(event, observedAt, launch, stop, clock)
  const target = { ...event, declarationCommit: declaration.commit, declarationRepository: declaration.repository }
  let reason: string | undefined
  const outcome = await recoverIssueEvent(
    event,
    observedAt,
    (input, writer) => {
      reason = noteTargetRefusal(target)
      if (reason !== undefined) {
        return { launched: false, why: `the existing writer log proves ${target.issue} was permanently refused` }
      }
      const result = launch(input, writer)
      if (!result.launched || result.exited === undefined) return result
      const exited = result.exited.then((exitCode) => {
        if (exitCode !== 0) reason = noteTargetRefusal(target)
        return exitCode
      })
      return { ...result, exited }
    },
    stop,
    clock,
  )
  return endRefusedIssueTarget(outcome, target, { reason })
}

/**
 * hh 44544: a target the provider proved names nothing (retryable:false) can never land, and holding it asks again on
 * every pass, forever. End it, named: the provider refused this event's own target, so there is nothing to replay.
 * The row is information and never counts as held, in this service or after a restart (hh 41283's ended path).
 */
export function endRefusedIssueTarget(
  outcome: Awaited<ReturnType<typeof recoverIssueEvent>>,
  input: IssueRefusalTarget,
  captured?: Readonly<{ reason: string | undefined }>,
) {
  if (outcome.status !== "failed") return outcome
  const reason = captured === undefined ? noteTargetRefusal(input) : captured.reason
  if (reason === undefined) return outcome
  return {
    status: "ended" as const,
    outcome: "refused" as const,
    refusal: { reason, declarationCommit: input.declarationCommit, log: issueEventEvidencePath(input, "log") },
    note:
      `the ${input.kind} event ${input.opId} ended as refused: its target ${JSON.stringify(input.issue)} names ` +
      `nothing at the provider (the write was refused as not retryable), so nothing is replayed and nothing is held; ` +
      `a change that needs this note must name a real issue in its Refs or Closes trailer`,
  }
}

/** The complete reason when the child's own log proves the provider permanently refused this exact target. */
function noteTargetRefusal(input: IssueRefusalTarget): string | undefined {
  let log: string
  try {
    log = readFileSync(issueEventEvidencePath(input, "log"), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        `issue-event refusal evidence unreadable at ${issueEventEvidencePath(input, "log")}: ${String(error)}`,
      )
    }
    // silent-fallback-allow: an absent child log keeps the existing failed disposition, which names its evidence path.
    return undefined
  }
  const lines = log.split(/\r?\n/u)
  const launch = lines.findLastIndex((line) => line.startsWith("# yrd issues event "))
  const header = `# yrd issues event ${input.kind} ${input.issue} ${input.opId} launched `
  if (launch === -1 || !lines[launch]?.startsWith(header)) return undefined
  const pin = `${input.declarationRepository}@${input.declarationCommit}:issues.yml`
  const latest = lines.slice(launch + 1)
  if (
    !latest.some(
      (line) =>
        line.startsWith("yrd issues: event bound ") &&
        (line.endsWith(`(declared event-timeout-ms in ${pin})`) ||
          line.endsWith(`(Yrd's default; ${pin} declares no event-timeout-ms)`)),
    )
  ) {
    return undefined
  }
  for (const line of latest) {
    if (!line.startsWith("{")) continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      // catch-cause-allow: a half-written line is not a refusal; the next one may be.
      continue
    }
    const event = record as {
      operationId?: unknown
      ref?: unknown
      status?: unknown
      refusal?: { reason?: unknown; retryable?: unknown }
    } | null
    if (event?.operationId !== input.opId || event.ref !== input.issue || event.status !== "refused") continue
    const { refusal } = event
    if (refusal?.retryable !== false || typeof refusal.reason !== "string") continue
    const target = `${NOTE_TARGET_NOT_FOUND}${input.issue}`
    if (
      refusal.reason === target ||
      refusal.reason.startsWith(`${target}\n`) ||
      refusal.reason.startsWith(`${target}\r\n`)
    ) {
      return refusal.reason
    }
  }
  return undefined
}

/** The one issue the authored head names in its explicit `Refs:` trailer, never a number lifted out of prose. */
async function singleAuthoredRefs(git: GitRunner, head: string, branch: string): Promise<string | undefined> {
  const values = new Set<string>()
  for await (const reference of auditIssueReferencesOf(git, ["-1", head], branch)) {
    if (reference.source !== "trailer" || reference.trailer.toLowerCase() !== "refs") continue
    const pieces = reference.value.split(",").map((piece) => piece.trim())
    if (pieces.some((piece) => piece === "" || /\s/u.test(piece))) return undefined
    for (const piece of pieces) values.add(piece)
  }
  if (values.size !== 1) return undefined
  return [...values][0]
}

/**
 * A submitted note whose opening target the provider refused as unknown is retried once against the identity the
 * authored head itself declares (hh 41164, @cto 34d0eb41): its explicit `Refs:`, and only when that names exactly
 * one issue. The retry reuses the operation id, the writer custody and the certified-absence check, so at most one
 * write lands. A merged event and every close are out of this slice: a note never carries closing authority.
 */
async function retrySubmittedNoteOnAuthoredTarget(
  input: Parameters<typeof recordMergedEvents>[0],
  branch: string,
  head: string,
  issue: string,
  outcome: Awaited<ReturnType<typeof recoverPinnedIssueEvent>>,
  recover: (issue: string) => ReturnType<typeof recoverPinnedIssueEvent>,
): ReturnType<typeof recoverPinnedIssueEvent> {
  if (!("refusal" in outcome)) return outcome
  const authored = await singleAuthoredRefs(input.git, head, branch)
  if (authored === undefined || authored === issue) return outcome
  const retried = await recover(authored)
  const evidence =
    `the opening target ${JSON.stringify(issue)} did not resolve, ` +
    `so the authored head's Refs: ${JSON.stringify(authored)} was tried`
  if (retried.status === "failed" || retried.status === "unavailable") {
    return { ...retried, diagnostic: `${retried.diagnostic}; ${evidence}` }
  }
  input.report(`${branch}: ${retried.status === "ended" ? retried.note : "the note settled"}; ${evidence}`)
  return retried
}

/**
 * A provider call the queue's own stop signal aborted mid-flight, as runIssuesVerb writes it: the service was
 * reloading, and `settle()` leaves such an attempt to the next service's startup catch-up (hh #41156, 41096).
 */
const STOP_ABORTED_PROVIDER_DIAGNOSTIC = /(?:^|: )stopped: AbortError\b/u

/** What a cleanup says when it ends: `yielded` only when a startup catch-up stopped early on `yieldTo` (#42288). */
export type PostMergeCleanupEnd = Readonly<{ yielded: boolean }>

/** Serial provider writes and serial cleanup have independent lifetimes; attempt evidence is never replay authority. */
export function createPostMerge<C extends Context>(
  options: Readonly<{
    workdir: string
    cwd: string
    env?: NodeJS.ProcessEnv
    stop?: AbortSignal
    /** The queue's own event identity (hh #39506): the declaration's `event-actor`, when it names one. */
    eventActor?: string
    /**
     * Run one cleanup. `yieldTo` is set only for a startup catch-up: it aborts when a round's cleanup is queued, and
     * the cleanup stops at its next row or branch boundary so the round goes first (#42288, @cto 5a0b784d).
     */
    cleanup: (context: C, yieldTo?: AbortSignal) => Promise<PostMergeCleanupEnd | void>
    report: (message: string) => void
    git?: GitRunner
    store?: QueueLocation
    /**
     * How a merged item event is started (hh #38766): production launches a detached child, and the fixtures inject a
     * recorder so a unit test proves the launch without spawning one.
     */
    launchEvent?: IssueEventLauncher
    /** hh 41167: a test shortens the write's attempt budget that startup recovery waits out before it asks. */
    issueEventClock?: IssueEventRecoveryClock
    /** Told what the startup recovery holds, undefined when it holds nothing, once that pass has read its events. */
    held?: (held: HeldIssueEvents) => void
    /**
     * Told what the start-time declaration read found missing, undefined when issues.yml declares every verb Yrd
     * calls (hh 41193, @cto 6f03b379). Reported once at start, never per event.
     */
    missing?: (missing: MissingIssueVerbs | undefined) => void
    /** Told the branches given up on after {@link POST_MERGE_ATTEMPTS} failures; a throw here is reported, never raised. */
    abandoned?: (context: C, abandoned: readonly AbandonedPostMerge[]) => Promise<void>
    /** Told every close still carried after a failure, after recovery and after each settled attempt (hh 41733). */
    open?: (open: OpenCloses | undefined) => void
  }>,
) {
  const directory = join(options.workdir, "post-merge")
  const refusedTargets = new Set<string>()
  const evidenceFailures = new Set<string>()
  const evidence = (path: string, write: () => void): void => {
    try {
      write()
    } catch (error) {
      if (!evidenceFailures.has(path)) {
        options.report("post-merge evidence unavailable at " + path + ": " + String(error))
      }
      evidenceFailures.add(path)
    }
  }
  evidence(directory, () => {
    mkdirSync(directory, { recursive: true })
  })
  // Called only after this service has acquired its existing queue ownership.
  // Attempts locate stale close candidates. The queue still proves each delivery and its closing intent.
  const recover = (): readonly StaleClose[] => {
    let previousNames: string[] = []
    evidence(directory, () => {
      previousNames = readdirSync(directory).sort()
    })
    const stale = new Map<string, StaleClose>()
    /**
     * Failed attempts per branch since its last settled one, read from the records (hh 41733, @cto dd2fe3c7): the
     * in-process count dies with every restart, so only the records can carry it. A record the queue's own stop
     * aborted is carried but never counted: that close never got its try.
     */
    const attempts = new Map<string, number>()
    const since = new Map<string, string>()
    /** Attempt records read here, with the branches they name: the prune keeps only those recovery still owes (#42618). */
    const read: Array<Readonly<{ name: string; at: Date; branches: readonly string[] }>> = []
    /** Branches a give-up marker ended (hh 41733): its record is what stops a later start carrying them again. */
    const ended = new Set<string>()
    /** Records whose read failed (hh 43532): any one of them withholds this start's prune. */
    let unreadable = 0
    for (const name of previousNames) {
      const abandoned = name.endsWith(ABANDONED_SUFFIX)
      if (!name.endsWith(".json") && !abandoned) continue
      const path = join(directory, name)
      try {
        const raw: unknown = JSON.parse(readFileSync(path, "utf8"))
        // An abandoned branch is an end state shown by name (hh 41733): never carried again by a later start.
        if (abandoned && isAbandonedRecord(raw)) {
          ended.add(raw.branch)
          for (const [identity, row] of stale) if (row.branch === raw.branch) stale.delete(identity)
          attempts.delete(raw.branch)
          since.delete(raw.branch)
          continue
        }
        const { value: previous, actions } = readPostMergeAttempt(path)
        const openedAt = postMergeAttemptOpenedAt(name)
        if (openedAt !== undefined) {
          read.push({ name, at: openedAt, branches: [...new Set(actions.map(({ branch }) => branch))] })
        }
        const failedHere = new Set<string>()
        const closedHere = new Set<string>()
        if (previous.status === "running") {
          atomicWriteFileSync(
            path,
            JSON.stringify({ ...previous, status: "interrupted", interruptedAt: new Date().toISOString() }) + "\n",
          )
        }
        for (const action of actions) {
          const identity = issueActionIdentity(action)
          if (action.status === "ended" && action.refusal !== undefined) {
            refusedTargets.add(refusedTargetIdentity(action, action.refusal.declarationCommit))
          }
          // hh 41228: a close planned for a branch the pass never reached names no event yet, so the next start resumes
          // every merged segment of its branch, exactly as 41156's aborted resolve does. One row per branch, stable
          // across attempts, so a later attempt's fulfilled plan row retires it.
          if (action.status === "pending" || action.status === "not-attempted") {
            stale.set(identity, { branch: action.branch, mergedEvent: "", providerId: "", resume: true })
            // hh #43114 (@cto 1eecb143): a close a stopped pass never ran is named in health from the start that finds
            // it, with when that pass began and which pass it was, until a later pass's close row settles it.
            const at = typeof previous.startedAt === "string" ? previous.startedAt : new Date().toISOString()
            since.set(action.branch, since.get(action.branch) ?? at)
            const why = typeof action.reason === "string" ? action.reason : "the pass ended before this close ran"
            openClose(
              action.branch,
              typeof previous.target === "string" ? previous.target : "",
              `not attempted: ${why} (post-merge pass ${name})`,
              since.get(action.branch) ?? at,
            )
            continue
          }
          // A provider call the queue's own stop aborted mid-flight is not carried by settle(), so recovery is the
          // only path that retries the merge's close; without it the issue stays open while the merged notice said
          // the trailer closed it (hh #41156, 41096).
          const abortedMidFlight =
            action.status === "failed" &&
            action.diagnostic.startsWith(`${ISSUES_CODES.providerFailed}: `) &&
            STOP_ABORTED_PROVIDER_DIAGNOSTIC.test(action.diagnostic)
          // hh 41733 (@cto dd2fe3c7): every failed close is carried, not only the classes listed before (an aborted
          // call, a stale host identity); carrying by class silently dropped every class nobody listed. Event rows have
          // their own recovery (41164) and are not closes.
          const failedClose = action.status === "failed" && !isEventRow(action)
          // A failed resolve, or a plan row that names no key yet, resumes the branch's whole attempt (41156, 41228).
          const resumeWholeAttempt =
            failedClose &&
            (action.diagnostic.startsWith(`${ISSUES_CODES.providerFailed}: resolve `) || action.providerId === "")
          if (failedClose) {
            stale.set(identity, {
              branch: action.branch,
              mergedEvent: action.mergedEvent,
              providerId: action.providerId,
              ...(resumeWholeAttempt ? { resume: true as const } : {}),
            })
            // A close km refused because its writer is stopped on purpose is held, not failed: it spends no attempt.
            if (!abortedMidFlight && !STATE_WRITER_STOPPED.test(action.diagnostic)) failedHere.add(action.branch)
            const at = typeof previous.startedAt === "string" ? previous.startedAt : new Date().toISOString()
            since.set(action.branch, since.get(action.branch) ?? at)
            openClose(action.branch, action.mergeSha, action.diagnostic, since.get(action.branch) ?? at)
          } else if (action.status !== "record-failed") {
            stale.delete(identity)
            if (action.status === "fulfilled" && (action as { verb?: unknown }).verb === "close") {
              closedHere.add(action.branch)
            }
          }
        }
        // A record whose close landed for the branch starts its count again; the phase-complete row is written after
        // a failed close too, so it settles nothing.
        for (const branch of closedHere) {
          if (failedHere.has(branch)) continue
          attempts.delete(branch)
          since.delete(branch)
          open.delete(branch)
        }
        for (const branch of failedHere) attempts.set(branch, (attempts.get(branch) ?? 0) + 1)
      } catch (error) {
        // delete-fallback-allow: a record this catch cannot read counts in `unreadable`, and any count above 0 skips
        // prunePostMergeEvidence for this start, so a failed read can only shrink what is deleted, to nothing (hh 43532).
        unreadable++
        options.report("post-merge evidence unavailable at " + path + ": " + String(error))
      }
    }
    // settle() counts on from here, so a close that keeps failing across restarts still reaches the abandoned notice.
    const carriedBranches = new Set([...stale.values()].map(({ branch }) => branch))
    // hh #42618: the records just read are the only place a carried branch's attempt count lives, and a give-up marker
    // is an end state; every other record past the retention age is walked by no one again.
    // hh 43532: a record that could not be read may carry a branch the keep-set below then lacks, so a start with any
    // unreadable record prunes nothing and says so; the next start that reads every record prunes as usual.
    if (unreadable > 0) {
      options.report(
        `post-merge evidence not pruned: ${String(unreadable)} record(s) could not be read, so the branches recovery still needs are not known`,
      )
    } else {
      prunePostMergeEvidence(directory, read, new Set([...carriedBranches, ...ended]), options.report)
    }
    for (const [branch, count] of attempts) {
      if (carriedBranches.has(branch)) failures.set(branch, Math.max(failures.get(branch) ?? 0, count))
    }
    for (const branch of open.keys()) if (!carriedBranches.has(branch)) open.delete(branch)
    tellOpen()
    return [...stale.values()]
  }
  /** The next attempt's context, and the base of every round coalesced into it: the attempt resolves the earliest. */
  let pending: Readonly<{ context: C; bases: ReadonlyArray<string | undefined> }> | undefined
  /** A failed attempt's branches, waiting for the next nudge (37513); folded into `pending` as soon as one exists. */
  let carried: Readonly<{ context: C; bases: ReadonlyArray<string | undefined> }> | undefined
  /** Failed attempts per merged branch since its last settled one (37513). */
  const failures = new Map<string, number>()
  /** Every close carried after a failure, by branch (hh 41733): health states it until it settles or is given up on. */
  const open = new Map<string, OpenClose>()
  const openClose = (branch: string, merge: string, error: string, firstFailed: string): void => {
    open.set(branch, {
      branch,
      merge,
      error: error.slice(0, 300),
      since: open.get(branch)?.since ?? firstFailed,
    })
  }
  const tellOpen = (): void => {
    const closes = [...open.values()].sort((a, b) => a.since.localeCompare(b.since))
    options.open?.(closes.length === 0 ? undefined : { count: closes.length, closes })
  }
  /**
   * The base of the round that last delivered each branch still owed (37513). A carried branch takes only its own
   * round's base, so a branch that settled never keeps an early base live, which would stop recordMergedEvents
   * skipping an earlier delivery of a branch merged again (@dev/4).
   */
  const baseOf = new Map<string, string | undefined>()
  // hh #42618: a restart resumes from the mark the last startup walk kept, instead of asking every settled event again.
  const recoveryProgress: IssueEventRecoveryProgress = readRecoveryProgress(options.workdir, options.report)
  /** The startup recovery still owed: set while a pass held any retained event, cleared by the pass that holds none. */
  let recoveryOpen: C["startupEvents"]
  let recoveryContinues = false
  let active: Promise<void> | undefined
  // #42288 (@cto 5a0b784d): two queues, so a round's cleanup never starves behind an unbounded startup catch-up. A
  // round goes first; a running catch-up yields to it at its next boundary and resumes after it, from its own durable
  // progress (closed requests stay closed, the sweep keeps its cursor). Before, both coalesced into one slot behind the
  // catch-up, and a service that relaunched every ten minutes ran one round cleanup in thirty lifetimes.
  let cleanupPending: C | undefined
  let catchupPending: C | undefined
  let cleanupActive: Promise<void> | undefined
  let catchupYield: AbortController | undefined
  const isCatchup = (context: C): boolean => context.catchup === true
  let closing = false
  const eventBranches = (context: C): readonly string[] =>
    context.mergedEvents === undefined
      ? context.merged
      : context.mergedEvents.filter((branch) => context.merged.includes(branch))
  /**
   * The actor this round's writes carry (hh #39534): the round's declaration when it was read — `null` there meaning
   * it names no key — and the queue's start-time value only for a round that read no declaration at all.
   */
  const actorOf = (context: C): string | undefined =>
    context.eventActor === undefined ? options.eventActor : (context.eventActor ?? undefined)
  const coalesce = (previous: C | undefined, context: C): C =>
    previous === undefined
      ? context
      : {
          ...context,
          merged: [...new Set([...previous.merged, ...context.merged])],
          mergedEvents: [...new Set([...eventBranches(previous), ...eventBranches(context)])],
          startupEvents: previous.startupEvents ?? context.startupEvents,
          staleCloses: [
            ...(previous.staleCloses ?? []).filter(({ branch }) => previous.merged.includes(branch)),
            ...(context.staleCloses ?? []).filter(({ branch }) => context.merged.includes(branch)),
          ],
        }
  // The existing service stays resident: keep only its last validated snapshot across sequential attempts.
  let completedQueue: Readonly<{ branch: string; value: EventQueue }> | undefined
  const dropPending = (): void => {
    if (carried !== undefined) {
      options.report(
        JSON.stringify(carried.context.merged) +
          ": failed post-merge issue updates dropped during shutdown; the next service's startup catch-up retries them",
      )
      carried = undefined
    }
    if (pending === undefined) return
    options.report(
      JSON.stringify(pending.context.merged) +
        ": pending post-merge attempt dropped during shutdown; startup catch-up handles remaining environment rows; branches without rows need branch triage",
    )
    pending = undefined
  }
  const dropCleanupPending = (): void => {
    for (const dropped of [cleanupPending, catchupPending]) {
      if (dropped === undefined) continue
      options.report(
        JSON.stringify(dropped.merged) +
          ": pending post-merge cleanup dropped during shutdown; startup catch-up handles remaining environment rows; branches without rows need branch triage",
      )
    }
    cleanupPending = undefined
    catchupPending = undefined
  }
  const takeNext = (): C | undefined => {
    const next = cleanupPending ?? catchupPending
    if (next === cleanupPending) cleanupPending = undefined
    else catchupPending = undefined
    return next
  }
  const pumpCleanup = async (): Promise<void> => {
    while (!options.stop?.aborted) {
      const next = takeNext()
      if (next === undefined) break
      const yielding = isCatchup(next) ? new AbortController() : undefined
      catchupYield = yielding
      let end: PostMergeCleanupEnd | void = undefined
      try {
        end = await options.cleanup(next, yielding?.signal)
      } catch (error) {
        options.report(
          "post-merge cleanup failed for " + next.target + "; retained for the next catch-up: " + String(error),
        )
      } finally {
        catchupYield = undefined
      }
      // A catch-up that yielded is not finished: it waits behind the round that took its turn, never dropped. One that
      // was told to yield but ran every pass to its end is finished: only the cleanup knows whether it stopped early
      // (post-merge review 10f9038c), so a signal that fired is not read as a yield.
      if (yielding !== undefined && end?.yielded === true && !options.stop?.aborted) {
        options.report(
          JSON.stringify(next.merged) + ": startup catch-up yielded to a round's cleanup; it resumes after that round",
        )
        catchupPending = coalesce(catchupPending, next)
      }
    }
    if (options.stop?.aborted) dropCleanupPending()
  }
  const startCleanup = (): void => {
    cleanupActive = pumpCleanup()
      .catch((error) => options.report("post-merge cleanup failed: " + String(error)))
      .finally(() => {
        cleanupActive = undefined
        if ((cleanupPending !== undefined || catchupPending !== undefined) && !options.stop?.aborted) startCleanup()
      })
  }
  const scheduleCleanup = (context: C): void => {
    if (isCatchup(context)) catchupPending = coalesce(catchupPending, context)
    else {
      cleanupPending = coalesce(cleanupPending, context)
      // Only a round that merged something has cleanup worth jumping the line for; an empty round waits its turn, so a
      // restart's first, empty round never cuts the catch-up short before it closes anything.
      if (context.merged.length > 0) catchupYield?.abort()
    }
    if (cleanupActive === undefined) startCleanup()
  }
  /** The round's `merged` item events; a failure is reported and returned, never thrown into the update or close. */
  const mergedEvents = async (
    context: C,
    rounds: ReadonlyArray<string | undefined>,
  ): Promise<
    Readonly<{
      actions: Array<Record<string, unknown>>
      failed: boolean
      /** The held recoveries' receipt reads, run only after this round's closes (hh #43114); never throws. */
      recover: () => Promise<Array<Record<string, unknown>>>
    }>
  > => {
    const branches = eventBranches(context)
    if (branches.length === 0 && context.startupEvents === undefined) {
      return { actions: [], failed: false, recover: nothingToRecover }
    }
    const { git, store } = options
    const { queueBranch, remote } = context
    const bases = rounds.filter((base): base is string => base !== undefined)
    if (
      git === undefined ||
      store === undefined ||
      queueBranch === undefined ||
      remote === undefined ||
      bases.length === 0 ||
      bases.length < rounds.length
    ) {
      const missing = [
        ...(git === undefined ? ["git"] : []),
        ...(store === undefined ? ["store"] : []),
        ...(queueBranch === undefined ? ["queueBranch"] : []),
        ...(remote === undefined ? ["remote"] : []),
        ...(bases.length === 0 || bases.length < rounds.length ? ["base"] : []),
      ]
      // Reported, not counted as failed: production cannot arrive here. queue-core-commands.ts creates this runner
      // with git and store, and its context type requires queueBranch, remote and base; only the unit tests of the
      // update, close and cleanup lifetimes omit them.
      options.report(`merged events not recorded: missing input(s) ${missing.join(", ")}`)
      return { actions: [], failed: false, recover: nothingToRecover }
    }
    try {
      const eventActor = actorOf(context)
      const record = (
        live: readonly string[],
        startupEvents: C["startupEvents"],
      ): ReturnType<typeof recordMergedEvents> =>
        recordMergedEvents({
          branches: live,
          startupEvents,
          queue: queueBranch,
          store,
          git,
          remote,
          target: context.target,
          bases,
          ...(context.projectRoot === undefined ? {} : { projectRoot: context.projectRoot }),
          cwd: options.cwd,
          workdir: options.workdir,
          env: options.env,
          ...(eventActor === undefined ? {} : { eventActor }),
          launchEvent: options.launchEvent ?? launchIssueEvent,
          ...(options.issueEventClock === undefined ? {} : { issueEventClock: options.issueEventClock }),
          recovery: recoveryProgress,
          refusedTargets,
          report: options.report,
          stop: options.stop,
        })
      // Keep the retained-history walk behind current issue work (#41249, #43114). Startup catch-up also owes closes
      // even when it has no new merged events, so defer its retained walk too (#44043).
      const recoverAfterCloses =
        context.startupEvents !== undefined &&
        ((isCatchup(context) && context.merged.length > 0) ||
          (branches.length > 0 && context.startupEvents === recoveryOpen))
      const live = await record(branches, recoverAfterCloses ? undefined : context.startupEvents)
      const recover = async (): Promise<Array<Record<string, unknown>>> => {
        try {
          const own = await live.recover()
          if (!recoverAfterCloses || options.stop?.aborted) return own
          const retained = await record([], context.startupEvents)
          return [...own, ...retained.outcomes, ...(await retained.recover())]
        } catch (error) {
          // silent-fallback-allow: the failure is reported first through options.report, naming the error; the round
          // carries on with no recovered events, and the held events stay owed for the next round.
          options.report("held issue events not recovered: " + String(error))
          return []
        }
      }
      return {
        actions: live.outcomes,
        failed: live.outcomes.some(
          ({ recovery, status }) => recovery !== true && (status === "failed" || status === "unavailable"),
        ),
        recover,
      }
    } catch (error) {
      options.report("merged events not recorded: " + String(error))
      return { actions: [], failed: true, recover: nothingToRecover }
    }
  }
  const attempt = async (context: C, bases: ReadonlyArray<string | undefined>): Promise<AttemptOutcome> => {
    const id = new Date().toISOString().replaceAll(":", "-") + "-" + randomUUID()
    const path = join(directory, id + ".json")
    const stdout = join(directory, id + ".stdout.log")
    const stderr = join(directory, id + ".stderr.log")
    const startedAt = new Date().toISOString()
    const provenance = { ...context, bases, cwd: options.cwd, startedAt, stdout, stderr }
    /**
     * Whether this attempt can close at all: the same inputs `closeMergedIssues` needs. Its plan rows are written
     * before the events phase, so a stop that aborts any later phase still leaves one row per merged branch (hh 41228).
     */
    const closes =
      context.merged.length > 0 &&
      options.git !== undefined &&
      options.store !== undefined &&
      context.projectRoot !== undefined &&
      context.queueBranch !== undefined
    const planned = closes ? plannedCloses(context.merged) : []
    evidence(stdout, () => {
      writeFileSync(stdout, "")
    })
    evidence(stderr, () => {
      writeFileSync(stderr, "")
    })
    evidence(path, () => {
      atomicWriteFileSync(
        path,
        JSON.stringify({
          ...provenance,
          status: "running",
          ...(planned.length === 0 ? {} : { issueActions: planned }),
        }) + "\n",
      )
    })
    let issueActions: Array<Record<string, unknown>> = [...planned]
    // The close phase's own rows, kept apart from the event phase's: settlement reads exactly these (@dev/13 4th case).
    let closedOutcomes: Array<Record<string, unknown>> = []
    // 29630 (@cto 5a66fb46): no provider update runs here; Yrd's own closer below is the only issue writer.
    let settled: Record<string, unknown> =
      context.merged.length === 0 ? { status: "skipped", reason: "nothing merged this round" } : { status: "succeeded" }
    let eventsFailed = false
    /** Set when the failure names no branch: the attempt as a whole (37513). */
    let failedWhole = false
    try {
      if (context.startupEvents !== undefined && options.git !== undefined) {
        const missing = await declarationGap(
          options.git,
          context.startupEvents.target,
          context.projectRoot ?? options.cwd,
        )
        options.missing?.(missing)
        if (missing !== undefined) options.report(missingIssueVerbsLine(missing))
      }
      // Before the update and the close, so an issue reads merged, then closed. Never needs --project-root.
      const events = await mergedEvents(context, bases)
      issueActions = [...planned, ...events.actions]
      eventsFailed = events.failed
      // An event write that failed without a branch row names nobody, so it is charged to every branch (@dev/4).
      if (
        events.failed &&
        !events.actions.some(
          ({ recovery, status, branch }) => recovery !== true && failingStatus(status) && typeof branch === "string",
        )
      ) {
        failedWhole = true
      }
      if (closes) {
        const eventActor = actorOf(context)
        const closed = await closeMergedIssues({
          branches: context.merged,
          staleCloses: context.staleCloses?.filter(({ branch }) => !eventBranches(context).includes(branch)),
          queue: context.queueBranch,
          store: options.store,
          git: options.git,
          projectRoot: context.projectRoot,
          target: context.target,
          workdir: options.workdir,
          cwd: options.cwd,
          env: options.env,
          ...(eventActor === undefined ? {} : { eventActor }),
          report: options.report,
          stop: options.stop,
          knownQueue: completedQueue?.branch === context.queueBranch ? completedQueue.value : undefined,
          ...(context.remote === undefined ? {} : { remote: context.remote }),
          launchEvent: options.launchEvent ?? launchIssueEvent,
          ...(options.issueEventClock === undefined ? {} : { issueEventClock: options.issueEventClock }),
        })
        closedOutcomes = [...closed.outcomes]
        issueActions = [...issueActions, ...closed.outcomes]
        if (issueActions.some(({ recovery, status }) => recovery !== true && failingStatus(status))) {
          settled = { ...settled, status: "failed" }
        }
        if (closed.queue !== undefined) completedQueue = { branch: context.queueBranch, value: closed.queue }
        if (isCatchup(context) && context.startupEvents !== undefined) {
          // A stop during retained replay must leave the close results available to the next startup (#44043).
          const progress = settlePlanned(planned, closedOutcomes, options.stop?.aborted === true)
          evidence(path, () => {
            atomicWriteFileSync(
              path,
              JSON.stringify({
                ...provenance,
                status: "running",
                issueActions: [...progress, ...issueActions.slice(planned.length)],
              }) + "\n",
            )
            for (const { branch, status, diagnostic } of progress) {
              if (typeof branch !== "string") continue
              if (status === "fulfilled") open.delete(branch)
              if (status === "failed" && typeof diagnostic === "string") {
                openClose(branch, open.get(branch)?.merge ?? context.target, diagnostic, startedAt)
              }
            }
            tellOpen()
          })
        }
      } else if (context.merged.length > 0 && context.projectRoot === undefined) {
        options.report(
          "automatic issue close skipped: pass --project-root <path> to opt in; issues.yml must be committed at the delivered merge in that repository",
        )
      } else if (context.merged.length > 0) {
        const missing = [
          ...(options.git === undefined ? ["git"] : []),
          ...(options.store === undefined ? ["store"] : []),
          ...(context.queueBranch === undefined ? ["queueBranch"] : []),
        ]
        const reason = `automatic issue close unavailable: explicit projectRoot ${context.projectRoot} has missing input(s): ${missing.join(", ")}`
        settled = { status: "unavailable", reason }
        options.report(reason)
      }
      // hh #43114 (@cto 1eecb143): the held recoveries' receipt reads run only now, after this round's closes, so a
      // slow read or a stop mid-read never leaves a live close unrun.
      const recovered = await events.recover()
      issueActions = [...issueActions, ...recovered]
      if (context.startupEvents !== undefined) {
        const eventRows = [...events.actions, ...recovered]
        options.held?.(heldIssueEvents(eventRows))
        // hh 41249: recovery stays open while an event is held for a cause the next pass can cure, so every later
        // pass asks again; it continues on its own only while the pass budget left events unasked. A cause no pass
        // cures (an undeclared verb, a conflicting request) waits for the next startup, and costs later passes nothing.
        const heldRows = eventRows.filter(
          ({ recovery, status, diagnostic }) =>
            recovery === true && status === "unavailable" && ASKED_AGAIN_NEXT_PASS.test(String(diagnostic)),
        )
        recoveryOpen = heldRows.length > 0 ? context.startupEvents : undefined
        // hh 42459: only a pass that settled something starts the next one at once. A pass whose every read was held
        // (a provider timing out every read) would otherwise loop back to back; it waits for the next round instead.
        const settledAny = eventRows.some(
          ({ recovery, status }) =>
            recovery === true && (status === "fulfilled" || status === "ended" || status === "launched"),
        )
        recoveryContinues =
          settledAny &&
          heldRows.some(({ diagnostic }) => String(diagnostic).startsWith(ISSUE_EVENT_RECOVERY_BUDGET_SPENT))
      }
      if (eventsFailed) settled = { ...settled, status: "failed" }
    } catch (error) {
      const reason = "post-merge issue close attempt unavailable: " + String(error)
      failedWhole = true
      settled = { status: "unavailable", reason }
      options.report(reason)
    } finally {
      // hh 41228 (@cto b606374b): a planned close the stop left unrun stays a row recovery carries, and the attempt is
      // never recorded succeeded while one is open. Settling before the write is what makes a graceful stop evidence.
      const attempted = issueActions.filter((row) => !planned.includes(row))
      const stopped = options.stop?.aborted === true
      const settledPlanned = settlePlanned(planned, closedOutcomes, stopped)
      issueActions = [...settledPlanned, ...attempted]
      const leftOpen = settledPlanned.some(({ status }) => status === "pending" || status === "not-attempted")
      const failing = issueActions.filter(({ recovery, status }) => recovery !== true && failingStatus(status))
      const onlyCutOff =
        stopped &&
        !failedWhole &&
        failing.every(({ diagnostic }) => STOP_ABORTED_PROVIDER_DIAGNOSTIC.test(String(diagnostic)))
      if ((settled.status === "succeeded" && leftOpen) || (settled.status === "failed" && onlyCutOff)) {
        settled = {
          status: "interrupted",
          reason: "the queue's stop ended the pass before every planned close ran",
        }
      }
      evidence(path, () => {
        atomicWriteFileSync(
          path,
          JSON.stringify({ ...provenance, ...settled, issueActions, endedAt: new Date().toISOString() }) + "\n",
        )
      })
      // Its own provider has settled; earlier cleanup must not hold up the
      // next provider. The separate cleanup lifetime still owns serial drain.
      scheduleCleanup(context)
    }
    if (settled.status !== "failed" && settled.status !== "unavailable") {
      return { failed: [], reason: "", evidence: path }
    }
    const roundActions = issueActions.filter(({ recovery }) => recovery !== true)
    const diagnostic = roundActions.find((action) => failingStatus(action.status) && "diagnostic" in action)
    const reason = [
      String(settled.status),
      ...(typeof settled.exitCode === "number" ? ["exit " + String(settled.exitCode)] : []),
      ...(typeof settled.signal === "string" ? ["signal " + settled.signal] : []),
      ...(settled.timedOut === true ? ["timed out"] : []),
      ...(typeof settled.reason === "string" ? [settled.reason] : []),
      ...(diagnostic !== undefined && "diagnostic" in diagnostic ? [String(diagnostic.diagnostic)] : []),
    ].join(", ")
    const failed = chargedBranches(context.merged, roundActions, failedWhole)
    return { failed, held: heldBranches(failed, roundActions, failedWhole), reason, evidence: path }
  }
  /** Fold the carried branches into `pending`, whose newer context wins every field but `merged`. */
  const foldCarried = (): void => {
    if (carried === undefined) return
    pending =
      pending === undefined
        ? carried
        : { context: coalesce(carried.context, pending.context), bases: [...carried.bases, ...pending.bases] }
    carried = undefined
  }
  /** Carry what an attempt left owed into the next attempt, or name it after the last allowed failure (37513). */
  const settle = async (next: NonNullable<typeof pending>, outcome: AttemptOutcome): Promise<void> => {
    // A reload's abort fails its in-flight attempt on purpose; the next service's startup catch-up owns it.
    if (options.stop?.aborted) return
    for (const branch of next.context.merged) {
      if (outcome.failed.includes(branch)) continue
      failures.delete(branch)
      baseOf.delete(branch)
      open.delete(branch)
    }
    const again: string[] = []
    const given: AbandonedPostMerge[] = []
    // A close km refused as state-writer-stopped is held: carried, named in health, and charged no attempt.
    const held = new Set(outcome.held ?? [])
    for (const branch of outcome.failed) {
      const count = (failures.get(branch) ?? 0) + (held.has(branch) ? 0 : 1)
      if (count < POST_MERGE_ATTEMPTS) {
        failures.set(branch, count)
        again.push(branch)
        openClose(branch, open.get(branch)?.merge ?? next.context.target, outcome.reason, new Date().toISOString())
      } else {
        failures.delete(branch)
        baseOf.delete(branch)
        open.delete(branch)
        given.push({ branch, attempts: count, reason: outcome.reason, evidence: outcome.evidence })
      }
    }
    tellOpen()
    if (again.length > 0) {
      const bases = [...new Set(again.map((branch) => baseOf.get(branch)))]
      const owed = { context: { ...next.context, merged: again, startupEvents: undefined }, bases }
      carried =
        carried === undefined
          ? owed
          : { context: coalesce(carried.context, owed.context), bases: [...carried.bases, ...owed.bases] }
      if (pending !== undefined) foldCarried()
    }
    if (given.length === 0) return
    for (const each of given) {
      // hh 41733: the give-up is recorded where recover() reads, so no later start carries the branch again.
      const marker = join(
        directory,
        `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID()}${ABANDONED_SUFFIX}`,
      )
      evidence(marker, () => {
        atomicWriteFileSync(marker, JSON.stringify(abandonedRecord(each)) + "\n")
      })
      options.report(
        "post-merge issue update for " +
          each.branch +
          " failed " +
          String(each.attempts) +
          " attempts and is no longer carried: " +
          each.reason +
          "; evidence " +
          each.evidence +
          "; its issue stays open until its close is rerun",
      )
    }
    // A reload's stop wins over the hand-off: the line above already names each branch.
    if (options.stop?.aborted) return
    try {
      await options.abandoned?.(next.context, given)
    } catch (error) {
      options.report(
        "could not hand on the abandoned post-merge updates for " +
          JSON.stringify(given.map(({ branch }) => branch)) +
          ": " +
          String(error),
      )
    }
  }
  const waiting = (): typeof pending => pending
  // The pump loop's own admission: under a stop only a round that merged branches gets its evidence-only attempt.
  const admits = (round: typeof pending): round is NonNullable<typeof pending> =>
    round !== undefined && (!options.stop?.aborted || round.context.merged.length > 0)
  const pump = async (): Promise<void> => {
    // A stop that arrives before an attempt starts still leaves the evidence recovery reads (hh 41228): one attempt
    // records a planned close row per merged branch and settles each not-attempted, so a merged branch is never
    // dropped without a trace. That attempt writes evidence only; the event and close phases return on the stop.
    while (admits(pending)) {
      const next = pending
      pending = undefined
      await settle(next, await attempt(next.context, next.bases))
      // Under a stop, no recovery pass follows; the loop condition admits only a round that merged branches, so a
      // round nudged in during the attempt above gets its own evidence-only attempt too (hh 42685; 41228).
      if (options.stop?.aborted) continue
      if (recoveryOpen === undefined) continue
      // A nudge during the attempt may have queued a round; the compiler cannot see that write through the await.
      const queued = waiting()
      if (queued !== undefined) {
        const context = { ...queued.context, startupEvents: queued.context.startupEvents ?? recoveryOpen }
        pending = { ...queued, context }
      } else if (recoveryContinues) {
        // No round is waiting: one more pass, for recovery alone, on the bases this pass already proved.
        pending = {
          context: { ...next.context, merged: [], staleCloses: [], startupEvents: recoveryOpen },
          bases: next.bases,
        }
      }
    }
    if (options.stop?.aborted) dropPending()
  }
  const start = (): void => {
    active = pump()
      .catch((error) => options.report("post-merge attempt failed: " + String(error)))
      .finally(() => {
        active = undefined
        // hh 42865 (@cto 77e475e8): a round nudged after the pump resolved but before this ran saw it still active, so
        // it started none; restart on the loop's own admission, or a merged round under a stop gets neither attempt nor line.
        if (admits(pending)) start()
      })
  }
  const nudge = (context: C): void => {
    if (closing) return
    // hh #39534: a declaration can gain or lose `event-actor` while the queue runs; say so per change, so a config
    // move shows in the service log instead of only in the actor of an event nobody reads until something looks wrong.
    const roundActor = actorOf(context)
    if (context.eventActor !== undefined && roundActor !== options.eventActor) {
      options.report(
        `post-merge: this round's ${
          context.eventActor === null
            ? "declaration has no event-actor"
            : `declaration names event-actor ${JSON.stringify(context.eventActor)}`
        }; the queue started with ${
          options.eventActor === undefined ? "none" : JSON.stringify(options.eventActor)
        }, so this round's writes ${roundActor === undefined ? "use the default actor" : "use the declared name"}`,
      )
    }
    for (const branch of context.merged) {
      // A branch still owed keeps its earlier round's base: that base precedes both deliveries, so a re-merge
      // during an outage does not skip the earlier delivery's merged event (@dev/4 GO 546f9f23).
      if (!baseOf.has(branch)) baseOf.set(branch, context.base)
      // A fresh delivery starts its count again; a close startup recovery carries keeps the count recover() read from
      // the records, or a restart would reset it every time (hh 41733).
      if (!context.staleCloses?.some((row) => row.branch === branch)) failures.delete(branch)
    }
    foldCarried()
    const round =
      recoveryOpen === undefined || context.startupEvents !== undefined
        ? context
        : { ...context, startupEvents: recoveryOpen }
    // Coalescing keeps the newest round's context; its bases keep every round's, so no delivery is skipped (#31194).
    pending = { context: coalesce(pending?.context, round), bases: [...(pending?.bases ?? []), context.base] }
    if (active !== undefined) return
    start()
  }
  const drain = async (): Promise<void> => {
    while (active !== undefined) await active
  }
  const close = async (): Promise<void> => {
    closing = true
    // Production reload aborts first. Without abort, an active attempt's
    // finally may still offer its own cleanup; both lifetimes drain below.
    if (options.stop !== undefined) {
      // hh 42685: an aborted reload leaves a merged round to the pump, whose evidence-only attempt records it.
      if (!options.stop.aborted || !(pending?.context.merged.length ?? 0)) dropPending()
      dropCleanupPending()
    }
    await drain()
    // hh 42865: whatever is still pending once every attempt has drained is named, never left unsaid.
    if (options.stop !== undefined) dropPending()
    while (cleanupActive !== undefined) await cleanupActive
  }
  return { nudge, recover, [Symbol.asyncDispose]: close }
}
