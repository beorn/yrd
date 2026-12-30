import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs"
import { createHash } from "node:crypto"
import { readCommitSubmodules } from "git-super/commit-graph"
import { resolveSubmoduleOrigin } from "git-super/submodule-origin"
import { shellQuote } from "git-super/shell-command"
import type { RefDeleteEnvLink } from "git-super/ref-delete-requests"
import { createGitWorktreeStore, worktreeOperationBranch } from "git-super/worktree"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { inspectCheckoutGitMetadata, verifyRetainedCopy } from "git-super"
import type { GitWorktreeStore } from "git-super/worktree"
import {
  collectMovedGitlinks,
  drop,
  changesRef,
  normalizedRemote,
  enumerateChangeSegments,
  queueRef,
  seamProcess,
  createEventStore,
  runnerFor,
  createLocalEventStore,
  gitIn,
  isAncestor,
  droppedRefRefusal,
  localCustodyRef,
  issueBindingsOf,
  issueOf,
  keptLinkAdmits,
  listRefs,
  openLog,
  onlyBoundTo,
  patchEquivalentOffTarget,
  readRunLog,
  readBranchHistory,
  readEventQueue,
  readEventQueueWithChanges,
  initial,
  evolve,
  isOpen,
  readConfig,
  resolveGitSelection,
  readRemoteCommit,
  readRemoteCommits,
  refAt,
  registeredWorktrees,
  retireLocalBranch,
  retireOriginBranch,
  publicText,
  remoteHead,
  remoteUrl,
  yrdQueueRunnerDeclarations,
  type AdvancedDrop,
  type Git,
  type GitSelection,
  type LocalBranchRetirement,
  type LocalBranchRetirementResult,
  type LogRecord,
  type EventChange,
  type QueueLocation,
  type QueueConfig,
  type SameIssue,
} from "@yrd/queue-core"
import { environmentProvenance } from "./env-cleanup-provenance.ts"
import { readEnvOpenRecord } from "./env-open-record.ts"
import { samenessDetail } from "./issue-sameness.ts"
import { gitTransportEnvironment, type Process } from "@yrd/process"
import type { CloseExecutionBudget, LocalBranchProtectionResult, YrdCliIO } from "./types.ts"
import { originHead, retainedComponentStoreHere } from "./queue-location.ts"
import { workdirOf } from "./workdir.ts"
import {
  admitEnvironmentClose,
  censusReaderLine,
  closeWorkRemaining,
  validateLiveEnvironmentUses,
} from "./env-close-holders.ts"
import { formatYrdCommand } from "./command-format.ts"
import { ENV_CLOSE_PREDICATE, requesterOf, writeReleaseRequest } from "./env-close-requests.ts"

/** Ordinary cleanup permits an explicitly standalone host; missing wiring is not that declaration. */
export async function readBranchProtections(
  io: YrdCliIO,
  input: Parameters<NonNullable<YrdCliIO["localBranchProtections"]>>[0],
  budget?: CloseExecutionBudget,
): Promise<LocalBranchProtectionResult> {
  if (budget !== undefined) closeWorkRemaining(budget)
  if (io.localBranchProtections === null) return { protections: [], evidence: [] }
  if (io.localBranchProtections === undefined) {
    throw new Error("localBranchProtections authority reader is missing; standalone callers must explicitly pass null")
  }
  // A host launcher answers from the checkout it ships in while Yrd runs from the landed root, so a launcher from an
  // older checkout can return an older answer: before { protections, evidence } it was the bare array of holds (30693).
  const result: unknown = await (budget === undefined
    ? io.localBranchProtections(input)
    : io.localBranchProtections(input, budget))
  if (
    typeof result !== "object" ||
    result === null ||
    !Array.isArray((result as { protections?: unknown }).protections) ||
    !Array.isArray((result as { evidence?: unknown }).evidence)
  ) {
    const shape = Array.isArray(result) ? "an array" : result === null ? "null" : typeof result
    throw new Error(
      `localBranchProtections returned ${shape}, not { protections, evidence }: the host that wired it is older than ` +
        "this Yrd (a launcher from an older checkout); run yrd from a current checkout",
    )
  }
  return result as LocalBranchProtectionResult
}

/**
 * Each materialized component of `repo` at HEAD whose own checkout holds refs/heads/<branch>, with its oid (30277).
 * Yrd resolves its repository from the cwd (30527) and `@in --` moves the cwd to the worktree root, so a component
 * branch named from there reads as absent in the superproject. Local reads only; a component without a checkout is
 * skipped, and only first-level components are read (not a component's own components).
 */
export async function componentsHoldingBranch(
  repo: string,
  git: Git,
  selection: GitSelection,
  env: NodeJS.ProcessEnv | undefined,
  branch: string,
): Promise<readonly Readonly<{ path: string; oid: string }>[]> {
  const head = (await git(["rev-parse", "HEAD"])).trim()
  const held: { path: string; oid: string }[] = []
  for (const child of await readCommitSubmodules(seamProcess(git, repo), repo, head)) {
    const checkout = join(repo, child.path)
    if (pathMissing(join(checkout, ".git"))) continue
    const childGit = gitIn(checkout, undefined, selection, { env })
    // The pattern also matches refs/heads/<branch>/<more>, so only the exact refname counts.
    for (const line of (
      await childGit(["for-each-ref", "--format=%(objectname) %(refname)", `refs/heads/${branch}`])
    ).split("\n")) {
      const [oid, name] = line.split(" ")
      if (name === `refs/heads/${branch}` && oid !== undefined) held.push({ path: checkout, oid })
    }
  }
  return held
}

/** Names every component holding the branch, each with a command that runs in that component's checkout (30277). */
export function componentDropHint(
  io: YrdCliIO,
  branch: string,
  held: readonly Readonly<{ path: string; oid: string }>[],
  argv: readonly string[],
): string {
  return (
    held
      .map(
        (row) =>
          `component ${row.path} holds refs/heads/${branch} at ${row.oid}; retire it there: ${formatYrdCommand(io, argv, row.path)}`,
      )
      .join("; ") + "; this command resolved its repository from the cwd (30527)"
  )
}

/**
 * Git's admin directory for one linked checkout (`<common>/worktrees/<name>`).
 * This reads that directory's `gitdir` pointer only. It does not open the checkout or its module stores.
 */
function linkedWorktreeAdmin(
  commonDirectory: string,
  checkoutPath: string,
): { adminDirectory: string | null; adminDirectoryExists: boolean; adminParent: string } {
  const parent = join(commonDirectory, "worktrees")
  let names: string[]
  try {
    names = readdirSync(parent)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
      return { adminDirectory: null, adminDirectoryExists: false, adminParent: parent }
    }
    throw cause
  }
  const needle = join(checkoutPath, ".git")
  for (const name of names) {
    const adminDirectory = join(parent, name)
    let pointed: string
    try {
      pointed = readFileSync(join(adminDirectory, "gitdir"), "utf8").trim()
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue
      throw cause
    }
    if (pointed === needle) return { adminDirectory, adminDirectoryExists: true, adminParent: parent }
  }
  return { adminDirectory: null, adminDirectoryExists: false, adminParent: parent }
}

type GoneCheckout = {
  path: string
  adminDirectory: string | null
  adminDirectoryExists: boolean
  adminParent: string
}

type CheckoutDiscovery = {
  selection: GitSelection
  env: NodeJS.ProcessEnv | undefined
  failed: { repo: string; path: string; branch: string; head: string; reason: string; detail?: string }[]
  notMaterialized: { repo: string; path: string; reason: "not-materialized" }[]
  seenStores: Set<string>
  seenCheckouts: Set<string>
  stores: { repository: string; path: string; git: Git; commonDirectory: string; commit: string }[]
  gone: GoneCheckout[]
  authorCommon: string
}

function absoluteGitPath(repo: string, raw: string): string {
  if (isAbsolute(raw)) return raw
  return join(repo, raw)
}

function pathMissing(path: string): boolean {
  try {
    lstatSync(path)
    return false
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return true
    throw cause
  }
}

function rememberGone(walk: CheckoutDiscovery, checkoutPath: string): void {
  if (walk.gone.some((row) => row.path === checkoutPath)) return
  walk.gone.push({ path: checkoutPath, ...linkedWorktreeAdmin(walk.authorCommon, checkoutPath) })
}

/** One registered checkout. A vanished root is gone; damage inside a root that is still there stays unreadable. */
async function visitIssueCheckout(
  walk: CheckoutDiscovery,
  repository: string,
  path: string,
  commit: string,
  moduleStore: string | undefined,
  registeredRoot: string,
  descend: boolean,
): Promise<void> {
  try {
    // Prunable is not enough. Git also sets it when the directory remains and only its git pointer is gone.
    if (repository === registeredRoot && pathMissing(repository)) {
      rememberGone(walk, repository)
      return
    }
    if (pathMissing(join(repository, ".git"))) {
      if (moduleStore !== undefined && pathMissing(moduleStore)) {
        walk.notMaterialized.push({ repo: repository, path, reason: "not-materialized" })
        return
      }
      throw new Error(
        `${repository}: checkout Git pointer is absent${moduleStore === undefined ? "" : `; existing module store ${moduleStore} cannot be inspected through it`}`,
      )
    }
    const canonical = realpathSync(repository)
    if (walk.seenCheckouts.has(canonical)) return
    const childGit = gitIn(repository, undefined, walk.selection, { env: walk.env })
    if (realpathSync((await childGit(["rev-parse", "--show-toplevel"])).trim()) !== canonical) {
      throw new Error(`registered repository ${repository} is not materialized at its named path`)
    }
    const metadata = await inspectCheckoutGitMetadata(repository)
    walk.seenCheckouts.add(canonical)
    if (!walk.seenStores.has(metadata.commonDirectory)) {
      walk.seenStores.add(metadata.commonDirectory)
      walk.stores.push({ repository, path, git: childGit, commonDirectory: metadata.commonDirectory, commit })
    }
    if (!descend) return
    for (const child of await readCommitSubmodules(seamProcess(childGit, repository), repository, commit)) {
      await visitIssueCheckout(
        walk,
        join(repository, child.path),
        path === "" ? child.path : `${path}/${child.path}`,
        child.target,
        join(metadata.gitDirectory, "modules", child.name),
        registeredRoot,
        false,
      )
    }
  } catch (cause) {
    if (pathMissing(registeredRoot)) {
      rememberGone(walk, registeredRoot)
      return
    }
    walk.failed.push({
      repo: repository,
      path,
      branch: "",
      head: commit,
      reason: "unreadable",
      detail: String(cause),
    })
  }
}

