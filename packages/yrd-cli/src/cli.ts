/**
 * The whole command surface ([plan](../../../../pm/@i/10-yrd/plan.md)
 * § The final design, Commands).
 *
 * The command surface is
 * `yrd queue submit|withdraw|run|up|stop|start|pause|resume|list|stats|show|health`,
 * `yrd drop`, `yrd merge`, `yrd check`, `yrd env open|list|close`, `yrd logs prune`, `yrd issues <verb>`
 * (the project's issues declaration, run from `./issues/`, never from the queue core), with `yrd submit` and
 * `yrd list` as the aliases of the two used most, `yrd watch` as
 * `queue list --watch`, and `yrd bay` as `env`'s until flag day's word is
 * retired. Every
 * queue command uses `@yrd/queue-core`: submit writes a local intent, while
 * admission and other operations run through `coreQueueCommand`. Nothing here
 * holds queue state, and nothing here parses `.yrd.yml` past the one line
 * that selects the core.
 *
 * What this file replaced is the point of M6: a 15,770-line `run.ts` and a
 * 5,472-line `host.ts` that built an app out of `@yrd/queue`,
 * `@yrd/persistence`, `@yrd/contest` and `@yrd/job` before any command could
 * run, and registered `pr`, `queue audit|status`, `log`, `why`, the receiver,
 * the garage ledger, the journal and checkpoint administration beside them.
 * All of it is deleted, not hidden.
 *
 * NO OPTION IS ACCEPTED AND IGNORED. An option one of these commands does not
 * implement — `--dry-run` on a command that has no dry run, `--repo`, a
 * repository operand — refuses with exit 2 and names it. That rule is why
 * `--dry-run` exists on `submit` at all: the old wrapper took the flag from
 * its own surface, the new core's submit never saw it, and a dry run opened a
 * real change: one submit opened two changes, 2026-09-03.
 */

