/**
 * The watch's interactive pane: the queue's table on one side, one change
 * opened on the other, refreshing itself until the reader leaves or the change
 * they named ends. The operator's screen (watch-redesign items 1–39, the
 * detail in `watch-detail.tsx`, the table in `watch-list.tsx`), rebuilt on the
 * queue core's `Row`.
 *
 * Three loaders, and the pane reads nothing itself:
 *
 * - `load({ draftWindow })` — the table, every interval, with the drafts of
 *   the window the reader chose; `w` asks for the other window at once.
 * - `open(row)` — one change's detail, for the row under the cursor only.
 *   Called again every round while that change is in line or under a check
 *   (its journal advances under an unmoving tip, so a key on the tip alone
 *   would freeze the step lines for the whole run — item 16 recreated); held
 *   once it has ended. The cache keeps the selection and one row back, keyed
 *   by `watchRowKey`, because the default table has one row per run and two
 *   rows of one change open two details.
 * - `loadDiff(row)` — the unified diff, only when the fold opens.
 *
 * A draft (a head at the remote nobody submitted) has no records, no checks
 * and no diff to read: its row and its detail are drawn from the snapshot
 * alone, and none of the three loaders is called for it (@i/10-yrd/24196).
 *
 * Nothing here writes; nothing here derives a change's state, which
 * `readChange` alone does. The 1-second clock lives in `NowProvider` and is
 * read by the leaves that format a relative time, so a tick re-renders those
 * cells and nothing else.
 *
 * A round that fails does not end the watch. The queue is read through a
 * shared refs store that other commands fetch into at the same time, and one
 * such collision (`cannot lock ref … is at X but expected Y`) took the pane
 * down 32 minutes into a soak on 2026-09-05. The retired pane said a failed
 * read in its footer and retried; this one does the same: the table keeps the
 * last reading, a warning line names the failure and the reading's time, and
 * the next round tries again. A failed detail read is said in the detail pane
 * the same way. Both are loud; neither is fatal.
 *
 * The cursor is a ROW, not an index (the retired pane's fixed-row mode): once
 * the operator moves off the top or opens a change, the cursor follows that
 * row's identity (`watchRowKey`) through every re-sort, so an open detail never
 * swaps to whatever row the table moved into its place. At the top with nothing
 * opened it follows the newest row. A row that left the table is said in a
 * warning line, and the cursor stays on its neighbour.
 *
 * Keys: `q` leaves · `Enter`/`Space` opens the change · `Escape` closes it ·
 * `Home` follows the newest rows again · `←`/`→` move between the detail's tabs ·
 * `v` folds the diff · `o r d f` show one status bucket, `O R D F` toggle one,
 * `a` shows everything · `w` lists the drafts of the last seven days or every
 * draft · `1`–`9` toggle a queue's pill · `?` this help. The
 * cancel key is NOT ported: a running change is stopped by moving its branch
 * or pausing the queue (S2.2).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"
import {
  Box,
  ListView,
  ModalDialog,
  DISCLOSURE_MARKERS,
  ModalOverlay,
  Screen,
  SplitPane,
  Text,
  TextInput,
  clampSplitPaneRatio,
  resolveSplitPaneLayout,
  useInput,
  useScopeEffect,
  useTerminalFocused,
  useWindowSize,
  type ListViewHandle,
} from "silvery"
import type { GitObservation, JournalCommand, OverrideFact, Row, StopFact } from "@yrd/queue-core"
import { NowProvider, useMinute, useNow } from "./watch-clock.ts"
import {
  RUNNER_GLYPH,
  STATE_WORDS,
  clock,
  firstLine,
  formatHms,
  legendLines,
  mediaDuration,
  runShortName,
  stateGlyph,
  toHms,
} from "./watch-format.ts"
import {
  WatchDetail,
  commandKey,
  commandsOfTab,
  isRoundInFlight,
  runnerDetailFromSnapshot,
  type ChangeDetail,
  type DiffText,
} from "./watch-detail.tsx"
import {
  BUCKETS,
  ListHeader,
  ListRow,
  StatusPills,
  TopLine,
  bucketOf,
  clockOf,
  listLayout,
  separatorBefore,
  type DraftWindow,
  type LineStatus,
  type StatusBucket,
  type WatchQueue,
} from "./watch-list.tsx"
import { watchRowKey, type WatchRow } from "./watch-rows.ts"
import { StatsBox } from "./watch-boxes.tsx"
import {
  BandBreakRows,
  ListStack,
  LoudPause,
  RunnerTitledBox,
  bandHeight,
  bandOf,
  bandPlan,
  bandedRows,
  draftsSaid,
  lineOf,
  runnerOf,
  type Band,
  type BandPlan,
} from "./watch-frame.tsx"
import { TimeText } from "./watch-primitives.tsx"
import type { RunnerFacts, RunnerLine } from "./watch-runner.ts"
import { decisionsOfRows, lastDayBucket, statsSummary, type RunDecision } from "./watch-stats.ts"
import { formatStoredQueueAddress, parseQueueAddress, parseRunAddress } from "./address.ts"

type ResolvedWatchRun = Readonly<{ canonical: string; id: string; number: number; startedAt?: string }>

function RunAddressDialog({
  value,
  onChange,
  onSubmit,
  onClose,
  error,
}: {
  value: string
  onChange: (value: string) => void
  onSubmit: (value: string) => void
  onClose: () => void
  error?: string
}) {
  return (
    <ModalOverlay onClose={onClose}>
      <ModalDialog
        title="Run address"
        width={110}
        height={error === undefined ? 10 : 14}
        footer={
          error === undefined ? (
            "Enter to navigate · Escape to close"
          ) : (
            <Text color="$fg-error" wrap="wrap">
              {error}
            </Text>
          )
        }
      >
        <TextInput
          prompt="> "
          placeholder="#7 or host/path@branch#7"
          isActive
          value={value}
          onChange={onChange}
          onSubmit={onSubmit}
        />
      </ModalDialog>
    </ModalOverlay>
  )
}

type QueueItemContext = { sourceId?: string; snapshot?: WatchSnapshot; digit?: number }
export type WatchPaneItem = QueueItemContext &
  (
    | { kind: "row"; item: WatchRow; key: string }
    | { kind: "runner"; line: RunnerLine; key: string }
    | { kind: "queue"; label: string; key: string }
  )

export function RunnerDetailPane({ snapshot }: { snapshot: WatchSnapshot }) {
  return <WatchDetail runnerSnapshot={snapshot} />
}

/** Everything one reading of the queue put on screen. The pane renders it and reads nothing itself. */
export type WatchSnapshot = Readonly<{
  /** Current generic observation; no result survives a failed refresh. */
  observation?: GitObservation
  /** The stored queue key (`github.com/beorn/hh#main`, or v2 for a # branch). */
  queue: string
  /** The queues on this screen: pre-M8 exactly one. */
  queues: readonly WatchQueue[]
  /** The pause line, when the queue is paused. */
  pause?: string
  /** Where the run journal was looked for and why there was none — never a blank where a fact belongs. */
  journalAbsent?: string
  rows: readonly WatchRow[]
  /**
   * Every row of the reading, whatever a selector narrowed `rows` to: the queue line and the RUNNER box count the
   * queue, not the view, as STATS does. The same rows as `rows` when nothing was selected.
   */
  unfiltered: readonly WatchRow[]
  /** What the RUNNER box shows: the newest run journal and its process, read on the queue's own machine. */
  runner?: RunnerFacts
  /** What the STATS box counts: every decision the run journals on this machine recorded. */
  decisions?: readonly RunDecision[]
  /** The reading holds no ended row before this instant (the read horizon); absent when `--all` read everything. */
  readSince?: Date
  /** The instant this reading was made; every age on screen counts from it. */
  at: Date
  /** The stop that stands, as the reading derived it (queue-core `stopFact`); null or absent while the line runs. */
  stopped?: StopFact | null
  /** The merge-check override table (25296): a check held off shows in the queue line while it is. */
  overrides?: readonly OverrideFact[]
  /** Which drafts the rows list, and how many drafts have a head this repository has not read. */
  drafts?: Readonly<{ window: DraftWindow; unread: number; older?: number }>
  /** This host's standing submit requests, which no round has imported yet: the intake side of the queue line. */
  requested?: number
}>

// The natural sizes the monitor used, and the ratio it settled on: 0.65 is the
// smallest share that still gives the list 24 rows at the 40-row production
// geometry without changing the tier ladder.
const LIST_NATURAL_WIDTH = 140
const DETAIL_NATURAL_WIDTH = 72
const LIST_NATURAL_HEIGHT = 19
const DETAIL_NATURAL_HEIGHT = 12
const DIVIDER_SIZE = 0
const DEFAULT_SPLIT_RATIO = 0.65
export const DETAIL_BG = "$bg-surface-raised"
/** Below this many terminal rows the STATS box would push the table off the screen, so it yields (the retired pane's own rule). */
/** The TIME rows under the counts cost five more; below this height the list keeps them. */

export type WatchTier = "right" | "below" | "full"

