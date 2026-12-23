/** The journal rows every program the queue runs writes: started, ended, decided. */
import { mkdirSync, writeFileSync } from "node:fs"
import { checkLogPath, type CheckResult, type CheckSpec } from "./check.ts"
import type { QueueRunLog } from "./log.ts"
import { SETUP } from "./worktree.ts"

/**
 * The row that says a program the queue runs has STARTED, written before it
 * runs: the same `check` kind, the same names, and the log file it is about to
 * write, read from the same place the driver will read it. A reader tells the
 * two rows apart by `end`, which only ending can say and which a start row
 * therefore does not carry (neither does it carry `ms`); the end row is
 * exactly what it always was, so nothing that reads one changes.
 *
 * Without this row a queue run's log is silent for the whole length of a
 * check, and a check that is merely long reads as a hung queue: R8 was stopped
 * as a hang while a 28.7-minute check ran (plan § Owed after M5).
 */
export function recordProgramStart(
  run: Readonly<{ log: Pick<QueueRunLog, "write"> }>,
  about: Readonly<{
    branch: string
    head: string
    name: string
    phase: string
    start: string
    log: string
    /** Which base run this is, on a base-phase row: the whole check, or the scope it asked for. */
    scope?: "narrowed" | "full"
  }>,
): void {
  run.log.write({ ...about, kind: "check" })
}

/**
 * The two records every program the queue runs writes, one shape for all of
 * them: what ran, then how it ended. Both at once for every caller that knows
 * how it ended AND whose it is by then, which is every caller but one — a
 * candidate's failing setup, whose verdict waits for the settled base.
 */
export function recordProgramResult(
  run: Readonly<{ log: Pick<QueueRunLog, "write"> }>,
  about: Readonly<{
    branch: string
    head: string
    name: string
    phase: string
    start: string
    end: string
    /** Which base run this is, on a base-phase row: the whole check, or the scope it asked for. */
    scope?: "narrowed" | "full"
  }>,
  result: CheckResult,
): void {
  recordProgramEnd(run, about, result)
  recordProgramVerdict(run, about, result)
}

/** The row that says a program the queue ran ENDED: how long it took, and the log it wrote. */
export function recordProgramEnd(
  run: Readonly<{ log: Pick<QueueRunLog, "write"> }>,
  about: Readonly<{
    branch: string
    head: string
    name: string
    phase: string
    start: string
    end: string
    /** Which base run this is, on a base-phase row: the whole check, or the scope it asked for. */
    scope?: "narrowed" | "full"
  }>,
  result: CheckResult,
): void {
  run.log.write({
    branch: about.branch,
    end: about.end,
    head: about.head,
    kind: "check",
    log: result.log,
    ms: result.durationMs,
    name: about.name,
    phase: about.phase,
    ...(about.scope === undefined ? {} : { scope: about.scope }),
    start: about.start,
  })
}

/**
 * The row that says what a program the queue ran DECIDED, and whose that is.
 *
 * A stuck result is always the queue's, and so is a setup the queue could not
 * attribute; a failing check is the submitter's, which is the whole of the
 * rule. `whose` names an owner the caller has READ instead: a candidate setup
 * that failed where the settled base passed is the submitter's, and only the
 * base's own run can say so, which is why this row is separable from the end
 * row at all.
 */
export function recordProgramVerdict(
  run: Readonly<{ log: Pick<QueueRunLog, "write"> }>,
  about: Readonly<{ branch: string; head: string; name: string; phase: string }>,
  result: CheckResult,
  whose?: "queue" | "submitter",
): void {
  run.log.write({
    branch: about.branch,
    exit: String(result.exit),
    head: about.head,
    kind: "result",
    name: about.name,
    phase: about.phase,
    result: result.result,
    whose:
      result.result === "pass"
        ? undefined
        : (whose ?? (result.result === "stuck" || about.name === SETUP ? "queue" : "submitter")),
  })
}

export type SynthesizePassRecordsOptions = Readonly<{
  log: Pick<QueueRunLog, "write">
  branch: string
  head: string
  phase: "submit" | "merge"
  logDir: string
  checks: readonly CheckSpec[]
}>

/**
 * Synthesizes result records to the run log when declared checks are run 'true' (25936, 25936 P3).
 * Synthesizes pass records only for checks whose run === "true".
 */
export function recordSynthesizedPassResults(options: SynthesizePassRecordsOptions): readonly CheckResult[] {
  mkdirSync(options.logDir, { recursive: true })
  return options.checks
    .filter((c) => (c.on ?? ["merge"]).includes(options.phase) && c.run === "true")
    .map((check) => {
      const log = checkLogPath(options.logDir, check.name)
      writeFileSync(log, "[yrd: configured off; no command ran]\n", { flag: "wx" })
      const start = new Date().toISOString()
      const about = {
        branch: options.branch,
        head: options.head,
        name: check.name,
        phase: options.phase,
        start,
        end: start,
      }
      recordProgramStart({ log: options.log }, { ...about, log, start })
      const result: CheckResult = { durationMs: 0, exit: 0, log, name: check.name, result: "pass" as const }
      recordProgramResult({ log: options.log }, about, result)
      return result
    })
}
