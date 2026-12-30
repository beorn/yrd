/**
 * The one git seam the core runs through, and the three readings that turn a
 * non-zero exit into an answer.
 *
 * It is the existing process wrapper, unchanged: the plan reuses it rather than
 * growing a second way to spawn a child. Everything the core knows about a
 * repository comes through this function, so a test drives a real repository
 * and never a mock — the store is git, and a fake git would be a fake store.
 *
 * Git answers some questions with exit 1: "that ref is absent", "that commit
 * is not an ancestor", "nothing sets that configuration key". Those are
 * answers, not errors, and they are read here and nowhere else. Any other failure — a missing object, a bad sha, a broken
 * repository — is rethrown, because a wrong answer to either question would
 * merge or skip the wrong change (NO SILENT ERRORS).
 */

import { hostname, tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { accessSync, constants, statSync } from "node:fs"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { basename, isAbsolute, join, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
  createProcess,
  adaptProcessGit,
  gitCaptureOptions,
  gitTransportEnvironment,
  resolveExecutable,
  type Process,
  type ProcessRequest,
  type ProcessResult,
} from "@yrd/process"
import { createShellBackend, GitSignaled, GitTimeout, RemoteWriteOutcomeUnknown, type GitomicBackend } from "gitomic"
import type { Event } from "gitomic/events"
import { GIT_REPOSITORY_LOCAL_ENV_VARS } from "removely"
import { requireFrozenGitSuper, withGitConfig } from "./git-super-selection.ts"
import { keepGitOutput } from "./log.ts"
export { chainsUnder, listRefs, openEvents } from "gitomic/events"
export type { AlsoRef, Appended, Decide, Event, EventInput } from "gitomic/events"
export type { CommitMeta, GitomicBackend, Oid, RefUpdate } from "gitomic"
export { openReader, parseCommit, readRawCommits } from "gitomic"
export type { ReadRawCommitsOptions } from "gitomic"
export { Conflict, PublicationRejected, RetriesExhausted } from "gitomic"
import {
  coreSshCommandFromConfig,
  isExactPublickeyRefusal,
  isRetryableRead,
  isSshSessionDrop,
  verboseSshRetryEnvironment,
  type GitProcess,
  applyGitObjectContext,
  type GitObjectContext,
} from "git-super/process"
import { publicText, type GitAuthCure, type QueueObservation } from "./remote.ts"
import { preflightGitProcess, preflightGitRequest } from "./preflight-git-process.ts"
import { remoteSeam } from "./remote-calls.ts"
import { projectPrivateGitWorktree } from "git-super"
import { readFrozenPushIntent, type FrozenPushIntent } from "git-super/push-intent"

/** Attribution written on a merge made by a queue round. */
export function mergedBy(queue: string, run: string): string {
  return `yrd queue ${queue} [${run}]`
}

/** The queue run named by a merge attribution, if there is one. */
export function mergedByRun(value: string | undefined): string | undefined {
  return value === undefined ? undefined : (/^yrd queue .+ \[([^\]]+)\]$/u.exec(value)?.[1] ?? undefined)
}

/** Attribution for a merge made outside a queue round. */
export const DIRECT_MERGE = "direct"

/** The first value of an event property, or undefined. */
export function trailer(event: Pick<Event, "props">, name: string): string | undefined {
  return event.props.find(([key]) => key === name)?.[1]
}

/** Every value of an event property, in recorded order. */
export function trailers(event: Pick<Event, "props">, name: string): readonly string[] {
  return event.props.filter(([key]) => key === name).map(([, value]) => value)
}

/** One git invocation, returning its stdout; `input` is its stdin. Throws on a non-zero exit. */
export type Git = (args: readonly string[], input?: string) => Promise<string>

export type GitSelection = Readonly<{
  executable: string
  contract: "native" | "root-v1"
  scope: "default" | "system" | "global" | "local" | "worktree"
  origin: string
}>

// Uniform invocation bounds. The 15-component measurement owns any revision;
// expiry reports uncertainty and never establishes that a mutation had no effect.
const GIT_READINESS_MS = 5_000
/** One root-v1 git call's bound. A callee's own wait must stay strictly under it minus its work (git-super's writer lock, 25274). */
export const GIT_ROOT_INVOCATION_MS = 5 * 60_000
const GIT_REMOTE_CALL_MS = 60_000
/** A read that hangs is asked again soon: most take seconds, and the retry still has the whole bound (hh 46371). */
const GIT_FIRST_READ_MS = 15_000
const GIT_CONTROL_BYTES = 64 * 1024
const PUBLICKEY_BACKOFF_MS = 3_000

export type GitObservationInput = QueueObservation &
  Readonly<{
    version: 1
    root: Readonly<{ remote: string; targetRef: string; targetOid: string }>
  }>

export type ObservationNotice = Readonly<{ id: string; text: string }>
export type GitObservation =
  | Readonly<{ contract: "native"; message: string; notices: readonly [] }>
  | Readonly<{
      contract: "root-v1"
      version: 1
      outcome: "observed" | "changed-during-read" | "unavailable-transport" | "invalid"
      message: string
      notices: readonly ObservationNotice[]
    }>

type GitRefusal = Readonly<{ kind: "waiting" | "rejected" | "unjudged"; message: string }>
export type GitInvocation = Readonly<{
  args: readonly string[]
  cwd: string
  selection?: GitSelection
  result?: ProcessResult
  protocol?: Readonly<{ token: string; ready: boolean; refusal?: GitRefusal }>
  /** An invocation defect, distinct from an ordinary nonzero Git exit. */
  failure?: string
  observation?: GitObservation
  artifacts?: Readonly<{ stdout: string; stderr: string; complete: boolean }>
  /** Bytes the child wrote, whether or not they were kept: the journal row carries them when no file does. */
  outputBytes?: Readonly<{ stdout: number; stderr: number }>
}>

export type GitOutputSink = Readonly<{
  stdout: string
  stderr: string
  onOutput: NonNullable<ProcessRequest["onOutput"]>
  /**
   * Settle one invocation: keep its raw output, or drop it. `keep` is the capture policy
   * (see `keepGitOutput` in log.ts):
   * a kept output is written to `stdout`/`stderr` exactly as before, and an unkept one writes no
   * file at all, so a passing plumbing call costs its bytes once and leaves nothing behind.
   */
  close(outcome: Readonly<{ keep: boolean }>): Readonly<{ kept: boolean; stdoutBytes: number; stderrBytes: number }>
}>

export type GitInvocationOptions = Readonly<{
  env?: NodeJS.ProcessEnv
  reportGitAuthCure?: (event: GitAuthCure) => void
  /**
   * The identity a caller DELIBERATELY authors as (fixtures, a tool asked to write as a person). Omitted
   * always means yrd: an identity the process merely inherited never names a commit (@cto 0b3f0f06).
   */
  author?: Readonly<{ name: string; email: string }>
  /** Host-owned public stores, asserted physically closed before constructing the runner. */
  objects?: GitObjectContext
  signal?: AbortSignal
  timeoutMs?: number
  /** Explicit bound for a long root-v1 operation; omitted preserves the ordinary five-minute ceiling. */
  rootInvocationTimeoutMs?: number
  openOutput?: (invocation: Pick<GitInvocation, "args" | "cwd" | "selection">) => GitOutputSink
  onInvocation?: (invocation: GitInvocation) => void
  /** A remote read's one retry, observed before dispatch even when it recovers. */
  onReadRetry?: (
    notice: Readonly<{
      verb: "fetch" | "ls-remote"
      repo: string
      remote: string
      refs: string | readonly string[]
      attempt: 2
      attempts: 2
      cause: string
    }>,
  ) => void
}>

export type GitRunner = Git &
  Readonly<{
    selection: GitSelection
    objects: GitObjectContext | undefined
    at(cwd: string): GitRunner
    backend: GitomicBackend
    /** Bounded evidence for the latest settled call, including successful stderr.
     * Run owners use onInvocation to retain every call in their existing log. */
    lastInvocation: GitInvocation | undefined
    /** One declared observation, through this runner's fixed executable and Process owner. */
    observe(input: GitObservationInput): Promise<GitObservation>
  }>

