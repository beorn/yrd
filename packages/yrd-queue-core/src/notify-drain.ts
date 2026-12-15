/**
 * Deliver the merged notices a round queued instead of paying for them (#41244).
 *
 * One drain runs at a time: it takes `<workdir>/notify-drain.lock` and skips when another holds it, so a sweep at
 * round end and one at service start never deliver the same row twice. Rows are delivered in journal order, one
 * `ending:entry` at a time, and each settled state is appended to the journal, so a drain killed mid-entry leaves its
 * row still `queued` (only a settled row is written) and the next sweep retries it — once, because the row it retries
 * is the one row it finds.
 *
 * A change to this path also runs the slow and boundary files that drive a whole merged round, which the package's
 * focused files do not: `packages/yrd-cli/tests/queue-core-watch.test.ts`, `tests/boundary/uri-queue.test.ts`,
 * `tests/boundary/run-and-merge.test.ts` and `tests/boundary/drain-spawn.test.ts` (the one real round whose detached
 * drain delivers). They went red unseen for a day when the notices left the round (2026-12-06).
 */
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tryAcquireFlock } from "@bearly/flock"
import { shellQuote } from "git-super/shell-command"
import {
  appendPendingNotify,
  notifiesAwaitingDrain,
  notifyPendingBytes,
  notifyPendingPath,
  readPendingNotifies,
  type PendingNotifyReceipt,
  type PendingNotifyRow,
} from "./notify-pending.ts"
import { type OutsideRound, type ReceiptRefusedNotice, dispatchNotifications } from "./with-notify.ts"
import { clearPages, notePage, unnotePage } from "./queue-pages.ts"
import { appendChangeEvent, changesRef, readBranchHistory, type QueueLocation } from "./events.ts"
import { Conflict } from "./git.ts"
import { selfInvocation } from "./self-invocation.ts"

/** The drain's own lock, beside the tree lock the dispatch takes for itself. */
export function notifyDrainLock(workdir: string): string {
  return join(workdir, "notify-drain.lock")
}

/**
 * The drain's own structured log (#41244 review): one JSON line per delivery (with its ms) and one per receipt that
 * could not be recorded, so the 30 s measurement reads it and a lost receipt is named. It lives under its own
 * directory with a `.log` name, so log retention keeps it as plain output instead of expiring it as a run journal.
 */
export function notifyDrainLogPath(workdir: string): string {
  return join(workdir, "logs", "notify-drain", "journal.log")
}

/** One row of the drain's log: a delivery (with timing), a receipt that did not land, or receipts a refusal deferred. */
export type DrainLogRow =
  | Readonly<{ kind: "sweep-refused"; at: string; reason: string }>
  | Readonly<{
      kind: "delivery"
      at: string
      ending: string
      entry: string
      branch: string
      outcome: "delivered" | "refused" | "failed"
      ms: number
      attempts: number
    }>
  | Readonly<{
      kind: "receipt"
      at: string
      ending: string
      entry: string
      branch: string
      receipt: "unrecorded" | "pending"
      reason: string
      /** hh #43252: a refused publication's page key, and whether this row sent the page or only counts under it. */
      page?: string
      paged?: boolean
    }>
  | Readonly<{
      /**
       * One row per drain that held the lock (42724, @cto 00f81c8a): where its time went, in ms. `launchMs` runs from
       * the sweep that started this drain (YRD_DRAIN_SWEPT_AT) to the drain's entry, and is absent when the drain was
       * started without it; a sweep time after the entry (a clock step) writes `launchMs: null` and says why in
       * `launchWhy`. `totalMs` runs from the sweep (or, without a usable one, the entry) to the row.
       */
      kind: "sweep"
      ok: boolean
      at: string
      launchMs?: number | null
      launchWhy?: string
      lockMs: number
      readMs: number
      deliveries: number
      deliveryMs: number
      receipts: number
      receiptMs: number
      totalMs: number
    }>
  | Readonly<{
      /**
       * hh #43434: after a credential refusal, the sweep's other owed receipts were not pushed. They stay pending for
       * the next sweep; `rows` counts them, and `page` is the refusal's page they count under.
       */
      kind: "receipt-deferred"
      at: string
      cause: string
      page: string
      rows: number
    }>
  | Readonly<{
      kind: "drain-failed"
      at: string
      failed: number
      ending: string
      entry: string
      branch: string
      reason: string
    }>

