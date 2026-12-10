/**
 * Yrd workflows (hh #42032; @cto e31b58f6, 76b51267, 555ec6b3, 7e1b8acc): a command the queue runs on a merge, as
 * its own supervised child, outside every round. Our GitHub Actions, not a .github/workflows file.
 *
 * - Never awaited by a round, and not bound by the notify entry's 60 s: each workflow declares its own timeout.
 * - Latest-wins per workflow: a newer merge replaces the pending one (journaled as superseded); a running run
 *   finishes, then the newest pending one runs. The pending merge lives in a state file, so it survives a restart.
 * - One lock per repository (a queue workdir belongs to one repository), held for the whole run and taken by the
 *   hand route too, so a hand release and a merge release never overlap. A kernel flock: a holder that dies releases it.
 * - Fail closed: exit 0 is done, 4 pages and carries on, 5 holds with the reason on stdout's last line, and anything
 *   else, a timeout, or a run with no recorded exit pages and holds. A hold blocks every later run until
 *   `yrd workflow clear-hold <name>`, never cleared by a run; it pages once when set.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { type FlockHandle, tryAcquireFlock } from "@bearly/flock"
import { createProcess, shellCommand, type Process } from "@yrd/process"
import { assertWorkflowName, type Workflow } from "./config.ts"
import { clearPages, notePage, unnotePage } from "./queue-pages.ts"

/** The exits a workflow chooses from. Any other exit, and a timeout, pages and holds (@cto 7e1b8acc). */
export const WORKFLOW_EXIT = { done: 0, page: 4, hold: 5 } as const

/** The merge a run is for, as the run gets it on stdin. The product computes its own delta from what it serves. */
export type WorkflowMerge = Readonly<{ repo: string; mergeSha: string; mergedAt: string }>

/**
 * hh #43303 (@cto verdict on a4f71eb5): what a merge's emit returned. `ok: false` names the cause (a normalized
 * token, not prose) and the reason a reader needs; the runner journals it and wakes the supervisor once per cause.
 */
export type EmitOutcome = Readonly<{ ok: true }> | Readonly<{ ok: false; cause: string; reason: string }>

/** One emit refusal as the supervisor is told it: which workflows were waiting on which merge, and why. */
export type WorkflowEmitRefusal = Readonly<{
  workflows: readonly string[]
  repo: string
  mergeSha: string
  mergedAt: string
  cause: string
  reason: string
}>

/** Who started a run: the queue on a merge, or a person through `yrd workflow run`. */
export type WorkflowStarter = "merge" | "hand"

export type WorkflowHold = Readonly<{
  /** When the hold was set. */
  since: string
  reason: string
  /** The merge whose run set it. */
  mergeSha: string
  exit?: number
  timedOut?: boolean
}>

/** A workflow's durable state: what waits, what runs, and whether it is held. One file per workflow. */
export type WorkflowState = Readonly<{
  pending?: WorkflowMerge & Readonly<{ queuedAt: string }>
  running?: WorkflowMerge & Readonly<{ startedAt: string; by: WorkflowStarter; startedBy?: string; pid?: number }>
  hold?: WorkflowHold
  /**
   * The last clear of this workflow's hold (#43303, @cto 740d14ea). It names the resume event: one id per clear, so a
   * second hold-and-clear of the same pending merge fires again instead of colliding with the first clear's disposed row.
   */
  lastClear?: Readonly<{ at: string; by: string }>
}>

/**
 * The resume event id one clear owns (#43303, @cto 740d14ea): the pending merge's sha plus the clear's instant,
 * compacted to 20 characters so the 40-char sha leaves the whole id under the inbox's 80-byte bound. Two clears of the
 * same pending merge therefore name two events; passes within one clear share one and dedupe.
 */
function resumeEventId(mergeSha: string, clearedAt: string): string {
  return `${mergeSha}-resume-${clearedAt.replace(/[-:.]/gu, "")}`
}

export type WorkflowOutcome = "done" | "page" | "hold" | "page-and-hold"

