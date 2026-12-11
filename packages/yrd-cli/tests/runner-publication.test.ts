/**
 * @failure A runner could overwrite a second live runner, or refuse a safe restart after a stopped claim.
 * @level l2 (two real Git repositories and a leased remote ref)
 * @consumer the resident queue runner and off-machine status readers
 * @testonly none
 */
import { mkdtempSync, readlinkSync, rmSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { type GitRunner, readRemoteCommit, roundHealthDocument, runnerRef, type RunnerClaim } from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { processStartIdentity } from "@yrd/process"
import {
  readPublishedRunner,
  readRunnerLiveness,
  RunnerPublisher,
  type RunnerPublisherOptions,
  recordRunnerPush,
  type RunnerPush,
} from "../src/runner-publication.ts"
import { runnerLine } from "../src/watch-runner.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

/** Tests before #42229 publish back to back, so their publisher writes every claim: no spacing. */
async function fixture(options: RunnerPublisherOptions = { spacingMs: 0 }) {
  const root = mkdtempSync(join(tmpdir(), "yrd-runner-ref 'quoted-"))
  roots.push(root)
  const boot = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await boot(["init", "--quiet", "--bare", remote])
  await boot(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "runner@yrd.test"])
  await git(["config", "user.name", "yrd runner"])
  const now = new Date().toISOString()
  const own: RunnerClaim = {
    host: "host",
    pid: 42,
    started: now,
    at: now,
    beatMs: 60_000,
    state: "idle",
    since: now,
  }
  const statuses: string[] = []
  const notices: string[] = []
  const publisher = new RunnerPublisher(
    git,
    "origin",
    "main",
    (status) => statuses.push(status.kind),
    (notice) => notices.push(notice),
    work,
    options,
  )
  const ref = runnerRef("main")
  const remoteTip = () => readRemoteCommit(git, "origin", ref)
  const replace = async (claim: RunnerClaim, tail = "") => {
    const tree = (await git(["mktree"], "")).trim()
    const body = `yrd runner claim\n\nRunner: ${claim.host}/${String(claim.pid)}\nStarted: ${claim.started}\nAt: ${claim.at}\nBeat: ${String(claim.beatMs)}ms\nState: ${claim.state}\nSince: ${claim.since}\n${tail}`
    const oid = (await git(["commit-tree", tree, "-m", body])).trim()
    const prior = await remoteTip()
    await git(["push", "--quiet", `--force-with-lease=${ref}:${prior ?? "0".repeat(40)}`, "origin", `${oid}:${ref}`])
    return oid
  }
  return { root, work, git, own, publisher, ref, remoteTip, replace, statuses, notices }
}

