/**
 * @failure A fleet sweep stacked 77 `yrd drop --local` and 15-26 env closes per 10 min with no host-wide limit, and the
 *   host reached load 170 with 236 git children (#43200, @dev/3 cpu-dive finding-1640). A cap that a crashed holder can
 *   wedge, or that waits silently forever, would trade that overload for a stuck fleet.
 * @level l1 (slot files under a temporary workdir root; real pids)
 * @consumer `yrd drop` (every form) and `yrd env close`
 * @testonly none
 * @reach fs-walk <fixture-only: readdirSync lists only the slot directory under the test's own mkdtemp workdir>
 */
import { spawn } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { processStartIdentity } from "@yrd/process"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"
import { HEAVY_GIT_SLOTS, heavyGitSlotDirectory, withHeavyGitSlot } from "../src/heavy-git-slots.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "yrd-43200-slots-"))
  roots.push(dir)
  return dir
}

/** A live process that is not this one, so its slot is held by a real, distinct pid. */
function liveHolder(): { pid: number; stop: () => void } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  return { pid: child.pid as number, stop: () => child.kill("SIGKILL") }
}

function holdSlot(dir: string, index: number, pid: number, tick?: number): void {
  const identity = processStartIdentity(pid)
  writeFileSync(
    join(dir, `slot-${index}`),
    `${JSON.stringify({ pid, boot: identity.boot, tick: tick ?? identity.tick, command: "drop --local", startedAt: Date.now() - 60_000 })}\n`,
  )
}