/** Where the detail goes at this terminal size, or `full` when there is no room for a split. */
// The STATS box needs rows the list would otherwise have: below 30 rows the
// list keeps them all, below 44 the box drops its TIME rows (item 21).
const STATS_TIME_MIN_ROWS = 44
// Below this many rows the status pills give way first, so the table keeps a
// row under the title, the queue line, the header, a band rule, the runner's
// two rows and the footer. The box the 5 in this sum came from is a row now
// (1 + 1 + 1 + 1 + 2 + 1 = 7, and the pills make 8); the ceiling is left where
// it was, which only means the pills give way a little earlier than they must.
const PILLS_MIN_ROWS = 11

export function watchTier(columns: number, rows: number): WatchTier {
  const layout = resolveSplitPaneLayout({
    availableWidth: columns,
    availableHeight: rows,
    primary: { width: LIST_NATURAL_WIDTH, height: LIST_NATURAL_HEIGHT },
    secondary: { width: DETAIL_NATURAL_WIDTH, height: DETAIL_NATURAL_HEIGHT },
    dividerSize: 1,
    preferredDirection: "row",
  })
  return layout === "row" ? "right" : layout === "column" ? "below" : "full"
}

// Keys in two columns and the legend under them: short and few enough that
// the overlay neither clips nor runs off its own bottom edge at 100x31, the
// narrowest size of the tier ladder.
/** The help dialog's width: the terminal less a margin, and never wider than its longest legend entry needs. */
const HELP_MAX_WIDTH = 120

const HELP = [
  "q            leave the watch                   ?        this help",
  "Enter/Space  open the change                   Escape   close it, or this help",
  "Home         follow the newest rows again      ←/→      move between the tabs",
  "v            fold the diff open or shut        1-9      toggle a queue",
  "o r d f      toggle status filter              a        show everything",
  "s            expand or fold STATS              w        drafts of 7d, or every draft",
  "g            the RUNNER box, then the top      G        the bottom",
  "n            navigate to a numbered run",
  "The watch writes nothing. Stop a change by moving its ref or pausing the queue.",
]

/** A row's detail, read at one instant; held while the change is ended, re-read while it moves. */
type HeldDetail = Readonly<{ key: string; tipAt: number | undefined; detail: ChangeDetail }>

const HELD_DETAILS = 2

export type WatchSource = Readonly<{
  id: string
  label: string
  /** Viewer-local executable/cwd and this source's selected queue; never part of a snapshot. */
  formatCommand?: (argv: readonly string[]) => string
  snapshot?: WatchSnapshot
  error?: string
  load?: (request?: Readonly<{ draftWindow: DraftWindow }>) => Promise<WatchSnapshot>
  open?: (row: WatchRow) => Promise<ChangeDetail>
  loadDiff?: (row: WatchRow) => Promise<DiffText>
  loadCommandOutput?: (command: JournalCommand) => Promise<DiffText>
  resolveRunAddress?: (address: string) => Promise<ResolvedWatchRun>
}>

export type ReadFailure = Readonly<{ at: Date; message: string }>

type WatchPaneProps = {
  snapshot: WatchSnapshot
  formatCommand?: (argv: readonly string[]) => string
  initialKey?: string
  queueShortcuts?: boolean
  initialFailure?: ReadFailure
  readFailure?: ReadFailure
  sources?: readonly WatchSource[]
  /** One reading of the queue, with the drafts of the window asked for. The pane calls it on a timer and on `w`, and never reads anything itself. */
  load?: (request?: Readonly<{ draftWindow: DraftWindow }>) => Promise<WatchSnapshot>
  /** One change's detail, for the row under the cursor. Absent in a test of the table alone. */
  open?: (row: WatchRow) => Promise<ChangeDetail>
  /** The unified diff of one change, read only when its fold opens. */
  loadDiff?: (row: WatchRow) => Promise<DiffText>
  /** One git command's output from the round's raw files, read only when its stage tab opens (25441). */
  loadCommandOutput?: (command: JournalCommand) => Promise<DiffText>
  resolveRunAddress?: (address: string) => Promise<ResolvedWatchRun>
  onNavigateRun?: (address: string) => Promise<void>
  navigationSerial?: number
  intervalMs?: number
  unfocusedIntervalMs?: number
  focused?: boolean
  now?: Date
  /** False in a test or a single frame: the tick that ages the screen stands still and nothing pulses. */
  live?: boolean
  /** Called with the ending's code when every watched change has ended, so the command can exit with it. */
  onEnding?: (code: 0 | 1 | 2) => void
}

/** Source-specific queue authority wins; the pane supplies context only when the source has none. */
function viewerFormatCommand(source: WatchSource | undefined, fallback: WatchPaneProps["formatCommand"]) {
  return source?.formatCommand ?? fallback
}

export function WatchPane(props: WatchPaneProps) {
  const source = props.sources?.length === 1 ? props.sources[0] : undefined
  if (source !== undefined) {
    return (
      <Screen>
        <SingleWatchPane
          {...props}
          snapshot={source.snapshot ?? props.snapshot}
          source={source}
          initialFailure={
            props.initialFailure ?? (source.error === undefined ? undefined : { at: new Date(), message: source.error })
          }
          load={source.load}
          open={source.open}
          loadDiff={source.loadDiff}
          loadCommandOutput={source.loadCommandOutput}
          resolveRunAddress={source.resolveRunAddress}
        />
      </Screen>
    )
  }
  if (props.sources !== undefined && props.sources.length > 0) {
    return (
      <Screen>
        <QueuesWatchPane {...props} sources={props.sources} />
      </Screen>
    )
  }
  return (
    <Screen>
      <SingleWatchPane {...props} />
    </Screen>
  )
}

/** Each declared queue owns one in-flight refresh and its own retry clock. A slow queue never delays another. */
function QueueRefresh({
  source,
  draftWindow,
  intervalMs,
  live,
  onRead,
}: {
  source: WatchSource
  draftWindow: DraftWindow
  intervalMs: number
  live: boolean
  onRead: (id: string, snapshot: WatchSnapshot | undefined, error: string | undefined) => void
}) {
  const inFlight = useRef(false)
  const previous = useRef({ draftWindow, intervalMs })
  useScopeEffect(
    (scope) => {
      if (!live || source.load === undefined) return
      let cancelled = false
      const load = source.load
      const immediate = previous.current.draftWindow !== draftWindow || intervalMs < previous.current.intervalMs
      previous.current = { draftWindow, intervalMs }
      void (async () => {
        let first = true
        while (!cancelled && !scope.signal.aborted) {
          if (!first || !immediate) await scope.sleep(intervalMs)
          first = false
          if (cancelled || scope.signal.aborted) return
          if (inFlight.current) continue
          inFlight.current = true
          try {
            const next = await load({ draftWindow })
            if (!cancelled && !scope.signal.aborted) onRead(source.id, next, undefined)
          } catch (error: unknown) {
            if (!cancelled && !scope.signal.aborted) onRead(source.id, undefined, firstLine(error))
          } finally {
            inFlight.current = false
          }
        }
      })().catch((error: unknown) => {
        if (!cancelled && !scope.signal.aborted) onRead(source.id, undefined, firstLine(error))
      })
      return () => {
        cancelled = true
      }
    },
    [source, draftWindow, intervalMs, live, onRead],
  )
  return null
}