function appendDrainLog(workdir: string, row: DrainLogRow): void {
  const path = notifyDrainLogPath(workdir)
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(row)}\n`)
}

export type DrainSummary = Readonly<{
  delivered: number
  failed: number
  /** Rows still owed work after this drain (a delivery, or a receipt a later drain retries). */
  left: number
  /** Rows whose receipt could not be recorded on the change chain; named in the drain's log, never dropped silently. */
  unrecorded: number
  /** The append-only journal's size, so its growth (it is not compacted this slice) shows in every summary. */
  journalBytes: number
  /**
   * The first delivery this drain failed, with its reason. A failed row is terminal, so without this the only trace
   * of a whole class of broken deliveries (376 rows from 16:00) is a journal nobody reads. Absent when none failed.
   */
  firstFailure?: Readonly<{ ending: string; entry: string; branch: string; reason: string }>
}>

/** Where a settled row's receipt stands after the drain tried to record it on the branch chain. */
export type ReceiptOutcome = "recorded" | "opened" | "gone" | "conflict" | "superseded"

/**
 * hh #43252 (@cto a6352573): the cause of a receipt publication the remote REFUSED (a 403, a denied push, a rejected
 * ref), normalized to remote, ref family and error class, so one broken token is one cause however many rows hit it.
 * Undefined for anything else: a CAS conflict retries, and a local failure is not the remote's answer.
 */
export function receiptRefusalCause(why: string): string | undefined {
  const kind = /Write access to repository not granted|returned error: 403/u.test(why)
    ? "403 write access not granted"
    : /Permission to \S+ denied/u.test(why)
      ? "permission denied"
      : /\[remote rejected\]/u.test(why)
        ? "remote rejected"
        : undefined
  if (kind === undefined) return undefined
  // keep CREDENTIAL_REFUSALS below in step with these kinds
  const remote = /unable to access '([^']+)'/u.exec(why)?.[1] ?? /\bTo (\S+)/u.exec(why)?.[1] ?? "the remote"
  const lane = /refs\/yrd\/([^/\s]+)\/changes\//u.exec(why)?.[1]
  return `${remote} ${lane === undefined ? "refs" : `refs/yrd/${lane}/changes`} ${kind}`
}

/**
 * The refusal kinds that come from the credential, not the ref: one holds for every receipt push to that remote, so a
 * sweep that meets one stops pushing (hh #43434). A [remote rejected] can be one ref's rule, so it is not here.
 */
const CREDENTIAL_REFUSALS = ["403 write access not granted", "permission denied"] as const

function refusedForEveryRef(cause: string): boolean {
  return CREDENTIAL_REFUSALS.some((kind) => cause.endsWith(kind))
}

/** Why a receipt that did not land is unrecorded, in the words the drain log carries. */
function unrecordedWhy(outcome: Exclude<ReceiptOutcome, "recorded">): string {
  switch (outcome) {
    case "opened":
      return "a resubmission opened a new change above the ending, so its notice cannot be recorded"
    case "gone":
      return "the branch was retired; its change chain no longer stands"
    case "conflict":
      return "the change chain moved under the receipt on every attempt"
    case "superseded":
      return "a later event on the change superseded the ending this notice is for, so its notice cannot be recorded"
  }
}

/** Every entry name a row names must exist in the declaration the drain was handed. */
function entryOf(context: OutsideRound, name: string) {
  const entry = context.notify.find((each) => each.name === name)
  if (entry === undefined) {
    throw new Error(`notify-pending row names entry ${name}, which the declaration no longer lists`)
  }
  return entry
}

/**
 * Deliver every queued row, and record each settled row's receipt. `undefined` when another drain holds the lock, so
 * a caller sweeps later instead of waiting; a row whose entry vanished fails by name and never blocks the rows
 * behind it, and a receipt that throws leaves one row `pending` for a later drain instead of skipping the rest.
 */
/**
 * The sweep time a started drain inherits (YRD_DRAIN_SWEPT_AT, epoch ms), as drainPendingNotifies' `sweptAt` option.
 * Absent is a drain started by hand: its sweep row names no launch phase. Only sweepNotifyDrain writes the variable,
 * so a value that is not a whole number of ms is a bug, refused by name rather than read as no launch (42724).
 */
export function drainSweptAt(env: NodeJS.ProcessEnv): Readonly<{ sweptAt?: number }> {
  const raw = env.YRD_DRAIN_SWEPT_AT
  if (raw === undefined || raw === "") return {}
  const sweptAt = Number(raw)
  if (!Number.isSafeInteger(sweptAt) || sweptAt <= 0) {
    throw new Error(`YRD_DRAIN_SWEPT_AT is ${JSON.stringify(raw)}, not the epoch ms sweepNotifyDrain writes`)
  }
  return { sweptAt }
}

export async function drainPendingNotifies(
  context: OutsideRound,
  options: Readonly<{
    record?: (row: PendingNotifyRow) => Promise<ReceiptOutcome>
    /** A test seam between the entry and the lock, to prove the rows are read only once the lock is held. */
    beforeLock?: () => void
    /** When the sweep that started this drain ran (epoch ms, YRD_DRAIN_SWEPT_AT), so the sweep row times the launch. */
    sweptAt?: number
  }> = {},
): Promise<DrainSummary | undefined> {
  const entered = Date.now()
  const lock = notifyDrainLock(context.workdir)
  options.beforeLock?.()
  // No journal file at all is nothing to drain: leave the lock uncreated (a quiet queue writes no lock file).
  if (!existsSync(notifyPendingPath(context.workdir))) {
    return { delivered: 0, failed: 0, left: 0, unrecorded: 0, journalBytes: 0 }
  }
  // A held lock is `null`; a throw is a real open error (EACCES, ENOSPC, …) and must be loud, not read as "held".
  const held = tryAcquireFlock(lock, {
    createParent: true,
    body: `${JSON.stringify({ pid: process.pid, since: new Date().toISOString() })}\n`,
  })
  if (held === null) return undefined
  const locked = Date.now()
  const sweptAt =
    options.sweptAt !== undefined && Number.isFinite(options.sweptAt) && options.sweptAt <= entered
      ? options.sweptAt
      : undefined
  // A sweep time the entry precedes is named, never dropped: a hand-run drain (no time) and a stepped clock must differ.
  const launch =
    options.sweptAt === undefined
      ? {}
      : sweptAt !== undefined
        ? { launchMs: entered - sweptAt }
        : {
            launchMs: null,
            launchWhy:
              `the sweep time ${String(options.sweptAt)} is ${String(options.sweptAt - entered)} ms after this drain's ` +
              `entry ${String(entered)} (a clock step), so the launch phase cannot be timed`,
          }
  let readMs = 0
  let deliveries = 0
  let deliveryMs = 0
  let receipts = 0
  let receiptMs = 0
  // Read the rows UNDER the lock (#41244 review): a drain that took the lock just after another released it must see
  // that drain's settled rows, not a snapshot taken before it did.
  let delivered = 0
  let failed = 0
  let unrecorded = 0
  let firstFailure: DrainSummary["firstFailure"]
  let hardError: Error | undefined
  let ok = false
  try {
    const reading = performance.now()
    const rows = readPendingNotifies(context.workdir)
    readMs = performance.now() - reading
    // Every delivery goes out before any receipt is written (hh 42517): a receipt is a git write on the change's
    // event chain (~10 s on Hightea), and recording each one before the next delivery put 8 rows of one train ~90 s
    // behind their merges, with a row whose receipt always fails costing every sweep its retry up front. A drain
    // killed in the receipt pass leaves those receipts pending, and the next sweep records them, as before.
    const settledRows: PendingNotifyRow[] = []
    for (const row of rows) {
      const owedDelivery = row.state === "queued" || row.state === "delivering"
      let current = row
      if (owedDelivery) {
        const settled = await deliverWithRetry(context, row)
        deliveries++
        deliveryMs += settled.ms
        current = settled.row
        appendPendingNotify(context.workdir, current)
        appendDrainLog(context.workdir, {
          kind: "delivery",
          at: new Date().toISOString(),
          ending: current.eventId,
          entry: current.entry,
          branch: current.branch,
          outcome: current.result ?? (current.state === "delivered" ? "delivered" : "failed"),
          ms: Math.round(settled.ms),
          attempts: current.attempts ?? 1,
        })
        if (current.state === "delivered") delivered++
        else {
          failed++
          firstFailure ??= {
            ending: current.eventId,
            entry: current.entry,
            branch: current.branch,
            reason: current.failure ?? current.reason ?? `entry ${current.entry} delivered nothing`,
          }
        }
      }
      settledRows.push(current)
    }
    const fresh = new Map<string, { cause: string; reason: string; ending: string; rows: number }>()
    // hh #43434: after a credential refusal the sweep's other receipts wait, pending, for the next sweep: each push
    // would meet the same refusal (~12.7 s each on Hightea, 199 rows a sweep for a day). They count on the cause's page
    // and get one journal row, so nothing is skipped silently.
    let deferred: { key: string; cause: string; rows: number } | undefined
    for (const current of settledRows) {
      if (options.record !== undefined && current.receipt !== "recorded" && current.receipt !== "unrecorded") {
        if (deferred !== undefined) {
          deferred.rows += 1
          const counted = fresh.get(deferred.key)
          if (counted !== undefined) counted.rows += 1
          continue
        }
        const recording = performance.now()
        const receipt = await recordOneReceipt(context.workdir, current, options.record)
        receipts++
        receiptMs += performance.now() - recording
        if (receipt.row.receipt === "unrecorded") unrecorded++
        // Keep going so later rows still get their receipt, but keep the first thrown failure to surface it: a chain
        // that moved under us is loud, never papered over by the row behind it succeeding.
        if (receipt.error !== undefined && hardError === undefined) hardError = receipt.error
        const page = receipt.page
        if (page !== undefined) {
          const seen = fresh.get(page.key)
          if (seen !== undefined) seen.rows += 1
          else if (page.fresh) {
            fresh.set(page.key, {
              cause: page.cause,
              reason: oneLineReason(receipt.row.receiptWhy),
              ending: current.eventId,
              rows: 1,
            })
          }
          if (refusedForEveryRef(page.cause)) deferred = { key: page.key, cause: page.cause, rows: 0 }
        }
      }
    }
    if (deferred !== undefined && deferred.rows > 0) {
      appendDrainLog(context.workdir, {
        kind: "receipt-deferred",
        at: new Date().toISOString(),
        cause: deferred.cause,
        page: deferred.key,
        rows: deferred.rows,
      })
    }
    // hh #43252: one page per cause first refused in this drain, after the receipt pass. A page that reached nobody
    // comes first among the drain's errors: the refusal it carries is the cause of the receipt errors behind it.
    const unpaged = await pageRefusals(context, fresh)
    if (unpaged !== undefined) hardError = unpaged
    ok = hardError === undefined && failed === 0
  } finally {
    held.release()
    // The timing row is a measurement, not the drain's outcome (@cto ed51a561): a row that cannot be written (disk
    // full, unwritable log) is named on stderr and never replaces the drain's own error or turns a finished drain
    // into a failure.
    try {
      appendDrainLog(context.workdir, {
        kind: "sweep",
        ok,
        at: new Date().toISOString(),
        ...launch,
        lockMs: locked - entered,
        readMs: Math.round(readMs),
        deliveries,
        deliveryMs: Math.round(deliveryMs),
        receipts,
        receiptMs: Math.round(receiptMs),
        totalMs: Date.now() - (sweptAt ?? entered),
      })
    } catch (error) {
      process.stderr.write(
        `yrd notify drain: the sweep timing row was not written to ${notifyDrainLogPath(context.workdir)} ` +
          `(${error instanceof Error ? error.message : String(error)}); the drain's own result stands\n`,
      )
    }
  }
  if (hardError !== undefined) throw hardError
  const left = notifiesAwaitingDrain(context.workdir).length
  // Fail loud inside the drain itself: a count and the first reason land in the drain's own log, and the summary
  // carries them to whoever runs the drain (the queue owner's stdout), with no new service or timer.
  if (failed > 0 && firstFailure !== undefined) {
    appendDrainLog(context.workdir, {
      kind: "drain-failed",
      at: new Date().toISOString(),
      failed,
      ending: firstFailure.ending,
      entry: firstFailure.entry,
      branch: firstFailure.branch,
      reason: firstFailure.reason,
    })
  }
  return {
    delivered,
    failed,
    left,
    unrecorded,
    journalBytes: notifyPendingBytes(context.workdir),
    ...(firstFailure === undefined ? {} : { firstFailure }),
  }
}

