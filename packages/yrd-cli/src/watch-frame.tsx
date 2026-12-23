/**
 * What `yrd queue list` and `yrd watch` print around their rows, and THE ONE
 * BAND ORDER of the page.
 *
 * Down the screen: **drafts · waiting · the runner · done**. Within each band
 * the rows are newest first, so TIME decreases going down on both sides of the
 * runner and DISTANCE FROM THE RUNNER IS DISTANCE IN TIME FROM NOW, in both
 * directions. The bottom waiting row is the oldest submission and the front of
 * the line — it goes next; the top done row is what just came out.
 *
 * Under the title stands the queue line (@i/10-yrd/24196): how many changes
 * wait and why the line is not moving, read from the whole reading whatever a
 * selector narrowed the table to, as the stop is.
 */

import type { ReactNode } from "react"
import { Box, Text } from "silvery"
import type { GitObservation, OverrideFact, Row, StopFact } from "@yrd/queue-core"
import { STATE_WORDS, clock, displayState, mediaDuration } from "./watch-format.ts"
import { RunnerRow, clockOf, type ListLayout } from "./watch-list.tsx"
import { lineOf, runnerOf } from "./watch-runner-reading.ts"
import type { RunnerFacts, RunnerLine } from "./watch-runner.ts"
import { TitledBox } from "./watch-primitives.tsx"
import type { WatchRow } from "./watch-rows.ts"
import { shownQueueAddress } from "./address.ts"

/** Everything one reading of the queue puts on the page. */
export type WatchSnapshot = Readonly<{
  /** Current generic observation; no result survives a failed refresh. */
  observation?: GitObservation
  /** The stored queue key (`github.com/beorn/hh#main`, or v2 for a # branch). */
  queue: string
  /** The branch the queue writes. */
  branch: string
  /** The pause line, when the queue is paused. */
  pause?: string
  /** Where the run journal was looked for and why there was none — never a blank where a fact belongs. */
  journalAbsent?: string
  rows: readonly WatchRow[]
  /** Every row of the reading, whatever a selector narrowed `rows` to: the queue line and the RUNNER box count the queue. */
  unfiltered: readonly WatchRow[]
  /** What the RUNNER box shows: the newest run journal and its process, read on the queue's own machine. */
  runner?: RunnerFacts
  /** The instant this reading was made; every age on the page counts to it. */
  at: Date
  /** The stop that stands, as the reading derived it (queue-core `stopFact`); null or absent while the line runs. */
  stopped?: StopFact | null
  /** The merge-check override table (25296): a check held off shows in the queue line while it is. */
  overrides?: readonly OverrideFact[]
  /** How many drafts have a head this repository has not read, and how many older ones were folded into a count. */
  drafts?: Readonly<{ unread: number; older?: number }>
  /** This host's standing submit requests, which no round has imported yet: the intake side of the queue line. */
  requested?: number
}>

/** One loud line above the title: the pause record's own sentence, said exactly once on the page. */
export function LoudPause({ snapshot }: { snapshot: Pick<WatchSnapshot, "pause"> }) {
  return snapshot.pause === undefined ? null : (
    <Text bold color="$fg-warning" wrap="truncate">
      {snapshot.pause}
    </Text>
  )
}

/**
 * The queue line: `5 waiting: 2 merging, 2 queued, 1 stuck · checking
 * task/x for 3:21 · line stopped at task/s since 11:54 · last merge 11:56
 * (task/y) · 2 drafts (7d), 1 not yet read`.
 *
 * It never wraps. Past its width it drops, in order: the drafts, the
 * breakdown, the last merge's branch, the last merge, the times, the branch
 * and actor names. The waiting count, the check and the stop never drop
 * entirely. The stop is the reading's own (`stopped`, queue-core `stopFact`):
 * a stuck stop names the change it waits on, and an operator's pause names
 * none and says who paused.
 *
 * A standing submit request is not a published row, so `waiting` never counts
 * it; the line says its own count beside the waiting changes (47524) instead
 * of drawing "0 waiting" over a backlog the intake has not taken in.
 */
