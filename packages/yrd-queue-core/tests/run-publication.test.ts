/**
 * @reach fs-walk <fixture-only: queue run scans temporary remote and log workdirs>
 * How a round publishes what it merged, and what it does about a merge made outside it.
 *
 * @failure  A refused, lost or raced publication merges twice, loses a change, or stops the line for nothing.
 * @level    l3 (a real remote; the run driven end to end)
 * @consumer the queue operator, and every author whose change is in line
 */

import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it, vi } from "vitest"
import * as gitomic from "gitomic"
import { openEvents } from "gitomic/events"
import { recentCasRefusals } from "../src/log.ts"
import {
  changeName,
  createEventStore,
  changeInput,
  changesRef,
  drop,
  lookupRunIndex,
  markWithdrawn,
  queueRef,
  queueRun,
  readEventQueue,
  readStatus,
  refAt,
  submit,
  trailer,
  withdraw,
  WithdrawDeferred,
  writeQueueEvent,
  writeQueueOverride,
} from "../src/index.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import type { QueueRunOptions } from "../src/index.ts"
import * as verifying from "../src/verifying.ts"
import { appendChangeEvent, appendPublishedMerge, archiveQueue, QUEUE_RUN_WRITER } from "../src/events.ts"
import { runYrdProcess } from "../../yrd-cli/src/cli.ts"
import { roundHealthDocument } from "../src/service-health.ts"
import {
  pendingNotifies,
  beforeGitomicPublish,
  type World,
  world,
  createWorldEventQueue,
  checkRunning,
  submitCommit,
  remoteTarget,
  GITHUB_5XX,
  stubTransientBackoff,
  silenceStderr,
  logRecords,
  seamKeysNamed,
  messages,
  settleMergedNotices,
  removeWorldsAfterAll,
} from "./support/run-world.ts"

removeWorldsAfterAll()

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

it("leaves out a member withdrawn while its train lands one by one, and lands the others", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const [first, withdrawn, last] = ["task/train-a", "task/train-b", "task/train-c"] as const
  for (const [index, branch] of [first, withdrawn, last].entries()) await submitCommit(w, branch, `train-${index}.txt`)
  const target = { branch: "main", remote: "origin" }
  let acted = false
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (acted || !updates.some(({ ref }) => ref === "refs/heads/main")) return
    acted = true
    const onCancelled = (branch: string, head: string) =>
      markWithdrawn(w.workdir, "main", branch, head, new Date().toISOString())
    await withdraw(w.git, "origin", { branch: withdrawn, by: "@dev/2", target, onCancelled })
  })
  const run = "if test -f train-0.txt && test -f train-1.txt && test -f train-2.txt; then exit 2; fi"

  const checks: QueueRunOptions["checks"] = [{ name: "scoped", on: ["merge"], run }]
  const outcome = await queueRun({ ...(await w.options({})), train: 3, checks })

  expect(outcome).toMatchObject({ exitCode: 0, merged: [first, last], failed: [], stuck: [] })
  expect((await readStatus(store, "main", withdrawn)).status).toBe("cancelled")
}, 60_000)

it("asks to run a withdrawal again when the queue writes to the change in the same moment (49129)", async () => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/withdrawn-beside-verifying"
  const commit = await submitCommit(w, branch, "beside.txt")
  const queueTip = (await readEventQueue(store, "main")).tip
  let writes = 1
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (!updates.some(({ ref }) => ref === changesRef("main", branch)) || writes-- !== 1) return
    const chain = await openEvents({ ...store, ref: changesRef("main", branch), writer: "yrd" })
    await chain.append([changeInput("verifying", { queueTip, at: new Date(), commit })], { expect: await chain.head() })
  })
  const request = { branch, by: "@dev/2", target: { branch: "main", remote: "origin" } }
  const said = await withdraw(gitIn(w.work), "origin", request).catch((cause: unknown) => cause)
  expect(String(said)).toContain("in the same moment; run it again")
  expect(said).not.toBeInstanceOf(WithdrawDeferred)
  expect((await readStatus(store, "main", branch)).status).toBe("verifying")
  await withdraw(gitIn(w.work), "origin", request)
  expect((await readStatus(store, "main", branch)).status).toBe("cancelled")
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
it.each(["submitted", "found mid-merge"])("stops a change after three not-landed rounds: %s", async (start) => {
  const w = await world()
  const store = createEventStore(w.work, "origin", gitIn(w.work).selection)
  await createWorldEventQueue(w)
  const branch = "task/transport-repeat"
  const commit = await submitCommit(w, branch, "one.txt")
  const ref = changesRef("main", branch)
  let found = (await readStatus(store, "main", branch)).tip ?? ""
  if (start === "found mid-merge") {
    for (const type of ["verifying", "checking", "merging"] as const) {
      found = await appendChangeEvent(store, "main", branch, found, { type, at: new Date(), commit })
    }
  }
  const markers = new Set<unknown>()
  let refused = 0
  using _publish = beforeGitomicPublish(async (_repo, updates) => {
    if (!updates.some((update) => update.ref === ref) || !updates.some((update) => update.ref === "refs/heads/main")) {
      return
    }
    refused++
    throw new Error("injected transport outage before atomic push")
  })
  const options = { ...(await w.options({ exit: 0 })), notify: undefined }
  for (const count of [1, 2, 3]) {
    const outcome = await queueRun(options)
    const tried = logRecords(outcome).filter((row) => row.subject === "publication-not-landed")
    expect(tried).toEqual([expect.objectContaining({ kind: "warning", branch, ref, count })])
    markers.add(tried[0]?.marker)
    expect(outcome.exitCode).toBe(count === 3 ? 2 : 0)
    expect(outcome.stuck).toEqual(count === 3 ? [branch] : [])
    expect((await readStatus(store, "main", branch)).status).toBe(count === 3 ? "stuck" : "merging")
  }
  expect(refused).toBe(3)
  expect(readFileSync(w.checkLog, "utf8").trim().split("\n"), "checked once, then only published again").toHaveLength(1)
  expect(markers.size, "every try names the one marker this queue wrote after its checks").toBe(1)
  expect(markers).not.toContain(found)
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