/** The existing issue retirement walk, coordinated with component author stores before root removal. */
export async function retireIssueBranches(
  input: Readonly<{
    authorRepo: string
    git: Git
    remote: string
    selection: GitSelection
    env?: NodeJS.ProcessEnv
    io: YrdCliIO
    config: QueueConfig
    request: Readonly<{ issue: string; by: string; reason?: string; apply?: boolean }>
    workdir: string
    mode: string
    targetLabel: string
    command: string
    sameIssue: SameIssue
  }>,
) {
  const {
    authorRepo,
    git: authorGit,
    selection,
    env,
    io,
    config,
    request,
    workdir,
    mode,
    targetLabel,
    sameIssue,
  } = input
  const issue = request.issue
  const comparisons = new Map<string, ReturnType<SameIssue>>()
  const matchedKeys = new Set([issue])
  const compareIssue = async (bound: string): ReturnType<SameIssue> => {
    if (matchedKeys.has(bound)) return { same: true }
    let comparison = comparisons.get(bound)
    if (comparison === undefined) {
      comparison = sameIssue(bound, issue)
      comparisons.set(bound, comparison)
    }
    const result = await comparison
    if (result.same) matchedKeys.add(bound)
    return result
  }

  const eventStore = createEventStore(authorRepo, input.remote, selection)
  type Row = {
    repo: string
    path: string
    branch: string
    head: string
    reason: string
    detail?: string
    archiveRef?: string
    custody?: Readonly<{ kind: "published-main" | "event"; ref: string; tip: string; archive?: string }>
  }
  const eligible: Row[] = []
  const removed: Row[] = []
  const kept: Row[] = []
  const failed: Row[] = []
  const unreadBindings: Row[] = []
  const inspected: string[] = []
  const excluded: { repo: string; target: number; unrelated: number; unnumbered: number }[] = []
  const unnumbered: { repo: string; branch: string; head: string; lastAuthor: string | null; detail: string }[] = []
  const log = openLog(join(workdir, "logs"))
  // THE HEADER FIRST, before the walk writes any retirement record. A journal
  // whose first record is not a run or Git row is one the projection reader
  // refuses (`invalid record before run header`) and every reader older than
  // it refuses with it — one record then denies the whole queue its positions
  // (28791 learned this for the sibling drop path; this path wrote records
  // with no header at all). The queue row marks the preamble complete so the
  // journal never reads as a run that died in it (24470).
  log.write({
    command: input.command,
    config: config.blob,
    kind: "run",
    target: targetLabel,
  })
  log.write({ kind: "queue", queue: `${eventStore.remote}#${config.target.branch}` })
  type Candidate = {
    repo: string
    path: string
    git: Git
    branch: string
    head: string
    local: boolean
    originHead?: string
    /** The advertised origin tip even when it differs from this arm's head; report and custody facts only. */
    originAnyTip?: string
    remote: string
    commonDirectory: string
  }
  const candidates: Candidate[] = []
  const stores: { repository: string; path: string; git: Git; commonDirectory: string; commit: string }[] = []
  const seenStores = new Set<string>()
  const seenCheckouts = new Set<string>()
  const notMaterialized: { repo: string; path: string; reason: "not-materialized" }[] = []
  const origins = new Map<string, Promise<ReadonlyMap<string, string>>>()
  const defaults = new Map<string, Promise<string>>()
  const targets = new Map<string, Promise<{ target: string; targetRef: string; ownQueue: boolean }>>()
  const componentBindings = new Map<string, Set<string>>()
  const recordedAuthorBranches = new Set<string>()
  const defaultBranch = (git: Git, remote: string): Promise<string> => {
    let reading = defaults.get(remote)
    if (reading === undefined) {
      reading = remoteHead(git, remote)
      defaults.set(remote, reading)
    }
    return reading
  }
  const collect = async (
    repository: string,
    path: string,
    childGit: Git,
    commonDirectory: string,
    reading: Awaited<ReturnType<typeof readEventQueueWithChanges>>,
  ): Promise<void> => {
    const heads = await listRefs("refs/heads/", createLocalEventStore(repository, selection))
    // Resolve a local transport relative to its checkout before sharing its advertisement.
    const remote = resolveSubmoduleOrigin(
      repository,
      repository,
      await remoteUrl(childGit, path === "" ? eventStore.remote : "origin"),
    )
    let advertisement = origins.get(remote)
    if (advertisement === undefined) {
      advertisement = listRefs("refs/heads/", createEventStore(repository, remote, selection))
      origins.set(remote, advertisement)
    }
    const remoteHeads = await advertisement
    const targetBranch = path === "" ? config.target.branch : await defaultBranch(childGit, remote)
    const remoteRefs = [...remoteHeads].flatMap(([ref, head]) =>
      ref !== `refs/heads/${targetBranch}` && heads.get(ref) !== head ? [ref] : [],
    )
    const remoteObjects = remoteRefs.length > 0 ? await readRemoteCommits(childGit, remote, remoteRefs) : new Map()
    const counts = { repo: repository, target: 0, unrelated: 0, unnumbered: 0 }
    excluded.push(counts)
    const storeCandidates: Candidate[] = []
    const storeUnbound: typeof unnumbered = []
    const reportUnbound = async (branch: string, head: string, detail: string): Promise<void> => {
      counts.unnumbered++
      let lastAuthor: string | null = null
      try {
        const author = (await childGit(["show", "-s", "--format=%an", head])).trim()
        if (author !== "") lastAuthor = author
        else detail += "; last author was empty"
      } catch (cause) {
        detail += `; last author unread: ${String(cause)}`
      }
      storeUnbound.push({ repo: repository, branch, head, lastAuthor, detail })
    }
    const readRef = async ([ref, head]: readonly [string, string]): Promise<void> => {
      const branch = ref.slice("refs/heads/".length)
      if (branch === targetBranch) {
        counts.target++
        return
      }
      const local = heads.has(ref)
      const originTip = remoteHeads.get(ref)
      if (!local && remoteObjects.get(ref) !== head) {
        await reportUnbound(branch, head, "origin moved before its pinned tip could be read")
        return
      }
      // The local arm and origin arm need evidence for their own tips. A different
      // advertised origin tip cannot borrow the locally selected binding.
      const candidate: Candidate = {
        repo: repository,
        path,
        git: childGit,
        commonDirectory,
        branch,
        head,
        local,
        ...(originTip === head ? { originHead: originTip } : {}),
        ...(originTip === undefined ? {} : { originAnyTip: originTip }),
        remote,
      }
      if (originTip !== undefined && originTip !== head) {
        const detail =
          remoteObjects.get(ref) === originTip
            ? `origin tip differs from local ${head}; no shared binding proven`
            : "origin moved before its pinned tip could be read"
        await reportUnbound(branch, originTip, detail)
      }
      try {
        const history = path === "" ? reading.histories.get(branch) : undefined
        const invalid = path === "" ? reading.invalid.get(branch) : undefined
        const diagnostic =
          invalid === undefined ? history?.state.diagnostic : `${invalid.ref}@${invalid.tip}: ${invalid.error}`
        // A stack binds several keys (#41245): the candidate names ONE of them, and the reporter must route it by the
        // key the candidate names, never by whichever key happens to be first.
        const readTipIssue = async () => {
          const keys =
            // oxlint-disable-next-line typescript/no-deprecated -- #41245: the index keeps this alias for branch-retirement until it moves to issuesOf
            (await issueOf(childGit, branch, head, (await targetFor(candidate)).target, undefined, sameIssue))
              ?.issues ?? []
          for (const key of keys) if ((await compareIssue(key)).same) return key
          return keys[0]
        }
        if (diagnostic !== undefined) {
          // Read a binding only to route a corrupt chain's diagnostic. The chain
          // cannot establish custody, even if the pinned Git history names this issue.
          const detail = `issue binding unread: ${diagnostic}`
          const reportedKey = await readTipIssue()
          if (reportedKey !== undefined && (await compareIssue(reportedKey)).same) {
            unreadBindings.push({ repo: repository, path, branch, head, reason: "unreadable", detail })
          }
          await reportUnbound(branch, head, detail)
          return
        }
        const bindings = new Set<string>()
        let descendantOfMerged = false
        if (history !== undefined) {
          for (const segment of enumerateChangeSegments(
            history.events,
            changesRef(config.target.branch, branch),
            repository,
          )) {
            const recorded = segment.state.issue
            if (recorded === undefined) continue
            if (segment.head === head) bindings.add(recorded)
            else if (segment.state.status === "merged" && (await isAncestor(childGit, segment.head, head))) {
              // A descendant of a merged head is admitted only by its verified retention
              // link (30432); an archive or a name cannot admit it.
              descendantOfMerged = true
              if (
                await keptLinkAdmits(
                  childGit,
                  head,
                  segment.events.flatMap((event) => event.links),
                )
              ) {
                bindings.add(recorded)
              }
            }
          }
        } else if (path !== "") {
          for (const bound of componentBindings.get(`${path}\0${head}`) ?? []) bindings.add(bound)
        }
        if (bindings.size > 1) throw new Error(`conflicting recorded issue bindings ${[...bindings].join(", ")}`)
        // @cto 7a15ac39 (A): a tip with no trailer of its own still belongs to the issue Yrd
        // recorded on its change chain at submit. The trailer stays authoritative when it
        // exists; the recorded chain binding is the fallback, never a branch-name parse.
        // A landed descendant still needs its admitted link (30432). One that carries
        // commits beyond the target is never removed, so its chain may name it.
        const landedDescendantNeedsAdmission = async () =>
          descendantOfMerged && (await isAncestor(childGit, head, (await targetFor(candidate)).target))
        const bound =
          bindings.values().next().value ??
          (await readTipIssue()) ??
          // @cto 7a15ac39 (A): a sibling or unrelated tip carries no trailer of its own,
          // so its chain's recorded binding names it; the fallback never overrides the
          // admitted-link guard above.
          ((await landedDescendantNeedsAdmission()) ? undefined : history?.state.issue)
        if (bound === undefined) {
          await reportUnbound(branch, head, "no recorded issue binding for the pinned tip")
          return
        }
        const same = await compareIssue(bound)
        const publishedButNeverSubmitted =
          same.same &&
          path !== "" &&
          originTip === head &&
          !recordedAuthorBranches.has(`${path}\0${branch}\0${head}`) &&
          (await isAncestor(childGit, head, (await targetFor(candidate)).target))
        if (publishedButNeverSubmitted) {
          await reportUnbound(
            branch,
            head,
            `stands on a landed commit of ${bound}, but no submit recorded it as that work's branch`,
          )
        } else if (same.same) storeCandidates.push(candidate)
        else if (same.resolved) counts.unrelated++
        else await reportUnbound(branch, head, `cannot compare recorded issue ${bound} with ${issue}: ${same.why}`)
      } catch (cause) {
        await reportUnbound(branch, head, `issue binding unread: ${String(cause)}`)
      }
    }
    // These pinned reads can overlap, including configured issue resolution.
    // Restore discovery order before entering the sequential retirement walk.
    const refs = [...new Map([...remoteHeads, ...heads])]
    const order = new Map(refs.map(([ref], index) => [ref.slice("refs/heads/".length), index]))
    const concurrency = 4
    for (let index = 0; index < refs.length; index += concurrency) {
      await Promise.all(refs.slice(index, index + concurrency).map(readRef))
    }
    const compareOrder = (a: { branch: string }, b: { branch: string }) =>
      (order.get(a.branch) ?? 0) - (order.get(b.branch) ?? 0)
    candidates.push(...storeCandidates.sort(compareOrder))
    unnumbered.push(...storeUnbound.sort(compareOrder))
  }
  const gone: GoneCheckout[] = []
  const discovery: CheckoutDiscovery = {
    selection,
    env,
    failed,
    notMaterialized,
    seenStores,
    seenCheckouts,
    stores,
    gone,
    authorCommon: absoluteGitPath(authorRepo, (await authorGit(["rev-parse", "--git-common-dir"])).trim()),
  }
  const targetFor = (candidate: Candidate) => {
    const key = `${candidate.commonDirectory}\0${candidate.remote}`
    let target = targets.get(key)
    if (target === undefined) {
      target = (async () => {
        const branch =
          candidate.path === "" ? config.target.branch : await defaultBranch(candidate.git, candidate.remote)
        const targetRef = `refs/heads/${branch}`
        const tip = await readRemoteCommit(candidate.git, candidate.remote, targetRef)
        if (tip === undefined) throw new Error(`${candidate.repo}: published ${candidate.remote}#${branch} is absent`)
        return {
          target: tip,
          targetRef,
          ownQueue:
            candidate.path !== "" &&
            (await readConfig(candidate.git, tip, { remote: candidate.remote, branch })) !== undefined,
        }
      })()
      targets.set(key, target)
    }
    return target
  }
  try {
    const authorHead = (await authorGit(["rev-parse", "HEAD"])).trim()
    await visitIssueCheckout(discovery, authorRepo, "", authorHead, undefined, authorRepo, true)
    const reading = await readEventQueueWithChanges(eventStore, config.target.branch)
    const authorStore = stores.find((store) => store.path === "" && store.repository === authorRepo)
    if (authorStore === undefined) throw new Error(`${authorRepo}: author store was not registered`)
    inspected.push(authorStore.repository)
    await collect(authorStore.repository, authorStore.path, authorStore.git, authorStore.commonDirectory, reading)
    const named = new Set<string>()
    const extraPaths = new Map<string, Set<string>>()
    const inspectedPaths = new Set(stores.map((store) => store.path))
    for (const history of reading.histories.values()) {
      let state = initial
      for (const event of history.events) {
        state = evolve(state, event)
        if (event.type === "merged" && state.issue !== undefined) {
          for (const author of state.componentAuthors ?? []) {
            recordedAuthorBranches.add(`${author.path}\0${author.branch}\0${author.tip}`)
          }
          for (const pin of state.landedGitlinks ?? []) {
            const key = `${pin.path}\0${pin.target}`
            const bindings = componentBindings.get(key) ?? new Set<string>()
            bindings.add(state.issue)
            componentBindings.set(key, bindings)
            if (matchedKeys.has(state.issue)) named.add(pin.path)
            else if (!inspectedPaths.has(pin.path) && existsSync(join(authorRepo, pin.path, ".git"))) {
              const keys = extraPaths.get(pin.path) ?? new Set<string>()
              keys.add(state.issue)
              extraPaths.set(pin.path, keys)
            }
          }
        }
      }
    }
    for (const [path, keys] of extraPaths) {
      if (named.has(path)) continue
      for (const key of keys) {
        if (!(await compareIssue(key)).same) continue
        named.add(path)
        break
      }
    }
    const targetTip = (await authorGit(["rev-parse", `${config.target.remote}/${config.target.branch}`])).trim()
    for (const candidate of candidates) {
      if (candidate.path !== "") continue
      const base = (await authorGit(["merge-base", candidate.head, targetTip])).trim()
      // -z and --no-renames match queue-core/worktree.ts: a path may contain anything,
      // and a rename is a delete plus an add so each record has exactly one path.
      const raw = await authorGit(["diff", "--raw", "--no-renames", "-z", base, candidate.head])
      const fields = raw.split("\0")
      for (let index = 0; index < fields.length; index += 1) {
        const meta = fields[index]
        if (meta === undefined || !meta.startsWith(":")) continue
        const path = fields[index + 1]
        if (path === undefined || path === "") continue
        index += 1
        const modes = meta.slice(1).split(" ")
        if (modes[0] !== "160000" && modes[1] !== "160000") continue
        named.add(path)
      }
    }
    for (const path of named) {
      await visitIssueCheckout(discovery, join(authorRepo, path), path, authorHead, undefined, authorRepo, false)
    }
    io.stderr(
      `yrd: issue cleanup will inspect ${stores.length} repository stores; ${notMaterialized.length} not materialized. Inspecting the author store, its own component checkouts, and any other component this issue names. Another worktree's copy is not searched. yrd env close retires an environment's own branches.\n`,
    )
    const landings = [...reading.histories.values()].flatMap(({ events }) => {
      let state = initial
      const pins: { event: string; path: string; tip: string }[] = []
      for (const event of events) {
        state = evolve(state, event)
        if (event.type === "merged") {
          for (const pin of state.landedGitlinks ?? []) pins.push({ event: event.id, path: pin.path, tip: pin.target })
        }
      }
      return pins
    })
    for (const store of stores) {
      if (store.path === "" && store.repository === authorRepo) continue
      inspected.push(store.repository)
      try {
        await collect(store.repository, store.path, store.git, store.commonDirectory, reading)
      } catch (cause) {
        failed.push({
          repo: store.repository,
          path: store.path,
          branch: "",
          head: store.commit,
          reason: "unreadable",
          detail: String(cause),
        })
      }
    }
    // Prefer a native local author store for a shared origin arm; inspect every store before removal.
    const originOwners = new Map<string, Candidate>()
    const key = (row: Candidate) => `${row.remote}\0${row.branch}`
    for (const candidate of candidates) {
      if (candidate.originHead === undefined) continue
      const prior = originOwners.get(key(candidate))
      if (prior === undefined || (!prior.local && candidate.local)) originOwners.set(key(candidate), candidate)
    }
    candidates.sort(
      (a, b) => Number(a.path === "") - Number(b.path === "") || b.path.split("/").length - a.path.split("/").length,
    )
    const discoveryFailure = failed[0]
    let retirementFailure: Row | undefined
    for (const candidate of candidates) {
      const origin = originOwners.get(key(candidate)) === candidate
      if (!candidate.local && !origin) continue
      const { repo, path, branch, head } = candidate
      const row = { repo, path, branch, head }
      const failure = discoveryFailure ?? retirementFailure
      if (failure !== undefined) {
        kept.push({
          ...row,
          reason: "held",
          detail: `retirement stopped after ${failure.repo}: ${failure.detail ?? failure.reason}`,
        })
        continue
      }
      try {
        const history = path === "" ? reading.histories.get(branch) : undefined
        const change = history?.state
        const invalid = path === "" ? reading.invalid.get(branch) : undefined
        if (invalid !== undefined || change?.diagnostic !== undefined) {
          failed.push({
            ...row,
            reason: "unreadable",
            detail: invalid === undefined ? change?.diagnostic : `${invalid.ref}@${invalid.tip}: ${invalid.error}`,
          })
          continue
        }
        const custody = await targetFor(candidate)
        const mergedOnTarget =
          path === "" && change?.status === "merged" && (await isAncestor(candidate.git, head, custody.target))
        let advanced: AdvancedRecord | undefined
        if (
          path === "" &&
          history !== undefined &&
          change?.commit !== undefined &&
          change.commit !== head &&
          !mergedOnTarget
        ) {
          const unlocked = await advancedDrop(candidate.git, {
            repo,
            branch,
            head,
            history,
            queue: config.target.branch,
            target: custody.target,
            targetLabel,
            by: request.by,
            reason: request.reason,
          })
          if (!candidate.local || "detail" in unlocked) {
            kept.push({
              ...row,
              reason: "advanced",
              detail:
                `current tip ${head} differs from recorded change tip ${change.commit}` +
                ("detail" in unlocked ? unlocked.detail : "; advanced abandonment selects only a local branch"),
            })
            continue
          }
          advanced = unlocked.advanced
        }
        if (custody.ownQueue || (change !== undefined && isOpen(change.status))) {
          kept.push({
            ...row,
            reason: path === "" ? "active" : "held",
            detail: custody.ownQueue
              ? `component owns a queue at ${candidate.remote}#${custody.targetRef}; its ending event must authorize retirement`
              : "root change is still open",
          })
          continue
        }
        const arm =
          path === "" ? (discoveryFailure ?? retirementFailure ?? kept.find((arm) => arm.path !== "")) : undefined
        if (arm !== undefined) {
          kept.push({
            ...row,
            reason: "held",
            detail: `${arm.path === "" ? "store" : "child"} ${arm.repo} ${arm.branch}: ${arm.detail ?? arm.reason}; root kept for retry`,
          })
          continue
        }
        const needsExplicitRetention =
          path === "" &&
          candidate.originAnyTip !== undefined &&
          history !== undefined &&
          change?.status === "merged" &&
          !(await keptLinkAdmits(
            candidate.git,
            head,
            history.events.flatMap((event) => event.links),
          ))
        // Exact root event custody remains authoritative even when the
        // submitted head is no longer in main's graph (including adopted history).
        // A bad branch record is reported independently; only discovery or an
        // attempted retirement failure stops subsequent mutations.
        if (
          path === "" &&
          candidate.local &&
          (needsExplicitRetention || !origin || !(await isAncestor(candidate.git, head, custody.target)))
        ) {
          const landing =
            history === undefined
              ? undefined
              : enumerateChangeSegments(history.events, changesRef(config.target.branch, branch), repo).find(
                  (segment) => segment.head === head && segment.state.status === "merged",
                )
          let disposition: LocalBranchRetirement["disposition"] | undefined
          if (landing !== undefined && landing.state.ending === undefined) {
            failed.push({
              ...row,
              reason: "unreadable",
              detail: `merged segment ${landing.opened} has no ending event`,
            })
            continue
          }
          // A landed head keeps its report label; cancelled work is kept by its dropped event.
          const label = landing === undefined ? "closed" : "landed"
          // An owner's unlocked advanced drop is kept by its own dropped event, merged change or not (30999).
          if (landing !== undefined || change?.status === "cancelled" || mergedOnTarget || advanced !== undefined) {
            disposition = {
              kind: "closed",
              target: custody.target,
              store: eventStore,
              queue: config.target.branch,
              ...(advanced === undefined ? {} : { advanced }),
            }
          } else if (!(await isAncestor(candidate.git, head, custody.target))) {
            kept.push({
              ...row,
              reason: "unreached",
              detail: "no exact submitted root tip in merged history or cancelled change with event custody",
            })
            continue
          }
          if (disposition !== undefined) {
            const uniqueCommits =
              advanced?.uniqueCommits ?? (await dropCommitCount(candidate.git, head, custody.target))
            const result = await retireLocalBranch({
              repo,
              git: candidate.git,
              branch,
              tip: head,
              actor: request.by,
              owner: change?.submitter,
              issue,
              reason: request.reason ?? label,
              dryRun: !request.apply,
              log,
              protections: async () =>
                (await readBranchProtections(io, { repo, branch, tip: head, issue })).protections,
              disposition,
            })
            const retireOrigin = formatYrdCommand(
              io,
              ["drop", branch, "--retire", "--tip", head, "--reason", "<why>", "--submitter", request.by],
              repo,
            )
            // Origin holding the same merged advanced tip goes in this command, through drop() and the retained
            // event that now keeps the tip; a differing origin head is left with the explicit cure (30999).
            let originEnding: Awaited<ReturnType<typeof drop>> | undefined
            if (
              origin &&
              advanced?.ended === "merged" &&
              result.outcome === "removed" &&
              candidate.originHead === head
            ) {
              try {
                originEnding = await drop(eventStore, {
                  queue: config.target.branch,
                  branch,
                  by: request.by,
                  retire: { tip: head },
                  note: request.reason ?? label,
                  protections: async () =>
                    (await readBranchProtections(io, { repo, branch, tip: head, issue })).protections,
                })
              } catch (cause) {
                throw new Error(
                  `${branch}@${head}: local branch removed, but origin ${candidate.remote}#${branch} was not retired: ` +
                    `${cause instanceof Error ? cause.message : String(cause)}; retire it with ${retireOrigin}`,
                )
              }
            }
            // No event records what a merged chain's advanced tip held beyond main, so the run log does (30999).
            if (advanced?.ended === "merged" && result.outcome === "removed") {
              log.write({
                kind: "observation",
                branch,
                scope: "branch-retirement",
                reason:
                  `${repo}: dropped ${branch}@${head} past merged ${advanced.recorded}; ${advanced.uniqueCommits} unique ` +
                  `commits relative to ${advanced.target.ref}@${advanced.target.tip}; ` +
                  (originEnding === undefined
                    ? `origin ${candidate.remote}#${branch}@${candidate.originHead ?? "absent"} kept`
                    : `origin retired, kept by event ${originEnding.event}`),
              })
            }
            const custodyDetail =
              originEnding !== undefined
                ? `origin ${candidate.remote}#${branch}@${head} retired by event ${originEnding.event}${result.detail === undefined ? "" : `; ${result.detail}`}`
                : candidate.originAnyTip !== undefined
                  ? `origin ${candidate.remote}#${branch}@${candidate.originAnyTip} remains; this custody path selects only the local name${result.detail === undefined ? "" : `; ${result.detail}`}` +
                    (needsExplicitRetention
                      ? `; retire origin explicitly with ${retireOrigin}; the retained event keeps the exact head`
                      : "")
                  : result.detail
            const detail =
              result.outcome === "removed" || result.outcome === "eligible"
                ? `tip ${head}; ${uniqueCommits} unique commits relative to ${targetLabel}@${custody.target}${custodyDetail === undefined ? "" : `; ${custodyDetail}`}`
                : custodyDetail
            const output = {
              ...row,
              reason: result.outcome === "removed" || result.outcome === "eligible" ? label : result.reason,
              ...(detail === undefined ? {} : { detail }),
              ...(result.archiveRef === undefined ? {} : { archiveRef: result.archiveRef }),
            }
            if (result.outcome === "eligible") eligible.push(output)
            else if (result.outcome === "removed") removed.push(output)
            else if (result.outcome === "failed") {
              retirementFailure = { ...output, reason: "failed", detail: result.reason }
              failed.push(retirementFailure)
            } else kept.push(output)
            continue
          }
        }
        const retire = createLandedBranchRetirement({
          repo,
          git: candidate.git,
          selection,
          remote: candidate.remote,
          target: custody.target,
          targetRef: custody.targetRef,
          ...(path === "" ? { queue: config.target.branch } : {}),
        })
        const result = await retire({
          path,
          landings,
          branch,
          tip: head,
          actor: request.by,
          issue,
          reason: request.reason,
          dryRun: !request.apply,
          log,
          local: candidate.local,
          origin,
          protections: async () => (await readBranchProtections(io, { repo, branch, tip: head, issue })).protections,
        })
        const output = {
          ...row,
          reason: result.reason,
          ...(result.detail === undefined ? {} : { detail: result.detail }),
          ...(result.archiveRef === undefined ? {} : { archiveRef: result.archiveRef }),
          ...(result.event === undefined
            ? result.custody === "main"
              ? { custody: { kind: "published-main" as const, ref: custody.targetRef, tip: custody.target } }
              : {}
            : { custody: { kind: "event" as const, ...result.event } }),
        }
        if (result.outcome === "eligible") eligible.push(output)
        else if (result.outcome === "removed") removed.push(output)
        else if (result.outcome === "failed") {
          retirementFailure = { ...output, reason: "failed", detail: result.reason }
          failed.push(retirementFailure)
        } else kept.push(output)
      } catch (cause) {
        retirementFailure = { ...row, reason: "failed", detail: String(cause) }
        failed.push(retirementFailure)
      }
    }
  } finally {
    log.finish()
  }
  const report = {
    issue,
    repo: authorRepo,
    apply: request.apply === true,
    mode:
      candidates.length === 0 && failed.length === 0
        ? `${mode} No branches matched issue key ${JSON.stringify(issue)} in the inspected stores.`
        : mode,
    inspected,
    notMaterialized,
    counts: { inspected: inspected.length, notMaterialized: notMaterialized.length },
    excluded,
    unnumbered,
    eligible,
    removed,
    kept,
    failed: [...failed, ...unreadBindings],
    gone,
  }
  return report
}

