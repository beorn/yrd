/**
 * @reach fs-walk <fixture-only: queue check scans a temporary repository and workdir>
 * @failure  `yrd check` ran the target's checks in the INVOKING tree, so it
 *           answered "is my cwd green" while wearing the name of
 *           the queue's judgement. A checkout whose dependencies are symlinked
 *           from elsewhere is judged instead of the commit, and the error runs
 *           both ways: an uncommitted mistake turns `check` red over a clean
 *           HEAD, and — the expensive direction — a dirty tree that is
 *           accidentally greener than HEAD reports pass over a change the
 *           queue will fail.
 * @level    l2 (a real remote and a clone under a temporary root;
 *           `coreQueueCommand` driven directly, no process boundary)
 * @consumer every seat that runs `yrd check <name>` before submitting, and
 *           expects it to say what the queue will say
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { readJournals, type Git, type LogRecord } from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { parseQueueAddress, queueRoot } from "../src/address.ts"
import { runYrdProcess } from "../src/cli.ts"
import { useFixtureService } from "./support/yrd-entry.ts"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { resolveQueueLocation } from "../src/queue-location.ts"
import type { YrdCliIO } from "../src/types.ts"
import { workdirOf } from "../src/workdir.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import { installSelectedGit } from "./support/selected-git.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

/** The check passes only when `marker.txt` is absent from the tree it runs in. */
const DECLARATION = 'checks:\n  - {no-marker: {run: "test ! -f marker.txt"}}\n'

function capture(cwd: string): Readonly<{ io: YrdCliIO; stdout(): string }> {
  let stdout = ""
  return {
    io: {
      localBranchProtections: null,
      cwd,
      color: false,
      stdout: (text) => void (stdout += text),
      stderr: () => {},
    },
    stdout: () => stdout,
  }
}

type World = Readonly<{ git: Git; work: string; workdir: string }>

async function world(declare = true, declaration = DECLARATION): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-check-"))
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
  writeFileSync(join(work, ".yrd.yml"), declaration)
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue and one check"])
  await git(["push", "--quiet", "origin", "main"])
  // Since 25041 a queue is its event ref: every queue command refuses a target without one.
  if (declare) await birthEventQueue(work, "main", { localStore: false })
  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  return { git, work, workdir }
}

async function check(w: World): Promise<Readonly<{ exit: number | undefined; out: string }>> {
  const run = capture(w.work)
  const exit = await coreQueueCommand(
    w.work,
    run.io,
    { command: "check", names: ["no-marker"] },
    { workdir: w.workdir },
  )
  return { exit, out: run.stdout() }
}

