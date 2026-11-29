/**
 * @failure #24052: a runner SIGKILLed mid-check leaves its check child running, reparented to init, because the only
 *          reaper that outlives a timer is `process.on("exit")`, which SIGKILL never reaches. Or the cure kills a
 *          process that merely reused the recorded pid, or a live runner's own check.
 * @level   l2 — a real runner process, a real SIGKILL, a real surviving process group
 * @consumer @i/10-yrd/24052-recovery-marks-a-check-lost-while-its-orphan-finishes
 * @testonly none: drives only the exported createProcess run, writeProcessGroupRecord and sweepOrphanedProcessGroups
 * @reach fs-walk <fixture-only: one temporary record directory this test creates and reads>
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { processStartIdentity, sweepOrphanedProcessGroups, writeProcessGroupRecord } from "../src/index.ts"

const roots: string[] = []
const spawned: number[] = []

afterEach(() => {
  for (const pid of spawned.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL")
    } catch (error) {
      // ESRCH: the group the test expected gone is gone; anything else is a real failure.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "yrd-group-record-"))
  roots.push(root)
  return root
}

function groupLive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function waitFor(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/** A process that is certainly gone, to stand for a runner that died. */
function exitedPid(): number {
  const child = Bun.spawnSync(["true"])
  return child.pid
}

describe.runIf(process.platform === "linux")("process-group records (#24052)", () => {
  test("a SIGKILLed runner's check group is found by its record and stopped, and its record retired", async () => {
    const dir = join(scratch(), "check-groups")
    const marker = `yrd-24052-${crypto.randomUUID()}`
    const moduleUrl = new URL("../src/index.ts", import.meta.url).href
    const runner = [
      `const { createProcess, shellCommand } = await import(${JSON.stringify(moduleUrl)})`,
      `const proc = createProcess()`,
      `void proc.run({`,
      `  argv: shellCommand("exec sleep 300 # ${marker}"),`,
      `  timeoutMs: 600_000,`,
      `  groupRecord: { dir: ${JSON.stringify(dir)}, labels: { check: "marked", marker: ${JSON.stringify(marker)} } },`,
      `  onStart: (pid) => process.stdout.write(String(pid) + "\\n"),`,
      `}).catch(() => undefined)`,
      `await new Promise(() => undefined)`,
    ].join("\n")
    const helper = Bun.spawn([process.execPath, "-e", runner], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const reader = helper.stdout.getReader()
    const first = await reader.read()
    const pgid = Number(new TextDecoder().decode(first.value).trim())
    spawned.push(pgid)
    await waitFor("the group record", () => existsSync(join(dir, `${String(pgid)}.json`)))

    // The runner dies the way a supervisor's SIGKILL kills it: no exit hook runs.
    helper.kill("SIGKILL")
    await helper.exited
    expect(groupLive(pgid), "the check group survives its runner's SIGKILL: the defect's precondition").toBe(true)

    const outcome = await sweepOrphanedProcessGroups(dir, { graceMs: 2_000 })

    expect(outcome.signalled).toEqual([
      expect.objectContaining({ pgid, labels: { check: "marked", marker }, signal: "SIGTERM" }),
    ])
    expect(outcome.unreadable).toEqual([])
    await waitFor("the orphan group to exit", () => !groupLive(pgid), 5_000)
    expect(readdirSync(dir)).toEqual([])
  }, 30_000)

  test("a record whose pid now names a different process is retired and nothing is signalled", async () => {
    const dir = join(scratch(), "check-groups")
    // A live group the test owns, standing for whoever reused the recorded pid.
    const stranger = Bun.spawn(["sleep", "300"], {
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    } as never)
    spawned.push(stranger.pid)
    const real = processStartIdentity(stranger.pid)
    const owner = exitedPid()
    writeProcessGroupRecord({ dir, labels: { check: "reused" } }, stranger.pid, (pid) =>
      pid === stranger.pid ? { ...real, tick: (real.tick ?? 0) + 1 } : processStartIdentity(pid),
    )
    // The record must name a dead writer, or the sweep would keep it as a live runner's own check.
    const path = join(dir, `${String(stranger.pid)}.json`)
    const stored = JSON.parse(await Bun.file(path).text()) as { owner: { pid: number } }
    stored.owner.pid = owner
    writeFileSync(path, JSON.stringify(stored))

    const outcome = await sweepOrphanedProcessGroups(dir, { graceMs: 500 })

    expect(outcome.signalled).toEqual([])
    expect(outcome.dropped).toEqual([
      expect.objectContaining({ pgid: stranger.pid, reason: expect.stringContaining("now names a different process") }),
    ])
    expect(groupLive(stranger.pid), "a reused pid is never signalled").toBe(true)
    expect(readdirSync(dir)).toEqual([])
  })

  test("a live writer's group is kept, and an unreadable record is named and left for a person", async () => {
    const dir = join(scratch(), "check-groups")
    const own = Bun.spawn(["sleep", "300"], {
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    } as never)
    spawned.push(own.pid)
    writeProcessGroupRecord({ dir, labels: { check: "live" } }, own.pid)
    writeFileSync(join(dir, "999999.json"), "{ not json")

    const outcome = await sweepOrphanedProcessGroups(dir, { graceMs: 500 })

    expect(outcome.signalled).toEqual([])
    expect(outcome.kept).toEqual([
      expect.objectContaining({ pgid: own.pid, reason: expect.stringContaining("is still running") }),
    ])
    expect(outcome.unreadable).toEqual([expect.objectContaining({ path: join(dir, "999999.json") })])
    expect(groupLive(own.pid)).toBe(true)
    expect(readdirSync(dir).sort()).toEqual([`${String(own.pid)}.json`, "999999.json"])
  })
})
