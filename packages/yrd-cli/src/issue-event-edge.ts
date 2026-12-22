/**
 * The issue-event edge (hh #38766, @cto e0638180): a change that is submitted records one `submitted` fact on the issue
 * it names, through the issues interface's declared `event` verb — the same call the post-merge step already makes for
 * `merged`.
 *
 * Why a detached child and not the call itself: one provider write against km measured 35 s on this host (a 31.6 k-row
 * ledger's presence lookup), and during km's lane holds it does not answer at all. `yrd submit` is the command seats run
 * all day, so it never waits for that write: it launches the same CLI's `issues event` verb as a detached child whose
 * stdout and stderr land in the queue's own log tree, one file per event named after its replay key. A launch that fails
 * is reported inline by the caller; a launch that succeeds but does not land leaves its evidence in that file, named.
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs"
import { join } from "node:path"
import { adoptInheritedFlock, tryAcquireFlock, type FlockHandle } from "@bearly/flock"
import { normalizedRemote, selfInvocation } from "@yrd/queue-core"
import type { ISSUES_EVENT_KINDS } from "@yrd/issues"
import { resolveExecutable } from "@yrd/process"
import { ISSUES_CODES } from "./issues/declaration.ts"
import { readIssuesDeclaration, runIssuesVerb } from "./issues/run.ts"

/** The bound one receipt read may take: inside one recovery pass (ISSUE_EVENT_RECOVERY_PASS_BUDGET_MS). */
export const ISSUE_EVENT_EDGE_TIMEOUT_MS = 60_000
/**
 * hh #37333 (@cto 49d75c53): an event write's bound for a project whose issues.yml declares no `event-timeout-ms`.
 * A project declares its provider's own worst answer time there (hh: km's readiness allowance plus its write deadline
 * plus its read-back, pinned by a dev-repo test); this default is only for projects that declare none. The detached
 * child and the receipt window both use the resolved bound; the submit never waits for it.
 */
export const ISSUE_EVENT_WRITE_TIMEOUT_MS = 180_000
/**
 * hh 41249 (@cto 0837277b): what one post-merge pass may spend on recovery reads. A slow provider (40 to 60 s a read
 * was measured) would otherwise hold the live closes of that pass behind every retained event.
 */
export const ISSUE_EVENT_RECOVERY_PASS_BUDGET_MS = 120_000
/** The held diagnostic of an event the pass budget left unasked; the next pass continues with it. */
export const ISSUE_EVENT_RECOVERY_BUDGET_SPENT = "recovery budget spent: "
export const ISSUE_EVENT_WRITER_ENV = "YRD_ISSUE_EVENT_WRITER"

/** The change transitions this edge writes. Both replay under a key named after the head they were observed at. */
export type IssueEventEdgeKind = "submitted" | "merged"

export type IssueEventSubmitter = Readonly<{
  name: string
  source: "explicit" | "default"
  launchIdentity?: string
}>

/**
 * What the child records when its own write cannot land (hh #38766, @cto 15f0394a). A detached child owns an outcome
 * the round can no longer see, so the one reader that can still say "this write failed" is the child: it writes this
 * second event, under its own replay key, before it exits non-zero.
 */
export type IssueEventFallback = Readonly<{ kind: (typeof ISSUES_EVENT_KINDS)[number]; text: string }>

/**
 * The replay key, so a re-submit of the same head writes nothing. km keys its replay record by a ref named after the id,
 * one ref segment with no colon (@cto 721b42d7 condition 2), so the id is spelled with dashes.
 */
export function issueEventOperationId(kind: IssueEventEdgeKind, sha: string): string {
  return `yrd-${kind}-${sha}`
}

/** The `source` an edge event carries: the repository as the queue spells it, at the observed 40-hex sha. */
export function issueEventSource(url: string, sha: string): string {
  return `${normalizedRemote(url)}@${sha}`
}

export function submittedIssueEvent(branch: string, head: string, issue: string, url: string) {
  return {
    kind: "submitted" as const,
    issue,
    source: issueEventSource(url, head),
    text: `${branch} submitted at ${head}`,
    opId: issueEventOperationId("submitted", head),
  }
}

export type IssueEventLaunch =
  | Readonly<{ launched: true; log: string; exited?: Promise<number> }>
  | Readonly<{ launched: false; why: string }>
export type IssueEventLauncher = (input: IssueEventLaunchInput, writer?: FlockHandle) => IssueEventLaunch

