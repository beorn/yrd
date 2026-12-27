/**
 * @failure 33170 (disk rule 3, operator yes 2026-11-10 12:34 PST): an environment whose issue closed WITHOUT its
 *   head landing on the target was never removed — the sweep's only route was exact-head ancestry — so /hh/var/wt
 *   kept every Refs-only, docs, decision and dropped issue's worktree forever. The route added here releases such an
 *   environment only when its recorded issue is closed or dropped AND its root commits are published, and it keeps
 *   (and names) every other case (@cto 1a7a3153 conditions 1-3, 6).
 * @level   l2 (a real bare remote, real worktrees, real open records; the issue provider and the close are seams)
 * @consumer the queue round's post-judgment environment cleanup
 * @reach   fs-walk <fixture-only: the registry, environment and journal trees this fixture makes under the OS temp root>
 * @testonly none — census, close, issue-read and child-process seams are module mocks, as in
 *           env-cleanup-kept-wording.test.ts.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeEach, expect, it, vi } from "vitest"
import type { GitAuthCure, QueueConfig } from "@yrd/queue-core"
import { createEnvironmentCleanup } from "../src/env-cleanup.ts"
import { closeEnvironment } from "../src/env-commands.ts"
import { readEnvIssueState, type EnvIssueState } from "../src/env-issue-state.ts"
import { writeEnvOpenRecord } from "../src/env-open-record.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

// CTO f959e597 requires this architectural boundary independently of individual cleanup cases:
// synchronous status cannot use the supplied per-read authentication preflight.
it("keeps cleanup and direct close off synchronous status entry points", () => {
  for (const path of ["../src/env-cleanup.ts", "../src/env-commands.ts"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8")
    expect(source, path).not.toMatch(/\b(?:superStatus|inspectRemovalStatus)\b/u)
  }
})

vi.mock("removely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("removely")>()
  return {
    ...actual,
    inspectProcessCwds: vi.fn(async () => ({ mechanism: "proc", complete: true, rows: [], unreadable: [] })),
  }
})

// The close SUCCEEDS when reached: the subject is which environments the sweep decides to remove.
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

vi.mock("../src/env-issue-state.ts", () => ({ readEnvIssueState: vi.fn() }))

const { readBranchHistory } = vi.hoisted(() => ({ readBranchHistory: vi.fn() }))
vi.mock("@yrd/queue-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@yrd/queue-core")>()
  return { ...actual, readBranchHistory }
})

/**
 * The size read before a removal; `failPath` makes reading that environment's size fail so the row must read
 * "unknown", never 0. The failure starts inside the reader (a getter on the stat it gets back), because in this
 * harness a mock implementation that throws fails its test even when the error is caught.
 */
const sizeRead = vi.hoisted(() => ({ failPath: undefined as string | undefined }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  const lstat = (async (path: string, ...rest: unknown[]) => {
    if (sizeRead.failPath !== undefined && String(path) === sizeRead.failPath) {
      return {
        get blocks(): number {
          throw new Error("EACCES: permission denied, lstat")
        },
        isDirectory: () => false,
      }
    }
    return (actual.lstat as (...args: unknown[]) => Promise<unknown>)(path, ...rest)
  }) as typeof actual.lstat
  return { ...actual, lstat, default: { ...actual, lstat } }
})

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})
beforeEach(() => {
  sizeRead.failPath = undefined
  vi.mocked(closeEnvironment).mockClear()
  vi.mocked(readEnvIssueState).mockReset()
  readBranchHistory.mockResolvedValue({ ref: "refs/yrd/changes/none", history: undefined })
})

const ISSUE = "@i/10-yrd/33170-closing-an-issue-removes-its"
const OPENED = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()

function cleanupRows(root: string, run: string): readonly Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
    for (const line of readFileSync(join(root, entry.name), "utf8").split("\n")) {
      if (!line.startsWith("{")) continue
      const row = JSON.parse(line) as Record<string, unknown>
      if (row.scope === "environment-cleanup" && row.run === run && typeof row.path === "string") rows.push(row)
    }
  }
  return rows
}

/**
 * A real bare remote and one environment `.bays/env-closed` on `task/env-closed`, one commit past `main` (so its
 * head is NOT on the target), opened two days ago (past the fresh grace) with `issue` recorded when given.
 */
