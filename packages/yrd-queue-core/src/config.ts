/**
 * The target's declaration of the queue, read from the target commit
 * ([plan](../../../../pm/@i/10-yrd/plan.md) § The final design, The queue run:
 * check authority lives on the protected side).
 *
 * `.yrd.yml` is read with `git show <target>:.yrd.yml`, never from a branch's
 * worktree, so a change that edits its own checks is judged by the target's
 * version and the edit takes effect for the next change. The parser is Bun's
 * own YAML, the same one the incumbent uses, so one file means one thing.
 *
 * A malformed declaration throws with the path that is wrong. A queue that
 * guessed at its own configuration would judge every change by that guess.
 */

import { isAbsolute } from "node:path"
import { refAt, type Git } from "./git.ts"
import { parseDuration } from "./duration.ts"
import { DEFAULT_STALL_AFTER_MS, STALL_AFTER_FLOOR_MS } from "./service-health.ts"
import { formatQueueKey } from "./queue-key.ts"
import type { CheckSpec } from "./check.ts"
import { inNixDevEnv, readDevEnv, type DevEnv } from "./dev-env.ts"

/**
 * A queue's target: the branch it merges on, and the remote that holds it,
 * which are one thing and are declared as one — `<remote>#<branch>`.
 *
 * They were two keys, `remote:` and `target:`, and each defaulted on its own,
 * so a declaration could name a remote and mean another repository's `main`
 * without ever saying `main`. A branch name alone does not identify a branch;
 * the remote is half of the name.
 */
export type Target = Readonly<{
  /** A name from `git remote`, or a URL the CLI adds under the remote name `yrd`. */
  remote: string
  /** The branch itself, at that remote. */
  branch: string
}>

/**
 * The queue's own name: its target with the remote resolved to a URL and
 * normalized — legacy `<host>/<path>#<branch>` unless the branch contains #,
 * when the shared versioned queue-key codec spells both fields.
 *
 * A remote NAME means nothing outside the repository that holds it: two clones
 * call one queue `origin` and `yrd`, and a reader of a merge commit has neither.
 * A URL is the same everywhere, so it is what the queue calls itself in
 * anything a stranger reads. The normalizing drops what is about HOW you reach
 * it rather than WHICH it is — the scheme, the `user@`, a trailing `.git` — and
 * writes an scp-style URL's colon as a slash, so `git@github.com:beorn/hh.git`
 * and `https://github.com/beorn/hh.git` are one name. A local path is already
 * unambiguous and is kept whole.
 */
export function queueName(target: Target, remoteUrl: string): string {
  return formatQueueKey(normalizedRemote(remoteUrl), target.branch)
}

/** A remote URL as the queue's name spells it, e.g. `github.com/beorn/hh-dev`; a path is returned as it stands. */
export function normalizedRemote(url: string): string {
  const text = url.trim()
  if (text.startsWith("/") || text.startsWith(".") || text.startsWith("~")) return text
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//iu
  const withoutUser = text.replace(scheme, "").replace(/^[^/@]*@/u, "")
  // scp-style `host:path`: the colon separates the host from the path, and a
  // slash says the same thing in the one spelling every other form uses. Only
  // a URL with no scheme can be scp-style, and only there is a colon not a port.
  const asPath = scheme.test(text) ? withoutUser : withoutUser.replace(/^([^/:]+):/u, "$1/")
  return asPath.replace(/\.git$/u, "").replace(/\/+$/u, "")
}

/** A target as it is written and read: `<remote>#<branch>`. */
export function targetName(target: Target): string {
  return `${target.remote}#${target.branch}`
}

/** The one line that shows what `notify:` looks like, wherever it has to be shown. */
const NOTIFY_SHAPE = "notify: [- <name>: {on: [merged, failed], run: <command>}]"

/** The endings the queue can notify about; it has no others to run a command on. */
// `override` is a merge-check override's own event (25296, @cto ccd8dfa8): the
// verb's set, clear and replace, and a round's expiry and half-window reminder.
// Not a default: only an entry that names it hears it.
// `retired-root-written` is the sweep's own occasion (28481 layer 3, @cto
// 6eb10b57): the service found a write under a retired `%23` queue root. It is
// an OCCASION, not a change ending — the record has no `change` — and, like
// `override`, only an entry that names it hears it.
// `env-retired` (29720) is likewise a housekeeping occasion about a merged
// change: post-merge cleanup sealed and removed the author's environment.
// The record names the change so its submitter hears where the folder went.
// `post-merge-abandoned` (37513, @cto 68bee3e1) is a housekeeping occasion
// about a merged change too: its post-merge issue update failed on every
// carried attempt, so its issue stays open with its code on the target until
// a person reruns the close. Only an entry that names it hears it.
// `outbox` (hh #40243, @cto 0fbb9b46) is a delivery occasion, not a change
// ending: an entry that declares `outbox: <directory>` hears it, at most once
// a minute, while that directory holds an entry. The entry runs under the
// service's own live identity, so a page a detached worker could not send
// (its inherited identity retired) is delivered within minutes, merge or no
// merge. Only an entry that names it hears it.
// `submit-refused` is delivered to entries on failed or submit-refused (hh #41036, @cto
// 2c18e11f): a refusal at admission is a failure before the queue held the change.
export const ENDINGS = [
  "admission-warning",
  "submit-refused",
  "merged",
  "failed",
  "stuck",
  "merged-direct",
  "observed",
  "deferred",
  "override",
  "retired-root-written",
  "env-retired",
  "post-merge-abandoned",
  "cancelled",
  "outbox",
  // hh #41283 queue-30s phase 0(k), @cto 03d45610 B.2 and f790215b: a waiting head that no longer merges cleanly
  // into the main a round just moved. Not a change ending: the change stays in line.
  "conflict",
  // hh #42032 (@cto 7e1b8acc): a workflow run paged: exit 4, or a hold (exit 5, any other exit, a timeout, a run cut
  // off). Not a change ending: the merge stands. Only an entry that names it hears it.
  "workflow-page",
  // hh #43252 (@cto a6352573): the notify drain's receipt publication was refused (403, denied). Queue-level, paged
  // once per cause until a receipt records again. Only an entry that names it hears it.
  "receipt-refused",
] as const
const DEFAULT_ENDINGS = ["merged", "failed", "stuck", "merged-direct", "cancelled"] as const

