/**
 * @reach fs-walk <fixture-only: temporary provider and result directories>
 * @failure A blocked or failed issue close holds the merge line or skips Git cleanup; restart replays stored results.
 * @level l2
 * @consumer Yrd post-merge provider and cleanup lifecycle
 * @testonly none
 */
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  rmSync,
  unlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { tryAcquireFlock } from "@bearly/flock"
import { afterEach, expect, it, vi } from "vitest"
import {
  chargedBranches,
  heldBranches,
  createPostMerge,
  heldIssueEvents,
  issueIdOfReference,
  mergedIssueEventId,
  readPostMergeIssueDiagnostics,
  settlePlanned,
} from "../src/post-merge.ts"
import { coreQueueCommand, readEventListing } from "../src/queue-core-commands.ts"
import { launchIssueEvent, type IssueEventLaunch, type IssueEventLaunchInput } from "../src/issue-event-edge.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { YRD_ENTRY } from "./support/yrd-entry.ts"
import { Conflict, openEvents } from "../../yrd-queue-core/src/git.ts"
import { changeInput } from "../../yrd-queue-core/src/events.ts"
import {
  createEventQueue,
  changesRef,
  createEventStore,
  readBranchHistory,
  readEventQueue,
  issueProviderId,
  trailerEffectId,
  queueRef,
  readConfig,
  readStatus,
  submit,
  drop,
  trailer,
  type GitRunner,
  type OpenCloses,
} from "@yrd/queue-core"
import { safeRemoveSync } from "removely"
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})
type Attempt = {
  target: string
  exitCode: number
  status: string
  signal: string | null
  timedOut: boolean
  stdout: string
  stderr: string
}
const attemptAt = (path: string): Attempt => JSON.parse(readFileSync(path, "utf8")) as Attempt
const world = () => {
  const root = mkdtempSync(join(tmpdir(), "yrd-post-"))
  roots.push(root)
  return root
}
const context = {
  code: "code-oid",
  config: "config-oid",
  repo: "fixture",
  queue: "origin#main",
  target: "merge-oid",
  merged: ["task/one"],
}
/** @failure Checkout cleanup starves a merged round's post-merge attempt until reload drops it. @level l2 @consumer Post-merge attempts and cleanup handoff @testonly none */
it.each(["drain", "stop"] as const)(
  "settles a merged round's post-merge attempt while earlier cleanup is held, then %s owns cleanup disposal",
  async (ending) => {
    const root = world()
    const settledStatus = (target: string) =>
      readdirSync(join(root, "post-merge"))
        .filter((name) => name.endsWith(".json"))
        .map((name) => attemptAt(join(root, "post-merge", name)))
        .find((attempt) => attempt.target === target)?.status
    const release = Promise.withResolvers<void>()
    const started: string[] = []
    const finished: string[] = []
    const errors: string[] = []
    const stop = new AbortController()
    let active = 0
    let maxActive = 0
    const runner = createPostMerge({
      workdir: root,
      launchEvent: testLauncher,
      issueEventClock: NO_ATTEMPT_WINDOW,
      cwd: root,
      ...(ending === "stop" ? { stop: stop.signal } : {}),
      cleanup: async (c) => {
        active++
        maxActive = Math.max(maxActive, active)
        started.push(c.target)
        if (c.target === context.target) await release.promise
        finished.push(c.target)
        active--
      },
      report: (message) => errors.push(message),
    })
    let closing: Promise<void> | undefined
    try {
      runner.nudge(context)
      await vi.waitFor(() => expect(started).toEqual([context.target]), { timeout: 10000 })
      expect(settledStatus(context.target)).toBe("succeeded")
      runner.nudge({ ...context, target: "second", merged: ["task/two"] })
      // Observe the attempt's settled artifact, not merely a running one:
      // shutdown must occur after the second attempt completed.
      await vi.waitFor(() => expect(settledStatus("second")).toBe("succeeded"), { timeout: 10000 })
      expect(started).toEqual([context.target])
      expect(finished).toEqual([])
      if (ending === "stop") stop.abort()
      closing = runner[Symbol.asyncDispose]()
    } finally {
      release.resolve()
      await (closing ?? runner[Symbol.asyncDispose]())
    }
    expect(maxActive, "cleanup callbacks remain serial").toBe(1)
    expect(finished, "active cleanup finishes; a handoff skips unstarted cleanup").toEqual(
      ending === "stop" ? [context.target] : [context.target, "second"],
    )
    const dropped = errors.filter((message) => message.includes("task/two"))
    expect(dropped, "handoff reports exactly the unstarted cleanup context").toHaveLength(ending === "stop" ? 1 : 0)
  },
)
/** @failure A round's cleanup starves behind an unbounded startup catch-up until a relaunch drops it (#42288). @level l2 @consumer Yrd post-merge cleanup pump @testonly none */
it("runs a round's cleanup ahead of a running startup catch-up, which yields and then resumes", async () => {
  const root = world()
  const release = Promise.withResolvers<void>()
  const calls: { target: string; yielded: boolean }[] = []
  const errors: string[] = []
  const runner = createPostMerge({
    workdir: root,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cwd: root,
    cleanup: async (c, yieldTo) => {
      const call = { target: c.target, yielded: false }
      calls.push(call)
      // The first catch-up pass is long: it holds until it is told to yield (or the test releases it).
      if (c.target === "catchup" && calls.filter((entry) => entry.target === "catchup").length === 1) {
        await Promise.race([
          release.promise,
          new Promise<void>((resolve) => yieldTo?.addEventListener("abort", () => resolve(), { once: true })),
        ])
        call.yielded = yieldTo?.aborted === true
      }
      return { yielded: call.yielded }
    },
    report: (message) => errors.push(message),
  })
  try {
    runner.nudge({ ...context, target: "catchup", merged: ["task/old-env"], catchup: true })
    await vi.waitFor(() => expect(calls.map((call) => call.target)).toEqual(["catchup"]), { timeout: 10000 })
    runner.nudge({ ...context, target: "round", merged: ["task/just-merged"] })
    // The round's cleanup runs while the catch-up is unfinished, and the catch-up runs again after it.
    await vi.waitFor(() => expect(calls.map((call) => call.target)).toEqual(["catchup", "round", "catchup"]), {
      timeout: 10000,
    })
  } finally {
    release.resolve()
    await runner[Symbol.asyncDispose]()
  }
  expect(calls[0]?.yielded, "the running catch-up was told to yield").toBe(true)
  expect(errors.filter((message) => message.includes("dropped"))).toEqual([])
  expect(errors).toContainEqual(expect.stringContaining("startup catch-up yielded to a round's cleanup"))
})
/** @failure A startup catch-up that ran to its end is queued and run again in full, with a false "yielded" line, whenever a merging round was queued during it (#42288 post-merge review 10f9038c). @level l2 @consumer Yrd post-merge cleanup pump @testonly none */
it("runs a startup catch-up that finished despite a queued round only once, and says nothing about yielding", async () => {
  const root = world()
  const roundQueued = Promise.withResolvers<void>()
  const calls: string[] = []
  const errors: string[] = []
  const runner = createPostMerge({
    workdir: root,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cwd: root,
    cleanup: async (c, yieldTo) => {
      calls.push(c.target)
      if (c.target !== "catchup" || calls.filter((target) => target === "catchup").length > 1) return
      // The catch-up is told to yield, but its close pass had nothing standing: it finishes every pass it has.
      await new Promise<void>((resolve) => yieldTo?.addEventListener("abort", () => resolve(), { once: true }))
      roundQueued.resolve()
      return { yielded: false }
    },
    report: (message) => errors.push(message),
  })
  try {
    runner.nudge({ ...context, target: "catchup", merged: ["task/old-env"], catchup: true })
    await vi.waitFor(() => expect(calls).toEqual(["catchup"]), { timeout: 10000 })
    runner.nudge({ ...context, target: "round", merged: ["task/just-merged"] })
    await roundQueued.promise
    await vi.waitFor(() => expect(calls).toEqual(["catchup", "round"]), { timeout: 10000 })
  } finally {
    await runner[Symbol.asyncDispose]()
  }
  expect(calls, "the finished catch-up is not run again").toEqual(["catchup", "round"])
  expect(errors.filter((message) => message.includes("yielded"))).toEqual([])
})
/**
 * `git` whose calls naming `held` mark `ready`, wait for `released`, then answer empty (no issues.yml there, so
 * the merged-event write skips); every other call runs. It holds one post-merge attempt open with no provider update.
 */
const holdingGit = (git: GitRunner, held: string, ready: string, released: Promise<void>): GitRunner =>
  new Proxy(git, {
    apply: async (target, _this, args: Parameters<GitRunner>) => {
      if (!args[0].includes(held)) return target(...args)
      writeFileSync(ready, "")
      await released
      return ""
    },
  })
/** @failure Stop silently drops coalesced merged branch names, so branch triage cannot recover pending cleanup; a stop mid-attempt drops a round merged during it with no post-merge record, so its Closes never runs (hh 42685). @level l2 @consumer Yrd service handoff @testonly none */
it.each(["drain", "stop", "close", "abort"] as const)(
  "coalesces catch-up behind a held attempt and names the coalesced branches on handoff (ending=%s)",
  async (ending) => {
    const root = world()
    const ready = join(root, "ready")
    const release = Promise.withResolvers<void>()
    const fixtureGit = gitIn(root)
    const cleaned: string[] = []
    const completed: string[] = []
    const errors: string[] = []
    const stop = new AbortController()
    await using runner = createPostMerge({
      workdir: root,
      launchEvent: testLauncher,
      issueEventClock: NO_ATTEMPT_WINDOW,
      cwd: root,
      // Only the first round reads Git: its merged-event write is the hold. Later rounds name no queueBranch.
      git: holdingGit(fixtureGit, context.target, ready, release.promise),
      store: createEventStore(root, "origin", fixtureGit.selection),
      ...(ending === "drain" ? {} : { stop: stop.signal }),
      cleanup: async (c) => {
        cleaned.push(c.target)
        await Promise.resolve()
        if (ending === "stop") stop.abort()
        completed.push(c.target)
      },
      report: (s) => errors.push(s),
    })
    runner.nudge({ ...context, base: "first-base", queueBranch: "main", remote: "origin" })
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10000 })
    runner.nudge({ ...context, target: "second", merged: ["task/two"] })
    runner.nudge({ ...context, target: "third", merged: ["task/three", "task/two"] })
    expect(cleaned).toEqual([])
    let closing: Promise<void> | undefined
    if (ending === "close") closing = runner[Symbol.asyncDispose]()
    if (ending === "abort") stop.abort()
    release.resolve()
    const records = () =>
      readdirSync(join(root, "post-merge"))
        .filter((n) => n.endsWith(".json"))
        .map((n) => JSON.parse(readFileSync(join(root, "post-merge", n), "utf8")) as Attempt & { merged: string[] })
    if (ending === "stop") {
      await vi.waitFor(() => expect(completed).toEqual(["merge-oid"]), { timeout: 10000 })
      // hh 42685: a round merged during the attempt a stop ends still gets its one evidence-only attempt (hh 41228),
      // so its record names its branches before close runs.
      await vi.waitFor(() => expect(records().some((r) => r.target === "third")).toBe(true), { timeout: 1500 })
    }
    await (closing ?? runner[Symbol.asyncDispose]())
    if (ending !== "drain") {
      expect(cleaned, "pending cleanup does not run after handoff").toEqual(ending === "abort" ? [] : ["merge-oid"])
      expect(completed, "active cleanup finishes before disposal returns").toEqual(
        ending === "abort" ? [] : ["merge-oid"],
      )
      const dropped = errors.filter((line) => line.includes("task/two") || line.includes("task/three"))
      if (ending === "close") {
        // A close with no stop hands the unstarted round to the next start, named in one report.
        expect(dropped, "one report identifies the coalesced pending branches").toHaveLength(1)
        expect(dropped[0]).toContain("task/two")
        expect(dropped[0]).toContain("task/three")
      } else {
        // hh 42685: under a stop the merged round is never dropped without a trace; its record carries both branches.
        // Its checkout cleanup still hands off to the next start by name; its issue updates are never dropped.
        expect(
          dropped.filter((line) => line.includes("attempt dropped")),
          "no merged round is dropped by a log line alone",
        ).toEqual([])
        expect(records().find((r) => r.target === "third")?.merged).toEqual(["task/two", "task/three"])
      }
      if (ending === "abort") {
        expect(errors.some((line) => line.includes("task/one") && line.includes("cleanup dropped"))).toBe(true)
      }
      return
    }
    expect(cleaned).toEqual(["merge-oid", "third"])
    const results = readdirSync(join(root, "post-merge"))
      .filter((n) => n.endsWith(".json"))
      .map((n) => JSON.parse(readFileSync(join(root, "post-merge", n), "utf8")) as Attempt & { merged: string[] })
      .sort((a, b) => (a.target === "merge-oid" ? -1 : b.target === "merge-oid" ? 1 : 0))
    expect(results).toEqual([
      expect.objectContaining({ target: "merge-oid", merged: ["task/one"], cwd: root, status: "succeeded" }),
      expect.objectContaining({ target: "third", merged: ["task/two", "task/three"], status: "succeeded" }),
    ])
  },
)
/** @failure A round nudged as the pump ends under a stop, after its loop but before its cleanup restarts it, gets no attempt and no dropped-during-shutdown line, so its Closes never runs and nothing says so (hh 42865, @cto 77e475e8). @level l2 @consumer Yrd service handoff @testonly none */
it.each([1, 2, 3, 4, 5, 6, 7, 8])(
  "a merged round nudged %i promise steps after the pump drops its last round under a stop is attempted or named",
  async (steps) => {
    const root = world()
    const ready = join(root, "ready")
    const release = Promise.withResolvers<void>()
    const fixtureGit = gitIn(root)
    const errors: string[] = []
    const stop = new AbortController()
    let late = false
    await using runner = createPostMerge({
      workdir: root,
      launchEvent: testLauncher,
      issueEventClock: NO_ATTEMPT_WINDOW,
      cwd: root,
      git: holdingGit(fixtureGit, context.target, ready, release.promise),
      store: createEventStore(root, "origin", fixtureGit.selection),
      stop: stop.signal,
      cleanup: async () => {},
      report: (line) => {
        errors.push(line)
        // The pump names a round with no merged branch as it ends under the stop (post-merge.ts, after its loop): the
        // fixed point just before the pump resolves. The late round arrives a few promise steps later.
        if (late || !line.includes("pending post-merge attempt dropped")) return
        late = true
        let chain = Promise.resolve()
        for (let step = 1; step < steps; step++) chain = chain.then(() => undefined)
        void chain.then(() => runner.nudge({ ...context, target: "late", merged: ["task/late"] }))
      },
    })
    runner.nudge({ ...context, base: "first-base", queueBranch: "main", remote: "origin" })
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10000 })
    stop.abort()
    runner.nudge({ ...context, target: "unmerged", merged: [] })
    release.resolve()
    await vi.waitFor(() => expect(late).toBe(true), { timeout: 10000 })
    await runner[Symbol.asyncDispose]()
    const attempted = readdirSync(join(root, "post-merge"))
      .filter((n) => n.endsWith(".json"))
      .map((n) => JSON.parse(readFileSync(join(root, "post-merge", n), "utf8")) as Attempt & { merged: string[] })
      .some((record) => record.merged.includes("task/late"))
    const named = errors.some((line) => line.includes("task/late") && line.includes("dropped during shutdown"))
    expect({ attempted, named }, "the late round is attempted or named, never neither").not.toEqual({
      attempted: false,
      named: false,
    })
  },
)
it("labels interrupted evidence and starts a fresh catch-up without consulting old output", async () => {
  const root = world()
  const cleaned: string[] = []
  {
    await using runner = createPostMerge({
      workdir: root,
      launchEvent: testLauncher,
      issueEventClock: NO_ATTEMPT_WINDOW,
      cwd: root,
      cleanup: async (c) => {
        cleaned.push(c.target)
      },
      report: () => {},
    })
    runner.nudge(context)
    await runner[Symbol.asyncDispose]()
  }
  const path = join(
    root,
    "post-merge",
    readdirSync(join(root, "post-merge")).find((n) => n.endsWith(".json"))!,
  )
  const old = attemptAt(path)
  writeFileSync(path, JSON.stringify({ ...old, status: "running", endedAt: undefined }))
  await using restarted = createPostMerge({
    workdir: root,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cwd: root,
    cleanup: async (c) => {
      cleaned.push(c.target)
    },
    report: () => {},
  })
  restarted.recover()
  restarted.nudge({ ...context, target: "startup" })
  await restarted[Symbol.asyncDispose]()
  expect(attemptAt(path).status).toBe("interrupted")
  expect(cleaned).toEqual(["merge-oid", "startup"])
})
/** @failure An enabled writer silently skips closes when its queue dependencies are missing. @level l2 @consumer post-merge attempts */
it("records every missing input for explicitly enabled automatic issue closing", async () => {
  const root = world()
  const errors: string[] = []
  const cleaned: string[] = []
  await using runner = createPostMerge({
    workdir: root,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cwd: root,
    cleanup: async (c) => {
      cleaned.push(c.target)
    },
    report: (message) => errors.push(message),
  })
  runner.nudge({ ...context, projectRoot: root })
  await runner[Symbol.asyncDispose]()
  expect(cleaned).toEqual([context.target])
  const [attempt] = readdirSync(join(root, "post-merge"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(root, "post-merge", name), "utf8")))
  expect(attempt).toMatchObject({ status: "unavailable" })
  for (const name of ["git", "store", "queueBranch"]) {
    expect(attempt).toMatchObject({ reason: expect.stringContaining(name) })
    expect(errors.join(" ")).toContain(name)
  }
})

/** @failure An unwritable evidence directory skips the round's issue close or its Git cleanup. @level l2 @consumer post-merge attempts @testonly none */
it("attempts the issue close and cleanup even when its derived artifact directory is unwritable", async () => {
  const root = world()
  writeFileSync(join(root, "post-merge"), "occupied by a file")
  const cleaned: string[] = [],
    reports: string[] = []
  await using runner = createPostMerge({
    workdir: root,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cwd: root,
    cleanup: async (c) => {
      cleaned.push(c.target)
    },
    report: (s) => reports.push(s),
  })
  runner.nudge({ ...context, projectRoot: root })
  await runner[Symbol.asyncDispose]()
  // The closer was reached: an explicit projectRoot without the queue's inputs is refused out loud.
  expect(reports.join(" ")).toContain(`automatic issue close unavailable: explicit projectRoot ${root}`)
  expect(cleaned).toEqual(["merge-oid"])
  expect(reports.join(" ")).toContain("post-merge evidence unavailable")
  const unread: string[] = []
  expect(readPostMergeIssueDiagnostics(root, (message) => unread.push(message))).toEqual([])
  expect(unread.join(" ")).toContain(join(root, "post-merge"))
})

/** @failure A failed post-merge row hides where the full provider output is kept, so a cut refusal has no source to read. @level l2 @consumer yrd issues list diagnostics @testonly none */
it("points a failed post-merge row at the attempt's full provider output (#39306)", () => {
  const root = world()
  const directory = join(root, "post-merge")
  mkdirSync(directory, { recursive: true })
  const id = "2026-11-28T17-54-05.502Z-fixture"
  const stderr = join(directory, id + ".stderr.log")
  writeFileSync(stderr, "issuesProvider: the whole refusal, kept line by line\n")
  writeFileSync(
    join(directory, id + ".json"),
    JSON.stringify({
      status: "failed",
      stdout: join(directory, id + ".stdout.log"),
      stderr,
      issueActions: [
        {
          verb: "close",
          branch: "task/one",
          mergedEvent: "ev-1",
          mergeSha: "merge-oid",
          providerId: "yrd1-fixture",
          status: "failed",
          diagnostic: "provider ended with exit 1: km: REFUSED — identity token …replay window closed",
        },
      ],
    }) + "\n",
  )
  const [row] = readPostMergeIssueDiagnostics(root)
  expect(row?.diagnostic).toContain("identity token …replay window closed")
  expect(row?.diagnostic).toContain(`full provider output: ${stderr}`)
})

