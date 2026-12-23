/**
 * What a command may write to, and what it may exit with.
 *
 * Both are small on purpose. The old wrapper's `types.ts` carried the app,
 * its services and every projection the status views needed — a file that
 * top-level-imported `@yrd/queue`, `@yrd/persistence`, `@yrd/contest` and
 * `@yrd/job`, so the new core's own command file could not compile without
 * all four packages present. Nothing here imports a package the queue does
 * not run on.
 */

/** A containing operation's shared work allowance, independent of the close command's policy. */
export type CloseExecutionBudget = Readonly<{ signal: AbortSignal; remainingMs(): number }>

/**
 * Every code a Yrd command may exit with (plan § Commands): 0 pass, 1 fail,
 * 2 stuck. A gitlink that moved under `queue up` is a 0 like any other intended
 * ending: Hab relaunches the runner after allowlisted exits 0 and 1, while exit
 * 2 and every signal stay terminal. Relaunching onto the new gitlink is the cure,
 * not the fault. The incumbent resident's lifecycle codes (3, 10 to 18) went
 * with it at M6.
 *
 * 3 came back in 2026-09 for ONE command: `queue health`, the declared
 * supervisor probe, whose ladder is the supervisor's and not the queue's —
 * `healthy 0`, `absent 1`, `unhealthy 2`, `unknown 3`. It is not a fourth queue
 * outcome and no queue command returns it. A probe that printed `unknown` and
 * exited 2 would be making two claims that disagree, which is the defect this
 * whole bead is about, one layer down.
 *
 * 4 is a QUEUE-DELEGATED verb's accepted-not-done: its intent was filed as a
 * request for the queue's own round (today: checkout release delegation,
 * 29772). It is not 0 because nothing was carried out here; it is not 2 because
 * nothing was refused. `yrd env close` is NOT in this class since 31807: a
 * close this caller cannot certify is exit 0 with `{ queued: true, closed:
 * false }`, because the queue's round is the certifying authority (@cto
 * a12b2c1a).
 */
export type YrdCliExitCode = 0 | 1 | 2 | 3 | 4

export type LocalBranchProtectionResult = Readonly<{
  protections: readonly string[]
  evidence: readonly Readonly<{ kind: "malformed-lease"; path: string; reason: string }>[]
  /** A landed tip (0 unique commits by ancestry in origin/main) whose recorded binding is free text no bead
   * matches: issue-scoped holds were unreadable, so the drop proceeded on the branch-drop authority alone.
   * Present only when that exception was taken; the report carries it loudly (@cto c95d0a0d). An explicit
   * reviewed `--discard` whose --issue equals that free-text binding exactly takes the same exception
   * on an unlanded tip. */
  bindingUnresolved?: string
}>

