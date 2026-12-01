import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  compactOpenInstant,
  custodyStoreUniverse,
  encodeEnvBay,
  envCustodyRef,
  mintEnvCustodyGroup,
  mintEnvCustodyRef,
  parseEnvCustodyRef,
  readCustodyCensus,
  resolveCustodyInputs,
  retireEnvCustodyRef,
  retireEnvCustodyGroup,
  sweepCustodyStores,
  sweepEnvCustodyRefs,
  type GitAt,
  type GitRun,
} from "../src/env-custody-ref.ts"

const scratch: string[] = []

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" })
}

/** A throwing reader over one cwd, the shape gitIn(path, ...) has. */
function gitAt(cwd: string): (args: readonly string[]) => Promise<string> {
  return async (args) => git(cwd, args)
}

/** A reader over any cwd; every yrd seam here takes one. */
const at: GitAt = (cwd) => gitAt(cwd)

function run(gitDir: string): GitRun {
  return async (args) => {
    try {
      return { code: 0, stdout: execFileSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8" }), stderr: "" }
    } catch (error) {
      const stdout = typeof (error as { stdout?: unknown }).stdout === "string" ? (error as { stdout: string }).stdout : ""
      return { code: 1, stdout, stderr: String(error) }
    }
  }
}

function tmp(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `env-custody-${name}-`))
  scratch.push(root)
  return root
}

function store(name = "store"): string {
  const root = tmp(name)
  const bare = join(root, "bare.git")
  git(root, ["init", "--quiet", "--bare", bare])
  const work = join(root, "work")
  git(root, ["clone", "--quiet", bare, work])
  git(work, ["config", "user.email", "t@example.com"])
  git(work, ["config", "user.name", "t"])
  writeFileSync(join(work, "a.txt"), "a\n")
  git(work, ["add", "a.txt"])
  git(work, ["commit", "--quiet", "-m", "one"])
  git(work, ["push", "--quiet", "origin", "HEAD:refs/heads/main"])
  return bare
}

/** A normal (non-bare) repository with one commit. */
function repo(name: string): string {
  const root = tmp(name)
  git(root, ["init", "--quiet", "-b", "main", root])
  git(root, ["config", "user.email", "t@example.com"])
  git(root, ["config", "user.name", "t"])
  writeFileSync(join(root, "a.txt"), "a\n")
  git(root, ["add", "a.txt"])
  git(root, ["commit", "--quiet", "-m", "one"])
  return root
}