/** One machine declaration, resolved before owning-repository operations. */
export async function resolveGitSelection(
  cwd: string,
  options: Readonly<{ process?: Pick<Process, "run">; env?: NodeJS.ProcessEnv }> = {},
): Promise<GitSelection> {
  const env = gitEnvironment(options.env ?? globalThis.process.env)
  if (options.process === undefined) {
    await using process = createProcess({ cwd, env })
    return await resolveGitSelection(cwd, { ...options, process })
  }
  const problem = (message: string, origin = "native Git file scopes") =>
    new Error(`yrd: yrd.git in ${cwd} (${origin}): ${message}`)
  let result: Awaited<ReturnType<Process["run"]>>
  try {
    result = await options.process.run({
      argv: ["git", "config", "--null", "--show-scope", "--show-origin", "--get-all", "yrd.git"],
      cwd,
      env,
      timeoutMs: GIT_READINESS_MS,
    })
  } catch (error) {
    throw problem(`cannot read the declaration: ${String(error)}`)
  }
  if (
    result.signal !== null ||
    result.timedOut ||
    result.stalled ||
    result.sweepFailure !== undefined ||
    result.escapedDescendant ||
    (result.outputTruncation?.length ?? 0) > 0
  ) {
    throw problem(`native config read did not settle completely: ${JSON.stringify(result)}`)
  }
  if (result.exitCode === 1 && result.stdout === "" && result.stderr === "") {
    return Object.freeze({
      executable: selectedExecutable("git", env, problem),
      contract: "native",
      scope: "default",
      origin: "yrd.git absent",
    })
  }
  if (result.exitCode !== 0) {
    throw problem(
      `cannot read the declaration: native config exited ${result.exitCode}: ${result.stderr || result.stdout}`,
    )
  }
  const fields = result.stdout.split("\0")
  if (fields.pop() !== "" || fields.length === 0 || fields.length % 3 !== 0) {
    throw problem("native Git returned malformed scope/origin/value fields")
  }
  let selected:
    | Readonly<{ scope: Exclude<GitSelection["scope"], "default">; origin: string; value: string }>
    | undefined
  for (let at = 0; at < fields.length; at += 3) {
    const [scope, origin, value] = fields.slice(at, at + 3)
    if (scope === "command") {
      throw problem("command-scope selection is not permitted; declare this value in a Git configuration file", origin)
    }
    if (
      (scope !== "system" && scope !== "global" && scope !== "local" && scope !== "worktree") ||
      origin === undefined ||
      value === undefined
    ) {
      throw problem(`unsupported configuration scope ${String(scope)}`, origin)
    }
    selected = { scope, origin, value }
  }
  if (selected === undefined) throw problem("native Git returned no declaration after a successful query")
  const { scope, origin, value } = selected
  if (value === "") throw problem("a present value is empty", origin)
  let declaration: unknown
  try {
    declaration = JSON.parse(value)
  } catch (error) {
    throw problem(`expected a JSON executable/contract declaration: ${String(error)}`, origin)
  }
  if (
    typeof declaration !== "object" ||
    declaration === null ||
    Array.isArray(declaration) ||
    Object.keys(declaration).length !== 2 ||
    !("executable" in declaration) ||
    typeof declaration.executable !== "string" ||
    !("contract" in declaration) ||
    (declaration.contract !== "native" && declaration.contract !== "root-v1")
  ) {
    throw problem("expected exactly executable and contract, with contract native or root-v1", origin)
  }
  const executable = selectedExecutable(declaration.executable, env, (message) => problem(message, origin))
  return Object.freeze({ executable, contract: declaration.contract, scope, origin })
}

function selectedExecutable(command: string, env: NodeJS.ProcessEnv, problem: (message: string) => Error): string {
  if (command === "" || /[\0\r\n]/u.test(command) || (!isAbsolute(command) && /[\s/\\]/u.test(command))) {
    throw problem("executable must be one absolute path or bare command name")
  }
  const resolved = resolveExecutable(
    command,
    Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  )
  try {
    if (!isAbsolute(resolved)) throw new Error("not found on the selected environment's PATH")
    accessSync(resolved, constants.X_OK)
    if (!statSync(resolved).isFile()) throw new Error("not a regular executable file")
  } catch (error) {
    throw problem(`executable ${JSON.stringify(command)} is unavailable: ${String(error)}`)
  }
  return resolved
}

/**
 * A `git super …` child and any leading `-c key=value` pairs, or `undefined`
 * for an ordinary native git call. Every git-super child converges here (the
 * compose, the frozen publication, `observe`, and the worktree materializer),
 * so the queue runs the launcher-frozen absolute binary directly instead of a
 * native `git` that re-resolves `git-super` on the ambient PATH at exec time
 * (27098). The direct binary takes no `-c` prefix, so those pairs are re-homed
 * as `GIT_CONFIG_*` for the binary's own git children.
 */
function directGitSuperArgv(
  args: readonly string[],
): Readonly<{ hooks: readonly string[]; direct: readonly string[] }> | undefined {
  let index = 0
  const hooks: string[] = []
  while (args[index] === "-c" && args[index + 1] !== undefined) {
    hooks.push(args[index + 1] as string)
    index += 2
  }
  if (args[index] !== "super") return undefined
  return Object.freeze({ hooks: Object.freeze(hooks), direct: Object.freeze(args.slice(index + 1)) })
}

/**
 * A git runner rooted at one repository. Non-zero exits throw, loudly.
 *
 * Two settings travel in its environment (`gitEnvironment`), so no call site
 * can forget them: the caller's routing variables are scrubbed, and neither a
 * fetch nor a push recurses into submodules. The superproject sets
 * `submodule.recurse=true`, under which every fetch visits all sixteen
 * submodules (measured 2026-09-03: 16 s against 1 s for the change refs), and
 * a push of a change that moved a gitlink tries to push the submodule with the
 * superproject's refspec and dies there (`src refspec refs/yrd/changes/… must
 * name a ref`, @dev/2, 2026-09-03). Worktrees get their submodules from
 * materialization (worktree.ts), never from a fetch; a moved gitlink is judged
 * by the built-in check at queue time, never pushed by the submit.
 */
export function gitIn(
  cwd: string,
  process: Pick<Process, "run"> | undefined,
  selection: GitSelection,
  options: GitInvocationOptions = {},
): GitRunner {
  if (selection === undefined) throw new Error(`yrd: gitIn in ${cwd} requires a resolved Git selection`)
  const source = { ...(options.env ?? globalThis.process.env) }
  const objects =
    options.objects === undefined
      ? undefined
      : {
          directory: options.objects.directory,
          alternates: [...(options.objects.alternates ?? [])],
        }
  const env = gitEnvironment(source, objects, options.author)
  const baseRunner = process ?? createProcess({ cwd, env })
  const runner = preflightGitProcess(baseRunner, {
    cwd,
    env,
    executable: selection.executable,
    reportGitAuthCure: options.reportGitAuthCure,
  })
  let backend: GitomicBackend | undefined
  let lastInvocation: GitInvocation | undefined
  const invoke = async (originalArgs: readonly string[], input?: string, observation = false) => {
    const args = Object.freeze([...originalArgs])
    // Only a native `git` re-resolves git-super on the ambient PATH at exec time.
    // A caller that selected a different executable (a fixture, or the frozen
    // binary itself) keeps it: that selection is not the indirection (27098).
    const direct = basename(selection.executable) === "git" ? directGitSuperArgv(args) : undefined
    let invocationArgs = args
    let invocationSelection = selection
    let hooks: readonly string[] = []
    if (direct !== undefined) {
      const frozen = requireFrozenGitSuper(source, `git-super ${direct.direct[0] ?? "command"}`)
      invocationArgs = direct.direct
      // 27098 step 3: the invocation evidence names the frozen tool's path
      // (executable) AND its pin (origin), so a receipt shows both.
      invocationSelection = Object.freeze({
        ...selection,
        executable: frozen.bin,
        origin: "frozen git-super@" + frozen.sha.slice(0, 12),
      })
      hooks = direct.hooks
    }
    const attempt = async (attemptEnv: NodeJS.ProcessEnv | undefined) => {
      const runEnv = hooks.length === 0 || attemptEnv === undefined ? attemptEnv : withGitConfig(attemptEnv, hooks)
      let evidence = await invokeGit(
        runner,
        { args: invocationArgs, cwd, selection: invocationSelection },
        options,
        runEnv,
        input,
        observation,
      )
      if (observation && evidence.failure === undefined) {
        try {
          evidence = { ...evidence, observation: readObservation(evidence) }
        } catch (error) {
          evidence = { ...evidence, failure: `Git observation: ${String(error)}` }
        }
      }
      evidence = publishGitInvocation(options, evidence, false)
      lastInvocation = evidence
      return evidence
    }
    const first = await attempt(env)
    if (observation || !isRetryableRead(args)) return first
    // One announced SSH retry per read, for either predicate (25282, 25616): the announcement names which matched.
    if (isSettledSshSessionDrop(first)) {
      if (options.signal?.aborted) return first
      console.error(
        `yrd: git ${args.join(" ")} in ${cwd}: SSH session dropped; retry 2/2 after ${String(PUBLICKEY_BACKOFF_MS)}ms`,
      )
      if (!(await waitForPublickeyRetry(options.signal))) return first
      return attempt(env)
    }
    if (!isSettledPublickeyRefusal(first)) return first
    if (options.signal?.aborted) return first
    const effectiveEnv = env ?? gitEnvironment(globalThis.process.env)
    let verbose: ReturnType<typeof verboseSshRetryEnvironment>
    try {
      const config =
        effectiveEnv.GIT_SSH_COMMAND === undefined ? await readCoreSshCommand(cwd, effectiveEnv) : undefined
      verbose = verboseSshRetryEnvironment(effectiveEnv, config)
    } catch (error) {
      console.error(
        `yrd: git ${args.join(" ")} in ${cwd}: Permission denied (publickey).; SSH retry skipped: ${String(error)}`,
      )
      return first
    }
    console.error(
      `yrd: git ${args.join(" ")} in ${cwd}: Permission denied (publickey).; ` +
        `retry 2/2 after ${String(PUBLICKEY_BACKOFF_MS)}ms with ${verbose.command}`,
    )
    if (!(await waitForPublickeyRetry(options.signal))) return first
    return attempt(verbose.env)
  }
  const git: Git = async (originalArgs, input) => {
    const evidence = await invoke(originalArgs, input)
    const { args } = evidence
    const result = evidence.result
    const refusal = evidence.protocol?.refusal
    if (evidence.failure !== undefined || refusal !== undefined || result === undefined || result.exitCode !== 0) {
      const detail =
        evidence.failure ??
        refusal?.message ??
        (result?.stderr.trim() || result?.stdout.trim() || "Git invocation returned no result")
      throw new GitExit(args, cwd, result?.exitCode ?? -1, detail, evidence)
    }
    return result.stdout
  }
  return Object.defineProperties(git, {
    selection: { value: selection },
    objects: {
      value:
        objects === undefined
          ? undefined
          : Object.freeze({ directory: objects.directory, alternates: Object.freeze([...(objects.alternates ?? [])]) }),
    },
    at: { value: (path: string) => gitIn(path, baseRunner, selection, { ...options, env: source, objects }) },
    backend: { get: () => (backend ??= createLegacyBackend(selection.executable, source, objects, options)) },
    lastInvocation: { get: () => lastInvocation },
    observe: {
      value: async (input: GitObservationInput): Promise<GitObservation> => {
        if (selection.contract !== "root-v1") {
          return {
            contract: "native",
            message: `Child observation is not configured for ${input.root.remote}#${input.root.targetRef}; native Git observes the root queue only.`,
            notices: [],
          }
        }
        const evidence = await invoke(["super", "observe", "--protocol=1"], JSON.stringify(input), true)
        if (evidence.failure !== undefined || evidence.observation === undefined) {
          throw new GitExit(
            evidence.args,
            cwd,
            evidence.result?.exitCode ?? -1,
            evidence.failure ?? "Git observation returned no result",
            evidence,
          )
        }
        return evidence.observation
      },
    },
  }) as GitRunner
}

