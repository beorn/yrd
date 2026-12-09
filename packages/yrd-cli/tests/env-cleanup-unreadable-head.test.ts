/**
 * @failure 28836: cleanup's close-request batch takes the first ENVIRONMENT_BATCH files and skips unreadable ones
 *   without consuming them, so 8+ unreadable head files refill the batch every round and a valid later request is
 *   never consumed.
 * @failure 29587: newer lexical head requests overtake an older ninth request; equal times need a deterministic tie.
 * @failure 31184: each cleanup route gets one close attempt per invocation; stale/gone requests do not consume it,
 *   and request and sweep routes preserve independent progress across invocations.
 * @failure 31447: oldest-first put a seat's own close request behind every older automatic filing for an ended
 *   environment (rank 175 of 177 on 2026-10-28), so a seat waited hours for one attempt per round.
 * @failure 31450: a live-use hold on an older automatic request consumes the only close attempt and defers an
 *   eligible request, although the round already knows the hold; a failed reader must retain the loud close recheck.
 * @level l2
 * @consumer the queue round's post-judgment environment cleanup
 * @reach fs-walk <fixture-only: close-request and environment directories the fixture makes under the OS temp root>
 * @testonly closeEnvironment is replaced by a success stub that emits the closed result on the caller's stdout
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import * as removely from "removely"
import { PrivateStoreRefusalError } from "git-super/worktree"
import { afterAll, expect, it, vi } from "vitest"
import { createEnvironmentCleanup } from "../src/env-cleanup.ts"
import { closeRequestFile, listCloseRequests, writeCloseRequest } from "../src/env-close-requests.ts"
import { closeEnvironment } from "../src/env-commands.ts"
import * as envCommands from "../src/env-commands.ts"
import * as closeRequests from "../src/env-close-requests.ts"
import { assertNoLiveEnvironmentUse } from "../src/env-close-holders.ts"
import type { YrdCliIO } from "../src/types.ts"
import type { QueueConfig } from "@yrd/queue-core"
import { testGitIn } from "../../../tests/support/test-git-in.ts"

// Spies need a mutable facade when standalone CI loads removely as native ESM.
vi.mock("removely", async (original) => ({ ...(await original<typeof import("removely")>()) }))

// The close SUCCEEDS: the request is consumed, which is exactly what the unreadable head must not prevent.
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

const { readBranchHistory } = vi.hoisted(() => ({
  readBranchHistory: vi.fn(async () => ({ history: undefined })),
}))
vi.mock("@yrd/queue-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@yrd/queue-core")>()
  return { ...actual, readBranchHistory }
})

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

/** A registry repo with one registered environment, and the round's workdir that holds its close request. */
async function world(): Promise<
  Readonly<{ env: string; git: ReturnType<typeof testGitIn>; head: string; repo: string; workdir: string }>
> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cleanup-unreadable-head-"))
  roots.push(root)
  const repo = join(root, "product")
  mkdirSync(repo, { recursive: true })
  const git = testGitIn(repo)
  await git(["init", "--quiet", "--initial-branch=main"])
  await git(["config", "user.email", "cleanup@yrd.test"])
  await git(["config", "user.name", "yrd"])
  writeFileSync(join(repo, "root.txt"), "root\n")
  await git(["add", "root.txt"])
  await git(["commit", "--quiet", "-m", "root"])
  const env = join(repo, ".bays", "env-valid")
  mkdirSync(join(repo, ".bays"), { recursive: true })
  await git(["worktree", "add", "--quiet", "--detach", env, "HEAD"])
  const head = (await git(["rev-parse", "HEAD"])).trim()
  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  return { env, git, head, repo, workdir }
}

async function runRound(
  w: Awaited<ReturnType<typeof world>>,
  run: string,
  liveEnvironmentUse?: YrdCliIO["liveEnvironmentUse"],
  merged: string[] = [],
  stop?: AbortSignal,
  yieldTo?: AbortSignal,
  onYielded?: () => void,
): Promise<number> {
  const census = vi
    .spyOn(removely, "inspectProcessCwds")
    .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
  const config: QueueConfig = {
    target: { remote: "origin", branch: "main" },
    archiveAfter: "never",
    revertGuard: "observe",
    ignore: [],
    checks: [],
    notify: [],
    health: { stallAfterMs: 0, declared: false },
    blob: w.head,
  }
  try {
    await createEnvironmentCleanup()({
      repo: w.repo,
      git: w.git,
      config,
      workdir: w.workdir,
      io: {
        localBranchProtections: null,
        cwd: w.repo,
        stdout: () => {},
        stderr: () => {},
        ...(liveEnvironmentUse === undefined ? {} : { liveEnvironmentUse }),
      },
      selection: w.git.selection,
      outcome: { run, log: join(w.workdir, "journal.jsonl"), merged, target: w.head } as never,
      ...(stop === undefined ? {} : { stop }),
      ...(yieldTo === undefined ? {} : { yieldTo }),
      ...(onYielded === undefined ? {} : { onYielded }),
    })
    return census.mock.calls.length
  } finally {
    census.mockRestore()
  }
}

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

