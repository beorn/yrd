/**
 * @reach fs-walk <fixture-only: queue commands scan temporary remotes and workdirs>
 * @failure  A round beside or inside the service judges, merges, stops or reports a change wrongly: `yrd merge`,
 *           `yrd queue run`, a withdraw, a stopped line, or the health document the service leaves behind.
 * @level    l2 (a real remote and a clone under a temporary root; `coreQueueCommand` driven directly)
 * @consumer the queue operator, and every author whose change is in line
 */

import * as fs from "node:fs"
import { execFileSync } from "node:child_process"
import { shellQuote } from "git-super/shell-command"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { describe, expect, it, vi } from "vitest"
import { tryAcquireFlock } from "@bearly/flock"
import * as gitomic from "gitomic"
import * as removely from "removely"
import { openEvents } from "gitomic/events"
import {
  appendChangeEvent,
  changeInput,
  createEventQueue,
  createEventStore,
  createLocalEventStore,
  changesRef,
  parseQueueHealthDocument,
  queueRef,
  QUEUE_HEALTH_DOCUMENT,
  queueHealthExitCode,
  readConfig,
  readEventQueue,
  readEventOps,
  readRemoteCommit,
  readRunLog,
  readBranchHistory,
  readStatus,
  ROUND_LOCK,
  runId,
  setBranchIgnored,
  submit,
  selectionFor,
  writeQueueEvent,
  writeQueueOverride,
  writeFixesMainMark,
  writeQueueIntent,
  stageQueueIntent,
  readQueueIntent,
  listQueueIntents,
  notifiesAwaitingDrain,
  requestIntentDirectory,
  readLegacyWithdrawIntent,
  type QueueHealthDocument,
  type QueueRunOutcome,
} from "@yrd/queue-core"
import * as queueCore from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY } from "./support/yrd-entry.ts"
import { endingCode, firstScreen } from "../src/queue-core-commands.ts"
import { workdirOf } from "../src/workdir.ts"
import { readQueueHealth, SERVICE } from "../src/queue-health.ts"
import { readRunnerFacts } from "../src/watch-runner.ts"
import { resolveQueueLocation } from "../src/queue-location.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"
import { fillStatusStore } from "./support/status-store.ts"
import { capture } from "./support/capture.ts"
import {
  queueCommand,
  releaseFixtures,
  records,
  allCleanupRows,
  waitForEnvironmentCleanup,
  ageOpening,
  logRows,
  waitingFor,
  identity,
  type World,
  world,
  landed,
  undeclare,
  redeclare,
  gitlinkWorld,
  useQueueWorlds,
} from "./support/queue-world.ts"

vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()) }))
vi.mock("removely", async (original) => ({ ...(await original<typeof import("removely")>()) }))
vi.mock("git-super/worktree", async (original) => ({ ...(await original<typeof import("git-super/worktree")>()) }))
vi.mock("@yrd/queue-core", async (original) => ({ ...(await original<typeof import("@yrd/queue-core")>()) }))
vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))

useQueueWorlds()

// A selected event change must keep the watch open through every working phase.
describe("event watch selector endings", () => {
  it("waits through working phases and reports each ending", () => {
    for (const phase of ["queued", "verifying", "checking", "merging"] as const) {
      expect(endingCode([phase])).toBeUndefined()
    }
    expect(endingCode(["merged"])).toBe(0)
    expect(endingCode(["failed"])).toBe(1)
    expect(endingCode(["cancelled"])).toBe(1)
    expect(endingCode(["stuck"])).toBe(2)
    expect(endingCode(["merged", "checking"])).toBeUndefined()
  })

  it("draws no more lines than the terminal has and counts the rest", () => {
    const page = ["now", "waiting", "today", "yesterday", "before"].join("\n")
    expect(firstScreen(page, 5)).toBe("now\nwaiting\ntoday\n… 2 more lines; yrd list prints them all")
    for (const height of [6, undefined]) expect(firstScreen(page, height)).toBe(page)
  })
})

type ExecutionDocument<T> = { local: true; value: T } | { local: false; why: string }

/** The local execution read, narrowed the way a reader must before using it (#28522). */
function localExecution<T>(execution: ExecutionDocument<T>): T {
  if (execution.local !== true) throw new Error(execution.why)
  return execution.value
}

/** @failure A local request needs a queue consumer; the old synchronous submit tests cannot prove intake.
 * hh #41036 (@cto 2c18e11f): the refusal reaches an entry on failed alone, once an entry on both, and never one on neither.
 * @level l2 @consumer queue-run local intake and crash recovery
 */
it("consumes a staged local submit before picking and archives a named source refusal", async () => {
  const entry = (name: string, on: string) =>
    `  - ${name}:\n      on: [${on}]\n      run: cat >> "$YRD_TEST_NOTICES.${name}"\n`
  const w = await world(
    true,
    `key-check: echo "$YRD_BASE_SHA $YRD_CANDIDATE_SHA" >> "$YRD_REPO/../looked.txt"
notify:\n${entry("both", "submit-refused, failed")}${entry("failedonly", "failed")}${entry("neither", "merged")}  - flaky:
      on: [submit-refused]
      run: test -e "$YRD_TEST_NOTICES.up" && cat >> "$YRD_TEST_NOTICES.flaky"
  - closed:
      on: [submit-refused]
      run: exit 4
`,
  )
  const notices = join(dirname(w.work), "notifications.jsonl")
  const authorPath = join(dirname(w.work), "author")
  await w.git(["clone", "--quiet", w.work, authorPath])
  const author = gitIn(authorPath)
  await identity(author)
  await author(["checkout", "--quiet", "-b", "task/local-request"])
  writeFileSync(join(authorPath, "local.txt"), "authored locally\n")
  await author(["add", "local.txt"])
  await author(["commit", "--quiet", "-m", "local submission"])
  const head = (await author(["rev-parse", "HEAD"])).trim()
  const input = {
    intent: "submit" as const,
    queue: "main",
    branch: "task/local-request",
    head,
    authorPath,
    submitter: "@dev/2",
    uid: process.getuid!(),
    at: new Date().toISOString(),
  }
  const filed = writeQueueIntent(w.workdir, input)
  stageQueueIntent(filed.file)
  const missing = writeQueueIntent(w.workdir, { ...input, branch: "task/gone", authorPath: join(authorPath, "gone") })
  const run = capture(w.work)
  const env = { ...process.env, YRD_TEST_NOTICES: notices }
  const options = { workdir: w.workdir, populateReference: true, env, spawnDrain: () => {} }
  expect(await queueCommand(w.work, run.io, { command: "run" }, options), run.stderr()).toBe(0)
  expect(listQueueIntents(w.workdir)).toEqual([])
  expect(readQueueIntent(join(dirname(filed.file), ".settled", basename(filed.file)))).toMatchObject({
    intent: "submit",
    outcome: { kind: "submitted", head },
  })
  expect(readQueueIntent(join(dirname(missing.file), ".settled", basename(missing.file)))).toMatchObject({
    intent: "submit",
    outcome: { kind: "refused", reason: expect.stringContaining("not found at") },
  })
  const base = (await author(["rev-parse", "origin/main"])).trim()
  expect(readFileSync(join(dirname(w.work), "looked.txt"), "utf8")).toBe(`${base} ${head}\n`)
  expect(run.stderr()).toContain("task/gone")
  const heard = (name: string) =>
    (existsSync(`${notices}.${name}`) ? readFileSync(`${notices}.${name}`, "utf8").trim().split("\n") : [])
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { record: string })
      .filter((notice) => notice.record === "submit-refused")
  expect(heard("neither")).toEqual([])
  expect(heard("failedonly")).toHaveLength(1)
  const notifications = heard("both")
  expect(notifications).toEqual([
    expect.objectContaining({
      record: "submit-refused",
      change: `task/gone@${head}`,
      submitter: input.submitter,
      endingId: expect.stringContaining(basename(missing.file, ".json")),
      reason: expect.stringContaining("not found at"),
    }),
  ])
  expect(heard("flaky")).toEqual([])
  expect(notifiesAwaitingDrain(w.workdir).map((row) => row.entry)).toEqual(["flaky", "neither"])
  writeFileSync(`${notices}.up`, "")
  const drain = capture(w.work)
  expect(await queueCommand(w.work, drain.io, { command: "drain-notify" }, options)).toBe(0)
  expect(drain.stderr()).toBe("")
  expect(heard("flaky")).toEqual(notifications)
  expect((await w.git(["for-each-ref", "--format=%(refname)", changesRef("main", "task/gone")])).trim()).toBe("")
  const state = await readStatus(createEventStore(w.work, "origin", selectionFor(w.git)), "main", input.branch)
  expect(state.status).toBe("merged")
  expect((await author(["rev-parse", `refs/heads/${input.branch}`])).trim()).toBe(head)
})

it.each([
  ["the oldest request", undefined, "task/one", "task/two"],
  ["the marked request", "task/two", "task/two", "task/one"],
])("takes in every standing request in one round, %s first", async (_, marked, first, second) => {
  const w = await world()
  const authorPath = join(dirname(w.work), "author")
  await w.git(["clone", "--quiet", w.work, authorPath])
  const author = gitIn(authorPath)
  await identity(author)
  for (const [i, branch] of ["task/one", "task/two"].entries()) {
    await author(["checkout", "--quiet", "-b", branch, "origin/main"])
    writeFileSync(join(authorPath, `${String(i)}.txt`), "x\n")
    await author(["add", "."])
    await author(["commit", "--quiet", "-m", branch])
    const head = (await author(["rev-parse", "HEAD"])).trim()
    const at = new Date(Date.now() + i * 1000).toISOString()
    const uid = process.getuid!()
    writeQueueIntent(w.workdir, {
      intent: "submit",
      queue: "main",
      branch,
      head,
      authorPath,
      submitter: "@dev/2",
      uid,
      at,
    })
    if (branch === marked) {
      const mark = { kind: "fixes-main", queue: "main", branch, head, cures: "a live fault", by: "@dev/2", at } as const
      writeFixesMainMark(w.workdir, mark)
    }
  }
  const store = createEventStore(w.work, "origin", selectionFor(w.git))
  const round = async () => {
    const run = capture(w.work)
    expect(
      await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir, populateReference: true }),
      run.stderr(),
    ).toBe(0)
    return run.stderr()
  }
  const said = await round()
  const takenIn = said
    .split("\n")
    .filter((line) => line.startsWith("yrd: queued "))
    .map((line) => line.split(" ")[2])
  expect(takenIn).toEqual([first, second])
  expect((await readStatus(store, "main", first)).status).toBe("merged")
  expect((await readStatus(store, "main", second)).status).toBe("merged")
  await w.git(["fetch", "--quiet", "origin", "+refs/*:refs/seen/*"])
  const opened = await w.git(["log", "--format=%B", "--glob=refs/seen/*"])
  expect(opened).toContain('Submitter-Provenance: {"name":"@dev/2","source":"explicit"}')
  expect(listQueueIntents(w.workdir)).toEqual([])
})

/** @failure A local submit left in a non-owned queue workdir aborts every ordinary round.
 * @level l2 @consumer queue-run request intake
 * The owned-clone intake journey never exercises the refusal before the per-request handler.
 */
it("settles a local submit refused by a non-owned checkout and completes the queue round", async () => {
  const w = await world()
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const filed = writeQueueIntent(w.workdir, {
    intent: "submit",
    queue: "main",
    branch: "task/foreign-request",
    head,
    authorPath: w.work,
    submitter: "@dev/2",
    uid: process.getuid!(),
    at: new Date().toISOString(),
  })
  const run = capture(w.work)
  expect(await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir }), run.stderr()).toBe(0)
  expect(listQueueIntents(w.workdir)).toEqual([])
  expect(readQueueIntent(join(dirname(filed.file), ".settled", basename(filed.file)))).toMatchObject({
    outcome: { kind: "refused", reason: expect.stringContaining("needs the queue-owned clone") },
  })
  expect(run.stderr()).toContain("task/foreign-request")
  expect((await w.git(["rev-parse", "HEAD"])).trim()).toBe(head)
})

/** One committed task branch off main in the world's checkout, submitted to the queue; answers its head. */
async function submitTask(w: World, branch: string, file: string): Promise<string> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  writeFileSync(join(w.work, file), `${file}\n`)
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", file])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  const submitted = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      submitted.io,
      { branch, command: "submit", submitter: "@dev/2" },
      { workdir: w.workdir },
    ),
    submitted.stderr(),
  ).toBe(0)
  return head
}

/** A submit request as the command files it on the service's host, until the next round takes it in. */
function fileSubmit(w: World, branch: string, head: string, authorPath = w.work): string {
  const at = new Date().toISOString()
  const [uid, submitter] = [process.getuid!(), "@dev/2"]
  return writeQueueIntent(w.workdir, { intent: "submit", queue: "main", branch, head, authorPath, submitter, uid, at })
    .file
}

/** @failure #43240: a hand `yrd queue run` merged changes while the line was paused (@cto 9043a868).
 * @level l2 @consumer queue operator draining by hand under a pause
 * The pause tests drive `up` (which honored the pause) or resume before running; none ran a bare foreground round.
 */
it("a bare queue run on a paused line takes intake, picks nothing, and says who paused and how to land one", async () => {
  const w = await world()
  const paused = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      paused.io,
      { by: "@chief", command: "pause", reason: "main is red" },
      { workdir: w.workdir },
    ),
    paused.stderr(),
  ).toBe(0)
  const head = await submitTask(w, "task/one", "one.txt")

  const run = capture(w.work)
  run.io.formatYrdCommand = (argv) => `host-yrd ${argv.join(" ")}`
  expect(await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir }), run.stderr()).toBe(0)

  expect(await landed(w, head)).toBe(false)
  // @cto f00a7624: the round-level hold reads "held this round: <reason>", one shape for every hold.
  expect(run.stderr()).toMatch(
    /yrd: held this round: line paused by @chief at \S+: main is red; land one change with `yrd merge <branch>`/u,
  )
  expect(run.stderr()).toContain("host-yrd merge <branch>")
})

/** @failure #43240: under a pause only a NAMED round may land, and it lands that change and no other (@cto 9043a868).
 * @level l2 @consumer operator landing one change with `yrd merge` on a stopped line
 * The paused-run test proves a bare run picks nothing; this proves the named exemption survives and stays one change.
 */
it("yrd merge on a paused line lands the named change and leaves the rest queued", async () => {
  const w = await world()
  const paused = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      paused.io,
      { by: "@chief", command: "pause", reason: "main is red" },
      { workdir: w.workdir },
    ),
    paused.stderr(),
  ).toBe(0)
  const one = await submitTask(w, "task/one", "one.txt")
  const two = await submitTask(w, "task/two", "two.txt")

  const merged = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      merged.io,
      { branch: "task/one", command: "merge", submitter: "@dev/2" },
      { workdir: w.workdir },
    ),
    merged.stderr(),
  ).toBe(0)

  expect(await landed(w, one)).toBe(true)
  expect(await landed(w, two)).toBe(false)
  const listed = capture(w.work)
  expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
  expect(records(listed)[0]).toMatchObject({
    published: {
      changes: expect.arrayContaining([
        expect.objectContaining({ branch: "task/two", state: "queued" }),
        expect.objectContaining({ branch: "task/one", state: "merged" }),
      ]),
    },
  })
})

