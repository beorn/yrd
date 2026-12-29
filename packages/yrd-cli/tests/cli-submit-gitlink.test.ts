/**
 * @failure Local submit claims publication, queue intake drops an authored child,
 *          or queue-owned carrier preparation changes unrelated paths or admits
 *          an unheld, backward or already-open pin.
 * @level   l2 (the public CLI, real bare remotes, real submodules and queue refs)
 * @consumer seats submitting local gitlinks; queue-owned carrier preparation and publication
 * @reach   fs-walk vendor/yrd/packages/yrd-cli/src/**
 * @testonly none
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { shellQuote } from "git-super/shell-command"
import { afterAll, describe, expect, it, vi } from "vitest"
import { safeRemoveSync } from "removely"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY, useFixtureService } from "./support/yrd-entry.ts"
import { resolveQueueLocation, resolveQueueWorkdir } from "../src/queue-location.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import {
  createEventStore,
  freshWorktree,
  importSubmitIntent,
  preparePinCarrier,
  prepareSubmit,
  inspectSubmitAtHead,
  listQueueIntents,
  readQueueIntent,
  stageQueueIntent,
  withdraw,
  writeQueueIntent,
  readRunLog,
  readStatus,
  submit,
  type SubmitIntent,
} from "@yrd/queue-core"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))
useFixtureService()

const roots: string[] = []
const gitConfigKeys = [
  "GIT_CONFIG_COUNT",
  ...[0, 1, 2, 3].flatMap((index) => [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`]),
] as const
const priorGitConfig = new Map(gitConfigKeys.map((key) => [key, process.env[key]]))
afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true })
  }
  for (const key of gitConfigKeys) {
    const prior = priorGitConfig.get(key)
    if (prior === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = prior
    }
  }
})

type World = Readonly<{
  root: string
  remote: string
  work: string
  base: string
  components: readonly Readonly<{
    path: string
    remote: string
    work: string
    old: string
    held: string
    unheld: string
  }>[]
}>

async function yrd(
  work: string,
  ...args: string[]
): Promise<
  Readonly<{
    exitCode: YrdCliExitCode
    stdout: string
    stderr: string
    report: string
  }>
> {
  let stdout = ""
  let stderr = ""
  const io: YrdCliIO = {
    localBranchProtections: null,
    // hh 42762: the merge gate's own verdict reader, standing in: every submitted id is a GO for the head.
    readPublicationVerdict: async (_id: string, head: string) => ({
      kind: "go" as const,
      journalPath: "/test/tribe.db",
      approvedHead: head,
    }),
    color: false,
    cwd: work,
    stdout: (text) => {
      stdout += text
    },
    stderr: (text) => {
      stderr += text
    },
  }
  const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], io)
  return { exitCode, stdout, stderr, report: `yrd ${args.join(" ")} exited ${exitCode}\n${stdout}\n${stderr}` }
}

async function identity(work: string): Promise<void> {
  const git = gitIn(work)
  await git(["config", "user.email", "pin-submit@yrd.test"])
  await git(["config", "user.name", "yrd"])
}

async function world(holdLanding = false): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-pin-submit-"))
  roots.push(root)
  // Git Super's pin admission requires hosted ownership. Transport the hosted
  // identities into this fixture's bare repositories with Git's own rewrite.
  process.env.GIT_CONFIG_COUNT = "4"
  process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
  process.env.GIT_CONFIG_VALUE_0 = "always"
  for (const [index, name] of ["one", "two", "root"].entries()) {
    process.env[`GIT_CONFIG_KEY_${index + 1}`] = `url.${join(root, `${name}.git`)}.insteadOf`
    process.env[`GIT_CONFIG_VALUE_${index + 1}`] = `https://git-super.test/owned/${name}.git`
  }
  const seed = gitIn(root)
  const components: { path: string; remote: string; work: string; old: string; held: string; unheld: string }[] = []
  for (const name of ["one", "two"]) {
    const remote = join(root, `${name}.git`)
    const work = join(root, `${name}-work`)
    await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
    await seed(["clone", "--quiet", remote, work])
    await identity(work)
    const git = gitIn(work)
    await git(["remote", "set-url", "origin", `https://git-super.test/owned/${name}.git`])
    await git(["checkout", "--quiet", "-b", "main"])
    writeFileSync(join(work, `${name}.txt`), "old\n")
    await git(["add", "."])
    await git(["commit", "--quiet", "-m", `${name}: old`])
    const old = (await git(["rev-parse", "HEAD"])).trim()
    await git(["push", "--quiet", "origin", "main"])
    await git(["push", "--quiet", "origin", `${old}:refs/git-super/pins/${old}`])
    components.push({
      path: `vendor/${name}`,
      remote: `https://git-super.test/owned/${name}.git`,
      work,
      old,
      held: "",
      unheld: "",
    })
  }

  const remote = join(root, "root.git")
  const work = join(root, "root-work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  await identity(work)
  const git = gitIn(work)
  await git(["remote", "set-url", "origin", "https://git-super.test/owned/root.git"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(
    join(work, ".yrd.yml"),
    `checks:\n  - verify:\n      run: test -f ${holdLanding ? shellQuote(join(root, "allow-landing")) : ".yrd.yml"}\n`,
  )
  writeFileSync(join(work, "root.txt"), "untouched\n")
  for (const component of components) {
    await git(["submodule", "add", "--quiet", component.remote, component.path])
  }
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "root with two components"])
  const base = (await git(["rev-parse", "HEAD"])).trim()
  await git(["push", "--quiet", "origin", "main"])
  await git(["remote", "set-head", "origin", "main"])
  await birthEventQueue(work, "main", { localStore: false })

  // The root still records `old`; each declared component remote holds `held`.
  // `unheld` exists in a local checkout only, so local object presence cannot
  // substitute for the component remote's admission witness.
  for (const component of components) {
    const child = gitIn(component.work)
    writeFileSync(join(component.work, component.path.endsWith("one") ? "one.txt" : "two.txt"), "held\n")
    await child(["commit", "--quiet", "-am", "held"])
    component.held = (await child(["rev-parse", "HEAD"])).trim()
    await child(["push", "--quiet", "origin", "main"])
    await child(["push", "--quiet", "origin", `${component.held}:refs/git-super/pins/${component.held}`])
    writeFileSync(join(component.work, component.path.endsWith("one") ? "one.txt" : "two.txt"), "unheld\n")
    const unheld =
      component.path === "vendor/one"
        ? gitIn(component.work, undefined, undefined, {
            author: { name: "yrd-detached-pin", email: "detached-pin@yrd.test" },
          })
        : child
    await unheld(["commit", "--quiet", "-am", "unheld"])
    component.unheld = (await child(["rev-parse", "HEAD"])).trim()
  }
  mkdirSync(join(root, "queue"), { recursive: true })
  return { root, remote, work, base, components }
}

// An empty prefix list asks Git for every ref, for journeys that must retain unrelated heads too.
const refs = async (remote: string, prefixes: readonly string[] = ["refs/heads/pin", "refs/yrd"]): Promise<string> =>
  gitIn(remote)(["for-each-ref", "--format=%(refname) %(objectname)", ...prefixes])

const remoteHead = async (remote: string, branch: string): Promise<string> =>
  (await gitIn(remote)(["rev-parse", `refs/heads/${branch}`])).trim()

type LocalReceipt = SubmitIntent & Readonly<{ requested: true; id: string; file: string }>

/** Move a request path out of withdraw-requests (beside it, in state/yrd), so no reader lists it; nothing is deleted. */
function moveOutOfRequests(path: string): void {
  if (!existsSync(path)) return
  const requests = basename(dirname(path)) === "withdraw-requests" ? dirname(path) : dirname(dirname(path))
  renameSync(path, join(dirname(requests), `test-moved-${basename(path)}-${String(Date.now())}`))
}