it.each(["held", "unheld", "late-held", "reader-failure", "reader-undefined"] as const)(
  "files terminal jobs only when unheld, with %s evidence",
  async (evidence) => {
    const w = await world()
    await w.git(["remote", "add", "origin", w.repo])
    const branch = "task/env-valid"
    const envGit = testGitIn(w.env)
    await envGit(["checkout", "--quiet", "-b", branch])
    const gitDir = (await envGit(["rev-parse", "--absolute-git-dir"])).trim()
    writeFileSync(
      join(gitDir, "yrd-open.json"),
      JSON.stringify({ version: 1, lifetime: "job", at: "2026-10-01T00:00:00.000Z" }),
    )
    readBranchHistory.mockResolvedValue({
      history: { state: { status: "merged", commit: w.head, tip: w.head, event: "e".repeat(40) }, events: [] },
    } as never)
    let targetedReads = 0
    const holder = "slot lease pid 123 seat @dev/12 since 2026-10-01T00:00:00Z"
    const reader = async (path?: string) => {
      if (path === undefined) return []
      targetedReads++
      if (evidence === "reader-failure") throw new Error("fixture reader offline")
      if (evidence === "reader-undefined") throw undefined
      return evidence === "held" || (evidence === "late-held" && targetedReads > 1)
        ? [{ path: w.env, reason: holder }]
        : []
    }
    try {
      await runRound(w, `terminal-${evidence}`, reader, [branch])
      const rows = cleanupRows(w.workdir).filter((row) => row.run === `terminal-${evidence}`)
      const skipped = rows.filter((row) => row.path === w.env && row.result === "skipped-held")
      const filed = rows.filter((row) => row.path === w.env && row.result === "filed")
      if (evidence === "held") {
        expect(listCloseRequests(w.workdir)).toEqual([])
        expect(filed).toEqual([])
        expect(skipped).toHaveLength(1)
        expect(skipped[0]?.why).toContain(holder)
        expect(skipped[0]?.why).toContain("checked again at the next startup catch-up")
        expect(rows.filter((row) => row.request !== undefined)).toEqual([])
        await runRound(w, "terminal-held-next-round", reader, [branch])
        const nextRows = cleanupRows(w.workdir).filter((row) => row.run === "terminal-held-next-round")
        expect(nextRows.filter((row) => row.result === "skipped-held")).toHaveLength(1)
        expect(listCloseRequests(w.workdir)).toEqual([])
        await runRound(w, "terminal-released", async () => [], [branch])
        const released = cleanupRows(w.workdir).filter((row) => row.run === "terminal-released")
        expect(released.filter((row) => row.result === "filed")).toHaveLength(1)
        expect(released).toContainEqual(expect.objectContaining({ result: "closed", path: w.env }))
      } else if (evidence === "reader-failure" || evidence === "reader-undefined") {
        expect(listCloseRequests(w.workdir)).toEqual([])
        expect(filed).toEqual([])
        expect(skipped).toEqual([])
        expect(rows).toContainEqual(
          expect.objectContaining({ result: "file-failed", why: expect.stringContaining("reader unavailable") }),
        )
      } else {
        // late-held: the request files, then the live-use refusal keeps it standing bounded (#41802).
        if (evidence === "late-held") expect(listCloseRequests(w.workdir)).toHaveLength(1)
        else expect(listCloseRequests(w.workdir)).toEqual([])
        expect(filed).toHaveLength(1)
        expect(skipped).toEqual([])
        expect(rows).toContainEqual(
          expect.objectContaining({ result: evidence === "late-held" ? "kept" : "closed", path: w.env }),
        )
        if (evidence === "late-held") {
          const kept = rows.find((row) => row.result === "kept")
          expect(kept?.why).toContain(holder)
          expect(kept?.why).toContain("no locked close attempted")
          expect(kept?.why).toContain("close refused 1 of 3")
          expect(rows.filter((row) => row.result === "closed")).toEqual([])
        }
      }
    } finally {
      readBranchHistory.mockResolvedValue({ history: undefined })
    }
  },
)

it("reads past unreadable head requests and consumes a valid later request in one pass", async () => {
  const w = await world()
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const valid = closeRequestFile(w.workdir, w.env)
  const requestsDir = dirname(valid)
  mkdirSync(requestsDir, { recursive: true })
  // Eight unreadable files sort before the valid request: the old slice(0, ENVIRONMENT_BATCH) would fill on them.
  for (let index = 0; index < 8; index++) {
    writeFileSync(join(requestsDir, `a-malformed-${index}.json`), "not json")
  }
  writeCloseRequest(w.workdir, {
    name: "env-valid",
    path: w.env,
    requester: "@dev/luna2",
    uid,
    at: new Date().toISOString(),
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
  })
  expect(existsSync(valid)).toBe(true)
  // The premise the row rests on (28836 cto GO fold-in): the valid request must
  // sort AFTER the eight unreadable files, or a first-ENVIRONMENT_BATCH slice
  // would fill on them even on the old code and the row would prove nothing.
  expect(listCloseRequests(w.workdir).at(-1), "the valid request is the last sorted entry").toBe(valid)
  await runRound(w, "cleanup-unreadable-head")
  const manualClose = vi.mocked(closeEnvironment).mock.calls.findLast((call) => call[0] === w.env)
  expect(manualClose?.[1], "a manual noRehome request has no automatic custody policy").not.toHaveProperty(
    "componentCustody",
  )

  expect(existsSync(valid), "the valid later request is consumed in one pass").toBe(false)
  for (let index = 0; index < 8; index++) {
    expect(existsSync(join(requestsDir, `a-malformed-${index}.json`)), "an unreadable request stays standing").toBe(
      true,
    )
  }
  const rows = cleanupRows(w.workdir)
  expect(
    rows.some((row) => row.result === "closed"),
    JSON.stringify(rows),
  ).toBe(true)
})

it.each([
  { scenario: "oldest request beyond eight newer filenames", newerAt: "2026-10-15T00:00:01.000Z", olderFirst: true },
  { scenario: "filename tie-break for equal request times", newerAt: "2026-10-15T00:00:00.000Z", olderFirst: false },
])("closes the whole cheap backlog in one round, oldest first, using $scenario", async ({ newerAt, olderFirst }) => {
  const w = await world()
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const request = (path: string, at: string) =>
    writeCloseRequest(w.workdir, {
      name: path.split("/").at(-1)!,
      path,
      requester: "@dev/2",
      uid,
      at,
      intent: "close",
      predicate: "direct-admission",
      options: { noRehome: true },
      head: w.head,
    }).file
  const older = request(w.env, "2026-10-15T00:00:00.000Z")
  const newer: string[] = []
  for (let index = 0; index < 8; index++) {
    const path = join(w.repo, ".bays", `a-newer-${index}`)
    await w.git(["worktree", "add", "--quiet", "--detach", path, "HEAD"])
    request(path, newerAt)
    newer.push(path)
  }
  // All eight newer names precede the old intent, so sorting only the selected batch cannot pass this case.
  expect(listCloseRequests(w.workdir).at(-1)).toBe(older)
  await runRound(w, "cleanup-request-order")
  // #41802 (@cto a842a026): one close per round left 62 requests standing on the live queue; nine cheap closes now
  // all land inside the round's budget, in request order (the independent sweep may close other targets).
  const expectedClosed = olderFirst ? [w.env, ...newer] : [...newer, w.env]
  const closed = cleanupRows(w.workdir).filter((row) => row.result === "closed" && row.request !== undefined)
  expect(closed.map((row) => row.path)).toEqual(expectedClosed)
  expect(listCloseRequests(w.workdir)).toEqual([])
  expect(cleanupRows(w.workdir).filter((row) => row.result === "deferred")).toEqual([])
})

