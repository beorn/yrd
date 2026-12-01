/**
 * Owned env custody refs (#39966, @cto 369ea083 + 9cfa65b4): an environment opened on an exact commit keeps every
 * recorded closure input readable in the store that PHYSICALLY holds it, under one ref group the environment owns:
 *
 *   refs/yrd/env/<encoded bay>/<compact UTC open instant>/<sha>
 *
 * One group per opening, one ref per recorded input (the root HEAD and every recorded gitlink, recursively). A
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
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { registeredWorktrees, walkRecordedClosure } from "@yrd/queue-core"
import { readEnvOpenRecord } from "./env-open-record.ts"

export const ENV_REF_ROOT = "refs/yrd/env"

export type GitRun = (args: readonly string[]) => Promise<Readonly<{ code: number; stdout: string; stderr: string }>>

/** A git reader that throws on failure: the shape `gitIn(path, process, selection)` already has. */
export type GitAt = (cwd: string) => (args: readonly string[]) => Promise<string>

/** A bay name is one ref path segment: everything outside the unreserved set is percent-encoded. */
export function encodeEnvBay(bay: string): string {
  const encoded = encodeURIComponent(bay)
  if (encoded === "" || encoded === "." || encoded === "..") {
    throw new Error(`yrd env custody: ${JSON.stringify(bay)} is not usable as one ref segment`)
  }
  return encoded
}

/** `2026-12-01T03:21:20.285Z` -> `20261201T032120285Z`: one segment, lexical order equals chronological order. */
export function compactOpenInstant(at: string): string {
  const parsed = Date.parse(at)
  if (!Number.isFinite(parsed)) throw new Error(`yrd env custody: ${JSON.stringify(at)} is not an instant`)
  return new Date(parsed).toISOString().replace(/[-:]/gu, "").replace(/\./gu, "")
}

export type ParsedEnvCustodyRef = Readonly<{ bay: string; at: string; sha: string }>

export function envCustodyRef(bay: string, at: string, sha: string): string {
  return `${ENV_REF_ROOT}/${encodeEnvBay(bay)}/${compactOpenInstant(at)}/${sha}`
}

const CUSTODY_REF = new RegExp(`^${ENV_REF_ROOT}/([^/]+)/(\\d{8}T\\d{9}Z)/([0-9a-f]{40,64})$`, "u")

