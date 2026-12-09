/**
 * Owned env custody refs (#39966, @cto 369ea083 + 9cfa65b4): an environment opened on an exact commit keeps every
 * recorded closure input readable in the store that PHYSICALLY holds it, under one ref group the environment owns:
 *
 *   refs/yrd/env/<owner>/<encoded bay>/<compact UTC open instant>/<sha>
 *
 * One group per opening, one ref per recorded input (the root HEAD and every recorded gitlink, recursively). The
 * owner segment is a short hash of the MINTING root's absolute common dir: two roots may share a lender store (an env
 * borrowing /hh/dev's modules), and a sweep must never strip a group another root minted.
 *
 * KNOWN LEAK (safe direction, @cto 5efd6b99): if a root's common dir MOVES, its old owner segment no longer matches,
 * so those groups become foreign to the moved root and are never swept. They retain objects; nothing is stripped. A
 * component's ref is minted in the module store that holds its objects — the store a later `gc` of that module would
 * otherwise prune — not in the root. Refs are minted create-only inside each holding store's mutation lease and
 * BEFORE the opening-lifetime record (`yrd-open.json`) is published: a crash between the two leaves extra retention,
 * never a record naming custody that does not exist. Retirement is exact-value (`update-ref -d <ref> <sha>`) after a
 * successful close, so a ref that moved under a foreign writer is refused, not deleted. Shared
 * `refs/git-super/pins/<sha>` and other bays' groups are never touched: the pin is the lender's custody, this ref is
 * the environment's own.
 *
 * The sweep never guesses. It reads every registered worktree's yrd-open.json and keeps every (bay, at) any of them
 * names — two live worktrees may name the same bay at different instants. A group no registered worktree names is
 * residue and is retired. An unreadable record, an unreadable worktree admin dir, or a failed worktree-list read
 * preserves everything and says why.
 */
import { createExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS, type Exclusive } from "git-super/exclusive"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { registeredWorktrees, walkRecordedClosure } from "@yrd/queue-core"
import { readEnvOpenRecord } from "./env-open-record.ts"

export const ENV_REF_ROOT = "refs/yrd/env"

export type GitRun = (args: readonly string[]) => Promise<Readonly<{ code: number; stdout: string; stderr: string }>>

/** A git reader that throws on failure: the shape `gitIn(path, process, selection)` already has. */
export type GitAt = (cwd: string) => (args: readonly string[], input?: string) => Promise<string>

/** A bay name is one ref path segment: everything outside the unreserved set is percent-encoded. */
export function encodeEnvBay(bay: string): string {
  const encoded = encodeURIComponent(bay)
  if (encoded === "" || encoded === "." || encoded === "..") {
    throw new Error(`yrd env custody: ${JSON.stringify(bay)} is not usable as one ref segment`)
  }
  return encoded
}

/** The minting root's namespace: a short hash of its absolute common dir, stable across worktrees of one repo. */
export function custodyOwner(commonDir: string): string {
  return createHash("sha256").update(resolve(commonDir)).digest("hex").slice(0, 12)
}

const CUSTODY_OWNER = /^[0-9a-f]{12,64}$/u

/** `2026-12-01T03:21:20.285Z` -> `20261201T032120285Z`: one segment, lexical order equals chronological order. */
export function compactOpenInstant(at: string): string {
  const parsed = Date.parse(at)
  if (!Number.isFinite(parsed)) throw new Error(`yrd env custody: ${JSON.stringify(at)} is not an instant`)
  return new Date(parsed).toISOString().replace(/[-:]/gu, "").replace(/\./gu, "")
}

export type ParsedEnvCustodyRef = Readonly<{ owner: string; bay: string; at: string; sha: string }>

export function envCustodyRef(owner: string, bay: string, at: string, sha: string): string {
  if (!CUSTODY_OWNER.test(owner)) throw new Error(`yrd env custody: ${JSON.stringify(owner)} is not an owner namespace`)
  return `${ENV_REF_ROOT}/${owner}/${encodeEnvBay(bay)}/${compactOpenInstant(at)}/${sha}`
}

const CUSTODY_REF = new RegExp(`^${ENV_REF_ROOT}/([0-9a-f]{12,64})/([^/]+)/(\\d{8}T\\d{9}Z)/([0-9a-f]{40,64})$`, "u")

