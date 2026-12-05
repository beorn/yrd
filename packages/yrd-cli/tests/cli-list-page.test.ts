/**
 * @failure  The flag day (yrd 1f638504) replaced the one-shot list's page — a
 *           silvery table with STATE in the state's colour under the queue
 *           pills and the RUNNER box — with a bare line per row, and the
 *           operator asked for the old display back (2026-09-05, 24169). A
 *           page drawn by a second renderer would drift from the watch's; a
 *           page drawn for a pipe with colour codes would break `| grep`; a
 *           `--json` that changed shape would break every consumer.
 * @consumer the operator at the prompt · `yrd list | grep` · every `--json`
 *           reader (tent's trackerBridge among them)
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { stripAnsi } from "@silvery/ansi"
import {
  QUEUE_HEALTH_DOCUMENT,
  QUEUE_HEALTH_SCHEMA,
  appendChangeEvent,
  createEventStore,
  drop,
  openLog,
  readBranchHistory,
  readJournals,
  submit,
  withdraw,
} from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY, useFixtureService } from "./support/yrd-entry.ts"
import { workdirOf } from "../src/workdir.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import { fillStatusStore } from "./support/status-store.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>

/** One missing-Run entry, as this machine's journal read reports it. */
type MissingRunTrailer = Readonly<{
  branch: string
  head: string
  segment: string
  state: string
  expected: boolean
  reason: string
  selected: boolean
}>

/** What reading this machine's journal produced, beside the published rows (#28522). */
type ExecutionValue = Readonly<{
  dir: string
  runs: readonly Record<string, unknown>[]
  malformed: readonly Record<string, unknown>[]
  absent?: string
  fallbacks?: Record<string, unknown>
  coverage?: Readonly<{
    missingRunTrailers: readonly MissingRunTrailer[]
    malformed: readonly Record<string, unknown>[]
  }>
  unread?: number
  unreadReason?: string
}>

/** `yrd list --json` schemaVersion 2: the published projection beside this machine's reads. */
type ListDocument = Readonly<{
  schemaVersion: number
  source: string
  asOf: string
  published: Readonly<{
    changes: readonly Record<string, unknown>[]
    stopped: unknown
    pause: unknown
    overrides: readonly unknown[]
    runner: Record<string, unknown>
  }>
  execution: Readonly<{ local: true; value: ExecutionValue }> | Readonly<{ local: false; why: string }>
  localRunner: Readonly<{ local: true; value: Record<string, unknown> }> | Readonly<{ local: false; why: string }>
  observation: Record<string, unknown>
  scope?: string
}>

function parseDocument(text: string): ListDocument {
  return JSON.parse(text) as ListDocument
}

/** The journal read's own notes, from the one branch that carries them. */
function localExecution(document: ListDocument): ExecutionValue {
  if (document.execution.local !== true) throw new Error(`expected a local journal read: ${document.execution.why}`)
  return document.execution.value
}

/** The coverage verdict a local journal read always states. */
function journalCoverage(document: ListDocument): NonNullable<ExecutionValue["coverage"]> {
  const { coverage } = localExecution(document)
  if (coverage === undefined) throw new Error("expected the journal read to state its coverage")
  return coverage
}

