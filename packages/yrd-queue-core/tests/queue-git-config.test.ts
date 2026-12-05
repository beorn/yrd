/**
 * @failure Repository HTTP headers and URL userinfo bypass the queue's only credential helper.
 * @level l2
 * @consumer queue-owned root and component Git transports
 * @testonly none
 * Existing adapter tests reset command-scoped config but never cure repository config.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it } from "vitest"
import { safeRemoveSync } from "removely"
import { gitTransportEnvironment } from "@yrd/process"
import { preflightQueueGitConfig, queueTransportUrl, type GitAuthCure } from "../src/remote.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})
const env = { ...process.env, YRD_GITHUB_CREDENTIAL_HELPER: "!printf 'quit=1\\n'; exit 1" }
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "yrd-queue-auth-config-"))
  roots.push(root)
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: gitTransportEnvironment(env) })
  git("init", "--quiet")
  return { root, git }
}

it("removes local auth config and sanitizes all remote and rewrite URL values without reporting secrets", async () => {
  const { root, git } = fixture()
  const secret = "fixture-secret"
  git("config", "credential.helper", `!echo ${secret}`)
  git("config", `credential.https://${secret}@github.com.username`, secret)
  git("config", `credential.https://${secret}@github.com.oauth-refresh-token`, secret)
  git("config", "http.extraHeader", `Authorization: ${secret}`)
  git("config", `http.https://${secret}@github.com/.extraHeader`, `Authorization: ${secret}`)
  git("config", "remote.origin.url", `https://person:${secret}@github.com/owner/root.git`)
  git("config", `remote.https://person:${secret}@github.com.url`, `https://person:${secret}@github.com/owner/root.git`)
  git("config", "--add", "remote.origin.pushurl", `https://${secret}@github.com/owner/root.git`)
  git("config", "--add", "remote.origin.pushurl", "https://github.com/owner/other.git")
  git("config", `url.https://person:${secret}@github.com/.insteadOf`, `https://${secret}@github.com/`)
  git("config", "yrd.fixture", "retained")
  const reports: GitAuthCure[] = []
  await preflightQueueGitConfig(root, env, (event) => reports.push(event))
  const local = git("config", "--local", "--list")
  // A remote name is not credential input; the cure changes its URL value and
  // withholds the entire name in its report, rather than renaming the remote.
  expect(local.replaceAll(`remote.https://person:${secret}@github.com.url`, "remote.<name>.url")).not.toContain(secret)
  expect(local).not.toMatch(/credential\.|extraheader/iu)
  expect(git("config", "--get-all", "remote.origin.pushurl").trim().split("\n")).toEqual([
    "https://github.com/owner/root.git",
    "https://github.com/owner/other.git",
  ])
  expect(git("config", "--local", "--get", "url.https://github.com/.insteadOf").trim()).toBe("https://github.com/")
  expect(git("config", "--get", "yrd.fixture").trim()).toBe("retained")
  expect(reports.length).toBeGreaterThan(0)
  for (const report of reports) {
    expect(Object.keys(report).sort()).toEqual(["key", "outcome", "repo"])
    expect(report.repo).toBe(root)
    expect(report.outcome).toBe("cured")
  }
  expect(JSON.stringify(reports)).not.toContain(secret)
  const count = reports.length
  await preflightQueueGitConfig(root, env, (event) => reports.push(event))
  expect(reports).toHaveLength(count)
})

it("refuses auth inherited from an included file without changing that file or disclosing its values", async () => {
  const { root, git } = fixture()
  const included = join(root, "shared-config")
  const content = '[http "https://github.com/"]\n extraHeader = Authorization: fixture-secret\n'
  writeFileSync(included, content)
  git("config", "credential.helper", "!echo fixture-secret")
  git("config", "include.path", included)
  const reports: GitAuthCure[] = []
  await expect(preflightQueueGitConfig(root, env, (event) => reports.push(event))).rejects.toThrow(
    /included.*http\.<url>\.extraheader.*value withheld/iu,
  )
  expect(readFileSync(included, "utf8")).toBe(content)
  expect(reports).toEqual([{ repo: root, key: "http.<url>.extraheader", outcome: "refused" }])
  expect(git("config", "--local", "--get", "credential.helper")).toContain("fixture-secret")
})

it("cures both common and worktree-scoped config when the queue operates in a linked worktree", async () => {
  const { root, git } = fixture()
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@yrd.test",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "fixture",
  )
  git("config", "extensions.worktreeConfig", "true")
  git("config", "credential.helper", "!echo fixture-secret")
  const worktree = join(root, "linked")
  git("worktree", "add", "--quiet", "--detach", worktree)
  const linkedGit = (...args: string[]) =>
    execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", env: gitTransportEnvironment(env) })
  linkedGit("config", "--worktree", "http.https://github.com/.extraHeader", "Authorization: fixture-secret")
  linkedGit("config", "--worktree", "yrd.fixture", "retained")
  await preflightQueueGitConfig(worktree, env, () => undefined)
  expect(git("config", "--local", "--list")).not.toContain("fixture-secret")
  expect(linkedGit("config", "--worktree", "--list")).not.toContain("fixture-secret")
  expect(linkedGit("config", "--worktree", "--get", "yrd.fixture").trim()).toBe("retained")
})

it("refuses unsafe author config with its reason and leaves every byte unchanged", async () => {
  const { root, git } = fixture()
  git("config", "remote.origin.url", "https://person:fixture-secret@github.com/owner/repo.git")
  git("config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret")
  const file = join(root, ".git", "config")
  const before = readFileSync(file, "utf8")
  const reports: GitAuthCure[] = []
  await expect(preflightQueueGitConfig(root, env, (event) => reports.push(event), "author")).rejects.toThrow(
    /author-config.*value withheld/u,
  )
  expect(readFileSync(file, "utf8")).toBe(before)
  expect(reports).toEqual([{ repo: root, key: "remote.<remote>.url", outcome: "refused", reason: "author-config" }])
  expect(JSON.stringify(reports)).not.toContain("fixture-secret")
})

it("inspects an orphan module gitdir despite a stale worktree and leaves its author config unchanged", async () => {
  const { root, git } = fixture()
  const store = join(root, ".git", "modules", "orphan")
  git("init", "--bare", "--quiet", store)
  const storeGit = (...args: string[]) =>
    execFileSync("git", ["--git-dir", store, "--work-tree", store, ...args], {
      encoding: "utf8",
      env: gitTransportEnvironment(env),
    })
  storeGit("config", "core.bare", "false")
  storeGit("config", "core.worktree", join(root, "missing-author-checkout"))
  const file = join(store, "config")
  const clean = readFileSync(file, "utf8")
  await preflightQueueGitConfig(store, env, () => undefined, "author")
  expect(readFileSync(file, "utf8")).toBe(clean)

  storeGit("config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret")
  const before = readFileSync(file, "utf8")
  const reports: GitAuthCure[] = []
  await expect(preflightQueueGitConfig(store, env, (event) => reports.push(event), "author")).rejects.toThrow(
    /author-config.*http\.<url>\.extraheader.*value withheld/iu,
  )
  expect(readFileSync(file, "utf8")).toBe(before)
  expect(reports).toEqual([{ repo: store, key: "http.<url>.extraheader", outcome: "refused", reason: "author-config" }])
  expect(JSON.stringify(reports)).not.toContain("fixture-secret")
})

it("refuses a failed config cure safely and leaves ordinary unconfigured callers alone", async () => {
  const { root, git } = fixture()
  git("config", "credential.helper", "!echo fixture-secret")
  await preflightQueueGitConfig(root, { ...env, YRD_GITHUB_CREDENTIAL_HELPER: undefined })
  expect(git("config", "--local", "--get", "credential.helper")).toContain("fixture-secret")
  writeFileSync(join(root, ".git", "config.lock"), "fixture lock")
  const reports: GitAuthCure[] = []
  await expect(preflightQueueGitConfig(root, env, (event) => reports.push(event))).rejects.toThrow(
    /queue-health.*refused.*credential\.helper.*value withheld/u,
  )
  expect(reports).toEqual([{ repo: root, key: "credential.helper", outcome: "refused" }])
})

it("strips userinfo before clone arguments are built, retaining GitHub's HTTPS policy", () => {
  expect(queueTransportUrl("https://person:fixture-secret@github.com/owner/repo.git", env)).toBe(
    "https://github.com/owner/repo.git",
  )
  expect(queueTransportUrl("ssh://git@github.com/owner/repo.git", env)).toBe("https://github.com/owner/repo.git")
  expect(queueTransportUrl("git@github.com:owner/repo.git", env)).toBe("git@github.com:owner/repo.git")
})

it("removes inherited HTTP credentials and stops at the selected helper before contacting the remote", async () => {
  const { root, git } = fixture()
  const headers: (string | null)[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      headers.push(request.headers.get("authorization"))
      return new Response("auth required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="fixture"' } })
    },
  })
  try {
    const url = `http://127.0.0.1:${server.port}/owner/repo.git`
    git("config", `http.${url}.extraHeader`, "Authorization: fixture-secret")
    git("config", "remote.origin.url", url.replace("http://", "http://person:fixture-secret@"))
    await preflightQueueGitConfig(root, env, () => undefined)
    const child = Bun.spawn(["git", "-C", root, "ls-remote", "origin"], {
      env: gitTransportEnvironment(env),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(code).not.toBe(0)
    expect(stderr).toContain("told us to quit")
    expect(headers).toEqual([])
  } finally {
    await server.stop(true)
  }
})