/** Undefined when the ref is not one of ours: the sweep preserves what it cannot read rather than guessing. */
export function parseEnvCustodyRef(ref: string): ParsedEnvCustodyRef | undefined {
  const match = CUSTODY_REF.exec(ref)
  if (match === null) return undefined
  const [, owner = "", encoded = "", compact = "", sha = ""] = match
  const at = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}T${compact.slice(9, 11)}:${compact.slice(11, 13)}:${compact.slice(
    13,
    15,
  )}.${compact.slice(15, 18)}Z`
  return { owner, bay: decodeURIComponent(encoded), at, sha }
}

async function objectFormatZeros(git: GitRun): Promise<string> {
  const format = (await git(["rev-parse", "--show-object-format"])).stdout.trim()
  return "0".repeat(format === "sha256" ? 64 : 40)
}

function runIn(gitAt: GitAt, cwd: string): GitRun {
  return async (args) => {
    try {
      return { code: 0, stdout: await gitAt(cwd)(args), stderr: "" }
    } catch (error) {
      return {
        code: 1,
        stdout: typeof (error as { stdout?: unknown }).stdout === "string" ? (error as { stdout: string }).stdout : "",
        stderr: error instanceof Error ? error.message : String(error),
      }
    }
  }
}

/** Create-only mint in the store that holds the object. Returns "held" when this exact opening already exists. */
export async function mintEnvCustodyRef(
  options: Readonly<{
    git: GitRun
    /** The store that holds the commit (its own object dir or a store it borrows through alternates). */
    gitDir: string
    owner: string
    bay: string
    at: string
    sha: string
  }>,
): Promise<"created" | "held"> {
  const ref = envCustodyRef(options.owner, options.bay, options.at, options.sha)
  const git: GitRun = (args) => options.git(["--git-dir", options.gitDir, ...args])
  const present = await git(["cat-file", "-e", `${options.sha}^{commit}`])
  if (present.code !== 0) {
    throw new Error(
      `yrd env custody: ${options.sha} is not readable in ${options.gitDir}; refusing to record custody the store does not hold`,
    )
  }
  const zeros = await objectFormatZeros(git)
  const created = await git(["update-ref", ref, options.sha, zeros])
  if (created.code === 0) return "created"
  const held = await git(["rev-parse", "--verify", "--quiet", ref])
  if (held.code === 0 && held.stdout.trim() === options.sha) return "held"
  throw new Error(
    `yrd env custody: ${ref} already names ${held.stdout.trim() || "an unreadable value"}, not ${options.sha}; ` +
      "the opening record and the ref disagree",
  )
}

/** Exact-value retire. An absent ref is success, so a retried close converges. */
export async function retireEnvCustodyRef(
  options: Readonly<{
    git: GitRun
    gitDir: string
    ref: string
    sha: string
  }>,
): Promise<"retired" | "absent"> {
  const git: GitRun = (args) => options.git(["--git-dir", options.gitDir, ...args])
  const removed = await git(["update-ref", "-d", options.ref, options.sha])
  if (removed.code === 0) return "retired"
  const held = await git(["rev-parse", "--verify", "--quiet", options.ref])
  if (held.code !== 0) return "absent"
  throw new Error(
    `yrd env custody: ${options.ref} names ${held.stdout.trim() || "an unreadable value"}, not ${options.sha}; ` +
      "refusing to delete custody another writer moved",
  )
}

export type CustodyInput = Readonly<{
  /** The gitlink's root-relative name; "" is the environment's own HEAD. */
  named: string
  sha: string
  /** The checkout path whose repository holds the input. */
  store: string
}>

export type MintedCustodyRef = Readonly<{ gitDir: string; ref: string; sha: string }>

/**
 * Every recorded closure input of `commit`: the root HEAD plus each gitlink the commit records, recursively — the
 * same walk `populateReferenceStores` uses, so custody and reference population cannot drift apart.
 */
export async function resolveCustodyInputs(
  options: Readonly<{
    gitAt: GitAt
    root: string
    commit?: string
  }>,
): Promise<readonly CustodyInput[]> {
  const root = resolve(options.root)
  const head = (await options.gitAt(root)(["rev-parse", `${options.commit ?? "HEAD"}^{commit}`])).trim()
  const inputs: CustodyInput[] = [{ named: "", sha: head, store: root }]
  const componentDirs = new Map<string, string>()
  await walkRecordedClosure(
    { gitIn: custodyClosureGit(options.gitAt, componentDirs), root, commit: head, excluded: [] },
    async (link) => {
      inputs.push({ named: link.named, sha: link.sha, store: link.store })
      const gitDir = await commonDirOf(options.gitAt, link.store)
      if (gitDir === undefined) return false
      componentDirs.set(link.store, gitDir)
      return true
    },
  )
  return inputs
}

/** Anchor queued component reads even if their checkout disappears after verification. */
function custodyClosureGit(gitAt: GitAt, componentDirs: ReadonlyMap<string, string>): GitAt {
  return (cwd) => {
    const git = gitAt(cwd)
    const gitDir = componentDirs.get(cwd)
    return gitDir === undefined ? git : (args) => git(["--git-dir", gitDir, ...args])
  }
}

/**
 * #42426: one closure walk's reads that name an exact object (`ls-tree <oid> …`, `config --blob <oid>:.gitmodules`)
 * answer the same in every store that holds the object, so a sweep over hundreds of worktrees recording the same pins
 * asks git once per object, not once per worktree. A failed read is not kept: the next asker runs it again.
 */
type ObjectReads = Map<string, Promise<string>>

const EXACT_OBJECT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?(?::|$)/u

function objectReadKey(args: readonly string[]): string | undefined {
  const read = args[0] === "--git-dir" ? args.slice(2) : args
  if (read[0] === "ls-tree" && EXACT_OBJECT.test(read[1] ?? "")) return read.join("\0")
  if (read[0] === "config" && read.includes("--blob") && EXACT_OBJECT.test(read[read.indexOf("--blob") + 1] ?? "")) {
    return read.join("\0")
  }
  return undefined
}

function sharingObjectReads(gitAt: GitAt, reads: ObjectReads): GitAt {
  return (cwd) => {
    const git = gitAt(cwd)
    return (args, input) => {
      const key = input === undefined ? objectReadKey(args) : undefined
      if (key === undefined) return git(args, input)
      const known = reads.get(key)
      if (known !== undefined) return known
      const answer = git(args)
      reads.set(key, answer)
      answer.catch(() => reads.delete(key))
      return answer
    }
  }
}

/**
 * #42426: the common dir as git computes it, read from the checkout's own `.git` (a directory, or a `gitdir:` file
 * whose admin dir may name a `commondir`). `undefined` when the layout is anything else, so git answers it instead,
 * with its own cause when it cannot read the path.
 */
function commonDirOnDisk(store: string): string | undefined {
  const dotGit = join(store, ".git")
  let text: string
  try {
    text = readFileSync(dotGit, "utf8")
  } catch (error) {
    // silent-fallback-allow: not a disk answer, so commonDirOf asks git, which names its own cause when it cannot read the path
    if ((error as NodeJS.ErrnoException).code !== "EISDIR") return undefined
    // silent-fallback-allow: a .git dir without HEAD is no repository of its own; git answers for the enclosing one
    return existsSync(join(dotGit, "HEAD")) ? realpathSync(dotGit) : undefined
  }
  const named = /^gitdir: (.+)\n?$/u.exec(text)?.[1]
  if (named === undefined) return undefined
  const admin = resolve(realpathSync(store), named)
  if (!existsSync(join(admin, "HEAD"))) return undefined
  let common = admin
  try {
    common = resolve(admin, readFileSync(join(admin, "commondir"), "utf8").trim())
  } catch (error) {
    // silent-fallback-allow: an unreadable commondir is handed to git, which reads it or names its own cause
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
  }
  return existsSync(common) ? realpathSync(common) : undefined
}

/**
 * The store's common git dir. `undefined` means only one thing: the path does not exist (the expected absence of a
 * pruned worktree or an unchecked-out component). A path that exists but git cannot read throws with git's cause.
 */
async function commonDirOf(gitAt: GitAt, store: string): Promise<string | undefined> {
  if (!existsSync(store)) return undefined
  const onDisk = commonDirOnDisk(store)
  if (onDisk !== undefined) return onDisk
  let out: string
  try {
    out = await gitAt(store)([
      "rev-parse",
      "--is-inside-work-tree",
      "--show-prefix",
      "--path-format=absolute",
      "--git-common-dir",
    ])
  } catch (error) {
    throw new Error(`yrd env custody: cannot read ${store} as a repository: ${errorText(error)}`, { cause: error })
  }
  const [insideWorktree, prefix, ...commonDirLines] = out.trimEnd().split("\n")
  const commonDir = commonDirLines.join("\n")
  if (commonDir === "" || (insideWorktree !== "true" && insideWorktree !== "false")) {
    throw new Error(`yrd env custody: git rev-parse did not identify the worktree and common directory for ${store}`)
  }
  // Git will use the enclosing checkout for an unregistered component directory.
  const exact = insideWorktree === "true" ? prefix === "" : resolve(commonDir) === realpathSync(store)
  if (!exact) throw new Error(`yrd env custody: ${store} resolved to another repository (${commonDir})`)
  return commonDir
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function hasCommit(gitAt: GitAt, gitDir: string, sha: string): Promise<boolean> {
  if (!existsSync(gitDir)) return false
  try {
    await gitAt(gitDir)(["--git-dir", gitDir, "cat-file", "-e", `${sha}^{commit}`])
    return true
  } catch {
    return false
  }
}

/** Alternates as git resolves them: absolute, or relative to this store's own objects directory. */
function alternatesOf(gitDir: string): readonly string[] {
  const file = join(gitDir, "objects", "info", "alternates")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
}

function gitDirOfObjectDir(objectDir: string): string {
  return basename(objectDir) === "objects" ? dirname(objectDir) : objectDir
}

/** The stores whose own object directories hold `sha`. A borrower is never returned for an object it only borrows. */
async function physicalHolders(
  gitAt: GitAt,
  gitDir: string,
  sha: string,
  seen: Set<string> = new Set(),
): Promise<string[]> {
  if (seen.has(gitDir)) return []
  seen.add(gitDir)
  const alternates = alternatesOf(gitDir)
  if (alternates.length === 0) return (await hasCommit(gitAt, gitDir, sha)) ? [gitDir] : []
  const holders: string[] = []
  for (const alternate of alternates) {
    const objectDir = resolve(join(gitDir, "objects"), alternate)
    holders.push(...(await physicalHolders(gitAt, gitDirOfObjectDir(objectDir), sha, seen)))
  }
  // A store with alternates may also hold the object itself (fetched there directly). cat-file cannot prove which
  // directory answered, so the store is named only when no alternate holds it.
  if (holders.length === 0 && (await hasCommit(gitAt, gitDir, sha))) holders.push(gitDir)
  return holders
}

/**
 * The exact refs one opening's group must hold: one per recorded input, in each store that physically holds it.
 * Refuses by input name when no local store holds an input, so an open never records custody nothing backs.
 */
export async function resolveCustodyGroupRefs(
  options: Readonly<{
    gitAt: GitAt
    owner: string
    bay: string
    at: string
    inputs: readonly CustodyInput[]
  }>,
): Promise<readonly MintedCustodyRef[]> {
  const refs: MintedCustodyRef[] = []
  const seen = new Set<string>()
  for (const input of options.inputs) {
    const gitDir = await commonDirOf(options.gitAt, input.store)
    const holders = gitDir === undefined ? [] : await physicalHolders(options.gitAt, gitDir, input.sha)
    if (holders.length === 0) {
      throw new Error(
        `yrd env custody: recorded input ${input.named === "" ? "HEAD" : input.named}@${input.sha.slice(0, 12)} is not ` +
          `held by any local store (looked at ${input.store}); refusing to open custody the store does not hold`,
      )
    }
    for (const holder of holders) {
      const ref = envCustodyRef(options.owner, options.bay, options.at, input.sha)
      const key = `${holder}\u0000${ref}`
      if (seen.has(key)) continue
      seen.add(key)
      refs.push({ gitDir: holder, ref, sha: input.sha })
    }
  }
  return refs
}

/** Mint one group: each resolved ref create-only, under the lease of the store that holds it. */
export async function mintEnvCustodyGroup(
  options: Readonly<{
    gitAt: GitAt
    owner: string
    bay: string
    at: string
    inputs: readonly CustodyInput[]
  }>,
): Promise<readonly MintedCustodyRef[]> {
  const refs = await resolveCustodyGroupRefs(options)
  for (const entry of refs) {
    await envCustodyLease(entry.gitDir).run(() =>
      mintEnvCustodyRef({
        git: runIn(options.gitAt, entry.gitDir),
        gitDir: entry.gitDir,
        owner: options.owner,
        bay: options.bay,
        at: options.at,
        sha: entry.sha,
      }),
    )
  }
  return refs
}

/**
 * Every ref of one opening's group, found by its exact (owner, bay, instant) prefix across the stores the sweep would
 * visit. This is what a close retires: the environment's HEAD may have moved since the open, so the group's shas are
 * read from the refs, never recomputed from a commit that no longer names them.
 */
export type CustodyGroupFind = Readonly<{
  refs: readonly MintedCustodyRef[]
  /** Stores whose listing failed: the close does not pretend the group is absent there. */
  skipped: readonly Readonly<{ store: string; why: string }>[]
}>

export async function findEnvCustodyGroup(
  options: Readonly<{
    gitAt: GitAt
    stores: readonly string[]
    owner: string
    bay: string
    at: string
    /**
     * #39966 (@cto 1f329d70): the environment's retained-custody key (`retainedCustodyKey(admin, at)`). A close moves the
     * group's lender refs there BEFORE removal, so a close whose removal then failed left them there; the next close
     * finds them under that key too.
     */
    retainedKey?: string
  }>,
): Promise<CustodyGroupFind> {
  const prefixes = [
    `${ENV_REF_ROOT}/${options.owner}/${encodeEnvBay(options.bay)}/${compactOpenInstant(options.at)}/`,
    ...(options.retainedKey === undefined ? [] : [`${RETAINED_CUSTODY_ROOT}/${options.retainedKey}/${options.owner}/`]),
  ]
  const refs: MintedCustodyRef[] = []
  const skipped: Array<Readonly<{ store: string; why: string }>> = []
  const seen = new Set<string>()
  for (const store of options.stores) {
    if (seen.has(store)) continue
    seen.add(store)
    const listed = await runIn(options.gitAt, store)(["for-each-ref", "--format=%(refname) %(objectname)", ...prefixes])
    if (listed.code !== 0) {
      // Not a silent absence: the later sweep still retires it, but the close names the store it could not read.
      skipped.push({ store, why: listed.stderr.trim() || `for-each-ref exited ${listed.code}` })
      continue
    }
    for (const line of listed.stdout.split("\n")) {
      const [ref, sha] = line.trim().split(" ")
      if (ref === undefined || sha === undefined || !prefixes.some((prefix) => ref.startsWith(prefix))) continue
      refs.push({ gitDir: store, ref, sha })
    }
  }
  return { refs, skipped }
}

/** Retire a group's refs, each exact-value and under its own store's lease. Absent is success (a retried close). */
export async function retireEnvCustodyGroup(
  options: Readonly<{
    gitAt: GitAt
    refs: readonly MintedCustodyRef[]
  }>,
): Promise<readonly Readonly<{ ref: string; gitDir: string; outcome: "retired" | "absent" }>[]> {
  const outcomes: Array<Readonly<{ ref: string; gitDir: string; outcome: "retired" | "absent" }>> = []
  for (const entry of options.refs) {
    const outcome = await envCustodyLease(entry.gitDir).run(() =>
      retireEnvCustodyRef({
        git: runIn(options.gitAt, entry.gitDir),
        gitDir: entry.gitDir,
        ref: entry.ref,
        sha: entry.sha,
      }),
    )
    outcomes.push({ ref: entry.ref, gitDir: entry.gitDir, outcome })
  }
  return outcomes
}

export type CustodyCensus = Readonly<{
  /** When this census began: the sweep preserves groups minted at/after (this − the grace window). */
  startedAt: string
  /** Every (bay, at) any registered worktree names. A set per bay: two live worktrees may share a bay. */
  liveAt: ReadonlyMap<string, ReadonlySet<string>>
  /** Bays a registered worktree's missing record might still name (its own path basename, the default bay). */
  unknownBays: ReadonlySet<string>
  /** A worktree list read failure or an unreadable record: accept no retirement this pass. */
  preserveAll: boolean
  unreadable: readonly string[]
  missing: readonly string[]
  /** Worktrees whose read failed; the sweep under-covers, and this is printed rather than swallowed. */
  skipped: readonly Readonly<{ path: string; why: string }>[]
}>

/**
 * Read every registered worktree's opening record. The main checkout is a registered worktree too; that it never ran
 * `yrd env open` is a real answer (it names no custody), not an unknown.
 */
/**
 * #42703: every registered worktree's admin dir, keyed by its worktree path, read from each
 * `<common dir>/worktrees/<id>/gitdir` pointer — the one place a registration whose directory is gone still names it.
 */
async function adminDirsByWorktree(git: ReturnType<GitAt>): Promise<ReadonlyMap<string, string>> {
  const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
  const registry = join(common, "worktrees")
  const admins = new Map<string, string>()
  for (const id of existsSync(registry) ? readdirSync(registry) : []) {
    const admin = join(registry, id)
    const pointer = join(admin, "gitdir")
    if (!existsSync(pointer)) continue
    admins.set(dirname(resolve(admin, readFileSync(pointer, "utf8").trim())), admin)
  }
  return admins
}

export async function readCustodyCensus(options: Readonly<{ gitAt: GitAt; root: string }>): Promise<CustodyCensus> {
  const startedAt = new Date().toISOString()
  const liveAt = new Map<string, Set<string>>()
  const unknownBays = new Set<string>()
  const unreadable: string[] = []
  const missing: string[] = []
  const skipped: Array<Readonly<{ path: string; why: string }>> = []
  let preserveAll = false
  let rows: Awaited<ReturnType<typeof registeredWorktrees>>
  try {
    rows = await registeredWorktrees(options.gitAt(resolve(options.root)))
  } catch (error) {
    const why = `worktree list unreadable: ${error instanceof Error ? error.message : String(error)}`
    return {
      startedAt,
      liveAt,
      unknownBays,
      preserveAll: true,
      unreadable: [why],
      missing,
      skipped: [{ path: resolve(options.root), why }],
    }
  }
  let registryAdmins: ReadonlyMap<string, string> | undefined
  for (const row of rows) {
    let admin: string
    try {
      admin = (await options.gitAt(row.path)(["rev-parse", "--absolute-git-dir"])).trim()
    } catch (error) {
      // #42703: git cannot locate this worktree's admin dir from inside it — its directory is gone (a landing tree
      // deleted without `git worktree remove`), or its admin dir lost HEAD or commondir. The registration's admin dir
      // still names it from the common dir; its record is read there, so it names its group like any other.
      registryAdmins ??= await adminDirsByWorktree(options.gitAt(resolve(options.root)))
      const found = registryAdmins.get(resolve(row.path))
      if (found === undefined) {
        const why = `worktree admin dir unreadable (${error instanceof Error ? error.message : String(error)})`
        preserveAll = true
        unreadable.push(`${row.path}: ${why}`)
        skipped.push({ path: row.path, why })
        continue
      }
      admin = found
    }
    const opening = readEnvOpenRecord(admin)
    if (opening.status === "unrecorded") {
      // A plain checkout names no bay. Its path basename is the bay `env open` would have used by default, so a
      // group under that name may still be it — preserved, and said so.
      unknownBays.add(basename(row.path))
      missing.push(row.path)
      continue
    }
    if (opening.status === "unreadable") {
      preserveAll = true
      unreadable.push(`${row.path}: ${opening.why}`)
      continue
    }
    const bay = opening.record.bay ?? basename(row.path)
    try {
      compactOpenInstant(opening.record.at)
    } catch (error) {
      preserveAll = true
      unreadable.push(`${row.path}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const group = liveAt.get(bay) ?? new Set<string>()
    group.add(opening.record.at)
    liveAt.set(bay, group)
  }
  return { startedAt, liveAt, unknownBays, preserveAll, unreadable, missing, skipped }
}