it.each([
  { mode: "completion" },
  { mode: "close-stop" },
  { mode: "append-conflict" },
  { mode: "append-error" },
  { mode: "append-lost-reply" },
  { mode: "concurrent" },
  { mode: "cold-replay" },
  { mode: "declaration-edit" },
  { mode: "delivered-declaration" },
  { mode: "reuse-pending" },
  { mode: "reuse-legacy" },
  { mode: "reuse-predeclaration" },
  { mode: "blob-mismatch" },
  { mode: "observed-ff" },
  { mode: "observed-after-target" },
  { mode: "observed-stacked" },
  { mode: "observed-stacked-merge" },
  { mode: "delivered-stacked" },
  { mode: "observed-merge" },
  { mode: "observed-legacy" },
  { mode: "provider-lost-reply" },
  { mode: "close-id-moved" },
  { mode: "close-id-moved-behind-telemetry" },
  { mode: "close-id-moved-settled-refused" },
  { mode: "close-id-moved-km-noop" },
  { mode: "close-id-moved-settled-unverifiable" },
  { mode: "resolve-retry" },
  { mode: "walk-retry" },
  { mode: "resolve-moved" },
  { mode: "close-already-ended" },
  { mode: "provider-restart" },
] as const)(
  "preserves the real merge queue while exercising post-merge $mode behavior",
  async ({ mode }) => {
    const reconcileAfterQueue =
      mode.startsWith("append-") ||
      mode === "reuse-pending" ||
      mode === "reuse-legacy" ||
      mode === "reuse-predeclaration" ||
      mode === "concurrent" ||
      mode === "provider-lost-reply" ||
      mode === "close-id-moved" ||
      mode === "close-id-moved-behind-telemetry" ||
      mode === "close-id-moved-settled-refused" ||
      mode === "close-id-moved-km-noop" ||
      mode === "close-id-moved-settled-unverifiable" ||
      mode === "resolve-retry" ||
      mode === "walk-retry" ||
      mode === "observed-legacy"
    const expectedCloses =
      mode === "observed-stacked-merge" || mode === "delivered-stacked" ? 4 : mode.startsWith("observed-") ? 3 : 2
    const root = world(),
      remote = join(root, "remote.git"),
      repo = join(root, "author"),
      workdir = join(root, "queue")
    mkdirSync(workdir)
    const seed = gitIn(root)
    await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
    await seed(["clone", "--quiet", remote, repo])
    const git = gitIn(repo),
      closeCalls = join(root, "close-calls.jsonl"),
      closeReady = join(root, "close-ready"),
      closeRelease = join(root, "close-release"),
      resolveCalls = join(root, "resolve-calls"),
      resolveAttempts = join(root, "resolve-attempts")
    await git(["config", "user.email", "provider@yrd.test"])
    await git(["config", "user.name", "fixture"])
    await git(["checkout", "--quiet", "-b", "main"])
    const fakeProvider = join(import.meta.dirname, "support", "fake-issues-provider.ts")
    const closeScript =
      (mode === "close-stop" ? 'printf "%s" "$$" > "$5"; while ! test -f "$6"; do sleep .05; done; ' : "") +
      'printf "%s\\t%s\\t%s\\n" "$1" "$2" "$3" >> "$4"; ' +
      (mode === "concurrent" ? 'while ! test -f "$6"; do sleep .05; done; ' : "") +
      (mode === "provider-lost-reply"
        ? 'if ! test -f "$5"; then touch "$5"; exit 7; fi; printf \'{"noChange":true}\\n\''
        : "printf '{\"applied\":true}\\n'")
    writeFileSync(join(repo, ".yrd.yml"), JSON.stringify({}))
    writeFileSync(
      join(repo, "issues.yml"),
      JSON.stringify({
        resolve:
          mode === "resolve-retry"
            ? [
                "sh",
                "-c",
                'if ! test -f "$2"; then touch "$2"; exit 7; fi; printf \'{"keys":["resolved-%s"]}\\n\' "$1"',
                "resolve",
                "<raw>",
                join(root, "resolve-failed"),
              ]
            : mode === "resolve-moved"
              ? [
                  "sh",
                  "-c",
                  'case "$1" in */*) printf "issue not found in saved state\\n" >&2; exit 1;; esac; printf \'{"keys":["resolved-%s"]}\\n\' "$1"',
                  "resolve",
                  "<raw>",
                ]
              : mode === "provider-restart"
                ? [
                    "sh",
                    "-c",
                    'printf "%s\\n" "$1" >> "$2"; if ! test -f "$3"; then touch "$3"; printf "ECONNREFUSED 127.0.0.1:49210\\n" >&2; exit 1; fi; printf \'{"keys":["resolved-%s"]}\\n\' "$1"',
                    "resolve",
                    "<raw>",
                    resolveAttempts,
                    join(root, "resolve-restarted"),
                  ]
                : mode === "blob-mismatch" || mode === "observed-legacy"
                  ? [
                      "sh",
                      "-c",
                      'printf "%s\\n" "$1" >> "$2"; printf \'{"keys":["%s"]}\\n\' "$1"',
                      "resolve",
                      "<raw>",
                      resolveCalls,
                    ]
                  : [process.execPath, fakeProvider, "resolve", "<raw>"],
        close:
          mode === "close-id-moved" ||
          mode === "close-id-moved-behind-telemetry" ||
          mode === "close-id-moved-settled-refused" ||
          mode === "close-id-moved-km-noop" ||
          mode === "close-id-moved-settled-unverifiable"
            ? [process.execPath, fakeProvider, mode, "<key>", "<reason>", "<id>", closeCalls]
            : mode === "close-already-ended"
              ? [
                  "sh",
                  "-c",
                  closeScript +
                    '; if ! test -f "$6" && test "$1" = "issue-first"; then touch "$6"; printf "%s is already closed\\n" "$1" >&2; exit 1; fi',
                  "close",
                  "<key>",
                  "<reason>",
                  "<id>",
                  closeCalls,
                  closeReady,
                  closeRelease,
                ]
              : ["sh", "-c", closeScript, "close", "<key>", "<reason>", "<id>", closeCalls, closeReady, closeRelease],
      }),
    )
    const issueDeclaration = readFileSync(join(repo, "issues.yml"), "utf8")
    if (mode === "reuse-predeclaration") unlinkSync(join(repo, "issues.yml"))
    await git(["add", ".yrd.yml", ...(mode === "reuse-predeclaration" ? [] : ["issues.yml"])])
    await git(["commit", "--quiet", "-m", "queue"])
    await git(["push", "--quiet", "origin", "main"])
    const target = (await git(["rev-parse", "HEAD"])).trim(),
      config = await readConfig(git, target, { remote: "origin", branch: "main" })
    if (config === undefined) throw Error("fixture queue lost config")
    const store = createEventStore(repo, "origin", git.selection)
    const queueTip = await createEventQueue(store, "main", target, config, new Date())
    const queue = async (branch: string, message: string) => {
      await git(["checkout", "--quiet", "-b", branch, "origin/main"])
      if (mode === "reuse-predeclaration" && branch === "task/second") {
        writeFileSync(join(repo, "issues.yml"), issueDeclaration)
      }
      writeFileSync(join(repo, branch.replaceAll("/", "-") + ".txt"), branch)
      if ((mode === "observed-ff" || mode === "observed-after-target") && branch === "task/first") {
        writeFileSync(join(repo, "older.txt"), "older closing intent")
        await git(["add", "older.txt"])
        await git(["commit", "--quiet", "-m", "older\n\nCloses: issue-older"])
      }
      if (mode === "delivered-declaration" && branch === "task/first") {
        writeFileSync(
          join(repo, "issues.yml"),
          JSON.stringify({
            resolve: ["sh", "-c", 'printf \'{"keys":["delivered-%s"]}\\n\' "$1"', "resolve", "<raw>"],
            close: [
              "sh",
              "-c",
              closeScript,
              "close",
              "<key>",
              "<reason>",
              "<id>",
              closeCalls,
              closeReady,
              closeRelease,
            ],
          }),
        )
      }
      await git(["add", "."])
      await git(["commit", "--quiet", "-m", message])
      if (
        (mode === "observed-legacy" ||
          mode === "reuse-legacy" ||
          mode === "reuse-predeclaration" ||
          mode === "observed-ff" ||
          mode === "observed-after-target" ||
          mode === "observed-stacked" ||
          mode === "observed-stacked-merge") &&
        branch === "task/first"
      ) {
        const head = (await git(["rev-parse", "HEAD"])).trim()
        await git(["push", "--quiet", "origin", branch])
        // These are historical opened records: preserve the source range as it existed before the
        // one-binding submit reader, rather than asking current submit to admit multiple Closes keys.
        const hasRecordedBase =
          mode === "observed-ff" ||
          mode === "observed-after-target" ||
          mode === "observed-stacked" ||
          mode === "observed-stacked-merge"
        await (
          await openEvents({ ...store, ref: changesRef("main", branch) })
        ).append(
          [
            changeInput("opened", {
              queueTip,
              at: new Date(),
              commit: head,
              by: "fixture",
              ...(hasRecordedBase ? { base: queueTip } : {}),
            }),
          ],
          { expect: null },
        )
        await git(["checkout", "--quiet", "main"])
        return
      }
      const submitted = await submit(git, "origin", {
        branch,
        submitter: "fixture",
        target: { remote: "origin", branch: "main" },
      })
      await git(["checkout", "--quiet", "main"])
      return submitted
    }
    // 39332: the trailer keeps the path an issue was filed at; `km mv` retires that path while the issue lives on
    // under its id, so one mode carries a retired path as its closing reference.
    const firstCloses = mode === "resolve-moved" ? "@tent/@yrd/39292-issue-first" : "issue-first"
    await queue("task/first", `first\n\nCloses: ${firstCloses}`)
    const firstSubmittedHead = (await git(["rev-parse", "task/first"])).trim()
    let firstObservedMerge = firstSubmittedHead
    if (mode === "observed-stacked" || mode === "observed-stacked-merge") {
      await git(["checkout", "--quiet", "-b", "task/aa-stacked", "task/first"])
      writeFileSync(join(repo, "stacked.txt"), "upper source")
      await git(["add", "stacked.txt"])
      await git(["commit", "--quiet", "-m", "upper\n\nCloses: issue-stacked"])
      const stackedHead = (await git(["rev-parse", "HEAD"])).trim()
      await git(["push", "--quiet", "origin", "task/aa-stacked"])
      await (
        await openEvents({ ...store, ref: changesRef("main", "task/aa-stacked") })
      ).append(
        [
          changeInput("opened", {
            queueTip,
            at: new Date(),
            commit: stackedHead,
            by: "fixture",
            base: firstSubmittedHead,
          }),
        ],
        { expect: null },
      )
      await git(["checkout", "--quiet", "main"])
      if (mode === "observed-stacked-merge") {
        await git([
          "merge",
          "--quiet",
          "--no-ff",
          "task/aa-stacked",
          "-m",
          "deliver the whole stack\n\nCloses: issue-merge",
        ])
        firstObservedMerge = (await git(["rev-parse", "HEAD"])).trim()
        await git(["push", "--quiet", "origin", "main"])
      } else {
        await git(["push", "--quiet", "origin", "task/aa-stacked:refs/heads/main"])
      }
    } else if (mode === "observed-merge") {
      writeFileSync(join(repo, "unrelated.txt"), "target-only intent")
      await git(["add", "unrelated.txt"])
      await git(["commit", "--quiet", "-m", "target work\n\nCloses: issue-unrelated"])
      await git(["merge", "--quiet", "--no-ff", "task/first", "-m", "delivery\n\nCloses: issue-merge"])
      firstObservedMerge = (await git(["rev-parse", "HEAD"])).trim()
      writeFileSync(join(repo, "later.txt"), "later target-only intent")
      await git(["add", "later.txt"])
      await git(["commit", "--quiet", "-m", "later work\n\nCloses: issue-later-unrelated"])
      await git(["push", "--quiet", "origin", "main"])
    } else if (mode.startsWith("observed-") || mode === "reuse-legacy" || mode === "reuse-predeclaration") {
      await git(["push", "--quiet", "origin", "task/first:refs/heads/main"])
      if (mode === "observed-after-target") {
        await git(["merge", "--quiet", "--ff-only", "origin/main"])
        writeFileSync(join(repo, "unrelated.txt"), "later target commit")
        await git(["add", "unrelated.txt"])
        await git(["commit", "--quiet", "-m", "unrelated\n\nCloses: issue-unrelated"])
        await git(["push", "--quiet", "origin", "main"])
      }
    }
    const stop = new AbortController(),
      merged: string[] = [],
      diagnostics: string[] = []
    // Each follow-on branch is queued exactly once. The rounds are fast now that the merged event leaves with a child
    // (hh #38766), so an afterRound can fire again between a submit and its merge; without this the fixture tried to
    // create the same branch twice and failed on its own name.
    const queued = new Set<string>()
    const queueOnce = async (branch: string, message: string): Promise<void> => {
      if (queued.has(branch)) return
      queued.add(branch)
      await queue(branch, message)
    }
    // #41245: one delivered landing carries a stack — each commit binds its own issue, the last one only a Refs.
    // The merge must close the two closing keys once each and leave the Refs-only issue open.
    const queueStacked = async (): Promise<void> => {
      if (queued.has("task/stack")) return
      queued.add("task/stack")
      await git(["checkout", "--quiet", "-b", "task/stack", "origin/main"])
      writeFileSync(join(repo, "stack-a.txt"), "lower")
      await git(["add", "stack-a.txt"])
      await git(["commit", "--quiet", "-m", "lower\n\nCloses: issue-stack-a"])
      writeFileSync(join(repo, "stack-b.txt"), "upper")
      await git(["add", "stack-b.txt"])
      await git(["commit", "--quiet", "-m", "upper\n\nCloses: issue-stack-b"])
      writeFileSync(join(repo, "stack-c.txt"), "later")
      await git(["add", "stack-c.txt"])
      await git(["commit", "--quiet", "-m", "later\n\nRefs: issue-stack-refs"])
      await git(["push", "--quiet", "origin", "task/stack"])
      await submit(git, "origin", {
        branch: "task/stack",
        submitter: "fixture",
        target: { remote: "origin", branch: "main" },
      })
      await git(["checkout", "--quiet", "main"])
    }
    let rounds = 0
    try {
      expect(
        await coreQueueCommand(
          repo,
          {
            cwd: repo,
            stdout: (s) => diagnostics.push(s),
            stderr: (s) => diagnostics.push(s),
            localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
          },
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              rounds++
              merged.push(...outcome.merged)
              if (mode.startsWith("observed-") && merged.includes("task/first")) {
                expect((await readStatus(store, "main", "task/first")).merge).toBe(firstObservedMerge)
              }
              if (merged.includes("task/first") && !merged.includes("task/second")) {
                await queueOnce("task/second", "second\n\nCloses: issue-second")
              }
              if (merged.includes("task/second") && mode === "delivered-stacked" && !merged.includes("task/stack")) {
                await queueStacked()
              }
              if (
                merged.includes("task/second") &&
                !merged.includes("task/refs") &&
                (mode !== "delivered-stacked" || merged.includes("task/stack"))
              ) {
                await queueOnce(
                  "task/refs",
                  "mentions only\n\nFixes everything\n\nCloses issue-colonless\n\nRefs: issue-refs",
                )
              }
              if (merged.includes("task/refs")) {
                if (reconcileAfterQueue) {
                  stop.abort()
                  return
                }
                if (mode === "close-stop") {
                  await vi.waitFor(() => expect(existsSync(closeReady)).toBe(true), { timeout: 10000 })
                  stop.abort("queue shutdown fixture")
                  return
                }
                await vi.waitFor(
                  () => {
                    const calls = existsSync(closeCalls)
                      ? readFileSync(closeCalls, "utf8").trim().split("\n").filter(Boolean)
                      : []
                    expect(calls, diagnostics.join(" ")).toHaveLength(expectedCloses)
                  },
                  { timeout: 5000 },
                )
                // A provider call can finish before its queue fact is published; shutdown must wait for custody.
                await vi.waitFor(
                  async () => {
                    expect(Object.keys((await readEventQueue(store, "main")).issueEffects)).toHaveLength(expectedCloses)
                  },
                  { timeout: 5000 },
                )
                if (mode === "delivered-stacked") {
                  const keys = readFileSync(closeCalls, "utf8")
                    .trim()
                    .split("\n")
                    .map((line) => line.split("\t")[0])
                  expect(keys.filter((key) => key === "issue-stack-a")).toHaveLength(1)
                  expect(keys.filter((key) => key === "issue-stack-b")).toHaveLength(1)
                  expect(keys).not.toContain("issue-stack-refs")
                }
                stop.abort()
              } else if (rounds > 3) stop.abort()
            },
          },
          {
            workdir,
            json: true,
            launchEvent: testLauncher,
            issueEventClock: NO_ATTEMPT_WINDOW,
            ...(reconcileAfterQueue ? {} : { projectRoot: repo }),
          },
        ),
        diagnostics.join(" "),
      ).toBe(0)
    } finally {
      stop.abort()
    }
    if (mode === "observed-stacked-merge") {
      const before = readFileSync(closeCalls, "utf8").trim().split("\n")
      expect(before.map((line) => line.split("\t")[0]).sort()).toEqual([
        "issue-first",
        "issue-merge",
        "issue-second",
        "issue-stacked",
      ])
      expect((await readStatus(store, "main", "task/aa-stacked")).merge).toBe(firstObservedMerge)
      await using runner = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      runner.nudge({
        ...context,
        target: firstObservedMerge,
        merged: ["task/aa-stacked"],
        projectRoot: repo,
        queueBranch: "main",
      })
      await runner[Symbol.asyncDispose]()
      expect(
        readFileSync(closeCalls, "utf8").trim().split("\n"),
        "an upper-only rerun must not repeat any already delivered issue close",
      ).toEqual(before)
      return
    }
    if (mode === "observed-legacy") {
      const before = (await readBranchHistory(store, "main", "task/first")).history!
      expect(before.state.status).toBe("merged")
      expect(
        trailer(
          before.events.find((event) => event.type === "opened")!,
          "Base",
        ),
      ).toBeUndefined()
      expect(
        trailer(
          before.events.find((event) => event.type === "merged")!,
          "Base",
        ),
      ).toBeUndefined()
      await using runner = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      runner.nudge({
        ...context,
        target: firstObservedMerge,
        merged: ["task/first"],
        projectRoot: repo,
        queueBranch: "main",
      })
      await runner[Symbol.asyncDispose]()
      expect(existsSync(closeCalls)).toBe(false)
      expect(existsSync(resolveCalls)).toBe(false)
      expect(diagnostics.join(" ")).toContain("no provable historical base")
      expect((await readBranchHistory(store, "main", "task/first")).history!.state).toEqual(before.state)
      return
    }
    if (mode === "walk-retry") {
      // History and segment failures have no provider identity. A clean retry
      // must clear both without hiding failures while their walks are incomplete.
      const second = (await readBranchHistory(store, "main", "task/second")).history!
      const fetchRefs = store.backend.fetchRefs
      if (fetchRefs === undefined) throw new Error("fixture lacks existing fetch seam")
      const faultStore = {
        ...store,
        backend: {
          ...store.backend,
          fetchRefs: async (...args: Parameters<typeof fetchRefs>) => {
            if (args[1].includes(changesRef("main", "task/first"))) {
              throw new Error("fixture transient history read failure")
            }
            return fetchRefs(...args)
          },
        },
      }
      const faultGit = new Proxy(git, {
        apply: (target, _this, args: Parameters<typeof git>) => {
          if (args[0][0] === "ls-tree" && args[0].includes(second.state.merge!)) {
            throw new Error("fixture transient segment read failure")
          }
          return target(...args)
        },
      })
      for (let retry = 0; retry < 2; retry++) {
        await using runner = createPostMerge({
          workdir,
          launchEvent: testLauncher,
          issueEventClock: NO_ATTEMPT_WINDOW,
          cwd: repo,
          git: retry === 0 ? faultGit : git,
          store: retry === 0 ? faultStore : store,
          cleanup: async () => {},
          report: (message) => diagnostics.push(message),
        })
        runner.nudge({
          ...context,
          target: second.state.merge!,
          merged: ["task/first", "task/second"],
          projectRoot: repo,
          queueBranch: "main",
        })
        await runner[Symbol.asyncDispose]()
        if (retry === 0) {
          expect(readPostMergeIssueDiagnostics(workdir)).toEqual([
            expect.objectContaining({
              branch: "task/first",
              mergedEvent: "",
              providerId: "",
              diagnostic: expect.stringContaining("transient history read failure"),
            }),
            expect.objectContaining({
              branch: "task/second",
              mergedEvent: second.state.ending!.id,
              providerId: "",
              diagnostic: expect.stringContaining("transient segment read failure"),
            }),
          ])
          expect(existsSync(closeCalls)).toBe(false)
        }
      }
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      expect(
        readFileSync(closeCalls, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("\t")[0]),
      ).toEqual(["issue-first", "issue-second"])
      return
    }
    if (mode === "resolve-retry") {
      const history = (await readBranchHistory(store, "main", "task/first")).history!
      for (let retry = 0; retry < 2; retry++) {
        await using runner = createPostMerge({
          workdir,
          launchEvent: testLauncher,
          issueEventClock: NO_ATTEMPT_WINDOW,
          cwd: repo,
          git,
          store,
          cleanup: async () => {},
          report: (message) => diagnostics.push(message),
        })
        runner.nudge({
          ...context,
          target: history.state.merge!,
          merged: ["task/first"],
          projectRoot: repo,
          queueBranch: "main",
        })
        await runner[Symbol.asyncDispose]()
        if (retry === 0) {
          expect(readPostMergeIssueDiagnostics(workdir)).toContainEqual(
            expect.objectContaining({ branch: "task/first", diagnostic: expect.stringContaining("exit 7") }),
          )
        }
      }
      expect(readFileSync(closeCalls, "utf8").trim().split("\n")).toHaveLength(1)
      expect(readFileSync(closeCalls, "utf8")).toContain("resolved-issue-first\tcompleted")
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      const listing = await readEventListing(
        git,
        config,
        repo,
        workdir,
        (await git(["rev-parse", "origin/main"])).trim(),
        store,
        { all: true },
      )
      expect(listing.all.find((row) => row.branch === "task/first")?.diagnostic ?? "").not.toContain("exit 7")
      return
    }
    if (mode === "resolve-moved") {
      // 39332: the retired path refuses to resolve, the issue id parsed from it does, so the replay closes the issue
      // it names instead of failing the landing round on a path `km mv` took away.
      expect(diagnostics.join(" ")).toContain(
        "@tent/@yrd/39292-issue-first no longer resolves; the trailer's issue id 39292-issue-first was resolved instead",
      )
      const calls = readFileSync(closeCalls, "utf8").trim().split("\n")
      expect(calls).toHaveLength(expectedCloses)
      expect(calls[0]).toMatch(/^resolved-39292-issue-first\tcompleted\t/u)
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      return
    }
    if (mode === "close-already-ended") {
      // 39332: a refusal that says the issue already ended is the replay's intent already holding — a no-op
      // success, never a failure that carries the branch and re-escalates a close that already applied.
      expect(diagnostics.join(" ")).toContain('"issue-first" is already ended, so the close replay is a no-op success')
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      expect(readFileSync(closeCalls, "utf8").trim().split("\n")).toHaveLength(expectedCloses)
      expect(Object.values((await readEventQueue(store, "main")).issueEffects)).toHaveLength(expectedCloses)
      return
    }
    if (mode === "provider-restart") {
      // 39332: a replaced km daemon refuses one read; the gated retry answers it, so the round settles instead of
      // carrying both branches for a fault that was already gone.
      const attempts = readFileSync(resolveAttempts, "utf8").trim().split("\n")
      expect(attempts.length).toBeGreaterThanOrEqual(2)
      expect(diagnostics.join(" ")).not.toContain("issuesProvider.resolve failed")
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      expect(readFileSync(closeCalls, "utf8").trim().split("\n")).toHaveLength(expectedCloses)
      return
    }
    if (mode === "provider-lost-reply") {
      const mergedReading = await readBranchHistory(store, "main", "task/first")
      const action = {
        ...context,
        target: mergedReading.history!.state.merge!,
        merged: ["task/first"],
        projectRoot: repo,
        queueBranch: "main",
      }
      for (let restart = 0; restart < 3; restart++) {
        await using runner = createPostMerge({
          workdir,
          launchEvent: testLauncher,
          issueEventClock: NO_ATTEMPT_WINDOW,
          cwd: repo,
          git,
          store,
          cleanup: async () => {},
          report: (message) => diagnostics.push(message),
        })
        runner.nudge(action)
        await runner[Symbol.asyncDispose]()
        const { history } = await readBranchHistory(store, "main", "task/first")
        expect(Object.values((await readEventQueue(store, "main")).issueEffects)).toHaveLength(restart === 0 ? 0 : 1)
        expect(history!.state.status).toBe("merged")
      }
      expect(existsSync(closeReady), "provider applied before its first failed reply").toBe(true)
      expect(diagnostics.join(" ")).toContain("provider ended with exit 7")
      const calls = readFileSync(closeCalls, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
      expect(calls).toHaveLength(2)
      expect(calls[0]).toEqual(calls[1])
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      return
    }
    if (mode === "close-id-moved-settled-refused") {
      // A settled retry that fails too is part of the attempt's evidence: reporting only the first refusal left a
      // carried branch unable to say why it never settled (#38952).
      const { history } = await readBranchHistory(store, "main", "task/first")
      await using runner = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      runner.nudge({
        ...context,
        target: history!.state.merge!,
        merged: ["task/first"],
        projectRoot: repo,
        queueBranch: "main",
      })
      await runner[Symbol.asyncDispose]()
      const calls = readFileSync(closeCalls, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
      expect(calls).toHaveLength(2)
      expect(calls[1]![2]).toBe(`${calls[0]![2]}-settled`)
      const [recorded] = readPostMergeIssueDiagnostics(workdir)
      expect(recorded?.branch).toBe("task/first")
      expect(recorded?.diagnostic).toContain("settled retry: ")
      expect(recorded?.diagnostic).toContain("settled retry refused by the fake provider")
      return
    }
    if (mode === "close-id-moved-settled-unverifiable") {
      // km answered this attempt's settled write `Cannot verify replayed state mutation ... do not rerun while outcome
      // is uncertain` (#39939): the entry landed, but the provider cannot match the request recorded under it, so
      // nothing proves the close. Both refusals belong in the record and NO effect may be written - the next pass
      // must still carry the branch rather than claim a close the provider never confirmed (@chief 90ee97ef).
      const { history } = await readBranchHistory(store, "main", "task/first")
      await using runner = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      runner.nudge({
        ...context,
        target: history!.state.merge!,
        merged: ["task/first"],
        projectRoot: repo,
        queueBranch: "main",
      })
      await runner[Symbol.asyncDispose]()
      const calls = readFileSync(closeCalls, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
      expect(calls).toHaveLength(2)
      expect(calls[1]![2]).toBe(`${calls[0]![2]}-settled`)
      const [recorded] = readPostMergeIssueDiagnostics(workdir)
      expect(recorded?.branch).toBe("task/first")
      expect(recorded?.diagnostic).toContain("already belongs to another request")
      expect(recorded?.diagnostic).toContain("settled retry: ")
      expect(recorded?.diagnostic).toContain("do not rerun while outcome is uncertain")
      expect(Object.values((await readEventQueue(store, "main")).issueEffects)).toHaveLength(0)
      return
    }
    if (mode === "close-id-moved" || mode === "close-id-moved-behind-telemetry" || mode === "close-id-moved-km-noop") {
      // The provider refuses the carried id because the request recorded under it differs, and answers the closed
      // issue's settled id with no-change: the bare `{noChange: true}` shape, and (close-id-moved-km-noop) km's real
      // `bd close` answer for an already-ended bead - exit 0, `<locator> is already closed` on stderr, and an empty
      // `applied` beside a `noChange` row (packages/km-cli/tests/29644-close-reasons.test.ts A3a). The closer must
      // take that as fulfilled and record the effect, so a restart neither calls the provider again nor re-escalates
      // the failure (#38945).
      const mergedBranches = ["task/first", "task/second"]
      for (const branch of mergedBranches) {
        const { history } = await readBranchHistory(store, "main", branch)
        await using runner = createPostMerge({
          workdir,
          launchEvent: testLauncher,
          issueEventClock: NO_ATTEMPT_WINDOW,
          cwd: repo,
          git,
          store,
          cleanup: async () => {},
          report: (message) => diagnostics.push(message),
        })
        runner.nudge({
          ...context,
          target: history!.state.merge!,
          merged: [branch],
          projectRoot: repo,
          queueBranch: "main",
        })
        await runner[Symbol.asyncDispose]()
      }
      const calls = readFileSync(closeCalls, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
      expect(calls).toHaveLength(expectedCloses * 2)
      for (let index = 0; index < calls.length; index += 2) {
        expect(calls[index]![2]).not.toMatch(/-settled$/u)
        expect(calls[index + 1]![0]).toBe(calls[index]![0])
        expect(calls[index + 1]![2]).toBe(calls[index]![2]! + "-settled")
        // km names a pending-publication ref after the id, so a retry id outside that grammar can never land.
        expect(calls[index + 1]![2]).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u)
      }
      expect(Object.values((await readEventQueue(store, "main")).issueEffects)).toHaveLength(expectedCloses)
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      const mergedReading = await readBranchHistory(store, "main", "task/second")
      const action = {
        ...context,
        target: mergedReading.history!.state.merge!,
        merged: mergedBranches,
        projectRoot: repo,
        queueBranch: "main",
      }
      await using restart = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      restart.nudge(action)
      await restart[Symbol.asyncDispose]()
      expect(readFileSync(closeCalls, "utf8").trim().split("\n")).toHaveLength(expectedCloses * 2)
      expect(Object.values((await readEventQueue(store, "main")).issueEffects)).toHaveLength(expectedCloses)
      expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
      return
    }
    if (mode === "reuse-pending" || mode === "reuse-legacy" || mode === "reuse-predeclaration") {
      const old = await readBranchHistory(store, "main", "task/first")
      const mergeSha = old.history!.state.merge!
      const mergedEvent = old.history!.state.ending!.id
      if (store.backend.publish === undefined) throw new Error("fixture lacks cold custody publisher")
      await store.backend.publish(
        store.repo,
        [
          { ref: "refs/yrd-archive/main/task/first", expect: "0".repeat(40), oid: old.history!.state.tip! },
          { ref: old.ref, expect: old.history!.state.tip!, oid: null },
        ],
        "origin",
      )
      await git(["checkout", "--quiet", "task/first"])
      await git(["merge", "--quiet", "--ff-only", "origin/main"])
      writeFileSync(join(repo, "new-generation.txt"), "new work remains queued")
      await git(["add", "new-generation.txt"])
      await git(["commit", "--quiet", "-m", "new generation without closing intent"])
      await submit(git, "origin", {
        branch: "task/first",
        submitter: "fixture",
        target: { remote: "origin", branch: "main" },
      })
      await git(["checkout", "--quiet", "main"])
      const before = (await readBranchHistory(store, "main", "task/first")).history!.state
      expect(before.status).toBe("queued")
      const previousAttempts = new Set(readdirSync(join(workdir, "post-merge")))
      await using runner = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      runner.nudge({
        ...context,
        target: (await git(["rev-parse", "origin/main"])).trim(),
        base: (await git(["rev-parse", "origin/main"])).trim(),
        merged: ["task/first", "task/second"],
        projectRoot: repo,
        queueBranch: "main",
      })
      await runner[Symbol.asyncDispose]()
      const after = (await readBranchHistory(store, "main", "task/first")).history!
      expect(after.state).toEqual(before)
      const applied = Object.values((await readEventQueue(store, "main")).issueEffects).map(({ effect }) => effect)
      if (mode !== "reuse-pending") {
        const attempts = readdirSync(join(workdir, "post-merge"))
          .filter((name) => name.endsWith(".json") && !previousAttempts.has(name))
          .map(
            (name) =>
              JSON.parse(readFileSync(join(workdir, "post-merge", name), "utf8")) as {
                status: string
                issueActions: Record<string, unknown>[]
              },
          )
        expect(attempts).toHaveLength(1)
        const legacy = attempts[0]!.issueActions.find((action) => action.mergedEvent === mergedEvent)
        expect(legacy).toMatchObject({
          branch: "task/first",
          mergedEvent,
          mergeSha,
          status: mode === "reuse-predeclaration" ? "skipped" : "failed",
        })
        expect(applied.some((effect) => effect.mergedEvent === mergedEvent)).toBe(false)
        const second = (await readBranchHistory(store, "main", "task/second")).history!
        expect(applied).toContainEqual(
          expect.objectContaining({
            mergedEvent: second.state.ending!.id,
            mergeSha: second.state.merge,
            issueKey: "issue-second",
            mergeCommitterTime: new Date(
              (await git(["show", "-s", "--format=%cI", second.state.merge!])).trim(),
            ).toISOString(),
          }),
        )
        expect(
          readFileSync(closeCalls, "utf8")
            .trim()
            .split("\n")
            .map((line) => line.split("\t")[0]),
        ).toEqual(["issue-second"])
        if (mode === "reuse-legacy") {
          expect(attempts[0]!.status).toBe("failed")
          expect(legacy).toMatchObject({ raw: "issue-first" })
          const listing = await readEventListing(
            git,
            config,
            repo,
            workdir,
            (await git(["rev-parse", "origin/main"])).trim(),
            store,
            { all: true },
          )
          expect(listing.all.find((row) => row.branch === "task/first")?.diagnostic).toContain(
            "no provable historical base",
          )
        }
        return
      }
      expect(applied).toContainEqual(
        expect.objectContaining({ mergedEvent, mergeSha, issueKey: "issue-first", semanticEnding: "completed" }),
      )
      expect(
        readFileSync(closeCalls, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("\t")[0]),
      ).toEqual(["issue-first", "issue-second"])
      return
    }
    if (mode === "concurrent") {
      await using first = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      await using second = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      const action = {
        ...context,
        target: (await git(["rev-parse", "origin/main"])).trim(),
        merged: ["task/first"],
        projectRoot: repo,
        queueBranch: "main",
      }
      first.nudge(action)
      second.nudge(action)
      await vi.waitFor(
        () => {
          expect(existsSync(closeCalls)).toBe(true)
          expect(readFileSync(closeCalls, "utf8").trim().split("\n")).toHaveLength(2)
        },
        { timeout: 10000 },
      )
      const calls = readFileSync(closeCalls, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
      expect(calls[0]).toEqual(calls[1])
      writeFileSync(closeRelease, "go")
      await Promise.all([first[Symbol.asyncDispose](), second[Symbol.asyncDispose]()])
      const effects = Object.values((await readEventQueue(store, "main")).issueEffects).map(({ effect }) => effect)
      expect(effects).toHaveLength(1)
      // The provider's replay id is per key; the merge's own record is keyed on the trailer value it carried (29630).
      const [effect] = effects
      expect(effect!.issueKey).toBe(calls[0]![0])
      expect(calls[0]![2]).toBe(issueProviderId(effect!.mergeSha, "close", "completed", effect!.issueKey))
      expect(effect!.providerId).toBe(trailerEffectId(effect!.mergeSha, "close", "completed", effect!.trailer!))
      expect(readFileSync(closeCalls, "utf8").trim().split("\n")).toHaveLength(2)
      expect(diagnostics.join(" ")).not.toContain("could not be recorded")
      return
    }
    if (mode === "append-conflict" || mode === "append-error" || mode === "append-lost-reply") {
      const publish = store.backend.publish
      if (publish === undefined) throw new Error("fixture lacks existing publish seam")
      let firstAppends = 0
      const fault =
        mode === "append-conflict"
          ? new Conflict("fixture CAS lost", { refs: [queueRef("main")] })
          : new Error("fixture permanent append failure")
      const faultStore = {
        ...store,
        backend: {
          ...store.backend,
          publish: async (...args: Parameters<typeof publish>) => {
            // Only the first provider action loses its publication; the second still records normally.
            if (
              args[1].some((update) => update.ref === queueRef("main")) &&
              readFileSync(closeCalls, "utf8").trim().split("\n").length === 1
            ) {
              firstAppends++
              if (mode === "append-lost-reply" && firstAppends === 1) {
                await publish(...args)
                throw new Error("fixture publish landed but response was lost")
              }
              if (mode === "append-error" || firstAppends === 1) throw fault
            }
            return publish(...args)
          },
        },
      }
      await using runner = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store: faultStore,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      runner.nudge({
        ...context,
        target: (await git(["rev-parse", "origin/main"])).trim(),
        merged: ["task/first", "task/second"],
        projectRoot: repo,
        queueBranch: "main",
      })
      await runner[Symbol.asyncDispose]()
      expect(firstAppends).toBe(mode === "append-conflict" ? 2 : 1)
      const { history } = await readBranchHistory(store, "main", "task/first")
      expect(
        Object.values((await readEventQueue(store, "main")).issueEffects).filter(
          ({ effect }) => effect.mergedEvent === history!.state.ending!.id,
        ),
      ).toHaveLength(mode === "append-error" ? 0 : 1)
      expect(readFileSync(closeCalls, "utf8").trim().split("\n")).toHaveLength(2)
      if (mode === "append-error") expect(diagnostics.join(" ")).toContain("fixture permanent append failure")
      return
    }
    if (mode === "close-stop") {
      const pid = Number(readFileSync(closeReady, "utf8"))
      expect(pid).toBeGreaterThan(0)
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
      expect(diagnostics.join(" ")).toContain("stopped: queue shutdown fixture")
      expect((await readEventQueue(store, "main")).issueEffects).toEqual({})
      for (const branch of ["task/first", "task/second"]) {
        const { history } = await readBranchHistory(store, "main", branch)
        expect(history!.events.flatMap((event) => trailer(event, "Issue-Effect") ?? [])).toEqual([])
        expect(history!.state.status).toBe("merged")
      }
      expect(existsSync(closeCalls)).toBe(false)
      const failedAction = readdirSync(join(workdir, "post-merge"))
        .filter((name) => name.endsWith(".json"))
        .flatMap(
          (name) =>
            (
              JSON.parse(readFileSync(join(workdir, "post-merge", name), "utf8")) as {
                issueActions: Array<{ branch: string; providerId: string; status: string }>
              }
            ).issueActions,
        )
        // The branch's own plan row also settles failed here (hh 41228); the provider-keyed row is the retry's record.
        .find((action) => action.branch === "task/first" && action.status === "failed" && action.providerId !== "")
      expect(failedAction).toBeDefined()
      expect(readPostMergeIssueDiagnostics(workdir)).toContainEqual(
        expect.objectContaining({
          branch: "task/first",
          providerId: failedAction!.providerId,
        }),
      )
      const deliveredTarget = (await git(["rev-parse", "origin/main"])).trim()
      const failedListing = await readEventListing(git, config, repo, workdir, deliveredTarget, store, { all: true })
      expect(failedListing.all.find((row) => row.branch === "task/first")?.diagnostic).toContain(
        "stopped: queue shutdown fixture",
      )
      const failedPath = readdirSync(join(workdir, "post-merge"))
        .filter((name) => name.endsWith(".json"))
        .map((name) => join(workdir, "post-merge", name))
        .find((path) =>
          (JSON.parse(readFileSync(path, "utf8")) as { issueActions: Array<{ providerId: string }> }).issueActions.some(
            (action) => action.providerId === failedAction!.providerId,
          ),
        )!
      const failedEvidence = JSON.parse(readFileSync(failedPath, "utf8")) as {
        issueActions: Array<{ diagnostic?: string }>
      }
      for (const action of failedEvidence.issueActions) {
        if (action.diagnostic !== undefined) action.diagnostic += "; updated after cache warm"
      }
      writeFileSync(failedPath, JSON.stringify(failedEvidence))
      const refreshedListing = await readEventListing(git, config, repo, workdir, deliveredTarget, store, { all: true })
      expect(refreshedListing.all.find((row) => row.branch === "task/first")?.diagnostic).toContain(
        "updated after cache warm",
      )
      const environments = join(workdir, "environments")
      mkdirSync(environments, { recursive: true })
      for (const branch of ["first", "second", "refs"]) {
        await git(["worktree", "add", "--quiet", join(environments, branch), `task/${branch}`])
      }
      writeFileSync(closeRelease, "go")
      const retryStop = new AbortController()
      expect(
        await coreQueueCommand(
          repo,
          {
            cwd: repo,
            stdout: () => {},
            stderr: (message) => diagnostics.push(message),
            localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
          },
          {
            command: "up",
            intervalSeconds: 0,
            stop: retryStop.signal,
            afterRound: async () => {
              await vi.waitFor(
                async () => {
                  for (const branch of ["task/first", "task/second"]) {
                    const { history } = await readBranchHistory(store, "main", branch)
                    expect(
                      Object.values((await readEventQueue(store, "main")).issueEffects).filter(
                        ({ effect }) => effect.mergedEvent === history!.state.ending!.id,
                      ),
                    ).toHaveLength(1)
                  }
                },
                { timeout: 10000 },
              )
              retryStop.abort()
            },
          },
          { workdir, json: true, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW, projectRoot: repo },
        ),
        diagnostics.join(" "),
      ).toBe(0)
      const calls = readFileSync(closeCalls, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
      expect(calls).toHaveLength(2)
      expect(calls.find(([key]) => key === "issue-first")?.[2]).toBe(failedAction!.providerId)
      const diagnosticsAfterRetry = readPostMergeIssueDiagnostics(workdir)
      for (const diagnostic of diagnosticsAfterRetry) {
        expect(diagnostic.providerId).toMatch(/^yrd-(submitted|merged)-/)
        expect(diagnostic.diagnostic).toContain("receipt is not declared")
      }
      const retriedListing = await readEventListing(git, config, repo, workdir, deliveredTarget, store, { all: true })
      expect(retriedListing.all.find((row) => row.branch === "task/first")?.diagnostic ?? "").not.toContain(
        "stopped: queue shutdown fixture",
      )
      const originalEvidence = readFileSync(failedPath, "utf8")
      try {
        for (const malformed of [null, { issueActions: "not an array" }, { issueActions: [{ status: "failed" }] }]) {
          writeFileSync(failedPath, JSON.stringify(malformed))
          expect(() => readPostMergeIssueDiagnostics(workdir)).toThrow(failedPath)
          const unread: string[] = []
          expect(
            await coreQueueCommand(
              repo,
              {
                cwd: repo,
                stdout: () => {},
                stderr: (message) => unread.push(message),
                localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
              },
              { command: "list" },
              { workdir, json: true, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW },
            ),
            unread.join(" "),
          ).toBe(0)
          expect(unread.join(" ")).toContain(failedPath)
        }
        // A corrupt derived attempt must not abort the standing read before another real merge.
        await queue("task/after-corrupt", "another delivery\n\nCloses: issue-after-corrupt")
        const unread: string[] = []
        expect(
          await coreQueueCommand(
            repo,
            {
              cwd: repo,
              stdout: () => {},
              stderr: (message) => unread.push(message),
              localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
            },
            { command: "merge", branch: "task/after-corrupt", submitter: "fixture" },
            { workdir, json: true, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW, projectRoot: repo },
          ),
          unread.join(" "),
        ).toBe(0)
        expect((await readStatus(store, "main", "task/after-corrupt")).status).toBe("merged")
        expect(
          Object.values((await readEventQueue(store, "main")).issueEffects).some(
            ({ effect }) => effect.issueKey === "issue-after-corrupt",
          ),
        ).toBe(true)
        expect(unread.join(" ")).toContain(failedPath)
      } finally {
        writeFileSync(failedPath, originalEvidence)
      }
      return
    }
    expect(merged).toContain("task/second")
    expect(merged).toContain("task/refs")
    expect((await readStatus(store, "main", "task/second")).status).toBe("merged")
    expect((await readStatus(store, "main", "task/refs")).status).toBe("merged")
    const attempts = readdirSync(join(workdir, "post-merge"))
      .filter((n) => n.endsWith(".json"))
      .map((n) => attemptAt(join(workdir, "post-merge", n)))
    expect(attempts.length).toBeGreaterThan(0)
    // A round that merged nothing settles as skipped, and a stop that ends a pass before its planned closes settles
    // interrupted (hh 41228); no attempt fails.
    expect(
      attempts.every(
        (attempt) => attempt.status === "succeeded" || attempt.status === "skipped" || attempt.status === "interrupted",
      ),
      JSON.stringify(attempts),
    ).toBe(true)
    expect(attempts.some((attempt) => attempt.status === "succeeded")).toBe(true)
    const calls = readFileSync(closeCalls, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("\t"))
    expect(calls.map(([key, reason]) => [key, reason]).sort()).toEqual(
      [
        [mode === "delivered-declaration" ? "delivered-issue-first" : "issue-first", "completed"],
        ...(mode === "observed-ff" || mode === "observed-after-target" ? [["issue-older", "completed"]] : []),
        ...(mode === "observed-stacked" ? [["issue-stacked", "completed"]] : []),
        ...(mode === "delivered-stacked"
          ? [
              ["issue-stack-a", "completed"],
              ["issue-stack-b", "completed"],
            ]
          : []),
        ...(mode === "observed-merge" ? [["issue-merge", "completed"]] : []),
        [mode === "delivered-declaration" ? "delivered-issue-second" : "issue-second", "completed"],
      ].sort(),
    )
    const effects = await Promise.all(
      ["task/first", "task/second", "task/refs"].map((branch) => readBranchHistory(store, "main", branch)),
    )
    const byBranch = new Map(
      ["task/first", "task/second", "task/refs"].map((branch, index) => [branch, effects[index]!.history!]),
    )
    const completed = Object.values((await readEventQueue(store, "main")).issueEffects)
    const durable = (branch: string) =>
      completed
        .filter(({ effect }) => effect.mergedEvent === byBranch.get(branch)!.state.ending!.id)
        .map(({ effect }) => effect)
    for (const [branch, key] of [
      ["task/first", "issue-first"],
      ["task/second", "issue-second"],
    ] as const) {
      const history = byBranch.get(branch)!
      const mergeSha = history.state.merge!
      const mergedEvent = history.state.ending!.id
      const committerTime = new Date((await git(["show", "-s", "--format=%cI", mergeSha])).trim()).toISOString()
      expect(durable(branch)).toContainEqual(
        expect.objectContaining({
          mergedEvent,
          mergeSha,
          mergeCommitterTime: committerTime,
          verb: "close",
          semanticEnding: "completed",
          issueKey: mode === "delivered-declaration" ? `delivered-${key}` : key,
        }),
      )
    }
    expect(durable("task/refs")).toEqual([])
    const migratedCalls = join(root, "migrated-close-calls")
    if (mode === "declaration-edit") {
      await git(["fetch", "--quiet", "origin", "main"])
      await git(["merge", "--quiet", "--ff-only", "origin/main"])
      writeFileSync(
        join(repo, "issues.yml"),
        JSON.stringify({
          resolve: ["sh", "-c", 'printf \'{"keys":["different-backend-key"]}\\n\''],
          close: [
            "sh",
            "-c",
            closeScript,
            "close",
            "<key>",
            "<reason>",
            "<id>",
            migratedCalls,
            closeReady,
            closeRelease,
          ],
        }),
      )
      await git(["add", "issues.yml"])
      await git(["commit", "--quiet", "-m", "change provider declaration after fulfilled closes"])
      await git(["push", "--quiet", "origin", "main"])
    }
    if (mode === "cold-replay") {
      const reading = await readBranchHistory(store, "main", "task/first")
      if (store.backend.publish === undefined || reading.history?.state.tip === undefined) {
        throw new Error("fixture lacks cold custody publisher")
      }
      await store.backend.publish(
        store.repo,
        [
          { ref: "refs/yrd-archive/main/task/first", expect: "0".repeat(40), oid: reading.history.state.tip },
          { ref: reading.ref, expect: reading.history.state.tip, oid: null },
        ],
        "origin",
      )
      await seed(["--git-dir", remote, "gc", "--prune=now"])
      await git(["gc", "--prune=now"])
      expect(
        Object.values((await readEventQueue(store, "main")).issueEffects).some(
          ({ effect }) => effect.mergedEvent === reading.history!.state.ending!.id,
        ),
      ).toBe(true)
    }
    // Startup catch-up over real registered worktrees replays unchanged merged history; it must not resend a fulfilled close.
    const environments = join(workdir, "environments")
    mkdirSync(environments, { recursive: true })
    await git(["worktree", "add", "--quiet", join(environments, "first"), "task/first"])
    await git(["worktree", "add", "--quiet", join(environments, "second"), "task/second"])
    await git(["worktree", "add", "--quiet", join(environments, "refs"), "task/refs"])
    const callCount = calls.length
    const replayStop = new AbortController()
    const replayAttemptStart = new Set(readdirSync(join(workdir, "post-merge")))
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: () => {},
          stderr: (s) => diagnostics.push(s),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: replayStop.signal,
          afterRound: async () => {
            await vi.waitFor(
              () => {
                const attempts = readdirSync(join(workdir, "post-merge"))
                  .filter((name) => name.endsWith(".json") && !replayAttemptStart.has(name))
                  .map(
                    (name) =>
                      JSON.parse(readFileSync(join(workdir, "post-merge", name), "utf8")) as {
                        endedAt?: string
                        merged: string[]
                        issueActions: Array<{ branch: string; status: string }>
                      },
                  )
                expect(attempts.length).toBeGreaterThan(0)
                expect(attempts.every((attempt) => attempt.endedAt !== undefined)).toBe(true)
                const acted = attempts.flatMap((attempt) => attempt.merged)
                expect(acted).toEqual(expect.arrayContaining(["task/first", "task/second", "task/refs"]))
                for (const branch of ["task/first", "task/second"]) {
                  expect(attempts.flatMap((attempt) => attempt.issueActions)).toContainEqual(
                    expect.objectContaining({ branch, status: "fulfilled" }),
                  )
                }
              },
              { timeout: 10000 },
            )
            replayStop.abort()
          },
        },
        { workdir, json: true, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
    replayStop.abort()
    expect(existsSync(migratedCalls), "a declaration edit must not migrate fulfilled closes to another backend").toBe(
      false,
    )
    await vi.waitFor(
      () => {
        const currentCalls = readFileSync(closeCalls, "utf8").trim().split("\n").filter(Boolean)
        expect(currentCalls).toHaveLength(callCount)
      },
      { timeout: 5000 },
    )
    if (mode === "blob-mismatch") {
      const reading = await readBranchHistory(store, "main", "task/first")
      const applied = Object.values((await readEventQueue(store, "main")).issueEffects).find(
        ({ effect }) => effect.mergedEvent === reading.history!.state.ending!.id,
      )!.effect
      const wrongBlob = (await git(["rev-parse", `${applied.mergeSha}:.yrd.yml`])).trim()
      expect(wrongBlob).not.toBe(applied.declaration.blob)
      // Preserve a historical branch fact as raw fixture data after retiring the public branch writer.
      const historical = await openEvents({ ...store, ref: reading.ref, writer: "yrd-run" })
      await historical.append(
        [
          changeInput("notified", {
            queueTip: (await readEventQueue(store, "main")).tip,
            at: new Date(),
            commit: applied.mergeSha,
            issueEffect: {
              kind: "issue-effect-v1",
              mergedEvent: applied.mergedEvent,
              mergeSha: applied.mergeSha,
              mergeCommitterTime: applied.mergeCommitterTime,
              verb: "comment",
              issueKey: applied.issueKey,
              providerId:
                "yrd1-" +
                createHash("sha256")
                  .update(JSON.stringify([applied.mergeSha, "comment", null, applied.issueKey]))
                  .digest("hex"),
              declaration: { path: "issues.yml", blob: wrongBlob },
            },
          }),
        ],
        { expect: reading.history!.state.tip! },
      )
      const resolutionsBefore = readFileSync(resolveCalls, "utf8")
      const closesBefore = readFileSync(closeCalls, "utf8")
      await using runner = createPostMerge({
        workdir,
        launchEvent: testLauncher,
        issueEventClock: NO_ATTEMPT_WINDOW,
        cwd: repo,
        git,
        store,
        cleanup: async () => {},
        report: (message) => diagnostics.push(message),
      })
      runner.nudge({
        ...context,
        target: applied.mergeSha,
        merged: ["task/first"],
        projectRoot: repo,
        queueBranch: "main",
      })
      await runner[Symbol.asyncDispose]()
      expect(diagnostics.join(" ")).toContain(
        `applied declaration blob ${wrongBlob} differs from pinned ${applied.declaration.blob}`,
      )
      expect(readFileSync(resolveCalls, "utf8")).toBe(resolutionsBefore)
      expect(readFileSync(closeCalls, "utf8")).toBe(closesBefore)
    }
  },
  60000,
)

/** Appends a provider call's five operands to its sixth, one line per call. */
const EVENT_WRITE = 'printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "$1" "$2" "$3" "$4" "$5" >> "$6"; '
/** `event` declared through a provider that logs each call to `calls`, then answers `reply`. */
/** These fixtures recover events seconds after writing them; the 60 s the service waits before asking is its own test. */
const NO_ATTEMPT_WINDOW = { budgetMs: 0 } as const

const eventDeclared = (calls: string, reply = "printf '{\"applied\":true}\\n'") => ({
  event: ["sh", "-c", EVENT_WRITE + reply, "event", "<raw>", "<kind>", "<source>", "<text>", "<id>", calls],
})

const recoverableEvents = (calls: string, status: "absent" | "applied" = "absent", reply?: string) => ({
  ...eventDeclared(calls, reply),
  receipt: [
    process.execPath,
    "-e",
    'const [status,key]=process.argv.slice(-2); const at=new Date().toISOString(); console.log(JSON.stringify({status,key,...(status === "applied" ? {at} : {asOf: at})}))',
    status,
    "<key>",
  ],
})

/**
 * hh #42881: `receipt-each` answers every line of <asks> applied and `receipt` answers one key applied; each call
 * appends a line to `<calls>.receipts` ("each <n>" or "receipt <key>"), so a test counts the provider children.
 */
const batchedReceipts = (calls: string) => ({
  ...recoverableEvents(calls, "applied"),
  receipt: [
    process.execPath,
    "-e",
    'const [file,key]=process.argv.slice(-2); require("fs").appendFileSync(file,"receipt "+key+"\\n"); console.log(JSON.stringify({status:"applied",key,at:new Date().toISOString()}))',
    `${calls}.receipts`,
    "<key>",
  ],
  "receipt-each": [
    process.execPath,
    "-e",
    'const [file,asks]=process.argv.slice(-2); const keys=asks.split("\\n").filter(l=>l.trim()!=="").map(l=>l.trim().split(/\\s+/)[0]); require("fs").appendFileSync(file,"each "+keys.length+"\\n"); const at=new Date().toISOString(); console.log(JSON.stringify({entries:keys.map(key=>({status:"applied",key,at}))}))',
    `${calls}.receipts`,
    "<asks>",
  ],
})

function recordStoppedEventWriter(workdir: string, opId: string): void {
  const writer = tryAcquireFlock(join(workdir, "logs", "issue-events", `${opId}.lock`))
  if (writer === null) throw new Error(`fixture writer ${opId} is already held`)
  writer.release()
}

/**
 * A queue on a bare remote whose issues.yml is `issues(calls)` and whose .yrd.yml is `declaration`; every provider
 * call lands in `calls`.
 */
const eventQueue = async (
  issues: (calls: string) => Record<string, unknown>,
  declaration: Record<string, unknown> = {},
) => {
  const root = world(),
    remote = join(root, "remote.git"),
    repo = join(root, "author"),
    workdir = join(root, "queue"),
    calls = join(root, "event-calls.tsv")
  mkdirSync(workdir)
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, repo])
  const git = gitIn(repo)
  await git(["config", "user.email", "provider@yrd.test"])
  await git(["config", "user.name", "fixture"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(repo, ".yrd.yml"), JSON.stringify(declaration))
  writeFileSync(join(repo, "issues.yml"), JSON.stringify(issues(calls)))
  await git(["add", ".yrd.yml", "issues.yml"])
  await git(["commit", "--quiet", "-m", "queue"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim(),
    config = await readConfig(git, target, { remote: "origin", branch: "main" })
  if (config === undefined) throw Error("fixture queue lost config")
  const store = createEventStore(repo, "origin", git.selection)
  await createEventQueue(store, "main", target, config, new Date())
  return { root, remote, repo, workdir, calls, seed, git, store }
}

/** Submits `branch` at one new commit on the remote's main, naming `issue` when given. */
const submitChange = async (
  queue: Readonly<{ repo: string; git: ReturnType<typeof gitIn> }>,
  branch: string,
  issue: string | undefined,
  label: string,
  submitterProvenance?: IssueEventLaunchInput["submitter"],
): Promise<void> => {
  await queue.git(["fetch", "--quiet", "origin"])
  await queue.git(["checkout", "--quiet", "-B", branch, "origin/main"])
  writeFileSync(join(queue.repo, label + ".txt"), label)
  await queue.git(["add", "."])
  await queue.git(["commit", "--quiet", "-m", label])
  await submit(queue.git, "origin", {
    branch,
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
    ...(issue === undefined ? {} : { issue }),
    ...(submitterProvenance === undefined ? {} : { submitterProvenance }),
  })
  await queue.git(["checkout", "--quiet", "main"])
}

/** The id a merged branch's issue event is written under: its merge sha and its chain's merged event (hh #41167). */
const mergedIdOf = async (store: Parameters<typeof readBranchHistory>[0], branch: string): Promise<string> => {
  const history = (await readBranchHistory(store, "main", branch)).history
  const event = history?.events.findLast(({ type }) => type === "merged")?.id
  const merge = history?.state.merge
  if (event === undefined || merge === undefined) throw new Error(`fixture has no merged event for ${branch}`)
  return mergedIssueEventId(merge, event)
}

/**
 * The launcher every round in this file gets (hh #38766): production launches a detached CLI child, and a unit test
 * injects this so the round's decision is proven without spawning one. The child's own argv has its own test.
 */
const testLauncher: (input: IssueEventLaunchInput) => IssueEventLaunch = (input) => ({
  launched: true,
  log: `${String(input.workdir)}/logs/issue-events/${input.opId}.log`,
  exited: Promise.resolve(0),
})

/**
 * @failure Startup misses retained issue events when the author environment is absent or a branch name is reused.
 * @level l2
 * @consumer Yrd queue service recovering issue events after downtime
 */
/**
 * @failure Two branches settled as merged at ONE sha (a head main already held settles at main's tip) wrote their
 * issue events under one id, `yrd-merged-<sha>`: the provider refused the second as another request's id, and its
 * fallback too, so the issue never heard the second branch merged (Hightea #41085, 2026-12-06).
 * @level l2 @consumer the issue a merged branch names
 * Every other test here merges each branch at its own sha.
 */
it("writes each branch's merged issue event under its own id when two settle at one merge sha", async () => {
  const fixture = await eventQueue((calls) => recoverableEvents(calls))
  const { repo, workdir, store, git } = fixture
  const io = { cwd: repo, stdout: () => {}, stderr: () => {}, localBranchProtections: null }
  const launched: IssueEventLaunchInput[] = []
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: (input: IssueEventLaunchInput) => {
      launched.push(input)
      return testLauncher(input)
    },
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  await submitChange(fixture, "task/first", "issue-shared", "first")
  // A second branch at the very same head: once the first lands, main already holds it.
  await git(["branch", "task/again", "task/first"])
  await git(["push", "--quiet", "origin", "task/again"])
  await submit(git, "origin", {
    branch: "task/again",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
    issue: "issue-shared",
  })
  expect(
    await coreQueueCommand(repo, io, { command: "merge", branch: "task/first", submitter: "fixture" }, options),
  ).toBe(0)
  expect(
    await coreQueueCommand(repo, io, { command: "merge", branch: "task/again", submitter: "fixture" }, options),
  ).toBe(0)
  const first = await readStatus(store, "main", "task/first")
  const again = await readStatus(store, "main", "task/again")
  expect(first.status).toBe("merged")
  expect(again.status).toBe("merged")
  expect(again.merge).toBe(first.merge)
  const merged = launched.filter(({ kind }) => kind === "merged")
  expect(merged.map(({ text }) => text).sort()).toEqual([
    `task/again merged at ${first.merge}`,
    `task/first merged at ${first.merge}`,
  ])
  // One id per event: the provider keys its replay record on it and refuses a second request under the same one.
  expect(new Set(merged.map(({ opId }) => opId)).size).toBe(2)
  for (const event of merged) expect(event.opId).toMatch(new RegExp(`^yrd-merged-${first.merge}-[0-9a-f]{12}$`, "u"))
})

// hh 41249: the last mode gives one pass a 1 ms budget for receipt reads, so each pass asks one event and holds the
// rest as "recovery budget spent"; later passes, none of them the startup pass, continue until every event is settled.
// hh #42881: the batched mode declares `receipt-each` under the same 1 ms budget; one child answers every event in the
// first pass, and none is held behind the budget. The modes without it keep the per-event reads.
it.each(["absent", "applied", "refused", "active writer", "applied, one read a pass", "applied, batched"] as const)(
  "recovers original submitted and merged issue events from retired and reopened branches (%s)",
  async (mode) => {
    const batched = mode === "applied, batched"
    const onePerPass = mode === "applied, one read a pass"
    const tight = onePerPass || batched
    const fixture = await eventQueue((calls) =>
      batched
        ? batchedReceipts(calls)
        : recoverableEvents(
            calls,
            mode === "applied" || onePerPass ? "applied" : "absent",
            mode === "refused" ? 'printf "fixture event provider refused\\n" >&2; exit 17' : undefined,
          ),
    )
    const { repo, workdir, store, git } = fixture
    const diagnostics: string[] = []
    const io = {
      cwd: repo,
      stdout: () => {},
      stderr: (message: string) => diagnostics.push(message),
      localBranchProtections: null,
    }
    const options = {
      workdir,
      json: true as const,
      projectRoot: repo,
      launchEvent: testLauncher,
      issueEventClock: tight ? { ...NO_ATTEMPT_WINDOW, passBudgetMs: 1 } : NO_ATTEMPT_WINDOW,
    }
    const submitter = { name: "fixture", source: "explicit", launchIdentity: "fixture-author" } as const
    const expected: Array<Pick<IssueEventLaunchInput, "kind" | "opId" | "issue"> & Partial<IssueEventLaunchInput>> = []
    const publish = store.backend.publish
    if (publish === undefined) throw new Error("fixture cannot transfer event history to cold custody")

    for (const { branch, label, archive } of [
      { branch: "task/retired", label: "retired", archive: true },
      { branch: "task/reopened", label: "original", archive: true },
      { branch: "task/reopened", label: "reopened", archive: false },
    ]) {
      const issue = `issue-${label}`
      await submitChange(fixture, branch, issue, label, submitter)
      const head = (await git(["rev-parse", branch])).trim()
      expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, options)).toBe(0)
      const { merge } = await readStatus(store, "main", branch)
      if (merge === undefined) throw new Error(`fixture did not land ${label}`)
      const mergedId = await mergedIdOf(store, branch)
      recordStoppedEventWriter(workdir, `yrd-submitted-${head}`)
      recordStoppedEventWriter(workdir, mergedId)
      expected.push(
        { kind: "submitted", opId: `yrd-submitted-${head}`, issue, text: `${branch} submitted at ${head}`, submitter },
        { kind: "merged", opId: mergedId, issue },
      )
      if (archive) {
        const reading = await readBranchHistory(store, "main", branch)
        const tip = reading.history?.state.tip
        if (tip === undefined) throw new Error(`fixture has no history for ${label}`)
        const cold = `refs/yrd-archive/main/${branch}`
        await publish(
          store.repo,
          [
            { ref: cold, expect: "0".repeat(40), oid: tip },
            { ref: reading.ref, expect: tip, oid: null },
          ],
          "origin",
        )
        expect((await readBranchHistory(store, "main", branch)).ref).toBe(cold)
      }
    }

    const reopened = await readBranchHistory(store, "main", "task/reopened")
    expect(reopened.history?.events.filter(({ type }) => type === "opened")).toHaveLength(2)
    expect(existsSync(join(workdir, "environments"))).toBe(false)
    const first = expected[0]
    if (first === undefined) throw new Error("fixture has no retained submissions")
    using active =
      mode === "active writer" ? tryAcquireFlock(join(workdir, "logs", "issue-events", `${first.opId}.lock`)) : null
    if (mode === "active writer" && active === null) throw new Error(`fixture could not hold ${first.opId}`)
    const launches =
      mode === "applied" || tight ? [] : expected.filter((event) => active === null || event.opId !== first.opId)
    const recoveryRowsBefore = batched ? eventActionsIn(workdir).filter(({ recovery }) => recovery === true).length : 0
    const diagnosticRowsBefore = batched ? readPostMergeIssueDiagnostics(workdir).length : 0
    const replay: IssueEventLaunchInput[] = []
    const stop = new AbortController()
    expect(
      await coreQueueCommand(
        repo,
        io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            try {
              expect(outcome.merged).toEqual([])
              await vi.waitFor(
                () => {
                  const actions = eventActionsIn(workdir).filter(({ recovery }) => recovery === true)
                  const settled = tight ? actions.filter(({ status }) => status === "fulfilled") : actions
                  expect(settled).toHaveLength(expected.length)
                },
                { timeout: onePerPass ? 45000 : 15000 },
              )
            } finally {
              stop.abort()
            }
          },
        },
        {
          ...options,
          launchEvent: (input, writer) => {
            replay.push(input)
            if (mode === "refused") return launchIssueEvent({ ...input, self: [process.execPath, YRD_ENTRY] }, writer)
            return testLauncher(input)
          },
        },
      ),
      diagnostics.join("\n"),
    ).toBe(0)
    expect(replay).toHaveLength(launches.length)
    expect(replay).toEqual(expect.arrayContaining(launches.map((event) => expect.objectContaining(event))))
    const held = readPostMergeIssueDiagnostics(workdir)
    if (batched) {
      const actions = eventActionsIn(workdir).filter(({ recovery }) => recovery === true)
      // Collection temporarily answers held. Only the real receipt answers may leave recovery or diagnostic rows.
      expect(actions).toHaveLength(recoveryRowsBefore + expected.length)
      expect(diagnosticRowsBefore).toBe(0)
      expect(held).toHaveLength(diagnosticRowsBefore)
      expect(
        diagnostics.filter((message) => message.includes("collected for the pass's batched receipt read")),
      ).toEqual([])
      expect(
        actions
          .filter(({ status }) => status === "fulfilled")
          .map(({ providerId }) => providerId)
          .sort(),
      ).toEqual(expected.map(({ opId }) => opId).sort())
      expect(actions.filter(({ diagnostic }) => String(diagnostic).startsWith("recovery budget spent: "))).toEqual([])
      // One child for all six events, and no per-event read.
      expect(readFileSync(`${fixture.calls}.receipts`, "utf8").trim().split("\n")).toEqual([`each ${expected.length}`])
    } else if (onePerPass) {
      const actions = eventActionsIn(workdir).filter(({ recovery }) => recovery === true)
      // Every event was confirmed exactly once across the passes: a settled event is never asked again.
      expect(
        actions
          .filter(({ status }) => status === "fulfilled")
          .map(({ providerId }) => providerId)
          .sort(),
      ).toEqual(expected.map(({ opId }) => opId).sort())
      // Six events, one read a pass: the passes held 5, 4, 3, 2 and 1 behind the budget.
      const spent = actions.filter(({ diagnostic }) => String(diagnostic).startsWith("recovery budget spent: "))
      expect(spent).toHaveLength(15)
      expect(heldIssueEvents(spent)?.causes).toEqual([
        {
          cause: "recovery budget spent; the next pass continues",
          count: 15,
          cure: expect.stringContaining("the next pass continues oldest first"),
        },
      ])
    } else if (mode === "active writer") {
      expect(held).toEqual([
        expect.objectContaining({
          providerId: first.opId,
          diagnostic: expect.stringContaining("a writer still holds"),
        }),
      ])
    } else if (mode === "refused") {
      expect(held.map(({ providerId }) => providerId).sort()).toEqual(expected.map(({ opId }) => opId).sort())
      for (const event of expected) {
        const log = join(workdir, "logs", "issue-events", `${event.opId}.log`)
        expect(held.find(({ providerId }) => providerId === event.opId)?.diagnostic).toContain(log)
        const evidence = readFileSync(log, "utf8")
        expect(evidence).toContain("fixture event provider refused")
        if (event.kind === "merged") expect(evidence).toContain("could not write the maintenance fallback event")
      }
      const config = await readConfig(git, reopened.history!.state.merge!, { remote: "origin", branch: "main" })
      if (config === undefined) throw new Error("fixture lost queue configuration")
      const listing = await readEventListing(git, config, repo, workdir, reopened.history!.state.merge!, store, {
        all: true,
      })
      for (const event of expected) {
        expect(listing.all.some(({ diagnostic }) => diagnostic?.includes(event.opId))).toBe(true)
      }
    } else {
      expect(held).toEqual([])
    }
  },
  60000,
)