/**
 * Hand one row to its entry, retrying a failed delivery once (the old inline path did), and say how it went and how
 * long it took. A dispatch that throws is one failed delivery, never a skipped row: the next row still runs.
 */
async function deliverWithRetry(
  context: OutsideRound,
  row: PendingNotifyRow,
): Promise<Readonly<{ row: PendingNotifyRow; ms: number }>> {
  const start = performance.now()
  let settled = await safeDeliver(context, { ...row, state: "delivering", attempts: (row.attempts ?? 0) + 1 })
  if (settled.state === "failed") {
    settled = await safeDeliver(context, {
      ...settled,
      state: "delivering",
      attempts: (settled.attempts ?? 1) + 1,
    })
  }
  return { row: settled, ms: performance.now() - start }
}

/** One delivery attempt, with a thrown dispatch turned into a named failed row. */
async function safeDeliver(context: OutsideRound, row: PendingNotifyRow): Promise<PendingNotifyRow> {
  try {
    return await deliverRow(context, row)
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error)
    return { ...row, state: "failed", result: "failed", reason: failure, failure }
  }
}

/**
 * Record one settled row's receipt and leave a state a later drain can finish (#41244 review): a write that throws
 * is `pending` (retried alone next drain), a chain that cannot take it (`opened`/`gone`/`conflict`) is `unrecorded`
 * and named in the drain log. Never throws, so one bad row never stops the rows behind it.
 */
