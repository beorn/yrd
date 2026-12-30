/**
 * Durable queue intents: a local submit and a retire request share one store and lifecycle.
 *
 * A caller that cannot reach the remote — or that must not hold the round's
 * credential — files its INTENT under the queue workdir: the queue, the branch,
 * the head it was filed at, and who asked. The queue's own round reads intents
 * and runs the EXISTING lifecycle on each. The file carries intent and nothing
 * else: it is never a second authority beside the lifecycle that acts on it.
 *
 * Never silently dropped: a consumer stages the file before acting, settles it
 * with the outcome, and a crash leaves it in `.processing`, which the next round
 * restores.
 */

import { createHash, randomUUID } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"

/** The directory keeps its historical name: a service mid-deploy reads the same path. */
export const REQUEST_INTENT_DIRNAME = "withdraw-requests"
/**
 * The file a filed request rewrites so the running queue starts its next round now instead of at its next interval
 * (queue-30s phase 0(a), @cto design 2026-12-06). The loop compares its content with what it saw before the round;
 * any change wakes it. The interval stays as the fallback heartbeat, so a lost wake costs one interval, never a request.
 */
export const QUEUE_WAKE_FILENAME = "wake"

/** Wake the queue. A failed write is tried twice more, then thrown. The body stays one nonce across the tries. */
export function wakeQueue(workdir: string): void {
  mkdirSync(workdir, { recursive: true, mode: 0o700 })
  const body = `${new Date().toISOString()} ${String(process.pid)} ${randomUUID()}\n`
  let last: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      atomicWriteFileSync(join(workdir, QUEUE_WAKE_FILENAME), body)
      return
    } catch (cause) {
      last = cause
    }
  }
  throw last instanceof Error ? last : new Error(String(last))
}

