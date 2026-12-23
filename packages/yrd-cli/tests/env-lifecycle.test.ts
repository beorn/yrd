/**
 * @reach fs-walk <fixture-only: temporary repositories, bare remotes and retained worktrees>
 * @failure A fresh environment ignored its commit's setup or ran it before
 *          dependencies existed; closing an unsafe environment discarded work.
 * @level   l2 (real bare remote and real retained Git worktree)
 * @consumer every seat opening a fresh environment through `yrd env open`
 */

import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import * as fsPromises from "node:fs/promises"
import { basename, dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as removely from "removely"
import { inspectCheckoutGitMetadata, verifyRetainedEntry, worktreeHomeRoot } from "git-super"
import {
  changeInput,
  changesRef,
  createEventStore,
  freshWorktree,
  previewCloneKey,
  previewSubjectPrefix,
  readEventQueue,
  readStatus,
} from "@yrd/queue-core"
import { openEvents } from "gitomic/events"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { gitSuperExecution } from "../../yrd-queue-core/src/verifying.ts"
import { reconstructibleFromMain } from "../../yrd-queue-core/src/git.ts"
import { runYrdProcess } from "../src/cli.ts"
import { useFixtureService } from "./support/yrd-entry.ts"
import { createProcess } from "@yrd/process"
import { readBranchProtections, retentionOf, type WorktreeRemovalProof } from "../src/branch-retirement.ts"
import { closeEnvironment, retainedBudgetSeconds, retainedDeadlineAt, seededOrder } from "../src/env-commands.ts"
import { censusRetainedStores } from "../src/retained-census.ts"
import {
  custodyOwner,
  custodyStoreUniverse,
  envCustodyRef,
  findEnvCustodyGroup,
  readCustodyCensus,
  sweepCustodyStores,
  type GitAt,
} from "../src/env-custody-ref.ts"
import * as publicCli from "../src/index.ts"
import {
  admitEnvironmentClose,
  assertNoLiveEnvironmentUse,
  environmentCwdHolder,
  environmentFdHolder,
  provenVanished,
} from "../src/env-close-holders.ts"
import {
  CloseRequestAlreadyStandsError,
  closeRequestFile,
  closeRequestsDirectory,
  listCloseRequests,
  readCloseRequest,
  requesterOf,
  writeCloseRequest,
} from "../src/env-close-requests.ts"
import { workdirOf } from "../src/workdir.ts"
import { environmentProvenance } from "../src/env-cleanup-provenance.ts"
import { readEnvOpenRecord, writeEnvOpenRecord } from "../src/env-open-record.ts"
import type { YrdCliIO } from "../src/types.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

// A spy cannot replace a binding of an installed ESM package's namespace (standalone CI), so the seam is a module mock.
//
// 33659: BOTH census seams are mocked. The cleanup and close paths read `inspectProcessCwds`, a different export
// from the `inspectProcessCensus` this file wrapped first, so `...actual` handed the real one through and the
// in-process lifecycle tests read the caller host's process table while the comment below claimed they did not —
// which reds them on any host whose pids the caller cannot read, on unmodified main. A test that needs a REAL
// holder overrides explicitly (see the `caller child` arm; a cwds holder fixture gets the real export with
// `vi.importActual("removely")` the way `realProcessCensus` does above), and a default stub cannot hide a missing
// holder: the arms that assert a refusal fail loudly instead.
vi.mock("removely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("removely")>()
  return {
    ...actual,
    inspectProcessCensus: vi.fn(actual.inspectProcessCensus),
    inspectProcessCwds: vi.fn(actual.inspectProcessCwds),
  }
})
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, unlink: vi.fn(actual.unlink) }
})

let branchHistoryAcquisitions = 0
let queueValidations = 0
vi.mock("@yrd/queue-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@yrd/queue-core")>()
  return {
    ...actual,
    readEventQueue: async (...args: Parameters<typeof actual.readEventQueue>) => {
      queueValidations++
      return actual.readEventQueue(...args)
    },
    createEventStore: (...args: Parameters<typeof actual.createEventStore>) => {
      const store = actual.createEventStore(...args)
      const fetchRefs = store.backend.fetchRefs
      return {
        ...store,
        backend: {
          ...store.backend,
          ...(fetchRefs && {
            fetchRefs: async (...fetchArgs: Parameters<typeof fetchRefs>) => {
              const rawRefs = fetchArgs[1]
              const refs = typeof rawRefs === "string" ? [rawRefs] : rawRefs
              if (refs.some((ref) => ref.includes("/changes/"))) branchHistoryAcquisitions++
              return fetchRefs(...fetchArgs)
            },
          }),
        },
      }
    },
  }
})

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
// oxlint-disable-next-line react-hooks/rules-of-hooks -- a vitest fixture, not a React hook
useFixtureService()

const roots: string[] = []
const realProcessCensus = (await vi.importActual<typeof import("removely")>("removely")).inspectProcessCensus
const processCensus = vi.mocked(removely.inspectProcessCensus)
const processCwds = vi.mocked(removely.inspectProcessCwds)
// Non-holder lifecycle rows inject this external boundary; host process churn is not their subject.
beforeEach(async () => {
  processCwds.mockResolvedValue({ mechanism: "proc", complete: true, rows: [], unreadable: [] })
  if (process.platform !== "linux") return
  const observed = await realProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
  processCensus.mockResolvedValue({
    ...observed,
    rows: [],
    coverage: { ...observed.coverage, complete: true, unreadable: [] },
  })
})
afterEach(() => {
  processCensus.mockReset()
  processCwds.mockReset()
  vi.unstubAllEnvs()
})

/** Scope real kernel observations to the native fixture; missing expected PIDs fail loudly. */
function fixtureCensus(census: removely.ProcessCensus<"same-uid">, pids: readonly number[]) {
  for (const pid of pids) {
    if (!census.rows.some((row) => row.pid === pid)) throw new Error(`fixture process ${pid} missing from real census`)
  }
  const unreadable = (census.coverage.unreadable ?? []).filter((row) => pids.includes(row.pid))
  return {
    ...census,
    rows: census.rows.filter((row) => pids.includes(row.pid)),
    coverage: { ...census.coverage, unreadable, complete: unreadable.length === 0 },
  }
}
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

function capture(cwd: string): Readonly<{ io: YrdCliIO; stderr(): string; stdout(): string }> {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      localBranchProtections: null,
      color: false,
      cwd,
      stderr: (text) => void (stderr += text),
      stdout: (text) => void (stdout += text),
    },
    stderr: () => stderr,
    stdout: () => stdout,
  }
}

/** The path a close prints after "retained environment removal proof", read once the close has run (34787). */
function captureRemovalProof(run: ReturnType<typeof capture>): () => string {
  return () => {
    const line = run
      .stderr()
      .split("\n")
      .find((text) => text.startsWith("retained environment removal proof "))
    if (line === undefined) throw new Error(`no removal proof line in close stderr:\n${run.stderr()}`)
    return line.slice("retained environment removal proof ".length).trim()
  }
}

/** The manifest of a retained copy, or a loud failure: every row that calls this needs the copy to exist. */
function retainedManifestIn(proof: WorktreeRemovalProof): string {
  const retention = retentionOf(proof)
  if (retention?.kind !== "retained") throw new Error(`row needs a retained copy: ${JSON.stringify(retention)}`)
  return retention.manifest
}

async function openEnvironment(cwd: string, commit: string): Promise<Readonly<{ path: string; head: string }>> {
  const run = capture(cwd)
  expect(
    await runYrdProcess(["bun", "yrd", "env", "open", commit, "--json", "--expires", "1d"], run.io),
    run.stderr(),
  ).toBe(0)
  expect(JSON.parse(run.stdout())).toMatchObject({ base: commit, head: commit })
  expect(run.stderr()).not.toMatch(/reus/iu)
  return JSON.parse(run.stdout()) as { path: string; head: string }
}

/**
 * An environment on its own issue branch, as `yrd env open <commit> --bay <bay>` makes it. The real worktree preserve
 * writes only to that attached branch and refuses a detached HEAD (33557, @cto 0576f4ca), so every row that proves
 * yrd's handling of a SUCCESSFUL preserve opens its environment this way.
 */
/**
 * #38198: `env close` keeps no copy when every head is published and the worktree is clean, so a row whose subject IS
 * the retained copy must open an environment that holds work found nowhere else. An attached branch with one
 * unpublished commit is the ordinary author environment: close is clean with it (34764 keeps attached root commits),
 * and the copy then holds something only that copy can lose. Opened per row, so each fixture gets its own bay.
 */
async function openUnpublishedEnvironment(cwd: string, bay: string): Promise<Readonly<{ path: string; head: string }>> {
  const opened = await openAttachedEnvironment(cwd, (await gitIn(cwd)(["rev-parse", "HEAD"])).trim(), bay)
  const git = gitIn(opened.path)
  writeFileSync(join(opened.path, "unpublished-work.txt"), "only this environment holds it\n")
  await git(["-c", "user.email=env-open@yrd.test", "-c", "user.name=yrd", "add", "unpublished-work.txt"])
  await git([
    "-c",
    "user.email=env-open@yrd.test",
    "-c",
    "user.name=yrd",
    "commit",
    "--quiet",
    "-m",
    "unpublished author work",
  ])
  return { path: opened.path, head: (await git(["rev-parse", "HEAD"])).trim() }
}

async function openAttachedEnvironment(
  cwd: string,
  commit: string,
  bay: string,
): Promise<Readonly<{ path: string; branch: string }>> {
  const run = capture(cwd)
  expect(
    await runYrdProcess(["bun", "yrd", "env", "open", "--bay", bay, "--json", "--expires", "1d"], run.io),
    run.stderr(),
  ).toBe(0)
  const opened = JSON.parse(run.stdout()) as { path: string; branch: string; head: string }
  expect(opened.head).toBe(commit)
  expect((await gitIn(opened.path)(["symbolic-ref", "HEAD"])).trim()).toBe(`refs/heads/${opened.branch}`)
  return opened
}

type World = Readonly<{ git: ReturnType<typeof gitIn>; work: string }>

/** #42853: git-super refuses a retain root that does not exist; a caller-named root is the caller's to create. */
function retainedRoot(parent: string, name = "retained-modules"): string {
  const root = join(parent, name)
  mkdirSync(root, { recursive: true })
  return root
}

// Accepted #33010 requirement: the existing CLI selects expired stores, defaults to dry run, and diagnoses an
// incomplete estate declaration before invoking retirement. Census-only tests cannot exercise its flags.
it("retained drain uses the production CLI in dry-run mode and requires its namespace", async () => {
  const w = await world(":")
  // Retirement opens an existing common writer lease; creating one is the writer's job, even in this fixture.
  mkdirSync(join(w.work, ".git", "yrd-worktree-mutations"), { recursive: true })
  writeFileSync(join(w.work, ".git", "yrd-worktree-mutations", "writer.lock"), "")
  const retain = retainedRoot(dirname(w.work))
  mkdirSync(join(retain, "old"), { recursive: true })
  writeFileSync(
    join(retain, "old", "manifest.json"),
    JSON.stringify({
      retainUntil: "2020-01-01T00:00:00Z",
      writerLocks: [],
      notCompared: [],
    }),
  )
  const missing = capture(w.work)
  expect(
    await runYrdProcess(
      [
        "bun",
        "yrd",
        "env",
        "retained",
        "--retire-expired",
        "--retain",
        retain,
        "--artifact-dir",
        join(dirname(w.work), "proof"),
      ],
      missing.io,
    ),
  ).toBe(2)
  expect(missing.stderr()).toContain("namespace")
  const run = capture(w.work)
  expect(
    await runYrdProcess(
      [
        "bun",
        "yrd",
        "env",
        "retained",
        "--retire-expired",
        "--retain",
        retain,
        "--namespace",
        dirname(w.work),
        "--artifact-dir",
        join(dirname(w.work), "proof"),
        "--json",
      ],
      run.io,
    ),
    run.stderr(),
  ).toBe(0)
  // 34127: a default run reports in chunks, so the dry-run verdict and its rows are the single chunk's.
  const report = JSON.parse(run.stdout()) as {
    chunks?: readonly { apply: boolean; rows: readonly { entry: string; outcome: string }[] }[]
    estateScan?: { budgetMs?: number }
  }
  expect(report.chunks).toHaveLength(1)
  // #41781 (@cto 27f7d9a5): GitSuper gets what is left of this command's one budget (7,200 s since #43136, less the 120 s rank
  // headroom, less the seconds already spent), never its own 960 s default, which the estate scan alone outgrew.
  expect(report.estateScan?.budgetMs).toBeGreaterThan(7_000_000)
  expect(report.estateScan?.budgetMs).toBeLessThanOrEqual(7_080_000)
  expect(report.chunks?.[0]).toMatchObject({
    apply: false,
    rows: [{ entry: join(retain, "old"), outcome: "kept" }],
  })
  const incomplete = capture(w.work)
  expect(
    await runYrdProcess(
      [
        "bun",
        "yrd",
        "env",
        "retained",
        "--retire-expired",
        "--retain",
        retain,
        "--namespace",
        dirname(w.work),
        "--borrower-namespace",
        "missing-borrowers",
        "--artifact-dir",
        join(dirname(w.work), "proof"),
        "--json",
      ],
      incomplete.io,
    ),
  ).toBe(2)
  expect(incomplete.stdout(), incomplete.stderr()).toContain(join(w.work, "missing-borrowers"))
  expect(incomplete.stdout(), incomplete.stderr()).toContain("inventory cannot be proven complete")
  expect(existsSync(join(retain, "old", "manifest.json"))).toBe(true)
})

// #44485 (@cto 9463d1c2): the quick pass replays from its printed seed, and a new night reorders the stores, so a class
// that never passes does not sit at the head of every night.
it("seeds the quick-first order by date: the same seed replays, another seed reorders, nothing is lost", () => {
  const names = Array.from({ length: 40 }, (_, index) => `store-${String(index).padStart(2, "0")}`)
  const first = seededOrder(names, "2026-12-15")
  expect(seededOrder([...names].reverse(), "2026-12-15")).toEqual(first)
  expect(seededOrder(names, "2026-12-16")).not.toEqual(first)
  expect([...first].sort()).toEqual(names)
  expect(first).not.toEqual(names)
})

// #44485 (@cto 9463d1c2, 6fc31882): the quick pass is bounded by time and, when it deletes, by bytes. It runs the
// production CLI in dry-run mode on a manifest-only store, which keeps its existing refusal, and refuses the two misuses.
it("quick-first pass runs every expired store under its time budget and refuses an uncapped apply", async () => {
  const w = await world(":")
  mkdirSync(join(w.work, ".git", "yrd-worktree-mutations"), { recursive: true })
  writeFileSync(join(w.work, ".git", "yrd-worktree-mutations", "writer.lock"), "")
  const retain = retainedRoot(dirname(w.work))
  mkdirSync(join(retain, "old"), { recursive: true })
  writeFileSync(
    join(retain, "old", "manifest.json"),
    JSON.stringify({ retainUntil: "2020-01-01T00:00:00Z", writerLocks: [], notCompared: [] }),
  )
  const base = [
    "bun",
    "yrd",
    "env",
    "retained",
    "--retire-expired",
    "--retain",
    retain,
    "--namespace",
    dirname(w.work),
    "--artifact-dir",
    join(dirname(w.work), "proof"),
    "--json",
  ]
  const uncapped = capture(w.work)
  expect(await runYrdProcess([...base, "--quick-first-seconds", "60", "--apply"], uncapped.io)).toBe(2)
  expect(uncapped.stderr()).toContain("--quick-first-seconds --apply needs --max-delete-bytes")
  const limited = capture(w.work)
  expect(await runYrdProcess([...base, "--quick-first-seconds", "60", "--limit", "4"], limited.io)).toBe(2)
  expect(limited.stderr()).toContain("--entry and --limit do not apply")
  const run = capture(w.work)
  expect(await runYrdProcess([...base, "--quick-first-seconds", "60"], run.io), run.stderr()).toBe(0)
  expect(run.stderr()).toMatch(
    /quick-first pass: 1 expired store\(s\) in seeded order \(seed \d{4}-\d{2}-\d{2}\), budget 60 s/u,
  )
  const report = JSON.parse(run.stdout()) as {
    estateScan?: { budgetMs?: number }
    chunks?: readonly { apply: boolean; rows: readonly { entry: string; outcome: string }[] }[]
  }
  // The budget the caller named, not the command's two hours.
  expect(report.estateScan?.budgetMs).toBe(60_000)
  expect(report.chunks?.[0]).toMatchObject({ apply: false, rows: [{ entry: join(retain, "old"), outcome: "kept" }] })
  expect(existsSync(join(retain, "old", "manifest.json"))).toBe(true)
})

// #44485 (@cto 197865ab): a retention root the census cannot stat is not "absent": both passes refuse it by name with a
// non-zero exit, where existsSync used to read it as "0 expired" and the nightly reported nothing to retire. A root
// that truly does not exist is named, not silently empty.
it("retire-expired refuses an unreadable retention root by name in both passes and names an absent one", async () => {
  const w = await world(":")
  mkdirSync(join(w.work, ".git", "yrd-worktree-mutations"), { recursive: true })
  writeFileSync(join(w.work, ".git", "yrd-worktree-mutations", "writer.lock"), "")
  const fence = join(dirname(w.work), "fenced")
  const retain = join(fence, "retained-modules")
  mkdirSync(join(retain, "old"), { recursive: true })
  const base = (root: string): string[] => [
    "bun",
    "yrd",
    "env",
    "retained",
    "--retire-expired",
    "--retain",
    root,
    "--namespace",
    dirname(w.work),
    "--artifact-dir",
    join(dirname(w.work), "proof"),
    "--json",
  ]
  chmodSync(fence, 0o000)
  try {
    for (const pass of [["--quick-first-seconds", "60"], []]) {
      const run = capture(w.work)
      const code = await runYrdProcess([...base(retain), ...pass], run.io).catch(() => 1)
      expect(code, run.stderr()).not.toBe(0)
      expect(run.stderr()).not.toContain("expired store(s)")
    }
    // Thrown, so the refusal names the root: read it from the census directly.
    expect(() => censusRetainedStores(retain, Date.now())).toThrow(`cannot read the retention root ${retain}`)
  } finally {
    chmodSync(fence, 0o755)
  }
  const missing = join(dirname(w.work), "never-closed")
  for (const pass of [["--quick-first-seconds", "60"], []]) {
    const run = capture(w.work)
    expect(await runYrdProcess([...base(missing), ...pass], run.io), run.stderr()).toBe(0)
    expect(run.stderr()).toContain(`no retained stores: ${missing} does not exist`)
  }
})

// @cto 34920-retention-calls-r1 item 2: a batch GitSuper stops on unreadable cold evidence reaches the Yrd caller as
// exit 2 with the full report, dry run included; it is never a green run with a warning.
it("retained drain forwards a cold-proof stop as exit 2 with its report", async () => {
  const w = await world(":")
  mkdirSync(join(w.work, ".git", "yrd-worktree-mutations"), { recursive: true })
  writeFileSync(join(w.work, ".git", "yrd-worktree-mutations", "writer.lock"), "")
  const retain = retainedRoot(dirname(w.work))
  mkdirSync(join(retain, "old"), { recursive: true })
  writeFileSync(
    join(retain, "old", "manifest.json"),
    JSON.stringify({ retainUntil: "2020-01-01T00:00:00Z", writerLocks: [], notCompared: [] }),
  )
  // A retained store outside the batch whose module owner can only be cleared by its (unreadable) manifest.
  const owner = join(retain, "broken", "modules", "vendor", "dep")
  await w.git(["init", "--bare", "-q", owner])
  writeFileSync(join(retain, "broken", "manifest.json"), "{ not json")
  const run = capture(w.work)
  expect(
    await runYrdProcess(
      [
        "bun",
        "yrd",
        "env",
        "retained",
        "--retire-expired",
        "--retain",
        retain,
        "--namespace",
        dirname(w.work),
        "--artifact-dir",
        join(dirname(w.work), "proof"),
        "--json",
      ],
      run.io,
    ),
    run.stderr(),
  ).toBe(2)
  const report = JSON.parse(run.stdout()) as {
    stopped?: string
    chunks?: readonly { apply: boolean; owners?: { coldProofFailed: number } }[]
  }
  // 34127: the batch runs in chunks by default, so the dry-run verdict and the owner census arrive on the chunk while
  // the stop names the whole run. Both are the live contract; the assertions below read each where it is published.
  expect(report.stopped).toContain("@gate/retention-cold-proof: cold-proof-incomplete")
  expect(report.chunks).toHaveLength(1)
  expect(report.chunks?.[0]?.apply).toBe(false)
  expect(report.chunks?.[0]?.owners?.coldProofFailed).toBe(1)
  expect(run.stderr()).toContain(`cannot prove cold owner ${owner}`)
  expect(existsSync(join(retain, "old", "manifest.json"))).toBe(true)
})

// #34920 (@cto 34920-ranking-and-bare-r2 §1): without --entry the drain plans the stores holding the most bytes alone,
// measured by GitSuper, and prints the frozen names; an explicit list is never reranked. Before this, selection was
// the first `limit` names in lexical order, which the existing drain tests cannot tell apart from a size ranking.
it.each([
  { mode: "ranked by size without --entry", extra: ["--limit", "2"], planned: ["c-big", "a-mid"] },
  { mode: "the explicit list as given", extra: ["--entry", "b-small"], planned: ["b-small"] },
])("retained drain plans $mode", async ({ extra, planned }) => {
  const w = await world(":")
  mkdirSync(join(w.work, ".git", "yrd-worktree-mutations"), { recursive: true })
  writeFileSync(join(w.work, ".git", "yrd-worktree-mutations", "writer.lock"), "")
  const retain = retainedRoot(dirname(w.work))
  for (const [name, size] of [
    ["a-mid", 200_000],
    ["b-small", 10],
    ["c-big", 600_000],
  ] as const) {
    mkdirSync(join(retain, name), { recursive: true })
    writeFileSync(
      join(retain, name, "manifest.json"),
      JSON.stringify({ retainUntil: "2020-01-01T00:00:00Z", writerLocks: [], notCompared: [] }),
    )
    writeFileSync(join(retain, name, "payload"), "x".repeat(size))
  }
  const run = capture(w.work)
  expect(
    await runYrdProcess(
      [
        "bun",
        "yrd",
        "env",
        "retained",
        "--retire-expired",
        "--retain",
        retain,
        "--namespace",
        dirname(w.work),
        "--artifact-dir",
        join(dirname(w.work), "proof"),
        "--json",
        ...extra,
      ],
      run.io,
    ),
    run.stderr(),
  ).toBe(0)
  const report = JSON.parse(run.stdout()) as {
    rows: { entry: string }[]
    stages?: { rankMs?: number; scanMs: number; proofMs: number }
  }
  expect(report.rows.map((row) => basename(row.entry))).toEqual(planned)
  // #43136 (@cto e9b97e3e): the run report carries each stage; the rank walk is yrd's own, absent when nothing ranked.
  expect(report.stages).toEqual(expect.objectContaining({ scanMs: expect.any(Number), proofMs: expect.any(Number) }))
  if (extra.includes("--entry")) {
    expect(report.stages?.rankMs).toBeUndefined()
    expect(run.stderr()).not.toContain("ranked ")
  } else {
    expect(report.stages?.rankMs).toEqual(expect.any(Number))
    expect(run.stderr()).toContain("ranked 3 of 3 expired store(s)")
    const plan = run.stderr().slice(run.stderr().indexOf("planned 2"))
    expect(plan.indexOf("c-big")).toBeLessThan(plan.indexOf("a-mid"))
    expect(plan).not.toContain("b-small")
  }
  for (const name of ["a-mid", "b-small", "c-big"]) expect(existsSync(join(retain, name, "manifest.json"))).toBe(true)
})

// CTO d35ae483: live apply must use the exact granted list, never a fresh census or a silently shortened list.
// The dry-run integration above cannot prove either apply refusal.
it.each([
  { mode: "an unnamed apply", extra: [], diagnostic: "--entry" },
  {
    mode: "an oversized explicit list",
    extra: ["--entry", "one", "--entry", "two", "--limit", "1"],
    diagnostic: "--limit",
  },
])("retained drain refuses $mode before starting a batch", async ({ extra, diagnostic }) => {
  const w = await world(":")
  const run = capture(w.work)
  const proof = join(dirname(w.work), "refused-proof")
  expect(
    await runYrdProcess(
      [
        "bun",
        "yrd",
        "env",
        "retained",
        "--retire-expired",
        "--apply",
        "--retain",
        retainedRoot(dirname(w.work)),
        "--namespace",
        dirname(w.work),
        "--artifact-dir",
        proof,
        ...extra,
      ],
      run.io,
    ),
  ).toBe(2)
  expect(run.stderr()).toContain(diagnostic)
  expect(run.stdout()).toBe("")
  expect(existsSync(proof)).toBe(false)
})

it("cleanup provenance excludes inherited history and refuses incomplete or unknown HEAD evidence", async () => {
  const w = await world(":")
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const log = (await w.git(["rev-parse", "--git-path", "logs/HEAD"])).trim()
  const path = join(w.work, log)
  const entry = (old: string, message: string) => `${old} ${head} yrd <env-open@yrd.test> 1 +0000\t${message}\n`
  const creation = entry("0".repeat(40), "")
  writeFileSync(path, creation + entry(head, "checkout: moving from task/27723 to main"))
  expect(await environmentProvenance(w.work, w.git, "main")).toEqual({
    commits: [],
    branches: ["main", "task/27723"],
  })
  writeFileSync(path, creation + entry(head, "commit (amend): own binding") + entry(head, "reset: moving to HEAD"))
  expect((await environmentProvenance(w.work, w.git)).commits).toEqual([head])
  // A message-less NON-FIRST entry is CREATING: it is `env open`'s binding
  // update-ref, which git mirrors into HEAD's reflog with no -m (27723
  // addendum). Its trailers are read from that commit, never its ancestry.
  writeFileSync(path, creation + entry(head, ""))
  expect((await environmentProvenance(w.work, w.git)).commits).toEqual([head])
  // `git branch -m` writes this message as a delete/create pair. It creates no
  // commit, and BOTH names join the branch set so a renamed branch still finds
  // the change chain stored under its old name (ruling 27723 post-adoption).
  writeFileSync(path, creation + entry(head, "Branch: renamed refs/heads/task/a to refs/heads/task/b"))
  expect(await environmentProvenance(w.work, w.git)).toEqual({ commits: [], branches: ["task/a", "task/b"] })
  // Newer Yrd names that same binding move with -m; the prefix stays CREATING.
  writeFileSync(path, creation + entry(head, "yrd env open: bind 27723"))
  expect((await environmentProvenance(w.work, w.git)).commits).toEqual([head])
  // `rebase: fast-forward` is a non-creating move, like merge/pull's.
  for (const message of ["rebase: fast-forward", "merge: Fast-forward", "pull: Fast-forward"]) {
    writeFileSync(path, creation + entry(head, message))
    expect((await environmentProvenance(w.work, w.git)).commits, message).toEqual([])
  }
  for (const message of [
    "commit: own",
    "commit (merge): own",
    "commit (initial): own",
    "rebase (pick): own",
    "rebase -i (reword): own",
    "pull --rebase (edit): own",
    "rebase (squash): own",
    "rebase (fixup): own",
    "rebase (continue): own",
    "cherry-pick: own",
    "revert: own",
    "am: own",
    "merge topic: Merge made by the 'ort' strategy.",
    "pull: Merge made by the 'ort' strategy.",
  ]) {
    writeFileSync(path, creation + entry(head, message))
    expect((await environmentProvenance(w.work, w.git)).commits, message).toEqual([head])
  }
  writeFileSync(path, entry(head, "commit: truncated beginning"))
  await expect(environmentProvenance(w.work, w.git)).rejects.toThrow(/creation evidence/u)
  writeFileSync(path, creation + entry(head, "future-command: unknown"))
  await expect(environmentProvenance(w.work, w.git)).rejects.toThrow(/future-command/u)
})

/** One denied same-UID cwd read exactly as removely records it: identity evidence, no readable row. */
function unreadableDenial(
  argv: readonly string[] = ["bun", "private-argument-must-not-be-reported"],
): removely.UnreadableProcess {
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error("this case needs a real unix uid")
  return {
    pid: 4242,
    uid,
    comm: "bun",
    denied: ["process"],
    issues: [{ source: "process", resource: "cwd", reason: "denied", code: "EACCES" }],
    argv: [...argv],
  }
}

/** The census this caller cannot complete: one uncleared denial, no readable row. */
async function incompleteCensus(): Promise<removely.ProcessCensus<"same-uid">> {
  const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
  return { rows: [], coverage: { ...observed.coverage, complete: false, unreadable: [unreadableDenial()] } }
}

/** A census the caller read completely, carrying one readable holder. */
async function holderCensus(pid: number, cwd: string): Promise<removely.ProcessCensus<"same-uid">> {
  const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
  return {
    rows: [{ pid, sources: { cwd: { availability: "readable", value: cwd, issues: [] } }, issues: [] }],
    coverage: { ...observed.coverage, complete: true, unreadable: [] },
  }
}

async function command(
  cwd: string,
  argv: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<Readonly<{ exit: number; stderr: string; stdout: string }>> {
  const child = Bun.spawn([...argv], { cwd, env, stderr: "pipe", stdin: "ignore", stdout: "pipe" })
  const [exit, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ])
  return { exit, stderr, stdout }
}

async function world(setup: string, teardown?: string): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-env-open-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "env-open@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["config", "worktree.poolRoot", join(root, "worktrees")])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(
    join(work, ".yrd.yml"),
    `setup: ${JSON.stringify(setup)}\n${teardown === undefined ? "" : `teardown: ${JSON.stringify(teardown)}\n`}`,
  )
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "declare environment setup"])
  await git(["push", "--quiet", "origin", "main"])
  return { git, work }
}

/**
 * @failure 30783: a concurrent completed close removes the cwd before the original
 * close's final Git read, turning a retained retirement into a false CLI failure.
 * @level l2 (two real close lifecycles and a native GitSuper retention proof)
 * @consumer an author closing an environment as the queue retires it
 * Existing lifecycle rows close once; none interleave a successful competing close.
 */
it.each([
  { checkpoint: 1, proof: "matching" },
  { checkpoint: 2, proof: "matching" },
  { checkpoint: 1, proof: "automatic" },
  { checkpoint: 1, proof: "missing" },
  { checkpoint: 1, proof: "wrong-head" },
  { checkpoint: 1, proof: "wrong-path" },
  { checkpoint: 1, proof: "wrong-admin" },
  { checkpoint: 1, proof: "stale" },
  { checkpoint: 1, proof: "damaged-copy" },
  { checkpoint: 1, proof: "omitted" },
  { checkpoint: 1, proof: "invalid-json" },
  { checkpoint: 1, proof: "no-modules" },
] as const)(
  "requires $proof concurrent retirement proof at close checkpoint $checkpoint (30783)",
  async ({ checkpoint, proof }) => {
    const w = await world(":")
    if (proof !== "no-modules") await addMaterializedDependency(w)
    const { path } = await openUnpublishedEnvironment(w.work, "concurrent-retirement")
    const retain = retainedRoot(dirname(w.work))
    const original = capture(w.work)
    const competing = capture(w.work)
    // The native verifier reports deliberate copy damage through console.warn as well as its result.
    const warning = proof === "damaged-copy" ? vi.spyOn(console, "warn").mockImplementation(() => {}) : undefined
    let checks = 0
    let manifest: string | undefined
    // Queue request processing uses refuse without a proof callback; existing single-close rows
    // did not prove that this automatic caller cannot accept a narrowed competing-removal proof.
    const closing = closeEnvironment(
      path,
      { json: true, retain },
      original.io,
      undefined,
      proof === "automatic" ? "refuse" : "delegate",
      async () => {
        if (++checks !== checkpoint) return
        expect(
          await closeEnvironment(
            path,
            { json: true, retain },
            competing.io,
            undefined,
            "delegate",
            undefined,
            (proof) => {
              manifest = retainedManifestIn(proof)
            },
          ),
          competing.stderr(),
        ).toBe(0)
        expect(JSON.parse(competing.stdout())).toMatchObject({ closed: path })
        expect(existsSync(path)).toBe(false)
        expect(manifest).toBeTypeOf("string")
        expect(existsSync(manifest!)).toBe(true)
        const stored = JSON.parse(readFileSync(manifest!, "utf8")) as {
          head: string
          path: string
          modules: string
          createdAt: string
          retained: string
          notCompared: unknown[]
        }
        if (proof === "missing") rmSync(manifest!)
        else if (proof === "invalid-json") writeFileSync(manifest!, "{")
        else if (proof === "damaged-copy") {
          writeFileSync(join(stored.retained, "vendor/dependency/config"), "damaged retained config\n")
        } else if (proof !== "matching" && proof !== "automatic") {
          if (proof === "wrong-head") stored.head = "0".repeat(40)
          if (proof === "wrong-path") stored.path = join(dirname(path), "another-environment")
          if (proof === "wrong-admin") stored.modules = join(dirname(w.work), "another-admin/modules")
          if (proof === "stale") stored.createdAt = new Date(Date.now() - 3_600_000).toISOString()
          if (proof === "omitted") stored.notCompared = [{ path: "vendor/dependency", reason: "excluded" }]
          writeFileSync(manifest!, JSON.stringify(stored))
        }
      },
    )
    if (proof === "matching") {
      expect(await closing, original.stderr()).toBe(0)
      expect(JSON.parse(original.stdout())).toMatchObject({ closed: path, retirement: "incomplete" })
    } else if (proof === "automatic") {
      await expect(closing).rejects.toThrow("ls-tree")
      expect(original.stdout()).toBe("")
    } else {
      await expect(closing).rejects.toThrow(retain)
      expect(original.stderr()).toContain(manifest!)
      if (proof === "invalid-json") expect(original.stderr()).toContain("no-manifest:")
      if (proof === "no-modules") expect(original.stderr()).toContain("incomplete-proof: missing retained")
      if (proof === "damaged-copy") {
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(
            `git-super: retained compaction failed for ${join(dirname(manifest!), "modules")}: gate-2: gate 2 files mismatch`,
          ),
        )
      }
      expect(original.stdout()).toBe("")
    }
    warning?.mockRestore()
    expect(existsSync(path)).toBe(false)
    expect(await w.git(["worktree", "list", "--porcelain"])).not.toContain(path)
  },
)

/** @failure A merged branch kept while checked out receives no retirement retry after native close releases it.
 * @level l3 @consumer yrd env close after a standing author environment survives its landing round
 * Exact young jobs now close at landing (29367); a standing environment preserves the later native-release probe.
 */
