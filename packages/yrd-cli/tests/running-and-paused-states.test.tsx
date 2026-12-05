/**
 * @failure  The CLI verbs, watch header or yrd list emit states other than
 *           RUNNING or STOPPED, a stop reason fails to say why or who,
 *           the deprecated pause/resume verbs fail to print their new spelling,
 *           or yrd merge --no-check fails to skip checks and record it.
 * @level    l2
 * @consumer the operator and developers managing the queue
 */

import { describe, expect, it, vi } from "vitest"
import { readFile } from "node:fs/promises"
import { render } from "silvery/test"
import type { PauseRecord, Row } from "@yrd/queue-core"
import { pauseLine, submit } from "@yrd/queue-core"
import { testGitIn } from "../../../tests/support/test-git-in.ts"
import { ListingPage } from "../src/watch-print.tsx"
import { queueLineStatus, type WatchSnapshot } from "../src/watch-pane.tsx"
import { runYrdProcess } from "../src/cli.ts"
import { useFixtureService } from "./support/yrd-entry.ts"
import type { YrdCliIO } from "../src/types.ts"
import { boundaryRepository, checkAttempts, removeTemporaryRoots, runYrd } from "../../../tests/boundary/fixture.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const NOW = new Date("2026-09-23T18:00:00Z")

function row(over: Partial<Row> = {}): Row {
  return {
    branch: "task/one",
    head: "1".repeat(40),
    state: "queued",
    since: NOW,
    at: NOW,
    submitter: "@dev/1",
    subject: "task/one does its work",
    ...over,
  } as Row
}

function snapshot(over: Partial<WatchSnapshot> = {}): WatchSnapshot {
  const rows = over.rows ?? [{ row: row() }]
  return {
    at: NOW,
    queue: "example.test/repo#main",
    queues: [{ branch: "main", label: "main", path: "/repo" }],
    ...over,
    rows,
    unfiltered: over.unfiltered ?? rows,
  }
}

async function paint(snapshot: WatchSnapshot, columns = 120): Promise<string> {
  const app = render(
    <ListingPage
      snapshot={snapshot}
      options={{ columns, color: false, formatCommand: (argv) => ["yrd", ...argv].join(" ") }}
    />,
    { cols: columns, rows: 40 },
  )
  await app.waitForLayoutStable()
  const text = app.text
  app.unmount()
  return text
}