import { Command as CliCommand, CommanderError, Option, int } from "@silvery/commander"
import { existsSync, realpathSync, statSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { drainOutput } from "loggily"
import {
  activateRunIndex,
  conflictingFiles,
  createEventStore,
  createLegacyBackend,
  gitIn,
  isQueueEventShapeUnreadable,
  lookupRunIndex,
  missingVerdictReason,
  PRE_SUBMIT_SKIPPED,
  readConfig,
  readRemoteCommits,
  resolveGitSelection,
  refAt,
  refuseTarget,
  readRunLog,
  reviewPublication,
  runIndexPath,
  runIndexRef,
  RUN_INDEX_CODES,
  submittedPublicationPath,
  isAncestor,
  type LandedProbe,
  unreadableQueueHealthDocument,
  verdictGatedPaths,
  wakeQueue,
  fixesMainMarkLine,
  appendFixesMainMarkJournal,
  readFixesMainMark,
  setAsideUnreadableFixesMainMark,
  settleFixesMainMark,
  HEARTBEAT_GRACE_MS,
  QUEUE_HEALTH_DOCUMENT,
  ROUND_LOCK,
  readQueueIntent,
  settledQueueIntentFile,
  writeFixesMainMark,
  writeQueueIntent,
  yrdQueueRunnerDeclarations,
  type Git,
  type QueueConfig,
} from "@yrd/queue-core"
import type { CoreQueueCommand } from "./queue-core-commands.ts"
import { runPreSubmit } from "./pre-submit.ts"
import {
  bindEnvironment,
  closeEnvironment,
  listEnvironments,
  openEnvironment,
  openIssueEnvironments,
  retainedEnvironments,
} from "./env-commands.ts"
import { refreshMirrors, MIRROR_STORE_SETTING, type MirrorRefreshOptions } from "./mirror-commands.ts"
import { createYrdLogger, resolveYrdObservability, type YrdObservabilityFlags } from "./observability.ts"
import { repositoryHere, unaddressedRepository } from "./declaration.ts"
import {
  appendRetentionObservation,
  holdsJudgeCommand,
  type HoldsJudge,
  pruneRoundOutput,
  retentionHumanLines,
} from "./log-retention.ts"
import {
  hostWorkdirHere,
  installedServiceRoot,
  originHead,
  resolveDeclaredQueueLocations,
  resolveQueueLocation as resolveQueueLocationWithReport,
  resolveQueueWorkdir,
  retainedComponentStoreHere,
  type QueueLocation,
  type WorkdirResolution,
} from "./queue-location.ts"
import { withHeavyGitSlot } from "./heavy-git-slots.ts"
import { retireRetiredRoot } from "./retire-root.ts"
import { formatQueueAddress, parseQueueAddress, parseRunAddress, queueRoot } from "./address.ts"
import { registerUriCommands } from "./uri-commands.ts"
import { registerWorkflowCommands } from "./workflow-commands.ts"
import { formatYrdRuntimeVersion, YRD_VERSION } from "./version.ts"
import { legendLines } from "./watch-words.ts"
import {
  ISSUES_CLOSE_REASONS,
  ISSUES_CODES,
  ISSUES_DECLARATION_PATH,
  ISSUES_EVENT_KINDS,
  ISSUES_VERBS,
  ISSUES_VERB_NAMES,
  ISSUES_WRITE_VERBS,
} from "./issues/declaration.ts"
import type { YrdCliExitCode, YrdCliIO } from "./types.ts"
import { formatYrdCommand } from "./command-format.ts"
import { componentsHoldingBranch, componentDropHint } from "./branch-retirement.ts"
import type { IssueEventSubmitter } from "./issue-event-edge.ts"

/** The seat a submit names. Never the git author: the fleet's git identity
 * names nobody (ruling @i/10-yrd/24028). */
const DEFAULT_SUBMITTER_ENV = "YRD_DEFAULT_SUBMITTER"

type GlobalOptions = YrdObservabilityFlags & Readonly<{ workdir?: string }>

type SubmitOptions = Readonly<{
  json?: boolean
  submitter?: string
  notify?: string
  issue?: string
  ctoVerdict?: string
  pass?: string
  dryRun?: boolean
  prepare?: boolean
  queue?: string
  gitlink?: string[]
}>
type PauseOptions = Readonly<{
  json?: boolean
  notify?: string
  submitter?: string
  queue?: string
  reason?: string
  maintenance?: string
  head?: string
}>
type MergeOptions = Readonly<{
  json?: boolean
  submitter?: string
  notify?: string
  issue?: string
  queue?: string
  noCheck?: boolean
  check?: boolean
  projectRoot?: string
}>

// Only queue actions load the runtime identity fence. Help and --version must
// not perform its Git reads (version owns its own bounded source diagnostic).
const coreQueueCommand: typeof import("./queue-core-commands.ts").coreQueueCommand = async (...args) => {
  const queue = await import("./queue-core-commands.ts")
  return queue.coreQueueCommand(...args)
}

// The declared health probe loads the same way, and for a sharper reason: it
// runs on the supervisor's tick, so it must not pay for the queue core it does
// not use. It reads one file.
const queueHealthCommand = async (
  workdir: string,
  resolution: WorkdirResolution,
  io: YrdCliIO,
): Promise<YrdCliExitCode> => {
  const health = await import("./queue-health.ts")
  return health.queueHealthCommand(workdir, health.SERVICE, io, undefined, resolution)
}

const NOTIFY_HELP = "deprecated alias for --submitter; both flags must name the same submitter"
const SUBMITTER_HELP = `the submitter and result recipient; else ${DEFAULT_SUBMITTER_ENV}, else unknown (submit refuses unknown)`
// 27262: on withdraw/drop the actor and the coordination recipient are two
// fields. `--submitter` sets only `By:`; `--notify` sets `Recipient:` and sends
// no notice, so this help must not reuse the "result recipient" wording.
const WITHDRAW_SUBMITTER_HELP = `the actor who ends the change, recorded as By:; else ${DEFAULT_SUBMITTER_ENV}, else unknown`
const ISSUE_HELP =
  "the issue; needed only when the commits carry no Refs/Resolves binding; checked against the branch's first such binding; unbound legacy name fallback is reported"
const DRY_RUN_HELP = "check the local branch and head without writing a request or contacting the remote"
const QUEUE_HELP = "a branch at origin or <repo>#<branch> address; defaults to origin/HEAD inside a clone"
const REPO_HELP =
  "the authoring repository whose local branch is dropped, when it is not this checkout; the queue still comes from --queue or this checkout s own declaration"

const SUBMIT_HELP: [string, string][] = [
  [
    "1. Read locally",
    "resolve the author checkout, local branch and exact committed head; refuse the target branch; no remote is contacted",
  ],
  [
    "2. Request",
    "record a local submit request for the queue; keep the author checkout and its commits available until the queue imports them",
  ],
  [
    "3. Return",
    "submit requested locally; the queue later imports, validates and publishes the change and child commits",
  ],
]

const MERGE_HELP: [string, string][] = [
  [
    "1. Find the change",
    "the change of this checkout's branch head, or, with no such local branch, the branch's change in line; one already merged exits 0 and nothing runs",
  ],
  [
    "2. Require admission",
    "a local draft needs yrd submit first and admission by the queue; an admitted change is not resubmitted, so a checked verdict is kept",
  ],
  [
    "3. Wait for the round lock",
    "one round at a time in the queue's workdir: a round already running, the service's or anyone's, finishes first, and the wait names it",
  ],
  [
    "4. Run this change's round",
    "its checks and its merge, now, ahead of the line and on a stopped line too; a stuck change ahead of it does not hold it back",
  ],
  [
    "5. Judge the stuck change again",
    "when this change merged while a stuck change stopped the line, that stuck head is judged once more on the new target, and the stop lifts if it passes",
  ],
  [
    "6. Exit with this change's state",
    "0 merged, 1 failed or withdrawn, 2 stuck or still in line; a change left in line is named with why and the command to run again, and a stop that still stands is named with the command that merges what it waits on",
  ],
]

export function resolveSubmitter(declared: string | undefined, env: NodeJS.ProcessEnv): string {
  const named = declared?.trim()
  if (named !== undefined && named !== "") return named
  const launched = env[DEFAULT_SUBMITTER_ENV]?.trim()
  return launched === undefined || launched === "" ? "unknown" : launched
}

const REFUSED_TRANSPORT =
  /(?:transport 'github-refused-use-yrd-or-hallo-app' not allowed|remote helper 'github-refused-use-yrd-or-hallo-app' aborted session)/u

/**
 * A drop that cannot fetch the author checkout's origin — its remote is the seat's redirected transport, which only
 * the Yrd launcher's credential path may use — names the route that can: the checkout the launcher ships in, with
 * `--repo` naming the author store. Any other failure is returned unchanged.
 */
export function dropTransportCure(message: string, branch: string, tip: string, dropRepo: string): string | undefined {
  if (!REFUSED_TRANSPORT.test(message)) return undefined
  return (
    `${message}\n${dropRepo}: its origin is a seat's refused Git transport, so this drop cannot fetch there; run the ` +
    `same drop from the checkout the Yrd launcher ships in, naming the author store: ` +
    `yrd drop ${branch} --local --tip ${tip} --repo ${dropRepo}`
  )
}

function submitterOption(
  options: Pick<SubmitOptions, "submitter" | "notify">,
  env: NodeJS.ProcessEnv,
  io: YrdCliIO,
): Readonly<{ submitter: string; eventSubmitter?: IssueEventSubmitter }> {
  if (options.notify !== undefined) {
    io.stderr("yrd: `--notify` is now `--submitter`\n")
    if (options.submitter !== undefined && options.submitter !== options.notify) {
      throw new Error("--submitter and --notify name different submitters; use one value")
    }
  }
  const declared = options.submitter ?? options.notify
  const submitter = resolveSubmitter(declared, env)
  if (submitter === "unknown") return { submitter }
  if (!declared?.trim()) return { submitter, eventSubmitter: { name: submitter, source: "default" } }
  const launchIdentity = env[DEFAULT_SUBMITTER_ENV]?.trim()
  return {
    submitter,
    eventSubmitter: {
      name: submitter,
      source: "explicit",
      ...(launchIdentity && launchIdentity !== submitter ? { launchIdentity } : {}),
    },
  }
}

function buildProgram(
  name: string,
  io: YrdCliIO,
  env: NodeJS.ProcessEnv,
  setExit: (code: YrdCliExitCode) => void,
  log: () => ReturnType<typeof createYrdLogger> | undefined,
): CliCommand {
  const cwd = (): string => io.cwd
  const resolveQueueLocation = (
    ...[cwd, value, env, context, reportWorkdir, ownLocation]: Parameters<typeof resolveQueueLocationWithReport>
  ) =>
    resolveQueueLocationWithReport(
      cwd,
      value,
      env,
      context,
      reportWorkdir,
      ownLocation ?? io.ownLocation,
      io.reportGitAuthCure,
    )
  const program = new CliCommand(name)
    .description("yrd (shipyard) — agentic software delivery")
    .showSuggestionAfterError()
    // Set before any subcommand exists: a subcommand copies the output
    // configuration at its creation, so one set afterwards leaves `yrd queue
    // list --help` writing past `io` to the process's own stdout.
    .configureOutput({
      writeErr: (text) => io.stderr(text),
      writeOut: (text) => io.stdout(text),
    })
  program.helpCommand(false)
  program.exitOverride()
  program.version(YRD_VERSION, "-V, --version")
  program
    .option("--workdir <path>", "queue state directory; overrides YRD_WORKDIR and git config yrd.workdir")
    .option("--log-level <level>", "silent, error, warn, info, debug or trace")
    .option("-v, --verbose", "raise the log level; repeat for more", (_value, previous: number) => previous + 1, 0)
    .option("-q, --quiet", "lower the log level; repeat for less", (_value, previous: number) => previous + 1, 0)

  const WITHDRAW_DESCRIPTION = "end the open change and leave the local branch in place"
  const WITHDRAW_HELP =
    "Records the submitted commit in a withdrawal event that takes the change out of the line. Yrd attempts " +
    "to remove the remote branch at the submitted head if protection and custody checks allow it. The result " +
    "reports whether Yrd removed the remote branch. After withdrawal, resubmitting the branch re-opens it. " +
    "Withdrawing the change a stuck stop names lifts that stop, and the line behind it runs again. The " +
    "submitter can also replace the branch with a head that clears the stuck reason. Resubmitting the same " +
    "content sticks on the same ground. On a queue the installed Yrd service runs, the request is filed for the " +
    "queue's next round (as a local submit is) and says 'retire requested locally'."
  const withdrawOptions = <T extends { option: (flags: string, description: string) => T }>(command: T): T =>
    command
      .option("--json", "emit stable JSON")
      .option("--submitter <agent>", WITHDRAW_SUBMITTER_HELP)
      .option("--notify <seat>", "the coordination seat recorded as Recipient:; no notice is sent (27262)")
      .option("--queue <value>", QUEUE_HELP)
      .option("--reason <text>", "why the change leaves the line, written on the record")
  const queueEnd = async (
    branch: string | undefined,
    options: PauseOptions & {
      issue?: string
      local?: boolean
      discard?: boolean
      releaseCheckout?: boolean
      retire?: boolean
      tip?: string
      supersededBy?: string
      submodules?: boolean
      dryRun?: boolean
      apply?: boolean
      repo?: string
    },
    command: "withdraw" | "drop",
  ): Promise<void> => {
    if (
      options.discard &&
      (command !== "drop" ||
        (!options.local && !options.retire) ||
        (options.local && options.retire) ||
        branch === undefined ||
        options.tip === undefined ||
        (options.releaseCheckout && !options.local))
    ) {
      throw new Error(
        "--discard requires drop <branch> (--local | --retire) --tip <full-commit>; --release-checkout requires --local",
      )
    }
    if (options.supersededBy !== undefined) {
      // @cto rulings (task/incident-clear-body, 44e1fa74): the undo pointer rides only on a reviewed discard, whose
      // retirement row it joins; anywhere else no row would carry it, so it is refused rather than ignored.
      if (
        command !== "drop" ||
        !options.discard ||
        (!options.retire && !options.local) ||
        options.releaseCheckout ||
        branch === undefined
      ) {
        throw new Error(
          "--superseded-by requires drop <branch> (--local | --retire) --discard --tip <full-commit> --issue <id> --reason <why>; " +
            "it records the commit that superseded the discarded tip on that retirement row",
        )
      }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(options.supersededBy)) {
        throw new Error(
          `--superseded-by ${options.supersededBy} is not a full commit oid; name the superseding commit's full hash`,
        )
      }
    }
    if (
      command === "drop" &&
      (options.retire || options.releaseCheckout) &&
      (options.tip === "<root-tip>" || options.tip === "<observed-full-oid>")
    ) {
      throw new Error(`replace --tip ${options.tip} with the branch's exact full commit`)
    }
    if (command === "drop" && options.reason?.trim() === "<why>" && (options.retire || options.releaseCheckout)) {
      throw new Error("replace --reason <why> with the reason for this retirement")
    }
    // 38941: `drop <branch> --issue <id>` declares the issue that now owns a branch whose recorded binding names no
    // bead. Yrd compares the two and refuses a binding that resolves and differs, so this is a declaration, never a
    // way to retire someone else's branch quietly.
    const declaresRebind = command === "drop" && branch !== undefined && options.issue !== undefined
    if (
      options.local !== true &&
      !declaresRebind &&
      !(options.retire && options.discard && branch !== undefined) &&
      (branch === undefined) === (options.issue === undefined)
    ) {
      throw new Error("drop needs exactly one branch or --issue <id>")
    }
    if (options.local === true && (branch === undefined || options.tip === undefined)) {
      throw new Error("drop --local needs a branch and --tip <expected-commit>")
    }
    if (
      options.retire &&
      (command !== "drop" ||
        options.local ||
        branch === undefined ||
        options.tip === undefined ||
        (!options.discard && !options.reason?.trim()))
    ) {
      throw new Error(
        "drop --retire needs a branch, --tip <full-commit> and --reason <why>; choose origin retirement or local cleanup",
      )
    }
    if (options.repo !== undefined) {
      // 38854 (@cto ec92a905): a drop that is not a local one never reads --repo, so accepting the flag there would
      // silently drop it. Refuse instead of ignoring it, and refuse a path that cannot be the author store: an
      // unchecked path would resolve no branch and report "already gone", a false all-clear.
      if (options.local !== true) {
        throw new Error(
          `--repo applies to a local drop only; a drop of another checkout's branch is drop <branch> --local --repo <path>`,
        )
      }
      const named = resolve(options.repo)
      let namedTopLevel: string | undefined
      try {
        namedTopLevel = realpathSync(named)
      } catch {
        namedTopLevel = undefined
      }
      if (namedTopLevel === undefined || repositoryHere(namedTopLevel) !== namedTopLevel) {
        throw new Error(
          `--repo ${options.repo} is not a git repository; name that checkout's top level, or drop the flag to use this checkout`,
        )
      }
    }
    if (options.tip !== undefined && options.local !== true && options.retire !== true) {
      throw new Error("--tip requires drop --local or --retire")
    }
    if (
      command === "drop" &&
      options.local &&
      !options.releaseCheckout &&
      options.dryRun &&
      branch !== undefined &&
      options.tip !== undefined
    ) {
      const argv = ["drop", branch, "--local", "--tip", options.tip]
      for (const [flag, value] of [
        ["--issue", options.issue],
        ["--queue", options.queue],
        ["--repo", options.repo],
        ["--submitter", options.submitter],
        ["--reason", options.reason],
        ["--notify", options.notify],
        ["--superseded-by", options.supersededBy],
      ] as const) {
        if (value !== undefined) argv.push(flag, value)
      }
      if (options.discard) argv.push("--discard")
      if (options.json) argv.push("--json")
      let apply = formatYrdCommand(io, argv, io.cwd)
      const authorRepo = repositoryHere(cwd())
      if (authorRepo !== undefined) {
        const selection = await resolveGitSelection(authorRepo, { env })
        const git = gitIn(authorRepo, undefined, selection, { env })
        if ((await refAt(git, `refs/heads/${branch}`)) === undefined) {
          const held = await componentsHoldingBranch(authorRepo, git, selection, env, branch)
          if (held.length > 0) apply = componentDropHint(io, branch, held, argv)
        }
      }
      throw new Error(
        (options.discard
          ? "drop --local --discard has no preview; in a component author checkout it logs and reads back the discard decision, then deliberately loses local component content; it keeps no Git object custody. In a queue-backed root checkout the dropped event keeps the exact tip and only the local name goes.\n"
          : "drop --local has no preview; it writes the event that keeps the tip at origin, then deletes the local branch.\n") +
          `To apply: ${apply}`,
      )
    }
    if (
      (options.submodules || (options.dryRun && !options.retire) || options.apply) &&
      (command !== "drop" || options.issue === undefined || (options.local && !options.releaseCheckout))
    ) {
      throw new Error(
        options.local && !options.releaseCheckout
          ? "--submodules, --dry-run and --apply belong to drop --issue <id>, not the branch form; " +
              "drop <branch> --local --tip needs no issue binding (30106)"
          : "--submodules, --dry-run and --apply require drop --issue <id>",
      )
    }
    if (options.local && options.dryRun && options.apply) throw new Error("choose --dry-run or --apply")
    if (
      options.releaseCheckout &&
      (command !== "drop" || !options.local || !options.issue?.trim() || !options.reason?.trim())
    ) {
      throw new Error(
        "--release-checkout requires drop --local <branch> --tip <full-commit> --issue <id> --reason <why>",
      )
    }
    let subject:
      | {
          command: "withdraw" | "drop"
          branch: string
          retire?: Readonly<{ tip: string; discard?: boolean; issue?: string; supersededBy?: string; dryRun?: true }>
        }
      | { command: "drop-issue"; issue: string; submodules?: boolean; apply?: boolean; dryRun?: boolean }
      | {
          command: "drop-local"
          branch: string
          tip: string
          issue?: string
          releaseCheckout?: boolean
          discard?: boolean
          supersededBy?: string
          submodules?: boolean
          dryRun?: boolean
          apply?: boolean
        }
    if (command === "drop" && options.local === true && branch !== undefined && options.tip !== undefined) {
      subject = {
        command: "drop-local",
        ...(options.repo === undefined ? {} : { authorRepo: options.repo }),
        discard: options.discard,
        ...(options.supersededBy === undefined ? {} : { supersededBy: options.supersededBy }),
        releaseCheckout: options.releaseCheckout,
        submodules: options.submodules,
        dryRun: options.dryRun,
        apply: options.apply,
        branch,
        tip: options.tip,
        ...(options.issue === undefined ? {} : { issue: options.issue }),
      }
    } else if (branch !== undefined) {
      subject = {
        command,
        branch,
        ...(options.retire && options.tip !== undefined
          ? {
              retire: {
                tip: options.tip,
                ...(options.discard === undefined ? {} : { discard: options.discard }),
                ...(options.issue === undefined ? {} : { issue: options.issue }),
                ...(options.supersededBy === undefined ? {} : { supersededBy: options.supersededBy }),
                ...(options.dryRun ? { dryRun: true as const } : {}),
              },
            }
          : {}),
      }
    } else if (command === "drop" && options.issue !== undefined) {
      subject = {
        command: "drop-issue",
        issue: options.issue,
        submodules: options.submodules,
        apply: options.apply,
        dryRun: options.dryRun,
      }
    } else throw new Error("withdraw needs a branch")
    // A cold retained component store is a bare Git directory, so a queue cannot be
    // resolved from it; the drop is aimed at the store itself (30094).
    const retainedStore =
      options.queue === undefined && command === "drop" ? retainedComponentStoreHere(cwd()) : undefined
    // An unwritable intake refuses by name; it never falls back to the direct path.
    // Resolved offline (no clone, no remote read): a seat without a GitHub credential reaches its answer.
    // When a service is declared but the queue cannot be named offline, the direct path runs and its failure names
    // why the request rule did not apply (@cto 54a950bb), so a credential refusal there never reads as a mystery.
    let unnamedOffline: string | undefined
    // hh 41081 (@cto 26ed4b36, 4286f8d5): `drop --retire` filed against the installed service's own queue is a
    // REQUEST: it carries the exact tip and the reason, and the service runs the one drop --retire path with the
    // requester as By:. A dry run stays direct.
    const requestKind =
      retainedStore === undefined &&
      subject.command === "drop" &&
      subject.retire !== undefined &&
      subject.retire.dryRun !== true &&
      subject.retire.discard !== true
        ? ("retire" as const)
        : undefined
    if (requestKind !== undefined && subject.command === "drop") {
      const verb = requestKind
      const service = await installedServiceRoot(env, io.ownLocation)
      // A queue that cannot be named offline (a clone with no recorded origin/HEAD and no --queue) is not provably the
      // service's, so the request rule does not apply; the direct path resolves it.
      const location =
        service === undefined
          ? undefined
          : await resolveQueueWorkdir(cwd(), options.queue, env, io.ownLocation).catch((cause: unknown) => {
              unnamedOffline = cause instanceof Error ? cause.message : String(cause)
              return undefined
            })
      if (
        service !== undefined &&
        location !== undefined &&
        location.workdir === queueRoot(service, location.address)
      ) {
        if (typeof process.getuid !== "function") {
          throw new Error(`${verb} request cannot read the caller's uid on this platform`)
        }
        const queue = location.address.queue
        if (queue === undefined) {
          throw new Error(`${verb} ${subject.branch}: the queue has no target branch; pass --queue`)
        }
        const requester = resolveSubmitter(options.submitter, env)
        const at = new Date().toISOString()
        const retire = subject.retire
        if (retire === undefined || options.reason === undefined || options.reason.trim() === "") {
          throw new Error(
            `drop ${subject.branch} --retire needs --reason <why>: the request records why the branch goes`,
          )
        }
        const intent = {
          intent: "retire" as const,
          queue,
          branch: subject.branch,
          head: retire.tip,
          requester,
          uid: process.getuid(),
          at,
          reason: options.reason,
          ...(retire.issue === undefined ? {} : { issue: retire.issue }),
          ...(retire.supersededBy === undefined ? {} : { supersededBy: retire.supersededBy }),
        }
        const done = "retired"
        let filed: ReturnType<typeof writeQueueIntent>
        try {
          filed = writeQueueIntent(location.workdir, intent)
        } catch (cause) {
          throw new Error(
            `${verb} ${subject.branch}: the queue service's intake ${location.workdir} refused the request: ${cause instanceof Error ? cause.message : String(cause)}; nothing was ${done} and no direct ${verb} was tried`,
            { cause },
          )
        }
        const id = `retire-${basename(filed.file, ".json")}`
        // Like a submit, the request wakes the running queue rather than waiting for its next interval (queue-30s
        // phase 0(a), @dev/5 residual 1). It already stands, so a failed wake is said and costs one interval.
        try {
          wakeQueue(location.workdir)
        } catch (cause) {
          io.stderr(
            `yrd: ${verb} ${subject.branch} is requested (${id}) but the queue at ${location.workdir} could not be woken: ` +
              `${cause instanceof Error ? cause.message : String(cause)}; its next woken round runs the request\n`,
          )
        }
        const show = `yrd queue show ${subject.branch}`
        const standingAt = filed.alreadyStood ? readQueueIntent(filed.file)?.at : undefined
        io.stdout(
          options.json === true
            ? `${JSON.stringify({ ...intent, state: "requested", id, file: filed.file, alreadyStood: filed.alreadyStood, show })}\n`
            : filed.alreadyStood
              ? `${verb} request ${id} already stands for ${subject.branch}${standingAt === undefined ? "" : ` (filed ${standingAt})`}; nothing new was written; the queue's next round ${verb === "retire" ? "runs it" : "ends it"}. See: ${show}\n`
              : `${verb} requested locally (request ${id}); not ${done} yet: the queue's next round ${verb === "retire" ? "runs it" : "ends it"}. See: ${show}\n`,
        )
        setExit(0)
        return
      }
    }
    const direct = async (): Promise<YrdCliExitCode> => {
      const location = retainedStore === undefined ? await resolveQueueLocation(cwd(), options.queue, env) : undefined
      const selection = location?.selection ?? (await resolveGitSelection(cwd(), { env }))
      if (retainedStore !== undefined) {
        const remotes = (await gitIn(retainedStore, undefined, selection, { env })(["remote"])).split("\n")
        if (!remotes.includes("origin")) {
          throw new Error(
            `${retainedStore}: cold component store has no origin remote, so no published main can prove its branches; nothing was removed`,
          )
        }
      }
      // 38854: a named --repo is the author store, so a drop aimed at another checkout does not resolve the branch in
      // the queue s own clone; without the flag nothing changes.
      const dropRepo = retainedStore ?? (options.repo === undefined ? location?.repo : resolve(options.repo))
      if (dropRepo === undefined) throw new Error(`${cwd()}: drop resolved no repository`)
      return coreQueueCommand(
        dropRepo,
        io,
        {
          ...subject,
          by: resolveSubmitter(options.submitter, env),
          ...(options.notify === undefined ? {} : { recipient: options.notify }),
          ...(options.reason === undefined ? {} : { reason: options.reason }),
        },
        {
          json: options.json,
          env,
          log: log(),
          selection,
          populateReference: location?.owned,
          queue: location?.queue,
          workdir: location?.workdir,
        },
      )
    }
    if (options.head !== undefined) {
      throw new Error(
        `withdraw ${branch ?? ""}: --head names the commit a queued request ends, and this queue is withdrawn directly (no installed service runs it), so nothing would carry it; drop --head`,
      )
    }
    const offlineHint =
      unnamedOffline === undefined
        ? undefined
        : `the queue could not be named offline (${unnamedOffline}), so the service request rule did not apply; pass --queue <address>`
    let code: YrdCliExitCode
    try {
      code = await direct()
    } catch (cause) {
      const said = cause instanceof Error ? cause.message : String(cause)
      const repo = options.repo === undefined ? cwd() : resolve(options.repo)
      const cured =
        subject.command === "drop-local" ? dropTransportCure(said, subject.branch, subject.tip, repo) : undefined
      if (cured !== undefined) throw new Error(cured, { cause })
      if (offlineHint === undefined) throw cause
      throw new Error(`${said}\n${offlineHint}`, { cause })
    }
    if (offlineHint !== undefined && code !== 0) io.stderr(`yrd: ${offlineHint}\n`)
    setExit(code)
  }

  type SweepCandidatesOptions = Readonly<{
    json?: boolean
    dryRun?: boolean
    remote?: string
    batchSize?: number
    queue?: string
  }>
  const SWEEP_CANDIDATES_DESCRIPTION =
    "sweep stranded candidate refs (refs/heads/yrd/candidates/* and refs/yrd/candidates/*) using leased push deletes"
  const sweepCandidatesOptions = (command: CliCommand): CliCommand =>
    command
      .option("--dry-run", "list candidate refs without deleting")
      .option("--remote <name>", "git remote to sweep (defaults to target remote)")
      .option("--batch-size <count>", "number of refs to delete in each leased push batch (default: 50)", int)
      .option("--queue <value>", QUEUE_HELP)
      .option("--json", "emit stable JSON")

  const queueSweepCandidates = async (options: SweepCandidatesOptions): Promise<void> => {
    const location = await resolveQueueLocation(cwd(), options.queue, env)
    setExit(
      await coreQueueCommand(
        location.repo,
        io,
        {
          command: "sweep-candidates",
          dryRun: options.dryRun,
          remote: options.remote,
          batchSize: options.batchSize,
        },
        {
          json: options.json,
          env,
          log: log(),
          selection: location.selection,
          populateReference: location.owned,
          queue: location.queue,
          workdir: location.workdir,
        },
      ),
    )
  }

  const queueIgnore = async (branch: string, options: PauseOptions, ignored: boolean): Promise<void> => {
    let action: Parameters<typeof coreQueueCommand>[2]
    if (ignored) {
      const reason = options.reason
      if (reason === undefined || reason.trim() === "") {
        io.stderr(`yrd-ignore-reason-required: ${branch}: ignoring an open change requires --reason <text>\n`)
        setExit(2)
        return
      }
      action = { command: "ignore", branch, by: resolveSubmitter(options.notify, env), reason }
    } else {
      if (options.reason !== undefined) {
        io.stderr(`yrd-ignore-reason-conflict: ${branch}: unignore does not accept --reason\n`)
        setExit(2)
        return
      }
      action = { command: "unignore", branch, by: resolveSubmitter(options.notify, env) }
    }
    const location = await resolveQueueLocation(cwd(), options.queue, env)
    setExit(
      await coreQueueCommand(location.repo, io, action, {
        json: options.json,
        env,
        log: log(),
        selection: location.selection,
        populateReference: location.owned,
        queue: location.queue,
        workdir: location.workdir,
      }),
    )
  }

  const queueSubmit = async (branch: string | undefined, options: SubmitOptions): Promise<void> => {
    if (options.prepare === true || (options.gitlink?.length ?? 0) > 0) {
      throw new Error(
        "--prepare/--gitlink are gone: commit the gitlink locally (git super), then yrd submit <branch>; the queue publishes the child commits.",
      )
    }
    if (options.ctoVerdict !== undefined) {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(options.ctoVerdict)) {
        throw new Error(`--cto-verdict requires a full Tribe message ID, got ${JSON.stringify(options.ctoVerdict)}`)
      }
    }
    if (options.pass !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(options.pass)) {
      throw new Error(`--pass requires a full Tribe message ID, got ${JSON.stringify(options.pass)}`)
    }
    const { submitter } = submitterOption(options, env, io)
    if (submitter === "unknown") {
      throw new Error(
        "submitter resolves to unknown; set --submitter <agent> or YRD_DEFAULT_SUBMITTER so the queue can deliver its result. The host launcher derives its default from TRIBE_SESSION_NAME.",
      )
    }
    const localEnv = { ...env, GIT_NO_LAZY_FETCH: "1" }
    const location = await resolveQueueLocation(cwd(), options.queue, localEnv, "submit")
    const authorPath = realpathSync(location.repo)
    const git = gitIn(authorPath, undefined, location.selection, { env: localEnv })
    const queue = location.queue
    if (queue === undefined) {
      throw new Error(`submit at ${authorPath} has no target branch; pass --queue <branch> or <repo>@<branch>`)
    }
    await git(["check-ref-format", `refs/heads/${queue}`])
    let requestedBranch = branch
    if (requestedBranch === undefined) {
      try {
        requestedBranch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"])).trim()
      } catch (cause) {
        throw new Error(
          `submit at ${authorPath} cannot read the local branch: ${cause instanceof Error ? cause.message : String(cause)}; pass yrd submit <branch>`,
          { cause },
        )
      }
    }
    await git(["check-ref-format", `refs/heads/${requestedBranch}`])
    refuseTarget(requestedBranch, queue)
    const head = await refAt(git, `refs/heads/${requestedBranch}`)
    if (head === undefined || !/^[0-9a-f]{40}$/u.test(head)) {
      // #43649: @in may have moved this run to another checkout than the one the caller stood in. When the caller's
      // directory holds the branch, say which checkout this run read and the command that selects the owning one,
      // instead of asking for a commit that already exists.
      const callerRepo = io.callerCwd === undefined ? undefined : repositoryHere(io.callerCwd)
      if (callerRepo !== undefined && realpathSync(callerRepo) !== authorPath) {
        const callerHead = await refAt(
          gitIn(callerRepo, undefined, location.selection, { env: localEnv }),
          `refs/heads/${requestedBranch}`,
        )
        if (callerHead !== undefined && /^[0-9a-f]{40}$/u.test(callerHead)) {
          throw new Error(
            `local branch ${requestedBranch} in ${authorPath} has no full commit head: this run selected ${authorPath}, and ${callerRepo} is the checkout that holds the branch at ${callerHead.slice(0, 8)}. Submit from the owning checkout:\n  ${formatYrdCommand(
              io,
              [
                "submit",
                requestedBranch,
                ...(options.submitter === undefined ? [] : ["--submitter", options.submitter]),
                ...(options.issue === undefined ? [] : ["--issue", options.issue]),
                ...(options.ctoVerdict === undefined ? [] : ["--cto-verdict", options.ctoVerdict]),
              ],
              callerRepo,
            )}`,
          )
        }
      }
      throw new Error(
        `local branch ${requestedBranch} in ${authorPath} has no full commit head; commit it before submitting`,
      )
    }
    if (typeof process.getuid !== "function") {
      throw new Error("local submit cannot read the caller's uid on this platform")
    }
    // The gate's own list and matcher, asked before the change is queued: the merge gate still decides (41086).
    const targets: string[] = []
    for (const ref of [`refs/remotes/origin/${queue}`, `refs/heads/${queue}`]) {
      const at = await refAt(git, ref)
      if (at !== undefined && !targets.includes(at)) targets.push(at)
    }
    const [declaredAt] = targets
    if (declaredAt === undefined) {
      io.stderr(
        `yrd: ${authorPath} has no local ${queue} (origin/${queue} or ${queue}), so review-gated paths were not checked at submit; the merge gate still checks them\n`,
      )
      // Without a local target the queue's `verdict-seat:` is unreadable here, so the reader judges alone: @cto,
      // its own default.
      if (options.ctoVerdict !== undefined) await judgeCitedVerdict(io, git, options.ctoVerdict, head, undefined)
      io.stderr(`${PRE_SUBMIT_SKIPPED}no local ${queue} to read the target checks from\n`)
      if (options.pass !== undefined) await judgePass(io, git, options.pass, head)
      else io.stderr(`yrd: no local ${queue}, so whether this queue requires --pass was not read\n`)
    } else {
      const declared = await readConfig(git, declaredAt, { branch: queue, remote: "origin" })
      const paths = declared === undefined ? undefined : verdictGatedPaths(declared)
      // hh 42525 (@cto f3060f89): an author's local target can predate a merge minutes old; this host's queue clone
      // saw it. Asked read-only, never origin: a parent already landed is the base, not the stale local one.
      const lines: { line: string; landed: boolean }[] = []
      const gated =
        paths === undefined
          ? undefined
          : await submittedPublicationPath(git, paths, head, targets, {
              ...landedProbe(join(location.workdir, "repo"), queue, location.selection, localEnv, (line) =>
                lines.push({ line, landed: false }),
              ),
              report: (line, landed) => lines.push({ line, landed }),
            })
      for (const row of lines) {
        if (gated !== undefined || row.landed) io.stderr(`yrd: ${row.line}\n`)
      }
      if (gated !== undefined && declared !== undefined) {
        if (options.ctoVerdict === undefined) {
          throw new Error(
            `${missingVerdictReason(gated)}; nothing was submitted (the queue's .yrd.yml at ${declaredAt.slice(0, 12)} gates this path)`,
          )
        }
        await judgeSubmittedVerdict(io, git, declared, options.ctoVerdict, head, declaredAt, {
          clone: join(location.workdir, "repo"),
          selection: location.selection,
          env: localEnv,
        })
      } else if (options.ctoVerdict !== undefined) {
        // hh 45064 (@chief; @cto/hightea 8ffdcef0): the merge gate reads a verdict only for a gated change, so a
        // citation here would otherwise ride the request as `review` and read as an approval afterwards. It is read
        // now; only a GO for the submitted head keeps it.
        await judgeCitedVerdict(io, git, options.ctoVerdict, head, declared?.verdictSeat)
        io.stderr(
          `yrd: --cto-verdict ${options.ctoVerdict} is a GO for ${head.slice(0, 12)}, checked at submit; the merge gate reads a verdict only for a change that hits ${
            paths === undefined
              ? `the queue's .yrd.yml at ${declaredAt.slice(0, 12)} declares no review-gated paths`
              : `this change touches none of the review-gated paths the queue's .yrd.yml at ${declaredAt.slice(0, 12)} declares`
          }\n`,
        )
      }
      if (declared?.passRequired === true) {
        if (options.pass === undefined) {
          throw new Error(
            `this queue requires --pass <message id>: a colleague’s PASS verdict naming head ${head} (its id: tribe fetch --from <reviewer>); nothing was submitted (pass-required in the queue’s .yrd.yml at ${declaredAt.slice(0, 12)})`,
          )
        }
        await judgePass(io, git, options.pass, head)
      } else if (options.pass !== undefined) {
        await judgePass(io, git, options.pass, head)
      }
      if (declared?.preSubmit?.length) {
        const verdict = await runPreSubmit(
          git,
          authorPath,
          declared.checks,
          declared.preSubmit,
          { branch: requestedBranch, head },
          localEnv,
        ).catch((cause: unknown) => ({
          kind: "cannot-judge" as const,
          reason: `threw before a verdict: ${String(cause)}`,
        }))
        if (verdict.kind === "refuse") {
          throw new Error(`pre-submit refused ${requestedBranch}@${head}: ${verdict.reason}`)
        }
        if (verdict.kind === "cannot-judge") io.stderr(`${PRE_SUBMIT_SKIPPED}${verdict.reason}\n`)
      }
    }
    // A request is only a file the queue reads on its next round. Every round takes the round lock, and a running
    // service also writes its health document between rounds; a queue directory holding neither has never had a
    // round, so a request filed there is accepted and never read (beorn/ahpd, 2026-12-06; @cto 08437e94). Refuse
    // before anything is written, the queue directory included.
    const signs = [ROUND_LOCK, QUEUE_HEALTH_DOCUMENT].map((name) => join(location.workdir, name))
    const lastSign = Math.max(...signs.map((path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? -1))
    if (lastSign < 0) {
      throw new Error(
        `${authorPath}#${queue} has no queue: no Yrd round has ever run for it (no ${signs.join(" and no ")}); ` +
          "this repository does not land through Yrd; nothing was submitted. If it should, its owner starts a service for it",
      )
    }
    const quietMs = Date.now() - lastSign
    if (quietMs > HEARTBEAT_GRACE_MS) {
      io.stderr(
        `yrd: the queue in ${location.workdir} last showed a round ${String(Math.round(quietMs / 60_000))} min ago, ` +
          "so its service may be down; the request waits for the next round\n",
      )
    }
    const intent = {
      intent: "submit" as const,
      queue,
      authorPath,
      head,
      branch: requestedBranch,
      submitter,
      ...(options.issue === undefined ? {} : { issue: options.issue }),
      ...(options.ctoVerdict === undefined ? {} : { review: options.ctoVerdict }),
      uid: process.getuid(),
      at: new Date().toISOString(),
    }
    if (options.dryRun === true) {
      io.stdout(
        options.json === true
          ? `${JSON.stringify({ ...intent, requested: false, dryRun: true, message: "would request locally" })}\n`
          : `would request locally: ${requestedBranch} at ${head} from ${authorPath}\n`,
      )
      return
    }
    const { file, alreadyStood } = writeQueueIntent(location.workdir, intent)
    const id = basename(file, ".json")
    const standing = alreadyStood ? readQueueIntent(file) : undefined
    // A settled receipt is the record of the last request that occupied this slot. Naming it on a fresh filing
    // tells the caller that a refusal on file was superseded, not repeated (hh 39966-custody, 2026-12-08).
    const earlier = alreadyStood ? undefined : readQueueIntent(settledQueueIntentFile(file))
    const earlierOutcome = earlier?.intent === "submit" ? earlier.outcome : undefined
    // The running queue starts its next round now, not at its next interval (queue-30s phase 0(a)). The request is
    // already recorded, so a wake that fails costs one interval: said, never thrown and never silent.
    try {
      wakeQueue(location.workdir)
    } catch (cause) {
      io.stderr(
        `yrd: submit ${requestedBranch} is requested (${id}) but the queue at ${location.workdir} could not be woken: ` +
          `${cause instanceof Error ? cause.message : String(cause)}; its next woken round picks the request up\n`,
      )
    }
    if (earlierOutcome !== undefined) {
      io.stderr(
        `yrd: request ${id} supersedes the ${earlierOutcome.kind} submit request for ${requestedBranch} settled at ` +
          `${earlierOutcome.at}${earlierOutcome.kind === "refused" ? `: ${earlierOutcome.reason}` : ""}\n`,
      )
    }
    io.stdout(
      options.json === true
        ? `${JSON.stringify({ ...intent, requested: true, alreadyStood, id, file, ...(earlierOutcome === undefined ? {} : { supersedes: earlierOutcome }) })}\n`
        : alreadyStood
          ? `submit request ${id} already stands for ${requestedBranch} at ${head}` +
            `${standing?.at === undefined ? "" : ` (filed ${standing.at})`}; nothing new was written; the queue's next round reads it\n`
          : `submit requested locally (request ${id})\n`,
    )
  }
  const queue = program.command("queue").description("the line of changes for the target branch")
  queue.helpCommand(false)
  const runs = program.command("runs").description("lookup or activate durable numbers within one queue")
  runs.helpCommand(false)
  runs
    .command("show <run-address>")
    .description("read a published run by full repository@branch#number address")
    .option("--json", "emit stable JSON")
    .action(async (operand: string, options: { json?: boolean }) => {
      const address = parseRunAddress(operand)
      const location = await resolveQueueLocation(cwd(), formatQueueAddress(address.queue), env)
      const lookup = await lookupRunIndex(
        // #40878 (@cto post-merge review c49c746c): this command's env, never process.env.
        createEventStore(
          location.repo,
          "origin",
          location.selection,
          createLegacyBackend(location.selection.executable, env),
        ),
        address.queue.queue,
        address.number,
      )
      if (lookup.kind === "unknown") {
        throw new Error(
          `${RUN_INDEX_CODES.unknown}: parsed ${address.canonical}; ${runIndexRef(address.queue.queue)}:${runIndexPath(address.number)} on ${address.queue.transport} has no entry; indexed range is ${lookup.knownThrough === 0 ? "empty" : `1..${lookup.knownThrough} (may have gaps)`}`,
        )
      }
      const journal = join(location.workdir, "logs", `${lookup.record.id}.jsonl`)
      let detail:
        | Readonly<{ status: "available"; records: ReturnType<typeof readRunLog> }>
        | Readonly<{ status: "unavailable"; reason: string }>
      try {
        const records = readRunLog(join(location.workdir, "logs"), lookup.record.id)
        if (!records.some((record) => record.kind === "run" && record.run === lookup.record.id)) {
          throw new Error(`${journal} has no header for indexed run ${lookup.record.id}`)
        }
        detail = { status: "available", records }
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
        detail = {
          status: "unavailable",
          reason: `${journal} and ${journal}.gz are absent on this host; the index record remains authoritative`,
        }
      }
      const product = { address: address.canonical, number: lookup.number, record: lookup.record, detail }
      io.stdout(
        options.json === true
          ? `${JSON.stringify(product)}\n`
          : [
              `${product.address}  ${lookup.record.id}  ${lookup.record.startedAt}  ${lookup.record.host}  ${lookup.record.actor}  first queue tip ${lookup.record.firstQueueTip}`,
              ...(detail.status === "available"
                ? detail.records.map((record) => JSON.stringify(record))
                : [detail.reason]),
            ].join("\n") + "\n",
      )
    })
  runs
    .command("activate <queue-address>")
    .description("create the run index once for an existing queue, after its CODE carrier lands")
    .option("--json", "emit stable JSON")
    .action(async (operand: string, options: { json?: boolean }) => {
      const address = parseQueueAddress(operand)
      if (address.kind !== "remote") {
        throw new Error(`${operand}: activation needs a portable remote <repo>@<branch> address`)
      }
      const canonical = formatQueueAddress(address)
      const location = await resolveQueueLocation(cwd(), canonical, env)
      const oid = await activateRunIndex(
        // #40878 (@cto post-merge review c49c746c): this command's env, never process.env.
        createEventStore(
          location.repo,
          "origin",
          location.selection,
          createLegacyBackend(location.selection.executable, env),
        ),
        address.queue,
        new Date(),
      )
      const product = { queue: canonical, ref: runIndexRef(address.queue), oid }
      io.stdout(
        options.json === true ? `${JSON.stringify(product)}\n` : `${canonical}: activated ${product.ref} at ${oid}\n`,
      )
    })
  queue
    .command("submit [branch]")
    .description("request local submission; defaults to the branch checked out here")
    .addOption(new Option("--prepare").hideHelp())
    .option("--json", "emit stable JSON")
    .option("--submitter <agent>", SUBMITTER_HELP)
    .option("--notify <seat>", NOTIFY_HELP)
    .option("--issue <id>", ISSUE_HELP)
    .option("--cto-verdict <message-id>", "include the CTO’s exact-head Tribe verdict in the local request")
    .option("--pass <message-id>", "a colleague’s PASS verdict for this exact head, required where the queue declares pass-required")
    .option("--dry-run", DRY_RUN_HELP)
    .option("--queue <value>", QUEUE_HELP)
    .addOption(
      new Option("--gitlink <path=sha>")
        .argParser((value: string, previous: string[]) => [...previous, value])
        .default([])
        .hideHelp(),
    )
    .addHelpSection("On submit:", SUBMIT_HELP)
    .addHelpSection(
      "Before submitting:",
      "Commit your changes and gitlinks locally on your own branch. The queue publishes the commits. --dry-run checks the local head and writes no request.",
    )
    .action(async (branch, options) => queueSubmit(branch, options as SubmitOptions))
  queue
    .command("health")
    .description("print the service's own health document, as the service last wrote it; the declared supervisor probe")
    .option("--queue <value>", QUEUE_HELP)
    .addHelpSection(
      "On health:",
      "Reads a file and nothing else — no network, no declaration, no second judgement of the queue. " +
        "The service writes the document as it starts and at the end of every round, and restates it on a " +
        "heartbeat between, so this reports the loop's own verdict rather than forming one; past the document's " +
        "own deadline it reports overdue. Exits 0 healthy, 1 no document, 2 stuck or overdue, 3 the document is unreadable.",
    )
    .action(async (options) => {
      const declared = options as { queue?: string }
      // Computed, never created: the probe clones nothing and asks no remote (hh 38659).
      const { workdir, resolution } = await resolveQueueWorkdir(cwd(), declared.queue, env)
      setExit(await queueHealthCommand(workdir, resolution, io))
    })
  queue
    .command("pause")
    .description(
      "stop checking and merging while the service keeps the queue visible; a --reason pause still accepts " +
        "submissions, while --maintenance also stops intake for a fenced migration",
    )
    .option("--json", "emit stable JSON")
    .option("--notify <seat>", "name who paused the queue")
    .option("--queue <value>", QUEUE_HELP)
    .option("--reason <text>", "why checking and merging are paused; submissions remain open")
    .option("--maintenance <reason>", "stop submissions as well for a fenced migration")
    .action(async (options) => {
      const declared = options as PauseOptions
      if ((declared.reason === undefined) === (declared.maintenance === undefined)) {
        throw new Error("queue pause needs exactly one of --reason <text> or --maintenance <reason>")
      }
      const location = await resolveQueueLocation(cwd(), declared.queue, env)
      setExit(
        await coreQueueCommand(
          location.repo,
          io,
          {
            by: resolveSubmitter(declared.notify, env),
            command: "pause",
            reason: declared.maintenance ?? declared.reason ?? "",
            ...(declared.maintenance === undefined ? {} : { cause: "maintenance" as const }),
          },
          {
            json: declared.json,
            env,
            log: log(),
            selection: location.selection,
            populateReference: location.owned,
            queue: location.queue,
            workdir: location.workdir,
          },
        ),
      )
    })
  queue
    .command("mark [branch]")
    .description(
      "mark one change fixes-main so the next round takes it first among the waiting changes (a round already " +
        "running finishes first). Only for a change that cures a broken main: a red, a Worker that will not boot, a " +
        "failed deploy. At most one stands at a time, bound to the exact --head: a new head clears it. The seat is " +
        "self-declared (--submitter or the launch identity), and the journal line naming it is the audit record. " +
        "With no branch it shows the standing mark; --clear withdraws it",
    )
    .option("--json", "emit stable JSON")
    .option("--queue <value>", QUEUE_HELP)
    .option("--head <sha>", "the exact head the mark names, in full (yrd queue show <branch> prints it)")
    .option("--fixes-main <cure>", "the red or outage this change cures, on one line")
    .option("--clear", "withdraw the standing mark")
    .option("--submitter <seat>", "who marks or clears; the mark and the journal record it")
    .action(async (branch: string | undefined, options) => {
      setExit(await queueMarkCommand(cwd(), branch, options as QueueMarkOptions, env, io))
    })
  queue
    .command("override")
    .description(
      "hold one declared merge check off for a bounded window, without a commit to the gated repository: " +
        "--check <name> --off --until <time> --reason <text>; --check <name> --clear --reason <text>; --list",
    )
    .option("--check <name>", "the declared merge check to turn off or back on")
    .option("--off", "turn the check off at merge until --until")
    .option("--clear", "turn the check back on now")
    .option("--list", "print the override table, active and expired entries alike")
    .option("--until <time>", "an ISO instant, or HH:MM on this host's clock; at most 12 h from now")
    .option("--reason <text>", "why; required for --off and --clear")
    .option("--json", "emit stable JSON")
    .option("--notify <seat>", "name who set or cleared the override")
    .option("--queue <value>", QUEUE_HELP)
    .addHelpSection(
      "On override:",
      "Applies at MERGE judging only; submit verdicts and the declaration are untouched. The first round " +
        "after a set applies it, and the first round after --clear or --until runs the check again. An " +
        "expired entry reads as expired, never as absent. The actor is the claimed git actor until the " +
        "who-acted token lands (25074).",
    )
    .action(async (options) => {
      const declared = options as PauseOptions & {
        check?: string
        off?: boolean
        clear?: boolean
        list?: boolean
        until?: string
        reason?: string
      }
      const actions = [declared.off === true, declared.clear === true, declared.list === true].filter(Boolean).length
      if (actions !== 1) {
        io.stderr("yrd: queue override takes exactly one of --off, --clear or --list\n")
        setExit(1)
        return
      }
      const action = declared.off === true ? "off" : declared.clear === true ? "clear" : "list"
      const missing = [
        action !== "list" && declared.check === undefined ? "--check <name>" : undefined,
        action !== "list" && declared.reason === undefined ? "--reason <text>" : undefined,
        action === "off" && declared.until === undefined ? "--until <time>" : undefined,
      ].filter((flag): flag is string => flag !== undefined)
      if (missing.length > 0) {
        io.stderr(`yrd: queue override --${action} needs ${missing.join(", ")}\n`)
        setExit(1)
        return
      }
      const location = await resolveQueueLocation(cwd(), declared.queue, env)
      setExit(
        await coreQueueCommand(
          location.repo,
          io,
          {
            action,
            by: resolveSubmitter(declared.notify, env),
            command: "override",
            verified: false,
            ...(declared.check === undefined ? {} : { check: declared.check }),
            ...(declared.until === undefined ? {} : { until: declared.until }),
            ...(declared.reason === undefined ? {} : { reason: declared.reason }),
          },
          {
            json: declared.json,
            env,
            log: log(),
            selection: location.selection,
            populateReference: location.owned,
            queue: location.queue,
            workdir: location.workdir,
          },
        ),
      )
    })
  queue
    .command("drain-notify")
    .description("deliver the merged notices a round queued, in journal order; the queue sweeps this itself")
    .option("--json", "emit the drain summary as JSON")
    .option("--queue <value>", QUEUE_HELP)
    .option("--project-root <path>", "the project root the round used, handed to any notice that reads it")
    .option("--requeue-failed <reason>", "put every failed notice row back in the line once, naming the system cause")
    .action(async (options) => {
      const declared = options as { json?: boolean; queue?: string; projectRoot?: string; requeueFailed?: string }
      const location = await resolveQueueLocation(cwd(), declared.queue, env)
      setExit(
        await coreQueueCommand(
          location.repo,
          io,
          {
            command: "drain-notify",
            ...(declared.requeueFailed === undefined ? {} : { requeueFailed: declared.requeueFailed }),
          },
          {
            json: declared.json === true,
            env,
            log: log(),
            selection: location.selection,
            populateReference: location.owned,
            queue: location.queue,
            ...(declared.projectRoot === undefined ? {} : { projectRoot: declared.projectRoot }),
            workdir: location.workdir,
          },
        ),
      )
    })
  queue
    .command("archive")
    .description("move merged and cancelled histories ended at least seven days ago to cold custody")
    .option("--dry-run", "list exact eligible refs without writing")
    .option("--min-age <days>", "minimum whole days after the latest ending (at least 7; default: 7)", int)
    .option("--state <state>", "restrict to merged or cancelled histories (default: both)")
    .option("--limit <count>", "maximum transfers after filtering and oldest-first ordering", int)
    .option("--json", "emit stable JSON")
    .option("--notify <seat>", "name who archived the histories")
    .option("--queue <value>", QUEUE_HELP)
    .action(async (options) => {
      const declared = options as PauseOptions & {
        dryRun?: boolean
        minAge?: number
        state?: "merged" | "cancelled"
        limit?: number
      }
      const location = await resolveQueueLocation(cwd(), declared.queue, env)
      setExit(
        await coreQueueCommand(
          location.repo,
          io,
          {
            command: "archive",
            dryRun: declared.dryRun === true,
            by: resolveSubmitter(declared.notify, env),
            minAgeDays: declared.minAge,
            state: declared.state,
            limit: declared.limit,
          },
          {
            json: declared.json,
            env,
            log: log(),
            selection: location.selection,
            populateReference: location.owned,
            queue: location.queue,
            workdir: location.workdir,
          },
        ),
      )
    })
  queue
    .command("retire-root <queue-address>")
    .description("archive a pre-cutover percent-escaped queue root and leave a tombstone file in its place (28601)")
    .option("--dry-run", "print what would move and its byte counts, writing nothing")
    .option("--json", "emit stable JSON")
    .action(async (operand: string, options: { dryRun?: boolean; json?: boolean }) => {
      const address = parseQueueAddress(operand)
      const host = await hostWorkdirHere(cwd(), env, io.ownLocation)
      const result = await retireRetiredRoot({ host, address, dryRun: options.dryRun === true })
      if (options.json === true) {
        io.stdout(`${JSON.stringify(result)}\n`)
      } else {
        const verb =
          result.dryRun === true ? "would retire" : result.action === "skipped" ? "already retired" : "retired"
        io.stdout(
          `${verb} ${result.root}\n` +
            `archive ${result.archive} (${String(result.archiveBytes)} bytes, sha256 ${result.sha256})\n` +
            `${String(result.files)} files; net ${String(result.bytesFreed)} bytes freed\n` +
            (result.dryRun === true ? "" : `tombstone: ${result.tombstone}`),
        )
      }
      setExit(0)
    })
  withdrawOptions(queue.command("withdraw <branch>").description(WITHDRAW_DESCRIPTION))
    .addHelpSection("On withdraw:", WITHDRAW_HELP)
    .action(async (branch, options) => queueEnd(branch as string, options as PauseOptions, "withdraw"))
  sweepCandidatesOptions(queue.command("sweep-candidates").description(SWEEP_CANDIDATES_DESCRIPTION)).action(
    async (options) => queueSweepCandidates(options as SweepCandidatesOptions),
  )
  queue
    .command("resume")
    .description(
      "resume checking and merging on the next service interval; a stop the queue put on a stuck change also " +
        "lifts when that change is withdrawn or merged",
    )
    .option("--json", "emit stable JSON")
    .option("--notify <seat>", "name who resumed the queue")
    .option("--queue <value>", QUEUE_HELP)
    .option("--reason <text>", "why checking and merging may resume")
    .action(async (options) => {
      const declared = options as PauseOptions
      const location = await resolveQueueLocation(cwd(), declared.queue, env)
      setExit(
        await coreQueueCommand(
          location.repo,
          io,
          {
            by: resolveSubmitter(declared.notify, env),
            command: "resume",
            ...(declared.reason === undefined ? {} : { reason: declared.reason }),
          },
          {
            json: declared.json,
            env,
            log: log(),
            selection: location.selection,
            populateReference: location.owned,
            queue: location.queue,
            workdir: location.workdir,
          },
        ),
      )
    })
  queue
    .command("run")
    .description(
      "one round of queue work, run now rather than by the service; a round already running in the queue's " +
        "workdir finishes first",
    )
    .option("--json", "emit stable JSON")
    .option("--queue <value>", QUEUE_HELP)
    .option("--tier <value>", "which check tier to run: normal (default) or long")
    .option("--project-root <path>", "enable automatic issue closing using this repository's committed issues.yml")
    .action(async (options) => {
      const {
        json,
        queue,
        tier: tierOpt,
        projectRoot,
      } = options as {
        json?: boolean
        queue?: string
        tier?: string
        projectRoot?: string
      }
      let tier: "normal" | "long" | undefined
      if (tierOpt !== undefined) {
        if (tierOpt !== "normal" && tierOpt !== "long") {
          io.stderr(`yrd: --tier must be normal or long (got ${tierOpt})\n`)
          setExit(1)
          return
        }
        tier = tierOpt
      }
      const globalOptions = program.opts() as GlobalOptions
      const location = await resolveQueueLocation(cwd(), queue, env, "runner", (workdir, resolution) => {
        // The own-repository arm names the repository it read; the other arms are their own names.
        const source = resolution.kind === "own-repository" ? resolution.source : resolution.kind
        io.stderr(
          `yrd queue run: workdir ${workdir} (from ${globalOptions.workdir === undefined ? source : "--workdir"})\n`,
        )
      })
      const taken = await coreQueueCommand(
        location.repo,
        io,
        { command: "run", ...(tier === undefined ? {} : { tier }) },
        {
          ...(projectRoot === undefined ? {} : { projectRoot }),
          json,
          env,
          log: log(),
          selection: location.selection,
          populateReference: location.owned,
          queue: location.queue,
          workdir: location.workdir,
        },
      )
      setExit(taken)
    })
  queue
    .command("up")
    .description(
      "the service: the same round on a loop; a stuck change stops the line, and the service stays up holding " +
        "the stop and paging through queue health until the change is merged (yrd merge) or withdrawn " +
        "(yrd queue withdraw) or the queue is resumed; it exits 0 when the gitlink moves under it, 2 only when " +
        "no round can run at all",
    )
    .option("--interval <seconds>", "seconds between rounds (default 15)", int)
    .option("--project-root <path>", "enable automatic issue closing using this repository's committed issues.yml")
    .option("--json", "emit stable JSON")
    .option("--queue <value>", QUEUE_HELP)
    .action(async (options) => {
      const { interval, json, queue, projectRoot } = options as {
        interval?: number
        json?: boolean
        queue?: string
        projectRoot?: string
      }
      // A service that cannot read its own queue clone has no loop to write its
      // health, and the document on disk is the LAST service's: it would keep
      // reading `healthy` with `publication: fresh` while nothing runs (33946).
      // The page is written here, naming the Git failure, before the exit 2 that
      // keeps this service off Hab's relaunch allowlist.
      let upWorkdir: string | undefined
      let location: Awaited<ReturnType<typeof resolveQueueLocation>>
      try {
        location = await resolveQueueLocation(cwd(), queue, env, "runner", (workdir) => {
          upWorkdir = workdir
        })
      } catch (error) {
        if (upWorkdir === undefined) {
          // No queue root was named before the failure, so there is nowhere a page
          // could stand. Say that, rather than let the exit read as if one had run.
          io.stderr(
            "yrd: no queue root was resolved, so no health document was written; the failure above names the cause\n",
          )
        }
        if (upWorkdir !== undefined) {
          const reason = error instanceof Error ? error.message : String(error)
          const workdir = upWorkdir
          try {
            const health = await import("./queue-health.ts")
            health.writeQueueHealth(
              workdir,
              unreadableQueueHealthDocument(health.SERVICE, {
                reason,
                at: new Date().toISOString(),
                workdir,
              }),
            )
          } catch (writeError) {
            // Never silent: the page could not be written, so say where it would
            // have gone and why it did not.
            io.stderr(
              `yrd: could not write the unreadable-queue health document to ${workdir}: ${
                writeError instanceof Error ? writeError.message : String(writeError)
              }}\n`,
            )
          }
        }
        throw error
      }
      const taken = await coreQueueCommand(
        location.repo,
        io,
        { command: "up", ...(interval === undefined ? {} : { intervalSeconds: interval }) },
        {
          ...(projectRoot === undefined ? {} : { projectRoot }),
          json,
          env,
          log: log(),
          selection: location.selection,
          populateReference: location.owned,
          queue: location.queue,
          workdir: location.workdir,
        },
      )
      setExit(taken)
    })
  /**
   * A terminal with a keyboard on the other end. BOTH ends must be one: a
   * watch whose output is a pipe has nobody to draw for, and one whose input
   * is a file has nobody to take a key from — either way the rounds it prints
   * are what the reader wanted.
   */
  const interactiveHere = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true
  const localStatusStore = (location: QueueLocation): Readonly<{ path: string; transport: string }> => {
    if (location.address === undefined) throw new Error(`queue at ${location.repo} has no selected address`)
    return { path: join(location.workdir, "repo"), transport: location.address.transport }
  }

  /**
   * `queue list` and `yrd watch` are ONE command (README 1069): the alias is
   * the same action with `--watch` implied, so the two can never grow apart.
   * Both take the same positional filters and the same lens.
   */
  const listRequest = (
    filters: readonly string[],
    options: Readonly<{
      latest?: boolean
      watch?: boolean
      interval?: number
      status?: string
      requireMatch?: boolean
      all?: boolean
      drafts?: boolean
    }>,
  ): CoreQueueCommand => {
    // `--status` is a SPELLING of a filter term, never a second filter path.
    // @yrd/core/21096-cli-ux/22301 merged the rule that the flag and the rows
    // must answer one question — it was ignored under `--json`, which emitted
    // every retained run — and the flag was then dropped with the old surface
    // (1f638504) along with the test that pinned it. One predicate is what
    // keeps the rule true without a second thing to keep in step: `--status
    // merged` IS `list merged`, matched against the state field by
    // `matchesTerm` like every other term.
    const terms = options.status === undefined ? filters : [...filters, options.status]
    return {
      command: "list",
      ...(terms.length === 0 ? {} : { terms }),
      ...(options.latest === true ? { latest: true } : {}),
      ...(options.watch === true ? { watch: true } : {}),
      ...(options.interval === undefined ? {} : { intervalSeconds: options.interval }),
      ...(options.requireMatch === true ? { requireMatch: true } : {}),
      ...(options.all === true ? { all: true } : {}),
      ...(options.drafts === true ? { drafts: true } : {}),
    }
  }
  const listOptions = <T extends { option: (flags: string, description: string, parser?: unknown) => T }>(
    command: T,
  ): T =>
    command
      .option("--latest", "one row per current branch head; default JSON keeps every run of that head")
      .option("--all", "include ended changes older than 24 h on event queues")
      .option("--drafts", "include unsubmitted branch heads on event queues")
      .option("--status <state>", "select by state: exactly the same as giving <state> as a filter term")
      .option("--json", "emit stable JSON: result belongs to the run named by run; state is the current change state")
      .option("--fresh", "ask the remote instead of the queue-owned local status store")
      .option("--queue <value>", QUEUE_HELP)
      .option("--interval <seconds>", "seconds between refreshes while watching (default 5)", int)
      .option(
        "--require-match",
        "exit 1 instead of 0 when a filter term matches no rows (default: exit 0, said loudly either way)",
      )
  const LIST_DESCRIPTION =
    "the change under a check, every change in line, the ended newest first, then the drafts; filters are case-insensitive OR terms"
  // The legend, one line per state from the one word table (watch-words.ts), read when the program is built.
  const STATES_HELP = legendLines().join("\n")
  const WATCH_FLAG_HELP = "refresh until the selected change ends, exiting with its code as yrd check does"
  const queueList = async (filters: readonly string[] | undefined, options: unknown): Promise<void> => {
    const { interval, json, latest, status, watch, queue, requireMatch, all, drafts, fresh } = options as {
      interval?: number
      json?: boolean
      latest?: boolean
      status?: string
      watch?: boolean
      queue?: string
      requireMatch?: boolean
      all?: boolean
      drafts?: boolean
      fresh?: boolean
    }
    // A bare interactive watch follows the same declaration set as the runners.
    // Selected watches retain their single-queue ending and exit-code contract.
    if (
      watch === true &&
      queue === undefined &&
      json !== true &&
      interactiveHere() &&
      (filters === undefined || filters.length === 0) &&
      status === undefined
    ) {
      const declared = await resolveDeclaredQueueLocations(cwd(), yrdQueueRunnerDeclarations, env, io.reportGitAuthCure)
      if (declared.length > 0) {
        const sources: import("./watch-pane.tsx").WatchSource[] = []
        for (const entry of declared) {
          const id = `${entry.declaration.repository.name}#${entry.declaration.queue.base}`
          let reader: import("./watch-pane.tsx").WatchSource | undefined
          const initialize = async (initial?: typeof entry) => {
            const resolved =
              initial ?? (await resolveDeclaredQueueLocations(cwd(), [entry.declaration], env, io.reportGitAuthCure))[0]
            if (resolved === undefined) throw new Error(`declared queue ${id} did not resolve`)
            if (resolved.kind === "unreadable") throw resolved.error
            const location = resolved.location
            const diagnostics: string[] = []
            const taken = await coreQueueCommand(
              location.repo,
              {
                ...io,
                stderr: (text) => {
                  diagnostics.push(text)
                  io.stderr(text)
                },
              },
              listRequest([], { interval, latest, watch, requireMatch, all, drafts }),
              {
                selection: location.selection,
                populateReference: location.owned,
                queue: location.queue,
                workdir: location.workdir,
                env,
                log: log(),
                watchSource: (source) => {
                  reader = source
                },
              },
            )
            if (reader?.snapshot === undefined) {
              throw new Error(
                `reading ${id} exited ${String(taken)}: ${diagnostics.join("").trim() || "no queue snapshot returned"}`,
              )
            }
            return reader.snapshot
          }
          let snapshot: import("./watch-pane.tsx").WatchSnapshot | undefined
          let error: string | undefined
          try {
            snapshot = await initialize(entry)
          } catch (failure: unknown) {
            error = failure instanceof Error ? failure.message : String(failure)
          }
          sources.push({
            id,
            label: id,
            snapshot,
            error,
            get formatCommand() {
              return reader?.formatCommand
            },
            load: async (request) => {
              if (reader === undefined) return initialize()
              if (reader.load === undefined) throw new Error(`${id} has no refresh reader`)
              return reader.load(request)
            },
            open: async (row) => {
              if (reader?.open === undefined) throw new Error(`${id} has no detail reader`)
              return reader.open(row)
            },
            loadDiff: async (row) => {
              if (reader?.loadDiff === undefined) throw new Error(`${id} has no diff reader`)
              return reader.loadDiff(row)
            },
            loadCommandOutput: async (command) => {
              if (reader?.loadCommandOutput === undefined) throw new Error(`${id} has no command-output reader`)
              return reader.loadCommandOutput(command)
            },
          })
        }
        const { WatchPane } = await import("./watch-pane.tsx")
        const { run } = await import("silvery/runtime")
        const { createElement } = await import("react")
        const { WATCH_RUN_OPTIONS } = await import("./watch-run-options.ts")
        using _crash = await (await import("./watch-crash-record.ts")).installWatchCrashRecord()
        const snapshot = sources.find((source) => source.snapshot !== undefined)?.snapshot ?? {
          queue: "Declared queues",
          queues: [],
          rows: [],
          unfiltered: [],
          at: new Date(),
        }
        const app = await run(
          createElement(WatchPane, {
            sources,
            snapshot,
            intervalMs: Math.max(1, interval ?? 5) * 1000,
          }),
          WATCH_RUN_OPTIONS,
        )
        await app.waitUntilExit()
        setExit(0)
        return
      }
    }
    const location = await resolveQueueLocation(cwd(), queue, env, "reader")
    const taken = await coreQueueCommand(
      location.repo,
      io,
      listRequest(filters ?? [], { interval, latest, status, watch, requireMatch, all, drafts }),
      {
        selection: location.selection,
        populateReference: location.owned,
        queue: location.queue,
        workdir: location.workdir,
        json,
        env,
        interactive: interactiveHere(),
        // hh #40878: a watch reads the queue-owned store like every other read; the service refreshes it each round,
        // so a 5 s watch no longer mints a write token per poll. `--fresh` stays the one remote read.
        ...(fresh === true ? {} : { localStatusStore: localStatusStore(location) }),
        log: log(),
      },
    )
    setExit(taken)
  }
  const LS_DESCRIPTION =
    "group changes by status (in check, waiting, draft, ended in the last 24 h) with issue number, title, and owner seat"
  const queueLs = async (filters: readonly string[] | undefined, options: unknown): Promise<void> => {
    const { json, queue, fresh } = options as {
      json?: boolean
      queue?: string
      fresh?: boolean
    }
    const location = await resolveQueueLocation(cwd(), queue, env, "reader")
    const taken = await coreQueueCommand(
      location.repo,
      io,
      {
        command: "ls",
        terms: filters ?? [],
      },
      {
        selection: location.selection,
        populateReference: location.owned,
        queue: location.queue,
        workdir: location.workdir,
        json,
        env,
        ...(fresh === true ? {} : { localStatusStore: localStatusStore(location) }),
        log: log(),
      },
    )
    setExit(taken)
  }
  listOptions(
    queue
      .command("list [filter...]")
      .description(LIST_DESCRIPTION)
      .option("--watch", WATCH_FLAG_HELP)
      .addHelpSection("States:", STATES_HELP),
  ).action(async (filters, options) => queueList(filters as string[] | undefined, options))
  // `yrd list` is `yrd queue list` (the operator's spelling, 2026-09-04),
  // registered the way `yrd submit` is: the same action, the same options, one
  // alias visible in `--help`. `yrd queue list` stays the canonical form.
  listOptions(
    program
      .command("list [filter...]")
      .description(`${LIST_DESCRIPTION} (the same as ${name} queue list)`)
      .option("--watch", WATCH_FLAG_HELP)
      .addHelpSection("States:", STATES_HELP),
  ).action(async (filters, options) => queueList(filters as string[] | undefined, options))
  queue
    .command("ls [filter...]")
    .description(LS_DESCRIPTION)
    .option("--json", "emit stable JSON: one document, complete on a pipe or a file")
    .option("--fresh", "read the queue from its source rather than the cached mirror")
    .option("--queue <value>", QUEUE_HELP)
    .action(async (filters, options) => queueLs(filters as string[] | undefined, options))
  // `yrd ls` is `yrd queue ls` (the operator's spelling, #27093),
  // registered the way `yrd list` is: the same action, the same options, one
  // alias visible in `--help`. `yrd queue ls` stays the canonical form.
  program
    .command("ls [filter...]")
    .description(`${LS_DESCRIPTION} (the same as ${name} queue ls)`)
    .option("--json", "emit stable JSON: one document, complete on a pipe or a file")
    .option("--fresh", "read the queue from its source rather than the cached mirror")
    .option("--queue <value>", QUEUE_HELP)
    .action(async (filters, options) => queueLs(filters as string[] | undefined, options))
  queue
    .command("stats")
    .description(
      "the queue's numbers from the same rows `queue list` shows: merged, failed, same-head retries, re-pushed " +
        "branches, refs pushed and never submitted, opened→merged latency; for the whole queue and per submitter or branch",
    )
    .option(
      "--since <when>",
      "a duration back from now (3h, 45m, 2d, 1w), an instant, or a commit (its committer date); rows decided before it are outside",
    )
    .option("--by <key>", "group under the queue line by submitter (default) or branch")
    .option("--json", "emit stable JSON: one document, complete on a pipe or a file")
    .option("--queue <value>", QUEUE_HELP)
    .option("--fresh", "ask the remote instead of the queue-owned store the service refreshes")
    .action(async (options) => {
      const { by, json, since, queue, fresh } = options as {
        by?: string
        json?: boolean
        since?: string
        queue?: string
        fresh?: boolean
      }
      const location = await resolveQueueLocation(cwd(), queue, env, "reader")
      if (by !== undefined && by !== "submitter" && by !== "branch") {
        io.stderr(`yrd: --by takes submitter or branch, not ${by}\n`)
        setExit(2)
        return
      }
      const taken = await coreQueueCommand(
        location.repo,
        io,
        { command: "stats", ...(since === undefined ? {} : { since }), ...(by === undefined ? {} : { by }) },
        {
          json,
          env,
          log: log(),
          selection: location.selection,
          populateReference: location.owned,
          queue: location.queue,
          workdir: location.workdir,
          // hh #40878: stats reads the same local store as ls and list; `--fresh` asks the remote.
          ...(fresh === true ? {} : { localStatusStore: localStatusStore(location) }),
        },
      )
      setExit(taken)
    })
  queue
    .command("show [branch]")
    .description("the branch's changes, each check's result and log")
    .option("--markdown", "emit one complete event history of at most 50 events as Markdown")
    .option("--all", "all branches and their change segments as JSON")
    .option("--compact", "with --all --json, read every segment and event ID without checks or journals")
    .option("--no-annotations", "with --all --json --compact, skip display annotations")
    .option(
      "--current-delivery-scope <file>",
      "with --all --json --compact, read live changes and archive chains for the supplied open issue scope",
    )
    .option("--json", "emit stable JSON")
    .option("--fresh", "ask the remote instead of the queue-owned local status store")
    .option("--queue <value>", QUEUE_HELP)
    .option(
      "--project-root <path>",
      "after branch output, show at most four newest distinct issues through this project's issues.yml view " +
        "(yrd issues view, killed at 10 s); --all and an absent root make no issue reads",
    )
    .action(async (branch, options) => {
      const { all, annotations, compact, json, queue, fresh, projectRoot, markdown, currentDeliveryScope } =
        options as {
          all?: boolean
          annotations?: boolean
          compact?: boolean
          json?: boolean
          queue?: string
          fresh?: boolean
          projectRoot?: string
          markdown?: boolean
          currentDeliveryScope?: string
        }
      const location = await resolveQueueLocation(cwd(), queue, env, "reader")
      const taken = await coreQueueCommand(
        location.repo,
        io,
        {
          command: "show",
          ...(markdown === true ? { markdown } : {}),
          ...(compact === true ? { compact } : {}),
          ...(annotations === false ? { noAnnotations: true } : {}),
          ...(currentDeliveryScope === undefined ? {} : { currentDeliveryScope }),
          ...(branch === undefined ? {} : { branch: branch as string }),
          ...(all === true ? { all } : {}),
        },
        {
          json,
          env,
          log: log(),
          selection: location.selection,
          populateReference: location.owned,
          queue: location.queue,
          workdir: location.workdir,
          ...(fresh === true || markdown === true ? {} : { localStatusStore: localStatusStore(location) }),
          ...(projectRoot === undefined ? {} : { projectRoot }),
        },
      )
      setExit(taken)
    })
  listOptions(
    program
      .command("watch [filter...]")
      .description(
        "queue list with --watch implied: refresh until the selected change ends. " +
          "On a terminal it draws the pane: the table, the RUNNER and STATS boxes, and one change opened " +
          "(Enter) as its run: a one-line status, the Timeline tab and one tab per stage the round ran. Keys: j/k move, " +
          "Enter opens, Escape closes, o r d f show one status, a shows everything, v folds the diff, ? help, q leaves. " +
          "The run journal is local to the machine the queue runs on, so off it the check running now, " +
          "the run id, the RUNNER and STATS boxes and the check clocks are absent and the watch says where it looked.",
      ),
  ).action(async (filters, options) => queueList(filters as string[] | undefined, { ...options, watch: true }))
  addQueueExamples(queue, name)

  // `yrd submit` is `yrd queue submit` (plan § Commands), registered rather
  // than rewritten: one alias, visible in `--help`, with the same options.
  program
    .command("submit [branch]")
    .description("request local submission of the branch")
    .addOption(new Option("--prepare").hideHelp())
    .option("--json", "emit stable JSON")
    .option("--submitter <agent>", SUBMITTER_HELP)
    .option("--notify <seat>", NOTIFY_HELP)
    .option("--issue <id>", ISSUE_HELP)
    .option("--cto-verdict <message-id>", "include the CTO’s exact-head Tribe verdict in the local request")
    .option("--pass <message-id>", "a colleague’s PASS verdict for this exact head, required where the queue declares pass-required")
    .option("--dry-run", DRY_RUN_HELP)
    .option("--queue <value>", QUEUE_HELP)
    .addOption(
      new Option("--gitlink <path=sha>")
        .argParser((value: string, previous: string[]) => [...previous, value])
        .default([])
        .hideHelp(),
    )
    .addHelpSection("On submit:", SUBMIT_HELP)
    .addHelpSection(
      "Before submitting:",
      "Commit your changes and gitlinks locally on your own branch. The queue publishes the commits. --dry-run checks the local head and writes no request.",
    )
    .action(async (branch, options) => queueSubmit(branch, options as SubmitOptions))

  registerWorkflowCommands(program, { io, env, cwd, resolveQueueLocation, setExit, queueHelp: QUEUE_HELP })
  registerUriCommands(program, {
    io,
    env,
    cwd,
    resolveQueueLocation,
    captureListJson: async (location) => {
      let captured = ""
      const captureIo: YrdCliIO = {
        ...io,
        stdout: (text) => {
          captured += text
        },
      }
      const code = await coreQueueCommand(location.repo, captureIo, listRequest([], {}), {
        selection: location.selection,
        populateReference: location.owned,
        queue: location.queue,
        workdir: location.workdir,
        json: true,
        env,
        interactive: false,
        localStatusStore: localStatusStore(location),
        log: log(),
      })
      if (code !== 0) {
        throw new Error(`yrd uri read: queue list exited ${code}`)
      }
      return captured.trim()
    },
    captureShowJson: async (location, branch) => {
      let captured = ""
      const captureIo: YrdCliIO = {
        ...io,
        stdout: (text) => {
          captured += text
        },
      }
      const code = await coreQueueCommand(
        location.repo,
        captureIo,
        { command: "show", branch },
        {
          selection: location.selection,
          populateReference: location.owned,
          queue: location.queue,
          workdir: location.workdir,
          json: true,
          env,
          localStatusStore: localStatusStore(location),
          log: log(),
        },
      )
      if (code !== 0) {
        throw new Error(`yrd uri read: queue show ${branch} exited ${code}`)
      }
      return captured.trim()
    },
    runQueueSubmit: async (branch, options) => {
      await queueSubmit(branch, options)
    },
    runQueueView: async (filters, options) => {
      await queueList(filters, options)
    },
    setExit,
  })

  const queueMerge = async (branch: string, options: MergeOptions): Promise<void> => {
    // Author state identifies the exact admitted head. A local draft must
    // enter through submit first; the round runs in the queue-owned clone.
    const author =
      repositoryHere(cwd()) === undefined ? undefined : await resolveQueueLocation(cwd(), options.queue, env, "submit")
    const location = await resolveQueueLocation(cwd(), options.queue, env)
    const noCheck = options.noCheck === true || options.check === false
    setExit(
      await coreQueueCommand(
        location.repo,
        io,
        {
          branch,
          command: "merge",
          submitter: submitterOption(options, env, io).submitter,
          ...(options.issue === undefined ? {} : { issue: options.issue }),
          ...(noCheck ? { noCheck: true } : {}),
          ...(author === undefined
            ? {}
            : {
                author: {
                  repo: author.repo,
                  selection: author.selection,
                  ...(author.remote === undefined ? {} : { remote: author.remote }),
                },
              }),
        },
        {
          ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
          json: options.json,
          env,
          log: log(),
          selection: location.selection,
          populateReference: location.owned,
          queue: location.queue,
          workdir: location.workdir,
        },
      ),
    )
  }
  program
    .command("merge <branch>")
    .description(
      "merge the branch's change now, ahead of the line and on a stopped line too: submit it unless it is in " +
        "line, then run its checks and its merge in this process",
    )
    .option("--json", "emit stable JSON")
    .option("--submitter <agent>", SUBMITTER_HELP)
    .option("--notify <seat>", NOTIFY_HELP)
    .option("--issue <id>", ISSUE_HELP)
    .option("--no-check", "merge with git machinery only (compose, merge, push), skipping all declared checks")
    .option("--project-root <path>", "enable automatic issue closing using this repository's committed issues.yml")
    .option("--queue <value>", QUEUE_HELP)
    .addHelpSection("On merge:", MERGE_HELP)
    .action(async (branch, options) => queueMerge(branch as string, options as MergeOptions))

  // `yrd withdraw` is `yrd queue withdraw` (24824, absorbing design 3b § 1: the
  // verb beside submit and merge), registered the way `yrd submit` and `yrd
  // list` are — one action and one option table, with the alias in `--help`, so
  // neither spelling can grow a flag the other lacks.
  withdrawOptions(
    program.command("withdraw <branch>").description(`${WITHDRAW_DESCRIPTION} (the same as ${name} queue withdraw)`),
  )
    .addHelpSection("On withdraw:", WITHDRAW_HELP)
    .action(async (branch, options) => queueEnd(branch as string, options as PauseOptions, "withdraw"))

  sweepCandidatesOptions(
    program
      .command("sweep-candidates")
      .description(`${SWEEP_CANDIDATES_DESCRIPTION} (the same as ${name} queue sweep-candidates)`),
  ).action(async (options) => queueSweepCandidates(options as SweepCandidatesOptions))

  // One option table with withdraw (24824 §1): the actor and the coordination
  // recipient are separate facts on BOTH endings, so drop must not carry its own
  // table that names neither --submitter (@dev/11 27262 HOLD fba7572b).
  withdrawOptions(
    program
      .command("drop [branch]")
      .description(
        "end a change, or retire issue branches in the author store and the components that issue names; --dry-run previews",
      )
      .option("--local", "keep the exact tip in an event or on main, then retire its local branch; requires --tip")
      .option(
        "--discard",
        "with --local and --tip, end a withdrawn branch whose content will never be submitted; a component author checkout logs the decision, reads it back and loses that content, while a queue-backed root branch records a dropped event that keeps the exact tip; requires --reason <why> and --submitter <agent> (or YRD_DEFAULT_SUBMITTER), else the branch is kept",
      )
      .option(
        "--release-checkout",
        "retain checkout bytes and detach its exact branch; requires --local, --tip, --issue and --reason; preview unless --apply",
      )
      .option(
        "--retire",
        "retire an ended origin branch, or end a draft whose exact tip is already accepted by fresh origin main; requires --tip and --reason. A branch the merge already removed needs no retire: the merge commit names its tip as a parent and is the custody proof",
      )
      .option("--tip <commit>", "expected full current commit for --local or --retire")
      .option(
        "--superseded-by <commit>",
        "with --local --discard or --retire --discard, the full commit that superseded the discarded tip; recorded beside that tip on the retirement rows (and a root dropped event) so a wrong discard can be undone before gc",
      )
      .option("--repo <path>", REPO_HELP)
      .option(
        "--issue <id>",
        "retire issue-bound refs in the author store and the components that issue names; with --local or --retire --discard, carry the reviewed issue identity",
      )
      .option(
        "--submodules",
        "compatibility flag for issue cleanup; every registered component store is included by default",
      )
      .option("--dry-run", "preview issue cleanup without writing events or deleting branches")
      .option("--apply", "compatibility flag for issue cleanup; it applies unless --dry-run previews"),
  )
    .addHelpText(
      "after",
      "\nFor a component branch, run from its component author checkout:\n" +
        "  yrd drop <branch> --local --tip <full-oid>\n" +
        "Plain --local has no preview: it writes the event that keeps the tip at origin, then deletes the local branch.\n" +
        "For a cancelled change whose local tip advanced, its owner or the queue owner may use --reason <why>; open changes must be withdrawn first. This also applies to local branches selected by --issue.\n" +
        "For a withdrawn root branch whose content will never be submitted, --discard --reason <why> records the withdrawal in a dropped event that keeps the exact tip, then deletes the local name.\n" +
        "To keep the tip with that event and detach the branch while keeping checkout bytes: yrd drop <branch> --local --release-checkout --tip <full-oid> --issue <id> --reason <why> [--apply]\n" +
        "For a queue-backed draft, --retire writes an ending event that keeps the exact tip as a Git parent; it creates no separate branch archive under refs/archive/. The event chain is retained, including after a manual move to refs/yrd-archive.\n",
    )
    .action(async (branch, options) =>
      withHeavyGitSlot(
        {
          root: await hostWorkdirHere(cwd(), env, io.ownLocation),
          command: (options as { local?: boolean }).local === true ? "drop --local" : "drop",
          stderr: (text) => io.stderr(text),
        },
        () => queueEnd(branch as string, options as PauseOptions, "drop"),
      ),
    )

  program
    .command("ignore <branch>")
    .description("ignore one open event change while keeping it visible outside the queue position")
    .option("--reason <text>", "why this change is ignored")
    .option("--queue <value>", QUEUE_HELP)
    .option("--notify <seat>", "name who ignored the change")
    .option("--json", "emit stable JSON")
    .action(async (branch, options) => queueIgnore(branch as string, options as PauseOptions, true))

  program
    .command("unignore <branch>")
    .description("return one ignored event change to the queue position")
    .option("--reason <text>", "refused: unignore clears the previous reason")
    .option("--queue <value>", QUEUE_HELP)
    .option("--notify <seat>", "name who unignored the change")
    .option("--json", "emit stable JSON")
    .action(async (branch, options) => queueIgnore(branch as string, options as PauseOptions, false))

  program
    .command("check <name...>")
    .description("run one of the queue's checks here, now, in a fresh worktree of HEAD")
    .option("--json", "emit stable JSON")
    .action(async (names, options) => {
      const json = (options as { json?: boolean }).json
      const taken = await coreQueueCommand(
        unaddressedRepository(cwd()) ?? cwd(),
        io,
        { command: "check", names: names as readonly string[] },
        { json, env, log: log() },
      )
      setExit(taken)
    })

  // The queue workdir's own log tree (28499, @cto ruling 2026-10-10T02:50Z,
  // split 2026-10-10T22:53Z): the queue round ALSO sweeps its own raw output,
  // one ROUND_REMOVAL_BATCH per round (`sweepRoundOutputInRound`), so THIS verb
  // is the explicit bounded drain of the backlog — dry-run first, then apply.
  // Journals are kept: `yrd runs <n>` and the "why not merged" explainer read
  // them after the round ends, so only the raw output a journal points at goes.
  const logs = program.command("logs").description("the queue workdir's own log tree: what is kept and what is pruned")
  logs.helpCommand(false)
  logs
    .command("prune")
    .description(
      "remove round output older than the retention window (default 14 days), oldest first; journals are kept",
    )
    .option("--dry-run", "list what would be removed and remove nothing")
    .option("--limit <count>", "remove at most this many round-output directories", int)
    .option("--queue <value>", QUEUE_HELP)
    .option("--json", "emit stable JSON")
    .action(async (options) => {
      const { dryRun, json, limit, queue } = options as {
        dryRun?: boolean
        json?: boolean
        limit?: number
        queue?: string
      }
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
        io.stderr(`yrd: --limit must be a non-negative integer (got ${String(limit)})\n`)
        setExit(1)
        return
      }
      const location = await resolveQueueLocation(cwd(), queue, env)
      const now = new Date()
      // `logs` is required, `checks` optional (a host may never have run a check).
      const roots = [
        { path: join(location.workdir, "logs") },
        { path: join(location.workdir, "checks"), optional: true },
      ]
      // The ONE composition — select once, remove the oldest `limit` in bounded
      // batches — lives in `pruneRoundOutput`, so this verb and its tests run the
      // same selection and the batches never re-walk the tree.
      // The target's declared holds judge (34952, @cto 72645433 item 3): read from the target as the queue reads it,
      // fetched now, so this verb and the round sweep obey the same policy. A declaration that cannot be read is
      // a refusal, never "nothing declared".
      let holds: HoldsJudge | undefined
      try {
        holds = await targetHoldsJudge(location, roots, env)
      } catch (cause) {
        io.stderr(
          `yrd: logs prune: cannot read the target's retention declaration, so nothing was removed: ${cause instanceof Error ? cause.message : String(cause)}\n`,
        )
        setExit(1)
        return
      }
      const result = await pruneRoundOutput({ roots, now, limit, dryRun, ...(holds === undefined ? {} : { holds }) })
      if (result.holdsFailure !== undefined) {
        io.stderr(`yrd: logs prune kept everything: the target's holds judge did not answer (${result.holdsFailure})\n`)
        setExit(1)
      }
      // At most one observation row per sweep, journaled BESIDE the run journals,
      // never among them: every `logs/*.jsonl` is a run, and a q-<utc>-<id> name
      // on this row made the runner's own header read refuse the newest journal
      // (watch-runner readRunHeader: record 1 before the run header must have
      // kind "run" or "git"). The drain is still on record, in one file a reader
      // opens without touching a single round directory. The shared writer skips
      // the row when there is nothing to say and bounds the file (28499).
      appendRetentionObservation(location.workdir, result, now)
      // A removal that FAILS is named here, and makes the verb exit non-zero: the
      // queue round must survive it (@cto 2026-10-10T23:16Z), but the operator's
      // explicit drain is the one place a failure is a failure.
      if (result.failures.length > 0 || result.failuresOmitted > 0) {
        for (const failure of result.failures) {
          io.stderr(`yrd: could not remove ${failure.path}: ${failure.error}\n`)
        }
        if (result.failuresOmitted > 0) {
          io.stderr(`yrd: ${result.failuresOmitted} more removal failure(s) past the bounded row\n`)
        }
        setExit(1)
      }
      const days = Math.round(result.windowMs / (24 * 60 * 60 * 1000))
      // `--dry-run` PROMISES a list, so the human mode prints the paths it would
      // remove (and the apply mode the paths it did): a count alone would leave
      // the operator unable to check the one thing the flag exists for.
      const listed = dryRun === true ? result.planned : result.removed
      io.stdout(
        json === true
          ? `${JSON.stringify({
              workdir: location.workdir,
              dryRun: dryRun === true,
              windowDays: days,
              selected: result.selected.length,
              planned: result.planned.length,
              removed: result.removed.length,
              remaining: result.remaining.length,
              ...(result.held === undefined ? {} : { held: result.held }),
              ...(result.holdsFailure === undefined ? {} : { holdsFailure: result.holdsFailure }),
              ...(result.missing.length === 0 ? {} : { missing: result.missing }),
              ...(result.unreadable.length === 0 ? {} : { unreadable: result.unreadable }),
              ...(result.withheld.length === 0 ? {} : { withheld: result.withheld }),
              ...(result.failures.length === 0 ? {} : { failures: result.failures }),
              ...(result.failuresOmitted === 0 ? {} : { failuresOmitted: result.failuresOmitted }),
              ...(dryRun === true ? { list: result.planned.map((entry) => entry.path) } : {}),
            })}\n`
          : retentionHumanLines(
              {
                windowMs: result.windowMs,
                removed: result.removed,
                failures: result.failures,
                failuresOmitted: result.failuresOmitted,
                remaining: result.remaining,
                missing: result.missing,
              },
              {
                roots: roots.map((root) => root.path),
                dryRun: dryRun === true,
                listed,
                unreadable: result.unreadable,
                withheld: result.withheld,
              },
            ).join("\n") + "\n",
      )
    })

  // `env` is the printed name; `bay` is today's word, kept as its alias.
  const env_ = program.command("env").alias("bay").description("an environment for one branch")
  const environmentIO = { ...io, commandEnv: env }
  env_.helpCommand(false)
  env_
    .command("open [commit]")
    .description(
      "with [commit], retain that exact commit detached; with --bay/--issue and no argument instead, " +
        "open or adopt its task/<name> branch; prints the path either way",
    )
    .option("--bay <name>", "name the environment")
    .option("--issue <ref>", "bind the branch to this issue with a Refs commit before setup")
    .addOption(
      new Option(
        "--hold [reason]",
        "lock the worktree; omitted reason uses manual; git worktree unlock <path> clears it",
      ).preset("manual"),
    )
    .option("--keep", "record this environment as standing so a merge of its branch does not close it")
    .option("--full", "keep the directories the target's environments.omitCheckoutDirectories leaves out")
    .option(
      "--expires <duration|instant>",
      "keep a bay with no issue until this expiry (duration such as 12h or 7d, at most 7 days, or an ISO instant)",
    )
    .option("--json", "emit stable JSON")
    .action(async (commit, options) =>
      setExit(
        await openEnvironment(
          { ...options, ...(commit === undefined ? {} : { commit }) } as Parameters<typeof openEnvironment>[0],
          environmentIO,
        ),
      ),
    )
  env_
    .command("list", { isDefault: true })
    .description("the environments this repository holds")
    .option("--json", "emit stable JSON")
    .action(async (options) =>
      setExit(await listEnvironments(options as Parameters<typeof listEnvironments>[0], environmentIO)),
    )
  env_
    .command("retained")
    .description(
      "count the stores env close retained: live, past their own retainUntil, legacy, malformed and without a " +
        "manifest, read from manifests only; --retire-expired plans a batch, --apply deletes after re-verification; " +
        "--discard <entry> --reason <why> previews losing exactly that entry's un-witnessed commits, --apply decides it",
    )
    .option(
      "--retain <directory>",
      "durable GitSuper retention directory; defaults to the workdir retained-modules directory",
    )
    .option("--json", "emit stable JSON")
    .option("--retire-expired", "select expired non-legacy stores for a dry-run batch; no deletion by default")
    .option(
      "--apply",
      "apply the granted retirement batch after held re-verification (requires --retire-expired and explicit --entry " +
        "names), or decide a previewed --discard",
    )
    .option(
      "--limit <count>",
      "select at most this many entries (default 20; first live grant must be at most 20)",
      Number,
    )
    .option(
      "--namespace <path>",
      "complete managed estate root; repeat for every root",
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      "--borrower-namespace <path>",
      "additional borrower proof root outside the .retired ageing scope; repeat for each root",
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .option("--artifact-dir <directory>", "external caller-owned directory for retirement evidence")
    .option(
      "--chunk-size <count>",
      "prove and retire this many entries per chunk, resuming after the cursor in the artifact directory (default 50; 0 keeps the single batch)",
      Number,
    )
    .option(
      "--quick-first-seconds <seconds>",
      "quick-first pass (#44485): every expired store in an order seeded by the UTC date, kept by name unless the " +
        "redundancy fast path proves it, never walked, stopping by name at this many seconds; --apply needs --max-delete-bytes",
      Number,
    )
    .option(
      "--max-delete-bytes <bytes>",
      "byte cap on what this run deletes, measured before each delete; the delete that would cross it stops the run by name",
      Number,
    )
    .option(
      "--discard <entry>",
      "preview the exact un-witnessed loss of one retained entry (commit roots, root pins, attribution); with --apply, " +
        "record the decision in the Yrd log and remove the entry through GitSuper; never with --retire-expired",
    )
    .option("--reason <why>", "why this loss is accepted; required with --discard and recorded in its decision")
    .option(
      "--entry <name>",
      "select the exact direct-child name from a reviewed dry-run list; repeat for that list",
      (value: string, previous: string[]) => [...previous, value],
      [],
    )
    .action(async (options) =>
      setExit(await retainedEnvironments(options as Parameters<typeof retainedEnvironments>[0], environmentIO)),
    )

  env_
    .command("close <path>")
    .description("run teardown and remove a clean, unlocked environment, retaining its submodule stores")
    .addHelpSection(
      "Preview (--dry-run):",
      "Read the same admission checks without changing the environment, its branches or the queue. The environment would be admitted; " +
        "component custody, retention and teardown are proved only by the real close. " +
        "Remote re-read is also not performed, except that --preserve asks the worktree preserve check, which reads the owning " +
        "remotes and may refresh their fetch caches and objects (no branch or custody ref). An incomplete census fails without filing a close request.",
    )
    .addHelpSection(
      "When this caller's same-UID CWD census cannot read every pid:",
      "The close is not certified and not refused: the request is queued under the queue workdir " +
        "(`state/yrd/env-close-requests/`) and the queue's own round runs the same close lifecycle and journals the outcome. " +
        "The queue's census may also be incomplete: unreadable pids leave the request standing and the environment preserved " +
        "until coverage can be certified. Queuing does not guarantee that coverage. That queued consumer applies direct " +
        "admission (clean, unlocked, no holder), without the sweep's ancestry check: an environment the " +
        "sweep kept only for ancestry IS closed by a standing request; an environment with a recorded " +
        "hold is not: the request is journaled STALE and dropped. That ending EXITS 0 and is named " +
        "`queued: true, closed: false` in --json, with the words `queued, not closed` and the count " +
        "of pid(s) this caller could not read: the request was accepted, and the queue's round is the " +
        "certifying authority, so it is a success that never claims the environment is gone. " +
        "A request this caller cannot write is refused loudly, non-zero, instead.",
    )
    .option(
      "--retain <directory>",
      "durable GitSuper retention directory; defaults to the workdir retained-modules directory",
    )
    .option(
      "--preserve",
      `preserve a dirty environment's uncommitted root and component bytes before teardown, then preserve again after a successful teardown before removal (otherwise a dirty environment is refused); either save retains its custody refs and author branches`,
    )
    .option("--dry-run", "preview admission and intended preservation/teardown without changing refs or files")
    .option("--json", "emit stable JSON")
    .action(async (path, options) =>
      // #43200: the verb shares the host's four heavy git slots with drop; the queue's own close round does not wait.
      setExit(
        await withHeavyGitSlot(
          {
            root: await hostWorkdirHere(cwd(), env, io.ownLocation),
            command: "env close",
            stderr: (text) => io.stderr(text),
          },
          () => closeEnvironment(path, options, environmentIO),
        ),
      ),
    )
  env_
    .command("bind <path>")
    .description(
      "bind a registered environment's attached task branch to an issue with the same Refs commit env open --issue " +
        "writes; the supported route for a dirty environment that carries no binding",
    )
    .requiredOption("--issue <ref>", "the issue whose Refs commit binds the branch, recorded exactly as given")
    .option(
      "--dry-run",
      "make the same binding decision with no commit, branch, index or worktree change (reading origin's head may refresh its fetch cache)",
    )
    .option("--json", "emit stable JSON")
    .addHelpSection(
      "What it writes:",
      "One commit of the observed head's own tree (staged, unstaged and untracked work and the index stay exactly as " +
        "they were) and an expected-old update of refs/heads/<branch>; a same-issue or alias retry writes nothing. " +
        "Only this repository's branch moves; a component is bound or clean on its own. Nothing is removed, so no " +
        "clean tree and no process census are required; env close --preserve then finds the binding. Exits 0 when " +
        "bound, already bound or previewed; 2 on a refusal, which names the stage it stopped in, and says so when " +
        "the branch had already moved.",
    )
    .action(async (path, options) =>
      setExit(await bindEnvironment(path, options as Parameters<typeof bindEnvironment>[1], environmentIO)),
    )

  const mirror = program
    .command("mirror")
    .description("this host's local copy of each hosted repository, read by composes")
  mirror.helpCommand(false)
  mirror
    .command("refresh")
    .description(
      "create or fetch the mirror of every hosted repository this repository declares, nested ones included, " +
        `under the store \`git config ${MIRROR_STORE_SETTING}\` names`,
    )
    .option("--commit <rev>", "read the declarations at this commit (default HEAD)")
    .option("--json", "emit stable JSON")
    .addHelpSection(
      "On refresh:",
      "One clone --mirror or fetch --prune per repository, under that mirror's exclusive lock; a refresh that " +
        "waited on another one that finished meanwhile fetches nothing. Exits 0 with every mirror refreshed " +
        "(each skipped path is named), 1 when a mirror could not be created, fetched or locked.",
    )
    .action(async (options) => setExit(await refreshMirrors(options as MirrorRefreshOptions, io)))

  const issues = program
    .command("issues")
    .description(`run a verb of the project's ${ISSUES_DECLARATION_PATH}, read from main, and print its JSON envelope`)
  issues.helpCommand(false)
  issues.addHelpSection(
    "On every verb:",
    `${ISSUES_DECLARATION_PATH} is read from the commit main names in the project root's origin when that origin is ` +
      "a local repository, else in the root itself; never a clone, a fetch or the working tree. stdout is one JSON " +
      "object {declaration, verb, result}; diagnostics and the provider's stderr go to stderr. Exits 0 ok, " +
      "1 refused or failed with a named cause, 2 bad arguments.",
  )
  for (const verb of ISSUES_VERB_NAMES) {
    // The queue reads a receipt as part of automatic recovery, using the pinned event provider declaration.
    if (verb === "receipt" || verb === "receipt-each") continue
    const operands: readonly string[] = ISSUES_VERBS[verb]
    const write = ISSUES_WRITE_VERBS.has(verb)
    const command = issues
      .command([verb, ...operands.map((operand) => `<${operand}>`)].join(" "))
      .description(
        verb === "close"
          ? `the declared ${verb}; <reason> is ${ISSUES_CLOSE_REASONS.join(" or ")}`
          : verb === "event"
            ? `the declared ${verb}; <kind> is ${ISSUES_EVENT_KINDS.join(", ")}`
            : `the declared ${verb}${write ? "" : " (a read)"}`,
      )
      .option("--project-root <path>", "the project root; default the toplevel of the current repository")
      .option(
        "--declaration-repository <path>",
        "read issues.yml and its pinned commit from this repository instead of the project root (hh 38780: the queue's own clone always holds the delivered merge)",
      )
      .option("--declaration-commit <rev>", "read this exact ancestor of main; a delivered merge uses its own commit")
      .option("--target-commit <rev>", "with --declaration-commit, prove its ancestry against this commit")
      .option("--timeout-ms <n>", "kill the provider after this many milliseconds (yrd-issues-provider-timed-out)", int)
    // NO OPTION IS ACCEPTED AND IGNORED: a read takes no replay key, so --id is refused on it.
    if (write) command.option("--id <id>", "the event's replay key; required, the provider dedupes on it")
    if (verb === "list-page") {
      // #37838 (@cto e1873f39): the traversal opt-in is a key in the caller's own page request, so the one place
      // a consumer looks must name it — no second verb and no declaration key to discover.
      command.description(
        "read a finite page using the provider's JSON page request; traverse:true reads every page, one JSON line each; progress:true adds the sparse holds+activity frame on the terminal answer (alone, no page is read)",
      )
    }
    if (verb === "assign" || verb === "unassign") {
      command
        .option("--expected-owner <json>", "owner observed before assignment, as a JSON string or null")
        .option("--requested-by <json>", "requester audit identity as a JSON object with authority and subject")
    }
    if (verb === "state") {
      // hh #43347 (@cto 435ad658): a move is refused when the issue left the state its caller saw.
      command
        .option("--expected-state <json>", "state observed before the move, as a JSON string")
        .option("--requested-by <json>", "requester audit identity as a JSON object with authority and subject")
    }
    if (verb === "create") {
      command
        .option("--status <id>", "initial status when declared by the provider")
        .option("--assignee <id>", "initial assignee when declared by the provider")
        .option("--parent <address>", "initial parent when declared by the provider")
        .option("--requested-by <json>", "requester audit identity for the creation, when the provider declares it")
    }
    if (verb === "event") {
      // hh #38766 (@cto 15f0394a): a caller that launches this write detached cannot see its outcome, so the failing
      // child says so itself, on the issue, by name.
      command
        .option(
          "--on-failure-kind <kind>",
          `record this event kind, under the id's own -failed replay key, when the declared write fails (one of ${ISSUES_EVENT_KINDS.join(", ")})`,
        )
        .option("--on-failure-text <text>", "the fallback event's text; defaults to the failed write's own text")
        .option("--submitter <json>", "submitter provenance for a submitted event")
    }
    command.action(async (...received: unknown[]) => {
      const args = received.slice(0, operands.length) as string[]
      const options = received[operands.length] as Readonly<{
        projectRoot?: string
        id?: string
        timeoutMs?: number
        expectedOwner?: string
        expectedState?: string
        requestedBy?: string
        status?: string
        assignee?: string
        parent?: string
        submitter?: string
        onFailureKind?: string
        onFailureText?: string
        declarationRepository?: string
        declarationCommit?: string
        targetCommit?: string
      }>
      if (
        options.onFailureKind !== undefined &&
        !(ISSUES_EVENT_KINDS as readonly string[]).includes(options.onFailureKind)
      ) {
        io.stderr(
          `yrd issues: ${ISSUES_CODES.badArguments}: event: --on-failure-kind must be one of ${ISSUES_EVENT_KINDS.join(", ")}\n`,
        )
        setExit(2)
        return
      }
      if (options.projectRoot === undefined) unaddressedRepository(cwd())
      const { parseIssuesAssignmentAudit, runIssuesVerb } = await import("./issues/run.ts")
      // @cto e72bc1a0 nit: the bound a timeout message names is the one the edge declares, never a second literal.
      const { adoptIssueEventWriter, ISSUE_EVENT_WRITE_TIMEOUT_MS, ISSUE_EVENT_WRITER_ENV } =
        await import("./issue-event-edge.ts")
      const writerPath = verb === "event" ? env[ISSUE_EVENT_WRITER_ENV] : undefined
      using _writer = writerPath === undefined ? undefined : adoptIssueEventWriter(writerPath)
      const providerEnv = writerPath === undefined ? env : { ...env, [ISSUE_EVENT_WRITER_ENV]: undefined }
      let assignmentAudit: ReturnType<typeof parseIssuesAssignmentAudit>
      try {
        assignmentAudit = parseIssuesAssignmentAudit(options.expectedOwner, options.requestedBy, options.expectedState)
      } catch (error) {
        io.stderr(
          `yrd issues: ${ISSUES_CODES.badArguments}: ${verb}: ${error instanceof Error ? error.message : String(error)}\n`,
        )
        setExit(2)
        return
      }
      const outcome = await runIssuesVerb({
        serve: true,
        ...assignmentAudit,
        ...(verb === "create"
          ? {
              createFields: {
                ...(options.status === undefined ? {} : { status: options.status }),
                ...(options.assignee === undefined ? {} : { assignee: options.assignee }),
                ...(options.parent === undefined ? {} : { parent: options.parent }),
              },
            }
          : {}),
        verb,
        args,
        cwd: cwd(),
        env: providerEnv,
        stderr: (text) => io.stderr(text),
        // #37838: the computed in_progress columns come from this repository's own open environments.
        environments: ({ root, cwd: at }) => openIssueEnvironments({ root, cwd: at, env }),
        ...(options.declarationRepository === undefined
          ? {}
          : { declarationRepository: options.declarationRepository }),
        ...(options.declarationCommit === undefined ? {} : { declarationCommit: options.declarationCommit }),
        ...(options.targetCommit === undefined ? {} : { targetCommit: options.targetCommit }),
        ...(options.id === undefined ? {} : { id: options.id }),
        ...(options.submitter === undefined ? {} : { eventSubmitter: options.submitter }),
        ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        // hh #37333 (@cto 49d75c53): the project's declared event-timeout-ms wins over this default.
        ...(verb === "event" ? { defaultEventTimeoutMs: ISSUE_EVENT_WRITE_TIMEOUT_MS } : {}),
      })
      if (outcome.ok && "served" in outcome) {
        // 38182: a long-lived reader wrote straight to this process's stdio; its exit is yrd's exit. yrd's own codes
        // are 0-4, so a reader's arbitrary status is a failed reader (1) — its stderr, inherited, still names why.
        setExit(outcome.served.exitCode === 0 ? 0 : 1)
        return
      }
      if (outcome.ok) {
        // #37838 (@cto e1873f39): a `list-page` traversal answers one compact page envelope per line; every other
        // call answers its one envelope, byte for byte.
        for (const envelope of outcome.stream ?? [outcome.envelope]) io.stdout(`${JSON.stringify(envelope)}\n`)
        return
      }
      if (verb === "event" && options.onFailureKind !== undefined) {
        // hh #38766 (@cto 15f0394a): the caller may be a round that has already moved on, so a failed write must leave
        // its mark where the issue's readers look. This child is the only one that still knows the write failed.
        if (outcome.code === ISSUES_CODES.unsupported || outcome.code === ISSUES_CODES.declarationMissing) {
          // @cto e72bc1a0 REVISE 1: nothing was asked of a provider, so nothing failed. In-process post-merge recorded
          // this as "skipped", and a fallback written under the same missing declaration could only fail in turn.
          io.stderr(
            `yrd issues: ${outcome.code}: not yet declared at that merge: no provider was asked, so nothing failed; no ${options.onFailureKind} fallback written\n`,
          )
        } else {
          // @cto e72bc1a0 REVISE 2: a timeout is not a refusal. The write may have landed, so the record says so and
          // keeps the replay key: a later read settles it rather than a second, contradicting event.
          const timedOut = outcome.code === ISSUES_CODES.providerTimedOut
          // The bound the runner used (caller, declared or default) is the one its kill message names.
          const killedAfterMs = Number(/killed after (\d+) ms/u.exec(outcome.message)?.[1] ?? Number.NaN)
          const fallbackText = timedOut
            ? `outcome unknown: timed out after ${Number.isNaN(killedAfterMs) ? "its bound" : `${Math.round(killedAfterMs / 1000)} s`}; replay key ${options.id ?? "unkeyed"}`
            : (options.onFailureText ?? (args[3] as string))
          const fallback = await runIssuesVerb({
            serve: true,
            verb: "event",
            args: [args[0] as string, options.onFailureKind, args[2] as string, fallbackText],
            cwd: cwd(),
            env: providerEnv,
            stderr: (text) => io.stderr(text),
            id: `${options.id ?? "unkeyed"}-failed`,
            ...(options.declarationRepository === undefined
              ? {}
              : { declarationRepository: options.declarationRepository }),
            ...(options.declarationCommit === undefined ? {} : { declarationCommit: options.declarationCommit }),
            ...(options.targetCommit === undefined ? {} : { targetCommit: options.targetCommit }),
            ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          })
          io.stderr(
            `yrd issues: ${fallback.ok ? "wrote" : "could not write"} the ${options.onFailureKind} fallback event for ${String(args[0])}${
              fallback.ok ? "" : `: ${fallback.message}`
            }\n`,
          )
        }
      }
      io.stderr(`yrd issues: ${outcome.message}\n`)
      setExit(outcome.exitCode)
    })
  }

  addExamples(program, name)
  return program
}

