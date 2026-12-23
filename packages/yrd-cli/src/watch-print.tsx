/**
 * The page `yrd queue list` (= `yrd list`) prints once and `yrd watch` prints
 * every round, drawn to a string.
 *
 * Reached only through `await import()` from the list command's human path:
 * `--json`, `--version` and every one-shot command that prints no table stay
 * as cold as the cold-graph test pins, and a pipe gets the same page without
 * colour (`plain`), so `yrd list | grep merged` keeps working.
 */

import React from "react"
import { Box, Text, renderString } from "silvery"
import {
  ListStack,
  LoudPause,
  QueueLine,
  RunnerBox,
  bandOf,
  bandedRows,
  lineStatus,
  type WatchSnapshot,
} from "./watch-frame.tsx"
import { TimeText } from "./watch-primitives.tsx"
import { ListHeader, ListRow, TopLine, changesWidth, listLayout, separatorBefore } from "./watch-list.tsx"
import { formatHms, toHms } from "./watch-format.ts"
import { runnerOf } from "./watch-runner-reading.ts"
import { shownQueueAddress } from "./address.ts"

export type ListingPrintOptions = Readonly<{
  /** The terminal's width: the page is as wide as most of its rows need, and never wider than this. */
  columns: number
  /** Colour on a terminal; a pipe or a test gets the same page without ANSI. */
  color: boolean
  /** What was queried and what was left out, when a filter narrowed the rows — said above the table. */
  scope?: string
  /** The one-row notices `queue list <branch>` prints under a single match: the notice and the clocks. */
  trailer?: readonly string[]
  /** Viewer-local executable, cwd and selected queue; never persisted in a reading. */
  formatCommand?: (argv: readonly string[]) => string
}>

/** The page's least width where the terminal has it: room for the queue line and the RUNNER box over short rows. */
const PAGE_MIN_WIDTH = 120

function listingPlan(snapshot: WatchSnapshot, options: ListingPrintOptions) {
  const terminal = Math.max(40, options.columns)
  const rows = bandedRows(snapshot.rows)
  const roomy = listLayout(rows, terminal, snapshot.at)
  const otherCells = terminal - roomy.taskWidth
  const widths = rows.map((item) => changesWidth(item.row)).sort((left, right) => left - right)
  const nineInTenNeed = widths[Math.ceil((widths.length * 9) / 10) - 1] ?? 0
  const columns = Math.min(terminal, Math.max(PAGE_MIN_WIDTH, otherCells + nineInTenNeed))
  return {
    rows,
    columns,
    layout: { ...roomy, taskWidth: columns - otherCells },
    drafts: rows.some((item) => bandOf(item.row) === "drafts"),
    runnerAt: rows.filter((item) => bandOf(item.row) !== "done").length,
  }
}