function issueRefusalLog(
  kind: "merged" | "submitted",
  issue: string,
  opId: string,
  pin: string,
  reason: string,
): string {
  return [
    `# yrd issues event ${kind} ${issue} ${opId} launched 2026-12-14T09:47:54.229Z`,
    `yrd issues: event bound 180000 ms (Yrd's default; ${pin}:issues.yml declares no event-timeout-ms)`,
    JSON.stringify({
      kmOutcome: 1,
      verb: "event add",
      ref: issue,
      operationId: opId,
      status: "refused",
      refusal: { kind: "refused", reason, retryable: false },
    }),
    "",
  ].join("\n")
}

/** @failure hh 45477: KM's two-line permanent refusal left both startup issue events held. */
it("ends both retained issue events when KM appends a directory diagnostic to the refusal", async () => {
  const fixture = await eventQueue((calls) => recoverableEvents(calls))
  const { repo, workdir, store, git } = fixture
  const branch = "task/refused"
  const issue = "hh-km/45159"
  const reason =
    "State rail target not found: hh-km/45159\nDirectory hh-km not found for number 45159; nearest candidate: none"
  const io = { cwd: repo, stdout: () => {}, stderr: () => {}, localBranchProtections: null }
  const options = { workdir, json: true as const, projectRoot: repo, issueEventClock: NO_ATTEMPT_WINDOW }
  const openingBase = (await git(["rev-parse", "origin/main"])).trim()
  await submitChange(fixture, branch, issue, "refused")
  const head = (await git(["rev-parse", branch])).trim()
  expect(
    await coreQueueCommand(
      repo,
      io,
      { command: "merge", branch, submitter: "fixture" },
      {
        ...options,
        launchEvent: testLauncher,
      },
    ),
  ).toBe(0)
  const operationIds = [`yrd-submitted-${head}`, await mergedIdOf(store, branch)]
  const target = (await git(["rev-parse", "origin/main"])).trim()
  const pins = [openingBase, target]
  const writeRefusalLogs = (outputDir: string, declaredAt: readonly string[]) => {
    for (const [index, operationId] of operationIds.entries()) {
      const kind = index === 0 ? "submitted" : "merged"
      writeFileSync(
        join(outputDir, "logs", "issue-events", `${operationId}.log`),
        issueRefusalLog(kind, issue, operationId, `${store.repo}@${declaredAt[index]}`, reason),
      )
    }
  }
  for (const operationId of operationIds) recordStoppedEventWriter(workdir, operationId)
  writeRefusalLogs(workdir, pins)

  const stop = new AbortController()
  const recoveryRows = () => eventActionsIn(workdir).filter(({ recovery }) => recovery === true)
  const initialDispatch: string[] = []
  expect(
    await coreQueueCommand(
      repo,
      io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async () => {
          try {
            await vi.waitFor(() => expect(recoveryRows()).toHaveLength(operationIds.length), { timeout: 15000 })
          } finally {
            stop.abort()
          }
        },
      },
      {
        ...options,
        launchEvent: (input) => {
          initialDispatch.push(input.opId)
          return testLauncher(input)
        },
      },
    ),
  ).toBe(0)
  expect(initialDispatch).toEqual([])
  expect(recoveryRows()).toMatchObject(
    operationIds.map((providerId, index) => ({
      providerId,
      status: "ended",
      outcome: "refused",
      refusal: {
        reason,
        declarationCommit: pins[index],
        log: join(workdir, "logs", "issue-events", `${providerId}.log`),
      },
    })),
  )
  const postMerge = join(workdir, "post-merge")
  const refusalFile = readdirSync(postMerge).find(
    (name) =>
      name.endsWith(".json") && readFileSync(join(postMerge, name), "utf8").includes("Directory hh-km not found"),
  )
  if (refusalFile === undefined) throw new Error("fixture did not retain the refusal attempt")
  const note = join(postMerge, refusalFile)
  const show = async (outputDir: string) => {
    let stdout = ""
    expect(
      await coreQueueCommand(
        repo,
        {
          ...io,
          stdout: (line) => {
            stdout += line
          },
        },
        { command: "show", branch },
        { ...options, workdir: outputDir },
      ),
    ).toBe(0)
    const shown = JSON.parse(stdout) as { published: { changes: Array<{ diagnostic?: string }> } }
    return shown.published.changes.map((row) => row.diagnostic).join("\n")
  }
  const diagnostic = await show(workdir)
  expect(diagnostic).toContain(`refusal note ${note}`)
  for (const providerId of operationIds) expect(diagnostic).toContain(providerId)
  for (const pin of pins) expect(diagnostic).toContain(`Declaration ${pin}`)
  expect(diagnostic).toContain(reason)

  const resumed: string[] = []
  const restart = async (outputDir: string) => {
    await using runner = createPostMerge({
      workdir: outputDir,
      git,
      store,
      cwd: repo,
      cleanup: async () => {},
      report: () => {},
      issueEventClock: NO_ATTEMPT_WINDOW,
      launchEvent: (input) => {
        resumed.push(input.opId)
        const declaration = input.declaration
        if (declaration === undefined) throw new Error("fixture launch lost its original declaration")
        const log = join(outputDir, "logs", "issue-events", `${input.opId}.log`)
        appendFileSync(
          log,
          issueRefusalLog(
            input.kind,
            input.issue,
            input.opId,
            `${declaration.repository}@${declaration.commit}`,
            reason,
          ),
        )
        return { launched: true, log, exited: Promise.resolve(1) }
      },
    })
    runner.recover()
    runner.nudge({
      code: "code-oid",
      config: "config-oid",
      repo,
      queue: "main",
      target,
      base: target,
      merged: [],
      queueBranch: "main",
      remote: "origin",
      projectRoot: repo,
      startupEvents: { target, observedAt: Date.now() },
    })
    await runner[Symbol.asyncDispose]()
  }
  await restart(workdir)
  expect(resumed).toEqual([])
  expect(await show(workdir)).toContain(`refusal note ${note}`)

  // Seed another disposable queue directory with a refusal made under a different declaration.
  const changed = join(fixture.root, "queue-changed-declaration")
  mkdirSync(join(changed, "post-merge"), { recursive: true })
  mkdirSync(join(changed, "logs", "issue-events"), { recursive: true })
  for (const operationId of operationIds) recordStoppedEventWriter(changed, operationId)
  const differentPin = head
  const attempt = JSON.parse(readFileSync(note, "utf8")) as {
    issueActions: Array<{ refusal?: { declarationCommit: string } }>
  }
  for (const row of attempt.issueActions) if (row.refusal !== undefined) row.refusal.declarationCommit = differentPin
  const priorNote = join(changed, "post-merge", refusalFile)
  const priorEvidence = JSON.stringify(attempt) + "\n"
  writeFileSync(priorNote, priorEvidence)
  writeRefusalLogs(changed, [differentPin, differentPin])
  await restart(changed)
  expect(resumed).toEqual(operationIds)
  expect(readFileSync(priorNote, "utf8")).toBe(priorEvidence)
  const changedRows = eventActionsIn(changed).filter(({ recovery }) => recovery === true)
  expect(changedRows).toHaveLength(4)
  for (const [index, providerId] of operationIds.entries()) {
    expect(changedRows).toContainEqual(
      expect.objectContaining({
        providerId,
        status: "ended",
        outcome: "refused",
        refusal: expect.objectContaining({ reason, declarationCommit: pins[index] }),
      }),
    )
  }
  const updatedNotes = readdirSync(join(changed, "post-merge")).filter((file) => file.endsWith(".json"))
  expect(updatedNotes).toHaveLength(2)
  const newNote = updatedNotes.find((file) => file !== refusalFile)
  if (newNote === undefined) throw new Error("the new declaration has no separate refusal note")
  const changedDiagnostic = await show(changed)
  expect(changedDiagnostic).toContain(`refusal note ${priorNote}`)
  expect(changedDiagnostic).toContain(`refusal note ${join(changed, "post-merge", newNote)}`)
}, 30000)