function QueuesWatchPane({
  sources,
  snapshot,
  live = true,
  intervalMs = 5000,
  unfocusedIntervalMs = 30000,
  focused: focusedProp,
  now,
  ...props
}: WatchPaneProps & { sources: readonly WatchSource[] }) {
  const { columns, rows: terminalRows } = useWindowSize()
  const terminalFocused = useTerminalFocused()
  const focused = focusedProp ?? terminalFocused !== false
  const [readings, setReadings] = useState(
    () => new Map(sources.map((source) => [source.id, { snapshot: source.snapshot, error: source.error }])),
  )
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const [focus, setFocus] = useState<{ id: string; rowKey?: string; serial?: number } | undefined>()
  const nextNavigationSerial = useRef(1)
  const [cursorKey, setCursorKey] = useState<string | undefined>()
  const [buckets, setBuckets] = useState<ReadonlySet<StatusBucket>>(new Set(BUCKETS))
  const [statsOpen, setStatsOpen] = useState(false)
  const [draftWindow, setDraftWindow] = useState<DraftWindow>("7d")
  const [addressOpen, setAddressOpen] = useState(false)
  const [addressError, setAddressError] = useState<string | undefined>()
  const [addressValue, setAddressValue] = useState("")
  const listRef = useRef<ListViewHandle | null>(null)
  const onRead = useCallback((id: string, next: WatchSnapshot | undefined, error: string | undefined) => {
    setReadings((was) => {
      const updated = new Map(was)
      updated.set(id, { snapshot: next ?? was.get(id)?.snapshot, error })
      return updated
    })
  }, [])
  const visible = sources
    .filter((source) => !hidden.has(source.id))
    .map((source) => ({ ...source, ...readings.get(source.id), digit: sources.indexOf(source) + 1 }))
  const navigateRun = async (operand: string): Promise<void> => {
    const address = operand.trim()
    let target: (typeof visible)[number] | undefined
    if (address.startsWith("#")) {
      if (focus !== undefined) target = visible.find((source) => source.id === focus.id)
      else if (visible.length === 1) target = visible[0]
      else throw new Error("bare #N needs exactly one selected queue; enter a full remote run address")
    } else {
      const parsed = parseRunAddress(address)
      target = visible.find(
        (source) =>
          source.snapshot !== undefined &&
          parseQueueAddress(source.snapshot.queue).canonical === parsed.queue.canonical,
      )
      if (target === undefined) {
        throw new Error(`${parsed.canonical}: no selected Watch queue matches ${parsed.queue.canonical}`)
      }
    }
    if (target?.resolveRunAddress === undefined) {
      throw new Error(`${target?.label ?? address}: run lookup is unavailable`)
    }
    const found = await target.resolveRunAddress(address)
    const reading = readings.get(target.id)?.snapshot
    const row = reading?.unfiltered.find((item) => (item.run?.id ?? item.row.run) === found.id)
    if (row === undefined) {
      throw new Error(
        `${found.canonical} is known in the run index (${found.id}${found.startedAt === undefined ? "" : `, started ${found.startedAt}`}); detail is unavailable in the current Watch rows`,
      )
    }
    setFocus({ id: target.id, rowKey: watchRowKey(row), serial: nextNavigationSerial.current++ })
  }
  const submitAddress = (address: string): void => {
    void (async () => {
      try {
        await navigateRun(address)
        setAddressError(undefined)
        setAddressOpen(false)
      } catch (error: unknown) {
        setAddressError(firstLine(error))
      }
    })()
  }
  const multiple = visible.length > 1
  const selectedSource = sources.find((source) => source.id === focus?.id)
  const focusedSnapshot = focus === undefined ? undefined : readings.get(focus.id)?.snapshot
  const selectedError = focus === undefined ? undefined : readings.get(focus.id)?.error
  const measured = visible.filter(
    (source) =>
      source.snapshot !== undefined &&
      source.error === undefined &&
      source.snapshot.journalAbsent === undefined &&
      source.snapshot.decisions !== undefined,
  )
  const visibleRows = (reading: WatchSnapshot) =>
    bandedRows(
      reading.rows.filter((item) => buckets.has(bucketOf(item.row))),
      false,
    )
  const decisions = measured.flatMap((source) =>
    source.snapshot === undefined ? [] : decisionsOfRows(visibleRows(source.snapshot)),
  )
  const at =
    now ??
    visible.reduce(
      (latest, source) => (source.snapshot !== undefined && source.snapshot.at > latest ? source.snapshot.at : latest),
      snapshot.at,
    )
  const unmeasured = visible.filter((source) => !measured.includes(source)).map((source) => source.label)
  const measuredRows = measured.flatMap((source) => (source.snapshot === undefined ? [] : visibleRows(source.snapshot)))
  const waiting = measured.reduce(
    (count, source) =>
      count + (source.snapshot === undefined ? 0 : lineOf(visibleRows(source.snapshot)).waiting.length),
    0,
  )
  const statsLine =
    statsSummary(
      {
        drafts: draftsSaid(measuredRows, {
          window: draftWindow,
          unread: measured.reduce((count, source) => count + (source.snapshot?.drafts?.unread ?? 0), 0),
          older: measured.reduce((count, source) => count + (source.snapshot?.drafts?.older ?? 0), 0),
        }),
        waiting,
      },
      measured.length === 0 ? undefined : lastDayBucket(decisions, at),
      unmeasured.length > 0 ? `unmeasured: ${unmeasured.join(", ")}` : undefined,
    ) + (measured.length > 0 && unmeasured.length > 0 ? ` · unmeasured: ${unmeasured.join(", ")}` : "")
  const runnerItems: WatchPaneItem[] = visible.flatMap((source) => {
    const reading = source.snapshot
    if (reading === undefined) return []
    return [
      {
        sourceId: source.id,
        snapshot: reading,
        digit: source.digit,
        kind: "runner",
        line: runnerOf(reading, at, viewerFormatCommand(source, props.formatCommand)),
        key: `${source.id}:runner`,
      } as WatchPaneItem,
    ]
  })
  const taskItems: (WatchPaneItem & { kind: "row" })[] = visible.flatMap((source) => {
    const reading = source.snapshot
    if (reading === undefined) return []
    const context = { sourceId: source.id, snapshot: reading, digit: source.digit }
    const filteredRows = reading.rows.filter((item) => buckets.has(bucketOf(item.row)))
    return filteredRows.map((item) => ({
      ...context,
      kind: "row" as const,
      item,
      key: `${source.id}:${watchRowKey(item)}`,
    }))
  })
  taskItems.sort((a, b) => {
    const aBand = bandOf(a.item.row, false)
    const bBand = bandOf(b.item.row, false)
    const bandOrder: Record<Band, number> = { drafts: 0, waiting: 1, runner: 2, done: 3 }
    if (aBand !== bBand) {
      return bandOrder[aBand] - bandOrder[bBand]
    }
    if (aBand === "waiting") {
      const aPos = a.item.row.position ?? Infinity
      const bPos = b.item.row.position ?? Infinity
      if (aPos !== bPos) return aPos - bPos
    }
    const aTime = clockOf(a.item.row)?.getTime() ?? 0
    const bTime = clockOf(b.item.row)?.getTime() ?? 0
    if (bTime !== aTime) return bTime - aTime
    return (a.digit ?? 0) - (b.digit ?? 0)
  })
  const items: WatchPaneItem[] = [...runnerItems, ...taskItems]
  const rows: readonly WatchRow[] = taskItems.map((item) => item.item)
  const cursor = Math.max(
    0,
    items.findIndex((item) => item.key === cursorKey),
  )
  useInput((input, key) => {
    const character = key.text ?? input
    if (addressOpen) {
      if (key.escape) setAddressOpen(false)
      return undefined
    }
    if (character === "n" && focus === undefined) {
      setAddressError(undefined)
      setAddressValue("")
      setAddressOpen(true)
      return undefined
    }
    if (key.escape && focus !== undefined) {
      setFocus(undefined)
      return undefined
    }
    if (character !== undefined && /^[1-9]$/u.test(character)) {
      const source = sources[Number(character) - 1]
      if (source !== undefined && source.id === focus?.id && !hidden.has(source.id)) setFocus(undefined)
      if (source !== undefined) {
        setHidden((was) => {
          const next = new Set(was)
          if (next.has(source.id)) next.delete(source.id)
          else next.add(source.id)
          return next
        })
      }
      return undefined
    }
    if (character === "w") setDraftWindow((was) => (was === "7d" ? "all" : "7d"))
    if (focus !== undefined) return undefined
    if (character === "q") return "exit"
    if (key.return || character === " ") {
      const item = items[cursor]
      if (item?.sourceId !== undefined && readings.get(item.sourceId)?.snapshot !== undefined) {
        setFocus({ id: item.sourceId, ...(item.kind === "row" ? { rowKey: watchRowKey(item.item) } : {}) })
      }
    }
    if (character === "s") setStatsOpen((was) => !was)
    if (character === "a") {
      setHidden(new Set())
      setBuckets(new Set(BUCKETS))
    }
    const bucket = ({ o: "open", r: "running", d: "done", f: "failed" } as const)[
      character?.toLowerCase() as "o" | "r" | "d" | "f"
    ]
    if (bucket !== undefined) {
      setBuckets((was) => {
        const next = new Set(was)
        if (next.has(bucket)) next.delete(bucket)
        else next.add(bucket)
        return next
      })
    }
    return undefined
  })
  // The existing single-queue pane owns all change details and caches. Remounting for another queue isolates equal change/run identities.
  return (
    <>
      {sources.map((source) => (
        <QueueRefresh
          key={source.id}
          source={source}
          draftWindow={draftWindow}
          intervalMs={focused ? intervalMs : unfocusedIntervalMs}
          live={live}
          onRead={onRead}
        />
      ))}
      {selectedSource !== undefined && focusedSnapshot !== undefined ? (
        <SingleWatchPane
          key={selectedSource.id}
          {...props}
          snapshot={focusedSnapshot}
          source={selectedSource}
          readFailure={selectedError === undefined ? undefined : { at: new Date(), message: selectedError }}
          initialKey={focus?.rowKey}
          navigationSerial={focus?.serial}
          queueShortcuts={false}
          load={undefined}
          open={selectedSource.open}
          loadDiff={selectedSource.loadDiff}
          loadCommandOutput={selectedSource.loadCommandOutput}
          resolveRunAddress={selectedSource.resolveRunAddress}
          onNavigateRun={navigateRun}
          now={now}
          live={live}
        />
      ) : (
        <NowProvider readAt={at} live={live}>
          <Box flexDirection="column" flexGrow={1} minHeight={0}>
            {visible.map((source) =>
              source.snapshot === undefined ? (
                <Text key={source.id} bold color="$fg-warning">
                  {multiple ? `[${source.digit}] ` : ""}YRD {source.label}: unreadable — {source.error}
                </Text>
              ) : (
                <TopLine
                  key={source.id}
                  queue={`${formatStoredQueueAddress(source.snapshot.queue)} (${source.snapshot.queues[0]?.path ?? source.label})`}
                  queueDigit={multiple ? source.digit : undefined}
                  queueFirst
                  status={{
                    ...queueLineStatus(source.snapshot, at, viewerFormatCommand(source, props.formatCommand)),
                    timer: (
                      <LiveStatusTimer
                        snapshot={source.snapshot}
                        fallback={queueLineStatus(source.snapshot, at).timer}
                      />
                    ),
                  }}
                  columns={columns}
                  live={live}
                  onStatusClick={() => setFocus({ id: source.id })}
                />
              ),
            )}
            {visible
              .filter((source) => source.snapshot?.pause !== undefined)
              .map((source) => (
                <Text key={source.id} color="$fg-warning">
                  {source.label}: {source.snapshot?.pause}
                </Text>
              ))}
            <Text color="$fg-muted">
              {" "}
              {statsOpen ? DISCLOSURE_MARKERS.expanded : DISCLOSURE_MARKERS.collapsed} STATS · {statsLine}
            </Text>
            {statsOpen
              ? visible.map((source) => (
                  <Box key={source.id} flexDirection="column">
                    <Text>
                      {multiple ? `[${source.digit}] ` : ""}
                      {source.label}
                      {!measured.includes(source) ? " · unmeasured" : ""}
                    </Text>
                    {measured.includes(source) ? (
                      <StatsBox
                        decisions={source.snapshot === undefined ? [] : decisionsOfRows(visibleRows(source.snapshot))}
                        columns={columns - 2}
                        timeRows={terminalRows >= STATS_TIME_MIN_ROWS}
                        {...(source.snapshot?.readSince === undefined ? {} : { readSince: source.snapshot.readSince })}
                      />
                    ) : null}
                  </Box>
                ))
              : null}
            <Box flexDirection="column" flexGrow={1} minHeight={0} paddingX={1}>
              <Table
                items={items}
                rows={rows}
                columns={columns - 2}
                snapshot={snapshot}
                formatCommand={viewerFormatCommand(
                  sources.find((source) => source.snapshot?.queue === snapshot.queue),
                  props.formatCommand,
                )}
                multipleQueues={multiple}
                empty={visible.length === 0 ? "no queues visible — press a to show all" : "nothing in line"}
                cursor={cursor}
                listRef={listRef}
                active={!addressOpen}
                live={live}
                onCursor={(index) => setCursorKey(items[index]?.key)}
              />
            </Box>
            {visible
              .filter((source) => source.error !== undefined)
              .map((source) => (
                <Text key={source.id} color="$fg-warning">
                  {source.label}: read failed — {source.error}
                  {source.snapshot !== undefined ? `; last good reading ${clock(source.snapshot.at)}` : "; unmeasured"}
                </Text>
              ))}
          </Box>
        </NowProvider>
      )}
      {addressOpen ? (
        <RunAddressDialog
          value={addressValue}
          onChange={setAddressValue}
          onSubmit={submitAddress}
          onClose={() => setAddressOpen(false)}
          error={addressError}
        />
      ) : null}
    </>
  )
}