export function publishGitInvocation(
  options: GitInvocationOptions | undefined,
  evidence: GitInvocation,
  loudOnSuccess = false,
): GitInvocation {
  try {
    options?.onInvocation?.(evidence)
    return evidence
  } catch (error) {
    // Publication is not allowed to replace the settled invocation with an
    // unrelated filesystem error. Do not retry a possibly partial record.
    const artifacts = evidence.artifacts
    const publicationFailure = `Git evidence publication failed: ${String(error)}${artifacts === undefined ? "" : `; raw stdout: ${artifacts.stdout}; raw stderr: ${artifacts.stderr}`}`
    if (loudOnSuccess) {
      console.error(publicationFailure)
      if (evidence.failure === undefined && evidence.result !== undefined && evidence.result.exitCode === 0) {
        return evidence
      }
    }
    return {
      ...evidence,
      failure: [evidence.failure, publicationFailure].filter(Boolean).join("; "),
    }
  }
}

function isSettledPublickeyRefusal(evidence: GitInvocation): boolean {
  const result = evidence.result
  return (
    evidence.failure === undefined &&
    evidence.protocol?.refusal === undefined &&
    result !== undefined &&
    isExactPublickeyRefusal({ code: result.exitCode, stderr: result.stderr })
  )
}

function isSettledSshSessionDrop(evidence: GitInvocation): boolean {
  const result = evidence.result
  return (
    evidence.failure === undefined &&
    evidence.protocol?.refusal === undefined &&
    result !== undefined &&
    isSshSessionDrop({ code: result.exitCode, stderr: result.stderr })
  )
}

async function waitForPublickeyRetry(signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return false
  try {
    await delay(PUBLICKEY_BACKOFF_MS, undefined, { signal })
    return true
  } catch (error) {
    if (signal?.aborted) return false
    throw error
  }
}

async function readCoreSshCommand(repo: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  await using process = createProcess({ cwd: repo, env })
  const result = await process.run({
    argv: ["git", "config", "--get", "core.sshCommand"],
    cwd: repo,
    env,
    timeoutMs: GIT_READINESS_MS,
  })
  return coreSshCommandFromConfig(
    {
      code: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      signal: result.signal,
      timedOut: result.timedOut,
      stalled: result.stalled,
      ...(result.sweepFailure === undefined ? {} : { failure: result.sweepFailure }),
    },
    repo,
  )
}

export async function invokeGit(
  runner: Pick<Process, "run">,
  invocation: Pick<GitInvocation, "args" | "cwd" | "selection">,
  options: GitInvocationOptions,
  env: NodeJS.ProcessEnv | undefined,
  input: string | undefined,
  observation = false,
): Promise<GitInvocation> {
  const { args, cwd, selection } = invocation
  const abort = new AbortController()
  const protocol = selection?.contract === "root-v1" && !observation ? new GitProtocol(abort) : undefined
  const timeoutMs =
    selection?.contract !== "root-v1"
      ? options.timeoutMs
      : Math.min(
          options.timeoutMs ?? options.rootInvocationTimeoutMs ?? GIT_ROOT_INVOCATION_MS,
          options.rootInvocationTimeoutMs ?? GIT_ROOT_INVOCATION_MS,
        )
  let output: GitOutputSink | undefined
  let closed = false
  let result: ProcessResult | undefined
  let failure: string | undefined
  let settledOutput: Readonly<{ kept: boolean; stdoutBytes: number; stderrBytes: number }> | undefined
  try {
    output = options.openOutput?.(invocation)
    const runEnv = remoteSeam() === undefined ? env : seamEnvironment(env ?? gitEnvironment(globalThis.process.env))
    result = await runner.run({
      argv: [selection?.executable ?? "git", ...(protocol === undefined ? [] : ["--protocol-fd=3"]), ...args],
      cwd,
      captureRawOutput: true,
      ...gitCaptureOptions(args),
      ...(runEnv === undefined ? {} : { env: runEnv }),
      ...(input === undefined ? {} : { stdin: input }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      signal: options.signal === undefined ? abort.signal : AbortSignal.any([abort.signal, options.signal]),
      ...(output === undefined ? {} : { onOutput: output.onOutput }),
      ...(protocol === undefined ? {} : { onStart: () => protocol.start(), extraStdio: protocol.port }),
    })
    failure = protocol?.finish(result) ?? incompleteGitResult(result)
  } catch (error) {
    failure = `Git invocation failed: ${String(error)}`
  } finally {
    protocol?.clearDeadline()
    try {
      settledOutput = output?.close({ keep: keepGitOutput(args, result, failure) })
      closed = true
    } catch (error) {
      failure = [failure, `raw Git output could not be closed: ${String(error)}`].filter(Boolean).join("; ")
      // A close that threw may still have left its files behind: report them, with `complete: false` (`closed` stays
      // false), so the row never hides evidence that exists on disk. The sink reports no byte count from this path.
      settledOutput ??= output === undefined ? undefined : { kept: true, stdoutBytes: 0, stderrBytes: 0 }
    }
  }
  return {
    ...invocation,
    ...(result === undefined ? {} : { result }),
    ...(protocol === undefined ? {} : { protocol: protocol.value }),
    ...(failure === undefined ? {} : { failure }),
    ...(settledOutput === undefined
      ? {}
      : { outputBytes: { stdout: settledOutput.stdoutBytes, stderr: settledOutput.stderrBytes } }),
    ...(output === undefined || settledOutput?.kept !== true
      ? {}
      : {
          artifacts: {
            stdout: output.stdout,
            stderr: output.stderr,
            complete: closed && result !== undefined && incompleteGitResult(result, false) === undefined,
          },
        }),
  }
}

function incompleteGitResult(result: ProcessResult, requireCompleteCapture = true): string | undefined {
  if (
    result.signal !== null ||
    result.timedOut ||
    result.stalled ||
    result.sweepFailure !== undefined ||
    result.escapedDescendant
  ) {
    return `Git process did not settle completely: signal=${String(result.signal)}, timedOut=${String(result.timedOut)}, stalled=${String(result.stalled ?? false)}, escapedDescendant=${String(result.escapedDescendant ?? false)}, sweepFailure=${String(result.sweepFailure ?? "none")}`
  }
  if (requireCompleteCapture && result.outputTruncation?.length) {
    const streams = result.outputTruncation
      .map(({ stream, totalBytes, limitBytes }) => {
        const field = stream === "stdout" ? "maxStdoutBytes" : "maxOutputBytes"
        return `${stream} read ${totalBytes} bytes with a ${limitBytes}-byte budget (${field})`
      })
      .join(", ")
    return `Git output capture is incomplete: ${streams}; raw evidence records the retained bytes and any gap`
  }
  return undefined
}

/** Strictly decode the complete captured stdout; raw stderr remains opaque evidence. */
function readObservation(invocation: GitInvocation): GitObservation {
  const result = invocation.result
  const output = result?.rawOutput?.stdout
  if (result === undefined || output === undefined || output.head.length + output.tail.length !== output.totalBytes) {
    throw new Error("complete raw stdout is required")
  }
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const value: unknown = JSON.parse(decoder.decode(output.head, { stream: true }) + decoder.decode(output.tail))
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 4 ||
    !("version" in value) ||
    value.version !== 1 ||
    !("outcome" in value) ||
    !("message" in value) ||
    typeof value.message !== "string" ||
    value.message.trim() === "" ||
    !("notices" in value) ||
    !Array.isArray(value.notices)
  ) {
    throw new Error("expected exactly version 1, outcome, a nonempty message and notices")
  }
  const outcome = value.outcome
  const exit =
    outcome === "observed"
      ? 0
      : outcome === "changed-during-read"
        ? 3
        : outcome === "unavailable-transport"
          ? 4
          : outcome === "invalid"
            ? 2
            : undefined
  if (exit === undefined || result.exitCode !== exit) {
    throw new Error(`outcome ${String(outcome)} does not match exit ${result.exitCode}`)
  }
  if (outcome !== "observed" && value.notices.length !== 0) throw new Error("non-observed outcome carries notices")
  const notices: ObservationNotice[] = []
  const ids = new Set<string>()
  for (const notice of value.notices as unknown[]) {
    if (
      typeof notice !== "object" ||
      notice === null ||
      Array.isArray(notice) ||
      Object.keys(notice).length !== 2 ||
      !("id" in notice) ||
      typeof notice.id !== "string" ||
      notice.id.trim() === "" ||
      !("text" in notice) ||
      typeof notice.text !== "string" ||
      notice.text.trim() === "" ||
      ids.has(notice.id)
    ) {
      throw new Error("notice requires exactly a unique nonempty id and complete text")
    }
    ids.add(notice.id)
    notices.push({ id: notice.id, text: notice.text })
  }
  return {
    contract: "root-v1",
    version: 1,
    outcome: outcome as Extract<GitObservation, { contract: "root-v1" }>["outcome"],
    message: value.message,
    notices,
  }
}