type ComponentRetirementInput = Readonly<{
  repo: string
  git: Git
  selection: GitSelection
  env?: NodeJS.ProcessEnv
  io: YrdCliIO
  destination: "local" | "origin"
  sameIssue: SameIssue
  targetDeclared?: boolean
  request: Readonly<{
    branch: string
    tip: string
    by: string
    issue?: string
    reason?: string
    discard?: boolean
    /** The full commit that superseded a discarded tip; recorded beside it (@cto, task/incident-clear-body, 44e1fa74). */
    supersededBy?: string
    dryRun?: true
  }>
}>

/** Find the declared parent from freshly published default refs, never cached origin/HEAD. */
export async function componentRetirementOwner(
  input: Readonly<{
    repo: string
    git: Git
    selection: GitSelection
    env?: NodeJS.ProcessEnv
    targetDeclared?: boolean
    /** A plain local drop: a standalone checkout owns its own branches (see below). Release and origin
     * retirement never set it, so they keep their refusal. */
    standaloneOwnsItself?: boolean
  }>,
) {
  const { repo, git, selection, env, targetDeclared } = input
  try {
    lstatSync(join(repo, ".yrd.yml"))
    if (targetDeclared === true) return undefined
    throw new Error(`${repo}: local .yrd.yml exists but the selected target has no declaration`)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
  }
  let owner = (await git(["rev-parse", "--show-superproject-working-tree"])).trim()
  if (owner === "" && retainedComponentStoreHere(repo) === undefined) {
    const metadata = await inspectCheckoutGitMetadata(repo)
    if (metadata.gitDirectory !== metadata.commonDirectory) {
      let primaryCheckout: string | undefined
      for (const row of await registeredWorktrees(git)) {
        if (resolve(row.path) === metadata.commonDirectory) {
          const storeGit = gitIn(metadata.commonDirectory, undefined, selection, { env })
          primaryCheckout = realpathSync((await storeGit(["rev-parse", "--show-toplevel"])).trim())
          break
        }
        if (pathMissing(row.path)) continue
        const rowMeta = await inspectCheckoutGitMetadata(row.path)
        if (rowMeta.commonDirectory === metadata.commonDirectory && rowMeta.gitDirectory === metadata.commonDirectory) {
          primaryCheckout = realpathSync(row.path)
          break
        }
      }
      if (primaryCheckout === undefined) {
        throw new Error(
          `${repo}: linked worktree has no primary worktree registered for common store ${metadata.commonDirectory}`,
        )
      }
      const primaryMeta = await inspectCheckoutGitMetadata(primaryCheckout)
      if (
        primaryMeta.commonDirectory !== metadata.commonDirectory ||
        primaryMeta.gitDirectory !== metadata.commonDirectory
      ) {
        throw new Error(
          `${repo}: resolved primary worktree ${primaryCheckout} does not own common store ${metadata.commonDirectory}`,
        )
      }
      owner = (
        await gitIn(primaryCheckout, undefined, selection, { env })(["rev-parse", "--show-superproject-working-tree"])
      ).trim()
    }
  }
  const standalone =
    input.standaloneOwnsItself === true && owner === "" && retainedComponentStoreHere(repo) === undefined
  while (owner !== "") {
    const ownerGit = gitIn(owner, undefined, selection, { env })
    const queue = await remoteHead(ownerGit, "origin")
    const ownerTarget = await readRemoteCommit(ownerGit, "origin", `refs/heads/${queue}`)
    if (ownerTarget === undefined) throw new Error(`${owner}: owning queue target origin/${queue} is absent`)
    const config = await readConfig(ownerGit, ownerTarget, { remote: "origin", branch: queue })
    if (config === undefined) {
      owner = (await ownerGit(["rev-parse", "--show-superproject-working-tree"])).trim()
      continue
    }
    return { owner, ownerGit, queue, config, logDirectory: undefined as string | undefined }
  }
  // A cold retained component store is bare, so it has no superproject to walk to.
  // It is its own owner: the branch lives here and goes only once this store's origin main holds its head (30683).
  if (retainedComponentStoreHere(repo) !== undefined) {
    const remotes = (await git(["remote"])).split("\n").filter((name) => name.trim() !== "")
    if (!remotes.includes("origin")) {
      throw new Error(
        `${repo}: cold component store has no origin remote, so no published main can prove its branches; nothing was removed`,
      )
    }
    const queue = await remoteHead(git, "origin")
    const target = await readRemoteCommit(git, "origin", `refs/heads/${queue}`)
    if (target === undefined) throw new Error(`${repo}: owning queue target origin/${queue} is absent`)
    const config = await readConfig(git, target, { remote: "origin", branch: queue })
    return { owner: repo, ownerGit: git, queue, config, logDirectory: join(repo, "logs") }
  }
  // A standalone checkout (no superproject, no declaration of its own, not a retained store; /hh/hallo) had no
  // owner, so `drop --local` refused "needs a queue" and the command guard's branch-delete remedy had no route
  // (@chief 5b9098ee). It is its own owner, as a cold store is: the branch goes only once its origin main holds the
  // exact tip, and is otherwise kept and reported. Its log lives in its own Yrd workdir, never inside the checkout.
  if (standalone) {
    const remotes = (await git(["remote"])).split("\n").filter((name) => name.trim() !== "")
    if (!remotes.includes("origin")) {
      throw new Error(
        `${repo}: standalone checkout has no origin remote, so no published main can prove its branches; nothing was removed`,
      )
    }
    const queue = await remoteHead(git, "origin")
    const target = await readRemoteCommit(git, "origin", `refs/heads/${queue}`)
    if (target === undefined) throw new Error(`${repo}: owning queue target origin/${queue} is absent`)
    const config = await readConfig(git, target, { remote: "origin", branch: queue })
    return { owner: repo, ownerGit: git, queue, config, logDirectory: undefined as string | undefined }
  }
  return undefined
}

/** Component cleanup has no queue event; its declared owner's existing log owns the result. */
export async function retireComponentBranch(input: ComponentRetirementInput) {
  const { repo, git, selection, env, io, request, destination } = input
  const worktreeLess = retainedComponentStoreHere(repo) !== undefined
  const parent = await componentRetirementOwner({ ...input, standaloneOwnsItself: destination === "local" })
  if (parent === undefined) return undefined
  const { owner, ownerGit, queue, config } = parent
  const targetBranch = await remoteHead(git, "origin")
  if (request.branch === targetBranch || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(request.tip)) {
    throw new Error(`${repo}: drop retirement requires a non-target branch and a full expected commit oid`)
  }
  const supersededBy = request.supersededBy
  if (supersededBy !== undefined) {
    if (request.discard !== true || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(supersededBy)) {
      throw new Error(`${repo}: --superseded-by needs drop --discard and a full commit oid; received ${supersededBy}`)
    }
    // An undo pointer the object store cannot resolve could never restore the discard, so it is refused before any decision.
    try {
      await git(["cat-file", "-e", `${supersededBy}^{commit}`])
    } catch (cause) {
      throw new Error(`--superseded-by ${supersededBy} is not a commit in ${repo}: ${String(cause)}`, { cause })
    }
  }
  const supersededRow = supersededBy === undefined ? {} : { supersededBy }
  const remote = await remoteUrl(git, "origin")
  const publicRemote = remote.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/giu, "$1")
  const target = await readRemoteCommit(git, remote, `refs/heads/${targetBranch}`)
  if (target === undefined) throw new Error(`${repo}: target origin/${targetBranch} is absent`)
  if ((await readConfig(git, target, { remote, branch: targetBranch })) !== undefined) {
    throw new Error(`${repo}: own origin target declares .yrd.yml; run retirement against that queue`)
  }
  const logDirectory = parent.logDirectory ?? join(await workdirOf(ownerGit, { cwd: owner, env }), "logs")
  const openRetirementLog = () => {
    const opened = openLog(logDirectory)
    opened.write({
      kind: "run",
      command: destination === "local" ? "drop --local" : "drop --retire",
      pid: process.pid,
      target: `origin/${queue}`,
      ...(config === undefined ? {} : { config: config.blob }),
    })
    return opened
  }
  let openedLog = request.dryRun ? undefined : openRetirementLog()
  const log = () => (openedLog ??= openRetirementLog())
  /** Loud once in stderr and in the JSON report when a landed tip's binding resolved to no bead (@cto c95d0a0d). */
  let bindingUnresolved: string | undefined
  let headMove: { before: { symbolic: string; tip: string }; after: { detached: string } } | undefined
  /** 30094: a worktree-less retained store keeps its own HEAD; move it in place at the verified tip
   * with the tip as the expected old value, so the branch ref can be removed without losing custody. */
  const detachStoreHeadAtTip = async () => {
    if (retainedComponentStoreHere(repo) === undefined) return undefined
    const symbolic = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim()
    if (symbolic !== request.branch) return undefined
    await git(["update-ref", "--no-deref", "HEAD", request.tip, request.tip])
    return { before: { symbolic: `refs/heads/${request.branch}`, tip: request.tip }, after: { detached: request.tip } }
  }
  /** A refused retirement must leave the store as it was found (peer review, 2026-10-19):
   * detach is only step 5 of a successful removal, so reattach whenever the branch survived.
   * The branch ref is the custodian; when it is already gone the detached tip is the only
   * custody left and the receipt keeps the move rather than inventing an unborn HEAD. */
  const restoreStoreHead = async () => {
    if (headMove === undefined) return
    if ((await refAt(git, `refs/heads/${request.branch}`)) === undefined) return
    await git(["symbolic-ref", "HEAD", headMove.before.symbolic])
    headMove = undefined
  }
  try {
    const observedTip =
      destination === "local"
        ? await refAt(git, `refs/heads/${request.branch}`)
        : await readRemoteCommit(git, remote, `refs/heads/${request.branch}`)
    if (observedTip === undefined && destination === "local") {
      throw new Error(`${repo}: refs/heads/${request.branch} is absent; nothing was removed`)
    }
    const merged = await isAncestor(git, request.tip, target)
    let discardProblem: string | undefined
    let canonicalIssue: string | undefined
    let uniqueCommits = 0
    if (request.discard === true && !merged && observedTip === request.tip) {
      try {
        const bindings = new Set<string>()
        for await (const binding of issueBindingsOf(git, [`${request.tip}^!`], request.branch)) {
          bindings.add(binding.issue)
        }
        if (bindings.size > 1) discardProblem = `conflicting exact-tip issue bindings: ${[...bindings].join(", ")}`
        canonicalIssue = bindings.values().next().value
        if (discardProblem === undefined) {
          let differs: string | undefined
          if (canonicalIssue === undefined || request.issue === undefined) {
            if (canonicalIssue !== request.issue) differs = ""
          } else {
            const judged = await input.sameIssue(canonicalIssue, request.issue)
            if (!judged.same) differs = samenessDetail(canonicalIssue, request.issue, judged)
          }
          if (differs !== undefined) {
            discardProblem = `exact-tip issue binding ${canonicalIssue ?? "absent"} differs from supplied ${request.issue ?? "absent"}${differs}`
          }
        }
        const count = (await git(["rev-list", "--count", `${target}..${request.tip}`])).trim()
        if (!/^\d+$/u.test(count) || !Number.isSafeInteger(Number(count))) {
          throw new Error(`unreadable unique commit count ${count}`)
        }
        uniqueCommits = Number(count)
      } catch (cause) {
        discardProblem = `cannot read exact-tip discard binding/count: ${String(cause)}`
      }
    }
    const protections = async (): Promise<readonly string[]> => {
      const read = await readBranchProtections(io, {
        repo,
        branch: request.branch,
        tip: request.tip,
        issue: request.issue,
        // @cto ruling (task/incident-clear-body): tell the host this is the reviewed origin discard and which --issue it
        // carries, so a free-text binding equal to it exactly reads only the branch-drop authority; the exact-tip
        // binding, actor and reason checks here still decide.
        ...(destination === "origin" && request.discard === true && !merged && request.issue !== undefined
          ? { discard: { issue: request.issue } }
          : {}),
      })
      bindingUnresolved = read.bindingUnresolved
      return discardProblem === undefined ? read.protections : [...read.protections, discardProblem]
    }
    if (destination === "origin") {
      const row = { repo, branch: request.branch, head: observedTip ?? request.tip }
      const targetRef = `refs/heads/${targetBranch}`
      const custody = { kind: "published-main" as const, ref: targetRef, tip: target }
      if (request.discard === true && !merged) {
        class OriginDiscardKept extends Error {
          constructor(
            readonly reason: "held" | "moved",
            readonly detail: string,
          ) {
            super(detail)
          }
        }
        const keepOrigin = (reason: "held" | "moved", detail: string) => {
          if (!request.dryRun) {
            log().write({
              kind: "origin-branch-retirement",
              repo,
              remote: publicRemote,
              branch: request.branch,
              head: observedTip ?? request.tip,
              actor: request.by,
              ...(request.issue === undefined ? {} : { issue: request.issue }),
              reason,
              detail,
              outcome: "kept",
            })
          }
          return {
            removed: [],
            kept: [{ ...row, reason, detail }],
            failed: [],
            ...(request.dryRun ? { dryRun: true as const, eligible: [] } : {}),
          }
        }
        const initialReasons = await protections()
        const discardReason = request.reason ?? ""
        const missingActorOrReason = request.by.trim() === "" || discardReason.trim() === ""
        if (observedTip !== request.tip) {
          return keepOrigin("moved", `origin branch moved: expected ${request.tip}, found ${observedTip ?? "absent"}`)
        }
        if (initialReasons.length > 0 || missingActorOrReason) {
          return keepOrigin(
            "held",
            [...initialReasons, ...(missingActorOrReason ? ["discard requires an actor and reason"] : [])].join("; "),
          )
        }
        if (request.dryRun) {
          return {
            dryRun: true as const,
            removed: [],
            kept: [],
            failed: [],
            eligible: [
              { ...row, reason: discardReason, intent: "origin-discard" as const, uniqueCommits, ...supersededRow },
            ],
          }
        }
        let decision: LogRecord
        try {
          decision = log().write({
            kind: "origin-branch-retirement",
            intent: "origin-discard",
            outcome: "decision",
            repo,
            remote: publicRemote,
            branch: request.branch,
            head: request.tip,
            actor: request.by,
            ...(request.issue === undefined ? {} : { issue: request.issue }),
            reason: discardReason,
            target,
            targetRef,
            uniqueCommits,
            ...supersededRow,
            pid: process.pid,
          })
          const fd = openSync(log().path, "r")
          try {
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }
        } catch (cause) {
          return keepOrigin("held", `discard decision could not be synced in ${log().path}: ${String(cause)}`)
        }
        // #40878 (@cto post-merge review c49c746c): the runner's backend, so this queue-path store uses the queue's env, never process.env.
        const eventStore = createEventStore(repo, remote, selection, runnerFor(git).backend)
        try {
          await retireOriginBranch(eventStore, {
            branch: request.branch,
            head: request.tip,
            authority: {
              kind: "discarded",
              ref: targetRef,
              tip: target,
              beforeRemove: () => {
                try {
                  const rows = readRunLog(dirname(log().path), log().id)
                  if (
                    !rows.some(
                      (entry) =>
                        entry.run === log().id &&
                        entry.branch === request.branch &&
                        entry.head === request.tip &&
                        entry.actor === request.by &&
                        JSON.stringify(entry) === JSON.stringify(decision),
                    )
                  ) {
                    throw new Error("exact decision row is missing or differs")
                  }
                } catch (cause) {
                  throw new OriginDiscardKept("held", `discard decision readback in ${log().path}: ${String(cause)}`)
                }
              },
            },
            trackingRepo: repo,
            protections: async () => {
              const held = await protections()
              if (held.length > 0) throw new OriginDiscardKept("held", held.join("; "))
              return held
            },
          })
        } catch (cause) {
          if (cause instanceof OriginDiscardKept) {
            return keepOrigin(cause.reason, cause.detail)
          }
          throw cause
        }
        log().write({
          kind: "origin-branch-retirement",
          intent: "origin-discard",
          repo,
          remote: publicRemote,
          branch: request.branch,
          head: request.tip,
          actor: request.by,
          ...(request.issue === undefined ? {} : { issue: request.issue }),
          reason: discardReason,
          target,
          targetRef,
          uniqueCommits,
          ...supersededRow,
          outcome: "removed",
        })
        const output = {
          ...row,
          reason: discardReason,
          intent: "origin-discard" as const,
          actor: request.by,
          ...(request.issue === undefined ? {} : { issue: request.issue }),
          uniqueCommits,
          ...supersededRow,
        }
        return {
          removed: [output],
          kept: [],
          failed: [],
        }
      }
      // A component store has no chain and no ending event: its branch goes only when its published main
      // contains the exact head, so content equality alone keeps and reports it (work.md:110, 30683).
      const retire = createLandedBranchRetirement({ repo, git, selection, remote, target, targetRef: custody.ref })
      const result = await retire({
        path: "",
        landings: [],
        branch: request.branch,
        tip: request.tip,
        actor: request.by,
        issue: request.issue,
        reason: request.reason,
        log: { write: (record) => log().write(record) },
        ...(request.dryRun ? { dryRun: true } : {}),
        local: false,
        origin: true,
        protections,
      })
      const output = {
        ...row,
        reason: result.reason,
        detail: result.detail,
        ...(!request.dryRun && result.custody === "main" ? { custody } : {}),
      }
      return {
        removed: result.outcome === "removed" ? [output] : [],
        kept: result.outcome === "kept" ? [output] : [],
        failed: result.outcome === "failed" ? [output] : [],
        ...(request.dryRun ? { dryRun: true as const, eligible: result.outcome === "eligible" ? [output] : [] } : {}),
      }
    }
    const retirement: Omit<LocalBranchRetirement, "protections"> = {
      repo,
      git,
      branch: request.branch,
      tip: request.tip,
      actor: request.by,
      issue: request.issue,
      reason:
        request.discard === true && !merged
          ? (request.reason ?? "")
          : (request.reason ?? "explicit local branch cleanup"),
      log: { write: (record) => log().write(record) },
      ...(request.discard === true && !merged ? supersededRow : {}),
      // The explicit local-loss call is procedural owner/Chief policy, not provider payload authentication.
      disposition:
        request.discard === true && !merged
          ? { kind: "discarded", target, targetRef: `refs/heads/${targetBranch}`, uniqueCommits, log: log() }
          : { kind: "merged", base: target, target },
    }
    if (merged || request.discard === true) headMove = await detachStoreHeadAtTip()
    const result = await retireLocalBranch({ ...retirement, protections, worktreeLess })
    if (result.outcome !== "removed") await restoreStoreHead()
    let detail = result.detail
    if (result.outcome === "kept") {
      const store = worktreeLess ? realpathSync(repo) : (await inspectCheckoutGitMetadata(repo)).commonDirectory
      detail = `local ref ${store}#refs/heads/${request.branch}: ${detail ?? result.reason}`
    }
    const row = {
      branch: request.branch,
      head: observedTip,
      ...(result.archiveRef === undefined ? {} : { archiveRef: result.archiveRef }),
      reason: result.outcome === "failed" ? `${repo}: ${result.reason}` : result.reason,
      ...(detail === undefined ? {} : { detail }),
      ...(retirement.disposition.kind === "discarded" && result.outcome === "removed"
        ? {
            intent: "local-discard" as const,
            actor: retirement.actor,
            issue: retirement.issue,
            uniqueCommits: retirement.disposition.uniqueCommits,
            ...supersededRow,
          }
        : {}),
      ...(headMove === undefined ? {} : { headMove }),
    }
    return {
      removed: result.outcome === "removed" ? [row] : [],
      kept: result.outcome === "kept" ? [row] : [],
      failed: result.outcome === "failed" ? [row] : [],
      ...(bindingUnresolved === undefined ? {} : { bindingUnresolved }),
    }
  } catch (cause) {
    let reason = `${repo}: ${cause instanceof Error ? cause.message : String(cause)}`
    try {
      await restoreStoreHead()
    } catch (restoreCause) {
      reason += `; store HEAD left detached at ${request.tip}: ${restoreCause instanceof Error ? restoreCause.message : String(restoreCause)}`
    }
    if (!request.dryRun) {
      log().write({
        ...(destination === "local"
          ? { kind: "local-branch-retirement" as const }
          : { kind: "observation" as const, scope: "branch-retirement" }),
        repo,
        branch: request.branch,
        head: request.tip,
        actor: request.by,
        issue: request.issue,
        reason,
        outcome: "failed",
      })
    }
    return {
      removed: [],
      kept: [],
      failed: [
        {
          branch: request.branch,
          head: request.tip,
          reason,
        },
      ],
      ...(request.dryRun ? { dryRun: true as const, eligible: [] } : {}),
      ...(bindingUnresolved === undefined ? {} : { bindingUnresolved }),
    }
  } finally {
    if (bindingUnresolved !== undefined) io.stderr(`yrd: ${bindingUnresolved}\n`)
    openedLog?.finish()
  }
}