const settlement = (receipt: LocalReceipt) =>
  readQueueIntent(join(dirname(receipt.file), ".settled", basename(receipt.file)))

async function requestLocal(w: World, branch: string, authorPath = w.work, review?: string): Promise<LocalReceipt> {
  const before = await Promise.all(
    [w.remote, ...w.components.map((row) => join(w.root, `${basename(row.path)}.git`))].map((repo) => refs(repo, [])),
  )
  const requested = await yrd(
    authorPath,
    "submit",
    branch,
    "--queue",
    "main",
    "--issue",
    "25804",
    "--submitter",
    "fixture",
    ...(review === undefined ? [] : ["--cto-verdict", review]),
    "--json",
  )
  expect(requested.exitCode, requested.report).toBe(0)
  const receipt = JSON.parse(requested.stdout) as LocalReceipt
  expect(receipt).toMatchObject({
    requested: true,
    branch,
    authorPath,
    head: (await gitIn(authorPath)(["rev-parse", `refs/heads/${branch}`])).trim(),
  })
  expect(receipt).not.toHaveProperty("opened")
  expect(
    await Promise.all(
      [w.remote, ...w.components.map((row) => join(w.root, `${basename(row.path)}.git`))].map((repo) => refs(repo, [])),
    ),
  ).toEqual(before)
  return receipt
}

async function queueOwned(w: World, queue = "main") {
  const location = await resolveQueueLocation(w.work, queue, process.env, "queue")
  return { ...location, git: gitIn(location.repo), target: { remote: "origin", branch: queue } }
}

async function prepareCarrier(w: World, pins: readonly { path: string; sha: string }[], queue = "main") {
  const owned = await queueOwned(w, queue)
  const prepared = await preparePinCarrier({ ...owned, issue: "25804", pins, env: process.env })
  return { ...prepared, owned }
}

async function authorPins(w: World, branch: string, pins: World["components"] = w.components.slice(0, 1)) {
  const git = gitIn(w.work)
  await git(["checkout", "--quiet", "-b", branch])
  for (const pin of pins) {
    const child = gitIn(join(w.work, pin.path))
    await child(["fetch", "--quiet", pin.work, pin.unheld])
    await child(["checkout", "--quiet", "--detach", pin.unheld])
  }
  await git(["add", ...pins.map((pin) => pin.path)])
  await git(["commit", "--quiet", "-m", "local component carrier\n\nRefs: 25804"])
  return (await git(["rev-parse", "HEAD"])).trim()
}

/** @failure Removing seat-side --prepare must not strand a locally authored component pin.
 * @level l2 @consumer queue import of ordinary local root carriers; prior tests start with remote-held child refs.
 */
it.each(["present", "beside a branchless store", "missing", "reparked", "with a key", "not judged"] as const)(
  "imports an unpublished child from the local carrier author (%s)",
  async (source) => {
    const w = await world()
    const component = w.components[0]!
    const authorChild = join(w.work, component.path)
    const child = gitIn(authorChild)
    await child(["fetch", "--quiet", component.work, component.unheld])
    await child(["checkout", "--quiet", "--detach", component.unheld])
    const root = gitIn(w.work)
    await root(["checkout", "--quiet", "-b", "task/local-component"])
    await root(["add", component.path])
    await root(["commit", "--quiet", "-m", "local component carrier"])
    const head = (await root(["rev-parse", "HEAD"])).trim()
    const queuePath = join(w.root, "queue-import")
    await root(["clone", "--quiet", w.remote, queuePath])
    await identity(queuePath)
    const queue = gitIn(queuePath)
    await queue(["remote", "set-url", "origin", "https://git-super.test/owned/root.git"])
    const intent = {
      intent: "submit" as const,
      queue: "main",
      branch: "task/local-component",
      head,
      authorPath: w.work,
      submitter: "@dev/2",
      uid: process.getuid!(),
      at: new Date().toISOString(),
    }
    if (source === "beside a branchless store") {
      const other = w.components[1]!
      await queue(["init", "--quiet", join(queuePath, other.path)])
      await gitIn(join(queuePath, other.path))(["remote", "add", "origin", other.remote])
    }
    if (source === "missing") {
      // Remove only the fixture's source checkout; its objects remain elsewhere but are not the requested source.
      safeRemoveSync(authorChild, { within: w.root })
    } else if (source === "reparked") {
      // The author committed the pin, then parked that checkout elsewhere. HEAD is not the
      // pin but the object is there, so the import must resolve the object instead of
      // demanding the checkout move (the shared-main km outage of 2026-12-08 07:13Z).
      await child(["checkout", "--quiet", "--detach", component.old])
    }
    if (source === "missing") {
      await expect(importSubmitIntent(queue, queuePath, intent, w.base)).rejects.toThrow(
        `${component.path}: head ${component.unheld} not found at ${authorChild}`,
      )
      expect(await refs(join(w.root, "one.git"), [`refs/git-super/pins/${component.unheld}`])).toBe("")
      return
    }
    if (source === "with a key" || source === "not judged") {
      const [exit, why] = source === "with a key" ? [1, "exit 1"] : [2, "could not judge"]
      const readable = `git log -1 "$YRD_BASE_SHA" && git log -1 "$YRD_CANDIDATE_SHA" && git -C ${component.path} log -1 ${component.unheld}`
      const keyCheck = {
        run: `${readable} && echo "a.ts:2 holds a key"; exit ${String(exit)}`,
        logDir: join(w.root, "looked"),
        tmpdir: join(w.root, "tmp"),
      }
      await expect(importSubmitIntent(queue, queuePath, intent, w.base, { keyCheck })).rejects.toThrow(
        new RegExp(`key-check did not pass .*${why}\\); this submit pushed nothing[^]*a.ts:2 holds a key`, "u"),
      )
      expect(await refs(join(w.root, "one.git"), [`refs/git-super/pins/${component.unheld}`])).toBe("")
      return
    }
    await importSubmitIntent(queue, queuePath, intent, w.base)
    expect(await refs(join(w.root, "one.git"), [`refs/git-super/pins/${component.unheld}`])).toContain(component.unheld)
    await submit(queue, "origin", {
      branch: intent.branch,
      head,
      target: { remote: "origin", branch: "main" },
      submitter: intent.submitter,
    })
    expect(
      (await readStatus(createEventStore(queuePath, "origin", queue.selection), "main", intent.branch)).status,
    ).toBe("queued")
    expect((await gitIn(join(queuePath, component.path))(["cat-file", "-t", component.unheld])).trim()).toBe("commit")
  },
)