function addExamples(program: CliCommand, name: string): void {
  program.addHelpSection("Workflow:", [
    [
      "1. Update your branch",
      "from a clean branch: git fetch origin main, then git rebase FETCH_HEAD; substitute your configured target",
    ],
    [
      "2. Verify and commit",
      "run your checks; use git super status and git super diff to inspect changes across submodules",
    ],
    ["3. Publish if useful", "git push or git super push shares the branch; a push alone does not queue it"],
    [`4. ${name} submit [branch]`, "publish the branch and open its change; defaults to the current branch"],
    [`5. ${name} queue show <branch>`, "follow checks and the merge, or find the failure log path"],
  ])
  program.addHelpSection("Aliases:", [
    [`${name} submit`, `${name} queue submit`],
    [`${name} withdraw`, `${name} queue withdraw`],
    [`${name} list`, `${name} queue list`],
    [`${name} ls`, `${name} queue ls`],
    [`${name} bay`, `${name} env (today's word)`],
  ])
  program.addHelpSection("Examples:", [
    [`$ ${name} submit fix-login`, "request local submission of the branch"],
    [`$ ${name} merge fix-login`, "merge the branch now, ahead of the line: its checks, then its merge"],
    [`$ ${name} queue list`, "the change under a check, the line, the ended, then the drafts"],
    [`$ ${name} queue stats --since 1d`, "merged, failed, retries, re-pushes and latency, per submitter"],
    [`$ ${name} queue show fix-login`, "the branch's changes, each check's result and log"],
    [`$ ${name} queue run`, "one round of queue work, run now"],
    [`$ ${name} check affected-tests`, "run one of the queue's checks here, now"],
    [`$ ${name} env open <commit>`, "open an exact commit detached and keep it"],
  ])
}

