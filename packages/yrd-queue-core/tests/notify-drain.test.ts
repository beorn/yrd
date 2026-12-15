/**
 * @failure the detached drain delivers a journal row twice or out of order, runs two splices at once, or
 *          publishes a settled receipt that does not match what was delivered (hh 41244).
 * @level   l3 (real journal files and flock locks under its own fixture workdir)
 * @consumer queue operator and merge-queue notification recipient
 * @reach   fs-walk <fixture-only: counts setup stamp directories under its own fixture workdir>
 * @testonly none
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"

// One switch for the sweep timing row's write (@cto ed51a561): off, every append goes to the real file system.
const sweepRowWrite = vi.hoisted(() => ({ fails: false }))
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>()
  return {
    ...real,
    appendFileSync: ((...args: Parameters<typeof real.appendFileSync>) => {
      if (sweepRowWrite.fails && String(args[1]).includes('"kind":"sweep"')) {
        throw new Error("ENOSPC: no space left on device, write")
      }
      return real.appendFileSync(...args)
    }) as typeof real.appendFileSync,
  }
})
import { tryAcquireFlock } from "@bearly/flock"
import {
  appendPendingNotify,
  notifyPendingPath,
  type PendingNotifyRow,
  pendingStates,
  readPendingNotifies,
} from "../src/notify-pending.ts"
import {
  detachDrain,
  drainPendingNotifies,
  drainSweptAt,
  notifyDrainDue,
  notifyDrainLock,
  notifyDrainLogPath,
  notifyDrainRunning,
  requeueFailedNotifies,
  sweepNotifyDrain,
} from "../src/notify-drain.ts"
import { selfInvocation } from "../src/self-invocation.ts"
import type { OutsideRound } from "../src/with-notify.ts"
import { testGitIn } from "../../../tests/support/test-git-in.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type Fixture = Readonly<{
  workdir: string
  log: string
  context: OutsideRound
  row(key: string, state: PendingNotifyRow["state"], extra?: Partial<PendingNotifyRow>): PendingNotifyRow
}>

async function fixture(entries: readonly string[] = ["recorder"]): Promise<Fixture> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-notify-drain-")))
  roots.push(root)
  const repo = join(root, "repo")
  const seed = testGitIn(root)
  await seed(["init", "--quiet", "--initial-branch=main", repo])
  const git = testGitIn(repo)
  await git(["config", "user.email", "notify@yrd.test"])
  await git(["config", "user.name", "yrd"])
  writeFileSync(join(repo, "file.txt"), "x\n")
  await git(["add", "file.txt"])
  await git(["commit", "--quiet", "-m", "one commit"])
  const targetSha = (await git(["rev-parse", "HEAD"])).trim()
  const log = join(root, "notify.log")
  const script = join(root, "notify.sh")
  writeFileSync(script, `#!/bin/sh\ncat >> "${log}"\n`)
  chmodSync(script, 0o755)
  const workdir = join(root, "queue")
  const row = (key: string, state: PendingNotifyRow["state"], extra: Partial<PendingNotifyRow> = {}) => {
    const [eventId, entry] = key.split(":")
    if (eventId === undefined || entry === undefined) throw new Error(`${key} is not endingId:entry`)
    return {
      key,
      state,
      branch: "task/thing",
      targetSha,
      eventId,
      entry,
      notice: {
        record: "merged" as const,
        change: `task/thing@${"b".repeat(40)}`,
        endingId: eventId,
        endedAt: "2026-12-06T00:00:00.000Z",
      },
      queuedAt: "2026-12-06T00:00:01.000Z",
      ...extra,
    }
  }
  return {
    context: {
      git,
      repo,
      targetSha,
      workdir,
      tempRoot: join(root, "tmp"),
      notify: entries.map((name) => ({ name, on: ["merged"] as const, run: script })),
      setup: "true",
    },
    log,
    row,
    workdir,
  }
}

function lines(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []
}

describe("the notify drain", () => {
  it("delivers queued rows in journal order and journals each answer", async () => {
    const f = await fixture(["recorder", "release"])
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    appendPendingNotify(f.workdir, f.row("e2:release", "queued"))
    const summary = await drainPendingNotifies(f.context)
    expect(summary).toMatchObject({ delivered: 2, failed: 0, left: 0, unrecorded: 0 })
    const sent = lines(f.log).map((line) => /"endingId":"(e\d)"/u.exec(line)?.[1])
    expect(sent).toEqual(["e1", "e2"])
    expect(readPendingNotifies(f.workdir).map((each) => [each.key, each.state, each.result])).toEqual([
      ["e1:recorder", "delivered", "delivered"],
      ["e2:release", "delivered", "delivered"],
    ])
    expect(notifyDrainDue(f.workdir)).toBe(false)
  })

  it("delivers every queued row before it records any receipt, so a slow receipt delays no notice (42517)", async () => {
    const f = await fixture(["recorder", "release"])
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    appendPendingNotify(f.workdir, f.row("e1:release", "queued"))
    appendPendingNotify(f.workdir, f.row("e2:recorder", "queued"))
    // A row whose receipt always fails, ahead of the new rows, as Hightea's three stuck rows were on 2026-12-08.
    appendPendingNotify(
      f.workdir,
      f.row("e0:recorder", "delivered", { result: "delivered", attempts: 1, receipt: "pending" }),
    )
    const deliveredAtEachReceipt: number[] = []
    const draining = drainPendingNotifies(f.context, {
      record: async (row) => {
        deliveredAtEachReceipt.push(lines(f.log).length)
        if (row.eventId === "e0") throw new Error("this receipt always fails")
        return "recorded"
      },
    })
    // The failed receipt is still surfaced, after every row behind it got its delivery and its receipt.
    await expect(draining).rejects.toThrow("this receipt always fails")
    expect(lines(f.log)).toHaveLength(3)
    expect(deliveredAtEachReceipt).toEqual([3, 3, 3, 3])
    expect(readPendingNotifies(f.workdir).map((each) => [each.key, each.receipt])).toEqual([
      ["e1:recorder", "recorded"],
      ["e1:release", "recorded"],
      ["e2:recorder", "recorded"],
      ["e0:recorder", "pending"],
    ])
  })

  it("retries a row a killed drain left delivering, exactly once", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    appendPendingNotify(f.workdir, f.row("e1:recorder", "delivering"))
    expect((await drainPendingNotifies(f.context))?.delivered).toBe(1)
    expect((await drainPendingNotifies(f.context))?.delivered).toBe(0)
    expect(lines(f.log)).toHaveLength(1)
    expect(pendingStates(f.workdir).get("e1:recorder")?.state).toBe("delivered")
  })

  it("fails a row naming an entry the declaration no longer lists, without blocking the row behind it", async () => {
    const f = await fixture(["recorder"])
    appendPendingNotify(f.workdir, f.row("e1:gone", "queued"))
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    const summary = await drainPendingNotifies(f.context)
    expect(summary).toMatchObject({ delivered: 1, failed: 1, left: 0, unrecorded: 0 })
    expect(pendingStates(f.workdir).get("e1:gone")).toMatchObject({
      state: "failed",
      result: "failed",
      failure: expect.stringContaining("entry gone, which the declaration no longer lists"),
    })
    expect(pendingStates(f.workdir).get("e1:recorder")?.state).toBe("delivered")
  })

  it("re-queues every failed row once, so a failure the system caused is retried", async () => {
    const f = await fixture(["recorder"])
    // A settled failure and a settled delivery: only the failure may come back, and a second failure stays terminal.
    appendPendingNotify(
      f.workdir,
      f.row("e1:gone", "failed", {
        attempts: 2,
        failure: "credential file is unreadable: ENOENT",
        reason: "credential file is unreadable: ENOENT",
        result: "failed",
      }),
    )
    appendPendingNotify(f.workdir, f.row("e2:recorder", "delivered", { result: "delivered" }))
    // An entry's own refusal is its answer, not a system-caused failure: it is never handed back.
    appendPendingNotify(
      f.workdir,
      f.row("e3:recorder", "failed", {
        result: "refused",
        reason: "entry refused",
        failure: "entry refused",
      }),
    )
    expect(requeueFailedNotifies(f.workdir)).toEqual({ requeued: 1, delivered: 1, queued: 0, refused: 1 })
    expect(pendingStates(f.workdir).get("e1:gone")).toMatchObject({ state: "queued", attempts: 0 })
    expect(pendingStates(f.workdir).get("e1:gone")?.failure).toBeUndefined()
    expect(pendingStates(f.workdir).get("e2:recorder")?.state).toBe("delivered")
    // Idempotent: a second run requeues nothing and skips the row it just put back in line.
    expect(requeueFailedNotifies(f.workdir)).toEqual({ requeued: 0, delivered: 1, queued: 1, refused: 1 })
    expect(pendingStates(f.workdir).get("e3:recorder")).toMatchObject({ state: "failed", result: "refused" })
    // The drain spends exactly the one try the requeue opened, and the row is terminal again.
    const summary = await drainPendingNotifies(f.context)
    expect(summary).toMatchObject({
      delivered: 0,
      failed: 1,
      left: 0,
      firstFailure: {
        entry: "gone",
        ending: "e1",
        branch: "task/thing",
        reason: expect.stringContaining("entry gone"),
      },
    })
    expect(pendingStates(f.workdir).get("e1:gone")?.state).toBe("failed")
    expect(lines(f.log)).toHaveLength(0)
    // The drain says the failure itself, with a count and the first reason, in its own log.
    const drainLog = readFileSync(notifyDrainLogPath(f.workdir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(drainLog).toContainEqual(
      expect.objectContaining({ kind: "drain-failed", failed: 1, entry: "gone", ending: "e1" }),
    )
  })

  it("answers undefined while another drain holds the lock, delivering nothing", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    const held = tryAcquireFlock(notifyDrainLock(f.workdir), { createParent: true, body: "" })
    if (held === null) throw new Error("the fixture could not take the drain lock it just created")
    expect(notifyDrainRunning(f.workdir)).toBe(true)
    try {
      expect(await drainPendingNotifies(f.context)).toBeUndefined()
    } finally {
      held.release()
    }
    expect(lines(f.log)).toHaveLength(0)
    expect(pendingStates(f.workdir).get("e1:recorder")?.state).toBe("queued")
    expect(notifyDrainRunning(f.workdir)).toBe(false)
  })

  it("does nothing at all when the journal is empty", async () => {
    const f = await fixture()
    expect(await drainPendingNotifies(f.context)).toMatchObject({ delivered: 0, failed: 0, left: 0, unrecorded: 0 })
    expect(existsSync(notifyDrainLock(f.workdir))).toBe(false)
  })

  it("sweeps once when a row is due, and never while another drain runs or nothing is owed", async () => {
    const f = await fixture()
    const started: { argv: readonly string[]; cwd: string }[] = []
    const spawn = (input: { argv: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }) => {
      started.push({ argv: [...input.argv], cwd: input.cwd })
    }
    expect(sweepNotifyDrain({ workdir: f.workdir, repo: f.context.repo, spawn })).toBe(false)
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    expect(sweepNotifyDrain({ workdir: f.workdir, repo: f.context.repo, spawn })).toBe(true)
    expect(started).toHaveLength(1)
    expect(started[0]?.argv.slice(-2)).toEqual(["queue", "drain-notify"])
    expect(started[0]?.cwd).toBe(f.context.repo)
    const held = tryAcquireFlock(notifyDrainLock(f.workdir), { createParent: true, body: "" })
    if (held === null) throw new Error("the fixture could not take the drain lock it just created")
    try {
      expect(sweepNotifyDrain({ workdir: f.workdir, repo: f.context.repo, spawn })).toBe(false)
    } finally {
      held.release()
    }
    expect(started).toHaveLength(1)
  })
  it("starts the drain inside the runner's process group, so the identity file it inherits outlives it (41937)", () => {
    const calls: Array<{ options: Record<string, unknown> }> = []
    const bun = Bun as unknown as { spawn: typeof Bun.spawn }
    const original = bun.spawn
    bun.spawn = ((_argv: readonly string[], options: Record<string, unknown>) => {
      calls.push({ options })
      return { unref() {} }
    }) as unknown as typeof Bun.spawn
    try {
      const root = mkdtempSync(join(tmpdir(), "yrd-drain-detach-"))
      roots.push(root)
      detachDrain({
        argv: ["bun", "yrd"],
        cwd: process.cwd(),
        env: { HAB_ID_TOKEN_FILE: "/tmp/identity" },
        log: join(root, "sweep.log"),
      })
      expect(calls).toHaveLength(1)
      // A detached child leaves the runner's group; ahpd then discards the identity it inherited.
      expect(calls[0]?.options.detached).not.toBe(true)
    } finally {
      bun.spawn = original
    }
  })

  it("re-enters the runtime launcher with its `yrd` program name, so the child parses `queue`, not the mode", () => {
    const original = process.argv
    process.argv = ["/usr/bin/bun", "/hh/dev/tools/yrd-runtime.mjs", "yrd", "queue", "run"]
    try {
      expect(selfInvocation()).toEqual(["/usr/bin/bun", "/hh/dev/tools/yrd-runtime.mjs", "yrd"])
    } finally {
      process.argv = original
    }
  })

  it("warns and records a refused sweep when the detached child refuses after spawn", async () => {
    const f = await fixture()
    const reason = "test@main helper changed; restart test-queue"
    const log = join(f.workdir, "logs", "notify-drain", "sweep.log")
    const said: string[] = []
    const original = process.stderr.write
    process.stderr.write = ((chunk: string | Uint8Array) => {
      said.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      detachDrain(
        {
          argv: ["bun", "-e", `console.error("unrelated\\nyrd notify drain: ${reason}"); process.exit(70)`],
          cwd: f.context.repo,
          env: process.env,
          log,
        },
        f.workdir,
      )
      for (let i = 0; i < 100 && !existsSync(notifyDrainLogPath(f.workdir)); i++) await Bun.sleep(20)
    } finally {
      process.stderr.write = original
    }
    expect(said.join("")).toContain(`WARN yrd notify drain: ${reason}`)
    expect(JSON.parse(readFileSync(notifyDrainLogPath(f.workdir), "utf8"))).toMatchObject({
      kind: "sweep-refused",
      reason,
    })
  })

  it("warns on the managed runner stream when a detached launch is refused", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    const said: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      said.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      expect(
        sweepNotifyDrain({
          workdir: f.workdir,
          repo: f.context.repo,
          queue: "/somewhere/yrd.git#main",
          spawn: () => {
            throw new Error("no such executable")
          },
        }),
      ).toBe(false)
    } finally {
      process.stderr.write = original
    }
    expect(said.join("")).toContain(
      "WARN yrd notify drain: /somewhere/yrd.git#main could not start (no such executable)",
    )
    expect(said.join("")).toContain("1 row(s) stay queued")
    expect(said.join("")).toContain("yrd queue drain-notify --queue")
  })

  it("warns with the queue and journal when the sweep cannot read pending rows", async () => {
    const f = await fixture()
    const journal = notifyPendingPath(f.workdir)
    mkdirSync(f.workdir, { recursive: true })
    writeFileSync(journal, "broken-row\n")
    const said: string[] = []
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      said.push(String(chunk))
      return true
    })
    const queue = "/somewhere/yrd.git#main"
    const spawn = vi.fn()
    try {
      expect(sweepNotifyDrain({ workdir: f.workdir, repo: f.context.repo, queue, spawn })).toBe(false)
    } finally {
      stderr.mockRestore()
    }
    expect(spawn).not.toHaveBeenCalled()
    expect(said.join("")).toMatch(/^WARN yrd notify drain:/u)
    expect(said.join("")).toContain(queue)
    expect(said.join("")).toContain(journal)
  })

  it("hands the child the round's own queue address and project root, and a log outside the caller's stdio", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    const started: { argv: readonly string[]; log: string }[] = []
    expect(
      sweepNotifyDrain({
        workdir: f.workdir,
        repo: f.context.repo,
        queue: "/somewhere/yrd-high.git#main",
        projectRoot: "/hh/high",
        spawn: (input) => {
          started.push({ argv: [...input.argv], log: input.log })
        },
      }),
    ).toBe(true)
    expect(started).toHaveLength(1)
    const argv = started[0]?.argv ?? []
    expect(argv).toContain("--queue")
    expect(argv[argv.indexOf("--queue") + 1]).toBe("/somewhere/yrd-high.git#main")
    expect(argv).toContain("--project-root")
    expect(argv[argv.indexOf("--project-root") + 1]).toBe("/hh/high")
    // The child's output goes to its own file under the queue's log tree, never the caller's stderr.
    expect(started[0]?.log).toBe(join(f.workdir, "logs", "notify-drain", basename(started[0]?.log ?? "")))
  })

  // @failure a slow sweep (Hightea p50 95.8 s against deliveries of ~2 s) could not be attributed: the drain wrote
  // no time for its launch, lock, read or receipt phases (42724, @cto 00f81c8a).
  it("writes one sweep row per drain it ran, timing launch, lock, read, deliveries and receipts (42724)", async () => {
    const f = await fixture(["recorder", "release"])
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    appendPendingNotify(f.workdir, f.row("e1:release", "queued"))
    const sweptAt = Date.now() - 1500
    const summary = await drainPendingNotifies(f.context, {
      sweptAt,
      record: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        return "recorded"
      },
    })
    expect(summary).toMatchObject({ delivered: 2, failed: 0 })
    const sweeps = readFileSync(notifyDrainLogPath(f.workdir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.kind === "sweep")
    expect(sweeps).toHaveLength(1)
    const sweep = sweeps[0] ?? {}
    expect(Object.keys(sweep).sort()).toEqual(
      [
        "at",
        "deliveries",
        "deliveryMs",
        "kind",
        "launchMs",
        "lockMs",
        "ok",
        "readMs",
        "receiptMs",
        "receipts",
        "totalMs",
      ].sort(),
    )
    expect(sweep).toMatchObject({ ok: true, deliveries: 2, receipts: 2 })
    expect(sweep.launchMs as number).toBeGreaterThanOrEqual(1500)
    expect(sweep.receiptMs as number).toBeGreaterThanOrEqual(80)
    const phases = ["launchMs", "lockMs", "readMs", "deliveryMs", "receiptMs"].map((key) => sweep[key] as number)
    for (const ms of phases) expect(Number.isInteger(ms) && ms >= 0).toBe(true)
    expect(sweep.totalMs as number).toBeGreaterThanOrEqual(phases.reduce((sum, ms) => sum + ms, 0) - phases.length)
    // A drain started without the sweep's time names no launch phase, and a drain that finds the lock held runs no
    // sweep, so it writes no row.
    appendPendingNotify(f.workdir, f.row("e2:recorder", "queued"))
    await drainPendingNotifies(f.context)
    const held = tryAcquireFlock(notifyDrainLock(f.workdir), { createParent: true, body: "" })
    appendPendingNotify(f.workdir, f.row("e3:recorder", "queued"))
    expect(await drainPendingNotifies(f.context)).toBeUndefined()
    held?.release()
    const after = readFileSync(notifyDrainLogPath(f.workdir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.kind === "sweep")
    expect(after).toHaveLength(2)
    expect(after[1]).not.toHaveProperty("launchMs")
    expect(after[1]).toMatchObject({ deliveries: 1, receipts: 0 })
  })

  // @failure a sweep time after the drain's entry (a clock step) dropped launchMs with no word, so a reader could not
  // tell a hand-run drain from a broken clock (42724 follow-up, @cto b868dd83).
  it("names a sweep time after the drain's entry instead of dropping the launch phase (42724)", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    await drainPendingNotifies(f.context, { sweptAt: Date.now() + 60_000 })
    const sweep = readFileSync(notifyDrainLogPath(f.workdir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((row) => row.kind === "sweep")
    expect(sweep).toMatchObject({ launchMs: null, deliveries: 1 })
    expect(sweep?.launchWhy).toMatch(/^the sweep time \d+ is \d+ ms after this drain's entry \d+/u)
    expect(sweep?.totalMs as number).toBeGreaterThanOrEqual(0)
  })

  it("hands the drain the sweep's start time, the same ms its log is named for (42724)", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    const started: { env: NodeJS.ProcessEnv; log: string }[] = []
    sweepNotifyDrain({
      workdir: f.workdir,
      repo: f.context.repo,
      env: { PATH: "/usr/bin" },
      spawn: (input) => {
        started.push({ env: input.env, log: input.log })
      },
    })
    const named = /sweep-(\d+)-\d+\.log$/u.exec(started[0]?.log ?? "")?.[1]
    expect(named).toBeDefined()
    expect(started[0]?.env).toMatchObject({ PATH: "/usr/bin", YRD_DRAIN_SWEPT_AT: named })
    // The drain reads it back as its sweptAt; absent is a hand-run drain, and a value no sweep wrote is refused.
    expect(drainSweptAt(started[0]?.env ?? {})).toEqual({ sweptAt: Number(named) })
    expect(drainSweptAt({})).toEqual({})
    expect(() => drainSweptAt({ YRD_DRAIN_SWEPT_AT: "soon" })).toThrow('YRD_DRAIN_SWEPT_AT is "soon"')
  })

  it("reads the rows under the lock, so a row written just before the lock is taken is delivered", async () => {
    const f = await fixture()
    // A rival drain settles e1 and releases just before this one takes the lock; the row must be seen, not missed.
    const summary = await drainPendingNotifies(f.context, {
      beforeLock: () => appendPendingNotify(f.workdir, f.row("e1:recorder", "queued")),
    })
    expect(summary).toMatchObject({ delivered: 1, failed: 0, left: 0 })
    expect(lines(f.log)).toHaveLength(1)
  })

  it("tolerates a torn final line (a killed append) and says so once, keeping the rows before it", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    appendFileSync(join(f.workdir, "notify-pending.jsonl"), '{"key":"e2:recorder","state":"que')
    const said: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      said.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      expect(readPendingNotifies(f.workdir).map((row) => row.key)).toEqual(["e1:recorder"])
      expect(readPendingNotifies(f.workdir).map((row) => row.key)).toEqual(["e1:recorder"])
    } finally {
      process.stderr.write = original
    }
    expect(said.filter((line) => line.includes("torn line"))).toHaveLength(1)
    expect((await drainPendingNotifies(f.context))?.delivered).toBe(1)
  })

  it("repairs a torn tail by byte, so a multibyte row is never cut mid-character", async () => {
    const f = await fixture()
    // An em dash, check mark and arrow make the string index and the byte offset disagree.
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued", { reason: "refused — ✓ → keep going" }))
    appendFileSync(join(f.workdir, "notify-pending.jsonl"), '{"key":"e2:recorder","state":"que')
    // The next append repairs the torn tail first; a character-index truncate would cut e1's multibyte row.
    appendPendingNotify(f.workdir, f.row("e2:recorder", "queued"))
    const rows = readPendingNotifies(f.workdir)
    expect(rows.map((each) => each.key)).toEqual(["e1:recorder", "e2:recorder"])
    expect(rows[0]?.reason).toBe("refused — ✓ → keep going")
  })

  it("is loud when the lock cannot be opened, instead of reading it as another drain holding it", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    // A directory where the lock file belongs makes the open fail (EISDIR); that is an error, not "held".
    mkdirSync(notifyDrainLock(f.workdir))
    await expect(drainPendingNotifies(f.context)).rejects.toThrow()
  })

  // @failure the sweep timing row was written in the drain's finally, so an append that threw (disk full, unwritable
  // log) replaced the drain's own error or failed a drain that had done all its work (@cto ed51a561).
  it("a timing row that cannot be written leaves the drain's result and names itself on stderr (42724)", async () => {
    const f = await fixture()
    appendPendingNotify(f.workdir, f.row("e1:recorder", "queued"))
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    sweepRowWrite.fails = true
    let warned = ""
    try {
      const summary = await drainPendingNotifies(f.context)
      expect(summary).toMatchObject({ delivered: 1, failed: 0, left: 0 })
    } finally {
      sweepRowWrite.fails = false
      warned = stderr.mock.calls.map(([text]) => String(text)).join("")
      stderr.mockRestore()
    }
    expect(warned).toContain("yrd notify drain: the sweep timing row was not written to")
    expect(warned).toContain("ENOSPC")
    expect(readFileSync(notifyDrainLogPath(f.workdir), "utf8")).not.toContain('"kind":"sweep"')
  })
})

// @failure hh #43252 (@cto 27a443c4, a6352573): GitHub refused every receipt push with 403 for 14 h and the drain wrote
// only journal rows, so nobody was told. A refused publication pages the queue's owner once per cause.
describe("a refused receipt push pages once per cause (hh #43252)", () => {
  const refused403 =
    "Transaction publication to /q/repo refs/yrd/main/changes/task/thing is unknown; do not blindly retry. git push failed " +
    "(128): remote: Write access to repository not granted.\nfatal: unable to access 'https://github.com/beorn/hh-dev.git/': " +
    "The requested URL returned error: 403"

  async function pagerFixture(): Promise<Fixture & { pages(): Record<string, unknown>[] }> {
    const f = await fixture(["recorder"])
    const pageLog = join(f.workdir, "..", "pages.log")
    const pager = join(f.workdir, "..", "pager.sh")
    writeFileSync(pager, `#!/bin/sh\ncat >> "${pageLog}"\necho >> "${pageLog}"\n`)
    chmodSync(pager, 0o755)
    const context = {
      ...f.context,
      notify: [...f.context.notify, { name: "pager", on: ["receipt-refused"] as const, run: pager }],
    }
    return {
      ...f,
      context,
      pages: () =>
        lines(pageLog)
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>),
    }
  }

  async function drainRefusing(f: Fixture, keys: readonly string[], refuse: (row: PendingNotifyRow) => Error | "ok") {
    for (const key of keys) appendPendingNotify(f.workdir, f.row(key, "queued"))
    await drainPendingNotifies(f.context, {
      record: async (row) => {
        const answer = refuse(row)
        if (answer === "ok") return "recorded"
        throw answer
      },
    }).catch(() => undefined)
  }

  function deferralRows(workdir: string): Record<string, unknown>[] {
    return readFileSync(notifyDrainLogPath(workdir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.kind === "receipt-deferred")
  }

  function receiptRows(workdir: string): Record<string, unknown>[] {
    return readFileSync(notifyDrainLogPath(workdir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.kind === "receipt")
  }

  it("50 rows refused with the same 403 page once, and every row names the page it counts under", async () => {
    const f = await pagerFixture()
    const keys = Array.from({ length: 50 }, (_, i) => `r${String(i)}:recorder`)
    await drainRefusing(f, keys, () => new Error(refused403))
    const pages = f.pages()
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({ record: "receipt-refused" })
    expect(String(pages[0]?.reason)).toContain("403")
    expect(pages[0]).toMatchObject({ rows: 50 })
    // hh #43434: the first refusal defers the other 49, so the journal holds one refused row and one deferral row,
    // and both name the one page.
    const rows = receiptRows(f.workdir)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ paged: true })
    const deferred = deferralRows(f.workdir)
    expect(deferred).toHaveLength(1)
    expect(deferred[0]).toMatchObject({ rows: 49, page: rows[0]?.page })
    expect(String(rows[0]?.page)).toMatch(/^receipt-refused:/u)
  })

  it("a cause that clears (a receipt records) and comes back pages a second time", async () => {
    const f = await pagerFixture()
    await drainRefusing(f, ["a1:recorder", "a2:recorder"], () => new Error(refused403))
    await drainRefusing(f, ["b1:recorder"], () => "ok")
    await drainRefusing(f, ["c1:recorder"], () => new Error(refused403))
    expect(f.pages()).toHaveLength(2)
  })

  it("a CAS conflict or a failure that is not a refusal pages nobody", async () => {
    const f = await pagerFixture()
    appendPendingNotify(f.workdir, f.row("k1:recorder", "queued"))
    await drainPendingNotifies(f.context, { record: async () => "conflict" })
    await drainRefusing(f, ["k2:recorder"], () => new Error("ENOSPC: no space left on device, write"))
    expect(f.pages()).toHaveLength(0)
  })

  // @failure hh #43434: GitHub refused every Hightea receipt push for a day; each sweep still pushed all 199 pending rows
  // at ~12.7 s each (95.9% of sweep time, one sweep 78 min). A credential refusal holds for every ref, so after the
  // first one the rest of the sweep's receipts wait for the next sweep: pending, counted on the page, one journal row.
  it("a credential refusal tries one push per sweep and leaves the rest pending for the next (hh #43434)", async () => {
    const f = await pagerFixture()
    const keys = Array.from({ length: 20 }, (_, i) => `d${String(i)}:recorder`)
    let pushes = 0
    await drainRefusing(f, keys, () => {
      pushes++
      return new Error(refused403)
    })
    expect(pushes).toBe(1)
    const owed = readPendingNotifies(f.workdir).filter(
      (row) => row.receipt !== "recorded" && row.receipt !== "unrecorded",
    )
    expect(owed).toHaveLength(20)
    expect(deferralRows(f.workdir)[0]).toMatchObject({ rows: 19, cause: expect.stringContaining("403") })
    // The next sweep, with the grant back, records every one of them.
    pushes = 0
    await drainRefusing(f, [], () => {
      pushes++
      return "ok"
    })
    expect(pushes).toBe(20)
    expect(readPendingNotifies(f.workdir).every((row) => row.receipt === "recorded")).toBe(true)
  })

  it("a refusal that lasts across sweeps defers again without a second page (hh #43434)", async () => {
    const f = await pagerFixture()
    const keys = Array.from({ length: 20 }, (_, i) => `g${String(i)}:recorder`)
    await drainRefusing(f, keys, () => new Error(refused403))
    expect(f.pages()).toHaveLength(1)
    let pushes = 0
    await drainRefusing(f, [], () => {
      pushes++
      return new Error(refused403)
    })
    expect(pushes).toBe(1)
    expect(f.pages()).toHaveLength(1)
    const deferred = deferralRows(f.workdir)
    expect(deferred).toHaveLength(2)
    expect(deferred[1]).toMatchObject({ rows: 19, page: deferred[0]?.page })
  })

  it("a remote rejection may be one ref's rule, so every row is still tried (hh #43434)", async () => {
    const f = await pagerFixture()
    const rejected =
      "git push failed (1): To https://github.com/hallohuman/hightea.git\n ! [remote rejected] refs/yrd/main/changes/x (hook declined)"
    let pushes = 0
    await drainRefusing(f, ["e1:recorder", "e2:recorder", "e3:recorder"], () => {
      pushes++
      return new Error(rejected)
    })
    expect(pushes).toBe(3)
    expect(deferralRows(f.workdir)).toHaveLength(0)
  })

  it("a workflow page and a receipt refusal with the same error text never share a key", async () => {
    const { pageKey } = await import("../src/queue-pages.ts")
    expect(pageKey("workflow-page", refused403)).not.toBe(pageKey("receipt-refused", refused403))
  })
})
