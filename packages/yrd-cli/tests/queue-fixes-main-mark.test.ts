/**
 * @reach fs-walk <fixture-only: the CLI and one queue round run against a temporary local repository>
 * @failure 2026-12-06 (queue-30s phase 0(e), @chief 11:01, @cto design section 9, rulings d3797538 and 8d30443e): a
 *          change curing a broken main waited behind every change submitted before it, so main stayed red for as many
 *          rounds as there were changes ahead of the fix.
 * @level   l2 (the public `yrd queue mark` CLI and real `queue run` rounds over a real remote and event queue)
 * @consumer @chief and @dev/fixer marking a cure; the queue round ordering it
 * @testonly none
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  appendChangeEvent,
  createEventQueue,
  createEventStore,
  fixesMainMarkDirectory,
  fixesMainMarkFile,
  fixesMainMarkJournal,
  readConfig,
  readFixesMainMark,
  readStatus,
  submit,
  writeQueueIntent,
} from "@yrd/queue-core"
import * as removely from "removely"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { resolveQueueWorkdir } from "../src/queue-location.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"
import { YRD_ENTRY } from "./support/yrd-entry.ts"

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

type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>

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

async function yrd(cwd: string, ...args: string[]): Promise<Ran> {
  const ran = capture(cwd)
  const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], ran.io)
  return {
    exitCode,
    stdout: ran.stdout(),
    stderr: ran.stderr(),
    report: `yrd ${args.join(" ")} exited ${String(exitCode)}\n--- stdout ---\n${ran.stdout()}\n--- stderr ---\n${ran.stderr()}`,
  }
}

const MARKERS = 'train: 1\nfixes-main-markers: ["@chief", "@dev/fixer"]\n'

/** A bare remote whose main declares the queue, a clone of it, and one queued change per named branch, in order. */
async function world(declaration: string, ...branches: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), "yrd-fixes-main-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await gitIn(root)(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await gitIn(root)(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "fixes-main@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["config", "worktree.poolRoot", join(root, "worktrees")])
  const host = join(root, "host")
  mkdirSync(host)
  await git(["config", "yrd.workdir", host])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), declaration)
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error("the fixture target lost its declaration")
  await createEventQueue(createEventStore(work, "origin", git.selection), "main", target, config, new Date())
  const heads = new Map<string, string>()
  for (const [index, branch] of branches.entries()) {
    heads.set(branch, await commitAndSubmit(git, work, branch, `work-${String(index)}.txt`))
  }
  const { workdir } = await resolveQueueWorkdir(work, "main", process.env)
  return { git, work, workdir, heads }
}

async function commitAndSubmit(git: ReturnType<typeof gitIn>, work: string, branch: string, file: string) {
  const exists = (await git(["branch", "--list", branch])).trim() !== ""
  await git(["checkout", "--quiet", ...(exists ? [branch] : ["-b", branch, "main"])])
  writeFileSync(join(work, file), `${branch} ${file}\n`)
  await git(["add", file])
  await git(["commit", "--quiet", "-m", `${branch} ${file}`])
  const head = (await git(["rev-parse", "HEAD"])).trim()
  await git(["checkout", "--quiet", "main"])
  await submit(git, "origin", { branch, submitter: "fixture", target: { remote: "origin", branch: "main" } })
  return head
}

/** One round, as the service runs it; returns the branches it merged. Exit 1 is a change that failed its checks. */
async function round(work: string, workdir: string, expectedExit: YrdCliExitCode = 0): Promise<readonly string[]> {
  const run = capture(work)
  const exit = await coreQueueCommand(work, run.io, { command: "run" }, { json: true, workdir })
  expect(exit, `${run.stdout()}\n${run.stderr()}`).toBe(expectedExit)
  const record = run
    .stdout()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { merged?: readonly string[] })
    .find((row) => row.merged !== undefined)
  return record?.merged ?? []
}

/** Every journal row the rounds wrote with this subject. */
function journal(workdir: string, subject: string): readonly Record<string, unknown>[] {
  const logs = join(workdir, "logs")
  if (!existsSync(logs)) return []
  return readdirSync(logs)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(logs, name), "utf8").split("\n"))
    .filter((line) => line.includes(`"subject":"${subject}"`))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** The rows `yrd queue mark` appended to its own journal. */