/** Writes `count` close requests for fresh registered environments, oldest first. */
async function backlog(w: Awaited<ReturnType<typeof world>>, count: number): Promise<readonly string[]> {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const paths: string[] = []
  for (let index = 0; index < count; index++) {
    const path = join(w.repo, ".bays", `backlog-${index}`)
    await w.git(["worktree", "add", "--quiet", "--detach", path, "HEAD"])
    writeCloseRequest(w.workdir, {
      name: `backlog-${index}`,
      path,
      requester: "@dev/2",
      uid,
      at: `2026-12-07T00:00:0${index}.000Z`,
      intent: "close",
      predicate: "direct-admission",
      options: { noRehome: true },
      head: w.head,
    })
    paths.push(path)
  }
  return paths
}

/**
 * @failure The round started one locked close per run however cheap, so 62 standing requests on the live queue (oldest
 *   00:38 PST) never drained while every round re-deferred them as "cap" (hh #41802).
 * @level l2
 * @consumer Yrd post-merge environment cleanup (consumeCloseRequests)
 */
it("closes a backlog of five cheap requests in one round", async () => {
  const w = await world()
  const paths = await backlog(w, 5)

  await runRound(w, "cleanup-budget-backlog")

  const closed = cleanupRows(w.workdir).filter((row) => row.result === "closed" && row.request !== undefined)
  expect(closed.map((row) => row.path)).toEqual(paths)
  expect(listCloseRequests(w.workdir)).toEqual([])
})

it("starts no close once the round's close budget is spent, and leaves those requests standing", async () => {
  const w = await world()
  const paths = await backlog(w, 4)
  const realNow = Date.now.bind(Date)
  let offset = 0
  const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset)
  // Each fake close costs six minutes of wall time: the first two start inside ten minutes, the third would not.
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    offset += 6 * 60_000
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "cleanup-budget-spent")
  } finally {
    now.mockRestore()
    vi.mocked(closeEnvironment).mockReset()
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }

  const rows = cleanupRows(w.workdir).filter((row) => row.request !== undefined)
  expect(rows.filter((row) => row.result === "closed").map((row) => row.path)).toEqual(paths.slice(0, 2))
  const deferred = rows.filter((row) => row.result === "deferred")
  expect(deferred.map((row) => row.path)).toEqual(paths.slice(2))
  expect(deferred.every((row) => String(row.why).startsWith("budget:"))).toBe(true)
  expect(listCloseRequests(w.workdir)).toEqual(paths.slice(2).map((path) => closeRequestFile(w.workdir, path)))
})

// #42288 (@cto 5a0b784d): a pass cut short must resume after what it already tried, never from the top. A request
// refused and kept stood at the front by its original time, so every pass spent its budget on the same rows and the
// untried ones behind them were never reached: the standing count never fell.
it("tries untried requests before re-trying ones a pass refused and kept, so the backlog falls across passes", async () => {
  const w = await world()
  const paths = await backlog(w, 4)
  const refusing = new Set(paths.slice(0, 2))
  const realNow = Date.now.bind(Date)
  let offset = 0
  const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset)
  const attempted: string[][] = [[], []]
  let pass = 0
  // Each close costs six minutes, so a ten-minute budget starts two closes a pass. The first two always refuse.
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    offset += 6 * 60_000
    attempted[pass]?.push(path)
    if (refusing.has(path)) {
      throw new envCommands.IncompleteCensusError(
        "fixture census unreadable",
        { reader: { pid: 1, uid: 1, euid: 1 }, complete: false, unreadable: [], mechanism: "proc", rows: [] } as never,
        "fixture census unreadable",
      )
    }
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "rotate-first")
    expect(listCloseRequests(w.workdir)).toHaveLength(4)
    pass = 1
    offset += 60_000
    await runRound(w, "rotate-second")
  } finally {
    now.mockRestore()
    vi.mocked(closeEnvironment).mockReset()
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }
  // The first pass spends its consumer budget on the two refusing rows at the front.
  expect(attempted[0]?.slice(0, 2)).toEqual(paths.slice(0, 2))
  // The second pass reaches the two it never tried, and closes them.
  expect(attempted[1]?.slice(0, 2)).toEqual(paths.slice(2))
  expect(listCloseRequests(w.workdir)).toEqual(paths.slice(0, 2).map((path) => closeRequestFile(w.workdir, path)))
})

// #42288 (@cto 5a0b784d): the catch-up cut short by the service's stop, then relaunched, resumes after the row it tried
// and closes the rest; the remaining count falls across lifetimes instead of starting from the top.
it("a pass stopped mid-way and relaunched resumes after the row it tried, and the remaining count falls", async () => {
  const w = await world()
  const paths = await backlog(w, 3)
  const stop = new AbortController()
  const attempted: string[] = []
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    attempted.push(path)
    if (path === paths[0]) {
      // The first lifetime's only close refuses, and the service is told to stop while it runs.
      stop.abort()
      throw new envCommands.IncompleteCensusError(
        "fixture census unreadable",
        { reader: { pid: 1, uid: 1, euid: 1 }, complete: false, unreadable: [], mechanism: "proc", rows: [] } as never,
        "fixture census unreadable",
      )
    }
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "lifetime-one", undefined, [], stop.signal)
    expect(listCloseRequests(w.workdir)).toHaveLength(3)
    const firstLifetime = attempted.length
    await runRound(w, "lifetime-two")
    // The relaunch starts with the rows the first lifetime never reached, not with the one it already tried.
    expect(attempted.slice(firstLifetime, firstLifetime + 2)).toEqual(paths.slice(1))
  } finally {
    vi.mocked(closeEnvironment).mockReset()
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }
  expect(listCloseRequests(w.workdir).length).toBeLessThan(3)
  expect(listCloseRequests(w.workdir)).not.toContain(closeRequestFile(w.workdir, paths[1]!))
  expect(listCloseRequests(w.workdir)).not.toContain(closeRequestFile(w.workdir, paths[2]!))
})

