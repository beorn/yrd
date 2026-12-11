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
import { writeFileSync } from "node:fs"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runYrdProcess } from "../../packages/yrd-cli/src/cli.ts"
import { resolveQueueWorkdir } from "../../packages/yrd-cli/src/queue-location.ts"
import { notifyDrainRunning } from "../../packages/yrd-queue-core/src/notify-drain.ts"
import {
  appendPendingNotify,
  notifyPendingPath,
  readPendingNotifies,
} from "../../packages/yrd-queue-core/src/notify-pending.ts"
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

it("warns when the pre-spawn journal read fails and the round still merges", async () => {
  const { repo } = await boundaryRepositoryWith({ checks: [] })
  const change = await submitOneCommit(repo, "bad-sweep-journal")
  const { workdir } = await resolveQueueWorkdir(repo, "main", process.env, repo)
  const journal = notifyPendingPath(workdir)
  await mkdir(workdir, { recursive: true })
  await writeFile(journal, "broken-row\n")
  const stderr: string[] = []
  const exitCode = await runYrdProcess([process.execPath, join(repo, "bin", "yrd"), "queue", "run", "--json"], {
    cwd: repo,
    ownLocation: repo,
    localBranchProtections: null,
    stdout: () => {},
    stderr: (text) => {
      stderr.push(text)
      // Restore the fixture after the failed sweep so the round can read its own journal.
      if (text.includes("could not start") && text.includes("broken-row")) writeFileSync(journal, "")
    },
  })
  const diagnostics = stderr.join("")
  expect(exitCode, diagnostics).toBe(0)
  expect(await mergedIntoTarget(repo, change.headSha), diagnostics).toBe(true)
  const warning = diagnostics.split("\n").find((line) => line.includes("broken-row"))
  expect(warning, diagnostics).toMatch(/^WARN yrd notify drain:/u)
  expect(warning).toContain("origin/main")
  expect(warning).toContain(journal)
}, 120_000)

it("records a terminal notify warning in the detached sweep file after the round exits", async () => {
  const { repo, origin, hookLog } = await boundaryRepositoryWith({ hooks: true, checks: [] })
  const change = await submitOneCommit(repo, "failed-notice")
  await mkdir(hookLog)
  const round = Bun.spawn([process.execPath, join(repo, "bin", "yrd"), "queue", "run", "--json"], {
    cwd: repo,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stderr, exitCode] = await Promise.all([new Response(round.stderr).text(), round.exited])
  expect(exitCode, stderr).toBe(0)
  expect(stderr).not.toContain("notice delivery failed this drain")
  expect(await mergedIntoTarget(repo, change.headSha)).toBe(true)
  const { workdir } = await resolveQueueWorkdir(repo, "main", process.env, repo)
  const logs = join(workdir, "logs", "notify-drain")
  const deadline = Date.now() + DELIVERED_WITHIN_MS
  let warning = ""
  while (Date.now() < deadline && warning === "") {
    for (const file of await readdir(logs)) {
      if (!file.startsWith("sweep-")) continue
      const text = await readFile(join(logs, file), "utf8")
      warning ||=
        text.split("\n").find((line) => line.includes("failed this drain") && line.includes(change.branch)) ?? ""
    }
    if (warning === "") await new Promise((resolve) => setTimeout(resolve, 100))
  }
  expect(warning).toMatch(/^WARN yrd notify drain:/u)
  expect(warning).toContain(`${origin}#main`)
  expect(warning).toContain("yrd queue drain-notify --queue")
  expect(warning).toContain("--requeue-failed")
}, 120_000)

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

it("a round sweeps when it starts, so a row a killed drain left is delivered during the round, not after it (42517)", async () => {
  // 2026-12-08 15:10 PST: the Hightea runner relaunched 20 s after a drain started and took the drain with it (the
  // drain stays in the runner's process group, 41937). The only sweep ran at a round's end, so the four merged
  // notices it held waited for the next round to finish, 7.7 min. This round's check waits for that left row.
  const flagDir = await temporaryLog("drain-start-flag")
  const flag = `${flagDir}.wait`
  const seen = `${flagDir}.seen`
  const waitForLeftRow =
    `if [ -f ${flag} ]; then read hook branch < ${flag}; i=0; while [ $i -lt 150 ]; do ` +
    `[ "$(grep '"merged"' "$hook" | grep -c "$branch")" -ge 2 ] && { echo seen > ${seen}; exit 0; }; ` +
    `sleep 0.2; i=$((i+1)); done; echo timeout > ${seen}; fi; exit 0`
  const { repo, hookLog } = await boundaryRepositoryWith({
    hooks: true,
    checks: [{ name: "check", run: waitForLeftRow }],
  })
  const runRound = async (): Promise<string> => {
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
    return report
  }
  const notices = async (branch: string): Promise<number> =>
    (await hookRecords(hookLog)).split("\n").filter((line) => line.includes('"merged"') && line.includes(branch)).length
  const until = async (done: () => boolean | Promise<boolean>, what: string): Promise<void> => {
    const deadline = Date.now() + DELIVERED_WITHIN_MS
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error(`${what} within ${String(DELIVERED_WITHIN_MS)} ms`)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  const first = await submitOneCommit(repo, "left")
  await runRound()
  await until(async () => (await notices(first.branch)) === 1, `no merged notice for ${first.branch}`)
  const { workdir } = await resolveQueueWorkdir(repo, "main", process.env, repo)
  await until(() => !notifyDrainRunning(workdir), "the first round's drain did not end")

  // What a drain killed before it delivered leaves: the row queued again (its receipt already stands).
  const delivered = readPendingNotifies(workdir).find((row) => row.branch === first.branch && row.state === "delivered")
  if (delivered === undefined) throw new Error(`no delivered journal row for ${first.branch}`)
  const { result: _result, ...left } = delivered
  appendPendingNotify(workdir, { ...left, state: "queued" })
  await writeFile(flag, `${hookLog} ${first.branch}\n`)

  const second = await submitOneCommit(repo, "during")
  const report = await runRound()
  expect(await mergedIntoTarget(repo, second.headSha), report).toBe(true)
  expect((await readFile(seen, "utf8")).trim(), `the round's check never saw the left row delivered\n${report}`).toBe(
    "seen",
  )
}, 180_000)