function SingleWatchPane({
  snapshot,
  formatCommand: suppliedFormatCommand,
  source,
  initialKey,
  navigationSerial,
  queueShortcuts = true,
  initialFailure,
  readFailure: readFailureProp,
  load,
  open,
  loadDiff,
  loadCommandOutput,
  resolveRunAddress,
  onNavigateRun,
  intervalMs = 5000,
  unfocusedIntervalMs = 30000,
  focused: focusedProp,
  now: nowProp,
  live = true,
  onEnding,
}: WatchPaneProps & { source?: WatchSource }) {
  // A declared source can acquire its viewer context after its first read recovers.
  const formatCommand = viewerFormatCommand(source, suppliedFormatCommand)
  const liveNow = useNow()
  const now = nowProp ?? liveNow
  const { columns, rows: terminalRows } = useWindowSize()
  const tier = watchTier(columns, terminalRows)
  const helpWidth = Math.min(columns - 4, HELP_MAX_WIDTH)
  const [shown, setShown] = useState(snapshot)
  useEffect(() => setShown(snapshot), [snapshot])
  const [failure, setFailure] = useState<Error | undefined>(undefined)
  const [internalReadFailure, setInternalReadFailure] = useState<ReadFailure | undefined>(
    initialFailure ?? readFailureProp,
  )
  const readFailure = readFailureProp !== undefined ? readFailureProp : internalReadFailure
  const setReadFailure = setInternalReadFailure
  const [detailFailure, setDetailFailure] = useState<(ReadFailure & { key: string }) | undefined>(undefined)
  const [cursor, setCursor] = useState(0)
  // Start split layouts with their detail visible; later resizes preserve the
  // operator's open/closed choice instead of reopening it behind their back.
  const [opened, setOpened] = useState(() => tier !== "full")
  const [helpOpen, setHelpOpen] = useState(false)
  const [addressOpen, setAddressOpen] = useState(false)
  const [addressError, setAddressError] = useState<string | undefined>()
  const [addressValue, setAddressValue] = useState("")
  const [tab, setTab] = useState<string | undefined>(undefined)
  /** The row the cursor is on, by identity; undefined at the top, following the newest. */
  const [cursorRow, setCursorRow] = useState<WatchRow | undefined>(undefined)
  const [cursorItemKey, setCursorItemKey] = useState<string | undefined>(initialKey)
  const [buckets, setBuckets] = useState<ReadonlySet<StatusBucket>>(new Set(BUCKETS))
  const [visibleQueues, setVisibleQueues] = useState<ReadonlySet<string> | undefined>(undefined)
  const [held, setHeld] = useState<readonly HeldDetail[]>([])
  const [diffOpen, setDiffOpen] = useState(false)
  const [diffs, setDiffs] = useState<ReadonlyMap<string, DiffText>>(new Map())
  // A command's output, once read: its row is written when it has finished, so the file never changes after.
  const [outputs, setOutputs] = useState<ReadonlyMap<string, DiffText>>(new Map())
  const [statsOpen, setStatsOpen] = useState(false)
  const centeredRunner = useRef(initialKey !== undefined)
  const shouldCenterRunner = useRef(false)
  const listRef = useRef<ListViewHandle | null>(null)
  /** The drafts the reader asked for, read by every round: a round begun before `w` must not undo it. */
  const draftWindow = useRef<DraftWindow>(snapshot.drafts?.window ?? "7d")

  const terminalFocused = useTerminalFocused()
  const focused = focusedProp ?? terminalFocused !== false

  const refresh = useCallback(async () => {
    if (load === undefined) return
    const asked = draftWindow.current
    const next = await load({ draftWindow: asked })
    if (asked !== draftWindow.current) return
    setShown(next)
    const code = endingOf(next.rows)
    if (code !== undefined) onEnding?.(code)
  }, [load, onEnding])

  const wasFocusedRef = useRef(focused)
  const isFirstRun = useRef(true)

  // ONE loop, owned by the scope, so leaving the pane stops it. Focus-aware:
  // refresh at once on focus-in, every 5 s while focused, about every 30 s while
  // unfocused, never paused.
  useScopeEffect(
    (scope) => {
      if (load === undefined || !live) return
      const currentInterval = focused ? intervalMs : unfocusedIntervalMs

      void (async () => {
        // Refresh at once on focus-in or if starting with an initialFailure
        if (
          (!isFirstRun.current && focused && !wasFocusedRef.current) ||
          (isFirstRun.current && initialFailure !== undefined)
        ) {
          try {
            await refresh()
            setReadFailure(undefined)
          } catch (error: unknown) {
            if (scope.signal.aborted) return
            setShown(({ observation: _stale, ...current }) => current)
            setReadFailure({ at: new Date(), message: firstLine(error) })
          }
        }
        isFirstRun.current = false
        wasFocusedRef.current = focused

        while (!scope.signal.aborted) {
          await scope.sleep(currentInterval)
          if (scope.signal.aborted) return
          try {
            await refresh()
            setReadFailure(undefined)
          } catch (error: unknown) {
            if (scope.signal.aborted) return
            // Said, not fatal: the table keeps the last reading, the footer
            // names what failed and when, and the next round tries again.
            setShown(({ observation: _stale, ...current }) => current)
            setReadFailure({ at: new Date(), message: firstLine(error) })
          }
        }
      })().catch((error: unknown) => {
        if (scope.signal.aborted) return
        setFailure(error instanceof Error ? error : new Error(String(error)))
      })
    },
    [focused, intervalMs, unfocusedIntervalMs, live, load, refresh, initialFailure],
  )

  // The rows on screen: the status buckets and the queue pills are ON/OFF
  // filters over the one table (items 9, 32); `all` is every one of both. The
  // bands are applied HERE, before the cursor and the detail read an index, so
  // every one of them addresses the sequence the reader is looking at.
  const runner = runnerOf(shown, shown.at, formatCommand)
  const visible = bandedRows(
    shown.rows.filter(
      (item) =>
        buckets.has(bucketOf(item.row)) &&
        (visibleQueues === undefined || shown.queues.length === 0 || visibleQueues.has(shown.queues[0]?.label ?? "")),
    ),
    false,
  )
  // The STATS line (25416): what is in hand now, then the last 24 hours, from the one bucket derivation.
  // With no journal read, the snapshot's decisions are an empty list nobody
  // measured (25520): they read as unmeasured, never as zero merges.
  // Row 20: STATS counts the active set (visible).
  const decisions =
    shown.journalAbsent === undefined && shown.decisions !== undefined ? decisionsOfRows(visible) : undefined
  const statsLine = statsSummary(
    { drafts: draftsSaid(visible, shown.drafts), waiting: lineOf(visible).waiting.length },
    decisions === undefined ? undefined : lastDayBucket(decisions, shown.at),
    shown.journalAbsent,
  )

  const visibleItems: readonly WatchPaneItem[] = useMemo(() => {
    const ofBand = (band: Band) => visible.filter((item) => bandOf(item.row, false) === band)
    const drafts = ofBand("drafts").map((item) => ({ kind: "row" as const, item, key: watchRowKey(item) }))
    const waiting = ofBand("waiting").map((item) => ({ kind: "row" as const, item, key: watchRowKey(item) }))
    const done = ofBand("done").map((item) => ({ kind: "row" as const, item, key: watchRowKey(item) }))
    const runnerItem: WatchPaneItem = {
      kind: "runner",
      line: runner,
      key: "__idle_runner__",
    }
    return [...drafts, ...waiting, runnerItem, ...done]
  }, [visible, runner])

  // Where the cursor's item is NOW; when it left the table, the cursor stays
  // where it was (its neighbour) and the row that left is named below.
  const cursorKey = cursorRow === undefined ? (cursorItemKey ?? undefined) : watchRowKey(cursorRow)
  const keyed = cursorKey === undefined ? -1 : visibleItems.findIndex((item) => item.key === cursorKey)
  const at = keyed >= 0 ? keyed : Math.min(cursor, Math.max(0, visibleItems.length - 1))
  const selectedItem = visibleItems[at]
  const isRunnerSelected = selectedItem?.kind === "runner"
  // The RUNNER's detail is the same pane on the change it holds (25441); with none held it is the runner's own.
  const runnerHolds = isRunnerSelected ? shown.unfiltered.find((item) => item.row.live !== undefined) : undefined
  const selected = selectedItem?.kind === "row" ? selectedItem.item : runnerHolds
  const selectedKey = selected === undefined ? undefined : watchRowKey(selected)
  const vanished = cursorKey !== undefined && keyed < 0 && visibleItems.length > 0 ? cursorRow : undefined

  useEffect(() => {
    if (centeredRunner.current || visibleItems.length === 0) return
    const heldAt = visibleItems.findIndex((item) => item.kind === "row" && item.item.row.live !== undefined)
    const runnerAt = visibleItems.findIndex((item) => item.kind === "runner")

    let i = -1
    if (heldAt >= 0) {
      i = heldAt
    } else if (runnerAt >= 0) {
      i = runnerAt
    } else if (visibleItems.length > 0) {
      i = 0
    }

    if (i < 0) {
      centeredRunner.current = true
      return
    }

    centeredRunner.current = true
    setCursor(i)
    const targetItem = visibleItems[i]
    setCursorItemKey(targetItem?.kind === "row" && i === 0 ? undefined : targetItem?.key)
    setCursorRow(
      targetItem?.kind === "row" && i === 0 ? undefined : targetItem?.kind === "row" ? targetItem.item : undefined,
    )
    listRef.current?.scrollToItem(i, "center")
  }, [visibleItems])

  useEffect(() => {
    if (keyed >= 0 && keyed !== cursor) {
      setCursor(keyed)
    }
  }, [keyed, cursor])
  const label = shown.queues[0]?.label ?? formatStoredQueueAddress(shown.queue)
  // A draft has nothing to load: its detail is drawn from its row.
  const draft = selected?.row.state === "draft" ? selected.row : undefined

  // The detail for the row under the cursor, read only while the detail is
  // open, re-read while the change moves or gains a warning, otherwise held once it ended.
  const heldDetail = held.find((entry) => entry.key === selectedKey)
  const moving = selected !== undefined && (selected.row.position !== undefined || selected.row.live !== undefined)
  const stale =
    selected !== undefined &&
    (heldDetail === undefined ||
      moving ||
      heldDetail.tipAt !== selected.row.at?.getTime() ||
      heldDetail.detail.row.diagnostic !== selected.row.diagnostic ||
      heldDetail.detail.row.revertWarning?.event !== selected.row.revertWarning?.event ||
      // Journal reads allocate fresh objects; compare records, not their allocation identity.
      JSON.stringify(heldDetail.detail.row.diagnostics) !== JSON.stringify(selected.row.diagnostics))
  useEffect(() => {
    if (!opened || open === undefined || selected === undefined || selectedKey === undefined || !stale) return
    if (draft !== undefined) return
    let cancelled = false
    void (async () => {
      try {
        const detail = await open(selected)
        if (cancelled) return
        setHeld((was) =>
          [
            { detail, key: selectedKey, tipAt: selected.row.at?.getTime() },
            ...was.filter((entry) => entry.key !== selectedKey),
          ].slice(0, HELD_DETAILS),
        )
        setDetailFailure((was) => (was?.key === selectedKey ? undefined : was))
      } catch (error: unknown) {
        if (cancelled) return
        // Said in the detail pane, not fatal; the next round reads again.
        setDetailFailure({ at: new Date(), key: selectedKey, message: firstLine(error) })
      }
    })()
    return () => {
      cancelled = true
    }
    // `shown.at` is the round: a new reading re-runs this for a moving change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, open, selectedKey, shown.at, stale])

  // The diff, read once per row when its fold opens.
  useEffect(() => {
    if (!diffOpen || loadDiff === undefined || selected === undefined || selectedKey === undefined) return
    if (draft !== undefined || diffs.has(selectedKey)) return
    let cancelled = false
    void (async () => {
      try {
        const diff = await loadDiff(selected)
        if (cancelled) return
        setDiffs((was) => new Map([...was, [selectedKey, diff]]))
      } catch (error: unknown) {
        if (cancelled) return
        setDiffs(
          (was) => new Map([...was, [selectedKey, { why: error instanceof Error ? error.message : String(error) }]]),
        )
      }
    })()
    return () => {
      cancelled = true
    }
  }, [diffOpen, draft, loadDiff, selected, selectedKey, diffs])

  const roundInFlight = isRoundInFlight(shown, now)
  const currentRunnerDetail = isRunnerSelected && roundInFlight ? runnerDetailFromSnapshot(shown, now) : undefined
  const openedDetail = currentRunnerDetail ?? held.find((entry) => entry.key === selectedKey)?.detail
  useEffect(() => {
    if (loadCommandOutput === undefined || openedDetail === undefined) return
    const missing = commandsOfTab(openedDetail, tab).filter(
      (command) => command.failure === undefined && !outputs.has(commandKey(command)),
    )
    if (missing.length === 0) return
    let cancelled = false
    void (async () => {
      const read = await Promise.all(
        missing.map(async (command): Promise<readonly [string, DiffText]> => {
          try {
            return [commandKey(command), await loadCommandOutput(command)]
          } catch (error: unknown) {
            return [commandKey(command), { why: error instanceof Error ? error.message : String(error) }]
          }
        }),
      )
      if (cancelled) return
      setOutputs((was) => new Map([...was, ...read]))
    })()
    return () => {
      cancelled = true
    }
  }, [loadCommandOutput, openedDetail, tab, outputs])

  const selectOnly = (bucket: StatusBucket): void => {
    setBuckets(new Set([bucket]))
  }
  const toggleBucket = (bucket: StatusBucket): void => {
    setBuckets((was) => {
      const next = new Set(was)
      if (next.has(bucket)) next.delete(bucket)
      else next.add(bucket)
      return next
    })
  }
  const showAll = (): void => {
    setBuckets(new Set(BUCKETS))
    setVisibleQueues(undefined)
  }
  const lastNavigationSerial = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (
      navigationSerial === undefined ||
      navigationSerial === lastNavigationSerial.current ||
      initialKey === undefined
    ) {
      return
    }
    lastNavigationSerial.current = navigationSerial
    const item = shown.unfiltered.find((candidate) => watchRowKey(candidate) === initialKey)
    if (item === undefined) return
    setBuckets(new Set(BUCKETS))
    setVisibleQueues(undefined)
    setCursorRow(item)
    setCursorItemKey(initialKey)
    setOpened(true)
  }, [navigationSerial, initialKey, shown.unfiltered])
  const toggleQueue = (queueLabel: string): void => {
    setVisibleQueues((was) => {
      const every = new Set(shown.queues.map((queue) => queue.label))
      const next = new Set(was ?? every)
      if (next.has(queueLabel)) next.delete(queueLabel)
      else next.add(queueLabel)
      return next.size === every.size ? undefined : next
    })
  }

  // The cursor on one item: the row the reader moved to stays under it, except
  // at the top, where the cursor follows the newest row.
  const pointAt = (index: number): void => {
    setCursor(index)
    const item = visibleItems[index]
    setCursorItemKey(item?.kind === "row" && index === 0 ? undefined : item?.key)
    setCursorRow(item?.kind === "row" && index === 0 ? undefined : item?.kind === "row" ? item.item : undefined)
  }

  const submitAddress = (operand: string): void => {
    void (async () => {
      try {
        if (onNavigateRun !== undefined) await onNavigateRun(operand)
        else {
          if (resolveRunAddress === undefined) {
            throw new Error(`${formatStoredQueueAddress(shown.queue)}: run lookup is unavailable`)
          }
          const found = await resolveRunAddress(operand.trim())
          const item = shown.unfiltered.find((candidate) => (candidate.run?.id ?? candidate.row.run) === found.id)
          if (item === undefined) {
            throw new Error(
              `${found.canonical} is known in the run index (${found.id}${found.startedAt === undefined ? "" : `, started ${found.startedAt}`}); detail is unavailable in the current Watch rows`,
            )
          }
          showAll()
          setCursorRow(item)
          setCursorItemKey(watchRowKey(item))
          setOpened(true)
        }
        setAddressError(undefined)
        setAddressOpen(false)
      } catch (error: unknown) {
        setAddressError(firstLine(error))
      }
    })()
  }

  // The RUNNER box, centred: where `g` goes first and what a click on the top line's status area opens (25416).
  const runnerAt = visibleItems.findIndex((item) => item.kind === "runner")
  const pointAtRunner = (): void => {
    if (runnerAt < 0) return
    pointAt(runnerAt)
    shouldCenterRunner.current = true
    listRef.current?.scrollToItem(runnerAt, "center")
  }

  useEffect(() => {
    if (shouldCenterRunner.current && runnerAt >= 0) {
      shouldCenterRunner.current = false
      listRef.current?.scrollToItem(runnerAt, "center")
    }
  })

  useInput((input, key) => {
    const character = key.text ?? input
    if (addressOpen) {
      if (key.escape) setAddressOpen(false)
      return undefined
    }
    if (character === "n") {
      setAddressError(undefined)
      setAddressValue("")
      setAddressOpen(true)
      return undefined
    }
    if (character === "?") {
      setHelpOpen((was) => !was)
      return undefined
    }
    if (helpOpen) {
      if (key.escape === true) setHelpOpen(false)
      return undefined
    }
    if (character === "q") return "exit"
    if (key.escape === true) {
      setOpened(false)
      return undefined
    }
    if (key.return === true || (character === " " && key.ctrl !== true && key.meta !== true)) {
      setOpened(true)
      // The opened change stays under the cursor whatever the table does.
      setCursorRow(selected)
      setCursorItemKey(selectedItem?.key)
      // A newly opened change lands on ITS newest output, not on whatever tab
      // the previous change happened to leave behind.
      setTab(undefined)
      setDiffOpen(false)
      return undefined
    }
    if (character === "v" && opened) {
      setDiffOpen((was) => !was)
      return undefined
    }
    if (character === "o" || character === "O") toggleBucket("open")
    if (character === "r" || character === "R") toggleBucket("running")
    if (character === "d" || character === "D") toggleBucket("done")
    if (character === "f" || character === "F") toggleBucket("failed")
    if (character === "a") showAll()
    if (character === "s") setStatsOpen((was) => !was)
    // g: the RUNNER box, and from the box the top; G (the list's own key) goes to the bottom (25419).
    if (character === "g") {
      if (runnerAt < 0 || at === runnerAt) {
        pointAt(0)
        listRef.current?.scrollToItem(0, "start")
      } else pointAtRunner()
    }
    if (character === "w" && load !== undefined) {
      // The other window, read now rather than at the next round, outside any redraw.
      const asked: DraftWindow = draftWindow.current === "7d" ? "all" : "7d"
      draftWindow.current = asked
      void (async () => {
        try {
          const next = await load({ draftWindow: asked })
          if (asked !== draftWindow.current) return
          setShown(next)
          setReadFailure(undefined)
        } catch (error: unknown) {
          setReadFailure({ at: new Date(), message: firstLine(error) })
        }
      })()
    }
    if (queueShortcuts && character !== undefined && /^[1-9]$/u.test(character)) {
      const queue = shown.queues[Number(character) - 1]
      if (queue !== undefined) toggleQueue(queue.label)
    }
    return undefined
  })

  // A read that failed is thrown, not swallowed: a watch that quietly kept
  // showing a stale table would be the worst of both, and the error boundary
  // above prints what went wrong.
  if (failure !== undefined) throw failure

  const detail = heldDetail?.detail
  const detailContent = isRunnerSelected ? (
    <WatchDetail
      runnerSnapshot={shown}
      {...(tab === undefined ? {} : { selected: tab })}
      onSelect={setTab}
      outputs={outputs}
    />
  ) : draft !== undefined ? (
    <DraftDetail row={draft} localHead={selected?.localHead} formatCommand={formatCommand} />
  ) : (
    <Box flexDirection="column" flexGrow={1} minHeight={0} minWidth={0}>
      {detailFailure === undefined || detailFailure.key !== selectedKey ? null : (
        <Text bold color="$fg-warning" wrap="truncate">
          {readFailureLine(
            "this change's read",
            detailFailure,
            heldDetail === undefined ? "" : "; the detail shown is the last good read",
          )}
        </Text>
      )}
      <WatchDetail
        detail={detail}
        change={selected?.row}
        joinedRun={selected?.run !== undefined}
        {...(tab === undefined ? {} : { selected: tab })}
        onSelect={setTab}
        diffOpen={diffOpen}
        {...(selectedKey === undefined || !diffs.has(selectedKey) ? {} : { diff: diffs.get(selectedKey) })}
        onToggleDiff={() => {
          setDiffOpen((was) => !was)
        }}
        outputs={outputs}
      />
    </Box>
  )

  const showDetail = opened && (!isRunnerSelected || roundInFlight)
  const isWideSplit = showDetail && tier === "right"

  const detailPane = (
    <Box flexDirection="column" flexGrow={1} minHeight={0} minWidth={0} backgroundColor={DETAIL_BG}>
      {isWideSplit ? null : <Box height={1} flexShrink={0} />}
      {detailContent}
    </Box>
  )

  // The width the list pane gets: the whole terminal, or its share of a split.
  const listColumns = isWideSplit ? Math.floor(columns * DEFAULT_SPLIT_RATIO) : columns
  const list = (
    <ListStack snapshot={shown} paddingX={1}>
      <Table
        items={visibleItems}
        rows={visible}
        columns={listColumns}
        snapshot={shown}
        formatCommand={formatCommand}
        empty={shown.rows.length === 0 ? "nothing in line" : "no change matches the filters"}
        cursor={at}
        listRef={listRef}
        active={!addressOpen && (!showDetail || tier !== "full")}
        live={live}
        onCursor={pointAt}
      />
    </ListStack>
  )

  const topLines = ((shown.queues?.length ?? 0) > 1 ? shown.queues : [undefined]).map((q, idx) => {
    const queueDigit = (shown.queues?.length ?? 0) > 1 ? idx + 1 : undefined
    const queueAddress = q !== undefined ? `${q.label ?? shown.queue}` : formatStoredQueueAddress(shown.queue)
    return (
      <TopLine
        key={`${q?.path ?? shown.queue ?? "queue"}:${q?.branch ?? ""}:${String(idx)}`}
        queueDigit={queueDigit}
        queue={queueAddress}
        status={
          statusTimer(shown, now) !== undefined || Math.max(0, now.getTime() - shown.at.getTime()) > 120_000
            ? {
                ...queueLineStatus(shown, now, formatCommand),
                timer: <LiveStatusTimer snapshot={shown} fallback={queueLineStatus(shown, now).timer} />,
              }
            : queueLineStatus(shown, now, formatCommand)
        }
        columns={isWideSplit ? listColumns : columns}
        live={live}
        onStatusClick={pointAtRunner}
      />
    )
  })

  const topBar = (
    <Box flexDirection="column" flexShrink={0} minWidth={0}>
      {topLines}
      <Box flexDirection="column" flexShrink={0} minWidth={0}>
        <Box
          height={1}
          flexDirection="row"
          justifyContent="space-between"
          paddingLeft={1}
          paddingRight={1}
          minWidth={0}
          overflow="hidden"
        >
          <Box
            flexDirection="row"
            flexShrink={1}
            minWidth={0}
            overflow="hidden"
            onClick={() => {
              setStatsOpen((was) => !was)
            }}
          >
            <Text color="$fg-muted" wrap="truncate">
              {statsOpen ? DISCLOSURE_MARKERS.expanded : DISCLOSURE_MARKERS.collapsed} STATS · {statsLine}
            </Text>
          </Box>
          {terminalRows < PILLS_MIN_ROWS ? null : (
            <StatusPills buckets={buckets} onToggle={toggleBucket} onSelectOnly={selectOnly} />
          )}
        </Box>
        {statsOpen && decisions !== undefined ? (
          <StatsBox
            decisions={decisions}
            columns={(isWideSplit ? listColumns : columns) - 2}
            timeRows={terminalRows >= STATS_TIME_MIN_ROWS}
            {...(shown.readSince === undefined ? {} : { readSince: shown.readSince })}
          />
        ) : null}
      </Box>
      {shown.pause === undefined ? null : <LoudPause snapshot={shown} />}
      {shown.journalAbsent === undefined ? null : (
        <Text color="$fg-muted" wrap="truncate">
          {shown.journalAbsent}
        </Text>
      )}
    </Box>
  )

  const listColumn = (
    <Box flexDirection="column" flexGrow={1} minHeight={0} minWidth={0} height="100%">
      {topBar}
      {list}
    </Box>
  )

  const body =
    tier === "full" || !showDetail ? (
      showDetail ? (
        detailPane
      ) : (
        list
      )
    ) : tier === "below" ? (
      <Box flexDirection="column" flexGrow={1} minHeight={0} minWidth={0}>
        {/* Short lists give their free rows to detail (26242). A long list
            yields at half the height so fixed detail chrome cannot
            consume the entire check-log viewport (24197). */}
        <Box flexGrow={0} flexShrink={1} minHeight={0} maxHeight="50%" minWidth={0}>
          {list}
        </Box>
        <Box flexGrow={1} flexBasis={0} minHeight={DETAIL_NATURAL_HEIGHT} minWidth={0}>
          {detailPane}
        </Box>
      </Box>
    ) : (
      <SplitPane
        direction="row"
        ratio={clampSplitPaneRatio(DEFAULT_SPLIT_RATIO, {
          containerSize: columns,
          dividerSize: DIVIDER_SIZE,
        })}
        dividerSize={DIVIDER_SIZE}
        primary={listColumn}
        secondary={detailPane}
      />
    )

  return (
    <NowProvider readAt={nowProp ?? shown.at} live={live}>
      <Box flexDirection="column" flexGrow={1} minHeight={0} minWidth={0}>
        {isWideSplit ? (
          body
        ) : (
          <>
            {topBar}
            {body}
          </>
        )}
        {/* The loudest bottom-row fact, never hidden: a read that failed, with
            the time of the reading the table still shows. */}
        {readFailure === undefined ? null : (
          <Box height={1} flexShrink={0}>
            <Text bold color="$fg-warning" wrap="truncate">
              {readFailureLine("the queue read", readFailure, `; the table is the ${clock(shown.at)} reading`)}
            </Text>
          </Box>
        )}
        {vanished === undefined ? null : (
          <Box height={1} flexShrink={0}>
            <Text bold color="$fg-warning" wrap="truncate">
              {`⚠︎ the row under the cursor left the table: ${vanished.row.branch}@${vanished.row.head.slice(0, 12)}${
                vanished.run === undefined ? "" : ` ${runShortName(label, vanished.run.id, vanished.run.number)}`
              }; the cursor stays on its neighbour, Home follows the newest again`}
            </Text>
          </Box>
        )}
        {helpOpen ? (
          // An overlay, so the help covers the pane where it stands and moves nothing under it.
          <ModalOverlay
            onClose={() => {
              setHelpOpen(false)
            }}
          >
            <ModalDialog title="yrd watch" width={helpWidth}>
              {HELP.map((line) => (
                <Text key={line}>{line}</Text>
              ))}
              <Text> </Text>
              <Text bold>States</Text>
              {/* Wrapped to the dialog's inside, its padding taken off, so no entry wraps a second time. */}
              {legendLines(helpWidth - 4).map((line, index) => (
                <Text key={`${String(index)}:${line}`}>{line === "" ? " " : line}</Text>
              ))}
            </ModalDialog>
          </ModalOverlay>
        ) : null}
        {addressOpen ? (
          <RunAddressDialog
            value={addressValue}
            onChange={setAddressValue}
            onSubmit={submitAddress}
            onClose={() => setAddressOpen(false)}
            error={addressError}
          />
        ) : null}
      </Box>
    </NowProvider>
  )
}