export type Ending = (typeof ENDINGS)[number]

/**
 * One entry of `notify:`: a name the declaration chooses, the endings it wants,
 * and the command that gets the record on stdin.
 *
 * The queue knows no people. It knows what happened and hands that to a
 * command; who should hear about it, and how, is that command's own business
 * and its own arguments. `owner:` was the other shape — a seat name in the
 * declaration — and a seat name is exactly what the queue has no way to keep
 * true. The NAME here is the declaration's own word, read by nothing but the
 * records: a sent record says `To: <name>`, so a reader can see which entry ran.
 */
export type Notifier = Readonly<{
  name: string
  /** The endings this entry wants; absent in the declaration means all of them. */
  on: readonly Ending[]
  /** The command, run through the shell with the record as JSON on its stdin. */
  run: string
  /**
   * An absolute directory this entry delivers from (hh #40243). Declared only
   * with `outbox` in `on:`, and `outbox` only with it: the service hands
   * this entry an `outbox` record while the directory holds an entry.
   */
  outbox?: string
  /**
   * #41244: this entry reads the target's checkout, so the queue prepares one and runs the entry there. Absent,
   * the entry gets no checkout and runs in an empty directory outside every repository, so an undeclared git or
   * file read fails loudly instead of answering the queue's own tree. Declare it only for an entry that reads the
   * merged tree; preparing a checkout costs seconds per dispatch.
   */
  tree?: boolean
}>

/** The triggers a workflow may name. Only `merged` exists until a second real one is needed (@cto 76b51267). */
export const WORKFLOW_TRIGGERS = ["merged"] as const

/**
 * One entry of `workflows:` (hh #42032, @cto e31b58f6 / 76b51267 / 7e1b8acc): a command Yrd runs on a merge, as its
 * own supervised child, outside every round. Our GitHub Actions, not a .github/workflows file. The run gets the
 * merge on stdin, is journaled as a workflow run, and is latest-wins per workflow: a newer merge replaces a pending
 * run and a running one finishes. Its exit decides what follows (fail closed): 0 done, 4 page and carry on, 5 hold
 * with a reason, anything else or the timeout page and hold.
 */
export type Workflow = Readonly<{
  name: string
  on: readonly (typeof WORKFLOW_TRIGGERS)[number][]
  run: string
  /** How long one run may take before it is killed, which pages and holds. Declared, never defaulted. */
  timeoutMs: number
}>

export type QueueHealthConfig = Readonly<{ stallAfterMs: number; declared: boolean }>

export type QueueConfig = Readonly<{
  /** The branch the queue merges on, at the remote holding it; `origin#main` unless declared. */
  target: Target
  /** Ref deletion is halted; the only accepted retention policy is never. */
  archiveAfter: "never"
  /** Maximum number of queued changes one automatic round can judge. */
  train?: number
  /**
   * The compose revert detector's switch (27363, @cto 32105469). `refuse` is
   * the ONE accepted word: a signature hit or an incomplete/ambiguous proof
   * sticks the named change before CAS. ABSENT is `observe` — a durable warning,
   * never a stuck change.
   */
  revertGuard: "observe" | "refuse"
  /**
   * The physical queue root the declaration requires (28481). `tilde` is the ONE
   * accepted word: the queue's environments must sit under the post-27065 root whose
   * address boundary is a literal `~`. The key is a capability gate for STRICT readers:
   * one that does not know it predates the cutover and refuses the declaration instead
   * of writing the legacy `%23` root its own `queueRoot()` still produces — which is
   * the confirmed writer, `/hh/dev-wt10` (`c1c8b3cfbd`, strict). It does NOT catch a
   * main-lineage reader newer than the 27187 tolerance commit `cd0bcbdacb` but still
   * pre-cutover: that one tolerates the key out loud (warns, ignores) and keeps
   * writing `%23`; layers 2 (`@in` refuses a stale pin) and 3 (the service pages on a
   * retired-root write) carry that population. ABSENT asks for nothing.
   */
  queueRoot?: "tilde"
  /** Whole-branch Bun.Glob patterns that suppress unsubmitted drafts. */
  ignore: readonly string[]
  /**
   * Target-owned retention policy (hh 34952, @cto 72645433). `holds` is an opaque argv the queue's round sweep and
   * `yrd logs prune` run once per destructive pass, before anything is removed or compressed: it answers which
   * candidates the target still holds. Absent, retention behaves as it always has; declared, a failure to judge
   * keeps the whole pass.
   */
  retention?: Readonly<{ holds: readonly string[] }>
  /**
   * hh#39162: what every `yrd env open` environment leaves out of its checkout. The same literal repository-relative
   * directories a check's `omitCheckoutDirectories` takes; `yrd env open --full` keeps them for work that reads them.
   */
  environments?: Readonly<{ omitCheckoutDirectories: readonly string[] }>
  /**
   * Ignored outputs an automatic environment close may drop, in git super's IgnoredAllowlist form (the
   * census's "derivable": dirs and paths from the checkout root, suffixes, and segments: a directory name at any
   * depth). Absent, any ignored path keeps the environment, as before.
   */
  derivable?: Readonly<{
    dirs?: readonly string[]
    paths?: readonly string[]
    suffixes?: readonly string[]
    segments?: readonly string[]
  }>
  /** Target-owned pre-submit policy command. Exit 1 refuses; failures to judge warn. */
  admission?: Readonly<{ run: string; timeoutMs: number }>
  /**
   * The `checks:` entries `yrd submit` runs on the submitted head in the submitter's own clean checkout, before the
   * change opens: names only, answered by the checks this declaration lists. The queue-side check stays — this is an
   * early copy of it, never a replacement. Absent, submit runs no check, as it always has.
   */
  preSubmit?: readonly string[]
  /** Root-relative Bun glob patterns protected by a review at publication. */
  publicationReviewPaths?: readonly string[]
  /** Root-relative Bun glob patterns that need the same review but may land in a batch. */
  verdictPaths?: readonly string[]
  /** Host authentication command read from the installed landing's committed declaration. */
  githubCredentialHelper?: readonly string[]
  /**
   * `verdict-seat:` the one seat whose verified GO also approves a verdict-gated publication (@cto d22c6eab), read
   * like every key from the target's main tip, so a head cannot name its own approver. @cto stays the fallback and
   * a NO-GO from either seat blocks. Absent, @cto alone.
   */
  verdictSeat?: string
  /** `pass-required: true`: `yrd submit` refuses a head without `--pass`, a colleague PASS verdict naming that exact head. */
  passRequired?: boolean
  checks: readonly CheckSpec[]
  /** One shell command run in every fresh worktree the queue makes, before any check runs in it. */
  setup?: string
  /**
   * `dev-env: nix`: setup and every check run inside one cached Nix dev environment (dev-env.ts). The parsed
   * `setup` and check `run` lines are already wrapped; this field only says that they are.
   */
  devEnv?: DevEnv
  /**
   * One shell command the queue's compose runs in the merged worktree, after the gitlinks are settled and before
   * anything is verified, to regenerate files whose inputs are the merged gitlinks (see derive.ts). Only the queue
   * runs it: a submit-side compose has no final inputs.
   */
  derive?: string
  /**
   * The root files a derive may regenerate, repo-relative (hh #38155, @cto e134ae02/dcf4a12e: "exactly one named
   * path, declared by the target"). A derive that changes any other root path still stops the compose by name.
   * Declared as its own key rather than nested under `derive:` because an older reader must warn-and-ignore it
   * instead of refusing every submit: the string `derive:` stays exactly what every earlier reader parses.
   */
  deriveRootPaths?: readonly string[]
  /** One shell command run before closing a retained environment. */
  teardown?: string
  /** What the queue notifies, per ending; empty when the declaration names none. */
  notify: readonly Notifier[]
  /** hh #42032: the commands the queue runs on a merge, outside every round; absent when the declaration names none. */
  workflows?: readonly Workflow[]
  /**
   * The identity the queue's OWN work writes km events under (hh #39506). Absent, the queue writes as whatever git
   * author its launcher gave it — under ahpd's process-compose that is the supervising unit, so every merged event
   * read "who wrote this" as the supervisor. Declared, the queue's own event children carry this name, with the
   * habitat domain of the launcher's email kept.
   */
  eventActor?: string
  /**
   * How the service judges its own line (25669). `stallAfter` is how long waiting
   * changes may go without one being judged before health reads STALLED; the
   * default applies when the declaration names none, and `declared` says which
   * one a page is quoting.
   */
  health: QueueHealthConfig
  /** The blob the declaration was read from, recorded on every checked record. */
  blob: string
}>