/** The wake file's content now, or undefined while no request has ever woken this queue. Any other read error throws. */
export function queueWakeMark(workdir: string): string | undefined {
  try {
    return readFileSync(join(workdir, QUEUE_WAKE_FILENAME), "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw cause
  }
}
/**
 * Retire requests live in their OWN directory (hh 41081): a queue service still running a Yrd that predates them
 * reads every file in withdraw-requests/ and refuses an intent kind it does not know, which would stall its round.
 * Here an older service never sees one; the request stands, readable as "requested", until a service that knows it runs.
 */
export const RETIRE_INTENT_DIRNAME = "retire-requests"

/** A local request, not admission: only the queue imports and publishes its exact Git objects. */
export type SubmitIntent = Readonly<{
  intent: "submit"
  queue: string
  branch: string
  head: string
  authorPath: string
  submitter: string
  issue?: string
  review?: string
  uid: number
  at: string
}>

/**
 * A local request to retire an ended change's origin branch at its exact tip (hh 41081, @cto 26ed4b36, 4286f8d5): the
 * queue service runs the one `drop --retire` path under its own credential, with the requester as By:, and today's
 * custody rules unchanged. `head` is the tip to retire, never guessed.
 */
export type RetireIntent = Readonly<{
  intent: "retire"
  queue: string
  branch: string
  head: string
  requester: string
  uid: number
  at: string
  reason: string
  issue?: string
  supersededBy?: string
}>

export type QueueIntent = SubmitIntent | RetireIntent

/** What a retire request settles as; each names who asked. */
export type RetireOutcome =
  | Readonly<{ kind: "retired"; head: string; requester: string; at: string }>
  | Readonly<{ kind: "refused"; reason: string; requester: string; at: string }>
  | Readonly<{ kind: "moved"; intentHead: string; remoteHead: string; requester: string; at: string }>
  | Readonly<{ kind: "absent"; requester: string; at: string }>

export type SubmitOutcome =
  | Readonly<{ kind: "submitted"; head: string; at: string }>
  | Readonly<{ kind: "refused"; reason: string; at: string }>

/** Where a consumer keeps the settled receipt for one intent file: never consumed again. */
export function settledQueueIntentFile(file: string): string {
  const directory = basename(dirname(file)) === ".processing" ? dirname(dirname(file)) : dirname(file)
  return join(directory, ".settled", basename(file))
}

export type StoredRetireIntent = RetireIntent & Readonly<{ outcome?: RetireOutcome }>
export type StoredQueueIntent = (SubmitIntent & Readonly<{ outcome?: SubmitOutcome }>) | StoredRetireIntent

/** A different intent already stands in this slot. Nothing was written; the standing file is named. */
export class QueueIntentConflictError extends Error {
  constructor(
    readonly file: string,
    readonly standing: StoredQueueIntent,
    message: string,
  ) {
    super(message)
    this.name = "QueueIntentConflictError"
  }
}

export function requestIntentDirectory(workdir: string): string {
  return join(workdir, "state", "yrd", REQUEST_INTENT_DIRNAME)
}

/** The branch's own basename plus a digest of queue and branch, so no raw branch becomes a path. */
export function requestIntentFile(workdir: string, queue: string, branch: string): string {
  const digest = createHash("sha256").update(`${queue}\0${branch}`).digest("hex").slice(0, 8)
  return join(requestIntentDirectory(workdir), `${basename(branch)}-${digest}.json`)
}

export function retireIntentDirectory(workdir: string): string {
  return join(workdir, "state", "yrd", RETIRE_INTENT_DIRNAME)
}

export function retireIntentFile(workdir: string, queue: string, branch: string): string {
  return join(retireIntentDirectory(workdir), basename(requestIntentFile(workdir, queue, branch)))
}

export function submitIntentFile(workdir: string, queue: string, branch: string): string {
  const request = requestIntentFile(workdir, queue, branch)
  return join(dirname(request), `submit-${basename(request)}`)
}

/**
 * The submit request a `yrd submit` printed as `request <id>`, wherever it now stands: waiting, staged, or settled.
 * `undefined` when `id` names no submit request (hh 43062: merge was handed an id and suggested a command that failed).
 */
export function submitIntentById(workdir: string, id: string): StoredQueueIntent | undefined {
  if (!/^submit-[A-Za-z0-9._-]+$/u.test(id)) return undefined
  const file = join(requestIntentDirectory(workdir), `${id}.json`)
  for (const place of [file, join(dirname(file), ".processing", basename(file)), settledQueueIntentFile(file)]) {
    const intent = readQueueIntent(place)
    if (intent?.intent === "submit") return intent
  }
  return undefined
}

export function queueIntentFile(workdir: string, intent: QueueIntent): string {
  return intent.intent === "retire"
    ? retireIntentFile(workdir, intent.queue, intent.branch)
    : submitIntentFile(workdir, intent.queue, intent.branch)
}

/**
 * Write the intent, or match the one that already stands.
 *
 * Idempotent for a re-file of the same queue, branch and head: the FIRST
 * requester and time survive, because the intent is a request and re-filing
 * changes nothing. A different head or reason is a conflict, never overwritten.
 * A file written by another uid is refused by name: silent overwrite would hide
 * a foreign writer (NO SILENT ERRORS).
 */
export function writeQueueIntent(
  workdir: string,
  intent: QueueIntent,
): Readonly<{ file: string; alreadyStood: boolean }> {
  const file = queueIntentFile(workdir, intent)
  validateQueueIntent(intent, file)
  const standing = readQueueIntent(file)
  if (standing !== undefined) {
    if (standing.uid !== intent.uid) {
      throw new Error(
        `${intent.intent} intent ${file} was written by uid ${standing.uid}, not this caller's ${intent.uid}; ` +
          `refusing to reuse a file this process does not own; inspect it before retrying`,
      )
    }
    if (
      standing.intent !== intent.intent ||
      standing.queue !== intent.queue ||
      standing.branch !== intent.branch ||
      standing.head !== intent.head ||
      (standing.intent === "retire" &&
        intent.intent === "retire" &&
        (standing.reason !== intent.reason ||
          standing.issue !== intent.issue ||
          standing.supersededBy !== intent.supersededBy)) ||
      (standing.intent === "submit" &&
        intent.intent === "submit" &&
        (standing.authorPath !== intent.authorPath ||
          standing.submitter !== intent.submitter ||
          standing.issue !== intent.issue ||
          standing.review !== intent.review))
    ) {
      throw new QueueIntentConflictError(
        file,
        standing,
        `a ${standing.intent} intent for ${standing.branch} on ${standing.queue} already stands at ${file} ` +
          `(${standing.at}); it asks for head ${standing.head ?? "(any)"}, ` +
          `this request asks for ${intent.head ?? "(any)"} with different request details; ` +
          `resolve the standing intent before filing another`,
      )
    }
    return { file, alreadyStood: true }
  }
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    atomicWriteFileSync(file, `${JSON.stringify(intent, null, 2)}\n`)
  } catch (cause) {
    throw new Error(
      `${intent.intent} intent for ${intent.branch} on ${intent.queue} could not be written to ${file}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}; no request was recorded; ` +
        `make ${dirname(file)} writable to file the intent`,
      { cause },
    )
  }
  return { file, alreadyStood: false }
}

function validateQueueIntent(value: unknown, file: string): asserts value is StoredQueueIntent {
  if (typeof value !== "object" || value === null) {
    throw new Error(`queue intent ${file} is not an object; inspect it before retrying`)
  }
  const row = value as Record<string, unknown>
  if (
    (row.intent !== "submit" && row.intent !== "retire") ||
    typeof row.queue !== "string" ||
    row.queue.length === 0 ||
    typeof row.branch !== "string" ||
    row.branch.length === 0
  ) {
    throw new Error(`queue intent ${file} is missing intent/queue/branch; inspect it before retrying`)
  }
  if (!Number.isInteger(row.uid) || typeof row.at !== "string") {
    throw new Error(`queue intent ${file} is missing uid/at; inspect it before retrying`)
  }
  if (row.intent === "retire") {
    if (typeof row.head !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(row.head)) {
      throw new Error(`retire intent ${file} needs the full tip to retire; inspect it before retrying`)
    }
    if (
      typeof row.requester !== "string" ||
      row.requester.trim().length === 0 ||
      typeof row.reason !== "string" ||
      row.reason.trim().length === 0 ||
      (row.issue !== undefined && typeof row.issue !== "string") ||
      (row.supersededBy !== undefined && typeof row.supersededBy !== "string")
    ) {
      throw new Error(
        `retire intent ${file} has invalid requester/reason/issue/supersededBy; inspect it before retrying`,
      )
    }
  } else {
    if (typeof row.head !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(row.head)) {
      throw new Error(`submit intent ${file} needs a full commit SHA; inspect it before retrying`)
    }
    if (typeof row.authorPath !== "string" || !isAbsolute(row.authorPath)) {
      throw new Error(`submit intent ${file} needs an absolute local author path; inspect it before retrying`)
    }
    if (
      typeof row.submitter !== "string" ||
      row.submitter.trim().length === 0 ||
      (row.issue !== undefined && typeof row.issue !== "string") ||
      (row.review !== undefined && typeof row.review !== "string")
    ) {
      throw new Error(`submit intent ${file} has invalid submitter/issue/review; inspect it before retrying`)
    }
  }
}