/**
 * @failure hh 41164 (@cto 34d0eb41): a submitted note whose opening recorded a prose Issue — "@chief f82bb483
 *   state-offhost-copy App token 2026-12-09" — is refused by the provider at every pass although the authored head
 *   itself says `Refs: 41017`, so the note never lands and the detached exit reads as an unowned fault.
 * @level l2 @consumer the issue a submitted branch's note names
 */
const authoredNoteFixture = async (
  trailers: string,
  refusedRaw: (prose: string) => string,
  ending: { status: string; outcome?: string },
  refusedAuthored?: string,
) => {
  const PROSE = "@chief f82bb483 state-offhost-copy App token 2026-12-09"
  const fixture = await eventQueue((calls) => recoverableEvents(calls, "absent"))
  const { repo, workdir, store, git } = fixture
  const branch = "task/note"
  const said: string[] = []
  const io = { cwd: repo, stdout: () => {}, stderr: (line: string) => said.push(line), localBranchProtections: null }
  const options = { workdir, json: true as const, projectRoot: repo, issueEventClock: NO_ATTEMPT_WINDOW }
  await submitChange(fixture, branch, "issue-note", "note")
  await git(["push", "--quiet", "origin", branch])
  expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, options)).toBe(0)
  // The historical opening this reader exists for: the opening recorded prose while the head the opening names kept
  // its own trailers. Current submit refuses that pair, so the record is written the way it was written then.
  await git(["checkout", "--quiet", "--detach", "main"])
  writeFileSync(join(repo, "authored.txt"), "authored")
  await git(["add", "authored.txt"])
  await git(["commit", "--quiet", "-m", `authored\n\n${trailers}`])
  const authoredHead = (await git(["rev-parse", "HEAD"])).trim()
  await git(["push", "--quiet", "origin", `HEAD:refs/heads/note-authored`])
  await git(["checkout", "--quiet", "main"])
  const queueTip = (await git(["rev-parse", "main"])).trim()
  const changesTip = (await readBranchHistory(store, "main", branch)).history?.state.tip
  if (changesTip === undefined) throw new Error(`fixture has no changes tip for ${branch}`)
  await (
    await openEvents({ ...store, ref: changesRef("main", branch) })
  ).append(
    [
      changeInput("opened", {
        queueTip,
        at: new Date(),
        commit: authoredHead,
        by: "fixture",
        base: queueTip,
        issue: PROSE,
      }),
    ],
    { expect: changesTip },
  )
  recordStoppedEventWriter(workdir, `yrd-submitted-${authoredHead}`)
  const launched: string[] = []
  const stop = new AbortController()
  const expectedId = `yrd-submitted-${authoredHead}`
  await coreQueueCommand(
    repo,
    io,
    {
      command: "up",
      intervalSeconds: 0,
      stop: stop.signal,
      afterRound: async () => {
        try {
          await vi.waitFor(
            () => {
              const actions = eventActionsIn(workdir).filter(
                ({ recovery, providerId }) => recovery === true && providerId === expectedId,
              )
              // hh 44544: the ending this test proves, and only it — a widened set lets the old code satisfy the wait.
              expect(
                actions.some(({ status, outcome }) =>
                  refusedAuthored !== undefined
                    ? status === "failed" || status === "ended"
                    : status === ending.status && (ending.outcome === undefined || outcome === ending.outcome),
                ),
              ).toBe(true)
            },
            { timeout: 20000 },
          )
        } finally {
          stop.abort()
        }
      },
    },
    {
      ...options,
      launchEvent: (input) => {
        launched.push(input.issue)
        const log = join(input.workdir, "logs", "issue-events", `${input.opId}.log`)
        if (input.issue === PROSE || input.issue === refusedAuthored) {
          const declaration = input.declaration
          if (declaration === undefined) throw new Error("the submitted retry has no provider declaration")
          appendFileSync(
            log,
            issueRefusalLog(
              "submitted",
              input.issue,
              input.opId,
              `${declaration.repository}@${declaration.commit}`,
              `State rail target not found: ${input.issue === PROSE ? refusedRaw(PROSE) : input.issue}`,
            ),
          )
          return { launched: true, log, exited: Promise.resolve(1) }
        }
        return testLauncher(input)
      },
    },
  )
  return { PROSE, launched, said, expectedId, fixture, queueTip, workdir }
}

it("retries a submitted note whose opening target answers to nothing, using the authored head's one Refs:", async () => {
  const { PROSE, launched, said, expectedId, workdir } = await authoredNoteFixture("Refs: 41017", (prose) => prose, {
    status: "fulfilled",
  })
  expect(launched.filter((issue) => issue !== "issue-note")).toEqual([PROSE, "41017"])
  const actions = eventActionsIn(workdir).filter(
    ({ recovery, providerId }) => recovery === true && providerId === expectedId,
  )
  expect(actions).toEqual([expect.objectContaining({ providerId: expectedId, status: "fulfilled" })])
  expect(said.join("\n")).toContain('the authored head\'s Refs: "41017" was tried')
}, 60000)

it("does not retry a submitted note when the authored head names more than one Refs: target", async () => {
  const { PROSE, launched, expectedId, workdir } = await authoredNoteFixture(
    "Refs: 41017\nRefs: 41018",
    (prose) => prose,
    { status: "ended", outcome: "refused" },
  )
  expect(launched.filter((issue) => issue !== "issue-note")).toEqual([PROSE])
  const actions = eventActionsIn(workdir).filter(
    ({ recovery, providerId }) => recovery === true && providerId === expectedId,
  )
  expect(actions).toEqual([expect.objectContaining({ providerId: expectedId, status: "ended" })])
}, 60000)

it("ends a submitted note when both its opening and its authored Refs target are permanently refused", async () => {
  const { PROSE, launched, expectedId, fixture, queueTip, workdir } = await authoredNoteFixture(
    "Refs: 41017",
    (prose) => prose,
    { status: "ended", outcome: "refused" },
    "41017",
  )
  expect(launched.filter((issue) => issue !== "issue-note")).toEqual([PROSE, "41017"])
  expect(
    eventActionsIn(workdir).filter(({ recovery, providerId }) => recovery === true && providerId === expectedId),
  ).toMatchObject([
    {
      status: "ended",
      outcome: "refused",
      refusal: {
        reason: "State rail target not found: 41017",
        declarationCommit: queueTip,
      },
    },
  ])
  const { repo, store, git } = fixture
  const resumed: string[] = []
  await using runner = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    cleanup: async () => {},
    report: () => {},
    issueEventClock: NO_ATTEMPT_WINDOW,
    launchEvent: (input) => {
      resumed.push(input.opId)
      return testLauncher(input)
    },
  })
  runner.recover()
  runner.nudge({
    code: "code-oid",
    config: "config-oid",
    repo,
    queue: "main",
    target: queueTip,
    base: queueTip,
    merged: [],
    queueBranch: "main",
    remote: "origin",
    projectRoot: repo,
    startupEvents: { target: queueTip, observedAt: Date.now() },
  })
  await runner[Symbol.asyncDispose]()
  expect(resumed).not.toContain(expectedId)
}, 30000)

it("does not retry a submitted note when the refusal names another reference", async () => {
  const { PROSE, launched, expectedId, workdir } = await authoredNoteFixture("Refs: 41017", () => "someone-else", {
    status: "failed",
  })
  expect(launched.filter((issue) => issue !== "issue-note")).toEqual([PROSE])
  const actions = eventActionsIn(workdir).filter(
    ({ recovery, providerId }) => recovery === true && providerId === expectedId,
  )
  expect(actions).toEqual([expect.objectContaining({ providerId: expectedId, status: "failed" })])
}, 60000)

// hh 42459: on the Hightea queue every receipt read timed out, so each pass asked 2 events, held ~816 as "recovery
// budget spent" and queued the next pass at once: a pass every 2.5-3.5 min, 13,607 records. A pass that settled nothing
// waits for the next live round instead of starting another; recovery stays open, so that round still carries it.
it("a recovery pass that settles nothing waits for the next round instead of starting another", async () => {
  const fixture = await eventQueue((calls) => ({ ...eventDeclared(calls), receipt: ["sh", "-c", "exit 9"] }))
  const { repo, workdir, store, git } = fixture
  const diagnostics: string[] = []
  const io = {
    cwd: repo,
    stdout: () => {},
    stderr: (message: string) => diagnostics.push(message),
    localBranchProtections: null,
  }
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: { ...NO_ATTEMPT_WINDOW, passBudgetMs: 1 },
  }
  const submitter = { name: "fixture", source: "explicit", launchIdentity: "fixture-author" } as const
  for (const label of ["one", "two"]) {
    const branch = `task/${label}`
    await submitChange(fixture, branch, `issue-${label}`, label, submitter)
    const head = (await git(["rev-parse", branch])).trim()
    expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, options)).toBe(0)
    recordStoppedEventWriter(workdir, `yrd-submitted-${head}`)
    recordStoppedEventWriter(workdir, await mergedIdOf(store, branch))
  }
  const records = (): number => readdirSync(join(workdir, "post-merge")).filter((name) => name.endsWith(".json")).length
  const before = records()
  let settled = 0
  let quiet = 0
  const stop = new AbortController()
  expect(
    await coreQueueCommand(
      repo,
      io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async () => {
          try {
            // Startup asks once or twice; a looping service then writes pass after pass, ~5 a second here.
            await new Promise((resolve) => setTimeout(resolve, 1000))
            settled = records() - before
            await new Promise((resolve) => setTimeout(resolve, 2000))
            quiet = records() - before - settled
          } finally {
            stop.abort()
          }
        },
      },
      options,
    ),
    diagnostics.join("\n"),
  ).toBe(0)
  expect(settled).toBeGreaterThan(0)
  expect(quiet).toBe(0)
  const recovery = eventActionsIn(workdir).filter(({ recovery }) => recovery === true)
  expect(recovery.filter(({ status }) => status === "fulfilled")).toEqual([])
  expect(recovery.some(({ diagnostic }) => String(diagnostic).startsWith("recovery budget spent: "))).toBe(true)
}, 60000)

/**
 * @failure `yrd drop` of a branch that was never submitted writes its own opening, naming the issue but with no
 *   provider `Base:`; startup recovery held it as "opening did not retain the provider's target pin", a cause the
 *   held table cannot name, so yrd-hightea read unhealthy after @design/builder3's five Dec 6 drops (hh 41999).
 * @level l2 @consumer the queue service health document's heldIssueEvents fact
 */
it("owes no issue event for the opening yrd drop writes for a never-submitted branch (hh 41999)", async () => {
  const fixture = await eventQueue(recoverableEvents)
  const { repo, workdir, store, git } = fixture
  const diagnostics: string[] = []
  const io = {
    cwd: repo,
    stdout: () => {},
    stderr: (message: string) => diagnostics.push(message),
    localBranchProtections: null,
  }
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  await git(["fetch", "--quiet", "origin"])
  await git(["checkout", "--quiet", "-B", "task/unsubmitted", "origin/main"])
  writeFileSync(join(repo, "draft.txt"), "draft")
  await git(["add", "draft.txt"])
  await git(["commit", "--quiet", "-m", "draft"])
  await git(["push", "--quiet", "origin", "task/unsubmitted"])
  await git(["checkout", "--quiet", "main"])
  const head = (await git(["rev-parse", "task/unsubmitted"])).trim()
  // Drop names the issue, and writes the branch's first chain itself: an opened with no provider Base, then its drop.
  await drop(store, { queue: "main", branch: "task/unsubmitted", by: "fixture", issue: "issue-never-submitted" })
  const history = (await readBranchHistory(store, "main", "task/unsubmitted")).history
  if (history === undefined) throw new Error("fixture lost the dropped branch's chain")
  const [opened, dropped] = history.events
  expect(opened?.type).toBe("opened")
  expect(opened === undefined ? undefined : trailer(opened, "Issue")).toBe("issue-never-submitted")
  expect(opened === undefined ? undefined : trailer(opened, "Base")).toBeUndefined()
  expect(dropped?.type).toBe("cancelled")
  expect(dropped === undefined ? undefined : trailer(dropped, "Reason")).toBe("dropped")
  expect(dropped === undefined ? undefined : trailer(dropped, "Commit")).toBe(head)

  const stop = new AbortController()
  expect(
    await coreQueueCommand(
      repo,
      io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async () => {
          try {
            expect(eventActionsIn(workdir)).toEqual([])
            expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
          } finally {
            stop.abort()
          }
        },
      },
      options,
    ),
    diagnostics.join("\n"),
  ).toBe(0)
})

/** @failure Startup replay floods the issue writer, or waiting for one replay prevents a new merge. @level l2 @consumer Yrd queue service */
it("waits for each startup issue event while a live merge goes through", async () => {
  const fixture = await eventQueue(recoverableEvents)
  const { repo, workdir, git, store } = fixture
  const diagnostics: string[] = []
  const io = {
    cwd: repo,
    stdout: () => {},
    stderr: (message: string) => diagnostics.push(message),
    localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
  }
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  const startupCommits = new Map<string, string>()
  const environments = join(workdir, "environments")
  mkdirSync(environments, { recursive: true })
  const startupNames = ["first", "second"]
  for (const name of startupNames) {
    const branch = `task/replay-${name}`
    await submitChange(fixture, branch, `issue-${name}`, name)
    expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, options)).toBe(0)
    const { merge } = await readStatus(store, "main", branch)
    if (merge === undefined) throw new Error(`Fixture did not land ${branch}`)
    const mergedId = await mergedIdOf(store, branch)
    recordStoppedEventWriter(workdir, mergedId)
    startupCommits.set(mergedId, merge)
  }
  for (const name of startupNames) {
    await git(["worktree", "add", "--quiet", join(environments, name), `task/replay-${name}`])
  }
  const liveBranch = "task/live"
  await submitChange(fixture, liveBranch, "issue-live", "live")
  const stop = new AbortController()
  const firstExit = Promise.withResolvers<number>()
  const replay: Array<Pick<IssueEventLaunchInput, "opId" | "declaration">> = []
  const ordinary: string[] = []
  expect(
    await coreQueueCommand(
      repo,
      io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async (outcome) => {
          try {
            await vi.waitFor(() => expect(replay.length).toBeGreaterThan(0), { timeout: 10000 })
            expect(outcome.merged).toContain(liveBranch)
            const live = await readStatus(store, "main", liveBranch)
            expect(live.status).toBe("merged")
            expect(replay).toHaveLength(1)
            firstExit.resolve(0)
            await vi.waitFor(
              () => {
                expect(replay.map(({ opId }) => opId)).toHaveLength(2)
                expect(ordinary.some((id) => id.startsWith(`yrd-merged-${String(live.merge)}-`))).toBe(true)
              },
              { timeout: 10000 },
            )
          } finally {
            firstExit.resolve(0)
            stop.abort()
          }
        },
      },
      {
        ...options,
        launchEvent: (input) => {
          if (!startupCommits.has(input.opId)) {
            ordinary.push(input.opId)
            return testLauncher(input)
          }
          replay.push({ opId: input.opId, declaration: input.declaration })
          const launched = testLauncher(input)
          return launched.launched && replay.length === 1 ? { ...launched, exited: firstExit.promise } : launched
        },
      },
    ),
    diagnostics.join("\n"),
  ).toBe(0)
  expect(new Map(replay.map(({ opId, declaration }) => [opId, declaration?.commit]))).toEqual(startupCommits)
}, 60000)