/**
 * @failure A native root landing leaves a topic author behind, deletes an unrelated equal-tip ref,
 *          or retires a component target/default branch after its checkout detaches.
 * @level l3
 * @consumer automatic custody-first component retirement after ordinary submit
 * Existing pin-only carriers have no attached author ref; manual component drop does not exercise the landing call.
 */
it.each(["topic", "main", "default", "new-default"] as const)(
  "preserves protected component refs or retires the actual topic after native landing (%s)",
  async (mode) => {
    const w = await world(true)
    const git = gitIn(w.work)
    // Run from another native checkout: its same component path is not the author store.
    const queueClient = join(w.root, "queue-client")
    await freshWorktree(git, w.work, w.base, queueClient, { selection: git.selection })
    const rootBranch = "task/root-delivery"
    const authorBranch = mode === "main" ? "main" : mode === "default" ? "release/stable" : "topic/component-author"
    const child = join(w.work, "vendor/one")
    const childGit = gitIn(child)
    await git(["checkout", "--quiet", "-b", rootBranch])
    await identity(child)
    await childGit(["fetch", "--quiet", "origin", "main"])
    if (mode === "main") {
      await childGit(["checkout", "--quiet", "main"])
      await childGit(["merge", "--ff-only", "FETCH_HEAD"])
    } else {
      await childGit(["checkout", "--quiet", "-b", authorBranch, "FETCH_HEAD"])
    }
    writeFileSync(join(child, "one.txt"), "authored component\n")
    await childGit(["commit", "--quiet", "-am", "component work"])
    const tip = (await childGit(["rev-parse", "HEAD"])).trim()
    const componentRemote = gitIn(join(w.root, "one.git"))
    if (mode === "default") {
      await childGit(["push", "--quiet", "origin", authorBranch])
      await componentRemote(["symbolic-ref", "HEAD", `refs/heads/${authorBranch}`])
    }
    await childGit(["branch", "unrelated/same-tip", tip])
    const untouched = gitIn(join(w.work, "vendor/two"))
    await untouched(["fetch", "--quiet", "--no-recurse-submodules", child, tip])
    const untouchedTip = mode === "main" ? (await untouched(["rev-parse", "refs/heads/main"])).trim() : tip
    if (mode !== "main") {
      await untouched(["branch", authorBranch, untouchedTip])
    }
    await git(["add", "vendor/one"])
    await git(["commit", "--quiet", "-m", "deliver component\n\nRefs: 25804"])
    const submitted = await yrd(w.work, "submit", "--submitter", "fixture", "--json")
    expect(submitted.exitCode, submitted.report).toBe(0)
    const request = JSON.parse(submitted.stdout) as LocalReceipt
    expect(request).toMatchObject({ requested: true, branch: rootBranch })
    expect(await refs(w.remote)).not.toContain(rootBranch)
    const consumed = await yrd(queueClient, "queue", "run", "--queue", "main", "--json")
    expect(settlement(request)).toMatchObject({ outcome: { kind: "submitted" } })
    expect((await childGit(["symbolic-ref", "--short", "HEAD"])).trim()).toBe(authorBranch)
    expect((await childGit(["rev-parse", "HEAD"])).trim()).toBe(tip)
    const location = await resolveQueueLocation(w.work, "main", process.env, "queue")
    const state = await readStatus(createEventStore(location.repo, "origin", git.selection), "main", rootBranch)
    if (mode === "main" || mode === "default") {
      expect(state.componentAuthors ?? []).toEqual([])
      expect(consumed.stderr).toContain("protected component")
    } else {
      expect(state.componentAuthors).toEqual([{ path: "vendor/one", branch: authorBranch, tip }])
    }
    // Already-recorded author metadata must remain safe when the remote default changes after submit.
    if (mode === "new-default") {
      // Give the retirement caller real main custody, so an unrelated ancestry hold cannot hide the defect.
      await childGit(["push", "--quiet", "origin", `${tip}:refs/heads/main`])
      await childGit(["push", "--quiet", "origin", authorBranch])
      await componentRemote(["symbolic-ref", "HEAD", `refs/heads/${authorBranch}`])
    }
    // Submit observes attached authorship. Detaching afterwards releases this ref without destroying its store.
    await childGit(["checkout", "--quiet", "--detach", tip])
    writeFileSync(join(w.root, "allow-landing"), "ready\n")
    const resumed = await yrd(
      queueClient,
      "queue",
      "resume",
      "--queue",
      "main",
      "--reason",
      "fixture check is now ready",
    )
    expect(resumed.exitCode, resumed.report).toBe(0)
    const landed = await yrd(queueClient, "queue", "run", "--queue", "main", "--json")
    expect(landed.exitCode, landed.report).toBe(0)
    const outcome = JSON.parse(landed.stdout) as { log: string; run: string; merged: string[] }
    expect(outcome.merged).toEqual([rootBranch])
    expect((await childGit(["for-each-ref", "--format=%(objectname)", `refs/heads/${authorBranch}`])).trim()).toBe(
      mode === "topic" ? "" : tip,
    )
    expect((await childGit(["rev-parse", "refs/heads/unrelated/same-tip"])).trim()).toBe(tip)
    expect((await untouched(["rev-parse", `refs/heads/${authorBranch}`])).trim()).toBe(untouchedTip)
    const cleanupLogs = join(outcome.log, "..", "post-merge")
    const records = readdirSync(cleanupLogs)
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) => readRunLog(cleanupLogs, name.slice(0, -".jsonl".length)))
    const retirement = records.find(
      (row) => row.kind === "local-branch-retirement" && row.branch === authorBranch && row.head === tip,
    )
    if (mode === "topic") {
      expect(retirement).toMatchObject({ outcome: "removed", branch: authorBranch, head: tip })
    } else {
      expect(await childGit(["for-each-ref", "--format=%(refname)", "refs/archive/"])).toBe("")
      if (mode === "new-default") {
        expect(landed.stderr).toContain("protected component")
      }
    }
  },
  60_000,
)