// "inside" (37460): the close runs with the process cwd inside the environment it removes, as `@in <env> -- bun yrd
// env close <env>` does for a non-dev repo; the retirement after removal must still read its store and retire.
it.each(["released", "notified", "reopened", "resubmitted", "held", "advanced", "inside", "failed"] as const)(
  "retries a held merged author branch after native close: %s",
  async (mode) => {
    const w = await world(":")
    const configuredWorkdir = join(dirname(w.work), "configured-queue")
    const closeWorkdir = join(dirname(w.work), "isolated-close")
    if (mode === "released") {
      await w.git(["config", "yrd.workdir", configuredWorkdir])
      // The test pin's YRD_WORKDIR outranks git config; this mode is about the config arm (hh 38659).
      vi.stubEnv("YRD_WORKDIR", undefined)
    }
    await birthEventQueue(w.work, "main", { localStore: false })
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "release-retirement", "--keep", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const author = (JSON.parse(opened.stdout()) as { path: string }).path
    const authorGit = gitIn(author)
    const branch = "task/release-retirement"
    await authorGit(["commit", "--quiet", "--allow-empty", "-m", "author work\n\nRefs: @example/29340-release"])
    const head = (await authorGit(["rev-parse", "HEAD"])).trim()
    const submitted = capture(author)
    expect(
      await runYrdProcess(["bun", "yrd", "submit", "--queue", "main", "--json"], submitted.io),
      submitted.stderr(),
    ).toBe(0)
    const landed = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], landed.io),
      landed.stderr(),
    ).toBe(0)
    expect(JSON.parse(landed.stdout())).toMatchObject({ merged: [branch] })
    expect(existsSync(author)).toBe(true)
    expect((await w.git(["rev-parse", `refs/heads/${branch}`])).trim()).toBe(head)
    const journals = dirname((JSON.parse(landed.stdout()) as { log: string }).log)
    const beforeClose = new Set(readdirSync(journals))
    let expectedHead = head
    if (mode === "advanced") {
      await authorGit(["commit", "--quiet", "--allow-empty", "-m", "new unsubmitted author work"])
      expectedHead = (await authorGit(["rev-parse", "HEAD"])).trim()
    }
    const closed = capture(w.work)
    if (mode === "held") {
      closed.io.localBranchProtections = async () => ({ protections: ["fixture external hold"], evidence: [] })
    }
    if (mode === "failed") {
      // Release admission succeeds before capture, then loses certification before removal.
      const observed = await realProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
      const permitted = { ...observed, rows: [], coverage: { ...observed.coverage, complete: true, unreadable: [] } }
      processCensus
        .mockResolvedValueOnce(permitted)
        .mockResolvedValueOnce({ ...permitted, coverage: { ...permitted.coverage, complete: false } })
    }
    const fromInside = async <T>(work: () => Promise<T>): Promise<T> => {
      if (mode !== "inside") return await work()
      const previous = process.cwd()
      process.chdir(author)
      try {
        return await work()
      } finally {
        process.chdir(previous)
      }
    }
    let releaseReads = 0
    let acquisitionsBeforeRetirement = 0
    let queueValidationsBeforeRetirement = 0
    const exit =
      mode === "notified" || mode === "reopened" || mode === "resubmitted"
        ? await closeEnvironment(author, { json: true }, closed.io, undefined, "delegate", async () => {
            if (++releaseReads !== 2) return
            const store = createEventStore(w.work, "origin", w.git.selection)
            const queueTip = (await readEventQueue(store, "main")).tip
            if (queueTip === null) throw new Error("fixture queue has no tip")
            const merged = await readStatus(store, "main", branch)
            if (merged.tip === undefined || merged.ending === undefined) {
              throw new Error("fixture merged change has no event tip or ending")
            }
            const chain = await openEvents({ ...store, ref: changesRef("main", branch), writer: "yrd" })
            const at = new Date()
            if (mode === "notified") {
              await chain.append(
                [
                  changeInput("notified", {
                    queueTip,
                    at,
                    notice: {
                      for: merged.ending.id,
                      to: "@dev/4",
                      result: "delivered",
                      key: `${merged.ending.id}:@dev/4`,
                    },
                  }),
                ],
                { expect: merged.tip },
              )
            } else if (mode === "reopened") {
              await chain.append(
                [
                  changeInput("opened", { queueTip, at, commit: head, by: "yrd", issue: "@example/29340-release" }),
                  changeInput("merged", { queueTip, at, commit: head }),
                ],
                { expect: merged.tip },
              )
            } else {
              const nextHead = (
                await w.git(["commit-tree", `${head}^{tree}`, "-p", head, "-m", "new submission at another head"])
              ).trim()
              await chain.append(
                [changeInput("opened", { queueTip, at, commit: nextHead, by: "yrd", issue: "@example/29340-release" })],
                { expect: merged.tip },
              )
            }
            acquisitionsBeforeRetirement = branchHistoryAcquisitions
            queueValidationsBeforeRetirement = queueValidations
          })
        : await fromInside(() =>
            runYrdProcess(
              [
                "bun",
                "yrd",
                ...(mode === "released" ? ["--workdir", closeWorkdir] : []),
                "env",
                "close",
                author,
                "--json",
              ],
              closed.io,
            ),
          )
    if (mode === "notified" || mode === "reopened" || mode === "resubmitted") {
      expect(queueValidations - queueValidationsBeforeRetirement).toBe(mode === "notified" ? 3 : 1)
      expect(branchHistoryAcquisitions - acquisitionsBeforeRetirement).toBe(mode === "notified" ? 3 : 1)
    }
    expect(exit, closed.stderr()).toBe(mode === "failed" ? 2 : mode === "reopened" || mode === "resubmitted" ? 1 : 0)
    expect(existsSync(author)).toBe(mode === "failed")
    expect((await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim()).toBe(
      mode === "released" || mode === "notified" || mode === "inside" ? "" : expectedHead,
    )
    if (mode === "inside") {
      expect(closed.stderr()).not.toContain("Unable to read current working directory")
      expect(JSON.parse(closed.stdout())).not.toHaveProperty("retirement")
    }
    if (mode === "notified") {
      expect(closed.stderr()).not.toContain("terminal history changed or reopened before root retirement")
    }
    if (mode === "reopened" || mode === "resubmitted") {
      expect(closed.stderr()).toContain(`${branch}: terminal history changed or reopened before root retirement`)
    }
    const archives = (await w.git(["for-each-ref", "--format=%(objectname)", "refs/archive/"])).trim().split("\n")
    // A released merged root author is removed with no archive ref (30683); the other modes never archive.
    expect(archives).not.toContain(head)
    if (mode === "released") {
      expect(new Set(readdirSync(journals))).toEqual(beforeClose)
      const isolatedJournals = join(closeWorkdir, relative(configuredWorkdir, journals))
      const records = readdirSync(isolatedJournals)
        .filter((file) => file.endsWith(".jsonl"))
        .flatMap((file) =>
          readFileSync(join(isolatedJournals, file), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { kind: string }),
        )
      expect(records).toContainEqual(expect.objectContaining({ kind: "local-branch-retirement" }))
    }
    if (mode === "failed") {
      const records = readdirSync(journals)
        .filter((file) => file.endsWith(".jsonl") && !beforeClose.has(file))
        .flatMap((file) =>
          readFileSync(join(journals, file), "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { kind: string }),
        )
      expect(records.some((row) => row.kind === "local-branch-retirement")).toBe(false)
    }
  },
  60_000,
)

/** @failure Native close skips a released component author or mutates a copied retained store after its proof is sealed,
 * or a root retirement that FAILED after a sealed removal reports a successful close (30642).
 * @level l3 @consumer automatic component retirement after native environment release
 * Root-only release and component landing coverage do not observe post-removal component custody or retained-copy bytes.
 */
it.each(["snapshot", "shared", "advanced", "unsealed", "unreadable"] as const)(
  "native component release preserves retained custody: %s",
  async (mode) => {
    const seeded = await world(":")
    await addMaterializedDependency(seeded)
    const rootRemote = (await seeded.git(["remote", "get-url", "origin"])).trim()
    const childRemote = (await gitIn(join(seeded.work, "vendor/dependency"))(["remote", "get-url", "origin"])).trim()
    // Match the existing native component-landing fixture's hosted ownership and local transport.
    vi.stubEnv("GIT_CONFIG_COUNT", "3")
    for (const [index, local, hosted] of [
      [1, rootRemote, `https://git-super.test/owned/release-root-${mode}.git`],
      [2, childRemote, `https://git-super.test/owned/release-child-${mode}.git`],
    ] as const) {
      vi.stubEnv(`GIT_CONFIG_KEY_${index}`, `url.${local}.insteadOf`)
      vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, hosted)
    }
    const w = { ...seeded, git: gitIn(seeded.work) }
    await w.git(["remote", "set-url", "origin", `https://git-super.test/owned/release-root-${mode}.git`])
    await gitIn(join(w.work, "vendor/dependency"))([
      "remote",
      "set-url",
      "origin",
      `https://git-super.test/owned/release-child-${mode}.git`,
    ])
    await w.git([
      "config",
      "--file",
      ".gitmodules",
      "submodule.vendor/dependency.url",
      `https://git-super.test/owned/release-child-${mode}.git`,
    ])
    await w.git(["config", "submodule.vendor/dependency.url", `https://git-super.test/owned/release-child-${mode}.git`])
    await w.git(["add", ".gitmodules"])
    await w.git(["commit", "--quiet", "-m", "declare hosted component ownership"])
    await w.git(["push", "--quiet", "origin", "main"])
    await birthEventQueue(w.work, "main", { localStore: false })
    const rootBranch = `task/component-release-${mode}`
    const author = join(worktreeHomeRoot({ repo: w.work }), `component-release-${mode}`)
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    await freshWorktree(w.git, w.work, base, author, { selection: w.git.selection })
    const authorGit = gitIn(author)
    await authorGit(["checkout", "--quiet", "-b", rootBranch])
    const componentBranch = `topic/released-component-${mode}`
    const component = join(author, "vendor/dependency")
    const primaryComponent = join(w.work, "vendor/dependency")
    if (mode === "shared") {
      // A native linked component uses the surviving primary's ref store, not a copied snapshot.
      // raw-delete-allow: this isolated fixture replaces its own clean component clone before authoring
      rmSync(component, { recursive: true })
      await gitIn(primaryComponent)(["worktree", "add", "--quiet", "-b", componentBranch, component, "HEAD"])
    } else {
      await gitIn(component)(["checkout", "--quiet", "-b", componentBranch])
    }
    const componentGit = gitIn(component)
    await componentGit(["remote", "set-url", "origin", `https://git-super.test/owned/release-child-${mode}.git`])
    expect((await componentGit(["config", "--get", "remote.origin.url"])).trim()).toBe(
      `https://git-super.test/owned/release-child-${mode}.git`,
    )
    await componentGit(["config", "user.email", "component-release@yrd.test"])
    await componentGit(["config", "user.name", "component release"])
    writeFileSync(join(component, "READY"), "authored component\n")
    await componentGit(["commit", "--quiet", "-am", "component author work"])
    const componentTip = (await componentGit(["rev-parse", "HEAD"])).trim()
    const componentStore = (await inspectCheckoutGitMetadata(component)).commonDirectory
    await authorGit(["add", "vendor/dependency"])
    await authorGit(["commit", "--quiet", "-m", "deliver component\n\nRefs: @example/29340-component-release"])
    const rootTip = (await authorGit(["rev-parse", "HEAD"])).trim()
    await w.git(["worktree", "lock", "--reason", "component custody fixture awaiting explicit close", author])
    const submitted = capture(author)
    expect(
      await runYrdProcess(["bun", "yrd", "submit", "--queue", "main", "--json"], submitted.io),
      submitted.stderr(),
    ).toBe(0)
    const landed = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], landed.io),
      landed.stderr(),
    ).toBe(0)
    expect(JSON.parse(landed.stdout())).toMatchObject({ merged: [rootBranch] })
    expect(existsSync(author)).toBe(true)
    expect((await componentGit(["rev-parse", `refs/heads/${componentBranch}`])).trim()).toBe(componentTip)
    const advancedTip =
      mode === "advanced"
        ? (
            await componentGit([
              "commit-tree",
              `${componentTip}^{tree}`,
              "-p",
              componentTip,
              "-m",
              "new component work after author capture",
            ])
          ).trim()
        : undefined

    await w.git(["worktree", "unlock", author])

    const closed = capture(w.work)
    const stderr = closed.io.stderr
    let proofPath = ""
    let sealedManifest: Buffer | undefined
    closed.io.stderr = (text) => {
      stderr(text)
      const prefix = "retained environment removal proof "
      if (text.startsWith(prefix)) {
        proofPath = text.slice(prefix.length).trim()
        sealedManifest = readFileSync(proofPath)
      }
    }
    // The field case (30642): the vault's bead list overflowed spawnSync's buffer, so the protection read threw.
    const unreadable = "git ls-files (present) failed in /fixture/vault (exit null): spawnSync git ENOBUFS"
    if (mode === "unreadable") {
      closed.io.localBranchProtections = async () => {
        throw new Error(unreadable)
      }
    }
    let releaseReads = 0
    if (mode === "unsealed") {
      const prepared = await publicCli.prepareAuthorRelease(author, closed.io)
      expect(prepared.kind).toBe("eligible")
      if (prepared.kind !== "eligible") throw new Error(JSON.stringify(prepared))
      using handle = prepared.handle
      // raw-delete-allow: simulate a worktree delegate removal that releases the checkout without a git-super sealed proof
      rmSync(author, { recursive: true })
      await w.git(["worktree", "prune"])
      const release = await handle.retireAfterRelease()
      expect(release).toMatchObject({
        retirement: "incomplete",
        reasons: [expect.stringContaining("root-owned component store kept: no sealed proof")],
      })
      expect(closed.stderr()).toContain("retirement incomplete; inspect ref and custody")
      expect(closed.stderr()).toContain("root-owned component store kept: no sealed proof")
      // 39471: the refusal names the checkout and the landed tip it kept, the component store on disk, and the
      // command that writes the proof the close looked for and did not get.
      expect(release).toMatchObject({
        reasons: [expect.stringContaining(`no sealed proof for ${author}@${rootTip} (store ${componentStore})`)],
      })
      expect(release).toMatchObject({ reasons: [expect.stringContaining("git super worktree remove")] })
    } else {
      const exit =
        mode === "advanced"
          ? await closeEnvironment(author, { json: true }, closed.io, undefined, "delegate", async () => {
              // The second existing intent check is after author capture and before retention seals.
              if (++releaseReads !== 2) return
              await componentGit(["checkout", "--quiet", "--detach", componentTip])
              await componentGit(["update-ref", `refs/heads/${componentBranch}`, advancedTip!, componentTip])
            })
          : await runYrdProcess(["bun", "yrd", "env", "close", author, "--json"], closed.io)
      expect(exit, closed.stderr()).toBe(mode === "unreadable" ? 1 : 0)
      expect(proofPath).not.toBe("")
      expect(readFileSync(proofPath)).toEqual(sealedManifest)
      const entry = dirname(proofPath)
      const verified = await verifyRetainedEntry({
        entry,
        root: dirname(entry),
        artifactDir: join(dirname(w.work), `copy-proof-${mode}`),
        allowTemporaryArtifactDir: true,
        clock: new Date("2099-01-01T00:00:00.000Z"),
        namespaceRoots: [w.work],
      })
      expect(
        verified.gates.find((gate) => gate.gate === "copy-manifest"),
        JSON.stringify(verified),
      ).toMatchObject({ status: "pass" })
      expect(readFileSync(proofPath)).toEqual(sealedManifest)
    }
    expect(existsSync(author)).toBe(false)
    if (mode === "unreadable") {
      expect((await w.git(["rev-parse", `refs/heads/${rootBranch}`])).trim()).toBe(rootTip)
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: author,
        retirement: "incomplete",
        failed: [expect.stringContaining(`${rootBranch}@${rootTip}: `)],
      })
      expect(closed.stdout()).toContain(unreadable)
      expect(closed.stderr()).toContain(`${rootBranch}@${rootTip} retirement failed`)
      return
    }
    expect((await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${rootBranch}`])).trim()).toBe("")
    if (mode === "shared") {
      const registrations = await gitIn(componentStore)(["worktree", "list", "--porcelain"])
      expect(registrations, `${closed.stderr()}\nNative child registrations:\n${registrations}`).not.toContain(
        `worktree ${component}\n`,
      )
      expect(
        (
          await gitIn(componentStore)(["for-each-ref", "--format=%(objectname)", `refs/heads/${componentBranch}`])
        ).trim(),
        closed.stderr(),
      ).toBe("")
    } else if (mode === "advanced") {
      expect(releaseReads).toBe(2)
      expect(JSON.parse(closed.stdout())).toMatchObject({ closed: author, retirement: "incomplete" })
      expect(closed.stderr()).toContain("kept")
      expect(closed.stderr()).toContain(`refs/heads/${componentBranch}`)
      expect(closed.stderr()).toContain(advancedTip)
      expect(closed.stderr()).not.toContain("ended with its root")
    } else if (mode !== "unsealed") {
      const proof = JSON.parse(sealedManifest!.toString("utf8")) as { retainUntil: string }
      expect(closed.stderr()).toContain("ended with its root")
      expect(closed.stderr()).toContain(`refs/heads/${componentBranch}`)
      expect(closed.stderr()).toContain(componentTip)
      expect(closed.stderr()).toMatch(/landing [0-9a-f]{40}; sealed proof/u)
      expect(closed.stderr()).toContain(proofPath)
      expect(closed.stderr()).toContain(proof.retainUntil)
      expect(closed.stderr()).not.toContain("retirement incomplete")
      expect(closed.stderr()).not.toContain(`its cwd '${componentStore}' does not exist`)
    }
  },
  60_000,
)

/** @failure An external native release cannot retry merged refs without leaking private context,
 * or reuses a stale/disposed handle and retires a newly bound checkout; or it needs the checkout's declaration, which
 * may name an event this Yrd no longer has, and keeps the branch (47630).
 * @level l3 @consumer hosts composing successful native reset/remove with @yrd/cli
 * Native close alone cannot prove the public handle's release identity, named result or single-use contract.
 */
it.each(["released", "unreleased", "rebound", "reused", "disposed", "unreadable", "none"] as const)(
  "public author release preserves exact native identity: %s",
  async (mode) => {
    const w = await world(":")
    await birthEventQueue(w.work, "main", { localStore: false })
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", `public-release-${mode}`, "--keep", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const author = (JSON.parse(opened.stdout()) as { path: string }).path
    const authorGit = gitIn(author)
    const branch = `task/public-release-${mode}`
    if (mode === "none") writeFileSync(join(author, ".yrd.yml"), "goneKey: an older declaration\n")
    await authorGit(["commit", "--quiet", "--allow-empty", "-am", "author work\n\nRefs: @example/29340-public-release"])
    const head = (await authorGit(["rev-parse", "HEAD"])).trim()
    if (mode !== "none") {
      const submitted = capture(author)
      expect(
        await runYrdProcess(["bun", "yrd", "submit", "--queue", "main", "--json"], submitted.io),
        submitted.stderr(),
      ).toBe(0)
      const landed = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], landed.io),
        landed.stderr(),
      ).toBe(0)
      expect(JSON.parse(landed.stdout())).toMatchObject({ merged: [branch] })
    }
    const output = capture(w.work)
    if (mode === "unreadable") await w.git(["remote", "set-url", "origin", join(dirname(w.work), "missing-remote.git")])
    const prepared = await publicCli.prepareAuthorRelease(author, output.io)
    if (mode === "none" || mode === "unreadable") {
      expect(prepared).toMatchObject({ kind: mode, reason: expect.any(String) })
      if (prepared.kind === "unreadable") expect(prepared.reads.length).toBeGreaterThan(0)
      expect((await w.git(["rev-parse", `refs/heads/${branch}`])).trim()).toBe(head)
      expect((await w.git(["for-each-ref", "refs/archive/"])).trim()).toBe("")
      return
    }
    expect(prepared.kind).toBe("eligible")
    if (prepared.kind !== "eligible") throw new Error(JSON.stringify(prepared))
    using handle = prepared.handle
    if (mode === "disposed") {
      handle[Symbol.dispose]()
      await expect(handle.retireAfterRelease()).rejects.toMatchObject({ name: "AuthorReleaseDisposed" })
    } else {
      let expectedHead = head
      if (mode === "reused") {
        await authorGit(["commit", "--quiet", "--allow-empty", "-m", "new unsubmitted work"])
        expectedHead = (await authorGit(["rev-parse", "HEAD"])).trim()
      }
      if (mode === "rebound") await authorGit(["checkout", "--quiet", "--detach", "main"])
      else if (mode !== "unreleased") await w.git(["worktree", "remove", author])
      await handle.retireAfterRelease()
      await expect(handle.retireAfterRelease()).rejects.toMatchObject({ name: "AuthorReleaseAlreadyUsed" })
      const retired = mode === "released" || mode === "rebound"
      expect((await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim()).toBe(
        retired ? "" : expectedHead,
      )
      const archives = (await w.git(["for-each-ref", "--format=%(objectname)", "refs/archive/"])).trim().split("\n")
      // A retired merged root author is removed with no archive ref (30683); an unretired one never archives.
      expect(archives).not.toContain(head)
      if (mode === "unreleased") expect(output.stderr()).toContain("still bound")
    }
  },
  60_000,
)

/** @failure Every successful worktree remove on a host whose seats cannot fetch the remote (hh routes GitHub to a
 * refusing helper) prints "author release capture kept refs: git fetch failed" and keeps a merged author ref, though
 * the queue's own clone holds that merged history and the queue tip (#42832).
 * @level l3 @consumer tools/worktree.ts remove and reset composing prepareAuthorRelease
 */
it("author release reads the queue's own clone when the remote cannot be fetched (#42832)", async () => {
  const w = await world(":")
  await birthEventQueue(w.work, "main", { localStore: false })
  const opened = capture(w.work)
  expect(
    await runYrdProcess(
      ["bun", "yrd", "env", "open", "--bay", "local-release", "--keep", "--json", "--expires", "1d"],
      opened.io,
    ),
    opened.stderr(),
  ).toBe(0)
  const author = (JSON.parse(opened.stdout()) as { path: string }).path
  const authorGit = gitIn(author)
  const branch = "task/local-release"
  await authorGit(["commit", "--quiet", "--allow-empty", "-m", "author work\n\nRefs: @example/42832-local-release"])
  const submitted = capture(author)
  expect(
    await runYrdProcess(["bun", "yrd", "submit", "--queue", "main", "--json"], submitted.io),
    submitted.stderr(),
  ).toBe(0)
  const landed = capture(w.work)
  expect(
    await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], landed.io),
    landed.stderr(),
  ).toBe(0)
  expect(JSON.parse(landed.stdout())).toMatchObject({ merged: [branch] })
  // As on hh, the clone records origin's HEAD, so the queue name needs no network read.
  await w.git(["remote", "set-head", "origin", "main"])
  const remote = (await w.git(["remote", "get-url", "origin"])).trim()
  // The queue service's own clone carries the queue's records at refs/yrd/<queue>/ (on hh: hh-dev~main/repo, its
  // newest change minutes old, while the primary's copy dates from weeks ago). That clone is what the release reads.
  const workdir = await workdirOf(gitIn(w.work), { cwd: w.work })
  await gitIn(join(workdir, "repo"))([
    "fetch",
    "--quiet",
    "--update-head-ok",
    "origin",
    "+refs/yrd/*:refs/yrd/*",
    "+refs/heads/main:refs/heads/main",
  ])
  // The remote keeps its URL and stops answering: what a seat sees when its git config routes the host to a refusal.
  renameSync(remote, `${remote}.unreachable`)
  try {
    const output = capture(w.work)
    const prepared = await publicCli.prepareAuthorRelease(author, output.io)
    expect(prepared, JSON.stringify(prepared)).toMatchObject({ kind: "eligible" })
    if (prepared.kind !== "eligible") throw new Error(JSON.stringify(prepared))
    using handle = prepared.handle
    await w.git(["worktree", "remove", author])
    await handle.retireAfterRelease()
    expect((await w.git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`])).trim()).toBe("")
    expect(output.stderr()).not.toContain("fetch failed")
  } finally {
    renameSync(`${remote}.unreachable`, remote)
  }
}, 60_000)

/** @failure A release that finds no merged history in the queue's own clone names the GitHub URL, not the clone it
 * read, and says nothing of how stale that clone is, so a merge the clone has not fetched yet reads as "never
 * submitted" (@cto 836daa1b F5, on #42832).
 * @level l3 @consumer tools/worktree.ts remove and reset composing prepareAuthorRelease
 */
it("a release with no history in the queue's own clone names that clone and its fetch age (#42832 F5)", async () => {
  const w = await world(":")
  await birthEventQueue(w.work, "main", { localStore: false })
  const opened = capture(w.work)
  expect(
    await runYrdProcess(
      ["bun", "yrd", "env", "open", "--bay", "unsubmitted", "--keep", "--json", "--expires", "1d"],
      opened.io,
    ),
    opened.stderr(),
  ).toBe(0)
  const author = (JSON.parse(opened.stdout()) as { path: string }).path
  await gitIn(author)(["commit", "--quiet", "--allow-empty", "-m", "author work, never submitted"])
  await w.git(["remote", "set-head", "origin", "main"])
  const remote = (await w.git(["remote", "get-url", "origin"])).trim()
  const workdir = await workdirOf(gitIn(w.work), { cwd: w.work })
  const clone = join(workdir, "repo")
  if (!existsSync(clone)) await w.git(["clone", "--quiet", remote, clone])
  await gitIn(clone)(["fetch", "--quiet", "origin", "+refs/yrd/*:refs/yrd/*"])

  const output = capture(w.work)
  const prepared = await publicCli.prepareAuthorRelease(author, output.io)
  expect(prepared, JSON.stringify(prepared)).toMatchObject({ kind: "none" })
  if (prepared.kind !== "none") throw new Error(JSON.stringify(prepared))
  expect(prepared.reason).toContain(`${clone} (the queue's own clone of ${remote}, last fetched `)
  expect(prepared.reason).toMatch(/last fetched \d+ s ago, at \d{4}-\d\d-\d\dT/)
  expect(prepared.reason).not.toMatch(new RegExp(`^${remote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#`))
}, 60_000)

/** A clean component at vendor/<name> whose module store lives under the root's .git/modules (default: dependency). */
async function addMaterializedDependency(w: World, name = "dependency"): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-env-submodule-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "env-open@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, "READY"), "materialized\n")
  await git(["add", "READY"])
  await git(["commit", "--quiet", "-m", "seed materialized dependency"])
  await git(["push", "--quiet", "origin", "main"])
  await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", remote, `vendor/${name}`])
  await w.git(["commit", "--quiet", "-m", `add materialized ${name}`])
  await w.git(["push", "--quiet", "origin", "main"])
}