describe("runner ref publication", () => {
  /** @failure A present PID with unreadable identity could be refused as live, stolen as dead, or wait without naming its failed resource. @level l2 */
  it.skipIf(process.platform !== "linux")(
    "waits with the read errno when PID presence cannot prove the recorded identity",
    async () => {
      const f = await fixture()
      const identity = processStartIdentity(process.pid)
      const missingPid = process.pid + 100_000
      const prior = { ...f.own, host: hostname(), pid: missingPid }
      const oldTip = await f.replace(
        prior,
        `Boot: ${identity.boot}\nPidNamespace: ${identity.pidNamespace}\nStartTick: 1\n`,
      )
      const kill = process.kill.bind(process)
      const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === missingPid) throw Object.assign(new Error("protected PID"), { code: "EPERM" })
        return kill(pid, signal)
      })
      try {
        const candidate = {
          ...f.own,
          host: hostname(),
          pid: process.pid,
          boot: identity.boot,
          pidNamespace: identity.pidNamespace,
          startTick: identity.tick,
        }
        await f.publisher.publish(candidate)
        expect(f.publisher.waiting).toContain(
          `death unproven: startTick unreadable at /proc/${String(missingPid)}/stat (ENOENT)`,
        )
        expect(f.notices.join(" ")).toContain("death unproven:")
        expect(f.publisher.owns).toBe(false)
        expect(f.publisher.conflict).toBeUndefined()
        expect(await f.remoteTip()).toBe(oldTip)
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(Date.parse(prior.at) + 3 * prior.beatMs + 1)
        await f.publisher.publish({ ...candidate, at: new Date().toISOString() })
        expect(f.publisher.owns).toBe(true)
        expect(f.publisher.conflict).toBeUndefined()
      } finally {
        probe.mockRestore()
        vi.useRealTimers()
      }
    },
  )

  /** @failure Two simultaneous restarts could both acquire the remote claim and begin writing. @level l2 */
  it.skipIf(process.platform !== "linux")(
    "admits exactly one simultaneous restart and refuses the losing live contender",
    async () => {
      const f = await fixture()
      const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        stdout: "ignore",
        stderr: "ignore",
      })
      try {
        const claims = [process.pid, child.pid].map((pid) => {
          const identity = processStartIdentity(pid)
          expect(identity.tick).toBeDefined()
          return {
            ...f.own,
            host: hostname(),
            pid,
            boot: identity.boot,
            pidNamespace: identity.pidNamespace,
            startTick: identity.tick,
          }
        })
        const second = new RunnerPublisher(
          f.git,
          "origin",
          "main",
          () => {},
          () => {},
          f.work,
        )
        const publishers = [f.publisher, second]
        await Promise.all(publishers.map((publisher, index) => publisher.publish(claims[index]!)))
        expect(publishers.filter((publisher) => publisher.owns)).toHaveLength(1)
        expect(publishers.filter((publisher) => publisher.conflict?.name === "RunnerConflict")).toHaveLength(1)
        const winner = publishers.findIndex((publisher) => publisher.owns)
        const published = await readPublishedRunner(f.git, f.work, "main", "origin", await f.remoteTip())
        expect(published.claim?.Runner).toBe(`${hostname()}/${String(claims[winner]!.pid)}`)
      } finally {
        child.kill("SIGKILL")
        await child.exited
      }
    },
  )

  /** @failure A killed same-host runner kept its fresh claim and made every replacement exit before the three-beat silence bound. @level l2 */
  it.skipIf(process.platform !== "linux")("takes over a killed same-host runner within five seconds", async () => {
    const f = await fixture()
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      const identity = processStartIdentity(child.pid)
      expect(identity.boot).toBeDefined()
      expect(identity.tick).toBeDefined()
      const prior = { ...f.own, host: hostname(), pid: child.pid }
      const namespace = readlinkSync(`/proc/${String(child.pid)}/ns/pid`)
      const oldTip = await f.replace(
        prior,
        `Boot: ${identity.boot}\nPidNamespace: ${namespace}\nStartTick: ${String(identity.tick)}\n`,
      )
      child.kill("SIGKILL")
      await child.exited
      expect(() => process.kill(child.pid, 0)).toThrow()

      const began = performance.now()
      const ownIdentity = processStartIdentity(process.pid)
      await f.publisher.publish({
        ...f.own,
        host: hostname(),
        pid: process.pid,
        boot: ownIdentity.boot,
        pidNamespace: readlinkSync("/proc/self/ns/pid"),
        startTick: ownIdentity.tick,
      } as RunnerClaim)
      expect(performance.now() - began).toBeLessThan(5_000)
      expect(f.publisher.conflict).toBeUndefined()
      expect(await f.remoteTip()).not.toBe(oldTip)
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL")
        await child.exited
      }
    }
  })

  /** @failure A recycled PID could block recovery, or a live PID could be stolen. @level l2 */
  it.skipIf(process.platform !== "linux")("distinguishes a live runner from a reused PID", async () => {
    const identity = processStartIdentity(process.pid)
    expect(identity.boot).toBeDefined()
    expect(identity.tick).toBeDefined()
    const namespace = readlinkSync("/proc/self/ns/pid")
    for (const reused of [false, true]) {
      const f = await fixture()
      const started = new Date(Date.parse(f.own.started) - 1000).toISOString()
      const prior = { ...f.own, host: hostname(), pid: process.pid, started }
      const oldTip = await f.replace(
        prior,
        `Boot: ${identity.boot}\nPidNamespace: ${namespace}\nStartTick: ${String(identity.tick! + (reused ? 1 : 0))}\n`,
      )
      await f.publisher.publish({
        ...f.own,
        host: hostname(),
        pid: process.pid,
        boot: identity.boot,
        pidNamespace: namespace,
        startTick: identity.tick,
      } as RunnerClaim)
      if (reused) {
        expect(f.publisher.conflict).toBeUndefined()
        expect(await f.remoteTip()).not.toBe(oldTip)
      } else {
        expect(f.publisher.conflict?.name).toBe("RunnerConflict")
        expect(await f.remoteTip()).toBe(oldTip)
      }
    }
  })

  /** @failure A legacy or foreign PID domain could be misread as dead, or a candidate could start a round early. @level l2 */
  it("waits without publishing for unproven same-host claims and re-reads after a beat", async () => {
    for (const kind of ["legacy", "boot", "namespace", "partial"] as const) {
      const f = await fixture()
      const prior = { ...f.own, host: hostname(), pid: process.pid + 100_000 }
      const group =
        kind === "legacy"
          ? ""
          : kind === "partial"
            ? "Boot: other-boot\n"
            : `Boot: ${kind === "boot" ? "other-boot" : "same-boot"}\nPidNamespace: ${kind === "namespace" ? "pid:[other]" : "pid:[same]"}\nStartTick: 1\n`
      const oldTip = await f.replace(prior, group)
      await f.publisher.publish({
        ...f.own,
        host: hostname(),
        pid: process.pid,
        boot: "same-boot",
        pidNamespace: "pid:[same]",
        startTick: 2,
      })
      expect(f.publisher.waiting, kind).toContain("waiting for")
      expect(f.publisher.owns, kind).toBe(false)
      expect(f.publisher.conflict, kind).toBeUndefined()
      expect(await f.remoteTip(), kind).toBe(oldTip)
      const candidate = {
        ...f.own,
        host: hostname(),
        pid: process.pid,
        boot: "same-boot",
        pidNamespace: "pid:[same]",
        startTick: 2,
      }
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        const boundary = Date.parse(prior.at) + 3 * prior.beatMs
        vi.setSystemTime(boundary)
        await f.publisher.publish({ ...candidate, at: new Date().toISOString() })
        expect(f.publisher.owns, kind).toBe(false)
        expect(await f.remoteTip(), kind).toBe(oldTip)
        vi.setSystemTime(boundary + 1)
        await f.publisher.publish({ ...candidate, at: new Date().toISOString() })
        expect(f.publisher.owns, kind).toBe(true)
        expect(f.publisher.waiting, kind).toBeUndefined()
        expect(f.publisher.conflict, kind).toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    }
  })

  /** @failure A newer claim looked fresh by beat but hid trailers this reader could not judge. @level l2 */
  it("keeps a future trailer in the published claim and names it on the human row", async () => {
    const f = await fixture()
    const deadline = new Date(Date.parse(f.own.at) + 30 * 60_000).toISOString()
    const tip = await f.replace({ ...f.own, state: "checking" }, `Deadline: ${deadline}\nIntent: later\n`)
    const published = await readPublishedRunner(f.git, f.work, "main", "origin", tip, new Date(f.own.at))
    expect(published).toMatchObject({
      signal: "fresh",
      claim: { Deadline: deadline, Intent: "later" },
      phase: { status: "within" },
      unjudgedTrailers: ["Intent"],
    })
    expect(
      runnerLine(
        { journalDir: "/no-local-journal", service: { kind: "absent", why: "no local document" }, published },
        new Date(f.own.at),
      ).detail,
    ).toContain("unjudged trailers: Intent")
    const skewed = await readPublishedRunner(
      f.git,
      f.work,
      "main",
      "origin",
      tip,
      new Date(Date.parse(f.own.at) - 31_000),
    )
    expect(skewed).toMatchObject({ signal: "unreadable", unjudgedTrailers: ["Intent"] })
    expect(
      runnerLine(
        { journalDir: "/no-local-journal", service: { kind: "absent", why: "no local document" }, published: skewed },
        new Date(Date.parse(f.own.at) - 31_000),
      ).detail,
    ).toContain("unjudged trailers: Intent")
  })

  it("uses the shared deadline judgment for a fresh remote claim", async () => {
    const f = await fixture()
    const now = Date.parse(f.own.at)
    const since = new Date(now - 40 * 60_000).toISOString()
    const deadline = new Date(now - 10 * 60_000).toISOString()
    await f.publisher.publish({ ...f.own, started: since, since, deadline, state: "checking" })
    expect(
      await readPublishedRunner(f.git, f.work, "main", "origin", await f.remoteTip(), new Date(now)),
    ).toMatchObject({
      signal: "fresh",
      claim: { Deadline: deadline },
      phase: { status: "overdue" },
    })
  })

  /** @failure The remote RUNNER row and local health page could disagree about a cycling round's total Due. @level l2 */
  it("uses the identical whole-round Due sentence remotely and locally", async () => {
    const f = await fixture()
    const now = Date.parse(f.own.at)
    const started = new Date(now - 100 * 60_000).toISOString()
    const round = new Date(now - 79 * 60_000).toISOString()
    const since = new Date(now - 60_000).toISOString()
    const due = new Date(now - 4 * 60_000).toISOString()
    const deadline = new Date(now + 29 * 60_000).toISOString()
    const claim: RunnerClaim = { ...f.own, started, round, since, due, deadline, candidates: 3, state: "checking" }
    await f.publisher.publish(claim)
    const published = await readPublishedRunner(f.git, f.work, "main", "origin", await f.remoteTip(), new Date(now))
    expect(published).toMatchObject({
      signal: "fresh",
      phase: { status: "within" },
      round: { status: "overdue" },
      claim: { Due: due, Round: round, Candidates: "3" },
    })
    const local = roundHealthDocument("yrd", undefined, 120_000, new Date(now), {
      flow: { waiting: 3, roundOpen: { startedAt: round, phase: "hold" } },
      threshold: { ms: 45 * 60_000, declared: false },
      claim,
    })
    expect(local.error?.cause).toBe(published.round?.reason)
    expect(
      runnerLine(
        { journalDir: "/no-local-journal", service: { kind: "absent", why: "no local document" }, published },
        new Date(now),
      ).detail,
    ).toContain(published.round?.reason)
  })

  it("creates a leased parentless claim readable without a local journal", async () => {
    const f = await fixture()
    await f.publisher.publish(f.own)
    const tip = await f.remoteTip()
    expect(tip).toMatch(/^[0-9a-f]{40}$/u)
    expect((await f.git(["rev-list", "--parents", "-n", "1", tip!])).trim()).toBe(tip)
    expect(await readPublishedRunner(f.git, f.work, "main", "origin", tip)).toMatchObject({
      signal: "fresh",
      claim: { Runner: "host/42", State: "idle" },
    })
    expect(
      await readPublishedRunner(f.git, f.work, "main", "origin", tip, new Date(Date.parse(f.own.at) + 180_001)),
    ).toMatchObject({
      signal: "silent",
      claim: { Runner: "host/42" },
    })
    expect(
      await readPublishedRunner(f.git, f.work, "main", "origin", tip, new Date(Date.parse(f.own.at) - 30_001)),
    ).toMatchObject({
      signal: "unreadable",
      why: expect.stringContaining("clock-skew"),
    })
    expect(f.statuses).toEqual(["ok"])
  })

  it("re-reads a refused lease and recovers absence, its own identity, and a stale predecessor", async () => {
    for (const scenario of ["absent", "own", "stale"] as const) {
      const f = await fixture()
      await f.publisher.publish(f.own)
      const first = await f.remoteTip()
      if (scenario === "absent") await f.git(["push", "--quiet", "origin", `:${f.ref}`])
      if (scenario === "own") await f.replace({ ...f.own, state: "provisioning" })
      if (scenario === "stale") {
        const old = new Date(Date.now() - 4 * 60_000).toISOString()
        await f.replace({ ...f.own, host: "predecessor", pid: 7, started: old, at: old, since: old })
      }
      await f.publisher.publish({
        ...f.own,
        state: "checking",
        deadline: new Date(Date.parse(f.own.since) + 30 * 60_000).toISOString(),
      })
      const after = await f.remoteTip()
      expect(after, scenario).not.toBe(first)
      expect(await readPublishedRunner(f.git, f.work, "main", "origin", after), scenario).toMatchObject({
        signal: "fresh",
        claim: { Runner: "host/42", State: "checking" },
      })
      expect(f.publisher.conflict, scenario).toBeUndefined()
    }
  })

  it("takes over a fresh stopped claim, but terminates on a fresh live second runner", async () => {
    const stopped = await fixture()
    const other = { ...stopped.own, host: "predecessor", pid: 7, state: "stopped" as const }
    await stopped.replace(other)
    await stopped.publisher.publish(stopped.own)
    expect(stopped.publisher.conflict).toBeUndefined()
    expect(stopped.notices.join(" ")).toContain("taking over relinquished runner predecessor/7 started")
    expect(
      await readPublishedRunner(stopped.git, stopped.work, "main", "origin", await stopped.remoteTip()),
    ).toMatchObject({
      signal: "fresh",
      claim: { Runner: "host/42" },
    })

    const live = await fixture()
    await live.publisher.publish(live.own)
    const rival = await live.replace({ ...live.own, host: "rival", pid: 8, state: "checking" })
    await live.publisher.publish({
      ...live.own,
      state: "provisioning",
      deadline: new Date(Date.parse(live.own.since) + 30 * 60_000).toISOString(),
    })
    expect(live.publisher.conflict?.name).toBe("RunnerConflict")
    expect(await live.remoteTip()).toBe(rival)
    expect(live.statuses.at(-1)).toBe("failed")
  })

  /** @failure Copied claim removal can target the caller's repo or delete a replacement claim without a lease. @level l2 */
  it("removes only the observed unreadable claim from another directory", async () => {
    const f = await fixture()
    const future = new Date(Date.now() + 60_000).toISOString()
    const prior = { ...f.own, host: "rival", pid: 8, at: future }
    const oldTip = await f.replace(prior)
    const remote = "remote's;literal"
    await f.git(["remote", "add", remote, (await f.git(["remote", "get-url", "origin"])).trim()])
    const publisher = new RunnerPublisher(
      f.git,
      remote,
      "main",
      (status) => f.statuses.push(status.kind),
      (notice) => f.notices.push(notice),
      f.work,
    )
    await publisher.publish(f.own)
    expect(f.statuses).toEqual(["failed"])
    expect(f.notices.join(" ")).toContain("verifying no live runner")
    const command = /run `([^`]+)` to remove the claim/u.exec(f.notices.join(" "))?.[1]
    if (command === undefined) throw new Error("unreadable claim notice supplied no removal command")
    const unrelated = "refs/heads/keep-unrelated"
    await f.git(["push", "--quiet", "origin", `${oldTip}:${unrelated}`])
    const execute = async () => {
      const child = Bun.spawn(["/bin/sh", "-c", command], { cwd: f.root, stdout: "pipe", stderr: "pipe" })
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { exit, stdout, stderr }
    }
    const replacement = await f.replace({ ...prior, pid: 9 })
    expect((await execute()).exit).not.toBe(0)
    expect(await f.remoteTip()).toBe(replacement)
    await f.git(["push", "--quiet", `--force-with-lease=${f.ref}:${replacement}`, "origin", `${oldTip}:${f.ref}`])
    const removed = await execute()
    expect(removed, removed.stderr).toMatchObject({ exit: 0 })
    expect(await f.remoteTip()).toBeUndefined()
    expect(await readRemoteCommit(f.git, "origin", unrelated)).toBe(oldTip)
  })
  describe("a runner ref whose tip object was never fetched", () => {
    /** A reader clone that never fetched the runner ref, plus the live remote tip. */
    async function unfetchedFixture() {
      const root = mkdtempSync(join(tmpdir(), "yrd-runner-unfetched 'quoted-"))
      roots.push(root)
      const boot = gitIn(root)
      const remote = join(root, "remote.git")
      const work = join(root, "work")
      await boot(["init", "--quiet", "--bare", remote])
      await boot(["clone", "--quiet", remote, work])
      const git = gitIn(work)
      await git(["config", "user.email", "runner@yrd.test"])
      await git(["config", "user.name", "yrd runner"])
      const now = new Date().toISOString()
      const claim: RunnerClaim = {
        host: "host",
        pid: 42,
        started: now,
        at: now,
        beatMs: 60_000,
        state: "idle",
        since: now,
      }
      const publisher = new RunnerPublisher(
        git,
        "origin",
        "main",
        () => {},
        () => {},
        work,
        { spacingMs: 0 },
      )
      await publisher.publish(claim)
      const ref = runnerRef("main")
      const tip = await readRemoteCommit(git, "origin", ref)
      const readerRoot = join(root, "reader")
      await boot(["clone", "--no-local", "--quiet", remote, readerRoot])
      return { root, readerRoot, reader: gitIn(readerRoot), tip, ref, git, publisher, claim }
    }

    /** @failure The remote tip was reported unreadable instead of fetching its object. @level l2 */
    it("fetches the runner ref before reading a tip whose object is not local", async () => {
      const f = await unfetchedFixture()
      const published = await readPublishedRunner(f.reader, f.readerRoot, "main", "origin", f.tip)
      expect(published.signal).not.toBe("unreadable")
      expect(published.claim?.Runner).toBe("host/42")
    })

    /** @failure A parentless runner update between advertisement and fetch left the old object absent and hid the acquired claim. @level l2 @consumer off-machine runner status readers */
    it("reads the acquired claim when the advertised parentless tip moves before fetch", async () => {
      const f = await unfetchedFixture()
      expect(await f.reader(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${f.tip}\n`)).toContain(
        `${f.tip} missing`,
      )
      await f.publisher.publish({
        ...f.claim,
        state: "provisioning",
        deadline: new Date(Date.parse(f.claim.since) + 30 * 60_000).toISOString(),
      })
      expect(await readRemoteCommit(f.git, "origin", f.ref)).not.toBe(f.tip)

      const published = await readPublishedRunner(f.reader, f.readerRoot, "main", "origin", f.tip)

      expect(published.signal).toBe("fresh")
      expect(published.claim?.State).toBe("provisioning")
    })

    /** @failure Treating the advertisement as an immutable identity hid a readable current ref behind a bogus stale SHA. @level l2 */
    it("recovers the current ref even when the advertised object cannot be obtained", async () => {
      const f = await unfetchedFixture()
      const published = await readPublishedRunner(f.reader, f.readerRoot, "main", "origin", "f".repeat(40))
      expect(published.signal).toBe("fresh")
      expect(published.claim?.Runner).toBe("host/42")
    })

    /** @failure A failed fetch was hidden behind the same bare `rev-list` failure. @level l2 */
    it("names a failed fetch when the remote cannot be reached", async () => {
      const f = await unfetchedFixture()
      const remote = "missing's;remote"
      const published = await readPublishedRunner(f.reader, f.readerRoot, "main", remote, "f".repeat(40))
      expect(published.signal).toBe("not-fetched")
      expect(published.why).toContain("f".repeat(40))
      expect(published.why).toContain("missing locally")
      expect(published.why).toContain("git cat-file")
      expect(
        runnerLine(
          { journalDir: "/no-local-journal", service: { kind: "absent", why: "no local document" }, published },
          new Date(),
        ).holds,
      ).toContain(`runner status not fetched: ${published.why}`)
      const command = /; (git [\s\S]+?) failed:/u.exec(published.why ?? "")?.[1]
      if (command === undefined) throw new Error("failed fetch supplied no acquisition command")
      await f.reader(["remote", "add", remote, (await f.git(["remote", "get-url", "origin"])).trim()])
      const remoteRefs = await f.git(["ls-remote", "origin"])
      const child = Bun.spawn(["/bin/sh", "-c", command], { cwd: f.root, stdout: "pipe", stderr: "pipe" })
      const [exit, , stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(exit, stderr).toBe(0)
      expect((await f.reader(["cat-file", "-t", f.tip!])).trim()).toBe("commit")
      expect(await f.git(["ls-remote", "origin"])).toBe(remoteRefs)
    })

    /** @failure A ref removed after advertisement was confused with an invalid runner claim. @level l2 @consumer off-machine runner status readers */
    it("reports an absent ref when it disappears before acquisition", async () => {
      const f = await unfetchedFixture()
      await f.git(["push", "--quiet", "origin", `:${f.ref}`])
      const published = await readPublishedRunner(f.reader, f.readerRoot, "main", "origin", f.tip)
      expect(published.signal).toBe("absent")
      expect(published.why).toContain(`origin ${f.ref}`)
      expect(published.why).toContain(f.tip)
    })

    /**
     * @failure An INDETERMINATE object query (corruption, permission, transport) was swallowed
     *          into absence, so the reader fetched over the network and reported "not fetched"
     *          instead of the real cause. @level l2
     */
    it("names an initial object query that failed and does not fetch on a guess", async () => {
      const f = await unfetchedFixture()
      const fetches = vi.spyOn(f.reader.backend, "fetchRefs")
      let queries = 0
      const failing = async (args: readonly string[], input?: string): Promise<string> => {
        if (args[0] === "cat-file") {
          queries += 1
          throw new Error("simulated object query failure: repository index is corrupt")
        }
        return await f.reader(args, input)
      }

      const published = await readPublishedRunner(failing, f.readerRoot, "main", "origin", f.tip)

      expect(published.signal).toBe("unreadable")
      expect(queries, "the probe is asked exactly once").toBe(1)
      expect(fetches, "an indeterminate query must not license a network fetch").not.toHaveBeenCalled()
      expect(published.why, "the query command is preserved").toContain(
        "git cat-file --batch-check=%(objectname) %(objecttype)",
      )
      expect(published.why, "the tip is preserved").toContain(f.tip)
      expect(published.why, "the location is preserved").toContain(`origin ${f.ref}`)
      expect(published.why, "the cause is preserved").toContain("simulated object query failure")
    })

    /**
     * @failure A query that fails AFTER a successful fetch was reported as "left the object
     *          absent", hiding the fault behind the one outcome the fetch already ruled out.
     *          @level l2
     */
    it.each(["failed", "missing"] as const)(
      "names a %s object query after acquiring the runner ref",
      async (outcome) => {
        const f = await unfetchedFixture()
        const fetches = vi.spyOn(f.reader.backend, "fetchRefs")
        let queries = 0
        const flaky = async (args: readonly string[], input?: string): Promise<string> => {
          if (args[0] === "cat-file") {
            queries += 1
            if (queries === 2) {
              if (outcome === "failed") throw new Error("simulated query failure after fetch")
              return `${input?.trim()} missing\n`
            }
            return await f.reader(args, input)
          }
          return await f.reader(args, input)
        }
        Object.defineProperties(flaky, Object.getOwnPropertyDescriptors(f.reader))

        const published = await readPublishedRunner(flaky, f.readerRoot, "main", "origin", f.tip)

        expect(published.signal).toBe(outcome === "failed" ? "unreadable" : "not-fetched")
        expect(queries, "one probe before the fetch, one after").toBe(2)
        expect(fetches, "the proved-missing tip is acquired once").toHaveBeenCalledTimes(1)
        expect(published.why, "absence is not claimed when the query failed").not.toContain("left the object absent")
        expect(published.why, "the successful fetch is named").toContain(`fetch 'origin' '${f.ref}'`)
        expect(published.why, "the failed query command is named").toContain(
          "git cat-file --batch-check=%(objectname) %(objecttype)",
        )
        expect(published.why, "the cause is preserved").toContain(
          outcome === "failed" ? "simulated query failure after fetch" : "missing locally",
        )
      },
    )
  })
})

