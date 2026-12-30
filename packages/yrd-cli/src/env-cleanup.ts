import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"
import { adaptProcessGit, createProcess, gitTransportEnvironment } from "@yrd/process"
import {
  configMatches,
  createEventStore,
  gitIn,
  isAncestor,
  isOpen,
  issuesOf,
  normalizedRemote,
  preflightQueueGitConfig,
  preflightGitProcess,
  readBranchHistory,
  readRemoteCommit,
  refAt,
  registeredWorktrees,
  remoteUrl,
  runnerFor,
  selectionFor,
  type Git,
  type GitRunner,
  type GitSelection,
  type GitAuthCure,
  type QueueConfig,
  type QueueRunOutcome,
} from "@yrd/queue-core"
import { createLocalGitProcess } from "git-super/process"
import {
  assertNoPrivateStore,
  createLocalGitWorktreeStore,
  createGitWorktreeStore,
  IgnoredPayloadError,
  PrivateStoreRefusalError,
  type ComponentCustodyFreshness,
} from "git-super/worktree"
import { inspectProcessCwds, resolveContainedPath, type ProcessCwdProjection } from "removely"
import {
  assertNoLiveEnvironmentUse,
  censusReader,
  censusReaderLine,
  environmentCwdHolder,
  processCwdCoverage,
  validateLiveEnvironmentUses,
} from "./env-close-holders.ts"
import {
  DirtyEnvironmentError,
  IncompleteCensusError,
  PrivateCheckoutRefusalError,
  closeEnvironment,
  dropGoneEnvironment,
  environmentInventory,
  privateStoreVerifyCommand,
} from "./env-commands.ts"
import {
  CloseRequestAlreadyStandsError,
  ENV_CLOSE_PREDICATE,
  MAX_COVERAGE_ATTEMPTS,
  closeRequestFile,
  dropCloseRequest,
  envRequestFile,
  listCloseRequests,
  listStagedCloseRequests,
  markCloseRequestNamed,
  readCloseRequest,
  requesterOf,
  restoreCloseRequest,
  stageCloseRequest,
  standCloseRequest,
  unstageCloseRequest,
  writeCloseRequest,
  type EnvCloseRequest,
  type EnvCloseRequestOptions,
  type EnvReleaseRequest,
  type StoredEnvRequest,
  type StoredReleaseRequest,
} from "./env-close-requests.ts"
import { environmentProvenance } from "./env-cleanup-provenance.ts"
import { readEnvIssueState, type EnvIssueState } from "./env-issue-state.ts"
import {
  mergedCloseKeepReason,
  readEnvOpenRecord,
  throwIfStandingLifetime,
  type EnvOpenRecordRead,
} from "./env-open-record.ts"
import { repositoryHere } from "./declaration.ts"
import type { YrdCliExitCode, YrdCliIO } from "./types.ts"
import type { WorktreeRemovalProof } from "./branch-retirement.ts"

/**
 * A round charged the spawn-producing evaluation of at most this many
 * environments, so the first pass over the fleet's whole registry is sliced
 * across rounds instead of exceeding the 27723 cost bar (30 s, 400 spawns) in
 * one of them: the registry holds hundreds of rows, and each costs several Git
 * calls. `cursor` is where the next round resumes,
 * so progress is guaranteed even when a row keeps failing its cheap checks.
 *
 * Measured 2026-10-06 against the delivered fleet registry: a 16-row round took
 * 28.8 s and 29.4 s (two in a row), because the issue-status lookup costs ~2 s
 * per distinct issue — too close to the 30 s bar to be safe. At 8 rows the same
 * work is ~14 s, and the git spawns stay far below 400 (an instrumented read of
 * this path measured 4 per row).
 */
const SWEEP_INSPECTION_BATCH = 8
// #41802 (@cto a842a026): locked closes run against one wall-time budget per round, not a count. One close per round
// (4cee485a) could never drain a backlog: closes cost 100-465 s, each round re-filed ~50 ended environments, and 62
// requests stood from 00:38 on 2026-12-07. Cleanup runs after the round's flock is released, so the budget never holds
// a merge; no close STARTS once it is spent or the round is stopping, and one already running finishes.
const CLOSE_BUDGET_MS = 10 * 60_000
// The independent registry sweep still yields after one locked close per round, including a kept result or a throw.
const CLOSE_ATTEMPTS_PER_ROUTE = 1
// A delegated release unblocks a seat now; it has its own budget, ahead of the close backlog (29772).
const RELEASE_ATTEMPTS_PER_ROUND = 1

/** One row of a release receipt, as `releaseRetainedCheckouts` reports it. */
type ReleaseRoundRow = Readonly<{ repo: string; branch: string; reason: string; detail?: string }>

/**
 * The round's own run of a delegated `drop --release-checkout` (29772): the same release, `--apply`, under the
 * same admission, using the queue round's own census, which may also be incomplete.
 */
export type ReleaseCheckoutRound = (request: StoredReleaseRequest) => Promise<
  Readonly<{
    removed: readonly ReleaseRoundRow[]
    alreadyRetired: readonly ReleaseRoundRow[]
    kept: readonly ReleaseRoundRow[]
    failed: readonly ReleaseRoundRow[]
    needsDelegation: readonly ReleaseRoundRow[]
  }>
>
// Covers opening through the first commit, including time waiting for review, unless the bay's recorded expiry has
// passed first (34711).
const FRESH_ENVIRONMENT_GRACE_MS = 24 * 60 * 60 * 1000
/**
 * 33170: the wall time one round may spend reading recorded issues' states. A read costs about 1.5 s against the
 * hh vault (measured 2026-11-10), and a round inspects at most SWEEP_INSPECTION_BATCH rows.
 */
const ISSUE_READ_BUDGET_MS = 5_000
/** 33170: how long the size read before a removal may take; past it the size is "unknown". */
const SIZE_READ_TIMEOUT_MS = 30_000

/**
 * Resume state for the sweep. The cursor is a HINT read from the run's own
 * state dir, never authority: every row is re-evaluated by the rule, so a
 * missing, unreadable or stale hint costs time and nothing else (ruling 27723
 * durable cursor, 2026-10-06). Without it, a landing that moves vendor/yrd
 * restarts the service and restarts the sweep, so under landing churn the tail
 * of the registry — the backlog this change exists to retire — starves.
 */
export type PersistedCustodyRefusal = Readonly<{
  head: string
  branch?: string
  targetBranch: string
  endingEvent?: string
  component?: string
  fingerprint: string
  why: string
  recordedAt: string
}>

/** How long an environment refused for its own content is left alone while its commit and branch stay the same. */
const CONTENT_REST_MS = 24 * 60 * 60_000

type ContentRest = Readonly<{
  head: string
  branch?: string
  /** The branch's ending this try was made for; the general sweep has none. */
  ending?: string
  /** The queue's `derivable:` at that try. */
  derivable: string
  kind: "ignored files" | "unsaved changes"
  why: string
  since: string
}>

type CleanupProgress = {
  cursor: number
  hint: string | undefined
  loaded: boolean
  /**
   * The last row written per path, as `result\u0000why`, so a kept folder is written once per CHANGE of
   * reason rather than once per round (log-retention ruling 2026-10-16, "Not archival": ~50 unchanged keeps
   * reprinted every 2 minutes is writer volume, not signal). It is PERSISTED beside the resume cursor, in the
   * hint file this sweep already writes (extended, never a new state kind — @chief accepted the judgement call
   * 2026-10-16), so a restart, or a landing that advances the vendor/yrd pin, does not reprint the registry
   * either. It is bounded to the registry the round walked, so a retired environment leaves no entry behind.
   */
  reported: Map<string, string>
  /**
   * Completed `status: "blocked"` component-custody refusals keyed by environment path (#31206, @cto 83464c62).
   * Suppression-only: a matching freshness fingerprint avoids redundant startup refiling; any mismatch, missing
   * proof, or `status: "unknown"` falls through to the full removal proof. Bounded to live `inventory.rows`.
   */
  custodyRefusals: Map<string, PersistedCustodyRefusal>
  /** Environments whose own content refused the queue's close, by path. Only the queue rests; an owner's close runs. */
  resting: Map<string, ContentRest>
}

/** Where the hint lives: the run's existing state dir, not a new config key. */
function cursorHintPath(workdir: string): string {
  return join(workdir, "state", "yrd", "environment-cleanup.json")
}

/**
 * The last-row map as the sweep's own state file carries it. An absent field is
 * the shape of a file written before the map existed — nothing reported, which
 * reprints once and is not a fault. Any other shape is uncertainty about the
 * document and throws, so the caller names the file and its reason exactly as it
 * does for a malformed cursor: guessing here would hide the next suppression.
 */
function reportedFromState(parsed: unknown): Map<string, string> {
  const field = (parsed as { reported?: unknown }).reported
  if (field === undefined) return new Map()
  if (typeof field !== "object" || field === null || Array.isArray(field)) {
    throw new Error("reported state is not a map of environment path to last row")
  }
  const reported = new Map<string, string>()
  for (const [path, key] of Object.entries(field)) {
    if (typeof key !== "string") {
      throw new Error(`reported state for ${JSON.stringify(path)} is not a last-row key`)
    }
    reported.set(path, key)
  }
  return reported
}

function custodyRefusalsFromState(parsed: unknown): Map<string, PersistedCustodyRefusal> {
  const field = (parsed as { custodyRefusals?: unknown }).custodyRefusals
  if (field === undefined) return new Map()
  if (typeof field !== "object" || field === null || Array.isArray(field)) {
    throw new Error("custodyRefusals state is not a map of environment path to refusal record")
  }
  const refusals = new Map<string, PersistedCustodyRefusal>()
  for (const [path, value] of Object.entries(field)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`custodyRefusals state for ${JSON.stringify(path)} is not an object`)
    }
    const record = value as Record<string, unknown>
    if (
      typeof record.head !== "string" ||
      !/^[0-9a-f]{40}$/u.test(record.head) ||
      (record.branch !== undefined && typeof record.branch !== "string") ||
      typeof record.targetBranch !== "string" ||
      record.targetBranch.trim() === "" ||
      (record.endingEvent !== undefined && typeof record.endingEvent !== "string") ||
      (record.component !== undefined && (typeof record.component !== "string" || record.component.trim() === "")) ||
      typeof record.fingerprint !== "string" ||
      !/^[0-9a-f]{64}$/u.test(record.fingerprint) ||
      typeof record.why !== "string" ||
      typeof record.recordedAt !== "string"
    ) {
      throw new Error(`custodyRefusals state for ${JSON.stringify(path)} has an invalid shape`)
    }
    refusals.set(path, {
      head: record.head,
      ...(record.branch === undefined ? {} : { branch: record.branch }),
      targetBranch: record.targetBranch,
      ...(record.endingEvent === undefined ? {} : { endingEvent: record.endingEvent }),
      ...(record.component === undefined ? {} : { component: record.component }),
      fingerprint: record.fingerprint,
      why: record.why,
      recordedAt: record.recordedAt,
    })
  }
  return refusals
}

function restingFromState(parsed: unknown): Map<string, ContentRest> {
  const field = (parsed as { resting?: unknown }).resting
  if (field === undefined) return new Map()
  if (typeof field !== "object" || field === null || Array.isArray(field)) {
    throw new Error("resting state is not a map of environment path to refusal")
  }
  return new Map(
    Object.entries(field as Record<string, Partial<ContentRest> | null>).map(([path, rest]) => {
      if (
        typeof rest?.head !== "string" ||
        (rest.branch !== undefined && typeof rest.branch !== "string") ||
        (rest.ending !== undefined && typeof rest.ending !== "string") ||
        typeof rest.derivable !== "string" ||
        (rest.kind !== "ignored files" && rest.kind !== "unsaved changes") ||
        typeof rest.why !== "string" ||
        typeof rest.since !== "string" ||
        Number.isNaN(Date.parse(rest.since))
      ) {
        throw new Error(`resting state for ${JSON.stringify(path)} has an invalid shape`)
      }
      return [path, rest as ContentRest]
    }),
  )
}

/** The rest a refusal for the environment's own content earns, or undefined for any other cause. */
function contentRest(
  cause: unknown,
  row: Readonly<{ head?: string; branch?: string }>,
  derivable: QueueConfig["derivable"],
  ending?: string,
): ContentRest | undefined {
  if (row.head === undefined) return undefined
  for (let at: unknown = cause; at instanceof Error; at = at.cause) {
    const ignored = at instanceof IgnoredPayloadError
    if (!ignored && !(at instanceof DirtyEnvironmentError)) continue
    return {
      head: row.head,
      ...(row.branch === undefined ? {} : { branch: row.branch }),
      ...(ending === undefined ? {} : { ending }),
      derivable: JSON.stringify(derivable ?? null),
      kind: ignored ? "ignored files" : "unsaved changes",
      why: reasonText(cause),
      since: new Date().toISOString(),
    }
  }
  return undefined
}