describe("yrd env open prepares the retained environment", () => {
  it("resolves a configured relative workdir against the repository, not the caller's subdirectory", async () => {
    const w = await world(":")
    await w.git(["config", "yrd.workdir", "relative-state"])
    // The test pin's YRD_WORKDIR outranks git config; this row is about the config arm (hh 38659).
    const configArm = { ...process.env }
    delete configArm.YRD_WORKDIR
    const nested = join(w.work, "nested")
    mkdirSync(nested)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const cli = join(dirname(fileURLToPath(import.meta.url)), "../../../bin/yrd.ts")
    const run = await command(
      nested,
      [process.execPath, cli, "env", "open", selected, "--json", "--expires", "1d"],
      configArm,
    )
    expect(run, run.stderr).toMatchObject({ exit: 0 })
    const { path } = JSON.parse(run.stdout) as { path: string }
    // The queue root sits under the configured workdir since 25716 row 9; the root is what resolves (25848).
    expect(path.startsWith(join(w.work, "relative-state") + "/")).toBe(true)
    expect(path).toContain(`${sep}environments${sep}`)
    const listed = await command(nested, [process.execPath, cli, "env", "list", "--json"], configArm)
    expect(listed, listed.stderr).toMatchObject({ exit: 0 })
    expect(JSON.parse(listed.stdout)).toMatchObject({ environments: [{ path, head: selected }] })
  })

  // The library materializer cannot prove this process boundary: a plain
  // commit needs no tool, and a required CLI must return a trustworthy result.
  it.each(["plain", "missing", "malformed", "partial", "mismatched"])(
    "honours the git-super boundary when %s",
    async (mode) => {
      const w = await world(":")
      const plain = (await w.git(["rev-parse", "HEAD"])).trim()
      await addMaterializedDependency(w)
      const selected = mode === "plain" ? plain : (await w.git(["rev-parse", "HEAD"])).trim()
      const bin = join(w.work, "fixture-bin")
      mkdirSync(bin)
      const git = Bun.which("git")
      const sh = Bun.which("sh")
      expect(git).not.toBeNull()
      expect(sh).not.toBeNull()
      symlinkSync(git!, join(bin, "git"))
      symlinkSync(sh!, join(bin, "sh"))
      if (mode === "malformed") {
        writeFileSync(join(bin, "git-super"), "#!/bin/sh\nprintf 'not-json\\n'\n")
        chmodSync(join(bin, "git-super"), 0o755)
      } else if (mode === "partial" || mode === "mismatched") {
        // Valid JSON and exit zero are insufficient: the external report must
        // attest this exact path/commit and complete, not partial, success.
        writeFileSync(
          join(bin, "git-super"),
          `#!${process.execPath}\nconsole.log(JSON.stringify({
        state: "updated", partial: ${mode === "partial"},
        path: process.argv[5], requested: process.argv[6],
        commit: ${mode === "mismatched" ? '"0".repeat(40)' : "process.argv[6]"},
        gitmodules: true,
        gitlinks: {considered: 1, borrowed: 1, fetched: 0, absent: 0},
        repositories: [{repository: process.cwd(), state: "updated", refs: []}]
      }))\n`,
        )
        chmodSync(join(bin, "git-super"), 0o755)
      }
      const cli = join(dirname(fileURLToPath(import.meta.url)), "../../../bin/yrd.ts")
      const run = await command(w.work, [process.execPath, cli, "env", "open", selected, "--json", "--expires", "1d"], {
        ...process.env,
        PATH: bin,
        YRD_GIT_SUPER_BIN: join(bin, "git-super"),
      })
      if (mode === "plain") {
        expect(run, run.stderr).toMatchObject({ exit: 0 })
        const { path } = JSON.parse(run.stdout) as { path: string }
        expect(existsSync(join(path, ".gitmodules"))).toBe(false)
        expect((await gitIn(path)(["rev-parse", "HEAD"])).trim()).toBe(plain)
      } else {
        expect(run, run.stderr).toMatchObject({ exit: 2, stdout: "" })
        expect(run.stderr).toContain(mode === "missing" ? "requires git-super" : "malformed git-super")
        const listed = capture(w.work)
        expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io)).toBe(0)
        expect(JSON.parse(listed.stdout())).toEqual({ environments: [] })
      }
    },
  )

  it.each(["branch", "unknown", "blob"])("refuses a %s before creating an environment", async (kind) => {
    const w = await world(":")
    const operand =
      kind === "branch"
        ? "main"
        : kind === "unknown"
          ? "0".repeat(40)
          : (await w.git(["rev-parse", "HEAD:.yrd.yml"])).trim()
    const run = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", operand, "--json", "--expires", "1d"], run.io)).toBe(2)
    expect(run.stderr()).toContain(operand)
    expect(run.stdout()).toBe("")
    const listed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io)).toBe(0)
    expect(JSON.parse(listed.stdout())).toEqual({ environments: [] })
  })

  it("opens the exact commit detached and runs that commit's setup", async () => {
    const w = await world("printf 'selected commit\\n' > selected-setup.txt")
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    writeFileSync(join(w.work, ".yrd.yml"), "setup: printf 'newer commit\\n' > selected-setup.txt\n")
    await w.git(["add", ".yrd.yml"])
    await w.git(["commit", "--quiet", "-m", "change setup after selected commit"])
    await w.git(["push", "--quiet", "origin", "main"])
    const current = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    expect((await gitIn(path)(["rev-parse", "HEAD"])).trim()).toBe(selected)
    expect((await gitIn(path)(["branch", "--show-current"])).trim()).toBe("")
    expect(readFileSync(join(path, "selected-setup.txt"), "utf8")).toBe("selected commit\n")
    expect((await w.git(["rev-parse", "HEAD"])).trim()).toBe(current)
  })

  it("runs the target's declared setup after materialization", async () => {
    const w = await world(
      "bun --version >/dev/null && test -f vendor/dependency/READY && printf '%s\\n' \"$YRD_REPO\" > setup-ready.txt",
    )
    await addMaterializedDependency(w)
    const run = capture(w.work)

    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await runYrdProcess(["bun", "yrd", "env", "open", selected, "--expires", "1d"], run.io), run.stderr()).toBe(
      0,
    )

    const bay = run.stdout().trim()
    expect(run.stderr()).toContain("detached")
    expect(run.stderr()).toContain("cut from")
    expect(run.stderr()).not.toMatch(/reus/iu)
    expect(readFileSync(join(bay, "setup-ready.txt"), "utf8")).toBe(`${bay}\n`)
    expect((await gitIn(bay)(["branch", "--show-current"])).trim()).toBe("")
  })

  it("opens the same exact commit twice without attaching or moving its branch", async () => {
    const w = await world('printf \'%s\\n%s\\n\' "$YRD_BASE_SHA" "$YRD_CANDIDATE_SHA" > setup-tree.txt')
    await w.git(["checkout", "--quiet", "-b", "task/reopened"])
    writeFileSync(join(w.work, "branch.txt"), "branch change\n")
    await w.git(["add", "branch.txt"])
    await w.git(["commit", "--quiet", "-m", "change on retained branch"])
    const candidate = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    writeFileSync(join(w.work, "main.txt"), "target change\n")
    await w.git(["add", "main.txt"])
    await w.git(["commit", "--quiet", "-m", "advance target"])
    await w.git(["push", "--quiet", "origin", "main"])
    const { path: bay } = await openEnvironment(w.work, candidate)
    expect(readFileSync(join(bay, "setup-tree.txt"), "utf8")).toBe(`${candidate}\n${candidate}\n`)

    const { path: reopened } = await openEnvironment(w.work, candidate)
    expect(reopened).not.toBe(bay)
    expect(readFileSync(join(reopened, "setup-tree.txt"), "utf8")).toBe(`${candidate}\n${candidate}\n`)
    expect((await w.git(["rev-parse", "refs/heads/task/reopened"])).trim()).toBe(candidate)
  })

  it("keeps failed setup evidence through fresh, eligible, held and standing cleanup rounds", async () => {
    const command = "printf 'setup exploded\\n' >&2; exit 23"
    for (const mode of ["plain", "held", "standing"] as const) {
      const fixture = await world(command)
      await birthEventQueue(fixture.work, "main")
      const run = capture(fixture.work)
      const holdReason = "F5 failed setup evidence"
      const flags = mode === "held" ? ["--hold", holdReason] : mode === "standing" ? ["--keep"] : []

      const selected = (await fixture.git(["rev-parse", "HEAD"])).trim()
      expect(await runYrdProcess(["bun", "yrd", "env", "open", selected, ...flags, "--expires", "1d"], run.io)).toBe(2)

      const listed = capture(fixture.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io), listed.stderr()).toBe(0)
      const rows = JSON.parse(listed.stdout()) as { environments: { path: string }[] }
      expect(rows.environments).toHaveLength(1)
      const bay = rows.environments[0]!.path
      expect(run.stdout()).toBe("")
      expect(existsSync(bay)).toBe(true)
      expect(await fixture.git(["worktree", "list", "--porcelain"])).toContain(bay)
      expect((await gitIn(bay)(["branch", "--show-current"])).trim()).toBe("")
      expect(run.stderr()).toContain(command)
      expect(run.stderr()).toContain("exit 23")
      expect(run.stderr()).toContain("exit 23 is not a verdict")
      expect(run.stderr()).toContain("setup exploded")
      expect(run.stderr()).toContain(bay)

      const failureText = run.stderr()
      const logMatch = /^log (.+setup\.log)$/mu.exec(failureText)
      expect(logMatch, failureText).not.toBeNull()
      const setupLog = logMatch![1]!
      expect(relative(bay, setupLog).startsWith(`..${sep}`)).toBe(true)
      const setupBytes = readFileSync(setupLog)
      expect(setupBytes.toString("utf8")).toBe("setup exploded\n")
      const gitDir = (await gitIn(bay)(["rev-parse", "--absolute-git-dir"])).trim()
      const opening = readEnvOpenRecord(gitDir)
      if (opening.status !== "recorded") throw new Error(`failed setup opening: ${JSON.stringify(opening)}`)

      for (const aged of mode === "plain" ? [false, true] : [true]) {
        if (aged) {
          writeEnvOpenRecord(gitDir, {
            ...opening.record,
            at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
            // The bay was opened with --expires; aging it past the grace must also age its expiry, or the
            // keep-rule would hold a bay this test means to be eligible.
            expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          })
        }
        const round = capture(fixture.work)
        const exit = await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], round.io)
        expect(exit, round.stderr()).toBe(0)
        const outcome = JSON.parse(round.stdout()) as { log: string }
        const journal = readFileSync(outcome.log, "utf8")
        const closes = mode === "plain" && aged
        const why =
          mode === "held"
            ? `held: ${holdReason}`
            : mode === "standing"
              ? "opening lifetime standing"
              : aged
                ? "native retained removal proof accepted"
                : `fresh: opened ${opening.record.at}`
        const evidence = `${mode}, aged=${aged}\n${round.stderr()}\n${journal}`
        expect(round.stderr(), evidence).toContain(`yrd: environment ${bay}: ${closes ? "closed" : "kept"}: ${why}\n`)
        expect(existsSync(bay), evidence).toBe(!closes)
        const registration = await fixture.git(["worktree", "list", "--porcelain"])
        if (closes) expect(registration, evidence).not.toContain(bay)
        else expect(registration, evidence).toContain(bay)
        expect(existsSync(setupLog), evidence).toBe(true)
        expect(readFileSync(setupLog), evidence).toEqual(setupBytes)
        expect(run.stderr()).toBe(failureText)
      }
    }
  })

  /**
   * @failure 34711: a bay opened with a recorded expiry shorter than the 24 h fresh grace (a queue bay's 2 h) was
   *          kept as "fresh" until the grace ran out, so its recorded lifetime was never enforced.
   * @level l2 (real `yrd env open --expires` and `yrd queue run` sweep)
   * @consumer the queue's environment sweep, and every host disk the expired bays filled
   */
  it("closes a bay whose recorded expiry has passed inside the fresh grace, and keeps one whose expiry has not (34711)", async () => {
    for (const passed of [false, true]) {
      const fixture = await world("true")
      await birthEventQueue(fixture.work, "main")
      const run = capture(fixture.work)
      const selected = (await fixture.git(["rev-parse", "HEAD"])).trim()
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", selected, "--expires", "2h"], run.io),
        run.stderr(),
      ).toBe(0)
      const bay = run.stdout().trim()
      const gitDir = (await gitIn(bay)(["rev-parse", "--absolute-git-dir"])).trim()
      const opening = readEnvOpenRecord(gitDir)
      if (opening.status !== "recorded") throw new Error(`opening: ${JSON.stringify(opening)}`)
      // Opened 3 h ago: well inside the 24 h grace. Its 2 h lifetime has passed, or (control) still runs.
      const expiresAt = new Date(Date.now() + (passed ? -60 : 60) * 60 * 1000).toISOString()
      writeEnvOpenRecord(gitDir, {
        ...opening.record,
        at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
        expiresAt,
      })

      const round = capture(fixture.work)
      const exit = await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], round.io)
      expect(exit, round.stderr()).toBe(0)
      const why = passed ? "closed: native retained removal proof accepted" : `kept: fresh: opened`
      expect(round.stderr(), `passed=${passed}\n${round.stderr()}`).toContain(`yrd: environment ${bay}: ${why}`)
      expect(existsSync(bay)).toBe(!passed)
    }
  })

  /**
   * @failure 26906: `yrd env open`'s failed-setup report dropped the frozen-lockfile diagnosis,
   *          and the retained bay's lockfile was left rewritten by it, so the caller could not
   *          tell its own starting bytes from the diagnosis's dependency change.
   * @level l2 (real `bun install --frozen-lockfile` refusal through `yrd env open`)
   * @consumer every seat whose environment setup fails a frozen install
   */
  it("keeps a failed frozen install's lockfile bytes and names the diagnosis (26906)", async () => {
    const w = await world("bun install --frozen-lockfile")
    const manifest = (version: string): string =>
      `${JSON.stringify(
        { dependencies: { "fixture-dep": `file:./vendor-${version}` }, name: "fixture-root", version: "0.0.0" },
        null,
        2,
      )}\n`
    await w.git(["checkout", "--quiet", "main"])
    for (const version of ["1.0.0", "2.0.0"]) {
      mkdirSync(join(w.work, `vendor-${version}`), { recursive: true })
      writeFileSync(
        join(w.work, `vendor-${version}`, "package.json"),
        `${JSON.stringify({ name: "fixture-dep", version }, null, 2)}\n`,
      )
    }
    writeFileSync(join(w.work, "package.json"), manifest("1.0.0"))
    // The one moment a lockfile is GENERATED rather than diffed: a real, offline `bun install`
    // against the BEFORE manifest, in the fixture's own work tree.
    const seeded = await command(w.work, ["bun", "install"])
    expect(seeded, seeded.stderr).toMatchObject({ exit: 0 })
    const locked = readFileSync(join(w.work, "bun.lock"), "utf8")
    // The candidate raises the dependency in package.json ALONE, never touching the lockfile:
    // 24140's own repro for a `bun install --frozen-lockfile` that refuses without naming what moved.
    writeFileSync(join(w.work, "package.json"), manifest("2.0.0"))
    await w.git(["add", "package.json", "bun.lock", "vendor-1.0.0", "vendor-2.0.0"])
    await w.git(["commit", "--quiet", "-m", "raise the dependency without the lockfile"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "frozen", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(2)

    const listed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io), listed.stderr()).toBe(0)
    const rows = JSON.parse(listed.stdout()) as { environments: { path: string }[] }
    expect(rows.environments).toHaveLength(1)
    const bay = rows.environments[0]!.path
    expect(existsSync(bay), run.stderr()).toBe(true)
    // The failure text names the diagnosis and what moved.
    expect(run.stderr()).toContain("frozen-lockfile diagnosis")
    expect(run.stderr()).toContain("fixture-dep")
    // And the retained bay's tracked lockfile is byte-identical to the candidate's.
    expect(readFileSync(join(bay, "bun.lock"), "utf8")).toBe(locked)
  })

  /**
   * @failure 31669: `yrd env open` exited 2 on historical commits whose lockfile had transitive
   *          registry resolver drift under a newer Bun version while workspace manifests matched,
   *          even though the unfrozen re-resolve succeeded and restored `bun.lock` to HEAD.
   * @level l2 (`yrd env open --json` through `runSetup` and `inspectFrozenLockfile`)
   * @consumer seats and benchmark runners provisioning historical commits via `yrd env open`
   */
  it("accepts and records transitive lockfile resolver drift on env open while keeping bun.lock at HEAD (31669)", async () => {
    const w = await world("bun ./setup.mjs --frozen-lockfile")
    await w.git(["checkout", "--quiet", "main"])
    const beforeLock = `${JSON.stringify(
      {
        lockfileVersion: 1,
        packages: { "@esbuild/linux-x64": ["@esbuild/linux-x64@0.25.12", {}] },
        workspaces: { "": { dependencies: { vitepress: "1.6.3" }, name: "fixture-root" } },
      },
      null,
      2,
    )}\n`
    const afterLock = `${JSON.stringify(
      {
        lockfileVersion: 1,
        packages: { "@esbuild/linux-x64": ["@esbuild/linux-x64@0.21.5", {}] },
        workspaces: { "": { dependencies: { vitepress: "1.6.3" }, name: "fixture-root" } },
      },
      null,
      2,
    )}\n`
    writeFileSync(
      join(w.work, "package.json"),
      `${JSON.stringify({ dependencies: { vitepress: "1.6.3" }, name: "fixture-root", version: "0.0.0" }, null, 2)}\n`,
    )
    writeFileSync(join(w.work, "bun.lock"), beforeLock)
    writeFileSync(
      join(w.work, "setup.mjs"),
      [
        'import { writeFileSync } from "node:fs"',
        "if (process.argv.includes('--frozen-lockfile')) {",
        "  console.error('error: lockfile had changes, but lockfile is frozen')",
        "  process.exit(1)",
        "}",
        `writeFileSync("bun.lock", ${JSON.stringify(afterLock)})`,
        'writeFileSync("setup-ready.txt", "installed\\n")',
      ].join("\n"),
    )
    await w.git(["add", "package.json", "bun.lock", "setup.mjs"])
    await w.git(["commit", "--quiet", "-m", "commit Bun 1.4.3 lockfile"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)

    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "transitive-drift", "--json", "--expires", "1d"],
        run.io,
      ),
      run.stderr(),
    ).toBe(0)

    const opened = JSON.parse(run.stdout()) as { path: string }
    expect(readFileSync(join(opened.path, "setup-ready.txt"), "utf8")).toBe("installed\n")
    expect(readFileSync(join(opened.path, "bun.lock"), "utf8")).toBe(beforeLock)
    expect(run.stderr()).toContain("transitive-drift: setup accepted transitive lockfile resolver drift")
    expect(run.stderr()).toContain("frozen-lockfile-drift.log")
    const logMatch = /diagnosis ([^\s)]+frozen-lockfile-drift\.log)/u.exec(run.stderr())
    expect(logMatch?.[1]).toBeDefined()
    expect(readFileSync(logMatch![1]!, "utf8")).toContain(
      "@esbuild/linux-x64: @esbuild/linux-x64@0.25.12 -> @esbuild/linux-x64@0.21.5",
    )
  })
})