/**
 * Read the declaration at one commit, or undefined when the commit has no
 * `.yrd.yml` (an honest absence, read as git's exit 1). Any other failure
 * throws with the path that is wrong.
 */
export class InvalidQueueConfig extends Error {
  override readonly name = "InvalidQueueConfig"
}

/** An undeclared key, distinguished from malformed values so the queue can name the parser upgrade order. */
export class UnknownConfigKey extends Error {
  override readonly name = "UnknownConfigKey"
}

/**
 * How a read treats a TOP-level key this parser does not know (27187). A read that
 * will RUN the declaration — the queue's round, `check`, `merge` — refuses it, because
 * running a declaration it cannot read in full is the silent error. A read that only
 * submits against the target or lists it hands the key names to `newerKeys` and reads
 * the rest: the target commit is the authority on its own declaration, and the parser
 * that must know every key is the one in the queue, not the one in the submitter's
 * environment (27176 added `derive:` on 2026-10-02 and every older environment's
 * `yrd submit` refused `unknown key derive` until this). A RETIRED key refuses in
 * every read; so does an unknown field inside `checks:` or any nested block.
 */
export type ReadConfigOptions = Readonly<{
  newerKeys?: (keys: readonly string[]) => void
  /**
   * How an ADDRESSING read treats a `notify:` event this Yrd does not know (28619). Such a
   * read hands the unknown (entry, event) pairs here and keeps reading: the entry still fires
   * for the events it DOES know, and an entry whose events are ALL unknown is skipped. Absent,
   * an unknown event refuses, because a read that RUNS the declaration must understand every
   * event it might fire. A malformed `on:` refuses either way.
   */
  unknownNotifyEvents?: (unknown: readonly Readonly<{ entry: string; event: string }>[]) => void
  /**
   * Hears each HISTORICAL key the declaration still carries, as the sentence that cures it. A reader of the
   * declaration in force passes it and says the sentence out loud; a reader of a past declaration need not.
   */
  historicalKeys?: (cures: readonly string[]) => void
}>

export async function readConfig(
  git: Git,
  commit: string,
  target: Target,
  options: ReadConfigOptions = {},
): Promise<QueueConfig | undefined> {
  const blob = await refAt(git, `${commit}:.yrd.yml`, "blob")
  if (blob === undefined) return undefined
  const text = await git(["show", `${commit}:.yrd.yml`])
  try {
    return parseConfig(text, { at: commit, blob, target, ...options })
  } catch (error) {
    throw new InvalidQueueConfig(error instanceof Error ? error.message : String(error), { cause: error })
  }
}

