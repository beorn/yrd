/**
 * The durable WITHDRAW intent (@cto ad1865f6).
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

import { createHash } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"

export const WITHDRAW_INTENT_DIRNAME = "withdraw-requests"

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

export type StoredWithdrawIntent = WithdrawIntent & Readonly<{ outcome?: WithdrawOutcome }>

/** A different intent already stands in this slot. Nothing was written; the standing file is named. */
export class WithdrawIntentConflictError extends Error {
  constructor(
    readonly file: string,
    readonly standing: StoredWithdrawIntent,
    message: string,
  ) {
    super(message)
    this.name = "WithdrawIntentConflictError"
  }
}

export function withdrawIntentDirectory(workdir: string): string {
  return join(workdir, "state", "yrd", WITHDRAW_INTENT_DIRNAME)
}

/** The branch's own basename plus a digest of queue and branch, so no raw branch becomes a path. */
export function withdrawIntentFile(workdir: string, queue: string, branch: string): string {
  const digest = createHash("sha256").update(`${queue}\0${branch}`).digest("hex").slice(0, 8)
  return join(withdrawIntentDirectory(workdir), `${basename(branch)}-${digest}.json`)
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
export function writeWithdrawIntent(
  workdir: string,
  intent: WithdrawIntent,
): Readonly<{ file: string; alreadyStood: boolean }> {
  const file = withdrawIntentFile(workdir, intent.queue, intent.branch)
  const standing = readWithdrawIntent(file)
  if (standing !== undefined) {
    if (standing.uid !== intent.uid) {
      throw new Error(
        `withdraw intent ${file} was written by uid ${standing.uid}, not this caller's ${intent.uid}; ` +
          `refusing to reuse a file this process does not own; inspect it before retrying`,
      )
    }
    if (
      standing.intent !== "withdraw" ||
      standing.queue !== intent.queue ||
      standing.branch !== intent.branch ||
      standing.head !== intent.head ||
      standing.reason !== intent.reason
    ) {
      throw new WithdrawIntentConflictError(
        file,
        standing,
        `a withdraw intent for ${standing.branch} on ${standing.queue} already stands at ${file} ` +
          `from ${standing.requester} (${standing.at}); it asks for head ${standing.head ?? "(any)"} ` +
          `and reason ${standing.reason ?? "(none)"}, this request asks for ${intent.head ?? "(any)"} ` +
          `and ${intent.reason ?? "(none)"}; resolve the standing intent before filing another`,
      )
    }
    return { file, alreadyStood: true }
  }
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    atomicWriteFileSync(file, `${JSON.stringify(intent, null, 2)}\n`)
  } catch (cause) {
    throw new Error(
      `withdraw intent for ${intent.branch} on ${intent.queue} could not be written to ${file}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}; nothing was withdrawn; ` +
        `make ${dirname(file)} writable to file the intent`,
      { cause },
    )
  }
  return { file, alreadyStood: false }
}

/** Read one intent file. A malformed file is refused loudly; an absent one is `undefined`. */
export function readWithdrawIntent(file: string): StoredWithdrawIntent | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new Error(`withdraw intent ${file} could not be read: ${String(cause)}`, { cause })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(`withdraw intent ${file} is not JSON: ${String(cause)}; inspect it before retrying`, { cause })
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`withdraw intent ${file} is not an object; inspect it before retrying`)
  }
  const row = parsed as Record<string, unknown>
  if (row.intent !== "withdraw" || typeof row.queue !== "string" || typeof row.branch !== "string") {
    throw new Error(`withdraw intent ${file} is missing intent/queue/branch; inspect it before retrying`)
  }
  if (typeof row.requester !== "string" || typeof row.uid !== "number" || typeof row.at !== "string") {
    throw new Error(`withdraw intent ${file} is missing requester/uid/at; inspect it before retrying`)
  }
  return row as StoredWithdrawIntent
}

/** Every standing intent, in a stable order, ignoring the consumer's own `.processing` staging. */
export function listWithdrawIntents(workdir: string): readonly string[] {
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

/** The standing intent for one branch, if any: the round's check before it publishes that merge. */
export function withdrawIntentFor(workdir: string, queue: string, branch: string): string | undefined {
  const file = withdrawIntentFile(workdir, queue, branch)
  return readWithdrawIntent(file) === undefined ? undefined : file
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
export function stageWithdrawIntent(file: string): string {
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
export function listStagedWithdrawIntents(workdir: string): readonly string[] {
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
export function unstageWithdrawIntent(staged: string, file: string): boolean {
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
export function settleWithdrawIntent(staged: string, outcome: WithdrawOutcome): string {
  const settled = join(dirname(dirname(staged)), ".settled", basename(staged))
  try {
    mkdirSync(dirname(settled), { recursive: true, mode: 0o700 })
    const intent = readWithdrawIntent(staged)
    if (intent === undefined) throw new Error(`staged intent ${staged} disappeared before it could be settled`)
    atomicWriteFileSync(settled, `${JSON.stringify({ ...intent, outcome }, null, 2)}\n`)
    unlinkSync(staged)
  } catch (cause) {
    throw new Error(`withdraw intent ${staged} could not be settled at ${settled}: ${String(cause)}`, { cause })
  }
  return settled
}