/** Why this environment still rests, or undefined once its commit, branch, ending or rules changed or its day is over. */
function restingReason(
  resting: Map<string, ContentRest>,
  row: Readonly<{ path: string; head?: string; branch?: string }>,
  derivable: QueueConfig["derivable"],
  ending?: string,
): string | undefined {
  const rest = resting.get(row.path)
  if (rest === undefined) return undefined
  const until = Date.parse(rest.since) + CONTENT_REST_MS
  if (
    rest.head !== row.head ||
    rest.branch !== row.branch ||
    (ending !== undefined && rest.ending !== ending) ||
    rest.derivable !== JSON.stringify(derivable ?? null) ||
    Date.now() >= until
  ) {
    resting.delete(row.path)
    return undefined
  }
  return `${rest.kind}: left alone until its commit or branch changes, at most until ${new Date(until).toISOString()}; ${rest.why}`
}

function extractComponentCustody(parsed: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof parsed === "object" &&
    parsed !== null &&
    "reason" in parsed &&
    parsed.reason === "component-custody" &&
    "custody" in parsed &&
    typeof parsed.custody === "object" &&
    parsed.custody !== null
    ? (parsed.custody as Readonly<Record<string, unknown>>)
    : undefined
}

function blockedCustodyRefusalRecord(
  custody: Readonly<Record<string, unknown>> | undefined,
  input: Readonly<{
    head: string
    branch?: string
    targetBranch: string
    endingEvent?: string
    why: string
  }>,
): PersistedCustodyRefusal | undefined {
  if (
    custody === undefined ||
    custody.status !== "blocked" ||
    typeof custody.component !== "string" ||
    custody.component.trim() === "" ||
    typeof custody.fingerprint !== "string" ||
    !/^[0-9a-f]{64}$/u.test(custody.fingerprint)
  ) {
    return undefined
  }
  return {
    head: input.head,
    ...(input.branch === undefined ? {} : { branch: input.branch }),
    targetBranch: input.targetBranch,
    ...(input.endingEvent === undefined ? {} : { endingEvent: input.endingEvent }),
    component: custody.component,
    fingerprint: custody.fingerprint,
    why: input.why,
    recordedAt: new Date().toISOString(),
  }
}

/**
 * The remedy for a retired RELEASE request: the direct verb's own invocation, carrying the recorded branch,
 * tip, issue, reason and flags, so re-filing cannot silently become a different operation (@cto 13:21 PST,
 * ruling correction 2). Nothing here claims a capable reader exists.
 */
function releaseRemedy(release: EnvReleaseRequest["release"]): string {
  const flags = [
    release.submodules ? "--submodules" : undefined,
    release.discard === true ? "--discard" : undefined,
  ].filter((flag): flag is string => flag !== undefined)
  const tail = flags.length === 0 ? "" : ` ${flags.join(" ")}`
  return `re-file the same release from the same repository: yrd drop ${release.branch} --local --release-checkout --tip ${release.tip} --issue ${release.issue} --reason ${JSON.stringify(release.reason)}${tail} (previews unless --apply)`
}

/**
 * The remedy for a retired CLOSE request: its recorded options, and the one precondition that failed, with no
 * claim that a capable reader is available on this host (@cto 13:21 PST, ruling corrections 2 and 4).
 */
function closeRemedy(options: EnvCloseRequestOptions): string {
  const flags = [
    options.retain === undefined ? undefined : `--retain ${options.retain}`,
    options.noRehome === true ? "--no-rehome" : undefined,
    options.preserve === true ? "--preserve" : undefined,
  ].filter((flag): flag is string => flag !== undefined)
  const withOptions = flags.length === 0 ? "with no options" : flags.join(" ")
  return `re-file the same close ${withOptions} from a context that can read every same-UID pid's cwd`
}

/**
 * A filed automatic close whose recorded ending the queue has moved past (the ending event, submitted head, or the
 * worktree registration no longer matches). Retrying the same request can never validate it, so it retires at once
 * with its reason — never a standing, retried refusal (#41802, @cto 76a8ecde).
 */
class StaleCloseEnding extends Error {}
class OffTarget extends Error {}
type ClosedWorktree = Readonly<{ head: string; branch: string | null }>

/**
 * Consume the durable close requests a caller filed because its own same-UID CWD
 * census could not certify the close (22894). This round uses its own census:
 * it runs the SAME `closeEnvironment` lifecycle the direct verb runs, under the
 * direct admission predicate (clean, unlocked, no holder, ancestry not required),
 * starting locked closes until CLOSE_BUDGET_MS of wall time is spent or the round stops (#41802).
 *
 * Retirement is loud and bounded. Existence is checked FIRST, so a path already
 * gone is an `already-removed` row and never a close attempt (23162: freshness at
 * destruction). The registry row is re-read, and a gone registration, a hold or a
 * moved HEAD retires the request as `stale`; stale and gone rows do not count as
 * an attempt. A refusal that leaves the environment in place and has no freshness suppression of its own — a
 * dirty tree, a borrowed checkout, a native exit, malformed output, an unproven result — is retryable at most
 * MAX_COVERAGE_ATTEMPTS rounds: the request STANDS, bounded and named, and is retried the next round, then the
 * file is DELETED with the whole request and the last refusal in its final journal row (no archive directory).
 * Component custody keeps its own standing form (#31206, @cto 83464c62): the refusal is suppressed until the
 * component or its witness/HEAD changes, and appears in the same kept listing as a standing request. A refusal
 * whose environment is already gone retires at once with its reason.
 */
async function consumeCloseRequests(
  input: Readonly<{
    workdir: string
    registry: string
    primaryRoot: string
    targetBranch: string
    custodyRefusals: Map<string, PersistedCustodyRefusal>
    resting: Map<string, ContentRest>
    /** The round's `derivable:`, handed to every close this pass makes. */
    derivable?: QueueConfig["derivable"]
    worktrees: Git
    io: YrdCliIO
    outcome: Pick<QueueRunOutcome, "run" | "log">
    onEnvironmentClosed?: (closed: ClosedEnvironment) => Promise<void>
    releaseCheckout?: ReleaseCheckoutRound
    readTip: (repository: string, branch: string) => Promise<string | undefined>
    /** The round's stop: once aborted, no further locked close starts (#41802). */
    stop?: AbortSignal
  }>,
): Promise<
  Readonly<{
    attempted: number
    closed: number
    handled: ReadonlySet<string>
    proofs: readonly WorktreeRemovalProof[]
    /** Requests left standing because `stop` fired, not because the budget ran out (#42288 review 10f9038c). */
    deferredOnStop: number
  }>