/** The window before a census in which a group is presumed racing, not residue. */
export const CUSTODY_GRACE_MS = 10 * 60 * 1000

export type EnvCustodySweep = Readonly<{
  retired: readonly string[]
  preserved: readonly string[]
  /** Foreign-owner groups, and groups minted inside the grace window: preserved and named, never retired. */
  graced: readonly string[]
  foreign: readonly string[]
}>

/**
 * Sweep one store's groups. A bay a registered worktree names keeps exactly the instants it names; any group no
 * registered worktree names is residue and is retired. Unknown bays (a missing record's default name) and everything
 * unreadable are preserved and named.
 */
export async function sweepEnvCustodyRefs(
  options: Readonly<{
    git: GitRun
    gitDir: string
    /** Only this owner's groups are candidates; every other root's group is preserved and named. */
    owner: string
    /** The census start: a group minted at/after (this − CUSTODY_GRACE_MS) may be racing and is preserved. */
    graceStart?: string
    liveAt?: ReadonlyMap<string, ReadonlySet<string>>
    unknown?: ReadonlySet<string>
    preserveAll?: boolean
  }>,
): Promise<EnvCustodySweep> {
  const git: GitRun = (args) => options.git(["--git-dir", options.gitDir, ...args])
  const listed = await git(["for-each-ref", "--format=%(refname) %(objectname)", ENV_REF_ROOT])
  const retired: string[] = []
  const preserved: string[] = []
  const graced: string[] = []
  const foreign: string[] = []
  const graceFloor = options.graceStart === undefined ? undefined : Date.parse(options.graceStart) - CUSTODY_GRACE_MS
  const readable = new Map<string, { ref: string; sha: string; at: string }[]>()
  for (const line of listed.stdout.split("\n")) {
    const [ref, sha] = line.trim().split(" ")
    if (ref === undefined || sha === undefined) continue
    const parsed = parseEnvCustodyRef(ref)
    if (parsed === undefined || parsed.sha !== sha) {
      preserved.push(ref)
      continue
    }
    if (parsed.owner !== options.owner) {
      foreign.push(ref)
      preserved.push(ref)
      continue
    }
    const group = readable.get(parsed.bay) ?? []
    group.push({ ref, sha, at: parsed.at })
    readable.set(parsed.bay, group)
  }
  for (const [bay, group] of readable) {
    if (options.preserveAll === true || options.unknown?.has(bay) === true) {
      preserved.push(...group.map((entry) => entry.ref))
      continue
    }
    const live = options.liveAt?.get(bay)
    for (const entry of group) {
      if (live?.has(entry.at) === true) {
        preserved.push(entry.ref)
        continue
      }
      if (graceFloor !== undefined && Date.parse(entry.at) >= graceFloor) {
        graced.push(entry.ref)
        preserved.push(entry.ref)
        continue
      }
      const outcome = await retireEnvCustodyRef({
        git: options.git,
        gitDir: options.gitDir,
        ref: entry.ref,
        sha: entry.sha,
      })
      if (outcome === "retired") retired.push(entry.ref)
      else preserved.push(entry.ref)
    }
  }
  return { retired, preserved, graced, foreign }
}

