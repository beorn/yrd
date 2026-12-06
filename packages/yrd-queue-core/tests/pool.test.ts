/**
 * The pool's own contract (#28503): a warm tree is REALLY reused.
 *
 * The queue-level regressions assert where a check ran and that the path is
 * pooled, and a FRESH materialization at the same path satisfies both. Measured
 * 2026-10-10 by @dev/4: at cc95eaf9c3 the store's seam answered only for the
 * reference checkout, so reset() refused the pooled cwd, borrow() forgot the
 * tree and materialized fresh, and every borrow was cold. What only this file
 * can show is the artifact the pool exists to keep - node_modules - surviving a
 * second borrow, with no refusal note on the way.
 *
 * @reach fs-walk <fixture-only: mkdtempSync pool roots, and the held trees this file moves aside and reads>
 */

import { execFileSync } from "node:child_process"
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { safeRemoveSync } from "removely"
import { afterAll, describe, expect, it } from "vitest"
import type { Git } from "../src/git.ts"
import { WorktreePool } from "../src/pool.ts"
import { installInputPaths } from "../src/install-inputs.ts"
import { SetupFailed } from "../src/worktree.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { gitSuperBin, gitSuperSha } from "../../../tests/support/git-super-bin.ts"
import type { GitAuthCure } from "../src/remote.ts"

const scratch: string[] = []
/** Fixtures deliberately OUTSIDE tmpdir(), where removely's default allowed root refuses them. */
const outsideScratch: string[] = []

afterAll(() => {
  for (const dir of scratch) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
  for (const dir of outsideScratch) {
    const parent = realpathSync(dirname(dir))
    safeRemoveSync(dir, { within: parent, allowedRoots: [parent], allowMissing: true })
  }
})

const WITNESS = join("node_modules", "cache-witness")

/** A repository and a pool over it, with the notes each borrow left behind. */
async function poolFixture(
  outside?: string,
  auth?: { reportGitAuthCure: (event: GitAuthCure) => void },
): Promise<{
  git: Git
  repo: string
  pool: WorktreePool
  newPool: () => WorktreePool
  notes: string[]
}> {
  const root = outside ?? mkdtempSync(join(tmpdir(), "yrd-pool-"))
  if (outside === undefined) scratch.push(root)
  else outsideScratch.push(root)
  const repo = join(root, "repo")
  mkdirSync(repo)
  const env = {
    ...process.env,
    YRD_GIT_SUPER_BIN: join(gitSuperBin, "git-super"),
    YRD_GIT_SUPER_SHA: gitSuperSha,
    ...(auth === undefined
      ? {}
      : {
          YRD_GITHUB_CREDENTIAL_HELPER: undefined,
          GIT_SUPER_AUTH_POLICY: JSON.stringify({ version: 1, helper: "!printf 'quit=1\\n'; exit 1", mode: "refuse" }),
        }),
  }
  const git = gitIn(repo, undefined, undefined, { env })
  await git(["init", "--quiet", "--initial-branch=main"])
  await git(["config", "user.email", "pool@yrd.test"])
  await git(["config", "user.name", "pool-fixture"])
  writeFileSync(join(repo, "target.txt"), "target\n")
  await git(["add", "target.txt"])
  await git(["commit", "--quiet", "-m", "target"])
  const hooksPath = join(root, "hooks")
  mkdirSync(hooksPath)
  const notes: string[] = []
  const options = {
    git,
    hooksPath,
    note: (cause: string) => notes.push(cause),
    ref: "main",
    repo,
    selection: git.selection,
    env,
    workdir: join(root, "queue"),
    ...(auth === undefined ? {} : { populateReference: true, ...auth }),
  }
  // The queue makes a NEW pool every round (#28503 keeps the warm tree, not the object), so a case that must
  // hold across the round boundary builds its second round through this, not by borrowing twice from one object.
  const newPool = (): WorktreePool => new WorktreePool({ ...options })
  return { git, newPool, notes, pool: newPool(), repo }
}