describe("yrd queue list, the table", () => {
  it("a direct target commit is named as unchecked by default and is a row in --all JSON and text (E5)", async () => {
    const w = await world()
    // The queue's history starts at its first record, so there is one change
    // before the direct merge: a queue that has judged nothing has no history
    // and reports nothing (direct.ts).
    await w.git(["checkout", "--quiet", "-b", "task/first", "main"])
    writeFileSync(join(w.work, "first.txt"), "first\n")
    await w.git(["add", "first.txt"])
    await w.git(["commit", "--quiet", "-m", "task/first"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/first",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    // The target moves around the queue: one commit after that, pushed.
    writeFileSync(join(w.work, "direct.txt"), "direct\n")
    await w.git(["add", "direct.txt"])
    await w.git(["commit", "--quiet", "-m", "direct.txt around the queue"])
    await w.git(["push", "--quiet", "origin", "main"])
    const direct = (await w.git(["rev-parse", "HEAD"])).trim()
    const sentence = `main moved around the queue at ${direct.slice(0, 12)} (direct.txt around the queue)`

    const compact = capture(w.work)
    expect(await queueCommand(w.work, compact.io, { command: "list" }, { workdir: w.workdir })).toBe(0)
    expect(compact.stdout()).not.toContain("→ direct")
    expect(compact.stdout()).toMatch(
      /^As of \d\d:\d\d · open changes and the last 24 hours · --all shows everything\s*$/mu,
    )
    const compactJson = capture(w.work)
    expect(await queueCommand(w.work, compactJson.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(compactJson)[0]?.scope).toContain("direct target commits were not checked; use --all for full scope")

    const asJson = capture(w.work)
    expect(
      await queueCommand(w.work, asJson.io, { command: "list", all: true }, { json: true, workdir: w.workdir }),
    ).toBe(0)
    const listed = records(asJson)[0] as Readonly<{ published: { changes: readonly Record<string, unknown>[] } }>
    expect(listed.published.changes).toMatchObject([
      { branch: "task/first", state: "queued" },
      { branch: "main", head: direct, reason: sentence, state: "direct" },
    ])

    const asText = capture(w.work)
    expect(await queueCommand(w.work, asText.io, { command: "list", all: true }, { workdir: w.workdir })).toBe(0)
    // On the page: its own row — the direct glyph and word in STATUS, TASK
    // leading with the commit's subject then the target branch (ia.md);
    // the sentence is the JSON's `reason`, above.
    const directLine = asText
      .stdout()
      .split("\n")
      .find((line) => line.includes("→ direct"))
    expect(directLine, asText.stdout()).toBeDefined()
    expect(directLine).toContain("direct.txt around the queue")
    expect(directLine).toMatch(/\bmain\b/u)
  })
})

/**
 * `queue run`, `queue up` and `queue list` on one stuck fixture (@i/10-yrd/24141).
 *
 * `run` used to forward `queueRun`'s exit code without ever naming what a
 * stuck round could not do about it; `up` and `list` already carried the same
 * information (the ladder for the first, the incident for the second). One
 * fixture, three commands, and every one of them must agree: the branch is
 * `task/stuck`, its state is `stuck`, and its cure is the same sentence
 * wherever it is read.
 */
/**
 * A setup that fails for as long as a fault marker exists.
 *
 * Deliberately NOT "fails the first N times": a round runs setup more than
 * once — a candidate's failure is re-run on the settled base to decide whose
 * failure it is — so a counting fixture encodes an implementation detail and
 * silently stops reproducing the fault when that detail changes. The fault is
 * a CONDITION here, exactly as a code host being unreachable is, and the test
 * clears the condition at the moment it wants to.
 */
/**
 * A setup that fails while its marker exists with a line that is NOT a
 * transport signature, so the queue reads a broken repository rather than an
 * outage: stuck, and never retried. Every run is counted, so a case can say
 * how many judgements the queue made.
 */
function brokenSetup(dir: string): Readonly<{ command: string; clear: () => void; runs: () => number }> {
  const marker = join(dir, "setup-broken")
  const counter = join(dir, "setup-runs.log")
  const script = join(dir, "broken-setup.sh")
  writeFileSync(marker, "the lockfile does not match\n")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `echo "$(pwd)" >> ${counter}`,
      `if [ -f ${marker} ]; then`,
      "  echo 'error: lockfile had changes, but lockfile is frozen' >&2",
      "  exit 1",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)
  return {
    command: script,
    clear: () => rmSync(marker, { force: true }),
    runs: () => {
      try {
        return readFileSync(counter, "utf8").split("\n").filter(Boolean).length
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0
        throw error
      }
    },
  }
}

function faultySetup(dir: string): Readonly<{ command: string; clear: () => void }> {
  const marker = join(dir, "code-host-unreachable")
  const script = join(dir, "faulty-setup.sh")
  writeFileSync(marker, "the code host is down\n")
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      `if [ -f ${marker} ]; then`,
      "  echo 'fatal: unable to access https://example.invalid/: The requested URL returned error: 504' >&2",
      "  exit 128",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  )
  chmodSync(script, 0o755)
  return { command: script, clear: () => rmSync(marker, { force: true }) }
}

describe("yrd queue show names the queue it read (@i/10-yrd/24050)", () => {
  it("an empty answer says which queue at which remote was read, on the page and in --json", async () => {
    const w = await world()
    await w.git(["checkout", "--quiet", "-b", "task/one", "main"])
    writeFileSync(join(w.work, "one.txt"), "one\n")
    await w.git(["add", "one.txt"])
    await w.git(["commit", "--quiet", "-m", "one"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/one",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })

    const page = capture(w.work)
    expect(await queueCommand(w.work, page.io, { command: "show", branch: "task/ghost" }, { workdir: w.workdir })).toBe(
      0,
    )
    const json = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        json.io,
        { command: "show", branch: "task/ghost" },
        { json: true, workdir: w.workdir },
      ),
    ).toBe(0)

    const shown = records(json)[0] as { queue?: unknown; published: { changes: unknown[] } }
    expect(shown.published.changes).toEqual([])
    expect(typeof shown.queue).toBe("string")
    expect(String(shown.queue)).toContain("main")
    // The same identity on the page as in the JSON, beside the branch it did not find.
    expect(`${page.stdout()}${page.stderr()}`).toContain(`no change for task/ghost on ${String(shown.queue)}`)

    // A found change carries the same top-level identity, so a reader never
    // has to look inside a row to learn what was queried.
    const found = capture(w.work)
    expect(
      await queueCommand(w.work, found.io, { command: "show", branch: "task/one" }, { json: true, workdir: w.workdir }),
    ).toBe(0)
    expect((records(found)[0] as { queue?: unknown }).queue).toBe(shown.queue)
  })
})

describe("yrd queue run, up and list agree on a stuck change (@i/10-yrd/24141)", () => {
  it("26175: names the same branch and cure whichever of the three commands reports it", async () => {
    const w = await world()
    // A setup that cannot reach its remote: it sticks the same way on every
    // judgement, retried once inside the round and then written, and that is
    // the ground the three commands must agree on. (This fixture once avoided an
    // unresolved check because a guard retired the second one; the andon removed
    // that guard, and the fixture keeps the fault whose cure text is literal.)
    const fault = faultySetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    await w.git(["checkout", "--quiet", "-b", "task/stuck", "main"])
    writeFileSync(join(w.work, "stuck.txt"), "stuck\n")
    await w.git(["add", "stuck.txt"])
    await w.git(["commit", "--quiet", "-m", "stuck"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/stuck",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    // setup-transport.ts's own literal, reproduced rather than imported: a
    // change here that silently drifts from its wording is exactly the
    // disagreement this test exists to catch.
    const cure = "nothing here is the change's fault: setup could not reach a remote"

    // AC1 + AC2: `run` takes the change, cannot get past it, ends 2, and
    // names the branch and the cure on stderr.
    const ranRun = capture(w.work)
    expect(await queueCommand(w.work, ranRun.io, { command: "run" }, { workdir: w.workdir })).toBe(2)
    // Pin the complete valid-incident line; normalize only fixture identities.
    expect(
      ranRun
        .stderr()
        .split("\n")
        .filter((line) => line.startsWith("yrd: stuck task/stuck:"))
        .map((line) =>
          line
            .replaceAll(dirname(w.work), "<root>")
            .replaceAll(/q-\d{8}T\d{9}Z-[0-9a-f]+/gu, "<run>")
            .replaceAll(/\b[0-9a-f]{40}\b/gu, "<head>")
            .replaceAll(/\b[0-9a-f]{12}\b/gu, "<commit>"),
        ),
    ).toEqual([
      "yrd: stuck task/stuck: setup stuck on candidate; settled base setup failed; setup stuck for <commit>: exit 128 (exit 128 is not a verdict); log <root>/queue/checks/task/stuck@<head>/<run>/attempt-2/submit/setup.log; http-5xx: fatal: unable to access https://example.invalid/: The requested URL returned error: 504 [yrd-setup-unreachable]; via: setup in yrd queue main [<run>]; evidence: <root>/queue/logs/<run>.jsonl; recorded guidance: nothing here is the change's fault: setup could not reach a remote (http-5xx), and the round's one retry could not either; once the remote answers, resume the queue; four ways out of the line: withdraw task/stuck (end the change), submit a replacement head for task/stuck that clears this reason (the same content sticks on the same ground), merge a queued fix (it runs alone on the stopped line, then task/stuck is judged once more), or resume the queue once it is repaired; until one of them, the line stays stopped; inspect: cd '<root>/work' && yrd 'queue' 'show' 'task/stuck' '--queue' '<root>/remote.git#main'; resume: cd '<root>/work' && yrd 'queue' 'resume' '--reason' '<why>' '--queue' '<root>/remote.git#main'; withdraw: cd '<root>/work' && yrd 'queue' 'withdraw' 'task/stuck' '--queue' '<root>/remote.git#main'; retry after repair: cd '<root>/work' && yrd 'merge' 'task/stuck' '--queue' '<root>/remote.git#main'",
    ])

    // AC3: `up`, pointed at the same still-stuck change, names the same branch
    // and the same cure.
    //
    // It does so without judging it again: `run` stopped the line (the andon,
    // operator 2026-09-16), so every `up` round HOLDS the stop, and the branch
    // and the cure arrive on the stop's own line and on the page. This block
    // once asserted exit 2, then (@i/10-yrd/24395) a backoff ladder climbing
    // across stuck rounds; both were the step-over written down. 24141's
    // subject — the three commands agreeing on the branch and the cure — is
    // what is asserted here.
    const ranUp = capture(w.work)
    const stop = new AbortController()
    const documents: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        ranUp.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterHealth: (document) => {
            documents.push(document)
            // Two rounds, so the second proves the first did not end the loop.
            if (documents.length === 2) stop.abort()
          },
        },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    expect(ranUp.stderr()).toContain("task/stuck")
    expect(ranUp.stderr()).toContain(cure)
    expect(documents.map((document) => document.state)).toEqual(["unhealthy", "unhealthy"])
    expect(documents[0]?.error?.cause).toContain("task/stuck")
    expect(documents[0]?.error?.resolution.join("\n")).toContain(cure)
    expect(documents[0]?.verdict).toEqual({ kind: "running" })
    // And the same document is on disk where the declared probe reads it.
    expect(await readQueueHealth(w.workdir, SERVICE)).toEqual(documents[1])

    // AC3: `list` already named this branch and this cure before `run` and
    // `up` did (this file's "renders one stored lossless incident" case); the
    // same fixture must show the identical code and cure through `list` too.
    const listed = capture(w.work)
    expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const document = records(listed)[0] as {
      published: { changes: readonly Record<string, unknown>[] }
      execution: ExecutionDocument<{ runs: readonly Record<string, unknown>[] }>
    }
    const rows = document.published.changes
    const row = rows.find((entry) => entry.branch === "task/stuck")
    expect(row, JSON.stringify(rows)).toMatchObject({ state: "stuck" })
    // The code and the cure are the run's recorded incident facts, carried by
    // execution, never a published row field.
    const stuckRun = localExecution(document.execution).runs.find((entry) => entry.branch === "task/stuck")
    const incident = stuckRun?.incident as { code?: string; next?: string } | undefined
    expect(incident?.code).toBe("yrd-setup-unreachable")
    expect(String(incident?.next)).toContain(cure)
  })
})

/**
 * @failure  A stuck change is stepped over by the service: the loop re-runs the
 *           fault on a backoff ladder, the page promises to clear itself when a
 *           round comes back clear, and a fault that clears by itself resumes
 *           the line with nobody having looked. The operator's ruling
 *           (2026-09-16) is the andon: STUCK means fail loud and fix — the line
 *           stops, the service stays up and pages, and only an act lifts it
 *           (@i/10-yrd/a-unattended/stuck-stops-the-line).
 * @level    l2 (a real remote and a clone under a temporary root; the loop driven
 *           directly, no process boundary)
 * @consumer the supervisor, which reads the declared health probe and pages on
 *           unhealthy-while-running without restarting · the seat that page wakes
 */
describe("a stuck change stops the line; the service stays up and pages (the andon, operator 2026-09-16)", () => {
  /** One change waiting in the line, so a round has something to merge. */
  async function oneChange(w: World, branch: string): Promise<string> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    return head
  }

  /** Catch the local clone up to a target the service has since advanced. */
  async function catchUp(w: World): Promise<void> {
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
  }

  /** @failure 24570: a timed-out check could be reported as a clock stall instead of the queue's stop page.
   * @level l2 @consumer the supervisor reading the service health document
   */
  it("a timed-out check stops the line and pages through the existing stop", async () => {
    const w = await world()
    await redeclare(w, "checks:\n  - hang:\n      on: [submit]\n      run: exec sleep 20\n      timeoutMs: 1000\n")
    const head = await oneChange(w, "task/hung-check")
    const stop = new AbortController()
    const documents: QueueHealthDocument[] = []
    const timeout = setTimeout(() => stop.abort(), 25_000)
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterHealth: (document) => {
              documents.push(document)
              if (document.error?.code === "queue-round-stuck") stop.abort()
            },
          },
          { json: true, workdir: w.workdir },
        ),
        run.stderr(),
      ).toBe(0)
    } finally {
      clearTimeout(timeout)
      stop.abort()
    }
    expect(records(run)[0]).toMatchObject({ exitCode: 2, stuck: ["task/hung-check"] })
    expect(documents.some((document) => document.error?.code === "queue-round-stuck")).toBe(true)
    const page = await readQueueHealth(w.workdir, SERVICE)
    expect(page).toMatchObject({
      state: "unhealthy",
      verdict: { kind: "running" },
      error: { code: "queue-round-stuck", cause: expect.stringContaining(`task/hung-check@${head}`) },
    })
  }, 40_000)

  // ACCEPTANCE: one round judges the stuck change and stops the line; every
  // later round holds it — no setup runs again, nothing is judged or merged —
  // while the process stays alive and the page stays open with the cures.
  it("one round judges the stuck change, later rounds hold the line, and the page names the cures", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    const head = await oneChange(w, "task/stuck")

    const run = capture(w.work)
    run.io.formatYrdCommand = (argv) => `host-selected ${argv.join(" ")}`
    const stdout = run.io.stdout
    run.io.stdout = (text) => {
      stdout(text)
      const outcome = JSON.parse(text) as { stuck?: unknown; log?: unknown }
      if (!Array.isArray(outcome.stuck) || outcome.stuck.length === 0 || typeof outcome.log !== "string") return
      // Corrupt the completed run's diagnostic before the CLI reads it back;
      // a valid writer fixture alone cannot exercise the malformed-record cure.
      const lines = readFileSync(outcome.log, "utf8").trimEnd().split("\n")
      writeFileSync(
        outcome.log,
        lines
          .map((line) => {
            const record = JSON.parse(line) as Record<string, unknown>
            return record.kind === "change" && record.decision === "stuck"
              ? JSON.stringify({ ...record, code: 7 })
              : line
          })
          .join("\n") + "\n",
      )
    }
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: (document) => {
          seen.push(document)
          // Three rounds: the one that stuck, and two intervals of holding.
          if (seen.length === 3) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )

    // Exit 0: the loop was STOPPED by the test, never ended by the fault.
    expect(exit, run.stderr()).toBe(0)
    // ONE judgement: the candidate's setup and its settled base's, and nothing after.
    expect(fault.runs()).toBe(2)
    const rounds = records(run)
    const selectedQueue = `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`
    const stuckLines = run
      .stderr()
      .split("\n")
      .filter((line) => line.startsWith("yrd: stuck task/stuck:"))
      .map((line) => line.replace(String(rounds[0]?.log), "<log>").replaceAll(selectedQueue, "<queue>"))
    // A whole line catches duplicated lift text and missing host-selected cures.
    expect(stuckLines).toEqual([
      "yrd: stuck task/stuck: not a string: code in this run's log (<log>); inspect: host-selected queue show task/stuck --queue <queue>; resume: host-selected queue resume --reason <why> --queue <queue>; withdraw: host-selected queue withdraw task/stuck --queue <queue>; retry after repair: host-selected merge task/stuck --queue <queue>",
    ])
    expect(rounds).toHaveLength(3)
    expect(rounds[0]).toMatchObject({ exitCode: 2, merged: [], stuck: ["task/stuck"] })
    for (const later of rounds.slice(1)) {
      expect(later).toMatchObject({
        merged: [],
        stuck: [],
        stopped: { ring: "pause", what: { cause: "stuck", change: { branch: "task/stuck", head } } },
      })
    }
    // THE PAGE, every round, and never one that promises to clear by itself.
    expect(seen.map((document) => document.state)).toEqual(["unhealthy", "unhealthy", "unhealthy"])
    for (const document of seen) {
      expect(document.verdict).toEqual({ kind: "running" })
      expect(document.error?.code).toBe("queue-round-stuck")
      expect(document.error?.cause).toContain(`task/stuck@${head}`)
      const body = document.error?.resolution.join("\n") ?? ""
      expect(body).toContain("withdraw task/stuck")
      expect(body).toContain("clears this reason")
      expect(body).toContain("resume the queue")
      expect(body).not.toContain(w.work)
      expect(body).not.toMatch(/clears on its own|next round|resets the spacing/u)
      expect(document.facts).toMatchObject({ stopped: { by: "yrd", cause: "stuck", change: `task/stuck@${head}` } })
      expect(document.facts?.stuckRounds).toBeUndefined()
    }
    expect(await readQueueHealth(w.workdir, SERVICE)).toEqual(seen.at(-1))
  })

  /**
   * @failure #38740: a resume lifted the stuck page while the loop slept, and
   * the round that then ran restated it — `queue health` read `queue-round-stuck`
   * for the merged change while the line was checking and merging. The page
   * must state the stop the round in force read, not the one its sleep carried.
   * @level l2 @consumer the supervisor reading the declared health probe
   */
  it("clears the stuck page from the stop the next round reads, not the one its sleep carried", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    // The check that runs only after the resume: it marks that the round is in
    // force, then holds it open long enough for the probe's own reading to be
    // taken while the line is working.
    const started = join(w.workdir, "slow-check-started")
    const slow = join(w.workdir, "slow-check.sh")
    writeFileSync(slow, ["#!/bin/sh", `touch '${started}'`, "sleep 1", ""].join("\n"))
    chmodSync(slow, 0o755)
    await redeclare(w, `setup: ${fault.command}\nchecks:\n  - slow:\n      run: ${slow}\n      timeoutMs: 30000\n`)
    await oneChange(w, "task/stuck")

    const run = capture(w.work)
    const stop = new AbortController()
    const safety = setTimeout(() => stop.abort(), 30_000)
    const documents: QueueHealthDocument[] = []
    /** The probe's own reading, taken while the resumed round is in force. */
    const samples: QueueHealthDocument[] = []
    let sampling = true
    const sampler = (async () => {
      while (sampling) {
        if (existsSync(started)) samples.push(await readQueueHealth(w.workdir, SERVICE))
        await delay(25)
      }
    })()
    let resume: Promise<unknown> | undefined
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 1,
            stop: stop.signal,
            heartbeatIntervalMs: 100,
            heartbeatGraceMs: 500,
            afterHealth: (document) => {
              documents.push(document)
              // The line stopped on the broken setup. Repair it and lift the
              // stop the way an operator does, while the loop sleeps.
              if (document.error?.code === "queue-round-stuck" && resume === undefined) {
                fault.clear()
                resume = writeQueueEvent(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", {
                  type: "resumed",
                  reason: "the setup's lockfile is repaired",
                  by: "@chief",
                  at: new Date(),
                })
              }
              // One round that ran after the resume ended with no page: the line moved.
              if (
                resume !== undefined &&
                document.error === undefined &&
                (document.facts?.flow as { roundOpen?: unknown } | undefined)?.roundOpen === undefined &&
                documents.some((entry) => entry.error?.code === "queue-round-stuck")
              ) {
                stop.abort()
              }
            },
          },
          { json: true, workdir: w.workdir },
        ),
        run.stderr(),
      ).toBe(0)
    } finally {
      sampling = false
      clearTimeout(safety)
      stop.abort()
      await sampler
      await resume
    }

    // The resume landed and the line moved: the change was judged again and merged.
    expect(
      records(run).some((outcome) => Array.isArray(outcome.merged) && outcome.merged.includes("task/stuck")),
      run.stderr(),
    ).toBe(true)
    expect(samples.length, run.stderr()).toBeGreaterThan(0)
    // THE PROBE, while that round was in force: no page, no stop. The stale
    // queue-round-stuck page and its "stopped by yrd" fact are exactly what a
    // reader saw while the line was checking and merging.
    expect(samples.filter((page) => page.error?.code === "queue-round-stuck")).toEqual([])
    expect(samples.filter((page) => page.facts?.stopped != null)).toEqual([])
    // And the round-end document states the line running.
    expect(documents.at(-1)?.error).toBeUndefined()
    expect(documents.at(-1)?.facts?.stopped).toBeNull()
  }, 40_000)

  /** @failure 25041: a process can die after writing the stuck change event and before writing its queue stop.
   * @level l2 @consumer Hab's yrd service and queue list
   */
  it("repairs a missing event stop on the first round after a stuck event", async () => {
    const w = await world(false)
    const target = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", target, config, new Date())
    const branch = "task/crash-gap"
    const head = await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    expect((await readEventOps(store, gitIn(w.work), "main", target)).stop).toBeUndefined()

    const first = capture(w.work)
    expect(await queueCommand(w.work, first.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(2)
    const pause = (await readEventOps(store, gitIn(w.work), "main", target)).stop
    expect(pause).toMatchObject({ cause: "stuck", change: { branch, head }, reason: "repair needed" })
    // #43240 (@cto 9043a868): a bare `queue run` no longer crosses the stop to re-judge the stuck change; the stop
    // holds it, as it holds the service, and the round says so. The repaired stop is still not written twice.
    const second = capture(w.work)
    expect(await queueCommand(w.work, second.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(second.stderr()).toContain(`held this round: line stuck on ${branch}`)
    expect((await readEventOps(store, gitIn(w.work), "main", target)).stop?.sha).toBe(pause?.sha)
  })

  // NO TIMER EVER RESUMES A STOPPED LINE. The fault clears while the line is
  // stopped, and the line stays stopped; `yrd queue resume` is the act, the
  // page clears on it, and the change merges in the round after.
  it("a fault that clears does not resume the line by itself; resume does, and the next round merges", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    await oneChange(w, "task/after-the-fault")

    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 1) fault.clear()
          if (seen.length === 3) {
            const resumed = capture(w.work)
            expect(
              await queueCommand(
                w.work,
                resumed.io,
                { by: "@chief", command: "resume", reason: "setup repaired" },
                { workdir: w.workdir },
              ),
            ).toBe(0)
          }
          if (document.state === "healthy") stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )

    expect(exit, run.stderr()).toBe(0)
    const states = seen.map((document) => document.state)
    expect(states.slice(0, 3), JSON.stringify(states)).toEqual(["unhealthy", "unhealthy", "unhealthy"])
    expect(states.at(-1)).toBe("healthy")
    // The cleared fault ran nothing while the line was stopped.
    expect(fault.runs()).toBeGreaterThanOrEqual(2)
    const rounds = records(run)
    const merged = rounds.filter((row) => Array.isArray(row.merged) && (row.merged as unknown[]).length > 0)
    expect(merged, run.stdout()).toHaveLength(1)
    expect(merged[0]?.merged).toEqual(["task/after-the-fault"])
    // Only after the resume: the three rounds before it held the line.
    expect(rounds.indexOf(merged[0]!)).toBeGreaterThanOrEqual(3)
  })

  // @failure 25041: waiting for a moved checkout can hide a stuck change from the service health reader.
  it("keeps pending stuck changes in health while waiting for a checkout", async () => {
    const w = await gitlinkWorld(false, false)
    const target = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", target, config, new Date())
    const branch = "task/stuck-before-checkout"
    await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    await writeQueueEvent(store, "main", { type: "paused", at: new Date(), by: "@chief", reason: "repair" })
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    const service = w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async (document) => {
          rounds += 1
          if (rounds !== 1) return
          expect(document.facts?.stuckChanges).toEqual([branch])
          await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
          await w.git(["commit", "--quiet", "-m", "target moves while the line is stuck"])
          await w.git(["push", "--quiet", "origin", "main"])
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("waiting for checkout"), { timeout: 20_000 })
      const waiting = JSON.parse(readFileSync(join(w.workdir, "service-health.json"), "utf8")) as QueueHealthDocument
      expect(rounds).toBe(1)
      expect(waiting.facts?.waitingForCheckout).toBe("submodule")
      expect(waiting.facts?.stuckChanges).toEqual([branch])
    } finally {
      stop.abort()
      await service
    }
  }, 60_000)

  /** @failure 25041: a stuck event change can have no legacy pause to resume.
   * @level l2 @consumer queue operator and Hab's yrd service
   */
  it("resumes a pre-cutover stuck event change without a legacy pause", async () => {
    const w = await world(false)
    const target = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", target, config, new Date())
    const branch = "task/stuck-without-pause"
    await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    expect((await readEventQueue(store, "main")).ops?.pause).toBeUndefined()

    const service = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        service.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterHealth: (document) => {
            seen.push(document)
            stop.abort()
          },
        },
        { json: true, workdir: w.workdir },
      ),
      service.stderr(),
    ).toBe(0)
    expect(seen[0]?.error?.resolution.join(" ")).toContain("resume the queue")

    const resumed = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        resumed.io,
        { by: "@chief", command: "resume", reason: "repaired" },
        { workdir: w.workdir },
      ),
      resumed.stderr(),
    ).toBe(0)
    const releaseEvents = await (await openEvents({ ...store, ref: queueRef("main") })).events({ limit: 1024 })
    expect(releaseEvents.slice(-2).map((event) => event.type)).toEqual(["paused", "resumed"])
    const after = capture(w.work)
    expect(await queueCommand(w.work, after.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(after)[0]).toMatchObject({ exitCode: 0, merged: [branch] })
  }, 60_000)

  // @failure 25041: a resume needlessly scans every change history and refuses a sound named stop.
  it("resumes the named stuck change without scanning an unrelated unreadable history", async () => {
    const w = await world()
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queueTip = (await readEventQueue(store, "main")).tip
    const branch = "task/readable-stuck"
    const head = await oneChange(w, branch)
    const submitted = await readStatus(store, "main", branch)
    if (submitted.tip === undefined) throw new Error("the submitted change has no event tip")
    const event = await appendChangeEvent(store, "main", branch, submitted.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })
    await writeQueueEvent(store, "main", {
      type: "paused",
      by: "yrd",
      cause: "stuck",
      change: { branch, head, event },
      reason: "repair needed",
      at: new Date(),
    })
    await (
      await openEvents({ ...store, ref: changesRef("main", "task/unreadable"), writer: "yrd" })
    ).append([changeInput("failed", { queueTip, at: new Date(), reason: "no opened event" })], { expect: null })
    const resumed = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        resumed.io,
        { by: "@chief", command: "resume", reason: "repaired" },
        { workdir: w.workdir },
      ),
      resumed.stderr(),
    ).toBe(0)
    expect(
      (await readEventOps(store, gitIn(w.work), "main", (await w.git(["rev-parse", "main"])).trim())).stop,
    ).toBeUndefined()
  }, 60_000)

  // What no round can fix still ends the service: a round that cannot even
  // read its queue has no change to stop the line on, so the loop has nothing
  // to hold and ends 2, which stays down and pages non-relaunchable.
  it("a round that cannot read its own queue ends the service with exit 2", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    let rounds = 0
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: () => {
          rounds += 1
          // A stray hook in the queue-owned hooks path: every later round refuses to start.
          if (rounds === 1) {
            mkdirSync(join(w.workdir, "hooks-disabled"), { recursive: true })
            writeFileSync(join(w.workdir, "hooks-disabled", "pre-push"), "#!/bin/sh\n")
          }
          if (rounds === 3) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(2)
    expect(rounds).toBe(1)
    expect(run.stdout()).toContain("hooks path")
  })

  // ACCEPTANCE (c), the NEGATIVE CONTROL. Exit 2 must survive for what no round
  // can fix. Without this, "the loop never exits" would be indistinguishable
  // from "the loop cannot exit", and a queue whose declaration is gone would
  // spin forever instead of paging non-relaunchable.
  it("still exits 2 when the target no longer carries a declaration", async () => {
    const w = await world()
    const run = capture(w.work)
    let rounds = 0
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        afterHealth: async () => {
          rounds += 1
          // The declaration goes away AFTER a first round has run, so the exit
          // is proved to come from the unreadable declaration and not from a
          // service that never started.
          if (rounds !== 1) return
          await catchUp(w)
          await undeclare(w)
        },
      },
      { workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(2)
    expect(rounds).toBe(1)
    expect(run.stdout()).toContain("no longer carries a .yrd.yml")
  })

  // A permanent exit states its detected cause in the service's last document.
  it("writes the unreadable declaration into the stopped row's last document", async () => {
    const w = await world()
    const run = capture(w.work)
    let rounds = 0
    await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        afterHealth: async () => {
          rounds += 1
          if (rounds !== 1) return
          await catchUp(w)
          await undeclare(w)
        },
      },
      { workdir: w.workdir },
    )
    expect(rounds).toBe(1)
    const left = await readQueueHealth(w.workdir, SERVICE)
    expect(left).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: { serviceExited: { kind: "declaration-unreadable", exitCode: 2 } },
    })
    expect(left.facts?.serviceExited).toMatchObject({ detail: expect.stringContaining("no longer carries a .yrd.yml") })
  })
})

/**
 * @failure  A stopped line refuses work, so a fix that would unstick it cannot
 *           even be queued behind the stop, and a plan of the shape "submit
 *           while stopped, resume when it lands" deadlocks. The operator's
 *           condition (2026-09-16): submits are accepted while the line is
 *           stopped IFF that causes no problem — so a submit runs no check, and
 *           the change is judged only once the stop lifts.
 * @level    l2 (a real remote and a clone; the commands driven directly)
 * @consumer every submitter whose change arrives while the line is stopped
 */