describe("the queue workdir is git configuration, never a declaration key", () => {
  // 25716 row 9: the workdir is the queue's root under the host state dir, never beside the repository (25848).
  it("is the queue root under the host state dir when the repository configures none", async () => {
    const w = await world()
    // The host root is named: a repository configuring none otherwise inherits the root yrd's OWN repository
    // declares, which from a host checkout is the live queue root (hh 38659).
    const host = join(dirname(w.work), "state", "yrd")
    vi.stubEnv("YRD_WORKDIR", host)

    const run = capture(w.work)
    expect(await coreQueueCommand(w.work, run.io, { command: "check", names: ["no-marker"] })).toBe(0)

    const workdir = await workdirOf(w.git, { cwd: w.work })
    vi.unstubAllEnvs()
    expect(workdir.startsWith(host + "/")).toBe(true)
    expect(existsSync(join(workdir, "checks"))).toBe(true)
    const common = (await w.git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
    expect(existsSync(join(common, "yrd"))).toBe(false)
  })

  it("is the queue root under `git config yrd.workdir` when the repository sets one, in whatever scope git resolves it", async () => {
    const w = await world()
    const elsewhere = join(w.workdir, "declared")
    await w.git(["config", "yrd.workdir", elsewhere])
    // The test pin's YRD_WORKDIR outranks git config; this row is about the config arm.
    vi.stubEnv("YRD_WORKDIR", undefined)

    const run = capture(w.work)
    expect(await coreQueueCommand(w.work, run.io, { command: "check", names: ["no-marker"] })).toBe(0)

    const workdir = await workdirOf(w.git, { cwd: w.work })
    vi.unstubAllEnvs()
    expect(workdir.startsWith(elsewhere + "/")).toBe(true)
    expect(existsSync(join(workdir, "checks"))).toBe(true)
    const common = (await w.git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
    expect(existsSync(join(common, "yrd"))).toBe(false)
  })
})

describe("yrd queue run service workdir reporting", () => {
  afterEach(() => vi.unstubAllEnvs())

  // A successful round has a queue-owned clone. At the notice that directory
  // must still be absent, and the other possible hosts must never be touched.
  // The default arm is not a CLI row: below `yrd.workdir` the root yrd's own repository declares answers first,
  // and from a host checkout that is the live queue root. Its row passes a fixture own repository below (38659).
  it.each(["--workdir", "YRD_WORKDIR", "yrd.workdir"] as const)(
    "reports the installed service workdir with a matching %s before preparing the queue",
    async (source) => {
      const w = await world()
      const root = dirname(w.work)
      const stateHome = join(root, "state")
      const hosts = {
        "--workdir": join(root, "flag"),
        YRD_WORKDIR: join(root, "env"),
        "yrd.workdir": join(root, "configured"),
        default: join(stateHome, "yrd"),
      }
      await w.git(["config", "yrd.workdir", hosts[source]])
      vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "no-global-config"))
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1")
      vi.stubEnv("XDG_STATE_HOME", stateHome)
      vi.stubEnv("YRD_WORKDIR", source === "--workdir" || source === "YRD_WORKDIR" ? hosts[source] : undefined)
      const args = source === "--workdir" ? ["--workdir", hosts["--workdir"]] : []
      const expected = queueRoot(hosts[source], parseQueueAddress(`${join(root, "remote.git")}#main`))
      const reportedSource =
        source === "--workdir" ? source : `local yrd.workdir (installed service repository ${w.work})`
      const notice = `yrd queue run: workdir ${expected} (from ${reportedSource})`
      let existedAtNotice: boolean | undefined
      const run = capture(w.work)
      let stderr = ""
      const exit = await runYrdProcess([process.execPath, "yrd", ...args, "queue", "run", "--json"], {
        ...run.io,
        stderr: (text) => {
          stderr += text
          if (text.includes(notice)) existedAtNotice = existsSync(expected)
        },
      })

      expect(exit, stderr).toBe(0)
      expect(stderr).toContain(notice)
      expect(existedAtNotice).toBe(false)
      expect(existsSync(join(expected, "repo", ".git", "HEAD"))).toBe(true)
      for (const host of Object.values(hosts)) {
        if (host !== hosts[source]) expect(existsSync(host), host).toBe(false)
      }
      const records = run
        .stdout()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as LogRecord)
      expect(records).not.toHaveLength(0)
    },
  )

  it("reports the default root, and clones there, when no arm declares one (yrd's own repository passed in, 38659)", async () => {
    const w = await world()
    const root = dirname(w.work)
    const stateHome = join(root, "state")
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "no-global-config"))
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1")
    vi.stubEnv("XDG_STATE_HOME", stateHome)
    vi.stubEnv("YRD_WORKDIR", undefined)
    // A repository that declares no `yrd.workdir` stands for the one yrd ships in, so the arm falls through.
    const ownRepository = join(root, "own-repository")
    await gitIn(root)(["init", "--quiet", ownRepository])
    const expected = queueRoot(join(stateHome, "yrd"), parseQueueAddress(`${join(root, "remote.git")}#main`))
    let reported: string | undefined
    let existedAtReport: boolean | undefined
    const location = await resolveQueueLocation(
      w.work,
      undefined,
      process.env,
      "queue",
      (workdir, resolution) => {
        reported = `${workdir} (from ${resolution.kind})`
        existedAtReport = existsSync(workdir)
      },
      ownRepository,
    )
    expect(reported).toBe(`${expected} (from default)`)
    expect(existedAtReport).toBe(false)
    expect(location.workdir).toBe(expected)
    expect(existsSync(join(expected, "repo", ".git", "HEAD"))).toBe(true)
  })

  it("uses the queue override when listing environments", async () => {
    const w = await world()
    const root = dirname(w.work)
    const configured = join(root, "configured")
    const isolated = join(root, "isolated")
    await w.git(["config", "yrd.workdir", configured])
    const run = capture(w.work)
    const exit = await runYrdProcess([process.execPath, "yrd", "--workdir", isolated, "env", "list"], run.io)

    expect(exit).toBe(0)
    const address = parseQueueAddress(`${join(root, "remote.git")}#main`)
    expect(run.stdout()).toContain(join(queueRoot(isolated, address), "environments"))
    expect(run.stdout()).not.toContain(configured)
  })
})