/** Parse the declaration's text with its captured source and caller-owned queue identity. */
export function parseConfig(
  text: string,
  {
    at,
    blob,
    target,
    newerKeys,
    unknownNotifyEvents,
    historicalKeys,
  }: Readonly<{ at: string; blob: string; target: Target }> & ReadConfigOptions,
): QueueConfig {
  let raw: unknown
  try {
    raw = Bun.YAML.parse(text)
  } catch (error) {
    throw new Error(`.yrd.yml at ${at} does not parse: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(raw)) throw new Error(`.yrd.yml at ${at.slice(0, 12)} is not a mapping`)
  const historical = Object.keys(raw).filter((key) => key in HISTORICAL)
  if (historical.length > 0) historicalKeys?.(historical.map((key) => HISTORICAL[key] as string))
  const current =
    historical.length === 0 ? raw : Object.fromEntries(Object.entries(raw).filter(([key]) => !(key in HISTORICAL)))
  const declared = newerKeys === undefined ? strictTop(current) : withoutNewerKeys(current, newerKeys)
  const notify = readNotify(declared.notify, unknownNotifyEvents)
  const setup = optionalString(declared, "setup")
  const derive = optionalString(declared, "derive")
  const deriveRootPaths = readDeriveRootPaths(declared["derive-root-paths"])
  const teardown = optionalString(declared, "teardown")
  const admission = readAdmission(declared.admission)
  const publicationReviewPaths = readReviewPaths("publication-review-paths", declared["publication-review-paths"])
  const verdictPaths = readReviewPaths("verdict-paths", declared["verdict-paths"])
  const githubCredentialHelper = readGithubCredentialHelper(declared["github-credential-helper"])
  const verdictSeat = readVerdictSeat(declared["verdict-seat"])
  const passRequired = readPassRequired(declared["pass-required"])
  const retention = readRetention(declared.retention)
  const environments = readEnvironments(declared.environments)
  const derivable = readDerivable(declared.derivable)
  const queueRoot = readQueueRoot(declared["queue-root"])
  const eventActor = readEventActor(declared["event-actor"])
  // queue-30s phase 0(c), @cto 13ab61c1: wrapped here, once, so every runner of these lines gets one cached env.
  const devEnv = readDevEnv(declared["dev-env"])
  const inDevEnv = (run: string): string => (devEnv === "nix" ? inNixDevEnv(run) : run)
  // One read of `checks:`, so `pre-submit:` can only name entries this declaration actually declares, and the
  // dev-env wrapping below happens once for both moments (the submit-time run gets the same wrapped line).
  const checks = readChecks(declared.checks).map((check) =>
    devEnv === undefined || check.run.trim() === "true" ? check : { ...check, run: inDevEnv(check.run) },
  )
  const preSubmit = readPreSubmit(declared["pre-submit"], checks)
  return {
    archiveAfter: readArchiveAfter(declared["archive-after"]),
    revertGuard: readRevertGuard(declared["revert-guard"]),
    ...(queueRoot === undefined ? {} : { queueRoot }),
    ...(eventActor === undefined ? {} : { eventActor }),
    blob,
    // A check declared `run: "true"` is the declared-off form, so it stays bare: matched trimmed, as check.ts's
    // widest reader of it matches, so no spelling of it is wrapped into a line that reader no longer knows.
    checks,
    ...(devEnv === undefined ? {} : { devEnv }),
    health: readHealth(declared.health),
    ignore: readIgnore(declared.ignore),
    ...(admission === undefined ? {} : { admission }),
    ...(preSubmit === undefined ? {} : { preSubmit }),
    ...(publicationReviewPaths === undefined ? {} : { publicationReviewPaths }),
    ...(verdictPaths === undefined ? {} : { verdictPaths }),
    ...(githubCredentialHelper === undefined ? {} : { githubCredentialHelper }),
    ...(verdictSeat === undefined ? {} : { verdictSeat }),
    ...(passRequired === undefined ? {} : { passRequired }),
    ...(retention === undefined ? {} : { retention }),
    ...(environments === undefined ? {} : { environments }),
    ...(derivable === undefined ? {} : { derivable }),
    notify,
    ...(declared.workflows === undefined ? {} : { workflows: readWorkflows(declared.workflows) }),
    setup: setup === undefined ? undefined : inDevEnv(setup),
    ...(derive === undefined ? {} : { derive }),
    ...(deriveRootPaths === undefined ? {} : { deriveRootPaths }),
    teardown,
    target,
    train: readTrainWidth(declared.train),
  }
}

/** One Tribe seat name ("@cto/hightea"); a list, an empty string or a name without its @ is refused by name. */
function readVerdictSeat(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !/^@[^\s\0@]+$/u.test(value)) {
    throw new Error(
      `.yrd.yml verdict-seat: expected one seat name such as "@cto/hightea", received ${JSON.stringify(value)}`,
    )
  }
  return value
}

function readPassRequired(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw new Error(`.yrd.yml pass-required: expected true or false, received ${JSON.stringify(value)}`)
  return value
}

function readTrainWidth(value: unknown): number {
  if (value === undefined) return 4
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value
  throw new Error(`.yrd.yml train: expected a positive integer, received ${JSON.stringify(value)}`)
}

function readArchiveAfter(value: unknown): "never" {
  if (value === undefined || value === "never") return "never"
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    throw new Error(
      `yrd-archive-after-disabled: .yrd.yml archive-after ${value} days: ref deletion is disabled; the only accepted value is never`,
    )
  }
  throw new Error(
    `yrd-archive-after-invalid: .yrd.yml archive-after: the only accepted value is never; received ${JSON.stringify(value)}`,
  )
}

/**
 * `revert-guard` (27363, @cto 32105469): the compose revert detector's one
 * public switch. `refuse` is the SINGLE accepted word and an absent key means
 * observe-only — the same single-value shape as `archive-after: never`, and the
 * value is never inferred from a bad one. A mapping, a boolean or any other
 * word refuses loud with the accepted value.
 */
function readRevertGuard(value: unknown): "observe" | "refuse" {
  if (value === undefined) return "observe"
  if (value === "refuse") return "refuse"
  throw new Error(
    `yrd-revert-guard-invalid: .yrd.yml revert-guard: the only accepted value is refuse; received ${JSON.stringify(value)}`,
  )
}

/**
 * `queue-root` (28481): the declaration's demand for the post-27065 physical root.
 * `tilde` is the ONE accepted word — a marker with a single meaning, the same shape
 * as `archive-after: never` — so a typo refuses by name rather than reading as "no
 * requirement". Its consumer is the capability gate itself: a STRICT reader that does
 * not know the key predates the tilde cutover and refuses, rather than silently writing
 * the legacy `%23` root. A pre-cutover reader at or after `cd0bcbdacb` tolerates an
 * unknown top-level key out loud (27187) and is NOT stopped by this key alone — see
 * layers 2 and 3 on 28481.
 */
function readQueueRoot(value: unknown): "tilde" | undefined {
  if (value === undefined) return undefined
  if (value === "tilde") return "tilde"
  throw new Error(
    `yrd-queue-root-invalid: .yrd.yml queue-root: the only accepted value is tilde; received ${JSON.stringify(value)}`,
  )
}

/**
 * `health: { stallAfter: <duration> }` (25669, @cto fa6f3457). Validated like
 * every other key: a malformed duration, or one under the round budget (a round
 * may run that long, so a smaller threshold pages on every long round), refuses
 * by name. Absent is the documented default, never a fallback from a bad value.
 */
function readHealth(value: unknown): QueueHealthConfig {
  if (value === undefined) return { declared: false, stallAfterMs: DEFAULT_STALL_AFTER_MS }
  if (!isRecord(value)) throw new Error("yrd-health-invalid: .yrd.yml health: must be a mapping with stallAfter")
  onlyKeys(value, ["stallAfter"], ".yrd.yml health")
  const raw = value.stallAfter
  if (raw === undefined) return { declared: false, stallAfterMs: DEFAULT_STALL_AFTER_MS }
  const ms = typeof raw === "string" ? parseDuration(raw) : undefined
  if (ms === undefined) {
    throw new Error(
      `yrd-health-stall-after-invalid: .yrd.yml health.stallAfter: ${JSON.stringify(raw)} is not a duration; write one such as 45m or 1h`,
    )
  }
  if (ms < STALL_AFTER_FLOOR_MS) {
    throw new Error(
      `yrd-health-stall-after-below-floor: .yrd.yml health.stallAfter ${String(raw)} is below the round budget of ` +
        `${String(STALL_AFTER_FLOOR_MS / 60_000)}m: a round may legitimately run that long, so this would page on every long round`,
    )
  }
  return { declared: true, stallAfterMs: ms }
}

function readIgnore(value: unknown): readonly string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new Error("yrd-ignore-pattern-invalid: .yrd.yml ignore: must be a list of Bun.Glob patterns")
  }
  return value.map((pattern, index) => {
    const where = `.yrd.yml ignore entry ${index}`
    if (typeof pattern !== "string") {
      throw new Error(`yrd-ignore-pattern-invalid: ${where}: pattern must be a string`)
    }
    if (pattern.length === 0) throw new Error(`yrd-ignore-pattern-invalid: ${where}: pattern is empty`)
    if (pattern.includes("\0")) throw new Error(`yrd-ignore-pattern-invalid: ${where}: pattern contains NUL`)
    if (pattern.startsWith("!")) throw new Error(`yrd-ignore-pattern-invalid: ${where}: pattern starts with !`)
    if (pattern.startsWith("/")) throw new Error(`yrd-ignore-pattern-invalid: ${where}: pattern starts with / `)
    try {
      new Bun.Glob(pattern)
    } catch (cause) {
      throw new Error(`yrd-ignore-pattern-invalid: ${where}: invalid Bun.Glob pattern ${JSON.stringify(pattern)}`, {
        cause,
      })
    }
    return pattern
  })
}

/**
 * A named list of commands: `- name: {run, on, …}`, the one shape `checks:` and
 * `notify:` share. Both are "these commands, each for these occasions", so both
 * are written and read the same way — a reader who has learned one has learned
 * the other, and neither can drift from the other's grammar.
 *
 * `on:` is a single value or a list, held to `phases`; absent, the caller says
 * what that means. `run:` is required. `extra` names the keys this list allows
 * beyond `run` and `on`; anything else is refused with the list of what is read.
 */
function namedCommands(
  value: unknown,
  key: string,
  phases: readonly string[],
  extra: readonly string[],
  onUnknownPhases?: (where: string, name: string, unknown: readonly string[]) => readonly string[],
): readonly Readonly<{ name: string; run: string; on?: readonly string[]; body: Record<string, unknown> }>[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new Error(`.yrd.yml ${key}: must be a list of "- <name>: {run: <command>}" entries`)
  }
  const entries: Array<Readonly<{ name: string; run: string; on?: readonly string[]; body: Record<string, unknown> }>> =
    []
  value.forEach((item, index) => {
    const where = `.yrd.yml ${key}[${index}]`
    if (!isRecord(item) || Object.keys(item).length !== 1) {
      throw new Error(`${where}: must be one mapping of the entry's name to its declaration`)
    }
    const name = Object.keys(item)[0] ?? ""
    const body = item[name]
    if (!isRecord(body) || typeof body.run !== "string" || body.run === "") {
      throw new Error(`${where} ${name}: needs run: <command>`)
    }
    onlyKeys(body, ["run", "on", ...extra], `${where} ${name}`)
    const on = body.on
    if (on === undefined) {
      entries.push({ body, name, run: body.run })
      return
    }
    // A single value or a list, but every value a string: `on: 12` or a mapping is malformed and
    // refuses by name, never coerced into an event an older reader might then tolerate (28619).
    const raw = Array.isArray(on) ? on : [on]
    if (raw.some((phase) => typeof phase !== "string")) {
      throw new Error(`${where} ${name}: on: must be ${phases.join(" or ")}`)
    }
    const listed = raw as readonly string[]
    const known = listed.filter((phase) => phases.includes(phase))
    const unknown = listed.filter((phase) => !phases.includes(phase))
    if (unknown.length === 0) {
      entries.push({ body, name, on: listed, run: body.run })
      return
    }
    if (onUnknownPhases === undefined) throw new Error(`${where} ${name}: on: must be ${phases.join(" or ")}`)
    const kept = [...known, ...onUnknownPhases(where, name, unknown)]
    // An entry whose events are ALL unknown never fires; skip it rather than keep a notifier that
    // can never hear anything. An explicit `on: []` is not this case and is kept as declared.
    if (listed.length > 0 && kept.length === 0) return
    entries.push({ body, name, on: kept, run: body.run })
  })
  return entries
}

