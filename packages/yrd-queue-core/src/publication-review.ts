import { mergeBases, readCompleteGitSuperDiff, type Git } from "./git.ts"
import type { QueueRunOptions } from "./run.ts"

type ReviewInput = Readonly<{
  head: string
  candidate: string
  targetParent: string
  receipt: string | undefined
}>

type PublicationReview =
  | { kind: "go"; receipt: string; journalPath: string; approvedHead: string; readerRevision?: string }
  | { kind: "refuse"; reason: string }

type ProveEquivalent = Parameters<NonNullable<QueueRunOptions["readPublicationVerdict"]>>[2]

const localObjects = ["--no-lazy-fetch", "--no-replace-objects"] as const
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
const singletonPaths = [
  "**/migrations/**",
  "**/*migration*.{js,mjs,ts,sql}",
  "**/.yrd.yml",
  "**/.githooks/**",
  "**/agent-rig/hooks/**",
  ".claude/hooks/**",
  ".agents/hooks/**",
  "**/.claude/settings*.json",
  "**/.agents/settings.json",
  "**/packages/{habd,yrd-bay,yrd-cli,yrd-process,yrd-queue-core,yrd-scope}/src/**",
  "**/*daemon*/src/**",
  "**/*guard*.{js,mjs,ts}",
]

async function readCommitIdentity(git: Git, head: string): Promise<{ tree: string; parents: string[] } | undefined> {
  if (!oid.test(head)) throw new Error(`invalid full commit ID ${head}`)
  const raw = await git([...localObjects, "cat-file", "--batch"], `${head}\n`)
  const [metadata, ...headers] = (raw.split("\n\n", 1)[0] ?? "").split("\n")
  const [object, kind] = (metadata ?? "").split(" ")
  if (object !== head || kind !== "commit") return undefined
  const trees = headers.filter((line) => line.startsWith("tree ")).map((line) => line.slice(5))
  const parents = headers.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7))
  const [tree] = trees
  if (tree === undefined || trees.length !== 1 || [tree, ...parents].some((hash) => !oid.test(hash))) {
    throw new Error(`could not read the stored tree and parents for commit ${head}`)
  }
  return { tree, parents }
}

/** One entry of a raw `diff-tree` between a change's base and its head. */
type RawDiffEntry = Readonly<{ oldMode: string; newMode: string; newSha: string; path: string }>

/** What the change's own root diff is, read from the root repository alone. */
async function readRootDiff(git: Git, base: string, submitted: string): Promise<readonly RawDiffEntry[]> {
  if (!oid.test(submitted) || !oid.test(base)) throw new Error(`invalid full commit ID ${submitted} or ${base}`)
  const raw = await git([...localObjects, "diff-tree", "-r", "--no-commit-id", "--raw", base, submitted])
  return raw.split("\n").flatMap((line) => {
    const match = /^:([0-9]{6}) ([0-9]{6}) [0-9a-f]+ ([0-9a-f]+) [A-Z]\t(.+)$/u.exec(line)
    return match === null
      ? []
      : [
          {
            oldMode: match[1] ?? "",
            newMode: match[2] ?? "",
            newSha: match[3] ?? "",
            path: match[4] ?? "",
          },
        ]
  })
}

/**
 * The equivalence prover `readPublicationVerdict` calls for every commit a verdict names.
 *
 * A verdict binds one commit. 40127 accepted that commit or one with the same tree AND the same
 * ordered parent list; a re-cut keeps the files and changes the parent, so the queue asked again
 * for a review whose files were identical. 40998: the question that decides publication is "is
 * the tree that would land the tree the CTO approved?" — `candidate` is the round's prepared
 * merge, so comparing it with the approved commit answers that directly, whatever the parents are.
 *
 * The four conditions a carry must meet, each named in a refusal:
 *  - FILES: `tree(approved) === tree(candidate)` for a root carrier; for a component carrier the
 *    candidate's one gitlink `M` must satisfy `tree(M) === tree(approved)`.
 *  - TARGET MAKE-UP: the candidate is composed onto this round's target, and a target that moved
 *    content of its own changes `tree(candidate)`, so it refuses on FILES and names the paths.
 *  - REVIEW CLASS: `reviewPublication` checks it once a carry is proposed — the protected paths
 *    the candidate would publish under must be the ones the approved head's own diff covered.
 *  - EVIDENCE SCOPE: the verified @cto GO names `name` first and no later NO-GO revokes it
 *    (tools/yrd-cto-verdict.ts, unchanged).
 *
 * 41053: a rebase or a merge of main changes `tree(candidate)` by the target's own movement, so
 * whole-tree FILES refused a change whose own files were the approved ones. When the trees differ,
 * a root carrier still carries on PATCH identity (`carryPatch`): the paths the approved commit
 * changed since its merge base with the target land with the approved content, the landing touches
 * no other path, and the target's movement touches none of them.
 */