describe("a stopped line still takes work (the andon, operator 2026-09-16)", () => {
  it("a submit on a stuck-stopped line is accepted, echoes the stop, runs no check, and is judged once the stop lifts", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    for (const name of ["stuck", "late"]) {
      await w.git(["checkout", "--quiet", "-b", `task/${name}`, "main"])
      writeFileSync(join(w.work, `${name}.txt`), `${name}\n`)
      await w.git(["add", `${name}.txt`])
      await w.git(["commit", "--quiet", "-m", name])
      await w.git(["checkout", "--quiet", "main"])
    }
    const stuckHead = (await w.git(["rev-parse", "task/stuck"])).trim()
    const lateHead = (await w.git(["rev-parse", "task/late"])).trim()
    await submit(w.git, "origin", {
      branch: "task/stuck",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    const stuckRound = capture(w.work)
    const roundCommands: { argv: readonly string[]; cwd: string }[] = []
    stuckRound.io.cwd = dirname(w.work)
    stuckRound.io.formatYrdCommand = (argv, cwd) => {
      roundCommands.push({ argv, cwd })
      return "host-stuck-round-action"
    }
    expect(await queueCommand(w.work, stuckRound.io, { command: "run" }, { workdir: w.workdir })).toBe(2)
    // Pin the complete valid-incident line; normalize only fixture identities.
    expect(
      stuckRound
        .stderr()
        .split("\n")
        .filter((line) => line.startsWith("yrd: stuck task/stuck:"))
        .map((line) =>
          line
            .replaceAll(dirname(w.work), "<root>")
            .replaceAll(/q-\d{8}T\d{9}Z-[0-9a-f]+/gu, "<run>")
            .replaceAll(/\b[0-9a-f]{40}\b/gu, "<head>")
            .replaceAll(/\b[0-9a-f]{12}\b/gu, "<commit>"),
        ),
    ).toEqual([
      "yrd: stuck task/stuck: setup fail on candidate; settled base setup failed; setup fail for <commit>: exit 1; log <root>/queue/checks/task/stuck@<head>/<run>/attempt-1/submit/setup.log [yrd-setup-unusable]; via: setup in yrd queue main [<run>]; evidence: <root>/queue/logs/<run>.jsonl; recorded guidance: repair the queue setup, then resume the queue; four ways out of the line: withdraw task/stuck (end the change), submit a replacement head for task/stuck that clears this reason (the same content sticks on the same ground), merge a queued fix (it runs alone on the stopped line, then task/stuck is judged once more), or resume the queue once it is repaired; until one of them, the line stays stopped; inspect: host-stuck-round-action; resume: host-stuck-round-action; withdraw: host-stuck-round-action; retry after repair: host-stuck-round-action",
    ])
    const roundQueue = `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`
    for (const argv of [
      ["queue", "show", "task/stuck"],
      ["queue", "withdraw", "task/stuck"],
      ["merge", "task/stuck"],
      ["queue", "resume", "--reason", "<why>"],
    ]) {
      expect(roundCommands).toContainEqual({ argv: [...argv, "--queue", roundQueue], cwd: dirname(w.work) })
    }
    const judgedBefore = fault.runs()

    for (const dryRun of [true, false]) {
      const accepted = capture(w.work)
      const commands: { argv: readonly string[]; cwd: string }[] = []
      accepted.io.formatYrdCommand = (argv, cwd) => {
        commands.push({ argv, cwd })
        return "host-stuck-remedy"
      }
      expect(
        await queueCommand(
          w.work,
          accepted.io,
          { branch: "task/late", command: "submit", dryRun, submitter: "@dev/3" },
          { json: true, workdir: w.workdir },
        ),
        accepted.stderr(),
      ).toBe(0)
      // The echo: who stopped the line, why, and what lifts it.
      expect(records(accepted)[0]).toMatchObject({
        stopped: { by: "yrd", cause: "stuck", change: `task/stuck@${stuckHead}` },
      })
      expect(accepted.stderr()).toContain(`task/stuck@${stuckHead}`)
      expect(accepted.stderr()).toContain("recorded guidance:")
      expect(accepted.stderr()).toContain("host-stuck-remedy")
      const queue = `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`
      expect(commands).toContainEqual({ argv: ["queue", "withdraw", "task/stuck", "--queue", queue], cwd: w.work })
      expect(commands).toContainEqual({
        argv: ["queue", "resume", "--reason", "<why>", "--queue", queue],
        cwd: w.work,
      })
    }
    // Opened, and nothing more: no check ran at submit.
    expect(
      await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/late"),
    ).toMatchObject({
      commit: lateHead,
      status: "queued",
    })
    expect(fault.runs()).toBe(judgedBefore)

    // The stop lifts by an act — the stuck change withdrawn — and the late change is judged normally.
    fault.clear()
    expect(
      await queueCommand(
        w.work,
        capture(w.work).io,
        { branch: "task/stuck", by: "@chief", command: "withdraw" },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    const ran = capture(w.work)
    expect(await queueCommand(w.work, ran.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(ran)[0]).toMatchObject({ merged: ["task/late"], stuck: [] })
    const late = await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/late")
    expect(late.status).toBe("merged")
    expect(late.ending?.kind).toBe("merged")
  })

  it("list --json says stopped: null while the line runs, and names the stop while it is stopped", async () => {
    const w = await world()
    const fault = brokenSetup(w.workdir)

    const running = capture(w.work)
    expect(await queueCommand(w.work, running.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    expect(records(running)[0]).toHaveProperty("published.stopped", null)

    await redeclare(w, `setup: ${fault.command}\n`)
    await w.git(["checkout", "--quiet", "-b", "task/stuck", "main"])
    writeFileSync(join(w.work, "stuck.txt"), "stuck\n")
    await w.git(["add", "stuck.txt"])
    await w.git(["commit", "--quiet", "-m", "stuck"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/stuck",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    expect(await queueCommand(w.work, capture(w.work).io, { command: "run" }, { workdir: w.workdir })).toBe(2)

    const stuck = capture(w.work)
    expect(await queueCommand(w.work, stuck.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const stopped = (records(stuck)[0] as { published: { stopped: Record<string, unknown> } }).published.stopped
    expect(stopped).toEqual({ by: "yrd", cause: "stuck", change: `task/stuck@${head}`, since: expect.any(String) })
    expect(Number.isNaN(Date.parse(String(stopped.since)))).toBe(false)

    // An operator's stop names nobody's change.
    await queueCommand(w.work, capture(w.work).io, { by: "@chief", command: "resume" }, { workdir: w.workdir })
    await queueCommand(
      w.work,
      capture(w.work).io,
      { by: "@chief", command: "pause", reason: "inspecting" },
      { workdir: w.workdir },
    )
    const paused = capture(w.work)
    expect(await queueCommand(w.work, paused.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    expect((records(paused)[0] as { published: { stopped: unknown } }).published.stopped).toEqual({
      by: "@chief",
      cause: "operator",
      change: null,
      since: expect.any(String),
    })
  })
})

/**
 * @failure  The loop writes its document only when a round ENDS, so freshness
 *           rides on a round budget: a live round longer than the budget reads
 *           overdue, a dead writer's document is believed for the whole budget,
 *           a first round leaves no document at all, and nothing in the file says
 *           WHICH process wrote it — so the supervisor refuses or trusts a start
 *           on a document nobody may still be writing (@i/4-supervision/24523,
 *           D2 and D6 as refined, F1–F4).
 * @level    l2 (a real remote and a clone under a temporary root; the loop driven
 *           directly, every published document caught at the rename that
 *           publishes it)
 * @consumer hab, which decides from `facts.runner` whether a start may proceed
 *           and whether the child it spawned is ready · the page an overdue
 *           document opens
 */
describe("the service keeps its document fresh and names its writer (24523)", () => {
  /**
   * The heartbeat at test scale. The behaviour under test is the same at a
   * tenth of a second as at production's cadence, and a test that waited out
   * the real one would be deleted rather than fixed (the `relaunchWaitCapMs`
   * precedent).
   */
  const HEARTBEAT = { heartbeatIntervalMs: 100, heartbeatGraceMs: 500 } as const
  /** How long one write is believed: interval plus grace, and nothing else (F4). */
  const WINDOW = HEARTBEAT.heartbeatIntervalMs + HEARTBEAT.heartbeatGraceMs

  /** One health document as it was published, and whether the held round's setup had begun by then. */
  type Published = Readonly<{ at: number; document: QueueHealthDocument; setupStarted: boolean }>

  /**
   * Every health document the service publishes, in order, caught at the rename
   * that makes it the probe's: the writer stages the file, then renames it into
   * place. Sampling the file instead misses whatever the next write replaces
   * before the next look, and "every write carries X" is then a claim only
   * about the writes somebody happened to see.
   */
  async function publishedHealth(
    workdir: string,
    started?: string,
  ): Promise<Readonly<{ writes: readonly Published[]; [Symbol.dispose](): void }>> {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
    const path = join(workdir, "service-health.json")
    const writes: Published[] = []
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path) {
        writes.push({
          at: Date.now(),
          document: JSON.parse(actual.readFileSync(from, "utf8")) as QueueHealthDocument,
          setupStarted: started !== undefined && actual.existsSync(started),
        })
      }
      actual.renameSync(from, to)
    })
    return { writes, [Symbol.dispose]: () => rename.mockRestore() }
  }

  /** The same document, by its serialized form: what the probe reads is JSON. */
  function same(left: QueueHealthDocument | undefined, right: QueueHealthDocument | undefined): boolean {
    return JSON.stringify(left) === JSON.stringify(right)
  }

  /** What a heartbeat carries unchanged from the document it re-writes: everything but the clocks. */
  function stateOf(document: QueueHealthDocument | undefined): unknown {
    return {
      error: document?.error,
      schema: document?.schema,
      service: document?.service,
      state: document?.state,
      stopped: document?.facts?.stopped,
      verdict: document?.verdict,
    }
  }

  /**
   * hab's reader of a document's writer (`observedExternalOwner`), restated as
   * assertions because this package cannot import the host that vendors it: a
   * running verdict for this service, a pid that is a safe integer above 1,
   * `startedAt` and `lastTickAt` that both parse with `lastTickAt` at or after
   * `startedAt`, and a command that is not empty. Then D2's values: this
   * process, its own start from the runtime, the instant of this write, its argv.
   */
  function expectRunner(document: QueueHealthDocument | undefined): void {
    const why = JSON.stringify(document)
    expect(document?.service, why).toBe(SERVICE)
    expect(document?.verdict, why).toEqual({ kind: "running" })
    const runner = document?.facts?.runner as Record<string, unknown> | undefined
    expect(runner, `facts.runner is missing from ${why}`).toBeTypeOf("object")
    const { command, lastTickAt, pid, startedAt } = runner ?? {}
    expect(Number.isSafeInteger(pid) && (pid as number) > 1, why).toBe(true)
    expect(typeof startedAt === "string" && Number.isFinite(Date.parse(startedAt)), why).toBe(true)
    expect(typeof lastTickAt === "string" && Number.isFinite(Date.parse(lastTickAt)), why).toBe(true)
    expect(Date.parse(String(lastTickAt)) >= Date.parse(String(startedAt)), why).toBe(true)
    expect(typeof command === "string" && command.trim() !== "", why).toBe(true)
    expect(runner, why).toEqual({
      command: process.argv.join(" "),
      lastTickAt: document?.facts?.writtenAt,
      pid: process.pid,
      startedAt: new Date(performance.timeOrigin).toISOString(),
    })
  }

  /** A setup that holds its round open until the test releases it, and leaves a mark when it begins. */
  function heldSetup(dir: string): Readonly<{ command: string; started: string; release: () => void }> {
    const started = join(dir, "held-setup-started")
    const released = join(dir, "held-setup-released")
    const script = join(dir, "held-setup.sh")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        `echo "$(pwd)" >> ${started}`,
        ...waitingFor(`[ ! -f ${released} ]`, "held-setup: the test never released this round; giving up"),
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    return { command: script, started, release: () => writeFileSync(released, "released\n") }
  }

  /** One change waiting in the line, so a round has something to judge. */
  async function oneChange(w: World, branch: string): Promise<string> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    return head
  }

  /**
   * Two rounds over an empty line, with an explicit wake after observing an
   * idle heartbeat. The service stops after the second round.
   *
   * `roundEnds` holds the index of each round's own write. A round publishes
   * its document and hands it to `afterHealth` with nothing awaited between,
   * so the write just before the hook runs is that round's, whatever else the
   * document carries.
   */
  async function idleService(): Promise<
    Readonly<{
      exit: number
      stderr: string
      roundEnds: readonly number[]
      workdir: string
      writes: readonly Published[]
    }>
  > {
    const w = await world()
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const roundEnds: number[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 1,
        stop: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
        ...HEARTBEAT,
        afterHealth: () => {
          roundEnds.push(published.writes.length - 1)
          if (roundEnds.length === 2) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    let exit: number
    try {
      const wake = vi
        .waitFor(
          () => {
            expect(roundEnds, run.stderr()).toHaveLength(1)
            expect(published.writes.length, "heartbeat after the empty round").toBeGreaterThan(roundEnds[0]! + 1)
          },
          { timeout: 6_000 },
        )
        .then(() => queueCore.wakeQueue(w.workdir))
      exit = (await Promise.all([service, wake]))[0]
    } finally {
      stop.abort()
      await service
    }
    // The instrument, before anything is concluded from it: both rounds' own writes were caught.
    expect(
      roundEnds.filter((index) => index >= 0),
      run.stderr(),
    ).toHaveLength(2)
    // THE WRITER HAS STOPPED. Whatever is published from here on was written
    // by a loop that already returned (F2: the heartbeat is cleared on the way out).
    const written = published.writes.length
    await delay(3 * HEARTBEAT.heartbeatIntervalMs)
    expect(published.writes, "documents published after the loop returned").toHaveLength(written)
    return { exit, roundEnds, stderr: run.stderr(), workdir: w.workdir, writes: [...published.writes] }
  }

  it("publishes a new deadline at each merging step, even while State stays merging", async () => {
    const w = await world()
    await oneChange(w, "task/deadline-steps")
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: () => stop.abort(),
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    const merging = published.writes
      .map(({ document }) => ({ phase: document.facts?.runnerPhase, claim: document.facts?.runnerClaim }))
      .filter(
        ({ claim }) => typeof claim === "object" && claim !== null && "state" in claim && claim.state === "merging",
      )
    expect(merging.map(({ phase }) => phase)).toContain("publish")
    expect(merging.map(({ phase }) => phase)).toContain("merge")
    for (const { phase, claim } of merging) {
      expect(phase).toEqual(expect.any(String))
      expect(claim).toMatchObject({ since: expect.any(String), deadline: expect.any(String) })
      if (typeof claim !== "object" || claim === null || !("since" in claim) || !("deadline" in claim)) continue
      expect(Date.parse(String(claim.deadline)) - Date.parse(String(claim.since))).toBe(30 * 60_000)
    }
  }, 30_000)

  // T1 (D6 as refined). A round is held open for three staleness windows —
  // the test-scale stand-in for a round past ROUND_BUDGET_MS, which 31 of
  // 289 measured rounds were. Freshness comes from the writer writing, never
  // from a budget on how long a round may take.
  it("a round held open past its staleness window stays fresh while the heartbeat runs", async () => {
    const w = await world()
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: async (document) => {
          seen.push(document)
          // Round 1 found the line empty and ended at once. Round 2 gets a
          // change, and its setup holds it open until the test lets go.
          if (seen.length === 1) await oneChange(w, "task/long")
          else stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      const heldSince = Date.now()
      const readings: string[] = []
      while (Date.now() - heldSince < 3 * WINDOW) {
        const reading = await readQueueHealth(w.workdir, SERVICE)
        readings.push(reading.error?.code ?? reading.state)
        await delay(25)
      }
      expect(seen, "round 2 is still open").toHaveLength(1)
      // The instrument, before anything is concluded from it: round 1's own write was caught.
      expect(published.writes.filter((write) => write.at < heldSince).length, run.stderr()).toBeGreaterThan(0)
      // What the supervisor reads, at real time, for the whole hold: the loop's
      // own verdict, never overdue and never absent.
      expect(readings.filter((reading) => reading !== "healthy")).toEqual([])
      // And it is the heartbeat that keeps it so: documents keep being written
      // while no round ends, each carrying round 1's verdict unchanged.
      const beats = published.writes.filter((write) => write.at >= heldSince)
      expect(beats.length, "documents written while round 2 was held open").toBeGreaterThanOrEqual(2)
      for (const beat of beats) expect(stateOf(beat.document)).toEqual(stateOf(seen[0]))
      held.release()
      expect(await service, run.stderr()).toBe(0)
      expect(seen).toHaveLength(2)
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  /** @failure 29381: a real event ref move between inventory and fetch exited the service with 2.
   *          29386 moved the fresh re-inventory into the one reader, so a race shorter than the
   *          bound is re-read INSIDE the round — no read-failed round at all — and only a race that
   *          outlasts the bound still fails: a foreground run refuses, a service takes a read-failed
   *          round and retries at its next interval. The genuine-stop semantics are unchanged.
   *          33710: each exhausted round must retain its cause and moving refs in its own journal;
   *          stderr and current health alone lose the historical count when service output rotates.
   * @level l2 @consumer Hab supervisor and the submitter waiting for a fresh queue judgment */
  it.each([
    { command: "up", fault: "ref-race", moves: 4, mode: "recover" },
    { command: "run", fault: "ref-race", moves: 4, mode: "recover" },
    { command: "up", fault: "unrelated-error", moves: 4, mode: "refuse" },
    { command: "up", fault: "fetch-ref-race", moves: 4, mode: "recover" },
    { command: "up", fault: "fetch-ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-up" },
    { command: "run", fault: "fetch-ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-run" },
    { command: "up", fault: "ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-up" },
    { command: "run", fault: "ref-race", moves: Number.POSITIVE_INFINITY, mode: "exhaust-run" },
  ] as const)(
    "$command handles an inventory $fault (bound $moves) without weakening genuine stops",
    async ({ command, fault, moves: moveLimit, mode }) => {
      const w = await world()
      const branches = ["task/inventory-a", "task/inventory-b"]
      const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
      const remote = join(dirname(w.work), "remote.git")
      const tips: { ref: string; before: string; after: string }[] = []
      for (const branch of branches) {
        const head = await oneChange(w, branch)
        const queued = await readStatus(store, "main", branch)
        if (queued.tip === undefined) throw new Error("submitted fixture has no event tip")
        const after = await appendChangeEvent(store, "main", branch, queued.tip, {
          type: "verifying",
          at: new Date(),
          commit: head,
        })
        const ref = changesRef("main", branch)
        await w.git(["--git-dir", remote, "update-ref", ref, queued.tip, after])
        tips.push({ ref, before: queued.tip, after })
      }
      // 33449: move a real ref AFTER Gitomic's own advertisement, inside its native
      // fetch operation. The older ref-race rows only move before that operation.
      const moveCount = join(w.work, "fetch-race-count")
      const racingGit = join(w.work, "fetch-race-git")
      const nativeGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()
      const tip = tips[0]!
      writeFileSync(moveCount, "0")
      writeFileSync(
        racingGit,
        `#!/bin/sh
case " $* " in
  *" ls-remote "*)
    ${shellQuote(nativeGit)} "$@" || exit "$?"
    n=$(cat ${shellQuote(moveCount)})
    if [ "$n" -lt ${Number.isFinite(moveLimit) ? moveLimit : 1000000} ]; then
      if [ "$((n % 2))" -eq 0 ]; then next=${shellQuote(tip.after)}; old=${shellQuote(tip.before)}
      else next=${shellQuote(tip.before)}; old=${shellQuote(tip.after)}; fi
      ${shellQuote(nativeGit)} --git-dir ${shellQuote(remote)} update-ref ${shellQuote(tip.ref)} "$next" "$old" || exit "$?"
      echo "$((n + 1))" > ${shellQuote(moveCount)}
    fi
    ;;
  *) exec ${shellQuote(nativeGit)} "$@" ;;
esac
`,
      )
      chmodSync(racingGit, 0o755)
      const originalBackend = gitomic.createShellBackend
      let moves = 0
      let moving = Promise.resolve()
      using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
        const backend = originalBackend(options)
        const fetch =
          fault === "fetch-ref-race"
            ? originalBackend({ ...options, gitExecutable: racingGit }).fetchRefs
            : backend.fetchRefs
        if (fetch === undefined) throw new Error("fixture needs Gitomic native ref acquisition")
        return {
          ...backend,
          fetchRefs: async (...args: Parameters<typeof fetch>) => {
            const [, refs] = args
            // Cleanup and a round can acquire refs concurrently. Only the fixture's
            // native move injector is serial: two callers must not reuse one CAS turn.
            const previous = moving
            let releaseMove!: () => void
            moving = new Promise<void>((resolve) => {
              releaseMove = resolve
            })
            await previous
            try {
              if (fault === "fetch-ref-race") {
                try {
                  // Optional absent refs are valid inventory members. More than 256
                  // names select Gitomic's advertised, batched acquisition path.
                  if (typeof refs !== "string" && refs.includes(tips[0]!.ref)) {
                    // 42230: a caller's listing would stand in for Gitomic's own first advertisement, and this
                    // row moves the ref after THAT advertisement (33449); Gitomic lists for itself here. The
                    // caller-listing path has its own vendor row (gitomic multi.test.ts, hh 42230).
                    const { listed: _callerListing, ...ownAdvertisement } = args[3] ?? {}
                    return await fetch(
                      args[0],
                      [...refs, ...Array.from({ length: 257 }, (_, i) => `refs/yrd/main/changes/task/absent-${i}`)],
                      args[2],
                      ownAdvertisement,
                    )
                  }
                  if (backend.fetchRefs === undefined) throw new Error("fixture lost native fetch")
                  return await backend.fetchRefs(...args)
                } finally {
                  moves = Number(readFileSync(moveCount, "utf8"))
                }
              }
              if (moves < moveLimit && refs.includes(tips[0]!.ref)) {
                if (fault === "unrelated-error") throw new Error("unrelated inventory read failure")
                const tip = tips[moves % tips.length]!
                const forward = Math.floor(moves / tips.length) % 2 === 0
                await w.git([
                  "--git-dir",
                  remote,
                  "update-ref",
                  tip.ref,
                  forward ? tip.after : tip.before,
                  forward ? tip.before : tip.after,
                ])
                moves++
              }
            } finally {
              releaseMove()
            }
            return fetch(...args)
          },
        }
      })
      const stop = new AbortController()
      const deadline = setTimeout(() => stop.abort(), 20_000)
      const run = capture(w.work)
      const seen: QueueHealthDocument[] = []
      const outcomes: QueueRunOutcome[] = []
      const readFailures = (): readonly QueueHealthDocument[] =>
        seen.filter((document) => document.facts?.roundReadFailure !== undefined)
      let exit: YrdCliExitCode
      try {
        exit = await queueCommand(
          w.work,
          run.io,
          {
            command,
            intervalSeconds: 0,
            stop: stop.signal,
            afterHealth: (document) => {
              seen.push(document)
              // A permanently moving inventory never merges: stop once the failure is proven twice.
              if (mode === "exhaust-up" && readFailures().length >= 2) stop.abort()
            },
            afterRound: (outcome) => {
              outcomes.push(outcome)
              if (branches.every((branch) => outcomes.some((round) => round.merged.includes(branch)))) stop.abort()
            },
          },
          { json: true, workdir: w.workdir },
        )
      } finally {
        clearTimeout(deadline)
        stop.abort()
      }
      const diagnostic = `${run.stdout()}\n${run.stderr()}`
      if (mode === "exhaust-run" || mode === "exhaust-up") {
        const logs = join(w.workdir, "logs")
        const expectedJournals = mode === "exhaust-up" ? 2 : 1
        // 42502: the second read-failed round's journal is written by its own round end,
        // which under parallel load lands after queueCommand returns; wait for the writer
        // instead of reading the directory once.
        const readJournals = () =>
          readdirSync(logs)
            .filter((name) => name.startsWith("q-") && name.endsWith(".jsonl"))
            .map((name) => readRunLog(logs, name.slice(0, -".jsonl".length)))
        let journals = readJournals()
        await vi.waitFor(
          () => {
            journals = readJournals()
            expect(journals).toHaveLength(expectedJournals)
          },
          { timeout: 15_000, interval: 50 },
        )
        for (const journal of journals) {
          const failures = journal.filter((row) => row.subject === "round-read-failed")
          expect(failures).toHaveLength(1)
          expect(failures[0]).toMatchObject({
            kind: "warning",
            refs: [tips[fault === "fetch-ref-race" ? 0 : 1]!.ref],
            reason: expect.stringContaining("event refs moved after the selected inventory 8 times in a row"),
          })
          expect(String(failures[0]!.reason)).not.toContain("publication failed")
        }
      }
      if (mode === "refuse") {
        expect(diagnostic).toContain("unrelated inventory read failure")
        expect(exit, diagnostic).toBe(2)
        expect(outcomes).toHaveLength(0)
        return
      }
      if (mode === "exhaust-run") {
        // A foreground run has no next interval, so the exhausted re-read still refuses.
        expect(diagnostic).toContain("event refs moved after the selected inventory")
        expect(exit, diagnostic).toBe(2)
        expect(outcomes).toHaveLength(0)
        return
      }
      expect(exit, `${diagnostic}\nactual native ref moves: ${moves}`).toBe(0)
      if (mode === "recover") {
        // The bounded race is re-read inside the one reader: every move is consumed there, no round
        // ever reports a read failure, and the line still lands.
        expect(moves).toBe(4)
        expect(readFailures()).toEqual([])
        // Only the service loop states each round's outcome; a foreground run has no next round, so
        // its non-refusal (exit 0 above) is the evidence that the race was consumed inside it.
        if (command === "up") {
          expect(outcomes.flatMap((outcome) => outcome.merged)).toEqual(expect.arrayContaining(branches))
        } else {
          expect(outcomes).toEqual([])
        }
        return
      }
      // exhaust-up: the race outlasts the bound, so each round fails read-failed — counted on one
      // stable queue ref and named with the moving ref — while the service stays up and paced.
      const failed = readFailures()
      const failures = failed.map(
        (document) => document.facts?.roundReadFailure as { ref?: string; error?: string; count?: number } | undefined,
      )
      expect(failures.map((failure) => failure?.count)).toEqual([1, 2])
      expect(failures.map((failure) => failure?.ref)).toEqual([queueRef("main"), queueRef("main")])
      for (const failure of failures) expect(String(failure?.error)).toContain("event refs moved")
      expect(outcomes).toEqual([])
    },
    30_000,
  )

  // @failure 33946: reboot left an empty loose object in the queue's workdir clone while health looked healthy.
  // @level l2 @consumer existing queue service-health document; transport injection misses local object corruption.
  it("reports a stopped service and corruption cause when its local declaration object becomes unreadable", async () => {
    const w = await world()
    const oid = (await w.git(["rev-parse", "HEAD:.yrd.yml"])).trim()
    const objectPath = resolve(
      w.work,
      (await w.git(["rev-parse", "--git-path", `objects/${oid.slice(0, 2)}/${oid.slice(2)}`])).trim(),
    )
    const original = readFileSync(objectPath)
    const originalMode = statSync(objectPath).mode
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 20_000)
    const run = capture(w.work)
    let corrupted = false
    let corruptionError: unknown
    let exit: number | undefined
    let failure: unknown
    let published: QueueHealthDocument | undefined
    try {
      try {
        exit = await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterHealth: async (document) => {
              if (!corrupted && document.state === "healthy") {
                // Git stores loose objects read-only; only this private fixture is made writable.
                chmodSync(objectPath, originalMode | 0o200)
                writeFileSync(objectPath, "")
                corrupted = true
                try {
                  await w.git(["cat-file", "-p", oid])
                } catch (error) {
                  corruptionError = error
                }
              } else if (document.state === "unhealthy") {
                stop.abort()
              }
            },
          },
          { json: true, workdir: w.workdir },
        )
      } catch (error) {
        failure = error
      }
      published = parseQueueHealthDocument(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    } finally {
      clearTimeout(deadline)
      stop.abort()
      if (corrupted) writeFileSync(objectPath, original)
      chmodSync(objectPath, originalMode)
    }
    const diagnostic = `${run.stderr()}\n${run.stdout()}\n${failure instanceof Error ? failure.message : String(failure ?? "")}\n${JSON.stringify(published)}`
    expect(corrupted, diagnostic).toBe(true)
    expect(String(corruptionError), diagnostic).toMatch(/(?:object[^\n]*(?:empty|corrupt)|unable to read[^\n]*object)/i)
    expect(exit, diagnostic).toBe(2)
    expect(published, diagnostic).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: {
          kind: "declaration-unreadable",
          exitCode: 2,
          detail: expect.stringMatching(/object[^\n]*(?:empty|corrupt)/i),
        },
      },
    })
  }, 60_000)

  // @failure 33946: an ordinary round exception must not leave a healthy running document after exit 2.
  // @level l2 @consumer the stored queue health reader after a terminal round failure.
  it("records a stopped round-failed document when an ordinary round throws after a healthy round", async () => {
    const w = await world()
    const originalRun = queueCore.queueRun
    let rounds = 0
    using _round = vi.spyOn(queueCore, "queueRun").mockImplementation(async (options) => {
      if (++rounds === 2) throw new Error("fixture ordinary round failure")
      return originalRun(options)
    })
    const run = capture(w.work)
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
      },
      { json: true, workdir: w.workdir },
    )
    const health = parseQueueHealthDocument(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    expect(rounds, run.stdout()).toBe(2)
    expect(exit, run.stdout()).toBe(2)
    expect(health).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: {
          kind: "round-failed",
          exitCode: 2,
          detail: expect.stringContaining("fixture ordinary round failure"),
        },
      },
    })
  }, 60_000)

  // @failure 33946: corrupt staged event objects must not leave a failing publication loop healthy.
  // @level l2 @consumer Hab's queue health reader; transport throws do not exercise native corrupt-object failures.
  it("reports unhealthy during native publication object corruption and recovers after restoration", async () => {
    const w = await world()
    const branch = "task/object-recovery"
    const head = await oneChange(w, branch)
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const ref = changesRef("main", branch)
    const originals = new Map<string, { bytes: Buffer; mode: number }>()
    const errors: string[] = []
    const seen: QueueHealthDocument[] = []
    const stop = new AbortController()
    const deadline = setTimeout(() => stop.abort(), 20_000)
    const run = capture(w.work)
    let restored = false
    let resumed = false
    let failure: unknown
    let exit: number | undefined
    let finalHealth: QueueHealthDocument | undefined
    const restore = () => {
      for (const [path, original] of originals) {
        chmodSync(path, original.mode | 0o200)
        writeFileSync(path, original.bytes)
        chmodSync(path, original.mode)
      }
    }
    const originalBackend = gitomic.createShellBackend
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      if (publish === undefined) throw new Error("fixture needs Gitomic publish")
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          const update = updates.find((update) => update.ref === ref)
          if (!restored && update?.oid && updates.some((update) => update.ref === "refs/heads/main")) {
            const oid = update.oid
            const path = resolve(
              w.work,
              (await w.git(["rev-parse", "--git-path", `objects/${oid.slice(0, 2)}/${oid.slice(2)}`])).trim(),
            )
            if (!originals.has(path)) originals.set(path, { bytes: readFileSync(path), mode: statSync(path).mode })
            chmodSync(path, statSync(path).mode | 0o200)
            writeFileSync(path, "")
          }
          try {
            return await publish(repo, updates, remote)
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error))
            throw error
          }
        },
      }
    })
    try {
      try {
        exit = await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterHealth: async (document) => {
              seen.push(document)
              if (!restored && document.state === "unhealthy") {
                expect(await readStatus(store, "main", branch)).toMatchObject({
                  commit: head,
                  status: "stuck",
                  reason: expect.stringMatching(/object[^\n]*(?:empty|corrupt)/i),
                })
                expect(document.facts).toMatchObject({
                  stopped: { by: "yrd", cause: "stuck", change: `${branch}@${head}` },
                })
                restore()
                restored = true
              } else if (restored && !resumed) {
                expect(document.state).toBe("unhealthy")
                const repair = capture(w.work)
                expect(
                  await queueCommand(
                    w.work,
                    repair.io,
                    {
                      by: "@chief",
                      command: "resume",
                      reason: "private corrupt object restored",
                    },
                    { workdir: w.workdir },
                  ),
                  repair.stderr(),
                ).toBe(0)
                resumed = true
              } else if (resumed && document.state === "healthy") {
                stop.abort()
              }
            },
          },
          { json: true, workdir: w.workdir },
        )
      } catch (error) {
        failure = error
      }
      finalHealth = parseQueueHealthDocument(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    } finally {
      clearTimeout(deadline)
      stop.abort()
      restore()
    }
    const diagnostic = `${run.stderr()}\n${run.stdout()}\n${String(failure ?? "")}\n${JSON.stringify({ exit, finalHealth, errors, seen })}`
    expect(originals.size, diagnostic).toBeGreaterThan(0)
    expect(errors.join("\n"), diagnostic).toMatch(/object[^\n]*(?:empty|corrupt)/i)
    const unhealthy = seen.find((document) => document.state === "unhealthy")
    expect(unhealthy, diagnostic).toMatchObject({ state: "unhealthy", verdict: { kind: "running" } })
    expect(JSON.stringify(unhealthy), diagnostic).toMatch(/object[^\n]*(?:empty|corrupt)/i)
    expect(restored, diagnostic).toBe(true)
    expect(resumed, diagnostic).toBe(true)
    expect(exit, diagnostic).toBe(0)
    expect(seen.at(-1)?.state, diagnostic).toBe("healthy")
    expect(await readStatus(store, "main", branch), diagnostic).toMatchObject({
      commit: head,
      status: "merged",
      ending: { kind: "merged" },
    })
  }, 60_000)

  /** @failure 45460: a refused sweep was invisible even after the next heartbeat.
   * @level l2 @consumer Hab health probe and queue list/watch reader
   */
  it("shows the first refused sweep and last delivery in health and the listing until recovery", async () => {
    const w = await world()
    const journal = queueCore.notifyDrainLogPath(w.workdir)
    mkdirSync(dirname(journal), { recursive: true })
    const first = "2026-12-15T05:10:00.000Z"
    const again = "2026-12-15T05:12:00.000Z"
    const before = "2026-12-15T04:54:15.000Z"
    const after = "2026-12-15T07:06:07.000Z"
    const reason = "helper changed; restart test-queue"
    const append = (row: object) => fs.appendFileSync(journal, JSON.stringify(row) + "\n")
    append({ kind: "delivery", at: before, outcome: "delivered" })
    append({ kind: "receipt", at: before, reason: "x".repeat(70000) })
    append({ kind: "sweep-refused", at: first, reason })
    append({ kind: "sweep-refused", at: again, reason })
    append({ kind: "delivery", at: again, outcome: "failed" })
    const stop = new AbortController()
    const run = capture(w.work)
    const health: QueueHealthDocument[] = []
    const listings: string[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async () => {
          health.push(await readQueueHealth(w.workdir, SERVICE))
          const view = capture(w.work)
          expect(await queueCommand(w.work, view.io, { command: "list" }, { workdir: w.workdir })).toBe(0)
          listings.push(view.stdout().replace(/\s+/gu, " "))
          if (health.length === 3) return stop.abort()
          if (health.length === 2) {
            append({ kind: "sweep-refused", at: after, reason })
            append({ kind: "delivery", at: after, outcome: "failed" })
            append({ kind: "sweep", at: after, launchMs: 5 })
            return
          }
          append({ kind: "delivery", at: after, outcome: "delivered" })
          append({ kind: "sweep", at: after, launchMs: 5 })
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(health[0]).toMatchObject({
      state: "unhealthy",
      verdict: { kind: "running" },
      facts: { lastDelivery: before, lastSweep: { kind: "refused", at: again, since: first, reason } },
    })
    expect(listings[0]).toContain(`notices: last delivered ${before}`)
    expect(listings[0]).toContain(`notices stalled since ${first}`)
    expect(listings[0]).toContain("restart test-queue")
    expect(health[1]).toMatchObject({
      state: "healthy",
      facts: { lastDelivery: after, lastSweep: { kind: "ok", at: after } },
    })
    expect(listings[1]).toContain(`notices: last delivered ${after}`)
    expect(listings[1]).not.toContain("notices stalled")
    expect(health[2]?.facts?.lastDelivery).toBe(after)
    expect(listings[2]).not.toContain("restart test-queue")
  })

  /** @failure 25708: three unreadable publication witnesses killed the service while its health stayed stale.
   * @level l2 @consumer Hab health probe and queue list/watch reader
   */
  it("keeps the service alive through repeated failed remote-read rounds, pages once, and clears after recovery", async () => {
    const w = await world(false)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      commit,
      config,
      new Date(),
    )
    const branch = "task/read-recovery"
    await oneChange(w, branch)
    const ref = changesRef("main", branch)
    const originalBackend = gitomic.createShellBackend
    let failures = 0
    let unreadable = false
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      const listRefs = backend.listRefs
      if (publish === undefined || listRefs === undefined) {
        throw new Error("fixture needs Gitomic remote refs and publish")
      }
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          if (
            failures < 4 &&
            updates.some((update) => update.ref === ref) &&
            updates.some((update) => update.ref === "refs/heads/main")
          ) {
            failures++
            unreadable = true
            throw new Error("injected publication transport outage")
          }
          return publish(repo, updates, remote)
        },
        listRefs: async (repo, prefix, remote) => {
          if (unreadable && prefix === ref) {
            unreadable = false
            throw new Error("injected remote reread outage")
          }
          return listRefs(repo, prefix, remote)
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    const seen: QueueHealthDocument[] = []
    let listing = ""
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 3) {
            expect((await readRunnerFacts(w.workdir)).service).toMatchObject({
              kind: "beating",
              readFailure: { ref, error: "injected remote reread outage", count: 3 },
            })
            const view = capture(w.work)
            expect(await queueCommand(w.work, view.io, { command: "list" }, { workdir: w.workdir })).toBe(0)
            listing = `${view.stdout()}\n${view.stderr()}`
          }
        },
        afterRound: (outcome) => {
          expect(outcome.merged).toContain(branch)
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(failures).toBe(4)
    expect(seen.map((document) => (document.facts?.roundReadFailure as { count?: number } | undefined)?.count)).toEqual(
      [1, 2, 3, 4, undefined],
    )
    expect(seen.map((document) => document.state)).toEqual(["healthy", "healthy", "unhealthy", "unhealthy", "healthy"])
    expect(seen[2]?.error?.cause).toContain(ref)
    expect(seen[3]?.error?.code).toBe(seen[2]?.error?.code)
    expect(listing).toContain(ref)
    expect(listing).toContain("injected remote reread outage")
    const logs = readdirSync(join(w.workdir, "logs")).filter((name) => name.endsWith(".jsonl"))
    expect(
      logs.some((name) =>
        readFileSync(join(w.workdir, "logs", name), "utf8").includes('"subject":"round-read-failed"'),
      ),
    ).toBe(true)
  }, 60_000)

  /** @failure 25736: the first three event-chain retry exhaustions killed up before it read the line.
   * @level l2 @consumer Hab health probe and queue watch
   */
  it("keeps up alive and pages repeated event retry exhaustion before its first line reading", async () => {
    const w = await world(false)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", commit, config, new Date())
    const earlier = new Date(Date.now() - 3_600_000)
    await writeQueueOverride(
      store,
      "main",
      {
        kind: "off",
        check: "verify",
        until: new Date(Date.now() - 1_000),
        reason: "expired fixture",
        actor: { by: "operator", verified: true },
      },
      ["verify"],
      earlier,
    )
    const ref = queueRef("main")
    // An older refusal is real, but lies beyond the bounded journal window.
    // The service must name that uncertainty and still page after three new rounds.
    const marker = (await readEventQueue(store, "main")).tip
    const logs = join(w.workdir, "logs")
    mkdirSync(logs, { recursive: true })
    const oldAt = new Date(Date.now() - 3_600_000)
    const oldRun = runId(oldAt)
    writeFileSync(
      join(logs, `${oldRun}.jsonl`),
      `${JSON.stringify({ kind: "warning", run: oldRun, at: oldAt.toISOString(), subject: "cas-refused", ref, marker })}\n`,
    )
    const newer = Date.now() - 1_800_000
    for (let index = 0; index < 129; index++) {
      writeFileSync(join(logs, `${runId(new Date(newer + index * 1_000))}.jsonl`), "")
    }
    const originalBackend = gitomic.createShellBackend
    let refused = 0
    let hold = true
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true })
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      if (publish === undefined) throw new Error("fixture needs Gitomic publish")
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          if (hold && updates.some((update) => update.ref === ref)) {
            refused++
            vi.setSystemTime(Date.now() + 5_000)
            throw new gitomic.Conflict(`injected unchanged-tip refusal for ${ref}`, { refs: [ref] })
          }
          return publish(repo, updates, remote)
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    const seen: QueueHealthDocument[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 1) await delay(100)
          if (seen.length === 3) {
            expect((await readRunnerFacts(w.workdir)).service).toMatchObject({
              kind: "beating",
              flow: { casRefused: { ref, site: "expire-overrides", count: 3, budgetMs: 5_000 } },
            })
            hold = false
          }
        },
        afterRound: () => stop.abort(),
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(refused).toBeGreaterThanOrEqual(3)
    expect(seen).toHaveLength(4)
    expect(seen.map((document) => document.state)).toEqual(["healthy", "healthy", "unhealthy", "healthy"])
    expect(seen[2]?.error?.code).toBe("queue-line-stalled")
    expect((seen[2]?.facts?.flow as { stalledForMs?: number } | undefined)?.stalledForMs).toBeGreaterThanOrEqual(75)
    expect(seen[2]?.error?.cause).toContain("line not read this round")
    const firstRefusal = (seen[0]?.facts?.flow as { casRefused?: { firstAt?: string } } | undefined)?.casRefused
    const thirdRefusal = (seen[2]?.facts?.flow as { casRefused?: { firstAt?: string } } | undefined)?.casRefused
    expect(firstRefusal?.firstAt).toBeDefined()
    expect(thirdRefusal?.firstAt).toBe(firstRefusal?.firstAt)
    const refusalRows = readdirSync(logs)
      .filter((name) => name.startsWith("q-") && name.endsWith(".jsonl"))
      .flatMap((name) => readRunLog(logs, name.slice(0, -".jsonl".length)))
      .filter((row) => row.kind === "warning" && row.subject === "cas-refused" && row.site === "expire-overrides")
      .sort((a, b) => a.at.localeCompare(b.at))
    expect(refusalRows.map((row) => row.count)).toEqual([1, 2, 3])
    expect(refusalRows[0]).toMatchObject({
      windowBudget: "cas-history-journals",
      windowBudgetJournals: 128,
      windowExhausted: expect.stringMatching(/^q-/u),
    })
    expect(refusalRows[2]).toMatchObject({
      windowBudget: "cas-history-journals",
      windowBudgetJournals: 128,
      windowExhausted: expect.stringMatching(/^q-/u),
    })
    expect(run.stderr()).toContain("cas-history-journals budget (128 journals)")
    expect(seen[2]?.error?.cause).toContain("earlier refusals may lie beyond the cas-history-journals 128 files scan")
    expect(seen[2]?.facts?.flow).not.toHaveProperty("waiting")
    expect((seen[2]?.facts?.flow as { casRefused?: object } | undefined)?.casRefused).not.toHaveProperty("branch")
    expect(seen[3]?.facts?.flow).toHaveProperty("waiting")
    expect(seen[3]?.facts?.flow).not.toHaveProperty("casRefused")
    expect(run.stderr()).toContain("the service retries within 15 s")
  }, 60_000)

  /** @failure 25708: the read-failed retry must not turn unrelated runner faults into an endless healthy loop.
   * @level l2 @consumer Hab supervisor
   */
  it("keeps an unrelated thrown round error terminal", async () => {
    const w = await world()
    const hooks = join(w.workdir, "hooks-disabled")
    mkdirSync(hooks, { recursive: true })
    writeFileSync(join(hooks, "unexpected-hook"), "fixture\n")
    const run = capture(w.work)
    const exit = await queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0 },
      { json: true, workdir: w.workdir },
    )
    expect(exit).toBe(2)
    expect(run.stdout()).toContain("hooks-disabled")
    expect(run.stdout()).toContain("remove the named entries")
    expect(run.stdout()).toContain("another queue round")
    expect(run.stdout()).not.toContain("then run yrd queue run")
  })

  /** @failure A mirror-lock finalizer failure hides the original remote acquisition fault, or its own failure is swallowed.
   * @level l2 @consumer Hab-supervised queue command diagnostics
   * Two independently failing public owners are required: the ordinary terminal-error
   * control above cannot witness the finally path replacing a prior exit result.
   */
  it("retains the remote fault when status invalidation also fails", async () => {
    const w = await world()
    const remote = new Error(
      "git ls-remote failed (128): error: RPC failed; curl 92 HTTP/2 stream 5 reset by server (error 0x8 CANCEL)",
    )
    const finalizer = new Error("status stamp could not be invalidated: mirror repo.lock wait expired")
    const round = vi.spyOn(queueCore, "queueRun").mockRejectedValue(remote)
    const invalidation = vi.spyOn(queueCore, "invalidateMirrorStamp").mockRejectedValue(finalizer)
    const run = capture(w.work)
    try {
      await expect(
        queueCommand(w.work, run.io, { command: "up", intervalSeconds: 0 }, { json: true, workdir: w.workdir }),
      ).rejects.toBe(finalizer)
      expect(round).toHaveBeenCalledOnce()
      expect(invalidation).toHaveBeenCalledOnce()
      expect(run.stdout()).toContain(remote.message)
      expect(records(run)).toContainEqual(
        expect.objectContaining({ exitCode: 2, why: expect.stringContaining(remote.message) }),
      )
    } finally {
      invalidation.mockRestore()
      round.mockRestore()
    }
  })

  it("refreshes the status store and keeps yrd-refreshed-at after idle and merging up rounds (#42713)", async () => {
    const w = await world()
    const storePath = join(w.workdir, "repo")
    const stampPath = join(storePath, queueCore.MIRROR_REFRESHED_AT)
    const remote = (await w.git(["remote", "get-url", "origin"])).trim()
    const runOneUpRound = async () => {
      const stop = new AbortController()
      const run = capture(w.work)
      const code = await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 120,
          stop: stop.signal,
          afterRound: () => stop.abort(),
        },
        { workdir: w.workdir },
      )
      expect(code, run.stderr()).toBe(0)
    }

    await runOneUpRound()
    expect(existsSync(stampPath)).toBe(true)
    const idleInstant = queueCore.mirrorReadInstant(storePath)
    expect(idleInstant).toBeInstanceOf(Date)
    const idleStamp = JSON.parse(readFileSync(stampPath, "utf8")) as {
      asOf?: string
      remote?: string
      refspecs?: string[]
    }
    expect(idleStamp.asOf).toBe(idleInstant?.toISOString())
    expect(idleStamp.remote).toBe("origin")
    expect(queueCore.queueStatusRefspecs("main").every((ref) => idleStamp.refspecs?.includes(ref))).toBe(true)
    const idleList = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        idleList.io,
        { command: "list" },
        { json: true, workdir: w.workdir, localStatusStore: { path: storePath, transport: remote } },
      ),
      idleList.stderr(),
    ).toBe(0)
    expect(JSON.parse(idleList.stdout())).toMatchObject({
      source: "local",
      remote: "not refreshed",
      asOf: idleInstant?.toISOString(),
    })

    const branch = "task/42713-idle-stamp"
    await w.git(["checkout", "--quiet", "-b", branch, "origin/main"])
    writeFileSync(join(w.work, "42713.txt"), "stamp\n")
    await w.git(["add", "42713.txt"])
    await w.git(["commit", "--quiet", "-m", "add 42713"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["push", "--quiet", "origin", branch])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/19", target: { branch: "main", remote: "origin" } })
    await runOneUpRound()
    expect(existsSync(stampPath)).toBe(true)
    const mergedInstant = queueCore.mirrorReadInstant(storePath)
    expect(mergedInstant).toBeInstanceOf(Date)
    expect(mergedInstant!.getTime()).toBeGreaterThanOrEqual(idleInstant!.getTime())
    const localStore = createLocalEventStore(storePath, gitIn(w.work).selection)
    expect((await readBranchHistory(localStore, "main", branch)).history?.state).toMatchObject({
      status: "merged",
      commit: head,
    })
  })

  /** @failure 25946: a second change-ref write between the rival status and its selected history read
   * escaped as an unexpected round error and ended the supervised service with exit 2.
   * The discard must carry the second tip, not the stale status read before that write.
   * @level l2 @consumer Hab's yrd service
   */
  it("keeps up alive when a rival advances the change after its status read", async () => {
    const w = await world(false)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      commit,
      config,
      new Date(),
    )
    const branch = "task/rival-after-status"
    await oneChange(w, branch)
    const ref = changesRef("main", branch)
    const rivalStore = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const originalBackend = gitomic.createShellBackend
    let firstWrite = false
    let secondWrite = false
    let ignoredTip: string | undefined
    let resumedTip: string | undefined
    using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = originalBackend(options)
      const publish = backend.publish
      const readHistory = backend.readHistory
      if (publish === undefined || readHistory === undefined) {
        throw new Error("fixture needs Gitomic history and publish")
      }
      return {
        ...backend,
        publish: async (repo, updates, remote) => {
          if (!firstWrite && remote === "origin" && updates.some((update) => update.ref === ref)) {
            firstWrite = true
            await setBranchIgnored(rivalStore, { queue: "main", branch, by: "@chief", ignored: true, reason: "rival" })
            ignoredTip = (await readStatus(rivalStore, "main", branch)).tip
          }
          return publish(repo, updates, remote)
        },
        readHistory: async (repo, tips, options) => {
          const history = await readHistory(repo, tips, options)
          if (!secondWrite && ignoredTip !== undefined && tips.length === 1 && tips[0] === ignoredTip) {
            // The selected status still describes ignoredTip; the rival moves it before the next read.
            secondWrite = true
            await setBranchIgnored(rivalStore, { queue: "main", branch, by: "@chief", ignored: false })
            resumedTip = (await readStatus(rivalStore, "main", branch)).tip
          }
          return history
        },
      }
    })
    const stop = new AbortController()
    const run = capture(w.work)
    const exit = await queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, afterRound: () => stop.abort() },
      { json: true, workdir: w.workdir },
    )
    expect(firstWrite).toBe(true)
    expect(secondWrite).toBe(true)
    expect(resumedTip).toBeDefined()
    expect(resumedTip).not.toBe(ignoredTip)
    expect((await readStatus(rivalStore, "main", branch)).ignored).toBeUndefined()
    expect(exit, `${run.stderr()}\n${run.stdout()}`).toBe(0)
    expect(records(run)).toHaveLength(1)
    expect(records(run)[0]).toMatchObject({ exitCode: 0, merged: [], stuck: [] })
    // Since 57d0645e8 (41355) the round leases the change chain from prePick and does not re-read its history
    // before the push, so the rival is caught by that lease, never by a history-read warning: the round discards
    // the change at the rival's tip and up stays alive.
    const log = readRunLog(join(w.workdir, "logs"), String(records(run)[0]?.run))
    expect(log).toContainEqual(
      expect.objectContaining({ kind: "discarded", branch, reason: expect.stringContaining(`at ${resumedTip} while`) }),
    )
    expect(log.filter((row) => row.kind === "discarded" && row.branch === branch)).toHaveLength(1)
  }, 60_000)

  // 25669 row 2: an event round held open is named on each beat with the phase
  // its own journal says it is in, so `yrd queue health` says where it is.
  it("the beats of an open event round name its phase, from the round's own journal", async () => {
    const w = await world(false)
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      commit,
      config,
      new Date(),
    )
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: async (document) => {
          seen.push(document)
          if (seen.length === 1) await oneChange(w, "task/long")
          else stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      const heldSince = Date.now()
      const openOf = (document: QueueHealthDocument): unknown =>
        (document.facts?.flow as { roundOpen?: unknown } | undefined)?.roundOpen
      await vi.waitFor(
        () => {
          const beats = published.writes.filter((write) => write.at >= heldSince)
          expect(beats.map((beat) => openOf(beat.document)).at(-1), run.stderr()).toMatchObject({
            phase: expect.stringContaining("setup"),
          })
        },
        { timeout: 10_000 },
      )
      held.release()
      expect(await service, run.stderr()).toBe(0)
      // The round's end clears it: a closed round has no phase.
      expect(openOf(seen.at(-1) as QueueHealthDocument)).toBeUndefined()
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // 25669: the FIRST round after a start has no flow in the loop yet, and it is
  // the round the 09-24 cut-over stood still in. Its own journalled line makes
  // it judgeable: the beats state the waiting count and the phase it is in.
  // C8/33944: reader-only damage tests cannot prove the resident continues,
  // completes its real round, and starts again on the same damaged files.
  it("the first round survives journal damage, names it, and a fresh owner starts on the same files", async () => {
    const w = await world(false)
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      commit,
      config,
      new Date(),
    )
    await oneChange(w, "task/first")
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    let completedRun: string | undefined
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterRound: (outcome) => {
          completedRun = outcome.run
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      const heldSince = Date.now()
      await vi.waitFor(
        () => {
          const last = published.writes.filter((write) => write.at >= heldSince).at(-1)
          expect(last?.document.state, "the first owner's readiness is published").toBe("healthy")
          expect(last?.document.facts?.flow, run.stderr()).toMatchObject({
            oldestWaiting: { branch: "task/first" },
            roundOpen: { phase: expect.stringContaining("setup") },
            waiting: 1,
          })
        },
        { timeout: 10_000 },
      )
      const beforeDamage = await readRunnerFacts(w.workdir)
      const firstRun = beforeDamage.latest?.id
      const active = beforeDamage.latest?.activeStep
      expect(firstRun, "the real owner has opened its journal").toBeDefined()
      expect(active?.name, "the actual setup is still held").toContain("setup")
      const path = join(w.workdir, "logs", `${firstRun}.jsonl`)
      const original = readFileSync(path)
      let offset = 0
      const spans = original
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const start = offset
          offset += Buffer.byteLength(line) + 1
          return { start, end: offset, row: JSON.parse(line) as Record<string, unknown> }
        })
      const erased = spans.find((span) => span.row.kind === "queue")
      const survivor = spans.find(
        (span) => span.row.kind === active?.kind && span.row.name === active?.name && span.row.end === undefined,
      )
      expect(erased, "the writer supplies a non-header record to overwrite").toBeDefined()
      expect(survivor, "a later actual step, not a fabricated record, must survive").toBeDefined()
      expect(erased!.end).toBeLessThanOrEqual(survivor!.start)
      const damaged = Buffer.concat([original, Buffer.alloc(32)])
      damaged.fill(0, erased!.start, erased!.end)
      writeFileSync(path, damaged)
      expect(readFileSync(path).subarray(survivor!.start, survivor!.end)).toEqual(
        original.subarray(survivor!.start, survivor!.end),
      )
      const damagedSince = Date.now()
      const listed = capture(w.work)
      expect(
        await queueCommand(w.work, listed.io, { command: "list", all: true }, { json: true, workdir: w.workdir }),
        listed.stderr(),
      ).toBe(0)
      const document = records(listed)[0] as { execution: ExecutionDocument<unknown> }
      const diagnostic = JSON.stringify(localExecution(document.execution))
      expect(diagnostic, "the public queue read must name the damaged record").toContain("leading NUL bytes")
      expect(diagnostic).toContain(firstRun)
      await vi.waitFor(
        () => {
          const last = published.writes.filter((write) => write.at >= damagedSince).at(-1)
          expect(last?.document.state, "the damaged owner stays healthy while the real check is held").toBe("healthy")
          expect(last?.document.facts?.flow, run.stderr()).toMatchObject({
            roundOpen: { phase: expect.stringContaining("setup") },
          })
        },
        { timeout: 10_000 },
      )
      expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.name).toBe(active?.name)
      held.release()
      await vi.waitFor(() => expect(completedRun, "the damaged first round actually completes").toBe(firstRun), {
        timeout: 20_000,
      })
      expect(await service, run.stderr()).toBe(0)
      const restarted = capture(w.work)
      const nextStop = new AbortController()
      let freshRound: string | undefined
      let freshHealth: QueueHealthDocument | undefined
      try {
        expect(
          await queueCommand(
            w.work,
            restarted.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: nextStop.signal,
              afterHealth: (document) => {
                freshHealth = document
              },
              afterRound: (outcome) => {
                freshRound = outcome.run
                nextStop.abort()
              },
            },
            { json: true, workdir: w.workdir },
          ),
          restarted.stderr(),
        ).toBe(0)
        expect(freshRound, "the second owner produces a new round, not the first run's history").toBeDefined()
        expect(freshRound).not.toBe(firstRun)
        expect(freshHealth?.state, "the new owner's readiness is published").toBe("healthy")
      } finally {
        nextStop.abort()
      }
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // T2 (F4). ONE freshness rule for every write, event-driven and heartbeat
  // alike, so overdue means exactly one thing: the writer stopped writing.
  it("a writer that stops writing reads overdue only after interval plus grace, never before", async () => {
    const { exit, stderr, workdir, writes } = await idleService()
    expect(exit, stderr).toBe(0)
    for (const { document } of writes) {
      const declared = Date.parse(String(document.facts?.staleAfter)) - Date.parse(String(document.facts?.writtenAt))
      expect(declared, `staleAfter - writtenAt in ${JSON.stringify(document)}`).toBe(WINDOW)
    }
    // The document left on disk is the last one published: the probe below reads the writer's final word.
    const last = writes.at(-1)?.document
    expect(same(last, parseQueueHealthDocument(readFileSync(join(workdir, "service-health.json"), "utf8")))).toBe(true)
    const writtenAt = Date.parse(String(last?.facts?.writtenAt))
    const at = (ms: number) => new Date(writtenAt + ms)
    // Believed through the instant interval plus grace runs out...
    expect((await readQueueHealth(workdir, SERVICE, at(WINDOW))).error?.code).toBeUndefined()
    // ...and overdue the millisecond after, whatever the round budget says.
    expect((await readQueueHealth(workdir, SERVICE, at(WINDOW + 1))).error?.code).toBe("queue-round-overdue")
  }, 30_000)

  // T3 (@cto amendment 2). A stuck change stops the line and the service holds
  // it. Every document across the hold, heartbeats included, reads the stop and
  // pages it — never overdue, which would say the writer died.
  it("a stopped line reads stopped, never overdue, across a long hold, heartbeat writes included", async () => {
    const w = await world()
    // Publication is a separate boundary from the pure health builder: a
    // producer-local formatter must not bind the shared document to this clone.
    const viewer = join(dirname(w.work), "health-viewer")
    await gitIn(dirname(w.work))(["clone", "--quiet", w.work, viewer])
    const viewerHealth = join(viewer, "health")
    mkdirSync(viewerHealth)
    const fault = brokenSetup(w.workdir)
    await redeclare(w, `setup: ${fault.command}\n`)
    const head = await oneChange(w, "task/stuck")
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    run.io.formatYrdCommand = (argv, cwd) => `producer-host ${cwd} yrd ${argv.join(" ")}`
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const roundEnds: number[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        // Three seconds between holding rounds: idle time only a heartbeat
        // covers, since it outlasts the 1.6s window below. The grace is wider
        // than HEARTBEAT's so a loaded CI runner holding this in-process loop
        // for ~0.5s reads as a slow writer, not an overdue one (26352).
        intervalSeconds: 3,
        stop: stop.signal,
        heartbeatIntervalMs: HEARTBEAT.heartbeatIntervalMs,
        heartbeatGraceMs: 1_500,
        afterHealth: (document) => {
          seen.push(document)
          roundEnds.push(published.writes.length - 1)
          // The round that stuck, and two that hold the stop.
          if (seen.length === 3) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(seen.length, run.stderr()).toBeGreaterThan(0), { timeout: 20_000 })
      const bytes = readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8")
      expect(bytes, "published health must not contain the producing clone's command context").not.toContain(w.work)
      expect(bytes).not.toContain("producer-host")
      writeFileSync(join(viewerHealth, QUEUE_HEALTH_DOCUMENT), bytes)
      const remoteReading = await readQueueHealth(viewerHealth, SERVICE, new Date(String(seen[0]?.facts?.writtenAt)))
      expect(remoteReading.error?.code).toBe("queue-round-stuck")
      expect(remoteReading.error?.resolution).toEqual(seen[0]?.error?.resolution)
      expect(remoteReading.facts?.stopped).toEqual(seen[0]?.facts?.stopped)
      const heldSince = Date.now()
      const readings: QueueHealthDocument[] = []
      while (seen.length < 3) {
        readings.push(await readQueueHealth(w.workdir, SERVICE))
        await delay(25)
      }
      expect(await service, run.stderr()).toBe(0)
      expect(
        roundEnds.filter((index) => index >= 0),
        "the recorder caught every round's own write",
      ).toHaveLength(3)
      const stopped = { by: "yrd", cause: "stuck", change: `task/stuck@${head}`, since: expect.any(String) }
      expect(seen[0]?.error?.code).toBe("queue-round-stuck")
      expect(seen[0]?.facts?.stopped).toEqual(stopped)
      // The supervisor's reading, every 25ms of the hold: the stop's page, never an overdue one.
      expect(readings.length).toBeGreaterThan(0)
      expect([...new Set(readings.map((reading) => reading.error?.code ?? reading.state))]).toEqual([
        "queue-round-stuck",
      ])
      for (const reading of readings) expect(reading.facts?.stopped).toEqual(stopped)
      // The idle time was covered by heartbeats, and every one carried the stop.
      const beats = published.writes.filter((write, index) => write.at >= heldSince && !roundEnds.includes(index))
      expect(beats.length, "heartbeat documents published while the stopped line was held").toBeGreaterThanOrEqual(2)
      for (const beat of beats) expect(stateOf(beat.document)).toEqual(stateOf(seen[0]))
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // T4, the loop's own writes (D2). hab decides from `facts.runner` whether a
  // start may proceed; a document without it reads as absent identity, which
  // is today's conflict. The start, each heartbeat and each round's end name
  // their writer.
  it("every document names its writer in hab's shape: the start, each heartbeat, each round end", async () => {
    const { exit, roundEnds, stderr, writes } = await idleService()
    expect(exit, stderr).toBe(0)
    for (const { document } of writes) expectRunner(document)
    // Not vacuously: each kind of write was among them.
    const [firstRoundEnd = -1] = roundEnds
    expect(firstRoundEnd, "documents published before round 1 ended").toBeGreaterThan(0)
    expect(
      writes.length - firstRoundEnd - roundEnds.length,
      "heartbeat documents published after round 1 ended",
    ).toBeGreaterThan(0)
  }, 30_000)

  /**
   * A relaunch that waits for a checkout which does not come: the target
   * records b, the runtime's own checkout stays at a, and the stall alarm fires
   * on a 50ms cap. Once it has, the checkout lands and the loop exits 0.
   */
  async function stalledRelaunch(): Promise<Readonly<{ exit: number; output: string; writes: readonly Published[] }>> {
    const w = await gitlinkWorld()
    await w.git(["update-index", "--cacheinfo", "160000", w.b, "submodule"])
    await w.git(["commit", "--quiet", "-m", "target records b, checkout does not follow"])
    await w.git(["push", "--quiet", "origin", "main"])
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const service = w.command(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        relaunchWaitCapMs: 50,
        ...HEARTBEAT,
        afterRound: () => stop.abort(),
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(run.stdout()).toContain("relaunch-wait-stalled"), { timeout: 8000 })
      const waitingAt = Date.now()
      const writesBeforeHold = published.writes.length
      // The checkout is deliberately unchanged for two belief windows. This
      // checks the wait's heartbeat, separately from cleanup after exit decision.
      await delay(2 * WINDOW)
      const duringWait = published.writes.slice(writesBeforeHold)
      expect(duringWait.length, "health publications continue while the checkout is unchanged").toBeGreaterThan(1)
      const latest = duringWait.at(-1)?.document
      for (const { document } of duringWait) {
        expect(document.facts).toMatchObject({
          waitingForCheckout: "submodule",
          waitingTarget: w.b,
          waitingCheckoutHead: w.a,
        })
      }
      expect(Date.parse(String(latest?.facts?.writtenAt))).toBeGreaterThan(waitingAt)
      expect(Date.parse(String(latest?.facts?.staleAfter))).toBeGreaterThan(Date.now())
      const sub = gitIn(join(w.work, "submodule"))
      await sub(["fetch", "--quiet", "origin", "main"])
      await sub(["checkout", "--quiet", w.b])
      const exit = await service
      return { exit, output: `${run.stdout()}\n${run.stderr()}`, writes: [...published.writes] }
    } finally {
      stop.abort()
      await service.catch(() => undefined)
    }
  }

  // T4, the relaunch wait's writes (D2). The wait replaces a round and writes
  // its own documents — the announcement and the stall page — and a start gate
  // reading either must find the writer named there too.
  it("the relaunch wait's documents, the announcement and the stall page, name their writer too", async () => {
    const { exit, output, writes } = await stalledRelaunch()
    expect(exit, output).toBe(0)
    const announced = writes.filter(
      ({ document }) => document.state === "healthy" && document.facts?.waitingForCheckout === "submodule",
    )
    const stalled = writes.filter(({ document }) => document.error?.code === "queue-relaunch-stalled")
    expect(announced.length, "relaunch-wait announcements published").toBeGreaterThan(0)
    expect(stalled.length, "relaunch-stalled pages published").toBeGreaterThan(0)
    expect(String(stalled[0]?.document.error?.cause ?? "")).toContain("next landing tick")
    for (const { document } of writes) expectRunner(document)
  }, 30_000)

  // F3. The stall page is the one document that never said whether the line is
  // stopped, and the stop fact is always present precisely so that its absence
  // can never be read as running (pause.ts `stopFact`). It carries the last
  // known stop, which on a line nothing stopped is none.
  it("the relaunch-stalled page carries the stop fact, like every other document", async () => {
    const { exit, output, writes } = await stalledRelaunch()
    expect(exit, output).toBe(0)
    const stalled = writes.filter(({ document }) => document.error?.code === "queue-relaunch-stalled")
    expect(stalled.length, "relaunch-stalled pages published").toBeGreaterThan(0)
    for (const { document } of stalled) expect(document.facts, JSON.stringify(document)).toHaveProperty("stopped", null)
  }, 30_000)

  // 31335. A test that times out leaves its loop running; vitest then runs afterEach, which used to delete the
  // fixture root under it. The loop journaled into the missing root and printed "could not journal warning", so the
  // output guard reported the same test a second time. Cleanup must stop the loop before the root goes.
  /** @failure Fixture cleanup deleted a root a still-running service journals into. @level l2 */
  it("fixture release stops a still-running service before deleting its root, so it writes nothing after", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    let firstHealth!: () => void
    const healthy = new Promise<void>((resolve) => (firstHealth = resolve))
    let settled = false
    const service = queueCommand(
      w.work,
      run.io,
      { command: "up", intervalSeconds: 0, stop: stop.signal, ...HEARTBEAT, afterHealth: () => firstHealth() },
      { json: true, workdir: w.workdir },
    ).finally(() => {
      settled = true
    })
    await healthy
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      // What afterEach runs when this test's own body has timed out: the test never aborted its stop.
      await releaseFixtures()
      const writtenDuringRelease = stderr.mock.calls.map(([chunk]) => String(chunk)).join("")
      expect(settled, "release ended the loop before it returned").toBe(true)
      expect(existsSync(w.workdir), "the root is gone once release returns").toBe(false)
      await service.catch(() => undefined)
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join("")
      expect(written, "the loop wrote nothing after its fixture root was released").toBe(writtenDuringRelease)
      expect(written).not.toContain("could not journal")
    } finally {
      stderr.mockRestore()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // T5 (F1). Before round 1 opens the loop has already written. Without it,
  // hab's readiness (D5) waits out a long first round against an absence or a
  // predecessor's document.
  it("writes its first document at start, before round 1 opens, saying the line runs", async () => {
    const w = await world()
    const held = heldSetup(w.workdir)
    await redeclare(w, `setup: ${held.command}\n`)
    await oneChange(w, "task/first")
    using published = await publishedHealth(w.workdir, held.started)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: (document) => {
          seen.push(document)
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    try {
      await vi.waitFor(() => expect(existsSync(held.started), run.stderr()).toBe(true), { timeout: 20_000 })
      expect(seen, "round 1 is still open").toHaveLength(0)
      // What readiness reads while round 1 is open: this loop's own document, not an absence.
      const reading = await readQueueHealth(w.workdir, SERVICE)
      expect(reading.state, JSON.stringify(reading)).toBe("healthy")
      const [first] = published.writes
      expect(first?.setupStarted, "the first document was published before round 1's setup began").toBe(false)
      expect(first?.document).toMatchObject({
        state: "healthy",
        verdict: { kind: "running" },
        facts: { stopped: null },
      })
      expectRunner(first?.document)
      held.release()
      expect(await service, run.stderr()).toBe(0)
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // 25430 witness. The supervisor writes its stop intent BEFORE the signal; the
  // service's termination handler reads it and leaves one last document naming
  // who stopped it and why, then re-raises. The port stands in for SIGTERM: a
  // real one would end the test runner.
  it("a graceful stop writes its supervisor's stop reason into the last document, then re-raises", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-")), "intent.json")
    const at = new Date().toISOString()
    writeFileSync(intentFile, `${JSON.stringify({ verb: "stop", by: "@chief", reason: "cutover", at })}\n`)
    let terminate: (() => void) | undefined
    let reraised = 0
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt: at,
          stop: stop.signal,
          ...HEARTBEAT,
          terminate: {
            on: (handler) => {
              terminate = handler
              return () => {
                terminate = undefined
              }
            },
            reraise: () => {
              reraised += 1
            },
          },
          afterHealth: (document) => {
            seen.push(document)
            terminate?.()
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(reraised).toBe(1)
    expect(terminate, "the handler unsubscribed itself before re-raising").toBeUndefined()
    // The start read the same file and found a STOP record: keyed on the verb,
    // it is not this start's reason, so the default stands.
    expect(seen[0]?.facts).toMatchObject({ serviceStarted: { reason: "started" } })
    expect(seen[0]?.facts?.serviceStarted).not.toHaveProperty("by")
    const last = JSON.parse(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8")) as QueueHealthDocument
    expect(last).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceStopped: { by: "@chief", reason: "cutover", since: at },
        why: `stopped by @chief since ${at}: cutover`,
      },
    })
    expect(last.facts).not.toHaveProperty("staleAfter")
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({ state: "absent" })
  }, 30_000)

  /** @failure A signal without a supervisor stop intent was labeled as a graceful stop with no reason. @level l2 */
  it("writes an uncommanded SIGTERM as a terminal signal, then re-raises", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    let terminate: ((signal?: NodeJS.Signals) => void) | undefined
    let reraised: NodeJS.Signals | undefined
    let subscribedAfterSignal = false
    const env = { ...process.env }
    delete env.HAB_UNIT_INTENT_FILE
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          terminate: {
            on: (handler) => {
              terminate = handler
              return () => {
                terminate = undefined
              }
            },
            reraise: (signal) => {
              reraised = signal
            },
          },
          afterHealth: () => {
            terminate?.("SIGTERM")
            subscribedAfterSignal = terminate !== undefined
            stop.abort()
          },
        },
        { env, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)
    expect(subscribedAfterSignal, "the next signal must use the process default while publication is pending").toBe(
      false,
    )
    expect(reraised).toBe("SIGTERM")
    expect(await readQueueHealth(w.workdir, SERVICE)).toMatchObject({
      state: "absent",
      facts: { serviceExited: { kind: "signal", signal: "SIGTERM" } },
    })
  }, 30_000)

  // 25430 fix-forward (@cto 16ab7d00). A stop intent written before this process
  // started (stale from a prior run), or one with a missing or unparseable `at`,
  // is rejected as "no intent": the last document names the uncommanded signal
  // and the rejected intent, without borrowing yesterday's operator reason.
  it("a stale or unparseable stop intent leaves a terminal signal, never an invented graceful stop", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-stale-")), "intent.json")
    // Stale: written yesterday before this process started.
    const staleAt = "2026-09-23T20:00:00.000Z"
    const startedAt = new Date().toISOString()
    writeFileSync(
      intentFile,
      `${JSON.stringify({ verb: "stop", by: "@chief", reason: "yesterday maintenance", at: staleAt })}\n`,
    )
    let terminate: (() => void) | undefined
    let reraised = 0
    const run = capture(w.work)
    const stop = new AbortController()
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt,
          stop: stop.signal,
          ...HEARTBEAT,
          terminate: {
            on: (handler) => {
              terminate = handler
              return () => {
                terminate = undefined
              }
            },
            reraise: () => {
              reraised += 1
            },
          },
          afterHealth: () => {
            terminate?.()
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(reraised).toBe(1)
    const lastStale = JSON.parse(readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8")) as QueueHealthDocument
    expect(lastStale).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: {
          kind: "signal",
          signal: "SIGTERM",
          detail: expect.stringContaining("before this process started"),
        },
      },
    })
    expect(lastStale.facts?.serviceStopped).toBeUndefined()

    // Missing / unparseable at: also treated as no intent (no fallback to now)
    const stop2 = new AbortController()
    const run2 = capture(w.work)
    writeFileSync(intentFile, `${JSON.stringify({ verb: "stop", by: "@chief", reason: "no timestamp" })}\n`)
    expect(
      await queueCommand(
        w.work,
        run2.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt,
          stop: stop2.signal,
          ...HEARTBEAT,
          terminate: {
            on: (handler) => {
              terminate = handler
              return () => {
                terminate = undefined
              }
            },
            reraise: () => {
              reraised += 1
            },
          },
          afterHealth: () => {
            terminate?.()
            stop2.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run2.stderr(),
    ).toBe(0)

    const lastMissingAt = JSON.parse(
      readFileSync(join(w.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"),
    ) as QueueHealthDocument
    expect(lastMissingAt).toMatchObject({
      state: "absent",
      verdict: { kind: "stopped" },
      facts: {
        serviceExited: { kind: "signal", signal: "SIGTERM", detail: expect.stringContaining("no valid timestamp") },
      },
    })
    expect(lastMissingAt.facts?.serviceStopped).toBeUndefined()
  }, 30_000)

  // 25466. `hab up yrd --reason` writes the start intent before the spawn; the
  // first document this start writes names who started it and why.
  it("the first document after a start with a reason carries that start's by and reason", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-")), "intent.json")
    const at = new Date().toISOString()
    writeFileSync(intentFile, `${JSON.stringify({ verb: "start", by: "@chief", reason: "cutover restart", at })}\n`)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt: at,
          stop: stop.signal,
          ...HEARTBEAT,
          afterHealth: (document) => {
            seen.push(document)
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(seen[0]?.facts).toMatchObject({ serviceStarted: { by: "@chief", reason: "cutover restart", since: at } })
  }, 30_000)

  // 25502. A start intent states its own freshness bound; a respawn without a
  // fresh intent reads as no intent, attributing the runner to plain "started".
  it("a respawn without a fresh intent reads as no intent (25502)", async () => {
    const w = await world()
    const intentFile = join(mkdtempSync(join(tmpdir(), "yrd-intent-")), "intent.json")
    const at = "2026-09-24T07:00:00.000Z"
    writeFileSync(
      intentFile,
      `${JSON.stringify({ verb: "start", by: "@chief", reason: "cutover restart", at, freshnessSeconds: 60 })}\n`,
    )
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const respawnStartedAt = "2026-09-24T07:01:10.000Z" // 70s later > 60s bound
    expect(
      await queueCommand(
        w.work,
        run.io,
        {
          command: "up",
          intervalSeconds: 0,
          startedAt: respawnStartedAt,
          stop: stop.signal,
          ...HEARTBEAT,
          afterHealth: (document) => {
            seen.push(document)
            stop.abort()
          },
        },
        { env: { ...process.env, HAB_UNIT_INTENT_FILE: intentFile }, json: true, workdir: w.workdir },
      ),
      run.stderr(),
    ).toBe(0)

    expect(seen[0]?.facts?.serviceStarted).toEqual({ reason: "started", since: respawnStartedAt })
    expect(seen[0]?.facts?.serviceStarted).not.toHaveProperty("by")
  }, 30_000)

  // T5, the stop half (F1). A line already stopped at start says so from the
  // first document: `stopped: null` for the length of round 1 would be the lie
  // the always-present stop fact exists to prevent.
  it("the first document names a stop that already stands at start", async () => {
    const w = await world()
    expect(
      await queueCommand(
        w.work,
        capture(w.work).io,
        { by: "@chief", command: "pause", reason: "inspecting" },
        { workdir: w.workdir },
      ),
    ).toBe(0)
    using published = await publishedHealth(w.workdir)
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const roundEnds: number[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        ...HEARTBEAT,
        afterHealth: (document) => {
          seen.push(document)
          roundEnds.push(published.writes.length - 1)
          stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    const [roundEnd = -1] = roundEnds
    expect(roundEnd, "the recorder caught round 1's own write").toBeGreaterThanOrEqual(0)
    const stopped = { by: "@chief", cause: "operator", change: null, since: expect.any(String) }
    expect(seen[0]?.facts?.stopped).toEqual(stopped)
    const beforeRound = published.writes.slice(0, roundEnd)
    expect(beforeRound.length, "documents published before round 1 ended").toBeGreaterThan(0)
    for (const { document } of beforeRound) {
      expect(document.facts?.stopped, JSON.stringify(document)).toEqual(seen[0]?.facts?.stopped)
    }
  }, 30_000)
})

/**
 * @failure  A code host having a bad minute and a change that must never merge
 *           are recorded with the SAME reason, `yrd-setup-unusable`, so a person
 *           reading the queue cannot tell an outage from a break — and the
 *           fleet's only delivery mechanism stops on either. Measured
 *           2026-09-11: one GitHub 504 during `bun install` cost 19m47s
 *           (@i/10-yrd/24486 rows 2 and 3).
 * @level    l2 (a real remote, a clone, and a real setup command that fails)
 * @consumer whoever reads `yrd queue list` during an outage · the submitter who
 *           would otherwise go looking for a defect in their own change
 */
describe("an unreachable remote is recorded as its own reason (@i/10-yrd/24486)", () => {
  /** A setup that fails, printing whatever the test wants it to print. */
  function failingSetup(dir: string, name: string, line: string): string {
    const script = join(dir, `${name}.sh`)
    writeFileSync(script, ["#!/bin/sh", `echo '${line}' >&2`, "exit 1", ""].join("\n"))
    chmodSync(script, 0o755)
    return script
  }

  /** The stored reason for the one change in the line, as `queue list` reports it. */
  async function reasonFor(w: World, branch: string): Promise<Readonly<{ reason?: string; guidance?: string }>> {
    const listed = capture(w.work)
    expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const document = records(listed)[0] as {
      published: { changes: readonly Record<string, unknown>[] }
      execution: ExecutionDocument<{ runs: readonly Record<string, unknown>[] }>
    }
    const rows = document.published.changes
    const row = rows.find((entry) => entry.branch === branch)
    expect(row, JSON.stringify(rows)).toBeDefined()
    // The recorded guidance is the run's own `next`, carried by execution.
    const run = localExecution(document.execution).runs.find((entry) => entry.branch === branch)
    const incident = run?.incident as { code?: string; next?: string } | undefined
    return {
      // A run's own code is the stored reason; the published row's prose is
      // the event fold's fallback when no run recorded one.
      reason: incident?.code ?? (run?.reason as string | undefined) ?? (row?.reason as string | undefined),
      guidance: incident?.next,
    }
  }

  async function roundWithSetup(w: World, branch: string, setup: string): Promise<void> {
    await redeclare(w, `setup: ${setup}\n`)
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "work.txt"), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    const run = capture(w.work)
    expect(await queueCommand(w.work, run.io, { command: "run" }, { workdir: w.workdir })).toBe(2)
  }

  // ROW 2. The measured specimen, reproduced: the record says the remote could
  // not be reached, and says which signature it saw.
  it("26175: says yrd-setup-unreachable, and names the signature it matched", async () => {
    const w = await world()
    const line = "error: GET https://api.github.com/repos/beorn/verify-publishable/tarball/ef92031daa - 504"
    await roundWithSetup(w, "task/upstream-504", failingSetup(w.workdir, "upstream-504", line))
    const stored = await reasonFor(w, "task/upstream-504")
    expect(stored.reason).toBe("yrd-setup-unreachable")
    // And it tells the submitter their change is not the problem, which is the
    // whole point of separating the two reasons.
    expect(String(stored.guidance)).toContain("nothing here is the change's fault")
    expect(String(stored.guidance)).toContain("http-5xx")
  })

  // ROW 3, THE NEGATIVE CONTROL, and the half that matters: a setup failure that
  // is not transport-shaped must still be billed exactly as before. A classifier
  // that is too generous does not fail loudly — it relabels real breaks as
  // outages, and then they are retried forever instead of being fixed.
  it("26175: a real break still says yrd-setup-unusable and still tells you to repair it", async () => {
    const w = await world()
    const line = "error: lockfile had changes, but lockfile is frozen"
    await roundWithSetup(w, "task/real-break", failingSetup(w.workdir, "real-break", line))
    const stored = await reasonFor(w, "task/real-break")
    expect(stored.reason).toBe("yrd-setup-unusable")
    expect(String(stored.guidance)).toContain("repair the queue setup")
    expect(String(stored.guidance)).not.toContain("nothing here is the change's fault")
  })

  // The distinction yrd already paid for one layer up, asserted here too: a
  // remote that ANSWERED 404 holds an answer, not a fault. Retrying it forever
  // would stop the queue on a component commit that never left somebody's bay.
  it("26175: a 404 is an answer, not an unreachable remote", async () => {
    const w = await world()
    const line = "error: GET https://api.github.com/repos/beorn/x/tarball/deadbeef - 404"
    await roundWithSetup(w, "task/answered-404", failingSetup(w.workdir, "answered-404", line))
    expect((await reasonFor(w, "task/answered-404")).reason).toBe("yrd-setup-unusable")
  })
})

/**
 * @failure  A stopped line has no way out but a person's hand. The fix that
 *           would unstick it waits in line BEHIND the stuck change, which a
 *           stopped line never reaches; the one verb that runs work out of turn,
 *           `yrd queue run`, takes the whole line in order; so the operator
 *           either resumes a queue that is still broken or pushes the fix around
 *           the queue.
 * @level    l2 (a real remote and a clone; the CLI driven as the shell runs it,
 *           argv in and exit code out, with the queue's workdir named inside the
 *           world)
 * @consumer the operator, who asked to "run yrd merge without even running a
 *           queue" (2026-09-16) · every seat unsticking a stopped line · every
 *           submitter whose change waits behind a stuck one
 */
describe("yrd merge, the verb beside submit (ADR-0015 decision 5)", () => {
  type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>

  /** The CLI as the shell runs it, standing in the world's clone: argv in, exit code and both streams out. */
  async function yrd(w: World, ...args: string[]): Promise<Ran> {
    const run = capture(w.work)
    const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], run.io)
    return {
      exitCode,
      report: `yrd ${args.join(" ")} exited ${String(exitCode)}\n--- stdout ---\n${run.stdout()}\n--- stderr ---\n${run.stderr()}`,
      stderr: run.stderr(),
      stdout: run.stdout(),
    }
  }

  /**
   * This file's world with the queue's workdir named in the clone's own config,
   * so every queue command the shell runs keeps its owned clone, journal and
   * worktrees inside the world and never under the host's state directory.
   */
  async function verbWorld(eventQueue = true): Promise<World> {
    const w = await world(eventQueue)
    await w.git(["config", "yrd.workdir", w.workdir])
    vi.stubEnv("YRD_WORKDIR", w.workdir)
    await w.git(["remote", "set-head", "origin", "main"])
    return w
  }

  /** A branch off main carrying one file of its own, not submitted; answers its head. */
  async function branchWith(w: World, branch: string, file: string): Promise<string> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, file), `${file}\n`)
    await w.git(["add", file])
    await w.git(["commit", "--quiet", "-m", `${branch}: ${file}`])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    return head
  }

  it("merges a submitted branch with the same explicit opaque issue binding", async () => {
    const w = await verbWorld()
    await branchWith(w, "task/26050", "change.txt")
    await w.git(["checkout", "--quiet", "task/26050"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "first binding\n\nRefs: @km/storage/26050-full"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "repeat binding\n\nRefs: @km/storage/26050-full"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/26050",
      submitter: "fixture",
      target: { branch: "main", remote: "origin" },
    })
    const merged = await yrd(w, "merge", "task/26050")
    expect(merged.exitCode, merged.report).toBe(0)
    expect(await onMain(w, head)).toBe(true)
  })

  // hh 43062: `yrd submit` prints "submit requested locally (request <id>)", and a seat handed that id to merge.
  // Merge refused with "run yrd submit '<id>'", a command that reads the id as a branch and fails. A request id the
  // queue's intake records resolves to the branch it names, and merge proceeds on that branch.
  it("merges by a local submit request id, resolving it to the branch the request names (#43062)", async () => {
    const w = await verbWorld()
    const head = await submitted(w, "task/43062", "request-id.txt")
    const { file } = writeQueueIntent(await workdirOf(w.git, { cwd: w.work }), {
      intent: "submit",
      queue: "main",
      branch: "task/43062",
      head,
      authorPath: w.work,
      submitter: "@dev/4",
      uid: process.getuid?.() ?? 0,
      at: new Date().toISOString(),
    })
    const id = basename(file, ".json")
    expect(id).toMatch(/^submit-43062-[0-9a-f]{8}$/)

    const merged = await yrd(w, "merge", id)

    expect(merged.stderr, merged.report).not.toContain(`run yrd submit ${shellQuote(id)}`)
    expect(merged.stderr, merged.report).toContain(`request ${id} names task/43062`)
    expect(merged.exitCode, merged.report).toBe(0)
    expect(await onMain(w, head), merged.report).toBe(true)
  })

  // hh #43242: in the 12-09 hand drain, `yrd merge task/43104 --json` merged and then spent 13 min in its post-merge
  // close pass. Its stderr never said the change merged: the only line a watcher could wait for was the per-environment
  // "after terminal ending of <branch>", which a change with no environment of its own never gets. A stop in that pass
  // left `queue list` reading merged changes as queued, because nothing but the service's tick refreshes the store the
  // list answers from. The merge names its own ending on stderr, and the store names the merge, before cleanup runs.
  it("says its own change merged on stderr under --json, and refreshes the store the list reads (#43242)", async () => {
    const w = await verbWorld()
    const branch = "task/43242-no-env"
    const head = await submitted(w, branch, "no-env.txt")
    await fillStatusStore(w.work)
    const listRepo = join(await workdirOf(w.git, { cwd: w.work }), "repo")
    const listStore = createLocalEventStore(listRepo, gitIn(w.work).selection)
    const listed = async () => (await readBranchHistory(listStore, "main", branch)).history?.state.status
    expect(await listed()).toBe("queued")

    const merged = await yrd(w, "merge", branch, "--json")

    expect(merged.exitCode, merged.report).toBe(0)
    const landing = await mainAt(w)
    const endings = merged.stderr.split("\n").filter((line) => line.includes(`${branch}@${head} merged`))
    expect.soft(endings, merged.report).toEqual([`yrd: ${branch}@${head} merged at ${landing.slice(0, 12)}`])
    expect(await listed(), merged.report).toBe("merged")
    expect(queueCore.mirrorReadInstant(listRepo), merged.report).toBeInstanceOf(Date)
  })

  /** The same branch, submitted. */
  async function submitted(w: World, branch: string, file: string): Promise<string> {
    const head = await branchWith(w, branch, file)
    await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    return head
  }

  /** The remote's main, fetched. */
  async function mainAt(w: World): Promise<string> {
    const tip = await readRemoteCommit(w.git, "origin", "refs/heads/main")
    if (tip === undefined) throw new Error("the world's remote carries no main")
    return tip
  }

  /** Whether the remote's main carries `head`: the one reading of merged that no record can fake. */
  async function onMain(w: World, head: string): Promise<boolean> {
    return (await w.git(["merge-base", head, await mainAt(w)])).trim() === head
  }

  /** The same event stop that queue list and the runner read. */
  async function stopOf(w: World): Promise<unknown> {
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const { stop } = await readEventOps(store, w.git, "main", await mainAt(w))
    return stop === undefined
      ? null
      : {
          by: stop.by,
          cause: stop.cause,
          change: stop.change === undefined ? null : `${stop.change.branch}@${stop.change.head}`,
        }
  }

  /**
   * A check the target declares at submit whose verdict the tree decides: it
   * fails (exit 1) while the tree carries `fails.txt`, cannot judge (exit 2,
   * stuck) until the tree carries `repaired.txt`, and never while the tree
   * carries `sticks-again.txt`. Every judgement appends the worktree it ran in,
   * so a case can count how often one head was judged.
   */
  function gate(w: World): Readonly<{ declaration: string; judgements: (subject: string) => number }> {
    const log = join(dirname(w.workdir), "gate-judgements.log")
    const script = join(dirname(w.workdir), "gate.sh")
    writeFileSync(log, "")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        // The pooled tree (#28503) is ONE directory for every change, so the
        // path no longer names the judged change; the change's own file does.
        `if [ -e stuck.txt ]; then echo "subject=stuck" >> "${log}"; else echo "subject=fix" >> "${log}"; fi`,
        "if [ -f fails.txt ]; then echo 'this tree fails the gate' >&2; exit 1; fi",
        "if [ -f repaired.txt ] && [ ! -f sticks-again.txt ]; then exit 0; fi",
        "echo 'the gate cannot judge this tree: it needs repaired.txt and no sticks-again.txt' >&2",
        "exit 2",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    return {
      declaration: `checks:\n  - gate:\n      on: [submit]\n      run: ${script}\n`,
      judgements: (subject) =>
        readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line === `subject=${subject}`).length,
    }
  }

  // ACCEPTANCE: the exit is the named change's state once merge is done — 1 when
  // it ended failed, 0 when its head is on the target, 2 for anything else.
  it.each([
    { file: "fails.txt", ending: "failed", exit: 1, verdict: "fails its check" },
    { file: "cannot-judge.txt", ending: "stuck", exit: 2, verdict: "has a check that cannot judge it" },
    { file: "passes.txt", ending: "merged", exit: 0, verdict: "passes" },
    { file: "deferred.txt", ending: "queued", exit: 2, verdict: "defers its check" },
  ])("a change that $verdict reads $ending, and yrd merge exits $exit", async ({ file, ending, exit }) => {
    const w = await verbWorld()
    const script = join(dirname(w.workdir), "verdict.sh")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        "if [ -f fails.txt ]; then echo 'this change fails the verdict' >&2; exit 1; fi",
        "if [ -f cannot-judge.txt ]; then echo 'the verdict cannot judge this change' >&2; exit 2; fi",
        'if [ -f deferred.txt ]; then echo \'YRD-CHECK-RESULT {"result":"deferred","reason":"too wide","projectedMs":3600000,"boundMs":1800000}\'; exit 3; fi',
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    await redeclare(w, `checks:\n  - verdict:\n      on: [submit]\n      run: ${script}\n`)
    const head = await submitted(w, "task/judged", file)

    // The queue has admitted the head; merge judges that existing change.
    const merged = await yrd(w, "merge", "task/judged")

    const judged = await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/judged")
    expect(judged, merged.report).toMatchObject({ commit: head, status: ending })
    expect(merged.exitCode, merged.report).toBe(exit)
    if (ending === "queued") {
      // A deferred merge is the live retry boundary; prior ending rows never
      // reach it, so they cannot catch a bare command losing host/cwd/queue.
      const retry = capture(w.work)
      retry.io.cwd = dirname(w.work)
      const commands: { argv: readonly string[]; cwd: string }[] = []
      retry.io.formatYrdCommand = (argv, cwd) => {
        commands.push({ argv, cwd })
        return "host-selected-merge-retry"
      }
      expect(
        await queueCommand(
          w.work,
          retry.io,
          { command: "merge", branch: "task/judged", submitter: "test-submitter" },
          { workdir: w.workdir },
        ),
      ).toBe(2)
      expect.soft(retry.stderr()).toContain("host-selected-merge-retry")
      expect.soft(commands).toContainEqual({
        argv: ["merge", "task/judged", "--queue", `${(await w.git(["remote", "get-url", "origin"])).trim()}#main`],
        cwd: dirname(w.work),
      })
      const unavailable = capture(w.work)
      expect(
        await queueCommand(
          w.work,
          unavailable.io,
          { command: "merge", branch: "task/not-submitted", submitter: "test-submitter" },
          { workdir: w.workdir },
        ),
      ).toBe(2)
      expect.soft(unavailable.stderr()).toContain("run yrd submit 'task/not-submitted' --queue")
      expect.soft(unavailable.stderr()).not.toContain("run yrd merge")
    }
  })

  // ACCEPTANCE: on a line a stuck change stopped, the fix that sits BEHIND it
  // merges through every check, then the stuck head is judged exactly once more
  // on the repaired target, and its passing lifts the stop.
  it("merging the fix re-judges the stuck head once, and the stop lifts when it passes", async () => {
    const w = await verbWorld()
    const check = gate(w)
    await redeclare(w, check.declaration)
    const stuckHead = await submitted(w, "task/stuck", "stuck.txt")
    const fixHead = await branchWith(w, "task/fix", "repaired.txt")
    const stuck = await yrd(w, "queue", "run", "--json")
    expect(stuck.exitCode, stuck.report).toBe(2)
    expect(await stopOf(w)).toMatchObject({ by: "yrd", cause: "stuck", change: `task/stuck@${stuckHead}` })
    expect(check.judgements("stuck"), readFileSync(join(dirname(w.workdir), "gate-judgements.log"), "utf8")).toBe(1)

    await submit(w.git, "origin", {
      branch: "task/fix",
      submitter: "fixture",
      target: { branch: "main", remote: "origin" },
    })
    const merged = await yrd(w, "merge", "task/fix")

    expect(await onMain(w, fixHead), merged.report).toBe(true)
    expect(check.judgements("stuck"), merged.report).toBe(2)
    expect(await onMain(w, stuckHead), merged.report).toBe(true)
    expect(await stopOf(w)).toBeNull()
    expect(merged.exitCode, merged.report).toBe(0)
  })

  // 25687. On an event queue, yrd merge's postcondition reads the event chain
  // through the same reader as queue show (readEventListing), and a merged round
  // exits 0 naming the landing sha.
  it("on an event queue, yrd merge merges the change, exits 0, and names the landing sha in the output line (#25687)", async () => {
    const w = await verbWorld(false)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    await createEventQueue(store, "main", commit, config, new Date())
    const head = await submitted(w, "task/event-merge", "event.txt")
    const queued = await readStatus(store, "main", "task/event-merge")
    const verifying = await appendChangeEvent(store, "main", "task/event-merge", queued.tip!, {
      type: "verifying",
      at: new Date(),
      commit: head,
    })
    await appendChangeEvent(store, "main", "task/event-merge", verifying, {
      type: "checking",
      at: new Date(),
    })
    // Advance main so the landing merge commit differs from the verified candidate head
    writeFileSync(join(w.work, "prior.txt"), "prior\n")
    await w.git(["add", "prior.txt"])
    await w.git(["commit", "--quiet", "-m", "prior"])
    await w.git(["push", "--quiet", "origin", "main"])
    // Delete local branch so inLineState must locate the standing change in checking
    await w.git(["branch", "-D", "task/event-merge"])

    const merged = await yrd(w, "merge", "task/event-merge")

    expect(merged.exitCode, merged.report).toBe(0)
    const tip = await mainAt(w)
    expect(await onMain(w, head)).toBe(true)
    expect(tip).not.toBe(head)
    expect(merged.stdout, merged.report).toContain(`task/event-merge@${head} merged at ${tip.slice(0, 12)}`)

    const again = await yrd(w, "merge", "task/event-merge")
    expect(again.exitCode, again.report).toBe(0)
    expect(again.stdout, again.report).toContain(
      `task/event-merge@${head} is already merged into origin#main; nothing to merge`,
    )

    const jsonAgain = await yrd(w, "merge", "--json", "task/event-merge")
    expect(jsonAgain.exitCode, jsonAgain.report).toBe(0)
    const parsedAgain = JSON.parse(jsonAgain.stdout) as Record<string, unknown>
    expect(parsedAgain.landing).toBe(tip)
  })

  // 25937 (P3). On an event queue, yrd merge --json for a stuck change must not report
  // a candidate commit as its landing, and the Merge trailer must not be emitted.
  it("on an event queue, yrd merge --json on a stuck change does not report a landing (#25937)", async () => {
    const w = await verbWorld(false)
    const commit = (await w.git(["rev-parse", "main"])).trim()
    const config = await readConfig(w.git, commit, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("the fixture's target lost its declaration")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      commit,
      config,
      new Date(),
    )
    const script = join(dirname(w.workdir), "verdict.sh")
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        "if [ -f cannot-judge.txt ]; then echo 'the verdict cannot judge this change' >&2; exit 2; fi",
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(script, 0o755)
    await redeclare(w, `checks:\n  - verdict:\n      on: [submit]\n      run: ${script}\n`)
    const head = await submitted(w, "task/event-stuck", "cannot-judge.txt")
    const merged = await yrd(w, "merge", "--json", "task/event-stuck")

    expect(merged.exitCode, merged.report).toBe(2)
    const lines = merged.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const parsed = lines.at(-1)!
    expect(parsed.state, merged.report).toBe("stuck")
    expect(parsed.landing, merged.report).toBeUndefined()
    expect("landing" in parsed, merged.report).toBe(false)
  })
})