function addQueueExamples(queue: CliCommand, name: string): void {
  queue.addHelpSection("Examples:", [
    [`$ ${name} queue submit fix-login`, "request local submission of the branch"],
    [`$ ${name} queue list`, "the change under a check, the line, the ended, then the drafts"],
    [`$ ${name} queue stats --since 1d`, "merged, failed, retries, re-pushes and latency, per submitter"],
    [`$ ${name} queue show fix-login`, "the branch's changes, each check's result and log"],
    [`$ ${name} queue run`, "one round of queue work, run now"],
    [`$ ${name} queue up`, "the service: the same round on a loop"],
  ])
}

/**
 * Every failure of a command reaches exactly one exit site: an invocation that
 * could not be parsed or a command that could not judge is STUCK, exit 2
 * (plan § The final design). A check that failed is exit 1 and returned by the
 * command itself, never thrown.
 */
/**
 * The holds judge the queue's target declares (`retention.holds`, 34952), read from the target's branch as fetched
 * now, exactly as the round sweep reads it; undefined when the target declares none or has no `.yrd.yml`. Any read
 * failure throws: a declared policy that could not be read is never treated as absent.
 */
async function targetHoldsJudge(
  location: QueueLocation,
  roots: readonly Readonly<{ path: string }>[],
  env: NodeJS.ProcessEnv,
): Promise<HoldsJudge | undefined> {
  const git = gitIn(location.repo, undefined, location.selection, { env })
  const remote = "origin"
  const branch = location.queue ?? (await originHead(git, remote))
  const fetched = await readRemoteCommits(git, remote, [`refs/heads/${branch}`])
  const oid = fetched.get(`refs/heads/${branch}`)
  if (oid === undefined) throw new Error(`the target ${remote}/${branch} is not at ${remote}`)
  const config = await readConfig(git, oid, { branch, remote })
  const argv = config?.retention?.holds
  if (argv === undefined) return undefined
  return holdsJudgeCommand({ argv, cwd: location.repo, env, roots: roots.map((root) => root.path) })
}