export type IssueEventLaunchInput = Readonly<{
  readonly kind: IssueEventEdgeKind
  /** The issue exactly as Yrd holds it; the provider resolves it. */
  readonly issue: string
  readonly source: string
  readonly text: string
  readonly submitter?: IssueEventSubmitter
  readonly opId: string
  /** The project whose `issues.yml` declares `event`. */
  readonly projectRoot: string
  /**
   * Where the declaration and its pinned commit are read from, when that is not the project root (hh 38780): Yrd's
   * post-merge names the queue's own clone, which always holds the delivered merge.
   */
  readonly declaration?: Readonly<{ repository: string; commit: string; target: string }>
  readonly cwd: string
  /** Where the queue keeps its log tree; this event's file is `<workdir>/logs/issue-events/<opId>.log`. */
  readonly workdir: string
  readonly env: NodeJS.ProcessEnv
  /**
   * The identity the queue's OWN work writes under (hh #39506). Absent, the child inherits the launcher's git
   * author, so an ahpd process-compose child writes "who wrote this" as the supervising unit. Set from the
   * declaration wherever the queue process writes; a seat's own direct submit leaves it out and keeps the seat's name.
   */
  readonly actor?: string
  /** Written by the child when the primary write fails; omitted, a failure reaches only the log. */
  readonly fallback?: IssueEventFallback
  /** Tests name the argv that re-enters this CLI; production derives it from how this process was started. */
  readonly self?: readonly string[]
  readonly spawn?: (argv: readonly string[], options: Record<string, unknown>) => unknown
}>

/** `declaredAt` is the commit whose issues.yml answered, named on every answer it gave when it is not the event's own. */
export type IssueEventReceipt =
  | Readonly<{ status: "applied" | "absent"; declaredAt?: string }>
  | Readonly<{ status: "held"; reason: string; declaredAt?: string }>
  | Readonly<{ status: "ended"; outcome: IssueEventEndedOutcome; reason: string; declaredAt?: string }>

/** How the provider says a write ended without landing (@cto a375be70). Terminal: never replayed. */
const ISSUE_EVENT_ENDED_OUTCOMES = ["conflict", "withdrawn", "refused"] as const
type IssueEventEndedOutcome = (typeof ISSUE_EVENT_ENDED_OUTCOMES)[number]

/** The window one receipt read covers: the retained event's own time, to the end of its write's attempt budget. */
export type IssueEventReceiptWindow = Readonly<{ since: Date; through: Date }>

export const issueEventReceiptWindow = (
  since: Date,
  budgetMs: number = ISSUE_EVENT_WRITE_TIMEOUT_MS,
): IssueEventReceiptWindow => ({ since, through: new Date(since.getTime() + budgetMs) })

/** How recovery reads one event's receipt: `readIssueEventReceipt`, or a pass's batched answers (hh #42881). */
export type IssueEventReceiptReader = (
  input: Pick<IssueEventLaunchInput, "opId" | "projectRoot" | "declaration" | "cwd" | "env">,
  window: IssueEventReceiptWindow,
  signal?: AbortSignal,
) => Promise<IssueEventReceipt>

/**
 * What a test, or a recovery pass, replaces in recovery: the write's attempt budget, the clock, one pass's budget for
 * reads, and how a receipt is read (a pass that batched its reads answers from them).
 */
export type IssueEventRecoveryClock = Readonly<{
  budgetMs?: number
  now?: () => number
  passBudgetMs?: number
  readReceipt?: IssueEventReceiptReader
}>

/**
 * Read the original operation through its provider. Only an explicit answer for this key can settle or allow replay.
 *
 * hh 41167 (@cto 3f599708, 64e0fb67): the ask carries the window, and an absence counts only when it reaches the
 * `through` that was sent. For this READ alone, a declaration that predates the verb falls back to the current
 * target's: a receipt verb added later can still answer for an event retained before it, and the answer says so.
 */