describe("yrd env close preserves anything it cannot safely remove", () => {
  /** @failure A preview reaches teardown/removal or preservation, or promises removal without custody proof.
   * @level l2 @consumer WIP cleanup callers inspecting an environment before any delete
   */
  it.each([false, true])("previews admission without lifecycle writes (preserve=%s)", async (preserve) => {
    const teardown = preserve ? "printf touched > ../preview-teardown-ran.txt" : undefined
    const w = await world(":", teardown)
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, head)
    // 33552: the preview asks the worktree CLI's preserve --check like the call does, so it needs the CLI; the stub
    // passes the check and logs that the preview ran only the check, never a preserve.
    const log = join(w.work, "preserve-calls.log")
    if (preserve) {
      installStubWorktreePreserve(w.work, { check: "pass", log })
      writeFileSync(log, "")
      writeFileSync(join(path, "root-dirt.txt"), "keep these bytes\n")
    }
    const registration = await w.git(["worktree", "list", "--porcelain", "-z"])
    const refs = await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])
    for (const json of [true, false]) {
      const output = capture(w.work)
      output.io.liveEnvironmentUse = async () => []
      expect(
        await runYrdProcess(
          [
            "bun",
            "yrd",
            "env",
            "close",
            path,
            "--dry-run",
            ...(preserve ? ["--preserve"] : []),
            ...(json ? ["--json"] : []),
          ],
          output.io,
        ),
        output.stderr(),
      ).toBe(0)
      if (json) {
        expect(JSON.parse(output.stdout())).toMatchObject({
          dryRun: true,
          path: realpathSync(path),
          head,
          admitted: true,
          checked: [
            "registration",
            "roots",
            "lock",
            "private-content",
            "live-use",
            "census",
            preserve ? "preserve" : "clean",
          ],
          notChecked: ["component-custody", "retention", "remote-reread", "teardown"],
          preserve: { requested: preserve, dirty: preserve ? ["?? root-dirt.txt"] : [] },
          teardown: teardown ?? null,
          liveEnvironmentUseChecked: true,
        })
        expect(JSON.parse(output.stdout())).not.toHaveProperty("wouldRemove")
      } else {
        expect(output.stdout()).toContain("would be admitted")
        expect(output.stdout()).toMatch(/component custody.*retention.*teardown.*real close/is)
      }
      expect(existsSync(path)).toBe(true)
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).toBe(registration)
      expect(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refs)
      expect(existsSync(join(dirname(path), "preview-teardown-ran.txt"))).toBe(false)
      if (preserve) expect(readFileSync(join(path, "root-dirt.txt"), "utf8")).toBe("keep these bytes\n")
    }
    if (preserve) expect(readFileSync(log, "utf8")).toBe("check\ncheck\n")
  })

  /**
   * @failure 28120: symlinked environment paths missed kernel-resolved cwd holders.
   * @level l1 (real filesystem symlink at the shared containment boundary)
   * @consumer the queue's early holder filter and authoritative close admission
   */
  it("finds a holder through a symlinked environment path (28120)", () => {
    const root = mkdtempSync(join(tmpdir(), "yrd-holder-symlink-"))
    roots.push(root)
    const target = join(root, "physical")
    const alias = join(root, "alias")
    mkdirSync(target)
    symlinkSync(target, alias, "dir")
    const holder = { pid: 4242, cwd: realpathSync(target) }
    expect(environmentCwdHolder(alias, { rows: [holder], unreadable: [], complete: true, mechanism: "proc" })).toEqual(
      holder,
    )
  })

  /**
   * @failure 28991: `yrd env close --retain --json` consumed the `--json` flag as
   *          the retention directory and resolved it against the caller's cwd, so
   *          the close wrote a git-super retention tree into a `--json/` directory
   *          in whatever directory yrd ran in - on Oct 13 00:39 the shared CODE
   *          projection /hh/dev, which the root-shape guard read as a new root entry.
   * @level   l2 (real CLI against a real retained worktree)
   * @consumer every caller whose `--retain` value is not an absolute path
   */
  it("refuses a non-absolute --retain instead of resolving it against the caller's cwd (28991)", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const run = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--retain", "--json"], run.io), run.stderr()).toBe(
      2,
    )
    expect(run.stderr()).toContain("--retain")
    expect(run.stderr()).toMatch(/\babsolute\b/)
    expect(existsSync(join(w.work, "--json"))).toBe(false)
    expect(existsSync(path)).toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
  })

  /** @failure Automatic custody is lost on a plain checkout, its keep is mistaken for a removal,
   * or manual/no-rehome closes accidentally acquire the automatic policy.
   * @level l2
   * @consumer the automatic close caller crossing the selected GitSuper CLI boundary
   */
  it.each(["manual", "no-rehome", "blocked", "unknown", "malformed-status", "malformed-detail"] as const)(
    "forwards explicit automatic component custody through selected Git and handles %s",
    async (mode) => {
      const w = await world(":")
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      const shim = join(dirname(w.work), "custody-git-super")
      const calls = join(dirname(w.work), "custody-git-super.jsonl")
      writeFileSync(calls, "")
      const custody = {
        status: mode === "malformed-status" ? "unexpected" : mode === "unknown" ? "unknown" : "blocked",
        component: "component",
        source: "persistent primary",
        ...(mode === "malformed-detail" ? {} : { detail: "unproved component commit", oid: "a".repeat(40) }),
      }
      writeFileSync(
        shim,
        `#!${process.execPath}\nimport {appendFileSync} from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({args, marker:process.env.YRD_SELECTED_TEST_MARKER})+"\\n");
console.log(JSON.stringify(args.includes("--component-custody")
  ? {state:"unchanged",path:args[3],reason:"component-custody",custody:${JSON.stringify(custody)}}
  : {state:"unchanged",path:args[3],reason:"borrowed",borrowers:["fixture borrower"]}));\n`,
        { mode: 0o700 },
      )
      vi.stubEnv("YRD_GIT_SUPER_BIN", shim)
      vi.stubEnv("YRD_SELECTED_TEST_MARKER", "custody-forwarding")
      const automatic = mode !== "manual" && mode !== "no-rehome"
      const policy = { primaryRoot: w.work, targetBranch: "main" }
      const closed = capture(w.work)
      const closing = closeEnvironment(
        path,
        {
          json: true,
          ...(mode === "no-rehome" ? { noRehome: true } : {}),
          ...(automatic ? { componentCustody: policy } : {}),
        },
        closed.io,
      )
      if (mode.startsWith("malformed")) {
        await expect(closing).rejects.toThrow("malformed git-super removal proof")
        expect(closed.stdout()).toBe("")
      } else {
        expect(await closing, closed.stderr()).toBe(0)
        if (!automatic && mode !== "no-rehome") {
          // One success receipt asserts its FULL key set (and every stage key), so an accidentally
          // dropped field — the per-stage `stages` timings instrumenting #41802 — fails the gate
          // instead of silently disappearing. `manual` closes a submodule-free environment with no
          // remainder, so the receipt carries exactly `closed` and `stages`.
          const receipt = JSON.parse(closed.stdout()) as { closed: string; stages: Record<string, number> }
          expect(Object.keys(receipt).sort()).toEqual(["closed", "stages"])
          expect(Object.keys(receipt.stages).sort()).toEqual([
            "admit",
            "elapsed",
            "inspect",
            "private-check",
            "removal",
            "resolve",
            "retirement",
            "teardown",
          ])
        } else {
          expect(JSON.parse(closed.stdout())).toMatchObject(
            automatic
              ? { kept: path, reason: "component-custody", custody }
              : { kept: path, reason: "borrowed", borrowers: ["fixture borrower"] },
          )
        }
      }
      expect(existsSync(path)).toBe(mode !== "manual")
      const removes = readFileSync(calls, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const value: unknown = JSON.parse(line)
          if (
            typeof value !== "object" ||
            value === null ||
            !("marker" in value) ||
            typeof value.marker !== "string" ||
            !("args" in value) ||
            !Array.isArray(value.args)
          ) {
            throw new Error("malformed selected GitSuper shim record")
          }
          const args: unknown[] = value.args
          if (!args.every((argument): argument is string => typeof argument === "string")) {
            throw new Error("malformed selected GitSuper shim arguments")
          }
          return { marker: value.marker, args }
        })
      expect(removes).toHaveLength(mode === "manual" ? 0 : 1)
      if (removes[0] !== undefined) {
        expect(removes[0].marker).toBe("custody-forwarding")
        const flag = removes[0].args.indexOf("--component-custody")
        if (automatic) {
          expect(flag).toBeGreaterThan(-1)
          expect(JSON.parse(removes[0].args[flag + 1]!)).toEqual(policy)
        } else expect(flag).toBe(-1)
      }
    },
  )

  /**
   * 29073 (@cto shape A): yrd reaches the worktree preserve across the CLI boundary at
   * `${root}/tools/worktree.ts` (never a workspace dependency on bearly). This fixture stands in for
   * that CLI — the real verb and the real preserve are proven in vendor/bearly's own suite (the
   * `preserve` verb over preserveSlotState) — so these rows prove YRD's half of the contract: it
   * spawns the CLI, reads the JSON receipt, passes each ref to `git super worktree remove --preserved`,
   * and admits the dirty store only because the ref resolves in it. Like the real verb, the stub
   * writes one recovery ref in the ROOT store and one in each dirty component's own store, under the
   * SAME ref name, and returns them in the receipt.
   */
  function installStubWorktreePreserve(
    root: string,
    options: {
      badReceipt?: boolean
      badPath?: boolean
      exitOverride?: number
      stderr?: string
      noReceipt?: boolean
      failIfPathExists?: string
      /** Repositories the stub reports as consulted and skipped, as bearly does since 29392 (29406). */
      skipped?: ReadonlyArray<{ path: string; head: string; reason: string }>
      /**
       * How the stub answers `preserve --check` (33552). Default "real": the real tool's verdict shape — refuse (4) an
       * environment whose root or dirty component is not on an eligible attached branch, nothing (3) when clean, else
       * pass (0). "old-tool" is a worktree CLI from before --check (the planner's unknown-flag refusal). The real
       * verdicts are proven in the dev repo's tools/worktree-publication.slow.test.ts (33557, @cto 0576f4ca).
       */
      check?: "real" | "old-tool" | "refuse" | "pass" | "nothing" | "preserved" | "exit-5"
      /** Append "check" or "preserve" per invocation to this file. */
      log?: string
      /**
       * Fault seam (30814): every preserve after the first answers clean, exit 3. The real tool re-saves surviving dirt
       * on a second pass, so this ending is reachable only through a tool fault or a future tool change.
       */
      cleanAfterFirst?: boolean
    } = {},
  ): void {
    mkdirSync(join(root, "tools"), { recursive: true })
    const source = STUB_WORKTREE_PRESERVE_CLI.replace("__BAD_RECEIPT__", options.badReceipt === true ? "true" : "false")
      .replace("__BAD_PATH__", options.badPath === true ? "true" : "false")
      .replace("__STDERR__", JSON.stringify(options.stderr ?? ""))
      .replace("__NO_RECEIPT__", options.noReceipt === true ? "true" : "false")
      .replace("__FAIL_IF_PATH_EXISTS__", JSON.stringify(options.failIfPathExists ?? ""))
      .replace("__EXIT_OVERRIDE__", options.exitOverride === undefined ? '""' : String(options.exitOverride))
      .replace("__SKIPPED__", JSON.stringify(options.skipped ?? []))
      .replace("__CHECK_MODE__", JSON.stringify(options.check ?? "real"))
      .replace("__LOG__", JSON.stringify(options.log ?? ""))
      .replaceAll("__CLEAN_AFTER_FIRST__", options.cleanAfterFirst === true ? "true" : "false")
    writeFileSync(join(root, "tools", "worktree.ts"), source)
  }

  const STUB_WORKTREE_PRESERVE_CLI = `#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

const argv = process.argv.slice(2)
const target = argv[1]
if (argv[0] !== "preserve" || target === undefined) {
  console.error("stub worktree: usage: preserve <path> [--json]")
  process.exit(64)
}
const git = (cwd, args, env) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", ...(env === undefined ? {} : { env }) })
  if (r.status !== 0) {
    console.error("stub worktree: git " + args.join(" ") + " failed: " + r.stderr)
    process.exit(70)
  }
  return r.stdout.trim()
}
const dirty = (cwd) =>
  git(cwd, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"]).length > 0
// The real preserve writes each repository's snapshot onto its ATTACHED issue branch and refuses a detached HEAD or
// main before any write (dev tools/worktree.ts selectPreserveDestinations). The stub keeps that destination rule so a
// yrd row can never pass on a destination the real tool does not use (33557).
const attached = (cwd) => {
  const r = spawnSync("git", ["-C", cwd, "symbolic-ref", "-q", "HEAD"], { encoding: "utf8" })
  return r.status === 0 ? r.stdout.trim() : ""
}
const eligible = (ref) => ref.startsWith("refs/heads/") && ref !== "refs/heads/main"
const snapshot = (cwd) => {
  const index = join(mkdtempSync(join(tmpdir(), "stub-preserve-")), "index")
  const env = { ...process.env, GIT_INDEX_FILE: index }
  git(cwd, ["read-tree", "HEAD"], env)
  git(cwd, ["add", "-A"], env)
  const tree = git(cwd, ["write-tree"], env)
  return git(cwd, ["commit-tree", tree, "-p", git(cwd, ["rev-parse", "HEAD"]), "-m", "stub worktree preserve"], env)
}
const components = []
if (existsSync(join(target, ".gitmodules"))) {
  for (const line of git(target, ["config", "-f", ".gitmodules", "--list"]).split("\\n")) {
    const eq = line.indexOf("=")
    if (eq < 0 || !line.slice(0, eq).endsWith(".path")) continue
    components.push(line.slice(eq + 1))
  }
}
const dirtyComponents = components.filter((path) => existsSync(join(target, path)) && dirty(join(target, path)))
const required = dirtyComponents.length > 0 || dirty(target) ? [".", ...dirtyComponents] : []
const ineligible = required
  .map((path) => ({ path, ref: attached(path === "." ? target : join(target, path)) }))
  .find((entry) => !eligible(entry.ref))
const refusal = ineligible === undefined
  ? undefined
  : "preserve: " + ineligible.path + " (" + target + ") custody preflight failed: attached branch " + ineligible.ref +
    " is not an eligible issue branch; no preserve refs written; retain the environment"
const checking = argv.includes("--check")
const log = __LOG__
if (log !== "") appendFileSync(log, (checking ? "check" : "preserve") + "\\n")
if (checking) {
  const mode = __CHECK_MODE__
  const answer = (body, code) => {
    process.stdout.write(JSON.stringify({ schema: "bearly-worktree-preserve/1", slot: basename(target), path: target, ref: null, sha: null, submodules: [], skipped: [], ...body }) + "\\n")
    process.exit(code)
  }
  if (mode === "real") {
    if (refusal !== undefined) {
      console.error("[worktree] preserve --check: a real preserve of " + basename(target) + " would refuse: " + refusal)
      process.exit(4)
    }
    if (required.length === 0) answer({ preserved: false, reason: "clean" }, 3)
    answer({ preserved: false, checked: true, reason: "dirty" }, 0)
  }
  if (mode === "old-tool") {
    console.error("[worktree] Unknown flag for preserve: --check")
    process.exit(1)
  }
  if (mode === "refuse") {
    console.error("[worktree] preserve --check: a real preserve of " + basename(target) + " would refuse: attached branch  is not an eligible issue branch")
    process.exit(4)
  }
  if (mode === "pass") answer({ preserved: false, checked: true, reason: "dirty" }, 0)
  if (mode === "nothing") answer({ preserved: false, reason: "clean" }, 3)
  if (mode === "preserved") answer({ preserved: true, checked: true, reason: "dirty" }, 0)
  console.error("stub worktree: check crashed")
  process.exit(5)
}
const bad = __BAD_RECEIPT__
const badPath = __BAD_PATH__
// The preserve verb's exit code for the two honest endings: 0 (preserved) or 3
// (nothing preserved). An override forces an unexpected exit to prove yrd refuses it.
const exitOverride = __EXIT_OVERRIDE__
const skipped = __SKIPPED__
process.stderr.write(__STDERR__)
if (__NO_RECEIPT__) process.exit(exitOverride === "" ? 1 : Number(exitOverride))
const failIfPathExists = __FAIL_IF_PATH_EXISTS__
if (failIfPathExists !== "" && existsSync(join(target, failIfPathExists))) {
  console.error("stub worktree: second preserve refused after teardown")
  process.exit(9)
}
const receipt = (body) => {
  const out = bad ? { ...body, schema: "stub-worktree-preserve/1" } : { ...body }
  if (badPath) delete out.path
  process.stdout.write(JSON.stringify(out) + "\\n")
}
const slot = basename(target)
const firstDone = process.argv[1] + "." + basename(target) + ".first-done"
if (__CLEAN_AFTER_FIRST__ && existsSync(firstDone)) {
  receipt({ schema: "bearly-worktree-preserve/1", slot, path: target, preserved: false, reason: "clean", ref: null, sha: null, submodules: [], skipped })
  process.exit(3)
}
if (required.length === 0) {
  receipt({ schema: "bearly-worktree-preserve/1", slot, path: target, preserved: false, reason: "clean", ref: null, sha: null, submodules: [], skipped })
  process.exit(exitOverride === "" ? 3 : Number(exitOverride))
}
if (refusal !== undefined) {
  console.error("[worktree] " + refusal)
  process.exit(exitOverride === "" ? 1 : Number(exitOverride))
}
const save = (cwd) => {
  const ref = attached(cwd)
  const sha = snapshot(cwd)
  git(cwd, ["update-ref", ref, sha])
  git(cwd, ["push", "origin", sha + ":" + ref])
  return { ref, sha }
}
const submodules = dirtyComponents.map((path) => ({ path, ...save(join(target, path)) }))
const root = save(target)
if (__CLEAN_AFTER_FIRST__) writeFileSync(firstDone, "")
receipt({ schema: "bearly-worktree-preserve/1", slot, path: target, preserved: true, reason: "dirty", ref: root.ref, sha: root.sha, submodules, skipped })
process.exit(exitOverride === "" ? 0 : Number(exitOverride))
`

  /**
   * @failure 29073: a dirty abandoned environment had NO sanctioned preserve-then-remove path -
   *          `yrd env close` refuses dirt and the destructive git verbs are banned, so an
   *          environment whose uncommitted bytes forensics judged worthless could not be retired
   *          at all. `--preserve` composes the ONE existing worktree preserve (bearly's
   *          preserveSlotState) before the clean gate. That implementation's own test
   *          (vendor/bearly tests/worktree-preserve.slow.test.ts) proves the live index and
   *          worktree are untouched; this test proves the flag composes it and that ROOT and
   *          COMPONENT dirt both land under the existing custody convention.
   * @level   l2 (real CLI, real bare remote, real materialized submodule)
   * @consumer every seat closing an abandoned environment whose dirt cannot be committed
   */
  it("env close --preserve composes the one worktree preserve for ROOT and COMPONENT dirt (29073)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    // yrd resolves the preserve CLI through the superproject root it already holds (one stated path).
    installStubWorktreePreserve(w.work)
    const { path, branch } = await openAttachedEnvironment(
      w.work,
      (await w.git(["rev-parse", "HEAD"])).trim(),
      "preserve-1",
    )
    // The real preserve refuses a dirty component on a detached HEAD too, so the component works on its own issue branch.
    await gitIn(join(path, "vendor/dependency"))(["switch", "--quiet", "-c", `${branch}-dependency`])

    // Dirty root AND dirty component: the class the plain close refuses.
    writeFileSync(join(path, "root-dirt.txt"), "root preserved\n")
    writeFileSync(join(path, "vendor/dependency/READY"), "component preserved\n")
    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io), refused.stderr()).toBe(2)
    expect(refused.stderr()).toContain("is dirty")
    expect(refused.stderr()).toContain("--preserve")
    expect(existsSync(path)).toBe(true)

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(run.stderr()).toContain("preserved dirty state")
    // 29101 landed (bearly bda68df): the preserve now also keeps a divergent staged index,
    // recoverable at <ref>^2, so the retired working-tree-only claim must NOT reappear here.
    expect(run.stderr()).not.toContain("a staged version that differs from it is not kept")
    // yrd forwarded the COMPONENT ref too: the close SUCCEEDED with a dirty component, which
    // git super admits only against a preserved ref that resolves in that component's own store.
    expect(run.stderr()).toContain("submodules: vendor/dependency@")
    expect(existsSync(path)).toBe(false)

    // The help names both saves now that teardown writes are preserved.
    const help = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", "--help"], help.io)).toBe(0)
    expect(help.stdout()).not.toContain("a staged version that differs from it is not kept")
    expect(help.stdout()).toMatch(/preserve again\s+after a successful teardown/u)

    // The receipt's root ref (the environment's own issue branch, as the real preserve writes it) resolves in the
    // root store yrd handed `git super --preserved`; what the snapshot holds is the real tool's fact, proven in the
    // dev repo's tools/worktree-publication.slow.test.ts (33557).
    expect(run.stderr()).toContain(`refs/heads/${branch}`)
    expect((await w.git(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`])).trim()).toMatch(/^[0-9a-f]{40}$/u)
  })

  /**
   * @failure 29073: `--preserve` on a commit that declares NO submodules (no `.gitmodules`) had no
   *          verified removal path — the plain `git worktree remove` refuses dirt, and the verified
   *          ref gate lived only on the git-super path. @cto ruled the no-submodule close takes the
   *          SAME git-super primitive when `--preserve` is set, so the gate has one home; without
   *          `--preserve` the plain path is unchanged.
   * @level   l2 (real CLI, real bare remote, no submodules)
   * @consumer every seat closing a dirty abandoned environment that records no submodules
   */
  it("env close --preserve routes a no-submodule dirty environment through the same verified gate (29073)", async () => {
    const w = await world(":")
    expect((await w.git(["ls-tree", "HEAD", "--", ".gitmodules"])).trim()).toBe("")
    installStubWorktreePreserve(w.work)
    const { path, branch } = await openAttachedEnvironment(
      w.work,
      (await w.git(["rev-parse", "HEAD"])).trim(),
      "preserve-plain",
    )

    writeFileSync(join(path, "root-dirt.txt"), "root preserved\n")
    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io), refused.stderr()).toBe(2)
    expect(refused.stderr()).toContain("is dirty")
    expect(refused.stderr()).toContain("--preserve")
    expect(existsSync(path)).toBe(true)

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(run.stderr()).toContain("preserved dirty state")
    expect(run.stderr()).toContain("retained environment removal proof")
    expect(existsSync(path)).toBe(false)
    // yrd's half: the receipt's ref is the custody it relied on before removing the environment.
    expect((await w.git(["show", `refs/heads/${branch}:root-dirt.txt`])).trim()).toBe("root preserved")
  })

  /**
   * @failure 30814: teardown can change tracked, staged and untracked bytes after the first save.
   *          The existing preserve close test has no teardown write, so it cannot detect that loss.
   * @level l2 (real close, teardown and Git ref)
   * @consumer every preserved environment with a teardown hook
   */
  it("preserves teardown writes with a second save descended from the first", async () => {
    const w = await world(
      ":",
      "printf 'after\\n' > root-dirt.txt; printf 'new\\n' > teardown-new.txt; git add root-dirt.txt",
    )
    installStubWorktreePreserve(w.work)
    const { path, branch } = await openAttachedEnvironment(
      w.work,
      (await w.git(["rev-parse", "HEAD"])).trim(),
      "preserve-2",
    )
    writeFileSync(join(path, "root-dirt.txt"), "before\n")

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(existsSync(path)).toBe(false)
    const ref = `refs/heads/${branch}`
    expect((await w.git(["show", `${ref}^:root-dirt.txt`])).trim()).toBe("before")
    expect((await w.git(["show", `${ref}:root-dirt.txt`])).trim()).toBe("after")
    expect((await w.git(["show", `${ref}:teardown-new.txt`])).trim()).toBe("new")
  })

  /**
   * @failure 30814: a no-op second receipt once overwrote the first save's ref list and
   *          allowed author retirement to consume its branch. Existing no-op coverage starts clean.
   * @level l2 @consumer preserved close with an unchanged teardown
   */
  it("keeps first-pass custody when a second preserve answers clean (fault seam)", async () => {
    // The real tool re-saves surviving dirt on a second pass, so a clean second answer is reachable only through a tool
    // fault or a future tool change, and that is exactly why yrd must not trust it to replace the first pass's custody.
    const w = await world(":", ":")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path: author, branch } = await openAttachedEnvironment(w.work, head, "custody-noop")
    installStubWorktreePreserve(w.work, { cleanAfterFirst: true })
    writeFileSync(join(author, "root-dirt.txt"), "before\n")
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", author, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(existsSync(author)).toBe(false)
    // The first pass's custody (the issue branch, moved to its snapshot) survives the clean second answer.
    const saved = (await w.git(["rev-parse", `refs/heads/${branch}`])).trim()
    expect(saved).not.toBe(head)
    expect((await w.git(["rev-parse", `${saved}^`])).trim()).toBe(head)
  }, 60_000)

  /**
   * @failure 30814: a second-pass refusal must leave the source and report the
   *          first pass's completed ref. Existing refusal tests fail before any save.
   * @level l2 @consumer preserved close whose teardown creates a new custody need
   */
  it("keeps the environment and first custody ref when the second save fails", async () => {
    const w = await world(":", "printf 'after\\n' > teardown-new.txt")
    installStubWorktreePreserve(w.work, { failIfPathExists: "teardown-new.txt" })
    const { path, branch } = await openAttachedEnvironment(
      w.work,
      (await w.git(["rev-parse", "HEAD"])).trim(),
      "preserve-4",
    )
    writeFileSync(join(path, "root-dirt.txt"), "before\n")
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(2)
    const ref = `refs/heads/${branch}`
    expect(run.stderr()).toContain(`preservation after teardown failed; completed custody refs: ${ref}`)
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(join(path, "teardown-new.txt"), "utf8")).toBe("after\n")
    expect((await w.git(["show", `${ref}:root-dirt.txt`])).trim()).toBe("before")
  })

  /**
   * @failure 30814: teardown failure after publication must retain the source
   *          and name completed custody; existing teardown failure starts clean.
   * @level l2 @consumer a preserved environment with a failing teardown
   */
  it("keeps the environment and first custody ref when teardown fails", async () => {
    const w = await world(":", "exit 23")
    installStubWorktreePreserve(w.work)
    const { path, branch } = await openAttachedEnvironment(
      w.work,
      (await w.git(["rev-parse", "HEAD"])).trim(),
      "preserve-5",
    )
    writeFileSync(join(path, "root-dirt.txt"), "before\n")
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(2)
    const ref = `refs/heads/${branch}`
    expect(run.stderr()).toContain(`completed custody refs: ${ref}`)
    expect(existsSync(path)).toBe(true)
    expect((await w.git(["show", `${ref}:root-dirt.txt`])).trim()).toBe("before")
  })

  /**
   * @failure 30814: a successful preservation receipt can be stale by the removal
   *          edge. Earlier tests check only immediate CLI success, never fresh remote custody.
   * @level l2 @consumer a close whose published branch disappears before removal
   */
  it.each(["deleted", "rewound"] as const)("keeps the environment when fresh remote custody is %s", async (mode) => {
    const w = await world(":", ":")
    installStubWorktreePreserve(w.work)
    const { path, branch } = await openAttachedEnvironment(
      w.work,
      (await w.git(["rev-parse", "HEAD"])).trim(),
      `preserve-6-${mode}`,
    )
    writeFileSync(join(path, "root-dirt.txt"), "before\n")
    const ref = `refs/heads/${branch}`
    let reads = 0
    const run = capture(w.work)
    await expect(
      closeEnvironment(path, { preserve: true, json: true }, run.io, undefined, "delegate", async () => {
        if (++reads === 2) {
          await w.git(mode === "deleted" ? ["push", "origin", `:${ref}`] : ["push", "--force", "origin", `main:${ref}`])
        }
      }),
    ).rejects.toThrow(/origin push URL .*refs\/heads\/task\/preserve-6-.*no longer contains preserved/u)
    expect(reads).toBe(2)
    expect(existsSync(path)).toBe(true)
    expect((await w.git(["show", `${ref}:root-dirt.txt`])).trim()).toBe("before")
  })

  /**
   * @failure 30814: reading a mutable origin alias at removal could inspect a
   *          different remote than the one selected when custody was published.
   * @level l2 @consumer a teardown or concurrent writer changing local remote config
   */
  it("reads custody from the captured push URL after origin is repointed", async () => {
    const w = await world(":", ":")
    installStubWorktreePreserve(w.work)
    const { path } = await openAttachedEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim(), "preserve-7")
    writeFileSync(join(path, "root-dirt.txt"), "before\n")
    const alternate = join(dirname(w.work), "alternate.git")
    await w.git(["init", "--quiet", "--bare", alternate])
    let reads = 0
    const run = capture(w.work)
    expect(
      await closeEnvironment(path, { preserve: true, json: true }, run.io, undefined, "delegate", async () => {
        if (++reads === 2) await gitIn(path)(["remote", "set-url", "origin", alternate])
      }),
      run.stderr(),
    ).toBe(0)
    expect(reads).toBe(2)
    expect(existsSync(path)).toBe(false)
  })

  /**
   * @failure 30814: the first same-UID CWD admission ran after preserve, so a held
   *          checkout could gain a ref even though its close was refused.
   * @level l2 @consumer close of a held dirty environment
   */
  it("refuses a CWD holder before the first preserve ref write", async () => {
    const w = await world(":")
    installStubWorktreePreserve(w.work)
    const { path, branch } = await openAttachedEnvironment(
      w.work,
      (await w.git(["rev-parse", "HEAD"])).trim(),
      "preserve-8",
    )
    writeFileSync(join(path, "root-dirt.txt"), "before\n")
    processCensus.mockResolvedValue(await holderCensus(4242, path))
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(2)
    expect(existsSync(path)).toBe(true)
    expect((await w.git(["rev-parse", `refs/heads/${branch}`])).trim()).toBe(
      (await w.git(["rev-parse", "HEAD"])).trim(),
    )
  })

  /**
   * @failure 33557: author retirement deletes the captured author branch only while that branch still stands at its
   *          merged submission; a tip that moved after the merge (here an empty commit, the one ahead shape a close
   *          admits) must be kept, or the commit goes with the branch. No other row moves an author tip after merge.
   * @level l3 @consumer a landed author whose environment gained a commit after its merge
   */
  it("keeps a landed author branch whose tip moved after the merge", async () => {
    const w = await world(":")
    await birthEventQueue(w.work, "main", { localStore: false })
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "moved-tip", "--keep", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const author = (JSON.parse(opened.stdout()) as { path: string }).path
    const authorGit = gitIn(author)
    const branch = "task/moved-tip"
    await authorGit(["commit", "--quiet", "--allow-empty", "-m", "author work\n\nRefs: @example/33557-moved-tip"])
    const submitted = capture(author)
    expect(
      await runYrdProcess(["bun", "yrd", "submit", "--queue", "main", "--json"], submitted.io),
      submitted.stderr(),
    ).toBe(0)
    const landed = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], landed.io),
      landed.stderr(),
    ).toBe(0)
    expect(JSON.parse(landed.stdout())).toMatchObject({ merged: [branch] })
    await authorGit(["commit", "--quiet", "--allow-empty", "-m", "after the merge"])
    const moved = (await authorGit(["rev-parse", "HEAD"])).trim()
    const closed = capture(w.work)
    const code = await runYrdProcess(["bun", "yrd", "env", "close", author, "--json"], closed.io)
    expect({ code, stderr: closed.stderr() }).toMatchObject({ code: 0 })
    expect(existsSync(author)).toBe(false)
    expect((await w.git(["rev-parse", `refs/heads/${branch}`])).trim()).toBe(moved)
    // The capture refuses first; the release's own compare-and-swap ("branch moved ... branch kept") is the second line.
    expect(closed.stderr()).toContain(
      `${branch}@${moved}: checkout no longer matches its merged submission and local ref`,
    )
  }, 60_000)

  /**
   * @failure #43544 (@chief f683da08): env close retires a withdrawn change's branch whose tip never reached main
   *          (by design, 30683: the withdrawal event keeps the tip), but it printed nothing about that branch, only the
   *          environment's own custody ref. A seat read the silence as data loss. The close must name the branch it
   *          removes and where its tip is kept, and that ref must hold the tip.
   * @level l3 @consumer a seat closing the environment of a change it withdrew
   */
  it("names the withdrawn author branch it removes and where its tip is kept", async () => {
    const w = await world(":")
    await birthEventQueue(w.work, "main", { localStore: false })
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "withdrawn-tip", "--keep", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const author = (JSON.parse(opened.stdout()) as { path: string }).path
    const authorGit = gitIn(author)
    const branch = "task/withdrawn-tip"
    await authorGit(["commit", "--quiet", "--allow-empty", "-m", "author work\n\nRefs: @example/43544-withdrawn-tip"])
    const tip = (await authorGit(["rev-parse", "HEAD"])).trim()
    const submitted = capture(author)
    expect(
      await runYrdProcess(["bun", "yrd", "submit", "--queue", "main", "--json"], submitted.io),
      submitted.stderr(),
    ).toBe(0)
    // Admit the submission without merging it: a paused queue takes the request in but runs no merge.
    const paused = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "queue", "pause", "--queue", "main", "--reason", "withdraw before merge"],
        paused.io,
      ),
      paused.stderr(),
    ).toBe(0)
    const admitted = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], admitted.io),
      admitted.stderr(),
    ).toBe(0)
    expect(JSON.parse(admitted.stdout())).not.toMatchObject({ merged: [branch] })
    const withdrawn = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "queue", "withdraw", branch, "--queue", "main"], withdrawn.io),
      withdrawn.stderr(),
    ).toBe(0)
    expect((await w.git(["rev-parse", `refs/heads/${branch}`])).trim()).toBe(tip)
    const closed = capture(w.work)
    const code = await runYrdProcess(["bun", "yrd", "env", "close", author, "--json"], closed.io)
    expect({ code, stderr: closed.stderr() }).toMatchObject({ code: 0 })
    expect(existsSync(author)).toBe(false)
    expect((await w.git(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).catch(() => "")).trim()).toBe("")
    const custody = `refs/yrd/main/changes/${branch}`
    expect(closed.stderr()).toContain(
      `yrd: branch ${branch}@${tip} removed (withdrawn); tip kept in ${custody} (event `,
    )
    await w.git(["fetch", "--quiet", "origin", `${custody}:refs/probe/custody`])
    expect(
      await w.git(["merge-base", "--is-ancestor", tip, "refs/probe/custody"]).then(
        () => true,
        () => false,
      ),
    ).toBe(true)
  }, 60_000)

  /**
   * @failure 29406: bearly's receipt names the repositories it consulted and skipped (a child shared
   *          main has no primary store for, clean on its recorded pin — 29392), and yrd dropped that
   *          list at its boundary: the operator was never told vendor/brain8 was skipped.
   * @level   l2 (real CLI, real bare remote, stub preserve CLI printing one skipped repository)
   * @consumer every seat closing an environment with a storeless child
   */
  it("env close --preserve names each skipped repository in its stderr line and --json receipt (29406)", async () => {
    const w = await world(":")
    const skipped = {
      path: "vendor/brain8",
      head: "0123456789abcdef0123456789abcdef01234567",
      reason: "clean on its recorded pin; shared main has no primary store for it",
    }
    installStubWorktreePreserve(w.work, { skipped: [skipped] })
    const { path } = await openAttachedEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim(), "preserve-9")
    writeFileSync(join(path, "root-dirt.txt"), "root preserved\n")

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(run.stderr()).toContain("preserved dirty state")
    expect(run.stderr()).toContain(`; skipped: vendor/brain8@0123456789ab (${skipped.reason})`)
    expect(existsSync(path)).toBe(false)
    expect(JSON.parse(run.stdout())).toMatchObject({ closed: path, skipped: [skipped] })
  })

  /**
   * @failure 29073 (@cto condition 3): the ONE stated preserve CLI path is
   *          `${superproject-root}/tools/worktree.ts`. When it is absent, `env close --preserve` must
   *          refuse BY NAME with that path and remove nothing — NEVER fall through to a plain
   *          removal, which is exactly the silent data loss the flag exists to prevent.
   * @level   l2 (real CLI, real bare remote, no preserve CLI installed)
   * @consumer every seat whose superproject has not installed the worktree preserve CLI
   */
  it("env close --preserve refuses by name when the preserve CLI is absent, removing nothing (29073)", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    writeFileSync(join(path, "root-dirt.txt"), "never discarded silently\n")

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(2)
    expect(run.stderr()).toContain(join(w.work, "tools", "worktree.ts"))
    expect(run.stderr()).toContain("NOT removed")
    expect(existsSync(path)).toBe(true)
    expect(existsSync(join(path, "root-dirt.txt"))).toBe(true)
  })

  /** @failure 29383: a child exiting without a receipt loses its exit and actual stderr cause.
   * @level l2 @consumer seats diagnosing a refused env close --preserve
   * Existing receipt rows cover validation/removal, but never a no-stdout child or bounded stderr.
   */
  it.each(["short", "bounded"] as const)(
    "env close --preserve reports a child failure with %s stderr (29383)",
    async (mode) => {
      const w = await world(":")
      const cause = "km/apps/maddoc: ENOENT; preserve and resolve it before removal"
      const stderr = mode === "short" ? cause : `discarded earlier output\r\n${"noise".repeat(1200)}\r\n${cause}\r\n`
      installStubWorktreePreserve(w.work, { noReceipt: true, exitOverride: 7, stderr })
      const { path } = await openAttachedEnvironment(
        w.work,
        (await w.git(["rev-parse", "HEAD"])).trim(),
        `preserve-10-${mode}`,
      )
      writeFileSync(join(path, "root-dirt.txt"), "must remain intact\n")

      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
        run.stderr(),
      ).toBe(2)
      expect(run.stderr()).toContain("exited 7")
      expect(run.stderr()).toContain(cause)
      expect(run.stderr()).toContain("NOT removed")
      if (mode === "bounded") {
        expect(run.stderr()).not.toContain("discarded earlier output")
        expect(run.stderr().length).toBeLessThan(6000)
      }
      expect(existsSync(path)).toBe(true)
      expect(readFileSync(join(path, "root-dirt.txt"), "utf8")).toBe("must remain intact\n")
    },
  )

  /**
   * @failure 29073 (@cto must 2026-10-13): a receipt from another tool or version must fail AT the
   *          boundary, by name — never as an undefined ref handed to `--preserved` or a
   *          `submodules` TypeError downstream. yrd validates the schema literal and each field's
   *          type where it reads the receipt, naming the offending field and the CLI path.
   * @level   l2 (real CLI, stub emitting a wrong-schema receipt)
   * @consumer every seat whose superproject's preserve CLI returns an unexpected receipt
   */
  it("env close --preserve refuses a receipt it cannot validate, removing nothing (29073)", async () => {
    const w = await world(":")
    installStubWorktreePreserve(w.work, { badReceipt: true, stderr: "schema producer diagnostic" })
    const { path } = await openAttachedEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim(), "preserve-11")
    writeFileSync(join(path, "root-dirt.txt"), "must not be discarded\n")

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(2)
    // The refusal names the offending field and the CLI path it read from.
    expect(run.stderr()).toContain("invalid schema")
    expect(run.stderr()).toContain("exited 0")
    expect(run.stderr()).toContain("schema producer diagnostic")
    expect(run.stderr()).toContain("bearly-worktree-preserve/1")
    expect(run.stderr()).toContain(join(w.work, "tools", "worktree.ts"))
    expect(existsSync(path)).toBe(true)
    expect(existsSync(join(path, "root-dirt.txt"))).toBe(true)
  })

  /**
   * @failure 29073 (@cto must 2026-10-13): each field of the receipt is validated where it is
   *          read, the top-level `path` included — the real schema-1 receipt carries it, so a
   *          receipt missing it must be refused by name, never trusted. (@dev/10's direct probe
   *          accepted a missing `path` before this row.)
   * @level   l2 (real CLI, stub emitting a receipt with no `path`)
   * @consumer every seat whose superproject's preserve CLI returns a receipt without `path`
   */
  it("env close --preserve refuses a receipt missing the path field, removing nothing (29073)", async () => {
    const w = await world(":")
    installStubWorktreePreserve(w.work, { badPath: true, stderr: "path producer diagnostic" })
    const { path } = await openAttachedEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim(), "preserve-12")
    writeFileSync(join(path, "root-dirt.txt"), "must not be discarded\n")

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(2)
    expect(run.stderr()).toContain("invalid path")
    expect(run.stderr()).toContain("exited 0")
    expect(run.stderr()).toContain("path producer diagnostic")
    expect(run.stderr()).toContain(join(w.work, "tools", "worktree.ts"))
    expect(run.stderr()).toContain("NOT removed")
    expect(existsSync(path)).toBe(true)
    expect(existsSync(join(path, "root-dirt.txt"))).toBe(true)
  })

  /**
   * @failure 29073: the preserve verb's "nothing to preserve" ending is a NON-ZERO exit (3) — the
   *          exact case @cto's boundary contract calls valid, paired with `preserved:false`. yrd
   *          must accept that combination, not mistake it for a failure, and go on to remove the
   *          clean environment.
   * @level   l2 (real CLI, stub emitting the clean receipt with its honest exit 3)
   * @consumer every seat closing a clean environment with --preserve
   */
  it("env close --preserve accepts the clean no-op (exit 3) and removes the environment (29073)", async () => {
    const w = await world(":")
    installStubWorktreePreserve(w.work)
    const { path } = await openAttachedEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim(), "preserve-13")

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(run.stderr()).toContain("found nothing to preserve")
    expect(existsSync(path)).toBe(false)
    expect(await w.git(["worktree", "list", "--porcelain"])).not.toContain(path)
  })

  /** @failure A successful GitSuper removal can hide its phase diagnostic while env close still prints success JSON.
   * @level l2 (real close lifecycle with a fake removal executable and real worktree removal)
   * @consumer callers relying on stderr diagnostics from a successful environment removal
   */
  it("forwards successful removal child stderr and keeps the close JSON on stdout", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const shim = join(dirname(w.work), "successful-removal-git-super")
    const phase = "fixture removal phase: worktree remove started"
    writeFileSync(
      shim,
      `#!${process.execPath}
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] !== "--json" || args[1] !== "worktree" || args[2] !== "remove" || args[3] === undefined) {
  console.error("fixture removal: unexpected git-super arguments " + JSON.stringify(args));
  process.exit(64);
}
process.stderr.write(${JSON.stringify(phase + "\n")});
const removed = spawnSync("git", ["-C", process.cwd(), "worktree", "remove", args[3]], { encoding: "utf8" });
if (removed.error) throw removed.error;
if (removed.status !== 0) {
  process.stderr.write(removed.stderr);
  process.exit(removed.status ?? 70);
}
process.stdout.write(JSON.stringify({ state: "updated", path: args[3], proof: { manifest: "fixture-removal-proof" } }) + "\\n");
`,
      { mode: 0o700 },
    )
    vi.stubEnv("YRD_GIT_SUPER_BIN", shim)

    const closed = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "close", path, "--retain", retainedRoot(dirname(path)), "--json"],
        closed.io,
      ),
      closed.stderr(),
    ).toBe(0)

    expect(JSON.parse(closed.stdout())).toMatchObject({ closed: path })
    expect(existsSync(path)).toBe(false)
    expect(closed.stderr()).toContain(phase)
  })

  /** @failure #38198: a close that proved the retained copy unnecessary still prints a manifest path, or reports
   *          the close as malformed because the proof carries no `manifest` at all.
   * @level l2 (real close lifecycle with a fake removal executable and real worktree removal)
   * @consumer every author whose environment closed with nothing unpublished
   */
  it("accepts a not-retained removal proof and prints its reason, not a path", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const shim = join(dirname(w.work), "not-retained-git-super")
    writeFileSync(
      shim,
      `#!${process.execPath}
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] !== "--json" || args[1] !== "worktree" || args[2] !== "remove" || args[3] === undefined) {
  console.error("fixture removal: unexpected git-super arguments " + JSON.stringify(args));
  process.exit(64);
}
const removed = spawnSync("git", ["-C", process.cwd(), "worktree", "remove", args[3]], { encoding: "utf8" });
if (removed.error) throw removed.error;
if (removed.status !== 0) {
  process.stderr.write(removed.stderr);
  process.exit(removed.status ?? 70);
}
process.stdout.write(JSON.stringify({ state: "updated", path: args[3], retained: null, proof: {
  path: args[3],
  head: "0".repeat(40),
  retained: null,
  retention: {
    kind: "not-retained",
    reason: "every head is on refs/remotes/origin/main and the worktree is clean",
    provedBy: ["refs/remotes/origin/main"],
  },
} }) + "\\n");
`,
      { mode: 0o700 },
    )
    vi.stubEnv("YRD_GIT_SUPER_BIN", shim)

    const closed = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "close", path, "--retain", retainedRoot(dirname(path)), "--json"],
        closed.io,
      ),
      closed.stderr(),
    ).toBe(0)
    expect(JSON.parse(closed.stdout())).toMatchObject({ closed: path })
    expect(existsSync(path)).toBe(false)
    expect(closed.stderr()).toContain("retained environment removal kept no copy")
    expect(closed.stderr()).toContain("refs/remotes/origin/main")
    // YRD_GIT_SUPER_BIN is process-wide: leaving the fixture removal in place would make every later row in this file
    // close through it instead of real git-super.
    vi.unstubAllEnvs()
  })

  /**
   * @failure 29073 (@cto must 2026-10-13): acceptance says a failed preserve BLOCKS removal. A
   *          non-zero exit that is neither the honest clean ending (3) nor a settled success means
   *          the preserve did not finish, even when a well-formed receipt came with it — yrd must
   *          refuse by name, naming the exit, and remove nothing.
   * @level   l2 (real CLI, stub exiting 9 with an otherwise valid receipt)
   * @consumer every seat whose preserve CLI crashes or is killed mid-preserve
   */
  it("env close --preserve refuses a non-zero preserve exit, removing nothing (29073)", async () => {
    const w = await world(":")
    installStubWorktreePreserve(w.work, { exitOverride: 9, stderr: "preserve could not finish" })
    const { path } = await openAttachedEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim(), "preserve-14")
    writeFileSync(join(path, "root-dirt.txt"), "must not be discarded\n")

    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
      run.stderr(),
    ).toBe(2)
    expect(run.stderr()).toContain("exited 9")
    expect(run.stderr()).toContain("preserve could not finish")
    expect(run.stderr()).toContain("NOT removed")
    expect(existsSync(path)).toBe(true)
    expect(existsSync(join(path, "root-dirt.txt"))).toBe(true)
  })

  it.each([
    ["held", false],
    ["unavailable", false],
    ["malformed", false],
    ["held", true],
  ] as const)(
    "preserves an environment before teardown when host live-use evidence is %s (dryRun=%s)",
    async (evidence, dryRun) => {
      const fixture = await world(":", "printf touched > ../host-use-teardown-ran.txt")
      const { path } = await openEnvironment(fixture.work, (await fixture.git(["rev-parse", "HEAD"])).trim())
      const registration = await fixture.git(["worktree", "list", "--porcelain", "-z"])
      const output = capture(fixture.work)
      output.io.liveEnvironmentUse = vi.fn(async (target?: string) => {
        expect(target).toBe(realpathSync(path))
        if (evidence === "unavailable") throw new Error("host owner evidence unreadable")
        if (evidence === "malformed") return [{ path: "relative/owner", reason: "invalid host use" }]
        return [{ path: join(path, "nested"), reason: "active owner" }]
      })
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "close", path, "--json", ...(dryRun ? ["--dry-run"] : [])],
          output.io,
        ),
        output.stderr(),
      ).toBe(2)
      expect(output.stderr()).toContain(
        evidence === "held"
          ? `live use: active owner (${join(path, "nested")})`
          : evidence === "unavailable"
            ? "host owner evidence unreadable"
            : "absolute paths and nonempty reasons",
      )
      expect(existsSync(path)).toBe(true)
      expect(await fixture.git(["worktree", "list", "--porcelain", "-z"])).toBe(registration)
      expect(existsSync(join(dirname(path), "host-use-teardown-ran.txt"))).toBe(false)
    },
  )

  it.each(["teardown", "final preparation"] as const)(
    "preserves a host use acquired during %s at the final removal read",
    async (phase) => {
      const fixture = await world(":", phase === "teardown" ? "printf active > ../late-host-use.txt" : undefined)
      const { path } = await openEnvironment(fixture.work, (await fixture.git(["rev-parse", "HEAD"])).trim())
      const marker = join(dirname(path), "late-host-use.txt")
      const output = capture(fixture.work)
      output.io.liveEnvironmentUse = async () => (existsSync(marker) ? [{ path, reason: "new active owner" }] : [])
      let preparations = 0
      await expect(
        closeEnvironment(path, { json: true }, output.io, undefined, "delegate", async () => {
          preparations += 1
          if (phase === "final preparation" && preparations === 2) writeFileSync(marker, "active")
        }),
      ).rejects.toThrow(`live use: new active owner (${path})`)
      expect(preparations).toBe(2)
      expect(existsSync(marker)).toBe(true)
      expect(existsSync(path)).toBe(true)
      expect(await fixture.git(["worktree", "list", "--porcelain", "-z"])).toContain(path)
    },
  )

  /**
   * @failure 28120: direct close removed an unrelated process's cwd and ran teardown first.
   * @level l2 (real CLI and native cwd holder in a temporary retained worktree)
   * @consumer callers closing an environment still used by another process
   */
  it.runIf(process.platform === "linux").each(["CLI sibling", "caller child"])(
    "refuses a live cwd holder (%s) before teardown (28120)",
    async (invocation) => {
      const w = await world(":", "printf touched > ../holder-teardown-ran.txt")
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const { path } = await openEnvironment(w.work, selected)
      const cli = join(dirname(fileURLToPath(import.meta.url)), "../../../bin/yrd.ts")
      const heldPath = invocation === "caller child" ? join(path, "nested") : path
      if (heldPath !== path) mkdirSync(heldPath)
      const holder = Bun.spawn([process.execPath, "-e", 'console.log("ready"); setInterval(() => {}, 1000)'], {
        cwd: heldPath,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
      })
      try {
        const ready = holder.stdout.getReader()
        expect(new TextDecoder().decode((await ready.read()).value)).toContain("ready")
        ready.releaseLock()
        if (invocation === "caller child") {
          processCensus.mockImplementation(async () =>
            fixtureCensus(await realProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 }), [
              process.pid,
              holder.pid,
            ]),
          )
        }

        const local = capture(path)
        const closed =
          invocation === "CLI sibling"
            ? await command(w.work, [process.execPath, cli, "env", "close", path, "--json"], process.env)
            : {
                exit: await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], local.io),
                stderr: local.stderr(),
                stdout: local.stdout(),
              }

        expect(closed.exit, closed.stderr).toBe(2)
        expect(closed.stderr).toContain(String(holder.pid))
        expect(closed.stderr).toContain("same-UID holders inspected; other-UID holders are not inspectable")
        expect(closed.stderr).toContain("exempt PIDs:")
        expect(closed.stderr).toContain("a process can enter after the check")
        expect(existsSync(path)).toBe(true)
        expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
        expect(existsSync(join(dirname(path), "holder-teardown-ran.txt"))).toBe(false)
      } finally {
        holder.kill()
        await holder.exited
      }
    },
  )

  /**
   * @failure 28120: teardown could start a holder after the first safe admission.
   * @level l2 (real teardown starts a native process in the temporary worktree)
   * @consumer close callers whose declared teardown leaves background work
   */
  it.runIf(process.platform === "linux")(
    "keeps a holder started by teardown at the fresh removal check (28120)",
    async () => {
      const program =
        'import { writeFileSync } from "node:fs"; writeFileSync("../teardown-holder.pid", String(process.pid)); setInterval(() => {}, 1000)'
      const launcher = `const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(program)}],
        { cwd: process.cwd(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      child.unref();
      for (let attempt = 0; attempt < 200; attempt++) {
        if (await Bun.file("../teardown-holder.pid").exists()) process.exit(0);
        await Bun.sleep(10);
      }
      child.kill(); await child.exited; throw new Error("teardown holder did not become ready");`
      const w = await world(":", `'${process.execPath.replaceAll("'", "'\\''")}' -e '${launcher}'`)
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      const marker = join(dirname(path), "teardown-holder.pid")
      processCensus.mockImplementation(async () =>
        fixtureCensus(await realProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 }), [
          process.pid,
          ...(existsSync(marker) ? [Number(readFileSync(marker, "utf8"))] : []),
        ]),
      )
      try {
        const closed = capture(w.work)
        expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(2)
        const pid = Number(readFileSync(marker, "utf8"))
        expect(closed.stderr()).toContain(`process ${pid} has CWD`)
        expect(existsSync(path)).toBe(true)
        expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
      } finally {
        if (existsSync(marker)) {
          const pid = Number(readFileSync(marker, "utf8"))
          process.kill(pid, "SIGTERM")
          await vi.waitFor(() => expect(existsSync(`/proc/${pid}/cwd`)).toBe(false))
        }
      }
    },
  )

  /**
   * @failure 28120: absent ancestry evidence was treated as permission to close from inside.
   * @level l1 (injected unreadable ancestry at the existing process-census boundary)
   * @consumer own-directory callers on platforms without readable ancestry
   */
  it.runIf(process.platform === "linux")(
    "names the outside-environment cure when invocation ancestry is unreadable (28120)",
    async () => {
      const w = await world(":", "printf touched > ../ancestry-teardown-ran.txt")
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
      const census = processCensus.mockResolvedValue({
        rows: [
          { pid: process.pid, sources: { cwd: { availability: "readable", value: path, issues: [] } }, issues: [] },
        ],
        coverage: { ...observed.coverage, complete: true, unreadable: [] },
      })
      try {
        const closed = capture(path)
        expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(2)
        expect(closed.stderr()).toContain("ancestry unavailable")
        expect(closed.stderr()).toContain("run the close from outside the environment")
        expect(existsSync(path)).toBe(true)
        expect(existsSync(join(dirname(path), "ancestry-teardown-ran.txt"))).toBe(false)
      } finally {
        census.mockRestore()
      }
    },
  )

  /**
   * @failure 25949: successful removal was reported as failure when the caller's cwd was the removed environment.
   * @level l2 (real CLI subprocess and materialized submodule)
   * @consumer a caller closing the environment from its own shell
   */
  it.runIf(process.platform === "linux")(
    "closes from inside the removed environment and reports success (25949)",
    async () => {
      const w = await world(":")
      await addMaterializedDependency(w)
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const { path } = await openEnvironment(w.work, selected)
      const cli = join(dirname(fileURLToPath(import.meta.url)), "../../../bin/yrd.ts")
      // A real shell and child run the real lifecycle with CTO's internal dependency;
      // only their kernel process rows belong to this fixture's census population.
      const nativeEntry = join(dirname(w.work), "native-close.ts")
      writeFileSync(
        nativeEntry,
        `
        import { closeEnvironment } from ${JSON.stringify(join(dirname(fileURLToPath(import.meta.url)), "../src/env-commands.ts"))};
        import { inspectProcessCensus } from ${JSON.stringify(Bun.resolveSync("removely", dirname(fileURLToPath(import.meta.url))))};
        const census = async () => {
          const observed = await inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2000 });
          const pids = [process.pid, process.ppid];
          for (const pid of pids) if (!observed.rows.some(row => row.pid === pid)) throw new Error("fixture PID missing: " + pid);
          const unreadable = (observed.coverage.unreadable ?? []).filter(row => pids.includes(row.pid));
          return { ...observed, rows: observed.rows.filter(row => pids.includes(row.pid)), coverage: { ...observed.coverage, unreadable, complete: unreadable.length === 0 } };
        };
        try {
          process.exitCode = await closeEnvironment(process.argv[2], { json: true }, {
            cwd: process.cwd(), color: false, stdout: text => process.stdout.write(text), stderr: text => process.stderr.write(text),
          }, census);
        } catch (error) { console.error(error.message); process.exitCode = 2; }
      `,
      )
      const closed = await command(
        path,
        [
          "sh",
          "-c",
          'printf "shell-pid=%s\\n" "$$" >&2; "$1" "$2" "$3"; result=$?; exit "$result"',
          "yrd-close-shell",
          process.execPath,
          nativeEntry,
          path,
        ],
        process.env,
      )

      expect(closed.exit, closed.stderr).toBe(0)
      const shellPid = closed.stderr.match(/^shell-pid=(\d+)$/mu)?.[1]
      expect(shellPid).toBeTypeOf("string")
      expect(closed.stderr).toMatch(new RegExp(`exempt PIDs: [^\\n]*\\b${shellPid}\\b`, "u"))
      expect(JSON.parse(closed.stdout)).toMatchObject({ closed: path })
      expect(existsSync(path)).toBe(false)
      expect(await w.git(["worktree", "list", "--porcelain"])).not.toContain(path)
    },
  )

  // #27156: existence admission precedes teardown and every child-content read. 28740 removed the
  // declared-private exclusion, so an opened environment now carries the child materialized; the refusal
  // is the initialized case, and this proves it runs BEFORE any teardown of the checkout.
  it("private custody gates close before teardown", async () => {
    const w = await world(":", "printf touched > ../private-teardown-ran.txt")
    await addMaterializedDependency(w)
    await w.git(["config", "-f", ".gitmodules", "submodule.vendor/dependency.private", "true"])
    await w.git(["add", ".gitmodules"])
    await w.git(["commit", "--quiet", "-m", "declare private dependency"])
    await w.git(["push", "--quiet", "origin", "main"])
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    const gitfile = join(path, "vendor/dependency/.git")
    expect(existsSync(gitfile)).toBe(true)
    const closed = capture(w.work)
    const exit = await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io)
    const teardown = join(dirname(path), "private-teardown-ran.txt")
    expect(exit, closed.stderr()).toBe(2)
    expect(closed.stderr()).toContain("vendor/dependency")
    expect(closed.stderr()).toContain("private checkout, custody not proven")
    // #27120 AC2: the refusal carries one structured class, so a sweep reports the tree by class
    // name and retire path instead of quoting a per-seat note.
    expect(JSON.parse(closed.stdout())).toMatchObject({
      kept: path,
      class: "private checkout",
      submodule: "vendor/dependency",
    })
    expect((JSON.parse(closed.stdout()) as { command?: string }).command).toContain("private-store verify")
    expect(existsSync(path)).toBe(true)
    expect(existsSync(gitfile)).toBe(true)
    expect(existsSync(teardown)).toBe(false)
  })

  // #27120 AC1 (chief ruling c8a3b06d): the unreadable stage. `entryPresent` (env-commands.ts) names the
  // gitfile probe's answer, and ONLY ENOENT/ENOTDIR may read as "nothing is there": a kernel refusal is a
  // named fault that preserves the environment. `existsSync` would answer FALSE for an EACCES entry, the
  // checkout would read as empty, and the close would walk past a private store it could not judge. The
  // fixture takes the mode off the gitfile's own parent so the refusal is the kernel's, not a mock's.
  it("refuses by name when the private gitfile cannot be read", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    await w.git(["config", "-f", ".gitmodules", "submodule.vendor/dependency.private", "true"])
    await w.git(["add", ".gitmodules"])
    await w.git(["commit", "--quiet", "-m", "declare private dependency"])
    await w.git(["push", "--quiet", "origin", "main"])
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    const checkout = join(path, "vendor/dependency")
    const gitfile = join(checkout, ".git")
    expect(existsSync(gitfile)).toBe(true)
    const mode = statSync(checkout).mode & 0o777
    try {
      chmodSync(checkout, 0o000)
      const refused = capture(w.work)
      const exit = await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io)
      expect(exit, refused.stderr()).not.toBe(0)
      expect(refused.stderr()).toContain(`cannot inspect the private submodule gitfile of ${gitfile}`)
      expect(refused.stderr()).toContain("the environment was preserved")
    } finally {
      chmodSync(checkout, mode)
    }
    expect(existsSync(path), "a checkout whose private gitfile cannot be read is kept").toBe(true)
    expect(existsSync(gitfile)).toBe(true)
  })

  // #27120 AC3: the ruled Route A, all three stages against one fixture — the initialized checkout
  // refuses without touching the store; emptying alone still refuses while the store sits inside the
  // worktree's deletion custody; emptying plus the operator's store step closes normally.
  it("retires an initialized private checkout by the ruled route, stage by stage", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    await w.git(["config", "-f", ".gitmodules", "submodule.vendor/dependency.private", "true"])
    await w.git(["add", ".gitmodules"])
    await w.git(["commit", "--quiet", "-m", "declare private dependency"])
    await w.git(["push", "--quiet", "origin", "main"])
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    const checkout = join(path, "vendor/dependency")
    const gitfile = join(checkout, ".git")
    await w.git(["-C", path, "submodule", "update", "--init", "vendor/dependency"])
    expect(existsSync(gitfile)).toBe(true)
    const store = (
      await w.git(["-C", path, "rev-parse", "--path-format=absolute", "--git-path", "modules/vendor/dependency"])
    ).trim()
    expect(existsSync(store)).toBe(true)

    // STAGE 1 — initialized: refuse, name the route, and leave every byte of the store alone.
    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io)).toBe(2)
    expect(refused.stderr()).toContain("is initialized and still holds private content")
    // #30434: the removal step must name this store, not its parent containing other vendor stores.
    expect(refused.stderr()).toContain(`then remove the private store ${store}`)
    expect(refused.stderr()).toContain("@chief owns this custody call")
    expect(JSON.parse(refused.stdout())).toMatchObject({ class: "private checkout", owner: "@chief" })
    expect(existsSync(checkout)).toBe(true)
    expect(existsSync(store)).toBe(true)

    // STAGE 2 — the operator empties the checkout. That ALONE is not enough: deinit removes the
    // gitfile but leaves the private store inside this environment's own admin dir, and the close
    // runs no removal it has not proved. R1 itself refuses here (ruling ii) — it fires while EITHER
    // the checkout is initialized OR the store is still present — so the environment is preserved
    // with no exclusion-list handoff to `git super worktree remove`. Re-proved here, not trusted.
    await w.git(["-C", path, "submodule", "deinit", "-f", "vendor/dependency"])
    expect(existsSync(gitfile)).toBe(false)
    expect(existsSync(store)).toBe(true)
    const emptied = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], emptied.io), emptied.stderr()).toBe(2)
    expect(emptied.stderr()).toContain("is still present")
    expect(emptied.stderr()).toContain(`then remove the private store ${store}`)
    expect(emptied.stderr()).toContain("@chief owns this custody call")
    expect(JSON.parse(emptied.stdout())).toMatchObject({
      kept: path,
      class: "private checkout",
      owner: "@chief",
      store,
    })
    expect(existsSync(path)).toBe(true)
    expect(existsSync(store)).toBe(true)

    // STAGE 3 — the operator's store step (remove only the refused store), and only then does the
    // ordinary close succeed.
    rmSync(store, { recursive: true, force: true })
    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(store)).toBe(false)
  })

  // #27120 half 2 (@cto, on @dev/review2's NO-GO): R1 derived `modules/${privatePath}`, but Git stores a
  // submodule by its declaration NAME. A supported `git submodule add --name secret ... vendor/dependency`
  // makes name != path, so the path-keyed probe looked at modules/vendor/dependency - which never exists -
  // and let the close remove the environment and COPY the real store into retained-modules. The decisive
  // regression: name != path plus a remaining private admin store, both initialized and deinitialized.
  it("refuses a private checkout whose declaration NAME differs from its path", async () => {
    const w = await world(":")
    // A real materialized dependency, added under a NAME that differs from its path.
    const root = mkdtempSync(join(tmpdir(), "yrd-cli-env-submodule-"))
    roots.push(root)
    const seed = gitIn(root)
    const remote = join(root, "remote.git")
    const child = join(root, "child")
    await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
    await seed(["clone", "--quiet", remote, child])
    const childGit = gitIn(child)
    await childGit(["config", "user.email", "env-open@yrd.test"])
    await childGit(["config", "user.name", "yrd"])
    await childGit(["checkout", "--quiet", "-b", "main"])
    writeFileSync(join(child, "READY"), "materialized\n")
    await childGit(["add", "READY"])
    await childGit(["commit", "--quiet", "-m", "seed materialized dependency"])
    await childGit(["push", "--quiet", "origin", "main"])
    await w.git([
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "--quiet",
      "--name",
      "secret",
      remote,
      "vendor/dependency",
    ])
    // The section is `secret`; its path is `vendor/dependency`. Git keys the admin store by the NAME.
    expect((await w.git(["config", "-f", ".gitmodules", "--get", "submodule.secret.path"])).trim()).toBe(
      "vendor/dependency",
    )
    await w.git(["config", "-f", ".gitmodules", "submodule.secret.private", "true"])
    await w.git(["add", ".gitmodules"])
    await w.git(["commit", "--quiet", "-m", "declare the private dependency under the name secret"])
    await w.git(["push", "--quiet", "origin", "main"])
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    const gitfile = join(path, "vendor/dependency/.git")
    const store = (
      await w.git(["-C", path, "rev-parse", "--path-format=absolute", "--git-path", "modules/secret"])
    ).trim()
    const workdir = await workdirOf(w.git, { cwd: w.work })

    // ARM 1 - initialized: refuse, name the route, and leave every byte of the store alone.
    await w.git(["-C", path, "submodule", "update", "--init", "vendor/dependency"])
    expect(existsSync(gitfile)).toBe(true)
    expect(existsSync(store)).toBe(true)
    // The store lives under the NAME; the old path-keyed probe looked here and found nothing.
    expect(existsSync(join(dirname(store), "vendor", "dependency"))).toBe(false)
    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io), refused.stderr()).toBe(2)
    expect(refused.stderr()).toContain("private checkout, custody not proven")
    expect(refused.stderr()).toContain("vendor/dependency")
    expect(JSON.parse(refused.stdout())).toMatchObject({
      kept: path,
      class: "private checkout",
      submodule: "vendor/dependency",
      store,
    })
    expect((JSON.parse(refused.stdout()) as { command?: string }).command).toContain("private-store verify")
    expect(existsSync(path)).toBe(true)
    expect(existsSync(store)).toBe(true)

    // ARM 2 - deinitialized (@dev/review2's exact specimen): the gitfile is gone, modules/secret remains.
    await w.git(["-C", path, "submodule", "deinit", "-f", "vendor/dependency"])
    expect(existsSync(gitfile)).toBe(false)
    expect(existsSync(store)).toBe(true)
    const emptied = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], emptied.io), emptied.stderr()).toBe(2)
    expect(emptied.stderr()).toContain("is still present")
    expect(emptied.stderr()).toContain("vendor/dependency")
    expect(JSON.parse(emptied.stdout())).toMatchObject({
      kept: path,
      class: "private checkout",
      submodule: "vendor/dependency",
      store,
    })
    expect(existsSync(path)).toBe(true)
    expect(existsSync(store)).toBe(true)
    // The boundary (@cto, c8a3b06d): a refused close keeps the environment; it never COPIES the store into
    // retention and removes the original. The old path-keyed close copied `modules/secret` in here.
    expect(existsSync(join(workdir, "retained-modules"))).toBe(false)

    // STAGE 3 - the operator's store step, and only then does the ordinary close succeed.
    rmSync(dirname(store), { recursive: true, force: true })
    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
    expect(existsSync(path)).toBe(false)
  })

  it("close admission forwards the remaining scan allowance and shared cancellation", async () => {
    const w = await world(":")
    const abort = new AbortController()
    const budget = { signal: abort.signal, remainingMs: () => 37 }
    const run = capture(w.work)
    processCensus.mockClear()
    await Reflect.apply(admitEnvironmentClose, undefined, [w.work, run.io, undefined, budget])
    expect(processCensus).toHaveBeenLastCalledWith({
      scope: "same-uid",
      sources: ["cwd", "fd"],
      deadlineMs: 37,
      signal: abort.signal,
    })
    abort.abort(new Error("scan work cutoff reached"))
    processCensus.mockClear()
    await expect(Reflect.apply(admitEnvironmentClose, undefined, [w.work, run.io, undefined, budget])).rejects.toBe(
      abort.signal.reason,
    )
    expect(processCensus).not.toHaveBeenCalled()
  })

  /**
   * @failure 37455-B (@cto 2026-11-21): measured on the real binary, a process with cwd /tmp and a
   *          read-write descriptor on a file under the environment did not stop the close; the
   *          environment was removed and the descriptor then named a deleted inode under .trash.
   * @level   l1 (injected census at the existing process-census boundary)
   * @consumer close admission, both direct close and the queue's close lifecycle
   */
  it("refuses a close when a process holds a file open inside the environment", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    const held = join(path, "held-by-open-descriptor.txt")
    // The admission reads live descriptor targets, so the file it names must exist at close time.
    writeFileSync(held, "x")
    const io = capture(w.work)
    const admission = admitEnvironmentClose(path, io.io, async () => ({
      rows: [
        ...observed.rows,
        // A holder with its cwd elsewhere: only the fd source carries the evidence.
        {
          pid: 4_000_001,
          sources: {
            fd: { availability: "readable", value: [{ name: "9", target: held }], issues: [] },
          },
          issues: [],
        } as unknown as (typeof observed.rows)[number],
      ],
      coverage: observed.coverage,
    }))
    await expect(admission).rejects.toThrow(
      `process 4000001 holds ${held} open; environment ${path} was preserved; wait for its owner to leave before retrying`,
    )
    expect(existsSync(path)).toBe(true)
  })

  /**
   * @failure 37455-B (@cto 08:09 note 56f071c7): an unreadable same-UID fd must keep the environment,
   *          refused or delegated BY NAME, never admitted - the same rule the cwd coverage follows.
   * @level   l1 (injected denied fd source on a complete cwd census)
   * @consumer close admission, direct close and the queue lifecycle
   */
  it.runIf(process.platform === "linux")("never admits a close while a same-UID fd source is unreadable", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    const uid = process.getuid?.()
    const deniedFd = (pid: number, comm: string) =>
      ({
        pid,
        uid,
        comm,
        sources: {
          fd: {
            availability: "denied",
            value: [],
            issues: [{ source: "fd", resource: "fd", reason: "denied", code: "EACCES" }],
          },
        },
        issues: [],
      }) as unknown as (typeof observed.rows)[number]
    const io = capture(w.work)
    const admission = await admitEnvironmentClose(path, io.io, async () => ({
      rows: [...observed.rows, deniedFd(4_000_003, "bun")],
      coverage: observed.coverage,
    }))
    expect(admission.kind).toBe("needs-delegation")
    if (admission.kind !== "needs-delegation") throw new Error("an unreadable fd must never admit")
    expect(admission.refusal).toContain("pid 4000003 bun (EACCES)")
    expect(existsSync(path)).toBe(true)

    // The identity clearing the cwd coverage already owns applies here too: a denial is evidence, not a gap.
    const cleared = await admitEnvironmentClose(path, io.io, async () => ({
      rows: [...observed.rows, deniedFd(4_000_004, "sshd-session")],
      coverage: observed.coverage,
    }))
    expect(cleared).toEqual({ kind: "admitted" })
  })

  /**
   * @failure 37533 (@dev/5's reproduction): the fd walk lengthened the census, short-lived processes
   *          exited mid-read, and their ENOENT rows counted as unreadable - so every close refused.
   *          A row proved gone by re-stat is an exit, never a holder; a live pid keeps its gap.
   * @level   l1 (injected vanished row and a real re-stat)
   * @consumer close admission, both callers
   */
  it.runIf(process.platform === "linux")("treats a process proved gone mid-walk as an exit, not a holder", async () => {
    expect(provenVanished(4_000_009, undefined)).toBe(true)
    expect(provenVanished(process.pid, undefined)).toBe(false)
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    const io = capture(w.work)
    const gone = (pid: number) =>
      ({
        pid,
        uid: process.getuid?.(),
        comm: ".bun-wrapped",
        denied: [],
        issues: [{ source: "cwd", resource: "cwd", reason: "missing", code: "ENOENT" }],
      }) as unknown as typeof observed.coverage.unreadable extends readonly (infer T)[] ? T : never
    const rows = (pid: number) =>
      [
        ...observed.rows,
        {
          pid,
          uid: process.getuid?.(),
          comm: ".bun-wrapped",
          startTicks: 1,
          sources: {
            cwd: {
              availability: "missing",
              value: undefined,
              issues: [{ source: "cwd", resource: "cwd", reason: "missing", code: "ENOENT" }],
            },
            fd: {
              availability: "missing",
              value: [],
              issues: [{ source: "fd", resource: "fd", reason: "missing", code: "ENOENT" }],
            },
          },
          issues: [],
        },
      ] as (typeof observed.rows)[number][]
    const admitted = await admitEnvironmentClose(path, io.io, async () => ({
      rows: rows(4_000_009),
      coverage: { ...observed.coverage, complete: false, unreadable: [gone(4_000_009)] },
    }))
    expect(admitted).toEqual({ kind: "admitted" })

    // The safety control: a live process whose fresh fd read SHOWS a descriptor inside the tree keeps its
    // gap, so an ENOENT row never becomes a blanket pass.
    const held = join(path, "held-by-this-test.txt")
    writeFileSync(held, "x")
    const handle = openSync(held, "r")
    try {
      const live = await admitEnvironmentClose(path, io.io, async () => ({
        rows: observed.rows,
        coverage: { ...observed.coverage, complete: false, unreadable: [gone(process.pid)] },
      }))
      expect(live.kind).toBe("needs-delegation")
    } finally {
      closeSync(handle)
    }
    expect(existsSync(path)).toBe(true)
  })

  /**
   * @failure 37455-B: the fd arm must not refuse a descriptor that is outside the tree, and must not
   *          read a pipe, socket or deleted entry as a holder.
   * @level   l0 (pure helper)
   * @consumer close admission's fd projection
   */
  it("names only descriptors that resolve inside the environment", () => {
    const root = mkdtempSync(join(tmpdir(), "yrd-fd-holder-"))
    const tree = join(root, "env-tree")
    const inner = join(tree, "dir", "file")
    mkdirSync(join(tree, "dir"), { recursive: true })
    writeFileSync(inner, "x")
    const outside = join(mkdtempSync(join(tmpdir(), "yrd-fd-outside-")), "file")
    writeFileSync(outside, "x")
    expect(environmentFdHolder(tree, [{ pid: 7, name: "3", target: inner }])).toEqual({
      pid: 7,
      name: "3",
      target: inner,
    })
    expect(environmentFdHolder(tree, [{ pid: 8, name: "3", target: outside }])).toBeUndefined()
    expect(environmentFdHolder(tree, [{ pid: 9, name: "3", target: "socket:[12345]" }])).toBeUndefined()
    expect(environmentFdHolder(tree, [{ pid: 10, name: "3", target: `${inner} (deleted)` }])).toBeUndefined()
    expect(environmentFdHolder(tree, [{ pid: 11, name: "3", target: inner }], new Set([11]))).toBeUndefined()
  })

  /**
   * @failure 37455-B: an incomplete census delegated the close before the fd evidence was read, so a
   *          holder the census COULD name was treated as unknown and handed to the queue round.
   * @level   l1 (injected denied census plus a readable fd holder)
   * @consumer close admission's delegation split
   */
  it("refuses by name when an incomplete census still names an open-file holder", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    const held = join(path, "held-while-uncertified.txt")
    writeFileSync(held, "x")
    const io = capture(w.work)
    const admission = admitEnvironmentClose(path, io.io, async () => ({
      rows: [
        ...observed.rows,
        {
          pid: 4_000_002,
          sources: { fd: { availability: "readable", value: [{ name: "4", target: held }], issues: [] } },
          issues: [],
        } as unknown as (typeof observed.rows)[number],
      ],
      coverage: {
        ...observed.coverage,
        complete: false,
        unreadable: [unreadableDenial(["/usr/lib/systemd/systemd", "--user"])],
      },
    }))
    await expect(admission).rejects.toThrow(`process 4000002 holds ${held} open; environment ${path} was preserved`)
    expect(existsSync(path)).toBe(true)
  })

  // Public close execution is a production seam: old reporting and private census-injection tests cannot prove it.
  it("author release capture uses the caller's existing process capability", async () => {
    const w = await world(":")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openAttachedEnvironment(w.work, head, "author-process")
    const run = capture(w.work)
    await using owner = createProcess({ cwd: w.work })
    const process = { run: vi.fn((request: Parameters<typeof owner.run>[0]) => owner.run(request)) }
    const budget = { signal: new AbortController().signal, remainingMs: () => 30_000 }
    const prepared = await Reflect.apply(publicCli.prepareAuthorRelease, undefined, [path, run.io, { process, budget }])
    expect(prepared.kind).toBe("none")
    expect(process.run.mock.calls.length).toBeGreaterThan(1)
    expect(process.run.mock.calls.some(([request]) => request.argv.includes("worktree"))).toBe(true)
  })

  it("branch protection receives the caller's same execution budget", async () => {
    const run = capture("/fixture-protections")
    const read = vi.fn(async (..._args: unknown[]) => ({ protections: [], evidence: [] }))
    run.io.localBranchProtections = read
    const budget = { signal: new AbortController().signal, remainingMs: () => 100 }
    const branch = { repo: run.io.cwd, branch: "task/fixture", tip: "0".repeat(40) }
    expect(await Reflect.apply(readBranchProtections, undefined, [run.io, branch, budget])).toEqual({
      protections: [],
      evidence: [],
    })
    expect(read).toHaveBeenCalledExactlyOnceWith(branch, budget)
  })

  it.each(["signal", "allowance"])("starts no branch protection provider after exhausted %s", async (expired) => {
    const run = capture("/fixture-protections")
    const read = vi.fn(async () => ({ protections: [], evidence: [] }))
    run.io.localBranchProtections = read
    const controller = new AbortController()
    if (expired === "signal") controller.abort(new Error("branch protection work cutoff"))
    const budget = { signal: controller.signal, remainingMs: () => (expired === "allowance" ? 0 : 100) }
    await expect(
      Reflect.apply(readBranchProtections, undefined, [
        run.io,
        { repo: run.io.cwd, branch: "task/fixture", tip: "0".repeat(40) },
        budget,
      ]),
    ).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
  })

  it("public close forwards the same execution budget to every live-use provider read", async () => {
    const w = await world(":")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openAttachedEnvironment(w.work, head, "provider-budget")
    const run = capture(w.work)
    const budget = { signal: new AbortController().signal, remainingMs: () => 30_000 }
    const read = vi.fn(async (..._args: unknown[]) => [])
    run.io.liveEnvironmentUse = read
    expect(await publicCli.closeEnvironment(path, { json: true }, run.io, { budget }), run.stderr()).toBe(0)
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(read.mock.calls.every(([target, lifetime]) => target === path && lifetime === budget)).toBe(true)
  })

  // An already-expired allowance must never start the provider itself, even outside the close entry preflight.
  it.each(["signal", "allowance"])("starts no live-use provider after exhausted %s", async (expired) => {
    const run = capture("/fixture-provider")
    const read = vi.fn(async () => [])
    run.io.liveEnvironmentUse = read
    const controller = new AbortController()
    if (expired === "signal") controller.abort(new Error("provider work cutoff"))
    const budget = { signal: controller.signal, remainingMs: () => (expired === "allowance" ? 0 : 30_000) }
    await expect(
      Reflect.apply(assertNoLiveEnvironmentUse, undefined, ["/fixture-target", run.io, budget]),
    ).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
  })

  it("public close starts no process with an already-aborted execution budget", async () => {
    const w = await world(":")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openAttachedEnvironment(w.work, head, "preaborted")
    const abort = new AbortController()
    abort.abort(new Error("close work cutoff reached"))
    const run = capture(w.work)
    using spawn = vi.spyOn(Bun, "spawn")
    const error = await publicCli
      .closeEnvironment(path, { json: true }, run.io, {
        budget: { signal: abort.signal, remainingMs: () => 0 },
      })
      .then(
        () => undefined,
        (cause: unknown) => cause,
      )
    expect(spawn).not.toHaveBeenCalled()
    expect(error).toBe(abort.signal.reason)
    expect(existsSync(path)).toBe(true)
  })

  it.each(["initial", "after teardown"])(
    "public refuse mode reports a kept environment at the %s census without queueing",
    async (phase) => {
      const w = await world(":", "true")
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      const { path } = await openAttachedEnvironment(w.work, head, `refuse-${phase.replaceAll(" ", "-")}`)
      const complete = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
      const incomplete = await incompleteCensus()
      for (const json of [true, false]) {
        processCensus.mockReset()
        processCensus.mockResolvedValue(incomplete)
        if (phase === "after teardown") processCensus.mockResolvedValueOnce(complete)
        const run = capture(w.work)
        const error = await publicCli
          .closeEnvironment(path, { json }, run.io, {
            onIncompleteCensus: "refuse",
            budget: { signal: new AbortController().signal, remainingMs: () => 30_000 },
          })
          .then(
            () => undefined,
            (cause: unknown) => cause,
          )
        expect(error).toBeInstanceOf(Error)
        expect(processCensus).toHaveBeenCalledTimes(phase === "initial" ? 1 : 2)
        expect(existsSync(path)).toBe(true)
        expect(listCloseRequests(await workdirOf(w.git))).toEqual([])
        if (json) expect(JSON.parse(run.stdout())).toMatchObject({ kept: true, queued: false, path })
        else {
          expect(run.stdout()).toContain(`kept environment ${path}:`)
          expect(run.stdout()).toContain("not queued")
        }
      }
    },
  )

  it("public close rechecks caller policy in the native remover and preserves a refused target", async () => {
    const w = await world(":")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openAttachedEnvironment(w.work, head, "conditional-close")
    const run = capture(w.work)
    const budget = { signal: new AbortController().signal, remainingMs: () => 30_000 }
    let calls = 0
    await expect(
      publicCli.closeEnvironment(path, { json: true }, run.io, {
        budget,
        beforeRemove: async (target: { name: string; path: string; head?: string }, sameBudget: unknown) => {
          calls++
          expect(target).toMatchObject({ name: "conditional-close", path, head })
          expect(sameBudget).toBe(budget)
          throw new Error("fresh caller policy holds this target")
        },
      }),
    ).rejects.toThrow("fresh caller policy holds this target")
    expect(calls).toBe(1)
    expect(existsSync(path)).toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
    const allowed = capture(w.work)
    calls = 0
    expect(
      await publicCli.closeEnvironment(path, { json: true }, allowed.io, {
        budget,
        beforeRemove: async (target, sameBudget) => {
          calls++
          expect(target).toMatchObject({ name: "conditional-close", path, head })
          expect(sameBudget).toBe(budget)
        },
      }),
      allowed.stderr(),
    ).toBe(0)
    expect(calls).toBe(2)
    expect(existsSync(path)).toBe(false)
    expect(JSON.parse(allowed.stdout())).toMatchObject({ closed: path })
  })

  // Compaction and staging have distinct native receipts; one passing path cannot prove the other is forwarded.
  it.each([true, false])("public close names a staged deletion remainder in json=%s", async (json) => {
    const w = await world(":")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openAttachedEnvironment(w.work, head, "staging-remainder")
    const run = capture(w.work)
    const originalUnlink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).unlink
    let failedPath: string | undefined
    using _unlink = vi.spyOn(fsPromises, "unlink").mockImplementation(async (entry) => {
      if (String(entry).includes("/.trash/")) {
        failedPath = String(entry)
        throw Object.assign(new Error("fixture staged leaf denied"), { code: "EACCES" })
      }
      return originalUnlink(entry)
    })
    using warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(
      await publicCli.closeEnvironment(path, { json }, run.io, {
        budget: { signal: new AbortController().signal, remainingMs: () => 30_000 },
      }),
      run.stderr(),
    ).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(failedPath).toBeTypeOf("string")
    const remainder = dirname(failedPath!)
    expect(existsSync(remainder)).toBe(true)
    expect(warned).toHaveBeenCalled()
    if (json) {
      expect(JSON.parse(run.stdout())).toMatchObject({
        closed: path,
        cleanup: "removed-with-remainder",
        remainder: [remainder],
      })
    } else {
      expect(run.stdout()).toContain(`closed environment ${path}`)
      expect(run.stdout()).toContain(`removed-with-remainder: ${remainder}`)
    }
  })

  // Existing successful native-close cases cannot detect dropping a compaction failure from the adapter result.
  it.each([true, false])("public close names a retained compaction remainder in json=%s", async (json) => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openAttachedEnvironment(w.work, head, "compaction-remainder")
    const retain = retainedRoot(dirname(w.work), "compaction-remainder")
    let calls = 0
    let retained: string | undefined
    const run = capture(w.work)
    using warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    const exit = await publicCli.closeEnvironment(path, { json, retain }, run.io, {
      budget: { signal: new AbortController().signal, remainingMs: () => 30_000 },
      beforeRemove: async () => {
        if (++calls !== 2) return
        const children = readdirSync(retain)
        expect(children).toHaveLength(1)
        const proof = JSON.parse(readFileSync(join(retain, children[0]!, "manifest.json"), "utf8")) as {
          retained: string
        }
        retained = proof.retained
        const config = join(retained, "vendor/dependency/config")
        expect(existsSync(config)).toBe(true)
        // Damage only this fixture's retained copy, after native retention verification and before compaction.
        writeFileSync(config, "[core]\nrepositoryformatversion = 999\n")
      },
    })
    expect(exit, run.stderr()).toBe(0)
    expect(calls).toBe(2)
    expect(existsSync(path)).toBe(false)
    expect(retained).toBeTypeOf("string")
    expect(existsSync(retained!)).toBe(true)
    expect(warned).toHaveBeenCalled()
    if (json) {
      expect(JSON.parse(run.stdout())).toMatchObject({
        closed: path,
        cleanup: "removed-with-remainder",
        remainder: [expect.stringContaining(retained!)],
      })
    } else {
      expect(run.stdout()).toContain(`closed environment ${path}`)
      expect(run.stdout()).toContain("removed-with-remainder")
      expect(run.stdout()).toContain(retained!)
    }
  })

  // Rule 3 needs the recorded association, not a number guessed from the environment name.
  // Existing list assertions cover paths/heads but cannot distinguish missing or unreadable bindings.
  it("lists recorded, absent and unreadable issue bindings in JSON and human output", async () => {
    const w = await world(":")
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openAttachedEnvironment(w.work, selected, "34127-binding-decoy")
    const gitDir = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    const recordPath = join(gitDir, "yrd-open.json")
    const expiresAt = "2099-01-01T00:00:00.000Z"
    const cases = [
      {
        record: JSON.stringify({ version: 1, lifetime: "job", issue: "@test/98765-real-issue", expiresAt }),
        binding: { state: "recorded", lifetime: "job", issue: "@test/98765-real-issue", expiresAt },
        human: "issue:@test/98765-real-issue",
      },
      {
        record: JSON.stringify({ version: 1, lifetime: "standing" }),
        binding: { state: "recorded", lifetime: "standing" },
        human: "issue:recorded-none",
      },
      { record: undefined, binding: { state: "unrecorded" }, human: "issue:unrecorded" },
      { record: "{broken", binding: { state: "unreadable" }, human: "issue:unreadable:" },
    ] as const
    for (const row of cases) {
      if (row.record === undefined) rmSync(recordPath)
      else writeFileSync(recordPath, row.record)
      const json = capture(w.work)
      expect(await publicCli.listEnvironments({ json: true }, json.io), json.stderr()).toBe(0)
      const inventory = JSON.parse(json.stdout()) as { environments: publicCli.EnvRow[] }
      expect(inventory.environments).toHaveLength(1)
      const actual = inventory.environments[0]!
      expect(actual).toMatchObject({ path, issueBinding: row.binding })
      if (actual.issueBinding.state !== "recorded") {
        expect(actual.issueBinding.why.length).toBeGreaterThan(0)
      } else {
        expect(actual.issueBinding).toEqual(row.binding)
      }
      const human = capture(w.work)
      expect(await publicCli.listEnvironments({}, human.io), human.stderr()).toBe(0)
      expect(human.stdout()).toContain(row.human)
    }
  })

  it("opens, lists and closes a workdir configured through a symlink", async () => {
    const w = await world(":")
    const actual = join(w.work, "state-actual")
    const alias = join(w.work, "state-alias")
    mkdirSync(actual)
    symlinkSync(actual, alias)
    await w.git(["config", "yrd.workdir", alias])
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    const physical = realpathSync(path)
    const listed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io)).toBe(0)
    expect(JSON.parse(listed.stdout())).toMatchObject({ environments: [{ path: physical, head: selected }] })
    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
    expect(JSON.parse(closed.stdout())).toMatchObject({ closed: physical })
    expect(existsSync(path)).toBe(false)
  })

  it("closes its environment when the preview sweep fails after the subject's roots are retired (27510)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    await gitIn(path)(["switch", "--quiet", "-c", "task/closing"])
    // A custody root recording a component commit its store does not hold: the sweep's closure read fails.
    const missing = "1".repeat(40)
    const vendor = (await w.git(["ls-tree", `${selected}:vendor`])).replace(
      /^160000 commit \S+\tdependency$/mu,
      `160000 commit ${missing}\tdependency`,
    )
    expect(vendor).toContain(missing)
    const vendorTree = (await w.git(["mktree", "--missing"], vendor)).trim()
    const top = (await w.git(["ls-tree", selected])).replace(
      /^040000 tree \S+\tvendor$/mu,
      `040000 tree ${vendorTree}\tvendor`,
    )
    expect(top).toContain(vendorTree)
    const tree = (await w.git(["mktree"], top)).trim()
    const recorded = (
      await w.git(["commit-tree", tree, "-p", selected, "-m", "custody root with a missing component"])
    ).trim()
    const root = `${previewSubjectPrefix(previewCloneKey(join(w.work, ".git")), "task/closing")}${recorded}`
    await w.git(["update-ref", "--create-reflog", root, recorded])

    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)

    expect(existsSync(path)).toBe(false)
    expect((await w.git(["for-each-ref", "refs/yrd/preview/"])).trim()).toBe("")
    expect(closed.stderr()).toContain("yrd: env close left a preview anchor")
    expect(closed.stderr()).toContain("the orphan sweep after retiring task/closing failed")
  })

  it("lists and closes newline-containing paths from a nested caller using the same Git registry", async () => {
    const w = await world(":")
    await w.git(["config", "yrd.workdir", join(w.work, "state\nwith spaces")])
    const nested = join(w.work, "nested")
    mkdirSync(nested)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(nested, selected)
    const listed = capture(nested)
    expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io)).toBe(0)
    expect(JSON.parse(listed.stdout())).toMatchObject({ environments: [{ path, head: selected }] })
    const closed = capture(nested)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", relative(nested, path), "--json"], closed.io),
      closed.stderr(),
    ).toBe(0)
    expect(JSON.parse(closed.stdout())).toMatchObject({ closed: path })
    expect(existsSync(path)).toBe(false)
  })

  it("refuses dirty submodules even when repository configuration normally hides them", async () => {
    const w = await world(":", "printf touched > ../teardown-ran.txt")
    await addMaterializedDependency(w)
    await w.git(["config", "submodule.vendor/dependency.ignore", "all"])
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    const userWork = join(path, "vendor/dependency/READY")
    writeFileSync(userWork, "user edits\n")
    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io)).toBe(2)
    expect(closed.stderr()).toContain("dirty")
    expect(closed.stderr()).toContain("git switch -c task/<issue>, then --preserve")
    expect(closed.stderr()).not.toContain("re-run with --preserve")
    expect(readFileSync(userWork, "utf8")).toBe("user edits\n")
    expect(existsSync(join(dirname(path), "teardown-ran.txt"))).toBe(false)
  })

  /**
   * @failure 33555 (@cto 5a8ec5a1): a detached HEAD whose content commit ahead of origin/main is already on another
   *          branch loses nothing on close, yet close judged it against origin/main alone and refused, so the owner
   *          had to re-create a dropped issue's branch to close. Close proceeds, writes no ref, and names the ref.
   * @level   l2 (real bare remote, real worktree close)
   * @consumer every seat closing a detached environment whose commits another branch already carries
   */
  it.each([false, true])(
    "closes a detached HEAD whose content ahead is held on another branch, writing no ref (preserve %s)",
    async (preserve) => {
      const w = await world(":")
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const { path } = await openEnvironment(w.work, selected)
      const envGit = gitIn(path)
      writeFileSync(join(path, "ahead.txt"), "content another branch already holds\n")
      await envGit(["add", "ahead.txt"])
      await envGit(["-c", "user.email=env@yrd.test", "-c", "user.name=yrd", "commit", "--quiet", "-m", "held"])
      const head = (await envGit(["rev-parse", "HEAD"])).trim()
      await w.git(["branch", "keeper", head])
      // #39966: opening mints the environment's own custody refs under refs/yrd/env/ and closing retires them, so
      // this row's "close writes no ref" claim is about every OTHER ref; the custody group must be gone afterwards.
      const withoutCustody = (text: string): string =>
        text
          .split("\n")
          .filter((line) => !line.startsWith("refs/yrd/env/"))
          .join("\n")
          .trim()
      const refsBefore = withoutCustody(
        await w.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/yrd/"]),
      )

      const closed = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "close", path, ...(preserve ? ["--preserve"] : []), "--json"],
          closed.io,
        ),
        closed.stderr(),
      ).toBe(0)
      expect(existsSync(path)).toBe(false)
      expect(JSON.parse(closed.stdout())).toMatchObject({ closed: path })
      expect(closed.stderr()).toContain(
        `the detached HEAD ${head}'s 1 commit(s) ahead of origin/main are all on refs/heads/keeper`,
      )
      expect(
        withoutCustody(await w.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/", "refs/yrd/"])),
      ).toBe(refsBefore)
      expect((await w.git(["for-each-ref", "--format=%(refname)", "refs/yrd/env/"])).trim()).toBe("")
    },
  )

  /**
   * @failure 33555 (@cto 5a8ec5a1, 71c8125b): a detached HEAD whose content commit is on no ref refuses, and for a
   *          dropped issue the generic `git switch -c task/<issue>` route re-creates a branch the drop removed with
   *          no word about it, and names no recorded discard. The refusal now names both with the real branch, path
   *          and head, and this row runs every printed route to its end: keep and close, then the recorded drop.
   * @level   l2 (real bare remote, real issues provider subprocess, real worktree close and drop)
   * @consumer the owner of a dropped issue's leftover detached environment
   */
  it("names a dropped issue's keep and recorded-discard routes with real names, and both run to the end", async () => {
    const w = await world(":")
    const provider = join(import.meta.dirname, "support", "fake-issues-provider.ts")
    writeFileSync(
      join(w.work, "issues.yml"),
      `view: ${JSON.stringify([process.execPath, provider, "reply", JSON.stringify({ status: "dropped" })])}\n`,
    )
    await w.git(["add", "issues.yml"])
    await w.git(["commit", "--quiet", "-m", "declare the issues interface"])
    await w.git(["push", "--quiet", "origin", "main"])
    await birthEventQueue(w.work, "main", { localStore: false })
    installStubWorktreePreserve(w.work)
    const opened = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "gone", "--issue", "33555-gone", "--json"], opened.io),
      opened.stderr(),
    ).toBe(0)
    const path = (JSON.parse(opened.stdout()) as { path: string }).path
    const envGit = gitIn(path)
    await envGit(["switch", "--quiet", "--detach"])
    await w.git(["branch", "-D", "task/gone"])
    writeFileSync(join(path, "ahead.txt"), "work no ref holds\n")
    await envGit(["add", "ahead.txt"])
    await envGit(["-c", "user.email=env@yrd.test", "-c", "user.name=yrd", "commit", "--quiet", "-m", "unique work"])
    const head = (await envGit(["rev-parse", "HEAD"])).trim()

    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io)).toBe(2)
    expect(existsSync(path)).toBe(true)
    const keep = `git -C '${path}' switch -c task/gone, then yrd env close '${path}' --preserve`
    const discard = `yrd drop task/gone --local --discard --tip ${head} --reason <why>`
    expect(refused.stderr()).toContain("issue 33555-gone was dropped and its branch is gone")
    expect(refused.stderr()).toContain(keep)
    expect(refused.stderr()).toContain(discard)
    expect(refused.stderr()).toContain("removes the local name only; the branch --preserve pushed stays on origin")

    // The keep route, as printed.
    await envGit(["switch", "--quiet", "-c", "task/gone"])
    const kept = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], kept.io),
      kept.stderr(),
    ).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect((await w.git(["rev-parse", "refs/heads/task/gone"])).trim()).toBe(head)

    // Then the recorded discard, as printed, with no environment holding the tip.
    const dropped = capture(w.work)
    expect(
      await runYrdProcess(
        [
          "bun",
          "yrd",
          "drop",
          "task/gone",
          "--local",
          "--discard",
          "--tip",
          head,
          "--reason",
          "dropped issue leftover",
        ],
        dropped.io,
      ),
      dropped.stderr(),
    ).toBe(0)
    expect((await w.git(["for-each-ref", "refs/heads/task/gone"])).trim()).toBe("")
  }, 60_000)

  /**
   * @failure 33555 (@cto a5953bad Q3): reading the issue state on the refusal path must never change or hide the
   *          refusal. A provider that fails leaves today's refusal unchanged, plus one clause saying why the state
   *          could not be read.
   * @level   l2 (real bare remote, real issues provider subprocess that fails)
   * @consumer the owner of a detached environment whose project's issues provider is down
   */
  it("keeps today's detached refusal and names an unreadable issue state when the provider fails", async () => {
    const w = await world(":")
    const provider = join(import.meta.dirname, "support", "fake-issues-provider.ts")
    writeFileSync(join(w.work, "issues.yml"), `view: ${JSON.stringify([process.execPath, provider, "exit3"])}\n`)
    await w.git(["add", "issues.yml"])
    await w.git(["commit", "--quiet", "-m", "declare the issues interface"])
    await w.git(["push", "--quiet", "origin", "main"])
    const opened = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "down", "--issue", "33555-down", "--json"], opened.io),
      opened.stderr(),
    ).toBe(0)
    const path = (JSON.parse(opened.stdout()) as { path: string }).path
    const envGit = gitIn(path)
    await envGit(["switch", "--quiet", "--detach"])
    writeFileSync(join(path, "ahead.txt"), "work no ref holds\n")
    await envGit(["add", "ahead.txt"])
    await envGit(["-c", "user.email=env@yrd.test", "-c", "user.name=yrd", "commit", "--quiet", "-m", "unique work"])

    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io)).toBe(2)
    expect(existsSync(path)).toBe(true)
    expect(refused.stderr()).toContain("the only dirt is root commits ahead of origin/main, so a branch keeps them")
    expect(refused.stderr()).toContain('issue "33555-down" state unreadable')
    expect(refused.stderr()).not.toContain("was dropped")
  }, 60_000)

  /**
   * @failure 32124 (@cto ruling 3cb041cd): `yrd env close` treated a clean submodule gitlink whose HEAD
   *          was on its remote-tracking main as dirty, prescribed `--preserve` alone for a detached HEAD,
   *          and failed to close a detached HEAD whose only commit ahead of origin/main was an empty bind
   *          commit, while a detached HEAD with content ahead or an off-remote/dirty submodule must refuse
   *          naming `git switch -c task/<issue>, then --preserve`.
   * @level   l2 (real bare remote, real materialized submodule, real worktree close)
   * @consumer every seat or operator retiring a detached/pinned environment through `yrd env close`
   */
  it("admits the 31822 empty-bind + on-remote-gitlink shape, retains an off-remote clean component, and refuses detached content-ahead and dirty submodules with B3 guidance (32124, 34787)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()

    // Advance vendor/dependency on its remote main so an environment opened at `selected` can hold an
    // unstaged gitlink move whose submodule checkout is clean and an ancestor of its origin/main.
    const primarySub = gitIn(join(w.work, "vendor/dependency"))
    writeFileSync(join(w.work, "vendor/dependency/READY"), "on remote main\n")
    await primarySub(["add", "READY"])
    await primarySub(["commit", "--quiet", "-m", "advance dependency on remote main"])
    await primarySub(["push", "--quiet", "origin", "main"])
    const remoteSubTip = (await primarySub(["rev-parse", "HEAD"])).trim()

    // (a) 31822 shape: detached HEAD 1 empty bind commit ahead of origin/main + clean submodule at remoteSubTip.
    for (const preserve of [false, true]) {
      const { path } = await openEnvironment(w.work, selected)
      const envGit = gitIn(path)
      const subGit = gitIn(join(path, "vendor/dependency"))
      await subGit(["fetch", "--quiet", "origin", "main"])
      await subGit(["checkout", "--quiet", "--detach", remoteSubTip])
      await envGit([
        "-c",
        "user.email=env-open@yrd.test",
        "-c",
        "user.name=yrd",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "Bind work to 31822",
      ])
      const bindSha = (await envGit(["rev-parse", "HEAD"])).trim()

      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "close", path, ...(preserve ? ["--preserve"] : []), "--json"],
          closed.io,
        ),
        closed.stderr(),
      ).toBe(0)
      expect(existsSync(path)).toBe(false)
      // 34787: the moved component is retained at its own HEAD, never re-aligned to its gitlink.
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: path,
        discarded: [{ sha: bindSha, subject: "Bind work to 31822" }],
        retained: [{ path: "vendor/dependency", pin: remoteSubTip, store: join(proof.retained, "vendor/dependency") }],
      })
      expect(closed.stdout()).toContain(bindSha.slice(0, 8))
    }

    // (b) Detached HEAD with one content commit ahead refuses with the B3 text.
    {
      const { path } = await openEnvironment(w.work, selected)
      const envGit = gitIn(path)
      writeFileSync(join(path, "ahead.txt"), "content ahead on detached HEAD\n")
      await envGit(["add", "ahead.txt"])
      await envGit([
        "-c",
        "user.email=env-open@yrd.test",
        "-c",
        "user.name=yrd",
        "commit",
        "--quiet",
        "-m",
        "content ahead commit",
      ])

      const refused = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io)).toBe(2)
      // 34764 (@cto r3): root content commits are the only dirt, so the refusal names the branch route and no
      // --preserve, which refuses a detached root and demands an issue binding it does not use.
      expect(refused.stderr()).toContain("switch -c task/<issue>), then run yrd env close ")
      expect(refused.stderr()).toContain("again, which keeps them on that branch")
      expect(refused.stderr()).not.toContain("then --preserve")
      expect(refused.stderr()).not.toContain("re-run with --preserve")
      expect(existsSync(path)).toBe(true)

      // The route it names works: a branch keeps the commit, and a plain close then succeeds and keeps the branch.
      const ahead = (await envGit(["rev-parse", "HEAD"])).trim()
      await envGit(["switch", "--quiet", "-c", "task/34764-root-only"])
      const closed = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(existsSync(path)).toBe(false)
      expect((await w.git(["rev-parse", "refs/heads/task/34764-root-only"])).trim()).toBe(ahead)
    }

    // (c) A clean component whose HEAD is not on its remote. 34787 (@cto 34787-component-retention-ruling): remote
    // ancestry alone no longer blocks an owner's close; the component is retained at that HEAD and named.
    {
      const { path } = await openEnvironment(w.work, selected)
      const subGit = gitIn(join(path, "vendor/dependency"))
      writeFileSync(join(path, "vendor/dependency/READY"), "unpushed submodule work\n")
      await subGit(["add", "READY"])
      await subGit([
        "-c",
        "user.email=env-open@yrd.test",
        "-c",
        "user.name=yrd",
        "commit",
        "--quiet",
        "-m",
        "unpushed submodule commit",
      ])
      const unpushed = (await subGit(["rev-parse", "HEAD"])).trim()

      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(existsSync(path)).toBe(false)
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      const store = join(proof.retained, "vendor/dependency")
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: path,
        retained: [{ path: "vendor/dependency", pin: unpushed, store }],
      })
      expect((await gitIn(w.work)(["--git-dir", store, "cat-file", "-t", unpushed])).trim()).toBe("commit")
    }

    // (d) A dirty submodule still refuses: only remote ancestry stopped blocking.
    {
      const { path } = await openEnvironment(w.work, selected)
      writeFileSync(join(path, "vendor/dependency/READY"), "uncommitted submodule dirt\n")

      const refused = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io)).toBe(2)
      expect(refused.stderr()).toContain("vendor/dependency")
      expect(refused.stderr()).toContain("git switch -c task/<issue>, then --preserve")
      expect(refused.stderr()).not.toContain("re-run with --preserve")
      expect(existsSync(path)).toBe(true)
    }
  }, 60_000)

  /**
   * @failure 33552: `env close --preserve --dry-run` admitted a close that the real `--preserve` call then failed late
   *          inside the worktree preserve preflight, so the preview and the call disagreed and the refusal named no
   *          route. Env close now asks the worktree CLI's `preserve --check` before any ref moves. These rows prove
   *          yrd's mapping of its exits only; the real verdicts per case live in the dev repo's
   *          tools/worktree-publication.slow.test.ts, and a detached root whose only ahead commits are empty or
   *          on-main gitlinks never asks (the 32124 and 32137 rows close those with no CLI installed).
   * @level   l2 (real bare remote, real worktree, real close CLI, stub worktree CLI exit contract)
   * @consumer every seat retiring an environment through `yrd env close --preserve`
   */
  it("maps preserve --check: a refusal stops preview and call alike with the message and route, nothing written (33552)", async () => {
    const w = await world(":")
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const log = join(w.work, "preserve-calls.log")
    installStubWorktreePreserve(w.work, { check: "refuse", log })
    for (const dryRun of [true, false]) {
      writeFileSync(log, "")
      const { path } = await openEnvironment(w.work, selected)
      writeFileSync(join(path, "unsaved.txt"), "uncommitted on a detached HEAD\n")
      const refsBefore = await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])
      const refused = capture(w.work)
      const args = ["bun", "yrd", "env", "close", path, "--preserve", ...(dryRun ? ["--dry-run"] : []), "--json"]
      expect(await runYrdProcess(args, refused.io), `dryRun=${dryRun}`).toBe(2)
      expect(refused.stderr()).toContain("a real preserve refuses now: [worktree] preserve --check: a real preserve of")
      expect(refused.stderr()).toContain("attached branch  is not an eligible issue branch")
      expect(refused.stderr()).toContain("git switch -c task/<issue>, then --preserve")
      expect(refused.stderr()).toContain("nothing was written and the environment was kept")
      expect(refused.stdout()).toBe("")
      expect(existsSync(join(path, "unsaved.txt"))).toBe(true)
      expect(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refsBefore)
      expect(readFileSync(log, "utf8")).toBe("check\n")
    }
  })

  /**
   * @failure 33552: a passing check was read as a preserve, or skipped the real one; a pre---check worktree CLI was read
   *          as a pass or as a refusal; an unknown check ending let the close proceed.
   * @level   l2 (real bare remote, real worktree, real close CLI, stub worktree CLI exit contract)
   * @consumer every seat retiring an environment through `yrd env close --preserve`
   */
  it("maps preserve --check: pass and old tool proceed to the real preserve; any unknown ending fails closed (33552)", async () => {
    const w = await world(":")
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const log = join(w.work, "preserve-calls.log")
    for (const check of ["pass", "old-tool"] as const) {
      installStubWorktreePreserve(w.work, { check, log })
      writeFileSync(log, "")
      const { path } = await openAttachedEnvironment(w.work, selected, `check-${check}`)
      writeFileSync(join(path, "unsaved.txt"), `kept by the real preserve after ${check}\n`)
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], run.io),
        run.stderr(),
      ).toBe(0)
      expect(readFileSync(log, "utf8"), check).toBe("check\npreserve\n")
      expect(run.stderr()).toContain("preserved dirty state")
      if (check === "old-tool") expect(run.stderr()).toContain("predates preserve --check, so no early check ran")
      else expect(run.stderr()).not.toContain("predates preserve --check")
      expect(existsSync(path)).toBe(false)
    }
    for (const check of ["preserved", "exit-5"] as const) {
      installStubWorktreePreserve(w.work, { check, log })
      writeFileSync(log, "")
      const { path } = await openEnvironment(w.work, selected)
      writeFileSync(join(path, "unsaved.txt"), "never torn down\n")
      const refused = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--preserve", "--json"], refused.io), check).toBe(
        2,
      )
      expect(refused.stderr()).toContain(
        check === "preserved" ? "a check writes nothing" : "the worktree preserve check",
      )
      expect(refused.stderr()).toContain("the environment was NOT removed")
      expect(readFileSync(log, "utf8"), check).toBe("check\n")
      expect(existsSync(join(path, "unsaved.txt"))).toBe(true)
    }
  })

  /**
   * @failure 32137 (@cto ruling 62f8faa4): `yrd env close` admitted an uncommitted submodule gitlink
   *          advance whose pin was on component origin/main (B1) and a committed empty root diff (B2),
   *          but refused a detached HEAD whose committed mergeBase..HEAD diff only advanced a mode 160000
   *          submodule gitlink to a clean commit on component origin/main (dev5-32013-engine-review shape).
   * @level   l2 (real bare remote, real materialized submodule, real worktree close)
   * @consumer every seat or queue consumer retiring a detached environment with a superseded on-main gitlink commit
   */
  it("admits detached HEAD commits that only advance a submodule gitlink to a pin on component origin/main, and refuses off-main pins or mixed text changes (32137)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()

    const primarySub = gitIn(join(w.work, "vendor/dependency"))
    writeFileSync(join(w.work, "vendor/dependency/READY"), "on remote main\n")
    await primarySub(["add", "READY"])
    await primarySub(["commit", "--quiet", "-m", "advance dependency on remote main"])
    await primarySub(["push", "--quiet", "origin", "main"])
    const remoteSubTip = (await primarySub(["rev-parse", "HEAD"])).trim()

    // (a) Exact dev5-32013-engine-review shape: detached HEAD 1 commit ahead of origin/main whose
    // mergeBase..HEAD diff is solely mode 160000 vendor/dependency at remoteSubTip (on component origin/main).
    for (const preserve of [false, true]) {
      const { path } = await openEnvironment(w.work, selected)
      const envGit = gitIn(path)
      const subGit = gitIn(join(path, "vendor/dependency"))
      await subGit(["fetch", "--quiet", "origin", "main"])
      await subGit(["checkout", "--quiet", "--detach", remoteSubTip])
      await envGit(["add", "vendor/dependency"])
      await envGit([
        "-c",
        "user.email=env-open@yrd.test",
        "-c",
        "user.name=yrd",
        "commit",
        "--quiet",
        "-m",
        "chore(dependency): measure engine-only intermediate",
      ])
      const gitlinkCommitSha = (await envGit(["rev-parse", "HEAD"])).trim()

      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "close", path, ...(preserve ? ["--preserve"] : []), "--json"],
          closed.io,
        ),
        closed.stderr(),
      ).toBe(0)
      expect(existsSync(path)).toBe(false)
      // 34787: the component is retained, not judged by remote ancestry, even when its pin is on origin/main.
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: path,
        discarded: [
          {
            sha: gitlinkCommitSha,
            subject: "chore(dependency): measure engine-only intermediate",
            gitlinks: [{ path: "vendor/dependency", pin: remoteSubTip }],
          },
        ],
        retained: [{ path: "vendor/dependency", pin: remoteSubTip, store: join(proof.retained, "vendor/dependency") }],
      })
    }

    // (b) Committed mode 160000 submodule gitlink pin NOT on component origin/main refuses naming path and pin.
    {
      const { path } = await openEnvironment(w.work, selected)
      const envGit = gitIn(path)
      const subGit = gitIn(join(path, "vendor/dependency"))
      writeFileSync(join(path, "vendor/dependency/READY"), "unpushed submodule commit committed in root\n")
      await subGit(["add", "READY"])
      await subGit([
        "-c",
        "user.email=env-open@yrd.test",
        "-c",
        "user.name=yrd",
        "commit",
        "--quiet",
        "-m",
        "unpushed submodule commit",
      ])
      const offMainPin = (await subGit(["rev-parse", "HEAD"])).trim()
      await envGit(["add", "vendor/dependency"])
      await envGit([
        "-c",
        "user.email=env-open@yrd.test",
        "-c",
        "user.name=yrd",
        "commit",
        "--quiet",
        "-m",
        "chore(dependency): pin unpushed submodule",
      ])

      // 34787 (@cto 34787-component-retention-ruling): remote ancestry alone no longer blocks an owner's close. The
      // clean component at its own gitlink is retained by git-super's copy, the removal proof names that copy, and the
      // receipt says where the unpushed commit now lives; the root commit that only moved the pointer is discarded.
      const rootPin = (await envGit(["rev-parse", "HEAD"])).trim()
      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(existsSync(path)).toBe(false)
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      const store = join(proof.retained, "vendor/dependency")
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: path,
        discarded: [
          {
            sha: rootPin,
            subject: "chore(dependency): pin unpushed submodule",
            gitlinks: [{ path: "vendor/dependency", pin: offMainPin }],
          },
        ],
        retained: [{ path: "vendor/dependency", pin: offMainPin, store }],
      })
      // The unpushed commit survives in the retained copy, which only its custody check may later retire.
      expect((await gitIn(w.work)(["--git-dir", store, "cat-file", "-t", offMainPin])).trim()).toBe("commit")
    }

    // (c) Committed mode 160000 gitlink (on component origin/main) + text file change refuses.
    {
      const { path } = await openEnvironment(w.work, selected)
      const envGit = gitIn(path)
      const subGit = gitIn(join(path, "vendor/dependency"))
      await subGit(["fetch", "--quiet", "origin", "main"])
      await subGit(["checkout", "--quiet", "--detach", remoteSubTip])
      writeFileSync(join(path, "notes.txt"), "non-gitlink text change\n")
      await envGit(["add", "vendor/dependency", "notes.txt"])
      await envGit([
        "-c",
        "user.email=env-open@yrd.test",
        "-c",
        "user.name=yrd",
        "commit",
        "--quiet",
        "-m",
        "chore: gitlink plus text change",
      ])

      const refused = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io)).toBe(2)
      expect(refused.stderr()).toContain("detached HEAD is ahead of origin/main with content changes")
      // 34764: the component pin is on its origin/main, so the root commit is the only dirt and a branch keeps it.
      expect(refused.stderr()).toContain("the only dirt is root commits ahead of origin/main, so a branch keeps them")
      expect(refused.stderr()).not.toContain("then --preserve")
      expect(refused.stderr()).not.toContain("re-run with --preserve")
      expect(existsSync(path)).toBe(true)

      const ahead = (await envGit(["rev-parse", "HEAD"])).trim()
      await envGit(["switch", "--quiet", "-c", "task/34764-gitlink-on-target"])
      const closed = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(existsSync(path)).toBe(false)
      expect((await w.git(["rev-parse", "refs/heads/task/34764-gitlink-on-target"])).trim()).toBe(ahead)
    }
  }, 60_000)

  /**
   * @failure 34744 (@cto fa2ab09a): `yrd env close` refused a clean environment whose component pin, or whose root
   *          HEAD, was a merge of two commits already on main (a sync merge, a verification composition): the merge
   *          is not an ancestor of main, yet retained history rebuilds it exactly. A relaxation must still refuse
   *          a merge that carries authored content, including one behind an innocent tip merge, and must name every
   *          commit it discards, a component's included.
   * @level   l2 (real bare remotes, real materialized submodule, real worktree close)
   * @consumer every seat closing a verification environment that merged main into its pins
   */
  async function syncMergeWorld() {
    const w = await world(":")
    await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const as = ["-c", "user.email=env-open@yrd.test", "-c", "user.name=yrd"]
    const primarySub = gitIn(join(w.work, "vendor/dependency"))
    const advanceDependencyMain = async (text: string) => {
      writeFileSync(join(w.work, "vendor/dependency/READY"), text)
      await primarySub(["add", "READY"])
      await primarySub(["commit", "--quiet", "-m", `dependency main: ${text.trim()}`])
      await primarySub(["push", "--quiet", "origin", "main"])
    }
    await advanceDependencyMain("advanced on remote main\n")
    const syncInto = async (subGit: ReturnType<typeof gitIn>, subject: string) => {
      await subGit(["fetch", "--quiet", "origin", "main"])
      await subGit([...as, "merge", "--quiet", "--no-ff", "-m", subject, "origin/main"])
      return (await subGit(["rev-parse", "HEAD"])).trim()
    }
    return { w, selected, as, advanceDependencyMain, syncInto }
  }

  it("retains a component sync merge left uncommitted (B1), names it, and runs no preserve (34744, 34787)", async () => {
    const { w, selected, syncInto } = await syncMergeWorld()
    // (a) B1: the component's HEAD is a sync merge of its old pin and its main, the root gitlink uncommitted. The
    // close admits it and runs no preserve. 34787: the merge is retained at the component's HEAD, not replayed and
    // discarded, and the receipt names where it lives.
    for (const preserve of [false, true]) {
      const { path } = await openEnvironment(w.work, selected)
      const sync = await syncInto(gitIn(join(path, "vendor/dependency")), "sync dependency with main")
      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "close", path, ...(preserve ? ["--preserve"] : []), "--json"],
          closed.io,
        ),
        closed.stderr(),
      ).toBe(0)
      expect(existsSync(path)).toBe(false)
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      const store = join(proof.retained, "vendor/dependency")
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: path,
        retained: [{ path: "vendor/dependency", pin: sync, store }],
      })
      expect((await gitIn(w.work)(["--git-dir", store, "cat-file", "-t", sync])).trim()).toBe("commit")
      if (preserve) expect(closed.stderr()).toContain("found nothing to preserve")
    }
  })

  it("admits a root commit pinning a component sync merge (B2), discarding the root commit and retaining the merge (34744, 34787)", async () => {
    const { w, selected, as, syncInto } = await syncMergeWorld()
    // (b) B2: a detached root commit pins that sync merge. The root commit is named as discarded. 34787: on an owner's
    // close the component merge is no longer replayed and discarded; it is retained with its store and named there.
    {
      const { path } = await openEnvironment(w.work, selected)
      const envGit = gitIn(path)
      const sync = await syncInto(gitIn(join(path, "vendor/dependency")), "sync dependency with main")
      await envGit(["add", "vendor/dependency"])
      await envGit([...as, "commit", "--quiet", "-m", "chore(dependency): pin the sync merge"])
      const pinCommit = (await envGit(["rev-parse", "HEAD"])).trim()
      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      const store = join(proof.retained, "vendor/dependency")
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: path,
        discarded: [
          {
            sha: pinCommit,
            subject: "chore(dependency): pin the sync merge",
            gitlinks: [{ path: "vendor/dependency", pin: sync }],
          },
        ],
        retained: [{ path: "vendor/dependency", pin: sync, store }],
      })
      expect((await gitIn(w.work)(["--git-dir", store, "cat-file", "-t", sync])).trim()).toBe("commit")
    }
  })

  it("retains an evil component merge behind an innocent tip merge instead of replaying it (34744, 34787)", async () => {
    const { w, selected, as, advanceDependencyMain, syncInto } = await syncMergeWorld()
    // (c) An evil merge (content no parent has) behind an innocent tip merge. 34744 refused it because replay cannot
    // rebuild it. 34787 (@cto 34787-component-retention-ruling): an owner's close no longer replays a component; the
    // clean component is retained at its HEAD, so the evil merge's own content survives in the retained store.
    {
      const { path } = await openEnvironment(w.work, selected)
      const subGit = gitIn(join(path, "vendor/dependency"))
      await subGit(["fetch", "--quiet", "origin", "main"])
      await subGit([...as, "merge", "--quiet", "--no-ff", "--no-commit", "origin/main"])
      writeFileSync(join(path, "vendor/dependency/AUTHORED"), "content only this merge holds\n")
      await subGit(["add", "AUTHORED"])
      await subGit([...as, "commit", "--quiet", "-m", "evil merge"])
      const evil = (await subGit(["rev-parse", "HEAD"])).trim()
      await advanceDependencyMain("advanced again\n")
      const tip = await syncInto(subGit, "innocent tip merge")
      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(existsSync(path)).toBe(false)
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      const store = join(proof.retained, "vendor/dependency")
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: path,
        retained: [{ path: "vendor/dependency", pin: tip, store }],
      })
      const retainedGit = gitIn(w.work)
      expect((await retainedGit(["--git-dir", store, "merge-base", "--is-ancestor", evil, tip])).trim()).toBe("")
      expect(await retainedGit(["--git-dir", store, "show", `${evil}:AUTHORED`])).toBe(
        "content only this merge holds\n",
      )
    }
  })

  /**
   * @failure 34787 (@cto 34787-component-retention-ruling): with yrd's remote-ancestry check gone from an owner's close,
   *          the retained copy is the only thing keeping a component's unpushed work. Work held only by a component's
   *          local branch or tag must survive in that copy, and a copy that cannot be made must refuse the close with
   *          the environment and the component's commits left in place.
   * @level   l2 (real bare remotes, real materialized submodule, real close through git super worktree remove)
   * @consumer every seat closing an environment whose component holds work no remote has
   */
  it("retains a component's branch- and tag-only work, and refuses with nothing freed when the copy cannot be made (34787)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const as = ["-c", "user.email=env-open@yrd.test", "-c", "user.name=yrd"]

    // Branch- and tag-only work: the component sits clean at its gitlink; the unpushed commits live on a local branch
    // and a tag only. The close retains the store, and both refs come through in the copy.
    {
      const { path } = await openEnvironment(w.work, selected)
      const subGit = gitIn(join(path, "vendor/dependency"))
      const pin = (await subGit(["rev-parse", "HEAD"])).trim()
      await subGit(["switch", "--quiet", "-c", "wip/branch-only"])
      writeFileSync(join(path, "vendor/dependency/BRANCH_ONLY"), "only a local branch holds this\n")
      await subGit(["add", "BRANCH_ONLY"])
      await subGit([...as, "commit", "--quiet", "-m", "branch-only work"])
      const branchOnly = (await subGit(["rev-parse", "HEAD"])).trim()
      await subGit(["tag", "tag-only", branchOnly])
      await subGit(["checkout", "--quiet", "--detach", pin])
      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(existsSync(path)).toBe(false)
      const proof = JSON.parse(readFileSync(proofPath(), "utf8")) as { retained: string }
      const store = join(proof.retained, "vendor/dependency")
      const retainedGit = gitIn(w.work)
      expect((await retainedGit(["--git-dir", store, "rev-parse", "refs/heads/wip/branch-only"])).trim()).toBe(
        branchOnly,
      )
      expect((await retainedGit(["--git-dir", store, "rev-parse", "refs/tags/tag-only^{commit}"])).trim()).toBe(
        branchOnly,
      )
    }

    // A copy that cannot be made: the retention root is a regular file. The close refuses, the environment stays, and
    // the component's unpushed commit is still in its live store.
    {
      const { path } = await openEnvironment(w.work, selected)
      const subGit = gitIn(join(path, "vendor/dependency"))
      writeFileSync(join(path, "vendor/dependency/UNPUSHED"), "no remote has this\n")
      await subGit(["add", "UNPUSHED"])
      await subGit([...as, "commit", "--quiet", "-m", "unpushed component work"])
      const unpushed = (await subGit(["rev-parse", "HEAD"])).trim()
      const blocked = join(dirname(w.work), "retain-is-a-file")
      writeFileSync(blocked, "not a directory\n")
      const refused = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "close", path, "--retain", blocked, "--json"], refused.io),
      ).not.toBe(0)
      expect(existsSync(path)).toBe(true)
      expect((await subGit(["cat-file", "-t", unpushed])).trim()).toBe("commit")
      expect(refused.stdout()).not.toContain('"closed"')
    }
  })

  /**
   * @failure 34787 (@cto 34787-component-retention-ruling correction 3): an owner's close deleted the opening record
   *          with the worktree, so the retained copy said nothing of whom it was for; a receipt could only guess.
   * @level   l2 (real issues provider subprocess, real git-super worktree removal and manifest)
   * @consumer whoever later decides a retained copy's retirement
   */
  it("records the opening issue and the closing actor, owner unknown, in the retained manifest (34787)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const provider = join(import.meta.dirname, "support", "fake-issues-provider.ts")
    writeFileSync(
      join(w.work, "issues.yml"),
      `view: ${JSON.stringify([process.execPath, provider, "reply", JSON.stringify({ status: "wip" })])}\n`,
    )
    await w.git(["add", "issues.yml"])
    await w.git(["commit", "--quiet", "-m", "declare the issues interface"])
    await w.git(["push", "--quiet", "origin", "main"])
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "prov", "--issue", "34787-prov", "--json", "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)
    const path = (JSON.parse(opened.stdout()) as { path: string }).path
    const previous = process.env["YRD_DEFAULT_SUBMITTER"]
    process.env["YRD_DEFAULT_SUBMITTER"] = "@seat/closer"
    try {
      const closed = capture(w.work)
      const proofPath = captureRemovalProof(closed)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(existsSync(path)).toBe(false)
      const manifest = JSON.parse(readFileSync(proofPath(), "utf8")) as {
        attribution?: Record<string, string | null>
        repositoryHeads?: { path: string; head: string }[]
      }
      // The actor is the caller, never the owner; no yrd record establishes an owner, so it stays null (unknown).
      expect(manifest.attribution).toMatchObject({
        actor: "@seat/closer",
        owner: null,
        issue: "34787-prov",
        bay: "prov",
        lifetime: "job",
      })
      expect(manifest.repositoryHeads?.map((entry) => entry.path)).toEqual(
        expect.arrayContaining([path, join(path, "vendor/dependency")]),
      )
      // The receipt promises no attribution of its own: the manifest is the record (its path is on stderr).
      expect(JSON.parse(closed.stdout())).toMatchObject({ closed: path })
    } finally {
      if (previous === undefined) delete process.env["YRD_DEFAULT_SUBMITTER"]
      else process.env["YRD_DEFAULT_SUBMITTER"] = previous
    }
  })

  it("keeps judging a component whose store is embedded in the checkout, so its only commit is never freed (34787)", async () => {
    // Peer @dev/5 r2 probe: the root COMMITS the gitlink move to a clean, unpushed component commit whose store is a
    // .git directory inside the checkout. git-super sees no dirt and is never asked; the store goes with the checkout
    // and no retained copy holds it. The owner close must keep the old judgment for it and refuse.
    const w = await world(":")
    await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const as = ["-c", "user.email=env-open@yrd.test", "-c", "user.name=yrd"]
    const { path } = await openEnvironment(w.work, selected)
    const component = join(path, "vendor/dependency")
    const subGit = gitIn(component)
    const store = (await subGit(["rev-parse", "--absolute-git-dir"])).trim()
    rmSync(join(component, ".git"))
    // Copy, not rename: the admin dir and the checkout can sit on different filesystems under the test runner.
    cpSync(store, join(component, ".git"), { recursive: true })
    rmSync(store, { recursive: true, force: true })
    const embeddedConfig = join(component, ".git", "config")
    // An absorbed store may carry core.worktree pointing back at this checkout; an embedded one must not.
    if (readFileSync(embeddedConfig, "utf8").includes("worktree =")) {
      await gitIn(w.work)(["config", "--file", embeddedConfig, "--unset", "core.worktree"])
    }
    writeFileSync(join(component, "EMBEDDED"), "only the embedded store has this\n")
    await subGit(["add", "EMBEDDED"])
    await subGit([...as, "commit", "--quiet", "-m", "embedded local only"])
    const local = (await subGit(["rev-parse", "HEAD"])).trim()
    const envGit = gitIn(path)
    await envGit(["add", "vendor/dependency"])
    await envGit([...as, "commit", "--quiet", "-m", "root moves the gitlink to the embedded commit"])

    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], refused.io), refused.stderr()).not.toBe(
      0,
    )
    expect(refused.stderr()).toContain(
      `submodule HEAD ${local.slice(0, 12)} is not an ancestor of refs/remotes/origin/main`,
    )
    expect(existsSync(path)).toBe(true)
    expect((await subGit(["cat-file", "-t", local])).trim()).toBe("commit")
    expect(refused.stdout()).not.toContain('"closed"')
  })

  it("admits a root verification composition whose parents landed on main, and refuses one with an edit (34744)", async () => {
    const { w, selected, as } = await syncMergeWorld()
    // (d) Root: a detached verification composition of a task tip and main, both since landed on main, closes; the
    // same composition carrying authored content refuses.
    {
      await w.git(["switch", "--quiet", "-c", "task/composition", selected])
      writeFileSync(join(w.work, "task.txt"), "task work\n")
      await w.git(["add", "task.txt"])
      await w.git(["commit", "--quiet", "-m", "task work"])
      const task = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["switch", "--quiet", "main"])
      writeFileSync(join(w.work, "main.txt"), "main work\n")
      await w.git(["add", "main.txt"])
      await w.git(["commit", "--quiet", "-m", "main work"])
      const mainWork = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["merge", "--quiet", "--no-ff", "-m", "land task", task])
      await w.git(["push", "--quiet", "origin", "main"])

      const composed = await openEnvironment(w.work, selected)
      const envGit = gitIn(composed.path)
      await envGit(["checkout", "--quiet", "--detach", mainWork])
      await envGit([...as, "merge", "--quiet", "--no-ff", "-m", "verify task with main", task])
      const composition = (await envGit(["rev-parse", "HEAD"])).trim()
      const closed = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "close", composed.path, "--json"], closed.io),
        closed.stderr(),
      ).toBe(0)
      expect(JSON.parse(closed.stdout())).toMatchObject({
        closed: composed.path,
        discarded: [{ sha: composition, subject: "verify task with main" }],
      })

      const authored = await openEnvironment(w.work, selected)
      const authoredGit = gitIn(authored.path)
      await authoredGit(["checkout", "--quiet", "--detach", mainWork])
      await authoredGit([...as, "merge", "--quiet", "--no-ff", "--no-commit", task])
      writeFileSync(join(authored.path, "authored.txt"), "only this composition holds it\n")
      await authoredGit(["add", "authored.txt"])
      await authoredGit([...as, "commit", "--quiet", "-m", "verify task with main, plus an edit"])
      const refused = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", authored.path, "--json"], refused.io)).toBe(2)
      expect(refused.stderr()).toContain("detached HEAD is ahead of origin/main with content changes")
      expect(refused.stderr()).toContain("retained history does not rebuild it")
      expect(existsSync(authored.path)).toBe(true)
    }
  })

  /**
   * @failure A root merge composed by GitSuper is held forever because plain Git cannot replay its gitlink.
   * @level l2 (real root and component histories, GitSuper composition, production close dry-run)
   * @consumer an author retiring a delivered verification environment
   * @testonly none
   * The plain-root replay case above has no diverged component; it cannot expose this refusal (39943).
   */
  it("admits a retained synthetic gitlink composition but holds extra root content (39943)", async () => {
    const seeded = await world(":")
    await addMaterializedDependency(seeded)
    const rootRemote = (await seeded.git(["remote", "get-url", "origin"])).trim()
    const childRemote = (await gitIn(join(seeded.work, "vendor/dependency"))(["remote", "get-url", "origin"])).trim()
    // GitSuper requires hosted ownership; all transport remains inside the disposable fixture.
    const rootUrl = "https://git-super.test/owned/replay-root.git"
    const childUrl = "https://git-super.test/owned/replay-child.git"
    vi.stubEnv("GIT_CONFIG_COUNT", "3")
    for (const [index, local, hosted] of [
      [1, rootRemote, rootUrl],
      [2, childRemote, childUrl],
    ] as const) {
      vi.stubEnv(`GIT_CONFIG_KEY_${index}`, `url.${local}.insteadOf`)
      vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, hosted)
    }
    const w = { ...seeded, git: gitIn(seeded.work) }
    const as = ["-c", "user.email=env-open@yrd.test", "-c", "user.name=yrd"]
    const component = gitIn(join(w.work, "vendor/dependency"))
    await w.git(["remote", "set-url", "origin", rootUrl])
    await component(["remote", "set-url", "origin", childUrl])
    await w.git(["config", "--file", ".gitmodules", "submodule.vendor/dependency.url", childUrl])
    await w.git(["config", "submodule.vendor/dependency.url", childUrl])
    // Unchanged exclusions carry their pin, not a publication remote, in the frozen plan (real 39943 input).
    await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", childRemote, "vendor/excluded"])
    await w.git(["add", ".gitmodules"])
    await w.git(["commit", "--quiet", "-m", "declare hosted component ownership"])
    await w.git(["push", "--quiet", "origin", "main"])

    await w.git(["switch", "--quiet", "-c", "task/composition"])
    await component(["switch", "--quiet", "-c", "task/composition"])
    writeFileSync(join(w.work, "vendor/dependency/task.txt"), "component task\n")
    await component(["add", "task.txt"])
    await component([...as, "commit", "--quiet", "-m", "component task"])
    await component(["push", "--quiet", "origin", "task/composition"])
    writeFileSync(join(w.work, "task.txt"), "root task\n")
    await w.git(["add", "task.txt", "vendor/dependency"])
    await w.git(["commit", "--quiet", "-m", "root task and component pin"])
    const task = (await w.git(["rev-parse", "HEAD"])).trim()

    await w.git(["switch", "--quiet", "main"])
    await component(["switch", "--quiet", "main"])
    writeFileSync(join(w.work, "vendor/dependency/main.txt"), "component main\n")
    await component(["add", "main.txt"])
    await component([...as, "commit", "--quiet", "-m", "component main"])
    await component(["push", "--quiet", "origin", "main"])
    writeFileSync(join(w.work, "main.txt"), "root main\n")
    await w.git(["add", "main.txt", "vendor/dependency"])
    await w.git(["commit", "--quiet", "-m", "root main and component pin"])
    const main = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["push", "--quiet", "origin", "main"])

    const composed = await openEnvironment(w.work, main)
    const envGit = gitIn(composed.path)
    const envComponent = gitIn(join(composed.path, "vendor/dependency"))
    await envComponent(["fetch", "--quiet", "origin", "task/composition", "main"])
    await envGit(["submodule", "deinit", "--quiet", "--", "vendor/excluded"])
    const merged = await gitSuperExecution({ git: envGit }, composed.path, [
      "merge",
      task,
      "-m",
      "verify composed task",
      "--no-fetch",
      "--unbounded-local-main",
      "--no-retain-pins",
      "--exclude-submodule",
      "vendor/excluded",
    ])
    expect(merged.exitCode, merged.stderr || merged.stdout).toBe(0)
    await envGit(["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--", "vendor/excluded"])
    const composition = (await envGit(["rev-parse", "HEAD"])).trim()
    const tree = (await envGit(["rev-parse", "HEAD^{tree}"])).trim()
    // Land the same inputs under a different root commit, preserving the verification commit off main.
    const landed = (await envGit([...as, "commit-tree", tree, "-p", main, "-p", task], "land composed task\n")).trim()
    await envComponent(["push", "--quiet", "origin", "HEAD:main"])
    await envGit(["push", "--quiet", "origin", `${landed}:main`])
    // Today's component main is not a replay input: only the original frozen main may be composed.
    await component(["fetch", "--quiet", "origin", "main"])
    await component(["merge", "--quiet", "--ff-only", "origin/main"])
    writeFileSync(join(w.work, "vendor/dependency/later.txt"), "landed after verification\n")
    await component(["add", "later.txt"])
    await component([...as, "commit", "--quiet", "-m", "later component main"])
    await component(["push", "--quiet", "origin", "main"])

    const admitted = capture(w.work)
    const admittedExit = await runYrdProcess(
      ["bun", "yrd", "env", "close", composed.path, "--dry-run", "--json"],
      admitted.io,
    )
    expect(existsSync(composed.path)).toBe(true)

    writeFileSync(join(composed.path, "authored.txt"), "only this composition holds it\n")
    await envGit(["add", "authored.txt"])
    // Keep the frozen composition inputs: missing provenance must not make this negative pass.
    await envGit([...as, "commit", "--quiet", "--amend", "--no-edit"])
    const refused = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", composed.path, "--dry-run", "--json"], refused.io)).toBe(
      2,
    )
    expect(refused.stderr()).toContain("retained history does not rebuild it")
    expect(refused.stderr()).toContain("first differing path authored.txt")
    expect(existsSync(composed.path)).toBe(true)
    expect(admittedExit, admitted.stderr()).toBe(0)
    expect(JSON.parse(admitted.stdout())).toMatchObject({ dryRun: true, admitted: true, head: composition })

    // Probe the root proof itself: component close checks must not mask a root comparison that ignores child bytes.
    const message = await envGit(["log", "-1", "--format=%B", composition])
    writeFileSync(join(composed.path, "vendor/dependency/private.txt"), "not part of the verified composition\n")
    await envComponent(["add", "private.txt"])
    await envComponent([...as, "commit", "--quiet", "-m", "extra component content"])
    const changedPin = (await envComponent(["rev-parse", "HEAD"])).trim()
    for (const [label, pin, expected] of [
      ["changed-component", changedPin, "first differing path vendor/dependency/private.txt"],
      ["unreadable-component", "f".repeat(40), "vendor/dependency"],
    ] as const) {
      await envGit(["read-tree", tree])
      await envGit(["update-index", "--cacheinfo", `160000,${pin},vendor/dependency`])
      const alteredTree = (await envGit(["write-tree"])).trim()
      const alteredRoot = (await envGit([...as, "commit-tree", alteredTree, "-p", main, "-p", task], message)).trim()
      await envGit(["update-ref", `refs/heads/${label}`, alteredRoot])
      const result = await reconstructibleFromMain(envGit, alteredRoot, landed)
      expect(result.kind, JSON.stringify(result)).toBe("refused")
      if (result.kind !== "refused") throw new Error(`${label} unexpectedly reconstructed`)
      expect(result.reason).toContain(expected)
    }
  })

  it.each([false, true])("closes a registered clean environment with declared teardown=%s", async (teardown) => {
    const w = await world(":", teardown ? 'printf "%s\\n" "$YRD_CANDIDATE_SHA" > ../closed.txt' : undefined)
    if (teardown) await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    // Close reads the retained commit, never the caller's edited declaration.
    writeFileSync(join(w.work, ".yrd.yml"), "teardown: exit 23\n")
    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)
    expect(JSON.parse(closed.stdout())).toMatchObject({ closed: path })
    expect(closed.stderr()).toContain("owner leases were not checked because no host reader is wired")
    expect(existsSync(path)).toBe(false)
    expect(await w.git(["worktree", "list", "--porcelain", "-z"])).not.toContain(path)
    if (teardown) {
      expect(readFileSync(join(dirname(path), "closed.txt"), "utf8")).toBe(`${selected}\n`)
      expect(closed.stderr()).toContain("retained environment removal proof")
      const proofLine = closed
        .stderr()
        .split("\n")
        .find((line) => line.startsWith("retained environment removal proof "))
      expect(proofLine).toBeTypeOf("string")
      const proof = proofLine!.slice("retained environment removal proof ".length)
      expect(readFileSync(proof, "utf8")).toContain("vendor/dependency/config")
      // #33010: the close names how many stores the retention root now holds, never the expired count (too slow).
      expect(closed.stderr()).toMatch(
        /\n1 retained store\(s\) under .*retained-modules; yrd env retained counts the expired ones\n/,
      )
    }
  })

  /**
   * @failure `yrd env close` read the retained environment's own `.yrd.yml` through the strict
   *          parser, so an environment opened through a newer Yrd — the documented cure for
   *          `env open` — refused to close from a week-old slot with only `unknown key ...`,
   *          the same old-reader gap 27187 closed for `submit`.
   * @level   l2 (real bare remote, the declaration at the retained commit, real worktree)
   * @consumer every seat closing an environment whose declaration its checkout postdates
   * @testonly none
   */
  it("closes an environment whose declaration carries a top-level key this Yrd does not know, warning once", async () => {
    const w = await world(":")
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    // Close reads the retained commit, so the newer key is committed in the environment itself.
    const declared = join(path, ".yrd.yml")
    writeFileSync(declared, `${readFileSync(declared, "utf8")}futurekey: from a newer queue\n`)
    await gitIn(path)(["add", ".yrd.yml"])
    await gitIn(path)([
      "-c",
      "user.email=env-open@yrd.test",
      "-c",
      "user.name=yrd",
      "commit",
      "--quiet",
      "-m",
      "declare a key this Yrd does not know",
    ])
    await gitIn(path)(["push", "--quiet", "origin", "HEAD:main"])
    const closed = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], closed.io), closed.stderr()).toBe(0)

    expect(closed.stderr()).toContain("futurekey:")
    expect(closed.stderr()).toMatch(/this environment's Yrd does not know/iu)
    expect(closed.stderr().match(/futurekey:/gu)).toHaveLength(1)
    expect(existsSync(path)).toBe(false)
  })

  it.each(["unknown", "outside", "symlink-outside", "dirty-tracked", "dirty-untracked", "locked"])(
    "refuses %s before running teardown or removing data",
    async (kind) => {
      const w = await world(":", "printf touched > ../teardown-ran.txt")
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const { path } = await openEnvironment(w.work, selected)
      let target = path
      if (kind === "unknown") {
        target = join(dirname(path), "unregistered")
        mkdirSync(target)
      } else if (kind === "outside" || kind === "symlink-outside") {
        const outside = join(w.work, "outside")
        await w.git(["worktree", "add", "--quiet", "--detach", outside, selected])
        target = outside
        if (kind === "symlink-outside") {
          target = join(dirname(path), "escape")
          symlinkSync(outside, target)
        }
      } else if (kind === "dirty-tracked") writeFileSync(join(path, ".yrd.yml"), "local edits\n")
      else if (kind === "dirty-untracked") writeFileSync(join(path, "user-work.txt"), "uncommitted work\n")
      else await w.git(["worktree", "lock", "--reason", "active owner", path])

      const before = await w.git(["worktree", "list", "--porcelain", "-z"])
      const closed = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", target, "--json"], closed.io)).toBe(2)
      expect(closed.stdout()).toBe("")
      expect(closed.stderr()).toContain(
        kind.startsWith("dirty")
          ? "dirty"
          : kind === "locked"
            ? "locked"
            : kind === "unknown"
              ? "not registered"
              : "outside",
      )
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).toBe(before)
      expect(existsSync(target)).toBe(true)
      expect(existsSync(join(dirname(path), "teardown-ran.txt"))).toBe(false)
      expect(existsSync(join(w.work, "teardown-ran.txt"))).toBe(false)
    },
  )

  it.each(["fail", "dirty"])("preserves the worktree when teardown ends %s", async (kind) => {
    const w = await world(
      ":",
      kind === "fail" ? "printf 'teardown exploded\\n' >&2; exit 23" : "printf changed > teardown-left.txt",
    )
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path } = await openEnvironment(w.work, selected)
    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path], closed.io)).toBe(2)
    expect(closed.stdout()).toBe("")
    expect(closed.stderr()).toContain(kind === "fail" ? "teardown exploded" : "dirty")
    expect(existsSync(path)).toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain", "-z"])).toContain(path)
    if (kind === "dirty") expect(readFileSync(join(path, "teardown-left.txt"), "utf8")).toBe("changed")
  })

  /**
   * @failure Automatic close can discard GitSuper's borrowed KEEP result or fail to forward its no-rehome policy.
   * @level l2
   * @consumer Yrd automatic cleanup and manual environment close
   */
  it.each([{ noRehome: false }, { noRehome: true }])(
    "closes or keeps a lender environment with live borrowers (noRehome=$noRehome)",
    async ({ noRehome }) => {
      const w = await world(":")
      await addMaterializedDependency(w)
      const selected = (await w.git(["rev-parse", "HEAD"])).trim()
      const { path: lender } = await openEnvironment(w.work, selected)

      const openBorrower = capture(lender)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", selected, "--bay", "borrower", "--json", "--expires", "1d"],
          openBorrower.io,
        ),
        openBorrower.stderr(),
      ).toBe(0)
      const { path: borrower } = JSON.parse(openBorrower.stdout()) as { path: string }

      const lenderGitDir = (
        await command(join(lender, "vendor/dependency"), ["git", "rev-parse", "--absolute-git-dir"])
      ).stdout.trim()
      const borrowerGitDir = (
        await command(join(borrower, "vendor/dependency"), ["git", "rev-parse", "--absolute-git-dir"])
      ).stdout.trim()
      const altFile = join(borrowerGitDir, "objects", "info", "alternates")
      const existingAlt = existsSync(altFile) ? readFileSync(altFile, "utf8") : ""
      const loan = `${join(lenderGitDir, "objects")}\n${existingAlt}`
      writeFileSync(altFile, loan)

      const closed = capture(w.work)
      if (noRehome) {
        const options = { json: true, noRehome }
        expect(await closeEnvironment(lender, options, closed.io), closed.stderr()).toBe(0)
        expect(JSON.parse(closed.stdout())).toMatchObject({ kept: lender, reason: "borrowed", borrowers: [borrower] })
        expect(existsSync(lender)).toBe(true)
        expect(readFileSync(altFile, "utf8")).toBe(loan)
        expect(await w.git(["worktree", "list", "--porcelain"])).toContain(lender)
        return
      }
      expect(await runYrdProcess(["bun", "yrd", "env", "close", lender, "--json"], closed.io), closed.stderr()).toBe(0)
      expect(JSON.parse(closed.stdout())).toMatchObject({ closed: lender })
      expect(existsSync(lender)).toBe(false)

      const fsckSub = await command(join(borrower, "vendor/dependency"), ["git", "fsck", "--full"])
      expect(fsckSub.exit).toBe(0)
      expect(fsckSub.stderr).toBe("")

      const closeBorrower = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", borrower, "--json"], closeBorrower.io)).toBe(0)
    },
  )

  it("closes a packed lender environment with a unique commit and leaves the borrower clean (25908 cure)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const selected = (await w.git(["rev-parse", "HEAD"])).trim()
    const { path: lender } = await openEnvironment(w.work, selected)

    const openBorrower = capture(lender)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", selected, "--bay", "borrower", "--json", "--expires", "1d"],
        openBorrower.io,
      ),
      openBorrower.stderr(),
    ).toBe(0)
    const { path: borrower } = JSON.parse(openBorrower.stdout()) as { path: string }

    const lenderSub = join(lender, "vendor/dependency")
    const borrowerSub = join(borrower, "vendor/dependency")

    await command(lenderSub, ["git", "commit", "--allow-empty", "-m", "lender unique"])
    const uniqueSha = (await command(lenderSub, ["git", "rev-parse", "HEAD"])).stdout.trim()

    await command(lenderSub, ["git", "repack", "-a", "-d"])

    await command(lender, ["git", "add", "vendor/dependency"])
    await command(lender, ["git", "commit", "-m", "update dependency pin"])
    await command(lender, ["git", "push", "--quiet", "origin", "HEAD:main"])

    const lenderGitDir = (
      await command(lenderSub, ["git", "rev-parse", "--path-format=absolute", "--git-dir"])
    ).stdout.trim()
    const borrowerGitDir = (
      await command(borrowerSub, ["git", "rev-parse", "--path-format=absolute", "--git-dir"])
    ).stdout.trim()
    const altFile = join(borrowerGitDir, "objects", "info", "alternates")
    const existingAlt = existsSync(altFile) ? readFileSync(altFile, "utf8") : ""
    writeFileSync(altFile, `${join(lenderGitDir, "objects")}\n${existingAlt}`)

    const updateRefRes = await command(borrowerSub, ["git", "update-ref", "refs/heads/main", uniqueSha])
    expect(updateRefRes.exit).toBe(0)
    await command(borrowerSub, ["git", "symbolic-ref", "HEAD", "refs/heads/main"])

    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", lender, "--json"], closed.io), closed.stderr()).toBe(0)
    expect(JSON.parse(closed.stdout())).toMatchObject({ closed: lender })
    expect(existsSync(lender)).toBe(false)

    const fsckSub = await command(borrowerSub, ["git", "fsck", "--full"])
    expect(fsckSub.exit).toBe(0)
    expect(fsckSub.stderr).toBe("")

    const catSub = await command(borrowerSub, ["git", "cat-file", "-t", uniqueSha])
    expect(catSub.exit).toBe(0)
    expect(catSub.stdout.trim()).toBe("commit")

    await command(borrower, ["git", "add", "vendor/dependency"])
    await command(borrower, ["git", "commit", "-m", "update dependency pin in borrower"])
    await command(borrower, ["git", "push", "--quiet", "-f", "origin", "HEAD:main"])

    const closeBorrower = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", borrower, "--json"], closeBorrower.io),
      closeBorrower.stderr(),
    ).toBe(0)
  })

  /**
   * @failure 34404: `env close <bay name>` echoed the cwd-resolved path instead of the operand the caller
   *          typed, so 2026-11-14's `env close 34056-peer` reported /hh/dev/34056-peer — a directory nobody
   *          chose, in the shared projection — while the same operand spelled as a path closed at once.
   * @level   l1 (operand→path resolution at the existing close admission; no new resolver)
   * @consumer every seat that closes an environment by the bay name `yrd env open --bay` accepted
   */
  it("names the operand as typed, its resolution only when they differ, and the accepted form", async () => {
    const w = await world(":")
    const output = capture(w.work)
    await expect(closeEnvironment("34404-not-a-bay", { json: true }, output.io)).rejects.toThrow(
      `environment 34404-not-a-bay (resolved ${join(w.work, "34404-not-a-bay")}) is not registered at an existing path; env close takes the environment path, as \`yrd env open\` prints it — inspect git worktree list before retrying`,
    )
  })

  /**
   * @failure #43135: the 2026-12-09 13:04 PST host-store-cleanup run exited 1 because `env close` refused
   *          fixer-ar-g4 and fixer-hua, environments already gone from disk and from git's worktree list. The
   *          close's whole goal was already true, so the refusal failed the run for nothing.
   * @level   l1 (operand resolution at the existing close admission, real git worktree list)
   * @consumer host-store-cleanup's env-close arm, and any seat closing an environment a peer already removed
   */
  it("reports an environment already gone and unregistered as closed, and still refuses one git still registers", async () => {
    const w = await world(":")
    const { path: gone } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    await w.git(["worktree", "remove", "--force", gone])
    expect(existsSync(gone)).toBe(false)
    const closed = capture(w.work)
    expect(await closeEnvironment(gone, { json: true }, closed.io), closed.stderr()).toBe(0)
    expect(JSON.parse(closed.stdout())).toEqual({ closed: gone, already: "gone" })
    const said = capture(w.work)
    expect(await closeEnvironment(gone, {}, said.io), said.stderr()).toBe(0)
    expect(said.stdout()).toBe(`environment ${gone} is already gone and unregistered; nothing to close\n`)
    // @cto 22e97a82: only a direct child of a root was ever an environment; a deeper gone path keeps the refusal.
    const deeper = join(gone, "vendor")
    await expect(closeEnvironment(deeper, { json: true }, capture(w.work).io)).rejects.toThrow(
      `environment ${deeper} is not registered at an existing path`,
    )

    const { path: registered } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    // The fixture keeps environments under its own state dir, not under TMPDIR: name that root explicitly (#43594).
    removely.safeRemoveSync(registered, { within: dirname(registered), allowedRoots: [dirname(registered)] })
    expect(existsSync(registered)).toBe(false)
    const refused = capture(w.work)
    await expect(closeEnvironment(registered, { json: true }, refused.io)).rejects.toThrow(
      `environment ${registered} is gone from disk but git still registers it; run git worktree prune, then retry`,
    )
  })

  /**
   * @failure 22894: a caller whose own same-UID CWD census cannot read every pid
   *          may neither certify the close nor state an intent: it refuses, and
   *          the environment waits for a human. A real close may file intent,
   *          but its consumer must still certify its own census.
   * @level   l1 (injected incomplete census at the existing process-census boundary)
   * @consumer every seat whose sandbox scopes ptrace over other same-UID pids
   */
  it.runIf(process.platform === "linux")(
    "preview refuses an incomplete census without filing a close request",
    async () => {
      const w = await world(":")
      const state = join(dirname(w.work), "preview-state")
      await w.git(["config", "yrd.workdir", state])
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      const registration = await w.git(["worktree", "list", "--porcelain", "-z"])
      processCensus.mockResolvedValue(await incompleteCensus())
      const output = capture(w.work)
      await expect(closeEnvironment(path, { json: true, dryRun: true }, output.io)).rejects.toThrow(
        "a real close would file a queue close request instead",
      )
      expect(existsSync(closeRequestFile(state, path))).toBe(false)
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).toBe(registration)
      expect(existsSync(path)).toBe(true)
      // 34777 (@cto 34777-preview-journal-go.md): the preview still runs the read-only checks after naming the census
      // limit, and says which passed, but never reads as admitted.
      expect(output.stderr()).toContain("not certified: ")
      expect(output.stderr()).toContain("census read by pid ")
      const preview = JSON.parse(output.stdout()) as Record<string, unknown>
      expect(preview).toMatchObject({ dryRun: true, path, admitted: false })
      expect(preview["checked"]).toContain("clean")
      expect(preview["checked"]).not.toContain("census")
      expect(preview["notChecked"]).toContain("census")
      // No live-use reader is wired here, so live-use was not checked and must not be listed as passed (34777 nit 2).
      expect(preview["checked"]).not.toContain("live-use")
      expect(preview["notChecked"]).toContain("live-use")
      expect(preview["notCertified"]).toMatchObject({
        reason: expect.any(String),
        reader: expect.stringContaining("census read by pid "),
      })
      expect(output.stdout()).not.toContain("would be admitted")
    },
  )

  /**
   * @failure 34777: a seat whose census is incomplete got only "uncertified" from `env close --preserve --dry-run`, so
   *          each later refusal (detached root, issue binding, off-target pin) cost one real queue round and a re-file
   *          (four rounds on 2026-11-18). The preview now names the census limit and then the first later refusal.
   * @level   l2 (injected incomplete census, real worktree, stub worktree CLI preserve --check)
   * @consumer every seat whose sandbox cannot read every same-UID pid and previews a --preserve close
   */
  it.runIf(process.platform === "linux")(
    "an incomplete-census preview keeps the census limit and reports the preserve refusal behind it, writing nothing (34777)",
    async () => {
      const w = await world(":")
      const state = join(dirname(w.work), "preview-state")
      await w.git(["config", "yrd.workdir", state])
      const log = join(w.work, "preserve-calls.log")
      installStubWorktreePreserve(w.work, { check: "refuse", log })
      writeFileSync(log, "")
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      writeFileSync(join(path, "unsaved.txt"), "uncommitted on a detached HEAD\n")
      const registration = await w.git(["worktree", "list", "--porcelain", "-z"])
      const refsBefore = await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])
      processCensus.mockResolvedValue(await incompleteCensus())
      const refused = capture(w.work)
      const args = ["bun", "yrd", "env", "close", path, "--preserve", "--dry-run", "--json"]
      expect(await runYrdProcess(args, refused.io), refused.stderr()).toBe(2)
      const stderr = refused.stderr()
      expect(stderr).toContain("not certified: ")
      expect(stderr).toContain("a real preserve refuses now: [worktree] preserve --check: a real preserve of")
      expect(stderr.indexOf("not certified: ")).toBeLessThan(stderr.indexOf("a real preserve refuses now"))
      expect(refused.stdout()).toBe("")
      expect(readFileSync(log, "utf8")).toBe("check\n")
      expect(existsSync(closeRequestFile(state, path))).toBe(false)
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).toBe(registration)
      expect(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refsBefore)
      expect(existsSync(join(path, "unsaved.txt"))).toBe(true)
    },
  )

  /**
   * @failure 34777: with an incomplete census, a preview whose other checks all pass must still read as not admitted
   *          and exit nonzero, and its preserve check must stay a check: no preserve, no teardown, no request.
   * @level   l2 (injected incomplete census, real worktree, stub worktree CLI preserve --check that passes)
   * @consumer every seat whose sandbox cannot read every same-UID pid and previews a --preserve close
   */
  it.runIf(process.platform === "linux")(
    "an incomplete-census preview whose other checks pass stays not admitted and nonzero, writing nothing (34777)",
    async () => {
      const w = await world(":", "printf touched > ../preview-teardown-ran.txt")
      const state = join(dirname(w.work), "preview-state")
      await w.git(["config", "yrd.workdir", state])
      const log = join(w.work, "preserve-calls.log")
      installStubWorktreePreserve(w.work, { check: "pass", log })
      writeFileSync(log, "")
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      writeFileSync(join(path, "root-dirt.txt"), "keep these bytes\n")
      const registration = await w.git(["worktree", "list", "--porcelain", "-z"])
      const refsBefore = await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])
      processCensus.mockResolvedValue(await incompleteCensus())
      for (const json of [true, false]) {
        writeFileSync(log, "")
        const run = capture(w.work)
        const args = ["bun", "yrd", "env", "close", path, "--preserve", "--dry-run", ...(json ? ["--json"] : [])]
        expect(await runYrdProcess(args, run.io), run.stderr()).not.toBe(0)
        expect(run.stderr()).toContain("not certified: ")
        if (json) {
          const preview = JSON.parse(run.stdout()) as Record<string, unknown>
          expect(preview).toMatchObject({ admitted: false, preserve: { requested: true, dirty: ["?? root-dirt.txt"] } })
          expect(preview["checked"]).toContain("preserve")
          expect(preview["checked"]).not.toContain("census")
        } else {
          expect(run.stdout()).toContain("is not certified")
          expect(run.stdout()).not.toContain("would be admitted")
        }
        expect(readFileSync(log, "utf8")).toBe("check\n")
      }
      expect(existsSync(join(dirname(path), "preview-teardown-ran.txt"))).toBe(false)
      expect(existsSync(closeRequestFile(state, path))).toBe(false)
      expect(await w.git(["worktree", "list", "--porcelain", "-z"])).toBe(registration)
      expect(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refsBefore)
      expect(readFileSync(join(path, "root-dirt.txt"), "utf8")).toBe("keep these bytes\n")
    },
  )

  it.runIf(process.platform === "linux").each(["default", "automatic"] as const)(
    "accepts — exit 0, queued not closed — the close for a capable context when this caller's census is incomplete (22894 T1, 31807, %s intent)",
    async (intent) => {
      const w = await world(":")
      const state = join(dirname(w.work), "state")
      await w.git(["config", "yrd.workdir", state])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      const { path } = await openEnvironment(w.work, head)
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const file = closeRequestFile(workdir, path)
      const requester = intent === "automatic" ? "@dev/automatic" : requesterOf(process.env)
      if (intent === "automatic") {
        // The product's automatic close has conditions the public default cannot declare (31345).
        writeCloseRequest(workdir, {
          intent: "close",
          name: basename(path),
          path,
          requester,
          uid: process.getuid!(),
          at: "2026-10-28T06:07:53.790Z",
          predicate: "direct-admission",
          options: { noRehome: true },
          head,
          ending: { remote: "origin", queue: "main", branch: "task/automatic-close", event: "recorded-ending" },
        })
      }
      const original = readCloseRequest(file)
      const originalBytes = original === undefined ? undefined : readFileSync(file, "utf8")
      const originalMtime = original === undefined ? undefined : statSync(file).mtimeMs
      processCensus.mockResolvedValue(await incompleteCensus())
      const run = capture(w.work)
      // 31807 (@cto a12b2c1a): a durable request is a SUCCESS. Exit 0 says "accepted"; the receipt
      // says the environment is still there, so nobody can read this as a completed close.
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], run.io), run.stderr()).toBe(0)
      const receipt = JSON.parse(run.stdout()) as Record<string, unknown>
      expect(receipt, run.stderr()).toMatchObject({
        queued: true,
        closed: false,
        path,
        reason: "incomplete-census",
        request: file,
        unreadable: 1,
        // @33599 step 3 (a): the admission's own walk is timed, so the receipt says what this one
        // close request's census cost rather than leaving it inside the command's total time.
        census: {
          mechanism: "proc",
          complete: false,
          rows: 0,
          unreadable: 1,
          uncleared: 1,
          elapsed_ms: expect.any(Number),
        },
      })
      expect(run.stderr()).toContain("queued, not closed")
      expect(run.stderr()).toContain("1 same-UID pid(s) were unreadable here")
      expect(run.stderr()).toContain("cannot certify the close")
      expect(run.stderr()).toContain("queued request")
      expect(run.stderr()).toMatch(/queue may also have unreadable pids/i)
      expect(run.stderr()).toMatch(/request standing.*environment preserved/i)
      expect(run.stderr()).toContain(`unlinks ${file} when consumed`)
      expect(run.stderr()).toContain(join(workdir, "logs", "post-merge"))
      expect(readCloseRequest(file)).toMatchObject({
        name: basename(path),
        path,
        requester,
        intent: "close",
        predicate: "direct-admission",
        options: intent === "automatic" ? { noRehome: true } : {},
        head,
      })
      if (original !== undefined) {
        expect(receipt).toMatchObject({
          alreadyQueued: true,
          standing: {
            requester: original.requester,
            at: original.at,
            options: original.intent === "close" ? original.options : undefined,
            ending: original.intent === "close" ? original.ending : undefined,
          },
        })
        expect(readCloseRequest(file)).toEqual(original)
        expect(readFileSync(file, "utf8")).toBe(originalBytes)
        expect(statSync(file).mtimeMs).toBe(originalMtime)
        expect(run.stderr()).toContain("default close asked for rehome")
        expect(run.stderr()).toContain("without rehome")
        expect(run.stderr()).toContain(original.requester)
        expect(run.stderr()).toContain(original.at)
        expect(run.stderr()).toContain("recorded-ending")
        expect(run.stderr()).toContain("stands unchanged")
      } else {
        expect(receipt).not.toHaveProperty("standing")
      }
      // The request is intent, never a removal: the environment is untouched.
      expect(existsSync(path)).toBe(true)
      expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
      // Re-filing the same intent is idempotent (create-or-match), and the first
      // requester and time survive.
      const standing = readCloseRequest(file)
      if (standing?.intent !== "close") throw new Error("expected the filed close intent")
      const again = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], again.io), again.stderr()).toBe(0)
      expect(JSON.parse(again.stdout())).toMatchObject({
        queued: true,
        closed: false,
        path,
        alreadyQueued: true,
        standing: {
          requester: standing.requester,
          at: standing.at,
          options: standing.options,
          ...(standing.ending === undefined ? {} : { ending: standing.ending }),
        },
      })
      expect(readCloseRequest(file)).toEqual(standing)
      // 34317: the standing request's optional ending must be named, never rendered as the word
      // "undefined" — the ordinary idempotent re-file of a default close records no ending at all.
      expect(again.stderr()).not.toContain("undefined")
      if (intent === "default") expect(again.stderr()).toContain("ending (none)")
      else expect(again.stderr()).toContain("recorded-ending")
      const human = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path], human.io), human.stderr()).toBe(0)
      expect(human.stdout()).toContain("queued, not closed")
      expect(human.stdout()).toContain("1 same-UID pid(s) unreadable here")
      expect(human.stdout()).toMatch(/queue may also have unreadable pids/i)
      expect(human.stdout()).toMatch(/request standing.*environment preserved/i)
      expect(human.stdout()).toContain(`unlink ${file} when consumed`)
      expect(human.stdout()).toContain(join(workdir, "logs", "post-merge"))
      // A request for the same path with DIFFERENT options is a conflict, named
      // with the standing requester, never overwritten.
      const conflict = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "close", path, "--json", "--retain", join(state, "elsewhere")],
          conflict.io,
        ),
        conflict.stderr(),
      ).toBe(2)
      expect(conflict.stderr()).toContain("already stands")
      expect(conflict.stderr()).toContain(requester)
      // 34317, second site: the conflicting-ending refusal renders both optional endings, so a
      // conflict between two default closes used to say "ending undefined" twice.
      expect(conflict.stderr()).not.toContain("undefined")
      if (intent === "default") expect(conflict.stderr()).toContain("ending (none)")
      expect(readCloseRequest(file)).toEqual(standing)
      if (intent === "default") {
        // An explicit internal option remains a declaration, unlike the public default.
        expect(() => writeCloseRequest(workdir, { ...standing, options: { noRehome: true } })).toThrow(
          CloseRequestAlreadyStandsError,
        )
        expect(readCloseRequest(file)).toEqual(standing)
      }
    },
  )

  /**
   * @failure 22894: the readable-holder refusal (28120) must stay a refusal. It
   *          must never become a queued delegation, which would put a close the
   *          caller can already judge in front of the queue.
   * @level   l1 (injected complete census carrying one readable holder)
   * @consumer the caller whose environment genuinely has a process inside it
   */
  it.runIf(process.platform === "linux")(
    "a readable holder still refuses the direct close and files no request (28120, 22894 T4)",
    async () => {
      const w = await world(":")
      const state = join(dirname(w.work), "state")
      await w.git(["config", "yrd.workdir", state])
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      const workdir = await workdirOf(w.git, { cwd: w.work })
      processCensus.mockResolvedValue(await holderCensus(4242, path))
      const run = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], run.io), run.stderr()).toBe(2)
      expect(run.stderr()).toContain("process 4242 has CWD")
      expect(run.stderr()).toContain("was preserved")
      expect(existsSync(path)).toBe(true)
      expect(listCloseRequests(workdir)).toEqual([])
    },
  )

  /**
   * @failure 22894: a request this caller cannot write must be a loud refusal
   *          naming the file and the cure, never a silent `queued` for a close
   *          that will never happen.
   * @level   l1 (an unwritable request directory)
   * @consumer a sandboxed seat with no write to the queue workdir
   */
  it.runIf(process.platform === "linux")(
    "refuses loudly, and writes nothing, when the request cannot be written (22894 T5)",
    async () => {
      const w = await world(":")
      const state = join(dirname(w.work), "state")
      await w.git(["config", "yrd.workdir", state])
      const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
      const workdir = await workdirOf(w.git, { cwd: w.work })
      const directory = closeRequestsDirectory(workdir)
      mkdirSync(directory, { recursive: true })
      chmodSync(directory, 0o500)
      processCensus.mockResolvedValue(await incompleteCensus())
      try {
        const run = capture(w.work)
        expect(await runYrdProcess(["bun", "yrd", "env", "close", path, "--json"], run.io), run.stderr()).toBe(2)
        expect(run.stderr()).toContain("could not be written")
        // 34329: even the unwritable-request remedy must qualify queue coverage.
        expect(run.stderr()).toMatch(/queue may also have unreadable pids/i)
        expect(run.stderr()).toContain(directory)
        expect(run.stderr()).toContain("read every same-UID pid")
        expect(existsSync(path)).toBe(true)
        expect(listCloseRequests(workdir)).toEqual([])
      } finally {
        chmodSync(directory, 0o700)
      }
    },
  )

  /**
   * @failure 22894: the delegation split must not disturb the identity-clearing
   *          exemption the shared admission already owns (removely's
   *          `clearedByIdentity`) — a cleared denial is evidence, not a gap.
   * @level   l1 (injected denied census at the existing process-census boundary)
   * @consumer the shared admission policy, both callers
   */
  it.runIf(process.platform === "linux")("clears identity-denied pids and still admits (28120, 22894 T6)", async () => {
    const w = await world(":")
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const observed = await removely.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
    const io = capture(w.work)
    const admission = await admitEnvironmentClose(path, io.io, async () => ({
      rows: [],
      coverage: {
        ...observed.coverage,
        complete: false,
        unreadable: [unreadableDenial(["/usr/lib/systemd/systemd", "--user"])],
      },
    }))
    expect(admission).toEqual({ kind: "admitted" })
  })
})