async function recordOneReceipt(
  workdir: string,
  row: PendingNotifyRow,
  record: (row: PendingNotifyRow) => Promise<ReceiptOutcome>,
): Promise<Readonly<{ row: PendingNotifyRow; error?: Error; page?: RefusalPage }>> {
  let receipt: PendingNotifyReceipt
  let receiptWhy: string
  let thrown: Error | undefined
  try {
    const outcome = await record(row)
    if (outcome === "recorded") {
      receipt = "recorded"
      receiptWhy = ""
    } else {
      receipt = "unrecorded"
      receiptWhy = unrecordedWhy(outcome)
    }
  } catch (cause) {
    receipt = "pending"
    receiptWhy = cause instanceof Error ? cause.message : String(cause)
    thrown = cause instanceof Error ? cause : new Error(receiptWhy)
  }
  const settled = { ...row, receipt, ...(receiptWhy === "" ? {} : { receiptWhy }) }
  appendPendingNotify(workdir, settled)
  // hh #43252: a recorded receipt is the clearing edge; a refused one counts under its cause's one page.
  if (receipt === "recorded") clearPages(workdir, "receipt-refused")
  const cause = receipt === "pending" ? receiptRefusalCause(receiptWhy) : undefined
  const page = cause === undefined ? undefined : { ...notePage(workdir, "receipt-refused", cause), cause }
  if (receipt !== "recorded") {
    appendDrainLog(workdir, {
      kind: "receipt",
      at: new Date().toISOString(),
      ending: row.eventId,
      entry: row.entry,
      branch: row.branch,
      receipt,
      reason: receiptWhy,
      ...(page === undefined ? {} : { page: page.key, paged: page.fresh }),
    })
  }
  return { row: settled, ...(thrown === undefined ? {} : { error: thrown }), ...(page === undefined ? {} : { page }) }
}

