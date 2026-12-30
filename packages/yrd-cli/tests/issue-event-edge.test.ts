/**
 * @failure  A note whose program was killed halfway never reaches its issue, or reaches it twice; an outage of the
 *           provider costs a start per open note; a note refused for good is asked again at every start (#47720).
 * @level    l2 (real child processes, locks and log files; a shell line stands in for `yrd issues event`)
 * @consumer the timeline of the issue a change names
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tryAcquireFlock } from "@bearly/flock"
import { safeRemoveSync } from "removely"
import { afterEach, expect, it } from "vitest"
import { issueEventEvidencePath, launchIssueEvent, resumeIssueEvents } from "../src/issue-event-edge.ts"

const LANDS = `echo '{"declaration":{},"verb":"event","result":{}}'`
const FAILS = "exit 1"
const REFUSED = `echo '{"status":"refused","retryable":false}'; exit 1`

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

function queue() {
  const workdir = mkdtempSync(join(tmpdir(), "yrd-notes-"))
  roots.push(workdir)
  const calls = join(workdir, "calls")
  const reports: string[] = []
  writeFileSync(calls, "")
  const writer = (script: string) => ({
    workdir,
    env: { PATH: process.env.PATH, GIT_AUTHOR_NAME: "supervisor", GIT_AUTHOR_EMAIL: "supervisor@queue.invalid" },
    self: ["sh", "-c", `echo "$GIT_AUTHOR_NAME $*" >> ${JSON.stringify(calls)}; ${script}`, "yrd"],
  })
  const lines = (): string[] => readFileSync(calls, "utf8").trim().split("\n")
  return {
    reports,
    lines,
    started: () => lines().map((line) => /--id (\S+)/u.exec(line)?.[1]),
    file: (opId: string, extension: "log" | "lock") => issueEventEvidencePath({ workdir, opId }, extension),
    launch: async (opId: string, script: string, issue = `issue-${opId}`): Promise<void> => {
      const words = { issue, source: "repo@head", text: `task/${opId} submitted`, actor: "yrd" }
      const note = { kind: "submitted" as const, ...words, opId, projectRoot: workdir, cwd: workdir }
      const launch = launchIssueEvent({ ...note, ...writer(script) })
      if (!launch.launched) throw new Error(launch.why)
      await launch.exited
      const ended = Date.now()
      while (Date.now() === ended) await Bun.sleep(1)
    },
    restart: (script: string) => {
      const report = (line: string, refused = false): void => {
        reports.push(refused ? `REFUSED ${line}` : line)
      }
      return resumeIssueEvents({ ...writer(script), report })
    },
  }
}

it("writes a note whose program was killed at the next start, in the same words and name, and never again", async () => {
  const notes = queue()
  await notes.launch("killed", "kill -9 $$", "@i/48434-the-old-title")
  await notes.restart(LANDS)
  await notes.restart(LANDS)
  const [first, second, ...more] = notes.lines()
  expect(first).toMatch(/^yrd issues event #48434 submitted repo@head task\/killed submitted --id killed /u)
  expect(second).toBe(first)
  expect(more).toEqual([])
  expect(notes.reports).toEqual([])
})

it("gives up at once on a note the provider refused for good, and says so once", async () => {
  const notes = queue()
  await notes.launch("refused", REFUSED)
  await notes.restart(LANDS)
  await notes.restart(LANDS)
  expect(notes.started()).toEqual(["refused"])
  expect(notes.reports).toEqual([
    `REFUSED the submitted note for issue-refused was refused for good and is given up on: ${notes.file("refused", "log")}`,
  ])
})

it("ends a pass at the first note that fails, takes the least tried first, and gives up after three starts", async () => {
  const notes = queue()
  await notes.launch("older", FAILS)
  await notes.launch("newer", FAILS)
  for (let start = 0; start < 4; start += 1) await notes.restart(FAILS)
  expect(notes.started()).toEqual(["older", "newer", "older", "newer", "older", "newer"])
  expect(notes.reports.map((line) => /failed again, so 2 wait|failed 3 times/u.exec(line)?.[0])).toEqual([
    "failed again, so 2 wait",
    "failed again, so 2 wait",
    "failed 3 times",
    "failed 3 times",
  ])
})

it("names a damaged log, leaves one of the old form and one still being written, and starts the rest", async () => {
  const notes = queue()
  for (const opId of ["damaged", "writing", "open"]) await notes.launch(opId, FAILS)
  const damaged = notes.file("damaged", "log")
  writeFileSync(damaged, readFileSync(damaged, "utf8").trimEnd().slice(0, -4))
  writeFileSync(notes.file("old", "log"), "# yrd issues event merged issue-old old launched 2026-12-01T00:00:00.000Z\n")
  const writer = tryAcquireFlock(notes.file("writing", "lock"))
  if (writer === null) throw new Error("fixture lock was already held")
  using _writer = writer
  await notes.restart(LANDS)
  expect(notes.started()).toEqual(["damaged", "writing", "open", "open"])
  expect(notes.reports).toEqual([expect.stringContaining(`the issue note ${damaged} is unreadable`)])
})