describe("yrd check judges HEAD, never the invoking tree", () => {
  it("passes over an UNCOMMITTED error the invoking tree carries", async () => {
    const w = await world()
    // T1: preparation must keep the invoking command's selection in its fresh tree.
    const selected = await installSelectedGit(w.work)
    // The error exists only in the working tree. No worktree of HEAD can
    // contain it, so a command that builds one passes; a command that reads
    // the invoking tree fails. That difference is the whole test.
    writeFileSync(join(w.work, "marker.txt"), "uncommitted\n")
    expect(existsSync(join(w.work, "marker.txt"))).toBe(true)

    const { exit, out } = await check(w)
    expect(out).toContain("no-marker pass")
    expect(exit).toBe(0)
    const treeCalls = selected.readCalls().filter(({ cwd }) => cwd.startsWith(join(w.workdir, "worktrees")))
    expect(treeCalls.some(({ args }) => args[0] === "rev-parse" && args.includes("HEAD"))).toBe(true)
    expect(treeCalls.some(({ args }) => args[0] === "merge-base")).toBe(true)
  })

  it("POSITIVE CONTROL: fails when the error is COMMITTED", async () => {
    // Without this the pass above is satisfied just as well by a check that
    // can never fail, which is how a green suite certifies nothing.
    const w = await world()
    writeFileSync(join(w.work, "marker.txt"), "committed\n")
    await w.git(["add", "marker.txt"])
    await w.git(["commit", "--quiet", "-m", "the error is in HEAD now"])

    const { exit, out } = await check(w)
    expect(out).toContain("no-marker fail")
    expect(exit).toBe(1)
  })

  it("says that uncommitted paths were not judged, and names the commit that was", async () => {
    // A pass that silently ignored the seat's edits would replace one
    // invisible mismatch with another.
    const w = await world()
    writeFileSync(join(w.work, "marker.txt"), "uncommitted\n")
    await w.git(["add", "marker.txt"])

    const { out } = await check(w)
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(out).toContain("were NOT judged")
    expect(out).toContain(head.slice(0, 12))
  })

  it("a clean tree says nothing about uncommitted work", async () => {
    const w = await world()
    const { exit, out } = await check(w)
    expect(exit).toBe(0)
    expect(out).not.toContain("NOT judged")
  })

  it("writes under the same four directories a queue run writes, keyed by a run id of its own", async () => {
    // One layout, so a reader looking for a check's log looks in one place
    // whether the queue ran it or a seat did:
    // `<workdir>/checks/<change>/<run id>/<phase>/<name>.log`, beside
    // `worktrees/`, `logs/` and `tmp/`.
    const w = await world()
    const head = (await w.git(["rev-parse", "HEAD"])).trim()

    const { exit, out } = await check(w)

    expect(exit).toBe(0)
    const log = /\(log ([^)]+)\)/u.exec(out)?.[1] ?? ""
    expect(log).toContain(join(w.workdir, "checks", `main@${head}`))
    expect(log.endsWith(join("check", "no-marker.log"))).toBe(true)
    // The worktree it made is gone, and so is the run's own directory under it.
    expect(existsSync(join(w.workdir, "worktrees"))).toBe(true)
    expect(readdirSync(join(w.workdir, "worktrees"))).toEqual([])
  })

  it("running the same check name twice keeps both logs; the first survives the second run untouched (24101)", async () => {
    // Two invocations of `yrd check no-marker` are two runs, each minted its
    // own run id (log.ts's runId, time plus a random tail), so each writes
    // under a checks/<change>/<run id>/check/ directory of its own. This is
    // the entry point @i/10-yrd/24101 was about — the queue side already had
    // this proved in run.test.ts's "a check log is written once" — so the
    // same invariant is proved here at `yrd check` itself: a second run of
    // the same check name must not silently replace the first run's log.
    const w = await world()

    const first = await check(w)
    const log1 = /\(log ([^)]+)\)/u.exec(first.out)?.[1] ?? ""
    expect(existsSync(log1)).toBe(true)
    const content1 = readFileSync(log1, "utf8")

    const second = await check(w)
    const log2 = /\(log ([^)]+)\)/u.exec(second.out)?.[1] ?? ""
    expect(existsSync(log2)).toBe(true)

    expect(log2).not.toBe(log1)
    // The second run did not touch the first log's path or its bytes.
    expect(existsSync(log1)).toBe(true)
    expect(readFileSync(log1, "utf8")).toBe(content1)
  })

  it("an unknown check refuses before any worktree is built", async () => {
    const w = await world()
    const run = capture(w.work)
    await expect(
      coreQueueCommand(w.work, run.io, { command: "check", names: ["nope"] }, { workdir: w.workdir }),
    ).rejects.toThrow(/is not a check the target declares/u)
    // Nothing was materialized for a name that was never going to run.
    expect(existsSync(join(w.workdir, "worktrees"))).toBe(false)
  })
})