/**
 * Derive status marker, word, colour and reason for the top line (RUNNING /
 * PAUSED / STOPPED, the 25367 fix-forward). RUNNING only for a beating service
 * or a live run (CTO 693b0a69, bead 25500); otherwise STOPPED,
 * or PAUSED when the queue is held. A stopped line carries only the service's
 * recorded reason, when present; generated diagnostics stay in the runner's
 * detail. A paused line carries its pause sentence. The marker pulses while
 * the line runs or is held with a reason.
 */
export function statusTimer(snapshot: WatchSnapshot, now: Date): string | undefined {
  const runner = runnerOf(snapshot, now)
  const held = snapshot.pause !== undefined || (snapshot.stopped !== undefined && snapshot.stopped !== null)
  const isRunning = snapshot.runner?.service.kind === "beating" || snapshot.runner?.latest?.alive === true
  const word =
    held || runner.state === "paused" || runner.state === "stuck" ? "PAUSED" : isRunning ? "RUNNING" : "STOPPED"

  if (word === "STOPPED") {
    if (snapshot.runner?.service.kind === "stopped" && snapshot.runner.service.since) {
      return formatHms(Math.max(0, now.getTime() - snapshot.runner.service.since.getTime()))
    }
    if (snapshot.stopped?.since) {
      const at = new Date(snapshot.stopped.since)
      if (!Number.isNaN(at.getTime())) return formatHms(Math.max(0, now.getTime() - at.getTime()))
    }
  } else if (word === "PAUSED") {
    if (snapshot.stopped?.since) {
      const at = new Date(snapshot.stopped.since)
      if (!Number.isNaN(at.getTime())) return formatHms(Math.max(0, now.getTime() - at.getTime()))
    }
    if (runner.duration) {
      const match = runner.duration.match(/\b\d+:\d+(?::\d+)?\b/u)
      if (match) return toHms(match[0])
    }
  } else if (word === "RUNNING") {
    const runnerStart =
      (snapshot.runner?.service.kind === "beating" ? snapshot.runner.service.since : undefined) ??
      snapshot.runner?.latest?.startedAt
    if (runnerStart) {
      return formatHms(Math.max(0, now.getTime() - runnerStart.getTime()))
    }
    if (runner.duration) {
      const match = runner.duration.match(/\b\d+:\d+(?::\d+)?\b/u)
      if (match) return toHms(match[0])
    }
  }
  return undefined
}

