import { mergeBases, readCompleteGitSuperDiff, type Git } from "./git.ts"
import type { QueueRunOptions } from "./run.ts"
import { isAbsolute } from "node:path"

type ReviewInput = Readonly<{
  head: string
  candidate: string
  targetParent: string
  receipt: string | undefined
}>

type VerdictReader = NonNullable<QueueRunOptions["readPublicationVerdict"]>
type Verdict = Awaited<ReturnType<VerdictReader>>
type PublicationReview = (Extract<Verdict, { kind: "go" }> & { receipt: string }) | Extract<Verdict, { kind: "refuse" }>
type ProveEquivalent = Parameters<VerdictReader>[2]
type ReadAuthorship = Parameters<VerdictReader>[3]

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

function proveCommitEquivalence(git: Git, submitted: string): ProveEquivalent {
  let submittedIdentity: ReturnType<typeof readCommitIdentity> | undefined
  return async (name) => {
    if (!/^[0-9a-f]{12,64}$/u.test(name)) return { kind: "refuse", reason: `invalid commit name ${name}` }
    const matches = (await git([...localObjects, "rev-parse", `--disambiguate=${name}`]))
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
    const [head] = matches
    if (head === undefined) return { kind: "refuse", reason: `commit ${name} is unavailable in the queue repository` }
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
  return (await publicationScope(git, [...paths, ...singletonPaths], change)).path
}

async function publicationScope(git: Git, paths: readonly string[], change: Omit<ReviewInput, "receipt">) {
  const globs = paths.map((pattern) => new Bun.Glob(pattern))
  const bases = await mergeBases(git, change.head, change.targetParent)
  if (bases.length === 0) throw new Error("the submitted head has no readable merge base for review scope")
  const diffs = await Promise.all([
    readCompleteGitSuperDiff(git, change.targetParent, change.candidate),
    ...bases.map((base) => readCompleteGitSuperDiff(git, base, change.head)),
  ])
  return {
    path: diffs.flatMap((diff) => diff.paths).find((path) => globs.some((glob) => glob.match(path))),
    submittedRepositories: diffs.slice(1).flatMap((diff) => diff.consultedRepositories),
  }
}

function publicationAuthorship(git: Git, change: ReviewInput, repositories: readonly unknown[]): ReadAuthorship {
  return async () => {
    const ranges = new Map<string, { path: string; root?: string; from?: string; to: string }>()
    ranges.set(".", { path: ".", from: change.targetParent, to: change.head })
    for (const repository of repositories) {
      if (
        typeof repository !== "object" ||
        repository === null ||
        !("path" in repository) ||
        typeof repository.path !== "string"
      ) {
        throw new Error("Git returned a malformed review repository")
      }
      if (repository.path === ".") continue
      const from = "from" in repository ? repository.from : undefined
      const to = "to" in repository ? repository.to : undefined
      if (from === to && typeof from === "string" && oid.test(from)) continue
      // Removed repositories contribute no commits to the submitted head.
      if (to === undefined && typeof from === "string" && oid.test(from)) continue
      if (
        !("root" in repository) ||
        typeof repository.root !== "string" ||
        !isAbsolute(repository.root) ||
        typeof to !== "string" ||
        !oid.test(to) ||
        (from !== undefined && (typeof from !== "string" || !oid.test(from)))
      ) {
        throw new Error(`Git returned a malformed authorship range for ${repository.path}`)
      }
      const range = { path: repository.path, root: repository.root, from, to }
      ranges.set(JSON.stringify(range), range)
    }
    const commits: Array<{ repository: string; commit: string; author: string; actorSessions: string[] }> = []
    for (const { path, root, from, to } of ranges.values()) {
      const output = await git([
        ...(root === undefined ? [] : ["-C", root]),
        ...localObjects,
        "log",
        "-z",
        "--format=%H%x00%an%x00%(trailers:key=Actor-Session,valueonly,separator=%x1f)",
        to,
        ...(from === undefined ? [] : [`^${from}`]),
        "--",
      ])
      if (output === "") continue
      const fields = output.split("\0")
      if (fields.pop() !== "" || fields.length % 3 !== 0) {
        throw new Error(`Git authorship output is malformed in ${path}`)
      }
      for (let i = 0; i < fields.length; i += 3) {
        const [commit, author, actorSessions] = fields.slice(i, i + 3)
        if (
          commit === undefined ||
          !oid.test(commit) ||
          author === undefined ||
          author.trim() === "" ||
          actorSessions === undefined
        ) {
          throw new Error(`Git authorship output lacks a commit or author in ${path}`)
        }
        commits.push({
          repository: path,
          commit,
          author,
          actorSessions: actorSessions === "" ? [] : actorSessions.split("\x1f").map((session) => session.trim()),
        })
      }
    }
    return commits
  }
}

/** Judge a protected publication and retain the authority used to approve it. */
export async function reviewPublication(
  git: Git,
  options: Pick<QueueRunOptions, "publicationReviewPaths" | "readPublicationVerdict">,
  change: ReviewInput,
): Promise<PublicationReview | undefined> {
  if (options.publicationReviewPaths === undefined) return undefined
  try {
    const { path: match, submittedRepositories } = await publicationScope(git, options.publicationReviewPaths, change)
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
      proveCommitEquivalence(git, change.head),
      publicationAuthorship(git, change, submittedRepositories),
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
