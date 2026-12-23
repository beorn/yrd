import { createScope, type Scope } from "@silvery/scope"
import { createFailure } from "./failure.ts"
import { outputHolders, outputsOf } from "./output-holders.ts"
import { readRssAtKill, type RssAtKill } from "./rss-at-kill.ts"
import { createLogger, type ConditionalLogger } from "loggily"
import { accessSync, closeSync, constants, statSync, write, writeSync } from "node:fs"
import { delimiter, isAbsolute, resolve } from "node:path"
export {
  FailureEventSchema,
  FailureKindSchema,
  createFailure,
  failureEvent,
  type FailureEvent,
  type FailureKind,
  type YrdFailure,
} from "./failure.ts"

export {
  adaptProcessGit,
  cleanGitEnvironment,
  gitCaptureOptions,
  gitFailure,
  gitTransportEnvironment,
  type GitProcessDefaults,
} from "./git-super.ts"

export { pidPresence, processStartIdentity, type ProcessStartIdentity } from "./pid-identity.ts"
export {
  removeProcessGroupRecord,
  sweepOrphanedProcessGroups,
  writeProcessGroupRecord,
  type GroupSweepOutcome,
  type GroupSweepRow,
  type ProcessGroupRecordRequest,
} from "./group-record.ts"
import { removeProcessGroupRecord, writeProcessGroupRecord, type ProcessGroupRecordRequest } from "./group-record.ts"
export { describeRssAtKill, readRssAtKill, type RssAtKill } from "./rss-at-kill.ts"

export type ProcessRequest = Readonly<{
  argv: readonly string[]
  /** An argument holds text a person may leave out, so `""` is passed on. Without it an empty argument is a value its
   * caller lost, and the run is refused before anything starts. */
  emptyArguments?: true
  cwd?: string
  env?: NodeJS.ProcessEnv
  stdin?: string | Uint8Array
  /** Observe the direct child PID synchronously after spawn and before run()
   * awaits output or exit. A thrown observer error terminates and settles the
   * child before the error is propagated. */
  onStart?: (pid: number) => void
  /**
   * Observe every byte the child writes, including bytes past the bounded capture limit. A promise is awaited
   * before the next read, so a consumer that cannot keep up slows the pipe instead of growing a copy: the stream
   * path's backpressure, never a buffered tail.
   */
  onOutput?: (output: Readonly<{ stream: "stdout" | "stderr"; chunk: Uint8Array }>) => void | Promise<void>
  /** Expose the existing bounded capture's exact raw head and tail alongside
   * its decoded display text, without another capture or byte budget. */
  captureRawOutput?: true
  /** Override the stdout capture budget for this command. 0 disables buffered stdout capture when `onOutput` consumes stdout. Stderr still uses the process default. */
  maxStdoutBytes?: number
  /** One optional duplex byte stream on child descriptor 3. Its traffic is
   * separate from ordinary output and never renews the output-progress lease. */
  extraStdio?: Readonly<{
    input: Uint8Array
    maxBytes: number
    onData?: (chunk: Uint8Array) => void
  }>
  timeoutMs?: number
  /** Explicit inter-output silence lease. It starts with the first observed
   * byte, so queue or scheduler startup latency is not child-stall evidence. */
  noProgressTimeoutMs?: number
  /** Bounded wait for the stdout/stderr pipe to reach EOF AFTER the direct
   * child has EXITED. A descendant outside the direct child's process group can
   * hold the pipe open past the child's death; awaiting that EOF is the queue
   * wedge (run() never returns). Past this grace run() abandons any remaining
   * drain LOUDLY instead of hanging on a pipe only SIGKILL can free. Default:
   * {@link DEFAULT_POST_EXIT_DRAIN_GRACE_MS}. */
  postExitDrainGraceMs?: number
  signal?: AbortSignal
  /** Record this run's process group under a directory, so a later process can stop it if this one is SIGKILLed
   * (#24052). Removed when the group settles; see {@link sweepOrphanedProcessGroups}. */
  groupRecord?: ProcessGroupRecordRequest
}>

/**
 * One stream's capture overflow. A child's output VOLUME is not a correctness
 * signal, so passing {@link createProcess}'s `maxOutputBytes` truncates the
 * CAPTURE and lets the command run to its real exit status; it never terminates
 * the child and never fails the run. The dropped bytes are reported here AND
 * named in the returned text, because a truncation nobody can see would corrupt
 * every verdict read from that text (docs/principles.md § Fail Loud, Fail Now).
 */
export type OutputTruncation = Readonly<{
  stream: "stdout" | "stderr"
  /** Every byte the child wrote to this stream, including the dropped ones. */
  totalBytes: number
  /** Bytes retained in the returned text, excluding the notice itself. */
  keptBytes: number
  /** Bytes discarded between the retained head and the retained tail. */
  droppedBytes: number
  /** The per-stream capture budget this stream ran past. */
  limitBytes: number
}>

type RawOutputSnapshot = Readonly<{
  /** Starts at byte 0, without UTF-8 boundary trimming. */
  head: Uint8Array
  /** Ends at totalBytes; bytes between head and tail may have been dropped. */
  tail: Uint8Array
  /** Bytes observed, not a claim that the process or its streams settled. */
  totalBytes: number
}>

type ProcessResultBase = Readonly<{
  exitCode: number
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  /** Present only when requested. A head/tail length sum below totalBytes
   * declares a gap; process settlement metadata still governs completeness. */
  rawOutput?: Readonly<{ stdout: RawOutputSnapshot; stderr: RawOutputSnapshot }>
  extraStdio?: Readonly<{
    /** Exact received prefix, never decoded or annotated. */
    bytes: Uint8Array
    /** Bytes actually received, including any discarded after maxBytes. */
    totalBytes: number
    /** Natural EOF only; cancellation or abandoned drain is not EOF. */
    eof: boolean
    inputBytesWritten: number
    failure?: string
  }>
  durationMs: number
  timedOut: boolean
  /**
   * Set when the bound killed the run: the process group's resident memory read once from /proc at the moment of
   * the kill (@cto dd0e43f2), or why it could not be read.
   */
  rssAtKill?: RssAtKill
  lastProgressAtMs?: number
  lastProgressBytes?: number
  /**
   * Set, stdout before stderr, when a stream wrote past `maxOutputBytes` and
   * its capture kept only a head and a tail. Loud and never swallowed: the same
   * failure is written into {@link ProcessResultBase.stdout}/`stderr` where a
   * human reading a verdict sees it, and machine consumers read it from here
   * rather than by matching the notice text.
   */
  outputTruncation?: readonly OutputTruncation[]
  /**
   * Set when a settlement signal could not reach the process GROUP (non-ESRCH
   * kill failure) — descendants may survive; loud, never swallowed (21012 S1).
   * Also set when the direct child never reaped after SIGKILL (a D-state or
   * fully escaped tree) so run() had to stop awaiting its exit.
   */
  sweepFailure?: string
  /**
   * Set when the direct child EXITED yet a surviving descendant held the
   * stdout/stderr pipe open past {@link ProcessRequest.postExitDrainGraceMs},
   * so run() abandoned the drain rather than wedge on an EOF only SIGKILL can
   * free. Loud, never swallowed — the queue surfaces it distinctly (the
   * `<step>-stalled-escaped-descendant` blocker) from a plain output stall.
   */
  escapedDescendant?: boolean
  /** Who still held that output, one line per process. Absent where /proc could not tell. */
  outputHeldBy?: readonly string[]
}>

