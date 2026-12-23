/**
 * The conflict notice (hh #41283 queue-30s phase 0(k), @cto 03d45610 B.2, f790215b and 50db367b): after a round moves
 * main, every change that round left waiting is merged against the new main with Git's standard merge, in memory, and
 * the submitter of each head that conflicts in a real file is told which files. A head that conflicts would fail its
 * own round later; told now, its author can re-merge while the head is still in line, and a new head that merges main
 * onto it keeps that place. Nothing gates: the notice moves no place in line; the round's own judgment does.
 *
 * A gitlink is not a real file here: the queue composes diverged component pins through git-super, so two heads that
 * moved one `vendor/*` pin apart still compose, and a plain merge-tree's "conflict" in that path would be a false page
 * (@dev/5 2d75b1c7 point 1). Only a path with a non-gitlink side is named; a head whose only conflicts are gitlinks is
 * counted, never told.
 *
 * One ball per head (@cto 50db367b): the first notice for a head opens its submitter's request; a later main move that
 * still conflicts carries `firstEndingId`, and the notifier sends it as an update on that same ball. The heads already
 * told are kept beside the queue's other state, one small file each, written whole or not at all, and dropped once
 * their head stops waiting. One pass runs at a time (`conflictPassLine`), so two passes never race on those files.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { atomicWriteFileSync } from "@bearly/durable-file"
import { GitExit, type Git } from "./git.ts"
import { changeName } from "./refs.ts"
import type { QueueRunLog } from "./log.ts"
import type { WaitingChange } from "./run.ts"
import { hears, notifyConflict, type ConflictNotice, type OutsideRound } from "./with-notify.ts"

const GITLINK_MODE = "160000"

/**
 * What Git's standard merge of a head into main leaves conflicted: real files, and paths conflicted only as gitlinks,
 * with the tree that merge writes (conflict markers in the conflicted files).
 */
export type MergeConflicts = Readonly<{ files: readonly string[]; gitlinks: readonly string[]; tree: string }>

/**
 * The paths Git's standard merge of `head` into `main` leaves conflicted, each sorted; both empty when it merges
 * cleanly. Read NUL-separated with each stage's mode, as git-super reads it, so a quoted or newline path stays whole.
 */
export async function conflictingFiles(git: Git, main: string, head: string): Promise<MergeConflicts> {
  let output: string
  try {
    const clean = await git([
      "-c",
      "core.commitGraph=false",
      "merge-tree",
      "--write-tree",
      "-z",
      "--no-messages",
      main,
      head,
    ])
    return { files: [], gitlinks: [], tree: writtenTree(clean, main, head) }
  } catch (error) {
    // Exit 1 is Git's "the merge has conflicts"; its stdout is the tree, then one `<mode> <oid> <stage>\t<path>` per
    // conflicted stage, each NUL-terminated. Anything else is a failure the caller names.
    const stdout = error instanceof GitExit && error.exitCode === 1 ? error.evidence?.result?.stdout : undefined
    if (typeof stdout !== "string") throw error
    output = stdout
  }
  const modes = new Map<string, Set<string>>()
  for (const entry of output.split("\0").slice(1)) {
    const tab = entry.indexOf("\t")
    if (tab < 0) continue
    const path = entry.slice(tab + 1)
    const mode = entry.slice(0, tab).split(" ")[0] ?? ""
    modes.set(path, (modes.get(path) ?? new Set()).add(mode))
  }
  if (modes.size === 0) {
    throw new Error(`git merge-tree ${main} ${head} reported a conflict but named no conflicted path`)
  }
  const files: string[] = []
  const gitlinks: string[] = []
  for (const [path, seen] of modes) {
    if ([...seen].every((mode) => mode === GITLINK_MODE)) gitlinks.push(path)
    else files.push(path)
  }
  return { files: files.sort(), gitlinks: gitlinks.sort(), tree: writtenTree(output, main, head) }
}

/** The tree oid merge-tree's `-z` output starts with; output that does not start with one throws by name. */
function writtenTree(output: string, main: string, head: string): string {
  const tree = (output.split("\0")[0] ?? "").trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(tree)) {
    throw new Error(`git merge-tree ${main} ${head} printed no tree oid first: ${JSON.stringify(output.slice(0, 80))}`)
  }
  return tree
}

