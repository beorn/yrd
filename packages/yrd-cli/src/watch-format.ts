/**
 * The list page's pure formatters: no React, no silvery. The one-shot commands
 * import this file and never the page's parts, so `queue list --json` loads no
 * reconciler.
 */

import { clocks, runStartedAt, type JournalSummary, type Row } from "@yrd/queue-core"
import { STATE_WORDS, type DisplayState } from "./watch-words.ts"

export { STATE_WORDS }

/**
 * The word a row's state reads as (watch-words.ts): a check running on it now
 * reads checking whatever its events say; otherwise the core's event state.
 */
type DisplayRow = Pick<Row, "state" | "live" | "format" | "unknownKinds">

export function displayState(row: DisplayRow): DisplayState {
  if (row.live !== undefined) return "checking"
  switch (row.state) {
    case "verifying":
      return "event-verifying"
    case "draft":
    case "queued":
    case "checking":
    case "merging":
    case "cancelled":
    case "invalid":
    case "direct":
    case "merged":
    case "failed":
    case "stuck":
      return row.state
  }
}

/** The word for a row, read from the one table when it draws. */
export function stateWord(row: DisplayRow): string {
  // The row's own skew is INSEPARABLE from the word (24735, @cto a04a006b): a
  // clean row and a row this reader could not fully read may never render the
  // same status, in the cell or in any box drawn from the same word.
  return `${STATE_WORDS[displayState(row)].word}${skewMarker(row)}`
}

/**
 * The marker a row wears when this reader did not know every record kind its
 * journal carried (24735, @cto a04a006b). Reader version skew is not a failed
 * load and not a writer defect, so the row keeps the word its fold gives and
 * states the skew beside it; the cure names the READER's own build.
 */
export function skewMarker(row: Pick<Row, "unknownKinds">): string {
  return (row.unknownKinds?.length ?? 0) === 0 ? "" : " · reader skew"
}

/**
 * One line for the compose revert detector’s stored finding (#28195): counts by kind, the coverage
 * verdict, and the `admission-warning` event that carries it. Every number comes from the reason’s
 * structured payload — its gap prose is never parsed — and a row whose payload carries no counts
 * says what is true of the ROW instead of naming a build it cannot know (a newer reader reads old
 * rows too, so this reader’s own sha would name the wrong cut).
 */
export function revertWarningLine(row: Pick<Row, "revertWarning">): string {
  const warning = row.revertWarning
  if (warning === undefined) throw new Error("revertWarningLine needs a row whose revertWarning is set")
  const notice = warning.notice
  const counts = notice?.counts
  const found: string[] =
    counts === undefined
      ? notice === undefined
        ? ["the stored reason carries no readable counts payload"]
        : [
            "counts not recorded (the row predates count recording)",
            `${String(notice.gapsStored)}${notice.truncated ? "+" : ""} gap(s) stored${notice.truncated ? ", truncated" : ""}`,
          ]
      : [
          `${String(counts.reverted)} reverted, ${String(counts.swallowed)} swallowed, ` +
            `${String(counts.gaps)} gap(s) (${String(counts.unjudged)} unjudged, ${String(counts.bounded)} bounded)`,
        ]
  return [
    `reverted paths: ${found.join(" · ")}`,
    ...(notice === undefined ? [] : [`coverage ${notice.coverage}`]),
    `diagnostic ${warning.event}`,
  ].join(" · ")
}

/**
 * Whether a row carries any recorded warning at all (#28195): the folded diagnostic text, the
 * ref-write warnings of its run, or the structured notice of a `reverted-paths` warning. A row with
 * a revert finding and no other defect has no `diagnostic` string, so a marker that keyed on that
 * string alone would silently drop its ⚠.
 */
export function hasWarning(row: Pick<Row, "diagnostic" | "diagnostics" | "revertWarning">): boolean {
  return row.diagnostic !== undefined || row.revertWarning !== undefined || (row.diagnostics?.length ?? 0) > 0
}