/**
 * `notify:`, a named list of commands (above), each for the endings it names.
 * An entry with no `on:` wants every ending. The name is the declaration's own
 * and the queue reads nothing into it; the records carry it as `To:`.
 */
function readNotify(value: unknown, unknownEvents?: ReadConfigOptions["unknownNotifyEvents"]): readonly Notifier[] {
  const heard: Array<Readonly<{ entry: string; event: string }>> = []
  const entries = namedCommands(
    value,
    "notify",
    ENDINGS,
    ["outbox", "tree"],
    unknownEvents === undefined
      ? undefined
      : (_where, name, unknown) => {
          for (const event of unknown) heard.push({ entry: name, event })
          return []
        },
  )
  if (heard.length > 0) unknownEvents?.([...heard])
  return entries.map((entry) => {
    const on = (entry.on ?? DEFAULT_ENDINGS) as readonly Ending[]
    const outbox = entry.body.outbox
    const where = `.yrd.yml notify ${entry.name}`
    if (entry.body.tree !== undefined && typeof entry.body.tree !== "boolean") {
      throw new Error(`${where}: tree: must be true or false`)
    }
    const tree = entry.body.tree === true ? { tree: true as const } : {}
    // hh #40243: the directory and the event come together or not at all, so an
    // entry can neither wait on an outbox nobody reads nor hear an event with no
    // directory to deliver from.
    if (outbox === undefined) {
      if (on.includes("outbox")) throw new Error(`${where}: on: outbox needs outbox: <absolute directory>`)
      return { name: entry.name, on, run: entry.run, ...tree }
    }
    if (typeof outbox !== "string" || !isAbsolute(outbox)) {
      throw new Error(`${where}: outbox: must be an absolute directory`)
    }
    if (!on.includes("outbox")) throw new Error(`${where}: outbox: is declared only with outbox in on:`)
    return { name: entry.name, on, run: entry.run, outbox, ...tree }
  })
}