/** The one incremental parser owns early readiness and final frame validation.
 * Raw control bytes remain with Process; this only retains the current line. */
class GitProtocol {
  readonly token = randomUUID()
  readonly greeting = new TextEncoder().encode(`${JSON.stringify({ version: 1, token: this.token })}\n`)
  readonly decoder = new TextDecoder("utf-8", { fatal: true })
  ready = false
  refusal: GitRefusal | undefined
  failure: string | undefined
  pending = ""
  received = 0
  deadline: ReturnType<typeof setTimeout> | undefined
  readonly port: NonNullable<ProcessRequest["extraStdio"]>

  constructor(readonly abort: AbortController) {
    this.port = { input: this.greeting, maxBytes: GIT_CONTROL_BYTES, onData: (chunk) => this.read(chunk) }
  }

  get value(): NonNullable<GitInvocation["protocol"]> {
    return { token: this.token, ready: this.ready, ...(this.refusal === undefined ? {} : { refusal: this.refusal }) }
  }

  start(): void {
    this.deadline = setTimeout(
      () => this.fail(`missing ready after ${GIT_READINESS_MS} ms; mutation effects are unknown`),
      GIT_READINESS_MS,
    )
  }

  clearDeadline(): void {
    clearTimeout(this.deadline)
    this.deadline = undefined
  }

  fail(message: string): void {
    this.failure ??= `Git protocol: ${message}`
    this.clearDeadline()
    this.abort.abort()
  }

  read(chunk: Uint8Array): void {
    if (this.failure !== undefined) return
    this.received += chunk.byteLength
    if (this.received > GIT_CONTROL_BYTES) {
      this.fail(`control exceeded ${GIT_CONTROL_BYTES} bytes`)
      return
    }
    try {
      this.pending += this.decoder.decode(chunk, { stream: true })
      let end: number
      while ((end = this.pending.indexOf("\n")) >= 0) {
        const line = this.pending.slice(0, end)
        this.pending = this.pending.slice(end + 1)
        this.frame(JSON.parse(line))
      }
    } catch (error) {
      this.fail(`invalid UTF-8/JSON frame: ${String(error)}`)
    }
  }

  frame(row: unknown): void {
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error("expected frame fields")
    if (!("version" in row) || row.version !== 1 || !("token" in row) || row.token !== this.token) {
      throw new Error("version/token mismatch")
    }
    if ("ready" in row) {
      if (Object.keys(row).length !== 3 || row.ready !== true) throw new Error("invalid ready fields")
      if (this.ready) throw new Error("duplicate ready")
      this.ready = true
      this.clearDeadline()
      return
    }
    if (!this.ready) throw new Error("refusal before ready")
    if (this.refusal !== undefined) throw new Error("duplicate refusal")
    if (
      !("refusal" in row) ||
      (row.refusal !== "waiting" && row.refusal !== "rejected" && row.refusal !== "unjudged")
    ) {
      throw new Error("unknown refusal")
    }
    if (Object.keys(row).length !== 4 || !("message" in row) || typeof row.message !== "string") {
      throw new Error("invalid refusal fields")
    }
    this.refusal = { kind: row.refusal, message: row.message }
  }

  finish(result: ProcessResult): string | undefined {
    this.clearDeadline()
    if (this.failure !== undefined) return this.failure
    try {
      this.pending += this.decoder.decode()
    } catch (error) {
      return `Git protocol: incomplete UTF-8: ${String(error)}`
    }
    if (this.pending !== "") return "Git protocol: incomplete frame"
    if (!this.ready) return "Git protocol: missing ready; mutation effects are unknown"
    const port = result.extraStdio
    if (
      port === undefined ||
      port.failure !== undefined ||
      !port.eof ||
      port.inputBytesWritten !== this.greeting.length ||
      port.bytes.length !== port.totalBytes
    ) {
      return `Git protocol: control stream did not settle completely: ${port?.failure ?? "missing endpoint, EOF, greeting bytes or complete capture"}`
    }
    const incomplete = incompleteGitResult(result)
    if (incomplete !== undefined) return incomplete
    if (this.refusal !== undefined && result.exitCode === 0) return "Git protocol: refusal with exit 0"
    return undefined
  }
}

/**
 * The variables git honours ahead of `cwd` when choosing a repository: git's
 * repository-local variables (removely's one list, hh 26003) plus the discovery
 * and namespace variables that also route a read. A `git yrd` subcommand
 * inherits them from git itself; a caller's shell may carry them by accident.
 * Everything else passes: a user's `GIT_SSH_COMMAND`, a test's `GIT_CONFIG_*`.
 */
const ROUTING_VARIABLES = new Set<string>([
  ...GIT_REPOSITORY_LOCAL_ENV_VARS,
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
])

/**
 * `git clone` arguments for a store the queue owns. Git's own clean-up may pack there, but it never deletes an object:
 * without this setting it drops what no ref names after two weeks, and check trees borrow from these stores.
 */
export const CLONE_KEEPS_OBJECTS = ["--config", "gc.pruneExpire=never"] as const

/**
 * The caller's environment without its routing variables, plus the queue's own
 * git configuration and its own author and committer identity.
 *
 * Every commit the queue makes is authored and committed by `yrd@<host>`, so
 * `git log --format=%an` and `%cn` both tell the queue's merges from a person's
 * without reading a single one of its refs. The author used to be left to the
 * ambient identity; under the host unit that was `ahpd-codex-trial-services`,
 * which named the process-compose unit rather than the writer of the commit.
 * The submitting seat stays recorded in the merge commit's `Submitter:` trailer.
 */
export function gitEnvironment(
  source: NodeJS.ProcessEnv,
  objects?: GitInvocationOptions["objects"],
  author?: GitInvocationOptions["author"],
): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(gitTransportEnvironment(source)).filter(
      ([key, value]) => value !== undefined && !ROUTING_VARIABLES.has(key),
    ),
  )
  const declared = Number(env.GIT_CONFIG_COUNT ?? "0")
  const count = Number.isInteger(declared) && declared >= 0 ? declared : 0
  // yrd names its own commits, unless a caller passes the identity it deliberately authors as. Inferring
  // "chosen" by comparing with process.env was implicit and fragile: a caller naming the ambient identity
  // silently got yrd, and a launcher passing a copied env with an unrelated GIT_AUTHOR silently named the
  // commit after the launcher — the D14 leak by another route (@cto 0b3f0f06).
  const chosenName = author === undefined ? "yrd" : author.name
  const chosenEmail = author === undefined ? `yrd@${hostname()}` : author.email
  const composed: NodeJS.ProcessEnv = {
    ...env,
    GIT_AUTHOR_EMAIL: chosenEmail,
    GIT_AUTHOR_NAME: chosenName,
    GIT_COMMITTER_EMAIL: chosenEmail,
    GIT_COMMITTER_NAME: chosenName,
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: "fetch.recurseSubmodules",
    [`GIT_CONFIG_VALUE_${count}`]: "no",
    [`GIT_CONFIG_KEY_${count + 1}`]: "push.recurseSubmodules",
    [`GIT_CONFIG_VALUE_${count + 1}`]: "no",
  }
  return applyGitObjectContext(composed, objects)
}

/** Attach the current call's trace label at the spawn boundary, never at runner or store creation. */
function seamEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const seam = remoteSeam()
  return seam !== undefined && base.GIT_TRACE2_ENV_VARS?.split(",").includes("YRD_SEAM")
    ? { ...base, YRD_SEAM: seam }
    : base
}