function captureIo(cwd: string): Readonly<{ io: YrdCliIO; stdout(): string; stderr(): string }> {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      localBranchProtections: null,
      cwd,
      color: false,
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

// 24196 row 27: the top line reads <marker> YRD <status.word>; the status word moves to the top left in status colour.
describe("25367 fix-forward: yrd PAUSED state and pause/resume verbs", () => {
  describe("acceptance criterion 1 & 4: PAUSED state with reasons covers operator pause and stuck-stop", () => {
    it("pause reason 1 (operator): header shows PAUSED and list shows 'paused by <seat> since <time>: <reason>'", async () => {
      const operatorStopRecord: PauseRecord = {
        at: NOW,
        by: "@chief",
        cause: "operator",
        kind: "paused",
        reason: "maintenance window",
        sha: "a".repeat(40),
      }

      // Check pauseLine format: "paused by <seat> since <time>: <reason>"
      const line = pauseLine(operatorStopRecord)
      const since = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "long" }).format(NOW)
      expect(line).toBe(`paused by @chief since ${since}: maintenance window`)

      // Check watch header & list
      const snap = snapshot({
        pause: line,
        stopped: {
          by: "@chief",
          cause: "operator",
          change: null,
          since: NOW.toISOString(),
        },
      })

      const status = queueLineStatus(snap, NOW)
      expect(status.word).toBe("PAUSED")
      expect(status.marker).toBe("▸")

      const text = await paint(snap)
      expect(text).toContain("▸ YRD PAUSED")
      expect(text).toContain(`paused by @chief since ${since}: maintenance window`)
      expect(text).not.toContain("IDLE")
      expect(text).not.toContain("STUCK")
    })

    it("pause reason 2 (stuck): header shows PAUSED and list shows 'paused since <time>: stuck on <change>'", async () => {
      const stuckStopRecord: PauseRecord = {
        at: NOW,
        by: "yrd",
        cause: "stuck",
        change: { branch: "task/bad", head: "b".repeat(40) },
        kind: "paused",
        reason: "tests failed to compile",
        sha: "c".repeat(40),
      }

      // Check pauseLine format: "paused since <time>: stuck on <change>"
      const line = pauseLine(stuckStopRecord)
      const since = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "long" }).format(NOW)
      expect(line).toBe(`paused since ${since}: stuck on task/bad@${"b".repeat(40)}`)

      // Check watch header & list
      const snap = snapshot({
        pause: line,
        stopped: {
          by: "yrd",
          cause: "stuck",
          change: `task/bad@${"b".repeat(40)}`,
          since: NOW.toISOString(),
        },
      })

      const status = queueLineStatus(snap, NOW)
      expect(status.word).toBe("PAUSED")
      expect(status.marker).toBe("▸")

      const text = await paint(snap)
      expect(text).toContain("▸ YRD PAUSED")
      expect(text).toContain(`paused since ${since}: stuck on task/bad@${"b".repeat(40)}`)
      expect(text).not.toContain("IDLE")
      expect(text).not.toContain("STUCK")
    })

    describe("ruling 693b0a69 (bead 25500): queue line shows RUNNING only for beating service or live run, else STOPPED with detail", () => {
      it("case 1 (beating service): queue line shows RUNNING", async () => {
        const snap = snapshot({
          stopped: null,
          runner: {
            journalDir: "/w/logs",
            service: { kind: "beating", state: "healthy" },
            latest: { alive: false, id: "q-1", lastWriteAt: NOW, startedAt: NOW },
          },
        })

        const status = queueLineStatus(snap, NOW)
        expect(status.word).toBe("RUNNING")
        expect(status.marker).toBe("▸")

        const text = await paint(snap)
        expect(text).toContain("▸ YRD QUEUE")
        expect(text).not.toContain("IDLE")
        expect(text).not.toContain("STUCK")
      })

      it("case 2 (live run): queue line shows RUNNING", async () => {
        const snap = snapshot({
          stopped: null,
          runner: {
            journalDir: "/w/logs",
            service: { kind: "absent", why: "no health document" },
            latest: { alive: true, id: "q-1", lastWriteAt: NOW, startedAt: NOW },
          },
        })

        const status = queueLineStatus(snap, NOW)
        expect(status.word).toBe("RUNNING")
        expect(status.marker).toBe("▸")

        const text = await paint(snap)
        expect(text).toContain("▸ YRD QUEUE")
        expect(text).not.toContain("IDLE")
        expect(text).not.toContain("STUCK")
      })

      it("case 3 (absent service document, no run): queue line shows STOPPED without detail (25556)", async () => {
        const snap = snapshot({
          stopped: null,
          runner: {
            journalDir: "/w/logs",
            service: { kind: "absent", why: "no health document" },
          },
        })

        const status = queueLineStatus(snap, NOW)
        expect(status.word, "ruled (693b0a69): STOPPED with detail unless a beating service or a live run").toBe(
          "STOPPED",
        )
        expect(status.marker).toBe("▸")
        expect(status.color).toBe("$fg-error")
        expect(status.reason).toBeUndefined()

        const text = await paint(snap)
        expect(text).toContain("▸ YRD STOPPED")
      })

      it("case 4 (dead run): queue line shows STOPPED without detail (25556)", async () => {
        const snap = snapshot({
          stopped: null,
          runner: {
            journalDir: "/w/logs",
            service: { kind: "absent", why: "no health document" },
            latest: { alive: false, id: "q-1", lastWriteAt: NOW, startedAt: NOW },
          },
        })

        const status = queueLineStatus(snap, NOW)
        expect(status.word, "ruled (693b0a69): STOPPED with detail unless a beating service or a live run").toBe(
          "STOPPED",
        )
        expect(status.marker).toBe("▸")
        expect(status.color).toBe("$fg-error")
        expect(status.reason).toBeUndefined()

        const text = await paint(snap)
        expect(text).toContain("▸ YRD STOPPED")
      })

      it("case 5 (recorded stop reason): queue line shows STOPPED with recorded stop reason (25556)", async () => {
        const snap = snapshot({
          stopped: null,
          runner: {
            journalDir: "/w/logs",
            service: {
              kind: "stopped",
              graceful: true,
              cause: "operator-stop",
              why: "operator requested stop",
              stopReason: "maintenance in progress",
            },
          },
        })

        const status = queueLineStatus(snap, NOW)
        expect(status.word).toBe("STOPPED")
        expect(status.marker).toBe("▸")
        expect(status.color).toBe("$fg-error")
        expect(status.reason).toBe("maintenance in progress")

        const text = await paint(snap)
        expect(text).toContain("▸ YRD STOPPED")
        expect(text).toContain("maintenance in progress")
      })

      it("case 6 (stopped outside a graceful stop): queue line carries the service's sentence, never a bare STOPPED", async () => {
        const why =
          "stopped outside a graceful stop since 2026-09-24T00:00:00.000Z; hab ps yrd-queue has the supervisor's record"
        const snap = snapshot({
          stopped: null,
          runner: {
            journalDir: "/w/logs",
            service: { kind: "stopped", graceful: false, cause: "the writer does not answer", why },
          },
        })

        const status = queueLineStatus(snap, NOW)
        expect(status.word).toBe("STOPPED")
        expect(status.reason).toBe(why)
      })
    })
  })

  describe("acceptance criterion 2: CLI verbs use pause/resume only, no stop/start", () => {
    it("yrd queue pause pauses the queue; yrd queue resume resumes without alias warnings", async () => {
      const { repo } = await boundaryRepository({ exit: 0 })
      try {
        // Test yrd queue pause
        const pauseRun = captureIo(repo)
        const pauseExit = await runYrdProcess(
          [process.execPath, "yrd", "queue", "pause", "--reason", "db maintenance", "--notify", "@dev/8"],
          pauseRun.io,
        )
        expect(pauseExit).toBe(0)
        expect(pauseRun.stderr()).toBe("")

        // Test yrd queue resume
        const resumeRun = captureIo(repo)
        const resumeExit = await runYrdProcess(
          [process.execPath, "yrd", "queue", "resume", "--reason", "maintenance complete", "--notify", "@dev/8"],
          resumeRun.io,
        )
        expect(resumeExit).toBe(0)
        expect(resumeRun.stderr()).toBe("")
      } finally {
        removeTemporaryRoots()
      }
    })
  })

  describe("acceptance criterion 5: yrd merge --no-check <branch>", () => {
    it("merges with git machinery only, skips every check, says so in output and in journal row", async () => {
      // Setup repo with check that exits 1 (fails if executed)
      const { repo, checkLog } = await boundaryRepository({ exit: 1 })
      try {
        const branch = "task/task-no-check"
        const git = testGitIn(repo)
        await git(["checkout", "--quiet", "-b", branch])
        await git(["commit", "--quiet", "--allow-empty", "-m", "change requiring no-check"])
        await submit(git, "origin", { branch, target: { branch: "main", remote: "origin" }, submitter: "fixture" })

        // Run yrd merge --no-check
        const mergeResult = await runYrd(repo, "merge", "--no-check", branch, "--queue", "main")
        expect(mergeResult.exitCode, mergeResult.report).toBe(0)

        // Verify check was skipped
        expect(await checkAttempts(checkLog)).toBe(0)

        // Output mentions checks skipped / --no-check
        const output = `${mergeResult.stdout}\n${mergeResult.stderr}`
        expect(output).toMatch(/--no-check|checks skipped/i)

        // Journal row records noCheck: true and effectiveChecks: off
        const logMatch = mergeResult.stdout.match(/\(log\s+([^\s)]+)\)/)
        expect(logMatch).not.toBeNull()
        const logPath = logMatch?.[1]
        expect(logPath).toBeDefined()
        const logContent = await readFile(logPath!, "utf8")
        const records = logContent
          .trim()
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        const runRecord = records.find((r) => r.kind === "run")
        expect(runRecord).toBeDefined()
        expect(runRecord).toMatchObject({
          noCheck: true,
          effectiveChecks: expect.arrayContaining(["off"]),
        })
      } finally {
        removeTemporaryRoots()
      }
    })
  })
})