describe("queue-owned carrier preparation", () => {
  it.each([
    ["undeclared", /vendor\/undeclared.*no store/u],
    ["unheld", /not fetchable/u],
    ["already carried", /root main records that exact commit/u],
  ] as const)("refuses %s pins before writing a root ref", async (kind, reason) => {
    const w = await world()
    const one = w.components[0]!
    const before = await refs(w.remote, [])
    await expect(
      prepareCarrier(w, [
        {
          path: kind === "undeclared" ? "vendor/undeclared" : one.path,
          sha: kind === "unheld" ? one.unheld : kind === "already carried" ? one.old : one.held,
        },
      ]),
    ).rejects.toThrow(reason)
    expect(await refs(w.remote, [])).toBe(before)
  })

  it("refuses a backward pin and names the commit the root already carries", async () => {
    const w = await world()
    const one = w.components[0]!
    const git = gitIn(w.work)
    await git(["update-index", "--cacheinfo", `160000,${one.held},${one.path}`])
    await git(["commit", "--quiet", "-m", "root advances its pin"])
    await git(["push", "--quiet", "origin", "main"])
    const before = await refs(w.remote, [])
    await expect(prepareCarrier(w, [{ path: one.path, sha: one.old }])).rejects.toThrow(
      `root main records ${one.held}, which already contains that pin`,
    )
    await expect(prepareCarrier(w, [{ path: one.path, sha: one.old }])).rejects.toThrow(
      `pin a commit ahead of ${one.held}`,
    )
    expect(await refs(w.remote, [])).toBe(before)
  })

  it("builds exactly the requested hunks and one order-independent identity, then revises an ended identity", async () => {
    const w = await world()
    const pins = w.components.map((row) => ({ path: row.path, sha: row.held }))
    const before = await refs(w.remote, [])
    const first = await prepareCarrier(w, pins)
    const reversed = await prepareCarrier(w, [...pins].reverse())
    expect(first.branch).toMatch(/^pin\/vendor-one\+vendor-two\/[0-9a-f]{12}$/u)
    expect(reversed.branch).toBe(first.branch)
    const { git, target, repo } = first.owned
    expect((await git(["rev-list", "--parents", "-n", "1", first.head])).trim()).toBe(`${first.head} ${w.base}`)
    expect(
      (await git(["diff-tree", "--no-commit-id", "--name-only", "-r", w.base, first.head])).trim().split("\n").sort(),
    ).toEqual(pins.map((pin) => pin.path))
    for (const pin of pins) {
      expect((await git(["ls-tree", first.head, pin.path])).trim()).toBe(`160000 commit ${pin.sha}\t${pin.path}`)
    }
    expect(await git(["show", "-s", "--format=%B", first.head])).toContain("Refs: 25804")
    expect(await git(["for-each-ref", "--format=%(refname)", `refs/heads/${first.branch}`])).toBe("")
    expect(await refs(w.remote, [])).toBe(before)
    const opened = await submit(git, "origin", { branch: first.branch, head: first.head, target, submitter: "fixture" })
    expect(opened.head).toBe(first.head)
    expect((await readStatus(createEventStore(repo, "origin", git.selection), "main", first.branch)).status).toBe(
      "queued",
    )
    await expect(prepareCarrier(w, [...pins].reverse())).rejects.toMatchObject({
      branch: first.branch,
      holderKind: "change",
    })
    await withdraw(git, "origin", { branch: first.branch, by: "fixture", target })
    const next = await prepareCarrier(w, pins)
    expect(next.branch).toBe(`${first.branch}-r2`)
  }, 90_000)

  it("names a differently named multi-commit open holder and a conflicting draft", async () => {
    const w = await world(true)
    const one = w.components[0]!
    const branch = "task/manual'pin"
    const git = gitIn(w.work)
    await authorPins(w, branch, [{ ...one, unheld: one.held }])
    writeFileSync(join(w.work, "other.txt"), "second commit\n")
    await git(["add", "other.txt"])
    await git(["commit", "--quiet", "-m", "second commit"])
    const requested = await requestLocal(w, branch)
    await yrd(w.work, "queue", "run", "--queue", "main", "--json")
    expect(settlement(requested)).toMatchObject({ outcome: { kind: "submitted" } })
    const before = await refs(w.remote, [])
    await expect(prepareCarrier(w, [{ path: one.path, sha: one.held }])).rejects.toMatchObject({
      branch,
      holderKind: "change",
      message: `pin set already has open change ${branch}`,
    })
    expect(await refs(w.remote, [])).toBe(before)
    const owned = await queueOwned(w)
    await withdraw(owned.git, "origin", { branch, by: "fixture", target: owned.target })
    const heldDraft = `pin/vendor-one/${one.held.slice(0, 12)}`
    await git(["push", "--quiet", "origin", `main:refs/heads/${heldDraft}`])
    const drafts = await refs(w.remote, [])
    await expect(prepareCarrier(w, [{ path: one.path, sha: one.held }])).rejects.toMatchObject({
      branch: heldDraft,
      holderKind: "branch",
      message: `${heldDraft} is already held as a draft`,
    })
    expect(await refs(w.remote, [])).toBe(drafts)
  }, 90_000)

  it("lands an ahead pin after main advances without rebuilding the carrier", async () => {
    const w = await world()
    const one = w.components[0]!
    await gitIn(one.work)(["push", "--quiet", "origin", `${one.unheld}:refs/git-super/pins/${one.unheld}`])
    const prepared = await prepareCarrier(w, [{ path: one.path, sha: one.unheld }])
    const { git, target } = prepared.owned
    await submit(git, "origin", { branch: prepared.branch, head: prepared.head, target, submitter: "fixture" })
    const author = gitIn(w.work)
    await author(["update-index", "--cacheinfo", `160000,${one.held},${one.path}`])
    await author(["commit", "--quiet", "-m", "main advances one to held"])
    await author(["push", "--quiet", "origin", "main"])
    const advanced = await remoteHead(w.remote, "main")
    const round = await yrd(w.work, "queue", "run", "--queue", "main", "--json")
    expect(round.exitCode, round.report).toBe(0)
    expect(JSON.parse(round.stdout)).toMatchObject({ merged: [prepared.branch] })
    expect((await gitIn(w.remote)(["rev-list", "--parents", "-n", "1", prepared.head])).trim()).toBe(
      `${prepared.head} ${w.base}`,
    )
    await expect(remoteHead(w.remote, prepared.branch)).rejects.toThrow()
    const merged = await remoteHead(w.remote, "main")
    expect(merged).not.toBe(advanced)
    expect((await gitIn(w.remote)(["ls-tree", merged, one.path])).trim()).toBe(
      `160000 commit ${one.unheld}\t${one.path}`,
    )
    expect(await remoteHead(join(w.root, "one.git"), "main")).toBe(one.unheld)
  }, 90_000)

  /** @failure Queue admission names a composed child as kept after discarding its only copy (27747), or keeps it by a ref.
   * @level l2 @consumer queue-owned submit inspection; local CLI dry-run deliberately does not compose
   */
  it("says that no store keeps a composed child, and leaves no ref for it", async () => {
    const w = await world()
    const one = w.components[0]!
    const root = gitIn(w.work)
    await root(["update-index", "--cacheinfo", `160000,${one.held},${one.path}`])
    await root(["commit", "--quiet", "-m", "advance root to held one"])
    await root(["push", "--quiet", "origin", "main"])
    const branch = "task/divergent-component"
    await root(["checkout", "--quiet", "-b", branch, w.base])
    const childPath = join(w.work, one.path)
    const child = gitIn(childPath)
    await identity(childPath)
    writeFileSync(join(childPath, "alt.txt"), "alt-content\n")
    await child(["add", "alt.txt"])
    await child(["commit", "--quiet", "-m", "alternate component line"])
    const altHead = (await child(["rev-parse", "HEAD"])).trim()
    await child(["push", "--quiet", "origin", `${altHead}:refs/git-super/pins/${altHead}`])
    await root(["add", one.path])
    await root(["commit", "--quiet", "-m", "pin alternate component\n\nRefs: 25804"])
    const head = (await root(["rev-parse", "HEAD"])).trim()
    const owned = await queueOwned(w)
    await owned.git(["fetch", "--quiet", w.work, head])
    const before = await Promise.all([w.remote, join(w.root, "one.git")].map((repo) => refs(repo, [])))
    const inspected = await inspectSubmitAtHead(
      owned.git,
      "origin",
      { branch, target: owned.target, submitter: "fixture" },
      head,
    )
    expect(inspected.verifying.state).toBe("verified")
    if (inspected.verifying.state !== "verified") {
      throw new Error("queue inspection did not verify its candidate")
    }
    const row = inspected.verifying.gitlinks?.find((row) => row.path === one.path)
    expect(row).toMatchObject({ path: one.path, state: "merged", authorHead: altHead })
    expect(row?.landingPin).not.toBe(altHead)
    const storePath = row?.store
    if (storePath === undefined || row?.landingPin === undefined) {
      throw new Error("queue inspection omitted the child's store or landing pin")
    }
    expect(row).toMatchObject({ custody: { state: "composed-not-retained", pin: row.landingPin, store: storePath } })
    expect(await owned.git(["for-each-ref", "--contains", inspected.verifying.candidate])).toBe("")
    expect(await gitIn(storePath)(["for-each-ref", "--contains", row.landingPin]).catch(String)).toContain(
      "no such commit",
    )
    expect(await Promise.all([w.remote, join(w.root, "one.git")].map((repo) => refs(repo, [])))).toEqual(before)
  }, 90_000)
})