/** Read one intent file. A malformed file is refused loudly; an absent one is `undefined`. */
export function readQueueIntent(file: string): StoredQueueIntent | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new Error(`queue intent ${file} could not be read: ${String(cause)}`, { cause })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(`queue intent ${file} is not JSON: ${String(cause)}; inspect it before retrying`, { cause })
  }
  validateQueueIntent(parsed, file)
  return parsed
}

/**
 * A withdraw request filed by a yrd older than 43911, whose CLI still wrote `{intent: "withdraw"}` into this same
 * directory (@cto post-merge review 2026-12-11, c349dd247b41). The queue-controls drop took the intent kind away, so
 * `validateQueueIntent` sets the file aside as a dropped SUBMIT and the change it meant to stop still merges. The file
 * is readable and means what it says: a round applies it once through the direct withdraw path and settles it.
 */
export type LegacyWithdrawIntent = Readonly<{
  intent: "withdraw"
  queue: string
  branch: string
  head?: string
  requester: string
  uid: number
  at: string
  reason?: string
  /** Rounds this request has stood through a temporary refusal; the consumer bounds the retries with it. */
  attempts?: number
  /** The last temporary refusal that deferred it, kept beside the request so an operator can read why it waits. */
  deferral?: Readonly<{ at: string; reason: string }>
}>

/** What a legacy withdraw request settles as; each names who asked. */
export type WithdrawOutcome =
  | Readonly<{ kind: "withdrawn"; head: string; requester: string; at: string }>
  | Readonly<{ kind: "refused"; reason: string; requester: string; at: string }>
  | Readonly<{ kind: "absent"; requester: string; at: string }>

export type StoredLegacyWithdrawIntent = LegacyWithdrawIntent & Readonly<{ outcome?: WithdrawOutcome }>

/** A file that declares `intent: "withdraw"` and cannot be acted on; quarantined under its own kind, named. */
export class LegacyWithdrawShapeError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    super(message)
    this.name = "LegacyWithdrawShapeError"
  }
}

/**
 * Read a file as a legacy withdraw request: `undefined` when it is anything else (another intent kind, not JSON, or
 * absent), so the caller falls through to `readQueueIntent`'s own verdict. A file that says it IS a withdraw but
 * cannot name its queue or branch throws `LegacyWithdrawShapeError`, so it is set aside as a withdraw, never as a
 * dropped submit.
 */
export function readLegacyWithdrawIntent(file: string): StoredLegacyWithdrawIntent | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new Error(`queue intent ${file} could not be read: ${String(cause)}`, { cause })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // silent-fallback-allow: not JSON is not a withdraw request; readQueueIntent names that refusal.
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const row = parsed as Record<string, unknown>
  if (row.intent !== "withdraw") return undefined
  if (
    typeof row.queue !== "string" ||
    row.queue.length === 0 ||
    typeof row.branch !== "string" ||
    row.branch.length === 0 ||
    !Number.isInteger(row.uid) ||
    typeof row.at !== "string" ||
    typeof row.requester !== "string" ||
    row.requester.trim().length === 0 ||
    (row.head !== undefined && typeof row.head !== "string") ||
    (row.reason !== undefined && typeof row.reason !== "string") ||
    (row.attempts !== undefined && (!Number.isInteger(row.attempts) || (row.attempts as number) < 0)) ||
    (row.deferral !== undefined &&
      (typeof row.deferral !== "object" ||
        row.deferral === null ||
        typeof (row.deferral as Record<string, unknown>).at !== "string" ||
        typeof (row.deferral as Record<string, unknown>).reason !== "string"))
  ) {
    throw new LegacyWithdrawShapeError(
      file,
      `withdraw request ${file} is missing queue/branch/requester/uid/at; file it again with \`yrd queue withdraw <branch>\``,
    )
  }
  return parsed as StoredLegacyWithdrawIntent
}

/**
 * Every legacy withdraw request a round can still act on, standing or left staged in `.processing` by a dead round
 * (the same recovery every other intent gets). A shape error is skipped here: `quarantineUnreadableIntents` sets it
 * aside next to its reason, and a round that cannot read it must not guess.
 */
