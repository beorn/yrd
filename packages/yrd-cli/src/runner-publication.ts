/** The runner's one remote health claim. Change facts never read this ref. */
import { hostname } from "node:os"
import { shellQuote } from "git-super/shell-command"
import {
  formatRunnerClaim,
  judgeRunnerClaim,
  judgeRunnerDeadline,
  judgeRunnerDue,
  parseRunnerClaim,
  readRemoteCommit,
  runnerRef,
  type Git,
  type RunnerClaim,
  type RunnerDeadlineJudgment,
  type RunnerDueJudgment,
} from "@yrd/queue-core"
import { pidPresence, processStartIdentity } from "@yrd/process"

type Trailers = Readonly<
  {
    Runner: string
    Started: string
    At: string
    Beat: string
    State: RunnerClaim["state"]
    Holding?: string
    Since: string
    Deadline?: string
    Due?: string
    Round?: string
    Candidates?: string
    Boot?: string
    PidNamespace?: string
    StartTick?: string
  } & Record<string, string | undefined>
>

export type PublishedRunner = Readonly<{
  signal: "fresh" | "silent" | "absent" | "not-fetched" | "unreadable"
  claim?: Trailers
  phase?: RunnerDeadlineJudgment
  round?: RunnerDueJudgment
  /** Newer append-only trailer names this reader preserved but cannot judge. */
  unjudgedTrailers?: readonly string[]
  /** Acquisition and claim failures say where the reader looked and why it could not answer. */
  why?: string
}>

function trailers(claim: RunnerClaim): Trailers {
  const unknown = Object.fromEntries(
    (claim.unknownTrailers ?? []).map((line) => {
      const colon = line.indexOf(": ")
      return [line.slice(0, colon), line.slice(colon + 2)]
    }),
  )
  return {
    Runner: `${claim.host}/${String(claim.pid)}`,
    Started: claim.started,
    At: claim.at,
    Beat: `${String(claim.beatMs)}ms`,
    State: claim.state,
    ...(claim.holding === undefined ? {} : { Holding: claim.holding }),
    Since: claim.since,
    ...(claim.deadline === undefined ? {} : { Deadline: claim.deadline }),
    ...(claim.due === undefined ? {} : { Due: claim.due, Round: claim.round, Candidates: String(claim.candidates) }),
    ...(claim.boot === undefined ? {} : { Boot: claim.boot }),
    ...(claim.pidNamespace === undefined ? {} : { PidNamespace: claim.pidNamespace }),
    ...(claim.startTick === undefined ? {} : { StartTick: String(claim.startTick) }),
    ...unknown,
  }
}

async function claimAt(git: Git, oid: string, ref: string): Promise<RunnerClaim> {
  const ancestry = (await git(["rev-list", "--parents", "-n", "1", oid])).trim().split(/\s+/u)
  if (ancestry.length !== 1 || ancestry[0] !== oid) {
    throw new Error(`${ref} at ${oid}: runner claim must be a parentless root commit`)
  }
  return parseRunnerClaim(await git(["show", "-s", "--format=%B", oid]))
}

type ObjectPresence =
  | { readonly kind: "present" }
  | { readonly kind: "missing" }
  | { readonly kind: "indeterminate"; readonly why: string }

const PRESENCE_QUERY = "git cat-file --batch-check=%(objectname) %(objecttype)"

/**
 * Whether this repository already holds the object, without touching the network.
 *
 * `git cat-file --batch-check` ANSWERS for an object it does not hold (`<oid> missing`), so
 * absence is data rather than an exception. A command failure or an answer we cannot parse is an
 * INDETERMINATE query: a permission, corruption or transport fault must never be read as absence,
 * because absence licenses a network fetch and an "unreadable: not fetched" cause (#27264). Same
 * plumbing contract as `yrd-queue-core/src/drafts.ts` presentCommits.
 */