describe("local gitlink submission and queue publication", () => {
  it.each(["refused", "clean", "dirty"] as const)(
    "checks the author checkout before filing a local request (%s)",
    async (state) => {
      const w = await world()
      const git = gitIn(w.work)
      writeFileSync(
        join(w.work, ".yrd.yml"),
        `checks:
  - words:
      on: [submit]
      run: grep -q allowed root.txt || { echo "replace the two comments" >&2; exit 1; }
pre-submit: [words]
`,
      )
      await git(["commit", "-am", "declare the target check"])
      await git(["push", "--quiet", "origin", "main"])
      const branch = "task/check-words"
      await git(["switch", "-c", branch])
      writeFileSync(join(w.work, "root.txt"), state === "clean" ? "allowed\n" : "// first\n// second\n")
      await git(["commit", "-am", "change words"])
      if (state === "dirty") writeFileSync(join(w.work, "root.txt"), "uncommitted\n")
      const { workdir } = await resolveQueueWorkdir(w.work, "main", process.env)
      const send = (...args: string[]) => yrd(w.work, "submit", branch, "--submitter", "fixture", ...args)
      const before = listQueueIntents(workdir)
      const preview = await send("--dry-run")
      expect(listQueueIntents(workdir)).toEqual(before)
      const actual = await send()
      const filed = listQueueIntents(workdir).filter((file) => !before.includes(file))
      for (const file of filed) moveOutOfRequests(file)
      expect(filed, actual.report).toHaveLength(state === "refused" ? 0 : 1)
      for (const answer of [preview, actual]) {
        if (state === "refused") {
          expect(answer.exitCode, answer.report).not.toBe(0)
          expect(answer.stderr).toContain("replace the two comments")
        } else {
          expect(answer.exitCode, answer.report).toBe(0)
          expect(answer.stderr.includes("pre-submit skipped")).toBe(state === "dirty")
        }
      }
    },
  )

  /** @failure Imported provenance is dropped, appended to an unrelated pin, or changes ordinary callers' receipts.
   * @level l2 @consumer queue admission merging existing publication receipts with exact-source authorship
   */
  it("preserves ordinary receipt bytes and refuses unmatched import provenance", async () => {
    const w = await world()
    const one = w.components[0]!
    const branch = "task/provenance-match"
    const head = await authorPins(w, branch)
    const intent = await requestLocal(w, branch)
    const owned = await queueOwned(w)
    await importSubmitIntent(owned.git, owned.repo, intent, w.base)
    const request = { branch, head, target: owned.target, submitter: "fixture" }
    const ordinary = await prepareSubmit(owned.git, "origin", request)
    expect(JSON.stringify(ordinary.published)).toBe(
      JSON.stringify([
        {
          path: one.path,
          sha: one.unheld,
          remote: one.remote,
          ref: `refs/git-super/pins/${one.unheld}`,
          state: "retained",
          authorUnavailable: `component author unavailable for ${one.path}@${one.unheld} in ${join(owned.repo, one.path)}: protected component target branch main; submit continues without author attribution`,
        },
      ]),
    )
    const receipt = ordinary.published[0]!
    const before = await refs(w.remote, [])
    for (const { imported, path } of [
      { imported: [], path: one.path },
      { imported: [{ ...receipt, path: "vendor/other" }], path: "vendor/other" },
      { imported: [{ ...receipt, sha: one.old }], path: one.path },
      { imported: [receipt, { ...receipt, path: "vendor/extra" }], path: "vendor/extra" },
    ]) {
      const refused = prepareSubmit(owned.git, "origin", request, imported)
      await expect(refused).rejects.toThrow(`${path}:`)
      await expect(refused).rejects.toThrow("no matching")
    }
    expect(await refs(w.remote, [])).toBe(before)
  }, 90_000)

  /** @failure Removed seat-side publication flags reach a remote mutation instead of naming the local carrier cure.
   * @level l2 @consumer former --prepare/--gitlink callers
   */
  it.each(["prepare", "gitlink", "prepare-dry-run", "prepare-gitlink"] as const)(
    "refuses removed %s before changing local or remote refs",
    async (mode) => {
      const w = await world()
      const one = w.components[0]!
      const args =
        mode === "prepare"
          ? ["--prepare"]
          : mode === "gitlink"
            ? ["--gitlink", `${one.path}=${one.held}`]
            : mode === "prepare-dry-run"
              ? ["--prepare", "--dry-run"]
              : ["--prepare", "--gitlink", `${one.path}=${one.held}`]
      const repositories = [w.work, w.remote, join(w.root, "one.git"), join(w.root, "two.git")]
      const before = await Promise.all(repositories.map((repo) => refs(repo, [])))
      const ran = await yrd(w.work, "submit", ...args, "--json")
      expect(ran.exitCode, ran.report).toBe(2)
      expect(ran.stderr).toContain("--prepare/--gitlink are gone")
      expect(ran.stderr).toContain("commit the gitlink locally")
      expect(ran.stderr).toContain("yrd submit <branch>")
      expect(ran.stdout).toBe("")
      expect(await Promise.all(repositories.map((repo) => refs(repo, [])))).toEqual(before)
    },
  )

  it("records an idempotent local receipt, then the queue publishes and lands the exact child", async () => {
    const w = await world()
    const one = w.components[0]!
    const branch = "task/local-only-pin"
    const head = await authorPins(w, branch)
    const pin = `refs/git-super/pins/${one.unheld}`
    const review = "aa555e0c-1111-2222-3333-444444444444"
    const requested = await requestLocal(w, branch, w.work, review)
    expect(requested.review).toBe(review)
    const retry = await requestLocal(w, branch, w.work, review)
    expect(retry.file).toBe(requested.file)
    expect(await refs(join(w.root, "one.git"), [pin])).toBe("")
    const consumed = await yrd(w.work, "queue", "run", "--queue", "main", "--json")
    expect(consumed.exitCode, consumed.report).toBe(0)
    expect(settlement(requested)).toMatchObject({ outcome: { kind: "submitted", head } })
    const state = await readStatus(createEventStore(w.work, "origin", gitIn(w.work).selection), "main", branch)
    expect(state.ctoVerdict).toBe(review)
    // #41915 (@cto f2c0bb3b): queue show names the verdict id the opening holds.
    const shown = await yrd(w.work, "queue", "show", branch, "--queue", "main", "--fresh")
    expect(shown.exitCode, shown.report).toBe(0)
    expect(shown.stdout).toContain(`  verdict: Tribe ${review}, the GO this opening holds`)
    expect(JSON.parse(consumed.stdout)).toMatchObject({ merged: [branch] })
    expect((await gitIn(join(w.root, "one.git"))(["rev-parse", pin])).trim()).toBe(one.unheld)
    const landed = await remoteHead(w.remote, "main")
    expect((await gitIn(w.remote)(["rev-parse", `${landed}:${one.path}`])).trim()).toBe(one.unheld)
    expect((await gitIn(w.work)(["rev-parse", `refs/heads/${branch}`])).trim()).toBe(head)
    expect(await remoteHead(join(w.root, "one.git"), "main")).toBe(one.unheld)
  }, 90_000)

  // hh 42589 (@chief 5b8feaf4): builder6's request sat 4m45s unconsumed while `queue show` said "no change" and
  // `ls` listed it nowhere, so a queued submit read as a silent drop. A standing request is named until consumed.
  it("names a standing local submit request in show and ls until the queue consumes it", async () => {
    const w = await world()
    const branch = "task/requested-unseen"
    const head = await authorPins(w, branch)
    const requested = await requestLocal(w, branch)

    const shown = await yrd(w.work, "queue", "show", branch, "--queue", "main", "--fresh")
    expect(shown.exitCode, shown.report).toBe(0)
    expect(shown.stdout.split("\n")[0], shown.report).toContain(
      `${branch}: submit requested at ${requested.at} by fixture for ${head} (request ${requested.id}); ` +
        "the queue's next round imports it",
    )
    expect(shown.stdout, shown.report).not.toContain("no change for")
    const json = await yrd(w.work, "queue", "show", branch, "--queue", "main", "--json", "--fresh")
    expect(JSON.parse(json.stdout), json.report).toMatchObject({
      submitRequest: { value: { id: requested.id, head, submitter: "fixture" } },
    })

    const listed = await yrd(w.work, "ls", "--queue", "main", "--fresh")
    expect(listed.exitCode, listed.report).toBe(0)
    expect(listed.stdout, listed.report).toMatch(new RegExp(`requested[^\\n]*\\n[^]*${branch}`, "u"))

    // Consumed: the request line names its outcome beside the published change.
    const consumed = await yrd(w.work, "queue", "run", "--queue", "main", "--json")
    expect(consumed.exitCode, consumed.report).toBe(0)
    const after = await yrd(w.work, "queue", "show", branch, "--queue", "main", "--fresh")
    expect(after.stdout.split("\n")[0], after.report).toMatch(
      new RegExp(`^ +merged +${branch} ${head.slice(0, 12)} `, "u"),
    )
    expect(after.stdout, after.report).toContain(`${branch}: submitted at `)
    expect(after.stdout, after.report).toContain(`(request ${requested.id})`)

    // The queue writes nothing new for a head that already waits, so this change is older than its request (47386).
    const git = gitIn(w.work)
    writeFileSync(join(w.work, "more.txt"), "more\n")
    await git(["add", "more.txt"])
    await git(["commit", "--quiet", "-m", "more\n\nRefs: 25804"])
    const next = (await git(["rev-parse", "HEAD"])).trim()
    const target = { remote: "origin", branch: "main" }
    await submit(git, "origin", { branch, head: next, target, issue: "25804", submitter: "fixture" })
    const again = await requestLocal(w, branch)
    const consumedAgain = await yrd(w.work, "queue", "run", "--queue", "main", "--json")
    expect(consumedAgain.exitCode, consumedAgain.report).toBe(0)
    expect(settlement(again)).toMatchObject({ outcome: { kind: "submitted", head: next } })
    const joined = await yrd(w.work, "queue", "show", branch, "--queue", "main", "--fresh")
    expect(joined.stdout.split("\n")[0], joined.report).toMatch(
      new RegExp(`^ +merged +${branch} ${next.slice(0, 12)} `, "u"),
    )
  }, 90_000)

  // hh 42589 follow-up (@cto 8f87813f): one request file nothing can parse must not stop every round on the host or
  // hide from ls. The round sets it aside (nothing deleted) and goes on; ls names it before and after.
  it("sets an unreadable local request aside, imports the readable one, and ls names it", async () => {
    const w = await world()
    const branch = "task/requested-beside-corrupt"
    const head = await authorPins(w, branch)
    const requested = await requestLocal(w, branch)
    const corrupt = join(dirname(requested.file), "submit-task-corrupt-00000000.json")
    writeFileSync(corrupt, "{ not json")
    const aside = join(dirname(requested.file), ".unreadable", basename(corrupt))
    try {
      // Before a round: the read names an unreadable request instead of skipping it (hh 42589 follow-up). It no
      // longer refuses: durable withdraw intents are gone (#43911), so the file cannot be a withdraw and the round
      // sets it aside instead of holding a branch.
      const before = await yrd(w.work, "ls", "--queue", "main", "--fresh")
      expect(before.exitCode, before.report).toBe(0)
      expect(before.stdout, before.report).toContain(`unreadable request ${corrupt}`)
      expect(before.stdout, before.report).toContain("is not JSON")

      const round = await yrd(w.work, "queue", "run", "--queue", "main", "--json")
      expect(round.exitCode, round.report).toBe(0)
      expect(round.stderr, round.report).toContain(`set aside unreadable submit request ${corrupt} as ${aside}`)
      expect(round.stderr, round.report).toContain("no hold: that branch's submit was dropped")
      expect(readdirSync(dirname(requested.file))).not.toContain(basename(corrupt))
      expect(JSON.parse(readFileSync(`${aside}.reason`, "utf8"))).toMatchObject({
        from: corrupt,
        size: 10,
        reason: expect.stringContaining("is not JSON"),
      })
      const shown = await yrd(w.work, "queue", "show", branch, "--queue", "main", "--fresh")
      expect(shown.stdout, shown.report).toContain(`${branch}: submitted at `)

      const after = await yrd(w.work, "ls", "--queue", "main", "--fresh")
      expect(after.exitCode, after.report).toBe(0)
      expect(after.stdout, after.report).toContain(`unreadable request ${aside}: set aside `)
      const json = await yrd(w.work, "ls", "--queue", "main", "--fresh", "--json")
      expect(JSON.parse(json.stdout), json.report).toMatchObject({
        unreadableRequests: [{ value: { file: aside, reason: expect.stringContaining("is not JSON") } }],
      })
    } finally {
      // The yrd state root is outside the removal allow-list, so the test renames its files out of the reader's way.
      moveOutOfRequests(join(dirname(requested.file), ".unreadable"))
      moveOutOfRequests(corrupt)
    }
  }, 90_000)

  it("ends a request that a dead round left when a newer one stands, and the round goes on", async () => {
    const w = await world()
    const branch = "task/requested-twice"
    const older = await authorPins(w, branch)
    const requested = await requestLocal(w, branch)
    const leftSubmit = stageQueueIntent(requested.file)
    await gitIn(w.work)(["commit", "--quiet", "--allow-empty", "-m", "more\n\nRefs: 25804"])
    const newer = (await gitIn(w.work)(["rev-parse", "HEAD"])).trim()
    expect((await requestLocal(w, branch)).file).toBe(requested.file)

    const retire = { intent: "retire", queue: "main", branch: "task/gone", head: older, uid: 1000 } as const
    const workdir = resolve(dirname(requested.file), "../../..")
    const asked = (requester: string, at: string) =>
      writeQueueIntent(workdir, { ...retire, requester, at, reason: "done" }).file
    const leftRetire = stageQueueIntent(asked("first", "2026-12-26T16:00:00.000Z"))
    const retireFile = asked("second", "2026-12-26T16:01:00.000Z")

    const round = await yrd(w.work, "queue", "run", "--queue", "main", "--json")
    expect(round.exitCode, round.report).toBe(0)
    for (const [kind, name, head, file] of [
      ["submit", branch, older, requested.file],
      ["retire", "task/gone", older, retireFile],
    ])
      expect(round.stderr, round.report).toContain(
        `yrd: ${kind} request for ${name}@${head}, left by a round that ended early, is replaced by the newer request ${file}; receipt `,
      )
    expect([leftSubmit, leftRetire].filter((path) => existsSync(path))).toEqual([])
    const settled = (path: string) => readQueueIntent(join(dirname(path), ".settled", basename(path)))
    expect(settled(requested.file), round.report).toMatchObject({ head: newer, outcome: { kind: "submitted" } })
    expect(settled(retireFile), round.report).toMatchObject({ requester: "second", outcome: { kind: "absent" } })
    for (const [path, row] of [
      [requested.file, { head: older }],
      [retireFile, { requester: "first" }],
    ] as const) {
      const earlier = join(dirname(path), ".settled", ".earlier")
      const kept = readdirSync(earlier).filter((name) => name.startsWith(basename(path, ".json")))
      expect(kept.map((name) => readQueueIntent(join(earlier, name)))).toMatchObject([
        { ...row, outcome: { kind: "refused", reason: expect.stringContaining("replaced by the newer request") } },
      ])
    }
  }, 90_000)

  it("refuses a remote-held child when the requested author's checkout does not hold that head", async () => {
    const w = await world()
    const one = w.components[0]!
    await gitIn(one.work)(["push", "--quiet", "origin", `${one.unheld}:refs/heads/published-without-retention`])
    const git = gitIn(w.work)
    await git(["checkout", "--quiet", "-b", "task/absent-author-child"])
    await git(["update-index", "--cacheinfo", `160000,${one.unheld},${one.path}`])
    await git(["commit", "--quiet", "-m", "pin absent author child"])
    const requested = await requestLocal(w, "task/absent-author-child")
    const before = await refs(w.remote, ["refs/heads", "refs/yrd/main/changes"])
    const consumed = await yrd(w.work, "queue", "run", "--queue", "main")
    expect(consumed.stderr).toContain(`${one.path}: head ${one.unheld} not found at ${join(w.work, one.path)}`)
    expect(settlement(requested)).toMatchObject({
      outcome: { kind: "refused", reason: expect.stringContaining(one.unheld) },
    })
    expect(await refs(w.remote, ["refs/heads", "refs/yrd/main/changes"])).toBe(before)
    expect(await refs(join(w.root, "one.git"), [`refs/git-super/pins/${one.unheld}`])).toBe("")
  }, 90_000)

  it("refuses a conflicting retention winner and names both commits", async () => {
    const w = await world()
    const one = w.components[0]!
    const branch = "task/conflicting-pin"
    const head = await authorPins(w, branch)
    const pin = `refs/git-super/pins/${one.unheld}`
    await gitIn(one.work)(["push", "--quiet", "origin", `${one.old}:${pin}`])
    const requested = await requestLocal(w, branch)
    const before = await refs(w.remote, ["refs/heads", "refs/yrd/main/changes"])
    const consumed = await yrd(w.work, "queue", "run", "--queue", "main")
    expect(settlement(requested)).toMatchObject({
      outcome: { kind: "refused", reason: expect.stringContaining("never moves") },
    })
    expect(consumed.stderr).toContain(one.old)
    expect(consumed.stderr).toContain(one.unheld)
    expect((await gitIn(join(w.root, "one.git"))(["rev-parse", pin])).trim()).toBe(one.old)
    expect((await gitIn(w.work)(["rev-parse", "HEAD"])).trim()).toBe(head)
    expect(await refs(w.remote, ["refs/heads", "refs/yrd/main/changes"])).toBe(before)
  }, 90_000)

  it("keeps an earlier permanent child receipt when a later remote refuses", async () => {
    const w = await world()
    const [one, two] = w.components as [World["components"][number], World["components"][number]]
    const branch = "task/partial-pins"
    const head = await authorPins(w, branch, w.components)
    const hook = join(w.root, "two.git/hooks/pre-receive")
    writeFileSync(hook, "#!/bin/sh\nexit 1\n")
    chmodSync(hook, 0o755)
    const requested = await requestLocal(w, branch)
    const before = await refs(w.remote, ["refs/heads", "refs/yrd/main/changes"])
    const consumed = await yrd(w.work, "queue", "run", "--queue", "main")
    expect(settlement(requested)).toMatchObject({
      outcome: { kind: "refused", reason: expect.stringContaining(`could not publish ${two.path}@${two.unheld}`) },
    })
    expect(consumed.stderr).toContain("retained receipts:")
    expect(consumed.stderr).toContain(`refs/git-super/pins/${one.unheld}`)
    expect((await gitIn(join(w.root, "one.git"))(["rev-parse", `refs/git-super/pins/${one.unheld}`])).trim()).toBe(
      one.unheld,
    )
    expect(await refs(join(w.root, "two.git"), [`refs/git-super/pins/${two.unheld}`])).toBe("")
    expect(await refs(w.remote, ["refs/heads", "refs/yrd/main/changes"])).toBe(before)
    expect((await gitIn(w.work)(["rev-parse", "HEAD"])).trim()).toBe(head)
  }, 90_000)

  it("imports and retains nested pins through each child's own checkout", async () => {
    const w = await world()
    const [one, two] = w.components as [World["components"][number], World["components"][number]]
    const git = gitIn(w.work)
    const childRoot = join(w.work, one.path)
    const child = gitIn(childRoot)
    await identity(childRoot)
    await child(["submodule", "add", "--quiet", two.remote, "nested"])
    const nested = gitIn(join(childRoot, "nested"))
    await nested(["fetch", "--quiet", two.work, two.unheld])
    await nested(["checkout", "--quiet", "--detach", two.unheld])
    await child(["add", ".gitmodules", "nested"])
    await child(["commit", "--quiet", "-m", "add nested pin"])
    const childHead = (await child(["rev-parse", "HEAD"])).trim()
    const branch = "task/nested-pins"
    await git(["checkout", "--quiet", "-b", branch])
    await git(["add", one.path])
    await git(["commit", "--quiet", "-m", "root carries nested pins"])
    const requested = await requestLocal(w, branch)
    const intent = readQueueIntent(requested.file)
    if (intent?.intent !== "submit") {
      throw new Error("local request did not persist its submit intent")
    }
    const owned = await queueOwned(w)
    const before = await refs(w.remote, [])
    // This is the preparation contract: import and retain recursively before
    // composition or admission can fail. Publication remains the queue's work.
    await importSubmitIntent(owned.git, owned.repo, intent, w.base)
    expect((await gitIn(join(w.root, "one.git"))(["rev-parse", `refs/git-super/pins/${childHead}`])).trim()).toBe(
      childHead,
    )
    expect((await gitIn(join(w.root, "two.git"))(["rev-parse", `refs/git-super/pins/${two.unheld}`])).trim()).toBe(
      two.unheld,
    )
    expect((await gitIn(join(owned.repo, one.path, "nested"))(["cat-file", "-t", two.unheld])).trim()).toBe("commit")
    expect(await refs(w.remote, [])).toBe(before)
  }, 90_000)

  it("names a refused component publication before opening a root change", async () => {
    const w = await world()
    const one = w.components[0]!
    const branch = "task/rejected-local-pin"
    await authorPins(w, branch)
    const pin = `refs/git-super/pins/${one.unheld}`
    const hook = join(w.root, "one.git/hooks/pre-receive")
    writeFileSync(hook, "#!/bin/sh\nexit 1\n")
    chmodSync(hook, 0o755)
    const requested = await requestLocal(w, branch)
    const consumed = await yrd(w.work, "queue", "run", "--queue", "main")
    expect(settlement(requested)).toMatchObject({ outcome: { kind: "refused" } })
    expect(consumed.stderr).toContain(`could not publish ${one.path}@${one.unheld}`)
    expect(consumed.stderr).toContain(one.remote)
    expect(consumed.stderr).toContain(pin)
    expect(await refs(join(w.root, "one.git"), [pin])).toBe("")
    expect(await refs(w.remote)).not.toContain(`refs/heads/${branch}`)
  }, 90_000)

  it.each(["unpublished", "divergent", "no moved pin"] as const)(
    "previews only the local request for %s, with no intent, composed candidate or remote write",
    async (shape) => {
      const w = await world()
      const one = w.components[0]!
      const root = gitIn(w.work)
      const branch = "task/local-preview"
      const wt = join(w.root, "preview-author")
      await root(["worktree", "add", "-b", branch, wt, "main"])
      await identity(wt)
      const git = gitIn(wt)
      await git(["submodule", "update", "--init"])
      const childPath = join(wt, one.path)
      const child = gitIn(childPath)
      if (shape === "unpublished") {
        await child(["fetch", "--quiet", one.work, one.unheld])
        await child(["checkout", "--quiet", "--detach", one.unheld])
      } else if (shape === "divergent") {
        await identity(childPath)
        writeFileSync(join(childPath, "alt.txt"), "alternate line\n")
        await child(["add", "alt.txt"])
        await child(["commit", "--quiet", "-m", "alternate child"])
      }
      await git(["add", one.path])
      await git(["commit", "--allow-empty", "--quiet", "-m", "preview local root"])
      const head = (await git(["rev-parse", "HEAD"])).trim()
      const repositories = [w.work, w.remote, childPath, join(w.root, "one.git"), join(w.root, "two.git")]
      const before = await Promise.all(repositories.map((repo) => refs(repo, [])))
      const text = await yrd(wt, "submit", branch, "--submitter", "fixture", "--dry-run")
      expect(text.exitCode, text.report).toBe(0)
      expect(text.stdout).toContain(`would request locally: ${branch} at ${head} from ${wt}`)
      const json = await yrd(wt, "submit", branch, "--submitter", "fixture", "--dry-run", "--json")
      expect(json.exitCode, json.report).toBe(0)
      const receipt = JSON.parse(json.stdout)
      expect(receipt).toMatchObject({ requested: false, dryRun: true, branch, head, authorPath: wt, queue: "main" })
      expect(receipt).not.toHaveProperty("verifying")
      expect(receipt).not.toHaveProperty("published")
      expect(await Promise.all(repositories.map((repo) => refs(repo, [])))).toEqual(before)
      const { workdir } = await resolveQueueWorkdir(wt, "main", process.env)
      expect(listQueueIntents(workdir)).toEqual([])
    },
  )
})
