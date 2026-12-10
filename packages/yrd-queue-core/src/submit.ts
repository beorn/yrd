/**
 * `yrd queue submit <branch>`: the one path in
 * ([plan](../../../../pm/@i/10-yrd/plan.md) § The final design, The change).
 *
 * One atomic push of the branch and of its change's opened record. Either both
 * arrive at the remote or neither does, so a reader never sees a submitted
 * branch without its change or a change without its branch. A submit at an
 * unchanged open head is a retry, and the change keeps its place in line from
 * its first opened record. A head already merging or merged is refused.
 * Verification composes the submitted head with the observed target without
 * rewriting that head. A lease keeps the branch push from clobbering a remote
 * head the submitter never saw.
 *
 * Operator and stuck stops still take work (the andon, operator 2026-09-16):
 * they stop checking and merging while submits wait in line. A maintenance
 * stop fences intake during migration. Submit runs no check (`on: submit`
 * checks run in the queue run's judge step). The stop comes from the same
 * derivation every reader uses. An atomic lease of the pause ref (legacy) or
 * queue event tip (event format) prevents a stop racing with publication.
 */

import { existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { pushRefUpdates } from "git-super/push"
import { publishWithTransientRetry, retryTransientPush, transientPush5xxOf } from "./transient-push.ts"
import { discardWorktree, removeWorktreeRunScaffold } from "./worktree.ts"
import { refuseMovedPrivateGitlinks } from "./private-submodules.ts"
import {
  Conflict,
  RetriesExhausted,
  createEventStore,
  listRefs,
  openEvents,
  selectionFor,
  runnerFor,
  withWorkflowPublication,
  type Appended,
  type Event,
} from "./git.ts"
import { readConfig, targetName, type Target } from "./config.ts"
import {
  gitlinkRows,
  isAncestor,
  mergeBase,
  mergeBases,
  readRemoteCommit,
  refAt,
  seamProcess,
  gitIn,
  type Git,
} from "./git.ts"
import { type PauseRecord } from "./pause.ts"
import { preflightQueueGitConfig, remoteHead, remoteUrl, type GitAuthCure } from "./remote.ts"
import {
  admissionWarningReason,
  changeInput,
  changesRef,
  createEventQueue,
  decide,
  decidedState,
  initial,
  isOpen,
  project,
  queueFormat,
  queueRef,
  readBranchHistory,
  readEventOps,
  readEventOpsWithRefs,
  readSubmitterProvenance,
  readCtoVerdict,
  type ComponentAuthor,
  type EventChange,
  type SubmitterProvenance,
} from "./events.ts"
import { archivedChangesPrefix, assertBranch, classifyQueueRef, pauseRef, queueRefPrefix } from "./refs.ts"
import { verifyCandidate, type Verification, type SettledGitlink } from "./verifying.ts"
import { revertedPathsFinding } from "./revert-guard.ts"
import { conflictingFiles } from "./conflict-notice.ts"
import { gitlinksAt, holdsCommit, populateReferenceStores, unmovedGitlinks, type UnmovedGitlinks } from "./reference.ts"
import { withRemoteSeam } from "./remote-calls.ts"
import type { SubmitIntent } from "./withdraw-intents.ts"
import { reviewPublication } from "./publication-review.ts"

/** Outward submission evidence observes the candidate rather than relabelling the producer's claims. */
/**
 * Why a composed child is not yet retained, and the cure (27747). Present only
 * on a row the queue composed itself: a `merged` row whose child no durable
 * store holds yet. The queue recomposes the child at land, so a preview naming
 * it is telling the truth only if it also says the child is not retained.
 */
export type SubmitCustody = Readonly<{
  /** The two-parent child the compose authored, which no store holds yet. */
  pin: string
  state: "composed-not-retained"
  /** The store this row names, which would have to hold `pin` for the claim to stand. */
  store: string
  cure: string
}>

export type SubmitGitlink = Readonly<
  Omit<SettledGitlink, "state"> &
    (
      | { state: "not-run" }
      | {
          state: Exclude<SettledGitlink["state"], "not-run">
          /**
           * The move this settle makes, as a real old -> new pair: `from` is the pin the root recorded
           * (`recordedPin`), `to` the pin this merge lands (`landingPin`). Equal when nothing moves. The plan pair's
           * two REFERENCE POINTS stay on the row too, under the honest names `recordedPin` and `mainPin`.
           */
          from: string
          to: string
          recorded: string
          authorHead: string
          /** Present when the compose authored the pin and no store holds it yet. */
          custody?: SubmitCustody
        }
    )
>

export type SubmitVerification =
  | Readonly<
      Omit<Extract<Verification, { state: "verified" }>, "gitlinks"> & {
        gitlinks: readonly SubmitGitlink[]
        /** The root gitlinks the candidate left out because nobody moved them (29560); absent when none. */
        excludedSubmodules?: readonly string[]
        /**
         * Unmoved root gitlinks the candidate materialized anyway because git-super did not confirm their local main
         * at the pin, each with its reason (29560, @cto 7015ba5e); absent when none. The dry run prints one line each.
         */
        keptUnmoved?: readonly Readonly<{ path: string; reason: string }>[]
      }
    >
  | Extract<Verification, { state: "failed" }>

/** A compose, the unmoved root gitlinks its candidate left out (each at the target's pin), and the ones it kept. */
type ComposedSubmit = Readonly<{ verifying: Verification } & UnmovedGitlinks>

async function submissionReceipt(git: Git, root: string, composed: ComposedSubmit): Promise<SubmitVerification> {
  const verifying = composed.verifying
  if (verifying.state !== "verified") return verifying
  // 29560 (@cto 23225179): git-super reports each excluded path as an `as-written` row at the target's pin. The
  // receipt drops exactly those rows and names the paths once instead; any other row for an excluded path throws.
  const excluded = new Map(composed.excluded.map((row) => [row.path, row.sha]))
  const reported = verifying.gitlinks.filter((row) => {
    const pin = excluded.get(row.path)
    if (pin === undefined) return true
    if (row.state !== "as-written" || row.landingPin !== pin) {
      throw new Error(
        `submission receipt ${row.path}: left out of the candidate as unmoved at ${pin}, but the compose reported ${row.state} landing ${row.landingPin} at ${verifying.candidate}`,
      )
    }
    return false
  })
  const settled = reported.filter((row) => row.state !== "not-run")
  const observed = new Map(
    (
      await gitlinksAt(
        git,
        verifying.candidate,
        settled.map((row) => row.path),
      )
    ).map((row) => [row.path, row.sha]),
  )
  const gitlinks: SubmitGitlink[] = []
  for (const row of reported) {
    if (row.state === "not-run") {
      gitlinks.push({ ...row, state: "not-run" })
      continue
    }
    const recorded = observed.get(row.path)
    // THE CANDIDATE TREE RECORDS THE PIN THIS MERGE LANDS. `landingPin` already
    // equals it for every state -- `mainPin` for a raise, `recordedPin` for the
    // rest, the composed child for `merged` -- so the check reads the field the
    // merge decided rather than re-deriving the state rule (@cto 28892).
    const expected = row.landingPin
    if (recorded !== expected) {
      throw new Error(
        `submission receipt ${row.path} state ${row.state}: producer ${expected}, candidate tree ${recorded ?? "absent"} at ${verifying.candidate}`,
      )
    }
    const authorHead = row.state === "merged" && row.composition?.pin ? row.composition.pin : row.recordedPin
    const custody = await composedChildCustody(git, root, row, recorded, verifying.candidate)
    gitlinks.push({
      ...row,
      recorded,
      authorHead,
      from: row.recordedPin,
      to: row.landingPin,
      ...(custody === undefined ? {} : { custody }),
    })
  }
  return {
    ...verifying,
    gitlinks,
    ...(excluded.size === 0 ? {} : { excludedSubmodules: [...excluded.keys()] }),
    ...(composed.kept.length === 0 ? {} : { keptUnmoved: composed.kept.map(({ path, reason }) => ({ path, reason })) }),
  }
}

/**
 * THE ONE PIN ON A ROW THE QUEUE AUTHORED ITSELF (27747).
 *
 * A `merged` row whose composition did not fast-forward carries, as its `recordedPin`,
 * the two-parent child git-super COMPOSED — not a pin any authored tree held.
 * `recorded` is what the candidate tree names, and git-super wrote that child
 * into the submodule store of the tree it was handed, borrowed from the
 * reference: in a submit preview that store is scratch. So the candidate can
 * name a component pin no durable store holds, and a receipt that says only
 * "verified" claims a composition the candidate itself cannot read back.
 * MEASURED 2026-10-06: candidate 2d311854 recorded ag 2e6ea138, an object in NO
 * store, reported verified; dev/2's held 27787 dry run hit the same shape; and
 * an ordinary change to vendor/yrd whose component main had advanced hit it too.
 *
 * The child is a PREVIEW artifact by construction — nothing publishes it and
 * the queue recomposes it at land — so NAMING it is honest exactly when the row
 * also says it is not retained. Report that as `custody`, and say in the same
 * breath whether the change's own pin is readable in the change's own checkout,
 * because that reading is what decides whether a reader can resolve the change
 * at all.
 *
 * REFUSING WAS MEASURED AND REJECTED HERE (2026-10-06). A refusal on "the store
 * this row names does not hold the composed child" fires for every change whose
 * component main advanced — it refused this submission's own vendor/yrd move —
 * so it would stop the queue's intake rather than fix the lie. The lie is the
 * SILENCE, and a row that reports `composed-not-retained` is not silent.
 *
 * Every OTHER pin this receipt names is the AUTHOR's own — the change's pin,
 * which the 26754/27323 preview deliberately does not push, so custody there is
 * the author's and belongs to the publication step. A composition that
 * fast-forwarded (`composition.pin` is the change's own pin) authored nothing,
 * so it is skipped the same way.
 */
async function composedChildCustody(
  git: Git,
  root: string,
  row: SettledGitlink,
  recorded: string | undefined,
  candidate: string,
): Promise<SubmitCustody | undefined> {
  if (row.state !== "merged" || row.composition === undefined || row.composition.pin === row.recordedPin) {
    return undefined
  }
  if (recorded === undefined) return undefined
  const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
  const store = row.store ?? join(common, "modules", row.path)
  const storeGit: Git = (args, input) => git(["-C", store, ...args], input)
  if (await holdsCommit(storeGit, recorded)) return undefined
  const ownPin = row.composition.pin
  const ownStore = join(root, row.path)
  const ownGit: Git = (args, input) => git(["-C", ownStore, ...args], input)
  // The change's own pin reading is a SEPARATE fact from the child's custody,
  // and it is the one that decides whether a reader can resolve the change at
  // all, so the report carries it rather than folding it into one apology.
  const ownHolds = await holdsCommit(ownGit, ownPin)
  return {
    cure: ownHolds
      ? `the child is preview-only under candidate ${candidate}: nothing publishes it and the queue recomposes it at land. ` +
        `To make it durable here, compose where it is retained (the queue-owned clone), or publish ${recorded} to ` +
        `${row.path}'s declared remote so ${store} can be populated`
      : `the child is preview-only under candidate ${candidate}, and the change's own head ${ownPin} is absent from the ` +
        `change's own checkout ${ownStore} as well: fetch that pin into the checkout or publish it before relying on this ` +
        `preview. The queue recomposes the child at land`,
    pin: recorded,
    state: "composed-not-retained",
    store,
  }
}

export type SubmitRequest = Readonly<{
  /** The branch being submitted: the change's own. */
  branch: string
  /** Exact head imported by the queue from a local intent; never overwrite an author-named branch. */
  head?: string
  /** The queue's target: the branch it merges on, at the remote holding it. */
  target: Target
  /** Target declaration commit captured by the CLI; admission must not run newer code with older policy. */
  expectedTargetHead?: string
  /**
   * The queue ref and its retired pause ref from the CLI's declaration fetch, objects included (28867 B1). Admission
   * reads ops from these instead of fetching them again; the submit's atomic push leases the queue tip it read.
   */
  fetchedQueueRefs?: ReadonlyMap<string, string>
  submitter: string
  submitterProvenance?: SubmitterProvenance
  ctoVerdict?: string
  workflowReview?: Parameters<typeof reviewPublication>[1]
  issue?: string
  /** The host's judgment whether two differing raw issue keys name one issue (31060); absent, keys compare exactly. */
  sameIssue?: SameIssue
  /** Target-owned process policy. The host runs it; core only interprets its verdict. */
  admit?: (issue: string, branch: string, head: string, targetHead: string) => Promise<AdmissionVerdict>
  /** hh #42867: what an issue a closing trailer names still has open, read by the host. Absent, nothing is checked. */
  closingOpenParts?: (issue: string) => Promise<ClosingOpenParts>
}>

/** An issue's open parts as the host's issues provider answers them, or why they could not be read (#42867). */
export type ClosingOpenParts =
  | Readonly<{ kind: "read"; rows: readonly string[]; children: readonly Readonly<{ id: string; title: string }>[] }>
  | Readonly<{ kind: "unknown"; reason: string }>

export type AdmissionVerdict = Readonly<
  | { kind: "admit" }
  | { kind: "refuse"; reason: string }
  | { kind: "warn"; reason: string }
  | { kind: "cannot-judge"; reason: string }
>
export type AdmissionOutcome = Readonly<
  | { kind: "skipped"; reason: string }
  | { kind: "admitted" }
  | { kind: "warn"; reason: string }
  | { kind: "cannot-judge"; reason: string }
>

/**
 * A host's answer to whether two differing raw issue keys name one issue (31060). Core parses no key; the host
 * asks its issues provider. `resolved: false` means the provider gave no answer, so the keys compare exactly and
 * `why` says what it returned.
 *
 * `absent` on that variant is a different answer from silence: it lists each raw key, trimmed, that the provider
 * said names no issue at all (km: "issue not found in saved state"). A recorded binding in that list is not a
 * conflicting binding, so a retirement may stand in a present issue and record the rebinding (38941); a provider
 * that is merely slow, down or undeclared never lists a key, so a real mismatch can never be waved through. A key
 * the provider resolved — even to an issue other than the requested one — is never listed.
 *
 * `names` on that variant is the answer's own content when the provider returned several concrete keys instead of
 * one: it lists them, so a caller can tell "this record may be the requested issue" from silence, and refuse by
 * name rather than treat the record as a difference or skip it (#42029).
 */
export type IssueSameness = Readonly<
  | { same: true }
  | { same: false; resolved: true }
  | { same: false; resolved: false; why: string; absent?: readonly string[]; names?: readonly string[] }
>

/** Asked only for byte-unequal keys. */
export type SameIssue = (a: string, b: string) => Promise<IssueSameness>

export type IssueResolution = Readonly<{
  issue: string
  /**
   * Every issue the branch's commits bind, in history order, deduped by the sameness judge (#41245). A stack of
   * linked changes on one branch binds one issue per commit; `issue` stays the first, so readers that know only one
   * key keep working.
   */
  issues: readonly string[]
  source: "binding" | "declared"
  /** The first explicit binding's carrying commit, when source is binding. */
  commit?: string
}>

export type Submitted = Readonly<{
  branch: string
  head: string
  /** The target commit observed during preflight; the queue checks again at merge. */
  targetHead: string
  /** The opened event or legacy record's sha. */
  opened: string
  submitterProvenance?: SubmitterProvenance
  ctoVerdict?: string
  /** True when this branch already had an open change at this head, so this was a retry. */
  retry: boolean
  /** Gitlinks this change moved whose commits submit published to their submodule remotes (24454). */
  published: readonly PublishedGitlink[]
  verifying: SubmitVerification
  issue?: IssueResolution
  admission: AdmissionOutcome
  /** Present only when this submit appended a new warning event; its caller sends one notification. */
  admissionWarning?: Readonly<{ event: string; reason: string; at: string }>
  /**
   * Present only when this submit appended a `reverted-paths` warning (#27363): the compose put a
   * target advance back, or could not prove it did not. Durable in the change chain either way.
   */
  revertWarning?: Readonly<{
    event: string
    reason: string
    count: number
    coverage: "complete" | "incomplete"
    at: string
  }>
  /** The stop the line stood under when this was accepted: the change waits behind it. */
  stop?: PauseRecord
  /**
   * Present when this submit replaced an open change's queued head (41358, @cto 9c98d98e): kept, with the place
   * in line it kept, when the new head merges main onto that head; otherwise why it went to the back as new.
   */
  place?: SubmitPlace
}>

export type SubmitPlace = Readonly<
  { replaces: string; kept: true; since: Date } | { replaces: string; kept: false; why: string }
>

/** Why a replaced head's place was not kept when the new head is not a merge of main onto it (41358). */
const NOT_A_MERGE_OF_MAIN = "not a merge of main onto it; queued as new"

/**
 * Why `head` does not keep `queued`'s place, or undefined when it does: it merges the target onto `queued` (exactly
 * two parents, the first `queued`, the other on `target`; 41358), and its tree differs from Git's standard merge of
 * those two parents only in the paths that merge leaves conflicted (42336, @cto c02d579b). Parents alone cannot tell a
 * conflict resolution from new content written inside the merge commit; any other difference is new content, so the
 * change goes to the back, naming the first such path. A merge that cannot be read sends it to the back with the error.
 */
async function placeRefusal(git: Git, head: string, queued: string, target: string): Promise<string | undefined> {
  const [first, other, ...more] = (await git(["show", "-s", "--format=%P", head])).trim().split(/\s+/u)
  if (first !== queued || other === undefined || more.length !== 0 || !(await isAncestor(git, other, target))) {
    return NOT_A_MERGE_OF_MAIN
  }
  let outside: string | undefined
  try {
    const merged = await conflictingFiles(git, queued, other)
    const conflicted = new Set([...merged.files, ...merged.gitlinks])
    const changed = await git(["diff-tree", "-r", "-z", "--no-renames", "--name-only", merged.tree, `${head}^{tree}`])
    outside = changed.split("\0").find((path) => path !== "" && !conflicted.has(path))
  } catch (error) {
    return `a merge of main onto it whose difference from Git's merge of the two could not be read (${(error as Error).message}); queued as new`
  }
  return outside === undefined
    ? undefined
    : `a merge of main onto it that also changes ${outside}, which Git's merge of the two left unconflicted; queued as new`
}

export type PublishedGitlink = Readonly<{
  /** Root-relative, nested paths joined: `km`, `km/apps/maddoc`. */
  path: string
  /** The pin the change records at that path. */
  sha: string
  /** The submodule remote the pin now lives at, and the retention ref naming it there. */
  remote: string
  ref: string
  /**
   * `published`: this submit wrote the ref. `retained`: it already named the pin (a retry, or a prior submit).
   */
  state: "published" | "retained"
  /**
   * Submit-time author. A local branch carries `branch` and `tip`. A detached
   * checkout carries the published commit's own author name and that commit.
   * Unavailable metadata never makes a pin publication fail.
   */
  author?: Pick<ComponentAuthor, "branch" | "tip"> | Readonly<{ name: string; tip: string }>
  /** Named observation failure; the CLI renders it on its diagnostic stream. */
  authorUnavailable?: string
}>

/** git-super's retention namespace: one ref per object, named by it, create-only, never advanced. */
export function retentionRef(sha: string): string {
  return `refs/git-super/pins/${sha}`
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const ZERO_SHA = /^0+$/u

/** One branch-authored component pin, with its local object reader and exact comparison bases. */
export type MovedGitlink = Readonly<
  Omit<PublishedGitlink, "state" | "author" | "authorUnavailable"> & {
    checkout: string
    child: Git
    bases: readonly string[]
  }
>

/** Observe actual checkout authorship, never infer it from equal-tip refs or the root branch name. */
async function componentAuthor(
  pin: MovedGitlink,
  remoteGit: Git = pin.child,
  remote = pin.remote,
): Promise<{ author: NonNullable<PublishedGitlink["author"]> } | { authorUnavailable: string }> {
  const unavailable = (reason: string) => ({
    authorUnavailable: `component author unavailable for ${pin.path}@${pin.sha} in ${pin.checkout}: ${reason}; submit continues without author attribution`,
  })
  try {
    const process = seamProcess(pin.child, pin.checkout)
    const args = ["symbolic-ref", "--quiet", "HEAD"]
    const symbolic = await process.run({ repo: pin.checkout, args })
    if (
      symbolic.code === 1 &&
      symbolic.stdout === "" &&
      symbolic.stderr === "" &&
      !symbolic.timedOut &&
      symbolic.failure === undefined
    ) {
      const shown = await process.run({ repo: pin.checkout, args: ["log", "-1", "--format=%an", pin.sha] })
      // Untested: the fixture does not fail this log read.
      if (shown.code !== 0 || shown.timedOut || shown.failure !== undefined) {
        return unavailable(
          `cannot read the published commit's author: exit ${shown.code}; ${shown.failure ?? shown.stderr}`,
        )
      }
      const name = shown.stdout.trim()
      // Untested: the fixture does not commit an empty author name.
      if (name.length === 0) return unavailable("commit has no author")
      return { author: { name, tip: pin.sha } }
    }
    if (symbolic.code !== 0 || symbolic.timedOut || symbolic.failure !== undefined) {
      return unavailable(`cannot read HEAD symref: exit ${symbolic.code}; ${symbolic.failure ?? symbolic.stderr}`)
    }
    const ref = symbolic.stdout.trim()
    if (!ref.startsWith("refs/heads/")) {
      return unavailable(`HEAD names ${JSON.stringify(ref)}, not a local author branch`)
    }
    const branch = ref.slice("refs/heads/".length)
    assertBranch(branch)
    if (branch === "main") return unavailable("protected component target branch main")
    // Imported pins retain the source's local identity, while only the queue
    // contacts the declared remote to protect its current default branch.
    const defaultBranch = await remoteHead(remoteGit, remote)
    if (branch === defaultBranch) return unavailable(`protected component default branch ${defaultBranch}`)
    const head = await refAt(pin.child, "HEAD")
    const tip = await refAt(pin.child, ref)
    if (head !== pin.sha || tip !== pin.sha) {
      return unavailable(`HEAD ${head ?? "missing"} and ${ref} ${tip ?? "missing"} must both equal the submitted pin`)
    }
    const fresh = await process.run({ repo: pin.checkout, args })
    if (fresh.code !== 0 || fresh.stdout.trim() !== ref || fresh.timedOut || fresh.failure !== undefined) {
      return unavailable(
        `HEAD symref changed or became unreadable during capture: exit ${fresh.code}; ${fresh.failure ?? fresh.stderr}`,
      )
    }
    return { author: { branch, tip } }
  } catch (cause) {
    return unavailable(`author observation failed: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
}

/**
 * Discover every branch-authored moved pin, nested paths included, without publishing refs.
 * A missing local pin is fetched from its remote before collection completes.
 * Missing objects refuse with the path, checkout and remote before any push.
 * Local checkout and reader fields are construction facts, never receiver path authority.
 */
export async function collectMovedGitlinks(
  git: Git,
  root: string,
  from: string | readonly string[],
  to: string,
  prefix = "",
  localOnly = false,
): Promise<readonly MovedGitlink[]> {
  const pins: MovedGitlink[] = []
  const collect = async (git: Git, root: string, from: string | readonly string[], to: string, prefix: string) => {
    const bases = typeof from === "string" ? [from] : from
    if (bases.length === 0) throw new Error(`cannot publish gitlinks in ${root}: no merge base`)
    const spans = await Promise.all(bases.map((base) => gitlinkRows(git, base, to)))
    const byBase = spans.map((rows) => new Map(rows.map((row) => [row.path, row])))
    for (const row of spans[0] ?? []) {
      // In criss-cross history a pin is branch-authored only if it differs
      // from every best common ancestor, not just Git's first merge base.
      if (!byBase.every((rows) => rows.has(row.path))) continue
      if (row.newMode !== "160000" || ZERO_SHA.test(row.sha)) continue
      const path = prefix === "" ? row.path : `${prefix}/${row.path}`
      const checkout = join(root, row.path)
      const child = runnerFor(git).at(checkout)
      // Local mode resolves the pin as an OBJECT: a checkout whose HEAD is parked elsewhere
      // still holds it, and the root gitlink, not this checkout's HEAD, names the pin.
      if (localOnly && !(await holdsCommit(child, row.sha))) {
        const parked = await child(["rev-parse", "--verify", "HEAD^{commit}"]).then(
          (value) => `HEAD now names ${value.trim()}`,
          () => "its HEAD is unreadable",
        )
        throw new Error(`${path}: head ${row.sha} not found at ${checkout}; ${parked}`)
      }
      // A local import's source is this checkout; reading its remote config
      // would disclose credentials the queue neither needs nor owns.
      // Publication records instead name the DECLARED submodule URL.
      const remote = localOnly ? checkout : await remoteUrl(child, "origin")
      // Where the pin is: this checkout, else the remote under some ref (a branch
      // somebody pushed by hand; the queue fetches by sha, so ask the same way),
      // else nowhere, which is a refusal before anything is pushed.
      try {
        await child(["cat-file", "-e", `${row.sha}^{commit}`])
      } catch {
        // catch-cause-allow: absence IS the answer here, not a failure. This
        // `cat-file -e` asks "does this checkout already hold the pin?", and the
        // error it throws on a miss carries nothing a caller could act on — the
        // next line goes and fetches it. Nothing is swallowed: if the fetch ALSO
        // fails, the inner catch below rethrows with `{ cause }` and the message
        // names the checkout, the remote and the sha.
        if (localOnly) {
          throw new Error(`${path}: head ${row.sha} not found at ${checkout}; no remote fallback for a local submit`)
        }
        try {
          await child([
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "origin",
            row.sha,
          ])
        } catch (cause) {
          throw new Error(
            `${path} at ${row.sha} is a gitlink this change moved to a commit neither ${checkout} nor ${remote} holds; ` +
              "commit it in that checkout (or check the submodule out at it) so submit can publish it, then resubmit",
            { cause },
          )
        }
      }
      const ref = retentionRef(row.sha)
      // A moved submodule may itself have moved a gitlink: the nested pin has to
      // be fetchable too, from ITS remote, or the queue cannot materialize km.
      const before = await Promise.all(
        bases.map(async (base, index) =>
          byBase[index]?.get(row.path)?.oldMode === "160000"
            ? (await git(["rev-parse", `${base}:${row.path}`])).trim()
            : EMPTY_TREE,
        ),
      )
      pins.push({ path, sha: row.sha, remote, ref, checkout, child, bases: before })
      await collect(child, checkout, before, row.sha, path)
    }
  }
  await collect(git, root, from, to, prefix)
  return pins
}

/**
 * Publish every gitlink `to` moved against `from`, nested paths included, to
 * its submodule's remote under git-super's retention ref (24454).
 *
 * A submodule change lands as an ordinary submit of the root: the author
 * commits inside the submodule, bumps the gitlink, and submits the root. The
 * queue judges the whole tree and, after every check has passed, moves the
 * submodule main itself. For that the queue must be able to FETCH the pin
 * from the submodule's remote, and a commit made in a bay is nowhere else,
 * so submit puts it there first, on a ref that advances no branch: the
 * retention ref is named by the object, written create-only, and an identical
 * value already there is the one write it accepts again (a retry). Nothing
 * about a submodule main moves here; that is the queue's, at merge.
 * Every collected pin gets a permanent retention ref, including fetched pins.
 */
export async function publishMovedGitlinks(
  git: Git,
  root: string,
  from: string | readonly string[],
  to: string,
  prefix = "",
): Promise<readonly PublishedGitlink[]> {
  const published: PublishedGitlink[] = []
  // Discover every eligible nested pin before the first remote write.
  const pins = await collectMovedGitlinks(git, root, from, to, prefix)
  const authors = new Map<MovedGitlink, Awaited<ReturnType<typeof componentAuthor>>>()
  for (const pin of pins) authors.set(pin, await componentAuthor(pin))
  const checkouts = new Map<string, MovedGitlink[]>()
  for (const pin of pins) {
    const group = checkouts.get(pin.checkout) ?? []
    group.push(pin)
    checkouts.set(pin.checkout, group)
  }
  for (const [checkout, group] of checkouts) {
    const first = group[0]
    if (first === undefined) throw new Error(`empty retention plan for child checkout ${checkout}`)
    let result: Awaited<ReturnType<typeof pushRefUpdates>>
    const pinRefs = group.map((pin) => pin.ref).join(", ")
    try {
      result = await retryTransientPush(
        () =>
          pushRefUpdates({
            root: checkout,
            git: seamProcess(first.child, checkout),
            updates: group.map((pin) => ({
              repository: checkout,
              remote: "origin",
              source: pin.sha,
              destination: pin.ref,
              expectedDestination: { state: "missing" },
            })),
          }),
        {
          repository: checkout,
          ref: pinRefs,
          text: (pushed) =>
            [
              pushed.detail?.message,
              ...pushed.repositories.flatMap((repository) => [
                repository.detail?.message,
                ...repository.refs.map((row) => row.detail?.message),
              ]),
            ]
              .filter((line): line is string => line !== undefined && line !== "")
              .join("\n"),
        },
      )
    } catch (cause) {
      throw Object.assign(
        new Error(
          `could not publish ${group.map((pin) => `${pin.path}@${pin.sha} at ${pin.remote} ${pin.ref}`).join(", ")} from ${checkout}; retained receipts: ${JSON.stringify(published)}`,
          { cause },
        ),
        { published },
      )
    }
    const refs = result.repositories.flatMap((repository) => repository.refs)
    const failures: string[] = []
    for (const pin of group) {
      const receipt = refs.find((ref) => ref.source === pin.sha && ref.destination === pin.ref)
      if (receipt?.state === "updated" || receipt?.state === "unchanged") {
        published.push({
          path: pin.path,
          sha: pin.sha,
          remote: pin.remote,
          ref: pin.ref,
          state: receipt.state === "updated" ? "published" : "retained",
          ...authors.get(pin),
        })
      } else if (receipt?.detail?.code === "destination-changed") {
        failures.push(
          `${receipt.detail.message} ${pin.remote} ${pin.ref} must name ${pin.sha}: a retention ref is named by its object and never moves`,
        )
      } else {
        failures.push(
          `could not publish ${pin.path}@${pin.sha} from ${checkout} at ${pin.remote} ${pin.ref}: ${receipt?.state ?? result.state}; ${receipt?.detail?.message ?? result.detail?.message ?? "no confirmed ref receipt"}`,
        )
      }
    }
    if (failures.length > 0) {
      throw Object.assign(new Error(`${failures.join("; ")}; retained receipts: ${JSON.stringify(published)}`), {
        published,
      })
    }
  }
  return published
}

/**
 * In candidate verification (and especially dry-run mode where gitlinks are not published
 * to remote retention refs), candidate worktrees borrow from the superproject reference.
 * When the reference was a linked worktree, git-super resolves the reference to the primary
 * clone, which lacks the author's fresh local component commits.
 *
 * This models the publish by fetching moved gitlinks directly from the author's local
 * component checkouts into the candidate worktree's submodule checkouts, by sha and with no ref: preview custody
 * anchors what the compose keeps (27510).
 */
export async function modelMovedGitlinks(
  git: Git,
  sourceRoot: string,
  from: string | readonly string[],
  to: string,
  candidateRoot: string,
  prefix = "",
): Promise<void> {
  const bases = typeof from === "string" ? [from] : from
  if (bases.length === 0) return
  const spans = await Promise.all(bases.map((base) => gitlinkRows(git, base, to)))
  const byBase = spans.map((rows) => new Map(rows.map((row) => [row.path, row])))
  for (const row of spans[0] ?? []) {
    if (!byBase.every((rows) => rows.has(row.path))) continue
    if (row.newMode !== "160000" || ZERO_SHA.test(row.sha)) continue
    const path = prefix === "" ? row.path : `${prefix}/${row.path}`
    const sourceCheckout = join(sourceRoot, row.path)
    const targetCheckout = join(candidateRoot, row.path)
    if (!existsSync(sourceCheckout) || !existsSync(targetCheckout)) continue
    const sourceChild = runnerFor(git).at(sourceCheckout)
    const targetChild = runnerFor(git).at(targetCheckout)
    let targetHasSha = false
    try {
      await targetChild(["cat-file", "-e", `${row.sha}^{commit}`])
      targetHasSha = true
    } catch {
      // silent-fallback-allow: absence in candidate checkout triggers local resolution from author checkout
      // catch-cause-allow: absence in candidate checkout triggers local resolution from author checkout
    }
    if (!targetHasSha) {
      const remote = await remoteUrl(sourceChild, "origin")
      let hasSha = false
      try {
        await sourceChild(["cat-file", "-e", `${row.sha}^{commit}`])
        hasSha = true
      } catch {
        // catch-cause-allow: absence in source checkout falls back to fetching from remote origin
        try {
          await sourceChild([
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "origin",
            row.sha,
          ])
          hasSha = true
        } catch (cause) {
          throw new Error(
            `${path} at ${row.sha} is a gitlink this change moved to a commit neither ${sourceCheckout} nor ${remote} holds; ` +
              "commit it in that checkout (or check the submodule out at it) so submit can publish it, then resubmit",
            { cause },
          )
        }
      }
      if (hasSha) {
        try {
          await targetChild([
            "-c",
            "protocol.file.allow=always",
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            sourceCheckout,
            // No ref (27510): the compose reads the object in this process, and preview custody anchors what it keeps.
            row.sha,
          ])
        } catch (cause) {
          throw new Error(`could not resolve local component commit ${row.sha} for ${path} from ${sourceCheckout}`, {
            cause,
          })
        }
      }
    }
    const before = await Promise.all(
      bases.map(async (base, index) =>
        byBase[index]?.get(row.path)?.oldMode === "160000"
          ? (await git(["rev-parse", `${base}:${row.path}`])).trim()
          : EMPTY_TREE,
      ),
    )
    await modelMovedGitlinks(sourceChild, sourceCheckout, before, row.sha, targetCheckout, path)
  }
}

/**
 * The target is not a change. Thrown at the one path in, and by the CLI's
 * dry run before it says what it would open: a preview that accepts what
 * the action refuses is the reverse of the flag's purpose (2026-09-03).
 */
export function refuseTarget(branch: string, target: string): void {
  if (branch === target) {
    throw new Error(`${target} is the target, not a change; a change is a branch submitted to be merged into ${target}`)
  }
}

export type SubmitInspection = Readonly<{
  head: string
  targetHead: string
  base: string
  verifying: SubmitVerification
  issue?: IssueResolution
  admission: AdmissionOutcome
  /** An operator or stuck stop is echoed; maintenance refuses intake. */
  stop?: PauseRecord
}>

type SubmitOps = Awaited<ReturnType<typeof readEventOpsWithRefs>>
type SubmitAdmission = Readonly<
  Omit<SubmitInspection, "verifying"> & { root: string; bases: readonly string[]; operational: SubmitOps }
>

/** Captured admission and permanent child receipts, before composition or opening a change.
 * root, bases and operational preserve the same admission snapshot for ordinary submit.
 * Product adapters project the branch/head/base and published receipts, not operational storage.
 */
export type Prepared = SubmitAdmission & Readonly<{ branch: string; published: readonly PublishedGitlink[] }>

export function refuseMaintenance(
  stop: PauseRecord | undefined,
  remote: string,
  queue: string,
  published: readonly PublishedGitlink[] = [],
): void {
  if (stop?.cause !== "maintenance") return
  const childPins = published.filter((row) => row.state === "published")
  throw new Error(
    `submission stopped for maintenance on ${remote}#${queue}: ${stop.reason}; ` +
      `set by ${stop.by} at ${stop.at.toISOString()}; submit after resume` +
      (childPins.length === 0
        ? ""
        : `; root refs were not published, but child retention refs remain: ${childPins.map((row) => `${row.path} ${row.ref}`).join(", ")}`),
  )
}

/** The bound on a courtesy check: this observation cannot reserve the target. */
export function freshnessLine(targetHead: string): string {
  return `freshness checked at ${targetHead}; the queue revalidates at merge`
}

/** A terminal or landing chain refuses inside the submit transaction, with the merge it names. */
function refuseMergedSubmit(events: readonly Event[], ref: string, root: string, branch: string, head: string): void {
  if (events.length === 0) return
  const current = project(events, ref, root)
  if (current.status === "merging") {
    throw new Error(
      `landing in progress; resubmit after merged/failed/stuck, resume if runner gone: ` +
        `${branch}@${head} collides with the merge of ${branch}@${current.commit ?? "unknown head"} ` +
        `at ${current.candidate ?? "unknown candidate"} (event ${current.tip ?? "unknown"}); ` +
        `retry after the merge of ${branch}@${current.commit ?? "unknown head"} ends`,
    )
  }
  if (current.status === "merged" && current.commit === head) {
    const ending = events.findLast((event) => event.id === current.ending?.id)
    throw new Error(
      `${branch}@${head} already merged at ${ending?.links[0] ?? "unknown root"} ` +
        `(event ${current.ending?.id ?? "unknown"}); push a new head or nothing`,
    )
  }
}

/** The same read-only admission checks serve the action and its preview. */
export async function inspectSubmit(git: Git, remote: string, request: SubmitRequest): Promise<SubmitInspection> {
  refuseTarget(request.branch, request.target.branch)
  const head = await submissionHead(git, request)
  return inspectSubmitAtHead(git, remote, request, head)
}

/** Admission for a generated carrier before any local branch ref is written. */
export async function inspectSubmitAtHead(
  git: Git,
  remote: string,
  request: SubmitRequest,
  head: string,
): Promise<SubmitInspection> {
  const admitted = await admitSubmitAtHead(git, remote, request, head)
  const { ended } = await withRemoteSeam("previewRetirement", () => endedSubjects(git, admitted.root, remote, request))
  const composed = await composeSubmit(git, request, admitted, ended)
  const { root, bases: _bases, operational: _operational, ...inspection } = admitted
  return { ...inspection, verifying: await submissionReceipt(git, root, composed) }
}

async function admitSubmitAtHead(
  git: Git,
  remote: string,
  request: SubmitRequest,
  head: string,
): Promise<SubmitAdmission> {
  refuseTarget(request.branch, request.target.branch)
  // 29087: with no admission policy to judge, a caller-captured target head
  // needs no remote re-read: the declaration capture read it remotely
  // seconds ago, and queue rounds re-read the current declaration before
  // executing anything. With a policy declared, the re-read below is the
  // stale-declaration guard and stays.
  const captured = request.admit === undefined ? request.expectedTargetHead : undefined
  const targetHead =
    captured ?? (await readRemoteCommit(git, request.target.remote, `refs/heads/${request.target.branch}`))
  if (targetHead === undefined) throw new Error(`${targetName(request.target)} has no advertised target branch`)
  if (
    request.admit !== undefined &&
    request.expectedTargetHead !== undefined &&
    request.expectedTargetHead !== targetHead
  ) {
    throw new Error(
      `${targetName(request.target)} moved from declared ${request.expectedTargetHead} to ${targetHead} before admission; rerun submit to read its current .yrd.yml`,
    )
  }
  const bound = freshnessLine(targetHead)
  if (await isAncestor(git, head, targetHead)) {
    // The target may have advanced past this branch's exact landing. Consult
    // its retained event chain so the refusal names the merge and the cure.
    const root = (await git(["rev-parse", "--show-toplevel"])).trim()
    const store = createEventStore(root, remote, selectionFor(git), runnerFor(git).backend)
    if ((await queueFormat(store, request.target.branch)) === "event") {
      const { ref, history } = await readBranchHistory(store, request.target.branch, request.branch)
      if (history !== undefined) {
        refuseMergedSubmit(history.events, ref, root, request.branch, head)
      }
    }
    throw new Error(
      `nothing new to submit: ${targetName(request.target)} at ${targetHead} already contains ${request.branch} at ${head}; ${bound}`,
    )
  }
  const bases = await mergeBases(git, head, targetHead)
  const base = bases[0]
  if (base === undefined) {
    throw new Error(
      `${request.branch} at ${head} has no common base with ${targetName(request.target)}; found no merge base, expected ${targetHead}. Start a change from that target; ${bound}`,
    )
  }
  const issue = await issueOf(git, request.branch, head, targetHead, request.issue, request.sameIssue)
  // hh 41103 (@cto 2026-12-06): a closing line outside Git's trailer block is text no closer reads. Refuse it here,
  // at submit, where the author is present, instead of letting the merge land and close nothing.
  await refuseBodyClosingLines(git, [`${base}..${head}`], request.branch, head)
  // hh 43662: a closing trailer whose value is not one issue per entry would reach the provider as an unresolvable
  // target and fail after the merge, holding its event; refuse it here, where the author can fix the message.
  await refuseUntargetableClosingValues(git, [`${base}..${head}`], request.branch)
  // hh #42867 (@cto 2be25537): a closing trailer must not complete an issue whose task rows or children are open.
  await refuseClosingOpenParts(git, [`${base}..${head}`], request.branch, request.closingOpenParts)
  // 27147: after issue admission, before composition or any publication.
  await refuseMovedPrivateGitlinks(
    git,
    resolve((await git(["rev-parse", "--show-toplevel"])).trim()),
    request.branch,
    base,
    head,
  )
  let admission: AdmissionOutcome
  if (request.admit === undefined) {
    admission = { kind: "skipped", reason: "target declares no admission command" }
  } else {
    const issueValue = issue?.issue ?? ""
    const issueLabel = issue?.issue ?? "unbound issue"
    let verdict: AdmissionVerdict
    try {
      verdict = await request.admit(issueValue, request.branch, head, targetHead)
    } catch (cause) {
      verdict = {
        kind: "cannot-judge",
        reason: `admission for ${issueLabel} threw before a verdict: ${String(cause)}`,
      }
    }
    switch (verdict.kind) {
      case "admit":
        admission = { kind: "admitted" }
        break
      case "refuse":
        throw new Error(`admission refused ${request.branch}@${head} for ${issueLabel}: ${verdict.reason}`)
      case "warn":
      case "cannot-judge":
        admission = verdict
        break
      default: {
        const unreachable: never = verdict
        throw new Error(`unknown admission verdict: ${String(unreachable)}`)
      }
    }
  }
  // Operator and stuck stops are echoed; a maintenance stop refuses intake.
  // Issue conflicts are settled before
  // repository composition starts; every other refusal below still carries
  // this captured stop.
  const root = (await git(["rev-parse", "--show-toplevel"])).trim()
  const store = createEventStore(root, remote, selectionFor(git), runnerFor(git).backend)
  const queue = request.target.branch
  const format = await queueFormat(store, queue)
  switch (format) {
    case "empty": {
      // Queue creation addresses the declaration; only the runner executes its newer keys (27187).
      const config = await readConfig(git, targetHead, request.target, {
        newerKeys: (keys) => {
          console.warn(
            `yrd: creating event queue ${targetName(request.target)} from ${targetHead}: newer declaration keys ` +
              `${keys.map((key) => `${key}:`).join(", ")}. The queue runs them; submit does not. ` +
              "Update this environment's Yrd to the one the target pins to silence this.",
          )
        },
        unknownNotifyEvents: (unknown) => {
          console.warn(
            `yrd: creating event queue ${targetName(request.target)} from ${targetHead}: notify events this ` +
              `environment's Yrd does not know: ${unknown.map((entry) => `${entry.entry}: ${entry.event}`).join(", ")}. ` +
              "The queue runs them; submit fires each entry for the events it knows and skips an entry whose events " +
              "are all unknown. Update this environment's Yrd to the one the target pins to silence this.",
          )
        },
      })
      if (config === undefined) {
        throw new Error(
          `cannot create event queue ${remote}#${queue}: the pinned commit ${targetHead} has no .yrd.yml; declare checks in .yrd.yml at that commit before creating an event queue`,
        )
      }
      let createError: unknown
      try {
        await createEventQueue(store, queue, targetHead, config, new Date())
      } catch (error) {
        if (!(error instanceof Conflict) && !(error instanceof RetriesExhausted)) throw error
        createError = error
      }
      const again = await queueFormat(store, queue)
      if (again !== "event") {
        const named = createError instanceof Error ? createError.message : String(createError ?? "no create error")
        throw new Error(
          `${remote}#${queue} did not become an event queue after create: classified ${again}; create: ${named}`,
          createError instanceof Error ? { cause: createError } : undefined,
        )
      }
      break
    }
    case "legacy": {
      const refs = await listRefs(queueRefPrefix(queue), store)
      const named = [...refs.keys()].filter((ref) => classifyQueueRef(queue, ref) === "change")
      throw new Error(
        `${remote}#${queue} uses a legacy Record ref ${named[0] ?? "(none listed)"}; expected ${queueRef(queue)}`,
      )
    }
    case "event":
      break
    default: {
      const unreachable: never = format
      throw new Error(`${remote}#${queue} classified ${String(unreachable)}`)
    }
  }
  // 28867 B1: a queue this submit just created was not in the CLI's fetch, so only an event queue it saw reuses it.
  const fetched =
    format === "event" && request.fetchedQueueRefs?.has(queueRef(queue)) === true ? request.fetchedQueueRefs : undefined
  const operational = await readEventOpsWithRefs(
    store,
    git,
    request.target.branch,
    targetHead,
    undefined,
    fetched === undefined ? {} : { fetched },
  )
  const stop = operational.ops.stop
  refuseMaintenance(stop, remote, request.target.branch)
  return {
    head,
    targetHead,
    base,
    bases,
    root,
    operational,
    ...(issue === undefined ? {} : { issue }),
    admission,
    ...(stop === undefined ? {} : { stop }),
  }
}

/**
 * The submitting branch, when its own change has ended for good (27510 retirement, 28442 one-branch read): landed,
 * or cancelled as dropped, withdrawn or deleted. A failed or resubmitted change is still live. Other ended subjects
 * keep the seven-day preview-custody backstop: listing every change chain here shares the 300000 ms git bound. A
 * branch whose history is invalid is never evidence of retirement: it is named and left out.
 */
type BranchHistoryRead = Awaited<ReturnType<typeof readBranchHistory>>

async function endedSubjects(
  git: Git,
  root: string,
  remote: string,
  request: SubmitRequest,
): Promise<Readonly<{ ended: ReadonlySet<string>; selected: BranchHistoryRead | undefined }>> {
  const store = createEventStore(root, remote, selectionFor(git), runnerFor(git).backend)
  const format = await queueFormat(store, request.target.branch)
  // An empty queue has ended no change. One in another format cannot say which have: its retirement is the backstop.
  if (format === "empty") return { ended: new Set(), selected: undefined }
  if (format !== "event") {
    console.warn(
      `yrd: preview custody cannot read which changes ended from ${request.target.branch}'s ${format} queue; their anchors retire at the seven-day backstop`,
    )
    return { ended: new Set(), selected: undefined }
  }
  try {
    // 29087: this chain read is the same one submitEvent needs; return it so
    // the submit fetches the branch's chain once, not twice.
    const selected = await readBranchHistory(store, request.target.branch, request.branch, { branchTip: true })
    const { history } = selected
    if (history === undefined) return { ended: new Set(), selected }
    const { reason, status } = history.state
    if (status === "merged" || (status === "cancelled" && ["dropped", "withdrawn", "deleted"].includes(reason ?? ""))) {
      return { ended: new Set([request.branch]), selected }
    }
    return { ended: new Set(), selected }
  } catch (error) {
    if (error instanceof Conflict) throw error
    console.warn(
      `yrd: preview custody keeps ${request.branch}'s anchors: its change history is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    )
    return { ended: new Set(), selected: undefined }
  }
}

async function composeSubmit(
  git: Git,
  request: SubmitRequest,
  admitted: SubmitAdmission,
  ended: ReadonlySet<string>,
): Promise<ComposedSubmit> {
  // Asked before the scratch exists, so a query that throws leaves nothing behind (@cto 7015ba5e).
  const unmoved = await unmovedGitlinks(git, admitted.root, admitted.targetHead, admitted.head, admitted.bases)
  for (const row of unmoved.kept) {
    if (row.error) {
      console.warn(
        `yrd: submit candidate keeps unmoved ${row.path}: git-super could not read its local main (${row.reason}); it is materialized as before`,
      )
    }
  }
  const excluded = unmoved.excluded
  // Submit, like the queue runner, keeps registered worktrees out of inherited habitat scratch.
  const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
  const tempRoot = join(common, "yrd", "tmp")
  mkdirSync(tempRoot, { recursive: true })
  const scratch = mkdtempSync(join(tempRoot, "yrd-submit-verifying-"))
  const hooksPath = join(scratch, "hooks-disabled")
  mkdirSync(hooksPath)
  let verifying: Verification
  try {
    const composed = await verifyCandidate({
      git,
      repo: admitted.root,
      ...(excluded.length === 0 ? {} : { worktree: { excludedSubmodules: excluded.map((row) => row.path) } }),
      targetHead: admitted.targetHead,
      head: admitted.head,
      path: join(scratch, "candidate"),
      message: `verify ${request.branch} at ${admitted.head} against ${admitted.targetHead}`,
      hooksPath,
      noFetch: true,
      unboundedLocalMain: true,
      beforeMerge: async (candidate) => {
        await modelMovedGitlinks(git, admitted.root, admitted.bases, admitted.head, candidate)
      },
      previewCustody: {
        subject: request.branch,
        leftover: (why) =>
          console.warn(`yrd: preview custody left an orphan anchor; the next submit sweeps it: ${why}`),
        retired: ended,
      },
    })
    verifying = composed.verifying
    if (composed.state === "failed") {
      await discardWorktree(composed.failedWorktree)
      throw new Error(
        `${request.branch} at ${admitted.head} cannot be composed with ${targetName(request.target)} at ${admitted.targetHead}: ` +
          `${composed.verifying.detail.code}: ${composed.verifying.detail.message}; ${freshnessLine(admitted.targetHead)}`,
      )
    }
  } finally {
    // 28661 C4: `discardWorktree` may have KEPT the failed candidate to protect a private-store custody
    // question; a blanket `rmSync(scratch, { recursive: true })` would delete the kept checkout anyway.
    removeWorktreeRunScaffold(scratch)
  }
  return { verifying, ...unmoved }
}

/** Preserve only observed author fields; transport and custody facts stay queue-owned. */
function withComponentAuthors(
  published: readonly PublishedGitlink[],
  observed: readonly Pick<PublishedGitlink, "path" | "sha" | "author" | "authorUnavailable">[],
): readonly PublishedGitlink[] {
  const byPath = new Map<string, (typeof observed)[number]>()
  for (const source of observed) {
    if (byPath.has(source.path)) throw new Error(`${source.path}: duplicate imported component author receipt`)
    byPath.set(source.path, source)
    if (!published.some((pin) => pin.path === source.path && pin.sha === source.sha)) {
      throw new Error(`${source.path}: imported component author at ${source.sha} has no matching queue-owned receipt`)
    }
  }
  return published.map((pin) => {
    const source = byPath.get(pin.path)
    if (source === undefined || source.sha !== pin.sha) {
      throw new Error(`${pin.path}: queue-owned pin ${pin.sha} has no matching imported component author receipt`)
    }
    const { author: _author, authorUnavailable: _unavailable, ...receipt } = pin
    return {
      ...receipt,
      ...(source.author === undefined ? {} : { author: source.author }),
      ...(source.authorUnavailable === undefined ? {} : { authorUnavailable: source.authorUnavailable }),
    }
  })
}

export async function prepareSubmit(
  git: Git,
  remote: string,
  request: SubmitRequest,
  imported?: readonly PublishedGitlink[],
): Promise<Prepared> {
  refuseTarget(request.branch, request.target.branch)
  const head = await submissionHead(git, request)
  const admitted = await withRemoteSeam("inspectSubmit", () => admitSubmitAtHead(git, remote, request, head))
  const published = await withRemoteSeam("publishMovedGitlinks", () =>
    publishMovedGitlinks(git, admitted.root, admitted.bases, head),
  )
  return {
    ...admitted,
    branch: request.branch,
    published: imported === undefined ? published : withComponentAuthors(published, imported),
  }
}

async function submissionHead(git: Git, request: SubmitRequest): Promise<string> {
  if (request.head === undefined) {
    return (await git(["rev-parse", "--verify", `refs/heads/${request.branch}^{commit}`])).trim()
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(request.head)) {
    throw new Error(`${request.branch}: imported head must be a full commit SHA`)
  }
  await git(["cat-file", "-e", `${request.head}^{commit}`])
  return request.head
}

async function requireLocalHead(git: Git, path: string, branch: string, head: string, ref: string): Promise<void> {
  let observed: string
  try {
    observed = (await git(["rev-parse", "--verify", `${ref}^{commit}`])).trim()
  } catch (cause) {
    throw new Error(`${branch}: head ${head} not found at ${path}`, { cause })
  }
  if (observed !== head) {
    throw new Error(`${branch}: head ${head} not found at ${path}; ${ref} now names ${observed}`)
  }
}

/**
 * Take custody of the exact local root and child objects before the queue's admission.
 * The author is read only. All imports and child publications use the queue's Git runner.
 */
export async function importSubmitIntent(
  git: Git,
  repo: string,
  intent: SubmitIntent,
  targetHead: string,
  options: Readonly<{ env?: NodeJS.ProcessEnv; reportGitAuthCure?: (event: GitAuthCure) => void }> = {},
): Promise<readonly PublishedGitlink[]> {
  assertBranch(intent.branch)
  refuseTarget(intent.branch, intent.queue)
  if (!isAbsolute(intent.authorPath) || !existsSync(intent.authorPath)) {
    throw new Error(
      `${intent.branch}: head ${intent.head} not found at ${intent.authorPath}; expected a local author repository`,
    )
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(intent.head)) {
    throw new Error(`${intent.branch}: imported head must be a full commit SHA`)
  }
  const env = options.env ?? globalThis.process.env
  await preflightQueueGitConfig(repo, env, options.reportGitAuthCure)
  const authorPath = resolve(intent.authorPath)
  const queuePath = resolve(repo)
  const author = gitIn(authorPath, undefined, selectionFor(git), { env: { ...env, GIT_NO_LAZY_FETCH: "1" } })
  const within = (root: string, path: string): boolean => {
    const suffix = relative(root, resolve(path))
    return suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`))
  }
  const authorRef = `refs/heads/${intent.branch}`
  await requireLocalHead(author, intent.authorPath, intent.branch, intent.head, authorRef)
  await git([
    "-c",
    "protocol.file.allow=always",
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    intent.authorPath,
    `${intent.head}:refs/yrd-intake/${intent.head}`,
  ])
  const bases = await mergeBases(git, targetHead, intent.head)
  const base = bases[0]
  if (base === undefined) {
    throw new Error(`${intent.branch}: head ${intent.head} has no common base with ${targetHead}`)
  }
  // Existing pin discovery also validates nested author stores. Its local mode resolves each
  // pin as an object and never asks a checkout to move; absence still refuses loudly, so
  // no local submit borrows a commit the author did not hand over.
  const pins = await collectMovedGitlinks(author, intent.authorPath, bases, intent.head, "", true)
  await refuseMovedPrivateGitlinks(git, repo, intent.branch, base, intent.head)
  await populateReferenceStores({
    env,
    reportGitAuthCure: options.reportGitAuthCure,
    repo,
    commit: intent.head,
    source: intent.authorPath,
    // Population mutates queue stores but only inspects the author. Equal
    // roots retain queue ownership; the explicit author validation stays
    // immutable and no-lazy. A sibling with the same prefix is not a source.
    gitIn: (path) => (!within(queuePath, path) && within(authorPath, path) ? author.at(path) : runnerFor(git).at(path)),
  })
  await requireLocalHead(author, intent.authorPath, intent.branch, intent.head, authorRef)
  const observed: Pick<PublishedGitlink, "path" | "sha" | "author" | "authorUnavailable">[] = []
  for (const pin of pins) {
    if (!(await holdsCommit(pin.child, pin.sha))) {
      throw new Error(
        `${pin.path}: head ${pin.sha} not found at ${pin.checkout} after import; the author checkout no longer holds it`,
      )
    }
    const remoteGit = runnerFor(git).at(join(repo, pin.path))
    observed.push({ path: pin.path, sha: pin.sha, ...(await componentAuthor(pin, remoteGit, "origin")) })
  }
  // Uses the same retention publication as ordinary submit. A later admission refusal
  // leaves permanent object receipts, exactly as the former --prepare operation did.
  const published = await publishMovedGitlinks(git, repo, bases, intent.head)
  return withComponentAuthors(published, observed)
}

export async function submit(
  git: Git,
  remote: string,
  request: SubmitRequest,
  imported?: readonly PublishedGitlink[],
): Promise<Submitted> {
  const { branch: _branch, published, ...admitted } = await prepareSubmit(git, remote, request, imported)
  const { ended, selected } = await withRemoteSeam("previewRetirement", () =>
    endedSubjects(git, admitted.root, remote, request),
  )
  const composed = await withRemoteSeam("composeSubmit", () => composeSubmit(git, request, admitted, ended))
  const receipt = await submissionReceipt(git, admitted.root, composed)
  const workflowReview =
    request.workflowReview === undefined || receipt.state !== "verified"
      ? undefined
      : await reviewPublication(
          git,
          {
            ...request.workflowReview,
            target: { ...request.target, remote: await remoteUrl(git, remote) },
            workflowOnly: true,
          },
          {
            head: admitted.head,
            candidate: receipt.candidate,
            targetParent: admitted.targetHead,
            receipt: request.ctoVerdict,
          },
        )
  if (workflowReview?.kind === "refuse") throw new Error(`${workflowReview.reason}; nothing was submitted`)
  const { root, bases: _bases, operational, ...inspection } = admitted
  return withRemoteSeam("submitEvent", () =>
    submitEvent(
      git,
      remote,
      request,
      root,
      { ...inspection, verifying: receipt },
      operational,
      published,
      selected,
      workflowReview?.receipt,
    ),
  )
}

async function submitEvent(
  git: Git,
  remote: string,
  request: SubmitRequest,
  root: string,
  inspected: SubmitInspection,
  admittedOps: SubmitOps,
  published: readonly PublishedGitlink[],
  preRead: BranchHistoryRead | undefined,
  workflowReceipt: string | undefined,
): Promise<Submitted> {
  const head = inspected.head
  const store = createEventStore(root, remote, selectionFor(git), runnerFor(git).backend)
  const ref = changesRef(request.target.branch, request.branch)
  const coldRef = `${archivedChangesPrefix(request.target.branch)}${request.branch}`
  const branchRef = `refs/heads/${request.branch}`
  const chain = await openEvents({ ...store, ref, writer: request.submitter })
  let afterConflict: SubmitOps | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    const refs = attempt === 0 ? await listRefs(queueRefPrefix(request.target.branch), store) : undefined
    // The unchanged tip names the same append-only queue history. A retired
    // pause ref must still refuse; a stop needs its change chain reread.
    const reuse =
      refs !== undefined &&
      admittedOps.ops.stop === undefined &&
      admittedOps.listedQueueTip === admittedOps.ops.queue.tip &&
      refs.get(queueRef(request.target.branch)) === admittedOps.ops.queue.tip &&
      !refs.has(pauseRef(request.target.branch))
    // ADR-0022: the read after a rejected CAS is the next attempt's base.
    // A stuck pause depends on a separate change ref, so it must be rederived
    // on the second attempt.
    const operational =
      attempt === 1 && afterConflict !== undefined && afterConflict.ops.pause?.cause !== "stuck"
        ? afterConflict
        : reuse
          ? admittedOps
          : await readEventOpsWithRefs(
              store,
              git,
              request.target.branch,
              inspected.targetHead,
              refs === undefined ? undefined : { refs },
            )
    const { ops } = operational
    refuseMaintenance(ops.stop, remote, request.target.branch, published)
    // 29087: attempt 0 reuses previewRetirement's chain read of this same
    // submit — but only a PRESENT history, whose movement the transact CAS
    // fences (decideSubmit refuses an emptied hot chain, and a rejected CAS
    // re-reads on attempt 1, as the ops are). An absent history fences
    // nothing: a chain created and archived during composition would be
    // invisible to the stale absence and a fresh hot chain could land
    // beside the cold one, so absence is re-read here.
    const selected =
      attempt === 0 && preRead !== undefined && preRead.history !== undefined
        ? preRead
        : await readBranchHistory(store, request.target.branch, request.branch, { branchTip: true })
    const archived = selected.ref === coldRef ? selected.history?.events : undefined
    // 28867 B3 (@cto 0d28de34, 6a3eebb4): the branch lease's expectation rides the history read just made:
    // previewRetirement's on attempt 0, a fresh one on attempt 1. A branch that moved meanwhile (another publisher of
    // this same branch) refuses the atomic push, and that conflict throws: it is never retried over the other writer.
    if (selected.branchTip === undefined) {
      throw new Error(`${request.branch}: its history read carried no remote tip for ${branchRef}`)
    }
    const branchAt = selected.branchTip
    // A detached author has no branch, so there is nothing to retire.
    const componentAuthors = published.flatMap(({ path, author }) =>
      author !== undefined && "branch" in author ? [{ path, branch: author.branch, tip: author.tip }] : [],
    )
    // One chain's state, or its fold's error named with the chain and its last event.
    const projectChain = (events: readonly Event[]) => {
      try {
        return events.length === 0 ? initial : project(events, ref, root)
      } catch (error) {
        throw new Error(
          `${ref}@${events.at(-1)?.id ?? "absent"}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      }
    }
    // 41358 (@cto 9c98d98e): a resubmit whose head is a merge of main onto the queued head keeps that head's place.
    // Git answers the claim's half here, from the new head's parents; the fold answers the queue's half at append.
    const before = selected.history === undefined ? undefined : projectChain(selected.history.events)
    const replacing =
      before !== undefined && isOpen(before.status) && before.commit !== undefined && before.commit !== head
        ? before.commit
        : undefined
    const refusal = replacing === undefined ? undefined : await placeRefusal(git, head, replacing, inspected.targetHead)
    const replaces = replacing !== undefined && refusal === undefined ? replacing : undefined
    const placeLine =
      replacing === undefined
        ? ""
        : `; replaces ${replacing.slice(0, 12)}${refusal === undefined ? ", a merge of main onto it" : `: ${refusal}`}`
    const input = changeInput("opened", {
      queueTip: ops.queue.tip,
      base: inspected.targetHead,
      at: new Date(),
      commit: head,
      by: request.submitter,
      ...(request.submitterProvenance === undefined ? {} : { submitterProvenance: request.submitterProvenance }),
      ...(request.ctoVerdict === undefined ? {} : { ctoVerdict: request.ctoVerdict }),
      ...(componentAuthors.length === 0 ? {} : { componentAuthors }),
      ...(inspected.issue === undefined ? {} : { issue: inspected.issue.issue }),
      ...(inspected.issue === undefined || inspected.issue.issues.length < 2 ? {} : { issues: inspected.issue.issues }),
      ...(replaces === undefined ? {} : { replaces }),
      title: `${request.submitter} submitted ${request.branch} to ${targetName(request.target)}${placeLine}`,
    })
    const warningReason =
      inspected.admission.kind === "cannot-judge" || inspected.admission.kind === "warn"
        ? inspected.admission.reason
        : undefined
    const warningKind = inspected.admission.kind === "warn" ? "policy-warning" : undefined
    const warningAt = new Date()
    // #27363: the compose revert detector reports through its OWN durable admission-warning,
    // beside the admission policy warning and never folded into it.
    const revertFinding = revertedPathsFinding(
      inspected.verifying.state === "verified" ? inspected.verifying.reverted : undefined,
    )
    type PendingWarning = Readonly<{
      input: ReturnType<typeof changeInput>
      kind: "policy-warning" | "reverted-paths" | undefined
      reason: string
    }>
    const warningInputs: readonly PendingWarning[] = [
      ...(warningReason === undefined
        ? []
        : [
            {
              input: changeInput("admission-warning", {
                at: warningAt,
                commit: head,
                queueTip: ops.queue.tip,
                reason: warningReason,
                ...(warningKind === undefined ? {} : { warningKind }),
                title: `admission ${warningKind === undefined ? "could not judge" : "policy warning"} ${request.branch}@${head.slice(0, 12)}`,
              }),
              kind: warningKind as PendingWarning["kind"],
              reason: warningReason,
            },
          ]),
      ...(revertFinding === undefined
        ? []
        : [
            {
              input: changeInput("admission-warning", {
                at: warningAt,
                commit: head,
                queueTip: ops.queue.tip,
                reason: revertFinding.reason,
                title: `admission reverted paths ${request.branch}@${head.slice(0, 12)}`,
                warningKind: "reverted-paths" as const,
              }),
              kind: "reverted-paths" as const,
              reason: revertFinding.reason,
            },
          ]),
    ]
    let retry = false
    let retryOpened: Event | undefined
    let written: readonly PendingWarning[] = []
    // Lease the authoritative queue tip beside this change. A new maintenance
    // event between the read and publish makes the whole atomic push fail.
    // The state this submit's append leaves, as the fold reads it: whether a replaced head kept its place.
    let reopened: EventChange | undefined
    const decideSubmit = (events: readonly Event[]) => {
      // A chain selected hot may move to cold while transact refreshes. Never replay it as a new branch.
      if (selected.ref === ref && selected.history !== undefined && events.length === 0) {
        throw new Conflict(`${ref} moved after submit selected its history; retry submit`, { refs: [ref] })
      }
      written = []
      reopened = undefined
      const current = projectChain(events)
      refuseMergedSubmit(events, ref, root, request.branch, head)
      retry =
        current.commit === head &&
        (current.status === "queued" ||
          current.status === "verifying" ||
          current.status === "checking" ||
          current.status === "stuck")
      if (retry) {
        retryOpened = events.findLast((event) => event.type === "opened")
        if (request.ctoVerdict !== undefined && request.ctoVerdict !== current.ctoVerdict) {
          throw new Error(
            `${request.branch}@${head}: this opening records CTO verdict ${current.ctoVerdict ?? "none"}; ` +
              `withdraw the opening before submitting with ${request.ctoVerdict}`,
          )
        }
        if (warningInputs.length === 0) return []
        const currentSegment = events.slice(events.findLastIndex((event) => event.type === "opened"))
        written = warningInputs.filter(
          (warning) =>
            !currentSegment.some(
              (event) =>
                event.type === "admission-warning" &&
                event.props.some(([key, value]) => key === "Commit" && value === head) &&
                admissionWarningReason(event) === warning.reason &&
                event.props.find(([key]) => key === "Warning-Kind")?.[1] === warning.kind,
            ),
        )
        return written.map((warning) => warning.input)
      }
      written = warningInputs
      const decided = [...decide(events, input), ...warningInputs.map((warning) => warning.input)]
      reopened = decidedState(current, decided)
      return decided
    }
    const also = [
      { ref: branchRef, expect: branchAt, oid: head },
      { ref: queueRef(request.target.branch), expect: ops.queue.tip, oid: ops.queue.tip },
    ]
    const workflowApproval =
      workflowReceipt === undefined || branchAt === head
        ? undefined
        : {
            remote,
            ref: branchRef,
            head,
            candidate: head,
            base: inspected.targetHead,
            expect: branchAt ?? "0".repeat(head.length),
            receipt: workflowReceipt,
          }
    let result
    try {
      if (archived === undefined) {
        result = await publishWithTransientRetry<Appended>(
          (prepared) =>
            withWorkflowPublication(workflowApproval, () =>
              chain.transact(decideSubmit, `submit ${request.branch}`, {
                also,
                afterStage: (staged) => {
                  prepared({ head: staged.next, events: staged.events, retries: 0 })
                  return Promise.resolve()
                },
              }),
            ),
          {
            repository: remote,
            ref,
            landed: async (landed) => ((await readRemoteCommit(git, remote, ref)) === landed.head ? landed : undefined),
          },
        )
      } else {
        const tip = archived.at(-1)?.id
        if (tip === undefined) throw new Error(`${coldRef}: archived history has no tip`)
        const publishCustody = store.backend.publish?.bind(store.backend)
        if (publishCustody === undefined) throw new TypeError(`${coldRef}: backend cannot publish atomic custody`)
        const staged = await chain.stage(decideSubmit(archived), { expect: tip })
        const archivedResult = { head: staged.head, events: staged.events, retries: 0 }
        result = await publishWithTransientRetry<Appended>(
          (prepared) => {
            prepared(archivedResult)
            return withWorkflowPublication(workflowApproval, () =>
              publishCustody(
                root,
                [
                  { ref, expect: "0".repeat(staged.head.length), oid: staged.head },
                  { ref: coldRef, expect: tip, oid: null },
                  ...also.map((update) => ({ ...update, expect: update.expect ?? "0".repeat(staged.head.length) })),
                ],
                remote,
              ),
            ).then(() => archivedResult)
          },
          {
            repository: remote,
            ref,
            landed: async (landed) => ((await readRemoteCommit(git, remote, ref)) === landed.head ? landed : undefined),
          },
        )
      }
    } catch (error) {
      // Exhaustion is this caller's decision (28805): a persistent 5xx on the submit
      // event publish is not a judgement. Fail loud, naming the ambiguity, so the
      // submitter inspects the queue before re-submitting — and the re-submit is safe
      // because decideSubmit sees an already-queued head and writes no second submit.
      const exhausted = transientPush5xxOf(error)
      if (exhausted !== undefined) {
        throw new Error(
          `GitHub returned ${exhausted.line} on the submit of ${request.branch}; it may or may not have been recorded. ` +
            `Inspect the change's current queue state before submitting again.`,
          { cause: error },
        )
      }
      if (
        !(error instanceof Conflict) ||
        error.refs.length === 0 ||
        error.refs.some((lost) => lost !== queueRef(request.target.branch))
      ) {
        throw error
      }
      if (attempt === 0) {
        afterConflict = await readEventOpsWithRefs(store, git, request.target.branch, inspected.targetHead)
        refuseMaintenance(afterConflict.ops.stop, remote, request.target.branch, published)
        continue
      }
      const moved = await readEventOps(store, git, request.target.branch, inspected.targetHead)
      refuseMaintenance(moved.stop, remote, request.target.branch, published)
      throw error
    }
    const openedEvent = retryOpened ?? result.events.findLast((event) => event.type === "opened")
    if (openedEvent === undefined) throw new Error(`${ref} in ${root}: submit published no opened event`)
    const submitterProvenance = readSubmitterProvenance(openedEvent)
    const ctoVerdict = readCtoVerdict(openedEvent)
    const appended = result.events.filter(
      (event) =>
        event.type === "admission-warning" && event.props.some(([key, value]) => key === "Commit" && value === head),
    )
    const warningEvents = written.map((warning, index) => {
      const event = appended[appended.length - written.length + index]?.id
      if (event === undefined) throw new Error(`${ref} in ${root}: submit published no admission-warning event`)
      return { event, kind: warning.kind, reason: warning.reason }
    })
    const policyWarning = warningEvents.find((warning) => warning.kind !== "reverted-paths")
    const revertWarning = warningEvents.find((warning) => warning.kind === "reverted-paths")
    const replaced = reopened?.replaced
    const place: SubmitPlace | undefined =
      replacing === undefined || retry
        ? undefined
        : replaced?.kept === true && reopened?.since !== undefined
          ? { replaces: replacing, kept: true, since: reopened.since }
          : {
              replaces: replacing,
              kept: false,
              why: replaced?.kept === false ? replaced.why : (refusal ?? NOT_A_MERGE_OF_MAIN),
            }
    if (retry) {
      const latest = await readEventOps(store, git, request.target.branch, inspected.targetHead)
      refuseMaintenance(latest.stop, remote, request.target.branch, published)
    }
    return {
      branch: request.branch,
      head,
      targetHead: inspected.targetHead,
      opened: openedEvent.id,
      ...(submitterProvenance === undefined ? {} : { submitterProvenance }),
      ...(ctoVerdict === undefined ? {} : { ctoVerdict }),
      retry,
      published,
      verifying: inspected.verifying,
      admission: inspected.admission,
      ...(policyWarning !== undefined
        ? {
            admissionWarning: {
              event: policyWarning.event,
              reason: policyWarning.reason,
              at: warningAt.toISOString(),
            },
          }
        : {}),
      ...(revertWarning !== undefined
        ? {
            revertWarning: {
              at: warningAt.toISOString(),
              coverage: revertFinding?.coverage ?? "complete",
              count: revertFinding?.count ?? 0,
              event: revertWarning.event,
              reason: revertWarning.reason,
            },
          }
        : {}),
      ...(inspected.issue === undefined ? {} : { issue: inspected.issue }),
      ...(ops.stop === undefined ? {} : { stop: ops.stop }),
      ...(place === undefined ? {} : { place }),
    }
  }
  throw new Error(`${remote}#${request.target.branch} queue tip moved twice during submit; resubmit`)
}

/**
 * The first explicit Closes/Fixes/Resolves/Refs binding in branch history wins. The
 * merge-base and all target ancestry are excluded; neither later work nor a
 * branch rename loses the binding. Conflicting explicit/declared issues refuse.
 * An unbound branch may use an explicit declaration; branch names never decode issue keys.
 */
export type IssueCandidate = Readonly<{ issue: string; source: "binding"; commit: string; trailer?: string }>

/**
 * Read a branch's unresolved binding candidates in Git's history order.
 * Callers that can resolve many references in one read use this instead of
 * invoking a resolver while walking each branch.
 */
export async function issueCandidatesOf(
  git: Git,
  branch: string,
  head: string,
  targetHead: string,
): Promise<readonly IssueCandidate[]> {
  let base: string
  try {
    const found = await mergeBase(git, head, targetHead)
    if (found === undefined) throw new Error("no merge base")
    base = found
  } catch (cause) {
    throw new Error(
      `cannot read issue binding for ${branch} at ${head} against target ${targetHead}: ${String(cause)}`,
      { cause },
    )
  }
  const candidates: IssueCandidate[] = []
  for await (const candidate of issueBindingsOf(git, [`${base}..${head}`, `^${targetHead}`], branch)) {
    candidates.push({
      issue: candidate.issue,
      source: "binding",
      commit: candidate.commit,
      ...(candidate.trailer === undefined ? {} : { trailer: candidate.trailer }),
    })
  }
  return candidates
}

/**
 * Resolve the issues a branch binds: one per commit, in history order (#41245). A commit naming two different keys is
 * still a refusal — one commit speaks for one issue — but different commits naming different keys are a stack, not a
 * conflict, so linked changes can land on one branch and close their issues together.
 */
export async function issuesOf(
  git: Git,
  branch: string,
  head: string,
  targetHead: string,
  declared?: string,
  sameIssue?: SameIssue,
): Promise<IssueResolution | undefined> {
  if (
    declared !== undefined &&
    (declared.trim() === "" || declared !== declared.trim() || /[\u0000-\u001f\u007f]/u.test(declared))
  ) {
    throw new Error(
      `issue for ${branch} must be a nonempty single-line value without surrounding whitespace or control characters`,
    )
  }
  const candidates = await issueCandidatesOf(git, branch, head, targetHead)
  const same = async (left: string, right: string): Promise<boolean> => {
    if (left === right) return true
    if (sameIssue === undefined) return false
    return (await sameIssue(left, right))?.same === true
  }
  // One commit speaks for one issue: a commit naming two keys the sameness judge cannot merge refuses here.
  const perCommit: { commit: string; keys: string[]; trailer?: string }[] = []
  for (const candidate of candidates) {
    if (candidate.source !== "binding") continue
    const row = perCommit.find((each) => each.commit === candidate.commit)
    if (row === undefined) {
      perCommit.push({
        commit: candidate.commit,
        keys: [candidate.issue],
        ...(candidate.trailer === undefined ? {} : { trailer: candidate.trailer }),
      })
    } else if (!(await same(row.keys[0] ?? candidate.issue, candidate.issue))) {
      const first = row.keys[0] ?? candidate.issue
      const answer = sameIssue === undefined ? undefined : await sameIssue(first, candidate.issue)
      const judged = answer === undefined || answer.same ? undefined : answer
      const trailer = candidate.trailer ?? "Refs/Resolves"
      throw new Error(
        `conflicting issue bindings for ${branch} at ${candidate.commit}: ${first} and ${candidate.issue}; ` +
          (judged !== undefined && judged.resolved
            ? `${first} and ${candidate.issue} resolve to different issues; `
            : `Yrd compares issue keys exactly, so it cannot tell whether two keys name one issue; ` +
              (judged === undefined ? "" : `${judged.why}; `)) +
          `one commit names one issue, and the second binding is a ${trailer} trailer; ` +
          `keep a follow-up link without binding it with a "Follow-up: ${candidate.issue}" line` +
          (judged !== undefined && judged.resolved
            ? "; "
            : `, or, if both keys name one issue, rewrite one trailer to the other key; ` +
              `a bind commit made by yrd env open carries the --issue value exactly as given, so a split between two spellings can start there; `) +
          `to stack two real issues, put each on its own commit; then fix trailer at ${candidate.commit}`,
      )
    }
  }
  const stack: string[] = []
  let firstCommit: string | undefined
  for (const row of perCommit) {
    const key = row.keys[0]
    if (key === undefined) continue
    let known = false
    for (const existing of stack) {
      if (await same(existing, key)) {
        known = true
        break
      }
    }
    if (known) continue
    stack.push(key)
    firstCommit ??= row.commit
  }
  if (stack.length > 0) {
    const first = stack[0] ?? ""
    if (declared !== undefined) {
      let matches = false
      for (const key of stack) {
        if (await same(declared, key)) {
          matches = true
          break
        }
      }
      if (!matches) {
        const answer = sameIssue === undefined ? undefined : await sameIssue(declared, first)
        const judged = answer === undefined || answer.same ? undefined : answer
        throw new Error(
          `declared issue ${declared} conflicts with ${first} bound at ${firstCommit ?? ""} on ${branch}; ` +
            (judged !== undefined && judged.resolved
              ? `${declared} and ${first} resolve to different issues; ` +
                `omit --issue to use the binding, or fix trailer at ${firstCommit ?? ""}`
              : `Yrd compares issue keys exactly, so the declared value must equal one of the branch's bound issues (${stack.join(", ")}); ` +
                (judged === undefined ? "" : `${judged.why}; `) +
                `omit --issue to use the first, or pass one exactly as bound; ` +
                `or fix trailer at ${firstCommit ?? ""}`),
        )
      }
    }
    return { issue: first, issues: stack, source: "binding", commit: firstCommit }
  }
  if (declared !== undefined) return { issue: declared, issues: [declared], source: "declared" }
  return undefined
}

/** @deprecated #41245: `issuesOf` owns the name; this alias keeps an older caller compiling until it moves. */
export const issueOf = issuesOf

/** Read all explicit bindings through the submit decoder, preserving Git's commit order. */
export async function* issueBindingsOf(
  git: Git,
  revisions: readonly string[],
  branch: string,
): AsyncGenerator<Readonly<{ issue: string; commit: string; trailer?: string }>, void> {
  yield* issueFieldsOf(git, revisions, branch, ["Closes", "Fixes", "Resolves", "Refs"], true)
}

/** Closing intent is Git's trailer block only; body shorthand never authorizes an outward write. */
export async function* closingReferencesOf(
  git: Git,
  revisions: readonly string[],
  branch: string,
): AsyncGenerator<Readonly<{ value: string; commit: string; trailer: string }>, void> {
  for await (const field of issueFieldsOf(git, revisions, branch, ["Closes", "Fixes", "Resolves"], false)) {
    if (field.trailer === undefined) {
      throw new Error(`cannot identify the closing trailer in ${branch} at ${field.commit}`)
    }
    if (/\s/u.test(field.issue)) {
      throw new Error(
        `${field.trailer}: ${JSON.stringify(field.issue)} in ${branch} at ${field.commit} is not one issue target; ` +
          `a closing trailer names issues only, so write one ${field.trailer}: line per issue`,
      )
    }
    yield { value: field.issue, commit: field.commit, trailer: field.trailer }
  }
}

/**
 * hh 41103 (@cto 2026-12-06): strict closing intent means a trailer-shaped `Closes:`/`Fixes:`/`Resolves:` line in
 * the body — above a blank line, with the `Co-Authored-By` attribution in the last paragraph — would land and close
 * nothing, silently. Submit refuses it by name, with the cure. `Refs:` is left alone: the binding reader accepts its
 * body shorthand on purpose (27041).
 */
export async function refuseBodyClosingLines(
  git: Git,
  revisions: readonly string[],
  branch: string,
  tip: string,
): Promise<void> {
  let first: AuditIssueReference | undefined
  const moved: string[] = []
  for await (const reference of auditIssueReferencesOf(git, revisions, branch)) {
    if (reference.source !== "orphan-line" || reference.trailer === "Refs") continue
    first ??= reference
    if (reference.commit !== first.commit) continue
    const line = `${reference.trailer}: ${reference.value}`
    if (!moved.includes(line)) moved.push(line)
  }
  if (first === undefined) return
  // hh 41863 (@cto 942e217e): the refusal carries the corrected message, built from the commit's own lines, and an
  // editor-free command that applies it, so the author (often an agent) pastes rather than rebuilds by hand.
  const message = await git(["log", "-1", "--format=%B", first.commit, "--"])
  throw new Error(
    `${first.trailer}: ${first.value} at ${first.commit} is in the body, not the last paragraph of ` +
      `${branch}; move it under Co-Authored-By with no blank line between, then resubmit. ` +
      rewriteInstruction(first.commit, tip, correctedCommitMessage(message, moved)),
  )
}

/**
 * hh 43662: a closing trailer names issues, never prose. Git hands a value back whole, so `Closes: #43539, #43347`
 * used to reach `km event add` as one ref and hold its event; {@link splitIssueTargets} now separates the comma list.
 * What the split still cannot make one target per entry — `Closes: #1 #2`, `Closes: #1 and #2`, a continuation line —
 * would fail the same way after the merge, so it is refused here, by name, while the author can rewrite it. `Refs:`
 * keeps a free-text value whole on purpose (27041).
 */
export async function refuseUntargetableClosingValues(
  git: Git,
  revisions: readonly string[],
  branch: string,
): Promise<void> {
  for await (const reference of auditIssueReferencesOf(git, revisions, branch)) {
    if (reference.source !== "trailer" || reference.trailer.toLowerCase() === "refs") continue
    const { targets, emptyEntry } = splitIssueTargets(reference.value)
    const prose = targets.find((target) => /\s/u.test(target))
    if (!emptyEntry && prose === undefined) continue
    throw new Error(
      `${reference.trailer}: ${JSON.stringify(reference.value)} at ${reference.commit} in ${branch} is not one ` +
        `issue at every comma; ${emptyEntry ? "one entry is empty" : `${JSON.stringify(prose)} is more than one word`}, ` +
        `so write one ${reference.trailer}: line per issue, one issue per commit`,
    )
  }
}

/**
 * hh #42867 (@cto 2be25537): Yrd's post-merge closer completed epic #42595 from `Closes: 42595` while its steps a-e
 * were open. A Closes/Fixes/Resolves trailer naming an issue with open task rows or open children is refused here, by
 * name, while the author is present. An issue whose parts the host could not read is skipped (the host says why); the
 * issue's own close still refuses it.
 */
export async function refuseClosingOpenParts(
  git: Git,
  revisions: readonly string[],
  branch: string,
  read: ((issue: string) => Promise<ClosingOpenParts>) | undefined,
): Promise<void> {
  if (read === undefined) return
  const checked = new Set<string>()
  for await (const reference of auditIssueReferencesOf(git, revisions, branch)) {
    if (reference.source !== "trailer" || reference.trailer.toLowerCase() === "refs") continue
    const issue = reference.value.split("\n", 1)[0]?.trim() ?? ""
    if (issue === "" || checked.has(issue)) continue
    checked.add(issue)
    const parts = await read(issue)
    if (parts.kind === "unknown" || (parts.rows.length === 0 && parts.children.length === 0)) continue
    const named = [
      ...parts.rows.map((row) => `open row "${row}"`),
      ...parts.children.map((child) => `open child ${child.id} "${child.title}"`),
    ]
    throw new Error(
      `${reference.trailer}: ${issue} at ${reference.commit} would complete an issue that still has ${named.join(", ")}; ` +
        `write Refs: ${issue} for one step of it, or close the step's own child issue, then resubmit`,
    )
  }
}

/**
 * How the author rewrites the offending commit's message without an editor: --amend -F rewrites only the branch tip,
 * so a commit below it gets an `amend! <sha>` commit that a non-interactive `git rebase --autosquash` (Git 2.44+)
 * folds into it, leaving every later commit's content as it was (@dev/2 a5be1d7c, fe5b6403; @cto 90507c45).
 */
function rewriteInstruction(commit: string, tip: string, corrected: string): string {
  if (commit === tip) {
    return (
      "Without an editor, save the message after the blank line to <file> and run:\n" +
      `  git commit --amend -F <file>\n\n${corrected}`
    )
  }
  const short = commit.slice(0, 12)
  return (
    `${short} is not the branch tip. Without an editor, with nothing staged, save the message after the blank line ` +
    "to <file> and run:\n" +
    `  git commit --allow-empty -F <file> && git rebase --autosquash '${short}^'\n\namend! ${short}\n\n${corrected}`
  )
}

const TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*[ \t]*:/u

/** A trailer-shaped line in one spelling, `Key: value`, so a body line and the reader's value compare equal. */
function trailerSpelling(line: string): string {
  return line
    .trim()
    .replace(/^([A-Za-z0-9-]+)[ \t]*:[ \t]*/u, "$1: ")
    .toLowerCase()
}

/**
 * The message a commit needs once its body closing lines move into Git's trailer block (hh 41863): the moved lines
 * leave the body, and they go directly under the last Co-Authored-By of its final trailer paragraph, or, where the
 * final paragraph is prose rather than trailers, into a paragraph of their own at the end.
 */
export function correctedCommitMessage(message: string, moved: readonly string[]): string {
  const isMoved = new Set(moved.map(trailerSpelling))
  const paragraphs = message.trimEnd().split(/\r?\n[ \t]*\r?\n/u)
  const last = (paragraphs.length > 1 ? paragraphs.at(-1) : undefined)?.split(/\r?\n/u) ?? []
  const first = last[0]
  const isTrailerBlock =
    first !== undefined &&
    last.every((line) => TRAILER_LINE.test(line) || /^[ \t]/u.test(line)) &&
    TRAILER_LINE.test(first)
  const body = (isTrailerBlock ? paragraphs.slice(0, -1) : paragraphs)
    .map((paragraph) =>
      paragraph
        .split(/\r?\n/u)
        .filter((line) => !isMoved.has(trailerSpelling(line)))
        .join("\n"),
    )
    .filter((paragraph) => paragraph.trim() !== "")
  if (!isTrailerBlock) return [...body, moved.join("\n")].join("\n\n")
  const kept = last.filter((line) => !isMoved.has(trailerSpelling(line)))
  const coauthor = kept.findLastIndex((line) => /^Co-Authored-By[ \t]*:/iu.test(line))
  const at = coauthor === -1 ? kept.length : coauthor + 1
  return [...body, [...kept.slice(0, at), ...moved, ...kept.slice(at)].join("\n")].join("\n\n")
}

const ISSUE_REFERENCE_TRAILERS = ["Closes", "Fixes", "Resolves", "Refs"] as const
const NAMED_ISSUE_REFERENCE = /^(Closes|Fixes|Resolves|Refs)[ \t]*:([\s\S]*)$/iu

type AuditIssueReference = Readonly<{
  commit: string
  atMs: number
  value: string
  trailer: string
  source: "trailer" | "orphan-line"
}>

/** Read opaque issue references for activity reports, retaining Git's distinction between a trailer and a body line. */
export async function* auditIssueReferencesOf(
  git: Git,
  revisions: readonly string[],
  branch: string,
): AsyncGenerator<AuditIssueReference, void> {
  for await (const { commit, stamp, body, keyed } of issueHistoryOf(
    git,
    revisions,
    branch,
    ISSUE_REFERENCE_TRAILERS,
    true,
  )) {
    const atMs = Number(stamp) * 1000
    if (!/^[0-9a-f]{40,64}$/u.test(commit) || !Number.isSafeInteger(atMs) || atMs <= 0) {
      throw new Error(`invalid commit identity or committer time in ${branch} at ${JSON.stringify(commit)}`)
    }
    const nativeLines = new Map<string, number>()
    for (const entry of keyed.split("\u001e")) {
      if (entry === "") continue
      const match = NAMED_ISSUE_REFERENCE.exec(entry)
      if (match?.[1] === undefined || match[2] === undefined) {
        throw new Error(`cannot identify issue trailer ${JSON.stringify(entry)} in ${branch} at ${commit}`)
      }
      const [, trailer, rawValue] = match
      const value = rawValue.trim()
      if (value === "") continue
      const key = `${trailer.toLowerCase()}:${value.split("\n", 1)[0]?.trim()}`
      nativeLines.set(key, (nativeLines.get(key) ?? 0) + 1)
      yield { commit, atMs, value, trailer, source: "trailer" }
    }

    // Native trailers come at the end of the message. Consume those occurrences
    // from the end so an equal line earlier in the body remains audit evidence.
    const orphanLines: AuditIssueReference[] = []
    for (const line of body.split(/\r?\n/u).reverse()) {
      const match = NAMED_ISSUE_REFERENCE.exec(line)
      if (match?.[1] === undefined || match[2] === undefined) continue
      const [, trailer, rawValue] = match
      const value = rawValue.trim()
      if (value === "") continue
      const key = `${trailer.toLowerCase()}:${value}`
      const remaining = nativeLines.get(key) ?? 0
      if (remaining > 0) nativeLines.set(key, remaining - 1)
      else orphanLines.push({ commit, atMs, value, trailer, source: "orphan-line" })
    }
    yield* orphanLines.reverse()
  }
}

/** Git provides the native trailer block separately from the complete message. */
async function* issueHistoryOf(
  git: Git,
  revisions: readonly string[],
  branch: string,
  keywords: readonly string[],
  audit = false,
): AsyncGenerator<{ commit: string; values: string; body: string; keyed: string; stamp?: string }, void> {
  const keys = keywords.map((keyword) => `key=${keyword}`).join(",")
  const fields = `%H%x00%(trailers:${keys},valueonly,separator=%x1e)%x00%B%x00%(trailers:${keys},separator=%x1e)`
  let history: string
  try {
    history = await git([
      "log",
      ...(audit ? revisions : ["--reverse", "--topo-order"]),
      "-z",
      `--format=${fields}${audit ? "%x00%ct" : ""}`,
      ...(audit ? [] : revisions),
      "--",
    ])
  } catch (cause) {
    throw new Error(`cannot read issue binding for ${branch} in ${revisions.join(" ")}: ${String(cause)}`, { cause })
  }
  const records = history.split("\0")
  if (records.pop() !== "") {
    throw new Error(`incomplete issue binding history for ${branch} in ${revisions.join(" ")}`)
  }
  for (let index = 0; index < records.length; index += audit ? 5 : 4) {
    const commit = records[index]
    const values = records[index + 1]
    const body = records[index + 2]
    const keyed = records[index + 3]
    const stamp = audit ? records[index + 4] : undefined
    if (
      commit === undefined ||
      values === undefined ||
      body === undefined ||
      keyed === undefined ||
      (audit && stamp === undefined)
    ) {
      throw new Error(`incomplete issue binding history for ${branch} in ${revisions.join(" ")}`)
    }
    yield { commit, values, body, keyed, ...(stamp === undefined ? {} : { stamp }) }
  }
}

/**
 * One trailer can name several issues on commas ("Closes: #43539, #43347"). hh 43662: Git hands a trailer's value
 * back whole, so the whole value reached `km event add` as one ref, was refused at every write, and held two issue
 * events in startup recovery. The split belongs at this one reader, which every binding and closing path shares.
 *
 * A comma never occurs inside a bead spelling, so comma is the only separator. Whitespace is not one: a `Refs:` value
 * may be free text the binding reader keeps whole (27280's branch-drop hint reads it back). An entry the split leaves
 * empty (`a,,b`, a trailing comma) is reported so a write path can refuse it by name: a trailer that names nothing is
 * the silent case, never dropped here.
 */
function splitIssueTargets(value: string): Readonly<{ targets: readonly string[]; emptyEntry: boolean }> {
  const pieces = value.split(",").map((piece) => piece.trim())
  if (pieces.length === 1) return { targets: pieces, emptyEntry: false }
  const targets = pieces.filter((piece) => piece !== "")
  return { targets, emptyEntry: targets.length !== pieces.length }
}

/** One Git field extractor serves strict closing intent and the existing submission binding projection. */
async function* issueFieldsOf(
  git: Git,
  revisions: readonly string[],
  branch: string,
  keywords: readonly string[],
  bindingFallback: boolean,
): AsyncGenerator<Readonly<{ issue: string; commit: string; trailer?: string }>, void> {
  for await (const { commit, values, body, keyed } of issueHistoryOf(git, revisions, branch, keywords)) {
    // The second trailer block keeps each key beside its value, so a refusal can
    // name the trailer that bound the second issue instead of guessing (27300).
    const trailerNames = new Map<string, string>()
    for (const entry of keyed.split("\u001e")) {
      const named = /^[ \t]*([A-Za-z][A-Za-z-]*)[ \t]*:[ \t]*(\S.*)$/u.exec(entry)
      if (named !== null && named[1] !== undefined && named[2] !== undefined) {
        trailerNames.set(named[2].trim(), named[1])
      }
    }
    const candidates: { issue: string; trailer: string | undefined }[] = []
    const consider = (issue: string, trailer: string | undefined): void => {
      if (issue !== "" && !candidates.some((candidate) => candidate.issue === issue)) {
        candidates.push({ issue, trailer })
      }
    }
    for (const raw of values.split("\u001e")) {
      const value = raw.trim()
      if (value === "") continue
      const trailer = trailerNames.get(value)
      const { targets, emptyEntry } = splitIssueTargets(value)
      if (emptyEntry) {
        throw new Error(
          `${trailer ?? "issue trailer"}: ${JSON.stringify(value)} in ${branch} at ${commit} separates its issues ` +
            `with commas but leaves one empty; write one trailer line per issue, or separate them with commas and ` +
            `no blank entry`,
        )
      }
      for (const issue of targets) consider(issue, trailer)
    }
    // Also parse trailer-shaped lines like "Refs <issue>" or "Refs: <issue>" or "Resolves <issue>"
    // from commit body to accept trailers without colon (27041).
    // Never inspect the subject line, and require a single-token issue value to avoid binding prose lines.
    if (bindingFallback) {
      const nonSubjectLines = body.split(/\r?\n/).slice(1)
      const trailerRegex = /^[ \t]*(refs|resolves)[ \t]*:?[ \t]+(\S+)[ \t]*$/i
      for (const line of nonSubjectLines) {
        const match = trailerRegex.exec(line)
        if (match !== null) {
          const keyword = match[1]?.toLowerCase() ?? ""
          consider(match[2]?.trim() ?? "", keyword === "refs" ? "Refs" : "Resolves")
        }
      }
    }
    for (const candidate of candidates) {
      const issue = candidate.issue
      if (bindingFallback && /[\u0000-\u001f\u007f]/u.test(issue)) {
        throw new Error(
          `invalid issue binding in ${branch} at ${commit}: expected a single-line value without control characters`,
        )
      }
      yield {
        issue: issue,
        commit,
        ...(candidate.trailer === undefined ? {} : { trailer: candidate.trailer }),
      }
    }
  }
}
