/**
 * @failure Captured public Git context is lost across native descendants or materialization.
 * @level l2
 * @consumer Contained Yrd submit
 * @reach fs-walk <fixture-only: temporaryRoot native Git metadata/object directories>
 * @testonly none
 */
import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { safeRemoveSync } from "removely"
import * as gitomic from "gitomic"
import { createProcess } from "@yrd/process"
import { createScriptedProcess, exitedResult } from "@yrd/process/testing/scripted-process"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { outsideRepositoryRoot } from "../../../tests/support/outside-repository.ts"
import * as gitRunner from "../src/git.ts"
import { readEventChains, readEventCommitMetadata } from "../src/event-read.ts"
import { openLog, readRunLog } from "../src/log.ts"
import { gitSuperExecution, verifyCandidate } from "../src/verifying.ts"
import { discardWorktree, freshWorktree } from "../src/worktree.ts"
import { gitSuperBin } from "../../../tests/support/git-super-bin.ts"

if (false) {
  // @ts-expect-error a production runner cannot omit its selected Git executable
  gitRunner.gitIn("/tmp", undefined)
}

it("refuses an unselected runtime caller before spawning Git", () => {
  expect(() => (gitRunner.gitIn as (cwd: string) => unknown)("/tmp")).toThrow(
    "yrd: gitIn in /tmp requires a resolved Git selection",
  )
})

it("requires a Git runner's fixed selection before opening Gitomic", () => {
  const selected = {
    executable: "/tmp/yrd-selected-git",
    contract: "native" as const,
    scope: "local" as const,
    origin: "fixture",
  }
  const runner = gitIn("/tmp", undefined, selected)
  expect(gitRunner.selectionFor(runner)).toBe(selected)
  expect(gitRunner.executableFor(runner)).toBe(selected.executable)
  expect(() => gitRunner.selectionFor(async () => "")).toThrow(/needs a Yrd Git runner with a resolved selection/u)
  const bare = Object.assign(async () => "", { selection: selected })
  expect(() => gitRunner.runnerFor(bare)).toThrow(/requires GitRunner.at and its backend/u)
})

// #42035: every root is removed after its test, failed or not. Left behind under TMPDIR (/hh/var/s on hab1), the
// explicit-objects fixture's alternates file made host-store-cleanup's retained arm read it as a witness store and keep
// every store unknown; 570 such roots had piled up.
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
})

function temporaryRoot(name: string): string {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `yrd-git-runner-${name}-`))
  roots.push(root)
  return root
}

// @failure Native exit 1 with diagnostic output is mistaken for an ordinary content conflict and hidden as false.
// @level l2; @consumer draft-retirement error reporting; @testonly none
// Real-Git CLI coverage owns content/custody; this existing Process boundary distinguishes error text without a new seam.
it.each(["error: Could not read " + "a".repeat(40), "fatal: component object store is unreadable"])(
  "preserves the native retirement error: %s",
  async (stderr) => {
    const root = temporaryRoot("retirement-stderr")
    const process = createScriptedProcess({ result: exitedResult({ exitCode: 1, stderr }) })
    const git = gitIn(root, process)
    const failure = await gitRunner
      .mergeChangesNothing(git, "b".repeat(40), "c".repeat(40))
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(gitRunner.GitExit)
    expect(failure).toMatchObject({ exitCode: 1, detail: stderr, evidence: git.lastInvocation })
  },
)

function declareGit(root: string, value: string, file?: string): void {
  // Native Git accepts an empty value; Process intentionally rejects empty
  // argv words, so fixture authoring must not depend on that wrapper.
  const result = spawnSync("git", ["config", ...(file === undefined ? [] : ["--file", file]), "yrd.git", value], {
    cwd: root,
    encoding: "utf8",
  })
  if (result.status !== 0) throw new Error(`fixture config failed in ${root}: ${result.stderr}`)
}

