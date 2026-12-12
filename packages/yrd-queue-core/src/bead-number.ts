/**
 * The bead number a path carries, or null when it is not a bead file's. The same grammar as km's own
 * `numericBeadIdFromPath` (#37793 AC2, @cto 10:48) — the number survives a `km mv`, the storage id does not — and
 * Hightea's `beadNumberFromPath` pins the same cases. km owns the rule; this copy exists because yrd must not
 * depend on km. One copy in Yrd: the in-progress columns and the body-line closer (hh 44543) both read it.
 */
export function beadNumberFromPath(path: string): number | null {
  const stripped = path.startsWith("./") ? path.slice(2) : path
  const normalized = stripped.endsWith(".md") ? stripped.slice(0, -3) : stripped
  if (!normalized.startsWith("@")) return null
  const leafStart = normalized.lastIndexOf("/")
  if (leafStart < 0) return null
  const leaf = normalized.slice(leafStart + 1)
  if (/^\d{4}-\d{2}-\d{2}/u.test(leaf)) return null
  const match = /^(\d{4,})-.+$/u.exec(leaf)
  if (match === null) return null
  const number = Number.parseInt(match[1] as string, 10)
  return Number.isInteger(number) && number >= 0 ? number : null
}