export type CustodySweepReport = Readonly<{
  retired: readonly string[]
  preserved: readonly string[]
  /** Presumed-racing groups (inside the grace window) and foreign-owner groups, both preserved. */
  graced: readonly string[]
  foreign: readonly string[]
  /** Stores the sweep could not read or lease, and worktrees it could not walk; their groups were left alone. */
  skipped: readonly Readonly<{ store: string; why: string }>[]
  /** Stores the files ref backend proved hold no refs/yrd/env ref, so neither leased nor read (#42426). */
  refless: number
}>

/**
 * #42426: true only when the files ref backend PROVES the store holds nothing under refs/yrd/env — no loose directory
 * and no packed entry. Most of a host's ~9,000 per-worktree module stores never held a group, and taking each one's
 * lease to run for-each-ref cost a git per store on every open and close. Anything else (reftable, an unreadable file)
 * is false, so the lease and git read it and a failure is named as before. The caller has already proved HEAD.
 */
function holdsNoEnvCustodyRefs(gitDir: string): boolean {
  const absent = (path: string): boolean | undefined => {
    try {
      readdirSync(path)
      return false
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return code === "ENOENT" ? true : code === "ENOTDIR" ? false : undefined
    }
  }
  if (existsSync(join(gitDir, "reftable"))) return false
  if (absent(join(gitDir, ENV_REF_ROOT)) !== true) return false
  let packed: string
  try {
    packed = readFileSync(join(gitDir, "packed-refs"), "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
  return !packed.includes(` ${ENV_REF_ROOT}/`)
}

/**
 * Run the general sweep over every store from one census taken before the first retire. #42467: the whole sweep runs
 * under the ROOT store's writer lease, the one git-super holds while it deletes a worktree, so a sweep never enters a
 * store mid-removal; under it each other store's lease is only TRIED, never waited on, so a removal holding a store
 * and waiting for the root cannot deadlock against the sweep. A store without HEAD (removed, or half-removed by a
 * failed close) is named and never leased: the lease's mkdir would put a directory back into a store being deleted.
 */
export async function sweepCustodyStores(
  options: Readonly<{
    gitAt: GitAt
    /** The root's common git dir: its writer lease serializes this sweep against every worktree removal. */
    rootStore: string
    stores: readonly string[]
    census: CustodyCensus
    owner: string
  }>,
): Promise<CustodySweepReport> {
  const retired: string[] = []
  const preserved: string[] = []
  const graced: string[] = []
  const foreign: string[] = []
  const skipped: Array<Readonly<{ store: string; why: string }>> = []
  let refless = 0
  const seen = new Set<string>()
  // The root lease is held by THIS process below, so a second try on the same store would read as busy: compare
  // physical paths, since the universe names stores as git spelled them.
  const rootStore = realpathSync(options.rootStore)
  const isRoot = (store: string): boolean => existsSync(store) && realpathSync(store) === rootStore
  const sweepOne = async (store: string): Promise<void> => {
    const outcome = await sweepEnvCustodyRefs({
      git: runIn(options.gitAt, store),
      gitDir: store,
      owner: options.owner,
      graceStart: options.census.startedAt,
      liveAt: options.census.liveAt,
      unknown: options.census.unknownBays,
      preserveAll: options.census.preserveAll,
    })
    retired.push(...outcome.retired.map((ref) => `${store}: ${ref}`))
    preserved.push(...outcome.preserved.map((ref) => `${store}: ${ref}`))
    graced.push(...outcome.graced.map((ref) => `${store}: ${ref}`))
    foreign.push(...outcome.foreign.map((ref) => `${store}: ${ref}`))
  }
  await envCustodyLease(options.rootStore).run(async () => {
    for (const store of options.stores) {
      if (seen.has(store)) continue
      seen.add(store)
      if (!isRoot(store) && !existsSync(join(store, "HEAD"))) {
        skipped.push({ store, why: "no HEAD (removed, or half-removed by a failed close); nothing leased or created" })
        continue
      }
      if (holdsNoEnvCustodyRefs(store)) {
        refless++
        continue
      }
      try {
        if (isRoot(store)) await sweepOne(store)
        else await envCustodyLease(store, { timeoutMs: 0 }).run(() => sweepOne(store))
      } catch (error) {
        const why = errorText(error)
        skipped.push({
          store,
          why: why.includes("busy") ? `busy (another writer holds it; a later sweep retries): ${why}` : why,
        })
      }
    }
  })
  return { retired, preserved, graced, foreign, skipped, refless }
}

/**
 * The stores a sweep must visit: every physical owner reachable from the root's common dir, its module stores, and
 * each registered worktree's recorded closure — the SAME alternates resolve mint uses, so a group minted into a
 * lender is swept too. Failures are returned with a reason, never swallowed.
 */
export async function custodyStoreUniverse(
  options: Readonly<{
    gitAt: GitAt
    root: string
  }>,
): Promise<Readonly<{ stores: readonly string[]; skipped: readonly Readonly<{ path: string; why: string }>[] }>> {
  const root = resolve(options.root)
  const stores = new Set<string>()
  const reads: ObjectReads = new Map()
  const skipped: Array<Readonly<{ path: string; why: string }>> = []
  const addStore = (gitDir: string): void => {
    for (const owner of physicalOwners(gitDir)) stores.add(owner)
  }
  let rootCommon: string | undefined
  try {
    rootCommon = await commonDirOf(options.gitAt, root)
  } catch (error) {
    skipped.push({ path: root, why: `root not readable as a repository: ${errorText(error)}` })
    return { stores: [...stores], skipped }
  }
  if (rootCommon !== undefined) {
    addStore(rootCommon)
    const modules = join(rootCommon, "modules")
    try {
      for (const dir of gitDirsBelow(modules, 2)) addStore(dir)
    } catch (error) {
      skipped.push({ path: modules, why: `module stores unlistable: ${errorText(error)}` })
    }
  }
  let rows: Awaited<ReturnType<typeof registeredWorktrees>>
  try {
    rows = await registeredWorktrees(options.gitAt(root))
  } catch (error) {
    skipped.push({
      path: root,
      why: `worktree list unreadable: ${error instanceof Error ? error.message : String(error)}`,
    })
    return { stores: [...stores], skipped }
  }
  for (const row of rows) {
    let rowCommon: string | undefined
    try {
      rowCommon = await commonDirOf(options.gitAt, row.path)
    } catch (error) {
      skipped.push({ path: row.path, why: `registered worktree is not readable as a repository: ${errorText(error)}` })
      continue
    }
    if (rowCommon === undefined) {
      skipped.push({ path: row.path, why: "registered worktree path is missing" })
      continue
    }
    const componentDirs = new Map<string, string>()
    try {
      await walkRecordedClosure(
        {
          gitIn: custodyClosureGit(sharingObjectReads(options.gitAt, reads), componentDirs),
          root: row.path,
          commit: row.head ?? "HEAD",
          excluded: [],
        },
        async (link) => {
          let store: string | undefined
          try {
            store = await commonDirOf(options.gitAt, link.store)
          } catch (error) {
            skipped.push({ path: link.store, why: `component repository not verified: ${errorText(error)}` })
            return false
          }
          if (store === undefined) return false
          addStore(store)
          componentDirs.set(link.store, store)
          return true
        },
      )
    } catch (error) {
      skipped.push({
        path: row.path,
        why: `recorded closure walk failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  return { stores: [...stores], skipped }
}

/** This store plus every alternate owner it borrows from, transitively. */
function physicalOwners(gitDir: string, seen: Set<string> = new Set()): string[] {
  if (seen.has(gitDir)) return []
  seen.add(gitDir)
  const owners = [gitDir]
  for (const alternate of alternatesOf(gitDir)) {
    const objectDir = resolve(join(gitDir, "objects"), alternate)
    owners.push(...physicalOwners(gitDirOfObjectDir(objectDir), seen))
  }
  return owners
}

/**
 * Directories below `dir` that look like git dirs (have a HEAD file), at most `depth` levels of `modules/` nesting.
 * A missing `dir` has none; an existing one that cannot be listed throws with the filesystem's cause.
 */
function gitDirsBelow(dir: string, depth: number): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`yrd env custody: cannot list ${dir}: ${errorText(error)}`, { cause: error })
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(dir, entry.name)
    if (existsSync(join(path, "HEAD"))) found.push(path)
    if (depth > 0) found.push(...gitDirsBelow(join(path, "modules"), depth - 1))
  }
  return found
}

function realOrResolved(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path)
}

function within(parent: string, path: string): boolean {
  const part = relative(parent, path)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

/** Every git store below a modules dir, nested components included (a dir holding HEAD and objects). */
function moduleStoresBelow(dir: string, depth = 16): string[] {
  if (depth < 0 || !existsSync(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    throw new Error(`yrd env custody: cannot list ${dir}: ${errorText(error)}`, { cause: error })
  }
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(dir, entry.name)
    if (existsSync(join(path, "HEAD")) && existsSync(join(path, "objects"))) {
      found.push(path, ...moduleStoresBelow(join(path, "modules"), depth - 1))
    } else {
      found.push(...moduleStoresBelow(path, depth - 1))
    }
  }
  return found
}

/**
 * #39966 (@cto b9bc1ccd, 1f329d70): the refs of one opening's group that sit in a LENDER the module stores under
 * `modules` borrow from through their alternates. Close reads it twice: from the environment's own modules dir BEFORE
 * removal (what to move while the stores still exist), and from the removal proof's retained copy after it (what the
 * copy still borrows, so what stays held). A ref in a store nothing under `modules` borrows from (the root's own HEAD
 * ref, normally) is not a lender ref.
 */
export function lenderCustodyRefs(
  options: Readonly<{
    /** A modules dir: the environment's `<admin>/modules`, or the retained copy's. */
    modules: string
    refs: readonly MintedCustodyRef[]
  }>,
): readonly MintedCustodyRef[] {
  const copy = realOrResolved(options.modules)
  const lenders = new Set<string>()
  for (const store of moduleStoresBelow(options.modules)) {
    for (const owner of physicalOwners(store)) {
      const real = realOrResolved(owner)
      if (!within(copy, real)) lenders.add(real)
    }
  }
  return options.refs.filter((entry) => lenders.has(realOrResolved(entry.gitDir)))
}

/**
 * #39966 (@cto 5330f3e3, 1f329d70): custody a retained environment holds lives under its own ref namespace, and the ref
 * name is the only record:
 *
 *   refs/yrd/retained-custody/<admin>/<openedAt>/<owner>/<sha>
 *
 * `<admin>` is the environment's worktree admin dir name and `<openedAt>` its opening instant, each percent-encoded to
 * one ref segment. Both are known before removal, so `env close` moves the lender refs there BEFORE GitSuper removes the
 * environment: no sweep ever sees a gone environment's lender refs under refs/yrd/env/. A retained entry maps back to
 * its key through its manifest: `modules` is `<admin dir>/modules`, and `attribution.openedAt` is the instant.
 * `<owner>` is the minting root's namespace as in refs/yrd/env, so a lender shared by two roots never mixes them. The
 * registry sweep lists only refs/yrd/env/ and so never sees these; gc and reachability count them like any ref.
 */
export const RETAINED_CUSTODY_ROOT = "refs/yrd/retained-custody"

export function retainedCustodyKey(admin: string, openedAt: string): string {
  return `${encodeEnvBay(admin)}/${encodeEnvBay(openedAt)}`
}

export function retainedCustodyRef(key: string, owner: string, sha: string): string {
  if (!CUSTODY_OWNER.test(owner)) throw new Error(`yrd env custody: ${JSON.stringify(owner)} is not an owner namespace`)
  return `${RETAINED_CUSTODY_ROOT}/${key}/${owner}/${sha}`
}

const RETAINED_REF = new RegExp(`^${RETAINED_CUSTODY_ROOT}/([^/]+)/([^/]+)/([0-9a-f]{12,64})/([0-9a-f]{40,64})$`, "u")

export type RetainedCustodyRef = MintedCustodyRef &
  Readonly<{ key: string; admin: string; openedAt: string; owner: string }>

export function parseRetainedCustodyRef(gitDir: string, ref: string, sha: string): RetainedCustodyRef | undefined {
  const match = RETAINED_REF.exec(ref)
  if (match === null || match[4] !== sha) return undefined
  const [, admin = "", openedAt = "", owner = ""] = match
  try {
    return {
      gitDir,
      ref,
      sha,
      key: `${admin}/${openedAt}`,
      admin: decodeURIComponent(admin),
      openedAt: decodeURIComponent(openedAt),
      owner,
    }
  } catch {
    // silent-fallback-allow: undefined is "not one of ours"; every caller names an unparsed ref and leaves it alone.
    return undefined
  }
}

/**
 * Move one store's lender refs into the key's namespace: ONE `update-ref --stdin` transaction that creates each new
 * ref and deletes each old one exact-value, under that store's lease. Git applies a transaction whole or not at all,
 * so a crash or refusal leaves the old refs or the new ones, never neither. Refs already under the namespace (a close
 * whose removal failed) are kept as they are. Throws naming the store on a refused move.
 */
export async function moveToRetainedCustody(
  options: Readonly<{
    gitAt: GitAt
    key: string
    owner: string
    refs: readonly MintedCustodyRef[]
  }>,
): Promise<readonly MintedCustodyRef[]> {
  const byStore = new Map<string, MintedCustodyRef[]>()
  for (const entry of options.refs) byStore.set(entry.gitDir, [...(byStore.get(entry.gitDir) ?? []), entry])
  const held: MintedCustodyRef[] = []
  for (const [gitDir, refs] of byStore) {
    const created = new Map<string, string>()
    const lines: string[] = []
    for (const entry of refs) {
      const target = retainedCustodyRef(options.key, options.owner, entry.sha)
      if (entry.ref === target) {
        created.set(target, entry.sha)
        continue
      }
      if (!created.has(target)) {
        created.set(target, entry.sha)
        lines.push(`create ${target} ${entry.sha}`)
      }
      lines.push(`delete ${entry.ref} ${entry.sha}`)
    }
    if (lines.length > 0) {
      await envCustodyLease(gitDir).run(async () => {
        try {
          await options.gitAt(gitDir)(["--git-dir", gitDir, "update-ref", "--stdin"], `${lines.join("\n")}\n`)
        } catch (error) {
          throw new Error(
            `yrd env custody: moving ${refs.length} ref(s) into ${RETAINED_CUSTODY_ROOT}/${options.key}/ in ${gitDir} ` +
              `was refused, so every old ref there stays as it was: ${errorText(error)}`,
            { cause: error },
          )
        }
      })
    }
    for (const [ref, sha] of created) held.push({ gitDir, ref, sha })
  }
  return held
}

/**
 * #42533 (@cto a62754b1): how many stores the retained-custody census lists at once. Serially, 6,229 stores cost about
 * 490 s of a live report run before any entry was proved.
 */
export const RETAINED_CUSTODY_LIST_CONCURRENCY = 8

/**
 * Every refs/yrd/retained-custody ref in the given stores; a store whose listing fails is named, never empty. The
 * stores are listed RETAINED_CUSTODY_LIST_CONCURRENCY at a time and the answer is assembled in store order, so it is
 * the answer the one-at-a-time loop gave.
 */
export async function listRetainedCustody(options: Readonly<{ gitAt: GitAt; stores: readonly string[] }>): Promise<
  Readonly<{
    refs: readonly RetainedCustodyRef[]
    unparsed: readonly string[]
    skipped: readonly Readonly<{ store: string; why: string }>[]
  }>
> {
  const refs: RetainedCustodyRef[] = []
  const unparsed: string[] = []
  const skipped: Array<Readonly<{ store: string; why: string }>> = []
  const stores = [...new Set(options.stores)]
  const listings: Array<Readonly<{ code: number; stdout: string; stderr: string }>> = []
  for (let index = 0; index < stores.length; index += RETAINED_CUSTODY_LIST_CONCURRENCY) {
    const batch = stores.slice(index, index + RETAINED_CUSTODY_LIST_CONCURRENCY)
    listings.push(
      ...(await Promise.all(
        batch.map((store) =>
          runIn(
            options.gitAt,
            store,
          )(["--git-dir", store, "for-each-ref", "--format=%(refname) %(objectname)", `${RETAINED_CUSTODY_ROOT}/`]),
        ),
      )),
    )
  }
  for (const [index, store] of stores.entries()) {
    const listed = listings[index] as Readonly<{ code: number; stdout: string; stderr: string }>
    if (listed.code !== 0) {
      skipped.push({ store, why: listed.stderr.trim() || `for-each-ref exited ${listed.code}` })
      continue
    }
    for (const line of listed.stdout.split("\n")) {
      const [ref, sha] = line.trim().split(" ")
      if (ref === undefined || sha === undefined || ref === "") continue
      const parsed = parseRetainedCustodyRef(store, ref, sha)
      if (parsed === undefined) unparsed.push(`${store}: ${ref}`)
      else refs.push(parsed)
    }
  }
  return { refs, unparsed, skipped }
}

/** The lease every custody write in one store takes, shared with git-super's own mutations. */
export function envCustodyLease(storeGitDir: string, options: Readonly<{ timeoutMs?: number }> = {}): Exclusive {
  return createExclusive(join(storeGitDir, "yrd-worktree-mutations"), {
    timeoutMs: options.timeoutMs ?? DEFAULT_MUTATION_LOCK_WAIT_MS,
  })
}
