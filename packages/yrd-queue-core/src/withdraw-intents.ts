/**
 * Durable queue intents: withdraw and local submit share one store and lifecycle.
 *
 * A caller that cannot reach the remote — or that must not hold the round's
 * credential — still needs a withdrawal to happen. It files its INTENT under
 * the queue workdir, in the same shape `env-close-requests.ts` uses for a
 * delegated close: the queue, the branch, the head it was filed at, and who
 * asked. The queue's own round reads intents at round start and again just
 * before it publishes a merge, and runs the EXISTING withdraw lifecycle on
 * each. The file carries intent and nothing else: it is never a second
 * authority beside the lifecycle that ends the change.
 *
 * Never silently dropped: a consumer stages the file before acting, settles it
 * with the outcome (`withdrawn`, `too late: merged as <sha>`, `leftover ref`),
 * and a crash leaves it in `.processing`, which the next round restores.
 */

import { createHash, randomUUID } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"

export const WITHDRAW_INTENT_DIRNAME = "withdraw-requests"
/**
 * The file a filed request rewrites so the running queue starts its next round now instead of at its next interval
 * (queue-30s phase 0(a), @cto design 2026-12-06). The loop compares its content with what it saw before the round;
 * any change wakes it. The interval stays as the fallback heartbeat, so a lost wake costs one interval, never a request.
 */
export const QUEUE_WAKE_FILENAME = "wake"

