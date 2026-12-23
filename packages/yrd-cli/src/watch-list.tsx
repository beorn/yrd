/**
 * The table `yrd queue list` and `yrd watch` print: its header, one row per run
 * of a change, the runner's row in the same columns, and the top line
 * (watch-redesign items 3, 28, 30–33, 38; 24196):
 *
 *   TIME  RUN    CHANGES                                      STATUS     WHO     AGE / RUN
 *   12:05 #2342  Correct staffing selection task/staffing     ◉ checking @dev/8  4:10 / 0:42
 *   12:10 #2341  Expose close-path option task/close-path     ✓ merged   @dev/2  9:31 / 4:55
 *
 * Every row has ONE clock, the instant its place in its band is ordered by.
 * The STATUS word is the one word table's (watch-words.ts), and the RUNNER's
 * row reads its word from the same table in the same column. Every cell reads
 * the core's `Row` through `WatchRow`; nothing here derives a state.
 */

import React from "react"
import { Box, Text } from "silvery"
import { clocks, type Row } from "@yrd/queue-core"
import type { WatchRow } from "./watch-rows.ts"
import { TimeText } from "./watch-primitives.tsx"
import {
  RUNNER_GLYPH,
  STATE_WORDS,
  ageRunText,
  clock,
  hasWarning,
  runIdentifier,
  stateColor,
  stateGlyph,
  stateWord,
} from "./watch-format.ts"
import { renderRunnerHolds, type RunnerLine } from "./watch-runner.ts"

const TIME_WIDTH = 5

export type ListLayout = Readonly<{
  columns: number
  runWidth: number
  taskWidth: number
  statusWidth: number
  agentWidth: number
  ageRunWidth: number
}>

/** The CHANGES cell's parenthesized suffix: the running check, else a failure's code — status, never identity. */
export function changesSuffix(row: Row): Readonly<{ text: string; color: string }> | undefined {
  if (row.live !== undefined) return { color: "$fg-info", text: row.live.check }
  if (row.state === "failed") return undefined
  if (row.state === "queued" && row.reason?.startsWith("deferred ")) {
    return { color: "$fg-accent", text: row.reason }
  }
  if (row.state === "stuck" && row.reason !== undefined) {
    return { color: "$fg-warning", text: row.reason }
  }
  if (row.state === "cancelled" && row.reason !== undefined) {
    return { color: "$fg-muted", text: row.reason }
  }
  return undefined
}

/**
 * Shortens a string with an ellipsis when it exceeds maxLen (25716).
 * Anything cut ends with an ellipsis.
 */
function truncateWithEllipsis(str: string, maxLen: number): string {
  if (maxLen <= 0) return ""
  if (str.length <= maxLen) return str
  if (maxLen === 1) return "…"
  return `${str.slice(0, maxLen - 1)}…`
}

/** A change's title, marked when it carries a warning: its subject, or what stands in for a subject nobody has read. */
function titleOf(row: Row): string {
  const title =
    row.subject ??
    (row.state === "direct"
      ? (row.reason ?? "")
      : row.state === "draft"
        ? row.at === undefined
          ? "not yet read"
          : row.head.slice(0, 12)
        : `${row.head.slice(0, 12)} (subject not fetched)`)
  return `${hasWarning(row) ? "\u26A0\uFE0E " : ""}${title}`
}

/** How wide a row's CHANGES cell is with nothing cut: its title, its branch and its suffix. */
export function changesWidth(row: Row): number {
  return titleOf(row).length + changesExtrasWidth(row.branch, changesSuffix(row)?.text)
}

function changesExtrasWidth(branch: string, suffix: string | undefined): number {
  return (branch.length > 0 ? 1 + branch.length : 0) + (suffix === undefined ? 0 : 3 + suffix.length)
}

/**
 * Allocates display widths for the CHANGES column (25716), when the row does not fit it whole:
 * - Branch name and error each take at most 50% of the column width.
 * - Title keeps the remainder and never less than a third.
 * - Anything cut ends with an ellipsis.
 */
