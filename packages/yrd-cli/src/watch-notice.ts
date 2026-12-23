/**
 * The notice: one line that owns what a change IS, why, and whose move it is
 * (S2.17, README 784).
 *
 * **It derives nothing.** The state is `Row.state`, which `readChange` alone
 * produces; the cause is the row's own incident/`reason`/`result`; routing is
 * `Row.next`, derived once in state.ts. Incidents carry advice, not actors. There is no
 * comparison against a state word anywhere below, and there must never be
 * one: two parallel
 * derivations of a display band is the ready-vs-queued bug that shipped twice
 * in the retired view, once at `queue-status-view.tsx ~1902` and once at
 * `~1477`, and the cure was never a better comparison — it was having only one
 * place that decides.
 *
 * So nothing here maps a state to a word. The word is the one word table's
 * (`stateWord`, watch-format.ts), read when the notice is made, so the notice
 * and the table cannot disagree about which word a state reads
 * (@i/10-yrd/24196).
 */

import { incidentLine, type Row } from "@yrd/queue-core"
import { STATE_WORDS, skewMarker, stateGlyph, stateWord } from "./watch-format.ts"

/** The notice as one line: state, then cause, then whose move it is. */
export function noticeLine(row: Row, joinedRun = false): string {
  const live = row.live
  const position = row.position === undefined ? "" : ` #${String(row.position)}`
  const cause =
    row.incident !== undefined
      ? incidentLine(row.incident)
      : joinedRun && row.result !== undefined
        ? `run result: ${row.result}`
        : (row.reason ?? row.result)
  // The state's own word, the check overlay apart below; `direct` is no change and says what happened instead.
  // The row's own skew metadata rides the ONE formatter, so the trailer reads
  // the same word the list cell does (@dev/4 R3, 24735). A direct row has no
  // state word of its own, and must keep the marker too.
  const word =
    row.state === "direct"
      ? `went around the queue${skewMarker(row)}`
      : stateWord({ state: row.state, format: row.format, unknownKinds: row.unknownKinds })
  const state = joinedRun ? `change ${word}` : word
  return [
    `${stateGlyph(row)} ${state}${position}${live === undefined ? "" : `, ${STATE_WORDS.checking.word} ${live.check}`}`,
    cause,
    row.next === undefined ? undefined : `next: ${row.next.owner} — ${row.next.because}`,
  ]
    .filter((part): part is string => part !== undefined)
    .join("  ·  ")
}