/** Undefined when the ref is not one of ours: the sweep preserves what it cannot read rather than guessing. */
export function parseEnvCustodyRef(ref: string): ParsedEnvCustodyRef | undefined {
  const match = CUSTODY_REF.exec(ref)
  if (match === null) return undefined
  const [, encoded = "", compact = "", sha = ""] = match
  const at = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}T${compact.slice(9, 11)}:${compact.slice(11, 13)}:${
    compact.slice(13, 15)
  }.${compact.slice(15, 18)}Z`
  return { bay: decodeURIComponent(encoded), at, sha }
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
export async function mintEnvCustodyRef(options: Readonly<{
  git: GitRun
  /** The store that holds the commit (its own object dir or a store it borrows through alternates). */
  gitDir: string
  bay: string
  at: string
  sha: string
}>): Promise<"created" | "held"> {
  const ref = envCustodyRef(options.bay, options.at, options.sha)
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
export async function retireEnvCustodyRef(options: Readonly<{
  git: GitRun
  gitDir: string
  ref: string
  sha: string
}>): Promise<"retired" | "absent"> {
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
export async function resolveCustodyInputs(options: Readonly<{
  gitAt: GitAt
  root: string
  commit?: string
}>): Promise<readonly CustodyInput[]> {
  const root = resolve(options.root)
  const head = (await options.gitAt(root)(["rev-parse", `${options.commit ?? "HEAD"}^{commit}`])).trim()
  const inputs: CustodyInput[] = [{ named: "", sha: head, store: root }]
  await walkRecordedClosure({ gitIn: options.gitAt, root, commit: head, excluded: [] }, async (link) => {
    inputs.push({ named: link.named, sha: link.sha, store: link.store })
    return (await commonDirOf(options.gitAt, link.store)) !== undefined
  })
  return inputs
}

async function commonDirOf(gitAt: GitAt, store: string): Promise<string | undefined> {
  if (!existsSync(store)) return undefined
  try {
    const out = (await gitAt(store)(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
    return out === "" ? undefined : out
  } catch {
    return undefined
  }
}

async function hasCommit(gitAt: GitAt, gitDir: string, sha: string): Promise<boolean> {
  if (!existsSync(gitDir)) return false
  try {
    await gitAt(gitDir)(["cat-file", "-e", `${sha}^{commit}`])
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
async function physicalHolders(gitAt: GitAt, gitDir: string, sha: string, seen: Set<string> = new Set()): Promise<string[]> {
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
export async function resolveCustodyGroupRefs(options: Readonly<{
  gitAt: GitAt
  bay: string
  at: string
  inputs: readonly CustodyInput[]
}>): Promise<readonly MintedCustodyRef[]> {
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
      const ref = envCustodyRef(options.bay, options.at, input.sha)
      const key = `${holder}\u0000${ref}`
      if (seen.has(key)) continue
      seen.add(key)
      refs.push({ gitDir: holder, ref, sha: input.sha })
    }
  }
  return refs
}

/** Mint one group: each resolved ref create-only, under the lease of the store that holds it. */
export async function mintEnvCustodyGroup(options: Readonly<{
  gitAt: GitAt
  bay: string
  at: string
  inputs: readonly CustodyInput[]
}>): Promise<readonly MintedCustodyRef[]> {
  const refs = await resolveCustodyGroupRefs(options)
  for (const entry of refs) {
    await envCustodyLease(entry.gitDir).run(() =>
      mintEnvCustodyRef({ git: runIn(options.gitAt, entry.gitDir), gitDir: entry.gitDir, bay: options.bay, at: options.at, sha: entry.sha }),
    )
  }
  return refs
}

/** Retire a group's refs, each exact-value and under its own store's lease. Absent is success (a retried close). */
export async function retireEnvCustodyGroup(options: Readonly<{
  gitAt: GitAt
  refs: readonly MintedCustodyRef[]
}>): Promise<readonly Readonly<{ ref: string; gitDir: string; outcome: "retired" | "absent" }>[]> {
  const outcomes: Array<Readonly<{ ref: string; gitDir: string; outcome: "retired" | "absent" }>> = []
  for (const entry of options.refs) {
    const outcome = await envCustodyLease(entry.gitDir).run(() =>
      retireEnvCustodyRef({ git: runIn(options.gitAt, entry.gitDir), gitDir: entry.gitDir, ref: entry.ref, sha: entry.sha }),
    )
    outcomes.push({ ref: entry.ref, gitDir: entry.gitDir, outcome })
  }
  return outcomes
}

export type CustodyCensus = Readonly<{
  /** Every (bay, at) any registered worktree names. A set per bay: two live worktrees may share a bay. */
  liveAt: ReadonlyMap<string, ReadonlySet<string>>
  /** Bays a registered worktree's missing record might still name (its own path basename, the default bay). */
  unknownBays: ReadonlySet<string>
  /** A worktree list read failure or an unreadable record: accept no retirement this pass. */
  preserveAll: boolean
  unreadable: readonly string[]
  missing: readonly string[]
}>

/**
 * Read every registered worktree's opening record. The main checkout is a registered worktree too; that it never ran
 * `yrd env open` is a real answer (it names no custody), not an unknown.
 */
export async function readCustodyCensus(options: Readonly<{ gitAt: GitAt; root: string }>): Promise<CustodyCensus> {
  const liveAt = new Map<string, Set<string>>()
  const unknownBays = new Set<string>()
  const unreadable: string[] = []
  const missing: string[] = []
  let preserveAll = false
  let rows: Awaited<ReturnType<typeof registeredWorktrees>>
  try {
    rows = await registeredWorktrees(options.gitAt(resolve(options.root)))
  } catch (error) {
    return {
      liveAt,
      unknownBays,
      preserveAll: true,
      unreadable: [`worktree list unreadable: ${error instanceof Error ? error.message : String(error)}`],
      missing,
    }
  }
  for (const row of rows) {
    let admin: string
    try {
      admin = (await options.gitAt(row.path)(["rev-parse", "--absolute-git-dir"])).trim()
    } catch (error) {
      preserveAll = true
      unreadable.push(`${row.path}: worktree admin dir unreadable (${error instanceof Error ? error.message : String(error)})`)
      continue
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
  return { liveAt, unknownBays, preserveAll, unreadable, missing }
}

export type EnvCustodySweep = Readonly<{ retired: readonly string[]; preserved: readonly string[] }>

/**
 * Sweep one store's groups. A bay a registered worktree names keeps exactly the instants it names; any group no
 * registered worktree names is residue and is retired. Unknown bays (a missing record's default name) and everything
 * unreadable are preserved and named.
 */
export async function sweepEnvCustodyRefs(options: Readonly<{
  git: GitRun
  gitDir: string
  liveAt?: ReadonlyMap<string, ReadonlySet<string>>
  unknown?: ReadonlySet<string>
  preserveAll?: boolean
}>): Promise<EnvCustodySweep> {
  const git: GitRun = (args) => options.git(["--git-dir", options.gitDir, ...args])
  const listed = await git(["for-each-ref", "--format=%(refname) %(objectname)", ENV_REF_ROOT])
  const retired: string[] = []
  const preserved: string[] = []
  const readable = new Map<string, { ref: string; sha: string; at: string }[]>()
  for (const line of listed.stdout.split("\n")) {
    const [ref, sha] = line.trim().split(" ")
    if (ref === undefined || sha === undefined) continue
    const parsed = parseEnvCustodyRef(ref)
    if (parsed === undefined || parsed.sha !== sha) {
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
      const outcome = await retireEnvCustodyRef({ git: options.git, gitDir: options.gitDir, ref: entry.ref, sha: entry.sha })
      if (outcome === "retired") retired.push(entry.ref)
      else preserved.push(entry.ref)
    }
  }
  return { retired, preserved }
}

export type CustodySweepReport = Readonly<{
  retired: readonly string[]
  preserved: readonly string[]
  /** Stores the sweep could not read or lease; their groups were left alone. */
  skipped: readonly Readonly<{ store: string; why: string }>[]
}>

/** Run the general sweep over every store, each under its own lease, from one census taken before the first retire. */
export async function sweepCustodyStores(options: Readonly<{
  gitAt: GitAt
  stores: readonly string[]
  census: CustodyCensus
}>): Promise<CustodySweepReport> {
  const retired: string[] = []
  const preserved: string[] = []
  const skipped: Array<Readonly<{ store: string; why: string }>> = []
  const seen = new Set<string>()
  for (const store of options.stores) {
    if (seen.has(store)) continue
    seen.add(store)
    try {
      const outcome = await envCustodyLease(store).run(() =>
        sweepEnvCustodyRefs({
          git: runIn(options.gitAt, store),
          gitDir: store,
          liveAt: options.census.liveAt,
          unknown: options.census.unknownBays,
          preserveAll: options.census.preserveAll,
        }),
      )
      retired.push(...outcome.retired.map((ref) => `${store}: ${ref}`))
      preserved.push(...outcome.preserved.map((ref) => `${store}: ${ref}`))
    } catch (error) {
      skipped.push({ store, why: error instanceof Error ? error.message : String(error) })
    }
  }
  return { retired, preserved, skipped }
}

/**
 * The stores a sweep must visit: the root repo's surviving common dir, every registered worktree's recorded closure
 * stores, and the root's own module stores (`<common>/modules/**`, where a submodule's objects physically live).
 */
