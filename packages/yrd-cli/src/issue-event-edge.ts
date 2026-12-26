/**
 * The issue-event edge (hh #38766, @cto e0638180): a change that is submitted records one `submitted` fact on the issue
 * it names, through the issues interface's declared `event` verb — the same call the post-merge step already makes for
 * `merged`.
 *
 * Why a detached child and not the call itself: one provider write against km measured 35 s on this host (a 31.6 k-row
 * ledger's presence lookup), and during km's lane holds it does not answer at all. `yrd submit` is the command seats run
 * all day, so it never waits for that write: it launches the same CLI's `issues event` verb as a detached child whose
 * stdout and stderr land in the queue's own log tree, one file per event named after its replay key. A launch that fails
 * is reported inline by the caller; a launch that succeeds but does not land leaves its evidence in that file, named.
 *
 * That file is the whole record of what is still owed (#47720). A note has landed when Yrd's own answer stands in it;
 * one without an answer is started again when the queue starts, from the line in the file that holds its command.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { adoptInheritedFlock, tryAcquireFlock, type FlockHandle } from "@bearly/flock"
import { normalizedRemote, selfInvocation } from "@yrd/queue-core"
import { resolveExecutable } from "@yrd/process"
import { issueNumberOf } from "./issue-sameness.ts"

/**
 * hh #37333 (@cto 49d75c53): an event write's bound for a project whose issues.yml declares no `event-timeout-ms`.
 * A project declares its provider's own worst answer time there (hh: km's readiness allowance plus its write deadline
 * plus its read-back, pinned by a dev-repo test); this default is only for projects that declare none. The submit
 * never waits for it.
 */
export const ISSUE_EVENT_WRITE_TIMEOUT_MS = 180_000
export const ISSUE_EVENT_WRITER_ENV = "YRD_ISSUE_EVENT_WRITER"

/** The change transitions this edge writes. Both replay under a key named after the head they were observed at. */
export type IssueEventEdgeKind = "submitted" | "merged"

export type IssueEventSubmitter = Readonly<{
  name: string
  source: "explicit" | "default"
  launchIdentity?: string
}>

/**
 * The replay key, so a re-submit of the same head writes nothing. km keys its replay record by a ref named after the id,
 * one ref segment with no colon (@cto 721b42d7 condition 2), so the id is spelled with dashes.
 */
export function issueEventOperationId(kind: IssueEventEdgeKind, sha: string): string {
  return `yrd-${kind}-${sha}`
}

/** The `source` an edge event carries: the repository as the queue spells it, at the observed 40-hex sha. */
export function issueEventSource(url: string, sha: string): string {
  return `${normalizedRemote(url)}@${sha}`
}

export function submittedIssueEvent(branch: string, head: string, issue: string, url: string) {
  return {
    kind: "submitted" as const,
    issue,
    source: issueEventSource(url, head),
    text: `${branch} submitted at ${head}`,
    opId: issueEventOperationId("submitted", head),
  }
}

export type IssueEventLaunch =
  | Readonly<{ launched: true; log: string; exited?: Promise<number> }>
  | Readonly<{ launched: false; why: string }>
export type IssueEventLauncher = (input: IssueEventLaunchInput) => IssueEventLaunch

export type IssueEventLaunchInput = Readonly<{
  readonly kind: IssueEventEdgeKind
  /** The issue exactly as Yrd holds it; the provider resolves it. */
  readonly issue: string
  readonly source: string
  readonly text: string
  readonly submitter?: IssueEventSubmitter
  readonly opId: string
  /** The project whose `issues.yml` declares `event`. */
  readonly projectRoot: string
  /**
   * Where the declaration and its pinned commit are read from, when that is not the project root (hh 38780): Yrd's
   * post-merge names the queue's own clone, which always holds the delivered merge.
   */
  readonly declaration?: Readonly<{ repository: string; commit: string; target: string }>
  readonly cwd: string
  /** Where the queue keeps its log tree; this event's file is `<workdir>/logs/issue-events/<opId>.log`. */
  readonly workdir: string
  readonly env: NodeJS.ProcessEnv
  /**
   * The identity the queue's OWN work writes under (hh #39506). Absent, the child inherits the launcher's git
   * author, so an ahpd process-compose child writes "who wrote this" as the supervising unit. Set from the
   * declaration wherever the queue process writes; a seat's own direct submit leaves it out and keeps the seat's name.
   */
  readonly actor?: string
  /** Tests name the argv that re-enters this CLI; production derives it from how this process was started. */
  readonly self?: readonly string[]
  readonly spawn?: (argv: readonly string[], options: Record<string, unknown>) => unknown
}>