/** Wake the queue that serves `workdir`: a fresh nonce, so two wakes in one millisecond still differ. Throws on a failed write. */
export function wakeQueue(workdir: string): void {
  mkdirSync(workdir, { recursive: true, mode: 0o700 })
  atomicWriteFileSync(
    join(workdir, QUEUE_WAKE_FILENAME),
    `${new Date().toISOString()} ${String(process.pid)} ${randomUUID()}\n`,
  )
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

export type WithdrawIntent = Readonly<{
  intent: "withdraw"
  queue: string
  branch: string
  /** The head the caller saw when it filed; the round names a moved head, it never guesses. */
  head?: string
  requester: string
  /** The requester's real uid: a sanity check between files, never authority. */
  uid: number
  at: string
  reason?: string
}>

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

export type QueueIntent = WithdrawIntent | SubmitIntent | RetireIntent

/** What a retire request settles as; each names who asked. */
export type RetireOutcome =
  | Readonly<{ kind: "retired"; head: string; requester: string; at: string }>
  | Readonly<{ kind: "refused"; reason: string; requester: string; at: string }>
  | Readonly<{ kind: "moved"; intentHead: string; remoteHead: string; requester: string; at: string }>
  | Readonly<{ kind: "absent"; requester: string; at: string }>

export type SubmitOutcome =
  | Readonly<{ kind: "submitted"; head: string; at: string }>
  | Readonly<{ kind: "refused"; reason: string; at: string }>

/** What a consumer settles an intent as. A settled file is kept, never deleted silently. */
export type WithdrawOutcome =
  | Readonly<{ kind: "withdrawn"; head: string; remoteRemoved: boolean; at: string }>
  | Readonly<{ kind: "too-late"; mergedAs: string; at: string }>
  | Readonly<{ kind: "leftover-ref"; ref: string; reason: string; at: string }>
  // The change had already ended another way (a person withdrew or dropped it first): the
  // intent asked for nothing that remains, and is settled rather than retried forever.
  | Readonly<{ kind: "already-ended"; status: string; at: string }>
  // The withdrawer named head X and a NEW head Y was submitted: a new head is a new
  // submission, so the intent is settled rather than left standing to wedge Y forever.
  | Readonly<{ kind: "superseded"; intentHead: string; queueHead: string; at: string }>
  // The queue holds no change of that name (P0 86e06524): nothing to end, so the intent settles rather than wedging the line.
  | Readonly<{ kind: "refused"; reason: string; at: string }>

/** Where a consumer keeps the settled receipt for one intent file: never consumed again. */
export function settledQueueIntentFile(file: string): string {
  const directory = basename(dirname(file)) === ".processing" ? dirname(dirname(file)) : dirname(file)
  return join(directory, ".settled", basename(file))
}

export type StoredWithdrawIntent = WithdrawIntent & Readonly<{ outcome?: WithdrawOutcome }>
export type StoredRetireIntent = RetireIntent & Readonly<{ outcome?: RetireOutcome }>
export type StoredQueueIntent =
  | StoredWithdrawIntent
  | (SubmitIntent & Readonly<{ outcome?: SubmitOutcome }>)
  | StoredRetireIntent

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

export { QueueIntentConflictError as WithdrawIntentConflictError }

export function withdrawIntentDirectory(workdir: string): string {
  return join(workdir, "state", "yrd", WITHDRAW_INTENT_DIRNAME)
}

/** The branch's own basename plus a digest of queue and branch, so no raw branch becomes a path. */
export function withdrawIntentFile(workdir: string, queue: string, branch: string): string {
  const digest = createHash("sha256").update(`${queue}\0${branch}`).digest("hex").slice(0, 8)
  return join(withdrawIntentDirectory(workdir), `${basename(branch)}-${digest}.json`)
}

export function retireIntentDirectory(workdir: string): string {
  return join(workdir, "state", "yrd", RETIRE_INTENT_DIRNAME)
}

export function retireIntentFile(workdir: string, queue: string, branch: string): string {
  return join(retireIntentDirectory(workdir), basename(withdrawIntentFile(workdir, queue, branch)))
}

export function submitIntentFile(workdir: string, queue: string, branch: string): string {
  const withdrawal = withdrawIntentFile(workdir, queue, branch)
  return join(dirname(withdrawal), `submit-${basename(withdrawal)}`)
}

/**
 * The submit request a `yrd submit` printed as `request <id>`, wherever it now stands: waiting, staged, or settled.
 * `undefined` when `id` names no submit request (hh 43062: merge was handed an id and suggested a command that failed).
 */
export function submitIntentById(workdir: string, id: string): StoredQueueIntent | undefined {
  if (!/^submit-[A-Za-z0-9._-]+$/u.test(id)) return undefined
  const file = join(withdrawIntentDirectory(workdir), `${id}.json`)
  for (const place of [file, join(dirname(file), ".processing", basename(file)), settledQueueIntentFile(file)]) {
    const intent = readQueueIntent(place)
    if (intent?.intent === "submit") return intent
  }
  return undefined
}

export function queueIntentFile(workdir: string, intent: QueueIntent): string {
  if (intent.intent === "retire") return retireIntentFile(workdir, intent.queue, intent.branch)
  if (intent.intent === "submit") return submitIntentFile(workdir, intent.queue, intent.branch)
  return withdrawIntentFile(workdir, intent.queue, intent.branch)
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
      (standing.intent === "withdraw" && intent.intent === "withdraw" && standing.reason !== intent.reason) ||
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
    (row.intent !== "withdraw" && row.intent !== "submit" && row.intent !== "retire") ||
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
  if (row.intent === "withdraw") {
    if (typeof row.requester !== "string") {
      throw new Error(`withdraw intent ${file} is missing requester; inspect it before retrying`)
    }
  } else if (row.intent === "retire") {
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

export function readWithdrawIntent(file: string): StoredWithdrawIntent | undefined {
  const intent = readQueueIntent(file)
  return intent?.intent === "withdraw" ? intent : undefined
}

/** Every standing intent, in a stable order, ignoring the consumer's own `.processing` staging. */
export function listQueueIntents(workdir: string): readonly string[] {
  const directory = withdrawIntentDirectory(workdir)
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new Error(`withdraw intent directory ${directory} could not be read: ${String(cause)}`, { cause })
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(directory, name))
}

/**
 * Every standing intent in the order it was requested (hh 41030, @cto 1ec38cb8): by the time each request records,
 * then by file name only between two requests of the same instant. A file name is a branch, never a place in line, so
 * intake that admits requests reads them through this, not `listQueueIntents`. A time that does not parse is refused.
 */
export function listQueueIntentsInRequestOrder(workdir: string): readonly string[] {
  const timed: { file: string; ms: number }[] = []
  for (const file of listQueueIntents(workdir)) {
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

export function listWithdrawIntents(workdir: string): readonly string[] {
  return listQueueIntents(workdir).filter((file) => readQueueIntent(file)?.intent === "withdraw")
}

/** The standing intent for one branch, if any: the round's check before it publishes that merge. */
export function withdrawIntentFor(workdir: string, queue: string, branch: string): string | undefined {
  const file = withdrawIntentFile(workdir, queue, branch)
  return readWithdrawIntent(file) === undefined ? undefined : file
}

/** One branch's local withdraw request as this host's queue service holds it (hh 41034). */
export type WithdrawRequestReading = Readonly<{
  id: string
  file: string
  requester: string
  requestedAt: string
  outcome?: WithdrawOutcome
}>

/**
 * The withdraw request for one branch on this host: standing or being acted on (no outcome yet), else the settled
 * one with its outcome. `yrd queue show` reads it so a seat with no fetch sees what it asked for and what became of
 * it, never "no change" while a request exists (@cto 10aa3c46). A malformed file throws, as the round does.
 */
export function withdrawRequestFor(workdir: string, queue: string, branch: string): WithdrawRequestReading | undefined {
  const file = withdrawIntentFile(workdir, queue, branch)
  const name = basename(file)
  for (const candidate of [file, join(dirname(file), ".processing", name), join(dirname(file), ".settled", name)]) {
    const intent = readWithdrawIntent(candidate)
    if (intent === undefined || intent.queue !== queue || intent.branch !== branch) continue
    return {
      id: basename(name, ".json"),
      file: candidate,
      requester: intent.requester,
      requestedAt: intent.at,
      ...(intent.outcome === undefined ? {} : { outcome: intent.outcome }),
    }
  }
  return undefined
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
 * What a set-aside request could have been, from its directory and file name only, never its unparseable contents
 * (@cto a44f5c7d): the retire directory holds retires; in the shared directory a `submit-` prefix names a submit.
 * Anything else there is a withdraw, the kind that holds a merge: the merge gate matches it to a branch by the
 * queue-and-branch digest its name carries, so a withdraw of a branch whose own name starts "submit-" is still caught.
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
 * Set aside every unparseable request in the submit/withdraw and retire directories and their `.processing`
 * staging, before any consumer reads them. Runs under the round lock, at the start of each round. Returns what it
 * moved; a move that fails throws, as any round write does.
 */
export function quarantineUnreadableIntents(workdir: string, now: Date = new Date()): readonly QuarantinedRequest[] {
  const moved: QuarantinedRequest[] = []
  for (const root of [withdrawIntentDirectory(workdir), retireIntentDirectory(workdir)]) {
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
  for (const root of [withdrawIntentDirectory(workdir), retireIntentDirectory(workdir)]) {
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
  return basename(from).startsWith("submit-") ? "submit" : "withdraw"
}

/** What a set-aside request means for its branch, for the ls row and the health document. */
export function quarantinedRequestEffect(row: QuarantinedRequest): string {
  return row.kind === "withdraw"
    ? "merges held: unreadable withdraw request; the branch it names does not merge until it is removed or repaired"
    : `no hold: that branch's ${row.kind} was dropped; its submitter files it again`
}

/**
 * The set-aside withdraw that holds `branch`'s merge on `queue`, if any (@cto a44f5c7d, keeping ad1865f6): its
 * name is the name this branch's withdraw would have, by the queue-and-branch digest. It holds until removed from
 * `.unreadable`; nothing expires it. A submit or retire set aside never holds.
 */
export function unreadableWithdrawFor(workdir: string, queue: string, branch: string): QuarantinedRequest | undefined {
  const name = basename(withdrawIntentFile(workdir, queue, branch))
  return listQuarantinedRequests(workdir).find((row) => row.kind !== "retire" && basename(row.from) === name)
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
 */
export function standingSubmitRequests(workdir: string, queue: string): StandingSubmitRequests {
  const timed: { row: SubmitRequestReading & { branch: string }; ms: number; staged: boolean }[] = []
  const unreadable: UnreadableQueueRequest[] = []
  const files = [
    ...listQueueIntents(workdir).map((file) => ({ file, staged: false })),
    ...listStagedQueueIntents(workdir).map((file) => ({ file, staged: true })),
  ]
  for (const { file, staged } of files) {
    let intent: StoredQueueIntent | undefined
    try {
      intent = readQueueIntent(file)
    } catch (error) {
      unreadable.push({ file, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (intent === undefined || intent.intent !== "submit" || intent.queue !== queue) continue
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
    return `submit requested at ${reading.requestedAt} by ${reading.submitter} for ${reading.head} ${id}; the queue's next round imports it`
  }
  switch (outcome.kind) {
    case "submitted":
      return `submitted at ${outcome.at} by the queue service for ${reading.submitter}, head ${outcome.head} ${id}`
    case "refused":
      return `submit refused at ${outcome.at}: ${outcome.reason}; nothing was queued ${id}`
  }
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

/** The one line `yrd queue show` prints for a local withdraw request. */
export function withdrawRequestLine(reading: WithdrawRequestReading): string {
  const id = `(request ${reading.id})`
  const outcome = reading.outcome
  if (outcome === undefined) {
    return `withdraw requested at ${reading.requestedAt} by ${reading.requester} ${id}; the queue's next round ends it`
  }
  switch (outcome.kind) {
    case "withdrawn":
      return `withdrawn at ${outcome.at} by the queue service ${id}${outcome.remoteRemoved ? "; the remote branch was removed" : "; the remote branch was kept"}`
    case "too-late":
      return `withdraw request too late: merged as ${outcome.mergedAs} before the queue acted, at ${outcome.at} ${id}`
    case "leftover-ref":
      return `withdrawn at ${outcome.at} by the queue service, leaving ${outcome.ref}: ${outcome.reason} ${id}`
    case "already-ended":
      return `withdraw request settled at ${outcome.at}: the change had already ended ${outcome.status} ${id}`
    case "superseded":
      return `withdraw request superseded at ${outcome.at}: it named ${outcome.intentHead}, and ${outcome.queueHead} was submitted after it ${id}`
    case "refused":
      return `withdraw refused at ${outcome.at}: ${outcome.reason}; nothing was withdrawn ${id}`
  }
}

/**
 * The branches a LOCAL read projects as withdrawn before the queue's next tick
 * (@cto ad1865f6). A malformed file throws here, as it does in the round: a read
 * that cannot tell which branch was withdrawn must not quietly show it open.
 */
export function pendingWithdrawBranches(workdir: string, queue: string): ReadonlySet<string> {
  const pending = new Set<string>()
  for (const file of listWithdrawIntents(workdir)) {
    const intent = readWithdrawIntent(file)
    if (intent !== undefined && intent.queue === queue) pending.add(intent.branch)
  }
  return pending
}

/**
 * Settled "superseded" intents for this queue, the newest per branch: a local
 * read names on the new head's row that the withdraw filed at the old head was
 * superseded by this one, instead of the request seeming to have vanished.
 */
export function supersededWithdrawals(
  workdir: string,
  queue: string,
): ReadonlyMap<string, Readonly<{ intentHead: string; queueHead: string }>> {
  const directory = join(withdrawIntentDirectory(workdir), ".settled")
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return new Map()
    throw new Error(`settled withdraw intent directory ${directory} could not be read: ${String(cause)}`, { cause })
  }
  const newest = new Map<string, Readonly<{ intentHead: string; queueHead: string; at: string }>>()
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const settled = readWithdrawIntent(join(directory, name))
    const outcome = settled?.outcome
    if (settled === undefined || outcome?.kind !== "superseded" || settled.queue !== queue) continue
    const prior = newest.get(settled.branch)
    if (prior === undefined || prior.at <= outcome.at) {
      newest.set(settled.branch, { intentHead: outcome.intentHead, queueHead: outcome.queueHead, at: outcome.at })
    }
  }
  return new Map(
    [...newest].map(([branch, settled]) => [branch, { intentHead: settled.intentHead, queueHead: settled.queueHead }]),
  )
}

/**
 * Move one intent aside before it is acted on, so two consumers cannot both
 * withdraw the same branch and a crash mid-withdraw leaves the file in a named
 * place. Returns the staged path.
 */
export function stageQueueIntent(file: string): string {
  const staged = join(dirname(file), ".processing", basename(file))
  try {
    mkdirSync(dirname(staged), { recursive: true, mode: 0o700 })
    renameSync(file, staged)
  } catch (cause) {
    throw new Error(`withdraw intent ${file} could not be staged at ${staged}: ${String(cause)}`, { cause })
  }
  return staged
}

/** Every intent a dead round left staged, in a stable order: nothing stages silently. */
export function listStagedQueueIntents(workdir: string): readonly string[] {
  const directory = join(withdrawIntentDirectory(workdir), ".processing")
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new Error(`staged withdraw intent directory ${directory} could not be read: ${String(cause)}`, { cause })
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(directory, name))
}

/** Move a staged intent back to its own name; false when a newer intent already occupies the slot. */
export function unstageQueueIntent(staged: string, file: string): boolean {
  try {
    linkSync(staged, file)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EEXIST") return false
    throw new Error(`staged withdraw intent ${staged} could not be restored to ${file}: ${String(cause)}`, { cause })
  }
  unlinkSync(staged)
  return true
}

/**
 * Record what became of a staged intent and keep it, never delete it: "too
 * late" and "leftover ref" are outcomes a reader must be able to find, and a
 * silent drop is exactly what the ruling forbids. The settled file lives under
 * `.settled/` so it is never consumed again.
 */
export function settleQueueIntent(staged: string, outcome: WithdrawOutcome | SubmitOutcome | RetireOutcome): string {
  const settled = settledQueueIntentFile(staged)
  try {
    mkdirSync(dirname(settled), { recursive: true, mode: 0o700 })
    const intent = readQueueIntent(staged)
    if (intent === undefined) throw new Error(`staged intent ${staged} disappeared before it could be settled`)
    keepEarlierReceipt(settled)
    atomicWriteFileSync(settled, `${JSON.stringify({ ...intent, outcome }, null, 2)}\n`)
    unlinkSync(staged)
  } catch (cause) {
    throw new Error(`withdraw intent ${staged} could not be settled at ${settled}: ${String(cause)}`, { cause })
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

// Existing withdrawal callers keep their API; both kinds use the same file lifecycle.
export {
  stageQueueIntent as stageWithdrawIntent,
  unstageQueueIntent as unstageWithdrawIntent,
  settleQueueIntent as settleWithdrawIntent,
}

export function listStagedWithdrawIntents(workdir: string): readonly string[] {
  return listStagedQueueIntents(workdir).filter((file) => readQueueIntent(file)?.intent === "withdraw")
}