async function objectPresence(git: Git, oid: string): Promise<ObjectPresence> {
  const query = `${PRESENCE_QUERY} (stdin: ${oid})`
  let answer: string
  try {
    answer = await git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${oid}\n`)
  } catch (error) {
    return {
      kind: "indeterminate",
      why: `${query} failed for ${oid}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const [name, type] = answer.trim().split(/\s+/u)
  if (name !== oid) {
    return { kind: "indeterminate", why: `${query} answered ${JSON.stringify(answer.trim())} for ${oid}` }
  }
  if (type === "commit") return { kind: "present" }
  if (type === "missing") return { kind: "missing" }
  return { kind: "indeterminate", why: `${query} answered ${JSON.stringify(answer.trim())} for ${oid}` }
}

/**
 * The tip comes from the ls-remote listing of the queue prefix, and the runner
 * ref is deliberately kept out of the fetched queue refs, so its object may
 * never have arrived locally. Acquire the ref once before reading a missing
 * object, using the acquired OID: a parentless heartbeat can replace the
 * advertised tip between listing and fetch without bringing the old object.
 */
export async function readPublishedRunner(
  git: Git,
  repo: string,
  queue: string,
  remote: string,
  tip: string | undefined,
  now: Date = new Date(),
): Promise<PublishedRunner> {
  const ref = runnerRef(queue)
  if (tip === undefined) return { signal: "absent", why: `${remote} ${ref} is absent` }
  const fetchCommand = `git -C ${shellQuote(repo)} fetch ${shellQuote(remote)} ${shellQuote(ref)}`
  let readTip = tip
  const initial = await objectPresence(git, tip)
  if (initial.kind === "indeterminate") {
    return { signal: "unreadable", why: `${remote} ${ref} at ${tip} could not be read: ${initial.why}` }
  }
  if (initial.kind === "missing") {
    const missing = `${remote} ${ref} advertised ${tip}: ${PRESENCE_QUERY} (stdin: ${tip}) found the object missing locally`
    try {
      const acquired = await readRemoteCommit(git, remote, ref)
      if (acquired === undefined) {
        return { signal: "absent", why: `${missing}; ${fetchCommand} succeeded but the ref is now absent` }
      }
      readTip = acquired
    } catch (error) {
      return {
        signal: "not-fetched",
        why: `${missing}; ${fetchCommand} failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
    const afterFetch = await objectPresence(git, readTip)
    if (afterFetch.kind === "indeterminate") {
      return {
        signal: "unreadable",
        why: `${missing}; ${fetchCommand} succeeded with acquired object ${readTip}; object query failed: ${afterFetch.why}`,
      }
    }
    if (afterFetch.kind === "missing") {
      return {
        signal: "not-fetched",
        why: `${missing}; ${fetchCommand} succeeded with acquired object ${readTip}; ${PRESENCE_QUERY} (stdin: ${readTip}) found it missing locally`,
      }
    }
  }
  try {
    const claim = await claimAt(git, readTip, ref)
    const verdict = judgeRunnerClaim(claim, now)
    const phase = judgeRunnerDeadline(claim, now)
    const round = judgeRunnerDue(claim, now)
    const unjudgedTrailers = claim.unknownTrailers?.map((line) => line.slice(0, line.indexOf(": ")))
    const unjudged = unjudgedTrailers === undefined ? {} : { unjudgedTrailers }
    return verdict.status === "unreadable"
      ? {
          signal: "unreadable",
          claim: trailers(claim),
          phase,
          round,
          ...unjudged,
          why: `${remote} ${ref} at ${readTip}: ${verdict.reason}`,
        }
      : { signal: verdict.status, claim: trailers(claim), phase, round, ...unjudged }
  } catch (error) {
    return {
      signal: "unreadable",
      why: `${remote} ${ref} at ${readTip} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Whether the queue's runner — the process that writes the round journals — is
 * still alive, judged ONLY from the claim this reader already trusts.
 *
 * The projection reader (28918) is handed this verdict as a plain fact, because
 * the core must not import the process package to learn it. "dead" licenses a
 * repair: a round whose writer is gone can never grow its journal again.
 * Everything unproven — a claim from another host, a claim that records no start
 * identity, a start identity this host cannot read — is "unknown", which
 * licenses nothing.
 */
export type RunnerLiveness =
  | { readonly kind: "live"; readonly pid: number; readonly why: string }
  | { readonly kind: "dead"; readonly pid: number; readonly why: string }
  | { readonly kind: "unknown"; readonly why: string }

/**
 * Judge the runner claim's liveness with the comparison runner recovery already
 * makes ({@link RunnerPublisher.inspect}): a pid that is gone, or whose start
 * identity differs from the claim's, means the runner died — the same number is
 * a REUSED pid, not the writer.
 */
export async function readRunnerLiveness(
  git: Git,
  repo: string,
  queue: string,
  remote: string,
  tip: string | undefined,
): Promise<RunnerLiveness> {
  const ref = runnerRef(queue)
  const published = await readPublishedRunner(git, repo, queue, remote, tip)
  const claim = published.claim
  if (claim === undefined) {
    return { kind: "unknown", why: published.why ?? `${remote} ${ref} carries no claim to judge the runner by` }
  }
  const slash = claim.Runner.lastIndexOf("/")
  const host = slash < 0 ? "" : claim.Runner.slice(0, slash)
  const pid = Number(claim.Runner.slice(slash + 1))
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { kind: "unknown", why: `${remote} ${ref}: claim names no judgeable pid (${claim.Runner})` }
  }
  if (host !== hostname()) {
    // A pid number and a start tick mean nothing on another machine: proving
    // death from a local /proc read would be guessing.
    return { kind: "unknown", why: `${remote} ${ref}: runner ${claim.Runner} is not on this host` }
  }
  if (pidPresence(pid) === "absent") return { kind: "dead", pid, why: `runner ${claim.Runner}: PID absent` }
  if (claim.Boot === undefined || claim.PidNamespace === undefined || claim.StartTick === undefined) {
    return { kind: "unknown", why: `runner ${claim.Runner}: claim records no start identity to compare` }
  }
  const identity = processStartIdentity(pid)
  if (identity.unreadable !== undefined && identity.unreadable.length > 0) {
    const reason = identity.unreadable.map(({ field, path, code }) => `${field} unreadable at ${path} (${code})`)
    return { kind: "unknown", why: `runner ${claim.Runner}: death unproven: ${reason.join("; ")}` }
  }
  if (identity.boot !== claim.Boot || identity.pidNamespace !== claim.PidNamespace) {
    return { kind: "dead", pid, why: `runner ${claim.Runner}: PID reused (boot or PID namespace differs)` }
  }
  if (identity.tick === undefined) {
    return { kind: "unknown", why: `runner ${claim.Runner}: death unproven: start tick unreadable` }
  }
  if (String(identity.tick) !== claim.StartTick) {
    return { kind: "dead", pid, why: `runner ${claim.Runner}: PID reused (start tick differs)` }
  }
  return { kind: "live", pid, why: `runner ${claim.Runner}: start identity matches a live process` }
}

export class RunnerConflict extends Error {
  constructor(
    readonly other: RunnerClaim,
    readonly ref: string,
  ) {
    super(`${ref}: a fresh second runner ${other.host}/${String(other.pid)} started ${other.started} owns this queue`)
    this.name = "RunnerConflict"
  }
}

/**
 * #42229: the least time between two runner-ref pushes once this runner owns the ref. Each claim restates the
 * whole runner state, so claims that arrive inside the gap coalesce latest-wins. 30 s is far below the smallest
 * phase bound (5 min) and the 180 s of silence a 60 s beat allows a reader before it calls the runner silent.
 */
export const RUNNER_PUBLISH_SPACING_MS = 30_000

/** One runner-ref push attempt, timed: the runner's pushes are outside every round's journal. */
export type RunnerPush = Readonly<{
  ms: number
  state: RunnerClaim["state"]
  /** Claims this push replaced without writing them. */
  coalesced: number
  outcome: "ok" | "failed"
}>

/**
 * #42229: one runner-ref push, recorded where it can be counted. The INFO line stays, but the live runner logs at warn,
 * so the row also goes to the always-written housekeeping journal (logs/post-merge) as an `observation`.
 */
export function recordRunnerPush(
  push: RunnerPush,
  ref: string,
  sinks: Readonly<{
    journal: () => {
      write: (row: { kind: "observation" } & Record<string, string | number | boolean | undefined>) => unknown
    }
    info: ((line: string, fields: Record<string, unknown>) => void) | undefined
    warn: (line: string) => void
  }>,
): void {
  // #43522: the publisher calls onPush outside the push's try and contains a throw here the same way.
  try {
    sinks.journal().write({ kind: "observation", subject: "runner-push", ...push, ref })
  } catch (error) {
    sinks.warn(
      `runner push journal row not written (${error instanceof Error ? error.message : String(error)}); the push itself is unaffected`,
    )
  }
  sinks.info?.(`runner push ${push.outcome} ${String(push.ms)} ms`, { ...push, ref })
}

export type RunnerPublisherOptions = Readonly<{
  /** Least gap between pushes; default {@link RUNNER_PUBLISH_SPACING_MS}. */
  spacingMs?: number
  onPush?: (push: RunnerPush) => void
}>

type Pending = { claim: RunnerClaim; coalesced: number; resolves: (() => void)[] }

/**
 * Serial leased writes of one pending claim, latest-wins, at most one push per spacing once this runner owns the
 * ref (#42229). A claim is written at once while the ref is not yet won, when it is the stopped claim, and when
 * the published claim's deadline or round due would pass inside the gap.
 */
export class RunnerPublisher {
  readonly ref: string
  private tip: string | undefined
  private known = false
  private pending: Pending | undefined
  private running = false
  private published: RunnerClaim | undefined
  private lastPushAt: number | undefined
  private wake: (() => void) | undefined
  private readonly spacingMs: number
  private readonly onPush: ((push: RunnerPush) => void) | undefined
  conflict: RunnerConflict | undefined
  waiting: string | undefined
  owns = false

  constructor(
    private readonly git: Git,
    readonly remote: string,
    readonly queue: string,
    private readonly onStatus: (
      status: { kind: "ok"; at: string } | { kind: "failed" | "waiting"; cause: string; at: string },
    ) => void,
    private readonly onNotice: (line: string) => void,
    private readonly repo: string,
    options: RunnerPublisherOptions = {},
  ) {
    this.ref = runnerRef(queue)
    this.spacingMs = options.spacingMs ?? RUNNER_PUBLISH_SPACING_MS
    this.onPush = options.onPush
  }

  /** Resolves when a write carrying this claim, or a newer one that replaced it, has finished or failed. */
  publish(claim: RunnerClaim): Promise<void> {
    return new Promise((resolve) => {
      if (this.conflict !== undefined) {
        resolve()
        return
      }
      const prior = this.pending
      this.pending = {
        claim,
        coalesced: prior === undefined ? 0 : prior.coalesced + 1,
        resolves: [...(prior?.resolves ?? []), resolve],
      }
      // Re-judge the wait on every claim: a stopped claim, or a clock that moved, may end it now.
      this.wake?.()
      void this.drain()
    })
  }

  /** The claim this publisher last wrote; a caller that must know its own claim landed compares against it (#43531). */
  get publishedClaim(): RunnerClaim | undefined {
    return this.published
  }

  /** How long the pending claim may still wait for the spacing; 0 writes it now. */
  private holdMs(claim: RunnerClaim, now: number): number {
    if (!this.owns || this.lastPushAt === undefined || claim.state === "stopped") return 0
    let until = this.lastPushAt + this.spacingMs
    // Readers judge the published claim's own deadline and round due: a newer claim never waits past either.
    for (const bound of [this.published?.deadline, this.published?.due]) {
      const at = bound === undefined ? Number.NaN : Date.parse(bound)
      if (Number.isFinite(at)) until = Math.min(until, at)
    }
    return Math.max(0, until - now)
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.wake = undefined
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.wake = done
    })
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.pending !== undefined && this.conflict === undefined) {
        const hold = this.holdMs(this.pending.claim, Date.now())
        if (hold > 0) {
          // Re-read after the wait: a newer claim, or the stopped one, may have replaced it.
          await this.sleep(hold)
          continue
        }
        const next = this.pending
        this.pending = undefined
        try {
          const wrote = await this.write(next.claim, next.coalesced)
          if (wrote) this.onStatus({ kind: "ok", at: new Date().toISOString() })
          else {
            this.onStatus({
              kind: "waiting",
              cause: this.waiting ?? "runner claim not yet acquired",
              at: new Date().toISOString(),
            })
          }
        } catch (error) {
          const cause = error instanceof Error ? error.message : String(error)
          if (error instanceof RunnerConflict) this.conflict = error
          this.onNotice(`runner publication failed for ${this.remote}#${this.queue} ${this.ref}: ${cause}`)
          this.onStatus({ kind: "failed", cause, at: new Date().toISOString() })
        } finally {
          for (const resolve of next.resolves) resolve()
        }
      }
      if (this.conflict !== undefined && this.pending !== undefined) {
        const dropped = this.pending
        this.pending = undefined
        for (const resolve of dropped.resolves) resolve()
      }
    } finally {
      this.running = false
    }
  }

  private async inspect(claim: RunnerClaim, current: string | undefined): Promise<boolean> {
    if (current === undefined) {
      this.tip = undefined
      this.known = true
      this.waiting = undefined
      return true
    }
    const unreadable = (cause: string): Error =>
      new Error(
        `${this.ref} at ${current}: cannot take over an unreadable runner claim: ${cause}. ` +
          `After verifying no live runner, run \`git -C ${shellQuote(this.repo)} push ${shellQuote(`--force-with-lease=${this.ref}:${current}`)} ${shellQuote(this.remote)} ${shellQuote(`:${this.ref}`)}\` to remove the claim.`,
      )
    let prior: RunnerClaim
    try {
      prior = await claimAt(this.git, current, this.ref)
    } catch (error) {
      throw unreadable(error instanceof Error ? error.message : String(error))
    }
    if (prior.host === claim.host && prior.pid === claim.pid && prior.started === claim.started) {
      this.tip = current
      this.known = true
      this.waiting = undefined
      return true
    }
    if (prior.state === "stopped") {
      this.onNotice(
        `taking over relinquished runner ${prior.host}/${String(prior.pid)} started ${prior.started} at ${this.ref}`,
      )
      this.tip = current
      this.known = true
      this.waiting = undefined
      return true
    }
    const verdict = judgeRunnerClaim(prior, new Date())
    if (verdict.status === "fresh") {
      if (prior.host !== claim.host) throw new RunnerConflict(prior, this.ref)
      const samePidDomain =
        prior.boot !== undefined &&
        prior.pidNamespace !== undefined &&
        prior.startTick !== undefined &&
        claim.boot !== undefined &&
        claim.pidNamespace !== undefined &&
        claim.startTick !== undefined &&
        prior.boot === claim.boot &&
        prior.pidNamespace === claim.pidNamespace
      if (samePidDomain) {
        if (pidPresence(prior.pid) === "absent") {
          this.onNotice(`taking over dead runner ${prior.host}/${String(prior.pid)} at ${this.ref}: PID absent`)
        } else {
          const identity = processStartIdentity(prior.pid)
          if (
            identity.boot === prior.boot &&
            identity.pidNamespace === prior.pidNamespace &&
            identity.tick !== undefined
          ) {
            if (identity.tick === prior.startTick) throw new RunnerConflict(prior, this.ref)
            this.onNotice(`taking over dead runner ${prior.host}/${String(prior.pid)} at ${this.ref}: PID reused`)
          } else {
            const reason =
              identity.unreadable
                ?.map(({ field, path, code }) => `death unproven: ${field} unreadable at ${path} (${code})`)
                .join("; ") ?? "death unproven: start identity incomplete or changed"
            return this.awaitSilence(current, prior, reason)
          }
        }
      } else {
        return this.awaitSilence(current, prior, "local PID domain or complete identity is unproven")
      }
    }
    if (verdict.status === "unreadable") {
      throw unreadable(verdict.reason)
    }
    if (verdict.status === "silent") {
      this.onNotice(
        `taking over stale runner ${prior.host}/${String(prior.pid)} started ${prior.started} at ${this.ref}`,
      )
    }
    this.tip = current
    this.known = true
    this.waiting = undefined
    return true
  }

  private awaitSilence(current: string, prior: RunnerClaim, reason: string): false {
    const waiting = `${this.ref} at ${current}: waiting for ${prior.host}/${String(prior.pid)} to become silent; ${reason}`
    if (waiting !== this.waiting) this.onNotice(waiting)
    this.waiting = waiting
    this.known = false
    return false
  }

  /**
   * #43522: the push's record is evidence, never its outcome. An observer that throws is warned and contained here,
   * so it cannot turn a landed push into the failed path or skip the lost-response re-read that follows one.
   */
  private recordPush(outcome: RunnerPush["outcome"], claim: RunnerClaim, coalesced: number, started: number): void {
    if (this.onPush === undefined) return
    try {
      this.onPush({ ms: Date.now() - started, state: claim.state, coalesced, outcome })
    } catch (error) {
      this.onNotice(
        `runner push observer failed (${error instanceof Error ? error.message : String(error)}); the push's outcome is unchanged`,
      )
    }
  }

  private async write(claim: RunnerClaim, coalesced: number): Promise<boolean> {
    if (!this.known && !(await this.inspect(claim, await readRemoteCommit(this.git, this.remote, this.ref)))) {
      return false
    }
    const tree = (await this.git(["mktree"], "")).trim()
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(tree)) throw new Error(`git mktree returned ${JSON.stringify(tree)}`)
    const commit = (await this.git(["commit-tree", tree, "-m", formatRunnerClaim(claim)])).trim()
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit)) {
      throw new Error(`git commit-tree returned ${JSON.stringify(commit)}`)
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const expected = this.tip ?? "0".repeat(40)
      const started = Date.now()
      this.lastPushAt = started
      let pushed = false
      let failure: unknown
      try {
        await this.git([
          "push",
          "--porcelain",
          `--force-with-lease=${this.ref}:${expected}`,
          this.remote,
          `${commit}:${this.ref}`,
        ])
        pushed = true
      } catch (error) {
        failure = error
      }
      this.recordPush(pushed ? "ok" : "failed", claim, coalesced, started)
      if (pushed) {
        this.tip = commit
        this.published = claim
        this.owns = true
        return true
      }
      // The push may have landed despite a lost response. A failed lease may
      // also mean a second writer; re-read before deciding either way.
      const current = await readRemoteCommit(this.git, this.remote, this.ref)
      if (current === commit) {
        this.tip = commit
        this.published = claim
        this.owns = true
        return true
      }
      if (current === this.tip) throw failure
      if (!(await this.inspect(claim, current))) return false
    }
    throw new Error(`${this.ref}: leased publication changed four times; retry at the next beat`)
  }
}
