import { closeSync, fsyncSync, openSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { gitTransportEnvironment } from "@yrd/process"

import { findArchiveRefFor } from "git-super/archive-ref"
import { changedCommitGitlinks } from "git-super/commit-graph"
import type { RefDeleteEnvLink } from "git-super/ref-delete-requests"
import { createGitWorktreeStore, worktreeOperationBranch } from "git-super/worktree"
import { inspectCheckoutGitMetadata } from "git-super"
import {
  ChainCustodyMismatch,
  drop,
  readKeptCustody,
  type AdvancedDrop,
  type Dropped,
  type QueueLocation,
} from "./events.ts"
import { aliasAt, isAncestor, refAt, seamProcess, type Git } from "./git.ts"
import { readRunLog, type LogRecord, type QueueRunLog } from "./log.ts"
import { onlyBoundTo } from "./retirement-content-proof.ts"

export type LocalBranchRetirement = Readonly<{
  repo: string
  git: Git
  branch: string
  tip: string
  actor: string
  owner?: string
  issue?: string
  reason: string
  /** An explicit discard's superseding commit, recorded beside the kept or lost tip so a wrong discard can be undone. */
  supersededBy?: string
  /** Read the same eligibility and protections without writing custody or deleting a ref. */
  dryRun?: boolean
  /** A proven worktree-less retained store: its own attached HEAD is not a live checkout (30094). */
  worktreeLess?: boolean
  /** Exact attached checkout retained by the GitSuper detach/delete/restore operation. */
  retainedCheckout?: string
  /**
   * hh#44466 part 4: the environment this branch belongs to, read before the environment is removed. With it, a
   * delete git refuses only for the common dir's `packed-refs.lock` (a sandboxed seat) is filed for the shared-main
   * updater and reported `queued`; the updater proves the environment and the tip's custody itself before it deletes.
   * hh#43896 2c (@cto 1c964529): a `yrd drop --local` has no environment, so `hold` names the common dir and queue
   * whose dropped namespace (`localCustodyRef`) must hold the tip first; the request then rests on that ref.
   */
  queueRefDelete?:
    | Readonly<{ env: RefDeleteEnvLink }>
    | Readonly<{ hold: Readonly<{ commonDirectory: string; queue: string }> }>
  log: Pick<QueueRunLog, "write">
  /** Caller-owned holds, leases and live use, including detached rebase/bisect use.
   * Required: missing or unreadable authority must never mean unprotected.
   * Called again immediately before the conditional ref removal.
   */
  protections(): Promise<readonly string[]>
  disposition:
    | Readonly<{ kind: "merged"; base: string; target: string }>
    | Readonly<{
        kind: "discarded"
        target: string
        targetRef: string
        uniqueCommits: number
        log: Pick<QueueRunLog, "id" | "path">
      }>
    | Readonly<{
        kind: "closed"
        target: string
        store: QueueLocation
        queue: string
        /** The owner's drop of a tip past `recorded`: a cancelled chain's dropped event keeps both and records what
         * the target lacks (30683); a merged chain's retained event keeps the tip, its merged ending `recorded` (30999). */
        advanced?: Readonly<{ recorded: string; ended: "cancelled" | "merged" | "failed" } & Omit<AdvancedDrop, "tip">>
        /** #39255 (@cto b3b69ea0): no origin ref, change chain or target holds the tip, so the dropped event stays in
         * this repo's common git dir under refs/yrd-local/, a namespace no origin fetch mirrors, and nothing is pushed. */
        localCustody?: Readonly<{ commonDirectory: string }>
      }>
    | Readonly<{
        kind: "landed"
        /** Observed origin commit retaining this tip; a root gitlink alone is not custody. */
        target: string
        /** How custody was proven: ancestry, or a rebuilt landing whose patches the target already carries (34265). */
        proof:
          | { kind: "ancestry" }
          | { kind: "content"; via: "patch-id"; keep: Readonly<{ commonDirectory: string; queue: string }> }
      }>
    | Readonly<{
        /** Never held more than the commit that bound it: nothing to keep, so no archive and no event. */
        kind: "unused"
        target: string
      }>
}>

export type LocalBranchRetirementResult = Readonly<{
  /** `queued`: the delete is filed for the shared-main updater at `request`; the branch still exists. */
  outcome: "removed" | "kept" | "failed" | "eligible" | "queued"
  request?: string
  /** The dropped ref that keeps the tip: a queued delete's holder, or a content-proved branch's kept name. */
  held?: string
  archiveRef?: string
  archiveLocation?: "local"
  /** The change chain at origin and the event on it (`tip`) that keeps the removed tip (30683). */
  event?: Readonly<{ ref: string; tip: string }>
  reason: string
  detail?: string
}>

type Kept = { code: "held" | "moved" | "unreached"; detail: string }

/** An observed protection is a kept result; unreadable authority still fails. */
class RetirementKept extends Error {
  constructor(readonly protection: Kept) {
    super(protection.detail)
  }
}

/** One policy for local retirement; git-super owns ref mechanics.
 * Unmerged closed work first writes the event that keeps its exact tip to origin's chain (30683). A tip
 * proven merged into the target needs no custody of its own (ADR-0018 amendment,
 * line 69), so it is removed with no archive ref and no queue write (30683).
 * Remote branch deletion and worktree removal are deliberately outside this operation.
 */
export async function retireLocalBranch(input: LocalBranchRetirement): Promise<LocalBranchRetirementResult> {
  const { repo, git, branch, tip, actor, issue, reason, disposition } = input
  const store = createGitWorktreeStore({
    repo,
    gitProcess: seamProcess(git, repo),
    env: gitTransportEnvironment(globalThis.process.env),
  })
  const retainedMetadata =
    input.retainedCheckout === undefined ? undefined : await inspectCheckoutGitMetadata(input.retainedCheckout)
  let firstProtectionRead = true
  let completedArchive: string | undefined
  // A tip proven in its target needs no custody of its own (30683): reachability() proves it for a merged or
  // landed disposition, and a closed one joins once alreadyMerged reads its ancestry. Nothing here writes an
  // archive; an archive an earlier version left is still read as a completed retirement.
  const provenOnTarget = disposition.kind === "merged" || disposition.kind === "landed"
  // A proven tip writes no archive, so a rerun after its removal finds only the target holding it.
  let completedOnTarget = false
  let writtenArchive: string | undefined
  let archiveLocation: "local" | undefined
  let custody: Dropped | undefined
  let held: Readonly<{ ref: string; oid: string }> | undefined
  let decision: LogRecord | undefined
  const protection = async (): Promise<Kept | undefined> => {
    const firstRead = firstProtectionRead
    firstProtectionRead = false
    if (
      firstRead &&
      (disposition.kind === "merged" || disposition.kind === "landed") &&
      (await refAt(git, `refs/heads/${branch}`)) === undefined
    ) {
      completedArchive = findArchiveRefFor(repo, branch, tip)
      if (completedArchive === undefined) {
        completedOnTarget = provenOnTarget
      } else if ((await refAt(git, completedArchive)) === tip) {
        writtenArchive = completedArchive
        archiveLocation = "local"
      }
    }
    const reasons = await input.protections()
    if (reasons.length > 0) return { code: "held", detail: reasons.join("; ") }
    const saw = await refAt(git, `refs/heads/${branch}`)
    if (completedOnTarget) {
      if (saw !== undefined) return { code: "moved", detail: `branch reappeared at ${saw} after completed retirement` }
    } else if (completedArchive === undefined) {
      if (saw !== tip) return { code: "moved", detail: `branch moved: expected ${tip}, found ${saw ?? "absent"}` }
    } else {
      if (saw !== undefined) return { code: "moved", detail: `branch reappeared at ${saw} after completed retirement` }
      if ((await refAt(git, completedArchive)) !== tip) {
        writtenArchive = undefined
        archiveLocation = undefined
        return {
          code: "moved",
          detail: `completed retirement custody changed: ${completedArchive} no longer holds ${tip}`,
        }
      }
      writtenArchive = completedArchive
      archiveLocation = "local"
    }
    const self = resolve(repo)
    for (const row of await store.list()) {
      if (input.worktreeLess === true && resolve(row.path) === self) continue
      if (retainedMetadata !== undefined && row.branch === `refs/heads/${branch}`) {
        const registered = realpathSync(row.path)
        if (
          registered === retainedMetadata.gitDirectory ||
          (registered !== retainedMetadata.commonDirectory &&
            (await inspectCheckoutGitMetadata(row.path)).gitDirectory === retainedMetadata.gitDirectory)
        ) {
          continue
        }
      }
      if (row.branch === `refs/heads/${branch}`) return { code: "held", detail: `branch is checked out at ${row.path}` }
      if (row.branch === undefined) {
        const operation = worktreeOperationBranch(row.path)
        if (operation?.branch === branch) {
          return { code: "held", detail: `branch is held by ${operation.operation} at ${row.path}` }
        }
      }
    }
    return undefined
  }
  const reachability = async (): Promise<Kept | undefined> => {
    if (disposition.kind === "discarded") {
      if (await isAncestor(git, tip, disposition.target)) {
        return { code: "unreached", detail: `tip ${tip} is contained in ${disposition.target}; use merged retirement` }
      }
    } else if (disposition.kind === "unused") {
      if ((await onlyBoundTo(git, disposition.target, branch, tip)) === undefined) {
        return {
          code: "unreached",
          detail: "its log doesn't show only the commit that bound it to its issue, made on a commit the target has",
        }
      }
    } else if (
      disposition.kind !== "closed" &&
      // A landed tip proven by patch-id (a rebuilt landing: every commit the target lacks has a patch-equivalent
      // commit in its history) carries no ancestry by construction; its caller already proved that, and tree
      // equality alone never reaches here (34265).
      !(disposition.kind === "landed" && disposition.proof.kind === "content") &&
      !(await isAncestor(git, tip, disposition.target))
    ) {
      return { code: "unreached", detail: `tip ${tip} is not merged into ${disposition.target}` }
    }
    return undefined
  }
  const formatKept = (kept: Kept): LocalBranchRetirementResult => {
    const detail = writtenArchive === undefined ? `${kept.detail}; branch kept` : kept.detail
    return {
      outcome: "kept",
      ...(writtenArchive === undefined ? {} : { archiveRef: writtenArchive }),
      // The closed disposition now carries the callers that once used landed and archived, so it reports the code too.
      reason: disposition.kind === "merged" ? detail : kept.code,
      detail,
    }
  }
  let result: LocalBranchRetirementResult
  try {
    if (actor.trim() === "" || reason.trim() === "") {
      if (disposition.kind === "discarded") {
        throw new RetirementKept({ code: "held", detail: "discard requires an actor and reason" })
      }
      throw new Error("retirement requires an actor and reason")
    }
    await git(["check-ref-format", "--branch", branch])
    if (disposition.kind === "merged") {
      const mergeBase = (await git(["merge-base", disposition.base, tip])).trim()
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(mergeBase)) {
        throw new Error(`cannot resolve merge base between ${disposition.base} and ${tip}`)
      }
      const components = await changedCommitGitlinks(seamProcess(git, repo), repo, mergeBase, tip)
      if (components.length > 0) {
        input.log.write({
          kind: "warning",
          branch,
          scope: "local-branch-retirement",
          reason:
            `Component branches left unchanged for ${components.map((entry) => entry.path).join(", ")}: ` +
            `submission records no author branch names (repository ${repo}, commit ${tip}); component refs were not inspected.`,
        })
      }
    }
    let kept = await protection()
    if (kept === undefined) kept = await reachability()
    const alreadyMerged =
      kept === undefined && disposition.kind === "closed" && (await isAncestor(git, tip, disposition.target))
    if (
      kept === undefined &&
      !input.dryRun &&
      disposition.kind === "closed" &&
      !alreadyMerged &&
      disposition.localCustody
    ) {
      custody = await writeLocalCustody(git, disposition.localCustody.commonDirectory, {
        queue: disposition.queue,
        branch,
        tip,
        actor,
        ...(issue === undefined ? {} : { issue }),
        reason,
        ...(disposition.advanced === undefined ? {} : { recorded: disposition.advanced.recorded }),
      })
    } else if (kept === undefined && !input.dryRun && disposition.kind === "closed" && !alreadyMerged) {
      // The event that keeps the exact tip is on origin's chain before the local name can go (30683).
      const advanced = disposition.advanced
      custody = await drop(disposition.store, {
        queue: disposition.queue,
        branch,
        by: actor,
        issue,
        note: reason,
        local: {
          tip,
          ...(advanced === undefined
            ? {}
            : { advanced: { uniqueCommits: advanced.uniqueCommits, target: advanced.target } }),
        },
      })
    }
    if (
      kept === undefined &&
      !input.dryRun &&
      !completedOnTarget &&
      disposition.kind === "landed" &&
      disposition.proof.kind === "content"
    ) {
      try {
        held = await holdDroppedTip(git, disposition.proof.keep.commonDirectory, {
          queue: disposition.proof.keep.queue,
          branch,
          tip,
          actor,
          ...(issue === undefined ? {} : { issue }),
          reason,
        })
      } catch (cause) {
        throw new RetirementKept({ code: "held", detail: cause instanceof Error ? cause.message : String(cause) })
      }
    }
    if (kept === undefined && !input.dryRun && disposition.kind === "discarded") {
      try {
        decision = input.log.write({
          kind: "local-branch-retirement",
          intent: "local-discard",
          repo,
          branch,
          head: tip,
          actor,
          issue,
          reason,
          target: disposition.target,
          targetRef: disposition.targetRef,
          uniqueCommits: disposition.uniqueCommits,
          ...(input.supersededBy === undefined ? {} : { supersededBy: input.supersededBy }),
          pid: process.pid,
        })
        const fd = openSync(disposition.log.path, "r")
        try {
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
      } catch (cause) {
        throw new RetirementKept({
          code: "held",
          detail: `discard decision could not be synced in ${disposition.log.path}: ${String(cause)}`,
        })
      }
    }
    if (kept === undefined) kept = await protection()
    if (kept === undefined && (completedArchive !== undefined || completedOnTarget)) kept = await reachability()
    if (kept !== undefined) {
      result = formatKept(kept)
    } else if (input.dryRun) {
      result = {
        outcome: "eligible",
        ...(completedArchive === undefined ? {} : { archiveRef: completedArchive }),
        reason,
      }
    } else if (completedOnTarget) {
      result = {
        outcome: "removed",
        reason,
        detail: `already retired: ${disposition.target} holds ${tip} and the branch is absent; this run deleted no ref`,
      }
    } else if (completedArchive !== undefined) {
      result = {
        outcome: "removed",
        archiveRef: completedArchive,
        ...(archiveLocation === undefined ? {} : { archiveLocation }),
        reason,
        detail: `already retired: ${completedArchive} holds ${tip}; this run deleted no ref`,
      }
    } else {
      const removal = await store.removeBranch({
        branch,
        tip,
        ...(held === undefined ? {} : { verify: held }),
        ...(input.retainedCheckout === undefined ? {} : { retainedCheckout: input.retainedCheckout }),
        ...(input.queueRefDelete === undefined ? {} : { deferral: refDeleteDeferral(input, input.queueRefDelete) }),
        beforeRemove: async () => {
          // An unused branch is proved by its log, which can grow and still come back to the same tip.
          const refusal = (await protection()) ?? (disposition.kind === "unused" ? await reachability() : undefined)
          if (refusal !== undefined) throw new RetirementKept(refusal)
          if (held !== undefined) {
            const alias = await aliasAt(git, held.ref)
            const holder = alias === undefined ? await refAt(git, held.ref) : `an alias of ${alias}`
            if (holder !== held.oid) {
              throw new RetirementKept({
                code: "moved",
                detail: `${held.ref} reads ${holder ?? "absent"}, not the ${held.oid} that keeps ${tip}`,
              })
            }
          }
          if (disposition.kind === "discarded") {
            try {
              const rows = readRunLog(dirname(disposition.log.path), disposition.log.id)
              if (decision === undefined || !rows.some((row) => JSON.stringify(row) === JSON.stringify(decision))) {
                throw new Error("exact decision row is missing or differs")
              }
            } catch (cause) {
              throw new RetirementKept({
                code: "held",
                detail: `discard decision readback in ${disposition.log.path}: ${String(cause)}`,
              })
            }
          }
          if (custody === undefined || disposition.kind !== "closed") return
          if (disposition.localCustody) {
            const held = await readLocalCustody(git, disposition.localCustody.commonDirectory, custody.ref)
            if (held?.event !== custody.event || !held.parents.includes(tip)) {
              throw new RetirementKept({
                code: "moved",
                detail: `${custody.ref} in ${disposition.localCustody.commonDirectory}: expected event ${custody.event} keeping ${tip}; read ${held?.event ?? "absent"}`,
              })
            }
            return
          }
          // The shared chain readback: a chain that no longer keeps the tip keeps the branch (30683).
          await readKeptCustody(disposition.store, {
            queue: disposition.queue,
            branch,
            ref: custody.ref,
            event: custody.event,
            keeps:
              disposition.advanced === undefined || disposition.advanced.ended === "merged"
                ? [tip]
                : [disposition.advanced.recorded, tip],
          }).catch((cause: unknown) => {
            if (cause instanceof ChainCustodyMismatch) {
              throw new RetirementKept({ code: "moved", detail: cause.message })
            }
            throw cause
          })
        },
      })
      result =
        removal.kind === "queued"
          ? {
              outcome: "queued",
              request: removal.request,
              ...(removal.held === undefined ? {} : { held: removal.held }),
              ...(custody === undefined ? {} : { event: { ref: custody.ref, tip: custody.event } }),
              reason,
              detail:
                `queued for the shared-main updater: git could not create ${removal.lock}, so the delete of ` +
                `refs/heads/${branch} at ${tip} ${removal.alreadyStood ? "already stands" : "was filed"} at ${removal.request}; ` +
                (removal.held === undefined
                  ? "the branch stays until the updater proves its custody and deletes it"
                  : `${removal.held} holds the tip, and the branch stays until the updater proves that hold and deletes the name`),
            }
          : {
              outcome: "removed",
              ...(held === undefined ? {} : { held: held.ref }),
              ...(custody === undefined ? {} : { event: { ref: custody.ref, tip: custody.event } }),
              ...(archiveLocation === undefined ? {} : { archiveLocation }),
              reason,
            }
    }
  } catch (error) {
    if (error instanceof RetirementKept) {
      result = formatKept(error.protection)
    } else {
      result = {
        outcome: "failed",
        ...(writtenArchive === undefined ? {} : { archiveRef: writtenArchive }),
        ...(archiveLocation === undefined ? {} : { archiveLocation }),
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }
  // A failed journal write must propagate, never relabel an already removed ref as kept.
  input.log.write({
    kind: "local-branch-retirement",
    repo,
    branch,
    head: tip,
    actor,
    owner: input.owner,
    issue,
    ...(input.supersededBy === undefined ? {} : { supersededBy: input.supersededBy }),
    ...(result.archiveRef === undefined ? {} : { archive: result.archiveRef }),
    ...(result.request === undefined ? {} : { request: result.request }),
    ...(result.held === undefined ? {} : { held: result.held }),
    reason: result.reason,
    ...(result.detail === undefined ? {} : { detail: result.detail }),
    outcome: result.outcome,
  })
  return result
}

/** #39255: where a drop that must not publish keeps its tip — the author repo's common git dir, outside refs/yrd/,
 * which mirrors origin. One ref per branch; a later drop of the same name chains onto the earlier event. */
export function localCustodyRef(queue: string, branch: string): string {
  return `refs/yrd-local/${queue}/dropped/${branch}`
}

const LOCAL_CUSTODY_IDENTITY = ["-c", "user.name=yrd", "-c", "user.email=yrd@local.invalid"] as const

/** Write the dropped event as a commit whose parents keep the tip (and the recorded commit of an advanced drop),
 * then move the custody ref to it only if the ref still reads what this writer saw. Nothing is pushed. */
async function writeLocalCustody(
  git: Git,
  commonDirectory: string,
  event: Readonly<{
    queue: string
    branch: string
    tip: string
    actor: string
    issue?: string
    reason: string
    recorded?: string
  }>,
): Promise<Dropped> {
  const ref = localCustodyRef(event.queue, event.branch)
  const at = ["--git-dir", commonDirectory] as const
  const previous = (await readLocalCustody(git, commonDirectory, ref))?.event
  const keeps = [event.tip, ...(event.recorded === undefined || event.recorded === event.tip ? [] : [event.recorded])]
  const body = JSON.stringify({
    type: "dropped",
    location: "local",
    queue: event.queue,
    branch: event.branch,
    commit: event.tip,
    by: event.actor,
    ...(event.issue === undefined ? {} : { issue: event.issue }),
    reason: event.reason,
    ...(event.recorded === undefined ? {} : { recorded: event.recorded }),
    at: new Date().toISOString(),
  })
  const tree = (await git([...at, "rev-parse", `${event.tip}^{tree}`])).trim()
  const parents = [...keeps, ...(previous === undefined ? [] : [previous])].flatMap((parent) => ["-p", parent])
  const message = `yrd local drop ${event.branch}\n\n${body}`
  const commit = (await git([...LOCAL_CUSTODY_IDENTITY, ...at, "commit-tree", tree, ...parents, "-m", message])).trim()
  // The all-zero old value means "must not exist yet", so two writers cannot both start this branch's custody. The
  // reflog names who dropped it and why (@cto 1c964529); git keeps no reflog under refs/yrd-local/ unless asked.
  await git([
    ...at,
    "update-ref",
    "--no-deref",
    "--create-reflog",
    "-m",
    `yrd local drop ${event.branch} by ${event.actor}: ${event.reason}`,
    ref,
    commit,
    previous ?? "0".repeat(commit.length),
  ])
  return { queue: event.queue, branch: event.branch, head: event.tip, ref, event: commit }
}

/** What removeBranch files a refused delete on: the branch's environment, or the dropped ref holdDroppedTip writes. */
function refDeleteDeferral(
  input: LocalBranchRetirement,
  queue: NonNullable<LocalBranchRetirement["queueRefDelete"]>,
): Parameters<ReturnType<typeof createGitWorktreeStore>["removeBranch"]>[0]["deferral"] {
  const { git, branch, tip, actor, issue, reason } = input
  if ("env" in queue) return { requester: actor, reason, env: queue.env }
  const event = { queue: queue.hold.queue, branch, tip, actor, ...(issue === undefined ? {} : { issue }), reason }
  return {
    requester: actor,
    reason,
    hold: async () => (await holdDroppedTip(git, queue.hold.commonDirectory, event)).ref,
  }
}

/** Why this branch's dropped ref can't keep a commit: it is an alias, or a dropped ref above or below takes its place. */
export async function droppedRefRefusal(git: Git, queue: string, branch: string): Promise<string | undefined> {
  const ref = localCustodyRef(queue, branch)
  const alias = await aliasAt(git, ref)
  if (alias !== undefined) return `${ref} is an alias of ${alias} and keeps no commit itself`
  const parts = branch.split("/")
  const above = parts.slice(1).map((_, end) => localCustodyRef(queue, parts.slice(0, end + 1).join("/")))
  const names = (await git(["for-each-ref", "--format=%(refname)", ref, ...above])).split("\n")
  const taken = names.find((name) => above.includes(name) || name.startsWith(`${ref}/`))
  return taken === undefined ? undefined : `${taken} leaves no room for ${ref}`
}

/**
 * hh#43896 2c (@cto 1c964529): before a sandboxed seat queues a branch delete, the dropped namespace holds the tip, so
 * the shared-main updater has a durable holder to prove. A dropped event that already keeps the tip (this drop's own
 * local custody) is that holder; otherwise one is written, chained onto any earlier drop of the name. Creating the
 * loose ref takes no packed-refs.lock. A write that fails is loud, naming the ref's path, and nothing is queued.
 */
async function holdDroppedTip(
  git: Git,
  commonDirectory: string,
  event: Readonly<{ queue: string; branch: string; tip: string; actor: string; issue?: string; reason: string }>,
): Promise<Readonly<{ ref: string; oid: string }>> {
  const ref = localCustodyRef(event.queue, event.branch)
  try {
    const refusal = await droppedRefRefusal(git, event.queue, event.branch)
    if (refusal !== undefined) throw new Error(refusal)
    // The exact ref, as the updater reads it: for-each-ref would also match a dropped ref below this name.
    const held = await refAt(git, ref)
    if (held !== undefined && (await isAncestor(git, event.tip, held))) return { ref, oid: held }
    return { ref, oid: (await writeLocalCustody(git, commonDirectory, event)).event }
  } catch (cause) {
    throw new Error(
      `could not hold ${event.tip} at ${join(commonDirectory, ref)}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}; branch ${event.branch} kept and no delete queued`,
      { cause },
    )
  }
}

async function readLocalCustody(
  git: Git,
  commonDirectory: string,
  ref: string,
): Promise<Readonly<{ event: string; parents: readonly string[] }> | undefined> {
  const at = ["--git-dir", commonDirectory] as const
  const event = (await git([...at, "for-each-ref", "--format=%(objectname)", ref])).trim()
  if (event === "") return undefined
  const parents = (await git([...at, "rev-list", "--parents", "-n", "1", event])).trim().split(/\s+/u).slice(1)
  return { event, parents }
}