type QueueMarkOptions = Readonly<{
  json?: boolean
  queue?: string
  head?: string
  fixesMain?: string
  clear?: boolean
  submitter?: string
}>

async function judgePass(
  io: Pick<YrdCliIO, "readPassVerdict" | "stderr">,
  git: Git,
  receipt: string,
  head: string,
): Promise<void> {
  if (io.readPassVerdict === undefined) {
    throw new Error(`--pass ${receipt} cannot be read here: this host provides no PASS reader; nothing was submitted`)
  }
  const author = (await git(["log", "-1", "--format=%an", head])).trim()
  const decision = await io.readPassVerdict(receipt, head, author)
  if (decision.kind === "refuse") throw new Error(`${decision.reason}; nothing was submitted`)
  io.stderr(`yrd: --pass ${receipt} is ${decision.sender}’s PASS for ${head.slice(0, 12)}, checked at submit\n`)
}

/**
 * hh 45064 (@chief request; @cto/hightea ruling 8ffdcef0): a cited verdict is read at submit even when the change
 * touches no review-gated path. Left unread, the id still rides the request as `review` and reads afterwards as an
 * approval nobody checked (hightea main 66c229f4 merged #45002 citing an answer, "Then send the clean head").
 * Refuse unless the reader says the verdict's own text is a GO for the submitted head; its refusal names the verdict
 * and what it says. A gated change keeps the merge gate's judge, which also proves a deliberate carry.
 */