/**
 * @failure 37775: a component left materialized with files and no commit by an interrupted open reads as ordinary
 *          dirt, so `yrd env close` tells the owner to "preserve or commit" work no ref can hold and never names
 *          the one command that restores the pin.
 * @level   l2 (real environment, real materialized component)
 * @consumer an author closing an environment an interrupted open left behind
 */
it("names a component that holds no commit instead of asking for a preserve (37775)", async () => {
  const w = await world(":")
  await addMaterializedDependency(w)
  const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
  const component = join(path, "vendor/dependency")
  const pin = (await w.git(["rev-parse", "HEAD:vendor/dependency"])).trim()
  await gitIn(component)(["symbolic-ref", "HEAD", "refs/heads/never-created"])
  await expect(gitIn(component)(["rev-parse", "HEAD"])).rejects.toThrow()

  const run = capture(w.work)
  const failure = await closeEnvironment(path, { json: true }, run.io).then(
    () => "closed",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )
  expect(failure).toContain("holds no commit")
  expect(failure).toContain(`checkout -f --detach ${pin}`)
  expect(failure).toContain("overwrites the component's working files")
  expect(failure).toContain("rewrites tracked paths")
  expect(failure).toContain(`reset ${pin}`)
  expect(failure).toContain("checkout-index -a")
  expect(failure.indexOf("checkout-index -a")).toBeLessThan(failure.indexOf("checkout -f --detach"))
  expect(failure).toContain("an interrupted open left files and no HEAD")
  expect(failure).not.toContain("preserve or commit these changes")
})