/** One refused receipt's page: its key, its cause, and whether this row is the first since the cause last cleared. */
type RefusalPage = Readonly<{ key: string; fresh: boolean; cause: string }>

/**
 * Hand each cause first refused in this drain to the entries that name `receipt-refused` (hh #43252). A page nobody
 * took is cleared so the next sighting pages again, and it is the drain's error, never only a journal row.
 */
async function pageRefusals(
  context: OutsideRound,
  pages: ReadonlyMap<string, Readonly<{ cause: string; reason: string; ending: string; rows: number }>>,
): Promise<Error | undefined> {
  let error: Error | undefined
  for (const [key, page] of pages) {
    const notice: ReceiptRefusedNotice = {
      record: "receipt-refused",
      cause: page.cause,
      reason: page.reason,
      log: notifyDrainLogPath(context.workdir),
      rows: page.rows,
      endingId: `${key}:${page.ending}`,
      endedAt: new Date().toISOString(),
    }
    const handed = await dispatchNotifications(context, "receipt-refused", [notice])
    if (handed.some((each) => each.delivery === "sent")) continue
    unnotePage(context.workdir, key)
    const why =
      handed.length === 0
        ? "no notify entry names receipt-refused"
        : handed.map((each) => each.failure ?? each.refused ?? each.delivery).join("; ")
    error ??= new Error(`yrd notify drain: a receipt push was refused (${page.cause}) and nobody was paged: ${why}`)
  }
  return error
}

