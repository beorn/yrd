/**
 * @failure 37934: a registered environment whose checkout is gone outlived the sweep — 27 of 72 rows on
 *          2026-11-22, 1 of 147 on 2026-12-18 (`/hh/var/wt/ci-cand-4c985347-5e3717a7b91b2d5a694cffc4`, held by
 *          a dead `pid:` lock). `yrd env list` is read as live, so such a row is residue that misinforms every
 *          custody reader (the nightly software-update check HOLDed a night on one). An absent checkout has
 *          nothing left to close, so the sweep drops that one registration and keeps its submodule stores. Git's
 *          own prune would drop every missing folder's registration, with the submodule stores inside each.
 * @level   l2 (a real bare remote, a real clone, real worktree registrations, a real open record)
 * @consumer the queue round's post-judgment environment cleanup
 * @reach   fs-walk <fixture-only: the registry, environment and close-request trees this fixture makes under the OS temp root>
 * @testonly none — the child-observation and census seams are module mocks (a namespace binding of an installed
 *           ESM package cannot be replaced by a spy in standalone CI); no production symbol exists for this test.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import type { QueueConfig } from "@yrd/queue-core"
import { createEnvironmentCleanup } from "../src/env-cleanup.ts"
import { writeEnvOpenRecord } from "../src/env-open-record.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

// A spy cannot replace a binding of an installed ESM package's namespace in standalone CI, so the census seam
// is a module mock: complete and empty, so a row reaches its own keep checks rather than the census refusal.
vi.mock("removely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("removely")>()
  return {
    ...actual,
    inspectProcessCwds: vi.fn(async () => ({ mechanism: "proc", complete: true, rows: [], unreadable: [] })),
    inspectProcessCensus: vi.fn(actual.inspectProcessCensus),
  }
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

/** A real bare remote, a clone of it, and one environment cut under `.bays/<name>` on branch `task/<name>`. */
async function world(submodule = false): Promise<
  Readonly<{
    branch: string
    env: string
    git: ReturnType<typeof gitIn>
    head: string
    repo: string
    workdir: string
  }>
> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-cleanup-absent-")))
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
  if (submodule) {
    await git(["submodule", "--quiet", "add", bare, "part"])
    await git(["commit", "--quiet", "-m", "add part"])
    await git(["push", "--quiet", "origin", "main"])
  }

  const branch = "task/env-gone"
  const env = join(repo, ".bays", "env-gone")
  mkdirSync(join(repo, ".bays"), { recursive: true })
  await git(["worktree", "add", "--quiet", "-b", branch, env, "HEAD"])
  const head = (await git(["-C", env, "rev-parse", "HEAD"])).trim()
  const envGitDir = (await git(["-C", env, "rev-parse", "--absolute-git-dir"])).trim()
  writeEnvOpenRecord(envGitDir, { version: 1, lifetime: "job", at: new Date().toISOString() })

  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  return { branch, env, git, head, repo, workdir }
}

function configFor(head: string): QueueConfig {
  return {
    target: { remote: "origin", branch: "main" },
    archiveAfter: "never",
    revertGuard: "observe",
    ignore: [],
    checks: [],
    notify: [],
    health: { stallAfterMs: 0, declared: false },
    blob: head,
  }
}

async function runRound(
  w: Awaited<ReturnType<typeof world>>,
  run: string,
): Promise<readonly Record<string, unknown>[]> {
  const cleanup = createEnvironmentCleanup()
  await cleanup({
    repo: w.repo,
    git: w.git,
    config: configFor(w.head),
    workdir: w.workdir,
    io: { cwd: w.repo, localBranchProtections: null, stdout: () => {}, stderr: () => {} },
    selection: w.git.selection,
    outcome: { run, log: join(w.workdir, "journal.jsonl"), merged: [], target: w.head } as never,
  })
  return cleanupRows(w.workdir).filter((row) => row.run === run)
}

/** @failure 37934 @level l2 @consumer Yrd environment cleanup @testonly none */
it.each([
  { hold: true, why: "a dead pid: lock must not keep the row" },
  { hold: false, why: "an unlocked absent row must not survive either" },
])("drops a registration whose checkout is gone (hold=$hold)", async ({ hold }) => {
  const w = await world()
  if (hold) await w.git(["worktree", "lock", "--reason", "pid:999999", w.env])
  const listed = await w.git(["worktree", "list", "--porcelain"])
  expect(listed).toContain(`worktree ${w.env}\n`)
  // The checkout disappears exactly as a killed candidate run leaves it: the directory is gone, the
  // registration and its hold are not.
  renameSync(w.env, `${w.env}-moved-aside`)

  const rows = await runRound(w, `absent-${hold ? "held" : "open"}`)

  const row = rows.find((candidate) => candidate.path === w.env)
  expect(rows, JSON.stringify(rows)).toContainEqual(expect.objectContaining({ path: w.env }))
  expect(row?.result, JSON.stringify(rows)).toBe("already-removed")
  expect(row?.why).toContain("registration dropped")
  const after = await w.git(["worktree", "list", "--porcelain"])
  expect(after).not.toContain(`worktree ${w.env}\n`)
  // Dropped the row, not the branch: the change's real branch survives for its queue record.
  expect(await w.git(["branch", "--list", w.branch])).toContain(w.branch)
})

/** @failure 24504 @level l2 @consumer Yrd environment cleanup @testonly none */
it("keeps the unpushed submodule commits of the environment it drops, and of every other missing worktree", async () => {
  const w = await world(true)
  const elsewhere = join(w.repo, "..", "elsewhere")
  await w.git(["worktree", "add", "--quiet", "--detach", elsewhere, "HEAD"])
  const identity = ["-c", "user.name=yrd", "-c", "user.email=cleanup@yrd.test"]
  for (const tree of [w.env, elsewhere]) {
    await w.git(["-C", tree, "submodule", "--quiet", "update", "--init"])
    await w.git(["-C", join(tree, "part"), "switch", "--quiet", "-c", "work"])
    await w.git(["-C", join(tree, "part"), ...identity, "commit", "--quiet", "--allow-empty", "-m", `only in ${tree}`])
    renameSync(tree, `${tree}-moved-aside`)
  }

  const rows = await runRound(w, "absent-with-submodule")

  expect(rows.find((row) => row.path === w.env)?.result, JSON.stringify(rows)).toBe("already-removed")
  const registered = await w.git(["worktree", "list", "--porcelain"])
  expect(registered).not.toContain(`worktree ${w.env}\n`)
  expect(registered).toContain(`worktree ${realpathSync(join(w.repo, ".."))}/elsewhere\n`)
  renameSync(`${elsewhere}-moved-aside`, elsewhere)
  expect(await w.git(["-C", join(elsewhere, "part"), "log", "-1", "--format=%s"])).toBe(`only in ${elsewhere}\n`)
  const [copy] = readdirSync(join(w.workdir, "retained-modules"))
  const store = join(w.workdir, "retained-modules", copy ?? "", "modules", "part")
  expect(await w.git([`--git-dir=${store}`, `--work-tree=${store}`, "log", "-1", "--format=%s", "work"])).toBe(
    `only in ${w.env}\n`,
  )
})