function taskExtrasLayout(
  taskWidth: number,
  branch: string,
  suffixText: string | undefined,
  titleLength: number,
): Readonly<{ displayBranch: string; displaySuffix?: string }> {
  if (titleLength + changesExtrasWidth(branch, suffixText) <= taskWidth) {
    return { displayBranch: branch, displaySuffix: suffixText }
  }
  const minTitle = Math.min(titleLength, Math.ceil(taskWidth / 3))
  const maxAllowedBranch = Math.max(1, Math.floor(taskWidth * 0.5) - 1)
  const maxAllowedSuffix = Math.max(1, Math.floor(taskWidth * 0.5) - 3)

  let displayBranch = truncateWithEllipsis(branch, maxAllowedBranch)
  let displaySuffix = suffixText === undefined ? undefined : truncateWithEllipsis(suffixText, maxAllowedSuffix)

  const branchWidth = displayBranch.length > 0 ? 1 + displayBranch.length : 0
  const suffixWidth = displaySuffix !== undefined ? 3 + displaySuffix.length : 0
  const maxExtrasBudget = Math.max(0, taskWidth - minTitle)

  if (branchWidth + suffixWidth > maxExtrasBudget) {
    const halfBudget = Math.floor(maxExtrasBudget / 2)
    if (branchWidth <= halfBudget) {
      const suffixBudget = maxExtrasBudget - branchWidth
      displaySuffix =
        suffixText !== undefined && suffixBudget > 3 ? truncateWithEllipsis(suffixText, suffixBudget - 3) : undefined
    } else if (suffixWidth <= halfBudget) {
      const branchBudget = maxExtrasBudget - suffixWidth
      displayBranch = branchBudget > 1 ? truncateWithEllipsis(branch, branchBudget - 1) : ""
    } else {
      const branchBudget = halfBudget
      const suffixBudget = maxExtrasBudget - branchBudget
      displayBranch = branchBudget > 1 ? truncateWithEllipsis(branch, branchBudget - 1) : ""
      displaySuffix =
        suffixText !== undefined && suffixBudget > 3 ? truncateWithEllipsis(suffixText, suffixBudget - 3) : undefined
    }
  }

  return { displayBranch, displaySuffix }
}

/** The widths every row and the header share, so they cannot drift. */
export function listLayout(rows: readonly WatchRow[], columns: number, now: Date): ListLayout {
  const statusWidth = Math.max(6, ...rows.map((item) => stateWord(item.row).length + 2))
  const agentWidth = columns < 100 ? 0 : Math.max(5, ...rows.map((item) => (item.row.submitter ?? "—").length))
  // An unnumbered round shows its opaque id, but its column must not consume the task at narrow widths.
  const runWidth = Math.min(
    columns < 80 ? 12 : columns < 120 ? 18 : 24,
    Math.max(3, ...rows.map((item) => runIdentifier(item.run?.id ?? item.row.run, item.run?.number).length)),
  )
  const ageRunWidth = Math.max("AGE / RUN".length, ...rows.map((item) => ageRunText(item.row, now).length))
  const otherCells = TIME_WIDTH + runWidth + statusWidth + ageRunWidth + 5 + (agentWidth > 0 ? 1 + agentWidth : 0)
  return { columns, runWidth, taskWidth: Math.max(12, columns - otherCells), statusWidth, agentWidth, ageRunWidth }
}

/** A row's one clock (queue-core `clocks`): the instant its place in the table is ordered by, which no `now` moves. */
export function clockOf(row: Row): Date | undefined {
  return clocks(row, new Date(0)).clockAt
}

/** The local calendar day a row's instant falls on, for the separators between days. */
function dayOf(at: Date | undefined): string | undefined {
  if (at === undefined) return undefined
  const two = (value: number): string => String(value).padStart(2, "0")
  return `${String(at.getFullYear())}-${two(at.getMonth() + 1)}-${two(at.getDate())}`
}

/** A date separator appears strictly BETWEEN two adjacent rows whose one clock falls on different local days. */
export function separatorBefore(rows: readonly WatchRow[], index: number): string | undefined {
  if (index === 0) return undefined
  const at = (item: WatchRow | undefined): Date | undefined => (item === undefined ? undefined : clockOf(item.row))
  const day = dayOf(at(rows[index]))
  const previous = dayOf(at(rows[index - 1]))
  return day !== undefined && previous !== undefined && day !== previous ? day : undefined
}

/** The top line (ia.md, 24196; 25416; 25630): the queue, what its runner does, and for how long. */
export function TopLine({
  branch,
  word,
  color,
  timer,
}: {
  branch: string
  word: string
  color: string
  timer?: string
}) {
  const running = word === "RUNNING"
  return (
    <Box
      height={1}
      flexDirection="row"
      flexShrink={0}
      minWidth={0}
      overflow="hidden"
      paddingLeft={1}
      paddingRight={1}
      justifyContent="space-between"
      backgroundColor="$bg-inverse"
    >
      <Box flexDirection="row" flexShrink={1} minWidth={0} overflow="hidden" gap={1}>
        <Text color={color} flexShrink={0}>
          {RUNNER_GLYPH}
        </Text>
        <Text bold color="$fg-on-inverse" flexShrink={0}>
          YRD
        </Text>
        <Text bold color={running ? "$fg-on-inverse" : color} flexShrink={0}>
          {running ? "QUEUE" : word}
        </Text>
        <Text color="$fg-on-inverse" wrap="truncate">
          {branch}
        </Text>
      </Box>
      {timer === undefined ? null : (
        <Text color="$fg-on-inverse-muted" flexShrink={0}>
          up {timer}
        </Text>
      )}
    </Box>
  )
}