/** The queue must remove config auth written by a prior check before reusing its pool. */
it("cures auth config on the queue reference and warm pooled checkout with policy alone", async () => {
  const reports: GitAuthCure[] = []
  const { git, repo, pool, newPool } = await poolFixture(undefined, {
    reportGitAuthCure: (event) => reports.push(event),
  })
  const commit = await withLocalSubmodule(repo, git)
  await git(["config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret"])
  const first = await borrowWithCache(pool, commit)
  expect(await git(["config", "--local", "--list"])).not.toContain("fixture-secret")
  await git(["config", "extensions.worktreeConfig", "true"])
  const warm = gitIn(first)
  await warm(["config", "--worktree", "credential.helper", "!echo fixture-secret"])
  const warmChild = gitIn(join(first, "vendor/pkg"))
  await warmChild(["config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret"])
  const second = await newPool().borrow({ commit, role: "candidate", targetSha: commit })
  expect(second.path).toBe(first)
  expect(existsSync(join(first, WITNESS))).toBe(true)
  expect(await warm(["config", "--worktree", "--list"])).not.toContain("fixture-secret")
  expect(await warmChild(["config", "--local", "--list"])).not.toContain("fixture-secret")
  expect(reports).toEqual([
    { repo, key: "http.<url>.extraheader", outcome: "cured" },
    { repo: first, key: "credential.helper", outcome: "cured" },
    { repo: join(first, "vendor/pkg"), key: "http.<url>.extraheader", outcome: "cured" },
  ])
  await second.remove()
})

/** Borrow, leave an install cache where a setup would have, and give the tree back. */
async function borrowWithCache(pool: WorktreePool, commit: string): Promise<string> {
  const tree = await pool.borrow({ commit, role: "candidate", targetSha: commit })
  mkdirSync(join(tree.path, "node_modules"), { recursive: true })
  writeFileSync(join(tree.path, WITNESS), "retained install cache\n")
  await pool.give(tree)
  return tree.path
}

/** A real local child at vendor/pkg on a new commit, so the pool builds a submodule-bearing tree over --reference. */
async function withLocalSubmodule(repo: string, git: Git): Promise<string> {
  const sub = join(repo, "..", "sub")
  mkdirSync(sub)
  writeFileSync(join(sub, "lib.ts"), "export const lib = 1\n")
  const subGit = gitIn(sub)
  await subGit(["init", "--quiet", "--initial-branch=main"])
  await subGit(["config", "user.email", "pool@yrd.test"])
  await subGit(["config", "user.name", "pool-fixture"])
  await subGit(["add", "lib.ts"])
  await subGit(["commit", "--quiet", "-m", "sub"])
  // Build the local fixture before the pool exercises its checked transport.
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    "--quiet",
    sub,
    "vendor/pkg",
  ])
  await git(["commit", "--quiet", "-m", "add submodule"])
  return (await git(["rev-parse", "HEAD"])).trim()
}

it("keeps the warm tree and its install cache across a second borrow", async () => {
  const { git, notes, pool, repo } = await poolFixture()
  const commit = await withLocalSubmodule(repo, git)

  const first = await borrowWithCache(pool, commit)
  const second = await pool.borrow({ commit, role: "candidate", targetSha: commit })

  expect(second.path).toBe(first)
  expect(existsSync(join(second.path, WITNESS))).toBe(true)
  expect(existsSync(join(second.path, "vendor", "pkg", ".git"))).toBe(true)
  expect(notes).toEqual([])
  await second.remove()
})

