/**
 * The merged notices a round queues instead of delivering (#41244).
 *
 * A merge used to pay for every notify entry inside its own round: ~50 s of a ~57 s merge. The round now appends
 * one row per (ending, entry) here before the step returns, and a detached drain delivers it under the same pooled
 * notify tree. The journal is append-only JSONL and its LAST row per key wins, so a crash between any two writes
 * leaves a readable state rather than a torn rewrite; the key is `endingId:entry`, so a second round reading the
 * same ending cannot queue it twice.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  truncateSync,
} from "node:fs"
import { dirname, join } from "node:path"
import type { NotifyRecord } from "./with-notify.ts"

/** Where a queued merged notice stands. `delivering` is only ever written by the drain that holds the journal. */
export type PendingNotifyState = "queued" | "delivering" | "delivered" | "failed"

/**
 * Where the receipt for a settled row stands (#41244 review). A delivery always runs; the receipt it used to write
 * inline is written by the drain afterwards, and this field says whether that write landed:
 * - `pending`  — the write threw; a later drain retries the receipt alone, never the delivery.
 * - `recorded` — the `notified` event reached the change chain.
 * - `unrecorded` — the receipt cannot be written (a resubmission opened above the ending, a retired branch, or a CAS
 *   that lost every attempt); the delivery stands and the row is named in the drain's own log.
 */
export type PendingNotifyReceipt = "pending" | "recorded" | "unrecorded"

/** What one dispatch needs to hand one ending to one entry later, without the round that found it. */
export type PendingNotifyRow = Readonly<{
  /** `endingId:entry`; the exactly-once key, and the journal's own identity. */
  key: string
  state: PendingNotifyState
  branch: string
  /** The merged commit's tree the entry runs at. */
  targetSha: string
  eventId: string
  entry: string
  notice: NotifyRecord
  /** When the round queued it. */
  queuedAt: string
  /** How many times the drain has handed this row to its entry (the drain retries a failed delivery once). */
  attempts?: number
  /** Why a delivery failed, when its state is `failed`. */
  failure?: string
  /** How the entry answered, once the drain settled it; the receipt the next round records on the change chain. */
  result?: "delivered" | "refused" | "failed"
  /** The answer's own reason, recorded beside the result (a refusal's words, or the failed delivery's). */
  reason?: string
  /** Where the receipt stands once the drain tried to record it (#41244 review). */
  receipt?: PendingNotifyReceipt
  /** Why the receipt is `pending` or `unrecorded`, named in the drain's log and the row. */
  receiptWhy?: string
}>

/** The journal beside the workdir's other queue state. One file per queue; the write is an append. */
export function notifyPendingPath(workdir: string): string {
  return join(workdir, "notify-pending.jsonl")
}