export type ProcessResult = ProcessResultBase &
  (
    | Readonly<{ verdict?: "EXITED"; stalled?: false; timedOut: false }>
    | Readonly<{ verdict?: "TIMED_OUT"; stalled?: false; timedOut: true }>
    | Readonly<{
        verdict: "STALLED"
        stalled: true
        timedOut: false
        lastProgressAtMs: number
        lastProgressBytes: number
      }>
  )

/** The command as an operator would retype it, for the message line. `argv`
 * stays whole in the structured payload; this exists so a reader scanning a
 * thousand otherwise-identical process rows can see WHICH command each one is
 * about without parsing JSON. Bounded here and only here — the payload keeps
 * every word. */
/**
 * Whether this command is git — the plumbing whose transcript belongs at TRACE.
 *
 * Read off argv[0]'s own name, so an absolute path to a git binary counts and a
 * check script that merely mentions git does not. Deliberately not a substring
 * match: `git-super` and a repository's own `bin/git-yrd` are OUR commands, and
 * a reader at debug should see them run.
 */
export function isGitInvocation(argv: readonly string[]): boolean {
  const executable = argv[0]
  if (executable === undefined) return false
  const name = executable.slice(executable.lastIndexOf("/") + 1)
  return name === "git"
}

function commandText(argv: readonly string[]): string {
  const text = argv.map((word) => (word === "" || /[\s"'`$\\]/u.test(word) ? JSON.stringify(word) : word)).join(" ")
  return text.length <= 160 ? text : `${text.slice(0, 159)}…`
}

export type Process = Readonly<{
  run(request: ProcessRequest): Promise<ProcessResult>
  /** Aborts and awaits every active run, including process-group settlement. */
  close(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}>

/**
 * One long-lived child attached to THIS process's own stdio: its bytes are the caller's protocol, so yrd never
 * captures, parses or rewrites a frame. The bounded capture in {@link createProcess} is the wrong shape here — a
 * serving reader must outlive one request and speak the terminal or socket it was handed. This is the ONE place a
 * Yrd source may start such a child; every other src file imports it from here rather than `node:child_process`
 * (tools/worktree-mechanics.guard.test.ts).
 */
export type InheritedProcess = Readonly<{
  pid: number
  /** Resolves with the child's exit status once it ends; 128+N when a signal ended it. */
  exited: Promise<number>
  /** The signal that ended it, when one did; populated by the time {@link exited} resolves. */
  readonly signalCode: NodeJS.Signals | null
  kill(signal?: NodeJS.Signals | number): void
}>

/** Start one child attached to this process's stdin, stdout and stderr. A missing executable throws (ENOENT). */
export function spawnInherited(
  argv: readonly string[],
  options: Readonly<{ cwd?: string; env?: NodeJS.ProcessEnv }> = {},
): InheritedProcess {
  const [command, ...args] = argv
  if (command === undefined) throw new TypeError("yrd: process argv must contain an executable")
  const env = definedEnv(options.env ?? process.env)
  const child = Bun.spawn([resolveExecutable(command, env), ...args], {
    cwd: options.cwd ?? process.cwd(),
    env,
    stdio: ["inherit", "inherit", "inherit"],
  })
  return {
    pid: child.pid,
    exited: child.exited,
    get signalCode() {
      return child.signalCode === null ? null : (child.signalCode as NodeJS.Signals)
    },
    kill: (signal) => {
      child.kill(signal)
    },
  }
}

/** Explicitly opts one process invocation into shell parsing. */
export function shellCommand(script: string): readonly ["sh", "-c", string] {
  if (typeof script !== "string" || script.trim() === "") {
    throw new TypeError("yrd: shell command must be a non-empty string")
  }
  return Object.freeze(["sh", "-c", script])
}

type SpawnOptions = Readonly<{
  cwd: string
  env: Record<string, string>
  signal: AbortSignal
  detached: boolean
  stdin: "ignore" | Blob
  stdout: "pipe"
  stderr: "pipe"
  extraStdio?: true
}>

type Spawned = Readonly<{
  /** Child pid — the process-GROUP id when the spawn established leadership. */
  pid: number
  stdout: ReadableStream<Uint8Array> | null
  stderr: ReadableStream<Uint8Array> | null
  /** Open lazily, after run() owns child termination and settlement. */
  extraStdio?: Readonly<{
    readable(): ReadableStream<Uint8Array>
    write(input: Uint8Array): Promise<number>
    close(): void
  }>
  exited: Promise<number>
  signalCode: number | NodeJS.Signals | null
  kill(signal?: number | NodeJS.Signals): void
}>

export type Spawn = (argv: readonly string[], options: SpawnOptions) => Spawned

type StartObserverFailure = Readonly<{ error: unknown }> | undefined

function observeProcessStart(
  observer: ProcessRequest["onStart"],
  pid: number,
  terminate: () => void,
): StartObserverFailure {
  if (observer === undefined) return undefined
  try {
    observer(pid)
    return undefined
  } catch (error) {
    terminate()
    return { error }
  }
}

function propagateStartObserverError(failure: StartObserverFailure): void {
  if (failure !== undefined) throw failure.error
}

/**
 * Default bounded wait for the output pipe to reach EOF after the DIRECT child
 * exits. A child's own buffered bytes are already in the pipe and read in a
 * tight loop the moment it exits, so a stream that stays open is survivor
 * evidence. Past this grace run() abandons the drain LOUDLY rather than hang
 * on a pipe only SIGKILL can free.
 */
export const DEFAULT_POST_EXIT_DRAIN_GRACE_MS = 2_000

/**
 * Default bound on how long run() awaits the DIRECT child's reap AFTER it has
 * been SIGKILLed. The other way run() can wedge is `child.exited` never
 * resolving — a child stuck in uninterruptible sleep (D-state) or a tree that
 * fully escaped the signal. Generous by design: a real child reaps in
 * microseconds after SIGKILL, so this only fires on a genuinely stuck one, at
 * which point run() returns with a LOUD sweepFailure instead of hanging on a
 * PID exit that is never coming. Deliberately decoupled from `killGraceMs` (the
 * SIGTERM→SIGKILL escalation grace) so a tiny escalation grace cannot make the
 * reap backstop fire on ordinary reap latency.
 */
export const DEFAULT_POST_KILL_REAP_GRACE_MS = 10_000

/**
 * Every process group this process currently leads a pipe-mode child into.
 *
 * WHY A REGISTRY AND NOT JUST `terminate()`. `terminate()` sends SIGTERM at
 * once and escalates to SIGKILL on a TIMER — and a timer dies with the process
 * that armed it. Every ordinary conclusion (park/abort, timeout, stall, close)
 * awaits its own run, so the escalation always gets to fire. An ABANDONED run
 * does not: `executeWithHeartbeat` detaches a run it has given up on
 * (`void execution.catch(...)`) after aborting its scope, so a runner that
 * exits inside the kill grace leaves a TERM-ignoring child alive with nobody
 * left to escalate. It reparents to init and keeps whatever it was doing.
 *
 * That is the 2026-08-18 specimen: `bun tools/manifest-co-change.ts` at 99.5%
 * of a core for 63 minutes under an `sh -c` wrapper owned by PPID 1, found by
 * `/host-health` rather than by the queue, and needing a SIGTERM sent by hand.
 *
 * This is the SAME reaper, not a second one — the group kill `signalTree`
 * already performs — moved onto the one edge that outlives a timer.
 * @see @i/10-yrd/parked-checks-are-reaped
 */
const liveProcessGroups = new Set<number>()
let exitSweepInstalled = false

/**
 * SIGKILL every still-live group as this process leaves. Synchronous by
 * necessity: an `exit` handler cannot await, and the alternative is the leak.
 * A group that already settled answers ESRCH, which is the expected case and
 * the reason the set is not pruned eagerly.
 */
function sweepLiveProcessGroups(): void {
  for (const pgid of liveProcessGroups) {
    try {
      process.kill(-pgid, "SIGKILL")
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === "ESRCH") continue
      // NO SILENT ERRORS. Nothing else can report at this point — the logger's
      // transports may already be torn down — so write the survivor straight to
      // fd 2, naming the pgid so whoever reads the terminal can finish the job.
      writeSync(
        2,
        `yrd: process-group SIGKILL failed for pgid ${String(pgid)} (${code ?? String(error)}) on exit; ` +
          `descendants may survive — inspect and kill manually\n`,
      )
    }
  }
  liveProcessGroups.clear()
}

/** True while any member of process group `pgid` exists; a probe we may not send to counts as live. */
function processGroupLive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH"
  }
}

/** Track one live group for the exit sweep; returns its deregistration. */
function trackProcessGroup(pgid: number): () => void {
  if (!exitSweepInstalled) {
    exitSweepInstalled = true
    // One listener for the whole module, so a long-lived host that runs
    // thousands of commands does not accumulate thousands of handlers.
    process.on("exit", sweepLiveProcessGroups)
  }
  liveProcessGroups.add(pgid)
  return () => liveProcessGroups.delete(pgid)
}

function requireUnabortedProcessRequest(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  throw createFailure(
    {
      kind: "refusal",
      code: "process-aborted",
      message: "yrd: Process request is already aborted; no child was started",
    },
    signal.reason,
  )
}

export function createProcess(
  options: Readonly<{
    cwd?: string
    env?: NodeJS.ProcessEnv
    maxOutputBytes?: number
    killGraceMs?: number
    postKillReapGraceMs?: number
    inject?: Readonly<{
      scope?: Scope
      log?: ConditionalLogger
      now?: () => number
      spawn?: Spawn
    }>
  }> = {},
): Process {
  const scope = options.inject?.scope?.child("process") ?? createScope("process")
  const log = options.inject?.log?.child("process") ?? createLogger("yrd:process")
  const now = options.inject?.now ?? performance.now.bind(performance)
  const spawn = options.inject?.spawn ?? spawnProcess
  const cwd = options.cwd ?? process.cwd()
  const env = definedEnv(options.env ?? process.env)
  const maxOutputBytes = positiveInteger(options.maxOutputBytes ?? 16 * 1024 * 1024, "maxOutputBytes")
  const killGraceMs = positiveInteger(options.killGraceMs ?? 5_000, "killGraceMs")
  const postKillReapGraceMs = positiveInteger(
    options.postKillReapGraceMs ?? DEFAULT_POST_KILL_REAP_GRACE_MS,
    "postKillReapGraceMs",
  )
  const closingSignal = new AbortController()
  const active = new Set<Promise<void>>()
  let closing = false
  let closePromise: Promise<void> | undefined

  scope.use({
    async [Symbol.asyncDispose]() {
      closing = true
      closingSignal.abort()
      await Promise.allSettled(active)
    },
  })
  const close = () => {
    closing = true
    return (closePromise ??= scope[Symbol.asyncDispose]())
  }
  return {
    async run(request) {
      // Typed like requireSpawnDirectory's spawn-cwd-missing below, for the
      // same reason: a bare Error here is indistinguishable from any other
      // spawn fault, so no caller — least of all the habitant's own
      // mid-cycle recovery classifier — can recognize "the pool is already
      // draining" and stop cleanly instead of crashing uncaught. Close()
      // itself already drains its OWN active set before resolving; this
      // guard exists for whoever calls run() again after that has started,
      // which a shutdown-aware caller must be able to tell apart from a
      // genuine infrastructure fault (2026-08-31 SIGINT teardown race, operator terminal).
      if (closing || scope.disposed) {
        throw createFailure({ kind: "infrastructure", code: "process-closed", message: "yrd: Process is closed" })
      }
      // A shared work cutoff closes admission before a native child can acquire resources.
      requireUnabortedProcessRequest(request.signal)
      const settled = Promise.withResolvers<void>()
      active.add(settled.promise)
      using _activeRun = {
        [Symbol.dispose]() {
          active.delete(settled.promise)
          settled.resolve()
        },
      }
      const argv = validateArgv(request.argv, request.emptyArguments === true)
      validateExtraStdio(request.extraStdio)
      if (request.timeoutMs !== undefined && (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1)) {
        throw new RangeError("yrd: Process timeoutMs must be a positive integer")
      }
      if (
        request.noProgressTimeoutMs !== undefined &&
        (!Number.isSafeInteger(request.noProgressTimeoutMs) || request.noProgressTimeoutMs < 1)
      ) {
        throw new RangeError("yrd: Process noProgressTimeoutMs must be a positive integer")
      }
      if (
        request.postExitDrainGraceMs !== undefined &&
        (!Number.isSafeInteger(request.postExitDrainGraceMs) || request.postExitDrainGraceMs < 1)
      ) {
        throw new RangeError("yrd: Process postExitDrainGraceMs must be a positive integer")
      }
      const postExitDrainGraceMs = request.postExitDrainGraceMs ?? DEFAULT_POST_EXIT_DRAIN_GRACE_MS
      const maxStdoutBytes =
        request.maxStdoutBytes === 0 && request.onOutput !== undefined
          ? 0
          : positiveInteger(request.maxStdoutBytes ?? maxOutputBytes, "maxStdoutBytes")
      requireSpawnDirectory(argv, request.cwd ?? cwd)

      // Keep the run scope independent: parent Scope disposal is child-first,
      // which would cancel this run's SIGKILL grace before close can drain it.
      const runScope = createScope(argv[0])
      const signal = AbortSignal.any([
        runScope.signal,
        closingSignal.signal,
        ...(request.signal === undefined ? [] : [request.signal]),
      ])
      const started = now()
      let timedOut = false
      let rssAtKill: RssAtKill | undefined
      let stalled = false
      let lastProgressAtMs = started
      let lastProgressBytes = 0
      let cancelTimeout: (() => void) | undefined
      let cancelProgressLease: (() => void) | undefined
      let cancelKill: (() => void) | undefined
      let cancelReap: (() => void) | undefined
      let cancelDrainGrace: (() => void) | undefined
      let untrackGroup: (() => void) | undefined
      let groupRecordPath: string | undefined
      let recordedPgid: number | undefined
      let closeExtraStdio: (() => void) | undefined
      // GIT CHATTER LIVES AT TRACE (plan of record, M2). One queue run spawns
      // ~200 git commands, and at DEBUG each one printed a finish line AND a
      // span row: 405 of a merging queue run's 537 rows were git transcript,
      // and the six kinds a reader actually wants were 2% of the file
      // (measured 2026-09-02). Both rows are decided HERE, in the one wrapper
      // every command goes through, because a per-call-site rule would be
      // wrong the moment someone adds a call site.
      //
      // `log.trace` is the level probe: loggily leaves a level's method
      // undefined when that level is off, so its presence IS "trace is on".
      const chatter = isGitInvocation(argv)
      using span = chatter && log.trace === undefined ? undefined : log.span?.("run", { argv, cwd: request.cwd ?? cwd })
      try {
        requireUnabortedProcessRequest(signal)
        const child = spawn(argv, {
          cwd: request.cwd ?? cwd,
          env: request.env === undefined ? env : definedEnv(request.env),
          stdin: request.stdin === undefined ? "ignore" : inputBlob(request.stdin),
          stdout: "pipe",
          stderr: "pipe",
          ...(request.extraStdio === undefined ? {} : { extraStdio: true }),
          signal,
          detached: true,
        })
        // Children lead a process group so cancellation settles their full tree.
        const groupSettlement = options.inject?.spawn === undefined
        // Registered the moment leadership exists, released in this run's
        // `finally`: between those two points an exit of THIS process would
        // otherwise strand the group.
        if (groupSettlement) untrackGroup = trackProcessGroup(child.pid)
        const outputs = groupSettlement ? outputsOf(child.pid) : []
        // #24052: the exit sweep above never runs on SIGKILL, so a run that asks records its group on disk for the
        // next process's sweep. A record that cannot be written is loud: that group could never be stopped later.
        if (groupSettlement && request.groupRecord !== undefined) {
          recordedPgid = child.pid
          try {
            groupRecordPath = writeProcessGroupRecord(request.groupRecord, child.pid)
          } catch (error) {
            // delete-fallback-allow: a failed write leaves groupRecordPath undefined, so the finally deletes nothing.
            log.warn?.(
              `${commandText(argv)} could not record its process group ${String(child.pid)} in ` +
                `${request.groupRecord.dir}; if this runner is SIGKILLed the group is not swept: ${String(error)}`,
              { argv, pid: child.pid },
            )
          }
        }
        let terminating = false
        let sweepFailure: string | undefined
        // 21012 S1 — settlement owns the FULL process tree. The default spawn
        // makes the child a process-group LEADER (Bun.spawn detached:true —
        // bun's NATIVE spawn honors it; the node:child_process shim does NOT,
        // probed 2026-07-10/11), so signalling -pid reaches every descendant,
        // including a fork worker holding our stdout pipe open (without this,
        // run() hangs PAST its own timeout awaiting a pipe only SIGKILL can
        // free). If leadership is absent (custom injected spawn), -pid names a
        // nonexistent group — the child pid is fresh, never OUR pgid — so the
        // signal degrades to ESRCH and we fall back to the direct child.
        // A self-daemonized descendant can leave this group; the bounded
        // post-exit drain grace below is the backstop for one that does.
        const signalTree = (sig: "SIGTERM" | "SIGKILL"): void => {
          let groupReached = false
          if (groupSettlement) {
            try {
              process.kill(-child.pid, sig)
              groupReached = true
            } catch (error) {
              const code = (error as { code?: string }).code
              // ESRCH: group already fully exited or no leadership — fall back.
              if (code !== "ESRCH") {
                sweepFailure ??= `process-group ${sig} failed (${code ?? String(error)}) — descendants may survive pgid ${child.pid}; inspect and kill manually`
              }
            }
          }
          if (!groupReached) {
            try {
              child.kill(sig)
            } catch (error) {
              const code = (error as { code?: string }).code
              if (code !== "ESRCH") sweepFailure ??= `direct-child ${sig} failed (${code ?? String(error)})`
            }
          }
        }
        // Belt-and-suspenders backstop: `child.exited` never resolving is the
        // OTHER way run() can wedge — a direct child stuck in uninterruptible
        // sleep (D-state) or a tree that fully escaped SIGKILL. Once we have
        // decided to kill it, bound how long we await its reap: after SIGKILL,
        // one more grace, then stop awaiting the PID exit so run() returns with
        // a LOUD sweepFailure instead of hanging on a child that never settles.
        const forcedExit = Promise.withResolvers<number>()
        // #35047: resolves when the armed SIGKILL escalation has fired, so a terminated run whose direct child
        // exits inside the grace can still wait for it instead of cancelling it with a live group behind.
        const escalated = Promise.withResolvers<void>()
        let childSettled = false
        const terminate = (): void => {
          if (terminating) return
          terminating = true
          signalTree("SIGTERM")
          cancelKill = runScope.timeout(() => {
            signalTree("SIGKILL")
            escalated.resolve()
            cancelReap = runScope.timeout(() => {
              if (childSettled) return
              sweepFailure ??= `direct child did not exit within ${postKillReapGraceMs}ms after SIGKILL — may survive pid ${child.pid}; inspect and kill manually`
              forcedExit.resolve(-1)
            }, postKillReapGraceMs)
          }, killGraceMs)
        }
        const onAbort = () => terminate()
        signal.addEventListener("abort", onAbort, { once: true })
        if (signal.aborted) terminate()
        const startObserverError = observeProcessStart(request.onStart, child.pid, terminate)
        const renewProgressLease = (bytes: number): void => {
          lastProgressAtMs = now()
          lastProgressBytes += bytes
          cancelProgressLease?.()
          if (request.noProgressTimeoutMs !== undefined) {
            cancelProgressLease = runScope.timeout(() => {
              stalled = true
              terminate()
            }, request.noProgressTimeoutMs)
          }
        }
        let outputError: unknown
        // A stream drain we can abandon: aborted when a descendant holds the
        // pipe open past the child's exit so the bounded reads stop waiting for
        // an EOF that is never coming, returning the bytes captured so far.
        const drainAbort = new AbortController()
        const truncations: { stdout?: OutputTruncation; stderr?: OutputTruncation } = {}
        const rawField = rawOutputField(request.captureRawOutput)
        const capture = async (stream: ReadableStream<Uint8Array>, name: "stdout" | "stderr"): Promise<string> => {
          try {
            const read = await readBounded(
              stream,
              name === "stdout" ? maxStdoutBytes : maxOutputBytes,
              name,
              renewProgressLease,
              request.onOutput,
              drainAbort.signal,
              (error) => {
                outputError ??= error
                log.warn?.(`${commandText(argv)} could not finish cancelling its ${name} reader.`, {
                  argv,
                  error: String(error),
                })
              },
              request.captureRawOutput,
            )
            if (rawField.rawOutput !== undefined && read.raw !== undefined) rawField.rawOutput[name] = read.raw
            if (read.truncation !== undefined) {
              // Recorded per stream rather than pushed to a shared array: the
              // two captures race inside Promise.all, and a verdict reader
              // comparing two runs must not see the order flip between them.
              truncations[name] = read.truncation
              log.warn?.(
                `${commandText(argv)} produced more output than Yrd captures; the middle of the stream was dropped.`,
                {
                  argv,
                  ...read.truncation,
                },
              )
            }
            return read.text
          } catch (error) {
            outputError ??= error
            terminate()
            return ""
          }
        }
        if (request.timeoutMs !== undefined) {
          cancelTimeout = runScope.timeout(() => {
            timedOut = true
            // Only a tree this runner spawned and leads is measured; an injected spawn's pid names no real group.
            if (groupSettlement) rssAtKill = readRssAtKill(child.pid)
            terminate()
          }, request.timeoutMs)
        }
        const ordinaryCaptures =
          child.stdout === null || child.stderr === null
            ? Promise.resolve(["", ""] as const)
            : Promise.all([capture(child.stdout, "stdout"), capture(child.stderr, "stderr")])
        const extra =
          request.extraStdio === undefined
            ? undefined
            : captureExtraStdio(request.extraStdio, child.extraStdio, drainAbort.signal, (message) => {
                log.warn?.(message, { argv, pid: child.pid })
                if (!childSettled) terminate()
              })
        closeExtraStdio = extra?.close
        const capturesDone = Promise.all([ordinaryCaptures, extra?.done])

        // Bind run()'s completion to the DIRECT child's PID exit — NOT to stream
        // close. A descendant that escaped the group sweep can hold the pipe
        // open indefinitely past the child's death; awaiting that EOF inside
        // Promise.all is the wedge. The reap backstop guarantees this settles.
        const exitCode = await Promise.race([
          child.exited.then((code) => {
            childSettled = true
            return code
          }),
          forcedExit.promise,
        ])

        // The command has settled (real exit, or forced after an unkillable
        // child). Bound any residual pipe drain: a still-open stream now means a
        // surviving descendant, so wait a bounded grace for a clean EOF, then
        // abandon the read LOUDLY rather than hang.
        let escapedDescendant = false
        let outputHeldBy: readonly string[] | undefined
        if (childSettled) {
          const drainedCleanly = await new Promise<boolean>((resolve) => {
            cancelDrainGrace = runScope.timeout(() => resolve(false), postExitDrainGraceMs)
            void capturesDone.then(
              () => resolve(true),
              () => resolve(true),
            )
          })
          cancelDrainGrace?.()
          if (!drainedCleanly) {
            escapedDescendant = true
            stalled = true
            if (outputs.length > 0) outputHeldBy = outputHolders(outputs)
            log.warn?.(
              `${commandText(argv)} exited, but a child process kept its output open; stopped waiting for more output.`,
              {
                argv,
                pid: child.pid,
                postExitDrainGraceMs,
                outputHeldBy,
              },
            )
            // The child is already dead; SIGKILL any remaining in-group holder,
            // then release our read end so the drain cannot outlive the run.
            signalTree("SIGKILL")
            drainAbort.abort()
          }
        } else {
          // Forced settle: the child never reaped (sweepFailure already loud);
          // the pipe is held by the live tree, so release our read end.
          log.warn?.(`${commandText(argv)} did not finish after it was killed; stopped waiting for more output.`, {
            argv,
            pid: child.pid,
          })
          drainAbort.abort()
        }
        // #35047: a terminated tree is settled when its GROUP is empty, not when the direct child is. A TERM-ignoring
        // descendant that does not hold our pipes survives the child's exit and the clean drain; cancelling the armed
        // SIGKILL below would leave it running after the caller has stopped (observed: retire-batch evidence writers).
        if (terminating && groupSettlement && processGroupLive(child.pid)) await escalated.promise
        const [[stdout, stderr]] = await capturesDone
        closeExtraStdio?.()
        const extraResult = extra?.result()
        signal.removeEventListener("abort", onAbort)
        cancelProgressLease?.()
        cancelDrainGrace?.()
        cancelKill?.()
        cancelReap?.()
        if (outputError !== undefined) throw outputError
        propagateStartObserverError(startObserverError)
        const outputTruncation = [truncations.stdout, truncations.stderr].filter(
          (entry): entry is OutputTruncation => entry !== undefined,
        )
        const result: ProcessResult = {
          exitCode,
          signal: child.signalCode,
          stdout,
          stderr,
          ...rawField,
          ...(extraResult === undefined ? {} : { extraStdio: extraResult }),
          durationMs: Math.max(0, now() - started),
          timedOut,
          stalled,
          verdict: stalled ? "STALLED" : timedOut ? "TIMED_OUT" : "EXITED",
          ...(rssAtKill === undefined ? {} : { rssAtKill }),
          lastProgressAtMs,
          lastProgressBytes,
          ...(sweepFailure === undefined ? {} : { sweepFailure }),
          ...(escapedDescendant ? { escapedDescendant: true } : {}),
          ...(outputHeldBy === undefined ? {} : { outputHeldBy }),
          ...(outputTruncation.length === 0 ? {} : { outputTruncation: Object.freeze(outputTruncation) }),
        } as ProcessResult
        // The check's own commands stay at DEBUG: they are the work, not the
        // plumbing, and a reader at debug wants to see a check run.
        const finished = chatter ? log.trace : log.debug
        finished?.(
          `Command finished ${String(Math.round(result.durationMs))}ms ` +
            `[${result.signal ?? String(result.exitCode)}] ${commandText(argv)}`,
          {
            argv,
            exitCode: result.exitCode,
            signal: result.signal,
            durationMs: result.durationMs,
            timedOut,
          },
        )
        if (span !== undefined) {
          Object.assign(span.spanData, {
            // A non-zero exit is command evidence for the caller to classify
            // (many Git probes intentionally use it); only abnormal process
            // settlement is a process-lifecycle failure.
            outcome:
              result.signal === null && !result.timedOut && !result.stalled && extraResult?.failure === undefined
                ? "succeeded"
                : "failed",
            durationMs: result.durationMs,
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            stalled: result.stalled,
            ...(outputTruncation.length === 0
              ? {}
              : { outputDroppedBytes: outputTruncation.reduce((total, entry) => total + entry.droppedBytes, 0) }),
          })
        }
        return result
      } catch (error) {
        if (span !== undefined) {
          Object.assign(span.spanData, {
            outcome: "failed",
            error: error instanceof Error ? error.message : String(error),
            durationMs: Math.max(0, now() - started),
          })
        }
        throw error
      } finally {
        closeExtraStdio?.()
        cancelTimeout?.()
        cancelProgressLease?.()
        cancelDrainGrace?.()
        cancelKill?.()
        cancelReap?.()
        untrackGroup?.()
        // A group still live here outlived its run: its record stays, so a sweep stops it once this process is gone.
        if (groupRecordPath !== undefined && recordedPgid !== undefined && !processGroupLive(recordedPgid)) {
          try {
            removeProcessGroupRecord(groupRecordPath)
          } catch (error) {
            log.warn?.(`${commandText(argv)} could not remove its process-group record ${groupRecordPath}`, {
              argv,
              error: String(error),
            })
          }
        }
        await runScope[Symbol.asyncDispose]()
      }
    },
    close,
    [Symbol.asyncDispose]: close,
  }
}

const ABANDONED = Symbol("drain-abandoned")

type BoundedRead = Readonly<{ text: string; truncation?: OutputTruncation; raw?: RawOutputSnapshot }>

/** Keep the optional result field absent unless capture was requested. */
function rawOutputField(capture = false): { rawOutput?: { stdout: RawOutputSnapshot; stderr: RawOutputSnapshot } } {
  if (!capture) return {}
  return {
    rawOutput: {
      stdout: { head: new Uint8Array(), tail: new Uint8Array(), totalBytes: 0 },
      stderr: { head: new Uint8Array(), tail: new Uint8Array(), totalBytes: 0 },
    },
  }
}

/**
 * A retained head and a retained tail, plus the count of everything dropped
 * between them.
 *
 * The head carries the child's setup and its FIRST failure; the tail carries
 * the summary and the exit, which is where a check's verdict is written. Both
 * ends matter, so the budget is split evenly rather than spent on whichever
 * arrives first.
 */
class OutputWindow {
  readonly #headLimit: number
  readonly #tailLimit: number
  readonly #head: Uint8Array[] = []
  readonly #tail: Uint8Array[] = []
  #headSize = 0
  #tailSize = 0
  #total = 0
  readonly #limit: number

  constructor(limit: number) {
    this.#limit = limit
    this.#headLimit = Math.max(1, Math.floor(limit / 2))
    this.#tailLimit = limit - this.#headLimit
  }

  admit(chunk: Uint8Array): void {
    this.#total += chunk.byteLength
    let rest = chunk
    if (this.#headSize < this.#headLimit) {
      const take = Math.min(this.#headLimit - this.#headSize, rest.byteLength)
      this.#head.push(rest.subarray(0, take))
      this.#headSize += take
      rest = rest.subarray(take)
    }
    if (rest.byteLength === 0) return
    this.#tail.push(rest)
    this.#tailSize += rest.byteLength
    // Evict from the FRONT of the tail so the retained bytes stay the most
    // recent ones, slicing the oldest surviving chunk rather than dropping it
    // whole — otherwise a single large chunk makes the retained tail an
    // unpredictable multiple of its budget.
    while (this.#tailSize > this.#tailLimit) {
      const oldest = this.#tail[0]
      if (oldest === undefined) break
      const excess = this.#tailSize - this.#tailLimit
      if (oldest.byteLength <= excess) {
        this.#tail.shift()
        this.#tailSize -= oldest.byteLength
      } else {
        this.#tail[0] = oldest.subarray(excess)
        this.#tailSize -= excess
      }
    }
  }

  /**
   * Nothing is dropped until the stream runs PAST the limit, and the eviction
   * above cannot fire before that, so an at-or-under-limit read decodes as one
   * buffer exactly as it did before truncation existed — no seam, no notice,
   * and no multi-byte code point split across the join.
   */
  finish(name: "stdout" | "stderr", captureRawOutput = false): BoundedRead {
    const decoder = new TextDecoder()
    const raw = captureRawOutput
      ? {
          head: Buffer.concat(this.#head, this.#headSize),
          tail: Buffer.concat(this.#tail, this.#tailSize),
          totalBytes: this.#total,
        }
      : undefined
    if (this.#total <= this.#limit) {
      // Raw capture already owns the complete byte sequence when its tail is
      // empty. Decoding only reads that buffer, so it needs no second copy.
      const complete =
        raw !== undefined && raw.tail.byteLength === 0 && raw.head.byteLength === this.#total
          ? raw.head
          : Buffer.concat([...this.#head, ...this.#tail], this.#total)
      return {
        text: decoder.decode(complete),
        ...(raw === undefined ? {} : { raw }),
      }
    }
    const head = withoutPartialTrailingCodePoint(raw?.head ?? Buffer.concat(this.#head, this.#headSize))
    const tail = withoutPartialLeadingCodePoint(raw?.tail ?? Buffer.concat(this.#tail, this.#tailSize))
    const truncation: OutputTruncation = {
      stream: name,
      totalBytes: this.#total,
      keptBytes: head.byteLength + tail.byteLength,
      // Derived by subtraction from two directly counted numbers, so the notice
      // can never disagree with the bytes actually returned.
      droppedBytes: this.#total - head.byteLength - tail.byteLength,
      limitBytes: this.#limit,
    }
    return {
      text: decoder.decode(head) + truncationNotice(truncation) + decoder.decode(tail),
      truncation,
      ...(raw === undefined ? {} : { raw }),
    }
  }
}

/**
 * The drop notice, in the returned text where a reader of a check verdict
 * cannot miss it. It names what was dropped and the conditions under which
 * the caller could have retained it elsewhere; capture does not prove storage.
 */
function truncationNotice(truncation: OutputTruncation): string {
  const { stream, droppedBytes, totalBytes, limitBytes, keptBytes } = truncation
  return (
    `\n\n[yrd: ${stream} truncated — ${droppedBytes} bytes dropped here. ` +
    `The command wrote ${totalBytes} bytes, past the ${limitBytes}-byte capture limit, ` +
    `so only ${keptBytes} bytes are kept — a head and a tail — and the middle is gone. ` +
    `Every received byte is delivered when an output observer is configured. ` +
    `Complete durable evidence exists only if the caller saved and completed a raw-output sink.]\n\n`
  )
}

/** UTF-8 continuation bytes match 0b10xxxxxx. */
function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80
}

function codePointLength(lead: number): number {
  if (lead >= 0xf0) return 4
  if (lead >= 0xe0) return 3
  if (lead >= 0xc0) return 2
  return 1
}

/**
 * Cut the head back to a whole code point. The drop boundary lands wherever the
 * byte budget ran out, which is regularly mid-character in any output carrying
 * box drawing, arrows or emoji — and a decoder given half a code point emits a
 * replacement character that reads like corrupted program output rather than
 * like a truncation. The few bytes surrendered here are counted as dropped.
 */
function withoutPartialTrailingCodePoint(bytes: Uint8Array): Uint8Array {
  let index = bytes.byteLength - 1
  let continuations = 0
  while (index >= 0 && continuations < 3 && isContinuationByte(bytes[index] as number)) {
    index -= 1
    continuations += 1
  }
  if (index < 0) return bytes
  return codePointLength(bytes[index] as number) === continuations + 1 ? bytes : bytes.subarray(0, index)
}

/** The same cut at the other seam: drop continuation bytes the tail begins with. */
function withoutPartialLeadingCodePoint(bytes: Uint8Array): Uint8Array {
  let index = 0
  while (index < bytes.byteLength && index < 3 && isContinuationByte(bytes[index] as number)) index += 1
  return index === 0 ? bytes : bytes.subarray(index)
}

function validateExtraStdio(request: ProcessRequest["extraStdio"]): void {
  if (request === undefined) return
  positiveInteger(request.maxBytes, "extraStdio.maxBytes")
  if (!(request.input instanceof Uint8Array)) throw new TypeError("yrd: extraStdio.input must be a Uint8Array")
  if (request.input.byteLength > request.maxBytes) {
    throw new RangeError("yrd: extraStdio.input exceeds extraStdio.maxBytes")
  }
}

/** Bounded raw capture only; process deadlines and termination stay in run(). */
function captureExtraStdio(
  request: NonNullable<ProcessRequest["extraStdio"]>,
  port: Spawned["extraStdio"],
  abandon: AbortSignal,
  onFailure: (message: string) => void,
): Readonly<{ done: Promise<void>; close(): void; result(): NonNullable<ProcessResult["extraStdio"]> }> {
  const chunks: Uint8Array[] = []
  let kept = 0
  let totalBytes = 0
  let eof = false
  let inputBytesWritten = 0
  let writeSettled = false
  let failure: string | undefined
  let closed = false
  let done = Promise.resolve()
  const failed = (error: unknown): void => {
    const message = `yrd: descriptor 3: ${error instanceof Error ? error.message : String(error)}`
    failure = failure === undefined ? message : `${failure}\n${message}`
    onFailure(message)
  }
  const close = (): void => {
    if (closed) return
    closed = true
    try {
      port?.close()
    } catch (error) {
      failed(error)
    }
  }
  try {
    if (port === undefined) throw new Error("requested extra descriptor 3 is missing")
    abandon.addEventListener("abort", close, { once: true })
    const reading = drainBytes(
      port.readable(),
      (chunk) => {
        totalBytes += chunk.byteLength
        const retained = chunk.subarray(0, Math.max(0, request.maxBytes - kept)).slice()
        if (retained.byteLength > 0) {
          chunks.push(retained)
          kept += retained.byteLength
        }
        request.onData?.(chunk)
        if (totalBytes > request.maxBytes && failure === undefined) {
          failed(new Error(`receive exceeded ${request.maxBytes} bytes (${totalBytes} received)`))
        }
      },
      failed,
      abandon,
    ).then((complete) => {
      eof = complete
      if (!complete) failed(new Error("drain was abandoned before EOF"))
      return undefined
    }, failed)
    const abandoned = new Promise<undefined>((resolve) => {
      abandon.addEventListener(
        "abort",
        () => {
          if (!writeSettled) failed(new Error("input write was abandoned before completion"))
          resolve(undefined)
        },
        { once: true },
      )
    })
    const writing = Promise.resolve()
      .then(() => port.write(request.input))
      .then(
        (count) => {
          writeSettled = true
          inputBytesWritten = count
          if (count !== request.input.byteLength) {
            failed(new Error(`wrote ${count} of ${request.input.byteLength} input bytes; no resend`))
          }
          return undefined
        },
        (error) => {
          writeSettled = true
          failed(error)
          return undefined
        },
      )
    done = Promise.all([reading, Promise.race([writing, abandoned])]).then(() => undefined)
  } catch (error) {
    failed(error)
  }
  return {
    done,
    close,
    result: () => ({
      bytes: new Uint8Array(Buffer.concat(chunks, kept)),
      totalBytes,
      eof,
      inputBytesWritten,
      ...(failure === undefined ? {} : { failure }),
    }),
  }
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  name: "stdout" | "stderr",
  onProgress: (bytes: number) => void = () => {},
  onOutput: (output: Readonly<{ stream: "stdout" | "stderr"; chunk: Uint8Array }>) => void | Promise<void> = () => {},
  abandon: AbortSignal | undefined,
  onCancelError: (error: unknown) => void,
  captureRawOutput = false,
): Promise<BoundedRead> {
  if (limit === 0) {
    await drainBytes(
      stream,
      async (value) => {
        onProgress(value.byteLength)
        await onOutput({ stream: name, chunk: value })
      },
      onCancelError,
      abandon,
    )
    return { text: "" }
  }
  const window = new OutputWindow(limit)
  await drainBytes(
    stream,
    async (value) => {
      window.admit(value)
      // Ordinary observers receive every byte, including capture overflow.
      onProgress(value.byteLength)
      await onOutput({ stream: name, chunk: value })
    },
    onCancelError,
    abandon,
  )
  return window.finish(name, captureRawOutput)
}

/** One drain owner for ordinary text capture and the optional raw descriptor. */
async function drainBytes(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
  onCancelError: (error: unknown) => void,
  abandon?: AbortSignal,
): Promise<boolean> {
  const reader = stream.getReader()
  // When the caller abandons the drain (a descendant is holding this pipe open
  // past the child's exit), race each read against the abort so the loop stops
  // waiting on an EOF that is never coming; cancel() releases our read end and
  // resolves the pending read, keeping releaseLock() safe.
  const abandoned: Promise<typeof ABANDONED> | undefined =
    abandon === undefined
      ? undefined
      : new Promise((resolve) => {
          if (abandon.aborted) {
            resolve(ABANDONED)
            return
          }
          abandon.addEventListener("abort", () => resolve(ABANDONED), { once: true })
        })
  try {
    while (true) {
      const next = reader.read()
      const outcome = abandoned === undefined ? await next : await Promise.race([next, abandoned])
      if (outcome === ABANDONED || abandon?.aborted) {
        // Cancellation itself can await an escaped holder. The caller already
        // records incomplete settlement; never let cleanup reopen that wait.
        void reader.cancel().catch(onCancelError)
        return false
      }
      const { done, value } = outcome
      if (done) return true
      // Awaited: a consumer that cannot keep up must slow the pipe, not grow a copy of the output.
      // Race against `abandon` too: if the child already exited and the post-exit drain grace expired
      // while `onChunk` is parked on backpressure (e.g. a stream consumer that stopped reading),
      // abandoning the drain must unblock `capturesDone` and `process.close()` instead of wedging `active` (#42248).
      const delivered = onChunk(value)
      if (delivered !== undefined) {
        const delivery = abandoned === undefined ? await delivered : await Promise.race([delivered, abandoned])
        if (delivery === ABANDONED || abandon?.aborted) {
          void Promise.resolve(delivered).catch(onCancelError)
          void reader.cancel().catch(onCancelError)
          return false
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

function spawnProcess(argv: readonly string[], options: SpawnOptions): Spawned {
  // detached:true makes the child a process-GROUP leader, which lets settlement
  // signal the whole tree via -pid. Bun's NATIVE spawn honors this;
  // node:child_process does not.
  const [command, ...args] = argv
  if (command === undefined) throw new TypeError("yrd: process argv must contain an executable")
  const { extraStdio, ...ordinary } = options
  if (extraStdio !== undefined && !Bun.semver.satisfies(Bun.version, ">=1.4.2")) {
    throw createFailure({
      kind: "infrastructure",
      code: "extra-stdio-runtime-unsupported",
      message: `yrd: extraStdio requires Bun >=1.4.2; running ${Bun.version}. Select the declared runtime before requesting descriptor 3.`,
    })
  }
  const executable = [resolveExecutable(command, options.env), ...args]
  if (extraStdio === undefined) return Bun.spawn(executable, ordinary)
  const child = Bun.spawn(executable, {
    ...ordinary,
    stdio: [ordinary.stdin, "pipe", "pipe", "pipe"],
  })
  // Bun >=1.4.2 transfers this endpoint to the caller when stdio is read.
  // Acquire it once; captureExtraStdio closes it at the existing settlement
  // boundary, before a later child can reuse its number or GC can run.
  const fd = child.stdio[3]
  const descriptor = () => {
    if (typeof fd !== "number") throw new Error("requested extra descriptor 3 is missing")
    return fd
  }
  return {
    pid: child.pid,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    get signalCode() {
      return child.signalCode
    },
    kill: (signal) => child.kill(signal),
    extraStdio: {
      readable: () => Bun.file(descriptor()).stream(),
      write: (input) =>
        new Promise((resolve, reject) => {
          write(descriptor(), input, 0, input.byteLength, null, (error, count) => {
            if (error !== null) reject(error)
            else resolve(count)
          })
        }),
      close: () => closeSync(descriptor()),
    },
  }
}

export function resolveExecutable(command: string, env: Readonly<Record<string, string>>): string {
  if (isAbsolute(command) || command.includes("/")) return command
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (directory === "") continue
    const candidate = resolve(directory, command)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // silent-fallback-allow: this is the loop's control flow, not a swallowed
      // failure. accessSync THROWS to say "not executable here", which is the
      // ordinary answer for most PATH entries, and the loop's whole job is to
      // keep looking. A throw would make the first non-match fatal; a log would
      // emit a line per PATH entry per spawn.
      // Keep searching the child environment's PATH.
    }
  }
  return command
}

function definedEnv(input: NodeJS.ProcessEnv | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(input ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`yrd: Process ${name} must be a positive integer`)
  return value
}

/**
 * Prove the cwd exists before spawning into it. An absent cwd
 * fails inside posix_spawn with an ENOENT that names neither the directory nor
 * the command — indistinguishable from a missing executable, and untyped, so no
 * caller can classify it and every recovery path treats it as a fatal fault.
 * Yrd derives spawn directories from candidate content (bay, workdir, and
 * reference checkouts, including nested submodule paths a candidate ADDS but
 * the base checkout lacks), so an absent one is an ordinary per-candidate
 * condition that must stay containable instead of killing a long-lived runner.
 */
function requireSpawnDirectory(argv: readonly string[], cwd: string): void {
  const path = resolve(cwd)
  const stats = statSync(path, { throwIfNoEntry: false })
  if (stats?.isDirectory() === true) return
  const command = argv.slice(0, 6).join(" ") + (argv.length > 6 ? " ..." : "")
  throw createFailure({
    kind: "infrastructure",
    code: "spawn-cwd-missing",
    message:
      `yrd: cannot run '${command}' — its cwd '${path}' ` +
      (stats === undefined ? "does not exist" : "is not a directory"),
  })
}

function validateArgv(value: unknown, emptyArguments: boolean): readonly [string, ...string[]] {
  if (!Array.isArray(value)) throw new TypeError("yrd: Process argv must contain non-empty strings")
  const input = value as readonly unknown[]
  const argv: string[] = []
  for (const arg of input) {
    if (typeof arg !== "string" || (arg.length === 0 && (!emptyArguments || argv.length === 0))) {
      throw new TypeError("yrd: Process argv must contain non-empty strings")
    }
    argv.push(arg)
  }
  if (argv.length === 0) throw new TypeError("yrd: Process argv must contain non-empty strings")
  return Object.freeze(argv) as readonly [string, ...string[]]
}

function inputBlob(input: string | Uint8Array): globalThis.Blob {
  if (typeof input === "string") return new globalThis.Blob([input])
  const copy = new Uint8Array(input.byteLength)
  copy.set(input)
  return new globalThis.Blob([copy.buffer])
}
