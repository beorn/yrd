/**
 * The queue run's log: a JSONL record stream
 * ([plan](../../../../pm/@i/10-yrd/plan.md) § The final design, Log).
 *
 * One log record per occurrence, each carrying the queue run's id and, where there is
 * one, the branch, head and check it is about. Six kinds appear in every run:
 * the run itself (gitlink, target, config blob), each change considered and its
 * decision, each check's start and end with duration and log path, each merge,
 * and each message sent. A seventh, `merged-direct`, appears only when
 * something went around the queue: one record per commit on the target the
 * queue did not put there (E5). An
 * eighth, `settle`, names each gitlink a candidate or landing merge raised,
 * plus each pre-existing off-main anomaly it retained without lowering.
 * A ninth, `pause`, appears only when an active pause stops a run before a
 * merge. A tenth, `reap`, appears only when a run before this one died without removing
 * its worktrees: one record per worktree taken down. An eleventh, `orphan`,
 * appears only when a reaped worktree named a merge candidate for a change
 * still "checked": one row for what recovery decided, or for a candidate it
 * found but would not trust (@i/10-yrd/24344). A twelfth, `step`, times the
 * round's own steps that are neither a check nor a program (the queue read,
 * each compose, each prepare): a start row, then an end row with `ms`, so the
 * journal is never silent across one (@i/10-yrd/25303). The human line is a
 * rendering of the record, never a second source: whatever a reader prints, the
 * file is what happened.
 *
 * A check writes its `check` kind twice, once at each end of it: the start row
 * carries the name, the phase and the log the check is about to write, and the
 * end row adds `end` and `ms`. `end` is what tells them apart — only ending
 * can say it — so a reader after the result reads exactly what it always did,
 * and a reader watching a run sees the check that is running now (plan § Owed
 * after M5; a queue run whose log went quiet for 28.7 minutes was stopped as a
 * hang). The target's `setup:` writes the same two rows under the name
 * `setup`, because it is the longest thing a fresh worktree does.
 *
 * The file is named by this run's own id, minted here at open, so two runs
 * never write one file and a run that built nothing still has its own log.
 */

import { atomicWriteFileSync } from "@bearly/durable-file"
import { createHash } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { incidentIn, type Incident } from "./incident.ts"
import type { GitInvocation, GitInvocationOptions, GitOutputSink } from "./git.ts"
import type { ProcessResult } from "@yrd/process"
import type { LocalSource } from "./local.ts"

/**
 * The decisions a run can record about a change — the journal's type contract
 * (`JournalRun.decision`). Any other string on a `kind=change` row is a
 * defective writer: a refused bookkeeping write once logged `decision=sent`
 * and folded a merged run to sent (@i/10-yrd/24129). The fold refuses it
 * loudly and never synthesises a decision for the gap.
 *
 * A reader built before a new decision refuses the rows that carry it.
 */
export const TERMINAL_DECISIONS: ReadonlySet<string> = new Set([
  "checked",
  "deferred",
  "merged",
  "failed",
  "stuck",
  "withdrawn",
])

/** Ref-write diagnostics emitted by run.ts's refused bookkeeping-write path. */
export const CHANGE_REF_DIAGNOSTICS = {
  taken: "change-ref-taken",
  contended: "change-ref-contended",
} as const

/**
 * A run's own id: the instant it started, then a random tail, so two runs never
 * write one path however close together they start.
 *
 * Minted here because the queue's whole workdir is keyed by it — the
 * log, the worktrees, the check logs — and `yrd check` is a run of checks too:
 * it takes an id from the same minter and writes under the same directories,
 * rather than a second scheme that a reader would have to learn.
 */
export function runId(started: Date = new Date()): string {
  return `q-${started.toISOString().replace(/[-:.]/gu, "")}-${Math.random().toString(16).slice(2, 10)}`
}

export const LOG_KINDS = [
  "run",
  // Written only after the first change event and index record land in one leased push.
  "run-number",
  // The queue this run is for, written the instant its remote URL resolves
  // (24470). It is a record of its own rather than a header field because the
  // header is written FIRST, before any Git call, and the queue name is the one
  // thing that cannot be known that early. Its presence is therefore also the
  // mark that the Git preamble completed: a header with no `queue` record after
  // it is a run that died before it could read its own target.
  "queue",
  "pause",
  "change",
  "check",
  "result",
  // Legacy reader only (28899): nothing writes this kind since the event-only
  // cutover 884d23eb removed its producer from run.ts; the last retained row
  // was written 2026-09-24, and 2,504 settle rows remain in retained queue
  // journals (kept-ahead 1,933, merged 528, raised 43). Delete this entry, the
  // merged-state branch below, and the renderer case together only once no
  // retained journal holds a settle row.
  "settle",
  // A diverged gitlink the queue composed itself (24977): the change's head, the
  // component main merged in, and the component and root commits that came out.
  // The re-cut is a new head of the queue's making; nothing is amended.
  "recut",
  // A submodule main the queue moved at land, children first, to a pin the
  // settling merge kept ahead of it (24454): one row per published path, so the
  // journal says which submodule mains a landing moved and to what.
  "publish",
  "merge",
  "message",
  "merged-direct",
  "reap",
  "orphan",
  "git",
  // 24573: what the checks are about to read, hashed — one row per path the
  // candidate changed, carrying the blob the merge commit records and the hash
  // of the bytes on disk. A `judged` row with same=false says the root does not
  // contain the commit it claims to be, which is the question three seats could
  // not answer because the root was gone by the time anyone looked.
  "judged",
  // The merge root a failing run KEPT, and where. Written only when a check
  // fails, so the next investigator reads bytes instead of inferring.
  "retained",
  "observation",
  // A store the queue's reference repository had to be given before a compose
  // could borrow from it, and a compose that succeeded without borrowing. Two
  // kinds rather than one because they are a cause and its symptom: a
  // `reference` row is the queue repairing its own ground, and a `warning` row
  // is a compose that went to the network anyway. On 2026-09-09 the second
  // happened fifteen times per compose for four hours with no row of either
  // kind to read, because the counts that carried it were indistinguishable
  // from an ordinary fetch.
  "reference",
  "warning",
  // A scope a failing check offered its own settled-base run that the queue
  // could not honour (26180). Only the refusal is a row of its own: an
  // honoured offer and an absent one are both readable on the base check's own
  // `scope` field, and a refusal that left no trace would be indistinguishable
  // from a check that never offered anything.
  "narrowing",
  // git-super's descent into an Ahead parent (24454 row 2). One record per
  // parent, because an EQUAL nested child emits no settle row -- so without
  // this the commonest nested outcome is invisible in the journal and the only
  // proof of the walk is a hand run. Readers match kinds by equality and none
  // refuses an unrecognised one, so adding this cannot break an existing reader.
  "descent",
  // A verdict this run computed and then threw away, because the change ended
  // under it while the check was running (24979). The row exists so the discard
  // is never silent (24924 row 2): without it, a round that judged a change and
  // recorded nothing about it reads exactly like a round that skipped it, and
  // the only other account of the work was the crash this replaced.
  "discarded",
  // A step of the round that is neither a check nor a program, timed so the
  // journal never goes silent across it (@i/10-yrd/25303 box 1): the queue
  // read, a candidate's compose, and its prepare. Two rows per step, in the
  // `setup` shape: `start` as it begins, then `end` and `ms` as it ends, with
  // `threw` when it ended by throwing. Before these rows, a compose was one
  // 20 to 28 s silence between the queue read and the first `settle` row.
  "step",
  // A setup the round did not run because the pooled tree's last passing one still holds (queue-30s phase 0(c)):
  // same `setup:` line, nothing written outside node_modules, no install input moved since `since`. Never a
  // setup `result` row: nothing ran, and a reused setup that left no row would read as one that was skipped.
  "setup-reused",
  // A merge check an override held off for one change's merge (25296): one row
  // per skipped check, naming the override record, its actor and its window.
  // Never a `result` row: a skip is not a check that ran, and a skip counted
  // as a result would let a phase that stopped early read as complete.
  "skipped",
  // A write to the override ref this run made itself: the `expired` record for
  // a window that passed, written before the round took its snapshot (25296).
  "override",
  // A merged change's task branch, deleted on origin after its merged record
  // landed, leased on the merged head so origin's advertisement stops growing
  // (@i/10-yrd/25568, @cto 50480459). `branch-kept` is the refused lease: the
  // branch moved or was already gone, and `saw` says which, a sha or "absent".
  "branch-deleted",
  "branch-kept",
  // Local custody-first retirement, including protected/refused attempts, with actor and issue.
  "local-branch-retirement",
  // Origin component retirement and explicit discard decision/result records (29770, @cto ce3f2550).
  "origin-branch-retirement",
  // An explicit discard of a retained entry's un-witnessed component objects (34787): a `decision` row, synced and
  // read back before GitSuper removes anything, then a `discarded` or `kept` result row. Actor is who decided; the
  // entry's owner is recorded as unknown, never inferred.
  "retained-discard",
  // One closed or dropped issue's branch judged by the service's closed-issue sweep (29450): the issue's
  // status as the declared resolver returned it, the retirement outcome, the archive ref and, for a
  // removed unmerged tip, the exact recovery command. A `scope: "summary"` row closes each sweep.
  "closed-issue-retirement",
  // A notice delivered for an ending after a resubmission opened a new change above it (26989): the `opened`
  // clears the ending's notices, so its `notified` cannot be recorded. Names the delivery and the `opened` event.
  "notice-unrecorded",
  // A merged notice the round queued instead of delivering (#41244): the journal key, the ending, the entry and the
  // head. The detached drain journals its outcome; the merge step no longer waits for the entry.
  "notice-queued",
  // The round's remote calls, counted from git's trace2 log when the round ends (25570 row 3): processes,
  // ssh_children (an upper bound on logins), remote_ms, unreadable lines and one field per remote verb. The
  // capture_* / beyond_refresh_* fields reconcile those raw totals by ownership (34390): owned children count
  // against the ADR-0022 limit, a foreign capture's children are named in excluded_calls, an unproven one makes
  // beyond_refresh_verdict `unproven`, and the raw beyond_refresh_ssh_children stays as observed. Readers match
  // kinds by equality, so this closing row breaks none of them.
  "remote-calls",
  // One remote call the round made outside a timed step (queue-30s phase 0(d)): its calling site, `start`, `ms`,
  // and `threw` when it ended by throwing. One row per call, written as it ends. Timed at Yrd's own call, so it
  // holds on every transport; `remote-calls` above counts ssh children and reads 0 on an HTTPS remote.
  "remote",
  // #42942: one numbered append's wait split three ways, beside its `remote` row: `readMs`/`reads` (the queue and
  // run-index read), `stageMs` (local staging up to the prepared callback), `pushMs` (the push after it), and
  // `prepares` (above 1 when a lease refusal retried the whole append).
  "remote-split",
  // A workflow run (hh #42032, @cto 7e1b8acc), under <workdir>/logs/workflows: a merge queued for a workflow and the
  // pending one it replaced, a run started (by merge or hand, with its wait on the repository lock), its exit with the
  // outcome the exit chose, a hold set and cleared (with who and how long), and a page that could not be delivered.
  "workflow-queued",
  "workflow-superseded",
  "workflow-started",
  "workflow-exit",
  "workflow-held",
  "workflow-hold-cleared",
  "workflow-page-failed",
  // hh #43303 (@cto verdict on a4f71eb5): the merge's `yrd.queue.merged` event could not be appended to the
  // habitat's inbox; the page that wakes the supervisor goes out once per cause, and the next pass re-emits.
  "workflow-emit-refused",
] as const

export type LogKind = (typeof LOG_KINDS)[number]

