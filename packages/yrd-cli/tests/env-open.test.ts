/**
 * @failure `yrd env open` stopped after Git/submodule materialization, so a
 *          fresh bay ignored the target's declared `setup:` and could not run
 *          its own typecheck without a hand install.
 *          Existing issue branches were refused without checking Git worktree
 *          occupancy; remote-only branches were silently replaced by the base.
 * @level   l2 (real bare remote and real retained Git worktree)
 * @consumer every seat opening a fresh environment through `yrd env open`
 * @reach    fs-walk <fixture-only: lists the temp fixture bay's private submodule directory and its reference store (27147)>
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { shellQuote } from "git-super/shell-command"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as removely from "removely"
import { createEventQueue, createEventStore, readConfig, readStatus, type Git } from "@yrd/queue-core"
import { createGitWorkspace } from "@yrd/bay"
import { createProcess } from "@yrd/process"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { useFixtureService } from "./support/yrd-entry.ts"
import { envOpenRecordPath, readEnvOpenRecord } from "../src/env-open-record.ts"
import { formatYrdRuntimeVersion } from "../src/version.ts"
import type { YrdCliIO } from "../src/types.ts"
import { closeEnvironment, environmentProvisioningProcess, sharedIdentityMoved } from "../src/env-commands.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

// A spy cannot replace a binding of an installed ESM package's namespace (standalone CI), so the seam is a module mock.
vi.mock("removely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("removely")>()
  return { ...actual, inspectProcessCensus: vi.fn(actual.inspectProcessCensus) }
})
vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const realProcessCensus = (await vi.importActual<typeof import("removely")>("removely")).inspectProcessCensus
const processCensus = vi.mocked(removely.inspectProcessCensus)
// The native close's admission reads the process census (28120); host process churn is not these rows' subject, so
// every row closes against an idle host (28174, as 28126 did for queue-core-up).
beforeEach(async () => {
  if (process.platform !== "linux") return
  const observed = await realProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2_000 })
  processCensus.mockResolvedValue({
    ...observed,
    rows: [],
    coverage: { ...observed.coverage, complete: true, unreadable: [] },
  })
})
afterEach(() => processCensus.mockReset())

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
  delete process.env.HH_WORKTREE_HOME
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

type World = Readonly<{ git: Git; work: string }>

async function command(
  cwd: string,
  argv: readonly string[],
): Promise<Readonly<{ exit: number; stderr: string; stdout: string }>> {
  const child = Bun.spawn([...argv], { cwd, env: { ...process.env }, stderr: "pipe", stdin: "ignore", stdout: "pipe" })
  const [exit, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ])
  return { exit, stderr, stdout }
}

function isolateHome(work: string): string {
  const home = join(work, ".bays")
  process.env.HH_WORKTREE_HOME = home
  return home
}

async function world(setup: string, options: Readonly<{ declareSetup?: boolean }> = {}): Promise<World> {
  // Diagnostic assertions must distinguish reuse messages from a pathname containing "reus".
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-env-open-reus-"))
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
  const declaresSetup = options.declareSetup !== false
  writeFileSync(join(work, ".yrd.yml"), declaresSetup ? `setup: ${JSON.stringify(setup)}\n` : "{}\n")
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", declaresSetup ? "declare environment setup" : "declare the queue"])
  await git(["push", "--quiet", "origin", "main"])
  isolateHome(work)
  return { git, work }
}

async function addMaterializedDependency(w: World): Promise<void> {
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
  await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", remote, "vendor/dependency"])
  await w.git(["commit", "--quiet", "-m", "add materialized dependency"])
  await w.git(["push", "--quiet", "origin", "main"])
}

describe("yrd env open prepares the retained environment", () => {
  /** @failure #44861 Automatic close treated ignored author data as setup output.
   * @level l2 (real setup, worktree registration, and native Git Super removal)
   * @consumer fresh Yrd openings and automatic close callers with no auth policy or execution context
   */
  it.each([
    "unchanged",
    "edited",
    "new note",
    "teardown",
    "redirected link",
    "legacy opening",
    "empty legacy opening",
    "malformed opening",
  ] as const)("certifies only setup output and preserves unknown ignored data (%s)", async (change) => {
    const w = await world("mkdir -p cache && printf 'installed\\n' > cache/output && ln -s output cache/link")
    writeFileSync(join(w.work, ".gitignore"), "cache/\n")
    if (change === "teardown") {
      const config = join(w.work, ".yrd.yml")
      writeFileSync(config, `${readFileSync(config, "utf8")}teardown: "rm -f cache/note"\n`)
      await w.git(["add", ".yrd.yml"])
    }
    await w.git(["add", ".gitignore"])
    await w.git(["commit", "--quiet", "-m", "ignore fixture setup cache"])
    await w.git(["push", "--quiet", "origin", "main"])
    const opened = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "proof", "--expires", "1d"], opened.io)).toBe(0)
    const path = opened.stdout().trim()
    const admin = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    expect(readEnvOpenRecord(admin), opened.stderr()).toMatchObject({
      status: "recorded",
      record: { setupOutputHashesV1: Array.from({ length: 2 }, () => expect.stringMatching(/^[a-f0-9]{64}$/u)) },
    })
    const close = () =>
      closeEnvironment(
        path,
        {},
        { ...capture(w.work).io, commandEnv: { ...process.env, GIT_SUPER_AUTH_POLICY: undefined } },
        undefined,
        "refuse",
      )
    if (change === "unchanged") {
      expect(await close()).toBe(0)
      expect(existsSync(path)).toBe(false)
      return
    }
    if (change === "redirected link") {
      const link = join(path, "cache/link")
      unlinkSync(link)
      symlinkSync("elsewhere", link)
      await expect(close()).rejects.toThrow("cache/link")
      expect(readlinkSync(link)).toBe("elsewhere")
    } else if (change === "legacy opening" || change === "empty legacy opening" || change === "malformed opening") {
      const file = envOpenRecordPath(admin)
      const { setupOutputHashesV1: _proof, ...opening } = JSON.parse(readFileSync(file, "utf8"))
      const record = change === "malformed opening" ? { ...opening, setupOutputHashesV1: ["invalid"] } : opening
      writeFileSync(file, JSON.stringify(record))
      if (change === "empty legacy opening") {
        unlinkSync(join(path, "cache/output"))
        unlinkSync(join(path, "cache/link"))
        expect(await close()).toBe(0)
        expect(existsSync(path)).toBe(false)
        return
      }
      await expect(close()).rejects.toThrow(
        change === "legacy opening" ? "unproven ignored output" : "opening record unreadable",
      )
      expect(readFileSync(join(path, "cache/output"), "utf8")).toBe("installed\n")
    } else {
      const relative = change === "edited" ? "cache/output" : "cache/note"
      const note = join(path, relative)
      writeFileSync(note, "author bytes\n")
      await expect(close()).rejects.toThrow(relative)
      expect(readFileSync(note, "utf8")).toBe("author bytes\n")
    }
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${path}\n`)
  })

  /**
   * @failure An older reference calls a target-added submodule removed and advises discarding valid work (26975).
   * @level l2 (real reference history, target gitlink, and env-open materialization)
   * @consumer a caller opening a target whose submodule was added after its reference checkout
   * @testonly none
   */
  it.each(["new path", "replaced file"])(
    "names the adding commit when the reference predates a target submodule (%s)",
    async (pathHistory) => {
      const w = await world(":")
      const beforeAddition = (await w.git(["rev-parse", "HEAD"])).trim()
      if (pathHistory === "replaced file") {
        mkdirSync(join(w.work, "vendor"))
        writeFileSync(join(w.work, "vendor/dependency"), "previous file\n")
        await w.git(["add", "vendor/dependency"])
        await w.git(["commit", "--quiet", "-m", "add file before submodule"])
        await w.git(["rm", "--quiet", "vendor/dependency"])
      }
      await addMaterializedDependency(w)
      const addingCommit = (await w.git(["rev-parse", "HEAD"])).trim()
      const reference = join(w.work, "..", "older-reference")
      await w.git(["clone", "--quiet", w.work, reference])
      await gitIn(reference)(["checkout", "--quiet", "--detach", beforeAddition])
      isolateHome(reference)
      const run = capture(reference)

      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "future-module", "--expires", "1d"], run.io),
      ).not.toBe(0)

      expect(run.stderr()).toMatch(/reference.*predates.*add/isu)
      expect(run.stderr()).toContain("vendor/dependency")
      expect(run.stderr()).toContain(addingCommit.slice(0, 7))
      expect(run.stderr()).toMatch(/retry.*reference.*at or after/isu)
      expect(run.stderr()).not.toContain("was removed")
      expect(run.stderr()).not.toMatch(/re-author/iu)
      expect(existsSync(join(reference, ".bays", "future-module"))).toBe(false)
    },
  )

  /**
   * @failure `yrd env open` read the target's declaration through the strict parser, so a top-level key a
   *          newer queue declares refused every environment on a week-old checkout (27796; 27187 fixed
   *          only `submit`), and the refusal named neither the cause nor the cure. 26121: the warning must
   *          name the reader version and portable guidance to use a current build.
   * @level   l2 (real bare remote, declaration at the target, real retained worktree)
   * @consumer every seat opening an environment from a checkout older than the target's declaration
   * @testonly none
   */
  it("opens when the declaration carries a top-level key this Yrd does not know, warning once", async () => {
    const w = await world(":")
    const declared = readFileSync(join(w.work, ".yrd.yml"), "utf8")
    writeFileSync(join(w.work, ".yrd.yml"), `${declared}futurekey: from a newer queue\n`)
    await w.git(["add", ".yrd.yml"])
    await w.git(["commit", "--quiet", "-m", "declare a key this Yrd does not know"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "newer-key", "--expires", "1d"], run.io)).toBe(0)

    expect(run.stderr()).toContain("futurekey:")
    expect(run.stderr()).toMatch(/this environment's Yrd does not know/iu)
    expect(run.stderr()).toContain(formatYrdRuntimeVersion())
    expect(run.stderr()).toContain("Run with a current build of Yrd to apply it")
    expect(run.stderr().match(/futurekey:/gu)).toHaveLength(1)
    expect(existsSync(join(w.work, ".bays", "newer-key"))).toBe(true)
  })

  /**
   * @failure 28619: `yrd env open` read the target's declaration strictly on `notify:`, so a notify
   *          event the target added refused every bay opened before that Yrd learned the event
   *          (28601's retired-root-written; the Oct 10 `@dev/6` bay). The entry must warn — naming
   *          the entry, the event, and the cure — and the rest of the declaration must load.
   * @level   l2 (real bare remote, declaration at the target, real retained worktree)
   * @consumer every seat opening an environment from a checkout older than the target's declaration
   * @testonly none
   */
  it("opens when the declaration carries a notify event this Yrd does not know, warning once", async () => {
    const w = await world(":")
    const declared = readFileSync(join(w.work, ".yrd.yml"), "utf8")
    writeFileSync(
      join(w.work, ".yrd.yml"),
      `${declared}notify:\n  - submitter:\n      on: [future-ending]\n      run: bun tools/notify.ts\n`,
    )
    await w.git(["add", ".yrd.yml"])
    await w.git(["commit", "--quiet", "-m", "declare a notify event this Yrd does not know"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "newer-notify", "--expires", "1d"], run.io)).toBe(
      0,
    )

    expect(run.stderr()).toContain("submitter: future-ending")
    expect(run.stderr()).toMatch(/this environment's Yrd does not know/iu)
    expect(run.stderr()).toContain(formatYrdRuntimeVersion())
    expect(run.stderr()).toContain("Run with a current build of Yrd to apply it")
    expect(run.stderr().match(/future-ending/gu)).toHaveLength(1)
    expect(existsSync(join(w.work, ".bays", "newer-notify"))).toBe(true)
  })

  /**
   * @failure 29738: `yrd env open --issue <slug>` recorded the caller's spelling in the bind commit
   *          and said nothing about it, so a later commit carrying the canonical issue path refused at
   *          submit with conflicting issue bindings - after a review GO had already been given.
   * @level   l2 (real bare remote and real retained Git worktree)
   * @consumer anyone opening an issue branch and then committing against it
   * @testonly none
   */
  it("announces the key its bind commit records, and that later commits must match it (29738)", async () => {
    const w = await world(":")
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "29738-leaf-slug"], run.io)).toBe(0)

    expect(run.stderr()).toContain("task/29738-leaf-slug is bound to 29738-leaf-slug")
    expect(run.stderr()).toContain("carries the --issue value exactly as given")
    expect(run.stderr()).toMatch(/every later Refs trailer on this branch must spell it exactly that way/iu)
    // The bind commit carries exactly what the caller passed - the asymmetry this line warns about.
    const bound = (await w.git(["log", "-1", "--format=%B", "task/29738-leaf-slug"])).trim()
    expect(bound).toContain("Refs: 29738-leaf-slug")
    // The counter-row: a path that writes no key announces nothing, so the line cannot be read as
    // boilerplate. `--bay` never binds, so this bay carries the 28113 line instead.
    const plain = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "29738-plain", "--expires", "1d"], plain.io),
    ).toBe(0)
    expect(plain.stderr()).toContain("carries no bead id")
    expect(plain.stderr()).not.toContain("is bound to")
    expect(plain.stderr()).not.toContain("spell it exactly that way")
  })

  /**
   * @failure 28133: `yrd env open` cut a fresh environment from refs/remotes/origin/main as the checkout last
   *          fetched it. On 2026-10-08 the 28124 environment sat on b56bbf0d although origin's main had been
   *          feb9af30 for 60 s, so it missed 28123 and needed a git-super merge to repair.
   * @level   l2 (real bare remote advanced by a second clone, real retained worktree)
   * @consumer every seat opening an environment while main moves
   * @testonly none
   */
  it("cuts a fresh environment from origin's head at open time, not from the checkout's last fetch", async () => {
    const w = await world(":")
    const fetched = (await w.git(["rev-parse", "refs/remotes/origin/main"])).trim()
    const peer = join(w.work, "..", "peer")
    await w.git(["clone", "--quiet", join(w.work, "..", "remote.git"), peer])
    const peerGit = gitIn(peer)
    writeFileSync(join(peer, "LANDED"), "a merge that landed after the last fetch\n")
    await peerGit(["add", "LANDED"])
    await peerGit(["-c", "user.email=peer@yrd.test", "-c", "user.name=peer", "commit", "--quiet", "-m", "land"])
    await peerGit(["push", "--quiet", "origin", "main"])
    const landed = (await peerGit(["rev-parse", "HEAD"])).trim()
    expect((await w.git(["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(fetched)
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "fresh-base", "--expires", "1d"], run.io)).toBe(0)

    const bay = join(w.work, ".bays", "fresh-base")
    expect((await gitIn(bay)(["rev-parse", "HEAD"])).trim()).toBe(landed)
    expect(existsSync(join(bay, "LANDED"))).toBe(true)
    expect(run.stderr()).toContain(`cut from main ${landed.slice(0, 12)}`)
  })

  /**
   * @failure `yrd env open` refuses when origin does not answer, so an unreachable remote blocks
   *          every new environment even though the local tracking ref can cut it (28385 area 11,
   *          env-commands.ts:174, ruled by @chief 2026-10-19).
   * @level l2 (a real env open over a git fixture whose origin URL points nowhere, in process)
   * @consumer every seat opening an environment while the remote is down
   * @testonly none
   */
  it("cuts from the local tracking ref with one loud warning when origin does not answer", async () => {
    const w = await world(":")
    // Record refs/remotes/origin/HEAD while origin still answers, so the branch name is read locally.
    await w.git(["remote", "set-head", "origin", "-a"])
    const tracked = (await w.git(["rev-parse", "refs/remotes/origin/main"])).trim()
    await w.git(["remote", "set-url", "origin", join(w.work, "..", "absent-remote.git")])
    const run = capture(w.work)

    const code = await runYrdProcess(
      ["bun", "yrd", "env", "open", "--bay", "origin-down", "--json", "--expires", "1d"],
      run.io,
    )
    expect(code, run.stderr()).toBe(0)

    const result = JSON.parse(run.stdout()) as { base: string; baseSource: string; path: string }
    expect(result.base).toBe(tracked)
    // The acceptance requires the stale-base fact in --json, not only on stderr: a scripted caller
    // that never reads stderr must still see that the base came from the local tracking ref.
    expect(result.baseSource).toBe("tracking")
    expect(run.stderr()).toContain("origin did not answer")
    expect(run.stderr()).toContain("refs/remotes/origin/main")
    expect(run.stderr().split("origin did not answer").length - 1).toBe(1)
    // @cto verdict 93993997: skipping the origin probe must also say that a same-named branch on
    // origin was never asked about, so an existing remote copy was not adopted.
    expect(run.stderr()).toContain("was not asked whether task/origin-down already exists")
    expect(run.stderr()).toContain("was not adopted")
  })

  /**
   * @failure The origin-failure fact and the base-source fact are distinct: when origin ANSWERS but
   *          has no target branch, the base still comes from the tracking ref, and folding that into
   *          "origin unreachable" would skip the remote branch check and miss an existing remote-only
   *          task branch that should be adopted (review2 second REVISE, 2026-10-19).
   * @level l2 (a real env open over a reachable origin with a remote-only task branch, in process)
   * @consumer every env open whose target branch is absent from origin while a task branch exists there
   * @testonly none
   */
  it("still adopts a remote-only task branch when origin answers and the base branch is present", async () => {
    const w = await world(":")
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    const peer = join(w.work, "..", "peer-remote-only")
    await w.git(["clone", "--quiet", join(w.work, "..", "remote.git"), peer])
    const peerGit = gitIn(peer)
    await peerGit(["checkout", "--quiet", "-b", "task/remote-only"])
    writeFileSync(join(peer, "REMOTE"), "a branch that exists only on origin\n")
    await peerGit(["add", "REMOTE"])
    await peerGit(["-c", "user.email=peer@yrd.test", "-c", "user.name=peer", "commit", "--quiet", "-m", "remote only"])
    await peerGit(["push", "--quiet", "origin", "task/remote-only"])
    const remoteTip = (await peerGit(["rev-parse", "HEAD"])).trim()
    // The authoring clone never fetched it, so no local or tracking ref for task/remote-only exists.
    expect((await w.git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/task/remote-only"])).trim()).toBe(
      "",
    )
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "remote-only", "--json", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)

    const result = JSON.parse(run.stdout()) as { base: string; baseSource: string; head: string }
    expect(result.base).toBe(base)
    expect(result.baseSource).toBe("origin")
    // Adoption of the remote-only branch, not a fresh cut at the base.
    expect(result.head).toBe(remoteTip)
    expect(run.stderr()).not.toContain("was not asked whether")
  })

  /**
   * @failure The discriminating case (review2 coverage HOLD): origin ANSWERS and has no base branch,
   *          so the base comes from refs/remotes/origin/main with no origin failure. Reading
   *          "baseSource tracking/local" as "origin unreachable" skips the origin task-branch probe
   *          and silently replaces an existing remote-only branch with a fresh cut. This fixture
   *          removes main at origin while the clone keeps its tracking ref, which is the only state
   *          that separates the measured failure fact from the base-source fact.
   * @level l2 (real bare remote with the base branch deleted, real retained worktree)
   * @consumer every env open whose base branch is gone from origin while a task branch exists there
   * @testonly none
   */
  it("still adopts a remote-only task branch when origin answers but the base branch is absent there", async () => {
    const w = await world(":")
    const tracked = (await w.git(["rev-parse", "refs/remotes/origin/main"])).trim()
    const peer = join(w.work, "..", "peer-remote-only-absent-base")
    await w.git(["clone", "--quiet", join(w.work, "..", "remote.git"), peer])
    const peerGit = gitIn(peer)
    await peerGit(["checkout", "--quiet", "-b", "task/remote-only"])
    writeFileSync(join(peer, "REMOTE"), "a branch that exists only on origin\n")
    await peerGit(["add", "REMOTE"])
    await peerGit(["-c", "user.email=peer@yrd.test", "-c", "user.name=peer", "commit", "--quiet", "-m", "remote only"])
    await peerGit(["push", "--quiet", "origin", "task/remote-only"])
    const remoteTip = (await peerGit(["rev-parse", "HEAD"])).trim()
    // Record origin/HEAD and the tracking ref while origin still answers, exactly like a checkout
    // that fetched before the base branch was removed. Then origin still answers; only main is gone,
    // so the base resolves to "tracking" with NO origin failure - the state the old predicate misread.
    await w.git(["remote", "set-head", "origin", "-a"])
    await gitIn(join(w.work, "..", "remote.git"))(["update-ref", "-d", "refs/heads/main"])
    expect((await w.git(["ls-remote", "--refs", "origin", "refs/heads/main"])).trim()).toBe("")
    expect((await w.git(["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(tracked)
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "remote-only", "--json", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)

    const result = JSON.parse(run.stdout()) as { base: string; baseSource: string; head: string }
    expect(result.base).toBe(tracked)
    expect(result.baseSource).toBe("tracking")
    // Adoption of the remote-only branch, not a fresh cut at the stale base.
    expect(result.head).toBe(remoteTip)
    // Origin answered; nothing may claim it did not, and no skipped-probe notice may appear.
    expect(run.stderr()).not.toContain("origin did not answer")
    expect(run.stderr()).not.toContain("was not asked whether")
  })

  /**
   * @failure A branch opened without --issue carries no bead id, so every retirement path that keys on the
   *          owning issue refuses it as unnameable — and the creator is never told (28113).
   * @level l2 (a real env open over a git fixture, in process)
   * @consumer `yrd env open --bay` callers who should have used `--issue`
   * @testonly none
   */
  it("announces an id-less branch at open, naming the --issue form (28113)", async () => {
    const w = await world("true")
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "fixer-guards-tools", "--expires", "1d"], run.io),
    ).toBe(0)

    expect(run.stderr()).toContain("task/fixer-guards-tools carries no bead id")
    expect(run.stderr()).toContain("--issue <ref>")
    // The path is still what stdout carries; the announce never replaces it.
    expect(run.stdout().trim()).not.toBe("")
  })

  /**
   * @failure The announce must not fire when --issue already named the branch, and must never reach stdout
   *          (scripted callers parse `--json`) (28113).
   * @level l2 (a real env open over a git fixture, in process)
   * @consumer `--json` and `--issue` callers of `yrd env open`
   * @testonly none
   */
  it("stays silent with --issue, and keeps the announce on stderr for --json (28113)", async () => {
    const bound = await world("true")
    const quiet = capture(bound.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "26050"], quiet.io)).toBe(0)
    expect(quiet.stderr()).not.toContain("carries no bead id")

    const probe = await world("true")
    const json = capture(probe.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "probe", "--json", "--expires", "1d"], json.io),
    ).toBe(0)
    expect(JSON.parse(json.stdout())).toMatchObject({ branch: "task/probe", name: "probe" })
    // stdout stays a single JSON object; the announce rides stderr only.
    expect(json.stdout()).not.toContain("carries no bead id")
    expect(json.stderr()).toContain("task/probe carries no bead id")
  })

  /**
   * @failure 21122: Slice 3 MERGED-closed every `--bay` because opened-for-branch
   *          is true by construction; standing homes had no recorded lifetime.
   * @level l2 (a real env open over a git fixture, in process)
   * @consumer seats opening a job or standing environment with `yrd env open`
   * @testonly none
   */
  it("records lifetime job by default and standing with --keep (21122)", async () => {
    const jobWorld = await world("true")
    const job = capture(jobWorld.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "job-life", "--json", "--expires", "1d"], job.io),
      job.stderr(),
    ).toBe(0)
    const jobOpened = JSON.parse(job.stdout()) as { path: string; branch: string; name: string }
    expect(jobOpened).toMatchObject({ branch: "task/job-life", name: "job-life" })
    const jobGitDir = (await gitIn(jobOpened.path)(["rev-parse", "--absolute-git-dir"])).trim()
    expect(JSON.parse(readFileSync(join(jobGitDir, "yrd-open.json"), "utf8"))).toMatchObject({
      version: 1,
      lifetime: "job",
      bay: "job-life",
    })

    const keepWorld = await world("true")
    const keep = capture(keepWorld.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "keep-life", "--keep", "--json", "--expires", "1d"],
        keep.io,
      ),
      keep.stderr(),
    ).toBe(0)
    const keepOpened = JSON.parse(keep.stdout()) as { path: string }
    const keepGitDir = (await gitIn(keepOpened.path)(["rev-parse", "--absolute-git-dir"])).trim()
    expect(JSON.parse(readFileSync(join(keepGitDir, "yrd-open.json"), "utf8"))).toMatchObject({
      version: 1,
      lifetime: "standing",
      bay: "keep-life",
    })
  })

  // A bead nested under another opens task/<parent>/<leaf> beside task/<parent>, and git stores a branch as a path,
  // so the raw refusal named neither cause nor way out (@dev/fixer, 25850 beside 25843, 2026-09-25).
  it("refuses a branch beneath an existing branch and names --bay", async () => {
    const w = await world(":")
    await w.git(["branch", "task/parent"])
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "parent/child", "--issue", "parent/child"], run.io),
    ).not.toBe(0)

    expect(run.stderr()).toContain("task/parent/child")
    expect(run.stderr()).toContain("task/parent")
    expect(run.stderr()).toContain("--bay <name> --issue parent/child")
    expect(existsSync(join(w.work, ".bays", "parent/child"))).toBe(false)
  })

  /**
   * @failure A child issue's implicit branch was nested below its parent's remote branch, so its first submit failed.
   * @level l2 (real remote, worktree, and queue submission)
   * @consumer a seat opening and submitting a child issue without a manual branch rename
   */
  it("opens a child on a flat branch and submits beside its remote-only parent branch", async () => {
    const w = await world(":")
    const target = (await w.git(["rev-parse", "HEAD"])).trim()
    const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("test target lost .yrd.yml")
    await createEventQueue(
      createEventStore(w.work, "origin", gitIn(w.work).selection),
      "main",
      target,
      config,
      new Date(),
    )
    await w.git(["push", "--quiet", "origin", "HEAD:refs/heads/task/parent"])
    expect((await w.git(["for-each-ref", "--format=%(refname)", "refs/heads/task/parent"])).trim()).toBe("")

    const opened = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "parent/child", "--json"], opened.io),
      opened.stderr(),
    ).toBe(0)
    const bay = join(w.work, ".bays", "child")
    expect(JSON.parse(opened.stdout())).toMatchObject({ path: bay, branch: "task/child" })
    expect((await gitIn(bay)(["log", "-1", "--format=%(trailers:key=Refs,valueonly)"])).trim()).toBe("parent/child")

    const submitted = capture(bay)
    expect(
      await runYrdProcess(["bun", "yrd", "submit", "--queue", "main", "--json"], submitted.io),
      submitted.stderr(),
    ).toBe(0)
    const receipt = JSON.parse(submitted.stdout()) as { requested: true; branch: string; head: string }
    expect(receipt).toMatchObject({ requested: true, branch: "task/child" })
    expect((await w.git(["ls-remote", "--heads", "origin", "refs/heads/task/child"])).trim()).toBe("")
    // The queue publishes the flat child and may retire its branch after merging.
    const consumed = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "queue", "run", "--queue", "main", "--json"], consumed.io),
      consumed.stderr(),
    ).toBe(0)
    expect(
      await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", "task/child"),
      consumed.stdout() + consumed.stderr(),
    ).toMatchObject({ commit: receipt.head, status: "merged" })
    expect((await w.git(["ls-remote", "--heads", "origin", "refs/heads/task/parent"])).trim()).toContain(
      "refs/heads/task/parent",
    )
  })

  it.each(["local", "remote"])(
    "adopts an existing %s nested issue branch before choosing a flat name",
    async (source) => {
      const w = await world(":")
      await w.git(["checkout", "--quiet", "-b", "task/parent/child"])
      writeFileSync(join(w.work, "retained.txt"), "keep nested work\n")
      await w.git(["add", "retained.txt"])
      await w.git(["commit", "--quiet", "-m", "nested issue work\n\nRefs: parent/child"])
      if (source === "remote") await w.git(["push", "--quiet", "origin", "task/parent/child"])
      await w.git(["checkout", "--quiet", "main"])
      const cwd = source === "local" ? w.work : join(w.work, "..", "nested-resumer")
      if (source === "remote") {
        const remote = (await w.git(["remote", "get-url", "origin"])).trim()
        await w.git(["clone", "--quiet", "--branch", "main", "--single-branch", remote, cwd])
        await gitIn(cwd)(["config", "user.email", "env-open@yrd.test"])
        await gitIn(cwd)(["config", "user.name", "yrd"])
      }
      const run = capture(cwd)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "parent/child", "--json"], run.io),
        run.stderr(),
      ).toBe(0)
      expect(JSON.parse(run.stdout())).toMatchObject({ branch: "task/parent/child" })
      const bay = join(isolateHome(w.work), "parent/child")
      expect(readFileSync(join(bay, "retained.txt"), "utf8")).toBe("keep nested work\n")
      expect((await w.git(["for-each-ref", "--format=%(refname)", "refs/heads/task/child"])).trim()).toBe("")
    },
  )

  it("names the holder and --bay when two issues share a flat leaf", async () => {
    const w = await world("touch setup-ran.txt")
    await w.git(["checkout", "--quiet", "-b", "task/child"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind other child\n\nRefs: other/child"])
    await w.git(["checkout", "--quiet", "main"])
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "parent/child"], run.io)).toBe(2)
    expect(run.stderr()).toContain("parent/child")
    expect(run.stderr()).toContain("other/child")
    expect(run.stderr()).toContain("--bay <name>")
    expect(existsSync(join(w.work, ".bays", "child", "setup-ran.txt"))).toBe(false)
  })

  it("runs the target's declared setup after materialization", async () => {
    const w = await world("test -f vendor/dependency/READY && printf '%s\\n' \"$YRD_REPO\" > setup-ready.txt")
    await addMaterializedDependency(w)
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "ready", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)

    const bay = join(w.work, ".bays", "ready")
    expect(run.stdout().trim()).toBe(bay)
    expect(run.stderr()).toContain("cut from")
    expect(run.stderr()).not.toMatch(/^ready: reused /mu)
    expect(readFileSync(join(bay, "setup-ready.txt"), "utf8")).toBe(`${bay}\n`)
    expect((await gitIn(bay)(["branch", "--show-current"])).trim()).toBe("task/ready")
  })

  it("opens from clean and makes the declared root typecheck runnable without a hand install", async () => {
    const w = await world("test ! -x node_modules/.bin/fixture-typecheck && bun install --frozen-lockfile")
    const dependency = join(w.work, "fixture-typecheck")
    mkdirSync(dependency)
    writeFileSync(
      join(w.work, "package.json"),
      JSON.stringify({
        name: "clean-bay-typecheck",
        private: true,
        scripts: { typecheck: "fixture-typecheck --noEmit" },
        devDependencies: { "fixture-typecheck": "file:./fixture-typecheck" },
      }),
    )
    writeFileSync(
      join(dependency, "package.json"),
      JSON.stringify({ name: "fixture-typecheck", version: "1.0.0", bin: { "fixture-typecheck": "bin.js" } }),
    )
    writeFileSync(join(dependency, "bin.js"), '#!/usr/bin/env bun\nconsole.log("declared root typecheck ran")\n')
    chmodSync(join(dependency, "bin.js"), 0o755)
    const locked = await command(w.work, ["bun", "install"])
    expect(locked, locked.stderr).toMatchObject({ exit: 0 })
    rmSync(join(w.work, "node_modules"), { force: true, recursive: true })
    expect(existsSync(join(w.work, "node_modules"))).toBe(false)
    await w.git(["add", "package.json", "bun.lock", "fixture-typecheck"])
    await w.git(["commit", "--quiet", "-m", "declare root typecheck dependency"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "typecheck-ready", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)

    const bay = join(w.work, ".bays", "typecheck-ready")
    const typecheck = await command(bay, ["bun", "run", "typecheck"])
    expect(typecheck, typecheck.stderr).toMatchObject({ exit: 0 })
    expect(typecheck.stdout).toContain("declared root typecheck ran")
  })

  /**
   * @failure Retained branches were reported as starting at the requested target, with no reuse notice.
   * @level l2 (real retained branch through CLI output and setup)
   * @consumer seats resuming work through environment opening
   */
  it.each([
    { selector: "--bay", diverged: true },
    { selector: "--issue", diverged: true },
    { selector: "--bay", diverged: false },
    { selector: "--issue", diverged: false },
  ])(
    "$selector preserves a reopened branch and derives setup's tree (diverged=$diverged)",
    async ({ selector, diverged }) => {
      const w = await world('printf \'%s\\n%s\\n\' "$YRD_BASE_SHA" "$YRD_CANDIDATE_SHA" > setup-tree.txt')
      const mergeBase = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["checkout", "--quiet", "-b", "task/reopened"])
      if (diverged) {
        writeFileSync(join(w.work, "branch.txt"), "branch change\n")
        await w.git(["add", "branch.txt"])
        await w.git(["commit", "--quiet", "-m", "change on retained branch"])
      }
      const candidate = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["checkout", "--quiet", "main"])
      if (diverged) {
        writeFileSync(join(w.work, "main.txt"), "target change\n")
        await w.git(["add", "main.txt"])
        await w.git(["commit", "--quiet", "-m", "advance target"])
      }
      await w.git(["push", "--quiet", "origin", "main"])
      const target = (await w.git(["rev-parse", "main"])).trim()
      const run = capture(w.work)

      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", selector, "reopened", "--json", "--expires", "1d"], run.io),
        run.stderr(),
      ).toBe(0)

      const bay = join(w.work, ".bays", "reopened")
      const openedGit = gitIn(bay)
      const opened = (await openedGit(["rev-parse", "HEAD"])).trim()
      // `base` is the REQUESTED base (the target), not the reused branch's head: the head is `head` (27165).
      expect.soft(JSON.parse(run.stdout())).toMatchObject({ base: target, head: opened })
      expect.soft(run.stderr()).toContain("reused local")
      expect.soft(run.stderr()).toContain("task/reopened")
      expect.soft(run.stderr()).toContain(candidate)
      expect.soft(run.stderr()).toContain(target)
      if (selector === "--issue") {
        expect((await openedGit(["rev-parse", "HEAD^"])).trim()).toBe(candidate)
        expect((await openedGit(["rev-parse", "HEAD^{tree}"])).trim()).toBe(
          (await w.git(["rev-parse", `${candidate}^{tree}`])).trim(),
        )
        expect(await openedGit(["log", "-1", "--format=%B"])).toContain("Refs: reopened")
      } else expect(opened).toBe(candidate)
      expect(readFileSync(join(bay, "setup-tree.txt"), "utf8")).toBe(`${mergeBase}\n${opened}\n`)

      await w.git(["worktree", "remove", "--force", bay])
      const reopened = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", selector, "reopened", "--expires", "1d"], reopened.io),
        reopened.stderr(),
      ).toBe(0)
      expect.soft(reopened.stderr()).toContain("reused local")
      expect.soft(reopened.stderr()).toContain(opened)
      expect.soft(reopened.stderr()).toContain(target)
      expect((await gitIn(bay)(["rev-parse", "HEAD"])).trim()).toBe(opened)
      expect(readFileSync(join(bay, "setup-tree.txt"), "utf8")).toBe(`${mergeBase}\n${opened}\n`)
    },
  )

  /**
   * @failure Workspace consumers cannot distinguish a freshly created branch from an equal-SHA adopted branch.
   * @level l2 (public provision result from a real Git workspace)
   * @consumer the CLI consuming the workspace's adoption decision
   * @testonly none
   */
  it("reports fresh adoption from the public workspace decision", async () => {
    const w = await world("true")
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    await using process = createProcess({ cwd: w.work })
    const workspace = await createGitWorkspace({ repo: w.work, baysRoot: isolateHome(w.work), process })
    const result = await workspace.provision({ bay: "fresh", name: "fresh", branch: "task/fresh", base })
    expect(result).toMatchObject({
      conclusion: "success",
      output: { adoption: "fresh", headSha: base, baseSha: base },
    })
  })

  /**
   * @failure Adopting origin's branch wrote its upstream (and git-super's submodule settings) into the config every
   *          worktree shares; a sandboxed seat cannot write that file, so env open failed (hh#44466).
   * @level l2 (real clone, remote-tracking branch, materialized submodule, worktree config)
   * @consumer yrd env open adopting a tracking branch; `git super pull` reading its upstream
   * @testonly none
   */
  it("adopts a tracking branch with its upstream in the environment's own config, the shared config byte-identical", async () => {
    const w = await world("true")
    await addMaterializedDependency(w)
    await w.git(["config", "extensions.worktreeConfig", "true"])
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["push", "--quiet", "origin", "HEAD:refs/heads/task/tracked"])
    await w.git(["fetch", "--quiet", "origin"])
    const shared = join(w.work, ".git", "config")
    const before = readFileSync(shared, "utf8")
    await using process = createProcess({ cwd: w.work })
    const workspace = await createGitWorkspace({ repo: w.work, baysRoot: isolateHome(w.work), process })

    const result = await workspace.provision({ bay: "tracked", name: "tracked", branch: "task/tracked", base })

    expect(result).toMatchObject({ conclusion: "success", output: { adoption: "tracking", headSha: base } })
    expect(readFileSync(shared, "utf8")).toBe(before)
    const bay = gitIn(join(isolateHome(w.work), "tracked"))
    expect((await bay(["symbolic-ref", "HEAD"])).trim()).toBe("refs/heads/task/tracked")
    expect((await bay(["rev-parse", "--abbrev-ref", "@{upstream}"])).trim()).toBe("origin/task/tracked")
    expect((await bay(["config", "--worktree", "--get", "branch.task/tracked.merge"])).trim()).toBe(
      "refs/heads/task/tracked",
    )
    expect((await bay(["config", "--worktree", "--get", "submodule.alternateLocation"])).trim()).toBe("superproject")
  })

  /**
   * @failure A branch a seat made in its environment from a remote-tracking ref (`git branch X origin/main`) wrote
   *          branch.X.remote/merge into the config every worktree shares (branch.autoSetupMerge defaults on): seen in
   *          shared main's .git/config on 2026-12-11, and under the read-only grant the same command exits 1 on
   *          config.lock (hh#43896 2c, witness b1).
   * @level l2 (real clone, fresh env open, then plain git in the environment)
   * @consumer every seat that branches from origin/main inside a yrd environment
   * @testonly none
   */
  it("a branch made in the environment from origin/main writes no tracking into the shared config (hh#43896)", async () => {
    const w = await world("true")
    await addMaterializedDependency(w)
    await w.git(["config", "extensions.worktreeConfig", "true"])
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["fetch", "--quiet", "origin"])
    const shared = join(w.work, ".git", "config")
    const before = readFileSync(shared, "utf8")
    await using process = createProcess({ cwd: w.work })
    const workspace = await createGitWorkspace({ repo: w.work, baysRoot: isolateHome(w.work), process })

    const result = await workspace.provision({ bay: "fresh", name: "fresh", branch: "task/fresh", base })
    expect(result).toMatchObject({ conclusion: "success", output: { adoption: "fresh" } })
    const bay = gitIn(join(isolateHome(w.work), "fresh"))
    await bay(["branch", "probe/from-origin", "origin/main"])
    await bay(["switch", "--quiet", "-c", "probe/switched", "origin/main"])

    expect(readFileSync(shared, "utf8")).toBe(before)
    expect(readFileSync(shared, "utf8")).not.toMatch(/\[branch "probe\//u)
    expect((await bay(["config", "--worktree", "--get", "branch.autoSetupMerge"])).trim()).toBe("false")
  })

  /**
   * @failure branch.autoSetupMerge=false was written only when an environment was provisioned, so an environment
   *          opened before that change kept the default, and `git branch X origin/main` there still wrote the shared
   *          config (@cto pmr-1211-K LOW-3).
   * @level l2 (real clone, an environment registered the old way, then `yrd env open` of another)
   * @consumer every environment opened before the hh#43896 2c pin
   * @testonly none
   */
  it("env open writes autoSetupMerge=false into an older environment that lacks it (hh#43896)", async () => {
    const w = await world("true")
    await w.git(["config", "extensions.worktreeConfig", "true"])
    await w.git(["fetch", "--quiet", "origin"])
    const old = join(isolateHome(w.work), "older")
    await w.git(["worktree", "add", "--quiet", "--detach", old, "HEAD"])
    const kept = join(isolateHome(w.work), "kept")
    await w.git(["worktree", "add", "--quiet", "--detach", kept, "HEAD"])
    await gitIn(kept)(["config", "--worktree", "branch.autoSetupMerge", "true"])
    const shared = join(w.work, ".git", "config")
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "newer", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)

    const older = gitIn(old)
    expect((await older(["config", "--worktree", "--get", "branch.autoSetupMerge"])).trim()).toBe("false")
    expect((await gitIn(kept)(["config", "--worktree", "--get", "branch.autoSetupMerge"])).trim()).toBe("true")
    expect(run.stderr()).toContain(`${old}: set branch.autoSetupMerge=false`)
    const before = readFileSync(shared, "utf8")
    await older(["branch", "probe/from-origin", "origin/main"])
    expect(readFileSync(shared, "utf8")).toBe(before)
  })

  it("binds a fresh issue before setup and reports the exact binding head", async () => {
    const w = await world("printf '%s\\n' \"$YRD_CANDIDATE_SHA\" > setup-head.txt")
    const before = (await w.git(["rev-parse", "HEAD"])).trim()
    const tree = (await w.git(["rev-parse", "HEAD^{tree}"])).trim()
    const run = capture(w.work)
    const issue = "@i/work/24472-bind-work"

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "binding", "--issue", issue, "--json"], run.io),
      run.stderr(),
    ).toBe(0)

    const bay = join(w.work, ".bays", "binding")
    const opened = gitIn(bay)
    const head = (await opened(["rev-parse", "HEAD"])).trim()
    expect(head).not.toBe(before)
    expect((await opened(["rev-parse", "HEAD^"])).trim()).toBe(before)
    expect((await opened(["rev-parse", "HEAD^{tree}"])).trim()).toBe(tree)
    expect((await opened(["log", "-1", "--format=%(trailers:key=Refs,valueonly)"])).trim()).toBe(issue)
    expect(JSON.parse(run.stdout())).toEqual({
      base: before,
      baseSource: "origin",
      path: bay,
      head,
      branch: "task/binding",
      name: "binding",
    })
    expect(run.stderr()).not.toMatch(/^binding: reused /mu)
    expect(readFileSync(join(bay, "setup-head.txt"), "utf8")).toBe(`${head}\n`)
  })

  it("binds the opaque issue without invoking a failing display provider", async () => {
    const w = await world("true")
    writeFileSync(
      join(w.work, ".yrd.yml"),
      `issuesProvider: {read: ${JSON.stringify(["sh", "-c", "exit 99", "display", "<key>"])}}\n`,
    )
    await w.git(["add", ".yrd.yml"])
    await w.git(["commit", "--quiet", "-m", "declare issue resolver"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "canonical", "--issue", "26050"], run.io),
      run.stderr(),
    ).toBe(0)
    const opened = gitIn(join(w.work, ".bays", "canonical"))
    expect((await opened(["log", "-1", "--format=%(trailers:key=Refs,valueonly)"])).trim()).toBe("26050")
  })

  it("refuses a conflicting binding before setup and retains the actual environment", async () => {
    const w = await world("touch setup-ran.txt")
    await w.git(["checkout", "--quiet", "-b", "task/requested"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind prior work\n\nRefs: other-issue"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "requested"], run.io)).toBe(2)

    const bay = join(w.work, ".bays", "requested")
    expect(existsSync(bay)).toBe(true)
    expect((await gitIn(bay)(["rev-parse", "HEAD"])).trim()).toBe(head)
    expect(existsSync(join(bay, "setup-ran.txt"))).toBe(false)
    expect(run.stdout()).toBe("")
    expect(run.stderr()).toContain(bay)
    expect(run.stderr()).toContain("requested")
    expect(run.stderr()).toContain("other-issue")
    expect(run.stderr()).toContain(head)
  })

  it("refuses an issue with a detached commit before provisioning", async () => {
    const w = await world("true")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const registrations = await w.git(["worktree", "list", "--porcelain"])
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", head, "--issue", "detached"], run.io)).toBe(2)

    expect(await w.git(["worktree", "list", "--porcelain"])).toBe(registrations)
    expect(run.stderr()).toMatch(/detached.*--issue|--issue.*detached/u)
    expect(run.stdout()).toBe("")
  })

  /**
   * @failure Tracking or remote-only issue branches were refused or replaced by the base, losing retained work.
   * @level l2 (real remote and Git worktree through the CLI)
   * @consumer seats resuming existing branches with `yrd env open --issue` or `--bay`
   */
  it.each([
    { source: "tracking", selector: "--issue" },
    { source: "remote", selector: "--issue" },
    { source: "remote", selector: "--bay" },
  ])("$selector adopts an existing $source branch without dropping its commits", async ({ source, selector }) => {
    const w = await world("true")
    const target = (await w.git(["rev-parse", "main"])).trim()
    await w.git(["checkout", "--quiet", "-b", "task/resume"])
    writeFileSync(join(w.work, "retained.txt"), "keep this work\n")
    await w.git(["add", "retained.txt"])
    await w.git(["commit", "--quiet", "-m", "work to resume"])
    await w.git(["push", "--quiet", "origin", "task/resume"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const remote = (await w.git(["remote", "get-url", "origin"])).trim()
    const resumer = join(w.work, "..", "resumer")
    await w.git([
      "clone",
      "--quiet",
      "--branch",
      "main",
      ...(source === "remote" ? ["--single-branch"] : []),
      remote,
      resumer,
    ])
    await gitIn(resumer)(["config", "user.email", "env-open@yrd.test"])
    await gitIn(resumer)(["config", "user.name", "yrd"])
    const run = capture(resumer)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", selector, "resume", "--json", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)

    const path = join(isolateHome(w.work), "resume")
    const opened = (await gitIn(path)(["rev-parse", "HEAD"])).trim()
    // `base` is the REQUESTED base (the target); the resumed branch's head is reported as `head` (27165).
    expect.soft(JSON.parse(run.stdout())).toMatchObject({ base: target, branch: "task/resume", head: opened, path })
    expect.soft(run.stderr()).toContain(`reused ${source}`)
    expect.soft(run.stderr()).toContain("task/resume")
    expect.soft(run.stderr()).toContain(head)
    expect.soft(run.stderr()).toContain(target)
    if (selector === "--issue") expect((await gitIn(path)(["rev-parse", "HEAD^"])).trim()).toBe(head)
    else expect(opened).toBe(head)
    expect(readFileSync(join(path, "retained.txt"), "utf8")).toBe("keep this work\n")
  })

  /**
   * @failure An implicit --issue open chose task/<issue> despite a different live branch holding the issue's binding.
   * @level l2 (real Git history, origin and worktree through the CLI)
   * @consumer operators resuming retained work by recorded issue rather than by branch name
   */
  it.each(["tracking", "remote-only"])("adopts a renamed branch with a binding below its %s tip", async (source) => {
    const w = await world("true")
    const base = (await w.git(["rev-parse", "main"])).trim()
    const branch = "task/renamed-existing-work"
    const issue = "opaque-resumable-issue"
    await w.git(["checkout", "--quiet", "-b", branch])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind retained work", "-m", `Refs: ${issue}`])
    writeFileSync(join(w.work, "retained.txt"), "keep this work\n")
    await w.git(["add", "retained.txt"])
    await w.git(["commit", "--quiet", "-m", "continue work without another trailer"])
    const retained = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["push", "--quiet", "origin", branch])
    const remote = (await w.git(["remote", "get-url", "origin"])).trim()
    const resumer = join(w.work, "..", "resumer")
    await w.git([
      "clone",
      "--quiet",
      "--branch",
      "main",
      ...(source === "remote-only" ? ["--single-branch"] : []),
      remote,
      resumer,
    ])
    const run = capture(resumer)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", issue, "--json"], run.io), run.stderr()).toBe(0)
    const path = join(isolateHome(w.work), "renamed-existing-work")
    expect(JSON.parse(run.stdout())).toMatchObject({ base, branch, head: retained, path })
    expect(readFileSync(join(path, "retained.txt"), "utf8")).toBe("keep this work\n")
    expect((await gitIn(resumer)(["for-each-ref", `refs/heads/task/${issue}`])).trim()).toBe("")
  })

  /**
   * @failure Occupied issue branches reported claim provenance instead of their actual Git worktree holder.
   * @level l2 (real occupied Git worktree through the CLI)
   * @consumer seats resolving an occupied branch after `yrd env open --issue` refuses
   */
  it("refuses an occupied branch and names its existing worktree with a supported command", async () => {
    const w = await world("true")
    const occupied = join(w.work, "..", "incumbent")
    await w.git(["worktree", "add", "--quiet", "-b", "task/occupied", occupied])
    const head = (await gitIn(occupied)(["rev-parse", "HEAD"])).trim()
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "occupied"], run.io), run.stderr()).toBe(2)

    expect(run.stderr()).toContain(occupied)
    expect(run.stderr()).toContain("git worktree list --porcelain")
    expect(run.stderr()).not.toMatch(/claim's draft|bay open/u)
    expect(existsSync(join(w.work, ".bays", "occupied"))).toBe(false)
    expect((await gitIn(occupied)(["rev-parse", "HEAD"])).trim()).toBe(head)
  })

  it("removes a half-made environment whose submodules could not be materialized, and says so (hh 25976)", async () => {
    // A failed materialization left the worktree and its branch behind, so the same open refused next time with
    // "workspace path already exists" and the half-made tree (no submodules, no dependencies) looked usable.
    const w = await world("true")
    await addMaterializedDependency(w)
    // Pin the dependency to a commit no store and no remote has: materialization must fail.
    const missing = "0123456789abcdef0123456789abcdef01234567"
    await w.git(["update-index", "--cacheinfo", `160000,${missing},vendor/dependency`])
    await w.git(["commit", "--quiet", "-m", "pin a commit that exists nowhere"])
    await w.git(["push", "--quiet", "origin", "main"])
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "half-made", "--expires", "1d"], run.io),
    ).not.toBe(0)

    const bay = join(w.work, ".bays", "half-made")
    expect(existsSync(bay), `the half-made bay is removed:\n${run.stderr()}`).toBe(false)
    expect(await w.git(["worktree", "list", "--porcelain"])).not.toContain(bay)
    expect((await w.git(["branch", "--list", "task/half-made"])).trim()).toBe("")
    expect(run.stderr()).toContain("could not open environment 'half-made'")
    expect(run.stderr()).toContain(`removed the half-made environment ${bay}`)
  })

  /**
   * @failure A failed open's rollback deleted the branch it had created, and that delete needs the repository's
   *          packed-refs.lock: under the seat sandbox (or any held lock) the delete was refused and the new branch
   *          was left behind (43896 2a, hh#44466).
   * @level l2 (real clone, held packed-refs.lock, failed materialization through the CLI)
   * @consumer a seat whose env open fails partway
   * @testonly none
   */
  it("a failed open leaves no branch and no worktree admin dir even when refs cannot be deleted (hh#44466)", async () => {
    const w = await world("true")
    await addMaterializedDependency(w)
    const missing = "0123456789abcdef0123456789abcdef01234567"
    await w.git(["update-index", "--cacheinfo", `160000,${missing},vendor/dependency`])
    await w.git(["commit", "--quiet", "-m", "pin a commit that exists nowhere"])
    await w.git(["push", "--quiet", "origin", "main"])
    // What the sandbox refuses: the root packed-refs.lock that every ref delete takes.
    const packedRefsLock = join(w.work, ".git", "packed-refs.lock")
    writeFileSync(packedRefsLock, "")
    const run = capture(w.work)

    try {
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "refused", "--expires", "1d"], run.io),
      ).not.toBe(0)
    } finally {
      rmSync(packedRefsLock, { force: true })
    }

    const bay = join(w.work, ".bays", "refused")
    expect(existsSync(bay), run.stderr()).toBe(false)
    expect(existsSync(join(w.work, ".git", "worktrees", "refused")), run.stderr()).toBe(false)
    expect((await w.git(["branch", "--list", "task/refused"])).trim(), run.stderr()).toBe("")
    expect(run.stderr()).toContain(`removed the half-made environment ${bay}`)
  })

  // The undo removes only what the failed open made. Each guard below protects work from deletion, and without
  // these rows either could be removed with every other row still green (review2 600c75f0, probes 1 and 2).
  it("a failed open of an existing branch keeps the branch and its unpushed commit (hh 25976)", async () => {
    const w = await world("true")
    await addMaterializedDependency(w)
    const missing = "0123456789abcdef0123456789abcdef01234567"
    await w.git(["update-index", "--cacheinfo", `160000,${missing},vendor/dependency`])
    await w.git(["commit", "--quiet", "-m", "pin a commit that exists nowhere"])
    await w.git(["push", "--quiet", "origin", "main"])
    await w.git(["checkout", "--quiet", "-b", "task/kept"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "unpushed work on an existing branch"])
    const kept = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "kept", "--expires", "1d"], run.io)).not.toBe(0)

    const bay = join(w.work, ".bays", "kept")
    expect(existsSync(bay), `the half-made bay is removed:\n${run.stderr()}`).toBe(false)
    expect((await w.git(["rev-parse", "--verify", "refs/heads/task/kept"])).trim(), run.stderr()).toBe(kept)
    expect(run.stderr()).not.toContain("deleted refs/heads/task/kept")
  })

  it.each([true, false])(
    "names the continuation or unmerged work for an existing clean environment (merged=%s, hh 27720)",
    async (merged) => {
      const w = await world("true")
      const name = "reopened's-work"
      const first = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", name, "--expires", "1d"], first.io),
        first.stderr(),
      ).toBe(0)
      const bay = join(w.work, ".bays", name)
      const tree = gitIn(bay)
      writeFileSync(join(bay, "preserved.txt"), "existing work\n")
      await tree(["add", "preserved.txt"])
      await tree(["commit", "--quiet", "-m", "named existing work"])
      const head = (await tree(["rev-parse", "HEAD"])).trim()
      if (merged) await w.git(["merge", "--quiet", "--no-ff", `task/${name}`, "-m", "merge existing work"])
      await w.git(["commit", "--quiet", "--allow-empty", "-m", "advance requested base"])
      await w.git(["push", "--quiet", "origin", "main"])
      const second = capture(w.work)
      const commands: { argv: readonly string[]; cwd: string; recipe: string }[] = []
      second.io.formatYrdCommand = (argv, cwd) => {
        const recipe = `cd ${shellQuote(cwd)} && ${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dirname, "../../../bin/yrd.ts"))} ${argv.map(shellQuote).join(" ")}`
        commands.push({ argv, cwd, recipe })
        return recipe
      }
      const reopenArgs = ["env", "open", "--bay", name, "--issue", name, "--hold", "hold's reason", "--keep", "--json"]
      expect(await runYrdProcess(["bun", "yrd", ...reopenArgs], second.io)).toBe(2)
      expect(second.stderr()).toContain(bay)
      if (merged) {
        // Prior assertions used handwritten dispatches, so a stale executable or cwd in the printed recipe escaped them.
        expect(commands.map(({ argv, cwd }) => ({ argv, cwd }))).toEqual([
          { argv: ["env", "close", bay], cwd: w.work },
          { argv: reopenArgs, cwd: w.work },
        ])
        const recipe = `${commands[0]!.recipe} && ${commands[1]!.recipe}`
        expect(second.stderr()).toContain(recipe)
        expect(second.stderr()).toContain("close must finish before reopening")
        expect(second.stderr()).toContain("queued, not closed")
        const remote = gitIn(join(dirname(w.work), "remote.git"))
        const refs = await remote(["for-each-ref", "--format=%(refname) %(objectname)"])
        const continued = await command(dirname(w.work), ["/bin/sh", "-c", recipe])
        if (continued.stderr.includes("queued, not closed")) {
          // 31807: a queued close exits 0, so the recipe's `&&` goes on to the reopen, which
          // refuses because the environment is still there. The pair therefore exits 2, and
          // nothing was removed.
          expect(continued.exit, continued.stderr).toBe(2)
          expect(continued.stderr).toContain("queued request")
          expect(continued.stderr).not.toContain("reused local")
          expect((await tree(["rev-parse", "HEAD"])).trim()).toBe(head)
          const close = capture(w.work)
          expect(await runYrdProcess(["bun", "yrd", "env", "close", bay, "--json"], close.io), close.stderr()).toBe(0)
          expect(JSON.parse(close.stdout())).not.toMatchObject({ queued: true })
          const reopened = capture(w.work)
          expect(await runYrdProcess(["bun", "yrd", ...reopenArgs], reopened.io), reopened.stderr()).toBe(0)
          expect(reopened.stderr()).toContain("reused local")
        } else {
          expect(continued.exit, continued.stderr).toBe(0)
          expect(continued.stderr).toContain("reused local")
          expect(
            JSON.parse(
              continued.stdout
                .split("\n")
                .filter((line) => line.startsWith("{"))
                .at(-1) ?? "null",
            ),
          ).toMatchObject({ path: bay })
        }
        expect(await remote(["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(refs)
      } else {
        expect(second.stderr()).toContain("unmerged")
        expect(second.stderr()).toContain("named existing work")
        expect(commands).toEqual([])
        expect(second.stderr()).not.toContain("yrd env close")
        expect((await tree(["rev-parse", "HEAD"])).trim()).toBe(head)
      }
      expect(readFileSync(join(bay, "preserved.txt"), "utf8")).toBe("existing work\n")
    },
  )

  it("a second open of a live bay is refused and leaves the environment and its uncommitted file (hh 25976)", async () => {
    const w = await world("true")
    const first = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "live", "--expires", "1d"], first.io),
      first.stderr(),
    ).toBe(0)
    const bay = join(w.work, ".bays", "live")
    writeFileSync(join(bay, "uncommitted.txt"), "work in progress\n")
    const second = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "live", "--expires", "1d"], second.io)).not.toBe(
      0,
    )

    expect(existsSync(join(bay, "uncommitted.txt")), second.stderr()).toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(bay)
    expect(second.stderr()).not.toContain("removed the half-made environment")
    expect(second.stderr()).toContain("uncommitted.txt")
    expect(second.stderr()).not.toContain("yrd env close")
  })

  it("keeps a failed environment and reports its command and output", async () => {
    const command = "printf 'setup exploded\\n' >&2; exit 23"
    const w = await world(command)
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "broken", "--expires", "1d"], run.io)).toBe(2)

    const bay = join(w.work, ".bays", "broken")
    expect(run.stdout()).toBe("")
    expect(existsSync(bay)).toBe(true)
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(bay)
    expect((await gitIn(bay)(["branch", "--show-current"])).trim()).toBe("task/broken")
    expect(run.stderr()).toContain(command)
    expect(run.stderr()).toContain("exit 23")
    expect(run.stderr()).toContain("exit 23 is not a verdict")
    expect(run.stderr()).toContain("setup exploded")
    expect(run.stderr()).toContain(bay)
  })

  /** @failure 29385: a required hold reason consumed --json, recording the flag as custody text.
   * @level l2 @consumer callers combining a manual environment hold with structured output
   * Existing explicit-hold and plain-open rows do not exercise an omitted hold reason.
   */
  it.each([
    { label: "bare hold", args: ["--hold"], reason: "manual", json: false },
    { label: "hold followed by JSON", args: ["--hold", "--json"], reason: "manual", json: true },
    {
      label: "explicit reason and JSON",
      args: ["--hold", "until review", "--json"],
      reason: "until review",
      json: true,
    },
  ])("supports a hold without consuming following flags: $label", async ({ args, reason, json }) => {
    const w = await world(":")
    const opened = capture(w.work)
    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "hold-options", ...args, "--expires", "1d"],
        opened.io,
      ),
      opened.stderr(),
    ).toBe(0)

    const path = join(w.work, ".bays", "hold-options")
    const listed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io)).toBe(0)
    const heldRows = JSON.parse(listed.stdout()) as { environments: { path: string; hold: string | null }[] }
    expect(heldRows.environments).toContainEqual(expect.objectContaining({ path, hold: reason }))
    if (json) expect(JSON.parse(opened.stdout())).toMatchObject({ path })
  })

  /** @failure 25957: a retained environment could not state that it must outlive idleness.
   * @level l2 @consumer seats holding an environment across sessions
   */
  it("keeps a requested hold when setup fails and shows why close refuses", async () => {
    const w = await world("exit 23")
    const reason = "@dev/5 25957 until review"
    const opened = capture(w.work)

    expect(
      await runYrdProcess(
        ["bun", "yrd", "env", "open", "--bay", "held", "--hold", reason, "--expires", "1d"],
        opened.io,
      ),
    ).toBe(2)

    const path = join(w.work, ".bays", "held")
    expect(existsSync(path)).toBe(true)
    const admin = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    expect(readEnvOpenRecord(admin)).toMatchObject({ status: "recorded" })
    expect(readEnvOpenRecord(admin)).not.toHaveProperty("record.setupOutputHashesV1")
    expect(await w.git(["worktree", "list", "--porcelain"])).toContain(`locked ${reason}`)

    const listed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io)).toBe(0)
    const heldRows = JSON.parse(listed.stdout()) as { environments: { path: string; hold: string | null }[] }
    expect(heldRows.environments).toContainEqual(expect.objectContaining({ path, hold: reason }))

    const human = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "list"], human.io)).toBe(0)
    expect(human.stdout()).toContain(reason)

    const closed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path], closed.io)).toBe(2)
    expect(closed.stderr()).toContain(reason)
    expect(existsSync(path)).toBe(true)
  })

  /** @failure 25957: treating every open as a hold would make scratch environments uncollectable.
   * @level l2 @consumer users of plain yrd env open
   */
  it("leaves a plain open unlocked and lists its hold as null", async () => {
    const w = await world(":")
    const opened = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "scratch", "--expires", "1d"], opened.io)).toBe(0)

    const path = join(w.work, ".bays", "scratch")
    const listed = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "list", "--json"], listed.io)).toBe(0)
    const scratchRows = JSON.parse(listed.stdout()) as { environments: { path: string; hold: string | null }[] }
    expect(scratchRows.environments).toContainEqual(expect.objectContaining({ path, hold: null }))
  })
})

/**
 * @failure The help advertised "open/adopt a branch" beside the usage line
 *          `open [commit]`, so the argument read as accepting a branch. It
 *          never did: a branch is opened with --bay/--issue, and the argument
 *          is an exact commit. A caller who believed the description was
 *          refused and handed `git rev-parse HEAD`, which silently discards
 *          the branch identity they asked for.
 * @level   l2 (real clone, real refs, through the CLI)
 * @consumer anyone reading `yrd env open --help` or hitting its refusal
 */
describe("yrd env open says which input selects which path", () => {
  it("names both spellings in its own help, so the argument cannot be read as a branch", async () => {
    const w = await world("true")
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--help", "--expires", "1d"], run.io), run.stderr()).toBe(
      0,
    )

    const help = run.stdout()
    // The argument's contract and the branch route are stated as SEPARATE
    // inputs. The bug was one sentence covering both with only one on the
    // usage line.
    expect(help).toMatch(/\[commit\]/u)
    expect(help).toMatch(/--bay/u)
    expect(help).toMatch(/--issue/u)
    // An adopted branch is always task/<name>, which no surface said before.
    expect(help).toContain("task/")
  })

  it("points a branch-shaped argument at --bay/--issue instead of only offering rev-parse", async () => {
    const w = await world("true")
    await w.git(["branch", "task/wanted-branch"])
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "task/wanted-branch", "--expires", "1d"], run.io)).toBe(2)

    const refusal = run.stderr()
    expect(refusal).toContain("task/wanted-branch")
    // The whole defect: the only cure offered was rev-parse, which detaches
    // and throws away the branch the caller named.
    expect(refusal).toMatch(/--bay/u)
    expect(refusal).toMatch(/--issue/u)
    expect(existsSync(join(w.work, ".bays", "task/wanted-branch"))).toBe(false)
  })

  it("still refuses a value that is neither a commit nor a ref, and still names rev-parse", async () => {
    const w = await world("true")
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "not-a-ref-at-all", "--expires", "1d"], run.io)).toBe(2)

    // The negative control: widening the message must not cost the original
    // cure for the case it was written for.
    expect(run.stderr()).toContain("not-a-ref-at-all")
    expect(run.stderr()).toContain("git rev-parse")
  })

  it("refuses a decimal issue id that is also an object prefix with the --issue spelling, never a git error (31210)", async () => {
    const w = await world("true")
    // An issue id is all decimal digits, and once the store is large enough some id is a unique object prefix
    // (in /hh/dev, 31189 is a blob and 31210 a tree). Write deterministic blobs until one's oid opens with five.
    // About 1 in 10 qualifies; 400 misses in a row is a broken fixture, so it fails loudly instead of looping.
    let id: string | undefined
    for (let n = 0; id === undefined && n < 400; n++) {
      writeFileSync(join(w.work, "BLOB"), `31210 object-prefix fixture ${n}\n`)
      const oid = (await w.git(["hash-object", "-w", "BLOB"])).trim()
      if (/^\d{5}/u.test(oid)) id = oid.slice(0, 5)
    }
    if (id === undefined) throw new Error("31210 fixture: no blob in 400 opened with five decimal digits")
    expect((await w.git(["cat-file", "-t", id])).trim()).toBe("blob")
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", id, "--expires", "1d"], run.io)).toBe(2)

    const refusal = run.stderr()
    // The defect: the "is a ref here" probe read the id as an object prefix and its git error replaced the guidance.
    expect(refusal).not.toMatch(/expected commit type|dereferences to|rev-parse/u)
    expect(refusal).toContain(`yrd env open --issue ${id}`)
    expect(existsSync(join(w.work, ".bays", id))).toBe(false)
  })

  it("still names a ref argument as a ref (31210 control)", async () => {
    const w = await world("true")
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "main", "--expires", "1d"], run.io)).toBe(2)

    expect(run.stderr()).toContain("'main' is a ref here")
    expect(run.stderr()).not.toContain("--issue main")
  })

  it("refuses a full object id that is not a commit by naming its type, never a git error (31210)", async () => {
    const w = await world("true")
    writeFileSync(join(w.work, "BLOB"), "31210 full-oid fixture\n")
    const blob = (await w.git(["hash-object", "-w", "BLOB"])).trim()
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", blob, "--expires", "1d"], run.io)).toBe(2)

    // The second site of the same defect: the ^{commit} peel's error replaced the not-a-commit refusal.
    expect(run.stderr()).not.toMatch(/rev-parse|dereferences to/u)
    expect(run.stderr()).toContain(`commit ${blob} is a blob object, not a commit`)
    expect(existsSync(join(w.work, ".bays"))).toBe(false)
  })

  it("still tells a missing full commit id to fetch it first (31210 control)", async () => {
    const w = await world("true")
    const missing = "1".repeat(40)
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", missing, "--expires", "1d"], run.io)).toBe(2)

    expect(run.stderr()).toContain(`commit ${missing} is not a commit object`)
    expect(run.stderr()).toContain("fetch that commit before opening it")
  })
})

/**
 * @failure `yrd env open` cut a fresh environment at a commit with no history in common with the CODE
 *          root — a declared-private child's gitlink, an object in the root store but no ancestor of
 *          root main — and then bound new work onto it (27165).
 * @level   l2 (real bare remote, real orphan history, real retained branch, through the CLI)
 * @consumer every seat opening an environment of a repository with an excluded private child
 * @reach   fs-walk <fixture-only: the temp fixture's bay directory, real repo (27165)>
 */
describe("yrd env open refuses a base foreign to the root (27165)", () => {
  /** A commit with no ancestor in common with the fixture's main: the shape a private child's gitlink
   * takes in the root store, where it is an object but no ancestor of root main (27165). */
  async function addForeignHistory(w: World): Promise<string> {
    await w.git(["checkout", "--quiet", "--orphan", "foreign-history"])
    writeFileSync(join(w.work, "FOREIGN"), "no history in common with the root\n")
    await w.git(["add", "FOREIGN"])
    await w.git(["commit", "--quiet", "-m", "a commit with no history in common with the root"])
    const foreign = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    return foreign
  }

  it("reports the requested root base and the final head separately", async () => {
    const w = await world(":")
    const target = (await w.git(["rev-parse", "refs/remotes/origin/main"])).trim()
    const run = capture(w.work)

    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "root-base", "--json", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)

    const reported = JSON.parse(run.stdout()) as { base: string; head: string }
    // The base is the REQUESTED base, named for the root repository — not
    // whatever head the environment happens to stand at (27165 row 2).
    expect(reported.base).toBe(target)
    expect(reported.head).toBe(target)
  })

  it.each(["with setup", "without setup"])(
    "refuses a retained head that shares no history with the root (%s)",
    async (variant) => {
      const w = await world(":", { declareSetup: variant === "with setup" })
      const foreign = await addForeignHistory(w)
      await w.git(["branch", "task/foreign-head", foreign])
      const run = capture(w.work)

      // The guard must not depend on the repository declaring `setup:`: a base
      // no check can tell a diff from is refused on every path (27165 row 4).
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "foreign-head", "--expires", "1d"], run.io),
        run.stderr(),
      ).not.toBe(0)

      expect(run.stderr()).toContain(foreign.slice(0, 12))
      expect(run.stderr()).toMatch(/shares no history/iu)
    },
  )
})

/**
 * @failure A seat's git identity written into the shared CODE config attributes
 *          every seat's commits to it; `yrd env open` left the identity to be
 *          set by hand, so the next plain `git config user.name` poisoned the
 *          file every worktree inherits.
 * @level   l2 (real bare remote, real linked worktree, real git config files)
 * @consumer every seat opening a fresh environment through `yrd env open`
 * @reach   fs-walk <fixture-only: reads the temp fixture bay's own worktree config and the shared config beside it>
 */
async function withDeclaredIdentity<T>(
  name: string | undefined,
  email: string | undefined,
  body: () => Promise<T>,
): Promise<T> {
  const savedName = process.env.GIT_AUTHOR_NAME
  const savedEmail = process.env.GIT_AUTHOR_EMAIL
  if (name === undefined) delete process.env.GIT_AUTHOR_NAME
  else process.env.GIT_AUTHOR_NAME = name
  if (email === undefined) delete process.env.GIT_AUTHOR_EMAIL
  else process.env.GIT_AUTHOR_EMAIL = email
  try {
    return await body()
  } finally {
    if (savedName === undefined) delete process.env.GIT_AUTHOR_NAME
    else process.env.GIT_AUTHOR_NAME = savedName
    if (savedEmail === undefined) delete process.env.GIT_AUTHOR_EMAIL
    else process.env.GIT_AUTHOR_EMAIL = savedEmail
  }
}

describe("yrd env open --issue adopts only the opening seat's own branch (hh #43243)", () => {
  const OTHER = "@dev/fixer-fixture <dev-fixer-fixture@main.hh.invalid>"

  /** A task branch bound to `issue` whose one commit is authored by `author`; returns its tip. */
  async function boundBranch(
    w: Awaited<ReturnType<typeof world>>,
    branch: string,
    issue: string,
    author: string,
  ): Promise<string> {
    await w.git(["checkout", "--quiet", "-b", branch])
    writeFileSync(join(w.work, "owned.txt"), `work on ${branch}\n`)
    await w.git(["add", "owned.txt"])
    await w.git(["commit", "--quiet", "--author", author, "-m", `owned work\n\nRefs: ${issue}`])
    const tip = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    return tip
  }

  /**
   * @failure `yrd env open --issue X` with no --bay adopted ANY task branch carrying `Refs: X`, so a seat got a
   *          worktree on another seat's unlanded branch with no word (2026-12-09 18:42 PST: @dev/23 opened
   *          @dev/fixer's task/fixer-sfb), ready to commit into it and to delete its name at env close.
   * @level   l2 (real repository, real bound branch, real env open process)
   * @consumer every seat opening an issue's environment by --issue alone
   * @testonly none
   */
  it("refuses another seat's bound branch before provisioning, naming the branch, tip, owner and --bay", async () => {
    const w = await world("touch setup-ran.txt")
    const tip = await boundBranch(w, "task/fixer-sfb", "fixture/43243", OTHER)
    await withDeclaredIdentity("@dev/opener-fixture", "dev-opener-fixture@main.hh.invalid", async () => {
      const run = capture(w.work)
      expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "fixture/43243"], run.io)).toBe(2)
      expect(run.stderr()).toContain("task/fixer-sfb")
      expect(run.stderr()).toContain(tip.slice(0, 12))
      expect(run.stderr()).toContain("@dev/fixer-fixture")
      expect(run.stderr()).toContain("@dev/opener-fixture")
      expect(run.stderr()).toContain("--bay <name> --issue fixture/43243")
    })
    expect(existsSync(join(w.work, ".bays", "fixer-sfb"))).toBe(false)
    expect((await w.git(["rev-parse", "task/fixer-sfb"])).trim()).toBe(tip)
    expect((await w.git(["worktree", "list", "--porcelain"])).trim()).not.toContain("fixer-sfb")
  })

  it("still adopts the opening seat's own bound branch (#26715)", async () => {
    const w = await world(":")
    const tip = await boundBranch(
      w,
      "task/mine",
      "fixture/43243",
      "@dev/opener-fixture <dev-opener-fixture@main.hh.invalid>",
    )
    await withDeclaredIdentity("@dev/opener-fixture", "dev-opener-fixture@main.hh.invalid", async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "fixture/43243", "--json"], run.io),
        run.stderr(),
      ).toBe(0)
      expect(JSON.parse(run.stdout())).toMatchObject({ branch: "task/mine" })
    })
    expect((await w.git(["rev-parse", "task/mine"])).trim()).toBe(tip)
  })

  /**
   * @failure `yrd env open` reused a bay another seat had opened and said only "reused local branch task/x at
   *          <head>; requested target …", so a seat read the bay as its own and wrote into another's worktree
   *          (#43605: @dev/3 wrote into @dev/4's tree until 07:06 on 2026-12-10).
   * @level   l2 (real repository, real retained bay, real env open process, two declared seats)
   * @consumer every seat reopening or adopting a bay
   * @testonly none
   */
  it("names the branch author and the bay's previous registration on reuse (#43689)", async () => {
    const w = await world(":")
    const BAY = "shared-bay"
    const bay = join(w.work, ".bays", BAY)
    await withDeclaredIdentity("@dev/owner-fixture", "dev-owner-fixture@main.hh.invalid", async () => {
      const opened = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", BAY, "--json", "--expires", "1d"], opened.io),
        opened.stderr(),
      ).toBe(0)
    })
    writeFileSync(join(bay, "owner.txt"), "owner work\n")
    await gitIn(bay)(["add", "owner.txt"])
    await gitIn(bay)([
      "commit",
      "--quiet",
      "--author",
      "@dev/owner-fixture <dev-owner-fixture@main.hh.invalid>",
      "-m",
      "owner work",
    ])
    const head = (await gitIn(bay)(["rev-parse", "HEAD"])).trim()
    const gitDir = (await gitIn(bay)(["rev-parse", "--absolute-git-dir"])).trim()
    const registered = readEnvOpenRecord(gitDir)
    expect(registered.status).toBe("recorded")
    const openedAt = registered.status === "recorded" ? registered.record.at : ""
    // A retained branch is what `env open` adopts: the worktree, and the yrd-open.json that died with it.
    await w.git(["worktree", "remove", "--force", bay])

    // Another seat reopens the same bay: the line must say whose work it is and when the bay was registered.
    await withDeclaredIdentity("@dev/other-fixture", "dev-other-fixture@main.hh.invalid", async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", BAY, "--json", "--expires", "1d"], run.io),
        run.stderr(),
      ).toBe(0)
      expect.soft(run.stderr()).toContain("reused local branch task/shared-bay")
      expect.soft(run.stderr()).toContain("@dev/owner-fixture")
      expect.soft(run.stderr()).toContain(openedAt)
      expect.soft(run.stderr()).toContain(head)
    })

    // Same-seat adoption keeps its line and exit code.
    await w.git(["worktree", "remove", "--force", bay])
    await withDeclaredIdentity("@dev/owner-fixture", "dev-owner-fixture@main.hh.invalid", async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", BAY, "--json", "--expires", "1d"], run.io),
        run.stderr(),
      ).toBe(0)
      expect.soft(run.stderr()).toContain("reused local branch task/shared-bay")
      expect.soft(run.stderr()).toContain("@dev/owner-fixture")
    })
  })
})

describe("yrd env open pins the caller's declared seat identity (#27299)", () => {
  it("writes --worktree user.name/user.email and leaves the shared config alone", async () => {
    const w = await world(":")
    await w.git(["config", "extensions.worktreeConfig", "true"])
    await withDeclaredIdentity("@dev/luna6-fixture", "dev-luna6-fixture@main.hh.invalid", async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "pinned", "--json", "--expires", "1d"], run.io),
        run.stderr(),
      ).toBe(0)

      const bay = join(w.work, ".bays", "pinned")
      const bayGit = gitIn(bay)
      // The identity a plain `git commit` inside the bay resolves, and the
      // per-worktree value it came from.
      expect((await bayGit(["config", "user.name"])).trim()).toBe("@dev/luna6-fixture")
      expect((await bayGit(["config", "user.email"])).trim()).toBe("dev-luna6-fixture@main.hh.invalid")
      expect((await bayGit(["config", "--worktree", "--get", "user.name"])).trim()).toBe("@dev/luna6-fixture")
      // The shared config every seat inherits is untouched.
      expect((await w.git(["config", "--local", "--get", "--default=SENTINEL", "user.name"])).trim()).toBe("yrd")
      expect((await w.git(["config", "--local", "--get", "--default=SENTINEL", "user.email"])).trim()).toBe(
        "env-open@yrd.test",
      )
      expect(run.stderr()).not.toContain("not pinning")
      expect(run.stderr()).toContain(
        "pinned seat identity @dev/luna6-fixture <dev-luna6-fixture@main.hh.invalid> to worktree config; do not run bare git config user.*",
      )
    })
  })

  it("never writes the shared config when extensions.worktreeConfig is disabled, and requires the shared-owner migration", async () => {
    const w = await world(":")
    await withDeclaredIdentity("@dev/luna6-fixture", "dev-luna6-fixture@main.hh.invalid", async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "unscoped", "--json", "--expires", "1d"], run.io),
        run.stderr(),
      ).toBe(0)

      const bay = join(w.work, ".bays", "unscoped")
      // The repository's own identity still applies; the shared file is untouched.
      expect((await gitIn(bay)(["config", "user.name"])).trim()).toBe("yrd")
      expect((await w.git(["config", "--local", "--get", "--default=SENTINEL", "user.name"])).trim()).toBe("yrd")
      expect(run.stderr()).toContain("extensions.worktreeConfig")
      expect(run.stderr()).toContain("core.bare")
      // @dev/review2 2026-10-03: the offered remedy must respect the precondition. --worktree is NOT scoped
      // without the extension, so the refusal must not offer it as a by-hand substitute.
      expect(run.stderr()).not.toMatch(/--worktree\s+user\.(?:name|email)/u)
    })
  })

  it("refuses a half-declared identity before creating anything, so nothing is left behind (#28285)", async () => {
    const w = await world(":")
    await withDeclaredIdentity("@dev/luna6-fixture", undefined, async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "half", "--expires", "1d"], run.io),
        run.stderr(),
      ).not.toBe(0)
      expect(run.stderr()).toMatch(/GIT_AUTHOR_EMAIL/u)
      expect(run.stderr()).toMatch(/needs both/u)
      // The identity is read BEFORE the environment exists: the refusal leaves no
      // bay directory, no branch and no worktree registration behind. The old call
      // site read it only after provisioning, stranding an unlocked environment.
      const bay = join(w.work, ".bays", "half")
      expect(existsSync(bay), `no environment is left behind:\n${run.stderr()}`).toBe(false)
      expect((await w.git(["branch", "--list", "task/half"])).trim()).toBe("")
      expect(await w.git(["worktree", "list"])).not.toContain("half")
    })
  })

  it("the shared-config guard compares both identity halves, not only user.name (#28285)", () => {
    const before = { name: "@dev/5", email: "seat@x.test" }
    // A write that moved only the email is a leak the name-only check missed.
    expect(sharedIdentityMoved(before, { name: "@dev/5", email: "other@x.test" })).toBe(true)
    expect(sharedIdentityMoved(before, { name: "yrd", email: "seat@x.test" })).toBe(true)
    expect(sharedIdentityMoved(before, { name: "@dev/5", email: "seat@x.test" })).toBe(false)
  })

  it("pins the declared identity into each materialized submodule, not only the root (#27403)", async () => {
    const w = await world(":")
    await w.git(["config", "extensions.worktreeConfig", "true"])
    await addMaterializedDependency(w)
    await withDeclaredIdentity("@dev/luna6-fixture", "dev-luna6-fixture@main.hh.invalid", async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(
          ["bun", "yrd", "env", "open", "--bay", "pinned-modules", "--json", "--expires", "1d"],
          run.io,
        ),
        run.stderr(),
      ).toBe(0)

      const bay = join(w.work, ".bays", "pinned-modules")
      const dep = gitIn(join(bay, "vendor/dependency"))
      // A commit made inside the materialized submodule names the seat, not the
      // identity the submodule's own store would otherwise fall through to.
      expect((await dep(["config", "user.name"])).trim()).toBe("@dev/luna6-fixture")
      expect((await dep(["config", "user.email"])).trim()).toBe("dev-luna6-fixture@main.hh.invalid")
      // The submodule store shared with every worktree of the root is untouched,
      // and the root's shared config still carries the repository's own identity.
      const sharedDep = gitIn(join(w.work, ".git", "modules", "vendor", "dependency"))
      expect((await sharedDep(["config", "--local", "--get", "--default=SENTINEL", "user.name"])).trim()).toBe(
        "SENTINEL",
      )
      expect((await w.git(["config", "--local", "--get", "--default=SENTINEL", "user.name"])).trim()).toBe("yrd")
      expect(run.stderr()).toContain("materialized submodule")
    })
  })

  it("protects provisioning Git invocations while retaining the caller's configuration (#35119)", async () => {
    const w = await world(":")
    await w.git(["config", "maintenance.auto", "true"])
    await w.git(["config", "gc.auto", "1"])
    await using owner = createProcess({ cwd: w.work })
    const configured = environmentProvisioningProcess(owner)
    for (const [key, expected] of [
      ["maintenance.auto", "false"],
      ["gc.auto", "0"],
      ["test.keep", "retained"],
    ] as const) {
      const result = await configured.run({
        argv: ["git", "-C", w.work, "config", "--get", key],
        env: { ...process.env, GIT_CONFIG_PARAMETERS: "'test.keep=retained'" },
      })
      expect(result.exitCode).toBe(0)
      expect(result.stdout.trim()).toBe(expected)
    }
  })

  /**
   * @failure Automatic maintenance in alternate-backed environment stores writes split graph layers
   * that make a normal root merge fatal (#35119), even when no seat identity was declared.
   * @level l2 (real environment provisioning and nested module stores)
   * @consumer callers composing changes in retained environments
   * @testonly none
   */
  it("disables automatic maintenance in owned nested stores without changing shared config (#35119)", async () => {
    const w = await world(":")
    await addMaterializedDependency(w)
    const dependency = join(w.work, "vendor/dependency")
    await addMaterializedDependency({ work: dependency, git: gitIn(dependency) })
    await w.git(["add", "vendor/dependency"])
    await w.git(["commit", "--quiet", "-m", "retain nested dependency"])
    await w.git(["push", "--quiet", "origin", "main"])
    const sharedStores = [w.work, dependency, join(dependency, "vendor/dependency")]
    // Provisioning's existing alternate-store setup is already present in a configured reference.
    for (const store of sharedStores) {
      await gitIn(store)(["config", "submodule.alternateLocation", "superproject"])
      await gitIn(store)(["config", "submodule.alternateErrorStrategy", "info"])
    }
    const configs = await Promise.all(
      sharedStores.map(async (store) => {
        const path = (await gitIn(store)(["rev-parse", "--path-format=absolute", "--git-path", "config"])).trim()
        return { path, content: readFileSync(path, "utf8") }
      }),
    )
    await withDeclaredIdentity(undefined, undefined, async () => {
      const run = capture(w.work)
      expect(
        await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "maintenance", "--expires", "1d"], run.io),
        run.stderr(),
      ).toBe(0)
    })
    const bay = join(w.work, ".bays", "maintenance")
    for (const rel of ["vendor/dependency", "vendor/dependency/vendor/dependency"]) {
      const sub = gitIn(join(bay, rel))
      const config = (await sub(["rev-parse", "--path-format=absolute", "--git-path", "config"])).trim()
      for (const [key, value] of [
        ["maintenance.auto", "false"],
        ["gc.auto", "0"],
      ]) {
        expect((await sub(["config", "--local", "--get", "--default=MISSING", key!])).trim()).toBe(value)
        expect((await sub(["config", "--show-origin", "--get", key!])).trim()).toBe(`file:${config}\t${value}`)
      }
      expect((await sub(["config", "--get", "--default=true", "core.commitGraph"])).trim()).toBe("true")
    }
    for (const { path, content } of configs) expect(readFileSync(path, "utf8")).toBe(content)
  })
})

describe("yrd env open --issue asks the project's issues interface before it writes anything (30516)", () => {
  const PROVIDER = join(import.meta.dirname, "support", "fake-issues-provider.ts")

  /** Commit `issues.yml` on the world's main and publish it, the way a real project declares its store. */
  async function declareIssues(w: World, yaml: string): Promise<void> {
    writeFileSync(join(w.work, "issues.yml"), yaml)
    await w.git(["add", "issues.yml"])
    await w.git(["commit", "--quiet", "-m", "declare the issues interface"])
    await w.git(["push", "--quiet", "origin", "main"])
  }

  /**
   * @failure A landed CLI still runs a linked checkout's older provider; its failure names no working retry.
   * @level l2 (real linked checkout, provider subprocess and primary-checkout retry)
   * @consumer callers opening issue work from a stale checkout
   * @testonly none
   */
  it("names a working primary-checkout retry when a stale checkout runs an older issues provider", async () => {
    const w = await world(":")
    const issue = "31009-stale-provider"
    writeFileSync(
      join(w.work, "provider.ts"),
      "console.error(\"old provider: unknown command 'resolve'\"); process.exit(1)\n",
    )
    await w.git(["add", "provider.ts"])
    await w.git(["commit", "--quiet", "-m", "retain the older provider"])
    await declareIssues(w, `resolve: ${JSON.stringify([process.execPath, "./provider.ts", "<raw>"])}\n`)
    const stale = join(dirname(w.work), "stale slot")
    await w.git(["worktree", "add", "--quiet", "--detach", stale, "HEAD"])

    writeFileSync(join(w.work, "provider.ts"), "console.log(JSON.stringify({ keys: [process.argv[2]] }))\n")
    await w.git(["add", "provider.ts"])
    await w.git(["commit", "--quiet", "-m", "update the primary checkout's provider"])
    await w.git(["push", "--quiet", "origin", "main"])

    const run = capture(stale)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", issue], run.io)).not.toBe(0)
    expect(run.stderr()).toContain("old provider: unknown command 'resolve'")
    expect(run.stderr()).toContain(stale)
    const retryCommand = `(cd ${shellQuote(w.work)} && yrd ${["env", "open", "--issue", issue].map(shellQuote).join(" ")})`
    expect(run.stderr()).toContain(retryCommand)
    expect(run.stdout()).toBe("")
    expect((await w.git(["branch", "--list", `task/${issue}`])).trim()).toBe("")
    expect(existsSync(join(w.work, ".bays", issue))).toBe(false)

    const retry = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", issue], retry.io)).toBe(0)
    expect((await w.git(["log", "-1", "--format=%B", `task/${issue}`])).trim()).toContain(`Refs: ${issue}`)
  })

  /**
   * @failure 30516: `yrd env open --issue <ref>` wrote a `Refs: <ref>` bind commit, a branch and a worktree for a
   *          key no issue has (2026-10-21, a mis-slugged key, bind commit c5687305), because the binding was
   *          reconciled only against branch and commit bindings and never against the project's issues interface.
   * @level   l2 (real bare remote, real retained worktree, real provider process)
   * @consumer every seat opening bead work with `--issue`
   * @testonly none
   */
  it("refuses a key the declared resolve verb cannot resolve, naming the key and where it looked, before any branch, worktree or Refs commit", async () => {
    const w = await world(":")
    await declareIssues(w, `resolve: ${JSON.stringify([process.execPath, PROVIDER, "exit3", "<raw>"])}\n`)
    const run = capture(w.work)

    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "30516-no-such-issue"], run.io)).not.toBe(0)

    expect(run.stderr()).toContain("--issue 30516-no-such-issue")
    expect(run.stderr()).toContain("yrd-issues-provider-failed")
    // The verb and the argv it ran (as declared), and the project root whose declaration it read.
    expect(run.stderr()).toContain("yrd-issues-provider-failed: resolve ")
    expect(run.stderr()).toContain(PROVIDER)
    expect(run.stderr()).toContain("exit3")
    expect(run.stderr()).toContain(w.work)
    // The provider's own reason passes through, so the caller reads WHY the store said no.
    expect(run.stderr()).toContain("fake provider refused")
    // Nothing was written: no path printed, no branch, no bay, no bind commit to carry a wrong key forward.
    expect(run.stdout()).toBe("")
    expect((await w.git(["branch", "--list", "task/30516-no-such-issue"])).trim()).toBe("")
    expect(existsSync(join(w.work, ".bays", "30516-no-such-issue"))).toBe(false)
  })

  /**
   * @failure The check must not refuse where nothing can be asked: a project with no `issues.yml`, or none
   *          declaring `resolve`, opened silently before and must still open, now saying what it could not check.
   * @level   l2 (real bare remote and real retained worktree)
   * @consumer `--issue` callers in a project with a resolvable key, and in a project without an issues store
   * @testonly none
   */
  it("opens as before when the key resolves, and says on stderr when there is no store to ask", async () => {
    const resolvable = await world(":")
    await declareIssues(resolvable, `resolve: ${JSON.stringify([process.execPath, PROVIDER, "resolve", "<raw>"])}\n`)
    const ok = capture(resolvable.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "30516-real"], ok.io)).toBe(0)
    expect((await resolvable.git(["log", "-1", "--format=%B", "task/30516-real"])).trim()).toContain("Refs: 30516-real")
    expect(ok.stderr()).toContain("task/30516-real is bound to 30516-real")
    expect(ok.stderr()).not.toContain("was not checked")

    const undeclared = await world(":")
    const plain = capture(undeclared.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "30516-undeclared"], plain.io)).toBe(0)
    expect(plain.stderr()).toContain("--issue 30516-undeclared was not checked against an issues store")
    expect(plain.stderr()).toContain("yrd-issues-declaration-missing")
    expect((await undeclared.git(["log", "-1", "--format=%B", "task/30516-undeclared"])).trim()).toContain(
      "Refs: 30516-undeclared",
    )

    const viewOnly = await world(":")
    await declareIssues(viewOnly, `view: ${JSON.stringify([process.execPath, PROVIDER, "json", "<key>"])}\n`)
    const partial = capture(viewOnly.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "30516-view-only"], partial.io)).toBe(0)
    expect(partial.stderr()).toContain("--issue 30516-view-only was not checked against an issues store")
    expect(partial.stderr()).toContain("yrd-issues-verb-unsupported")
  })

  // 41563: three task branches carried `Refs: @cto 019ac528`, a ruling and not an issue. km answers that raw by its
  // last word ("019ac528": issue not found) and then prints its freshness notice, and every `env open --issue` refused.
  it("opens a new issue's environment while another branch records a key the store says names no issue", async () => {
    const w = await world(":")
    const provider = join(w.work, "ruling.ts")
    const freshnessNotice =
      "km: answered from store revision 42d5e778cc5b004b2c53c96bc93d909756c3f204, 5 commits behind " +
      "refs/km/retained/heads/main (at 2186189c9d7be116ec30bebedb606b932235a30d), so this answer may predate it."
    writeFileSync(
      provider,
      `const raw = process.argv[2]