async function world(options: Readonly<{ issue?: string; pushBranch: boolean; work?: boolean }>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-cleanup-closed-issue-")))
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
  const target = (await git(["rev-parse", "HEAD"])).trim()

  const branch = "task/env-closed"
  const env = join(repo, ".bays", "env-closed")
  mkdirSync(join(repo, ".bays"), { recursive: true })
  await git(["worktree", "add", "--quiet", "-b", branch, env, "HEAD"])
  const envGit = gitIn(env)
  if (options.work === false) {
    await envGit([
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      `Bind work to ${options.issue}\n\nRefs: ${options.issue}`,
    ])
  } else {
    writeFileSync(join(env, "work.txt"), "unlanded work\n")
    await envGit(["add", "work.txt"])
    await envGit(["commit", "--quiet", "-m", "unlanded work"])
  }
  if (options.pushBranch) await envGit(["push", "--quiet", "origin", branch])
  const head = (await envGit(["rev-parse", "HEAD"])).trim()
  const envGitDir = (await envGit(["rev-parse", "--absolute-git-dir"])).trim()
  writeEnvOpenRecord(envGitDir, {
    version: 1,
    lifetime: "job",
    at: OPENED,
    bay: "env-closed",
    ...(options.issue === undefined ? {} : { issue: options.issue }),
  })
  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  return { branch, env, envGit, git, head, repo, target, workdir }
}

function configFor(target: string): QueueConfig {
  return {
    target: { remote: "origin", branch: "main" },
    checks: [],
    notify: [],
    health: { stallAfterMs: 0, declared: false },
    blob: target,
  }
}

async function sweep(
  w: Awaited<ReturnType<typeof world>>,
  run: string,
  auth?: { reportGitAuthCure: (event: GitAuthCure) => void },
) {
  await createEnvironmentCleanup()({
    repo: w.repo,
    git: w.git,
    config: configFor(w.target),
    workdir: w.workdir,
    io: { cwd: w.repo, localBranchProtections: null, stdout: () => {}, stderr: () => {}, ...auth },
    ...(auth === undefined
      ? {}
      : {
          env: {
            ...process.env,
            YRD_GITHUB_CREDENTIAL_HELPER: undefined,
            GIT_SUPER_AUTH_POLICY: JSON.stringify({
              version: 1,
              helper: "!printf 'quit=1\\n'; exit 1",
              mode: "refuse",
            }),
          },
        }),
    selection: w.git.selection,
    outcome: { run, log: join(w.workdir, "journal.jsonl"), merged: [], target: w.target } as never,
  })
  const rows = cleanupRows(w.workdir, run).filter((row) => row.path === w.env)
  const closes = vi.mocked(closeEnvironment).mock.calls.filter((call) => call[0] === w.env)
  return { rows, closes }
}