/**
 * A workflow's name is a file name: its pending merge, running record and hold live at
 * `<workdir>/workflows/<name>.json` (hh #42032, @cto cd5f9efe). So it is a slug, never a path: a `/` or `..` in it
 * would read and write a .json outside that directory, from `.yrd.yml` or from `yrd workflow clear-hold <name>`.
 */
export const WORKFLOW_NAME = /^[a-z0-9][a-z0-9-]*$/

/** Refuse a workflow name that is not a slug, naming it and where it came from. */
export function assertWorkflowName(name: string, where: string): void {
  if (WORKFLOW_NAME.test(name)) return
  throw new Error(
    `${where}: workflow name ${JSON.stringify(name)} is not a slug; a workflow name is lowercase letters, digits and ` +
      `dashes, starting with a letter or digit (${WORKFLOW_NAME.source}), because it names <workdir>/workflows/<name>.json`,
  )
}

/**
 * `workflows:` (hh #42032), the same named list as `notify:`. `on:` and `timeout:` are both required: a workflow
 * that names no trigger never runs, and one with no bound is the 60 s kill this replaces in another form.
 */
function readWorkflows(value: unknown): readonly Workflow[] {
  const seen = new Set<string>()
  return namedCommands(value, "workflows", WORKFLOW_TRIGGERS, ["timeout"]).map((entry) => {
    const where = `.yrd.yml workflows ${entry.name}`
    assertWorkflowName(entry.name, ".yrd.yml workflows")
    // A workflow keeps its pending merge, hold and journal under its name, so two entries of one name would share them.
    if (seen.has(entry.name)) throw new Error(`${where}: is declared twice; each workflow needs its own name`)
    seen.add(entry.name)
    if (entry.on === undefined || entry.on.length === 0) {
      throw new Error(`${where}: needs on: ${WORKFLOW_TRIGGERS.join(" or ")}`)
    }
    const raw = entry.body.timeout
    const timeoutMs = typeof raw === "string" ? parseDuration(raw) : undefined
    if (timeoutMs === undefined || timeoutMs <= 0) {
      throw new Error(
        `${where}: timeout: ${raw === undefined ? "is required" : `${JSON.stringify(raw)} is not a duration`}; ` +
          "write one such as 30m or 1h",
      )
    }
    return {
      name: entry.name,
      on: entry.on as readonly (typeof WORKFLOW_TRIGGERS)[number][],
      run: entry.run,
      timeoutMs,
    }
  })
}

/**
 * `checks:`, the same named list. `on:` names the phases, `submit`, `merge` or
 * both; absent means merge.
 */
function readChecks(value: unknown): readonly CheckSpec[] {
  return namedCommands(
    value,
    "checks",
    ["submit", "merge"],
    ["timeoutMs", "environmentPassthrough", "scripts", "programRoot", "long", "omitCheckoutDirectories"],
  ).map((entry, index) => {
    const { body, name } = entry
    const where = `.yrd.yml checks[${index}] ${name}`
    const scripts = body.scripts
    if (
      scripts !== undefined &&
      (!Array.isArray(scripts) || !scripts.every((path) => typeof path === "string" && path !== ""))
    ) {
      throw new Error(`${where}: scripts: must be a list of repository paths`)
    }
    const timeoutMs = body.timeoutMs
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || timeoutMs <= 0)) {
      throw new Error(`${where}: timeoutMs: must be a positive number`)
    }
    const passthrough = body.environmentPassthrough
    if (
      passthrough !== undefined &&
      (!Array.isArray(passthrough) || !passthrough.every((named) => typeof named === "string"))
    ) {
      throw new Error(`${where}: environmentPassthrough: must be a list of names`)
    }
    const programRoot = body.programRoot
    if (programRoot !== undefined && programRoot !== true) {
      throw new Error(`${where}: programRoot: must be true when present`)
    }
    const omitCheckoutDirectories = body.omitCheckoutDirectories
    if (
      omitCheckoutDirectories !== undefined &&
      (!Array.isArray(omitCheckoutDirectories) || !omitCheckoutDirectories.every(isLiteralCheckoutDirectory))
    ) {
      throw new Error(
        `${where}: omitCheckoutDirectories: must be a list of literal normalized repository-relative directories`,
      )
    }
    const long = body.long
    if (long !== undefined) {
      if (!isRecord(long)) {
        throw new Error(`${where}: long: must be a mapping of long-tier options`)
      }
      onlyKeys(long, ["timeoutMs"], `${where} long`)
      if (typeof long.timeoutMs !== "number" || long.timeoutMs <= 0) {
        throw new Error(`${where} long: timeoutMs: must be a positive number`)
      }
    }
    return {
      environmentPassthrough: passthrough as readonly string[] | undefined,
      ...(long === undefined ? {} : { long: { timeoutMs: long.timeoutMs as number } }),
      name,
      on: entry.on as readonly ("submit" | "merge")[] | undefined,
      ...(omitCheckoutDirectories === undefined ? {} : { omitCheckoutDirectories }),
      ...(programRoot === true ? { programRoot: true as const } : {}),
      run: entry.run,
      scripts: scripts as readonly string[] | undefined,
      timeoutMs,
    }
  })
}

function isLiteralCheckoutDirectory(path: unknown): path is string {
  return (
    typeof path === "string" &&
    !/[\u0000-\u001f\\*?[\]]/u.test(path) &&
    !/^[a-z]:/iu.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  )
}