> {
  const proofs: WorktreeRemovalProof[] = []
  const { workdir, registry, worktrees, io, outcome } = input
  let liveUsePrecheckFailure: string | undefined
  const journal = (
    file: string,
    request: StoredEnvRequest | undefined,
    path: string,
    result: string,
    why: string,
    fingerprint?: string,
    timing?: Readonly<{ started_at: string; elapsed_ms: number; stages?: Readonly<Record<string, unknown>> }>,
    identity?: ClosedWorktree,
  ): void => {
    if (liveUsePrecheckFailure !== undefined) {
      why += `; live-use precheck unavailable: ${liveUsePrecheckFailure}; direct-close recheck retained`
    }
    const diagnostic =
      result === "retired"
        ? `${request?.intent === "release-checkout" ? "release" : "close"} not performed: ${why}`
        : why
    appendFileSync(
      outcome.log,
      `${JSON.stringify({
        kind: "observation",
        run: outcome.run,
        at: new Date().toISOString(),
        scope: "environment-cleanup",
        registry,
        path,
        ...(request === undefined
          ? { requestFile: file }
          : request.intent === "release-checkout"
            ? {
                request: {
                  intent: request.intent,
                  requester: request.requester,
                  at: request.at,
                  path: request.path,
                  release: request.release,
                  ...(request.coverageAttempts === undefined ? {} : { coverageAttempts: request.coverageAttempts }),
                },
              }
            : {
                request: {
                  intent: request.intent,
                  requester: request.requester,
                  at: request.at,
                  options: request.options,
                  path: request.path,
                  head: request.head,
                  ...(request.ending === undefined ? {} : { ending: request.ending }),
                  ...(fingerprint === undefined ? {} : { fingerprint }),
                  ...(request.coverageAttempts === undefined ? {} : { coverageAttempts: request.coverageAttempts }),
                },
              }),
        result,
        why: diagnostic,
        ...timing,
        ...identity,
      })}\n`,
    )
    io.stderr(`yrd: environment close request ${file}: ${result}: ${diagnostic}\n`)
  }
  // Staging exists so a crash mid-close leaves the row in a named place. That
  // place needs a reader, or the request is orphaned and unjournaled forever:
  // name every staged row, then put it back (its slot free) so this round
  // re-evaluates it existence-first, or drop it when a re-request stands.
  for (const staged of listStagedCloseRequests(workdir)) {
    let interrupted: StoredEnvRequest | undefined
    try {
      interrupted = readCloseRequest(staged)
    } catch (cause) {
      journal(staged, undefined, staged, "unreadable", String(cause))
      markCloseRequestNamed(staged)
      continue
    }
    if (interrupted === undefined) continue
    const slot = envRequestFile(workdir, interrupted)
    if (!unstageCloseRequest(staged, slot)) {
      journal(
        slot,
        interrupted,
        interrupted.path,
        "interrupted-superseded",
        `${staged} was put aside. A newer request already stands at ${slot}`,
      )
      dropCloseRequest(staged)
      continue
    }
    journal(
      slot,
      interrupted,
      interrupted.path,
      "interrupted",
      `${staged} was left by a round that died mid-close; re-evaluated this round`,
    )
  }
  // Read cheap intent metadata before choosing the oldest batch; filenames do not encode request age.
  // CLOSE_BUDGET_MS bounds locked closes. Unreadable files are named and left standing without a slot.
  const readable: Array<{ file: string; request: StoredEnvRequest }> = []
  for (const file of listCloseRequests(workdir)) {
    try {
      const standing = readCloseRequest(file)
      if (standing === undefined) continue
      readable.push({ file, request: standing })
    } catch (cause) {
      // A file this round cannot read is named and LEFT STANDING: deleting it
      // would destroy the only record of who asked for what.
      journal(file, undefined, file, "unreadable", String(cause))
      markCloseRequestNamed(file)
    }
  }
  if (readable.length === 0) return { attempted: 0, closed: 0, handled: new Set(), proofs, deferredOnStop: 0 }
  readable.sort((a, b) => {
    // A seat's own request (no `ending`) goes before the round's automatic filings for ended environments, so a
    // seat waits only behind other seats (31447, @cto 212b4ba9). Writers use UTC ISO times; retries retain the
    // original intent time.
    // A release request is always a seat's own; only a close carries `ending`.
    const automatic = (request: StoredEnvRequest) => request.intent === "close" && request.ending !== undefined
    const seat = Number(automatic(a.request)) - Number(automatic(b.request))
    // #42288 (@cto 5a0b784d): a request a pass already tried and put back waits behind every untried one, so the
    // next pass resumes after it rather than re-spending the budget on the same refused rows at the front.
    const left = a.request.triedAt ?? a.request.at
    const right = b.request.triedAt ?? b.request.at
    const age = left === right ? 0 : left < right ? -1 : 1
    return seat || age || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  })
  const releases = readable.flatMap(({ file, request }) =>
    request.intent === "release-checkout" ? [{ file, request }] : [],
  )
  const closes = readable.flatMap(({ file, request }) => (request.intent === "close" ? [{ file, request }] : []))
  // 29772 (@cto c8d7113d): releases go first, on their own budget. The tip is read before any census: a moved
  // or gone branch retires the request as stale-reference, an unreadable one as unreadable, and neither is a
  // coverage attempt; a held release
  // (readable holder, live use, a refused protection) retires at once with its reason; only an incomplete
  // census retries, up to MAX_COVERAGE_ATTEMPTS rounds.
  let releaseAttempted = 0
  for (const { file, request } of releases) {
    if (releaseAttempted >= RELEASE_ATTEMPTS_PER_ROUND) break
    const { branch, tip } = request.release
    if (input.releaseCheckout === undefined) {
      journal(
        file,
        request,
        request.path,
        "kept",
        `this round has no release reader; ${releases.length} release request(s) left standing for a round that has one`,
      )
      break
    }
    let current: string | undefined
    try {
      current = await input.readTip(request.path, branch)
    } catch (cause) {
      // A tip the round cannot read is not a moved branch (@cto 585d1eac): its own class, cause named.
      journal(
        file,
        request,
        request.path,
        "unreadable",
        `refs/heads/${branch} in ${request.path} cannot be read: ${String(cause)}; nothing applied, the branch and its checkout kept`,
      )
      dropCloseRequest(file)
      continue
    }
    if (current !== tip) {
      journal(
        file,
        request,
        request.path,
        "stale-reference",
        `refs/heads/${branch} is ${current ?? "absent"}, not the requested tip ${tip}; nothing applied`,
      )
      dropCloseRequest(file)
      continue
    }
    releaseAttempted++
    const staged = stageCloseRequest(file)
    const startedAt = Date.now()
    const timing = { started_at: new Date(startedAt).toISOString(), elapsed_ms: 0 }
    const rows = (list: readonly ReleaseRoundRow[]): string =>
      list
        .map((row) => `${row.repo} ${row.branch}: ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`)
        .join("; ")
    let report: Awaited<ReturnType<ReleaseCheckoutRound>>
    try {
      report = await input.releaseCheckout(request).finally(() => {
        timing.elapsed_ms = Date.now() - startedAt
      })
    } catch (cause) {
      journal(file, request, request.path, "retired", `${String(cause)}; branch and checkout kept`, undefined, timing)
      dropCloseRequest(staged)
      continue
    }
    if (
      report.failed.length === 0 &&
      report.needsDelegation.length > 0 &&
      report.kept.length === report.needsDelegation.length
    ) {
      // A standing request never counts past the bound: the row keeps naming the same bound instead of
      // reading as more retries than a first request would ever get.
      const attempts = Math.min(request.coverageAttempts ?? 0, MAX_COVERAGE_ATTEMPTS - 1) + 1
      const retried = { ...request, coverageAttempts: attempts }
      // #37455-A (@cto 66909a0f): the bound is not a reason to forget the environment. An EACCES on a
      // same-UID pid read is usually a process mid-exec that clears on a later read, and retiring the
      // request here preserved the tree with nothing left to retry it — five present /hh/var/wt trees
      // still carried a retired request. The request stands, keeps naming the unreadable pid on every
      // round, and the first round whose census certifies coverage removes the environment. The
      // counter stops at the bound so the row never reads as more retries than were ever attempted.
      // A release-checkout request keeps the old bound: its remedy is a re-file by its owner, not an
      // environment the queue must eventually remove.
      if (attempts >= MAX_COVERAGE_ATTEMPTS && request.intent !== "release-checkout") {
        journal(
          file,
          retried,
          request.path,
          "kept",
          `coverage refused at the ${MAX_COVERAGE_ATTEMPTS}-round bound; the request stands and is retried every round until the census certifies coverage or a person closes it; last: ${rows(report.needsDelegation)}; ${releaseRemedy(request.release)}`,
          undefined,
          timing,
        )
        restoreCloseRequest(staged, file, MAX_COVERAGE_ATTEMPTS)
      } else if (attempts >= MAX_COVERAGE_ATTEMPTS) {
        journal(
          file,
          retried,
          request.path,
          "retired",
          `the census could not certify coverage in ${attempts} rounds (bound ${MAX_COVERAGE_ATTEMPTS}); pending request retired; last: ${rows(report.needsDelegation)}; ${releaseRemedy(request.release)}`,
          undefined,
          timing,
        )
        dropCloseRequest(staged)
      } else {
        journal(
          file,
          retried,
          request.path,
          "kept",
          `coverage refused ${attempts} of ${MAX_COVERAGE_ATTEMPTS}; retried next round: ${rows(report.needsDelegation)}`,
          undefined,
          timing,
        )
        restoreCloseRequest(staged, file, attempts)
      }
      continue
    }
    if (report.failed.length > 0 || report.kept.length > 0) {
      journal(
        file,
        request,
        request.path,
        "retired",
        `held: ${rows([...report.failed, ...report.kept])}; branch kept`,
        undefined,
        timing,
      )
      dropCloseRequest(staged)
      continue
    }
    journal(
      file,
      request,
      request.path,
      "released",
      `${rows([...report.removed, ...report.alreadyRetired])}; checkout bytes kept`,
      undefined,
      timing,
    )
    dropCloseRequest(staged)
  }
  if (closes.length === 0) return { attempted: 0, closed: 0, handled: new Set(), proofs, deferredOnStop: 0 }
  let inventory = await environmentInventory(registry, worktrees, workdir)
  let inventoryStale = false
  const budgetStartedAt = Date.now()
  // Why no further close may start, or undefined while one still may (#41802).
  const budgetSpent = (): string | undefined =>
    input.stop?.aborted === true
      ? `stopping: the round was told to stop after ${attempted} close(s); left standing for the next round`
      : Date.now() - budgetStartedAt >= CLOSE_BUDGET_MS
        ? `budget: the round's ${CLOSE_BUDGET_MS / 60_000}-minute close budget is spent after ${attempted} close(s); left standing for the next round`
        : undefined
  let attempted = 0
  let closed = 0
  let deferredOnStop = 0
  const handled = new Set<string>()
  for (const { file, request } of closes) {
    liveUsePrecheckFailure = undefined
    // Cheap dispositions: missing path, absent registration, held registration, or changed HEAD.
    // After admission fills, use the captured inventory; refreshing it would spawn Git for a deferred row.
    handled.add(request.path)
    const presence = pathState(request.path)
    if (presence instanceof Error) {
      journal(file, request, request.path, "unreadable", presence.message)
      restoreCloseRequest(stageCloseRequest(file), file, request.coverageAttempts ?? 0)
      continue
    }
    if (presence === "gone") {
      input.custodyRefusals.delete(request.path)
      journal(file, request, request.path, "already-removed", `${request.path} is gone; the request is satisfied`)
      dropCloseRequest(file)
      continue
    }
    if (inventoryStale && budgetSpent() === undefined) {
      inventory = await environmentInventory(registry, worktrees, workdir)
      inventoryStale = false
    }
    const current = inventory.rows.find((row) => row.path === request.path)
    if (current === undefined) {
      input.custodyRefusals.delete(request.path)
      journal(file, request, request.path, "stale", `${request.path} is no longer a registered environment`)
      dropCloseRequest(file)
      continue
    }
    const fingerprint =
      `${current.name} ${current.branch ?? "(detached)"} ${current.head ?? "(no head)"} ` +
      `hold=${current.hold === null ? "no" : JSON.stringify(current.hold)}`
    if (current.hold !== null) {
      input.custodyRefusals.delete(request.path)
      journal(
        file,
        request,
        request.path,
        "stale",
        `held${current.hold === "" ? "" : `: ${current.hold}`}`,
        fingerprint,
      )
      dropCloseRequest(file)
      continue
    }
    if (current.head !== request.head) {
      input.custodyRefusals.delete(request.path)
      journal(
        file,
        request,
        request.path,
        "stale",
        `registered HEAD moved from ${request.head} to ${current.head ?? "(none)"}`,
        fingerprint,
      )
      dropCloseRequest(file)
      continue
    }
    let liveUseRefusal: string | undefined
    if (budgetSpent() === undefined) {
      try {
        await assertNoLiveEnvironmentUse(request.path, io)
      } catch (cause) {
        // The shared judgement wraps reader failures with an own `cause`, even when the reader throws undefined.
        // Its holder refusal has no cause; reuse that decision rather than a second matcher or message parser.
        if (cause instanceof Error && !Object.hasOwn(cause, "cause")) liveUseRefusal = cause.message
        else liveUsePrecheckFailure = String(cause)
      }
    }
    const spent = budgetSpent()
    if (spent !== undefined) {
      if (input.stop?.aborted === true) deferredOnStop += 1
      handled.delete(request.path)
      journal(file, request, request.path, "deferred", spent)
      continue
    }
    // Stage before the close so two consumers cannot both act on one request and
    // a crash mid-close leaves the row in a named place.
    const staged = stageCloseRequest(file)
    const ending = request.ending
    let exit: YrdCliExitCode
    let output = ""
    let closedProof: WorktreeRemovalProof | undefined
    const closeStartedAt = Date.now()
    const timing: { started_at: string; elapsed_ms: number; stages?: Readonly<Record<string, unknown>> } = {
      started_at: new Date(closeStartedAt).toISOString(),
      elapsed_ms: 0,
    }
    // #41802 / 41966: a refusal that leaves the environment in place and has no suppression of its own keeps its
    // request STANDING, bounded and named, exactly like the coverage and private-store paths above — instead of
    // retiring it, which made the standing count fall without a single environment removed. A genuinely gone
    // environment still retires. Component custody does not come here: #31206's freshness suppression is its
    // standing form (@cto 76a8ecde (b)), and retrying a cure only a person can do is churn.
    const keepRefusedClose = (why: string): void => {
      const present = pathState(request.path)
      if (present instanceof Error) {
        journal(file, request, request.path, "unreadable", present.message, fingerprint, timing)
        restoreCloseRequest(staged, file, request.coverageAttempts ?? 0)
        return
      }
      if (present === "gone") {
        journal(file, request, request.path, "retired", `${why}; environment is gone`, fingerprint, timing)
        dropCloseRequest(staged)
        return
      }
      const attempts = (request.coverageAttempts ?? 0) + 1
      const refused = { ...request, coverageAttempts: attempts }
      if (attempts >= MAX_COVERAGE_ATTEMPTS) {
        journal(
          file,
          refused,
          request.path,
          "retired",
          `${why}; close refused in ${attempts} rounds (bound ${MAX_COVERAGE_ATTEMPTS}); pending request retired`,
          fingerprint,
          timing,
        )
        dropCloseRequest(staged)
      } else {
        journal(
          file,
          refused,
          request.path,
          "kept",
          `${why}; close refused ${attempts} of ${MAX_COVERAGE_ATTEMPTS}; the request stands and is retried next round`,
          fingerprint,
          timing,
        )
        restoreCloseRequest(staged, file, attempts)
      }
    }
    // A live-use holder leaves the environment in place and has no suppression of its own: the request stands,
    // bounded and named, so a person's in-flight use does not erase who asked for the close (#41802, @cto 76a8ecde).
    if (liveUseRefusal !== undefined) {
      input.custodyRefusals.delete(request.path)
      keepRefusedClose(`${liveUseRefusal}; no locked close attempted`)
      continue
    }
    // #41802 (a): a live-use refusal never reaches the closer, so the consumer summary must count only the
    // attempts that actually reached it — one locked close per staged request, never a kept row with no close.
    attempted++
    inventoryStale = true
    try {
      exit = await closeEnvironment(
        request.path,
        {
          ...request.options,
          json: true,
          ...(input.derivable === undefined ? {} : { derivable: input.derivable }),
          ...(ending === undefined
            ? {}
            : { componentCustody: { primaryRoot: input.primaryRoot, targetBranch: ending.queue, walk: false } }),
        },
        {
          ...io,
          cwd: registry,
          workdir,
          stdout: (text) => {
            output += text
          },
        },
        undefined,
        // The round uses its own census: incomplete coverage here must
        // never file a second request (that is a close nobody asked for).
        "refuse",
        ending === undefined
          ? undefined
          : async () => {
              // #40878 (@cto post-merge review c49c746c): the runner's backend, so this queue-path store uses the queue's env, never process.env.
              const store = createEventStore(
                registry,
                ending.remote,
                selectionFor(worktrees),
                runnerFor(worktrees).backend,
              )
              const current = (await readBranchHistory(store, ending.queue, ending.branch)).history?.state
              if (
                current?.tip !== ending.event ||
                current.commit !== request.head ||
                (current.status !== "merged" && !(current.status === "cancelled" && current.reason === "withdrawn"))
              ) {
                throw new StaleCloseEnding(
                  `${request.path}: automatic close expected ${ending.remote}#${ending.queue} ${ending.branch}@${ending.event}/${request.head}; read ${current?.status ?? "no history"}@${current?.tip ?? "no event"}/${current?.commit ?? "no submitted head"}; environment kept`,
                )
              }
              const registration = (await registeredWorktrees(worktrees)).find(
                (row) => resolve(row.path) === request.path,
              )
              if (registration?.branch !== ending.branch || registration.head !== request.head) {
                throw new StaleCloseEnding(
                  `${request.path}: native worktree registry expected ${ending.branch}@${request.head}; read ${registration?.branch ?? "no registration"}@${registration?.head ?? "no HEAD"}; environment kept`,
                )
              }
            },
        (proof) => {
          closedProof = proof
          proofs.push(proof)
        },
      ).finally(() => {
        timing.elapsed_ms = Date.now() - closeStartedAt
        // 41966: the closer's own stage receipt rides its JSON output; a refusal that is not JSON leaves it absent.
        const stages = closeStages(output)
        if (stages !== undefined) timing.stages = stages
      })
    } catch (cause) {
      if (cause instanceof IncompleteCensusError) {
        // An unreadable pid usually clears on a later read, so the request stands and spends none of the refusal bound.
        journal(
          file,
          request,
          request.path,
          "kept",
          `coverage refused; the request stands and is retried every round until the census certifies coverage or a person closes it; last: ${cause.refusal} (${censusReaderLine(cause.census)}); ${closeRemedy(request.options)}`,
          fingerprint,
          timing,
        )
        restoreCloseRequest(staged, file, request.coverageAttempts ?? 0)
        continue
      }
      // 28661 C4 / 27120 (@dev/review2 P2): a close refused to protect a declared-private submodule store is
      // not the queue's to fix — whether git-super's guard raised it or `env close` raised this CLI's own
      // private-checkout class. ONE predicate decides that, so a class the ordinary sweep row already knows
      // cannot be missed here. The tree stays, the round CONTINUES, and the request stays standing so the
      // operator's cure is done once and the next round closes it - bounded exactly like the coverage refusal,
      // so it is named and never nagged. Dropping it as "retired" would erase who asked for the close.
      if (privateRefusalIn(cause) !== undefined) {
        // The CLASS and the real route, read from the refusal's own structured payload — never from prose.
        const named = namedPrivateStoreRefusal(cause, request.path) ?? String(cause)
        keepRefusedClose(`a private submodule store refused the close: ${named}`)
        continue
      }
      if (cause instanceof StaleCloseEnding) {
        // The ending moved: the request can never validate as recorded, so it retires now with its reason.
        input.custodyRefusals.delete(request.path)
        journal(file, request, request.path, "retired", reasonText(cause), fingerprint, timing)
        dropCloseRequest(staged)
        continue
      }
      // The queue asked by itself, so a folder refused for its own content rests; an owner's request is tried again.
      const rest = ending === undefined ? undefined : contentRest(cause, current, input.derivable, ending.event)
      if (rest !== undefined) {
        input.resting.set(request.path, rest)
        journal(
          file,
          request,
          request.path,
          "retired",
          restingReason(input.resting, current, input.derivable) ?? rest.why,
          fingerprint,
          timing,
        )
        dropCloseRequest(staged)
        continue
      }
      keepRefusedClose(reasonText(cause))
      continue
    }
    const failed = failedRetirements(output, request.path)
    if (exit !== 0 && failed === undefined) {
      keepRefusedClose(`native close exited ${exit}: ${output.trim()}`)
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(output)
    } catch {
      keepRefusedClose(`malformed close result ${output.trim()}`)
      continue
    }
    if (typeof parsed === "object" && parsed !== null && "closed" in parsed && parsed.closed === request.path) {
      input.custodyRefusals.delete(request.path)
      input.resting.delete(request.path)
      journal(
        file,
        request,
        request.path,
        "closed",
        `closed at the request of ${request.requester}${failed === undefined ? "" : `; branch retirement failed: ${failed.join("; ")}`}`,
        fingerprint,
        timing,
        { head: request.head, branch: current.branch ?? null },
      )
      dropCloseRequest(staged)
      closed++
      try {
        await input.onEnvironmentClosed?.({
          ...(ending === undefined ? {} : { branch: ending.branch }),
          head: request.head,
          path: request.path,
          ...(closedProof === undefined ? {} : { proof: closedProof }),
        })
      } catch (cause) {
        journal(
          file,
          request,
          request.path,
          "tell-failed",
          `closed, but telling about it failed: ${reasonText(cause)}`,
          fingerprint,
        )
      }
      continue
    }
    const custody = extractComponentCustody(parsed)
    const keptReason = `kept: ${output.trim()}`
    const custodyReason =
      custody === undefined
        ? undefined
        : `${keptReason}; environment remains registered; elapsed_ms=${timing.elapsed_ms}; ` +
          (custody.status === "blocked"
            ? `cure: land or push ${String(custody.component)}, then re-request`
            : "GitSuper custody proof budget or input could not be verified; inspect the reported proof failure before re-requesting")
    const retiredWhy =
      typeof parsed === "object" && parsed !== null && "kept" in parsed
        ? (custodyReason ?? keptReason)
        : `unproven close result ${output.trim()}`
    // #42304: a custody proof that could not be MADE is neither a held component nor a refusal round. Retiring it
    // at a bound with no suppression record made the next census re-file it at attempt 0, so its walk and refusal
    // repeated every startup. #43911: the request simply stands with no attempt spent and is retried next round.
    if (custody?.status === "unknown" && existsSync(request.path)) {
      input.custodyRefusals.delete(request.path)
      const since = request.custodyUnknown?.since ?? new Date().toISOString()
      const why = `${retiredWhy}; custody unknown since ${since}, no attempt spent; the request stands and is retried next round`
      journal(file, request, request.path, "kept", why, fingerprint, timing)
      standCloseRequest(staged, file, { since })
      continue
    }
    const blockedRefusal = blockedCustodyRefusalRecord(custody, {
      head: request.head,
      branch: ending?.branch ?? current.branch,
      targetBranch: ending?.queue ?? input.targetBranch,
      endingEvent: ending?.event,
      why: `close not performed: ${retiredWhy}`,
    })
    if (blockedRefusal !== undefined) {
      input.custodyRefusals.set(request.path, blockedRefusal)
      // #31206 (@cto 83464c62, and 76a8ecde (b)): custody's standing is the suppression record, not the request
      // file. The file retires so the filer re-asks only when the component or its witness/HEAD moves.
      journal(file, request, request.path, "retired", retiredWhy, fingerprint, timing)
      dropCloseRequest(staged)
      continue
    }
    input.custodyRefusals.delete(request.path)
    keepRefusedClose(retiredWhy)
  }
  return { attempted, closed, handled, proofs, deferredOnStop }
}