function markJournal(workdir: string): readonly Record<string, unknown>[] {
  const file = fixesMainMarkJournal(workdir)
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function settled(workdir: string): readonly Record<string, unknown>[] {
  const dir = fixesMainMarkDirectory(workdir)
  return readdirSync(dir)
    .filter((name) => name.endsWith(".settled"))
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>)
}

describe("a change marked fixes-main", () => {
  it("merges before an older waiting change, the round says so, and the mark settles once it merged", async () => {
    const w = await world(MARKERS, "task/older", "task/cure")
    const cure = w.heads.get("task/cure")!
    const marked = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      cure,
      "--fixes-main",
      "main's typecheck is red",
      "--submitter",
      "@chief",
      "--json",
    )
    expect(marked.exitCode, marked.report).toBe(0)
    expect(JSON.parse(marked.stdout)).toMatchObject({
      marked: true,
      mark: { branch: "task/cure", head: cure, by: "@chief" },
    })

    expect(await round(w.work, w.workdir)).toEqual(["task/cure"])
    expect(journal(w.workdir, "fixes-main-first")).toEqual([
      expect.objectContaining({ branch: "task/cure", head: cure, by: "@chief", cures: "main's typecheck is red" }),
    ])
    expect(await round(w.work, w.workdir)).toEqual(["task/older"])
    expect(readFixesMainMark(w.workdir, "main")).toBeUndefined()
    expect(settled(w.workdir)).toEqual([expect.objectContaining({ branch: "task/cure", outcome: "merged" })])
  }, 120_000)

  it("is cleared by a new head on its branch, so the new head waits its turn", async () => {
    const w = await world(MARKERS, "task/older", "task/cure")
    const first = w.heads.get("task/cure")!
    const marked = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      first,
      "--fixes-main",
      "red main",
      "--submitter",
      "@dev/fixer",
    )
    expect(marked.exitCode, marked.report).toBe(0)
    const moved = await commitAndSubmit(w.git, w.work, "task/cure", "second.txt")
    expect(moved).not.toBe(first)

    expect(await round(w.work, w.workdir)).toEqual(["task/older"])
    expect(journal(w.workdir, "fixes-main-first")).toEqual([])
    expect(settled(w.workdir)).toEqual([
      expect.objectContaining({ branch: "task/cure", head: first, outcome: "superseded" }),
    ])
  }, 120_000)
})

describe("a mark around an earlier ending and an unreadable file", () => {
  // @dev/5 0b70278f: the fixer marks the new head before submitting it, while the branch's last change failed at an
  // older head. The round must wait for the marked head, not settle the mark as moved.
  it("waits for a marked head not yet submitted after an earlier failure, then puts it first", async () => {
    const w = await world(`${MARKERS}checks:\n  - clean:\n      run: test ! -f broken.txt\n`)
    const failedHead = await commitAndSubmit(w.git, w.work, "task/cure", "broken.txt")
    expect(await round(w.work, w.workdir, 1)).toEqual([])
    await w.git(["checkout", "--quiet", "task/cure"])
    await w.git(["rm", "--quiet", "broken.txt"])
    await w.git(["commit", "--quiet", "-m", "task/cure: the fix"])
    const fixed = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    expect(fixed).not.toBe(failedHead)
    const marked = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      fixed,
      "--fixes-main",
      "red main",
      "--submitter",
      "@chief",
    )
    expect(marked.exitCode, marked.report).toBe(0)

    expect(await round(w.work, w.workdir)).toEqual([])
    expect(readFixesMainMark(w.workdir, "main")).toMatchObject({ branch: "task/cure", head: fixed })
    expect(journal(w.workdir, "fixes-main-waiting").at(-1)).toMatchObject({
      detail: expect.stringContaining("is not submitted yet"),
    })

    await commitAndSubmit(w.git, w.work, "task/older", "older.txt")
    await submit(w.git, "origin", {
      branch: "task/cure",
      submitter: "fixture",
      target: { remote: "origin", branch: "main" },
    })
    expect(await round(w.work, w.workdir)).toEqual(["task/cure"])
  }, 180_000)

  it("is a warning the round goes past, and --clear moves it aside with a journal line", async () => {
    const w = await world(MARKERS, "task/older")
    mkdirSync(fixesMainMarkDirectory(w.workdir), { recursive: true })
    writeFileSync(fixesMainMarkFile(w.workdir, "main"), "{ not a mark")
    expect(await round(w.work, w.workdir)).toEqual(["task/older"])
    expect(journal(w.workdir, "fixes-main-unreadable")).toEqual([
      expect.objectContaining({ next: expect.stringContaining("yrd queue mark --clear") }),
    ])
    const cleared = await yrd(w.work, "queue", "mark", "--clear", "--submitter", "@chief")
    expect(cleared.exitCode, cleared.report).toBe(0)
    expect(cleared.stdout).toMatch(/moved an unreadable fixes-main mark aside to .*\.unreadable/u)
    expect(existsSync(fixesMainMarkFile(w.workdir, "main"))).toBe(false)
    expect(markJournal(w.workdir)).toEqual([expect.objectContaining({ subject: "fixes-main-set-aside", by: "@chief" })])
  }, 120_000)
})