/** The CLI as the shell runs it: argv in, exit code and both streams out; `color` and `columns` as the terminal would say them. */
async function yrd(cwd: string, io: Pick<YrdCliIO, "color" | "columns">, ...args: string[]): Promise<Ran> {
  let stdout = ""
  let stderr = ""
  const full: YrdCliIO = {
    localBranchProtections: null,
    ...io,
    cwd,
    stderr(text) {
      stderr += text
    },
    stdout(text) {
      stdout += text
    },
  }
  const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], full)
  return {
    exitCode,
    report: `yrd ${args.join(" ")} exited ${String(exitCode)}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
    stderr,
    stdout,
  }
}

/** A bare remote whose `main` declares the queue, a clone of it, and one change submitted from the clone. */
async function queueWithOneChange(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-list-page-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), "checks:\n  - verify:\n      run: test -f pass.txt\n")
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  await birthEventQueue(work)
  await git(["checkout", "--quiet", "-b", "task/one", "main"])
  writeFileSync(join(work, "pass.txt"), "pass\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "task/one does its work"])
  await git(["checkout", "--quiet", "main"])
  await submit(git, "origin", {
    branch: "task/one",
    submitter: "@dev/10",
    target: { branch: "main", remote: "origin" },
  })
  await fillStatusStore(work)
  mkdirSync(join(root, "queue"), { recursive: true })
  return work
}

/**
 * A queue with a change whose branch NAME coincides with the term `merged`
 * (the live specimen, `task/merged-ball-conditional-close`) but whose own
 * state stays `queued`, alongside a second change actually merged by one
 * event queue round. The defect this
 * pins is not a wrong count: it is one row that only LOOKS like an answer.
 */
async function queueWithMergedCoincidence(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-list-page-coincidence-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), "checks:\n  - verify:\n      run: test -f pass.txt\n")
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  await birthEventQueue(work)
  // The real merge: nothing in its own branch or subject says `merged`.
  await git(["checkout", "--quiet", "-b", "task/direct", "main"])
  writeFileSync(join(work, "direct.txt"), "direct\n")
  writeFileSync(join(work, "pass.txt"), "pass\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "task/direct lands directly"])
  await git(["checkout", "--quiet", "main"])
  await submit(git, "origin", {
    branch: "task/direct",
    submitter: "@dev/11",
    target: { branch: "main", remote: "origin" },
  })
  const round = await yrd(work, { color: false }, "queue", "run", "--json")
  expect(round.exitCode, round.report).toBe(0)
  await git(["fetch", "--quiet", "origin", "main"])
  // The coincidence: branch TEXT says `merged`, but the change is only queued.
  await git(["checkout", "--quiet", "-b", "task/merged-ball-conditional-close", "origin/main"])
  writeFileSync(join(work, "coincidence.txt"), "coincidence\n")
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "fix(yrd): condition merged bead closure on full acceptance"])
  await git(["checkout", "--quiet", "main"])
  await submit(git, "origin", {
    branch: "task/merged-ball-conditional-close",
    submitter: "@dev/10",
    target: { branch: "main", remote: "origin" },
  })
  await fillStatusStore(work)
  mkdirSync(join(root, "queue"), { recursive: true })
  return work
}

const ESC = "["

describe("`yrd list` prints the watch's page, once", () => {
  /**
   * @level l2 @consumer one-shot queue list @testonly none
   * Core omit tests miss a CLI caller that requests full detail. The first
   * list over a raw journal constructs command detail ONCE, to persist the
   * rebuilt projection (28908); every list after that — printed and JSON —
   * constructs none, because the artifact is already on disk.
   */
  it("lists an unlinked command-heavy journal with full scope while keeping summary rebuilds free of command detail", async () => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    await git(["config", "yrd.workdir", join(work, "..", "queue")])
    const workdir = await workdirOf(git, { cwd: work })
    const log = openLog(join(workdir, "logs"))
    const head = (await git(["rev-parse", "task/one"])).trim()
    log.write({ kind: "run", target: "main", base: (await git(["rev-parse", "main"])).trim() })
    for (let index = 0; index < 32; index++) {
      log.write({
        kind: "git",
        args: ["rev-parse", "HEAD"],
        cwd: work,
        exit: 0,
        evidence: join(workdir, "logs", `${String(index)}.stdout.bin.json`),
      })
    }
    log.write({ kind: "change", branch: "task/one", head, decision: "checked" })
    const parse = JSON.parse
    let commands = 0
    const spy = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
      const value = parse(text, reviver) as Record<string, unknown> | null
      if (value !== null && typeof value === "object" && value.kind === "git") {
        const args = value.args
        Object.defineProperty(value, "args", {
          get: () => {
            commands++
            return args
          },
        })
      }
      return value
    })
    try {
      const first = await yrd(work, { color: false }, "queue", "list", "--all")
      expect(first.exitCode, first.report).toBe(0)
      expect(first.stdout, first.report).toContain("task/one")
      // The rebuilding list persisted the projection beside the raw journal.
      expect(existsSync(join(workdir, "logs", `${log.id}.projection.json`))).toBe(true)
      // Even the one-time persisting rebuild writes summaries, not detail.
      expect(commands).toBe(0)
      commands = 0
      const second = await yrd(work, { color: false }, "queue", "list", "--all", "--json")
      expect(second.exitCode, second.report).toBe(0)
      expect(second.stdout, second.report).toContain("task/one")
      expect(commands).toBe(0)
      // Run the eager positive control last: priming its file cache first
      // would hide a CLI that mistakenly acquired eager detail too. It reads
      // the persisted projection now, so it proves real detail by content.
      const journals = readJournals(join(workdir, "logs"))
      expect(commands).toBeGreaterThan(0)
      const run = [...journals.runs.values()].flat().find((entry) => entry.branch === "task/one")
      expect(run?.commands).toHaveLength(32)
      expect(run?.commands[0]).toMatchObject({ args: ["rev-parse", "HEAD"], cwd: work, exit: 0 })
    } finally {
      spy.mockRestore()
    }
  })

  it("draws the pills, the column header, the row with its state glyph and word, and the count — plain for a pipe", async () => {
    const work = await queueWithOneChange()
    const plain = await yrd(work, { color: false }, "list")
    expect(plain.exitCode, plain.report).toBe(0)
    expect(plain.stdout, plain.report).not.toContain(ESC)
    // The native contract has nothing to say every round, so the page says nothing (24196); `--json` carries it.
    expect(plain.stdout, plain.report).not.toContain("Child observation is not configured")
    const lines = plain.stdout.split("\n")
    // The queue's name first, then the identity pills, then the queue line, then (past the journal
    // notice a machine that runs no queue prints, G5) the header the pane draws.
    expect(lines[0]).toMatch(/remote\.git#main$/u)
    expect(lines[1]).toContain("YRD")
    const header = lines.findIndex((line) => line.includes("CHANGES") && line.includes("QUEUE") && line.includes("RUN"))
    expect(header, plain.report).toBeGreaterThan(1)
    expect(lines[header], plain.report).toContain("QUEUE")
    expect(lines[header], plain.report).toContain("RUN")
    expect(lines.slice(2, header).join("\n")).toContain("no run journal was read")
    const row = lines.find((line) => line.includes("task/one") && !line.includes("RUNNER"))
    expect(row, plain.report).toBeDefined()
    expect(row).toContain("○ queued")
    expect(row).toContain("task/one")
    expect(row).toContain("does its work")
    expect(row).toContain("@dev/10")
    expect(plain.stdout).toContain("1 waiting")
    // The runner is a ROW between what waits and what is done, always there:
    // off the queue's own machine it says its status is not published rather
    // than guessing, and nothing invents one to avoid printing `?`.
    const runnerRow = lines.find((line) => line.includes("?") && line.includes("no runner status"))
    expect(runnerRow, plain.report).toBeDefined()
    expect(runnerRow, plain.report).toContain("?")
    expect(lines.indexOf(runnerRow!), plain.report).toBeGreaterThan(header)
    // Nothing the retired bare line printed and the page does not: no `[run]` suffix in the row.
    expect(row).not.toMatch(/\[q-/u)
  }, 20_000)

  it("colours the same page for a terminal: the state's colour on the STATUS cell, and not one other byte", async () => {
    const work = await queueWithOneChange()
    const plain = await yrd(work, { color: false, columns: 120 }, "list")
    const colored = await yrd(work, { color: true, columns: 120 }, "list")
    expect(colored.exitCode, colored.report).toBe(0)
    expect(colored.stdout).toContain(ESC)
    // One renderer: the coloured page is the plain page with colour on it.
    // (Line by line, trailing blanks aside: a colour reset after padding keeps one blank the plain line drops.)
    const trimmed = (text: string): string[] =>
      text.split("\n").map((line) =>
        line
          .trimEnd()
          .replace(/waiting \d+:\d+/u, "waiting XX:XX")
          .replace(/\d+:\d+ \/ —/u, "XX:XX / —"),
      )
    expect(trimmed(stripAnsi(colored.stdout))).toEqual(trimmed(plain.stdout))
    const row = colored.stdout.split("\n").find((line) => stripAnsi(line).includes("task/one"))
    expect(row, colored.report).toBeDefined()
    // The STATUS cell — glyph and word — is painted: an SGR sequence opens before `queued`.
    expect(row).toMatch(/\[[0-9;]*m[^]*○ queued/u)
  })

  it("lays the page out to the terminal's width, and to 120 columns for a pipe", async () => {
    const work = await queueWithOneChange()
    const narrow = await yrd(work, { color: false, columns: 80 }, "list")
    const wide = await yrd(work, { color: false, columns: 160 }, "list")
    const piped = await yrd(work, { color: false }, "list")
    const widest = (text: string): number => Math.max(...text.split("\n").map((line) => [...line].length))
    expect(widest(narrow.stdout)).toBeLessThanOrEqual(80)
    expect(widest(wide.stdout)).toBeLessThanOrEqual(160)
    expect(widest(piped.stdout)).toBeLessThanOrEqual(120)
    // The header keeps every column at every width.
    for (const ran of [narrow, wide, piped]) expect(ran.stdout, ran.report).toContain("CHANGES")
  })

  it("leaves `--json` exactly as it was: the same document with or without colour, and never a colour byte", async () => {
    const work = await queueWithOneChange()
    const plain = await yrd(work, { color: false }, "list", "--json")
    const colored = await yrd(work, { color: true, columns: 120 }, "list", "--json")
    expect(plain.exitCode, plain.report).toBe(0)
    expect(colored.stdout).toBe(plain.stdout)
    expect(plain.stdout).not.toContain(ESC)
    const document = parseDocument(plain.stdout)
    // The published projection, this machine's journal read and this machine's
    // runner read are separate keys; the document names its contract version.
    expect(Object.keys(document).sort()).toEqual([
      "asOf",
      "execution",
      "localRunner",
      "observation",
      "published",
      "remote",
      "schemaVersion",
      "scope",
      "source",
    ])
    expect(document.schemaVersion).toBe(2)
    expect(document.source).toBe("local")
    // `overrides` is always present (25296 C5): an empty array is "no merge check held off".
    expect(document.published.overrides).toEqual([])
    expect(document.published.runner).toEqual({
      state: "unpublished",
      signal: "absent",
      why: expect.any(String),
    })
    expect(document.localRunner).toMatchObject({
      local: true,
      value: { service: { kind: "absent", why: expect.any(String) } },
    })
    expect(document.observation).toMatchObject({ contract: "native", notices: [] })
    const [row] = document.published.changes
    expect(row).toMatchObject({ branch: "task/one", position: 1, state: "queued", submitter: "@dev/10" })
    // The bare-line era's row fields, all still there under their names.
    expect(Object.keys(row!)).toEqual(expect.arrayContaining(["branch", "head", "state", "since", "subject"]))
  })
})

/**
 * @failure A term that IS a state name was compared to branch, subject, run,
 *          result and reason but never to STATE — the field the payload itself
 *          emits. On the live queue `merged` returned exactly ONE row, matched
 *          on the branch `task/merged-ball-conditional-close`, while several
 *          hundred rows whose state field read merged were excluded, out of 247
 *          (a-state-name-filters-to-zero-rows-and-exit-zero).
 * @consumer a reader who saw `state: merged` in the JSON and typed `merged`
 */
describe("a state name means the state", () => {
  it("selects by STATE: `queued` finds the queued change rather than a coincidence", async () => {
    const cwd = await queueWithOneChange()
    const ran = await yrd(cwd, { color: false, columns: 120 }, "list", "--json", "queued")

    expect(ran.exitCode, ran.report).toBe(0)
    const document = parseDocument(ran.stdout)
    const changes = document.published.changes
    expect(changes, ran.report).toHaveLength(1)
    expect(changes[0]).toMatchObject({ branch: "task/one", state: "queued" })
  })

  /**
   * AC3: the coincidence pinned BESIDE the empty case, checking the exit code
   * and the message rather than only the row count — because the row count
   * alone is exactly what read as a plausible answer in production.
   */
  it("keeps the real merge beside its own coincidence, rather than stopping at the row that only looks like an answer", async () => {
    const cwd = await queueWithMergedCoincidence()
    const ran = await yrd(cwd, { color: false, columns: 120 }, "list", "--json", "merged")

    expect(ran.exitCode, ran.report).toBe(0)
    const document = parseDocument(ran.stdout)
    const changes = document.published.changes
    const byBranch = (branch: string): Record<string, unknown> | undefined =>
      changes.find((change) => change["branch"] === branch)
    // Both answer: the coincidence, matched on branch TEXT, and the real
    // merge, matched on its own STATE — neither shadows the other.
    expect(byBranch("task/merged-ball-conditional-close"), ran.report).toMatchObject({ state: "queued" })
    expect(byBranch("task/direct"), ran.report).toMatchObject({ state: "merged" })
    // The message, not only the count: both rows counted as matches, so the
    // numerator is 2 — the denominator is however many rows this fixture's
    // queue reading carries in total, which is not this test's concern.
    expect(document.scope, ran.report).toMatch(/^2 of \d+ change\(s\) match merged\b/u)
  })
})

/**
 * @failure `--status <state>` was removed from every `yrd list` renderer by the
 *          flag day (1f638504), which deleted `queue-list-json-filter.test.ts`
 *          — the regression test that pinned it — in the same commit, so
 *          nothing went red. What it dropped was RULED and merged:
 *          @yrd/core/21096-cli-ux/22301, closed 2026-07-28 at fe9ded50ed. Its
 *          specimen was the opposite of an empty answer — the flag was IGNORED
 *          under `--json` and the reader got all 669 retained runs, 14 MB,
 *          while the same command without `--json` showed one row.
 * @consumer anyone who scripted `yrd list --status`, and every reader of 22301
 *
 * These are that test's own assertions, read out of the deleted file rather
 * than remembered — the exit-0 empty-payload one included, which is the promise
 * that every command emits a parseable document even when the selection is
 * empty.
 */
describe("`--status` is a spelling of a filter term (@yrd/core/21096-cli-ux/22301)", () => {
  it("answers byte for byte what the positional term answers, on the command and on its alias", async () => {
    const work = await queueWithOneChange()
    const positional = await yrd(work, { color: false, columns: 120 }, "queue", "list", "queued")
    const flagged = await yrd(work, { color: false, columns: 120 }, "queue", "list", "--status", "queued")
    const aliased = await yrd(work, { color: false, columns: 120 }, "list", "--status", "queued")

    expect(positional.exitCode, positional.report).toBe(0)
    // One predicate, two spellings: not "both succeed", but the same document.
    const normalize = (text: string): string =>
      text.replace(/waiting \d+:\d+/gu, "waiting XX:XX").replace(/\d+:\d+ \/ —/gu, "XX:XX / —")
    expect(normalize(flagged.stdout), flagged.report).toBe(normalize(positional.stdout))
    expect(flagged.exitCode, flagged.report).toBe(positional.exitCode)
    expect(normalize(aliased.stdout), aliased.report).toBe(normalize(positional.stdout))
  })

  it("filters the JSON PAYLOAD, not only the rendered rows — the defect 22301 closed", async () => {
    const work = await queueWithOneChange()
    const unfiltered = await yrd(work, { color: false, columns: 120 }, "list", "--json")
    const filtered = await yrd(work, { color: false, columns: 120 }, "list", "--json", "--status", "queued")

    expect(filtered.exitCode, filtered.report).toBe(0)
    const branchesIn = (ran: Ran): readonly string[] =>
      parseDocument(ran.stdout).published.changes.map((change) => String(change["branch"]))
    // The unfiltered listing still carries the change (the original's first
    // assertion), and the filtered payload selects it by its state.
    expect(branchesIn(unfiltered), unfiltered.report).toContain("task/one")
    expect(branchesIn(filtered), filtered.report).toEqual(["task/one"])
  })

  it("gives a state with no rows the same valid empty document and exit 0 on both spellings", async () => {
    const work = await queueWithOneChange()
    const positional = await yrd(work, { color: false, columns: 120 }, "list", "--json", "merged")
    const flagged = await yrd(work, { color: false, columns: 120 }, "list", "--json", "--status", "merged")
    const documentOf = (ran: Ran): ListDocument => parseDocument(ran.stdout)

    // EXIT 0 BY DEFAULT is the owning bead's ruling (@chief, 2026-09-07): a
    // filter term matching zero rows is user input producing an empty result,
    // not an invariant violation, and the README taxonomy reserves 2 for stuck.
    // The opt-in `--require-match` returning 1 is pinned separately, below.
    expect(positional.exitCode, positional.report).toBe(0)
    expect(flagged.exitCode, flagged.report).toBe(positional.exitCode)
    // The promise `--json` keeps for every consumer: a parseable document, the
    // empty selection included. This is the assertion that reported the last
    // breakage of it, so it is made on BOTH spellings rather than one. `scope`
    // joins the shape here (AC1): a zero-row filter is exactly the case that
    // must say what it matched against, and JSON gets the same notice the page does.
    expect(Object.keys(documentOf(flagged)).sort()).toEqual([
      "asOf",
      "execution",
      "localRunner",
      "observation",
      "published",
      "remote",
      "schemaVersion",
      "scope",
      "source",
    ])
    expect(documentOf(flagged).published.changes, flagged.report).toEqual([])
    expect(documentOf(flagged).published.runner).toEqual({
      state: "unpublished",
      signal: "absent",
      why: expect.any(String),
    })
    expect(documentOf(flagged).localRunner).toMatchObject({
      local: true,
      value: { service: { kind: "absent", why: expect.any(String) } },
    })
    expect(documentOf(positional).published.changes, positional.report).toEqual([])
    // And 22301's own specimen, the other way round: a non-matching state must
    // never answer with the queue it did not select.
    const flaggedDocument = documentOf(flagged)
    const positionalDocument = documentOf(positional)
    expect(flaggedDocument.scope).toContain("0 of 1 change(s) match merged")
    expect({
      ...flaggedDocument,
      asOf: positionalDocument.asOf,
      scope: String(flaggedDocument.scope).replace(String(flaggedDocument.asOf), String(positionalDocument.asOf)),
    }).toEqual(positionalDocument)
    expect(stripAnsi(flagged.stderr), flagged.report).toBe(stripAnsi(positional.stderr))
  })
})

/**
 * @failure A queued row cannot distinguish a healthy service waiting its turn from no poller;
 *          the JSON document did not expose the runner at all, even after a filter hid every row.
 * @level l3
 * @consumer an agent checking whether a queue is actively polled before submitting more work
 */
describe("the JSON runner is independent of selected change rows (#24570)", () => {
  it("reports a beating idle poller with a waiting change, even when the filter selects zero rows", async () => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    await git(["config", "yrd.workdir", join(work, "..", "queue")])
    const workdir = await workdirOf(git, { cwd: work })
    mkdirSync(workdir, { recursive: true })
    const now = Date.now()
    writeFileSync(
      join(workdir, QUEUE_HEALTH_DOCUMENT),
      JSON.stringify({
        schema: QUEUE_HEALTH_SCHEMA,
        service: "yrd",
        state: "healthy",
        verdict: { kind: "running" },
        facts: {
          writtenAt: new Date(now).toISOString(),
          staleAfter: new Date(now + 5 * 60_000).toISOString(),
          runner: { pid: process.pid, startedAt: new Date(now).toISOString(), command: "yrd queue up" },
        },
      }),
    )

    const populated = await yrd(work, { color: false }, "list", "--json")
    const filtered = await yrd(work, { color: false }, "list", "--json", "__no_such_change__")
    expect(populated.exitCode, populated.report).toBe(0)
    expect(filtered.exitCode, filtered.report).toBe(0)
    const populatedDoc = parseDocument(populated.stdout)
    const filteredDoc = parseDocument(filtered.stdout)
    expect(populatedDoc.published.changes).toHaveLength(1)
    expect(filteredDoc.published.changes).toEqual([])
    expect(populatedDoc.published.runner).toEqual({
      state: "idle",
      signal: "absent",
      why: expect.any(String),
    })
    expect(populatedDoc.localRunner).toMatchObject({ local: true, value: { service: { kind: "beating" } } })
    expect(filteredDoc.published.runner).toEqual(populatedDoc.published.runner)
    expect(filteredDoc.localRunner).toEqual(populatedDoc.localRunner)
  })

  /** @failure An off-machine reader could see only its missing local journal, even while the queue published a fresh runner claim. */
  it("reads the published runner on populated and zero-row documents, then judges its age", async () => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    const tree = (await git(["mktree"], "")).trim()
    const at = new Date().toISOString()
    const body = `yrd runner claim\n\nRunner: host/42\nStarted: ${at}\nAt: ${at}\nBeat: 60000ms\nState: checking\nHolding: task/one@${"a".repeat(40)}\nSince: ${at}\n`
    const claim = (await git(["commit-tree", tree, "-m", body])).trim()
    await git(["push", "--quiet", "origin", `${claim}:refs/yrd/main/runner`])
    await fillStatusStore(work)

    const populated = await yrd(work, { color: false }, "list", "--json")
    const filtered = await yrd(work, { color: false }, "list", "--json", "__no_such_change__")
    expect(populated.exitCode, populated.report).toBe(0)
    expect(filtered.exitCode, filtered.report).toBe(0)
    const first = parseDocument(populated.stdout)
    const second = parseDocument(filtered.stdout)
    expect(first.published.runner).toMatchObject({
      state: "checking",
      signal: "fresh",
      claim: { Runner: "host/42", State: "checking" },
    })
    expect(second.published.runner).toEqual(first.published.runner)
    expect(second.published.runner.state).toBe("checking")
    expect(first.localRunner).toMatchObject({ local: true, value: { service: { kind: "absent" } } })
  })

  // 28522 Acceptance: absent journals plus a FRESH published runner must not render
  // a stopped line or an invented counter. The page may only say what the published
  // facts say — this machine read no journal at all.
  it("prints a fresh published runner's own word beside no journal, never stopped and never a false count", async () => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    const tree = (await git(["mktree"], "")).trim()
    const at = new Date().toISOString()
    const body = `yrd runner claim\n\nRunner: host/42\nStarted: ${at}\nAt: ${at}\nBeat: 60000ms\nState: checking\nHolding: task/one@${"a".repeat(40)}\nSince: ${at}\n`
    const claim = (await git(["commit-tree", tree, "-m", body])).trim()
    await git(["push", "--quiet", "origin", `${claim}:refs/yrd/main/runner`])
    await fillStatusStore(work)

    const page = await yrd(work, { color: false, columns: 120 }, "list")
    expect(page.exitCode, page.report).toBe(0)
    // The published claim's own state is what the RUNNER row says.
    expect(page.stdout, page.report).toContain("checking")
    // Nothing read this machine's journal, and the page says exactly that.
    expect(page.stdout, page.report).toContain("no run journal was read")
    // A stop word here would be invented: the runner published a fresh claim, so
    // no reading of an absent journal may turn it into `stopped` or `silent`.
    expect(page.stdout, page.report).not.toContain("stopped")
    expect(page.stdout, page.report).not.toContain("silent")
    expect(page.stdout, page.report).not.toContain("no runner status")
    // The published row keeps its own state and the real count; a journal that was
    // never read contributes no step, attempt or check number.
    expect(page.stdout, page.report).toContain("1 waiting")
    const row = page.stdout.split("\n").find((line) => line.includes("task/one") && !line.includes("RUNNER"))
    expect(row, page.report).toBeDefined()
    expect(row).toContain("queued")
    expect(row).not.toMatch(/\[q-/u)
    expect(row).not.toMatch(/\b\d+ checks?\b/u)
  })
})

/**
 * @failure A filter term matching zero rows exited 0 with no explanation:
 *          identical to a genuine typo, so a reader migrating off `--status
 *          queued` was never told the flag moved, and never told their term
 *          matched no state (a-state-name-filters-to-zero-rows-and-exit-zero,
 *          AC1). `--json` dropped the notice entirely — only the page carried
 *          it — so a scripted reader had strictly less to go on than a human
 *          at the prompt.
 * @consumer a reader who mistyped a state, or scripted `--json` wanting to
 *           tell "no matches" apart from "my request was wrong"
 */
describe("a filter matching nothing says so loudly, and stays exit 0 unless asked otherwise (AC1)", () => {
  it("names what it was checked against, on the page and in --json alike", async () => {
    const work = await queueWithOneChange()
    const human = await yrd(work, { color: false, columns: 120 }, "list", "merged")
    const json = await yrd(work, { color: false, columns: 120 }, "list", "--json", "merged")

    expect(human.exitCode, human.report).toBe(0)
    expect(json.exitCode, json.report).toBe(0)
    // Named, not just counted: the fields the term was checked against, so a
    // state name that matched nothing is told it WAS considered, not skipped.
    const expected = "0 of 1 change(s) match merged. Checked branch, subject, run, failure and state."
    expect(human.stdout, human.report).toContain(expected)
    const document = JSON.parse(json.stdout) as Record<string, unknown>
    expect(document["scope"], json.report).toContain(expected)
  })

  it("opts into exit 1 on that same zero with --require-match, never exit 2, and leaves a real match at exit 0", async () => {
    const work = await queueWithOneChange()
    const empty = await yrd(work, { color: false, columns: 120 }, "list", "--json", "merged", "--require-match")
    const matched = await yrd(work, { color: false, columns: 120 }, "list", "--json", "queued", "--require-match")

    expect(empty.exitCode, empty.report).toBe(1)
    // The README taxonomy reserves 2 for stuck; a filter matching nothing is
    // user input producing an empty result, never an invariant violation.
    expect(empty.exitCode, empty.report).not.toBe(2)
    expect(matched.exitCode, matched.report).toBe(0)
    // `--require-match` changes only the exit code, never the document.
    expect(JSON.parse(empty.stdout)).toMatchObject({ published: { changes: [] } })
  })

  // @failure Expected submissions and actual never-submitted drops were reported as missing journals, while
  // outside-filter malformed identities collapsed into an anonymous count; existing coverage only checked that count.
  // @consumer a CLI reader distinguishing expected no-Run cases from unresolved gaps in the selected queue
  it("keeps complete no-Run and malformed coverage across a filtered list", async () => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    await git(["checkout", "--quiet", "-b", "task/unrelated", "main"])
    writeFileSync(join(work, "unrelated.txt"), "unrelated\n")
    await git(["add", "."])
    await git(["commit", "--quiet", "-m", "task/unrelated does its work"])
    await git(["checkout", "--quiet", "main"])
    await submit(git, "origin", {
      branch: "task/unrelated",
      submitter: "@dev/11",
      target: { branch: "main", remote: "origin" },
    })
    await git(["config", "yrd.workdir", join(work, "..", "queue")])
    // A linked malformed journal outside the filter must retain its run/key/message and known change identity.
    const workdir = await workdirOf(git, { cwd: work })
    const malformedRun = openLog(join(workdir, "logs"))
    malformedRun.write({ kind: "run", target: "main" })
    malformedRun.finish()
    const malformedHistory = await readBranchHistory(
      createEventStore(work, "origin", git.selection),
      "main",
      "task/unrelated",
    )
    const malformedTip = malformedHistory.history?.state.tip
    const malformedHead = malformedHistory.history?.state.commit
    if (malformedTip === undefined || malformedHead === undefined) {
      throw new Error("unrelated fixture has no chain head")
    }
    appendFileSync(
      malformedRun.path,
      `${JSON.stringify({ kind: "change", at: new Date().toISOString(), run: malformedRun.id, branch: "task/unrelated", head: malformedHead, code: "gitlink-off-main", decision: "stuck" })}\n`,
      "utf8",
    )
    expect(readJournals(join(workdir, "logs"), { runIds: [malformedRun.id] }).malformed).toEqual([
      expect.objectContaining({ run: malformedRun.id, key: `task/unrelated@${malformedHead}` }),
    ])
    // A distinct unselected round makes unread a separate file population, not the malformed row count.
    const unselectedRun = openLog(join(workdir, "logs"))
    unselectedRun.write({ kind: "run", target: "main" })
    unselectedRun.finish()
    const malformedVerifying = await appendChangeEvent(
      createEventStore(work, "origin", git.selection),
      "main",
      "task/unrelated",
      malformedTip,
      { type: "verifying", at: new Date("2026-10-22T13:59:00.000Z"), commit: malformedHead },
    )
    await appendChangeEvent(
      createEventStore(work, "origin", git.selection),
      "main",
      "task/unrelated",
      malformedVerifying,
      {
        type: "checking",
        at: new Date("2026-10-22T14:00:00.000Z"),
        commit: malformedHead,
        run: malformedRun.id,
      },
    )

    await git(["checkout", "--quiet", "-b", "task/draft", "main"])
    writeFileSync(join(work, "draft.txt"), "private diagnostic\n")
    await git(["add", "draft.txt"])
    await git(["commit", "--quiet", "-m", "private diagnostic never lands"])
    await git(["push", "--quiet", "origin", "task/draft"])
    await git(["checkout", "--quiet", "main"])
    const store = createEventStore(work, "origin", git.selection)
    await drop(store, { queue: "main", branch: "task/draft", by: "@dev/2" })
    await fillStatusStore(work)

    const result = await yrd(work, { color: false }, "list", "--json", "--require-match", "task/one")
    expect(result.exitCode, result.report).toBe(0)
    const document = parseDocument(result.stdout)
    expect(document.published.changes.map((change) => change["branch"])).toEqual(["task/one"])
    const noRun = journalCoverage(document).missingRunTrailers
    expect(noRun).toHaveLength(2)
    expect(noRun).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          branch: "task/one",
          state: expect.stringMatching(/queued|verifying/),
          expected: true,
          reason: expect.stringMatching(/pending Run linkage/i),
          selected: true,
        }),
        expect.objectContaining({
          branch: "task/draft",
          state: "cancelled",
          expected: true,
          reason: expect.stringMatching(/dropped before execution/i),
          selected: false,
        }),
      ]),
    )
    expect(noRun.every((entry) => entry.head.length > 0 && entry.segment.length > 0)).toBe(true)
    expect(journalCoverage(document).malformed).toEqual([
      expect.objectContaining({
        run: malformedRun.id,
        key: `task/unrelated@${malformedHead}`,
        message: expect.any(String),
        branch: "task/unrelated",
        head: malformedHead,
        segment: expect.any(String),
        state: "checking",
        selected: false,
      }),
    ])
    expect(localExecution(document).absent ?? "").not.toContain("has no Run trailer")
    expect(localExecution(document).unread).toEqual(expect.any(Number))
    expect(localExecution(document).unreadReason).toMatch(/unselected.*round journal files/i)

    const empty = await yrd(work, { color: false }, "list", "--json", "--require-match", "no-such-change")
    expect(empty.exitCode, empty.report).toBe(1)
    const emptyDocument = parseDocument(empty.stdout)
    expect(emptyDocument.published.changes).toEqual([])
    expect(journalCoverage(emptyDocument).missingRunTrailers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branch: "task/one", selected: false }),
        expect.objectContaining({ branch: "task/draft", selected: false }),
      ]),
    )
    expect(journalCoverage(emptyDocument).malformed).toEqual(
      expect.arrayContaining([expect.objectContaining({ run: malformedRun.id, selected: false })]),
    )

    const unfiltered = await yrd(work, { color: false }, "list", "--json")
    expect(unfiltered.exitCode, unfiltered.report).toBe(0)
    const fullDocument = parseDocument(unfiltered.stdout)
    expect(journalCoverage(fullDocument).missingRunTrailers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ branch: "task/one", selected: true }),
        expect.objectContaining({ branch: "task/draft", selected: true }),
      ]),
    )
    expect(journalCoverage(fullDocument).malformed).toEqual(
      expect.arrayContaining([expect.objectContaining({ run: malformedRun.id, selected: true })]),
    )

    // 30167: retiring a newer local tip appends another dropped event to the same cancelled history.
    // The real writer keeps the original Commit and advanced Tip; this custody step is not execution.
    await git(["checkout", "--quiet", "task/draft"])
    writeFileSync(join(work, "advanced.txt"), "newer private diagnostic\n")
    await git(["add", "advanced.txt"])
    await git(["commit", "--quiet", "-m", "advance the cancelled private diagnostic"])
    const advancedTip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    const targetTip = (await git(["rev-parse", "HEAD"])).trim()
    await drop(store, {
      queue: "main",
      branch: "task/draft",
      by: "@dev/2",
      note: "superseded private diagnostic",
      local: { tip: advancedTip, advanced: { uniqueCommits: 2, target: { ref: "refs/heads/main", tip: targetTip } } },
    })
    const retired = await readBranchHistory(store, "main", "task/draft")
    expect(retired.history?.events.map((event) => event.type)).toEqual(["opened", "cancelled", "cancelled"])
    // The earlier list populated a local view; refresh after the writer appends the custody event.
    const repeated = await yrd(work, { color: false }, "list", "--json", "--fresh", "--require-match", "task/draft")
    expect(repeated.exitCode, repeated.report).toBe(0)
    const repeatedDocument = parseDocument(repeated.stdout)
    expect(journalCoverage(repeatedDocument).missingRunTrailers).toContainEqual(
      expect.objectContaining({
        branch: "task/draft",
        state: "cancelled",
        expected: true,
        reason: expect.stringMatching(/dropped before execution/i),
        selected: true,
      }),
    )
    expect(localExecution(repeatedDocument).absent ?? "").not.toContain("task/draft@")
  })

  // @failure A prior execution event with no Run link was printed as the same short generic warning as an expected
  // pending opening; the existing CLI test only checks JSON selection and cannot catch terminal clipping.
  // @consumer a human deciding if an executed change lacks journal detail and which store Yrd inspected
  it.each([80, 120])("prints the complete unresolved journal cause at %s columns", async (columns) => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    await git(["config", "yrd.workdir", join(work, "..", "queue")])
    const store = createEventStore(work, "origin", git.selection)
    const history = await readBranchHistory(store, "main", "task/one")
    const tip = history.history?.state.tip
    if (tip === undefined) throw new Error("submitted fixture has no event-chain tip")
    const head = history.history?.state.commit
    const segment = history.history?.events[0]?.id
    if (head === undefined || segment === undefined) throw new Error("submitted fixture has no opening identity")
    // A recorded checking phase rules out an expected pre-execution segment.
    // Keep terminal events inside the default 24-hour read horizon as this test ages.
    const verifying = await appendChangeEvent(store, "main", "task/one", tip, {
      type: "verifying",
      at: new Date(),
      commit: head,
    })
    const checking = await appendChangeEvent(store, "main", "task/one", verifying, {
      type: "checking",
      at: new Date(),
      commit: head,
    })
    if (columns === 120) {
      await appendChangeEvent(store, "main", "task/one", checking, {
        type: "cancelled",
        at: new Date(),
        commit: head,
        reason: "dropped",
      })
    }
    await fillStatusStore(work)
    const json = await yrd(work, { color: false, columns }, "list", "--json", "task/one")
    expect(json.exitCode, json.report).toBe(0)
    const unresolvedDocument = parseDocument(json.stdout)
    expect(journalCoverage(unresolvedDocument).missingRunTrailers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          branch: "task/one",
          head,
          segment,
          state: columns === 120 ? "cancelled" : "checking",
          expected: false,
          reason: expect.stringMatching(/unresolved/i),
          selected: true,
        }),
      ]),
    )
    const human = await yrd(work, { color: false, columns }, "list", "task/one")
    expect(human.exitCode, human.report).toBe(0)
    const page = human.stdout.replace(/\s+/gu, " ")
    expect(page).toContain(`task/one@${head}`)
    expect(page).toContain(`segment ${segment}`)
    expect(page).toContain("has no Run trailer")
    expect(page).toContain("unlinked journal files were not searched")
    expect(page).toContain("/logs")
  })

  // @failure 34258: old pre-check failures have no durable Run link. Name that
  // missing fact without inventing a run or excusing journal incompleteness.
  it("names a pre-fix failed row without inventing a Run", async () => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    await git(["config", "yrd.workdir", join(work, "..", "queue")])
    const store = createEventStore(work, "origin", git.selection)
    const history = await readBranchHistory(store, "main", "task/one")
    const tip = history.history?.state.tip
    if (tip === undefined) throw new Error("submitted fixture has no event-chain tip")
    await appendChangeEvent(store, "main", "task/one", tip, {
      type: "failed",
      at: new Date(),
      reason: "gitlink-compose-refused: component merge conflicts; no commit was written",
    })
    await fillStatusStore(work)
    const listed = await yrd(work, { color: false }, "list", "--json", "task/one")
    expect(listed.exitCode, listed.report).toBe(0)
    const document = parseDocument(listed.stdout)
    expect(journalCoverage(document).missingRunTrailers).toContainEqual(
      expect.objectContaining({
        branch: "task/one",
        state: "failed",
        expected: false,
        reason: "run not recorded (pre-fix row)",
        selected: true,
      }),
    )
    expect(localExecution(document).absent).toContain("has no Run trailer")
    const human = await yrd(work, { color: false }, "list", "task/one")
    expect(human.exitCode, human.report).toBe(0)
    expect(stripAnsi(human.stdout).replace(/\s+/gu, " ")).toContain("run not recorded (pre-fix row)")
  })

  // @failure 33323: `yrd withdraw` ends a change that never ran with reason "withdrawn", and the Run-absence check
  // accepted only "dropped", so one withdrawn segment made every `yrd list` report journal incompleteness.
  // @consumer anyone reading `yrd list` to learn whether the recorded journal history is complete
  it("a change withdrawn before it ran is an expected Run absence, like a dropped one", async () => {
    const work = await queueWithOneChange()
    const git = gitIn(work)
    await git(["config", "yrd.workdir", join(work, "..", "queue")])
    // The real writer, so the segment has the live shape: opened, then cancelled "withdrawn" at the submitted head.
    await withdraw(git, "origin", { branch: "task/one", target: { remote: "origin", branch: "main" }, by: "@dev/2" })
    await fillStatusStore(work)
    const history = await readBranchHistory(createEventStore(work, "origin", git.selection), "main", "task/one")
    expect(history.history?.events.map((event) => event.type)).toEqual(["opened", "cancelled"])
    const listed = await yrd(work, { color: false }, "list", "--json")
    expect(listed.exitCode, listed.report).toBe(0)
    const document = parseDocument(listed.stdout)
    expect(journalCoverage(document).missingRunTrailers).toContainEqual(
      expect.objectContaining({
        branch: "task/one",
        state: "cancelled",
        expected: true,
        reason: expect.stringMatching(/withdrawn before execution/i),
      }),
    )
    expect(localExecution(document).absent ?? "").not.toContain("has no Run trailer")
  })
})