export type LogRecord = Readonly<{
  kind: LogKind
  run: string
  at: string
  branch?: string
  head?: string
  check?: string
  [field: string]: string | number | boolean | undefined | readonly string[]
}>

/**
 * Did this run die in its Git preamble, before it could name its queue?
 *
 * A NAMED TERMINAL OUTCOME, and the reason it needs one: such a run leaves a
 * journal its readers used to call malformed, which is a writer defect with a
 * different cure. The run's own Git rows are right there and name the call that
 * failed. Both eras of journal reach the word through this one predicate, so
 * `yrd watch` and the health probe can never disagree about it (24470).
 *
 * Says nothing about WHEN: a run still executing its preamble looks exactly
 * like one that died in it, so every caller must gate this on the run not being
 * alive. That is the caller's evidence to hold, never this function's to guess.
 */
export function runDiedInPreamble(records: readonly LogRecord[]): boolean {
  const header = records.find((record) => record.kind === "run")
  // Before 24470 the header came last and carried `queue` itself, so a journal
  // of nothing but Git rows is the old shape of this same death, and a legacy
  // header that names its queue resolved it and did not die here.
  if (header === undefined) return records.length > 0 && records.every((record) => record.kind === "git")
  if (typeof header.queue === "string") return false
  return !records.some((record) => record.kind === "queue")
}

/** A record as the run writes it; the log adds `run` and `at`. */
export type LogWrite = Readonly<{
  kind: LogKind
  [field: string]: string | number | boolean | undefined | readonly string[]
}>

export type QueueRunLog = Readonly<{
  /** This run's own id: the start instant, then a random tail. */
  id: string
  /** The file every record of this run is appended to. */
  path: string
  write(record: LogWrite): LogRecord
  /** Publish disposable reader facts after every run-owned disposer has finished. */
  finish(): void
  openGitOutput: NonNullable<GitInvocationOptions["openOutput"]>
  writeGitInvocation(invocation: GitInvocation): void
}>

/**
 * The one projection writer: build the disposable cache beside a run journal
 * from its raw records, refusing to persist across a source that changed
 * while it was being read. Used when a run finishes and when a reader had to
 * rebuild a missing or unusable projection from the raw journal, so the
 * rebuild happens once rather than on every read (28908).
 */
function persistJournalProjection(dir: string, id: string): void {
  const path = journalPath(dir, id)
  const before = journalSource(dir, id)
  const { records } = runLogRecords(readJournalText(dir, id), true)
  // A writer never produces what its reader rejects: the reader names an
  // artifact with no run header "partial", and "partial" is repairable, so
  // persisting one would be rewritten on every read, forever.
  if (!records.some((record) => record.kind === "run")) {
    throw new Error(`journal ${path}: no run header; nothing to persist`)
  }
  const startedAt = runStartedAt(id)
  if (startedAt === undefined) throw new Error(`journal ${path}: run id has no start instant`)
  const runs = runsIn(records, id, startedAt, "omit")
  const source = journalSource(dir, id)
  if (JSON.stringify(before) !== JSON.stringify(source)) {
    throw new Error(`journal ${path}: source changed while building its projection`)
  }
  atomicWriteFileSync(
    projectionPath(dir, id),
    `${JSON.stringify({
      schema: JOURNAL_PROJECTION_SCHEMA,
      fold: JOURNAL_PROJECTION_FOLD,
      source,
      runs,
      runnerRecords: records.filter((record) => record.kind !== "git"),
    })}\n`,
  )
}

/**
 * Open the log for one queue run. `render`, when given, receives every record
 * as it is written: the human line is a rendering of the record, and this is
 * the one place a rendering can come from.
 */
export function openLog(
  directory: string,
  now: () => Date = () => new Date(),
  render?: (record: LogRecord) => void,
): QueueRunLog {
  mkdirSync(directory, { recursive: true })
  const id = runId(now())
  const path = join(directory, `${id}.jsonl`)
  const gitDirectory = join(directory, id, "git")
  let invocationCount = 0
  const write = (record: LogWrite): LogRecord => {
    const kind: LogKind = record.kind
    const full: LogRecord = { ...record, at: now().toISOString(), kind, run: id }
    appendFileSync(path, `${JSON.stringify(full)}\n`)
    render?.(full)
    return full
  }
  // 33388 (@cto 92a1a75b): a round repeats the same `ls-tree -r` output many times. A closed output whose size and
  // sha256 match one this run already holds becomes a hard link to it: every recorded path stays valid and
  // byte-identical, the run folder stays the retention unit. A sink refuses writes once closed, so nothing appends
  // to a linked file. Any failure keeps the written copy and journals a warning.
  const firstOutputByContent = new Map<string, string>()
  const shareIdenticalOutput = (output: string): void => {
    let temporary: string | undefined
    try {
      const bytes = readFileSync(output)
      if (bytes.byteLength === 0) return
      const key = `${bytes.byteLength}:${createHash("sha256").update(bytes).digest("hex")}`
      const first = firstOutputByContent.get(key)
      if (first === undefined) {
        firstOutputByContent.set(key, output)
        return
      }
      temporary = `${output}.link-${process.pid}`
      linkSync(first, temporary)
      renameSync(temporary, output)
      temporary = undefined
    } catch (error) {
      const reasons = [`kept the copy ${output}: ${error instanceof Error ? error.message : String(error)}`]
      if (temporary !== undefined) {
        try {
          rmSync(temporary, { force: true })
        } catch (cleanupError) {
          reasons.push(`could not remove ${temporary}: ${String(cleanupError)}`)
        }
      }
      write({ kind: "warning", subject: "git-output-dedup", reason: reasons.join("; ") })
    }
  }
  return {
    id,
    path,
    write,
    finish() {
      try {
        persistJournalProjection(directory, id)
      } catch (error) {
        // A disposable projection cannot change the queue's outcome. If even
        // the raw journal cannot carry the warning, stderr names both failures.
        const reason = error instanceof Error ? error.message : String(error)
        try {
          write({ kind: "warning", subject: "journal-projection", reason })
        } catch (warningError) {
          process.stderr.write(
            `journal projection ${path}: ${reason}; could not journal warning: ${String(warningError)}\n`,
          )
        }
      }
    },
    openGitOutput() {
      mkdirSync(gitDirectory, { recursive: true })
      const stem = join(gitDirectory, String(++invocationCount))
      return openGitOutput(`${stem}.stdout.bin`, `${stem}.stderr.bin`, shareIdenticalOutput)
    },
    writeGitInvocation(invocation) {
      mkdirSync(gitDirectory, { recursive: true })
      const evidence =
        invocation.artifacts === undefined
          ? join(gitDirectory, `${++invocationCount}.json`)
          : `${invocation.artifacts.stdout}.json`
      const result = invocation.result
      // Ordinary bytes are in the raw files. Keep loss/settlement metadata and
      // the exact bounded control bytes beside them, never in a parsed child row.
      const metadata = {
        ...invocation,
        result:
          result === undefined
            ? undefined
            : {
                ...result,
                stdout: undefined,
                stderr: undefined,
                rawOutput: undefined,
                extraStdio:
                  result.extraStdio === undefined
                    ? undefined
                    : {
                        ...result.extraStdio,
                        bytes: undefined,
                        bytesBase64: Buffer.from(result.extraStdio.bytes).toString("base64"),
                      },
              },
      }
      writeFileSync(evidence, `${JSON.stringify(metadata)}\n`, { flag: "wx" })
      write({
        kind: "git",
        cwd: invocation.cwd,
        args: invocation.args,
        evidence,
        executable: invocation.selection?.executable ?? "git",
        contract: invocation.selection?.contract ?? "native",
        scope: invocation.selection?.scope,
        origin: invocation.selection?.origin,
        exit: result?.exitCode,
        ...(result === undefined ? {} : { ms: result.durationMs }),
        ...(invocation.outputBytes === undefined
          ? {}
          : { stdoutBytes: invocation.outputBytes.stdout, stderrBytes: invocation.outputBytes.stderr }),
        output: invocation.artifacts === undefined ? "not-kept" : "kept",
        // A dropped capture has no gap to be incomplete about: its row carries the argv, the exit, the duration and
        // the byte count, and `output: "not-kept"` says the file is absent on purpose.
        complete:
          invocation.artifacts?.complete ?? (invocation.outputBytes !== undefined && invocation.failure === undefined),
        failure: invocation.failure,
        refusal: invocation.protocol?.refusal?.kind,
      })
    },
  }
}

/**
 * Raw output one invocation may hold in memory before it is spilled to its files (hh 38654). Measured on the live
 * hh-dev queue: a round's largest capture is one full `ls-tree -r` listing of the repository, 16.4 MB, so this holds
 * the ordinary case whole and spills only the pathological one — where correctness still wins over the saving.
 */
const GIT_OUTPUT_MEMORY_BYTES = 16 * 1024 * 1024

/**
 * The read-only queries whose stdout is a machine's input and nobody's reading (hh 38654). Measured on the hh-dev
 * queue: one round spawns about 1,300 git processes for ONE candidate and writes 120-208 MiB of raw stdout, and 73%
 * of those bytes are `ls-tree -r` listings — the whole repository tree, re-read for every store the round inspects,
 * and never opened after the merge.
 *
 * Deliberately a list of what may be DROPPED, never a list of what must be kept: an unrecognised command keeps its
 * output, so a new caller that needs its bytes is safe by default and only a reviewed entry can lose them.
 */
const PLUMBING_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "cat-file",
  "check-ignore",
  "config",
  "diff-files",
  "diff-index",
  "diff-tree",
  "for-each-ref",
  "hash-object",
  "ls-files",
  "ls-tree",
  "merge-base",
  "name-rev",
  "rev-list",
  "rev-parse",
  "show-ref",
  "symbolic-ref",
])

/** Global options that take a value, so `-c k=v ls-tree` still reads as `ls-tree`. */
const GIT_GLOBAL_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
])

/** The subcommand a git argv runs, skipping the global options git accepts before it. */
export function gitSubcommand(args: readonly string[]): string | undefined {
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] as string
    if (GIT_GLOBAL_OPTIONS_WITH_VALUE.has(arg)) {
      at++
      continue
    }
    if (arg.startsWith("-")) continue
    return arg
  }
  return undefined
}

/**
 * Whether one captured git invocation keeps its raw output (hh 38654, @cto 2026-11-25). A cleanly finished plumbing
 * query keeps NO raw file: its journal row (argv, exit, duration, bytes out) is the record, and `yrd runs` says the
 * output was not kept instead of showing an empty pane. Everything else keeps every byte as before — anything that did
 * not settle cleanly (a failure is never harder to debug than it was), and every command a person reads: pushes,
 * fetches, merges, commits, worktree and clean output, and any subcommand this list has never heard of.
 *
 * This is the ONE place the policy lives (22955 stays whole: a reader still opens every capture an older queue did
 * write, and `readRetainedFile` resolves either form).
 */
export function keepGitOutput(
  args: readonly string[],
  result: ProcessResult | undefined,
  failure: string | undefined,
): boolean {
  if (result === undefined) return true
  const clean =
    result.exitCode === 0 &&
    result.signal === null &&
    !result.timedOut &&
    result.stalled !== true &&
    result.sweepFailure === undefined &&
    result.escapedDescendant !== true &&
    (result.outputTruncation?.length ?? 0) === 0 &&
    failure === undefined
  if (!clean) return true
  const subcommand = gitSubcommand(args)
  return subcommand === undefined || !PLUMBING_GIT_SUBCOMMANDS.has(subcommand)
}