// @dev/5 249a5ef4 residual (c), @cto 6951057c: the two guards in event-run.ts that keep a mark out of rounds it
// does not belong to. Neither round may read, apply or settle it; the mark is still standing afterwards.
describe("rounds that leave the mark alone", () => {
  const FIXES_MAIN_SUBJECTS = ["first", "waiting", "settled", "unsettled", "settle-failed", "unreadable"]
  function untouched(w: { workdir: string }, cure: string): void {
    expect(readFixesMainMark(w.workdir, "main")).toMatchObject({ branch: "task/cure", head: cure })
    for (const subject of FIXES_MAIN_SUBJECTS) expect(journal(w.workdir, `fixes-main-${subject}`)).toEqual([])
    expect(settled(w.workdir)).toEqual([])
  }

  it("a standing stuck change stops the round before the mark is read", async () => {
    const w = await world(MARKERS, "task/stuck", "task/cure")
    const cure = w.heads.get("task/cure")!
    const marked = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      cure,
      "--fixes-main",
      "red main",
      "--submitter",
      "@chief",
    )
    expect(marked.exitCode, marked.report).toBe(0)
    const store = createEventStore(w.work, "origin", w.git.selection)
    const stuck = await readStatus(store, "main", "task/stuck")
    if (stuck.tip === undefined) throw new Error("the submitted change has no event tip")
    await appendChangeEvent(store, "main", "task/stuck", stuck.tip, {
      type: "stuck",
      at: new Date(),
      reason: "repair needed",
    })

    expect(await round(w.work, w.workdir, 2)).toEqual([])
    untouched(w, cure)
  }, 120_000)

  it("a yrd merge round for another change merges only that change", async () => {
    const w = await world(MARKERS, "task/older", "task/cure")
    const cure = w.heads.get("task/cure")!
    const marked = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      cure,
      "--fixes-main",
      "red main",
      "--submitter",
      "@chief",
    )
    expect(marked.exitCode, marked.report).toBe(0)
    const run = capture(w.work)
    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "merge", branch: "task/older", submitter: "@chief" },
      { json: true, workdir: w.workdir },
    )
    expect(exit, `${run.stdout()}\n${run.stderr()}`).toBe(0)
    expect((await readStatus(createEventStore(w.work, "origin", w.git.selection), "main", "task/cure")).status).toBe(
      "queued",
    )
    untouched(w, cure)
    // The next ordinary round still applies it.
    expect(await round(w.work, w.workdir)).toEqual(["task/cure"])
  }, 120_000)
})