/** One journal row; the service writes these through its own log, which adds the instant. */
export type WorkflowJournalRow =
  | Readonly<{ kind: "workflow-queued"; workflow: string } & WorkflowMerge>
  | Readonly<{ kind: "workflow-superseded"; workflow: string; repo: string; mergeSha: string; by: string }>
  | Readonly<
      {
        kind: "workflow-started"
        workflow: string
        by: WorkflowStarter
        /** A hand run's authenticated starting seat; absent on merge runs (@cto 5678640d). */
        startedBy?: string
        startedAt: string
        lockWaitMs: number
        pid?: number
      } & WorkflowMerge
    >
  | Readonly<
      {
        kind: "workflow-exit"
        workflow: string
        by: WorkflowStarter
        startedBy?: string
        startedAt: string
        exit: number
        timedOut: boolean
        outcome: WorkflowOutcome
        reason?: string
        ms: number
      } & WorkflowMerge
    >
  | Readonly<{ kind: "workflow-held"; workflow: string; repo: string; mergeSha: string; reason: string }>
  | Readonly<{ kind: "workflow-hold-cleared"; workflow: string; by: string; heldMs: number; mergeSha: string }>
  | Readonly<{ kind: "workflow-page-failed"; workflow: string; mergeSha: string; error: string }>
  /**
   * hh #43303 (@cto verdict on a4f71eb5): the merge's `yrd.queue.merged` event could not be appended to the
   * habitat's inbox. Named for every workflow waiting on that merge; the page that wakes the supervisor goes out
   * once per cause (queue-pages.ts), and the next pass re-emits by itself.
   */
  | Readonly<{
      kind: "workflow-emit-refused"
      workflows: readonly string[]
      repo: string
      mergeSha: string
      mergedAt: string
      cause: string
      reason: string
    }>

/** What a page says: which workflow, for which merge, and why. Delivered through the declaration's notify entries. */
export type WorkflowPage = Readonly<{
  workflow: string
  repo: string
  mergeSha: string
  mergedAt: string
  /** `page` carries on; `hold` stops every later run until clear-hold. */
  outcome: "page" | "hold"
  reason: string
  exit?: number
  timedOut?: boolean
}>

export function workflowsDirectory(workdir: string): string {
  return join(workdir, "workflows")
}

function statePath(workdir: string, name: string): string {
  // Every read and write of one workflow's state comes through here, so the slug rule holds for each verb.
  assertWorkflowName(name, "workflow")
  return join(workflowsDirectory(workdir), `${name}.json`)
}

/** The one lock per repository: a workdir belongs to one repository, so the lock lives beside its workflows. */
export function workflowLockPath(workdir: string): string {
  return join(workflowsDirectory(workdir), "repository.lock")
}