/** @failure A restarted queue can dispatch the same replay while its prior writer is still in flight. @level l2 @consumer Yrd queue service */
it("keeps a startup issue writer in custody through stop and restart", async () => {
  // Only the merged event's stopped writer is under test. The submitted event has no recorded lock, and a certified
  // absence without one is redelivered under a fresh lock (hh 41167), so its receipt answers applied here.
  const fixture = await eventQueue((calls) => ({
    ...recoverableEvents(calls),
    receipt: [
      process.execPath,
      "-e",
      'const key=process.argv.at(-1); const at=new Date().toISOString(); console.log(JSON.stringify(key.startsWith("yrd-submitted-")?{status:"applied",key,at}:{status:"absent",key,asOf:at}))',
      "<key>",
    ],
  }))
  const { repo, workdir, git, store } = fixture
  const diagnostics: string[] = []
  const io = {
    cwd: repo,
    stdout: () => {},
    stderr: (message: string) => diagnostics.push(message),
    localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
  }
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  const branch = "task/replay-stopped"
  await submitChange(fixture, branch, "issue-stopped", "stopped")
  expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, options)).toBe(0)
  const { merge } = await readStatus(store, "main", branch)
  if (merge === undefined) throw new Error(`Fixture did not land ${branch}`)
  const mergedId = await mergedIdOf(store, branch)
  recordStoppedEventWriter(workdir, mergedId)
  const environments = join(workdir, "environments")
  mkdirSync(environments, { recursive: true })
  await git(["worktree", "add", "--quiet", join(environments, "stopped"), branch])

  const stop = new AbortController()
  const restartedStop = new AbortController()
  const firstWriter = Promise.withResolvers<number>()
  const firstStarted = Promise.withResolvers<void>()
  const firstRoundStopped = Promise.withResolvers<void>()
  const replayed: Array<{ id: string; previousWriterAlive: boolean }> = []
  let previousWriterAlive = true
  const run = coreQueueCommand(
    repo,
    io,
    {
      command: "up",
      intervalSeconds: 0,
      stop: stop.signal,
      afterRound: async () => {
        await firstStarted.promise
        stop.abort()
        firstRoundStopped.resolve()
      },
    },
    {
      ...options,
      launchEvent: (input) => {
        const launched = testLauncher(input)
        firstStarted.resolve()
        return launched.launched ? { ...launched, exited: firstWriter.promise } : launched
      },
    },
  )
  const restart = run.then(() =>
    coreQueueCommand(
      repo,
      io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: restartedStop.signal,
        afterRound: async () => {
          try {
            await vi.waitFor(() => expect(replayed).toHaveLength(1), { timeout: 10000 })
          } finally {
            restartedStop.abort()
          }
        },
      },
      {
        ...options,
        launchEvent: (input) => {
          replayed.push({ id: input.opId, previousWriterAlive })
          return testLauncher(input)
        },
      },
    ),
  )
  try {
    await firstRoundStopped.promise
    const early = await Promise.race([run.then(() => true), Bun.sleep(500).then(() => false)])
    if (early) await restart
  } finally {
    previousWriterAlive = false
    firstWriter.resolve(0)
  }
  expect(await run, diagnostics.join("\n")).toBe(0)
  expect(await restart, diagnostics.join("\n")).toBe(0)
  expect(replayed).toEqual([{ id: mergedId, previousWriterAlive: false }])
}, 60000)

/** @failure A stale identity loses a close on restart, or replay makes a second close or merged event. @level l2 @consumer Yrd post-merge handoff to a live issues provider */
it.each(["pending", "applied", "orphaned", "neighbor"] as const)(
  "retries a stale merge close when a fresh queue runner starts (%s)",
  async (ending) => {
    const provider = join(import.meta.dirname, "support", "fake-issues-provider.ts")
    const fixture = world()
    const live = join(fixture, "live-provider")
    const failureText = join(fixture, "stale-refusal.txt")
    const ordinaryRetry = join(fixture, "ordinary-retry")
    // The shape km's Tent resolver actually prints (2026-11-29): the shared HOST_IDENTITY_STALE code is absent and the
    // failing check sits inside a sentence longer than the diagnostic bound, so the classification must not depend on
    // the provider having printed the code (#39358).
    const refusal =
      "error: state-mutation-direct-unavailable operation=close; " +
      "the containing project requires its state server; km: REFUSED — preauthored managed bead state refuses a contradicted caller identity; " +
      "caller=(contradicted) (identity token contradicted (instance-is-live): yrd launch retired-launch generation 0 is not the live instance; " +
      "service launch proof: service-no-instance: no session or run of yrd is retired-launch@0); rule=AGENTS.md; " +
      "retry the operation while the service or timer run is active so its identity token names the live instance; no changes made"
    writeFileSync(failureText, refusal + "\n")
    const { repo, workdir, calls, git, store } = await eventQueue((providerCalls) => ({
      ...eventDeclared(join(fixture, "event-calls")),
      resolve: [process.execPath, provider, "resolve", "<raw>", ...(ending === "neighbor" ? ["issue-ordinary"] : [])],
      close: [
        "sh",
        "-c",
        'if test "$1" = issue-ordinary; then if test -f "$4"; then printf "%s\\n" "$3" >> "$7"; fi; ' +
          'printf "%s\\n" "error: ordinary provider refusal" >&2; exit 1; fi; ' +
          'if ! test -f "$4"; then cat "$6" >&2; exit 1; fi; ' +
          'if test -f "$5"; then test "$(cat "$5")" = "$(printf "%s\\t%s\\t%s" "$1" "$2" "$3")" || exit 2; ' +
          'printf \'{"noChange":true}\\n\'; else printf "%s\\t%s\\t%s\\n" "$1" "$2" "$3" >> "$5"; ' +
          "printf '{\"applied\":true}\\n'; fi",
        "close",
        "<key>",
        "<reason>",
        "<id>",
        live,
        providerCalls,
        failureText,
        ordinaryRetry,
      ],
    }))
    const branch = "task/stale-close"
    await git(["checkout", "--quiet", "-b", branch, "origin/main"])
    writeFileSync(join(repo, "stale-close.txt"), "land this change")
    await git(["add", "stale-close.txt"])
    await git(["commit", "--quiet", "-m", "land stale close fixture\n\nCloses: issue-stale"])
    await submit(git, "origin", {
      branch,
      issue: "issue-stale",
      submitter: "fixture",
      target: { remote: "origin", branch: "main" },
    })
    await git(["checkout", "--quiet", "main"])
    const reports: string[] = []
    const io = {
      cwd: repo,
      stdout: () => {},
      stderr: (message: string) => reports.push(message),
      localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
    }
    const events: string[] = []
    const options = {
      workdir,
      json: true,
      projectRoot: repo,
      launchEvent: (input: IssueEventLaunchInput) => {
        events.push(input.kind)
        return testLauncher(input)
      },
      issueEventClock: NO_ATTEMPT_WINDOW,
    }
    expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, options)).toBe(0)
    const merged = await readStatus(store, "main", branch)
    expect(merged.status).toBe("merged")
    if (merged.merge === undefined) throw new Error("fixture has no merge commit")
    const id = issueProviderId(merged.merge, "close", "completed", "issue-stale")
    const closeRecord = `issue-stale\tcompleted\t${id}\n`
    expect(events).toEqual(["merged"])
    const originalFailures = readPostMergeIssueDiagnostics(workdir)
    expect(originalFailures).toContainEqual(
      expect.objectContaining({ branch, diagnostic: expect.stringContaining("HOST_IDENTITY_STALE") }),
    )
    expect(Object.values((await readEventQueue(store, "main")).issueEffects)).toHaveLength(0)
    expect(existsSync(calls)).toBe(false)

    // A provider may commit the ending while Yrd loses the acknowledgement.
    if (ending === "applied") writeFileSync(calls, closeRecord)
    writeFileSync(live, "replacement provider is live")
    const directory = join(workdir, "post-merge")
    const badEvent = "a".repeat(40)
    const badBranch = "task/invalid branch"
    if (ending === "orphaned") {
      const failed = originalFailures.find((row) => row.branch === branch)
      if (failed === undefined) throw new Error("fixture has no stale close")
      writeFileSync(
        join(directory, "orphaned-attempts.json"),
        JSON.stringify({
          status: "failed",
          issueActions: [
            { ...failed, status: "failed", mergedEvent: badEvent },
            { ...failed, status: "failed", branch: badBranch, mergedEvent: badEvent },
          ],
        }),
      )
    }
    const retiredAttempts = new Set(readdirSync(directory))
    const stop = new AbortController()
    try {
      expect(
        await coreQueueCommand(
          repo,
          io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async () => {
              await vi.waitFor(
                () => {
                  const current = readdirSync(directory).filter(
                    (name) => name.endsWith(".json") && !retiredAttempts.has(name),
                  )
                  // hh 41244: the round no longer delivers merged notices inline, so it ends while another retry's
                  // provider calls can still be running. A stop then aborts them, and an aborted call is recorded as a
                  // failure to retry by design (hh 41096). Stop only once every attempt has settled.
                  expect(
                    current.length > 0 &&
                      current.every((name) => attemptAt(join(directory, name)).status !== "running"),
                  ).toBe(true)
                },
                { timeout: 10000 },
              )
              stop.abort()
            },
          },
          options,
        ),
        reports.join(""),
      ).toBe(0)
    } finally {
      stop.abort()
    }
    // hh 41733 (@cto dd2fe3c7): every failed close is carried on its own failure, so the neighbor's ordinary refusal is
    // retried at the restart too (it refuses again and stays owed, below); before, only the stale close was carried.
    expect(existsSync(ordinaryRetry), "the neighbor's failed close is retried on its own failure").toBe(
      ending === "neighbor",
    )
    const effects = Object.values((await readEventQueue(store, "main")).issueEffects).map(({ effect }) => effect)
    expect(effects.filter(({ trailer }) => trailer === undefined)).toEqual([
      expect.objectContaining({ issueKey: "issue-stale", semanticEnding: "completed", providerId: id }),
    ])
    expect(effects.filter(({ trailer }) => trailer !== undefined)).toHaveLength(ending === "neighbor" ? 0 : 1)
    expect(readFileSync(calls, "utf8")).toBe(closeRecord)
    const diagnosticsAfterRestart = readPostMergeIssueDiagnostics(workdir)
    const receiptsHeld = diagnosticsAfterRestart.filter(({ providerId }) =>
      /^yrd-(submitted|merged)-/u.test(providerId),
    )
    expect(receiptsHeld).toContainEqual(
      expect.objectContaining({
        branch,
        providerId: await mergedIdOf(store, branch),
        diagnostic: expect.stringContaining("receipt is not declared"),
      }),
    )
    // hh 41164: the held events are counted by cause on ONE line, and the health document carries the count.
    const said = reports.join("")
    const heldLines = said.split("\n").filter((line) => line.includes("issue-event recovery:"))
    expect(heldLines, said).toHaveLength(1)
    expect(heldLines[0]).toMatch(
      /issue-event recovery: \d+ event\(s\) held, neither confirmed nor replayed: \d+ because the issues provider declares no receipt verb \(cure: hh 41167: /u,
    )
    expect(said).not.toMatch(/not recorded: [^\n]*receipt is not declared/u)
    // hh 41193: the start-time declaration read names the missing receipt ONCE, as a holds-only gap that keeps health.
    const missingLines = said.split("\n").filter((line) => line.includes("verb(s) Yrd calls are not declared:"))
    expect(missingLines, said).toHaveLength(1)
    expect(missingLines[0]).toContain("receipt in ")
    expect(missingLines[0]).toContain("holds events only")
    expect(missingLines[0]).not.toContain("event in ")
    const health = JSON.parse(readFileSync(join(workdir, "service-health.json"), "utf8")) as {
      state: string
      facts: {
        heldIssueEvents?: { count: number; causes: Array<{ cause: string; count: number; cure?: string }> }
        missingIssueVerbs?: {
          causes: Array<{ verb: string; repository: string; cure?: string; losesEvents: boolean }>
        }
      }
    }
    expect(health.state).toBe("healthy")
    expect(health.facts.missingIssueVerbs?.causes).toEqual([
      expect.objectContaining({ verb: "receipt", cure: expect.stringContaining("41167"), losesEvents: false }),
    ])
    expect(health.facts.heldIssueEvents?.count, JSON.stringify(health)).toBeGreaterThan(0)
    expect(health.facts.heldIssueEvents?.causes).toEqual([
      expect.objectContaining({
        cause: "the issues provider declares no receipt verb",
        cure: expect.stringContaining("41167"),
      }),
    ])
    const remaining = diagnosticsAfterRestart.filter((diagnostic) => !receiptsHeld.includes(diagnostic))
    if (ending === "orphaned") {
      expect(remaining.map(({ branch, mergedEvent }) => [branch, mergedEvent])).toEqual([
        [branch, badEvent],
        [badBranch, badEvent],
      ])
      const journal = join(workdir, "logs", "post-merge")
      const recorded = readdirSync(journal)
        .filter((name) => name.endsWith(".jsonl"))
        .flatMap((name) => readFileSync(join(journal, name), "utf8").trim().split("\n"))
        .map((line) => JSON.parse(line) as { branch?: string; reason?: string; kind: string; scope?: string })
      for (const invalid of [branch, badBranch]) {
        expect(recorded).toContainEqual(
          expect.objectContaining({
            kind: "warning",
            scope: "post-merge",
            branch: invalid,
            reason: expect.stringContaining(badEvent),
          }),
        )
        expect(reports.join("")).toContain(`${JSON.stringify(invalid)} merged event ${JSON.stringify(badEvent)}`)
      }
    } else if (ending === "neighbor") {
      expect(remaining).toEqual([
        expect.objectContaining({
          branch,
          providerId: issueProviderId(merged.merge, "close", "completed", "issue-ordinary"),
          diagnostic: expect.stringContaining("ordinary provider refusal"),
        }),
      ])
    } else {
      expect(remaining).toEqual([])
    }
    expect(events).toEqual(["merged"])
  },
  60000,
)

/**
 * @failure A provider call the queue's own stop aborted mid-flight leaves the merge's close owed, and the next
 *   service's startup catch-up does not retry it: the issue stays open while the author was told the trailer closed
 *   it (hh #41096 — its resolve was aborted at 2026-12-06T09:32:05Z and no second attempt existed 8 h later).
 * @level l2
 * @consumer Yrd post-merge recovery after a queue reload (41156)
 */
it("retries a merge close that the queue's own stop aborted, when the next runner starts", async () => {
  const fixtureRoot = world()
  const started = join(fixtureRoot, "resolve-started")
  const live = join(fixtureRoot, "live-provider")
  const { repo, workdir, calls, git, store } = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(fixtureRoot, "event-calls")),
    // 41096's shape: resolve is in flight when the queue stops, so the provider call is aborted, never answered.
    resolve: [
      "sh",
      "-c",
      'if test -f "$2"; then printf \'{"keys":["issue-aborted"]}\\n\'; exit 0; fi; touch "$1"; sleep 30',
      "resolve",
      started,
      live,
    ],
    close: [
      "sh",
      "-c",
      'printf "%s\\t%s\\n" "$1" "$3" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
    ],
  }))
  const branch = "task/aborted-close"
  await git(["checkout", "--quiet", "-b", branch, "origin/main"])
  writeFileSync(join(repo, "aborted-close.txt"), "land this change")
  await git(["add", "aborted-close.txt"])
  await git(["commit", "--quiet", "-m", "land aborted close fixture\n\nCloses: issue-aborted"])
  await submit(git, "origin", {
    branch,
    issue: "issue-aborted",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])
  const diagnostics: string[] = []
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  const directory = join(workdir, "post-merge")

  const firstStop = new AbortController()
  try {
    expect(
      await coreQueueCommand(
        repo,
        fixtureIo(repo, diagnostics),
        {
          command: "up",
          intervalSeconds: 0,
          stop: firstStop.signal,
          afterRound: async () => {
            await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 15000 })
            firstStop.abort()
          },
        },
        options,
      ),
      diagnostics.join(""),
    ).toBe(0)
  } finally {
    firstStop.abort()
  }
  expect(readPostMergeIssueDiagnostics(workdir)).toContainEqual(
    expect.objectContaining({ branch, diagnostic: expect.stringContaining("AbortError") }),
  )
  expect(existsSync(calls), "the aborted resolve never reached a close").toBe(false)

  // The next service start: the provider is live, and only a startup catch-up can still own the owed close.
  writeFileSync(live, "replacement provider is live")
  const retiredAttempts = new Set(readdirSync(directory))
  const secondStop = new AbortController()
  try {
    await coreQueueCommand(
      repo,
      fixtureIo(repo, diagnostics),
      {
        command: "up",
        intervalSeconds: 0,
        stop: secondStop.signal,
        afterRound: async () => {
          await vi.waitFor(
            () => {
              const current = readdirSync(directory).filter(
                (name) => name.endsWith(".json") && !retiredAttempts.has(name),
              )
              expect(current.some((name) => attemptAt(join(directory, name)).status !== "running")).toBe(true)
            },
            { timeout: 15000 },
          )
          secondStop.abort()
        },
      },
      options,
    )
  } finally {
    secondStop.abort()
  }
  expect(readFileSync(calls, "utf8"), "the startup catch-up reran the owed close").toContain("issue-aborted")
  const effects = Object.values((await readEventQueue(store, "main")).issueEffects).map(({ effect }) => effect)
  expect(effects.filter(({ trailer }) => trailer !== undefined)).toHaveLength(1)
}, 60000)

/**
 * @failure A close that failed for a reason other than the queue's own stop (a provider refusal, km down) was dropped
 *   by recover(): its attempt count lived only in the process, so a restart before the third attempt left the issue
 *   open and told nobody (hh 41733, @cto dd2fe3c7).
 * @level l2 @consumer Yrd post-merge recovery after a queue restart @testonly none
 */
it("retries a merge close that failed outright, when the next runner starts", async () => {
  const fixtureRoot = world()
  const live = join(fixtureRoot, "live-provider")
  const { repo, workdir, calls, git, store } = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(fixtureRoot, "event-calls")),
    resolve: ["sh", "-c", 'printf \'{"keys":["issue-refused"]}\\n\'', "resolve", "<raw>"],
    // Before the restart the provider refuses the close outright: no abort, a plain failure.
    close: [
      "sh",
      "-c",
      'if ! test -f "$5"; then echo "km daemon is not running" >&2; exit 1; fi; printf "%s\\t%s\\n" "$1" "$3" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
      live,
    ],
  }))
  const branch = "task/refused-close"
  await git(["checkout", "--quiet", "-b", branch, "origin/main"])
  writeFileSync(join(repo, "refused-close.txt"), "land this change")
  await git(["add", "refused-close.txt"])
  await git(["commit", "--quiet", "-m", "land refused close fixture\n\nCloses: issue-refused"])
  await submit(git, "origin", {
    branch,
    issue: "issue-refused",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])
  const diagnostics: string[] = []
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  const directory = join(workdir, "post-merge")
  const settledAttempt = (retired: ReadonlySet<string>) => () => {
    const current = readdirSync(directory).filter((name) => name.endsWith(".json") && !retired.has(name))
    expect(current.some((name) => attemptAt(join(directory, name)).status !== "running")).toBe(true)
  }

  const firstStop = new AbortController()
  try {
    await coreQueueCommand(
      repo,
      fixtureIo(repo, diagnostics),
      {
        command: "up",
        intervalSeconds: 0,
        stop: firstStop.signal,
        afterRound: async () => {
          await vi.waitFor(
            () =>
              expect(readPostMergeIssueDiagnostics(workdir)).toContainEqual(
                expect.objectContaining({ branch, diagnostic: expect.stringContaining("km daemon is not running") }),
              ),
            { timeout: 15000 },
          )
          firstStop.abort()
        },
      },
      options,
    )
  } finally {
    firstStop.abort()
  }
  expect(existsSync(calls), "the refused close closed nothing").toBe(false)

  // The next service start: the provider is live again, and only startup recovery can still own the failed close.
  writeFileSync(live, "provider is live")
  const retired = new Set(readdirSync(directory))
  const secondStop = new AbortController()
  try {
    await coreQueueCommand(
      repo,
      fixtureIo(repo, diagnostics),
      {
        command: "up",
        intervalSeconds: 0,
        stop: secondStop.signal,
        afterRound: async () => {
          await vi.waitFor(settledAttempt(retired), { timeout: 15000 })
          secondStop.abort()
        },
      },
      options,
    )
  } finally {
    secondStop.abort()
  }
  expect(readFileSync(calls, "utf8"), "the startup catch-up reran the failed close").toContain("issue-refused")
  const effects = Object.values((await readEventQueue(store, "main")).issueEffects).map(({ effect }) => effect)
  expect(effects.filter(({ trailer }) => trailer !== undefined)).toHaveLength(1)
}, 60000)

/**
 * km's refusal while hab holds km-daemon desired-stopped, verbatim from Yrd's production record
 * post-merge/2026-12-08T05-41-06.827Z-1c0d446f (the provider's stderr after "exit 1: "), so the held-close test is
 * pinned to the text km really prints (@dev/4 45228ffc).
 */
const KM_WRITER_STOPPED =
  'error: /hh/pm: state-writer-stopped: /hh/pm/.km/km.sock; desired stopped by "@dev/luna3", reason="<not stated>", verb="hab down", at=2026-12-08T05:41:… routed request: docs/runbooks/state-authority.md § Restart km-daemon.; state-writer-not-ready: /hh/pm/.km/km.sock; waited 782ms; nothing was written'

/**
 * One merged closing trailer whose close the fixture provider answers by `close` (argv: key, reason, id, calls file,
 * mode file). The mode file says how each start's close ends: `fail` exits 1 with a provider error, `hang` waits for
 * the queue's stop to abort it, and no file closes. Each start runs one service until its close ended, then stops it.
 */
const closeAcrossStarts = async (issue: string, declared: Record<string, unknown> = {}) => {
  const fixtureRoot = world()
  const mode = join(fixtureRoot, "close-mode")
  const started = join(fixtureRoot, "close-started")
  const queue = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(fixtureRoot, "event-calls")),
    resolve: ["sh", "-c", `printf '{"keys":["${issue}"]}\\n'`, "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      [
        'if test "$1" = refused; then echo "no such issue" >&2; exit 1; fi',
        'touch "$6"',
        'case "$(cat "$5" 2>/dev/null)" in',
        '  fail) echo "km daemon is not running" >&2; exit 1 ;;',
        // km's own refusal while hab holds km-daemon desired-stopped (tools/km-cli-host.ts, #37333 waste @chief 5d2aebbb).
        `  stopped) printf '%s\\n' '${KM_WRITER_STOPPED}' >&2; exit 1 ;;`,
        "  hang) sleep 30; exit 1 ;;",
        "esac",
        'printf "%s\\t%s\\n" "$1" "$3" >> "$4"; printf \'{"applied":true}\\n\'',
      ].join("\n"),
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
      mode,
      started,
    ],
    ...declared,
  }))
  const { repo, workdir, git } = queue
  const branch = `task/${issue}`
  await git(["checkout", "--quiet", "-b", branch, "origin/main"])
  writeFileSync(join(repo, `${issue}.txt`), "land this change")
  await git(["add", `${issue}.txt`])
  await git(["commit", "--quiet", "-m", `land ${issue}\n\nCloses: ${issue}`])
  await submit(git, "origin", { branch, issue, submitter: "fixture", target: { remote: "origin", branch: "main" } })
  await git(["checkout", "--quiet", "main"])
  const diagnostics: string[] = []
  const directory = join(workdir, "post-merge")
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  /** Attempts this start ended for the branch: the attempt's own status, never a row inside a running one. */
  const closeRecords = (retired: ReadonlySet<string>) =>
    readdirSync(directory).filter((name) => {
      if (!name.endsWith(".json") || retired.has(name)) return false
      const attempt = attemptAt(join(directory, name)) as Attempt & { merged?: string[] }
      return attempt.status !== "running" && (attempt.merged ?? []).includes(branch)
    })
  const abandonedRecords = () => readdirSync(directory).filter((name) => name.endsWith(".abandoned"))
  const start = async (how: "fail" | "hang" | "close" | "stopped", until?: () => void): Promise<void> => {
    if (how === "close") rmSync(mode, { force: true })
    else writeFileSync(mode, how)
    rmSync(started, { force: true })
    const retired = new Set(existsSync(directory) ? readdirSync(directory) : [])
    const stop = new AbortController()
    try {
      await coreQueueCommand(
        repo,
        fixtureIo(repo, diagnostics),
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async () => {
            if (how === "hang") {
              // The queue's own stop aborts the close mid-flight, as a landing promotion's restart does.
              await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 15000 })
              if (until !== undefined) await vi.waitFor(until, { timeout: 15000 })
            } else {
              await vi.waitFor(until ?? (() => expect(closeRecords(retired).length).toBeGreaterThan(0)), {
                timeout: 15000,
              })
            }
            stop.abort()
          },
        },
        options,
      )
    } finally {
      stop.abort()
    }
  }
  return { ...queue, branch, diagnostics, start, abandonedRecords }
}

/**
 * @failure A close that kept failing across restarts never reached the abandoned notice: each start began its count
 *   at zero, so a landing promotion's restart before the third attempt reset it and nobody was told (hh 41733).
 * @level l2 @consumer Yrd post-merge-abandoned notice @testonly none
 */
it("a close that fails on three starts is given up on by name, and no later start carries it", async () => {
  const fixture = await closeAcrossStarts("issue-three-starts")
  await fixture.start("fail")
  await fixture.start("fail")
  expect(fixture.abandonedRecords(), "two failures are not yet the limit").toEqual([])
  // Its count came back from the records: the third failure, in a third service, is the limit.
  await fixture.start("fail", () => expect(fixture.abandonedRecords()).toHaveLength(1))
  expect(fixture.diagnostics.join("")).toContain(`${fixture.branch} failed 3 attempts and is no longer carried`)
  expect(existsSync(fixture.calls), "no start closed the issue").toBe(false)
}, 120000)

/**
 * @failure Yrd paged "gave up closing" for dev #44456 at 18:02 and again at 18:18 although its submitter had closed it
 *   by hand at 18:08 (hh 44543): the give-up never asked whether the issue still owed a close. An issue the provider
 *   already shows closed is said once on stderr as already closed, and nobody is paged.
 * @level l2 @consumer Yrd post-merge-abandoned notice @testonly none
 */
it("a close given up on for an issue already closed pages nobody and says already closed", async () => {
  const fixture = await closeAcrossStarts("issue-closed-by-hand", {
    view: ["sh", "-c", `printf '{"key":"%s","status":"closed"}\\n' "$1"`, "view", "<key>"],
  })
  await fixture.start("fail")
  await fixture.start("fail")
  const told = () => expect(fixture.diagnostics.join("")).toMatch(/is already closed|was given up on/u)
  await fixture.start("fail", told)
  const said = fixture.diagnostics.join("")
  expect(said).toContain(`${fixture.branch} failed 3 attempts and is no longer carried`)
  expect(said).toContain("issue issue-closed-by-hand is already closed")
  expect(said, "the give-up is handed to no notify entry").not.toContain("was given up on")
}, 120000)

/**
 * @failure A close carried after a failure was told to nobody who reads health: the open callback could stop being
 *   called after a restart and line health would read healthy while the issue stayed open (hh 41733, @cto 99888326).
 * @level l2 @consumer Yrd line health (facts.openCloses) @testonly none
 */
it("line health states a carried close after a failure and after a restart, and drops it once the close lands", async () => {
  const fixture = await closeAcrossStarts("issue-shown-open")
  const openCloses = () =>
    (
      JSON.parse(readFileSync(join(fixture.workdir, "service-health.json"), "utf8")) as {
        facts: { openCloses?: { count: number; closes: Array<{ branch: string; error: string }> } }
      }
    ).facts.openCloses
  const shownOpen = () =>
    expect(openCloses()).toEqual({
      count: 1,
      closes: [
        expect.objectContaining({ branch: fixture.branch, error: expect.stringContaining("km daemon is not running") }),
      ],
    })
  // The service that saw the close fail states it.
  await fixture.start("fail", shownOpen)
  // A new service holds nothing in memory: only the records recover() reads can state it while its retry runs.
  await fixture.start("hang", shownOpen)
  // The close lands: the fact leaves health.
  await fixture.start("close", () => {
    expect(readFileSync(fixture.calls, "utf8")).toContain("issue-shown-open")
    expect(openCloses()).toBeUndefined()
  })
}, 120000)