/** A superproject with one real submodule `km`, so its objects live in `<root>/.git/modules/km`. */
function superprojectWithComponent(name: string): Readonly<{ root: string; component: string }> {
  const root = repo(name)
  const upstream = repo(`${name}-km-upstream`)
  writeFileSync(join(upstream, "km.txt"), "km\n")
  git(upstream, ["add", "km.txt"])
  git(upstream, ["commit", "--quiet", "-m", "km one"])
  git(root, ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", upstream, "km"])
  git(root, ["commit", "--quiet", "-m", "add km"])
  const component = git(join(root, "km"), ["rev-parse", "HEAD"]).trim()
  return { root, component }
}

function commonDir(path: string): string {
  return git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
}

function writeRecord(worktree: string, record: Record<string, unknown>): void {
  const admin = git(worktree, ["rev-parse", "--absolute-git-dir"]).trim()
  writeFileSync(join(admin, "yrd-open.json"), JSON.stringify(record))
}

function addWorktree(root: string, path: string): void {
  git(root, ["worktree", "add", "--quiet", "--detach", path, "HEAD"])
}

function allRefs(gitDir: string): string[] {
  const out = git(gitDir, ["for-each-ref", "--format=%(refname)"]).trim()
  return out === "" ? [] : out.split("\n")
}

const sha = (gitDir: string): string => git(gitDir, ["rev-parse", "refs/heads/main"]).trim()

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("env custody refs (#39966)", () => {
  it("names one segment per bay and a chronological instant", () => {
    expect(encodeEnvBay("39820-composed-proof")).toBe("39820-composed-proof")
    expect(encodeEnvBay("a/b")).toBe("a%2Fb")
    expect(compactOpenInstant("2026-12-01T03:21:20.285Z")).toBe("20261201T032120285Z")
    expect(envCustodyRef("b", "2026-12-01T03:21:20.285Z", "a".repeat(40))).toBe(
      `refs/yrd/env/b/20261201T032120285Z/${"a".repeat(40)}`,
    )
    expect(parseEnvCustodyRef(envCustodyRef("b", "2026-12-01T03:21:20.285Z", "a".repeat(40)))).toEqual({
      bay: "b",
      at: "2026-12-01T03:21:20.285Z",
      sha: "a".repeat(40),
    })
    expect(parseEnvCustodyRef("refs/yrd/env/unreadable")).toBeUndefined()
  })

  it("mints create-only, is idempotent, refuses a missing object and a disagreeing ref", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const options = { git: run(gitDir), gitDir, bay: "bay", at: "2026-12-01T03:21:20.285Z", sha: commit }
    expect(await mintEnvCustodyRef(options)).toBe("created")
    expect(await mintEnvCustodyRef(options)).toBe("held")
    await expect(mintEnvCustodyRef({ ...options, sha: "b".repeat(40) })).rejects.toThrow(/not readable/u)
    await expect(mintEnvCustodyRef({ ...options, at: "2026-12-02T00:00:00.000Z" })).resolves.toBe("created")
  })

  it("retires exact-value, converges on repeat, and refuses a moved ref", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const ref = envCustodyRef("bay", "2026-12-01T03:21:20.285Z", commit)
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "bay", at: "2026-12-01T03:21:20.285Z", sha: commit })
    expect(await retireEnvCustodyRef({ git: run(gitDir), gitDir, ref, sha: commit })).toBe("retired")
    expect(await retireEnvCustodyRef({ git: run(gitDir), gitDir, ref, sha: commit })).toBe("absent")
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "bay", at: "2026-12-01T03:21:20.285Z", sha: commit })
    await expect(retireEnvCustodyRef({ git: run(gitDir), gitDir, ref, sha: "d".repeat(40) })).rejects.toThrow(
      /refusing to delete custody another writer moved/u,
    )
  })

  it("sweeps unregistered bays, keeps every live instant, and preserves unknown custody", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string, at: string) => mintEnvCustodyRef({ git: run(gitDir), gitDir, bay, at, sha: commit })
    await mint("gone", "2026-12-01T01:00:00.000Z")
    await mint("gone", "2026-12-01T02:00:00.000Z")
    await mint("reused", "2026-12-01T01:00:00.000Z")
    await mint("reused", "2026-12-01T02:00:00.000Z")
    await mint("unknown", "2026-12-01T01:00:00.000Z")
    const outcome = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      liveAt: new Map([["reused", new Set(["2026-12-01T02:00:00.000Z"])]]),
      unknown: new Set(["unknown"]),
    })
    expect(outcome.retired.filter((ref) => ref.includes("/gone/"))).toHaveLength(2)
    expect(outcome.retired.filter((ref) => ref.includes("/reused/"))).toEqual([
      envCustodyRef("reused", "2026-12-01T01:00:00.000Z", commit),
    ])
    expect(outcome.preserved).toContain(envCustodyRef("reused", "2026-12-01T02:00:00.000Z", commit))
    expect(outcome.preserved).toContain(envCustodyRef("unknown", "2026-12-01T01:00:00.000Z", commit))
  })

  it("survives scoped GC with a second borrower and prunes after the last owner retires", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string) => mintEnvCustodyRef({ git: run(gitDir), gitDir, bay, at: "2026-12-01T01:00:00.000Z", sha: commit })
    await mint("first")
    await mint("second")
    execFileSync("git", ["--git-dir", gitDir, "update-ref", "-d", "refs/heads/main"])
    const retire = (bay: string) =>
      retireEnvCustodyRef({ git: run(gitDir), gitDir, ref: envCustodyRef(bay, "2026-12-01T01:00:00.000Z", commit), sha: commit })
    await retire("first")
    execFileSync("git", ["--git-dir", gitDir, "-c", "gc.pruneExpire=now", "gc", "--prune=now", "--quiet"])
    expect(git(gitDir, ["cat-file", "-e", `${commit}^{commit}`])).toBe("")
    await retire("second")
    execFileSync("git", ["--git-dir", gitDir, "-c", "gc.pruneExpire=now", "gc", "--prune=now", "--quiet"])
    expect(() => git(gitDir, ["cat-file", "-e", `${commit}^{commit}`])).toThrow()
  })

  it("bay reuse mints a second group and never deletes the old one on mint", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "reused", at: "2026-12-01T01:00:00.000Z", sha: commit })
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "reused", at: "2026-12-01T02:00:00.000Z", sha: commit })
    const refs = git(gitDir, ["for-each-ref", "--format=%(refname)", "refs/yrd/env/reused/"]).trim().split("\n")
    expect(refs).toHaveLength(2)
  })

  it("keeps every live instant a bay names and retires an instant none names (A's leftover after B opens)", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string, at: string) => mintEnvCustodyRef({ git: run(gitDir), gitDir, bay, at, sha: commit })
    await mint("reused-bay", "2026-12-01T01:00:00.000Z")
    await mint("reused-bay", "2026-12-01T02:00:00.000Z")
    const afterB = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      liveAt: new Map([["reused-bay", new Set(["2026-12-01T02:00:00.000Z"])]]),
    })
    expect(afterB.retired).toEqual([envCustodyRef("reused-bay", "2026-12-01T01:00:00.000Z", commit)])
    expect(afterB.preserved).toContain(envCustodyRef("reused-bay", "2026-12-01T02:00:00.000Z", commit))
    expect(git(gitDir, ["cat-file", "-e", `${commit}^{commit}`])).toBe("")
  })

  it("mints a real component input in the module store that holds it and survives that store's gc", async () => {
    const { root, component } = superprojectWithComponent("component-gc")
    const inputs = await resolveCustodyInputs({ gitAt: at, root, commit: "HEAD" })
    const rootHead = git(root, ["rev-parse", "HEAD"]).trim()
    expect(inputs.map((input) => input.named).sort()).toEqual(["", "km"])
    const moduleStore = commonDir(join(root, "km"))
    expect(moduleStore).toBe(join(root, ".git", "modules", "km"))
    await mintEnvCustodyGroup({ gitAt: at, bay: "gc-bay", at: "2026-12-01T01:00:00.000Z", inputs })
    // The root HEAD's ref lives in the root store; the component's ref lives in the component's module store.
    expect(allRefs(commonDir(root))).toContain(envCustodyRef("gc-bay", "2026-12-01T01:00:00.000Z", rootHead))
    const componentRef = envCustodyRef("gc-bay", "2026-12-01T01:00:00.000Z", component)
    expect(allRefs(moduleStore)).toContain(componentRef)
    // A preview anchor is what used to hold this component input; retire it, drop every other ref but ours, and gc.
    git(moduleStore, ["update-ref", "refs/yrd/preview/probe/component", component])
    git(moduleStore, ["update-ref", "-d", "refs/yrd/preview/probe/component"])
    for (const ref of allRefs(moduleStore)) {
      if (ref !== componentRef) git(moduleStore, ["update-ref", "-d", ref])
    }
    execFileSync("git", ["--git-dir", moduleStore, "reflog", "expire", "--expire=now", "--all"])
    execFileSync("git", ["--git-dir", moduleStore, "-c", "gc.pruneExpire=now", "gc", "--prune=now", "--quiet"])
    expect(git(moduleStore, ["cat-file", "-e", `${component}^{commit}`])).toBe("")
    // Control: with our ref retired, the same gc prunes the component.
    git(moduleStore, ["update-ref", "-d", componentRef])
    execFileSync("git", ["--git-dir", moduleStore, "reflog", "expire", "--expire=now", "--all"])
    execFileSync("git", ["--git-dir", moduleStore, "-c", "gc.pruneExpire=now", "gc", "--prune=now", "--quiet"])
    expect(() => git(moduleStore, ["cat-file", "-e", `${component}^{commit}`])).toThrow()
  })

  it("keeps both groups when two live worktrees share a bay", async () => {
    const root = repo("shared-bay")
    const first = join(tmp("shared-bay-a"), "env-a")
    const second = join(tmp("shared-bay-b"), "env-b")
    addWorktree(root, first)
    addWorktree(root, second)
    writeRecord(first, { version: 1, lifetime: "job", at: "2026-12-01T01:00:00.000Z", bay: "shared" })
    writeRecord(second, { version: 1, lifetime: "job", at: "2026-12-01T02:00:00.000Z", bay: "shared" })
    const gitDir = commonDir(root)
    const commit = git(root, ["rev-parse", "HEAD"]).trim()
    const mint = (at: string) => mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "shared", at, sha: commit })
    await mint("2026-12-01T00:30:00.000Z")
    await mint("2026-12-01T01:00:00.000Z")
    await mint("2026-12-01T02:00:00.000Z")
    const census = await readCustodyCensus({ gitAt: at, root })
    expect(census.preserveAll).toBe(false)
    expect([...(census.liveAt.get("shared") ?? [])].sort()).toEqual([
      "2026-12-01T01:00:00.000Z",
      "2026-12-01T02:00:00.000Z",
    ])
    const report = await sweepCustodyStores({ gitAt: at, stores: await custodyStoreUniverse({ gitAt: at, root }), census })
    expect(report.retired.filter((entry) => entry.includes("/shared/"))).toEqual([
      `${gitDir}: ${envCustodyRef("shared", "2026-12-01T00:30:00.000Z", commit)}`,
    ])
    expect(allRefs(gitDir).filter((ref) => ref.startsWith("refs/yrd/env/shared/"))).toHaveLength(2)
  })

  it("sweeps a crashed bay's residue on the next open of a DIFFERENT bay", async () => {
    const root = repo("crash-residue")
    const env = join(tmp("crash-residue-env"), "next-bay")
    addWorktree(root, env)
    writeRecord(env, { version: 1, lifetime: "job", at: "2026-12-01T02:00:00.000Z", bay: "next-bay" })
    const gitDir = commonDir(root)
    const commit = git(root, ["rev-parse", "HEAD"]).trim()
    const crashed = envCustodyRef("crashed-bay", "2026-12-01T01:00:00.000Z", commit)
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "crashed-bay", at: "2026-12-01T01:00:00.000Z", sha: commit })
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "next-bay", at: "2026-12-01T02:00:00.000Z", sha: commit })
    const census = await readCustodyCensus({ gitAt: at, root })
    const report = await sweepCustodyStores({ gitAt: at, stores: await custodyStoreUniverse({ gitAt: at, root }), census })
    expect(report.retired).toContain(`${gitDir}: ${crashed}`)
    expect(allRefs(gitDir)).toContain(envCustodyRef("next-bay", "2026-12-01T02:00:00.000Z", commit))
    expect(allRefs(gitDir)).not.toContain(crashed)
  })

  it("sweeps an unregistered group while an unreadable record preserves everything", async () => {
    const root = repo("unreadable-record")
    const env = join(tmp("unreadable-record-env"), "env")
    addWorktree(root, env)
    const admin = git(env, ["rev-parse", "--absolute-git-dir"]).trim()
    writeFileSync(join(admin, "yrd-open.json"), "{ this is not json")
    const gitDir = commonDir(root)
    const commit = git(root, ["rev-parse", "HEAD"]).trim()
    const residue = envCustodyRef("residue", "2026-12-01T01:00:00.000Z", commit)
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "residue", at: "2026-12-01T01:00:00.000Z", sha: commit })
    const census = await readCustodyCensus({ gitAt: at, root })
    expect(census.preserveAll).toBe(true)
    expect(census.unreadable.join("\n")).toMatch(/env.*unreadable/u)
    const report = await sweepCustodyStores({ gitAt: at, stores: await custodyStoreUniverse({ gitAt: at, root }), census })
    expect(report.retired).toEqual([])
    expect(report.preserved).toContain(`${gitDir}: ${residue}`)
    expect(allRefs(gitDir)).toContain(residue)
  })

  it("retires a group across the stores that hold it", async () => {
    const { root, component } = superprojectWithComponent("group-retire")
    const inputs = await resolveCustodyInputs({ gitAt: at, root, commit: "HEAD" })
    const minted = await mintEnvCustodyGroup({ gitAt: at, bay: "both", at: "2026-12-01T01:00:00.000Z", inputs })
    expect(new Set(minted.map((entry) => entry.gitDir)).size).toBe(2)
    const outcomes = await retireEnvCustodyGroup({ gitAt: at, refs: minted })
    expect(outcomes.every((entry) => entry.outcome === "retired")).toBe(true)
    for (const entry of outcomes) expect(allRefs(entry.gitDir)).not.toContain(entry.ref)
  })
})