export function readWorkflowState(workdir: string, name: string): WorkflowState {
  let text: string
  try {
    text = readFileSync(statePath(workdir, name), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw error
  }
  // A state file this module wrote and cannot read is a fault to name, never an empty state to run past.
  return JSON.parse(text) as WorkflowState
}

function writeWorkflowState(workdir: string, name: string, state: WorkflowState): void {
  mkdirSync(workflowsDirectory(workdir), { recursive: true })
  const path = statePath(workdir, name)
  const temporary = `${path}.${String(process.pid)}.tmp`
  writeFileSync(temporary, `${JSON.stringify(state)}\n`)
  renameSync(temporary, path)
}

/** Every workflow name with a state file, for `yrd workflow show`. */
export function workflowStateNames(workdir: string): readonly string[] {
  try {
    return readdirSync(workflowsDirectory(workdir))
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length))
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

type RunContext = Readonly<{
  workdir: string
  cwd: string
  env?: NodeJS.ProcessEnv
  stop?: AbortSignal
  journal: (row: WorkflowJournalRow) => void
  page: (page: WorkflowPage) => Promise<void>
  report: (message: string) => void
  process: Process
  now: () => Date
  lockPollMs: number
}>

/** Take the repository lock, waiting while another run (merge or hand) holds it; undefined when stopped first. */
async function takeLock(context: RunContext, workflow: string, by: WorkflowStarter): Promise<FlockHandle | undefined> {
  const lock = workflowLockPath(context.workdir)
  for (;;) {
    const handle = tryAcquireFlock(lock, {
      createParent: true,
      body: `${JSON.stringify({ pid: process.pid, workflow, by, since: context.now().toISOString() })}\n`,
    })
    if (handle !== null) return handle
    if (context.stop?.aborted) return undefined
    await sleep(context.lockPollMs)
  }
}

function lastLine(text: string): string | undefined {
  return text
    .split(/\r\n|\n|\r/u)
    .map((line) => line.trim())
    .findLast((line) => line !== "")
}

async function sendPage(context: RunContext, page: WorkflowPage): Promise<void> {
  try {
    await context.page(page)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    context.journal({ kind: "workflow-page-failed", workflow: page.workflow, mergeSha: page.mergeSha, error: message })
    context.report(`workflow ${page.workflow}: the page for ${page.mergeSha} could not be sent: ${message}`)
  }
}

/** Set a hold, journal it and page once. The caller has already cleared `running`. */
async function hold(
  context: RunContext,
  workflow: string,
  merge: WorkflowMerge,
  reason: string,
  detail: Readonly<{ exit?: number; timedOut?: boolean }>,
): Promise<void> {
  const current = readWorkflowState(context.workdir, workflow)
  const set: WorkflowHold = { since: context.now().toISOString(), reason, mergeSha: merge.mergeSha, ...detail }
  writeWorkflowState(context.workdir, workflow, { ...current, hold: set })
  context.journal({ kind: "workflow-held", workflow, repo: merge.repo, mergeSha: merge.mergeSha, reason })
  await sendPage(context, { workflow, ...merge, outcome: "hold", reason, ...detail })
}

/**
 * Run one workflow for one merge under the repository lock, and apply its exit. Shared by the queue's pump and the
 * hand route, so both journal the same rows and fail closed the same way.
 */
async function runOnce(
  context: RunContext,
  workflow: Workflow,
  merge: WorkflowMerge,
  by: WorkflowStarter,
  /** The authenticated seat that started a hand run; a merge run has none. */
  startedBy?: string,
): Promise<WorkflowOutcome | "stopped"> {
  const waiting = performance.now()
  const lock = await takeLock(context, workflow.name, by)
  if (lock === undefined) return "stopped"
  try {
    return await runUnderLock(context, workflow, merge, by, startedBy, Math.round(performance.now() - waiting))
  } finally {
    lock.release()
  }
}

/** One run's whole work, under a lock the caller holds: the merge's running row, the command, its exit and hold. */
async function runUnderLock(
  context: RunContext,
  workflow: Workflow,
  merge: WorkflowMerge,
  by: WorkflowStarter,
  startedBy: string | undefined,
  lockWaitMs: number,
): Promise<WorkflowOutcome | "stopped"> {
  const starter = startedBy === undefined ? {} : { startedBy }
  {
    const startedAt = context.now().toISOString()
    const before = readWorkflowState(context.workdir, workflow.name)
    writeWorkflowState(context.workdir, workflow.name, { ...before, running: { ...merge, startedAt, by, ...starter } })
    let pid: number | undefined
    const started = performance.now()
    const result = await context.process.run({
      argv: shellCommand(workflow.run),
      cwd: context.cwd,
      env: {
        ...(context.env ?? process.env),
        YRD_WORKFLOW: workflow.name,
        YRD_WORKFLOW_REPO: merge.repo,
        YRD_WORKFLOW_MERGE_SHA: merge.mergeSha,
        YRD_WORKFLOW_BY: by,
        ...(startedBy === undefined ? {} : { YRD_WORKFLOW_STARTED_BY: startedBy }),
      },
      stdin: `${JSON.stringify({ workflow: workflow.name, ...merge, by, ...starter })}\n`,
      timeoutMs: workflow.timeoutMs,
      // A service reload stops the child, which holds: a release cut off mid-run leaves production unknown.
      ...(context.stop === undefined ? {} : { signal: context.stop }),
      onStart: (started) => {
        pid = started
        const now = readWorkflowState(context.workdir, workflow.name)
        if (now.running !== undefined) {
          writeWorkflowState(context.workdir, workflow.name, { ...now, running: { ...now.running, pid: started } })
        }
        context.journal({
          kind: "workflow-started",
          workflow: workflow.name,
          ...merge,
          by,
          ...starter,
          startedAt,
          lockWaitMs,
          pid: started,
        })
      },
    })
    const ms = Math.round(performance.now() - started)
    if (pid === undefined) {
      context.journal({
        kind: "workflow-started",
        workflow: workflow.name,
        ...merge,
        by,
        ...starter,
        startedAt,
        lockWaitMs,
      })
    }
    const said = lastLine(result.stdout)
    const exit = result.exitCode
    const timedOut = result.timedOut === true
    const outcome: WorkflowOutcome = timedOut
      ? "page-and-hold"
      : exit === WORKFLOW_EXIT.done
        ? "done"
        : exit === WORKFLOW_EXIT.page
          ? "page"
          : exit === WORKFLOW_EXIT.hold
            ? "hold"
            : "page-and-hold"
    const reason =
      outcome === "done"
        ? undefined
        : timedOut
          ? `ran past its ${String(workflow.timeoutMs)}ms timeout and was killed`
          : context.stop?.aborted === true && outcome === "page-and-hold"
            ? `stopped by the service ending during the run (exit ${String(exit)})`
            : outcome === "page-and-hold"
              ? `exited ${String(exit)}${said === undefined ? "" : `: ${said}`}${
                  result.stderr.trim() === "" ? "" : ` (stderr: ${lastLine(result.stderr) ?? ""})`
                }`
              : (said ?? `exited ${String(exit)} and printed no reason on stdout`)
    const after = readWorkflowState(context.workdir, workflow.name)
    const { running: _finished, ...rest } = after
    writeWorkflowState(context.workdir, workflow.name, rest)
    context.journal({
      kind: "workflow-exit",
      workflow: workflow.name,
      ...merge,
      by,
      ...starter,
      startedAt,
      exit,
      timedOut,
      outcome,
      ...(reason === undefined ? {} : { reason }),
      ms,
    })
    if (outcome === "page") {
      await sendPage(context, { workflow: workflow.name, ...merge, outcome: "page", reason: reason ?? "", exit })
    } else if (outcome !== "done") {
      await hold(context, workflow.name, merge, reason ?? "", { exit, ...(timedOut ? { timedOut } : {}) })
    }
    return outcome
  }
}

export type WorkflowsOptions = Readonly<{
  workdir: string
  /** Where each run starts; the product's command cd's where it needs. */
  cwd: string
  /** The current declaration's workflows: the service re-reads `.yrd.yml` each round, so this is read at each use. */
  workflows: () => readonly Workflow[]
  env?: NodeJS.ProcessEnv
  /** The service's reload signal: no new run starts after it, and a running child is stopped (which holds). */
  stop?: AbortSignal
  journal: (row: WorkflowJournalRow) => void
  page: (page: WorkflowPage) => Promise<void>
  report: (message: string) => void
  process?: Process
  now?: () => Date
  /** How often a run waiting on the repository lock tries again. */
  lockPollMs?: number
  /**
   * hh #43303 (@cto 61e5ad8d): a merge any workflow took is told to the habitat once, as its `yrd.queue.merged`
   * event, and the occurrence that hears it carries the run. Yrd never runs the command in the service's own
   * process group, so a runner relaunch cannot kill a run or hold the repository.
   *
   * @cto verdict on a4f71eb5: returns whether the event was appended. A refusal is journaled and wakes the
   * supervisor once per cause; the next pass re-emits by itself.
   *
   * @cto verdict 740d14ea (#43303): `eventId` overrides the event's id. Merges use the merge sha; a resume after a
   * cleared hold names that clear, so two clears of one pending merge are two events.
   */
  emit?: (merge: WorkflowMerge, eventId?: string) => EmitOutcome
  /**
   * @cto verdict on a4f71eb5: the route that wakes the supervisor for one refused emit (the receipt-refused
   * shape). Returns true when the page was handed to a notify entry, false so the next pass pages again.
   */
  wake?: (refusal: WorkflowEmitRefusal) => Promise<boolean>
}>

function contextOf(options: Omit<WorkflowsOptions, "workflows">, runner: Process): RunContext {
  return {
    workdir: options.workdir,
    cwd: options.cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
    journal: options.journal,
    page: options.page,
    report: options.report,
    process: runner,
    now: options.now ?? (() => new Date()),
    lockPollMs: options.lockPollMs ?? 1000,
  }
}

/**
 * The queue's workflow runner, owned by the service (`yrd queue up`): a round nudges it with each merge and never
 * awaits it. One pump per workflow; each runs the newest pending merge, one run at a time.
 */
export function createWorkflows(options: WorkflowsOptions) {
  const owned = options.process === undefined ? createProcess({ cwd: options.cwd }) : undefined
  const runner = options.process ?? (owned as Process)
  const context = contextOf(options, runner)
  let closing = false

  /**
   * Tell the habitat a merge is waiting, then judge what came back. A refusal is journaled and wakes the
   * supervisor once per cause (queue-pages.ts); a success is the clearing edge, so the same cause pages again only
   * after it has cleared. The journal keeps every attempt; only the page is deduped.
   */
  const tellMerge = async (merge: WorkflowMerge, workflows: readonly string[], eventId?: string): Promise<void> => {
    const outcome = options.emit?.(merge, eventId) ?? ({ ok: true } as const)
    if (outcome.ok) {
      clearPages(options.workdir, "workflow-emit-refused")
      return
    }
    const refusal: WorkflowEmitRefusal = { workflows, ...merge, cause: outcome.cause, reason: outcome.reason }
    context.journal({ kind: "workflow-emit-refused", ...refusal })
    context.report(
      `workflow event for ${merge.mergeSha} was refused (${outcome.cause}): ${outcome.reason}; the next pass retries`,
    )
    if (options.wake === undefined) return
    const { key, fresh } = notePage(options.workdir, "workflow-emit-refused", outcome.cause)
    if (!fresh) return
    let handed = false
    try {
      handed = await options.wake(refusal)
    } catch (error) {
      context.report(`workflow event refusal wake failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    // A page nobody took is not out: clear its key so the next pass tries again.
    if (!handed) unnotePage(options.workdir, key)
  }

  /**
   * A merge landed: every workflow on `merged` takes it as its newest pending merge, and — hh #43303 — the merge is
   * told to the habitat once. The run itself is the occurrence's, never this service's.
   */
  const nudge = async (merge: WorkflowMerge): Promise<void> => {
    if (closing) return
    const taken = queueWorkflowMerge(
      options.workdir,
      options.workflows(),
      merge,
      options.journal,
      context.now,
    )
    if (taken.length > 0) await tellMerge(merge, taken.map((each) => each.name))
  }

  /**
   * hh #43303 (@cto 61e5ad8d): the queue no longer carries a run, so a queue start is no evidence that a run died.
   * A `running` row belongs to the occurrence that runs it; the queue leaves it alone, and the occurrence judges a
   * stale row by its recorded pid. Nothing runs here: a pending merge waits for its `yrd.queue.merged` event.
   *
   * @cto verdict on a4f71eb5: service start and every pass re-emit for each unheld pending merge with no running
   * row. The merge-sha id makes a repeat a duplicate, so per-pass emits are free, and a cleared hold (or a lost
   * event) resumes without waiting for the next merge.
   *
   * @cto verdict 740d14ea (#43303): a resume after a cleared hold carries the CLEAR's identity, not only the merge's.
   * A plain `${mergeSha}-resume` collides with the first clear's disposed row when the same merge is held and cleared
   * twice, the same duplicate one level down. Per-pass emits within one clear share one id and dedupe; each clear
   * fires once. A merge with no clear behind it (or a lost event) keeps the plain merge sha.
   */
  const recover = async (): Promise<void> => {
    if (closing) return
    for (const workflow of options.workflows()) {
      if (closing) return
      const state = readWorkflowState(options.workdir, workflow.name)
      if (state.hold !== undefined || state.running !== undefined || state.pending === undefined) continue
      const { queuedAt: _queuedAt, ...merge } = state.pending
      const clearedAt = state.lastClear?.at
      await tellMerge(merge, [workflow.name], clearedAt === undefined ? undefined : resumeEventId(merge.mergeSha, clearedAt))
    }
  }

  /** Nothing runs in this service any more (hh #43303): a pass has nothing of its own to wait for. */
  const drain = async (): Promise<void> => undefined

  const close = async (): Promise<void> => {
    closing = true
    await drain()
    await owned?.close()
  }

  return { nudge, recover, drain, [Symbol.asyncDispose]: close }
}

/**
 * Make a merge the newest pending merge of every workflow on `merged`, journaling the one it replaces. hh #43303: the
 * queue only queues and emits; the habitat occurrence on `yrd.queue.merged` runs the pending merge. Returns the
 * workflows that took the merge.
 */
export function queueWorkflowMerge(
  workdir: string,
  workflows: readonly Workflow[],
  merge: WorkflowMerge,
  journal: (row: WorkflowJournalRow) => void,
  now: () => Date = () => new Date(),
): readonly Workflow[] {
  const taken: Workflow[] = []
  for (const workflow of workflows) {
    if (!workflow.on.includes("merged")) continue
    const state = readWorkflowState(workdir, workflow.name)
    if (state.pending !== undefined && state.pending.mergeSha !== merge.mergeSha) {
      journal({
        kind: "workflow-superseded",
        workflow: workflow.name,
        repo: state.pending.repo,
        mergeSha: state.pending.mergeSha,
        by: merge.mergeSha,
      })
    }
    writeWorkflowState(workdir, workflow.name, { ...state, pending: { ...merge, queuedAt: now().toISOString() } })
    journal({ kind: "workflow-queued", workflow: workflow.name, ...merge })
    taken.push(workflow)
  }
  return taken
}

/**
 * The only hand route (`yrd workflow run <name> [--merge-sha]`): the same run, lock, journal and exit handling as a
 * merge run, marked by: hand. Refused while the workflow is held: a hold clears only through clear-hold.
 */
export async function runWorkflowByHand(
  options: Omit<WorkflowsOptions, "workflows">,
  workflow: Workflow,
  merge: WorkflowMerge,
  /** The authenticated seat starting it, from the same source clear-hold journals; never an argument. */
  startedBy: string,
): Promise<WorkflowOutcome | "stopped"> {
  // @cto 5678640d: a hand run names the seat that started it; with no authenticated actor it refuses by name.
  if (startedBy.trim() === "") {
    throw new Error(`workflow ${workflow.name}: a hand run needs an authenticated actor, and none was found`)
  }
  const held = readWorkflowState(options.workdir, workflow.name).hold
  if (held !== undefined) {
    throw new Error(
      `workflow ${workflow.name} is held since ${held.since} (${held.reason}); ` +
        `run yrd workflow clear-hold ${workflow.name} first`,
    )
  }
  await using resources = new AsyncDisposableStack()
  const runner = options.process ?? resources.use(createProcess({ cwd: options.cwd }))
  // Awaited here: the stack closes the process when this function returns, so the run must finish first.
  return await runOnce(contextOf(options, runner), workflow, merge, "hand", startedBy)
}

/**
 * hh #43303 (@cto 61e5ad8d): the occurrence's route (`yrd workflow run-pending <name>`), fired by the habitat's
 * `yrd.queue.merged` event. The queue no longer carries a run, so this does — in the occurrence's own identity —
 * and a queue runner relaunch neither kills a run nor holds the repository. A `running` row whose recorded pid is
 * gone still fails closed here: the occurrence holds it, exactly as the queue used to.
 */
export async function runWorkflowPending(
  options: Omit<WorkflowsOptions, "workflows" | "emit" | "stop">,
  workflow: Workflow,
): Promise<WorkflowOutcome | "idle" | "stopped"> {
  await using resources = new AsyncDisposableStack()
  const runner = options.process ?? resources.use(createProcess({ cwd: options.cwd }))
  const context = contextOf(options, runner)
  const waiting = performance.now()
  const lock = await takeLock(context, workflow.name, "merge")
  if (lock === undefined) return "stopped"
  try {
    const lockWaitMs = Math.round(performance.now() - waiting)
    const state = readWorkflowState(options.workdir, workflow.name)
    if (state.hold !== undefined) return "idle"
    if (state.running !== undefined) {
      // A live owner is running it; only a row nobody alive owns is a death to fail closed on.
      if (state.running.pid !== undefined && processAlive(state.running.pid)) return "idle"
      const { running, ...rest } = state
      writeWorkflowState(options.workdir, workflow.name, rest)
      const { startedAt, by, startedBy, pid: _pid, ...merge } = running
      context.journal({
        kind: "workflow-exit",
        workflow: workflow.name,
        ...merge,
        by,
        ...(startedBy === undefined ? {} : { startedBy }),
        startedAt,
        exit: -1,
        timedOut: false,
        outcome: "page-and-hold",
        reason: "no recorded exit: the run's owner is gone",
        ms: 0,
      })
      await hold(
        context,
        workflow.name,
        merge,
        `the run started at ${startedAt} has no recorded exit: its owner is gone`,
        {},
      )
      return "hold"
    }
    if (state.pending === undefined) return "idle"
    const { pending, ...rest } = state
    writeWorkflowState(options.workdir, workflow.name, rest)
    const { queuedAt: _queued, ...merge } = pending
    return await runUnderLock(context, workflow, merge, "merge", undefined, lockWaitMs)
  } finally {
    lock.release()
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** One workflow's answer to the occurrence's fire, in declaration order. */
export type WorkflowPendingOutcome = Readonly<{
  name: string
  outcome: WorkflowOutcome | "idle" | "stopped"
}>

/**
 * hh #43303 (@cto verdict on e584aab5): the occurrence's fire with no workflow named. The event data carries no
 * workflow, so this runs each declared workflow's pending merge, in declaration order, each under the same repository
 * lock and pid rules as `runWorkflowPending`. A named fire still runs just that one.
 */
export async function runWorkflowsPending(
  options: Omit<WorkflowsOptions, "workflows" | "emit" | "stop">,
  workflows: readonly Workflow[],
): Promise<readonly WorkflowPendingOutcome[]> {
  const outcomes: WorkflowPendingOutcome[] = []
  for (const workflow of workflows) {
    outcomes.push({ name: workflow.name, outcome: await runWorkflowPending(options, workflow) })
  }
  return outcomes
}

/** `yrd workflow clear-hold <name>`: the one way a hold ends. Journals who cleared it and how long it held. */
export function clearWorkflowHold(
  workdir: string,
  name: string,
  by: string,
  journal: (row: WorkflowJournalRow) => void,
  now: () => Date = () => new Date(),
): WorkflowHold {
  const state = readWorkflowState(workdir, name)
  if (state.hold === undefined) throw new Error(`workflow ${name} is not held; nothing to clear`)
  const { hold: cleared, ...rest } = state
  // #43303 (@cto 740d14ea): the clear's own instant names its resume event, so a later hold-and-clear of the same
  // pending merge is a new event rather than a duplicate of this one's.
  writeWorkflowState(workdir, name, { ...rest, lastClear: { at: now().toISOString(), by } })
  journal({
    kind: "workflow-hold-cleared",
    workflow: name,
    by,
    heldMs: now().getTime() - Date.parse(cleared.since),
    mergeSha: cleared.mergeSha,
  })
  return cleared
}
