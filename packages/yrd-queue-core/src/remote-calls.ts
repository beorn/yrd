/**
 * The remote calls a unit of work made, counted from git's own trace2 event log (25570 row 3).
 *
 * One round reaches GitHub through three runners: yrd's own Git (journaled), Gitomic's backend and git-super's
 * children (neither journaled). With GIT_TRACE2_EVENT naming a directory, every git process any of them starts writes its own event file there, because both
 * environment scrubbers keep GIT_TRACE2_* (yrd's ROUTING_VARIABLES, git-super's repository-pointer clean). So one
 * mechanism counts all three, and the count is git's, not a wrapper's opinion of what it ran.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { AsyncLocalStorage } from "node:async_hooks"

/** A git process's own verb when it talks to a remote. */
const REMOTE_VERBS = new Set(["clone", "fetch", "ls-remote", "pull", "push"])
const seamScope = new AsyncLocalStorage<string>()

/** Label the Git processes started by one submit read without changing process-wide state. */
export function withRemoteSeam<T>(name: string, action: () => T): T {
  if (!/^[a-zA-Z][a-zA-Z0-9.-]*$/u.test(name)) throw new TypeError(`invalid remote seam ${JSON.stringify(name)}`)
  return seamScope.run(name, action)
}

export function remoteSeam(): string | undefined {
  return seamScope.getStore()
}

export type RemoteCalls = Readonly<{
  /** git processes that wrote an event file. */
  processes: number
  /** Remote verbs by name, one per process that ran it. */
  verbs: Readonly<Record<string, number>>
  /** Wall time of the remote-verb processes, summed from each one's own exit event. */
  remoteMs: number
  /** Event lines that did not parse: a process killed mid-write. Counted, never skipped silently. */
  unreadable: number
  /** Per-function remote verbs and their time; `unattributed` is an explicit measurement gap. */
  seams: Readonly<Record<string, Readonly<Record<string, number>>>>
}>

/** Count the remote calls recorded under one trace2 directory. A directory that is not there is refused. */
export function readRemoteCalls(directory: string): RemoteCalls {
  let names: string[]
  try {
    if (!statSync(directory).isDirectory()) throw new Error("not a directory")
    names = readdirSync(directory).sort()
  } catch (error) {
    throw new Error(
      `trace2 directory ${directory} cannot be read, so the remote calls it would count are unknown: ${String(error)}`,
      { cause: error },
    )
  }
  const verbs: Record<string, number> = {}
  let processes = 0
  let remoteSeconds = 0
  let unreadable = 0
  const seams: Record<string, Record<string, number>> = {}
  for (const name of names) {
    let started = false
    let remote = false
    let seam: string | undefined
    const fileVerbs: Record<string, number> = {}
    let fileRemoteMs = 0
    for (const line of readFileSync(join(directory, name), "utf8").split("\n")) {
      if (line === "") continue
      let event: {
        event?: unknown
        name?: unknown
        t_abs?: unknown
        param?: unknown
        value?: unknown
      }
      try {
        event = JSON.parse(line) as typeof event
      } catch {
        // silent-fallback-allow: a torn line is COUNTED in `unreadable`, which the row carries.
        unreadable++
        continue
      }
      if (event.event === "start") started = true
      if (event.event === "def_param" && event.param === "YRD_SEAM" && typeof event.value === "string") {
        seam = event.value
      }
      if (event.event === "cmd_name" && typeof event.name === "string" && REMOTE_VERBS.has(event.name)) {
        verbs[event.name] = (verbs[event.name] ?? 0) + 1
        remote = true
        fileVerbs[event.name] = (fileVerbs[event.name] ?? 0) + 1
      }
      if (event.event === "exit" && remote && typeof event.t_abs === "number") {
        remoteSeconds += event.t_abs
        fileRemoteMs += Math.round(event.t_abs * 1000)
      }
    }
    if (remote) {
      const row = (seams[seam ?? "unattributed"] ??= {})
      for (const [name, count] of Object.entries(fileVerbs)) row[name] = (row[name] ?? 0) + count
      row.remote_ms = (row.remote_ms ?? 0) + fileRemoteMs
    }
    if (started) processes++
  }
  return { processes, verbs, remoteMs: Math.round(remoteSeconds * 1000), unreadable, seams }
}

/**
 * Name `directory` as the trace2 log for the git processes an operation starts, until `end()`, which counts what
 * was recorded and removes `directory`, whether or not it could be read: the count is the evidence, and a round
 * that kept its trace2 log would add some hundreds of KB to the workdir every round for good.
 *
 * Nothing process-wide changes (25626, @cto C1): the capture lives only in the returned `env`, which the caller
 * lays over the environment its own git spawns from. A child that inherits the process's environment instead,
 * such as post-merge housekeeping running beside a round in the service, is never this capture's work and never
 * writes into, or after end() recreates, its directory.
 *
 * `incoming` is the environment the operation itself was given, read and never written; omitted, the operation runs on
 * this process's environment, so that is read.
 */
export function traceRemoteCalls(
  directory: string,
  incoming: Readonly<NodeJS.ProcessEnv> = process.env,
): Readonly<{ env: Readonly<NodeJS.ProcessEnv>; end(): RemoteCalls }> {
  mkdirSync(directory, { recursive: true })
  const recorded = (incoming.GIT_TRACE2_ENV_VARS ?? "").split(",").filter((name) => name !== "")
  return {
    env: {
      GIT_TRACE2_EVENT: directory,
      GIT_TRACE2_ENV_VARS: [...new Set([...recorded, "YRD_SEAM"])].join(","),
    },
    end() {
      try {
        return readRemoteCalls(directory)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
  }
}

/**
 * The round's closing row from its capture (#42237, queue-30s design §7: missing timing is a named gap, never a zero).
 * Every round starts git, so a capture that recorded no git process never reached the round's git: its zeros would
 * read as "no remote time" while the round's own `remote` rows summed 49-55 s (294/294 Hightea rounds and 230/231
 * hh-dev on 2026-12-08). Such a capture is a warning row naming the gap; a counted one is the `remote-calls` row.
 */
export function remoteCallsClosingRecord(
  counted: RemoteCalls,
  directory: string,
): Readonly<{ kind: "warning" | "remote-calls"; [field: string]: number | string }> {
  if (counted.processes === 0) {
    return {
      kind: "warning",
      subject: "remote-calls",
      gap: "empty-trace2-capture",
      reason: `the round's trace2 capture at ${directory} recorded no git process (${String(counted.unreadable)} unreadable line(s)), so its remote calls are not counted: a named gap, not zero; the round's \`remote\` rows still time each call`,
    }
  }
  return { kind: "remote-calls", ...remoteCallsRow(counted) }
}

/** One line for a person: `processes=… remote_ms=… unreadable=… fetch=… ls-remote=… push=…`. */
export function remoteCallsLine(calls: RemoteCalls): string {
  return Object.entries(remoteCallsRow(calls))
    .map(([name, count]) => `${name}=${String(count)}`)
    .join(" ")
}

/** The journal row's fields: flat, so a reader greps `remote_ms=` without decoding an object. */
export function remoteCallsRow(calls: RemoteCalls): Readonly<Record<string, number>> {
  return {
    processes: calls.processes,
    remote_ms: calls.remoteMs,
    unreadable: calls.unreadable,
    ...Object.fromEntries(Object.entries(calls.verbs).map(([verb, count]) => [verb, count])),
    ...Object.fromEntries(
      Object.entries(calls.seams).flatMap(([seam, row]) =>
        Object.entries(row).map(([name, count]) => [`seam.${seam}.${name}`, count]),
      ),
    ),
  }
}