/** The one configured Gitomic backend for every legacy queue ref operation. */
export function createLegacyBackend(
  gitExecutable = "git",
  source: NodeJS.ProcessEnv = globalThis.process.env,
  objects?: GitInvocationOptions["objects"],
  options: Pick<GitInvocationOptions, "onReadRetry" | "signal" | "reportGitAuthCure"> = {},
): GitomicBackend {
  const baseEnv = gitEnvironment(source, objects)
  const makeReader = (env: NodeJS.ProcessEnv, remoteTimeoutMs = GIT_REMOTE_CALL_MS) => {
    const backend = createShellBackend({
      baseEnv: env,
      gitExecutable,
      remoteTimeoutMs,
    })
    const { fetchRefs, fetchedTip, listRefs, fetchRemote, compareAndSwapRemote, publish } = backend
    if (
      fetchRefs === undefined ||
      fetchedTip === undefined ||
      listRefs === undefined ||
      fetchRemote === undefined ||
      compareAndSwapRemote === undefined ||
      publish === undefined
    ) {
      throw new Error("yrd: the selected Gitomic shell backend lacks a required remote operation")
    }
    const preflightRemoteOperation =
      <Args extends readonly unknown[], Result>(
        verb: "fetch" | "ls-remote" | "push",
        operation: (repo: string, ...args: Args) => Promise<Result>,
        isRemote: (...args: NoInfer<Args>) => boolean = () => true,
      ) =>
      async (repo: string, ...args: Args): Promise<Result> => {
        if (isRemote(...args)) {
          // Gitomic owns its spawn; its typed remote entry uses the same per-call
          // parser/check as native Process calls, including every retry.
          await preflightGitRequest(
            { argv: [gitExecutable, verb], cwd: repo, env },
            { cwd: repo, env, executable: gitExecutable, reportGitAuthCure: options.reportGitAuthCure },
          )
        }
        return operation(repo, ...args)
      }
    return {
      backend,
      fetchRefs: preflightRemoteOperation("fetch", fetchRefs.bind(backend)),
      fetchedTip: fetchedTip.bind(backend),
      listRefs: preflightRemoteOperation(
        "ls-remote",
        listRefs.bind(backend),
        (_prefix, remote?: string) => remote !== undefined,
      ),
      fetchRemote: preflightRemoteOperation("fetch", fetchRemote.bind(backend)),
      compareAndSwapRemote: preflightRemoteOperation("push", compareAndSwapRemote.bind(backend)),
      publish: preflightRemoteOperation(
        "push",
        publish.bind(backend),
        (_updates, remote?: string) => remote !== undefined,
      ),
    }
  }
  const first = makeReader(baseEnv)
  const readerForCall = () => {
    const env = seamEnvironment(baseEnv)
    return { env, reader: env === baseEnv ? first : makeReader(env) }
  }
  const pushAgainIfNothingMoved = async <T>(repo: string, remote: string, push: () => Promise<T>): Promise<T> => {
    try {
      return await push()
    } catch (error) {
      if (!(error instanceof RemoteWriteOutcomeUnknown) || options.signal?.aborted === true) throw error
      const { reader } = readerForCall()
      const readLeasedRefs = async () => {
        const standing: { ref: string; expect: string | null; now: string | null }[] = []
        for (const { ref, expect } of error.updates) {
          standing.push({ ref, expect, now: (await reader.listRefs(repo, ref, remote)).get(ref) ?? null })
        }
        return standing
      }
      const maybeOurs = async () => {
        const now = await readLeasedRefs().then(
          (refs) => refs.map((row) => `${row.ref} ${String(row.now)}`).join("; "),
          (readError: unknown) => `unreadable (${String(readError)})`,
        )
        return `the first push may have landed after the read; refs now at ${now}`
      }
      let standing: Awaited<ReturnType<typeof readLeasedRefs>>
      try {
        standing = await readLeasedRefs()
      } catch (readError) {
        console.error(`yrd: the leased refs at ${remote} could not be read after the push died: ${String(readError)}`)
        throw error
      }
      if (standing.some(({ expect, now }) => now !== expect)) throw error
      console.error(`yrd: git push ${remote} in ${repo}: ${error.message}; nothing moved, retry 2/2`)
      let second: T
      try {
        second = await push()
      } catch (secondError) {
        if (secondError instanceof Error) secondError.message += `; ${await maybeOurs()}`
        throw secondError
      }
      if (typeof second === "object" && second !== null && "landed" in second && second.landed === false) {
        console.error(`yrd: git push ${remote} in ${repo}: lease lost on retry 2/2; ${await maybeOurs()}`)
      }
      return second
    }
  }
  return {
    ...first.backend,
    fetchRefs: (repo, refs, remote, fetchOptions) => {
      const env = seamEnvironment(baseEnv)
      return retryLegacyPublickeyRead(
        "fetch",
        repo,
        remote,
        refs,
        env,
        () => makeReader(env, GIT_FIRST_READ_MS).fetchRefs(repo, refs, remote, fetchOptions),
        (env) => makeReader(env).fetchRefs(repo, refs, remote, fetchOptions),
        options,
      )
    },
    listRefs: (repo, prefix, remote) => {
      if (remote === undefined) return first.listRefs(repo, prefix)
      const env = seamEnvironment(baseEnv)
      return retryLegacyPublickeyRead(
        "ls-remote",
        repo,
        remote,
        prefix,
        env,
        () => makeReader(env, GIT_FIRST_READ_MS).listRefs(repo, prefix, remote),
        (env) => makeReader(env).listRefs(repo, prefix, remote),
        options,
      )
    },
    // `fetchedTip` runs a `rev-parse` of its own, so it takes the same per-call seam label the other
    // remote operations do: a round that attributes processes by seam must see it.
    fetchedTip: (repo, ref, remote) => readerForCall().reader.fetchedTip(repo, ref, remote),
    fetchRemote: (repo, ref, remote) => readerForCall().reader.fetchRemote(repo, ref, remote),
    compareAndSwapRemote: (repo, ref, next, expected, remote) =>
      pushAgainIfNothingMoved(repo, remote, () =>
        readerForCall().reader.compareAndSwapRemote(repo, ref, next, expected, remote),
      ),
    publish: (repo, updates, remote) =>
      remote === undefined
        ? first.publish(repo, updates)
        : pushAgainIfNothingMoved(repo, remote, () => readerForCall().reader.publish(repo, updates, remote)),
  }
}

async function retryLegacyPublickeyRead<T>(
  verb: "fetch" | "ls-remote",
  repo: string,
  remote: string,
  refs: string | readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  read: () => Promise<T>,
  retry: (env: NodeJS.ProcessEnv) => Promise<T>,
  options: Pick<GitInvocationOptions, "onReadRetry" | "signal">,
): Promise<T> {
  try {
    return await read()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const sshDropped = isLegacySshSessionDrop(error, verb)
    let retryEnv = baseEnv
    let retryMessage: string
    if (sshDropped || isLegacyHttp2Reset(error, verb) || error instanceof GitTimeout) {
      const cause = sshDropped ? "SSH session dropped" : message
      retryMessage =
        `yrd: git ${verb} ${remote} ${JSON.stringify(refs)} in ${repo}: ${cause}; ` +
        `retry 2/2 after ${String(PUBLICKEY_BACKOFF_MS)}ms`
    } else {
      if (!isLegacyPublickeyRefusal(error, verb)) {
        if (error instanceof Error && REFUSED_TRANSPORT.test(message)) {
          error.message += `\nrefused: git ${verb} ${publicText(remote)} ${JSON.stringify(refs)} in ${repo}`
        }
        throw error
      }
      let verbose: ReturnType<typeof verboseSshRetryEnvironment>
      try {
        const config = baseEnv.GIT_SSH_COMMAND === undefined ? await readCoreSshCommand(repo, baseEnv) : undefined
        verbose = verboseSshRetryEnvironment(baseEnv, config)
      } catch (configError) {
        console.error(
          `yrd: git ${verb} ${remote} ${JSON.stringify(refs)} in ${repo}: ${error.message}; ` +
            `SSH retry skipped: ${String(configError)}`,
        )
        throw error
      }
      retryEnv = verbose.env
      retryMessage =
        `yrd: git ${verb} ${remote} ${JSON.stringify(refs)} in ${repo}: ${error.message}; ` +
        `retry 2/2 after ${String(PUBLICKEY_BACKOFF_MS)}ms with ${verbose.command}`
    }
    await delay(PUBLICKEY_BACKOFF_MS)
    options.signal?.throwIfAborted()
    options.onReadRetry?.({ verb, repo, remote, refs, attempt: 2, attempts: 2, cause: message })
    console.error(retryMessage)
    try {
      return await retry(retryEnv)
    } catch (retryError) {
      if (
        retryError instanceof Error &&
        !(retryError instanceof GitSignaled) &&
        retryError !== options.signal?.reason
      ) {
        retryError.message += "\nRetried: 1"
      }
      throw retryError
    }
  }
}

function isLegacySshSessionDrop(error: unknown, verb: "fetch" | "ls-remote"): error is Error {
  if (!(error instanceof Error)) return false
  const prefix = `git ${verb} failed (128): `
  return error.message.startsWith(prefix) && isSshSessionDrop({ code: 128, stderr: error.message.slice(prefix.length) })
}

function isLegacyHttp2Reset(error: unknown, verb: "fetch" | "ls-remote"): error is Error {
  if (!(error instanceof Error)) return false
  const prefix = `git ${verb} failed (128): `
  if (!error.message.startsWith(prefix)) return false
  return /^error: RPC failed; curl 92 HTTP\/2 stream \d+ reset by server \(error 0x[\da-f]+ CANCEL\)(?:\r?\n|$)/u.test(
    error.message.slice(prefix.length),
  )
}

function isLegacyPublickeyRefusal(error: unknown, verb: "fetch" | "ls-remote"): error is Error {
  if (!(error instanceof Error)) return false
  const prefix = `git ${verb} failed (128): `
  return (
    error.message.startsWith(prefix) &&
    isExactPublickeyRefusal({ code: 128, stderr: error.message.slice(prefix.length) })
  )
}

/** The configured event store; every event opener receives this backend. */
/**
 * The event store at the composition root. The backend defaults to the
 * selected executable's; a caller that already holds one (the memory backend
 * the drop API runs on, or a counting test's) passes it here.
 */
export function createEventStore(
  repo: string,
  remote: string,
  selection: GitSelection,
  backend: GitomicBackend = createLegacyBackend(selection.executable),
) {
  return { repo, remote, selection, backend }
}

/** Use the executable that handled this runner's immediately preceding call. */
export function selectionFor(git: Git): GitSelection {
  const selection = (git as Partial<GitRunner>).selection
  if (selection === undefined) throw new TypeError("Gitomic needs a Yrd Git runner with a resolved selection")
  return selection
}

