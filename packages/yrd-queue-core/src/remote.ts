/** Remote identity and branch advertisement checks shared by event queues. */
import type { Git } from "./git.ts"
import { lstatSync } from "node:fs"
import { join, resolve } from "node:path"
import { createLogger } from "loggily"
import { createProcess, gitTransportEnvironment, type ProcessResult } from "@yrd/process"

/** A credential-config health fact; keys never contain URL subsections or values. */
export type GitAuthCure = Readonly<{
  repo: string
  key: string
  outcome: "cured" | "refused"
  reason?: "author-config"
  /** Host-supplied submitter, only when tied to the exact author head being inspected. */
  author?: string
}>

/** Remove URL credentials before a queue-owned transport or diagnostic sees the address. */
export function queueTransportUrl(url: string, env: NodeJS.ProcessEnv): string {
  if (env.YRD_GITHUB_CREDENTIAL_HELPER === undefined) return url
  // Preserve Git's transport spelling; URL serialisation otherwise changes local
  // paths and repository identity. SSH's usual GitHub user becomes the same
  // HTTPS transport selected by the queue's insteadOf policy.
  const https = url.replace(/^ssh:\/\/git@github\.com\//iu, "https://github.com/")
  return https.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/iu, "$1")
}

function safeConfigKey(key: string): string {
  return key
    .replace(/^(credential|http|url)\..*\.([^.]+)$/iu, "$1.<url>.$2")
    .replace(/^remote\..*\.(url|pushurl)$/iu, "remote.<remote>.$1")
    .replace(/[\r\n\t]/gu, "?")
}

type ConfigRow = Readonly<{ scope: string; origin: string; key: string; value: string }>

/**
 * Cure only a queue-owned repository's own config before its Git operations.
 * The launcher-selected helper cannot override URL-scoped extraHeader values
 * or embedded passwords. Included auth config is refused: the queue has no
 * custody of that file. Inspection uses a private, silent Process because the
 * normal Git invocation journal would persist the credentials being removed.
 * Author custody is inspection only: unsafe config is refused without a write.
 */