export function listLegacyWithdrawIntents(
  workdir: string,
): readonly Readonly<{ file: string; intent: StoredLegacyWithdrawIntent }>[] {
  const root = requestIntentDirectory(workdir)
  const rows: { file: string; intent: StoredLegacyWithdrawIntent }[] = []
  for (const directory of [root, join(root, ".processing")]) {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue
      throw new Error(`request intent directory ${directory} could not be read: ${String(cause)}`, { cause })
    }
    for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
      const file = join(directory, name)
      let intent: StoredLegacyWithdrawIntent | undefined
      try {
        intent = readLegacyWithdrawIntent(file)
      } catch (error) {
        if (error instanceof LegacyWithdrawShapeError) continue
        throw error
      }
      if (intent !== undefined) rows.push({ file, intent })
    }
  }
  return rows
}

/** Settle a legacy withdraw request like any other intent: kept under `.settled/`, never consumed again. */
export function settleLegacyWithdrawIntent(staged: string, outcome: WithdrawOutcome): string {
  const settled = settledQueueIntentFile(staged)
  try {
    mkdirSync(dirname(settled), { recursive: true, mode: 0o700 })
    const intent = readLegacyWithdrawIntent(staged)
    if (intent === undefined) {
      throw new Error(`staged withdraw request ${staged} disappeared before it could be settled`)
    }
    keepEarlierReceipt(settled)
    atomicWriteFileSync(settled, `${JSON.stringify({ ...intent, outcome }, null, 2)}\n`)
    unlinkSync(staged)
  } catch (cause) {
    throw new Error(`withdraw request ${staged} could not be settled at ${settled}: ${String(cause)}`, { cause })
  }
  return settled
}

/** How many rounds a deferred legacy withdraw request may stand before it settles as a final refusal. */
export const WITHDRAW_INTENT_MAX_ATTEMPTS = 3

/**
 * #44393 (@cto post-merge review of 8e3b8aa, 2026-12-11): withdraw() refused for a state the next round can find
 * different — a landing in progress, a branch ref the queue has not caught up with, or a failed remote read. Put the
 * request back in its standing slot with the attempt and the last deferral recorded, so the next round retries it and
 * the consumer can bound the retries. A newer request occupying the slot wins: this one settles `refused` by name
 * instead of overwriting it.
 */
export function deferLegacyWithdrawIntent(
  staged: string,
  deferral: Readonly<{ at: string; reason: string }>,
): Readonly<{ file: string; attempts: number; standing: boolean }> {
  const intent = readLegacyWithdrawIntent(staged)
  if (intent === undefined) throw new Error(`staged withdraw request ${staged} disappeared before it could be deferred`)
  const attempts = (intent.attempts ?? 0) + 1
  const directory = basename(dirname(staged)) === ".processing" ? dirname(dirname(staged)) : dirname(staged)
  const standing = join(directory, basename(staged))
  try {
    atomicWriteFileSync(staged, `${JSON.stringify({ ...intent, attempts, deferral }, null, 2)}\n`)
    if (unstageQueueIntent(staged, standing)) return { file: standing, attempts, standing: true }
  } catch (cause) {
    throw new Error(`withdraw request ${staged} could not be left standing: ${String(cause)}`, { cause })
  }
  settleLegacyWithdrawIntent(staged, {
    kind: "refused",
    reason: `a newer request stands at ${standing}; this deferred one could not be retried`,
    requester: intent.requester,
    at: deferral.at,
  })
  return { file: settledQueueIntentFile(staged), attempts, standing: false }
}

/** The request files of one directory, in a stable order; one that nobody made yet holds none. */
function intentFilesIn(what: string, directory: string): readonly string[] {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new Error(`${what} directory ${directory} could not be read: ${String(cause)}`, { cause })
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(directory, name))
}

/** Every standing intent, in a stable order, ignoring the consumer's own `.processing` staging. */
export function listQueueIntents(workdir: string): readonly string[] {
  return intentFilesIn("request intent", requestIntentDirectory(workdir))
}

/**
 * Every standing intent in the order it was requested (hh 41030, @cto 1ec38cb8): by the time each request records,
 * then by file name only between two requests of the same instant. A file name is a branch, never a place in line, so
 * intake that admits requests reads them through this, not `listQueueIntents`. A time that does not parse is refused.
 */
export function listQueueIntentsInRequestOrder(workdir: string): readonly string[] {
  const timed: { file: string; ms: number }[] = []
  for (const file of listQueueIntents(workdir)) {
    // #44393: a legacy withdraw request is consumed by its own intake and can stand across rounds when a temporary
    // refusal defers it; it is not a submit or retire intent, and this reader must not fail on its shape.
    try {
      if (readLegacyWithdrawIntent(file) !== undefined) continue
    } catch (error) {
      if (!(error instanceof LegacyWithdrawShapeError)) throw error
      continue
    }
    const intent = readQueueIntent(file)
    if (intent === undefined) continue
    const ms = Date.parse(intent.at)
    if (Number.isNaN(ms)) {
      throw new Error(
        `queue intent ${file} records no readable request time (at: ${intent.at}); inspect it before retrying`,
      )
    }
    timed.push({ file, ms })
  }
  return timed.sort((a, b) => a.ms - b.ms || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)).map((row) => row.file)
}