it("materializes the shared allowance of the selected checks and refuses a missing directory at HEAD", async () => {
  const w = await world(
    true,
    [
      'setup: "test -f retained.txt"',
      "checks:",
      "  - eligible:",
      '      run: "test -f retained.txt"',
      "      omitCheckoutDirectories: [generated]",
      "  - needs-full:",
      '      run: "test -f generated/data.txt"',
    ].join("\n") + "\n",
  )
  mkdirSync(join(w.work, "generated"))
  writeFileSync(join(w.work, "generated/data.txt"), "omittable\n")
  writeFileSync(join(w.work, "retained.txt"), "retained\n")
  await w.git(["add", "generated", "retained.txt"])
  await w.git(["commit", "--quiet", "-m", "candidate adds the generated directory"])

  const run = async (names: readonly string[]) => {
    const output = capture(w.work)
    const exit = await coreQueueCommand(
      w.work,
      output.io,
      { command: "check", names },
      { workdir: w.workdir, json: true },
    )
    expect(exit).toBe(0)
    return JSON.parse(output.stdout()) as { materializations: Array<{ path: string }> }
  }
  const sparse = await run(["eligible"])
  expect(sparse.materializations).toMatchObject([
    { mode: "sparse", omittedPaths: ["generated"], omittedTrackedFiles: 1, allocatedBytes: expect.any(Number) },
  ])
  const full = await run(["eligible", "needs-full"])
  expect(full.materializations).toMatchObject([
    { mode: "full", omittedPaths: [], omittedTrackedFiles: 0, allocatedBytes: expect.any(Number) },
  ])
  for (const { path } of [...sparse.materializations, ...full.materializations]) expect(existsSync(path)).toBe(false)

  await w.git(["mv", "generated", "renamed"])
  await w.git(["commit", "--quiet", "-m", "candidate renames the generated directory"])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await expect(
    coreQueueCommand(
      w.work,
      capture(w.work).io,
      { command: "check", names: ["eligible", "needs-full"] },
      { workdir: w.workdir, json: true },
    ),
  ).rejects.toThrow(`eligible: omitCheckoutDirectories path "generated" not a directory in tree at ${head}`)
})

/**
 * @failure An opted-in check refused without P, or could judge candidate code / publish its subject.
 * @level l2: the actual command caller, real Git and shell children in the existing isolated world.
 * @consumer Authors need the queue's protected P/C lifecycle without any merge possibility.
 */
