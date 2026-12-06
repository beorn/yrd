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
 */
import { randomUUID } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const FIXES_MAIN_MARK_DIRNAME = "mark-requests"
/** The declaration key naming who may mark; read by config.ts. */
export const FIXES_MAIN_MARKERS_KEY = "fixes-main-markers"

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

export type FixesMainMarkOutcome = "merged" | "ended" | "superseded" | "cleared" | "refused"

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
    typeof record.at !== "string"
  ) {
    throw new Error(`fixes-main mark ${file} is not a mark this Yrd reads; settle or remove it by hand after reading it`)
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
    // Not the mark this caller decided on: put it back where it stood (nothing else can stand there meanwhile, since
    // only one mark stands at a time and this one was it).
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
  if (change === undefined) return { kind: "wait", detail: `${mark.branch} has no change in line yet` }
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