describe("yrd queue mark refuses", () => {
  it("every marker when the target declares no fixes-main-markers, naming the key", async () => {
    const w = await world("train: 1\n", "task/cure")
    const ran = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      w.heads.get("task/cure")!,
      "--fixes-main",
      "red",
      "--submitter",
      "@chief",
    )
    expect(ran.exitCode, ran.report).not.toBe(0)
    expect(ran.stderr).toMatch(/declares no fixes-main-markers, so nobody can mark; nothing was marked/u)
    expect(readFixesMainMark(w.workdir, "main")).toBeUndefined()
  }, 60_000)

  it("a seat the declaration does not list, and a second mark while one stands, naming the first", async () => {
    const w = await world(MARKERS, "task/cure", "task/other")
    const unlisted = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      w.heads.get("task/cure")!,
      "--fixes-main",
      "red",
      "--submitter",
      "@dev/3",
    )
    expect(unlisted.exitCode, unlisted.report).not.toBe(0)
    expect(unlisted.stderr).toMatch(
      /@dev\/3 is not in the target's \.yrd\.yml fixes-main-markers \(@chief, @dev\/fixer\)/u,
    )

    const first = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      w.heads.get("task/cure")!,
      "--fixes-main",
      "red",
      "--submitter",
      "@chief",
    )
    expect(first.exitCode, first.report).toBe(0)
    const second = await yrd(
      w.work,
      "queue",
      "mark",
      "task/other",
      "--head",
      w.heads.get("task/other")!,
      "--fixes-main",
      "red",
      "--submitter",
      "@dev/fixer",
    )
    expect(second.exitCode, second.report).not.toBe(0)
    expect(second.stderr).toMatch(/already stands on queue main: task\/cure@/u)

    const shown = await yrd(w.work, "queue", "mark")
    expect(shown.stdout).toMatch(/^task\/cure@[0-9a-f]{12} marked fixes-main by @chief/u)
    const cleared = await yrd(w.work, "queue", "mark", "--clear", "--submitter", "@chief")
    expect(cleared.exitCode, cleared.report).toBe(0)
    expect(readFixesMainMark(w.workdir, "main")).toBeUndefined()
    expect(settled(w.workdir)).toEqual([expect.objectContaining({ outcome: "cleared", detail: "cleared by @chief" })])
    expect(markJournal(w.workdir)).toEqual([
      expect.objectContaining({ subject: "fixes-main-marked", by: "@chief", branch: "task/cure" }),
      expect.objectContaining({ subject: "fixes-main-cleared", by: "@chief", markedBy: "@chief", branch: "task/cure" }),
    ])
  }, 60_000)

  // @dev/fixer 528a64ad: a withdrawn head left its mark standing, and the queue's one mark refused every other cure
  // for 40 minutes (Hightea, 2026-12-06). A withdrawn change that was in line already settles its mark "ended"; the
  // gap was a head the queue never admitted, whose withdrawal settles refused and touched nothing.
  /** A marked head on origin that the queue never admitted: mark it, then file a withdrawal naming `intentHead`. */
  async function markedNeverAdmitted(intentHead?: string) {
    const w = await world(MARKERS, "task/older")
    await w.git(["checkout", "--quiet", "-b", "task/cure", "main"])
    writeFileSync(join(w.work, "cure.txt"), "cure\n")
    await w.git(["add", "cure.txt"])
    await w.git(["commit", "--quiet", "-m", "task/cure: never admitted"])
    const cure = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["push", "--quiet", "origin", "task/cure"])
    await w.git(["checkout", "--quiet", "main"])
    const marked = await yrd(
      w.work,
      "queue",
      "mark",
      "task/cure",
      "--head",
      cure,
      "--fixes-main",
      "red main",
      "--submitter",
      "@chief",
    )
    expect(marked.exitCode, marked.report).toBe(0)
    writeQueueIntent(w.workdir, {
      intent: "withdraw",
      queue: "main",
      branch: "task/cure",
      head: intentHead ?? cure,
      requester: "@dev/fixer",
      uid: process.getuid?.() ?? 0,
      at: new Date().toISOString(),
      reason: "its submit was refused",
    })
    return { w, cure }
  }

  it("is given up when the withdrawn head was never admitted, the case that held the Hightea mark", async () => {
    const { w } = await markedNeverAdmitted()

    expect(await round(w.work, w.workdir)).toEqual(["task/older"])
    expect(readFixesMainMark(w.workdir, "main")).toBeUndefined()
    expect(settled(w.workdir)).toEqual([
      expect.objectContaining({
        branch: "task/cure",
        outcome: "cleared",
        detail: expect.stringContaining("withdrawn by @dev/fixer"),
      }),
    ])
    expect(journal(w.workdir, "fixes-main-settled")).toEqual([
      expect.objectContaining({ branch: "task/cure", outcome: "cleared" }),
    ])
  }, 120_000)

  it("stands when the withdrawal names another head than the mark", async () => {
    const { w, cure } = await markedNeverAdmitted("e".repeat(40))

    expect(await round(w.work, w.workdir)).toEqual(["task/older"])
    expect(readFixesMainMark(w.workdir, "main")).toMatchObject({ branch: "task/cure", head: cure })
  }, 120_000)
})