async function protectedWorld(setup = "true"): Promise<World> {
  // The queue is born from the protected declaration below, not the base one.
  const w = await world(false)
  writeFileSync(
    join(w.work, "program.sh"),
    [
      'test "$YRD_PROGRAM_ROOT" != "$YRD_REPO" || exit 41',
      'test "$(git -C "$YRD_PROGRAM_ROOT" rev-parse HEAD)" = "$YRD_BASE_SHA" || exit 42',
      'test "$(git rev-parse HEAD)" = "$YRD_CANDIDATE_SHA" || exit 43',
      'test "$(cat program.sh)" = "exit 0" || exit 44',
      'printf "protected-program-ran\\n"',
      'test "$(cat value.txt)" = green',
      "",
    ].join("\n"),
  )
  writeFileSync(join(w.work, "value.txt"), "green\n")
  writeFileSync(
    join(w.work, ".yrd.yml"),
    JSON.stringify({
      setup: `printf '%s\\n' "$YRD_REPO" >> ${JSON.stringify(join(w.workdir, "setup-roots"))}; ${setup}`,
      checks: [{ protected: { programRoot: true, run: 'sh "$YRD_PROGRAM_ROOT/program.sh"', scripts: ["program.sh"] } }],
    }),
  )
  await w.git(["add", "."])
  await w.git(["commit", "--quiet", "-m", "target declares protected check"])
  await w.git(["push", "--quiet", "origin", "main"])
  await birthEventQueue(w.work, "main", { localStore: false })
  return w
}

function checkJournal(w: World): readonly LogRecord[] {
  const files = readdirSync(join(w.workdir, "logs", "check")).filter((name) => name.endsWith(".jsonl"))
  expect(files).toHaveLength(1)
  return readFileSync(join(w.workdir, "logs", "check", files[0]!), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LogRecord)
}