/**
 * #42229: every runner state transition used to push the lease ref, one 5-7 s push about every 10 s of a round.
 * Each claim restates the whole state, so transitions coalesce latest-wins with one push per spacing at most.
 */
describe("runner ref pushes coalesce (#42229)", () => {
  const pushed = () => {
    const pushes: RunnerPush[] = []
    const starts: number[] = []
    return {
      pushes,
      starts,
      onPush: (push: RunnerPush) => {
        pushes.push(push)
        starts.push(Date.now() - push.ms)
      },
    }
  }
  /** The claim N ms on: Since and At move together, so Started <= Since <= At holds. */
  const later = (claim: RunnerClaim, ms: number): RunnerClaim => {
    const at = new Date(Date.parse(claim.since) + ms).toISOString()
    return { ...claim, since: at, at }
  }
  const publishedState = async (f: Awaited<ReturnType<typeof fixture>>) =>
    await readPublishedRunner(f.git, f.work, "main", "origin", await f.remoteTip())

  /** @failure Every transition inside a round pushed the runner ref, so the round paid one push per step. @level l2 */
  it("writes the newest of a burst of transitions in one push, a spacing after the last", async () => {
    const log = pushed()
    const spacingMs = 1_500
    const f = await fixture({ spacingMs, onPush: log.onPush })
    await f.publisher.publish(f.own)
    // Four transitions inside one gap; each restates the whole state with its own Since.
    const burst = [1, 2, 3, 4].map((step) => f.publisher.publish(later(f.own, step)))
    await Promise.all(burst)
    expect(log.pushes.map((push) => [push.outcome, push.coalesced])).toEqual([
      ["ok", 0],
      ["ok", 3],
    ])
    expect(log.starts[1]! - log.starts[0]!, "the second push waited the spacing").toBeGreaterThanOrEqual(spacingMs - 5)
    expect(await publishedState(f)).toMatchObject({ claim: { State: "idle" } })
    expect((await publishedState(f)).claim, "the last claim's own Since is what the ref says").toMatchObject({
      Since: later(f.own, 4).since,
    })
  })

  /** @failure A shutdown's stopped claim waited out the spacing, holding the restart behind a 30 s sleep. @level l2 */
  it("writes the stopped claim at once, replacing a claim that was waiting", async () => {
    const log = pushed()
    const f = await fixture({ spacingMs: 60_000, onPush: log.onPush })
    await f.publisher.publish(f.own)
    const waiting = f.publisher.publish(later(f.own, 1))
    const started = Date.now()
    await f.publisher.publish({ ...later(f.own, 2), state: "stopped" })
    await waiting
    expect(Date.now() - started, "far inside the 60 s spacing").toBeLessThan(30_000)
    expect(log.pushes.map((push) => [push.state, push.coalesced])).toEqual([
      ["idle", 0],
      ["stopped", 1],
    ])
    expect(await publishedState(f)).toMatchObject({ claim: { State: "stopped" } })
  })

  /** @failure A coalesced claim waited past the published phase deadline, so status readers saw a healthy step overdue. @level l2 */
  it("never lets a newer claim wait past the published claim's deadline", async () => {
    const log = pushed()
    const f = await fixture({ spacingMs: 60_000, onPush: log.onPush })
    const checking = later(f.own, 1)
    const deadline = new Date(Date.now() + 1_000).toISOString()
    await f.publisher.publish({ ...checking, state: "checking", holding: `task/a@${"a".repeat(40)}`, deadline })
    const started = Date.now()
    await f.publisher.publish(later(f.own, 2))
    expect(Date.now() - started, "written at the deadline, not after the 60 s spacing").toBeLessThan(30_000)
    expect(
      log.pushes.map((push) => push.state),
      f.notices.join("\n"),
    ).toEqual(["checking", "idle"])
    expect(await publishedState(f)).toMatchObject({ claim: { State: "idle" } })
  })
})