export function proveCommitEquivalence(git: Git, submitted: string, base: string, candidate: string): ProveEquivalent {
  let submittedDiff: ReturnType<typeof readRootDiff> | undefined
  let candidateIdentity: ReturnType<typeof readCommitIdentity> | undefined
  /**
   * @chief 0e2c0bde (@dev/fixer e8065357): the change's OWN diff, read from its merge base with the target. `base`
   * is the commit the queue merges onto, and the target normally moves ahead of that merge base — so `base..head`
   * lists the target's own commits as if the change had touched them, which is what made a stale-base diagnosis
   * look real. The landing diff below still starts at the target, because that is what the round composes.
   */
  let changeBase: Promise<string> | undefined
  const fromChangeBase = (): Promise<string> =>
    (changeBase ??= (async () => {
      const bases = await mergeBases(git, submitted, base)
      const [boundary] = bases
      if (boundary === undefined || bases.length !== 1) {
        throw new Error(
          `the submitted head has ${String(bases.length)} merge bases with the target, so its own change is not one diff`,
        )
      }
      return boundary
    })())
  return async (name) => {
    if (!/^[0-9a-f]{12,64}$/u.test(name)) return { kind: "refuse", reason: `invalid commit name ${name}` }
    const matches = (await git([...localObjects, "rev-parse", `--disambiguate=${name}`]))
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
    const [head] = matches
    if (head === undefined) {
      // The approved commit is not an object of this repository, so no tree can be read for it.
      // The only proof left is the change's own root diff: exactly one moved gitlink whose new
      // value IS the approved sha.
      const diff = await (submittedDiff ??= readRootDiff(git, await fromChangeBase(), submitted))
      const [only] = diff
      if (
        diff.length === 1 &&
        only !== undefined &&
        (only.oldMode === "160000" || only.oldMode === "000000") &&
        only.newMode === "160000" &&
        only.newSha.startsWith(name)
      ) {
        return { kind: "equivalent", head: only.newSha }
      }
      const others = diff
        .filter((entry) => !(entry.oldMode === "160000" && entry.newMode === "160000" && entry.newSha.startsWith(name)))
        .map((entry) => entry.path)
      return {
        kind: "refuse",
        reason:
          `commit ${name} is not readable here, so its files cannot be compared with the change's: ` +
          `a component verdict carries only when the queue can read both commits and their trees match; ` +
          `this change also touches ${others.length === 0 ? "(no path)" : others.join(", ")}`,
      }
    }
    if (matches.length !== 1) {
      return { kind: "refuse", reason: `commit prefix ${name} is ambiguous in the queue repository` }
    }
    const approved = await readCommitIdentity(git, head)
    if (approved === undefined) return { kind: "refuse", reason: `object ${name} does not resolve to a commit` }
    const landing = await (candidateIdentity ??= readCommitIdentity(git, candidate))
    if (landing === undefined) return { kind: "refuse", reason: `the candidate ${candidate} is unavailable` }
    // FILES + TARGET MAKE-UP, root carrier: the round's prepared merge publishes exactly the
    // approved tree, so every path, every blob and the target's contribution are the approved ones.
    if (approved.tree === landing.tree) return { kind: "equivalent", head }
    // A protected COMPONENT change is reviewed at its component commit. Its carrier is the
    // submitted root head's OWN diff from its base: exactly one moved gitlink and nothing else —
    // a stale pin left beside a root edit, a rider on a protected file or a second component is
    // not what the verdict covered and needs a root-carrier GO (@cto 221b7a57 revise of a4a80725).
    // The base is the commit the queue merges onto, never the head's parent: a change of several
    // commits must have its WHOLE diff judged, or a rider hides in commit one (@cto 74bdbbb0).
    const change = await (submittedDiff ??= readRootDiff(git, await fromChangeBase(), submitted))
    const [moved] = change
    const composed = await readRootDiff(git, base, candidate)
    const [publishing] = composed
    if (
      change.length === 1 &&
      composed.length === 1 &&
      moved !== undefined &&
      publishing !== undefined &&
      moved.path === publishing.path &&
      (moved.oldMode === "160000" || moved.oldMode === "000000") &&
      moved.newMode === "160000" &&
      publishing.newMode === "160000"
    ) {
      // FILES, component carrier: the gitlink the round would publish is the approved component
      // commit, or the queue's re-cut of it (24977) whose tree is identical.
      if (publishing.newSha.startsWith(name)) return { kind: "equivalent", head: publishing.newSha }
      const recut = await readCommitIdentity(git, publishing.newSha).catch(() => undefined)
      if (recut !== undefined && recut.tree === approved.tree) {
        return { kind: "equivalent", head: publishing.newSha }
      }
      return {
        kind: "refuse",
        reason:
          `commit ${head} approved ${moved.path} at ${name}, but this change would publish ` +
          `${publishing.newSha}, whose files are not the approved ones` +
          `${recut === undefined ? " (and it is not readable here, so no equality can be proven)" : ""}`,
      }
    }
    const patch = await carryPatch(git, head, base, candidate)
    if (patch === undefined) return { kind: "equivalent", head }
    const others = change
      .filter((entry) => !(entry.oldMode === "160000" && entry.newMode === "160000" && entry.newSha.startsWith(name)))
      .map((entry) => entry.path)
    return {
      kind: "refuse",
      reason:
        `commit ${head} has a different tree: the approved files are not the files that would publish (${patch}); ` +
        `this change touches ${others.length === 0 ? "(no path)" : others.join(", ")}`,
    }
  }
}

