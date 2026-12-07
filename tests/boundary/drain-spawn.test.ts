/**
 * @reach fs-walk <fixture-only: a real yrd process runs one round against a temporary repository and service root>
 * @failure 2026-12-06 (hh 41244, 41283; @cto 0320dafa): since merged notices left the merge round, the round journals
 *          them and re-enters its own process, detached, to deliver them. Every other test either injects the spawn or
 *          runs the round inside the test worker, where that re-entry starts the worker, not yrd. So nothing proved
 *          that a real round, started the way the service starts it, gets its merged notice delivered at all.
 * @level   l3 (a real `yrd queue run` child process, a real remote, a real merge, the real detached drain)
 * @consumer every submitter waiting for "merged"; the queue service, which never drains inside its round
 * @testonly none
 */

import { afterEach, expect, it } from "vitest"
import { join } from "node:path"
import {
  boundaryRepositoryWith,
  FAKE_CHECK,
  hookRecords,
  mergedIntoTarget,
  removeTemporaryRoots,
  submitOneCommit,
  temporaryLog,
} from "./fixture.ts"

afterEach(removeTemporaryRoots)

/** How long the detached drain may take to deliver after the round's process has exited. */
const DELIVERED_WITHIN_MS = 30_000

it("a round run as a yrd process delivers its merged notice through the detached drain it starts", async () => {
  const log = await temporaryLog("drain-spawn")
  const { repo, hookLog } = await boundaryRepositoryWith({
    hooks: true,
    checks: [{ name: "check", run: `FAKE_CHECK_EXIT=0 FAKE_CHECK_LOG=${log} ${FAKE_CHECK}` }],
  })
  const change = await submitOneCommit(repo, "drained")

  // The round is its own process, entered by the repository's installed yrd entry, exactly as a service's round is:
  // the drain it starts re-enters that same entry. Nothing in this test calls the drain.
  const round = Bun.spawn([process.execPath, join(repo, "bin", "yrd"), "queue", "run", "--json"], {
    cwd: repo,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(round.stdout).text(),
    new Response(round.stderr).text(),
    round.exited,
  ])
  const report = `queue run exited ${String(exitCode)}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`
  expect(exitCode, report).toBe(0)
  expect(await mergedIntoTarget(repo, change.headSha), report).toBe(true)

  const merged = async (): Promise<readonly string[]> =>
    (await hookRecords(hookLog)).split("\n").filter((line) => line.includes('"merged"') && line.includes(change.branch))
  const deadline = Date.now() + DELIVERED_WITHIN_MS
  while ((await merged()).length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  expect(
    await merged(),
    `no merged notice for ${change.branch} within ${String(DELIVERED_WITHIN_MS)} ms of the round's exit; the hook log holds:\n` +
      `${await hookRecords(hookLog)}\n${report}`,
  ).toHaveLength(1)
}, 120_000)
