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
import { dirname, join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import { safeRemoveSync } from "removely"
import { createProcess, gitTransportEnvironment } from "@yrd/process"
import { shellQuote } from "git-super/shell-command"
import { preflightQueueGitConfig, queueTransportUrl, type GitAuthCure } from "../src/remote.ts"
import { preflightGitProcess } from "../src/preflight-git-process.ts"
import { createLegacyBackend, gitIn } from "../src/git.ts"
import { outsideRepositoryRoot } from "../../../tests/support/outside-repository.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) {
    safeRemoveSync(root, { within: dirname(root), allowedRoots: [dirname(root)], allowMissing: true })
  }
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

it.each([
  ["-C", "child"],
  ["-C", "child", "-C", "."],
  ["--git-dir=child/.git"],
  ["--git-dir", "child/.git"],
  ["--git-dir=.git", "-C", "child"],
])("preflights the actual repository selected by Git arguments %j", async (...arguments_) => {
  const { root, git } = fixture()
  const child = join(root, "child")
  const remote = join(root, "remote.git")
  git("init", "--quiet", child)
  git("init", "--bare", "--quiet", remote)
  git("-C", child, "config", "remote.origin.url", remote)
  git("-C", child, "config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret")
  const file = join(child, ".git", "config")
  const before = readFileSync(file, "utf8")
  const reports: GitAuthCure[] = []
  await using owner = createProcess()
  const checked = preflightGitProcess(owner, { cwd: root, env, reportGitAuthCure: (event) => reports.push(event) })
  await expect(checked.run({ argv: ["git", ...arguments_, "ls-remote", "origin"], cwd: root, env })).rejects.toThrow(
    /author-config.*http\.<url>\.extraheader/iu,
  )
  expect(readFileSync(file, "utf8")).toBe(before)
  expect(reports).toEqual([
    expect.objectContaining({ key: "http.<url>.extraheader", outcome: "refused", reason: "author-config" }),
  ])
  expect(reports[0]?.repo).toBe(arguments_[0] === "-C" ? child : join(child, ".git"))
})

it("preflights remote update and rechecks config changed after the runner was created", async () => {
  const { root, git } = fixture()
  const remote = join(root, "remote.git")
  git("init", "--bare", "--quiet", remote)
  git("config", "remote.origin.url", remote)
  await using owner = createProcess()
  const reports: GitAuthCure[] = []
  const checked = preflightGitProcess(owner, { cwd: root, env, reportGitAuthCure: (event) => reports.push(event) })
  const request = { argv: ["git", "remote", "update"], cwd: root, env }
  git("config", "credential.helper", "!echo fixture-secret")
  await expect(checked.run(request)).rejects.toThrow(/author-config.*credential\.helper/u)
  expect(reports).toEqual([{ repo: root, key: "credential.helper", outcome: "refused", reason: "author-config" }])
})

it.each(["gitIn", "Gitomic"] as const)("%s cannot read a remote after repository auth config changes", async (port) => {
  using diagnostics = vi.spyOn(console, "error").mockImplementation(() => {})
  const { root, git } = fixture()
  const remote = join(root, "remote.git")
  git("init", "--bare", "--quiet", remote)
  git("config", "remote.origin.url", remote)
  const runner = gitIn(
    root,
    undefined,
    { executable: "git", contract: "native", scope: "default", origin: "fixture" },
    { env },
  )
  const backend = createLegacyBackend("git", env)
  const read = () =>
    port === "gitIn" ? runner(["ls-remote", "origin"]) : backend.listRefs!(root, "refs/heads/", "origin")
  await read()
  git("config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret")
  await expect(read()).rejects.toThrow(/author-config.*http\.<url>\.extraheader/iu)
  expect(diagnostics).toHaveBeenCalledExactlyOnceWith(
    `queue-health: auth-config-refused repo=${JSON.stringify(root)} key=http.<url>.extraheader reason=author-config; value withheld`,
  )
})

