/**
 * @reach fs-walk <fixture-only: real queue rounds against a temporary local repository and a recording notify entry>
 * @failure 2026-12-06 (hh #41283 queue-30s phase 0(k), @cto 03d45610 B.2 and f790215b): a waiting change that no
 *          longer merged into a main that had just moved learned it only when its own round failed, so its author
 *          re-merged after losing that round instead of before it.
 * @level   l2 (real `queue run` rounds over a real remote and event queue; the notify entry records what it is handed)
 * @consumer the submitter of a waiting change, through the target's `notify:` entry that hears `conflict`
 * @testonly none
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createEventQueue, createEventStore, readConfig, ROUND_LOCK, submit } from "@yrd/queue-core"
import * as removely from "removely"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { resolveQueueWorkdir } from "../src/queue-location.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})
beforeEach(() => {
  vi.spyOn(removely, "inspectProcessCwds").mockResolvedValue({
    complete: true,
    unreadable: [],
    mechanism: "proc",
    rows: [],
  })
})

function capture(cwd: string): { io: YrdCliIO; stdout(): string; stderr(): string } {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      localBranchProtections: null,
      cwd,
      color: false,
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    },
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

/**
 * A bare remote whose main declares a train of one and a notify entry that appends every conflict record it hears,
 * after a probe writes whether the queue's round lock was held while the entry ran (@cto b0d50293: never inside it).
 */
async function world() {
  const root = mkdtempSync(join(tmpdir(), "yrd-conflict-notice-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const records = join(root, "conflict-records.jsonl")
  await gitIn(root)(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await gitIn(root)(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "conflict@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["config", "worktree.poolRoot", join(root, "worktrees")])
  const host = join(root, "host")
  mkdirSync(host)
  await git(["config", "yrd.workdir", host])
  await git(["checkout", "--quiet", "-b", "main"])
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)
  const lockStates = join(root, "lock-states.txt")
  const probe = join(root, "lock-probe.ts")
  writeFileSync(
    probe,
    `import { isFlockHeld } from ${JSON.stringify(import.meta.resolve("@bearly/flock"))}\n` +
      `import { appendFileSync } from "node:fs"\n` +
      `appendFileSync(${JSON.stringify(lockStates)}, isFlockHeld(${JSON.stringify(join(workdir, ROUND_LOCK))}) ? "held\\n" : "free\\n")\n`,
  )
  writeFileSync(
    join(work, ".yrd.yml"),
    `train: 1\nnotify:\n  - recorder: {on: [conflict], run: "${process.execPath} ${probe} && cat >> ${records} && echo >> ${records}"}\n` +
      '  - broken: {on: [conflict], run: "cat > /dev/null; echo the test refuses this entry >&2; exit 1"}\n',
  )
  writeFileSync(join(work, "shared.txt"), "base\n")
  await git(["add", ".yrd.yml", "shared.txt"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error("the fixture target lost its declaration")
  await createEventQueue(createEventStore(work, "origin", git.selection), "main", target, config, new Date())
  return { git, work, workdir, records, lockStates }
}

/** One branch from main that writes `text` to `file`, submitted by `submitter`; returns its head. */
async function change(
  w: Awaited<ReturnType<typeof world>>,
  branch: string,
  file: string,
  text: string,
  submitter: string,
) {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  writeFileSync(join(w.work, file), text)
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", `${branch} writes ${file}`])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", { branch, submitter, target: { remote: "origin", branch: "main" } })
  return head
}

/** One round, as the service runs it; returns the branches it merged. */
async function round(
  w: Awaited<ReturnType<typeof world>>,
  expectedExit: YrdCliExitCode = 0,
): Promise<readonly string[]> {
  const run = capture(w.work)
  const exit = await coreQueueCommand(w.work, run.io, { command: "run" }, { json: true, workdir: w.workdir })
  expect(exit, `${run.stdout()}\n${run.stderr()}`).toBe(expectedExit)
  const record = run
    .stdout()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { merged?: readonly string[] })
    .find((row) => row.merged !== undefined)
  return record?.merged ?? []
}

function heard(records: string): readonly Record<string, unknown>[] {
  if (!existsSync(records)) return []
  return readFileSync(records, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** The after-round housekeeping journal's rows with one subject, oldest first. */
function housekeeping(workdir: string, subject: string): readonly Record<string, unknown>[] {
  const dir = join(workdir, "logs", "post-merge")
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.subject === subject)
}

/** The timed `conflict-check` rows, oldest first. */
function conflictChecks(workdir: string): readonly Record<string, unknown>[] {
  return housekeeping(workdir, "conflict-check")
}

async function mainHead(w: Awaited<ReturnType<typeof world>>): Promise<string> {
  await w.git(["fetch", "--quiet", "origin", "main"])
  return (await w.git(["rev-parse", "origin/main"])).trim()
}

describe("a round that moves main", () => {
  it("tells a conflicting waiting head's submitter once per main move, naming its files, and a clean head nothing", async () => {
    const w = await world()
    await change(w, "task/first", "shared.txt", "first\n", "@dev/1")
    await change(w, "task/clean", "other.txt", "clean\n", "@dev/2")
    const late = await change(w, "task/late", "shared.txt", "late\n", "@dev/3")

    expect(await round(w)).toEqual(["task/first"])
    const x = await mainHead(w)
    expect(heard(w.records)).toEqual([
      expect.objectContaining({
        record: "conflict",
        change: `task/late@${late}`,
        submitter: "@dev/3",
        main: x,
        mergedBy: ["task/first"],
        files: ["shared.txt"],
        endingId: `conflict-${late}-${x}`,
      }),
    ])
    // Told after the round released its lock, and timed: two heads merged against main, one conflict.
    expect(readFileSync(w.lockStates, "utf8")).toBe("free\n")
    expect(conflictChecks(w.workdir)).toEqual([
      expect.objectContaining({
        kind: "observation",
        main: x,
        mergedBy: ["task/first"],
        heads: 2,
        conflicts: 1,
        gitlinkOnly: 0,
      }),
    ])
    expect(conflictChecks(w.workdir)[0]?.ms).toEqual(expect.any(Number))
    // An entry that fails is named with its reason, never dropped to a name and a word.
    expect(housekeeping(w.workdir, "conflict-notice-undelivered")).toEqual([
      expect.objectContaining({
        kind: "warning",
        change: `task/late@${late}`,
        name: "broken",
        reason: expect.stringContaining("the test refuses this entry"),
      }),
    ])

    // Main moves again while task/late still waits: a new main is a new record, because its files may differ.
    expect(await round(w)).toEqual(["task/clean"])
    const y = await mainHead(w)
    expect(y).not.toBe(x)
    // One ball per head (@cto 50db367b): the second record names the first, so it updates that ball.
    expect(
      heard(w.records).map((record) => [record.change, record.main, record.mergedBy, record.firstEndingId]),
    ).toEqual([
      [`task/late@${late}`, x, ["task/first"], undefined],
      [`task/late@${late}`, y, ["task/clean"], `conflict-${late}-${x}`],
    ])

    // Its own round fails on the conflict and main does not move: nobody is told again.
    expect(await round(w, 1)).toEqual([])
    expect(await mainHead(w)).toBe(y)
    expect(heard(w.records)).toHaveLength(2)
    expect(readFileSync(w.lockStates, "utf8")).toBe("free\nfree\n")
    expect(conflictChecks(w.workdir).map((row) => [row.main, row.heads, row.conflicts])).toEqual([
      [x, 2, 1],
      [y, 1, 1],
    ])
  }, 180_000)
})