export type YrdCliIO = {
  stdout(text: string): void
  stderr(text: string): void
  /** Safe queue-store auth diagnostics; the host routes these to its existing health rail. */
  reportGitAuthCure?: (event: import("@yrd/queue-core").GitAuthCure) => void
  /** In-process only (hh 41009, @cto fe104d14): the directory Yrd ships from, which names the installed service
   * repository whose `yrd.workdir` local intake and the runner must match. Unset, it is this module's own location.
   * No flag, environment variable or config key reaches it, so a shell caller can never select another service. */
  ownLocation?: string
  /** The directory the command stands in. The declaration found there, or at
   * the nearest directory above it in the same repository, is the repository:
   * no command takes a repository operand and none resolves an alias. */
  cwd: string
  /** Resolve explicitly supplied current-delivery scope against the issues present in the archive. */
  resolveCurrentDeliveryScope?: (
    scopeFile: string,
    archivedIssueIds: ReadonlySet<string>,
  ) => Promise<ReadonlySet<string>>
  /** hh #42849: the directory the person stood in when a host wrapper ran Yrd in `cwd` instead (hh's @in place). Read
   * only to name a mismatch: a local drop whose branch is absent in the checkout it read, but present here, fails and
   * names `--repo` rather than answering "already gone". Never selects a repository. */
  callerCwd?: string
  /** Render Yrd argv in an absolute repository cwd as a POSIX shell command.
   * Pure display only: hosts preserve their entrypoint and authority readers.
   * Absent, the CLI prints standalone Yrd with an explicit cwd. */
  formatYrdCommand?: (argv: readonly string[], cwd: string) => string
  /** Human output may carry colour. Tests and pipes say no. */
  color?: boolean
  /** The terminal's width in cells, for the pages that lay out to it; absent, they assume 120. */
  columns?: number
  /** The terminal's height in lines: a watch draws no more than fits. Absent for a pipe or a file. */
  rows?: number
  /** Without a target, read current external uses once per cleanup round.
   * With a canonical absolute target, read every current host use overlapping it, including owner leases.
   * Paths are absolute and reasons are opaque text. An unavailable reader preserves automatic
   * candidates. Ordinary cleanup permits an absent reader; explicit retained-checkout release requires it. */
  liveEnvironmentUse?: (
    targetPath?: string,
    budget?: CloseExecutionBudget,
  ) => Promise<readonly Readonly<{ path: string; reason: string }>[]>
  /** Read the host review authority for an exact submitted head, only on matching publication paths. */
  readPublicationVerdict?: import("@yrd/queue-core").QueueRunOptions["readPublicationVerdict"]
  /** hh #45105: the newest verified verdict per reviewer for a head, read on paths that carry no receipt. */
  readLatestVerdict?: import("@yrd/queue-core").QueueRunOptions["readLatestVerdict"]
  /** A colleague's PASS for exactly this head, from a seat other than its author; asked when the queue declares pass-required. */
  readPassVerdict?: (
    receipt: string,
    head: string,
    author: string,
  ) => Promise<{ kind: "pass"; sender: string } | { kind: "refuse"; reason: string }>
  /** The host's existing staged-removal executor, called after an admitted retention pass. */
  recoverStagedWorktrees?: (
    input: Readonly<{
      runs: readonly string[]
      repositories: readonly string[]
      nowMs: number
      quiescenceMs: number
      permit: (staged: string, original: string) => Promise<boolean>
      report: (line: string) => void
      /** Hold the queue's existing notification lock just around one recovery RPC. */
      withNotifier: <T>(notify: () => Promise<T>) => Promise<T>
      signal?: AbortSignal
    }>,
  ) => Promise<void>
  /** Fresh host holds, leases and live/dirty work associated with this exact local branch.
   * Rejections preserve the branch. null explicitly selects a standalone repository with no host holds.
   * Explicit retained-checkout release requires the callback and records its non-blocking evidence.
   * `discard` is present only on an explicit reviewed `drop --discard` (origin, or a queue-backed root's local
   * drop) and carries its supplied --issue,
   * so a host may tell an exact-binding discard from a bare drop; Yrd still checks the exact-tip binding itself.
   * `rebind` is present only when the recorded binding names no bead and an explicit --issue named a present one
   * (38941): the host reads that issue's holds instead of refusing, and the caller records the rebinding.
   */
  localBranchProtections:
    | ((
        input: Readonly<{
          repo: string
          branch: string
          tip: string
          issue?: string
          retainedCheckout?: string
          discard?: Readonly<{ issue?: string }>
          rebind?: Readonly<{ issue: string }>
        }>,
        budget?: CloseExecutionBudget,
      ) => Promise<LocalBranchProtectionResult>)
    | null
  /**
   * Git common directories (matched by real path) whose ref-delete spool an updater actually drains (hh#43896 2c,
   * @cto a43b5c73). A sandboxed `yrd drop --local` holds the tip under dropped/ and queues the delete ONLY when the
   * repository's real commonDirectory is listed here; standalone clones, components and callers that omit this keep
   * the loud packed-refs.lock failure instead of promising an updater that does not read that store.
   */
  refDeleteDrainStores?: readonly string[]
}