describe("yrd check uses the protected program without publishing", () => {
  it.each([false, true])("judges committed candidate red=%s through P and never writes remote refs", async (red) => {
    const w = await protectedWorld()
    await w.git(["checkout", "--quiet", "-b", "task/control"])
    writeFileSync(join(w.work, "program.sh"), "exit 0\n")
    writeFileSync(join(w.work, "value.txt"), red ? "red\n" : "green\n")
    await w.git(["add", "."])
    await w.git(["commit", "--quiet", "-m", "candidate attempts to replace its judge"])
    const refs = await w.git(["ls-remote", "origin"])
    const localRefs = await w.git(["for-each-ref", "refs/yrd/"])
    const selected = await installSelectedGit(w.work)
    const run = capture(w.work)
    const exit = await coreQueueCommand(
      w.work,
      run.io,
      { command: "check", names: ["protected"] },
      {
        workdir: w.workdir,
        env: {
          ...process.env,
          YRD_PROGRAM_ROOT: "/candidate-forged",
          YRD_REPO: "/candidate-forged",
          YRD_CANDIDATE_SHA: "forged",
        },
      },
    )
    expect(exit).toBe(red ? 1 : 0)
    expect(run.stdout()).toContain(red ? "protected fail" : "protected pass")
    const log = /\(log ([^)]+)\)/u.exec(run.stdout())?.[1] ?? ""
    expect(readFileSync(log, "utf8")).toContain("protected-program-ran")
    const setupRoots = readFileSync(join(w.workdir, "setup-roots"), "utf8").trim().split("\n")
    expect(setupRoots).toHaveLength(2)
    expect(setupRoots.map((path) => path.split("/").at(-1))).toEqual(["P", "C"])
    const rows = checkJournal(w)
    for (const stage of [
      "program-program-tree",
      "program-subject-tree",
      "program-program-source",
      "program-subject-source",
    ]) {
      const witnesses = rows.filter((row) => row.kind === "judged" && row.stage === stage)
      expect(witnesses).toHaveLength(2)
      expect(witnesses.every((row) => row.same === true)).toBe(true)
    }
    expect(rows.some((row) => ["merge", "publish", "change"].includes(row.kind))).toBe(false)
    expect(readJournals(join(w.workdir, "logs")).runs.size).toBe(0)
    expect(await w.git(["ls-remote", "origin"])).toBe(refs)
    expect(await w.git(["for-each-ref", "refs/yrd/"])).toBe(localRefs)
    expect(selected.readCalls().some(({ args }) => args.includes("push") || args.includes("update-ref"))).toBe(false)
    expect(readdirSync(join(w.workdir, "worktrees"))).toEqual([])
    const trees = (await w.git(["worktree", "list", "--porcelain"]))
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
    expect(trees).toEqual([`worktree ${w.work}`])
  })

  // The shared lifecycle must remove all prepared roots on setup or identity refusal,
  // before a check can report an exit-code verdict. Legacy tests never crossed P/C.
  it.each([
    ["target setup", "exit 1", /setup fail/u, 1],
    ["subject setup", 'if [ "$YRD_CANDIDATE_SHA" != "$YRD_BASE_SHA" ]; then exit 1; fi', /setup fail/u, 2],
    [
      "source",
      'if [ "$YRD_CANDIDATE_SHA" != "$YRD_BASE_SHA" ]; then echo mutated > program.sh; fi',
      /subject source.*differs/u,
      2,
    ],
    [
      "program after preparation",
      'if [ "$YRD_CANDIDATE_SHA" != "$YRD_BASE_SHA" ]; then echo mutated > ../P/program.sh; fi',
      /program source.*differs/u,
      2,
    ],
    [
      "head",
      'if [ "$YRD_CANDIDATE_SHA" != "$YRD_BASE_SHA" ]; then echo moved > moved.txt; git add moved.txt; git -c user.name=yrd -c user.email=yrd@test commit --quiet -m moved; fi',
      /subject.*moved during setup/u,
      2,
    ],
    [
      "changed product",
      'if [ "$YRD_CANDIDATE_SHA" != "$YRD_BASE_SHA" ]; then echo mutated > value.txt; fi',
      /subject.*differs from its recorded candidate blobs/u,
      2,
    ],
  ] as const)("cleans roots and retains evidence after %s failure", async (_name, setup, error, count) => {
    const w = await protectedWorld(setup)
    await w.git(["checkout", "--quiet", "-b", "task/control"])
    writeFileSync(join(w.work, "value.txt"), "red\n")
    await w.git(["add", "value.txt"])
    await w.git(["commit", "--quiet", "-m", "candidate product"])
    const refs = await w.git(["ls-remote", "origin"])
    const run = capture(w.work)
    await expect(
      coreQueueCommand(w.work, run.io, { command: "check", names: ["protected"] }, { workdir: w.workdir }),
    ).rejects.toThrow(error)
    const setupRoots = readFileSync(join(w.workdir, "setup-roots"), "utf8").trim().split("\n")
    expect(setupRoots).toHaveLength(count)
    for (const path of setupRoots) expect(existsSync(path)).toBe(false)
    expect(readdirSync(join(w.workdir, "worktrees"))).toEqual([])
    expect(
      (await w.git(["worktree", "list", "--porcelain"])).split("\n").filter((line) => line.startsWith("worktree ")),
    ).toEqual([`worktree ${w.work}`])
    expect(await w.git(["ls-remote", "origin"])).toBe(refs)
    const rows = checkJournal(w)
    expect(rows.some((row) => row.kind === "check" && row.name === "protected")).toBe(false)
    if (_name === "target setup" || _name === "subject setup") {
      const failed = rows.find((row) => row.kind === "check" && typeof row.end === "string")
      expect(failed?.log).toEqual(expect.any(String))
      expect(existsSync(String(failed?.log))).toBe(true)
    } else {
      expect(rows.some((row) => row.kind === "judged" && row.same === false)).toBe(true)
    }
  })

  describe("temporary check ref cleanup (#27514)", () => {
    it("cleans up temporary refs under refs/yrd-check/* upon successful check run", async () => {
      const w = await world()
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      // Pre-seed an existing leftover ref from an interrupted run
      await w.git(["update-ref", "refs/yrd-check/leftover", head])
      await w.git(["update-ref", "refs/heads/yrd-check/stale-branch", head])

      const { exit, out } = await check(w)
      expect(exit).toBe(0)
      expect(out).toContain("no-marker pass")

      // Both seeded leftovers and any check ref created during check execution must be removed
      const checkRefs = await w.git(["for-each-ref", "refs/yrd-check"])
      expect(checkRefs.trim()).toBe("")
      const branchCheckRefs = await w.git(["for-each-ref", "refs/heads/yrd-check"])
      expect(branchCheckRefs.trim()).toBe("")
    })

    it("cleans up temporary refs under refs/yrd-check/* upon failing check run", async () => {
      const w = await world()
      // Commit an error to make check fail
      writeFileSync(join(w.work, "marker.txt"), "committed\n")
      await w.git(["add", "marker.txt"])
      await w.git(["commit", "--quiet", "-m", "committed marker fails check"])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["update-ref", "refs/yrd-check/leftover-fail", head])

      const { exit, out } = await check(w)
      expect(exit).toBe(1)
      expect(out).toContain("no-marker fail")

      const checkRefs = await w.git(["for-each-ref", "refs/yrd-check"])
      expect(checkRefs.trim()).toBe("")
      const branchCheckRefs = await w.git(["for-each-ref", "refs/heads/yrd-check"])
      expect(branchCheckRefs.trim()).toBe("")
    })

    // @failure the closing sweep cannot list the check refs and says nothing, so refs/yrd-check/* stay behind
    //   unannounced (27258 AC2: the finally swallowed the rejection as an empty array).
    it("says so on stderr when the closing sweep cannot list the check refs, and keeps the check's verdict", async () => {
      const w = await world(true, 'checks:\n  - {break-refs: {run: "sh break-refs.sh"}}\n')
      // The check itself passes, then leaves the shared ref store unreadable, so only the closing sweep fails.
      writeFileSync(
        join(w.work, "break-refs.sh"),
        'printf "not a ref line\\n" >> "$(git rev-parse --path-format=absolute --git-common-dir)/packed-refs"\n',
      )
      await w.git(["add", "break-refs.sh"])
      await w.git(["commit", "--quiet", "-m", "a check that breaks the ref store after it passes"])
      using scaffoldWarning = vi.spyOn(console, "warn").mockImplementation(() => {})
      let stderr = ""
      const exit = await coreQueueCommand(
        w.work,
        {
          localBranchProtections: null,
          cwd: w.work,
          color: false,
          stdout: () => {},
          stderr: (text) => void (stderr += text),
        },
        { command: "check", names: ["break-refs"] },
        { workdir: w.workdir },
      )
      expect(exit, stderr).toBe(0)
      expect(stderr).toMatch(
        /yrd: check refs were not swept; refs\/yrd-check\/\* may remain until the next yrd check: /u,
      )
      const retained = /yrd: check worktree (.+) was not removed: /u.exec(stderr)?.[1]
      if (retained === undefined) throw new Error(`check omitted its retained worktree: ${stderr}`)
      expect(existsSync(retained)).toBe(true)
      expect(stderr).toContain("fatal: unexpected line")
      expect(scaffoldWarning).toHaveBeenCalledTimes(1)
      expect(scaffoldWarning).toHaveBeenCalledWith(expect.stringContaining(`yrd: kept worktree ${retained}:`))
    })

    it("cleans up temporary refs on setup/execution error", async () => {
      const w = await protectedWorld("exit 1")
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["update-ref", "refs/yrd-check/leftover-error", head])

      const run = capture(w.work)
      await expect(
        coreQueueCommand(w.work, run.io, { command: "check", names: ["protected"] }, { workdir: w.workdir }),
      ).rejects.toThrow(/setup fail/u)

      const checkRefs = await w.git(["for-each-ref", "refs/yrd-check"])
      expect(checkRefs.trim()).toBe("")
    })
  })
})