/** A notice's reason as the chain's Reason: trailer takes it: one line, trimmed, never empty. */
function oneLineReason(text: string | undefined): string {
  const line = (text ?? "").replace(/\s+/gu, " ").trim()
  return line === "" ? "the drain recorded no reason" : line
}

/**
 * Write the `notified` receipt the round used to write inline, from the journal row the drain settled (#41244).
 * The delivery already stands; this only catches the change chain up, so a refused CAS is retried from a fresh read
 * and a chain a resubmission moved (or a retired branch) is left alone rather than written behind the new change.
 */
export async function recordNotifyReceipt(
  store: QueueLocation,
  queue: string,
  row: PendingNotifyRow,
  options: Readonly<{ attempts?: number }> = {},
): Promise<ReceiptOutcome> {
  const attempts = options.attempts ?? 3
  const result = row.result ?? (row.state === "delivered" ? "delivered" : "failed")
  // The chain takes Reason: only on a notice that did not deliver, and only as one trimmed line (hh 42523): a row whose
  // first attempt failed keeps that attempt's reason after its retry delivers, and a failure's text can span lines.
  // Either refused the receipt on every sweep, forever.
  const reason = result === "delivered" ? undefined : oneLineReason(row.reason ?? row.failure)
  for (let attempt = 0; attempt < attempts; attempt++) {
    const { history, invalid } = await readBranchHistory(store, queue, row.branch, { invalid: "return" })
    // A retired branch has no chain left to record onto; an unreadable one is loud, never a quiet "gone".
    if (history === undefined && invalid === undefined) return "gone"
    if (invalid !== undefined) {
      throw new Error(
        `${invalid.ref}@${invalid.tip} is not a readable change chain while the merged notice receipt for ` +
          `${row.key} was being recorded: ${invalid.error}; the delivery stands and the receipt was not written`,
      )
    }
    if (history === undefined) return "gone"
    const status = history.state
    if (status.tip === undefined) return "gone"
    if (status.status !== "merged") {
      // A resubmission opened a new change above the ending and cleared its notices (26989/30833): the row cannot be
      // written behind it. Anything else is a chain that moved under us, and that must be loud, never papered over.
      const endingAt = history.events.findIndex((event) => event.id === row.eventId)
      if (endingAt !== -1 && history.events.slice(endingAt + 1).some((event) => event.type === "opened")) {
        return "opened"
      }
      throw new Error(
        `${changesRef(queue, row.branch)} moved while the merged notice receipt for ${row.key} was being recorded: ` +
          `the change is ${status.status}, not merged, and ${endingAt === -1 ? "the merged ending is gone" : "no resubmission opened above it"}; ` +
          "the delivery stands and the receipt was not written",
      )
    }
    // Another drain (or the round before this change) already recorded this receipt: never write it twice.
    if (status.notices?.[row.key] !== undefined) return "recorded"
    // A receipt is written only for the change's last notifiable event (events.ts settleNotice). Once a later event
    // took that place, this receipt can never land: say so once, instead of retrying it every sweep (hh 42523).
    if (status.lastNotifiable?.id !== row.eventId) return "superseded"
    try {
      await appendChangeEvent(store, queue, row.branch, status.tip, {
        type: "notified",
        at: new Date(),
        ...(reason === undefined ? {} : { reason }),
        notice: {
          for: row.eventId,
          to: row.entry,
          key: row.key,
          result,
          ...(reason === undefined ? {} : { reason }),
        },
      })
      return "recorded"
    } catch (error) {
      if (!(error instanceof Conflict)) throw error
    }
  }
  return "conflict"
}

