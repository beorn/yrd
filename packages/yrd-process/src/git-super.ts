import { createGitLineStream, gitAuthenticationEnvironment } from "git-super/process"
import type { GitProcess, GitProcessResult, GitProcessStreamRequest } from "git-super/process"
import type { OutputTruncation, Process, ProcessRequest } from "./index.ts"

export type GitProcessDefaults = Readonly<{
  executable?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
}>

/** Remove caller-owned Git routing variables before selecting a repository.
 * Git honors these variables ahead of `-C`, so every CLI Git boundary shares
 * this scrubber rather than allowing ambient hook state to change authority. */
export function cleanGitEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(
      ([key, value]) => value !== undefined && (!key.startsWith("GIT_") || key === "GIT_SUPER_AUTH_POLICY"),
    ),
  )
}

/** Yrd's launcher setting selects GitSuper's shared authentication policy. */
export function gitTransportEnvironment(
  source: NodeJS.ProcessEnv,
  helper: string | undefined = source.YRD_GITHUB_CREDENTIAL_HELPER,
): NodeJS.ProcessEnv {
  return gitAuthenticationEnvironment(
    helper === undefined ? source : { ...source, YRD_GITHUB_CREDENTIAL_HELPER: helper },
    helper,
  )
}

function gitEnvironment(source: NodeJS.ProcessEnv, overlay: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env = gitTransportEnvironment(
    {
      ...cleanGitEnvironment(source),
      ...overlay,
      ...((source.YRD_GITHUB_CREDENTIAL_HELPER !== undefined || source.GIT_SUPER_AUTH_POLICY !== undefined) &&
      source.GIT_NO_LAZY_FETCH === "1"
        ? { GIT_NO_LAZY_FETCH: "1" }
        : {}),
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      TZ: "UTC",
    },
    source.YRD_GITHUB_CREDENTIAL_HELPER,
  )
  // GitSuper supplies these for its selected private index/object store and
  // bounded, read-only proofs. They are explicit call context, never ambient
  // repository pointers or credential settings.
  if (source.YRD_GITHUB_CREDENTIAL_HELPER !== undefined || source.GIT_SUPER_AUTH_POLICY !== undefined) {
    for (const key of [
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_NO_REPLACE_OBJECTS",
      "GIT_OPTIONAL_LOCKS",
    ]) {
      if (overlay?.[key] !== undefined) env[key] = overlay[key]
    }
  }
  return env
}

/** Complete index and tree reads used to materialize or retire worktree pins. */
export function gitCaptureOptions(args: readonly string[]): Pick<ProcessRequest, "maxStdoutBytes"> {
  let start = 0
  while (args[start] === "-c" && args[start + 1] !== undefined) start += 2
  const command = args.slice(start)
  const fullIndex = command.length === 3 && command[0] === "ls-files" && command[1] === "--stage" && command[2] === "-z"
  if (fullIndex) return { maxStdoutBytes: 128 * 1024 * 1024 }
  if (command[0] !== "ls-tree" || command[1] !== "-r") return {}
  const output = command[2] === "-t" ? 3 : 2
  if (command[output] !== "-z") return {}
  const headTree = output === 2 && command.length === 4 && command[3] === "HEAD"
  const tree = command[output + 2]
  const fullTree =
    command.length === output + 3 &&
    command[output + 1] === "--full-tree" &&
    (tree === "HEAD" || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree ?? ""))
  return headTree || fullTree ? { maxStdoutBytes: 128 * 1024 * 1024 } : {}
}

/**
 * #41781 (@cto edcbfc6d): git-super derives a child's timeout from a shared deadline on a performance.now clock, so it
 * is often a fraction, and Process takes whole positive milliseconds only. This door is the one home of that unit
 * conversion: a live budget rounds up, never down to 0. A spent (0 or less) or non-finite one is not a timeout, and is
 * refused here by name; git-super's callers refuse a spent deadline before they call.
 */
function wholeTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined) return undefined
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `yrd: git-super handed Process a timeout of ${String(timeoutMs)} ms; a spent or unbounded deadline is refused before the call, never run`,
    )
  }
  return Math.ceil(timeoutMs)
}

/** Input is held in memory before the child starts: a list of commit ids, 60 to 70 bytes each at most. */
const STREAM_INPUT_LIMIT_BYTES = 64 * 1024 * 1024

/** Process takes a child's input whole, so a streamed request's input is read to its end first. */
async function wholeInput(
  input: NonNullable<GitProcessStreamRequest["stdin"]>,
  signal: AbortSignal,
): Promise<string | Uint8Array> {
  if (typeof input === "string" || input instanceof Uint8Array) return input
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of input) {
    signal.throwIfAborted()
    const next = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    bytes += next.byteLength
    if (bytes > STREAM_INPUT_LIMIT_BYTES) {
      throw new RangeError(
        `yrd: input for a streamed Git read passes ${String(STREAM_INPUT_LIMIT_BYTES)} bytes; not run`,
      )
    }
    chunks.push(next)
  }
  return Buffer.concat(chunks)
}

/** Yrd's only adapter from its supervised process port to git-super's Git port. */
export function adaptProcessGit(process: Pick<Process, "run">, defaults: GitProcessDefaults = {}): GitProcess {
  return {
    async run(request) {
      const argv = [defaults.executable ?? "git", "-C", request.repo, ...request.args]
      const env = gitEnvironment(defaults.env ?? globalThis.process.env, request.env)
      const result = await process.run({
        argv,
        cwd: request.repo,
        env,
        ...gitCaptureOptions(request.args),
        ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
        ...((request.signal ?? defaults.signal) === undefined ? {} : { signal: request.signal ?? defaults.signal }),
        ...((request.timeoutMs ?? defaults.timeoutMs) === undefined
          ? {}
          : { timeoutMs: wholeTimeoutMs(request.timeoutMs ?? defaults.timeoutMs) }),
      })
      const truncation = truncationFailure(argv, result.outputTruncation ?? [])
      const settlement =
        (result.verdict !== undefined && result.verdict !== "EXITED") || result.sweepFailure !== undefined
          ? (result.sweepFailure ?? `process verdict ${result.verdict}`)
          : undefined
      const failure = [truncation, settlement].filter((entry): entry is string => entry !== undefined).join("; ")
      return {
        code: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        signal: result.signal,
        timedOut: result.timedOut,
        ...(result.stalled === undefined ? {} : { stalled: result.stalled }),
        ...(failure === "" ? {} : { failure }),
      }
    },
    /**
     * The same Git call, streamed instead of captured: every stdout byte reaches one {@link createGitLineStream}
     * framer, so a read past the host's 16 MiB capture limit stays complete rather than arriving as a head and a
     * tail with a hole between them. The run result settles the framing, and only failures that make the bytes
     * themselves incomplete count: stdout capture truncation does not (the framer already saw those bytes), while
     * stderr truncation still does, because a warning Git wrote there is evidence the read is short.
     */
    streamsInput: true,
    stream(request) {
      const argv = [defaults.executable ?? "git", "-C", request.repo, ...request.args]
      const env = gitEnvironment(defaults.env ?? globalThis.process.env, request.env)
      // One signal stops the child for both causes: the caller cancelling, and a framing bound being crossed.
      const stop = new AbortController()
      const outer = request.signal ?? defaults.signal
      if (outer !== undefined) {
        if (outer.aborted) stop.abort()
        else outer.addEventListener("abort", () => stop.abort(), { once: true })
      }
      const framer = createGitLineStream({
        ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
        ...(request.maxLines === undefined ? {} : { maxLines: request.maxLines }),
        ...(request.framing === undefined ? {} : { framing: request.framing }),
        ...(request.onQueueHighWater === undefined ? {} : { onQueueHighWater: request.onQueueHighWater }),
        onCap: () => stop.abort(),
      })
      const timeoutMs = wholeTimeoutMs(request.timeoutMs ?? defaults.timeoutMs)
      const read = async () => {
        const stdin = request.stdin === undefined ? undefined : await wholeInput(request.stdin, stop.signal)
        return process.run({
          argv,
          cwd: request.repo,
          env,
          signal: stop.signal,
          ...(stdin === undefined ? {} : { stdin }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          onOutput: (output) => (output.stream === "stdout" ? framer.write(output.chunk) : undefined),
        })
      }
      void read().then(
        async (result) => {
          await framer.end()
          const failure = streamSettlementFailure(argv, result)
          return framer.settle({
            code: result.exitCode,
            stderr: result.stderr,
            ...(result.timedOut ? { timedOut: true } : {}),
            ...(failure === undefined ? {} : { failure }),
          })
        },
        (error: unknown) => {
          framer.fail(error)
        },
      )
      return framer
    },
  }
}

/**
 * The settlement failures that make a STREAMED read incomplete, as opposed to a captured one.
 *
 * A capture that ran past its limit drops the middle of the text, so `truncationFailure` names both streams there.
 * In stream mode the observer already received every stdout byte, so a stdout truncation says nothing about the
 * stream - counting it would turn a complete read into a false refusal. Stderr is different: it is still captured
 * text, and Git writes an unusable alternate or a broken ref there without a non-zero exit.
 */
function streamSettlementFailure(
  argv: readonly string[],
  result: Readonly<{
    verdict?: string
    sweepFailure?: string
    stalled?: boolean
    escapedDescendant?: boolean
    outputTruncation?: readonly OutputTruncation[]
  }>,
): string | undefined {
  const parts: string[] = []
  if (result.verdict !== undefined && result.verdict !== "EXITED") parts.push(`process verdict ${result.verdict}`)
  if (result.sweepFailure !== undefined) parts.push(result.sweepFailure)
  if (result.stalled === true) parts.push("the process stalled and was stopped")
  if (result.escapedDescendant === true) {
    parts.push("a descendant held stdout open past the child's exit, so the drain was abandoned")
  }
  const stderrTruncation = truncationFailure(
    argv,
    (result.outputTruncation ?? []).filter((entry) => entry.stream === "stderr"),
  )
  if (stderrTruncation !== undefined) parts.push(stderrTruncation)
  return parts.length === 0 ? undefined : parts.join("; ")
}

/**
 * Past `maxOutputBytes` the capture keeps a head and a tail, drops the middle, lets the child exit 0, and
 * names the loss only in this field and a WARN line — so a consumer that parses stdout reads a hole as a
 * complete answer (the one oversized file that bounces the queue, 24650/24669). Reported as `failure`,
 * the field every consumer already refuses, and named with the command and the exact limit it ran past.
 */
function truncationFailure(argv: readonly string[], truncations: readonly OutputTruncation[]): string | undefined {
  if (truncations.length === 0) return undefined
  const losses = truncations
    .map(
      ({ stream, droppedBytes, totalBytes, limitBytes }) =>
        `${stream}: ${String(droppedBytes)} of ${String(totalBytes)} bytes dropped past the ${String(limitBytes)}-byte capture limit`,
    )
    .join("; ")
  return `${argv.join(" ")}: capture truncated (${losses}), so the middle of the output is gone and this read is not complete`
}

/** One human-readable line for a failed `adaptProcessGit` call: the process-level
 * failure if there is one (a crash, a signal, a sweep that could not certify
 * teardown), else the timeout, else Git's own stderr/stdout, else the bare exit
 * code. `timeoutMs` only labels a timeout that already happened — it does not
 * configure one. */
export function gitFailure(result: GitProcessResult, timeoutMs: number): string {
  if (result.timedOut === true) return `timed out after ${String(timeoutMs)}ms`
  return result.failure ?? (result.stderr.trim() || result.stdout.trim() || `exit ${String(result.code)}`)
}
