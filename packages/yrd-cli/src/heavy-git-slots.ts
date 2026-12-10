/**
 * Host-wide limit on concurrent heavy git commands: every form of `yrd drop` and `yrd env close` (#43200).
 *
 * A fleet sweep on 2026-12-09 ran up to 77 drops and 26 env closes per 10 minutes with nothing bounding how many ran
 * at once; the host reached load 170 with 236 git children and the merge queue stopped merging (@dev/3 cpu-dive
 * finding-1640). @cto b19b4d52 ruled a plain fix: a fixed count, a waiter that says where it stands, a holder that
 * died never wedging the count, and a bound after which the waiter exits loud.
 *
 * Each slot is one file, `<workdir root>/slots/heavy-git/slot-<n>`, created exclusively and holding its owner's pid
 * and start identity. A waiter watches the directory and also rechecks on an interval, because a holder that dies
 * leaves its file behind without any filesystem event.
 */
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { pidPresence, processStartIdentity, type ProcessStartIdentity } from "@yrd/process"

/** How many heavy git commands may run at once on this host. Fixed by ruling (@cto b19b4d52): no setting, no scaling. */
export const HEAVY_GIT_SLOTS = 4

/** How long a waiter waits before exiting non-zero with the holders named. */
export const HEAVY_GIT_SLOT_WAIT_MS = 30 * 60_000

/** How often a waiter rechecks for holders that died, since a death raises no filesystem event. */
const RECHECK_MS = 2_000

export function heavyGitSlotDirectory(root: string): string {
  return join(root, "slots", "heavy-git")
}

type SlotRecord = { pid: number; boot?: string; tick?: number; command: string; startedAt: number }

type Holder = { index: number; record: SlotRecord }

export type HeavyGitSlotInput = {
  /** The host's Yrd workdir root (queue-location's one root resolution). */
  root: string
  /** The command, as the holder list names it to a waiter, e.g. "drop --local" or "env close". */
  command: string
  stderr: (text: string) => void
  /** Test seam for the bound; production uses HEAVY_GIT_SLOT_WAIT_MS. */
  waitMs?: number
}

/** Run `run` while holding one of the host's heavy git slots, waiting for one when all are held. */
export async function withHeavyGitSlot<T>(input: HeavyGitSlotInput, run: () => Promise<T>): Promise<T> {
  const dir = heavyGitSlotDirectory(input.root)
  mkdirSync(dir, { recursive: true })
  const mine: SlotRecord = {
    pid: process.pid,
    ...identityFields(processStartIdentity(process.pid)),
    command: input.command,
    startedAt: Date.now(),
  }
  const index = await acquire(dir, mine, input)
  try {
    return await run()
  } finally {
    release(dir, index)
  }
}

async function acquire(dir: string, mine: SlotRecord, input: HeavyGitSlotInput): Promise<number> {
  const bound = input.waitMs ?? HEAVY_GIT_SLOT_WAIT_MS
  const started = Date.now()
  let waiting: string | undefined
  try {
    for (;;) {
      const holders: Holder[] = []
      for (let index = 0; index < HEAVY_GIT_SLOTS; index++) {
        if (tryCreate(dir, index, mine)) return index
        const record = readSlot(dir, index)
        if (record === undefined) continue // released between our create and read: try again next pass
        const stale = staleness(record)
        if (stale !== undefined) {
          if (reclaim(dir, index, record)) {
            input.stderr(`yrd: reclaimed slot from ${stale} pid ${record.pid} (${record.command})\n`)
          }
          if (tryCreate(dir, index, mine)) return index
          continue
        }
        holders.push({ index, record })
      }
      if (holders.length < HEAVY_GIT_SLOTS) continue // a slot freed while we looked
      const waited = Date.now() - started
      if (waited >= bound) {
        throw new Error(
          `yrd: no heavy git slot after ${Math.round(waited / 1000)}s; ${HEAVY_GIT_SLOTS} running: ${describe(holders)}. ` +
            `Wait for one to finish, or stop a holder that is stuck.`,
        )
      }
      if (waiting === undefined) {
        waiting = join(dir, `wait-${process.pid}`)
        writeFileSync(waiting, `${JSON.stringify(mine)}\n`, { mode: 0o600 })
        input.stderr(
          `yrd: waiting for a heavy git slot (${ordinal(HEAVY_GIT_SLOTS + 1 + waitersAhead(dir, mine))}; ${HEAVY_GIT_SLOTS} running: ${describe(holders)}); gives up after ${Math.round(bound / 1000)}s\n`,
        )
      }
      await change(dir, Math.min(RECHECK_MS, bound - waited))
    }
  } finally {
    if (waiting !== undefined) unlinkQuiet(waiting)
  }
}