describe("the git runner", () => {
  // @failure An intact Git index or tree above the default capture budget is refused during candidate cleanup.
  // @level l2; @consumer Yrd candidate cleanup; @testonly none
  it("returns complete custody reads above the default capture budget on both Git contracts", async () => {
    const root = temporaryRoot("large-native-index")
    await using process = createProcess({ cwd: root })
    const git = gitIn(root, process)
    await git(["init", "--quiet"])
    const blob = (await git(["hash-object", "-w", "--stdin"], "index fixture\n")).trim()
    const prefix = "tracked-" + "x".repeat(120)
    const index = Array.from(
      { length: 93_000 },
      (_, row) => `100644 ${blob} 0\t${prefix}${String(row).padStart(6, "0")}\0`,
    ).join("")
    await git(["update-index", "-z", "--index-info"], index)
    await git(["-c", "user.name=fixture", "-c", "user.email=fixture@yrd.test", "commit", "--quiet", "-m", "fixture"])

    const tree = index.replaceAll(`100644 ${blob} 0\t`, `100644 blob ${blob}\t`)
    const wrappedGit = gitIn(root, process, {
      executable: join(gitSuperBin, "git-super"),
      contract: "root-v1",
      scope: "local",
      origin: "fixture",
    })
    for (const [args, expected] of [
      [["ls-files", "--stage", "-z"], index],
      [["ls-tree", "-r", "-z", "HEAD"], tree],
    ] as const) {
      expect(Buffer.byteLength(expected)).toBeGreaterThan(16 * 1024 * 1024)
      const digest = Bun.CryptoHasher.hash("sha256", expected, "hex")
      for (const selected of [git, wrappedGit]) {
        const result = await gitRunner.seamProcess(selected, root).run({ repo: root, args })
        expect(result.code).toBe(0)
        expect(Bun.CryptoHasher.hash("sha256", result.stdout, "hex")).toBe(digest)
      }
    }
  })

  // @failure An incomplete index read appears complete, or safe cleanup silently drops the worktree.
  // @level l2; @consumer Yrd candidate cleanup; @testonly none
  it("preserves the candidate when its native index exceeds the stdout budget", async () => {
    const source = temporaryRoot("candidate-overflow")
    const candidate = join(source, "candidate")
    await using process = createProcess({ cwd: source })
    let budget: number | undefined
    const git = gitIn(source, {
      run(request) {
        // Lower the real collector's budget by one byte for the candidate read only.
        return process.run(
          request.cwd === candidate && request.maxStdoutBytes !== undefined && budget !== undefined
            ? { ...request, maxStdoutBytes: budget }
            : request,
        )
      },
    })
    await git(["init", "--quiet"])
    await git(["config", "user.name", "fixture"])
    await git(["config", "user.email", "fixture@yrd.test"])
    writeFileSync(join(source, "tracked"), "candidate content\n")
    await git(["add", "tracked"])
    await git(["commit", "--quiet", "-m", "fixture"])
    const commit = (await git(["rev-parse", "HEAD"])).trim()
    const tree = await freshWorktree(git, source, commit, candidate)
    const bytes = Buffer.byteLength(await git(["ls-files", "--stage", "-z"]))
    budget = bytes - 1
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await expect(discardWorktree(tree)).rejects.toThrow(
        `stdout read ${bytes} bytes with a ${budget}-byte budget (maxStdoutBytes)`,
      )
    } finally {
      warn.mockRestore()
    }

    expect(readFileSync(join(candidate, "tracked"), "utf8")).toBe("candidate content\n")
    expect(await git(["worktree", "list", "--porcelain"])).toContain(`worktree ${candidate}\n`)
    budget = undefined
    await discardWorktree(tree)
    expect(existsSync(candidate)).toBe(false)
  })

  // @failure: a late notification makes an old ending visible, or selection truncates a listed history.
  // @level l2; @consumer queue list acquisition; @testonly none
  it("selects current recorded endings and reads every selected history completely", async () => {
    const root = temporaryRoot("recent-event-chains")
    const git = gitIn(root)
    await git(["init", "--quiet"])
    await git(["config", "user.name", "fixture"])
    await git(["config", "user.email", "fixture@yrd.test"])
    const store = { repo: root, backend: git.backend }
    const prefix = "refs/yrd/main/changes/"
    const old = "2026-10-01T12:00:00Z"
    const recent = "2026-10-12T12:00:00Z"
    for (const [name, kind, time] of [
      ["old", "cancelled", old],
      ["recent", "cancelled", recent],
      ["live", "queued", old],
      ["unknown", "archived", old],
      ["notified", "cancelled", old],
    ]) {
      const chain = await gitRunner.openEvents({ ...store, ref: prefix + name, writer: "yrd" })
      const written = await chain.append(
        [
          { type: "opened", props: [["Time", old]] },
          ...(name === "live"
            ? Array.from({ length: 1024 }, () => ({ type: "marker", props: [["Time", old]] as [string, string][] }))
            : []),
          { type: kind!, props: [["Time", time!]] },
        ],
        { expect: null },
      )
      if (name === "notified") {
        const ending = written.head
        if (ending === null) throw new Error("fixture ending absent")
        await chain.append(
          [
            {
              type: "notified",
              props: [
                ["Time", recent],
                ["For", ending],
              ],
            },
          ],
          { expect: ending },
        )
      }
    }
    for (let index = 0; index < 64; index++) {
      const chain = await gitRunner.openEvents({ ...store, ref: `${prefix}live-${index}`, writer: "yrd" })
      await chain.append([{ type: "opened", props: [["Time", old]] }], { expect: null })
    }
    const historyReads = vi.spyOn(git.backend, "readHistory")
    const env = gitRunner.gitEnvironment(process.env)
    // #40624-adjacent (D14): the queue authors its own commits. Leaving GIT_AUTHOR_* to the ambient
    // identity named the host unit (ahpd-codex-trial-services) on every merge in production.
    expect(env.GIT_AUTHOR_NAME).toBe("yrd")
    expect(env.GIT_AUTHOR_EMAIL).toBe(env.GIT_COMMITTER_EMAIL)
    expect(env.GIT_COMMITTER_NAME).toBe("yrd")
    const selection = await gitRunner.resolveGitSelection(root, { env })
    await using owner = createProcess({ cwd: root, env })
    const listed = await readEventChains([prefix, "refs/yrd-archive/main/"], store, {
      process: owner,
      selection,
      env,
      maxBytes: 1024 * 1024,
      timeoutMs: 30_000,
      since: Date.parse("2026-10-06T12:00:00Z"),
    })
    expect(listed.size).toBe(67)
    expect(listed.has(prefix + "old")).toBe(false)
    expect(listed.has(prefix + "notified")).toBe(false)
    expect(listed.get(prefix + "live")).toHaveLength(1026)
    expect(listed.get(prefix + "live")?.[0]?.type).toBe("opened")
    expect(listed.get(prefix + "live")?.at(-1)?.type).toBe("queued")
    expect(historyReads.mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const [, tips] of historyReads.mock.calls) expect(tips.length).toBeLessThanOrEqual(64)
    expect((await readEventChains([prefix, "refs/yrd-archive/main/"], store)).size).toBe(69)
  })

  // @failure D14 named the launcher instead of the writer: forcing yrd over an author a caller deliberately
  // named made fixtures and person-writing tools read back as yrd (drafts, watch and gitlink reds on dev main).
  // @level l1 @consumer every caller of gitEnvironment
  it("names commits as yrd for any inherited identity and honours only an explicit author", () => {
    vi.stubEnv("GIT_AUTHOR_NAME", "ahpd-codex-trial-services")
    vi.stubEnv("GIT_AUTHOR_EMAIL", "unit@host.invalid")
    vi.stubEnv("GIT_COMMITTER_NAME", "ahpd-codex-trial-services")
    vi.stubEnv("GIT_COMMITTER_EMAIL", "unit@host.invalid")
    try {
      const inherited = gitRunner.gitEnvironment(process.env)
      expect(inherited.GIT_AUTHOR_NAME).toBe("yrd")
      expect(inherited.GIT_COMMITTER_NAME).toBe("yrd")
      // A launcher's copied env with a foreign author is still inherited, not chosen (@cto 0b3f0f06).
      const copied = gitRunner.gitEnvironment({
        ...process.env,
        GIT_AUTHOR_NAME: "grace",
        GIT_AUTHOR_EMAIL: "grace@test.invalid",
        GIT_COMMITTER_NAME: "grace",
        GIT_COMMITTER_EMAIL: "grace@test.invalid",
      })
      expect(copied.GIT_AUTHOR_NAME).toBe("yrd")
      expect(copied.GIT_AUTHOR_EMAIL).toMatch(/^yrd@/u)
      expect(copied.GIT_COMMITTER_NAME).toBe("yrd")
      expect(copied.GIT_COMMITTER_EMAIL).toMatch(/^yrd@/u)
      const chosen = gitRunner.gitEnvironment(process.env, undefined, { name: "grace", email: "grace@test.invalid" })
      expect(chosen.GIT_AUTHOR_NAME).toBe("grace")
      expect(chosen.GIT_AUTHOR_EMAIL).toBe("grace@test.invalid")
      expect(chosen.GIT_COMMITTER_NAME).toBe("grace")
      expect(chosen.GIT_COMMITTER_EMAIL).toBe("grace@test.invalid")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  // @failure: event metadata bypasses the configured executable or captured environment.
  // @level l2; @consumer queue list acquisition; @testonly none
  it("reads raw event metadata with the selected executable and captured environment", async () => {
    const root = temporaryRoot("event-metadata")
    const git = gitIn(root)
    await git(["init", "--quiet"])
    await git(["config", "user.name", "fixture"])
    await git(["config", "user.email", "fixture@yrd.test"])
    const tree = (await git(["mktree"], "")).trim()
    const oid = (await git(["commit-tree", tree], "event\n\nEvent: cancelled\nTime: 2026-10-01T12:00:00Z\n")).trim()
    const executable = join(root, "selected-git")
    const env = gitRunner.gitEnvironment({ ...process.env, YRD_METADATA_CONTEXT: "captured" })
    const resolved = await gitRunner.resolveGitSelection(root, { env })
    symlinkSync(resolved.executable, executable)
    const selection = { ...resolved, executable, origin: "fixture non-default executable" }
    await using owner = createProcess({ cwd: root, env })
    const run = vi.spyOn(owner, "run")
    const metadata = await readEventCommitMetadata(root, [oid], {
      process: owner,
      selection,
      env,
      maxBytes: 1024 * 1024,
      timeoutMs: 30_000,
    })
    expect(metadata.get(oid)?.trailers).toEqual([
      ["Event", "cancelled"],
      ["Time", "2026-10-01T12:00:00Z"],
    ])
    expect(run).toHaveBeenCalled()
    for (const [request] of run.mock.calls) {
      expect(request.argv[0]).toBe(executable)
      expect(request.env?.YRD_METADATA_CONTEXT).toBe("captured")
      expect(request.captureRawOutput).toBe(true)
    }
  })

  // @failure: explicit public object selection is lost by descendants or Gitomic; ambient objects leak in.
  // @level l2; @consumer contained submit; @testonly none
  // Native blobs live outside either checkout, so executable/option identity alone cannot pass this row.
  it("reads explicit public objects through the runner, descendants and Gitomic", async () => {
    const root = temporaryRoot("explicit-objects")
    const childRoot = join(root, "child")
    const directory = join(root, "public-objects")
    const alternate = join(root, "public-alternate")
    for (const path of [childRoot, directory, alternate]) mkdirSync(path)
    await gitIn(root)(["init", "--quiet"])
    await gitIn(childRoot)(["init", "--quiet"])
    const seed = (where: string, text: string): string => {
      const wrote = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: root,
        input: text,
        encoding: "utf8",
        env: { ...gitRunner.gitEnvironment(process.env), GIT_OBJECT_DIRECTORY: where },
      })
      if (wrote.status !== 0) throw new Error(`public object fixture failed: ${wrote.stderr}`)
      return wrote.stdout.trim()
    }
    const own = seed(directory, "public-own\n")
    const borrowed = seed(alternate, "public-alternate\n")
    const trace = join(root, "object-environment.jsonl")
    const git = gitIn(root, undefined, undefined, {
      env: {
        ...process.env,
        PATH: `${dirname(gitSuperBin)}:${process.env.PATH}`,
        GIT_DIR: "/absent-ambient-git",
        GIT_WORK_TREE: "/absent-ambient-worktree",
        GIT_OBJECT_DIRECTORY: "/absent-ambient-objects",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: "/absent-ambient-alternates",
        GIT_TRACE2_EVENT: trace,
        GIT_TRACE2_ENV_VARS: "GIT_OBJECT_DIRECTORY,GIT_ALTERNATE_OBJECT_DIRECTORIES",
      },
      objects: { directory, alternates: [alternate] },
    })
    expect(await git(["cat-file", "blob", own])).toBe("public-own\n")
    const child = git.at(childRoot)
    expect(await child(["cat-file", "blob", borrowed])).toBe("public-alternate\n")
    const traceValues = (text: string) =>
      text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; param?: string; value?: string })
        .filter((row) => row.event === "def_param" && row.param?.startsWith("GIT_") === true)
        .map(({ param, value }) => [param, value])
    const directTrace = readFileSync(trace, "utf8")
    const expectedVariables = [
      ["GIT_OBJECT_DIRECTORY", directory],
      ["GIT_ALTERNATE_OBJECT_DIRECTORIES", alternate],
    ]
    expect(traceValues(directTrace)).toEqual(expect.arrayContaining(expectedVariables))
    const blobs = await child.backend.readBlobs(childRoot, [own, borrowed])
    expect(blobs.get(own)).toBe("public-own\n")
    expect(blobs.get(borrowed)).toBe("public-alternate\n")
    expect(traceValues(readFileSync(trace, "utf8").slice(directTrace.length))).toEqual(
      expect.arrayContaining(expectedVariables),
    )
    const ref = "refs/yrd/public-object-proof"
    expect(await child.backend.compareAndSwap(childRoot, ref, borrowed, "0".repeat(40))).toBe("swapped")
    expect((await child(["rev-parse", ref])).trim()).toBe(borrowed)
    expect(await child.backend.compareAndSwap(childRoot, ref, own, "0".repeat(40))).toBe("moved")
    expect((await child(["rev-parse", ref])).trim()).toBe(borrowed)

    await child(["config", "user.name", "fixture"])
    await child(["config", "user.email", "fixture@yrd.test"])
    const nestedRoot = join(childRoot, "nested")
    mkdirSync(nestedRoot)
    const nested = child.at(nestedRoot)
    await nested(["init", "--quiet"])
    await nested(["config", "user.name", "fixture"])
    await nested(["config", "user.email", "fixture@yrd.test"])
    await nested(["remote", "add", "origin", "https://github.com/yrd-context-fixture/nested.git"])
    await child(["remote", "add", "origin", "https://github.com/yrd-context-fixture/root.git"])
    writeFileSync(join(nestedRoot, "nested.txt"), "public nested\n")
    await nested(["add", "nested.txt"])
    await nested(["commit", "--quiet", "-m", "public nested base"])
    const nestedHead = (await nested(["rev-parse", "HEAD"])).trim()
    const nestedBranch = (await nested(["symbolic-ref", "--short", "HEAD"])).trim()
    await nested(["update-ref", `refs/remotes/origin/${nestedBranch}`, nestedHead])
    // Removing a worktree (the supervised candidate, then the materialized one) reads each module store's remote before destroying it (git-super 30580), through the
    // ambient environment: give the GitHub-shaped nested URL a local remote that holds the pinned commit.
    const nestedRemote = join(root, "nested-remote.git")
    // The runner keeps every object in the explicit public directories, so the remote borrows them.
    const initialized = spawnSync("git", ["init", "--bare", "--quiet", "--initial-branch", nestedBranch, nestedRemote])
    if (initialized.status !== 0) throw new Error(`nested remote init failed: ${String(initialized.stderr)}`)
    writeFileSync(join(nestedRemote, "objects", "info", "alternates"), `${directory}\n${alternate}\n`)
    const pinned = spawnSync("git", ["-C", nestedRemote, "update-ref", `refs/heads/${nestedBranch}`, nestedHead], {
      encoding: "utf8",
    })
    if (pinned.status !== 0) throw new Error(`nested remote ref failed: ${pinned.stderr}`)
    vi.stubEnv("GIT_CONFIG_COUNT", "1")
    vi.stubEnv("GIT_CONFIG_KEY_0", `url.${nestedRemote}.insteadOf`)
    vi.stubEnv("GIT_CONFIG_VALUE_0", "https://github.com/yrd-context-fixture/nested.git")
    using _nestedRemote = {
      [Symbol.dispose]() {
        vi.unstubAllEnvs()
      },
    }
    writeFileSync(
      join(childRoot, ".gitmodules"),
      `[submodule "nested"]\n\tpath = nested\n\turl = https://github.com/yrd-context-fixture/nested.git\n\tbranch = ${nestedBranch}\n`,
    )
    await child(["update-index", "--add", "--cacheinfo", `160000,${nestedHead},nested`])
    await child(["add", ".gitmodules"])
    await child(["config", "submodule.nested.ignore", "all"])
    await child(["commit", "--quiet", "--allow-empty", "-m", "public base"])
    const base = (await child(["rev-parse", "HEAD"])).trim()
    writeFileSync(join(childRoot, "feature.txt"), "public feature\n")
    await child(["add", "feature.txt"])
    await child(["commit", "--quiet", "-m", "public feature"])
    const feature = (await child(["rev-parse", "HEAD"])).trim()
    await child(["checkout", "--quiet", "--detach", base])
    const composed = await gitSuperExecution({ git }, childRoot, [
      "merge",
      feature,
      "-m",
      "public candidate",
      "--no-fetch",
      "--unbounded-local-main",
    ])
    expect(composed.exitCode, composed.stderr || composed.stdout).toBe(0)
    expect(JSON.parse(composed.stdout)).toMatchObject({ state: "updated", partial: false })
    expect(await child(["show", "HEAD:feature.txt"])).toBe("public feature\n")
    // The queue supplies an existing Process. Direct gitSuperExecution above
    // cannot catch that supervised path dropping the selected object context.
    const supervisedEnv = {
      ...gitRunner.gitEnvironment(process.env),
      PATH: `${dirname(gitSuperBin)}:${process.env.PATH}`,
    }
    await using supervised = createProcess({ cwd: childRoot, env: supervisedEnv })
    const supervisedPath = join(root, "supervised-candidate")
    const verified = await verifyCandidate({
      git: child,
      repo: childRoot,
      targetHead: base,
      head: feature,
      path: supervisedPath,
      message: "supervised public candidate",
      process: supervised,
      env: supervisedEnv,
      noFetch: true,
      unboundedLocalMain: true,
    })
    expect(verified.state, JSON.stringify(verified.verifying)).toBe("verified")
    expect(existsSync(supervisedPath)).toBe(false)
    // Creation takes a separate Git-super child; composition alone cannot prove its carrier.
    const worktreePath = join(root, "candidate-worktree")
    const materialized = await freshWorktree(child, childRoot, feature, worktreePath)
    expect(await child.at(worktreePath)(["show", "HEAD:feature.txt"])).toBe("public feature\n")
    // Creation must produce usable standard child metadata without copying the
    // selected public objects or turning that context into persistent custody.
    const createdNestedRoot = join(worktreePath, "nested")
    const createdNested = child.at(createdNestedRoot)
    expect(await createdNested(["show", "HEAD:nested.txt"])).toBe("public nested\n")
    expect((await createdNested(["rev-parse", "HEAD"])).trim()).toBe(nestedHead)
    expect((await createdNested(["remote", "get-url", "origin"])).trim()).toBe(
      "https://github.com/yrd-context-fixture/nested.git",
    )
    expect((await createdNested(["rev-parse", `refs/remotes/origin/${nestedBranch}`])).trim()).toBe(nestedHead)
    const moduleDir = (await createdNested(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
    const parentGitDir = (await child.at(worktreePath)(["rev-parse", "--absolute-git-dir"])).trim()
    expect(moduleDir).toBe(join(parentGitDir, "modules", "nested"))
    const gitfile = readFileSync(join(createdNestedRoot, ".git"), "utf8").trim()
    expect(gitfile.startsWith("gitdir: ")).toBe(true)
    expect(resolve(createdNestedRoot, gitfile.slice("gitdir: ".length))).toBe(moduleDir)
    expect(readdirSync(join(moduleDir, "objects")).filter((name) => !["info", "pack"].includes(name))).toEqual([])
    const physicalAlternates = readFileSync(join(moduleDir, "objects", "info", "alternates"), "utf8")
    for (const selected of [directory, alternate]) {
      expect(physicalAlternates.split("\n")).not.toContain(selected)
      expect(existsSync(join(selected, "info", "alternates"))).toBe(false)
    }
    const beforeRemove = readFileSync(trace, "utf8").length
    await materialized.remove()
    expect(existsSync(worktreePath)).toBe(false)
    const removeVariables = traceValues(readFileSync(trace, "utf8").slice(beforeRemove))
    expect(removeVariables).toEqual(expect.arrayContaining(expectedVariables))
    expect(
      removeVariables.every(([name, value]) =>
        expectedVariables.some(([key, selected]) => name === key && value === selected),
      ),
    ).toBe(true)
  })

  it("refuses missing explicit public objects before any Git spawn", () => {
    const root = temporaryRoot("missing-explicit-objects")
    const executable = join(root, "must-not-spawn")
    const directory = join(root, "missing-public-objects")
    expect(() =>
      gitIn(
        root,
        undefined,
        { executable, contract: "native", scope: "local", origin: "fixture" },
        {
          objects: { directory },
        },
      ),
    ).toThrow(`public object directory ${directory}`)
    mkdirSync(directory)
    const alternate = join(root, "missing-alternate")
    const selected = { executable, contract: "native", scope: "local", origin: "fixture" } as const
    expect(() => gitIn(root, undefined, selected, { objects: { directory, alternates: [alternate] } })).toThrow(
      `public object alternate ${alternate}`,
    )
    mkdirSync(alternate)
    chmodSync(alternate, 0)
    try {
      expect(() => gitIn(root, undefined, selected, { objects: { directory, alternates: [alternate] } })).toThrow(
        `public object alternate ${alternate}`,
      )
    } finally {
      chmodSync(alternate, 0o700)
    }
    chmodSync(directory, 0)
    try {
      expect(() => gitIn(root, undefined, selected, { objects: { directory } })).toThrow(
        `public object directory ${directory}`,
      )
    } finally {
      chmodSync(directory, 0o700)
    }
  })

  // @failure: omission of explicit objects changes the existing routing scrub or committer environment.
  // @level l2; @consumer ordinary submit; @testonly none
  // The selected-object journey cannot prove the compatibility contract when objects are omitted.
  it("keeps the scrubbed child environment unchanged when public objects are omitted", async () => {
    const root = temporaryRoot("omitted-objects")
    await gitIn(root)(["init", "--quiet"])
    await using real = createProcess({ cwd: root })
    let observed: NodeJS.ProcessEnv | undefined
    const git = gitIn(
      root,
      {
        async run(request) {
          observed = request.env
          return real.run(request)
        },
      },
      undefined,
      {
        env: {
          PATH: process.env.PATH,
          KEEP: "literal-value",
          OMIT: undefined,
          GIT_DIR: "/absent-git",
          GIT_WORK_TREE: "/absent-worktree",
          GIT_OBJECT_DIRECTORY: "/absent-objects",
          GIT_ALTERNATE_OBJECT_DIRECTORIES: "/absent-alternates",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "protocol.file.allow",
          GIT_CONFIG_VALUE_0: "always",
        },
      },
    )
    expect((await git(["rev-parse", "--show-toplevel"])).trim()).toBe(root)
    expect(observed).toEqual({
      PATH: process.env.PATH,
      KEEP: "literal-value",
      GIT_AUTHOR_EMAIL: `yrd@${hostname()}`,
      GIT_AUTHOR_NAME: "yrd",
      GIT_COMMITTER_EMAIL: `yrd@${hostname()}`,
      GIT_COMMITTER_NAME: "yrd",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "protocol.file.allow",
      GIT_CONFIG_VALUE_0: "always",
      GIT_CONFIG_KEY_1: "fetch.recurseSubmodules",
      GIT_CONFIG_VALUE_1: "no",
      GIT_CONFIG_KEY_2: "push.recurseSubmodules",
      GIT_CONFIG_VALUE_2: "no",
    })
  })

  // 25282: a settled SSH refusal used to end the read immediately. This test
  // proves the retry traverses the real supervised runner and retains BOTH
  // invocations, which a predicate-only unit test would miss.
  it.each([1, 2])(
    "retries one exact publickey refusal, preserving both invocations (failures=%i)",
    async (failures) => {
      const root = temporaryRoot("publickey-read")
      const executable = publickeyExecutable(root, failures)
      const log = openLog(join(root, "logs"))
      const announced = vi.spyOn(console, "error").mockImplementation(() => {})
      const git = gitIn(
        root,
        undefined,
        { executable, contract: "native", scope: "local", origin: "fixture" },
        {
          env: { ...process.env, GIT_SSH_COMMAND: "ssh -i /tmp/fleet-key -o IdentitiesOnly=yes" },
          openOutput: log.openGitOutput,
          onInvocation: log.writeGitInvocation,
        },
      )
      try {
        const read = git(["ls-remote", "origin", "refs/heads/main"])
        if (failures === 1) expect(await read).toContain("refs/heads/main")
        else {
          const error = await read.catch((error: unknown) => error)
          expect(error).toBeInstanceOf(gitRunner.GitExit)
          if (!(error instanceof gitRunner.GitExit)) throw new Error("Expected the second refusal to fail")
          expect(error.message).toContain("git ls-remote origin refs/heads/main")
          expect(error.message).toContain("Permission denied (publickey).")
        }
        expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toHaveLength(2)
        const rows = readRunLog(join(root, "logs"), log.id)
        expect(rows).toHaveLength(2)
        const first = rows[0]
        const second = rows[1]
        expect(first).toMatchObject({ kind: "git", complete: true })
        expect(second).toMatchObject({ kind: "git", complete: true })
        const firstEvidence = JSON.parse(readFileSync(String(first?.evidence), "utf8")) as {
          artifacts: { stderr: string }
        }
        const secondEvidence = JSON.parse(readFileSync(String(second?.evidence), "utf8")) as {
          artifacts: { stderr: string }
        }
        expect(readFileSync(firstEvidence.artifacts.stderr, "utf8")).toContain("Permission denied (publickey).")
        expect(readFileSync(secondEvidence.artifacts.stderr, "utf8")).toContain("Offering public key: fleet-key")
        expect(announced).toHaveBeenCalledOnce()
      } finally {
        announced.mockRestore()
      }
    },
  )

  it("retries one dropped SSH session through the runner, with no key trace", async () => {
    const root = temporaryRoot("session-drop-read")
    const drop =
      "Connection to github.com closed by remote host.\nfatal: Could not read from remote repository.\n\n" +
      "Please make sure you have the correct access rights\nand the repository exists."
    const executable = publickeyExecutable(root, 1, drop)
    const announced = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const git = gitIn(root, undefined, { executable, contract: "native", scope: "local", origin: "fixture" })
      expect(await git(["ls-remote", "origin", "refs/heads/main"])).toContain("refs/heads/main")
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toHaveLength(2)
      expect(announced).toHaveBeenCalledOnce()
      expect(announced.mock.calls[0]?.[0]).toContain("SSH session dropped; retry 2/2 after 3000ms")
      expect(announced.mock.calls[0]?.[0]).not.toContain(" -v")
    } finally {
      announced.mockRestore()
    }
  })

  it.each([
    ["push", "git@github.com: Permission denied (publickey)."],
    ["ls-remote", "fatal: repository not found"],
    [
      "ls-remote",
      "ssh: connect to host github.com port 22: Connection refused\nfatal: Could not read from remote repository.",
    ],
  ] as const)("never retries %s after %s", async (verb, refusal) => {
    const root = temporaryRoot("nonretry")
    const executable = publickeyExecutable(root, 1, refusal)
    const git = gitIn(root, undefined, { executable, contract: "native", scope: "local", origin: "fixture" })
    await expect(git([verb, "origin"])).rejects.toThrow(refusal)
    expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toHaveLength(1)
  })

  it.each(["exit 128", "timeout"] as const)(
    "keeps the first refusal and names a failed SSH config lookup (%s)",
    async (failure) => {
      const root = temporaryRoot("config-read-failure")
      const executable = publickeyExecutable(root, 1)
      const bin = join(root, "bin")
      mkdirSync(bin)
      writeFileSync(
        join(bin, "git"),
        failure === "exit 128"
          ? "#!/bin/sh\nprintf 'fatal: broken config\\n' >&2\nexit 128\n"
          : "#!/usr/bin/env bun\nawait Bun.sleep(6000)\n",
        { mode: 0o700 },
      )
      const announced = vi.spyOn(console, "error").mockImplementation(() => {})
      // The config lookup runs only when GIT_SSH_COMMAND is unset, and every seat now exports it (25616), so the row
      // removes it to reach the path it names.
      const { GIT_SSH_COMMAND: _seatSsh, ...inherited } = process.env
      try {
        const git = gitIn(
          root,
          undefined,
          { executable, contract: "native", scope: "local", origin: "fixture" },
          { env: { ...inherited, PATH: `${bin}:${process.env.PATH ?? ""}` } },
        )
        await expect(git(["ls-remote", "origin"])).rejects.toThrow("Permission denied (publickey).")
        expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toHaveLength(1)
        expect(announced.mock.calls[0]?.[0]).toContain("SSH retry skipped")
        expect(announced.mock.calls[0]?.[0]).toContain("cannot read core.sshCommand")
      } finally {
        announced.mockRestore()
      }
    },
  )

  it("aborts during publickey backoff without running a second Git read", async () => {
    const root = temporaryRoot("publickey-abort")
    const executable = publickeyExecutable(root, 1)
    const controller = new AbortController()
    const announced = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const git = gitIn(
        root,
        undefined,
        { executable, contract: "native", scope: "local", origin: "fixture" },
        {
          env: { ...process.env, GIT_SSH_COMMAND: "ssh -i /tmp/fleet-key" },
          signal: controller.signal,
          onInvocation: () => setTimeout(() => controller.abort(), 50),
        },
      )
      await expect(git(["fetch", "origin"])).rejects.toThrow("Permission denied (publickey).")
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toHaveLength(1)
      expect(announced).toHaveBeenCalledOnce()
    } finally {
      announced.mockRestore()
    }
  })

  // 25282: legacy event-ref reads spawn Gitomic's shell backend directly.
  // The gitIn case above cannot catch a retry omitted from this seam.
  it.each([
    ["ls-remote", 1],
    ["ls-remote", 2],
    ["fetch", 1],
    ["fetch", 2],
  ] as const)("retries a Gitomic %s publickey refusal once (failures=%i)", async (verb, failures) => {
    const { repo, ssh, calls } = legacyPublickeyRepo(failures)
    const previous = process.env.GIT_SSH_COMMAND
    const previousVariant = process.env.GIT_SSH_VARIANT
    process.env.GIT_SSH_COMMAND = ssh
    process.env.GIT_SSH_VARIANT = "ssh"
    const announced = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const backend = gitRunner.createLegacyBackend()
      const read =
        verb === "fetch"
          ? backend.fetchRefs!(repo, ["refs/heads/main"], "git@github.com:fixture")
          : backend.listRefs!(repo, "refs/heads/", "git@github.com:fixture")
      if (failures === 1) expect((await read).get("refs/heads/main")).toMatch(/^[a-f0-9]{40}$/u)
      else {
        const error = await read.catch((error: unknown) => error)
        expect(error).toBeInstanceOf(Error)
        if (!(error instanceof Error)) throw new Error("Expected a second refusal")
        expect(error.message).toContain(`git ${verb}`)
        expect(error.message).toContain("Permission denied (publickey).")
        expect(error.message).toContain("Offering public key: fleet-key")
      }
      expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(2)
      expect(announced).toHaveBeenCalledOnce()
      expect(announced.mock.calls[0]?.[0]).toContain("Permission denied (publickey).")
    } finally {
      announced.mockRestore()
      if (previous === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = previous
      if (previousVariant === undefined) delete process.env.GIT_SSH_VARIANT
      else process.env.GIT_SSH_VARIANT = previousVariant
    }
  })

  // 25616 row 2: a read whose SSH session dropped mid-read gets the same one announced retry, without the key trace.
  // The fixture ssh prints the direct connection's close line and exits 255, and real git adds its own fatal lines.
  it.each(["ls-remote", "fetch"] as const)("retries a Gitomic %s whose SSH session dropped, once", async (verb) => {
    const { repo, ssh, calls } = legacyPublickeyRepo(1, "Connection to github.com closed by remote host.")
    const previous = process.env.GIT_SSH_COMMAND
    const previousVariant = process.env.GIT_SSH_VARIANT
    process.env.GIT_SSH_COMMAND = ssh
    process.env.GIT_SSH_VARIANT = "ssh"
    const announced = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const backend = gitRunner.createLegacyBackend()
      const read =
        verb === "fetch"
          ? backend.fetchRefs!(repo, ["refs/heads/main"], "git@github.com:fixture")
          : backend.listRefs!(repo, "refs/heads/", "git@github.com:fixture")
      expect((await read).get("refs/heads/main")).toMatch(/^[a-f0-9]{40}$/u)
      const attempts = readFileSync(calls, "utf8").trim().split("\n")
      expect(attempts).toHaveLength(2)
      expect(attempts[1]).not.toContain(" -v ")
      expect(announced).toHaveBeenCalledOnce()
      expect(announced.mock.calls[0]?.[0]).toContain("SSH session dropped; retry 2/2 after 3000ms")
    } finally {
      announced.mockRestore()
      if (previous === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = previous
      if (previousVariant === undefined) delete process.env.GIT_SSH_VARIANT
      else process.env.GIT_SSH_VARIANT = previousVariant
    }
  })

  // @failure A transient HTTP/2 reset ends queue acquisition before its one permitted read retry.
  // @level l2; @consumer queue service remote acquisition; @testonly none
  // Existing SSH-drop rows cannot catch curl 92: Gitomic emits the same plain Error
  // boundary for both, but the SSH classifier deliberately does not match HTTP/2.
  it.each([
    ["ls-remote", 1],
    ["ls-remote", 2],
    ["fetch", 1],
    ["fetch", 2],
  ] as const)("retries a Gitomic %s HTTP/2 reset exactly once (failures=%i)", async (verb, failures) => {
    const reset = "error: RPC failed; curl 92 HTTP/2 stream 5 reset by server (error 0x8 CANCEL)"
    const { repo, ssh, calls } = legacyPublickeyRepo(failures, reset)
    const announced = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const backend = gitRunner.createLegacyBackend("git", {
        ...process.env,
        GIT_SSH_COMMAND: ssh,
        GIT_SSH_VARIANT: "ssh",
      })
      const read =
        verb === "fetch"
          ? backend.fetchRefs!(repo, ["refs/heads/main"], "git@github.com:fixture")
          : backend.listRefs!(repo, "refs/heads/", "git@github.com:fixture")
      if (failures === 1) expect((await read).get("refs/heads/main")).toMatch(/^[a-f0-9]{40}$/u)
      else await expect(read).rejects.toThrow(reset)
      expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(2)
      expect(announced).toHaveBeenCalledOnce()
      expect(announced.mock.calls[0]?.[0]).toContain("retry 2/2")
    } finally {
      announced.mockRestore()
    }
  })

  // @failure A bounded remote-read timeout skips its retry, or caller cancellation starts another process.
  // @level l2; @consumer queue service remote acquisition; @testonly none
  // Inject the exported producer error at the real backend boundary: HTTP/2/SSH
  // subprocess coverage cannot express GitTimeout separately from GitSignaled.
  it.each([
    ["ls-remote", "timeout", 1],
    ["ls-remote", "timeout", 2],
    ["fetch", "timeout", 1],
    ["fetch", "timeout", 2],
    ["ls-remote", "signal", 1],
    ["fetch", "signal", 1],
    ["ls-remote", "cancel-before-retry", 1],
    ["fetch", "cancel-before-retry", 1],
    ["ls-remote", "journal-failure", 1],
    ["fetch", "journal-failure", 1],
    ["ls-remote", "second-signal", 1],
    ["fetch", "second-signal", 1],
  ] as const)("handles Gitomic %s %s without more than one retry (failures=%i)", async (verb, kind, failures) => {
    const { repo, ssh } = legacyPublickeyRepo(0)
    const fault =
      kind === "signal"
        ? new gitomic.GitSignaled(`git ${verb} origin refs/heads/main`, "SIGTERM", "caller cancelled")
        : new gitomic.GitTimeout(`git ${verb} origin refs/heads/main`, 300_000)
    const cancellation = new gitomic.GitSignaled(`git ${verb} origin refs/heads/main`, "SIGTERM", "caller cancelled")
    const journalFailure = new Error("round journal write failed")
    const controller = new AbortController()
    const observed = vi.fn(() => {
      if (kind === "journal-failure") throw journalFailure
    })
    const create = gitomic.createShellBackend
    let attempts = 0
    const attempt = () => {
      attempts++
      if (kind === "cancel-before-retry" && attempts === 1) setTimeout(() => controller.abort(cancellation), 0)
      if (kind === "second-signal" && attempts === 2) throw cancellation
      if (attempts <= failures) throw fault
    }
    const factory = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
      const backend = create(options)
      const wrapped: gitomic.GitomicBackend = {
        ...backend,
        listRefs: async (repo, prefix, remote) => {
          if (verb === "ls-remote") attempt()
          return backend.listRefs!(repo, prefix, remote)
        },
        fetchRefs: async (repo, refs, remote, options) => {
          if (verb === "fetch") attempt()
          return backend.fetchRefs!(repo, refs, remote, options)
        },
      }
      return wrapped
    })
    const announced = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const backend = gitRunner.createLegacyBackend(
        "git",
        {
          ...process.env,
          GIT_SSH_COMMAND: ssh,
          GIT_SSH_VARIANT: "ssh",
        },
        undefined,
        { onReadRetry: observed, signal: controller.signal },
      )
      const read =
        verb === "fetch"
          ? backend.fetchRefs!(repo, ["refs/heads/main"], "git@github.com:fixture")
          : backend.listRefs!(repo, "refs/heads/", "git@github.com:fixture")
      if (kind === "timeout" && failures === 1) {
        expect((await read).get("refs/heads/main")).toMatch(/^[a-f0-9]{40}$/u)
      } else {
        const expected =
          kind === "journal-failure"
            ? journalFailure
            : kind === "cancel-before-retry" || kind === "second-signal"
              ? cancellation
              : fault
        await expect(read).rejects.toBe(expected)
        expect(expected.message.includes("Retried: 1")).toBe(kind === "timeout")
      }
      const retryTaken = kind === "timeout" || kind === "second-signal"
      expect(attempts).toBe(retryTaken ? 2 : 1)
      expect(announced).toHaveBeenCalledTimes(retryTaken ? 1 : 0)
      expect(observed).toHaveBeenCalledTimes(retryTaken || kind === "journal-failure" ? 1 : 0)
      if (retryTaken) {
        expect(observed).toHaveBeenCalledWith(
          expect.objectContaining({
            verb,
            repo,
            remote: "git@github.com:fixture",
            attempt: 2,
            attempts: 2,
          }),
        )
      }
    } finally {
      announced.mockRestore()
      factory.mockRestore()
    }
  })

  it("does not retry a different Gitomic SSH failure", async () => {
    const refusal = "fatal: repository not found"
    const { repo, ssh, calls } = legacyPublickeyRepo(1, refusal)
    const previous = process.env.GIT_SSH_COMMAND
    const previousVariant = process.env.GIT_SSH_VARIANT
    process.env.GIT_SSH_COMMAND = ssh
    process.env.GIT_SSH_VARIANT = "ssh"
    const observed = vi.fn()
    try {
      const backend = gitRunner.createLegacyBackend("git", process.env, undefined, { onReadRetry: observed })
      await expect(backend.listRefs!(repo, "refs/heads/", "git@github.com:fixture")).rejects.toThrow(refusal)
      expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1)
      expect(observed).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = previous
      if (previousVariant === undefined) delete process.env.GIT_SSH_VARIANT
      else process.env.GIT_SSH_VARIANT = previousVariant
    }
  })

  it("keeps Gitomic's first refusal when SSH config cannot be read", async () => {
    const { repo, ssh, calls } = legacyPublickeyRepo(1)
    const bin = join(resolve(repo, ".."), "bin")
    mkdirSync(bin)
    const nativeGit = Bun.which("git")
    if (nativeGit === null) throw new Error("Fixture needs native git")
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
if [ "$1" = "config" ] && [ "$2" = "--get" ]; then
  printf 'fatal: broken config\\n' >&2
  exit 128
fi
exec ${JSON.stringify(nativeGit)} "$@"
`,
      { mode: 0o700 },
    )
    const previousCommand = process.env.GIT_SSH_COMMAND
    const previousProgram = process.env.GIT_SSH
    const previousVariant = process.env.GIT_SSH_VARIANT
    const previousPath = process.env.PATH
    delete process.env.GIT_SSH_COMMAND
    process.env.GIT_SSH = ssh
    process.env.GIT_SSH_VARIANT = "ssh"
    process.env.PATH = `${bin}:${previousPath ?? ""}`
    const announced = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const backend = gitRunner.createLegacyBackend()
      await expect(backend.listRefs!(repo, "refs/heads/", "git@github.com:fixture")).rejects.toThrow(
        "Permission denied (publickey).",
      )
      expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1)
      expect(announced.mock.calls[0]?.[0]).toContain("SSH retry skipped")
      expect(announced.mock.calls[0]?.[0]).toContain("cannot read core.sshCommand")
    } finally {
      announced.mockRestore()
      if (previousCommand === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = previousCommand
      if (previousProgram === undefined) delete process.env.GIT_SSH
      else process.env.GIT_SSH = previousProgram
      if (previousVariant === undefined) delete process.env.GIT_SSH_VARIANT
      else process.env.GIT_SSH_VARIANT = previousVariant
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
    }
  })

  it.each(["core.sshCommand", "GIT_SSH"] as const)(
    "keeps %s and records the same SSH program on retry",
    async (source) => {
      const { repo, ssh, calls } = legacyPublickeyRepo(
        1,
        undefined,
        source === "GIT_SSH" ? "fixture ssh" : "fixture-ssh",
      )
      const previousCommand = process.env.GIT_SSH_COMMAND
      const previousProgram = process.env.GIT_SSH
      const previousVariant = process.env.GIT_SSH_VARIANT
      delete process.env.GIT_SSH_COMMAND
      if (source === "core.sshCommand") {
        const config = spawnSync("git", ["config", "core.sshCommand", `${ssh} --identity-marker`], {
          cwd: repo,
          encoding: "utf8",
        })
        if (config.status !== 0) throw new Error(`fixture core.sshCommand: ${config.stderr}`)
        delete process.env.GIT_SSH
      } else process.env.GIT_SSH = ssh
      process.env.GIT_SSH_VARIANT = "ssh"
      const announced = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        const backend = gitRunner.createLegacyBackend()
        expect((await backend.listRefs!(repo, "refs/heads/", "git@github.com:fixture")).get("refs/heads/main")).toMatch(
          /^[a-f0-9]{40}$/u,
        )
        const attempts = readFileSync(calls, "utf8").trim().split("\n")
        expect(attempts).toHaveLength(2)
        expect(attempts[1]).toContain("-v")
        if (source === "core.sshCommand") {
          expect(attempts[0]).toContain("--identity-marker")
          expect(attempts[1]).toContain("--identity-marker")
        }
        expect(announced.mock.calls[0]?.[0]).toContain(ssh)
      } finally {
        announced.mockRestore()
        if (previousCommand === undefined) delete process.env.GIT_SSH_COMMAND
        else process.env.GIT_SSH_COMMAND = previousCommand
        if (previousProgram === undefined) delete process.env.GIT_SSH
        else process.env.GIT_SSH = previousProgram
        if (previousVariant === undefined) delete process.env.GIT_SSH_VARIANT
        else process.env.GIT_SSH_VARIANT = previousVariant
      }
    },
  )

  // D2/T1: the old runner always launches Git and has no declaration or
  // provenance. Native recursion tests cannot distinguish absent from invalid.
  it("resolves one file-scoped executable declaration, preserving absence and successful provenance", async () => {
    const root = temporaryRoot("selection")
    const git = gitIn(root)
    await git(["init", "-q", "-b", "main"])
    const initial = await gitRunner.resolveGitSelection(root)
    expect(initial).toMatchObject({ contract: "native", scope: "default", origin: "yrd.git absent" })
    expect(initial.executable.startsWith("/")).toBe(true)
    const selected = join(root, "selected git")
    symlinkSync(initial.executable, selected)
    declareGit(root, JSON.stringify({ executable: selected, contract: "native" }))
    const declared = await gitRunner.resolveGitSelection(root)
    expect(declared).toEqual({ executable: selected, contract: "native", scope: "local", origin: "file:.git/config" })
    // A captured declaration does not re-read a replacement during invocation.
    declareGit(root, "")
    await expect(gitIn(root, undefined, declared)(["--version"])).resolves.toMatch(/^git version /u)
    await expect(gitRunner.resolveGitSelection(root)).rejects.toThrow(/yrd\.git.*empty/u)
  })

  it.each([
    ["empty", "", "a present value is empty"],
    ["malformed", "{", "expected a JSON executable/contract declaration"],
    ["missing field", '{"executable":"git"}', "expected exactly executable and contract"],
    [
      "unknown field",
      '{"executable":"git","contract":"native","observe":true}',
      "expected exactly executable and contract",
    ],
    ["unknown contract", '{"executable":"git","contract":"later"}', "expected exactly executable and contract"],
    ["array contract", '{"executable":"git","contract":["root-v1"]}', "expected exactly executable and contract"],
    [
      "relative executable",
      '{"executable":"./git","contract":"native"}',
      "executable must be one absolute path or bare command name",
    ],
    ["missing executable", '{"executable":"/no/such/yrd-git-executable","contract":"native"}', "is unavailable"],
  ])("refuses a present %s selection rather than using native Git", async (_reason, value, reason) => {
    const root = temporaryRoot("invalid-selection")
    const git = gitIn(root)
    await git(["init", "-q", "-b", "main"])
    declareGit(root, value)
    const outcome = await gitRunner.resolveGitSelection(root).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(Error)
    if (!(outcome instanceof Error)) throw new Error("Expected selection to fail")
    for (const expected of ["yrd.git", root, "file:.git/config", reason]) expect(outcome.message).toContain(expected)
  })

  it.each(["", "{", '{"executable":"/no/such/lower-git","contract":"native"}'])(
    "uses the winning file value over an invalid lower value (%s)",
    async (lower) => {
      const root = temporaryRoot("selection-precedence")
      await gitIn(root)(["init", "-q", "-b", "main"])
      const global = join(root, "global-config")
      declareGit(root, lower, global)
      declareGit(root, '{"executable":"git","contract":"native"}')
      const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: global,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "0",
        GIT_CONFIG_PARAMETERS: undefined,
      }
      expect(await gitRunner.resolveGitSelection(root, { env })).toMatchObject({
        contract: "native",
        scope: "local",
        origin: "file:.git/config",
      })
      declareGit(root, "")
      await expect(gitRunner.resolveGitSelection(root, { env })).rejects.toThrow(
        /file:\.git\/config.*a present value is empty/u,
      )
    },
  )

  it("rejects command-scope selection and preserves an unreadable config as an error", async () => {
    const root = temporaryRoot("selection-scope")
    await gitIn(root)(["init", "-q", "-b", "main"])
    declareGit(root, '{"executable":"git","contract":"native"}')
    const env = {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "yrd.git",
      GIT_CONFIG_VALUE_0: '{"executable":"git","contract":"native"}',
    }
    await expect(gitRunner.resolveGitSelection(root, { env })).rejects.toThrow(/yrd\.git.*command/u)
    await using runner = createProcess({ cwd: root })
    await expect(gitRunner.resolveGitSelection(root, { env, process: runner })).rejects.toThrow(/yrd\.git.*command/u)
    appendFileSync(join(root, ".git", "config"), "\n[broken\n")
    await expect(gitRunner.resolveGitSelection(root)).rejects.toThrow(/yrd\.git.*cannot read/u)
  })

  it.each([0, 1])("bounds bootstrap and refuses incomplete settlement even with native exit %i", async (exitCode) => {
    const root = temporaryRoot("selection-settlement")
    await gitIn(root)(["init", "-q", "-b", "main"])
    await using runner = createProcess({ cwd: root })
    let calls = 0
    const process = {
      run: async (request: Parameters<typeof runner.run>[0]) => {
        calls += 1
        expect(request.timeoutMs).toBeGreaterThan(0)
        return { ...(await runner.run(request)), exitCode, signal: "SIGTERM" as const }
      },
    }
    await expect(gitRunner.resolveGitSelection(root, { process })).rejects.toThrow(/did not settle completely/u)
    expect(calls).toBe(1)
  })

  // D3/T2/T3: the native exit tests have no separate descriptor and cannot
  // distinguish a semantic refusal or malformed protocol from native exit 1.
  // A successful ref read with no object is also an error, never absence;
  // only a clean exit 1 with both streams empty establishes absence. The
  // diagnostic-output row previously hid a corrupt ref behind the same exit.
  it.each([
    ["success", 0, undefined, false],
    ["empty ref", 0, undefined, true],
    ["native absence", 1, undefined, true],
    ["native failure", 1, undefined, false],
    ["waiting", 1, "waiting", false],
    ["rejected", 1, "rejected", false],
    ["unjudged", 1, "unjudged", false],
  ] as const)("retains invocation evidence for a selected producer: %s", async (_name, exit, refusal, empty) => {
    const root = temporaryRoot("protocol-result")
    const stdout = empty ? [] : [111, 117, 116, 0, 255, 10]
    const stderr = empty ? [] : [101, 114, 114, 0, 254, 10]
    const executable = protocolExecutable(
      root,
      `
      frame({version:1, token, ready:true});
      writeSync(1, Buffer.from(${JSON.stringify(stdout)}));
      writeSync(2, Buffer.from(${JSON.stringify(stderr)}));
      ${refusal === undefined ? "" : `frame({version:1, token, refusal:${JSON.stringify(refusal)}, message:"  complete\\nhuman text  "});`}
      closeSync(3); process.exit(${exit});
    `,
    )
    await using runner = createProcess({ cwd: root })
    const git = gitIn(root, runner, { executable, contract: "root-v1", scope: "local", origin: "file:.git/config" })
    const outcome = await git(["status"], "ordinary input").catch((error: unknown) => error)
    if (exit === 0) expect(outcome).toBe(empty ? "" : "out\0�\n")
    else expect(outcome).toBeInstanceOf(gitRunner.GitExit)
    const evidence = git.lastInvocation
    expect(Array.from(evidence?.result?.rawOutput?.stdout.head ?? [])).toEqual(stdout)
    expect(Array.from(evidence?.result?.rawOutput?.stderr.head ?? [])).toEqual(stderr)
    expect(evidence?.protocol).toMatchObject({ ready: true })
    expect(evidence?.failure).toBeUndefined()
    expect(evidence?.protocol?.refusal?.kind).toBe(refusal)
    if (refusal !== undefined) expect(evidence?.protocol?.refusal?.message).toBe("  complete\nhuman text  ")
    expect(evidence?.selection?.executable).toBe(executable)
    expect(evidence?.result?.extraStdio?.eof).toBe(true)
    if (outcome instanceof gitRunner.GitExit) expect(outcome.evidence).toBe(evidence)
    // Diagnostics and generic refusals must reach the caller, even with exit 1.
    if (refusal === undefined && exit === 1) {
      if (empty) await expect(gitRunner.refAt(git, "missing")).resolves.toBeUndefined()
      else await expect(gitRunner.refAt(git, "missing")).rejects.toThrow(/err/u)
    }
    if (refusal !== undefined) await expect(gitRunner.refAt(git, "missing")).rejects.toThrow(/complete\nhuman text/u)
    if (empty && exit === 0) {
      await expect(gitRunner.refAt(git, "refs/heads/missing")).rejects.toThrow(
        /rev-parse --verify --quiet refs\/heads\/missing\^\{commit\}.*empty/u,
      )
    }
  })

  it.each([
    ["missing ready", "", "missing ready"],
    [
      "unknown refusal",
      'frame({version:1,token,ready:true}); frame({version:1,token,refusal:"later",message:"opaque"});',
      "unknown refusal",
    ],
    ["wrong token", 'frame({version:1,token:"wrong",ready:true});', "token"],
    ["duplicate ready", "frame({version:1,token,ready:true}); frame({version:1,token,ready:true});", "duplicate"],
    ["unknown field", 'frame({version:1,token,ready:true,child:"secret"});', "fields"],
    ["incomplete frame", 'writeSync(3,Buffer.from("{"));', "incomplete"],
    ["invalid UTF-8", "writeSync(3,Buffer.from([255,10]));", "UTF-8"],
    ["refusal before ready", 'frame({version:1,token,refusal:"waiting",message:"opaque"});', "before ready"],
    [
      "duplicate refusal",
      'frame({version:1,token,ready:true}); frame({version:1,token,refusal:"waiting",message:"opaque"}); frame({version:1,token,refusal:"waiting",message:"opaque"});',
      "duplicate",
    ],
  ])("keeps %s visible instead of interpreting exit 1 as an absent ref", async (_name, body, reason) => {
    const root = temporaryRoot("protocol-invalid")
    const executable = protocolExecutable(root, `${body} closeSync(3); process.exit(1);`)
    await using runner = createProcess({ cwd: root, killGraceMs: 20 })
    const git = gitIn(root, runner, { executable, contract: "root-v1", scope: "local", origin: "fixture" })
    await expect(gitRunner.refAt(git, "missing")).rejects.toThrow(reason)
    expect(git.lastInvocation?.failure).toContain(reason)
  })

  it("rejects refusal with exit zero and a would-be refusal after abnormal settlement", async () => {
    const root = temporaryRoot("protocol-settlement")
    const executable = protocolExecutable(
      root,
      'frame({version:1,token,ready:true}); frame({version:1,token,refusal:"waiting",message:"opaque"}); closeSync(3); process.exit(0);',
    )
    await using runner = createProcess({ cwd: root })
    const selection = { executable, contract: "root-v1", scope: "local", origin: "fixture" } as const
    const git = gitIn(root, runner, selection)
    await expect(git(["status"])).rejects.toThrow("refusal with exit 0")
    const abnormal = gitIn(
      root,
      { run: async (request) => ({ ...(await runner.run(request)), signal: "SIGTERM", exitCode: 1 }) },
      selection,
    )
    await expect(gitRunner.refAt(abnormal, "missing")).rejects.toThrow("settle completely")
    expect(abnormal.lastInvocation?.protocol?.refusal?.kind).toBe("waiting")
    expect(abnormal.lastInvocation?.failure).toContain("settle completely")
  })

  it("bounds a missing readiness acknowledgement through the existing Process cancellation", async () => {
    const root = temporaryRoot("protocol-ready-deadline")
    const executable = protocolExecutable(root, "await Bun.sleep(60_000);")
    await using runner = createProcess({ cwd: root, killGraceMs: 20 })
    let defaultBound: number | undefined
    const git = gitIn(
      root,
      {
        run: (request) => {
          defaultBound = request.timeoutMs
          return runner.run(request)
        },
      },
      { executable, contract: "root-v1", scope: "local", origin: "fixture" },
    )
    await expect(git(["status"])).rejects.toThrow("missing ready after 5000 ms")
    expect(defaultBound).toBe(300_000)
    expect(git.lastInvocation?.protocol?.ready).toBe(false)
    expect(git.lastInvocation?.result?.signal).not.toBeNull()
  }, 15_000)

  it("retains a shorter total deadline and never accepts a refusal from the timed-out process", async () => {
    const root = temporaryRoot("protocol-total-deadline")
    const executable = protocolExecutable(
      root,
      'frame({version:1,token,ready:true}); frame({version:1,token,refusal:"waiting",message:"not a completed outcome"}); await Bun.sleep(60_000);',
    )
    await using runner = createProcess({ cwd: root, killGraceMs: 20 })
    const git = gitIn(
      root,
      runner,
      { executable, contract: "root-v1", scope: "local", origin: "fixture" },
      { timeoutMs: 500 },
    )
    await expect(gitRunner.refAt(git, "missing")).rejects.toThrow("settle completely")
    expect(git.lastInvocation?.result?.timedOut).toBe(true)
    expect(git.lastInvocation?.protocol?.refusal?.kind).toBe("waiting")
  })

  // Addendum 2: the existing display log decodes bytes and cannot prove raw
  // evidence survives truncation or that completed paths were actually closed.
  it("keeps complete raw run artifacts when the display capture has a gap", async () => {
    const root = temporaryRoot("raw-log")
    const executable = protocolExecutable(
      root,
      "frame({version:1,token,ready:true}); writeSync(1,Buffer.from([0,255,1,2,3,4,5,6])); writeSync(2,Buffer.from([0,254,9,8,7,6,5,4])); closeSync(3); process.exit(0);",
    )
    const log = openLog(join(root, "logs"))
    await using runner = createProcess({ cwd: root, maxOutputBytes: 4 })
    const git = gitIn(
      root,
      runner,
      { executable, contract: "root-v1", scope: "local", origin: "fixture" },
      {
        openOutput: log.openGitOutput,
        onInvocation: log.writeGitInvocation,
      },
    )
    // The truncation is the point of this test, so it owns the two warnings the
    // process layer logs for it (stdout and stderr) instead of leaking them.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await expect(git(["status"])).rejects.toThrow("capture is incomplete")
      const warned = warn.mock.calls.map((call) => call.map(String).join(" "))
      expect(warned).toHaveLength(2)
      for (const line of warned) expect(line).toContain("produced more output than Yrd captures")
    } finally {
      warn.mockRestore()
    }
    const artifacts = git.lastInvocation?.artifacts
    expect(artifacts?.complete).toBe(true)
    if (artifacts === undefined) throw new Error("Missing raw artifact paths")
    expect([...readFileSync(artifacts.stdout)]).toEqual([0, 255, 1, 2, 3, 4, 5, 6])
    expect([...readFileSync(artifacts.stderr)]).toEqual([0, 254, 9, 8, 7, 6, 5, 4])
    const rows = readRunLog(join(root, "logs"), log.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: "git", executable, contract: "root-v1", complete: true })
    const metadata = JSON.parse(readFileSync(String(rows[0]?.evidence), "utf8")) as {
      result: { outputTruncation: readonly unknown[]; extraStdio: { bytesBase64: string } }
      protocol: { ready: boolean }
    }
    expect(metadata.result.outputTruncation).toHaveLength(2)
    expect(metadata.protocol.ready).toBe(true)
    expect(Buffer.from(metadata.result.extraStdio.bytesBase64, "base64").toString()).toContain('"ready":true')
  })

  it.each(["write", "close"] as const)(
    "keeps a raw sink %s failure loud and its artifacts incomplete",
    async (phase) => {
      const root = temporaryRoot("raw-sink-failure")
      const log = openLog(join(root, "logs"))
      const git = gitIn(root, undefined, undefined, {
        openOutput: (invocation) => {
          const sink = log.openGitOutput(invocation)
          return {
            ...sink,
            onOutput: (output) => {
              if (phase === "write") throw new Error("fixture raw write failure")
              sink.onOutput(output)
            },
            close: (outcome) => {
              sink.close(outcome)
              if (phase === "close") throw new Error("fixture raw close failure")
              return { kept: true, stdoutBytes: 0, stderrBytes: 0 }
            },
          }
        },
        onInvocation: log.writeGitInvocation,
      })
      await expect(git(["--version"])).rejects.toThrow(`fixture raw ${phase} failure`)
      expect(git.lastInvocation?.artifacts?.complete).toBe(false)
      expect(readRunLog(join(root, "logs"), log.id)[0]).toMatchObject({ kind: "git", complete: false })
    },
  )

  it("preserves the settled Git failure when publishing its evidence fails", async () => {
    // `git rev-parse HEAD` here must fail as "not a git repository". A temporary directory is only
    // outside one when TMPDIR is, so this row takes a directory a helper proved is outside any (28434).
    const root = outsideRepositoryRoot("yrd-git-runner-raw-publication-failure-")
    const log = openLog(join(root, "logs"))
    let metadata = ""
    const git = gitIn(root, undefined, undefined, {
      openOutput: (invocation) => {
        const sink = log.openGitOutput(invocation)
        metadata = `${sink.stdout}.json`
        writeFileSync(metadata, "existing evidence", { flag: "wx" })
        return sink
      },
      onInvocation: log.writeGitInvocation,
    })
    const error = await git(["rev-parse", "HEAD"]).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(gitRunner.GitExit)
    if (!(error instanceof gitRunner.GitExit)) throw new Error("Expected a GitExit retaining the failed invocation")
    expect(error.exitCode).toBe(128)
    expect(error.evidence?.result?.stderr).toContain("not a git repository")
    expect(error.evidence?.failure).toContain("evidence publication failed")
    expect(error.evidence?.failure).toContain("EEXIST")
    expect(error.message).toContain(error.evidence?.artifacts?.stderr)
    expect(error.evidence).toBe(git.lastInvocation)
    expect(readFileSync(metadata, "utf8")).toBe("existing evidence")
  })

  // P1/T1: only the actual selected binary can prove environment authority,
  // original stdin and native delegation survive the new invocation option.
  it("uses the actual Git Super executable with the native runner's environment and stdin authority", async () => {
    const root = temporaryRoot("actual-selected")
    const native = await gitRunner.resolveGitSelection(root)
    await gitIn(root)(["init", "-q", "-b", "main"])
    const env = {
      ...process.env,
      GIT_DIR: join(root, "wrong-repository"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "probe.authority",
      GIT_CONFIG_VALUE_0: "  kept configuration\nsecond line  ",
      GIT_AUTHOR_NAME: "invocation author",
      GIT_AUTHOR_EMAIL: "invocation@example.test",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00+0000",
    }
    const plain = gitIn(root, undefined, native, { env })
    const selected = gitIn(
      root,
      undefined,
      {
        executable: join(gitSuperBin, "git-super"),
        contract: "root-v1",
        scope: "local",
        origin: "actual binary fixture",
      },
      { env },
    )
    for (const args of [
      ["rev-parse", "--git-dir"],
      ["config", "--get", "probe.authority"],
      ["var", "GIT_AUTHOR_IDENT"],
    ]) {
      expect(await selected(args)).toBe(await plain(args))
      expect(selected.lastInvocation?.protocol).toMatchObject({ ready: true })
      expect(selected.lastInvocation?.failure).toBeUndefined()
    }
    expect(await selected(["hash-object", "--stdin"], "input\0with whitespace\n")).toBe(
      await plain(["hash-object", "--stdin"], "input\0with whitespace\n"),
    )
    expect(await selected(["config", "--get", "probe.authority"])).toBe("  kept configuration\nsecond line  \n")
  })

  // #33010: the batch scan takes 469-665 s. Its explicit bound must reach the SAME transport, while callers
  // without that option keep 300 s. A CLI-only test cannot observe the ProcessRequest timeout.
  it.each([undefined, 1_200_000])("keeps the default or caller root invocation bound (%s)", async (bound) => {
    const root = temporaryRoot("protocol-bound")
    const executable = protocolExecutable(root, "frame({version:1, token, ready:true}); closeSync(3); process.exit(0);")
    await using process = createProcess({ cwd: root })
    const runner = {
      run: async (request: Parameters<typeof process.run>[0]) => {
        expect(request.timeoutMs).toBe(bound ?? 300_000)
        return process.run(request)
      },
    }
    const git = gitIn(
      root,
      runner,
      { executable, contract: "root-v1", scope: "local", origin: "fixture" },
      bound === undefined ? {} : { rootInvocationTimeoutMs: bound },
    )
    await expect(git(["status"])).resolves.toBe("")
  })

  // D1: the observer has a separate stdin/stdout protocol on the SAME
  // selected executable. Ordinary Git/refusal tests cannot prove this path.
  it.each([
    ["observed", 0, [{ id: "opaque-id", text: "complete producer notice" }]],
    ["changed-during-read", 3, []],
    ["unavailable-transport", 4, []],
    ["invalid", 2, []],
  ] as const)("observes once with a matching %s envelope and complete raw evidence", async (outcome, exit, notices) => {
    const root = temporaryRoot("observation")
    const input = {
      version: 1 as const,
      root: { remote: "https://example.test/owner/root", targetRef: "refs/heads/main", targetOid: "a".repeat(40) },
      checked: [],
      fence: { prefixes: ["refs/yrd/main/"], refs: [] },
    }
    const envelope = { version: 1, outcome, message: "Captured root and selected repositories examined", notices }
    const executable = protocolExecutable(
      root,
      `
      if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["super", "observe", "--protocol=1"])) throw new Error("wrong observer argv");
      if (JSON.stringify(JSON.parse(await Bun.stdin.text())) !== ${JSON.stringify(JSON.stringify(input))}) throw new Error("wrong root input");
      writeSync(1, ${JSON.stringify(JSON.stringify(envelope))});
      writeSync(2, Buffer.from([0, 255, 10]));
      process.exit(${exit});
    `,
      true,
    )
    await using process = createProcess({ cwd: root })
    let calls = 0
    const runner = {
      run: async (request: Parameters<typeof process.run>[0]) => {
        calls++
        expect(request.extraStdio).toBeUndefined()
        expect(request.timeoutMs).toBe(300_000)
        return process.run(request)
      },
    }
    const log = openLog(join(root, "logs"))
    const git = gitIn(
      root,
      runner,
      { executable, contract: "root-v1", scope: "local", origin: "fixture" },
      {
        openOutput: log.openGitOutput,
        onInvocation: log.writeGitInvocation,
      },
    )
    expect(await git.observe(input)).toEqual({ contract: "root-v1", ...envelope })
    expect(calls).toBe(1)
    expect(git.lastInvocation?.protocol).toBeUndefined()
    expect(git.lastInvocation?.artifacts?.complete).toBe(true)
    expect([...readFileSync(git.lastInvocation!.artifacts!.stderr)]).toEqual([0, 255, 10])
    const absent = gitIn(root, runner, { executable, contract: "native", scope: "local", origin: "fixture" })
    expect(await absent.observe(input)).toMatchObject({ contract: "native", notices: [] })
    expect(calls).toBe(1)
  })

  it.each([
    ["mismatched exit", '{"version":1,"outcome":"observed","message":"examined","notices":[]}', 3],
    [
      "notices on failure",
      '{"version":1,"outcome":"invalid","message":"failed","notices":[{"id":"stale","text":"discard"}]}',
      2,
    ],
    ["unknown field", '{"version":1,"outcome":"observed","message":"examined","notices":[],"child":"hidden"}', 0],
    ["blank explanation", '{"version":1,"outcome":"observed","message":"","notices":[]}', 0],
    ["unknown version", '{"version":2,"outcome":"observed","message":"examined","notices":[]}', 0],
    ["invalid UTF-8", "\u00ff", 0],
  ])("keeps %s observer output invalid with its raw evidence", async (_name, stdout, exit) => {
    const root = temporaryRoot("invalid-observation")
    const bytes = stdout === "\u00ff" ? [255] : [...new TextEncoder().encode(stdout)]
    const executable = protocolExecutable(
      root,
      `writeSync(1, Buffer.from(${JSON.stringify(bytes)})); process.exit(${exit});`,
      true,
    )
    const git = gitIn(root, undefined, { executable, contract: "root-v1", scope: "local", origin: "fixture" })
    await expect(
      git.observe({
        version: 1,
        root: { remote: "r", targetRef: "refs/heads/main", targetOid: "a".repeat(40) },
        checked: [],
        fence: { prefixes: [], refs: [] },
      }),
    ).rejects.toThrow(/observation/u)
    expect(git.lastInvocation?.failure).toContain("observation")
    expect(git.lastInvocation?.result?.rawOutput?.stdout.totalBytes).toBe(bytes.length)
  })

  it("never recurses a fetch or a push into submodules, whatever the repository's config says", async () => {
    // A superproject with one submodule whose remote is unreachable, under
    // `submodule.recurse=true` as the root's checkout has it. A plain fetch
    // recurses and fails on the submodule; the runner's fetch does not recurse.
    const root = temporaryRoot("recurse")
    const sub = join(root, "sub")
    const remote = join(root, "remote.git")
    const main = join(root, "main")
    const plain = (cwd: string, args: string[]) =>
      spawnSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8" })
    plain(root, ["init", "-q", "-b", "main", sub])
    plain(sub, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "sub"])
    plain(root, ["init", "-q", "--bare", "-b", "main", remote])
    plain(root, ["init", "-q", "-b", "main", main])
    plain(main, ["submodule", "add", "-q", sub, "sub"])
    plain(main, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "main with sub"])
    plain(main, ["remote", "add", "origin", remote])
    plain(main, ["push", "-q", "origin", "main"])
    plain(main, ["config", "submodule.recurse", "true"])
    plain(main, ["config", "submodule.sub.url", join(root, "gone")])
    plain(main, ["-C", "sub", "remote", "set-url", "origin", join(root, "gone")])
    const control = plain(main, ["fetch", "origin"])
    expect(control.status, `the control fetch was expected to recurse and fail: ${control.stderr}`).not.toBe(0)
    await expect(gitIn(main)(["fetch", "origin"])).resolves.toBe("")
    // The same for a push: the superproject commit moves the gitlink to a commit
    // the submodule's remote does not have. Under `submodule.recurse=true` a
    // plain push recurses on demand into the submodule, whose remote is
    // unreachable, and fails; the runner's push does not recurse.
    plain(join(main, "sub"), [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "sub moved",
    ])
    plain(main, ["add", "sub"])
    plain(main, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "main moves the gitlink"])
    const pushControl = plain(main, ["push", "-q", "origin", "main:refs/heads/control"])
    expect(pushControl.status, `the control push was expected to recurse and fail: ${pushControl.stderr}`).not.toBe(0)
    await expect(gitIn(main)(["push", "-q", "origin", "main:refs/heads/runner"])).resolves.toBe("")
  })

  it("answers for its own repository even when the caller's GIT_DIR points elsewhere", async () => {
    const root = temporaryRoot("gitdir")
    const git = gitIn(root)
    await git(["init", "-q", "-b", "main"])
    process.env.GIT_DIR = join(root, "not-a-repository")
    try {
      expect((await git(["rev-parse", "--git-dir"])).trim()).toBe(".git")
    } finally {
      delete process.env.GIT_DIR
    }
  })
})

function publickeyExecutable(
  root: string,
  failures: number,
  refusal = "git@github.com: Permission denied (publickey).",
): string {
  const executable = join(root, "publickey-producer")
  const calls = join(root, "calls")
  writeFileSync(
    executable,
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync } from "node:fs"
const calls = ${JSON.stringify(calls)}
const attempt = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\\n").length + 1 : 1
appendFileSync(calls, String(attempt) + "\\n")
if (process.env.GIT_SSH_COMMAND?.includes(" -v")) process.stderr.write("debug1: Offering public key: fleet-key\\n")
if (attempt <= ${String(failures)}) {
  process.stderr.write(${JSON.stringify(refusal + "\n")})
  process.exit(128)
}
process.stdout.write("abc123\\trefs/heads/main\\n")
`,
    { mode: 0o700 },
  )
  return executable
}

