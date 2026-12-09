/**
 * The watch's pure formatters — no React, no silvery — shared by the pane, the
 * plain `queue list` print and every box. The one-shot commands import THIS
 * file and never the chrome beside it, so `yrd queue list` keeps loading no
 * reconciler.
 *
 * Two tables of the same glyphs had grown in `watch-rows.ts` and
 * `watch-notice.ts`; this is the one that remains.
 */

import { homedir } from "node:os"
import { clocks, type CheckView, type JournalSummary, type Row } from "@yrd/queue-core"
import { STATE_WORDS, type DisplayState } from "./watch-words.ts"

export {
  LEGEND_STATES,
  RUNNER_STATES,
  STATE_WORDS,
  legendLines,
  type DisplayState,
  type RunnerState,
  type WordEntry,
} from "./watch-words.ts"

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
 * One clause for a change whose opening replaced a queued head (41358, @cto 9c98d98e): the head it replaced, and the
 * place in line it kept, or why it went to the back as a new entry.
 */
export function replacedLine(row: Pick<Row, "branch" | "replaces" | "since">): string | undefined {
  const replaced = row.replaces
  if (replaced === undefined) return undefined
  const short = replaced.commit.slice(0, 12)
  if (!replaced.kept) return `replaces ${short}: ${replaced.why}`
  if (row.since === undefined) throw new Error(`${row.branch} kept the place of ${short} but carries no opened time`)
  return `replaces ${short} (kept place since ${row.since.toISOString()})`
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

/** Full recorded warnings, shared by plain output and the selected change detail. */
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

/** The one glyph per check state, so the tab strip, the step lines and the one-shot print cannot disagree about a check. */
export const CHECK_GLYPH: Readonly<Record<CheckView["state"], string>> = {
  deferred: "☾",
  failed: "×",
  "not-run": "−",
  // Switched off by a `run: "true"` declaration (25422): it ran and tested nothing.
  off: "○",
  passed: "✓",
  running: "◉",
  // Held off at merge by an override (25296): it did not run, on purpose.
  skipped: "⊘",
  stuck: "◌",
  unmeasured: "?",
}

/** The one color per check state. */
export const CHECK_COLOR: Readonly<Record<CheckView["state"], string>> = {
  deferred: "$fg-accent",
  failed: "$fg-error",
  "not-run": "$fg-muted",
  off: "$fg-muted",
  passed: "$fg-success",
  running: "$fg-info",
  skipped: "$fg-warning",
  stuck: "$fg-warning",
  unmeasured: "$fg-warning",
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
 * Bounded hanging wrap for one marker-led line (item 29, which settled the
 * item-13 deviation): wrapped text hangs off the marker and the line's HEIGHT
 * is capped, eliding with `…`, so a long command can never push the run list
 * off a narrow pane. Pure and width-driven so a guard test can pin exact rows.
 */
export function boundedHangingLines(text: string, width: number, maxRows = 3): readonly string[] {
  const safeWidth = Math.max(1, Math.floor(width))
  const words = text.split(/\s+/u).filter((word) => word !== "")
  const rows: string[] = []
  let current = ""
  const push = (row: string): void => {
    if (row !== "") rows.push(row)
  }
  for (const word of words) {
    const candidate = current === "" ? word : `${current} ${word}`
    if (candidate.length <= safeWidth) {
      current = candidate
      continue
    }
    push(current)
    // A single word longer than the row hard-breaks; anything else wraps whole.
    let rest = word
    while (rest.length > safeWidth) {
      rows.push(rest.slice(0, safeWidth))
      rest = rest.slice(safeWidth)
    }
    current = rest
  }
  push(current)
  if (rows.length <= maxRows) return rows
  const kept = rows.slice(0, maxRows)
  const last = kept[maxRows - 1] ?? ""
  kept[maxRows - 1] = last.length >= safeWidth ? `${last.slice(0, Math.max(0, safeWidth - 1))}…` : `${last}…`
  return kept
}

/**
 * The ONE user-friendly path formatter (items 30a and 33): home-relative with
 * `~` the way a shell prompt prints it. `/hh` stays `/hh`; a repository under
 * `$HOME` reads `~/repo`, never the expanded absolute. Every surface that
 * prints a repository path goes through here.
 */
export function friendlyPath(path: string, home: string = homedir()): string {
  const root = home.endsWith("/") ? home.slice(0, -1) : home
  if (root === "" || root === "/") return path
  if (path === root) return "~"
  return path.startsWith(`${root}/`) ? `~${path.slice(root.length)}` : path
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

/** A durable queue number after publication, or the full opaque id before one exists. */
export function runShortName(label: string, id: string, number?: number): string {
  return number === undefined ? `${label} [${id}]` : `${label}#${number}`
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
 * or submission instant; rows in the runner or after it have a RUN time.
 */
export function ageRunText(row: Row, now: Date): string {
  const measured = clocks(row, now)
  const isEnded =
    row.state === "merged" || row.state === "failed" || row.state === "cancelled" || row.state === "direct"
  const age = measured.ageMs === undefined ? "—" : mediaDuration(measured.ageMs)
  const runtime = measured.runtimeMs ?? measured.checkingMs ?? (isEnded ? measured.tookMs : undefined)
  const run = runtime === undefined ? "—" : runTime(runtime)
  return `${age} / ${run}`
}

/** A run time as the table and the detail both say it: uses the unified duration form (26243). */
export function runTime(milliseconds: number): string {
  return mediaDuration(milliseconds)
}

/** The AGE / RUN cell's least width: an mm:ss age and an mm:ss run time, so a run time appearing never widens the column (25421). */
export const AGE_RUN_MIN_WIDTH = "00:00 / 00:00".length

/** Bare numeric attempt / timestamp identifier without label prefix: `#seq`, `0badf00d` or `—`. */
export function runIdentifier(id: string | undefined, number?: number): string {
  if (id === undefined) return "—"
  if (number !== undefined) return `#${number}`
  return shortRunId(id)
}

/** Queue digit beside the run: `1 · main#2342`, or `1 · —` with no attempt. */
export function queueRunText(digit: number, label: string, runId: string | undefined, number?: number): string {
  if (runId === undefined) return `${String(digit)} · —`
  return `${String(digit)} · ${runShortName(label, runId, number)}`
}

/**
 * The timing line the detail and a one-row page print for a change
 * (@i/10-yrd/24196): its one duration, word and basis exactly as its table
 * cell says it, then the attempt's runtime under its own name, which counts
 * on only while a check holds the row. A clock nothing measured is left out,
 * never printed as zero.
 */
export function timingLine(row: Row, now: Date): string {
  const { runtimeMs } = clocks(row, now)
  return [durationText(row, now), runtimeMs === undefined ? "" : `runtime ${runTime(runtimeMs)}`]
    .filter((part) => part !== "")
    .join(" · ")
}

/** A local wall-clock time, `HH:MM` or `HH:MM:SS`, for the absolute half of every time on screen. */
/** git's default comment character, the one its conflicts block is written with. */
const GIT_COMMENT_CHAR = "#"

/**
 * A commit body without the conflicts block git appends to a conflicted
 * merge's message (sequencer `append_conflicts_hint`): the `# Conflicts:`
 * line, each `#<TAB><path>` line after it, and the blank line before it.
 * `git commit --no-edit` keeps the block (cleanup=whitespace), so a
 * hand-resolved merge's note read as the queue's verdict (25423). Only this
 * block is git's; every other line, `#123 keep me` included, is the author's.
 */
export function withoutGitConflictsBlock(body: string): string {
  const lines = body.split("\n")
  const kept: string[] = []
  for (let at = 0; at < lines.length; at++) {
    if (lines[at] !== `${GIT_COMMENT_CHAR} Conflicts:`) {
      kept.push(lines[at] ?? "")
      continue
    }
    if (kept.at(-1) === "") kept.pop()
    while (lines[at + 1]?.startsWith(`${GIT_COMMENT_CHAR}\t`) === true) at++
  }
  return kept.join("\n")
}

/** The first line of what went wrong, for a sentence on screen: an error's message, else the value as text. */
export function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.split("\n")[0] ?? text
}

export function clock(at: Date, options: Readonly<{ seconds?: boolean }> = {}): string {
  const two = (value: number): string => String(value).padStart(2, "0")
  const base = `${two(at.getHours())}:${two(at.getMinutes())}`
  return options.seconds === true ? `${base}:${two(at.getSeconds())}` : base
}
