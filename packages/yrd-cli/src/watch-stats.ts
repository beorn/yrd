/**
 * What the queue's own rows say each run decided: one row per run per change,
 * the rows `queue list` reads. Pure: a decision is what the row's run
 * recorded, never derived here. `queue stats` (queue-stats.ts) counts them.
 */

import type { JournalRun, Row } from "@yrd/queue-core"
import type { WatchRow } from "./watch-rows.ts"

/** One decision a run recorded about a change: the smallest fact STATS counts. */
export type RunDecision = Readonly<{
  run: string
  /** When the run wrote the decision. */
  at: Date
  decision: "merged" | "failed" | "stuck" | "checked"
  /** A merged decision the run made without merging: the change was already on the target. */
  duplicate: boolean
  queuedMs?: number
  runMs?: number
}>

/**
 * Whether a merged decision merged nothing: today the journal says so in a
 * sentence (`reason: "already on the target"`, run.ts) and records no merge
 * commit for it. ONE named predicate, tested, so no component sniffs the
 * sentence; a structured field on the record is the minimal core ask that
 * retires the string half of it.
 */
export function isDuplicateMerge(run: Pick<JournalRun, "decision" | "reason" | "merge">): boolean {
  return run.decision === "merged" && run.merge === undefined && run.reason === "already on the target"
}

/** One row's verdict, with whether it merged nothing: the reader's one answer per row. */
export type RowDecision = Readonly<{ decision: RunDecision["decision"]; duplicate: boolean }>

/**
 * A row that recorded a verdict the reader cannot name: a `result` sentence
 * that is neither a check verdict nor the row's own incident, or a journal
 * run whose `decision` is a word this reader does not know. Counted apart and
 * never folded into stuck (@cto 0686be28): a new result vocabulary must show
 * up as a number nobody expected, not as a stuck run nobody had.
 */
export const UNCLASSIFIED = "unclassified"
export type RowVerdict = RowDecision | typeof UNCLASSIFIED

/**
 * What the run behind a row decided, read from the row's own fields — the
 * one rule for a row split by a journal run and for a row that stands for
 * its whole change:
 * 1. a `result` with no `endedAt` is a run that ran checks and recorded no
 *    decision (a re-based or abandoned run): nothing;
 * 2. a `result` says the verdict — `fail …` failed, `stuck …` stuck, `pass …`
 *    merged when the row carries the run's merge commit, a duplicate merge
 *    when it carries the already-on-the-target reason and no commit, checked
 *    otherwise; the row's own incident — the sentence `runRow` writes as
 *    `<code>: …` with that code in `reason` — is a stuck run; any other
 *    sentence is {@link UNCLASSIFIED}, counted apart, never stuck;
 * 3. no `result`: the change's `state` when it is a decision (a replaced or
 *    deleted change reads withdrawn with no run of its own), else nothing.
 * `runRow` (queue core, table.ts) writes exactly these fields from a journal
 * run, so a split row answers as that run and an unsplit row as its change.
 */
export function rowDecision(row: Row): RowVerdict | undefined {
  const result = row.result
  if (result !== undefined) {
    if (row.endedAt === undefined) return undefined
    if (result.startsWith("fail")) return { decision: "failed", duplicate: false }
    if (result.startsWith("stuck")) return { decision: "stuck", duplicate: false }
    if (result.startsWith("pass")) {
      if (row.merge !== undefined) return { decision: "merged", duplicate: false }
      const duplicate = isDuplicateMerge({ decision: "merged", merge: row.merge, reason: row.reason })
      return duplicate ? { decision: "merged", duplicate: true } : { decision: "checked", duplicate: false }
    }
    if (row.reason !== undefined && result.startsWith(`${row.reason}:`)) return { decision: "stuck", duplicate: false }
    return UNCLASSIFIED
  }
  switch (row.state) {
    case "merged":
      return {
        decision: "merged",
        duplicate: isDuplicateMerge({ decision: "merged", merge: row.merge, reason: row.reason }),
      }
    case "failed":
    case "stuck":
      return { decision: row.state, duplicate: false }
    default:
      return undefined
  }
}

/**
 * The smallest fact STATS counts, one per decided row. A row split by a
 * journal run answers with that run's own decision (the journal is the
 * record); an unsplit row answers through {@link rowDecision}. The run is
 * the journal's when one split the change, else the row's own, else the
 * change itself, so `runs` counts distinct deciders wherever it is read.
 */
export function decisionsOfRows(rows: readonly WatchRow[]): readonly RunDecision[] {
  const decisions: RunDecision[] = []
  for (const item of rows) {
    const verdict = verdictOfRow(item)
    if (verdict === undefined || verdict === UNCLASSIFIED) continue
    const at = item.run?.at ?? item.row.at
    if (at === undefined) continue
    const { since, startedAt, endedAt } = item.row
    const spans = {
      ...(since !== undefined && startedAt !== undefined ? { queuedMs: startedAt.getTime() - since.getTime() } : {}),
      ...(startedAt !== undefined && endedAt !== undefined ? { runMs: endedAt.getTime() - startedAt.getTime() } : {}),
    }
    decisions.push({
      at,
      ...verdict,
      run: item.run?.id ?? item.row.run ?? `${item.row.branch}@${item.row.head}`,
      ...spans,
    })
  }
  return decisions
}

/** One row's verdict: the journal run's decision when the row was split by one, else the row's own fields. */
export function verdictOfRow(item: WatchRow): RowVerdict | undefined {
  const { row, run } = item
  if (run !== undefined) {
    const decision = run.decision
    // The records a run writes about a change: `opened` and `sent` are not
    // verdicts (the opening, and the notice delivered after an ending), and
    // neither is `withdrawn` (a submission taken out of the line judged no
    // content, @i/10-yrd/24492); the four verdicts count; any other word is
    // one this reader does not know.
    if (decision === undefined || decision === "opened" || decision === "sent" || decision === "withdrawn") {
      return undefined
    }
    if (decision !== "merged" && decision !== "failed" && decision !== "stuck" && decision !== "checked") {
      return UNCLASSIFIED
    }
    return { decision, duplicate: isDuplicateMerge(run) }
  }
  return rowDecision(row)
}

/** The rows whose verdict the reader could not name — see {@link UNCLASSIFIED}. */
export function unclassifiedRows(rows: readonly WatchRow[]): readonly WatchRow[] {
  return rows.filter((item) => verdictOfRow(item) === UNCLASSIFIED)
}