/**
 * CTO A / 21122 / 29367: merged and explicitly withdrawn exact jobs use the event filer. A bound environment whose
 * branch ended in this invocation gets the same durable close request the incomplete-
 * census path writes. Filing is intent, never a census fact. Held rows and
 * missing HEADs are named; a write this process cannot make is `file-failed`.
 * DROPPED / issue-ended do not file here; they widen the sweep.
 */
/** One named class from a refused `env close --json`, or undefined when that refusal names none. */
function closeResult(output: string): Readonly<Record<string, unknown>> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch (cause) {
    // A refusal's own text is not always JSON — a plain-`git` refusal, an older yrd, a person's `env close` —
    // and that is the ordinary "no structured refusal to read" case, so it returns undefined. Anything the
    // parser fails on for ANOTHER reason is a real fault, and a silent undefined would hide it behind a
    // "kept: (no class)" line instead of naming it (NO SILENT ERRORS).
    if (!(cause instanceof SyntaxError)) throw cause
    return undefined
  }
  return typeof parsed === "object" && parsed !== null ? (parsed as Readonly<Record<string, unknown>>) : undefined
}

/**
 * A close that removed its environment but failed a branch retirement exits 1 and still reports `closed`, with
 * each failure in `failed` (30642). The environment is gone, so the caller counts it closed and names the failures.
 */
function failedRetirements(output: string, path: string): readonly string[] | undefined {
  const row = closeResult(output)
  if (row?.closed !== path || !Array.isArray(row.failed) || row.failed.length === 0) return undefined
  return row.failed.map(String)
}

/**
 * #41802 / 41966: the per-stage timings `env close --json` reported, or undefined when the output is not a JSON
 * receipt carrying them (an older yrd, a plain-git refusal, a person's close). The receipt is passed through
 * VERBATIM: instrumentation never decides a close, and a malformed stage name must reach the journal instead of
 * turning a finished close into a thrown failure.
 */
function closeStages(output: string): Readonly<Record<string, unknown>> | undefined {
  const row = closeResult(output)
  if (row === undefined) return undefined
  const stages = row.stages
  if (typeof stages !== "object" || stages === null || Array.isArray(stages)) return undefined
  return stages as Readonly<Record<string, unknown>>
}

function namedCloseRefusal(output: string): string | undefined {
  const row = closeResult(output)
  if (row === undefined) return undefined
  if (typeof row.kept !== "string" || typeof row.class !== "string" || row.class === "") return undefined
  const parts = [`kept: ${row.class}`]
  if (typeof row.store === "string" && row.store !== "") parts.push(`store ${row.store}`)
  if (typeof row.command === "string" && row.command !== "") parts.push(`retire with ${row.command}`)
  return parts.join("; ")
}

/**
 * The typed private refusal at any depth of a cause chain — git-super's store refusal (the class queue-core's
 * `isPrivateStoreRefusal` walks this same way for) OR the CLI's own private-checkout refusal `env close` raises
 * from R1 — or undefined for any other cause. This is the ONE walk: the close-request disposition above and the
 * reason text below both read it, so a class cannot be recognized by the ordinary sweep row and missed by the
 * request path the way @dev/review2's exception-correction review found (#27120 P2). Never message prose.
 */
function privateRefusalIn(cause: unknown): PrivateStoreRefusalError | PrivateCheckoutRefusalError | undefined {
  for (let at: unknown = cause; at instanceof Error; at = at.cause) {
    if (at instanceof PrivateStoreRefusalError) return at
    if (at instanceof PrivateCheckoutRefusalError) return at
  }
  return undefined
}

/**
 * One cause as a REASON, never `Error: <message>`.
 *
 * The sweep uses `throw new Error(<keep reason>)` as control flow — `fresh: opened …`, `held`,
 * `opening lifetime standing`, `eligible; yielding to the next queue round` — and its catch records what it
 * caught. Stringifying the Error there printed `kept: Error: fresh: opened …`, so a benign keep read as a
 * failure (#29679 defect 1, round1-merge.log:112). The reason TEXT itself is unchanged; the Error wrapper is.
 */
function reasonText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** The standing-request refusal at any depth of a cause chain, or undefined for any other cause. */
function closeRequestAlreadyStands(cause: unknown): CloseRequestAlreadyStandsError | undefined {
  for (let at: unknown = cause; at instanceof Error; at = at.cause) {
    if (at instanceof CloseRequestAlreadyStandsError) return at
  }
  return undefined
}

/**
 * One named class from a cause that IS a typed private refusal at any depth, or undefined for any other cause.
 * Read from the guard's own structured payload — never from message prose, and never a second `modules/<name>`
 * derivation — so the sweep reports `kept: private checkout; store <store>; retire with <command>` for the tree,
 * not a per-seat note (#27120 AC2). This is the boundary the refusal actually crosses: both the pre-close
 * inspection and the close THROW it, so the exit-code formatter below is never reached on a refusal.
 */
function namedPrivateStoreRefusal(cause: unknown, environment: string): string | undefined {
  const at = privateRefusalIn(cause)
  if (at instanceof PrivateCheckoutRefusalError) return namedPrivateCheckout(at.refusal.checkout, at.refusal.store)
  if (!(at instanceof PrivateStoreRefusalError)) return undefined
  return at.refusals.length === 0
    ? undefined
    : at.refusals.map((entry) => namedPrivateCheckout(join(environment, entry.path), entry.store)).join("; ")
}

/** The one line a private checkout is reported by: its class, the store, and the route that retires it. */
function namedPrivateCheckout(checkout: string, store: string | undefined): string {
  const parts = ["kept: private checkout"]
  if (store !== undefined) {
    parts.push(`store ${store}`)
    parts.push(`retire with ${privateStoreVerifyCommand(store, checkout)}`)
  }
  return parts.join("; ")
}

