import { mergeBases, readCompleteGitSuperDiff, type Git } from "./git.ts"
import type { QueueRunOptions } from "./run.ts"

type ReviewInput = Readonly<{
  head: string
  candidate: string
  targetParent: string
  receipt: string | undefined
}>

type PublicationReview =
  | { kind: "go"; receipt: string; journalPath: string; approvedHead: string }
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

/** The equivalence prover `readPublicationVerdict` calls for every commit a verdict names. */
export function proveCommitEquivalence(git: Git, submitted: string, base: string): ProveEquivalent {
  let submittedIdentity: ReturnType<typeof readCommitIdentity> | undefined
  return async (name) => {
    if (!/^[0-9a-f]{12,64}$/u.test(name)) return { kind: "refuse", reason: `invalid commit name ${name}` }
    const matches = (await git([...localObjects, "rev-parse", `--disambiguate=${name}`]))
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
    const [head] = matches
    // A protected COMPONENT change is reviewed at its component commit, which the round's root git can
    // never hold. The carrier is the submitted root head's OWN diff from its base: exactly one moved
    // gitlink, whose new value is the reviewed sha. Anything else — a stale pin left in place beside a
    // root edit, a rider on a protected file, a second component — is not what that verdict covered, so
    // it needs a root-carrier GO instead (@cto 221b7a57 revise of a4a80725).
    if (head === undefined) {
      // The base is the commit the queue merges onto (the round's captured target parent), never the head's
      // parent: a change of several commits must have its WHOLE diff judged, or a rider hides in commit one
      // (@cto 74bdbbb0).
      const ancestor = await git([...localObjects, "merge-base", "--is-ancestor", base, submitted]).then(
        () => true,
        () => false,
      )
      if (!ancestor) {
        return {
          kind: "refuse",
          reason: `${base} is not an ancestor of ${submitted}; cannot judge a component verdict over this change`,
        }
      }
      const diff = await readRootDiff(git, base, submitted)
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
          `commit ${name} is not in the root repository, and the change is not one gitlink moved to it: ` +
          `component verdict covers only a change that moves one gitlink to it; this change also touches ` +
          `${others.length === 0 ? "(no path)" : others.join(", ")}: needs a root-carrier GO`,
      }
    }
    if (matches.length !== 1) {
      return { kind: "refuse", reason: `commit prefix ${name} is ambiguous in the queue repository` }
    }
    const approved = await readCommitIdentity(git, head)
    if (approved === undefined) return { kind: "refuse", reason: `object ${name} does not resolve to a commit` }
    const candidate = await (submittedIdentity ??= readCommitIdentity(git, submitted))
    if (candidate === undefined) return { kind: "refuse", reason: `submitted commit ${submitted} is unavailable` }
    if (approved.tree !== candidate.tree) return { kind: "refuse", reason: `commit ${head} has a different tree` }
    if (
      approved.parents.length !== candidate.parents.length ||
      approved.parents.some((parent, index) => parent !== candidate.parents[index])
    ) {
      return { kind: "refuse", reason: `commit ${head} has a different ordered parent list` }
    }
    return { kind: "equivalent", head }
  }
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

/** Judge a protected publication and retain the authority used to approve it. */
export async function reviewPublication(
  git: Git,
  options: Pick<QueueRunOptions, "publicationReviewPaths" | "readPublicationVerdict">,
  change: ReviewInput,
): Promise<PublicationReview | undefined> {
  if (options.publicationReviewPaths === undefined) return undefined
  try {
    const match = await publicationPath(git, options.publicationReviewPaths, change)
    if (match === undefined) return undefined
    if (change.receipt === undefined) {
      return {
        kind: "refuse",
        reason: `${match} requires an exact-head CTO GO or a GO for a proven equivalent; submit with --cto-verdict <message-id>`,
      }
    }
    if (options.readPublicationVerdict === undefined) {
      return { kind: "refuse", reason: `${match}: the local Tribe verdict reader is unavailable` }
    }
    const verdict = await options.readPublicationVerdict(
      change.receipt,
      change.head,
      proveCommitEquivalence(git, change.head, change.targetParent),
    )
    if (verdict.kind === "refuse") return { kind: "refuse", reason: `${match}: ${verdict.reason}` }
    return { ...verdict, receipt: change.receipt }
  } catch (error) {
    return {
      kind: "refuse",
      reason: `could not verify the publication review: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
