/**
 * The `fixes-main` mark (queue-30s phase 0(e); @cto design section 9; rulings @cto d3797538 and @dev/5 8d30443e).
 *
 * A change that cures a broken main (a red, a Worker that will not boot, a failed deploy) may be marked so the next
 * round takes it first among the waiting changes; a round already running finishes first. It is one more ordering key
 * beside "a standing stuck change goes first", never a priority lane:
 *
 * - The mark is a LOCAL request in the queue workdir (`state/yrd/mark-requests/`), never a change event, so no older
 *   reader of the event chain ever meets an unknown event type. Older services never read the directory.
 * - At most one mark stands per queue; filing a second is refused, naming the first.
 * - It binds to the exact head it names (branch@sha). A new head on that branch clears it, so "fixes main" never
 *   carries over to code nobody marked.
 * - Only a seat the target's `.yrd.yml` lists under `fixes-main-markers` may mark; absent, nobody can. The seat is
 *   SELF-DECLARED (`--submitter` or the launch identity), so the key is an ordering rule and the journal line naming
 *   the seat is the audit record, not an access control.
 * - When the change ends, moves, or the mark is cleared, the request settles to a `.settled` file carrying the outcome.
 * - A mark whose branch has no change in line for FIXES_MAIN_MARK_EXPIRY_MS settles "expired" (@cto 14ce3e60), so a
 *   mark on a branch that never enters the line cannot block the next mark forever.
 */
import { randomUUID } from "node:crypto"
import { appendFileSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const FIXES_MAIN_MARK_DIRNAME = "mark-requests"
/** The declaration key naming who may mark; read by config.ts. */
export const FIXES_MAIN_MARKERS_KEY = "fixes-main-markers"
/** How long a mark may wait with no change of its own in line before it settles "expired". */
export const FIXES_MAIN_MARK_EXPIRY_MS = 2 * 60 * 60 * 1000

export type FixesMainMark = Readonly<{
  kind: "fixes-main"
  queue: string
  branch: string
  /** The exact head the mark names; any other head on the branch clears it. */
  head: string
  /** The red or outage this change cures, in the marker's words. */
  cures: string
  /** The self-declared seat that filed the mark. */
  by: string
  at: string
}>

export type FixesMainMarkOutcome = "merged" | "ended" | "superseded" | "cleared" | "refused" | "expired"

export type FixesMainMarkSettled = FixesMainMark & Readonly<{ outcome: FixesMainMarkOutcome; settledAt: string; detail: string }>

/** What a round does with the standing mark, decided from facts it already read. */
export type FixesMainMarkDecision =
  | Readonly<{ kind: "apply"; branch: string }>
  | Readonly<{ kind: "wait"; detail: string }>
  | Readonly<{ kind: "settle"; outcome: FixesMainMarkOutcome; detail: string }>

const FULL_HEAD = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

export function fixesMainMarkDirectory(workdir: string): string {
  return join(workdir, "state", "yrd", FIXES_MAIN_MARK_DIRNAME)
}

/** The append-only journal of what `yrd queue mark` did (marked, cleared, set aside); rounds journal in their own log. */
export function fixesMainMarkJournal(workdir: string): string {
  return join(fixesMainMarkDirectory(workdir), "journal.jsonl")
}

/** Append one row to the mark journal: the audit record of a CLI mark or clear, beside the rounds' own lines. */
export function appendFixesMainMarkJournal(workdir: string, row: Readonly<Record<string, unknown>>): void {
  mkdirSync(fixesMainMarkDirectory(workdir), { recursive: true, mode: 0o700 })
  appendFileSync(fixesMainMarkJournal(workdir), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`, {
    mode: 0o600,
  })
}

export function fixesMainMarkFile(workdir: string, queue: string): string {
  return join(fixesMainMarkDirectory(workdir), `fixes-main-${encodeURIComponent(queue)}.json`)
}

/** One line naming a mark, for refusals and journal lines alike. */
export function fixesMainMarkLine(mark: FixesMainMark): string {
  return `${mark.branch}@${mark.head.slice(0, 12)} marked fixes-main by ${mark.by} at ${mark.at}, curing "${mark.cures}"`
}

function validMark(value: unknown, file: string): FixesMainMark {
  const record = value as Partial<Record<keyof FixesMainMark, unknown>> | null
  if (
    record === null ||
    typeof record !== "object" ||
    record.kind !== "fixes-main" ||
    typeof record.queue !== "string" ||
    typeof record.branch !== "string" ||
    typeof record.head !== "string" ||
    !FULL_HEAD.test(record.head) ||
    typeof record.cures !== "string" ||
    typeof record.by !== "string" ||
    // An unparseable time would make the expiry NaN and the mark stand forever, unsaid (@cto 6951057c).
    typeof record.at !== "string" ||
    Number.isNaN(Date.parse(record.at))
  ) {
    throw new Error(`fixes-main mark ${file} is not a mark this Yrd reads; \`yrd queue mark --clear\` moves it aside`)
  }
  return record as FixesMainMark
}