/** Hand one row to its entry at the merge's own tree, and say how it went. */
async function deliverRow(context: OutsideRound, row: PendingNotifyRow): Promise<PendingNotifyRow> {
  let entry
  try {
    entry = entryOf(context, row.entry)
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error)
    return { ...row, state: "failed", result: "failed", reason: failure, failure }
  }
  const [handed] = await dispatchNotifications({ ...context, targetSha: row.targetSha, notify: [entry] }, "merged", [
    row.notice,
  ])
  if (handed === undefined) {
    const failure = `notify entry ${row.entry} answered nothing`
    return { ...row, state: "failed", result: "failed", reason: failure, failure }
  }
  if (handed.delivery === "sent") return { ...row, state: "delivered", result: "delivered" }
  if (handed.refused !== undefined) {
    return { ...row, state: "failed", result: "refused", reason: handed.refused, failure: handed.refused }
  }
  const why = handed.failure ?? (handed.delivery === "none" ? "no notify entry wanted the ending" : handed.delivery)
  return { ...row, state: "failed", result: "failed", reason: why, failure: why }
}

/**
 * Put every settled-failed row back in the line.
 *
 * A failed row is terminal on purpose: a broken entry must not be retried forever. But a failure the system itself
 * caused - a child identity file that vanished under a rejoin, a transport that was down - leaves deliveries the
 * queue still owes, and nothing else would ever hand them over again. Each invocation grants every failed row one
 * more delivery round, which is an attempt and the one retry deliverWithRetry gives it; a failure after that round
 * is terminal again until someone requeues again. An entry's own refusal is its answer, not a failure the system
 * caused, so it is never handed back. The caller names the reason it requeues; this decides only which rows.
 */
export function requeueFailedNotifies(
  workdir: string,
): Readonly<{ requeued: number; delivered: number; queued: number; refused: number }> {
  let requeued = 0
  let delivered = 0
  let queued = 0
  let refused = 0
  for (const row of readPendingNotifies(workdir)) {
    // Idempotent between a requeue and its drain: the newest row for a key decides, so a second run before the drain
    // requeues nothing. After a drain that failed a row again, a later run grants it another round by design.
    if (row.state === "delivered") {
      delivered += 1
      continue
    }
    // A refusal is the entry's deliberate answer (state failed, result refused), not a system-caused failure.
    if (row.state === "failed" && row.result === "refused") {
      refused += 1
      continue
    }
    if (row.state !== "failed") {
      queued += 1
      continue
    }
    appendPendingNotify(workdir, {
      ...row,
      state: "queued",
      attempts: 0,
      failure: undefined,
      reason: undefined,
      result: undefined,
    })
    requeued += 1
  }
  return { requeued, delivered, queued, refused }
}

/** Whether a sweep has anything to do: a row to deliver, or a receipt a killed/again-due drain left pending. */
export function notifyDrainDue(workdir: string): boolean {
  return notifiesAwaitingDrain(workdir).length > 0
}

/** Whether a drain is running right now; the journal alone never answers that. */
export function notifyDrainRunning(workdir: string): boolean {
  const lock = notifyDrainLock(workdir)
  if (!existsSync(lock)) return false
  const held = tryAcquireFlock(lock, { createParent: false, body: "" })
  if (held === null) return true
  held.release()
  return false
}

/** How a sweep starts the drain; production detaches it, a test records it. */
export type DrainLaunch = (
  input: Readonly<{ argv: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; log: string }>,
) => void