// Ruling A6's set, plus environment setup/teardown: every key here has a
// consumer, and one nobody reads is still refused. A fresh worktree has
// submodules and nothing else, so the target says how to finish it once
// instead of every check prefixing its own `run:` with the same install.
const TOP_KEYS = [
  "admission",
  "pre-submit",
  "publication-review-paths",
  "verdict-paths",
  "verdict-seat",
  "pass-required",
  "archive-after",
  "checks",
  "derive",
  "derive-root-paths",
  "derivable",
  "dev-env",
  "environments",
  "event-actor",
  "github-credential-helper",
  "health",
  "ignore",
  "setup",
  "teardown",
  "notify",
  "queue-root",
  "retention",
  "revert-guard",
  "train",
  "workflows",
] as const

function readGithubCredentialHelper(value: unknown): QueueConfig["githubCredentialHelper"] {
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((part) => typeof part !== "string" || part === "" || /[\r\n\0]/u.test(part)) ||
    typeof value[0] !== "string" ||
    !isAbsolute(value[0])
  ) {
    throw new Error(
      ".yrd.yml github-credential-helper: must be a non-empty argv of single-line strings with an absolute executable; value withheld",
    )
  }
  return value as string[]
}

function readReviewPaths(
  key: "publication-review-paths" | "verdict-paths",
  value: unknown,
): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every(
      (path: unknown): path is string =>
        typeof path === "string" &&
        path !== "" &&
        path === path.trim() &&
        !path.startsWith("/") &&
        !path.startsWith("!") &&
        !path.includes("\\") &&
        !path.includes("\0") &&
        path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    )
  ) {
    throw new Error(`.yrd.yml ${key}: expected a non-empty list of root-relative glob patterns`)
  }
  return [...new Set(value)]
}

function readAdmission(value: unknown): QueueConfig["admission"] {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error(".yrd.yml admission: must be a mapping with run and timeoutMs")
  onlyKeys(value, ["run", "timeoutMs"], ".yrd.yml admission")
  if (typeof value.run !== "string" || value.run.trim() === "" || value.run !== value.run.trim()) {
    throw new Error(".yrd.yml admission.run: must be a non-empty command without surrounding whitespace")
  }
  if (!Number.isSafeInteger(value.timeoutMs) || (value.timeoutMs as number) < 1) {
    throw new Error(".yrd.yml admission.timeoutMs: must be a positive integer")
  }
  return { run: value.run, timeoutMs: value.timeoutMs as number }
}

/** `pre-submit:`'s names, each answered by a declared `checks:` entry and named once; a typo refuses here, by name. */
function readPreSubmit(value: unknown, checks: readonly CheckSpec[]): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) {
    throw new Error(".yrd.yml pre-submit: must be a list of checks: entry names")
  }
  const known = new Set(checks.map((check) => check.name))
  const named: string[] = []
  for (const [index, name] of value.entries()) {
    if (typeof name !== "string" || name === "" || name !== name.trim()) {
      throw new Error(`.yrd.yml pre-submit[${index}]: must be one checks: entry name without surrounding whitespace`)
    }
    if (!known.has(name)) {
      const listed =
        checks.length === 0 ? "this declaration lists no checks" : `this declaration lists ${[...known].join(", ")}`
      throw new Error(`.yrd.yml pre-submit[${index}]: ${JSON.stringify(name)} names no checks: entry; ${listed}`)
    }
    if (named.includes(name)) {
      throw new Error(`.yrd.yml pre-submit[${index}]: ${JSON.stringify(name)} is named twice; one check runs once`)
    }
    named.push(name)
  }
  return named
}

/**
 * `event-actor` (hh #39506): the name the queue's own km events are written under. One identity token — the same
 * characters git records as an author name — so a value that would need quoting, or that carries a second word,
 * refuses by name instead of reaching an event line.
 */
function readEventActor(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)) {
    throw new Error(
      `.yrd.yml event-actor: must be one identity name (a letter or digit, then letters, digits, dot, underscore or hyphen); received ${JSON.stringify(value)}`,
    )
  }
  return value
}

function readEnvironments(value: unknown): QueueConfig["environments"] {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error(".yrd.yml environments: must be a mapping with omitCheckoutDirectories")
  onlyKeys(value, ["omitCheckoutDirectories"], ".yrd.yml environments")
  const directories = value.omitCheckoutDirectories
  if (!Array.isArray(directories) || directories.length === 0 || !directories.every(isLiteralCheckoutDirectory)) {
    throw new Error(
      ".yrd.yml environments.omitCheckoutDirectories: must be a non-empty list of literal normalized repository-relative directories",
    )
  }
  return { omitCheckoutDirectories: [...new Set(directories as string[])].sort() }
}

const DERIVABLE_KEYS = ["dirs", "paths", "suffixes", "segments"] as const

function readDerivable(value: unknown): QueueConfig["derivable"] {
  if (value === undefined) return undefined
  const shape = ".yrd.yml derivable: must be a mapping of dirs, paths, suffixes or segments, each a non-empty list"
  if (!isRecord(value) || Object.keys(value).length === 0) throw new Error(shape)
  onlyKeys(value, DERIVABLE_KEYS, ".yrd.yml derivable")
  const derivable: Record<string, readonly string[]> = {}
  for (const key of DERIVABLE_KEYS) {
    const list = value[key]
    if (list === undefined) continue
    const valid =
      Array.isArray(list) &&
      list.length > 0 &&
      list.every((entry) =>
        key === "suffixes"
          ? typeof entry === "string" && entry !== ""
          : key === "segments"
            ? typeof entry === "string" && /^[^/\0]+$/u.test(entry) && entry !== "." && entry !== ".."
            : isLiteralCheckoutDirectory(entry),
      )
    if (!valid) throw new Error(`.yrd.yml derivable.${key}: ${key === "segments" ? "must be a non-empty list of single directory names" : key === "suffixes" ? "must be a non-empty list of non-empty strings" : "must be a non-empty list of literal normalized repository-relative paths"}`)
    derivable[key] = [...new Set(list as string[])].sort()
  }
  return derivable
}