if (raw === "@cto 019ac528") {
  console.error('km bd resolve "@cto 019ac528" in /hh/pm (saved index only; files and Git history not searched):')
  console.error('"019ac528": issue not found in saved state')
  console.error(${JSON.stringify(freshnessNotice)})
  process.exit(1)
}
if (raw === "unanswered") {
  console.error("km: the store is busy")
  console.error(${JSON.stringify(freshnessNotice)})
  process.exit(1)
}
console.log(JSON.stringify({keys: [raw]}))\n`,
    )
    await w.git(["add", "ruling.ts"])
    await declareIssues(w, `resolve: ${JSON.stringify([process.execPath, provider, "<raw>"])}\n`)
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["switch", "--quiet", "-c", "task/fixer-leg", base])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind work", "-m", "Refs: @cto 019ac528"])
    await w.git(["switch", "--quiet", "main"])
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "new-issue", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(JSON.parse(run.stdout())).toMatchObject({ branch: "task/new-issue" })

    // A key the provider gave no answer for still refuses: silence is never "names no issue".
    await w.git(["switch", "--quiet", "-c", "task/silent", base])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind work", "-m", "Refs: unanswered"])
    await w.git(["switch", "--quiet", "main"])
    const refused = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "other-issue", "--json"], refused.io),
      refused.stderr(),
    ).toBe(0)
    const refusedBody = JSON.parse(refused.stdout()) as { branch: string; skippedIssueKeys: string[] }
    expect(refusedBody.branch).toBe("task/other-issue")
    expect(refusedBody.skippedIssueKeys).toHaveLength(1)
    expect(refusedBody.skippedIssueKeys[0]).toContain("unanswered")
    expect(refused.stderr()).toContain(
      "skipped 1 recorded issue key(s) the issues store could not resolve for other-issue: unanswered",
    )
  })

  // #42029 (@chief): the live repro (41996-open.log) refused fleet-wide with "No environment was created" because
  // one recorded key hit a km read past its budget and another was a numbered key the saved index could not name.
  // One bad record must not block everyone: skip it, name it, compare the rest; a resolvable equal key still refuses.
  it("opens while naming recorded keys the store cannot resolve, and still refuses a resolvable equal key", async () => {
    const w = await world(":")
    const provider = join(w.work, "unresolvable.ts")
    writeFileSync(
      provider,
      `const raw = process.argv[2]
