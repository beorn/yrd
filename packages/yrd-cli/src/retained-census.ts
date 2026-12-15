/**
 * The retained-modules census (#33010): how many stores `env close` retained are still inside their own recorded
 * `retainUntil`, how many are past it, and which cannot be classified, read from each store's manifest only, with no
 * size walk. A store past its deadline is a retirement candidate for git-super's own remover, which re-proves it
 * per entry; this census decides nothing.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

export type RetainedCensus =
  | Readonly<{ root: string; state: "absent" }>
  | Readonly<{
      root: string
      state: "read"
      total: number
      live: number
      /** Past `retainUntil`, legacy manifests included. */
      expired: number
      /** Expired, but the manifest predates `writerLocks`; git-super keeps these as legacy-unrecorded. */
      expiredLegacy: number
      /** Expired non-legacy manifests missing notCompared: named separately and never retired. */
      expiredMissingNotCompared: readonly string[]
      /**
       * Expired non-legacy entries with notCompared recorded; retirement still re-verifies every gate. Oldest
       * `retainUntil` first, then by name (#43145): the rank walk measures a window of this order.
       */
      expiredEntries: readonly string[]
      /** Each expired entry's own `retainUntil`, as its manifest wrote it (#43145). */
      expiredUntil: Readonly<Record<string, string>>
      oldestExpired: string | null
      /** A manifest with no, or an unparseable, `retainUntil`, or one that is not JSON: never a candidate. */
      malformed: readonly Readonly<{ name: string; reason: string }>[]
      /** A store directory with no `manifest.json`: never a candidate. */
      noManifest: readonly string[]
      /** Diagnostic only: an invocation-owned preparation marker never grants retirement authority. */
      /** Unusable markers explain unknown state without adding a second store category. */
      preparationProblems?: Readonly<Record<string, string>>
      unpublished?: readonly Readonly<{
        name: string
        sourceGitDir: string
        createdAt: string
        reason: "preparing" | "interrupted publication"
      }>[]
    }>

/**
 * The one line `env close` prints after retaining (@cto dc77f630): a directory count only, because the full census
 * parses every manifest (9.7 s on the live 8,560-store root) and close must stay fast. It points at the full census.
 */
export function retainedCloseLine(root: string): string {
  if (!existsSync(root)) return `no retained stores: ${root} does not exist`
  const stores = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length
  return `${stores} retained store(s) under ${root}; yrd env retained counts the expired ones`
}

/**
 * #44485 (@cto 197865ab): absent means the root does not exist, nothing else. existsSync answers false for a root it
 * cannot stat (EACCES on a parent, ELOOP), which made a nightly report "0 expired" when it had read nothing; any
 * failure but ENOENT now refuses by name.
 */
function rootAbsent(root: string): boolean {
  try {
    statSync(root)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true
    throw new Error(`retained census: cannot read the retention root ${root}: ${(error as Error).message}`, {
      cause: error,
    })
  }
}

export function censusRetainedStores(root: string, now: number): RetainedCensus {
  if (rootAbsent(root)) return { root, state: "absent" }
  let live = 0
  let expired = 0
  let expiredLegacy = 0
  const expiredMissingNotCompared: string[] = []
  const expiredEntries: string[] = []
  const expiredRows: { name: string; at: number }[] = []
  const expiredUntil: Record<string, string> = {}
  let oldest: { at: number; text: string } | null = null
  const malformed: { name: string; reason: string }[] = []
  const noManifest: string[] = []
  const preparationProblems: Record<string, string> = {}
  const unpublished: {
    name: string
    sourceGitDir: string
    createdAt: string
    reason: "preparing" | "interrupted publication"
  }[] = []
  const notePreparation = (name: string, reason: "preparing" | "interrupted publication"): boolean => {
    const markerPath = join(root, name, "preparation.json")
    if (!existsSync(markerPath)) return false
    try {
      const value: unknown = JSON.parse(readFileSync(markerPath, "utf8"))
      const marker = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}
      if (
        marker.version !== 1 ||
        marker.state !== "preparing" ||
        typeof marker.sourceGitDir !== "string" ||
        marker.sourceGitDir === "" ||
        typeof marker.createdAt !== "string" ||
        Number.isNaN(Date.parse(marker.createdAt))
      ) {
        preparationProblems[name] = `preparation marker ${markerPath} is invalid; state unknown`
        return false
      }
      unpublished.push({ name, sourceGitDir: marker.sourceGitDir, createdAt: marker.createdAt, reason })
      return true
    } catch (error) {
      preparationProblems[name] =
        `preparation marker ${markerPath} could not be read; state unknown: ${error instanceof Error ? error.message : String(error)}`
      return false
    }
  }
  const names = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  for (const name of names) {
    const path = join(root, name, "manifest.json")
    if (!existsSync(path)) {
      noManifest.push(name)
      notePreparation(name, "preparing")
      continue
    }
    let manifest: unknown
    try {
      manifest = JSON.parse(readFileSync(path, "utf8"))
    } catch (error) {
      const interrupted = notePreparation(name, "interrupted publication")
      malformed.push({
        name,
        reason: `${interrupted ? "interrupted publication; " : ""}manifest is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    const record = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>) : {}
    const retainUntil = record.retainUntil
    const at = typeof retainUntil === "string" ? Date.parse(retainUntil) : Number.NaN
    if (typeof retainUntil !== "string" || Number.isNaN(at)) {
      const interrupted = notePreparation(name, "interrupted publication")
      malformed.push({
        name,
        reason:
          (interrupted ? "interrupted publication; " : "") +
          (retainUntil === undefined
            ? "manifest records no retainUntil"
            : `retainUntil ${JSON.stringify(retainUntil)} is not a date`),
      })
      continue
    }
    if (at > now) {
      live++
      continue
    }
    expired++
    if (!("writerLocks" in record)) expiredLegacy++
    else if (!("notCompared" in record)) expiredMissingNotCompared.push(name)
    else {
      expiredRows.push({ name, at })
      expiredUntil[name] = retainUntil
    }
    if (oldest === null || at < oldest.at) oldest = { at, text: retainUntil }
  }
  expiredRows.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const row of expiredRows) expiredEntries.push(row.name)
  return {
    root,
    state: "read",
    total: names.length,
    live,
    expired,
    expiredLegacy,
    expiredMissingNotCompared,
    expiredEntries,
    expiredUntil,
    oldestExpired: oldest?.text ?? null,
    malformed,
    noManifest,
    ...(Object.keys(preparationProblems).length === 0 ? {} : { preparationProblems }),
    ...(unpublished.length === 0 ? {} : { unpublished: unpublished.sort((a, b) => a.name.localeCompare(b.name)) }),
  }
}