// #42288: the startup catch-up yields to a round's cleanup between closes, exactly as it stops for the service's stop;
// the requests it did not reach stay filed for the pass that resumes it.
it("a catch-up told to yield mid-close starts no further close, and leaves the rest filed", async () => {
  const w = await world()
  const paths = await backlog(w, 3)
  const yieldTo = new AbortController()
  const attempted: string[] = []
  let yielded = 0
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    attempted.push(path)
    yieldTo.abort()
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "catchup-yields", undefined, [], undefined, yieldTo.signal, () => yielded++)
  } finally {
    vi.mocked(closeEnvironment).mockReset()
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }
  // The close-request pass ran one close and yielded; the bounded cursor batch after it runs as it always does.
  expect(attempted[0]).toBe(paths[0])
  expect(listCloseRequests(w.workdir)).toEqual([paths[1]!, paths[2]!].map((path) => closeRequestFile(w.workdir, path)))
  expect(yielded, "the pass says it stopped early, so the catch-up is queued again").toBe(1)
})

// #42288 post-merge review 10f9038c: a yield that arrives during the last close leaves nothing standing, so the
// catch-up is finished and must not be queued again.
it("a catch-up told to yield during its last close says nothing about yielding", async () => {
  const w = await world()
  const paths = await backlog(w, 1)
  const yieldTo = new AbortController()
  let yielded = 0
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    yieldTo.abort()
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "catchup-finishes", undefined, [], undefined, yieldTo.signal, () => yielded++)
  } finally {
    vi.mocked(closeEnvironment).mockReset()
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }
  expect(listCloseRequests(w.workdir)).not.toContain(closeRequestFile(w.workdir, paths[0]!))
  expect(yielded, "nothing was left standing").toBe(0)
})

it("starts no close after the round is told to stop mid-close, and leaves the rest standing", async () => {
  const w = await world()
  const paths = await backlog(w, 3)
  const stop = new AbortController()
  vi.mocked(closeEnvironment).mockImplementationOnce(async (path, _options, callIo) => {
    stop.abort()
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })

  await runRound(w, "cleanup-budget-stopped", undefined, [], stop.signal)

  const rows = cleanupRows(w.workdir).filter((row) => row.request !== undefined)
  expect(rows.filter((row) => row.result === "closed").map((row) => row.path)).toEqual(paths.slice(0, 1))
  const deferred = rows.filter((row) => row.result === "deferred")
  expect(deferred.map((row) => row.path)).toEqual(paths.slice(1))
  expect(deferred.every((row) => String(row.why).startsWith("stopping:"))).toBe(true)
  expect(listCloseRequests(w.workdir)).toEqual(paths.slice(1).map((path) => closeRequestFile(w.workdir, path)))
})

it("clears fifteen gone tail intents after the cap using no further inventory, census or attempt", async () => {
  const w = await world()
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  for (const [index, path] of [
    w.env,
    ...Array.from({ length: 15 }, (_, n) => join(w.repo, ".bays", `gone-${n}`)),
  ].entries()) {
    writeCloseRequest(w.workdir, {
      intent: "close",
      name: path.split("/").at(-1)!,
      path,
      requester: "@dev/3",
      uid,
      at: new Date(Date.UTC(2026, 9, 15, 0, 0, index)).toISOString(),
      predicate: "direct-admission",
      options: { noRehome: true },
      head: w.head,
    })
  }
  const inventory = vi.spyOn(envCommands, "environmentInventory")
  let inventoryAtAttempt = 0
  let censusAtAttempt = 0
  let attempts = 0
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    attempts++
    inventoryAtAttempt = inventory.mock.calls.length
    censusAtAttempt = vi.mocked(removely.inspectProcessCwds).mock.calls.length
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  // Only the consumer target is registered; no independent sweep close can add calls.
  try {
    const censusAfter = await runRound(w, "post-cap-local-tail")
    expect(listCloseRequests(w.workdir)).toEqual([])
    expect(cleanupRows(w.workdir).filter((row) => row.result === "already-removed")).toHaveLength(15)
    expect(attempts).toBe(1)
    expect(inventory.mock.calls.length).toBe(inventoryAtAttempt)
    expect(censusAfter).toBe(censusAtAttempt)
  } finally {
    inventory.mockRestore()
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }
})

it("attempts a seat's own request before older automatic filings, at the measured request times", async () => {
  const w = await world()
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const request = (
    path: string,
    at: string,
    ending?: { remote: string; queue: string; branch: string; event: string },
  ) =>
    writeCloseRequest(w.workdir, {
      intent: "close",
      name: path.split("/").at(-1)!,
      path,
      requester: ending === undefined ? "@dev/luna5" : "unknown",
      uid,
      at,
      predicate: "direct-admission",
      options: { noRehome: true },
      head: w.head,
      ...(ending === undefined ? {} : { ending }),
    }).file
  // Measured 2026-10-28 12:00 PDT on the live queue workdir: the round's filings for ended environments stood from
  // 09:14:49.891Z; @dev/luna5's env close request was filed at 18:44:58.154Z with 167 automatic requests ahead.
  // Each `at` is that file's real write time (mtime minus at was 0 s for every automatic file), not a stale stamp.
  const automatic: string[] = []
  for (const [index, at] of ["2026-10-28T09:14:49.891Z", "2026-10-28T09:14:50.465Z"].entries()) {
    const path = join(w.repo, ".bays", `a-ended-${index}`)
    await w.git(["worktree", "add", "--quiet", "--detach", path, "HEAD"])
    automatic.push(
      request(path, at, { remote: "origin", queue: "main", branch: `task/ended-${index}`, event: "e".repeat(40) }),
    )
  }
  const seat = request(w.env, "2026-10-28T18:44:58.154Z")
  await runRound(w, "cleanup-seat-request-first")
  const closed = cleanupRows(w.workdir).filter((row) => row.result === "closed" && row.request !== undefined)
  // #41802: the round's budget now covers all three; the seat's request still goes first, then the automatic class
  // oldest first.
  expect(closed.map((row) => row.path)).toEqual([
    w.env,
    join(w.repo, ".bays", "a-ended-0"),
    join(w.repo, ".bays", "a-ended-1"),
  ])
  expect(existsSync(seat)).toBe(false)
  expect(listCloseRequests(w.workdir)).toEqual([])
  expect(automatic.every((file) => !existsSync(file))).toBe(true)
})