/** The detached child owns this descriptor until its write has returned. */
export function adoptIssueEventWriter(path: string): FlockHandle {
  const writer = adoptInheritedFlock(path, 3)
  if (writer === null) throw new Error(`issue event writer could not adopt ${path}`)
  return writer
}

export function issueEventEvidencePath(
  input: Pick<IssueEventLaunchInput, "workdir" | "opId">,
  extension: "log" | "lock",
): string {
  return join(input.workdir, "logs", "issue-events", `${input.opId}.${extension}`)
}

type NoteCommand = Readonly<{ args: readonly string[]; cwd: string; actor?: string }>
type NoteWriter = Pick<IssueEventLaunchInput, "workdir" | "env" | "self" | "spawn">

const NOTE_STARTED = "# yrd issues event "
const NOTE_COMMAND = "# command "
const NOTE_GIVEN_UP = "# given up"
const NOTE_ANSWER = '{"declaration":'
const NOTE_REFUSED_FOR_GOOD = /^\{.*"status":"refused".*"retryable":false/u
const NOTE_STARTS = 3

function readNote(log: string) {
  const lines = readFileSync(log, "utf8").split("\n")
  const starts = lines.filter((line) => line.startsWith(NOTE_STARTED))
  const command = lines.findLast((line) => line.startsWith(NOTE_COMMAND))
  const refused = lines.some((line) => NOTE_REFUSED_FOR_GOOD.test(line))
  return {
    log,
    starts: starts.length,
    since: starts[0]?.split(" ").at(-1) ?? "",
    landed: lines.some((line) => line.startsWith(NOTE_ANSWER)),
    refused,
    spent: refused || starts.length >= NOTE_STARTS,
    givenUp: lines.includes(NOTE_GIVEN_UP),
    command: command === undefined ? undefined : (JSON.parse(command.slice(NOTE_COMMAND.length)) as NoteCommand),
  }
}

/**
 * Start the write and return at once. `launched: false` names why nothing will land and is the caller's to report;
 * `launched: true` means the outcome stands in `log` or will: the child that writes it there may be an earlier one,
 * and `exited` is there only when this call started it.
 */
export function launchIssueEvent(input: IssueEventLaunchInput): IssueEventLaunch {
  const { declaration } = input
  const args = [
    "issues",
    "event",
    issueNumberOf(input.issue),
    input.kind,
    input.source,
    input.text,
    "--id",
    input.opId,
    "--project-root",
    input.projectRoot,
    ...(input.submitter === undefined ? [] : ["--submitter", JSON.stringify(input.submitter)]),
    ...(declaration === undefined
      ? []
      : [
          "--declaration-repository",
          declaration.repository,
          "--declaration-commit",
          declaration.commit,
          "--target-commit",
          declaration.target,
        ]),
  ]
  const command = { args, cwd: input.cwd, ...(input.actor === undefined ? {} : { actor: input.actor }) }
  return startNote(input.opId, command, input)
}

/**
 * Start again, one after another and the least tried first, the notes an earlier run of the queue left without an
 * answer. One that fails ends the pass, so an outage of the provider costs one start and not one per note. A note the
 * provider refused for good, or that was started three times, is said by name once and left; `report` hears which.
 */
export async function resumeIssueEvents(
  queue: NoteWriter & Readonly<{ report: (message: string, refused?: boolean) => void; stop?: AbortSignal }>,
): Promise<void> {
  const directory = dirname(issueEventEvidencePath({ workdir: queue.workdir, opId: "" }, "log"))
  const open: Array<ReturnType<typeof readNote> & { command: NoteCommand }> = []
  for (const name of existsSync(directory) ? readdirSync(directory) : []) {
    if (!name.endsWith(".log")) continue
    try {
      const note = readNote(join(directory, name))
      const { command } = note
      if (command !== undefined && !note.landed && !note.givenUp) open.push({ ...note, command })
    } catch (error) {
      queue.report(`the issue note ${join(directory, name)} is unreadable: ${messageOf(error)}`)
    }
  }
  open.sort((a, b) => a.starts - b.starts || a.since.localeCompare(b.since))
  for (const [index, note] of open.entries()) {
    if (queue.stop?.aborted) return
    const { log, command } = note
    const started = note.spent ? undefined : startNote(basename(log, ".log"), command, queue)
    if (started?.launched) {
      if (started.exited === undefined) continue
      await started.exited
    }
    const now = readNote(log)
    if (now.landed) continue
    const named = `the ${command.args[3]} note for ${command.args[2]}`
    if (now.spent) {
      appendFileSync(log, `${NOTE_GIVEN_UP}\n`)
      const how = now.refused ? "was refused for good" : `failed ${NOTE_STARTS} times`
      queue.report(`${named} ${how} and is given up on: ${log}`, now.refused)
      continue
    }
    const why = started?.launched === false ? started.why : log
    queue.report(`${named} failed again, so ${open.length - index} wait for the queue's next start: ${why}`)
    return
  }
}

function startNote(opId: string, command: NoteCommand, queue: NoteWriter): IssueEventLaunch {
  const log = issueEventEvidencePath({ workdir: queue.workdir, opId }, "log")
  const writerPath = issueEventEvidencePath({ workdir: queue.workdir, opId }, "lock")
  const identity = queueActorEnvironment(queue.env, command.actor)
  if ("why" in identity) return { launched: false, why: identity.why }

  let writer: FlockHandle | null
  try {
    writer = tryAcquireFlock(writerPath, { noFollow: true })
  } catch (error) {
    return { launched: false, why: `the writer lock ${writerPath} could not be opened: ${messageOf(error)}` }
  }
  if (writer === null) return { launched: true, log }
  using _writer = writer

  let descriptor: number
  try {
    mkdirSync(dirname(log), { recursive: true })
    const note = existsSync(log) ? readNote(log) : undefined
    if (note?.landed) return { launched: true, log }
    if (note?.spent) return { launched: false, why: `it failed before and is given up on: ${log}` }
    descriptor = openSync(log, "a")
    // The header is the launch's own evidence: a file that ends here was started and never finished.
    writeSync(
      descriptor,
      `${NOTE_STARTED}${command.args[3]} ${command.args[2]} ${opId} launched ${new Date().toISOString()}\n` +
        `${NOTE_COMMAND}${JSON.stringify(command)}\n`,
    )
  } catch (error) {
    return { launched: false, why: `the log ${log} could not be opened: ${messageOf(error)}` }
  }
  const argv = [...selfInvocation(queue.self), ...command.args]
  const env = { ...identity.env, [ISSUE_EVENT_WRITER_ENV]: writer.path }
  const spawn =
    queue.spawn ??
    ((words: readonly string[], options: Record<string, unknown>) => Bun.spawn([...words], options as never))
  let exited: Promise<number> | undefined
  try {
    const executable = resolveExecutable(argv[0] ?? "", env)
    // `detached` and `unref` are the whole point (@cto e72bc1a0): a live Subprocess keeps the parent's event loop
    // alive, so without both the submit would sit here until the write ended — while a detached child also leaves the
    // submit's process group, so a Ctrl-C on the submit does not reach the write it started.
    const started = spawn([executable, ...argv.slice(1)], {
      cwd: command.cwd,
      env,
      stdio: ["ignore", descriptor, descriptor, writer.fd],
      detached: true,
    }) as { unref?: () => void; exited?: Promise<number> }
    exited = started.exited
    started.unref?.()
  } catch (error) {
    closeSync(descriptor)
    return { launched: false, why: `the write could not be started: ${messageOf(error)}` }
  }
  // The child holds its own copy of the descriptor; this process's copy closes now.
  closeSync(descriptor)
  return { launched: true, log, ...(exited === undefined ? {} : { exited }) }
}

/** The environment a queue-process write runs under: the declared actor's git identity, or the inherited one when none is declared. */
export function queueActorEnvironment(
  env: NodeJS.ProcessEnv,
  actor: string | undefined,
): { env: Record<string, string> } | { why: string } {
  const inherited = definedEnv(env)
  return actor === undefined ? { env: inherited } : queueIdentityEnvironment(inherited, actor)
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

/**
 * The queue's own work names the queue (hh #39506). ahpd's process-compose child carries the compose service's
 * GIT_AUTHOR_* (`ahpd-codex-trial-services@main.hh.invalid`), so a queue-written km event reads "who wrote this" as
 * the supervisor. The declared actor replaces the local part of all four git identity names and the domain is kept:
 * it is the habitat's, not the supervisor's, and a launcher that carries no email leaves nothing to take it from —
 * named as the refusal, never papered over with a default.
 */
function queueIdentityEnvironment(
  env: Record<string, string>,
  actor: string,
): { env: Record<string, string> } | { why: string } {
  const inherited = env.GIT_AUTHOR_EMAIL?.trim() ?? ""
  const at = inherited.lastIndexOf("@")
  if (at <= 0 || at === inherited.length - 1) {
    return {
      why: `event-actor ${JSON.stringify(actor)} needs the launcher's GIT_AUTHOR_EMAIL for its habitat domain, and this process carries ${
        inherited === "" ? "none" : JSON.stringify(inherited)
      }; the event was not launched`,
    }
  }
  const email = `${actor}${inherited.slice(at)}`
  return {
    env: {
      ...env,
      GIT_AUTHOR_NAME: actor,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: actor,
      GIT_COMMITTER_EMAIL: email,
      BD_ACTOR: actor,
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