/** The launcher supplies the environment authority `--release-checkout` needs and
 * the bare `bin/yrd` entry carries none of it (30421). Name the supported entry
 * point, never an internal reader the caller cannot supply.
 */
const RELEASE_CHECKOUT_NEEDS_LAUNCHER =
  "release-checkout needs the landing launcher's environment authority; re-run the same drop through " +
  "tools/yrd-runtime.mjs (the @in <env> -- bun yrd path), not the bare bin/yrd entry"

/** This process's own privilege-bounding facts, from /proc/self/status.
 * That file stays readable when sibling pids do not, so a refusal can name the
 * discriminator between a blind reader and a capable one (30417). A value that
 * cannot be read says how it failed; it is never rendered as a default.
 */
function readerPrivilegeFacts(): string {
  let status: string
  try {
    status = readFileSync("/proc/self/status", "utf8")
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    return `NoNewPrivs=unreadable, CapEff=unreadable (${reason})`
  }
  const field = (name: string): string => {
    const line = status.split("\n").find((entry) => entry.startsWith(`${name}:`))
    if (line === undefined) return "absent"
    const value = line.slice(name.length + 1).trim()
    return value === "" ? "blank" : value
  }
  return `NoNewPrivs=${field("NoNewPrivs")}, CapEff=${field("CapEff")}`
}

/** Explicit exact-tip drop retaining the checkout and its private bytes.
 * The root's dropped event keeps its tip and owns the environment receipt. A component row goes only when
 * its fresh published main contains the exact head; otherwise it is kept and reported (work.md:110, 30683).
 */