/**
 * Run-owned raw artifacts; Process is still the only stream reader. The sink holds the capture in memory until the
 * invocation settles, because only then is the keep policy answerable: a kept output is written to its files exactly
 * as before (and `onClosed` deduplicates it), an unkept one opens no file and writes no byte. Past
 * {@link GIT_OUTPUT_MEMORY_BYTES} the sink spills to the files as it goes; if that invocation then turns out not worth
 * keeping, the spill is closed and removed, and the journal row says the output was not kept.
 */
function openGitOutput(stdout: string, stderr: string, onClosed: (path: string) => void): GitOutputSink {
  const pending: Record<"stdout" | "stderr", Uint8Array[]> = { stdout: [], stderr: [] }
  const bytes = { stdout: 0, stderr: 0 }
  let held = 0
  let fds: Readonly<{ stdout: number; stderr: number }> | undefined
  let closed = false
  const openFiles = (): Readonly<{ stdout: number; stderr: number }> => {
    if (fds !== undefined) return fds
    const out = openSync(stdout, "wx")
    let err: number
    try {
      err = openSync(stderr, "wx")
    } catch (error) {
      try {
        closeSync(out)
      } catch (closeError) {
        throw new AggregateError([error, closeError], `could not open raw Git output ${stderr} or close ${stdout}`)
      }
      throw error
    }
    fds = { stdout: out, stderr: err }
    return fds
  }
  const writeOne = (fd: number, stream: "stdout" | "stderr", chunk: Uint8Array): void => {
    let at = 0
    while (at < chunk.byteLength) {
      const wrote = writeSync(fd, chunk, at, chunk.byteLength - at)
      if (wrote === 0) throw new Error(`raw Git output ${stream} made no write progress`)
      at += wrote
    }
  }
  const flush = (): void => {
    const open = openFiles()
    for (const stream of ["stdout", "stderr"] as const) {
      for (const chunk of pending[stream]) writeOne(open[stream], stream, chunk)
      pending[stream].length = 0
    }
    held = 0
  }
  return {
    stdout,
    stderr,
    onOutput({ stream, chunk }) {
      if (closed) throw new Error(`raw Git output ${stream} is already closed`)
      bytes[stream] += chunk.byteLength
      if (fds !== undefined) {
        writeOne(fds[stream], stream, chunk)
        return
      }
      pending[stream].push(chunk)
      held += chunk.byteLength
      if (held > GIT_OUTPUT_MEMORY_BYTES) flush()
    },
    close({ keep }) {
      const settled = (): Readonly<{ kept: boolean; stdoutBytes: number; stderrBytes: number }> => ({
        kept: keep && fds !== undefined,
        stdoutBytes: bytes.stdout,
        stderrBytes: bytes.stderr,
      })
      if (closed) return settled()
      closed = true
      if (keep) flush()
      const open = fds
      if (open === undefined) return settled()
      const errors: unknown[] = []
      for (const stream of ["stdout", "stderr"] as const) {
        try {
          closeSync(open[stream])
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, `could not close raw Git output ${stdout}, ${stderr}`)
      if (keep) {
        onClosed(stdout)
        onClosed(stderr)
      } else {
        for (const path of [stdout, stderr]) {
          try {
            rmSync(path, { force: true })
          } catch (error) {
            errors.push(error)
          }
        }
        if (errors.length > 0) {
          throw new AggregateError(errors, `could not remove unkept raw Git output ${stdout}, ${stderr}`)
        }
      }
      return settled()
    },
  }
}

/**
 * Reading the log back.
 *
 * The writer above is one half of the JSONL format; these are the other, and
 * they live here so the format has ONE home and a change to it cannot land on
 * only one side. Nothing below writes.
 *
 * The journal is LOCAL to the machine the queue runs on: `<workdir>/logs/`,
 * and `workdir` is git configuration about THIS MACHINE (`yrd.workdir`). So a
 * reader on any other machine has no journal, and every field derived from one
 * — which check is running now, a run's id before it merged, when checking
 * began — is ABSENT there. Absent, and said out loud: {@link Journals.absent}
 * carries the sentence a caller prints, naming the directory it looked in.
 * Never a blank, never a zero.
 */

/** A check as a run's journal records it: the start row, and the end row when it ended. */
export type JournalCheck = Readonly<{
  name: string
  /** The phase it ran in — `submit`, `merge`, or `check`. */
  phase: string
  startedAt: Date
  /** The file it wrote; the start row names it before the check has written a byte. */
  log?: string
  /** Absent while it is still running: `end` is the one field only an ending can write. */
  endedAt?: Date
  /** How long it took, from the end row. */
  ms?: number
  /** The separate result row's measured verdict and exit, not the change's current state. */
  result?: "pass" | "fail" | "stuck" | "deferred"
  exit?: string
  /**
   * On a `base` phase row, which of the two base runs this was: `full` is the
   * whole check re-run at the settled base, `narrowed` is the scope the check
   * itself asked for (26180). Absent on every other phase, and on a
   * base row written before this field existed.
   */
  scope?: "narrowed" | "full"
}>

/**
 * One git command a round ran, as its journal row says it (25441): the row is
 * written when the command has finished. Output is never inline: `stdout` and
 * `stderr` are the run's raw files, read only when a reader asks for them, and
 * both are absent when the invocation failed before it could write any.
 */
export type JournalCommand = Readonly<{
  args: readonly string[]
  cwd: string
  exit?: number
  stdout?: string
  stderr?: string
  /** Why there is no output: the invocation's own failure, as the row says it. */
  failure?: string
  /**
   * The row says its raw output was deliberately not kept: the invocation exited cleanly and its bytes were plumbing
   * nothing reads after a merge (hh 38654). `args`, `exit` and `ms` are the record; a reader says so rather than
   * showing an empty pane.
   */
  output?: "not-kept"
  /** Milliseconds the command ran, when the row recorded it. */
  ms?: number
}>

/**
 * One step of a round (25441): compose, worktree, prepare, read, push, merge,
 * publish — the queue's own names — with the git commands it ran. Steps NEST
 * (a compose times its worktree inside it, measured on a live journal), so a
 * command belongs to the innermost step open when its row was written. That
 * pairing is exact because a round is serial within those nested scopes:
 * `timedStep` writes its end row on a throw too, and git rows come only from
 * the round's own runner. An end row settles its own start; a step still open
 * inside it was cut short by a killed call: it is closed there and `unended`.
 */
export type JournalStep = Readonly<{
  name: string
  phase: string
  startedAt: Date
  endedAt?: Date
  ms?: number
  threw?: true
  unended?: true
  commands: readonly JournalCommand[]
  /** git-super's own timed phases of a compose, written after its end row: sub-rows, never steps. */
  parts?: readonly Readonly<{ name: string; ms: number }>[]
}>

type JournalComposition = Readonly<{
  path: string
  base: string
  from: string
  to?: string
  merged: string
}>

/** What one run's journal says about one change. */
export type JournalRun = Readonly<{
  /** The run's own id, which is also its file's name. */
  id: string
  /** Durable queue-scoped number, present only after its first leased publication. */
  number?: number
  /** When the run started, read from the id itself. */
  startedAt: Date
  branch: string
  head: string
  /** Every check this run ran on this change, in the order it ran them. */
  checks: readonly JournalCheck[]
  /**
   * Every step of the round that touched this change, in journal order: its
   * own (compose, merge, …) and the round's (read), which serve every change
   * the round held (25441).
   */
  steps: readonly JournalStep[]
  /** Git commands the round ran outside any step; the display's `round` tab, shown only when non-empty. */
  commands: readonly JournalCommand[]
  /** The check running now: a start row this run never ended. */
  running?: JournalCheck
  /** The decision this run recorded — `checked`, `merged`, `failed`, `stuck` — when it made one. */
  decision?: string
  reason?: string
  incident?: Incident
  /** Original ref-write warnings; they are not decisions or queue incidents. */
  diagnostics?: readonly LogRecord[]
  /**
   * A row of this run's journal that could not be read, as the sentence saying
   * what was wrong with it. The row was skipped and everything else in the run
   * was kept (24408): a writer's short row costs the row it is on, never the
   * read. Absent when every row of this run about this change was sound.
   */
  malformed?: readonly string[]
  /**
   * A record kind in this run's journal that THIS reader's build does not know.
   * Reader version skew, never a writer defect: the reader folds every kind it
   * knows and names the rest here, so no row is left at a last-known state
   * without saying why (24735, @cto 056e31bf). Absent when every kind is known.
   */
  unknownKinds?: readonly string[]
  /** The target recorded in this run's header; never borrowed from a later run. */
  base?: string
  /** The merge commit this run recorded, if it recorded one. */
  merge?: string
  /** Component pins this change's run composed from its settled merge rows. */
  compositions?: readonly JournalComposition[]
  /** Last non-diagnostic record, or the first diagnostic when there is no other record. */
  at: Date
}>

/** Row facts acquired without command detail; omission cannot be mistaken for an empty detail array. */
export type JournalSummary = Omit<JournalRun, "steps" | "commands">

export type Journals<Run extends JournalSummary = JournalRun> = Readonly<{
  /** The directory that was read. */
  dir: string
  /** Why there is nothing, when there is nothing: a sentence naming what was looked for and where. */
  absent?: string
  /** No-Run observations; only explicit complete pre-execution evidence makes one expected. */
  missingRunTrailers?: readonly Readonly<{
    branch: string
    head: string
    segment?: string
    state?: string
    expected?: boolean
    reason?: string
    /** Presentation scope, without discarding facts about other acquired changes. */
    selected?: boolean
  }>[]
  /**
   * Every journal row in the window that could not be read, each naming the run
   * it was in, the `<branch>@<head>` when attributable, and what was wrong with it.
   * Empty when the window was clean — never absent, because a caller that
   * prints nothing here is stating that every row read, and a skipped row that
   * nobody prints is exactly the silent error this reader must not commit.
   */
  malformed: readonly Readonly<{
    run: string
    key?: string
    message: string
    reason?: string
    /** Identity from acquired event history only; absent when unattributable. */
    branch?: string
    head?: string
    segment?: string
    state?: string
    selected?: boolean
  }>[]
  /**
   * How many round journals had to be read RAW because their disposable
   * projection could not be reused, and why — ONE counted fact per reason,
   * never one entry per journal.
   *
   * Every round of a long-lived queue falls back together when the projections
   * are absent (they arrived on 2026-10-10, so the whole prior window reads
   * raw), and a per-journal list of that is the same sentence megabytes over
   * (@i/10-yrd/28799: 3,006 entries, 971 kB of `--json`, on every read). The
   * count is what a reader acts on; the example is what a repair needs.
   */
  fallbacks?: JournalProjectionFallbackSummary
  /**
   * Round journals inside the same window that this read did NOT
   * open, and why: a SELECTION reads only the runs it was given. Present only
   * when that left something behind; a narrowing nobody states is exactly the
   * silent "no results" this reader must not commit.
   *
   * A GLOBAL read leaves nothing unread: every round in the window is opened,
   * and a round whose projection is gone is read RAW rather than skipped, so no
   * listed change loses the fact its own journal holds, including one whose
   * journal is older than every round beside it (@i/10-yrd/28799 finding 1).
   */
  unread?: number
  /** Every run that wrote about a change, newest run first, keyed `<branch>@<head>`. */
  runs: ReadonlyMap<string, readonly Run[]>
}>

/** The key a change's runs are held under: the same `<branch>@<head>` a change ref is named by. */
export function journalKey(branch: string, head: string): string {
  return `${branch}@${head}`
}

/**
 * When a run started, read from its own id. `runId` mints
 * `q-<ISO with -:. removed>-<random>`, so the instant is IN the name and a
 * reader can window the files it opens without opening any of them.
 * Undefined for a name that is not one of ours.
 */
export function runStartedAt(id: string): Date | undefined {
  const stamp = /^q-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/u.exec(id)
  if (stamp === null) return undefined
  const [, year, month, day, hour, minute, second, milliseconds] = stamp
  if ([year, month, day, hour, minute, second, milliseconds].some((part) => part === undefined)) return undefined
  const at = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}.${milliseconds}Z`)
  return Number.isNaN(at.getTime()) ? undefined : at
}

/** One run's journal, read: every record it wrote, in order. A line that is not a record is skipped and counted, never guessed at. */
export function readRunLog(dir: string, run: string): readonly LogRecord[] {
  return readRunLogWithMalformed(dir, run).records
}

function readRunLogWithMalformed(dir: string, run: string) {
  return runLogRecords(readJournalText(dir, run))
}

/**
 * One physical post-header line. A zero-filled record may erase its newline
 * and leave the next intact record after leading NULs: recover only that
 * suffix, once, while naming the damage. Never search for a brace or trim a
 * corrupt suffix. Header readers and projection publication remain strict.
 */
export function readJournalLine(
  line: string,
  number: number,
): Readonly<{ value?: Readonly<Record<string, unknown> & { kind: string }>; malformed?: string }> {
  let value: unknown
  let malformed: string | undefined
  try {
    value = JSON.parse(line)
  } catch (error) {
    const nuls = /^\0+/u.exec(line)?.[0].length ?? 0
    if (nuls === 0) return { malformed: `record ${number} is not JSON: ${String(error)}` }
    try {
      value = JSON.parse(line.slice(nuls))
      malformed = `record ${number} skipped ${nuls} leading NUL bytes; kept the following record`
    } catch (suffixError) {
      return { malformed: `record ${number} is not JSON after ${nuls} leading NUL bytes: ${String(suffixError)}` }
    }
  }
  if (typeof value !== "object" || value === null || typeof (value as Record<string, unknown>).kind !== "string") {
    return {
      malformed: `record ${number} is not a journal object with a kind${malformed === undefined ? "" : `; ${malformed}`}`,
    }
  }
  return {
    value: value as Readonly<Record<string, unknown> & { kind: string }>,
    ...(malformed === undefined ? {} : { malformed }),
  }
}

/** Projection publication must preserve the runner's stricter opening contract. */
function runLogRecords(
  text: string,
  projecting = false,
): Readonly<{ records: readonly LogRecord[]; malformed: readonly string[] }> {
  const records: LogRecord[] = []
  const malformed: string[] = []
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  let headed = false
  for (const [index, line] of lines.entries()) {
    if (projecting && !headed && line.trim() === "") throw new Error("empty record before run header")
    if (line.trim() === "") continue
    const read = projecting || !headed ? { value: JSON.parse(line) as unknown } : readJournalLine(line, index + 1)
    if ("malformed" in read && read.malformed !== undefined) malformed.push(read.malformed)
    const parsed = read.value
    if (parsed === undefined) continue
    if (projecting && !headed) {
      const prefix = parsed as LogRecord | null
      if (
        typeof prefix !== "object" ||
        prefix === null ||
        (prefix.kind !== "run" && prefix.kind !== "git") ||
        (prefix.kind === "git" &&
          (typeof prefix.run !== "string" || typeof prefix.at !== "string" || typeof prefix.evidence !== "string"))
      ) {
        throw new Error("invalid record before run header")
      }
      headed = prefix.kind === "run"
    }
    if (typeof parsed !== "object" || parsed === null) continue
    const record = parsed as LogRecord
    if (record.kind === "run") headed = true
    if (
      projecting &&
      typeof record.kind === "string" &&
      (typeof record.run !== "string" || typeof record.at !== "string")
    ) {
      throw new Error("runner record cannot be retained with its original fields")
    }
    if (typeof record.kind !== "string" || typeof record.run !== "string" || typeof record.at !== "string") continue
    records.push(record)
  }
  return { records, malformed }
}

const journalFileCache = new Map<
  string,
  { source: JournalSource; runs: readonly JournalSummary[]; malformed: readonly string[]; commandJournal: boolean }
>()

// Change the fold identity whenever JournalRun or runner interpretation changes.
// Exact equality is required: an older fold cannot recognize a newer artifact.
const JOURNAL_PROJECTION_SCHEMA = 2
// 4 (37491): a local-branch-retirement record no longer mints a change run; fold-3 artifacts carry that run.
const JOURNAL_PROJECTION_FOLD = 4

type JournalSource = Readonly<{
  run: string
  dev: string
  ino: string
  size: string
  mtimeNs: string
  ctimeNs: string
}>

export type JournalProjectionFallback = Readonly<{
  run: string
  reason: "missing" | "partial" | "corrupt" | "incompatible" | "source-changed" | "unreadable" | "unsupported-identity"
  detail: string
}>

/**
 * A whole read's projection fallbacks, counted — the shape every reader of
 * {@link Journals.fallbacks} gets instead of one {@link JournalProjectionFallback}
 * per journal. Bounded by the number of DISTINCT reasons (at most seven), so it
 * is the same size whether one round fell back or all 3,006 did
 * (@i/10-yrd/28799).
 */
export type JournalProjectionFallbackSummary = Readonly<{
  /** Round journals read raw, each counted once under its own reason. */
  count: number
  /** One entry per distinct reason, with its count and ONE example detail. */
  reasons: readonly Readonly<{
    reason: JournalProjectionFallback["reason"]
    count: number
    /** The first detail seen for this reason: the path and the error, as the per-journal read would have said it. */
    example: string
  }>[]
  /** Rebuilt projections this read persisted beside their raw journals, so later reads find them present (28908). */
  persisted?: number
  /**
   * Persist attempts that failed, counted, with the FIRST failure's artifact
   * path and error: a write refusal must be named where the fallback is
   * reported, never swallowed while every read goes on saying only "missing".
   */
  persistFailures?: Readonly<{ count: number; example: string }>
}>

export type JournalProjectionRead<Run extends JournalSummary = JournalRun> =
  | Readonly<{
      kind: "projection"
      source: JournalSource
      runs: readonly Run[]
      runnerRecords: readonly LogRecord[]
    }>
  | Readonly<{ kind: "raw"; source?: JournalSource; fallback: JournalProjectionFallback }>

class UnsupportedJournalIdentity extends Error {}

function journalPath(dir: string, id: string): string {
  return join(dir, `${id}.jsonl`)
}

/** The plain projection beside a run journal, whichever physical file holds the journal. */
function projectionPath(dir: string, id: string): string {
  return join(dir, `${id}.projection.json`)
}

const GZIP_JOURNAL = ".jsonl.gz"

/**
 * The run ids a directory listing holds journals for, each once (34923). Log
 * retention keeps an old journal as `<id>.jsonl.gz`; a run present as both
 * plain and gzip during an interrupted conversion is one run, read plain.
 */
function journalIds(names: readonly string[], keep: (name: string) => boolean = () => true): readonly string[] {
  const ids = new Set<string>()
  for (const name of names) {
    if (!keep(name)) continue
    if (name.endsWith(".jsonl")) ids.add(name.slice(0, -".jsonl".length))
    else if (name.endsWith(GZIP_JOURNAL)) ids.add(name.slice(0, -GZIP_JOURNAL.length))
  }
  return [...ids]
}

/**
 * The one physical-file resolution for a retained log file (34923): use the
 * plain path, and only when that is GENUINELY absent (ENOENT) its gzip copy
 * `<path>.gz`, which log retention keeps. Any other failure of the plain
 * file — permission, I/O — is that failure, never absence. Neither present
 * throws the plain file's own ENOENT, so callers keep telling a missing file
 * apart. Journals and round output (yrd-cli's output panes) both read through
 * it, so there is one rule for what a retained file is.
 */
function onRetainedFile<T>(plain: string, read: (path: string, compressed: boolean) => T): T {
  try {
    return read(plain, false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    try {
      return read(`${plain}.gz`, true)
    } catch (compressedError) {
      if ((compressedError as NodeJS.ErrnoException).code === "ENOENT") throw error
      throw compressedError
    }
  }
}

/** A retained file's bytes, from whichever physical file {@link onRetainedFile} resolves. A corrupt gzip is named, never absent. */
export function readRetainedFile(plain: string): Buffer {
  return onRetainedFile(plain, (path, compressed) => {
    const bytes = readFileSync(path)
    if (!compressed) return bytes
    try {
      return gunzipSync(bytes)
    } catch (error) {
      throw new Error(`${path} is not a readable gzip: ${String(error)}`, { cause: error })
    }
  })
}

/** A logical run journal: `<id>.jsonl`, else `<id>.jsonl.gz` ({@link onRetainedFile}). */
function onJournalFile<T>(dir: string, id: string, read: (path: string, compressed: boolean) => T): T {
  return onRetainedFile(journalPath(dir, id), read)
}

function readJournalText(dir: string, id: string): string {
  return readRetainedFile(journalPath(dir, id)).toString("utf8")
}

/** Metadata identity for completed local append-only journals; never a content hash. Identity of the file actually read. */
function journalSource(dir: string, run: string): JournalSource {
  return onJournalFile(dir, run, (path) => journalFileSource(path, run))
}

function journalFileSource(path: string, run: string): JournalSource {
  const stat = statSync(path, { bigint: true })
  const fields = ["dev", "ino", "size", "mtimeNs", "ctimeNs"] as const
  for (const field of fields) {
    if (typeof stat[field] !== "bigint") {
      throw new UnsupportedJournalIdentity(`journal ${path}: source identity ${field} is unsupported on this platform`)
    }
  }
  return {
    run,
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  }
}

function sameJournalSource(left: JournalSource, right: JournalSource): boolean {
  return (Object.keys(left) as (keyof JournalSource)[]).every((field) => left[field] === right[field])
}

function projectionObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected an object")
  return value as Record<string, unknown>
}

function projectionDate(value: unknown): Date {
  if (typeof value !== "string") throw new Error("expected a serialized date")
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error(`invalid serialized date: ${value}`)
  return date
}

function projectionStrings(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

function projectionRecord(value: unknown): value is LogRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.kind === "string" && typeof record.run === "string" && typeof record.at === "string"
}

function projectionCheck(value: unknown): JournalCheck {
  const check = projectionObject(value)
  if (
    typeof check.name !== "string" ||
    typeof check.phase !== "string" ||
    ["log", "exit"].some((key) => check[key] !== undefined && typeof check[key] !== "string") ||
    (check.ms !== undefined && typeof check.ms !== "number") ||
    (check.scope !== undefined && check.scope !== "narrowed" && check.scope !== "full") ||
    (check.result !== undefined && !["pass", "fail", "stuck", "deferred"].includes(String(check.result)))
  ) {
    throw new Error("invalid check facts")
  }
  return {
    ...check,
    startedAt: projectionDate(check.startedAt),
    ...(check.endedAt === undefined ? {} : { endedAt: projectionDate(check.endedAt) }),
  } as JournalCheck
}

function projectionSummary(value: unknown, source: JournalSource): JournalSummary {
  const run = projectionObject(value)
  if (
    run.id !== source.run ||
    typeof run.branch !== "string" ||
    typeof run.head !== "string" ||
    !Array.isArray(run.checks) ||
    run.steps !== undefined ||
    run.commands !== undefined ||
    ["base", "merge", "reason"].some((key) => run[key] !== undefined && typeof run[key] !== "string") ||
    (run.number !== undefined && (!Number.isSafeInteger(run.number) || Number(run.number) < 1)) ||
    (run.decision !== undefined && (typeof run.decision !== "string" || !TERMINAL_DECISIONS.has(run.decision))) ||
    ["malformed", "unknownKinds"].some((key) => run[key] !== undefined && !projectionStrings(run[key])) ||
    (run.diagnostics !== undefined && (!Array.isArray(run.diagnostics) || !run.diagnostics.every(projectionRecord)))
  ) {
    throw new Error("invalid run facts")
  }
  const decodedIncident = run.incident === undefined ? undefined : incidentIn(projectionObject(run.incident))
  if (decodedIncident !== undefined && decodedIncident.kind !== "incident") {
    throw new Error("invalid incident facts")
  }
  if (
    run.compositions !== undefined &&
    (!Array.isArray(run.compositions) ||
      run.compositions.some((entry) => {
        const composition = projectionObject(entry)
        return (
          ["path", "base", "from", "merged"].some((key) => typeof composition[key] !== "string") ||
          (composition.to !== undefined && typeof composition.to !== "string")
        )
      }))
  ) {
    throw new Error("invalid composition facts")
  }
  const startedAt = projectionDate(run.startedAt)
  if (startedAt.getTime() !== runStartedAt(source.run)?.getTime()) throw new Error("run start does not match its id")
  return {
    ...run,
    id: source.run,
    branch: run.branch,
    head: run.head,
    ...(decodedIncident === undefined ? {} : { incident: decodedIncident.incident }),
    startedAt,
    at: projectionDate(run.at),
    checks: run.checks.map(projectionCheck),
    ...(run.running === undefined ? {} : { running: projectionCheck(run.running) }),
  } as JournalSummary
}

/** Shared acquisition for detail and runner readers. Invalid cache bytes never replace raw truth. */
export function readJournalProjection(
  dir: string,
  id: string,
  options: Readonly<{ detail: "omit" }>,
): JournalProjectionRead<JournalSummary>
export function readJournalProjection(
  dir: string,
  id: string,
  options?: Readonly<{ detail?: "include" }>,
): JournalProjectionRead
export function readJournalProjection(
  dir: string,
  id: string,
  options: Readonly<{ detail?: "include" | "omit" }>,
): JournalProjectionRead<JournalSummary>
export function readJournalProjection(
  dir: string,
  id: string,
  options: Readonly<{ detail?: "include" | "omit" }> = {},
): JournalProjectionRead<JournalSummary> {
  const path = journalPath(dir, id)
  const artifact = projectionPath(dir, id)
  let source: JournalSource | undefined
  const raw = (reason: JournalProjectionFallback["reason"], detail: string): JournalProjectionRead<JournalSummary> => ({
    kind: "raw",
    ...(source === undefined ? {} : { source }),
    fallback: { run: id, reason, detail },
  })
  try {
    source = journalSource(dir, id)
  } catch (error) {
    return raw(error instanceof UnsupportedJournalIdentity ? "unsupported-identity" : "unreadable", String(error))
  }
  let text: string
  try {
    text = readFileSync(artifact, "utf8")
  } catch (error) {
    return raw(
      (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable",
      `${artifact}: ${String(error)}`,
    )
  }
  try {
    const parsed = projectionObject(JSON.parse(text))
    if (
      parsed.schema === undefined ||
      parsed.fold === undefined ||
      parsed.source === undefined ||
      !Array.isArray(parsed.runs) ||
      !Array.isArray(parsed.runnerRecords)
    ) {
      return raw("partial", `${artifact}: incomplete projection`)
    }
    if (parsed.schema !== JOURNAL_PROJECTION_SCHEMA || parsed.fold !== JOURNAL_PROJECTION_FOLD) {
      return raw("incompatible", `${artifact}: schema=${String(parsed.schema)} fold=${String(parsed.fold)}`)
    }
    const held = projectionObject(parsed.source)
    if (Object.keys(source).some((field) => typeof held[field] !== "string")) {
      return raw("partial", `${artifact}: incomplete source identity`)
    }
    if (!sameJournalSource(source, held as JournalSource)) {
      return raw("source-changed", `${path}: source identity differs from projection`)
    }
    if (
      !parsed.runnerRecords.every(projectionRecord) ||
      parsed.runnerRecords.some((record) => record.kind === "git" || record.run !== id)
    ) {
      return raw("corrupt", `${artifact}: invalid runner records`)
    }
    if (!parsed.runnerRecords.some((record) => record.kind === "run")) {
      return raw("partial", `${artifact}: no run header`)
    }
    const capturedSource = source
    let runs: readonly JournalSummary[] = parsed.runs.map((run) => projectionSummary(run, capturedSource))
    if (options.detail !== "omit") {
      const startedAt = runStartedAt(id)
      if (startedAt === undefined) return raw("partial", `${path}: no recognized run start identity`)
      try {
        // The compact artifact owns summary facts; complete command and step
        // detail stays in the canonical raw fold. Never fabricate empty arrays.
        const read = readRunLogWithMalformed(dir, id)
        if (read.malformed.length > 0) {
          return raw(
            "unreadable",
            `${path}: raw journal has ${read.malformed.length} malformed record(s) under a matching projection identity`,
          )
        }
        runs = runsIn(read.records, id, startedAt, "include")
      } catch (error) {
        return raw("unreadable", `${path}: full journal detail could not be read: ${String(error)}`)
      }
    }
    let after: JournalSource
    try {
      after = journalSource(dir, id)
    } catch (error) {
      // Failure to validate the source is an I/O/identity fallback, not corrupt
      // projection bytes. Do not reuse a raw cache under the earlier identity.
      source = undefined
      return raw(error instanceof UnsupportedJournalIdentity ? "unsupported-identity" : "unreadable", String(error))
    }
    if (!sameJournalSource(source, after)) {
      // A raw process-cache hit must also be judged against the new source,
      // not the identity from before the append that invalidated this artifact.
      source = after
      return raw("source-changed", `${path}: changed while loading projection`)
    }
    return { kind: "projection", source, runs, runnerRecords: parsed.runnerRecords }
  } catch (error) {
    return raw("corrupt", `${artifact}: ${String(error)}`)
  }
}

function pruneJournalCache(dir: string, windowed: readonly string[]): void {
  const live = new Set(
    windowed.flatMap((id) => ["include", "omit"].map((detail) => `${journalPath(dir, id)}\0${detail}`)),
  )
  const prefix = dir.endsWith("/") ? dir : `${dir}/`
  for (const key of journalFileCache.keys()) {
    if (key.startsWith(prefix) && !live.has(key)) journalFileCache.delete(key)
  }
  const livePaths = new Set(windowed.map((id) => journalPath(dir, id)))
  for (const key of failedJournalPersists.keys()) {
    if (key.startsWith(prefix) && !livePaths.has(key.slice(0, key.indexOf("\0")))) failedJournalPersists.delete(key)
  }
}

/**
 * The round journals a directory holds inside the same window a read
 * applies — the set a SELECTION left behind, counted rather than opened.
 *
 * A directory that cannot be listed is NOT "none". The caller is about to state
 * how many rounds it left behind, and reading a listing failure as an empty
 * window would turn a permission or I/O failure into a complete-looking count
 * (@i/10-yrd/28799 finding 2). It throws, and {@link unreadInWindow} says so.
 */
function journalsInWindow(dir: string, now: Date, sinceMs: number): readonly string[] {
  return journalIds(readdirSync(dir)).filter((id) => {
    const startedAt = runStartedAt(id)
    return startedAt !== undefined && now.getTime() - startedAt.getTime() <= sinceMs
  })
}

/**
 * How many rounds of the same window a SELECTION left behind — and, when that
 * window could not be listed at all, the sentence saying so instead of a zero
 * that reads as "this read reached everything" (@i/10-yrd/28799 finding 2).
 */
function unreadInWindow(
  dir: string,
  now: Date,
  sinceMs: number,
  selected: ReadonlySet<string>,
): Readonly<{ count: number; failure?: string }> {
  let ids: readonly string[]
  try {
    ids = journalsInWindow(dir, now, sinceMs)
  } catch (error) {
    return {
      count: 0,
      failure: `the rounds this read left behind could not be counted: ${dir} — ${String(error)}`,
    }
  }
  return { count: ids.filter((id) => !selected.has(id)).length }
}

/**
 * Count a read's projection fallbacks by reason, keeping ONE example detail
 * per reason. A reader acts on the count and repairs from the example; the
 * per-journal rest is the same sentence repeated once per round
 * (@i/10-yrd/28799).
 */
function summariseFallbacks(
  fallbacks: readonly JournalProjectionFallback[],
  persists: readonly JournalPersistOutcome[] = [],
): JournalProjectionFallbackSummary {
  const byReason = new Map<JournalProjectionFallback["reason"], { count: number; example: string }>()
  for (const fallback of fallbacks) {
    const held = byReason.get(fallback.reason)
    if (held === undefined) byReason.set(fallback.reason, { count: 1, example: fallback.detail })
    else held.count += 1
  }
  const persisted = persists.filter((persist) => persist.kind === "persisted").length
  const failures = persists.flatMap((persist) => (persist.kind === "failed" ? [persist.detail] : []))
  const firstFailure = failures[0]
  return {
    count: fallbacks.length,
    reasons: [...byReason].map(([reason, held]) => ({ reason, count: held.count, example: held.example })),
    ...(persisted === 0 ? {} : { persisted }),
    ...(firstFailure === undefined ? {} : { persistFailures: { count: failures.length, example: firstFailure } }),
  }
}

/** What one attempt to persist a rebuilt projection did, carried into the read's fallback facts. */
type JournalPersistOutcome = Readonly<{ kind: "persisted" }> | Readonly<{ kind: "failed"; detail: string }>

/**
 * Failed persist attempts, one per journal source per process: a logs
 * directory that refuses writes must not be charged a full raw fold on every
 * cache hit. The recorded failure still reports on every read that meets it,
 * and a journal whose source next changes earns a fresh attempt.
 */
const failedJournalPersists = new Map<string, string>()

/**
 * May a read repair this artifact by rewriting it from the raw journal?
 * A definite defect of THIS artifact — absent, incomplete, or invalid — or
 * an artifact an older writer than this one left. Never an artifact whose
 * schema or fold is NEWER than this writer's: in a rolling landing the newer
 * process owns it, and an older reader rewriting it would downgrade it on
 * every read and the two would ping-pong. A version that cannot be ordered
 * is reported and left alone.
 */
function repairableProjection(
  dir: string,
  id: string,
  fallback: JournalProjectionFallback,
  sourceTerminal: () => boolean,
): boolean {
  // Declared-version protection takes precedence over shape repair: the
  // projection reader checks shape before versions, so an artifact a newer
  // writer left can surface as "partial" merely for missing a field this
  // build does not know. Whatever its shape, an artifact that DECLARES a
  // newer schema or fold than this writer's is never overwritten.
  let declared: { schema: unknown; fold: unknown } | undefined
  try {
    const parsed = projectionObject(JSON.parse(readFileSync(join(dir, `${id}.projection.json`), "utf8")))
    declared = { schema: parsed.schema, fold: parsed.fold }
  } catch {
    // silent-fallback-allow: an unreadable artifact declares no version, so there is nothing newer to protect; the fallback reason below decides repair on its own.
  }
  // A PRESENT version field blocks repair unless it orders as this writer's
  // own or older: newer is a rolling landing's property, and unorderable
  // (a string, null, a fraction) cannot be told from newer, so it is left
  // alone too. Only an ABSENT field declares nothing to protect.
  const blocksRepair = (value: unknown, writer: number): boolean =>
    value !== undefined && !(typeof value === "number" && Number.isSafeInteger(value) && value <= writer)
  if (
    declared !== undefined &&
    (blocksRepair(declared.schema, JOURNAL_PROJECTION_SCHEMA) || blocksRepair(declared.fold, JOURNAL_PROJECTION_FOLD))
  ) {
    return false
  }
  switch (fallback.reason) {
    case "missing":
    case "partial":
    case "corrupt":
      return true
    case "incompatible": {
      // Repair only a version this writer can order as its own or older; an
      // unorderable one (either field unreadable as a safe integer) is
      // reported and left alone, exactly as a newer one is.
      const orderable = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
      return (
        declared !== undefined &&
        orderable(declared.schema) &&
        orderable(declared.fold) &&
        declared.schema <= JOURNAL_PROJECTION_SCHEMA &&
        declared.fold <= JOURNAL_PROJECTION_FOLD
      )
    }
    case "source-changed":
      // A journal that keeps growing must never be snapshotted over mid-growth, so a
      // source-changed artifact is normally left alone. Only a round whose writer is
      // proven GONE — its source can no longer move — may be rebuilt from the raw
      // journal, which then reads present on every later read (28918).
      return sourceTerminal()
    default:
      return false
  }
}

function attemptJournalPersist(dir: string, id: string, source: JournalSource): JournalPersistOutcome {
  const path = journalPath(dir, id)
  const key = `${path}\0${JSON.stringify(source)}`
  const recorded = failedJournalPersists.get(key)
  if (recorded !== undefined) return { kind: "failed", detail: recorded }
  try {
    persistJournalProjection(dir, id)
    return { kind: "persisted" }
  } catch (error) {
    const detail = `${projectionPath(dir, id)}: ${String(error)}`
    failedJournalPersists.set(key, detail)
    return { kind: "failed", detail }
  }
}

function cachedRunsIn(
  dir: string,
  id: string,
  startedAt: Date,
  detail: "include" | "omit",
  sourceTerminal: () => boolean,
  explicitRun: boolean,
): Readonly<{
  runs: readonly JournalSummary[]
  malformed: readonly string[]
  fallback?: JournalProjectionFallback
  persist?: JournalPersistOutcome
}> {
  const path = journalPath(dir, id)
  const cacheKey = `${path}\0${detail}`
  const projection = readJournalProjection(dir, id, { detail })
  if (projection.kind === "projection") {
    return { runs: projection.runs, malformed: [] }
  }
  const hit = journalFileCache.get(cacheKey)
  if (hit !== undefined && projection.source !== undefined && sameJournalSource(hit.source, projection.source)) {
    if (!explicitRun && hit.commandJournal) {
      return { runs: hit.runs, malformed: hit.malformed }
    }
    // A cache hit over a projection that still cannot be reused: an earlier
    // read in this process rebuilt from raw, so persist that rebuild now
    // (28908) — the read that pays is not always the read that rebuilds. The
    // same repair rule governs here as on the rebuild path below.
    const persist =
      projection.fallback !== undefined && repairableProjection(dir, id, projection.fallback, sourceTerminal)
        ? attemptJournalPersist(dir, id, projection.source)
        : undefined
    return {
      runs: hit.runs,
      malformed: hit.malformed,
      fallback: projection.fallback,
      ...(persist === undefined ? {} : { persist }),
    }
  }
  // Every round whose projection cannot be reused is read RAW. There is no
  // cutoff: an old round can be the ONLY journal a currently listed change has,
  // and a bound that reached it would drop that change's fact while the page
  // still read complete (@i/10-yrd/28799 finding 1).
  const read = readRunLogWithMalformed(dir, id)
  const rawRecords = read.records
  const commandJournal = rawRecords.find((record) => record.kind === "run")?.command !== undefined
  const runs = [...runsIn(rawRecords, id, startedAt, detail)]
  let persist: JournalPersistOutcome | undefined
  if (projection.source !== undefined) {
    try {
      if (sameJournalSource(projection.source, journalSource(dir, id))) {
        journalFileCache.set(cacheKey, { source: projection.source, runs, malformed: read.malformed, commandJournal })
        // The raw rebuild just paid for these facts: persist them through the
        // one projection writer so the next read finds the projection present
        // instead of rebuilding (and re-noticing) forever. The writer folds
        // the raw journal itself, so even a summary (omit) read persists the
        // compact summary artifact — every later summary read is served
        // from it, while full detail remains in the raw journal. A failed write
        // changes nothing this read returns; it is counted and named in the
        // read's fallback facts instead of swallowed.
        if (
          (explicitRun || !commandJournal) &&
          projection.fallback !== undefined &&
          repairableProjection(dir, id, projection.fallback, sourceTerminal)
        ) {
          persist = attemptJournalPersist(dir, id, projection.source)
        }
      }
    } catch (error) {
      // Raw facts were read successfully. Optional process caching must not
      // turn a failed metadata check into a refusal of those facts.
      if (!explicitRun && commandJournal) {
        return { runs, malformed: read.malformed }
      }
      return {
        runs,
        malformed: read.malformed,
        fallback: {
          run: id,
          reason: error instanceof UnsupportedJournalIdentity ? "unsupported-identity" : "unreadable",
          detail: `${path}: ${String(error)}`,
        },
      }
    }
  }
  // Standalone CLI command journals (`drop --local`, `drop --local --release-checkout`,
  // `drop --retire`, `drop --issue`, `withdraw`, `author release`) share `<workdir>/logs/`
  // and carry `command` on their `run` header. When scanning `logs/` without an explicit
  // run selection, do not report their absent projection as a queue round fallback (30401).
  if (!explicitRun && commandJournal) {
    return { runs, malformed: read.malformed }
  }
  return {
    runs,
    malformed: read.malformed,
    fallback: projection.fallback,
    ...(persist === undefined ? {} : { persist }),
  }
}

/** The service pages after this many consecutive publication refusals. */
const PUBLICATION_REFUSAL_THRESHOLD = 3

type JournalBudget = Readonly<{ name: string; journals: number }>
type ExhaustedJournalWindow = JournalBudget & Readonly<{ oldestFile: string }>

/** Read this marker's consecutive refused publications and retain the oldest observed journal time. */
function recentPublicationWarnings(
  dir: string,
  ref: string,
  marker: string,
  openedAt: Date,
  subject: "cas-refused" | "publication-not-landed" | "publication-rejected",
  budget?: JournalBudget,
  targetParent?: string,
): Readonly<{
  count: number
  firstAt?: string
  windowExhausted?: ExhaustedJournalWindow
  rejection?: Readonly<{ reason: string; remoteReasons: readonly string[] }>
}> {
  if (
    budget !== undefined &&
    (budget.name.trim() === "" || !Number.isSafeInteger(budget.journals) || budget.journals < 1)
  ) {
    throw new Error(`publication warning scan needs a named positive journal budget, got ${JSON.stringify(budget)}`)
  }
  let names: readonly string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { count: 0 }
    throw error
  }
  const firstRun = `q-${openedAt.toISOString().replace(/[-:.]/gu, "")}`
  const ids = [...journalIds(names, (name) => name.startsWith("q-"))].sort().reverse()
  // A runner-written marker may be born after its run journal opened. Include
  // that run and all timestamp ties. The CLI's ROUND_LOCK serializes rounds in
  // one workdir, so the runner's clock gives this exact bound. A foreign writer
  // can supply Time: from another clock: callers must use epoch with an explicit
  // journal budget for those markers, never use that Time: to exclude journals.
  const birthRun = ids.findIndex((id) => id.slice(0, firstRun.length) <= firstRun)
  const birthTime = ids[birthRun]?.slice(0, firstRun.length)
  let end = birthRun
  while (birthTime !== undefined && ids[end + 1]?.slice(0, firstRun.length) === birthTime) end++
  const candidates = birthRun === -1 ? ids : ids.slice(0, end + 1)
  let count = 0
  let firstAt: string | undefined
  let windowExhausted: ExhaustedJournalWindow | undefined
  for (const [index, id] of candidates.entries()) {
    if (budget !== undefined && index === budget.journals) {
      const oldestFile = candidates[index - 1]
      if (oldestFile === undefined) throw new Error(`${budget.name}: exhausted scan has no oldest journal`)
      return { count, firstAt, windowExhausted: { ...budget, oldestFile } }
    }
    for (const record of [...readRunLog(dir, id)].reverse()) {
      if (record.ref !== ref || record.marker !== marker) continue
      if (record.kind === "merge") return { count, firstAt }
      if (subject === "publication-rejected") {
        if (record.kind !== "warning" || record.subject !== subject || record.targetParent !== targetParent) {
          continue
        }
        if (
          typeof record.reason !== "string" ||
          !Array.isArray(record.remoteReasons) ||
          !record.remoteReasons.every((reason) => typeof reason === "string")
        ) {
          throw new Error(`${id}: unreadable publication rejection for ${ref} at ${marker}`)
        }
        return { count: 1, rejection: { reason: record.reason, remoteReasons: record.remoteReasons } }
      }
      if (
        record.kind === "warning" &&
        (record.subject === "cas-refused" || record.subject === "publication-not-landed") &&
        record.subject !== subject
      ) {
        return { count, firstAt }
      }
      if (record.kind === "warning" && record.subject === subject) {
        if (record.windowExhausted !== undefined) {
          if (
            typeof record.windowExhausted !== "string" ||
            typeof record.windowBudget !== "string" ||
            typeof record.windowBudgetJournals !== "number" ||
            !Number.isSafeInteger(record.windowBudgetJournals) ||
            record.windowBudgetJournals < 1
          ) {
            throw new Error(`${id}: unreadable exhausted publication warning budget`)
          }
          windowExhausted ??= {
            oldestFile: record.windowExhausted,
            name: record.windowBudget,
            journals: record.windowBudgetJournals,
          }
        }
        count = Math.min(PUBLICATION_REFUSAL_THRESHOLD, count + 1)
        firstAt = record.at
        if (count === PUBLICATION_REFUSAL_THRESHOLD) {
          return { count, firstAt, ...(windowExhausted === undefined ? {} : { windowExhausted }) }
        }
      }
    }
  }
  return { count, firstAt, ...(windowExhausted === undefined ? {} : { windowExhausted }) }
}

/** Count a marker's typed CAS refusals across run journals. */
export function recentCasRefusals(dir: string, ref: string, marker: string, openedAt: Date): number {
  return recentPublicationWarnings(dir, ref, marker, openedAt, "cas-refused").count
}

/** The existing CAS streak, including its earliest journaled refusal. */
export function recentCasRefusalStreak(
  dir: string,
  ref: string,
  marker: string,
  openedAt: Date,
  budget?: JournalBudget,
): Readonly<{ count: number; firstAt?: string; windowExhausted?: ExhaustedJournalWindow }> {
  return recentPublicationWarnings(dir, ref, marker, openedAt, "cas-refused", budget)
}

/** Count a marker's consecutive transport outcomes that definitely did not land. */
export function recentPublicationNotLanded(dir: string, ref: string, marker: string, openedAt: Date): number {
  return recentPublicationWarnings(dir, ref, marker, openedAt, "publication-not-landed").count
}

/** A known rejected merge for the same chain marker and target parent, retained across service rounds. */
export function recentPublicationRejected(
  dir: string,
  ref: string,
  marker: string,
  targetParent: string,
  openedAt: Date,
): Readonly<{ reason: string; remoteReasons: readonly string[] }> | undefined {
  return recentPublicationWarnings(dir, ref, marker, openedAt, "publication-rejected", undefined, targetParent)
    .rejection
}

/** How far back a default read reaches for ended changes: the rows `list` shows, the runs it reads and `queue stats` (28925). `--all` reads past it. */
export const READ_HORIZON_MS = 24 * 60 * 60 * 1000

/**
 * How far back a full read (`--all`, `--drafts`, `queue show --all`) reads run journals when nothing narrower is asked:
 * the seven days such a read has always covered. Journals are kept forever (log retention prunes raw output only), so
 * nothing else bounds it; a windowed read names its runs, and `queue stats` reads its own window (28925).
 */
export const FULL_READ_RUNS_MS = 7 * 24 * 60 * 60 * 1000

export type ReadJournalsOptions = Readonly<{
  /** Detail is eager by default; a list explicitly asks for row facts only. */
  detail?: "include" | "omit"
  now?: Date
  /** How far back the runs read reach; absent, {@link READ_HORIZON_MS}, the window `list` reads ended rows over. */
  sinceMs?: number
  /** Explicit event-linked runs, including those outside the global reading's time window. */
  runIds?: readonly string[]
  /** Keep only this change's facts from a selected round shared with other changes. */
  branch?: string
  /**
   * Injected liveness (28918): did the round that wrote this run journal lose its
   * writer — so the journal can never grow again? Only a round proven terminal may
   * have a source-changed projection rebuilt from its raw journal. Absent, or any
   * value other than `true`, means "not proven terminal" and the artifact is left
   * alone. The core never reads process liveness itself; the CLI injects it.
   */
  runTerminal?: (id: string) => boolean
}>

/**
 * Every run journal in the window, read into what each says about each change.
 *
 * The window is applied to the FILE NAME, so a directory holding months of runs
 * costs one `readdir` and opens only the files that can still be about a row on
 * screen. A run whose name is not one of ours is not opened at all, and the
 * count of them is in {@link Journals.absent} when nothing else was found.
 */
export function readJournals(dir: string, options: ReadJournalsOptions & { detail: "omit" }): Journals<JournalSummary>
export function readJournals(dir: string, options?: ReadJournalsOptions & { detail?: "include" }): Journals
export function readJournals(dir: string, options: ReadJournalsOptions): Journals<JournalSummary>
export function readJournals(dir: string, options: ReadJournalsOptions = {}): Journals<JournalSummary> {
  const now = options.now ?? new Date()
  const sinceMs = options.sinceMs ?? READ_HORIZON_MS
  const selected = new Set(options.runIds ?? [])
  // What a SELECTION leaves behind in the same window, counted ONCE and before
  // any early return can drop the count (@i/10-yrd/28799 finding 2).
  const left: Readonly<{ count: number; failure?: string }> =
    options.runIds === undefined ? { count: 0 } : unreadInWindow(dir, now, sinceMs, selected)
  let names: readonly string[]
  if (options.runIds === undefined) {
    try {
      names = readdirSync(dir)
    } catch (error) {
      const why = (error as NodeJS.ErrnoException).code === "ENOENT" ? "there is no such directory" : String(error)
      return { absent: `no run journal was read: ${dir} — ${why}`, dir, malformed: [], runs: new Map() }
    }
  } else {
    names = [...new Set(options.runIds)].map((id) => `${id}.jsonl`)
  }
  const ours = journalIds(names)
  const windowed = ours.filter((id) => {
    const startedAt = runStartedAt(id)
    return (
      startedAt !== undefined &&
      (options.runIds === undefined
        ? now.getTime() - startedAt.getTime() <= sinceMs
        : !id.includes("/") && !id.includes("\\"))
    )
  })
  if (windowed.length === 0) {
    if (options.runIds === undefined) pruneJournalCache(dir, [])
    const held =
      options.runIds !== undefined
        ? `journal detail unavailable: ${ours.length === 0 ? "no event-linked run selected" : `unrecognized event-linked run identities ${ours.map((id) => JSON.stringify(id)).join(", ")}`}${options.branch === undefined ? "" : ` for ${options.branch}`}`
        : ours.length === 0
          ? "it holds no run journal"
          : `its ${String(ours.length)} run journal(s) are all older than the window`
    const absent = `no run journal was read: ${dir} — ${held}`
    return {
      absent: left.failure === undefined ? absent : `${absent}; ${left.failure}`,
      dir,
      malformed: [],
      runs: new Map(),
      ...(left.count === 0 ? {} : { unread: left.count }),
    }
  }
  if (options.runIds === undefined) pruneJournalCache(dir, windowed)
  // A journal whose projection cannot be reused is read RAW, and that parse is
  // the whole cost of the fallback (3,006 of them were 971 kB of `--json`,
  // @i/10-yrd/28799). Every round in the window gets it: the summary bounds what
  // a read PRINTS, never which facts it reads (@i/10-yrd/28799 finding 1).
  const runs = new Map<string, JournalSummary[]>()
  const malformed: { run: string; key?: string; message: string }[] = []
  const fallbacks: JournalProjectionFallback[] = []
  const persists: JournalPersistOutcome[] = []
  const unavailable: string[] = []
  if (left.failure !== undefined) unavailable.push(left.failure)
  if (options.runIds !== undefined) {
    for (const id of ours.filter((id) => !windowed.includes(id))) {
      unavailable.push(
        `journal detail unavailable: event-linked run ${JSON.stringify(id)} has no recognized run identity in ${dir}`,
      )
    }
  }
  for (const id of [...windowed].sort()) {
    const startedAt = runStartedAt(id)
    if (startedAt === undefined) continue
    let read: ReturnType<typeof cachedRunsIn>
    try {
      read = cachedRunsIn(
        dir,
        id,
        startedAt,
        options.detail ?? "include",
        () => options.runTerminal?.(id) === true,
        options.runIds !== undefined,
      )
    } catch (error) {
      if (options.runIds === undefined) throw error
      if (options.runIds !== undefined && (error as NodeJS.ErrnoException).code === "ENOENT") {
        unavailable.push(
          `journal detail unavailable: selected run ${id} at ${journalPath(dir, id)} (or ${journalPath(dir, id)}.gz) is missing`,
        )
        continue
      }
      throw new Error(`cannot read run journal ${journalPath(dir, id)} (or its .gz copy): ${String(error)}`, {
        cause: error,
      })
    }
    if (read.fallback !== undefined) fallbacks.push(read.fallback)
    if (read.persist !== undefined) persists.push(read.persist)
    // Syntax damage belongs to the journal, even when no change survives.
    // Keep it once here; attributable semantic defects remain on change rows.
    for (const message of read.malformed) malformed.push({ run: id, message: `run journal ${id} ${message}` })
    for (const run of read.runs) {
      if (options.branch !== undefined && run.branch !== options.branch) continue
      const key = journalKey(run.branch, run.head)
      for (const message of run.malformed ?? []) malformed.push({ key, message, run: run.id })
      const held = runs.get(key)
      if (held === undefined) runs.set(key, [run])
      else held.unshift(run)
    }
  }
  // A selection reads only the runs it was given; the rounds it left in the same
  // window are COUNTED here, never dropped in silence.
  const unread = left.count
  return {
    dir,
    malformed,
    runs,
    ...(fallbacks.length === 0 ? {} : { fallbacks: summariseFallbacks(fallbacks, persists) }),
    ...(unread === 0 ? {} : { unread }),
    ...(unavailable.length === 0 ? {} : { absent: unavailable.join("; ") }),
  }
}

/** What one run's records say about each change it touched. */
/**
 * The steps of one run's journal and the git commands each ran, in journal
 * order (see {@link JournalStep} for why the pairing is exact). A step naming
 * a change is that change's; a step naming only the target (`read`) is the
 * round's. A row that is not a well-formed step or git row is left to
 * `runsIn`'s own reading and never invents a step.
 */
function stepsIn(records: readonly LogRecord[]): Readonly<{
  byChange: ReadonlyMap<string, readonly Readonly<{ order: number; step: JournalStep }>[]>
  round: readonly Readonly<{ order: number; step: JournalStep }>[]
  commands: readonly JournalCommand[]
}> {
  type Building = {
    order: number
    key?: string
    step: { -readonly [K in keyof JournalStep]: JournalStep[K] } & {
      commands: JournalCommand[]
      parts?: { name: string; ms: number }[]
    }
  }
  const built: Building[] = []
  const commands: JournalCommand[] = []
  // The steps open now, outermost first: a start pushes, its own end row pops it.
  const open: Building[] = []
  const date = (value: unknown): Date | undefined => {
    if (typeof value !== "string") return undefined
    const at = new Date(value)
    return Number.isNaN(at.getTime()) ? undefined : at
  }
  for (const [order, record] of records.entries()) {
    if (record.kind === "git") {
      const command = commandOf(record)
      if (command === undefined) continue
      const innermost = open.at(-1)
      if (innermost === undefined) commands.push(command)
      else innermost.step.commands.push(command)
      continue
    }
    if (record.kind !== "step" || typeof record.name !== "string") continue
    const key =
      typeof record.branch === "string" && typeof record.head === "string"
        ? journalKey(record.branch, record.head)
        : undefined
    if (record.within === "compose") {
      // git-super's phases, written after the compose's end row: parts of the last compose.
      const compose = built.findLast((entry) => entry.step.name === "compose" && entry.key === key)
      if (compose !== undefined && typeof record.ms === "number") {
        ;(compose.step.parts ??= []).push({ ms: record.ms, name: record.name })
      }
      continue
    }
    const startedAt = date(record.start)
    if (startedAt === undefined || typeof record.phase !== "string") continue
    const endedAt = date(record.end)
    if (endedAt === undefined) {
      const started: Building = {
        order,
        ...(key === undefined ? {} : { key }),
        step: { commands: [], name: record.name, phase: record.phase, startedAt },
      }
      built.push(started)
      open.push(started)
      continue
    }
    const ending = {
      endedAt,
      ...(typeof record.ms === "number" ? { ms: record.ms } : {}),
      ...(record.threw === true ? { threw: true as const } : {}),
    }
    // The end row settles its own start; anything still open inside it never ended.
    const at = open.findLastIndex(
      (entry) => entry.step.name === record.name && entry.step.startedAt.getTime() === startedAt.getTime(),
    )
    if (at === -1) {
      built.push({
        order,
        ...(key === undefined ? {} : { key }),
        step: { commands: [], name: record.name, phase: record.phase, startedAt, ...ending },
      })
      continue
    }
    for (const inner of open.splice(at + 1)) inner.step.unended = true
    const settled = open.pop()
    if (settled !== undefined) Object.assign(settled.step, ending)
  }
  const byChange = new Map<string, Readonly<{ order: number; step: JournalStep }>[]>()
  const round: Readonly<{ order: number; step: JournalStep }>[] = []
  for (const entry of built) {
    const settled = { order: entry.order, step: entry.step as JournalStep }
    if (entry.key === undefined) round.push(settled)
    else byChange.set(entry.key, [...(byChange.get(entry.key) ?? []), settled])
  }
  return { byChange, commands, round }
}

/** A git row as a command, with its raw output files named by the evidence path; undefined for a row that is not one. */
function commandOf(record: LogRecord): JournalCommand | undefined {
  const { args, cwd, evidence, exit, failure, ms, output } = record
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string") || typeof cwd !== "string") return undefined
  const stdout =
    typeof evidence === "string" && evidence.endsWith(".stdout.bin.json")
      ? evidence.slice(0, -".json".length)
      : undefined
  return {
    args: args as string[],
    cwd,
    ...(typeof exit === "number" ? { exit } : {}),
    ...(typeof ms === "number" ? { ms } : {}),
    ...(output === "not-kept" ? { output: "not-kept" as const } : {}),
    ...(stdout === undefined ? {} : { stdout, stderr: stdout.replace(/\.stdout\.bin$/u, ".stderr.bin") }),
    ...(typeof failure === "string" ? { failure } : {}),
  }
}

function runsIn(records: readonly LogRecord[], id: string, startedAt: Date, detail?: "include"): readonly JournalRun[]
function runsIn(
  records: readonly LogRecord[],
  id: string,
  startedAt: Date,
  detail: "include" | "omit",
): readonly JournalSummary[]
function runsIn(
  records: readonly LogRecord[],
  id: string,
  startedAt: Date,
  detail: "include" | "omit" = "include",
): readonly JournalSummary[] {
  // READER VERSION SKEW (24735, @cto 056e31bf): kinds this build knows are
  // folded; kinds it does not are NAMED, never dropped and never malformed.
  // The fold stays additive, so a writer may add a kind without breaking a
  // reader — the reader says only that ITS reading of this run is partial.
  const unknownKinds = [
    ...new Set(records.map((record) => record.kind).filter((kind) => !(LOG_KINDS as readonly string[]).includes(kind))),
  ]
  const numbered = records.filter((record) => record.kind === "run-number")
  if (numbered.length > 1) {
    throw new Error(`run journal ${id} has ${numbered.length} run-number rows; expected at most one`)
  }
  const rawNumber = numbered[0]?.number
  const number =
    typeof rawNumber === "number" && Number.isSafeInteger(rawNumber) && rawNumber > 0 ? rawNumber : undefined
  if (numbered.length === 1 && number === undefined) {
    throw new Error(`run journal ${id} has invalid run-number ${String(rawNumber)}`)
  }
  const byChange = new Map<
    string,
    {
      branch: string
      head: string
      checks: JournalCheck[]
      base?: string
      decision?: string
      reason?: string
      incident?: Incident
      diagnostics?: LogRecord[]
      malformed?: string[]
      merge?: string
      compositions?: JournalComposition[]
      at: Date
    }
  >()
  const roundBase = records.find((record) => record.kind === "run")?.base
  const held = (branch: string, head: string, at: Date) => {
    const key = journalKey(branch, head)
    const found = byChange.get(key) ?? {
      at,
      branch,
      checks: [],
      head,
    }
    found.at = at
    byChange.set(key, found)
    return found
  }
  for (const record of records) {
    // Delivery retries are evidence about an earlier decision, not another
    // attempt. Keep the original records for the runner, without minting a
    // change run (or moving its decision time) from a notice alone.
    if (record.kind === "message") continue
    // A retirement records custody of an ended change's branch, never another attempt (as the fold's `retained`
    // does). Minted as a run, a `yrd env close` days later gave the merged row its time and run with no endedAt or
    // merge, and the briefing counted 247.7 h of submit-to-merge for a two-minute merge (37491).
    if (record.kind === "local-branch-retirement") continue
    const { branch, head } = record
    if (typeof branch !== "string" || typeof head !== "string") continue
    const at = new Date(record.at)
    if (Number.isNaN(at.getTime())) continue
    const reason = typeof record.reason === "string" ? record.reason : undefined
    // `next` is deliberately not read here: it is legacy diagnostic text as
    // often as it is incident authority, so only `incidentIn` weighs it.
    const { code, subject, via, evidence } = record
    const diagnostic =
      record.kind === "change" &&
      Object.values(CHANGE_REF_DIAGNOSTICS).some((value) => value === reason) &&
      [code, subject, via, evidence].every((value) => value === undefined)
    // Legacy `next` and current `inspect` are both diagnostic fields here.
    // Any incident authority field above instead takes normal validation.
    // A warning must not advance an existing run's completion clock; a run
    // containing only warnings gets its first instant, never a decision.
    const prior = byChange.get(journalKey(branch, head))
    const change = held(branch, head, diagnostic && prior !== undefined ? prior.at : at)
    if (diagnostic) {
      ;(change.diagnostics ??= []).push(record)
      continue
    }
    if (record.kind === "change") {
      // Read the incident BEFORE adopting anything else this record says: a
      // row that cannot be read is skipped whole, so nothing half of it
      // claimed reaches the change. Whatever state the run's OTHER records
      // give still stands, and no decision is invented for the gap.
      const claimed = incidentIn(record)
      if (claimed.kind === "malformed") {
        ;(change.malformed ??= []).push(
          `run journal ${id} has an incomplete incident for ${journalKey(branch, head)}: ${claimed.reason}`,
        )
        continue
      }
      if (record.base !== undefined) {
        if (typeof record.base === "string" && record.base.length > 0) change.base = record.base
        else {
          ;(change.malformed ??= []).push(`run journal ${id} has an invalid base for ${journalKey(branch, head)}`)
          continue
        }
      }
      if (typeof record.decision === "string") {
        // Only a terminal decision can become the run's decision; a stray
        // non-terminal row must not overwrite a merged run, and no decision
        // is invented for the gap (@i/10-yrd/24129).
        if (TERMINAL_DECISIONS.has(record.decision)) {
          change.decision = record.decision
          change.reason = reason
        } else if (record.decision === "retry") {
          // An in-progress retry row recorded by earlier writers (@i/10-yrd/26230).
          // Not a terminal decision, but a recognized in-progress state rather
          // than a malformed row.
        } else {
          ;(change.malformed ??= []).push(
            `run journal ${id} has a non-terminal decision for ${journalKey(branch, head)}: ${record.decision}`,
          )
        }
      }
      if (claimed.kind === "incident") change.incident = claimed.incident
    }
    if (record.kind === "merge" && typeof record.commit === "string") change.merge = record.commit
    // Legacy reader (28899): validates the 528 retained merged settle rows;
    // see the kind-list entry above for the census and deletion condition.
    if (record.kind === "settle" && record.state === "merged") {
      const required = ["path", "base", "from", "merged"] as const
      const invalid: string[] = required.filter((key) => {
        const value = record[key]
        return typeof value !== "string" || value.trim() === ""
      })
      if (record.to !== undefined && (typeof record.to !== "string" || record.to.trim() === "")) invalid.push("to")
      if (invalid.length > 0) {
        ;(change.malformed ??= []).push(
          `run journal ${id} settle ${String(record.path ?? "unknown path")} lacks valid ${invalid.join(", ")}`,
        )
        continue
      }
      ;(change.compositions ??= []).push({
        path: record.path as string,
        base: record.base as string,
        from: record.from as string,
        ...(record.to === undefined ? {} : { to: record.to as string }),
        merged: record.merged as string,
      })
    }
    if (record.kind === "result") {
      const index = change.checks.findLastIndex((check) => check.name === record.name && check.phase === record.phase)
      const check = change.checks[index]
      if (check === undefined) {
        ;(change.malformed ??= []).push(
          `run journal ${id} has a result without a check for ${journalKey(branch, head)}: ${String(record.name)}`,
        )
        continue
      }
      if (
        record.result !== "pass" &&
        record.result !== "fail" &&
        record.result !== "stuck" &&
        record.result !== "deferred"
      ) {
        ;(change.malformed ??= []).push(`run journal ${id} has an invalid check result: ${String(record.result)}`)
        continue
      }
      change.checks[index] = {
        ...check,
        result: record.result,
        ...(typeof record.exit === "string" ? { exit: record.exit } : {}),
      }
    }
    if (record.kind !== "check") continue
    const name = record.name
    const phase = record.phase
    const start = record.start
    if (typeof name !== "string" || typeof phase !== "string" || typeof start !== "string") continue
    const checkStartedAt = new Date(start)
    if (Number.isNaN(checkStartedAt.getTime())) continue
    const log = typeof record.log === "string" ? record.log : undefined
    // `end` is what tells the two rows apart — only an ending can write it —
    // so the end row settles the start row this run already wrote (log.ts's
    // own contract above), and a start row still standing IS the running check.
    const standing = change.checks.findIndex(
      (candidate) =>
        candidate.name === name &&
        candidate.phase === phase &&
        candidate.startedAt.getTime() === checkStartedAt.getTime(),
    )
    const end = typeof record.end === "string" ? new Date(record.end) : undefined
    const ended = end === undefined || Number.isNaN(end.getTime()) ? undefined : end
    const scope = record.scope === "narrowed" || record.scope === "full" ? record.scope : undefined
    const check: JournalCheck = {
      name,
      phase,
      startedAt: checkStartedAt,
      ...(log === undefined ? {} : { log }),
      ...(ended === undefined ? {} : { endedAt: ended }),
      ...(typeof record.ms === "number" ? { ms: record.ms } : {}),
      ...(scope === undefined ? {} : { scope }),
    }
    if (standing === -1) change.checks.push(check)
    else change.checks[standing] = check
  }
  const stepped = detail === "include" ? stepsIn(records) : undefined
  return [...byChange.values()].map((change) => {
    const base = change.base ?? roundBase
    const running = change.checks.findLast((check) => check.endedAt === undefined)
    const own = stepped?.byChange.get(journalKey(change.branch, change.head)) ?? []
    return {
      at: change.at,
      branch: change.branch,
      checks: change.checks,
      ...(stepped === undefined
        ? {}
        : {
            steps: [...own, ...stepped.round].sort((left, right) => left.order - right.order).map(({ step }) => step),
            commands: stepped.commands,
          }),
      ...(change.decision === undefined ? {} : { decision: change.decision }),
      ...(change.reason === undefined ? {} : { reason: change.reason }),
      ...(change.incident === undefined ? {} : { incident: change.incident }),
      ...(change.diagnostics === undefined ? {} : { diagnostics: change.diagnostics }),
      ...(change.malformed === undefined ? {} : { malformed: change.malformed }),
      ...(unknownKinds.length === 0 ? {} : { unknownKinds }),
      ...(change.merge === undefined ? {} : { merge: change.merge }),
      ...(change.compositions === undefined ? {} : { compositions: change.compositions }),
      ...(typeof base === "string" ? { base } : {}),
      head: change.head,
      id,
      ...(number === undefined ? {} : { number }),
      // A run that reached a decision about the change is not running a check
      // on it, whatever start row went unended when the run was killed.
      ...(running === undefined || change.decision !== undefined ? {} : { running }),
      startedAt,
    }
  })
}

/**
 * A whole journal read at INGRESS, marked (#28522, @cto disposition 6e5624aa;
 * shape `LocalSource` in ./local.ts).
 *
 * `readJournals` folds "there is no such directory", "it holds no run journal",
 * "everything is older than the window" and "a selected run has no recognized
 * identity" into one `absent?: string` INSIDE the value. A caller that only
 * wants facts cannot tell a measured empty window from a machine that has no
 * journal at all, and the difference is exactly what an off-host reader must
 * be able to see. This function keeps the fact and the reason apart:
 *
 * - `absent` — nothing was there to read (ENOENT): no journal on this machine;
 * - `unreadable` — something was there and this process could not list it;
 * - `malformed-partial` — the window was read and at least one row was not, with
 *   the valid runs kept and every bad row named in `malformed`;
 * - `readable` — the window was read; emptiness is the value's own property and
 *   `localSourceState` reports it as `readable-empty` or `readable-present`.
 *
 * `readJournals` itself is unchanged: this is the ingress for readers that are
 * being migrated, not a second reader. Every case here delegates to it.
 */
export function readJournalSource(
  dir: string,
  options: ReadJournalsOptions & { detail: "omit" },
): LocalSource<Journals<JournalSummary>>
export function readJournalSource(
  dir: string,
  options?: ReadJournalsOptions & { detail?: "include" },
): LocalSource<Journals>
export function readJournalSource(dir: string, options: ReadJournalsOptions): LocalSource<Journals<JournalSummary>>
export function readJournalSource(
  dir: string,
  options: ReadJournalsOptions = {},
): LocalSource<Journals<JournalSummary>> {
  // `runIds` names the files to open and never lists the directory, so the
  // directory's own existence is only a question for a whole-window read.
  if (options.runIds === undefined) {
    try {
      readdirSync(dir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return { kind: "absent" }
      return {
        kind: "unreadable",
        why: `no run journal was read: ${dir} could not be listed (${String(error instanceof Error ? error.message : error)})`,
      }
    }
  }
  const journals = readJournals(dir, options)
  if (journals.malformed.length > 0) {
    return {
      kind: "malformed-partial",
      value: journals,
      why:
        `${String(journals.malformed.length)} journal row(s) under ${dir} could not be read; ` +
        `the valid runs are kept and each bad row is named in malformed`,
    }
  }
  return { kind: "readable", value: journals }
}
