/**
 * @reach fs-walk <fixture-only: queue run scans temporary remote and log workdirs>
 * One queue run, end to end, against a real remote and a real check script.
 *
 * Every case asserts on what the plan says a reader can see: the exit code,
 * the target's commits, the change's records at the remote, and the message the
 * notifier was handed. Nothing internal.
 */

import { spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import { createProcess, processStartIdentity, writeProcessGroupRecord } from "@yrd/process"
import * as gitomic from "gitomic"
import { openEvents } from "gitomic/events"
import type { RefUpdate } from "gitomic"
import { gitEnvironment } from "../src/git.ts"
import { readCheckTrailer } from "../src/check.ts"
import * as rootChanges from "../src/root-changes.ts"
import * as gitRunners from "../src/git.ts"
import { incidentTrailers } from "../src/incident.ts"
import { drainPendingNotifies, notifyDrainLogPath, recordNotifyReceipt } from "../src/notify-drain.ts"
import { type PendingNotifyRow, readPendingNotifies } from "../src/notify-pending.ts"
import { journalKey, openLog, readRunLog, readJournals, recentCasRefusals } from "../src/log.ts"
import { reminderDue } from "../src/override.ts"
import { writeFixesMainMark } from "../src/fixes-main-mark.ts"
import type { IdleRound } from "../src/run.ts"
import {
  changeName,
  checkLogPath,
  createEventQueue,
  createEventStore,
  changeInput,
  changesRef,
  drop,
  mergedByRun,
  lookupRunIndex,
  pauseRef,
  queueRef,
  queueRefPrefix,
  queueRun,
  readEventQueue,
  readEventOps,
  readConfig,
  readStatus,
  retireLocalBranch,
  refAt,
  runCheck,
  runDiedInPreamble,
  selectionFor,
  stageWithdrawIntent,
  submit,
  trailer,
  trailers,
  withdraw,
  withdrawIntentDirectory,
  withdrawIntentFile,
  writeQueueIntent,
  writeQueueEvent,
  OverrideRefused,
  parseUntil,
  writeQueueOverride,
} from "../src/index.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import type { CheckedTree, CheckSpec, Git, PauseRecord, QueueRunOptions, QueueRunOutcome } from "../src/index.ts"
import { resolveGitSelection } from "../src/git.ts"
import * as verifying from "../src/verifying.ts"
import {
  appendChangeEvent,
  appendPublishedMerge,
  archiveQueue,
  QUEUE_RUN_WRITER,
  readChangeEvents,
  isArchiveReadbackFailure,
} from "../src/events.ts"
import { eventNoticeOwed } from "../src/event-run.ts"
import { settledBaseCommit } from "../src/settled-base.ts"
import { prepareWorktree, SetupFailed } from "../src/worktree.ts"
import { reviewPublication } from "../src/publication-review.ts"
import { gitSuperBin } from "../../../tests/support/git-super-bin.ts"
import { runYrdProcess } from "../../yrd-cli/src/cli.ts"
import { transientPushRetry } from "../src/transient-push.ts"
import { roundHealthDocument } from "../src/service-health.ts"

/** Rows not yet delivered, read the way the drain reads them. */
const pendingNotifies = (workdir: string) =>
  readPendingNotifies(workdir).filter((row) => row.state === "queued" || row.state === "delivering")

const roots: string[] = []
// The real queue child needs GitSuper even when the worker's PATH is sealed.
const CHANGES = queueRefPrefix("main")
const PAUSE_REF = pauseRef("main")
// A rival writer's stuck record is a whole incident, as every real one is: since
// 25301 the round reads the queue again after its merge, and a reader refuses a
// stuck record that does not carry one.
const RIVAL_STUCK_TRAILERS = [
  ...incidentTrailers({
    code: "yrd-rival-writer",
    subject: "another queue got there first",
    via: "a rival writer in this test",
    evidence: "/dev/null",
    next: "nothing: a test fixture",
  }),
  ["Reason", "crash"],
] as const

/** Intercept the real Gitomic publication seam while retaining its shell backend. */
function beforeGitomicPublish(
  before: (repo: string, updates: readonly RefUpdate[], remote?: string) => Promise<void>,
  beforeFetchRefs?: (
    repo: string,
    refs: string | readonly string[],
    remote: string,
    options?: gitomic.FetchRefsOptions,
  ) => Promise<void>,
  after?: (repo: string, updates: readonly RefUpdate[], remote?: string) => Promise<void>,
  beforeListRefs?: (
    repo: string,
    prefix: string | readonly string[],
    remote?: string,
  ) => Promise<ReadonlyMap<string, string> | undefined>,
  afterFetchRefs?: (
    repo: string,
    refs: string | readonly string[],
    remote: string,
    options: gitomic.FetchRefsOptions | undefined,
    fetched: ReadonlyMap<string, string>,
  ) => Promise<void>,
): ReturnType<typeof vi.spyOn> {
  const createBackend = gitomic.createShellBackend
  return vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
    const backend = createBackend(options)
    const publish = backend.publish
    const fetchRefs = backend.fetchRefs
    const listRefs = backend.listRefs
    if (publish === undefined) throw new Error("Gitomic shell backend has no publish capability")
    if (fetchRefs === undefined) throw new Error("Gitomic shell backend has no fetchRefs capability")
    if (listRefs === undefined) throw new Error("Gitomic shell backend has no listRefs capability")
    return {
      ...backend,
      listRefs: async (repo, prefix, remote) =>
        (await beforeListRefs?.(repo, prefix, remote)) ?? listRefs(repo, prefix, remote),
      fetchRefs: async (repo, refs, remote, fetchOptions) => {
        await beforeFetchRefs?.(repo, refs, remote, fetchOptions)
        const fetched = await fetchRefs(repo, refs, remote, fetchOptions)
        await afterFetchRefs?.(repo, refs, remote, fetchOptions, fetched)
        return fetched
      },
      publish: async (repo, updates, remote) => {
        await before(repo, updates, remote)
        const published = await publish(repo, updates, remote)
        await after?.(repo, updates, remote)
        return published
      },
    }
  })
}

// Every case's world is a real repository set, so the file's cleanup removes hundreds of trees: in parallel, under
// its own bound rather than vitest's 10 s hook default, which the GitHub runner exceeded once #40181 grew the file.
afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
}, 120_000)

type World = Readonly<{
  git: Git
  work: string
  remote: string
  target: string
  workdir: string
  notifyLog: string
  /** The command every notify entry in these cases runs: it appends the record to `notifyLog`. */
  notifier: string
  checkLog: string
  /** Exists once the check has begun, before its sleep: the signal to act while a check is running. */
  startedLog: string
  /** The target's `setup:`, exiting as the case says; it records its own cwd in `checkLog`, beside the check's. */
  setupCommand(exit: number): string
  options(
    check: Readonly<{
      exit?: number
      sleep?: number
      /** A file the check waits for (bounded) after it starts: the case releases it once it has acted mid-check. */
      hold?: string
      timeoutMs?: number
      everywhere?: boolean
      setup?: string
      /** The phases the one check runs in; absent means merge (ruling A1). */
      on?: readonly ("submit" | "merge")[]
    }>,
  ): Promise<QueueRunOptions>
}>

/**
 * A bare remote with `main`, a clone that submits, and a fake check. With
 * `declaredLater`, main carries one commit from before the declaration: the
 * old queue's history, which the E5 reading must never judge.
 */
async function world(
  plan: Readonly<{ declaredLater?: boolean; notifyNames?: readonly string[] }> = {},
): Promise<World> {
  // The workdir must be a real filesystem the runner can lstat; the OS
  // temp dir is fine for a test, the plan's rule about tmpfs is for real runs.
  const root = mkdtempSync(join(tmpdir(), "yrd-core-run-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const workdir = join(root, "queue")
  const notifyLog = join(root, "notify.log")
  const notifier = join(root, "notify.sh")
  const checkLog = join(root, "check.log")
  // Written by the check BEFORE it sleeps, so a case that has to act while a
  // check is running waits on the check's own word instead of a fixed delay.
  const startedLog = join(root, "check-started.log")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, "target.txt"), "base\n")
  if (plan.declaredLater === true) {
    await git(["add", "target.txt"])
    await git(["commit", "--quiet", "-m", "old main, before the declaration"])
  }
  // The target declares the queue, as every real target does: the merged
  // tree's declaration is a built-in check at merge (ruling D2).
  const declaredNotify = (plan.notifyNames ?? ["recorder"])
    .map((name) => `  - ${name}:\n      run: ${JSON.stringify(notifier)}\n`)
    .join("")
  // An EMPTY declaration must still read as a list: `notify:` alone parses as null and the
  // config reader refuses it, so the empty list is written explicitly.
  writeFileSync(join(work, ".yrd.yml"), declaredNotify === "" ? "notify: []\n" : `notify:\n${declaredNotify}`)
  await git(["add", "target.txt", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", plan.declaredLater === true ? "declare the queue" : "base"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  // The check exits FAKE_EXIT only where the change's own file is present, so
  // a failure is the change's; FAKE_EVERYWHERE=1 makes it fail at the target
  // too, which is the inherited case.
  const fakeCheck = join(root, "fake-check.sh")
  writeFileSync(
    fakeCheck,
    [
      "#!/bin/sh",
      `echo "started" >> "${startedLog}"`,
      'i=0; while [ -n "${FAKE_HOLD:-}" ] && [ ! -f "$FAKE_HOLD" ] && [ "$i" -lt 400 ]; do sleep 0.05; i=$((i+1)); done',
      `if [ "$i" -gt 0 ]; then echo "held" >> "${startedLog}"; fi`,
      'sleep "${FAKE_SLEEP:-0}"',
      `echo "check cwd=$(pwd) exit=\${FAKE_EXIT:-0} repo=\${YRD_REPO:-none} candidate=\${YRD_CANDIDATE_SHA:-none} base=\${YRD_BASE_SHA:-none} queue=\${HH_HEAVY_QUEUE_CALLER:-none}" >> "${checkLog}"`,
      'if [ -f one.txt ] || [ "${FAKE_EVERYWHERE:-0}" = 1 ]; then exit "${FAKE_EXIT:-0}"; fi',
      "exit 0",
      "",
    ].join("\n"),
  )
  chmodSync(fakeCheck, 0o755)
  // The setup records the worktree it prepared and exits as the case says.
  // Its environment is built, not passed through, so the exit code travels as
  // an argument on the command the declaration would carry.
  const setupScript = join(root, "setup.sh")
  writeFileSync(
    setupScript,
    [
      "#!/bin/sh",
      `echo "setup cwd=$(pwd) repo=\${YRD_REPO:-none} candidate=\${YRD_CANDIDATE_SHA:-none} base=\${YRD_BASE_SHA:-none} queue=\${HH_HEAVY_QUEUE_CALLER:-none}" >> "${checkLog}"`,
      'exit "${1:-0}"',
      "",
    ].join("\n"),
  )
  chmodSync(setupScript, 0o755)
  writeFileSync(notifier, `#!/bin/sh\ncat >> "${notifyLog}"\n`)
  chmodSync(notifier, 0o755)
  mkdirSync(workdir, { recursive: true })
  return {
    checkLog,
    git,
    notifier,
    notifyLog,
    setupCommand: (exit) => `${setupScript} ${String(exit)}`,
    options: async (check) => ({
      checks: [
        {
          environmentPassthrough: ["FAKE_EXIT", "FAKE_SLEEP", "FAKE_EVERYWHERE", "FAKE_HOLD"],
          name: "verify",
          on: check.on,
          run: fakeCheck,
          timeoutMs: check.timeoutMs,
        },
      ],
      configBlob: "test-config",
      env: {
        ...process.env,
        FAKE_EVERYWHERE: check.everywhere === true ? "1" : "0",
        FAKE_EXIT: String(check.exit ?? 0),
        FAKE_SLEEP: String(check.sleep ?? 0),
        FAKE_HOLD: check.hold ?? "",
        PATH: `${gitSuperBin}:${process.env.PATH ?? ""}`,
      },
      // #41244: the recorder's command is absolute, but these tests assert the notify SETUP and its tree, so the
      // entry declares that it reads the checkout.
      notify: [{ name: "recorder", on: ["merged", "failed", "stuck", "merged-direct"], run: notifier, tree: true }],
      // What the CLI passes for a queue-owned clone (`QueueLocation.owned`).
      // A run against a seat's checkout leaves that tree alone instead, which
      // is the other branch and lives in reference.test.ts.
      populateReference: true,
      repo: work,
      ...(check.setup === undefined ? {} : { setup: check.setup }),
      target: { branch: "main", remote: "origin" },
      targetSha: await remoteTarget({ git }),
      tempRoot: join(workdir, "tmp"),
      workdir,
    }),
    remote,
    startedLog,
    target,
    work,
    workdir,
  }
}

/** Create the event queue from the exact declaration commit it pins. */
async function createWorldEventQueue(w: World, commit = w.target, at = new Date()): Promise<string> {
  const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error(`fixture target ${commit} lost .yrd.yml`)
  return createEventQueue(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", commit, config, at)
}

/** Wait for the check to say it has begun, so a mid-check case never rests on a fixed delay. */
async function checkRunning(w: World): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 25) {
    if (existsSync(w.startedLog)) return
    await new Promise((done) => setTimeout(done, 25))
  }
  throw new Error(`the check never started: ${w.startedLog} was never written`)
}

async function authorCommit(w: World, branch: string, file: string): Promise<string> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  const path = join(w.work, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${file}\n`)
  // The fixture names the exact file it commits; a host-wide ignore rule (for example
  // **/.claude/settings.local.json in ~/.config/git/ignore) must not refuse it (hh 41089).
  await w.git(["add", "--force", file])
  await w.git(["commit", "--quiet", "-m", file])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  return head
}

async function submitCommit(w: World, branch: string, file: string, ctoVerdict?: string): Promise<string> {
  const head = await authorCommit(w, branch, file)
  await submit(w.git, "origin", {
    branch,
    ...(ctoVerdict === undefined ? {} : { ctoVerdict }),
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/1",
  })
  return head
}

/** @failure #40044: a scoped opening reaches target publication without its current exact-head review.
 * @level l3 @consumer Dev queue publication and the author of a protected change.
 */
it.each([
  { case: "exact GO", file: "protected.txt", receipt: true, refusal: undefined, reads: 1, merges: true },
  { case: "equivalent GO", file: "protected.txt", receipt: true, refusal: undefined, reads: 1, merges: true },
  { case: "changed tree", file: "protected.txt", receipt: true, refusal: "different tree", reads: 1, merges: false },
  { case: "NO-GO", file: "protected.txt", receipt: true, refusal: "CTO NO-GO", reads: 1, merges: false },
  {
    case: "stale head",
    file: "protected.txt",
    receipt: true,
    refusal: "stale submitted head",
    reads: 1,
    merges: false,
  },
  { case: "no flag", file: "protected.txt", receipt: false, refusal: "--cto-verdict", reads: 0, merges: false },
  { case: "unrelated path", file: "ordinary.txt", receipt: false, refusal: undefined, reads: 0, merges: true },
])("applies CTO publication review with $case", async (scenario) => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/cto-publication-review"
  const verdict = "b7f390e8-ec3d-44b3-9b2b-36b30da7e4dd"
  const head = await submitCommit(w, branch, scenario.file, scenario.receipt ? verdict : undefined)
  expect((await readStatus(store, "main", branch)).ctoVerdict).toBe(scenario.receipt ? verdict : undefined)
  const journalPath = join(w.workdir, "tribe.db")
  const proveCarrier = scenario.case === "equivalent GO" || scenario.case === "changed tree"
  const treeish = scenario.case === "changed tree" ? w.target : head
  const approvedHead = proveCarrier
    ? (await w.git(["commit-tree", `${treeish}^{tree}`, "-p", w.target, "-m", "original approved carrier"])).trim()
    : head
  const readPublicationVerdict = vi.fn<NonNullable<QueueRunOptions["readPublicationVerdict"]>>(
    async (_id, _head, proveEquivalent) => {
      if (proveCarrier) {
        const proof = await proveEquivalent(approvedHead.slice(0, 12))
        if (proof.kind === "refuse") return proof
        return { kind: "go", journalPath, approvedHead: proof.head }
      }
      return scenario.refusal === undefined
        ? { kind: "go", journalPath, approvedHead }
        : { kind: "refuse", reason: scenario.refusal }
    },
  )
  const outcome = await queueRun({
    ...(await w.options({})),
    checks: [],
    noCheck: scenario.case === "NO-GO",
    notify: undefined,
    publicationReviewPaths: ["protected.txt"],
    readPublicationVerdict,
  })
  expect(readPublicationVerdict).toHaveBeenCalledTimes(scenario.reads)
  // #41679: the fourth argument is plain shas and the git dir, so a host reader in a child proves equivalence itself.
  if (scenario.reads > 0) {
    expect(readPublicationVerdict).toHaveBeenCalledWith(verdict, head, expect.any(Function), {
      gitDir: expect.stringMatching(/\.git$/u),
      submitted: head,
      base: expect.stringMatching(/^[0-9a-f]{40}$/u),
      candidate: expect.stringMatching(/^[0-9a-f]{40}$/u),
    })
  }
  const records = logRecords(outcome)
  const proof = records.findIndex((record) => record.subject === "publication-cto-verdict")
  if (scenario.case === "exact GO" || scenario.case === "equivalent GO") {
    expect(records[proof]).toMatchObject({
      kind: "observation",
      branch,
      head,
      approvedHead,
      verdictId: verdict,
      reason: expect.stringContaining(`verified CTO verdict ${verdict} from ${journalPath}`),
    })
    if (proveCarrier) {
      expect(records[proof]?.reason).toContain(
        `approved ${approvedHead} ≡ submitted ${head} (same files; target, review class and evidence unchanged)`,
      )
    }
    expect(proof).toBeLessThan(records.findIndex((record) => record.kind === "merge"))
  } else {
    expect(proof).toBe(-1)
  }
  if (scenario.merges) {
    expect(outcome).toMatchObject({ exitCode: 0, merged: [branch], failed: [] })
    expect(await remoteTarget(w)).not.toBe(w.target)
  } else {
    expect(outcome).toMatchObject({ exitCode: 1, merged: [], failed: [branch] })
    expect(await remoteTarget(w)).toBe(w.target)
    expect(await readStatus(store, "main", branch)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining(`@gate/yrd-cto-verdict protected.txt`),
    })
    expect((await readStatus(store, "main", branch)).reason).toContain(scenario.refusal)
  }
})

/** @failure 40998: a re-cut whose files are identical asks for a second review.
 * @level l2 @consumer The protected publication decision on the queue's Git objects.
 */
it("carries an approval across a re-cut whose files are identical", async () => {
  const w = await world()
  const content = await authorCommit(w, "task/carrier-content", "protected.txt")
  const otherParent = (await w.git(["commit-tree", `${w.target}^{tree}`, "-p", w.target, "-m", "other parent"])).trim()
  const tree = `${content}^{tree}`
  const head = (await w.git(["commit-tree", tree, "-p", w.target, "-p", otherParent, "-m", "submitted"])).trim()
  const approved = (await w.git(["commit-tree", tree, "-p", otherParent, "-p", w.target, "-m", "approved"])).trim()
  const decision = await reviewPublication(
    w.git,
    {
      publicationReviewPaths: ["protected.txt"],
      readPublicationVerdict: async (_receipt, _head, proveEquivalent) => {
        const proof = await proveEquivalent(approved.slice(0, 12))
        return proof.kind === "refuse" ? proof : { kind: "go", journalPath: "test-journal", approvedHead: proof.head }
      },
    },
    { head, candidate: head, targetParent: w.target, receipt: "verified-test-verdict" },
  )
  expect(decision).toMatchObject({ kind: "go", approvedHead: approved })
})

/** @failure 40998: a carried approval publishes a protected path the approved head's own diff never covered.
 * @level l2 @consumer The protected publication decision on the queue's Git objects.
 */
it("refuses a carry when the candidate would publish a protected path the approval never covered", async () => {
  const w = await world()
  await w.git(["checkout", "--quiet", "-b", "task/carrier-rich", "main"])
  mkdirSync(join(w.work, "secrets"), { recursive: true })
  writeFileSync(join(w.work, "secrets", "key.txt"), "k\n")
  writeFileSync(join(w.work, "protected.txt"), "p\n")
  await w.git(["add", "-A"])
  await w.git(["commit", "--quiet", "-m", "rich"])
  const richTree = (await w.git(["rev-parse", "HEAD^{tree}"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  const head = await authorCommit(w, "task/carrier-content", "protected.txt")
  const approved = (await w.git(["commit-tree", richTree, "-p", w.target, "-m", "approved"])).trim()
  const candidate = (await w.git(["commit-tree", richTree, "-p", w.target, "-m", "candidate"])).trim()
  const decision = await reviewPublication(
    w.git,
    {
      publicationReviewPaths: ["protected.txt", "secrets/**"],
      readPublicationVerdict: async (_receipt, _head, proveEquivalent) => {
        const proof = await proveEquivalent(approved.slice(0, 12))
        return proof.kind === "refuse" ? proof : { kind: "go", journalPath: "test-journal", approvedHead: proof.head }
      },
    },
    { head, candidate, targetParent: w.target, receipt: "verified-test-verdict" },
  )
  expect(decision).toMatchObject({
    kind: "refuse",
    reason: expect.stringMatching(/secrets\/key\.txt.*review class changed/u),
  })
})

/** @failure An ambiguous abbreviated commit name is treated as an approval.
 * @level l2 @consumer The protected publication decision on the queue's Git objects.
 */
it("refuses a carrier whose approved prefix is ambiguous", async () => {
  const w = await world()
  const content = await authorCommit(w, "task/carrier-content", "protected.txt")
  const tree = `${content}^{tree}`
  const head = (await w.git(["commit-tree", tree, "-p", w.target, "-m", "submitted"])).trim()
  const approved = (await w.git(["commit-tree", tree, "-p", w.target, "-m", "approved"])).trim()
  const name = approved.slice(0, 12)
  const git: Git = (args, input) =>
    args.includes(`--disambiguate=${name}`) ? Promise.resolve(`${approved}\n${head}\n`) : w.git(args, input)
  const decision = await reviewPublication(
    git,
    {
      publicationReviewPaths: ["protected.txt"],
      readPublicationVerdict: async (_receipt, _head, proveEquivalent) => {
        const proof = await proveEquivalent(name)
        return proof.kind === "refuse" ? proof : { kind: "go", journalPath: "test-journal", approvedHead: proof.head }
      },
    },
    { head, candidate: head, targetParent: w.target, receipt: "verified-test-verdict" },
  )
  expect(decision).toMatchObject({ kind: "refuse", reason: expect.stringContaining("is ambiguous") })
})

/** @failure Local retirement loses protected work or deletes before remote custody.
 * @level l2 @consumer merge cleanup and explicit post-close issue drop
 * Primitive tests cannot prove their ordering through the shared Yrd policy.
 */
it("local retirement keeps protected tips and preserves custody before removing a branch", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const log = openLog(join(w.workdir, "retirement"))
  const branch = "task/local-retirement"
  await w.git(["branch", branch, w.target])
  let protections = ["held by owner"]
  const input = {
    repo: w.work,
    git: w.git,
    branch,
    tip: w.target,
    actor: "@dev/2",
    issue: "@i/10-yrd/1",
    reason: "merged",
    log,
    protections: async () => protections,
    disposition: { kind: "merged" as const, base: w.target, target: w.target },
  }
  expect(await retireLocalBranch(input)).toMatchObject({ outcome: "kept", reason: expect.stringContaining("held") })
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBe(w.target)
  protections = []
  let protectionReads = 0
  expect(
    await retireLocalBranch({ ...input, protections: async () => (++protectionReads <= 2 ? [] : ["lease acquired"]) }),
  ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("lease acquired") })
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBe(w.target)
  protectionReads = 0
  expect(
    await retireLocalBranch({
      ...input,
      protections: async () => {
        if (++protectionReads > 2) throw new Error("lease authority unreadable under lock")
        return []
      },
    }),
  ).toMatchObject({ outcome: "failed", reason: "lease authority unreadable under lock" })
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBe(w.target)
  const archives = async (): Promise<string> =>
    (await w.git(["for-each-ref", "--format=%(refname)", "refs/archive"])).trim()
  const merged = await retireLocalBranch(input)
  expect(merged.outcome).toBe("removed")
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBeUndefined()
  // 30683: a tip its target holds is removed with no archive ref.
  expect(merged.archiveRef).toBeUndefined()
  expect(await archives()).toBe("")

  // Native release and queue cleanup can observe the same completed retirement.
  expect(await retireLocalBranch({ ...input, actor: "@dev/9" })).toMatchObject({
    outcome: "removed",
    detail: `already retired: ${w.target} holds ${w.target} and the branch is absent; this run deleted no ref`,
  })
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBeUndefined()
  protections = ["held after release"]
  expect(await retireLocalBranch(input)).toMatchObject({
    outcome: "kept",
    reason: expect.stringContaining("held after release"),
  })
  protections = []
  protectionReads = 0
  expect(
    await retireLocalBranch({ ...input, protections: async () => (++protectionReads === 1 ? [] : ["late lease"]) }),
  ).toMatchObject({ outcome: "kept", reason: expect.stringContaining("late lease") })

  const head = await submitCommit(w, branch, "one.txt")
  expect(await retireLocalBranch(input)).toMatchObject({ outcome: "kept", reason: expect.stringContaining("moved") })
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBe(head)
  const unavailableOrigin = await retireLocalBranch({
    ...input,
    tip: head,
    reason: "issue closed",
    disposition: {
      kind: "closed",
      target: w.target,
      queue: "main",
      store: createEventStore(w.work, "missing-origin", gitIn(w.work).selection),
    },
  })
  expect(unavailableOrigin).toMatchObject({ outcome: "failed", reason: expect.stringContaining("missing-origin") })
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBe(head)
  const closed = await retireLocalBranch({
    ...input,
    tip: head,
    reason: "issue closed",
    disposition: {
      kind: "closed",
      target: w.target,
      queue: "main",
      store: createEventStore(w.work, "origin", gitIn(w.work).selection),
    },
  })
  expect(closed.outcome).toBe("removed")
  expect(await refAt(w.git, `refs/heads/${branch}`)).toBeUndefined()
  const origin = gitIn(w.remote)
  // 30683: the event on origin's chain, not an archive ref, keeps the removed tip.
  expect(closed.archiveRef).toBeUndefined()
  expect(closed.event?.ref).toBe(changesRef("main", branch))
  expect(await refAt(origin, closed.event!.ref)).toBe(closed.event?.tip)
  expect((await origin(["rev-list", "--parents", "-n", "1", closed.event!.tip])).trim().split(" ")).toContain(head)
  expect(await refAt(origin, `refs/heads/${branch}`)).toBe(head)
  //30704: the counting/custody rule has one explicit component-discard clause.
  // Its sole decision log records intentional loss, not a keeping event or recovery object.
  const discardBranch = "task/component-discard-count"
  await w.git(["branch", discardBranch, head])
  const discarded = await retireLocalBranch({
    ...input,
    branch: discardBranch,
    tip: head,
    reason: "owner value call: discard",
    disposition: { kind: "discarded", target: w.target, targetRef: "refs/heads/main", uniqueCommits: 1, log },
  })
  expect(discarded).toMatchObject({ outcome: "removed" })
  expect(discarded.event).toBeUndefined()
  expect(discarded.archiveRef).toBeUndefined()
  expect(await refAt(w.git, `refs/heads/${discardBranch}`)).toBeUndefined()
  const discardRows = readRunLog(dirname(log.path), log.id).filter((row) => row.branch === discardBranch)
  expect(discardRows).toEqual([
    expect.objectContaining({
      intent: "local-discard",
      actor: input.actor,
      head,
      reason: "owner value call: discard",
      uniqueCommits: 1,
    }),
    expect.objectContaining({ outcome: "removed", head }),
  ])
  expect(await archives()).toBe("")
  // 29770: the origin side of the same explicit component-discard clause logs kind: "origin-branch-retirement" with intent: "origin-discard".
  const originDiscardRow = log.write({
    kind: "origin-branch-retirement",
    intent: "origin-discard",
    outcome: "decision",
    repo: w.work,
    remote: "origin",
    branch: "task/component-origin-discard-count",
    head,
    actor: input.actor,
    reason: "owner value call: origin discard",
    target: w.target,
    targetRef: "refs/heads/main",
    uniqueCommits: 1,
  })
  expect(originDiscardRow.kind).toBe("origin-branch-retirement")
  expect(originDiscardRow.intent).toBe("origin-discard")
  const mergedBranch = "task/closed-but-merged"
  await w.git(["branch", mergedBranch, w.target])
  const queueStore = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const queueBefore = await refAt(origin, queueRef("main"))
  const localOnly = await retireLocalBranch({
    ...input,
    branch: mergedBranch,
    tip: w.target,
    reason: "issue closed after merge",
    disposition: { kind: "closed", target: w.target, queue: "main", store: queueStore },
  })
  expect(localOnly.outcome).toBe("removed")
  expect(localOnly.archiveRef).toBeUndefined()
  expect(await archives()).not.toContain(mergedBranch)
  expect(await refAt(origin, queueRef("main"))).toBe(queueBefore)
  const rows = readRunLog(dirname(log.path), log.id)
  expect(rows.find((row) => row.kind === "local-branch-retirement" && row.actor === "@dev/9")).toMatchObject({
    outcome: "removed",
    detail: `already retired: ${w.target} holds ${w.target} and the branch is absent; this run deleted no ref`,
  })
  expect(
    rows
      .filter((row) => row.kind === "local-branch-retirement" && row.intent !== "local-discard")
      .map((row) => row.outcome),
  ).toEqual([
    "kept",
    "kept",
    "failed",
    "removed",
    "removed",
    "kept",
    "kept",
    "kept",
    "failed",
    "removed",
    "removed",
    "removed",
  ])
  expect(rows.at(-1)).toMatchObject({
    kind: "local-branch-retirement",
    actor: "@dev/2",
    issue: "@i/10-yrd/1",
    head: w.target,
    branch: mergedBranch,
    reason: "issue closed after merge",
  })

  // #31029: a primitive refusal must survive the caller's receipt and journal boundary.
  const symbolicBranch = "task/local-retirement-symbolic"
  await w.git(["symbolic-ref", `refs/heads/${symbolicBranch}`, "refs/heads/main"])
  const symbolic = await retireLocalBranch({ ...input, branch: symbolicBranch })
  expect(await refAt(w.git, "refs/heads/main")).toBe(w.target)
  expect(symbolic).toMatchObject({ outcome: "failed", reason: expect.stringMatching(/symbolic/iu) })
  expect(symbolic.reason).toContain(symbolicBranch)
  expect((await w.git(["symbolic-ref", `refs/heads/${symbolicBranch}`])).trim()).toBe("refs/heads/main")
  expect(readRunLog(dirname(log.path), log.id).at(-1)).toMatchObject({
    kind: "local-branch-retirement",
    branch: symbolicBranch,
    outcome: "failed",
    reason: symbolic.reason,
  })
})

/** @failure Local retirement removes a branch whose chain stopped keeping its tip, or reports a failed removal as removed (30683).
 * @level l2 @consumer the local-retirement journal reader and cleanup caller
 * The shared chain readback runs last, inside beforeRemove; a mismatch keeps the branch and reports it.
 */
it.each(["chain moved", "branch locked"] as const)(
  "keeps and reports a local branch after custody when %s",
  async (failure) => {
    const w = await world()
    await createWorldEventQueue(w)
    const branch = "task/chain-moved"
    const unmergedTip = await submitCommit(w, branch, "unmerged.txt")
    const chainRef = changesRef("main", branch)
    const log = openLog(join(w.workdir, "retirement-chain-moved"))
    let reads = 0
    if (failure === "branch locked") {
      const lock = (await w.git(["rev-parse", "--git-path", `refs/heads/${branch}.lock`])).trim()
      writeFileSync(join(w.work, lock), "fixture branch lock\n")
    }
    const result = await retireLocalBranch({
      repo: w.work,
      git: w.git,
      branch,
      tip: unmergedTip,
      actor: "@dev/2",
      reason: "issue closed",
      issue: "@i/10-yrd/1",
      log,
      protections: async () => {
        // The third read is beforeRemove's, just ahead of the chain readback.
        if (++reads === 3 && failure === "chain moved") await gitIn(w.remote)(["update-ref", "-d", chainRef])
        return []
      },
      disposition: {
        kind: "closed",
        target: w.target,
        queue: "main",
        store: createEventStore(w.work, "origin", gitIn(w.work).selection),
      },
    })
    if (failure === "chain moved") {
      expect(reads).toBe(3)
      expect(result).toMatchObject({
        outcome: "kept",
        reason: "moved",
        detail: expect.stringContaining(`expected ${chainRef} to hold event`),
      })
    } else {
      expect(result).toMatchObject({ outcome: "failed", reason: expect.stringContaining(".lock") })
      const keptEvent = await refAt(gitIn(w.remote), chainRef)
      expect(keptEvent).toBeDefined()
      expect((await gitIn(w.remote)(["rev-list", "--parents", "-n", "1", keptEvent!])).trim().split(" ")).toContain(
        unmergedTip,
      )
    }
    expect(await refAt(w.git, `refs/heads/${branch}`)).toBe(unmergedTip)
    expect((await w.git(["for-each-ref", "--format=%(refname)", "refs/archive"])).trim()).toBe("")
    expect(readRunLog(dirname(log.path), log.id)).toContainEqual(
      expect.objectContaining({
        kind: "local-branch-retirement",
        outcome: failure === "chain moved" ? "kept" : "failed",
        branch,
        head: unmergedTip,
      }),
    )
  },
)

/** @failure Merge cleanup reports unchanged components or misses changed component branches.
 * @level l2 @consumer local retirement after a merged root change
 * The result must track gitlinks changed by this branch relative to its reviewed base, not every linked child.
 */
it("merged local retirement reports only changed component branches without ownership", async () => {
  const w = await world()
  const child = join(w.workdir, "child")
  const untouched = join(w.workdir, "untouched")
  await w.git(["init", "--quiet", "--initial-branch=main", child])
  const childGit = gitIn(child)
  await childGit(["config", "user.email", "queue@yrd.test"])
  await childGit(["config", "user.name", "yrd"])
  await childGit(["commit", "--allow-empty", "--quiet", "-m", "child"])
  const childTip = (await childGit(["rev-parse", "HEAD"])).trim()
  await childGit(["branch", "task/unknown-owner", childTip])
  await w.git(["init", "--quiet", "--initial-branch=main", untouched])
  const untouchedGit = gitIn(untouched)
  await untouchedGit(["config", "user.email", "queue@yrd.test"])
  await untouchedGit(["config", "user.name", "yrd"])
  await untouchedGit(["commit", "--allow-empty", "--quiet", "-m", "untouched"])
  const untouchedTip = (await untouchedGit(["rev-parse", "HEAD"])).trim()
  await w.git(["config", "-f", ".gitmodules", "submodule.child.path", "child"])
  await w.git(["config", "-f", ".gitmodules", "submodule.child.url", child])
  await w.git(["config", "-f", ".gitmodules", "submodule.untouched.path", "untouched"])
  await w.git(["config", "-f", ".gitmodules", "submodule.untouched.url", untouched])
  await w.git(["add", ".gitmodules"])
  await w.git(["update-index", "--add", "--cacheinfo", `160000,${childTip},child`])
  await w.git(["update-index", "--add", "--cacheinfo", `160000,${untouchedTip},untouched`])
  await w.git(["commit", "--quiet", "-m", "root with components"])
  const base = (await w.git(["rev-parse", "HEAD"])).trim()
  await childGit(["commit", "--allow-empty", "--quiet", "-m", "changed child"])
  const changedTip = (await childGit(["rev-parse", "HEAD"])).trim()
  await w.git(["update-index", "--cacheinfo", `160000,${changedTip},child`])
  await w.git(["commit", "--quiet", "-m", "root moved one component"])
  const tip = (await w.git(["rev-parse", "HEAD"])).trim()
  const branch = "task/merged-root"
  await w.git(["branch", branch, tip])
  const log = openLog(join(w.workdir, "retirement"))
  const result = await retireLocalBranch({
    repo: w.work,
    git: w.git,
    branch,
    tip,
    actor: "@dev/2",
    reason: "merged",
    issue: "@i/10-yrd/1",
    log,
    protections: async () => [],
    disposition: { kind: "merged", base, target: tip },
  })
  expect(result.outcome).toBe("removed")
  expect(await refAt(childGit, "refs/heads/task/unknown-owner")).toBe(childTip)
  const warning = readRunLog(dirname(log.path), log.id).find((row) => row.kind === "warning" && row.branch === branch)
  expect(warning?.reason).toContain("Component branches left unchanged for child")
  expect(warning?.reason).not.toContain("untouched")

  const unchangedBranch = "task/merged-unchanged-root"
  await w.git(["branch", unchangedBranch, tip])
  const unchangedLog = openLog(join(w.workdir, "retirement-unchanged"))
  const unchanged = await retireLocalBranch({
    repo: w.work,
    git: w.git,
    branch: unchangedBranch,
    tip,
    actor: "@dev/2",
    reason: "merged",
    issue: "@i/10-yrd/1",
    log: unchangedLog,
    protections: async () => [],
    disposition: { kind: "merged", base: tip, target: tip },
  })
  expect(unchanged.outcome).toBe("removed")
  expect(readRunLog(dirname(unchangedLog.path), unchangedLog.id).some((row) => row.kind === "warning")).toBe(false)
})

/** @failure A recovered acquisition fault disappears from the round journal when a store loses its runner's observer.
 * @level l3 @consumer queue operator reading the durable round journal
 * Backend retry tests cannot observe either round-owned store's journal wiring.
 * Uses the existing real-remote fixture and existing Gitomic fault boundary; no production test seam.
 */
it.each([CHANGES, "refs/"])("journals one recovered remote read retry for %s", async (refs) => {
  const w = await world()
  await createWorldEventQueue(w)
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }
  const fault = new gitomic.GitTimeout(`git ls-remote origin ${refs}`, 300_000)
  let reads = 0
  using _backend = beforeGitomicPublish(
    async () => {},
    undefined,
    undefined,
    async (_repo, prefix, remote) => {
      if (remote === "origin" && prefix === refs && ++reads === 1) throw fault
      return undefined
    },
  )
  using warning = vi.spyOn(console, "error").mockImplementation(() => {})

  const outcome = await queueRun(options)

  expect(outcome).toMatchObject({ exitCode: 0, merged: [], stuck: [] })
  expect(reads).toBeGreaterThanOrEqual(2)
  expect(warning).toHaveBeenCalledTimes(1)
  const retries = logRecords(outcome).filter((row) => row.kind === "warning" && row.reason === "retried")
  expect(retries).toEqual([
    expect.objectContaining({
      verb: "ls-remote",
      repo: w.work,
      remote: "origin",
      refs,
      attempt: 2,
      attempts: 2,
      cause: fault.message,
    }),
  ])
})

/** @failure An exhausted acquisition read could lose retry provenance or be retried again by the round.
 * @level l3 @consumer queue operator reading acquisition failure and the durable journal
 * Backend-only tests cannot prove that the round refrains from a third read.
 */
it.each([CHANGES, "refs/"])("stops after two exhausted acquisition reads for %s", async (refs) => {
  const w = await world()
  await createWorldEventQueue(w)
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }
  const fault = new gitomic.GitTimeout(`git ls-remote origin ${refs}`, 300_000)
  let reads = 0
  using _backend = beforeGitomicPublish(
    async () => {},
    undefined,
    undefined,
    async (_repo, prefix, remote) => {
      if (remote === "origin" && prefix === refs) {
        reads++
        throw fault
      }
      return undefined
    },
  )
  using warning = vi.spyOn(console, "error").mockImplementation(() => {})

  await expect(queueRun(options)).rejects.toBe(fault)
  expect(reads).toBe(2)
  expect(warning).toHaveBeenCalledTimes(1)
  expect(fault.message).toContain("Retried: 1")
  const logs = readdirSync(join(w.workdir, "logs")).filter((name) => name.endsWith(".jsonl"))
  expect(logs).toHaveLength(1)
  const records = readFileSync(join(w.workdir, "logs", logs[0]!), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(records.filter((row) => row.kind === "warning" && row.reason === "retried")).toEqual([
    expect.objectContaining({ verb: "ls-remote", remote: "origin", refs, attempt: 2, attempts: 2 }),
  ])
})

/** @failure Submit and the queue drift to different composition paths.
 * @level l2 @consumer the submitter and the queue runner
 * Separate behaviour tests cannot prove both entry points invoke one verifier.
 */
it("submit and the queue compose through the same git-only verifier, once per head and target in a round", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  using calls = vi.spyOn(verifying, "verifyCandidate")
  const head = await submitCommit(w, "task/shared-verifier", "one.txt")
  expect(calls).toHaveBeenCalledTimes(1)
  expect(calls.mock.calls[0]?.[0]).toMatchObject({ head, targetHead: w.target })

  const outcome = await queueRun(await w.options({ exit: 0 }))
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/shared-verifier"] })
  // Submit and merge each enter the shared verifier once for this head.
  expect(calls).toHaveBeenCalledTimes(2)
  expect(calls.mock.calls.slice(1).map(([options]) => options.head)).toEqual([head])
  expect(calls.mock.calls[1]?.[0]?.unboundedLocalMain).toBeUndefined()
})

async function remoteTarget(w: Pick<World, "git">): Promise<string> {
  const target = (await w.git(["ls-remote", "--refs", "origin", "refs/heads/main"])).trim().split(/\s+/u)[0]
  if (target === undefined || target === "") throw new Error("origin/main has no declared target")
  return target
}

/**
 * @failure  An event queue could be submitted to but its runner refused every change.
 * @level    l3 — real remote, composition and atomic target/event publication
 * @consumer queue operator and submitter
 */
it("runs a check-free event change through one atomic merge", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/event-run", "one.txt")
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }
  // @failure A full-ref runner fence misses queue namespace moves after the observer's exact-ref change (28615).
  // @level l3 @consumer the queue runner's observer input contract
  const prefixes: string[][] = []
  const createRunner = gitRunners.gitIn
  using _observations = vi.spyOn(gitRunners, "gitIn").mockImplementation((...args) => {
    const selected = createRunner(...args)
    const delegate = ((...call: Parameters<typeof selected>) => selected(...call)) as typeof selected
    const descriptors = Object.getOwnPropertyDescriptors(selected)
    return Object.defineProperties(delegate, {
      ...descriptors,
      observe: {
        ...descriptors.observe,
        value: (input: Parameters<typeof selected.observe>[0]) => {
          prefixes.push([...input.fence.prefixes])
          return selected.observe(input)
        },
      },
    })
  })
  const outcome = await queueRun(options)
  expect(prefixes).toEqual([[`${queueRefPrefix(options.target.branch)}/`]])

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/event-run"] })
  // @failure 24846: the round's own merge -- the one operation that changes main -- runs
  //          git-super outside the git evidence seam, so a reader of the log cannot see it.
  // @level l3
  // @consumer queue operator and every reader of the run log
  // @testonly none
  // The frozen git-super binary is executed directly (27098), so the subcommand is a
  // bare argument and "super" never appears as one: the binary is named by the row's
  // own executable, and the merge is the argument that changes main.
  const gitRows = logRecords(outcome).filter((record) => record.kind === "git")
  const mergeRows = gitRows.filter(
    (record) =>
      Array.isArray(record.args) && record.args.includes("merge") && String(record.executable).includes("git-super"),
  )
  expect(
    mergeRows.map((row) => row.args),
    JSON.stringify(gitRows.map((row) => [row.executable, row.args])),
  ).toHaveLength(1)
  expect(String(mergeRows[0]!.evidence)).toMatch(/\.json$/u)
  // The row names a real artifact, not a dangling path: the evidence file carries the
  // merge invocation that ran, which is the one thing a reader replays from the round.
  const mergeEvidence = JSON.parse(readFileSync(String(mergeRows[0]!.evidence), "utf8")) as Record<string, unknown>
  expect(mergeEvidence.args).toEqual(mergeRows[0]!.args)
  expect(mergeEvidence.cwd).toEqual(expect.any(String))
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: "run-number", number: 1, run: outcome.run })]),
  )
  expect(await lookupRunIndex(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", 1)).toMatchObject({
    kind: "known",
    record: { id: outcome.run },
  })
  // The line as the round read it, before its merge (25669): what the service
  // judges a stall from. Nothing was judged before this round.
  expect(outcome.line).toEqual({
    oldest: { branch: "task/event-run", openedAt: expect.any(String) },
    waiting: 1,
  })
  const state = await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/event-run")
  expect(state).toMatchObject({ status: "merged", commit: head })
  expect(state.landedGitlinks).toEqual([])
  expect(state.candidate).toBe(await remoteTarget(w))
  expect(state.candidate).not.toBe(head)
  expect(await w.git(["rev-parse", `${state.candidate}^1`])).toMatch(new RegExp(w.target))
  // 25685: Gate-E finds the event landing's checked change through these exact legacy trailers.
  const message = await w.git(["show", "-s", "--format=%B", state.candidate!])
  expect(message).toMatch(new RegExp(`^merge task/event-run@${head.slice(0, 12)} into main\\n\\n`))
  expect(message).toContain(`Change: task/event-run@${head}`)
  expect(message).toMatch(/Merged-By: yrd queue main \[q-[^\]]+\]/u)
  expect(message).toContain("Issue: @i/10-yrd/1")
  expect(message).toContain("Submitter: @dev/2")
  expect(await w.git(["ls-remote", "--refs", "origin", "refs/yrd/main/candidates/*"])).toBe("")
  // @failure 26272: a completed round leaves its empty worktree parent behind.
  // The pooled check tree (#28503) is the one directory that stays, by design.
  expect(runParents(w)).toEqual([])
})

/** @failure 26272: cleanup erases a run parent that still holds a file beside its worktree.
 * @level l3 @consumer queue operator and notifier
 */
it("keeps nonempty queue and notify parents after their worktrees close", async () => {
  const w = await world({ notifyNames: ["marker"] })
  await createWorldEventQueue(w)
  await submitCommit(w, "task/parent-content", "one.txt")
  const options = {
    ...(await w.options({ exit: 0, setup: "touch ../keep" })),
    checks: [],
    notify: [{ name: "marker", on: ["merged" as const], run: "touch ../keep", tree: true }],
  }

  const warnings: string[] = []
  const warning = vi.spyOn(console, "warn").mockImplementation((...message: unknown[]) => {
    warnings.push(message.map(String).join(" "))
  })
  const outcome = await queueRun(options).finally(() => warning.mockRestore())

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/parent-content"] })
  await settleMergedNotices(w, options.notify, options.setup)
  const parent = join(w.workdir, "worktrees")
  const names = readdirSync(parent)
  // #28503 moved the check tree into the pool, so the round's OWN parent has no
  // worktree beside it and is correctly removed. #34755 moved the notify tree into
  // the pool too: no per-dispatch notify parent exists any more, and the file its
  // notify wrote beside its worktree stays in the pooled slot, which no cleanup removes.
  expect(names).not.toContain(outcome.run)
  expect(names.filter((name) => name.startsWith("notify-"))).toEqual([])
  const slot = join(parent, "pool", "outside-round")
  expect(readdirSync(slot)).toEqual(expect.arrayContaining(["keep", "notify"]))
  expect(warnings.filter((line) => line.startsWith("yrd: kept non-empty worktree run directory "))).toEqual([])
})

it("leaves an idle event round unnumbered and the next index value at one (26193)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 0, merged: [], failed: [], stuck: [] })
  expect(logRecords(outcome).some((record) => record.kind === "run-number")).toBe(false)
  expect(await lookupRunIndex(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", 1)).toEqual({
    kind: "unknown",
    number: 1,
    knownThrough: 0,
  })
})

/** @failure One malformed change chain ended the service round before healthy changes could merge (25658).
 * @level l3 @consumer queue operator and submitter
 * The projection test cannot witness the service continuing through judgement and publication.
 */
it("merges a healthy event change beside one malformed change chain", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const queueTip = await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/healthy", "healthy.txt")
  const brokenRef = changesRef("main", "task/broken")
  await (
    await openEvents({ ...store, ref: brokenRef })
  ).append([changeInput("failed", { queueTip, at: new Date(), reason: "missing opening" })], { expect: null })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/healthy"] })
  expect(await readStatus(store, "main", "task/healthy")).toMatchObject({ status: "merged", commit: head })
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "observation",
        subject: "invalid-change-chain",
        branch: "task/broken",
        ref: brokenRef,
      }),
    ]),
  )
})

/** @failure A verifier refusal before checks omitted the branch's failures count, so the strict notify entry refused the record and the submitter heard nothing.
 * @level l3 @consumer event queue submitter (@i/10-yrd/25815)
 */
it("notifies the submitter when an event change fails before any check", async () => {
  const w = await world({ notifyNames: ["submitter"] })
  await createWorldEventQueue(w)
  await w.git(["checkout", "--quiet", "-b", "task/precheck-refused", "main"])
  writeFileSync(join(w.work, "target.txt"), "change side\n")
  await w.git(["commit", "--quiet", "-am", "change the target line"])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch: "task/precheck-refused",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/25815",
  })
  writeFileSync(join(w.work, "target.txt"), "main side\n")
  await w.git(["commit", "--quiet", "-am", "move the target before queue verification"])
  await w.git(["push", "--quiet", "origin", "main"])

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    notify: [{ name: "submitter", on: ["failed"], run: w.notifier }],
  })

  expect(outcome.failed).toEqual(["task/precheck-refused"])
  expect(existsSync(w.checkLog)).toBe(false)
  expect(messages(w)).toMatchObject([{ record: "failed", submitter: "@dev/2", failures: 1 }])
  const status = await readStatus(
    createEventStore(w.work, "origin", gitIn(w.work).selection),
    "main",
    "task/precheck-refused",
  )
  expect(status.status).toBe("failed")
  expect(Object.values(status.notices ?? {})).toMatchObject([{ result: "delivered" }])
})

/** @failure A second failed ending from the same branch HEAD could be hidden by the notifier's stable message id.
 * @level l3 @consumer event queue submitter (#25041)
 */
it("sends two failed endings when the same head is resubmitted", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/same-head-failed", "one.txt")
  const failing = await w.options({ exit: 1, on: ["submit"] })

  expect((await queueRun(failing)).failed).toEqual(["task/same-head-failed"])
  const submitted = await submit(w.git, "origin", {
    branch: "task/same-head-failed",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/25041",
  })
  expect(submitted).toMatchObject({ head, retry: false })
  expect((await queueRun(failing)).failed).toEqual(["task/same-head-failed"])

  expect(messages(w)).toMatchObject([
    { record: "failed", change: `task/same-head-failed@${head}`, failures: 1 },
    { record: "failed", change: `task/same-head-failed@${head}`, failures: 2 },
  ])
  expect(messages(w).map((message) => message.endingId)).toEqual([expect.any(String), expect.any(String)])
  expect(messages(w)[0]?.endingId).not.toBe(messages(w)[1]?.endingId)
  expect(messages(w)[0]?.priorReason).toBeUndefined()
  expect(messages(w)[1]?.priorReason).toBe(messages(w)[0]?.reason)
  expect(messages(w)[1]?.priorReason).toBeDefined()
  // 24735 row 5: the failing check's identity travels beside the reason, and a
  // branch failing the same check the same way carries the earlier one.
  expect(messages(w)[0]?.detail).toBe("verify exit=1 result=fail")
  expect(messages(w)[0]?.priorDetail).toBeUndefined()
  expect(messages(w)[1]?.detail).toBe("verify exit=1 result=fail")
  expect(messages(w)[1]?.priorDetail).toBe(messages(w)[0]?.detail)
})

/** @failure 25041: a second stuck event for the same branch@head reused the first notice identity.
 * @level l3 @consumer queue operator and notified recipient
 */
it("gives distinct IDs to stuck, drop, resubmit, stuck at one head", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/repeated-stuck", "one.txt")
  const first = await queueRun(await w.options({ exit: 2, on: ["submit"] }))
  expect(first.stuck).toEqual(["task/repeated-stuck"])
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await drop(store, { queue: "main", branch: "task/repeated-stuck", by: "@chief" })
  const resubmitted = await submit(w.git, "origin", {
    branch: "task/repeated-stuck",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/25041",
  })
  expect(resubmitted).toMatchObject({ head, retry: false })
  const second = await queueRun(await w.options({ exit: 2, on: ["submit"] }))
  expect(second.stuck).toEqual(["task/repeated-stuck"])
  const sent = messages(w)
  expect(sent).toMatchObject([
    { record: "stuck", change: `task/repeated-stuck@${head}` },
    { record: "stuck", change: `task/repeated-stuck@${head}` },
  ])
  expect(sent[0]?.endingId).toEqual(expect.any(String))
  expect(sent[1]?.endingId).toEqual(expect.any(String))
  expect(sent[0]?.endingId).not.toBe(sent[1]?.endingId)
})

/** @failure 25041 A7: skipping the runner's override clock leaves an expired check held off without a notice.
 * @level l3 @consumer event queue operator and merge runner
 */
it("expires an event override on the round's clock and tells its operator", async () => {
  const w = await world({ notifyNames: ["pager"] })
  await createWorldEventQueue(w)
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await submitCommit(w, "task/override-clock", "clock.txt")
  const now = Date.now()
  await writeQueueOverride(
    store,
    "main",
    {
      kind: "off",
      check: "verify",
      until: new Date(now + 3_600_000),
      reason: "window",
      actor: { by: "@chief", verified: true },
    },
    ["verify"],
    new Date(now),
  )
  const paged = join(w.workdir, "override-clock.jsonl")
  const outcome = await queueRun({
    ...(await w.options({ exit: 0, on: ["submit", "merge"] })),
    now: () => now + 2 * 3_600_000,
    notify: [{ name: "pager", on: ["override"], run: `cat >> ${paged}` }],
  })
  expect(outcome.merged).toEqual(["task/override-clock"])
  expect((await readEventOps(store, w.git, "main", await remoteTarget(w))).overrides.entries).toMatchObject([
    { check: "verify", state: "expired" },
  ])
  expect(existsSync(paged)).toBe(true)
  expect(JSON.parse(readFileSync(paged, "utf8")) as Record<string, unknown>).toMatchObject({
    action: "expired",
    check: "verify",
    owner: "@chief",
  })
  expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toHaveLength(2)
})

/** @failure A post-cutover merge could move main while its queue ops lease remained a client-only no-op.
 * @level l3 @consumer merge runner and queue operator
 */
it("publishes a named merge-fenced queue event with the target and merged change", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const cutover = (await readEventQueue(store, "main")).tip
  const head = await submitCommit(w, "task/ops-fence", "fenced.txt")
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/ops-fence"] })
  const change = await readStatus(store, "main", "task/ops-fence")
  const queue = await readEventQueue(store, "main")
  expect(queue.tip).not.toBe(cutover)
  expect(queue.ops).toEqual({ overrides: [] })
  const events = await (await openEvents({ ...store, ref: queueRef("main") })).events()
  const fence = events.at(-1)
  expect(fence?.type).toBe("merge-fenced")
  expect(fence?.props).toEqual(
    expect.arrayContaining([
      ["For", change.ending?.id],
      ["Branch", "task/ops-fence"],
      ["Commit", change.candidate],
    ]),
  )
  expect(change.commit).toBe(head)
})

/** @failure An event merge ran a check whose active override held it off, or ignored the later clear.
 * @level l3 @consumer queue operator and merge runner
 */
it("applies an event override to merge checks and runs the check after clear", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await submitCommit(w, "task/override-off", "off.txt")
  await writeQueueOverride(
    store,
    "main",
    {
      kind: "off",
      check: "verify",
      until: new Date(Date.now() + 3_600_000),
      reason: "repair",
      actor: { by: "operator", verified: true },
    },
    ["verify"],
    new Date(),
  )
  const off = await queueRun(await w.options({ exit: 0, on: ["merge"] }))
  expect(off).toMatchObject({ exitCode: 0, merged: ["task/override-off"] })
  expect((await readStatus(store, "main", "task/override-off")).reason).toContain("verify (merge override)")
  expect(existsSync(w.checkLog) ? readFileSync(w.checkLog, "utf8").trim() : "").toBe("")
  await writeQueueOverride(
    store,
    "main",
    { kind: "clear", check: "verify", reason: "fixed", actor: { by: "operator", verified: true } },
    ["verify"],
    new Date(),
  )
  await submitCommit(w, "task/override-on", "on.txt")
  const on = await queueRun(await w.options({ exit: 0, on: ["merge"] }))
  expect(on).toMatchObject({ exitCode: 0, merged: ["task/override-on"] })
  expect(readFileSync(w.checkLog, "utf8")).toContain("check cwd=")
})

/**
 * @failure A round's remote calls were unknown: the journal named only yrd's own Git, never Gitomic's reads or
 *          git-super's children, and no row counted them (25570 row 3).
 * @level    l3 — a real round through every runner, counted from git's own trace2 log
 * @consumer the operator reading a round's GitHub login cost
 */
it("publishes after caller cleanup throws without changing the completed run into a run failure", async () => {
  // AC1 / CTO 46c4b175: the existing remote-call test sees only core disposal,
  // never a caller's later journal append or cleanup error.
  const w = await world()
  await createWorldEventQueue(w)
  const cause = new Error("caller cleanup failed after judging")
  let completed: { log: string; exitCode: number } | undefined
  await expect(
    queueRun({
      ...(await w.options({ exit: 0 })),
      checks: [],
      notify: undefined,
      afterRun: async (outcome) => {
        completed = outcome
        const rows = readFileSync(outcome.log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
        expect(rows.at(-1)).toMatchObject({ kind: "remote-calls" })
        appendFileSync(
          outcome.log,
          `${JSON.stringify({ kind: "observation", run: outcome.run, at: new Date().toISOString(), subject: "caller-cleanup-tail" })}\n`,
        )
        throw cause
      },
    }),
  ).rejects.toMatchObject({ name: "QueueRunAfterRunFailed", cause, outcome: { exitCode: 0 } })
  if (completed === undefined) throw new Error("completed round never reached caller cleanup")
  const projection = JSON.parse(readFileSync(completed.log.replace(/\.jsonl$/u, ".projection.json"), "utf8")) as {
    runnerRecords: readonly { kind: string; subject?: string }[]
  }
  expect(projection.runnerRecords.at(-1)).toMatchObject({ kind: "observation", subject: "caller-cleanup-tail" })
  expect(
    projection.runnerRecords.filter((row) => row.kind === "warning" && row.subject === "journal-projection"),
  ).toEqual([])
})

// AC1: disposable publication failure must preserve the completed queue outcome.
// Caller-cleanup and reader-fault tests never fail the writer's atomic rename.
it("keeps a merged outcome and names raw fallback when projection publication fails", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/projection-fault", "projection-fault.txt")
  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: undefined,
    afterRun: async (completed) => {
      mkdirSync(completed.log.replace(/\.jsonl$/u, ".projection.json"))
    },
  })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/projection-fault"] })
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({
      kind: "warning",
      subject: "journal-projection",
      reason: expect.stringContaining("rename"),
    }),
  )
  const journals = readJournals(dirname(outcome.log))
  expect([...journals.runs.values()].flat()).toContainEqual(
    expect.objectContaining({ branch: "task/projection-fault", decision: "merged" }),
  )
  expect(journals.fallbacks).toMatchObject({
    count: 1,
    reasons: [{ reason: "unreadable", count: 1, example: expect.stringContaining(".projection.json") }],
  })
})

it("closes the round's journal with every remote call it made, counted from git's trace2 log", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/event-counted", "counted.txt")
  const before = process.env.GIT_TRACE2_EVENT

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/event-counted"] })
  expect(process.env.GIT_TRACE2_EVENT).toBe(before)
  const journal = readdirSync(join(w.workdir, "logs")).find((name) => name.endsWith(".jsonl"))
  if (journal === undefined) throw new Error("queue run left no journal")
  const rows = readFileSync(join(w.workdir, "logs", journal), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  // Every round journals its waiting count (25669): the number the stall threshold is tuned from.
  expect(rows.filter((row) => row.kind === "observation" && row.subject === "line")).toEqual([
    expect.objectContaining({ oldestBranch: "task/event-counted", waiting: 1 }),
  ])
  const counted = rows.at(-1)
  // 29697 row 1: the round attributes its remote calls to a caller. `unattributed` is a measurement gap, not a
  // bucket: what is left unnamed is what no call site named, and the bar is its SHARE, never the absence of the
  // key (@cto R2) — a layer name would satisfy an absence check by construction and could never be cut.
  const seamKeys = Object.keys(counted ?? {}).filter((key) => key.startsWith("seam."))
  const unattributedMs = Number(counted?.["seam.unattributed.remote_ms"] ?? 0)
  expect(unattributedMs, JSON.stringify(seamKeys)).toBeLessThan(Number(counted?.remote_ms) * 0.05)
  expect(seamKeys).toContain("seam.merge.push")
  expect(Number(counted?.["seam.merge.remote_ms"])).toBeGreaterThan(0)
  expect(counted).toMatchObject({
    kind: "remote-calls",
    unreadable: 0,
    refresh_boundary: "GIT_SUPER_PHASE=refresh on component-main fetch",
    refresh_calls: expect.any(Array),
    beyond_refresh_calls: expect.any(Array),
    // 34390: a real round's own children carry the capture chain, so its limit is decided, never left unproven
    // by a marker that only the tests set. The verdict is a measurement: within-limit and over-limit both pass.
    capture_boundary: "YRD_REMOTE_CAPTURE chain on the trace2 capture",
    capture_unknown_ssh_children: 0,
    excluded_calls: [],
  })
  expect(["within-limit", "over-limit"]).toContain(counted?.beyond_refresh_verdict)
  // Reconciled: the ownership arms add up to the raw total this round observed, whatever that total is.
  expect(
    Number(counted?.capture_owned_ssh_children) +
      Number(counted?.capture_foreign_ssh_children) +
      Number(counted?.capture_unknown_ssh_children),
  ).toBe(counted?.ssh_children)
  // The merge fetched and published: both are real remote calls, and every git process wrote its log.
  expect(counted?.fetch).toEqual(expect.any(Number))
  expect(counted?.push).toEqual(expect.any(Number))
  expect(Number(counted?.processes)).toBeGreaterThan(Number(counted?.fetch) + Number(counted?.push))
  // The trace2 log is removed once counted: the row is the evidence, and a kept log grew the workdir every round.
  expect(existsSync(join(w.workdir, "logs", journal.replace(/\.jsonl$/u, ""), "trace2"))).toBe(false)
})

/**
 * An unrelated process beside an operation, as post-merge housekeeping runs beside a round in the service: each read
 * is spawned with no environment option, so it inherits this process's process.env as it is at that moment, and
 * makes one real SSH ls-remote through a stand-in ssh from a repository of its own, until stopped (25626).
 */
function besideTheOperation(root: string, remote: string) {
  const ssh = join(root, "beside-ssh")
  writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n')
  chmodSync(ssh, 0o755)
  const elsewhere = join(root, "housekeeping")
  mkdirSync(elsewhere)
  spawnSync("git", ["init", "--quiet", elsewhere])
  const script = `GIT_SSH_COMMAND='${ssh}' git ls-remote 'ssh://calls.invalid${remote}' refs/heads/main >/dev/null`
  let stopped = false
  let reads = 0
  let sawCapture = false
  const loop = (async () => {
    while (!stopped) {
      if (process.env.GIT_TRACE2_EVENT !== undefined || process.env.YRD_REMOTE_CAPTURE !== undefined) sawCapture = true
      await new Promise<void>((done, fail) => {
        const child = spawn("sh", ["-c", script], { cwd: elsewhere, stdio: "ignore" })
        child.once("error", fail)
        child.once("exit", (code) => (code === 0 ? done() : fail(new Error(`unrelated read exited ${String(code)}`))))
      })
      reads++
    }
  })()
  return {
    async stop(): Promise<Readonly<{ reads: number; sawCapture: boolean }>> {
      stopped = true
      await loop
      return { reads, sawCapture }
    },
  }
}

/**
 * @failure 25626: the round's capture was written into the service's process.env, so housekeeping spawned beside a
 *          round from that process.env was counted as the round's own SSH work (78 owned beyond-refresh children
 *          against fifteen). The round now carries its capture in its own environment, given or not.
 * @level   l3 (a real queue round, real git and git-super, beside a real inherited-env SSH child)
 * @consumer the round's remote-calls journal row and its beyond_refresh_verdict
 * @testonly none
 */
it.each(["omitted", "provided"] as const)(
  "counts the round's own git and never an inherited-env process beside it, environment %s (25626)",
  async (given) => {
    const w = await world()
    await createWorldEventQueue(w)
    const branch = `task/own-capture-${given}`
    await submitCommit(w, branch, `own-capture-${given}.txt`)
    const { env: worldEnv, ...options } = await w.options({ exit: 0 })
    if (worldEnv === undefined) throw new Error("the world names the round's environment")
    const callerEnv = { ...worldEnv, YRD_CALLER_OWN: "kept" }
    const callerSnapshot = { ...callerEnv }
    // Omitted: the round runs on this process's environment, which carries what the world's would.
    if (given === "omitted") vi.stubEnv("PATH", worldEnv.PATH)
    const before = { trace: process.env.GIT_TRACE2_EVENT, capture: process.env.YRD_REMOTE_CAPTURE }
    const beside = besideTheOperation(dirname(w.workdir), w.remote)
    let outcome: QueueRunOutcome
    let unrelated: Awaited<ReturnType<typeof beside.stop>>
    try {
      outcome = await queueRun({
        ...options,
        ...(given === "provided" ? { env: callerEnv } : {}),
        checks: [],
        notify: undefined,
      })
    } finally {
      unrelated = await beside.stop()
      vi.unstubAllEnvs()
    }
    expect(outcome).toMatchObject({ exitCode: 0, merged: [branch] })
    // Nothing process-wide: the inherited-env reads never saw a capture, and the caller's own env is untouched.
    expect(unrelated.reads).toBeGreaterThan(0)
    expect(unrelated.sawCapture).toBe(false)
    expect({ trace: process.env.GIT_TRACE2_EVENT, capture: process.env.YRD_REMOTE_CAPTURE }).toEqual(before)
    expect(callerEnv).toEqual(callerSnapshot)
    const counted = logRecords(outcome).at(-1)
    // The round's own git, Gitomic and git-super children all wrote the log: a fetch, a push, and more processes.
    expect(counted).toMatchObject({ kind: "remote-calls", unreadable: 0, excluded_calls: [] })
    expect(counted?.fetch).toEqual(expect.any(Number))
    expect(counted?.push).toEqual(expect.any(Number))
    expect(Number(counted?.processes)).toBeGreaterThan(Number(counted?.fetch) + Number(counted?.push))
    expect(Object.keys(counted ?? {})).toContain("seam.merge.push")
    // The round's own remote is local, so every SSH child in its log would be the unrelated one: there are none.
    expect(counted?.ssh_children).toBe(0)
    expect(counted?.beyond_refresh_calls).toEqual([])
    expect(counted?.beyond_refresh_verdict).toBe("within-limit")
  },
  60_000,
)

/** @failure A deleted event branch stayed queued forever and blocked every change behind it.
 * @level l3 @consumer queue operator and submitter
 */
it("ends a deleted event branch with its last commit kept, then continues the line", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const deleted = await submitCommit(w, "task/deleted-event", "deleted.txt")
  await submitCommit(w, "task/after-deleted", "after.txt")
  const standing = await readStatus(store, "main", "task/deleted-event")
  if (standing.tip === undefined) throw new Error("submitted event has no tip")
  await appendChangeEvent(store, "main", "task/deleted-event", standing.tip, {
    type: "stuck",
    at: new Date(),
    reason: "branch owner must act",
  })
  await w.git(["push", "--quiet", "origin", ":refs/heads/task/deleted-event"])

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["cancelled"], run: w.notifier }],
    now: () => Date.now() + 75_001,
  })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/after-deleted"], stuck: [] })
  const state = await readStatus(store, "main", "task/deleted-event")
  expect(state).toMatchObject({ status: "cancelled", commit: deleted, reason: "deleted" })
  const ending = (await (await openEvents({ ...store, ref: changesRef("main", "task/deleted-event") })).events()).find(
    (event) => event.id === state.ending?.id,
  )
  expect(ending).toMatchObject({ type: "cancelled", links: [deleted] })
  expect(state.notices?.[`${state.ending?.id}:recorder`]).toMatchObject({ result: "delivered" })
  expect(readFileSync(w.notifyLog, "utf8")).toContain('"record":"cancelled"')
  expect(messages(w)[0]?.endingId).toEqual(expect.any(String))
  expect(await w.git(["ls-remote", "--refs", "origin", "refs/heads/task/deleted-event"])).toBe("")
})

/** @failure A dropped or withdrawn change is relabelled and notified as merged when another branch lands its commit.
 * @level l3 @consumer submitter
 */
it("keeps explicit cancellations terminal and silent when another branch lands the same commit", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/dropped-event", "dropped.txt")
  await drop(store, { queue: "main", branch: "task/dropped-event", by: "operator" })

  await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["cancelled"], run: w.notifier }],
  })
  expect(await readStatus(store, "main", "task/dropped-event")).toMatchObject({
    status: "cancelled",
    reason: "dropped",
  })
  expect(existsSync(w.notifyLog)).toBe(false)

  // #31910: local-only retirement must retain its opened+cancelled custody, even when the
  // same source later lands through a different change. No submit is made for this peer branch.
  const peer = "peer/local-drop"
  await w.git(["branch", peer, head])
  const log = openLog(join(w.workdir, "local-drop"))
  try {
    const retired = await retireLocalBranch({
      repo: w.work,
      git: w.git,
      branch: peer,
      tip: head,
      actor: "@dropper",
      reason: "scratch copy no longer needed",
      log,
      protections: async () => [],
      disposition: { kind: "closed", store, queue: "main", target: w.target },
    })
    expect(retired, JSON.stringify(retired)).toMatchObject({ outcome: "removed" })
  } finally {
    log.finish()
  }
  expect(await refAt(w.git, `refs/heads/${peer}`)).toBeUndefined()
  expect(await refAt(gitIn(w.remote), `refs/heads/${peer}`)).toBeUndefined()
  expect(await readStatus(store, "main", peer)).toMatchObject({
    status: "cancelled",
    reason: "dropped",
    submitter: "@dropper",
    commit: head,
  })

  const withdrawn = "task/withdrawn-event"
  await w.git(["branch", withdrawn, head])
  await submit(w.git, "origin", {
    branch: withdrawn,
    submitter: "@withdrawer",
    target: { branch: "main", remote: "origin" },
  })
  await withdraw(w.git, "origin", {
    branch: withdrawn,
    by: "@withdrawer",
    target: { branch: "main", remote: "origin" },
  })
  const cancelled = ["task/dropped-event", peer, withdrawn]
  const endings = new Map(
    await Promise.all(
      cancelled.map(async (branch) => {
        const state = await readStatus(store, "main", branch)
        expect(state.status).toBe("cancelled")
        expect(state.ending?.id).toEqual(expect.any(String))
        return [branch, state.ending!.id] as const
      }),
    ),
  )

  // Deliver the exact same source through a legitimately submitted change, then observe the
  // new target in another round. Containment cannot turn an earlier cancellation into delivery.
  const delivery = "task/actual-delivery"
  await w.git(["branch", delivery, head])
  await submit(w.git, "origin", {
    branch: delivery,
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
  })
  const options = { ...(await w.options({ exit: 0 })), checks: [] }
  expect((await queueRun(options)).merged).toEqual([delivery])
  const observed = await queueRun({ ...options, targetSha: await remoteTarget(w) })
  expect.soft(observed).toMatchObject({ exitCode: 0, merged: [] })
  await settleMergedNotices(w)
  for (const branch of cancelled) {
    const state = await readStatus(store, "main", branch)
    expect.soft(state, branch).toMatchObject({
      status: "cancelled",
      reason: branch === withdrawn ? "withdrawn" : "dropped",
      commit: head,
      ending: { id: endings.get(branch) },
    })
    const events = await (await openEvents({ ...store, ref: changesRef("main", branch) })).events()
    expect
      .soft(
        events.filter((event) => event.type === "merged"),
        branch,
      )
      .toEqual([])
  }
  const cancelledNames = cancelled.map((branch) => changeName({ branch, head }))
  expect
    .soft(messages(w).filter((message) => message.record === "merged" && cancelledNames.includes(message.change!)))
    .toEqual([])
  expect(
    messages(w).filter(
      (message) => message.record === "merged" && message.change === changeName({ branch: delivery, head }),
    ),
  ).toEqual([expect.objectContaining({ submitter: "@dev/2" })])
})

/** @failure A just-opened branch could be absent from remote reads during propagation.
 * @level l3 @consumer event queue submitter
 */
it("skips a just-opened event branch absent from the remote during its grace window", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/grace", "grace.txt")
  await w.git(["push", "--quiet", "origin", ":refs/heads/task/grace"])

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 0, merged: [] })
  expect(await readStatus(store, "main", "task/grace")).toMatchObject({ status: "queued", commit: head })
  const journal = readdirSync(join(w.workdir, "logs")).find((name) => name.endsWith(".jsonl"))
  if (journal === undefined) throw new Error("queue run left no journal")
  const rows = readFileSync(join(w.workdir, "logs", journal), "utf8")
  expect(rows).toContain('"subject":"branch-list-omissions","count":1,"branches":["task/grace"]')
  expect(rows).toContain('"answer":"absent"')
  expect(rows).toContain('"protected":true')
})

/** @failure An incomplete branch listing cancelled a live event change as deleted.
 * @level l3 @consumer event queue submitter
 * The deletion case above proves the remote's exact absence still ends a change.
 */
it("keeps a live event change when its ref is omitted from the broad listing", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/live-event", "live.txt")
  const wrapper = join(w.workdir, "git-omit-broad-head.sh")
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      'case " $* " in',
      '  *"ls-remote"*"refs/heads/*"*)',
      '    output=$(git "$@") || exit $?',
      '    printf "%s\\n" "$output" | sed "/refs\\/heads\\/task\\/live-event$/d"',
      "    exit 0;;",
      "esac",
      'exec git "$@"',
      "",
    ].join("\n"),
  )
  chmodSync(wrapper, 0o755)
  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: undefined,
    selection: { ...selectionFor(w.git), executable: wrapper },
  })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/live-event"] })
  expect(await readStatus(store, "main", "task/live-event")).toMatchObject({ status: "merged", commit: head })
})

/** @failure A failed exact remote read was mistaken for proof that a branch was deleted.
 * @level l3 @consumer event queue submitter
 */
it.each([false, true])("leaves an unconfirmed change open with a ready batch prefix: %s", async (batch) => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const earlier = "task/confirmed-first"
  if (batch) await submitCommit(w, earlier, "first.txt")
  const head = await submitCommit(w, "task/unconfirmed", "unconfirmed.txt")
  const wrapper = join(w.workdir, "git-fail-exact-head.sh")
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      'case " $* " in',
      // The round's one opening listing (queue-30s phase 0(g)) omits the branch; the exact probe below fails.
      '  *"ls-remote"*"refs/*"*)',
      '    output=$(git "$@") || exit $?',
      '    printf "%s\\n" "$output" | sed "/refs\\/heads\\/task\\/unconfirmed$/d"',
      "    exit 0;;",
      '  *"ls-remote"*"refs/heads/task/unconfirmed"*) exit 42;;',
      "esac",
      'exec git "$@"',
      "",
    ].join("\n"),
  )
  chmodSync(wrapper, 0o755)
  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: undefined,
    ...(batch ? { train: 4 } : {}),
    selection: { ...selectionFor(w.git), executable: wrapper },
  })
  expect(outcome).toMatchObject({ exitCode: 0, merged: batch ? [earlier] : [] })
  expect(await readStatus(store, "main", "task/unconfirmed")).toMatchObject({ status: "queued", commit: head })
  const journal = readdirSync(join(w.workdir, "logs")).find((name) => name.endsWith(".jsonl"))
  if (journal === undefined) throw new Error("queue run left no journal")
  expect(readFileSync(join(w.workdir, "logs", journal), "utf8")).toContain("branch-list-omission")
  expect(readFileSync(join(w.workdir, "logs", journal), "utf8")).toContain('"answer":"error"')
})

/** @failure A run treated an already-stuck event change as absent and advanced the line.
 * @level l3 @consumer queue operator
 */
it("stops an event queue at a stuck change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/a", "one.txt")
  await submitCommit(w, "task/b", "two.txt")
  await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "earlier repair", at: new Date() })
  await writeQueueEvent(store, "main", {
    type: "resumed",
    by: "operator",
    reason: "earlier repair done",
    at: new Date(),
  })
  const first = await readStatus(store, "main", "task/a")
  if (first.tip === undefined) throw new Error("submitted event has no tip")
  await appendChangeEvent(store, "main", "task/a", first.tip, {
    type: "stuck",
    at: new Date(),
    reason: "repair needed",
  })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/a"], merged: [] })
  // 29697 row 4: the round's own stuck `paused` write names its caller, never `unattributed` (@cto c6505435).
  expect(seamKeysNamed(outcome)).toContain("seam.stuckPausedWrite.ls-remote")
  expect(await remoteTarget(w)).toBe(w.target)
  expect((await readStatus(store, "main", "task/b")).status).toBe("queued")
})

/** @failure A `revert-guard: refuse` compose whose proof was bounded-only merged anyway: the caller
 *           nested the named stick inside the admission-warning branch, and a bounded search warns
 *           nobody (#28000), so the refusal the setting promises was skipped and the change landed.
 * @level l3 @consumer the queue operator who set revert-guard: refuse
 */
it("refuses a bounded-only revert-guard proof under refuse instead of merging it", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  // The candidate carries the refusal in its own config, as a real refused change does.
  await w.git(["checkout", "--quiet", "-b", "task/refuse", "main"])
  writeFileSync(join(w.work, "one.txt"), "one.txt\n")
  writeFileSync(join(w.work, ".yrd.yml"), `${readFileSync(join(w.work, ".yrd.yml"), "utf8")}revert-guard: refuse\n`)
  await w.git(["add", "one.txt", ".yrd.yml"])
  await w.git(["commit", "--quiet", "-m", "one.txt under refuse"])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch: "task/refuse",
    issue: "@i/10-yrd/1",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
  })

  const verify = verifying.verifyCandidate
  // Exactly the report #28000 makes silent: the guard RAN, reached its declared window, found
  // nothing. `observe` says nothing here; `refuse` must still stop, because the window can hide a
  // revert — the same window-cap regression the policy unit row drives.
  using _bounded = vi.spyOn(verifying, "verifyCandidate").mockImplementation(async (options) => {
    const outcome = await verify(options)
    if (outcome.state !== "verified") return outcome
    return {
      ...outcome,
      verifying: {
        ...outcome.verifying,
        reverted: {
          base: { base: w.target, state: "single" },
          count: 0,
          coverage: "incomplete",
          gaps: [{ depth: 0, kind: "bounded", path: ".", reason: "target history window W=50 exhausted" }],
          paths: [],
          swallowed: [],
        },
      },
    }
  })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 2, merged: [], stuck: ["task/refuse"] })
  expect(await remoteTarget(w)).toBe(w.target)
  expect((await readStatus(store, "main", "task/refuse")).status).toBe("stuck")
  const stuck = logRecords(outcome).find((row) => row.code === "yrd-revert-guard-refused")
  expect(stuck, "the named stick must be yrd-revert-guard-refused").toBeDefined()
  expect(String(stuck?.reason ?? ""), "the stick must name the bound it refused on").toContain("window")
  await w.git(["fetch", "--quiet", "origin", "main"])
  const onTarget = spawnSync("git", ["merge-base", "--is-ancestor", head, "origin/main"], { cwd: w.work })
  expect(onTarget.status, "the refused change must never reach the target").toBe(1)
})

/** @failure A resumed event queue still refused its stuck head, so the operator could not restart the line.
 * @level l3 @consumer queue operator
 */
it("retries a stuck event change after an operator resumes the queue", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/stuck-first", "one.txt")
  await submitCommit(w, "task/behind", "two.txt")
  const first = await readStatus(store, "main", "task/stuck-first")
  if (first.tip === undefined) throw new Error("submitted event has no tip")
  await appendChangeEvent(store, "main", "task/stuck-first", first.tip, {
    type: "stuck",
    at: new Date(),
    reason: "repair needed",
  })
  await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "repair", at: new Date() })
  const held = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(held).toMatchObject({ exitCode: 0, merged: [], stopped: { ring: "pause" } })
  await writeQueueEvent(store, "main", { type: "resumed", by: "operator", reason: "repaired", at: new Date() })

  const resumed = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(resumed).toMatchObject({ exitCode: 0, merged: ["task/stuck-first"], stuck: [] })
  // 29697 row 3: the round's queue-resumed probe reads the chain under its caller's own name, on both the paused
  // ring and the standing-stuck check (@cto c6505435).
  expect(seamKeysNamed(held, resumed)).toContain("seam.resumeRead.ls-remote")
  expect((await readStatus(store, "main", "task/stuck-first")).status).toBe("merged")
  expect((await readStatus(store, "main", "task/behind")).status).toBe("queued")
})

/** @failure A new round ignored a previously active event phase and left a change in limbo.
 * @level l3 @consumer queue operator and submitter
 */
it("reverifies an unfinished event phase in a later round", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/reverify", "one.txt")
  const queued = await readStatus(store, "main", "task/reverify")
  if (queued.tip === undefined) throw new Error("submitted event has no tip")
  await appendChangeEvent(store, "main", "task/reverify", queued.tip, {
    type: "verifying",
    at: new Date(),
    commit: head,
  })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/reverify"] })
  expect((await readStatus(store, "main", "task/reverify")).candidate).toBe(await remoteTarget(w))
})

/**
 * Put one change into `merging` under a round journal of its own, as a round
 * that died between its merging event and its landing leaves it: the header's
 * pid is `pid`, which the case chooses dead or alive.
 */
async function mergingUnderRound(
  w: World,
  store: ReturnType<typeof createEventStore>,
  branch: string,
  pid: number,
  ctoVerdict?: string,
): Promise<Readonly<{ run: string; head: string; journal: string }>> {
  const head = await submitCommit(w, branch, `${branch.replace("/", "-")}.txt`, ctoVerdict)
  const queued = await readStatus(store, "main", branch)
  if (queued.tip === undefined) throw new Error("submitted event has no tip")
  const run = openLog(join(w.workdir, "logs"))
  run.write({
    kind: "run",
    pid,
    target: "main",
    gitlink: w.target,
    config: "test-config",
    checks: [],
    effectiveChecks: [],
  })
  const verifying = await appendChangeEvent(store, "main", branch, queued.tip, {
    type: "verifying",
    at: new Date(),
    commit: head,
    run: run.id,
  })
  const checking = await appendChangeEvent(store, "main", branch, verifying, {
    type: "checking",
    at: new Date(),
    commit: head,
    run: run.id,
  })
  await appendChangeEvent(store, "main", branch, checking, {
    type: "merging",
    at: new Date(),
    commit: head,
    reason: "merge checks passed (verify)",
    run: run.id,
  })
  return { run: run.id, head, journal: run.path }
}

/** @failure A recovered merging marker publishes a protected change after its GO is revoked.
 * @level l3 @consumer the recovering Yrd publication round.
 */
it("applies CTO publication review after recovery of an interrupted merging marker", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/cto-recovery"
  const verdict = "b7f390e8-ec3d-44b3-9b2b-36b30da7e4dd"
  const interrupted = await mergingUnderRound(w, store, branch, exitedPid(), verdict)
  expect((await readStatus(store, "main", branch)).status).toBe("merging")
  const readPublicationVerdict = vi.fn<NonNullable<QueueRunOptions["readPublicationVerdict"]>>(async () => ({
    kind: "refuse",
    reason: "later CTO NO-GO",
  }))
  const outcome = await queueRun({
    ...(await w.options({})),
    checks: [],
    notify: undefined,
    publicationReviewPaths: ["task-cto-recovery.txt"],
    readPublicationVerdict,
  })
  expect(readPublicationVerdict).toHaveBeenCalledWith(verdict, interrupted.head, expect.any(Function), {
    gitDir: expect.stringMatching(/\.git$/u),
    submitted: interrupted.head,
    base: expect.stringMatching(/^[0-9a-f]{40}$/u),
    candidate: expect.stringMatching(/^[0-9a-f]{40}$/u),
  })
  expect(await remoteTarget(w)).toBe(w.target)
  expect(outcome).toMatchObject({ exitCode: 1, merged: [], failed: [branch] })
  expect((await readStatus(store, "main", branch)).reason).toContain("later CTO NO-GO")
})

/** @failure A merging change whose round is alive is settled out from under that round.
 * @level l3 @consumer queue operator and the round still merging
 */
it("leaves a merging change alone while its round answers for it", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await mergingUnderRound(w, store, "task/live-merge", process.pid)

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome.exitCode).toBe(0)
  // The settle writes nothing for a change whose round answers for it. What the
  // round path then does with such a change is its own pre-existing reading, and
  // this case deliberately does not assert that: it asserts the reconcile is silent.
  expect(logRecords(outcome)).not.toContainEqual(expect.objectContaining({ subject: "orphan-check-unreadable" }))
  expect(logRecords(outcome)).not.toContainEqual(
    expect.objectContaining({ kind: "change", branch: "task/live-merge", decision: "verifying" }),
  )
  const chain = await readChangeEvents(
    store,
    "main",
    "task/live-merge",
    (await readStatus(store, "main", "task/live-merge")).tip ?? "",
  )
  expect(
    chain.some((event) => event.props.some(([key, value]) => key === "Reason" && value.includes("lost its process"))),
  ).toBe(false)
})

/** @failure A change killed mid-merge before its push stayed in merging forever and the line grew around it.
 * @level l3 @consumer queue operator and every later submitter
 */
it("re-queues a merging change whose round died, and the same round merges it", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const dead = exitedPid()
  const killed = await mergingUnderRound(w, store, "task/orphan", dead)

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/orphan"] })
  const settled = await readStatus(store, "main", "task/orphan")
  expect(settled.status).toBe("merged")
  const chain = await readChangeEvents(store, "main", "task/orphan", settled.tip ?? "")
  const requeued = chain.find(
    (event) =>
      event.type === "verifying" && (event.props.find(([key]) => key === "Reason")?.[1] ?? "").includes(killed.run),
  )
  expect(requeued?.props).toContainEqual([
    "Reason",
    `merging round ${killed.run} (pid ${String(dead)}) lost its process; re-queued`,
  ])
  // The round re-verifies it after the settle, so the chain carries the fixture's
  // own verifying, the settle's, and the round's.
  expect(chain.filter((event) => event.type === "verifying").length).toBeGreaterThanOrEqual(2)
})

/** @failure #24052: a runner SIGKILLed mid-check leaves its check group running and nothing ever stops it; the next
 *          round re-runs the change beside the orphan instead of ending it first.
 * @level l3 — a real process group whose recorded writer is dead, the real round and its journal
 * @consumer @i/10-yrd/24052-recovery-marks-a-check-lost-while-its-orphan-finishes
 */
it.runIf(process.platform === "linux")(
  "stops the check group a dead runner left, names it in an orphan row, and still re-runs the change (24052)",
  async () => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const dead = exitedPid()
    const killed = await mergingUnderRound(w, store, "task/orphan-check", dead)
    const options = await w.options({ exit: 0 })
    // The check the dead runner left: a real group, recorded by that runner, still running.
    const orphan = spawn("sleep", ["300"], { detached: true, stdio: "ignore" })
    const pgid = orphan.pid
    if (pgid === undefined) throw new Error("could not start the orphan check group")
    try {
      const dir = join(options.workdir, "check-groups")
      const path = writeProcessGroupRecord(
        {
          dir,
          labels: { branch: "task/orphan-check", head: killed.head, round: killed.run, phase: "merge", check: "unit" },
        },
        pgid,
      )
      const record = JSON.parse(readFileSync(path, "utf8")) as { owner: unknown }
      record.owner = { pid: dead, identity: { ...processStartIdentity(process.pid), tick: 1 } }
      writeFileSync(path, JSON.stringify(record))
      expect(processIsRunning(pgid), "the orphan check runs before the round: the defect's precondition").toBe(true)

      const outcome = await queueRun({ ...options, checks: [], notify: undefined })

      expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/orphan-check"] })
      expect(logRecords(outcome)).toContainEqual(
        expect.objectContaining({
          kind: "orphan",
          subject: "check-group",
          decision: "stopped",
          pgid,
          branch: "task/orphan-check",
          round: killed.run,
          check: "unit",
        }),
      )
      const until = Date.now() + 5_000
      while (processIsRunning(pgid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
      expect(processIsRunning(pgid), "the orphan group is stopped by the round").toBe(false)
      expect(existsSync(path)).toBe(false)
    } finally {
      try {
        process.kill(-pgid, "SIGKILL")
      } catch (error) {
        // ESRCH: the round already stopped it, which is what this asserts; anything else is a real failure.
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
      }
    }
  },
)

/** @failure A merge that landed before its round died was queued again and merged a second time.
 * @level l3 @consumer queue operator and the target's history
 */
it("settles a merging change found on main as merged, without a second merge", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const killed = await mergingUnderRound(w, store, "task/pushed", exitedPid())
  await w.git(["push", "--quiet", "origin", `${killed.head}:main`])
  const before = (await w.git(["rev-parse", "main"])).trim()

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome.exitCode).toBe(0)
  const settled = await readStatus(store, "main", "task/pushed")
  expect(settled.status).toBe("merged")
  expect(settled.merge).toBe(killed.head)
  expect((await w.git(["rev-parse", "main"])).trim()).toBe(before)
})

/** @failure A configured event runner could report success without running the target's merge check.
 * @level l3 @consumer queue operator, submitter and check reader
 */
it("runs a configured event change's default merge check before merging", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/configured-event", "one.txt")

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/configured-event"], failed: [], stuck: [] })
  expect(await remoteTarget(w)).not.toBe(w.target)
  const checkLog = checkLogFor(outcome, "task/configured-event", "merge", "verify")
  expect(await readStatus(store, "main", "task/configured-event")).toMatchObject({
    status: "merged",
    reason: expect.stringContaining(checkLog),
  })
  expect(existsSync(checkLog)).toBe(true)
  expect(readFileSync(w.checkLog, "utf8")).toContain("check cwd=")
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "result", name: "verify", phase: "merge", result: "pass", exit: "0" }),
    ]),
  )
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/configured-event") })).events()
  const deciding = events.find((event) => event.type === "merging")
  expect(deciding?.props).toEqual(
    expect.arrayContaining([
      ["Base", w.target],
      ["Config", "test-config"],
      ["Check", expect.stringMatching(/^verify exit=0 ms=\d+ result=pass attempt=1 phase=merge log=/u)],
    ]),
  )
  expect(deciding?.links).toEqual([await remoteTarget(w)])
})

/** @failure A merged event says disabled checks passed and cites log paths that no check wrote.
 * @level l3 @consumer queue operator and submitter
 */
it("cites only measured check logs in a mixed event run (26089)", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/mixed-checks", "one.txt")

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [
      { name: "off-submit", run: "true", on: ["submit"] },
      { name: "verify", run: "echo measured" },
      { name: "off-merge", run: "true" },
    ],
    notify: undefined,
  })

  expect(outcome.merged).toEqual(["task/mixed-checks"])
  const measured = checkLogFor(outcome, "task/mixed-checks", "merge", "verify")
  const status = await readStatus(store, "main", "task/mixed-checks")
  expect(status.reason).toContain(measured)
  expect(status.reason).toContain("off-submit (configured off)")
  expect(status.reason).toContain("off-merge (configured off)")
  expect(status.reason).not.toContain("off-submit.log")
  expect(status.reason).not.toContain("off-merge.log")
  expect(readFileSync(measured, "utf8")).toContain("measured")
})

/** @failure An absent check log throws during transport retry detection, so the queue never records its unmeasured verdict.
 * @level l3 @consumer queue operator and submitter
 */
it("records a missing event check log as stuck instead of retrying it (26089)", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/lost-check-log", "one.txt")

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [{ name: "verify", run: `find "${join(w.workdir, "checks")}" -name verify.log -delete` }],
    notify: undefined,
  })

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/lost-check-log"], merged: [] })
  expect(await readStatus(store, "main", "task/lost-check-log")).toMatchObject({
    status: "stuck",
    reason: expect.stringContaining("missing after completion"),
  })
})

/** @failure Event admission or the queue-owned notification setup ran without the queue caller marker.
 * @level l3 @consumer queue operator and submitter
 */
it("runs submit and merge checks with setup before each phase and retains both verdicts", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/two-phases", "one.txt")
  const options = await w.options({ exit: 0, on: ["submit", "merge"], setup: w.setupCommand(0) })

  const outcome = await queueRun(options)

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/two-phases"] })
  await settleMergedNotices(w, undefined, w.setupCommand(0))
  const checkLines = readFileSync(w.checkLog, "utf8").trim().split("\n")
  // Submit, then notify; the merge phase reuses the submit phase's setup in the same pooled tree, because
  // the composed merge moves no install input past it (queue-30s phase 0(c)), and says so in its own row.
  expect(checkLines.filter((line) => line.startsWith("setup cwd="))).toHaveLength(2)
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({ kind: "setup-reused", branch: "task/two-phases", phase: "merge" }),
  )
  expect(checkLines.find((line) => /^setup cwd=.*\/notify repo=/u.test(line))).toMatch(/ queue=1$/u)
  expect(checkLines).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^setup cwd=.* queue=1$/u),
      expect.stringMatching(/^check cwd=.* queue=1$/u),
    ]),
  )
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "result", name: "verify", phase: "submit", result: "pass" }),
      expect.objectContaining({ kind: "result", name: "verify", phase: "merge", result: "pass" }),
    ]),
  )
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/two-phases") })).events()
  const checks = events.find((event) => event.type === "merging")?.props.filter(([key]) => key === "Check")
  expect(checks).toEqual([
    ["Check", expect.stringMatching(/result=pass attempt=1 phase=submit/u)],
    ["Check", expect.stringMatching(/result=pass attempt=1 phase=merge/u)],
  ])
  // 32043: the merged row names the checks that ran, so a reader of `yrd queue show`
  // cannot take "merge checks passed" as "the tests passed". The phase-twice check
  // appears once — the row states the set of checks, not their per-phase replays.
  const mergingReason = events.find((event) => event.type === "merging")?.props.find(([key]) => key === "Reason")?.[1]
  expect(mergingReason).toMatch(/^merge checks passed \(verify\);/u)
})

/** @failure Event setup failures escaped without attributing the candidate against its settled base.
 * @level l3 @consumer queue operator and submitter
 */
it("bills a candidate-only setup failure to the change and retains its result", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/setup-event", "one.txt")
  const base = await w.options({ exit: 0 })

  const outcome = await queueRun({ ...base, notify: undefined, checks: [], setup: "test ! -f one.txt" })

  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/setup-event"], stuck: [] })
  expect((await readStatus(store, "main", "task/setup-event")).status).toBe("failed")
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/setup-event") })).events()
  expect(events.find((event) => event.type === "failed")?.props).toContainEqual([
    "Check",
    expect.stringMatching(/^setup exit=1 .*result=fail attempt=1 phase=submit /u),
  ])
})

/** @failure A setup defect on the target base was billed to the submitted change.
 * @level l3 @consumer queue operator and submitter
 */
it("stops the event line when setup fails on the settled base too", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/base-setup-event", "one.txt")
  const base = await w.options({ exit: 0 })

  const outcome = await queueRun({ ...base, notify: undefined, checks: [], setup: "false" })

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/base-setup-event"], failed: [] })
  expect((await readStatus(store, "main", "task/base-setup-event")).status).toBe("stuck")
})

/** @failure Bare target setup passed while a candidate-raised gitlink broke the queue-owned settled base.
 * @level l3 @consumer queue operator and submitter
 */
it("judges setup on the target with raised gitlinks rather than its bare pin", async () => {
  const w = await world()
  const child = join(w.workdir, "raised-child")
  await w.git(["init", "--quiet", "--initial-branch=main", child])
  const childGit = gitIn(child)
  await childGit(["config", "user.email", "queue@yrd.test"])
  await childGit(["config", "user.name", "yrd"])
  writeFileSync(join(child, "healthy"), "ready\n")
  await childGit(["add", "healthy"])
  await childGit(["commit", "--quiet", "-m", "healthy child"])
  const healthy = (await childGit(["rev-parse", "HEAD"])).trim()
  await w.git(["config", "protocol.file.allow", "always"])
  for (const [key, value] of [
    ["path", "child"],
    ["url", child],
    ["branch", "main"],
  ] as const) {
    await w.git(["config", "-f", ".gitmodules", `submodule.child.${key}`, value])
  }
  await w.git(["add", ".gitmodules"])
  await w.git(["update-index", "--add", "--cacheinfo", `160000,${healthy},child`])
  await w.git(["commit", "--quiet", "-m", "target with healthy child"])
  const target = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--", "child"])
  await childGit(["rm", "healthy"])
  await childGit(["commit", "--quiet", "-m", "break child setup"])
  const raised = (await childGit(["rev-parse", "HEAD"])).trim()
  const git = gitIn(w.work)
  const settled = await settledBaseCommit({
    git,
    repo: w.work,
    targetSha: target,
    raises: [{ path: "child", mode: "160000", from: healthy, to: raised }],
    path: join(w.workdir, "settled-compose"),
    branch: "task/raise",
    populateReference: true,
  })
  expect(settled).not.toBe(target)
  expect(await git(["ls-tree", "--object-only", target, "child"])).toContain(healthy)
  expect(await git(["ls-tree", "--object-only", settled, "child"])).toContain(raised)
  const setup = {
    run: "test -f child/healthy",
    logDir: join(w.workdir, "settled-logs"),
    tmpdir: join(w.workdir, "tmp"),
  }
  const bare = await prepareWorktree(git, w.work, target, join(w.workdir, "bare-base"), {
    targetSha: target,
    populateReference: true,
    setup,
  })
  await bare.remove()
  await expect(
    prepareWorktree(git, w.work, settled, join(w.workdir, "raised-base"), {
      targetSha: target,
      populateReference: true,
      setup: { ...setup, logDir: join(w.workdir, "raised-logs") },
    }),
  ).rejects.toBeInstanceOf(SetupFailed)
})

/** @failure A bare raise that leaves the root lock alone composed, then failed a check on a tree no author wrote, and the queue billed the submitter instead of naming itself.
 * @level l3 @consumer queue operator and submitter
 * Row 3 of hh #38155: the stop must move no ref, name yrd-settled-base-check-failed with the repair step, and leave
 * the change stuck rather than failed. Nothing about the composition changes here; the case drives the existing path.
 */
/** Write `refs/git-super/receipts/<merge>` for the pin the merge moved from `target` to `merge`, as git-super does. */
async function writeRootReceipt(w: World, target: string, merge: string, path: string): Promise<void> {
  const pin = async (commit: string): Promise<string> => (await w.git(["rev-parse", `${commit}:${path}`])).trim()
  const from = await pin(target)
  const to = await pin(merge)
  if (from === to) throw new Error(`fixture receipt: ${path} did not move between ${target} and ${merge}`)
  const payload = JSON.stringify({ changes: [{ from, mode: "160000", path, to }], merge, version: 1 })
  const blob = (await w.git(["hash-object", "-w", "--stdin"], payload)).trim()
  const tree = (await w.git(["mktree"], `100644 blob ${blob}\treceipt.json\n`)).trim()
  const receipt = (await w.git(["commit-tree", tree, "-p", merge, "-m", `receipt for ${merge}`])).trim()
  await w.git(["update-ref", `refs/git-super/receipts/${merge}`, receipt])
}

it("stops a bare raise as the queue's own defect, pushing nothing and billing no submitter", async () => {
  const w = await world()
  // The child needs its own remote: submit publishes a moved gitlink to the commit's origin before the queue runs.
  // The submodule is added the way an author adds one, so the parent's checkout carries the origin submit reads.
  // git-super freezes a push intent only for hosted remotes, so both remotes are named GitHub-shaped and rewritten
  // to the fixture's bare repositories (the shape derive.test.ts uses).
  const hostedRoot = "https://github.com/example/yrd-bare-raise-root.git"
  const hostedChild = "https://github.com/example/yrd-bare-raise-child.git"
  const childRemote = join(w.workdir, "child-remote.git")
  // git-super freezes a push intent only for hosted remotes, so both remotes are named GitHub-shaped and rewritten to
  // the fixture's bare repositories. The rewrite also rides the environment: `git submodule add` clones in its own
  // process and the queue's git processes are its own, so neither sees this repository's config (the shape
  // derive.test.ts uses).
  const hostedEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "protocol.file.allow",
    GIT_CONFIG_VALUE_0: "always",
    GIT_CONFIG_KEY_1: `url.${w.remote}.insteadOf`,
    GIT_CONFIG_VALUE_1: hostedRoot,
    GIT_CONFIG_KEY_2: `url.${childRemote}.insteadOf`,
    GIT_CONFIG_VALUE_2: hostedChild,
  }
  const git = gitIn(w.work, undefined, undefined, { env: hostedEnv })
  await w.git(["init", "--quiet", "--bare", "--initial-branch=main", childRemote])
  const childSeed = join(w.workdir, "child-seed")
  await w.git(["init", "--quiet", "--initial-branch=main", childSeed])
  const seedGit = gitIn(childSeed)
  await seedGit(["config", "user.email", "queue@yrd.test"])
  await seedGit(["config", "user.name", "yrd"])
  await seedGit(["remote", "add", "origin", childRemote])
  writeFileSync(join(childSeed, "version"), "0.1.0\n")
  await seedGit(["add", "version"])
  await seedGit(["commit", "--quiet", "-m", "child 0.1.0"])
  await seedGit(["push", "--quiet", "origin", "main"])
  await w.git(["config", "protocol.file.allow", "always"])
  await w.git(["config", `url.${w.remote}.insteadOf`, hostedRoot])
  await w.git(["config", `url.${childRemote}.insteadOf`, hostedChild])
  await git(["remote", "set-url", "origin", hostedRoot])
  await git(["submodule", "add", "--quiet", hostedChild, "child"])
  const childGit = gitIn(join(w.work, "child"), undefined, undefined, { env: hostedEnv })
  await gitIn(join(w.work, "child"))(["config", `url.${childRemote}.insteadOf`, hostedChild])
  await gitIn(join(w.work, "child"))(["config", "protocol.file.allow", "always"])
  writeFileSync(join(w.work, "bun.lock"), "child 0.1.0\n")
  await git(["add", ".gitmodules", "bun.lock", "child"])
  await git(["commit", "--quiet", "-m", "target pins child 0.1.0"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  await createWorldEventQueue(w, target)
  // The candidate moves the gitlink to a version its root lock does not describe, and leaves the lock alone.
  await git(["checkout", "--quiet", "-b", "task/bare-raise", "main"])
  writeFileSync(join(w.work, "child", "version"), "0.2.0\n")
  await childGit(["add", "version"])
  await childGit(["commit", "--quiet", "-m", "child 0.2.0"])
  await childGit(["push", "--quiet", "origin", "main"])
  const raised = (await childGit(["rev-parse", "HEAD"])).trim()
  await git(["update-index", "--cacheinfo", `160000,${raised},child`])
  await git(["commit", "--quiet", "-m", "raise child to 0.2.0 without the root lock"])
  await git(["checkout", "--quiet", "main"])
  await submit(git, "origin", {
    branch: "task/bare-raise",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/1",
  })
  // The real check is lockfile-agreement; this one states the same disagreement in one line.
  const disagreement = join(w.workdir, "lock-disagreement.sh")
  writeFileSync(
    disagreement,
    [
      "#!/bin/sh",
      // The root lock only: the base is judged without a submodule checkout, and the disagreement reads the same on
      // both trees the queue compares.
      "version=$(sed -n 's/^child //p' bun.lock)",
      'test "$version" = "0.2.0" || { echo "the root lock names child ${version:-nothing}, the gitlink pins 0.2.0"; exit 1; }',
      "",
    ].join("\n"),
  )
  chmodSync(disagreement, 0o755)

  // The queue reads a raise from git-super's receipt for the compose merge, and this fixture's merge settles no
  // checkout, so it publishes none. The test writes the receipt that same merge would, through the reader the queue
  // calls, so the attribution path runs on a real merge commit and a real target pin.
  const beforeReadRootChanges = rootChanges.readRootChanges
  using _rootReceipt = vi.spyOn(rootChanges, "readRootChanges").mockImplementation(async (git, merge, copied) => {
    if (copied === undefined) await writeRootReceipt(w, target, merge, "child")
    return beforeReadRootChanges(git, merge, copied)
  })
  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [{ name: "verify", run: disagreement, timeoutMs: 30_000 }],
    deriveRootPaths: ["bun.lock"],
    env: {
      ...(await w.options({ exit: 0 })).env,
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "protocol.file.allow",
      GIT_CONFIG_VALUE_0: "always",
      GIT_CONFIG_KEY_1: `url.${w.remote}.insteadOf`,
      GIT_CONFIG_VALUE_1: hostedRoot,
      GIT_CONFIG_KEY_2: `url.${childRemote}.insteadOf`,
      GIT_CONFIG_VALUE_2: hostedChild,
    },
    notify: undefined,
  })
  // (a) nothing lands: the target still names the submitted head, and no merge happened.
  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/bare-raise"], failed: [], merged: [] })
  expect((await w.git(["rev-parse", "origin/main"])).trim()).toBe(target)
  // (b) the stop names the queue and the repair step; (c) the change is stuck, never sent back as failed.
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        decision: "stuck",
        code: "yrd-settled-base-check-failed",
        branch: "task/bare-raise",
        next: expect.stringContaining("inspect the named settled-base check log"),
      }),
    ]),
  )
  expect(logRecords(outcome).filter((record) => record.decision === "failed")).toEqual([])
})

/** @failure A temporary remote setup outage stopped the event line before its one in-round retry.
 * @level l3 @consumer queue operator and submitter
 */
it("retries a remote-class event setup failure after base attribution", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/setup-retry-event", "one.txt")
  const fault = faultySetup(w, UNREACHABLE_SETUP, { once: true })

  const outcome = await queueRun({ ...(await w.options({ exit: 0, setup: fault.command })), notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/setup-retry-event"], stuck: [] })
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "warning", branch: "task/setup-retry-event", reason: "retried" }),
    ]),
  )
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/setup-retry-event") })).events()
  expect(events.find((event) => event.type === "merging")?.props).toContainEqual([
    "Check",
    expect.stringMatching(/result=pass attempt=2 phase=merge/u),
  ])
})

/** @failure A repeated remote setup outage could stop without both attempt rows or a retry marker.
 * @level l3 @consumer queue operator and Gate E
 */
it("retains both setup attempts when a remote-class outage stops the event line", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/setup-stuck-retry", "package.json")
  const fault = faultySetup(w, UNREACHABLE_SETUP)

  const outcome = await queueRun({ ...(await w.options({ exit: 0, setup: fault.command })), notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/setup-stuck-retry"] })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/setup-stuck-retry") })).events()
  const stuck = events.find((event) => event.type === "stuck")
  expect(stuck?.props).toContainEqual(["Retried", "1"])
  expect(stuck?.props.filter(([key]) => key === "Check")).toEqual([
    ["Check", expect.stringMatching(/^setup exit=128 .*result=stuck attempt=1 phase=submit /u)],
    ["Check", expect.stringMatching(/^setup exit=128 .*result=stuck attempt=2 phase=submit /u)],
  ])
})

/** @failure #38739: a merge check SIGTERMed at its bound with no verdict stopped the line instead of rerunning that one check.
 * @level l3 @consumer queue operator and submitter
 */
it("reruns a check the bound killed before it named a verdict", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/bound-kill-retry", "one.txt")
  // The first attempt hangs past its bound with no verdict; the second names one.
  const marker = join(w.workdir, "bound-kill-retried")
  const script = join(w.workdir, "bound-kill-retry.sh")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `if [ ! -e '${marker}' ]; then touch '${marker}'; sleep 30; fi`,
      `echo 'YRD-CHECK-RESULT {"result":"pass","exit":0}'`,
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [{ name: "verify", run: script, timeoutMs: 1000 }],
    notify: undefined,
  })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/bound-kill-retry"], stuck: [] })
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "warning",
        branch: "task/bound-kill-retry",
        reason: "retried",
        check: "verify",
        cause: expect.stringContaining("no usable YRD-CHECK-RESULT"),
      }),
    ]),
  )
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/bound-kill-retry") })).events()
  expect(events.find((event) => event.type === "merging")?.props).toContainEqual([
    "Check",
    expect.stringMatching(/^verify exit=0 .*result=pass attempt=2 phase=merge /u),
  ])
})

/** @failure #38908: a terminfo-merge kill at its 420 s bound under load stopped the whole line instead of
 * withdrawing the change, so every submitter waited until @chief withdrew it by hand.
 * @level l3 @consumer queue operator and submitter
 */
it("withdraws a change whose check the bound killed twice once the phase has judged", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/bound-kill-withdrawn", "one.txt")
  await submitCommit(w, "task/after-bound-kill", "two.txt")
  // The first change hangs past its bound on both attempts; the change behind
  // it names a verdict, so the line has somewhere to go once it moves.
  const script = join(w.workdir, "bound-kill-two-checks.sh")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'if [ -e two.txt ]; then echo \'YRD-CHECK-RESULT {"result":"pass","exit":0}\'; exit 0; fi',
      "sleep 30",
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)
  const judged = join(w.workdir, "bound-kill-judge.sh")
  writeFileSync(judged, ["#!/bin/sh", 'echo \'YRD-CHECK-RESULT {"result":"pass","exit":0}\'', ""].join("\n"))
  chmodSync(judged, 0o755)

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [
      // The judging check gets a bound a loaded host cannot eat: only the bound it is killed
      // at matters to this test, and a 500 ms judge flakes when a shell spawn is slow.
      { name: "judge", run: judged, timeoutMs: 60000 },
      { name: "verify", run: script, timeoutMs: 500 },
    ],
    notify: undefined,
  })

  expect(outcome).toMatchObject({
    exitCode: 1,
    failed: ["task/bound-kill-withdrawn"],
    merged: ["task/after-bound-kill"],
    stuck: [],
  })
  const change = await readStatus(store, "main", "task/bound-kill-withdrawn")
  expect(change.status).toBe("failed")
  expect(change.reason).toMatch(/^verify killed at the 1 s bound/u)
  expect(change.reason).toContain("no usable YRD-CHECK-RESULT")
  // #38908: the bound reports the host it ran under, so a kill can be read as load or as a bad change.
  expect(change.reason).toContain("host load")
  // @cto on #38908: the submitter is told what to do about a kill, not only what happened.
  expect(change.reason).toContain("resubmit when the load is lower, or the check needs a longer bound")
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/bound-kill-withdrawn") })).events()
  expect(events.find((event) => event.type === "stuck")).toBeUndefined()
  expect(events.find((event) => event.type === "failed")?.props.filter(([key]) => key === "Check")).toEqual([
    ["Check", expect.stringMatching(/^judge exit=0 .*result=pass attempt=1 phase=merge /u)],
    ["Check", expect.stringMatching(/^verify exit=timeout .*result=stuck attempt=1 phase=merge /u)],
    ["Check", expect.stringMatching(/^judge exit=0 .*result=pass attempt=2 phase=merge /u)],
    ["Check", expect.stringMatching(/^verify exit=timeout .*result=stuck attempt=2 phase=merge /u)],
  ])
})

/** @failure #38739: a second verdictless bound kill was not the line's answer, or the first attempt's evidence was lost.
 * @level l3 @consumer queue operator and submitter
 */
it("stops the line when the rerun is also a verdictless bound kill", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/bound-kill-stuck", "one.txt")
  const script = join(w.workdir, "bound-kill-always.sh")
  writeFileSync(script, ["#!/bin/sh", "sleep 30", ""].join("\n"))
  chmodSync(script, 0o755)

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [{ name: "verify", run: script, timeoutMs: 500 }],
    notify: undefined,
  })

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/bound-kill-stuck"] })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/bound-kill-stuck") })).events()
  const stuck = events.find((event) => event.type === "stuck")
  expect(stuck?.props).toContainEqual(["Retried", "1"])
  expect(stuck?.props.filter(([key]) => key === "Check")).toEqual([
    ["Check", expect.stringMatching(/^verify exit=timeout .*result=stuck attempt=1 phase=merge /u)],
    ["Check", expect.stringMatching(/^verify exit=timeout .*result=stuck attempt=2 phase=merge /u)],
  ])
})

/** @failure A program-root check was accepted without its protected program root and still landed.
 * @level l3 @consumer queue operator and declaration author
 */
it("runs an event program-root check through the shared protected executor", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/program-root", "one.txt")
  const base = await w.options({ exit: 0 })
  const options = {
    ...base,
    notify: undefined,
    checks: [
      {
        ...base.checks[0]!,
        programRoot: true as const,
        run: 'test -d "$YRD_PROGRAM_ROOT" && test "$YRD_PROGRAM_ROOT" != "$(pwd)"',
      },
    ],
  }

  const outcome = await queueRun(options)

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/program-root"] })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/program-root") })).events()
  expect(events.find((event) => event.type === "merging")?.props).toContainEqual([
    "Check",
    expect.stringMatching(/^verify exit=0 .*result=pass attempt=1 phase=merge /u),
  ])
  // @failure 26272: protected P/C roots left an empty scaffold under the ended run.
  expect(runParents(w)).toEqual([])
})

/** @failure A change could replace a target-owned check script before its own event check ran.
 * @level l3 @consumer queue operator and declaration author
 */
it("restores target-owned scripts before an event check runs", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await w.git(["checkout", "--quiet", "-b", "task/script-overlay", "main"])
  // A valid mapping that differs from the target's `{}`: since 2726605213 an invalid candidate .yrd.yml fails the
  // change before any check runs, so the overlay is only observable through a declaration the queue accepts.
  writeFileSync(join(w.work, ".yrd.yml"), "{ }\n")
  writeFileSync(join(w.work, "one.txt"), "one\n")
  await w.git(["add", ".yrd.yml", "one.txt"])
  await w.git(["commit", "--quiet", "-m", "rewrite protected script"])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch: "task/script-overlay",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/1",
  })
  const base = await w.options({ exit: 0 })
  const outcome = await queueRun({
    ...base,
    notify: undefined,
    checks: [{ ...base.checks[0]!, run: "grep -q 'notify:' .yrd.yml", scripts: [".yrd.yml"] }],
  })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/script-overlay"] })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/script-overlay") })).events()
  expect(events.find((event) => event.type === "merging")?.props).toContainEqual([
    "Check",
    expect.stringMatching(/^verify exit=0 .*result=pass attempt=1 phase=merge /u),
  ])
})

/** @failure A parser-and-key carrier failed with an unknown key but told the author only to fix .yrd.yml.
 * @level l3 @consumer change author reading the queue's failed record
 */
it("explains the parser-first order after a parser commit lands and the following key is unknown", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)

  await w.git(["checkout", "--quiet", "-b", "task/parser-support", "main"])
  const parser = join(w.work, "packages/yrd-queue-core/src/config.ts")
  mkdirSync(dirname(parser), { recursive: true })
  writeFileSync(parser, 'export const supportedKeys = ["newKey"]\n')
  await w.git(["add", "packages/yrd-queue-core/src/config.ts"])
  await w.git(["commit", "--quiet", "-m", "teach the parser about newKey"])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch: "task/parser-support",
    submitter: "@dev/1",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/26224",
  })
  expect(await queueRun(await w.options({ exit: 0 }))).toMatchObject({ exitCode: 0, merged: ["task/parser-support"] })

  await w.git(["fetch", "--quiet", "origin", "main"])
  expect(await w.git(["show", "origin/main:packages/yrd-queue-core/src/config.ts"])).toContain("newKey")
  await w.git(["checkout", "--quiet", "-b", "task/new-config-key", "origin/main"])
  writeFileSync(join(w.work, ".yrd.yml"), "newKey: true\n")
  await w.git(["add", ".yrd.yml"])
  await w.git(["commit", "--quiet", "-m", "use a key introduced by the parser"])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch: "task/new-config-key",
    submitter: "@dev/1",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/26224",
  })

  expect(await queueRun(await w.options({ exit: 0 }))).toMatchObject({ exitCode: 1, failed: ["task/new-config-key"] })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/new-config-key") })).events()
  const reason = events.find((event) => event.type === "failed")?.props.find(([key]) => key === "Reason")?.[1]
  expect(reason).toContain("unknown key newKey")
  expect(reason).toMatch(/land parser support first/u)
})

/** A notify command that signals it started and holds until the case releases it, then records like the notifier. */
function holdingNotifier(w: World): Readonly<{ run: string; started: string; release: string }> {
  const dir = dirname(w.notifyLog)
  const started = join(dir, "notice-started")
  const release = join(dir, "notice-release")
  const run = join(dir, "holding-notify.sh")
  writeFileSync(
    run,
    [
      "#!/bin/sh",
      `touch "${started}"`,
      `i=0; while [ ! -f "${release}" ] && [ "$i" -lt 400 ]; do sleep 0.05; i=$((i+1)); done`,
      `cat >> "${w.notifyLog}"`,
      "",
    ].join("\n"),
  )
  chmodSync(run, 0o755)
  return { run, started, release }
}

async function noticeStarted(started: string): Promise<void> {
  for (let waited = 0; waited < 20_000; waited += 25) {
    if (existsSync(started)) return
    await new Promise((done) => setTimeout(done, 25))
  }
  throw new Error(`the notice never started: ${started} was never written`)
}

/** @failure A resubmission that landed between a change's merged event and its notice record stopped the queue:
 *   the run's notified append found the new submission at the chain tip and exited 2 (stuck), 02:14-02:19 PDT.
 * @level l3 @consumer the queue line and the resubmitting seat (@i/10-yrd/26989)
 */
it("a resubmission between merged and the notice record stays queued, and the run finishes", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/resubmit-mid-notice"
  await submitCommit(w, branch, "one.txt")
  const notifier = holdingNotifier(w)
  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    notify: [{ name: "recorder", on: ["merged"], run: notifier.run }],
  })
  // #41244: the merge step queued the notice and returned; delivery now runs in the drain.
  expect(outcome).toMatchObject({ exitCode: 0, merged: [branch] })
  const queuedRow = readPendingNotifies(w.workdir)[0]
  if (queuedRow === undefined) throw new Error("the merge round queued no notify row")
  const draining = drainPendingNotifies(
    {
      git: w.git,
      repo: w.work,
      targetSha: queuedRow.targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify: [{ name: "recorder", on: ["merged"], run: notifier.run }],
    },
    { record: (settled) => recordNotifyReceipt(store, "main", settled) },
  )
  await noticeStarted(notifier.started)

  // The seat resubmits the same branch with one more commit while the merged notice is being delivered.
  await w.git(["checkout", "--quiet", branch])
  writeFileSync(join(w.work, "two.txt"), "two\n")
  await w.git(["add", "two.txt"])
  await w.git(["commit", "--quiet", "-m", "two"])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch,
    submitter: "@dev/5",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/26989",
  })
  writeFileSync(notifier.release, "")

  // The delivery stands; the receipt cannot land behind the resubmission, and nothing stops the queue over it.
  expect(await draining).toMatchObject({ delivered: 1, failed: 0, left: 0, unrecorded: 1 })
  // The missing receipt is named in the drain's own log (ending, entry, reason), never only counted.
  expect(readFileSync(notifyDrainLogPath(w.workdir), "utf8")).toMatch(
    /"kind":"receipt".*"ending":"[0-9a-f]+".*"entry":"recorder".*"receipt":"unrecorded".*"reason":"a resubmission opened/u,
  )
  expect(await readStatus(store, "main", branch)).toMatchObject({ status: "queued", commit: head })
  expect(readFileSync(w.notifyLog, "utf8")).toContain('"record":"merged"')
  expect((await readStatus(store, "main", branch)).notices?.[`${queuedRow.eventId}:recorder`]).toBeUndefined()
})

/** @failure A resubmit in the interval after notice status selection but before ending lookup changes the selected outcome.
 * @level l3 @consumer the queue line and the resubmitting seat (@i/10-yrd/30833)
 * The held-notifier case above resubmits only after delivery starts; it cannot witness this pre-delivery read interval.
 */
it.each([
  { phase: "before notice status acquisition", afterStatus: false },
  { phase: "after notice status acquisition", afterStatus: true },
])("a resubmit $phase keeps the selected notice and next opening distinct", async ({ afterStatus }) => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/resubmit-at-notice-read"
  const oldHead = await submitCommit(w, branch, "one.txt")
  let mergedPublished = false
  let resubmitted = false
  const resubmit = async (): Promise<string> => {
    await w.git(["checkout", "--quiet", branch])
    writeFileSync(join(w.work, "two.txt"), "two\n")
    await w.git(["add", "two.txt"])
    await w.git(["commit", "--quiet", "-m", "two"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch,
      submitter: "@dev/5",
      target: { branch: "main", remote: "origin" },
      issue: "@i/10-yrd/30833",
    })
    return head
  }
  let newHead: string | undefined
  const branchRef = changesRef("main", branch)
  // 41283 slice 2C: the notice's status read is one listing of the chain ref, so the resubmission is placed around
  // that listing. Before it: the listing sees the moved tip and the round reads afresh. After it: the round holds
  // the answer it listed, and the resubmission lands behind it.
  const interleave = async (
    _repo: string,
    prefix: string | readonly string[],
    remote?: string,
  ): Promise<ReadonlyMap<string, string> | undefined> => {
    const requested = typeof prefix === "string" ? [prefix] : prefix
    if (!mergedPublished || resubmitted || remote !== "origin" || !requested.includes(branchRef)) return undefined
    resubmitted = true
    if (!afterStatus) {
      newHead = await resubmit()
      return undefined
    }
    const listed = (await w.git(["ls-remote", "origin", branchRef])).trim().split(/\s+/u)[0]
    if (listed === undefined || listed === "") throw new Error(`${branchRef}: nothing listed before the resubmission`)
    newHead = await resubmit()
    return new Map([[branchRef, listed]])
  }
  using _backend = beforeGitomicPublish(
    async () => {},
    undefined,
    async (_repo, updates) => {
      if (updates.some((update) => update.ref === "refs/heads/main" && update.oid !== w.target)) {
        mergedPublished = true
      }
    },
    interleave,
  )

  const bare = async () =>
    queueRun({
      ...(await w.options({ exit: 0 })),
      notify: [{ name: "recorder", on: ["merged"], run: w.notifier }],
    })
  if (!afterStatus) {
    // The interleaving ran before the round read its merged ending: it refuses by name and queues nothing.
    await expect(bare()).rejects.toThrow(/notice lost its merged event/u)
    expect(readPendingNotifies(w.workdir)).toHaveLength(0)
    expect(resubmitted).toBe(true)
    expect(newHead).toEqual(expect.any(String))
    expect(await readStatus(store, "main", branch)).toMatchObject({ status: "queued", commit: newHead })
    return
  }
  const outcome = await bare()
  // #41244: the merge step queued the notice and returned; the resubmission landed before the drain read the chain.
  expect(outcome).toMatchObject({ exitCode: 0, merged: [branch] })
  expect(resubmitted).toBe(true)
  expect(newHead).toEqual(expect.any(String))
  const queuedRow = readPendingNotifies(w.workdir)[0]
  if (queuedRow === undefined) throw new Error("the merge round queued no notify row")
  const drained = await drainPendingNotifies(
    {
      git: w.git,
      repo: w.work,
      targetSha: queuedRow.targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify: [{ name: "recorder", on: ["merged"], run: w.notifier }],
    },
    { record: (settled) => recordNotifyReceipt(store, "main", settled) },
  )
  expect(drained).toMatchObject({ delivered: 1, failed: 0, left: 0, unrecorded: 1 })
  expect(await readStatus(store, "main", branch)).toMatchObject({ status: "queued", commit: newHead })

  const notice = messages(w)[0]
  expect(messages(w)).toHaveLength(1)
  expect(notice).toMatchObject({ record: "merged", change: `${branch}@${oldHead}` })
  const history = await (await openEvents({ ...store, ref: branchRef })).events()
  const ending = history.find((event) => event.id === notice?.endingId)
  const opened = history.findLast((event) => event.type === "opened")
  if (ending === undefined || opened === undefined) throw new Error(`${branchRef}: expected merged and opened events`)
  expect(ending.type).toBe("merged")
  expect(notice?.endingId).toBe(ending.id)
  expect(notice?.merge).toBe(trailer(ending, "Commit"))
  // The selected notice stands, and its receipt was not written behind the new opening.
  expect((await readStatus(store, "main", branch)).notices?.[queuedRow.key]).toBeUndefined()
})

/** @failure Reading every moved chain tip as a resubmission would let a rewound or forged change chain pass silently.
 * @level l3 @consumer the queue line (@i/10-yrd/26989)
 */
it("a change chain moved any other way during the notice still stops the run with the expected-tip conflict", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/rewound-mid-notice"
  await submitCommit(w, branch, "one.txt")
  const notifier = holdingNotifier(w)
  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    notify: [{ name: "recorder", on: ["merged"], run: notifier.run }],
  })
  expect(outcome).toMatchObject({ exitCode: 0, merged: [branch] })
  const queuedRow = readPendingNotifies(w.workdir)[0]
  if (queuedRow === undefined) throw new Error("the merge round queued no notify row")
  const draining = drainPendingNotifies(
    {
      git: w.git,
      repo: w.work,
      targetSha: queuedRow.targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify: [{ name: "recorder", on: ["merged"], run: notifier.run }],
    },
    { record: (settled) => recordNotifyReceipt(store, "main", settled) },
  )
  await noticeStarted(notifier.started)

  const ref = changesRef("main", branch)
  const events = await (await openEvents({ ...store, ref })).events()
  const merged = events.findIndex((event) => event.type === "merged")
  const prior = events[merged - 1]?.id
  if (prior === undefined) throw new Error(`${ref}: no event before merged`)
  await w.git(["push", "--quiet", "--force", "origin", `${prior}:${ref}`])
  writeFileSync(notifier.release, "")

  // #41244: the delivery stands, and a rewind that is NOT a resubmission is loud — never read as an `opened`.
  await expect(draining).rejects.toThrow(/moved while the merged notice receipt .* was being recorded/u)
})

/** @failure #42940: every round re-told each merged change whose queued notice the drain had not yet receipted, one
 * chain listing (noticeStatus, ~2 s) and one full status read (observedStatus, 6-15 s) per change, all before the pick:
 * hightea round q-20261209T143040432Z-321ed730 spent 2 min 13 s on 11 of them while a stop-line fix waited.
 * @level l3 @consumer queue operator waiting on intake; the notify drain that receipts the queued row
 */
it("a later round does not re-tell a merged change whose notice is already queued (#42940)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/queued-notice", "one.txt")
  const first = await queueRun(await w.options({ exit: 0 }))
  expect(first).toMatchObject({ exitCode: 0, merged: ["task/queued-notice"] })
  expect(readPendingNotifies(w.workdir)).toMatchObject([{ branch: "task/queued-notice", state: "queued" }])

  // The drain has not run, so the chain still owes its notice; the next round must not pay remote reads for it.
  const second = await queueRun(await w.options({ exit: 0 }))
  const rows = logRecords(second)
  const statusSites = rows.filter(
    (row) => row.kind === "remote" && (row.site === "noticeStatus" || row.site === "observedStatus"),
  )
  expect(statusSites).toEqual([])
  const calls = rows.find((row) => row.kind === "remote-calls") ?? {}
  expect(Object.keys(calls).filter((key) => /^seam\.(noticeStatus|observedStatus)\./u.test(key))).toEqual([])
  // Nothing was queued twice, and the queued row still waits for the drain.
  expect(rows.filter((row) => row.kind === "notice-queued")).toEqual([])
  expect(readPendingNotifies(w.workdir)).toHaveLength(1)
})

/** @failure #41244: the merge step waited for every notify entry (~50 s of a ~57 s merge), and an ending whose
 * delivery left the round came back with no message or repeatable receipt.
 * @level l3 @consumer queue operator and notified recipient
 */
it("queues a merged notice off the merge step, delivers it once, and records the receipt", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/notified-event", "one.txt")

  const outcome = await queueRun(await w.options({ exit: 0 }))

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/notified-event"] })
  const calls = logRecords(outcome).find((row) => row.kind === "remote-calls")
  // 41283 slice 2C: the status reads before the publication and the notice list the one chain ref and fetch nothing,
  // because the round still holds the chain it wrote last.
  expect(calls).toMatchObject({ unreadable: 0 })
  expect(calls).not.toHaveProperty("seam.noticeStatus.fetch")
  expect(calls).not.toHaveProperty("seam.publishStatus.fetch")
  expect(calls).not.toHaveProperty("seam.noticeHistory.fetch")
  // The merge step paid for no delivery: the entry never ran, and the round logged the row it queued instead.
  expect(existsSync(w.notifyLog)).toBe(false)
  const queued = logRecords(outcome).find((row) => row.kind === "notice-queued")
  expect(queued).toMatchObject({ branch: "task/notified-event", to: "recorder" })
  const journal = readPendingNotifies(w.workdir)
  expect(journal).toHaveLength(1)
  const row = journal[0]
  if (row === undefined) throw new Error("the merge round queued no notify row")
  expect(row).toMatchObject({ entry: "recorder", state: "queued" })

  // The sweep's drain delivers exactly once, off the round, and catches the chain up with the receipt.
  const drained = await drainPendingNotifies(
    {
      git: w.git,
      repo: w.work,
      targetSha: row.targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify: [{ name: "recorder", on: ["merged"], run: w.notifier }],
    },
    { record: (settled) => recordNotifyReceipt(store, "main", settled) },
  )
  expect(drained).toMatchObject({ delivered: 1, failed: 0, left: 0, unrecorded: 0 })
  expect(readFileSync(w.notifyLog, "utf8")).toContain('"record":"merged"')
  expect(messages(w)[0]?.endingId).toEqual(expect.any(String))
  expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(1)
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/notified-event") })).events()
  const merged = events.find((event) => event.type === "merged")
  expect(merged).toBeDefined()
  expect(events.find((event) => event.type === "notified")?.props).toEqual(
    expect.arrayContaining([
      ["For", merged?.id],
      ["To", "recorder"],
      ["Result", "delivered"],
    ]),
  )
  expect(await readStatus(store, "main", "task/notified-event")).toMatchObject({
    status: "merged",
    notices: {
      [`${merged?.id}:recorder`]: { for: merged?.id, to: "recorder", result: "delivered" },
    },
  })
  // A second sweep has nothing left to deliver: the journal row is settled and the entry ran once.
  expect(
    await drainPendingNotifies({
      git: w.git,
      repo: w.work,
      targetSha: row.targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify: [{ name: "recorder", on: ["merged"], run: w.notifier }],
    }),
  ).toMatchObject({ delivered: 0, failed: 0, left: 0, unrecorded: 0 })
  expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(1)
  // @failure 26272: notification teardown leaves its empty worktree parent behind.
  expect(runParents(w)).toEqual([])
})

/** @failure #41244 review: a receipt write that throws ran outside any guard, so it skipped every later row in the
 *   drain and no later drain retried the delivered row's receipt — the receipt was lost for good.
 * @level l3 @consumer queue operator and notified recipient
 */
it("a receipt write that throws leaves the receipt owed, never skips the row behind it, and is retried alone", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  // Two endings (one entry each), so a throw on the first row's receipt proves the row behind it still runs.
  const branches = ["task/throw-a", "task/throw-b"]
  for (const [index, branch] of branches.entries()) await submitCommit(w, branch, `throw-${index}.txt`)
  const entries = [{ name: "recorder", on: ["merged"] as const, run: w.notifier }]
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: entries, train: 2 })
  expect(outcome).toMatchObject({ exitCode: 0, merged: branches })
  const queued = readPendingNotifies(w.workdir)
  expect(queued.map((each) => each.branch)).toEqual(branches)
  const row = queued[0]
  if (row === undefined) throw new Error("the merge round queued no notify row")
  let threw = false
  const draining = drainPendingNotifies(
    {
      git: w.git,
      repo: w.work,
      targetSha: row.targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify: entries,
    },
    {
      record: async (settled) => {
        if (settled.branch === "task/throw-a" && !threw) {
          threw = true
          throw new Error("the change chain read failed mid-write")
        }
        return recordNotifyReceipt(store, "main", settled)
      },
    },
  )
  // The first row's thrown receipt is surfaced (loud), but only after the row behind it got its receipt.
  await expect(draining).rejects.toThrow(/the change chain read failed mid-write/u)
  expect(readPendingNotifies(w.workdir).find((each) => each.branch === "task/throw-a")).toMatchObject({
    state: "delivered",
    receipt: "pending",
  })
  expect(readPendingNotifies(w.workdir).find((each) => each.branch === "task/throw-b")?.receipt).toBe("recorded")
  expect(readFileSync(notifyDrainLogPath(w.workdir), "utf8")).toMatch(
    /"kind":"receipt".*"branch":"task\/throw-a".*"receipt":"pending"/u,
  )

  // The next drain retries the receipt alone: no second delivery, and the receipt lands.
  const second = await drainPendingNotifies(
    {
      git: w.git,
      repo: w.work,
      targetSha: row.targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify: entries,
    },
    { record: (settled) => recordNotifyReceipt(store, "main", settled) },
  )
  expect(second).toMatchObject({ delivered: 0, failed: 0, left: 0, unrecorded: 0 })
  expect(readPendingNotifies(w.workdir).find((each) => each.branch === "task/throw-a")?.receipt).toBe("recorded")
  // Each ending ran the entry once: the receipt retry made no second delivery.
  expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(2)
})

/** @failure hh 42523 (2026-12-08): three Hightea receipts were refused by the chain on every sweep and retried forever,
 *   ~22 s a sweep: a delivered row that kept its failed first attempt's Reason:, a Reason: spanning lines, and a row
 *   whose ending a later event had superseded. Each case below is one of those refusals.
 * @level l3 @consumer queue operator and notified recipient
 */
describe("a receipt the chain refused every sweep (42523)", () => {
  const mergedRow = async (branch: string) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    await submitCommit(w, branch, `${branch.replace(/\W/gu, "-")}.txt`)
    expect(await queueRun(await w.options({ exit: 0 }))).toMatchObject({ exitCode: 0, merged: [branch] })
    const row = readPendingNotifies(w.workdir)[0]
    if (row === undefined) throw new Error("the merge round queued no notify row")
    const as = (entry: string, extra: Partial<PendingNotifyRow>): PendingNotifyRow => ({
      ...row,
      entry,
      key: `${row.eventId}:${entry}`,
      ...extra,
    })
    return { store, row, as }
  }

  it("records a row delivered on its retry without the failed attempt's Reason:", async () => {
    const { store, as } = await mergedRow("task/receipt-retried")
    const retried = as("retried", { state: "delivered", result: "delivered", reason: "exit 1\nfirst attempt" })
    expect(await recordNotifyReceipt(store, "main", retried)).toBe("recorded")
    const notice = (await readStatus(store, "main", "task/receipt-retried")).notices?.[retried.key]
    expect(notice).toMatchObject({ result: "delivered" })
    expect(notice).not.toHaveProperty("reason")
  })

  it("records a failed row's Reason: spanning lines as one trimmed line", async () => {
    const { store, as } = await mergedRow("task/receipt-lines")
    const failed = as("failed", { state: "failed", result: "failed", reason: "  exit 42\n  stderr: refused \n" })
    expect(await recordNotifyReceipt(store, "main", failed)).toBe("recorded")
    expect((await readStatus(store, "main", "task/receipt-lines")).notices?.[failed.key]).toMatchObject({
      result: "failed",
      reason: "exit 42 stderr: refused",
    })
  })

  it("settles a row whose ending is no longer the change's last notifiable event as superseded", async () => {
    const { store, row } = await mergedRow("task/receipt-stale")
    const stale = "f".repeat(40)
    const superseded = { ...row, eventId: stale, key: `${stale}:${row.entry}` }
    expect(await recordNotifyReceipt(store, "main", superseded)).toBe("superseded")
    expect((await readStatus(store, "main", "task/receipt-stale")).notices?.[superseded.key]).toBeUndefined()
  })
})

/** @failure 27198: a run compared only receipts, so a newly declared entry was owed every past ending.
 * @level l0 @consumer queue notifier
 */
it("counts migrated endings as told and weighs fresh endings against their notify floor", () => {
  const id = "a".repeat(40)
  const other = "c".repeat(40)
  const at = new Date("2026-10-04T00:00:00.000Z")
  const ending = (endingId: string, time: Date) => ({ id: endingId, props: [["Time", time.toISOString()]] as const })
  const floor = (notBefore: Date, present: readonly string[] = []) => ({ notBefore, present: new Set(present) })
  const migrated = {
    id,
    props: [
      ["Time", at.toISOString()],
      ["Migrated-From", `refs/yrd/main/task/old@${"b".repeat(40)}`],
    ] as const,
  }
  const delivered = { [`${id}:recorder`]: { for: id, to: "recorder", result: "delivered" as const } }

  // A migrated ending was already told by the old queue, whatever its instant.
  expect(eventNoticeOwed(migrated, undefined, "recorder", floor(at))).toBe(false)
  // Floor−1ms is past; floor exactly, id absent from the tie set, is new; floor+1ms is new.
  expect(eventNoticeOwed(ending(id, new Date(at.getTime() - 1)), undefined, "recorder", floor(at))).toBe(false)
  expect(eventNoticeOwed(ending(id, at), undefined, "recorder", floor(at))).toBe(true)
  expect(eventNoticeOwed(ending(id, new Date(at.getTime() + 1)), undefined, "recorder", floor(at))).toBe(true)
  // An id named by the tie set was already stamped at the mint, so it is old.
  expect(eventNoticeOwed(ending(other, at), undefined, "recorder", floor(at, [other]))).toBe(false)
  // A receipt still closes the ending the floor would otherwise open.
  expect(eventNoticeOwed(ending(id, new Date(at.getTime() + 1)), delivered, "recorder", floor(at))).toBe(false)
})

/** @failure 27198: a declaration adding a notify entry in the SAME change as the snapshot replayed every past ending.
 * @level l3 @consumer queue operator and declaration author
 */
it("refuses the first notify snapshot when the declared names differ from the creation declaration", async () => {
  const w = await world({ notifyNames: ["recorder"] })
  await createWorldEventQueue(w)
  await submitCommit(w, "task/first-snapshot", "one.txt")
  const base = await w.options({ exit: 0 })

  await expect(
    queueRun({
      ...base,
      checks: [],
      notify: [
        { name: "recorder", on: ["merged"], run: w.notifier },
        { name: "latecomer", on: ["merged"], run: w.notifier },
      ],
    }),
  ).rejects.toThrow(/reviewed migration baseline/u)

  // The refusal happens before any delivery or merge, so nothing ran and nothing landed.
  expect(existsSync(w.notifyLog)).toBe(false)
  expect(
    await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/first-snapshot"),
  ).toMatchObject({ status: "queued" })
})

/** @failure 27198: a legacy queue (no recorded floors) whose current declaration EMPTIES notify skipped the migration
 * branch entirely because both name sets were empty, so a creation declaration that HAD names was never read and the
 * required loud mismatch refusal never fired (review-adhoc verdict 1ba23b17 D1).
 * @level l3 @consumer queue operator and declaration author
 */
it("refuses an empty first snapshot when the creation declaration named entries", async () => {
  const w = await world({ notifyNames: ["recorder"] })
  await createWorldEventQueue(w)
  await submitCommit(w, "task/empty-first", "one.txt")
  const base = await w.options({ exit: 0 })

  await expect(queueRun({ ...base, checks: [], notify: [] })).rejects.toThrow(/reviewed migration baseline/u)

  // The refusal happens before any delivery or merge, so nothing ran and nothing landed.
  expect(existsSync(w.notifyLog)).toBe(false)
  expect(
    await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/empty-first"),
  ).toMatchObject({ status: "queued" })
})

/** @failure 27198: a queue whose creation declaration was ALSO empty skipped the migration, so the valid EMPTY first
 * snapshot was never recorded; a name added later (change 2) was then judged against a missing baseline.
 * @level l3 @consumer queue operator and declaration author
 */
it("records a valid empty first snapshot when the creation declaration was also empty", async () => {
  const w = await world({ notifyNames: [] })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)

  const run = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: [] })
  expect(run.exitCode).toBe(0)
  // The empty snapshot IS the recorded baseline: defined and empty, not absent.
  expect((await readEventQueue(store, "main")).notifyFloors).toEqual({})
})

/** @failure 27198: the migration snapshot DROPPED a genuinely undelivered past ending instead of preserving it.
 * @level l3 @consumer notified recipient
 */
it("preserves an undelivered past ending on the first snapshot and never re-sends it", async () => {
  const w = await world({ notifyNames: ["recorder"] })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/undelivered", "one.txt")

  // First round is entered with NO notify option at all: it neither mints nor wipes a
  // floor and delivers nothing, so the ending is genuinely undelivered when the entry
  // appears. (An explicit empty declaration is NOT this state - D1' refuses it against a
  // creation declaration with names; see the refusal test above.)
  const silent = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(silent).toMatchObject({ exitCode: 0, merged: ["task/undelivered"] })
  expect(existsSync(w.notifyLog)).toBe(false)

  const recorder = { name: "recorder", on: ["merged" as const], run: w.notifier }
  const migrated = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: [recorder] })
  expect(migrated).toMatchObject({ exitCode: 0, merged: [] })
  await settleMergedNotices(w, [recorder])
  // The migration mints at the queue's created instant, so the owed ending is delivered once.
  expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(1)
  expect(Object.values((await readStatus(store, "main", "task/undelivered")).notices ?? {})).toMatchObject([
    { to: "recorder", result: "delivered" },
  ])

  // A later round with the same declaration is a no-op: no snapshot, no re-send.
  const again = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: [recorder] })
  expect(again).toMatchObject({ exitCode: 0, merged: [] })
  expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(1)
})

/** @failure 27198: a later-added notify entry was owed every ending the first snapshot had already passed.
 * @level l3 @consumer notified recipient
 */
it("mints a later-added notify entry at now instead of backfilling the passed endings", async () => {
  const w = await world({ notifyNames: ["recorder"] })
  await createWorldEventQueue(w)
  await submitCommit(w, "task/before-latecomer", "one.txt")
  const recorder = { name: "recorder", on: ["merged" as const], run: w.notifier }
  const first = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: [recorder] })
  expect(first).toMatchObject({ exitCode: 0, merged: ["task/before-latecomer"] })

  const latecomerLog = join(dirname(w.notifyLog), "latecomer.jsonl")
  const latecomer = { name: "latecomer", on: ["merged" as const], run: `cat >> ${latecomerLog}` }
  await submitCommit(w, "task/after-latecomer", "two.txt")
  const second = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: [recorder, latecomer] })
  expect(second).toMatchObject({ exitCode: 0, merged: ["task/after-latecomer"] })
  await settleMergedNotices(w, [recorder, latecomer])
  // 29697 row 2: the round that records a CHANGED notify set reads the queue chain under its caller's own name,
  // never `unattributed`, whose bar is its SHARE of `remote_ms` (@cto c6505435).
  expect(seamKeysNamed(second)).toContain("seam.notifyFloorsChainRead.ls-remote")

  // Exactly the new ending is delivered to the added entry; the passed one is never replayed.
  const lines = readFileSync(latecomerLog, "utf8").trim().split("\n")
  expect(lines).toHaveLength(1)
  expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
    record: "merged",
    change: expect.stringContaining("task/after-latecomer"),
  })
})

/** @failure 27198: removing the LAST notify entry skipped the snapshot, so re-adding it reused the stale floor and replayed the endings from the gap.
 * @level l3 @consumer queue operator and notified recipient
 */
it("records an empty notify-floors snapshot when the last entry is removed, so a re-added entry mints at now", async () => {
  const w = await world({ notifyNames: ["recorder"] })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const createdAt = new Date(Date.now() - 3_600_000)
  await createWorldEventQueue(w, w.target, createdAt)
  await submitCommit(w, "task/floor-reset", "one.txt")
  const base = await w.options({ exit: 0 })
  const recorder = { name: "recorder", on: ["merged" as const], run: w.notifier }

  const first = await queueRun({ ...base, checks: [], notify: [recorder] })
  expect(first.merged).toEqual(["task/floor-reset"])
  expect((await readEventQueue(store, "main")).notifyFloors?.recorder?.notBefore.getTime()).toBe(createdAt.getTime())

  // The operator removes the LAST entry: the run must WRITE the empty snapshot, not skip the write.
  await queueRun({ ...base, targetSha: await remoteTarget(w), checks: [], notify: [] })
  expect((await readEventQueue(store, "main")).notifyFloors).toEqual({})

  // Re-adding mints the entry at now, so an ending recorded during the gap is not owed.
  await submitCommit(w, "task/floor-readd", "two.txt")
  await queueRun({ ...base, targetSha: await remoteTarget(w), checks: [], notify: [recorder] })
  const floors = (await readEventQueue(store, "main")).notifyFloors
  expect(floors?.recorder?.notBefore.getTime()).toBeGreaterThan(createdAt.getTime())
})

/** @failure Migration replayed a pre-switch merge as a fresh notification every round.
 * @level l3 @consumer submitter and queue operator
 */
it("does not notify a migrated ending again", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const queueTip = await createWorldEventQueue(w)
  const chain = await openEvents({ ...store, ref: changesRef("main", "task/migrated-notice") })
  const source = `refs/yrd/main/task/migrated-notice@${w.target}`
  const migrated = (input: ReturnType<typeof changeInput>) => ({
    ...input,
    props: [...(input.props ?? []), ["Migrated-From", source] as const],
    keeps: [...new Set([...(input.keeps ?? []), w.target])],
  })
  await chain.append(
    [
      migrated(changeInput("opened", { queueTip, at: new Date(), commit: w.target, by: "@dev/2" })),
      migrated(changeInput("merged", { queueTip, at: new Date(), commit: w.target })),
    ],
    { expect: null },
  )

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [] })

  expect(outcome.exitCode).toBe(0)
  expect(existsSync(w.notifyLog)).toBe(false)
  expect((await chain.events()).map((event) => event.type)).toEqual(["opened", "merged"])
})

/** @failure A queue-owned stuck event could not retain a notice although the notifier received it.
 * @level l3 @consumer queue operator and notified recipient
 */
it("records a final notice for a stuck event while leaving the line stopped", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/stuck-notice", "one.txt")

  const outcome = await queueRun(await w.options({ exit: 2 }))

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/stuck-notice"] })
  expect(readFileSync(w.notifyLog, "utf8")).toContain('"record":"stuck"')
  expect(messages(w)[0]?.endingId).toEqual(expect.any(String))
  const change = await readStatus(store, "main", "task/stuck-notice")
  expect(change.status).toBe("stuck")
  expect(Object.values(change.notices ?? {})).toContainEqual(
    expect.objectContaining({ to: "recorder", result: "delivered" }),
  )
})

/** @failure A refused or exhausted notifier was retried forever because no final receipt settled its key.
 * @level l3 @consumer queue operator and notified recipient
 */
it("settles refused and finally failed event recipients once", async () => {
  const w = await world({ notifyNames: ["refuser", "unreachable"] })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/notice-final", "one.txt")
  const base = await w.options({ exit: 0 })
  const notify = [
    { name: "refuser", on: ["merged" as const], run: "printf 'recipient refused\\n'; exit 4" },
    { name: "unreachable", on: ["merged" as const], run: "echo 'temporary outage' >&2; exit 1" },
  ]

  const first = await queueRun({ ...base, checks: [], notify })

  expect(first).toMatchObject({ exitCode: 0, merged: ["task/notice-final"] })
  await settleMergedNotices(w, notify)
  const receipts = Object.values((await readStatus(store, "main", "task/notice-final")).notices ?? {})
  expect(receipts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ to: "refuser", result: "refused", reason: "recipient refused" }),
      expect.objectContaining({
        to: "unreachable",
        result: "failed",
        reason: expect.stringContaining("temporary outage"),
      }),
    ]),
  )
  // #41244: the entries ran in the drain, so the journal (not a round `message` row) names each answer.
  expect(readPendingNotifies(w.workdir)).toMatchObject([
    { entry: "refuser", state: "failed", result: "refused", reason: "recipient refused" },
    {
      entry: "unreachable",
      state: "failed",
      result: "failed",
      reason: expect.stringContaining("temporary outage"),
    },
  ])
  const second = await queueRun({ ...base, targetSha: await remoteTarget(w), checks: [], notify })
  expect(logRecords(second).filter((row) => row.kind === "message")).toHaveLength(0)
})

/** @failure An untold ending stayed silent after a crash, or its retry replaced immutable Time with the retry clock.
 * @level l3 @consumer notified recipient
 */
it("repairs an ending whose event notice was not yet recorded", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  // The queue is created BEFORE the backdated ending, so the migrate floor lets
  // that ending through: a floor recorded at `created` only suppresses endings
  // that predate the queue itself.
  await createWorldEventQueue(w, w.target, new Date(Date.now() - 120_000))
  await submitCommit(w, "task/notice-repair", "one.txt")
  const opened = await readStatus(store, "main", "task/notice-repair")
  if (opened.tip === undefined) throw new Error("submitted event has no tip")
  const ending = await appendChangeEvent(store, "main", "task/notice-repair", opened.tip, {
    type: "failed",
    at: new Date(Date.now() - 60_000),
    reason: "check failed before notice",
  })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/notice-repair") })).events()
  const endingTime = events.find((event) => event.id === ending)?.props.find(([key]) => key === "Time")?.[1]
  if (endingTime === undefined) throw new Error(`ending ${ending} has no Time`)
  const options = { ...(await w.options({ exit: 0 })), checks: [] }
  const firstAttempt = join(dirname(w.notifyLog), "first-notice-failed")

  const outcome = await queueRun({
    ...options,
    notify: [
      {
        name: "recorder",
        on: ["failed" as const],
        run: `${w.notifier}; if [ ! -e "${firstAttempt}" ]; then : > "${firstAttempt}"; exit 1; fi`,
      },
    ],
  })

  expect(outcome.merged).toEqual([])
  expect(readFileSync(w.notifyLog, "utf8")).toContain('"record":"failed"')
  expect(messages(w)).toHaveLength(2)
  expect(messages(w)[0]).toMatchObject({ endingId: ending, endedAt: endingTime })
  expect(messages(w)[1]).toMatchObject({ endingId: ending, endedAt: endingTime })
  const change = await readStatus(store, "main", "task/notice-repair")
  expect(change.notices?.[`${ending}:recorder`]).toMatchObject({ for: ending, result: "delivered" })
  await queueRun(options)
  expect(messages(w)).toHaveLength(2)
})

/** @failure An event queue could accept teardown while no executor exists for it.
 * @level l2 @consumer queue operator and declaration author
 */
it("refuses event teardown until an executor exists", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await expect(queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, teardown: "true" })).rejects.toThrow(
    /cannot run an event queue with teardown: this declaration feature has no event runner executor; remove teardown from \.yrd\.yml to run on an event queue/u,
  )
})

/** @failure A deferred change stayed in the queue but its submitter and supervisor never heard why (25741 P3).
 * @level l3 @consumer queue submitter and supervisor
 */
it("retains a deferred check, notifies both recipients once, and leaves it for the long tier", async () => {
  const w = await world({ notifyNames: ["submitter", "supervisor"] })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/deferred-event", "one.txt")
  const base = await w.options({ exit: 0 })
  const deferred = {
    ...base,
    notify: [
      { name: "submitter", on: ["deferred" as const], run: w.notifier },
      { name: "supervisor", on: ["deferred" as const], run: w.notifier },
    ],
    checks: [
      {
        ...base.checks[0]!,
        run: `echo 'YRD-CHECK-RESULT {"result":"deferred","reason":"projection exceeded","projectedMs":3600000,"boundMs":1800000}' && exit 3`,
      },
    ],
  }

  const outcome = await queueRun(deferred)
  expect(outcome).toMatchObject({ exitCode: 0, deferred: ["task/deferred-event"], merged: [] })
  // A check that projected past the normal bound keeps the long-tier wording (#43659 keeps this path apart from a
  // round that merely ran out of time).
  const longTexts = logRecords(outcome)
    .filter((row) => row.kind === "message")
    .map((row) => String(row.text))
  expect(longTexts.some((text) => text.includes("waits for long check"))).toBe(true)
  expect(longTexts.some((text) => text.includes("ran out of time"))).toBe(false)
  expect(messages(w)).toMatchObject([
    { record: "deferred", submitter: "@dev/2", projectedMs: 3_600_000, boundMs: 1_800_000 },
    { record: "deferred", submitter: "@dev/2", projectedMs: 3_600_000, boundMs: 1_800_000 },
  ])
  expect(Object.values((await readStatus(store, "main", "task/deferred-event")).notices ?? {})).toMatchObject([
    { to: "submitter", result: "delivered" },
    { to: "supervisor", result: "delivered" },
  ])
  expect(await readStatus(store, "main", "task/deferred-event")).toMatchObject({
    status: "queued",
    deferred: { check: "verify", phase: "merge", projectedMs: 3_600_000, boundMs: 1_800_000 },
  })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/deferred-event") })).events()
  const decision = events.find((event) => event.type === "deferred")
  expect(decision?.props).toEqual(
    expect.arrayContaining([
      ["Base", w.target],
      ["Config", "test-config"],
      ["Check", expect.stringMatching(/^verify exit=3 ms=\d+ result=deferred attempt=1 phase=merge log=/u)],
    ]),
  )
  const tip = (await readStatus(store, "main", "task/deferred-event")).tip
  const normal = await queueRun(deferred)
  expect(normal).toMatchObject({ exitCode: 0, merged: [], failed: [], stuck: [] })
  expect((await readStatus(store, "main", "task/deferred-event")).tip).toBe(tip)
  expect(messages(w)).toHaveLength(2)
})

/** @failure A deferred change could be ignored by the long tier or lose the declared check phase.
 * @level l3 @consumer queue operator and Gate E
 */
it("resumes a deferred event in the long tier with its declared phase retained", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/long-event", "one.txt")
  const base = await w.options({ exit: 0 })
  const checks = [
    {
      ...base.checks[0]!,
      long: { timeoutMs: 60_000 },
      run: 'if [ "$YRD_CHECK_TIER" = long ]; then exit 0; fi; echo \'YRD-CHECK-RESULT {"result":"deferred","reason":"outside normal window","projectedMs":60000,"boundMs":1000}\'; exit 3',
    },
  ]
  const first = await queueRun({ ...base, notify: undefined, checks })
  expect(first).toMatchObject({ exitCode: 0, deferred: ["task/long-event"] })

  const resumed = await queueRun({ ...base, notify: undefined, checks, tier: "long" })

  expect(resumed).toMatchObject({ exitCode: 0, merged: ["task/long-event"] })
  expect((await readStatus(store, "main", "task/long-event")).deferred).toBeUndefined()
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/long-event") })).events()
  expect(events.find((event) => event.type === "merging")?.props).toContainEqual([
    "Check",
    expect.stringMatching(/result=pass attempt=1 phase=merge tier=long/u),
  ])
})

/** @failure #43659 (@cto 61d044ca follow-up): a long-owned change stopped before its check in a LONG-tier round
 * lost its long ownership, so the next normal round took it only to project it back to the long tier — one wasted
 * round and a second notice.
 * @level l3 @consumer queue service and submitter
 */
it("a long-tier round that stops before its check keeps the change long-owned", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/long-stop", "one.txt")
  const base = await w.options({ exit: 0 })
  const checks = [
    {
      ...base.checks[0]!,
      long: { timeoutMs: 60_000 },
      run: 'if [ "$YRD_CHECK_TIER" = long ]; then exit 0; fi; echo \'YRD-CHECK-RESULT {"result":"deferred","reason":"outside normal window","projectedMs":60000,"boundMs":1000}\'; exit 3',
    },
  ]
  expect(await queueRun({ ...base, notify: undefined, checks })).toMatchObject({
    exitCode: 0,
    deferred: ["task/long-stop"],
  })

  // The long-tier round reads the pre-pick stop gate and the prepare gate before its check gate; both see the
  // window open, and it closes before the check.
  let tick = 0
  const stopped = await queueRun({
    ...base,
    notify: undefined,
    checks,
    tier: "long",
    stopAtMs: 1,
    now: () => (tick++ < 2 ? 0 : 2),
  })
  expect(stopped).toMatchObject({ exitCode: 0, deferred: ["task/long-stop"], merged: [] })
  const kept = await readStatus(store, "main", "task/long-stop")
  expect(kept.deferred).toMatchObject({ check: "verify", phase: "merge" })
  expect(kept.deferred?.stopTime).toBeUndefined()

  // The next ordinary round leaves it alone; its own check would only project it back to the long tier.
  const normal = await queueRun({ ...base, notify: undefined, checks })
  expect(normal).toMatchObject({ exitCode: 0, merged: [], deferred: [] })
  const after = await readStatus(store, "main", "task/long-stop")
  expect(after.tip).toBe(kept.tip)
  expect(after.deferred?.stopTime).toBeUndefined()

  // The long tier still owns it and lands it.
  const long = await queueRun({ ...base, notify: undefined, checks, tier: "long" })
  expect(long).toMatchObject({ exitCode: 0, merged: ["task/long-stop"] })
})

/** @failure A stop window that closed after selection still started a new event check.
 * @level l3 @consumer queue service and submitter
 */
it("records a queued deferral when the stop window closes before a check", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/window-event", "one.txt")
  const base = await w.options({ exit: 0 })
  let tick = 0

  // The round reads the clock at its pre-pick stop gate (#43240) and again as it prepares the change; both see the
  // window open, and it closes before the check.
  const outcome = await queueRun({
    ...base,
    notify: undefined,
    stopAtMs: 1,
    now: () => (tick++ < 2 ? 0 : 2),
  })

  expect(outcome).toMatchObject({ exitCode: 0, deferred: ["task/window-event"], merged: [] })
  expect((await readStatus(store, "main", "task/window-event")).deferred).toMatchObject({
    check: "verify",
    phase: "merge",
    // #43659: nothing ran, so there is no projection and the plain reason names the next round; no
    // empty `log ` fragment.
    stopTime: true,
    projectedMs: 0,
    boundMs: 0,
    reason: "the round ran out of time before this check started; the next round runs it",
  })
  expect((await readStatus(store, "main", "task/window-event")).deferred?.reason).not.toContain("log ")
  // The fabricated Check: row is a check that did not start, so it carries no empty `log=` field.
  const deferredEvents = await (await openEvents({ ...store, ref: changesRef("main", "task/window-event") })).events()
  const decision = deferredEvents.find((event) => event.type === "deferred")
  expect(decision?.props).toContainEqual([
    "Check",
    expect.stringMatching(/^verify exit=0 ms=0 result=deferred attempt=1 phase=merge$/u),
  ])
  expect(existsSync(w.startedLog)).toBe(false)

  // #43659: the next ordinary round takes the stop-time deferral again and runs the check; the nightly
  // long tier is not the cure.
  const next = await queueRun({ ...base, notify: undefined })
  expect(next).toMatchObject({ exitCode: 0, merged: ["task/window-event"] })
  expect(await readStatus(store, "main", "task/window-event")).toMatchObject({ status: "merged" })
  expect((await readStatus(store, "main", "task/window-event")).deferred).toBeUndefined()
  expect(existsSync(w.startedLog)).toBe(true)
})

/** @failure #43240: a round already past its stop time still picked a change before any check gate deferred it.
 * @level l3 @consumer queue operator draining by hand with --stop-after
 * The stop-window test above closes the window between pick and check; none starts a round already past it.
 */
it("a round that starts past its stop time picks nothing and leaves the change queued", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/late-event", "one.txt")
  const base = await w.options({ exit: 0 })

  const outcome = await queueRun({ ...base, notify: undefined, stopAtMs: 1, now: () => 2 })

  expect(outcome).toMatchObject({
    exitCode: 0,
    merged: [],
    deferred: [],
    failed: [],
    stopped: { says: "held this round: past the stop time (--stop-after/--stop-at)" },
  })
  expect((await readStatus(store, "main", "task/late-event")).status).toBe("queued")
  expect(existsSync(w.startedLog)).toBe(false)
})

/** @failure A temporary remote error stopped an event line without its one in-round retry.
 * @level l3 @consumer queue operator
 */
it("retries one remote-class event check failure before merging", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/retry-event", "one.txt")
  const marker = join(w.workdir, "remote-attempted")
  const base = await w.options({ exit: 0 })
  const run = `if [ ! -f '${marker}' ]; then : > '${marker}'; echo 'fatal: unable to access https://example.test/: The requested URL returned error: 502' >&2; exit 3; fi; exit 0`

  const outcome = await queueRun({ ...base, notify: undefined, checks: [{ ...base.checks[0]!, run }] })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/retry-event"] })
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "warning", reason: "retried", branch: "task/retry-event" }),
    ]),
  )
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/retry-event") })).events()
  expect(events.find((event) => event.type === "merging")?.props).toContainEqual([
    "Check",
    expect.stringMatching(/result=pass attempt=2 phase=merge/u),
  ])
})

/** @failure A second remote failure erased the first attempt and gave no durable retry evidence.
 * @level l3 @consumer queue operator and Gate E
 */
it("stops after two remote-class event check failures with both attempts retained", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/retry-stuck-event", "one.txt")
  const base = await w.options({ exit: 0 })
  const run = "echo 'fatal: unable to access https://example.test/: The requested URL returned error: 502' >&2; exit 3"

  const outcome = await queueRun({ ...base, notify: undefined, checks: [{ ...base.checks[0]!, run }] })

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/retry-stuck-event"] })
  const events = await (await openEvents({ ...store, ref: changesRef("main", "task/retry-stuck-event") })).events()
  const stuck = events.find((event) => event.type === "stuck")
  expect(stuck?.props).toContainEqual(["Retried", "1"])
  expect(stuck?.props.filter(([key]) => key === "Check")).toEqual([
    ["Check", expect.stringMatching(/result=stuck attempt=1 phase=merge/u)],
    ["Check", expect.stringMatching(/result=stuck attempt=2 phase=merge/u)],
  ])
})

/** @failure A local render failure after a successful own event append was misreported as a rival discard.
 * @level l3 @consumer queue operator
 */
it("keeps a local post-append error loud after an event ending lands", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/own-append", "one.txt")
  const options = await w.options({ exit: 1 })

  await expect(
    queueRun({
      ...options,
      notify: undefined,
      render: (record) => {
        if (record.kind === "change" && record.decision === "failed") throw new Error("local post-append witness")
      },
    }),
  ).rejects.toThrow(/local post-append witness/u)
  expect((await readStatus(store, "main", "task/own-append")).status).toBe("failed")
})

/** @failure 42228 (queue 30 s phase 0(g2)): every merged round pushed its verifying and checking events separately
 * (95 live hh-dev rounds 12-08, checkingWrite 3.6 s median), where the 2B plan had them as one push of two events.
 * @level l3 @consumer the queue operator's round time
 * The events test proves the pair is one push; only a round shows it writes the pair that way.
 */
it("publishes a round's verifying event only together with its checking event", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/pair", "pair.txt")
  const hot = changesRef("main", "task/pair")
  const pushed: string[] = []
  using _backend = beforeGitomicPublish(async (_repo, updates) => {
    for (const update of updates) if (update.ref === hot && update.oid !== null) pushed.push(update.oid)
  })
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/pair"] })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const status = await readStatus(store, "main", "task/pair")
  const events = await readChangeEvents(store, "main", "task/pair", status.tip!)
  const verifying = events.find((event) => event.type === "verifying")
  const checking = events.find((event) => event.type === "checking")
  expect(verifying, "the round wrote a verifying event").toBeDefined()
  expect(pushed, "checking was pushed").toContain(checking?.id)
  expect(pushed, "verifying was never a push of its own").not.toContain(verifying?.id)
})

/** @failure 42942 (queue 30 s phase 0(g5)): the round's numbered verifying push took 10.2 s median against 4.1 s for
 * an unnumbered push of the same size, and no row said where the other 6 s went: the trace2 capture reads blank
 * (#42237) and the push runs through Gitomic, which no row times.
 * @level l3 @consumer the #42942 live breakdown and @cto's exact-head GO (read, stage, push per call)
 */
it("splits the round's numbered verifying push into its read, its staging and its push", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/split", "split.txt")
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/split"] })
  const splits = logRecords(outcome).filter((row) => row.kind === "remote-split")
  expect(splits, "one split row, for the round's one numbered append").toHaveLength(1)
  // #42942 slice 2 (8de2c40b part 2): the round's opening read brought the run index along, so the numbered append
  // makes no read of its own; it read the queue with the index here before (reads: 1).
  expect(splits[0]).toMatchObject({ site: "verifyingWrite", reads: 0, readMs: 0, prepares: 1 })
  for (const field of ["stageMs", "pushMs"]) expect(splits[0]?.[field]).toBeGreaterThanOrEqual(0)
  // #42942 slice 3 (@cto db3474e3): the staging names its backend calls, so the next cut aims at the one that costs.
  const local = (splits[0]?.local ?? []) as readonly string[]
  for (const entry of local) expect(entry, "method:ms:calls").toMatch(/^[A-Za-z]+:\d+:[1-9]\d*$/u)
  const names = local.map((entry) => entry.split(":")[0])
  expect(names, "the staged event's commit write is timed").toContain("writeCommit")
  expect(names, "publish is the push, never staging").not.toContain("publish")
})

/** @failure 42942 slice 2 (@cto 728bafae): a numbered append staged on the queue and run-index tips the round read at
 * open would let a foreign queue append made since then go through unseen, because the numbered push leased only the
 * change ref and the run-index ref.
 * @level l3 @consumer the queue operator: a run's first queue tip, and a queue event nobody's push overwrites unseen
 */
it("refuses a numbered append staged at open when the queue moved since, and retries it on a fresh read", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/moved-queue", "moved.txt")
  const indexRef = `${queueRefPrefix("main")}/runs`
  let foreign: string | undefined
  using _backend = beforeGitomicPublish(async (_repo, updates) => {
    if (foreign !== undefined || !updates.some((update) => update.ref === indexRef)) return
    foreign = "writing"
    // Another writer appends to the queue between the round's open and its numbered push.
    await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "foreign", at: new Date() })
    await writeQueueEvent(store, "main", { type: "resumed", by: "operator", reason: "foreign", at: new Date() })
    foreign = (await gitIn(w.remote)(["rev-parse", queueRef("main")])).trim()
  })
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  expect(foreign, "the foreign queue append ran before the numbered push").toMatch(/^[0-9a-f]{40}/u)
  const split = logRecords(outcome).find((row) => row.kind === "remote-split")
  // The push leased the queue ref at the tip read at open, so it refused, and the retry read both refs afresh.
  expect(split).toMatchObject({ site: "verifyingWrite", prepares: 2 })
  const events = await (await openEvents({ ...store, ref: queueRef("main") })).events()
  expect(
    events.some((event) => event.id === foreign),
    "the foreign queue append survived",
  ).toBe(true)
  const run = await lookupRunIndex(store, "main", 1)
  expect(run.kind === "known" ? run.record.firstQueueTip : undefined, "the retried entry records the fresh tip").toBe(
    foreign,
  )
})

/** @failure 41283 slice 2B: a round held each change chain from its own last append and still read the queue ref
 * and fetched the chain before every later append, three remote round trips for one leased push.
 * @level l3 @consumer the queue operator's round time: state writes were 33 s of a 145 s round
 * The events tests prove an append on a held chain is one push; only a round shows it hands its held chains over.
 */
it("fetches a change's chain for none of the round's appends, the first one included (41355)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/held", "held.txt")
  const hot = changesRef("main", "task/held")
  let fetches = 0
  using _backend = beforeGitomicPublish(
    async () => {},
    async (_repo, refs) => {
      if (Array.isArray(refs) && refs[0] === hot) fetches++
    },
  )
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/held"] })
  // One merged change: only the reads the round makes outside its appends are left. Each later append of the round
  // (checking, merging) fetched this chain once more before 2B, the status read before the publication fetched it
  // again before 2C, and the first (numbered) append fetched it before #41355 seeded the round from prePick.
  expect(fetches).toBe(2)
})

/** @failure 42230 (queue-30s phase 0(g4)): the round open fetched the queue ref, then fetched every change chain in a
 * second call: roundOpen 6.0 s and prePick 12.2 s medians over 264 hh-dev rounds, each fetch paying its own listing and
 * its own confirming listing. Only the override clock ran between them, and it re-reads the ops itself.
 * @level l3 @consumer the queue operator's round time
 * The events tests see one reader at a time; only a round shows the two reads became one call.
 */
it("fetches the queue ref beside the change chains in one call at round open (42230)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/one-open", "one-open.txt")
  const calls: string[][] = []
  using _backend = beforeGitomicPublish(
    async () => {},
    async (_repo, refs) => {
      calls.push(typeof refs === "string" ? [refs] : [...refs])
    },
  )
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/one-open"] })
  const opening = calls.find((refs) => refs.includes(queueRef("main")))
  expect(opening, JSON.stringify(calls)).toEqual(expect.arrayContaining([changesRef("main", "task/one-open")]))
  // The chain read is that call: no call before the pick fetches the chain on its own.
  expect(calls.indexOf(opening!), JSON.stringify(calls)).toBe(
    calls.findIndex((refs) => refs.includes(changesRef("main", "task/one-open"))),
  )
  const remote = logRecords(outcome).filter((row) => row.kind === "remote")
  const openingTimings = remote.filter((row) => row.site === "roundOpen")
  expect(openingTimings).toEqual([expect.objectContaining({ fetchMs: expect.any(Number), walkMs: expect.any(Number) })])
  expect(openingTimings[0]?.fetchMs).toBeGreaterThanOrEqual(0)
  expect(openingTimings[0]?.walkMs).toBeGreaterThanOrEqual(0)
  expect(remote.map((row) => row.site)).not.toContain("prePick")
})

/** @failure 42230 (@cto 29b0cf3a): every round walked every change chain ever submitted, hot and archived: 16,976 on
 * hh-dev, 16,867 of them ended, the walk alone 4.8 s and 287 MB. The archive that would shrink it ran by hand only.
 * @level l3 @consumer the queue operator's round time
 * The events tests prove the selection and the move; only a round shows it archives what it read and reads no archive.
 */
it("archives the ended chains it read once they are a week old, and never reads the archive (42230)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const origin = gitIn(w.remote)
  await submitCommit(w, "task/old-ending", "old-ending.txt")
  expect(await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })).toMatchObject({
    exitCode: 0,
    merged: ["task/old-ending"],
  })
  // Eight days on, the next round archives that ending while it merges a new change.
  await submitCommit(w, "task/week-on", "week-on.txt")
  const later = Date.now() + 8 * 86_400_000
  // @cto 239efcf4: the archive runs last, so the merge's writes never wait on it.
  const published: string[][] = []
  let archiving: Awaited<ReturnType<typeof queueRun>>
  {
    using _order = beforeGitomicPublish(async (_repo, updates) => {
      published.push(updates.map(({ ref }) => ref))
    })
    archiving = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, now: () => later })
  }
  expect(archiving).toMatchObject({ exitCode: 0, merged: ["task/week-on"] })
  const archivePublish = published.findIndex((refs) => refs.some((ref) => ref.startsWith("refs/yrd-archive/")))
  expect(archivePublish, JSON.stringify(published)).toBe(published.length - 1)
  const mergeWrites = published.flatMap((refs, index) =>
    refs.includes(changesRef("main", "task/week-on")) ? [index] : [],
  )
  expect(mergeWrites.length, JSON.stringify(published)).toBeGreaterThan(0)
  expect(Math.max(...mergeWrites)).toBeLessThan(archivePublish)
  expect(logRecords(archiving).find((row) => row.subject === "round-archived")).toMatchObject({ moved: 1, eligible: 1 })
  expect(await refAt(origin, changesRef("main", "task/old-ending"))).toBeUndefined()
  expect(await refAt(origin, "refs/yrd-archive/main/task/old-ending")).toEqual(expect.any(String))
  // The next round reads only live chains: the archive is never read as a prefix, and an archived chain never at all.
  // A branch the round works still reads its own cold ref by name, as a resubmit after archiving needs.
  await submitCommit(w, "task/after-archive", "after-archive.txt")
  const calls: string[][] = []
  using _backend = beforeGitomicPublish(
    async () => {},
    async (_repo, refs) => {
      calls.push(typeof refs === "string" ? [refs] : [...refs])
    },
  )
  const reading = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  expect(reading).toMatchObject({ exitCode: 0, merged: ["task/after-archive"] })
  const archiveReads = calls.flat().filter((ref) => ref.startsWith("refs/yrd-archive/"))
  expect(archiveReads, JSON.stringify(calls)).toEqual(
    archiveReads.map(() => "refs/yrd-archive/main/task/after-archive"),
  )
  expect(logRecords(reading).some((row) => row.subject === "round-archived")).toBe(false)
})

/** @failure 42230 (@cto 29b0cf3a): the archive must never cost the round its merge. A move refused because the queue
 * moved under its lease is said once in the round's record, moves nothing, and the round goes on.
 * @level l3 @consumer the queue operator; a round whose housekeeping failed still merges
 */
it("goes on with its merge when its archive move is refused, and says so once (42230)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const origin = gitIn(w.remote)
  await submitCommit(w, "task/old-refused", "old-refused.txt")
  await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  await submitCommit(w, "task/still-merges", "still-merges.txt")
  let refused = 0
  using _backend = beforeGitomicPublish(async (_repo, updates) => {
    if (updates.some(({ ref }) => ref.startsWith("refs/yrd-archive/"))) {
      refused++
      throw new Error("fixture refuses the archive publish")
    }
  })
  const later = Date.now() + 8 * 86_400_000
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, now: () => later })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/still-merges"] })
  expect(refused).toBe(1)
  const failures = logRecords(outcome).filter((row) => row.subject === "round-archive-failed")
  expect(failures).toHaveLength(1)
  expect(failures[0]).toMatchObject({
    kind: "warning",
    eligible: 1,
    reason: expect.stringContaining("fixture refuses"),
  })
  expect(await refAt(origin, changesRef("main", "task/old-refused"))).toEqual(expect.any(String))
  expect(await refAt(origin, "refs/yrd-archive/main/task/old-refused")).toBeUndefined()
})

/**
 * How long the fixtures below make one archive publish take: the round lock is held until a round returns, so a round
 * that waits this out holds the next lock taker (`yrd merge`, the service's next round) for as long.
 */
const SLOW_ARCHIVE_MS = 20_000

/**
 * A publish hook that makes every archive publish wait {@link SLOW_ARCHIVE_MS} and counts it; `also` sees every
 * other publish first.
 */
function slowArchive(also?: (updates: readonly RefUpdate[]) => Promise<void>): { archives: () => number } & Disposable {
  let archives = 0
  const hook = beforeGitomicPublish(async (_repo, updates) => {
    if (updates.some(({ ref }) => ref.startsWith("refs/yrd-archive/"))) {
      archives++
      await new Promise((resolve) => setTimeout(resolve, SLOW_ARCHIVE_MS))
      return
    }
    await also?.(updates)
  })
  return { archives: () => archives, [Symbol.dispose]: () => hook[Symbol.dispose]() }
}

/**
 * @failure hh #43238: on hh-dev every round that merged ran its #42230 archive under the round lock, ~80 s for 500
 *   chains, with changes still waiting; a by-hand `yrd merge` on the paused line (12-09 17:13 PST) waited 47 s for
 *   the service round's archive, then ran 83 s of archive in its own round.
 * @level l3 @consumer an operator's `yrd merge`, and the service's next round, waiting for the round lock
 * The other archive tests merge their last waiting change, so their rounds are idle and must archive.
 */
it("defers its archive while a change waits, so the round lock is not held for it (hh #43238)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const origin = gitIn(w.remote)
  await submitCommit(w, "task/old-waiting", "old-waiting.txt")
  await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  await submitCommit(w, "task/merges-now", "merges-now.txt")
  await submitCommit(w, "task/still-waits", "still-waits.txt")
  // Owed for half a day: under the starvation warning, so the deferral is an observation.
  const later = Date.now() + 7.5 * 86_400_000
  using slow = slowArchive()
  const started = Date.now()
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, now: () => later, train: 1 })
  const tookMs = Date.now() - started
  // The instrument: this round merged one change and left one waiting.
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/merges-now"] })
  expect(outcome.waiting?.map(({ branch }) => branch)).toEqual(["task/still-waits"])
  expect(slow.archives(), `round took ${String(tookMs)} ms`).toBe(0)
  expect(tookMs).toBeLessThan(SLOW_ARCHIVE_MS)
  expect(logRecords(outcome).find((row) => row.subject === "round-archive-deferred")).toMatchObject({
    kind: "observation",
    reason: "1 change(s) wait",
  })
  expect(logRecords(outcome).some((row) => row.subject === "round-archived")).toBe(false)
  // Deferred, not dropped: the ended chain is still live for the next idle round to archive.
  expect(await refAt(origin, changesRef("main", "task/old-waiting"))).toEqual(expect.any(String))
}, 90_000)

/**
 * @failure hh #43238: the dev queue was paused at 17:13:00 while a service round ran; the round went on to its ~80 s
 *   archive under the round lock, and the paused line's `yrd merge` waited it out.
 * @level l3 @consumer an operator's `yrd merge` on a paused line
 * The pause tests above assert what a pause does to the merge; none has an archive due in that round.
 */
it("defers its archive when a pause lands mid-round (hh #43238)", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const origin = gitIn(w.remote)
  await submitCommit(w, "task/old-paused", "old-paused.txt")
  await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  await submitCommit(w, "task/pause-lands", "pause-lands.txt")
  const later = Date.now() + 7.5 * 86_400_000
  let paused: string | undefined
  // The pause lands as the round goes to publish its merge: after the round read the line, before its archive.
  using slow = slowArchive(async (updates) => {
    if (paused !== undefined || !updates.some(({ ref }) => ref === "refs/heads/main")) return
    paused = await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "hold", at: new Date() })
  })
  const started = Date.now()
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, now: () => later })
  const tookMs = Date.now() - started
  expect(paused).toBeDefined()
  expect(outcome).toMatchObject({ exitCode: 0, merged: [], stopped: { ring: "pause" } })
  expect(slow.archives(), `round took ${String(tookMs)} ms`).toBe(0)
  expect(tookMs).toBeLessThan(SLOW_ARCHIVE_MS)
  expect(logRecords(outcome).find((row) => row.subject === "round-archive-deferred")).toMatchObject({
    kind: "observation",
    reason: "the pause ring stopped this round",
  })
  expect(await refAt(origin, changesRef("main", "task/old-paused"))).toEqual(expect.any(String))
}, 90_000)

/**
 * @failure hh #43238 review (@cto 34da7a73): with the archive deferred while anything waits, a line busy for days
 *   would defer it for ever, silently, while the backlog grows (11k chains on hh-dev on 12-09).
 * @level l3 @consumer the coordination watch, matching the warning line
 * The deferral tests above see one deferral; only rounds in a row show the warning, its count and its hourly repeat.
 */
it("warns once an hour when the archive it defers has owed a chain for over a day (hh #43238)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/old-starved", "old-starved.txt")
  await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  // Nine days on, the old ending is owed for two days, and every round leaves a change waiting.
  const later = Date.now() + 9 * 86_400_000
  await submitCommit(w, "task/busy-one", "busy-one.txt")
  await submitCommit(w, "task/busy-two", "busy-two.txt")
  const first = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, now: () => later, train: 1 })
  expect(first.waiting?.map(({ branch }) => branch)).toEqual(["task/busy-two"])
  const warned = logRecords(first).filter((row) => row.subject === "round-archive-deferred")
  expect(warned).toEqual([
    expect.objectContaining({
      kind: "warning",
      rounds: 1,
      eligible: 1,
      message: expect.stringMatching(/^archive deferred since \d{4}-\d\d-\d\dT[\d:.]+Z, 1 rounds; backlog 1$/u),
    }),
  ])
  // The since is when the oldest owed chain came due: two days before the round's clock, not the round's own time.
  const since = Date.parse(String(warned[0]!.since))
  expect(later - since).toBeGreaterThan(24 * 3_600_000)
  // Ten minutes later, still busy: the deferral counts the round and stays an observation until the hour is up.
  await submitCommit(w, "task/busy-three", "busy-three.txt")
  const second = await queueRun({
    ...(await w.options({ exit: 0 })),
    notify: undefined,
    now: () => later + 10 * 60_000,
    train: 1,
  })
  expect(second.waiting?.length).toBe(1)
  expect(logRecords(second).filter((row) => row.subject === "round-archive-deferred")).toEqual([
    expect.objectContaining({ kind: "observation", rounds: 2, since: warned[0]!.since }),
  ])
}, 120_000)

/** @failure 42230 review F3 (@cto 5262b5a3): a read-back failure AFTER the archive publish landed was logged as a
 * warning and the round went on, while the error itself said "stop and page the queue owner": the refs had already
 * moved, and the hot-only rounds after it never look at them again.
 * @level l3 @consumer the queue operator; a moved but unconfirmed archive must not pass as housekeeping noise
 */
it("fails the run, naming what moved, when the archive lands but its read-back fails (42230 F3)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const origin = gitIn(w.remote)
  await submitCommit(w, "task/old-unread", "old-unread.txt")
  await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
  await submitCommit(w, "task/merges-first", "merges-first.txt")
  let archived = false
  let readbackFailed = false
  using _backend = beforeGitomicPublish(
    async (_repo, updates) => {
      if (updates.some(({ ref }) => ref.startsWith("refs/yrd-archive/"))) archived = true
    },
    undefined,
    undefined,
    async (_repo, prefix) => {
      // Only the archive's read-back: the first full listing after its publish landed.
      if (archived && prefix === "refs/" && !readbackFailed) {
        readbackFailed = true
        throw new Error("fixture origin readback unavailable")
      }
      return undefined
    },
  )
  const later = Date.now() + 8 * 86_400_000
  let failure: unknown
  try {
    await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, now: () => later })
  } catch (error) {
    failure = error
  }
  expect(String(failure)).toContain("round archive published but its read-back failed")
  expect(String(failure)).toContain("archive-custody-readback")
  // The round tells this failure by its type, so a reworded message cannot turn the loud path back into a warning.
  expect(isArchiveReadbackFailure(failure)).toBe(true)
  expect(String(failure)).toContain("refs/yrd-archive/main/task/old-unread")
  // The round's own work came first and is on origin; the archive move it could not confirm is there too.
  expect(await refAt(origin, "refs/heads/main")).toEqual(expect.any(String))
  expect(await refAt(origin, "refs/yrd-archive/main/task/old-unread")).toEqual(expect.any(String))
  expect(await refAt(origin, changesRef("main", "task/old-unread"))).toBeUndefined()
})

/** @failure queue-30s phase 0(d)+(g): a round's remote calls outside its timed steps left no time in the journal
 * (13 to 17 a merged member on the Hightea queue), the failed notice among them, and the round listed the remote
 * three times at its start and once more per train member.
 * @level l3 @consumer the queue operator reading where a round's minutes went
 * No narrower test sees the round's own journal rows or how many listings one round asks for.
 */
it("times every remote call outside a step, and lists the remote once for the whole train", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const members = ["task/timed-0", "task/timed-1"]
  for (const [index, branch] of members.entries()) await submitCommit(w, branch, `timed-${index}.txt`)

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), train: 4 })
  expect(outcome).toMatchObject({ exitCode: 0, merged: members })
  const remote = logRecords(outcome).filter((row) => row.kind === "remote")
  expect(remote.length).toBeGreaterThan(0)
  for (const row of remote) {
    expect(row).toMatchObject({ site: expect.any(String), start: expect.any(String), ms: expect.any(Number) })
    expect(Number.isNaN(Date.parse(String(row.start)))).toBe(false)
    expect(Number(row.ms)).toBeGreaterThanOrEqual(0)
  }
  const sites = remote.map((row) => row.site)
  expect(sites.filter((site) => site === "roundListing")).toHaveLength(1)
  // Slice 2 made the pre-pick read one call; 42230 made it part of the round-open read.
  expect(sites.filter((site) => site === "roundOpen")).toHaveLength(1)
  expect(sites).not.toContain("prePick")
  // The listing answered each of these; a branch it did not hold would still be probed live.
  for (const gone of ["lineAdvertise", "targetRead", "branchHeadsRepair", "branchPresence"]) {
    expect(sites).not.toContain(gone)
  }

  const other = await world()
  await createWorldEventQueue(other)
  const failing = "task/timed-fails"
  await submitCommit(other, failing, "one.txt")
  const failed = await queueRun(await other.options({ exit: 1 }))
  expect(failed).toMatchObject({ exitCode: 1, failed: [failing] })
  expect(logRecords(failed).filter((row) => row.kind === "remote" && row.site === "notify.failed")).toEqual([
    expect.objectContaining({ branch: failing, ms: expect.any(Number) }),
  ])
}, 60_000)

/** @failure A local failure after the merged event was mistaken for a rival tip move. And (#41244, replacing
 *  queue-30s phase 0(b)): the merged notice runs after the merge's own record, so a round that dies before queueing
 *  leaves it owed, and the next round's sweep queues it once for the drain to deliver.
 * @level l3 @consumer queue operator and notified recipient
 */
it("keeps a local post-merge error loud, and the next round sends the notice the dead round owed", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/own-notice", "one.txt")
  const options = await w.options({ exit: 0 })

  await expect(
    queueRun({
      ...options,
      checks: [],
      render: (record) => {
        if (record.kind === "merge") throw new Error("local post-notice witness")
      },
    }),
  ).rejects.toThrow(/local post-notice witness/u)
  const change = await readStatus(store, "main", "task/own-notice")
  expect(change.status).toBe("merged")
  expect(Object.values(change.notices ?? {})).toEqual([])
  const next = await queueRun({ ...(await w.options({ exit: 0 })), checks: [] })
  expect(next.exitCode).toBe(0)
  expect(pendingNotifies(w.workdir).length).toBe(1)
  await settleMergedNotices(w)
  const swept = await readStatus(store, "main", "task/own-notice")
  expect(Object.values(swept.notices ?? {})).toContainEqual(expect.objectContaining({ result: "delivered" }))
  const again = await queueRun({ ...(await w.options({ exit: 0 })), checks: [] })
  expect(logRecords(again).filter((row) => row.kind === "message")).toEqual([])
  expect(pendingNotifies(w.workdir)).toEqual([])
})

/** The queue checks a four-change tip once and lands all four receipts with that exact tip. */
it("checks the combined tip once and lands all four distinct merges atomically", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branches = ["task/train-a", "task/train-b", "task/train-c", "task/train-d"]
  const heads: string[] = []
  for (const [index, branch] of branches.entries()) {
    heads.push(await submitCommit(w, branch, `train-${index}.txt`))
  }

  const targetPublications: ReadonlyArray<RefUpdate>[] = []
  const publication = beforeGitomicPublish(async (_repo, updates) => {
    if (updates.some(({ ref }) => ref === "refs/heads/main")) targetPublications.push(updates)
  })
  let outcome: QueueRunOutcome
  try {
    outcome = await queueRun({ ...(await w.options({})), train: 4 })
  } finally {
    publication.mockRestore()
  }

  const warnings = logRecords(outcome).filter(
    (row) => row.kind === "warning" || row.subject === "train-suffix-deferred",
  )
  expect(outcome, JSON.stringify(warnings, null, 2)).toMatchObject({
    exitCode: 0,
    merged: branches,
    failed: [],
    stuck: [],
    deferred: [],
  })
  expect(
    warnings.filter(
      (row) =>
        typeof row.subject === "string" &&
        ["queue-round-write-retry", "queue-notified-retry", "queue-lease-lost"].includes(row.subject),
    ),
  ).toEqual([])
  const checkLines = readFileSync(w.checkLog, "utf8").trim().split("\n")
  expect(checkLines).toHaveLength(1)
  expect(checkLines[0]).toContain(`candidate=${outcome.target} base=${w.target}`)
  expect(targetPublications).toHaveLength(1)
  expect(targetPublications[0]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ref: "refs/heads/main", expect: w.target, oid: outcome.target }),
      ...branches.map((branch) => expect.objectContaining({ ref: changesRef("main", branch) })),
    ]),
  )
  // #41244 (replacing queue-30s phase 0(b)'s in-memory hold): every member's notice is queued on the journal, in
  // merge order, and nothing is delivered inside the round.
  const rows = logRecords(outcome)
  expect(rows.filter((row) => row.kind === "step" && row.name === "notify")).toEqual([])
  expect(rows.filter((row) => row.kind === "notice-queued").map((row) => row.branch)).toEqual(branches)
  expect(pendingNotifies(w.workdir).map((row) => row.branch)).toEqual(branches)
  const journals = readJournals(dirname(outcome.log), { runIds: [outcome.run] })
  await settleMergedNotices(w)
  let parent = w.target
  for (const [index, branch] of branches.entries()) {
    const change = await readStatus(store, "main", branch)
    expect(change).toMatchObject({ status: "merged", commit: heads[index], run: outcome.run })
    const candidate = change.candidate
    if (candidate === undefined) throw new Error(`${branch} lost its checked candidate`)
    const parents = (await w.git(["show", "-s", "--format=%P", candidate])).trim().split(" ")
    expect(parents).toEqual([parent, heads[index]])
    expect(journals.runs.get(journalKey(branch, heads[index]!))).toMatchObject([
      {
        branch,
        head: heads[index],
        id: outcome.run,
        base: parent,
        merge: candidate,
      },
    ])
    expect(Object.values(change.notices ?? {})).toContainEqual(expect.objectContaining({ result: "delivered" }))
    parent = candidate
  }
  expect(await remoteTarget(w)).toBe(parent)
  expect(outcome.target).toBe(parent)
  expect(
    logRecords(outcome)
      .filter((record) => record.kind === "merge")
      .map((record) => record.branch),
  ).toEqual(branches)
  expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(branches.length)
})

it.each([0, 2])(
  "a red combined check falls back to serial and names the failure at slot %i",
  async (failedSlot) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branches = ["task/train-a", "task/train-b", "task/train-c", "task/train-d"]
    for (const [index, branch] of branches.entries()) {
      await submitCommit(w, branch, index === failedSlot ? "one.txt" : `train-${index}.txt`)
    }
    const failedBranch = branches[failedSlot]!
    const passingBranches = branches.filter((branch) => branch !== failedBranch)
    const publishedTips: string[] = []
    using _publication = beforeGitomicPublish(async (_repo, updates) => {
      const main = updates.find(({ ref }) => ref === "refs/heads/main")
      if (main?.oid === undefined || main.oid === null) return
      expect(readFileSync(w.checkLog, "utf8").trim().split("\n").length).toBeGreaterThan(1)
      expect((await w.git(["ls-tree", "--name-only", main.oid, "one.txt"])).trim()).toBe("")
      publishedTips.push(main.oid)
    })

    const outcome = await queueRun({ ...(await w.options({ exit: 1 })), train: 4 })

    expect(outcome).toMatchObject({
      exitCode: 1,
      merged: passingBranches,
      failed: [failedBranch],
      stuck: [],
      deferred: [],
    })
    expect((await readStatus(store, "main", failedBranch)).reason).toContain("verify failed (exit 1;")
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ kind: "observation", subject: "combined-check-failed", base: w.target }),
    )
    expect(publishedTips).toHaveLength(passingBranches.length)
    let base = w.target
    for (const branch of passingBranches) {
      const change = await readStatus(store, "main", branch)
      expect(change.status).toBe("merged")
      expect((await w.git(["show", "-s", "--format=%P", change.candidate!])).trim().split(" ")[0]).toBe(base)
      base = change.candidate!
    }
    expect(await remoteTarget(w)).toBe(base)
    expect(outcome.target).toBe(base)
  },
  60_000,
)

it("uses the advancing landed target for every serial fallback check and receipt", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const service = "task/train-service"
  const web = "task/train-web"
  await submitCommit(w, service, "service.txt")
  await submitCommit(w, web, "web.txt")
  const options = await w.options({})
  const bases = join(w.workdir, "check-bases")
  const outcome = await queueRun({
    ...options,
    train: 4,
    checks: [
      {
        name: "scoped",
        on: ["merge"],
        run: `printf '%s\n' "$YRD_BASE_SHA" >> ${JSON.stringify(bases)}; if test -f service.txt && test -f web.txt; then exit 1; fi`,
      },
    ],
  })
  expect(outcome).toMatchObject({ exitCode: 1, merged: [service], failed: [web] })
  expect(readFileSync(bases, "utf8").trim().split("\n")).toEqual([w.target, w.target, outcome.target])
  const rejected = await readStatus(store, "main", web)
  expect(rejected.reason).toContain("scoped failed")
  const events = await readChangeEvents(store, "main", web, rejected.tip!)
  expect(events.find((event) => event.type === "failed")?.props).toContainEqual(["Base", outcome.target])
  expect((await w.git(["ls-tree", "--name-only", outcome.target, "web.txt"])).trim()).toBe("")
})

it("retains each submit check and shares only the batch merge check", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branches = ["task/train-a", "task/train-b"]
  for (const [index, branch] of branches.entries()) await submitCommit(w, branch, `train-${index}.txt`)
  const outcome = await queueRun({ ...(await w.options({ on: ["submit", "merge"] })), train: 4 })
  expect(outcome).toMatchObject({ exitCode: 0, merged: branches })
  expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toHaveLength(3)
  const submitLogs = new Set<string>()
  const mergeLogs = new Set<string>()
  for (const branch of branches) {
    const change = await readStatus(store, "main", branch)
    const events = await readChangeEvents(store, "main", branch, change.tip!)
    const receipt = events.find((event) => event.type === "merging")
    const checks = receipt?.props.filter(([name]) => name === "Check").map(([, value]) => readCheckTrailer(value))
    expect(checks).toMatchObject([
      { phase: "submit", result: "pass", log: expect.any(String) },
      { phase: "merge", result: "pass", log: expect.any(String) },
    ])
    submitLogs.add(checks![0]!.log!)
    mergeLogs.add(checks![1]!.log!)
  }
  expect(submitLogs.size).toBe(2)
  expect(mergeLogs.size).toBe(1)
})

it("lands the earlier checked prefix before a later submit check stops the line", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const first = "task/train-first"
  const stuck = "task/train-stuck"
  const last = "task/train-last"
  await submitCommit(w, first, "first.txt")
  await submitCommit(w, stuck, "one.txt")
  await submitCommit(w, last, "last.txt")
  const queuedSuffix = await readStatus(store, "main", last)
  expect(queuedSuffix.status).toBe("queued")
  const outcome = await queueRun({ ...(await w.options({ exit: 2, on: ["submit", "merge"] })), train: 4 })
  expect(outcome).toMatchObject({ exitCode: 2, merged: [first], stuck: [stuck], deferred: [last] })
  expect((await readStatus(store, "main", first)).status).toBe("merged")
  expect((await readStatus(store, "main", stuck)).status).toBe("stuck")
  expect(await readStatus(store, "main", last)).toMatchObject({ status: "queued", tip: queuedSuffix.tip })
  const stopped = await readEventOps(store, w.git, "main", outcome.target)
  expect(stopped.stop).toMatchObject({ cause: "stuck", change: { branch: stuck } })
}, 60_000)

it("keeps an intervening root commit and rechecks the entire unlanded batch", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const first = "task/train-a"
  const second = "task/train-b"
  const third = "task/train-c"
  await submitCommit(w, first, "train-a.txt")
  await submitCommit(w, second, "train-b.txt")
  await submitCommit(w, third, "train-c.txt")
  let intervening: string | undefined
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    const target = updates.find((entry) => entry.ref === "refs/heads/main")
    if (intervening !== undefined || target === undefined) return
    if (!updates.some((entry) => entry.ref === changesRef("main", second))) return
    const parent = await remoteTarget(w)
    expect(target.expect).toBe(parent)
    intervening = (
      await w.git(["commit-tree", `${parent}^{tree}`, "-p", parent, "-m", "Intervening fixture commit"])
    ).trim()
    await w.git(["push", "--quiet", "origin", `${intervening}:refs/heads/main`])
  })

  const outcome = await queueRun({ ...(await w.options({})), train: 4 })

  if (intervening === undefined) throw new Error("batch never attempted its publication")
  expect(outcome).toMatchObject({
    merged: [],
    failed: [],
    stuck: [],
    target: intervening,
    deferred: [first, second, third],
  })
  expect(await remoteTarget(w)).toBe(intervening)
  for (const branch of [first, second, third]) {
    expect((await readStatus(store, "main", branch)).status).toBe("checking")
  }

  const resumed = await queueRun({ ...(await w.options({})), train: 4 })

  expect(resumed).toMatchObject({ exitCode: 0, merged: [first, second, third], failed: [], stuck: [] })
  const firstChange = await readStatus(store, "main", first)
  expect((await w.git(["show", "-s", "--format=%P", firstChange.candidate!])).trim().split(" ")[0]).toBe(intervening)
  expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toEqual([
    expect.stringContaining(`base=${w.target}`),
    expect.stringContaining(`candidate=${resumed.target} base=${intervening}`),
  ])
  await settleMergedNotices(w)
  const notices = readFileSync(w.notifyLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(notices).toMatchObject([
    { record: "merged-direct" },
    { record: "merged" },
    { record: "merged" },
    { record: "merged" },
  ])
}, 60_000)

it("leaves the whole batch unlanded when an operator pause wins the queue lease", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const first = "task/train-a"
  const second = "task/train-b"
  const third = "task/train-c"
  await submitCommit(w, first, "train-a.txt")
  await submitCommit(w, second, "train-b.txt")
  await submitCommit(w, third, "train-c.txt")
  let paused: string | undefined
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (paused !== undefined || !updates.some((entry) => entry.ref === "refs/heads/main")) return
    if (!updates.some((entry) => entry.ref === changesRef("main", second))) return
    paused = await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "hold", at: new Date() })
  })

  const outcome = await queueRun({ ...(await w.options({})), train: 4 })

  expect(paused).toBeDefined()
  expect(outcome).toMatchObject({
    exitCode: 0,
    merged: [],
    deferred: [first, second, third],
    target: w.target,
    stopped: { ring: "pause" },
  })
  expect(await remoteTarget(w)).toBe(w.target)
  for (const branch of [first, second, third]) {
    expect((await readStatus(store, "main", branch)).status).toBe("checking")
  }
}, 60_000)

it.each([
  ["a migration", "migrations/change.sql", undefined],
  ["queue check selection code", "packages/yrd-scope/src/check.ts", undefined],
  ["process control code", "packages/yrd-process/src/pid.ts", undefined],
  ["bay code", "packages/yrd-bay/src/worktree.ts", undefined],
  ["habd code", "ag/packages/habd/src/runtime.ts", undefined],
  ["Claude hook registration", ".claude/settings.local.json", undefined],
  ["agent hook code", ".agents/hooks/on-stop.sh", undefined],
  ["nested hook code", "tools/agent-rig/hooks/on-stop.sh", undefined],
  ["agent hook registration", ".agents/settings.json", undefined],
  ["a CTO-reviewed change", "reviewed.txt", "7c814aa0-e0b4-424a-98ed-d655a5925e57"],
])(
  "checks %s alone and keeps the queue order",
  async (_label, path, verdict) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const prefix = ["task/train-a", "task/train-b"]
    const protectedBranch = "task/train-c"
    const tail = "task/train-d"
    await submitCommit(w, prefix[0]!, "packages/web/src/hooks/use-room.ts")
    await submitCommit(w, prefix[1]!, "normal.txt")
    await submitCommit(w, protectedBranch, path, verdict)
    await submitCommit(w, tail, "normal-tail.txt")

    // hh #43226 (@cto a7436d4a, 4063bd3a): the member that lands alone is set aside, and the ordinary member behind it
    // still rides this round's train; the set-aside member leads the next round, alone.
    const first = await queueRun({ ...(await w.options({})), train: 4 })
    expect(first).toMatchObject({ exitCode: 0, merged: [...prefix, tail], deferred: [protectedBranch] })
    expect(logRecords(first)).toContainEqual(
      expect.objectContaining({ subject: "train-member-set-aside", branch: protectedBranch, movesTo: "next round" }),
    )
    expect(logRecords(first).map((record) => record.subject)).not.toContain("train-suffix-deferred")
    expect((await readStatus(store, "main", protectedBranch)).status).not.toBe("merged")

    const second = await queueRun({ ...(await w.options({})), train: 4 })
    expect(second).toMatchObject({ exitCode: 0, merged: [protectedBranch], deferred: [] })
    expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toEqual([
      expect.stringContaining(`candidate=${first.target} base=${w.target}`),
      expect.stringContaining(`candidate=${second.target} base=${first.target}`),
    ])
  },
  60_000,
)

/** @failure hh 41357 (@cto 0948aa44): a target that requires the CTO verdict on every path (Hightea, `'**'`) lost
 * batching, because a gated path and a change carrying a verdict each land alone, and the batch path read no verdict.
 * `verdict-paths` keeps the verdict and the batch: the members land as one batch after each member's own verdict is
 * read, once, after the checks. @level l3 @consumer The Hightea queue's round, and the seat that submitted the change.
 */
it("lands verdict-paths members as one batch after reading each member's own verdict", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const branches = ["task/train-a", "task/train-b"]
  const verdicts = ["7c814aa0-e0b4-424a-98ed-d655a5925e57", "0d0f3f5e-41c6-4a55-9a52-0c9b1a6f2b11"]
  const heads: string[] = []
  for (const [index, branch] of branches.entries()) {
    heads.push(await submitCommit(w, branch, `train-${index}.txt`, verdicts[index]))
  }
  const readPublicationVerdict = vi.fn<NonNullable<QueueRunOptions["readPublicationVerdict"]>>(async (_id, head) => {
    // The one read sits after the checks: by now the combined check has run.
    expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toHaveLength(1)
    return { kind: "go", journalPath: "/journal", approvedHead: head }
  })

  const outcome = await queueRun({ ...(await w.options({})), train: 4, verdictPaths: ["**"], readPublicationVerdict })

  expect(outcome).toMatchObject({ exitCode: 0, merged: branches })
  // One combined check for both members is the batch; two rounds or a serial fallback would have run two.
  expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toEqual([
    expect.stringContaining(`candidate=${outcome.target} base=${w.target}`),
  ])
  expect(readPublicationVerdict.mock.calls.map(([id, head]) => [id, head])).toEqual([
    [verdicts[0], heads[0]],
    [verdicts[1], heads[1]],
  ])
  const subjects = logRecords(outcome).map((record) => record.subject)
  expect(subjects.filter((subject) => subject === "publication-cto-verdict")).toHaveLength(2)
  expect(subjects).not.toContain("train-suffix-deferred")
}, 60_000)

it.each([
  ["has no verdict", undefined, "requires an exact-head CTO GO"],
  ["has a verdict the reader refuses", "0d0f3f5e-41c6-4a55-9a52-0c9b1a6f2b11", "a later NO-GO revokes it"],
])(
  "stops the batch when a verdict-paths member %s, lands the member before it and fails that one by name",
  async (_label, second, reason) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const [first, refused] = ["task/train-a", "task/train-b"]
    await submitCommit(w, first!, "train-0.txt", "7c814aa0-e0b4-424a-98ed-d655a5925e57")
    const refusedHead = await submitCommit(w, refused!, "train-1.txt", second)
    const readPublicationVerdict: NonNullable<QueueRunOptions["readPublicationVerdict"]> = async (id, head) =>
      id === second
        ? { kind: "refuse", reason: "a later NO-GO revokes it" }
        : { kind: "go", journalPath: "/journal", approvedHead: head }

    const outcome = await queueRun({ ...(await w.options({})), train: 4, verdictPaths: ["**"], readPublicationVerdict })

    expect(outcome).toMatchObject({ exitCode: 1, merged: [first], failed: [refused] })
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ subject: "batch-verdict-refused", branch: refused, head: refusedHead }),
    )
    const ended = await readStatus(store, "main", refused!)
    expect(ended.status).toBe("failed")
    expect(ended.reason).toContain("@gate/yrd-cto-verdict")
    expect(ended.reason).toContain(reason)
    expect((await readStatus(store, "main", first!)).status).toBe("merged")
  },
  60_000,
)

/** @failure hh #41357 (@cto a43ebe23): one member whose verdict names another head fails the whole train, or takes
 *   the members after it down with it, instead of being dropped by name while the others land.
 * @level l3 @consumer Hightea's queue under `verdict-paths: ['**']`.
 */
it("drops a middle member whose verdict names another head by name, and the members around it still land", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const [first, wrong, last] = ["task/train-a", "task/train-b", "task/train-c"]
  const verdicts = [
    "7c814aa0-e0b4-424a-98ed-d655a5925e57",
    "0d0f3f5e-41c6-4a55-9a52-0c9b1a6f2b11",
    "5a1e7c2d-0b9f-4c3e-8d21-6f4b2a9e7c10",
  ]
  const heads = [
    await submitCommit(w, first!, "train-0.txt", verdicts[0]),
    await submitCommit(w, wrong!, "train-1.txt", verdicts[1]),
    await submitCommit(w, last!, "train-2.txt", verdicts[2]),
  ]
  const elsewhere = "f".repeat(40)
  // The reader as the queue runs it: a GO binds one exact head, and b's GO names another.
  const readPublicationVerdict: NonNullable<QueueRunOptions["readPublicationVerdict"]> = async (id, head) =>
    id === verdicts[1]
      ? { kind: "refuse", reason: `the GO names ${elsewhere}, not ${head}` }
      : { kind: "go", journalPath: "/journal", approvedHead: head }
  const options = { ...(await w.options({})), train: 4, verdictPaths: ["**"], readPublicationVerdict }

  const round = await queueRun(options)
  expect(round.merged).toEqual([first])
  expect(round.failed).toEqual([wrong])
  expect(logRecords(round)).toContainEqual(
    expect.objectContaining({ subject: "batch-verdict-refused", branch: wrong, head: heads[1] }),
  )
  const dropped = await readStatus(store, "main", wrong!)
  expect(dropped.status).toBe("failed")
  expect(dropped.reason).toContain("@gate/yrd-cto-verdict")
  expect(dropped.reason).toContain(`the GO names ${elsewhere}`)
  // The member after it was never refused: it stays in line and lands on the next round, with its own verdict read.
  expect((await readStatus(store, "main", last!)).status).not.toBe("failed")
  const next = await queueRun({ ...(await w.options({})), train: 4, verdictPaths: ["**"], readPublicationVerdict })
  expect(next.merged).toEqual([last])
  expect((await readStatus(store, "main", last!)).status).toBe("merged")
}, 90_000)

/** @failure hh #41357 (@cto a43ebe23): a train deferred behind a verdict-carrying change says only "candidate needs a
 *   singleton round", so a measurement cannot tell a missing `verdict-paths` declaration from a mid-merge recovery.
 * @level l3 @consumer The queue-round measurement (`train-suffix-deferred` observations).
 */
it("names the missing verdict-paths declaration when a verdict-carrying change defers the train behind it", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const branches = ["task/train-a", "task/train-b"]
  const verdicts = ["7c814aa0-e0b4-424a-98ed-d655a5925e57", "0d0f3f5e-41c6-4a55-9a52-0c9b1a6f2b11"]
  for (const [index, branch] of branches.entries()) await submitCommit(w, branch, `train-${index}.txt`, verdicts[index])
  const readPublicationVerdict: NonNullable<QueueRunOptions["readPublicationVerdict"]> = async (_id, head) => ({
    kind: "go",
    journalPath: "/journal",
    approvedHead: head,
  })

  const outcome = await queueRun({
    ...(await w.options({})),
    train: 4,
    publicationReviewPaths: ["**"],
    readPublicationVerdict,
  })

  expect(outcome.merged).toEqual([branches[0]])
  const deferred = logRecords(outcome).filter((record) => record.subject === "train-suffix-deferred")
  expect(deferred).toEqual([
    expect.objectContaining({
      branch: branches[0],
      branches: [branches[1]],
      reason: "verdict-carrying change, target declares no verdict-paths",
    }),
  ])
}, 60_000)

/** @failure hh #41357 (@cto residual on the GO for 2ebcb06b): a train deferred behind a change still merging under its
 *   live round must name that cause, so a measurement can tell a mid-merge recovery from a missing `verdict-paths`.
 * @level l3 @consumer The queue-round measurement (`train-suffix-deferred` observations).
 */
it("names the mid-merge recovery when a change still merging defers the train behind it", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await mergingUnderRound(w, store, "task/live-merge", process.pid)
  const behind = "task/train-behind"
  await submitCommit(w, behind, "train-behind.txt")

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined, train: 4 })

  expect(outcome.exitCode).toBe(0)
  const deferred = logRecords(outcome).filter((record) => record.subject === "train-suffix-deferred")
  expect(deferred).toEqual([
    expect.objectContaining({
      branch: "task/live-merge",
      branches: [behind],
      reason: "candidate is mid-merge and finishes alone",
    }),
  ])
}, 60_000)

it("defers a conflict against an unchecked predecessor and can land its successor later", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const first = "task/speculative-predecessor"
  const later = "task/speculative-successor"
  for (const branch of [first, later]) {
    await w.git(["switch", "--quiet", "-c", branch, "main"])
    writeFileSync(join(w.work, "shared.txt"), `${branch}\n`)
    await w.git(["add", "shared.txt"])
    await w.git(["commit", "--quiet", "-m", branch])
    await w.git(["switch", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
  }
  const options = {
    ...(await w.options({})),
    train: 4,
    checks: [{ name: "reject-predecessor", run: `test "$(cat shared.txt)" != '${first}'` }],
  }

  const refused = await queueRun(options)
  expect(refused).toMatchObject({ exitCode: 1, merged: [], failed: [first], deferred: [later], target: w.target })
  expect((await readStatus(store, "main", later)).status).toBe("queued")
  expect(await queueRun(options)).toMatchObject({ exitCode: 0, merged: [later], failed: [] })
}, 60_000)

/** Commits `shared.txt` holding the branch's own name, so any two such branches conflict. */
async function submitShared(w: World, branch: string): Promise<void> {
  await w.git(["switch", "--quiet", "-c", branch, "main"])
  writeFileSync(join(w.work, "shared.txt"), `${branch}\n`)
  await w.git(["add", "shared.txt"])
  await w.git(["commit", "--quiet", "-m", branch])
  await w.git(["switch", "--quiet", "main"])
  await submit(w.git, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
}

/** @failure queue phase 0 (h)+(i) (@dev/5, @cto 21284e14): a leading member that fails while the members behind it
 * merge in the combined check must still be named failed, with the round's exit 1 a failed change has always given.
 * @level l3 @consumer The dev queue's round outcome, and the submitter of the failed change.
 */
it("names a leading member that failed while the train behind it merges, and exits 1", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const failing = "task/train-bad-config"
  await w.git(["checkout", "--quiet", "-b", failing, "main"])
  writeFileSync(join(w.work, ".yrd.yml"), "notAKey: true\n")
  await w.git(["add", ".yrd.yml"])
  await w.git(["commit", "--quiet", "-m", "a key no parser knows"])
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", { branch: failing, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
  const passing = ["task/train-after-0", "task/train-after-1"]
  for (const [index, branch] of passing.entries()) await submitCommit(w, branch, `after-${index}.txt`)

  const outcome = await queueRun({ ...(await w.options({})), train: 4 })
  expect(outcome).toMatchObject({ exitCode: 1, merged: passing, failed: [failing], deferred: [] })
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({ subject: "train-member-dropped", branch: failing }),
  )
  const checks = readFileSync(w.checkLog, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.startsWith("check "))
  expect(checks).toEqual([expect.stringContaining(`candidate=${outcome.target} base=${w.target}`)])
}, 60_000)

/** @failure queue phase 0 (h)+(i): a train member that does not compose on its predecessor ends the train, so the
 * independent members behind it wait a whole round and the members before it are checked one at a time.
 * @level l3 @consumer The dev queue's train, and every submitter queued behind a conflicting change.
 */
it.each([
  { case: "a dropped middle member", order: ["shared", "shared", "independent"], merged: [0, 2], dropped: 1 },
  { case: "a dropped last member", order: ["shared", "independent", "shared"], merged: [0, 1], dropped: 2 },
])(
  "trains the members around $case in one combined check",
  async ({ order, merged, dropped }) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branches = order.map((_, index) => `task/train-drop-${index}`)
    for (const [index, kind] of order.entries()) {
      if (kind === "shared") await submitShared(w, branches[index]!)
      else await submitCommit(w, branches[index]!, `independent-${index}.txt`)
    }

    const outcome = await queueRun({ ...(await w.options({})), train: 4 })
    expect(outcome).toMatchObject({
      exitCode: 0,
      merged: merged.map((index) => branches[index]),
      failed: [],
      deferred: [branches[dropped]],
    })
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ subject: "train-member-dropped", branch: branches[dropped] }),
    )
    expect((await readStatus(store, "main", branches[dropped]!)).status).toBe("queued")
    const checks = readFileSync(w.checkLog, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("check "))
    expect(checks).toEqual([expect.stringContaining(`candidate=${outcome.target} base=${w.target}`)])
  },
  60_000,
)

it.each([
  { transient: false, exitCode: 2, code: "yrd-publication-rejected" },
  { transient: true, exitCode: 0, code: "yrd-publication-5xx" },
])(
  "records a stopped batch publication for $code",
  async ({ transient, exitCode, code }) => {
    const restoreSleep = stubTransientBackoff()
    const restoreStderr = silenceStderr()
    try {
      const w = await world()
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      await createWorldEventQueue(w)
      const first = "task/refused-batch-first"
      const later = "task/refused-batch-later"
      await submitCommit(w, first, "first.txt")
      await submitCommit(w, later, "later.txt")
      const refusal = transient ? GITHUB_5XX : "pre-receive hook declined"
      using _publish = beforeGitomicPublish(async (_repo, updates) => {
        if (updates.some(({ ref }) => ref === "refs/heads/main")) {
          throw new gitomic.PublicationRejected(updates, [refusal], refusal)
        }
      })

      const outcome = await queueRun({ ...(await w.options({})), train: 4 })
      expect(outcome).toMatchObject({ exitCode, merged: [], stuck: [first], deferred: [later], target: w.target })
      expect(await remoteTarget(w)).toBe(w.target)
      expect((await readStatus(store, "main", first)).status).toBe("stuck")
      expect(logRecords(outcome)).toContainEqual(expect.objectContaining({ decision: "stuck", branch: first, code }))
    } finally {
      restoreStderr()
      restoreSleep()
    }
  },
  60_000,
)

it("lands the earlier changes before stopping on the actual remote publication refusal", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const first = "task/allowed-first"
  const second = "task/allowed-second"
  const rejected = "task/refused-third"
  await submitCommit(w, first, "first.txt")
  await submitCommit(w, second, "second.txt")
  const rejectedHead = await submitCommit(w, rejected, "rejected.txt")
  const reason = "remote: policy declined the third submitted head"
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    const target = updates.find(({ ref }) => ref === "refs/heads/main")?.oid
    if (target === undefined || target === null) return
    const parents = (await w.git(["show", "-s", "--format=%P", target])).trim().split(" ")
    if (parents[1] === rejectedHead) throw new gitomic.PublicationRejected(updates, [reason], reason)
  })

  const outcome = await queueRun({ ...(await w.options({})), train: 4 })

  expect(outcome).toMatchObject({ exitCode: 2, merged: [first, second], stuck: [rejected], failed: [] })
  expect(await remoteTarget(w)).toBe(outcome.target)
  expect((await readStatus(store, "main", first)).status).toBe("merged")
  expect((await readStatus(store, "main", second)).status).toBe("merged")
  expect((await readStatus(store, "main", rejected)).reason).toContain(reason)
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({ decision: "stuck", branch: rejected, code: "yrd-publication-rejected" }),
  )
}, 60_000)

it("lists the prepared prefix as deferred when a later change-ref write is held", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    await createWorldEventQueue(w)
    const first = "task/prepared-before-hold"
    const held = "task/held-change-ref"
    await submitCommit(w, first, "first.txt")
    await submitCommit(w, held, "held.txt")
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (updates.some(({ ref }) => ref === changesRef("main", held))) {
        throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
      }
    })

    const outcome = await queueRun({ ...(await w.options({})), train: 4 })

    expect(outcome).toMatchObject({ exitCode: 0, merged: [], stuck: [held], deferred: [first], target: w.target })
    expect(await remoteTarget(w)).toBe(w.target)
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ subject: "train-prefix-deferred", branches: [first], reason: expect.any(String) }),
    )
  } finally {
    restoreStderr()
    restoreSleep()
  }
}, 60_000)

it("does not land any batch member when a submitter withdraws another member before publication", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branches = ["task/train-a", "task/train-b", "task/train-c"]
  for (const [index, branch] of branches.entries()) await submitCommit(w, branch, `train-${index}.txt`)
  const withdrawn = branches[1]!
  let acted = false
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (acted || !updates.some(({ ref }) => ref === "refs/heads/main")) return
    acted = true
    await withdraw(w.git, "origin", { branch: withdrawn, by: "@dev/2", target: { branch: "main", remote: "origin" } })
  })

  const first = await queueRun({ ...(await w.options({})), train: 4 })
  expect(acted).toBe(true)
  expect(first).toMatchObject({ exitCode: 0, merged: [], target: w.target })
  expect(await remoteTarget(w)).toBe(w.target)
  expect((await readStatus(store, "main", withdrawn)).status).toBe("cancelled")
  const next = await queueRun({ ...(await w.options({})), train: 4 })
  expect(next).toMatchObject({ exitCode: 0, merged: [branches[0], branches[2]] })
  expect((await readStatus(store, "main", withdrawn)).status).toBe("cancelled")
}, 60_000)

// #40878 B3 (@cto 5c2f8c30): the queue hands its runner an env the process does not have (its credential policy), so
// an event store must use the runner's backend. A store built with the process-env default reached the remote as the
// process, outside that policy.
it("a withdraw's event store reaches the remote through its runner's env, never the process env", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const branch = "task/b3-withdraw"
  await submitCommit(w, branch, "b3.txt")
  // This remote's URL resolves only through a rewrite that exists in the runner's env, not in the process env.
  await w.git(["remote", "add", "elsewhere", "yrd-b3-only-in-runner-env:queue"])
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${w.remote}.insteadOf`,
    GIT_CONFIG_VALUE_0: "yrd-b3-only-in-runner-env:queue",
  }
  const runner = gitIn(w.work, undefined, gitIn(w.work).selection, { env })
  await withdraw(runner, "elsewhere", { branch, by: "@dev/21", target: { branch: "main", remote: "elsewhere" } })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  expect((await readStatus(store, "main", branch)).status).toBe("cancelled")
}, 60_000)

it("recovers every batch receipt when the atomic push loses its acknowledgement", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branches = ["task/train-a", "task/train-b", "task/train-c"]
  for (const [index, branch] of branches.entries()) await submitCommit(w, branch, `train-${index}.txt`)
  let targetPushes = 0
  using _publish = beforeGitomicPublish(
    async () => {},
    undefined,
    async (_repo, updates) => {
      if (!updates.some(({ ref }) => ref === "refs/heads/main")) return
      targetPushes++
      throw new Error("injected lost acknowledgement after atomic batch push")
    },
  )
  const outcome = await queueRun({ ...(await w.options({})), train: 4 })
  expect(outcome).toMatchObject({ exitCode: 0, merged: branches })
  expect(targetPushes).toBe(1)
  expect(await remoteTarget(w)).toBe(outcome.target)
  for (const branch of branches) expect((await readStatus(store, "main", branch)).status).toBe("merged")
  await settleMergedNotices(w)
  expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(branches.length)
}, 60_000)

/** @failure #39636: a named merge can judge waiting changes outside its selector.
 * @level l3 @consumer an operator merging one exact change through a wide queue
 */
it("keeps named and width-one rounds to a single selected change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/train-a", "train-a.txt")
  await submitCommit(w, "task/train-b", "train-b.txt")
  const head = await submitCommit(w, "task/train-c", "train-c.txt")
  const named = await queueRun({
    ...(await w.options({})),
    train: 4,
    only: { branch: "task/train-c", head },
  })
  expect(named.merged).toEqual(["task/train-c"])
  expect((await readStatus(store, "main", "task/train-a")).status).toBe("queued")

  const next = await queueRun({ ...(await w.options({})), train: 1 })

  expect(next.merged).toEqual(["task/train-a"])
  expect((await readStatus(store, "main", "task/train-b")).status).toBe("queued")
  expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toHaveLength(2)
})

it.runIf(process.platform === "linux")(
  "recovers pending notices after a round dies following atomic batch publication",
  async () => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const first = "task/train-a"
    const second = "task/train-b"
    const third = "task/train-c"
    await submitCommit(w, first, "train-a.txt")
    await submitCommit(w, second, "train-b.txt")
    await submitCommit(w, third, "train-c.txt")
    const { env, ...options } = await w.options({})
    const runner = [
      `import { queueRun } from ${JSON.stringify(fileURLToPath(new URL("../src/run.ts", import.meta.url)))}`,
      "await queueRun({",
      "  ...JSON.parse(process.argv[1]),",
      "  env: process.env,",
      "  render(record) { if (record.kind === 'merge') process.kill(process.pid, 'SIGKILL') },",
      "})",
      "throw new Error('fixture did not reach its first landing')",
    ].join("\n")
    const child = spawn(process.execPath, ["-e", runner, JSON.stringify({ ...options, train: 4 })], {
      cwd: w.work,
      env,
      signal: AbortSignal.timeout(45_000),
      stdio: ["ignore", "ignore", "pipe"],
    })
    const stderr: string[] = []
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk))
    const stopped = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code, signal) => resolve({ code, signal }))
    })
    expect(stopped, stderr.join("")).toEqual({ code: null, signal: "SIGKILL" })
    for (const branch of [first, second, third]) {
      expect((await readStatus(store, "main", branch)).status).toBe("merged")
    }
    const landedTip = (await readStatus(store, "main", third)).candidate
    expect(await remoteTarget(w)).toBe(landedTip)
    // #41244 (supersedes queue-30s phase 0(b)'s in-memory hold): the round died on its first merge row, before it
    // could queue that member's notice; nothing was delivered. The next round's sweep queues what the chain owes,
    // and the drain delivers it once.
    expect(existsSync(w.notifyLog)).toBe(false)

    const resumed = await queueRun({ ...(await w.options({})), train: 4 })

    expect(resumed).toMatchObject({ exitCode: 0, merged: [], failed: [], stuck: [], target: landedTip })
    expect(readFileSync(w.checkLog, "utf8").trim().split("\n")).toHaveLength(1)
    expect(pendingNotifies(w.workdir).map((row) => row.branch)).toEqual([first, second, third])
    await settleMergedNotices(w)
    expect(readFileSync(w.notifyLog, "utf8").trim().split("\n")).toHaveLength(3)
    expect(pendingNotifies(w.workdir)).toEqual([])
  },
  60_000,
)

/** @failure A failed configured event check could stop the event line or lose its failed ending.
 * @level l3 @consumer queue operator and submitter
 */
it("ends a failed configured event check and continues with the next change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/a", "one.txt")
  await submitCommit(w, "task/b", "two.txt")

  const outcome = await queueRun({ ...(await w.options({ exit: 1 })), notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/a"], merged: ["task/b"], stuck: [] })
  expect(await remoteTarget(w)).not.toBe(w.target)
  expect((await readStatus(store, "main", "task/a")).status).toBe("failed")
  expect((await readStatus(store, "main", "task/b")).status).toBe("merged")
})

/** @failure 25708/25736: a confirmed change-ref CAS refusal killed the service's round, or a
 * staged merge retried blindly instead of leaving its judgement for the next round.
 */
it("records a typed merge-publication refusal and judges the next event change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/cas-first", "one.txt")
  await submitCommit(w, "task/cas-next", "two.txt")
  const branches = ["task/cas-first", "task/cas-next"] as const
  let refusedBranch: (typeof branches)[number] | undefined
  let refusedRef: string | undefined
  let refusedPublishes = 0
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (!updates.some((update) => update.ref === "refs/heads/main")) return
    const branch = branches.find((name) => updates.some((update) => update.ref === changesRef("main", name)))
    if (branch === undefined) return
    if (branch === refusedBranch) refusedPublishes++
    if (refusedRef !== undefined) return
    const ref = changesRef("main", branch)
    const marker = updates.find((update) => update.ref === ref)?.expect
    if (marker === undefined) return
    refusedBranch = branch
    refusedRef = ref
    refusedPublishes++
    // A rival moved the target beside the change ref: after @cto a8b9146d a
    // chain-only refusal is retried inside transact, and a lost `also` lease
    // is what reaches the cas-refused path on the first attempt.
    throw new gitomic.Conflict(`lease lost, nothing published: ${ref} expected ${marker}, observed locked`, {
      refs: [ref, "refs/heads/main"],
    })
  })
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  if (refusedBranch === undefined || refusedRef === undefined) throw new Error("fixture did not reach publication")
  expect(refusedPublishes).toBe(1)
  const next = branches.find((name) => name !== refusedBranch)
  if (next === undefined) throw new Error("fixture has no next change")
  expect(outcome).toMatchObject({ exitCode: 0, merged: [next] })
  expect((await readStatus(store, "main", refusedBranch)).status).toBe("merging")
  expect((await readStatus(store, "main", next)).status).toBe("merged")
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({
      kind: "warning",
      subject: "cas-refused",
      branch: refusedBranch,
      ref: refusedRef,
      count: 1,
    }),
  )
})

/** @failure 25708: a transport error before the atomic push killed the whole service instead of one row.
 * @level l3 @consumer queue operator and next submitter
 */
it("keeps an unlanded merge publication retryable and judges the next change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/transport-first", "one.txt")
  await submitCommit(w, "task/transport-next", "two.txt")
  const branches = ["task/transport-first", "task/transport-next"] as const
  let refusedBranch: (typeof branches)[number] | undefined
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (refusedBranch !== undefined || !updates.some((update) => update.ref === "refs/heads/main")) return
    refusedBranch = branches.find((name) => updates.some((update) => update.ref === changesRef("main", name)))
    if (refusedBranch !== undefined) throw new Error("injected transport failure before atomic push")
  })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  if (refusedBranch === undefined) throw new Error("fixture did not reach merge publication")
  const next = branches.find((name) => name !== refusedBranch)
  if (next === undefined) throw new Error("fixture has no next change")
  expect(outcome).toMatchObject({ exitCode: 0, merged: [next] })
  expect((await readStatus(store, "main", refusedBranch)).status).toBe("merging")
  expect((await readStatus(store, "main", next)).status).toBe("merged")
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({
      kind: "warning",
      subject: "publication-not-landed",
      branch: refusedBranch,
      ref: changesRef("main", refusedBranch),
      count: 1,
    }),
  )
  // 29697 row 6: the readback of a target that moved under a failed publication names its own caller.
  expect(seamKeysNamed(outcome)).toContain("seam.movedTargetReadback.ls-remote")
})

const GITHUB_5XX = [
  "remote: Internal Server Error",
  "fatal: unable to access 'https://github.com/beorn/hh.git/': The requested URL returned error: 500",
  "remote: Request ID: 8B8E:93E9C:1C9E26:269104:6AC672BE",
].join("\n")

function stubTransientBackoff(): () => void {
  const sleep = transientPushRetry.sleep
  transientPushRetry.sleep = async () => {}
  return () => {
    transientPushRetry.sleep = sleep
  }
}

function silenceStderr(): () => void {
  const write = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    if (typeof encoding === "function") encoding()
    if (typeof callback === "function") callback()
    return true
  }) as typeof process.stderr.write
  return () => {
    process.stderr.write = write
  }
}

/** @failure 27995: a GitHub 5xx on merge publication exited 2 and stopped the queue.
 * @level l3 @consumer queue operator
 */
it("retries a 5xx merge publication and lands the change", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branch = "task/5xx-then-land"
    await submitCommit(w, branch, "one.txt")
    let mergePublishes = 0
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (!updates.some((update) => update.ref === "refs/heads/main")) return
      mergePublishes++
      if (mergePublishes === 1) {
        throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
      }
    })

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 0, merged: [branch], stuck: [] })
    expect(mergePublishes).toBe(2)
    expect((await readStatus(store, "main", branch)).status).toBe("merged")
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({
        kind: "warning",
        subject: "transient-push-5xx",
        branch,
        attempt: 1,
        requestId: "8B8E:93E9C:1C9E26:269104:6AC672BE",
      }),
    )
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 27995: three GitHub 5xx in a row exited 2 instead of holding for a later probe.
 * @level l3 @consumer queue operator
 */
it("holds a 5xx merge publication without exit 2, then a later round lands it", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branch = "task/5xx-hold-then-probe"
    await submitCommit(w, branch, "one.txt")
    let mergePublishes = 0
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (!updates.some((update) => update.ref === "refs/heads/main")) return
      mergePublishes++
      if (mergePublishes <= 3) {
        throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
      }
    })
    const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }

    const first = await queueRun(options)
    expect(first).toMatchObject({ exitCode: 0, stuck: [branch], merged: [] })
    expect((await readStatus(store, "main", branch)).status).toBe("stuck")
    expect(mergePublishes).toBe(3)
    expect(logRecords(first).filter((row) => row.subject === "transient-push-5xx")).toHaveLength(3)
    expect(logRecords(first).filter((row) => row.kind === "change" && row.decision === "stuck")).toHaveLength(1)
    expect(logRecords(first)).toContainEqual(
      expect.objectContaining({ decision: "stuck", code: "yrd-publication-5xx" }),
    )
    const heldPage = roundHealthDocument("yrd", undefined, 120_000, new Date(), undefined, undefined, first.stuck)
    expect(heldPage.state).toBe("unhealthy")
    expect(heldPage.facts).toMatchObject({ stuckChanges: [branch] })

    const second = await queueRun(options)
    expect(second).toMatchObject({ exitCode: 0, merged: [branch], stuck: [] })
    expect((await readStatus(store, "main", branch)).status).toBe("merged")
    expect(mergePublishes).toBe(4)
    expect(logRecords(second)).toContainEqual(
      expect.objectContaining({ kind: "observation", subject: "transient-push-probe", branch }),
    )
    expect(logRecords(second)).toContainEqual(
      expect.objectContaining({ kind: "observation", subject: "transient-push-hold-cleared", branch }),
    )
    const clearedPage = roundHealthDocument("yrd", undefined, 120_000, new Date(), undefined, undefined, second.stuck)
    expect(clearedPage.state).toBe("healthy")
    expect(clearedPage.error).toBeUndefined()
    expect(clearedPage.facts?.stuckChanges).toBeUndefined()
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 27995: a 4xx publish started retrying like a 5xx.
 * @level l3 @consumer queue operator
 */
it("still exits 2 for a 4xx merge publication", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    await createWorldEventQueue(w)
    const branch = "task/4xx-no-retry"
    await submitCommit(w, branch, "one.txt")
    const fourXx = "fatal: unable to access 'https://github.com/beorn/hh.git/': The requested URL returned error: 403"
    let mergePublishes = 0
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (!updates.some((update) => update.ref === "refs/heads/main")) return
      mergePublishes++
      throw new gitomic.PublicationRejected(updates, [fourXx], fourXx)
    })

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 2, stuck: [branch], merged: [] })
    expect(mergePublishes).toBe(1)
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 27995: an unrecognized remote refusal was retried as if it were a 5xx.
 * @level l3 @consumer queue operator
 */
it("still exits 2 for an unrecognized merge publication refusal", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    await createWorldEventQueue(w)
    const branch = "task/unrecognized-no-retry"
    await submitCommit(w, branch, "one.txt")
    const other = "remote: pre-receive hook declined"
    let mergePublishes = 0
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (!updates.some((update) => update.ref === "refs/heads/main")) return
      mergePublishes++
      throw new gitomic.PublicationRejected(updates, [other], other)
    })

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 2, stuck: [branch], merged: [] })
    expect(mergePublishes).toBe(1)
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 27995: a later change merged while an unpublished 5xx hold still owned the line.
 * @level l3 @consumer queue operator and next submitter
 */
it("does not merge a later change while a 5xx publication is held", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const first = "task/5xx-held-head"
    const later = "task/5xx-held-later"
    await submitCommit(w, first, "one.txt")
    await submitCommit(w, later, "two.txt")
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (!updates.some((update) => update.ref === "refs/heads/main")) return
      throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
    })

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 0, stuck: [first], merged: [] })
    expect((await readStatus(store, "main", first)).status).toBe("stuck")
    expect((await readStatus(store, "main", later)).status).not.toBe("merged")
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 28793: a GitHub 5xx on the change-ref event publication during a round
 * threw out of the round, so the round could not judge, the service exited 2 — off
 * Hab's relaunch allowlist — and the line stopped with nothing relaunching it. It is
 * now retried in-round, bounded, exactly as the merge publication has been since 27995.
 * @level l3 @consumer queue operator
 */
it("retries a 5xx on the change-ref event publication and lands the change", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branch = "task/5xx-change-ref"
    await submitCommit(w, branch, "one.txt")
    let changeRefPublishes = 0
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (!updates.some((update) => update.ref === changesRef("main", branch))) return
      changeRefPublishes++
      if (changeRefPublishes === 1) {
        throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
      }
    })

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 0, merged: [branch], stuck: [] })
    expect(changeRefPublishes).toBeGreaterThanOrEqual(2)
    expect((await readStatus(store, "main", branch)).status).toBe("merged")
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({
        kind: "warning",
        subject: "transient-push-5xx",
        branch,
        attempt: 1,
        requestId: "8B8E:93E9C:1C9E26:269104:6AC672BE",
      }),
    )
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 28793: the retry on the change-ref event publication is finite — three 5xx in a
 * row HOLD the round (exit 0 + unhealthy page, the merge path's behaviour) so a persistent
 * remote error never stops a supervised line, and never exit 2.
 * @level l3 @consumer queue operator
 */
it("exhausts the change-ref 5xx retry budget and HOLDS the round without exit 2", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branch = "task/5xx-change-ref-exhaust"
    await submitCommit(w, branch, "one.txt")
    const standing = (await readStatus(store, "main", branch)).status
    let changeRefPublishes = 0
    using _publish = beforeGitomicPublish(async (_repo, updates) => {
      if (!updates.some((update) => update.ref === changesRef("main", branch))) return
      changeRefPublishes++
      throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
    })

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 0, merged: [], stuck: [branch] })
    expect(changeRefPublishes).toBe(3)
    // The push that would carry a stuck event is the one that failed, so the line
    // holds its standing status and the next round retries the publication.
    expect((await readStatus(store, "main", branch)).status).toBe(standing)
    expect(logRecords(outcome).filter((row) => row.subject === "transient-push-5xx")).toHaveLength(3)
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ decision: "stuck", code: "yrd-publication-5xx", branch }),
    )
    const page = roundHealthDocument("yrd", undefined, 120_000, new Date(), undefined, undefined, outcome.stuck)
    expect(page.state).toBe("unhealthy")
    expect(page.facts).toMatchObject({ stuckChanges: [branch] })
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 28793: a 5xx that arrives AFTER GitHub applied the push must not re-run the
 * publication — a blind retry fails the lease or appends a second event. The landed probe
 * reads the remote, returns the staged event, and the round continues.
 * @level l3 @consumer queue operator
 */
it("treats a change-ref 5xx that arrived after the push landed as success", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branch = "task/5xx-change-ref-landed"
    await submitCommit(w, branch, "one.txt")
    const ref = changesRef("main", branch)
    let firstExpect: string | undefined
    let attemptsOnFirstExpect = 0
    let thrown = false
    using _publish = beforeGitomicPublish(
      async (_repo, updates) => {
        const update = updates.find((u) => u.ref === ref)
        if (update === undefined) return
        if (firstExpect === undefined) firstExpect = update.expect
        if (update.expect === firstExpect) attemptsOnFirstExpect++
      },
      undefined,
      async (_repo, updates) => {
        const update = updates.find((u) => u.ref === ref)
        if (update === undefined || thrown) return
        if (update.expect !== firstExpect) return
        thrown = true
        // The push APPLIED; GitHub's 500 arrives on the response.
        throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
      },
    )

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 0, merged: [branch], stuck: [] })
    // The landed probe returned the staged event, so this append published ONCE.
    expect(attemptsOnFirstExpect).toBe(1)
    expect((await readStatus(store, "main", branch)).status).toBe("merged")
    expect(logRecords(outcome).filter((row) => row.subject === "transient-push-5xx")).toHaveLength(1)
    // The run number came back with the staged head and was recorded once: the
    // index holds exactly this run and nothing after it (@cto).
    expect(await lookupRunIndex(store, "main", 1)).toMatchObject({ kind: "known", record: { id: outcome.run } })
    expect(await lookupRunIndex(store, "main", 2)).toEqual({ kind: "unknown", number: 2, knownThrough: 1 })
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 28793, @cto: the landed probe's OWN failure must not replace the 5xx.
 * An unanswered probe cannot say whether the push landed, so work is never re-run:
 * the retry settles on the original 5xx and the line HOLDS, recording the probe error.
 * @level l3 @consumer queue operator
 */
it("holds on the original 5xx when the landed probe itself fails, never re-running the push", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branch = "task/5xx-probe-fails"
    await submitCommit(w, branch, "one.txt")
    const ref = changesRef("main", branch)
    const standing = (await readStatus(store, "main", branch)).status
    let changeRefPublishes = 0
    // Armed once the change-ref push has been attempted and kept armed THROUGH the
    // round: the same outage that fails the push fails any repeat read of this ref,
    // so this proves the HOLD needs no further remote read (@dev/6 P1).
    let outage = false
    using _publish = beforeGitomicPublish(
      async (_repo, updates) => {
        if (!updates.some((update) => update.ref === ref)) return
        changeRefPublishes++
        outage = true
        throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
      },
      async (_repo, refs) => {
        const asked = Array.isArray(refs) ? refs : [refs]
        if (!outage || !asked.includes(ref)) return
        // A GitHub incident also breaks the probe's own read: no 5xx shape at all.
        throw new Error("fatal: unable to access 'https://github.com/beorn/hh-dev.git/': Connection reset by peer")
      },
    )

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    // The round held with the outage still standing; restore reads for the assertions.
    outage = false
    expect(outcome).toMatchObject({ exitCode: 0, merged: [], stuck: [branch] })
    // The push threw once and was never re-run: the probe's failure settled it.
    expect(changeRefPublishes).toBe(1)
    expect((await readStatus(store, "main", branch)).status).toBe(standing)
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({
        kind: "warning",
        subject: "transient-push-5xx",
        branch,
        attempt: 1,
        probeError: expect.stringContaining("Connection reset by peer"),
      }),
    )
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

/** @failure 28793/27995: the same ambiguous-5xx probe guards the merge publication.
 * @level l3 @consumer queue operator
 */
it("treats a merge 5xx that arrived after the push landed as success", async () => {
  const restoreSleep = stubTransientBackoff()
  const restoreStderr = silenceStderr()
  try {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    const branch = "task/5xx-merge-landed"
    await submitCommit(w, branch, "one.txt")
    let mergeExpect: string | undefined
    let attemptsOnMergeExpect = 0
    let thrown = false
    using _publish = beforeGitomicPublish(
      async (_repo, updates) => {
        if (!updates.some((u) => u.ref === "refs/heads/main")) return
        const update = updates.find((u) => u.ref === "refs/heads/main")
        if (update === undefined) return
        if (mergeExpect === undefined) mergeExpect = update.expect
        if (update.expect === mergeExpect) attemptsOnMergeExpect++
      },
      undefined,
      async (_repo, updates) => {
        if (!updates.some((u) => u.ref === "refs/heads/main") || thrown) return
        const update = updates.find((u) => u.ref === "refs/heads/main")
        if (update === undefined || update.expect !== mergeExpect) return
        thrown = true
        // The atomic merge push APPLIED; GitHub's 500 arrives on the response.
        throw new gitomic.PublicationRejected(updates, [GITHUB_5XX], GITHUB_5XX)
      },
    )

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    expect(outcome).toMatchObject({ exitCode: 0, merged: [branch], stuck: [] })
    expect(attemptsOnMergeExpect).toBe(1)
    expect((await readStatus(store, "main", branch)).status).toBe("merged")
    expect(logRecords(outcome).filter((row) => row.subject === "transient-push-5xx")).toHaveLength(1)
  } finally {
    restoreStderr()
    restoreSleep()
  }
})

it("stops a rejected merge once when the remote accepts the stuck event", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/target-rejected"
  await submitCommit(w, branch, "one.txt")
  writeFileSync(
    join(w.remote, "hooks", "pre-receive"),
    '#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = refs/heads/main ]; then\n    echo target branch refused >&2\n    exit 1\n  fi\ndone\nexit 0\n',
    { mode: 0o755 },
  )
  let mergePublishes = 0
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (updates.some((update) => update.ref === "refs/heads/main")) mergePublishes++
  })

  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }
  const first = await queueRun(options)
  expect(first).toMatchObject({ exitCode: 2, stuck: [branch], merged: [] })
  expect((await readStatus(store, "main", branch)).status).toBe("stuck")
  expect(await remoteTarget(w)).toBe(w.target)
  expect(mergePublishes).toBe(1)

  const second = await queueRun(options)
  expect(second.merged).toEqual([])
  expect((await readStatus(store, "main", branch)).status).toBe("stuck")
  expect(mergePublishes).toBe(1)
})

/** @failure A remote that also refuses the stuck event caused a later round to republish the rejected merge.
 * @level l3 @consumer queue operator and submitter
 */
it("remembers a rejected merge when the remote also refuses its stuck event", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/every-ref-rejected"
  await submitCommit(w, branch, "one.txt")
  const ref = changesRef("main", branch)
  let mergePublishes = 0
  let stuckPublishes = 0
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (updates.some((update) => update.ref === "refs/heads/main")) {
      mergePublishes++
      if (mergePublishes === 1) {
        writeFileSync(join(w.remote, "hooks", "pre-receive"), "#!/bin/sh\necho every ref refused >&2\nexit 1\n", {
          mode: 0o755,
        })
      }
    } else if (mergePublishes > 0 && updates.some((update) => update.ref === ref)) {
      stuckPublishes++
      // An up-to-date queue ref in a native push makes its report mixed and therefore
      // ambiguous to Gitomic. Inject the real typed all-ref refusal at this seam.
      throw new gitomic.PublicationRejected(
        updates,
        updates.map(() => "every update refused"),
        "stuck event refused",
      )
    }
  })

  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }
  const first = await queueRun(options)
  expect(first).toMatchObject({ exitCode: 2, stuck: [branch], merged: [] })
  expect((await readStatus(store, "main", branch)).status).toBe("merging")
  expect(logRecords(first)).toContainEqual(
    expect.objectContaining({ kind: "warning", subject: "publication-rejected-stuck-refused", branch, ref }),
  )
  expect(mergePublishes).toBe(1)
  expect(stuckPublishes).toBe(1)

  const second = await queueRun(options)
  expect(second).toMatchObject({ exitCode: 2, stuck: [branch], merged: [] })
  expect(mergePublishes).toBe(1)
  expect(stuckPublishes).toBe(2)
})

/** @failure A rival chain move wrapped a known remote refusal as publication-unknown.
 * @level l3 @consumer queue operator
 */
it("keeps the real rejection type when a rival moves the event chain", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/rejected-with-rival"
  await submitCommit(w, branch, "one.txt")
  const ref = changesRef("main", branch)
  let injected = false
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (injected) return
    const selected = updates.find((update) => update.ref === ref)
    if (selected?.expect === undefined) return
    injected = true
    await appendChangeEvent(store, "main", branch, selected.expect, {
      type: "failed",
      at: new Date(),
      reason: "rival finished this change",
    })
    throw new gitomic.PublicationRejected(
      updates,
      updates.map(() => "remote refused this attempt"),
      "rival moved",
    )
  })

  await expect(queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })).rejects.toBeInstanceOf(
    gitomic.PublicationRejected,
  )
  expect(injected).toBe(true)
  expect((await readStatus(store, "main", branch)).status).toBe("failed")
})

/** @failure 25789: an empty-ref Conflict after merge publication skipped readback and stopped the whole round.
 * @level l3 @consumer queue operator and next submitter
 */
it("reconciles a merge Conflict with no named refs and judges the next change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/unknown-conflict", "one.txt")
  await submitCommit(w, "task/after-unknown-conflict", "two.txt")
  const firstRef = changesRef("main", "task/unknown-conflict")
  let refused = false
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (refused || !updates.some((update) => update.ref === firstRef)) return
    if (!updates.some((update) => update.ref === "refs/heads/main")) return
    refused = true
    throw new gitomic.Conflict("injected publication outcome unknown with no named refs")
  })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(refused).toBe(true)
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/after-unknown-conflict"] })
  expect((await readStatus(store, "main", "task/unknown-conflict")).status).toBe("merging")
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({
      kind: "warning",
      subject: "publication-not-landed",
      branch: "task/unknown-conflict",
      ref: firstRef,
      count: 1,
    }),
  )
  // 29697 row 5: the readback of the change chain after a queue-tip Conflict names its own caller, never
  // `unattributed` (@cto c6505435). The sibling "missing change chain" test fakes this read, so it can carry no seam key.
  expect(seamKeysNamed(outcome)).toContain("seam.conflictChainReadback.ls-remote")
})

/** @failure 25708: losing the push acknowledgement after acceptance could replay a merge or stop the service.
 * @level l3 @consumer queue operator and submitter
 */
it("recognizes the exact staged merge event after an accepted push loses its acknowledgement", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/transport-landed", "one.txt")
  const ref = changesRef("main", "task/transport-landed")
  let injected = false
  using _publish = beforeGitomicPublish(
    async () => {},
    undefined,
    async (_repo, updates) => {
      if (
        injected ||
        !updates.some((update) => update.ref === ref) ||
        !updates.some((update) => update.ref === "refs/heads/main")
      ) {
        return
      }
      injected = true
      throw new Error("injected lost acknowledgement after atomic push")
    },
  )

  const outcome = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged"], run: w.notifier }],
  })
  expect(injected).toBe(true)
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/transport-landed"] })
  expect((await readStatus(store, "main", "task/transport-landed")).status).toBe("merged")
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({
      kind: "change",
      branch: "task/transport-landed",
      decision: "merged",
      reason: "landed after unknown publication response",
    }),
  )
  expect(logRecords(outcome).find((row) => row.kind === "remote-calls")?.["seam.noticeHistory.fetch"]).toBe(1)
})

/** @failure 25708: repeated definite non-publication must page a stuck change with the transport cause.
 * @level l3 @consumer queue operator
 */
it("stops one change after three consecutive not-landed publication rounds", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/transport-repeat"
  await submitCommit(w, branch, "one.txt")
  const ref = changesRef("main", branch)
  let refused = 0
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (!updates.some((update) => update.ref === ref) || !updates.some((update) => update.ref === "refs/heads/main")) {
      return
    }
    refused++
    throw new Error("injected transport outage before atomic push")
  })
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }
  for (const count of [1, 2, 3]) {
    const outcome = await queueRun(options)
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ kind: "warning", subject: "publication-not-landed", branch, ref, count }),
    )
    expect(outcome.exitCode).toBe(count === 3 ? 2 : 0)
    expect(outcome.stuck).toEqual(count === 3 ? [branch] : [])
    expect((await readStatus(store, "main", branch)).status).toBe(count === 3 ? "stuck" : "merging")
  }
  expect(refused).toBe(3)
})

/** @failure 25708: a vanished change ref must not make the runner abandon unrelated rows.
 * @level l3 @consumer queue operator and next submitter
 */
it("names a missing change chain after publication and judges the next row", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/missing-first", "one.txt")
  await submitCommit(w, "task/missing-next", "two.txt")
  const ref = changesRef("main", "task/missing-first")
  let failed = false
  let omitted = false
  using _publish = beforeGitomicPublish(
    async (_repo, updates) => {
      if (
        failed ||
        !updates.some((update) => update.ref === ref) ||
        !updates.some((update) => update.ref === "refs/heads/main")
      ) {
        return
      }
      failed = true
      throw new Error("injected transport failure before atomic push")
    },
    undefined,
    undefined,
    async (_repo, prefix) => {
      if (!failed || omitted || prefix !== ref) return undefined
      omitted = true
      return new Map()
    },
  )
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(omitted).toBe(true)
  expect(outcome.merged).toContain("task/missing-next")
  expect(logRecords(outcome)).toContainEqual(
    expect.objectContaining({ kind: "warning", subject: "inconsistent-missing-chain", ref }),
  )
})

/** @failure 25708: a failed remote witness must name the ref instead of pretending the push did not land.
 * @level l3 @consumer queue operator
 */
it("fails a round with the unreadable remote ref named after publication", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitCommit(w, "task/read-failed", "one.txt")
  const ref = changesRef("main", "task/read-failed")
  let failed = false
  using _publish = beforeGitomicPublish(
    async (_repo, updates) => {
      if (
        failed ||
        !updates.some((update) => update.ref === ref) ||
        !updates.some((update) => update.ref === "refs/heads/main")
      ) {
        return
      }
      failed = true
      throw new Error("injected transport failure before atomic push")
    },
    undefined,
    undefined,
    async (_repo, prefix) => {
      if (failed && prefix === ref) throw new Error("injected remote reread outage")
      return undefined
    },
  )
  await expect(queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })).rejects.toThrow(
    /refs\/yrd\/main\/changes\/task\/read-failed could not be read: injected remote reread outage/u,
  )
})

/** @failure 26193: the first indexed merge could lose its target lease, consume a number, or miss the eventual merge. */
it("keeps a final first-round refusal and retries the next round's indexed merge atomically", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/cas-repeat"
  await submitCommit(w, branch, "one.txt")
  const ref = changesRef("main", branch)
  let firstRound = true
  let refused = 0
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (!firstRound || !updates.some((update) => update.ref === "refs/heads/main")) return
    const marker = updates.find((update) => update.ref === ref)?.expect
    if (marker === undefined) return
    refused++
    // A rival moved the target beside the change ref: after @cto a8b9146d a
    // chain-only refusal is retried inside transact, and a lost `also` lease
    // is what reaches the cas-refused path on the first attempt.
    throw new gitomic.Conflict(`lease lost, nothing published: ${ref} expected ${marker}, observed locked`, {
      refs: [ref, "refs/heads/main"],
    })
  })
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }
  const first = await queueRun(options)
  firstRound = false
  expect(refused).toBeGreaterThan(0)
  expect(first).toMatchObject({ exitCode: 0, merged: [] })
  expect(logRecords(first)).toContainEqual(
    expect.objectContaining({ kind: "warning", subject: "cas-refused", ref, count: 1 }),
  )
  expect((await readStatus(store, "main", branch)).status).toBe("merging")
  const before = await readStatus(store, "main", branch)
  if (before.tip === undefined || before.since === undefined) throw new Error("fixture lost its open marker")
  const published = await queueRun({
    ...options,
    notify: [{ name: "recorder", on: ["merged"], run: w.notifier }],
  })
  expect(published.merged).toEqual([branch])
  expect(logRecords(published).find((row) => row.kind === "remote-calls")?.["seam.noticeHistory.fetch"]).toBe(1)
  expect(published.line?.casRefused).toBeUndefined()
  expect(logRecords(published)).toContainEqual(expect.objectContaining({ kind: "merge", ref }))
  expect(recentCasRefusals(dirname(published.log), ref, before.tip, before.since)).toBe(0)
})

/** @failure A queue-owned configured event check failure could be billed as failed or let the next change pass.
 * @level l3 @consumer queue operator and submitter
 */
it("ends a queue-owned configured event check stuck and holds the next change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/a", "one.txt")
  await submitCommit(w, "task/b", "two.txt")

  const outcome = await queueRun({ ...(await w.options({ exit: 2 })), notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 2, failed: [], merged: [], stuck: ["task/a"] })
  const diagnostic = logRecords(outcome).find((record) => record.kind === "change" && record.decision === "stuck")
  expect(diagnostic).toMatchObject({ code: expect.any(String), subject: expect.any(String) })
  expect(diagnostic).not.toHaveProperty("owner")
  expect(await remoteTarget(w)).toBe(w.target)
  expect((await readStatus(store, "main", "task/a")).status).toBe("stuck")
  expect((await readStatus(store, "main", "task/b")).status).toBe("queued")
})

/** @failure A drop during a configured event check could leave a stale verdict to stop the line.
 * @level l3 @consumer queue operator and submitter
 */
it("discards a dropped event check once and continues with the next change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/a", "one.txt")
  await submitCommit(w, "task/b", "two.txt")

  // The check holds until the drop has landed, then runs its 0.25s: the drop is always mid-check.
  const hold = `${w.startedLog}.release`
  const running = queueRun({ ...(await w.options({ exit: 0, sleep: 0.25, hold })), notify: undefined })
  await checkRunning(w)
  await drop(store, { queue: "main", branch: "task/a", by: "operator" })
  writeFileSync(hold, "")

  const outcome = await running
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/b"], failed: [], stuck: [] })
  expect(readFileSync(w.startedLog, "utf8"), "the check waited on its hold").toContain("held")
  expect((await readStatus(store, "main", "task/a")).status).toBe("cancelled")
  expect(logRecords(outcome).filter((row) => row.kind === "discarded" && row.branch === "task/a")).toHaveLength(1)
})

/** @failure A new-head resubmit racing an event check could make the stale round throw and abandon the next change.
 * @level l3 @consumer queue operator and submitter
 */
it("discards a resubmitted event check once and continues with the next change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const first = await submitCommit(w, "task/a", "one.txt")
  await submitCommit(w, "task/b", "two.txt")

  // The check holds until the resubmit has landed, then runs its 0.25s: always mid-check.
  const hold = `${w.startedLog}.release`
  const running = queueRun({ ...(await w.options({ exit: 0, sleep: 0.25, hold })), notify: undefined })
  await checkRunning(w)
  await w.git(["checkout", "--quiet", "task/a"])
  writeFileSync(join(w.work, "resubmitted.txt"), "new head\n")
  await w.git(["add", "resubmitted.txt"])
  await w.git(["commit", "--quiet", "-m", "resubmit task/a"])
  const next = (await w.git(["rev-parse", "HEAD"])).trim()
  expect(next).not.toBe(first)
  const resubmitted = await submit(w.git, "origin", {
    branch: "task/a",
    target: { remote: "origin", branch: "main" },
    submitter: "@dev/2",
  })
  expect(resubmitted).toMatchObject({ head: next, retry: false })
  writeFileSync(hold, "")

  const outcome = await running
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/b"], failed: [], stuck: [] })
  expect(readFileSync(w.startedLog, "utf8"), "the check waited on its hold").toContain("held")
  expect(await readStatus(store, "main", "task/a")).toMatchObject({ status: "queued", commit: next })
  expect((await readStatus(store, "main", "task/b")).status).toBe("merged")
  expect(logRecords(outcome).filter((row) => row.kind === "discarded" && row.branch === "task/a")).toHaveLength(1)
})

/** @failure A new-head resubmit landing after the stale round COMPOSED a head but before it
 *           recorded those events let the round publish the superseded predecessor head.
 * @level l3 @consumer queue operator and submitter (@i/10-yrd/27363)
 */
it("merges only the newest head when a resubmit lands after compose", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const first = await submitCommit(w, "task/a", "one.txt")

  const verify = verifying.verifyCandidate
  let entered!: () => void
  const composed = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  const continueRun = new Promise<void>((resolve) => {
    release = resolve
  })
  // Hold only the ROUND's compose: the resubmit below composes through this
  // same verifier, and holding that one too would deadlock the test.
  let holding = true
  using _held = vi.spyOn(verifying, "verifyCandidate").mockImplementation(async (options) => {
    if (!holding) return verify(options)
    holding = false
    const outcome = await verify(options)
    entered()
    await continueRun
    return outcome
  })

  const running = queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  await composed

  // The author resubmits the SAME branch at a changed head while the round is
  // holding the composed predecessor — the 2026-10-03 #26941 sequence. The
  // changed head is a fresh line off main (as the corrected head was), so the
  // superseded head's content is absent from it rather than merely older.
  await w.git(["checkout", "--quiet", "--detach", "main"])
  writeFileSync(join(w.work, "resubmitted.txt"), "new head\n")
  await w.git(["add", "resubmitted.txt"])
  await w.git(["commit", "--quiet", "-m", "resubmit task/a"])
  const next = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["branch", "--force", "task/a", "HEAD"])
  await w.git(["checkout", "--quiet", "main"])
  expect(next).not.toBe(first)
  const resubmitted = await submit(w.git, "origin", {
    branch: "task/a",
    target: { remote: "origin", branch: "main" },
    submitter: "@dev/2",
  })
  expect(resubmitted).toMatchObject({ head: next, retry: false })
  release()

  const outcome = await running
  // The resubmission moved the chain while this round judged the change, so the
  // round keeps its hands off it: nothing of the superseded head lands.
  expect(outcome).toMatchObject({ exitCode: 0, merged: [], failed: [], stuck: [] })
  expect(await readStatus(store, "main", "task/a")).toMatchObject({ status: "queued", commit: next })

  // The next round lands it, at the newest head only.
  const finished = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(finished).toMatchObject({ exitCode: 0, merged: ["task/a"] })
  expect(await readStatus(store, "main", "task/a")).toMatchObject({ status: "merged", commit: next })
  await w.git(["fetch", "--quiet", "origin", "main"])
  const onTarget = spawnSync("git", ["merge-base", "--is-ancestor", first, "origin/main"], { cwd: w.work })
  expect(
    onTarget.status,
    `git merge-base --is-ancestor must exit 1 (not an ancestor), never 0/128; got ${onTarget.status}: ` +
      `${(onTarget.stderr ?? "").toString().trim()} — the superseded head ${first.slice(0, 12)} may have reached main`,
  ).toBe(1)
})

/** @failure A pause published during composition killed the service on a normal queue-tip lease race.
 * @level l3 @consumer queue operator
 */
it("re-reads a pause that wins the event merge lease and keeps the service round healthy", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/paused-event", "one.txt")
  const verify = verifying.verifyCandidate
  let entered!: () => void
  const composing = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  const continueRun = new Promise<void>((resolve) => {
    release = resolve
  })
  using _held = vi.spyOn(verifying, "verifyCandidate").mockImplementation(async (options) => {
    const outcome = await verify(options)
    entered()
    await continueRun
    return outcome
  })

  const running = queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  await composing
  await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "hold", at: new Date() })
  release()

  const outcome = await running
  expect(outcome).toMatchObject({ exitCode: 0, merged: [], stopped: { ring: "pause" } })
  expect(logRecords(outcome)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "warning",
        subject: "queue-lease-lost",
        expected: expect.any(String),
        actual: expect.any(String),
      }),
    ]),
  )
  expect(await remoteTarget(w)).toBe(w.target)
  expect((await readStatus(store, "main", "task/paused-event")).status).not.toBe("merged")
})

/** @failure A resume or override event on the queue ref was treated as a fatal merge lease loss.
 * @level l3 @consumer queue operator and service
 */
it.each(["resume", "override"] as const)(
  "defers a merge after a concurrent %s and retries with fresh ops",
  async (kind) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    await submitCommit(w, `task/${kind}-event`, "one.txt")
    const verify = verifying.verifyCandidate
    let entered!: () => void
    const composing = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const continueRun = new Promise<void>((resolve) => {
      release = resolve
    })
    using _held = vi.spyOn(verifying, "verifyCandidate").mockImplementation(async (options) => {
      const outcome = await verify(options)
      entered()
      await continueRun
      return outcome
    })

    const running = queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    await composing
    if (kind === "resume") {
      await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "brief hold", at: new Date() })
      await writeQueueEvent(store, "main", { type: "resumed", by: "operator", reason: "release", at: new Date() })
    } else {
      await writeQueueOverride(
        store,
        "main",
        {
          kind: "off",
          check: "lab-gate",
          until: new Date(Date.now() + 60_000),
          reason: "operator changed merge gate",
          actor: { by: "operator", verified: false },
        },
        ["lab-gate"],
        new Date(),
      )
    }
    release()

    const outcome = await running
    expect(outcome).toMatchObject({ exitCode: 0, merged: [], deferred: [`task/${kind}-event`] })
    expect(logRecords(outcome)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "warning",
          subject: "queue-lease-lost",
          expected: expect.any(String),
          actual: expect.any(String),
        }),
      ]),
    )
    expect(await remoteTarget(w)).toBe(w.target)
    expect((await readStatus(store, "main", `task/${kind}-event`)).status).not.toBe("merged")
    if (kind === "resume") {
      const retry = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
      expect(retry).toMatchObject({ exitCode: 0, merged: ["task/resume-event"] })
    }
  },
)

/** @failure 2026-11-26: 19 of 192 green runs lost their merge to queue-lease-lost when the only rows that moved
 *           the queue ref while they judged were the previous merge's `notified` rows, which change no authority.
 *           A pause riding in beside a notified row still loses the lease exactly as before.
 * @level l3 @consumer queue operator and submitter
 */
it.each(["notified", "notified then paused"] as const)(
  "publishes over a %s move of the queue ref only when every mover is notified",
  async (movers) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    // A direct merge the queue already observed: the anchor a later `notified` row names.
    const direct = await pushAroundQueue(w, "direct-notified.txt")
    const observed = await writeQueueEvent(store, "main", {
      type: "observed",
      by: QUEUE_RUN_WRITER,
      at: new Date(),
      commit: direct,
    })
    await submitCommit(w, "task/notified-race", "one.txt")
    const verify = verifying.verifyCandidate
    let entered!: () => void
    const composing = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const continueRun = new Promise<void>((resolve) => {
      release = resolve
    })
    using _held = vi.spyOn(verifying, "verifyCandidate").mockImplementation(async (options) => {
      const outcome = await verify(options)
      entered()
      await continueRun
      return outcome
    })

    const running = queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
    await composing
    const before = (await gitIn(w.remote)(["rev-parse", queueRef("main")])).trim()
    await writeQueueEvent(store, "main", {
      type: "notified",
      by: QUEUE_RUN_WRITER,
      at: new Date(),
      notice: { for: observed, to: "recorder", key: `${observed}:recorder`, result: "delivered" },
    })
    if (movers === "notified then paused") {
      await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "hold", at: new Date() })
    }
    release()

    const outcome = await running
    const records = logRecords(outcome)
    const leaseLost = records.filter((row) => row.kind === "warning" && row.subject === "queue-lease-lost")
    const retried = records.filter((row) => row.kind === "warning" && row.subject === "queue-notified-retry")
    if (movers === "notified") {
      expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/notified-race"], failed: [], stuck: [] })
      expect(leaseLost).toEqual([])
      expect(retried).toEqual([
        expect.objectContaining({ branch: "task/notified-race", expected: before, notified: 1 }),
      ])
      expect((await readStatus(store, "main", "task/notified-race")).status).toBe("merged")
      // The retry runs the staged callback again; the change chain must still record ONE prepared merge (@cto e20c79a9).
      const chain = await (await openEvents({ ...store, ref: changesRef("main", "task/notified-race") })).events()
      expect(chain.filter((event) => event.type === "merged")).toHaveLength(1)
      return
    }
    expect(outcome).toMatchObject({ exitCode: 0, merged: [], stopped: { ring: "pause" } })
    expect(retried).toEqual([])
    expect(leaseLost).toEqual([expect.objectContaining({ expected: before, actual: expect.any(String) })])
    expect(await remoteTarget(w)).toBe(direct)
    expect((await readStatus(store, "main", "task/notified-race")).status).not.toBe("merged")
  },
)

/** @failure A drop during composition threw from the stale event write and abandoned the next change.
 * @level l3 @consumer queue operator and submitter
 */
it("discards a dropped event judgement and continues the round", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/a", "one.txt")
  await submitCommit(w, "task/b", "two.txt")
  const verify = verifying.verifyCandidate
  let entered!: () => void
  const composing = new Promise<void>((resolve) => {
    entered = resolve
  })
  let release!: () => void
  const continueRun = new Promise<void>((resolve) => {
    release = resolve
  })
  using _held = vi.spyOn(verifying, "verifyCandidate").mockImplementation(async (options) => {
    const outcome = await verify(options)
    if (options.head === (await readStatus(store, "main", "task/a")).commit) {
      entered()
      await continueRun
    }
    return outcome
  })

  const running = queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  await composing
  await drop(store, { queue: "main", branch: "task/a", by: "operator" })
  release()

  const outcome = await running
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/b"] })
  expect((await readStatus(store, "main", "task/a")).status).toBe("cancelled")
  expect(logRecords(outcome).some((row) => row.kind === "discarded" && row.branch === "task/a")).toBe(true)
})

/** @failure A local-only component could be treated as a publishable hosted child.
 * @level l3 @consumer queue operator and repository readers
 */
it("fails a local-only component event without moving root main", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const child = join(w.workdir, "child")
  await w.git(["init", "--quiet", "--initial-branch=main", child])
  const childGit = gitIn(child)
  await childGit(["config", "user.email", "queue@yrd.test"])
  await childGit(["config", "user.name", "yrd"])
  writeFileSync(join(child, "child.txt"), "one\n")
  await childGit(["add", "child.txt"])
  await childGit(["commit", "--quiet", "-m", "child"])
  const childHead = (await childGit(["rev-parse", "HEAD"])).trim()
  await w.git(["config", "protocol.file.allow", "always"])
  for (const [key, value] of [
    ["path", "child"],
    ["url", child],
    ["branch", "main"],
  ] as const) {
    await w.git(["config", "-f", ".gitmodules", `submodule.child.${key}`, value])
  }
  await w.git(["add", ".gitmodules"])
  await w.git(["update-index", "--add", "--cacheinfo", `160000,${childHead},child`])
  await w.git(["commit", "--quiet", "-m", "declare child"])
  await w.git(["push", "--quiet", "origin", "main"])
  await w.git(["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--", "child"])
  const target = await remoteTarget(w)
  const queueTip = await createWorldEventQueue(w, target)
  await w.git(["checkout", "--quiet", "-b", "task/component", "main"])
  writeFileSync(join(w.work, "one.txt"), "one\n")
  await w.git(["add", "one.txt"])
  await w.git(["commit", "--quiet", "-m", "one"])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["push", "--quiet", "origin", "task/component"])
  await w.git(["checkout", "--quiet", "main"])
  // A local-file component URL cannot pass submit's hosted-identity check;
  // record the same opened event to prove the runner still refuses its publication.
  const chain = await openEvents({ ...store, ref: changesRef("main", "task/component") })
  await chain.append([changeInput("opened", { queueTip, at: new Date(), commit: head, by: "@dev/2" })], {
    expect: null,
  })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/component"], merged: [] })
  expect(await remoteTarget(w)).toBe(target)
  expect((await readStatus(store, "main", "task/component")).status).toBe("failed")
})

/** @failure An event round reported no direct merges after the target moved around the queue.
 * @level l3 @consumer queue operator
 */
it("reports a direct merge after the declaration and still merges the queued change", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct.txt")
  const secondDirect = await editDeclarationAroundQueue(w, "# edited around the queue\n{}\n")
  await submitCommit(w, "task/after-direct", "one.txt")

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, directMerges: [direct, secondDirect], merged: ["task/after-direct"] })
  expect(logRecords(outcome).filter((row) => row.kind === "merged-direct")).toMatchObject([
    { branch: "main", commit: direct },
    { branch: "main", commit: secondDirect },
  ])
  expect((await readStatus(store, "main", "task/after-direct")).status).toBe("merged")
  expect(await w.git(["rev-parse", `${await remoteTarget(w)}^1`])).toMatch(new RegExp(secondDirect))
  const later = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(later.directMerges).toEqual([])
})

/** @failure A direct-only target move was reported again after its durable observation.
 * @level l3 @consumer queue operator and notification consumer
 */
it("observes a direct-only commit once on the queue chain", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-only.txt")
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }

  const first = await queueRun(options)
  const second = await queueRun(options)

  expect(first.directMerges).toEqual([direct])
  expect(second.directMerges).toEqual([])
  expect(logRecords(second).filter((row) => row.kind === "merged-direct")).toEqual([])
  const observed = (await readEventQueue(store, "main")).observed[direct]
  expect(observed?.id).toMatch(/^[0-9a-f]{40}$/)
  const chain = await (await openEvents({ ...store, ref: queueRef("main") })).events()
  expect(chain.find((event) => event.id === observed?.id)).toMatchObject({
    type: "observed",
    links: [direct],
    props: expect.arrayContaining([
      ["Commit", direct],
      ["Reason", "direct"],
    ]),
  })
})

/** @failure 25736: an exhausted queue-event CAS retry ended the supervised round as an unknown error,
 * and a second observation could report the round's original marker instead of the first observed event.
 * @level l2 @consumer Hab's yrd service
 */
it("bounds the queue observation retry and leaves it for the next round", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-retry.txt")
  const secondDirect = await pushAroundQueue(w, "second-direct-retry.txt")
  const ref = queueRef("main")
  let refusals = 0
  let allowedFirst = false
  using publication = beforeGitomicPublish(async (_repo, updates, remote) => {
    if (remote !== "origin" || !updates.some((update) => update.ref === ref)) return
    if (!allowedFirst) {
      allowedFirst = true
      return
    }
    refusals++
    // The second observation refuses without rival progress after the first landed.
    throw new gitomic.Conflict(`lease lost on ${ref}`, { refs: [ref] })
  })
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined, retryBudgetMs: 1 }

  let exhausted: unknown
  try {
    await queueRun(options)
  } catch (error) {
    exhausted = error
  }
  const firstObserved = (await readEventQueue(store, "main")).observed[direct]?.id
  expect(firstObserved).toMatch(/^[0-9a-f]{40}$/u)
  expect(exhausted).toMatchObject({
    name: "QueueRunEventRetryExhausted",
    site: "observed",
    marker: firstObserved,
    budgetMs: 1,
    cause: { name: "RetriesExhausted", budgetMs: 1 },
  })
  expect(refusals).toBeGreaterThan(0)
  expect((await readEventQueue(store, "main")).observed[secondDirect]).toBeUndefined()
  const journal = readdirSync(join(w.workdir, "logs")).find((name) => name.endsWith(".jsonl"))
  if (journal === undefined) throw new Error("exhausted round left no journal")
  const rows = readFileSync(join(w.workdir, "logs", journal), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(rows).toContainEqual(
    expect.objectContaining({
      kind: "warning",
      subject: "cas-refused",
      site: "observed",
      ref,
      marker: firstObserved,
      budgetMs: 1,
    }),
  )

  publication.mockRestore()
  const next = await queueRun({ ...options, retryBudgetMs: 5_000 })
  expect(next.directMerges).toEqual([secondDirect])
  expect((await readEventQueue(store, "main")).observed[secondDirect]?.id).toMatch(/^[0-9a-f]{40}$/u)
}, 60_000)

/** @failure A direct notice was kept only in the local journal and sent again after a restart.
 * @level l3 @consumer merge queue notification recipient
 */
it("settles a direct-merge notice on the queue chain across an empty journal", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-notice.txt")
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions

  expect((await queueRun(options)).directMerges).toEqual([direct])
  const observed = (await readEventQueue(store, "main")).observed[direct]
  expect(observed).toBeDefined()
  expect((await readEventQueue(store, "main")).notices[`${observed?.id}:recorder`]).toMatchObject({
    for: observed?.id,
    to: "recorder",
    result: "delivered",
  })
  expect(messages(w)).toEqual([
    { change: direct, record: "merged-direct", endingId: observed?.id, endedAt: expect.any(String) },
  ])

  const restarted = await queueRun({ ...options, workdir: join(w.workdir, "fresh-journal") })
  expect(restarted.directMerges).toEqual([])
  expect(messages(w)).toEqual([
    { change: direct, record: "merged-direct", endingId: observed?.id, endedAt: expect.any(String) },
  ])
  // 29697 row 1: a round attributes its remote calls to a caller, and its bar is `unattributed`'s SHARE of
  // `remote_ms`, never the absence of a key (@cto c6505435). The positive anchor here is the round's own
  // opening read: 29729 leaves a quiet round naming no `seam.noticeOwed` at all, which is a fact about an
  // absent read and cannot carry this row by itself (@cto 2005254e). The anchor was the pre-pick read until
  // queue-30s phase 0(g) slice 2: with no change chain in the round's listing that read now asks the remote
  // nothing, so this round names no `seam.prePick` either.
  const counted = logRecords(restarted).at(-1)
  const seamKeys = Object.keys(counted ?? {}).filter((key) => key.startsWith("seam."))
  const shares = JSON.stringify({
    seamKeys,
    remote_ms: counted?.remote_ms,
    unattributed_ms: counted?.["seam.unattributed.remote_ms"],
  })
  expect(seamKeys.filter((key) => key.startsWith("seam.roundOpen.")).length, shares).toBeGreaterThan(0)
  expect(
    seamKeys.filter((key) => key.startsWith("seam.prePick.")),
    shares,
  ).toEqual([])
  expect(Number(counted?.["seam.unattributed.remote_ms"] ?? 0), JSON.stringify(seamKeys)).toBeLessThan(
    Number(counted?.remote_ms) * 0.05,
  )
})

/** @failure 29729: a quiet round — six observed direct commits, every one of them already notified by an earlier
 * round — re-read its own queue ref once per entry: six list+fetch pairs for work that round had nothing left to
 * settle. The loop decides from the projection the round already holds, and reads only where that state says a
 * notice is still owed (@cto 2005254e).
 * @level l2 @consumer Hab's yrd service
 */
it("settles six notified direct commits in a quiet round without reading the queue ref", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  // The first round records the notify floors; the baseline is the same queue's second round, quiet and with
  // nothing observed yet. It is this round with the six settled entries taken out, so a quiet round that settles
  // them locally must spawn exactly its git processes and no more.
  await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions)
  const baseline = await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions)
  const directs = [
    await pushAroundQueue(w, "direct-1.txt"),
    await pushAroundQueue(w, "direct-2.txt"),
    await pushAroundQueue(w, "direct-3.txt"),
    await pushAroundQueue(w, "direct-4.txt"),
    await pushAroundQueue(w, "direct-5.txt"),
    await pushAroundQueue(w, "direct-6.txt"),
  ]
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions

  const settling = await queueRun(options)

  expect(settling.directMerges).toEqual(directs)
  const state = await readEventQueue(store, "main")
  expect(Object.keys(state.observed).sort()).toEqual([...directs].sort())
  for (const commit of directs) {
    expect(state.notices[`${state.observed[commit]?.id}:recorder`], commit).toMatchObject({
      for: state.observed[commit]?.id,
      to: "recorder",
      result: "delivered",
    })
  }
  expect(messages(w)).toHaveLength(directs.length)
  // The quiet round: nothing new to merge, and every notice already recorded.
  const quiet = await queueRun({ ...options, workdir: join(w.workdir, "quiet-journal") })

  expect(quiet.directMerges).toEqual([])
  expect(messages(w)).toHaveLength(directs.length)
  const seamKeys = seamKeysNamed(quiet)
  // THE LIVE DEFECT. Every one of the loop's reads is a git process, and the round's own `remote-calls` row counts
  // them, so this is the measurement: six settled entries add nothing to a round that settles them locally.
  // RED by revert: at 6fc34049 each settled entry re-read the ref, and this count came back 6 higher.
  const counted = logRecords(quiet).find((row) => row.kind === "remote-calls")
  const reference = logRecords(baseline).find((row) => row.kind === "remote-calls")
  expect(reference?.processes, JSON.stringify(reference)).toBeGreaterThan(0)
  expect(counted?.processes, JSON.stringify(counted)).toBe(reference?.processes)
  expect(
    seamKeys.filter((key) => key.startsWith("seam.noticeOwed.")),
    JSON.stringify(seamKeys),
  ).toEqual([])
  expect(
    seamKeys.filter((key) => key.startsWith("seam.unattributed.")),
    JSON.stringify(seamKeys),
  ).toEqual([])

  // The settling round names its own writes and its own reads, so the quiet round above cannot pass this row by
  // measuring nothing (@cto c6505435).
  const settlingCounted = logRecords(settling).find((row) => row.kind === "remote-calls")
  expect(
    Object.keys(settlingCounted ?? {}).filter((key) => key.startsWith("seam.observed.")).length,
    JSON.stringify(settlingCounted),
  ).toBeGreaterThan(0)
  expect(settlingCounted?.["seam.noticeOwed.ls-remote"], JSON.stringify(settlingCounted)).toBe(6)
  expect(settlingCounted?.["seam.noticeOwed.fetch"], JSON.stringify(settlingCounted)).toBe(6)
})

/** @failure 29729: the known state settles only what it can — a recorded notice, or a floor that calls the ending
 * old. An entry it cannot settle earns exactly ONE fresh read, and the guard and the owed decision are both
 * re-taken on that read before the tell, so the window is the one notify command base had (@cto 2005254e).
 * @level l2 @consumer merge queue notification recipient
 */
it("reads the queue ref exactly once before it tells an owed direct notice", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-owed.txt")
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions

  const outcome = await queueRun(options)

  expect(outcome.directMerges).toEqual([direct])
  expect(messages(w)).toHaveLength(1)
  const counted = logRecords(outcome).at(-1)
  const seamKeys = Object.keys(counted ?? {}).filter((key) => key.startsWith("seam."))
  expect(counted?.["seam.noticeOwed.ls-remote"], JSON.stringify(seamKeys)).toBe(1)
  expect(counted?.["seam.noticeOwed.fetch"], JSON.stringify(seamKeys)).toBe(1)
})

/** @failure 29729: A2 settles from the queue state the round read at its own loop entry, so a rival that moves the
 * queue ref before the notice write must still give exactly one tell and one record — the write retries against the
 * live tip rather than the round trusting its stale read.
 * @level l2 @consumer merge queue notification recipient
 */
it("settles one direct notice when a rival moves the queue ref before the notice write", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-rival.txt")
  const ref = queueRef("main")
  // The rival lands while this round is publishing its own queue write, after the round seeded its known state
  // and before its own tell - the window another workdir's round opens (@cto 2005254e, B1).
  const rivalAsked = join(w.workdir, "rival-asked")
  writeFileSync(w.notifier, `#!/bin/sh\ncat >> "${w.notifyLog}"\ntouch "${rivalAsked}"\n`)
  chmodSync(w.notifier, 0o755)
  let moved = 0
  using publication = beforeGitomicPublish(async (_repo, updates, remote) => {
    if (remote !== "origin" || moved > 0 || !updates.some((update) => update.ref === ref)) return
    if (!existsSync(rivalAsked)) return
    moved++
    // A move that leaves the effective ops state exactly as the round read it: pause and release, both landed.
    await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "rival move", at: new Date() })
    await writeQueueEvent(store, "main", { type: "resumed", by: "operator", reason: "rival move", at: new Date() })
  })
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions

  const outcome = await queueRun(options)

  expect(outcome).toMatchObject({ exitCode: 0, directMerges: [direct] })
  expect(moved).toBe(1)
  const state = await readEventQueue(store, "main")
  const observed = state.observed[direct]
  if (observed === undefined) throw new Error("fixture did not observe the direct merge")
  const chain = await (await openEvents({ ...store, ref })).events()
  // One record: the rival's move is kept and the notice is appended above the live tip, never over the stale one.
  expect(chain.filter((event) => event.type === "notified").map((event) => event.id)).toEqual([
    state.notices[`${observed.id}:recorder`]?.id,
  ])
  // The rival's own move is on the chain, so this row really did settle over a moved ref.
  expect(
    chain.filter((event) => event.props.some(([key, value]) => key === "Reason" && value === "rival move")),
  ).toHaveLength(2)
  expect(state.notices[`${observed.id}:recorder`]).toMatchObject({
    for: observed.id,
    to: "recorder",
    result: "delivered",
  })
  // One tell: the notice was sent once, for this observed event.
  expect(messages(w)).toEqual([
    { change: direct, record: "merged-direct", endingId: observed.id, endedAt: expect.any(String) },
  ])
})

/** @failure 29729: another round can record the notice between this round's own read of the queue and its tell —
 * the round lock is a per-workdir flock, so that is legal and not exotic. Deciding from the seeded state alone
 * tells the recipient a second time, which is the B1 stop condition. The entry the known state cannot settle is
 * re-decided on a fresh read, so the round stays quiet and the rival's one tell and one record stand alone
 * (@cto 2005254e, B1).
 * @level l2 @consumer merge queue notification recipient
 */
it("does not tell a direct notice a rival round recorded after its own queue read", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  // A first round records the floors, so this round's first write to the queue ref is its own `observed` event:
  // the rival lands after this round has read the queue, which is B1's ordering.
  await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions)
  const direct = await pushAroundQueue(w, "direct-b1.txt")
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions
  const ref = queueRef("main")
  let rivalObserved: string | undefined
  using _publication = beforeGitomicPublish(async (_repo, updates, remote) => {
    if (remote !== "origin" || rivalObserved !== undefined || !updates.some((update) => update.ref === ref)) return
    // Round B, seeded after round A read the queue: it observes the same direct merge and tells the recipient
    // through the same notifier a settling round runs.
    rivalObserved = await writeQueueEvent(store, "main", {
      type: "observed",
      by: QUEUE_RUN_WRITER,
      at: new Date(),
      commit: direct,
    })
    spawnSync(w.notifier, {
      input: `${JSON.stringify({
        change: direct,
        record: "merged-direct",
        endingId: rivalObserved,
        endedAt: new Date().toISOString(),
      })}\n`,
    })
    await writeQueueEvent(store, "main", {
      type: "notified",
      by: QUEUE_RUN_WRITER,
      at: new Date(),
      notice: { for: rivalObserved, to: "recorder", key: `${rivalObserved}:recorder`, result: "delivered" },
    })
  })

  const outcome = await queueRun(options)

  // The round's own write deduped onto the rival's observed event, so this row really did run B1's interleaving.
  const state = await readEventQueue(store, "main")
  expect(state.observed[direct]?.id).toBe(rivalObserved)
  // One tell and one record: the rival's. The round under test added neither.
  expect(messages(w)).toEqual([
    { change: direct, record: "merged-direct", endingId: rivalObserved, endedAt: expect.any(String) },
  ])
  expect(outcome).toMatchObject({ exitCode: 0, directMerges: [direct] })
  const chain = await (await openEvents({ ...store, ref })).events()
  expect(chain.filter((event) => event.type === "notified")).toHaveLength(1)
})

/** @failure 29729: the guard has to be real on the read a notice's decision is taken on. The first entry's tell is
 * where a rival rewrites the queue ref, so at the second entry's fresh read the observed record is gone: the round
 * must refuse loudly rather than tell a recipient about an ending its own queue no longer holds (@cto 2005254e).
 * @level l2 @consumer merge queue notification recipient
 */
it("refuses the second direct notice when the publish hook drops its observed entry before the fresh read", async () => {
  const w = await world({ notifyNames: ["first", "second"] })
  await createWorldEventQueue(w)
  // Record the floors first, so this round's own first write to the queue ref is its `observed` event and the
  // second is the first entry's notice: the first tell has run by the time the rewrite below lands.
  await queueRun({
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [
      { name: "first", on: ["merged-direct"], run: w.notifier },
      { name: "second", on: ["merged-direct"], run: w.notifier },
    ],
  } satisfies QueueRunOptions)
  const ref = queueRef("main")
  const before = (await gitIn(w.remote)(["rev-parse", ref])).trim()
  await pushAroundQueue(w, "direct-rewritten.txt")
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [
      { name: "first", on: ["merged-direct"], run: w.notifier },
      { name: "second", on: ["merged-direct"], run: w.notifier },
    ],
  } satisfies QueueRunOptions
  let queueWrites = 0
  let rewound = 0
  using _publication = beforeGitomicPublish(
    async (_repo, updates, remote) => {
      if (remote !== "origin" || !updates.some((update) => update.ref === ref)) return
      queueWrites++
    },
    undefined,
    async (_repo, updates, remote) => {
      if (remote !== "origin" || queueWrites !== 2 || rewound > 0 || !updates.some((u) => u.ref === ref)) return
      rewound++
      await gitIn(w.remote)(["update-ref", ref, before])
    },
  )

  await expect(queueRun(options)).rejects.toThrow(/direct notice lost observed/)
  expect(rewound).toBe(1)
  // The first recipient was told and the second was not: at 6fc34049 the second tell landed before the throw.
  expect(messages(w)).toHaveLength(1)
})

/** @failure An old observed event fell outside Gitomic's default 50-event read,
 * crashing every later queue round even though its notice was settled.
 * @level l2 @consumer Hab's yrd service
 */
it("reads a settled direct notice beyond the default event window", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-notice-depth.txt")
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged-direct"], run: w.notifier }],
  } satisfies QueueRunOptions

  expect((await queueRun(options)).directMerges).toEqual([direct])
  const observed = (await readEventQueue(store, "main")).observed[direct]
  if (observed === undefined) throw new Error("fixture did not record the direct merge")
  for (let index = 0; index < 25; index++) {
    await writeQueueEvent(store, "main", { type: "paused", by: "operator", reason: "depth", at: new Date() })
    await writeQueueEvent(store, "main", { type: "resumed", by: "operator", reason: "depth", at: new Date() })
  }
  expect(
    (await (await openEvents({ ...store, ref: queueRef("main") })).events()).some((event) => event.id === observed.id),
  ).toBe(false)

  const restarted = await queueRun({ ...options, workdir: join(w.workdir, "fresh-depth-journal") })
  expect(restarted.directMerges).toEqual([])
  expect(messages(w)).toEqual([
    { change: direct, record: "merged-direct", endingId: observed.id, endedAt: expect.any(String) },
  ])
}, 60_000)

/** @failure 25736: an exhausted direct-notice queue transaction escaped as an unknown round error.
 * @level l2 @consumer Hab's yrd service and direct-merge notification recipient
 */
it("bounds the direct-notice retry and settles it in the next round", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-notice-retry.txt")
  const base = { ...(await w.options({ exit: 0 })), checks: [] }
  // The floor is recorded without delivering: the entry wants no ending, so the
  // next run (under the conflict hook) has no first-snapshot write left to do.
  const recorder = { name: "recorder", on: [] as const, run: w.notifier }
  expect((await queueRun({ ...base, notify: [recorder] })).directMerges).toEqual([direct])
  const observed = (await readEventQueue(store, "main")).observed[direct]
  if (observed === undefined) throw new Error("fixture did not record the direct merge")
  const ref = queueRef("main")
  let refusals = 0
  using publication = beforeGitomicPublish(async (_repo, updates, remote) => {
    if (remote !== "origin" || !updates.some((update) => update.ref === ref)) return
    refusals++
    throw new gitomic.Conflict(`lease lost on ${ref}`, { refs: [ref] })
  })
  const options = {
    ...base,
    notify: [{ name: "recorder", on: ["merged-direct" as const], run: w.notifier }],
    retryBudgetMs: 1,
  } satisfies QueueRunOptions

  await expect(queueRun(options)).rejects.toMatchObject({
    name: "QueueRunEventRetryExhausted",
    site: "notified",
    budgetMs: 1,
    cause: { name: "RetriesExhausted", budgetMs: 1 },
  })
  expect(refusals).toBeGreaterThan(0)
  expect((await readEventQueue(store, "main")).notices[`${observed.id}:recorder`]).toBeUndefined()

  publication.mockRestore()
  const next = await queueRun({ ...options, retryBudgetMs: 5_000 })
  expect(next.directMerges).toEqual([])
  expect((await readEventQueue(store, "main")).notices[`${observed.id}:recorder`]).toMatchObject({
    for: observed.id,
    to: "recorder",
    result: "delivered",
  })
}, 60_000)

it("retains a failed direct-merge delivery with a reason and does not retry it next round", async () => {
  const w = await world({ notifyNames: ["rejecting"] })
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const direct = await pushAroundQueue(w, "direct-failed-notice.txt")
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "rejecting", on: ["merged-direct"], run: "exit 7" }],
  } satisfies QueueRunOptions

  expect((await queueRun(options)).directMerges).toEqual([direct])
  const state = await readEventQueue(store, "main")
  const observed = state.observed[direct]
  expect(state.notices[`${observed?.id}:rejecting`]).toMatchObject({
    for: observed?.id,
    result: "failed",
    reason: expect.stringMatching(/exit|7/),
  })
  const retry = await queueRun({ ...options, workdir: join(w.workdir, "fresh-failure-journal") })
  expect(retry.directMerges).toEqual([])
  expect((await readEventQueue(store, "main")).notices[`${observed?.id}:rejecting`]).toEqual(
    state.notices[`${observed?.id}:rejecting`],
  )
})

/** @failure A later event round mistook the queue's own merge for a direct merge.
 * @level l3 @consumer queue operator
 */
it("accounts for its earlier merged event when scanning a later round", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/first", "one.txt")
  const first = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(first.merged).toEqual(["task/first"])

  await w.git(["checkout", "--quiet", "main"])
  await w.git(["pull", "--ff-only", "origin", "main"])
  const direct = await pushAroundQueue(w, "later-direct.txt")
  await submitCommit(w, "task/second", "two.txt")
  const second = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(second).toMatchObject({ exitCode: 0, directMerges: [direct], merged: ["task/second"] })
  expect(logRecords(second).filter((row) => row.kind === "merged-direct")).toMatchObject([{ commit: direct }])
  expect((await readStatus(store, "main", "task/second")).status).toBe("merged")
})

/** @failure A rival lower-stack merge was omitted from the upper delivery's base, repeating its issue intents.
 * @level l3 @consumer queue operator
 */
it("bounds an observed upper stack after a rival records its lower merge", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const lowerBranch = "task/z-lower"
  const upperBranch = "task/a-upper"
  const lower = await submitCommit(w, lowerBranch, "one.txt")
  await w.git(["checkout", "--quiet", "-b", upperBranch, lowerBranch])
  writeFileSync(join(w.work, "upper.txt"), "upper")
  await w.git(["add", "upper.txt"])
  await w.git(["commit", "--quiet", "-m", "upper"])
  await submit(w.git, "origin", {
    branch: upperBranch,
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await w.git(["checkout", "--quiet", "main"])
  await w.git(["merge", "--quiet", "--ff-only", upperBranch])
  await w.git(["push", "--quiet", "origin", "main"])
  let injected = false
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (injected) return
    const selected = updates.find((update) => update.ref === changesRef("main", lowerBranch))
    if (selected?.expect === undefined) return
    injected = true
    await appendChangeEvent(store, "main", lowerBranch, selected.expect, {
      type: "merged",
      at: new Date(),
      commit: lower,
      base: w.target,
      reason: `observed on target at ${lower}`,
    })
  })
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(injected).toBe(true)
  expect(outcome.exitCode).toBe(0)
  expect(outcome.merged).toEqual(expect.arrayContaining([lowerBranch, upperBranch]))
  const events = await (await openEvents({ ...store, ref: changesRef("main", upperBranch) })).events()
  expect(
    trailer(
      events.findLast((event) => event.type === "merged")!,
      "Base",
    ),
  ).toBe(lower)
})

/** @failure 42230 review F4 (@cto 5262b5a3): the round reads only live chains since #42230, but an observed change's
 * recorded base rests on every earlier delivery. Once the lower change's chain was archived, an upper change stacked on
 * it and then seen on target recorded its opened base instead, so its introduced range wrongly took in the lower's
 * commits.
 * @level l3 @consumer issue completion and landing attribution, which read an observed merge's Base
 */
it("bounds an observed upper stack by a lower merge whose chain is archived (42230 F4)", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const lowerBranch = "task/z-archived-lower"
  const upperBranch = "task/a-later-upper"
  const lower = await submitCommit(w, lowerBranch, "lower.txt")
  await w.git(["checkout", "--quiet", "-b", upperBranch, lowerBranch])
  writeFileSync(join(w.work, "upper.txt"), "upper")
  await w.git(["add", "upper.txt"])
  await w.git(["commit", "--quiet", "-m", "upper"])
  await submit(w.git, "origin", {
    branch: upperBranch,
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  // The lower change is delivered, then its ended chain is archived a week on.
  await w.git(["checkout", "--quiet", "main"])
  await w.git(["merge", "--quiet", "--ff-only", lowerBranch])
  await w.git(["push", "--quiet", "origin", "main"])
  const lowerTip = (await (await openEvents({ ...store, ref: changesRef("main", lowerBranch) })).events()).at(-1)?.id
  if (lowerTip === undefined) throw new Error("fixture: the lower change has no chain")
  const endedAt = new Date()
  await appendChangeEvent(store, "main", lowerBranch, lowerTip, {
    type: "merged",
    at: endedAt,
    commit: lower,
    base: w.target,
    reason: `observed on target at ${lower}`,
  })
  await archiveQueue(store, "main", {
    dryRun: false,
    at: new Date(endedAt.getTime() + 8 * 86_400_000),
    by: QUEUE_RUN_WRITER,
  })
  const origin = gitIn(w.remote)
  expect(await refAt(origin, changesRef("main", lowerBranch))).toBeUndefined()
  // Then the upper change lands on target outside the queue, and a round observes it.
  await w.git(["merge", "--quiet", "--ff-only", upperBranch])
  await w.git(["push", "--quiet", "origin", "main"])
  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
  expect(outcome.exitCode).toBe(0)
  expect(outcome.merged).toEqual([upperBranch])
  const events = await (await openEvents({ ...store, ref: changesRef("main", upperBranch) })).events()
  expect(
    trailer(
      events.findLast((event) => event.type === "merged")!,
      "Base",
    ),
  ).toBe(lower)
})

/** @failure A prior observed merged event did not account for the direct commit it kept.
 * @level l3 @consumer queue operator
 */
it("uses an existing observed merged event as the direct boundary", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/observed-direct", "one.txt")
  await w.git(["checkout", "--quiet", "main"])
  await w.git(["merge", "--ff-only", "task/observed-direct"])
  await w.git(["push", "--quiet", "origin", "main"])
  const change = await readStatus(store, "main", "task/observed-direct")
  if (change.tip === undefined) throw new Error("submitted event has no tip")
  await expect(
    appendChangeEvent(store, "main", "task/observed-direct", change.tip, {
      type: "merged",
      at: new Date(),
      commit: head,
      writer: "yrd-run",
    }),
  ).rejects.toThrow(/writer.*reserved/)
  await expect(
    appendPublishedMerge(store, "main", "task/observed-direct", change.tip, {
      at: new Date(),
      commit: head,
      targetExpect: head,
      queueTip: (await readEventQueue(store, "main")).tip,
    }),
  ).rejects.toThrow(/target.*move/)
  await appendChangeEvent(store, "main", "task/observed-direct", change.tip, {
    type: "merged",
    at: new Date(),
    commit: head,
  })

  const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

  expect(outcome).toMatchObject({ exitCode: 0, directMerges: [], merged: [] })
  expect(logRecords(outcome).filter((row) => row.kind === "merged-direct")).toEqual([])
  expect(await remoteTarget(w)).toBe(head)
})

/** @failure The publication proof skips children unchanged from the candidate's first parent (30645). That holds
 * only while main reaches the candidate from that parent alone; a merge leased on a first parent main has left
 * would land children nobody proved.
 * @level l3 @consumer queue publication proof
 */
it("refuses to move main from a first parent the remote main has left (30645)", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const firstParent = await remoteTarget(w)
  const head = await submitCommit(w, "task/left-parent", "one.txt")
  const change = await readStatus(store, "main", "task/left-parent")
  if (change.tip === undefined) throw new Error("submitted event has no tip")
  // A rival moves main after the candidate was composed on firstParent.
  writeFileSync(join(w.work, "rival.txt"), "rival\n")
  await w.git(["add", "rival.txt"])
  await w.git(["commit", "--quiet", "-m", "rival"])
  await w.git(["push", "--quiet", "origin", "main"])
  const rival = await remoteTarget(w)
  expect(rival).not.toBe(firstParent)

  await expect(
    appendPublishedMerge(store, "main", "task/left-parent", change.tip, {
      at: new Date(),
      commit: head,
      targetExpect: firstParent,
      queueTip: (await readEventQueue(store, "main")).tip,
    }),
  ).rejects.toThrow(`lease lost, nothing published: refs/heads/main is at ${rival}, not ${firstParent}`)
  expect(await remoteTarget(w)).toBe(rival)
  expect((await readStatus(store, "main", "task/left-parent")).status).not.toBe("merged")
})

/** @failure A submitted head stays open after landing, or an unsubmitted sibling is attributed that delivery.
 * @level l3 @consumer queue operator and submitter reading the CLI and merged notice
 */
it("observes a submitted head on the target without attributing its unsubmitted sibling", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const head = await submitCommit(w, "task/observed-by-run", "observed.txt")
  // #31910: a real advertised sibling has no submission; landing its source cannot create one.
  const sibling = "task/unsubmitted-sibling"
  await w.git(["branch", sibling, head])
  await w.git(["push", "--quiet", "origin", sibling])
  const cliChanges = async () => {
    let stdout = ""
    let stderr = ""
    const exit = await runYrdProcess(["bun", "yrd", "queue", "list", "--json", "--all", "--drafts", "--fresh"], {
      cwd: w.work,
      color: false,
      localBranchProtections: null,
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    })
    expect(exit, stderr).toBe(0)
    // ADR-0033 schema 2 publishes the change projection under `published`; there is no root `changes` array.
    const document = JSON.parse(stdout) as {
      published: { changes: { branch: string; head: string; state: string }[] }
    }
    return document.published.changes
  }
  expect((await cliChanges()).find((row) => row.branch === sibling)).toMatchObject({ head, state: "draft" })
  await w.git(["checkout", "--quiet", "main"])
  await w.git(["merge", "--ff-only", "task/observed-by-run"])
  await w.git(["push", "--quiet", "origin", "main"])
  const options = {
    ...(await w.options({ exit: 0 })),
    checks: [],
    notify: [{ name: "recorder", on: ["merged"] as const, run: w.notifier }],
  }

  const observed = await queueRun(options)

  await settleMergedNotices(w)
  expect(observed).toMatchObject({ directMerges: [head], merged: ["task/observed-by-run"] })
  const listed = await cliChanges()
  expect(listed.find((row) => row.branch === "task/observed-by-run")).toMatchObject({ head, state: "merged" })
  expect(listed.filter((row) => row.branch === sibling)).toEqual([])
  expect(
    messages(w)
      .filter((message) => message.record === "merged")
      .map((message) => message.change),
  ).toEqual([changeName({ branch: "task/observed-by-run", head })])
  expect(await readStatus(store, "main", "task/observed-by-run")).toMatchObject({
    status: "merged",
    commit: head,
  })
  expect((await readEventQueue(store, "main")).observed[head]?.branch).toBe("task/observed-by-run")
  expect((await queueRun(options)).directMerges).toEqual([])
})

/** @failure Cleanup loses exact component pins when the published root differs from the submitted root.
 * @level l3 @consumer yrd local component branch retirement
 */
it.each(["published", "observed", "observed-ff"] as const)(
  "retains actual %s root gitlinks on its landing event",
  async (producer) => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queueTip = await createWorldEventQueue(w)
    const branch = `task/gitlinks-${producer}`
    const head = await submitCommit(w, branch, "submitted.txt")
    await w.git(["checkout", "--quiet", branch])
    // The submitted root has no component; the actual landing commit introduces one.
    // These pins are tree metadata only: this producer never needs to fetch a child.
    const pins = [{ path: "vendor/child", target: w.target }]
    await w.git(["config", "-f", ".gitmodules", "submodule.child.path", pins[0]!.path])
    await w.git(["config", "-f", ".gitmodules", "submodule.child.url", "https://github.com/yrd-fixture/child.git"])
    await w.git(["add", ".gitmodules"])
    await w.git(["update-index", "--add", "--cacheinfo", `160000,${pins[0]!.target},${pins[0]!.path}`])
    await w.git(["commit", "--quiet", "-m", "actual root landing with component"])
    let landed = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    let endingId: string | undefined
    if (producer === "published") {
      let tip = (await readStatus(store, "main", branch)).tip!
      for (const type of ["verifying", "checking", "merging"] as const) {
        tip = await appendChangeEvent(store, "main", branch, tip, { type, at: new Date(), commit: landed })
      }
      endingId = await appendPublishedMerge(store, "main", branch, tip, {
        at: new Date(),
        commit: landed,
        targetExpect: w.target,
        queueTip,
        opsFences: [],
      })
    } else {
      if (producer === "observed-ff") {
        await w.git(["merge", "--ff-only", landed])
      } else {
        await w.git(["merge", "--no-ff", landed, "-m", "observed root merge with component"])
        landed = (await w.git(["rev-parse", "HEAD"])).trim()
      }
      await w.git(["push", "--quiet", "origin", "main"])
      const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })
      expect(outcome.merged).toEqual([branch])
    }
    const state = await readStatus(store, "main", branch)
    const deliveredPins = producer === "observed-ff" ? [] : pins
    expect(state).toMatchObject({
      status: "merged",
      commit: head,
      merge: producer === "observed-ff" ? head : landed,
      landedGitlinks: deliveredPins,
    })
    if (endingId !== undefined) expect(state.ending?.id).toBe(endingId)
    const ending = (await (await openEvents({ ...store, ref: changesRef("main", branch) })).events()).find(
      (event) => event.id === state.ending?.id,
    )
    expect(ending?.props).toContainEqual(["Gitlinks", JSON.stringify(deliveredPins)])
    expect(await remoteTarget(w)).toBe(landed)
  },
)

it("keeps the direct merge commit when an observed submitted head landed by no-ff merge", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/observed-no-ff", "observed-no-ff.txt")
  await w.git(["checkout", "--quiet", "main"])
  await w.git(["merge", "--quiet", "--no-ff", "-m", "merge submitted head around the queue", "task/observed-no-ff"])
  const merge = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["push", "--quiet", "origin", "main"])
  const options = { ...(await w.options({ exit: 0 })), checks: [], notify: undefined }

  const observed = await queueRun(options)

  expect(observed).toMatchObject({ directMerges: [merge], merged: ["task/observed-no-ff"] })
  const state = await readStatus(store, "main", "task/observed-no-ff")
  const ending = (await (await openEvents({ ...store, ref: changesRef("main", "task/observed-no-ff") })).events()).find(
    (event) => event.id === state.ending?.id,
  )
  expect(ending).toMatchObject({ type: "merged", links: [merge] })
  expect(state.landedGitlinks).toEqual([])
  expect((await readEventQueue(store, "main")).observed[merge]?.branch).toBe("task/observed-no-ff")
  expect((await queueRun(options)).directMerges).toEqual([])
})

/** @failure A merged notice used the last failed candidate rather than the later observed merge.
 * @level l3 @consumer submitter and queue operator
 */
it("names an observed merge after a failed candidate in its notice", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  await submitCommit(w, "task/observed-after-failure", "one.txt")
  const failed = await queueRun({ ...(await w.options({ exit: 1 })), notify: undefined })
  expect(failed.failed).toEqual(["task/observed-after-failure"])
  const candidate = (await readStatus(store, "main", "task/observed-after-failure")).candidate
  expect(candidate).toMatch(/^[0-9a-f]{40}$/u)

  await w.git(["checkout", "--quiet", "main"])
  await w.git(["merge", "--quiet", "--no-ff", "-m", "merge after failed queue check", "task/observed-after-failure"])
  const merge = (await w.git(["rev-parse", "HEAD"])).trim()
  expect(merge).not.toBe(candidate)
  await w.git(["push", "--quiet", "origin", "main"])

  const observed = await queueRun({ ...(await w.options({ exit: 0 })), checks: [] })
  expect(observed.merged).toEqual(["task/observed-after-failure"])
  await settleMergedNotices(w)
  expect(messages(w).filter((message) => message.record === "merged")).toEqual([expect.objectContaining({ merge })])
  // #41244: the round queued the notice instead of logging a `message` row; the notice it queued names the merge.
  expect(logRecords(observed).filter((record) => record.kind === "notice-queued")).not.toEqual([])
})

/** One commit on the target, pushed around the queue: the thing only the queue may do. */
async function pushAroundQueue(w: World, file: string): Promise<string> {
  await w.git(["checkout", "--quiet", "main"])
  writeFileSync(join(w.work, file), `${file}\n`)
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", `${file} around the queue`])
  await w.git(["push", "--quiet", "origin", "main"])
  return (await w.git(["rev-parse", "HEAD"])).trim()
}

/** The declaration itself edited on the target and pushed around the queue: the commit that used to become the boundary and hide itself. */
async function editDeclarationAroundQueue(w: World, text: string): Promise<string> {
  await w.git(["checkout", "--quiet", "main"])
  writeFileSync(join(w.work, ".yrd.yml"), text)
  await w.git(["add", ".yrd.yml"])
  await w.git(["commit", "--quiet", "-m", "edit the declaration around the queue"])
  await w.git(["push", "--quiet", "origin", "main"])
  return (await w.git(["rev-parse", "HEAD"])).trim()
}

/**
 * Main gets a real `package.json` depending on a local `file:` package at
 * `from`'s version, plus a REAL `bun.lock` a real, offline `bun install`
 * wrote for it (both committed, so every worktree the queue makes inherits
 * them already consistent). The returned branch then raises that dependency
 * to `to`'s version in `package.json` ALONE, never touching the lockfile —
 * @i/10-yrd/24140's own repro for a `bun install --frozen-lockfile` that
 * refuses without naming what moved. No network: `file:` resolves locally.
 */
async function submitRaisedDependency(
  w: World,
  branch: string,
  name: string,
  from: string,
  to: string,
): Promise<Readonly<{ head: string }>> {
  const manifest = (version: string): string =>
    `${JSON.stringify({ dependencies: { [name]: `file:./vendor-${version}` }, name: "fixture-root", version: "0.0.0" }, null, 2)}\n`
  await w.git(["checkout", "--quiet", "main"])
  for (const version of [from, to]) {
    const vendor = join(w.work, `vendor-${version}`)
    mkdirSync(vendor, { recursive: true })
    writeFileSync(join(vendor, "package.json"), `${JSON.stringify({ name, version }, null, 2)}\n`)
  }
  writeFileSync(join(w.work, "package.json"), manifest(from))
  // The only moment a lockfile is GENERATED rather than diffed: a real `bun
  // install` against the BEFORE state, offline, in the fixture's own work
  // tree.
  const install = spawnSync("bun", ["install"], { cwd: w.work, encoding: "utf8" })
  if (install.status !== 0) {
    throw new Error(`fixture setup: bun install failed seeding the lockfile: ${install.stderr}\n${install.stdout}`)
  }
  await w.git(["add", "package.json", "bun.lock", `vendor-${from}`, `vendor-${to}`])
  await w.git(["commit", "--quiet", "-m", `depend on ${name}@${from}`])
  await w.git(["push", "--quiet", "origin", "main"])

  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  writeFileSync(join(w.work, "package.json"), manifest(to))
  await w.git(["add", "package.json"])
  await w.git(["commit", "--quiet", "-m", `raise ${name} to ${to}`])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", {
    branch,
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
    issue: "@i/10-yrd/24140",
  })
  return { head }
}

/** Every record of a run's log, in order. */
function logRecords(outcome: QueueRunOutcome): readonly Record<string, unknown>[] {
  return readFileSync(outcome.log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** Every seam key any round of a run named in its own journal row, so a site can prove its own attribution (29697). */
function seamKeysNamed(...outcomes: readonly QueueRunOutcome[]): readonly string[] {
  return outcomes.flatMap((outcome) =>
    logRecords(outcome).flatMap((record) => Object.keys(record).filter((key) => key.startsWith("seam."))),
  )
}

/** The log path an ended `check` row named, for one branch, phase and check name. */
function checkLogFor(outcome: QueueRunOutcome, branch: string, phase: string, name: string): string {
  const row = logRecords(outcome).find(
    (record) =>
      record.kind === "check" &&
      record.branch === branch &&
      record.phase === phase &&
      record.name === name &&
      record.end !== undefined,
  )
  const log = row?.log
  if (typeof log !== "string") {
    throw new Error(`no ended check row for ${branch} ${phase} ${name} in ${outcome.log}`)
  }
  return log
}

/** One trailer of a commit, as `git log` reads it back. */
async function trailerOn(w: World, commit: string, key: string): Promise<string> {
  return (await w.git(["log", "-1", `--format=%(trailers:key=${key},valueonly)`, commit])).trim()
}

/** One program the queue ran, as it recorded itself: the name it goes by, then its `key=value` fields. */
type Recorded = Readonly<{ program: string; cwd: string; repo: string; candidate: string; base: string }>

/**
 * Every program the queue ran, in order, as each one recorded itself: what it
 * was, the directory it stood in, and the three values the queue told it about
 * the tree it was judging.
 */
function ranPrograms(w: World): readonly Recorded[] {
  let lines: readonly string[]
  try {
    lines = readFileSync(w.checkLog, "utf8").split("\n").filter(Boolean)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  return lines.map((line) => {
    const [program = "", ...rest] = line.split(" ")
    const fields = new Map(rest.map((field) => field.split("=") as [string, string]))
    return {
      base: fields.get("base") ?? "",
      candidate: fields.get("candidate") ?? "",
      cwd: fields.get("cwd") ?? "",
      program,
      repo: fields.get("repo") ?? "",
    }
  })
}

/**
 * What ran and where, in order, as `["setup" | "check", "<directory>"]`. The
 * directory is the discriminator — a worktree per judgement, so "was this tree
 * prepared before anything judged in it" has a file-shaped answer.
 */
function whereRan(w: World): readonly (readonly [string, string])[] {
  return ranPrograms(w).map((ran) => [ran.program, ran.cwd] as const)
}

/**
 * The phases whose `setup` the round ran, in order, deduplicated (a program
 * writes a start row and an end row). It is the discriminator the pooled tree
 * removed from the PATH: which phase provisioned, not where it stood (#28503).
 */
function setupPhases(outcome: QueueRunOutcome): readonly string[] {
  return [
    ...new Set(
      logRecords(outcome)
        .filter((record) => record.kind === "check" && record.name === "setup")
        .map((record) => String(record.phase)),
    ),
  ]
}

/**
 * Everything under `worktrees/` a round did NOT keep. The pooled check tree
 * (#28503) is the one thing that stays by design, so a run's own parents are
 * what may not remain.
 */
function runParents(w: World): readonly string[] {
  const parent = join(w.workdir, "worktrees")
  if (!existsSync(parent)) return []
  return readdirSync(parent, { recursive: true })
    .map(String)
    .filter((name) => name !== "pool" && !name.startsWith("pool/"))
}

/** Nothing judged a worktree the setup had not prepared first. */
function everyCheckWasPrepared(order: readonly (readonly [string, string])[]): void {
  for (const [index, [what, where]] of order.entries()) {
    if (what !== "check") continue
    const prepared = order.slice(0, index).some(([earlier, at]) => earlier === "setup" && at === where)
    expect(
      prepared,
      `a check ran in ${where}, which no setup prepared:\n${order.map((row) => row.join(" ")).join("\n")}`,
    ).toBe(true)
  }
}

/** A remote setup fault that clears after the settled-base check when requested. */
function faultySetup(
  w: World,
  line: string,
  plan: Readonly<{ once?: boolean }> = {},
): Readonly<{ command: string; clear: () => void }> {
  const marker = join(w.workdir, "..", `fault-${String(Math.random()).slice(2)}`)
  const script = `${marker}.sh`
  writeFileSync(marker, "the fault holds\n")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `echo "setup cwd=$(pwd) repo=\${YRD_REPO:-none} candidate=\${YRD_CANDIDATE_SHA:-none} base=\${YRD_BASE_SHA:-none}" >> "${w.checkLog}"`,
      `if [ -f "${marker}" ]; then`,
      ...(plan.once === true ? [`  if [ "$YRD_CANDIDATE_SHA" = "$YRD_BASE_SHA" ]; then rm -f "${marker}"; fi`] : []),
      `  echo '${line}' >&2`,
      "  exit 128",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)
  return { command: script, clear: () => rmSync(marker, { force: true }) }
}

const UNREACHABLE_SETUP = "fatal: unable to access 'https://example.invalid/': The requested URL returned error: 504"

function messages(w: World): readonly Record<string, string>[] {
  try {
    return readFileSync(w.notifyLog, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as Record<string, string>)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

/**
 * #41244: the merge step queues merged notices and a detached drain delivers them. A case that asserts what the
 * notifier received settles the journal here, exactly as the service's sweep does, and records the receipt.
 */
async function settleMergedNotices(
  w: World,
  notify: Parameters<typeof drainPendingNotifies>[0]["notify"] = [
    { name: "recorder", on: ["merged"], run: w.notifier, tree: true },
  ],
  setup?: string,
): Promise<void> {
  const rows = readPendingNotifies(w.workdir)
  if (rows.length === 0) return
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  const targetSha = rows[0]?.targetSha ?? w.target
  await drainPendingNotifies(
    {
      git: w.git,
      repo: w.work,
      targetSha,
      tempRoot: join(w.workdir, "tmp"),
      workdir: w.workdir,
      notify,
      ...(setup === undefined ? {} : { setup }),
    },
    { record: (row) => recordNotifyReceipt(store, "main", row) },
  )
}

/**
 * A notify entry whose transport answered and refused: exit 4, the reason on
 * its last stdout line and the daemon's words on stderr, as the root's
 * notifier says a deaf mailbox refused the send (24581).
 */
const REFUSING_NOTIFIER = `sh -c 'echo "tribe refused (24581)"; echo daemon refused the send >&2; exit 4'`

/** The one line a refused entry's reason is, as the refusing notifier above prints it. */
const REFUSAL = "tribe refused (24581)"

/**
 * A process id that named a process and does not any more: a child run to
 * completion and reaped. The only honest way to write a dead run's pid file,
 * since any number picked out of the air could be a process that is running.
 */
function exitedPid(): number {
  const child = spawnSync("git", ["--version"])
  const pid = child.pid
  if (pid === undefined) throw new Error("could not spawn a child to take an exited process id from")
  if (processIsRunning(pid)) throw new Error(`pid ${String(pid)} is still running, so it cannot stand for a dead run`)
  return pid
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** A worktree of `main` registered under `<workdir>/worktrees/<run>/`, as a queue run makes one, with a pid file claiming it for `pid`. */
async function worktreeOfRun(w: World, run: string, pid: number): Promise<string> {
  const directory = join(w.workdir, "worktrees", run)
  const path = join(directory, "submit", run)
  mkdirSync(directory, { recursive: true })
  await w.git(["worktree", "add", "--quiet", "--detach", path, "main"])
  // A check writes into the tree it judges, so no worktree a run left behind
  // is ever clean; `git worktree remove` refuses exactly this.
  writeFileSync(join(path, "what-a-check-left.txt"), "output\n")
  writeFileSync(join(directory, ".pid"), `${String(pid)}\n`)
  return path
}

/**
 * A merge candidate composed exactly the way `composeCandidate` composes one
 * — in a throwaway worktree of `main`, a plain `git merge --no-ff` of `head`
 * onto the target's current tip — but never pushed anywhere: what a queue run
 * would have on disk the instant after git-super hands back a commit, before
 * that run has settled anything about it (@i/10-yrd/24344).
 */
async function composeMergeCandidate(w: World, head: string, message: string): Promise<string> {
  const path = join(w.workdir, "..", "compose-scratch")
  await w.git(["worktree", "add", "--quiet", "--detach", path, "main"])
  const wt = gitIn(path)
  await wt(["merge", "--quiet", "--no-ff", "-m", message, head])
  const commit = (await wt(["rev-parse", "HEAD"])).trim()
  await w.git(["worktree", "remove", "--force", path])
  return commit
}

/**
 * A dead run's leftover on-merge worktree at `<workdir>/worktrees/<run>/merge/<head-12>`,
 * checked out at `commit` — exactly what `composeCandidate`'s own `prepare`
 * leaves behind when the run that made it dies before removing it
 * (@i/10-yrd/24344, mirroring `worktreeOfRun` above for the "merge" phase).
 */
async function deadMergeWorktree(w: World, run: string, head: string, commit: string, pid: number): Promise<string> {
  const directory = join(w.workdir, "worktrees", run)
  const path = join(directory, "merge", head.slice(0, 12))
  mkdirSync(join(directory, "merge"), { recursive: true })
  await w.git(["worktree", "add", "--quiet", "--detach", path, commit])
  writeFileSync(join(path, "what-a-check-left.txt"), "output\n")
  writeFileSync(join(directory, ".pid"), `${String(pid)}\n`)
  return path
}

describe("a check log is written once", () => {
  it("a second write to a log path that already exists throws and names it, and the first log survives", async () => {
    // Every caller writes under a directory of its own — the queue run's keyed
    // by change, run and phase, `yrd check`'s by the instant it started — so a
    // path that already exists means two programs are writing one log, and the
    // second replacing the first's bytes in silence is the whole failure.
    const root = mkdtempSync(join(tmpdir(), "yrd-core-check-log-"))
    roots.push(root)
    const tree: CheckedTree = { base: "0".repeat(40), candidate: "1".repeat(40) }
    const where = { cwd: root, logDir: join(root, "checks"), tmpdir: join(root, "tmp"), tree }
    const path = checkLogPath(where.logDir, "verify")

    const first = await runCheck({ ...where, spec: { name: "verify", run: "echo hello" } })

    expect(first.result).toBe("pass")
    expect(readFileSync(path, "utf8")).toContain("hello")
    await expect(runCheck({ ...where, spec: { name: "verify", run: "echo again" } })).rejects.toThrow(path)
    expect(readFileSync(path, "utf8")).toContain("hello")

    // Two overlapping check processes compete for a previously absent path.
    // Either may finish first; exactly one publishes, the loser names the
    // collision, and the winner's bytes survive. No timing/order assumption.
    const contenders = ["failure", "pass"] as const
    const attempts = await Promise.allSettled(
      contenders.map((word) =>
        runCheck({
          ...where,
          spec: { name: "overlap", run: `echo ${word}; exit ${word === "failure" ? "1" : "0"}` },
        }),
      ),
    )
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1)
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1)
    const overlap = checkLogPath(where.logDir, "overlap")
    for (const [index, attempt] of attempts.entries()) {
      if (attempt.status === "rejected") {
        expect(String(attempt.reason)).toContain(`a check log already exists at ${overlap}`)
      } else {
        expect(attempt.value.log).toBe(overlap)
        expect(readFileSync(overlap, "utf8")).toBe(`${contenders[index]}\n`)
        expect(attempt.value.result).toBe(contenders[index] === "failure" ? "fail" : "pass")
      }
    }
  })
})

describe("event queue setup and journal", () => {
  it("writes no pass result records on an event queue under noCheck when a check has a real program (25936 P2)", async () => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createWorldEventQueue(w)
    await submitCommit(w, "task/nocheck-event", "nocheck-event.txt")
    const opts = await w.options({ exit: 0 })
    const outcome = await queueRun({
      ...opts,
      checks: [{ name: "real-check", run: "exit 1" }],
      noCheck: true,
      notify: undefined,
    })
    expect(outcome.merged).toEqual(["task/nocheck-event"])
    expect((await readStatus(store, "main", "task/nocheck-event")).reason).toContain("real-check (no-check mode)")
    const results = logRecords(outcome).filter((r) => r.kind === "result" && r.name === "real-check")
    expect(results).toEqual([])
  })

  it("performs no setup and creates no check worktree on an event queue when all checks are declared run 'true', but performs both with a real check (25716 row 5 event runner)", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/one", "one.txt")
    const setupLog = join(w.workdir, "setup-marker.log")
    const setupCmd = `echo "setup-ran" >> "${setupLog}"`

    // 1. Run with checks declared run "true" on event queue
    const optsTrue = await w.options({ setup: setupCmd })
    const outcomeTrue = await queueRun({
      ...optsTrue,
      checks: [{ name: "c1", run: "true" }],
      notify: undefined,
    })
    expect(outcomeTrue.merged).toEqual(["task/one"])
    expect(existsSync(setupLog)).toBe(false)

    // 2. Run with one real check on event queue
    await submitCommit(w, "task/two", "two.txt")
    const optsReal = await w.options({ exit: 0, setup: setupCmd })
    const outcomeReal = await queueRun({
      ...optsReal,
      checks: [
        { name: "c1", run: "true" },
        { name: "c2", run: ":" },
      ],
      notify: undefined,
    })
    expect(outcomeReal.merged).toEqual(["task/two"])
    expect(existsSync(setupLog)).toBe(true)
    expect(readFileSync(setupLog, "utf8")).toContain("setup-ran")
  })

  it("journals event queue runner stages as step records across judge and merge (25716)", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/event-step", "file.txt")
    const opts = await w.options({ exit: 0 })
    const outcome = await queueRun({
      ...opts,
      checks: [{ name: "c1", run: ":" }],
      notify: undefined,
    })
    expect(outcome.merged).toEqual(["task/event-step"])
    const journal = readdirSync(join(w.workdir, "logs")).find((name) => name.endsWith(".jsonl"))
    if (journal === undefined) throw new Error("queue run left no journal")
    const rows = readFileSync(join(w.workdir, "logs", journal), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const steps = rows.filter((row) => row.kind === "step")
    const stepNames = steps.map((s) => s.name)
    expect(stepNames).toContain("compose")
    expect(stepNames).toContain("prepare")
    expect(stepNames).toContain("remove")
    expect(stepNames).toContain("publish")
    expect(stepNames).toContain("merge")
    for (const step of steps) {
      expect(step.start).toBeDefined()
      if (step.end !== undefined) {
        expect(typeof step.ms).toBe("number")
      }
    }
  })

  /**
   * @failure Every merged change left its task branch on origin, so origin's ref
   * advertisement grew by one branch per merge and every fetch paid for it.
   * @level l3 @consumer every fetch of the queue's remote (@i/10-yrd/25568, @i/10-yrd/26420)
   */
  describe("a merged change's task branch leaves origin", () => {
    async function branchOnOrigin(w: World, branch: string): Promise<string> {
      return (await w.git(["ls-remote", "--refs", "origin", `refs/heads/${branch}`])).trim().split(/\s+/u)[0] ?? ""
    }

    it("is deleted once its merged record lands, and the change still reads merged", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const head = await submitCommit(w, "task/one", "one.txt")

      const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [] })

      expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/one"] })
      expect(await branchOnOrigin(w, "task/one")).toBe("")
      expect(outcome.branches).toEqual([`deleted task/one at ${head.slice(0, 12)}, merged`])
      expect(logRecords(outcome).filter((row) => row.kind === "branch-deleted")).toEqual([
        expect.objectContaining({ branch: "task/one", head }),
      ])
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      expect((await readStatus(store, "main", "task/one")).status).toBe("merged")
    })

    it("is kept when its submitter moved it past the merged head, and the row names where it went", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const head = await submitCommit(w, "task/moved", "moved.txt")
      await w.git(["merge", "--ff-only", "task/moved"])
      await w.git(["push", "--quiet", "origin", "main"])
      await w.git(["checkout", "--quiet", "task/moved"])
      writeFileSync(join(w.work, "later.txt"), "later\n")
      await w.git(["add", "later.txt"])
      await w.git(["commit", "--quiet", "-m", "later work on the same branch"])
      const later = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["push", "--quiet", "origin", "task/moved"])
      await w.git(["checkout", "--quiet", "main"])

      const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

      expect(await branchOnOrigin(w, "task/moved")).toBe(later)
      expect(outcome.branches).toEqual([
        `kept task/moved (merged at ${head.slice(0, 12)}): moved to ${later.slice(0, 12)}`,
      ])
      expect(logRecords(outcome).filter((row) => row.kind === "branch-kept")).toEqual([
        expect.objectContaining({ branch: "task/moved", head, saw: later }),
      ])
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      expect((await readStatus(store, "main", "task/moved")).status).toBe("merged")
    })

    it("is kept as already gone when its submitter deleted it, and the change still reads merged", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const head = await submitCommit(w, "task/gone", "gone.txt")
      await w.git(["merge", "--ff-only", "task/gone"])
      await w.git(["push", "--quiet", "origin", "main"])
      await w.git(["push", "--quiet", "origin", ":refs/heads/task/gone"])

      const outcome = await queueRun({ ...(await w.options({ exit: 0 })), checks: [], notify: undefined })

      expect(outcome.branches).toEqual([`kept task/gone (merged at ${head.slice(0, 12)}): already gone`])
      expect(logRecords(outcome).filter((row) => row.kind === "branch-kept")).toEqual([
        expect.objectContaining({ branch: "task/gone", head, saw: "absent" }),
      ])
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      expect((await readStatus(store, "main", "task/gone")).status).toBe("merged")
    })
  })
})

describe("one generic temp root (27721)", () => {
  it("narrows the check child's TMPDIR to the round's tempRoot, never <workdir>/tmp", async () => {
    // The entry resolves one tempRoot and the core carries it; a check that
    // reported <workdir>/tmp here would mean some selection still spelled its
    // own fallback, which is the silent retarget the ruling refuses.
    const w = await world()
    await submitCommit(w, "task/tmp-probe", "one.txt")
    const tempRoot = join(dirname(w.workdir), "declared-tmp")
    const seen = join(dirname(w.workdir), "check-tmpdir.txt")
    const base = await w.options({ exit: 0 })
    const outcome = await queueRun({
      ...base,
      notify: undefined,
      tempRoot,
      checks: [{ name: "tmpdir-probe", on: ["merge"], run: `printf %s "$TMPDIR" > ${JSON.stringify(seen)}` }],
    })

    expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/tmp-probe"] })
    expect(readFileSync(seen, "utf8")).toBe(tempRoot)
    expect(existsSync(join(w.workdir, "tmp"))).toBe(false)
  })
})

/**
 * 28503 slices 1 and 2 (RED, before any production change).
 *
 * Slice 1: hh declares a setup and a merge-only check, so the submit phase has
 * no check to run, yet a round still builds a submit worktree and runs the
 * setup in it (event-run.ts:2067). Slice 2: every round builds a fresh merge
 * worktree per change, so N rounds materialize N trees; the ruling wants one
 * persistent tree per repository and ref, moved by checkout.
 */
describe("28503 — a round's check tree is materialized once, not per phase or per round", () => {
  it("a no-check submit materializes no tree and runs no setup", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/one", "one.txt")
    const outcome = await queueRun({
      ...(await w.options({ exit: 0, on: ["merge"], setup: w.setupCommand(0) })),
      notify: undefined,
    })
    expect(outcome.merged).toEqual(["task/one"])
    // The change moves no install input, so the submit phase has nothing to
    // provision: setup runs in the merge phase alone.
    expect(setupPhases(outcome)).toEqual(["merge"])
  })

  it("a submit runs setup only when the candidate moves what setup reads", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    // A manifest is an install input, so this submit is the exception: setup
    // runs at submit, refusing a broken install early rather than at merge.
    await w.git(["checkout", "--quiet", "-b", "task/manifest", "main"])
    writeFileSync(join(w.work, "package.json"), '{"name":"manifest"}\n')
    await w.git(["add", "package.json"])
    await w.git(["commit", "--quiet", "-m", "manifest"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/manifest",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
      issue: "@i/10-yrd/1",
    })
    const outcome = await queueRun({
      ...(await w.options({ exit: 0, on: ["merge"], setup: w.setupCommand(0) })),
      notify: undefined,
    })
    expect(outcome.merged).toEqual(["task/manifest"])
    // Setup runs at submit, where the manifest first moves; the merge phase reuses that pass, since nothing
    // setup reads moved after it (queue-30s phase 0(c)), and its own row says so.
    expect(setupPhases(outcome)).toEqual(["submit"])
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ kind: "setup-reused", branch: "task/manifest", phase: "merge" }),
    )
  })

  it("prepares the combined merge tree when an earlier batch member moves install inputs", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/manifest", "package.json")
    await submitCommit(w, "task/later", "later.txt")
    const outcome = await queueRun({
      ...(await w.options({ exit: 0, on: ["submit"], setup: w.setupCommand(0) })),
      train: 4,
      notify: undefined,
    })
    expect(outcome.merged).toEqual(["task/manifest", "task/later"])
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({ kind: "step", name: "prepare", phase: "merge", branch: "task/later" }),
    )
  })

  it("two rounds materialize one merge tree, not one per change", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/one", "one.txt")
    await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
    await submitCommit(w, "task/two", "two.txt")
    await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
    const mergeTrees = whereRan(w)
      .filter(([what]) => what === "check")
      .map(([, where]) => where)
    expect(mergeTrees.length).toBeGreaterThanOrEqual(2)
    expect(new Set(mergeTrees).size).toBe(1)
    expect(mergeTrees[0]).toContain(join("worktrees", "pool", "main"))
  })

  it("reuses the warm tree: the install cache round one left is still there in round two", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    // The cache is what the pool exists to keep, and only an artifact that
    // survives the second borrow can prove the reuse was REAL rather than a
    // fresh materialization at the same path (@dev/4, 2026-10-10).
    const seed = join(w.workdir, "seed.sh")
    writeFileSync(seed, "#!/bin/sh\nmkdir -p node_modules\necho retained > node_modules/cache-witness\nexit 0\n")
    chmodSync(seed, 0o755)
    await submitCommit(w, "task/one", "one.txt")
    await queueRun({
      ...(await w.options({ exit: 0 })),
      checks: [{ name: "seed", run: seed, on: ["merge"] }],
      notify: undefined,
    })
    const log = w.checkLog
    const observed = join(w.workdir, "observe.sh")
    writeFileSync(
      observed,
      "#!/bin/sh\nif [ -f node_modules/cache-witness ]; then echo warm-reuse >> " +
        log +
        "; else echo cold-rebuild >> " +
        log +
        "; fi\nexit 0\n",
    )
    chmodSync(observed, 0o755)
    await submitCommit(w, "task/two", "two.txt")
    const second = await queueRun({
      ...(await w.options({ exit: 0 })),
      checks: [{ name: "observe", run: observed, on: ["merge"] }],
      notify: undefined,
    })
    expect(second.merged).toEqual(["task/two"])
    expect(readFileSync(log, "utf8")).toContain("warm-reuse")
    expect(
      logRecords(second).some(
        (record) => record.kind === "warning" && String(record.reason ?? "").includes("could not be reset"),
      ),
    ).toBe(false)
  })

  it("a tracked write refuses reuse and rebuilds fresh", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/one", "one.txt")
    await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
    // Round two writes over a TRACKED file and fails, so the tree it leaves is
    // not the candidate's; the next round must refuse it by name and rebuild.
    const dirty = join(w.workdir, "dirty.sh")
    writeFileSync(dirty, "#!/bin/sh\necho overwritten >> target.txt\nexit 1\n")
    chmodSync(dirty, 0o755)
    await submitCommit(w, "task/two", "two.txt")
    const second = await queueRun({
      ...(await w.options({ exit: 0 })),
      checks: [{ name: "dirty", run: dirty, on: ["merge"] }],
      notify: undefined,
    })
    expect(second.merged).toEqual([])
    await submitCommit(w, "task/three", "three.txt")
    const third = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
    expect(third.merged).toEqual(["task/three"])
    expect(
      logRecords(third).some(
        (record) => record.kind === "warning" && String(record.reason ?? "").includes("tracked modification"),
      ),
    ).toBe(true)
  })

  it("a stale ignored file from round one is absent in round two", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    // Both candidates commit the ignore rule, so the stale file is IGNORED in
    // round two too: only `clean -x` reaches it, and an omitted -x fails here.
    const submitIgnoring = async (branch: string, file: string): Promise<void> => {
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, file), `${file}\n`)
      writeFileSync(join(w.work, ".gitignore"), "stale.txt\n")
      await w.git(["add", file, ".gitignore"])
      await w.git(["commit", "--quiet", "-m", branch])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", {
        branch,
        submitter: "@dev/2",
        target: { branch: "main", remote: "origin" },
        issue: "@i/10-yrd/1",
      })
    }
    const stale = join(w.workdir, "stale.sh")
    writeFileSync(stale, "#!/bin/sh\necho stale > stale.txt\nexit 0\n")
    chmodSync(stale, 0o755)
    await submitIgnoring("task/one", "one.txt")
    await queueRun({
      ...(await w.options({ exit: 0 })),
      checks: [{ name: "stale", run: stale, on: ["merge"] }],
      notify: undefined,
    })
    const observed = join(w.workdir, "observed.sh")
    const log = w.checkLog
    writeFileSync(
      observed,
      `#!/bin/sh\nif [ -f stale.txt ]; then echo "stale-present" >> "${log}"; exit 1; fi\n` +
        `echo "stale-absent" >> "${log}"\nexit 0\n`,
    )
    chmodSync(observed, 0o755)
    await submitIgnoring("task/two", "two.txt")
    const second = await queueRun({
      ...(await w.options({ exit: 0 })),
      checks: [{ name: "observed", run: observed, on: ["merge"] }],
      notify: undefined,
    })
    expect(second.merged).toEqual(["task/two"])
    expect(readFileSync(w.checkLog, "utf8")).toContain("stale-absent")
    expect(readFileSync(w.checkLog, "utf8")).not.toContain("stale-present")
  })

  it("a failed setup leaves no pooled tree", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/one", "one.txt")
    const outcome = await queueRun({
      ...(await w.options({ exit: 0, setup: w.setupCommand(1) })),
      notify: undefined,
    })
    expect(outcome.merged).toEqual([])
    expect(existsSync(join(w.workdir, "worktrees", "pool", "main", "candidate"))).toBe(false)
  })
})

/** The intent a seat files when it cannot hold the queue's own credential (@cto ad1865f6). */
function fileWithdrawIntent(w: World, branch: string, head: string | undefined, reason: string): void {
  writeQueueIntent(w.workdir, {
    intent: "withdraw",
    queue: "main",
    branch,
    ...(head === undefined ? {} : { head }),
    requester: "@dev/2",
    uid: process.getuid?.() ?? 0,
    at: new Date().toISOString(),
    reason,
  })
}

/** What a settled intent recorded, read back from the queue workdir. */
function settledIntent(w: World, branch: string): Record<string, unknown> | undefined {
  const name = basename(withdrawIntentFile(w.workdir, "main", branch))
  const directory = join(withdrawIntentDirectory(w.workdir), ".settled")
  if (!existsSync(join(directory, name))) return undefined
  return JSON.parse(readFileSync(join(directory, name), "utf8")) as Record<string, unknown>
}

describe("withdraw intents", () => {
  /** @failure @cto ad1865f6: an intent filed while a change's checks ran did not stop its merge.
   * @level l1 @consumer a seat that cannot hold the queue credential but must withdraw
   */
  it("stops a merge whose withdraw intent was filed while its checks ran", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const head = await submitCommit(w, "task/intent-mid-round", "one.txt")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const hold = join(w.workdir, "release-check")
    const running = queueRun({ ...(await w.options({ exit: 0, hold })), notify: undefined })
    await checkRunning(w)
    fileWithdrawIntent(w, "task/intent-mid-round", head, "a seat withdraws it mid-round")
    writeFileSync(hold, "go\n")

    const outcome = await running

    expect(outcome).toMatchObject({ exitCode: 0, merged: [], failed: [], stuck: [] })
    const change = await readStatus(store, "main", "task/intent-mid-round")
    expect(change.status).toBe("cancelled")
    expect(change.reason).toBe("withdrawn")
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({
        kind: "observation",
        subject: "withdraw-intent-before-merge",
        branch: "task/intent-mid-round",
      }),
    )
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({
        kind: "observation",
        subject: "withdraw-intent",
        branch: "task/intent-mid-round",
        outcome: "withdrawn",
      }),
    )
    expect(settledIntent(w, "task/intent-mid-round")).toMatchObject({
      outcome: expect.objectContaining({ kind: "withdrawn", head }),
    })
  })

  /** @failure @cto ad1865f6: an intent whose change the queue had already merged was not reported too late.
   * @level l1 @consumer the seat that filed a withdraw intent
   */
  it("reports an intent for a change the queue already merged as too late", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const head = await submitCommit(w, "task/intent-too-late", "one.txt")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const first = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })
    expect(first.merged).toEqual(["task/intent-too-late"])
    const merged = (await readStatus(store, "main", "task/intent-too-late")).merge
    expect(merged).toBeDefined()
    fileWithdrawIntent(w, "task/intent-too-late", head, "filed after the queue merged it")

    const second = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })

    expect(second.merged).toEqual([])
    expect(logRecords(second)).toContainEqual(
      expect.objectContaining({
        kind: "observation",
        subject: "withdraw-intent",
        branch: "task/intent-too-late",
        outcome: "too-late",
        mergedAs: merged,
      }),
    )
    expect(settledIntent(w, "task/intent-too-late")).toMatchObject({
      outcome: expect.objectContaining({ kind: "too-late", mergedAs: merged }),
    })
    expect(existsSync(withdrawIntentFile(w.workdir, "main", "task/intent-too-late"))).toBe(false)
  })

  /** @failure @cto 9cab4601: an intent filed at an old head was left standing, refusing the author's
   *          resubmitted head every round — a wedge with only a journal line to explain it.
   * @level l1 @consumer the author who resubmitted a head after asking for a withdrawal
   */
  it("settles an intent as superseded so the author's resubmitted head can land", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const first = await submitCommit(w, "task/intent-superseded", "one.txt")
    fileWithdrawIntent(w, "task/intent-superseded", first, "filed at the first head")
    // A new head is a new submission: the same branch, resubmitted at different content.
    await w.git(["checkout", "--quiet", "task/intent-superseded"])
    writeFileSync(join(w.work, "two.txt"), "two.txt\n")
    await w.git(["add", "two.txt"])
    await w.git(["commit", "--quiet", "-m", "two.txt"])
    const second = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/intent-superseded",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
      issue: "@i/10-yrd/1",
    })
    expect(second).not.toBe(first)

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })

    expect(outcome.merged).toEqual(["task/intent-superseded"])
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({
        kind: "observation",
        subject: "withdraw-intent",
        branch: "task/intent-superseded",
        outcome: "superseded",
      }),
    )
    expect(settledIntent(w, "task/intent-superseded")).toMatchObject({
      outcome: expect.objectContaining({ kind: "superseded", intentHead: first, queueHead: second }),
    })
    expect(existsSync(withdrawIntentFile(w.workdir, "main", "task/intent-superseded"))).toBe(false)
  })

  /** @failure hh 41034 (@cto 3ba4ca3a): a request naming a head the queue never had must settle naming it, never
   * withdraw the change that is in line, and never vanish.
   * @level l1 @consumer the seat that filed `yrd withdraw --head <sha>`
   */
  it("settles an intent whose head the queue never had as superseded, naming both heads", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const inLine = await submitCommit(w, "task/intent-unknown-head", "one.txt")
    const never = "f".repeat(40)
    fileWithdrawIntent(w, "task/intent-unknown-head", never, "named a head that was never submitted")

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })

    expect(outcome.merged).toEqual(["task/intent-unknown-head"])
    expect(settledIntent(w, "task/intent-unknown-head")).toMatchObject({
      outcome: expect.objectContaining({ kind: "superseded", intentHead: never, queueHead: inLine }),
    })
  })

  /** @failure P0 @chief 86e06524: a withdraw intent for a branch with no change chain was restored and retried every
   * round, and its "missing event chain" abort stopped the whole line (Hightea, 2026-12-06 00:39-01:00).
   * @level l1 @consumer every change waiting behind a seat's mistaken withdraw
   */
  it("settles a withdraw for a branch with no change as refused, and the line keeps landing", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/in-line", "one.txt")
    fileWithdrawIntent(w, "task/never-submitted", "e".repeat(40), "a branch this queue never had")

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })

    expect(outcome.merged).toEqual(["task/in-line"])
    expect(settledIntent(w, "task/never-submitted")).toMatchObject({
      outcome: expect.objectContaining({ kind: "refused", reason: "no such change task/never-submitted" }),
    })
  })

  it("settles a headless withdraw for a branch with no change as refused, and the line keeps landing", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/in-line", "one.txt")
    fileWithdrawIntent(w, "task/never-submitted", undefined, "a branch this queue never had")

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })

    expect(outcome.merged).toEqual(["task/in-line"])
    expect(settledIntent(w, "task/never-submitted")).toMatchObject({
      outcome: expect.objectContaining({ kind: "refused", reason: "no such change task/never-submitted" }),
    })
  })

  /** @failure @cto ad1865f6: a withdrawal the round could not reach was dropped, landed anyway, or lost its ref name.
   * @level l1 @consumer a seat that filed a withdraw intent against an unreachable remote
   */
  it("holds the intent and names the ref when the remote read the withdrawal needs fails", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const head = await submitCommit(w, "task/intent-unreachable", "one.txt")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const branchRef = "refs/heads/task/intent-unreachable"
    const fault = new gitomic.GitTimeout(`git fetch origin ${branchRef}`, 300_000)
    using _backend = beforeGitomicPublish(
      async () => {},
      async (_repo, refs, remote) => {
        if (remote === "origin" && (refs === branchRef || (Array.isArray(refs) && refs.includes(branchRef)))) {
          throw fault
        }
      },
    )
    fileWithdrawIntent(w, "task/intent-unreachable", head, "the remote went away")
    // The timed-out read is retried once with an announcement on stderr (hh 41108): assert it, never leak it.
    using announced = vi.spyOn(console, "error").mockImplementation(() => {})

    const outcome = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined })

    expect(announced.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringContaining(`git fetch origin "${branchRef}"`),
      expect.stringContaining(`git fetch origin "${branchRef}"`),
    ])
    expect(outcome).toMatchObject({ exitCode: 0, merged: [], failed: [], stuck: [] })
    expect(logRecords(outcome)).toContainEqual(
      expect.objectContaining({
        kind: "observation",
        subject: "withdraw-intent-held",
        branch: "task/intent-unreachable",
        ref: changesRef("main", "task/intent-unreachable"),
      }),
    )
    expect(existsSync(withdrawIntentFile(w.workdir, "main", "task/intent-unreachable"))).toBe(true)
    expect((await readStatus(store, "main", "task/intent-unreachable")).status).not.toBe("merged")
  })
})

/**
 * @failure #41727 (@cto 29227969): an idle round ends after its opening listing when nothing moved since the last
 *          empty round. Time and local files can still owe a round with no ref moving: an override's reminder or
 *          expiry coming due, a standing fixes-main mark (2 h expiry), a filed withdraw intent. Each must run the
 *          round in full, or the notice, expiry or withdrawal it owes waits for an unrelated submit.
 * @level l2 (queueRun against a real remote and event queue, with the round's injected clock)
 * @consumer the queue service, which hands one round's empty reading to the next
 */
describe("#41727 an idle round lists and stops unless the clock or a local file owes it a full read", () => {
  type Rows = ReturnType<typeof readRunLog>
  const rowsOf = (outcome: { log: string; run: string }): Rows => readRunLog(dirname(outcome.log), outcome.run)
  const subjectRow = (rows: Rows, subject: string) =>
    rows.find((row) => row.kind === "observation" && row.subject === subject)
  const roundOpened = (rows: Rows) => rows.some((row) => row.kind === "remote" && row.site === "roundOpen")

  /** Two empty rounds, the second reading what the first wrote; the second's reading is what a third is handed. */
  async function settledIdle(w: World, now: number) {
    const options = { ...(await w.options({ exit: 0 })), now: () => now }
    const first = await queueRun(options)
    const second = await queueRun({ ...options, ...(first.idle === undefined ? {} : { idle: first.idle }) })
    expect(second.idle, "an empty round hands on its reading").toBeDefined()
    return { options, idle: second.idle! }
  }

  it("with nothing due, the next round lists and stops, and carries the line it matched", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const now = Date.now()
    const { options, idle } = await settledIdle(w, now)
    const third = await queueRun({ ...options, idle, now: () => now + 60_000 })
    const rows = rowsOf(third)
    expect(roundOpened(rows)).toBe(false)
    expect(subjectRow(rows, "round-skipped")).toMatchObject({ matched: idle.run })
    expect(third).toMatchObject({ exitCode: 0, merged: [], line: idle.line, idle: { run: idle.run } })
  })

  it("an override whose reminder comes due runs the round in full, and the clock writes its record", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const now = Date.now()
    await writeQueueOverride(
      store,
      "main",
      {
        kind: "off",
        check: "verify",
        until: new Date(now + 3_600_000),
        reason: "window",
        actor: { by: "@chief", verified: true },
      },
      ["verify"],
      new Date(now),
    )
    const { options, idle } = await settledIdle(w, now)
    // Before the half-window reminder: nothing is due, so the round stops after its listing.
    const early = await queueRun({ ...options, idle, now: () => now + 10 * 60_000 })
    expect(roundOpened(rowsOf(early))).toBe(false)
    // Past it: the round reads in full, says why, and the clock records the reminder.
    const due = await queueRun({ ...options, idle: early.idle ?? idle, now: () => now + 40 * 60_000 })
    const rows = rowsOf(due)
    expect(subjectRow(rows, "round-not-skipped")).toMatchObject({
      reason: "an override is due to expire or be reminded",
    })
    expect(roundOpened(rows)).toBe(true)
    const entry = (await readEventOps(store, w.git, "main", await remoteTarget(w))).overrides.entries[0]
    expect(entry?.remindedAt).toBeInstanceOf(Date)
  })

  it("a standing fixes-main mark runs the round in full", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const now = Date.now()
    const { options, idle } = await settledIdle(w, now)
    writeFixesMainMark(w.workdir, {
      kind: "fixes-main",
      queue: "main",
      branch: "task/41727-mark",
      head: "a".repeat(40),
      cures: "a red main",
      by: "@dev/5",
      at: new Date(now).toISOString(),
    })
    const rows = rowsOf(await queueRun({ ...options, idle, now: () => now + 3 * 3_600_000 }))
    expect(subjectRow(rows, "round-not-skipped")).toMatchObject({ reason: "a fixes-main mark stands" })
    expect(roundOpened(rows)).toBe(true)
  })

  it("a filed withdraw intent runs the round in full", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const now = Date.now()
    const { options, idle } = await settledIdle(w, now)
    fileWithdrawIntent(w, "task/41727-withdrawn", undefined, "a seat withdraws a change the queue never saw")
    const rows = rowsOf(await queueRun({ ...options, idle, now: () => now + 60_000 }))
    expect(subjectRow(rows, "round-not-skipped")).toMatchObject({ reason: "a withdraw intent is filed" })
    expect(roundOpened(rows)).toBe(true)
  })

  // #41755 (@cto 2eb5d9b2, @dev/21 78b24b5e): the reminder arm above never reaches an expiry, because a reminded
  // override is still active. Past its until, reminderDue is false and only the expired operand owes the round.
  it("an override whose window passes runs the round in full, and the clock writes its expiry", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const now = Date.now()
    await writeQueueOverride(
      store,
      "main",
      {
        kind: "off",
        check: "verify",
        until: new Date(now + 3_600_000),
        reason: "window",
        actor: { by: "@chief", verified: true },
      },
      ["verify"],
      new Date(now),
    )
    const { options, idle } = await settledIdle(w, now)
    const rows = rowsOf(await queueRun({ ...options, idle, now: () => now + 2 * 3_600_000 }))
    expect(subjectRow(rows, "round-not-skipped")).toMatchObject({
      reason: "an override is due to expire or be reminded",
    })
    expect(roundOpened(rows)).toBe(true)
    expect((await readEventOps(store, w.git, "main", await remoteTarget(w))).overrides.entries).toMatchObject([
      { check: "verify", state: "expired" },
    ])
  })

  // #41755: a round that died after staging an intent leaves it only under .processing; the filed list is empty.
  it("a withdraw intent left staged by a dead round runs the round in full", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const now = Date.now()
    const { options, idle } = await settledIdle(w, now)
    fileWithdrawIntent(w, "task/41755-staged", undefined, "a round died after staging it")
    stageWithdrawIntent(withdrawIntentFile(w.workdir, "main", "task/41755-staged"))
    const rows = rowsOf(await queueRun({ ...options, idle, now: () => now + 60_000 }))
    expect(subjectRow(rows, "round-not-skipped")).toMatchObject({ reason: "a withdraw intent is filed" })
    expect(roundOpened(rows)).toBe(true)
  })

  // #41727 row 4 (@cto 8da0b29e): live, 17 of 66 empty rounds were the round right after a merge, which ran in full
  // only to confirm nothing was waiting. A round that merged hands on a reading from a listing made after it.
  it("after a merge with nothing waiting, the next poll lists and stops", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/41727-after-work", "one.txt")
    const now = Date.now()
    const options = { ...(await w.options({ exit: 0 })), notify: undefined, now: () => now }
    const working = await queueRun(options)
    expect(working).toMatchObject({ exitCode: 0, merged: ["task/41727-after-work"] })
    expect(subjectRow(rowsOf(working), "idle-kept-after-work")).toBeDefined()
    expect(working.idle, "a round that merged with nothing waiting hands on its reading").toMatchObject({
      run: working.run,
      line: { waiting: 0 },
    })
    // The service reads the target afresh for every round; the merge moved it.
    const after = { ...(await w.options({ exit: 0 })), notify: undefined }
    const next = await queueRun({ ...after, idle: working.idle!, now: () => now + 60_000 })
    const rows = rowsOf(next)
    expect(subjectRow(rows, "round-skipped")).toMatchObject({ matched: working.run })
    expect(roundOpened(rows)).toBe(false)
  })

  it("a submit landing mid-round is taken by the next poll, never skipped", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    await submitCommit(w, "task/41727-first", "one.txt")
    const now = Date.now()
    // The check holds until the second submit has landed: it is always mid-round.
    const hold = `${w.startedLog}.release`
    const options = { ...(await w.options({ exit: 0, hold })), notify: undefined, now: () => now }
    const running = queueRun(options)
    await checkRunning(w)
    await submitCommit(w, "task/41727-mid-round", "two.txt")
    writeFileSync(hold, "")
    const working = await running
    expect(working).toMatchObject({ exitCode: 0, merged: ["task/41727-first"] })
    expect(working.idle, "a change the round never saw keeps the reading back").toBeUndefined()
    expect(subjectRow(rowsOf(working), "idle-not-kept")).toMatchObject({
      reason: expect.stringContaining("task/41727-mid-round"),
    })
    const next = await queueRun({ ...(await w.options({ exit: 0 })), notify: undefined, now: () => now + 60_000 })
    expect(next).toMatchObject({ exitCode: 0, merged: ["task/41727-mid-round"] })
  })

  // #41727 (c) (@cto 8da0b29e): 10 live rounds ran because "the opening listing moved" and took nothing. The row names
  // what moved, so the ref that moves without changing what can be taken shows itself.
  it("a round that runs because the listing moved names what moved", async () => {
    const w = await world()
    await createWorldEventQueue(w)
    const now = Date.now()
    const { options, idle } = await settledIdle(w, now)
    await submitCommit(w, "task/41727-moved", "one.txt")
    const rows = rowsOf(await queueRun({ ...options, idle, now: () => now + 60_000 }))
    expect(subjectRow(rows, "round-not-skipped")).toMatchObject({
      reason: "the opening listing moved since the last empty round",
      moved: expect.arrayContaining([expect.stringMatching(/\/changes\/task\/41727-moved added$/u)]),
    })
  })

  // #41727 (c) (@cto c87c2223): live, all 10 rounds that ran because "the opening listing moved" were moved only by the
  // notify drain's own `notified` receipts on a merged change's chain. A submit moves that same ref, so the round walks
  // the chain from the idle reading's tip and stops only when every event above it is a receipt.
  describe("a change ref moved between polls", () => {
    /** A round merges the branch with nothing else waiting, and hands on its after-work reading. */
    async function mergedThenIdle(w: World, branch: string, now: number) {
      await submitCommit(w, branch, "one.txt")
      const working = await queueRun({ ...(await w.options({ exit: 0 })), now: () => now })
      expect(working).toMatchObject({ exitCode: 0, merged: [branch] })
      expect(working.idle, "the merge round hands on its reading").toBeDefined()
      return working.idle!
    }
    /** The detached drain delivers the merge's notice and writes its receipt on the merged change's chain. */
    async function drainReceipt(w: World): Promise<void> {
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      const row = readPendingNotifies(w.workdir)[0]
      if (row === undefined) throw new Error("the merge round queued no notice row")
      const drained = await drainPendingNotifies(
        {
          git: w.git,
          repo: w.work,
          targetSha: row.targetSha,
          tempRoot: join(w.workdir, "tmp"),
          workdir: w.workdir,
          notify: [{ name: "recorder", on: ["merged"], run: w.notifier }],
        },
        { record: (settled) => recordNotifyReceipt(store, "main", settled) },
      )
      expect(drained).toMatchObject({ delivered: 1, unrecorded: 0 })
    }
    async function resubmit(w: World, branch: string): Promise<void> {
      await w.git(["checkout", "--quiet", branch])
      writeFileSync(join(w.work, "two.txt"), "two\n")
      await w.git(["add", "two.txt"])
      await w.git(["commit", "--quiet", "-m", "two"])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", {
        branch,
        submitter: "@dev/5",
        target: { branch: "main", remote: "origin" },
        issue: "@i/10-yrd/41727",
      })
    }
    const nextPoll = async (w: World, idle: IdleRound, now: number) =>
      rowsOf(await queueRun({ ...(await w.options({ exit: 0 })), idle, now: () => now + 60_000 }))

    it("a receipt alone: the next poll lists, walks the chain and stops", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const now = Date.now()
      const idle = await mergedThenIdle(w, "task/41727-receipt", now)
      await drainReceipt(w)
      const rows = await nextPoll(w, idle, now)
      expect(subjectRow(rows, "round-skipped")).toMatchObject({
        receiptsOnly: [changesRef("main", "task/41727-receipt")],
      })
      expect(roundOpened(rows)).toBe(false)
    })

    it("a resubmit: the next poll runs the round and says which event moved the ref", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const now = Date.now()
      const idle = await mergedThenIdle(w, "task/41727-resubmit", now)
      await resubmit(w, "task/41727-resubmit")
      const rows = await nextPoll(w, idle, now)
      expect(subjectRow(rows, "round-not-skipped")).toMatchObject({
        reason: "the opening listing moved since the last empty round",
        movedBy: expect.stringMatching(/task\/41727-resubmit: a (?!notified)\S+ event moved it$/u),
      })
      expect(roundOpened(rows)).toBe(true)
    })

    it("a receipt and then a resubmit: the next poll runs the round", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const now = Date.now()
      const idle = await mergedThenIdle(w, "task/41727-both", now)
      await drainReceipt(w)
      await resubmit(w, "task/41727-both")
      const rows = await nextPoll(w, idle, now)
      expect(subjectRow(rows, "round-not-skipped")).toMatchObject({
        movedBy: expect.stringMatching(/task\/41727-both: a (?!notified)\S+ event moved it$/u),
      })
      expect(roundOpened(rows)).toBe(true)
    })

    // @dev/21 PASS f8184f0d: the walk's bound is the one place a wrong limit would skip a round silently.
    it("twenty receipts are walked and skipped; a twenty-first runs the round", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const now = Date.now()
      const branch = "task/41727-many-receipts"
      const idle = await mergedThenIdle(w, branch, now)
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      const status = await readStatus(store, "main", branch)
      if (status.tip === undefined) throw new Error(`${branch}: the merged chain has no tip`)
      const ending = (await readChangeEvents(store, "main", branch, status.tip)).findLast((e) => e.type === "merged")
      if (ending === undefined) throw new Error(`${branch}: no merged event to receipt`)
      let tip = status.tip
      const receipt = async (n: number): Promise<void> => {
        tip = await appendChangeEvent(store, "main", branch, tip, {
          type: "notified",
          at: new Date(),
          notice: {
            for: ending.id,
            to: `recorder-${String(n)}`,
            key: `${ending.id}:recorder-${String(n)}`,
            result: "delivered",
          },
        })
      }
      for (let n = 0; n < 20; n++) await receipt(n)
      expect(subjectRow(await nextPoll(w, idle, now), "round-skipped")).toMatchObject({
        receiptsOnly: [changesRef("main", branch)],
      })
      await receipt(20)
      const rows = await nextPoll(w, idle, now)
      expect(subjectRow(rows, "round-not-skipped")).toMatchObject({
        movedBy: expect.stringMatching(/is not within 20 events below/u),
      })
      expect(roundOpened(rows)).toBe(true)
    })

    // #41802 (@dev/3): cleanup is reached only from a round, so an idle round that skipped before it stranded every
    // standing close request until an unrelated merge (129 standing on hh-dev, oldest a day old, 2026-12-08). A
    // request standing in the workdir is local work the skip must see, exactly like a withdraw intent.
    it("a standing env-close request runs the idle round and names why", async () => {
      const w = await world()
      await createWorldEventQueue(w)
      const now = Date.now()
      const { options, idle } = await settledIdle(w, now)
      const rows = rowsOf(
        await queueRun({
          ...options,
          idle,
          now: () => now + 60_000,
          closeRequestsStanding: () => true,
        }),
      )
      expect(subjectRow(rows, "round-not-skipped")).toMatchObject({ reason: "a standing env-close request" })
      expect(roundOpened(rows)).toBe(true)
    })
  })
})