it("drops gone and stale requests as cheap dispositions, then closes every valid one in order", async () => {
  const w = await world()
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const request = (path: string, at: string, head = w.head) =>
    writeCloseRequest(w.workdir, {
      name: path.split("/").at(-1)!,
      path,
      requester: "@dev/12",
      uid,
      at,
      intent: "close",
      predicate: "direct-admission",
      options: { noRehome: true },
      head,
    }).file

  for (let index = 0; index < 4; index++) {
    request(join(w.repo, ".bays", `a-gone-${index}`), `2026-10-15T00:00:00.00${index}Z`)
  }
  for (let index = 0; index < 2; index++) {
    const unregistered = join(w.repo, ".bays", `a-unregistered-${index}`)
    mkdirSync(unregistered, { recursive: true })
    request(unregistered, `2026-10-15T00:00:00.10${index}Z`)
  }
  for (let index = 0; index < 2; index++) {
    const staleHead = join(w.repo, ".bays", `a-stale-head-${index}`)
    await w.git(["worktree", "add", "--quiet", "--detach", staleHead, "HEAD"])
    request(staleHead, `2026-10-15T00:00:00.20${index}Z`, "0".repeat(40))
  }

  const valid = [w.env]
  for (let index = 1; index < 4; index++) {
    const path = join(w.repo, ".bays", `z-valid-${index}`)
    await w.git(["worktree", "add", "--quiet", "--detach", path, "HEAD"])
    valid.push(path)
  }
  for (const [index, path] of valid.entries()) {
    request(path, `2026-10-15T00:00:0${index + 1}.000Z`)
  }

  await runRound(w, "cleanup-uncharged-stale-head")
  const rows = cleanupRows(w.workdir)
  expect(rows.filter((row) => row.result === "already-removed")).toHaveLength(4)
  expect(rows.filter((row) => row.result === "stale")).toHaveLength(4)
  expect(rows.filter((row) => row.result === "closed" && row.request !== undefined).map((row) => row.path)).toEqual(
    valid,
  )
  expect(listCloseRequests(w.workdir)).toEqual([])
})

it.each(["held", "reader-failure", "reader-undefined"] as const)(
  "preserves the close allowance past an older live-use hold, with %s evidence",
  async (evidence) => {
    const w = await world()
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
    const held = join(w.repo, ".bays", "a-live-held")
    await w.git(["worktree", "add", "--quiet", "--detach", held, "HEAD"])
    const files = [held, w.env].map(
      (path, index) =>
        writeCloseRequest(w.workdir, {
          name: path.split("/").at(-1)!,
          path,
          requester: "unknown",
          uid,
          at: `2026-10-28T09:14:5${index}.000Z`,
          intent: "close",
          predicate: "direct-admission",
          options: { noRehome: true },
          head: w.head,
          ending: { remote: "origin", queue: "main", branch: `task/ended-${index}`, event: "e".repeat(40) },
        }).file,
    )
    // The real host's round-wide declared-cwd read omits slot leases; only the targeted read includes them.
    const reader = vi.fn(async (targetPath?: string) => {
      if (evidence === "reader-failure") throw new Error("fixture reader offline")
      if (evidence === "reader-undefined") throw undefined
      return targetPath === held ? [{ path: held, reason: "fixture slot lease" }] : []
    })
    const attempted: string[] = []
    const stage = vi.spyOn(closeRequests, "stageCloseRequest")
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      attempted.push(path)
      // Keep the real direct-close admission check: the fixture does not implement the allowance decision.
      await assertNoLiveEnvironmentUse(path, callIo)
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
    try {
      await runRound(w, "live-use-allowance", reader)
      const rows = cleanupRows(w.workdir).filter((row) => row.run === "live-use-allowance")
      const summary = rows.find((row) => row.consumer !== undefined)
      // #41802 (@cto 76a8ecde (b)): a live-use refusal leaves the environment in place and has no suppression of
      // its own, so the request STANDS bounded rather than retiring — the count never falls without a removal.
      const kept = rows.find((row) => row.path === held && row.request !== undefined)
      expect(existsSync(files[0]!)).toBe(true)
      if (evidence === "held") {
        expect(attempted).toEqual([w.env])
        expect(stage.mock.calls.map(([file]) => file)).toEqual(files)
        expect(kept).toMatchObject({
          result: "kept",
          why: expect.stringContaining("live use: fixture slot lease"),
        })
        expect(kept?.why).toContain("no locked close attempted")
        expect(kept?.why).toContain("close refused 1 of 3")
        // #41802 (a): the live-use row never reached the closer, so the summary counts one locked close, not two.
        expect(summary?.consumer).toEqual({ attempted: 1, closed: 1 })
        expect(listCloseRequests(w.workdir)).toEqual([files[0]])
      } else {
        // #41802: with no live-use reader neither close can be admitted; the budget lets the round try both.
        expect(attempted).toEqual([held, w.env])
        expect(stage.mock.calls.map(([file]) => file)).toEqual(files)
        expect(kept).toMatchObject({ result: "kept", why: expect.stringContaining("reader unavailable") })
        expect(kept?.why).toContain("close refused 1 of 3")
        expect(summary?.consumer).toEqual({ attempted: 2, closed: 0 })
        expect(listCloseRequests(w.workdir)).toEqual(files)
      }
    } finally {
      stage.mockRestore()
      vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
        callIo.stdout(JSON.stringify({ closed: path }))
        return 0
      })
    }
  },
)

it("lets a kept consumer request leave the independent sweep close available for another environment", async () => {
  const w = await world()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const eligible = join(w.repo, ".bays", "z-sweep-eligible")
  await w.git(["worktree", "add", "--quiet", "--detach", eligible, "HEAD"])
  writeCloseRequest(w.workdir, {
    name: "env-valid",
    path: w.env,
    requester: "@dev/12",
    uid,
    at: "2026-10-15T00:00:00.000Z",
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
  })
  const attempts: string[] = []
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    attempts.push(path)
    if (path === w.env) {
      throw new Error("private store kept", {
        cause: new PrivateStoreRefusalError("worktree removal would destroy a private submodule store"),
      })
    }
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "kept-request-independent-sweep")
  } finally {
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }
  const rows = cleanupRows(w.workdir).filter((row) => row.run === "kept-request-independent-sweep")
  expect(attempts).toEqual([w.env, eligible])
  expect(rows.some((row) => row.result === "kept" && row.path === w.env)).toBe(true)
  expect(rows.some((row) => row.result === "closed" && row.path === eligible)).toBe(true)
  expect(rows.some((row) => row.result === "closed" && row.path === w.env)).toBe(false)
  expect(existsSync(closeRequestFile(w.workdir, w.env))).toBe(true)
})