/**
 * @failure While hab held km-daemon desired-stopped on purpose, every queue restart spent a close attempt against the
 *   stopped writer, gave the close up after three, and paged @dev/fixer "gave up closing" again: the same three issues
 *   four times in one night, 12 balls (@chief 5d2aebbb, 2026-12-07). A close km refuses as state-writer-stopped is held,
 *   not failed: it spends no attempt, stays carried (line health names it once, by its own code), and closes when km
 *   answers again.
 * @level l2 @consumer Yrd post-merge-abandoned notice and line health @testonly none
 */
it("a close km refuses as state-writer-stopped spends no attempt across restarts and lands once km is back", async () => {
  const fixture = await closeAcrossStarts("issue-writer-stopped")
  for (let n = 0; n < 3; n += 1) await fixture.start("stopped")
  // Three refusals were the limit before: a held close is still carried, so a fourth start retries it.
  expect(fixture.abandonedRecords(), "a held close is never given up on").toEqual([])
  await fixture.start("stopped")
  expect(fixture.abandonedRecords()).toEqual([])
  expect(fixture.diagnostics.join("")).not.toContain("no longer carried")
  const openCloses = (
    JSON.parse(readFileSync(join(fixture.workdir, "service-health.json"), "utf8")) as {
      facts: { openCloses?: { count: number; closes: Array<{ branch: string; error: string }> } }
    }
  ).facts.openCloses
  // Line health still names the held close (its error is capped at 300 characters, which this fixture's long shell
  // command fills before km's message).
  expect(openCloses?.closes).toEqual([expect.objectContaining({ branch: fixture.branch })])
  await fixture.start("close", () => expect(readFileSync(fixture.calls, "utf8")).toContain("issue-writer-stopped"))
  expect(fixture.abandonedRecords()).toEqual([])
}, 240000)

/**
 * @failure Counting a close the queue's own stop aborted would give up on a close that never failed, since Yrd restarts
 *   on every landing promotion (@cto dd2fe3c7).
 * @level l2 @consumer Yrd post-merge recovery after a queue stop @testonly none
 */
it("three closes the queue's stop aborted, then one that lands, never give the abandoned notice", async () => {
  const fixture = await closeAcrossStarts("issue-aborted-thrice")
  await fixture.start("hang")
  await fixture.start("hang")
  await fixture.start("hang")
  await fixture.start("close")
  expect(fixture.abandonedRecords()).toEqual([])
  expect(fixture.diagnostics.join("")).not.toContain("no longer carried")
  expect(readFileSync(fixture.calls, "utf8")).toContain("issue-aborted-thrice")
}, 180000)

it("a pass whose close was refused stays failed when the queue's stop cuts off its next close", async () => {
  const fixture = await closeAcrossStarts("issue-after-refused", {
    resolve: ["sh", "-c", 'printf \'{"keys":["refused","issue-after-refused"]}\\n\'', "resolve", "<raw>"],
  })
  await fixture.start("hang")
  const directory = join(fixture.workdir, "post-merge")
  const last = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1)!
  expect(attemptAt(join(directory, last)).status).toBe("failed")
}, 60000)

/**
 * @failure A pass the queue's stop ends before its first close recorded succeeded with no close row, so the next
 *   startup had nothing to retry and three merged closing trailers closed nothing (hh 41228, @cto b606374b).
 * @level l2 @consumer Yrd post-merge recovery after a queue stop @testonly none
 */
it.each([
  ["stop", "resolve"],
  ["kill", "close"],
] as const)(
  "plans one close row per merged branch before the loop and closes once on the next start (%s during the %s)",
  async (ending, cutOff) => {
    const fixtureRoot = world()
    const live = join(fixtureRoot, "live-provider")
    const started = join(fixtureRoot, "call-started")
    const lastUntilTheStop = (call: "resolve" | "close") =>
      call === cutOff ? 'if ! test -f "$1"; then touch "$2"; sleep 30; exit 1; fi; ' : ""
    const { repo, workdir, calls, git, store } = await eventQueue((providerCalls) => ({
      ...eventDeclared(join(fixtureRoot, "event-calls")),
      resolve: [
        "sh",
        "-c",
        lastUntilTheStop("resolve") + 'printf \'{"keys":["issue-planned"]}\\n\'',
        "resolve",
        live,
        started,
        "<raw>",
      ],
      close: [
        "sh",
        "-c",
        lastUntilTheStop("close") + 'printf "%s\\t%s\\n" "$3" "$5" >> "$6"; printf \'{"applied":true}\\n\'',
        "close",
        live,
        started,
        "<key>",
        "<reason>",
        "<id>",
        providerCalls,
      ],
    }))
    const branch = "task/planned-close"
    await git(["checkout", "--quiet", "-b", branch, "origin/main"])
    writeFileSync(join(repo, "planned-close.txt"), "land this change")
    await git(["add", "planned-close.txt"])
    await git(["commit", "--quiet", "-m", "land a planned close fixture\n\nCloses: issue-planned"])
    await submit(git, "origin", {
      branch,
      issue: "issue-planned",
      submitter: "fixture",
      target: { remote: "origin", branch: "main" },
    })
    await git(["checkout", "--quiet", "main"])
    const diagnostics: string[] = []
    const options = {
      workdir,
      json: true as const,
      projectRoot: repo,
      launchEvent: testLauncher,
      issueEventClock: NO_ATTEMPT_WINDOW,
    }
    const directory = join(workdir, "post-merge")
    const firstStop = new AbortController()
    try {
      expect(
        await coreQueueCommand(
          repo,
          fixtureIo(repo, diagnostics),
          {
            command: "up",
            intervalSeconds: 0,
            stop: firstStop.signal,
            afterRound: async () => {
              await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 15000 })
              firstStop.abort()
            },
          },
          options,
        ),
        diagnostics.join(""),
      ).toBe(0)
    } finally {
      firstStop.abort()
    }
    const attempts = () =>
      readdirSync(directory)
        .filter((name) => name.endsWith(".json"))
        .map((name) => ({ path: join(directory, name), ...attemptAt(join(directory, name)) }))
        .sort((left, right) => left.path.localeCompare(right.path))
    const stopped = attempts().at(-1)
    if (stopped === undefined) throw new Error("fixture recorded no post-merge attempt")
    expect(stopped.status, JSON.stringify(stopped)).toBe("interrupted")
    const actions =
      (JSON.parse(readFileSync(stopped.path, "utf8")) as { issueActions?: Array<Record<string, unknown>> })
        .issueActions ?? []
    expect(
      actions.filter((action) => action.verb === "close" && action.branch === branch).map((action) => action.status),
      "the pass named this branch's close before it read any history",
    ).not.toEqual([])
    expect(existsSync(calls), "no close finished before the stop").toBe(false)
    if (ending === "kill") {
      // A hard kill leaves the plan row as written: no final attempt write settles it.
      const { endedAt: _endedAt, ...running } = JSON.parse(readFileSync(stopped.path, "utf8")) as Record<
        string,
        unknown
      >
      writeFileSync(
        stopped.path,
        JSON.stringify({
          ...running,
          status: "running",
          issueActions: (running.issueActions as Array<Record<string, unknown>>).map((action) => ({
            ...action,
            status: "pending",
          })),
        }) + "\n",
      )
    }

    // The next service start closes it once, off the carried plan row.
    writeFileSync(live, "close provider is live")
    const secondStop = new AbortController()
    try {
      await coreQueueCommand(
        repo,
        fixtureIo(repo, diagnostics),
        {
          command: "up",
          intervalSeconds: 0,
          stop: secondStop.signal,
          afterRound: async () => {
            // Stop only once the close AND its trailer effect are recorded: the worker writes the effect after the close
            // returns, so stopping on the close alone races that write under load (hh 41733, seen red at 8-12 s rows).
            await vi.waitFor(
              async () => {
                expect(existsSync(calls)).toBe(true)
                const recorded = Object.values((await readEventQueue(store, "main")).issueEffects)
                expect(recorded.filter(({ effect }) => effect.trailer !== undefined)).toHaveLength(1)
              },
              { timeout: 20000 },
            )
            secondStop.abort()
          },
        },
        options,
      )
    } finally {
      secondStop.abort()
    }
    expect(readFileSync(calls, "utf8").trim().split("\n"), "the issue is closed exactly once").toHaveLength(1)
    const effects = Object.values((await readEventQueue(store, "main")).issueEffects).map(({ effect }) => effect)
    expect(effects.filter(({ trailer }) => trailer !== undefined)).toHaveLength(1)
    expect(readPostMergeIssueDiagnostics(workdir).filter(({ diagnostic }) => /close/u.test(diagnostic))).toEqual([])
  },
  120000,
)

/**
 * @failure A round's close ran only after the pass's held-event receipt reads (up to the 120 s budget, a cold read
 *   ~144 s), so a stop or restart in that window, normal several times a day, left the close not-attempted. #42867
 *   (ce2474c3) waited 41 min for two restarts and a catch-up over 258 branches (hh #43114, @cto 1eecb143).
 * @level l2 @consumer the issue a merged branch's Closes: trailer names
 */
it("runs a round's close before the held-event receipt reads, so a stop during a slow read leaves it closed", async () => {
  const root = world()
  const started = join(root, "receipt-started")
  const fixture = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(root, "event-calls")),
    // The held event's receipt read is the cold walk: it starts, then never answers before the stop.
    receipt: ["sh", "-c", 'touch "$1"; sleep 30', "receipt", started, "<key>"],
    resolve: ["sh", "-c", 'printf \'{"keys":["%s"]}\\n\' "$1"', "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      'printf "%s\\t%s\\n" "$1" "$3" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
    ],
  }))
  const { repo, workdir, calls, git, store } = fixture
  const io = { cwd: repo, stdout: () => {}, stderr: () => {}, localBranchProtections: null }
  // Merged without --project-root, so neither close runs here: the pass below is the one that owes them.
  const merging = { workdir, json: true as const, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW }
  await submitChange(fixture, "task/held", undefined, "held")
  expect(
    await coreQueueCommand(repo, io, { command: "merge", branch: "task/held", submitter: "fixture" }, merging),
  ).toBe(0)
  recordStoppedEventWriter(workdir, await mergedIdOf(store, "task/held"))
  const branch = "task/closer"
  await git(["fetch", "--quiet", "origin"])
  await git(["checkout", "--quiet", "-B", branch, "origin/main"])
  writeFileSync(join(repo, "closer.txt"), "land this change")
  await git(["add", "closer.txt"])
  await git(["commit", "--quiet", "-m", "land closer\n\nCloses: issue-closed"])
  await submit(git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
  await git(["checkout", "--quiet", "main"])
  expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, merging)).toBe(0)
  expect(existsSync(calls), "the merge itself closed nothing").toBe(false)

  const target = (await readStatus(store, "main", branch)).merge!
  const stop = new AbortController()
  const reports: string[] = []
  await using postMerge = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    stop: stop.signal,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    report: (message: string) => reports.push(message),
    cleanup: async () => {},
  })
  postMerge.nudge({
    code: "code-oid",
    config: "config-oid",
    repo,
    queue: "main",
    target,
    base: target,
    merged: [branch],
    queueBranch: "main",
    remote: "origin",
    projectRoot: repo,
    startupEvents: { target, observedAt: Date.now() },
  })
  try {
    await vi.waitFor(() => expect(existsSync(started), reports.join("\n")).toBe(true), {
      timeout: 30000,
    })
  } finally {
    stop.abort()
  }
  await postMerge[Symbol.asyncDispose]()
  expect(existsSync(calls) ? readFileSync(calls, "utf8") : "", "the round's close ran before the slow read").toMatch(
    /^issue-closed\t/u,
  )
}, 120000)

/**
 * @failure A catch-up walked its 258+ branches in merge order, so a close an earlier stopped pass owed sat 178th
 *   and the next stop came first (#42867, hh #43114, @cto 1eecb143).
 *   Startup walked retained event history before any close and kept settled closes open during replay (#44043).
 * @level l2 @consumer the issue a merged branch's Closes: trailer names
 */
it("a catch-up runs the close an earlier stopped pass owes before every other branch", async () => {
  const root = world()
  const fixture = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(root, "event-calls")),
    resolve: ["sh", "-c", 'printf \'{"keys":["%s"]}\\n\' "$1"', "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      'printf "%s\\n" "$1" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
    ],
  }))
  const { repo, workdir, calls, git, store } = fixture
  const io = { cwd: repo, stdout: () => {}, stderr: () => {}, localBranchProtections: null }
  const merging = { workdir, json: true as const, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW }
  for (const label of ["first", "second", "reference", "owed"]) {
    const branch = `task/${label}`
    await git(["fetch", "--quiet", "origin"])
    await git(["checkout", "--quiet", "-B", branch, "origin/main"])
    writeFileSync(join(repo, `${label}.txt`), label)
    await git(["add", `${label}.txt`])
    const disposition = label === "reference" ? "Refs" : "Closes"
    await git(["commit", "--quiet", "-m", `land ${label}\n\n${disposition}: issue-${label}`])
    await submit(git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
    await git(["checkout", "--quiet", "main"])
    expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, merging)).toBe(0)
  }
  const target = (await readStatus(store, "main", "task/owed")).merge!
  const reports: string[] = []
  const postMergeOptions = {
    workdir,
    git,
    store,
    cwd: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    report: (message: string) => reports.push(message),
    cleanup: async () => {},
  }
  const context = {
    code: "code-oid",
    config: "config-oid",
    repo,
    queue: "main",
    target,
    base: target,
    mergedEvents: [],
    queueBranch: "main",
    remote: "origin",
    projectRoot: repo,
  }
  const stop = new AbortController()
  stop.abort()
  const stopped = createPostMerge({ ...postMergeOptions, stop: stop.signal })
  stopped.nudge({ ...context, merged: ["task/owed", "task/reference"] })
  await stopped[Symbol.asyncDispose]()

  const opens: Array<OpenCloses | undefined> = []
  await using postMerge = createPostMerge({ ...postMergeOptions, open: (open) => opens.push(open) })
  const staleCloses = postMerge.recover()
  expect(opens.at(-1)?.count).toBe(2)
  const queueCore = await import("@yrd/queue-core")
  const readRetainedHistory = queueCore.readEventQueueWithChanges
  let closesBeforeRetainedHistory: string[] | undefined
  let openDuringReplay: OpenCloses | undefined
  let closeProgress: Array<Record<string, unknown>> | undefined
  const attemptDirectory = join(workdir, "post-merge")
  const retainedWalk = vi.spyOn(queueCore, "readEventQueueWithChanges").mockImplementationOnce((...args) => {
    closesBeforeRetainedHistory = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []
    openDuringReplay = opens.at(-1)
    const attempts = readdirSync(attemptDirectory)
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          JSON.parse(readFileSync(join(attemptDirectory, name), "utf8")) as {
            status: string
            issueActions?: Array<Record<string, unknown>>
          },
      )
    closeProgress = attempts.find((attempt) => attempt.status === "running")?.issueActions
    return readRetainedHistory(...args)
  })
  try {
    postMerge.nudge({
      ...context,
      merged: ["task/first", "task/second", "task/reference", "task/owed"],
      startupEvents: { target, observedAt: Date.now() },
      catchup: true,
      staleCloses,
    })
    await postMerge[Symbol.asyncDispose]()
  } finally {
    retainedWalk.mockRestore()
  }
  const expectedCloses = ["issue-owed", "issue-first", "issue-second"]
  expect(existsSync(calls), reports.join("\n")).toBe(true)
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(expectedCloses)
  expect(closesBeforeRetainedHistory, "startup closes run before reading the retained event history").toEqual(
    expectedCloses,
  )
  expect(openDuringReplay, "settled branches leave the open-close health report before replay").toBeUndefined()
  expect(closeProgress, "an interruption during replay can read the settled plans").toEqual(
    expect.arrayContaining([
      expect.objectContaining({ branch: "task/owed", verb: "close", status: "fulfilled" }),
      expect.objectContaining({ branch: "task/reference", verb: "close", status: "fulfilled" }),
    ]),
  )
}, 120000)

/**
 * @failure A pass whose stop is already signalled when it would start leaves no evidence, so the next start cannot
 *   know a merged branch still owes its close (hh 41228).
 * @level l2 @consumer Yrd post-merge recovery after a stop or kill @testonly none
 */
it("records a planned close for a pass the stop ends before it starts, and recovery carries the settled and killed row", async () => {
  const root = world()
  const { repo, workdir, git, store } = await eventQueue(() => ({
    ...eventDeclared(join(root, "event-calls")),
    resolve: [process.execPath, join(import.meta.dirname, "support", "fake-issues-provider.ts"), "resolve", "<raw>"],
  }))
  const branch = "task/planned-close"
  const context = {
    code: "code-oid",
    config: "config-oid",
    repo,
    queue: "main",
    target: "target-oid",
    merged: [branch],
    queueBranch: "main",
    remote: "origin",
    projectRoot: repo,
  }
  const stop = new AbortController()
  stop.abort()
  await using stopped = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    stop: stop.signal,
    launchEvent: testLauncher,
    report: () => {},
    cleanup: async () => {},
  })
  stopped.nudge(context)
  await stopped[Symbol.asyncDispose]()
  const directory = join(workdir, "post-merge")
  const names = readdirSync(directory).filter((name) => name.endsWith(".json"))
  expect(names).toHaveLength(1)
  const path = join(directory, names[0]!)
  const attempt = JSON.parse(readFileSync(path, "utf8")) as {
    status: string
    issueActions?: Array<Record<string, unknown>>
  }
  expect(attempt.status, "a pass the stop ends never records succeeded").toBe("interrupted")
  expect(attempt.issueActions).toEqual([
    expect.objectContaining({
      verb: "close",
      branch,
      mergedEvent: "",
      providerId: "",
      status: "not-attempted",
      reason: expect.stringContaining("the queue's stop ended the pass"),
    }),
  ])
  expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])

  // A kill writes nothing more: the plan row stays pending, and the next start carries it all the same.
  const { endedAt: _endedAt, ...running } = attempt as Record<string, unknown>
  writeFileSync(
    path,
    JSON.stringify({
      ...running,
      status: "running",
      issueActions: (attempt.issueActions ?? []).map((action) => ({ ...action, status: "pending" })),
    }) + "\n",
  )
  const opens: Array<OpenCloses | undefined> = []
  await using restarted = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    launchEvent: testLauncher,
    report: () => {},
    cleanup: async () => {},
    open: (open) => opens.push(open),
  })
  expect(restarted.recover()).toEqual([{ branch, mergedEvent: "", providerId: "", resume: true }])
  // hh #43114 (@cto 1eecb143): line health names the close the stopped pass never ran, the pass, and since when.
  expect(opens.at(-1)).toEqual({
    count: 1,
    closes: [
      {
        branch,
        merge: "target-oid",
        error: expect.stringMatching(new RegExp(`^not attempted: .*\\(post-merge pass ${names[0]!}\\)$`, "u")),
        since: (attempt as Record<string, unknown>).startedAt,
      },
    ],
  })
  await restarted[Symbol.asyncDispose]()
}, 60000)

/**
 * @failure A plan hint for a branch name that merged more than once re-closes its older segments through the provider,
 *   so a resumed pass closes an issue a person reopened by hand (hh 41228, @cto 0ad89546). The older segment must
 *   answer from the close effect it already recorded, never a provider call.
 * @level l2 @consumer Yrd post-merge recovery after a queue stop @testonly none
 */
it("resumes every merged segment of a reused branch, and answers the older close from its recorded effect", async () => {
  const root = world()
  const { repo, workdir, calls, git, store } = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(root, "event-calls")),
    resolve: ["sh", "-c", 'printf \'{"keys":["%s"]}\\n\' "$1"', "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      'printf "%s\\n" "$1" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
    ],
  }))
  const branch = "task/reused-close"
  const diagnostics: string[] = []
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  const closedEffects = async () =>
    Object.values((await readEventQueue(store, "main")).issueEffects).filter(
      ({ effect }) => effect.trailer !== undefined,
    )
  const land = async (label: string, issue: string) => {
    await git(["checkout", "--quiet", "-B", branch, "origin/main"])
    writeFileSync(join(repo, `${label}.txt`), label)
    await git(["add", "."])
    await git(["commit", "--quiet", "-m", `land the ${label} fixture\n\nCloses: ${issue}`])
    await submit(git, "origin", { branch, issue, submitter: "fixture", target: { remote: "origin", branch: "main" } })
    await git(["checkout", "--quiet", "main"])
  }
  const round = async (until: () => Promise<void>) => {
    const stop = new AbortController()
    try {
      expect(
        await coreQueueCommand(
          repo,
          fixtureIo(repo, diagnostics),
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async () => {
              await until()
              stop.abort()
            },
          },
          options,
        ),
        diagnostics.join(""),
      ).toBe(0)
    } finally {
      stop.abort()
    }
  }

  // The first landing closes issue-first and records its effect; the branch is then retired and reopened by name.
  await land("first", "issue-first")
  await round(async () => {
    await vi.waitFor(
      async () => {
        const landed = await readStatus(store, "main", branch)
        expect(landed.merge, `merge did not land: ${diagnostics.join("\n")}`).toBeDefined()
        expect(await closedEffects()).toHaveLength(1)
      },
      { timeout: 20000 },
    )
  })
  const reading = await readBranchHistory(store, "main", branch)
  const tip = reading.history?.state.tip
  if (tip === undefined) throw new Error("fixture has no first segment")
  const publish = store.backend.publish
  if (publish === undefined) throw new Error("fixture cannot transfer event history to cold custody")
  await publish(
    store.repo,
    [
      { ref: `refs/yrd-archive/main/${branch}`, expect: "0".repeat(40), oid: tip },
      { ref: reading.ref, expect: tip, oid: null },
    ],
    "origin",
  )

  // The second landing merges the same branch name; this pass is stopped before its post-merge close runs.
  await land("second", "issue-second")
  await round(async () => {})
  const directory = join(workdir, "post-merge")
  const attempts = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
  const stopped = JSON.parse(readFileSync(join(directory, attempts.at(-1)!), "utf8")) as {
    status: string
    issueActions?: Array<Record<string, unknown>>
  }
  expect(stopped.status, "a pass the stop ends never records succeeded").toBe("interrupted")
  expect(
    (stopped.issueActions ?? [])
      .filter((action) => action.verb === "close" && action.branch === branch)
      .map((action) => action.status),
    "the stopped pass left the branch's close owed",
  ).toEqual(["not-attempted"])
  expect(readFileSync(calls, "utf8").trim().split("\n"), "the stopped pass called no provider").toEqual(["issue-first"])

  // The next start resumes the whole branch: the older segment answers from its recorded effect, the newer closes once.
  await round(async () => {
    await vi.waitFor(async () => expect(await closedEffects()).toHaveLength(2), { timeout: 20000 })
  })
  const closed = readFileSync(calls, "utf8").trim().split("\n")
  expect(
    closed.filter((key) => key === "issue-first"),
    "the older segment was never re-sent to the provider",
  ).toHaveLength(1)
  expect(
    closed.filter((key) => key === "issue-second"),
    "the newer segment closed exactly once",
  ).toHaveLength(1)
  expect(readPostMergeIssueDiagnostics(workdir).filter(({ diagnostic }) => /close/u.test(diagnostic))).toEqual([])
}, 120000)

/**
 * @failure A plan settles as fulfilled from a per-key row or from nothing at all, so a provider failure or a stop
 *   between two keys reads as closed (hh 41228, @cto 797012b6/4fbe914e, @dev/13's exact-function replay).
 * @level l2 @consumer Yrd post-merge plan settlement @testonly none
 */
it("settles a planned close only on its branch completion row, never a per-key row, a failure, or a stop", () => {
  const plan = (branch: string) => ({
    verb: "close",
    branch,
    mergedEvent: "",
    mergeSha: "",
    providerId: "",
    status: "pending",
  })
  const keyRow = (branch: string, key: string, status: string, diagnostic?: string) => ({
    branch,
    mergedEvent: "event",
    mergeSha: "merge",
    providerId: `provider-${key}`,
    status,
    ...(diagnostic === undefined ? {} : { diagnostic }),
  })
  const completeRow = (branch: string) => ({
    branch,
    mergedEvent: "",
    mergeSha: "",
    providerId: "",
    status: "fulfilled",
    phase: "complete",
  })

  // A stop after one branch's completion row keeps that branch done; the unrun branch stays carried.
  expect(settlePlanned([plan("task/a"), plan("task/b")], [completeRow("task/a")], true)).toEqual([
    expect.objectContaining({ branch: "task/a", status: "fulfilled" }),
    expect.objectContaining({ branch: "task/b", status: "not-attempted" }),
  ])
  // A failed key row leaves the plan open as failed, even when the pass wrote its completion row.
  expect(
    settlePlanned(
      [plan("task/a")],
      [
        keyRow("task/a", "issue-ok", "fulfilled"),
        keyRow("task/a", "issue-bad", "failed", "refused"),
        completeRow("task/a"),
      ],
      false,
    ),
  ).toEqual([expect.objectContaining({ branch: "task/a", status: "failed", diagnostic: "refused" })])
  // A stop between two keys has no completion row: the whole branch is carried, never read as done.
  expect(settlePlanned([plan("task/a")], [keyRow("task/a", "issue-first", "fulfilled")], true)).toEqual([
    expect.objectContaining({ branch: "task/a", status: "not-attempted" }),
  ])
  // No completion row and no stop is still owed work, never a silent "nothing to close".
  expect(settlePlanned([plan("task/a")], [], false)).toEqual([
    expect.objectContaining({ branch: "task/a", status: "not-attempted" }),
  ])
  // An event write's failure is a different write (@dev/13's fourth case): it neither fails nor completes the close.
  const eventRow = (branch: string) => ({
    verb: "event",
    branch,
    mergedEvent: "",
    mergeSha: "",
    providerId: "yrd-merged",
    status: "unavailable",
    diagnostic: "merged events not recorded",
  })
  expect(settlePlanned([plan("task/a")], [eventRow("task/a"), completeRow("task/a")], false)).toEqual([
    expect.objectContaining({ branch: "task/a", status: "fulfilled" }),
  ])
  expect(settlePlanned([plan("task/a")], [eventRow("task/a")], false)).toEqual([
    expect.objectContaining({ branch: "task/a", status: "not-attempted" }),
  ])
  // A failed key row still governs a mixed list that also carries a failed event row.
  expect(
    settlePlanned([plan("task/a")], [eventRow("task/a"), keyRow("task/a", "issue-bad", "failed", "refused")], false),
  ).toEqual([expect.objectContaining({ branch: "task/a", status: "failed", diagnostic: "refused" })])
})

/**
 * @failure A provider failure on one key settles the plan fulfilled, so the failed issue is never retried (hh 41228,
 *   @cto 4fbe914e).
 * @level l2 @consumer Yrd post-merge retry after a provider refusal @testonly none
 */