if (raw === "33632-timeout") {
  console.error("km: the daemon accepted this read and is still running it, past its result budget (10000ms); km will not start the same read here a second time.")
  process.exit(1)
}
if (raw === "@hh/tooling/41938") {
  console.error('"@hh/tooling/41938": No numbered file 41938 among direct children of directory @hh/tooling; nearest candidate: @hh/tooling/41946-typecheck-names-say-bun-check.md')
  process.exit(1)
}
if (raw === "@cto 019ac528") {
  console.error('"019ac528": issue not found in saved state')
  process.exit(1)
}
console.log(JSON.stringify({keys: [raw]}))\n`,
    )
    await w.git(["add", "unresolvable.ts"])
    await declareIssues(w, `resolve: ${JSON.stringify([process.execPath, provider, "<raw>"])}\n`)
    const base = (await w.git(["rev-parse", "HEAD"])).trim()
    for (const [branch, key] of [
      ["task/k-timeout", "33632-timeout"],
      ["task/k-numbered", "@hh/tooling/41938"],
      ["task/k-prose", "@cto 019ac528"],
      ["task/k-bound", "41996"],
      ["task/k-bound2", "41996"],
    ] as const) {
      await w.git(["switch", "--quiet", "-c", branch, base])
      await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind work", "-m", `Refs: ${key}`])
    }
    await w.git(["switch", "--quiet", "main"])
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "new-issue", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    expect(JSON.parse(run.stdout())).toMatchObject({ branch: "task/new-issue" })
    const skipped: string[] = (JSON.parse(run.stdout()) as { skippedIssueKeys: string[] }).skippedIssueKeys
    expect(skipped).toHaveLength(2)
    expect(skipped.some((row) => row.startsWith("33632-timeout: "))).toBe(true)
    expect(skipped.some((row) => row.startsWith("@hh/tooling/41938: "))).toBe(true)
    expect(run.stderr()).toContain("skipped 2 recorded issue key(s) the issues store could not resolve for new-issue")

    // A recorded key that DOES resolve to the requested issue still refuses when two branches name it:
    // the skip is never a difference.
    const bound = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "41996", "--json"], bound.io)).toBe(2)
    expect(bound.stderr()).toContain("task/k-bound")
    expect(bound.stderr()).toContain("task/k-bound2")

    // @cto 029f8059: a number the text carries is a NAME, not silence. A record the store cannot resolve but whose
    // own text names the requested issue refuses by name — km stalling every read must never switch the
    // two-branches-one-issue guard off fleet-wide. Only a record that is unresolvable AND textually unrelated skips.
    const named = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--issue", "41938", "--json"], named.io)).toBe(2)
    expect(named.stderr()).toContain("recorded key @hh/tooling/41938 could not be resolved")
    expect(named.stderr()).toContain("but it names issue 41938; refusing")
  })

  it.each(["alias", "split", "fresh", "vault-path", "ambiguous-leaf"] as const)(
    "compares opaque branch aliases before provisioning (%s)",
    async (mode) => {
      const w = await world(":")
      const provider = join(w.work, "aliases.ts")
      const movedLeaf = "31743-app-mode-sgr-reset-setup"
      const movedPath = `@si/terminfo/30211-terminfo-273/${movedLeaf}`
      const recordedPath = mode === "vault-path" ? `pm/${movedPath}.md` : movedPath
      // Replay the provider's two decisive stderr lines from the failed open (40872).
      const freshnessNotice =
        "km: answered from store revision a829849c4ba697fa8620953eae9e0d608d9c8f51, 1 commit behind " +
        "refs/km/retained/heads/main (at 78115072c143ccb29abc3d6b13f1f12421cddb9a), so this answer may predate it."
      writeFileSync(
        provider,
        `const raw = process.argv[2]