/** Require the execution context rather than rebuilding a caller's missing context from ambient state. */
export function runnerFor(git: Git): GitRunner {
  selectionFor(git)
  const runner = git as Partial<GitRunner>
  if (typeof runner.at !== "function" || runner.backend === undefined) {
    throw new TypeError(
      "yrd: submit execution requires GitRunner.at and its backend; construct the selected runner with gitIn instead of forwarding a bare Git callback",
    )
  }
  return git as GitRunner
}

export function executableFor(git: Git): string {
  return selectionFor(git).executable
}

/** Git's words where a seat's own Git may not reach GitHub: its address is rewritten to a helper that doesn't exist. */
export const REFUSED_TRANSPORT =
  /(?:transport 'github-refused-use-yrd-or-hallo-app' not allowed|remote helper 'github-refused-use-yrd-or-hallo-app' aborted session)/u

export class GitExit extends Error {
  constructor(
    readonly args: readonly string[],
    readonly cwd: string,
    readonly exitCode: number,
    /** What git itself said: its stderr, or its stdout when stderr was empty. */
    readonly detail: string,
    readonly evidence?: GitInvocation,
  ) {
    super(`git ${args.join(" ")} in ${cwd} exited ${exitCode}: ${detail}`)
    this.name = "GitExit"
  }
}

export type GitSuperRefusal = Readonly<{ code?: string; phase?: string; message?: string; remedy?: string }>

/**
 * Why git-super refused, in its own words. With --json it prints its result on stdout, while stderr carries progress and
 * proofs; a {@link GitExit}'s text keeps stdout only where stderr is empty, so one line about a wait hides the reason
 * (#40777, #47804). `unread` says what stood on stdout instead of such a result; undefined where nothing did.
 */
export function gitSuperRefusal(error: unknown): GitSuperRefusal | Readonly<{ unread: string }> | undefined {
  const evidence =
    typeof error === "object" && error !== null && "evidence" in error
      ? (error as { evidence?: { result?: { stdout?: unknown } } }).evidence
      : undefined
  const stdout = evidence?.result?.stdout
  if (typeof stdout !== "string" || stdout.trim() === "") return undefined
  const shown = stdout.trim().slice(0, 400)
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { unread: `git super printed no JSON result on stdout: ${shown}` }
  }
  const detail =
    typeof parsed === "object" && parsed !== null && "detail" in parsed
      ? (parsed as { detail: unknown }).detail
      : undefined
  if (typeof detail !== "object" || detail === null) {
    return { unread: `git super's result names no detail: ${shown}` }
  }
  const said = Object.entries(detail).filter(([, value]) => typeof value === "string" && value !== "")
  return Object.fromEntries(said) as GitSuperRefusal
}

/**
 * Keep git-super's store on Yrd's selected Git process and its failure evidence.
 *
 * The store asks about the reference checkout AND about each worktree it is
 * materializing, so the seam answers for every root named in `also` and runs
 * each request in the cwd that request named (`at`). A seam that answered only
 * for the reference - or ran every request there - refused the pooled cwd and
 * made every warm borrow a silent fresh materialization (#28503, @dev/4
 * 2026-10-10). A cwd outside the named roots is ground this run does not own
 * and still throws rather than being answered from the wrong checkout - with
 * one exception the removal found (28665): the reference repository's own git
 * dir, which the store names for `worktree remove`/`worktree list` and which
 * for a linked worktree (every yrd environment) is not beneath the reference.
 */
