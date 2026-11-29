/**
 * Process-group records: a check child that outlives a SIGKILLed runner is found and stopped (#24052, @cto 2e189fe6).
 *
 * Every child leads its own process group (index.ts), and the only reaper that outlives a timer runs on
 * `process.on("exit")`, which a SIGKILL never reaches. So a runner killed mid-check leaves its check running,
 * reparented to init. A run that asks for it writes one record per group at spawn (`<dir>/<pgid>.json`) and removes
 * it when the run settles. A later process sweeps the records whose writer is gone, and signals a group only when it
 * can prove the group is still the one recorded.
 *
 * Why a group is provable after its leader exits: Linux does not hand out a pid while any process still uses it as a
 * process-group id, so a live group whose leader pid is absent is still the recorded group. A leader pid that is
 * present must match its recorded start identity, or the pid was reused and nothing is signalled.
 *
 * The cgroup route was measured and rejected: the yrd service shares Hab's controller cgroup with the rest of the
 * controller, so "every member but me" is not yrd's to kill (2026-11-29, pid 2012321).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pidPresence, processStartIdentity, type ProcessStartIdentity } from "./pid-identity.ts"

/** Ask a run to record its process group under `dir`, with labels a later reader names it by. */
export type ProcessGroupRecordRequest = Readonly<{
  dir: string
  labels: Readonly<Record<string, string>>
}>

type ProvenIdentity = Readonly<{ boot: string; pidNamespace?: string; tick: number }>

type StoredGroupRecord = Readonly<{
  version: 1
  pgid: number
  leader: ProvenIdentity
  owner: Readonly<{ pid: number; identity: ProvenIdentity }>
  labels: Readonly<Record<string, string>>
  recordedAt: string
}>

const RECORD_SUFFIX = ".json"

function proven(identity: ProcessStartIdentity): ProvenIdentity | undefined {
  if (identity.boot === undefined || identity.tick === undefined) return undefined
  return {
    boot: identity.boot,
    tick: identity.tick,
    ...(identity.pidNamespace === undefined ? {} : { pidNamespace: identity.pidNamespace }),
  }
}

function describeUnproven(pid: number, identity: ProcessStartIdentity): string {
  const fields = (identity.unreadable ?? []).map((row) => `${row.field} at ${row.path} (${row.code})`)
  return `the start identity of pid ${String(pid)} could not be read${fields.length === 0 ? "" : `: ${fields.join(", ")}`}`
}

/**
 * Record a just-spawned group. Throws when the leader's or this process's identity cannot be proven or the file
 * cannot be written: the caller reports it, because a group with no record is one no sweep can ever stop.
 */
export function writeProcessGroupRecord(
  request: ProcessGroupRecordRequest,
  pgid: number,
  read: (pid: number) => ProcessStartIdentity = processStartIdentity,
): string {
  const leaderIdentity = read(pgid)
  const leader = proven(leaderIdentity)
  if (leader === undefined) throw new Error(describeUnproven(pgid, leaderIdentity))
  const ownerIdentity = read(process.pid)
  const owner = proven(ownerIdentity)
  if (owner === undefined) throw new Error(describeUnproven(process.pid, ownerIdentity))
  const record: StoredGroupRecord = {
    version: 1,
    pgid,
    leader,
    owner: { pid: process.pid, identity: owner },
    labels: request.labels,
    recordedAt: new Date().toISOString(),
  }
  mkdirSync(request.dir, { recursive: true })
  const path = join(request.dir, `${String(pgid)}${RECORD_SUFFIX}`)
  const partial = `${path}.${String(process.pid)}.partial`
  writeFileSync(partial, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 })
  renameSync(partial, path)
  return path
}

/** Remove a record this process wrote; a record already gone is the expected end, anything else throws. */
export function removeProcessGroupRecord(path: string): void {
  rmSync(path, { force: true })
}

export type GroupSweepRow = Readonly<{
  path: string
  pgid: number
  labels: Readonly<Record<string, string>>
  reason: string
}>

export type GroupSweepOutcome = Readonly<{
  /** Groups proven to be the recorded ones and stopped, with the signal that ended them. */
  signalled: ReadonlyArray<GroupSweepRow & Readonly<{ signal: "SIGTERM" | "SIGKILL" }>>
  /** Records retired without a signal: the group was gone, the boot changed, or the pid was reused. */
  dropped: readonly GroupSweepRow[]
  /** Records kept because their writer still runs, or because identity could not be proven. */
  kept: readonly GroupSweepRow[]
  /** Records that could not be read or parsed, kept on disk for a person. */
  unreadable: ReadonlyArray<Readonly<{ path: string; reason: string }>>
}>

type SweepDependencies = Readonly<{
  read?: (pid: number) => ProcessStartIdentity
  presence?: (pid: number) => "present" | "absent"
  groupLive?: (pgid: number) => boolean
  signal?: (pgid: number, signal: "SIGTERM" | "SIGKILL") => void
  sleep?: (ms: number) => Promise<void>
  graceMs?: number
}>