function LiveStatusTimer({ snapshot, fallback }: { snapshot: WatchSnapshot; fallback?: React.ReactNode }) {
  const now = useNow()
  const timer = statusTimer(snapshot, now)
  const ageMs = Math.max(0, now.getTime() - snapshot.at.getTime())
  const ageText = ageMs > 120_000 ? `(data ${mediaDuration(ageMs)} old)` : undefined

  if (timer === undefined && ageText === undefined) return <>{fallback ?? null}</>
  if (timer !== undefined && ageText !== undefined) {
    return (
      <>
        {timer} <Text color="$fg-on-inverse-muted">{ageText}</Text>
      </>
    )
  }
  if (timer !== undefined) return <>{timer}</>
  return <Text color="$fg-on-inverse-muted">{ageText}</Text>
}

export function queueLineStatus(
  snapshot: WatchSnapshot,
  now: Date,
  formatCommand?: (argv: readonly string[]) => string,
): LineStatus {
  const runner = runnerOf(snapshot, now, formatCommand)
  const held = snapshot.pause !== undefined || (snapshot.stopped !== undefined && snapshot.stopped !== null)
  const isRunning = snapshot.runner?.service.kind === "beating" || snapshot.runner?.latest?.alive === true
  const word =
    held || runner.state === "paused" || runner.state === "stuck" ? "PAUSED" : isRunning ? "RUNNING" : "STOPPED"

  const timer = statusTimer(snapshot, now)
  const ageMs = Math.max(0, now.getTime() - snapshot.at.getTime())
  const ageText = ageMs > 120_000 ? `(data ${mediaDuration(ageMs)} old)` : undefined
  const displayTimer = timer === undefined ? ageText : ageText === undefined ? timer : `${timer} ${ageText}`

  if (word === "RUNNING") {
    return {
      marker: RUNNER_GLYPH,
      word,
      color: STATE_WORDS[runner.state].color,
      pulse: true,
      ...(displayTimer === undefined ? {} : { timer: displayTimer }),
    }
  }
  // A stopped line shows only the stop text it was given (rulings 9d0816692e and 25556); the runner's holds are
  // detail for a PAUSED line, not for STOPPED. A graceful stop with no recorded reason stays bare (25556); a stop
  // outside a graceful stop has no reason to record, so its own sentence stands — it names where the supervisor's
  // record is (@cto 8f6721ce).
  const service = snapshot.runner?.service
  const reason =
    snapshot.pause ??
    (word === "STOPPED"
      ? service?.kind === "stopped"
        ? (service.stopReason ?? (service.graceful ? undefined : service.why))
        : undefined
      : runner.holds === ""
        ? undefined
        : runner.holds)
  return {
    marker: RUNNER_GLYPH,
    word,
    color: word === "PAUSED" ? "$fg-warning" : "$fg-error",
    pulse: reason !== undefined,
    ...(displayTimer === undefined ? {} : { timer: displayTimer }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * The warning line for a failed read, most important first so a narrow screen
 * keeps it: what failed and when, that it retries, what is still on screen,
 * then why. A git failure's why is its stderr, not the command line that ran
 * (`<command> in <dir> exited N: <stderr>` is the core's GitExit format).
 */
function readFailureLine(what: string, failure: ReadFailure, still = ""): string {
  const why = failure.message.replace(/^.* exited \d+: /u, "")
  return `⚠︎ ${what} failed at ${clock(failure.at)}, retrying${still} — ${why}`
}

/**
 * A draft, opened: what its row knows and what would make it a change. Drawn
 * from the row alone; a draft has no records, checks or diff to read.
 */
function DraftDetail({
  row,
  localHead,
  formatCommand,
}: {
  row: Row
  localHead?: string
  formatCommand: WatchPaneProps["formatCommand"]
}) {
  return (
    <Box flexDirection="column" flexGrow={1} minHeight={0} minWidth={0} paddingX={1}>
      <Text bold wrap="truncate">
        {stateGlyph(row)} {STATE_WORDS.draft.word} {row.branch}@{row.head.slice(0, 12)}
      </Text>
      <Text color="$fg-muted" wrap="wrap">
        {STATE_WORDS.draft.means}
      </Text>
      {row.movedSinceSubmit === true ? <Text wrap="wrap">the head moved since its last submit</Text> : null}
      {row.at === undefined ? (
        <Text wrap="wrap">
          not yet read: this repository has not fetched the head, so its author and time are unknown
        </Text>
      ) : (
        <Text wrap="wrap">
          committed {clock(row.at)}
          {row.author === undefined ? "" : ` by ${row.author}`}
        </Text>
      )}
      <Text wrap="wrap">
        {formatCommand === undefined
          ? `Submit command unavailable in this view; select a checkout containing ${row.branch}.`
          : localHead === undefined
            ? `first fetch ${row.branch} into a local branch in the selected checkout before submitting this head`
            : localHead !== row.head
              ? `${row.branch} points to ${localHead.slice(0, 12)} locally; select a checkout with the displayed head before submitting`
              : `run ${formatCommand(["submit", row.branch])} to queue this head`}
      </Text>
    </Box>
  )
}

/**
 * The table: header, then the virtualized rows with their band rules, the
 * runner's row and a date separator between days.
 *
 * The bands come from `bandPlan` (watch-frame.tsx) and nowhere else. A break
 * costs rows, so `estimateHeight` budgets for it: a virtualized list that
 * under-reports a row's height lays every box below it that many rows too
 * high, which is how the STATS border landed on the footer once already.
 */
function Table({
  multipleQueues,
  items,
  rows,
  columns,
  snapshot,
  formatCommand,
  empty,
  cursor,
  listRef,
  active,
  onCursor,
  live,
}: {
  multipleQueues?: boolean
  items: readonly WatchPaneItem[]
  rows: readonly WatchRow[]
  columns: number
  /** The whole reading: the runner's row is the queue's, never the selector's. */
  snapshot: WatchSnapshot
  formatCommand?: (argv: readonly string[]) => string
  /** What an empty table says: an empty queue and a filter that hides everything are different facts. */
  empty: string
  cursor: number
  listRef: RefObject<ListViewHandle | null>
  active: boolean
  onCursor: (index: number) => void
  /** False in a test or a one-shot print: passed straight through to every row's own gate. */
  live: boolean
}) {
  // Column widths depend on how long a duration prints, which changes on the
  // minute at most; the seconds belong to the cells, not to the table.
  const minute = useMinute()
  const runner = runnerOf(snapshot, minute, formatCommand)
  const queue = { digit: 1, label: snapshot.queues[0]?.label ?? formatStoredQueueAddress(snapshot.queue) }
  const isSingleQueue = multipleQueues === undefined ? snapshot.queues.length <= 1 : !multipleQueues
  const baseLayout = listLayout(rows, columns, minute, runner, queue, {
    singleQueue: isSingleQueue,
    separateColumns: true,
  })
  const layout = baseLayout
  const plan: BandPlan = bandPlan(rows, columns - 4)
  return (
    <Box flexDirection="column" flexGrow={1} minHeight={0} minWidth={0}>
      <Box height={1} flexShrink={0} />
      <ListHeader layout={layout} />
      {items.length === 0 ? (
        <>
          <BandBreakRows
            brk={plan.before.get(0) ?? plan.after}
            snapshot={snapshot}
            layout={layout}
            includeRunner={true}
            formatCommand={formatCommand}
          />
          <Text color="$fg-muted">{empty}</Text>
        </>
      ) : (
        <>
          <ListView
            ref={listRef}
            items={[...items]}
            getKey={(item) => item.key}
            cursorKey={cursor}
            nav
            active={active}
            overflowIndicator
            scrollbar={false}
            virtualization="index"
            estimateHeight={(index: number) => {
              const item = items[index]
              if (item === undefined) return 1
              if (item.kind === "queue") return 1
              if (item.kind === "runner") {
                const prevIsRunner = index > 0 && items[index - 1]?.kind === "runner"
                const nextIsRunner = index + 1 < items.length && items[index + 1]?.kind === "runner"
                const marginTop = prevIsRunner ? 0 : 1
                const marginBottom = nextIsRunner ? 0 : 1
                return 3 + marginTop + marginBottom
              }
              const rowIndex = rows.indexOf(item.item)
              return (separatorBefore(rows, rowIndex) === undefined ? 1 : 2) + bandHeight(plan.before.get(rowIndex))
            }}
            // Hover is an affordance, not a selection: the row under the pointer
            // is tinted (`meta.isHovered` below) and the cursor stays put, so a
            // detail open on one change is not switched by a passing mouse. A
            // click selects, as ListView does by default.
            onItemHover={() => undefined}
            onCursor={onCursor}
            renderItem={(item: WatchPaneItem, index: number, meta: { isHovered: boolean }) => {
              if (item.kind === "queue") {
                return (
                  <Text bold inverse={index === cursor}>
                    {item.label}
                  </Text>
                )
              }
              const itemSnapshot = item.snapshot ?? snapshot
              const itemQueue = {
                digit: item.digit ?? queue.digit,
                label: itemSnapshot.queues[0]?.label ?? itemSnapshot.queue,
              }
              if (item.kind === "runner") {
                const prevIsRunner = index > 0 && items[index - 1]?.kind === "runner"
                const nextIsRunner = index + 1 < items.length && items[index + 1]?.kind === "runner"
                return (
                  <RunnerTitledBox
                    line={item.line}
                    snapshot={itemSnapshot}
                    layout={layout}
                    cursor={index === cursor}
                    queueDigit={itemQueue.digit}
                    queueLabel={itemQueue.label}
                    showQueueDigit={!isSingleQueue}
                    marginTop={prevIsRunner ? 0 : 1}
                    marginBottom={nextIsRunner ? 0 : 1}
                  />
                )
              }
              const rowIndex = rows.indexOf(item.item)
              const separator = rowIndex >= 0 ? separatorBefore(rows, rowIndex) : undefined
              const brk = rowIndex >= 0 ? plan.before.get(rowIndex) : undefined
              const row = (
                <ListRow
                  item={item.item}
                  layout={layout}
                  cursor={index === cursor}
                  hovered={meta.isHovered}
                  live={live}
                  queueDigit={itemQueue.digit}
                  queueLabel={itemQueue.label}
                />
              )
              if (separator === undefined && brk === undefined) return row
              return (
                <Box flexDirection="column">
                  <BandBreakRows brk={brk} snapshot={snapshot} layout={layout} includeRunner={false} />
                  {separator === undefined ? null : (
                    <Text bold>
                      <TimeText text={separator} />
                    </Text>
                  )}
                  {row}
                </Box>
              )
            }}
          />
          {rows.length === 0 ? <Text color="$fg-muted">{empty}</Text> : null}
        </>
      )}
      {/* Nothing is done yet, so the runner's row follows the last one. */}
      <BandBreakRows
        brk={rows.length === 0 ? undefined : plan.after}
        snapshot={snapshot}
        layout={layout}
        includeRunner={false}
      />
    </Box>
  )
}

/**
 * The code every watched change ended with, or undefined while any is still in
 * line — `yrd check`'s own ladder, where stuck beats failed beats merged, and
 * a withdrawn change stands on the failed rung (@i/10-yrd/24492).
 */
function endingOf(rows: readonly WatchRow[]): 0 | 1 | 2 | undefined {
  // A draft is no change, so it neither holds the watch open nor ends it.
  const states: readonly Row["state"][] = rows.map((row) => row.row.state).filter((state) => state !== "draft")
  if (states.length === 0) return undefined
  if (
    states.some((state) => state === "queued" || state === "verifying" || state === "checking" || state === "merging")
  ) {
    return undefined
  }
  if (states.some((state) => state === "stuck")) return 2
  if (states.some((state) => state === "failed" || state === "cancelled")) return 1
  return 0
}