export async function releaseRetainedCheckouts(
  input: Readonly<{
    repo: string
    git: Git
    selection: GitSelection
    env?: NodeJS.ProcessEnv
    io: YrdCliIO
    log: LocalBranchRetirement["log"] & Partial<{ id: string; path: string }>
    queue: string
    remote: string
    sameIssue: SameIssue
    /**
     * The queue workdir a confined caller's `--apply` files its release request under (29772). The queue's
     * own round passes none: it IS the context the request waits for, so its hold stays a hold.
     */
    workdir?: string
    /** A component store has no queue event chain: its checkout releases only when its fresh published main contains the exact tip (29770). */
    componentStore?: boolean
    request: Readonly<{
      branch: string
      tip: string
      issue: string
      reason: string
      by: string
      submodules?: boolean
      discard?: boolean
      apply?: boolean
    }>
  }>,
) {
  const { request, io } = input
  if (request.discard === true && input.componentStore !== true) {
    throw new Error(
      "--discard requires a component author checkout without its own queue declaration; ordinary queue cleanup does not apply discard intent",
    )
  }
  if (request.discard === true && request.submodules === true) {
    throw new Error("retained-checkout discard selects one exact component; omit --submodules")
  }
  type Row = {
    repo: string
    path: string
    branch: string
    head: string
    remote: string
    reason: string
    detail?: string
  }
  const eligible: Row[] = [],
    removed: Row[] = [],
    alreadyRetired: Row[] = [],
    kept: Row[] = [],
    failed: Row[] = []
  /** Checkouts whose census this caller could not certify; a separate list so the exit code can name them. */
  const needsDelegation: Row[] = []
  /** Releases filed for the queue's own round instead (exit 4: queued, not released yet). */
  const delegated: (Row & { file: string })[] = []
  const excluded: { repo: string; path: string; reason: string }[] = []
  const evidence: LocalBranchProtectionResult["evidence"][number][] = []
  const rootRow: Row = {
    repo: input.repo,
    path: "",
    branch: request.branch,
    head: request.tip,
    remote: publicText(input.remote),
    reason: publicText(request.reason),
  }
  type Candidate = {
    row: Row
    /** What keeps the exact head once its name goes: the root's dropped event, or a component's published main. */
    disposition: LocalBranchRetirement["disposition"]
    remote: string
    checkout: string
    git: Git
    retired: boolean
    detached: boolean
  }
  const candidates: Candidate[] = []
  const readGit = (repo: string) => gitIn(repo, undefined, input.selection, { env: input.env })
  const overlaps = (root: string, path: string) => {
    const inside = relative(root, path)
    return inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
  }
  const protect = async ({ row, checkout }: Candidate): Promise<readonly string[]> => {
    const admission = await admitEnvironmentClose(checkout, io)
    if (admission.kind === "needs-delegation") {
      // A confined caller cannot certify the release, and re-running its own
      // command from where it stands reaches the same blind census (29772).
      // The cure it CAN take is the one env close already has: --apply files a
      // release request, and the queue's own round reruns this release under
      // the same admission; its census may also be incomplete. The census
      // receipt and this reader's privilege facts stay in the detail, and the
      // uncleared pids stay named: an unreadable pid is never treated as absent.
      // What became of the hold is appended once the delegation is decided.
      const census = admission.census
      const detail =
        `needs-delegation: ${admission.refusal}; census ${census.mechanism}: ${census.rows} readable, ${census.unreadable} unreadable, ${census.uncleared} uncleared (${censusReaderLine(census)}). ` +
        `This caller cannot certify the release (this reader: ${readerPrivilegeFacts()})`
      if (!needsDelegation.some((held) => held.repo === row.repo && held.path === row.path)) {
        needsDelegation.push({ ...row, reason: "needs-delegation", detail: publicText(detail) })
      }
      return [detail]
    }
    if (io.liveEnvironmentUse === undefined) {
      throw new Error(RELEASE_CHECKOUT_NEEDS_LAUNCHER)
    }
    for (const use of validateLiveEnvironmentUses(await io.liveEnvironmentUse())) {
      if (overlaps(checkout, use.path)) return [`live use: ${use.reason} (${use.path})`]
    }
    if (typeof io.localBranchProtections !== "function") {
      throw new Error(RELEASE_CHECKOUT_NEEDS_LAUNCHER)
    }
    const result = await readBranchProtections(io, {
      repo: row.repo,
      branch: row.branch,
      tip: row.head,
      issue: request.issue,
      retainedCheckout: checkout,
    })
    for (const item of result.evidence) {
      const row = { ...item, reason: publicText(item.reason) }
      if (!evidence.some((seen) => seen.kind === row.kind && seen.path === row.path && seen.reason === row.reason)) {
        evidence.push(row)
      }
    }
    return result.protections
  }
  const hash = (path: string): string | null => {
    try {
      return createHash("sha256").update(readFileSync(path)).digest("hex")
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null
      throw cause
    }
  }
  const receipt = async ({ checkout, git }: Candidate) => {
    const metadata = await inspectCheckoutGitMetadata(checkout)
    return {
      status: await git(["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"]),
      head: await refAt(git, "HEAD"),
      index: hash(join(metadata.gitDirectory, "index")),
      lease: hash(join(checkout, ".agent-lease.json")),
      lock: hash(join(metadata.gitDirectory, "locked")),
    }
  }
  type Snapshot = Awaited<ReturnType<typeof receipt>>
  const receipts: { checkout: string; before: Snapshot; after: Snapshot }[] = []
  const report = {
    repo: input.repo,
    branch: request.branch,
    issue: request.issue,
    apply: request.apply === true,
    eligible,
    removed,
    alreadyRetired,
    kept,
    failed,
    needsDelegation,
    delegated,
    excluded,
    evidence,
    receipts,
  }
  const verify = async (candidate: Candidate, before: Awaited<ReturnType<typeof receipt>>) => {
    const after = await receipt(candidate)
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw new Error(
        `${candidate.checkout}: retained checkout receipt changed; inspect status, HEAD, index, lease and lock; checkout preserved`,
      )
    }
    const existing = receipts.find((row) => row.checkout === candidate.checkout)
    if (existing === undefined) receipts.push({ checkout: candidate.checkout, before, after })
    else existing.after = after
    io.stderr(
      `yrd: retained checkout ${candidate.checkout}: status --porcelain=v2 -z (all untracked), HEAD ${after.head}, index, .agent-lease.json and Git lock unchanged\n`,
    )
  }
  // An uncertified census's outcome is written only after the delegation decision (@cto 585d1eac): the
  // promise of a filed request stands only beside a filed request, and an --apply that filed nothing
  // names the hold that stopped it.
  const describeUndelegated = () => {
    if (needsDelegation.length === 0 || delegated.length > 0) return
    const isHeld = (row: Row) =>
      needsDelegation.some(
        (held) => held.repo === row.repo && held.path === row.path && row.detail?.startsWith(held.detail ?? "\0"),
      )
    const others = [...kept.filter((row) => !isHeld(row)), ...failed]
    const outcome =
      request.apply !== true
        ? // Lead with the command to run: a confined caller (37675: luna3's sandbox) re-running the preview reaches the
          // same blind census, and --apply is the one cure it can take.
          "run with --apply; the queue's own round runs the census: --apply files a release request for the queue's own round. That census may also be incomplete; unreadable pids preserve the checkout. The admission there is unchanged: a process holding the checkout still refuses"
        : input.workdir === undefined
          ? "this round could not certify it either. The admission there is unchanged: a process holding the checkout still refuses"
          : `not filed: ${
              others.length > 0
                ? others
                    .map(
                      (row) => `${row.path || "."} ${row.reason}${row.detail === undefined ? "" : ` (${row.detail})`}`,
                    )
                    .join("; ")
                : "the census became uncertified only after this release began"
            }; a release request is filed only when an uncertified census is the only hold`
    for (const held of needsDelegation) {
      const base = held.detail ?? held.reason
      const described = publicText(`${base}; ${outcome}`)
      for (const row of kept) {
        if (row.repo === held.repo && row.path === held.path && row.detail?.startsWith(base) === true) {
          row.detail = `${described}${row.detail.slice(base.length)}`
        }
      }
      held.detail = described
    }
  }
  try {
    for (const reader of ["liveEnvironmentUse", "localBranchProtections"] as const) {
      if (typeof io[reader] !== "function") throw new Error(RELEASE_CHECKOUT_NEEDS_LAUNCHER)
    }
    // #40878 (@cto post-merge review c49c746c): the runner's backend, so this queue-path store uses the queue's env, never process.env.
    const rootStore = createEventStore(
      input.repo,
      await remoteUrl(input.git, input.remote),
      input.selection,
      runnerFor(input.git).backend,
    )
    rootRow.remote = publicText(rootStore.remote)
    const actual = await refAt(input.git, `refs/heads/${request.branch}`)
    if (actual !== undefined && actual !== request.tip) {
      kept.push({
        ...rootRow,
        reason: "moved",
        detail: `tip moved: expected ${request.tip}, found ${actual ?? "absent"}; branch kept`,
      })
      return report
    }
    const bound =
      input.componentStore === true ? undefined : await readBranchHistory(rootStore, input.queue, request.branch)
    if (bound?.history?.state.diagnostic !== undefined) throw new Error(bound.history.state.diagnostic)
    const rootQueueBranch = input.componentStore === true ? await remoteHead(input.git, input.remote) : input.queue
    const rootMain = await readRemoteCommit(input.git, rootStore.remote, `refs/heads/${rootQueueBranch}`)
    if (rootMain === undefined) throw new Error(`published ${rootQueueBranch} is absent at ${rootStore.remote}`)
    if (
      input.componentStore === true &&
      (await readConfig(input.git, rootMain, { remote: rootStore.remote, branch: rootQueueBranch })) !== undefined
    ) {
      throw new Error(`${input.repo}: own origin target declares .yrd.yml; run retirement against that queue`)
    }
    const rootKept = bound?.history?.events.some((event) => event.links.includes(request.tip)) === true
    let recordedIssue = bound?.history?.state.issue
    if (input.componentStore === true) {
      const bindings = new Set<string>()
      for await (const binding of issueBindingsOf(input.git, [`${request.tip}^!`], request.branch)) {
        bindings.add(binding.issue)
      }
      if (bindings.size > 1) {
        throw new Error(
          `${input.repo}@${request.tip}: conflicting exact-tip issue bindings: ${[...bindings].join(", ")}`,
        )
      }
      recordedIssue = bindings.values().next().value
    }
    if (recordedIssue !== undefined) {
      const judged = await input.sameIssue(recordedIssue, request.issue)
      if (!judged.same) {
        throw new Error(
          `recorded issue ${recordedIssue} differs from requested ${request.issue}${samenessDetail(recordedIssue, request.issue, judged)}`,
        )
      }
    }
    let registrations = await registeredWorktrees(input.git)
    if (input.componentStore === true) {
      const metadata = await inspectCheckoutGitMetadata(input.repo)
      const checkout = realpathSync(input.repo)
      if (
        metadata.gitDirectory === metadata.commonDirectory &&
        realpathSync((await input.git(["rev-parse", "--show-toplevel"])).trim()) === checkout
      ) {
        registrations = registrations.map((row) =>
          row.path === metadata.commonDirectory ? { ...row, path: checkout } : row,
        )
      }
    }
    const attachedRoots = registrations.filter((row) => row.head === request.tip && row.branch === request.branch)
    const roots =
      attachedRoots.length > 0
        ? attachedRoots
        : registrations.filter((row) => row.head === request.tip && row.branch === undefined)
    const root = roots[0]
    if (roots.length !== 1 || root === undefined) {
      throw new Error(`expected one retained checkout for ${request.branch}@${request.tip}; found ${roots.length}`)
    }
    rootRow.repo = root.path
    const visit = async (repository: string, path: string, commit: string, branch?: string): Promise<void> => {
      const git = readGit(repository)
      const metadata = await inspectCheckoutGitMetadata(repository)
      if (realpathSync((await git(["rev-parse", "--show-toplevel"])).trim()) !== realpathSync(repository)) {
        throw new Error(`${repository}: pinned repository is not materialized at its named path`)
      }
      const registrations = await registeredWorktrees(git)
      // Git reports a submodule's primary checkout by its admin/common directory.
      // The existing metadata reader plus exact native toplevel proof above bind that row to this checkout.
      const attached =
        registrations.find((row) => resolve(row.path) === realpathSync(repository)) ??
        (metadata.gitDirectory === metadata.commonDirectory
          ? registrations.find((row) => resolve(row.path) === metadata.commonDirectory)
          : undefined)
      io.stderr(
        `yrd: release inspection ${repository}@${commit}: attached ${attached?.branch ?? "none"} at ${attached?.head ?? "unreadable"}\n`,
      )
      let recordedIssue: string | undefined
      // Two bindings throw only when one names the requested issue, or this checkout
      // is the branch's own repository. Any other detached component is excluded (1ac2ecb7).
      let unrelatedConflict: string | undefined
      if (branch === undefined) {
        const bindings = new Set<string>()
        try {
          for await (const binding of issueBindingsOf(git, [`${commit}^!`], attached?.branch ?? request.branch)) {
            bindings.add(binding.issue)
          }
        } catch (cause) {
          throw new Error(`${repository}@${commit}: cannot read exact-tip issue binding: ${String(cause)}`, { cause })
        }
        if (bindings.size > 1) {
          let includesRequested = false
          for (const name of bindings) {
            if ((await input.sameIssue(name, request.issue)).same) includesRequested = true
          }
          const listed = [...bindings].join(", ")
          if (includesRequested || path === "") {
            throw new Error(`${repository}@${commit}: conflicting exact-tip issue bindings: ${listed}`)
          }
          unrelatedConflict = `${repository}@${commit}: conflicting exact-tip issue bindings: ${listed}; no current attached branch mapping to the requested issue`
        } else {
          recordedIssue = bindings.values().next().value
        }
      }
      const bindingDetail = `${repository}@${commit}: exact-tip issue binding ${recordedIssue ?? "absent"}`
      const matchesRecordedIssue = async () =>
        recordedIssue !== undefined && (await input.sameIssue(recordedIssue, request.issue)).same
      let resumed: string | undefined
      const detachedBranches: string[] = []
      if (
        unrelatedConflict === undefined &&
        attached !== undefined &&
        attached.branch === undefined &&
        branch === undefined
      ) {
        const rootNamedTip = await refAt(git, `refs/heads/${request.branch}`)
        // With no binding, preserve the existing root-name recovery precedence (30683).
        // Explicit bindings instead resolve actual pinned refs before an absence-only replay fallback (30704).
        if (recordedIssue === undefined && (rootKept || rootNamedTip === commit)) {
          resumed = request.branch
        } else {
          for (const [ref, tip] of await listRefs("refs/heads/", createLocalEventStore(repository, input.selection))) {
            const name = ref.slice("refs/heads/".length)
            if (tip === commit && (await matchesRecordedIssue())) {
              detachedBranches.push(name)
            }
          }
          if (detachedBranches.length > 1) {
            throw new Error(`${bindingDetail}; ambiguous detached checkout branches: ${detachedBranches.join(", ")}`)
          }
          if (
            detachedBranches.length === 0 &&
            rootKept &&
            rootNamedTip === undefined &&
            (await matchesRecordedIssue())
          ) {
            resumed = request.branch
          }
        }
      }
      if (unrelatedConflict !== undefined) {
        excluded.push({ repo: repository, path, reason: unrelatedConflict })
      } else if (
        branch !== undefined ||
        resumed !== undefined ||
        detachedBranches.length > 0 ||
        (attached?.branch !== undefined && (await matchesRecordedIssue()))
      ) {
        const selectedBranch = branch ?? attached?.branch ?? resumed ?? detachedBranches[0]
        if (selectedBranch === undefined) throw new Error(`${repository}: selected attached branch became unreadable`)
        const current = await refAt(git, `refs/heads/${selectedBranch}`)
        const remote = path === "" ? rootStore.remote : await remoteUrl(git, "origin")
        // A component store has no chain, so only its fresh published main keeps its head.
        const main =
          path === "" ? rootMain : await readRemoteCommit(git, remote, `refs/heads/${await remoteHead(git, "origin")}`)
        if (main === undefined) throw new Error(`${repository}: published main is absent at ${publicText(remote)}`)
        const onMain = await isAncestor(git, commit, main)
        const retired =
          attached !== undefined &&
          attached.branch === undefined &&
          current === undefined &&
          (onMain || (path === "" && rootKept))
        const row: Row =
          path === ""
            ? rootRow
            : {
                repo: repository,
                path,
                branch: selectedBranch,
                head: commit,
                remote: publicText(remote),
                reason: publicText(request.reason),
              }
        if (
          attached?.head !== commit ||
          (!retired && ((attached.branch !== undefined && attached.branch !== selectedBranch) || current !== commit))
        ) {
          kept.push({
            ...row,
            reason: "moved",
            detail: `attached checkout does not match exact recorded pin ${commit}; branch kept`,
          })
        } else if ((path !== "" || input.componentStore === true) && !onMain && request.discard !== true) {
          kept.push({
            ...row,
            reason: "unreached",
            detail: `exact branch head ${commit} is not an ancestor of its published main ${main}; kept for owner review (30683, 30704)`,
          })
        } else {
          let disposition: LocalBranchRetirement["disposition"] =
            path === "" && input.componentStore !== true
              ? { kind: "closed", target: main, store: rootStore, queue: input.queue }
              : { kind: "merged", base: main, target: main }
          if (request.discard === true && !onMain) {
            if (typeof input.log.id !== "string" || typeof input.log.path !== "string") {
              throw new Error(`${repository}: explicit discard requires the existing durable run log id and path`)
            }
            disposition = {
              kind: "discarded",
              target: main,
              targetRef: `refs/heads/${rootQueueBranch}`,
              uniqueCommits: await dropCommitCount(git, commit, main),
              log: { id: input.log.id, path: input.log.path },
            }
          }
          candidates.push({
            row,
            disposition,
            remote,
            checkout: realpathSync(repository),
            git,
            retired,
            detached: attached.branch === undefined,
          })
        }
      } else {
        excluded.push({
          repo: repository,
          path,
          reason:
            attached?.branch !== undefined
              ? `${bindingDetail}; attached branch ${attached.branch} at ${attached.head ?? "unreadable"} does not map to ${request.issue}; not selected`
              : `${bindingDetail}; no current attached branch mapping to the requested issue`,
        })
      }
      if (request.submodules) {
        for (const child of await readCommitSubmodules(seamProcess(git, repository), repository, commit)) {
          const childRepo = join(repository, child.path)
          const childPath = path === "" ? child.path : `${path}/${child.path}`
          let materialized = true
          try {
            lstatSync(join(childRepo, ".git"))
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
            materialized = false
          }
          if (!materialized) {
            excluded.push({
              repo: childRepo,
              path: childPath,
              reason: `recorded pin ${child.target} has no materialized checkout metadata`,
            })
            continue
          }
          await visit(childRepo, childPath, child.target)
        }
      }
    }
    await visit(root.path, "", request.tip, request.branch)
    // Descendants retire before their parent; a partial apply leaves the root addressable.
    candidates.sort(
      (a, b) => b.row.path.split("/").length - a.row.path.split("/").length || b.row.path.localeCompare(a.row.path),
    )
    const snapshots = new Map<Candidate, Awaited<ReturnType<typeof receipt>>>()
    for (const candidate of candidates) {
      const before = await receipt(candidate)
      snapshots.set(candidate, before)
      let reasons: readonly string[] = []
      try {
        reasons = candidate.retired ? [] : await protect(candidate)
      } catch (cause) {
        failed.push({ ...candidate.row, reason: "failed", detail: publicText(String(cause)) })
      }
      await verify(candidate, before)
      if (reasons.length > 0) {
        const heldDetail = publicText(reasons.join("; "))
        kept.push({
          ...candidate.row,
          reason: "held",
          detail: `${heldDetail}; branch kept`,
        })
      }
    }
    if (
      request.apply === true &&
      input.workdir !== undefined &&
      failed.length === 0 &&
      needsDelegation.length > 0 &&
      kept.length === needsDelegation.length
    ) {
      // Every hold is an uncertified census and nothing else refused: delegate the WHOLE release, never a
      // part, so the round reruns it from the same exact tip (@cto c8d7113d). A store this caller cannot
      // write throws here, loudly, and the CLI exits nonzero with the branch and checkout kept.
      const { file, alreadyStood } = writeReleaseRequest(input.workdir, {
        intent: "release-checkout",
        name: basename(input.repo),
        path: input.repo,
        requester: requesterOf(input.env ?? globalThis.process.env),
        uid: typeof globalThis.process.getuid === "function" ? globalThis.process.getuid() : -1,
        at: new Date().toISOString(),
        predicate: ENV_CLOSE_PREDICATE,
        release: {
          branch: request.branch,
          tip: request.tip,
          issue: request.issue,
          reason: request.reason,
          by: request.by,
          submodules: request.submodules === true,
          ...(request.discard === undefined ? {} : { discard: request.discard }),
        },
      })
      const queued = `${alreadyStood ? "release request already stood" : "queued release request"} ${file} for the queue's own round (exit 4 means queued, not released yet); it journals the outcome under ${join(input.workdir, "logs", "post-merge")}`
      for (const held of needsDelegation) {
        delegated.push({ ...held, file, detail: `${held.detail ?? held.reason}; ${queued}` })
      }
      kept.length = 0
      io.stderr(`yrd: drop --release-checkout ${request.branch}: ${queued}\n`)
      return report
    }
    if (kept.length > 0 || failed.length > 0) return report
    if (!request.apply) {
      eligible.push(...candidates.filter((candidate) => !candidate.retired).map((candidate) => candidate.row))
      alreadyRetired.push(...candidates.filter((candidate) => candidate.retired).map((candidate) => candidate.row))
      return report
    }
    const content = [
      publicText(request.reason),
      ...[...candidates]
        .sort((a, b) => a.row.path.localeCompare(b.row.path))
        .map(({ row }) => `repository ${row.repo}; path ${row.path || "."}; old tip ${row.head}; remote ${row.remote}`),
    ].join("\n")
    const endingId = bound?.history?.state.ending?.id
    if (
      (endingId !== undefined || input.componentStore === true) &&
      candidates.every((candidate) => candidate.retired)
    ) {
      alreadyRetired.push(...candidates.map((candidate) => candidate.row))
      return report
    }
    for (const candidate of candidates) {
      const { row } = candidate
      if (candidate.retired) {
        alreadyRetired.push(row)
        continue
      }
      const before = snapshots.get(candidate)
      if (before === undefined) throw new Error(`${candidate.checkout}: expected retained-checkout snapshot is missing`)
      let original: { branch: string; tip: string } | undefined
      const reattach = async () => {
        const restore = original
        original = undefined
        if (restore === undefined) return
        const head = await refAt(candidate.git, "HEAD")
        if (head !== restore.tip) {
          throw new Error(
            `${candidate.checkout}: HEAD advanced to ${head ?? "absent"}; retained without reattachment; expected ${restore.tip}`,
          )
        }
        try {
          await candidate.git(
            ["update-ref", "--stdin"],
            `start\nverify ${restore.branch} ${restore.tip}\nsymref-update HEAD ${restore.branch} oid ${restore.tip}\nprepare\ncommit\n`,
          )
        } catch (cause) {
          const current = await refAt(candidate.git, "HEAD")
          throw new Error(
            `${candidate.checkout}: could not reattach ${restore.branch}; HEAD ${current ?? "absent"} preserved; resolve the competing writer and retry the same release command: ${String(cause)}`,
          )
        }
      }
      try {
        const reasons = await protect(candidate)
        await verify(candidate, before)
        if (reasons.length > 0) {
          kept.push({ ...row, reason: "held", detail: publicText(reasons.join("; ")) })
          break
        }
        const uniqueCommits = await dropCommitCount(candidate.git, row.head, candidate.disposition.target)
        if (row.path === "" && endingId === undefined && input.componentStore !== true) {
          // Descendants are gone by now; the dropped event keeps the root tip and carries the receipt
          // before the root name goes (30683).
          await drop(rootStore, {
            queue: input.queue,
            branch: request.branch,
            by: request.by,
            issue: request.issue,
            note: content,
            local: { tip: request.tip },
          })
        }
        const store = createGitWorktreeStore({
          repo: row.repo,
          gitProcess: seamProcess(candidate.git, row.repo),
          env: gitTransportEnvironment(input.env ?? globalThis.process.env),
        })
        const retainedCheckout = input.componentStore === true && !candidate.detached ? candidate.checkout : undefined
        if (!candidate.detached && retainedCheckout === undefined) {
          original = await store.detachAt(candidate.checkout, row.head, `refs/heads/${row.branch}`)
        }
        const result = await retireLocalBranch({
          repo: row.repo,
          git: candidate.git,
          branch: row.branch,
          tip: row.head,
          actor: request.by,
          issue: request.issue,
          reason: request.reason,
          log: input.log,
          ...(retainedCheckout === undefined ? {} : { retainedCheckout }),
          protections: async () => {
            const reasons = await protect(candidate)
            await verify(candidate, before)
            return reasons
          },
          disposition: candidate.disposition,
        })
        if (result.outcome !== "removed") {
          try {
            await reattach()
          } catch (cause) {
            throw new Error(`${result.reason}: ${result.detail ?? result.reason}; ${String(cause)}`, { cause })
          }
          const destination = result.outcome === "failed" ? failed : kept
          destination.push({
            ...row,
            reason: publicText(result.reason),
            detail: publicText(result.detail ?? result.reason),
          })
        } else {
          original = undefined
          removed.push({
            ...row,
            detail: `tip ${row.head}; ${uniqueCommits} unique commits relative to ${candidate.disposition.target}`,
          })
        }
        await verify(candidate, before)
      } catch (cause) {
        let detail = String(cause)
        try {
          await reattach()
        } catch (restoreError) {
          detail += `; ${String(restoreError)}`
        }
        failed.push({ ...row, reason: "failed", detail: publicText(detail) })
      }
      if (kept.length > 0 || failed.length > 0) break
    }
  } catch (cause) {
    failed.push({ ...rootRow, reason: "failed", detail: publicText(String(cause)) })
  } finally {
    describeUndelegated()
  }
  return report
}

async function readValidatedChangeHistory(
  store: QueueLocation,
  queue: string,
  branch: string,
): Promise<NonNullable<Awaited<ReturnType<typeof readBranchHistory>>["history"]>> {
  await readEventQueue(store, queue)
  const ref = changesRef(queue, branch)
  const { history } = await readBranchHistory(store, queue, branch)
  if (history === undefined) throw new Error(`missing event chain ${ref} in ${store.repo}`)
  return history
}

/** Post-merge notification appends `notified` receipts after the terminal event without changing or reopening it (30717). */
function notifiedOnlySince(
  history: NonNullable<Awaited<ReturnType<typeof readBranchHistory>>["history"]>,
  sinceTip: string | undefined,
  currentTip: string | undefined,
): boolean {
  if (sinceTip === undefined || currentTip === undefined) return false
  if (currentTip === sinceTip) return true
  const events = history.events
  if (events.at(-1)?.id !== currentTip) return false
  const index = events.findIndex((event) => event.id === sinceTip)
  return index !== -1 && events.slice(index + 1).every((event) => event.type === "notified")
}

const REBUILT = "the same changes are on main, under other numbers"

function offMainReason(tip: string, withdrawn: boolean): string {
  return `${withdrawn ? "the change was withdrawn and " : ""}${tip} is not on main`
}

/** Both landing and successful native release use the same root retirement caller. */
async function contentProof(git: Git, queue: string) {
  const commonDirectory = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
  return { kind: "content" as const, via: "patch-id" as const, keep: { commonDirectory, queue } }
}

