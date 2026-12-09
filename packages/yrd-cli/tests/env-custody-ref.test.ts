/**
 * @failure Custody misses a recorded fixture repository or falls through into the enclosing repository.
 * @level integration
 * @consumer Yrd environment custody and retirement
 * @reach fs-walk <fixture-only: temporary repositories, worktrees, and retained custody directories created by these tests>
 */
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  compactOpenInstant,
  custodyOwner,
  custodyStoreUniverse,
  findEnvCustodyGroup,
  listRetainedCustody,
  RETAINED_CUSTODY_LIST_CONCURRENCY,
  encodeEnvBay,
  envCustodyLease,
  envCustodyRef,
  mintEnvCustodyGroup,
  mintEnvCustodyRef,
  moveToRetainedCustody,
  parseEnvCustodyRef,
  readCustodyCensus,
  resolveCustodyInputs,
  retainedCustodyKey,
  retainedCustodyRef,
  retireEnvCustodyRef,
  retireEnvCustodyGroup,
  sweepCustodyStores,
  sweepEnvCustodyRefs,
  type GitAt,
  type GitRun,
} from "../src/env-custody-ref.ts"

const scratch: string[] = []
const OWNER = "0123456789ab"
/** A retained-custody key: the env admin dir name and its opening instant, each one percent-encoded segment. */
const RKEY = retainedCustodyKey("env-admin", "2026-12-01T01:00:00.000Z")
const ref = (bay: string, at: string, sha: string): string => envCustodyRef(OWNER, bay, at, sha)

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" })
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
      return {
        code: 0,
        stdout: execFileSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8", stdio: "pipe" }),
        stderr: "",
      }
    } catch (error) {
      const stdout =
        typeof (error as { stdout?: unknown }).stdout === "string" ? (error as { stdout: string }).stdout : ""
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
    expect(envCustodyRef(OWNER, "b", "2026-12-01T03:21:20.285Z", "a".repeat(40))).toBe(
      `refs/yrd/env/${OWNER}/b/20261201T032120285Z/${"a".repeat(40)}`,
    )
    expect(parseEnvCustodyRef(envCustodyRef(OWNER, "b", "2026-12-01T03:21:20.285Z", "a".repeat(40)))).toEqual({
      owner: OWNER,
      bay: "b",
      at: "2026-12-01T03:21:20.285Z",
      sha: "a".repeat(40),
    })
    expect(custodyOwner("/tmp/one/common")).toBe(custodyOwner("/tmp/one/common"))
    expect(custodyOwner("/tmp/one/common")).not.toBe(custodyOwner("/tmp/two/common"))
    expect(parseEnvCustodyRef("refs/yrd/env/unreadable")).toBeUndefined()
  })

  it("mints create-only, is idempotent, refuses a missing object and a disagreeing ref", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const options = { git: run(gitDir), gitDir, owner: OWNER, bay: "bay", at: "2026-12-01T03:21:20.285Z", sha: commit }
    expect(await mintEnvCustodyRef(options)).toBe("created")
    expect(await mintEnvCustodyRef(options)).toBe("held")
    await expect(mintEnvCustodyRef({ ...options, sha: "b".repeat(40) })).rejects.toThrow(/not readable/u)
    await expect(mintEnvCustodyRef({ ...options, at: "2026-12-02T00:00:00.000Z" })).resolves.toBe("created")
  })

  it("retires exact-value, converges on repeat, and refuses a moved ref", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const target = ref("bay", "2026-12-01T03:21:20.285Z", commit)
    await mintEnvCustodyRef({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      bay: "bay",
      at: "2026-12-01T03:21:20.285Z",
      sha: commit,
    })
    expect(await retireEnvCustodyRef({ git: run(gitDir), gitDir, ref: target, sha: commit })).toBe("retired")
    expect(await retireEnvCustodyRef({ git: run(gitDir), gitDir, ref: target, sha: commit })).toBe("absent")
    await mintEnvCustodyRef({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      bay: "bay",
      at: "2026-12-01T03:21:20.285Z",
      sha: commit,
    })
    await expect(retireEnvCustodyRef({ git: run(gitDir), gitDir, ref: target, sha: "d".repeat(40) })).rejects.toThrow(
      /refusing to delete custody another writer moved/u,
    )
  })

  it("sweeps unregistered bays, keeps every live instant, and preserves unknown custody", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string, at: string) =>
      mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay, at, sha: commit })
    await mint("gone", "2026-12-01T01:00:00.000Z")
    await mint("gone", "2026-12-01T02:00:00.000Z")
    await mint("reused", "2026-12-01T01:00:00.000Z")
    await mint("reused", "2026-12-01T02:00:00.000Z")
    await mint("unknown", "2026-12-01T01:00:00.000Z")
    const outcome = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      liveAt: new Map([["reused", new Set(["2026-12-01T02:00:00.000Z"])]]),
      unknown: new Set(["unknown"]),
    })
    expect(outcome.retired.filter((ref) => ref.includes("/gone/"))).toHaveLength(2)
    expect(outcome.retired.filter((ref) => ref.includes("/reused/"))).toEqual([
      ref("reused", "2026-12-01T01:00:00.000Z", commit),
    ])
    expect(outcome.preserved).toContain(ref("reused", "2026-12-01T02:00:00.000Z", commit))
    expect(outcome.preserved).toContain(ref("unknown", "2026-12-01T01:00:00.000Z", commit))
  })

  it("survives scoped GC with a second borrower and prunes after the last owner retires", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string) =>
      mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay, at: "2026-12-01T01:00:00.000Z", sha: commit })
    await mint("first")
    await mint("second")
    execFileSync("git", ["--git-dir", gitDir, "update-ref", "-d", "refs/heads/main"])
    const retire = (bay: string) =>
      retireEnvCustodyRef({ git: run(gitDir), gitDir, ref: ref(bay, "2026-12-01T01:00:00.000Z", commit), sha: commit })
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
    await mintEnvCustodyRef({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      bay: "reused",
      at: "2026-12-01T01:00:00.000Z",
      sha: commit,
    })
    await mintEnvCustodyRef({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      bay: "reused",
      at: "2026-12-01T02:00:00.000Z",
      sha: commit,
    })
    const refs = git(gitDir, ["for-each-ref", "--format=%(refname)", `refs/yrd/env/${OWNER}/reused/`])
      .trim()
      .split("\n")
    expect(refs).toHaveLength(2)
  })

  it("keeps every live instant a bay names and retires an instant none names (A's leftover after B opens)", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string, at: string) =>
      mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay, at, sha: commit })
    await mint("reused-bay", "2026-12-01T01:00:00.000Z")
    await mint("reused-bay", "2026-12-01T02:00:00.000Z")
    const afterB = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      liveAt: new Map([["reused-bay", new Set(["2026-12-01T02:00:00.000Z"])]]),
    })
    expect(afterB.retired).toEqual([ref("reused-bay", "2026-12-01T01:00:00.000Z", commit)])
    expect(afterB.preserved).toContain(ref("reused-bay", "2026-12-01T02:00:00.000Z", commit))
    expect(git(gitDir, ["cat-file", "-e", `${commit}^{commit}`])).toBe("")
  })

  it("mints a real component input in the module store that holds it and survives that store's gc", async () => {
    const { root, component } = superprojectWithComponent("component-gc")
    const inputs = await resolveCustodyInputs({ gitAt: at, root, commit: "HEAD" })
    const rootHead = git(root, ["rev-parse", "HEAD"]).trim()
    expect(inputs.map((input) => input.named).sort()).toEqual(["", "km"])
    const moduleStore = commonDir(join(root, "km"))
    expect(moduleStore).toBe(join(root, ".git", "modules", "km"))
    await mintEnvCustodyGroup({ gitAt: at, owner: OWNER, bay: "gc-bay", at: "2026-12-01T01:00:00.000Z", inputs })
    // The root HEAD's ref lives in the root store; the component's ref lives in the component's module store.
    expect(allRefs(commonDir(root))).toContain(ref("gc-bay", "2026-12-01T01:00:00.000Z", rootHead))
    const componentRef = ref("gc-bay", "2026-12-01T01:00:00.000Z", component)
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
    const mint = (at: string) =>
      mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay: "shared", at, sha: commit })
    await mint("2026-12-01T00:30:00.000Z")
    await mint("2026-12-01T01:00:00.000Z")
    await mint("2026-12-01T02:00:00.000Z")
    const census = await readCustodyCensus({ gitAt: at, root })
    expect(census.preserveAll).toBe(false)
    expect([...(census.liveAt.get("shared") ?? [])].sort()).toEqual([
      "2026-12-01T01:00:00.000Z",
      "2026-12-01T02:00:00.000Z",
    ])
    const universe = await custodyStoreUniverse({ gitAt: at, root })
    const report = await sweepCustodyStores({
      gitAt: at,
      rootStore: commonDir(root),
      stores: universe.stores,
      census,
      owner: OWNER,
    })
    expect(report.retired.filter((entry) => entry.includes("/shared/"))).toEqual([
      `${gitDir}: ${ref("shared", "2026-12-01T00:30:00.000Z", commit)}`,
    ])
    expect(allRefs(gitDir).filter((entry) => entry.startsWith(`refs/yrd/env/${OWNER}/shared/`))).toHaveLength(2)
  })

  it("sweeps a crashed bay's residue on the next open of a DIFFERENT bay", async () => {
    const root = repo("crash-residue")
    const env = join(tmp("crash-residue-env"), "next-bay")
    addWorktree(root, env)
    writeRecord(env, { version: 1, lifetime: "job", at: "2026-12-01T02:00:00.000Z", bay: "next-bay" })
    const gitDir = commonDir(root)
    const commit = git(root, ["rev-parse", "HEAD"]).trim()
    const crashed = ref("crashed-bay", "2026-12-01T01:00:00.000Z", commit)
    await mintEnvCustodyRef({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      bay: "crashed-bay",
      at: "2026-12-01T01:00:00.000Z",
      sha: commit,
    })
    await mintEnvCustodyRef({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      bay: "next-bay",
      at: "2026-12-01T02:00:00.000Z",
      sha: commit,
    })
    const census = await readCustodyCensus({ gitAt: at, root })
    const universe = await custodyStoreUniverse({ gitAt: at, root })
    const report = await sweepCustodyStores({
      gitAt: at,
      rootStore: commonDir(root),
      stores: universe.stores,
      census,
      owner: OWNER,
    })
    expect(report.retired).toContain(`${gitDir}: ${crashed}`)
    expect(allRefs(gitDir)).toContain(ref("next-bay", "2026-12-01T02:00:00.000Z", commit))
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
    const residue = ref("residue", "2026-12-01T01:00:00.000Z", commit)
    await mintEnvCustodyRef({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      bay: "residue",
      at: "2026-12-01T01:00:00.000Z",
      sha: commit,
    })
    const census = await readCustodyCensus({ gitAt: at, root })
    expect(census.preserveAll).toBe(true)
    expect(census.unreadable.join("\n")).toMatch(/env.*unreadable/u)
    const universe = await custodyStoreUniverse({ gitAt: at, root })
    const report = await sweepCustodyStores({
      gitAt: at,
      rootStore: commonDir(root),
      stores: universe.stores,
      census,
      owner: OWNER,
    })
    expect(report.retired).toEqual([])
    expect(report.preserved).toContain(`${gitDir}: ${residue}`)
    expect(allRefs(gitDir)).toContain(residue)
  })

  // #42703 (live 2026-12-08, /hh/dev): three locked /hh/dev-rev landing worktrees were deleted around 2026-12-06
  // without `git worktree remove`. `rev-parse` inside each path failed, the census preserved EVERYTHING, and no sweep
  // retired a custody ref for days. Git still holds the registration's admin dir, so its record is read from there.
  // The same week, /hh/var/wt/41355's admin dir lost HEAD and commondir (its yrd-open.json stayed): git refuses the
  // gitfile from inside the directory, while the record is still readable from the common dir.
  it.each(["directory gone", "admin dir lost HEAD"] as const)(
    "reads a worktree git cannot locate (%s) from its admin dir, and still sweeps (#42703)",
    async (mode) => {
      const root = repo(`vanished-worktree-${mode.replaceAll(" ", "-")}`)
      const env = join(tmp("vanished-worktree-env"), "gone")
      addWorktree(root, env)
      writeRecord(env, { version: 1, lifetime: "job", at: "2026-12-01T02:00:00.000Z", bay: "gone" })
      git(root, ["worktree", "lock", "--reason", "landing (test)", env])
      if (mode === "directory gone") rmSync(env, { recursive: true, force: true })
      else rmSync(join(git(env, ["rev-parse", "--absolute-git-dir"]).trim(), "HEAD"))
      const gitDir = commonDir(root)
      const commit = git(root, ["rev-parse", "HEAD"]).trim()
      const kept = ref("gone", "2026-12-01T02:00:00.000Z", commit)
      const residue = ref("residue", "2026-12-01T01:00:00.000Z", commit)
      for (const [bay, at] of [
        ["gone", "2026-12-01T02:00:00.000Z"],
        ["residue", "2026-12-01T01:00:00.000Z"],
      ] as const) {
        await mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay, at, sha: commit })
      }

      const census = await readCustodyCensus({ gitAt: at, root })
      expect(census.unreadable).toEqual([])
      expect(census.preserveAll).toBe(false)
      expect([...(census.liveAt.get("gone") ?? [])]).toEqual(["2026-12-01T02:00:00.000Z"])
      const universe = await custodyStoreUniverse({ gitAt: at, root })
      const report = await sweepCustodyStores({
        gitAt: at,
        rootStore: gitDir,
        stores: universe.stores,
        census,
        owner: OWNER,
      })
      expect(report.retired).toContain(`${gitDir}: ${residue}`)
      expect(allRefs(gitDir)).toContain(kept)
      expect(allRefs(gitDir)).not.toContain(residue)
    },
  )

  it("keeps each root's group when a lender store is shared by two roots", async () => {
    const lender = store("lender")
    const commit = sha(lender)
    const ownerOne = custodyOwner("/roots/one")
    const ownerTwo = custodyOwner("/roots/two")
    const shared = envCustodyRef(ownerOne, "one-bay", "2026-12-01T01:00:00.000Z", commit)
    await mintEnvCustodyRef({
      git: run(lender),
      gitDir: lender,
      owner: ownerOne,
      bay: "one-bay",
      at: "2026-12-01T01:00:00.000Z",
      sha: commit,
    })
    const census = await readCustodyCensus({ gitAt: at, root: tmp("owner-two-root") })
    const outcome = await sweepEnvCustodyRefs({
      git: run(lender),
      gitDir: lender,
      owner: ownerTwo,
      graceStart: census.startedAt,
    })
    expect(outcome.retired).toEqual([])
    expect(outcome.foreign).toEqual([shared])
    expect(allRefs(lender)).toContain(shared)
  })

  it("sweeps a lender-held group once it is unnamed in its own root", async () => {
    const lender = store("lender-sweep")
    const commit = sha(lender)
    const ownerOne = custodyOwner("/roots/one")
    const shared = envCustodyRef(ownerOne, "one-bay", "2026-12-01T01:00:00.000Z", commit)
    await mintEnvCustodyRef({
      git: run(lender),
      gitDir: lender,
      owner: ownerOne,
      bay: "one-bay",
      at: "2026-12-01T01:00:00.000Z",
      sha: commit,
    })
    const outcome = await sweepEnvCustodyRefs({
      git: run(lender),
      gitDir: lender,
      owner: ownerOne,
      graceStart: "2026-12-01T15:00:00.000Z",
      liveAt: new Map(),
    })
    expect(outcome.retired).toEqual([shared])
    expect(outcome.graced).toEqual([])
    expect(allRefs(lender)).not.toContain(shared)
  })

  it("keeps a group minted between a sweep's census and its retire (grace window)", async () => {
    const gitDir = store("grace")
    const commit = sha(gitDir)
    const mintedAt = new Date().toISOString()
    const group = ref("racing", mintedAt, commit)
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay: "racing", at: mintedAt, sha: commit })
    const outcome = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      owner: OWNER,
      graceStart: mintedAt,
      liveAt: new Map(),
    })
    expect(outcome.retired).toEqual([])
    expect(outcome.graced).toEqual([group])
    expect(allRefs(gitDir)).toContain(group)
  })

  it("reports a worktree walk failure with its reason instead of swallowing it", async () => {
    const root = repo("walk-failure")
    const env = join(tmp("walk-failure-env"), "env")
    addWorktree(root, env)
    const admin = git(env, ["rev-parse", "--absolute-git-dir"]).trim()
    // A HEAD naming an object that does not exist makes the recorded-closure walk fail for this worktree.
    writeFileSync(join(admin, "HEAD"), `${"0".repeat(40)}\n`)
    const universe = await custodyStoreUniverse({ gitAt: at, root })
    expect(universe.skipped.length).toBeGreaterThan(0)
    expect(universe.skipped.map((entry) => `${entry.path} ${entry.why}`).join("\n")).toMatch(
      /(recorded closure walk failed|registered worktree is not readable|worktree list unreadable)/u,
    )
    expect(universe.stores.length).toBeGreaterThan(0)
  })

  it("skips an unregistered component and walks a registered sibling in its own store", async () => {
    const { root } = superprojectWithComponent("unregistered-component")
    const component = join(root, "km")
    git(root, ["submodule", "deinit", "-f", "--", "km"])
    expect(commonDir(component)).toBe(commonDir(root))

    const lender = repo("sibling-lender")
    const sibling = join(root, "z-sibling")
    git(root, ["clone", "--quiet", "--shared", lender, sibling])
    git(root, ["config", "-f", ".gitmodules", "submodule.z-sibling.path", "z-sibling"])
    git(root, ["config", "-f", ".gitmodules", "submodule.z-sibling.url", lender])
    git(root, ["add", ".gitmodules"])
    const siblingPin = git(sibling, ["rev-parse", "HEAD"]).trim()
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${siblingPin},z-sibling`])
    git(root, ["commit", "--quiet", "-m", "add sibling with alternate lender"])

    const treeReads = new Map<string, readonly string[]>()
    const traced: GitAt = (cwd) => async (args) => {
      if (args.includes("ls-tree")) treeReads.set(cwd, args)
      return git(cwd, args)
    }
    const universe = await custodyStoreUniverse({ gitAt: traced, root })

    expect(treeReads.has(component)).toBe(false)
    expect(treeReads.get(sibling)).toEqual([
      "--git-dir",
      commonDir(sibling),
      "ls-tree",
      siblingPin,
      "--",
      ".gitmodules",
    ])
    expect(universe.skipped).toContainEqual({
      path: component,
      why: expect.stringContaining("resolved to another repository"),
    })
    expect(universe.stores).toEqual(
      expect.arrayContaining([join(commonDir(root), "modules", "km"), commonDir(sibling), commonDir(lender)]),
    )

    await expect(resolveCustodyInputs({ gitAt: traced, root })).rejects.toThrow("resolved to another repository")
    expect(treeReads.has(component)).toBe(false)
  })

  it("finds a group by its opening prefix even after the environment's HEAD moved", async () => {
    const gitDir = store("moved-head")
    const commit = sha(gitDir)
    const openedAt = "2026-12-01T01:00:00.000Z"
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay: "moved", at: openedAt, sha: commit })
    // The ref names the OPEN commit; a close that recomputed today's HEAD would look for the wrong sha.
    const found = await findEnvCustodyGroup({
      gitAt: at,
      stores: [gitDir, join(tmp("not-a-store"), "missing.git")],
      owner: OWNER,
      bay: "moved",
      at: openedAt,
    })
    // A store that cannot be listed is reported, never read as "the group is absent here".
    expect(found.skipped).toHaveLength(1)
    expect(found.skipped[0]?.why).not.toBe("")
    expect(found.refs).toEqual([{ gitDir, ref: ref("moved", openedAt, commit), sha: commit }])
    const outcomes = await retireEnvCustodyGroup({ gitAt: at, refs: found.refs })
    expect(outcomes.map((entry) => entry.outcome)).toEqual(["retired"])
    expect(allRefs(gitDir)).not.toContain(ref("moved", openedAt, commit))
  })

  it("retires a group across the stores that hold it", async () => {
    const { root, component } = superprojectWithComponent("group-retire")
    const inputs = await resolveCustodyInputs({ gitAt: at, root, commit: "HEAD" })
    const minted = await mintEnvCustodyGroup({
      gitAt: at,
      owner: OWNER,
      bay: "both",
      at: "2026-12-01T01:00:00.000Z",
      inputs,
    })
    expect(new Set(minted.map((entry) => entry.gitDir)).size).toBe(2)
    const outcomes = await retireEnvCustodyGroup({ gitAt: at, refs: minted })
    expect(outcomes.every((entry) => entry.outcome === "retired")).toBe(true)
    for (const entry of outcomes) expect(allRefs(entry.gitDir)).not.toContain(entry.ref)
  })

  // @cto b3af0aaa: a store that is missing is the expected absence; one that exists but git or the filesystem cannot
  // read is a failure, and the store universe must name it with its cause, never drop it silently.
  it("skips a missing worktree as absent and names git's cause for one that exists but is not readable", async () => {
    const root = repo("universe-unreadable-worktree")
    const missing = join(tmp("universe-missing"), "gone")
    const broken = join(tmp("universe-broken"), "wt")
    addWorktree(root, missing)
    addWorktree(root, broken)
    rmSync(missing, { recursive: true, force: true })
    writeFileSync(join(broken, ".git"), "gitdir: /nonexistent/yrd-custody-admin\n")
    const universe = await custodyStoreUniverse({ gitAt: at, root })
    const why = (path: string) => universe.skipped.find((entry) => entry.path === path)?.why
    expect(why(missing)).toBe("registered worktree path is missing")
    expect(why(broken)).toMatch(
      /^registered worktree is not readable as a repository: yrd env custody: cannot read .*\/wt as a repository: .*does not point to a valid repository/s,
    )
  })

  it("names an existing module directory it cannot list instead of treating it as empty", async () => {
    const { root } = superprojectWithComponent("universe-unlistable-modules")
    const modules = join(commonDir(root), "modules")
    chmodSync(modules, 0o000)
    try {
      const universe = await custodyStoreUniverse({ gitAt: at, root })
      const entry = universe.skipped.find((skip) => skip.path === modules)
      expect(entry?.why).toMatch(/^module stores unlistable: yrd env custody: cannot list .*modules: .*EACCES/s)
    } finally {
      chmodSync(modules, 0o755)
    }
  })

  /** A git reader that feeds stdin, the shape `gitIn` gives a move transaction. */
  const atIn: GitAt = (cwd) => async (args, input) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", ...(input === undefined ? {} : { input }) })

  // #39966 (@cto 5330f3e3) condition 1: the move is one transaction per store, so a refused move leaves every old ref
  // and creates nothing; only a whole move leaves the new refs and no old ones.
  it("moves a group into the entry namespace in one transaction: refused leaves old, never neither", async () => {
    const root = repo("retained-move")
    const gitDir = commonDir(root)
    const first = git(root, ["rev-parse", "HEAD"]).trim()
    git(root, ["commit", "--quiet", "--allow-empty", "-m", "two"])
    const second = git(root, ["rev-parse", "HEAD"]).trim()
    const at0 = "2026-12-01T01:00:00.000Z"
    for (const commit of [first, second]) {
      await mintEnvCustodyRef({ git: run(gitDir), gitDir, owner: OWNER, bay: "bay", at: at0, sha: commit })
    }
    const refs = [first, second].map((commit) => ({ gitDir, ref: ref("bay", at0, commit), sha: commit }))
    // A foreign writer moved the second ref: its exact-value delete must refuse, and with it the whole move.
    git(root, ["update-ref", ref("bay", at0, second), first])
    await expect(moveToRetainedCustody({ gitAt: atIn, key: RKEY, owner: OWNER, refs })).rejects.toThrow(
      /every old ref there stays/u,
    )
    expect(allRefs(gitDir).filter((name) => name.startsWith("refs/yrd/"))).toEqual(
      [ref("bay", at0, first), ref("bay", at0, second)].sort(),
    )
    git(root, ["update-ref", ref("bay", at0, second), second])
    const moved = await moveToRetainedCustody({ gitAt: atIn, key: RKEY, owner: OWNER, refs })
    const expected = [first, second].map((commit) => retainedCustodyRef(RKEY, OWNER, commit)).sort()
    expect(moved.map((entry) => entry.ref).sort()).toEqual(expected)
    expect(allRefs(gitDir).filter((name) => name.startsWith("refs/yrd/"))).toEqual(expected)
    // The registry sweep lists refs/yrd/env/ only: an entry's namespace is never residue to it.
    const outcome = await sweepEnvCustodyRefs({ git: run(gitDir), gitDir, owner: OWNER })
    expect(outcome.retired).toEqual([])
    expect(allRefs(gitDir).filter((name) => name.startsWith("refs/yrd/"))).toEqual(expected)
  })

  // #39966 (@cto 5330f3e3) condition 2: gc counts the entry namespace as reachability, so a lender gc keeps the base a
  // borrowing store needs; the arm with no ref is the red: the same gc prunes it and the borrower cannot resolve it.
  it.each([
    { arm: "a retained-custody ref", held: true },
    { arm: "no ref", held: false },
  ])("lender gc --prune=now with $arm keeps a borrowed base: $held", ({ held }) => {
    const root = tmp("retained-gc")
    const lender = join(root, "lender.git")
    const borrower = join(root, "borrower.git")
    git(root, ["init", "--quiet", "--bare", lender])
    git(root, ["init", "--quiet", "--bare", borrower])
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }
    const blob = execFileSync("git", ["--git-dir", lender, "hash-object", "-w", "--stdin"], {
      input: "base\n",
      encoding: "utf8",
    }).trim()
    const tree = execFileSync("git", ["--git-dir", lender, "mktree"], {
      input: `100644 blob ${blob}\tbase.txt\n`,
      encoding: "utf8",
    }).trim()
    const base = execFileSync("git", ["--git-dir", lender, "commit-tree", tree, "-m", "base"], {
      env,
      encoding: "utf8",
    }).trim()
    writeFileSync(join(borrower, "objects", "info", "alternates"), `${join(lender, "objects")}\n`)
    const child = execFileSync("git", ["--git-dir", borrower, "commit-tree", tree, "-p", base, "-m", "child"], {
      env,
      encoding: "utf8",
    }).trim()
    git(root, ["--git-dir", borrower, "update-ref", "refs/heads/main", child])
    if (held) git(root, ["--git-dir", lender, "update-ref", retainedCustodyRef(RKEY, OWNER, base), base])
    git(root, ["--git-dir", lender, "gc", "--quiet", "--prune=now"])
    const resolves = (): boolean => {
      try {
        git(root, ["--git-dir", borrower, "rev-list", "--objects", "refs/heads/main"])
        return true
      } catch {
        // silent-fallback-allow: a failed rev-list IS the observation (the borrower cannot resolve its base).
        return false
      }
    }
    expect(resolves()).toBe(held)
  })

  // #42426: every env open and close sweeps custody across the whole worktree universe. On hab1 that is 536 worktrees
  // and ~9,400 module stores, and the sweep spent 8-10 minutes spawning one git per store and per closure step. The
  // git it runs must not grow with the number of worktrees that record the same pins and hold no custody refs.
  it("spends the same git calls on a universe sweep whether one or many worktrees share the pins", async () => {
    const { root } = superprojectWithComponent("sweep-cost")
    const census = await readCustodyCensus({ gitAt: at, root })
    const owner = custodyOwner(commonDir(root))
    const sweepCalls = async (): Promise<readonly string[]> => {
      const calls: string[] = []
      const traced: GitAt = (cwd) => async (args, input) => {
        calls.push(args.join(" "))
        return execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          stdio: "pipe",
          ...(input === undefined ? {} : { input }),
        })
      }
      const universe = await custodyStoreUniverse({ gitAt: traced, root })
      expect(universe.skipped).toEqual([])
      await sweepCustodyStores({ gitAt: traced, rootStore: commonDir(root), stores: universe.stores, census, owner })
      return calls
    }
    const addInitializedWorktree = (path: string): void => {
      addWorktree(root, path)
      git(path, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet"])
    }

    addInitializedWorktree(join(tmp("sweep-cost-one"), "env"))
    const one = await sweepCalls()
    for (let index = 0; index < 6; index += 1) addInitializedWorktree(join(tmp(`sweep-cost-${index}`), "env"))
    const many = await sweepCalls()

    // Each worktree's own module store is still in the universe (custody may be minted there)...
    const universe = await custodyStoreUniverse({ gitAt: at, root })
    expect(universe.stores.filter((path) => path.includes(`${join("worktrees", "")}`)).length).toBeGreaterThanOrEqual(7)
    // ...but finding and sweeping them costs no git per worktree.
    expect(many).toEqual(one)
  })

  // #42467: a close's sweep leased a module store git was deleting; the lease's mkdir -p put the store's lock dir
  // back, git's rmdir failed with "Directory not empty", and the registration was left without HEAD.
  it("never leases or recreates a store that has lost its HEAD, and names it", async () => {
    const root = repo("headless-store")
    const rootStore = commonDir(root)
    const gone = join(tmp("headless-gone"), "modules", "ag")
    const half = join(tmp("headless-half"), "modules", "km")
    mkdirSync(join(half, "objects"), { recursive: true })
    const census = await readCustodyCensus({ gitAt: at, root })
    const report = await sweepCustodyStores({
      gitAt: at,
      rootStore,
      stores: [gone, half, rootStore],
      census,
      owner: OWNER,
    })
    expect(existsSync(gone)).toBe(false)
    expect(readdirSync(half)).toEqual(["objects"])
    expect(report.skipped.map((entry) => entry.store).sort()).toEqual([gone, half].sort())
    for (const entry of report.skipped) expect(entry.why).toMatch(/no HEAD/u)
  })

  it("sweeps no store while a removal holds the root writer lease", async () => {
    const root = repo("root-serialized")
    const rootStore = commonDir(root)
    const lender = store("root-serialized-lender")
    const stale = envCustodyRef(OWNER, "gone-bay", "2026-12-01T01:00:00.000Z", sha(lender))
    await mintEnvCustodyRef({
      git: run(lender),
      gitDir: lender,
      owner: OWNER,
      bay: "gone-bay",
      at: "2026-12-01T01:00:00.000Z",
      sha: sha(lender),
    })
    const census = await readCustodyCensus({ gitAt: at, root })
    let release!: () => void
    const removing = new Promise<void>((resolve) => (release = resolve))
    let sweep: ReturnType<typeof sweepCustodyStores> | undefined
    await envCustodyLease(rootStore).run(async () => {
      sweep = sweepCustodyStores({ gitAt: at, rootStore, stores: [lender, rootStore], census, owner: OWNER })
      await new Promise((resolve) => setTimeout(resolve, 300))
      // The removal still holds the root lease: the lender's group must be untouched.
      expect(allRefs(lender)).toContain(stale)
      release()
      await removing
    })
    const report = await sweep!
    expect(report.retired).toEqual([`${lender}: ${stale}`])
    expect(allRefs(lender)).not.toContain(stale)
  })

  it("skips a busy store at once instead of waiting on it while it holds the root lease", async () => {
    const root = repo("busy-store")
    const rootStore = commonDir(root)
    const lender = store("busy-store-lender")
    await mintEnvCustodyRef({
      git: run(lender),
      gitDir: lender,
      owner: OWNER,
      bay: "gone-bay",
      at: "2026-12-01T01:00:00.000Z",
      sha: sha(lender),
    })
    const census = await readCustodyCensus({ gitAt: at, root })
    const report = await envCustodyLease(lender).run(() =>
      sweepCustodyStores({ gitAt: at, rootStore, stores: [lender, rootStore], census, owner: OWNER }),
    )
    expect(report.retired).toEqual([])
    expect(report.skipped).toEqual([{ store: lender, why: expect.stringMatching(/busy/u) }])
  }, 5_000)
})

/**
 * #42533 (@cto a62754b1): the retained-custody census listed 6,229 stores one `for-each-ref` at a time, about 490 s of
 * a live report run before any entry was proved. The same reads now run RETAINED_CUSTODY_LIST_CONCURRENCY at a time,
 * and the answer is the one the serial loop gave: every store's refs in store order, a failed store named, never empty.
 */
describe("retained custody census across many stores (#42533)", () => {
  it(`lists stores ${String(RETAINED_CUSTODY_LIST_CONCURRENCY)} at a time and answers in store order, naming a failed store`, async () => {
    expect(RETAINED_CUSTODY_LIST_CONCURRENCY).toBe(8)
    const stores = Array.from({ length: 19 }, (_, index) => `/stores/s${String(index).padStart(2, "0")}.git`)
    const shaOf = (store: string): string => store.slice(-6, -4).padStart(40, "a")
    const state = { inFlight: 0, maxInFlight: 0, calls: 0 }
    const fake: GitAt = (cwd) => async (args) => {
      state.calls += 1
      state.inFlight += 1
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
      // Later stores answer sooner, so an answer assembled by arrival would come back out of order.
      await new Promise((resolve) => setTimeout(resolve, 5 + (stores.length - stores.indexOf(cwd)) * 3))
      state.inFlight -= 1
      expect(args).toEqual([
        "--git-dir",
        cwd,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/yrd/retained-custody/",
      ])
      if (cwd === stores[7]) throw new Error("fatal: not a git repository")
      return `${retainedCustodyRef(RKEY, OWNER, shaOf(cwd))} ${shaOf(cwd)}\n`
    }
    const listed = await listRetainedCustody({ gitAt: fake, stores: [...stores, stores[0] as string] })
    expect(state.calls).toBe(stores.length)
    expect(state.maxInFlight).toBe(RETAINED_CUSTODY_LIST_CONCURRENCY)
    expect(listed.refs.map((one) => one.gitDir)).toEqual(stores.filter((store) => store !== stores[7]))
    expect(listed.skipped).toEqual([{ store: stores[7], why: expect.stringContaining("not a git repository") }])
    expect(listed.unparsed).toEqual([])
  })
})
