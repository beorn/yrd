/**
 * @failure 29679 defects 1 and 2, from the 2026-10-16 Yrd garage logs:
 *   (1) a KEPT environment was described with an "Error: " prefix —
 *       `kept: Error: fresh: opened 2026-10-16T01:47:12.458Z` (round1-merge.log:112). The sweep uses
 *       `throw new Error(<keep reason>)` as control flow, and its catch stringified the Error, so a benign
 *       keep read as a failure. The reason text itself is unchanged; only the stringification is.
 *   (2) a close request that already STOOD was reported as `file-failed`
 *       (hand-start-1827.log:38) — nothing failed and nothing was written, the request simply already
 *       stood. It is a no-op that must name the standing request, never a failure.
 *   (5) every round reprinted every unchanged keep: ~50 folders every 2 minutes is writer volume, not
 *       signal (log-retention ruling, 2026-10-16, "Not archival"). A kept folder is written once per CHANGE
 *       of reason, and the map that remembers the last row per path is PERSISTED in the sweep's own state
 *       file, so a restart or a landing that advances the vendor/yrd pin does not reprint the registry
 *       either (@chief accepted that carrier, 2026-10-16).
 * @level   l2 (a real bare remote, real retained worktrees, real close-request files, a real open record)
 * @consumer the queue round's post-judgment environment cleanup
 * @reach   fs-walk <fixture-only: the registry, environment and close-request trees this fixture makes under the OS temp root>
 * @testonly none — the child-observation and census seams are module mocks (a namespace binding of an installed
 *           ESM package cannot be replaced by a spy in standalone CI); no production symbol exists for this test.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import * as removely from "removely"
import type { QueueConfig } from "@yrd/queue-core"
import { remoteUrl } from "@yrd/queue-core"
import { createLocalGitWorktreeStore, IgnoredPayloadError } from "git-super/worktree"
import { createEnvironmentCleanup } from "../src/env-cleanup.ts"
import { closeEnvironment, DirtyEnvironmentError, IncompleteCensusError } from "../src/env-commands.ts"
import { closeRequestFile, listCloseRequests, stageCloseRequest, writeCloseRequest } from "../src/env-close-requests.ts"
import { writeEnvOpenRecord } from "../src/env-open-record.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

// A spy cannot replace a binding of an installed ESM package's namespace in standalone CI, so the census seam
// is a module mock: complete and empty, so a row reaches its keep checks rather than the census ladder.
vi.mock("removely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("removely")>()
  return {
    ...actual,
    inspectProcessCwds: vi.fn(async () => ({ mechanism: "proc", complete: true, rows: [], unreadable: [] })),
    inspectProcessCensus: vi.fn(actual.inspectProcessCensus),
  }
})

// The close SUCCEEDS when it is reached: the subject here is what a round REPORTS, not the removal itself.
vi.mock("../src/env-commands.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/env-commands.ts")>()
  return {
    ...actual,
    closeEnvironment: vi.fn(async (path: string, _options: unknown, callIo: { stdout: (text: string) => void }) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    }),
  }
})

/** The ending reader is stubbed: this arm is about the wording of a filing, not about reading an event chain. */
const { readBranchHistory } = vi.hoisted(() => ({ readBranchHistory: vi.fn() }))
vi.mock("@yrd/queue-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@yrd/queue-core")>()
  return { ...actual, readBranchHistory }
})

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

/** Rows the sweep wrote to its journal: `scope: environment-cleanup` only. */
function cleanupRows(root: string, depth = 0): readonly Record<string, unknown>[] {
  if (depth > 12) return []
  const rows: Record<string, unknown>[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) rows.push(...cleanupRows(path, depth + 1))
    else if (entry.name.endsWith(".jsonl")) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.startsWith("{")) continue
        const row = JSON.parse(line) as Record<string, unknown>
        if (row.scope === "environment-cleanup") rows.push(row)
      }
    }
  }
  return rows
}

/**
 * A real bare remote, a clone of it, and one environment cut under the registry root the sweep reads —
 * `.bays/<name>` on branch `task/<name>`, which is the one shape `fileTerminalCloseRequests` accepts as
 * "opened for that branch". Its opening record is `lifetime: job` at `at`, so the row is fresh in the
 * general sweep and unlocked for the terminal filer.
 */
async function world(at: string): Promise<
  Readonly<{
    branch: string
    env: string
    git: ReturnType<typeof gitIn>
    head: string
    remote: string
    repo: string
    workdir: string
  }>
> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-cleanup-wording-")))
  roots.push(root)
  const seed = gitIn(root)
  const bare = join(root, "remote.git")
  const repo = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", bare])
  await seed(["clone", "--quiet", bare, repo])
  const git = gitIn(repo)
  await git(["config", "user.email", "cleanup@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(repo, "root.txt"), "root\n")
  await git(["add", "root.txt"])
  await git(["commit", "--quiet", "-m", "root"])
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "--auto"])

  const branch = "task/env-fresh"
  const env = join(repo, ".bays", "env-fresh")
  mkdirSync(join(repo, ".bays"), { recursive: true })
  await git(["worktree", "add", "--quiet", "-b", branch, env, "HEAD"])
  const head = (await git(["-C", env, "rev-parse", "HEAD"])).trim()
  const envGitDir = (await git(["-C", env, "rev-parse", "--absolute-git-dir"])).trim()
  writeEnvOpenRecord(envGitDir, { version: 1, lifetime: "job", at })

  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  return { branch, env, git, head, remote: await remoteUrl(git, "origin"), repo, workdir }
}

function configFor(head: string): QueueConfig {
  return {
    target: { remote: "origin", branch: "main" },
    checks: [],
    notify: [],
    health: { stallAfterMs: 0, declared: false },
    blob: head,
  }
}

/**
 * One more environment under `.bays/`, opened `at`. An opening record older than the grace window makes
 * the row eligible for the sweep, so a charged row can be closed and the registry can shrink.
 */
async function addEnvironment(w: Awaited<ReturnType<typeof world>>, name: string, at: string): Promise<string> {
  const env = join(w.repo, ".bays", name)
  await w.git(["worktree", "add", "--quiet", "-b", `task/${name}`, env, "HEAD"])
  const envGitDir = (await w.git(["-C", env, "rev-parse", "--absolute-git-dir"])).trim()
  writeEnvOpenRecord(envGitDir, { version: 1, lifetime: "job", at })
  return env
}

/** A census that cannot rule out a holder: the WHOLE registry is refused with this one reason. */
function refusalCensus(): Awaited<ReturnType<typeof removely.inspectProcessCwds>> {
  return {
    mechanism: "proc",
    complete: false,
    rows: [],
    unreadable: [
      {
        pid: 999999,
        uid: process.getuid?.(),
        comm: "fixture-ghost",
        denied: ["process"],
        issues: [{ source: "process", resource: "cwd", reason: "denied", code: "EACCES" }],
      },
    ],
  }
}

async function runRound(
  w: Awaited<ReturnType<typeof world>>,
  cleanup: ReturnType<typeof createEnvironmentCleanup>,
  run: string,
  merged: readonly string[],
  derivable?: QueueConfig["derivable"],
): Promise<readonly Record<string, unknown>[]> {
  readBranchHistory.mockResolvedValue({
    ref: `refs/yrd/changes/${w.branch}`,
    history: { state: { status: "merged", commit: w.head, tip: "b".repeat(40) }, events: [] },
  })
  await cleanup({
    repo: w.repo,
    git: w.git,
    config: derivable === undefined ? configFor(w.head) : { ...configFor(w.head), derivable },
    workdir: w.workdir,
    io: { cwd: w.repo, localBranchProtections: null, stdout: () => {}, stderr: () => {} },
    selection: w.git.selection,
    outcome: { run, log: join(w.workdir, "journal.jsonl"), merged, target: w.head } as never,
  })
  // Rounds share one journal, so only the rows THIS round wrote are its own.
  return cleanupRows(w.workdir).filter((row) => row.run === run)
}