function legacyPublickeyRepo(
  failures: number,
  refusal = "git@github.com: Permission denied (publickey).",
  sshName = "fixture-ssh",
): { repo: string; ssh: string; calls: string } {
  const root = temporaryRoot("gitomic-publickey")
  const repo = join(root, "client")
  const remote = join(root, "remote.git")
  const git = (cwd: string, args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" })
    if (result.status !== 0) throw new Error(`fixture git ${args.join(" ")} in ${cwd}: ${result.stderr}`)
    return result.stdout.trim()
  }
  git(root, ["init", "-q", "--bare", remote])
  git(root, ["init", "-q", "-b", "main", repo])
  git(repo, ["config", "user.name", "test"])
  git(repo, ["config", "user.email", "test@example.invalid"])
  writeFileSync(join(repo, "file"), "fixture\n")
  git(repo, ["add", "file"])
  git(repo, ["commit", "-q", "-m", "fixture"])
  git(repo, ["push", "-q", remote, "main"])
  const ssh = join(root, sshName)
  const calls = join(root, "ssh-calls")
  writeFileSync(
    ssh,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
case " $* " in *" -v "*) printf 'debug1: Offering public key: fleet-key\\n' >&2 ;; esac
if [ "$(wc -l < ${JSON.stringify(calls)})" -le ${String(failures)} ]; then
  printf '%s\\n' ${JSON.stringify(refusal)} >&2
  exit 255
fi
exec git-upload-pack ${JSON.stringify(remote)}
`,
    { mode: 0o700 },
  )
  return { repo, ssh, calls }
}

/** A selected executable testing the transport, not a substitute Git store. */
function protocolExecutable(root: string, body: string, observation = false): string {
  const path = join(root, "selected-producer")
  writeFileSync(
    path,
    observation
      ? `#!/usr/bin/env bun
import {writeSync} from "node:fs";
${body}
`
      : `#!/usr/bin/env bun
import {writeSync,closeSync} from "node:fs";
if (process.argv[2] !== "--protocol-fd=3") { process.stderr.write("protocol option absent"); process.exit(91); }
const reader = Bun.file(3).stream().getReader();
let input="";
while (!input.includes("\\n")) { const {value,done}=await reader.read(); if(done) throw new Error("no greeting"); input+=new TextDecoder().decode(value); }
reader.releaseLock();
const {token}=JSON.parse(input);
const frame = (row) => writeSync(3,Buffer.from(JSON.stringify(row)+"\\n"));
${body}
`,
    { mode: 0o700 },
  )
  return path
}

describe("offTheTarget", () => {
  async function ancestryRepo(): Promise<{
    git: Awaited<ReturnType<typeof gitIn>>
    root: string
    target: string
    onTarget: string
    offTarget: string
  }> {
    const root = temporaryRoot("off-the-target")
    const git = gitIn(root)
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.email", "t@t"])
    await git(["config", "user.name", "t"])
    writeFileSync(join(root, "f"), "0\n")
    await git(["add", "f"])
    await git(["commit", "-q", "-m", "base"])
    const onTarget = (await git(["rev-parse", "HEAD"])).trim()
    writeFileSync(join(root, "f"), "1\n")
    await git(["add", "f"])
    await git(["commit", "-q", "-m", "target"])
    const target = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "-q", "-b", "side", onTarget])
    writeFileSync(join(root, "f"), "side\n")
    await git(["add", "f"])
    await git(["commit", "-q", "-m", "off"])
    const offTarget = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "-q", "main"])
    return { git, root, target, onTarget, offTarget }
  }

  it("returns only candidate heads not on the target, from one rev-list", async () => {
    const { git, target, onTarget, offTarget } = await ancestryRepo()
    let revList = 0
    let mergeBase = 0
    const counting = async (args: readonly string[], input?: string) => {
      if (args.includes("rev-list")) revList++
      if (args.includes("merge-base")) mergeBase++
      return git(args, input)
    }
    const heads = [onTarget, offTarget, target, onTarget]
    const off = await gitRunner.offTheTarget(counting, heads, target)
    expect([...off].sort()).toEqual([offTarget])
    expect(revList).toBe(1)
    expect(mergeBase).toBe(0)
  })

  it("issues no git when heads is empty", async () => {
    const { git, target } = await ancestryRepo()
    let calls = 0
    const counting = async (args: readonly string[], input?: string) => {
      calls++
      return git(args, input)
    }
    const off = await gitRunner.offTheTarget(counting, [], target)
    expect(off.size).toBe(0)
    expect(calls).toBe(0)
  })

  it("ordinary off-target is false for isAncestor and present in offTheTarget", async () => {
    const { git, target, onTarget, offTarget } = await ancestryRepo()
    expect(await gitRunner.isAncestor(git, onTarget, target)).toBe(true)
    expect(await gitRunner.isAncestor(git, offTarget, target)).toBe(false)
    const off = await gitRunner.offTheTarget(git, [onTarget, offTarget], target)
    expect(off.has(offTarget)).toBe(true)
    expect(off.has(onTarget)).toBe(false)
  })

  it("a missing object is a loud failure, not a silent false", async () => {
    const { git, target, onTarget } = await ancestryRepo()
    const missing = "a".repeat(40)
    await expect(gitRunner.isAncestor(git, missing, target)).rejects.toThrow()
    await expect(gitRunner.offTheTarget(git, [onTarget, missing], target)).rejects.toThrow()
  })
})

// @failure 34744: env close refused clean sync merges whose parents are on main (not ancestors of main), or a
//          relaxation admitted a merge whose tree is not the standard merge of its parents, a unique commit behind a
//          clean tip merge, a conflicted replay, an octopus, a custom merge driver or a failed Git read.
// @level l2 (real Git history); @consumer yrd env close B1/B2 census; @testonly none
describe("reconstructibleFromMain (34744)", () => {
  async function history() {
    const root = temporaryRoot("reconstructible")
    const git = gitIn(root)
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.email", "t@t"])
    await git(["config", "user.name", "t"])
    const head = async () => (await git(["rev-parse", "HEAD"])).trim()
    const write = async (file: string, text: string, message: string) => {
      writeFileSync(join(root, file), text)
      await git(["add", file])
      await git(["commit", "-q", "-m", message])
      return head()
    }
    const base = await write("f", "0\n", "base")
    const baseG = await write("g", "0\n", "base g")
    const y = await write("f", "1\n", "main moves f")
    await git(["checkout", "-q", "-b", "task", baseG])
    const t = await write("g", "task\n", "task moves g")
    await git(["checkout", "-q", "main"])
    await git(["merge", "-q", "--no-ff", "-m", "land task", t])
    const main = await head()
    const detachAt = (at: string) => git(["checkout", "-q", "--detach", at])
    return { git, write, head, detachAt, base, baseG, y, t, main }
  }

  it("rebuilds a verification composition and a sync merge whose parents are on main", async () => {
    const h = await history()
    await h.detachAt(h.y)
    await h.git(["merge", "-q", "--no-ff", "-m", "verify task with main", h.t])
    const composition = await h.head()
    expect(await gitRunner.isAncestor(h.git, composition, h.main)).toBe(false)
    expect(await gitRunner.reconstructibleFromMain(h.git, composition, h.main)).toEqual({
      kind: "reconstructible",
      commits: [{ sha: composition, subject: "verify task with main" }],
    })
    await h.detachAt(h.baseG)
    await h.git(["merge", "-q", "--no-ff", "-m", "sync main", h.main])
    const sync = await h.head()
    expect(await gitRunner.reconstructibleFromMain(h.git, sync, h.main)).toEqual({
      kind: "reconstructible",
      commits: [{ sha: sync, subject: "sync main" }],
    })
    expect(await gitRunner.reconstructibleFromMain(h.git, h.y, h.main)).toEqual({
      kind: "reconstructible",
      commits: [],
    })
  })

  it("refuses an evil merge, and an evil merge or a unique commit behind a clean tip merge", async () => {
    const h = await history()
    await h.detachAt(h.y)
    await h.git(["merge", "-q", "--no-ff", "--no-commit", h.t])
    const evil = await h.write("extra", "authored in the merge\n", "evil merge")
    const tipEvil = await gitRunner.reconstructibleFromMain(h.git, evil, h.main)
    expect(tipEvil.kind === "refused" && tipEvil.reason).toContain(`merge ${evil.slice(0, 12)} records tree`)
    await h.git(["merge", "-q", "--no-ff", "-m", "innocent tip", h.main])
    const behindEvil = await gitRunner.reconstructibleFromMain(h.git, await h.head(), h.main)
    expect(behindEvil.kind === "refused" && behindEvil.reason).toContain(`merge ${evil.slice(0, 12)} records tree`)

    await h.detachAt(h.y)
    const unique = await h.write("u", "unique\n", "unique authored commit")
    await h.git(["merge", "-q", "--no-ff", "-m", "innocent tip", h.main])
    expect(await gitRunner.reconstructibleFromMain(h.git, await h.head(), h.main)).toEqual({
      kind: "refused",
      reason: `${unique.slice(0, 12)} has 1 parent(s); only a two-parent merge can be replayed`,
    })
  })

  it("refuses a conflicted replay, an octopus, a configured merge driver and a failed Git read", async () => {
    const h = await history()
    await h.git(["checkout", "-q", "-b", "clash", h.base])
    const clash = await h.write("f", "clash\n", "clash on f")
    await h.git(["checkout", "-q", "main"])
    await h.git(["merge", "-q", "--no-ff", "--no-commit", clash]).catch(() => undefined)
    const mainResolved = await h.write("f", "main resolution\n", "land clash")
    await h.detachAt(h.y)
    await h.git(["merge", "-q", "--no-ff", "--no-commit", clash]).catch(() => undefined)
    const conflicted = await h.write("f", "another resolution\n", "resolve clash again")
    expect(await gitRunner.reconstructibleFromMain(h.git, conflicted, mainResolved)).toEqual({
      kind: "refused",
      reason: `merge ${conflicted.slice(0, 12)} does not replay: its parents conflict`,
    })

    await h.detachAt(h.baseG)
    await h.git(["merge", "-q", "--no-ff", "-m", "octopus", h.y, h.t])
    const octopus = await h.head()
    expect(await gitRunner.reconstructibleFromMain(h.git, octopus, h.main)).toEqual({
      kind: "refused",
      reason: `${octopus.slice(0, 12)} has 3 parent(s); only a two-parent merge can be replayed`,
    })

    await h.detachAt(h.y)
    await h.git(["merge", "-q", "--no-ff", "-m", "verify task with main", h.t])
    const composition = await h.head()
    await h.git(["config", "merge.custom.driver", "cat %A"])
    const driven = await gitRunner.reconstructibleFromMain(h.git, composition, h.main)
    expect(driven.kind === "refused" && driven.reason).toContain("a merge driver is configured")
    await h.git(["config", "--unset", "merge.custom.driver"])

    const missing = "a".repeat(40)
    const failed = await gitRunner.reconstructibleFromMain(h.git, missing, h.main)
    expect(failed.kind === "refused" && failed.reason).toContain(`git rev-list ${missing.slice(0, 12)}`)
  })

  it("reads a merge-tree exit 1 that carries a diagnostic as a failed read, never as a conflict", async () => {
    const h = await history()
    await h.detachAt(h.y)
    await h.git(["merge", "-q", "--no-ff", "-m", "verify task with main", h.t])
    const composition = await h.head()
    const stderr = "fatal: unable to read tree object"
    const scripted = gitIn(
      temporaryRoot("merge-tree-diagnostic"),
      createScriptedProcess({
        result: exitedResult({ exitCode: 1, stderr }),
      }),
    )
    const diagnostic = await scripted(["merge-tree"]).catch((error: unknown) => error)
    expect(diagnostic).toBeInstanceOf(gitRunner.GitExit)
    const failingReplay = async (args: readonly string[], input?: string) => {
      if (args.includes("merge-tree")) throw diagnostic
      return h.git(args, input)
    }
    await expect(gitRunner.mergeTreeWrite(failingReplay, h.y, h.t)).rejects.toBe(diagnostic)
    const result = await gitRunner.reconstructibleFromMain(failingReplay, composition, h.main)
    expect(result.kind === "refused" && result.reason).toContain(`git merge-tree ${h.y.slice(0, 12)}`)
    expect(result.kind === "refused" && result.reason).toContain(stderr)
    expect(result.kind === "refused" && result.reason).not.toContain("conflict")
  })
})

describe("readRemoteCommit on a store with a dangling ref (hh 25051)", () => {
  it("does not recurse into a real child whose remote is broken when submodule.recurse=true", async () => {
    const root = temporaryRoot("gitomic-no-submodule-recursion")
    const childRemote = join(root, "child.git")
    const childWork = join(root, "child-work")
    const parentRemote = join(root, "parent.git")
    const parentWork = join(root, "parent-work")
    const decoyRemote = join(root, "decoy.git")
    const decoyWork = join(root, "decoy-work")
    const reader = join(root, "reader")
    const seed = gitIn(root)

    await seed(["init", "--quiet", "--bare", "--initial-branch=main", childRemote])
    await seed(["clone", "--quiet", childRemote, childWork])
    const child = gitIn(childWork)
    await child(["config", "user.email", "queue@yrd.test"])
    await child(["config", "user.name", "yrd"])
    writeFileSync(join(childWork, "child.txt"), "child\n")
    await child(["add", "child.txt"])
    await child(["commit", "--quiet", "-m", "child"])
    await child(["push", "--quiet", "origin", "main"])

    await seed(["init", "--quiet", "--bare", "--initial-branch=main", parentRemote])
    await seed(["clone", "--quiet", parentRemote, parentWork])
    const parent = gitIn(parentWork)
    await parent(["config", "user.email", "queue@yrd.test"])
    await parent(["config", "user.name", "yrd"])
    await parent(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", childRemote, "child"])
    await parent(["commit", "--quiet", "-m", "parent with child"])
    await parent(["push", "--quiet", "origin", "main"])

    await seed(["-c", "protocol.file.allow=always", "clone", "--quiet", "--recurse-submodules", parentRemote, reader])
    const read = gitIn(reader)
    await read(["config", "submodule.recurse", "true"])
    await gitIn(join(reader, "child"))([
      "remote",
      "set-url",
      "origin",
      join(root, "child-remote-must-not-be-contacted"),
    ])

    await parent(["commit", "--quiet", "--allow-empty", "-m", "parent advanced"])
    await parent(["push", "--quiet", "origin", "main"])
    const advanced = (await parent(["rev-parse", "HEAD"])).trim()

    await seed(["init", "--quiet", "--bare", "--initial-branch=main", decoyRemote])
    await seed(["clone", "--quiet", decoyRemote, decoyWork])
    const decoy = gitIn(decoyWork)
    await decoy(["config", "user.email", "decoy@yrd.test"])
    await decoy(["config", "user.name", "decoy"])
    await decoy(["commit", "--quiet", "--allow-empty", "-m", "different main"])
    await decoy(["push", "--quiet", "origin", "main"])

    const previousGitDir = process.env.GIT_DIR
    process.env.GIT_DIR = join(decoyWork, ".git")
    try {
      await expect(gitRunner.readRemoteCommit(read, "origin", "refs/heads/main")).resolves.toBe(advanced)
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = previousGitDir
    }
  })

  // One packed ref whose object is gone makes every fetch fail with git's "bad
  // object" text, which can name a different ref. The failure must name the
  // dangling ref, its local object, origin's value, and the verified-delete cure.
  it("names each dangling ref with origin's value and the cure, instead of 'probably repo corruption'", async () => {
    const root = temporaryRoot("dangling")
    const origin = join(root, "origin")
    const clone = join(root, "clone")
    const run = (cwd: string, ...args: string[]) => {
      const result = spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      })
      if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`)
      return result.stdout.trim()
    }
    spawnSync("git", ["init", "-q", "-b", "main", origin])
    run(origin, "commit", "-q", "--allow-empty", "-m", "one")
    spawnSync("git", ["clone", "-q", origin, clone])
    const ref = "refs/yrd/main/task/lost@abc"
    const lost = run(clone, "commit-tree", run(clone, "write-tree"), "-p", "HEAD", "-m", "record")
    run(clone, "update-ref", ref, lost)
    run(clone, "pack-refs", "--all")
    const { rmSync } = await import("node:fs")
    rmSync(join(clone, ".git", "objects", lost.slice(0, 2), lost.slice(2)))
    run(origin, "commit", "-q", "--allow-empty", "-m", "two")

    const failure = gitRunner.readRemoteCommit(gitIn(clone), "origin", "refs/heads/main")

    await expect(failure).rejects.toThrow(`${ref} local=${lost} origin=absent object missing locally`)
    await expect(failure).rejects.toThrow(`git update-ref -d ${ref} ${lost}`)
    await expect(failure).rejects.not.toThrow(/probably due to repo corruption/u)
  })

  it("gitSuperExecution preserves raw stderr and heartbeat lines in evidence (25475)", async () => {
    const root = temporaryRoot("git-super-evidence")
    const log = openLog(join(root, "logs"))
    const heartbeat = "git-super push: select-root 0/1 +0ms\ngit-super push: plan 0/1 +10000ms\n"
    const heartbeatProcess = createScriptedProcess({
      output: ['{"state":"updated"}\n', { stream: "stderr", chunk: new TextEncoder().encode(heartbeat) }],
      result: exitedResult({ stdout: '{"state":"updated"}', stderr: heartbeat }),
    })
    const result = await gitSuperExecution(
      {
        process: heartbeatProcess,
        gitOptions: {
          openOutput: log.openGitOutput,
          onInvocation: log.writeGitInvocation,
        },
      },
      root,
      ["push", "--recurse-submodules=only", "origin", "main"],
    )
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe(heartbeat)

    const rows = readRunLog(join(root, "logs"), log.id)
    const pushRow = rows.find((r) => r.kind === "git" && Array.isArray(r.args) && r.args.includes("push"))
    expect(pushRow).toBeDefined()
    expect(typeof pushRow!.evidence).toBe("string")

    const evidence = JSON.parse(readFileSync(String(pushRow!.evidence), "utf8")) as {
      artifacts: { stdout: string; stderr: string }
    }
    expect(existsSync(evidence.artifacts.stderr)).toBe(true)
    expect(readFileSync(evidence.artifacts.stderr, "utf8")).toBe(heartbeat)
  })

  it("gitSuperExecution logs publication failure loudly rather than throwing after a successful push (25517)", async () => {
    const root = temporaryRoot("gse-pub-failure")
    const log = openLog(join(root, "logs"))
    const pushedProcess = createScriptedProcess({
      output: ['{"state":"updated"}\n'],
      result: exitedResult({ stdout: '{"state":"updated"}' }),
    })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const result = await gitSuperExecution(
        {
          process: pushedProcess,
          gitOptions: {
            openOutput: log.openGitOutput,
            onInvocation: () => {
              throw new Error("disk full while writing evidence")
            },
          },
        },
        root,
        ["push", "--recurse-submodules=only", "origin", "main"],
      )
      expect(result.exitCode).toBe(0)
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/Git evidence publication failed: Error: disk full while writing evidence/),
      )
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/raw stdout: .*1\.stdout\.bin; raw stderr: .*1\.stderr\.bin/),
      )
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("gitSuperExecution records a timed-out push as incomplete and throws (25517)", async () => {
    const root = temporaryRoot("gse-timeout")
    const log = openLog(join(root, "logs"))
    // A killed child still reports a numeric exit code (the Process type allows no null); 137 is SIGKILL's.
    const timedOutProcess = createScriptedProcess({
      result: {
        durationMs: 5000,
        exitCode: 137,
        signal: "SIGKILL",
        timedOut: true,
        stdout: "",
        stderr: "timed out waiting for lock\n",
      },
    })
    let handedInvocation: gitRunner.GitInvocation | undefined
    await expect(
      gitSuperExecution(
        {
          process: timedOutProcess,
          gitOptions: {
            openOutput: log.openGitOutput,
            onInvocation: (inv) => {
              handedInvocation = inv
            },
          },
        },
        root,
        ["push", "--recurse-submodules=only", "origin", "main"],
      ),
    ).rejects.toThrow(/did not settle normally/)

    expect(handedInvocation).toBeDefined()
    expect(handedInvocation!.failure).toMatch(/timedOut=true/)
    expect(handedInvocation!.artifacts).toBeDefined()
    expect(handedInvocation!.artifacts!.complete).toBe(false)
  })

  it("gitSuperExecution drops fallback file write and relies on streaming output (25517)", async () => {
    const root = temporaryRoot("gse-no-fallback-write")
    const log = openLog(join(root, "logs"))
    const bufferedProcess = createScriptedProcess({
      result: exitedResult({ stdout: '{"state":"updated"}', stderr: "buffered output not streamed to onOutput" }),
    })
    let handedInvocation: gitRunner.GitInvocation | undefined
    const result = await gitSuperExecution(
      {
        process: bufferedProcess,
        gitOptions: {
          openOutput: log.openGitOutput,
          onInvocation: (inv) => {
            handedInvocation = inv
          },
        },
      },
      root,
      ["push", "--recurse-submodules=only", "origin", "main"],
    )
    expect(result.exitCode).toBe(0)
    expect(handedInvocation).toBeDefined()
    expect(handedInvocation!.artifacts).toBeDefined()
    // The fallback write is dropped: unstreamed runner output is not written into the sink file
    expect(readFileSync(handedInvocation!.artifacts!.stderr, "utf8")).toBe("")
  })
})

