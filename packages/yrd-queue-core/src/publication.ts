/** Child-first publication of a checked merge, shared by legacy and event markers. */
import { gitTransportEnvironment, type Process } from "@yrd/process"
import { createLocalGitProcess } from "git-super/process"
import { join } from "node:path"
import { readFrozenPushIntent, type FrozenPushIntent } from "git-super/push-intent"
import { gitlinkRows, isAncestor, readRemoteCommit, runnerFor, type Git, type GitInvocationOptions } from "./git.ts"
import { requireFrozenGitSuper } from "./git-super-selection.ts"
import { gitSuperExecution, readSuperMergeDetail, type SuperMergeDetail } from "./verifying.ts"
import { preflightQueueGitConfig, type GitAuthCure } from "./remote.ts"
import { retentionRef } from "./submit.ts"

export type ChildPublication = Readonly<{
  state: "published" | "refused" | "recompose"
  moved: readonly string[]
  evidence: string
  detail?: SuperMergeDetail
}>

/** The exact remote marker retains the candidate directly or through its verifying predecessor. */
export async function publishCheckedChildren(
  options: Readonly<{
    git: Git
    cwd: string
    candidate: string
    remote: string
    branch: string
    marker: Readonly<{ ref: string; tip: string; verifying?: string }>
    process?: Process
    env?: NodeJS.ProcessEnv
    reportGitAuthCure?: (event: GitAuthCure) => void
    hooksPath?: string
    gitOptions?: GitInvocationOptions
  }>,
): Promise<ChildPublication> {
  await preflightQueueGitConfig(options.cwd, options.env ?? globalThis.process.env, options.reportGitAuthCure)
  // One fetch of the marker by name reads its tip AND brings the parent graph a
  // cold runner needs before Git-super can replay the exact frozen merge; it
  // changes no remote branch. `ls-remote <remote> <ref>` would carry the whole
  // advertisement to filter it here (25570).
  const observed = await readRemoteCommit(options.git, options.remote, options.marker.ref)
  if (observed !== options.marker.tip) {
    throw new Error(
      `publication marker ${options.remote} ${options.marker.ref}: expected ${options.marker.tip}, found ${observed ?? "absent"}`,
    )
  }
  await options.git(["cat-file", "-e", `${options.candidate}^{commit}`])
  const parentsOf = async (commit: string): Promise<string[]> =>
    (await options.git(["show", "-s", "--format=%P", commit])).trim().split(/\s+/u)
  const parents = await parentsOf(options.marker.tip)
  const verifying = options.marker.verifying
  const retained = verifying !== undefined && parents[0] === verifying ? await parentsOf(verifying) : parents
  if (!retained.includes(options.candidate)) {
    throw new Error(`publication marker ${options.marker.tip} does not retain candidate ${options.candidate}`)
  }

  // The LOCAL half of the proof runs BEFORE git-super moves any child (28734): a
  // candidate whose changed gitlinks disagree with its own frozen intent is
  // refused here, so a refusal can no longer leave a component branch pushed
  // ahead of the root merge that is waiting on it.
  const plan = await readFrozenPublicationPlan(options)
  if (plan.disagreement !== undefined) {
    return {
      state: "refused",
      moved: [],
      evidence: `frozen push intent coverage refused before publication: ${plan.disagreement}`,
    }
  }

  // Git-super reads the frozen child intent and retains/verifies each source
  // before moving a child branch. Yrd neither decodes nor recreates that plan.
  const execution = await gitSuperExecution(
    {
      process: options.process,
      env: { ...(options.env ?? globalThis.process.env), GIT_SUPER_PROGRESS: "1" },
      hooksPath: options.hooksPath,
      gitOptions: options.gitOptions,
    },
    options.cwd,
    ["push", "--recurse-submodules=only", options.remote, `${options.candidate}:refs/heads/${options.branch}`],
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(execution.stdout)
  } catch (error) {
    throw new Error(
      `git-super push exited ${String(execution.exitCode)} without readable JSON: ${execution.stderr.trim() || execution.stdout.trim()}`,
      { cause: error },
    )
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error("git-super push JSON is not an object")
  const result = parsed as Record<string, unknown>
  if (!new Set(["updated", "unchanged", "failed", "unknown"]).has(String(result.state))) {
    throw new Error(`git-super push JSON has invalid state ${String(result.state)}`)
  }
  if (typeof result.partial !== "boolean" || !Array.isArray(result.repositories)) {
    throw new Error("git-super push JSON has no boolean partial or repositories array")
  }
  const moved: string[] = []
  const refused: RefusedChildRef[] = []
  let incomplete = false
  for (const repository of result.repositories) {
    if (typeof repository !== "object" || repository === null) {
      throw new Error("git-super push repository is not an object")
    }
    const row = repository as { repository?: unknown; refs?: unknown; state?: unknown }
    if (typeof row.repository !== "string" || !Array.isArray(row.refs)) {
      throw new Error("git-super push repository is incomplete")
    }
    let hasRefusal = false
    for (const ref of row.refs) {
      if (typeof ref !== "object" || ref === null) throw new Error("git-super push ref is not an object")
      const value = ref as { state?: unknown; destination?: unknown; source?: unknown; detail?: unknown }
      if (
        typeof value.state !== "string" ||
        typeof value.destination !== "string" ||
        typeof value.source !== "string"
      ) {
        throw new Error("git-super push ref is incomplete")
      }
      if (value.state === "updated") {
        moved.push(`${row.repository} ${value.destination} -> ${value.source.slice(0, 12)}`)
      } else if (value.state === "failed" && isLeasedChildRefusal(value.detail)) {
        hasRefusal = true
        refused.push({ repository: row.repository, source: value.source, destination: value.destination })
      } else if (value.state !== "unchanged" && value.state !== "not-run") {
        incomplete = true
      }
    }
    const settled = row.state === "updated" || row.state === "unchanged" || row.state === "not-run"
    if (!settled && !(row.state === "failed" && hasRefusal)) {
      incomplete = true
    }
  }
  const detail = result.detail === undefined ? undefined : readSuperMergeDetail(result.detail)
  // Record the frozen tool in the existing publish evidence (27098 step 3): the
  // receipt names the absolute bin and the landing root's pin it was launched with.
  const frozen = requireFrozenGitSuper(
    options.env ?? globalThis.process.env,
    `git-super push of ${options.candidate.slice(0, 12)}`,
  )
  let evidence =
    `git-super ${frozen.bin}@${frozen.sha.slice(0, 12)} push exit ${String(execution.exitCode)} state=${String(result.state)} partial=${String(result.partial)}` +
    (detail === undefined ? "" : ` ${detail.code} (${detail.phase}): ${detail.message}`) +
    (moved.length === 0 ? "; nothing moved" : `; moved: ${moved.join(", ")}`)
  if (execution.exitCode === 0 && (result.state === "updated" || result.state === "unchanged") && !result.partial) {
    // The JSON is a claim, never the proof: confirm the expected child refs from
    // their remotes before recording published.
    const proof = await verifyRemoteChildRefs(options.git, plan.expected)
    if (proof.disagreement === undefined) return { state: "published", moved, evidence }
    evidence = `${evidence}; independent remote proof refused: ${proof.disagreement}`
    return { state: "refused", moved, evidence }
  }
  if (
    execution.exitCode === 2 &&
    result.state === "failed" &&
    !incomplete &&
    refused.length > 0 &&
    isLeasedChildRefusal(detail)
  ) {
    try {
      const advances = await proveForwardChildMoves(options.git, plan.expected, refused)
      if (advances !== undefined) return { state: "recompose", moved, evidence: `${evidence}; ${advances.join(", ")}` }
    } catch (error) {
      evidence = `${evidence}; could not verify the component advance: ${String(error)}`
    }
  }
  return { state: "refused", moved, evidence, ...(detail === undefined ? {} : { detail }) }
}

/** A child ref the frozen push intent expects to find on its remote after the push. */
type ExpectedChildRef = NonNullable<FrozenPushIntent["children"][number]["publication"]> &
  Readonly<{ path: string; remote: string }>
type RefusedChildRef = Readonly<{ repository: string; source: string; destination: string }>

function isLeasedChildRefusal(detail: unknown): boolean {
  if (typeof detail !== "object" || detail === null) return false
  const { code, phase } = detail as { code?: unknown; phase?: unknown }
  return code === "destination-changed" && phase === "leased-child-push"
}

/** A stale lease report names the attempted ref, but cannot prove what now holds it. */
async function proveForwardChildMoves(
  git: Git,
  expected: readonly ExpectedChildRef[],
  refused: readonly RefusedChildRef[],
): Promise<readonly string[] | undefined> {
  const advances: string[] = []
  // git-super sends a commit's retention ref in its branch's own atomic push, so it falls with the branch.
  for (const refusal of refused.filter((row) => row.destination !== retentionRef(row.source))) {
    const matches = expected.filter(
      (child) => child.source === refusal.source && child.destination === refusal.destination,
    )
    const child = matches.length === 1 ? matches[0] : undefined
    if (child?.expectedDestination.state !== "oid" || !child.destination.startsWith("refs/heads/")) return undefined
    const before = child.expectedDestination.oid
    const childGit = runnerFor(git).at(refusal.repository)
    const after = await readRemoteCommit(childGit, child.remote, child.destination)
    if (after === undefined || after === before || !(await isAncestor(childGit, before, after))) return undefined
    advances.push(`${child.path} ${child.destination} advanced from ${before} to ${after}`)
  }
  return advances.length === 0 ? undefined : advances
}

/**
 * The LOCAL half of the independent publication proof (27098 step 4), read from the candidate's
 * OWN frozen push intent and the root gitlinks it changed against its first parent — never from
 * git-super's success JSON. It reads only the candidate commit, so the caller runs it BEFORE
 * git-super pushes anything: a root gitlink the candidate changed with no frozen intent row is
 * refused with no child branch moved (28734), instead of after a component has already landed.
 *
 * Expected on the remote (30645): every child with a publication row whose own path, or an
 * ancestor path, is a root gitlink the candidate changed. The trailer is the merge's snapshot and
 * carries a row for every hosted child, moved or not; the work list is the change, as git-super's
 * own push rules (25303). A nested pin (km/apps/maddoc) moves only through its ancestor's pin, so
 * the ancestor test is a deliberate superset of git-super's recursive changedRowPaths; that
 * recursion is not ported. The first parent is the base this skips against because it is the
 * only base main can leave for the candidate: the merge event moves the target ref with
 * expect = first parent (event-run.ts targetExpect, events.ts appendPublishedMerge), and every
 * child it pins was proven when it was published.
 *
 * Only a gitlink the candidate STILL declares is a publication. A path the candidate takes out
 * (`newMode` 000000) pushes nothing, so it can never have a frozen push intent row, and demanding
 * one refuses every removal (28734); a removal expects nothing. Same filter pin-carrier.ts
 * applies to its own rows.
 */
async function readFrozenPublicationPlan(
  options: Readonly<{
    git: Git
    cwd: string
    candidate: string
    env?: NodeJS.ProcessEnv
    reportGitAuthCure?: (event: GitAuthCure) => void
  }>,
): Promise<Readonly<{ disagreement?: string; expected: readonly ExpectedChildRef[] }>> {
  const env = options.env ?? globalThis.process.env
  const intent = await readFrozenPushIntent(
    createLocalGitProcess(gitTransportEnvironment(env)),
    options.cwd,
    options.candidate,
  )
  const parents = (await options.git(["show", "-s", "--format=%P", options.candidate])).trim().split(/\s+/u)
  const firstParent = parents[0]
  const changed =
    firstParent === undefined || firstParent === ""
      ? []
      : (await gitlinkRows(options.git, firstParent, options.candidate))
          .filter((row) => row.newMode === "160000")
          .map((row) => row.path)
  const children = intent?.children ?? []
  for (const child of children) {
    await preflightQueueGitConfig(join(options.cwd, child.path), env, options.reportGitAuthCure)
  }
  const known = new Set(children.map((child) => child.path))
  const unexplained = changed.filter((path) => !known.has(path))
  if (unexplained.length > 0) {
    return {
      disagreement: `the candidate moved gitlink(s) ${unexplained.join(", ")} with no frozen push intent row`,
      expected: [],
    }
  }
  const moved = (path: string) => changed.some((root) => path === root || path.startsWith(`${root}/`))
  return {
    expected: children.flatMap((child) =>
      child.publication === undefined || !moved(child.path)
        ? []
        : [
            {
              ...child.publication,
              path: child.path,
              remote: child.remote,
            },
          ],
    ),
  }
}

/**
 * The REMOTE half of the proof: every expected child ref is read from its own remote and must equal
 * the frozen source. A well-formed `updated` with `repositories: []` cannot pass, and no expected
 * ref is silently skipped. Any disagreement (wrong value, absent ref, or unreadable remote)
 * refuses; there is no second push planner.
 */
async function verifyRemoteChildRefs(
  git: Git,
  expected: readonly ExpectedChildRef[],
): Promise<Readonly<{ disagreement?: string }>> {
  const disagreements: string[] = []
  for (const child of expected) {
    let observed: string | undefined
    try {
      observed = await readRemoteCommit(git, child.remote, child.destination)
    } catch (error) {
      disagreements.push(
        `${child.path} ${child.destination}: unreadable (${error instanceof Error ? error.message : String(error)})`,
      )
      continue
    }
    if (observed !== child.source) {
      disagreements.push(
        `${child.path} ${child.destination}: expected ${child.source.slice(0, 12)}, found ${
          observed === undefined ? "absent" : observed.slice(0, 12)
        }`,
      )
    }
  }
  return disagreements.length === 0 ? {} : { disagreement: disagreements.join("; ") }
}