function liveGroup(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    // EPERM: a member exists that we may not signal, which still counts as live.
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

function sameIdentity(recorded: ProvenIdentity, current: ProvenIdentity): boolean {
  return (
    recorded.boot === current.boot &&
    recorded.tick === current.tick &&
    (recorded.pidNamespace === undefined ||
      current.pidNamespace === undefined ||
      recorded.pidNamespace === current.pidNamespace)
  )
}

function parseRecord(text: string, path: string): StoredGroupRecord {
  const raw: unknown = JSON.parse(text)
  const isIdentity = (value: unknown): value is ProvenIdentity =>
    typeof value === "object" &&
    value !== null &&
    typeof (value as ProvenIdentity).boot === "string" &&
    Number.isSafeInteger((value as ProvenIdentity).tick)
  if (typeof raw !== "object" || raw === null) throw new Error(`${path} is not a JSON object`)
  const record = raw as StoredGroupRecord
  if (record.version !== 1) throw new Error(`${path} has version ${String(record.version)}, not 1`)
  if (!Number.isSafeInteger(record.pgid) || record.pgid <= 1) throw new Error(`${path} names no valid pgid`)
  if (!isIdentity(record.leader)) throw new Error(`${path} has no proven leader identity`)
  if (typeof record.owner !== "object" || record.owner === null || !Number.isSafeInteger(record.owner.pid)) {
    throw new Error(`${path} names no owner pid`)
  }
  if (!isIdentity(record.owner.identity)) throw new Error(`${path} has no proven owner identity`)
  if (typeof record.labels !== "object" || record.labels === null) throw new Error(`${path} has no labels`)
  return record
}

/**
 * Stop every recorded group whose writer is gone and whose identity still proves it is the recorded group: SIGTERM,
 * then SIGKILL after `graceMs` once the identity is proven again. Groups of a live writer are left alone, so the
 * sweep is safe at the start of every round, not only at service start.
 */
export async function sweepOrphanedProcessGroups(
  dir: string,
  deps: SweepDependencies = {},
): Promise<GroupSweepOutcome> {
  const read = deps.read ?? processStartIdentity
  const presence = deps.presence ?? pidPresence
  const groupLive = deps.groupLive ?? liveGroup
  const signal = deps.signal ?? ((pgid, sig) => process.kill(-pgid, sig))
  const sleep =
    deps.sleep ??
    ((ms) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))
  const graceMs = deps.graceMs ?? 5_000
  const signalled: Array<GroupSweepRow & Readonly<{ signal: "SIGTERM" | "SIGKILL" }>> = []
  const dropped: GroupSweepRow[] = []
  const kept: GroupSweepRow[] = []
  const unreadable: Array<Readonly<{ path: string; reason: string }>> = []
  let names: string[]
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(RECORD_SUFFIX))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { signalled, dropped, kept, unreadable }
    return {
      signalled,
      dropped,
      kept,
      unreadable: [{ path: dir, reason: `the record directory could not be listed: ${String(error)}` }],
    }
  }
  for (const name of names.sort()) {
    const path = join(dir, name)
    let record: StoredGroupRecord
    try {
      record = parseRecord(readFileSync(path, "utf8"), path)
    } catch (error) {
      unreadable.push({ path, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    const row = (reason: string): GroupSweepRow => ({ path, pgid: record.pgid, labels: record.labels, reason })
    const retire = (reason: string): void => {
      removeProcessGroupRecord(path)
      dropped.push(row(reason))
    }
    // The writer still running means the group is its own live check, never an orphan.
    if (presence(record.owner.pid) === "present") {
      const owner = proven(read(record.owner.pid))
      if (owner === undefined) {
        kept.push(row(`the writer pid ${String(record.owner.pid)} is present but its identity is unproven`))
        continue
      }
      if (sameIdentity(record.owner.identity, owner)) {
        kept.push(row(`the writer pid ${String(record.owner.pid)} is still running`))
        continue
      }
    }
    const verdict = (): "ours" | "gone" | "reused" | "rebooted" | Readonly<{ unproven: string }> => {
      const here = read(process.pid)
      if (here.boot !== undefined && here.boot !== record.leader.boot) return "rebooted"
      if (!groupLive(record.pgid)) return "gone"
      if (presence(record.pgid) === "absent") return "ours"
      const leaderNow = read(record.pgid)
      const leader = proven(leaderNow)
      if (leader === undefined) return { unproven: describeUnproven(record.pgid, leaderNow) }
      return sameIdentity(record.leader, leader) ? "ours" : "reused"
    }
    const first = verdict()
    if (first === "rebooted") {
      retire("recorded before a reboot, so its group cannot still run")
      continue
    }
    if (first === "gone") {
      retire("the group had already exited")
      continue
    }
    if (first === "reused") {
      retire(`pid ${String(record.pgid)} now names a different process; nothing was signalled`)
      continue
    }
    if (typeof first === "object") {
      kept.push(row(`${first.unproven}; nothing was signalled`))
      continue
    }
    try {
      signal(record.pgid, "SIGTERM")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        retire("the group exited before it was signalled")
        continue
      }
      kept.push(row(`SIGTERM failed: ${String(error)}`))
      continue
    }
    let waited = 0
    while (waited < graceMs && groupLive(record.pgid)) {
      await sleep(100)
      waited += 100
    }
    let ended: "SIGTERM" | "SIGKILL" = "SIGTERM"
    if (groupLive(record.pgid)) {
      // Prove the group again before the harder signal: the grace is long enough for the pid to move.
      const again = verdict()
      if (again === "ours") {
        try {
          signal(record.pgid, "SIGKILL")
          ended = "SIGKILL"
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            kept.push(row(`SIGTERM sent; SIGKILL failed after ${String(graceMs)} ms: ${String(error)}`))
            continue
          }
        }
      } else if (typeof again === "object") {
        kept.push(row(`SIGTERM sent; ${again.unproven} before SIGKILL, so it was not sent`))
        continue
      }
    }
    removeProcessGroupRecord(path)
    signalled.push({ ...row(`its writer pid ${String(record.owner.pid)} is gone`), signal: ended })
  }
  return { signalled, dropped, kept, unreadable }
}