async function fileTerminalCloseRequests(
  input: Readonly<{
    workdir: string
    io: YrdCliIO
    rows: readonly { path: string; branch?: string; head?: string; hold: string | null }[]
    terminal: readonly string[]
    branchRoots: readonly string[]
    selection: GitSelection
    env?: NodeJS.ProcessEnv
    custodyRefusals: Map<string, PersistedCustodyRefusal>
    resting: Map<string, ContentRest>
    derivable?: QueueConfig["derivable"]
    suppressed: Set<string>
    inspectCustodyFreshness: (
      path: string,
      targetBranch: string,
      component: string,
    ) => Promise<ComponentCustodyFreshness>
    record: (path: string, result: string, why: string) => void
    preserve: (path: string, why: string) => void
    automaticKeep: (path: string, opening: EnvOpenRecordRead, terminal?: boolean) => string | undefined
    terminalHead: (
      branch: string,
    ) => Promise<Readonly<{ head: string; ending: NonNullable<EnvCloseRequest["ending"]> }>>
  }>,
): Promise<void> {
  if (input.terminal.length === 0) return
  const terminal = new Set(input.terminal)
  const uid = typeof globalThis.process.getuid === "function" ? globalThis.process.getuid() : -1
  const filedBy = requesterOf(input.env ?? globalThis.process.env)
  const requester = filedBy === "unknown" ? "yrd" : filedBy
  for (const row of input.rows) {
    if (row.branch === undefined || !terminal.has(row.branch)) continue
    if (row.hold !== null) continue
    if (row.head === undefined) {
      input.record(row.path, "file-failed", `terminal ${row.branch} but registered environment has no HEAD`)
      continue
    }
    try {
      const { head, ending } = await input.terminalHead(row.branch)
      if (row.head !== head) {
        input.custodyRefusals.delete(row.path)
        input.record(row.path, "kept", `terminal ${row.branch}@${head}; environment advanced to ${row.head}`)
        continue
      }
      const rests = restingReason(input.resting, row, input.derivable, ending.event)
      if (rests !== undefined) {
        input.suppressed.add(row.path)
        input.preserve(row.path, rests)
        continue
      }
      const gitDir = (
        await gitIn(row.path, undefined, input.selection, { env: input.env })(["rev-parse", "--absolute-git-dir"])
      ).trim()
      const opening = readEnvOpenRecord(gitDir)
      const keep = input.automaticKeep(row.path, opening, true)
      if (keep !== undefined) {
        input.record(row.path, "kept", keep)
        continue
      }
      if (opening.status === "unrecorded") {
        // The general ancestry sweep owns unrecorded rows; recording a keep here clobbers its state.
        continue
      }
      const lifetimeKeep = mergedCloseKeepReason(opening)
      if (lifetimeKeep !== undefined) {
        input.record(row.path, "kept", lifetimeKeep)
        continue
      }
      // A later checkout must not turn a personal bay into the merged change's disposable environment.
      if (!onOpenedBranch(row, input.branchRoots)) {
        input.record(row.path, "kept", `terminal ${row.branch}; environment was not opened for that branch`)
        continue
      }
      const provenance = await environmentProvenance(
        row.path,
        gitIn(row.path, undefined, input.selection, { env: input.env }),
        row.branch,
      )
      if (provenance.branches.length !== 1 || provenance.branches[0] !== row.branch) {
        input.record(row.path, "kept", `terminal ${row.branch}; environment spans ${provenance.branches.join(", ")}`)
        continue
      }
      const prior = input.custodyRefusals.get(row.path)
      const requestSlot = closeRequestFile(input.workdir, row.path)
      const stagedSlot = join(dirname(requestSlot), ".processing", basename(requestSlot))
      if (prior !== undefined && existsSync(stagedSlot)) {
        // Leave the slot free so consumeCloseRequests unstages the interrupted .processing/ request and drains it.
        continue
      }
      if (prior !== undefined && !existsSync(requestSlot)) {
        if (
          prior.head !== row.head ||
          prior.branch !== row.branch ||
          prior.targetBranch !== ending.queue ||
          (prior.endingEvent !== undefined && prior.endingEvent !== ending.event) ||
          prior.component === undefined
        ) {
          input.custodyRefusals.delete(row.path)
        } else {
          const freshness = await input.inspectCustodyFreshness(row.path, ending.queue, prior.component)
          if (freshness.status === "ok" && freshness.fingerprint === prior.fingerprint) {
            input.suppressed.add(row.path)
            // #41802 (@cto 76a8ecde): the kept listing is the ONE place a reader finds what will not close, so a
            // custody-suppressed environment is named there beside every standing request: what holds it, what
            // lifts the hold, and the fingerprint that decides sameness.
            input.preserve(
              row.path,
              `custody: ${prior.why}, suppressed until ${prior.component} or the witness/HEAD at ${row.head.slice(0, 12)} changes; fingerprint ${prior.fingerprint}`,
            )
            continue
          }
          if (freshness.status === "ok") {
            input.custodyRefusals.delete(row.path)
          }
        }
      }
      try {
        await assertNoLiveEnvironmentUse(row.path, input.io)
      } catch (cause) {
        // As in the consumer, an own cause means reader failure, not an observed holder.
        if (!(cause instanceof Error) || Object.hasOwn(cause, "cause")) throw cause
        input.suppressed.add(row.path)
        input.record(row.path, "skipped-held", `${cause.message}; checked again at the next startup catch-up`)
        continue
      }
      const { file, alreadyStood } = writeCloseRequest(input.workdir, {
        name: basename(row.path),
        path: row.path,
        requester,
        uid,
        at: new Date().toISOString(),
        intent: "close",
        predicate: ENV_CLOSE_PREDICATE,
        options: { noRehome: true },
        head: row.head,
        ending,
      })
      input.record(
        row.path,
        "filed",
        `${alreadyStood ? "close request already stood" : "close request"} ${file} after terminal ending of ${row.branch}`,
      )
    } catch (cause) {
      // #29679 defect 2: a request that already STANDS is a no-op, not a failure — nothing was written and
      // nothing failed. It is reported as `filed`, naming the standing file, exactly like the same-options
      // path above; the standing request is never overwritten (hand-start-1827.log:38).
      const stood = closeRequestAlreadyStands(cause)
      if (stood !== undefined) {
        input.record(
          row.path,
          "filed",
          `close request already stood ${stood.file} from ${stood.standing.requester} with a different ending; ` +
            `left as it stands after terminal ending of ${row.branch}`,
        )
        continue
      }
      input.record(row.path, "file-failed", reasonText(cause))
    }
  }
}

/**
 * Automatic merged-close filing and the sweep share external live-use
 * protection (realpath equal to or inside the environment). Only the sweep
 * applies the 24-hour opening grace; an exact merged job can close immediately.
 * Read external uses once per round before filing; failure keeps automatic
 * candidates with a named reason. Explicit close intent keeps its own lifecycle.
 * Held/standing, busy, dirty and custody checks still protect terminal jobs;
 * the general sweep also requires exact-head ancestry on target.
 * Regressions in tests/queue-core-up.test.ts:
 * - a declared seat cwd survives cleanup without a process holder
 * - a newly opened environment survives cleanup inside the grace window and becomes eligible after it
 * The hh host integration covers its resolver in tools/yrd-runtime-json-output.slow.test.ts:
 * - a declared Hab slot preserves its environment through a round and a changed declaration releases it
 */
export function createEnvironmentCleanup() {
  const progress: CleanupProgress = {
    cursor: 0,
    hint: undefined,
    loaded: false,
    reported: new Map(),
    custodyRefusals: new Map(),
    resting: new Map(),
  }
  return (input: Parameters<typeof cleanupEnvironments>[0]) => {
    const io = { ...input.io, commandEnv: input.env ?? globalThis.process.env }
    return cleanupEnvironments({ ...input, io }, progress)
  }
}

/** One completed round applies the same predicate to current and backlog environments. */
async function proveEnvironmentRemovable(input: {
  path: string
  head: string
  repo: string
  env: NodeJS.ProcessEnv | undefined
  target: string
  originBranch: string
  treeGit: ReturnType<typeof gitIn>
  reportGitAuthCure?: (event: GitAuthCure) => void
  ancestor: (root: string, head: string, target: string) => Promise<void>
  /**
   * 33170 (disk rule 3): the one route that releases a head NOT on the target — its recorded issue closed or
   * dropped, and every root commit published. It runs only after every other check below has passed, so the
   * issue read is spent on candidates nothing else keeps; absent, an off-target head is kept as before.
   */
  closedIssue?: (offTarget: unknown) => Promise<void>
}): Promise<void> {
  let offTarget: { cause: unknown } | undefined
  try {
    await input.ancestor(input.path, input.head, input.target)
  } catch (cause) {
    if (!(cause instanceof OffTarget) || input.closedIssue === undefined) throw cause
    offTarget = { cause }
  }
  // A private store is reported by its own class and retire route (#27120 AC2). Removal inspection refuses an empty
  // checkout whose store survives as an unknown submodule state (#30563), so the private-store question goes first.
  const adminDir = (await input.treeGit.at(input.path)(["rev-parse", "--absolute-git-dir"])).trim()
  const env = input.env ?? globalThis.process.env
  await assertNoPrivateStore(createLocalGitProcess(gitTransportEnvironment(env)), {
    adminDir,
    repository: input.path,
    head: input.head,
  })
  await preflightQueueGitConfig(input.path, env, input.reportGitAuthCure, "author")
  await using owner = createProcess({ cwd: input.path, env })
  const process = preflightGitProcess(owner, { cwd: input.path, env, reportGitAuthCure: input.reportGitAuthCure })
  const inspection = await createGitWorktreeStore({
    repo: input.repo,
    gitProcess: adaptProcessGit(process, { env }),
    env: gitTransportEnvironment({ ...env, GIT_NO_LAZY_FETCH: "1" }),
  }).inspectRemoval(input.path)
  if (inspection.records.length > 0) {
    const why = `dirty root/components: ${inspection.records.join("; ")}`
    const ownOnly = inspection.offRemote === undefined && inspection.notCompared.length === 0
    throw ownOnly ? new DirtyEnvironmentError(why) : new Error(why)
  }
  if (inspection.notCompared.length > 0) {
    throw new Error(`repository coverage unproven: ${JSON.stringify(inspection.notCompared)}`)
  }
  if (inspection.borrowers.length > 0) throw new Error(`borrowed by ${inspection.borrowers.join(", ")}`)
  for (const component of inspection.consultedRepositories) {
    if (component.path === ".") continue
    if (component.to === undefined) throw new Error(`materialized component ${component.root} has no HEAD`)
    const componentGit = input.treeGit.at(component.root)
    const localTarget = await refAt(componentGit, `refs/remotes/origin/${input.originBranch}`)
    if (localTarget !== undefined && (await isAncestor(componentGit, component.to, localTarget))) continue
    const remoteRef = `refs/heads/${input.originBranch}`
    try {
      await preflightQueueGitConfig(component.root, env, input.reportGitAuthCure, "author")
      const published = await readRemoteCommit(componentGit, "origin", remoteRef)
      if (published === undefined) throw new Error(`origin ${remoteRef} is absent`)
      await input.ancestor(component.root, component.to, published)
    } catch (cause) {
      throw new Error(`component ${component.root}: origin ${remoteRef} publication unproven: ${reasonText(cause)}`, {
        cause,
      })
    }
  }
  if (offTarget !== undefined) await input.closedIssue?.(offTarget.cause)
}

/**
 * 33170: the disk an environment holds, read just before its removal so the closed row names what it freed. The
 * read never fails the close or the round: an error or a timeout reads "unknown", never 0 (@cto 1a7a3153
 * condition 6).
 */
async function environmentBytes(path: string): Promise<number | "unknown"> {
  const deadline = Date.now() + SIZE_READ_TIMEOUT_MS
  try {
    let bytes = 0
    const pending = [path]
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (Date.now() > deadline) return "unknown"
      const stat = await lstat(next)
      // Allocated blocks, as du counts them; a symlink is its own small entry, never followed.
      bytes += stat.blocks * 512
      if (!stat.isDirectory()) continue
      for (const entry of await readdir(next)) pending.push(join(next, entry))
    }
    return bytes
  } catch {
    // silent-fallback-allow: a size is a report, never a gate; "unknown" names that it was not read
    return "unknown"
  }
}

/** Whether an environment is still on the branch it was opened with: `env open` ties `task/<name>` to `<root>/<name>`. */
function onOpenedBranch(
  row: Readonly<{ path: string; branch?: string | undefined }>,
  roots: readonly string[],
): boolean {
  return roots.some((root) => {
    const name = relative(existsSync(root) ? realpathSync(root) : resolve(root), row.path)
    return row.branch === `task/${name.split(sep).join("/")}`
  })
}

/** Whether each commit past `target` keeps the files of its one parent, as the one `env open --issue` makes does. */
async function addsNothing(git: GitRunner, target: string, commit: string): Promise<boolean> {
  const range = `${target}..${commit}`
  const past = (await git(["rev-list", "--topo-order", "--no-commit-header", "--format=%T %P", range])).trim()
  if (past === "") return true
  const commits = past.split("\n").map((line) => line.trim().split(" "))
  if (commits.some((each) => each.length !== 2)) return false
  const before = (await git(["rev-parse", `${commits.at(-1)?.[1]}^{tree}`])).trim()
  return commits.every(([tree]) => tree === before)
}

/**
 * 33170 @cto 1a7a3153 condition 2: an off-target head is removable only when the root commit at HEAD and the tip of
 * its local branch are each contained in what `origin` publishes now — its target branch or the same-named branch —
 * read from the remote, never from a remote-tracking ref that may be stale. On a branch, a tip that adds nothing needs
 * no publication. The local branch goes only when the target has its commit or it never held any, so a reopened issue
 * finds `task/<name>` on the remote and `yrd env open --issue <ref> --bay <name>` adopts it into a new environment.
 */