export async function readIssueEventReceipt(
  input: Pick<IssueEventLaunchInput, "opId" | "projectRoot" | "declaration" | "cwd" | "env">,
  window: IssueEventReceiptWindow,
  signal?: AbortSignal,
  timeoutMs: number = ISSUE_EVENT_EDGE_TIMEOUT_MS,
): Promise<IssueEventReceipt> {
  const held = (reason: string): IssueEventReceipt => ({ status: "held", reason: `${input.opId}: ${reason}` })
  const ask = (declaration: IssueEventLaunchInput["declaration"]) =>
    runIssuesVerb({
      verb: "receipt",
      args: [input.opId, window.since.toISOString(), window.through.toISOString()],
      projectRoot: input.projectRoot,
      cwd: input.cwd,
      env: input.env,
      ...(declaration === undefined
        ? {}
        : {
            declarationRepository: declaration.repository,
            declarationCommit: declaration.commit,
            targetCommit: declaration.target,
          }),
      timeoutMs,
      signal,
    })
  let outcome = await ask(input.declaration)
  let declaredAt: string | undefined
  if (
    !outcome.ok &&
    outcome.code === ISSUES_CODES.unsupported &&
    input.declaration !== undefined &&
    input.declaration.commit !== input.declaration.target
  ) {
    outcome = await ask({ ...input.declaration, commit: input.declaration.target })
    declaredAt = input.declaration.target
  }
  if (!outcome.ok) {
    // Named, so health groups it under its own cause and cure instead of the runner's kill text (hh 41249).
    return held(
      outcome.code === ISSUES_CODES.providerTimedOut
        ? `receipt read timed out after ${timeoutMs / 1000} s (km slow); the next pass asks again: ${outcome.message}`
        : outcome.message,
    )
  }
  return answeredReceipt(input.opId, window, outcome.envelope.result, declaredAt)
}

/** What one provider receipt says about `opId` over `window`; `declaredAt` names the declaration that answered. */
function answeredReceipt(
  opId: string,
  window: IssueEventReceiptWindow,
  result: unknown,
  declaredAt: string | undefined,
): IssueEventReceipt {
  const answered = declaredAt === undefined ? {} : { declaredAt }
  // From here a declaration did answer, so a hold names it too.
  const heldAnswer = (reason: string): IssueEventReceipt => ({
    status: "held",
    reason: `${opId}: ${reason}`,
    ...answered,
  })
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return heldAnswer("expected one receipt object")
  }
  const { status, key, at, asOf, reason, outcome: ended } = result as Record<string, unknown>
  if (key !== opId) return heldAnswer("provider receipt did not match the original event key")
  if (status === "refused" && typeof reason === "string" && reason.trim() !== "") {
    return heldAnswer(`provider refused the receipt: ${reason.slice(0, 300)}`)
  }
  const endedAs = ISSUE_EVENT_ENDED_OUTCOMES.find((name) => name === ended)
  if (status === "ended" && endedAs !== undefined && typeof reason === "string" && reason.trim() !== "") {
    return { status: "ended", outcome: endedAs, reason: reason.slice(0, 300), ...answered }
  }
  if (status === "applied" && asOf === undefined && Number.isFinite(receiptTime(at))) return { status, ...answered }
  const provenThrough = receiptTime(asOf)
  if (
    status === "absent" &&
    at === undefined &&
    Number.isFinite(provenThrough) &&
    provenThrough >= window.through.getTime()
  ) {
    return { status, ...answered }
  }
  return heldAnswer(
    `provider did not establish an applied receipt, or an absence through ${window.through.toISOString()}`,
  )
}

/** One event a recovery pass asks about in its batched read (hh #42881). */
export type IssueEventReceiptAsk = Readonly<{
  input: Parameters<IssueEventReceiptReader>[0]
  window: IssueEventReceiptWindow
}>

/** The memo key of one ask: the same event over the same window is the same question. */
export const issueEventReceiptAskKey = (opId: string, window: IssueEventReceiptWindow): string =>
  `${opId} ${window.since.toISOString()} ${window.through.toISOString()}`

/** The most asks one `receipt-each` child carries: each line is ~110 bytes and one argv element must stay under 128 KiB. */
export const ISSUE_EVENT_RECEIPT_BATCH = 500

/**
 * hh #42881 (@cto 071ffd35): read many events' receipts through `receipt-each`, one child per
 * ISSUE_EVENT_RECEIPT_BATCH asks, through the declaration at the target (as the single read falls back to, hh 41167;
 * an answer for an event declared elsewhere names the target in `declaredAt`). Each answer means exactly what one
 * `receipt` read of that event means. `unsupported` when the target declares no `receipt-each`: the caller keeps
 * its per-event reads. Any other failure is returned by name, with the answers of the batches before it.
 */