it("counts a refused sweep close as its route attempt and resumes at the next eligible row", async () => {
  const w = await world()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])
  const second = join(w.repo, ".bays", "z-second-sweep")
  await w.git(["worktree", "add", "--quiet", "-b", "task/second-sweep", second, "HEAD"])
  const attempts: string[] = []
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    attempts.push(path)
    if (path === w.env) {
      throw new Error("private store kept", {
        cause: new PrivateStoreRefusalError("worktree removal would destroy a private submodule store"),
      })
    }
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "sweep-refused-first")
    expect(attempts).toEqual([w.env])
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      attempts.push(path)
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
    await runRound(w, "sweep-next-row")
  } finally {
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }
  expect(attempts).toEqual([w.env, second])
  const rows = cleanupRows(w.workdir)
  expect(rows.some((row) => row.run === "sweep-refused-first" && row.result === "kept" && row.path === w.env)).toBe(
    true,
  )
  expect(rows.some((row) => row.run === "sweep-refused-first" && row.result === "closed")).toBe(false)
  expect(rows.some((row) => row.run === "sweep-next-row" && row.result === "closed" && row.path === second)).toBe(true)
})

it("rechecks a pending request next round after its HEAD moves during the first close", async () => {
  const w = await world()
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const request = (path: string, at: string) =>
    writeCloseRequest(w.workdir, {
      name: path.split("/").at(-1)!,
      path,
      requester: "@dev/12",
      uid,
      at,
      intent: "close",
      predicate: "direct-admission",
      options: { noRehome: true },
      head: w.head,
    }).file

  const second = join(w.repo, ".bays", "env-second-moved")
  await w.git(["worktree", "add", "--quiet", "--detach", second, "HEAD"])
  request(w.env, "2026-10-15T00:00:00.000Z")
  const secondFile = request(second, "2026-10-15T00:00:01.000Z")

  const attemptedPaths: string[] = []
  vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
    attemptedPaths.push(path)
    if (path === w.env) {
      const secondGit = testGitIn(second)
      writeFileSync(join(second, "moved.txt"), "moved\n")
      await secondGit(["add", "moved.txt"])
      await secondGit(["commit", "--quiet", "-m", "moved during first close"])
    }
    callIo.stdout(JSON.stringify({ closed: path }))
    return 0
  })
  try {
    await runRound(w, "cleanup-refresh-inventory-per-attempt")
    await runRound(w, "cleanup-refresh-inventory-next-round")
  } finally {
    vi.mocked(closeEnvironment).mockImplementation(async (path, _options, callIo) => {
      callIo.stdout(JSON.stringify({ closed: path }))
      return 0
    })
  }

  const rows = cleanupRows(w.workdir)
  const staleRows = rows.filter((row) => row.result === "stale")
  expect(staleRows.map((row) => row.path)).toEqual([second])
  expect(String(staleRows[0]?.why)).toContain(`registered HEAD moved from ${w.head} to `)
  expect(existsSync(secondFile)).toBe(false)
  expect(attemptedPaths).not.toContain(second)
  expect(rows.filter((row) => row.result === "closed").map((row) => row.path)).toEqual([w.env])
})

it("gives the consumer its budget and the sweep its own attempt while the sweep cursor progresses", async () => {
  const w = await world()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  const eligible = join(w.repo, ".bays", "z-eligible-unrecorded")
  await w.git(["worktree", "add", "--quiet", "--detach", eligible, "HEAD"])
  const secondEligible = join(w.repo, ".bays", "z-second-eligible")
  await w.git(["worktree", "add", "--quiet", "--detach", secondEligible, "HEAD"])
  const pending = join(w.repo, ".bays", "env-pending")
  await w.git(["worktree", "add", "--quiet", "--detach", pending, "HEAD"])
  writeCloseRequest(w.workdir, {
    name: "env-valid",
    path: w.env,
    requester: "@dev/12",
    uid,
    at: "2026-10-15T00:00:00.000Z",
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
  })
  writeCloseRequest(w.workdir, {
    name: "env-pending",
    path: pending,
    requester: "@dev/12",
    uid,
    at: "2026-10-15T00:00:01.000Z",
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
  })
  const cleanup = createEnvironmentCleanup()
  const runCleanupRound = async (run: string) => {
    const census = vi
      .spyOn(removely, "inspectProcessCwds")
      .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
    const config: QueueConfig = {
      target: { remote: "origin", branch: "main" },
      archiveAfter: "never",
      revertGuard: "observe",
      ignore: [],
      checks: [],
      notify: [],
      health: { stallAfterMs: 0, declared: false },
      blob: w.head,
    }
    try {
      await cleanup({
        repo: w.repo,
        git: w.git,
        config,
        workdir: w.workdir,
        io: {
          localBranchProtections: null,
          cwd: w.repo,
          stdout: () => {},
          stderr: () => {},
        },
        selection: w.git.selection,
        outcome: { run, log: join(w.workdir, "journal.jsonl"), merged: [], target: w.head } as never,
      })
    } finally {
      census.mockRestore()
    }
  }
  // Point the persisted cursor directly at `z-eligible-unrecorded` before round 1.
  const statePath = join(w.workdir, "state", "yrd", "environment-cleanup.json")
  mkdirSync(dirname(statePath), { recursive: true })
  writeFileSync(
    statePath,
    `${JSON.stringify({
      cursorEnv: "z-eligible-unrecorded",
      runId: "seed",
      at: "2026-10-18T00:00:00.000Z",
      reported: {},
    })}\n`,
  )
  await runCleanupRound("round-1-closes-request")
  const stateAfterRound1 = JSON.parse(readFileSync(statePath, "utf8")) as {
    cursorEnv: string
    reported: Record<string, string>
  }
  expect(stateAfterRound1.cursorEnv).toBe("z-second-eligible")
  const round1Rows = cleanupRows(w.workdir).filter((row) => row.run === "round-1-closes-request")
  expect(round1Rows.filter((row) => row.result === "closed").map((row) => row.path)).toEqual([w.env, pending, eligible])
  expect(listCloseRequests(w.workdir)).toEqual([])

  await runCleanupRound("round-2-closes-eligible-unrecorded")
  const round2Rows = cleanupRows(w.workdir).filter((row) => row.run === "round-2-closes-eligible-unrecorded")
  expect(round2Rows.filter((row) => row.result === "closed").map((row) => row.path)).toEqual([secondEligible])
  expect(listCloseRequests(w.workdir)).toEqual([])
})