export async function retireMergedRootAuthor(
  input: Readonly<{
    repo: string
    git: Git
    branch: string
    change: EventChange
    base: string
    target: string
    actor: string
    io: YrdCliIO
    log: LocalBranchRetirement["log"]
    store: QueueLocation
    queue: string
    /** The closing environment, read before its removal: a sandboxed delete is then queued for the updater. */
    env?: RefDeleteEnvLink
    closeBranch?: CloseBranch
  }>,
): Promise<LocalBranchRetirementResult> {
  const { change, branch, git, repo, log } = input
  const tip = change.commit
  const withdrawn = change.status === "cancelled" && change.reason === "withdrawn"
  if ((!withdrawn && change.status !== "merged") || tip === undefined || change.tip === undefined) {
    throw new Error(`${branch}: root retirement requires an exact merged or withdrawn submission and event tip`)
  }
  const ancestry = await isAncestor(git, tip, input.target)
  // A rebuilt landing (re-landed as its own commits) carries no ancestry link, but every commit the target
  // lacks from the tip has a patch-equivalent commit in its history (34265). A commit with no patch — an empty
  // or graph-only one — and a multi-commit squash are not proved by per-commit matches, so both still keep here.
  const rebuilt = !ancestry && !withdrawn && (await patchEquivalentOffTarget(git, input.target, tip))
  if (!ancestry && !rebuilt && (input.closeBranch !== undefined || !withdrawn)) {
    const result = {
      outcome: "kept",
      reason: "unreached",
      detail:
        input.closeBranch !== undefined
          ? offMainReason(tip, withdrawn)
          : `exact author head ${tip} is not an ancestor of ${input.target} and no target commit carries its patches; kept for owner review; branch kept`,
    } as const
    log.write({
      kind: "local-branch-retirement",
      repo,
      branch,
      head: tip,
      actor: input.actor,
      owner: change.submitter,
      issue: change.issue,
      reason: result.reason,
      detail: result.detail,
      outcome: result.outcome,
    })
    if (input.closeBranch === undefined) input.io.stderr(`yrd: ${branch}@${tip} kept: ${result.detail}\n`)
    return result
  }
  const byContent = rebuilt ? await contentProof(git, input.queue) : undefined
  let disposition: LocalBranchRetirement["disposition"] =
    change.componentAuthors === undefined && ancestry
      ? { kind: "merged", base: input.base, target: input.target }
      : {
          kind: "landed",
          target: input.target,
          proof: byContent ?? { kind: "ancestry" },
        }
  if (withdrawn) {
    disposition = ancestry
      ? { kind: "landed", target: input.target, proof: { kind: "ancestry" } }
      : // The withdrawal event keeps the exact tip as a Git parent; its chain is the custody (30683).
        { kind: "closed", target: input.target, store: input.store, queue: input.queue }
  }
  return retireLocalBranch({
    repo,
    git,
    branch,
    tip,
    actor: input.actor,
    owner: change.submitter,
    issue: change.issue,
    reason: withdrawn ? "withdrawn" : ancestry ? "merged" : "merged by content (patch-id)",
    log,
    ...(input.env === undefined
      ? {}
      : { queueRefDelete: byContent === undefined ? { env: input.env } : { hold: byContent.keep } }),
    protections: async () => {
      const history = await readValidatedChangeHistory(input.store, input.queue, branch)
      const current = history.state
      if (
        current.status !== change.status ||
        current.reason !== change.reason ||
        current.commit !== tip ||
        !notifiedOnlySince(history, change.tip, current.tip)
      ) {
        throw new Error(`${branch}: terminal history changed or reopened before root retirement`)
      }
      return (await readBranchProtections(input.io, { repo, branch, tip, issue: change.issue })).protections
    },
    // Attributed submissions have a separate proven component judgment; the old root-only
    // warning remains correct only for submissions that recorded no component authors.
    disposition,
  })
}

const ONLY_BOUND = "only the empty commit that bound it to its issue"

/** Work its branch doesn't show: a commit the environment made while it stood on another branch, or on none. */
async function madeBesides(git: Git, checkout: string, tip: string): Promise<string | undefined> {
  const { commits } = await environmentProvenance(checkout, runnerFor(git).at(checkout))
  const last = commits.findLast((commit) => commit !== tip)
  return last && `its environment also made other commits, the last one ${last}`
}

/** Undefined when the removal doesn't tell of all of them. Its certificate has them; the proof is handed over before. */
async function commitsOnlyComponentsHad(
  commonDirectory: string,
  git: Git,
  tip: string,
  proof: WorktreeRemovalProof | undefined,
): Promise<NonNullable<WorktreeRemovalProof["commits"]>["kept"] | undefined> {
  const noComponents = (await git(["ls-tree", tip, "--", ".gitmodules"])).trim() === ""
  // Git removes a folder without components by itself, so then there is no proof and nothing to ask.
  if (proof === undefined) return noComponents ? [] : undefined
  const retention = retentionOf(proof)
  if (retention?.kind !== "retained") return undefined
  const { commits, files, nestedCheckouts } = JSON.parse(
    readFileSync(retention.manifest, "utf8"),
  ) as WorktreeRemovalProof & Readonly<{ files: Readonly<Record<string, string>> }>
  // Its list leaves out a component's second checkout, and any store without one at the same place in the main repository.
  const heads = Object.keys(files).filter((file) => file.endsWith("/HEAD"))
  const compared =
    (heads.length > 0 || noComponents) && heads.every((file) => existsSync(join(commonDirectory, "modules", file)))
  return compared && !nestedCheckouts?.length ? commits?.kept : undefined
}

/** Retires a branch that never held more than its binding, unless the closed folder had work in a component. */
async function retireUnusedBranch(
  input: Readonly<{
    repo: string
    git: Git
    branch: string
    tip: string
    issue: string | undefined
    target: string
    actor: string
    io: YrdCliIO
    log: LocalBranchRetirement["log"]
    env?: RefDeleteEnvLink
    metadata: Readonly<{ commonDirectory: string }>
    proof: WorktreeRemovalProof | undefined
  }>,
): Promise<LocalBranchRetirementResult> {
  const { repo, git, branch, tip, issue, target, actor, io, log, env, metadata, proof } = input
  return retireLocalBranch({
    repo,
    git,
    branch,
    tip,
    actor,
    issue,
    reason: ONLY_BOUND,
    log,
    ...(env === undefined ? {} : { queueRefDelete: { env } }),
    protections: async () => {
      try {
        const own = await commitsOnlyComponentsHad(metadata.commonDirectory, git, tip, proof)
        const work = own?.map((one) => `a component had a commit of its own, ${one.commit} in ${one.repository}`) ?? [
          "the removal doesn't say whether a component had commits of its own",
        ]
        return [...work, ...(await readBranchProtections(io, { repo, branch, tip, issue })).protections]
      } catch (cause) {
        // The environment is closed all the same: a branch that may stay is no failure of the close.
        return [`what may hold it can't be read: ${cause instanceof Error ? cause.message : String(cause)}`]
      }
    },
    disposition: { kind: "unused", target },
  })
}

/** The existing public store's retention report owns the proof shape. */
export type WorktreeRemovalProof = Parameters<
  NonNullable<NonNullable<Parameters<GitWorktreeStore["remove"]>[1]>["retention"]>["report"]
>[0]

/**
 * What a removal's `--retain` produced, normalised from git-super's proof (#38198, @cto d42f1a10). A copy names its
 * manifest and retention window; a `not-retained` receipt names why a copy was unnecessary and the remote refs that
 * proved it. `undefined` means retention was never requested, which is a different fact and never "not-retained".
 * A proof written by an older git-super still carries top-level `manifest`/`retainUntil`; it reads as `retained`.
 */
export type RetentionRecord =
  // `retainUntil` is absent only on a proof written by an older git-super that recorded no window; the manifest is the
  // fact a reader needs, and a missing window is never a reason to call an otherwise sound proof malformed.
  | Readonly<{ kind: "retained"; manifest: string; retainUntil?: string }>
  | Readonly<{ kind: "not-retained"; reason: string; provedBy: readonly string[] }>

export function retentionOf(proof: WorktreeRemovalProof): RetentionRecord | undefined {
  const shape = proof as Readonly<{
    retention?: unknown
    manifest?: unknown
    retainUntil?: unknown
  }>
  const retention = shape.retention
  if (typeof retention === "object" && retention !== null && "kind" in retention) {
    const record = retention as Record<string, unknown>
    if (record.kind === "retained" && typeof record.manifest === "string") {
      return {
        kind: "retained",
        manifest: record.manifest,
        ...(typeof record.retainUntil === "string" ? { retainUntil: record.retainUntil } : {}),
      }
    }
    if (record.kind === "not-retained" && typeof record.reason === "string" && Array.isArray(record.provedBy)) {
      return {
        kind: "not-retained",
        reason: record.reason,
        provedBy: record.provedBy.filter((ref): ref is string => typeof ref === "string"),
      }
    }
    return undefined
  }
  if (typeof shape.manifest === "string") {
    return {
      kind: "retained",
      manifest: shape.manifest,
      ...(typeof shape.retainUntil === "string" ? { retainUntil: shape.retainUntil } : {}),
    }
  }
  return undefined
}

type CloseBranch = Readonly<{ branch: string; tip: string }>

export type AuthorReleaseOutcome = Readonly<{
  retirement: "complete" | "incomplete"
  root?: LocalBranchRetirementResult
  reasons: readonly string[]
  /** Each retirement that failed, naming its branch@tip and cause; a deliberate keep is a reason only (30642). */
  failed: readonly string[]
}>

export type AuthorRelease = Readonly<{
  /** Best-effort retirement after the native action has released the captured checkout. */
  retireAfterRelease(proof?: WorktreeRemovalProof): Promise<AuthorReleaseOutcome>
  [Symbol.dispose](): void
}>

export type AuthorReleaseResult =
  | Readonly<{ kind: "eligible"; handle: AuthorRelease }>
  | Readonly<{ kind: "none"; reason: string }>
  | Readonly<{ kind: "unreadable"; reason: string; reads: readonly string[] }>

/** Public context adapter; no lifecycle mutation or host policy belongs here. */
export async function prepareAuthorRelease(
  checkout: string,
  io: YrdCliIO,
  options: Readonly<{ process?: Pick<Process, "run">; budget?: CloseExecutionBudget; workdir?: string }> = {},
): Promise<AuthorReleaseResult> {
  return prepareRelease(checkout, io, options)
}

export async function prepareRelease(
  checkout: string,
  io: YrdCliIO,
  options: Parameters<typeof prepareAuthorRelease>[2] & { closeBranch?: CloseBranch },
): Promise<AuthorReleaseResult> {
  const reads: string[] = []
  try {
    if (options.budget !== undefined) closeWorkRemaining(options.budget)
    reads.push(`checkout metadata: ${checkout}`)
    const path = realpathSync(checkout)
    const metadata = await inspectCheckoutGitMetadata(path)
    reads.push(`Git selection: ${path}`)
    const selection = await resolveGitSelection(path, options.process === undefined ? {} : { process: options.process })
    // The common store survives removal of the linked author checkout.
    const git = gitIn(metadata.commonDirectory, options.process, selection)
    reads.push(`native worktree registry: ${metadata.commonDirectory}`)
    const rows = await registeredWorktrees(git)
    const author = rows.find((row) => resolve(row.path) === path)
    if (author === undefined || author.head === undefined) {
      throw new Error(`${path}: no exact native checkout registration and HEAD`)
    }
    const { closeBranch } = options
    if (closeBranch && (author.branch !== closeBranch.branch || author.head !== closeBranch.tip)) {
      throw new Error(`${path}: checkout branch or tip changed before close`)
    }
    if (author.branch === undefined) return { kind: "none", reason: `${path}: detached checkout has no author branch` }
    // Git lists its primary worktree first. Validate its metadata instead of guessing a queue clone.
    const primary = rows[0]
    if (primary === undefined) throw new Error(`${path}: native registry has no primary worktree`)
    reads.push(`primary worktree metadata: ${primary.path}`)
    const primaryMetadata = await inspectCheckoutGitMetadata(primary.path)
    if (
      primaryMetadata.gitDirectory !== metadata.commonDirectory ||
      primaryMetadata.commonDirectory !== metadata.commonDirectory
    ) {
      throw new Error(`${path}: no active primary worktree in captured common store ${metadata.commonDirectory}`)
    }
    const treeGit = gitIn(path, options.process, selection)
    reads.push(`checkout HEAD: ${path}@${author.head}`)
    if ((await refAt(treeGit, "HEAD")) !== author.head) {
      throw new Error(`${path}: native checkout HEAD changed during capture`)
    }
    reads.push(`queue workdir and merged history: ${primary.path} branch ${author.branch}`)
    const workdir = options.workdir ?? (await workdirOf(git, { cwd: primary.path }))
    // hh#44466 part 4: the environment link a queued branch delete carries, read now because close removes it.
    reads.push(`environment open record: ${metadata.gitDirectory}`)
    const opening = readEnvOpenRecord(metadata.gitDirectory)
    const env: RefDeleteEnvLink | undefined =
      opening.status === "recorded"
        ? {
            path,
            admin: basename(metadata.gitDirectory),
            bay: opening.record.bay ?? basename(path),
            openedAt: opening.record.at,
          }
        : undefined
    return await captureAuthorRelease({
      ...(closeBranch === undefined ? {} : { closeBranch }),
      ...(env === undefined ? {} : { env }),
      repo: primary.path,
      git,
      selection,
      branch: author.branch,
      tip: author.head,
      workdir,
      io,
      checkout: path,
      metadata,
      reads,
    })
  } catch (cause) {
    return { kind: "unreadable", reason: `${checkout}: author release capture kept refs: ${String(cause)}`, reads }
  }
}

/** The ONE release sequence used by native close and public host handles:
 * capture exact native identity, recheck its release, then fresh event/ref/store/protection/CAS and custody-first retire.
 */
/**
 * The queue workdir's own clone when it serves the author's origin and holds this queue's
 * records (the service's refresh writes them), else undefined: a clone the service never refreshed knows nothing yet.
 */
async function queueCloneServing(
  workdir: string,
  remote: string,
  url: string,
  queue: string,
  source: Git,
  ownerClose: boolean,
): Promise<string | undefined> {
  const clone = join(workdir, "repo")
  if (!existsSync(clone)) return undefined
  const git = runnerFor(source).at(clone)
  const served = await remoteUrl(git, remote)
  if (served !== url) {
    const github = /^(?:git@github\.com:|https:\/\/github\.com\/)[A-Za-z0-9-]+\/(?!\.*(?:\.git)?$)[\w.-]+$/u
    if (
      !ownerClose ||
      !github.test(url) ||
      !github.test(served) ||
      normalizedRemote(url) !== normalizedRemote(served)
    ) {
      return undefined
    }
  }
  return (await refAt(git, queueRef(queue))) === undefined ? undefined : clone
}

/**
 * How old the queue clone's last fetch is, for a message that read it (@cto 836daa1b F5): a clone the service has not
 * fetched lately may simply not hold a merge yet, so the reader is told which clone it was and how stale.
 */
async function cloneFetchAge(clone: string, selection: Parameters<typeof gitIn>[2]): Promise<string> {
  const fetchHead = resolve(
    clone,
    (await gitIn(clone, undefined, selection)(["rev-parse", "--git-path", "FETCH_HEAD"])).trim(),
  )
  if (!existsSync(fetchHead)) return `never fetched (no ${fetchHead})`
  const at = statSync(fetchHead).mtime
  return `last fetched ${Math.max(0, Math.round((Date.now() - at.getTime()) / 1000))} s ago, at ${at.toISOString()}`
}

export async function previewCloseBranch(
  input: CloseBranch &
    Readonly<{
      git: ReturnType<typeof gitIn>
      repo: string
      checkout: string
      workdir: string
      io: YrdCliIO
      preserve: boolean
      certified: boolean
      budget?: CloseExecutionBudget
    }>,
) {
  const { branch, tip, git, repo, workdir, io } = input
  let snapshot: { main: string; asOf: string | null } | undefined
  const reading = () => (snapshot ? ` by the local copy of main from ${snapshot.asOf ?? "an unrecorded time"}` : "")
  const unknown = (reason: string) => {
    io.stderr(`yrd: can't say before the real close whether the branch goes (${branch})${reading()}. ${reason}\n`)
    return { branch, tip, outcome: "unknown", reason, ...snapshot }
  }
  if (!input.certified) return unknown("The real close would queue a request.")
  try {
    const queue = await originHead(git, "origin", true)
    if (queue !== "main") return unknown(`The queue targets ${queue}, so ancestry on main is unproved.`)
    const url = await remoteUrl(git, "origin")
    const clone = await queueCloneServing(workdir, "origin", url, "main", git, true)
    const local = clone === undefined ? git : git.at(clone)
    const ref = clone === undefined ? "refs/remotes/origin/main" : "refs/heads/main"
    const main = await refAt(local, ref)
    if (!main) return unknown(`No local copy at ${ref}.`)
    const entry = await local(["reflog", "show", "-1", "--date=iso-strict", "--format=%H %gD", ref])
    const asOf = entry.startsWith(`${main} `) ? /@\{([^}]+)\}/u.exec(entry)?.[1] : undefined
    snapshot = { main, asOf: asOf ?? null }
    const store = createLocalEventStore(clone ?? repo, local.selection, local.backend)
    const { history } = await readBranchHistory(store, "main", branch)
    const change = history?.state
    const withdrawn = change?.status === "cancelled" && change.reason === "withdrawn"
    const keep = (reason: string) => {
      io.stderr(`yrd: would keep the branch ${branch}${reading()}, because ${reason}. The real close asks again.\n`)
      return { branch, tip, outcome: "would-keep", reason, ...snapshot }
    }
    if (input.preserve) return keep("the close would preserve work")
    const issue = change ? change.issue : await onlyBoundTo(git, main, branch, tip)
    if (!change && issue === undefined) {
      if (!(await isAncestor(git, tip, main))) return keep(offMainReason(tip, false))
      return unknown("No local submission history.")
    }
    const besides = change ? undefined : await madeBesides(git, input.checkout, tip)
    if (besides !== undefined) return keep(besides)
    if (change && !withdrawn && change.status !== "merged") return keep(`the change is ${change.status}`)
    if (change && change.commit !== tip) return keep("the tip differs from the submission")
    for (const row of await registeredWorktrees(git)) {
      if (resolve(row.path) === input.checkout) continue
      if (row.branch === branch) return keep(`the branch is checked out at ${row.path}`)
      const operation = row.branch === undefined && worktreeOperationBranch(row.path)
      if (operation && operation.branch === branch) {
        return keep(`${operation.operation} holds the branch at ${row.path}`)
      }
    }
    const rebuilt = change !== undefined && !(await isAncestor(local, tip, main))
    if (rebuilt && (withdrawn || !(await patchEquivalentOffTarget(local, main, tip)))) {
      return keep(offMainReason(tip, withdrawn))
    }
    const noName = rebuilt ? await droppedRefRefusal(git, queue, branch) : undefined
    if (noName !== undefined) return keep(noName)
    const holds = await readBranchProtections(io, { repo, branch, tip, issue }, input.budget)
    if (holds.protections.length) return keep(holds.protections.join(", "))
    const reason = rebuilt
      ? `${REBUILT}; ${localCustodyRef(queue, branch)} keeps the commit`
      : change
        ? "on main"
        : ONLY_BOUND
    const unless = change ? "" : ", unless a component has commits of its own"
    io.stderr(
      `yrd: would also delete the local branch ${branch} (${tip}, ${reason})${reading()}${unless}. The real close asks again.\n`,
    )
    return { branch, tip, outcome: "would-delete", reason, ...snapshot }
  } catch (error) {
    return unknown(error instanceof Error ? error.message : String(error))
  }
}

