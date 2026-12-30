/**
 * A queue run's world: a real remote, a clone, authored changes and a stand-in check, and the reads both files assert on.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { rm } from "node:fs/promises"
import { afterAll, vi } from "vitest"
import * as gitomic from "gitomic"
import type { RefUpdate } from "gitomic"
import { drainPendingNotifies, recordNotifyReceipt } from "../../src/notify-drain.ts"
import { readPendingNotifies } from "../../src/notify-pending.ts"
import { createEventQueue, createEventStore, readConfig, submit } from "../../src/index.ts"
import { testGitIn as gitIn } from "../../../../tests/support/test-git-in.ts"
import type { Git, QueueRunOptions, QueueRunOutcome } from "../../src/index.ts"
import { gitSuperBin } from "../../../../tests/support/git-super-bin.ts"
import { transientPushRetry } from "../../src/transient-push.ts"

/** Rows not yet delivered, read the way the drain reads them. */
export const pendingNotifies = (workdir: string) =>
  readPendingNotifies(workdir).filter((row) => row.state === "queued" || row.state === "delivering")

export const roots: string[] = []

/** Intercept the real Gitomic publication seam while retaining its shell backend. */
export function beforeGitomicPublish(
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

export type World = Readonly<{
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
export async function world(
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
      publicationReviewPaths: undefined,
      verdictPaths: undefined,
      env: {
        ...process.env,
        FAKE_EVERYWHERE: check.everywhere === true ? "1" : "0",
        FAKE_EXIT: String(check.exit ?? 0),
        FAKE_SLEEP: String(check.sleep ?? 0),
        FAKE_HOLD: check.hold ?? "",
        PATH: `${gitSuperBin}:${process.env.PATH ?? ""}`,
      },
      notify: [{ name: "recorder", on: ["merged", "failed", "stuck", "merged-direct"], run: notifier }],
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
export async function createWorldEventQueue(w: World, commit = w.target, at = new Date()): Promise<string> {
  const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error(`fixture target ${commit} lost .yrd.yml`)
  return createEventQueue(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", commit, config, at)
}

/** Wait for the check to say it has begun, so a mid-check case never rests on a fixed delay. */
export async function checkRunning(w: World): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 25) {
    if (existsSync(w.startedLog)) return
    await new Promise((done) => setTimeout(done, 25))
  }
  throw new Error(`the check never started: ${w.startedLog} was never written`)
}

export async function authorCommit(w: World, branch: string, file: string): Promise<string> {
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

export async function submitCommit(w: World, branch: string, file: string, ctoVerdict?: string): Promise<string> {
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

export async function remoteTarget(w: Pick<World, "git">): Promise<string> {
  const target = (await w.git(["ls-remote", "--refs", "origin", "refs/heads/main"])).trim().split(/\s+/u)[0]
  if (target === undefined || target === "") throw new Error("origin/main has no declared target")
  return target
}

export const GITHUB_5XX = [
  "remote: Internal Server Error",
  "fatal: unable to access 'https://github.com/beorn/hh.git/': The requested URL returned error: 500",
  "remote: Request ID: 8B8E:93E9C:1C9E26:269104:6AC672BE",
].join("\n")

export function stubTransientBackoff(): () => void {
  const sleep = transientPushRetry.sleep
  transientPushRetry.sleep = async () => {}
  return () => {
    transientPushRetry.sleep = sleep
  }
}

export function silenceStderr(): () => void {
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

/** Every record of a run's log, in order. */
export function logRecords(outcome: QueueRunOutcome): readonly Record<string, unknown>[] {
  return readFileSync(outcome.log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** Every seam key any round of a run named in its own journal row, so a site can prove its own attribution (29697). */
export function seamKeysNamed(...outcomes: readonly QueueRunOutcome[]): readonly string[] {
  return outcomes.flatMap((outcome) =>
    logRecords(outcome).flatMap((record) => Object.keys(record).filter((key) => key.startsWith("seam."))),
  )
}

export function messages(w: World): readonly Record<string, string>[] {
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
export async function settleMergedNotices(
  w: World,
  notify: Parameters<typeof drainPendingNotifies>[0]["notify"] = [
    { name: "recorder", on: ["merged"], run: w.notifier },
  ],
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
      workdir: w.workdir,
      notify,
    },
    { record: (row) => recordNotifyReceipt(store, "main", row) },
  )
}

/** Call once per test file. */
export function removeWorldsAfterAll(): void {
  // Every case's world is a real repository set, so the file's cleanup removes hundreds of trees: in parallel, under
  // its own bound rather than vitest's 10 s hook default, which the GitHub runner exceeded once #40181 grew the file.
  afterAll(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })))
  }, 120_000)
}
