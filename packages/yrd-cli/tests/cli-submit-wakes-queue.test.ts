/**
 * @reach fs-walk <fixture-only: submit and the queue service run against a temporary local repository>
 * @failure 2026-12-06 (queue-30s phase 0(a), @chief da45ffff, @cto design /hh/var/@cto/queue-30s/design.md): a submit
 *          only wrote its request file, and the running service saw it at its next interval round, up to 120 s later on
 *          an idle queue: every clean change waited for the timer before anything started.
 * @level   l2 (the public CLI submit, the real `queue up` loop, a real remote and a real event queue)
 * @consumer seats running yrd submit against a queue service that is up
 * @testonly none
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listQueueIntents } from "@yrd/queue-core"
import * as removely from "removely"
import { afterAll, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { resolveQueueWorkdir } from "../src/queue-location.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import { YRD_ENTRY, useFixtureService } from "./support/yrd-entry.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
// oxlint-disable-next-line react-hooks/rules-of-hooks -- a vitest fixture, not a React hook
useFixtureService()

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

function io(work: string): Readonly<{ io: YrdCliIO; out(): string }> {
  let out = ""
  const write = (text: string) => {
    out += text
  }
  return { io: { localBranchProtections: null, color: false, cwd: work, stdout: write, stderr: write }, out: () => out }
}

/** The service's interval in this test: far longer than any wait below, so only a wake can start the second round. */
const INTERVAL_SECONDS = 120
/** How long the second round may take to start after the submit returns: the wake's poll plus a round's own start. */
const WOKEN_WITHIN_MS = 10_000
/** How long cleanup waits for the stopped service before leaving it. */
const STOP_GRACE_MS = 5_000

it("a submit starts the running queue's next round at once, not at its next interval", async () => {
  vi.spyOn(removely, "inspectProcessCwds").mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-wakes-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "submit-wakes@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), "checks:\n  - verify:\n      run: test -f .yrd.yml\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "initial main"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  await birthEventQueue(work, "main", { localStore: false })
  await git(["checkout", "--quiet", "-b", "task/woken"])
  writeFileSync(join(work, "woken.txt"), "submitted while the queue sleeps\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "task/woken"])
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)

  const rounds: number[] = []
  let roundTwo: (() => void) | undefined
  const second = new Promise<void>((resolve) => {
    roundTwo = resolve
  })
  let roundOne: (() => void) | undefined
  const first = new Promise<void>((resolve) => {
    roundOne = resolve
  })
  const stop = new AbortController()
  const service = io(work)
  const up = coreQueueCommand(
    work,
    service.io,
    {
      command: "up",
      intervalSeconds: INTERVAL_SECONDS,
      stop: stop.signal,
      afterRound: () => {
        rounds.push(Date.now())
        if (rounds.length === 1) roundOne?.()
        if (rounds.length === 2) roundTwo?.()
      },
    },
    { json: true, workdir },
  )
  try {
    await first
    let stdout = ""
    const submitIo: YrdCliIO = { ...io(work).io, stdout: (text) => void (stdout += text) }
    const code: YrdCliExitCode = await runYrdProcess(
      [process.execPath, YRD_ENTRY, "submit", "task/woken", "--submitter", "@design/builder4", "--json"],
      submitIo,
    )
    expect(code, stdout).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ requested: true, branch: "task/woken" })
    const submitted = Date.now()
    const woken = await Promise.race([
      second.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), WOKEN_WITHIN_MS)),
    ])
    expect(woken, `no second round within ${String(WOKEN_WITHIN_MS)} ms of the submit; service said:\n${service.out()}`).toBe(true)
    expect(rounds[1]! - submitted).toBeLessThan(WOKEN_WITHIN_MS)
    // The woken round took the request: nothing is left filed.
    expect(listQueueIntents(workdir)).toEqual([])
  } finally {
    stop.abort()
    // Bounded: a loop whose sleep cannot be stopped (the plain timer this test replaces) must not hide the assertion
    // above behind the test's own timeout.
    const ended = await Promise.race([up.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), STOP_GRACE_MS))])
    if (!ended) console.error(`the queue service did not stop within ${String(STOP_GRACE_MS)} ms of its stop signal`)
  }
}, 60_000)