async function captureAuthorRelease(
  input: Readonly<{
    closeBranch?: CloseBranch
    repo: string
    git: Git
    selection: GitSelection
    branch: string
    tip: string
    workdir: string
    io: YrdCliIO
    checkout: string
    metadata: Readonly<{ gitDirectory: string; commonDirectory: string }>
    reads: string[]
    env?: RefDeleteEnvLink
  }>,
): Promise<AuthorReleaseResult> {
  const { branch, tip } = input
  const remote = "origin"
  const queue = await originHead(input.git, remote)
  if (input.closeBranch && queue !== "main") {
    return { kind: "none", reason: `the queue targets ${queue}, so ancestry on main is unproved` }
  }
  const url = await remoteUrl(input.git, remote)
  // #42832: a read never fetches what the queue's own clone already holds (@cto b9269c70). Merged history and the
  // queue tip are the queue's records, so when its clone serves this remote they are read there; a seat whose git
  // routes the remote to a refusal (hh) would otherwise report every successful release as a fetch failure. With no
  // such clone on this host, the remote is read as before and fails loud there.
  const servingClone = () =>
    queueCloneServing(input.workdir, remote, url, queue, input.git, input.closeBranch !== undefined)
  const queueClone = await servingClone()
  const historySource =
    queueClone === undefined
      ? url
      : `${queueClone} (the queue's own clone of ${url}, ${await cloneFetchAge(queueClone, input.selection)})`
  input.reads.push(`merged event history: ${historySource}#${queue} branch ${branch}`)
  // #40878 (@cto post-merge review c49c746c): the runner's backend, so this queue-path store uses the queue's env, never process.env.
  const store = createEventStore(input.repo, queueClone ?? url, input.selection, runnerFor(input.git).backend)
  const change = (await readBranchHistory(store, queue, branch)).history?.state
  const none: AuthorReleaseResult = {
    kind: "none",
    reason: input.closeBranch
      ? `the branch has ${change?.status ?? "no submitted"} history on main`
      : `${historySource}#${queue}: ${branch} has ${change?.status ?? "no submitted"} history; no merged or withdrawn author ref to retire`,
  }
  if (change !== undefined) {
    if (change.status !== "merged" && !(change.status === "cancelled" && change.reason === "withdrawn")) return none
    if (change.commit !== tip || (await refAt(input.git, `refs/heads/${branch}`)) !== tip) {
      throw new Error(`${branch}@${tip}: checkout no longer matches its merged submission and local ref`)
    }
  }
  // Measured against its own parent: that asks the branch's log alone. The target is read only for a branch that may go.
  const boundTo =
    change === undefined && queue === "main" ? await onlyBoundTo(input.git, `${tip}^`, branch, tip) : undefined
  if (change === undefined && boundTo === undefined) return none
  const besides = change === undefined ? await madeBesides(input.git, input.checkout, tip) : undefined
  if (besides !== undefined) return { kind: "none", reason: besides }
  input.reads.push(`queue custody: ${store.remote}#${queue}`)
  const target = await readRemoteCommit(input.git, store.remote, `refs/heads/${queue}`)
  if (target === undefined) throw new Error(`${branch}: ${store.remote}#${queue} is missing; branch kept`)
  const log = openLog(join(input.workdir, "logs"))
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    try {
      log.finish()
    } catch (cause) {
      input.io.stderr(`yrd: ${branch}: release journal could not finish: ${String(cause)}\n`)
    }
  }
  try {
    log.write({
      kind: "run",
      command: "author release",
      target: `${store.remote}#${queue}`,
    })
    log.write({ kind: "queue", queue: `${store.remote}#${queue}` })
    let base = tip
    if (change?.status === "merged" && change.componentAuthors?.length) {
      if (change.merge === undefined) throw new Error(`${branch}: merged history has no component landing commit`)
      const parent = await refAt(input.git, `${change.merge}^1`)
      if (parent === undefined) throw new Error(`${branch}: landing ${change.merge} has no readable parent`)
      base = parent
    }
    const captured = { ...input, branch, base, target, store, queue, log }
    const authors = change?.status === "merged" ? await captureMergedComponentAuthors({ ...captured, change }) : []
    if (change?.status !== "merged" && change?.componentAuthors?.length) {
      input.io.stderr(`yrd: ${branch}: withdrawn component authors kept; no merged component landing was proved\n`)
    }
    let used = false
    let disposed = false
    return {
      kind: "eligible",
      handle: {
        async retireAfterRelease(proof) {
          if (disposed || used) {
            const error = new Error(
              `${branch}: author release handle ${disposed ? "was disposed" : "was already used"}`,
            )
            error.name = disposed ? "AuthorReleaseDisposed" : "AuthorReleaseAlreadyUsed"
            throw error
          }
          used = true
          let attempted = false
          try {
            const current = (await registeredWorktrees(input.git)).find((row) => resolve(row.path) === input.checkout)
            if (current !== undefined) {
              const metadata = await inspectCheckoutGitMetadata(input.checkout)
              if (
                metadata.commonDirectory !== input.metadata.commonDirectory ||
                metadata.gitDirectory !== input.metadata.gitDirectory
              ) {
                throw new Error(
                  `${input.checkout}: registered checkout metadata changed; released identity is unreadable`,
                )
              }
              if (current.branch === branch && current.head === tip) {
                throw new Error(
                  `${input.checkout}: still bound to captured ${branch}@${tip}; native release has not completed`,
                )
              }
            }
            if ((await inspectCheckoutGitMetadata(input.repo)).commonDirectory !== input.metadata.commonDirectory) {
              throw new Error(`${input.repo}: primary repository identity changed after capture`)
            }
            if (
              input.closeBranch &&
              queueClone &&
              ((await remoteUrl(input.git, remote)) !== url || (await servingClone()) !== queueClone)
            ) {
              throw new Error(`${branch}: the local queue no longer matches the original repository`)
            }
            const freshTarget = await readRemoteCommit(input.git, store.remote, `refs/heads/${queue}`)
            if (freshTarget === undefined) {
              throw new Error(`${store.remote}#${queue}: queue custody became unreadable after release`)
            }
            const actor = globalThis.process.env.YRD_DEFAULT_SUBMITTER?.trim() || "yrd"
            attempted = true
            const componentResult = await retireMergedComponentAuthors({
              ...captured,
              authors,
              actor,
              proofs: proof === undefined ? [] : [proof],
            })
            const root = change
              ? await retireMergedRootAuthor({ ...captured, change, target: freshTarget, actor })
              : await retireUnusedBranch({ ...captured, issue: boundTo, target: freshTarget, actor, proof })
            if (!input.closeBranch && root.outcome === "removed") {
              const kept =
                root.event !== undefined
                  ? `tip kept in ${root.event.ref} (event ${root.event.tip.slice(0, 12)})`
                  : (root.held ?? root.archiveRef) !== undefined
                    ? `tip kept in ${root.held ?? root.archiveRef}`
                    : change === undefined
                      ? "there was nothing to keep"
                      : `tip is on ${queue} at ${freshTarget.slice(0, 12)}`
              input.io.stderr(`yrd: branch ${branch}@${tip} removed (${root.reason}); ${kept}\n`)
            }
            // hh#44466 part 4: a sandboxed delete is queued, never reported deleted; the updater decides and logs it.
            if (!input.closeBranch && root.outcome === "queued") {
              input.io.stderr(`yrd: branch ${branch}@${tip} ${root.detail ?? root.reason}\n`)
            }
            if (
              !input.closeBranch &&
              root.outcome !== "removed" &&
              root.outcome !== "queued" &&
              !(root.outcome === "kept" && root.reason === "unreached")
            ) {
              input.io.stderr(
                `yrd: ${branch}@${tip} ${root.outcome === "failed" ? "retirement failed; inspect ref and custody" : "kept after release"}: ${root.detail ?? root.reason}\n`,
              )
            }
            const rootIncomplete = root.outcome === "failed"
            const receipt = input.closeBranch
              ? {
                  root:
                    change && root.outcome === "removed"
                      ? {
                          ...root,
                          reason: root.held === undefined ? "on main" : `${REBUILT}; ${root.held} keeps the commit`,
                        }
                      : root,
                }
              : {}
            if (componentResult.incomplete.length > 0 || rootIncomplete) {
              return {
                ...receipt,
                retirement: "incomplete",
                reasons: [...componentResult.incomplete, ...(rootIncomplete ? [root.detail ?? root.reason] : [])],
                failed: [
                  ...componentResult.failed,
                  ...(rootIncomplete ? [`${branch}@${tip}: ${root.detail ?? root.reason}`] : []),
                ],
              }
            }
            return { ...receipt, retirement: "complete", reasons: [], failed: [] }
          } catch (cause) {
            const outcome = attempted ? "retirement incomplete; inspect ref and custody" : "kept before retirement"
            input.io.stderr(`yrd: ${branch}@${tip} ${outcome}: ${String(cause)}\n`)
            try {
              log.write({
                kind: "warning",
                branch,
                scope: "local-branch-retirement",
                reason: `${outcome}: ${String(cause)}`,
              })
            } catch (journalCause) {
              input.io.stderr(`yrd: ${branch}: release warning journal failed: ${String(journalCause)}\n`)
            }
            return {
              retirement: "incomplete",
              reasons: [`${outcome}: ${String(cause)}`],
              // Before the attempt the branch was kept on purpose; after it, a throw left the retirement half done.
              failed: attempted ? [`${branch}@${tip}: ${outcome}: ${String(cause)}`] : [],
            }
          }
        },
        [Symbol.dispose]() {
          disposed = true
          finish()
        },
      },
    }
  } catch (cause) {
    finish()
    throw cause
  }
}

type AuthorStore = Readonly<{
  path: string
  branch: string
  tip: string
  landing: string
  remote: string
  commonDirectory: string
  rootCommonDirectory: string
  rootGitDirectory: string
  rootCheckout: string
  rootBranch: string
  rootTip: string
  rootEventTip: string
  issue?: string
  owner?: string
}>

/** Capture native author stores before environment cleanup removes their checkout metadata.
 * The existing moved-pin collector owns recursive declaration and pin reads.
 */
export async function captureMergedComponentAuthors(
  input: Readonly<{
    repo: string
    git: Git
    selection: GitSelection
    env?: NodeJS.ProcessEnv
    branch: string
    change: EventChange
    base: string
    target: string
    log: LocalBranchRetirement["log"]
    /**
     * #42288: the pass's one read of git's worktree registry. A startup pass captures for every merged environment
     * branch (232 in one lifetime), and a full `git worktree list` per branch spent most of its 7.5 minutes. The
     * snapshot can be stale by the time a branch is reached; the HEAD re-read below refuses a checkout that moved.
     */
    readRegistry?: () => ReturnType<typeof registeredWorktrees>
  }>,
): Promise<readonly AuthorStore[]> {
  const { change, branch, log } = input
  if (change.componentAuthors === undefined || change.componentAuthors.length === 0) return []
  const kept = (reason: string) => log.write({ kind: "warning", branch, scope: "local-branch-retirement", reason })
  const roots = (await (input.readRegistry?.() ?? registeredWorktrees(input.git))).filter(
    (row) => row.branch === branch && row.head === change.commit,
  )
  const root = roots[0]
  if (roots.length !== 1 || root === undefined || change.commit === undefined) {
    kept(
      `Component authors kept: ${branch}@${change.commit ?? "missing"} has ${roots.length} native author checkout matches in ${input.repo}; no queue-clone fallback`,
    )
    return []
  }
  const metadata = await inspectCheckoutGitMetadata(root.path)
  if (metadata.commonDirectory !== (await inspectCheckoutGitMetadata(input.repo)).commonDirectory) {
    throw new Error(`native author checkout ${root.path} changed repository identity`)
  }
  if (change.tip === undefined) throw new Error(`merged change ${branch} has no event tip`)
  const rootGit = gitIn(root.path, undefined, input.selection, { env: input.env })
  if ((await refAt(rootGit, "HEAD")) !== change.commit) {
    throw new Error(`native author checkout ${root.path} advanced during capture`)
  }
  const pins = await collectMovedGitlinks(rootGit, root.path, input.base, change.merge ?? input.target)
  const captured: AuthorStore[] = []
  for (const author of change.componentAuthors) {
    try {
      const pin = pins.find((pin) => pin.path === author.path)
      if (pin === undefined) throw new Error(`no moved landing gitlink for ${author.path}`)
      if ((await refAt(pin.child, `refs/heads/${author.branch}`)) !== author.tip) {
        throw new Error(`author ref ${author.branch} no longer names submitted tip ${author.tip}`)
      }
      if (!(await isAncestor(pin.child, author.tip, pin.sha))) {
        throw new Error(`landing ${pin.sha} does not retain submitted tip ${author.tip}`)
      }
      const child = await inspectCheckoutGitMetadata(pin.checkout)
      captured.push({
        ...author,
        landing: pin.sha,
        remote: pin.remote,
        commonDirectory: child.commonDirectory,
        rootCommonDirectory: metadata.commonDirectory,
        rootGitDirectory: metadata.gitDirectory,
        rootCheckout: root.path,
        rootBranch: branch,
        rootTip: change.commit,
        rootEventTip: change.tip,
        issue: change.issue,
        owner: change.submitter,
      })
    } catch (cause) {
      kept(`Component author ${author.path} ${author.branch}@${author.tip} kept: ${String(cause)}`)
    }
  }
  return captured
}

/** An active primary materialization must still belong to the trusted root registry.
 * A copied retained store or a borrower alone does not establish mutable custody.
 */
async function activeAuthorCheckout(
  author: AuthorStore,
  selection: GitSelection,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const storeGit = gitIn(author.commonDirectory, undefined, selection, { env })
  const checkout = realpathSync((await storeGit(["rev-parse", "--show-toplevel"])).trim())
  const metadata = await inspectCheckoutGitMetadata(checkout)
  if (metadata.commonDirectory !== author.commonDirectory || metadata.gitDirectory !== author.commonDirectory) {
    throw new Error(
      `no independent active primary checkout for ${author.commonDirectory}; retained snapshots and borrowers remain unchanged`,
    )
  }
  const parent = author.path.split("/").reduce((path) => dirname(path), checkout)
  if (realpathSync(join(parent, author.path)) !== checkout) {
    throw new Error(`primary checkout ${checkout} does not match component path ${author.path}`)
  }
  const rootGit = gitIn(author.rootCommonDirectory, undefined, selection, { env })
  const roots = await registeredWorktrees(rootGit)
  if (!roots.some((row) => resolve(row.path) === parent)) {
    throw new Error(`primary component checkout ${checkout} has no surviving native root registration`)
  }
  if ((await inspectCheckoutGitMetadata(parent)).commonDirectory !== author.rootCommonDirectory) {
    throw new Error(`primary component root ${parent} changed repository identity`)
  }
  return checkout
}

