import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  compactOpenInstant,
  encodeEnvBay,
  envCustodyRef,
  mintEnvCustodyRef,
  parseEnvCustodyRef,
  retireEnvCustodyRef,
  sweepEnvCustodyRefs,
  type GitRun,
} from "../src/env-custody-ref.ts"

const scratch: string[] = []

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" })
}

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

function store(name = "store"): string {
  const root = mkdtempSync(join(tmpdir(), `env-custody-${name}-`))
  scratch.push(root)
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
    await expect(mintEnvCustodyRef({ ...options, bay: "other", sha: "c".repeat(40) })).rejects.toThrow(/not readable/u)
  })

  it("retires exact-value, converges on repeat, and refuses a moved ref", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const ref = envCustodyRef("bay", "2026-12-01T03:21:20.285Z", commit)
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "bay", at: "2026-12-01T03:21:20.285Z", sha: commit })
    expect(await retireEnvCustodyRef({ git: run(gitDir), gitDir, ref, sha: commit })).toBe("retired")
    expect(await retireEnvCustodyRef({ git: run(gitDir), gitDir, ref, sha: commit })).toBe("absent")
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "bay", at: "2026-12-01T03:21:20.285Z", sha: commit })
    await expect(
      retireEnvCustodyRef({ git: run(gitDir), gitDir, ref, sha: "d".repeat(40) }),
    ).rejects.toThrow(/refusing to delete custody another writer moved/u)
  })

  it("sweeps unregistered bays, keeps the live opening, and preserves unknown custody", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string, at: string) =>
      mintEnvCustodyRef({ git: run(gitDir), gitDir, bay, at, sha: commit })
    await mint("gone", "2026-12-01T01:00:00.000Z")
    await mint("gone", "2026-12-01T02:00:00.000Z")
    await mint("reused", "2026-12-01T01:00:00.000Z")
    await mint("reused", "2026-12-01T02:00:00.000Z")
    await mint("unknown", "2026-12-01T01:00:00.000Z")
    const outcome = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      unregistered: new Set(["gone"]),
      unknown: new Set(["unknown"]),
      liveAt: new Map<string, string | undefined>([
        ["reused", "2026-12-01T02:00:00.000Z"],
        ["unreadable-record", undefined],
      ]),
    })
    expect(outcome.retired.filter((ref) => ref.includes("/gone/"))).toHaveLength(2)
    expect(outcome.retired.filter((ref) => ref.includes("/reused/"))).toEqual([envCustodyRef("reused", "2026-12-01T01:00:00.000Z", commit)])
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

  it("bay-reuse: A's leftover group is swept when B opens, B's group stays; a missing record preserves all", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    const mint = (bay: string, at: string) =>
      mintEnvCustodyRef({ git: run(gitDir), gitDir, bay, at, sha: commit })
    // A opened, then its close teardown finished but its pin retirement failed: A's group survives.
    await mint("reused-bay", "2026-12-01T01:00:00.000Z")
    // B opens the same bay at a later instant.
    await mint("reused-bay", "2026-12-01T02:00:00.000Z")
    const afterB = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      unregistered: new Set<string>(),
      liveAt: new Map<string, string | undefined>([["reused-bay", "2026-12-01T02:00:00.000Z"]]),
    })
    expect(afterB.retired).toEqual([envCustodyRef("reused-bay", "2026-12-01T01:00:00.000Z", commit)])
    expect(afterB.preserved).toContain(envCustodyRef("reused-bay", "2026-12-01T02:00:00.000Z", commit))
    expect(git(gitDir, ["cat-file", "-e", `${commit}^{commit}`])).toBe("")
    // A registration with the same bay but a missing record preserves every group of that bay.
    await mint("reused-bay", "2026-12-01T03:00:00.000Z")
    const missingRecord = await sweepEnvCustodyRefs({
      git: run(gitDir),
      gitDir,
      unregistered: new Set<string>(),
      liveAt: new Map<string, string | undefined>([["reused-bay", undefined]]),
    })
    expect(missingRecord.retired).toEqual([])
    expect(missingRecord.preserved.filter((ref) => ref.includes("/reused-bay/"))).toHaveLength(2)
  })

  it("bay reuse mints a second group and never deletes the old one on mint", async () => {
    const gitDir = store()
    const commit = sha(gitDir)
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "reused", at: "2026-12-01T01:00:00.000Z", sha: commit })
    await mintEnvCustodyRef({ git: run(gitDir), gitDir, bay: "reused", at: "2026-12-01T02:00:00.000Z", sha: commit })
    const refs = git(gitDir, ["for-each-ref", "--format=%(refname)", "refs/yrd/env/reused/"]).trim().split("\n")
    expect(refs).toHaveLength(2)
  })
})