export function seamProcess(
  git: Git,
  repo: string,
  options: Readonly<{ also?: readonly string[]; at?: (cwd: string) => Git | Promise<Git> }> = {},
): GitProcess {
  const roots = [resolve(repo), ...(options.also ?? []).map((other) => resolve(other))]
  // A root owns everything beneath it: a worktree's submodules are worktrees of
  // their own under it, and materializing reads the reference checkout's own
  // submodule copies. A path outside every root is still refused.
  const owns = (asked: string): boolean => roots.some((root) => asked === root || asked.startsWith(root + sep))
  // The store's own removal and registration reads name the repository's COMMON dir, not the reference.
  // For a linked worktree - which every yrd environment is - that dir sits outside the reference's root
  // (the reference's `.git` is a file there, not the store). Those requests carry the repository in
  // their args, so the reference runner answers them and they run in the reference checkout: the same
  // repository. Derived from the reference itself, once, and only after a request has already fallen
  // outside every named root.
  let commonDir: string | undefined
  let commonDirCause: string | undefined
  let commonDirRead = false
  const ownedByTheRepository = async (asked: string): Promise<boolean> => {
    if (!commonDirRead) {
      commonDirRead = true
      try {
        commonDir = resolve((await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim())
      } catch (error) {
        // Kept, never swallowed: a refusal that could not read the common dir says why (28665).
        commonDirCause = error instanceof Error ? error.message : String(error)
      }
    }
    // EXACTLY the common dir, never a path beneath it: submodule git dirs live under `.git/modules/<name>`,
    // and those are OTHER repositories - a request for one of them, run in the reference checkout, can
    // reach the wrong repository. A root owning everything beneath it is true of checkouts, not git dirs.
    return asked === commonDir
  }
  // #42261: a named root's OWN git dir. For a linked worktree - every yrd environment and every check tree -
  // it is `<common>/worktrees/<name>`, outside every root, and its `modules/` holds that tree's own submodule
  // stores, which git-super's removal reads to prove custody and then destroys with the tree. Those stores
  // belong to the root, so they are answered - but in the STORE (the cwd the request names, through `at`),
  // never in the reference checkout, so the common-dir rule above still holds for every other repository.
  // Read once per root, and only after a request has fallen outside every root and the common dir.
  const rootGitDirs = new Map<string, Promise<string | undefined>>()
  const gitDirCauses: string[] = []
  const ownStoreOf = async (asked: string): Promise<string | undefined> => {
    for (const root of roots) {
      let read = rootGitDirs.get(root)
      if (read === undefined) {
        read = (async () => {
          try {
            const runner = root === resolve(repo) ? git : await options.at?.(root)
            if (runner === undefined) return undefined
            return resolve((await runner(["rev-parse", "--absolute-git-dir"])).trim())
          } catch (error) {
            // Kept, never swallowed: a refusal that could not read a root's git dir says why.
            gitDirCauses.push(`${root}: ${error instanceof Error ? error.message : String(error)}`)
            // silent-fallback-allow: an unread git dir owns no store, so the request is refused, and that refusal names this cause under "unread:".
            return undefined
          }
        })()
        rootGitDirs.set(root, read)
      }
      const gitDir = await read
      // A MAIN checkout's git dir IS the common dir, whose `modules/` holds the stores every worktree shares:
      // those are never one root's own, so such a root owns no store here (@dev/22 88fd7022, @cto 0538c332).
      // An unread common dir cannot tell the two apart, so it owns none either; the refusal names that cause.
      if (gitDir === undefined || commonDir === undefined || gitDir === commonDir) continue
      if (asked.startsWith(join(gitDir, "modules") + sep)) return root
    }
    return undefined
  }
  return {
    async run(request) {
      const asked = resolve(request.repo)
      const named = owns(asked)
      const byRepository = !named && (await ownedByTheRepository(asked))
      const ownStore = named || byRepository ? undefined : await ownStoreOf(asked)
      if (!named && !byRepository && ownStore === undefined) {
        const unread = [...(commonDirCause === undefined ? [] : [commonDirCause]), ...gitDirCauses]
        throw new Error(
          `git-super's worktree store asked Git about ${request.repo}; its seam answers for ${roots.join(", ")} only, the module stores under their own git dirs, or the reference repository's own git dir${unread.length === 0 ? "" : ` (unread: ${unread.join("; ")})`}`,
        )
      }
      // `at` may answer asynchronously: a caller that has to resolve a Git selection for the other
      // root first (removal asks about the TREE, 28665) resolves it only when the store asks, so a
      // stubbed store still makes no Git calls. A root's own module store runs in that store (#42261).
      const bound =
        asked === resolve(repo) || (!named && ownStore === undefined) ? git : await options.at?.(request.repo)
      if (bound === undefined) {
        throw new Error(
          `git-super's worktree store asked Git about ${request.repo}, which this seam was given no Git runner for`,
        )
      }
      try {
        return { code: 0, stderr: "", stdout: await bound(request.args, request.stdin) }
      } catch (error) {
        const evidence = error instanceof GitExit ? error.evidence : undefined
        const answered = evidence?.result
        if (answered === undefined || evidence?.failure !== undefined || evidence?.protocol?.refusal !== undefined) {
          throw error
        }
        return { code: answered.exitCode, stderr: answered.stderr, stdout: answered.stdout }
      }
    },
  }
}

/**
 * The object a name resolves to, or undefined when absent. A ref is peeled to
 * its commit; a `rev:path` names a blob already and git refuses a peel on it,
 * so it is asked for as written.
 */
export async function refAt(
  git: Git,
  ref: string,
  kind: "commit" | "blob" | "tree" = "commit",
): Promise<string | undefined> {
  try {
    const name = kind === "commit" ? `${ref}^{commit}` : ref
    const out = (await git(["rev-parse", "--verify", "--quiet", name])).trim()
    if (out === "") throw new Error(`git rev-parse --verify --quiet ${name} succeeded with empty output`)
    return out
  } catch (error) {
    const result = error instanceof GitExit ? error.evidence?.result : undefined
    if (isExit(error, 1) && result?.stdout === "" && result.stderr === "") return undefined
    throw error
  }
}

/** The ref this name is a symbolic alias of, or undefined when it holds a commit of its own or doesn't exist. */
export async function aliasAt(git: Git, ref: string): Promise<string | undefined> {
  try {
    return (await git(["symbolic-ref", "--quiet", "--no-recurse", ref])).trim()
  } catch (error) {
    if (isExit(error, 1)) return undefined
    throw error
  }
}

/** Fetch one remote commit through Gitomic's private namespace. */
export async function readRemoteCommit(git: Git, remote: string, ref: string): Promise<string | undefined> {
  const { repo, fetchRefs } = await remoteRefReader(git, remote, ref)
  // It carries no name (29697, @cto R2): this function has thirty-one callers, so a name on this line would label
  // every one of them by construction and a new caller could never show up as unattributed. The round's own
  // probes name themselves where they are called, in event-run.ts.
  return (await fetchRefs(repo, ref, remote)).get(ref)
}

/**
 * Several exact refs in ONE fetch, objects included; an absent ref is left out of the map. One round trip where
 * reading each ref with readRemoteCommit would pay one per ref (28867 B1).
 */
export async function readRemoteCommits(
  git: Git,
  remote: string,
  refs: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const { repo, fetchRefs } = await remoteRefReader(git, remote, refs.join(" "))
  return fetchRefs(repo, [...refs], remote, { absent: "omit" })
}

/** The repository store and the backend fetch every remote ref read here goes through. */
async function remoteRefReader(git: Git, remote: string, what: string) {
  const repo = (await git(["rev-parse", "--absolute-git-dir"])).trim()
  if (repo === "") throw new Error(`cannot read ${remote} ${what}: git returned an empty repository store`)
  const backend = runnerFor(git).backend
  const fetchRefs = backend.fetchRefs?.bind(backend)
  if (fetchRefs === undefined) throw new Error("Gitomic backend lacks fetchRefs")
  return { repo, fetchRefs }
}

/**
 * Whether `sha` is an ancestor of `of`. A "no" from a shallow clone is refused, never returned (39361): `.git/shallow`
 * hides every commit past its boundary, so on 2026-11-28 a `git fetch --depth=1` in /hh/hightea made merged commits
 * read as unmerged in all its worktrees. A "yes" found inside the boundary stays true, so only the negative is checked.
 */
export async function isAncestor(git: Git, sha: string, of: string): Promise<boolean> {
  try {
    await git(["merge-base", "--is-ancestor", sha, of])
    return true
  } catch (error) {
    if (!isExit(error, 1)) throw error
  }
  if ((await git(["rev-parse", "--is-shallow-repository"])).trim() === "true") {
    throw new Error(
      `yrd: this repository is a shallow clone, so it cannot answer whether ${sha} is an ancestor of ${of} ` +
        "(history past .git/shallow is hidden). Run 'git fetch --unshallow origin' in it; never pass --depth to a " +
        "fetch in a shared clone.",
    )
  }
  return false
}

const EXACT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

/**
 * Git's standard merge of two commits, written as a tree without touching an index or worktree: the tree oid, or
 * `conflict`. The one reading of `merge-tree --write-tree` here (34744, @dev/12 REVISE 61e263c5): exit 1 with empty
 * stderr is a content conflict; any other failure, exit 1 with a diagnostic included, rethrows as the Git error it is,
 * and output that is not one exact tree oid throws.
 */
export async function mergeTreeWrite(
  git: Git,
  first: string,
  second: string,
): Promise<{ readonly kind: "tree"; readonly tree: string } | { readonly kind: "conflict" }> {
  let tree: string
  try {
    // Git 2.55 alternate-backed split graphs can invent gitlink conflicts; match GitSuper's prospectiveTree (a9aabea).
    tree = (
      await git(["-c", "core.commitGraph=false", "merge-tree", "--write-tree", "--no-messages", first, second])
    ).trim()
  } catch (error) {
    if (isExit(error, 1) && error instanceof GitExit && error.evidence?.result?.stderr === "") {
      return { kind: "conflict" }
    }
    throw error
  }
  if (!EXACT_OID.test(tree)) throw new Error(`merge-tree ${first} ${second} returned no exact tree oid`)
  return { kind: "tree", tree }
}

/** Whether Git's conflict-free merge of an exact tip into main leaves main's tree unchanged. */
export async function mergeChangesNothing(git: Git, main: string, tip: string): Promise<boolean> {
  const merged = await mergeTreeWrite(git, main, tip)
  if (merged.kind === "conflict") return false
  return merged.tree === (await git(["rev-parse", `${main}^{tree}`])).trim()
}

/** One commit a close may discard because retained history rebuilds it. */
export interface ReconstructedCommit {
  readonly sha: string
  readonly subject: string
}

/** Whether every commit a tip holds beyond one main oid is a merge Git's standard merge rebuilds exactly. */
export type Reconstruction =
  | { readonly kind: "reconstructible"; readonly commits: readonly ReconstructedCommit[] }
  | { readonly kind: "refused"; readonly reason: string }

/**
 * 34744 (@cto fa2ab09a, /hh/var/@cto/do-20261114T1623/34744-sync-merge-scope-1907.md): a tip that is not an
 * ancestor of main still loses nothing when every commit it holds beyond `mainOid` is a two-parent merge whose
 * recorded tree is exactly what Git's standard merge of those two parents writes. Such a commit is reconstructible
 * from retained history; that is not the same as being content equal to main.
 *
 * `rev-list <tip> --not <mainOid>` is the complete unique set, not the tip or its first-parent line: a parent outside
 * that listing is, by the listing itself, reachable from `mainOid`, and every parent inside it is checked here. The
 * caller captures `mainOid` once, so every read judges against one baseline.
 *
 * A non-merge or octopus member, a replay that conflicts or writes a different tree, a configured merge driver
 * (its output is not the standard merge), or any failed Git read refuses with its reason. A failure is never empty
 * evidence. A built-in driver a `.gitattributes` file selects (`merge=union`, `merge=binary`) is part of Git's own
 * merge and deterministic, so a replay that writes the recorded tree under it is still an exact rebuild.
 */
export async function reconstructibleFromMain(git: Git, tip: string, mainOid: string): Promise<Reconstruction> {
  const refused = (reason: string): Reconstruction => ({ kind: "refused", reason })
  const short = (sha: string) => sha.slice(0, 12)
  let listing: string
  try {
    listing = (await git(["rev-list", "--parents", tip, "--not", mainOid])).trim()
  } catch (error) {
    return refused(`git rev-list ${short(tip)} --not ${short(mainOid)} failed: ${(error as Error).message}`)
  }
  if (listing === "") return { kind: "reconstructible", commits: [] }
  let drivers: string
  try {
    drivers = (await git(["config", "--get-regexp", "^merge\\..*\\.driver$"])).trim()
  } catch (error) {
    if (!isExit(error, 1)) return refused(`git config --get-regexp merge drivers failed: ${(error as Error).message}`)
    drivers = ""
  }
  if (drivers !== "") {
    return refused(`a merge driver is configured (${drivers.split("\n")[0]}), so a replay is not Git's standard merge`)
  }
  const commits: ReconstructedCommit[] = []
  for (const line of listing.split("\n")) {
    const [sha, ...parents] = line.trim().split(" ")
    if (sha === undefined || !EXACT_OID.test(sha)) return refused(`git rev-list printed no commit oid: ${line}`)
    const [first, second] = parents
    if (parents.length !== 2 || first === undefined || second === undefined) {
      return refused(`${short(sha)} has ${parents.length} parent(s); only a two-parent merge can be replayed`)
    }
    try {
      const root = (await git(["rev-parse", "--show-toplevel"])).trim()
      const intent = await readFrozenPushIntent(seamProcess(git, root), root, sha)
      if (intent !== undefined) {
        const difference = await replayFrozenMerge(git, root, sha, first, second, intent)
        if (difference !== undefined) return refused(`merge ${short(sha)} does not replay: ${difference}`)
        commits.push({ sha, subject: (await git(["log", "-1", "--format=%s", sha])).trim() })
        continue
      }
    } catch (error) {
      return refused(`replaying merge ${short(sha)} failed: ${(error as Error).message}`)
    }
    let replay: Awaited<ReturnType<typeof mergeTreeWrite>>
    try {
      replay = await mergeTreeWrite(git, first, second)
    } catch (error) {
      return refused(`git merge-tree ${short(first)} ${short(second)} failed: ${(error as Error).message}`)
    }
    if (replay.kind === "conflict") return refused(`merge ${short(sha)} does not replay: its parents conflict`)
    const replayed = replay.tree
    let recorded: string
    let subject: string
    try {
      recorded = (await git(["rev-parse", `${sha}^{tree}`])).trim()
      subject = (await git(["log", "-1", "--format=%s", sha])).trim()
    } catch (error) {
      return refused(`reading merge ${short(sha)} failed: ${(error as Error).message}`)
    }
    if (recorded !== replayed) {
      return refused(
        `merge ${short(sha)} records tree ${short(recorded)}, but the standard merge of its parents writes ${short(replayed)}`,
      )
    }
    commits.push({ sha, subject })
  }
  return { kind: "reconstructible", commits }
}

/** GitSuper owns composition and recursive comparison; this proof owns only disposable custody. */
async function replayFrozenMerge(
  git: Git,
  root: string,
  source: string,
  first: string,
  second: string,
  intent: FrozenPushIntent,
): Promise<string | undefined> {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "yrd-replay-"))
  try {
    const destination = join(scratch, "checkout")
    await using process = createProcess({ cwd: root })
    const runner = runnerFor(git)
    const incoming = await replayComparison(runner.at(root), first, second)
    const inputs = [
      { path: "", oid: source },
      { path: "", oid: second },
      ...intent.children.flatMap((child) => [
        { path: child.path, oid: child.pin },
        ...(child.publication === undefined
          ? []
          : [
              { path: child.path, oid: child.publication.source },
              ...(child.publication.expectedDestination.state !== "oid"
                ? []
                : [{ path: child.path, oid: child.publication.expectedDestination.oid }]),
            ]),
      ]),
      ...incoming.consultedRepositories.flatMap(({ path, to }) =>
        path === "." || to === undefined ? [] : [{ path, oid: to }],
      ),
    ]
    const projected = await projectPrivateGitWorktree({
      sourceCheckout: root,
      commit: first,
      branch: "replay",
      destination,
      pinInputs: false,
      inputs,
      git: adaptProcessGit(process),
    })
    if (projected.state !== "updated" || projected.projection === undefined) {
      throw new Error(projected.detail?.message ?? "private replay projection returned no checkout")
    }
    if (projected.verifyInputs === undefined) throw new Error("private replay projection returned no input recheck")
    for (const repository of projected.projection.repositories) {
      if (intent.excluded?.some(({ path }) => repository.path === path || repository.path.startsWith(`${path}/`))) {
        continue
      }
      const remote =
        repository.path === ""
          ? intent.rootRemote
          : intent.children.find((child) => child.path === repository.path)?.remote
      if (remote === undefined) throw new Error(`replay-input-missing ${repository.path} frozen remote`)
      const at = runner.at(repository.checkout)
      await at(["remote", "add", "origin", remote])
      await at(["config", "user.name", "Yrd reconstruction"])
      await at(["config", "user.email", "yrd@localhost"])
    }
    const at = runner.at(destination)
    const replay: unknown = JSON.parse(
      await at(["super", "--json", "--repo", destination, "merge", second, "--replay-of", source]),
    )
    if (
      typeof replay !== "object" ||
      replay === null ||
      !("state" in replay) ||
      replay.state !== "unchanged" ||
      !("partial" in replay) ||
      replay.partial !== false ||
      !("replay" in replay) ||
      typeof replay.replay !== "object" ||
      replay.replay === null ||
      !("source" in replay.replay) ||
      replay.replay.source !== source ||
      !("tree" in replay.replay) ||
      typeof replay.replay.tree !== "string" ||
      !EXACT_OID.test(replay.replay.tree)
    ) {
      throw new Error("git-super replay returned incomplete or mismatched proof")
    }
    const difference = await replayComparison(at, source, replay.replay.tree)
    await projected.verifyInputs()
    return difference.paths.length === 0 ? undefined : `first differing path ${difference.paths[0]}`
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** One complete, read-only recursive diff for an exact pair of root objects. */
export async function readCompleteGitSuperDiff(git: Git, from: string, to: string) {
  // Diff's normal missing-object repair is disabled here: this proof uses local objects only.
  const difference: unknown = JSON.parse(
    await git([
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.file.allow=never",
      "-c",
      "protocol.https.allow=never",
      "-c",
      "protocol.ssh.allow=never",
      "super",
      "--json",
      "diff",
      from,
      to,
    ]),
  )
  if (
    typeof difference !== "object" ||
    difference === null ||
    !("paths" in difference) ||
    !Array.isArray(difference.paths) ||
    !difference.paths.every((path: unknown) => typeof path === "string") ||
    !("notCompared" in difference) ||
    !Array.isArray(difference.notCompared)
  ) {
    throw new Error("git-super diff returned incomplete replay comparison")
  }
  // One component the comparison could not read is one difference nobody proved, so it still refuses - except
  // for a component this diff itself REMOVED (git-super reports old 160000 to new 000000 as reason "removed").
  // There is nothing left to read there, and refusing made every submodule removal unlandable (#41039: the
  // 40993 terminfo subtree could not pass @gate/yrd-cto-verdict). A removal is a change TO that path, never an
  // absence of one, so the path joins the returned set twice: itself, and with a trailing slash for the globs
  // that address a component's contents (`vendor/x/**` matches `vendor/x/`, not `vendor/x` - measured).
  const removedPaths: string[] = []
  for (const entry of difference.notCompared as readonly unknown[]) {
    const path =
      typeof entry === "object" && entry !== null && "path" in entry && typeof entry.path === "string"
        ? entry.path
        : undefined
    const reason =
      typeof entry === "object" && entry !== null && "reason" in entry && typeof entry.reason === "string"
        ? entry.reason
        : undefined
    if (reason !== "removed" || path === undefined) {
      throw new Error(`replay comparison left an unread component: ${JSON.stringify(entry)}`)
    }
    removedPaths.push(path, `${path}/`)
  }
  if (!("consultedRepositories" in difference) || !Array.isArray(difference.consultedRepositories)) {
    throw new Error("git-super diff returned no compared repository inventory")
  }
  return {
    paths: [...new Set([...(difference.paths as string[]), ...removedPaths])],
    consultedRepositories: difference.consultedRepositories as unknown[],
  }
}

/** The existing recursive diff supplies both incoming pins and the final content comparison. */
async function replayComparison(git: Git, from: string, to: string) {
  const difference = await readCompleteGitSuperDiff(git, from, to)
  const consultedRepositories = difference.consultedRepositories.map((entry: unknown) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("path" in entry) ||
      typeof entry.path !== "string" ||
      (entry.path !== "." && !("to" in entry)) ||
      ("to" in entry && (typeof entry.to !== "string" || !EXACT_OID.test(entry.to)))
    ) {
      throw new Error("git-super diff returned an invalid compared repository")
    }
    return { path: entry.path, ...("to" in entry ? { to: String(entry.to) } : {}) }
  })
  return { paths: difference.paths, consultedRepositories }
}

