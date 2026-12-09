/**
 * #42467: an environment a failed close left half-removed. git's `worktree remove --force` deletes the admin dir
 * recursively and stops at its first failure, so a close that verified its retained copy and then lost the delete
 * (a concurrent writer put a lock dir back into a module store) leaves a registration whose admin dir has no HEAD.
 * Every later close then dies on its first git call ("gitfile does not point to a valid repository").
 *
 * The cure restores the registration from that close's own verified retained copy (HEAD, commondir, and each module
 * store git had already deleted) and hands it back to the normal close, so every census, clean-state, publication and
 * retention check runs again on the restored tree. Nothing is restored without a copy that verifies; a deleted store
 * still holding anything but its lock dir is refused, never overwritten.
 */
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, join, relative, resolve } from "node:path"
import { rebuildRetainedCopyProof, verifyRetainedCopy } from "git-super"
import { envCustodyLease } from "./env-custody-ref.ts"

const LOCK_DIR = "yrd-worktree-mutations"

/** The admin dir `<path>/.git` names, when the checkout's gitfile points at one that exists but lost its HEAD. */
export function halfRemovedAdmin(path: string): string | undefined {
  let text: string
  try {
    text = readFileSync(join(path, ".git"), "utf8")
  } catch (error) {
    // silent-fallback-allow: not a gitfile (a .git directory, or none): not this shape, and the normal close reads it
    if ((error as NodeJS.ErrnoException).code === "EISDIR" || (error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined
    }
    throw error
  }
  const named = /^gitdir: (.+)\n?$/u.exec(text)?.[1]
  if (named === undefined) return undefined
  const admin = resolve(path, named)
  return existsSync(admin) && !existsSync(join(admin, "HEAD")) ? admin : undefined
}

/** Module stores below a retained modules tree, as paths relative to it: a dir with HEAD, and its own `modules`. */
function storesBelow(dir: string, prefix = ""): string[] {
  const found: string[] = []
  for (const child of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    if (!child.isDirectory()) continue
    const rel = prefix === "" ? child.name : join(prefix, child.name)
    if (existsSync(join(dir, rel, "HEAD"))) {
      found.push(rel)
      if (existsSync(join(dir, rel, "modules"))) found.push(...storesBelow(dir, join(rel, "modules")))
    } else {
      found.push(...storesBelow(dir, rel))
    }
  }
  return found
}

/**
 * Restore a half-removed registration from its newest verified retained copy, under the root writer lease that
 * every removal holds. Returns what it restored, for the close to name; throws, changing nothing, when no copy
 * verifies or a deleted store holds anything but lock leftovers.
 */
export async function restoreHalfRemoved(
  options: Readonly<{ path: string; admin: string; common: string; retentionRoot: string }>,
): Promise<Readonly<{ head: string; copy: string; stores: readonly string[] }>> {
  const { path, admin, common, retentionRoot } = options
  return envCustodyLease(common).run(async () => {
    const modules = join(admin, "modules")
    const inspected: string[] = []
    const candidates: Array<{ entry: string; createdAt: number; retained: string; head: string }> = []
    const children = existsSync(retentionRoot) ? readdirSync(retentionRoot, { withFileTypes: true }) : []
    for (const child of children) {
      if (!child.isDirectory() || !child.name.startsWith(`${basename(path)}-`)) continue
      const entry = join(retentionRoot, child.name)
      const rebuilt = rebuildRetainedCopyProof(entry, retentionRoot)
      if (typeof rebuilt === "string") {
        inspected.push(`${entry}: ${rebuilt}`)
        continue
      }
      const { head, createdAt } = rebuilt.stored
      if (
        rebuilt.path !== path ||
        rebuilt.modules !== modules ||
        typeof head !== "string" ||
        typeof createdAt !== "string"
      ) {
        inspected.push(`${entry}: names another environment or records no head`)
        continue
      }
      candidates.push({ entry, createdAt: Date.parse(createdAt), retained: rebuilt.retained, head })
    }
    candidates.sort((a, b) => b.createdAt - a.createdAt)
    for (const candidate of candidates) {
      const proof = rebuildRetainedCopyProof(candidate.entry, retentionRoot)
      if (typeof proof === "string") continue
      const verified = await verifyRetainedCopy(proof, common)
      if (verified.status !== "ok") {
        inspected.push(`${candidate.entry}: ${JSON.stringify(verified)}`)
        continue
      }
      const deleted = storesBelow(candidate.retained).filter((rel) => !existsSync(join(modules, rel, "HEAD")))
      for (const rel of deleted) {
        const live = join(modules, rel)
        const left =
          existsSync(live) && statSync(live).isDirectory() ? readdirSync(live).filter((name) => name !== LOCK_DIR) : []
        if (left.length > 0) {
          throw new Error(
            `environment ${path} is half-removed and its module store ${live} lost HEAD but still holds ${left.join(", ")}; ` +
              `nothing was restored. Compare it with the retained copy ${join(candidate.retained, rel)} before removing it`,
          )
        }
      }
      for (const rel of deleted) {
        rmSync(join(modules, rel), { recursive: true, force: true })
        cpSync(join(candidate.retained, rel), join(modules, rel), { recursive: true })
      }
      if (!existsSync(join(admin, "commondir"))) writeFileSync(join(admin, "commondir"), `${relative(admin, common)}\n`)
      writeFileSync(join(admin, "HEAD"), `${candidate.head}\n`)
      return { head: candidate.head, copy: candidate.entry, stores: deleted }
    }
    throw new Error(
      `environment ${path} is half-removed (its admin dir ${admin} has no HEAD) and no verified retained copy under ` +
        `${retentionRoot} names it; nothing was changed. Inspected: ${inspected.length === 0 ? "none" : inspected.join("; ")}`,
    )
  })
}
