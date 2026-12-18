import { isAncestor, mergeBases, readCompleteGitSuperDiff, type Git } from "./git.ts"

/**
 * Whether a commit of the head's own history is already on the queue's branch, answered from a store that saw the
 * merge (this host's queue clone), never from origin (hh 42525, @cto f3060f89). Throws when it cannot answer.
 */
export type LandedProbe = (commit: string) => Promise<boolean>

/** How far back the submit pre-check looks for a landed commit of the head's own history before using the local base. */
export const LANDED_WALK_CAP = 64

/** One target's review base at submit, and the line that says which it is and why. */
type SubmitReviewBase = Readonly<{ bases: readonly string[]; line?: string; landed: boolean }>

/**
 * hh 42525: a stale local target (an author's origin/<queue> that predates a merge minutes old) puts the base before a
 * parent that already landed, so the pre-check charged the head with that parent's protected files (a303b907 asked
 * for a GO on git-state-mutation-sink.ts, which only its merged parent c3d0a6b8 changed). Walk target..head newest
 * first and take the first commit the probe says has landed as the base; past the cap, or with no probe, the merge
 * base as before. Each line names the base, so a surprising GO ask is explained by the line that made it.
 */
async function submitReviewBase(
  git: Git,
  head: string,
  target: string,
  landed: LandedProbe | undefined,
): Promise<SubmitReviewBase> {
  const local = await mergeBases(git, head, target)
  // A head that merged the target carries that target commit as a second parent (#43888 ruling (a)): the
  // round's final diff starts there, so submit reviews it there too. A criss-cross leaves an older commit
  // among the merge bases whose diff names the target's own protected work, which the change never wrote.
  const parents = (await git(["show", "-s", "--format=%P", head])).trim().split(/\s+/u).filter(Boolean)
  for (const parent of parents.slice(1)) {
    if (!(await isAncestor(git, parent, target))) continue
    return {
      bases: [parent],
      landed: false,
      line: `publication paths from ${parent.slice(0, 12)} (the target commit this head merged), not the local target ${target.slice(0, 12)}`,
    }
  }
  if (landed === undefined) return { bases: local, landed: false }
  const own = (
    await git(["rev-list", "--topo-order", `--max-count=${String(LANDED_WALK_CAP + 1)}`, `${target}..${head}`])
  )
    .split("\n")
    .filter((line) => line !== "")
  const short = (sha: string) => sha.slice(0, 12)
  try {
    for (const commit of own.slice(0, LANDED_WALK_CAP)) {
      if (await landed(commit)) {
        return {
          bases: [commit],
          landed: true,
          line: `publication paths from ${short(commit)} (already landed per the queue clone), not the local target ${short(target)}`,
        }
      }
    }
  } catch (error) {
    return {
      bases: local,
      landed: false,
      line:
        `the queue clone could not say what has landed (${error instanceof Error ? error.message : String(error)}); ` +
        `publication paths from the local target ${short(target)}`,
    }
  }
  return {
    bases: local,
    landed: false,
    line:
      own.length > LANDED_WALK_CAP
        ? `no landed ancestor within ${String(LANDED_WALK_CAP)} commits; publication paths from the local target ${short(target)}`
        : `none of the head's ${String(own.length)} own commit(s) has landed per the queue clone; publication paths from the local target ${short(target)}`,
  }
}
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

/** One entry of a raw `diff-tree` between two commits. */
type RawDiffEntry = Readonly<{ oldMode: string; newMode: string; oldSha: string; newSha: string; path: string }>