/** Every standing retire request, in a stable order (its own directory: see RETIRE_INTENT_DIRNAME). */
export function listRetireIntents(workdir: string): readonly string[] {
  return listJson(retireIntentDirectory(workdir))
}

/** Retire requests a crashed consumer left staged; the next round restores them. */
export function listStagedRetireIntents(workdir: string): readonly string[] {
  return listJson(join(retireIntentDirectory(workdir), ".processing"))
}

function listJson(directory: string): readonly string[] {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new Error(`queue intent directory ${directory} could not be read: ${String(cause)}`, { cause })
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(directory, name))
}

/** One branch's retire request on this host, standing or settled: `yrd queue show` reads it (hh 41081). */
export type RetireRequestReading = Readonly<{
  id: string
  file: string
  requester: string
  requestedAt: string
  head: string
  outcome?: RetireOutcome
}>

export function retireRequestFor(workdir: string, queue: string, branch: string): RetireRequestReading | undefined {
  const file = retireIntentFile(workdir, queue, branch)
  const name = basename(file)
  for (const candidate of [file, join(dirname(file), ".processing", name), join(dirname(file), ".settled", name)]) {
    const intent = readQueueIntent(candidate)
    if (intent?.intent !== "retire" || intent.queue !== queue || intent.branch !== branch) continue
    return {
      id: `retire-${basename(name, ".json")}`,
      file: candidate,
      requester: intent.requester,
      requestedAt: intent.at,
      head: intent.head,
      ...(intent.outcome === undefined ? {} : { outcome: intent.outcome }),
    }
  }
  return undefined
}

/** One branch's local submit request on this host, standing or settled: `yrd queue show` and `yrd ls` read it (hh 42589). */
export type SubmitRequestReading = Readonly<{
  id: string
  file: string
  submitter: string
  requestedAt: string
  head: string
  outcome?: SubmitOutcome
}>

/**
 * The submit request for one branch on this host: standing or being imported (no outcome yet), else the settled one.
 * Between `yrd submit` and the round that imports it, the request is the only record: without this read, `queue show`
 * said "no change" and `ls` listed it nowhere, so a queued submit read as a silent drop (@chief 5b8feaf4).
 */
export function submitRequestFor(workdir: string, queue: string, branch: string): SubmitRequestReading | undefined {
  const file = submitIntentFile(workdir, queue, branch)
  const name = basename(file)
  for (const candidate of [file, join(dirname(file), ".processing", name), join(dirname(file), ".settled", name)]) {
    const intent = readQueueIntent(candidate)
    if (intent?.intent !== "submit" || intent.queue !== queue || intent.branch !== branch) continue
    return submitRequestReading(candidate)
  }
  return undefined
}

export function withdrawnMarkFile(workdir: string, queue: string, branch: string): string {
  return join(dirname(requestIntentDirectory(workdir)), "withdrawn", basename(requestIntentFile(workdir, queue, branch)))
}

export function markWithdrawn(workdir: string, queue: string, branch: string, head: string, at: string): void {
  const file = withdrawnMarkFile(workdir, queue, branch)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  atomicWriteFileSync(file, `${JSON.stringify({ head, at })}\n`)
}