/** Start the drain without holding the round open. A launch refusal leaves notices queued. */
export function sweepNotifyDrain(
  input: Readonly<{
    workdir: string
    repo: string
    /** The round's own queue address (as `--queue` takes it), so the child drains THIS journal, not a default branch. */
    queue?: string
    /** The round's own project root, handed to the child as `--project-root`. */
    projectRoot?: string
    env?: NodeJS.ProcessEnv
    /** Where to spawn; production leaves it absent and the CLI re-enters itself detached. */
    spawn?: DrainLaunch
  }>,
): boolean {
  let due: boolean
  try {
    due = notifyDrainDue(input.workdir)
  } catch (error) {
    // The sweep runs in the round's `finally`; a journal that cannot be read must be named, never mask the round.
    process.stderr.write(
      `WARN yrd notify drain: ${input.queue ?? input.repo} could not read the journal (${oneLineReason(error instanceof Error ? error.message : String(error))}). ` +
        "Queued rows wait for the next sweep\n",
    )
    return false
  }
  if (!due) return false
  if (notifyDrainRunning(input.workdir)) return false
  const argv = [
    ...selfInvocation(),
    "queue",
    "drain-notify",
    ...(input.queue === undefined ? [] : ["--queue", input.queue]),
    ...(input.projectRoot === undefined ? [] : ["--project-root", input.projectRoot]),
  ]
  // The sweep's own time names its log and reaches the drain, whose sweep row then times the launch (42724).
  const sweptAt = Date.now()
  const env = { ...(input.env ?? process.env), YRD_DRAIN_SWEPT_AT: String(sweptAt) }
  const log = join(input.workdir, "logs", "notify-drain", `sweep-${String(sweptAt)}-${String(process.pid)}.log`)
  try {
    const launch = { argv, cwd: input.repo, env, log }
    if (input.spawn) input.spawn(launch)
    else detachDrain(launch, input.workdir)
    return true
  } catch (error) {
    const retry =
      input.queue === undefined
        ? `cd ${shellQuote(input.repo)} && yrd queue drain-notify`
        : `yrd queue drain-notify --queue ${shellQuote(input.queue)}`
    process.stderr.write(
      `WARN yrd notify drain: ${input.queue ?? input.repo} could not start (${oneLineReason(error instanceof Error ? error.message : String(error))}); ` +
        `${String(notifiesAwaitingDrain(input.workdir).length)} row(s) stay queued. Retry with ${retry}\n`,
    )
    return false
  }
}

/**
 * The production launcher: unref'd, so the round's event loop lets it go, but NOT detached: the child stays in
 * the runner's process group, because ahpd discards the runner's identity file once that group empties and the
 * drain's release-on-merge still needs it (hh 41937). Its stdout and stderr land in its own log file, not the
 * caller's `2`: a captured or piped one-shot `yrd run` must not wait for the drain's end-of-file.
 */
export function detachDrain(
  input: Readonly<{ argv: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; log: string }>,
  workdir?: string,
): void {
  mkdirSync(dirname(input.log), { recursive: true })
  const descriptor = openSync(input.log, "a")
  try {
    const started = Bun.spawn([...input.argv], {
      cwd: input.cwd,
      env: input.env,
      stdio: ["ignore", descriptor, descriptor],
      // A launcher refusal precedes the drain's own journal. Forward only its named, redacted line.
      onExit(_child, code) {
        if (code !== 70 || workdir === undefined) return
        try {
          const reason = /^yrd notify drain: (.+)$/mu.exec(readFileSync(input.log, "utf8"))?.[1]
          if (!reason) return
          process.stderr.write(`WARN yrd notify drain: ${reason}\n`)
          appendDrainLog(workdir, { kind: "sweep-refused", at: new Date().toISOString(), reason })
        } catch (error) {
          process.stderr.write(`WARN yrd notify drain: cannot record refusal from ${input.log}: ${String(error)}\n`)
        }
      },
    }) as { unref?: () => void }
    started.unref?.()
  } finally {
    // The child holds its own copy of the descriptor; this process's copy closes now.
    closeSync(descriptor)
  }
}