// #41781 (@cto e2295af1): one budget for the whole retained command. The batch's deadline is what the rank walk left of
// it, so a slow ranking shrinks the batch instead of the command running for two budgets.
it("a slow rank walk shrinks the retained batch's deadline: the command has one budget", () => {
  const started = Date.parse("2026-12-07T19:00:00Z")
  const deadlineAt = retainedDeadlineAt(started)
  // #43136 (@cto 60c45100): 7,200 s until the rank-walk issue (#43145) cuts rank time.
  expect(deadlineAt - started).toBe(7_200_000)
  // Fresh: the whole budget less the 120 s rank headroom.
  expect(retainedBudgetSeconds(deadlineAt, started)).toBe(7_080)
  // The rank walk took 1,000 s, so the batch launched after it gets 1,000 s less.
  expect(retainedBudgetSeconds(deadlineAt, started + 1_000_000)).toBe(6_080)
  // A walk that spent it all leaves the batch a token second, which GitSuper reports as kept unknown, never unbounded.
  expect(retainedBudgetSeconds(deadlineAt, started + 7_200_000)).toBe(1)
})

/**
 * @failure #39966 (@cto b9bc1ccd, 5330f3e3, 1f329d70): `env close` retired the environment's lender custody refs right
 *          after a removal that RETAINED a component store borrowing from that lender through its alternates, so a
 *          lender gc could prune objects the retained store still needed (the live terminfo.dev entry survived on a
 *          manual pin). Moving them only AFTER the removal left a window in which any sweep could still retire them,
 *          and a refused move left them to this close's own sweep.
 * @level   l2 (real env open/close, real GitSuper retention, real retire-batch)
 * @consumer every retained entry whose store borrows a durable lender, and the nightly retained drain
 */