it("refuses reuse only for a tracked change inside a submodule, never for an untracked file", async () => {
  const { git, notes, pool, repo } = await poolFixture()
  const commit = await withLocalSubmodule(repo, git)

  const first = await borrowWithCache(pool, commit)
  expect(existsSync(join(first, "vendor", "pkg", ".git"))).toBe(true)

  // Round two: an untracked file inside the submodule is cleaned, not refused.
  writeFileSync(join(first, "vendor", "pkg", "untracked.txt"), "untracked\n")
  const second = await pool.borrow({ commit, role: "candidate", targetSha: commit })
  expect(second.path).toBe(first)
  expect(existsSync(join(second.path, WITNESS))).toBe(true)
  expect(existsSync(join(second.path, "vendor", "pkg", "untracked.txt"))).toBe(false)
  expect(notes).toEqual([])
  await pool.give(second)

  // Round three: a TRACKED change inside the submodule refuses by name, so the
  // round is judged on a fresh tree rather than on bytes a check wrote.
  writeFileSync(join(first, "vendor", "pkg", "lib.ts"), "export const lib = 2\n")
  const third = await pool.borrow({ commit, role: "candidate", targetSha: commit })
  expect(notes.join(" ")).toContain("tracked modification")
  expect(existsSync(join(third.path, WITNESS))).toBe(false)
  await third.remove()
})

/**
 * A scratch root OUTSIDE `tmpdir()`, which is the whole point of the 28751 case:
 * removely's DEFAULT `allowedRoots` is [tmpdir()], so a fixture under mkdtemp()
 * proves nothing about the real pool, whose trees live at
 * /hh/var/yrd-workdir/<repo>/worktrees/pool while the service's TMPDIR is
 * /hh/dev/.git/yrd/tmp. `homedir()` is NOT reliably outside it — the Vitest home
 * guard pins HOME to `<run root>/home`, i.e. INSIDE tmpdir(), measured 2026-10-10
 * — so prefer tmpdir()'s own parent, outside by construction, and fall back to
 * homedir() where that parent is not writable.
 */
function scratchOutsideTmpdir(): string {
  const tmp = resolve(tmpdir())
  const candidates = [dirname(tmp), homedir()].filter((candidate) => {
    const parent = resolve(candidate)
    return parent !== tmp && !parent.startsWith(`${tmp}${sep}`)
  })
  const refused: string[] = []
  for (const parent of candidates) {
    try {
      accessSync(parent, constants.W_OK)
      return mkdtempSync(join(parent, ".yrd-pool-selftest-"))
    } catch {
      // silent-fallback-allow: a directory this process cannot write is not the
      // fixture's host, so the next candidate must carry it; the throw below
      // names every host refused rather than leaving a bare empty result.
      refused.push(parent)
    }
  }
  throw new Error(`pool fixture: no writable root outside ${tmp} to host the 28751 case; refused ${refused.join(", ")}`)
}

it("discards a dirty warm tree whose pool root is outside tmpdir (28751: allowedRoots)", async () => {
  const { git, notes, pool, repo } = await poolFixture(scratchOutsideTmpdir())
  const commit = await withLocalSubmodule(repo, git)

  const first = await borrowWithCache(pool, commit)
  // A tracked change is what refuses reuse; the REMOVAL that follows it is the
  // one whose containment root is outside removely's default allowed roots.
  writeFileSync(join(first, "vendor", "pkg", "lib.ts"), "export const lib = 2\n")

  const second = await pool.borrow({ commit, role: "candidate", targetSha: commit })
  expect(notes.join(" ")).toContain("tracked modification")
  expect(second.path).toBe(first)
  expect(existsSync(join(second.path, WITNESS))).toBe(false)
  await second.remove()
})

/** The one tree a hold moved aside for `role`, read from the pool beside the slot. */
function heldTrees(slot: string): string[] {
  // `<workdir>/worktrees/pool/<ref>/<role>` -> `<workdir>/worktrees/pool/held/<ref>/<role>-<stamp>`
  const held = join(dirname(dirname(slot)), "held", basename(dirname(slot)))
  return existsSync(held)
    ? readdirSync(held)
        .filter((entry) => entry.startsWith(`${basename(slot)}-`))
        .map((entry) => join(held, entry))
    : []
}

/**
 * @cto 2026-11-22 (#34952): a path inside the pooled tree is containment evidence, not proof of who wrote the bytes.
 * The clean's own discard set is read first, and a tree that holds another writer's repository is moved aside
 * intact instead of being cleaned or removed.
 */