async function proveRootPublished(
  git: ReturnType<typeof gitIn>,
  input: Readonly<{
    head: string
    branch: string | undefined
    target: string
    targetBranch: string
    repo: string
    env?: NodeJS.ProcessEnv
    reportGitAuthCure?: (event: GitAuthCure) => void
  }>,
): Promise<void> {
  const onBranch = input.branch !== undefined && input.branch !== ""
  const tips = [{ name: "HEAD", commit: input.head }]
  if (onBranch) {
    const local = await refAt(git, `refs/heads/${input.branch}`)
    if (local !== undefined) tips.push({ name: `local ${input.branch}`, commit: local })
  }
  const work: typeof tips = []
  for (const tip of tips) {
    // Without a branch the removal leaves no name for the commit, so there even an empty one keeps.
    if (onBranch && (await addsNothing(git, input.target, tip.commit))) continue
    work.push(tip)
  }
  if (work.length === 0) return
  const refs = [`refs/heads/${input.targetBranch}`]
  if (onBranch) refs.push(`refs/heads/${input.branch}`)
  const published: string[] = []
  for (const ref of refs) {
    await preflightQueueGitConfig(input.repo, input.env ?? globalThis.process.env, input.reportGitAuthCure, "author")
    const commit = await readRemoteCommit(git, "origin", ref)
    if (commit !== undefined) published.push(commit)
  }
  for (const tip of work) {
    let contained = false
    for (const commit of published) {
      if (await isAncestor(git, tip.commit, commit)) {
        contained = true
        break
      }
    }
    if (!contained) {
      throw new Error(
        `${tip.name} ${tip.commit} is on no remote (origin ${refs.join(", ")} does not contain it); kept with its commits`,
      )
    }
  }
}

/**
 * One environment this cleanup actually closed, handed to the caller so the
 * author can be told (29720). `branch`/`head` are absent when the registry
 * could not name them; `proof` is the retained-removal proof the close
 * reported, absent when the close needed none.
 */
export type ClosedEnvironment = Readonly<{
  branch?: string
  head?: string
  path: string
  proof?: WorktreeRemovalProof
}>

function pathState(path: string): "present" | "gone" | Error {
  try {
    lstatSync(path)
    return "present"
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : new Error(String(cause), { cause })
  }
}

export async function cleanupRegistry(
  repo: string,
  git: GitRunner,
  remote: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
  projectRoot?: string,
) {
  const registry = projectRoot === undefined ? (repositoryHere(cwd) ?? repo) : resolve(cwd, projectRoot)
  const registryGit = registry === repo ? git : gitIn(registry, undefined, git.selection, { env })
  const queueAt = registry === repo ? undefined : normalizedRemote(await remoteUrl(git, remote))
  const origin = queueAt === undefined ? undefined : await configMatches(registryGit, "^remote\\.origin\\.url$")
  const first = origin?.split("\0", 1)[0]?.split("\n", 2)[1]
  const own = queueAt === undefined || (first !== undefined && normalizedRemote(first) === queueAt)
  return { registry, registryGit, own, queueAt }
}

export async function listPendingCloses(
  { registry, registryGit }: Awaited<ReturnType<typeof cleanupRegistry>>,
  workdir: string,
  outcome: Pick<QueueRunOutcome, "run" | "log">,
) {
  const rows = await registeredWorktrees(registryGit)
  const pending = [...listCloseRequests(workdir), ...listStagedCloseRequests(workdir)].map((file) => {
    let request
    try {
      request = readCloseRequest(file)
    } catch (cause) {
      return { file, state: "unreadable", why: String(cause) }
    }
    if (!request) return { file, state: "request gone" }
    const { path } = request
    const row = rows.find((entry) => entry.path === path)
    const presence = pathState(path)
    if (presence instanceof Error) {
      return { path, head: row?.head, branch: row?.branch, state: "unreadable", why: presence.message }
    }
    const state =
      presence === "gone"
        ? "gone"
        : !row
          ? "unregistered"
          : row.locked !== undefined
            ? "held"
            : request.intent === "close" && request.head !== row.head
              ? "moved"
              : "registered"
    return { path, head: row?.head, branch: row?.branch, state, intent: request.intent }
  })
  appendFileSync(
    outcome.log,
    JSON.stringify({
      kind: "observation",
      run: outcome.run,
      at: new Date().toISOString(),
      scope: "environment-cleanup",
      registry,
      charged: 0,
      closed: 0,
      pending,
      why: "another service repository: list only (#47647)",
    }) + "\n",
  )
}