/** How many bytes the journal holds; the drain reports it so the append-only file's growth is visible. */
export function notifyPendingBytes(workdir: string): number {
  const path = notifyPendingPath(workdir)
  try {
    return statSync(path).size
  } catch (error) {
    // Only a journal that does not exist yet holds zero bytes. Any other stat failure (a permission or I/O error)
    // must not be reported as an empty journal, so it is raised naming the path rather than swallowed (#41244 review).
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0
    throw new Error(
      `${path}: cannot stat the notify-pending journal: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** Paths already warned about a torn final line, so one truncated tail is said once, not every read. */
const tornWarned = new Set<string>()

function parseRow(line: string, path: string): PendingNotifyRow {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch (error) {
    throw new Error(`${path}: a notify-pending row is not JSON: ${String(error)}; the line is ${line.slice(0, 200)}`)
  }
  const row = parsed as Partial<PendingNotifyRow> | null
  if (
    row === null ||
    typeof row !== "object" ||
    typeof row.key !== "string" ||
    typeof row.branch !== "string" ||
    typeof row.state !== "string" ||
    typeof row.eventId !== "string" ||
    typeof row.entry !== "string" ||
    typeof row.targetSha !== "string" ||
    typeof row.notice !== "object" ||
    row.notice === null
  ) {
    throw new Error(
      `${path}: a notify-pending row is missing its key, branch, state, eventId, entry, targetSha or notice`,
    )
  }
  return row as PendingNotifyRow
}

/**
 * Every queued row's latest state, in the order each key was FIRST queued. Rows of one ending keep the order the
 * round wrote them (entries in declaration order), which is the order the drain delivers in.
 *
 * A process killed mid-append leaves an unterminated final line. That line is a partial write, never a readable row,
 * so it is dropped and said once rather than thrown: this runs inside a round's `finally`, where a throw would mask
 * the round's own result and stop every later sweep.
 */
export function readPendingNotifies(workdir: string): readonly PendingNotifyRow[] {
  const path = notifyPendingPath(workdir)
  if (!existsSync(path)) return []
  const text = readFileSync(path, "utf8")
  let lines = text.split("\n")
  if (text.length > 0 && !text.endsWith("\n")) {
    // The final segment is a torn append. Drop it, and say so once for this path.
    lines = lines.slice(0, -1)
    if (!tornWarned.has(path)) {
      tornWarned.add(path)
      process.stderr.write(
        `yrd notify: ${path} ends in a torn line (a killed append); that partial row is ignored and the rows before it stand\n`,
      )
    }
  }
  const latest = new Map<string, PendingNotifyRow>()
  for (const line of lines) {
    if (line.trim() === "") continue
    const row = parseRow(line, path)
    const known = latest.get(row.key)
    // A state update overwrites in place: the Map keeps the key where it was FIRST queued, which is the order the
    // drain delivers one ending's entries in, even after a killed drain updated some of them ahead of the rest.
    if (known === undefined) {
      latest.set(row.key, row)
      continue
    }
    const merged = { ...known, ...row }
    // A row back in the line carries no settled answer. The journal only appends, so clearing these fields means
    // not carrying them forward: a requeued row that kept its old `failure` would read as failed the moment it was
    // queued again.
    if (row.state === "queued" || row.state === "delivering") {
      const { failure: _failure, reason: _reason, result: _result, ...waiting } = merged
      latest.set(row.key, waiting)
      continue
    }
    latest.set(row.key, merged)
  }
  return [...latest.values()]
}

/**
 * Every row a drain still owes work on (#41244 review): a delivery to make, or a receipt a killed/again-due drain
 * left `pending`. A settled row whose receipt is `recorded` or `unrecorded` is done and never revisited.
 */
export function notifiesAwaitingDrain(workdir: string): readonly PendingNotifyRow[] {
  return readPendingNotifies(workdir).filter(
    (row) => row.state === "queued" || row.state === "delivering" || row.receipt === "pending",
  )
}

/**
 * Append one row. The caller owns the decision that the key is new (the round reads the journal under the same
 * lock it queues under); this function only writes the bytes. A row for a key the journal already carries records
 * the new state rather than a second delivery.
 */
export function appendPendingNotify(workdir: string, row: PendingNotifyRow): void {
  const path = notifyPendingPath(workdir)
  mkdirSync(dirname(path), { recursive: true })
  repairTornTail(path)
  appendFileSync(path, `${JSON.stringify(row)}\n`)
}

/**
 * A killed append leaves a partial line with no trailing newline. Appending after it would glue that fragment to the
 * new row and corrupt a line in the MIDDLE of the journal, where the reader cannot tolerate it. Drop the partial back
 * to the last complete line first, so the only torn tail is the one no writer has followed yet.
 *
 * Everything here is BYTES (#41244 review): a decoded-string index and a byte truncate disagree once the journal holds
 * any multibyte character (an em dash, an arrow, a check mark, all common in a failure reason), and a truncate at the
 * smaller character index would cut into the last complete row.
 */
function repairTornTail(path: string): void {
  if (!existsSync(path)) return
  const { size } = statSync(path)
  if (size === 0) return
  // Fast path: a healthy journal ends in a newline byte; only a torn tail pays for the scan below.
  if (endsWithNewlineByte(path, size)) return
  const buffer = readFileSync(path)
  const cut = buffer.lastIndexOf(0x0a)
  truncateSync(path, cut + 1)
}

/** Whether the file's last byte is `\n`, without reading the whole (uncompacted) journal. */
function endsWithNewlineByte(path: string, size: number): boolean {
  const descriptor = openSync(path, "r")
  try {
    const byte = Buffer.allocUnsafe(1)
    const read = readSync(descriptor, byte, 0, 1, size - 1)
    return read === 1 && byte[0] === 0x0a
  } finally {
    closeSync(descriptor)
  }
}

/** Every row's latest state, keyed, for an O(1) "is this ending:entry already queued" answer. */
export function pendingStates(workdir: string): ReadonlyMap<string, PendingNotifyRow> {
  return new Map(readPendingNotifies(workdir).map((row) => [row.key, row]))
}