it("seamProcess answers for the reference repository's own git dir, and never a path beneath it (28665)", async () => {
  // A linked worktree's common dir sits outside the reference's root, and git-super's removal and
  // registration reads name it. A path BENEATH that common dir is a DIFFERENT repository - submodule
  // git dirs live under `.git/modules/<name>` - so it must be refused rather than answered from the
  // reference checkout, which would reach the wrong repository wherever a request leans on cwd.
  const common = "/fixture/super/.git"
  // A linked worktree's own git dir is `<common>/worktrees/<name>`; its common dir is the shared `.git`.
  const gitFor =
    (name: string): gitRunner.Git =>
    async (args) =>
      args.includes("--git-common-dir")
        ? `${common}\n`
        : args.includes("--absolute-git-dir")
          ? `${common}/worktrees/${name}\n`
          : ""
  const git = gitFor("linked")
  const ran: string[] = []
  const process = gitRunner.seamProcess(git, "/fixture/linked", {
    also: ["/fixture/tree"],
    at: (cwd) => {
      ran.push(cwd)
      return gitFor("tree")
    },
  })

  await expect(process.run({ args: ["worktree", "list"], repo: common })).resolves.toMatchObject({ code: 0 })
  await expect(process.run({ args: ["worktree", "list"], repo: "/fixture/tree" })).resolves.toMatchObject({ code: 0 })
  await expect(process.run({ args: ["worktree", "list"], repo: `${common}/modules/other` })).rejects.toThrow(
    /modules\/other/u,
  )
  await expect(process.run({ args: ["worktree", "list"], repo: "/fixture/elsewhere" })).rejects.toThrow(/elsewhere/u)

  // #42261: a named tree's OWN module store is answered, and run in that store - never in the reference.
  const ownStore = `${common}/worktrees/tree/modules/vendor/dep`
  ran.length = 0
  await expect(process.run({ args: ["rev-parse", "HEAD"], repo: ownStore })).resolves.toMatchObject({ code: 0 })
  expect(ran).toContain(ownStore)
  // Another tree's store is not this run's ground, and stays refused.
  await expect(
    process.run({ args: ["rev-parse", "HEAD"], repo: `${common}/worktrees/someone-else/modules/vendor/dep` }),
  ).rejects.toThrow(/someone-else/u)
})