/** Orphan stores need the same read-only per-read auth check as materialized author components. */
it("refuses an orphan store's auth config at its remote proof without changing it", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  const admin = (await w.envGit(["rev-parse", "--absolute-git-dir"])).trim()
  const orphan = join(admin, "modules", "orphan")
  mkdirSync(join(admin, "modules"), { recursive: true })
  await w.git(["clone", "--quiet", "--bare", (await w.git(["remote", "get-url", "origin"])).trim(), orphan])
  const orphanGit = gitIn(orphan)
  await orphanGit(["config", "http.https://github.com/.extraHeader", "Authorization: fixture-only"])
  const configBefore = readFileSync(join(orphan, "config"), "utf8")
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const reports: GitAuthCure[] = []
  const { rows, closes } = await sweep(w, "orphan-auth-refused", { reportGitAuthCure: (event) => reports.push(event) })
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(reports).toEqual([
    { repo: orphan, key: "http.<url>.extraheader", outcome: "refused", reason: "author-config" },
  ])
  expect(rows.find((row) => row.result === "kept")?.why).toContain("auth-config-refused")
  expect(JSON.stringify(rows)).not.toContain("fixture-only")
  expect(existsSync(w.env)).toBe(true)
  expect(readFileSync(join(orphan, "config"), "utf8")).toBe(configBefore)
  const summary = readFileSync(join(w.workdir, "journal.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .findLast((row) => row.scope === "environment-cleanup" && row.path === undefined)
  expect(summary).toMatchObject({ kept: 1 })
})

/** Author config may authorize transport that cleanup does not own; refusal must preserve that author's work. */
it.each([
  {
    key: "credential.helper",
    value: "!echo fixture-secret",
    safeKey: "credential.helper",
    submitter: "@dev/7",
    author: "@dev/7",
  },
  {
    key: "http.https://github.com/.extraHeader",
    value: "Authorization: fixture-secret",
    safeKey: "http.<url>.extraheader",
    submitter: "@dev/../secret-path",
    author: undefined,
  },
  {
    key: "remote.origin.url",
    value: "http://person:fixture-secret@127.0.0.1:1/repo",
    safeKey: "remote.<remote>.url",
    submitter: "@dev/7",
    author: "@dev/7",
  },
])(
  "preserves a closed author's branch and config when cleanup finds $key",
  async ({ key, value, safeKey, submitter, author }) => {
    const w = await world({ issue: ISSUE, pushBranch: true })
    await w.git(["config", "extensions.worktreeConfig", "true"])
    await w.envGit(["config", "--worktree", key, value])
    const configBefore = await w.envGit(["config", "--worktree", "--list"])
    vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
    readBranchHistory.mockResolvedValue({
      ref: "refs/yrd/main/changes/task/env-closed",
      history: { state: { commit: w.head, submitter } },
    })
    const reports: GitAuthCure[] = []
    const { rows, closes } = await sweep(w, "author-auth-refused", {
      reportGitAuthCure: (event) => reports.push(event),
    })
    expect(closes, JSON.stringify(rows)).toEqual([])
    expect(existsSync(w.env)).toBe(true)
    expect((await w.git(["rev-parse", `refs/heads/${w.branch}`])).trim()).toBe(w.head)
    expect(await w.envGit(["config", "--worktree", "--list"])).toBe(configBefore)
    expect(reports).toEqual([
      {
        repo: w.env,
        key: safeKey,
        outcome: "refused",
        reason: "author-config",
        ...(author === undefined ? {} : { author }),
      },
    ])
    expect(JSON.stringify(rows)).toContain("auth-config-refused")
    expect(JSON.stringify(rows)).not.toContain("fixture-secret")
    expect(JSON.stringify(reports)).not.toContain("@dev/../secret-path")
  },
)

it("continues cleanup of a clean sibling after refusing one author's config", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  await w.git(["config", "extensions.worktreeConfig", "true"])
  await w.envGit(["config", "--worktree", "credential.helper", "!echo fixture-secret"])
  const sibling = join(w.repo, ".bays", "env-clean")
  await w.git(["worktree", "add", "--quiet", "-b", "task/env-clean", sibling, "main"])
  const siblingGit = gitIn(sibling)
  const admin = (await siblingGit(["rev-parse", "--absolute-git-dir"])).trim()
  writeEnvOpenRecord(admin, { version: 1, lifetime: "job", at: OPENED })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "author-auth-sibling", { reportGitAuthCure: () => {} })
  expect(closes).toEqual([])
  expect(vi.mocked(closeEnvironment).mock.calls.map(([path]) => path)).toEqual([sibling])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("auth-config-refused")
  expect((await w.git(["rev-parse", `refs/heads/${w.branch}`])).trim()).toBe(w.head)
})

it("refuses an author's component auth at its remote proof without changing the component config", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  const source = join(w.workdir, "child")
  mkdirSync(source)
  const sourceGit = gitIn(source)
  await sourceGit(["init", "--quiet", "--initial-branch=main"])
  await sourceGit([
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@yrd.test",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "child",
  ])
  await w.envGit(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", source, "vendor/child"])
  await w.envGit(["commit", "--quiet", "-am", "add child"])
  const head = (await w.envGit(["rev-parse", "HEAD"])).trim()
  const child = join(w.env, "vendor/child")
  const childGit = gitIn(child)
  await childGit(["update-ref", "-d", "refs/remotes/origin/main"])
  await childGit(["config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret"])
  const before = await childGit(["config", "--local", "--list"])
  readBranchHistory.mockResolvedValue({
    ref: "refs/yrd/main/changes/task/env-closed",
    history: { state: { commit: head, submitter: "@dev/7" } },
  })
  const reports: GitAuthCure[] = []
  const { rows, closes } = await sweep({ ...w, head }, "author-component-auth", {
    reportGitAuthCure: (event) => reports.push(event),
  })
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect((await w.git(["rev-parse", `refs/heads/${w.branch}`])).trim()).toBe(head)
  expect(await childGit(["config", "--local", "--list"])).toBe(before)
  expect(reports).toEqual([
    { repo: child, key: "http.<url>.extraheader", outcome: "refused", reason: "author-config", author: "@dev/7" },
  ])
  expect(JSON.stringify(rows)).not.toContain("fixture-secret")
})

it("an unlanded environment whose issue closed, with its branch published, is removed and its row names path, bytes and issue", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "closed-published")
  expect(closes, JSON.stringify(rows)).toHaveLength(1)
  const closed = rows.find((row) => row.result === "closed")
  expect(closed, JSON.stringify(rows)).toMatchObject({ path: w.env, head: w.head, branch: w.branch, issue: ISSUE })
  expect(typeof closed?.bytes === "number" && closed.bytes > 0, JSON.stringify(closed)).toBe(true)
  expect(String(closed?.why)).toContain(`released by issue ${ISSUE} closed`)
  expect(vi.mocked(readEnvIssueState)).toHaveBeenCalledTimes(1)
  // The branch outlives the environment: a reopened issue adopts task/env-closed from the remote.
  expect((await w.git(["ls-remote", "--heads", "origin", w.branch])).trim()).toContain(w.head)
})