it("holds a warm tree whose discard set holds an independent repository, and keeps its files", async () => {
  const { git, newPool, notes, pool } = await poolFixture()
  const commit = (await git(["rev-parse", "HEAD"])).trim()

  const first = await pool.borrow({ commit, role: "candidate", targetSha: commit })
  // Another writer's repository inside the pooled checkout, at no path the candidate tracks or gitlinks.
  mkdirSync(join(first.path, "elsewhere", ".git"), { recursive: true })
  writeFileSync(join(first.path, "elsewhere", ".git", "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(first.path, "elsewhere", "work.txt"), "tracked by the other repository\n")
  await pool.give(first)
  expect(readFileSync(join(first.path, "elsewhere", "work.txt"), "utf8")).toBe("tracked by the other repository\n")

  const second = await newPool().borrow({ commit, role: "candidate", targetSha: commit })
  expect(second.path).toBe(first.path)
  expect(existsSync(join(second.path, "elsewhere"))).toBe(false)
  expect(notes.some((note) => note.includes("held, not cleaned"))).toBe(true)

  const kept = heldTrees(first.path)
  expect(kept).toHaveLength(1)
  expect(readFileSync(join(kept[0] ?? "", "elsewhere", "work.txt"), "utf8")).toBe("tracked by the other repository\n")
  await second.remove()
})

it("holds a warm tree with a subtree it cannot read, instead of treating it as absent", async () => {
  const { git, notes, pool } = await poolFixture()
  const commit = (await git(["rev-parse", "HEAD"])).trim()

  const first = await pool.borrow({ commit, role: "candidate", targetSha: commit })
  mkdirSync(join(first.path, "private"))
  writeFileSync(join(first.path, "private", "secret.txt"), "not this program's bytes\n")
  chmodSync(join(first.path, "private"), 0o000)
  try {
    const second = await pool.borrow({ commit, role: "candidate", targetSha: commit })
    expect(second.path).toBe(first.path)
    expect(notes.some((note) => note.includes("unreadable"))).toBe(true)
    const kept = heldTrees(first.path)
    expect(kept).toHaveLength(1)
    chmodSync(join(kept[0] ?? "", "private"), 0o700)
    expect(readFileSync(join(kept[0] ?? "", "private", "secret.txt"), "utf8")).toBe("not this program's bytes\n")
    await second.remove()
  } finally {
    // The moved copy is the only survivor; the slot tree was renamed, so restoring here is best-effort.
    if (existsSync(join(first.path, "private"))) chmodSync(join(first.path, "private"), 0o700)
  }
})

/**
 * The depth this check walks stops somewhere, and a subtree past it that was never read is unknown, not pool
 * scratch: a repository nested deeper must hold the tree rather than be deleted by the clean (@dev/15, #34952).
 */
it("holds a warm tree whose other writer's repository sits past the inspected depth", async () => {
  const { git, newPool, notes, pool } = await poolFixture()
  const commit = (await git(["rev-parse", "HEAD"])).trim()

  const first = await pool.borrow({ commit, role: "candidate", targetSha: commit })
  const nested = Array.from({ length: 10 }, (_, index) => `d${index + 1}`)
  const deep = join(first.path, ...nested)
  mkdirSync(join(deep, ".git"), { recursive: true })
  writeFileSync(join(deep, ".git", "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(deep, "work.txt"), "tracked by the other repository\n")
  await pool.give(first)
  expect(readFileSync(join(deep, "work.txt"), "utf8")).toBe("tracked by the other repository\n")

  const second = await newPool().borrow({ commit, role: "candidate", targetSha: commit })
  expect(second.path).toBe(first.path)
  expect(existsSync(join(second.path, "d1"))).toBe(false)
  expect(notes.some((note) => note.includes("uninspected depth"))).toBe(true)

  const kept = heldTrees(first.path)
  expect(kept).toHaveLength(1)
  expect(readFileSync(join(kept[0] ?? "", ...nested, "work.txt"), "utf8")).toBe("tracked by the other repository\n")
  await second.remove()
})

/**
 * Queue-30s phase 0(c) (@cto 13ab61c1): a warm tree runs its setup again only when that setup could have a
 * different result. A setup that wrote only into node_modules, under the same `setup:` line, with no install input
 * moved since, still holds; everything else runs as before.
 */
describe("setup once per change", () => {
  /** One setup spec whose every run appends a line to node_modules/runs, so a test can count runs. */
  /** Each round writes its own log directory, as the queue's rounds do, so `spec()` hands out a new one per borrow. */
  function countingSetup(extra = ""): {
    spec: () => { run: string; logDir: string; tmpdir: string }
    runs: (tree: string) => number
  } {
    const dir = mkdtempSync(join(tmpdir(), "yrd-pool-setup-"))
    scratch.push(dir)
    mkdirSync(join(dir, "tmp"))
    let round = 0
    return {
      spec: () => {
        round += 1
        const logDir = join(dir, `round-${String(round)}`)
        mkdirSync(logDir)
        return {
          run: `mkdir -p node_modules && echo ran >> node_modules/runs${extra}`,
          logDir,
          tmpdir: join(dir, "tmp"),
        }
      },
      runs: (tree) =>
        existsSync(join(tree, "node_modules", "runs"))
          ? readFileSync(join(tree, "node_modules", "runs"), "utf8")
              .trim()
              .split("\n").length
          : 0,
    }
  }

  async function commitFile(git: Git, repo: string, path: string, body: string): Promise<string> {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), body)
    await git(["add", path])
    await git(["commit", "--quiet", "-m", `change ${path}`])
    return (await git(["rev-parse", "HEAD"])).trim()
  }

  it("reuses a passing setup while no install input moves, and runs it again when a package.json moves", async () => {
    const { git, newPool, notes, repo } = await poolFixture()
    const setup = countingSetup()
    const first = await commitFile(git, repo, "package.json", '{"name":"fixture"}\n')

    const one = await newPool().borrow({ commit: first, role: "candidate", targetSha: first, setup: setup.spec() })
    expect(setup.runs(one.path)).toBe(1)
    await newPool().give(one)

    // A source-only change: the next round's setup would install exactly what the first one did.
    const source = await commitFile(git, repo, "src/app.ts", "export const app = 1\n")
    const reused: string[] = []
    const two = await newPool().borrow({
      commit: source,
      role: "candidate",
      targetSha: first,
      setup: setup.spec(),
      reused: ({ since }) => reused.push(since),
    })
    expect(two.path).toBe(one.path)
    expect(setup.runs(two.path)).toBe(1)
    expect(reused).toEqual([first])
    await newPool().give(two)

    // A manifest moves: the install could differ, so setup runs.
    const manifest = await commitFile(git, repo, "packages/web/package.json", '{"name":"web"}\n')
    const three = await newPool().borrow({
      commit: manifest,
      role: "candidate",
      targetSha: first,
      setup: setup.spec(),
      reused: ({ since }) => reused.push(since),
    })
    expect(setup.runs(three.path)).toBe(2)
    expect(reused).toEqual([first])
    expect(notes).toEqual([])
    await three.remove()
  })

  it("runs every time a setup that writes outside node_modules, since the reset's clean deletes what it wrote", async () => {
    const { git, newPool, repo } = await poolFixture()
    const setup = countingSetup(" && echo link > generated-link")
    const first = await commitFile(git, repo, "package.json", '{"name":"fixture"}\n')

    const one = await newPool().borrow({ commit: first, role: "candidate", targetSha: first, setup: setup.spec() })
    await newPool().give(one)
    const source = await commitFile(git, repo, "src/app.ts", "export const app = 1\n")
    const reused: string[] = []
    const two = await newPool().borrow({
      commit: source,
      role: "candidate",
      targetSha: first,
      setup: setup.spec(),
      reused: ({ since }) => reused.push(since),
    })

    expect(setup.runs(two.path)).toBe(2)
    expect(existsSync(join(two.path, "generated-link"))).toBe(true)
    expect(reused).toEqual([])
    await two.remove()
  })

  it("never reuses across a setup that did not finish: the stamp is gone before setup starts", async () => {
    const { git, newPool, repo } = await poolFixture()
    const setup = countingSetup()
    const first = await commitFile(git, repo, "package.json", '{"name":"fixture"}\n')
    const one = await newPool().borrow({ commit: first, role: "candidate", targetSha: first, setup: setup.spec() })
    await newPool().give(one)

    // Round C moves bun.lock, its install writes, and the round dies before the stamp (a queue restart): any
    // throw that is not SetupFailed, so the warm tree is kept rather than discarded.
    const moved = await commitFile(git, repo, "bun.lock", "lock-c\n")
    await expect(
      newPool().borrow({
        commit: moved,
        role: "candidate",
        targetSha: first,
        setup: setup.spec(),
        record: () => {
          throw new Error("round killed after install, before its stamp")
        },
      }),
    ).rejects.toThrow("round killed after install, before its stamp")

    // Round D has A's install inputs again. Its setup must run: the tree holds C's install, not A's.
    await git(["rm", "--quiet", "bun.lock"])
    await git(["commit", "--quiet", "-m", "back to A's install inputs"])
    const back = (await git(["rev-parse", "HEAD"])).trim()
    const reused: string[] = []
    const three = await newPool().borrow({
      commit: back,
      role: "candidate",
      targetSha: first,
      setup: setup.spec(),
      reused: ({ since }) => reused.push(since),
    })
    expect(three.path).toBe(one.path)
    expect(reused).toEqual([])
    expect(setup.runs(three.path)).toBe(3)
    await three.remove()
  })

  it("counts a patch, bunfig.toml and .npmrc as install inputs, since a lockfile records a patch's path only", async () => {
    const { git, repo } = await poolFixture()
    const base = await commitFile(git, repo, "package.json", '{"name":"fixture"}\n')
    const patch = await commitFile(git, repo, "patches/left-pad@1.3.0.patch", "--- a\n+++ b\n")
    const bunfig = await commitFile(git, repo, "bunfig.toml", "[install]\n")
    const npmrc = await commitFile(git, repo, "packages/web/.npmrc", "save-exact=true\n")
    expect(await installInputPaths(git, base, patch)).toEqual(["patches/left-pad@1.3.0.patch"])
    expect(await installInputPaths(git, patch, bunfig)).toEqual(["bunfig.toml"])
    expect(await installInputPaths(git, bunfig, npmrc)).toEqual(["packages/web/.npmrc"])
  })

  it("runs setup, saying why, when the stamp holds valid JSON of the wrong shape", async () => {
    const { git, newPool, notes, repo } = await poolFixture()
    const setup = countingSetup()
    const first = await commitFile(git, repo, "package.json", '{"name":"fixture"}\n')
    const one = await newPool().borrow({ commit: first, role: "candidate", targetSha: first, setup: setup.spec() })
    const stamp = (
      await gitIn(one.path)(["rev-parse", "--path-format=absolute", "--git-path", "yrd-pool-setup.json"])
    ).trim()
    writeFileSync(stamp, "null\n")
    await newPool().give(one)

    const two = await newPool().borrow({ commit: first, role: "candidate", targetSha: first, setup: setup.spec() })
    expect(setup.runs(two.path)).toBe(2)
    expect(notes).toEqual([
      "setup re-runs: the pooled candidate tree's setup stamp could not be read: the stamp is not an object: null",
    ])
    await two.remove()
  })

  it("runs setup again when the setup line itself changes", async () => {
    const { git, newPool, repo } = await poolFixture()
    const setup = countingSetup()
    const first = await commitFile(git, repo, "package.json", '{"name":"fixture"}\n')

    const one = await newPool().borrow({ commit: first, role: "candidate", targetSha: first, setup: setup.spec() })
    await newPool().give(one)
    const fresh = setup.spec()
    const changedLine = { ...fresh, run: `${fresh.run} && true` }
    const two = await newPool().borrow({ commit: first, role: "candidate", targetSha: first, setup: changedLine })

    expect(setup.runs(two.path)).toBe(2)
    await two.remove()
  })
})