it.each(["Process", "gitIn", "Gitomic"] as const)(
  "%s checks config and transport with the same explicitly selected Git executable",
  async (port) => {
    const { root, git } = fixture()
    const remote = join(root, "remote.git")
    git("init", "--bare", "--quiet", remote)
    git("config", "remote.origin.url", remote)
    const native = Bun.which("git")
    if (native === null) throw new Error("fixture requires the selected native Git")
    const executable = join(root, "selected-git")
    const calls = join(root, "selected-calls")
    writeFileSync(
      executable,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(calls)}\nexec ${shellQuote(native)} "$@"\n`,
      { mode: 0o755 },
    )
    await using owner = createProcess()
    const checked = preflightGitProcess(owner, { cwd: root, env, executable, reportGitAuthCure: () => undefined })
    const request = { argv: [executable, "ls-remote", "origin"], cwd: root, env }
    const runner = gitIn(
      root,
      owner,
      { executable, contract: "native", scope: "default", origin: "fixture" },
      { env, reportGitAuthCure: () => undefined },
    )
    const backend = createLegacyBackend(executable, env, undefined, { reportGitAuthCure: () => undefined })
    const read = async () => {
      if (port === "Process") expect((await checked.run(request)).exitCode).toBe(0)
      else if (port === "gitIn") await runner(["ls-remote", "origin"])
      else {
        if (backend.listRefs === undefined) throw new Error("fixture requires the Gitomic remote reader")
        await backend.listRefs(root, "refs/heads/", "origin")
      }
    }
    await read()
    expect(readFileSync(calls, "utf8")).toContain("config --null --show-scope --show-origin --includes --list")
    expect(readFileSync(calls, "utf8")).toContain("ls-remote")
    writeFileSync(calls, "")
    git("config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret")
    await expect(read()).rejects.toThrow(/author-config.*http\.<url>\.extraheader/iu)
    expect(readFileSync(calls, "utf8")).toContain("config --null --show-scope --show-origin --includes --list")
    expect(readFileSync(calls, "utf8")).not.toContain("ls-remote")
  },
)

// CTO cbb42968 requires this independent architecture contract: native queue
// and Gitomic remote entries retain one admission check. Behavioral fixtures
// exercise selected operations; this named-source assertion prevents another
// existing remote entry from silently losing the required boundary.
it("keeps native queue and Gitomic remote entry points behind the shared config preflight", () => {
  const core = readFileSync(new URL("../src/git.ts", import.meta.url), "utf8")
  const boundary = readFileSync(new URL("../src/preflight-git-process.ts", import.meta.url), "utf8")
  expect(core).toMatch(/const runner = preflightGitProcess\(/u)
  for (const method of ["fetchRefs", "listRefs", "fetchRemote", "compareAndSwapRemote", "publish"]) {
    expect(core).toMatch(new RegExp(`${method}: preflightRemoteOperation\\(`, "u"))
  }
  expect(core).toMatch(/await preflightGitRequest\(/u)
  expect(boundary).toMatch(/return inner\.run\(await preflightGitRequest\(request, options\)\)/u)
})

it.each([
  "nothing moved",
  "the write had landed",
  "the write lands after the read",
  "another write lands after the read",
] as const)("after a push that died, %s", async (remoteState) => {
  using notes = vi.spyOn(console, "error").mockImplementation(() => {})
  const { root, git } = fixture()
  const remote = join(root, "remote.git")
  const ref = "refs/yrd/main/changes/task/one"
  const commit = (message: string) =>
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", message) +
    git("rev-parse", "HEAD").trim()
  git("init", "--bare", "--quiet", remote)
  const before = commit("before")
  git("push", "--quiet", remote, `${before}:${ref}`)
  const next = commit("next")
  const late = remoteState === "another write lands after the read" ? commit("another") : next
  const native = shellQuote(Bun.which("git") ?? "git")
  const died = shellQuote(join(root, "died"))
  const landsFirst = remoteState === "the write had landed" ? `${native} "$@"; ` : ""
  const landsLate = remoteState.endsWith("lands after the read")
    ? `${native} -C ${shellQuote(root)} push --quiet ${shellQuote(remote)} ${late}:${ref}; `
    : ""
  const executable = join(root, "dying-git")
  writeFileSync(
    executable,
    `#!/bin/sh\ncase "$*" in *push*) [ -e ${died} ] || { : > ${died}; ${landsFirst}kill -9 $$; }; ${landsLate};; esac\nexec ${native} "$@"\n`,
    { mode: 0o755 },
  )
  const swap = createLegacyBackend(executable, env).compareAndSwapRemote!(root, ref, next, before, remote)
  if (remoteState === "the write had landed") await expect(swap).rejects.toThrow("remote write outcome is unknown")
  else expect(await swap).toMatchObject({ landed: late === next })
  const said = notes.mock.calls.flat().join("\n").includes(`may have landed after the read; refs now at ${ref} ${late}`)
  expect(said).toBe(late !== next)
  expect(git("ls-remote", remote, ref)).toContain(late)
})

it("checks effective config before the first clone from outside a repository", async () => {
  const { root, git } = fixture()
  const remote = join(root, "remote.git")
  git("init", "--bare", "--quiet", remote)
  const outside = outsideRepositoryRoot("yrd-clone-auth-")
  roots.push(outside)
  await using owner = createProcess()
  const source = gitTransportEnvironment(env)
  const checked = preflightGitProcess(owner, { cwd: outside, env: source })
  const result = await checked.run({
    argv: ["git", "clone", "--quiet", remote, join(outside, "clone")],
    cwd: outside,
    env: source,
  })
  expect(result.exitCode, result.stderr).toBe(0)
  expect(readFileSync(join(outside, "clone", ".git", "config"), "utf8")).toContain(remote)
})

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

// Scoped HTTP auth overrides are more specific than the queue's command-scoped
// defaults; the header/userinfo cases do not exercise this bypass.
it.each([
  ["http.https://github.com/.proactiveAuth", "none"],
  ["http.https://github.com/.emptyAuth", "true"],
])("refuses author and cures owned HTTP auth policy overrides in %s", async (key, value) => {
  const { root, git } = fixture()
  git("config", key, value)
  const file = join(root, ".git", "config")
  const before = readFileSync(file, "utf8")
  const reports: GitAuthCure[] = []
  await expect(preflightQueueGitConfig(root, env, (event) => reports.push(event), "author")).rejects.toThrow(
    /author-config.*http\.<url>\.(proactiveauth|emptyauth).*value withheld/iu,
  )
  expect(readFileSync(file, "utf8")).toBe(before)
  expect(reports).toEqual([
    {
      repo: root,
      key: key.replace("https://github.com/", "<url>").toLowerCase(),
      outcome: "refused",
      reason: "author-config",
    },
  ])
  await preflightQueueGitConfig(root, env, () => undefined)
  expect(git("config", "--local", "--list")).not.toMatch(/proactiveauth|emptyauth/iu)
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

it("names what a refused read wanted, without the sign-in in its address", async () => {
  const { root } = fixture()
  const address = "github-refused-use-yrd-or-hallo-app://person:fixture-secret@repo.invalid/a.git"
  const reading = createLegacyBackend("git", env).fetchRefs!(root, "refs/heads/main", address)
  const said = await reading.then(() => "it was read", String)
  const shown = address.replace("person:fixture-secret@", "")
  expect(said).toContain(`refused: git fetch ${shown} "refs/heads/main" in ${root}`)
  expect(said).not.toContain("fixture-secret")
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