/**
 * One conflict notice per waiting change whose head conflicts with `main` in a real file. `mergedBy` is what this
 * round merged; `told` maps a head already told to the ending of its first notice. A head that cannot be merged is
 * the caller's warning.
 */
export async function findConflicts(
  git: Git,
  main: string,
  mergedBy: readonly string[],
  waiting: readonly WaitingChange[],
  told: ReadonlyMap<string, string> = new Map(),
  at: Date = new Date(),
): Promise<{
  notices: ConflictNotice[]
  gitlinkOnly: number
  failures: { branch: string; head: string; reason: string }[]
}> {
  const notices: ConflictNotice[] = []
  const failures: { branch: string; head: string; reason: string }[] = []
  let gitlinkOnly = 0
  for (const change of waiting) {
    let conflicts: MergeConflicts
    try {
      conflicts = await conflictingFiles(git, main, change.head)
    } catch (error) {
      failures.push({ ...pick(change), reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (conflicts.files.length === 0) {
      if (conflicts.gitlinks.length > 0) gitlinkOnly += 1
      continue
    }
    const first = told.get(change.head)
    notices.push({
      record: "conflict",
      change: changeName({ branch: change.branch, head: change.head }),
      endingId: `conflict-${change.head}-${main}`,
      endedAt: at.toISOString(),
      ...(change.submitter === undefined ? {} : { submitter: change.submitter }),
      ...(change.issue === undefined ? {} : { issue: change.issue }),
      main,
      mergedBy: [...mergedBy],
      files: conflicts.files,
      ...(first === undefined ? {} : { firstEndingId: first }),
    })
  }
  return { notices, gitlinkOnly, failures }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pick(change: WaitingChange): { branch: string; head: string } {
  return { branch: change.branch, head: change.head }
}

/** Where the heads already told are kept: one file per head, naming its first notice's ending. */
function toldDirectory(workdir: string): string {
  return join(workdir, "state", "yrd", "conflict-notices")
}

/**
 * The heads already told, by head, each with the ending of its first notice. A file that cannot be read or names no
 * ending is not told and is named in `unreadable` with its reason (@dev/5 9efad136 point 2): its head is told afresh,
 * which rewrites it whole, so one torn file never stops a later pass.
 */
export function readTold(workdir: string): {
  told: Map<string, string>
  unreadable: { head: string; reason: string }[]
} {
  const told = new Map<string, string>()
  const unreadable: { head: string; reason: string }[] = []
  let names: string[]
  try {
    names = readdirSync(toldDirectory(workdir))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { told, unreadable }
    throw error
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const head = name.slice(0, -".json".length)
    try {
      const parsed = JSON.parse(readFileSync(join(toldDirectory(workdir), name), "utf8")) as { endingId?: unknown }
      if (typeof parsed.endingId !== "string") throw new Error("the file names no endingId")
      told.set(head, parsed.endingId)
    } catch (error) {
      unreadable.push({ head, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { told, unreadable }
}

/**
 * Runs conflict passes one at a time (@dev/5 9efad136 point 1). A pass asked for while one runs waits for it; a newer
 * one replaces a pass still waiting, since the newer main's check covers the older, and `superseded` says so.
 * `drained` resolves once nothing runs or waits. The line never throws into its caller and never rejects (@dev/5
 * 7dc5d80f): a `superseded` that throws, or a pass that rejects, is said on stderr, and the next pass still runs.
 */
export function conflictPassLine(): {
  start(pass: () => Promise<void>, superseded: () => void): void
  drained(): Promise<void>
} {
  let running: Promise<void> | undefined
  let waiting: { pass: () => Promise<void>; superseded: () => void } | undefined
  return {
    start(pass, superseded) {
      if (waiting !== undefined) {
        try {
          waiting.superseded()
        } catch (error) {
          process.stderr.write(`yrd: a superseded conflict check could not be recorded: ${reasonOf(error)}\n`)
        }
      }
      waiting = { pass, superseded }
      if (running !== undefined) return
      running = (async () => {
        while (waiting !== undefined) {
          const now = waiting
          waiting = undefined
          try {
            await now.pass()
          } catch (error) {
            process.stderr.write(`yrd: a conflict check failed outside its own journal: ${reasonOf(error)}\n`)
          }
        }
      })().finally(() => {
        running = undefined
      })
    },
    drained: () => running ?? Promise.resolve(),
  }
}

/**
 * The whole notice for one main move, run by the round-runner AFTER it releases the round lock (@cto b0d50293), so it
 * never holds the next round up. `outside.targetSha` is the main the round published, `waiting` the changes that
 * round left in line and `mergedBy` what it merged. It writes one timed row, `conflict-check`, with the heads it
 * merged against main, the conflicts it found, the gitlink-only ones it did not tell, and its milliseconds (design
 * section 7); one `conflict-noticed` row per notice; a `conflict-notice-undelivered` warning naming each entry that
 * failed or refused with its reason; and a `conflict-check-failed` warning for anything else it could not do. It never
 * throws.
 */
export async function noticeConflicts(
  outside: OutsideRound,
  waiting: readonly WaitingChange[],
  mergedBy: readonly string[],
  log: Pick<QueueRunLog, "write">,
  queueRun: string,
): Promise<void> {
  const main = outside.targetSha
  if (!outside.notify.some((entry) => hears(entry.on, "conflict"))) return
  const started = performance.now()
  try {
    const { told, unreadable } = readTold(outside.workdir)
    for (const file of unreadable) {
      log.write({
        kind: "warning",
        subject: "conflict-notice-unreadable",
        queueRun,
        main,
        ...file,
        next: "this head is told as if for the first time, which rewrites its file",
      })
    }
    const { notices, gitlinkOnly, failures } = await findConflicts(outside.git, main, mergedBy, waiting, told)
    for (const failure of failures) {
      log.write({ kind: "warning", subject: "conflict-check-failed", queueRun, main, ...failure })
    }
    const deliveries = notices.length === 0 ? [] : await notifyConflict(outside, notices)
    const directory = toldDirectory(outside.workdir)
    mkdirSync(directory, { recursive: true })
    for (const notice of notices) {
      const mine = deliveries.filter((delivery) => delivery.notice === notice)
      for (const delivery of mine) {
        if (delivery.delivery !== "failed") continue
        log.write({
          kind: "warning",
          subject: "conflict-notice-undelivered",
          queueRun,
          change: notice.change,
          main,
          name: delivery.name,
          reason: delivery.failure ?? "the entry gave no reason",
        })
      }
      const head = notice.change.slice(notice.change.lastIndexOf("@") + 1)
      // The first notice that reached anyone opens the head's ball; a later one updates it.
      if (notice.firstEndingId === undefined && mine.some((delivery) => delivery.delivery === "sent")) {
        atomicWriteFileSync(join(directory, `${head}.json`), `${JSON.stringify({ endingId: notice.endingId, main })}\n`)
      }
      log.write({
        kind: "observation",
        subject: "conflict-noticed",
        queueRun,
        change: notice.change,
        main,
        mergedBy: notice.mergedBy,
        files: notice.files,
        ...(notice.firstEndingId === undefined ? {} : { firstEndingId: notice.firstEndingId }),
        deliveries: mine.map((delivery) => `${delivery.name}:${delivery.delivery}`),
      })
    }
    // A head that left the line is told nothing more; its record goes with it.
    const still = new Set(waiting.map((change) => change.head))
    for (const head of [...told.keys(), ...unreadable.map((file) => file.head)]) {
      if (!still.has(head)) rmSync(join(directory, `${head}.json`), { force: true })
    }
    log.write({
      kind: "observation",
      subject: "conflict-check",
      queueRun,
      main,
      mergedBy,
      heads: waiting.length,
      conflicts: notices.length,
      gitlinkOnly,
      unread: failures.length,
      ms: Math.round(performance.now() - started),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    try {
      log.write({
        kind: "warning",
        subject: "conflict-check-failed",
        queueRun,
        main,
        reason,
        ms: Math.round(performance.now() - started),
        next: "the waiting changes still run in turn; a conflicting one fails its own round and returns to its submitter",
      })
    } catch (logError) {
      // The journal itself refused (@dev/5 9efad136 point 3): said on stderr, never a rejection nobody handles.
      const why = logError instanceof Error ? logError.message : String(logError)
      process.stderr.write(
        `yrd: conflict check for main ${main} (round ${queueRun}) failed: ${reason}; its journal refused the warning too: ${why}\n`,
      )
    }
  }
}