if (raw === ${JSON.stringify(recordedPath)}) {
  console.error(JSON.stringify(${JSON.stringify(movedPath)}) + ": issue not found in saved state")
  console.error(${JSON.stringify(freshnessNotice)})
  process.exit(1)
}
if (${mode === "ambiguous-leaf"} && raw === ${JSON.stringify(movedLeaf)}) {
  console.log(JSON.stringify({keys: ["new-issue", "different-issue"]}))
  process.exit(0)
}
const aliases = ${JSON.stringify(["original-key", "requested-alias", ...(mode === "split" ? ["another-issue"] : [])])}
const keys = raw === "bundled" ? ["unrelated-one", "unrelated-two"] : [aliases.includes(raw) ? "same-issue" : raw]
console.log(JSON.stringify({keys}))\n`,
      )
      await w.git(["add", "aliases.ts"])
      await declareIssues(w, `resolve: ${JSON.stringify([process.execPath, provider, "<raw>"])}\n`)
      const base = (await w.git(["rev-parse", "HEAD"])).trim()
      for (const [branch, key] of [
        ["task/renamed", "original-key"],
        ["task/unrelated", "another-issue"],
        ["task/stale", recordedPath],
        ["task/bundle", "bundled"],
      ] as const) {
        await w.git(["switch", "--quiet", "-c", branch, base])
        await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind work", "-m", `Refs: ${key}`])
      }
      await w.git(["switch", "--quiet", "main"])
      const before = await w.git(["worktree", "list", "--porcelain"])
      const run = capture(w.work)
      const createNewBranch = mode === "fresh" || mode === "vault-path" || mode === "ambiguous-leaf"
      const key = createNewBranch ? "new-issue" : "requested-alias"
      const code = await runYrdProcess(["bun", "yrd", "env", "open", "--issue", key, "--json"], run.io)
      if (mode === "split") {
        expect(code, run.stderr()).toBe(2)
        expect(run.stderr()).toContain("task/renamed, task/unrelated")
        expect(await w.git(["worktree", "list", "--porcelain"])).toBe(before)
      } else if (mode === "ambiguous-leaf") {
        // #42029 (@cto 029f8059): when the answer's own keys name the requested issue the record may BE this
        // issue's, so it blocks this issue's opens only — refuse by name; skip only an answer that names it nowhere.
        expect(code, run.stderr()).toBe(2)
        expect(run.stderr()).toContain(`resolve ${movedLeaf} returned 2 keys`)
        expect(run.stderr()).toContain("could not be resolved")
        expect(run.stderr()).toContain("but it names issue new-issue; refusing")
        expect(await w.git(["branch", "--list", "task/new-issue"])).toBe("")
        expect(await w.git(["worktree", "list", "--porcelain"])).toBe(before)
      } else {
        expect(code, run.stderr()).toBe(0)
        expect(JSON.parse(run.stdout())).toMatchObject({ branch: createNewBranch ? "task/new-issue" : "task/renamed" })
      }
      expect((await w.git(["branch", "--list", "task/requested-alias"])).trim()).toBe("")
    },
  )
})

/**
 * @failure An environment opened with neither `--issue` nor an expiry is unowned: nothing names it for
 *          retirement or review, and the clock could only ever guess. Expiry must also be permission for
 *          the clock and never a substitute for the clean/commit gates.
 * @level   l2 (real bare remote, real retained worktree, real close refusal)
 * @consumer every seat and every rig script that opens a bay without an issue
 * @testonly none
 */
describe("yrd env open keep-rule (33758): an issue or an expiry, never neither", () => {
  it("refuses a bay with neither flag and names both cures", async () => {
    const w = await world(":")
    const run = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "unowned"], run.io)).not.toBe(0)
    expect(run.stderr()).toContain("neither an issue nor an expiry")
    expect(run.stderr()).toContain("--issue <ref>")
    expect(run.stderr()).toContain("--expires <duration|instant>")
  })

  it("refuses a past instant by name instead of opening a bay that is born expired", async () => {
    const w = await world(":")
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "stale", "--expires", "2020-01-01T00:00:00Z"], run.io),
    ).not.toBe(0)
    expect(run.stderr()).toContain("born expired")
  })

  it("refuses an expiry past the 7-day cap and names the cap", async () => {
    const w = await world(":")
    const run = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "forever", "--expires", "8d"], run.io)).not.toBe(
      0,
    )
    expect(run.stderr()).toContain("7-day maximum")
  })

  it("records the expiry beside the opened commit, and a deliberate close is still allowed before it", async () => {
    const w = await world(":")
    const opened = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "measured", "--expires", "12h", "--json"], opened.io),
    ).toBe(0)
    const { path } = JSON.parse(opened.stdout()) as { path: string }
    const gitDir = (await gitIn(path)(["rev-parse", "--absolute-git-dir"])).trim()
    const recordPath = join(gitDir, "yrd-open.json")
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>
    expect(record.expiresAt).toBeTypeOf("string")
    // The expiry binds the automatic pass, not a person: a deliberate close of a clean bay is still allowed.
    const early = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", path], early.io), early.stderr()).toBe(0)
  })

  it("reads a present-but-malformed expiresAt as unreadable instead of silently lifting the hold", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yrd-open-record-"))
    roots.push(dir)
    writeFileSync(
      join(dir, "yrd-open.json"),
      JSON.stringify({ version: 1, lifetime: "job", at: new Date().toISOString(), expiresAt: 42 }),
    )
    const read = readEnvOpenRecord(dir)
    expect(read.status).toBe("unreadable")
    if (read.status === "unreadable") expect(read.why).toContain("expiresAt must be an ISO instant string")
  })
})

describe("yrd env open leaves the target's declared environment omissions out (hh#39162)", () => {
  /**
   * @failure Every environment checked out vendor/terminfo.dev's artifact corpus in full (7.6 GB each, ~80 GB/h of
   *          root disk on 2026-11-27), although the target already declares that corpus omissible.
   * @level l2 (real bare remotes, a real submodule, real env open materialization)
   * @consumer @i/10-yrd/39162-yrd-env-open-and-issue; every seat opening an environment
   * @testonly none
   */
  async function omittingWorld(omit: string): Promise<World> {
    const w = await world("true")
    const root = mkdtempSync(join(tmpdir(), "yrd-cli-env-omit-"))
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
    mkdirSync(join(work, "content", "artifacts"), { recursive: true })
    writeFileSync(join(work, "content", "artifacts", "corpus.txt"), "large\n")
    await git(["add", "READY", "content"])
    await git(["commit", "--quiet", "-m", "seed a dependency with a corpus"])
    await git(["push", "--quiet", "origin", "main"])
    await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", remote, "vendor/dependency"])
    writeFileSync(join(w.work, ".yrd.yml"), `setup: "true"\nenvironments:\n  omitCheckoutDirectories: [${omit}]\n`)
    await w.git(["add", ".yrd.yml"])
    await w.git(["commit", "--quiet", "-m", "add the dependency and declare its omission"])
    await w.git(["push", "--quiet", "origin", "main"])
    return w
  }

  it("a branch environment leaves the directory out, says so on stderr, and keeps --json stdout unchanged", async () => {
    const w = await omittingWorld("vendor/dependency/content/artifacts")
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "lean", "--expires", "1d", "--json"], run.io),
      run.stderr(),
    ).toBe(0)
    const bay = join(w.work, ".bays", "lean")
    expect(existsSync(join(bay, "vendor", "dependency", "READY"))).toBe(true)
    expect(existsSync(join(bay, "vendor", "dependency", "content", "artifacts"))).toBe(false)
    expect(run.stderr()).toContain("lean: left out of the checkout: vendor/dependency/content/artifacts")
    expect(Object.keys(JSON.parse(run.stdout()) as object).sort()).toEqual(
      ["base", "baseSource", "branch", "head", "name", "path"].sort(),
    )
  })

  it("--full keeps the declared directory for work that reads it", async () => {
    const w = await omittingWorld("vendor/dependency/content/artifacts")
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "whole", "--expires", "1d", "--full"], run.io),
      run.stderr(),
    ).toBe(0)
    const bay = join(w.work, ".bays", "whole")
    expect(readFileSync(join(bay, "vendor", "dependency", "content", "artifacts", "corpus.txt"), "utf8")).toBe(
      "large\n",
    )
    expect(run.stderr()).not.toContain("left out of the checkout")
  })

  it("a detached environment leaves the directory out too", async () => {
    const w = await omittingWorld("vendor/dependency/content/artifacts")
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const run = capture(w.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "open", head, "--bay", "pinned", "--expires", "1d"], run.io),
      run.stderr(),
    ).toBe(0)
    const path = run.stdout().trim()
    expect(existsSync(join(path, "vendor", "dependency", "READY"))).toBe(true)
    expect(existsSync(join(path, "vendor", "dependency", "content", "artifacts"))).toBe(false)
  })

  it.each([
    ["names no tracked directory", "vendor/dependency/content/missing", "names no tracked directory"],
    ["is inside no declared submodule", "content/artifacts", "is inside no declared submodule"],
  ])("an omission that %s refuses by name and leaves no environment", async (_name, omit, message) => {
    const w = await omittingWorld(omit)
    const run = capture(w.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "open", "--bay", "refused", "--expires", "1d"], run.io)).not.toBe(
      0,
    )
    expect(run.stderr()).toContain(message)
    expect(existsSync(join(w.work, ".bays", "refused"))).toBe(false)
  })
})