/** The landing and native release callers share exact captured candidates and custody judgment. */
export async function retireMergedComponentAuthors(
  input: Readonly<{
    authors: readonly AuthorStore[]
    selection: GitSelection
    env?: NodeJS.ProcessEnv
    actor: string
    io: YrdCliIO
    log: LocalBranchRetirement["log"]
    store: QueueLocation
    queue: string
    proofs?: readonly WorktreeRemovalProof[]
  }>,
): Promise<Readonly<{ incomplete: readonly string[]; failed: readonly string[] }>> {
  const incomplete: string[] = []
  const failed: string[] = []
  for (const author of input.authors) {
    try {
      const modules = join(author.rootGitDirectory, "modules")
      const inside = relative(modules, author.commonDirectory)
      // A primary root's modules survive; only a linked root's private admin store ends on close.
      if (
        author.rootGitDirectory !== author.rootCommonDirectory &&
        inside !== "" &&
        inside !== ".." &&
        !inside.startsWith(`..${sep}`) &&
        !isAbsolute(inside)
      ) {
        const proof = input.proofs?.find((candidate) => resolve(candidate.path) === resolve(author.rootCheckout))
        // 39471: the refusal names what it kept and where, and the command that writes the proof it looked for; a
        // bare "no sealed proof" left the caller unable to tell which store, checkout or tip the close preserved.
        if (proof === undefined) {
          throw new Error(
            `root-owned component store kept: no sealed proof for ${author.rootCheckout}@${author.rootTip} (store ${author.commonDirectory}); a proof is written by \`git super worktree remove <path> --retain <directory>\` when a removal retains a sealed copy, and this close recorded none`,
          )
        }
        if (proof.head !== author.rootTip || resolve(proof.modules) !== resolve(modules) || proof.retained === null) {
          throw new Error(
            `root-owned component store kept: removal proof identity does not match ${author.rootCheckout}@${author.rootTip}`,
          )
        }
        // #38198: the sealed copy's manifest comes from the proof's retention record; a `not-retained` receipt has
        // no copy to seal, so this component store cannot be kept and the close refuses rather than assuming.
        const retention = retentionOf(proof)
        if (retention?.kind !== "retained") {
          throw new Error(`${proof.path}: this removal proof records no retained copy for ${author.rootCheckout}`)
        }
        const manifest = retention.manifest
        const sealed = await verifyRetainedCopy({ ...proof, manifest }, author.rootCommonDirectory)
        if (sealed.status !== "ok") {
          throw new Error(`root-owned component store kept: sealed proof ${manifest} failed: ${JSON.stringify(sealed)}`)
        }
        const retained = realpathSync(proof.retained)
        const copiedStore = realpathSync(join(retained, inside))
        const copiedInside = relative(retained, copiedStore)
        if (
          copiedInside === "" ||
          copiedInside === ".." ||
          copiedInside.startsWith(`..${sep}`) ||
          isAbsolute(copiedInside)
        ) {
          throw new Error(`root-owned component store kept: ${copiedStore} is outside sealed copy ${retained}`)
        }
        const git = gitIn(copiedStore, undefined, input.selection, { env: input.env })
        // Like GitSuper's retained reader, --bare avoids the sealed config's vanished core.worktree.
        const finalTip = (
          await git(["--bare", "for-each-ref", "--format=%(objectname)", `refs/heads/${author.branch}`])
        ).trim()
        const unchanged = await verifyRetainedCopy({ ...proof, manifest }, author.rootCommonDirectory)
        if (unchanged.status !== "ok") {
          throw new Error(
            `root-owned component store kept: sealed proof changed while reading ${manifest}: ${JSON.stringify(unchanged)}`,
          )
        }
        if (finalTip !== author.tip) {
          throw new Error(
            `root-owned component store kept: final ref refs/heads/${author.branch} advanced or absent; captured ${author.tip}, sealed ${finalTip || "absent"}; proof ${manifest}`,
          )
        }
        const reason = `ended with its root: refs/heads/${author.branch}@${author.tip}; landing ${author.landing}; sealed proof ${manifest}; retain until ${retention.retainUntil ?? "unrecorded"}`
        input.io.stderr(`yrd: component ${author.path} ${reason}\n`)
        input.log.write({ kind: "observation", branch: author.branch, scope: "local-branch-retirement", reason })
        continue
      }
      const repo = await activeAuthorCheckout(author, input.selection, input.env)
      const git = gitIn(repo, undefined, input.selection, { env: input.env })
      // One fresh default-branch read per action. Unreadable authority is caught below before custody changes.
      let defaultBranch: string
      try {
        defaultBranch = await remoteHead(git, author.remote)
      } catch (cause) {
        throw new Error(`protected component default unreadable in ${repo} from ${author.remote}: ${String(cause)}`)
      }
      const target = await readRemoteCommit(git, author.remote, "refs/heads/main")
      if (target === undefined) throw new Error(`${repo} has no ${author.remote}#main`)
      const retire = createLandedBranchRetirement({
        repo,
        git,
        selection: input.selection,
        remote: author.remote,
        target,
        targetRef: "refs/heads/main",
      })
      const result = await retire({
        path: author.path,
        landings: [],
        branch: author.branch,
        tip: author.tip,
        actor: input.actor,
        owner: author.owner,
        issue: author.issue,
        reason: "merged",
        log: input.log,
        protections: async () => {
          if (author.branch === "main" || author.branch === defaultBranch) {
            return [`protected component target/default branch ${author.branch} in ${repo} from ${author.remote}`]
          }
          await activeAuthorCheckout(author, input.selection, input.env)
          const history = await readValidatedChangeHistory(input.store, input.queue, author.rootBranch)
          const state = history.state
          if (
            state.status !== "merged" ||
            state.commit !== author.rootTip ||
            !notifiedOnlySince(history, author.rootEventTip, state.tip)
          ) {
            throw new Error(`root change ${author.rootBranch} changed or reopened since author capture`)
          }
          const rootGit = gitIn(author.rootCommonDirectory, undefined, input.selection, { env: input.env })
          if ((await refAt(rootGit, `refs/heads/${author.rootBranch}`)) !== author.rootTip) {
            throw new Error(`root author ${author.rootBranch} advanced since capture`)
          }
          return [
            ...(
              await readBranchProtections(input.io, {
                repo,
                branch: author.branch,
                tip: author.tip,
                issue: author.issue,
              })
            ).protections,
            ...(
              await readBranchProtections(input.io, {
                repo: author.rootCommonDirectory,
                branch: author.rootBranch,
                tip: author.rootTip,
                issue: author.issue,
              })
            ).protections,
          ]
        },
      })
      if (result.outcome !== "removed") {
        const reason = `${author.path} ${result.outcome === "failed" ? "retirement failed; inspect ref and custody" : "kept"}: ${result.detail ?? result.reason}`
        incomplete.push(reason)
        if (result.outcome === "failed") {
          failed.push(`${author.path} ${author.branch}@${author.tip}: ${result.detail ?? result.reason}`)
        }
        input.io.stderr(
          `yrd: component ${author.path} ${author.branch}@${author.tip} ${result.outcome === "failed" ? "retirement failed; inspect ref and custody" : "kept"}: ${result.detail ?? result.reason}\n`,
        )
        input.log.write({
          kind: "warning",
          branch: author.branch,
          scope: "local-branch-retirement",
          reason,
        })
      }
    } catch (cause) {
      const reason = `${author.path} ${author.branch}@${author.tip} retirement incomplete; inspect ref and custody: ${String(cause)}`
      incomplete.push(reason)
      input.io.stderr(`yrd: component ${reason}\n`)
      input.log.write({
        kind: "warning",
        branch: author.branch,
        scope: "local-branch-retirement",
        reason,
      })
    }
  }
  return { incomplete, failed }
}

type LandingPin = Readonly<{ event: string; path: string; tip: string }>
type LandedCandidate = Omit<LocalBranchRetirement, "repo" | "git" | "disposition" | "reason"> &
  Readonly<{
    path: string
    landings: readonly LandingPin[]
    reason?: string
    local?: boolean
    origin?: boolean
  }>

/** One store's origin-custody judgment, shared by explicit landing candidates and manual issue selection.
 * Selection stays with the caller; this operation never enumerates or guesses author branches.
 * A store without `queue` is a component's: it has no chain and no ending event that keeps the exact commit, so
 * only ancestry lets its branch go, never equal patches (48697).
 */
export function createLandedBranchRetirement(
  store: Readonly<{
    repo: string
    git: Git
    selection: GitSelection
    remote: string
    target: string
    targetRef: string
    queue?: string
  }>,
) {
  return async (
    candidate: LandedCandidate,
  ): Promise<
    Omit<LocalBranchRetirementResult, "archiveRef"> & {
      archiveRef?: string
      /** What held the tip when it was removed: main (ancestry), or the ending event that keeps it. */
      custody?: "main" | "event"
      event?: Readonly<{ ref: string; tip: string }>
    }
  > => {
    const { repo, git, target } = store
    const { path: _path, landings: _landings, reason, local = true, origin = false, ...retirement } = candidate
    const remoteTip = origin ? await readRemoteCommit(git, store.remote, `refs/heads/${candidate.branch}`) : undefined
    if (remoteTip !== undefined && remoteTip !== candidate.tip) {
      return {
        outcome: "kept",
        reason: "moved",
        detail: `origin branch moved: expected ${candidate.tip}, found ${remoteTip}`,
      }
    }
    if (origin) {
      const reasons = await candidate.protections()
      if (reasons.length > 0) return { outcome: "kept", reason: "held", detail: reasons.join("; ") }
    }
    const ancestry = await isAncestor(git, candidate.tip, target)
    // A rebuilt landing (re-landed as its own commits) carries no ancestry link, but every commit the target
    // lacks from the tip has a patch-equivalent commit in its history (34265). A commit with no patch — an empty
    // or graph-only one — and a multi-commit squash are not proved by per-commit matches, so both stay unique;
    // tree equality alone never licenses a retirement (29450).
    const component = store.queue === undefined
    const proof = ancestry
      ? { kind: "ancestry" as const }
      : store.queue !== undefined && (await patchEquivalentOffTarget(git, target, candidate.tip))
        ? await contentProof(git, store.queue)
        : undefined
    if (proof === undefined) {
      return {
        outcome: "kept",
        reason: "unreached",
        detail: `exact branch head ${candidate.tip} is not an ancestor of target ${target}${component ? "" : " and no target commit carries its patches"}; kept for owner review`,
      }
    }
    const landedNote = ancestry ? "landed by ancestry" : "landed by content (patch-id)"
    const landed = local
      ? await retireLocalBranch({
          ...retirement,
          repo,
          git,
          reason: reason ?? landedNote,
          disposition: { kind: "landed", target, proof },
        })
      : {
          outcome: candidate.dryRun ? ("eligible" as const) : ("removed" as const),
          reason: reason ?? landedNote,
        }
    let ending: Awaited<ReturnType<typeof drop>> | undefined
    if (origin && !candidate.dryRun && landed.outcome === "removed" && remoteTip !== undefined) {
      // #40878 B3 (@cto 5c2f8c30): the queue's own runner's backend, so the origin retirement uses the queue's env.
      const eventStore = createEventStore(repo, store.remote, store.selection, runnerFor(store.git).backend)
      if (store.queue !== undefined) {
        ending = await drop(eventStore, {
          queue: store.queue,
          branch: candidate.branch,
          by: candidate.actor,
          retire: { tip: candidate.tip },
          note: reason ?? landedNote,
          protections: () => candidate.protections(),
        })
      } else {
        await retireOriginBranch(eventStore, {
          branch: candidate.branch,
          head: candidate.tip,
          authority: { kind: "published-main", ref: store.targetRef, tip: target },
          protections: () => candidate.protections(),
        })
      }
      candidate.log.write({
        kind: "observation",
        branch: candidate.branch,
        scope: "branch-retirement",
        reason:
          ending === undefined
            ? `${repo}: retired origin ${candidate.branch}@${candidate.tip}; ${store.targetRef}@${target} contains its exact tip`
            : ending.main === undefined
              ? `${repo}: retired origin ${candidate.branch}@${candidate.tip}; kept by event ${ending.event}`
              : `${repo}: retired origin ${candidate.branch}@${candidate.tip}; kept by published main ${ending.main.ref}@${ending.main.tip}; event ${ending.event}`,
      })
    }
    return {
      ...landed,
      ...(origin && !local && remoteTip === undefined && !candidate.dryRun
        ? { detail: `already retired: origin ${candidate.branch} is absent; this run deleted no ref` }
        : {}),
      custody: ending === undefined ? "main" : "event",
      ...(ending === undefined || store.queue === undefined
        ? {}
        : {
            event: { ref: changesRef(store.queue, candidate.branch), tip: ending.event },
          }),
    }
  }
}

/** Who may retire a change's tip without an explicit withdrawal call (30683, 30999): its recorded submitter, the
 * seat that ended it, and the queue's declared runner. */
export function retirementActors(
  input: Readonly<{
    state: Pick<EventChange, "submitter" | "ending">
    events: readonly Readonly<{ id: string; props: readonly (readonly [string, string])[] }>[]
    queue: string
  }>,
): readonly string[] {
  const ending = input.events.find((event) => event.id === input.state.ending?.id)
  return [
    input.state.submitter,
    ending?.props.find(([key]) => key === "By")?.[1],
    ...yrdQueueRunnerDeclarations.filter((row) => row.queue.base === input.queue).map((row) => row.owner),
  ].filter((actor): actor is string => actor !== undefined && actor.trim() !== "")
}

/**
 * In words, who discarded a tip and what the chain recorded for it. A caller outside the change's own actors is not
 * refused — an explicit discard with a reason is their call — but the dropped event and its receipt both carry this
 * sentence, so a seat whose branch name vanished can find who and why from the change chain alone (33188 follow-up,
 * @cto 2026-11-10). Undefined when the caller is one of the change's own actors.
 */
export function discardActorNote(
  input: Readonly<{
    by: string
    queue: string
    history?: Readonly<{
      state: Pick<EventChange, "submitter" | "ending">
      events: readonly Readonly<{ id: string; props: readonly (readonly [string, string])[] }>[]
    }>
  }>,
): string | undefined {
  const state = input.history?.state
  const recorded = state?.submitter?.trim()
  if (state === undefined) return `discarded by ${input.by}; this branch has no change record`
  if (retirementActors({ state, events: input.history?.events ?? [], queue: input.queue }).includes(input.by)) {
    return undefined
  }
  return `discarded by ${input.by}; ${
    recorded === undefined || recorded === ""
      ? "the change records no submitter"
      : `the change was recorded for ${recorded}`
  }`
}

/**
 * The next step for a branch drop keeps because it moved past its recorded change tip (29579). When the target already
 * holds the current tip, as after a fast-forward to it while verifying, nothing is lost by moving the branch back to
 * the recorded tip, after which the same drop retires it (a `--local` one with `--tip` at that recorded tip);
 * otherwise the branch holds work the target lacks. Wanted work can be submitted; withdrawn or superseded work uses
 * the explicit local discard route, whose dropped event keeps the exact tip before its local name is removed.
 * An unanswerable ancestry read is named, never guessed.
 */
export async function advancedCure(
  git: Git,
  repo: string,
  branch: string,
  head: string,
  recorded: string,
  target: string,
  targetLabel: string,
  local: boolean,
): Promise<string> {
  let held: boolean
  try {
    held = await isAncestor(git, head, target)
  } catch (error) {
    return `; whether ${targetLabel} holds ${head} is unknown (${error instanceof Error ? error.message : String(error)})`
  }
  if (!held) {
    return (
      `; it holds commits ${targetLabel} lacks: submit only wanted work; ` +
      "for withdrawn or superseded work, run yrd drop --help for --local --discard, " +
      "which records the exact tip before removing its local name"
    )
  }
  return (
    `; ${targetLabel} already holds ${head}, so nothing is lost: move the branch back with ` +
    `git -C ${shellQuote(repo)} update-ref ${shellQuote(`refs/heads/${branch}`)} ${shellQuote(recorded)} ${shellQuote(head)}, then ` +
    (local ? `rerun with --tip ${recorded}` : "rerun this drop")
  )
}

/** What the owner's advanced drop records beside the head it keeps: the recorded commit, the ending it follows, the
 * count and the target. */
export type AdvancedRecord = Readonly<
  { recorded: string; ended: "cancelled" | "merged" | "failed" } & Omit<AdvancedDrop, "tip">
>

/** The advanced-drop check and ordinary drop receipts count against the same observed target. */
export async function dropCommitCount(git: Git, head: string, target: string): Promise<number> {
  const raw = (await git(["rev-list", "--count", `${target}..${head}`])).trim()
  const count = /^\d+$/u.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`invalid unique-commit count for ${target}..${head}: ${JSON.stringify(raw)}`)
  }
  return count
}

/**
 * The owner's local drop of a branch that advanced past its recorded change tip (30683). Only the change's
 * submitter, the seat that ended it, or the seat that owns its queue may drop it, with a nonempty reason, and only
 * when the target provably lacks commits the tip holds. Anything else keeps the advanced refusal and its cure, and
 * an unknown ancestry or count refuses by name.
 * A queue-backed root branch reached through `--discard` states the same withdrawal as an owner decision, so the
 * recorded submitter gate does not apply; the dropped event still keeps the exact tip (33188).
 */
export async function advancedDrop(
  git: Git,
  input: Readonly<{
    repo: string
    branch: string
    head: string
    history: Readonly<{
      state: EventChange
      events: readonly Readonly<{ id: string; props: readonly (readonly [string, string])[] }>[]
    }>
    queue: string
    target: string
    targetLabel: string
    by: string
    reason?: string
    /** Explicit local withdrawal of a withdrawn change's advanced tip; the tip is still journalled. */
    discard?: true
  }>,
): Promise<Readonly<{ advanced: AdvancedRecord }> | Readonly<{ detail: string }>> {
  const { state, events } = input.history
  const recorded = state.commit
  if (recorded === undefined) throw new Error(`${input.branch}: an advanced drop needs a recorded change tip`)
  const refusal = async (): Promise<Readonly<{ detail: string }>> => ({
    detail: await advancedCure(
      git,
      input.repo,
      input.branch,
      input.head,
      recorded,
      input.target,
      input.targetLabel,
      true,
    ),
  })
  let held: boolean
  try {
    held = await isAncestor(git, input.head, input.target)
  } catch (error) {
    return {
      detail: `; whether ${input.targetLabel} holds ${input.head} is unknown (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  const owners = retirementActors({ state, events, queue: input.queue })
  if (isOpen(state.status)) return { detail: "; change is still open; withdraw it before dropping its advanced tip" }
  // A merged change's branch that advanced with rejected work drops the same way as a cancelled one's (30999).
  // 37360: a FAILED change is an ending too; it drops like a cancelled one, keeping both commits.
  const ended =
    (state.status === "cancelled" && state.ending?.kind === "cancelled") ||
    (state.status === "merged" && state.ending?.kind === "merged") ||
    (state.status === "failed" && state.ending?.kind === "failed")
  if (state.status === "failed" && ended && !held) {
    let descends: boolean
    try {
      descends = await isAncestor(git, recorded, input.head)
    } catch (error) {
      return {
        detail: `; whether ${input.head} descends from ${recorded} is unknown (${error instanceof Error ? error.message : String(error)})`,
      }
    }
    // 37360: only an advance past the failed tip is dropped here, unless the rewrite is the same change rebuilt
    // (44388). A rebuilt tip with every patch already on the target is pure residue: re-submitting it is a no-op.
    if (!descends) {
      let rebuilt: boolean
      try {
        rebuilt = await patchEquivalentOffTarget(git, input.target, input.head)
      } catch (error) {
        return {
          detail: `; whether ${input.targetLabel} carries the rebuilt tip's patches is unknown (${error instanceof Error ? error.message : String(error)})`,
        }
      }
      if (!rebuilt) {
        return {
          detail:
            `; ${input.head} does not descend from the recorded change tip ${recorded}, so this is not an advance past ` +
            `its failed change: submit it as its own change, or name the tip the failure recorded`,
        }
      }
    }
  }
  if (held || !ended || (input.discard !== true && !owners.includes(input.by))) {
    return refusal()
  }
  if (input.reason === undefined || input.reason.trim() === "") {
    return {
      detail: `${(await refusal()).detail}; or, as its owner, drop it with --reason <why>, which its dropped event records`,
    }
  }
  let uniqueCommits: number
  try {
    uniqueCommits = await dropCommitCount(git, input.head, input.target)
  } catch (error) {
    return {
      detail: `; how many commits ${input.targetLabel} lacks is unknown (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  if (uniqueCommits < 1) {
    return { detail: `; ${input.targetLabel} does not hold ${input.head}, yet counts no commit it lacks` }
  }
  return {
    advanced: {
      recorded,
      ended: state.status === "merged" ? "merged" : state.status === "failed" ? "failed" : "cancelled",
      uniqueCommits,
      target: { ref: `refs/heads/${input.queue}`, tip: input.target },
    },
  }
}