/** @failure Both automatic close routes could remove a merged worktree with ignored notes; and (hh#45965) with
 * the round's derivable: naming them, both routes still kept every installed worktree.
 * @level l2 @consumer Yrd standing close requests and sweeps @testonly none */
it.each([
  { route: "request", ignored: true, derivable: false },
  { route: "request", ignored: false, derivable: false },
  { route: "sweep", ignored: true, derivable: false },
  { route: "sweep", ignored: false, derivable: false },
  { route: "request", ignored: true, derivable: true },
  { route: "sweep", ignored: true, derivable: true },
])(
  "checks ignored payload on the $route path (ignored=$ignored, derivable=$derivable)",
  async ({ route, ignored, derivable }) => {
    const w = await world(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString())
    const real = await vi.importActual<typeof import("../src/env-commands.ts")>("../src/env-commands.ts")
    const realCensus = await vi.importActual<typeof import("removely")>("removely")
    const projected = await realCensus.inspectProcessCensus({
      scope: "same-uid",
      sources: ["cwd", "fd"],
      deadlineMs: 2000,
    })
    const census = vi.mocked(removely.inspectProcessCensus)
    census.mockResolvedValue({
      ...projected,
      rows: [],
      coverage: { ...projected.coverage, complete: true, unreadable: [] },
    })
    const closer = vi.mocked(closeEnvironment)
    closer.mockImplementation(real.closeEnvironment)
    try {
      const relative = "generated/nested/notes.txt"
      const note = join(w.env, relative)
      if (ignored) {
        writeFileSync(join(w.repo, ".git", "info", "exclude"), "/generated/\n")
        mkdirSync(join(w.env, "generated", "nested"), { recursive: true })
        writeFileSync(note, "authored bytes\n")
      }
      if (route === "request") {
        const uid = process.getuid?.()
        if (uid === undefined) throw new Error("the close request requires a Unix uid")
        writeCloseRequest(w.workdir, {
          name: "env-fresh",
          path: w.env,
          requester: "@dev/4",
          uid,
          at: new Date().toISOString(),
          intent: "close",
          predicate: "direct-admission",
          options: { noRehome: true },
          head: w.head,
        })
      }
      const rows = await runRound(
        w,
        createEnvironmentCleanup(),
        `ignored-${route}`,
        [],
        derivable ? { dirs: ["generated"] } : undefined,
      )
      const kept = ignored && !derivable
      const result = rows.find((row) => row.path === w.env && row.result === (kept ? "kept" : "closed"))
      expect(result, JSON.stringify(rows)).toBeDefined()
      // The queue's own try leaves the folder alone from here on; a request somebody made does not.
      expect(rows.find((row) => "resting" in row)?.resting).toEqual({
        "ignored files": kept && route === "sweep" ? 1 : 0,
        "unsaved changes": 0,
      })
      if (kept) {
        expect(result?.why).toContain(`ignored payload at ${JSON.stringify(relative)}`)
        expect(readFileSync(note, "utf8")).toBe("authored bytes\n")
        expect(await w.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${w.env}\n`)
        if (route === "sweep") {
          const asked = closer.mock.calls.length
          await runRound(w, createEnvironmentCleanup(), "ignored-again", [])
          expect(closer.mock.calls.length, "the next start's sweep leaves it alone").toBe(asked)
        }
      } else {
        expect(existsSync(w.env)).toBe(false)
      }
    } finally {
      closer.mockImplementation(async (path, _options, io) => {
        io.stdout(JSON.stringify({ closed: path }))
        return 0
      })
      census.mockImplementation(realCensus.inspectProcessCensus)
    }
  },
)

it("writes a refused registry once across fresh processes, with the environments still protected", async () => {
  const at = new Date().toISOString()
  const w = await world(at)
  // A census that cannot rule out a holder refuses coverage for the WHOLE registry: every registered
  // environment is preserved with that one reason BEFORE the batch runs (the census catch in
  // env-cleanup.ts). That is the shape the live service hits on a busy host — ~50 folders, every round.
  const census = vi.mocked(removely.inspectProcessCwds)
  try {
    census.mockResolvedValue({
      mechanism: "proc",
      complete: false,
      rows: [],
      unreadable: [
        {
          pid: 999999,
          uid: process.getuid?.(),
          comm: "fixture-ghost",
          denied: ["process"],
          issues: [{ source: "process", resource: "cwd", reason: "denied", code: "EACCES" }],
        },
      ],
    })
    const first = await runRound(w, createEnvironmentCleanup(), "refused-1", [])
    const kept = first.filter((row) => row.result === "kept" && row.path === w.env)
    expect(kept, JSON.stringify(first)).toHaveLength(1)
    // The refusal's contract, not one sentence for it: 37675 splits the message by whether the caller looks
    // sandboxed, and this census (1 of 1 unreadable) now takes the sandboxed branch. Both branches name the pid
    // they could not clear and both say a holder cannot be ruled out.
    expect(String(kept[0]?.why), "the refusal names the pid it could not read").toContain("pid 999999")
    expect(String(kept[0]?.why), "and says a holder cannot be ruled out").toContain(
      "a holder among them cannot be ruled out",
    )
    expect(existsSync(w.env), "the environment is protected, never removed on a refusal").toBe(true)

    // A FRESH process meets the same refusal for the same folder with the same reason. The row is written
    // once per change of reason ACROSS processes (#29679 row 5): no second row, and the round still counts
    // the coverage it walked. Nothing is persisted on the refusal path today, so this reprints.
    const restarted = await runRound(w, createEnvironmentCleanup(), "refused-2", [])
    expect(
      restarted.filter((row) => row.result === "kept" && row.path === w.env),
      JSON.stringify(restarted),
    ).toEqual([])
    expect(restarted.find((row) => row.run === "refused-2" && "kept" in row)?.kept).toBe(1)
  } finally {
    census.mockResolvedValue({ mechanism: "proc", complete: true, rows: [], unreadable: [] })
  }
})

it("names a kept environment's keep reason without an Error: prefix", async () => {
  const at = new Date().toISOString()
  const w = await world(at)
  const rows = await runRound(w, createEnvironmentCleanup(), "cleanup-kept-wording", [])

  const kept = rows.find((row) => row.result === "kept" && row.path === w.env)
  expect(kept, JSON.stringify(rows)).toBeDefined()
  // The reason TEXT is unchanged — `automaticKeep` returned exactly this for an environment inside its grace.
  expect(String(kept?.why)).toBe(`fresh: opened ${at}`)
  expect(String(kept?.why), "a keep is not a failure, so it carries no Error: prefix").not.toContain("Error: ")
  expect(existsSync(w.env), "the environment is kept, untouched").toBe(true)
})

// Step 3 of #33599: a round walks the process table ONCE and the receipt says how much of the round
// that walk cost. The mocked census is made slow on purpose: an instant one would report 0ms and the
// split assertion would pass on any implementation that recorded a constant.
it("walks the process table once per round and reports the census as a split of the round's own time", async () => {
  const at = new Date().toISOString()
  const w = await world(at)
  const census = vi.mocked(removely.inspectProcessCwds)
  const before = census.mock.calls.length
  census.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30))
    return { mechanism: "proc", complete: true, rows: [], unreadable: [] }
  })

  const rows = await runRound(w, createEnvironmentCleanup(), "census-split", [])

  expect(census.mock.calls.length - before, "a round walks the process table exactly once").toBe(1)
  const footer = rows.find((row) => row.census !== undefined)
  expect(footer, JSON.stringify(rows)).toBeDefined()
  const receipt = footer?.census as {
    mechanism: string
    rows: number
    calls: number
    elapsed_ms: number
    reader: { pid: number; uid: number }
    observed_at: string
    first_walk_ms: number
    decision_ages_ms: number[]
  }
  // 34329: the round's receipt says WHICH process read the census and WHEN, so a disagreement
  // with a seat's own walk is comparable instead of merged (cause still unknown).
  expect(receipt.reader.pid, "the round names the process that read the census").toBe(process.pid)
  expect(receipt.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  expect(typeof receipt.elapsed_ms, "the receipt carries the census duration, not only its facts").toBe("number")
  expect(receipt.elapsed_ms, "the split measures the walk that was made slow, not a constant").toBeGreaterThanOrEqual(
    25,
  )
  // `calls` says how many walks the round actually made, because `elapsed_ms` is their TOTAL: a round that
  // removes nothing walks once, and the number agrees with the walks this process really made. A round that
  // removes N environments adds N pre-removal walks (the next test), so the total STRADDLES the sweep
  // clock: no-removal rounds time entirely before `ms`, and a round with closes times walks 2..N+1 inside
  // `ms`. This assertion covers the first case; the next test covers the second.
  expect(receipt.calls, "the receipt counts the walks it timed").toBe(1)
  expect(receipt.calls, "the count matches the walks the process table actually saw").toBe(
    census.mock.calls.length - before,
  )
  expect(receipt.first_walk_ms, "one walk, so walk 1 IS the total").toBe(receipt.elapsed_ms)
  expect(receipt.decision_ages_ms, "nothing was removed, so no close decision rested on a stale snapshot").toEqual([])
  // The census is a phase BEFORE the sweep clock starts (`startedAt`), so `ms` does not contain it:
  // the split is census-phase plus sweep-phase, and neither is a share of the other.
  expect(typeof footer?.ms, "the sweep phase keeps its own number beside the census phase").toBe("number")
})

// Step 3 of #33599, second half: the round re-censuses immediately before it removes a row, so a round
// that removes N environments makes N+1 walks. The receipt counts them and records how old the round's
// snapshot was at each close decision. @cto declined replacing the per-request walks with the round
// snapshot (40ms each is not worth a wider window on a seat-requested close): this MEASURES the window
// the round carries instead of reusing it, and changes no round behaviour.
it("re-censuses before a removal and records each close decision's snapshot age", async () => {
  const stale = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
  const w = await world(stale)
  const census = vi.mocked(removely.inspectProcessCwds)
  const before = census.mock.calls.length

  const rows = await runRound(w, createEnvironmentCleanup(), "census-close-age", [])

  expect(
    rows.filter((row) => row.result === "closed").map((row) => row.path),
    JSON.stringify(rows),
  ).toEqual([w.env])
  const footer = rows.find((row) => row.census !== undefined)
  expect(footer, JSON.stringify(rows)).toBeDefined()
  const receipt = footer?.census as {
    calls: number
    elapsed_ms: number
    first_walk_ms: number
    decision_ages_ms: number[]
  }
  expect(receipt.calls, "the round's own census, plus the fresh walk before the removal").toBe(2)
  expect(receipt.calls, "the count matches the walks the process table actually saw").toBe(
    census.mock.calls.length - before,
  )
  expect(receipt.decision_ages_ms, "one close decision, so one age").toHaveLength(1)
  for (const age of receipt.decision_ages_ms) {
    expect(Number.isInteger(age), "an age in whole ms").toBe(true)
    expect(age, "measured FROM the round's first snapshot, so never negative").toBeGreaterThanOrEqual(0)
  }
  expect(typeof receipt.elapsed_ms, "the total of the walks").toBe("number")
  // The straddle, as arithmetic: walk 1 runs before the sweep clock (so outside `ms`) and walks 2..N+1
  // run inside it, which means `elapsed_ms - first_walk_ms` is what the round's own `ms` contains.
  expect(
    receipt.first_walk_ms,
    "walk 1 is timed on its own so the split is not a subtraction guess",
  ).toBeGreaterThanOrEqual(0)
  expect(
    receipt.elapsed_ms - receipt.first_walk_ms,
    "two walks, so the inside-ms remainder is the second",
  ).toBeGreaterThanOrEqual(0)
})

it("journals the closer's own per-stage timings with the close decision, and never fails a close over them", async () => {
  const stale = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
  const w = await world(stale)
  const close = vi.mocked(closeEnvironment)
  const receipt = {
    resolve: 12,
    "private-check": 3,
    admit: 4801,
    inspect: 190_000,
    removal: 476_000,
    retirement: 2_100,
    elapsed: 672_916,
  }
  close.mockImplementationOnce(async (path: string, _options: unknown, callIo: { stdout: (text: string) => void }) => {
    callIo.stdout(JSON.stringify({ closed: path, stages: receipt }))
    return 0
  })
  const rows = await runRound(w, createEnvironmentCleanup(), "stage-receipt", [])
  const closed = rows.filter((row) => row.result === "closed")
  expect(
    closed.map((row) => row.path),
    JSON.stringify(rows),
  ).toEqual([w.env])
  // 41966: the drain names its dominant stage from THIS row, never from a guess about the total.
  expect(closed[0]?.stages, "the closer's stage receipt rides the same journal row as the decision").toEqual(receipt)

  // Instrumentation never decides a close: a receipt this reader cannot read leaves the outcome untouched.
  // The mocked close leaves its environment standing, so the next round charges the same eligible row.
  close.mockImplementationOnce(async (path: string, _options: unknown, callIo: { stdout: (text: string) => void }) => {
    callIo.stdout(JSON.stringify({ closed: path, stages: "slow" }))
    return 0
  })
  const odd = await runRound(w, createEnvironmentCleanup(), "stage-receipt-odd", [])
  const oddClosed = odd.filter((row) => row.result === "closed")
  expect(oddClosed.length, JSON.stringify(odd)).toBeGreaterThan(0)
  expect(oddClosed[0]?.stages, "an unreadable receipt is absent, never a thrown close").toBeUndefined()
  expect(typeof oddClosed[0]?.elapsed_ms, "the total the round measured itself still lands").toBe("number")
})

it("reports a close request that already stands as a no-op naming it, never file-failed", async () => {
  const at = new Date().toISOString()
  const w = await world(at)
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this close-request arm needs a real unix uid")
  // A request for this path already stands — the same intent, recorded against an earlier ending event.
  const standing = writeCloseRequest(w.workdir, {
    name: "env-fresh",
    path: w.env,
    requester: "@dev/4",
    uid,
    at: "2026-10-16T21:25:42.050Z",
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
    ending: { remote: w.remote, queue: "main", branch: w.branch, event: "a".repeat(40) },
  }).file
  expect(existsSync(standing), "the request stands before the round").toBe(true)

  const rows = await runRound(w, createEnvironmentCleanup(), "cleanup-close-request-wording", [w.branch])

  expect(
    rows.filter((row) => row.result === "file-failed"),
    JSON.stringify(rows),
  ).toEqual([])
  const filed = rows.find((row) => row.result === "filed" && row.path === w.env)
  expect(filed, JSON.stringify(rows)).toBeDefined()
  expect(String(filed?.why)).toContain("close request already stood")
  expect(String(filed?.why), "the standing request is named by the file it stands in").toContain(standing)
  expect(String(filed?.why)).not.toContain("Error: ")
})

it("writes a kept folder once per CHANGE of reason, never once per round", async () => {
  const at = new Date().toISOString()
  const w = await world(at)
  const cleanup = createEnvironmentCleanup()
  const keptRows = (rows: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] =>
    rows.filter((row) => row.result === "kept" && row.path === w.env)

  const first = await runRound(w, cleanup, "changed-once-1", [])
  expect(keptRows(first), JSON.stringify(first)).toHaveLength(1)
  expect(String(keptRows(first)[0]?.why)).toBe(`fresh: opened ${at}`)

  // The next round sees the same folder with the same reason: it writes no row and prints nothing.
  const second = await runRound(w, cleanup, "changed-once-2", [])
  expect(keptRows(second), JSON.stringify(second)).toEqual([])
  // …and still reports the coverage it walked, so the footer is not a silent downgrade.
  const footer = second.find((row) => row.run === "changed-once-2" && "kept" in row)
  expect(footer?.kept, JSON.stringify(second)).toBe(1)

  // The map is PERSISTED — in the state file this sweep already writes for its resume cursor, never a new
  // file kind. So a fresh process (a restart, or a landing that advances the vendor/yrd pin) does not
  // reprint the registry either: the same reason writes no row, and the round still COUNTS what it walked.
  const stateFile = join(w.workdir, "state", "yrd", "environment-cleanup.json")
  const state = JSON.parse(readFileSync(stateFile, "utf8")) as { reported?: Record<string, string> }
  expect(state.reported, "the last row written per path is part of the sweep's own state file").toMatchObject({
    [w.env]: expect.stringContaining("fresh: opened"),
  })
  const restarted = await runRound(w, createEnvironmentCleanup(), "changed-once-3", [])
  expect(keptRows(restarted), JSON.stringify(restarted)).toEqual([])
  expect(restarted.find((row) => row.run === "changed-once-3" && "kept" in row)?.kept).toBe(1)

  // A different reason is a different row: the rule is per change of reason, not per folder forever.
  const later = new Date(Date.now() + 1_000).toISOString()
  const envGitDir = (await w.git(["-C", w.env, "rev-parse", "--absolute-git-dir"])).trim()
  writeEnvOpenRecord(envGitDir, { version: 1, lifetime: "job", at: later })
  const changed = await runRound(w, cleanup, "changed-once-4", [])
  expect(keptRows(changed), JSON.stringify(changed)).toHaveLength(1)
  expect(String(keptRows(changed)[0]?.why)).toBe(`fresh: opened ${later}`)
})

/**
 * @failure #29679 row 5, second revise (@dev/review2, 2026-10-17): `persistState` indexed
 *          `inventory.rows[progress.cursor]` and returned SILENTLY when that retained cursor sat past the
 *          end of a shrunken registry. A round that stops its batch at the registry's last row and closes
 *          an environment leaves the next, smaller registry with no row at that index; the census refusal
 *          persists BEFORE the batch re-normalizes the cursor, so the refusal map was never saved and the
 *          next process reprinted every unchanged keep. The sweep's own close supplies the shrink — no
 *          external race is required.
 * @level   l2 — a real bare remote, nine real retained worktrees, a real shrunken registry across rounds
 * @consumer the queue round's post-judgment environment cleanup, on a host that refuses census coverage
 * @reach   fs-walk <fixture-only: the registry, environments and state this fixture makes under the OS temp root>
 * @testonly none — the census and close seams are the module mocks this file already carries.
 */
it("persists a refused registry even when the retained cursor points past a shrunken registry", async () => {
  const fresh = new Date().toISOString()
  const stale = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
  const w = await world(fresh)
  // Seven fresh environments followed by one past the grace window (`env-7`), so the first seven charged
  // rows stay kept on grace, the eighth charged row (`env-7`) closes, and `env-fresh` sorts last as the
  // ninth row where the batch stops (`stoppedAt = 8` of nine).
  const added: string[] = []
  for (let index = 0; index < 8; index++) added.push(await addEnvironment(w, `env-${index}`, index < 7 ? fresh : stale))

  const cleanup = createEnvironmentCleanup()
  const census = vi.mocked(removely.inspectProcessCwds)
  try {
    // Round 1 fills the batch, closes `env-7` (the 8th charged row) and stops with the cursor on `env-fresh` (index 8).
    const first = await runRound(w, cleanup, "stale-cursor-1", [])
    expect(
      first.filter((row) => row.result === "closed").map((row) => row.path),
      JSON.stringify(first),
    ).toEqual([added[7]])
    // The sweep's OWN close retires the environment: the registry it leaves is one row smaller.
    await w.git(["worktree", "remove", "--force", added[7]!])
    const stateFile = join(w.workdir, "state", "yrd", "environment-cleanup.json")
    expect(
      (JSON.parse(readFileSync(stateFile, "utf8")) as { cursorEnv?: string }).cursorEnv,
      "the round persists its cursor on the registry's last row",
    ).toBe("env-fresh")

    // Round 2, the SAME process, meets a refusal for the SMALLER registry: the cursor still reads 8 from the
    // nine-row round and the batch has not re-normalized it. Normalizing inside `persistState` is what saves
    // the refusal map here; without it nothing is written and the restart reprints.
    census.mockResolvedValue(refusalCensus())
    const refused = await runRound(w, cleanup, "stale-cursor-2", [])
    const surviving = added.slice(0, 7)
    for (const path of surviving) {
      expect(
        refused.find((row) => row.result === "kept" && row.path === path),
        JSON.stringify(refused),
      ).toBeDefined()
    }
    const saved = JSON.parse(readFileSync(stateFile, "utf8")) as { reported?: Record<string, string> }
    expect(
      saved.reported?.[surviving[0]!],
      "the refusal reason is persisted, so a restart does not reprint it",
    ).toContain("pid 999999")
    expect(saved.reported?.[surviving[0]!], "the persisted reason still refuses coverage").toContain(
      "a holder among them cannot be ruled out",
    )

    // Round 3 is a FRESH process meeting the same refusal: every surviving environment is unchanged, so the
    // round writes no kept row for it — the flood this rule exists to remove — and still counts its coverage.
    const restarted = await runRound(w, createEnvironmentCleanup(), "stale-cursor-3", [])
    expect(
      restarted.filter((row) => row.result === "kept"),
      JSON.stringify(restarted),
    ).toEqual([])
    // The refusal preserves the WHOLE eight-row registry — the seven survivors plus `env-fresh`.
    expect(restarted.find((row) => row.run === "stale-cursor-3" && "kept" in row)?.kept).toBe(surviving.length + 1)
  } finally {
    census.mockResolvedValue({ mechanism: "proc", complete: true, rows: [], unreadable: [] })
  }
})

// #31360 / #41802: consuming an intent is not a completed close, and a refusal that leaves the environment in
// place no longer discards the request — it keeps it STANDING, bounded and named, mirroring the coverage and
// private-store paths. Exercise the consumer with the direct verb results observed in production.
it.each(["unknown", "blocked", "native-exit", "malformed", "unproven"] as const)(
  "keeps a refused %s close request standing, bounded and named, while the environment stays registered",
  async (kind) => {
    const w = await world(new Date().toISOString())
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error("this close-request case needs a real unix uid")
    const file = writeCloseRequest(w.workdir, {
      name: "env-fresh",
      path: w.env,
      requester: "requester",
      uid,
      at: new Date().toISOString(),
      intent: "close",
      predicate: "direct-admission",
      options: { noRehome: true },
      head: w.head,
    }).file
    const custody = {
      component: "ag",
      source: "surviving primary Git graph",
      status: kind,
      detail: kind === "blocked" ? "component commit has no surviving witness" : "shared proof deadline is exhausted",
      ...(kind === "blocked" ? { oid: w.head } : {}),
    }
    const output =
      kind === "unknown" || kind === "blocked"
        ? JSON.stringify({ kept: w.env, reason: "component-custody", custody })
        : kind === "malformed"
          ? "not-json"
          : kind === "native-exit"
            ? "removal failed"
            : JSON.stringify({ unexpected: true })
    vi.mocked(closeEnvironment).mockImplementationOnce(async (_path, _options, io) => {
      io.stdout(output)
      return kind === "native-exit" ? 1 : 0
    })

    const rows = await runRound(w, createEnvironmentCleanup(), "terminal-" + kind, [])
    const kept = rows.find((row) => row.result === "kept" && row.path === w.env)
    expect(kept, JSON.stringify(rows)).toBeDefined()
    const why = String(kept?.why)
    expect(rows.filter((row) => row.result === "closed")).toEqual([])
    expect(rows.filter((row) => row.result === "retired")).toEqual([])
    expect(existsSync(file), "the refused request stands and is retried next round").toBe(true)
    expect(existsSync(w.env), "no removal was certified").toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain("worktree " + w.env)
    // #42304: an unprovable custody check (unknown) is not a refusal round and spends no attempt; the others do.
    expect((kept?.request as { coverageAttempts?: number }).coverageAttempts).toBe(kind === "unknown" ? undefined : 1)
    expect(why).toContain(
      kind === "unknown"
        ? "no attempt spent; the request stands and is retried next round"
        : "close refused 1 of 3; the request stands and is retried next round",
    )
    if (kind === "unknown" || kind === "blocked") {
      expect(why).toContain(custody.detail)
      expect(why).toContain(custody.source)
      expect(why).toContain("environment remains registered")
      expect(why).toMatch(/elapsed_ms=\d+/)
      if (kind === "unknown") expect(why).toContain("GitSuper custody proof budget")
      else {
        expect(why).toContain(w.head)
        expect(why).toContain("land or push ag, then re-request")
      }
    }
  },
)

it.each(["ignored files", "unsaved changes"] as const)(
  "leaves a folder refused for %s alone until its commit or branch changes or a day has passed",
  async (kind) => {
    const w = await world(new Date().toISOString())
    const close = vi.mocked(closeEnvironment)
    const calls = close.mock.calls.length
    const cause =
      kind === "ignored files" ? new IgnoredPayloadError("ignored payload at x") : new DirtyEnvironmentError("dirty: x")
    const refuse = () => close.mockRejectedValueOnce(new Error("environment could not close", { cause }))
    const stateFile = join(w.workdir, "state", "yrd", "environment-cleanup.json")
    const state = () =>
      JSON.parse(readFileSync(stateFile, "utf8")) as { resting: Record<string, Record<string, string>> }

    refuse()
    const first = await runRound(w, createEnvironmentCleanup(), "rest-1", [w.branch])
    expect(close.mock.calls.length - calls, JSON.stringify(first)).toBe(1)
    expect(first.find((row) => "resting" in row)?.resting).toMatchObject({ [kind]: 1 })

    // Another service start, the same folder: nobody asks it.
    const second = await runRound(w, createEnvironmentCleanup(), "rest-2", [w.branch])
    expect(close.mock.calls.length - calls, JSON.stringify(second)).toBe(1)
    expect(second.find((row) => row.path === w.env && row.result === "kept")?.why).toContain(
      `${kind}: left alone until`,
    )

    // Its owner asks: that runs at once.
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error("this close-request case needs a real unix uid")
    const ownerAsks = () =>
      writeCloseRequest(w.workdir, {
        name: "env-fresh",
        path: w.env,
        requester: "@dev/4",
        uid,
        at: new Date().toISOString(),
        intent: "close",
        predicate: "direct-admission",
        options: {},
        head: w.head,
      })
    ownerAsks()
    refuse()
    await runRound(w, createEnvironmentCleanup(), "rest-owner", [])
    expect(close.mock.calls.length - calls, "an owner's request is not left alone").toBe(2)
    rmSync(closeRequestFile(w.workdir, w.env))

    // A day later, and after a change, the queue asks once more; for a branch that merged since, too.
    for (const [round, change] of [
      ["day", { since: new Date(Date.now() - 25 * 60 * 60_000).toISOString() }],
      ["commit", { head: "0".repeat(40) }],
      ["branch", { branch: "task/before" }],
      ["ending", { ending: undefined }],
      ["rules", { derivable: '{"dirs":["generated"]}' }],
    ] as const) {
      const before = state()
      before.resting[w.env] = { ...before.resting[w.env], ...change } as Record<string, string>
      writeFileSync(stateFile, JSON.stringify(before))
      const asked = close.mock.calls.length
      refuse()
      const rows = await runRound(w, createEnvironmentCleanup(), `rest-${round}`, [w.branch])
      expect(close.mock.calls.length - asked, `${round}: ${JSON.stringify(rows)}`).toBe(1)
    }

    expect(state().resting[w.env]).toBeDefined()
    ownerAsks()
    close.mockImplementationOnce(async (path, _options, io) => {
      await w.git(["worktree", "remove", "--force", path])
      io.stdout(JSON.stringify({ closed: path }))
      return 0
    })
    const done = await runRound(w, createEnvironmentCleanup(), "rest-over", [])
    expect(done.find((row) => "resting" in row)?.resting).toMatchObject({ [kind]: 0 })
    expect(state().resting).toEqual({})
  },
)

it("leaves a folder alone after a merge of a branch it wasn't opened for", async () => {
  const w = await world(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString())
  await w.git(["-C", w.env, "switch", "--quiet", "-c", "fix/later"])
  const close = vi.mocked(closeEnvironment)
  const calls = close.mock.calls.length
  close.mockRejectedValueOnce(
    new Error("environment could not close", { cause: new IgnoredPayloadError("ignored payload at x") }),
  )
  const first = await runRound(w, createEnvironmentCleanup(), "other-branch-1", [])
  expect(close.mock.calls.length - calls, JSON.stringify(first)).toBe(1)

  const second = await runRound(w, createEnvironmentCleanup(), "other-branch-2", ["fix/later"])
  expect(JSON.stringify(second)).toContain("environment was not opened for that branch")
  expect(close.mock.calls.length - calls, JSON.stringify(second)).toBe(1)
  expect(second.find((row) => "resting" in row)?.resting).toMatchObject({ "ignored files": 1 })
})

it("counts no unreadable census against the bound for refused closes", async () => {
  const w = await world(new Date().toISOString())
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this close-request case needs a real unix uid")
  const { file } = writeCloseRequest(w.workdir, {
    name: "env-fresh",
    path: w.env,
    requester: "@dev/4",
    uid,
    at: new Date().toISOString(),
    intent: "close",
    predicate: "direct-admission",
    options: {},
    head: w.head,
  })
  const receipt = {
    mechanism: "proc",
    complete: false,
    rows: 0,
    unreadable: 1,
    uncleared: 1,
    reader: { pid: 1, uid },
    observed_at: new Date().toISOString(),
    elapsed_ms: 1,
  }
  for (const round of [1, 2, 3]) {
    vi.mocked(closeEnvironment).mockRejectedValueOnce(
      new IncompleteCensusError("pid 7 unread", receipt, "pid 7 unread"),
    )
    await runRound(w, createEnvironmentCleanup(), `census-${round}`, [])
  }
  vi.mocked(closeEnvironment).mockRejectedValueOnce(new Error("borrowed"))
  const rows = await runRound(w, createEnvironmentCleanup(), "census-then-refused", [])
  expect(rows.find((row) => row.path === w.env)?.why).toContain("close refused 1 of 3")
  expect(existsSync(file), JSON.stringify(rows)).toBe(true)
})

// #42304 / #42288: a custody proof that could not be MADE (`status: "unknown"`) is neither a held component nor a
// refusal round. Retiring the request at the bound without a suppression record makes the next census re-file the
// same environment at attempt 0, so the walk and its ~78 s refusal repeat every startup (live row:
// q-20261208T151200492Z, /hh/var/wt/41726). The request must stand with NO attempt spent, so the next round retries
// as soon as the witness store can answer.
it("keeps a custody-unknown close request standing past the bound, counting no attempt", async () => {
  const w = await world(new Date().toISOString())
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this close-request case needs a real unix uid")
  const file = writeCloseRequest(w.workdir, {
    name: "env-fresh",
    path: w.env,
    requester: "requester",
    uid,
    at: new Date().toISOString(),
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
  }).file
  const output = JSON.stringify({
    kept: w.env,
    reason: "component-custody",
    custody: {
      component: "km",
      source: "surviving primary Git graph",
      status: "unknown",
      detail:
        "witness store /hh/dev/.git/modules/km: its remote origin did not answer ls-remote (push credential: cached, expires 16:20Z)",
    },
  })
  for (const round of [1, 2, 3]) {
    vi.mocked(closeEnvironment).mockImplementationOnce(async (_path, _options, io) => {
      io.stdout(output)
      return 0
    })
    const rows = await runRound(w, createEnvironmentCleanup(), `custody-unknown-${round}`, [])
    expect(
      rows.filter((row) => row.result === "retired"),
      JSON.stringify(rows),
    ).toEqual([])
    const kept = rows.find((row) => row.result === "kept" && row.path === w.env)
    expect(kept, JSON.stringify(rows)).toBeDefined()
    const request = (kept as { request?: { coverageAttempts?: number } }).request
    expect(
      request?.coverageAttempts,
      "an unprovable custody check must not spend one of the bound's attempts",
    ).toBeUndefined()
    expect(String(kept?.why)).toContain("did not answer ls-remote")
    expect(existsSync(file), "the request stands for the round the store answers").toBe(true)
    expect(existsSync(w.env), "no removal was certified").toBe(true)
  }
})

/**
 * Add a real submodule `packages/alpha` to `w.repo` and `w.env` so `inspectComponentCustodyFreshness`
 * runs against a real component tree and real primary witness store.
 */
async function attachAlphaSubmodule(
  w: Awaited<ReturnType<typeof world>>,
): Promise<Readonly<{ alphaPrimary: string; alphaEnv: string; betaPrimary: string; betaEnv: string; head: string }>> {
  const subRoot = realpathSync(mkdtempSync(join(tmpdir(), "yrd-cleanup-sub-")))
  roots.push(subRoot)
  const seed = gitIn(subRoot)
  const alphaBare = join(subRoot, "alpha.git")
  const alphaSeed = join(subRoot, "alpha-seed")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", alphaBare])
  await seed(["clone", "--quiet", alphaBare, alphaSeed])
  const alphaGit = gitIn(alphaSeed)
  await alphaGit(["config", "user.email", "cleanup@yrd.test"])
  await alphaGit(["config", "user.name", "yrd"])
  await alphaGit(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(alphaSeed, "alpha.ts"), "export const alpha = 1\n")
  await alphaGit(["add", "alpha.ts"])
  await alphaGit(["commit", "--quiet", "-m", "seed alpha"])
  await alphaGit(["push", "--quiet", "origin", "main"])

  const betaBare = join(subRoot, "beta.git")
  const betaSeed = join(subRoot, "beta-seed")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", betaBare])
  await seed(["clone", "--quiet", betaBare, betaSeed])
  const betaGit = gitIn(betaSeed)
  await betaGit(["config", "user.email", "cleanup@yrd.test"])
  await betaGit(["config", "user.name", "yrd"])
  await betaGit(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(betaSeed, "beta.ts"), "export const beta = 1\n")
  await betaGit(["add", "beta.ts"])
  await betaGit(["commit", "--quiet", "-m", "seed beta"])
  await betaGit(["push", "--quiet", "origin", "main"])

  await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", alphaBare, "packages/alpha"])
  await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", betaBare, "vendor/beta"])
  await w.git(["commit", "--quiet", "-m", "add packages/alpha and vendor/beta"])
  await w.git(["push", "--quiet", "origin", "main"])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["-C", w.env, "reset", "--hard", head])
  await w.git(["-C", w.env, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"])
  return {
    alphaPrimary: join(w.repo, "packages/alpha"),
    alphaEnv: join(w.env, "packages/alpha"),
    betaPrimary: join(w.repo, "vendor/beta"),
    betaEnv: join(w.env, "vendor/beta"),
    head,
  }
}

it("asks again for a folder whose component isn't on its main yet, and leaves one with changes of its own alone", async () => {
  const w0 = await world(new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString())
  const sub = await attachAlphaSubmodule(w0)
  const w = { ...w0, head: sub.head }
  const resting = () =>
    (
      JSON.parse(readFileSync(join(w.workdir, "state", "yrd", "environment-cleanup.json"), "utf8")) as {
        resting: object
      }
    ).resting
  const alpha = gitIn(sub.alphaEnv)
  await alpha(["-c", "user.email=a@yrd.test", "-c", "user.name=a", "commit", "--quiet", "--allow-empty", "-m", "ahead"])
  const ahead = await runRound(w, createEnvironmentCleanup(), "sweep-component", [])
  expect(String(ahead.find((row) => row.path === w.env)?.why), JSON.stringify(ahead)).toContain("dirty root/components")
  expect(resting()).toEqual({})

  await w.git(["-C", w.env, "-c", "protocol.file.allow=always", "submodule", "update", "--force", "--recursive"])
  writeFileSync(join(w.env, "own.txt"), "not committed\n")
  const own = await runRound(w, createEnvironmentCleanup(), "sweep-own", [])
  expect(resting(), JSON.stringify(own)).toMatchObject({ [w.env]: { kind: "unsaved changes" } })
})

it("suppresses startup refiling of an unchanged blocked component-custody refusal across service starts while ignoring W(C') advances in other primary components, and recovers on W(C) publication, component change, v1 record, HEAD change, pending request, or fresh terminal work", async () => {
  const openedAt = new Date().toISOString()
  const w0 = await world(openedAt)
  const sub = await attachAlphaSubmodule(w0)
  const w = { ...w0, head: sub.head }

  const store = createLocalGitWorktreeStore({ repo: w.repo })
  const initialFreshness = await store.inspectComponentCustodyFreshness(
    w.env,
    {
      primaryRoot: w.repo,
      targetBranch: "main",
    },
    { component: "packages/alpha" },
  )
  expect(initialFreshness).toMatchObject({
    status: "ok",
    fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
  })
  if (initialFreshness.status !== "ok") throw new Error("expected initial freshness ok")

  const closeMock = vi.mocked(closeEnvironment)
  const baseCalls = closeMock.mock.calls.length
  const blockedOutput = (fingerprint?: string, oid = w.head): string =>
    JSON.stringify({
      kept: w.env,
      reason: "component-custody",
      custody: {
        component: "packages/alpha",
        source: "surviving primary Git graph",
        status: "blocked",
        detail: "component commit has no surviving witness",
        oid,
        ...(fingerprint === undefined ? {} : { fingerprint }),
      },
    })

  // Start 1: terminal merged branch files a close request, consumeCloseRequests runs closeEnvironment (call #1),
  // consumes the request file, and records the blocked custody refusal with its freshness fingerprint.
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(initialFreshness.fingerprint))
    return 0
  })
  const start1 = await runRound(w, createEnvironmentCleanup(), "custody-start-1", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls, "Start 1 runs closeEnvironment once").toBe(1)
  expect(start1.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)
  expect(start1.some((row) => row.result === "retired" && row.path === w.env)).toBe(true)

  const stateFile = join(w.workdir, "state", "yrd", "environment-cleanup.json")
  const state1 = JSON.parse(readFileSync(stateFile, "utf8")) as {
    custodyRefusals?: Record<string, { fingerprint: string; recordedAt: string; why: string }>
  }
  expect(state1.custodyRefusals?.[w.env]).toMatchObject({
    fingerprint: initialFreshness.fingerprint,
    why: expect.stringContaining("cure: land or push packages/alpha, then re-request"),
  })
  expect(typeof state1.custodyRefusals?.[w.env]?.recordedAt).toBe("string")

  // Noise case (Test a): unrelated commit and unrelated ref updates in primaryRoot and primary submodule.
  const rootTree = (await w.git(["rev-parse", "HEAD^{tree}"])).trim()
  const rootNoise = (await w.git(["commit-tree", rootTree, "-p", w.head, "-m", "unrelated primary root commit"])).trim()
  await w.git(["update-ref", "refs/heads/unrelated-noise", rootNoise])
  await w.git(["update-ref", "refs/tags/unrelated-tag", rootNoise])
  const alphaPrimaryHead = (await w.git(["-C", sub.alphaPrimary, "rev-parse", "HEAD"])).trim()
  const alphaPrimaryTree = (await w.git(["-C", sub.alphaPrimary, "rev-parse", "HEAD^{tree}"])).trim()
  const alphaNoise = (
    await w.git(["-C", sub.alphaPrimary, "commit-tree", alphaPrimaryTree, "-p", alphaPrimaryHead, "-m", "noise"])
  ).trim()
  await w.git(["-C", sub.alphaPrimary, "update-ref", "refs/heads/unrelated-alpha", alphaNoise])

  // Start 2: same terminal head, unchanged custody freshness despite unrelated noise in primaryRoot.
  // No close request is refiled, closeEnvironment is NOT called again (count stays 1), and the replayed
  // kept row names itself in the same one listing as a standing request (@cto 76a8ecde): what holds it, what
  // lifts the hold, and the fingerprint that decides sameness.
  const start2 = await runRound(w, createEnvironmentCleanup(), "custody-start-2", [w.branch])
  expect(
    closeMock.mock.calls.length - baseCalls,
    "Start 2 suppresses refiling and does not call closeEnvironment",
  ).toBe(1)
  expect(start2.filter((row) => row.result === "filed" && row.path === w.env)).toEqual([])
  const kept2 = start2.filter((row) => row.result === "kept" && row.path === w.env)
  expect(kept2, JSON.stringify(start2)).toHaveLength(1)
  expect(String(kept2[0]?.why)).toBe(
    `custody: ${state1.custodyRefusals?.[w.env]?.why}, suppressed until packages/alpha or the witness/HEAD at ${w.head.slice(0, 12)} changes; fingerprint ${state1.custodyRefusals?.[w.env]?.fingerprint}`,
  )

  // Start 2b: advancing W(C') ("vendor/beta" primary refs/heads/main, refs/remotes/origin/main, refs/yrd/pins/*,
  // simulating a vendor/* service reload merge on origin/main while w.env is blocked on "packages/alpha")
  // leaves the "packages/alpha"-scoped fingerprint unchanged and suppresses refiling (#31206 Option A).
  const betaPrimaryHead = (await w.git(["-C", sub.betaPrimary, "rev-parse", "HEAD"])).trim()
  const betaPrimaryTree = (await w.git(["-C", sub.betaPrimary, "rev-parse", "HEAD^{tree}"])).trim()
  const betaAdvance = (
    await w.git(["-C", sub.betaPrimary, "commit-tree", betaPrimaryTree, "-p", betaPrimaryHead, "-m", "advance beta"])
  ).trim()
  await w.git(["-C", sub.betaPrimary, "update-ref", "refs/heads/main", betaAdvance])
  await w.git(["-C", sub.betaPrimary, "update-ref", "refs/remotes/origin/main", betaAdvance])
  await w.git(["-C", sub.betaPrimary, "update-ref", `refs/yrd/pins/${betaAdvance}`, betaAdvance])
  const start2b = await runRound(w, createEnvironmentCleanup(), "custody-start-2b", [w.branch])
  expect(
    closeMock.mock.calls.length - baseCalls,
    "advancing W(vendor/beta) on main does not refile an environment blocked on packages/alpha",
  ).toBe(1)
  expect(start2b.filter((row) => row.result === "filed" && row.path === w.env)).toEqual([])
  expect(start2b.filter((row) => row.result === "kept" && row.path === w.env)).toEqual([])
  expect(start2b.find((row) => row.run === "custody-start-2b" && "kept" in row)?.kept).toBe(1)

  // AC3 recovery arm 1 — Fresh terminal work in a second environment files and closes even while w.env is suppressed.
  const env2 = await addEnvironment(w, "env-second", openedAt)
  const env2Head = (await w.git(["-C", env2, "rev-parse", "HEAD"])).trim()
  readBranchHistory.mockImplementation(async (_store: unknown, _queue: unknown, branch: string) => ({
    ref: `refs/yrd/changes/${branch}`,
    history: {
      state: { status: "merged", commit: branch === "task/env-second" ? env2Head : w.head, tip: "b".repeat(40) },
      events: [],
    },
  }))
  closeMock.mockImplementationOnce(async (path, _options, io) => {
    await w.git(["worktree", "remove", "--force", path])
    io.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  const startFreshPeer = await createEnvironmentCleanup()({
    repo: w.repo,
    git: w.git,
    config: configFor(w.head),
    workdir: w.workdir,
    io: { cwd: w.repo, localBranchProtections: null, stdout: () => {}, stderr: () => {} },
    selection: w.git.selection,
    outcome: {
      run: "custody-fresh-peer",
      log: join(w.workdir, "journal.jsonl"),
      merged: [w.branch, "task/env-second"],
      target: w.head,
    } as never,
  })
  expect(startFreshPeer).toEqual([])
  expect(closeMock.mock.calls.length - baseCalls, "fresh terminal peer called closeEnvironment").toBe(2)
  expect(closeMock.mock.calls.at(-1)?.[0]).toBe(env2)

  // AC3 recovery arm 2 — Meaningful witness/publication change (publishing a yrd pin in the primary witness store)
  // changes the freshness fingerprint, invalidates the stored refusal, refiles, and calls closeEnvironment.
  await w.git(["-C", sub.alphaPrimary, "update-ref", `refs/yrd/pins/${alphaNoise}`, alphaNoise])
  const afterWitnessFreshness = await store.inspectComponentCustodyFreshness(
    w.env,
    {
      primaryRoot: w.repo,
      targetBranch: "main",
    },
    { component: "packages/alpha" },
  )
  expect(afterWitnessFreshness.status).toBe("ok")
  if (afterWitnessFreshness.status !== "ok") throw new Error("expected witness freshness ok")
  expect(afterWitnessFreshness.fingerprint).not.toBe(initialFreshness.fingerprint)
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(afterWitnessFreshness.fingerprint))
    return 0
  })
  const start3 = await runRound(w, createEnvironmentCleanup(), "custody-start-3-witness", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls, "witness publication change refiles and calls closeEnvironment").toBe(
    3,
  )
  expect(start3.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)

  // AC3 recovery arm 3 — Candidate component change (new ref in w.env's packages/alpha) invalidates and refiles.
  await w.git(["-C", sub.alphaEnv, "update-ref", "refs/heads/local-wip", alphaPrimaryHead])
  const afterComponentFreshness = await store.inspectComponentCustodyFreshness(
    w.env,
    {
      primaryRoot: w.repo,
      targetBranch: "main",
    },
    { component: "packages/alpha" },
  )
  expect(afterComponentFreshness.status).toBe("ok")
  if (afterComponentFreshness.status !== "ok") throw new Error("expected component freshness ok")
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(afterComponentFreshness.fingerprint))
    return 0
  })
  const start4 = await runRound(w, createEnvironmentCleanup(), "custody-start-4-component", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls, "component ref change refiles and calls closeEnvironment").toBe(4)
  expect(start4.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)

  // Test (c) / @cto (5) — A v1 record (holding an unscoped v1 hash or missing component field) never matches at startup and refiles.
  const fullUnscopedFreshness = await store.inspectComponentCustodyFreshness(
    w.env,
    {
      primaryRoot: w.repo,
      targetBranch: "main",
    },
    { component: "." },
  )
  if (fullUnscopedFreshness.status !== "ok") throw new Error("expected full unscoped freshness ok")
  const currentState = JSON.parse(readFileSync(stateFile, "utf8")) as {
    custodyRefusals: Record<string, { component?: string; fingerprint: string }>
  }
  currentState.custodyRefusals[w.env]!.fingerprint = fullUnscopedFreshness.fingerprint
  writeFileSync(stateFile, JSON.stringify(currentState) + "\n")
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(afterComponentFreshness.fingerprint))
    return 0
  })
  const start5a = await runRound(w, createEnvironmentCleanup(), "custody-start-5a-unscoped-hash", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls, "unscoped hash never matches at startup and refiles").toBe(5)
  expect(start5a.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)

  const stateMissingComponent = JSON.parse(readFileSync(stateFile, "utf8")) as {
    custodyRefusals: Record<string, { component?: string; fingerprint: string }>
  }
  delete stateMissingComponent.custodyRefusals[w.env]!.component
  writeFileSync(stateFile, JSON.stringify(stateMissingComponent) + "\n")
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(afterComponentFreshness.fingerprint))
    return 0
  })
  const start5b = await runRound(w, createEnvironmentCleanup(), "custody-start-5b-v1-no-component", [w.branch])
  expect(
    closeMock.mock.calls.length - baseCalls,
    "v1 record missing component never matches at startup and refiles",
  ).toBe(6)
  expect(start5b.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)

  // AC3 recovery arm 4 — Interrupted pending request (in .processing/) drains on next start even when fingerprint matches.
  const uid = process.getuid?.() ?? -1
  const pendingFile = writeCloseRequest(w.workdir, {
    name: "env-fresh",
    path: w.env,
    requester: "yrd",
    uid,
    at: new Date().toISOString(),
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
  }).file
  stageCloseRequest(pendingFile)
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(afterComponentFreshness.fingerprint))
    return 0
  })
  const start6 = await runRound(w, createEnvironmentCleanup(), "custody-start-6-interrupted", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls, "interrupted staged request drains on Start 6").toBe(7)
  expect(start6.some((row) => row.result === "interrupted" && row.path === w.env)).toBe(true)

  // Test (d) — Pre/post mismatch at refusal time yields status: "blocked" without fingerprint -> not cached, next start refiles.
  const stateBeforeMismatch = JSON.parse(readFileSync(stateFile, "utf8")) as {
    custodyRefusals: Record<string, unknown>
  }
  delete stateBeforeMismatch.custodyRefusals[w.env]
  writeFileSync(stateFile, JSON.stringify(stateBeforeMismatch) + "\n")
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(undefined))
    return 0
  })
  await runRound(w, createEnvironmentCleanup(), "custody-start-7a-prepost-mismatch", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls).toBe(8)
  const stateAfterMismatch = JSON.parse(readFileSync(stateFile, "utf8")) as {
    custodyRefusals?: Record<string, unknown>
  }
  expect(stateAfterMismatch.custodyRefusals?.[w.env]).toBeUndefined()
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(blockedOutput(afterComponentFreshness.fingerprint))
    return 0
  })
  await runRound(w, createEnvironmentCleanup(), "custody-start-7b-refiles", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls, "blocked without fingerprint refiles on the next start").toBe(9)

  // AC4 + @cto 0c9b2fcd A — When inspectComponentCustodyFreshness returns status: "unknown" at startup
  // (env component's objects/info/alternates is a symlink), fileTerminalCloseRequests falls through to
  // writeCloseRequest and consumeCloseRequests consumes it via the full proof.
  const alphaGitDir = (await w.git(["-C", sub.alphaEnv, "rev-parse", "--absolute-git-dir"])).trim()
  const alternatesDir = join(alphaGitDir, "objects", "info")
  const alternatesTarget = join(alternatesDir, "alternates-target")
  const alternatesPath = join(alternatesDir, "alternates")
  mkdirSync(alternatesDir, { recursive: true })
  writeFileSync(alternatesTarget, "")
  symlinkSync(alternatesTarget, alternatesPath)
  try {
    const unknownFreshness = await store.inspectComponentCustodyFreshness(w.env, {
      primaryRoot: w.repo,
      targetBranch: "main",
    })
    expect(unknownFreshness).toMatchObject({
      status: "unknown",
      detail: expect.stringContaining("alternate declaration"),
    })
    closeMock.mockImplementationOnce(async (_path, _options, io) => {
      io.stdout(blockedOutput(afterComponentFreshness.fingerprint))
      return 0
    })
    const start8 = await runRound(w, createEnvironmentCleanup(), "custody-start-8-unknown-freshness", [w.branch])
    expect(
      closeMock.mock.calls.length - baseCalls,
      "unknown freshness falls through to writeCloseRequest and runs the full proof",
    ).toBe(10)
    expect(start8.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)
    expect(start8.some((row) => row.result === "retired" && row.path === w.env)).toBe(true)
  } finally {
    unlinkSync(alternatesPath)
    unlinkSync(alternatesTarget)
  }

  // AC3 recovery arm 5 — Changed HEAD in the environment invalidates the stored refusal and refiles.
  writeFileSync(join(w.env, "root.txt"), "advanced\n")
  await w.git(["-C", w.env, "add", "root.txt"])
  await w.git(["-C", w.env, "commit", "--quiet", "-m", "advance env head"])
  const newHead = (await w.git(["-C", w.env, "rev-parse", "HEAD"])).trim()
  const wAdvanced = { ...w, head: newHead }
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(JSON.stringify({ closed: w.env }))
    return 0
  })
  const start9 = await runRound(wAdvanced, createEnvironmentCleanup(), "custody-start-9-head-moved", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls, "changed HEAD invalidates stored refusal and refiles").toBe(11)
  expect(start9.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)
})

it("files a close request and consumes it through the full proof when startup component custody freshness is unknown", async () => {
  const openedAt = new Date().toISOString()
  const w0 = await world(openedAt)
  const sub = await attachAlphaSubmodule(w0)
  const w = { ...w0, head: sub.head }

  const store = createLocalGitWorktreeStore({ repo: w.repo })
  const initialFreshness = await store.inspectComponentCustodyFreshness(w.env, {
    primaryRoot: w.repo,
    targetBranch: "main",
  })
  if (initialFreshness.status !== "ok") throw new Error("expected initial freshness ok")

  const closeMock = vi.mocked(closeEnvironment)
  const baseCalls = closeMock.mock.calls.length
  closeMock.mockImplementationOnce(async (_path, _options, io) => {
    io.stdout(
      JSON.stringify({
        kept: w.env,
        reason: "component-custody",
        custody: {
          component: "packages/alpha",
          source: "surviving primary Git graph",
          status: "blocked",
          detail: "component commit has no surviving witness",
          oid: w.head,
          fingerprint: initialFreshness.fingerprint,
        },
      }),
    )
    return 0
  })
  await runRound(w, createEnvironmentCleanup(), "unknown-fallthrough-start-1", [w.branch])
  expect(closeMock.mock.calls.length - baseCalls).toBe(1)

  const alphaGitDir = (await w.git(["-C", sub.alphaEnv, "rev-parse", "--absolute-git-dir"])).trim()
  const alternatesDir = join(alphaGitDir, "objects", "info")
  const alternatesTarget = join(alternatesDir, "alternates-target")
  const alternatesPath = join(alternatesDir, "alternates")
  mkdirSync(alternatesDir, { recursive: true })
  writeFileSync(alternatesTarget, "")
  symlinkSync(alternatesTarget, alternatesPath)
  try {
    const freshness = await store.inspectComponentCustodyFreshness(w.env, {
      primaryRoot: w.repo,
      targetBranch: "main",
    })
    expect(freshness).toMatchObject({
      status: "unknown",
      detail: expect.stringContaining("alternate declaration"),
    })
    closeMock.mockImplementationOnce(async (_path, _options, io) => {
      io.stdout(
        JSON.stringify({
          kept: w.env,
          reason: "component-custody",
          custody: {
            component: "packages/alpha",
            source: "recursive component census",
            status: "unknown",
            detail: `alternate declaration ${alternatesPath} is redirected or not a file`,
          },
        }),
      )
      return 0
    })
    const start2 = await runRound(w, createEnvironmentCleanup(), "unknown-fallthrough-start-2", [w.branch])
    expect(
      closeMock.mock.calls.length - baseCalls,
      "unknown freshness files a close request and consumeCloseRequests runs the full proof",
    ).toBe(2)
    expect(start2.some((row) => row.result === "filed" && row.path === w.env)).toBe(true)
    // The full proof ran and refused without a provable custody witness: an unproven result has no suppression of
    // its own, so the request STANDS and is retried (@cto 76a8ecde (b)); an unknown spends no attempt (#42304).
    const kept = start2.find((row) => row.result === "kept" && row.path === w.env)
    expect(kept, JSON.stringify(start2)).toBeDefined()
    expect(String(kept?.why)).toContain("GitSuper custody proof budget or input could not be verified")
    expect(String(kept?.why)).toContain("no attempt spent")
    expect(listCloseRequests(w.workdir)).toHaveLength(1)
  } finally {
    unlinkSync(alternatesPath)
    unlinkSync(alternatesTarget)
  }
})
