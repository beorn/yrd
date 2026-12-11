/**
 * @failure 44145: `yrd env close` refuses a clean worktree carrying a leftover checkout of a
 *          submodule removed from the superproject (e.g. `vendor/terminfo.dev` after #40995) as
 *          `?? vendor/terminfo.dev/`. It must close when clean, with HEAD and every local branch
 *          on its remote and no stash, and refuse naming the exact unique work otherwise.
 * @level l2 (real CLI, real bare remotes, real submodule removal, real linked worktree)
 * @consumer seats and Yrd cleanup closing worktrees opened before a submodule removal
 * @reach fs-walk <fixture-only: temporary native Git repositories under tmpdir>
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import * as removely from "removely"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import type { YrdCliIO } from "../src/types.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

vi.mock("removely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("removely")>()
  return {
    ...actual,
    inspectProcessCensus: vi.fn(actual.inspectProcessCensus),
    inspectProcessCwds: vi.fn(actual.inspectProcessCwds),
  }
})

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

beforeEach(async () => {
  const actual = await vi.importActual<typeof import("removely")>("removely")
  const observed = await actual.inspectProcessCensus({ scope: "same-uid", sources: ["cwd"], deadlineMs: 2000 })
  const permitted = { ...observed, rows: [], coverage: { ...observed.coverage, complete: true, unreadable: [] } }
  vi.mocked(removely.inspectProcessCensus).mockResolvedValue(permitted)
  vi.mocked(removely.inspectProcessCwds).mockResolvedValue({
    ...observed,
    rows: [],
    coverage: { ...observed.coverage, complete: true, unreadable: [] },
  } as unknown as Awaited<ReturnType<typeof actual.inspectProcessCwds>>)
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

async function setupRemovedSubmoduleEnv(label: string) {
  const root = mkdtempSync(join(tmpdir(), `yrd-44145-${label}-`))
  roots.push(root)
  const seed = gitIn(root)

  const subRemote = join(root, "retired-remote.git")
  const subSeed = join(root, "retired-seed")
  mkdirSync(subSeed, { recursive: true })
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", subRemote])
  const subGit = gitIn(subSeed)
  await subGit(["init", "--quiet", "--initial-branch=main"])
  await subGit(["config", "user.email", "44145@yrd.test"])
  await subGit(["config", "user.name", "yrd"])
  writeFileSync(join(subSeed, ".gitignore"), "node_modules/\n")
  writeFileSync(join(subSeed, "index.ts"), "export const retired = 1\n")
  await subGit(["add", ".gitignore", "index.ts"])
  await subGit(["commit", "--quiet", "-m", "initial retired submodule"])
  await subGit(["remote", "add", "origin", subRemote])
  await subGit(["push", "--quiet", "-u", "origin", "main"])

  const superRemote = join(root, "super-remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", superRemote])
  await seed(["clone", "--quiet", superRemote, work])
  const workGit = gitIn(work)
  await workGit(["config", "user.email", "44145@yrd.test"])
  await workGit(["config", "user.name", "yrd"])
  writeFileSync(join(work, "README.md"), "super\n")
  await workGit(["add", "README.md"])
  await workGit(["commit", "--quiet", "-m", "initial super"])
  await workGit(["submodule", "add", "--quiet", subRemote, "vendor/retired"])
  await workGit(["commit", "--quiet", "-m", "add vendor/retired submodule"])
  await workGit(["push", "--quiet", "-u", "origin", "main"])

  // Open a linked worktree inside .bays (an environment root) before the removal.
  mkdirSync(join(work, ".bays"), { recursive: true })
  const wt = join(work, ".bays", "wt-old")
  await workGit(["worktree", "add", "--quiet", "-b", `task/44145-${label}`, wt, "main"])
  const wtGit = gitIn(wt)
  await wtGit(["submodule", "update", "--init", "--quiet", "vendor/retired"])
  // Ignored dependency folder inside the leftover checkout.
  mkdirSync(join(wt, "vendor/retired/node_modules/pkg"), { recursive: true })
  writeFileSync(join(wt, "vendor/retired/node_modules/pkg/index.js"), "module.exports = 1\n")

  // Remove the submodule on superproject main and advance the worktree past it.
  await workGit(["rm", "--quiet", "-f", "vendor/retired"])
  await workGit(["commit", "--quiet", "-m", "chore: remove vendor/retired from superproject"])
  await workGit(["push", "--quiet", "origin", "main"])
  await wtGit(["merge", "--quiet", "--ff-only", "origin/main"])

  const leftover = join(wt, "vendor/retired")
  const leftoverGit = gitIn(leftover)
  await leftoverGit(["config", "user.email", "44145@yrd.test"])
  await leftoverGit(["config", "user.name", "yrd"])

  return { root, work, wt, leftover, leftoverGit }
}

describe("yrd env close with leftover checkout of a removed submodule (#44145)", () => {
  it("closes a worktree with a clean leftover checkout of a removed submodule", async () => {
    const fx = await setupRemovedSubmoduleEnv("clean")

    const dry = capture(fx.work)
    expect(
      await runYrdProcess(["bun", "yrd", "env", "close", fx.wt, "--dry-run", "--json"], dry.io),
      dry.stderr(),
    ).toBe(0)

    const close = capture(fx.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", fx.wt, "--json"], close.io), close.stderr()).toBe(0)
    expect(existsSync(fx.wt)).toBe(false)
  })

  it("refuses and names an edited file inside the leftover checkout", async () => {
    const fx = await setupRemovedSubmoduleEnv("edited")
    writeFileSync(join(fx.leftover, "index.ts"), "export const retired = 99\n")

    const close = capture(fx.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", fx.wt, "--json"], close.io), close.stderr()).toBe(2)
    expect(close.stderr()).toContain("vendor/retired")
    expect(close.stderr()).toContain("index.ts")
    expect(existsSync(fx.wt)).toBe(true)
  })

  it("refuses and names an unpushed commit inside the leftover checkout", async () => {
    const fx = await setupRemovedSubmoduleEnv("unpushed")
    writeFileSync(join(fx.leftover, "extra.ts"), "export const extra = 1\n")
    await fx.leftoverGit(["add", "extra.ts"])
    await fx.leftoverGit(["commit", "--quiet", "-m", "unique unpushed commit"])
    const shortSha = (await fx.leftoverGit(["rev-parse", "--short", "HEAD"])).trim()

    const close = capture(fx.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", fx.wt, "--json"], close.io), close.stderr()).toBe(2)
    expect(close.stderr()).toContain("vendor/retired")
    expect(close.stderr()).toContain(shortSha)
    expect(close.stderr()).toContain("unique unpushed commit")
    expect(existsSync(fx.wt)).toBe(true)
  })

  it("refuses and names a stash inside the leftover checkout", async () => {
    const fx = await setupRemovedSubmoduleEnv("stash")
    writeFileSync(join(fx.leftover, "index.ts"), "export const stashed = 1\n")
    await fx.leftoverGit(["stash", "push", "--quiet", "-m", "wip stash entry"])

    const close = capture(fx.work)
    expect(await runYrdProcess(["bun", "yrd", "env", "close", fx.wt, "--json"], close.io), close.stderr()).toBe(2)
    expect(close.stderr()).toContain("vendor/retired")
    expect(close.stderr()).toContain("stash")
    expect(close.stderr()).toContain("wip stash entry")
    expect(existsSync(fx.wt)).toBe(true)
  })
})