/**
 * Whether the round's candidate publishes exactly the approved commit's own change onto this target
 * (41053, @chief 737fb37a). Returns undefined when it does, else the condition that failed:
 *  - FILES: every path the approved commit changed since A = merge-base(approved, target) lands
 *    with the approved mode and object (a deletion stays deleted);
 *  - TARGET MAKE-UP: the landing diff from the target touches no other path (no rider), and the
 *    target's movement since A touches none of those paths (content the GO never saw).
 */
async function carryPatch(git: Git, approved: string, target: string, candidate: string): Promise<string | undefined> {
  const bases = await mergeBases(git, approved, target)
  const [boundary] = bases
  if (boundary === undefined || bases.length !== 1) {
    return `patch: the approved commit has ${String(bases.length)} merge bases with the target, so its own change is not one diff`
  }
  const own = await readRootDiff(git, boundary, approved)
  if (own.length === 0) return "patch: the approved commit changes nothing beyond the target"
  const paths = new Set(own.map((entry) => entry.path))
  const moved = (await readRootDiff(git, boundary, target)).map((entry) => entry.path).filter((path) => paths.has(path))
  if (moved.length > 0) return `patch: the target itself changed ${moved.join(", ")} since the approved base`
  const landing = new Map((await readRootDiff(git, target, candidate)).map((entry) => [entry.path, entry]))
  const riders = [...landing.keys()].filter((path) => !paths.has(path))
  if (riders.length > 0) return `patch: the landing also changes ${riders.join(", ")}`
  const differing = own
    .filter((entry) => {
      const lands = landing.get(entry.path)
      return lands === undefined || lands.newMode !== entry.newMode || lands.newSha !== entry.newSha
    })
    .map((entry) => entry.path)
  if (differing.length > 0) return `patch: ${differing.join(", ")} would not land as approved`
  return undefined
}

/** The protected paths a diff publishes under. */
function matchedPaths(
  diff: Awaited<ReturnType<typeof readCompleteGitSuperDiff>>,
  globs: readonly Bun.Glob[],
): string[] {
  return diff.paths.filter((path) => globs.some((glob) => glob.match(path)))
}

export async function singletonPublicationPath(
  git: Git,
  paths: readonly string[],
  change: Omit<ReviewInput, "receipt">,
): Promise<string | undefined> {
  return publicationPath(git, [...paths, ...singletonPaths], change)
}

async function publicationPath(
  git: Git,
  paths: readonly string[],
  change: Omit<ReviewInput, "receipt">,
): Promise<string | undefined> {
  const globs = paths.map((pattern) => new Bun.Glob(pattern))
  const bases = await mergeBases(git, change.head, change.targetParent)
  if (bases.length === 0) throw new Error("the submitted head has no readable merge base for review scope")
  const diffs = await Promise.all([
    readCompleteGitSuperDiff(git, change.targetParent, change.candidate),
    ...bases.map((base) => readCompleteGitSuperDiff(git, base, change.head)),
  ])
  return diffs.flatMap((diff) => diff.paths).find((path) => globs.some((glob) => glob.match(path)))
}

/** The gate's own words for a protected path that arrives with no verdict; submit says the same, earlier. */
export const missingVerdictReason = (path: string): string =>
  `${path} requires an exact-head CTO GO or a GO for a proven equivalent; submit with --cto-verdict <message-id>`

