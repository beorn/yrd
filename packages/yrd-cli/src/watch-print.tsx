/**
 * The page plain `yrd list` (= `yrd queue list`) prints: the watch's own
 * screen, once, to a string. The retired CLI drew its one-shot list through
 * silvery's `renderString` (output.tsx at dc1142b3) — a Table with STATE bold
 * in the state's colour, the queue pills and the RUNNER box above it — and the
 * flag day replaced that with a bare line per row. This restores the one-shot
 * print through the SAME components the live pane draws with, so the plain
 * list and the watch cannot show different columns, colours or words for the
 * same change: one renderer, drawn once here and every round there.
 *
 * Reached only through `await import()` from the list command's human path:
 * `--json`, `--version` and every one-shot command that prints no table stay
 * as cold as the cold-graph test pins, and a pipe gets the same page without
 * colour (`plain`), so `yrd list | grep merged` keeps working.
 */

import React from "react"
import { Box, Text, renderString } from "silvery"
import { BandBreakRows, ListStack, LoudPause, QueueLine, bandPlan, bandedRows } from "./watch-frame.tsx"
import { TimeText } from "./watch-primitives.tsx"
import { NowProvider } from "./watch-clock.ts"
import {
  ListHeader,
  ListRow,
  TopLine,
  changesWidth,
  listLayout,
  separatorBefore,
  type LineStatus,
} from "./watch-list.tsx"
import { queueLineStatus, type WatchSnapshot } from "./watch-pane.tsx"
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
  // The bands, their order and their rules all come from watch-frame.tsx: a
  // page that spelled them here is how the pane drifted last time.
  const rows = bandedRows(snapshot.rows, false)
  const queue = { digit: 1, label: shownQueueAddress(snapshot.queue) }
  const roomy = listLayout(rows, terminal, snapshot.at, undefined, queue, { separateColumns: true })
  // CHANGES is as wide as nine rows in ten need: one long title must not leave an empty middle in all the others
  // (operator, 2026-12-22).
  const otherCells = terminal - (roomy.taskWidth ?? 0)
  const widths = rows.map((item) => changesWidth(item.row)).sort((left, right) => left - right)
  const needed = widths[Math.ceil((widths.length * 9) / 10) - 1] ?? 0
  const columns = Math.min(terminal, Math.max(PAGE_MIN_WIDTH, otherCells + needed))
  const layout = { ...roomy, taskWidth: columns - otherCells }
  const plan = bandPlan(rows, columns - 2, "bare")
  return { rows, columns, queue, layout, plan }
}

/** The same page components, with only this batch's rows mounted. */
export function ListingPage({
  snapshot,
  options,
  prepared,
  start = 0,
  end,
}: {
  snapshot: WatchSnapshot
  options: ListingPrintOptions
  prepared?: ReturnType<typeof listingPlan>
  start?: number
  end?: number
}) {
  const { rows, columns, queue, layout, plan } = prepared ?? listingPlan(snapshot, options)
  const stop = end ?? rows.length
  const first = start === 0
  const last = stop === rows.length
  return (
    <NowProvider readAt={snapshot.at} live={false}>
      <Box flexDirection="column" width={columns} minWidth={0}>
        {first ? (
          <>
            {/* The pause rides RUNNER's rail; only a page with no run journal says it up here. */}
            <LoudPause snapshot={snapshot} />
            {/* The queue's own name, as a stranger spells it — the line a logged round's `updated` stamp sits under. */}
            <Text wrap="truncate">{queue.label}</Text>
            <TopLine queues={snapshot.queues} status={printedStatus(snapshot)} />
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
        {/* Drafts, waiting, the runner, done — the one band order (watch-frame.tsx). */}
        <ListStack snapshot={first ? snapshot : { ...snapshot, observation: undefined }}>
          {first ? <ListHeader layout={layout} /> : null}
          {rows.slice(start, stop).map((item, offset) => {
            const index = start + offset
            const separator = separatorBefore(rows, index)
            const key = `${item.row.branch}@${item.row.head}#${item.run?.id ?? item.row.run ?? String(index)}`
            return (
              <Box key={key} flexDirection="column" minWidth={0}>
                <BandBreakRows
                  brk={plan.before.get(index)}
                  snapshot={snapshot}
                  layout={layout}
                  formatCommand={options.formatCommand}
                />
                {separator === undefined ? null : (
                  <Text bold>
                    <TimeText text={separator} />
                  </Text>
                )}
                <ListRow
                  item={item}
                  layout={layout}
                  cursor={false}
                  live={false}
                  queueDigit={queue.digit}
                  queueLabel={queue.label}
                />
              </Box>
            )
          })}
          {last ? (
            <>
              <BandBreakRows
                brk={plan.after}
                snapshot={snapshot}
                layout={layout}
                formatCommand={options.formatCommand}
              />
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
    </NowProvider>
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

/** The top line's status on a print: no reason beside the word, because the LoudPause line above says it in full. */
function printedStatus(snapshot: WatchSnapshot): LineStatus {
  const { reason: _saidAbove, ...status } = queueLineStatus(snapshot, snapshot.at)
  return status
}