/** What the change's own root diff is, read from the root repository alone. */
async function readRootDiff(git: Git, base: string, submitted: string): Promise<readonly RawDiffEntry[]> {
  if (!oid.test(submitted) || !oid.test(base)) throw new Error(`invalid full commit ID ${submitted} or ${base}`)
  const raw = await git([...localObjects, "diff-tree", "-r", "--no-commit-id", "--raw", base, submitted])
  return raw.split("\n").flatMap((line) => {
    const match = /^:([0-9]{6}) ([0-9]{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\t(.+)$/u.exec(line)
    return match === null
      ? []
      : [
          {
            oldMode: match[1] ?? "",
            newMode: match[2] ?? "",
            oldSha: match[3] ?? "",
            newSha: match[4] ?? "",
            path: match[5] ?? "",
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
export function proveCommitEquivalence(
  git: Git,
  submitted: string,
  base: string,
  candidate: string,
  declaredRootPaths: readonly string[] | undefined = undefined,
): ProveEquivalent {
  let submittedDiff: ReturnType<typeof readRootDiff> | undefined
  let candidateIdentity: ReturnType<typeof readCommitIdentity> | undefined
  /**
   * @chief 0e2c0bde (@dev/fixer e8065357): the change's OWN diff, read from its merge base with the target. `base`
   * is the commit the queue merges onto, and the target normally moves ahead of that merge base — so `base..head`
   * lists the target's own commits as if the change had touched them, which is what made a stale-base diagnosis
   * look real. The landing diff below still starts at the target, because that is what the round composes.
   */
  /**
   * @cto ad64e4ba (c): when the candidate is the derive's recompose `[compose, carrier]`, the commit the round
   * composed ONTO is the compose's first parent. Reading `compose..candidate` would see only the carrier and call
   * the approved change missing, so every landing diff below reads from the pre-derive target.
   */
  /** The queue's derive recompose, when the candidate is one, and the commit its compose stands on. */
  let composedOnto: Promise<Readonly<{ compose: string; parent: string }> | undefined> | undefined
  const deriveCompose = (): Promise<Readonly<{ compose: string; parent: string }> | undefined> =>
    (composedOnto ??= (async () => {
      const recompose = await readCommitObject(git, candidate)
      if (recompose === undefined || recompose.parents.length !== 2) return undefined
      const compose = recompose.parents[0]
      const carrierSha = recompose.parents[1]
      if (compose === undefined || carrierSha === undefined) return undefined
      const carrier = await readCommitObject(git, carrierSha)
      if (carrier === undefined) return undefined
      // A carrier reachable from the submitted head is the submitter's own work wearing the carrier's shape: its
      // author name is free text. Reading the landing diff from the target's parent for it would move the base
      // the round's own change is judged against, so the carrier is not followed at all.
      if ((await mergeBases(git, carrierSha, submitted)).includes(carrierSha)) return undefined
      if (/^Derived-From: ([0-9a-f]{40,64})$/mu.exec(carrier.message)?.[1] !== compose) return undefined
      const composed = await readCommitObject(git, compose)
      const parent = composed?.parents[0]
      return parent === undefined ? undefined : { compose, parent }
    })())
  let preDeriveTarget: Promise<string> | undefined
  const fromTarget = (): Promise<string> =>
    (preDeriveTarget ??= (async () => (await deriveCompose())?.parent ?? base)())
  let changeBase: Promise<string> | undefined
  const fromChangeBase = (): Promise<string> =>
    (changeBase ??= (async () => {
      const bases = await mergeBases(git, submitted, await fromTarget())
      const [boundary] = bases
      if (boundary === undefined || bases.length !== 1) {
        throw new Error(
          `the submitted head has ${String(bases.length)} merge bases with the target, so its own change is not one diff`,
        )
      }
      return boundary
    })())
  return async (name) => {
    // The round composes onto the target it names; a derive recompose whose compose stands on any other commit
    // would move the base every read below is judged against. Assert it here instead of reading it back from
    // the candidate, and refuse by name rather than proving against a substituted base.
    const derive = await deriveCompose()
    if (derive !== undefined && derive.parent !== base) {
      return {
        kind: "refuse",
        reason: `the derive compose ${derive.compose} is based on ${derive.parent}, not this round's target ${base}`,
      }
    }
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
    const landingTarget = await fromTarget()
    const published = await readRootDiff(git, landingTarget, candidate)
    const publishing = published.find((entry) => moved !== undefined && entry.path === moved.path)
    if (
      change.length === 1 &&
      moved !== undefined &&
      publishing !== undefined &&
      (moved.oldMode === "160000" || moved.oldMode === "000000") &&
      moved.newMode === "160000" &&
      publishing.newMode === "160000"
    ) {
      // FILES, component carrier: the gitlink the round would publish is the approved component
      // commit, or the queue's re-cut of it (24977) whose tree is identical. A carrier the queue's
      // own derive composed may ride beside it (@cto ad64e4ba (c)).
      const readable = await readCommitIdentity(git, publishing.newSha).catch(() => undefined)
      if (publishing.newSha.startsWith(name) || readable?.tree === approved.tree) {
        const riders = await unexplainedRiders(
          git,
          candidate,
          published,
          [publishing.path],
          declaredRootPaths ?? [],
          submitted,
          landingTarget,
        )
        if (riders === undefined) return { kind: "equivalent", head: publishing.newSha }
        return { kind: "refuse", reason: `commit ${head} publishes ${publishing.path} as approved, but ${riders}` }
      }
      return {
        kind: "refuse",
        reason:
          `commit ${head} approved ${moved.path} at ${name}, but this change would publish ` +
          `${publishing.newSha}, whose files are not the approved ones` +
          `${readable === undefined ? " (and it is not readable here, so no equality can be proven)" : ""}`,
      }
    }
    const patch = await carryPatch(git, head, await fromTarget(), candidate, declaredRootPaths ?? [], submitted)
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

/** The parts of a stored commit the derive-carrier proof reads beyond `readCommitIdentity`: who wrote it, and its message. */
type CommitObject = Readonly<{ tree: string; parents: string[]; author: string; message: string }>

async function readCommitObject(git: Git, head: string): Promise<CommitObject | undefined> {
  if (!oid.test(head)) throw new Error(`invalid full commit ID ${head}`)
  // `show --format` rather than a batch-header read: a batch body served through the queue's git seam has come back
  // cut at the message's first paragraph, and a carrier is recognised by the trailer in that second paragraph.
  let metadata: string
  try {
    metadata = await git([...localObjects, "show", "-s", "--format=%T%n%P%n%an", head])
  } catch (error) {
    const stored = await git([...localObjects, "cat-file", "-e", `${head}^{commit}`]).then(
      () => true,
      () => false,
    )
    if (stored) throw error
    // silent-fallback-allow: a commit the queue's store does not hold is a named carrier refusal at every caller
    // ("carrier not reproduced by derive-again: … is unavailable"), never a pass.
    return undefined
  }
  const [tree, parentLine = "", author] = metadata.split("\n")
  const parents = parentLine.split(" ").filter(Boolean)
  if (tree === undefined || author === undefined || !oid.test(tree) || parents.some((hash) => !oid.test(hash))) {
    throw new Error(`could not read the stored tree, parents and author for commit ${head}`)
  }
  const message = await git([...localObjects, "show", "-s", "--format=%B", head])
  return { tree, parents, author, message }
}

/** A JSON value with object keys sorted at every depth, so two revisions compare by content and never by key order. */
function stableJson(value: unknown): string {
  const sortKeys = (_key: string, item: unknown): unknown =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : item
  return JSON.stringify(value, sortKeys)
}

/**
 * Whether two revisions of a component's package.json differ only in `overrides` — the one field the queue's
 * derive writes. A change to any other field, the dependency ranges included, is an author's edit, not a carrier.
 */
async function overridesOnly(git: Git, from: string, to: string): Promise<string | undefined> {
  const read = async (commit: string): Promise<string | undefined> => {
    const text = await git([...localObjects, "show", `${commit}:package.json`])
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const { overrides: _overrides, ...rest } = parsed as Record<string, unknown>
    return stableJson(rest)
  }
  const [before, after] = await Promise.all([read(from), read(to)])
  if (before === undefined || after === undefined) return "its package.json is not a JSON object"
  return before === after ? undefined : "its package.json changes more than overrides"
}

/** The carrier's commit inside one pin: yrd-authored, and only the override entries it exists to write. */
async function pinIsDerived(git: Git, path: string, from: string, to: string): Promise<string | undefined> {
  const commit = await readCommitObject(git, to)
  if (commit === undefined) return `${path}: the derived commit ${to} is unreadable`
  if (commit.author !== "yrd") return `${path}: the derived commit is authored by ${commit.author}, not yrd`
  const change = await readRootDiff(git, from, to)
  const unexpected = change.filter((entry) => entry.path !== "package.json" && entry.path !== "bun.lock")
  if (unexpected.length > 0) {
    return `${path}: the derived commit touches ${unexpected.map((entry) => entry.path).join(", ")}, not only package.json/bun.lock`
  }
  return change.some((entry) => entry.path === "package.json") ? overridesOnly(git, from, to) : undefined
}

type DeriveCarrier = Readonly<{ kind: "carrier"; paths: readonly string[] }>
type DeriveCarrierProof = DeriveCarrier | Readonly<{ kind: "refuse"; reason: string }>

/**
 * The derive carrier the queue itself composed into this candidate (@cto ad64e4ba (c), f5b1da79 (v)).
 *
 * A round's own derive output may ride its landing, but only as facts read from the commits the gate already
 * holds — never from a stored event row, and never from a yrd-authored commit inside the submitted head. The
 * candidate is the recompose `[compose, carrier]`; the carrier's message names that same compose in
 * `Derived-From:`, the carrier is authored by yrd, its own diff is only pins and the target's declared
 * `derive-root-paths:` files, and each pin's internal commit is yrd-authored and touches only the override
 * entries in package.json/bun.lock.
 *
 * `derive-again` on the final candidate is the content proof and is enforced by the verifier before publish: a
 * dirty second run throws `DeriveFailed`, so no such candidate reaches this gate. Every missing or mismatched
 * fact refuses by that name, and the rider stays named as a rider.
 */
async function deriveCarrier(
  git: Git,
  candidate: string,
  declaredRootPaths: readonly string[],
  submitted: string,
  target: string,
): Promise<DeriveCarrierProof | undefined> {
  const notReproduced = (condition: string): DeriveCarrierProof => ({
    kind: "refuse",
    reason: `carrier not reproduced by derive-again: ${condition}`,
  })
  const landing = await readCommitObject(git, candidate)
  if (landing === undefined) return notReproduced(`the candidate ${candidate} is unavailable`)
  if (landing.parents.length !== 2) return undefined
  const compose = landing.parents[0]
  const carrierSha = landing.parents[1]
  if (compose === undefined || carrierSha === undefined) {
    return notReproduced(`the candidate ${candidate} is not a two-parent recompose`)
  }
  // The author name is free text a submitter writes on its own head, so it proves nothing by itself: a carrier
  // that IS the submitted head, or an ancestor of it, is the submitter's work wearing the carrier's shape.
  if ((await mergeBases(git, carrierSha, submitted)).includes(carrierSha)) {
    return notReproduced(`the carrier ${carrierSha.slice(0, 12)} is the submitted head or one of its ancestors`)
  }
  const carrier = await readCommitObject(git, carrierSha)
  if (carrier === undefined) return notReproduced(`the carrier ${carrierSha} is unavailable`)
  const derivedFrom = /^Derived-From: ([0-9a-f]{40,64})$/mu.exec(carrier.message)?.[1]
  if (derivedFrom !== compose) {
    return notReproduced(`the carrier's Derived-From is ${derivedFrom ?? "(absent)"}, not the composed ${compose}`)
  }
  if (carrier.author !== "yrd") return notReproduced(`the carrier is authored by ${carrier.author}, not yrd`)
  const [carrierParent] = carrier.parents
  if (carrierParent === undefined) return notReproduced("the carrier has no parent to read its own change from")
  // The carrier stands on this round's target, or on the compose it derives from in a train round. Any other base
  // would let its own diff read a pin move the landing never makes, so the base is asserted, never inferred.
  if (carrierParent !== target && carrierParent !== compose) {
    return notReproduced(
      "the carrier " +
        carrierSha.slice(0, 12) +
        " stands on " +
        carrierParent.slice(0, 12) +
        ", not this round's target " +
        target.slice(0, 12),
    )
  }
  const change = await readRootDiff(git, carrierParent, carrierSha)
  if (change.length === 0) return notReproduced("the carrier changes nothing")
  const paths: string[] = []
  for (const entry of change) {
    if (entry.newMode === "160000") {
      if (entry.oldMode !== "160000") return notReproduced(`the carrier adds the submodule ${entry.path}`)
      const why = await pinIsDerived(git, entry.path, entry.oldSha, entry.newSha)
      if (why !== undefined) return notReproduced(why)
    } else if (!declaredRootPaths.includes(entry.path)) {
      return notReproduced(`the carrier touches ${entry.path}, which the target's derive-root-paths: does not declare`)
    }
    paths.push(entry.path)
  }
  return { kind: "carrier", paths }
}

/**
 * The paths a landing publishes beyond the approved change. Undefined when there are none or when every one is the
 * queue's own derive carrier; otherwise the named refusal, so a rider never disappears into a carrier claim.
 */
async function unexplainedRiders(
  git: Git,
  candidate: string,
  landing: readonly RawDiffEntry[],
  approvedPaths: readonly string[],
  declaredRootPaths: readonly string[],
  submitted: string,
  target: string,
): Promise<string | undefined> {
  const approved = new Set(approvedPaths)
  const riders = landing.filter((entry) => !approved.has(entry.path))
  if (riders.length === 0) return undefined
  const paths = riders.map((entry) => entry.path)
  const carrier = await deriveCarrier(git, candidate, declaredRootPaths, submitted, target)
  if (carrier === undefined) {
    return riders.some((entry) => entry.newMode === "160000")
      ? `carrier not reproduced by derive-again (the candidate carries no derive carrier); the landing also changes ${paths.join(", ")}`
      : `the landing also changes ${paths.join(", ")}`
  }
  if (carrier.kind === "refuse") return `${carrier.reason}; the landing also changes ${paths.join(", ")}`
  const unexplained = paths.filter((path) => !carrier.paths.includes(path))
  return unexplained.length === 0
    ? undefined
    : `the derive carrier does not explain ${unexplained.join(", ")}; the landing also changes ${paths.join(", ")}`
}

/**
 * Whether the round's candidate publishes exactly the approved commit's own change onto this target
 * (41053, @chief 737fb37a). Returns undefined when it does, else the condition that failed:
 *  - FILES: every path the approved commit changed since A = merge-base(approved, target) lands
 *    with the approved mode and object (a deletion stays deleted);
 *  - TARGET MAKE-UP: the landing diff from the target touches no other path (no rider), and the
 *    target's movement since A touches none of those paths (content the GO never saw).
 */
async function carryPatch(
  git: Git,
  approved: string,
  target: string,
  candidate: string,
  declaredRootPaths: readonly string[],
  submitted: string,
): Promise<string | undefined> {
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
  const landed = await readRootDiff(git, target, candidate)
  const landing = new Map(landed.map((entry) => [entry.path, entry]))
  const riders = await unexplainedRiders(git, candidate, landed, [...paths], declaredRootPaths, submitted, target)
  if (riders !== undefined) return `patch: ${riders}`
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
  return (await publicationScope(git, [...paths, ...singletonPaths], change)).path
}

async function publicationScope(git: Git, paths: readonly string[], change: Omit<ReviewInput, "receipt">) {
  const globs = paths.map((pattern) => new Bun.Glob(pattern))
  // The round's final diff only (#43888 ruling (a)): what the target parent publishes is exactly what lands.
  // The head's merge bases are history the change already contains — main's own protected commits arrive
  // through a main merge and a criss-cross leaves an older branch commit among them — so reading them
  // asked for a GO for work this change never wrote. The consulted repositories come back with their pins
  // so authorship is read for exactly the commits this change carries (#40714).
  const diff = await readCompleteGitSuperDiff(git, change.targetParent, change.candidate)
  return { path: matchedPaths(diff, globs)[0], submittedRepositories: diff.consultedRepositories }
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
  options: { readonly landed?: LandedProbe; readonly report?: (line: string, landed: boolean) => void } = {},
): Promise<string | undefined> {
  const globs = paths.map((pattern) => new Bun.Glob(pattern))
  let common: string[] | undefined
  for (const target of targets) {
    const base = await submitReviewBase(git, head, target, options.landed)
    const bases = base.bases
    if (base.line !== undefined) options.report?.(base.line, base.landed)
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

/**
 * The commits this change carries, repository by repository, handed to the verdict reader so a delegated GO's
 * reviewer is checked against proven authorship rather than trusted (#40714, @cto d1671064). The root range is
 * the change's own diff; each consulted repository contributes the commits between its pins. Read lazily: a
 * direct verdict never asks, and pays nothing.
 */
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

/** How many times a failed latest-verdict reader is asked again before the change is refused. */
export const LATEST_VERDICT_ATTEMPTS = 3
export const LATEST_VERDICT_RETRY_MS = 1_000

/**
 * A change that touches no verdict-gated path may not merge over a verdict on record. A reader that cannot answer is
 * asked again; when it still cannot, the change is refused by name.
 */
export async function latestVerdictReview(
  git: Git,
  options: Pick<QueueRunOptions, "readLatestVerdict">,
  change: ReviewInput,
): Promise<PublicationReview | undefined> {
  if (options.readLatestVerdict === undefined) return undefined
  const gitDir = (await git(["rev-parse", "--absolute-git-dir"])).trim()
  let failure = ""
  for (let attempt = 1; attempt <= LATEST_VERDICT_ATTEMPTS; attempt++) {
    let latest: Awaited<ReturnType<NonNullable<QueueRunOptions["readLatestVerdict"]>>>
    try {
      latest = await options.readLatestVerdict(change.head, gitDir)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      process.stderr.write(
        `yrd: the latest-verdict reader failed for ${change.head} (attempt ${attempt} of ${LATEST_VERDICT_ATTEMPTS}): ${failure}\n`,
      )
      if (attempt < LATEST_VERDICT_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, LATEST_VERDICT_RETRY_MS * attempt))
      }
      continue
    }
    return verdictReview(change, latest)
  }
  return {
    kind: "refuse",
    reason: `the latest-verdict reader did not answer for ${change.head} after ${LATEST_VERDICT_ATTEMPTS} attempts: ${failure}`,
  }
}

/** What one reader answer means: any reviewer's newest REVISE or NO-GO refuses by its id and author. */
function verdictReview(
  change: ReviewInput,
  latest: Awaited<ReturnType<NonNullable<QueueRunOptions["readLatestVerdict"]>>>,
): PublicationReview | undefined {
  if (latest.kind === "none") return undefined
  const newest = new Map<string, (typeof latest.rows)[number]>()
  for (const row of latest.rows) if (!newest.has(row.author)) newest.set(row.author, row)
  for (const row of newest.values()) {
    if (row.word === "GO") continue
    return {
      kind: "refuse",
      reason:
        `nothing to review here, but the newest verdict for ${change.head} is ` +
        `${row.word} ${row.verdictId} from ${row.author}`,
    }
  }
  return undefined
}

/** Judge a protected publication and retain the authority used to approve it. */
export async function reviewPublication(
  git: Git,
  options: Pick<
    QueueRunOptions,
    | "publicationReviewPaths"
    | "verdictPaths"
    | "verdictSeat"
    | "readPublicationVerdict"
    | "readLatestVerdict"
    | "deriveRootPaths"
  >,
  change: ReviewInput,
): Promise<PublicationReview | undefined> {
  const paths = verdictGatedPaths(options)
  if (paths === undefined) return undefined
  try {
    const { path: match, submittedRepositories } = await publicationScope(git, paths, change)
    if (match === undefined) return latestVerdictReview(git, options, change)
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
      proveCommitEquivalence(git, change.head, change.targetParent, change.candidate, options.deriveRootPaths),
      publicationAuthorship(git, change, submittedRepositories),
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