/**
 * The first protected path a head's OWN change touches, read at submit before any candidate exists (hh 41086).
 * Same globs and same complete diff as the gate. Each target is one local name for the queue's branch; a stale
 * one puts the target's own later changes in the diff, so a path counts only when every readable target shows it.
 * Returns undefined when no path is protected, and throws when no target shares history with the head.
 */
export async function submittedPublicationPath(
  git: Git,
  paths: readonly string[],
  head: string,
  targets: readonly string[],
): Promise<string | undefined> {
  const globs = paths.map((pattern) => new Bun.Glob(pattern))
  let common: string[] | undefined
  for (const target of targets) {
    const bases = await mergeBases(git, head, target)
    if (bases.length === 0) continue
    const matched = new Set(
      (await Promise.all(bases.map((base) => readCompleteGitSuperDiff(git, base, head)))).flatMap((diff) =>
        matchedPaths(diff, globs),
      ),
    )
    common = common === undefined ? [...matched] : common.filter((path) => matched.has(path))
  }
  if (common === undefined) throw new Error("the submitted head has no readable merge base for review scope")
  return common[0]
}

/**
 * REVIEW CLASS, for a carried verdict: the protected paths the round would publish under must be
 * the ones the approved head's own diff already covered. A protected path the target brought in
 * since the review is not covered by it, and is named.
 */
async function carriedReviewClass(
  git: Git,
  paths: readonly string[],
  change: Omit<ReviewInput, "receipt">,
): Promise<{ kind: "ok" } | { kind: "refuse"; reason: string }> {
  const globs = paths.map((pattern) => new Bun.Glob(pattern))
  const bases = await mergeBases(git, change.head, change.targetParent)
  if (bases.length === 0) {
    return { kind: "refuse", reason: "the submitted head has no readable merge base for review scope" }
  }
  const reviewed = new Set(
    (await Promise.all(bases.map((base) => readCompleteGitSuperDiff(git, base, change.head)))).flatMap((diff) =>
      matchedPaths(diff, globs),
    ),
  )
  const publishing = matchedPaths(await readCompleteGitSuperDiff(git, change.targetParent, change.candidate), globs)
  const uncovered = publishing.filter((path) => !reviewed.has(path))
  if (uncovered.length === 0) return { kind: "ok" }
  return {
    kind: "refuse",
    reason:
      `the round would publish protected ${uncovered.join(", ")}, which the approved head's own diff ` +
      `never covered (${reviewed.size === 0 ? "no protected path" : [...reviewed].join(", ")}): the review class changed`,
  }
}

/**
 * Every path whose publication needs the verdict: `publication-review-paths` (which also lands alone) and
 * `verdict-paths` (which may land in a batch). Undefined when the target declares neither.
 */
export function verdictGatedPaths(
  declared: Pick<QueueRunOptions, "publicationReviewPaths" | "verdictPaths">,
): readonly string[] | undefined {
  if (declared.publicationReviewPaths === undefined && declared.verdictPaths === undefined) return undefined
  return [...new Set([...(declared.publicationReviewPaths ?? []), ...(declared.verdictPaths ?? [])])]
}

/** Judge a protected publication and retain the authority used to approve it. */
export async function reviewPublication(
  git: Git,
  options: Pick<QueueRunOptions, "publicationReviewPaths" | "verdictPaths" | "verdictSeat" | "readPublicationVerdict">,
  change: ReviewInput,
): Promise<PublicationReview | undefined> {
  const paths = verdictGatedPaths(options)
  if (paths === undefined) return undefined
  try {
    const match = await publicationPath(git, paths, change)
    if (match === undefined) return undefined
    if (change.receipt === undefined) {
      return { kind: "refuse", reason: missingVerdictReason(match) }
    }
    if (options.readPublicationVerdict === undefined) {
      return { kind: "refuse", reason: `${match}: the local Tribe verdict reader is unavailable` }
    }
    const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).trim()
    const verdict = await options.readPublicationVerdict(
      change.receipt,
      change.head,
      proveCommitEquivalence(git, change.head, change.targetParent, change.candidate),
      { gitDir, submitted: change.head, base: change.targetParent, candidate: change.candidate },
      // Only a declared seat is passed, so a target without one calls the reader as before.
      ...(options.verdictSeat === undefined ? [] : [options.verdictSeat]),
    )
    if (verdict.kind === "refuse") return { kind: "refuse", reason: `${match}: ${verdict.reason}` }
    if (verdict.approvedHead !== change.head) {
      const carried = await carriedReviewClass(git, paths, change)
      if (carried.kind === "refuse") return { kind: "refuse", reason: `${match}: ${carried.reason}` }
    }
    return { ...verdict, receipt: change.receipt }
  } catch (error) {
    return {
      kind: "refuse",
      reason: `could not verify the publication review: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