/**
 * @failure  Two rounds run at once in one queue workdir: the service's round and
 *           a foreground `yrd queue run` or `yrd merge` beside it judge the same
 *           change twice, race each other's records and lose at the lease, and a
 *           round that lost can exit 0 having merged nothing. Exclusion was prose
 *           in a skill, never a lock (andon phase 2 plan, finding D).
 * @level    l2 (a real remote and a clone; two rounds driven concurrently through
 *           `coreQueueCommand`, sharing one workdir as the service and a
 *           foreground command do)
 * @consumer the service and every seat that runs `yrd merge` or `yrd queue run`
 *           while it is up
 */
describe("one round at a time in a queue workdir (andon phase 2, the queue lock)", () => {
  it("two rounds started together never overlap, and each merges the first change it finds", async () => {
    const w = await world()
    const root = dirname(w.workdir)
    const inside = join(root, "a-round-is-inside")
    const holds = join(root, "holds.log")
    const overlaps = join(root, "overlaps.log")
    const hold = join(root, "hold.sh")
    writeFileSync(holds, "")
    writeFileSync(overlaps, "")
    // A merge-phase check that holds its round for a while and records any other
    // round's check that arrives while it is inside.
    // The mark is a noclobber create (O_EXCL), not mkdir: this host's uutils mkdir let
    // two concurrent callers both succeed, so a real overlap could go unrecorded.
    writeFileSync(
      hold,
      [
        "#!/bin/sh",
        `pwd >> "${holds}"`,
        `if ! (set -C; : > "${inside}") 2>/dev/null; then pwd >> "${overlaps}"; exit 0; fi`,
        "sleep 3",
        `rm -f "${inside}"`,
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(hold, 0o755)
    await redeclare(w, `train: 1\nchecks:\n  - hold:\n      run: ${hold}\n`)
    for (const name of ["one", "two"]) {
      await w.git(["checkout", "--quiet", "-b", `task/${name}`, "main"])
      writeFileSync(join(w.work, `${name}.txt`), `${name}\n`)
      await w.git(["add", `${name}.txt`])
      await w.git(["commit", "--quiet", "-m", name])
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", {
        branch: `task/${name}`,
        submitter: "@dev/4",
        target: { branch: "main", remote: "origin" },
      })
    }

    const runs = [capture(w.work), capture(w.work)]
    const exits = await Promise.all(
      runs.map((run) => queueCommand(w.work, run.io, { command: "run" }, { json: true, workdir: w.workdir })),
    )
    const said = runs.map((run) => `${run.stdout()}${run.stderr()}`).join("\n---\n")

    expect(readFileSync(overlaps, "utf8"), said).toBe("")
    // Positive control: each round did a round's work in turn, one merge check and one merge each.
    expect(readFileSync(holds, "utf8").split("\n").filter(Boolean), said).toHaveLength(2)
    expect(exits, said).toEqual([0, 0])
    expect(runs.flatMap((run) => (records(run)[0]?.merged ?? []) as string[]).sort(), said).toEqual([
      "task/one",
      "task/two",
    ])
  }, 60_000)

  // O1 (phase B review). A round the service waits for is someone's work, not a
  // fault: the probe reads healthy for the whole wait, past the budget included,
  // and the document says whose round it waits for.
  it("while up waits on a held lock, its health document reads healthy and its facts name the holder", async () => {
    const w = await world()
    const holder = { command: "yrd merge task/elsewhere", pid: process.pid }
    const since = new Date().toISOString()
    // A holder in this process: the flock is taken once per process, so the service below waits on it.
    const held = tryAcquireFlock(join(w.workdir, ROUND_LOCK), { body: `${JSON.stringify({ ...holder, since })}\n` })
    if (held === null) throw new Error(`the round lock in ${w.workdir} is already held`)
    const { log, rows } = logRows()
    const run = capture(w.work)
    const stop = new AbortController()
    const seen: QueueHealthDocument[] = []
    const stallMs = 50
    const service = queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        // Heartbeats well inside the wait, so the fact is seen to survive them.
        heartbeatIntervalMs: 100,
        heartbeatGraceMs: 500,
        intervalSeconds: 0,
        roundLockStallMs: stallMs,
        stop: stop.signal,
        afterHealth: (document) => {
          seen.push(document)
          stop.abort()
        },
      },
      { json: true, log, workdir: w.workdir },
    )
    try {
      const waiting = { holder, since, waitingSince: expect.any(String) }
      await vi.waitFor(
        async () =>
          expect((await readQueueHealth(w.workdir, SERVICE)).facts?.waitingForRoundLock, run.stderr()).toEqual(waiting),
        { timeout: 20_000 },
      )
      const readings: QueueHealthDocument[] = []
      const from = Date.now()
      while (Date.now() - from < 10 * stallMs) {
        readings.push(await readQueueHealth(w.workdir, SERVICE))
        await delay(25)
      }
      // The instrument, before anything is concluded from it: the wait did run past its budget.
      expect(rows.filter((row) => row.level === "warn" && row.message.includes("for the round lock"))).toHaveLength(1)
      expect(seen, "round 1 has not run").toHaveLength(0)
      for (const reading of readings) {
        expect(reading, JSON.stringify(reading)).toMatchObject({
          facts: { waitingForRoundLock: waiting },
          state: "healthy",
          verdict: { kind: "running" },
        })
        expect(reading.error, JSON.stringify(reading)).toBeUndefined()
      }

      held.release()
      expect(await service, run.stderr()).toBe(0)
      // The round it waited for ran, and that round's document names no wait.
      expect(seen).toHaveLength(1)
      expect(seen[0]?.facts, JSON.stringify(seen[0])).not.toHaveProperty("waitingForRoundLock")
    } finally {
      held.release()
      stop.abort()
      await service.catch(() => undefined)
    }
  }, 30_000)

  // THE SCENARIO THE LOCK IS FOR: the service is inside a round with a slow
  // merge check, and a person merges another change beside it. The merge waits
  // and names what it waits on, runs its round only once the service's round has
  // ended, and its change is on the target before the service's next round
  // begins. The service's hook awaits the merge: the service released its lock
  // before the hook, and cannot start its next round until the hook returns.
  it("a yrd merge beside the service waits out the service's round, and lands before the service's next one", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    vi.stubEnv("YRD_WORKDIR", w.workdir)
    const root = dirname(w.workdir)
    const holding = join(root, "the-service-round-holds")
    const entered = join(root, "the-slow-check-entered")
    const slow = join(root, "slow.sh")
    // A merge-phase check that holds the round merging task/first while `holding`
    // exists, and says it began; every other merge it passes at once.
    writeFileSync(
      slow,
      [
        "#!/bin/sh",
        "[ -f first.txt ] || exit 0",
        `touch "${entered}"`,
        ...waitingFor(`[ -f "${holding}" ]`, "slow check: the test never stopped holding this round; giving up"),
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(slow, 0o755)
    writeFileSync(holding, "")
    await redeclare(w, `checks:\n  - slow:\n      run: ${slow}\n`)
    const heads = new Map<string, string>()
    for (const name of ["first", "second"]) {
      await w.git(["checkout", "--quiet", "-b", `task/${name}`, "main"])
      writeFileSync(join(w.work, `${name}.txt`), `${name}\n`)
      await w.git(["add", `${name}.txt`])
      await w.git(["commit", "--quiet", "-m", name])
      heads.set(name, (await w.git(["rev-parse", "HEAD"])).trim())
      await w.git(["checkout", "--quiet", "main"])
    }
    await submit(w.git, "origin", {
      branch: "task/first",
      submitter: "@dev/4",
      target: { branch: "main", remote: "origin" },
    })
    const second = heads.get("second") ?? ""
    const carries = async (commit: string, head: string): Promise<boolean> =>
      (await w.git(["merge-base", head, commit])).trim() === head

    // The service where `yrd merge` finds it: the queue's own clone and workdir.
    const location = await resolveQueueLocation(w.work, undefined, process.env)
    const stop = new AbortController()
    const service = capture(w.work)
    const merge = capture(w.work)
    // Assigned after `up` is listening; prefer-const cannot see that write.
    // eslint-disable-next-line prefer-const -- reassigned at merge spawn
    let merging: Promise<YrdCliExitCode> | undefined
    const rounds: QueueRunOutcome[] = []
    let merged: YrdCliExitCode | undefined
    let landedBeforeNextRound: boolean | undefined
    const running = queueCommand(
      location.repo,
      service.io,
      {
        afterRound: async (outcome) => {
          rounds.push(outcome)
          if (rounds.length === 1) {
            merged = await merging
            const tip = await readRemoteCommit(w.git, "origin", "refs/heads/main")
            landedBeforeNextRound = tip !== undefined && (await carries(tip, second))
          } else {
            stop.abort()
          }
        },
        command: "up",
        // Long, so the service's own cadence is never what lets the merge in.
        intervalSeconds: 3600,
        stop: stop.signal,
      },
      {
        json: true,
        populateReference: location.owned,
        queue: location.queue,
        selection: location.selection,
        workdir: location.workdir,
      },
    )

    // The service's round is inside its slow merge check, holding the lock.
    await vi.waitFor(() => expect(existsSync(entered), service.stderr()).toBe(true), { timeout: 20_000 })
    await submit(w.git, "origin", {
      branch: "task/second",
      submitter: "@dev/4",
      target: { branch: "main", remote: "origin" },
    })
    let settled = false
    merging = runYrdProcess([process.execPath, YRD_ENTRY, "merge", "task/second", "--queue", "main"], merge.io).finally(
      () => {
        settled = true
      },
    )
    await vi.waitFor(
      () => expect(settled || merge.stderr().includes("waiting for the round lock"), merge.stderr()).toBe(true),
      { timeout: 20_000 },
    )
    const said = (): string =>
      `--- service ---\n${service.stdout()}${service.stderr()}\n--- merge ---\n${merge.stdout()}${merge.stderr()}`
    // Waiting, not merged beside the service's round, and saying whom it waits on.
    expect(settled, said()).toBe(false)
    expect(merge.stderr()).toMatch(/waiting for the round lock in .+: pid \d+ \(.+\) has held it since \d{4}-/u)
    const tip = await readRemoteCommit(w.git, "origin", "refs/heads/main")
    expect(tip !== undefined && (await carries(tip, second)), said()).toBe(false)

    rmSync(holding)
    expect(await running, said()).toBe(0)
    expect(
      rounds.map((round) => round.merged),
      said(),
    ).toEqual([["task/first"], []])
    expect(merged, said()).toBe(0)
    expect(landedBeforeNextRound, said()).toBe(true)
    // The service's next round judged a target that already carried the merge.
    expect(await carries(rounds[1]?.base ?? "", second), said()).toBe(true)
  }, 60_000)
})