/** A row's recorded warnings, in full. */
export function diagnosticLines(
  row: Pick<Row, "branch" | "head" | "diagnostics" | "diagnostic" | "revertWarning">,
  journal?: JournalSummary,
): readonly string[] {
  return [
    ...(row.diagnostic === undefined ? [] : [`${row.branch}@${row.head}: ⚠ ${row.diagnostic}`]),
    // #28195: the listing states a revert finding in ONE line; `yrd queue show` renders the stored
    // reason itself, in full, for the one row asked.
    ...(row.revertWarning === undefined ? [] : [`${row.branch}@${row.head}: ⚠ ${revertWarningLine(row)}`]),
    ...(row.diagnostics ?? journal?.diagnostics ?? []).flatMap((record) => {
      const usable = (value: unknown): value is string => typeof value === "string" && value.trim() !== ""
      const text = usable(record.text) ? record.text : undefined
      const inspect = usable(record.inspect) ? record.inspect : undefined
      const next = usable(record.next) ? record.next : undefined
      const commands =
        inspect === next
          ? [["inspect", inspect]]
          : [
              ["inspect", inspect],
              ["next", next],
            ]
      const missing = [
        text === undefined ? "explanation" : undefined,
        inspect === undefined && next === undefined ? "inspection command" : undefined,
      ].filter((part) => part !== undefined)
      return [
        `${row.branch}@${row.head} run ${record.run}: ⚠ ref-write warning (${String(record.reason)})${usable(record.ref) ? ` — ${record.ref}` : ""}`,
        ...(journal !== undefined && journal.decision === undefined ? ["no run decision recorded"] : []),
        ...(text === undefined && inspect === undefined && next === undefined ? [] : ["recorded guidance:"]),
        ...(text === undefined ? [] : [text]),
        ...commands.flatMap(([name, command]) =>
          command === undefined
            ? []
            : text?.includes(command) === true
              ? inspect !== undefined && next !== undefined && inspect !== next
                ? [`${name}: recorded in text above`]
                : []
              : [`${name}: ${command}`],
        ),
        ...(missing.length === 0
          ? []
          : [
              `The record has no ${missing.join(" or ")}${usable(record.remote) ? ` (remote: ${record.remote})` : ""}. Inspect this change's retained fields.`,
            ]),
      ]
    }),
  ]
}

/** The one glyph per state — the retired watch's, kept because the operator already reads them. */
export const STATE_GLYPH: Readonly<Record<DisplayRow["state"], string>> = {
  invalid: "!",
  cancelled: "⊘",
  checking: "◉",
  direct: "→",
  draft: "◇",
  failed: "×",
  merged: "✓",
  merging: "◉",
  queued: "○",
  stuck: "◌",
  verifying: "◉",
}

/** The glyph a check running RIGHT NOW overlays on any state: the overlay reads live, the word still reads the state. */
export const RUNNING_GLYPH = "◉"

/**
 * The runner's own marker, on its own row: the one row in the table that is not
 * a change. U+25B8 and not the solid U+25B6, which is an emoji base: a terminal
 * with an emoji font draws that one two cells wide and every cell to its right
 * on that row lands one column off the column above it.
 */
export const RUNNER_GLYPH = "▸"

/** The glyph for a row: the running one while a check runs on it, else its state's. */
export function stateGlyph(row: DisplayRow): string {
  if (row.live !== undefined) return RUNNING_GLYPH
  const glyph = STATE_GLYPH[row.state]
  if (glyph === undefined) throw new Error(`no glyph for ${row.state}`)
  return glyph
}

/**
 * The colour for a row, read from the SAME entry its word came from
 * (watch-words.ts): the retired presentation's ladder, kept — open is accent,
 * working is info, done is success, fail is error, stuck is warning. A check
 * running now carries the working colour because it carries the word
 * `checking`, rather than through a second overlay nobody could see in the
 * table beside it.
 */
export function stateColor(row: DisplayRow): string {
  return STATE_WORDS[displayState(row)].color
}

/**
 * Short run id: for unnumbered runs, extracts the hex tail (or short id), never printing full opaque q-2026...
 */
export function shortRunId(id: string): string {
  const lastDash = id.lastIndexOf("-")
  if (lastDash !== -1 && lastDash < id.length - 1) {
    const tail = id.slice(lastDash + 1)
    if (tail.length >= 6) {
      return tail.slice(0, 8)
    }
  }
  if (id.startsWith("q-")) {
    const rest = id.slice(2)
    return rest.length > 8 ? rest.slice(0, 8) : rest
  }
  return id.length > 8 ? id.slice(0, 8) : id
}

/**
 * A duration the way a media player counts it — `M:SS`, `H:MM:SS` — the form
 * the operator's item 1 sample uses (`Age 34:23 · Runtime 3:45 · Wait time
 * 00:10`) and the retired pane's `mediaDuration`, ported as it was. Past what
 * fits in six cells it steps to `Hh MMm`, then `Dd HHh`, then days.
 */