/**
 * 28918: the liveness verdict the projection reader is injected with. Only a
 * runner PROVEN dead may license a repair; every unproven case must say why.
 */
describe("the runner's liveness, for the terminality probe", () => {
  /** @failure A live runner was called dead, so a mid-run journal could be snapshotted over. @level l2 */
  it.skipIf(process.platform !== "linux")("reads a claim whose identity matches the live process as live", async () => {
    const f = await fixture()
    const identity = processStartIdentity(process.pid)
    expect(identity.tick).toBeDefined()
    await f.replace(
      { ...f.own, host: hostname(), pid: process.pid },
      `Boot: ${String(identity.boot)}\nPidNamespace: ${String(identity.pidNamespace)}\nStartTick: ${String(identity.tick)}\n`,
    )
    expect(await readRunnerLiveness(f.git, f.work, "main", "origin", await f.remoteTip())).toEqual({
      kind: "live",
      pid: process.pid,
      why: `runner ${hostname()}/${String(process.pid)}: start identity matches a live process`,
    })
  })

  /** @failure A claim whose pid is GONE was read as live, so a finished run's artifact was never repaired. @level l2 */
  it.skipIf(process.platform !== "linux")("reads a claim whose pid is gone as dead", async () => {
    const f = await fixture()
    const gone = process.pid + 100_000
    await f.replace({ ...f.own, host: hostname(), pid: gone }, `Boot: b\nPidNamespace: n\nStartTick: 7\n`)
    const verdict = await readRunnerLiveness(f.git, f.work, "main", "origin", await f.remoteTip())
    expect(verdict).toEqual({ kind: "dead", pid: gone, why: `runner ${hostname()}/${String(gone)}: PID absent` })
  })

  /** @failure A RECYCLED pid was read as the runner still finishing, hiding a dead writer forever. @level l2 */
  it.skipIf(process.platform !== "linux")("reads a recycled pid (same number, different start) as dead", async () => {
    const f = await fixture()
    const identity = processStartIdentity(process.pid)
    expect(identity.tick).toBeDefined()
    await f.replace(
      { ...f.own, host: hostname(), pid: process.pid },
      `Boot: ${String(identity.boot)}\nPidNamespace: ${String(identity.pidNamespace)}\nStartTick: ${String(identity.tick! + 1)}\n`,
    )
    const verdict = await readRunnerLiveness(f.git, f.work, "main", "origin", await f.remoteTip())
    expect(verdict).toEqual({
      kind: "dead",
      pid: process.pid,
      why: `runner ${hostname()}/${String(process.pid)}: PID reused (start tick differs)`,
    })
  })

  /** @failure An absent claim was guessed dead, licensing a repair no fact supported. @level l2 */
  it("reads an absent claim as unknown, never dead", async () => {
    const f = await fixture()
    const verdict = await readRunnerLiveness(f.git, f.work, "main", "origin", undefined)
    expect(verdict.kind).toBe("unknown")
    expect(verdict.kind === "unknown" && verdict.why).toContain(runnerRef("main"))
  })

  /** @failure Another host's pid was judged from a local /proc read, calling a live remote runner dead. @level l2 */
  it("reads a claim from another host as unknown", async () => {
    const f = await fixture()
    await f.replace({ ...f.own, host: "elsewhere", pid: process.pid })
    const verdict = await readRunnerLiveness(f.git, f.work, "main", "origin", await f.remoteTip())
    expect(verdict).toEqual({
      kind: "unknown",
      why: `origin ${runnerRef("main")}: runner elsewhere/${String(process.pid)} is not on this host`,
    })
  })

  /** @failure A claim recording no identity was compared anyway, trusting a bare pid number. @level l2 */
  it.skipIf(process.platform !== "linux")("reads a claim with no recorded identity as unknown", async () => {
    const f = await fixture()
    await f.replace({ ...f.own, host: hostname(), pid: process.pid })
    const verdict = await readRunnerLiveness(f.git, f.work, "main", "origin", await f.remoteTip())
    expect(verdict).toEqual({
      kind: "unknown",
      why: `runner ${hostname()}/${String(process.pid)}: claim records no start identity to compare`,
    })
  })
})