async function judgeCitedVerdict(
  io: Pick<YrdCliIO, "readPublicationVerdict">,
  git: Git,
  receipt: string,
  head: string,
  verdictSeat: string | undefined,
): Promise<void> {
  if (io.readPublicationVerdict === undefined) {
    throw new Error(
      `--cto-verdict ${receipt} cannot be read here: this host provides no verdict reader; nothing was submitted`,
    )
  }
  const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).trim()
  const decision = await io.readPublicationVerdict(
    receipt,
    head,
    // An ungated change has no target landing here for the merge judge to prove a carry onto, so this path asks
    // the plain rule only: the verdict's summary must be the GO for the submitted head itself.
    async (approved) => ({
      kind: "refuse" as const,
      reason: `does not approve the exact submitted head ${head} (it names ${approved}), and a change that touches no review-gated path proves no carry; ask for a GO of ${head}`,
    }),
    async () => {
      // Only a delegated GO asks, and its author proof reads the target's landing, which this path does not build.
      throw new Error("a delegated GO's author proof is read only for a review-gated change")
    },
    { gitDir, submitted: head, base: head, candidate: head },
    ...(verdictSeat === undefined ? [] : [verdictSeat]),
  )
  if (decision.kind === "refuse") throw new Error(`${decision.reason}; nothing was submitted`)
  if (decision.approvedHead !== head) {
    throw new Error(
      `Tribe verdict ${receipt} approves ${decision.approvedHead}, not the submitted head ${head}; nothing was submitted`,
    )
  }
}

