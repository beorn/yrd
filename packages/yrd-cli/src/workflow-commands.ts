/**
 * `yrd workflow show | run | clear-hold` (hh #42032, @cto 76b51267, 7e1b8acc, 5678640d): the person's side of the
 * commands Yrd runs on a merge. The queue service (`yrd queue up`) runs every merge's workflow itself; these verbs read
 * its state, run one workflow by hand under the same repository lock, and end a hold, the only way a hold ends.
 *
 * Both writing verbs name their actor from the host launcher's identity (YRD_DEFAULT_SUBMITTER, which the launcher
 * derives from the Tribe session name), never from an argument; with none they refuse by name.
 */
import type { Command as CliCommand } from "@silvery/commander"
import { join } from "node:path"
import {
  assertWorkflowName,
  clearWorkflowHold,
  gitIn,
  normalizedRemote,
  openLog,
  readConfig,
  readRemoteCommits,
  readWorkflowState,
  remoteUrl,
  runWorkflowByHand,
  runWorkflowsPending,
  workflowStateNames,
  type WorkflowJournalRow,
  type WorkflowState,
} from "@yrd/queue-core"
import { originHead, type QueueLocation } from "./queue-location.ts"
import type { YrdCliExitCode, YrdCliIO } from "./types.ts"
import { queueTempRoot } from "./workdir.ts"

const ACTOR_ENV = "YRD_DEFAULT_SUBMITTER"

export type WorkflowCommandDeps = Readonly<{
  io: YrdCliIO
  env: NodeJS.ProcessEnv
  cwd: () => string
  resolveQueueLocation: (cwd: string, queue: string | undefined, env: NodeJS.ProcessEnv) => Promise<QueueLocation>
  setExit: (code: YrdCliExitCode) => void
  queueHelp: string
}>

function journalIn(workdir: string): (row: WorkflowJournalRow) => void {
  let log: ReturnType<typeof openLog> | undefined
  return (row) => {
    log ??= openLog(join(workdir, "logs", "workflows"))
    log.write(row)
  }
}

/** The launcher's identity for this caller, or a refusal that names where it is read from. */
function actorOf(deps: WorkflowCommandDeps, verb: string): string | undefined {
  const actor = deps.env[ACTOR_ENV]?.trim()
  if (actor !== undefined && actor !== "") return actor
  deps.io.stderr(
    `yrd: workflow ${verb} needs an authenticated actor, and ${ACTOR_ENV} is unset; the host launcher sets it from the ` +
      "Tribe session name. It is never taken from an argument.\n",
  )
  deps.setExit(1)
  return undefined
}

const short = (sha: string): string => sha.slice(0, 12)

/** A name from the command line is checked before anything reads its state (@cto cd5f9efe); a refusal names it. */
function slugOf(deps: WorkflowCommandDeps, verb: string, name: string): boolean {
  try {
    assertWorkflowName(name, `yrd workflow ${verb}`)
    return true
  } catch (error) {
    deps.io.stderr(`yrd: ${error instanceof Error ? error.message : String(error)}\n`)
    deps.setExit(1)
    return false
  }
}

/** One workflow's state as one line, holds first in `show`. */
function describe(name: string, state: WorkflowState): string {
  const parts: string[] = []
  if (state.hold !== undefined) {
    parts.push(`HELD since ${state.hold.since} on ${short(state.hold.mergeSha)}: ${state.hold.reason}`)
  }
  if (state.running !== undefined) {
    const by =
      state.running.startedBy === undefined ? state.running.by : `${state.running.by} by ${state.running.startedBy}`
    parts.push(`running ${short(state.running.mergeSha)} since ${state.running.startedAt} (${by})`)
  }
  if (state.pending !== undefined) {
    parts.push(
      `${state.hold === undefined ? "pending" : "waiting behind the hold"}: ${short(state.pending.mergeSha)} (queued ${state.pending.queuedAt})`,
    )
  }
  return `${name}: ${parts.length === 0 ? "idle" : parts.join("; ")}`
}