export async function preflightQueueGitConfig(
  repo: string,
  source: NodeJS.ProcessEnv,
  report: (event: GitAuthCure) => void = (event) =>
    console.error(
      `queue-health: auth-config-${event.outcome} repo=${JSON.stringify(event.repo)} key=${event.key}${event.reason === undefined ? "" : ` reason=${event.reason}`}; value withheld`,
    ),
  custody: "owned" | "author" = "owned",
  executable = "git",
): Promise<void> {
  if (source.YRD_GITHUB_CREDENTIAL_HELPER === undefined) return
  const env = { ...gitTransportEnvironment(source), GIT_NO_LAZY_FETCH: "1" }
  const location = `repo=${JSON.stringify(repo)}`
  const refuse = (detail: string, key = "config"): never => {
    report({
      repo,
      key: safeConfigKey(key),
      outcome: "refused",
      ...(custody === "author" ? { reason: "author-config" as const } : {}),
    })
    throw new Error(`queue-health: auth-config-refused ${location}: refused ${detail}; value withheld`)
  }
  await using process = createProcess({
    cwd: repo,
    env,
    inject: { log: createLogger("yrd:git-auth", [{ level: "silent" }]) },
  })
  const run = async (args: readonly string[], detail: string, key = "config"): Promise<string> => {
    let result: ProcessResult
    try {
      result = await process.run({ argv: [executable, ...args], cwd: repo, env, timeoutMs: 10_000 })
    } catch {
      return refuse(detail, key)
    }
    if (
      result.exitCode !== 0 ||
      result.signal !== null ||
      result.timedOut ||
      result.stalled ||
      result.sweepFailure !== undefined ||
      result.outputTruncation !== undefined
    ) {
      return refuse(detail, key)
    }
    return result.stdout
  }
  const owned = new Set<string>()
  if (custody === "owned") {
    const common = (
      await run(["rev-parse", "--path-format=absolute", "--git-common-dir"], "repository config lookup")
    ).trim()
    const gitdir = (await run(["rev-parse", "--absolute-git-dir"], "worktree config lookup")).trim()
    owned.add(join(common, "config"))
    owned.add(join(gitdir, "config.worktree"))
  }
  // Read-only admission also applies before the first clone, where no local
  // repository exists yet. Effective config is still readable there; only a
  // cure needs repository-owned config paths.
  const read = async (): Promise<ConfigRow[]> => {
    const output = await run(
      ["config", "--null", "--show-scope", "--show-origin", "--includes", "--list"],
      "config inspection",
    )
    const fields = output.split("\0")
    if (fields.pop() !== "" || fields.length % 3 !== 0) return refuse("incomplete config inspection")
    const rows: ConfigRow[] = []
    for (let index = 0; index < fields.length; index += 3) {
      const [scope, origin, entry] = fields.slice(index, index + 3)
      if (scope === undefined || origin === undefined || entry === undefined) {
        return refuse("incomplete config inspection")
      }
      const split = entry.indexOf("\n")
      rows.push({
        scope,
        origin,
        key: split < 0 ? entry : entry.slice(0, split),
        value: split < 0 ? "" : entry.slice(split + 1),
      })
    }
    return rows
  }
  const repaired = (row: ConfigRow): Readonly<{ key: string; value: string }> | undefined => {
    if (/^credential\./iu.test(row.key) || /^http(?:\..*)?\.extraheader$/iu.test(row.key)) return undefined
    const rewrite = /^url\.(.*)\.(pushinsteadof|insteadof)$/iu
    return {
      key: row.key.replace(
        rewrite,
        (_key: string, url: string, operation: string) => `url.${queueTransportUrl(url, env)}.${operation}`,
      ),
      value:
        rewrite.test(row.key) || /^remote\..*\.(?:pushurl|url)$/iu.test(row.key)
          ? queueTransportUrl(row.value, env)
          : row.value,
    }
  }
  const changes = new Map<string, { file: string; key: string; rows: ConfigRow[] }>()
  const rows = await read()
  for (const row of rows) {
    if (row.scope !== "local" && row.scope !== "worktree") continue
    const clean = repaired(row)
    if (clean !== undefined && clean.key === row.key && clean.value === row.value) continue
    const key = safeConfigKey(row.key)
    if (custody === "author") return refuse(`author-config ${key}`, key)
    if (!row.origin.startsWith("file:")) return refuse(`unowned ${key}`, key)
    const file = resolve(repo, row.origin.slice(5))
    if (!owned.has(file)) return refuse(`included ${key}`, key)
    let symlink: boolean
    try {
      symlink = lstatSync(file).isSymbolicLink()
    } catch {
      return refuse(`unowned ${key}`, key)
    }
    if (symlink) return refuse(`symlinked ${key}`, key)
    changes.set(`${file}\0${row.key}`, {
      file,
      key: row.key,
      rows: rows.filter((item) => item.origin === row.origin && item.key === row.key),
    })
  }
  for (const change of changes.values()) {
    const key = safeConfigKey(change.key)
    await run(["config", "--file", change.file, "--unset-all", change.key], `cure of ${key}`, key)
    for (const row of change.rows) {
      const clean = repaired(row)
      if (clean !== undefined) {
        await run(["config", "--file", change.file, "--add", clean.key, clean.value], `cure of ${key}`, key)
      }
    }
    report({ repo, key, outcome: "cured" })
  }
  for (const row of await read()) {
    if (row.scope !== "local" && row.scope !== "worktree") continue
    const clean = repaired(row)
    if (clean === undefined || clean.key !== row.key || clean.value !== row.value) {
      return refuse(`verification of ${safeConfigKey(row.key)}`, row.key)
    }
  }
}

/**
 * The default branch as `remote` itself answers it: a remote name, a path or a URL. It needs no
 * repository, so an address outside one resolves; a path or URL is never a remote name, so it is
 * asked directly rather than looked up in a clone's records (@dev/review2 P3 on ef04e3a459).
 */
export async function remoteHead(git: Git, remote: string): Promise<string> {
  const out = await git(["ls-remote", "--symref", remote, "HEAD"])
  const branch = /^ref:\s+refs\/heads\/(.+)\s+HEAD$/mu.exec(out)?.[1]
  if (branch === undefined || branch === "") {
    throw new Error(`${remote}/HEAD did not name a queue branch; set the remote's HEAD or pass --queue <branch>`)
  }
  return branch
}

/** Root-only witnesses from the same advertisement as the queue records. */
export type QueueObservation = Readonly<{
  checked: readonly Readonly<{ mergeOid: string; recordRef: string; recordOid: string }>[]
  fence: Readonly<{ prefixes: readonly string[]; refs: readonly Readonly<{ ref: string; oid: string }>[] }>
}>