describe("runner push rows reach the always-written journal (#42229)", () => {
  /**
   * @failure #42229: the push timing was logged at INFO only, and the live runner's default level is warn, so 10,607
   *          runner.log entries since 21:09 PST held none of it and the coalescing could not be measured. The row now
   *          also goes to the housekeeping journal (logs/post-merge), which is written at every level.
   * @level   l1 @consumer #42229 runner push coalescing measurement
   */
  it("writes one observation row per push with its timing, and still logs the INFO line", () => {
    const rows: Record<string, unknown>[] = []
    const lines: string[] = []
    const push: RunnerPush = { ms: 812, state: "merging", coalesced: 3, outcome: "ok" }
    recordRunnerPush(push, "refs/yrd/runner/x", {
      journal: () => ({ write: (row) => rows.push(row) }),
      info: (line) => lines.push(line),
      warn: () => {},
    })
    expect(rows).toEqual([
      {
        kind: "observation",
        subject: "runner-push",
        ms: 812,
        state: "merging",
        coalesced: 3,
        outcome: "ok",
        ref: "refs/yrd/runner/x",
      },
    ])
    expect(lines).toEqual(["runner push ok 812 ms"])
  })

  /**
   * @failure the publisher calls onPush inside the push's try: a journal write that threw turned a landed push into
   *          the failed path, and the second onPush then threw out of the catch. The row is evidence, never the push.
   * @level   l1 @consumer #42229 runner push coalescing measurement (@cto a2fd8eab assumed it contained)
   */
  it("a journal write that throws is reported at warn and never throws into the push", () => {
    const lines: string[] = []
    const warnings: string[] = []
    const push: RunnerPush = { ms: 5, state: "idle", coalesced: 0, outcome: "ok" }
    expect(() =>
      recordRunnerPush(push, "refs/yrd/runner/x", {
        journal: () => {
          throw new Error("ENOSPC: no space left on device")
        },
        info: (line) => lines.push(line),
        warn: (line) => warnings.push(line),
      }),
    ).not.toThrow()
    expect(warnings).toEqual([
      "runner push journal row not written (ENOSPC: no space left on device); the push itself is unaffected",
    ])
    expect(lines).toEqual(["runner push ok 5 ms"])
  })
})