/** The page's lines from row `start` to row `end`: the first batch opens it, the last one closes it. */
function ListingPage({
  snapshot,
  options,
  prepared: { rows, columns, layout, drafts, runnerAt },
  start,
  end,
}: {
  snapshot: WatchSnapshot
  options: ListingPrintOptions
  prepared: ReturnType<typeof listingPlan>
  start: number
  end: number
}) {
  const first = start === 0
  const last = end === rows.length
  const runner = <RunnerBox snapshot={snapshot} layout={layout} formatCommand={options.formatCommand} />
  return (
    <Box flexDirection="column" width={columns} minWidth={0}>
      {first ? (
        <>
          <LoudPause snapshot={snapshot} />
          <Text wrap="truncate">{shownQueueAddress(snapshot.queue)}</Text>
          <TopLine branch={snapshot.branch} {...topLine(snapshot)} />
          <QueueLine snapshot={snapshot} columns={columns} />
          {snapshot.journalAbsent === undefined ? null : (
            <Text color="$fg-muted" wrap="wrap">
              {snapshot.journalAbsent}
            </Text>
          )}
          {options.scope === undefined ? null : (
            <Text color="$fg-muted" wrap="wrap">
              {options.scope}
            </Text>
          )}
        </>
      ) : null}
      <ListStack snapshot={first ? snapshot : { ...snapshot, observation: undefined }}>
        {first ? <ListHeader layout={layout} /> : null}
        {rows.slice(start, end).map((item, offset) => {
          const index = start + offset
          const separator = separatorBefore(rows, index)
          const key = `${item.row.branch}@${item.row.head}#${item.run?.id ?? item.row.run ?? String(index)}`
          return (
            <Box key={key} flexDirection="column" minWidth={0}>
              {drafts && index === 0 ? (
                <Text color="$fg-muted" wrap="truncate">
                  {"─".repeat(columns - 2)}
                </Text>
              ) : null}
              {index === runnerAt ? runner : null}
              {separator === undefined ? null : (
                <Text bold>
                  <TimeText text={separator} />
                </Text>
              )}
              <ListRow item={item} layout={layout} now={snapshot.at} />
            </Box>
          )
        })}
        {last ? (
          <>
            {runnerAt === rows.length ? runner : null}
            {rows.length === 0 ? <Text color="$fg-muted">nothing in line</Text> : null}
            {(options.trailer ?? []).map((line) => (
              <Text key={line} wrap="wrap">
                {line}
              </Text>
            ))}
            {options.scope === undefined ? (
              // A draft is a row and no change: the queue line counts the drafts.
              <Text color="$fg-muted">{`${String(rows.filter((item) => item.row.state !== "draft").length)} change(s) · ${String(rows.filter((item) => item.row.state === "draft").length)} draft(s) · one row each`}</Text>
            ) : null}
          </>
        ) : null}
      </ListStack>
    </Box>
  )
}

/** The page as text: ANSI when `color`, plain otherwise; every row present, none scrolled away. */
export async function printListing(snapshot: WatchSnapshot, options: ListingPrintOptions): Promise<string> {
  const prepared = listingPlan(snapshot, options)
  const observationLines =
    snapshot.observation === undefined
      ? []
      : [snapshot.observation.message, ...snapshot.observation.notices.map((notice) => notice.text)]
  const extraLines = observationLines
    .concat(options.scope === undefined ? [] : [options.scope])
    .concat(snapshot.journalAbsent === undefined ? [] : [snapshot.journalAbsent])
    .concat(options.trailer ?? [])
    .flatMap((text) => text.split("\n"))
    .reduce((lines, text) => lines + Math.ceil(text.length / Math.max(38, options.columns - 2)) + 1, 0)
  const parts: string[] = []
  // The completed bands can span thousands of rows. Keep each tree and frame
  // bounded, while using the whole page's widths, band plan and date neighbors.
  // Frozen 1,487 rows: +133 MB peak (+77 MB after), 5.93 CPU s versus 7.53 s unbatched.
  const batchRows = 32
  for (let start = 0; start < Math.max(1, prepared.rows.length); start += batchRows) {
    const end = Math.min(start + batchRows, prepared.rows.length)
    const text = await renderString(
      <ListingPage snapshot={snapshot} options={options} prepared={prepared} start={start} end={end} />,
      {
        height: (end - start) * 2 + 40 + (start === 0 ? extraLines : 0),
        plain: !options.color,
        width: prepared.columns,
      },
    )
    parts.push(text)
  }
  return parts.join("\n").replace(/\s+$/u, "")
}

/** What the line does and for how long it has done it. */
function topLine(snapshot: WatchSnapshot): Readonly<{ word: string; color: string; timer?: string }> {
  const line = runnerOf(snapshot, snapshot.at)
  const { word, color } = lineStatus(snapshot, line)
  const service = snapshot.runner?.service
  const since =
    word === "PAUSED"
      ? snapshot.stopped?.since
      : word === "STOPPED"
        ? service?.kind === "stopped"
          ? service.since
          : undefined
        : ((service?.kind === "beating" ? service.since : undefined) ?? snapshot.runner?.latest?.startedAt)
  if (since !== undefined) return { word, color, timer: formatHms(snapshot.at.getTime() - new Date(since).getTime()) }
  const said = word === "STOPPED" ? undefined : line.duration?.match(/\b\d+:\d+(?::\d+)?\b/u)?.[0]
  return { word, color, ...(said === undefined ? {} : { timer: toHms(said) }) }
}