export function withdrawnSince(workdir: string, queue: string, branch: string, head: string, since: number): boolean {
  let text: string
  try {
    text = readFileSync(withdrawnMarkFile(workdir, queue, branch), "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false
    throw cause
  }
  const mark = JSON.parse(text) as { head?: unknown; at?: unknown }
  return mark.head === head && typeof mark.at === "string" && Date.parse(mark.at) >= since
}

export function settleWaitingSubmit(
  workdir: string,
  queue: string,
  branch: string,
  reason: string,
  at: string,
): string | undefined {
  const file = submitIntentFile(workdir, queue, branch)
  const intent = readQueueIntent(file)
  if (intent?.intent !== "submit" || intent.queue !== queue || intent.branch !== branch) return undefined
  let staged: string
  try {
    staged = stageQueueIntent(file)
  } catch (cause) {
    if (!existsSync(file)) return undefined
    throw cause
  }
  settleQueueIntent(staged, { kind: "refused", reason, at })
  return basename(file, ".json")
}

function submitRequestReading(file: string): SubmitRequestReading | undefined {
  const intent = readQueueIntent(file)
  if (intent?.intent !== "submit") return undefined
  return {
    id: basename(file, ".json"),
    file,
    submitter: intent.submitter,
    requestedAt: intent.at,
    head: intent.head,
    ...(intent.outcome === undefined ? {} : { outcome: intent.outcome }),
  }
}

/**
 * Where a round sets aside a request file it cannot parse (hh 42589 follow-up, @cto 8f87813f): one corrupt file must
 * not stop every round on the host. Every writer publishes by atomic rename (`atomicWriteFileSync`, whose temp names
 * start with a dot and never end in .json, so no listing sees them), so an unparseable file at a final name is corrupt,
 * never half-written. Nothing is deleted: the file moves here beside `<name>.reason`, and `yrd ls` and the health
 * document name it until someone removes it.
 */
export const UNREADABLE_INTENT_DIRNAME = ".unreadable"

/**
 * What a set-aside request was, from its directory and file name only, never its unparseable contents
 * (@cto a44f5c7d): the retire directory holds retires; everything in the shared directory is a submit.
 */
export type QuarantinedRequestKind = "submit" | "retire" | "withdraw"

/** One set-aside request: where it is now, where it stood, why it could not be read, and what identifies its writer. */
export interface QuarantinedRequest {
  readonly file: string
  readonly from: string
  readonly kind: QuarantinedRequestKind
  readonly reason: string
  readonly at: string
  readonly mtime: string
  readonly size: number
}

/** The reason a request file cannot be consumed, or undefined when it reads (or vanished). */
function unreadableReason(file: string): string | undefined {
  // A withdraw request filed by an older yrd is READABLE: a round applies it (listLegacyWithdrawIntents), so setting
  // it aside here would turn it into the very dropped request this path exists to prevent.
  try {
    if (readLegacyWithdrawIntent(file) !== undefined) return undefined
  } catch (error) {
    if (error instanceof LegacyWithdrawShapeError) return error.message
    throw error
  }
  try {
    const intent = readQueueIntent(file)
    if (intent !== undefined && Number.isNaN(Date.parse(intent.at))) {
      return `queue intent ${file} records no readable request time (at: ${intent.at})`
    }
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Set aside every unparseable request in the submit and retire directories and their `.processing`
 * staging, before any consumer reads them. Runs under the round lock, at the start of each round. Returns what it
 * moved; a move that fails throws, as any round write does.
 */
export function quarantineUnreadableIntents(workdir: string, now: Date = new Date()): readonly QuarantinedRequest[] {
  const moved: QuarantinedRequest[] = []
  for (const root of [requestIntentDirectory(workdir), retireIntentDirectory(workdir)]) {
    for (const file of [...listJson(root), ...listJson(join(root, ".processing"))]) {
      const reason = unreadableReason(file)
      if (reason === undefined) continue
      const stat = statSync(file)
      const directory = join(root, UNREADABLE_INTENT_DIRNAME)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      let target = join(directory, basename(file))
      if (existsSync(target)) target = join(directory, `${basename(file, ".json")}-${String(now.getTime())}.json`)
      const row: QuarantinedRequest = {
        file: target,
        from: file,
        kind: quarantinedKind(workdir, file),
        reason,
        at: now.toISOString(),
        mtime: stat.mtime.toISOString(),
        size: stat.size,
      }
      atomicWriteFileSync(`${target}.reason`, `${JSON.stringify(row, null, 2)}\n`)
      renameSync(file, target)
      moved.push(row)
    }
  }
  return moved
}

/** Every request a round has set aside and nobody has removed yet, read from the `.reason` files. */
export function listQuarantinedRequests(workdir: string): readonly QuarantinedRequest[] {
  const rows: QuarantinedRequest[] = []
  for (const root of [requestIntentDirectory(workdir), retireIntentDirectory(workdir)]) {
    const directory = join(root, UNREADABLE_INTENT_DIRNAME)
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue
      throw new Error(`set-aside request directory ${directory} could not be read: ${String(cause)}`, { cause })
    }
    for (const name of names.filter((entry) => entry.endsWith(".json.reason")).sort()) {
      const reasonFile = join(directory, name)
      const file = reasonFile.slice(0, -".reason".length)
      // A removed request is resolved even if its .reason stays behind.
      if (!existsSync(file)) continue
      try {
        rows.push(JSON.parse(readFileSync(reasonFile, "utf8")) as QuarantinedRequest)
      } catch (error) {
        rows.push({
          file,
          from: file,
          kind: quarantinedKind(workdir, join(root, basename(file))),
          reason: `its reason file ${reasonFile} is unreadable: ${String(error)}`,
          at: "",
          mtime: "",
          size: 0,
        })
      }
    }
  }
  return rows
}

function quarantinedKind(workdir: string, from: string): QuarantinedRequestKind {
  const root = basename(dirname(from)) === ".processing" ? dirname(dirname(from)) : dirname(from)
  if (root === retireIntentDirectory(workdir)) return "retire"
  try {
    if (readLegacyWithdrawIntent(from) !== undefined) return "withdraw"
  } catch (error) {
    if (error instanceof LegacyWithdrawShapeError) return "withdraw"
    throw error
  }
  return "submit"
}

/** What a set-aside request means for its branch, for the ls row and the health document. */
export function quarantinedRequestEffect(row: QuarantinedRequest): string {
  if (row.kind === "withdraw") {
    return `no hold was filed: a withdraw request from an older yrd was not honoured; file it again with \`yrd queue withdraw <branch>\``
  }
  return `no hold: that branch's ${row.kind} was dropped; its submitter files it again`
}

/** A local request file `yrd ls` could not read: listed as its own row, never skipped (hh 42589 follow-up, @cto). */
export interface UnreadableQueueRequest {
  readonly file: string
  readonly reason: string
}

export interface StandingSubmitRequests {
  readonly requested: readonly (SubmitRequestReading & { branch: string })[]
  /** Any request file, of any kind, that does not parse: it may be this queue's, so it is never dropped. */
  readonly unreadable: readonly UnreadableQueueRequest[]
}

/**
 * Every submit request standing or being imported for `queue`, in request order: `yrd ls` names them (hh 42589).
 * One corrupt or half-written file must not hide the rest or fail the listing, so it becomes an `unreadable` row
 * naming the file and the parse error. A file consumed between listing and reading (ENOENT) is simply gone.
 * With `since`, also what became of each request settled after it, unless a new one stands for the same branch.
 */
export function standingSubmitRequests(workdir: string, queue: string, since?: Date): StandingSubmitRequests {
  const timed: { row: SubmitRequestReading & { branch: string }; ms: number; staged: boolean }[] = []
  const unreadable: UnreadableQueueRequest[] = []
  // A request moves on while it is looked for, so the next directory is listed only after this one is read.
  function* files() {
    for (const file of listQueueIntents(workdir)) yield { file, staged: false }
    for (const file of listStagedQueueIntents(workdir)) yield { file, staged: true }
    if (since === undefined) return
    for (const file of intentFilesIn("settled request", join(requestIntentDirectory(workdir), ".settled"))) {
      const written = statSync(file, { throwIfNoEntry: false })?.mtimeMs
      if (written !== undefined && written > since.getTime()) yield { file, staged: true }
    }
  }
  for (const { file, staged } of files()) {
    let intent: StoredQueueIntent | undefined
    try {
      intent = readQueueIntent(file)
    } catch (error) {
      // A withdraw request filed by an older yrd is not a submit and does not parse as one; a round applies it
      // (listLegacyWithdrawIntents) and settles it under `.settled/`, so it is not an unreadable SUBMIT here.
      try {
        if (readLegacyWithdrawIntent(file) !== undefined) continue
      } catch (shape) {
        if (!(shape instanceof LegacyWithdrawShapeError)) throw shape
      }
      unreadable.push({ file, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (intent === undefined || intent.intent !== "submit" || intent.queue !== queue) continue
    const { branch, at, outcome } = intent
    if (timed.some(({ row }) => row.branch === branch && (outcome !== undefined || row.requestedAt === at))) continue
    const ms = Date.parse(intent.at)
    if (Number.isNaN(ms)) {
      unreadable.push({ file, reason: `queue intent ${file} records no readable request time (at: ${intent.at})` })
      continue
    }
    const reading = submitRequestReading(file)
    if (reading === undefined) continue
    timed.push({ row: { ...reading, branch: intent.branch }, ms, staged })
  }
  // Standing requests in request order first, then the ones a round has staged, as before.
  timed.sort((left, right) => Number(left.staged) - Number(right.staged) || left.ms - right.ms)
  return { requested: timed.map((entry) => entry.row), unreadable }
}

/** The one line `yrd queue show` prints for a local submit request. */
export function submitRequestLine(reading: SubmitRequestReading): string {
  const id = `(request ${reading.id})`
  const outcome = reading.outcome
  if (outcome === undefined) {
    const next =
      basename(dirname(reading.file)) === ".processing"
        ? "the queue is importing it now"
        : "the queue's next round imports it"
    return `submit requested at ${reading.requestedAt} by ${reading.submitter} for ${reading.head} ${id}; ${next}`
  }
  switch (outcome.kind) {
    case "submitted":
      return `submitted at ${outcome.at} by the queue service for ${reading.submitter}, head ${outcome.head} ${id}`
    case "refused":
      return `submit refused at ${outcome.at}: ${outcome.reason}; nothing was queued ${id}`
  }
}

/**
 * Whether a submit request is newer than the branch's latest change, so it and not the change says where the branch
 * stands: it waits, it was refused and nothing was submitted since, or the change that holds it isn't in this copy yet.
 * An older commit that merges after the refusal doesn't undo it. The queue writes nothing for a head that already waits
 * in it, so that change can be older than the request. A notice after a change's end says nothing new about it: only
 * its opening and its end count. A branch dropped after its change ended records that drop alone, and a history nobody
 * can read records no time at all.
 */
export function submitRequestIsNewer(
  reading: SubmitRequestReading,
  change: Readonly<{ head: string; since?: Date; endedAt?: Date }> | undefined,
): boolean {
  const outcome = reading.outcome
  if (outcome === undefined || change === undefined) return true
  const ended = change.endedAt?.getTime()
  const opened = change.since?.getTime() ?? ended
  if (outcome.kind === "refused") return opened === undefined || opened <= Date.parse(outcome.at)
  if (opened === undefined || Math.max(opened, ended ?? opened) > Date.parse(outcome.at)) return false
  if (outcome.head !== change.head) return true
  return ended !== undefined && opened < Date.parse(reading.requestedAt)
}

/** The one line `yrd queue show` prints for a local retire request. */
export function retireRequestLine(reading: RetireRequestReading): string {
  const id = `(request ${reading.id})`
  const outcome = reading.outcome
  if (outcome === undefined) {
    return `retire requested at ${reading.requestedAt} by ${reading.requester} for tip ${reading.head} ${id}; the queue's next round runs it`
  }
  switch (outcome.kind) {
    case "retired":
      return `retired at ${outcome.at} by the queue service for ${outcome.requester}, tip ${outcome.head} ${id}`
    case "refused":
      return `retire refused: ${outcome.reason} (asked by ${outcome.requester} at ${outcome.at}) ${id}`
    case "moved":
      return `retire request settled at ${outcome.at}: it named tip ${outcome.intentHead}, and the branch is at ${outcome.remoteHead}; nothing was removed (asked by ${outcome.requester}) ${id}`
    case "absent":
      return `retire request settled at ${outcome.at}: the branch was already gone (asked by ${outcome.requester}) ${id}`
  }
}

/**
 * Move one intent aside before it is acted on, so two consumers cannot both
 * act on it and a crash mid-request leaves the file in a named place. Returns
 * the staged path.
 */
export function stageQueueIntent(file: string): string {
  const staged = join(dirname(file), ".processing", basename(file))
  try {
    mkdirSync(dirname(staged), { recursive: true, mode: 0o700 })
    renameSync(file, staged)
  } catch (cause) {
    throw new Error(`queue intent ${file} could not be staged at ${staged}: ${String(cause)}`, { cause })
  }
  return staged
}

/** Every intent a dead round left staged, in a stable order: nothing stages silently. */
export function listStagedQueueIntents(workdir: string): readonly string[] {
  return intentFilesIn("staged request intent", join(requestIntentDirectory(workdir), ".processing"))
}

/** Move a staged intent back to its own name; false when a newer intent already occupies the slot. */
export function unstageQueueIntent(staged: string, file: string): boolean {
  try {
    linkSync(staged, file)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return false
    throw new Error(`staged queue intent ${staged} could not be restored to ${file}: ${String(cause)}`, { cause })
  }
  unlinkSync(staged)
  return true
}

/**
 * Put a request that a dead round left staged back in its slot. A newer request may stand there by now: it wins, and
 * the older one settles `refused`, naming it (#48754). Returns that receipt, or undefined when the request is back.
 */
export function restoreQueueIntent(staged: string, file: string, at: string): string | undefined {
  if (unstageQueueIntent(staged, file)) return undefined
  const intent = readQueueIntent(staged)
  const reason = `replaced by the newer request at ${file}: the round that had taken this one ended before it was done`
  return settleQueueIntent(
    staged,
    intent?.intent === "retire"
      ? { kind: "refused", reason, requester: intent.requester, at }
      : { kind: "refused", reason, at },
  )
}

/**
 * Record what became of a staged intent and keep it, never delete it: "too
 * late" and "leftover ref" are outcomes a reader must be able to find, and a
 * silent drop is exactly what the ruling forbids. The settled file lives under
 * `.settled/` so it is never consumed again.
 */
export function settleQueueIntent(staged: string, outcome: SubmitOutcome | RetireOutcome): string {
  const settled = settledQueueIntentFile(staged)
  try {
    mkdirSync(dirname(settled), { recursive: true, mode: 0o700 })
    const intent = readQueueIntent(staged)
    if (intent === undefined) throw new Error(`staged intent ${staged} disappeared before it could be settled`)
    keepEarlierReceipt(settled)
    atomicWriteFileSync(settled, `${JSON.stringify({ ...intent, outcome }, null, 2)}\n`)
    unlinkSync(staged)
  } catch (cause) {
    throw new Error(`queue intent ${staged} could not be settled at ${settled}: ${String(cause)}`, { cause })
  }
  return settled
}

/**
 * A branch's receipts share one filename, so settling again would overwrite the last outcome (a retry erased the
 * refusal before it, 2026-12-06). The earlier receipt moves to `.settled/.earlier/<name>.<when>.json` first: a
 * subdirectory, so readers of `.settled/` still see one newest receipt per branch.
 */
function keepEarlierReceipt(settled: string): void {
  let text: string
  try {
    text = readFileSync(settled, "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return
    throw cause
  }
  let when = "unreadable"
  try {
    const row = JSON.parse(text) as { at?: unknown; outcome?: { at?: unknown } }
    const at = row.outcome?.at ?? row.at
    if (typeof at === "string" && at.length > 0) when = at.replace(/[^0-9A-Za-z.-]/gu, "-")
  } catch {
    // silent-fallback-allow: an unreadable receipt is still evidence: it is kept under "unreadable", never dropped.
  }
  const directory = join(dirname(settled), ".earlier")
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stem = basename(settled, ".json")
  for (let n = 0; ; n += 1) {
    const kept = join(directory, `${stem}.${when}${n === 0 ? "" : `.${String(n)}`}.json`)
    try {
      linkSync(settled, kept)
      return
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause
    }
  }
}