describe("host-wide heavy git slots (#43200)", () => {
  it("is a fixed four", () => {
    expect(HEAVY_GIT_SLOTS).toBe(4)
  })

  it("a fifth run waits, says its place and the pids it waits on, then runs when a slot frees", async () => {
    const workdir = root()
    const dir = heavyGitSlotDirectory(workdir)
    const holders = [liveHolder(), liveHolder(), liveHolder(), liveHolder()]
    try {
      const { mkdirSync } = await import("node:fs")
      mkdirSync(dir, { recursive: true })
      holders.forEach((holder, index) => holdSlot(dir, index, holder.pid))
      const stderr: string[] = []
      let ran = false
      const run = withHeavyGitSlot(
        { root: workdir, command: "drop --local", stderr: (text) => stderr.push(text) },
        async () => {
          ran = true
          return "done"
        },
      )
      await new Promise((settle) => setTimeout(settle, 300))
      expect(ran).toBe(false)
      const waiting = stderr.join("")
      expect(waiting).toMatch(/waiting for a heavy git slot \(5th; 4 running/u)
      for (const holder of holders) expect(waiting).toContain(String(holder.pid))
      holders[2]?.stop()
      await expect(run).resolves.toBe("done")
      expect(ran).toBe(true)
      expect(readdirSync(dir).filter((name) => name.startsWith("slot-"))).toHaveLength(3)
    } finally {
      for (const holder of holders) holder.stop()
    }
  }, 20_000)

  it("a second waiter names its own place behind the first, and both leave no waiter file", async () => {
    const workdir = root()
    const dir = heavyGitSlotDirectory(workdir)
    const holders = [liveHolder(), liveHolder(), liveHolder(), liveHolder()]
    try {
      const { mkdirSync } = await import("node:fs")
      mkdirSync(dir, { recursive: true })
      holders.forEach((holder, index) => holdSlot(dir, index, holder.pid))
      const ahead = liveHolder()
      writeFileSync(
        join(dir, `wait-${ahead.pid}`),
        `${JSON.stringify({ pid: ahead.pid, ...processStartIdentity(ahead.pid), command: "env close", startedAt: Date.now() - 5_000 })}\n`,
      )
      const stderr: string[] = []
      const failure = await withHeavyGitSlot(
        { root: workdir, command: "drop --local", stderr: (text) => stderr.push(text), waitMs: 300 },
        async () => {},
      ).catch((error: unknown) => error)
      ahead.stop()
      expect(failure).toBeInstanceOf(Error)
      expect(stderr.join("")).toMatch(/waiting for a heavy git slot \(6th; 4 running/u)
      expect(readdirSync(dir).filter((name) => name === `wait-${process.pid}`)).toHaveLength(0)
    } finally {
      for (const holder of holders) holder.stop()
    }
  })

  it("reclaims a slot whose pid is dead, naming it, and never leaves the cap wedged", async () => {
    const workdir = root()
    const dir = heavyGitSlotDirectory(workdir)
    const { mkdirSync } = await import("node:fs")
    mkdirSync(dir, { recursive: true })
    const gone = liveHolder()
    const goneIdentity = processStartIdentity(gone.pid)
    gone.stop()
    await new Promise((settle) => setTimeout(settle, 200))
    for (let index = 0; index < HEAVY_GIT_SLOTS; index++) {
      writeFileSync(
        join(dir, `slot-${index}`),
        `${JSON.stringify({ pid: gone.pid, boot: goneIdentity.boot, tick: goneIdentity.tick, command: "env close", startedAt: Date.now() })}\n`,
      )
    }
    const stderr: string[] = []
    await expect(
      withHeavyGitSlot(
        { root: workdir, command: "drop --local", stderr: (text) => stderr.push(text) },
        async () => "ran",
      ),
    ).resolves.toBe("ran")
    expect(stderr.join("")).toContain(`reclaimed slot from dead pid ${gone.pid}`)
  })

  it("reclaims a slot whose pid is alive but is a different process (start tick differs)", async () => {
    const workdir = root()
    const dir = heavyGitSlotDirectory(workdir)
    const { mkdirSync } = await import("node:fs")
    mkdirSync(dir, { recursive: true })
    const holder = liveHolder()
    try {
      const real = processStartIdentity(holder.pid).tick as number
      for (let index = 0; index < HEAVY_GIT_SLOTS; index++) holdSlot(dir, index, holder.pid, real + 1)
      const stderr: string[] = []
      await expect(
        withHeavyGitSlot(
          { root: workdir, command: "env close", stderr: (text) => stderr.push(text) },
          async () => "ran",
        ),
      ).resolves.toBe("ran")
      expect(stderr.join("")).toContain(`reclaimed slot from reused pid ${holder.pid}`)
    } finally {
      holder.stop()
    }
  })

  it("gives up loud at its bound, naming the four holders and their ages, and holds no slot", async () => {
    const workdir = root()
    const dir = heavyGitSlotDirectory(workdir)
    const holders = [liveHolder(), liveHolder(), liveHolder(), liveHolder()]
    try {
      const { mkdirSync } = await import("node:fs")
      mkdirSync(dir, { recursive: true })
      holders.forEach((holder, index) => holdSlot(dir, index, holder.pid))
      let ran = false
      const failure = await withHeavyGitSlot(
        { root: workdir, command: "drop --local", stderr: () => {}, waitMs: 500 },
        async () => {
          ran = true
        },
      ).catch((error: unknown) => error)
      expect(ran).toBe(false)
      expect(failure).toBeInstanceOf(Error)
      const message = (failure as Error).message
      expect(message).toMatch(/no heavy git slot after/u)
      for (const holder of holders) {
        expect(message).toMatch(new RegExp(`pid ${holder.pid} \\(drop --local, \\d+s old\\)`, "u"))
      }
      for (let index = 0; index < HEAVY_GIT_SLOTS; index++) {
        expect((JSON.parse(readFileSync(join(dir, `slot-${index}`), "utf8")) as { pid: number }).pid).toBe(
          holders[index]?.pid,
        )
      }
    } finally {
      for (const holder of holders) holder.stop()
    }
  })

  it("releases its own slot when the run throws", async () => {
    const workdir = root()
    await expect(
      withHeavyGitSlot({ root: workdir, command: "drop --local", stderr: () => {} }, async () => {
        throw new Error("boom")
      }),
    ).rejects.toThrow("boom")
    expect(readdirSync(heavyGitSlotDirectory(workdir)).filter((name) => name.startsWith("slot-"))).toHaveLength(0)
  })
})