it("leaves a plan open as failed when a key refuses, and the retry re-sends only that key", async () => {
  const root = world()
  const refused = join(root, "refused-once")
  const { repo, workdir, calls, git, store } = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(root, "event-calls")),
    resolve: ["sh", "-c", 'printf \'{"keys":["%s"]}\\n\' "$1"', "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      'printf "%s\\n" "$1" >> "$4"; if [ "$1" = "issue-second" ] && [ ! -f "$5" ]; then touch "$5"; printf "fixture refused\\n" >&2; exit 17; fi; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
      refused,
    ],
  }))
  const branch = "task/refused-key"
  const land = async (label: string, issue: string) => {
    await git(["checkout", "--quiet", "-B", branch, "origin/main"])
    writeFileSync(join(repo, `${label}-refused.txt`), label)
    await git(["add", "."])
    await git(["commit", "--quiet", "-m", `close the ${label} issue\n\nCloses: ${issue}`])
    await submit(git, "origin", { branch, issue, submitter: "fixture", target: { remote: "origin", branch: "main" } })
    await git(["checkout", "--quiet", "main"])
  }
  const diagnostics: string[] = []
  const options = {
    workdir,
    json: true as const,
    projectRoot: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
  }
  const directory = join(workdir, "post-merge")
  const closeEffects = async () =>
    Object.values((await readEventQueue(store, "main")).issueEffects).filter(
      ({ effect }) => effect.trailer !== undefined,
    )
  // The rounds run back to back; a round whose provider refuses is carried into the next one, so the hook must return
  // instead of waiting out a retry it would itself block. It ends the run once `enough` holds, and a run that never
  // gets there fails loudly instead of spinning.
  const round = async (enough: () => Promise<boolean>, what: string) => {
    const stop = new AbortController()
    let rounds = 0
    try {
      expect(
        await coreQueueCommand(
          repo,
          fixtureIo(repo, diagnostics),
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async () => {
              rounds += 1
              if (await enough()) {
                stop.abort()
                return
              }
              if (rounds > 40) {
                stop.abort()
                throw new Error(`fixture spent ${rounds} rounds without ${what}:\n${diagnostics.join("")}`)
              }
            },
          },
          options,
        ),
        diagnostics.join(""),
      ).toBe(0)
    } finally {
      stop.abort()
    }
  }

  await land("first", "issue-first")
  await round(async () => (await closeEffects()).length >= 1, "the first close")
  const reading = await readBranchHistory(store, "main", branch)
  const tip = reading.history?.state.tip
  if (tip === undefined) throw new Error("fixture has no first segment")
  const publish = store.backend.publish
  if (publish === undefined) throw new Error("fixture cannot transfer event history to cold custody")
  await publish(
    store.repo,
    [
      { ref: `refs/yrd-archive/main/${branch}`, expect: "0".repeat(40), oid: tip },
      { ref: reading.ref, expect: tip, oid: null },
    ],
    "origin",
  )

  // The second segment's key refuses once; the failed plan is carried and the retry re-sends only that key.
  await land("second", "issue-second")
  await round(async () => (await closeEffects()).length >= 2, "the refused key's retry")
  const callsNow = readFileSync(calls, "utf8").trim().split("\n")
  expect(
    callsNow.filter((key) => key === "issue-first"),
    "the closed key was never re-sent",
  ).toHaveLength(1)
  expect(
    callsNow.filter((key) => key === "issue-second"),
    "the refused key was retried",
  ).toHaveLength(2)
  const attempts = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map(
      (name) =>
        JSON.parse(readFileSync(join(directory, name), "utf8")) as {
          status: string
          issueActions?: Array<Record<string, unknown>>
        },
    )
  const failedAttempt = attempts.find(
    (attempt) =>
      attempt.status === "failed" &&
      (attempt.issueActions ?? []).some((action) => action.verb === "close" && action.branch === branch),
  )
  if (failedAttempt === undefined) throw new Error("fixture recorded no failed post-merge attempt")
  expect(
    (failedAttempt.issueActions ?? [])
      .filter((action) => action.verb === "close" && action.branch === branch)
      .map((action) => action.status),
    "a refused key never settles the plan fulfilled",
  ).toEqual(["failed"])
  // Rounds after the retry attempt name no branch: the last attempt that planned this close is the one that settles it.
  const planStatuses = attempts
    .map((attempt) =>
      (attempt.issueActions ?? [])
        .filter((action) => action.verb === "close" && action.branch === branch)
        .map((action) => action.status),
    )
    .filter((statuses) => statuses.length > 0)
  expect(planStatuses.at(-1), "the completion row settles the plan after the retry").toEqual(["fulfilled"])
  expect(
    planStatuses.filter((statuses) => statuses.includes("failed")),
    "the refusal settles the plan failed",
  ).toEqual([["failed"]])
  expect(await closeEffects()).toHaveLength(2)
}, 120000)

/**
 * @failure A graceful stop between the two closes of ONE stacked branch reads the plan as succeeded, so recover() has
 *   nothing left that would ask for the second close (hh 41303 row 3; @cto 797012b6 after @dev/13 6a35f161, @dev/1
 *   note zesy). settlePlanned must settle a plan only on its branch-level completion row, and the replay must close the
 *   remaining key once, skip the key already recorded, and never report the attempt succeeded before the completion row.
 * @level l2 @consumer Yrd post-merge recovery of a plan stopped between two closes @testonly none
 */
it("closes only the remaining issue after a stop between two closes, then recover() settles the plan once", async () => {
  const fixture = await eventQueue((providerCalls) => ({
    ...eventDeclared(providerCalls + ".event"),
    resolve: ["sh", "-c", 'printf \'{"keys":["%s"]}\\n\' "$1"', "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      'printf "%s\\n" "$1" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
    ],
  }))
  const { repo, workdir, calls, git, store } = fixture
  const diagnostics: string[] = []
  const io = {
    cwd: repo,
    stdout: () => {},
    stderr: (message: string) => diagnostics.push(message),
    localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
  }
  const branch = "task/stack"
  // ONE branch, TWO closing keys: each commit binds its own issue (the shipped stacked landing, hh #41245).
  await git(["checkout", "--quiet", "-B", branch, "origin/main"])
  writeFileSync(join(repo, "lower.txt"), "lower")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "lower\n\nCloses: issue-stack-a"])
  writeFileSync(join(repo, "upper.txt"), "upper")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "upper\n\nCloses: issue-stack-b"])
  await git(["push", "--quiet", "origin", branch])
  await submit(git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
  await git(["checkout", "--quiet", "main"])
  // Land the branch WITHOUT auto-close (no projectRoot): the closer runs only in the controlled passes below.
  expect(
    await coreQueueCommand(
      repo,
      io,
      { command: "merge", branch, submitter: "fixture" },
      { workdir, json: true, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW },
    ),
  ).toBe(0)
  const history = (await readBranchHistory(store, "main", branch)).history
  const mergeSha = history?.state.merge
  if (mergeSha === undefined) throw new Error("fixture did not merge the stacked branch")
  const attempts = (): Array<Record<string, unknown>> =>
    readdirSync(join(workdir, "post-merge"))
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(workdir, "post-merge", name), "utf8")) as Record<string, unknown>)
  const closeCalls = (): string[] =>
    existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : []

  // Pass 1: abort the round's own stop the instant the first key's effects are recorded, so the closer returns at the
  // stop check before the second reference without writing its branch-level completion row.
  const stop = new AbortController()
  const publish = store.backend.publish
  if (publish === undefined) throw new Error("fixture lacks an existing publish seam")
  let queuePublishes = 0
  const abortingStore = {
    ...store,
    backend: {
      ...store.backend,
      publish: async (...args: Parameters<typeof publish>) => {
        const published = await publish(...args)
        if (args[1].some((update) => update.ref === queueRef("main"))) {
          queuePublishes += 1
          // Each closing reference writes one queue effect (its trailer) once its key is recorded. Abort after the
          // first, so the closer returns at the stop check before the second reference and writes no completion row.
          if (queuePublishes === 1) stop.abort("fixture stop between two closes")
        }
        return published
      },
    },
  }
  await using first = createPostMerge({
    workdir,
    cwd: repo,
    git,
    store: abortingStore,
    stop: stop.signal,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cleanup: async () => {},
    report: (message) => diagnostics.push(message),
  })
  first.nudge({ ...context, target: mergeSha, merged: [branch], projectRoot: repo, queueBranch: "main" })
  await first[Symbol.asyncDispose]()
  const firstCalls = closeCalls()
  expect(firstCalls, "the stop landed after exactly one key of the two").toHaveLength(1)
  const closedFirst = firstCalls[0]!
  const stoppedAttempts = attempts()
  // The attempt that planned this close never claims success while the plan is still owed: its plan row is carried,
  // no branch-level completion row exists, and the run is recorded interrupted (the pre-fix bug read it as succeeded).
  const planAttempts = stoppedAttempts.filter((attempt) =>
    ((attempt.issueActions ?? []) as Array<Record<string, unknown>>).some(
      (action) =>
        action.verb === "close" &&
        action.branch === branch &&
        (action.status === "pending" || action.status === "not-attempted"),
    ),
  )
  expect(planAttempts.length, "the stopped pass carried its plan").toBeGreaterThan(0)
  expect(
    planAttempts.map((attempt) => attempt.status),
    "an interrupted plan is never recorded succeeded",
  ).not.toContain("succeeded")
  for (const attempt of stoppedAttempts) {
    const closeActions = ((attempt.issueActions ?? []) as Array<Record<string, unknown>>).filter(
      (action) => action.branch === branch,
    )
    expect(
      closeActions.some((action) => action.phase === "complete"),
      "no branch-level completion row exists before the last close",
    ).toBe(false)
  }
  expect(stoppedAttempts.some((attempt) => attempt.status === "interrupted")).toBe(true)

  // recover(): the carried plan re-runs every merged segment, skips the recorded key, and closes the second one once.
  await using second = createPostMerge({
    workdir,
    cwd: repo,
    git,
    store,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cleanup: async () => {},
    report: (message) => diagnostics.push(message),
  })
  const staleCloses = second.recover()
  expect(staleCloses.map(({ branch: carried }) => carried)).toEqual([branch])
  second.nudge({
    ...context,
    target: mergeSha,
    merged: [branch],
    projectRoot: repo,
    queueBranch: "main",
    staleCloses,
  })
  await second[Symbol.asyncDispose]()

  const finalCalls = closeCalls()
  expect(
    finalCalls.filter((key) => key === closedFirst),
    "the recorded key is not re-sent",
  ).toHaveLength(1)
  expect(
    finalCalls.filter((key) => key !== closedFirst),
    "the remaining key closes exactly once",
  ).toHaveLength(1)
  expect(finalCalls, diagnostics.join(" ")).toHaveLength(2)
  // The plan settles on the branch-level completion row, declaring its phase, and the attempt reports succeeded.
  const settled = attempts().find(
    (attempt) =>
      attempt.status === "succeeded" &&
      ((attempt.issueActions ?? []) as Array<Record<string, unknown>>).some(
        (action) => action.branch === branch && action.phase === "complete" && action.status === "fulfilled",
      ),
  )
  expect(settled, diagnostics.join(" ")).toBeDefined()
  expect(
    Object.values((await readEventQueue(store, "main")).issueEffects).filter(({ effect }) => effect.verb === "close"),
    "both keys recorded their applied effect",
  ).toHaveLength(2)
}, 120000)

/** The `event` rows of every finished post-merge attempt under `workdir`. */
const eventActionsIn = (workdir: string): Array<Record<string, unknown>> =>
  readdirSync(join(workdir, "post-merge"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(workdir, "post-merge", name), "utf8")) as Record<string, unknown>)
    .filter((attempt) => attempt.status !== "running")
    .flatMap((attempt) => (attempt.issueActions ?? []) as Array<Record<string, unknown>>)
    .filter((action) => action.verb === "event")

/**
 * @failure A merged change makes the merge round wait for a provider write that costs ~35 s against a healthy km and is
 *   unbounded under a lane hold — a serial queue paying it on every merge (hh #38766, @cto 15f0394a, e72bc1a0). The
 *   round must launch the write and return, and the launched row must say where the child's own evidence lands.
 * @level l2 @consumer Yrd post-merge merged item events, launched (#38766) @testonly none
 */
it("launches one merged item event per delivered change and returns without waiting for it", async () => {
  const queue = await eventQueue((calls) => eventDeclared(calls))
  const launched: Array<{ issue: string; opId: string; text: string; fallback?: { kind: string; text: string } }> = []
  const { merge, diagnostics } = await mergeOnce(queue, (input) => {
    launched.push({
      issue: input.issue,
      opId: input.opId,
      text: input.text,
      ...(input.fallback === undefined ? {} : { fallback: { ...input.fallback } }),
    })
    return { launched: true, log: join(queue.workdir, "logs", "issue-events", `${input.opId}.log`) }
  })
  expect(merge).toBeTruthy()
  // No provider ran in this process: the write left with the child.
  expect(existsSync(queue.calls) ? readFileSync(queue.calls, "utf8").trim() : "").toBe("")
  // One launch per delivered change, named after the branch that merged.
  expect(launched.map((one) => one.text.split(" ")[0])).toEqual([TWICE])
  const row = eventActionsIn(queue.workdir).find((action) => action.status === "launched")
  expect(row, diagnostics.join(" | ")).toMatchObject({
    verb: "event",
    status: "launched",
    issue: "@i/16-work-lifecycle/31194-item-events",
    log: expect.stringContaining("logs/issue-events/yrd-merged-"),
  })
  // The child carries the branch's own failure notify, so a write that does not land never reads as an abandoned branch.
  // hh #40485 (@cto e51bd987): that note is the machine's own, so it is the reserved `maintenance` kind, which a
  // reader of the issue's last change skips; its text is unchanged, and the real merged event keeps its own kind.
  const mergeSha = launched[0]?.text.match(/ merged at ([0-9a-f]{40})$/)?.[1]
  expect(mergeSha, launched[0]?.text).toBeDefined()
  expect(launched[0]?.fallback).toEqual({
    kind: "maintenance",
    text: `${TWICE} merged event for ${mergeSha} did not land`,
  })
}, 60000)

/**
 * @failure The closer writes `launched` rows (hh #38766) and the union, the projection and the writer all accept that
 *   status, but the decoder's status check did not: `yrd queue show <branch> --json` threw "unknown issue action status
 *   launched" on every attempt holding a launched write, so the per-change view went blind while the queue was busy. The
 *   reader must accept what the writer emits, and still refuse a launched row that names no log.
 * @level l2 @consumer Yrd post-merge evidence read back into `yrd queue show` (#38766 launched rows) @testonly none
 */
it("reads the launched status the closer writes, and still refuses a launched row with no log", () => {
  const workdir = world()
  const directory = join(workdir, "post-merge")
  mkdirSync(directory, { recursive: true })
  const identity = {
    branch: "task/launched",
    mergedEvent: "event-1",
    mergeSha: "a".repeat(40),
    providerId: "yrd-merged-a",
  }
  writeFileSync(
    join(directory, "attempt-1.json"),
    JSON.stringify({
      issueActions: [
        { ...identity, verb: "event", status: "launched", log: join(workdir, "logs", "issue-events", "one.log") },
        { ...identity, status: "failed", diagnostic: "provider ended with exit 1" },
      ],
    }),
  )
  // A launched write is not this process's outcome to report: only the failed row stays a diagnostic.
  expect(readPostMergeIssueDiagnostics(workdir)).toEqual([{ ...identity, diagnostic: "provider ended with exit 1" }])
  writeFileSync(
    join(directory, "attempt-2.json"),
    JSON.stringify({ issueActions: [{ ...identity, status: "launched" }] }),
  )
  expect(() => readPostMergeIssueDiagnostics(workdir)).toThrow(/launched issue action lacks log/)
})

/**
 * @failure The issue-event edge records an event the provider settled as `ended` (hh 41283: a write that ended without
 *   landing, outcome `withdrawn`), but the decoder's status check did not know it: on 2026-12-08 `yrd ls` printed
 *   "post-merge attempt evidence malformed … unknown issue action status ended", and the post-merge start skipped that
 *   attempt as unavailable, so none of its rows (closes or their failure counts) were read. The reader must accept the
 *   ended row the writer emits as a settled ending, and still refuse one that names no outcome or note.
 * @level l2 @consumer Yrd post-merge evidence read back by `yrd ls` and the post-merge start (hh 41283 ended rows)
 *   @testonly none
 */
it("reads the ended status the issue-event edge writes as a settled ending, and refuses one with no outcome", () => {
  const workdir = world()
  const directory = join(workdir, "post-merge")
  mkdirSync(directory, { recursive: true })
  const ended = {
    branch: "task/41841",
    mergedEvent: "event-ended",
    mergeSha: "b".repeat(40),
    providerId: "yrd-merged-b",
  }
  const failed = {
    branch: "task/failed",
    mergedEvent: "event-failed",
    mergeSha: "c".repeat(40),
    providerId: "yrd-merged-c",
  }
  writeFileSync(
    join(directory, "attempt-1.json"),
    JSON.stringify({
      issueActions: [
        // The row as the 2026-12-08T14:50:04Z attempt holds it, with the provider's own words.
        {
          ...ended,
          verb: "event",
          issue: "41841",
          recovery: true,
          status: "ended",
          outcome: "withdrawn",
          receiptDeclaredAt: "d".repeat(40),
          note: "the merged event ended as withdrawn at the provider; nothing to close",
        },
        { ...failed, status: "failed", diagnostic: "provider ended with exit 1" },
      ],
    }),
  )
  // The provider settled the ended event: only the failed row stays a diagnostic.
  expect(readPostMergeIssueDiagnostics(workdir)).toEqual([{ ...failed, diagnostic: "provider ended with exit 1" }])
  writeFileSync(
    join(directory, "attempt-2.json"),
    JSON.stringify({ issueActions: [{ ...ended, status: "ended", note: "no outcome" }] }),
  )
  expect(() => readPostMergeIssueDiagnostics(workdir)).toThrow(/ended issue action lacks outcome or note/)
})

/**
 * @failure A .yrd.yml still holding the retired issuesProvider.update has it run on a landing, beside Yrd's own closer
 *   (the old provider closed issues first on every landing), or the retired key is ignored without a word.
 * @level l2 @consumer Yrd's post-merge closer as the only writer closing issues from merge trailers (29630, @cto 5a66fb46)
 * @testonly none
 */
it("never runs a retired issuesProvider.update on a merge, says so on stderr, and closes through issues.yml", async () => {
  const marker = join(world(), "retired-update-ran")
  const fakeProvider = join(import.meta.dirname, "support", "fake-issues-provider.ts")
  const { repo, workdir, calls, git, store } = await eventQueue(
    (calls) => ({
      resolve: [process.execPath, fakeProvider, "resolve", "<raw>"],
      close: [
        "sh",
        "-c",
        'printf "%s\\t%s\\n" "$1" "$2" >> "$4"; printf \'{"applied":true}\\n\'',
        "close",
        "<key>",
        "<reason>",
        "<id>",
        calls,
      ],
    }),
    { issuesProvider: { update: ["sh", "-c", 'touch "$1"', "update", marker] } },
  )
  const branch = "task/retired-update"
  await git(["checkout", "--quiet", "-b", branch, "origin/main"])
  writeFileSync(join(repo, "retired.txt"), "lands under a retired update key")
  await git(["add", "retired.txt"])
  await git(["commit", "--quiet", "-m", "retired update\n\nCloses: issue-retired"])
  await submit(git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
  await git(["checkout", "--quiet", "main"])
  const stderr: string[] = []
  expect(
    await coreQueueCommand(
      repo,
      {
        cwd: repo,
        stdout: () => {},
        stderr: (message) => stderr.push(message),
        localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
      },
      { command: "merge", branch, submitter: "fixture" },
      { workdir, json: true, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW, projectRoot: repo },
    ),
    stderr.join(""),
  ).toBe(0)
  expect((await readStatus(store, "main", branch)).status).toBe("merged")
  // Said once for the command, however many times it reads the declaration in force (@cto 19089cc0).
  const cure =
    "yrd: .yrd.yml issuesProvider: retired in #29630 and ignored; delete this key. Yrd's post-merge closer closes issues from merge trailers through issues.yml at --project-root, and the issue display reads issues.yml's view (origin/main)."
  expect(stderr.join("").split(cure).length - 1, stderr.join("")).toBe(1)
  expect(existsSync(marker), "the retired update must never run").toBe(false)
  // Yrd's own closer closed the trailer's issue, once.
  expect(existsSync(calls), stderr.join("")).toBe(true)
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["issue-retired\tcompleted"])
}, 60000)

const ISSUE_31194 = "@i/16-work-lifecycle/31194-item-events"
const TWICE = "task/twice"
/** The IO a CLI-path round is given: every line it prints lands in `diagnostics`. */
const fixtureIo = (repo: string, diagnostics: string[]) => ({
  cwd: repo,
  stdout: (s: string) => diagnostics.push(s),
  stderr: (s: string) => diagnostics.push(s),
  localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
})

/**
 * Merges TWICE once through the CLI path production uses, and names what the round said: the merge it delivered, the
 * base it judged against, and every line it printed.
 */
const mergeOnce = async (
  queue: Awaited<ReturnType<typeof eventQueue>>,
  launchEvent?: (input: IssueEventLaunchInput) => IssueEventLaunch,
): Promise<Readonly<{ merge: string; base: string; diagnostics: string[] }>> => {
  await submitChange(queue, TWICE, ISSUE_31194, "first")
  const stop = new AbortController(),
    diagnostics: string[] = []
  let rounds = 0,
    merge = "",
    base = ""
  try {
    expect(
      await coreQueueCommand(
        queue.repo,
        fixtureIo(queue.repo, diagnostics),
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            rounds++
            if (outcome.merged.includes(TWICE)) {
              merge = (await readStatus(queue.store, "main", TWICE)).merge!
              base = outcome.base
              // A completed merge round can precede its post-merge attempt. Let that attempt record the launch before
              // ending the fixture, which also stops the post-merge worker.
              await vi.waitFor(
                () =>
                  expect(eventActionsIn(queue.workdir)).toContainEqual(
                    expect.objectContaining({ branch: TWICE, status: "launched" }),
                  ),
                { timeout: 10000 },
              )
              stop.abort()
            } else if (rounds > 12) stop.abort()
          },
        },
        { workdir: queue.workdir, json: true, ...(launchEvent === undefined ? {} : { launchEvent }) },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }
  return { merge, base, diagnostics }
}

/**
 * Runs `up` until TWICE has merged twice, each merge's own attempt ending before the next submit, so the two rounds
 * never share one attempt; returns each merge and the base its round was judged against.
 */
/**
 * @failure A failed post-merge issue update is dropped: later attempts carry only their own merge, so the failed
 *   branch's issue stays open with its code on main until the next service restart's catch-up (77 min, 37513).
 * @level l2 @consumer Yrd post-merge issue close carry-forward (37513, @cto 68bee3e1) @testonly none
 */
it("carries a failed attempt's branches into the next attempt, and names them after the third failure", async () => {
  const root = world()
  const reports: string[] = []
  const abandoned: Array<Readonly<{ branch: string; attempts: number; reason: string; evidence: string }>> = []
  // Yrd's closer fails the attempt when an explicit projectRoot lacks the queue's inputs; no projectRoot settles it.
  const fail = { projectRoot: root }
  const pass = {}
  await using runner = createPostMerge({
    workdir: root,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cwd: root,
    cleanup: async () => {},
    report: (message) => reports.push(message),
    abandoned: async (_context, given) => {
      abandoned.push(...given)
    },
  })
  const attempts = () =>
    readdirSync(join(root, "post-merge"))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map(
        (name) =>
          JSON.parse(readFileSync(join(root, "post-merge", name), "utf8")) as Attempt & {
            merged: string[]
            bases: string[]
          },
      )
  const settledCount = async (count: number) =>
    vi.waitFor(() => expect(attempts().filter((a) => a.status !== "running")).toHaveLength(count), { timeout: 10000 })

  // Attempt 1 fails; attempt 2 is a later round's own merge and carries the failed branch with it.
  runner.nudge({ ...context, target: "r1", base: "b1", merged: ["task/one"], ...fail })
  await settledCount(1)
  runner.nudge({ ...context, target: "r2", base: "b2", merged: ["task/two"], ...fail })
  await settledCount(2)
  expect(attempts()[1]).toMatchObject({ merged: ["task/one", "task/two"], bases: ["b1", "b2"] })
  // An idle round still carries what failed, though the round itself merged nothing.
  runner.nudge({ ...context, target: "r3", base: "b3", merged: [], ...fail })
  await settledCount(3)
  expect(attempts()[2]).toMatchObject({ merged: ["task/one", "task/two"], status: "unavailable" })
  // task/one failed three times: named and handed on, never carried again. task/two has failed twice.
  await vi.waitFor(() => expect(abandoned.map((a) => a.branch)).toEqual(["task/one"]), { timeout: 10000 })
  expect(abandoned[0]).toMatchObject({ attempts: 3, evidence: expect.stringMatching(/post-merge\/.*\.json$/) })
  expect(abandoned[0]!.reason).toContain("automatic issue close unavailable")
  expect(reports.some((line) => line.includes("task/one") && line.includes("3 attempts"))).toBe(true)
  runner.nudge({ ...context, target: "r4", base: "b4", merged: ["task/three"], ...pass })
  await settledCount(4)
  // task/one's round base left with it: a carried branch keeps only its own round's base (@dev/4).
  expect(attempts()[3]).toMatchObject({ merged: ["task/two", "task/three"], bases: ["b2", "b4"], status: "succeeded" })
  // A success settles what it carried: the next attempt carries nothing old.
  runner.nudge({ ...context, target: "r5", base: "b5", merged: ["task/four"], ...pass })
  await settledCount(5)
  expect(attempts()[4]).toMatchObject({ merged: ["task/four"], bases: ["b5"] })
  expect(abandoned.map((a) => a.branch)).toEqual(["task/one"])
})

/**
 * @failure A branch still owed merges again while the provider is down. Its carry then keeps only the re-merge's
 *   base, the earlier delivery's merge is an ancestor of that base, and its merged event is skipped for good (37513,
 *   @dev/4 GO 546f9f23). A fresh merge also starts the branch's failure count over.
 * @level l2 @consumer Yrd post-merge carry-forward bases (37513) @testonly none
 */
it("keeps a still-owed branch's earlier round base when it merges again, and starts its count over", async () => {
  const root = world()
  const abandoned: string[] = []
  // Yrd's closer fails the attempt when an explicit projectRoot lacks the queue's inputs.
  const fail = { projectRoot: root }
  await using runner = createPostMerge({
    workdir: root,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    cwd: root,
    cleanup: async () => {},
    report: () => {},
    abandoned: async (_context, given) => {
      abandoned.push(...given.map(({ branch }) => branch))
    },
  })
  const attempts = () =>
    readdirSync(join(root, "post-merge"))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => JSON.parse(readFileSync(join(root, "post-merge", name), "utf8")) as Attempt & { bases: string[] })
  const settledCount = async (count: number) =>
    vi.waitFor(() => expect(attempts().filter((a) => a.status !== "running")).toHaveLength(count), { timeout: 10000 })

  runner.nudge({ ...context, target: "r1", base: "b1", merged: ["task/one"], ...fail })
  await settledCount(1)
  // task/one merges again while its first delivery is still owed.
  runner.nudge({ ...context, target: "r2", base: "b2", merged: ["task/one"], ...fail })
  await settledCount(2)
  runner.nudge({ ...context, target: "r3", base: "b3", merged: [], ...fail })
  await settledCount(3)
  // The carry still holds b1, which precedes both deliveries.
  expect(attempts()[2]).toMatchObject({ merged: ["task/one"], bases: ["b1", "b3"], status: "unavailable" })
  // Three failed attempts, but the re-merge started the count over: two since it, so not yet given up.
  expect(abandoned).toEqual([])
})

/** @failure One branch's failed close charges every branch in the attempt, so a settled branch is retried and can be
 *   given up on for another's fault; or a failure that names no branch carries none (37513, @dev/4). @level l1
 *   @consumer Yrd post-merge carry-forward attribution @testonly none */
it("charges a failed attempt to the branch its failure names, and to every branch when it names none", () => {
  const merged = ["task/real", "task/ghost"]
  const closeFailed = [
    { branch: "task/real", status: "failed" },
    { branch: "task/ghost", status: "fulfilled" },
  ]
  expect(chargedBranches(merged, closeFailed, false)).toEqual(["task/real"])
  // The attempt itself failed too: that names nobody, so both branches are charged.
  expect(chargedBranches(merged, closeFailed, true)).toEqual(merged)
  // A failed attempt whose rows name no branch of its own still charges every branch it carried.
  expect(chargedBranches(merged, [{ branch: "task/elsewhere", status: "failed" }], false)).toEqual(merged)
  expect(chargedBranches(merged, [], false)).toEqual(merged)
})

/** @failure settle() took "held" from the round's FIRST failing diagnostic but charged every failed branch, so in a mixed
 *   round a real failure was excused when a state-writer-stopped row came first, or a held close was charged
 *   (@dev/4 45228ffc). @level l1 @consumer Yrd post-merge attempt charge @testonly none */