/**
 * Wraps text into at most two lines by column width, breaking at spaces when possible,
 * without truncating the second line (25630 Row 21).
 */
function wrapTwoLines(text: string, width: number): readonly [string, string?] {
  if (width <= 0 || text.length <= width) return [text]
  const spaceIdx = text.lastIndexOf(" ", width)
  const splitIdx = spaceIdx > 0 ? spaceIdx : width
  const line1 = text.slice(0, splitIdx).trimEnd()
  const line2 = text.slice(splitIdx).trimStart()
  return line2.length > 0 ? [line1, line2] : [line1]
}

/** The column header: the same layout every row uses. */
export function ListHeader({ layout }: { layout: ListLayout }) {
  const label = (text: string): React.ReactElement<React.ComponentProps<typeof Text>> => (
    <Text bold wrap="truncate">
      {text}
    </Text>
  )
  return (
    <Cells layout={layout}>
      {{
        time: label("TIME"),
        run: label("RUN"),
        task: label("CHANGES"),
        status: label("STATUS"),
        agent: label("WHO"),
        ageRun: label("AGE / RUN"),
      }}
    </Cells>
  )
}

/**
 * One row of the table. The STATUS cell — glyph and word — wears the state's
 * colour; the identity and time cells stay default or muted so the one coloured
 * word is what the eye lands on. The change a check holds right now is the
 * exception: its whole row reads in the working colour (@i/10-yrd/24196).
 */
export function ListRow({ item, layout, now }: { item: WatchRow; layout: ListLayout; now: Date }) {
  const { row } = item
  const held = row.live === undefined ? undefined : "$fg-info"
  const color = stateColor(row)
  const suffix = changesSuffix(row)
  const at = clockOf(row)
  const title = titleOf(row)
  const separateLineSuffix =
    row.state === "stuck" &&
    suffix !== undefined &&
    (layout.columns < 100 ||
      taskExtrasLayout(layout.taskWidth, row.branch, suffix.text, title.length).displaySuffix !== suffix.text)
  const { displayBranch, displaySuffix } = taskExtrasLayout(
    layout.taskWidth,
    row.branch,
    separateLineSuffix ? undefined : suffix?.text,
    title.length,
  )
  return (
    <Box flexDirection="column" minWidth={0} width="100%">
      <Cells layout={layout}>
        {{
          time: <TimeText text={at === undefined ? "—" : clock(at)} color={held} />,
          run: (
            <Text color={held ?? "$fg-muted"} wrap="truncate">
              {runIdentifier(item.run?.id ?? row.run, item.run?.number)}
            </Text>
          ),
          task: (
            <Box flexDirection="row" minWidth={0} overflow="hidden">
              <Text color={held} wrap="truncate" minWidth={0}>
                {title}
              </Text>
              {displayBranch === "" ? null : (
                <Text color={held ?? "$fg-muted"} flexShrink={0}>
                  {" "}
                  {displayBranch}
                </Text>
              )}
              {displaySuffix === undefined || suffix === undefined ? null : (
                <Text color={suffix.color} flexShrink={0} wrap="truncate">
                  {" "}
                  ({displaySuffix})
                </Text>
              )}
            </Box>
          ),
          status: (
            <Box flexDirection="row" minWidth={0}>
              <Text color={color} flexShrink={0}>
                {stateGlyph(row)}
              </Text>
              <Text color={color} wrap="truncate">
                {" "}
                {stateWord(row)}
              </Text>
            </Box>
          ),
          agent: (
            <Text color={held ?? "$fg-muted"} wrap="truncate">
              {row.submitter ?? "—"}
            </Text>
          ),
          ageRun: <TimeText text={ageRunText(row, now)} color={held} />,
        }}
      </Cells>
      {separateLineSuffix ? (
        <Box height={1} flexDirection="row" minWidth={0} overflow="hidden">
          <Box width={TIME_WIDTH + 1 + layout.runWidth + 1} flexShrink={0} />
          <Text color={suffix.color} wrap="truncate">
            {stateGlyph(row)} {suffix.text}
          </Text>
        </Box>
      ) : null}
    </Box>
  )
}

/**
 * Splits a runner line's holds text into the status text and the cure command if present,
 * so narrow terminal layouts (under 100 columns) can render the cure on its own line without truncation.
 */