export function mediaDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000))
  const hours = Math.floor(seconds / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  const remainder = String(seconds % 60).padStart(2, "0")
  const compact =
    hours > 0 ? `${String(hours)}:${String(minutes).padStart(2, "0")}:${remainder}` : `${String(minutes)}:${remainder}`
  if (compact.length <= 6) return compact
  const totalMinutes = Math.floor(milliseconds / 60_000)
  const totalHours = Math.floor(totalMinutes / 60)
  if (totalHours < 100) return `${String(totalHours)}h${String(totalMinutes % 60).padStart(2, "0")}m`
  const totalDays = Math.floor(totalHours / 24)
  if (totalDays < 100) return `${String(totalDays)}d${String(totalHours % 24).padStart(2, "0")}h`
  return `${String(totalDays)}d`
}

/**
 * Formats a duration in milliseconds to hh:mm:ss with three two-digit fields (25716 row 31).
 */
export function formatHms(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1_000))
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  const two = (n: number) => String(n).padStart(2, "0")
  return `${two(hours)}:${two(minutes)}:${two(seconds)}`
}

/**
 * Widens a duration string (M:SS or H:MM:SS) to three two-digit fields hh:mm:ss (25716 row 31).
 */
export function toHms(timerStr: string): string {
  const match = timerStr.match(/\b(?:(\d+):)?(\d+):(\d+)\b/u)
  if (!match) return timerStr
  const parts = match[0].split(":")
  if (parts.length === 2) {
    return `00:${parts.map((part) => part.padStart(2, "0")).join(":")}`
  }
  if (parts.length === 3) {
    return parts.map((part) => part.padStart(2, "0")).join(":")
  }
  return timerStr
}

/**
 * A row's one duration, its word naming its basis (queue-core `clocks`): how
 * long the check running now has run, how long a stuck change has been stuck,
 * how long a change in line has waited since it was submitted, or how long an
 * ended change took. A draft has none. The table cell draws it, and the
 * timing line under a change leads with it, so the two say one number.
 */
export function durationText(row: Row, now: Date): string {
  const measured = clocks(row, now)
  if (measured.checkingMs !== undefined) return `${STATE_WORDS.checking.word} ${mediaDuration(measured.checkingMs)}`
  if (measured.stuckMs !== undefined) return `${STATE_WORDS.stuck.word} ${mediaDuration(measured.stuckMs)}`
  // A stuck change keeps its place in line, and so a wait, but its cell is stuck's alone: with no instant for its
  // stuck record it says nothing rather than borrow the waiting word (A2-set-v4).
  if (row.state === "stuck") return ""
  if (measured.waitingMs !== undefined) return `${STATE_WORDS.waiting.word} ${mediaDuration(measured.waitingMs)}`
  if (measured.tookMs !== undefined) return `${STATE_WORDS.took.word} ${mediaDuration(measured.tookMs)}`
  return ""
}

/**
 * AGE / RUN for the table (item 5, 24196): every row has an AGE from its commit
 * or submission instant; rows in the runner or after it have a RUN time, which an
 * ended row counts from the start its run's id names.
 */
export function ageRunText(row: Row, now: Date): string {
  const measured = clocks(row, now)
  const isEnded =
    row.state === "merged" || row.state === "failed" || row.state === "cancelled" || row.state === "direct"
  const age = measured.ageMs === undefined ? "—" : mediaDuration(measured.ageMs)
  const began = isEnded && row.run !== undefined ? runStartedAt(row.run) : undefined
  const ran =
    began === undefined || measured.clockAt === undefined
      ? undefined
      : Math.max(0, measured.clockAt.getTime() - began.getTime())
  const runtime = measured.runtimeMs ?? measured.checkingMs ?? ran
  const run = runtime === undefined ? "—" : mediaDuration(runtime)
  return `${age} / ${run}`
}

/** Bare numeric attempt / timestamp identifier without label prefix: `#seq`, `0badf00d` or `—`. */
export function runIdentifier(id: string | undefined, number?: number): string {
  if (id === undefined) return "—"
  if (number !== undefined) return `#${number}`
  return shortRunId(id)
}

/**
 * The timing line a one-row page prints for a change
 * (@i/10-yrd/24196): its one duration, word and basis exactly as its table
 * cell says it, then the attempt's runtime under its own name, which counts
 * on only while a check holds the row. A clock nothing measured is left out,
 * never printed as zero.
 */
export function timingLine(row: Row, now: Date): string {
  const { runtimeMs } = clocks(row, now)
  return [durationText(row, now), runtimeMs === undefined ? "" : `runtime ${mediaDuration(runtimeMs)}`]
    .filter((part) => part !== "")
    .join(" · ")
}

/** The first line of what went wrong, for a sentence on screen: an error's message, else the value as text. */
export function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.split("\n")[0] ?? text
}

export function clock(at: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0")
  return `${two(at.getHours())}:${two(at.getMinutes())}`
}