it("stops the general sweep cursor on the second eligible row after one sweep removal", async () => {
  const w = await world()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])
  const second = join(w.repo, ".bays", "z-second-eligible")
  await w.git(["worktree", "add", "--quiet", "--detach", second, "HEAD"])
  const third = join(w.repo, ".bays", "z-third-eligible")
  await w.git(["worktree", "add", "--quiet", "--detach", third, "HEAD"])

  await runRound(w, "sweep-stops-on-second-eligible")
  const rows = cleanupRows(w.workdir).filter((row) => row.run === "sweep-stops-on-second-eligible")
  expect(rows.filter((row) => row.result === "closed").map((row) => row.path)).toEqual([w.env])
  const yielded = rows.filter(
    (row) => row.result === "kept" && row.why === "eligible; yielding to the next queue round before removal",
  )
  expect(yielded.map((row) => row.path)).toEqual([second])
  const statePath = join(w.workdir, "state", "yrd", "environment-cleanup.json")
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { cursorEnv: string }
  expect(state.cursorEnv).toBe("z-second-eligible")
})

it("leaves the general sweep's recorded reason in place when the terminal filing pass sees an unrecorded row", async () => {
  const w = await world()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])
  await w.git(["branch", "task/env-valid", "HEAD"])
  const envGit = testGitIn(w.env)
  await envGit(["checkout", "--quiet", "task/env-valid"])
  writeFileSync(join(w.env, "untracked.txt"), "dirty\n")
  await runRound(w, "round-1-sweep-records-dirty")
  const statePath = join(w.workdir, "state", "yrd", "environment-cleanup.json")
  const afterSweep = JSON.parse(readFileSync(statePath, "utf8")) as { reported: Record<string, string> }
  expect(afterSweep.reported[w.env]).toContain("dirty root/components")

  const reqEnv = join(w.repo, ".bays", "z-req-env")
  await w.git(["worktree", "add", "--quiet", "--detach", reqEnv, "HEAD"])
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this cleanup case needs a real unix uid")
  writeCloseRequest(w.workdir, {
    name: "z-req-env",
    path: reqEnv,
    requester: "@dev/12",
    uid,
    at: "2026-10-15T00:00:00.000Z",
    intent: "close",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: w.head,
  })
  const census = vi
    .spyOn(removely, "inspectProcessCwds")
    .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
  const config: QueueConfig = {
    target: { remote: "origin", branch: "main" },
    archiveAfter: "never",
    revertGuard: "observe",
    ignore: [],
    checks: [],
    notify: [],
    health: { stallAfterMs: 0, declared: false },
    blob: w.head,
  }
  try {
    readBranchHistory.mockResolvedValue({
      ref: "refs/yrd/changes/task/env-valid",
      history: { state: { status: "merged", commit: w.head, tip: "b".repeat(40) }, events: [] },
    } as never)
    await createEnvironmentCleanup()({
      repo: w.repo,
      git: w.git,
      config,
      workdir: w.workdir,
      io: {
        localBranchProtections: null,
        cwd: w.repo,
        stdout: () => {},
        stderr: () => {},
      },
      selection: w.git.selection,
      outcome: {
        run: "round-2-merged-catchup",
        log: join(w.workdir, "journal.jsonl"),
        merged: ["task/env-valid"],
        target: w.head,
      } as never,
    })
  } finally {
    readBranchHistory.mockResolvedValue({ history: undefined })
    census.mockRestore()
  }
  const afterCatchup = JSON.parse(readFileSync(statePath, "utf8")) as { reported: Record<string, string> }
  expect(afterCatchup.reported[w.env]).not.toContain("opening lifetime unrecorded")
  expect(afterCatchup.reported[w.env]).toContain("dirty root/components")
  const round2KeepUnrecorded = cleanupRows(w.workdir).filter(
    (row) => row.run === "round-2-merged-catchup" && row.path === w.env && row.why === "opening lifetime unrecorded",
  )
  expect(round2KeepUnrecorded).toEqual([])
})

it("keeps an environment with a corrupt opening record by name and never treats it as eligible", async () => {
  const w = await world()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])
  const envGit = testGitIn(w.env)
  const gitDir = (await envGit(["rev-parse", "--absolute-git-dir"])).trim()
  const recordPath = join(gitDir, "yrd-open.json")
  writeFileSync(recordPath, "{corrupt json\n")

  await runRound(w, "corrupt-opening-record")
  const rows = cleanupRows(w.workdir).filter((row) => row.run === "corrupt-opening-record")
  expect(rows.filter((row) => row.result === "closed")).toEqual([])
  const kept = rows.find((row) => row.result === "kept" && row.path === w.env)
  expect(String(kept?.why)).toContain(`opening record unreadable at ${recordPath}: `)
})