function splitRunnerCure(holds: string): { text: string; cure?: string } {
  for (const pattern of [/^(.*?) · (resume: .*)$/u, /^(.*?) · (start: .*)$/u, /^(.*?) — (fix and .*)$/u]) {
    const [, text, cure] = holds.match(pattern) ?? []
    if (text !== undefined && cure !== undefined) return { text, cure }
  }
  return { text: holds }
}

/**
 * The runner's own row, drawn in the table's columns: TIME is the round's
 * start, STATUS the runner's word from THE ONE WORD TABLE, CHANGES what it
 * holds or why it holds nothing, WHO the held change's submitter, and the last
 * cell how long.
 */
export function RunnerRow({ line, layout }: { line: RunnerLine; layout: ListLayout }) {
  const { color, word } = STATE_WORDS[line.state]
  const parsed = splitRunnerCure(renderRunnerHolds(line.holds))
  const displayText =
    line.state === "stopped"
      ? `YRD STOPPED${parsed.text === "" ? "" : ` ${parsed.text}`}`
      : line.state === "paused" && !parsed.text.startsWith("STOPPED:")
        ? `STOPPED: ${parsed.text}`
        : parsed.text
  const cureText =
    parsed.cure === undefined
      ? undefined
      : parsed.cure.startsWith("resume:")
        ? `to resume: ${parsed.cure.slice(7).trim()}`
        : parsed.cure.startsWith("start:")
          ? `to start: ${parsed.cure.slice(6).trim()}`
          : `to ${parsed.cure}`
  const [taskLine1, taskLine2] = wrapTwoLines(displayText, layout.taskWidth)
  return (
    <Box flexDirection="column" minWidth={0} width="100%">
      <Cells layout={layout}>
        {{
          time: line.at === undefined ? null : <TimeText text={clock(line.at)} color={color} />,
          run: (
            <Text color={color} wrap="truncate">
              {line.at === undefined ? "—" : " "}
            </Text>
          ),
          task: (
            <Box flexDirection="row" minWidth={0} overflow="hidden">
              <Text color={color} minWidth={0}>
                {taskLine1}
              </Text>
            </Box>
          ),
          status: (
            <Box flexDirection="row" minWidth={0}>
              <Text color={color} flexShrink={0}>
                {RUNNER_GLYPH}
              </Text>
              <Text color={color} wrap="truncate">
                {" "}
                {word}
              </Text>
            </Box>
          ),
          agent: (
            <Text color={color} wrap="truncate">
              {line.by ?? " "}
            </Text>
          ),
          ageRun: (
            <Text color={color} wrap="truncate">
              {line.duration ?? " "}
            </Text>
          ),
        }}
      </Cells>
      {taskLine2 === undefined ? null : (
        <Cells layout={layout}>
          {{
            time: null,
            run: <Text> </Text>,
            task: (
              <Text color={color} minWidth={0}>
                {taskLine2}
              </Text>
            ),
            status: null,
            agent: null,
            ageRun: null,
          }}
        </Cells>
      )}
      {cureText === undefined ? null : (
        <Box paddingLeft={TIME_WIDTH + 1} minWidth={0}>
          <Text color={color} minWidth={0} wrap="wrap">
            {cureText}
          </Text>
        </Box>
      )}
    </Box>
  )
}

function fixedTextCell(
  child: React.ReactElement<React.ComponentProps<typeof Text>> | null,
  width: number,
): React.ReactElement {
  // Supplementary runner lines still need their empty WHO column spacer.
  return child === null ? <Box width={width} flexShrink={0} /> : React.cloneElement(child, { width, flexShrink: 0 })
}

function Cells({
  layout,
  children,
}: {
  layout: ListLayout
  children: Readonly<{
    time: React.ReactNode
    run: React.ReactElement<React.ComponentProps<typeof Text>>
    task: React.ReactNode
    status: React.ReactNode
    agent: React.ReactElement<React.ComponentProps<typeof Text>> | null
    ageRun: React.ReactNode
  }>
}) {
  return (
    <Box height={1} width="100%" flexDirection="row" gap={1} minWidth={0} overflow="hidden" paddingRight={1}>
      <Box width={TIME_WIDTH} flexShrink={0}>
        {children.time}
      </Box>
      {fixedTextCell(children.run, layout.runWidth)}
      <Box flexGrow={1} flexBasis={0} minWidth={12}>
        {children.task}
      </Box>
      <Box width={layout.statusWidth} flexShrink={0} flexDirection="row">
        {children.status}
      </Box>
      {layout.agentWidth === 0 ? null : fixedTextCell(children.agent, layout.agentWidth)}
      <Box width={layout.ageRunWidth} flexShrink={0} justifyContent="flex-end">
        {children.ageRun}
      </Box>
    </Box>
  )
}