/**
 * The heads among these the target does not contain, from ONE `rev-list` of
 * them not reachable from it. Empty heads: no git. Exit 1 is not an answer
 * here (ordinary off-target is an empty listing, exit 0); missing or corrupt
 * objects rethrow, same as {@link isAncestor} on 128.
 */
export async function offTheTarget(
  git: Git,
  heads: readonly string[],
  targetSha: string,
): Promise<ReadonlySet<string>> {
  if (heads.length === 0) return new Set()
  const listed = new Set((await git(["rev-list", "--stdin", `^${targetSha}`], `${heads.join("\n")}\n`)).split("\n"))
  return new Set(heads.filter((head) => listed.has(head)))
}

/**
 * One git configuration value as this repository resolves it — every scope git
 * honours, in git's own order — or undefined when nothing sets it. Git spells
 * "no such key" as exit 1, the third of the three answers this file reads.
 *
 * `--default ""` would answer without an exit, but an empty argv string is
 * refused before git sees it (`@yrd/process`), so the exit is read instead.
 */
export async function configValue(git: Git, name: string): Promise<string | undefined> {
  try {
    const out = (await git(["config", "--get", name])).trim()
    return out === "" ? undefined : out
  } catch (error) {
    if (isExit(error, 1)) return undefined
    throw error
  }
}

/** Every `git config --get-regexp` match, NUL-separated "key\nvalue" entries; exit 1 (no match) is undefined. */
export async function configMatches(git: Git, pattern: string): Promise<string | undefined> {
  try {
    const out = await git(["config", "--null", "--get-regexp", pattern])
    return out === "" ? undefined : out
  } catch (error) {
    if (isExit(error, 1)) return undefined
    throw error
  }
}

/** Every best common ancestor; criss-cross histories can have more than one. */
export async function mergeBases(git: Git, left: string, right: string): Promise<readonly string[]> {
  try {
    const out = (await git(["merge-base", "--all", left, right])).trim()
    return out === "" ? [] : out.split("\n")
  } catch (error) {
    if (isExit(error, 1)) return []
    throw error
  }
}

/** One merge base for consumers that need only a history boundary. */
export async function mergeBase(git: Git, left: string, right: string): Promise<string | undefined> {
  return (await mergeBases(git, left, right))[0]
}

function isExit(error: unknown, code: number): boolean {
  return (
    error instanceof GitExit &&
    error.exitCode === code &&
    error.evidence?.failure === undefined &&
    error.evidence?.protocol?.refusal === undefined
  )
}

/** One entry of a two-tree diff, as `git diff-tree -z` prints it. */
export type TreeDiffRow = Readonly<{ path: string; oldMode: string; newMode: string; sha: string }>

/**
 * Every entry of one tree-to-tree diff, read as git prints it with `-z`
 * — `:<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0` per entry,
 * in git's own order. `sha` is the new side's, the zero sha for a path taken
 * out; no blob is hashed here and no tree is checked out.
 */
export async function treeDiffRows(git: Git, from: string, to: string): Promise<readonly TreeDiffRow[]> {
  const fields = (await git(["diff-tree", "-r", "-z", "--no-renames", from, to])).split("\0")
  const rows: TreeDiffRow[] = []
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [colonOldMode, newMode, , newSha] = (fields[at] ?? "").split(" ")
    const oldMode = colonOldMode?.replace(/^:/u, "")
    const path = fields[at + 1]
    if (oldMode === undefined || newMode === undefined || newSha === undefined || path === undefined || path === "") {
      continue
    }
    rows.push({ newMode, oldMode, path, sha: newSha })
  }
  return rows
}

/**
 * The gitlink rows of one tree-to-tree diff, for every path a gitlink stands
 * at on either side: added, moved, or taken out. `sha` is the new side's, the
 * zero sha for a gitlink taken out.
 */
export async function gitlinkRows(git: Git, from: string, to: string): Promise<readonly TreeDiffRow[]> {
  return (await treeDiffRows(git, from, to)).filter((row) => row.oldMode === "160000" || row.newMode === "160000")
}