// @failure #42261 review (@dev/22 88fd7022): a MAIN checkout's own git dir IS the common dir, so treating
// `<git-dir>/modules/` as "own" would answer the stores every worktree shares, in the removal path that reads
// custody and then destroys. The 28665 shape (a root whose git dir is the common dir, outside the root) must
// still refuse `<common>/modules/*`.
it("seamProcess owns no module store for a root whose git dir is the common dir (#42261)", async () => {
  const common = "/fixture/super/.git"
  const main: gitRunner.Git = async (args) =>
    args.includes("--git-common-dir") || args.includes("--absolute-git-dir") ? `${common}\n` : ""
  const process = gitRunner.seamProcess(main, "/fixture/main", { also: ["/fixture/tree"], at: () => main })

  await expect(process.run({ args: ["rev-parse", "HEAD"], repo: `${common}/modules/other` })).rejects.toThrow(
    /modules\/other/u,
  )
})

describe("a captured git invocation keeps its raw output only when something went wrong (hh 38654)", () => {
  const seed = (root: string): void => {
    const init = spawnSync("git", ["init", "--quiet", "--initial-branch=main", root], { encoding: "utf8" })
    if (init.status !== 0) throw new Error(init.stderr)
    writeFileSync(join(root, "a.txt"), "a\n")
    for (const args of [
      ["add", "a.txt"],
      ["-c", "user.email=q@yrd.test", "-c", "user.name=yrd", "commit", "--quiet", "-m", "one"],
    ]) {
      const run = spawnSync("git", args, { cwd: root, encoding: "utf8" })
      if (run.status !== 0) throw new Error(`${args.join(" ")}: ${run.stderr}`)
    }
  }

  it("writes no file for a passing invocation, and its row carries what ran, how it ended and how many bytes", async () => {
    const root = temporaryRoot("raw-policy-pass")
    const repo = join(root, "repo")
    mkdirSync(repo, { recursive: true })
    seed(repo)
    const log = openLog(join(root, "logs"))
    const git = gitIn(repo, undefined, undefined, {
      openOutput: log.openGitOutput,
      onInvocation: log.writeGitInvocation,
    })
    await git(["rev-parse", "--show-toplevel"])
    expect(git.lastInvocation?.artifacts).toBeUndefined()
    expect(git.lastInvocation?.outputBytes?.stdout).toBeGreaterThan(0)
    const rows = readRunLog(join(root, "logs"), log.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      kind: "git",
      args: ["rev-parse", "--show-toplevel"],
      exit: 0,
      output: "not-kept",
      complete: true,
    })
    expect(typeof rows[0]?.ms).toBe("number")
    expect(rows[0]?.stdoutBytes).toBe(git.lastInvocation?.outputBytes?.stdout)
    // The one file the round keeps is the row's own metadata; no raw capture is written at all.
    const kept = readdirSync(join(root, "logs", log.id, "git"))
    expect(kept).toHaveLength(1)
    expect(kept[0]?.endsWith(".json")).toBe(true)
  })

  it("keeps every byte of a failing invocation, so a failure is never harder to debug than before", async () => {
    const root = temporaryRoot("raw-policy-fail")
    const repo = join(root, "repo")
    mkdirSync(repo, { recursive: true })
    seed(repo)
    const log = openLog(join(root, "logs"))
    const git = gitIn(repo, undefined, undefined, {
      openOutput: log.openGitOutput,
      onInvocation: log.writeGitInvocation,
    })
    await expect(git(["cat-file", "-e", "refs/heads/absent"])).rejects.toThrow()
    const artifacts = git.lastInvocation?.artifacts
    if (artifacts === undefined) throw new Error("a failing invocation kept no raw output")
    expect(readFileSync(artifacts.stdout, "utf8").length).toBeGreaterThanOrEqual(0)
    expect(artifacts.complete).toBe(true)
    const rows = readRunLog(join(root, "logs"), log.id)
    expect(rows[0]).toMatchObject({ kind: "git", output: "kept" })
    expect(rows[0]?.stdoutBytes).toBe(git.lastInvocation?.outputBytes?.stdout)
  })
})