/**
 * `yrd queue mark` (queue-30s phase 0(e), @cto d3797538): files, shows or clears the one `fixes-main` mark in the queue
 * workdir (fixes-main-mark.ts) and wakes the running queue. #43911: any seat may mark; the journal line is the audit
 * record, and a mark on another branch never names a different seat than the one that filed it.
 */
/**
 * hh 42762 (@cto 7be111d9): a --cto-verdict on a gated change is judged at submit by the merge gate's own judge,
 * `reviewPublication` with this host's `readPublicationVerdict`, never a second copy, so what the merge would refuse
 * (a NO-GO, a later NO-GO, a GO for another head that does not prove, a different tree, a component commit the
 * judge cannot read) refuses here and spends no queue slot. The landing it judges is the head merged onto the local
 * target in memory: objects only, no ref. A carry the judge proves is judged again at merge onto the target as it
 * then stands (@cto f2c0bb3b Q2), and a head that does not merge cleanly here leaves the verdict to the merge.
 * A carry's approved root commit must be one the merge can read: an ancestor of the head (it is fetched with it) or
 * already in this host's queue clone, asked read-only as hh 42525's landed probe asks, never the author's store.
 */
async function judgeSubmittedVerdict(
  io: Pick<YrdCliIO, "readPublicationVerdict" | "readLatestVerdict" | "stderr">,
  git: Git,
  declared: QueueConfig,
  receipt: string,
  head: string,
  target: string,
  queue: Readonly<{ clone: string; selection: Parameters<typeof gitIn>[2]; env: NodeJS.ProcessEnv }>,
): Promise<void> {
  const merged = await conflictingFiles(git, target, head)
  const conflicted = [...merged.files, ...merged.gitlinks]
  if (conflicted.length > 0) {
    io.stderr(
      `yrd: ${head.slice(0, 12)} does not merge cleanly onto ${target.slice(0, 12)} here (${conflicted.join(", ")}), so --cto-verdict ${receipt} is judged at merge\n`,
    )
    return
  }
  const candidate = (
    await git([
      "-c",
      "user.name=yrd submit",
      "-c",
      "user.email=yrd-submit@yrd.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit-tree",
      merged.tree,
      "-p",
      target,
      "-p",
      head,
      "-m",
      "yrd submit: the landing the merge gate judges",
    ])
  ).trim()
  const review = await reviewPublication(
    git,
    {
      ...declared,
      ...(io.readPublicationVerdict === undefined ? {} : { readPublicationVerdict: io.readPublicationVerdict }),
      ...(io.readLatestVerdict === undefined ? {} : { readLatestVerdict: io.readLatestVerdict }),
    },
    { head, targetParent: target, candidate, receipt },
  )
  if (review === undefined) {
    // The submit-time list said this change is gated but the merge judge's own scope saw no protected path, so it
    // reads nothing: the citation is read as the plain rule instead, never kept unread (hh 45064).
    await judgeCitedVerdict(io, git, receipt, head, declared.verdictSeat)
    return
  }
  if (review.kind === "refuse") throw new Error(`${review.reason}; nothing was submitted`)
  if (review.approvedHead !== head) {
    await refuseUnreadableCarry(git, review.approvedHead, head, receipt, queue)
    io.stderr(
      `yrd: head ${head} differs from the GO'd ${review.approvedHead} in Tribe verdict ${receipt}; the judge proved the carry onto ${target.slice(0, 12)} here, and it is judged again at merge\n`,
    )
  }
}