async function cleanupEnvironments(
  input: Readonly<{
    repo: string
    git: GitRunner
    author?: Awaited<ReturnType<typeof cleanupRegistry>>
    config: QueueConfig
    workdir: string
    outcome: Pick<QueueRunOutcome, "run" | "log" | "merged" | "target">
    withdrawn?: readonly string[]
    io: YrdCliIO
    env?: NodeJS.ProcessEnv
    selection: GitSelection
    stop?: AbortSignal
    /** #42288: set only on the startup catch-up; aborts when a round's cleanup is queued, and stops only the close-request pass. */
    yieldTo?: AbortSignal
    /** Told when the close-request pass left a request standing because `yieldTo` fired: the catch-up is unfinished. */
    onYielded?: () => void
    /** Told about each environment this run closed; telling never gates the close. */
    onEnvironmentClosed?: (closed: ClosedEnvironment) => Promise<void>
    /** Runs a delegated `drop --release-checkout` in this round (29772); absent, release requests stay standing. */
    releaseCheckout?: ReleaseCheckoutRound
  }>,
  progress: CleanupProgress,
): Promise<readonly WorktreeRemovalProof[]> {
  const proofs: WorktreeRemovalProof[] = []
  const { repo, git, config, workdir, outcome, io } = input
  const { registry, registryGit, own, queueAt } =
    input.author ?? (await cleanupRegistry(repo, git, config.target.remote, io.cwd, input.env))
  const inventory = own ? await environmentInventory(registry, registryGit, workdir) : { rows: [], roots: [] }
  if (!own || (inventory.rows.length === 0 && listCloseRequests(workdir).length === 0)) {
    // An empty registry is a fact about WHERE the round looked, never a silent
    // no-op: name the repository whose registry was read and the roots excluded.
    appendFileSync(
      outcome.log,
      `${JSON.stringify({
        kind: "observation",
        run: outcome.run,
        at: new Date().toISOString(),
        scope: "environment-cleanup",
        registry,
        closed: 0,
        kept: 0,
        remaining: inventory.rows.length,
        charged: 0,
        deferred: 0,
        result: "none",
        why: own
          ? `no registered environments under ${inventory.roots.join(" or ")}`
          : `${registry} is not ${queueAt}: this queue walks only its own repository's environments`,
      })}\n`,
    )
    return proofs
  }
  let closed = 0
  let kept = 0
  const record = (
    path: string,
    result: string,
    why: string,
    timing?: Readonly<{ started_at: string; elapsed_ms: number; bytes?: number | "unknown"; issue?: string }>,
    identity?: ClosedWorktree,
  ): void => {
    // A kept folder is written once per CHANGE of reason, never once per round (#29679 row 5, log-retention
    // ruling "Not archival"): a live registry reprinted ~50 unchanged keeps every 2 minutes, which is writer
    // volume and buries the rows that moved. The count still advances (`preserve`'s kept++), so the round's
    // footer keeps reporting the coverage it walked; only the unchanged row is withheld. Every other result
    // is an event and is always written.
    const key = `${result}\u0000${why}`
    const unchanged = result === "kept" && progress.reported.get(path) === key
    progress.reported.set(path, key)
    if (unchanged) return
    const row = {
      kind: "observation",
      run: outcome.run,
      at: new Date().toISOString(),
      scope: "environment-cleanup",
      registry,
      path,
      result,
      why,
      ...timing,
      ...identity,
    }
    appendFileSync(outcome.log, `${JSON.stringify(row)}\n`)
    io.stderr(`yrd: environment ${path}: ${result}: ${why}\n`)
  }
  const preserve = (path: string, why: string, timing?: Readonly<{ started_at: string; elapsed_ms: number }>): void => {
    kept++
    record(path, "kept", why, timing)
  }
  /** The service's own coverage receipt; the CWD ruling requires rows, unreadable and uncleared from this process. */
  let censusReceipt:
    | Readonly<{
        mechanism: string
        complete: boolean
        rows: number
        unreadable: number
        uncleared: number
        /**
         * How many walks this round actually made. Not always one: the round re-censuses immediately
         * before removing a row, so a round that closes N environments makes N+1 walks.
         *
         * `elapsed_ms` is the TOTAL of those walks, and they STRADDLE the sweep clock (`startedAt`).
         * Walk 1 runs before it, so it is outside `ms`; walks 2..N+1 run inside the removal loop after
         * it, so they are inside `ms`. A round that closes nothing reports a total entirely outside `ms`
         * (measured 30ms census against a 7ms sweep is normal, not an overrun); a round with closes
         * reports a total `ms` already contains, less walk 1. Neither is a share of the other.
         *
         * `rows`, `unreadable` and `uncleared` come from the LAST walk only, while `calls` and
         * `elapsed_ms` aggregate every walk: they describe different walks, and adding them up means
         * nothing.
         */
        calls: number
        elapsed_ms: number
        /**
         * Which process made walk 1 and when (@cto 2026-11-14, 34329). The round's walk and a
         * seat's walk can disagree on this host, so the receipt has to say whose answer this is
         * before the two can be compared instead of merged.
         */
        reader: Readonly<{ pid: number; uid: number }>
        observed_at: string
        /**
         * Walk 1 alone, the only walk that runs before the sweep clock. `elapsed_ms - first_walk_ms` is
         * exactly what the round spent on censuses INSIDE its own `ms`, so the straddle above is
         * arithmetic rather than inference.
         */
        first_walk_ms: number
      }>
    | undefined
  let censusCalls = 0
  let censusElapsedTotal = 0
  /** Walk 1's own duration: the only census phase taken before the round's sweep clock starts. */
  let firstWalkElapsed: number | undefined
  /** When this round first read the process table; the age recorded at each close decision is from here. */
  let roundCensusAt: number | undefined
  /**
   * Age of the round's FIRST snapshot (walk 1) at each environment's pre-removal check, in ms. Spread
   * into BOTH round receipts as `decision_ages_ms`: one entry per close decision, none when the round
   * removed nothing, so the field never claims a decision that was not made.
   */
  const decisionAges: number[] = []
  const census = async (): Promise<ProcessCwdProjection> => {
    const censusStartedAt = Date.now()
    censusCalls += 1
    roundCensusAt ??= censusStartedAt
    const snapshot = await inspectProcessCwds({ deadlineMs: 2_000 })
    const censusElapsedMs = Date.now() - censusStartedAt
    censusElapsedTotal += censusElapsedMs
    firstWalkElapsed ??= censusElapsedMs
    // A denied same-UID read is cleared only by removely's own identity
    // predicate. Anything it cannot clear could be a holder, so the run keeps
    // the environment and names the pid, command and denial it could not rule out.
    const coverage = processCwdCoverage(snapshot)
    censusReceipt = {
      mechanism: snapshot.mechanism,
      complete: snapshot.complete,
      rows: snapshot.rows.length,
      unreadable: snapshot.unreadable.length,
      uncleared: coverage.uncleared.length,
      calls: censusCalls,
      elapsed_ms: censusElapsedTotal,
      reader: censusReader(),
      observed_at: new Date(roundCensusAt ?? censusStartedAt).toISOString(),
      first_walk_ms: firstWalkElapsed,
    }
    if (coverage.refusal !== undefined) throw new Error(coverage.refusal)
    return snapshot
  }
  const busy = (path: string, snapshot: ProcessCwdProjection): string | undefined => {
    const holder = environmentCwdHolder(path, snapshot)
    return holder === undefined ? undefined : `process ${holder.pid} has CWD ${holder.cwd}`
  }
  const process = createLocalGitProcess(gitTransportEnvironment(input.env ?? globalThis.process.env))
  const ancestor = async (root: string, head: string, target: string): Promise<void> => {
    const result = await process.run({
      repo: root,
      args: ["merge-base", "--is-ancestor", head, target],
      timeoutMs: 10_000,
    })
    if (
      result.failure !== undefined ||
      result.signal ||
      result.timedOut ||
      result.stalled ||
      result.backstop !== undefined ||
      (result.code !== 0 && result.code !== 1)
    ) {
      throw new Error(`ancestry ${head} -> ${target} in ${root} failed: ${JSON.stringify(result)}`)
    }
    if (result.code === 1) {
      throw new OffTarget(
        `commit ${head} in ${root} is not on target ${target}; this environment's work is not on the target, ` +
          "so every round keeps it until it is removed deliberately with `yrd env close <environment path>`",
      )
    }
  }
  let liveUses: readonly Readonly<{ path: string; reason: string }>[] = []
  let liveUseFailure: string | undefined
  if (io.liveEnvironmentUse !== undefined) {
    try {
      liveUses = validateLiveEnvironmentUses(await io.liveEnvironmentUse()).map((use) => ({
        path: resolveContainedPath(use.path, parse(use.path).root, { allowRoot: true }),
        reason: use.reason,
      }))
    } catch (cause) {
      liveUseFailure = `live environment-use reader unavailable: ${String(cause)}`
    }
  }
  const liveUseHolder = (path: string): string | undefined => {
    if (liveUseFailure !== undefined) return undefined
    if (liveUses.length > 0) {
      const environment = realpathSync(path)
      const use = liveUses.find((candidate) => {
        const inside = relative(environment, candidate.path)
        return inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
      })
      if (use !== undefined) return `live use: ${use.reason} (${use.path})`
    }
    return undefined
  }
  const automaticKeep = (path: string, opening: EnvOpenRecordRead, terminal = false): string | undefined => {
    if (liveUseFailure !== undefined) return liveUseFailure
    const holder = liveUseHolder(path)
    if (holder !== undefined) return holder
    // An exact terminal job can close immediately; an unfinished opening keeps its grace unless its recorded expiry
    // has passed.
    if (!terminal && opening.status === "recorded") {
      const openedAt = Date.parse(opening.record.at)
      if (!Number.isFinite(openedAt)) return `opening timestamp unproven: ${JSON.stringify(opening.record.at)}`
      // 34711: a recorded expiry that has passed ends the grace. The grace is the default lifetime for a bay that
      // names none; a shorter recorded lifetime (a queue bay's 2 h) was otherwise held a full day.
      const expiry = opening.record.expiresAt === undefined ? Number.NaN : Date.parse(opening.record.expiresAt)
      const expired = Number.isFinite(expiry) && Date.now() >= expiry
      if (!expired && Date.now() - openedAt < FRESH_ENVIRONMENT_GRACE_MS) return `fresh: opened ${opening.record.at}`
    }
    // 33758 keep-rule: an expiry is recorded permission for the CLOCK, never an inference from age. Before the
    // instant the bay is kept and the reason names the time it stays until; at or after it this function says
    // nothing extra and the sweep's existing protections decide. A passed expiry ends the fresh grace above (34711)
    // but never overrides those protections: the clock alone never makes a protected bay removable.
    // A bay with no expiry is unowned and takes the ancestry path exactly as before — a missing field is never
    // permission to delete.
    // A terminal row is a bay whose branch has already landed or was withdrawn: its work is kept elsewhere,
    // so the expiry's job — stop the clock removing a bay that is still in use — does not apply to it.
    if (!terminal && opening.status === "recorded" && opening.record.expiresAt !== undefined) {
      const instant = Date.parse(opening.record.expiresAt)
      if (!Number.isFinite(instant)) return `expiry unproven: ${JSON.stringify(opening.record.expiresAt)}`
      if (Date.now() < instant) return `expiring: stays until ${new Date(instant).toISOString()}`
      // An advanced head is NOT decided here: the sweep's own protections run after this reason and decide it
      // by content, not by age — an unshipped off-target head is kept loudly, a head already on the target is
      // removed exactly as it was before this rule existed.
    }
    return undefined
  }
  const store = { repo, remote: config.target.remote, selection: git.selection, backend: git.backend }
  const historyCache = new Map<string, ReturnType<typeof readBranchHistory>>()
  const historyOf = (branch: string): ReturnType<typeof readBranchHistory> => {
    const cached = historyCache.get(branch)
    if (cached !== undefined) return cached
    const pending = readBranchHistory(store, config.target.branch, branch)
    historyCache.set(branch, pending)
    return pending
  }
  // File before census so a round that cannot certify still leaves the request
  // for the next consume.
  // The sweep's own state — the resume cursor (ruling 27723) and the last row written per path
  // (#29679 row 5) — is read HERE, before any kept row is produced, and written by `persistState` on
  // every round that reaches a verdict. Kept rows are produced above the batch: terminal close-request
  // filing, and the census refusal that preserves the WHOLE registry in one breath. Loading this later,
  // or persisting it only on the batch path, leaves a refused registry unremembered, so every restart
  // reprints it — the flood this rule exists to remove (@dev/review2, 2026-10-17).
  const hintPath = cursorHintPath(workdir)
  if (!progress.loaded) {
    progress.loaded = true
    try {
      const parsed: unknown = JSON.parse(readFileSync(hintPath, "utf8"))
      const hint =
        typeof parsed === "object" && parsed !== null && "cursorEnv" in parsed
          ? (parsed as { cursorEnv?: unknown }).cursorEnv
          : undefined
      if (typeof hint !== "string") throw new Error("no cursorEnv string")
      // The last-row map comes from the SAME document as the cursor: one state
      // file, one read. A malformed map throws with the cursor, so the whole
      // document is named and the sweep reprints once, never silently forgets.
      progress.reported = reportedFromState(parsed)
      progress.custodyRefusals = custodyRefusalsFromState(parsed)
      progress.resting = restingFromState(parsed)
      const index = inventory.rows.findIndex((row) => row.name === hint)
      if (index < 0) {
        record(
          hintPath,
          "cursor-reset",
          "resume hint names " + JSON.stringify(hint) + ", no longer a registered environment",
        )
        progress.cursor = 0
      } else progress.cursor = index
    } catch (cause) {
      const missing = (cause as NodeJS.ErrnoException).code === "ENOENT"
      progress.cursor = 0
      progress.reported = new Map()
      progress.custodyRefusals = new Map()
      progress.resting = new Map()
      const reason = missing
        ? "absent (first run), starting at index 0"
        : "unreadable (" + String(cause) + "), starting at index 0"
      io.stderr("yrd: environment cleanup resume hint " + hintPath + ": " + reason + "\n")
      if (!missing) record(hintPath, "cursor-reset", String(cause))
    }
  }
  /**
   * Write the sweep's own state: the resume cursor and the last row written per path, in ONE file. It
   * bounds the map to the registry this round walked, so a retired environment leaves no entry behind.
   */
  const persistState = (): void => {
    if (!inventory.rows.length) return
    const live = new Set(inventory.rows.map((row) => row.path))
    progress.reported = new Map([...progress.reported].filter(([path]) => live.has(path)))
    progress.custodyRefusals = new Map([...progress.custodyRefusals].filter(([path]) => live.has(path)))
    progress.resting = new Map([...progress.resting].filter(([path]) => live.has(path)))
    // The retained cursor outlives the registry that set it: a round stops its batch at the registry's
    // last row and closes an environment, so the NEXT, smaller registry has no row at that index. The
    // batch re-normalizes the cursor only at its END, and the early verdicts — the withdrawal return and
    // the census refusal — persist BEFORE that. Normalize HERE, against the registry this round actually
    // walked, so every verdict persists the same bounded map instead of indexing past the end and saving
    // nothing, which reprints every unchanged keep on the restart (@dev/review2, 2026-10-17).
    const row = inventory.rows[progress.cursor % inventory.rows.length]
    if (row === undefined) {
      // The empty registry returned long before any caller reaches this point, so a missing row here is a
      // moved guard, never a normal state: loud, never the silent no-write that reprints the registry.
      throw new Error(
        `environment cleanup state: cursor ${progress.cursor} has no row in a ${inventory.rows.length}-row registry for ${registry}`,
      )
    }
    progress.cursor %= inventory.rows.length
    const cursorEnv = row.name
    progress.hint = cursorEnv
    try {
      mkdirSync(dirname(hintPath), { recursive: true })
      atomicWriteFileSync(
        hintPath,
        JSON.stringify({
          cursorEnv,
          runId: outcome.run,
          at: new Date().toISOString(),
          reported: Object.fromEntries(progress.reported),
          custodyRefusals: Object.fromEntries(progress.custodyRefusals),
          resting: Object.fromEntries(progress.resting),
        }) + "\n",
      )
    } catch (cause) {
      // A hint we cannot write is named, never silent; the sweep itself stands.
      record(hintPath, "cursor-write-failed", String(cause))
    }
  }
  // for the next consume.
  const startupSuppressed = new Set<string>()
  // The third inventory root holds detached exact-commit environments.
  const branchRoots = inventory.roots.slice(0, 2)
  let resolvedPrimaryRoot: string | undefined
  await fileTerminalCloseRequests({
    workdir,
    io,
    rows: inventory.rows,
    terminal: [...outcome.merged, ...(input.withdrawn ?? [])],
    branchRoots,
    selection: input.selection,
    env: input.env,
    custodyRefusals: progress.custodyRefusals,
    resting: progress.resting,
    ...(config.derivable === undefined ? {} : { derivable: config.derivable }),
    suppressed: startupSuppressed,
    inspectCustodyFreshness: async (path, targetBranch, component) => {
      if (resolvedPrimaryRoot === undefined) {
        const primary = (await registeredWorktrees(registryGit))[0]
        if (primary === undefined) {
          return {
            status: "unknown",
            source: "persistent primary root",
            detail: `${registry}: native worktree registry has no primary checkout for component custody`,
          }
        }
        resolvedPrimaryRoot = primary.path
      }
      return createLocalGitWorktreeStore({
        repo: registry,
        env: gitTransportEnvironment(input.env ?? globalThis.process.env),
      }).inspectComponentCustodyFreshness(
        path,
        {
          primaryRoot: resolvedPrimaryRoot,
          targetBranch,
        },
        { component },
      )
    },
    record,
    preserve,
    automaticKeep,
    terminalHead: async (branch) => {
      const { history } = await historyOf(branch)
      const state = history?.state
      const withdrawn =
        input.withdrawn?.includes(branch) === true && state?.status === "cancelled" && state.reason === "withdrawn"
      if ((state?.status !== "merged" && !withdrawn) || state?.commit === undefined || state.tip === undefined) {
        throw new Error(
          `${store.remote}#${config.target.branch}: ${branch} has no exact merged or withdrawn submission head`,
        )
      }
      return {
        head: state.commit,
        ending: {
          remote: await remoteUrl(git, config.target.remote),
          queue: config.target.branch,
          branch,
          event: state.tip,
        },
      }
    },
  })
  // Withdrawal records only its exact terminal intent. The queue service is
  // the sole consumer; an interactive withdrawal must not sweep other jobs.
  const stopped = (): boolean => input.stop?.aborted === true
  if (input.withdrawn !== undefined || stopped()) {
    persistState()
    return proofs
  }
  let snapshot: ProcessCwdProjection
  let primaryRoot: string
  try {
    snapshot = await census()
    // The service may stand in a linked landing. Git's first registration names
    // the persistent primary; the selected remover validates its identity.
    const primary = (await registeredWorktrees(registryGit))[0]
    if (primary === undefined) {
      throw new Error(`${registry}: native worktree registry has no primary checkout for component custody`)
    }
    primaryRoot = primary.path
  } catch (cause) {
    for (const row of inventory.rows) preserve(row.path, reasonText(cause))
    appendFileSync(
      outcome.log,
      `${JSON.stringify({ kind: "observation", run: outcome.run, at: new Date().toISOString(), scope: "environment-cleanup", registry, closed, kept, deferred: 0, remaining: inventory.rows.length - closed, ...(censusReceipt === undefined ? {} : { census: { ...censusReceipt, decision_ages_ms: decisionAges } }) })}\n`,
    )
    // A refusal preserves the WHOLE registry with one reason: the map must remember it here, or the next
    // round writes the same ~50 rows again (@dev/review2, 2026-10-17).
    persistState()
    return proofs
  }
  if (stopped()) {
    persistState()
    return proofs
  }
  // 22894: a close no caller here could certify is consumed BEFORE the cursor
  // batch, using this round's own census; incomplete coverage preserves it.
  // #42288: the close-request pass, the one that runs to a ten-minute budget, also yields to a round's cleanup; the
  // bounded cursor batch below finishes either way, so its batching and cursor are those of a pass that was never cut.
  const closeStop =
    input.yieldTo === undefined
      ? input.stop
      : input.stop === undefined
        ? input.yieldTo
        : AbortSignal.any([input.stop, input.yieldTo])
  const requests = await consumeCloseRequests({
    ...(closeStop === undefined ? {} : { stop: closeStop }),
    workdir,
    registry,
    primaryRoot,
    targetBranch: config.target.branch,
    custodyRefusals: progress.custodyRefusals,
    resting: progress.resting,
    ...(config.derivable === undefined ? {} : { derivable: config.derivable }),
    worktrees: registryGit,
    io,
    outcome,
    ...(input.onEnvironmentClosed === undefined ? {} : { onEnvironmentClosed: input.onEnvironmentClosed }),
    ...(input.releaseCheckout === undefined ? {} : { releaseCheckout: input.releaseCheckout }),
    readTip: (repository, branch) =>
      refAt(gitIn(repository, undefined, input.selection, { env: input.env }), `refs/heads/${branch}`),
  })
  proofs.push(...requests.proofs)
  closed += requests.closed
  if (requests.deferredOnStop > 0 && input.yieldTo?.aborted === true) input.onYielded?.()
  const lookups = 0
  const startedAt = Date.now()
  // 33170 @cto 1a7a3153: one issue read per distinct issue per round, only for a candidate every other keep has
  // passed, inside a stated budget; a candidate past the budget is kept and read on a later round.
  const issueReads = new Map<string, Promise<EnvIssueState>>()
  let issueReadMs = 0
  const issueStateOf = (issue: string): Promise<EnvIssueState> => {
    const cached = issueReads.get(issue)
    if (cached !== undefined) return cached
    const remaining = ISSUE_READ_BUDGET_MS - issueReadMs
    if (remaining <= 0) {
      return Promise.resolve({
        kind: "keep",
        reason: `issue read budget of ${ISSUE_READ_BUDGET_MS}ms spent this round; read on a later round`,
      })
    }
    const readStartedAt = Date.now()
    const pending = readEnvIssueState({
      issue,
      projectRoot: registry,
      cwd: registry,
      ...(input.env === undefined ? {} : { env: input.env }),
      timeoutMs: remaining,
    }).finally(() => {
      issueReadMs += Date.now() - readStartedAt
    })
    issueReads.set(issue, pending)
    return pending
  }
  // Resume where the last round ran out of budget, so a row that keeps failing
  // a cheap check cannot starve the tail of the registry.
  const offset = inventory.rows.length === 0 ? 0 : progress.cursor % inventory.rows.length
  const ordered = [...inventory.rows.slice(offset), ...inventory.rows.slice(0, offset)]
  let charged = 0
  let sweepAttempted = 0
  let stoppedAt = -1
  for (const [index, row] of ordered.entries()) {
    if (stopped()) {
      stoppedAt = index
      break
    }
    let closeTiming:
      | Readonly<{ started_at: string; elapsed_ms: number; stages?: Readonly<Record<string, unknown>> }>
      | undefined
    try {
      if (requests.handled.has(row.path) || startupSuppressed.has(row.path)) {
        // This round already ran the direct close lifecycle for this path under a
        // filed request or suppressed an unchanged terminal custody refusal; evaluating it again here only repeats the census.
        continue
      }
      const presence = pathState(row.path)
      if (presence instanceof Error) throw presence
      if (presence === "gone") {
        if (sweepAttempted >= CLOSE_ATTEMPTS_PER_ROUTE) {
          preserve(row.path, "gone; yielding to the next queue round before its registration is dropped")
          stoppedAt = index
          break
        }
        sweepAttempted++
        const retained = await dropGoneEnvironment(registry, row.path, workdir, input.env ?? globalThis.process.env)
        progress.custodyRefusals.delete(row.path)
        closed++
        const kept = retained === undefined ? "" : `, submodule stores kept in ${retained}`
        record(row.path, "already-removed", `${row.path} is gone; registration dropped${kept}`)
        continue
      }
      const rests = restingReason(progress.resting, row, config.derivable)
      if (rests !== undefined) {
        preserve(row.path, rests)
        continue
      }
      const holder = busy(row.path, snapshot)
      if (row.hold !== null) throw new Error(`held${row.hold === "" ? "" : `: ${row.hold}`}`)
      // Opening-record lookup spawns Git too: protected rows consume the batch.
      if (charged >= SWEEP_INSPECTION_BATCH) {
        stoppedAt = index
        break
      }
      charged++
      const openingGit = gitIn(row.path, undefined, git.selection, { env: input.env })
      const openingDir = (await openingGit(["rev-parse", "--absolute-git-dir"])).trim()
      const opening = readEnvOpenRecord(openingDir)
      throwIfStandingLifetime(opening)
      const protection = automaticKeep(row.path, opening)
      if (protection !== undefined) throw new Error(protection)
      const treeGit = gitIn(row.path, undefined, git.selection, { env: input.env })
      const head = row.head
      if (head === undefined) throw new Error(`registered environment ${row.path} has no HEAD`)
      if (holder !== undefined) throw new Error(holder)
      // A corrupt change chain still refuses the close. This is a live read, not the
      // deleted custody-refusal cache: a thrown history keeps the environment.
      const admitted =
        row.branch === undefined || row.branch === "" ? undefined : (await historyOf(row.branch)).history?.state
      const submitter = admitted?.commit === head ? admitted.submitter : undefined
      const author =
        submitter !== undefined && /^@[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/iu.test(submitter)
          ? submitter
          : undefined
      const reportGitAuthCure =
        io.reportGitAuthCure === undefined
          ? undefined
          : (event: GitAuthCure): void => {
              io.reportGitAuthCure?.({ ...event, ...(author === undefined ? {} : { author }) })
            }
      const recordedIssue = opening.status === "recorded" ? opening.record.issue : undefined
      let released: Readonly<{ issue: string; state: "closed" | "dropped" }> | undefined
      await proveEnvironmentRemovable({
        path: row.path,
        head,
        repo,
        env: input.env,
        target: outcome.target,
        originBranch: config.target.branch,
        treeGit,
        reportGitAuthCure,
        ancestor,
        closedIssue: async (offTarget) => {
          if (recordedIssue === undefined || recordedIssue === "") {
            throw new Error(`${reasonText(offTarget)}; its open record names no issue, so no issue close releases it`)
          }
          // The environment may be in use for a later issue by now: every issue its commits name must be finished.
          const named =
            row.branch === undefined || row.branch === ""
              ? []
              : (await issuesOf(treeGit.at(row.path), row.branch, head, outcome.target))?.issues
          if (named === undefined && !onOpenedBranch(row, branchRoots)) {
            throw new Error(`${reasonText(offTarget)}; opened for ${recordedIssue}, now in use for ${row.branch}`)
          }
          if (admitted !== undefined && isOpen(admitted.status)) {
            throw new Error(`${reasonText(offTarget)}; the change on ${row.branch} is still open (${admitted.status})`)
          }
          for (const issue of named ?? []) {
            const other = await issueStateOf(issue)
            if (other.kind === "keep") throw new Error(`${reasonText(offTarget)}; ${other.reason}`)
          }
          const state = await issueStateOf(recordedIssue)
          if (state.kind === "keep") throw new Error(`${reasonText(offTarget)}; ${state.reason}`)
          await proveRootPublished(treeGit.at(row.path), {
            repo: row.path,
            env: input.env,
            reportGitAuthCure,
            head,
            branch: row.branch,
            target: outcome.target,
            targetBranch: config.target.branch,
          })
          released = { issue: recordedIssue, state: state.kind }
        },
      })
      // A kept or refused close spends this route's allowance too.
      if (sweepAttempted >= CLOSE_ATTEMPTS_PER_ROUTE) {
        preserve(row.path, "eligible; yielding to the next queue round before removal")
        stoppedAt = index
        break
      }
      // How stale the round snapshot was at the moment this environment was about to be removed. The
      // fresh census below nearly always makes the removal decision on current facts, so this number
      // measures the window the round snapshot carried, not a window the removal relied on.
      if (roundCensusAt !== undefined) decisionAges.push(Date.now() - roundCensusAt)
      const freshHolder = busy(row.path, await census())
      if (freshHolder !== undefined) throw new Error(freshHolder)
      const current = (await environmentInventory(registry, registryGit, workdir)).rows.find(
        (entry) => entry.path === row.path,
      )
      if (current === undefined || current.hold !== null || current.head !== head || current.branch !== row.branch) {
        throw new Error("registration, hold, branch or HEAD changed before close")
      }
      const finalOpening = readEnvOpenRecord(openingDir)
      throwIfStandingLifetime(finalOpening)
      const finalProtection = automaticKeep(row.path, finalOpening)
      if (finalProtection !== undefined) throw new Error(finalProtection)
      let output = ""
      let closedProof: WorktreeRemovalProof | undefined
      // Read before removal; a size that cannot be read is "unknown", never 0, and never fails the close.
      const bytes = await environmentBytes(row.path)
      const closeStartedAt = Date.now()
      const timing: { started_at: string; elapsed_ms: number; stages?: Readonly<Record<string, unknown>> } = {
        started_at: new Date(closeStartedAt).toISOString(),
        elapsed_ms: 0,
      }
      closeTiming = timing
      sweepAttempted++
      const exit = await closeEnvironment(
        row.path,
        {
          json: true,
          noRehome: true,
          componentCustody: { primaryRoot, targetBranch: config.target.branch, walk: false },
          ...(config.derivable === undefined ? {} : { derivable: config.derivable }),
        },
        {
          ...io,
          cwd: registry,
          workdir,
          stdout: (text) => {
            output += text
          },
        },
        undefined,
        // A sweep close is not asked for by anyone: an uncertifiable census is
        // the pre-22894 loud refusal, never a filed request (22894).
        "refuse",
        undefined,
        (proof) => {
          closedProof = proof
          proofs.push(proof)
        },
      ).finally(() => {
        timing.elapsed_ms = Date.now() - closeStartedAt
        // 41966: the closer's own stage receipt rides its JSON output; a refusal that is not JSON leaves it absent.
        const stages = closeStages(output)
        if (stages !== undefined) timing.stages = stages
      })
      const failed = failedRetirements(output, row.path)
      if (exit !== 0 && failed === undefined) {
        // #27120 AC2: a refusal that names a class is still a refusal — the environment stays — but the
        // sweep reports it as one named class with its retire path, never as a per-seat note. A refusal
        // that names nothing still falls through to the loud throw below.
        const named = namedCloseRefusal(output)
        if (named !== undefined) {
          preserve(row.path, named, timing)
          continue
        }
        throw new Error(`native close exited ${exit}: ${output}`)
      }
      const result: unknown = JSON.parse(output)
      if (typeof result !== "object" || result === null) throw new Error(`malformed close result ${output}`)
      if ("closed" in result && result.closed === row.path) {
        closed++
        progress.custodyRefusals.delete(row.path)
        record(
          row.path,
          "closed",
          `native retained removal proof accepted${
            released === undefined ? "" : `; head not on target, released by issue ${released.issue} ${released.state}`
          }${failed === undefined ? "" : `; branch retirement failed: ${failed.join("; ")}`}`,
          { ...timing, bytes, ...(released === undefined ? {} : { issue: released.issue }) },
          { head, branch: current.branch ?? null },
        )
        // Telling never gates the close (29720): the close is already
        // committed, so a telling failure is named here, at the source, and
        // never rethrown into the sweep's keep bookkeeping.
        try {
          await input.onEnvironmentClosed?.({
            ...(row.branch === undefined ? {} : { branch: row.branch }),
            head,
            path: row.path,
            ...(closedProof === undefined ? {} : { proof: closedProof }),
          })
        } catch (cause) {
          record(row.path, "tell-failed", `closed, but telling about it failed: ${reasonText(cause)}`)
        }
      } else if ("kept" in result && result.kept === row.path) {
        const custody = extractComponentCustody(result)
        const blockedRefusal = blockedCustodyRefusalRecord(custody, {
          head,
          branch: row.branch,
          targetBranch: config.target.branch,
          why: output.trim(),
        })
        if (blockedRefusal !== undefined) {
          progress.custodyRefusals.set(row.path, blockedRefusal)
        } else if (custody !== undefined) {
          progress.custodyRefusals.delete(row.path)
        }
        preserve(row.path, output.trim(), timing)
      } else throw new Error(`unproven close result ${output}`)
    } catch (cause) {
      const rest = contentRest(cause, row, config.derivable)
      if (rest !== undefined) progress.resting.set(row.path, rest)
      preserve(row.path, namedPrivateStoreRefusal(cause, row.path) ?? reasonText(cause), closeTiming)
    }
  }
  progress.cursor = stoppedAt < 0 ? 0 : (offset + stoppedAt) % inventory.rows.length
  // The state is written in the same step as the round row that reports what the round did, so a
  // restart resumes at the next environment (ruling 27723) with the map the round actually wrote.
  persistState()
  appendFileSync(
    outcome.log,
    `${JSON.stringify({
      kind: "observation",
      run: outcome.run,
      at: new Date().toISOString(),
      scope: "environment-cleanup",
      registry,
      closed,
      kept,
      consumer: { attempted: requests.attempted, closed: requests.closed },
      sweep: { attempted: sweepAttempted, closed: closed - requests.closed },
      resting: Object.fromEntries(
        (["ignored files", "unsaved changes"] as const).map((kind) => [
          kind,
          [...progress.resting.values()].filter((rest) => rest.kind === kind).length,
        ]),
      ),
      charged,
      deferred: ordered.length - charged,
      remaining: inventory.rows.length - closed,
      ms: Date.now() - startedAt,
      lookups,
      ...(censusReceipt === undefined ? {} : { census: { ...censusReceipt, decision_ages_ms: decisionAges } }),
    })}\n`,
  )
  return proofs
}