/**
 * #43522: the publisher called onPush inside the push's try and again in its catch. An observer that threw turned a
 * landed push into the failed path and, on a failed push, skipped the lost-response reconciliation that decides
 * whether the claim actually landed. The observer is evidence, never the push's outcome.
 */
describe("a push observer is evidence, never the push's outcome (#43522)", () => {
  /** The real git, with one optional post-call hook so a test can lose a push's response after it landed. */
  const wrapping = (git: GitRunner, after?: (args: readonly string[]) => void): GitRunner => {
    const wrapped = async (args: readonly string[], input?: string): Promise<string> => {
      const out = await git(args, input)
      after?.(args)
      return out
    }
    return Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(git)) as GitRunner
  }
  const throwing =
    (pushes: RunnerPush[]) =>
    (push: RunnerPush): void => {
      pushes.push(push)
      throw new Error("observer exploded")
    }

  /** @failure A throwing observer turned a landed push into the failed path, leaving the ref unwon. @level l2 */
  it("keeps a landed push owned and recorded ok when the observer throws", async () => {
    const f = await fixture()
    const pushes: RunnerPush[] = []
    const statuses: string[] = []
    const notices: string[] = []
    const publisher = new RunnerPublisher(
      wrapping(f.git),
      "origin",
      "main",
      (status) => statuses.push(status.kind),
      (notice) => notices.push(notice),
      f.work,
      { spacingMs: 0, onPush: throwing(pushes) },
    )
    await publisher.publish(f.own)
    expect(
      pushes.map(({ outcome }) => outcome),
      "one record, as it happened",
    ).toEqual(["ok"])
    expect(publisher.owns, "a landed push is owned whatever the observer does").toBe(true)
    expect(statuses, "the publication's own status is ok").toEqual(["ok"])
    expect(await f.remoteTip(), "the claim reached the ref").toMatch(/^[0-9a-f]{40}/u)
    expect(notices.join(" "), "the observer's failure is warned, not rethrown").toContain("observer exploded")
  })

  /** @failure A throw from the catch's onPush escaped before the lost-response re-read, so a landed claim was left unwon. @level l2 */
  it("still reconciles a push whose response was lost when the observer throws", async () => {
    const f = await fixture()
    const pushes: RunnerPush[] = []
    const statuses: string[] = []
    // The push lands on the remote, then its response is lost: only the re-read proves the claim.
    let lost = false
    const publisher = new RunnerPublisher(
      wrapping(f.git, (args) => {
        if (!lost && args[0] === "push") {
          lost = true
          throw new Error("simulated lost push response")
        }
      }),
      "origin",
      "main",
      (status) => statuses.push(status.kind),
      () => {},
      f.work,
      { spacingMs: 0, onPush: throwing(pushes) },
    )
    await expect(publisher.publish(f.own)).resolves.toBeUndefined()
    expect(
      pushes.map(({ outcome }) => outcome),
      "the push reported failed; that is the record",
    ).toEqual(["failed"])
    expect(publisher.owns, "the lost response is reconciled after the observer ran").toBe(true)
    expect(statuses, "the publication is ok once the re-read owns it").toEqual(["ok"])
    expect(await f.remoteTip(), "the claim reached the ref").toMatch(/^[0-9a-f]{40}/u)
  })
})
