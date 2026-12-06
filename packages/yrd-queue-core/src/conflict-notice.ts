/**
 * The conflict notice (hh #41283 queue-30s phase 0(k), @cto 03d45610 B.2 and f790215b): after a round moves main,
 * every change still waiting in line is merged against the new main with Git's standard merge, in memory, and the
 * submitter of each head that conflicts is told which files, once per main move. A head that conflicts would fail its
 * own round later; told now, its author re-merges before that round, not after it. Nothing is stored and nothing
 * gates: the change keeps its place in line either way.
 */
import { GitExit, mergeTreeWrite, type Git } from "./git.ts"
import { changeName } from "./refs.ts"
import { listChanges, type EventChange, type QueueLocation } from "./events.ts"
import type { QueueRunLog } from "./log.ts"
import { hears, notifyConflict, type ConflictNotice, type OutsideRound } from "./with-notify.ts"

/** The paths Git's standard merge of `head` into `main` leaves conflicted, sorted; empty when it merges cleanly. */
export async function conflictingFiles(git: Git, main: string, head: string): Promise<readonly string[]> {
  const merged = await mergeTreeWrite(git, main, head)
  if (merged.kind === "tree") return []
  // The same merge again for its names: exit 1 is the conflict already read above, so its output is the answer.
  // --name-only lists one conflicted path per stage line after the tree oid; --no-messages ends the list there.
  let output: string
  try {
    output = await git([
      "-c",
      "core.commitGraph=false",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      main,
      head,
    ])
  } catch (error) {
    const stdout = error instanceof GitExit && error.exitCode === 1 ? error.evidence?.result?.stdout : undefined
    if (typeof stdout !== "string") throw error
    output = stdout
  }
  const files = [
    ...new Set(
      output
        .split("\n")
        .slice(1)
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    ),
  ].sort()
  if (files.length === 0) {
    throw new Error(`git merge-tree ${main} ${head} reported a conflict but named no conflicted file`)
  }
  return files
}

/**
 * One conflict notice per waiting change whose head conflicts with `main`. `waiting` is every change the round left
 * queued; `mergedBy` the changes whose merges published `main`. A head that cannot be read is the caller's warning.
 */
export async function findConflicts(
  git: Git,
  main: string,
  mergedBy: readonly string[],
  waiting: ReadonlyMap<string, EventChange>,
  at: Date = new Date(),
): Promise<{ notices: ConflictNotice[]; failures: { branch: string; head: string; reason: string }[] }> {
  const notices: ConflictNotice[] = []
  const failures: { branch: string; head: string; reason: string }[] = []
  for (const [branch, change] of waiting) {
    const head = change.commit
    if (change.status !== "queued" || head === undefined) continue
    let files: readonly string[]
    try {
      files = await conflictingFiles(git, main, head)
    } catch (error) {
      failures.push({ branch, head, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (files.length === 0) continue
    notices.push({
      record: "conflict",
      change: changeName({ branch, head }),
      endingId: `conflict-${head}-${main}`,
      endedAt: at.toISOString(),
      ...(change.submitter === undefined ? {} : { submitter: change.submitter }),
      ...(change.issue === undefined ? {} : { issue: change.issue }),
      main,
      mergedBy: [...mergedBy],
      files,
    })
  }
  return { notices, failures }
}

/**
 * The whole notice for one main move, run by the round-runner AFTER it releases the round lock (@cto b0d50293), so it
 * never holds the next round up. `outside.targetSha` is the main the round published and `mergedBy` the changes whose
 * merges moved it there. It writes one timed row, `conflict-check`, with the heads it merged against main, the
 * conflicts it found and its milliseconds (design section 7), one `conflict-noticed` row per notice with what each
 * entry answered, and a `conflict-check-failed` warning for anything it could not do. It never throws.
 */
export async function noticeConflicts(
  outside: OutsideRound,
  store: QueueLocation,
  queue: string,
  mergedBy: readonly string[],
  log: Pick<QueueRunLog, "write">,
  queueRun: string,
): Promise<void> {
  const main = outside.targetSha
  if (!outside.notify.some((entry) => hears(entry.on, "conflict"))) return
  const started = performance.now()
  try {
    const waiting = await listChanges(store, queue)
    const { notices, failures } = await findConflicts(outside.git, main, mergedBy, waiting)
    for (const failure of failures) {
      log.write({ kind: "warning", subject: "conflict-check-failed", queueRun, main, ...failure })
    }
    const deliveries = notices.length === 0 ? [] : await notifyConflict(outside, notices)
    for (const notice of notices) {
      log.write({
        kind: "observation",
        subject: "conflict-noticed",
        queueRun,
        change: notice.change,
        main,
        mergedBy: notice.mergedBy,
        files: notice.files,
        deliveries: deliveries
          .filter((delivery) => delivery.notice === notice)
          .map((delivery) => `${delivery.name}:${delivery.delivery}`),
      })
    }
    log.write({
      kind: "observation",
      subject: "conflict-check",
      queueRun,
      main,
      mergedBy,
      heads: [...waiting.values()].filter((change) => change.status === "queued" && change.commit !== undefined).length,
      conflicts: notices.length,
      unread: failures.length,
      ms: Math.round(performance.now() - started),
    })
  } catch (error) {
    log.write({
      kind: "warning",
      subject: "conflict-check-failed",
      queueRun,
      main,
      reason: error instanceof Error ? error.message : String(error),
      ms: Math.round(performance.now() - started),
      next: "the waiting changes still run in turn; a conflicting one fails its own round and returns to its submitter",
    })
  }
}