it("keeps an environment whose opening record becomes unreadable or standing before the final pre-close re-read", async () => {
  const w = await world()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])
  const envGit = testGitIn(w.env)
  const gitDir = (await envGit(["rev-parse", "--absolute-git-dir"])).trim()
  const recordPath = join(gitDir, "yrd-open.json")
  // On the first census read (round start), yrd-open.json is absent; on the second census read
  // (freshHolder at line 1185, right before the final pre-close re-read), write a corrupt yrd-open.json.
  let censusCalls = 0
  const census = vi.spyOn(removely, "inspectProcessCwds").mockImplementation(async () => {
    censusCalls++
    if (censusCalls === 2) {
      writeFileSync(recordPath, "{corrupt json before close\n")
    }
    return { complete: true, unreadable: [], mechanism: "proc", rows: [] }
  })
  const config: QueueConfig = {
    target: { remote: "origin", branch: "main" },
    archiveAfter: "never",
    revertGuard: "observe",
    ignore: [],
    checks: [],
    notify: [],
    health: { stallAfterMs: 0, declared: false },
    blob: w.head,
  }
  try {
    await createEnvironmentCleanup()({
      repo: w.repo,
      git: w.git,
      config,
      workdir: w.workdir,
      io: {
        localBranchProtections: null,
        cwd: w.repo,
        stdout: () => {},
        stderr: () => {},
      },
      selection: w.git.selection,
      outcome: { run: "corrupt-on-reread", log: join(w.workdir, "journal.jsonl"), merged: [], target: w.head } as never,
    })
  } finally {
    census.mockRestore()
  }
  const rows = cleanupRows(w.workdir).filter((row) => row.run === "corrupt-on-reread")
  expect(rows.filter((row) => row.result === "closed")).toEqual([])
  const kept = rows.find((row) => row.result === "kept" && row.path === w.env)
  expect(String(kept?.why)).toContain(`opening record unreadable at ${recordPath}: `)
})

it("re-evaluates sweep custody refusals every round without caching stale borrower verdicts (#32881)", async () => {
  const w = await world()
  const subRoot = mkdtempSync(join(tmpdir(), "yrd-cleanup-32881-sub-"))
  roots.push(subRoot)
  const subSeed = join(subRoot, "sub-seed")
  const subBare = join(subRoot, "sub.git")
  mkdirSync(subSeed, { recursive: true })
  const seedGit = testGitIn(subSeed)
  await seedGit(["init", "--quiet", "--initial-branch=main"])
  await seedGit(["config", "user.email", "cleanup@yrd.test"])
  await seedGit(["config", "user.name", "yrd"])
  writeFileSync(join(subSeed, "sub.txt"), "sub\n")
  await seedGit(["add", "sub.txt"])
  await seedGit(["commit", "--quiet", "-m", "seed sub"])
  await seedGit(["clone", "--quiet", "--bare", subSeed, subBare])

  await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", subBare, "packages/sub"])
  await w.git(["commit", "--quiet", "-m", "add packages/sub"])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["remote", "add", "origin", w.repo])
  await w.git(["fetch", "--quiet", "origin", "main"])

  const envGit = testGitIn(w.env)
  await envGit(["reset", "--hard", head])
  await envGit(["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"])
  const envSubGit = testGitIn(join(w.env, "packages/sub"))
  const envSubGitDir = resolve(join(w.env, "packages/sub"), (await envSubGit(["rev-parse", "--git-dir"])).trim())

  const borrower = join(w.repo, ".bays", "z-borrower")
  await w.git(["worktree", "add", "--quiet", "--detach", borrower, head])
  const borrowerGit = testGitIn(borrower)
  await borrowerGit(["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"])
  const borrowerSubGit = testGitIn(join(borrower, "packages/sub"))
  const borrowerSubGitDir = resolve(
    join(borrower, "packages/sub"),
    (await borrowerSubGit(["rev-parse", "--git-dir"])).trim(),
  )
  const borrowerAlternates = join(borrowerSubGitDir, "objects", "info", "alternates")
  mkdirSync(dirname(borrowerAlternates), { recursive: true })
  writeFileSync(borrowerAlternates, `${join(envSubGitDir, "objects")}\n`)
  // Keep borrower itself inside the 24h opening grace so only w.env is a sweep candidate.
  const borrowerGitDir = (await borrowerGit(["rev-parse", "--absolute-git-dir"])).trim()
  writeFileSync(
    join(borrowerGitDir, "yrd-open.json"),
    JSON.stringify({ version: 1, lifetime: "job", at: new Date().toISOString() }),
  )

  const cleanup = createEnvironmentCleanup()
  const census = vi
    .spyOn(removely, "inspectProcessCwds")
    .mockResolvedValue({ complete: true, unreadable: [], mechanism: "proc", rows: [] })
  const config: QueueConfig = {
    target: { remote: "origin", branch: "main" },
    archiveAfter: "never",
    revertGuard: "observe",
    ignore: [],
    checks: [],
    notify: [],
    health: { stallAfterMs: 0, declared: false },
    blob: head,
  }
  const invoke = (run: string) =>
    cleanup({
      repo: w.repo,
      git: w.git,
      config,
      workdir: w.workdir,
      io: { localBranchProtections: null, cwd: w.repo, stdout: () => {}, stderr: () => {} },
      selection: w.git.selection,
      outcome: { run, log: join(w.workdir, "journal.jsonl"), merged: [], target: head } as never,
    })

  try {
    // Round 1 & Round 2 while borrower exists: both rounds end in the same GitSuper borrower refusal
    // (change-only reporting logs the identical reason on Round 1 and retains it in state on Round 2).
    await invoke("borrower-round-1")
    await invoke("borrower-round-2")
    const r1 = cleanupRows(w.workdir).find((row) => row.run === "borrower-round-1" && row.path === w.env)
    const r2Summary = cleanupRows(w.workdir).find((row) => row.run === "borrower-round-2" && row.kept !== undefined)
    const stateAfterR2 = JSON.parse(
      readFileSync(join(w.workdir, "state", "yrd", "environment-cleanup.json"), "utf8"),
    ) as { reported: Record<string, string> }
    expect(r1?.result).toBe("kept")
    expect(String(r1?.why)).toContain("borrowed by")
    expect(r2Summary).toMatchObject({ closed: 0, kept: 2 })
    expect(stateAfterR2.reported[w.env]).toBe(`kept\0${String(r1?.why)}`)

    // Clear the borrower alternate: nothing inside w.env's own index, refs, packed-refs or logs/HEAD changes,
    // so the old narrow cache stayed stale and kept re-throwing "borrowed by" instead of closing w.env.
    rmSync(borrowerAlternates)
    await invoke("borrower-cleared-round-3")
    const r3 = cleanupRows(w.workdir).filter((row) => row.run === "borrower-cleared-round-3")
    expect(
      r3.some((row) => row.result === "closed" && row.path === w.env),
      JSON.stringify(r3),
    ).toBe(true)
  } finally {
    census.mockRestore()
  }
})