describe("one generic temp root (27721)", () => {
  it("narrows the manual check child to a supplied TMPDIR, and keeps <workdir>/tmp when none is supplied", async () => {
    const probe = join(mkdtempSync(join(tmpdir(), "yrd-cli-tmp-root-")), "seen.txt")
    roots.push(dirname(probe))
    const w = await world(
      true,
      `checks:\n  - {tmpdir-probe: {run: 'printf %s "$TMPDIR" > ${JSON.stringify(probe)}'}}\n`,
    )
    const supplied = join(w.workdir, "declared-tmp")
    const seen = probe
    const suppliedRun = capture(w.work)
    const suppliedExit = await coreQueueCommand(
      w.work,
      suppliedRun.io,
      { command: "check", names: ["tmpdir-probe"] },
      { workdir: w.workdir, env: { ...process.env, TMPDIR: supplied } },
    )
    expect(suppliedExit).toBe(0)
    expect(readFileSync(seen, "utf8")).toBe(supplied)

    const bare = { ...process.env }
    delete bare.TMPDIR
    const bareRun = capture(w.work)
    const bareExit = await coreQueueCommand(
      w.work,
      bareRun.io,
      { command: "check", names: ["tmpdir-probe"] },
      { workdir: w.workdir, env: bare },
    )
    expect(bareExit).toBe(0)
    expect(readFileSync(seen, "utf8")).toBe(join(w.workdir, "tmp"))
  })
})