/** Live waiters that started before this one; a dead waiter's file is removed on sight. */
function waitersAhead(dir: string, mine: SlotRecord): number {
  let ahead = 0
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("wait-") || name === `wait-${process.pid}`) continue
    let record: SlotRecord
    try {
      record = JSON.parse(readFileSync(join(dir, name), "utf8")) as SlotRecord
    } catch {
      continue // released or half-written between listing and reading: it is not ahead of us
    }
    if (staleness(record) !== undefined) {
      unlinkQuiet(join(dir, name))
      continue
    }
    if (record.startedAt < mine.startedAt || (record.startedAt === mine.startedAt && record.pid < mine.pid)) ahead++
  }
  return ahead
}

function ordinal(n: number): string {
  const tens = n % 100
  if (tens >= 11 && tens <= 13) return `${n}th`
  return `${n}${n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th"}`
}

function unlinkQuiet(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function tryCreate(dir: string, index: number, mine: SlotRecord): boolean {
  let fd: number
  try {
    fd = openSync(join(dir, `slot-${index}`), "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  try {
    writeSync(fd, `${JSON.stringify(mine)}\n`)
  } finally {
    closeSync(fd)
  }
  return true
}

function readSlot(dir: string, index: number): SlotRecord | undefined {
  let text: string
  try {
    text = readFileSync(join(dir, `slot-${index}`), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  try {
    const record = JSON.parse(text) as SlotRecord
    if (Number.isSafeInteger(record.pid) && record.pid > 0) return record
  } catch {
    // silent-fallback-allow: a half-written slot (its creator died between create and write) is judged below.
  }
  // A slot file with no readable owner is held by nobody we can name: treat it as from a dead pid 0 so it is reclaimed.
  return { pid: 0, command: "unreadable slot", startedAt: 0 }
}

/** Why a slot no longer belongs to a live run, or undefined while its holder is the process that wrote it. */
function staleness(record: SlotRecord): "dead" | "reused" | undefined {
  if (record.pid === 0) return "dead"
  if (pidPresence(record.pid) === "absent") return "dead"
  const now = processStartIdentity(record.pid)
  // Undefined is unproven, never different (pid-identity): only two readable, unequal fields prove another process.
  if (record.boot !== undefined && now.boot !== undefined && record.boot !== now.boot) return "reused"
  if (record.tick !== undefined && now.tick !== undefined && record.tick !== now.tick) return "reused"
  return undefined
}

/**
 * Remove a stale slot. The file is first renamed aside, which only one reclaimer can do, and then read again: if it
 * no longer holds the record judged stale (a live run took the slot in between), it is put back.
 */
function reclaim(dir: string, index: number, judged: SlotRecord): boolean {
  const path = join(dir, `slot-${index}`)
  const aside = join(dir, `reclaim-${index}-${process.pid}-${Date.now()}`)
  try {
    renameSync(path, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
  let moved: SlotRecord | undefined
  try {
    moved = JSON.parse(readFileSync(aside, "utf8")) as SlotRecord
  } catch {
    moved = undefined
  }
  if (moved !== undefined && (moved.pid !== judged.pid || moved.startedAt !== judged.startedAt)) {
    try {
      renameSync(aside, path)
    } catch {
      // silent-fallback-allow: the live holder's release finds its slot gone and unlinks nothing; the cap stays at 4.
    }
    return false
  }
  unlinkSync(aside)
  return true
}

function release(dir: string, index: number): void {
  const record = readSlot(dir, index)
  if (record?.pid !== process.pid) return // reclaimed from us, or never ours: never remove another run's slot
  try {
    unlinkSync(join(dir, `slot-${index}`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

function describe(holders: Holder[]): string {
  const now = Date.now()
  return holders
    .map(
      ({ record }) =>
        `pid ${record.pid} (${record.command}, ${Math.max(0, Math.round((now - record.startedAt) / 1000))}s old)`,
    )
    .join(", ")
}

function identityFields(identity: ProcessStartIdentity): { boot?: string; tick?: number } {
  return {
    ...(identity.boot === undefined ? {} : { boot: identity.boot }),
    ...(identity.tick === undefined ? {} : { tick: identity.tick }),
  }
}

/** Resolve when the slot directory changes or after `ms`, whichever comes first. */
function change(dir: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const watcher = watch(dir, () => finish())
    const timer = setTimeout(() => finish(), Math.max(1, ms))
    let done = false
    function finish(): void {
      if (done) return
      done = true
      clearTimeout(timer)
      watcher.close()
      resolve()
    }
  })
}