export function queueLine(snapshot: WatchSnapshot, now: Date, width: number): string {
  const { held, waiting } = lineOf(snapshot.unfiltered)
  const breakdownCounts = new Map<string, number>()
  for (const key of ["merging", "queued", "stuck"] as const) {
    const n = waiting.filter((row) => displayState(row) === key).length
    if (n === 0) continue
    const label = STATE_WORDS[key].word
    breakdownCounts.set(label, (breakdownCounts.get(label) ?? 0) + n)
  }
  const breakdown = [...breakdownCounts.entries()].map(([word, count]) => `${String(count)} ${word}`).join(", ")
  const stop = snapshot.stopped ?? undefined
  const merged = snapshot.unfiltered
    .flatMap(({ row }) => {
      const at = row.state === "merged" ? clockOf(row) : undefined
      return at === undefined ? [] : [{ at, branch: row.branch }]
    })
    .sort((left, right) => right.at.getTime() - left.at.getTime())[0]
  // The rows are the last day's drafts; the week's older ones folded into a
  // count still count here, so the total says every draft (25424).
  const drafted =
    new Set(
      snapshot.unfiltered
        .filter(({ row }) => row.state === "draft" && row.at !== undefined)
        .map(({ row }) => `${row.branch}@${row.head}`),
    ).size + (snapshot.drafts?.older ?? 0)
  const unread = snapshot.drafts?.unread ?? 0
  const requested = snapshot.requested ?? 0
  const draftWord = STATE_WORDS.draft.word
  const drafts =
    drafted === 0 && unread === 0
      ? undefined
      : `${String(drafted)} ${draftWord}${drafted === 1 ? "" : "s"} (7d)` +
        (unread === 0 ? "" : `, ${String(unread)} not yet read`)
  // Each level drops one more part: 1 the drafts, 2 the breakdown, 3 the last merge's branch, 4 the last
  // merge, 5 the times, 6 the names.
  const at = (level: number): string => {
    const times = level < 5
    const names = level < 6
    const parts = [
      `${String(waiting.length)} ${STATE_WORDS.waiting.word}${level < 2 && breakdown !== "" ? `: ${breakdown}` : ""}`,
    ]
    if (requested > 0) parts.push(`${String(requested)} not yet taken in`)
    if (held?.live !== undefined) {
      const ran = mediaDuration(now.getTime() - held.live.since.getTime())
      parts.push(`${STATE_WORDS.checking.word}${names ? ` ${held.branch}` : ""}${times ? ` for ${ran}` : ""}`)
    }
    if (stop !== undefined) {
      const since = times ? ` since ${clock(new Date(stop.since))}` : ""
      if (stop.change === null) {
        parts.push(`paused${since}${names && stop.by !== "" ? ` by ${stop.by}` : ""}`)
      } else {
        const branch = stop.change.slice(0, stop.change.lastIndexOf("@"))
        parts.push(`line stopped${names ? ` at ${branch}` : ""}${since}`)
      }
    }
    // A merge check an override holds off, and one whose override expired: as
    // loud as the stop, at every level, because a check that is not running is
    // the fact a reader most needs (25296 C5).
    for (const off of snapshot.overrides ?? []) {
      const until = times ? ` ${clock(new Date(off.until))}` : ""
      parts.push(off.state === "active" ? `${off.check} OFF until${until}` : `${off.check} override expired${until}`)
    }
    if (merged !== undefined && level < 4) {
      parts.push(`last merge ${clock(merged.at)}${level < 3 ? ` (${merged.branch})` : ""}`)
    }
    if (drafts !== undefined && level < 1) parts.push(drafts)
    return parts.join(" · ")
  }
  for (let level = 0; level < 6; level += 1) {
    const line = at(level)
    if (line.length <= width) return line
  }
  return at(6)
}

/** The queue line on its own row, under the title. */
export function QueueLine({ snapshot, columns }: { snapshot: WatchSnapshot; columns: number }) {
  return (
    <Box height={1} flexShrink={0} minWidth={0} overflow="hidden" paddingX={1}>
      <Text wrap="truncate">{queueLine(snapshot, snapshot.at, columns - 2)}</Text>
    </Box>
  )
}

/** Which band a row falls in, top to bottom; the RUNNER box stands between waiting and done. */
export function bandOf(row: Pick<Row, "state" | "position">): "drafts" | "waiting" | "done" {
  if (row.state === "draft") return "drafts"
  if (row.position !== undefined || row.state === "queued" || row.state === "stuck") {
    return "waiting"
  }
  return "done"
}

/**
 * The rows in band order, each band newest first.
 *
 * Waiting is the one band whose order is not already the reading's: `list()`
 * puts the line in position order, front first, and the page puts the front of
 * the line at the BOTTOM, against the runner, because that is the row that
 * goes next. A stuck change stopped the line, so it stands at the front and
 * lands directly above the runner without a rule of its own.
 */
export function bandedRows(rows: readonly WatchRow[]): readonly WatchRow[] {
  const of = (band: ReturnType<typeof bandOf>) => rows.filter((item) => bandOf(item.row) === band)
  const waiting = [...of("waiting")].sort((left, right) => (right.row.position ?? 0) - (left.row.position ?? 0))
  return [...of("drafts"), ...waiting, ...of("done")]
}

