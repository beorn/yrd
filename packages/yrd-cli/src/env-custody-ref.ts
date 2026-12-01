/**
 * Owned env custody refs (#39966, @cto 369ea083): an environment opened on an exact commit keeps that commit readable
 * in the store that HOLDS it, under a ref the environment itself owns:
 *
 *   refs/yrd/env/<encoded bay>/<compact UTC open instant>/<sha>
 *
 * One group per opening, so two environments never share a ref and a bay could not orphan another bay's custody.
 * The ref is minted create-only inside the holding store's mutation lease and BEFORE the opening-lifetime record
 * (`yrd-open.json`) is published: a crash between the two leaves extra retention, never a record naming custody that
 * does not exist. Retirement is exact-value (`update-ref -d <ref> <sha>`) after a successful close, so a ref that moved
 * under a foreign writer is refused, not deleted. Shared `refs/git-super/pins/<sha>` and other bays' groups are never
 * touched: the pin is the lender's custody, this ref is the environment's own.
 */
import { createExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS, type Exclusive } from "git-super/exclusive"
import { join } from "node:path"

export const ENV_REF_ROOT = "refs/yrd/env"

export type GitRun = (args: readonly string[]) => Promise<Readonly<{ code: number; stdout: string; stderr: string }>>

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
  const [, encoded, compact, sha] = match
  const at = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}T${compact.slice(9, 11)}:${compact.slice(11, 13)}:${
    compact.slice(13, 15)
  }.${compact.slice(15, 18)}Z`
  return { bay: decodeURIComponent(encoded), at, sha }
}

async function objectFormatZeros(git: GitRun): Promise<string> {
  const format = (await git(["rev-parse", "--show-object-format"])).stdout.trim()
  return "0".repeat(format === "sha256" ? 64 : 40)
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

export type EnvCustodySweep = Readonly<{ retired: readonly string[]; preserved: readonly string[] }>

/**
 * Sweep one store's groups. A bay is retired only when it is conclusively unregistered; a registered bay keeps exactly
 * its newest readable opening and loses older readable ones. Anything unreadable, and any bay the caller reports as
 * unknown custody, is preserved and named.
 */
export async function sweepEnvCustodyRefs(options: Readonly<{
  git: GitRun
  gitDir: string
  /** Bays the caller proved are no longer registered anywhere. */
  unregistered: ReadonlySet<string>
  /** Bays whose custody could not be decided; never retired. */
  unknown?: ReadonlySet<string>
  /** Bays proved registered, with the instant their live record names when it is readable. */
  liveAt?: ReadonlyMap<string, string | undefined>
}>): Promise<EnvCustodySweep> {
  const git: GitRun = (args) => options.git(["--git-dir", options.gitDir, ...args])
  const listed = await git(["for-each-ref", "--format=%(refname) %(objectname)", ENV_REF_ROOT])
  const retired: string[] = []
  const preserved: string[] = []
  const readable = new Map<string, { ref: string; sha: string; at: string; compact: string }[]>()
  for (const line of listed.stdout.split("\n")) {
    const [ref, sha] = line.trim().split(" ")
    if (ref === undefined || sha === undefined) continue
    const parsed = parseEnvCustodyRef(ref)
    if (parsed === undefined || parsed.sha !== sha) {
      preserved.push(ref)
      continue
    }
    const group = readable.get(parsed.bay) ?? []
    group.push({ ref, sha, at: parsed.at, compact: compactOpenInstant(parsed.at) })
    readable.set(parsed.bay, group)
  }
  for (const [bay, group] of readable) {
    if (options.unknown?.has(bay) === true) {
      preserved.push(...group.map((entry) => entry.ref))
      continue
    }
    // A bay the caller said nothing about is not the sweep's to judge: only an explicitly unregistered bay, or one
    // whose live instant the caller proved, is acted on. A registered bay whose record could not be read is unknown.
    if (options.unregistered.has(bay) === false && options.liveAt?.has(bay) !== true) {
      preserved.push(...group.map((entry) => entry.ref))
      continue
    }
    if (options.liveAt?.has(bay) === true && options.liveAt.get(bay) === undefined) {
      preserved.push(...group.map((entry) => entry.ref))
      continue
    }
    const kept = [...group].sort((a, b) => (a.compact < b.compact ? 1 : -1))[0]
    for (const entry of group) {
      const keep = options.unregistered.has(bay) ? false : entry === kept || entry.at === options.liveAt?.get(bay)
      if (keep) {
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

/** The lease every custody write in one store takes, shared with git-super's own mutations. */
export function envCustodyLease(storeGitDir: string, options: Readonly<{ timeoutMs?: number }> = {}): Exclusive {
  return createExclusive(join(storeGitDir, "yrd-worktree-mutations"), { timeoutMs: options.timeoutMs ?? DEFAULT_MUTATION_LOCK_WAIT_MS })
}