describe("a close moves lender custody into refs/yrd/retained-custody/<admin>/<openedAt>/ before removal (#39966)", () => {
  const refsUnder = async (w: World, gitDir: string, prefix: string): Promise<string[]> =>
    (await w.git(["--git-dir", gitDir, "for-each-ref", "--format=%(refname) %(objectname)", prefix]))
      .trim()
      .split("\n")
      .filter((line) => line !== "")
  const commonOf = async (w: World): Promise<string> =>
    (await w.git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
  const ownerOf = async (w: World): Promise<string> => custodyOwner(await commonOf(w))
  const gitAt: GitAt = (cwd) => (args) => gitIn(cwd)(args)

  /**
   * The environment's custody key, read while it exists and spelled out from the ruling rather than computed by the
   * code under test: its admin dir name and its opening instant, each percent-encoded to one ref segment.
   */
  async function keyOf(path: string): Promise<string> {
    const admin = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    const opening = readEnvOpenRecord(admin)
    if (opening.status !== "recorded") throw new Error(`${path} has no opening record: ${JSON.stringify(opening)}`)
    return `${encodeURIComponent(basename(admin))}/${encodeURIComponent(opening.record.at)}`
  }

  /**
   * Make the opening two hours old, refs and record alike, so a sweep treats its group as residue once no registered
   * worktree names it (a fresh group sits inside the sweep's 10-minute grace window and is never retired).
   */
  async function ageOpening(w: World, path: string): Promise<void> {
    const admin = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    const opening = readEnvOpenRecord(admin)
    if (opening.status !== "recorded") throw new Error(`${path} has no opening record`)
    const older = new Date(Date.parse(opening.record.at) - 2 * 60 * 60 * 1000).toISOString()
    const owner = await ownerOf(w)
    const bay = opening.record.bay ?? basename(path)
    const { stores } = await custodyStoreUniverse({ gitAt, root: w.work })
    const group = await findEnvCustodyGroup({ gitAt, stores, owner, bay, at: opening.record.at })
    expect(group.refs.length, "the open minted a group to age").toBeGreaterThan(0)
    for (const entry of group.refs) {
      await w.git(["--git-dir", entry.gitDir, "update-ref", envCustodyRef(owner, bay, older, entry.sha), entry.sha])
      await w.git(["--git-dir", entry.gitDir, "update-ref", "-d", entry.ref, entry.sha])
    }
    writeEnvOpenRecord(admin, { ...opening.record, at: older })
  }

  /** An attached environment with unpublished work over a materialized component that borrows from its lender. */
  async function openBorrowing(bay: string, aged = false) {
    const w = await world(":")
    await addMaterializedDependency(w)
    const { path } = await openUnpublishedEnvironment(w.work, bay)
    if (aged) await ageOpening(w, path)
    const lender = join(w.work, ".git", "modules", "vendor", "dependency")
    const opened = await refsUnder(w, lender, "refs/yrd/env/")
    expect(opened, "the open minted the component's custody ref in the lender").toHaveLength(1)
    expect(await refsUnder(w, join(w.work, ".git"), "refs/yrd/env/"), "and the root HEAD's in the root").toHaveLength(1)
    const sha = (opened[0] as string).split(" ")[1] as string
    const key = await keyOf(path)
    const held = `refs/yrd/retained-custody/${key}/${await ownerOf(w)}/${sha} ${sha}`
    const retain = retainedRoot(dirname(w.work))
    return { w, path, lender, sha, key, held, opened: opened[0] as string, retain }
  }

  async function closedBorrowingEntry(bay: string) {
    const opened = await openBorrowing(bay)
    const run = capture(opened.w.work)
    let manifest: string | undefined
    expect(
      await closeEnvironment(
        opened.path,
        { json: true, retain: opened.retain },
        run.io,
        undefined,
        "delegate",
        undefined,
        (proof) => {
          manifest = retainedManifestIn(proof)
        },
      ),
      run.stderr(),
    ).toBe(0)
    if (manifest === undefined) throw new Error(`close retained no entry:\n${run.stderr()}`)
    const retained = (JSON.parse(readFileSync(manifest, "utf8")) as { retained: string }).retained
    // The precondition this issue is about: the retained component store borrows from the lender.
    expect(readFileSync(join(retained, "vendor/dependency/objects/info/alternates"), "utf8").trim()).toBe(
      realpathSync(join(opened.lender, "objects")),
    )
    return { ...opened, manifest, entry: dirname(manifest), run }
  }

  // Requirement 1: the move happens BEFORE removal, keyed by admin dir and openedAt, and what the copy borrows stays.
  it("close moves the lender refs a retained store borrows into <admin>/<openedAt>/ before removal", async () => {
    const { w, lender, held, manifest, run } = await closedBorrowingEntry("custody-kept")
    expect(await refsUnder(w, lender, "refs/yrd/retained-custody/")).toEqual([held])
    expect(await refsUnder(w, lender, "refs/yrd/env/")).toEqual([])
    // The root HEAD ref backs nothing the retained store borrows, so it retires as before and moves nowhere.
    expect(await refsUnder(w, join(w.work, ".git"), "refs/yrd/")).toEqual([])
    // The ref name is the only record: the manifest carries no custody list.
    expect(readFileSync(manifest, "utf8")).not.toContain("custodyRefs")
    const stderr = run.stderr()
    const moved = stderr.indexOf(`lender custody held as ${held.split(" ")[0]} in `)
    expect(moved, stderr).toBeGreaterThanOrEqual(0)
    expect(moved, "the move is said before the removal proof").toBeLessThan(
      stderr.indexOf("retained environment removal proof"),
    )
    expect(stderr).toContain(`custody ref ${held.split(" ")[0]} in ${lender} stays: the retained copy borrows from it`)
  }, 60_000)

  // @cto 1f329d70 required test 1: a sweep that runs after GitSuper removed the environment but before the close's own
  // bookkeeping (a crash there, then any other open or close) finds no lender ref under refs/yrd/env/ to retire.
  it("a registry sweep in the window after removal leaves the lender custody in place", async () => {
    const { w, path, lender, held, retain } = await openBorrowing("custody-window", true)
    const run = capture(w.work)
    const crashing: YrdCliIO = {
      ...run.io,
      stderr: (text) => {
        run.io.stderr(text)
        if (text.startsWith("retained environment removal proof ")) throw new Error("close died after removal")
      },
    }
    await expect(closeEnvironment(path, { json: true, retain }, crashing)).rejects.toThrow("close died after removal")
    expect(existsSync(path), "GitSuper removed the environment before the crash").toBe(false)
    // The sweep any later open or close runs: the environment is unregistered and its opening is past the grace window.
    const census = await readCustodyCensus({ gitAt, root: w.work })
    const { stores } = await custodyStoreUniverse({ gitAt, root: w.work })
    await sweepCustodyStores({ gitAt, rootStore: await commonOf(w), stores, census, owner: await ownerOf(w) })
    expect(await refsUnder(w, lender, "refs/yrd/"), run.stderr()).toEqual([held])
  }, 60_000)

  // #39966 (@dev/13 73e2b6c5, @cto 3f2618be): a refused move STOPS the close before removal. Removing the environment
  // would drop its bay from the census, and the next sweep would retire the old lender refs a retained copy borrows
  // through. So the environment stays registered with its files, the old refs stay and no new ref exists, the close
  // exits 1 naming custodyNotMoved, a later sweep keeps the group, and the next close with the store free moves the
  // refs and removes the environment.
  it("a refused move keeps the environment and its old refs; the next close moves them and removes it", async () => {
    const { w, path, lender, opened, held, retain } = await openBorrowing("custody-refused", true)
    const [oldRef = "", sha = ""] = opened.split(" ")
    // A concurrent writer holds the old ref's lock while the move runs (update-ref takes it after the store's lease;
    // holding the lease itself would only refuse after its 4-minute wait), so the store's transaction is refused.
    const lock = join(lender, `${oldRef}.lock`)
    const run = capture(w.work)
    const exit = await closeEnvironment(path, { json: true, retain }, run.io, undefined, "delegate", async () =>
      writeFileSync(lock, ""),
    )
    rmSync(lock, { force: true })
    expect(existsSync(join(path, "unpublished-work.txt")), run.stderr()).toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${path}\n`)
    expect(await refsUnder(w, lender, "refs/yrd/env/")).toEqual([`${oldRef} ${sha}`])
    expect(await refsUnder(w, lender, "refs/yrd/retained-custody/")).toEqual([])
    expect(exit, run.stderr()).toBe(1)
    expect(run.stderr()).toContain(`LENDER CUSTODY NOT MOVED in ${lender}`)
    expect(run.stderr()).toContain(`environment kept; run env close again once ${lender} is free`)
    expect(JSON.parse(run.stdout())).toMatchObject({
      kept: path,
      reason: "custody-not-moved",
      custodyNotMoved: [{ store: lender, refs: [oldRef] }],
    })
    // The environment is still registered, so a later registry sweep (its opening is past the grace window) keeps it.
    const census = await readCustodyCensus({ gitAt, root: w.work })
    const { stores } = await custodyStoreUniverse({ gitAt, root: w.work })
    await sweepCustodyStores({ gitAt, rootStore: await commonOf(w), stores, census, owner: await ownerOf(w) })
    expect(await refsUnder(w, lender, "refs/yrd/env/")).toEqual([`${oldRef} ${sha}`])
    // With the store free, the next close moves the refs under the key and removes the environment.
    const again = capture(w.work)
    expect(await closeEnvironment(path, { json: true, retain }, again.io), again.stderr()).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(await refsUnder(w, lender, "refs/yrd/")).toEqual([held])
  }, 90_000)

  // #42467: git's `worktree remove --force` lost its delete after the retained copy verified (a concurrent sweep put a
  // lock dir back into a module store), leaving the admin dir without HEAD and a module store with only its lock dir.
  // Every later close died on its first git call. The state is rebuilt here from a real close's own verified copy.
  it("a close restores a half-removed registration from its verified retained copy and removes it", async () => {
    const { w, path, retain } = await openBorrowing("half-removed", true)
    const admin = (await w.git(["-C", path, "rev-parse", "--absolute-git-dir"])).trim()
    const before = join(dirname(w.work), "half-removed-before")
    cpSync(admin, join(before, "admin"), { recursive: true })
    cpSync(path, join(before, "checkout"), { recursive: true })
    const first = capture(w.work)
    expect(await closeEnvironment(path, { json: true, retain }, first.io), first.stderr()).toBe(0)
    // What git left at 41996: the checkout restored, the admin dir without HEAD or commondir, one store reduced to
    // the lock dir the sweep recreated.
    cpSync(join(before, "admin"), admin, { recursive: true })
    cpSync(join(before, "checkout"), path, { recursive: true })
    rmSync(join(admin, "HEAD"))
    rmSync(join(admin, "commondir"))
    const store = join(admin, "modules", "vendor", "dependency")
    rmSync(store, { recursive: true })
    mkdirSync(join(store, "yrd-worktree-mutations"), { recursive: true })
    writeFileSync(join(store, "yrd-worktree-mutations", "writer.lock"), "")
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${path}\n`)
    // A deleted store holding anything but its lock dir is refused, and nothing is restored.
    writeFileSync(join(store, "stray"), "")
    const refused = capture(w.work)
    await expect(closeEnvironment(path, { json: true, retain }, refused.io)).rejects.toThrow(/still holds stray/u)
    expect(existsSync(join(admin, "HEAD"))).toBe(false)
    rmSync(join(store, "stray"))
    const again = capture(w.work)
    expect(await closeEnvironment(path, { json: true, retain }, again.io), again.stderr()).toBe(0)
    expect(again.stderr()).toMatch(/was half-removed by an earlier close .*module stores vendor\/dependency/u)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(admin)).toBe(false)
    expect(await w.git(["worktree", "list", "--porcelain"])).not.toContain(`worktree ${path}\n`)
  }, 120_000)

  // #42853: git-super refuses a retain root that does not exist, so the queue creates its own declared root, and
  // only that one, before the first close that retains into it.
  it("a close with no --retain creates the queue's own retained-modules root and retains into it (#42853)", async () => {
    const { w, path } = await openBorrowing("fresh-root", true)
    const declared = join(await workdirOf(w.git, { cwd: w.work }), "retained-modules")
    expect(existsSync(declared), "the fixture's queue has retained nothing yet").toBe(false)
    const run = capture(w.work)
    expect(await closeEnvironment(path, { json: true }, run.io), run.stderr()).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(declared), "the close retained one entry into the root it created").toHaveLength(1)
  }, 120_000)

  // #39966 (@cto ec29710a follow-up): a close whose move succeeds in one lender store and is refused in another. The
  // moved store's refs stay under the retained key, the refused store's old refs stay put, the environment stays, and
  // the next close finishes the refused store without disturbing (or refusing over) the store it already moved.
  it("a close that moves one lender store and is refused on another keeps both, and the next close finishes", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    await addMaterializedDependency(w, "second")
    const { path } = await openUnpublishedEnvironment(w.work, "custody-partial")
    await ageOpening(w, path)
    const lenderA = join(w.work, ".git", "modules", "vendor", "dependency")
    const lenderB = join(w.work, ".git", "modules", "vendor", "second")
    const [openedA = ""] = await refsUnder(w, lenderA, "refs/yrd/env/")
    const [openedB = ""] = await refsUnder(w, lenderB, "refs/yrd/env/")
    expect(openedA, "the open minted a custody ref in lender A").not.toBe("")
    expect(openedB, "and one in lender B").not.toBe("")
    const [oldA = "", shaA = ""] = openedA.split(" ")
    const [oldB = "", shaB = ""] = openedB.split(" ")
    const prefix = `refs/yrd/retained-custody/${await keyOf(path)}/${await ownerOf(w)}`
    const heldA = `${prefix}/${shaA} ${shaA}`
    const heldB = `${prefix}/${shaB} ${shaB}`
    // A concurrent writer holds B's old ref lock while the move runs: A's transaction succeeds, B's is refused.
    const lock = join(lenderB, `${oldB}.lock`)
    const run = capture(w.work)
    const exit = await closeEnvironment(
      path,
      { json: true, retain: retainedRoot(dirname(w.work)) },
      run.io,
      undefined,
      "delegate",
      async () => writeFileSync(lock, ""),
    )
    rmSync(lock, { force: true })
    // (1) close exits 1, and the environment stays registered with its files.
    expect(exit, run.stderr()).toBe(1)
    expect(existsSync(join(path, "unpublished-work.txt")), run.stderr()).toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${path}\n`)
    // (2) A's refs are under the retained key, none left under refs/yrd/env/ in A.
    expect(await refsUnder(w, lenderA, "refs/yrd/retained-custody/")).toEqual([heldA])
    expect(await refsUnder(w, lenderA, "refs/yrd/env/")).toEqual([])
    // (3) B's old refs are untouched, and B holds no retained ref.
    expect(await refsUnder(w, lenderB, "refs/yrd/env/")).toEqual([`${oldB} ${shaB}`])
    expect(await refsUnder(w, lenderB, "refs/yrd/retained-custody/")).toEqual([])
    // (4) custodyNotMoved names only B.
    const receipt = JSON.parse(run.stdout()) as { custodyNotMoved: { store: string; refs: string[] }[] }
    expect(receipt).toMatchObject({ kept: path, reason: "custody-not-moved" })
    expect(receipt.custodyNotMoved.map((entry) => ({ store: entry.store, refs: entry.refs }))).toEqual([
      { store: lenderB, refs: [oldB] },
    ])
    // (5) a registry sweep (the opening is past the grace window) keeps B's old refs and A's retained refs.
    const census = await readCustodyCensus({ gitAt, root: w.work })
    const { stores } = await custodyStoreUniverse({ gitAt, root: w.work })
    await sweepCustodyStores({ gitAt, rootStore: await commonOf(w), stores, census, owner: await ownerOf(w) })
    expect(await refsUnder(w, lenderA, "refs/yrd/")).toEqual([heldA])
    expect(await refsUnder(w, lenderB, "refs/yrd/")).toEqual([`${oldB} ${shaB}`])
    // With the lock released, the next close finishes.
    const again = capture(w.work)
    // (6) it exits 0 and removes the environment.
    expect(
      await closeEnvironment(path, { json: true, retain: retainedRoot(dirname(w.work)) }, again.io),
      again.stderr(),
    ).toBe(0)
    expect(existsSync(path)).toBe(false)
    // (7) B's refs end under the key; A's retained ref is still there once, and nothing refused or failed over A.
    expect(await refsUnder(w, lenderB, "refs/yrd/")).toEqual([heldB])
    expect(await refsUnder(w, lenderA, "refs/yrd/")).toEqual([heldA])
    expect(again.stderr()).not.toContain("LENDER CUSTODY NOT MOVED")
    expect(again.stderr()).not.toContain("could not")
    expect(again.stderr()).toContain(
      `custody ref ${heldA.split(" ")[0]} in ${lenderA} stays: the retained copy borrows`,
    )
    expect(again.stderr()).toContain(
      `custody ref ${heldB.split(" ")[0]} in ${lenderB} stays: the retained copy borrows`,
    )
    expect(oldA, "A's old ref name is gone for good").not.toBe("")
    expect(await refsUnder(w, lenderA, oldA)).toEqual([])
  }, 120_000)

  // @cto 1f329d70 required test 3: a close that retains nothing deletes the moved prefix right away and says so. The
  // removal is a fixture GitSuper that proves the copy unnecessary (#38198), as the not-retained row above does.
  it("a close that retains no copy deletes the moved custody prefix and says so", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const { path } = await openEnvironment(w.work, (await w.git(["rev-parse", "HEAD"])).trim())
    const lender = join(w.work, ".git", "modules", "vendor", "dependency")
    const [opened = ""] = await refsUnder(w, lender, "refs/yrd/env/")
    const sha = opened.split(" ")[1] ?? ""
    const moved = `refs/yrd/retained-custody/${await keyOf(path)}/${await ownerOf(w)}/${sha}`
    const shim = join(dirname(w.work), "not-retained-git-super")
    writeFileSync(
      shim,
      `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] !== "--json" || args[1] !== "worktree" || args[2] !== "remove" || args[3] === undefined) {
  console.error("fixture removal: unexpected git-super arguments " + JSON.stringify(args));
  process.exit(64);
}
rmSync(args[3], { recursive: true, force: true });
const pruned = spawnSync("git", ["-C", process.cwd(), "worktree", "prune"], { encoding: "utf8" });
if (pruned.error) throw pruned.error;
if (pruned.status !== 0) {
  process.stderr.write(pruned.stderr);
  process.exit(pruned.status ?? 70);
}
process.stdout.write(JSON.stringify({ state: "updated", path: args[3], retained: null, proof: {
  path: args[3],
  head: "0".repeat(40),
  retained: null,
  retention: { kind: "not-retained", reason: "every head is published and the worktree is clean", provedBy: [] },
} }) + "\\n");
`,
      { mode: 0o700 },
    )
    vi.stubEnv("YRD_GIT_SUPER_BIN", shim)
    const run = capture(w.work)
    try {
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "close", path, "--retain", retainedRoot(dirname(w.work)), "--json"],
          run.io,
        ),
        run.stderr(),
      ).toBe(0)
    } finally {
      vi.unstubAllEnvs()
    }
    expect(run.stderr(), "precondition: the removal kept no copy").toContain(
      "retained environment removal kept no copy",
    )
    expect(run.stderr()).toContain(`custody ref ${moved} in ${lender} retired: nothing retained borrows from it`)
    expect(await refsUnder(w, lender, "refs/yrd/")).toEqual([])
  }, 60_000)

  const drain = (w: World, retain: string, extra: readonly string[]) => [
    "bun",
    "yrd",
    "env",
    "retained",
    "--retire-expired",
    ...extra,
    "--retain",
    retain,
    "--namespace",
    dirname(w.work),
    "--artifact-dir",
    join(dirname(w.work), "proof"),
    "--json",
  ]

  // @cto 1f329d70 required test 4: a removal that fails after the move leaves the environment and its held refs; the
  // next close finds the group under the retained namespace and handles it. Until then it is no orphan.
  it.runIf(process.platform === "linux")(
    "a failed removal leaves the held refs to the next close, which finds and keeps them",
    async () => {
      const { w, path, lender, held, key, retain } = await openBorrowing("custody-failed")
      mkdirSync(retain, { recursive: true })
      chmodSync(retain, 0o500)
      const failed = capture(w.work)
      try {
        await expect(closeEnvironment(path, { json: true, retain }, failed.io)).rejects.toThrow()
      } finally {
        chmodSync(retain, 0o700)
      }
      expect(existsSync(path), failed.stderr()).toBe(true)
      expect(await refsUnder(w, lender, "refs/yrd/"), failed.stderr()).toEqual([held])
      // A held prefix of a live environment is not an orphan.
      const census = capture(w.work)
      await runYrdProcess(drain(w, retain, []), census.io)
      expect(census.stderr()).toContain(`is held by live environment ${decodeURIComponent(key.split("/")[0] ?? "")}`)
      expect(census.stderr()).not.toContain("ORPHAN")
      const again = capture(w.work)
      expect(await closeEnvironment(path, { json: true, retain }, again.io), again.stderr()).toBe(0)
      expect(await refsUnder(w, lender, "refs/yrd/")).toEqual([held])
      expect(again.stderr()).toContain(
        `custody ref ${held.split(" ")[0]} in ${lender} stays: the retained copy borrows`,
      )
    },
    90_000,
  )

  // @cto 1f329d70 required test 5: retire-expired maps the entry to its key through its manifest (admin dir from
  // `modules`, instant from `attribution.openedAt`) and deletes that prefix with the entry GitSuper removes.
  it("retire-expired --apply maps the entry to <admin>/<openedAt> and deletes that prefix with the entry", async () => {
    const { w, lender, held, retain, manifest, entry } = await closedBorrowingEntry("custody-expired")
    const stored = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>
    writeFileSync(manifest, JSON.stringify({ ...stored, retainUntil: "2020-01-01T00:00:00Z" }))
    for (const store of [join(w.work, ".git"), lender]) {
      mkdirSync(join(store, "yrd-worktree-mutations"), { recursive: true })
      writeFileSync(join(store, "yrd-worktree-mutations", "writer.lock"), "")
    }
    expect(await refsUnder(w, lender, "refs/yrd/retained-custody/")).toEqual([held])
    const run = capture(w.work)
    expect(
      await runYrdProcess(drain(w, retain, ["--apply", "--entry", basename(entry)]), run.io),
      `${run.stdout()}\n${run.stderr()}`,
    ).toBe(0)
    expect(run.stderr()).toContain(`retained entry ${entry} holds 1 custody ref(s): ${held.split(" ")[0]} in ${lender}`)
    expect(existsSync(entry), run.stdout()).toBe(false)
    expect(await refsUnder(w, lender, "refs/yrd/retained-custody/")).toEqual([])
    expect(run.stderr()).toContain(`retained entry ${entry} retired: custody ref ${held.split(" ")[0]}`)
    expect(run.stderr()).not.toContain("ORPHAN")
  }, 120_000)

  /** A legacy expired entry (no custody key), plus one prefix in the root store no entry or environment holds. */
  async function legacyAndOrphan() {
    const w = await world(":")
    mkdirSync(join(w.work, ".git", "yrd-worktree-mutations"), { recursive: true })
    writeFileSync(join(w.work, ".git", "yrd-worktree-mutations", "writer.lock"), "")
    const retain = retainedRoot(dirname(w.work))
    mkdirSync(join(retain, "legacy"), { recursive: true })
    writeFileSync(
      join(retain, "legacy", "manifest.json"),
      JSON.stringify({ retainUntil: "2020-01-01T00:00:00Z", writerLocks: [], notCompared: [] }),
    )
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    // Spelled out, not computed: the key is admin dir 'gone' and openedAt 2020-01-01T00:00:00.000Z, each one segment.
    const key = "gone/2020-01-01T00%3A00%3A00.000Z"
    const orphan = `refs/yrd/retained-custody/${key}/${await ownerOf(w)}/${head}`
    await w.git(["update-ref", orphan, head])
    return { w, retain, orphan, key }
  }

  // An entry that maps to no custody key is named, dry run and apply alike, never silently skipped.
  it.each([false, true])("names a retained entry that holds no custody key (apply %s)", async (apply) => {
    const { w, retain } = await legacyAndOrphan()
    const run = capture(w.work)
    await runYrdProcess(drain(w, retain, apply ? ["--apply", "--entry", "legacy"] : []), run.io)
    expect(run.stderr()).toContain(
      `retained entry ${join(retain, "legacy")} holds no refs/yrd/retained-custody/ refs: its manifest names no <admin dir>/modules`,
    )
  })

  // @cto 1f329d70 required test 5: a prefix no entry and no live environment holds is a loud, counted ORPHAN, never
  // deleted.
  it.each([false, true])("names an orphaned custody prefix loudly and never deletes it (apply %s)", async (apply) => {
    const { w, retain, orphan, key } = await legacyAndOrphan()
    const run = capture(w.work)
    await runYrdProcess(drain(w, retain, apply ? ["--apply", "--entry", "legacy"] : []), run.io)
    expect(run.stderr()).toContain("ORPHAN: 1 refs/yrd/retained-custody/ prefix(es) holding 1 ref(s)")
    expect(run.stderr()).toContain(`refs/yrd/retained-custody/${key}/`)
    expect((await w.git(["for-each-ref", "--format=%(refname)", "refs/yrd/retained-custody/"])).trim()).toBe(orphan)
  })
})