describe("yrd queue run --tier long", () => {
  it("continues after exit 1 so younger deferred changes judge and merge when older fails", async () => {
    const w = await world()
    const checkScript = join(w.workdir, "tier-check.sh")
    writeFileSync(
      checkScript,
      [
        "#!/bin/sh",
        'if [ "$YRD_CHECK_TIER" != "long" ]; then',
        '  echo \'YRD-CHECK-RESULT {"result":"deferred","reason":"too wide","projectedMs":3600000,"boundMs":1800000}\'',
        "  exit 3",
        "fi",
        "if [ -f fail-in-long.txt ]; then",
        "  exit 1",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
    )
    chmodSync(checkScript, 0o755)

    await redeclare(
      w,
      ["checks:", "  - tier-check:", `      run: ${checkScript}`, "      timeoutMs: 1800000", ""].join("\n"),
    )

    await w.git(["checkout", "--quiet", "-b", "task/older", "main"])
    writeFileSync(join(w.work, "fail-in-long.txt"), "fail\n")
    await w.git(["add", "fail-in-long.txt"])
    await w.git(["commit", "--quiet", "-m", "older change"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/older",
      submitter: "@dev/1",
      target: { branch: "main", remote: "origin" },
    })

    await w.git(["checkout", "--quiet", "-b", "task/younger", "main"])
    writeFileSync(join(w.work, "pass-in-long.txt"), "pass\n")
    await w.git(["add", "pass-in-long.txt"])
    await w.git(["commit", "--quiet", "-m", "younger change"])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", {
      branch: "task/younger",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })

    const normalRun = capture(w.work)
    expect(await queueCommand(w.work, normalRun.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect((records(normalRun)[0] as { deferred: string[] }).deferred).toEqual(["task/older", "task/younger"])

    // The older change's check moved it to the long tier. The train left the younger
    // change untouched, so its own deferred verdict is produced in the next normal round.
    const nextNormal = capture(w.work)
    expect(await queueCommand(w.work, nextNormal.io, { command: "run" }, { json: true, workdir: w.workdir })).toBe(0)
    expect((records(nextNormal)[0] as { deferred: string[] }).deferred).toEqual(["task/younger"])

    const listed = capture(w.work)
    expect(await queueCommand(w.work, listed.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const rows = (
      records(listed)[0] as { published: { changes: readonly Record<string, unknown>[] } }
    ).published.changes.filter((r) => r.branch !== "main")
    // Deferred is a queued change with a visible reason in the event model.
    expect(
      rows.map((r) => [r.branch, r.state, String(r.reason).includes("deferred"), r.malformed === undefined]).sort(),
    ).toEqual([
      ["task/older", "queued", true, true],
      ["task/younger", "queued", true, true],
    ])

    const longRun = capture(w.work)
    const exitCode = await queueCommand(
      w.work,
      longRun.io,
      { command: "run", tier: "long" },
      { json: true, workdir: w.workdir },
    )
    expect(exitCode).toBe(1)

    const listedAfter = capture(w.work)
    expect(await queueCommand(w.work, listedAfter.io, { command: "list" }, { json: true, workdir: w.workdir })).toBe(0)
    const rowsAfter = (records(listedAfter)[0] as { published: { changes: readonly Record<string, unknown>[] } })
      .published.changes
    const olderRow = rowsAfter.find((r) => r.branch === "task/older")
    const youngerRow = rowsAfter.find((r) => r.branch === "task/younger")
    expect(olderRow?.state).toBe("failed")
    expect(youngerRow?.state).toBe("merged")
  })

  /**
   * @failure The round reads the worktree registry of the queue-owned clone it
   *          was handed instead of the repository the command stands in, so the
   *          author environments registered in the fleet's repository are
   *          invisible and the queue never closes them (27723 @cto scope
   *          ruling, 2026-10-06: the owning root is the command's own
   *          repository, never a hard-coded path).
   * @level l2
   * @consumer the operator whose fleet environments are registered in the
   *           shared main while the service stands in its own landing
   * @testonly none
   */
  it.each([
    { stands: "the queue's own", own: true },
    { stands: "another queue's", own: false },
  ])(
    "walks the repository the command stands in, not the round's own clone: $stands",
    async ({ own }) => {
      const w = await world()
      const remote = join(dirname(w.work), "remote.git")
      const org = basename(dirname(w.work))
      await w.git(["config", `url.${remote}.insteadOf`, `https://yrd-own.test/${org}/queue.git`])
      await w.git(["remote", "set-url", "origin", `https://yrd-own.test/${org}/queue.git`])
      await w.git(["config", "yrd.workdir", w.workdir])
      await redeclare(w, "setup: ':'\n")
      await w.git(["fetch", "--quiet", "origin", "main"])
      await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
      const workdir = await workdirOf(w.git, { cwd: w.work })
      // A second working repository of the SAME remote: the fleet's registry, as
      // the service's landing is a worktree of the shared main's repository.
      const sibling = join(dirname(w.work), "sibling")
      await gitIn(w.work)(["clone", "--quiet", remote, sibling])
      const siblingGit = gitIn(sibling)
      await siblingGit(["config", `url.${remote}.insteadOf`, `git@yrd-own.test:${org}/queue.git`])
      await siblingGit(["remote", "set-url", "origin", `git@yrd-own.test:${org}/queue.git`])
      await siblingGit(["config", "user.email", "queue@yrd.test"])
      await siblingGit(["config", "user.name", "yrd"])
      await siblingGit(["config", "yrd.workdir", w.workdir])
      const selected = (await siblingGit(["rev-parse", "HEAD"])).trim()
      const opened = capture(sibling)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", "27601-closed", "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const environment = (JSON.parse(opened.stdout()) as { path: string }).path
      await ageOpening(environment)
      // Only the repository the command stands in holds this environment.
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).not.toContain(environment)
      expect(await siblingGit(["worktree", "list", "--porcelain", "-z"])).toContain(environment)
      if (!own) {
        await siblingGit(["remote", "set-url", "origin", `git@yrd-own.test:${org}/other.git`])
        await siblingGit(["remote", "add", "review", `git@yrd-own.test:${org}/queue.git`])
      }
      const census = vi
        .spyOn(removely, "inspectProcessCwds")
        .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
      const stop = new AbortController()
      const run = capture(sibling)
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: async (outcome) => {
                await waitForEnvironmentCleanup(workdir, outcome.run)
                stop.abort()
              },
            },
            { json: true, workdir },
          ),
          run.stderr(),
        ).toBe(0)
        expect(existsSync(environment), run.stderr()).toBe(!own)
        const listed = await siblingGit(["worktree", "list", "--porcelain", "-z"])
        expect(listed.includes(environment), run.stderr()).toBe(!own)
        const footer = allCleanupRows(workdir).find((row) => row.charged !== undefined)
        expect(footer, run.stderr()).toMatchObject({ registry: sibling, charged: own ? 1 : 0, kept: 0, deferred: 0 })
        expect(footer?.why).toBe(
          own
            ? undefined
            : `${sibling} is not yrd-own.test/${org}/queue: this queue walks only its own repository's environments`,
        )
      } finally {
        stop.abort()
        census.mockRestore()
      }
    },
    120_000,
  )

  /**
   * @failure One round evaluates the whole registry at once — hundreds of
   *          environments, far past the 27723 cost bar (30 s, 400 spawns) — or
   *          the slice never resumes, so the backlog starves behind the batch.
   * @level l2
   * @consumer the operator whose queue must stay live while it works the
   *           fleet's backlog over several rounds
   * @testonly none
   */
  it("slices the first pass across rounds and resumes where it stopped", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const environments = join(workdir, "environments")
    mkdirSync(environments, { recursive: true })
    await w.git(["config", "worktree.poolRoot", environments])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const paths: string[] = []
    for (let index = 0; index < 16; index++) {
      const path = join(environments, `27600-open-${String(index)}`)
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", head, "--bay", basename(path), "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      expect((JSON.parse(opened.stdout()) as { path: string }).path).toBe(path)
      paths.push(path)
    }
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    let rounds = 0
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async () => {
              rounds++
              await vi.waitFor(
                () =>
                  expect(
                    allCleanupRows(workdir).filter((row) => row.charged !== undefined).length,
                  ).toBeGreaterThanOrEqual(rounds),
                { timeout: 30_000 },
              )
              if (rounds === 2) stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const summaries = allCleanupRows(workdir).filter((row) => row.charged !== undefined)
      expect(summaries.length, run.stderr()).toBeGreaterThanOrEqual(2)
      expect(
        summaries.every((row) => Number(row.charged) <= 8),
        run.stderr(),
      ).toBe(true)
      expect(summaries[0]?.charged, run.stderr()).toBe(8)
      expect(summaries[0]?.deferred, run.stderr()).toBe(8)
      // The second round resumed where the first stopped, so between them every
      // environment in the registry was evaluated.
      for (const path of paths) expect(run.stderr(), `${path}\n${run.stderr()}`).toContain(path)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure Environment cleanup materializes every hot and archived change
   *          history each round, so RSS follows the whole event store rather
   *          than the registered environments (28011: +2.10 GiB in a 33 s
   *          cleanup on birth 104317135, round q-20261008T015811755Z-bd73ce6f).
   * @level l2
   * @consumer the resident `yrd queue up` process whose working set must stay
   *           inside one round's environments, not the fleet's change archive
   * @testonly none
   */
  it("cleanup does not materialize change histories unrelated to registered environments", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "train: 1\nsetup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    // A native ancestor is eligible for the old population sweep, but it is not
    // this attempt's terminal change or a registered author environment.
    const unrelated = "task/unrelated-ancestor"
    const unrelatedHead = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["branch", unrelated, unrelatedHead])
    const submittedHeads = new Map<string, string>()
    // The merged source needs its history for post-merge recording and safe
    // retirement. Keep it distinct from all eight unrelated queued histories.
    const sourceBranch = "task/cleanup-target"
    const noiseBranches = Array.from({ length: 8 }, (_, index) => `task/noise-${String(index).padStart(2, "0")}`)
    for (const branch of [sourceBranch, ...noiseBranches]) {
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
      await w.git(["add", "-A"])
      await w.git(["commit", "--quiet", "-m", branch])
      submittedHeads.set(branch, (await w.git(["rev-parse", "HEAD"])).trim())
      await w.git(["checkout", "--quiet", "main"])
      await submit(w.git, "origin", { branch, submitter: "@dev/4", target: { branch: "main", remote: "origin" } })
    }
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const environment = join(workdir, "environments", "27600-open")
    mkdirSync(join(workdir, "environments"), { recursive: true })
    await w.git(["worktree", "add", "--quiet", "--detach", environment, (await w.git(["rev-parse", "HEAD"])).trim()])
    const originalList = queueCore.listChangeHistories
    const listed: number[] = []
    const histories = vi.spyOn(queueCore, "listChangeHistories").mockImplementation(async (...args) => {
      const result = await originalList(...args)
      listed.push(result.histories.size)
      return result
    })
    const originalRead = queueCore.readBranchHistory
    const branches: string[] = []
    const reads = vi.spyOn(queueCore, "readBranchHistory").mockImplementation(async (...args) => {
      branches.push(args[2])
      return originalRead(...args)
    })
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(w.work)
    const protections = vi.fn<NonNullable<YrdCliIO["localBranchProtections"]>>(async () => ({
      protections: [],
      evidence: [],
    }))
    run.io.localBranchProtections = protections
    const merged: string[] = []
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              merged.push(...outcome.merged)
              await waitForEnvironmentCleanup(workdir, outcome.run)
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      expect(merged.length, "the real queue merges a submitted source").toBeGreaterThan(0)
      expect(merged, "the first round merges the distinct source, leaving every noise history unrelated").toEqual([
        sourceBranch,
      ])
      for (const branch of merged) {
        const head = submittedHeads.get(branch)
        expect(head, "the merged source has its recorded native submitted tip").toBeDefined()
        expect(
          (await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim(),
          "targeted cleanup retires the merged local source ref",
        ).toBe("")
      }
      expect(
        (await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${unrelated}`])).trim(),
        "post-merge cleanup preserves an unrelated ancestor ref",
      ).toBe(unrelatedHead)
      expect(
        protections.mock.calls.some(([input]) => input.branch === unrelated),
        "post-merge cleanup does not inspect protections for the unrelated branch population",
      ).toBe(false)
      expect(
        listed.length === 0 ? 0 : Math.max(...listed),
        `cleanup materialized unrelated histories ${JSON.stringify(listed)}\n${run.stderr()}`,
      ).toBeLessThanOrEqual(1)
      expect(
        branches.filter((branch) => branch.startsWith("task/noise-")),
        `cleanup read noise branches ${JSON.stringify(branches)}\n${run.stderr()}`,
      ).toEqual([])
    } finally {
      stop.abort()
      census.mockRestore()
      histories.mockRestore()
      reads.mockRestore()
    }
  }, 120_000)

  /**
   * @failure A corrupt provenance chain throws out of the round and skips a
   *          still-eligible sibling, or is treated as absence and the env is
   *          newly closed (28011: readBranchHistory throws; listChangeHistories
   *          used to isolate the defect in `invalid` and keep going).
   * @level l2
   * @consumer the resident `yrd queue up` process, which must keep one bad
   *           chain from aborting the sweep
   * @testonly none
   */
  it("a corrupt provenance chain keeps that env and still closes an eligible sibling", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
    const queueTip = (await readEventQueue(store, "main")).tip
    await (
      await openEvents({ ...store, ref: changesRef("main", "task/corrupt"), writer: "yrd" })
    ).append([changeInput("failed", { queueTip, at: new Date(), reason: "no opened event" })], { expect: null })
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const open = async (bay: string): Promise<string> => {
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", bay, "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const path = (JSON.parse(opened.stdout()) as { path: string }).path
      await ageOpening(path)
      return path
    }
    const closedIssue = await open("27601-closed")
    const corrupt = await open("corrupt-retained")
    await gitIn(corrupt)(["checkout", "--quiet", "-b", "task/corrupt"])
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async (outcome) => {
              await waitForEnvironmentCleanup(workdir, outcome.run)
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const stderr = run.stderr()
      expect(existsSync(closedIssue), stderr).toBe(false)
      expect(existsSync(corrupt), stderr).toBe(true)
      expect(stderr).toMatch(/change chain|needs an open change|unproven/u)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure Missing issue-association history blocks cleanup of an ancestor
   *          environment that has no native hold or unique work.
   * @level l2
   * @consumer the operator whose ancestor environment held an unsubmitted branch
   * @testonly none
   */
  it("closes an ancestor environment even when its provenance branch has no change chain", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const open = async (bay: string): Promise<string> => {
      const opened = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", bay, "--json", "--expires", "1d"],
          opened.io,
        ),
        opened.stderr(),
      ).toBe(0)
      const path = (JSON.parse(opened.stdout()) as { path: string }).path
      await ageOpening(path)
      return path
    }
    const closedIssue = await open("27601-closed")
    const absent = await open("absent-retained")
    await gitIn(absent)(["checkout", "--quiet", "-b", "task/27600-absent"])
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const stop = new AbortController()
    const run = capture(w.work)
    try {
      expect(
        await queueCommand(
          w.work,
          run.io,
          {
            command: "up",
            intervalSeconds: 0,
            stop: stop.signal,
            afterRound: async () => {
              await vi.waitFor(() => expect([closedIssue, absent].every((path) => !existsSync(path))).toBe(true), {
                timeout: 30_000,
              })
              stop.abort()
            },
          },
          { json: true, workdir },
        ),
        run.stderr(),
      ).toBe(0)
      const stderr = run.stderr()
      expect(existsSync(closedIssue), stderr).toBe(false)
      expect(existsSync(absent), stderr).toBe(false)
    } finally {
      stop.abort()
      census.mockRestore()
    }
  }, 120_000)

  /**
   * @failure A restart forgets the sweep and re-evaluates the registry head
   *          forever, so under landing churn the tail starves; or a corrupt
   *          resume hint is ignored silently.
   * @level l2
   * @consumer the operator whose backlog must be swept even while the landing
   *           moves vendor/yrd under the running service
   * @testonly none
   */
  it("a restarted sweep resumes from its hint, and a corrupt hint restarts at 0 by name", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    await redeclare(w, "setup: ':'\n")
    await w.git(["fetch", "--quiet", "origin", "main"])
    await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
    const workdir = await workdirOf(w.git, { cwd: w.work })
    const environments = join(workdir, "environments")
    mkdirSync(environments, { recursive: true })
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    // Unique fixture work keeps the population stable independently of issue state.
    const head = (await w.git(["commit-tree", `${base}^{tree}`, "-p", base], "cursor fixture work\n")).trim()
    const paths: string[] = []
    for (let index = 0; index < 24; index++) {
      // Zero-padded: `git worktree list` sorts by path, so the registry order
      // must equal creation order for the slice assertions below.
      const path = join(environments, "27601-hint-" + String(index).padStart(2, "0"))
      await w.git(["worktree", "add", "--quiet", "--detach", path, head])
      paths.push(path)
    }
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    // 30105: every row of a service start carries that journal's own id, so a
    // cleanup batch is found by POSITION between its `charged` footer rows,
    // never by a run id. Each invocation opens a fresh journal; the newest one
    // is this invocation's.
    const journalRows = (): readonly Record<string, unknown>[] => {
      const dir = join(workdir, "logs", "post-merge")
      const names = (existsSync(dir) ? readdirSync(dir) : []).filter((name) => name.endsWith(".jsonl")).sort()
      const newest = names.at(-1)
      return newest === undefined ? [] : readRunLog(dir, newest.slice(0, -".jsonl".length))
    }
    // Only environment rows count: the sweep also logs cursor rows whose `path`
    // is the resume-hint file, and those are not environments evaluated.
    const envPrefix = environments + "/"
    const batches = (): string[][] => {
      const rows = journalRows()
      const footers = rows.flatMap((row, index) => (row.charged !== undefined ? [index] : []))
      return footers.map((footer, index) => {
        expect(rows[footer]!.charged, "each native cleanup batch stays within eight environments").toBeLessThanOrEqual(
          8,
        )
        const start = index === 0 ? 0 : footers[index - 1]! + 1
        return rows
          .slice(start, footer)
          .filter((row) => typeof row.path === "string" && (row.path as string).startsWith(envPrefix))
          .map((row) => String(row.path))
      })
    }
    const oneRound = async (): Promise<void> => {
      const stop = new AbortController()
      let rounds = 0
      const run = capture(w.work)
      try {
        expect(
          await queueCommand(
            w.work,
            run.io,
            {
              command: "up",
              intervalSeconds: 0,
              stop: stop.signal,
              afterRound: async (outcome) => {
                rounds++
                await waitForEnvironmentCleanup(workdir, outcome.run)
                if (rounds === 1) stop.abort()
              },
            },
            { json: true, workdir },
          ),
          run.stderr(),
        ).toBe(0)
      } finally {
        stop.abort()
      }
    }
    const hint = join(workdir, "state", "yrd", "environment-cleanup.json")
    try {
      await oneRound()
      expect(new Set(batches()[0]), "the first batch evaluates the head of the registry").toEqual(
        new Set(paths.slice(0, 8)),
      )
      expect(existsSync(hint), "the round writes its resume hint").toBe(true)
      const saved = JSON.parse(readFileSync(hint, "utf8")) as { cursorEnv: string }
      const offset = paths.findIndex((path) => basename(path) === saved.cursorEnv)
      expect(offset, "startup plus one round leave a nonzero persisted continuation").toBeGreaterThan(0)
      // A RESTART is a new command invocation: fresh cleanup state, same workdir.
      await oneRound()
      expect(new Set(batches()[0]), "the restarted sweep resumes at the persisted environment").toEqual(
        new Set(paths.slice(offset, offset + 8)),
      )
      // A corrupt hint is named with its path and starts at index 0.
      writeFileSync(hint, "{ not json")
      await oneRound()
      expect(new Set(batches()[0]), "a corrupt hint restarts its first batch at index 0").toEqual(
        new Set(paths.slice(0, 8)),
      )
      expect(
        allCleanupRows(workdir).some(
          (row) => row.result === "cursor-reset" && typeof row.path === "string" && row.path.includes(hint),
        ),
        "the corrupt hint is named with its path",
      ).toBe(true)
    } finally {
      census.mockRestore()
    }
  }, 120_000)
})

/**
 * A queue clone whose object store cannot be read (33946): every loose object
 * emptied, which is the incident's zero-byte `d952d609`, and the packs removed,
 * so the outcome does not depend on whether this clone happened to hold its
 * objects loose or packed. Both are corruptions of the mirror's own store, not
 * of the remote it reads.
 */
function unreadableObjectStore(repo: string): void {
  const objects = join(repo, ".git", "objects")
  for (const shared of readdirSync(objects)) {
    if (!/^[0-9a-f]{2}$/u.test(shared)) continue
    for (const name of readdirSync(join(objects, shared))) {
      const path = join(objects, shared, name)
      chmodSync(path, 0o644)
      writeFileSync(path, "")
    }
  }
  const pack = join(objects, "pack")
  if (!existsSync(pack)) return
  for (const name of readdirSync(pack)) {
    if (/\.(pack|idx)$/u.test(name)) unlinkSync(join(pack, name))
  }
}

describe("a service that cannot read its own queue clone pages instead of leaving the last healthy document (33946)", () => {
  /**
   * The reboot incident's Yrd arm: the mirror held a zero-byte object, this
   * service could not even resolve its own clone, and the document on disk was
   * the PREVIOUS service's — `state: healthy`, `publication: fresh at …` — so
   * nothing was told the queue was down. The failure happens in
   * `resolveQueueLocation`, before the loop that writes health ever runs, which
   * is why the page is written there rather than by a round.
   */
  it("writes an unhealthy document naming the Git failure, and the declared probe answers 2", async () => {
    const w = await world()
    await w.git(["config", "yrd.workdir", w.workdir])
    vi.stubEnv("YRD_WORKDIR", w.workdir)
    // The CLI's own resolution creates the queue-owned clone the service serves;
    // the corruption is applied to the clone, never to the remote.
    const location = await resolveQueueLocation(w.work, "main", process.env)
    unreadableObjectStore(location.repo)
    const run = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "queue", "up", "--queue", "main", "--json"], run.io), run.stderr()).toBe(
      2,
    )
    const document = parseQueueHealthDocument(readFileSync(join(location.workdir, QUEUE_HEALTH_DOCUMENT), "utf8"))
    const why = JSON.stringify(document)
    expect(document?.service, why).toBe("yrd")
    expect(document?.state, why).toBe("unhealthy")
    expect(document?.verdict, why).toEqual({ kind: "stopped" })
    expect(document?.error?.code, why).toBe("queue-mirror-unreadable")
    expect(document?.error?.cause, why).toContain(location.workdir)
    expect(document?.facts?.why, why).toBeTypeOf("string")
    expect(document?.error?.resolution.length ?? 0, why).toBeGreaterThan(0)
    // The same document and the same ladder the declared probe reads: exit 2 is
    // what the supervisor pages on, so the page and the command agree.
    expect(queueHealthExitCode(document?.state ?? "unknown")).toBe(2)
    // Nothing is held: no round ran, so this is not the line's stop.
    expect(document?.facts?.stopped).toBeUndefined()
  }, 120_000)
})

/**
 * @failure #41727 (@dev/5 re-measure of #41357, 2026-12-07 01:30–04:59 PST): 121 of 163 Hightea rounds took nothing,
 *          3,249 s and 39% of round wall at a median 25 s each. An empty round still read the queue's operational state,
 *          ran the override clock and fetched every change chain (roundOpen 11 s, expire-overrides 2 s, prePick 15 s)
 *          after its opening listing had already said nothing moved since the last empty round.
 * @level l2 (the real `queue up` loop, a real remote and a real event queue)
 * @consumer the Hightea and hh-dev queue services, whose idle polls cost a full round each
 */
describe("#41727 an idle round with nothing changed since the last empty round ends after its listing", () => {
  /** The remote sites each round's journal records, in order. */
  function remoteSites(workdir: string, run: string): string[] {
    return readRunLog(join(workdir, "logs"), run)
      .filter((row) => row.kind === "remote")
      .map((row) => String((row as { site?: unknown }).site))
  }

  async function waitingChange(w: World, branch: string): Promise<void> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, `${branch.replace("/", "-")}.txt`), "work\n")
    await w.git(["add", "-A"])
    await w.git(["commit", "--quiet", "-m", branch])
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "@dev/5", target: { branch: "main", remote: "origin" } })
  }

  it("once an empty round reads in full, later idle rounds list and stop, naming the round they match", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    const runs: string[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async (outcome) => {
          runs.push(outcome.run)
          if (runs.length === 4) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    expect(runs, run.stderr()).toHaveLength(4)
    const rowsOf = (id: string) => readRunLog(join(w.workdir, "logs"), id)
    // The instrument first: the opening round pays the full open, so its sites are recorded at all.
    expect(remoteSites(w.workdir, runs[0]!)).toContain("roundOpen")
    // A new queue's first round mints its notify floors, which moves the queue ref, so the next round reads in full
    // and says why: a write by an empty round is never mistaken for nothing having moved.
    expect(remoteSites(w.workdir, runs[1]!)).toContain("roundOpen")
    expect(
      rowsOf(runs[1]!).find((row) => row.kind === "observation" && row.subject === "round-not-skipped"),
    ).toMatchObject({ matched: runs[0], reason: "the opening listing moved since the last empty round" })
    for (const later of runs.slice(2)) {
      expect(remoteSites(w.workdir, later), later).toEqual(["roundListing"])
      const rows = rowsOf(later)
      expect(rows.find((row) => row.kind === "observation" && row.subject === "round-skipped")).toMatchObject({
        matched: runs[1],
      })
      expect(rows.find((row) => row.kind === "observation" && row.subject === "line")).toMatchObject({ waiting: 0 })
    }
  }, 120_000)

  it("a change submitted after an empty round runs the next round in full and merges", async () => {
    const w = await world()
    const run = capture(w.work)
    const stop = new AbortController()
    const runs: { run: string; merged: readonly string[] }[] = []
    const exit = await queueCommand(
      w.work,
      run.io,
      {
        command: "up",
        intervalSeconds: 0,
        stop: stop.signal,
        afterRound: async (outcome) => {
          runs.push({ run: outcome.run, merged: outcome.merged })
          if (runs.length === 1) await waitingChange(w, "task/41727-arrives")
          if (outcome.merged.length > 0 || runs.length === 4) stop.abort()
        },
      },
      { json: true, workdir: w.workdir },
    )
    expect(exit, run.stderr()).toBe(0)
    const merging = runs.find((round) => round.merged.length > 0)
    expect(merging, run.stderr()).toBeDefined()
    expect(runs.indexOf(merging!)).toBe(1)
    expect(remoteSites(w.workdir, merging!.run)).toContain("roundOpen")
  }, 120_000)
})

it("settles the branch's waiting submit request when it is withdrawn, with or without a queued change", async () => {
  const w = await world()
  const queued = "task/queued-and-waiting"
  const head = await submitTask(w, queued, "queued.txt")
  for (const branch of [queued, "task/only-waiting"]) {
    const file = fileSubmit(w, branch, head)
    const withdrawn = capture(w.work)
    expect(
      await queueCommand(
        w.work,
        withdrawn.io,
        { command: "withdraw", branch, by: "@dev/2" },
        { json: true, workdir: w.workdir },
      ),
      withdrawn.stderr(),
    ).toBe(0)
    expect(existsSync(file), withdrawn.stderr()).toBe(false)
    if (branch !== queued) {
      expect(JSON.parse(withdrawn.stdout())).toMatchObject({
        withdrawn: [],
        settledRequests: [{ branch, request: basename(file, ".json") }],
      })
    }
    expect(readQueueIntent(join(dirname(file), ".settled", basename(file)))).toMatchObject({
      branch,
      outcome: { kind: "refused", reason: "withdrawn by @dev/2 before the queue read it" },
    })
  }
  const store = createEventStore(w.work, "origin", selectionFor(w.git))
  expect((await readStatus(store, "main", queued))?.status).toBe("cancelled")
  const importing = stageQueueIntent(fileSubmit(w, "task/being-imported", head))
  const busy = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      busy.io,
      { command: "withdraw", branch: "task/being-imported", by: "@dev/2" },
      { workdir: w.workdir },
    ),
  ).toBe(1)
  expect(busy.stderr()).toContain(
    `the queue is importing submit request ${basename(importing, ".json")}: withdraw again once it shows in the queue`,
  )
}, 120_000)

describe("a watch on a branch that has a submit request (49129)", () => {
  const upRound = async (w: World): Promise<void> => {
    const run = capture(w.work)
    const stop = new AbortController()
    const request = {
      command: "up",
      intervalSeconds: 120,
      stop: stop.signal,
      afterRound: () => stop.abort(),
    } as const
    const options = { workdir: w.workdir, populateReference: true, spawnDrain: () => {} }
    expect(await queueCommand(w.work, run.io, request, options), run.stderr()).toBe(0)
  }
  const watch = async (w: World, term: string, says: string, json = false) => {
    const run = capture(w.work)
    const transport = (await w.git(["remote", "get-url", "origin"])).trim()
    const options = { json, workdir: w.workdir, localStatusStore: { path: join(w.workdir, "repo"), transport } }
    const request = { command: "list", watch: true, terms: [term], intervalSeconds: 1 } as const
    const code = queueCommand(w.work, run.io, request, options)
    const said = (words: string) =>
      vi.waitFor(() => expect(run.stdout(), run.stderr()).toContain(words), { timeout: 20_000, interval: 100 })
    await said(says)
    return { run, code, said }
  }
  const readings = ({ run }: Awaited<ReturnType<typeof watch>>) =>
    run
      .stdout()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { asOf: string; requested: unknown[] })

  it("follows it from the request to the merge, or to its failure", async () => {
    const w = await world()
    const release = join(dirname(w.work), "release")
    const held = [...waitingFor(`test ! -e ${shellQuote(release)}`, "the check was never released"), "test ! -e fails"]
    await redeclare(
      w,
      `checks:\n  - hold:\n      on: [submit]\n      run: |\n${held.map((line) => `        ${line}\n`).join("")}`,
    )
    await upRound(w)
    const authorPath = join(dirname(w.work), "author")
    await w.git(["clone", "--quiet", (await w.git(["remote", "get-url", "origin"])).trim(), authorPath])
    const author = gitIn(authorPath)
    await identity(author)
    const requested = async (branch: string, json = false) => {
      await author(["checkout", "--quiet", "-b", branch])
      await author(["commit", "--quiet", "--allow-empty", "-m", "watched"])
      fileSubmit(w, branch, (await author(["rev-parse", "HEAD"])).trim(), authorPath)
      return watch(w, branch, json ? '"requested":[{' : "the queue's next round imports it", json)
    }

    const watched = await requested("task/watched-from-its-request")
    const round = upRound(w)
    await watched.said("this copy doesn't show it yet")
    expect(watched.run.stdout().split("\nupdated ").at(-1)).not.toContain("not yet taken in")
    writeFileSync(release, "")
    await round
    expect(await watched.code, watched.run.stderr()).toBe(0)
    expect(watched.run.stdout()).toContain("✓ merged")
    expect(watched.run.stderr()).not.toContain("nothing in")

    writeFileSync(join(authorPath, "fails"), "")
    await author(["add", "fails"])
    const failing = await requested("task/watched-and-fails", true)
    await upRound(w)
    expect(await failing.code, failing.run.stderr()).toBe(1)
    const [first, last] = [readings(failing)[0]!, readings(failing).at(-1)!]
    expect(last.requested).toEqual([])
    expect(Date.parse(last.asOf)).toBeGreaterThan(Date.parse(first.asOf))
  }, 90_000)

  it("ends with what became of the request, not with the branch's earlier merge", async () => {
    const w = await world()
    const branch = "task/merged-before"
    const nowhere = join(dirname(w.work), "nowhere")
    const merged = await submitTask(w, branch, "before.txt")
    await upRound(w)
    const repeated = fileSubmit(w, branch, merged, nowhere)
    const again = await watch(w, branch, "✓ merged")
    expect(await again.code, again.run.stderr()).toBe(0)
    unlinkSync(repeated)

    fileSubmit(w, branch, "b".repeat(40), nowhere)
    const whole = capture(w.work)
    expect(await queueCommand(w.work, whole.io, { command: "list" }, { workdir: w.workdir }), whole.stderr()).toBe(0)
    expect(whole.stdout()).toContain(branch)
    expect(whole.stdout()).not.toContain("the queue's next round imports it")
    await submitTask(w, "task/older-lands", "older.txt")
    fileSubmit(w, "task/older-lands", "b".repeat(40), nowhere)
    const terms = ["Merged-Before", "before.txt"]
    const watches = await Promise.all(terms.map((term) => watch(w, term, '"requested":[{', true)))
    await upRound(w)
    for (const watched of watches) {
      expect(await watched.code, watched.run.stderr()).toBe(1)
      expect(readings(watched).at(-1)?.requested).toMatchObject([{ value: { branch, outcome: { kind: "refused" } } }])
    }

    const older = await watch(w, "older-lands", "✓ merged")
    expect(await older.code, older.run.stdout()).toBe(1)
    expect(older.run.stdout()).toContain("submit refused at")

    const request = fileSubmit(w, "task/vanishes", merged, nowhere)
    const vanished = await watch(w, "Task/Vanishes", "the queue's next round imports it")
    unlinkSync(request)
    expect(await vanished.code).toBe(2)
    expect(vanished.run.stderr()).toContain("matches Task/Vanishes")
  }, 90_000)
})

it("tells a withdrawal after the merge which commit is on main, and to submit a revert", async () => {
  const w = await world()
  const branch = "task/merged-before-its-withdrawal"
  await submitTask(w, branch, "merged.txt")
  const round = capture(w.work)
  expect(await queueCommand(w.work, round.io, { command: "run" }, { workdir: w.workdir }), round.stderr()).toBe(0)
  const merge = (await w.git(["ls-remote", "--refs", "origin", "refs/heads/main"])).split("\t")[0]!
  const late = capture(w.work)
  expect(
    await queueCommand(w.work, late.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
  ).toBe(1)
  expect(late.stderr()).toContain(`${branch} on main: already merged at ${merge} (event `)
  expect(late.stderr()).toContain("submit a revert")
  expect(late.stderr()).not.toContain("--retire")
  const next = fileSubmit(w, branch, "b".repeat(40))
  const early = capture(w.work)
  expect(
    await queueCommand(w.work, early.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
    early.stderr(),
  ).toBe(0)
  expect(existsSync(next)).toBe(false)
  expect(early.stdout()).toContain(`already merged at ${merge} (event `)
}, 60_000)

it("stops the running check of a change withdrawn mid-check and discards it, instead of judging it to the end", async () => {
  const w = await world()
  await redeclare(w, "checks:\n  - hold:\n      on: [submit]\n      run: exec sleep 40\n")
  await w.git(["fetch", "--quiet", "origin", "main"])
  await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
  const branch = "task/withdrawn-mid-check"
  await submitTask(w, branch, "mid-check.txt")
  const stop = new AbortController()
  const run = capture(w.work)
  const service = queueCommand(
    w.work,
    run.io,
    { command: "up", intervalSeconds: 0, stop: stop.signal },
    { json: true, workdir: w.workdir },
  )
  try {
    await vi.waitFor(async () => expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.kind).toBe("check"), {
      timeout: 15_000,
      interval: 100,
    })
    const withdrawn = capture(w.work)
    expect(
      await queueCommand(w.work, withdrawn.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
      withdrawn.stderr(),
    ).toBe(0)
    const asked = Date.now()
    await vi.waitFor(
      () => {
        const journals = readdirSync(join(w.workdir, "logs")).filter((name) => name.endsWith(".jsonl"))
        const lines = journals.flatMap((name) => readFileSync(join(w.workdir, "logs", name), "utf8").split("\n"))
        expect(lines.some((line) => line.includes('"kind":"discarded"') && line.includes(branch))).toBe(true)
      },
      { timeout: 20_000, interval: 200 },
    )
    expect(Date.now() - asked, run.stderr()).toBeLessThan(20_000)
  } finally {
    stop.abort()
    await service
  }
}, 60_000)

it("does not retry a check its withdraw stopped, even when the stopped run's log names a transport fault", async () => {
  const w = await world()
  await redeclare(
    w,
    "checks:\n  - hold:\n      on: [submit]\n      run: 'echo \"error: GET https://api.github.example/repos/x - 504\"; exec sleep 40'\n",
  )
  await w.git(["fetch", "--quiet", "origin", "main"])
  await w.git(["merge", "--quiet", "--ff-only", "origin/main"])
  const branch = "task/withdrawn-no-retry"
  await submitTask(w, branch, "no-retry.txt")
  const stop = new AbortController()
  const run = capture(w.work)
  const service = queueCommand(
    w.work,
    run.io,
    { command: "up", intervalSeconds: 0, stop: stop.signal },
    { json: true, workdir: w.workdir },
  )
  const journalLines = () =>
    readdirSync(join(w.workdir, "logs"))
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) => readFileSync(join(w.workdir, "logs", name), "utf8").split("\n"))
  try {
    await vi.waitFor(async () => expect((await readRunnerFacts(w.workdir)).latest?.activeStep?.kind).toBe("check"), {
      timeout: 15_000,
      interval: 100,
    })
    const withdrawn = capture(w.work)
    expect(
      await queueCommand(w.work, withdrawn.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
      withdrawn.stderr(),
    ).toBe(0)
    await vi.waitFor(
      () =>
        expect(journalLines().some((line) => line.includes('"kind":"discarded"') && line.includes(branch))).toBe(true),
      { timeout: 20_000, interval: 200 },
    )
    expect(journalLines().filter((line) => line.includes('"reason":"retried"') && line.includes(branch))).toEqual([])
  } finally {
    stop.abort()
    await service
  }
}, 60_000)

it("says which submission a withdrawn-before-execution record means, since an earlier one may have run", async () => {
  const w = await world()
  const branch = "task/withdrawn-before-execution"
  await submitTask(w, branch, "before.txt")
  const withdrawn = capture(w.work)
  expect(
    await queueCommand(w.work, withdrawn.io, { command: "withdraw", branch, by: "@dev/2" }, { workdir: w.workdir }),
    withdrawn.stderr(),
  ).toBe(0)
  const shown = capture(w.work)
  expect(
    await queueCommand(w.work, shown.io, { command: "show", branch }, { json: true, workdir: w.workdir }),
    shown.stderr(),
  ).toBe(0)
  expect(shown.stdout()).toMatch(
    /withdrawn before execution: the submission opened 20\d\d-[^ ]+ has no execution event; an earlier submission of this branch may have run/,
  )
}, 60_000)

/** @failure #44393 (@cto post-merge review of 8e3b8aa): a withdraw request filed by an older yrd during a landing was
 * settled as a permanent refusal, so the pending withdraw was dropped and the change it meant to stop merged.
 * @level l2 @consumer queue-run legacy withdraw intake
 * The intake settles every `withdraw()` error other than "nothing to withdraw"; a landing in progress is temporary.
 */
it("defers a legacy withdraw request during a landing and applies it once the landing settles open", async () => {
  const w = await world()
  const branch = "task/retry-withdraw"
  const head = await submitTask(w, branch, "retry.txt")
  const store = createEventStore(w.work, "origin", selectionFor(w.git))
  const queueTip = (await readEventQueue(store, "main")).tip
  const chain = await openEvents({ ...store, ref: changesRef("main", branch), writer: "yrd" })
  const at = new Date()
  await chain.append(
    [
      changeInput("verifying", { queueTip, at, commit: head }),
      changeInput("checking", { queueTip, at }),
      changeInput("merging", { queueTip, at, commit: head }),
    ],
    { expect: await chain.head() },
  )
  const paused = capture(w.work)
  expect(
    await queueCommand(
      w.work,
      paused.io,
      { by: "@chief", command: "pause", reason: "landing inspection" },
      { workdir: w.workdir },
    ),
    paused.stderr(),
  ).toBe(0)
  const file = join(requestIntentDirectory(w.workdir), "withdraw-task-retry.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        intent: "withdraw",
        queue: "main",
        branch,
        head,
        requester: "@dev/2",
        uid: process.getuid!(),
        at: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  )
  const first = capture(w.work)
  expect(await queueCommand(w.work, first.io, { command: "run" }, { workdir: w.workdir }), first.stderr()).toBe(0)
  expect(first.stderr()).toContain("deferred (attempt 1 of 3)")
  expect(first.stderr()).toContain("landing in progress")
  expect(readLegacyWithdrawIntent(file)).toMatchObject({ intent: "withdraw", branch, head, attempts: 1 })
  expect(existsSync(join(dirname(file), ".settled", basename(file)))).toBe(false)
  expect((await w.git(["ls-remote", "--refs", "origin", `refs/heads/${branch}`])).split("\t")[0]).toBe(head)
  // The landing settles open (stuck) rather than merged or ended, so the standing request can act on it.
  const afterLanding = (await readEventQueue(store, "main")).tip
  await chain.append(
    [changeInput("stuck", { queueTip: afterLanding, at: new Date(), commit: head, reason: "landing stalled" })],
    { expect: await chain.head() },
  )
  const second = capture(w.work)
  expect(await queueCommand(w.work, second.io, { command: "run" }, { workdir: w.workdir }), second.stderr()).toBe(0)
  expect(second.stderr()).toContain(`withdrew ${branch} at ${head}`)
  expect(readLegacyWithdrawIntent(file)).toBeUndefined()
  expect(readLegacyWithdrawIntent(join(dirname(file), ".settled", basename(file)))).toMatchObject({
    outcome: { kind: "withdrawn", head },
  })
  expect((await w.git(["ls-remote", "--refs", "origin", `refs/heads/${branch}`])).trim()).toBe("")
}, 120_000)