it("a closed issue's environment that holds only the commit its opening made is removed, though nobody pushed it", async () => {
  const w = await world({ issue: ISSUE, pushBranch: false, work: false })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "closed-no-work")
  expect(closes, JSON.stringify(rows)).toHaveLength(1)
  expect(String(rows.find((row) => row.result === "closed")?.why)).toContain(`released by issue ${ISSUE} closed`)
})

it("without a branch even a commit that changes nothing is kept", async () => {
  const w = await world({ issue: ISSUE, pushBranch: false, work: false })
  await w.envGit(["switch", "--quiet", "--detach"])
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "no-work-detached")
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain(`HEAD ${w.head} is on no remote`)
})

type World = Awaited<ReturnType<typeof world>>
const emptyCommit = (w: World, message: string) => w.envGit(["commit", "--quiet", "--allow-empty", "-m", message])
const component = (w: World) =>
  w.envGit(["update-index", "--add", "--cacheinfo", `160000,${w.target},component`]).then(() => {
    mkdirSync(join(w.env, "component"))
  })

it.each<[string, (w: World) => Promise<unknown>]>([
  [
    "a merge, even of nothing",
    async (w) => {
      await w.envGit(["switch", "--quiet", "-c", "side", w.target])
      await emptyCommit(w, "nothing")
      await w.envGit(["switch", "--quiet", w.branch])
      await w.envGit(["merge", "--quiet", "--no-ff", "-m", "merge side", "side"])
    },
  ],
  [
    "a moved component",
    async (w) => {
      await component(w)
      await w.envGit(["commit", "--quiet", "-m", "move it"])
    },
  ],
  [
    "a start without a parent",
    async (w) => {
      const tree = (await w.envGit(["rev-parse", "HEAD^{tree}"])).trim()
      const start = (await w.envGit(["commit-tree", tree, "-m", `start over\n\nRefs: ${ISSUE}`])).trim()
      await w.envGit(["reset", "--quiet", "--soft", start])
    },
  ],
  [
    "a change that the next commit takes back",
    async (w) => {
      await component(w)
      await w.envGit(["commit", "--quiet", "-m", "move it"])
      await w.envGit(["update-index", "--force-remove", "component"])
      await w.envGit(["commit", "--quiet", "-m", "move it back"])
    },
  ],
])("%s is work that nobody published, and keeps a closed issue's environment", async (_what, make) => {
  const w = await world({ issue: ISSUE, pushBranch: false, work: false })
  await make(w)
  for (const [name, value] of [
    ["diff.ignoreSubmodules", "all"],
    ["log.showRoot", "false"],
    ["log.diffMerges", "off"],
  ]) {
    await w.git(["config", String(name), String(value)])
  }
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "work")
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(rows.find((row) => row.result === "kept")?.why, JSON.stringify(rows)).toBeDefined()
})

it("a history that cannot be read keeps the environment", async () => {
  const w = await world({ issue: ISSUE, pushBranch: false, work: false })
  await emptyCommit(w, "a second one")
  rmSync(join(w.repo, ".git", "objects", w.head.slice(0, 2), w.head.slice(2)))
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "unreadable")
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain(w.head)
})

it("a branch bound to another issue since keeps the environment until that one is finished too", async () => {
  const w = await world({ issue: ISSUE, pushBranch: false, work: false })
  await emptyCommit(w, "Bind work to 48021\n\nRefs: 48021")
  const states: Record<string, EnvIssueState> = {
    [ISSUE]: { kind: "closed", issue: ISSUE },
    "48021": { kind: "keep", reason: 'issue "48021" is wip, not closed or dropped' },
  }
  vi.mocked(readEnvIssueState).mockImplementation(async ({ issue }) => states[issue] ?? { kind: "keep", reason: issue })
  const open = await sweep(w, "rebound-open")
  expect(open.closes, JSON.stringify(open.rows)).toEqual([])
  expect(String(open.rows.find((row) => row.result === "kept")?.why)).toContain('issue "48021" is wip')
  states["48021"] = { kind: "closed", issue: "48021" }
  const done = await sweep(w, "rebound-done")
  expect(done.closes, JSON.stringify(done.rows)).toHaveLength(1)
})

