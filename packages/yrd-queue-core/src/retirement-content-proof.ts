/**
 * @failure A rebuilt landing keeps its branch forever because reachability ignores equivalent patches, so
 * retirement judges a landed branch unreached (34265); or a whitespace-only difference (a space inside a string
 * literal) passes for the same change, so retirement deletes a branch whose program the target never received
 * (44682); or a branch that never held more than its binding outlives its closed environment (31855).
 * @level l2 (real Git; the fixture lives in packages/yrd-cli/tests/retirement-content-proof.test.ts)
 * @consumer Yrd post-merge local and root retirement, the close of an unused environment, the powered drop's failed-change guard, and the shared-main updater's ref-delete drain
 * @testonly none
 */
import type { Git } from "./git.ts"

const REFS = "%(trailers:key=Refs,valueonly,separator=%x2C)"

/**
 * The issue `branch` was bound to, when the branch never held anything else (31855). Its own log has to say so: made on
 * a commit the target has, then moved once, by `yrd env open`, to `tip`, which keeps that commit's files and names the
 * same issue. The log says who made the commit; its message alone proves nothing, anybody can write one like it. With a
 * longer log (work that was reset away), another one or none the answer is undefined.
 */
export async function onlyBoundTo(git: Git, target: string, branch: string, tip: string): Promise<string | undefined> {
  const [bound, made, ...more] = (
    await git(["reflog", "show", `--format=%H%x09%T%x09%P%x09${REFS}%x09%gs`, `refs/heads/${branch}`, "--"])
  )
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split("\t"))
  if (bound === undefined || made === undefined || more.length > 0) return undefined
  const [commit, files, parents, refs, ...said] = bound
  const [base, baseFiles] = made
  const issue = /^yrd env open: bind (\S.*)$/u.exec(said.join("\t"))?.[1]
  if (issue === undefined || refs !== issue || commit !== tip) return undefined
  if (base === undefined || parents !== base || files !== baseFiles) return undefined
  return (await git(["rev-list", "--max-count=1", base, "--not", target])).trim() === "" ? issue : undefined
}

/**
 * Whether every commit the target lacks from `tip` already has a commit in the target making the byte-identical
 * change: the branch was rebuilt (re-landed as its own commits) before landing, so it carries no content the
 * target never received without sharing ancestry (34265). `git cherry` finds the candidates, but its patch-id
 * ignores whitespace, so "NewYork" and "New York" match there (44682); the proof is an exact comparison of each
 * commit's patch, whitespace and binary bytes included, ignoring only hunk line numbers and blob ids, as a
 * rebuild onto a moved target shifts them. The claim is about such commits in the target's history, never about
 * the target's current tree and never about a multi-commit squash. Deliberately narrower than a tree
 * comparison: a merge, and a commit with no patch of its own, are never proven this way, so they stay unique to
 * the branch and the call answers false.
 */
export async function patchEquivalentOffTarget(git: Git, target: string, tip: string): Promise<boolean> {
  // `git cherry` never lists a merge, so anything a merge introduced — a conflict resolution, a submodule
  // bump — is invisible to its patch list. A tip whose off-target range holds a merge is not proven this
  // way and keeps, even when its linear commits all match (@cto review, 34265).
  if ((await git(["rev-list", "--merges", `${target}..${tip}`])).trim() !== "") return false
  const commits = (await git(["rev-list", "--no-merges", "--parents", `${target}..${tip}`]))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.split(" "))
  // No off-target commits means the tip is reachable from the target; ancestry is the proof there.
  if (commits.length === 0) return false
  // `git cherry` compares patch-ids, and every commit with no patch shares git's empty patch-id, so a graph-only
  // branch commit is reported `- ` against an UNRELATED empty commit in the target and the branch would be
  // deleted with its own history (@dev/4, 34265). A range holding a commit whose tree equals its parent's is
  // not proven, whatever its paths are called.
  if (await holdsEmptyCommit(git, commits)) return false
  // Lookup: any commit git cherry finds no candidate for (`+ `) is unique to the branch.
  const listed = (await git(["cherry", target, tip]))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  if (listed.length === 0 || !listed.every((line) => line.startsWith("- "))) return false
  // Proof: each branch commit's exact patch is some target commit's exact patch (44682).
  const paths = (
    await git(["log", "--no-merges", "--no-renames", "--name-only", "-z", "--format=", `${target}..${tip}`])
  )
    .split("\0")
    .filter((path) => path !== "")
  // A path holding a newline cannot be passed on the pathspec stdin below; keep rather than guess.
  if (paths.length === 0 || paths.some((path) => path.includes("\n"))) return false
  const own = await exactPatches(git, `^${target}\n${tip}\n`)
  const onTarget = new Set(
    (
      await exactPatches(
        git,
        `^${tip}\n${target}\n--\n${[...new Set(paths)].map((path) => `:(literal)${path}`).join("\n")}\n`,
      )
    ).values(),
  )
  return own.size === commits.length && [...own.values()].every((patch) => patch !== "" && onTarget.has(patch))
}

/**
 * Each non-merge commit's patch against its parent, keyed by commit, for the revisions (and, after `--`, the
 * literal paths) on `stdin`. `--full-diff` keeps a path-selected commit's whole patch, so a target commit that
 * also changed other paths never passes for a branch commit that changed one. Every byte stays except `index`
 * lines (blob ids) and hunk-header line numbers, which a rebuild onto a moved target changes; `--binary` puts a
 * binary change's own bytes in the patch, where a bare "Binary files differ" would equate any two.
 */
async function exactPatches(git: Git, stdin: string): Promise<Map<string, string>> {
  const out = await git(
    [
      "log",
      "--stdin",
      "--no-merges",
      "--full-diff",
      "--patch",
      "--binary",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--format=%x00%H",
    ],
    stdin,
  )
  const patches = new Map<string, string>()
  for (const record of out.split("\0").slice(1)) {
    const newline = record.indexOf("\n")
    const commit = newline === -1 ? record : record.slice(0, newline)
    const patch = (newline === -1 ? "" : record.slice(newline + 1))
      .split("\n")
      .filter((line) => !line.startsWith("index "))
      .map((line) => (line.startsWith("@@ ") ? "@@" : line))
      .join("\n")
      .replace(/^\n+|\n+$/gu, "")
    patches.set(commit, patch)
  }
  return patches
}

/**
 * Whether any of these commits changes nothing: its tree equals its first parent's tree. Reading trees rather
 * than a path listing keeps the answer out of reach of a file named like a commit id (@dev/4, 34265), and a
 * commit whose parent or tree cannot be read is kept rather than assumed empty or assumed non-empty.
 */
async function holdsEmptyCommit(git: Git, commits: readonly (readonly string[])[]): Promise<boolean> {
  if (commits.some(([, parent]) => parent === undefined)) return true
  const query = commits.flatMap(([commit, parent]) => [`${commit}^{tree}`, `${parent}^{tree}`])
  const trees = (await git(["cat-file", "--batch-check"], `${query.join("\n")}\n`))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  return commits.some((_, index) => {
    const own = trees[index * 2]?.split(" ")
    const parent = trees[index * 2 + 1]?.split(" ")
    // Missing replies are `<query> missing`; only a reported tree supplies an object id to compare.
    if (own?.[1] !== "tree" || parent?.[1] !== "tree") return true
    return own[0] === parent[0]
  })
}