export async function readIssueEventReceipts(
  asks: readonly IssueEventReceiptAsk[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Readonly<{ receipts: Map<string, IssueEventReceipt>; unsupported?: true; failure?: string }>> {
  const receipts = new Map<string, IssueEventReceipt>()
  const first = asks[0]
  if (first === undefined) return { receipts }
  for (let at = 0; at < asks.length; at += ISSUE_EVENT_RECEIPT_BATCH) {
    const batch = asks.slice(at, at + ISSUE_EVENT_RECEIPT_BATCH)
    const declaration = first.input.declaration
    const outcome = await runIssuesVerb({
      verb: "receipt-each",
      args: [
        batch
          .map(({ input, window }) => `${input.opId} ${window.since.toISOString()} ${window.through.toISOString()}`)
          .join("\n"),
      ],
      projectRoot: first.input.projectRoot,
      cwd: first.input.cwd,
      env: first.input.env,
      ...(declaration === undefined
        ? {}
        : {
            declarationRepository: declaration.repository,
            declarationCommit: declaration.target,
            targetCommit: declaration.target,
          }),
      timeoutMs,
      signal,
    })
    if (!outcome.ok) {
      if (outcome.code === ISSUES_CODES.unsupported || outcome.code === ISSUES_CODES.declarationMissing) {
        return { receipts, unsupported: true }
      }
      return { receipts, failure: outcome.message }
    }
    const entries = (outcome.envelope.result as { entries: readonly unknown[] }).entries
    for (const [index, { input, window }] of batch.entries()) {
      const declaredAt =
        input.declaration === undefined || input.declaration.commit === input.declaration.target
          ? undefined
          : input.declaration.target
      receipts.set(
        issueEventReceiptAskKey(input.opId, window),
        answeredReceipt(input.opId, window, entries[index], declaredAt),
      )
    }
  }
  return { receipts }
}

function receiptTime(value: unknown): number {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(value) ? Date.parse(value) : Number.NaN
}

/** The detached child owns this descriptor until its write and failure note have both returned. */
export function adoptIssueEventWriter(path: string): FlockHandle {
  const writer = adoptInheritedFlock(path, 3)
  if (writer === null) throw new Error(`issue event writer could not adopt ${path}`)
  return writer
}

export function issueEventEvidencePath(
  input: Pick<IssueEventLaunchInput, "workdir" | "opId">,
  extension: "log" | "lock",
): string {
  return join(input.workdir, "logs", "issue-events", `${input.opId}.${extension}`)
}

/** The same exclusive descriptor fences the receipt observation and the subsequent detached write. */
export async function recoverIssueEvent(
  input: IssueEventLaunchInput,
  observedAt: Date,
  launch: IssueEventLauncher,
  signal?: AbortSignal,
  clock: IssueEventRecoveryClock = {},
): Promise<
  Readonly<
    | { status: "fulfilled"; receiptDeclaredAt?: string }
    | { status: "unavailable" | "failed"; diagnostic: string; receiptDeclaredAt?: string }
    | { status: "ended"; outcome: IssueEventEndedOutcome; note: string; receiptDeclaredAt?: string }
  >
> {
  const writerPath = issueEventEvidencePath(input, "lock")
  const log = issueEventEvidencePath(input, "log")
  const held = (reason: string) => ({
    status: "unavailable" as const,
    diagnostic: `${input.opId}: ${reason}; evidence ${log}`,
  })
  let owned: FlockHandle | null = null
  let custody = `a writer still holds ${writerPath}`
  let lockMissing = false
  try {
    owned = tryAcquireFlock(writerPath, { create: false, noFollow: true })
  } catch (error) {
    lockMissing = (error as NodeJS.ErrnoException).code === "ENOENT"
    custody = lockMissing
      ? `no local writer lock at ${writerPath}; prior writer custody was not recorded here`
      : `writer custody could not be established at ${writerPath}: ${messageOf(error)}`
  }
  const freshWriter = (): Readonly<{ writer: FlockHandle } | { refused: string }> => {
    try {
      const taken = tryAcquireFlock(writerPath, { noFollow: true })
      return taken === null ? { refused: `a writer took ${writerPath} while the receipt was read` } : { writer: taken }
    } catch (error) {
      return {
        refused: `no local writer lock at ${writerPath}, and a fresh one could not be taken: ${messageOf(error)}`,
      }
    }
  }
  using writer = owned
  // No absence can be proven while the original write may still be inside its attempt budget, so nothing is asked
  // before that budget has run out. The event is held and the next recovery asks; waiting here would hold up the
  // live merge events that share this pass.
  // hh #37333 (@cto 49d75c53): the window is the bound the write ran under, the one its child read from the same
  // declaration (event-timeout-ms, else Yrd's default), so an absence is never proven while km may still answer.
  let budgetMs = clock.budgetMs
  if (budgetMs === undefined) {
    const read = await readIssuesDeclaration({
      cwd: input.cwd,
      projectRoot: input.projectRoot,
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.declaration === undefined
        ? {}
        : {
            declarationRepository: input.declaration.repository,
            declarationCommit: input.declaration.commit,
            targetCommit: input.declaration.target,
          }),
    })
    if (!read.ok) return held(`the write's declared bound could not be read: ${read.message}`)
    budgetMs = read.declaration.eventTimeoutMs ?? ISSUE_EVENT_WRITE_TIMEOUT_MS
  }
  const window = issueEventReceiptWindow(observedAt, budgetMs)
  if ((clock.now ?? Date.now)() < window.through.getTime()) {
    return held(
      `not yet provable: the original write's attempt window ends at ${window.through.toISOString()}; ` +
        "the receipt is asked after it, at the next recovery",
    )
  }
  const receipt = await (clock.readReceipt ?? readIssueEventReceipt)(input, window, signal)
  const answered = receipt.declaredAt === undefined ? {} : { receiptDeclaredAt: receipt.declaredAt }
  if (receipt.status === "ended") {
    // hh 41283 (@cto 7e954129): settled, not a fault. The write ended at the provider, so there is nothing to replay
    // and nothing to close; the row is information and never counts as held, in this service or after a restart.
    return {
      status: "ended",
      outcome: receipt.outcome,
      ...answered,
      note: `the ${input.kind} event ${input.opId} for issue ${input.issue} ended as ${receipt.outcome} at the provider; nothing to close: ${receipt.reason}; evidence ${log}`,
    }
  }
  if (receipt.status === "applied") return { status: "fulfilled", ...answered }
  if (receipt.status === "held") {
    const evidence = writer === null ? `${custody}; evidence ${log}` : `evidence ${log}`
    return { status: "unavailable", ...answered, diagnostic: `${receipt.reason}; ${evidence}` }
  }
  // hh 41167: a certified absence whose lock file is gone (retained before locks, or its log dir cleaned) took no
  // custody above and was held on every pass forever. The absence is proven through the end of the write's attempt
  // budget and the replay reuses its operation id, which the provider applies at most once, so a fresh lock may carry
  // it. A lock file that exists and is held stays held: that writer may still be running.
  const taken = writer === null && lockMissing ? freshWriter() : undefined
  if (taken !== undefined && "refused" in taken) return held(taken.refused)
  using fresh = taken?.writer ?? null
  const custodian = writer ?? fresh
  if (custodian === null) return held(custody)
  if (signal?.aborted) return held("startup stopped before redispatch")
  const result = launch(input, custodian)
  const failed = (reason: string) => ({
    status: "failed" as const,
    diagnostic: `${input.opId}: ${reason}; evidence ${log}`,
  })
  if (!result.launched) return failed(result.why)
  try {
    if (result.exited === undefined) return failed(`writer exit status unavailable at ${result.log}`)
    const exitCode = await result.exited
    return exitCode === 0
      ? { status: "fulfilled", ...answered }
      : failed(`detached event writer exited ${exitCode}; see ${result.log}`)
  } catch (error) {
    return failed(`cannot read detached writer exit: ${messageOf(error)}`)
  }
}

/**
 * Start the write and return at once. `launched: false` names why nothing will ever land and is the caller's to report;
 * `launched: true` means the child owns the outcome and writes it, with its own exit status, into `log`.
 */
export function launchIssueEvent(input: IssueEventLaunchInput, priorWriter?: FlockHandle): IssueEventLaunch {
  const logDir = join(input.workdir, "logs", "issue-events")
  const log = issueEventEvidencePath(input, "log")
  const writerPath = issueEventEvidencePath(input, "lock")
  const identity = queueActorEnvironment(input.env, input.actor)
  if ("why" in identity) return { launched: false, why: identity.why }

  let writer: FlockHandle | null
  try {
    writer = priorWriter ?? tryAcquireFlock(writerPath, { noFollow: true })
  } catch (error) {
    return { launched: false, why: `the writer lock ${writerPath} could not be opened: ${messageOf(error)}` }
  }
  if (writer === null) return { launched: false, why: `the writer lock ${writerPath} is held` }
  using _writer = priorWriter === undefined ? writer : undefined
  if (writer.path !== writerPath || !writer.held) {
    return { launched: false, why: `cannot reuse an unheld or different writer lock for ${input.opId}` }
  }

  let descriptor: number
  try {
    mkdirSync(logDir, { recursive: true })
    descriptor = openSync(log, "a")
    // The header is the launch's own evidence: a file that ends here was started and never finished.
    writeSync(
      descriptor,
      `# yrd issues event ${input.kind} ${input.issue} ${input.opId} launched ${new Date().toISOString()}\n`,
    )
  } catch (error) {
    return { launched: false, why: `the log ${log} could not be opened: ${messageOf(error)}` }
  }
  const argv = [
    ...selfInvocation(input.self),
    "issues",
    "event",
    input.issue,
    input.kind,
    input.source,
    input.text,
    "--id",
    input.opId,
    "--project-root",
    input.projectRoot,
    ...(input.submitter === undefined ? [] : ["--submitter", JSON.stringify(input.submitter)]),
    ...(input.fallback === undefined
      ? []
      : ["--on-failure-kind", input.fallback.kind, "--on-failure-text", input.fallback.text]),
    ...(input.declaration === undefined
      ? []
      : [
          "--declaration-repository",
          input.declaration.repository,
          "--declaration-commit",
          input.declaration.commit,
          "--target-commit",
          input.declaration.target,
        ]),
  ]
  const env = { ...identity.env, [ISSUE_EVENT_WRITER_ENV]: writer.path }
  const spawn =
    input.spawn ??
    ((command: readonly string[], options: Record<string, unknown>) => Bun.spawn([...command], options as never))
  let exited: Promise<number> | undefined
  try {
    const executable = resolveExecutable(argv[0] ?? "", env)
    // `detached` and `unref` are the whole point (@cto e72bc1a0): a live Subprocess keeps the parent's event loop
    // alive, so without both the submit would sit here until the write ended — while a detached child also leaves the
    // submit's process group, so a Ctrl-C on the submit does not reach the write it started.
    const started = spawn([executable, ...argv.slice(1)], {
      cwd: input.cwd,
      env,
      stdio: ["ignore", descriptor, descriptor, writer.fd],
      detached: true,
    }) as { unref?: () => void; exited?: Promise<number> }
    exited = started.exited
    started.unref?.()
  } catch (error) {
    closeSync(descriptor)
    return { launched: false, why: `the write could not be started: ${messageOf(error)}` }
  }
  // The child holds its own copy of the descriptor; this process's copy closes now.
  closeSync(descriptor)
  return { launched: true, log, ...(exited === undefined ? {} : { exited }) }
}

/** The environment a queue-process write runs under: the declared actor's git identity, or the inherited one when none is declared. */
export function queueActorEnvironment(
  env: NodeJS.ProcessEnv,
  actor: string | undefined,
): { env: Record<string, string> } | { why: string } {
  const inherited = definedEnv(env)
  return actor === undefined ? { env: inherited } : queueIdentityEnvironment(inherited, actor)
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

/**
 * The queue's own work names the queue (hh #39506). ahpd's process-compose child carries the compose service's
 * GIT_AUTHOR_* (`ahpd-codex-trial-services@main.hh.invalid`), so a queue-written km event reads "who wrote this" as
 * the supervisor. The declared actor replaces the local part of all four git identity names and the domain is kept:
 * it is the habitat's, not the supervisor's, and a launcher that carries no email leaves nothing to take it from —
 * named as the refusal, never papered over with a default.
 */
function queueIdentityEnvironment(
  env: Record<string, string>,
  actor: string,
): { env: Record<string, string> } | { why: string } {
  const inherited = env.GIT_AUTHOR_EMAIL?.trim() ?? ""
  const at = inherited.lastIndexOf("@")
  if (at <= 0 || at === inherited.length - 1) {
    return {
      why: `event-actor ${JSON.stringify(actor)} needs the launcher's GIT_AUTHOR_EMAIL for its habitat domain, and this process carries ${
        inherited === "" ? "none" : JSON.stringify(inherited)
      }; the event was not launched`,
    }
  }
  const email = `${actor}${inherited.slice(at)}`
  return {
    env: {
      ...env,
      GIT_AUTHOR_NAME: actor,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: actor,
      GIT_COMMITTER_EMAIL: email,
      BD_ACTOR: actor,
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