it("holds only the branches whose own failing closes km refused as state-writer-stopped", () => {
  const stopped = `yrd-issues-provider-failed: close km bd close <key>: provider ended with exit 1: ${KM_WRITER_STOPPED}`
  const real =
    "yrd-issues-provider-failed: close km bd close <key>: provider ended with exit 1: km daemon is not running"
  const failed = ["task/held", "task/real", "task/both"]
  const actions = [
    { branch: "task/held", status: "failed", diagnostic: stopped },
    { branch: "task/real", status: "failed", diagnostic: real },
    { branch: "task/both", status: "failed", diagnostic: stopped },
    { branch: "task/both", status: "failed", diagnostic: real },
  ]
  expect(heldBranches(failed, actions, false)).toEqual(["task/held"])
  // Order never decides it: the real failure first holds the same branch only.
  expect(heldBranches(failed, [...actions].reverse(), false)).toEqual(["task/held"])
  // A whole-attempt failure names no branch, so it holds none.
  expect(heldBranches(failed, actions, true)).toEqual([])
  // The refusal quoted inside the provider command, not its reason, holds nothing.
  const quoted = `yrd-issues-provider-failed: close sh -c "echo state-writer-stopped: x": provider ended with exit 1: oops`
  expect(heldBranches(["task/held"], [{ branch: "task/held", status: "failed", diagnostic: quoted }], false)).toEqual(
    [],
  )
})

/** @failure A retired path is resolved as a whole and fails the round; or an id-form raw is re-resolved into something
 *   else (#39332). @level l1 @consumer Yrd post-merge close replay */
it("reads the issue id out of a path-form closing reference, and only out of one", () => {
  expect(issueIdOfReference("@tent/@yrd/39292-yrd-run-logs-and-check-dirs")).toBe("39292-yrd-run-logs-and-check-dirs")
  expect(issueIdOfReference("@i/10-yrd/39471-component-store-no-proof-names.md")).toBe(
    "39471-component-store-no-proof-names.md",
  )
  // Already an id, a bare number, or a path segment that starts with no number: nothing to retry with.
  expect(issueIdOfReference("issue-first")).toBeUndefined()
  expect(issueIdOfReference("39292")).toBeUndefined()
  expect(issueIdOfReference("@tent/@yrd/untracked")).toBeUndefined()
  expect(issueIdOfReference("")).toBeUndefined()
})

/** @failure A status listing opened every post-merge attempt ever written — 38 MB on a queue holding 13,917 (#38870).
 * @level l2 @consumer yrd ls read cost
 */
it("reads only post-merge attempts opened inside the listing's horizon, and never skips on an unreadable name", () => {
  const root = mkdtempSync(join(tmpdir(), "yrd-38870-post-merge-"))
  roots.push(root)
  mkdirSync(join(root, "post-merge"))
  const attempt = (diagnostic: string, providerId: string) =>
    JSON.stringify({
      issueActions: [
        {
          status: "failed",
          branch: "task/one",
          mergedEvent: "m1",
          mergeSha: "a".repeat(40),
          providerId,
          diagnostic,
        },
      ],
    })
  writeFileSync(join(root, "post-merge", "2026-10-24T08-57-45.354Z-old.json"), attempt("old failure", "p1"))
  writeFileSync(join(root, "post-merge", "2026-11-26T22-00-00.000Z-new.json"), JSON.stringify({ issueActions: [] }))
  writeFileSync(join(root, "post-merge", "hand-made.json"), attempt("unreadable name kept", "p2"))
  const notBefore = new Date("2026-11-26T00:00:00.000Z")
  expect(readPostMergeIssueDiagnostics(root, undefined, { notBefore }).map((row) => row.diagnostic)).toEqual([
    "unreadable name kept",
  ])
  expect(readPostMergeIssueDiagnostics(root).map((row) => row.diagnostic)).toEqual([
    "old failure",
    "unreadable name kept",
  ])
})

/**
 * @failure Startup recovery's settled mark lived only in the running service (hh 41249), so every restart re-asked
 *   the whole held backlog from its first event: ~650 held events on the dev queue needed ~409 budget passes, and a
 *   restart started that walk over (#42618).
 * @level l2 @consumer Yrd post-merge startup recovery across a restart @testonly none
 */
it("a restart resumes the startup sweep from the mark it kept, never re-asking a settled event (hh 42618)", async () => {
  const root = world()
  const asked = join(root, "receipt-asks.tsv")
  const receipt =
    'const fs=require("node:fs");const [status,key,log]=process.argv.slice(-3);fs.appendFileSync(log,key+"\\n");' +
    'const at=new Date().toISOString();console.log(JSON.stringify({status,key,...(status==="applied"?{at}:{asOf:at})}))'
  const fixture = await eventQueue((calls) => ({
    ...eventDeclared(calls),
    receipt: [process.execPath, "-e", receipt, "applied", "<key>", asked],
  }))
  const { repo, workdir, git, store } = fixture
  const diagnostics: string[] = []
  const io = {
    cwd: repo,
    stdout: () => {},
    stderr: (message: string) => diagnostics.push(message),
    localBranchProtections: null,
  }
  const options = { workdir, json: true as const, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW }
  const submitter = { name: "fixture", source: "explicit", launchIdentity: "fixture-author" } as const
  const expected: string[] = []
  for (const label of ["one", "two", "three"]) {
    const branch = `task/${label}`
    await submitChange(fixture, branch, `issue-${label}`, label, submitter)
    const head = (await git(["rev-parse", branch])).trim()
    expect(await coreQueueCommand(repo, io, { command: "merge", branch, submitter: "fixture" }, options)).toBe(0)
    recordStoppedEventWriter(workdir, `yrd-submitted-${head}`)
    const merged = await mergedIdOf(store, branch)
    recordStoppedEventWriter(workdir, merged)
    expected.push(`yrd-submitted-${head}`, merged)
  }
  const target = (await git(["rev-parse", "origin/main"])).trim()
  const context = {
    code: "code-oid",
    config: "config-oid",
    repo,
    queue: "main",
    target,
    base: target,
    merged: [],
    queueBranch: "main",
    remote: "origin",
    projectRoot: repo,
    startupEvents: { target, observedAt: Date.now() },
  }
  const settledBefore = async (): Promise<Set<string>> =>
    new Set(
      eventActionsIn(workdir)
        .filter((action) => action.recovery === true && action.status === "fulfilled")
        .map((action) => String(action.providerId)),
    )
  // The mark a completed pass wrote is exactly what a restart resumes from.
  const savedMark = (): Set<string> => {
    const path = join(workdir, "post-merge", "recovery.progress")
    if (!existsSync(path)) return new Set()
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { settled?: unknown }
    return new Set(Array.isArray(parsed.settled) ? parsed.settled.filter((key) => typeof key === "string") : [])
  }
  // One receipt read a pass, the way the dev queue's timed-out reads spent a pass: the sweep settles a few, then the
  // service stops. A restart keeps those marks, so the next service resumes instead of walking the backlog again.
  const stop = new AbortController()
  await using first = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    stop: stop.signal,
    launchEvent: testLauncher,
    issueEventClock: { ...NO_ATTEMPT_WINDOW, passBudgetMs: 1 },
    report: (message) => diagnostics.push(message),
    cleanup: async () => {},
  })
  first.nudge(context)
  try {
    await vi.waitFor(() => expect(existsSync(asked), diagnostics.join("\n")).toBe(true), { timeout: 30000 })
    await vi.waitFor(() => expect(savedMark().size).toBeGreaterThan(0), { timeout: 30000 })
  } finally {
    stop.abort()
  }
  await first[Symbol.asyncDispose]()
  const settled = [...savedMark()]
  expect(settled.length).toBeGreaterThan(0)
  expect(settled.length).toBeLessThan(expected.length)

  const restartStop = new AbortController()
  await using restarted = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    stop: restartStop.signal,
    launchEvent: testLauncher,
    issueEventClock: { ...NO_ATTEMPT_WINDOW, passBudgetMs: 1 },
    report: (message) => diagnostics.push(message),
    cleanup: async () => {},
  })
  restarted.nudge({ ...context, startupEvents: { target, observedAt: Date.now() } })
  try {
    await vi.waitFor(async () => expect((await settledBefore()).size).toBe(expected.length), { timeout: 45000 })
  } finally {
    restartStop.abort()
  }
  await restarted[Symbol.asyncDispose]()

  const counts = new Map<string, number>()
  for (const key of readFileSync(asked, "utf8").trim().split("\n").filter(Boolean)) {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  // A saved mark key names the opening (`submitted:<branch>:<opening>`) or the merged event (`merged:<opId>`); the
  // attempt rows it settled carry the provider op id the receipt log records.
  const opIdOf = new Map<string, string>()
  for (const action of eventActionsIn(workdir).filter((row) => row.recovery === true)) {
    const submitted = action.submitted as { event?: string } | undefined
    if (submitted?.event !== undefined) {
      opIdOf.set(`submitted:${String(action.branch)}:${submitted.event}`, String(action.providerId))
    }
    opIdOf.set(`merged:${String(action.providerId)}`, String(action.providerId))
  }
  for (const key of settled) {
    const opId = opIdOf.get(key)
    expect(opId, `the settled mark ${key} names an op id the record kept`).toBeDefined()
    expect(counts.get(opId!), `${key} settled before the restart`).toBe(1)
  }
}, 120000)

/**
 * @failure `<workdir>/post-merge/` was never pruned: 13,607 attempt records × 3 files back to 2026-11-19 on the dev
 *   queue, and every start walked all of them (#42618). A record is evidence only while recovery still owes its
 *   branch, so records past a stated age whose branches recovery no longer carries must go, and the rule be said.
 * @level l2 @consumer Yrd post-merge evidence directory growth @testonly none
 */
it("prunes post-merge records past the retention age, keeping only what recovery still needs (hh 42618)", async () => {
  const fixture = await eventQueue((calls) => eventDeclared(calls))
  const { repo, workdir, git, store } = fixture
  const directory = join(workdir, "post-merge")
  mkdirSync(directory, { recursive: true })
  const record = (status: string, branch: string, row: Record<string, unknown>): string =>
    JSON.stringify({
      status,
      startedAt: "2026-01-02T00:00:00.000Z",
      target: "old-target",
      bases: ["old-target"],
      cwd: repo,
      issueActions: [{ verb: "close", branch, mergedEvent: "", mergeSha: "a".repeat(40), providerId: "", ...row }],
    }) + "\n"
  const old = "2026-01-02T00-00-00.000Z"
  const goneName = `${old}-gone.json`
  const owedName = `${old}-owed.json`
  const freshName = `${new Date().toISOString().replaceAll(":", "-")}-fresh.json`
  // A settled close recovery no longer owes; a failed close recover() still carries; one inside the window.
  writeFileSync(join(directory, goneName), record("succeeded", "task/gone", { status: "fulfilled" }))
  writeFileSync(join(directory, goneName.replace(/\.json$/u, ".stdout.log")), "gone stdout\n")
  writeFileSync(join(directory, goneName.replace(/\.json$/u, ".stderr.log")), "gone stderr\n")
  writeFileSync(
    join(directory, owedName),
    record("failed", "task/owed", { status: "failed", diagnostic: "issuesProvider: resolve failed: still owed" }),
  )
  writeFileSync(join(directory, freshName), record("succeeded", "task/fresh", { status: "fulfilled" }))

  const reports: string[] = []
  await using runner = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    report: (message) => reports.push(message),
    cleanup: async () => {},
  })
  expect(runner.recover()).toEqual([expect.objectContaining({ branch: "task/owed" })])
  const names = readdirSync(directory)
  expect(names).not.toContain(goneName)
  expect(names).not.toContain(goneName.replace(/\.json$/u, ".stdout.log"))
  expect(names).not.toContain(goneName.replace(/\.json$/u, ".stderr.log"))
  expect(names).toContain(owedName)
  expect(names).toContain(freshName)
  expect(reports.join("\n")).toContain("post-merge evidence pruned: 1 record(s) older than 7 days")
}, 60000)

/**
 * @failure A give-up marker older than the retention age was pruned, so the next start rebuilt the branch's stale
 *   close from history and carried it again — the give-up was lost for good (#42618, @cto 04921b4b). The prune never
 *   weighs markers as candidates (@cto 04921b4b follow-up): this guards that a marker survives beside a pruned attempt.
 * @level l2 @consumer Yrd post-merge give-up marker across the retention prune @testonly none
 */
it("keeps an abandoned marker older than the retention age while pruning the attempt beside it (hh 42618)", async () => {
  const fixture = await eventQueue((calls) => eventDeclared(calls))
  const { repo, workdir, git, store } = fixture
  const directory = join(workdir, "post-merge")
  mkdirSync(directory, { recursive: true })
  const attemptName = "2026-01-02T00-00-00.000Z-settled.json"
  const marker = "2026-01-02T00-00-01.000Z-given-up.abandoned"
  writeFileSync(
    join(directory, attemptName),
    JSON.stringify({
      status: "succeeded",
      startedAt: "2026-01-02T00:00:00.000Z",
      target: "old-target",
      issueActions: [
        {
          verb: "close",
          branch: "task/gone",
          mergedEvent: "",
          mergeSha: "a".repeat(40),
          providerId: "",
          status: "fulfilled",
        },
      ],
    }) + "\n",
  )
  writeFileSync(
    join(directory, marker),
    JSON.stringify({
      status: "abandoned",
      abandonedAt: "2026-01-02T00:00:01.000Z",
      branch: "task/given-up",
      attempts: 3,
      reason: "refused three times",
      evidence: attemptName,
    }) + "\n",
  )
  const reports: string[] = []
  await using runner = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    report: (message) => reports.push(message),
    cleanup: async () => {},
  })
  expect(runner.recover()).toEqual([])
  const names = readdirSync(directory)
  expect(names, "a give-up record is never pruned").toContain(marker)
  expect(names).not.toContain(attemptName)
  expect(reports.join("\n")).toContain("post-merge evidence pruned: 1 record(s) older than 7 days")
}, 60000)

/**
 * @failure A record the start could not read was left out of the keep-set, so the retention prune could delete an
 *   older record of a branch that unreadable record still carried: recovery's evidence lost on a read error (hh 43532,
 *   no-silent-fallbacks 26031 red on main since e1eade55db57).
 * @level l2 @consumer Yrd post-merge retention prune after a failed record read @testonly none
 */
it("prunes nothing on a start where any record read failed, and says so (hh 43532)", async () => {
  const fixture = await eventQueue((calls) => eventDeclared(calls))
  const { repo, workdir, git, store } = fixture
  const directory = join(workdir, "post-merge")
  mkdirSync(directory, { recursive: true })
  const attemptName = "2026-01-02T00-00-00.000Z-settled.json"
  const unreadable = "2026-01-03T00-00-00.000Z-torn.json"
  writeFileSync(
    join(directory, attemptName),
    JSON.stringify({
      status: "succeeded",
      startedAt: "2026-01-02T00:00:00.000Z",
      target: "old-target",
      issueActions: [
        {
          verb: "close",
          branch: "task/gone",
          mergedEvent: "",
          mergeSha: "a".repeat(40),
          providerId: "",
          status: "fulfilled",
        },
      ],
    }) + "\n",
  )
  writeFileSync(join(directory, unreadable), "{ torn")
  const reports: string[] = []
  await using runner = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    report: (message) => reports.push(message),
    cleanup: async () => {},
  })
  expect(runner.recover()).toEqual([])
  const names = readdirSync(directory)
  expect(names, "an old record survives a start that could not read every record").toContain(attemptName)
  expect(reports.join("\n")).toContain(`post-merge evidence unavailable at ${join(directory, unreadable)}`)
  expect(reports.join("\n")).toContain("post-merge evidence not pruned: 1 record(s) could not be read")
  expect(reports.join("\n")).not.toContain("post-merge evidence pruned")
}, 60000)

/**
 * @failure closeMergedIssues recorded status: "succeeded" with zero close rows when a merged branch had no merged
 *   segment visible at read time, or left no retry route named when stop aborted the pass (hh 40858).
 * @level l2 @consumer Yrd post-merge close on not-yet-merged segment and aborted stop @testonly none
 */
it("records non-succeeded rows naming branch, reason, and retry route on not-yet-merged segment and aborted stop (hh 40858)", async () => {
  const fixtureRoot = world()
  const { repo, workdir, git, store } = await eventQueue((providerCalls) => ({
    ...eventDeclared(join(fixtureRoot, "event-calls")),
    resolve: ["sh", "-c", 'printf \'{"keys":["issue-40858"]}\\n\'', "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      'printf "%s\\t%s\\n" "$1" "$3" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
    ],
  }))
  const mainHead = (await git(["rev-parse", "origin/main"])).trim()
  const pendingBranch = "task/40858-pending-segment"
  await git(["checkout", "--quiet", "-b", pendingBranch, "origin/main"])
  writeFileSync(join(repo, "pending-40858.txt"), "pending segment change")
  await git(["add", "pending-40858.txt"])
  await git(["commit", "--quiet", "-m", "pending segment\n\nCloses: issue-40858"])
  await submit(git, "origin", {
    branch: pendingBranch,
    issue: "issue-40858",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  // Case 1: segment is opened (not yet merged at read time) when closeMergedIssues runs for pendingBranch.
  const reports: string[] = []
  const directory = join(workdir, "post-merge")
  {
    await using pendingRunner = createPostMerge({
      workdir,
      git,
      store,
      cwd: repo,
      launchEvent: testLauncher,
      issueEventClock: NO_ATTEMPT_WINDOW,
      report: (message) => reports.push(message),
      cleanup: async () => {},
    })
    pendingRunner.nudge({
      code: repo,
      config: "",
      repo: "origin",
      queue: "main",
      queueBranch: "main",
      projectRoot: repo,
      target: mainHead,
      merged: [pendingBranch],
    })
  }
  const pendingAttemptFile = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1)
  if (pendingAttemptFile === undefined) throw new Error("expected a post-merge attempt file for pending segment")
  const pendingAttempt = JSON.parse(readFileSync(join(directory, pendingAttemptFile), "utf8")) as {
    status: string
    issueActions?: Array<Record<string, unknown>>
  }
  expect(pendingAttempt.status, JSON.stringify(pendingAttempt)).not.toBe("succeeded")
  const pendingRow = (pendingAttempt.issueActions ?? []).find(
    (action) =>
      action.branch === pendingBranch && action.status === "unavailable" && action.reason === "no-merged-segment",
  )
  expect(pendingRow, JSON.stringify(pendingAttempt.issueActions)).toBeDefined()
  expect(String(pendingRow?.diagnostic ?? "")).toContain(pendingBranch)
  expect(String(pendingRow?.diagnostic ?? "")).toContain("no merged segment")
  expect(String(pendingRow?.diagnostic ?? "")).toMatch(/retr(y|ies)/iu)

  // Case 2: an aborted stop before closeMergedIssues settles pendingBranch records interrupted + retry route.
  const aborted = new AbortController()
  aborted.abort()
  {
    await using stoppedRunner = createPostMerge({
      workdir,
      git,
      store,
      cwd: repo,
      stop: aborted.signal,
      launchEvent: testLauncher,
      issueEventClock: NO_ATTEMPT_WINDOW,
      report: () => {},
      cleanup: async () => {},
    })
    stoppedRunner.nudge({
      code: repo,
      config: "",
      repo: "origin",
      queue: "main",
      queueBranch: "main",
      projectRoot: repo,
      target: mainHead,
      merged: [pendingBranch],
    })
  }
  const stoppedAttemptFile = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1)
  if (stoppedAttemptFile === undefined) throw new Error("expected a post-merge attempt file for aborted stop")
  const stoppedAttempt = JSON.parse(readFileSync(join(directory, stoppedAttemptFile), "utf8")) as {
    status: string
    issueActions?: Array<Record<string, unknown>>
  }
  expect(stoppedAttempt.status, JSON.stringify(stoppedAttempt)).toBe("interrupted")
  const stoppedRow = (stoppedAttempt.issueActions ?? []).find(
    (action) => action.branch === pendingBranch && action.status === "not-attempted",
  )
  expect(stoppedRow, JSON.stringify(stoppedAttempt.issueActions)).toBeDefined()
  expect(String(stoppedRow?.reason ?? "")).toContain("stop")
  expect(String(stoppedRow?.reason ?? "")).toMatch(/startup recovery retries/iu)
}, 60000)

/**
 * @failure hh 44099: Yrd startup recovery held duplicate same-head submissions as conflicting even after every
 *   conflicting opening had already ended (both cancelled, or withdrawn + merged), keeping a persistent withdraw/
 *   resubmit instruction in service health.
 * @level l2 (real Git event queue, real startup recovery via createPostMerge, synthetic provider scripts)
 * @consumer service-health heldIssueEvents and queue list post-merge diagnostics
 */
it("hh 44099: startup recovery ends terminal duplicate submissions without holding them, while keeping replacement submissions, live conflicts, and merged events", async () => {
  const root = world()
  const eventCalls = join(root, "event-calls.tsv")
  const fixture = await eventQueue((providerCalls) => ({
    ...eventDeclared(eventCalls),
    receipt: [
      process.execPath,
      "-e",
      'const key=process.argv.at(-1); console.log(JSON.stringify({status:"absent",key,asOf:new Date().toISOString()}))',
      "<key>",
    ],
    resolve: ["sh", "-c", 'printf \'{"keys":["%s"]}\\n\' "$1"', "resolve", "<raw>"],
    close: [
      "sh",
      "-c",
      'printf "%s\\n" "$1" >> "$4"; printf \'{"applied":true}\\n\'',
      "close",
      "<key>",
      "<reason>",
      "<id>",
      providerCalls,
    ],
  }))
  const { repo, workdir, git, store } = fixture
  const io = { cwd: repo, stdout: () => {}, stderr: () => {}, localBranchProtections: null }
  const merging = { workdir, json: true as const, launchEvent: testLauncher, issueEventClock: NO_ATTEMPT_WINDOW }

  // 1) Both-cancelled duplicate pair on oldHead + live replacement on replacementHead (#44099 specimen).
  await git(["fetch", "--quiet", "origin"])
  await git(["checkout", "--quiet", "-B", "feat/43878-f6-seams", "origin/main"])
  writeFileSync(join(repo, "f6-seams.txt"), "first cut")
  await git(["add", "f6-seams.txt"])
  await git(["commit", "--quiet", "-m", "feat: f6 seams\n\nRefs: issue-43878"])
  const oldHead = (await git(["rev-parse", "HEAD"])).trim()
  await submit(git, "origin", {
    branch: "feat/43878-f6-seams",
    submitter: "@dev/1",
    target: { remote: "origin", branch: "main" },
  })
  expect(await coreQueueCommand(repo, io, { command: "withdraw", branch: "feat/43878-f6-seams", by: "@dev/1" })).toBe(0)

  await git(["checkout", "--quiet", "-B", "feat/43878-f6-seams-2", oldHead])
  await submit(git, "origin", {
    branch: "feat/43878-f6-seams-2",
    submitter: "@dev/1",
    target: { remote: "origin", branch: "main" },
  })
  writeFileSync(join(repo, "f6-seams.txt"), "replacement cut")
  await git(["add", "f6-seams.txt"])
  await git(["commit", "--quiet", "-m", "feat: f6 seams replacement\n\nRefs: issue-43878"])
  const replacementHead = (await git(["rev-parse", "HEAD"])).trim()
  await submit(git, "origin", {
    branch: "feat/43878-f6-seams-2",
    submitter: "@dev/1",
    target: { remote: "origin", branch: "main" },
  })

  // 2) Withdrawn + merged different-submitter pair on mergedPairHead (hightea fix/44658-undo-total specimen).
  await git(["checkout", "--quiet", "-B", "fix/44658-undo-total", "origin/main"])
  writeFileSync(join(repo, "undo-total.txt"), "total reader")
  await git(["add", "undo-total.txt"])
  await git(["commit", "--quiet", "-m", "fix: undo total\n\nRefs: issue-44658"])
  const mergedPairHead = (await git(["rev-parse", "HEAD"])).trim()
  await submit(git, "origin", {
    branch: "fix/44658-undo-total",
    submitter: "@dev/20",
    target: { remote: "origin", branch: "main" },
  })
  expect(await coreQueueCommand(repo, io, { command: "withdraw", branch: "fix/44658-undo-total", by: "@dev/20" })).toBe(
    0,
  )
  await submit(git, "origin", {
    branch: "fix/44658-undo-total",
    submitter: "@chief",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])
  expect(
    await coreQueueCommand(
      repo,
      io,
      { command: "merge", branch: "fix/44658-undo-total", submitter: "@chief" },
      merging,
    ),
  ).toBe(0)

  // 3) Genuine live conflict pair on liveConflictHead (both openings stay open).
  await git(["fetch", "--quiet", "origin"])
  await git(["checkout", "--quiet", "-B", "feat/live-conflict-a", "origin/main"])
  writeFileSync(join(repo, "live-conflict.txt"), "shared head")
  await git(["add", "live-conflict.txt"])
  await git(["commit", "--quiet", "-m", "feat: live conflict\n\nRefs: issue-live"])
  const liveConflictHead = (await git(["rev-parse", "HEAD"])).trim()
  await submit(git, "origin", {
    branch: "feat/live-conflict-a",
    submitter: "@dev/1",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "-B", "feat/live-conflict-b", liveConflictHead])
  await submit(git, "origin", {
    branch: "feat/live-conflict-b",
    submitter: "@dev/1",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const target = (await readStatus(store, "main", "fix/44658-undo-total")).merge!
  const reports: string[] = []
  await using postMerge = createPostMerge({
    workdir,
    git,
    store,
    cwd: repo,
    launchEvent: testLauncher,
    issueEventClock: NO_ATTEMPT_WINDOW,
    report: (message: string) => reports.push(message),
    cleanup: async () => {},
  })
  postMerge.nudge({
    code: "code-oid",
    config: "config-oid",
    repo,
    queue: "main",
    target,
    base: target,
    merged: [],
    queueBranch: "main",
    remote: "origin",
    projectRoot: repo,
    startupEvents: { target, observedAt: Date.now() },
  })
  await postMerge[Symbol.asyncDispose]()

  const directory = join(workdir, "post-merge")
  const attemptFile = readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1)
  if (attemptFile === undefined) throw new Error("expected a post-merge attempt file")
  const attempt = JSON.parse(readFileSync(join(directory, attemptFile), "utf8")) as {
    issueActions?: Array<Record<string, unknown>>
  }
  const actions = attempt.issueActions ?? []

  // Terminal duplicate pairs settle as `ended` with disposition and NO withdraw/resubmit instruction.
  const oldPairRows = actions.filter((action) => action.providerId === `yrd-submitted-${oldHead}`)
  expect(oldPairRows).toHaveLength(2)
  for (const row of oldPairRows) {
    expect(row.status).toBe("ended")
    expect(row.outcome).toBe("conflict")
    expect(String(row.note ?? "")).toContain("cancelled")
    expect(String(row.note ?? "")).not.toMatch(/withdraw one and submit a new head/iu)
  }

  const mergedPairRows = actions.filter((action) => action.providerId === `yrd-submitted-${mergedPairHead}`)
  expect(mergedPairRows).toHaveLength(2)
  for (const row of mergedPairRows) {
    expect(row.status).toBe("ended")
    expect(row.outcome).toBe("conflict")
    expect(String(row.note ?? "")).toContain("cancelled")
    expect(String(row.note ?? "")).toContain("merged")
  }

  // Genuine live conflict stays held (2 rows); neither terminal pair counts as held.
  const held = heldIssueEvents(actions)
  expect(held.count).toBe(2)
  expect(
    actions.filter(
      (action) => action.providerId === `yrd-submitted-${liveConflictHead}` && action.status === "unavailable",
    ),
  ).toHaveLength(2)

  // Replacement head recorded its own submitted event, and fix/44658-undo-total's merged event still delivered.
  expect(
    actions.find((action) => action.providerId === `yrd-submitted-${replacementHead}`)?.status,
    JSON.stringify(actions),
  ).toBe("fulfilled")
  expect(
    actions.find(
      (action) =>
        action.branch === "fix/44658-undo-total" &&
        typeof action.providerId === "string" &&
        action.providerId.startsWith("yrd-merged-"),
    )?.status,
    JSON.stringify(actions),
  ).toBe("fulfilled")
}, 120000)