/**
 * What the line does and in which colour, for the top line and the RUNNER box.
 * RUNNING only for a beating service or a live run (CTO 693b0a69, bead 25500);
 * otherwise STOPPED, or PAUSED when the queue is held.
 */
export function lineStatus(
  snapshot: WatchSnapshot,
  line: Pick<RunnerLine, "state">,
): Readonly<{ word: "RUNNING" | "PAUSED" | "STOPPED"; color: string }> {
  const held = snapshot.pause !== undefined || (snapshot.stopped !== undefined && snapshot.stopped !== null)
  if (held || line.state === "paused" || line.state === "stuck") return { word: "PAUSED", color: "$fg-warning" }
  const isRunning = snapshot.runner?.service.kind === "beating" || snapshot.runner?.latest?.alive === true
  return isRunning ? { word: "RUNNING", color: STATE_WORDS[line.state].color } : { word: "STOPPED", color: "$fg-error" }
}

/** The RUNNER box, its title and border wearing the runner state's colour (items 7, 27). */
export function RunnerBox({
  snapshot,
  layout,
  formatCommand,
}: {
  snapshot: WatchSnapshot
  layout: ListLayout
  formatCommand?: (argv: readonly string[]) => string
}) {
  const line = runnerOf(snapshot, snapshot.at, formatCommand)
  const { word } = STATE_WORDS[line.state]
  // STATUS already says the word the duration opens with ("idle 13:38").
  const duration = (line.duration ?? "").replace(`${word} `, "")
  const service = snapshot.runner?.service.kind === "beating" ? snapshot.runner.service : undefined
  const readFailure = service?.readFailure
  // The box has its own cell widths: the runner's words ("provisioning 0:00") must not widen every row's columns.
  const statusWidth = word.length + 2
  const agentWidth = layout.agentWidth === 0 ? 0 : (line.by ?? "").length
  const ageRunWidth = duration.length
  const given = layout.statusWidth + layout.agentWidth + layout.ageRunWidth
  const inBox = {
    ...layout,
    statusWidth,
    agentWidth,
    ageRunWidth,
    // Its border and padding take four columns.
    taskWidth: layout.taskWidth + given - (statusWidth + agentWidth + ageRunWidth) - 4,
  }
  return (
    <Box flexDirection="column" flexShrink={0} marginTop={1} marginBottom={1} minWidth={0} width="100%">
      <TitledBox
        title={STATE_WORDS.runner.word}
        titleSuffix={shownQueueAddress(snapshot.queue)}
        borderColor={lineStatus(snapshot, line).color}
      >
        <RunnerRow line={{ ...line, duration }} layout={inBox} />
        {service?.lastDelivery === undefined && service?.lastSweep === undefined ? null : (
          <Text wrap="wrap" minWidth={0}>{`notices: last delivered ${service?.lastDelivery ?? "unknown"}`}</Text>
        )}
        {service?.lastSweep?.kind !== "refused" ? null : (
          <Text color="$fg-error" wrap="wrap" minWidth={0}>
            {`notices stalled since ${service.lastSweep.since}: ${service.lastSweep.reason}`}
          </Text>
        )}
        {readFailure === undefined ? null : (
          <Text color="$fg-error" wrap="wrap" minWidth={0}>
            {`Last round failed reading ${readFailure.ref} (${String(readFailure.count)} consecutive): ${readFailure.error}; service alive, retrying`}
          </Text>
        )}
      </TitledBox>
    </Box>
  )
}

/** The rows under what the reading observed about the remote, when it has something to say. */
export function ListStack({ snapshot, children }: { snapshot: WatchSnapshot; children: ReactNode }) {
  // Nothing to say is said by nothing: the native contract observes the root
  // queue only, every round, and a clean root-v1 round has no notice. A
  // reading that failed is loud.
  const observation = snapshot.observation
  const said =
    observation === undefined ||
    observation.contract === "native" ||
    (observation.outcome === "observed" && (!observation.notices || observation.notices.length === 0))
      ? undefined
      : observation
  const failed = said?.contract === "root-v1" && said.outcome !== "observed"
  return (
    <Box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} minWidth={0}>
      {said === undefined ? null : (
        <Box flexDirection="column" flexShrink={0}>
          <Text {...(failed ? { bold: true, color: "$fg-error" } : {})}>{said.message}</Text>
          {said.notices?.map((notice) => (
            <Text key={notice.id}>{notice.text}</Text>
          ))}
        </Box>
      )}
      {children}
    </Box>
  )
}
