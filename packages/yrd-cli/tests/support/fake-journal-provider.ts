/**
 * @fakes @yrd/cli
 * A `list-page-serve` provider that answers only `journal` frames, from a fixture file of journal lines, two lines a
 * batch so a window walk takes more than one. `refuse` as the second argument answers every request with a refusal;
 * `full` answers activity requests with full records (an event body), as a provider that predates the projection does.
 * A journal request without fields:"activity" is refused: both routes must ask for activity lines (#42764).
 * Used by 42764-progress-one-input.test.ts.
 */
import { readFileSync } from "node:fs"

const [fixture, mode] = process.argv.slice(2)
const lines = JSON.parse(readFileSync(fixture!, "utf8")) as { seq: number; ts: number }[]
const head = Math.max(0, ...lines.map((line) => line.seq))
let buffered = ""
for await (const chunk of process.stdin) {
  buffered += String(chunk)
  for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
    const frame = JSON.parse(buffered.slice(0, end)) as { seq: unknown; request: { journal?: { after: number; sinceTs?: number; fields?: string } } }
    buffered = buffered.slice(end + 1)
    const journal = frame.request.journal
    if (mode === "refuse" || journal === undefined || journal.fields !== "activity") {
      process.stdout.write(`${JSON.stringify({ seq: frame.seq, refusal: { code: "fake-refused", message: "this fake answers journal frames only" } })}\n`)
      continue
    }
    const after = lines.filter((line) => line.seq > journal.after && (journal.sinceTs === undefined || line.ts >= journal.sinceTs))
    const batch = mode === "full" ? after.slice(0, 2).map((line) => ({ ...line, data: { data: {} } })) : after.slice(0, 2)
    process.stdout.write(
      `${JSON.stringify({ seq: frame.seq, journal: { generation: "1:1", head, asOf: 1_796_800_000_000, lines: batch, more: after.length > 2 } })}\n`,
    )
  }
}