it("commits that name no issue keep an environment that left the branch it was opened with", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  await w.envGit(["switch", "--quiet", "-c", "fix/33170-or-something-else"])
  await w.envGit(["push", "--quiet", "origin", "HEAD"])
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const unnamed = await sweep(w, "unnamed")
  expect(unnamed.closes, JSON.stringify(unnamed.rows)).toEqual([])
  expect(String(unnamed.rows.find((row) => row.result === "kept")?.why)).toContain(
    "now in use for fix/33170-or-something-else",
  )
  expect(vi.mocked(readEnvIssueState)).not.toHaveBeenCalled()
  await emptyCommit(w, `second try\n\nRefs: ${ISSUE}`)
  await w.envGit(["push", "--quiet", "origin", "HEAD"])
  const named = await sweep(w, "named")
  expect(named.closes, JSON.stringify(named.rows)).toHaveLength(1)
})

it("a branch switched while its issue is read keeps the environment", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  vi.mocked(readEnvIssueState).mockImplementation(async () => {
    await w.envGit(["switch", "--quiet", "-c", "fix/48021-next"])
    return { kind: "closed", issue: ISSUE }
  })
  const { rows, closes } = await sweep(w, "switched")
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("branch or HEAD changed before close")
})

it("a closed issue never releases an environment whose change is still in the queue", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  readBranchHistory.mockResolvedValue({
    ref: "refs/yrd/main/changes/task/env-closed",
    history: { state: { status: "queued", commit: w.head, submitter: "@dev/7" } },
  })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "still-queued")
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain(
    "the change on task/env-closed is still open (queued)",
  )
})

it("a dropped issue releases the same way", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "dropped", issue: ISSUE })
  const { rows, closes } = await sweep(w, "dropped-published")
  expect(closes, JSON.stringify(rows)).toHaveLength(1)
  expect(String(rows.find((row) => row.result === "closed")?.why)).toContain("dropped")
})

it("an ancestry read failure keeps the folder without trying to release it by issue", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep({ ...w, target: "f".repeat(40) }, "bad-target")
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("ancestry")
  expect(vi.mocked(readEnvIssueState)).not.toHaveBeenCalled()
})

it("a closed issue whose head is on no remote is kept, naming the commit", async () => {
  const w = await world({ issue: ISSUE, pushBranch: false })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "closed-unpublished")
  expect(closes).toEqual([])
  const kept = rows.find((row) => row.result === "kept")
  expect(String(kept?.why), JSON.stringify(rows)).toContain(`HEAD ${w.head} is on no remote`)
})

it("an open issue keeps the environment and says so", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  vi.mocked(readEnvIssueState).mockResolvedValue({
    kind: "keep",
    reason: `issue "${ISSUE}" is open, not closed or dropped`,
  })
  const { rows, closes } = await sweep(w, "open-issue")
  expect(closes).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("is open, not closed or dropped")
})

it("a provider failure keeps the environment with the provider's reason", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "keep", reason: `issue "${ISSUE}" state unreadable: boom` })
  const { rows, closes } = await sweep(w, "provider-failure")
  expect(closes).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("state unreadable: boom")
})

it("an environment whose open record names no issue is kept without any issue read", async () => {
  const w = await world({ pushBranch: true })
  const { rows, closes } = await sweep(w, "no-issue")
  expect(closes).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("names no issue")
  expect(vi.mocked(readEnvIssueState)).not.toHaveBeenCalled()
})

it("a closed issue never releases a held environment, and the issue is not even read", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  await w.git(["worktree", "lock", "--reason", "hand hold", w.env])
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "closed-held")
  expect(closes).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("held")
  expect(vi.mocked(readEnvIssueState)).not.toHaveBeenCalled()
})

it("untracked files that are not ignored keep a closed issue's environment as dirty", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  writeFileSync(join(w.env, "notes.txt"), "untracked\n")
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  const { rows, closes } = await sweep(w, "closed-untracked")
  expect(closes, JSON.stringify(rows)).toEqual([])
  expect(String(rows.find((row) => row.result === "kept")?.why)).toContain("dirty")
  expect(vi.mocked(readEnvIssueState)).not.toHaveBeenCalled()
})

it("a size that cannot be read is named unknown, never 0, and the removal still happens", async () => {
  const w = await world({ issue: ISSUE, pushBranch: true })
  vi.mocked(readEnvIssueState).mockResolvedValue({ kind: "closed", issue: ISSUE })
  sizeRead.failPath = w.env
  const { rows, closes } = await sweep(w, "closed-size-unknown")
  expect(closes).toHaveLength(1)
  expect(rows.find((row) => row.result === "closed")?.bytes, JSON.stringify(rows)).toBe("unknown")
})