/** Confirm a branch omitted by a broad remote listing before treating it as deleted. */
export const DEFAULT_BRANCH_DELETION_GRACE_MS = 75_000

export type BranchOmission = Readonly<{
  branch: string
  answer: "present" | "absent" | "error"
  ms: number
  protected: boolean
  remainingMs: number
  error?: string
}>

/** Repair one broad remote advertisement for its open submitted branches. */
export async function repairMissingBranchHeads(
  listed: ReadonlyMap<string, string>,
  open: readonly Readonly<{ branch: string; openedAt: number }>[],
  remote: string,
  listExact: (ref: string) => Promise<ReadonlyMap<string, string>>,
  now: () => number = Date.now,
  graceMs = DEFAULT_BRANCH_DELETION_GRACE_MS,
): Promise<Readonly<{ heads: Map<string, string>; omissions: readonly BranchOmission[] }>> {
  if (!Number.isFinite(graceMs) || graceMs < 60_000) {
    throw new Error(`${remote}: branch deletion confirmation needs a grace window of at least 60 seconds`)
  }
  const heads = new Map(listed)
  const omissions: BranchOmission[] = []
  const checked = new Set<string>()
  let checkedAt: number | undefined
  for (const change of open) {
    const ref = `refs/heads/${change.branch}`
    if (!Number.isFinite(change.openedAt)) throw new Error(`${remote} ${ref}: opening time is not readable`)
    if (listed.has(ref) || checked.has(ref)) continue
    checked.add(ref)
    checkedAt ??= now()
    if (!Number.isFinite(checkedAt)) {
      throw new Error(`${remote} ${ref}: branch deletion confirmation clock is not finite`)
    }
    const started = Date.now()
    let answer: BranchOmission["answer"]
    let error: string | undefined
    try {
      const exact = (await listExact(ref)).get(ref)
      if (exact === undefined) answer = "absent"
      else {
        heads.set(ref, exact)
        answer = "present"
      }
    } catch (cause) {
      answer = "error"
      error = `${remote} ${ref}: ${cause instanceof Error ? cause.message : String(cause)}`
    }
    const remainingMs = Math.max(0, change.openedAt + graceMs - checkedAt)
    omissions.push({
      branch: change.branch,
      answer,
      ms: Date.now() - started,
      protected: answer === "error" || (answer === "absent" && remainingMs > 0),
      remainingMs,
      ...(error === undefined ? {} : { error }),
    })
  }
  return { heads, omissions }
}

/** The remotes this repository has, by name. */
export async function remoteNames(git: Git): Promise<readonly string[]> {
  return (await git(["remote"]))
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name !== "")
}

/** The declared transport address, before Git's transport-only URL rewriting. */
export async function remoteUrl(git: Git, remote: string): Promise<string> {
  if (!(await remoteNames(git)).includes(remote)) {
    if (remote.includes(":") || remote.includes("/")) return remote
    throw new Error(`queue remote ${remote}: no configured remote or transport address`)
  }
  // Fetch uses the first URL; scalar config lookup returns the last. Keep
  // that same identity before insteadOf rewrites only the transport address.
  const url = (await git(["config", "--null", "--get-all", `remote.${remote}.url`])).split("\0")[0]
  if (url === undefined || url === "") {
    throw new Error(`queue remote ${remote}: expected remote.${remote}.url is missing or empty`)
  }
  return url
}

const YRD = "yrd"

/**
 * The remote name for a declared `remote:`: the name itself when the
 * repository has it; else the declaration is a URL and the remote is `yrd`,
 * added at that URL when missing (§ The change: `yrd submit` adds the `yrd`
 * remote from `.yrd.yml` when missing). A name that is neither is loud.
 */
export async function resolveRemote(git: Git, declared: string): Promise<string> {
  const names = await remoteNames(git)
  if (names.includes(declared)) return declared
  if (!declared.includes(":") && !declared.includes("/")) {
    throw new Error(`.yrd.yml remote: ${declared} is neither a remote of this repository nor a URL`)
  }
  if (names.includes(YRD)) {
    const url = await remoteUrl(git, YRD)
    if (url !== declared) throw new Error(`the remote ${YRD} is at ${url}, not at the declared ${declared}`)
    return YRD
  }
  await git(["remote", "add", YRD, declared])
  return YRD
}