function readRetention(value: unknown): QueueConfig["retention"] {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(".yrd.yml retention: must be a mapping with a holds argv")
  }
  const retention = value as Record<string, unknown>
  onlyKeys(retention, ["holds"], ".yrd.yml retention")
  const argv = retention.holds
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    argv.some((part) => typeof part !== "string" || part === "" || /[\r\n\0]/.test(part))
  ) {
    throw new Error(".yrd.yml retention.holds: must be a non-empty argv list of single-line strings")
  }
  return { holds: argv as string[] }
}

/**
 * A key the declaration used to read, and where its meaning went. A typo is
 * refused the same way, with the known keys listed; a RETIRED key is refused
 * with the one sentence that cures it, because "unknown key workdir" tells a
 * reader that the queue forgot how to write somewhere, not where to say it now.
 */
const RETIRED: Readonly<Record<string, string>> = {
  landing: "landing: was Gitomic's protected-branch declaration; an event queue declares its gates under checks:",
  owner: `the queue addresses nobody: a notify: entry decides who hears about an ending, in its own arguments (${NOTIFY_SHAPE})`,
  remote: "select the queue with --queue <branch> at origin or --queue <repo>#<queue>",
  scratch: "the queue workdir is `git config yrd.workdir` in the repository the command runs in, not a declaration key",
  workdir: "the queue workdir is `git config yrd.workdir` in the repository the command runs in, not a declaration key",
  target: "target: is not read; submit resolves the queue from --queue or the origin head",
}

/**
 * A key every declaration before its retirement carried, and where its meaning went. Unlike RETIRED it never
 * refuses: live paths read past declarations (a history's base in `declarationFor`, a checkout's own head in env
 * close and release capture, the queue's creation declaration in event-run), and those must keep reading. It is
 * not parsed and reaches no QueueConfig field; `historicalKeys` hears it, so the declaration in force says it out
 * loud. issuesProvider (29615) left with km's merge-close in #29630 (@cto 5a66fb46 Q1, b59e0e09: never RETIRED;
 * 19089cc0 accepted this list).
 *
 * When an entry goes: delete it once no live read path can reach a declaration older than the commit that removed
 * the key from the target. For issuesProvider that commit is hh-dev main 2b689e9d3bce (2026-11-25 09:03 PST, the
 * #29630 L1 merge that dropped it from /.yrd.yml); the parser stopped reading it in yrd 49e52a3bb. The paths that
 * would then REFUSE are env close and release capture (a checkout or environment whose head predates that commit)
 * and event-run's creation-declaration read (a queue created before it that has not yet recorded notify floors);
 * `declarationFor` only degrades to a note. No retention window bounds these: environments and checkouts live until
 * closed and queue history is never archived (archive-after: never), so the cutoff is a census, not a date: no open
 * environment or checkout whose head lacks 2b689e9d3bce, and every queue created before it holds notify floors.
 * For fixes-main-markers (retired in #43911 row 51, 4522f8c03d), this entry is transitional: delete it once no
 * consumer queue (currently Hightea's `.yrd.yml`) or live historical read path still declares `fixes-main-markers`.
 */
const HISTORICAL: Readonly<Record<string, string>> = {
  issuesProvider:
    "issuesProvider: retired in #29630 and ignored; delete this key. Yrd's post-merge closer closes issues from merge trailers through issues.yml at --project-root, and the issue display reads issues.yml's view",
  "fixes-main-markers":
    "fixes-main-markers: retired in #43911 (row 51) and ignored (transitional compat); delete this key. The fixes-main queue-order allowlist was removed",
}

/**
 * A `historicalKeys` listener that passes each cure to `write` once for its lifetime: the service re-reads the
 * declaration in force every round, and one process says each cure once.
 */
export function onceEachHistoricalKey(write: (cure: string) => void): (cures: readonly string[]) => void {
  const told = new Set<string>()
  return (cures) => {
    for (const cure of cures) {
      if (told.has(cure)) continue
      told.add(cure)
      write(cure)
    }
  }
}

function strictTop(raw: Record<string, unknown>): Record<string, unknown> {
  onlyKeys(raw, TOP_KEYS, ".yrd.yml")
  return raw
}

/** The mapping without the top-level keys this parser postdates, after the handler heard their names; a RETIRED key still refuses. */
function withoutNewerKeys(
  raw: Record<string, unknown>,
  newerKeys: (keys: readonly string[]) => void,
): Record<string, unknown> {
  const newer = Object.keys(raw).filter((key) => !(TOP_KEYS as readonly string[]).includes(key))
  if (newer.length === 0) return raw
  onlyKeys(
    Object.fromEntries(newer.filter((key) => key in RETIRED).map((key) => [key, raw[key]])),
    TOP_KEYS,
    ".yrd.yml",
  )
  newerKeys(newer)
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !newer.includes(key)))
}

/** A key the queue does not read is a typo or a retired mechanism; either is said out loud, never ignored. */
function onlyKeys(record: Record<string, unknown>, known: readonly string[], where: string): void {
  const unknown = Object.keys(record).filter((key) => !known.includes(key))
  if (unknown.length === 0) return
  const retired = unknown.map((key) => RETIRED[key]).filter((cure): cure is string => cure !== undefined)
  const message =
    `${where}: unknown key ${unknown.join(", ")} (known: ${known.join(", ")})` +
    (retired.length === 0 ? "" : `; ${retired.join("; ")}`)
  throw retired.length === 0 ? new UnknownConfigKey(message) : new Error(message)
}

/**
 * The root files a derive may regenerate (hh #38155). Each is a repo-relative path inside the repository: no leading
 * slash, no parent segment, no glob, no newline. Empty is refused rather than read as "nothing declared", so a
 * mistyped key cannot silently re-create the refusal it was meant to lift.
 */
function readDeriveRootPaths(value: unknown): QueueConfig["deriveRootPaths"] {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(".yrd.yml derive-root-paths: must be a non-empty list of repo-relative paths")
  }
  return value.map((entry) => {
    if (
      typeof entry !== "string" ||
      entry === "" ||
      entry.startsWith("/") ||
      /[\\*?[\]\0\r\n]/u.test(entry) ||
      entry.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new Error(`.yrd.yml derive-root-paths: ${String(entry)} is not a repo-relative file path`)
    }
    return entry
  })
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== "string" || value === "") throw new Error(`.yrd.yml ${key}: must be a non-empty string`)
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