/** hh 42762: a carried root commit the merge could not read refuses at submit; a component commit is the prover's. */
async function refuseUnreadableCarry(
  git: Git,
  approved: string,
  head: string,
  receipt: string,
  queue: Readonly<{ clone: string; selection: Parameters<typeof gitIn>[2]; env: NodeJS.ProcessEnv }>,
): Promise<void> {
  try {
    await git(["cat-file", "-e", `${approved}^{commit}`])
  } catch {
    // silent-fallback-allow: not a root commit here, so it is a component commit the prover already judged.
    return
  }
  if (await isAncestor(git, approved, head)) return
  if (!existsSync(queue.clone)) {
    throw new Error(
      `--cto-verdict ${receipt} approved ${approved}, which is not in ${head}'s history, and this host has no queue clone at ${queue.clone} to show the merge can read it; nothing was submitted. Cure: ask for a GO of the exact head ${head}`,
    )
  }
  try {
    await gitIn(queue.clone, undefined, queue.selection, { env: queue.env })(["cat-file", "-e", `${approved}^{commit}`])
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(
      `--cto-verdict ${receipt} approved ${approved}, which is not in ${head}'s history and not readable in this host's queue clone ${queue.clone}. Nothing was submitted.\n${detail}\nAsk for a GO for the exact head ${head}.`,
      { cause },
    )
  }
}

async function queueMarkCommand(
  here: string,
  branch: string | undefined,
  options: QueueMarkOptions,
  env: NodeJS.ProcessEnv,
  io: YrdCliIO,
): Promise<YrdCliExitCode> {
  const { workdir, address } = await resolveQueueWorkdir(here, options.queue, env, io.ownLocation)
  const queue = address.queue
  if (queue === undefined) throw new Error("queue mark: the queue has no target branch; pass --queue")
  const by = resolveSubmitter(options.submitter, env)
  const say = (json: object, line: string): void => {
    io.stdout(options.json === true ? `${JSON.stringify(json)}\n` : `${line}\n`)
  }
  // The audit record of what this command did (@cto 940eedfc). The act already happened, so a failed append is said.
  const journal = (row: Readonly<Record<string, unknown>>): void => {
    try {
      appendFixesMainMarkJournal(workdir, { queue, by, ...row })
    } catch (cause) {
      io.stderr(
        `yrd: queue mark could not write its journal line ${JSON.stringify(row)}: ${cause instanceof Error ? cause.message : String(cause)}\n`,
      )
    }
  }
  if (options.clear === true) {
    if (branch !== undefined || options.head !== undefined || options.fixesMain !== undefined) {
      throw new Error("queue mark --clear takes no branch, --head or --fixes-main: it withdraws the one standing mark")
    }
    let standing
    try {
      standing = readFixesMainMark(workdir, queue)
    } catch (cause) {
      // A mark this Yrd cannot read still holds the queue's one mark; clearing moves it aside, named, never deleted.
      const aside = setAsideUnreadableFixesMainMark(workdir, queue)
      journal({
        subject: "fixes-main-set-aside",
        file: aside ?? null,
        error: cause instanceof Error ? cause.message : String(cause),
      })
      say(
        {
          cleared: true,
          queue,
          by,
          unreadable: cause instanceof Error ? cause.message : String(cause),
          file: aside ?? null,
        },
        `moved an unreadable fixes-main mark aside to ${aside ?? "(it was already gone)"} (by ${by}): ${cause instanceof Error ? cause.message : String(cause)}`,
      )
      return 0
    }
    if (standing === undefined) {
      say({ cleared: false, queue }, `no fixes-main mark stands on queue ${queue}; nothing was cleared`)
      return 0
    }
    const settled = settleFixesMainMark(workdir, standing, "cleared", `cleared by ${by}`)
    if (settled === undefined) {
      throw new Error(
        `queue mark --clear: ${fixesMainMarkLine(standing)} was settled or replaced while this ran; read it again with yrd queue mark`,
      )
    }
    journal({
      subject: "fixes-main-cleared",
      branch: standing.branch,
      head: standing.head,
      markedBy: standing.by,
      cures: standing.cures,
      file: settled,
    })
    say({ cleared: true, queue, by, mark: standing, file: settled }, `cleared by ${by}: ${fixesMainMarkLine(standing)}`)
    return 0
  }
  if (branch === undefined) {
    if (options.head !== undefined || options.fixesMain !== undefined) {
      throw new Error(
        "queue mark: --head and --fixes-main mark a branch; name it: yrd queue mark <branch> --head <sha> --fixes-main <cure>",
      )
    }
    const standing = readFixesMainMark(workdir, queue)
    say(
      { queue, mark: standing ?? null },
      standing === undefined ? `no fixes-main mark stands on queue ${queue}` : fixesMainMarkLine(standing),
    )
    return 0
  }
  if (options.head === undefined || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(options.head)) {
    throw new Error(
      `queue mark ${branch}: --head <full sha> names the exact head it marks (yrd queue show ${branch} prints it); a mark never carries to another head`,
    )
  }
  if (options.fixesMain === undefined || options.fixesMain.trim() === "") {
    throw new Error(`queue mark ${branch}: --fixes-main "<the red or outage it cures>" is required; nothing was marked`)
  }
  const filed = writeFixesMainMark(workdir, {
    kind: "fixes-main",
    queue,
    branch,
    head: options.head,
    cures: options.fixesMain.trim(),
    by,
    at: new Date().toISOString(),
  })
  if (!filed.alreadyStood) {
    journal({ subject: "fixes-main-marked", branch, head: filed.mark.head, cures: filed.mark.cures, file: filed.file })
  }
  try {
    wakeQueue(workdir)
  } catch (cause) {
    io.stderr(
      `yrd: the mark on ${branch} stands (${filed.file}) but the queue at ${workdir} could not be woken: ` +
        `${cause instanceof Error ? cause.message : String(cause)}; its next woken round reads it\n`,
    )
  }
  say(
    { marked: true, alreadyStood: filed.alreadyStood, queue, mark: filed.mark, file: filed.file },
    `${filed.alreadyStood ? "already marked" : "marked"}: ${fixesMainMarkLine(filed.mark)}; the next round takes it first among the waiting changes`,
  )
  return 0
}

export async function runYrdProcess(argv: readonly string[], io: YrdCliIO): Promise<YrdCliExitCode> {
  const args = argv.slice(2)
  const env = { ...process.env }
  const name = "yrd"
  if (args.length === 1 && (args[0] === "-V" || args[0] === "--version")) {
    io.stdout(`${formatYrdRuntimeVersion()}\n`)
    return 0
  }
  let exit: YrdCliExitCode = 0
  const setExit = (code: YrdCliExitCode): void => {
    if (code !== 0) exit = code
  }
  let logger: ReturnType<typeof createYrdLogger> | undefined
  const program = buildProgram(name, io, env, setExit, () => logger)
  try {
    // Apply invocation settings once, before any command resolves its queue or logger.
    program.hook("preAction", () => {
      if (logger !== undefined) return
      const options = program.opts() as GlobalOptions
      const workdir = options.workdir ?? env.YRD_WORKDIR
      if (workdir !== undefined) {
        if (workdir.trim() === "") {
          const source = options.workdir === undefined ? "YRD_WORKDIR" : "--workdir"
          throw new Error(`${source} must name a directory`)
        }
        env.YRD_WORKDIR = resolve(io.cwd, workdir)
      }
      logger = createYrdLogger(resolveYrdObservability(options, env), (text) => io.stderr(text))
    })
    await program.parseAsync([...args], { from: "user" })
    return exit
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0 || error.code === "commander.helpDisplayed" || error.code === "commander.version") {
        return 0
      }
      // Commander already printed the refusal, and it names the option or the
      // operand. Exit 2 is what an invocation this program cannot judge is.
      return 2
    }
    if (isQueueEventShapeUnreadable(error)) {
      const retry =
        io.formatYrdCommand === undefined
          ? ""
          : `\nAfter selecting a current build, retry:\n  ${formatYrdCommand(io, args, io.cwd)}`
      io.stderr(
        `yrd: ${error.message}: this CLI is older than the queue's writer; repeat this invocation with a current build of Yrd.${retry}\n`,
      )
      return 2
    }
    io.stderr(`yrd: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  } finally {
    logger?.end?.()
  }
}

/** The process entry, shared by `yrd` and `git-yrd`. */
export async function runYrdExecutable(
  host: Pick<
    YrdCliIO,
    | "liveEnvironmentUse"
    | "localBranchProtections"
    | "formatYrdCommand"
    | "recoverStagedWorktrees"
    | "readPublicationVerdict"
    | "readLatestVerdict"
    | "reportGitAuthCure"
    | "callerCwd"
    | "refDeleteDrainStores"
    | "resolveCurrentDeliveryScope"
  >,
): Promise<never> {
  const color = process.env.NO_COLOR === undefined && (process.stdout.isTTY || process.env.FORCE_COLOR !== undefined)
  const io: YrdCliIO = {
    ...host,
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    color,
    ...(process.stdout.isTTY && process.stdout.columns > 0 ? { columns: process.stdout.columns } : {}),
    cwd: process.cwd(),
  }
  const exitCode = await runYrdProcess(process.argv, io)
  await drainOutput()
  process.exit(exitCode)
}

/**
 * hh 42525: whether a commit is already on `queue` per this host's queue clone (its own store: no alternates, so the
 * author's store cannot answer for a merge minutes old). Reads only. No clone, or a clone without origin/<queue>, gives
 * no probe and says why through `say`; a commit the clone lacks has not landed.
 */
function landedProbe(
  clone: string,
  queue: string,
  selection: Parameters<typeof gitIn>[2],
  env: NodeJS.ProcessEnv,
  say: (line: string) => void,
): { landed?: LandedProbe } {
  if (!existsSync(clone)) {
    say(`this host has no queue clone at ${clone}, so publication paths are read from the local target`)
    return {}
  }
  const git = gitIn(clone, undefined, selection, { env })
  const tip = `refs/remotes/origin/${queue}`
  return {
    landed: async (commit) => {
      try {
        await git(["cat-file", "-e", `${commit}^{commit}`])
      } catch {
        // silent-fallback-allow: a commit the queue clone has never seen has not landed; the local base is used.
        return false
      }
      return isAncestor(git, commit, tip)
    },
  }
}