// @failure A full clone turned shallow by `git fetch --depth=1` hides merged history, and isAncestor answers "not merged".
// @level l2; @consumer yrd drop / env cleanup landed checks; @testonly none
// 39361: on 2026-11-28 /hh/hightea went shallow this way and merged commits read as unmerged in all its worktrees.
describe("isAncestor in a full clone turned shallow (39361)", () => {
  function fixture(cwd: string, args: readonly string[]): string {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" })
    if (result.status !== 0) throw new Error(`fixture: git ${args.join(" ")} failed: ${result.stderr}`)
    return result.stdout.trim()
  }
  function shallowClone(): { clone: string; older: string; tip: string } {
    const root = temporaryRoot("shallow-39361")
    const origin = join(root, "origin")
    const clone = join(root, "clone")
    mkdirSync(origin, { recursive: true })
    fixture(origin, ["init", "-q", "-b", "main"])
    fixture(origin, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "older"])
    const older = fixture(origin, ["rev-parse", "HEAD"])
    fixture(root, ["clone", "-q", `file://${origin}`, clone])
    fixture(origin, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "tip"])
    const tip = fixture(origin, ["rev-parse", "HEAD"])
    fixture(clone, ["fetch", "-q", "--depth=1", "origin", "main"])
    expect(fixture(clone, ["rev-parse", "--is-shallow-repository"])).toBe("true")
    return { clone, older, tip }
  }

  it("refuses by name instead of answering not-merged", async () => {
    const { clone, older, tip } = shallowClone()
    await expect(gitRunner.isAncestor(gitIn(clone, createProcess()), older, tip)).rejects.toThrow(/shallow/u)
  })

  it("still answers yes inside the shallow boundary", async () => {
    const { clone, tip } = shallowClone()
    await expect(gitRunner.isAncestor(gitIn(clone, createProcess()), tip, tip)).resolves.toBe(true)
  })
})
