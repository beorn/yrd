import { mergeBases, readCompleteGitSuperDiff, type Git } from "./git.ts"
import type { QueueRunOptions } from "./run.ts"

type ReviewInput = Readonly<{
  head: string
  candidate: string
  targetParent: string
  receipt: string | undefined
}>

/** Returns the named reason the change must stay off the target, when present. */
export async function publicationReviewRefusal(
  git: Git,
  options: Pick<QueueRunOptions, "publicationReviewPaths" | "readPublicationVerdict">,
  change: ReviewInput,
): Promise<string | undefined> {
  if (options.publicationReviewPaths === undefined) return undefined
  try {
    const globs = options.publicationReviewPaths.map((pattern) => new Bun.Glob(pattern))
    const bases = await mergeBases(git, change.head, change.targetParent)
    if (bases.length === 0) return "the submitted head has no readable merge base for review scope"
    const diffs = await Promise.all([
      readCompleteGitSuperDiff(git, change.targetParent, change.candidate),
      ...bases.map((base) => readCompleteGitSuperDiff(git, base, change.head)),
    ])
    const match = diffs.flatMap(({ paths }) => paths).find((path) => globs.some((glob) => glob.match(path)))
    if (match === undefined) return undefined
    if (change.receipt === undefined) {
      return `${match} requires an exact-head CTO GO; submit with --cto-verdict <message-id>`
    }
    if (options.readPublicationVerdict === undefined) return `${match}: the local Tribe verdict reader is unavailable`
    const verdict = await options.readPublicationVerdict(change.receipt, change.head)
    if (verdict.kind === "refuse") return `${match}: ${verdict.reason}`
    return undefined
  } catch (error) {
    return `could not verify the publication review: ${error instanceof Error ? error.message : String(error)}`
  }
}