export function registerWorkflowCommands(program: CliCommand, deps: WorkflowCommandDeps): void {
  const { io } = deps
  const workflow = program
    .command("workflow")
    .description("the commands the queue runs on a merge (.yrd.yml workflows:): their state, a hand run, a hold's end")
  workflow.helpCommand(false)

  workflow
    .command("show")
    .description("every workflow's state, holds first, with the merge waiting behind each")
    .option("--queue <value>", deps.queueHelp)
    .option("--json", "emit stable JSON")
    .action(async (options) => {
      const { queue, json } = options as { queue?: string; json?: boolean }
      const location = await deps.resolveQueueLocation(deps.cwd(), queue, deps.env)
      const names = workflowStateNames(location.workdir)
      const states = names.map((name) => ({ name, ...readWorkflowState(location.workdir, name) }))
      const ordered = [...states.filter((s) => s.hold !== undefined), ...states.filter((s) => s.hold === undefined)]
      if (json === true) {
        io.stdout(`${JSON.stringify({ workdir: location.workdir, workflows: ordered })}\n`)
        return
      }
      if (ordered.length === 0) {
        io.stdout(`no workflow has run or waited in ${join(location.workdir, "workflows")}\n`)
        return
      }
      for (const { name, ...state } of ordered) io.stdout(`${describe(name, state)}\n`)
    })

  workflow
    .command("clear-hold <name>")
    .description("end a workflow's hold; the service's next pass runs the merge waiting behind it")
    .option("--queue <value>", deps.queueHelp)
    .action(async (name: string, options) => {
      if (!slugOf(deps, "clear-hold", name)) return
      const by = actorOf(deps, "clear-hold")
      if (by === undefined) return
      const { queue } = options as { queue?: string }
      const location = await deps.resolveQueueLocation(deps.cwd(), queue, deps.env)
      let cleared
      try {
        cleared = clearWorkflowHold(location.workdir, name, by, journalIn(location.workdir))
      } catch (error) {
        io.stderr(`yrd: ${error instanceof Error ? error.message : String(error)}\n`)
        deps.setExit(1)
        return
      }
      const waiting = readWorkflowState(location.workdir, name).pending
      io.stdout(
        `cleared ${name}'s hold (set ${cleared.since} on ${short(cleared.mergeSha)}: ${cleared.reason}); ` +
          (waiting === undefined
            ? "nothing waits behind it\n"
            : `the service's next pass runs ${short(waiting.mergeSha)}\n`),
      )
    })

  workflow
    .command("run <name>")
    .description("run one workflow by hand under the repository lock, as a merge run would; refused while it is held")
    .option("--merge-sha <sha>", "the merge to run for; default the target's head")
    .option("--queue <value>", deps.queueHelp)
    .action(async (name: string, options) => {
      if (!slugOf(deps, "run", name)) return
      const startedBy = actorOf(deps, "run")
      if (startedBy === undefined) return
      const { queue, mergeSha: given } = options as { queue?: string; mergeSha?: string }
      const location = await deps.resolveQueueLocation(deps.cwd(), queue, deps.env)
      const git = gitIn(location.repo, undefined, location.selection, { env: deps.env })
      const remote = "origin"
      const branch = location.queue ?? (await originHead(git, remote))
      const oid = (await readRemoteCommits(git, remote, [`refs/heads/${branch}`])).get(`refs/heads/${branch}`)
      if (oid === undefined) {
        io.stderr(`yrd: workflow run: the target ${remote}/${branch} is not at ${remote}\n`)
        deps.setExit(1)
        return
      }
      const config = await readConfig(git, oid, { branch, remote })
      const declared = config?.workflows ?? []
      const chosen = declared.find((each) => each.name === name)
      if (config === undefined || chosen === undefined) {
        io.stderr(
          `yrd: workflow run: ${remote}/${branch}'s .yrd.yml declares no workflow ${name}` +
            ` (it declares ${declared.length === 0 ? "none" : declared.map((each) => each.name).join(", ")})\n`,
        )
        deps.setExit(1)
        return
      }
      const mergeSha = given ?? oid
      const mergedAt = (await git(["show", "-s", "--format=%cI", mergeSha])).trim()
      const merge = { repo: normalizedRemote(await remoteUrl(git, remote)), mergeSha, mergedAt }
      const { tellWorkflowPage } = await import("./queue-core-commands.ts")
      const tempRoot = queueTempRoot(location.workdir, deps.env)
      let outcome
      try {
        outcome = await runWorkflowByHand(
          {
            workdir: location.workdir,
            cwd: location.repo,
            env: deps.env,
            journal: journalIn(location.workdir),
            page: (page) =>
              tellWorkflowPage(
                {
                  config,
                  git,
                  repo: location.repo,
                  targetSha: page.mergeSha,
                  workdir: location.workdir,
                  tempRoot,
                  env: deps.env,
                },
                page,
                io,
              ),
            report: (message) => io.stderr(`yrd: ${message}\n`),
          },
          chosen,
          merge,
          startedBy,
        )
      } catch (error) {
        io.stderr(`yrd: ${error instanceof Error ? error.message : String(error)}\n`)
        deps.setExit(1)
        return
      }
      io.stdout(`${name} on ${short(mergeSha)} by ${startedBy}: ${outcome}\n`)
      deps.setExit(outcome === "done" ? 0 : 1)
    })

  workflow
    .command("run-pending [name]")
    .description(
      "hh #43303: the occurrence's route — run every declared workflow's pending merge (or just <name>'s), leaving it while held or live",
    )
    .option("--queue <value>", deps.queueHelp)
    .action(async (name: string | undefined, options) => {
      if (name !== undefined && !slugOf(deps, "run-pending", name)) return
      const { queue } = options as { queue?: string }
      const location = await deps.resolveQueueLocation(deps.cwd(), queue, deps.env)
      const git = gitIn(location.repo, undefined, location.selection, { env: deps.env })
      const remote = "origin"
      const branch = location.queue ?? (await originHead(git, remote))
      const oid = (await readRemoteCommits(git, remote, [`refs/heads/${branch}`])).get(`refs/heads/${branch}`)
      const config = oid === undefined ? undefined : await readConfig(git, oid, { branch, remote })
      // hh #43303 (@cto verdict on e584aab5): the event data names no workflow, so no name runs every declared one;
      // a named fire still runs just that one.
      const declared = config?.workflows ?? []
      const chosen = name === undefined ? declared : declared.filter((each) => each.name === name)
      if (config === undefined || oid === undefined || chosen.length === 0) {
        // The run's declaration is read when the merge lands; a repo that no longer declares it has nothing to run.
        io.stdout(`${name ?? "workflows"}: no declaration at ${remote}/${branch}; nothing run\n`)
        return
      }
      const { tellWorkflowPage } = await import("./queue-core-commands.ts")
      const tempRoot = queueTempRoot(location.workdir, deps.env)
      let outcomes
      try {
        outcomes = await runWorkflowsPending(
          {
            workdir: location.workdir,
            cwd: location.repo,
            env: deps.env,
            journal: journalIn(location.workdir),
            page: (page) =>
              tellWorkflowPage(
                {
                  config,
                  git,
                  repo: location.repo,
                  targetSha: page.mergeSha,
                  workdir: location.workdir,
                  tempRoot,
                  env: deps.env,
                },
                page,
                io,
              ),
            report: (message) => io.stderr(`yrd: ${message}\n`),
          },
          chosen,
        )
      } catch (error) {
        io.stderr(`yrd: ${error instanceof Error ? error.message : String(error)}\n`)
        deps.setExit(1)
        return
      }
      for (const each of outcomes) io.stdout(`${each.name}: ${each.outcome}\n`)
      deps.setExit(outcomes.every((each) => each.outcome === "done" || each.outcome === "idle") ? 0 : 1)
    })
}