export async function custodyStoreUniverse(options: Readonly<{ gitAt: GitAt; root: string }>): Promise<readonly string[]> {
  const root = resolve(options.root)
  const stores = new Set<string>()
  const rootCommon = await commonDirOf(options.gitAt, root)
  if (rootCommon !== undefined) stores.add(rootCommon)
  if (rootCommon !== undefined) {
    const modules = join(rootCommon, "modules")
    for (const dir of gitDirsBelow(modules, 2)) stores.add(dir)
  }
  try {
    const rows = await registeredWorktrees(options.gitAt(root))
    for (const row of rows) {
      if ((await commonDirOf(options.gitAt, row.path)) === undefined) continue
      try {
        await walkRecordedClosure({ gitIn: options.gitAt, root: row.path, commit: row.head ?? "HEAD", excluded: [] }, async (link) => {
          const store = await commonDirOf(options.gitAt, link.store)
          if (store !== undefined) stores.add(store)
          return store !== undefined
        })
      } catch {
        // A worktree mid-removal or with an unreadable store contributes no stores; the census already decided
        // whether retirement was allowed at all.
      }
    }
  } catch {
    // Worktree list unreadable: the census says preserveAll, and the root store is still swept conservatively.
  }
  return [...stores]
}

/** Directories below `dir` that look like git dirs (have a HEAD file), at most `depth` levels of `modules/` nesting. */
function gitDirsBelow(dir: string, depth: number): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(dir, entry.name)
    if (existsSync(join(path, "HEAD"))) found.push(path)
    if (depth > 0) found.push(...gitDirsBelow(join(path, "modules"), depth - 1))
  }
  return found
}

/** The lease every custody write in one store takes, shared with git-super's own mutations. */
export function envCustodyLease(storeGitDir: string, options: Readonly<{ timeoutMs?: number }> = {}): Exclusive {
  return createExclusive(join(storeGitDir, "yrd-worktree-mutations"), { timeoutMs: options.timeoutMs ?? DEFAULT_MUTATION_LOCK_WAIT_MS })
}