/** The mark standing on this queue, or undefined when none does. Any read failure but absence throws. */
export function readFixesMainMark(workdir: string, queue: string): FixesMainMark | undefined {
  const file = fixesMainMarkFile(workdir, queue)
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(`fixes-main mark ${file} is not JSON: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    })
  }
  return validMark(parsed, file)
}

/**
 * Move an unreadable mark file aside (`yrd queue mark --clear` on a mark this Yrd cannot read), so the queue can be
 * marked again. Returns the path it moved to, or undefined when no file stood.
 */
export function setAsideUnreadableFixesMainMark(workdir: string, queue: string): string | undefined {
  const file = fixesMainMarkFile(workdir, queue)
  const aside = `${file.replace(/\.json$/u, "")}.${new Date().toISOString().replace(/[:.]/gu, "-")}.${randomUUID().slice(0, 8)}.unreadable`
  try {
    renameSync(file, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  return aside
}

/**
 * File the mark. Exclusive by a hard link, so two markers racing cannot both stand: the second is refused, naming the
 * first. The same branch@head filed again is the same mark (`alreadyStood`).
 */
export function writeFixesMainMark(
  workdir: string,
  mark: FixesMainMark,
): Readonly<{ file: string; alreadyStood: boolean; mark: FixesMainMark }> {
  if (!FULL_HEAD.test(mark.head)) throw new Error(`fixes-main mark: ${mark.head} is not a full commit id`)
  if (mark.branch.trim() === "") throw new Error("fixes-main mark: the branch is empty")
  if (mark.cures.trim() === "" || /[\r\n]/u.test(mark.cures)) {
    throw new Error("fixes-main mark: name the red or outage it cures, on one line")
  }
  if (mark.by.trim() === "" || mark.by === "unknown") {
    throw new Error("fixes-main mark: name who marks it with --submitter <seat>; the journal records that seat")
  }
  const file = fixesMainMarkFile(workdir, mark.queue)
  mkdirSync(fixesMainMarkDirectory(workdir), { recursive: true, mode: 0o700 })
  const staged = `${file}.${randomUUID()}.tmp`
  writeFileSync(staged, `${JSON.stringify(mark)}\n`, { mode: 0o600, flag: "wx" })
  try {
    linkSync(staged, file)
    return { file, alreadyStood: false, mark }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const standing = readFixesMainMark(workdir, mark.queue)
    if (standing === undefined) {
      throw new Error(`fixes-main mark ${file} vanished while this mark was filed; file it again`, { cause: error })
    }
    if (standing.branch === mark.branch && standing.head === mark.head) return { file, alreadyStood: true, mark: standing }
    throw new Error(
      `a fixes-main mark already stands on queue ${mark.queue}: ${fixesMainMarkLine(standing)}; at most one change is ` +
        "marked at a time: wait for it to merge, or clear it with `yrd queue mark --clear`",
      { cause: error },
    )
  } finally {
    unlinkSync(staged)
  }
}

/**
 * Settle the standing mark if it is still `expected` (same branch, head and filing time): move it aside, then write the
 * outcome into the settled file. Returns the settled path, or undefined when another hand already settled or replaced it.
 */
export function settleFixesMainMark(
  workdir: string,
  expected: FixesMainMark,
  outcome: FixesMainMarkOutcome,
  detail: string,
): string | undefined {
  const file = fixesMainMarkFile(workdir, expected.queue)
  const settledAt = new Date().toISOString()
  const settled = `${file.replace(/\.json$/u, "")}.${settledAt.replace(/[:.]/gu, "-")}.${randomUUID().slice(0, 8)}.settled`
  try {
    renameSync(file, settled)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  const moved = validMark(JSON.parse(readFileSync(settled, "utf8")), settled)
  if (moved.branch !== expected.branch || moved.head !== expected.head || moved.at !== expected.at) {
    // Not the mark this caller decided on: put it back where it stood. A mark filed in the instant between the rename
    // and this link makes the link throw EEXIST; the caller (the round) catches that as a warning, and the moved mark
    // stays readable at the path the warning names.
    linkSync(settled, file)
    unlinkSync(settled)
    return undefined
  }
  const record: FixesMainMarkSettled = { ...moved, outcome, settledAt, detail }
  writeFileSync(settled, `${JSON.stringify(record)}\n`, { mode: 0o600 })
  return settled
}

/**
 * What the round does with the standing mark. `markers` is the target's `fixes-main-markers`; `change` is the marked
 * branch's projected change, if it has one; `waiting` says the change is in this round's line.
 */
export function decideFixesMainMark(
  mark: FixesMainMark,
  markers: readonly string[] | undefined,
  change: Readonly<{ status: string; commit?: string }> | undefined,
  waiting: boolean,
  now: number = Date.now(),
): FixesMainMarkDecision {
  if (markers === undefined || !markers.includes(mark.by)) {
    return {
      kind: "settle",
      outcome: "refused",
      detail:
        markers === undefined
          ? `the target's .yrd.yml declares no ${FIXES_MAIN_MARKERS_KEY}, so nobody can mark`
          : `${mark.by} is not in the target's .yrd.yml ${FIXES_MAIN_MARKERS_KEY} (${markers.join(", ") || "empty"})`,
    }
  }
  const ended = change !== undefined && (change.status === "merged" || change.status === "failed" || change.status === "cancelled")
  // No change of its own in line: none at all, or only an earlier change that ended at another head (the marked head
  // is not submitted yet, @dev/5 0b70278f). That waits, until the expiry.
  const notInLine =
    change === undefined
      ? `${mark.branch} has no change in line yet`
      : ended && change.commit !== undefined && change.commit !== mark.head
        ? `${mark.branch}'s last change ended ${change.status} at ${change.commit.slice(0, 12)}; the marked head ${mark.head.slice(0, 12)} is not submitted yet`
        : undefined
  if (notInLine !== undefined) {
    const markedAt = Date.parse(mark.at)
    if (!Number.isNaN(markedAt) && now - markedAt > FIXES_MAIN_MARK_EXPIRY_MS) {
      return {
        kind: "settle",
        outcome: "expired",
        detail: `${notInLine}, ${String(FIXES_MAIN_MARK_EXPIRY_MS / 3_600_000)} h after the mark; it no longer holds the queue's one mark`,
      }
    }
    return { kind: "wait", detail: notInLine }
  }
  if (change === undefined) throw new Error("unreachable: a missing change is not in line")
  if (change.commit !== undefined && change.commit !== mark.head) {
    return {
      kind: "settle",
      outcome: "superseded",
      detail: `${mark.branch} moved to ${change.commit.slice(0, 12)}; the mark named ${mark.head.slice(0, 12)} and does not carry to a new head`,
    }
  }
  if (change.status === "merged") return { kind: "settle", outcome: "merged", detail: `${mark.branch} merged` }
  if (change.status === "failed" || change.status === "cancelled") {
    return { kind: "settle", outcome: "ended", detail: `${mark.branch} ended ${change.status}` }
  }
  if (waiting) return { kind: "apply", branch: mark.branch }
  return { kind: "wait", detail: `${mark.branch} is ${change.status}, not waiting in this round's line` }
}
