/**
 * `yrd issues <verb>` — the one reader of a project's issues declaration (design `issues-interface` rev 6 § 4–§ 6,
 * @cto ruling 0e9e794e). It finds the project, reads `issues.yml` from one pinned commit of `main`, and runs the
 * provider argv declared for the verb. Resolve validates opaque keys; other provider JSON is passed back whole.
 *
 * Never a clone, a fetch or a working-tree read: the declaration in force is the one committed on `main`.
 * Automatic replay pins the delivered declaration. If its provider no longer runs, replay fails loudly;
 * moving old merges to a new backend requires an explicit operator action.
 */
import { realpathSync, statSync } from "node:fs"
import { isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"
import { cleanGitEnvironment, createProcess } from "@yrd/process"
// Gitomic only through Yrd's one configured git seam (gitomic-boundary.test.ts): scrubbed env, bounded calls.
import { createLegacyBackend, gitIn, isAncestor, openReader, resolveGitSelection } from "@yrd/queue-core"
import {
  CREATE_FIELDS,
  ISSUES_CLOSE_REASONS,
  ISSUES_CODES,
  ISSUES_EVENT_KINDS,
  EVENT_TIMEOUT_KEY,
  ISSUES_DECLARATION_PATH,
  ISSUES_VERBS,
  ISSUES_VERB_NAMES,
  ISSUES_WRITE_VERBS,
  IssuesDeclarationError,
  isCreateField,
  isIssuesVerb,
  parseIssuesDeclaration,
  substituteArgv,
  type CreateFields,
  type IssuesCode,
  type IssuesDeclaration,
  type IssuesVerb,
} from "./declaration.ts"
import {
  OWNER_ACTIVITY_WINDOW_MS,
  annotateInProgress,
  progressOf,
  type IssuesActivityEvent,
  type IssuesEnvironmentHold,
  type IssuesProgress,
} from "./in-progress.ts"
import {
  ProgressServeProviderMissing,
  ProgressServeRefusal,
  readServedActivity,
  serveProgressReader,
} from "./progress-serve.ts"
import { SCP_LIKE } from "../address.ts"

export type { IssuesActivityEvent, IssuesEnvironmentHold } from "./in-progress.ts"

export type IssuesEnvelope = Readonly<{
  declaration: Readonly<{ repository: string; commit: string; path: typeof ISSUES_DECLARATION_PATH }>
  verb: IssuesVerb
  result: unknown
}>

/** Exit 1: refused or failed with a named cause. Exit 2: the request itself is malformed. */
export type IssuesFailure = Readonly<{ ok: false; exitCode: 1 | 2; code: IssuesCode; message: string }>

/**
 * A read answers one envelope. A `list-page` traversal answers one envelope PER PAGE in {@link stream} — the same
 * page envelope the deployed reader decodes, one compact JSON object per line — and `envelope` is the first page,
 * so every caller that reads a single answer keeps working unchanged.
 */
export type IssuesOutcome =
  | Readonly<{ ok: true; envelope: IssuesEnvelope; stream?: readonly IssuesEnvelope[] }>
  | IssuesFailure

/**
 * A declared long-lived reader ran with this process's own stdio until it exited (38182): there is no envelope to
 * print, and its exit code is the answer. `list-page-serve` only, and only for the CLI, which is why it is not part
 * of {@link IssuesOutcome}: every in-process caller reads `outcome.envelope` and must not have to prove otherwise.
 */
export type IssuesServedOutcome = Readonly<{ ok: true; served: Readonly<{ exitCode: number }> }>
export type IssuesCommandOutcome = IssuesOutcome | IssuesServedOutcome

type IssuesRequester = Readonly<{ authority: string; subject: string }>
type IssuesAssignmentAudit = Readonly<{
  expectedOwner?: string | null
  expectedState?: string
  requestedBy?: IssuesRequester
}>

export type RunIssuesVerbOptions = Readonly<{
  verb: string
  /** The verb's positional operands, in {@link ISSUES_VERBS} order. */
  args: readonly string[]
  /** The replay key; required by every write verb. */
  id?: string
  /** Initial issue fields for providers that declare the corresponding create flags. */
  createFields?: CreateFields
  /** Owner observed by the assign caller. Explicit null means no owner was present. */
  expectedOwner?: IssuesAssignmentAudit["expectedOwner"]
  /** The state the `state` caller saw (hh #43347): the provider refuses the move when the issue holds another. */
  expectedState?: IssuesAssignmentAudit["expectedState"]
  /** Provider-neutral requester audit data. The provider validates its own authority policy. */
  requestedBy?: IssuesAssignmentAudit["requestedBy"]
  /** Optional submitter provenance for event declarations using <submitter>. */
  eventSubmitter?: string
  /** The project root; absent, the toplevel of `cwd`'s repository. */
  projectRoot?: string
  /** Read this exact ancestor of main; automatic effects use their delivered merge commit. */
  declarationCommit?: string
  /**
   * The repository the declaration and its pinned commit are read from, when that is not the project root. Yrd's
   * post-merge passes the queue's own clone: it always holds the delivered merge, while a project root that is a
   * shared-main projection may not have fetched it yet (hh 38780). The provider still runs from `cwd`.
   */
  declarationRepository?: string
  /**
   * With {@link declarationCommit}: prove its ancestry against this commit instead of the project's main. Yrd's
   * post-merge passes the target its own round published, which a clone's main can lag by seconds (#31194).
   */
  targetCommit?: string
  /** The caller's directory: where discovery starts and where the provider runs. */
  cwd: string
  /** The provider's environment, inherited whole. Defaults to this process's. */
  env?: NodeJS.ProcessEnv
  /** Kill the provider after this long and fail with {@link ISSUES_CODES.providerTimedOut}. */
  timeoutMs?: number
  /**
   * hh #37333: an event write's bound when neither the caller (timeoutMs) nor the declaration (event-timeout-ms)
   * names one. Yrd's own default, for projects that declare none.
   */
  defaultEventTimeoutMs?: number
  /** Kill the provider after this long without output, once it has written a byte; fails with
   * {@link ISSUES_CODES.providerStalled}. */
  noProgressTimeoutMs?: number
  /** Cancel and reap this provider when its caller stops. */
  signal?: AbortSignal
  /** Where the provider's stderr passes through. Defaults to this process's stderr. */
  stderr?: (text: string) => void
  /**
   * #37838: the environments that hold an issue open, for the computed `in_progress` columns on `view`,
   * `list-page` and `list`. Absent, the provider's JSON passes back whole: the columns cost an environment read,
   * so a caller that does not show them (post-merge's close checks, env-close's release state) never pays it.
   */
  environments?: (input: Readonly<{ root: string; cwd: string }>) => Promise<readonly IssuesEnvironmentHold[]>
}>

function fail(exitCode: 1 | 2, code: IssuesCode, subject: string, detail: string): IssuesFailure {
  return { ok: false, exitCode, code, message: `${code}: ${subject}: ${detail}` }
}

/** How much of a not-JSON stdout a refusal quotes, from each end (#40120). */
const NOT_JSON_EXCERPT_CHARS = 160

/**
 * #40120: a provider that exits 0 with stdout that is not JSON left no trace of what it printed, so an applied km close
 * that Yrd recorded as failed could not be diagnosed. The refusal now carries the byte count and both ends, bounded.
 */
export function notJsonEvidence(stdout: string): string {
  const bytes = Buffer.byteLength(stdout)
  if (stdout.trim() === "") return `${bytes} bytes, ${bytes === 0 ? "empty" : "whitespace only"}`
  if (stdout.length <= NOT_JSON_EXCERPT_CHARS * 2) return `${bytes} bytes: ${JSON.stringify(stdout)}`
  const head = JSON.stringify(stdout.slice(0, NOT_JSON_EXCERPT_CHARS))
  const tail = JSON.stringify(stdout.slice(-NOT_JSON_EXCERPT_CHARS))
  return `${bytes} bytes, starting ${head} … ending ${tail}`
}

/** The reads whose rows Yrd can complete with its own environments (#37838). */
const IN_PROGRESS_VERBS: ReadonlySet<string> = new Set(["view", "list-page", "list"])

function commandText(argv: readonly string[]): string {
  return argv.map((word) => (word === "" || /[\s"'`$\\]/u.test(word) ? JSON.stringify(word) : word)).join(" ")
}

/**
 * The provider's own words for a refusal, as ONE bounded line. A caller deciding whether to retry, restart a whole
 * read, or stop must not have to parse a stack frame, and a named provider cause must never reach it as a bare exit
 * code (docs/principles.md § Fail Loud, Fail Now). A line shaped `Name: detail` is the provider's named refusal, so
 * the last such line wins; otherwise the first non-empty line is the provider's first word. ANSI is stripped and
 * whitespace collapses, so the detail stays one field of one message.
 *
 * km's state rail writes its lookup counters (`lookup-substeps route=… outcome=ledger-hit`) to stderr BEFORE the
 * refusal they explain, and a counter is never a cause: passing it on hid "already belongs to another request" and
 * left a closer unable to recognise a refusal it already handles (#38952). Counters are dropped, not reordered.
 */
const RAIL_LOOKUP_COUNTERS = /^lookup-substeps\s/u

/** The most a one-line provider diagnostic keeps; a longer line keeps BOTH ends, so its deciding tail survives. */
const DIAGNOSTIC_BOUND = 300
export const HOST_IDENTITY_STALE_DIAGNOSTIC = /\bHOST_IDENTITY_STALE:/u

/**
 * The state authority's sentence for a contradicted caller identity (observed 2026-11-29): km's Tent resolver names
 * the failing check in parentheses instead of printing the shared `HOST_IDENTITY_STALE` code. Without recognising
 * this shape a close that can never succeed — the token names a generation that no longer exists — reads as an
 * ordinary provider failure and is retried on the same dead token (#39358).
 */
export const HOST_IDENTITY_CONTRADICTED_DIAGNOSTIC = /identity token contradicted \(instance-is-live\)/u

/**
 * One provider line as one bounded field (#39306). Head-only truncation dropped exactly what a reader needs — km's
 * refusals name the identity contradiction and the failing check at the END, so `identity token con…` reached the
 * post-merge record and the cause had to be dug out of the raw log. A longer line keeps its first 150 and last 149
 * characters around an ellipsis; the whole text stays where the caller's own stream keeps it.
 */
function boundedDiagnostic(line: string): string {
  const collapsed = line.replace(/\s+/gu, " ")
  if (collapsed.length <= DIAGNOSTIC_BOUND) return collapsed
  const excerpt = (budget: number): string => {
    const head = Math.ceil((budget - 1) / 2)
    const tail = budget - 1 - head
    return `${collapsed.slice(0, head)}…${collapsed.slice(-tail)}`
  }
  const preview = excerpt(DIAGNOSTIC_BOUND)
  // The state provider can place its recovery code in the middle of a longer refusal.
  const marker = collapsed.match(HOST_IDENTITY_STALE_DIAGNOSTIC)?.[0]
  if (marker === undefined || HOST_IDENTITY_STALE_DIAGNOSTIC.test(preview)) return preview
  return `${marker} ${excerpt(DIAGNOSTIC_BOUND - marker.length - 1)}`
}

function providerDiagnostic(stderr: string): string | undefined {
  const lines = stderr
    .split("\n")
    .map((line) => line.replace(/\u001b\[[0-9;]*m/gu, "").trim())
    .filter((line) => line !== "" && !RAIL_LOOKUP_COUNTERS.test(line))
  if (lines.length === 0) return undefined
  const named = lines.filter((line) => /^(?:[A-Za-z]*Error|[a-z][a-z0-9-]*):\s*\S/u.test(line))
  return boundedDiagnostic(sharedIdentityCode(named.at(-1) ?? lines[0]!))
}

/**
 * Name a contradicted-identity refusal with the shared code, so a caller can classify it from one field without
 * parsing the provider's prose — and so the code survives the 300-character bound, which cuts the middle of km's
 * long refusal where the sentence sits (#39358).
 */
function sharedIdentityCode(line: string): string {
  if (!HOST_IDENTITY_CONTRADICTED_DIAGNOSTIC.test(line) || HOST_IDENTITY_STALE_DIAGNOSTIC.test(line)) return line
  return `HOST_IDENTITY_STALE: ${line}`
}

/**
 * A `--json` provider may name its refusal only in the envelope it printed — km's rail writes `refusal.reason`, and a
 * batch write's `skipped[].reason` — and km prints that envelope on stderr too, after its counters (#38952). Read
 * those fields, never the envelope as text: the reason sits well past the 300-character bound a one-line diagnostic
 * keeps (behind the operation id the rail echoes first), so a text cut hides exactly the cause a caller needs. The
 * envelope is one line among the stream's lines, so each line is tried.
 */
function jsonRefusal(stream: string): string | undefined {
  for (const raw of stream.split("\n")) {
    const line = raw.trim()
    if (!line.startsWith("{")) continue
    const reason = envelopeRefusal(line)
    if (reason !== undefined) return reason
  }
  return undefined
}

/** The cause a JSON envelope carries, if it carries one. */
function envelopeRefusal(text: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // A line that only starts with `{` is not an envelope; the caller keeps looking, and a provider that names
    // nothing at all still fails with its exit code. Nothing is swallowed: no refusal is reported as absent.
    // silent-fallback-allow: this reads one optional field of a provider's own output; the failure keeps its exit code
    // and the counters-free stderr when no envelope names a cause.
    return undefined
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const refusal = (parsed as { refusal?: unknown }).refusal
  if (refusal !== null && typeof refusal === "object" && typeof (refusal as { reason?: unknown }).reason === "string") {
    return boundedDiagnostic((refusal as { reason: string }).reason)
  }
  const skipped = (parsed as { skipped?: unknown }).skipped
  if (!Array.isArray(skipped)) return undefined
  const reasons = skipped.flatMap((entry) =>
    entry !== null && typeof entry === "object" && typeof (entry as { reason?: unknown }).reason === "string"
      ? [(entry as { reason: string }).reason]
      : [],
  )
  const reason = reasons.at(-1)
  if (reason === undefined) return undefined
  return boundedDiagnostic(reason)
}

function isExpectedOwner(value: unknown): value is string | null {
  return value === null || typeof value === "string"
}

function isIssuesRequester(value: unknown): value is IssuesRequester {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const identity = value as Record<string, unknown>
  return (
    Object.keys(identity).length === 2 &&
    Object.hasOwn(identity, "authority") &&
    typeof identity.authority === "string" &&
    identity.authority.length > 0 &&
    Object.hasOwn(identity, "subject") &&
    typeof identity.subject === "string" &&
    identity.subject.length > 0
  )
}

const EXPECTED_OWNER_JSON = "--expected-owner requires a JSON string or null"
const EXPECTED_STATE_JSON = "--expected-state requires a JSON string naming a state"
const REQUESTED_BY_JSON = "--requested-by requires a JSON object with authority and subject strings"

function parseAssignJson(text: string, error: string): unknown {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new TypeError(error, { cause })
  }
}

/** Decode Commander operands into the same typed options used by library callers. */
export function parseIssuesAssignmentAudit(
  expectedOwnerJson?: string,
  requestedByJson?: string,
  expectedStateJson?: string,
): IssuesAssignmentAudit {
  const expectedState =
    expectedStateJson === undefined ? undefined : parseAssignJson(expectedStateJson, EXPECTED_STATE_JSON)
  if (expectedState !== undefined && (typeof expectedState !== "string" || expectedState === "")) {
    throw new TypeError(EXPECTED_STATE_JSON)
  }
  const expectedOwner =
    expectedOwnerJson === undefined ? undefined : parseAssignJson(expectedOwnerJson, EXPECTED_OWNER_JSON)
  const requestedBy = requestedByJson === undefined ? undefined : parseAssignJson(requestedByJson, REQUESTED_BY_JSON)
  if (expectedOwner !== undefined && !isExpectedOwner(expectedOwner)) throw new TypeError(EXPECTED_OWNER_JSON)
  if (requestedBy !== undefined && !isIssuesRequester(requestedBy)) throw new TypeError(REQUESTED_BY_JSON)
  return {
    ...(expectedOwner === undefined ? {} : { expectedOwner }),
    ...(expectedState === undefined ? {} : { expectedState: expectedState as string }),
    ...(requestedBy === undefined ? {} : { requestedBy }),
  }
}

/** Validate the request before any git read: a malformed call is exit 2 whatever the declaration says. */
function checkRequest(
  options: RunIssuesVerbOptions,
): IssuesFailure | Readonly<{ ok: true; values: Readonly<Record<string, string>> }> {
  const { verb } = options
  if (!isIssuesVerb(verb)) {
    return fail(2, ISSUES_CODES.badArguments, verb, `not a verb; the verbs are ${ISSUES_VERB_NAMES.join(", ")}`)
  }
  const operands: readonly string[] = ISSUES_VERBS[verb]
  if (options.args.length !== operands.length) {
    return fail(
      2,
      ISSUES_CODES.badArguments,
      verb,
      `takes ${operands.length === 0 ? "no operands" : operands.map((name) => `<${name}>`).join(" ")}, got ${options.args.length}`,
    )
  }
  const values: Record<string, string> = {}
  operands.forEach((name, index) => {
    values[name] = options.args[index] as string
  })
  if (options.createFields !== undefined) {
    if (verb !== "create") return fail(2, ISSUES_CODES.badArguments, verb, "initial fields apply only to create")
    for (const [field, value] of Object.entries(options.createFields)) {
      if (
        !isCreateField(field) ||
        typeof value !== "string" ||
        value.length > 512 ||
        value !== value.trim() ||
        !CREATE_FIELDS[field].test(value)
      ) {
        return fail(2, ISSUES_CODES.badArguments, verb, `invalid --${field} value`)
      }
    }
  }
  if (verb === "list-page") {
    const detail = "<page> must be a JSON object describing a finite page request"
    let page: unknown
    try {
      page = JSON.parse(values.page as string)
    } catch {
      return fail(2, ISSUES_CODES.badArguments, verb, detail)
    }
    if (page === null || typeof page !== "object" || Array.isArray(page)) {
      return fail(2, ISSUES_CODES.badArguments, verb, detail)
    }
  }
  if (verb === "close" && !(ISSUES_CLOSE_REASONS as readonly string[]).includes(values.reason as string)) {
    return fail(
      2,
      ISSUES_CODES.badArguments,
      `close ${JSON.stringify(values.reason)}`,
      `reason must be ${ISSUES_CLOSE_REASONS.join(" or ")}`,
    )
  }
  if (verb === "event" && !(ISSUES_EVENT_KINDS as readonly string[]).includes(values.kind as string)) {
    return fail(
      2,
      ISSUES_CODES.badArguments,
      `event ${JSON.stringify(values.kind)}`,
      `kind must be ${ISSUES_EVENT_KINDS.join(", ")}`,
    )
  }
  if (options.eventSubmitter !== undefined && (verb !== "event" || values.kind !== "submitted")) {
    return fail(2, ISSUES_CODES.badArguments, verb, "--submitter applies only to submitted events")
  }
  if (verb === "event") {
    const submitter = options.eventSubmitter
    if (submitter !== undefined) {
      const provenance = readIssueEventSubmitter(submitter)
      if (!provenance.ok) {
        return fail(
          2,
          ISSUES_CODES.badArguments,
          verb,
          `--submitter requires submitter provenance as JSON: ${provenance.problem}`,
        )
      }
    }
    values.submitter = submitter ?? "null"
  }
  const { expectedOwner, expectedState, requestedBy } = options
  if (expectedOwner !== undefined && verb !== "assign" && verb !== "unassign") {
    return fail(2, ISSUES_CODES.badArguments, verb, "--expected-owner applies only to assign and unassign")
  }
  if (expectedState !== undefined && verb !== "state") {
    return fail(2, ISSUES_CODES.badArguments, verb, "--expected-state applies only to state")
  }
  if (requestedBy !== undefined && verb !== "assign" && verb !== "unassign" && verb !== "state" && verb !== "create") {
    return fail(2, ISSUES_CODES.badArguments, verb, "--requested-by applies only to assign, unassign, state and create")
  }
  if (expectedState !== undefined) {
    if (typeof expectedState !== "string" || expectedState === "") {
      return fail(2, ISSUES_CODES.badArguments, verb, EXPECTED_STATE_JSON)
    }
    values["expected-state"] = expectedState
  }
  if (expectedOwner !== undefined) {
    if (!isExpectedOwner(expectedOwner)) return fail(2, ISSUES_CODES.badArguments, verb, EXPECTED_OWNER_JSON)
    if (verb === "unassign" && expectedOwner !== values.seat) {
      return fail(2, ISSUES_CODES.badArguments, verb, "--expected-owner must name the seat being unassigned")
    }
    values["expected-owner"] = JSON.stringify(expectedOwner)
  }
  if (requestedBy !== undefined) {
    if (!isIssuesRequester(requestedBy)) return fail(2, ISSUES_CODES.badArguments, verb, REQUESTED_BY_JSON)
    values.requester = JSON.stringify({ authority: requestedBy.authority, subject: requestedBy.subject })
  }
  if (options.targetCommit !== undefined && options.declarationCommit === undefined) {
    return fail(2, ISSUES_CODES.badArguments, verb, "targetCommit is the ancestry tip for declarationCommit; pass both")
  }
  if (ISSUES_WRITE_VERBS.has(verb)) {
    if (options.id === undefined || options.id === "") {
      return fail(2, ISSUES_CODES.badArguments, verb, "--id <id> is required: the replay key the provider dedupes on")
    }
    values.id = options.id
  }
  for (const [name, bound] of [
    ["timeoutMs", options.timeoutMs],
    ["noProgressTimeoutMs", options.noProgressTimeoutMs],
  ] as const) {
    if (bound !== undefined && (!Number.isSafeInteger(bound) || bound < 1)) {
      return fail(
        2,
        ISSUES_CODES.badArguments,
        `${name} ${String(bound)}`,
        "must be a positive integer of milliseconds",
      )
    }
  }
  return { ok: true, values }
}

export function readIssueEventSubmitter(
  json: string,
): Readonly<
  { ok: true; value: import("../issue-event-edge.ts").IssueEventSubmitter } | { ok: false; problem: string }
> {
  let input: unknown
  try {
    input = JSON.parse(json)
  } catch {
    return { ok: false, problem: "malformed JSON" }
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, problem: "expected a submitter object" }
  }
  const { name, source, launchIdentity } = input as Record<string, unknown>
  if (typeof name !== "string" || name.trim().length === 0) return { ok: false, problem: "missing submitter name" }
  if (source === "default" && launchIdentity === undefined) return { ok: true, value: { name, source } }
  if (source !== "explicit") return { ok: false, problem: "invalid submitter source or launch identity" }
  if (launchIdentity === undefined) return { ok: true, value: { name, source } }
  return typeof launchIdentity === "string" && launchIdentity.trim().length > 0
    ? { ok: true, value: { name, source, launchIdentity } }
    : { ok: false, problem: "invalid launch identity" }
}

async function git(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Readonly<{ exitCode: number; stdout: string; stderr: string }>> {
  await using process = createProcess({ cwd, env: { ...cleanGitEnvironment(env), GIT_TERMINAL_PROMPT: "0" } })
  const result = await process.run({ argv: ["git", ...args], cwd, timeoutMs: 30_000 })
  return { exitCode: result.exitCode, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

function sameDirectory(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right)
  } catch {
    // silent-fallback-allow: a path that cannot be resolved is not the same directory; the caller refuses loudly.
    return false
  }
}

/** True when `path` is itself a repository: a bare one's git dir, or a non-bare one's toplevel. */
async function isRepositoryAt(path: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  // git cannot be spawned in a directory that does not exist; that path is plainly not a repository.
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) return false
  const bare = await git(["rev-parse", "--is-bare-repository", "--absolute-git-dir"], path, env)
  if (bare.exitCode !== 0) return false
  const [isBare, gitDir] = bare.stdout.split("\n")
  if (isBare === "true") return gitDir !== undefined && sameDirectory(gitDir, path)
  const top = await git(["rev-parse", "--show-toplevel"], path, env)
  return top.exitCode === 0 && sameDirectory(top.stdout, path)
}

/** `scheme://…` — a URL git transports over (ssh, https, git, …). `file://` is matched before this. */
const SCHEME_URL = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u

/**
 * The repository to read: the root's origin when that origin is local, else the root itself. An origin is remote
 * only on a positive match (`scheme://` or scp-like `host:path`); `file://` and absolute paths are local; every
 * other spelling — a relative path above all — is refused by name rather than resolved the way git would.
 */
async function repositoryToRead(root: string, env: NodeJS.ProcessEnv): Promise<IssuesFailure | string> {
  const origin = await git(["config", "--get", "remote.origin.url"], root, env)
  // `git config --get` exits 1 for an unset key: no origin, so the root is the repository.
  if (origin.exitCode === 1 && origin.stdout === "") return root
  if (origin.exitCode !== 0) {
    return fail(1, ISSUES_CODES.notARepository, root, `git config --get remote.origin.url failed: ${origin.stderr}`)
  }
  const url = origin.stdout
  let local: string
  if (url.startsWith("file://")) local = fileURLToPath(url)
  else if (isAbsolute(url)) local = url
  else if (SCHEME_URL.test(url) || SCP_LIKE.test(url)) return root
  else {
    return fail(
      1,
      ISSUES_CODES.originUnsupported,
      root,
      `origin ${JSON.stringify(url)} is neither a local repository (file:// or an absolute path) ` +
        "nor a remote URL (scheme:// or host:path); spell it as one of those",
    )
  }
  if (!(await isRepositoryAt(local, env))) {
    return fail(
      1,
      ISSUES_CODES.originNotARepository,
      root,
      `origin ${JSON.stringify(url)} names a local path that is not a git repository`,
    )
  }
  return local
}

/**
 * #38562: which ref holds this project's `main`. A component author checkout has no local `main` at all — shared main
 * is a projection, so the component's main is `origin/main` there — and the queue's own main is that remote ref in
 * every clone. Prefer a local `main` when it exists (the checked-out clone case, unchanged), and name every ref tried
 * when none resolves: an absent main is refused, never read as an absent declaration.
 */
const MAIN_REFS_TO_READ = [
  { name: "main", ref: "refs/heads/main" },
  { name: "origin/main", ref: "refs/remotes/origin/main" },
] as const

async function mainRefToRead(repository: string, env: NodeJS.ProcessEnv): Promise<string> {
  for (const candidate of MAIN_REFS_TO_READ) {
    const resolved = await git(
      ["rev-parse", "--verify", "--end-of-options", `${candidate.ref}^{commit}`],
      repository,
      env,
    )
    if (resolved.exitCode === 0 && resolved.stdout !== "") return candidate.ref
  }
  throw new Error(
    `none of ${MAIN_REFS_TO_READ.map((candidate) => candidate.name).join(", ")} resolves in ${repository}`,
  )
}

/**
 * #37838 (@cto ead63117): how many provider pages ONE `list-page` traversal may read before it refuses. A page
 * limit is the difference between a wrong answer and a read that never ends: the 256th COMPLETE page answers, an
 * incomplete 256th refuses. It is internal on purpose — a per-project knob would be a second contract for a bound
 * the Workboard does not get to choose.
 */
const LIST_PAGE_TRAVERSE_BOUND = 256

type Settled<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: unknown }>

/** The in-progress inputs of one read: the environment holds, and the owner-activity journal when the vault serves one. */
type InProgressRead = Readonly<{
  now: number
  holds: Settled<readonly IssuesEnvironmentHold[]>
  activity?: Settled<readonly IssuesActivityEvent[]>
}>

/**
 * Start both in-progress legs at once (hh #38996). Neither leg rejects: each settles into its value or its error, so
 * a caller that returns early on a failed native read leaves no unhandled rejection behind, and the caller decides
 * what a failed leg means exactly where it did when the legs ran one after the other. `now` is taken at the start,
 * so the activity window and the annotation read the same instant.
 *
 * #42764 (@cto 71274005): the activity leg reads the declared `list-page-serve` provider's journal frames, the one
 * input the resident reader folds too, so a frame from either route over the same vault at the same instant is equal.
 * The separate `activity:` command is gone: every real declaration also declares `list-page-serve` (counted
 * 2026-12-09: /hh/dev/issues.yml is the only one). A vault that declares no serve provider has no activity leg, and
 * its frame says `source: undeclared`.
 */
function startInProgressRead(
  readEnvironments: NonNullable<RunIssuesVerbOptions["environments"]>,
  serveArgv: readonly string[] | undefined,
  where: Readonly<{ root: string; cwd: string }>,
  env: NodeJS.ProcessEnv,
  limits: Readonly<{ signal?: AbortSignal; timeoutMs?: number; noProgressTimeoutMs?: number }>,
): Promise<InProgressRead> {
  const now = Date.now()
  const settle = <T>(work: () => Promise<T>): Promise<Settled<T>> =>
    work().then(
      (value): Settled<T> => ({ ok: true, value }),
      (error: unknown): Settled<T> => ({ ok: false, error }),
    )
  const holds = settle(() => readEnvironments(where))
  const activity =
    serveArgv === undefined
      ? undefined
      : settle(() =>
          readServedActivity({
            argv: serveArgv,
            cwd: where.cwd,
            env,
            now,
            windowMs: OWNER_ACTIVITY_WINDOW_MS,
            ...limits,
          }),
        )
  return Promise.all([holds, activity]).then(([h, a]) => ({
    now,
    holds: h,
    ...(a === undefined ? {} : { activity: a }),
  }))
}

type ListPageRead = Readonly<{
  verb: IssuesVerb
  command: string
  declared: readonly string[]
  values: Readonly<Record<string, string>>
  runDeclared: (
    argv: readonly string[],
    command: string,
    onStdoutChunk?: (chunk: Uint8Array) => void,
  ) => Promise<Readonly<{ ok: true; stdout: string }> | IssuesFailure>
  bound: number
}>

/** Cap for the fallback buffer when a single-page provider pretty-prints multi-line JSON. */
const PRETTY_SINGLE_PAGE_FALLBACK_BYTES = 16 * 1024 * 1024
/** Small stdout prefix kept when streaming, solely so a non-zero exit can still parse a JSON refusal envelope. */
const STREAM_REFUSAL_HEAD_BYTES = 64 * 1024

/**
 * Read every page of ONE `list-page` request that opts in with `traverse:true` (@cto ead63117, e1873f39). The
 * provider's own `list-page` argv runs ONCE; every page it streams must describe the same snapshot, journal head,
 * generation and population as the first, a change refuses the whole read rather than serving two cuts, the page
 * bound refuses instead of returning a partial set, and the terminal page must say `complete:true` with a count
 * matching the rows read. Ordinary callers that do not opt in never reach here and get one page, byte for byte.
 *
 * ONE PROCESS, not a token loop. Measured on /hh/pm 2026-11-22: a loop that re-invokes the provider per token
 * read 10 pages in 124 s and then refused — the vault landed, and a token names one revision, so the next
 * continuation was no longer that checkout's tree. One provider process streaming from one loaded snapshot read
 * 22,224 rows in 23 pages in 71 s; a provider that answers one page in one JSON object still works unchanged.
 *
 * Streams stdout incrementally via `onOutput` (disabling yrd-process's 16 MiB stdout capture cap) so whole-vault
 * traversals larger than 16 MiB succeed without dropping the middle of stdout (#44092).
 */
async function readListPages(input: ListPageRead): Promise<PageTraversalRead | IssuesFailure> {
  const invalid = (detail: string): IssuesFailure =>
    fail(1, ISSUES_CODES.providerInvalidResult, `${input.verb} ${input.command}`, detail)
  const asPage = (
    value: unknown,
    index: number,
  ): Readonly<{ page: PageDocument }> | Readonly<{ failure: IssuesFailure }> => {
    const page = value as Record<string, unknown> | null
    if (page === null || typeof page !== "object" || Array.isArray(page) || !Array.isArray(page.rows)) {
      return { failure: invalid(`page ${index} is not a page object with a rows array`) }
    }
    return { page: page as PageDocument }
  }

  const decoder = new TextDecoder()
  const pages: PageDocument[] = []
  let lineIndex = 0
  let pending = ""
  let sawAnyText = false
  let streamFailure: IssuesFailure | undefined
  // Fallback when a legacy single-page provider pretty-prints one multi-line JSON object instead of NDJSON.
  let fallbackChunks: string[] | undefined
  let fallbackBytes = 0
  let fallbackOverflow = false

  const handleLine = (rawLine: string): void => {
    if (fallbackChunks !== undefined) {
      if (!fallbackOverflow) {
        const piece = `${rawLine}\n`
        fallbackBytes += Buffer.byteLength(piece)
        if (fallbackBytes > PRETTY_SINGLE_PAGE_FALLBACK_BYTES) fallbackOverflow = true
        else fallbackChunks.push(piece)
      }
      return
    }
    if (streamFailure !== undefined) return
    lineIndex++
    if (rawLine.trim() === "") return
    sawAnyText = true
    let value: unknown
    try {
      value = JSON.parse(rawLine)
    } catch {
      if (pages.length === 0) {
        fallbackChunks = [`${rawLine}\n`]
        fallbackBytes = Buffer.byteLength(fallbackChunks[0]!)
        if (fallbackBytes > PRETTY_SINGLE_PAGE_FALLBACK_BYTES) fallbackOverflow = true
        return
      }
      streamFailure = fail(
        1,
        ISSUES_CODES.providerNotJson,
        `${input.verb} ${input.command}`,
        `document ${lineIndex} is not JSON and the whole answer is not one JSON object`,
      )
      return
    }
    const document = asPage(value, pages.length + 1)
    if ("failure" in document) {
      streamFailure = document.failure
      return
    }
    pages.push(document.page)
  }

  const pushText = (text: string): void => {
    if (text === "") return
    let start = 0
    while (true) {
      const nl = text.indexOf("\n", start)
      if (nl === -1) {
        pending += text.slice(start)
        return
      }
      const line = pending + text.slice(start, nl)
      pending = ""
      handleLine(line)
      start = nl + 1
    }
  }

  const ran = await input.runDeclared(substituteArgv(input.declared, input.values), input.command, (chunk) => {
    pushText(decoder.decode(chunk, { stream: true }))
  })
  if (!ran.ok) return ran

  pushText(decoder.decode())
  if (pending !== "") {
    const trailing = pending
    pending = ""
    handleLine(trailing)
  }

  if (fallbackChunks !== undefined) {
    if (fallbackOverflow) {
      return fail(
        1,
        ISSUES_CODES.providerFailed,
        `${input.verb} ${input.command}`,
        `exit 0 but non-NDJSON stdout exceeded ${PRETTY_SINGLE_PAGE_FALLBACK_BYTES} bytes`,
      )
    }
    const parsed = readPageStream(fallbackChunks.join(""), input.verb, input.command)
    if (!parsed.ok) return parsed
    return validatePageTraversal(parsed.pages, { verb: input.verb, command: input.command, bound: input.bound })
  }
  if (streamFailure !== undefined) return streamFailure
  if (!sawAnyText) {
    return fail(1, ISSUES_CODES.providerNotJson, `${input.verb} ${input.command}`, "exit 0 but stdout is empty")
  }
  if (pages.length === 0) {
    return fail(1, ISSUES_CODES.providerNotJson, `${input.verb} ${input.command}`, "no page documents")
  }
  return validatePageTraversal(pages, { verb: input.verb, command: input.command, bound: input.bound })
}

type PageDocument = Record<string, unknown> & { rows: unknown[] }
type PageTraversalRead = Readonly<{ ok: true; pages: readonly PageDocument[] }>

/**
 * True when a one-JSON `list` answer is a page document from the interface's page contract rather than the flat list
 * shape every caller already reads: it carries the page's rows AND names the snapshot it was read at.
 */
function isPageDocument(value: unknown): value is PageDocument {
  return (
    isPlainObject(value) &&
    Array.isArray(value.rows) &&
    (typeof value.snapshot === "string" || typeof value.generation === "string")
  )
}

/**
 * A validated traversal as ONE `list` answer: its row payloads in page order, unwrapped from the page contract's
 * `{path, version, row}` envelope. That is the shape a `list` provider already answers with — its own array of rows —
 * so @cto's d233f499 rule holds: `list`'s output is a contract its readers depend on, and a provider that reads km's
 * index through `--page` maps its pages back into exactly that. Yrd unwraps the envelope and nothing else; it never
 * maps one provider's row fields into another's.
 */
function assembleListAnswer(pages: readonly PageDocument[]): unknown[] {
  return pages.flatMap((page) => page.rows.map(unwrapPageRow))
}

/** A page row is `{path, version, row}`; a provider that answers bare row objects is passed through untouched. */
function unwrapPageRow(entry: unknown): unknown {
  return isPlainObject(entry) && isPlainObject(entry.row) ? entry.row : entry
}

/**
 * The refusals every page traversal makes, whatever verb carried it (#38775): every page must describe the same
 * snapshot, head, generation and population as the first, a change refuses the whole read rather than serving two
 * cuts, the page bound refuses instead of returning a partial set, and the terminal page must say `complete:true`
 * with a count matching the rows read. One implementation, so `list-page` traverse and a `list` whose provider
 * streams pages cannot disagree about what a cut is.
 */
function validatePageTraversal(
  documents: readonly PageDocument[],
  where: Readonly<{ verb: IssuesVerb; command: string; bound: number }>,
): PageTraversalRead | IssuesFailure {
  const { verb, command, bound } = where
  let pageIndex = 1
  let rowsRead = 0
  let cursor: string | null = null
  let first: Record<string, unknown> | undefined
  const kept: PageDocument[] = []
  let complete = false
  for (const page of documents) {
    if (first === undefined) {
      first = page
    } else {
      const moved =
        page.snapshot !== first.snapshot
          ? `snapshot ${String(first.snapshot)} -> ${String(page.snapshot)}`
          : page.head !== first.head
            ? `head ${String(first.head)} -> ${String(page.head)}`
            : page.generation !== first.generation
              ? `generation ${String(first.generation)} -> ${String(page.generation)}`
              : page.population !== first.population
                ? `population ${String(first.population)} -> ${String(page.population)}`
                : undefined
      if (moved !== undefined) {
        return fail(
          1,
          ISSUES_CODES.pageSourceMoved,
          `${verb} ${command}`,
          `${moved} at page ${pageIndex} after ${rowsRead} rows (last cursor ${String(cursor)}); no rows served, read again for a fresh cut`,
        )
      }
    }
    kept.push(page)
    rowsRead += page.rows.length
    if (page.complete === true) {
      complete = true
      break
    }
    const next = page.next
    if (typeof next !== "string" || next.length === 0) {
      return fail(
        1,
        ISSUES_CODES.providerInvalidResult,
        `${verb} ${command}`,
        `page ${pageIndex} is incomplete but names no next cursor`,
      )
    }
    if (pageIndex >= bound) {
      return fail(
        1,
        ISSUES_CODES.pageBound,
        `${verb} ${command}`,
        `stopped at the ${bound}-page bound after ${pageIndex} pages and ${rowsRead} rows (last cursor ${next}); no rows served`,
      )
    }
    cursor = next
    pageIndex += 1
  }
  if (!complete) {
    return fail(
      1,
      ISSUES_CODES.providerInvalidResult,
      `${verb} ${command}`,
      `the last page (${pageIndex}) is incomplete and the provider sent no page after it; no rows served`,
    )
  }
  // @cto f8d9b5b1: the snapshot stays private until EXACTLY ONE terminal frame. A provider that keeps writing
  // after complete:true is not publishing a cut this reader can vouch for, so the trailing window cannot be
  // silently dropped in its favour.
  if (kept.length < documents.length) {
    return fail(
      1,
      ISSUES_CODES.providerInvalidResult,
      `${verb} ${command}`,
      `the terminal page (${pageIndex}) says complete but the provider sent ${documents.length - kept.length} more page(s) after it; no rows served`,
    )
  }
  const last = kept[kept.length - 1] as Record<string, unknown>
  if (typeof last.population === "number" && last.population !== rowsRead) {
    return fail(
      1,
      ISSUES_CODES.providerInvalidResult,
      `${verb} ${command}`,
      `the pages read ${rowsRead} rows but the terminal page declares population ${last.population}; no rows served`,
    )
  }
  kept[kept.length - 1] = { ...last, next: null, complete: true, rows: last.rows as unknown[] }
  return { ok: true, pages: kept }
}

/**
 * The provider's stdout as page documents: one JSON object (a single-page answer) or one compact JSON object per
 * line (a streaming traversal). Anything else is refused by name rather than guessed at.
 */
function readPageStream(stdout: string, verb: IssuesVerb, command: string): PageTraversalRead | IssuesFailure {
  const invalid = (detail: string): IssuesFailure =>
    fail(1, ISSUES_CODES.providerInvalidResult, `${verb} ${command}`, detail)
  const asPage = (
    value: unknown,
    index: number,
  ): Readonly<{ page: Record<string, unknown> & { rows: unknown[] } }> | Readonly<{ failure: IssuesFailure }> => {
    const page = value as Record<string, unknown> | null
    if (page === null || typeof page !== "object" || Array.isArray(page) || !Array.isArray(page.rows)) {
      return { failure: invalid(`page ${index} is not a page object with a rows array`) }
    }
    return { page: page as Record<string, unknown> & { rows: unknown[] } }
  }
  const text = stdout.trim()
  if (text === "") return fail(1, ISSUES_CODES.providerNotJson, `${verb} ${command}`, "exit 0 but stdout is empty")
  try {
    const whole = asPage(JSON.parse(text), 1)
    return "failure" in whole ? whole.failure : { ok: true, pages: [whole.page] }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  const pages: (Record<string, unknown> & { rows: unknown[] })[] = []
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      return fail(
        1,
        ISSUES_CODES.providerNotJson,
        `${verb} ${command}`,
        `document ${index + 1} is not JSON and the whole answer is not one JSON object`,
      )
    }
    const document = asPage(value, pages.length + 1)
    if ("failure" in document) return document.failure
    pages.push(document.page)
  }
  if (pages.length === 0) return fail(1, ISSUES_CODES.providerNotJson, `${verb} ${command}`, "no page documents")
  return { ok: true, pages }
}

/** One read of a project's issues declaration, at the commit its caller pins. */
export type IssuesDeclarationRead = Readonly<{
  ok: true
  declaration: IssuesDeclaration
  /** `<repository>@<commit>:issues.yml`, the name every refusal and bound source uses. */
  where: string
  /** The repository and commit the declaration was read at: the pin every envelope carries. */
  repository: string
  commit: string
  projectRoot: string
}>

/**
 * Read and validate the issues declaration a verb would run under. hh #37333 (@cto 49d75c53): the runner and Yrd's
 * event recovery read the one declared event bound through this, so the kill and the receipt window never disagree.
 */
export async function readIssuesDeclaration(
  options: Pick<
    RunIssuesVerbOptions,
    "cwd" | "projectRoot" | "declarationRepository" | "declarationCommit" | "targetCommit" | "env"
  >,
): Promise<IssuesDeclarationRead | IssuesFailure> {
  const env = options.env ?? process.env
  let root = options.projectRoot
  if (root === undefined) {
    const top = await git(["rev-parse", "--show-toplevel"], options.cwd, env)
    if (top.exitCode !== 0 || top.stdout === "") {
      return fail(1, ISSUES_CODES.notARepository, options.cwd, `not inside a git repository; ${top.stderr}`)
    }
    root = top.stdout
  } else if (!(await isRepositoryAt(root, env))) {
    return fail(1, ISSUES_CODES.notARepository, root, "--project-root is not the toplevel of a git repository")
  }
  // Captured as a string: the closures below outlive the narrowing the reads above proved.
  const projectRoot: string = root
  if (options.declarationRepository !== undefined && !(await isRepositoryAt(options.declarationRepository, env))) {
    return fail(
      1,
      ISSUES_CODES.notARepository,
      options.declarationRepository,
      "--declaration-repository is not the toplevel of a git repository",
    )
  }
  const repository = options.declarationRepository ?? (await repositoryToRead(root, env))
  if (typeof repository !== "string") return repository

  let commit: string
  let text: string | undefined
  try {
    const reader = await openReader({
      repo: repository,
      ref: await mainRefToRead(repository, env),
      backend: createLegacyBackend("git", env),
    })
    commit = await reader.head()
    if (options.declarationCommit !== undefined) {
      await using ancestryProcess = createProcess({ cwd: repository, env: cleanGitEnvironment(env) })
      const selection = await resolveGitSelection(repository, { process: ancestryProcess, env })
      const ancestryGit = gitIn(repository, ancestryProcess, selection, { env })
      const pinned = (
        await ancestryGit(["rev-parse", "--verify", "--end-of-options", `${options.declarationCommit}^{commit}`])
      ).trim()
      const tip =
        options.targetCommit === undefined
          ? commit
          : (
              await ancestryGit(["rev-parse", "--verify", "--end-of-options", `${options.targetCommit}^{commit}`])
            ).trim()
      if (!(await isAncestor(ancestryGit, pinned, tip))) {
        return fail(
          1,
          ISSUES_CODES.noMain,
          repository,
          `declaration commit ${pinned} is not an ancestor of ${options.targetCommit === undefined ? "main" : "target"} ${tip}`,
        )
      }
      commit = pinned
    }
    text = await reader.at(commit).get(ISSUES_DECLARATION_PATH)
  } catch (error) {
    return fail(
      1,
      ISSUES_CODES.noMain,
      repository,
      `cannot read main: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const where = `${repository}@${commit}:${ISSUES_DECLARATION_PATH}`
  if (text === undefined) return fail(1, ISSUES_CODES.declarationMissing, where, "absent")

  let declaration: ReturnType<typeof parseIssuesDeclaration>
  try {
    declaration = parseIssuesDeclaration(text, where)
  } catch (error) {
    if (error instanceof IssuesDeclarationError) {
      return { ok: false, exitCode: 1, code: error.code, message: error.message }
    }
    throw error
  }
  return { ok: true, declaration, where, repository, commit, projectRoot }
}

/** Run one verb end to end and return the envelope or a named failure. Never throws for a provider's fault. */
export function runIssuesVerb(options: RunIssuesVerbOptions & { readonly serve: true }): Promise<IssuesCommandOutcome>
export function runIssuesVerb(options: RunIssuesVerbOptions): Promise<IssuesOutcome>
export async function runIssuesVerb(
  options: RunIssuesVerbOptions & { readonly serve?: true },
): Promise<IssuesCommandOutcome> {
  const request = checkRequest(options)
  if (!request.ok) return request
  const verb = options.verb as IssuesVerb
  const env = options.env ?? process.env
  const writeStderr = options.stderr ?? ((text: string) => void process.stderr.write(text))

  const read = await readIssuesDeclaration(options)
  if (!read.ok) return read
  const { declaration, where, repository, commit, projectRoot } = read
  const root = projectRoot
  // hh #37333 (@cto 49d75c53): an event write's bound is the caller's, else the declared event-timeout-ms, else Yrd's
  // default; the log names which, so a kill is never read against the wrong bound.
  const bound: Readonly<{ ms: number; source: string }> | undefined =
    options.timeoutMs !== undefined
      ? { ms: options.timeoutMs, source: "the caller's --timeout-ms" }
      : verb === "event" && declaration.eventTimeoutMs !== undefined
        ? { ms: declaration.eventTimeoutMs, source: `declared ${EVENT_TIMEOUT_KEY} in ${where}` }
        : verb === "event" && options.defaultEventTimeoutMs !== undefined
          ? { ms: options.defaultEventTimeoutMs, source: `Yrd's default; ${where} declares no ${EVENT_TIMEOUT_KEY}` }
          : undefined
  if (verb === "event" && bound !== undefined) writeStderr(`yrd issues: event bound ${bound.ms} ms (${bound.source})\n`)
  const declared = declaration[verb]
  if (declared === undefined) {
    return fail(1, ISSUES_CODES.unsupported, verb, `${verb} is not declared in ${where} (unsupported)`)
  }
  const createOptions: string[] = []
  if (options.createFields !== undefined) {
    const optional = declaration.createOptional ?? []
    for (const field of Object.keys(options.createFields)) {
      if (!isCreateField(field) || !optional.includes(field)) {
        return fail(1, ISSUES_CODES.unsupported, verb, `${where} does not declare --${field} for create`)
      }
    }
    for (const field of optional) {
      const value = options.createFields[field]
      if (value !== undefined) createOptions.push(`--${field}`, value)
    }
  }
  // hh #46642 (@cto 91d0717c): a creation made on a person's behalf names them beside the title, and only when the
  // declaration offers it - an unoffered requester is refused by name before a provider runs, never sent to one.
  if (verb === "create" && request.values.requester !== undefined) {
    if (declaration.createRequester !== true) {
      return fail(1, ISSUES_CODES.unsupported, verb, `${where} does not declare --requested-by for create`)
    }
    createOptions.push("--requested-by", request.values.requester)
  }

  // 38182 (@cto 17:49Z, 77dd37ea): a declared long-lived reader. The declaration and its pin resolve exactly as for
  // `list-page`; then the provider gets THIS process as its parent for its lifetime. Yrd relays the client's frames
  // unchanged and answers the one frame that is Yrd's own (the sparse activity projection), folded from the journal
  // lines the same connection carries — no second process per refresh.
  if (verb === "list-page-serve") {
    // Only the CLI runs a reader: it hands over this process's stdio. An in-process caller asking for one is a bug,
    // named rather than answered with a value it would read as missing.
    if (options.serve !== true) {
      return fail(
        2,
        ISSUES_CODES.badArguments,
        verb,
        "list-page-serve runs through the CLI's serve path, not an in-process read",
      )
    }
    return serveDeclared(substituteArgv(declared, request.values), options, env)
  }

  // hh #43347 (@cto 435ad658): the declaration's move policy, before any provider runs; done and dropped are not moves.
  if (verb === "state" && declaration.stateStates !== undefined) {
    const state = request.values.state as string
    if (!declaration.stateStates.includes(state)) {
      return fail(
        1,
        ISSUES_CODES.unsupported,
        verb,
        `${where} does not let a move set state ${JSON.stringify(state)}; it declares ${declaration.stateStates.join(", ")}`,
      )
    }
  }
  if (verb === "assign" || verb === "unassign" || verb === "state") {
    // create is not here: its requester is optional by design (hh #46642), so an absent person is today's argv, never
    // a refused call; only a supplied one has a declaration to answer to, below.
    for (const [key, flag] of [
      [
        verb === "state" ? "expected-state" : "expected-owner",
        verb === "state" ? "--expected-state" : "--expected-owner",
      ],
      ["requester", "--requested-by"],
    ] as const) {
      const token = `<${key}>`
      const advertised = declared.includes(token)
      const supplied = request.values[key] !== undefined
      if (advertised && !supplied) {
        return fail(2, ISSUES_CODES.badArguments, verb, `${where} declares ${token}; provide ${flag}`)
      }
      if (!advertised && supplied) {
        return fail(1, ISSUES_CODES.unsupported, verb, `${where} does not declare ${token} for ${flag}`)
      }
    }
  }

  /**
   * Run a declared long-lived reader as the resident page-serve loop (#38182 row 1, @cto 77dd37ea): the provider still
   * gets this process as its parent and its stderr, the client's frames still reach it unchanged, and Yrd answers the
   * one frame that is Yrd's own — the sparse activity projection — from the journal lines it folds on that connection.
   * Forwarding termination and answering with the provider's exit code are unchanged.
   */
  async function serveDeclared(
    argv: readonly string[],
    options: RunIssuesVerbOptions,
    env: NodeJS.ProcessEnv,
  ): Promise<IssuesCommandOutcome> {
    const readEnvironments = options.environments
    try {
      const served = await serveProgressReader({
        argv,
        cwd: options.cwd,
        env,
        readHolds: async () => {
          if (readEnvironments === undefined) {
            throw new ProgressServeRefusal(
              "page-serve-no-environments",
              "progress:true needs an environment source on this read; this caller supplied none, so no hold was read",
            )
          }
          return readEnvironments({ root: projectRoot, cwd: options.cwd })
        },
        log: (line) => writeStderr(line),
      })
      return { ok: true, served: { exitCode: served.exitCode } }
    } catch (error) {
      if (error instanceof ProgressServeProviderMissing) {
        return fail(
          1,
          ISSUES_CODES.providerMissing,
          options.verb,
          `command ${JSON.stringify(error.argv0)} not found: ${error.message}`,
        )
      }
      return fail(
        1,
        ISSUES_CODES.providerFailed,
        options.verb,
        error instanceof ProgressServeRefusal ? `${error.code}: ${error.message}` : String(error),
      )
    }
  }

  /** Run one declared argv and hand back its stdout, or the named failure the caller reports. */
  const runDeclared = async (
    argv: readonly string[],
    command: string,
    onStdoutChunk?: (chunk: Uint8Array) => void,
  ): Promise<Readonly<{ ok: true; stdout: string }> | IssuesFailure> => {
    const stopped = (): IssuesFailure =>
      fail(1, ISSUES_CODES.providerFailed, `${verb} ${command}`, `stopped: ${String(options.signal?.reason)}`)
    if (options.signal?.aborted) return stopped()
    const decoder = new TextDecoder()
    const headDecoder = onStdoutChunk === undefined ? undefined : new TextDecoder()
    let stdoutHead = ""
    let stdoutHeadBytes = 0
    await using provider = createProcess({ cwd: options.cwd, env })
    let result: Awaited<ReturnType<typeof provider.run>>
    const startedMs = Date.now()
    try {
      result = await provider.run({
        argv,
        cwd: options.cwd,
        env,
        signal: options.signal,
        ...(bound === undefined ? {} : { timeoutMs: bound.ms }),
        ...(options.noProgressTimeoutMs === undefined ? {} : { noProgressTimeoutMs: options.noProgressTimeoutMs }),
        ...(onStdoutChunk === undefined ? {} : { maxStdoutBytes: 0 }),
        onOutput: ({ stream, chunk }) => {
          if (stream === "stderr") {
            writeStderr(decoder.decode(chunk, { stream: true }))
            return
          }
          if (onStdoutChunk !== undefined) {
            if (stdoutHeadBytes < STREAM_REFUSAL_HEAD_BYTES && headDecoder !== undefined) {
              const take = chunk.subarray(0, STREAM_REFUSAL_HEAD_BYTES - stdoutHeadBytes)
              stdoutHead += headDecoder.decode(take, { stream: true })
              stdoutHeadBytes += take.byteLength
            }
            onStdoutChunk(chunk)
          }
        },
      })
    } catch (error) {
      if (options.signal?.aborted) return stopped()
      if ((error as { code?: unknown } | null)?.code === "ENOENT") {
        return fail(
          1,
          ISSUES_CODES.providerMissing,
          `${verb} ${command}`,
          `command ${JSON.stringify(argv[0])} not found`,
        )
      }
      return fail(
        1,
        ISSUES_CODES.providerFailed,
        `${verb} ${command}`,
        `could not start: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (options.signal?.aborted) return stopped()
    if (result.timedOut) {
      return fail(
        1,
        ISSUES_CODES.providerTimedOut,
        `${verb} ${command}`,
        `killed after ${bound?.ms} ms (measured ${Date.now() - startedMs} ms)`,
      )
    }
    if (result.stalled === true) {
      return fail(
        1,
        ISSUES_CODES.providerStalled,
        `${verb} ${command}`,
        `no output for ${options.noProgressTimeoutMs} ms after ${result.lastProgressBytes} bytes; killed`,
      )
    }
    if (result.exitCode !== 0 || result.signal !== null) {
      const how = result.signal === null ? `exit ${result.exitCode}` : `signal ${result.signal}`
      // A provider that answers --json may name its refusal only in the envelope it still printed (km's
      // `refusal.reason`, a batch write's `skipped[].reason`), and km writes that envelope to stderr as well — where
      // the text heuristic would keep it as one 300-character line cut before the cause (#38952). Parse the envelope
      // on either stream first, then fall back to the provider's own words.
      const capturedStdout = onStdoutChunk === undefined ? result.stdout : stdoutHead + (headDecoder?.decode() ?? "")
      const envelope = jsonRefusal(capturedStdout) ?? jsonRefusal(result.stderr)
      const diagnostic = envelope === undefined ? providerDiagnostic(result.stderr) : sharedIdentityCode(envelope)
      return fail(
        1,
        ISSUES_CODES.providerFailed,
        `${verb} ${command}`,
        `provider ended with ${how}${diagnostic === undefined ? "" : `: ${diagnostic}`}`,
      )
    }
    const stdoutOverflow = result.outputTruncation?.find((entry) => entry.stream === "stdout")
    if (stdoutOverflow !== undefined) {
      return fail(
        1,
        ISSUES_CODES.providerFailed,
        `${verb} ${command}`,
        `exit 0 but stdout overflowed its ${stdoutOverflow.limitBytes}-byte capture (${stdoutOverflow.totalBytes} bytes, ${stdoutOverflow.droppedBytes} dropped)`,
      )
    }
    return { ok: true, stdout: result.stdout }
  }

  const command = commandText(declared)
  // #37838 (@cto 3083a003): `progress:true` is Yrd's own flag inside the caller's `<page>` request. It never reaches
  // the provider, so the argv a project declares means exactly what it meant before — a strict provider is not asked
  // to tolerate a key it never defined. A request naming nothing but `progress` asks for the sparse frame alone: the
  // native read is not run at all, which is what keeps a 22k-row store as cheap to refresh as an empty one.
  const wantsProgress = verb === "list-page" && pageRequestProgress(request.values.page)
  const progressOnly = wantsProgress && pageRequestNamesOnlyProgress(request.values.page)
  const providerValues = withoutProgress(request.values)
  // hh #38996: the in-progress inputs (environment holds and the owner-activity journal) do not depend on the native
  // read, so they start now and run beside it instead of after it — on `list` the activity leg alone added ~1 s to
  // every answer. Each leg settles into a value or its error; the block below reports both exactly as before.
  const inProgressRead =
    IN_PROGRESS_VERBS.has(verb) && options.environments !== undefined
      ? startInProgressRead(options.environments, declaration["list-page-serve"], { root, cwd: options.cwd }, env, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          ...(options.noProgressTimeoutMs === undefined ? {} : { noProgressTimeoutMs: options.noProgressTimeoutMs }),
        })
      : undefined
  let parsed: unknown
  let streamedPages: Record<string, unknown>[] | undefined
  if (progressOnly) {
    parsed = {}
  } else if (verb === "list-page" && pageRequestTraversal(providerValues.page)) {
    const read = await readListPages({
      verb,
      command,
      declared,
      values: providerValues,
      runDeclared,
      bound: LIST_PAGE_TRAVERSE_BOUND,
    })
    if (!read.ok) return read
    streamedPages = read.pages.map((page) => ({ ...page }))
    parsed = streamedPages[0]
  } else {
    const argv = substituteArgv(declared, providerValues)
    if (createOptions.length > 0) argv.splice(declared.indexOf("--"), 0, ...createOptions)
    const ran = await runDeclared(argv, command)
    if (!ran.ok) return ran
    // #38775 (@cto 0716effc, venue (a)): `list` is the read every caller makes, and a provider may answer it from km's
    // INDEXED store by reading its own `--page` request — the request is the provider's, baked into the declared argv,
    // so the verb keeps its zero-operand contract and no caller learns page semantics. Such an answer is a page
    // traversal: the pages of ONE cut (one compact JSON object per line, or the single page document a population that
    // fits its page produces), carrying the refusals `list-page` traverse already makes and assembled into the one
    // list answer. The discriminator is the page contract's own identity — an answer that names the snapshot it was
    // read at — so a bare array, a flat `{rows: [...]}`, or any other one-JSON answer stays byte-identical.
    let pageAnswer: readonly PageDocument[] | undefined
    try {
      parsed = JSON.parse(ran.stdout)
      if (verb === "list" && isPageDocument(parsed)) pageAnswer = [parsed]
    } catch {
      // Only an answer shaped like a page stream (compact JSON objects, one per line) is re-read as pages: anything
      // else keeps the interface's one refusal for a `list` that is not JSON at all.
      if (verb !== "list" || !ran.stdout.trimStart().startsWith("{")) {
        return fail(
          1,
          ISSUES_CODES.providerNotJson,
          `${verb} ${command}`,
          `exit 0 but stdout is not JSON (${notJsonEvidence(ran.stdout)})`,
        )
      }
      const stream = readPageStream(ran.stdout, verb, command)
      if (!stream.ok) return stream
      pageAnswer = stream.pages
    }
    if (pageAnswer !== undefined) {
      const traversal = validatePageTraversal(pageAnswer, { verb, command, bound: LIST_PAGE_TRAVERSE_BOUND })
      if (!traversal.ok) return traversal
      parsed = assembleListAnswer(traversal.pages)
    }
  }
  if (verb === "resolve") {
    const keys =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { keys?: unknown }).keys
        : undefined
    if (
      !Array.isArray(keys) ||
      keys.length === 0 ||
      !keys.every((key) => typeof key === "string" && key.length > 0) ||
      new Set(keys).size !== keys.length
    ) {
      return fail(
        1,
        ISSUES_CODES.providerInvalidResult,
        `${verb} ${command}`,
        "exit 0 but expected {keys: [...]} with at least one nonempty string and no duplicate keys",
      )
    }
  }
  if (verb === "resolve-each") {
    const raws = (options.args[0] ?? "").split(/\r?\n/u).filter((line) => line.trim() !== "")
    const entries =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { entries?: unknown }).entries
        : undefined
    const entryOk = (entry: unknown, raw: string): boolean => {
      if (typeof entry !== "object" || entry === null) return false
      const { raw: said, keys, error } = entry as { raw?: unknown; keys?: unknown; error?: unknown }
      if (said !== raw) return false
      if (typeof error === "string") return keys === undefined && error.length > 0
      return (
        Array.isArray(keys) &&
        keys.length > 0 &&
        keys.every((key) => typeof key === "string" && key.length > 0) &&
        new Set(keys).size === keys.length
      )
    }
    if (
      !Array.isArray(entries) ||
      entries.length !== raws.length ||
      !entries.every((entry, i) => entryOk(entry, raws[i] as string))
    ) {
      return fail(
        1,
        ISSUES_CODES.providerInvalidResult,
        `${verb} ${command}`,
        "exit 0 but expected {entries: [...]} with one {raw, keys} or {raw, error} per line of <raws>, in order",
      )
    }
  }
  if (verb === "receipt-each") {
    // hh #42881: one receipt per line of <asks>, in order, each naming the key its line asked about.
    const keys = (options.args[0] ?? "")
      .split(/\r?\n/u)
      .filter((line) => line.trim() !== "")
      .map((line) => line.trim().split(/\s+/u)[0])
    const entries =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { entries?: unknown }).entries
        : undefined
    if (
      !Array.isArray(entries) ||
      entries.length !== keys.length ||
      !entries.every(
        (entry, i) =>
          typeof entry === "object" &&
          entry !== null &&
          !Array.isArray(entry) &&
          (entry as { key?: unknown }).key === keys[i],
      )
    ) {
      return fail(
        1,
        ISSUES_CODES.providerInvalidResult,
        `${verb} ${command}`,
        "exit 0 but expected {entries: [...]} with one receipt object per line of <asks>, in order, each naming its key",
      )
    }
  }
  if (IN_PROGRESS_VERBS.has(verb) && (options.environments !== undefined || wantsProgress)) {
    const readEnvironments = options.environments
    if (readEnvironments === undefined) {
      // A frame without the holds is the one thing it must never be: it would say "nothing holds this issue" about a
      // capture that never happened. The reader keeps its last usable frame, marks it stale and reports this cause.
      return fail(
        1,
        ISSUES_CODES.environmentUnreadable,
        `${verb} ${command}`,
        "progress:true needs an environment source on this read; this caller supplied none, so no hold was read",
      )
    }
    // Started before the native read (see `inProgressRead`); `readEnvironments` is defined here, so it is too.
    const read = await (inProgressRead ??
      startInProgressRead(readEnvironments, declaration["list-page-serve"], { root, cwd: options.cwd }, env, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.noProgressTimeoutMs === undefined ? {} : { noProgressTimeoutMs: options.noProgressTimeoutMs }),
      }))
    let holds: readonly IssuesEnvironmentHold[] | undefined
    if (read.holds.ok) holds = read.holds.value
    else {
      const error = read.holds.error
      const detail = `in_progress columns unavailable: ${error instanceof Error ? error.message : String(error)}`
      if (wantsProgress) {
        return fail(
          1,
          ISSUES_CODES.environmentUnreadable,
          `${verb} ${command}`,
          `${detail}; no progress frame is complete without the holds it could not read`,
        )
      }
      // The columns enrich a provider answer; they never gate reading one. An environment home that cannot be
      // located (an origin no network can answer, 25843) leaves the answer whole and says why on stderr, so a row
      // reader refuses an answer without columns instead of reading an absent column as false.
      writeStderr(`yrd issues ${verb}: ${detail}\n`)
    }
    if (holds !== undefined) {
      const now = read.now
      let activity: readonly IssuesActivityEvent[] | undefined
      const activityArgv = declaration["list-page-serve"]
      if (read.activity !== undefined) {
        if (read.activity.ok) activity = read.activity.value
        else {
          const error = read.activity.error
          writeStderr(
            `yrd issues ${verb}: owner-activity columns unavailable: ${
              error instanceof Error ? error.message : String(error)
            }\n`,
          )
        }
      }
      // A declared source that failed leaves the columns unknown, never idle: an empty set would say "nobody
      // wrote", which is the one thing the failure did not establish (@cto 8e7cbb99).
      const activityUnknown = activityArgv !== undefined && activity === undefined
      const inputs =
        activity === undefined ? { holds, ...(activityUnknown ? { activityUnknown } : {}) } : { holds, activity }
      let progress: IssuesProgress | undefined
      if (wantsProgress) {
        const built = progressOf(
          holds,
          now,
          activity === undefined ? (activityUnknown ? { unknown: true } : {}) : { events: activity },
        )
        if (!built.ok) return fail(1, ISSUES_CODES.environmentUnreadable, `${verb} ${command}`, built.detail)
        progress = built.progress
      }
      const annotateOne = (
        page: unknown,
      ): IssuesFailure | Readonly<{ ok: true; page: unknown; unknownRows?: number }> => {
        const annotated = annotateInProgress(verb, page, inputs, now)
        if (!annotated.ok) {
          return fail(
            1,
            annotated.fault === "environment" ? ISSUES_CODES.environmentUnreadable : ISSUES_CODES.providerInvalidResult,
            `${verb} ${command}`,
            annotated.detail,
          )
        }
        if (annotated.notice !== undefined) writeStderr(annotated.notice)
        return { ok: true, page: annotated.result, unknownRows: annotated.unknownRows }
      }
      if (progressOnly) {
        // Nothing native was read, so there is nothing to annotate: the frame IS the answer, and it is one object,
        // so it is terminal by shape. The reader joins it against cached rows it already holds.
        parsed = { progress }
      } else if (streamedPages !== undefined) {
        // ONE capture for the whole refresh: every page is annotated from the same holds and activity read.
        const annotated: Record<string, unknown>[] = []
        let unknownRows = 0
        for (const page of streamedPages) {
          const one = annotateOne(page)
          if (!one.ok) return one
          unknownRows += one.unknownRows ?? 0
          annotated.push(one.page as Record<string, unknown>)
        }
        // Stated ONCE, on the terminal line: a clean refresh and an all-unknown one answer the same shape (0 vs a
        // real count), and no page can leave a row that reads idle when the read that would have said otherwise
        // failed (#37838).
        const last = annotated[annotated.length - 1] as Record<string, unknown>
        const meta = isPlainObject(last.meta) ? (last.meta as Record<string, unknown>) : {}
        annotated[annotated.length - 1] = {
          ...last,
          meta: { ...meta, activityUnreadRows: unknownRows },
          ...(progress === undefined ? {} : { progress }),
        }
        streamedPages = annotated
        parsed = annotated[0]
      } else {
        const one = annotateOne(parsed)
        if (!one.ok) return one
        if (progress === undefined) parsed = one.page
        else if (!isPlainObject(one.page)) {
          // The frame rides the page it belongs to; an answer that is not a page object has nowhere to carry it, and
          // dropping it would leave the caller believing a refresh it never got. Say which shape arrived.
          return fail(
            1,
            ISSUES_CODES.providerInvalidResult,
            `${verb} ${command}`,
            `progress:true needs a page object to carry the frame; the provider answered ${typeof one.page}`,
          )
        } else parsed = { ...one.page, progress }
      }
    }
  }
  const pin = { repository, commit, path: ISSUES_DECLARATION_PATH } as const
  if (streamedPages !== undefined) {
    const envelopes: IssuesEnvelope[] = streamedPages.map((page) => ({ declaration: pin, verb, result: page }))
    const head = envelopes[0]
    if (head === undefined) {
      // The walk refuses an empty answer before it returns, so this is a broken invariant, not a provider's answer.
      return fail(1, ISSUES_CODES.providerInvalidResult, `${verb} ${command}`, "the traversal read no page")
    }
    return { ok: true, envelope: head, stream: envelopes }
  }
  return { ok: true, envelope: { declaration: pin, verb, result: parsed } }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * #37838 (@cto e1873f39): a `list-page` request opts into one-process traversal by saying `traverse:true` inside
 * its own `<page>` JSON — no second verb, no new declaration key. `checkRequest` has already refused a `<page>`
 * that is not a JSON object; anything else here is an ordinary one-page call and stays byte-identical.
 */
function pageRequestTraversal(page: string | undefined): boolean {
  return pageRequestObject(page)?.traverse === true
}

/**
 * #37838 (@cto 3083a003): the same opt-in, for the sparse progress frame — `progress:true` inside the caller's own
 * `<page>` JSON. It rides the capture the refresh already takes, so asking for it never reads holds or activity a
 * second time; the provider never sees the key at all.
 */
function pageRequestProgress(page: string | undefined): boolean {
  return pageRequestObject(page)?.progress === true
}

/**
 * True when the caller asks for the frame and nothing the provider must read. Such a request is answered from
 * Yrd's capture alone: a native read is never started, so its cost does not follow the store.
 */
function pageRequestNamesOnlyProgress(page: string | undefined): boolean {
  const request = pageRequestObject(page)
  return request !== undefined && Object.keys(request).every((key) => key === "progress")
}

function pageRequestObject(page: string | undefined): Readonly<Record<string, unknown>> | undefined {
  if (page === undefined) return undefined
  try {
    const request: unknown = JSON.parse(page)
    return isPlainObject(request) ? request : undefined
  } catch {
    // silent-fallback-allow: an unparseable <page> is handed to the provider untouched, which refuses it by name;
    // Yrd must not replace the caller's argv with a parse error of its own.
    return undefined
  }
}

/** The caller's `<page>` request without Yrd's own `progress` flag: the declared provider sees the argv it always saw. */
function withoutProgress(values: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const page = pageRequestObject(values.page)
  if (page === undefined) return values
  // A request that never named the flag is passed through untouched: re-serialising it would rewrite whitespace and
  // number spelling for every ordinary caller, and "the ordinary page path keeps its behaviour" means the bytes too.
  if (!Object.hasOwn(page, "progress")) return values
  const rest = { ...page }
  delete rest.progress
  return { ...values, page: JSON.stringify(rest) }
}
