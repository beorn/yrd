/** End an open event change, then retire its remote branch without delaying the ending. */
import { shellQuote } from "git-super/shell-command"
import { changeInput, changesRef, decide, isOpen, project, queueFormat, queueRef, readEventQueue } from "./events.ts"
import { readEventChain } from "./event-read.ts"
import {
  Conflict,
  createEventStore,
  isAncestor,
  openEvents,
  readRemoteCommit,
  runnerFor,
  selectionFor,
  type Git,
} from "./git.ts"
import { retireOriginBranch } from "./origin-branch-retirement.ts"

export type WithdrawRequest = Readonly<{
  branch: string
  target: Readonly<{ remote: string; branch: string }>
  by: string
  reason?: string
  recipient?: string
  /** A local request's own head; a mismatch is a stale request and is refused by name, never applied to a later one. */
  expectedHead?: string
  protections?: (head: string, issue?: string) => Promise<readonly string[]>
  /** The caller's checkout, whose tracking ref goes with the origin retirement (31457). */
  trackingRepo?: string
  /** Runs once the cancelled event is published, before the origin branch is retired, so a running check can stop. */
  onCancelled?: (branch: string, head: string) => void | Promise<void>
}>

export type WithdrawnChange = Readonly<{
  branch: string
  head: string
  record: string
  remoteRemoved: boolean
  recovery?: string
  retirementError?: string
}>
export type Withdrawn = Readonly<{ branch: string; queue: string; withdrawn: readonly WithdrawnChange[] }>
export class NothingToWithdraw extends Error {
  constructor(
    message?: string,
    readonly ended?: true,
    /** The commit that put the change on the queue's branch, when it ended by merging. */
    readonly merge?: string,
  ) {
    super(message)
  }
}

/**
 * #44393 (@cto post-merge review of 8e3b8aa, 2026-12-11): a state the next round can find different — a landing in
 * progress, a branch ref the queue has not caught up with, or a remote read that failed. The consumer leaves the
 * request standing and retries it, bounded; only a final refusal settles it.
 */
export class WithdrawDeferred extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WithdrawDeferred"
  }
}

export async function withdraw(git: Git, remote: string, request: WithdrawRequest): Promise<Withdrawn> {
  const root = (await git(["rev-parse", "--show-toplevel"])).trim()
  const queue = request.target.branch
  // #40878 B3: the runner's backend, so the withdraw's event writes use the runner's env, never process.env.
  const store = createEventStore(root, remote, selectionFor(git), runnerFor(git).backend)
  if ((await queueFormat(store, queue)) !== "event") {
    throw new Error(`${remote}#${queue} uses a legacy Record ref; expected ${queueRef(queue)}`)
  }
  const queueTip = (await readEventQueue(store, queue)).tip
  const ref = changesRef(queue, request.branch)
  const chain = await openEvents({ ...store, ref, writer: request.by })
  const tip = await chain.head()
  if (tip === null) throw new NothingToWithdraw(`${request.branch} on ${queue}: no event change at ${ref}`)
  const history = await readEventChain(chain)
  const state = project(history, ref, root)
  if (!isOpen(state.status)) {
    // Withdrawal ends open work; terminal retirement preserves its existing ending.
    const event = state.ending?.id ?? tip
    const merge = state.status === "merged" ? state.merge : undefined
    throw new NothingToWithdraw(
      `${request.branch} on ${queue}: already ${merge === undefined ? `ended ${state.status} at ${event}` : `merged at ${merge} (event ${event})`}`,
      true,
      merge,
    )
  }
  if (state.status === "merging") {
    throw new WithdrawDeferred(`${request.branch} on ${queue}: landing in progress at ${tip}; retry after it settles`)
  }
  const head = state.commit
  if (head === undefined) throw new Error(`${ref}@${tip}: open change has no submitted commit`)
  if (request.expectedHead !== undefined && request.expectedHead !== head) {
    throw new Error(
      `${request.branch} on ${queue}: the withdraw request names ${request.expectedHead}, but the open change is at ${head}; a stale request cannot withdraw a later submission`,
    )
  }
  const branchRef = `refs/heads/${request.branch}`
  const fetchRefs = store.backend.fetchRefs
  if (fetchRefs === undefined) throw new Error("Gitomic backend lacks fetchRefs for withdrawal branch lease")
  let branchHead: string | undefined
  try {
    branchHead = (await fetchRefs(root, branchRef, remote)).get(branchRef)
  } catch (cause) {
    throw new WithdrawDeferred(
      `${request.branch} on ${queue}: could not read ${branchRef} at ${remote} to withdraw: ${String(cause)}`,
    )
  }
  if (branchHead !== head) {
    throw new WithdrawDeferred(
      `${branchRef} at ${remote}: expected submitted head ${head}, found ${branchHead ?? "absent"}; the next round re-reads it`,
    )
  }
  const input = changeInput("cancelled", {
    queueTip,
    at: new Date(),
    commit: head,
    by: request.by,
    ...(request.recipient === undefined ? {} : { recipient: request.recipient }),
    reason: "withdrawn",
    title: `${request.by} withdrew ${request.branch} from ${queue}`,
    ...(request.reason === undefined ? {} : { content: request.reason }),
  })
  let result
  try {
    result = await chain.append(decide(history, input), {
      expect: tip,
      also: [{ ref: branchRef, expect: head, oid: head }],
    })
  } catch (cause) {
    if (!(cause instanceof Conflict)) throw cause
    // Not deferred: an old request that names no commit would come back next round and end a newer submit.
    throw new Error(
      `${request.branch} on ${queue}: this change or its branch was written to in the same moment; run it again`,
      { cause },
    )
  }
  const record = result.events.findLast((event) => event.type === "cancelled")?.id
  if (record === undefined) throw new Error(`${ref} in ${root}: withdrawal published no cancelled event`)
  await request.onCancelled?.(request.branch, head)
  let recovery: string | undefined
  let retirementError: string | undefined
  let remoteRemoved = false
  try {
    const protections = request.protections
    const reasons = await protections?.(head, state.issue)
    if (reasons !== undefined && reasons.length > 0) throw new Error(`kept: ${reasons.join("; ")}`)
    const target = await readRemoteCommit(git, remote, `refs/heads/${queue}`)
    if (target === undefined) throw new Error(`published main ${remote}#${queue} is missing`)
    if (!(await isAncestor(git, head, target))) {
      // The withdrawal event keeps the head as a Git parent, so the chain fetches it back (30683).
      // Reusing the original name preserves the change and its issue binding on submit.
      const at = `git -C ${shellQuote(root)}`
      recovery = `${at} fetch ${shellQuote(remote)} ${shellQuote(ref)} && ${at} branch ${shellQuote(request.branch)} ${shellQuote(head)}`
    }
    await retireOriginBranch(store, {
      branch: request.branch,
      head,
      authority: { kind: "event", ref, tip: record },
      protections: protections === undefined ? undefined : () => protections(head, state.issue),
      ...(request.trackingRepo === undefined ? {} : { trackingRepo: request.trackingRepo }),
    })
    remoteRemoved = true
  } catch (cause) {
    retirementError = `${root} at ${remote}#${queue}, ${branchRef}@${head}: withdrawal completed; retirement incomplete: ${String(cause)}`
  }
  return {
    branch: request.branch,
    queue,
    withdrawn: [{ branch: request.branch, head, record, remoteRemoved, recovery, retirementError }],
  }
}
