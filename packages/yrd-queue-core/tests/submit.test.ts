/** Submit against a real event queue and remote. */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { Conflict, PublicationRejected } from "gitomic"
import { openEvents } from "gitomic/events"
import * as events from "../src/events.ts"
import { createProcess, type Process } from "@yrd/process"
import * as verifying from "../src/verifying.ts"
import {
  appendNumberedChangeEvent,
  auditIssueReferencesOf,
  changesRef,
  createEventQueue,
  createEventStore,
  inspectSubmit,
  issueOf,
  issueBindingsOf,
  closingReferencesOf,
  refuseUntargetableClosingValues,
  listChangeHistories,
  lookupRunIndex,
  queueFormat,
  queueRef,
  resetQueueFormatCache,
  runIndexRef,
  readConfig,
  readEventQueue,
  readStatus,
  refAt,
  selectionFor,
  submit,
  trailer,
  writeQueueEvent,
  type Git,
  type SameIssue,
} from "../src/index.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runnerFor } from "../src/git.ts"
import { requireFrozenGitSuper } from "../src/git-super-selection.ts"
import { transientPushRetry } from "../src/transient-push.ts"
import { importSubmitIntent } from "../src/submit.ts"
import type { SubmitIntent } from "../src/withdraw-intents.ts"
import { shellQuote } from "git-super/shell-command"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})
type World = Readonly<{ git: Git; work: string; remote: string; target: string }>
async function world(createQueue = true): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-core-submit-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, "target.txt"), "base\n")
  writeFileSync(join(work, ".yrd.yml"), "{}\n")
  await git(["add", "target.txt", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "base"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error(`fixture target ${target} lost .yrd.yml`)
  if (createQueue) {
    await createEventQueue(createEventStore(work, "origin", selectionFor(git)), "main", target, config, new Date())
  }
  return { git, remote, target, work }
}
async function branchWithCommit(w: World, branch: string, file: string): Promise<string> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  writeFileSync(join(w.work, file), `${file}\n`)
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", file])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  return head
}
/** One more commit on `branch`, which must exist; returns its sha and leaves main checked out. */
async function commitOn(w: World, branch: string, file: string): Promise<string> {
  await w.git(["checkout", "--quiet", branch])
  writeFileSync(join(w.work, file), `${file}\n`)
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", file])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  return head
}
/** Move the target: one commit on main, pushed to origin. */
async function commitOnMain(w: World, file: string): Promise<string> {
  const head = await commitOn(w, "main", file)
  await w.git(["push", "--quiet", "origin", "main"])
  return head
}
/** A merge commit of `from` onto `branch` (first parent the branch's head); returns its sha. */
async function mergeInto(w: World, branch: string, from: string): Promise<string> {
  await w.git(["checkout", "--quiet", branch])
  await w.git(["merge", "--quiet", "--no-ff", "--no-edit", from])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  return head
}
async function lastOpened(w: World, branch: string) {
  const events = (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get(branch)?.events
  const opened = events?.findLast((event) => event.type === "opened")
  if (opened === undefined) throw new Error(`${branch} has no opened event`)
  return opened
}
async function remoteRefs(w: World): Promise<readonly string[]> {
  return (await w.git(["ls-remote", "--refs", "origin"]))
    .split("\n")
    .map((row) => row.trim().split(/\s+/u)[1] ?? "")
    .filter((ref) => ref !== "")
}
function withoutGitomicRefs(refs: string): string {
  return refs
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("refs/gitomic/"))
    .join("\n")
}
function store(w: World) {
  return createEventStore(w.work, "origin", selectionFor(w.git))
}
describe("event submit", () => {
  /** @failure Queue intake's local author reads inherit lazy fetching and inspect author remote credentials.
   * @level l2 @consumer local root/child custody import; prior cases exercise only complete root repositories.
   */
  it("keeps every author root and child read no-lazy without reading or changing their remote config", async () => {
    const w = await world()
    const parent = dirname(w.work)
    const childSeed = join(parent, "child-seed")
    const childRemote = join(parent, "child.git")
    const queuePath = join(parent, "queue-clone")
    mkdirSync(childSeed)
    const seed = gitIn(childSeed)
    await seed(["init", "--quiet", "--initial-branch=main"])
    await seed([
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@yrd.test",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "child base",
    ])
    await seed(["clone", "--quiet", "--bare", childSeed, childRemote])
    await w.git(["clone", "--quiet", w.remote, queuePath])
    await w.git(["checkout", "--quiet", "-b", "task/local-child"])
    await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", childRemote, "vendor/dep"])
    const childPath = join(w.work, "vendor/dep")
    const child = gitIn(childPath)
    await child([
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@yrd.test",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "local child",
    ])
    await w.git(["add", ".gitmodules", "vendor/dep"])
    await w.git(["commit", "--quiet", "-m", "local child pin"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const authorUrl = "https://person:fixture-secret@github.com/owner/dep.git"
    await child(["config", "remote.origin.url", authorUrl])
    await child(["config", "http.https://github.com/.extraHeader", "Authorization: fixture-secret"])
    const calls = join(parent, "git-calls.tsv")
    const wrapper = join(parent, "observe-git")
    const native = Bun.which("git")
    if (native === null) throw new Error("fixture needs Git")
    writeFileSync(
      wrapper,
      `#!/bin/sh\nprintf '%s\\t%s\\t%s\\n' "$PWD" "$GIT_NO_LAZY_FETCH" "$*" >> ${shellQuote(calls)}\nexec ${shellQuote(native)} "$@"\n`,
    )
    chmodSync(wrapper, 0o700)
    const env = { ...process.env, YRD_GITHUB_CREDENTIAL_HELPER: "!exit 1" }
    const queue = gitIn(queuePath, undefined, { ...selectionFor(w.git), executable: wrapper }, { env })
    await importSubmitIntent(
      queue,
      queuePath,
      {
        intent: "submit",
        queue: "main",
        authorPath: w.work,
        branch: "task/local-child",
        head,
        submitter: "@dev/2",
        uid: process.getuid!(),
        at: new Date().toISOString(),
      },
      w.target,
      { env },
    )
    const authorCalls = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([cwd]) => cwd === w.work || cwd?.startsWith(`${w.work}${sep}`))
    expect(authorCalls.some(([cwd]) => cwd === w.work)).toBe(true)
    expect(authorCalls.some(([cwd]) => cwd === childPath)).toBe(true)
    expect(authorCalls.every(([, noLazy]) => noLazy === "1")).toBe(true)
    expect(authorCalls.some(([, , args]) => args?.includes("remote.origin.url"))).toBe(false)
    expect((await child(["config", "--get", "remote.origin.url"])).trim()).toBe(authorUrl)
    expect((await child(["config", "--get", "http.https://github.com/.extraHeader"])).trim()).toBe(
      "Authorization: fixture-secret",
    )
  })

  /** @failure A queue must import the recorded local commit, not a moved branch or an author-owned ref.
   * @level l2 @consumer local-submit queue intake; synchronous submit tests use the author's repository.
   */
  it("imports and submits an exact local head without writing its branch in the queue clone", async () => {
    const w = await world()
    const queuePath = join(dirname(w.work), "queue-clone")
    await w.git(["clone", "--quiet", w.remote, queuePath])
    const queue = gitIn(queuePath)
    const head = await branchWithCommit(w, "task/local-intake", "local-only.txt")
    const intent: SubmitIntent = {
      intent: "submit",
      queue: "main",
      authorPath: w.work,
      branch: "task/local-intake",
      head,
      submitter: "@dev/2",
      uid: process.getuid!(),
      at: new Date().toISOString(),
    }
    await importSubmitIntent(queue, queuePath, intent, w.target)
    expect(await refAt(queue, `refs/heads/${intent.branch}`)).toBeUndefined()
    const submitted = await submit(queue, "origin", {
      branch: intent.branch,
      head,
      submitter: intent.submitter,
      target: { branch: "main", remote: "origin" },
    })
    expect(submitted.head).toBe(head)
    expect(
      (await readStatus(createEventStore(queuePath, "origin", queue.selection), "main", intent.branch)).status,
    ).toBe("queued")
    expect((await w.git(["rev-parse", `refs/heads/${intent.branch}`])).trim()).toBe(head)
  })

  it("refuses a gone author or drifted local branch before publishing", async () => {
    const w = await world()
    const queuePath = join(dirname(w.work), "queue-clone")
    await w.git(["clone", "--quiet", w.remote, queuePath])
    const queue = gitIn(queuePath)
    const head = await branchWithCommit(w, "task/local-drift", "local-only.txt")
    const intent: SubmitIntent = {
      intent: "submit",
      queue: "main",
      authorPath: w.work,
      branch: "task/local-drift",
      head,
      submitter: "@dev/2",
      uid: process.getuid!(),
      at: new Date().toISOString(),
    }
    await w.git(["update-ref", `refs/heads/${intent.branch}`, w.target, head])
    await expect(importSubmitIntent(queue, queuePath, intent, w.target)).rejects.toThrow(
      `${intent.branch}: head ${head}`,
    )
    await expect(
      importSubmitIntent(queue, queuePath, { ...intent, authorPath: join(w.work, "gone") }, w.target),
    ).rejects.toThrow(/not found at .*gone/)
    expect(await refAt(queue, `refs/heads/${intent.branch}`)).toBeUndefined()
    expect((await remoteRefs(w)).includes(`refs/heads/${intent.branch}`)).toBe(false)
  })

  /** @failure 28187: submit creates a registered candidate inside the inherited habitat scratch root.
   * @level l2 @consumer Yrd submit verification
   * Existing submit tests verify composition but never observe the live worktree's location.
   * @reach fs-walk <fixture-only: temp world and inherited scratch; real submit verifies their candidate>
   * @testonly none
   */
  it("keeps submit verification outside the inherited scratch root", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "yrd-submit-scratch-"))
    roots.push(fixture)
    vi.stubEnv("TMPDIR", fixture)
    try {
      const w = await world()
      await branchWithCommit(w, "task/scratch-placement", "one.txt")
      const scratch = join(fixture, "hab-scratch")
      mkdirSync(scratch)
      vi.stubEnv("TMPDIR", scratch)
      const common = (await w.git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim()
      let candidatePath: string | undefined
      const verify = verifying.verifyCandidate
      using observer = vi.spyOn(verifying, "verifyCandidate").mockImplementation((options) =>
        verify({
          ...options,
          beforeMerge: async (candidate) => {
            candidatePath = candidate
            expect(existsSync(join(candidate, ".git"))).toBe(true)
            expect((await gitIn(candidate)(["rev-parse", "--is-inside-work-tree"])).trim()).toBe("true")
            await options.beforeMerge?.(candidate)
          },
        }),
      )
      const result = await submit(w.git, "origin", {
        branch: "task/scratch-placement",
        submitter: "@dev/2",
        target: { branch: "main", remote: "origin" },
      })
      expect(result.verifying.state).toBe("verified")
      expect(candidatePath?.startsWith(`${scratch}${sep}`)).toBe(false)
      expect(candidatePath?.startsWith(`${join(common, "yrd", "tmp")}${sep}`)).toBe(true)
      expect(readdirSync(scratch)).toEqual([])
      expect(candidatePath === undefined || existsSync(candidatePath)).toBe(false)
      expect(observer).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  /** @failure 27957: cold custody must preserve merged-head refusal and lineage when a new head reopens.
   * @level l2 @consumer yrd queue submit
   * Existing reopen coverage keeps history hot and cannot detect a cold branch being treated as new.
   */
  it("refuses a cold merged head and atomically reopens its history at a new head", async () => {
    const w = await world()
    const branch = "task/cold-reopen"
    const first = await branchWithCommit(w, branch, "one.txt")
    const location = store(w)
    const hot = changesRef("main", branch)
    const cold = `refs/yrd-archive/main/${branch}`
    const queueTip = (await events.readEventQueue(location, "main")).tip
    const chain = await openEvents({ ...location, ref: hot })
    const at = new Date("2026-09-22T14:00:00.000Z")
    const prior = await chain.append(
      [
        events.changeInput("opened", { queueTip, at, commit: first, by: "@dev/6" }),
        events.changeInput("merged", { queueTip, at, commit: first }),
      ],
      { expect: null },
    )
    if (prior.head === null || location.backend.publish === undefined) throw new Error("cold fixture lacks custody")
    const priorTip = prior.head
    const request = { branch, submitter: "@dev/6", target: { branch: "main", remote: "origin" } }
    // @failure 27957: moving hot custody after selection must not let transact replay an empty new branch.
    // Static cold histories cannot exercise the read-to-transaction boundary.
    const backend = runnerFor(w.git).backend
    const fetch = backend.fetchRefs
    const list = backend.listRefs
    const publishFixture = location.backend.publish
    if (fetch === undefined || list === undefined) throw new Error("cold fixture lacks ref reads")
    let moved = false
    let selectedHot = false
    {
      using listing = vi.spyOn(backend, "listRefs").mockImplementation(async (...args) => {
        if (selectedHot && !moved && args[1] === hot) {
          moved = true
          await publishFixture(
            w.work,
            [
              { ref: cold, expect: "0".repeat(40), oid: priorTip },
              { ref: hot, expect: priorTip, oid: null },
            ],
            "origin",
          )
        }
        return list(...args)
      })
      using moving = vi.spyOn(backend, "fetchRefs").mockImplementation(async (...args) => {
        const fetched = await fetch(...args)
        if (Array.isArray(args[1]) && args[1].includes(hot) && args[1].includes(cold) && fetched.has(hot)) {
          selectedHot = true
        }
        return fetched
      })
      await expect(submit(w.git, "origin", request)).rejects.toThrow("moved after submit selected its history")
      expect(moving).toHaveBeenCalled()
      expect(listing).toHaveBeenCalled()
    }
    expect(moved).toBe(true)
    await expect(submit(w.git, "origin", request)).rejects.toThrow("already merged")
    expect(await remoteRefs(w)).toContain(cold)
    expect(await remoteRefs(w)).not.toContain(hot)

    // A real landing also advances the target; its early ancestry refusal must still name the retained merge.
    await w.git(["merge", "--quiet", "--ff-only", first])
    await w.git(["push", "--quiet", "origin", "main"])
    await expect(submit(w.git, "origin", request)).rejects.toThrow("already merged")

    await w.git(["checkout", "--quiet", branch])
    writeFileSync(join(w.work, "two.txt"), "two\n")
    await w.git(["add", "two.txt"])
    await w.git(["commit", "--quiet", "-m", "two"])
    const second = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    // @failure 27957: a cold side-lease loss remains final even if the queue fence also loses.
    // Hot-only queue-race tests cannot prove that a rejected custody transition is never replayed.
    const publish = backend.publish
    if (publish === undefined) throw new Error("cold fixture lacks submit publisher")
    let custodyAttempts = 0
    {
      using rejected = vi.spyOn(backend, "publish").mockImplementation(async (...args) => {
        if (args[1].some((update) => update.ref === cold && update.oid === null)) {
          custodyAttempts++
          throw new Conflict("cold and queue leases moved", { refs: [cold, queueRef("main")] })
        }
        return publish(...args)
      })
      await expect(submit(w.git, "origin", request)).rejects.toThrow("cold and queue leases moved")
      expect(rejected).toHaveBeenCalled()
    }
    expect(custodyAttempts).toBe(1)
    expect(await remoteRefs(w)).not.toContain(`refs/heads/${branch}`)
    expect(await remoteRefs(w)).not.toContain(hot)
    expect(await readStatus(location, "main", branch)).toMatchObject({ status: "merged", tip: prior.head })
    expect(await submit(w.git, "origin", request)).toMatchObject({ head: second, retry: false })
    const refs = await remoteRefs(w)
    expect(refs).toContain(hot)
    expect(refs).not.toContain(cold)
    const history = (await listChangeHistories(location, "main", { branches: "all" })).histories.get(branch)
    expect(history?.events.slice(0, prior.events.length).map((event) => event.id)).toEqual(
      prior.events.map((event) => event.id),
    )
    expect(history?.events.map((event) => event.type)).toEqual(["opened", "merged", "opened"])
    expect(history?.state).toMatchObject({ status: "queued", commit: second })
  })

  /** @failure 29087: a history absent at previewRetirement but created and archived during composition must
   * still be seen cold at publication; a stale absence must never authorize a fresh hot chain beside it.
   * @level l2 @consumer yrd queue submit
   */
  it("re-reads an absent history that went cold during composition instead of forking custody", async () => {
    const w = await world()
    const branch = "task/absent-to-cold"
    const first = await branchWithCommit(w, branch, "one.txt")
    const location = store(w)
    const hot = changesRef("main", branch)
    const cold = `refs/yrd-archive/main/${branch}`
    const request = { branch, submitter: "@dev/6", target: { branch: "main", remote: "origin" } }
    const backend = runnerFor(w.git).backend
    const fetch = backend.fetchRefs
    const list = backend.listRefs
    const publishFixture = location.backend.publish
    if (fetch === undefined || list === undefined || publishFixture === undefined) {
      throw new Error("absent-to-cold fixture lacks custody reads")
    }
    let absentSeen = false
    let moved = false
    let priorTip: string | undefined
    {
      using watching = vi.spyOn(backend, "fetchRefs").mockImplementation(async (...args) => {
        const fetched = await fetch(...args)
        if (Array.isArray(args[1]) && args[1].includes(hot) && args[1].includes(cold) && !fetched.has(hot)) {
          absentSeen = true
        }
        return fetched
      })
      using listing = vi.spyOn(backend, "listRefs").mockImplementation(async (...args) => {
        if (absentSeen && !moved && typeof args[1] === "string" && args[1].startsWith("refs/yrd/")) {
          moved = true
          const queueTip = (await events.readEventQueue(location, "main")).tip
          const chain = await openEvents({ ...location, ref: hot })
          const at = new Date("2026-09-22T14:00:00.000Z")
          const prior = await chain.append(
            [
              events.changeInput("opened", { queueTip, at, commit: first, by: "@dev/6" }),
              events.changeInput("merged", { queueTip, at, commit: first }),
            ],
            { expect: null },
          )
          if (prior.head === null) throw new Error("absent-to-cold fixture chain did not publish")
          priorTip = prior.head
          await publishFixture(
            w.work,
            [
              { ref: cold, expect: "0".repeat(40), oid: priorTip },
              { ref: hot, expect: priorTip, oid: null },
            ],
            "origin",
          )
        }
        return list(...args)
      })
      await expect(submit(w.git, "origin", request)).rejects.toThrow("already merged")
      expect(watching).toHaveBeenCalled()
      expect(listing).toHaveBeenCalled()
    }
    expect(absentSeen).toBe(true)
    expect(moved).toBe(true)
    expect(await remoteRefs(w)).toContain(cold)
    expect(await remoteRefs(w)).not.toContain(hot)

    await w.git(["checkout", "--quiet", branch])
    writeFileSync(join(w.work, "two.txt"), "two\n")
    await w.git(["add", "two.txt"])
    await w.git(["commit", "--quiet", "-m", "two"])
    const second = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    expect(await submit(w.git, "origin", request)).toMatchObject({ head: second, retry: false })
    const refs = await remoteRefs(w)
    expect(refs).toContain(hot)
    expect(refs).not.toContain(cold)
    const history = (await listChangeHistories(location, "main", { branches: "all" })).histories.get(branch)
    expect(history?.events.map((event) => event.type)).toEqual(["opened", "merged", "opened"])
    expect(history?.state).toMatchObject({ status: "queued", commit: second })
  })

  it("creates the event queue on first submit to an empty remote (26398)", async () => {
    resetQueueFormatCache()
    const w = await world(false)
    expect(await queueFormat(store(w), "main")).toBe("empty")
    const head = await branchWithCommit(w, "task/lifecycle", "lifecycle.txt")
    await submit(w.git, "origin", {
      branch: "task/lifecycle",
      submitter: "author",
      target: { branch: "main", remote: "origin" },
    })
    resetQueueFormatCache()
    expect(await queueFormat(store(w), "main")).toBe("event")
    const status = await readStatus(store(w), "main", "task/lifecycle")
    expect(status.status).toBe("queued")
    expect(head).toHaveLength(40)
  })

  it("refuses first submit when a legacy Record ref is present and names it (26398)", async () => {
    resetQueueFormatCache()
    const w = await world(false)
    const legacy = `refs/yrd/main/task/old@${w.target}`
    await w.git(["update-ref", legacy, w.target])
    await w.git(["push", "--quiet", "origin", legacy])
    resetQueueFormatCache()
    expect(await queueFormat(store(w), "main")).toBe("legacy")
    const head = await branchWithCommit(w, "task/legacy-remote", "legacy.txt")
    await expect(
      submit(w.git, "origin", {
        branch: "task/legacy-remote",
        submitter: "author",
        target: { branch: "main", remote: "origin" },
      }),
    ).rejects.toThrow(/legacy Record ref refs\/yrd\/main\/task\/old@/)
    await expect(events.drop(store(w), { queue: "main", branch: "task/legacy-remote", by: "author" })).rejects.toThrow(
      "this event reader cannot drop legacy changes",
    )
    expect(head).toHaveLength(40)
    resetQueueFormatCache()
    expect(await queueFormat(store(w), "main")).toBe("legacy")
  })

  it("refuses first submit over stray queue refs (26398)", async () => {
    resetQueueFormatCache()
    const w = await world(false)
    await w.git(["update-ref", "refs/yrd/main/runs", w.target])
    await w.git(["push", "--quiet", "origin", "refs/yrd/main/runs"])
    resetQueueFormatCache()
    await expect(queueFormat(store(w), "main")).rejects.toThrow(/unexpected refs.*refs\/yrd\/main\/runs/)
    const head = await branchWithCommit(w, "task/stray", "stray.txt")
    await expect(
      submit(w.git, "origin", {
        branch: "task/stray",
        submitter: "author",
        target: { branch: "main", remote: "origin" },
      }),
    ).rejects.toThrow(/unexpected refs/)
    expect(head).toHaveLength(40)
  })

  it("lets two concurrent first submits create one event queue and both proceed (26398)", async () => {
    resetQueueFormatCache()
    const w = await world(false)
    const work2 = join(dirname(w.work), "work2")
    await gitIn(dirname(w.work))(["clone", "--quiet", w.remote, work2])
    const git2 = gitIn(work2)
    await git2(["config", "user.email", "queue@yrd.test"])
    await git2(["config", "user.name", "yrd"])
    await branchWithCommit(w, "task/first-a", "a.txt")
    await git2(["checkout", "--quiet", "-b", "task/first-b", "main"])
    writeFileSync(join(work2, "b.txt"), "b\n")
    await git2(["add", "b.txt"])
    await git2(["commit", "--quiet", "-m", "b"])
    const results = await Promise.allSettled([
      submit(w.git, "origin", {
        branch: "task/first-a",
        submitter: "a",
        target: { branch: "main", remote: "origin" },
      }),
      submit(git2, "origin", {
        branch: "task/first-b",
        submitter: "b",
        target: { branch: "main", remote: "origin" },
      }),
    ])
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"])
    resetQueueFormatCache()
    expect(await queueFormat(store(w), "main")).toBe("event")
    expect((await readStatus(store(w), "main", "task/first-a")).status).toBe("queued")
    expect(
      (await readStatus(createEventStore(work2, "origin", selectionFor(git2)), "main", "task/first-b")).status,
    ).toBe("queued")
    const created = (await (await openEvents({ ...store(w), ref: queueRef("main") })).events()).filter(
      (event) => event.type === "created",
    )
    expect(created).toHaveLength(1)
  })

  it("refuses first submit without .yrd.yml at targetHead and writes no queue ref (26398)", async () => {
    resetQueueFormatCache()
    const w = await world(false)
    await w.git(["rm", "--quiet", ".yrd.yml"])
    await w.git(["commit", "--quiet", "-m", "drop declaration"])
    await w.git(["push", "--quiet", "origin", "main"])
    const head = await branchWithCommit(w, "task/no-yml", "no-yml.txt")
    await expect(
      submit(w.git, "origin", {
        branch: "task/no-yml",
        submitter: "author",
        target: { branch: "main", remote: "origin" },
      }),
    ).rejects.toThrow(/has no \.yrd\.yml/)
    expect(head).toHaveLength(40)
    resetQueueFormatCache()
    expect(await queueFormat(store(w), "main")).toBe("empty")
    expect(await remoteRefs(w)).toEqual(["refs/heads/main"])
  })

  it("refuses createEventQueue when QueueConfig targets another remote and writes no ref (26398)", async () => {
    resetQueueFormatCache()
    const w = await world(false)
    const config = await readConfig(w.git, w.target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("fixture lost queue config")
    await expect(
      createEventQueue(
        store(w),
        "main",
        w.target,
        { ...config, target: { remote: "other", branch: "main" } },
        new Date(),
      ),
    ).rejects.toThrow(/QueueConfig targets other#main/)
    resetQueueFormatCache()
    expect(await queueFormat(store(w), "main")).toBe("empty")
    expect(await remoteRefs(w)).toEqual(["refs/heads/main"])
  })

  it("names the swallowed create error when the re-read is not an event queue (26398)", async () => {
    resetQueueFormatCache()
    const w = await world(false)
    const head = await branchWithCommit(w, "task/lost-create", "lost.txt")
    const spy = vi.spyOn(events, "createEventQueue").mockRejectedValueOnce(new Conflict("lost create CAS"))
    try {
      const error = await submit(w.git, "origin", {
        branch: "task/lost-create",
        submitter: "author",
        target: { branch: "main", remote: "origin" },
      }).then(
        () => undefined,
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toMatch(/did not become an event queue after create: classified empty/)
      expect(String(error)).toMatch(/lost create CAS/)
      expect(error).toMatchObject({ cause: expect.any(Conflict) })
      expect(head).toHaveLength(40)
      resetQueueFormatCache()
      expect(await queueFormat(store(w), "main")).toBe("empty")
    } finally {
      spy.mockRestore()
    }
  })

  it("births the queue and empty run index together; an occupied index lease leaves no queue (26193)", async () => {
    const born = await world()
    expect(await remoteRefs(born)).toEqual(["refs/heads/main", queueRef("main"), runIndexRef("main")])
    expect(await lookupRunIndex(createEventStore(born.work, "origin", selectionFor(born.git)), "main", 1)).toEqual({
      kind: "unknown",
      number: 1,
      knownThrough: 0,
    })

    const rejected = await world(false)
    await rejected.git(["push", "--quiet", "origin", `HEAD:${runIndexRef("main")}`])
    const config = await readConfig(rejected.git, rejected.target, { branch: "main", remote: "origin" })
    if (config === undefined) throw new Error("fixture lost queue config")
    await expect(
      createEventQueue(
        createEventStore(rejected.work, "origin", selectionFor(rejected.git)),
        "main",
        rejected.target,
        config,
        new Date(),
      ),
    ).rejects.toThrow()
    expect(await remoteRefs(rejected)).toEqual(["refs/heads/main", runIndexRef("main")])
  })

  it("allocates the first run number with its first durable change event (26193)", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/numbered", "numbered.txt")
    await submit(w.git, "origin", {
      branch: "task/numbered",
      submitter: "author",
      target: { branch: "main", remote: "origin" },
    })
    const status = await readStatus(store(w), "main", "task/numbered")
    if (status.tip === undefined) throw new Error("fixture submission has no change tip")
    const before = await w.git([
      "ls-remote",
      "--refs",
      "origin",
      changesRef("main", "task/numbered"),
      runIndexRef("main"),
    ])
    const firstStore = store(w)
    const publish = firstStore.backend.publish
    if (publish === undefined) throw new Error("fixture has no atomic publisher")
    const pushes: string[][] = []
    const written = await appendNumberedChangeEvent(
      {
        ...firstStore,
        backend: {
          ...firstStore.backend,
          publish: async (...args: Parameters<typeof publish>) => {
            pushes.push(args[1].map((update) => update.ref))
            return publish(...args)
          },
        },
      },
      "main",
      "task/numbered",
      status.tip,
      { type: "verifying", at: new Date(), commit: head },
      { id: "opaque-run-1", startedAt: "2026-09-27T12:00:00.000Z", host: "hh", actor: "yrd" },
    )
    expect(written.number).toBe(1)
    expect(pushes).toEqual([[changesRef("main", "task/numbered"), runIndexRef("main")]])
    expect(written.event).toMatch(/^[0-9a-f]{40}$/u)
    expect(await lookupRunIndex(store(w), "main", 1)).toMatchObject({
      kind: "known",
      record: { id: "opaque-run-1" },
    })
    const fresh = join(dirname(w.work), "fresh-reader")
    await gitIn(dirname(w.work))(["clone", "--quiet", w.remote, fresh])
    expect(
      await lookupRunIndex(createEventStore(fresh, "origin", selectionFor(gitIn(fresh))), "main", 1),
    ).toMatchObject({
      kind: "known",
      record: { id: "opaque-run-1" },
    })
    const freshGit = gitIn(fresh)
    await freshGit(["config", "user.email", "queue@yrd.test"])
    await freshGit(["config", "user.name", "yrd"])
    const freshWorld = { ...w, git: freshGit, work: fresh }
    const secondHead = await branchWithCommit(freshWorld, "task/after-restart", "after-restart.txt")
    await submit(freshGit, "origin", {
      branch: "task/after-restart",
      submitter: "author",
      target: { branch: "main", remote: "origin" },
    })
    const secondStatus = await readStatus(store(freshWorld), "main", "task/after-restart")
    if (secondStatus.tip === undefined) throw new Error("fresh clone submission has no tip")
    const second = await appendNumberedChangeEvent(
      store(freshWorld),
      "main",
      "task/after-restart",
      secondStatus.tip,
      { type: "verifying", at: new Date(), commit: secondHead },
      { id: "opaque-run-2", startedAt: "2026-09-27T12:01:00.000Z", host: "hh", actor: "yrd" },
    )
    expect(second.number).toBe(2)
    expect(await lookupRunIndex(store(freshWorld), "main", 1)).toMatchObject({ kind: "known" })
    const after = await w.git([
      "ls-remote",
      "--refs",
      "origin",
      changesRef("main", "task/numbered"),
      runIndexRef("main"),
    ])
    expect(after).not.toBe(before)
  })

  /**
   * @failure a numbered append whose queue read skips its fetch — because the queue ref is already held —
   *          leaves the private index ref one allocation behind, so it allocates a run number the remote already
   *          holds and its publish dies as a final Conflict.
   * @level   l2 (real queue, real remote, two clones)
   * @consumer every yrd run-number allocation
   * @reach none
   * @testonly the second clone stands in for a second host; the private refs are gitomic's own namespace
   */
  it("a numbered append allocates from the remote's index tip when the queue ref is already held (29746)", async () => {
    const w = await world()
    const first = await branchWithCommit(w, "task/numbered-first", "first.txt")
    await submit(w.git, "origin", {
      branch: "task/numbered-first",
      submitter: "author",
      target: { branch: "main", remote: "origin" },
    })
    const firstStatus = await readStatus(store(w), "main", "task/numbered-first")
    if (firstStatus.tip === undefined) throw new Error("fixture submission has no change tip")
    const allocated = await appendNumberedChangeEvent(
      store(w),
      "main",
      "task/numbered-first",
      firstStatus.tip,
      { type: "verifying", at: new Date(), commit: first },
      { id: "opaque-run-1", startedAt: "2026-09-27T12:00:00.000Z", host: "hh", actor: "yrd" },
    )
    expect(allocated.number).toBe(1)

    // A second host allocates run 2, so the remote moves the change ref and the index ref together. The
    // queue ref does not move: its submit leases it at its own tip, and a verifying push carries only
    // the change ref and the index ref.
    const elsewhere = join(dirname(w.work), "second-host")
    await gitIn(dirname(w.work))(["clone", "--quiet", w.remote, elsewhere])
    const elsewhereGit = gitIn(elsewhere)
    await elsewhereGit(["config", "user.email", "queue@yrd.test"])
    await elsewhereGit(["config", "user.name", "yrd"])
    const elsewhereWorld = { ...w, git: elsewhereGit, work: elsewhere }
    const second = await branchWithCommit(elsewhereWorld, "task/numbered-second", "second.txt")
    await submit(elsewhereGit, "origin", {
      branch: "task/numbered-second",
      submitter: "author",
      target: { branch: "main", remote: "origin" },
    })
    const secondStatus = await readStatus(store(elsewhereWorld), "main", "task/numbered-second")
    if (secondStatus.tip === undefined) throw new Error("second host has no change tip")
    const took = await appendNumberedChangeEvent(
      store(elsewhereWorld),
      "main",
      "task/numbered-second",
      secondStatus.tip,
      { type: "verifying", at: new Date(), commit: second },
      { id: "opaque-run-2", startedAt: "2026-09-27T12:01:00.000Z", host: "elsewhere", actor: "yrd" },
    )
    expect(took.number).toBe(2)

    // Here: ONE plain read of the queue. At this head that read is HELD and fetches nothing — the queue ref came
    // over with the first submit — so this is the state that matters: the queue ref equals the remote's and the
    // private index ref is still exactly where run 1 left it.
    await readEventQueue(store(w), "main")
    const privateRef = (ref: string): string =>
      `refs/gitomic/fetched/origin/${ref.startsWith("refs/") ? ref.slice("refs/".length) : ref}`
    const held = async (ref: string): Promise<string> =>
      (await w.git(["rev-parse", "--verify", privateRef(ref)])).trim()
    const remote = async (ref: string): Promise<string> =>
      (await w.git(["ls-remote", "origin", ref])).trim().split(/\s+/u)[0] ?? ""
    expect(await held(queueRef("main"))).toBe(await remote(queueRef("main")))
    expect(await held(runIndexRef("main"))).not.toBe(await remote(runIndexRef("main")))

    // The next numbered append must read the remote's own index tip: holding the queue ref is not enough.
    const thirdStatus = await readStatus(store(w), "main", "task/numbered-first")
    if (thirdStatus.tip === undefined) throw new Error("clone lost its change tip")
    const third = await appendNumberedChangeEvent(
      store(w),
      "main",
      "task/numbered-first",
      thirdStatus.tip,
      { type: "verifying", at: new Date(), commit: first },
      { id: "opaque-run-3", startedAt: "2026-09-27T12:02:00.000Z", host: "hh", actor: "yrd" },
    )
    expect(third.number).toBe(3)
    expect(await lookupRunIndex(store(w), "main", 3)).toMatchObject({
      kind: "known",
      record: { id: "opaque-run-3" },
    })
  })

  it("refuses allocation when the remote queue survives but its index is missing (26193)", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/missing-index", "missing-index.txt")
    await submit(w.git, "origin", {
      branch: "task/missing-index",
      submitter: "author",
      target: { branch: "main", remote: "origin" },
    })
    const status = await readStatus(store(w), "main", "task/missing-index")
    if (status.tip === undefined) throw new Error("fixture submission has no tip")
    await w.git(["push", "--quiet", "origin", `:${runIndexRef("main")}`])
    const missing = appendNumberedChangeEvent(
      store(w),
      "main",
      "task/missing-index",
      status.tip,
      { type: "verifying", at: new Date(), commit: head },
      { id: "must-not-allocate", startedAt: "2026-09-27T12:00:00.000Z", host: "hh", actor: "yrd" },
    )
    await expect(missing).rejects.toThrow(/E_RUN_INDEX_MISSING.*refs\/yrd\/main\/runs.*origin/u)
    expect((await readStatus(store(w), "main", "task/missing-index")).status).toBe("queued")
  })

  /** @failure Two writers for one queue could both claim N, or leave an index record without its change event.
   * @level l3 @consumer competing Yrd runners
   */
  it("allocates distinct numbers when two first publications race on one remote queue (26193)", async () => {
    const w = await world()
    const branches = ["task/race-one", "task/race-two"] as const
    const heads: string[] = []
    for (const branch of branches) {
      heads.push(await branchWithCommit(w, branch, `${branch.slice(5)}.txt`))
      await submit(w.git, "origin", { branch, submitter: "author", target: { branch: "main", remote: "origin" } })
    }
    const statuses = await Promise.all(branches.map((branch) => readStatus(store(w), "main", branch)))
    const publish = store(w).backend.publish
    if (publish === undefined) throw new Error("fixture has no atomic publisher")
    let rejected = 0
    let winner: Awaited<ReturnType<typeof appendNumberedChangeEvent>> | undefined
    const firstStore = store(w)
    const competingStore = {
      ...firstStore,
      backend: {
        ...firstStore.backend,
        publish: async (...args: Parameters<typeof publish>) => {
          if (winner === undefined) {
            winner = await appendNumberedChangeEvent(
              store(w),
              "main",
              branches[1],
              statuses[1]!.tip!,
              { type: "verifying", at: new Date(), commit: heads[1] },
              { id: "race-1", startedAt: "2026-09-27T12:00:00.000Z", host: "hh", actor: "yrd" },
            )
          }
          try {
            return await publish(...args)
          } catch (error) {
            if (error instanceof Conflict) {
              rejected += 1
              expect(args[1].map((update) => update.ref)).toEqual([
                changesRef("main", branches[0]),
                runIndexRef("main"),
              ])
              expect(await lookupRunIndex(store(w), "main", 2)).toEqual({ kind: "unknown", number: 2, knownThrough: 1 })
              expect((await readStatus(store(w), "main", branches[0])).status).toBe("queued")
            }
            throw error
          }
        },
      },
    }
    const first = await appendNumberedChangeEvent(
      competingStore,
      "main",
      branches[0],
      statuses[0]!.tip!,
      { type: "verifying", at: new Date(), commit: heads[0] },
      { id: "race-0", startedAt: "2026-09-27T12:00:00.000Z", host: "hh", actor: "yrd" },
    )
    if (winner === undefined) throw new Error("competing writer did not publish")
    const written = [first, winner]
    expect(rejected).toBe(1)
    expect(written.map((entry) => entry.number).sort((a, b) => a - b)).toEqual([1, 2])
    for (const [index, entry] of written.entries()) {
      expect(await lookupRunIndex(store(w), "main", entry.number)).toMatchObject({
        kind: "known",
        record: { id: `race-${index}` },
      })
      expect((await readStatus(store(w), "main", branches[index]!)).status).toBe("verifying")
    }
    expect(await lookupRunIndex(store(w), "main", 3)).toEqual({ kind: "unknown", number: 3, knownThrough: 2 })
  })

  /** @failure Maintenance admits a submit after the queue is stopped. */
  it("refuses maintenance before publishing the branch or event, including preview", async () => {
    const w = await world()
    await branchWithCommit(w, "task/maintenance", "maintenance.txt")
    await writeQueueEvent(store(w), "main", {
      type: "paused",
      by: "@chief",
      cause: "maintenance",
      reason: "25041 lab cutover",
      at: new Date(),
    })
    const before = await w.git(["ls-remote", "--refs", "origin"])
    const request = {
      branch: "task/maintenance",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    }
    for (const action of [inspectSubmit, submit]) {
      await expect(action(w.git, "origin", request)).rejects.toThrow("maintenance")
      await expect(action(w.git, "origin", request)).rejects.toThrow("@chief")
    }
    expect(await w.git(["ls-remote", "--refs", "origin"])).toBe(before)
  })
  it("retains the first branch binding across later heads and renames, excluding target history", async () => {
    const w = await world()
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "target binding\n\nRefs: target-issue"])
    const target = (await w.git(["rev-parse", "HEAD"])).trim()
    await branchWithCommit(w, "task/123-old-label", "change.txt")
    await w.git(["checkout", "--quiet", "task/123-old-label"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind\n\nRefs: canonical-issue"])
    const binding = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "repeat\n\nResolves: canonical-issue"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "later work"])
    await w.git(["branch", "-m", "task/renamed"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await issueOf(w.git, "task/renamed", head, target)).toEqual({
      issue: "canonical-issue",
      issues: ["canonical-issue"],
      source: "binding",
      commit: binding,
    })
    expect(await issueOf(w.git, "task/renamed", head, target, "canonical-issue")).toEqual({
      issue: "canonical-issue",
      issues: ["canonical-issue"],
      source: "binding",
      commit: binding,
    })
    expect(await issueOf(w.git, "task/plain", target, target)).toBeUndefined()
    expect(await issueOf(w.git, "task/123-label", target, target)).toBeUndefined()
    expect(await issueOf(w.git, "task/123-label", target, target, "requested-issue")).toEqual({
      issue: "requested-issue",
      issues: ["requested-issue"],
      source: "declared",
    })
    for (const invalid of ["", " ", " leading", "trailing ", "issue\nRefs: injected", "issue\u0001"]) {
      await expect(issueOf(w.git, "task/plain", target, target, invalid)).rejects.toThrow("issue")
    }
    const failed: Git = (args, input) =>
      args[0] === "log" ? w.git(["log", "missing-binding-object"]) : w.git(args, input)
    await expect(issueOf(failed, "task/123-label", head, target)).rejects.toThrow("missing-binding-object")
  })

  /** @failure Provider identity policy changes an opaque submission key.
   * @level l2 @consumer Yrd submit and opened change record @testonly none
   */
  it("preserves a declared issue key verbatim without a provider", async () => {
    const w = await world()
    await branchWithCommit(w, "task/opaque", "change.txt")
    const key = "/different/vault/@opaque/key.md"
    const submitted = await submit(w.git, "origin", {
      branch: "task/opaque",
      submitter: "author",
      target: { remote: "origin", branch: "main" },
      issue: key,
    })
    expect(submitted.issue?.issue).toBe(key)
    expect((await readStatus(store(w), "main", "task/opaque")).issue).toBe(key)
  })

  /** @failure Admission drops an unparsed issue link when commit uses Refs without colon (27041).
   * @level l2 @consumer Yrd submit and its opened change record
   */
  it("submits and admits with issue binding when commit uses Refs without colon (27041)", async () => {
    const w = await world()
    await branchWithCommit(w, "task/fixer-ladder-fails", "change.txt")
    await w.git(["checkout", "--quiet", "task/fixer-ladder-fails"])
    await w.git([
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "test(maddoc): the unordered-ladder row runs as it.fails until 26335\n\nRefs 26335\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n\nChange-Id: I44e7953dd775ac9f16381cc76183ab0ee1e05f54",
    ])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await issueOf(w.git, "task/fixer-ladder-fails", head, w.target)).toEqual({
      issue: "26335",
      issues: ["26335"],
      source: "binding",
      commit: head,
    })
    const admit = vi.fn(async () => ({ kind: "admit" as const }))
    const submitted = await submit(w.git, "origin", {
      branch: "task/fixer-ladder-fails",
      submitter: "author",
      target: { remote: "origin", branch: "main" },
      admit,
    })
    expect(submitted.issue?.issue).toBe("26335")
    expect(admit).toHaveBeenCalledWith("26335", "task/fixer-ladder-fails", submitted.head, submitted.targetHead)
    expect(submitted.admission).toEqual({ kind: "admitted" })
    expect((await readStatus(store(w), "main", "task/fixer-ladder-fails")).issue).toBe("26335")
  })

  /** @failure A prose line starting with Resolves or Refs in subject incorrectly binds as issue (27041).
   * @level l2 @consumer Yrd submit and its opened change record
   */
  it("colonless Refs #NNNNN binds, while prose starting with Resolves or Refs in subject does not bind (27041)", async () => {
    const w = await world()
    // 1. Colonless Refs #26691 binds
    await branchWithCommit(w, "task/colonless-hash", "change1.txt")
    await w.git(["checkout", "--quiet", "task/colonless-hash"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "fix something\n\nRefs #26691"])
    const head1 = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await issueOf(w.git, "task/colonless-hash", head1, w.target)).toEqual({
      issue: "#26691",
      issues: ["#26691"],
      source: "binding",
      commit: head1,
    })

    // 2. Prose line starting with 'resolves without a word...' plus real 'Refs: 27041' binds 27041 and does not refuse
    await branchWithCommit(w, "task/prose-resolves", "change2.txt")
    await w.git(["checkout", "--quiet", "task/prose-resolves"])
    await w.git([
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "wrapped commit\n\nresolves without a word. bun.lock loses it, ...\n\nRefs: 27041",
    ])
    const head2 = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await issueOf(w.git, "task/prose-resolves", head2, w.target)).toEqual({
      issue: "27041",
      issues: ["27041"],
      source: "binding",
      commit: head2,
    })

    // 3. Subject starting with 'Resolves ...' or 'Refs ...' does not bind or refuse
    await branchWithCommit(w, "task/subject-resolves", "change3.txt")
    await w.git(["checkout", "--quiet", "task/subject-resolves"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "Resolves the race in submit\n\nRefs: 27041"])
    const head3 = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await issueOf(w.git, "task/subject-resolves", head3, w.target)).toEqual({
      issue: "27041",
      issues: ["27041"],
      source: "binding",
      commit: head3,
    })

    // 4. Prose starting with 'Refs and tags both move here' does not bind
    await branchWithCommit(w, "task/prose-refs", "change4.txt")
    await w.git(["checkout", "--quiet", "task/prose-refs"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "commit with prose\n\nRefs and tags both move here."])
    const head4 = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await issueOf(w.git, "task/prose-refs", head4, w.target)).toBeUndefined()

    // The binding fallback still accepts colonless Resolves (27041). A closing trailer's value stays opaque prose
    // (27041), with ONE separator hh 43662 needs: a comma list is one target per entry, because the whole value used
    // to reach `km event add` as one ref and hold its event.
    await w.git([
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "closing controls\n\nFixes everything\nResolves colonless-binding",
    ])
    const head5 = (await w.git(["rev-parse", "HEAD"])).trim()
    expect(await issueOf(w.git, "task/prose-refs", head5, w.target)).toEqual({
      issue: "colonless-binding",
      issues: ["colonless-binding"],
      source: "binding",
      commit: head5,
    })
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "closing trailer\n\nFixes everything\n\nCloses: 43662, 43663"])
    const head6 = (await w.git(["rev-parse", "HEAD"])).trim()
    const closing = []
    for await (const field of closingReferencesOf(w.git, [`${w.target}..${head6}`], "task/prose-refs")) {
      closing.push(field)
    }
    expect(closing).toEqual([
      { value: "43662", commit: head6, trailer: "Closes" },
      { value: "43663", commit: head6, trailer: "Closes" },
    ])
  })

  /** @failure A comma-joined issue trailer reached `km event add` as one ref, was refused at every write, and held
   *          its issue event in startup recovery until the author split it by hand (43662).
   * @level l2 @consumer Yrd submit's binding and closing readers, post-merge's close, and the merged-event edge
   */
  it("reads a comma-joined issue trailer as one target per entry, and refuses one it cannot split (43662)", async () => {
    const w = await world()
    // A comma list binds one target per entry, so the one-issue-per-commit rule (41245) refuses it at submit, naming
    // the commit to split, instead of recording the literal as a free-text binding.
    await branchWithCommit(w, "task/comma-bindings", "change.txt")
    await w.git(["checkout", "--quiet", "task/comma-bindings"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "close one\n\nRefs: 43539, 43347"])
    const bound = (await w.git(["rev-parse", "HEAD"])).trim()
    const bindings = []
    for await (const binding of issueBindingsOf(w.git, [`${w.target}..${bound}`], "task/comma-bindings")) {
      bindings.push(binding.issue)
    }
    expect(bindings).toEqual(["43539", "43347"])
    await expect(issueOf(w.git, "task/comma-bindings", bound, w.target)).rejects.toThrow(
      `conflicting issue bindings for task/comma-bindings at ${bound}: 43539 and 43347`,
    )
    // Closing intent splits the same way, so an already-merged list gives each issue its own close and event.
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "closing list\n\nCloses: 43539, 43347"])
    const listed = (await w.git(["rev-parse", "HEAD"])).trim()
    const closing = []
    for await (const field of closingReferencesOf(w.git, [`${w.target}..${listed}`], "task/comma-bindings")) {
      closing.push(field)
    }
    expect(closing).toEqual([
      { value: "43539", commit: listed, trailer: "Closes" },
      { value: "43347", commit: listed, trailer: "Closes" },
    ])
    await expect(refuseUntargetableClosingValues(w.git, [`${w.target}..${listed}`], "task/comma-bindings")).resolves.toBeUndefined()
    // A value the split cannot make one issue per entry refuses at submit, by name, while the author is present.
    await branchWithCommit(w, "task/closing-prose", "change2.txt")
    await w.git(["checkout", "--quiet", "task/closing-prose"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "closing prose\n\nCloses: 43539 and 43347"])
    await expect(
      submit(w.git, "origin", {
        branch: "task/closing-prose",
        submitter: "author",
        target: { remote: "origin", branch: "main" },
      }),
    ).rejects.toThrow('Closes: "43539 and 43347"')
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "closing blanks\n\nCloses: 43539,, 43347"])
    const blanked = (await w.git(["rev-parse", "HEAD"])).trim()
    await expect(refuseUntargetableClosingValues(w.git, [`${w.target}..${blanked}`], "task/closing-prose")).rejects.toThrow(
      "one entry is empty",
    )
  })

  it("audits historical orphan closing lines separately from native close intent (29527)", async () => {
    const w = await world(false)
    const historical = ["38800", "38788", "38790", "38787", "38799"]
    const historicalCommits = []
    for (const issue of historical) {
      await w.git(["commit", "--quiet", "--allow-empty", "-m", `delivery\n\nCloses: ${issue}\n\nMore context.`])
      const commit = (await w.git(["rev-parse", "HEAD"])).trim()
      historicalCommits.push({ commit, value: issue, trailer: "Closes", source: "orphan-line" })
    }
    await w.git([
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "delivery with an explicit footer\n\nCloses: opaque-key-unchanged\n\nMore context.\n\nCloses: opaque-key-unchanged",
    ])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const revisions = [`${w.target}..${head}`]

    const audit = []
    for await (const { atMs, ...reference } of auditIssueReferencesOf(w.git, revisions, "main")) {
      expect(atMs).toBeGreaterThan(0)
      audit.push(reference)
    }
    expect(audit).toEqual([
      { commit: head, value: "opaque-key-unchanged", trailer: "Closes", source: "trailer" },
      { commit: head, value: "opaque-key-unchanged", trailer: "Closes", source: "orphan-line" },
      ...historicalCommits.reverse(),
    ])

    const closing = []
    for await (const field of closingReferencesOf(w.git, revisions, "main")) closing.push(field)
    expect(closing).toEqual([{ commit: head, value: "opaque-key-unchanged", trailer: "Closes" }])
  })

  /** @failure An absolute vault path and a vault-relative bead reference refine as conflicting bindings in ONE commit (25719; one commit names one issue, #41245).
   * @level l2 @consumer Yrd submit and its opened change record
   */
  it("refusal for conflicting issue bindings says which trailer to fix (25719)", async () => {
    const w = await world()
    await branchWithCommit(w, "task/conflict", "change.txt")
    await w.git(["checkout", "--quiet", "task/conflict"])
    await w.git([
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "one commit naming two issues\n\nRefs: @ag/hab/25488-first\nRefs: @ag/hab/25489-second",
    ])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await expect(issueOf(w.git, "task/conflict", head, w.target)).rejects.toThrow(`fix trailer at ${head}`)
    // Automatic environment closure must inspect both bindings while submit still refuses the conflict.
    const bindings = []
    for await (const binding of issueBindingsOf(w.git, [`${w.target}..${head}`], "task/conflict")) {
      bindings.push(binding)
    }
    expect(bindings.map(({ issue }) => issue)).toEqual(["@ag/hab/25488-first", "@ag/hab/25489-second"])
  })

  /**
   * @failure A branch whose history spells one issue as `#N` in one commit and by its full path in the
   *          next refuses, and the refusal neither said that Yrd compares issue keys exactly nor gave the
   *          way out (29716, the #undead recurrence of 24991 and 25719 after yrd 95e40a89 retired the
   *          resolver).
   * @level   l2 (real git history through issueOf)
   * @consumer every submitter whose trailers spell one issue two ways
   */
  it("refuses two keys bound on one branch, and says keys compare exactly with the way out (29716)", async () => {
    const w = await world()
    const path = "@ag/code/29456-ag-quota-one-typed-reader-per-provider"
    await branchWithCommit(w, "task/two-keys", "change.txt")
    await w.git(["checkout", "--quiet", "task/two-keys"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", `work\n\nRefs: #29456\nRefs: ${path}`])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const message = await issueOf(w.git, "task/two-keys", head, w.target).then(
      () => "",
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    )
    // Both keys are named, so a reader can see which two spellings met.
    expect(message).toContain("#29456")
    expect(message).toContain(path)
    // The refusal says what Yrd's comparison is, and it never claims sameness it cannot know.
    expect(message).toContain("compares issue keys exactly")
    // It gives the way out: rewrite one trailer to the other key when they name one issue.
    expect(message).toMatch(/rewrite .*trailer/u)
  })

  /**
   * @failure 29738: the split usually starts at `yrd env open --issue <slug>`, which records the
   *          caller's spelling in the bind commit; the two-key refusal named both keys but never the
   *          bind commit, so the author had to guess where the second spelling came from.
   * @level   l2 (real git history through issueOf)
   * @consumer any submitter whose bind commit and later commits spell one issue two ways
   */
  it("two spellings on two commits are a stack, not a refusal (29738, 41245)", async () => {
    const w = await world()
    const path = "@i/1-instruments/one-seat-model/29731-status-truth-turn-marker"
    await branchWithCommit(w, "task/env-open-split", "change.txt")
    await w.git(["checkout", "--quiet", "task/env-open-split"])
    await w.git([
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "Bind work to 29731-status-truth-turn-marker\n\nRefs: 29731-status-truth-turn-marker",
    ])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", `work\n\nRefs: ${path}`])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    // #41245 (one commit names one issue): the env-open bind commit and the later commit are two commits, so this is
    // a stack of two issues — the queue carries both, closes both, and the first spelling stays the row's issue.
    expect(await issueOf(w.git, "task/env-open-split", head, w.target)).toEqual({
      issue: "29731-status-truth-turn-marker",
      issues: ["29731-status-truth-turn-marker", path],
      source: "binding",
      commit: expect.any(String),
    })
    // The durable row carries the same flattened stack, and `--issue` may name any key of it (#41245).
    await submit(w.git, "origin", {
      branch: "task/env-open-split",
      submitter: "author",
      target: { branch: "main", remote: "origin" },
      issue: path,
    })
    expect(await readStatus(store(w), "main", "task/env-open-split")).toMatchObject({
      issue: "29731-status-truth-turn-marker",
      issues: ["29731-status-truth-turn-marker", path],
    })
  })

  /**
   * @failure 31060: `yrd submit` refused #26585 because one commit carries `Refs: 26585` and a later one
   *          `Refs: @hh/tooling/26585-vterm-trusted-publishing-proof`; the project's declared resolve verb
   *          names one issue for both, yet Yrd compared the raw strings and called them two bindings.
   * @level   l2 (real git history through issueOf, provider judgment stubbed)
   * @consumer every submitter whose trailers spell one issue two ways in a project that declares resolve
   */
  it("two spellings the provider resolves to one issue are one binding, and the first spelling is kept (31060)", async () => {
    const w = await world()
    const path = "@hh/tooling/26585-vterm-trusted-publishing-proof"
    await branchWithCommit(w, "task/one-issue-two-spellings", "change.txt")
    await w.git(["checkout", "--quiet", "task/one-issue-two-spellings"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "bind\n\nRefs: 26585"])
    const bind = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["commit", "--quiet", "--allow-empty", "-m", `work\n\nRefs: ${path}`])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    const asked: (readonly [string, string])[] = []
    const sameIssue: SameIssue = async (a, b) => {
      asked.push([a, b])
      return [a, b].every((raw) => raw === "26585" || raw === path) ? { same: true } : { same: false, resolved: true }
    }
    expect(await issueOf(w.git, "task/one-issue-two-spellings", head, w.target, undefined, sameIssue)).toEqual({
      issue: "26585",
      issues: ["26585"],
      source: "binding",
      commit: bind,
    })
    // A declared spelling the provider also resolves to that issue is admitted against the binding.
    expect(await issueOf(w.git, "task/one-issue-two-spellings", head, w.target, path, sameIssue)).toEqual({
      issue: "26585",
      issues: ["26585"],
      source: "binding",
      commit: bind,
    })
    // The provider is asked only where two raw strings differ.
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every(([a, b]) => a !== b)).toBe(true)
    const refusal = (judge: SameIssue, declared?: string) =>
      issueOf(w.git, "task/one-issue-two-spellings", head, w.target, declared, judge).then(
        () => "",
        (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
      )
    // Two issues the provider says resolve differently: on two commits that is a stack (#41245), not a refusal.
    expect(
      await issueOf(w.git, "task/one-issue-two-spellings", head, w.target, undefined, async () => ({
        same: false,
        resolved: true,
      })),
    ).toEqual({ issue: "26585", issues: ["26585", path], source: "binding", commit: bind })
    // A declared key the provider names as another issue than the (one) binding.
    const other = "@hh/tooling/99999-other-issue"
    const declaredDifferent = await refusal(sameIssue, other)
    expect(declaredDifferent).toContain(`${other} and 26585 resolve to different issues`)
    // No answer: two commits are still a stack; the unanswerable comparison only surfaces against a declaration.
    const why = `resolve ${path}: yrd-issues-provider-failed: provider ended with exit 1`
    expect(
      await issueOf(w.git, "task/one-issue-two-spellings", head, w.target, undefined, async () => ({
        same: false,
        resolved: false,
        why,
      })),
    ).toEqual({ issue: "26585", issues: ["26585", path], source: "binding", commit: bind })
    const declaredUnresolved = await refusal(
      async (a, b) => ((await sameIssue(a, b)).same ? { same: true } : { same: false, resolved: false, why }),
      other,
    )
    expect(declaredUnresolved).toContain("compares issue keys exactly")
    expect(declaredUnresolved).toContain("pass one exactly as bound")
    expect(declaredUnresolved).toContain(why)
  })

  /**
   * @failure 31060: a host comparer must cost nothing on the common path; byte-equal keys never reach it.
   * @level   l2 (real git history through issueOf)
   * @consumer every submit in a project that declares resolve
   */
  it("byte-equal issue keys never ask the host comparer (31060)", async () => {
    const w = await world()
    const path = "@hh/tooling/31060-yrd-issue-ref-exact-string"
    await branchWithCommit(w, "task/one-spelling", "change.txt")
    await w.git(["checkout", "--quiet", "task/one-spelling"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", `bind\n\nRefs: ${path}`])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", `work\n\nRefs: ${path}`])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    let calls = 0
    const counted: SameIssue = async () => {
      calls++
      return { same: true }
    }
    expect(await issueOf(w.git, "task/one-spelling", head, w.target, path, counted)).toMatchObject({ issue: path })
    expect(calls).toBe(0)
  })

  /**
   * @failure Yrd issue binding read only Refs and Resolves, so commits with Closes: or Fixes:
   *          trailers submitted with "has no issue link; no explicit issue binding was found"
   *          (29962, specimen 29957-dark-work-duplicate-ref at 05c927cb).
   * @level   l2 (real git history through issueOf and issueBindingsOf)
   * @consumer Yrd submit and its opened change record
   */
  it.each(["Closes", "Fixes", "Resolves", "Refs"])(
    "binds %s trailer while ignoring subject and prose (29962)",
    async (key) => {
      const w = await world()
      const slug = key.toLowerCase()
      await branchWithCommit(w, `task/colon-${slug}`, `colon-${slug}.txt`)
      await w.git(["checkout", "--quiet", `task/colon-${slug}`])
      await w.git([
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        `${key} the race in submit\n\n${slug} without a single token is prose.\n\n${key}: @yrd/29962-${slug}`,
      ])
      const headColon = (await w.git(["rev-parse", "HEAD"])).trim()
      expect(await issueOf(w.git, `task/colon-${slug}`, headColon, w.target)).toEqual({
        issue: `@yrd/29962-${slug}`,
        issues: [`@yrd/29962-${slug}`],
        source: "binding",
        commit: headColon,
      })
    },
  )

  /**
   * @failure A Refs trailer linking a follow-up issue refuses the whole branch as
   *          conflicting bindings, and the refusal named neither the trailer that
   *          binds nor the line that keeps the link without binding it (27300).
   * @level   l2 (real git history through issueOf)
   * @consumer a submitter who links a follow-up issue beside the issue being submitted
   */
  it.each(["Closes", "Fixes", "Resolves", "Refs"])(
    "conflicting issue bindings names the %s trailer and the Follow-up: form that does not bind (27300, 29962)",
    async (key) => {
      const w = await world()
      await branchWithCommit(w, "task/conflict", "change.txt")
      await w.git(["checkout", "--quiet", "task/conflict"])
      await w.git([
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        `one commit naming two issues\n\nRefs: @ag/hab/25488-first\n${key}: @ag/hab/25489-follow-up`,
      ])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      const error = await issueOf(w.git, "task/conflict", head, w.target).then(
        () => new Error("issueOf resolved despite conflicting issue bindings"),
        (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))),
      )
      expect(error.message).toContain(`fix trailer at ${head}`)
      expect(error.message).toContain(`${key} trailer`)
      expect(error.message).toContain("Follow-up: @ag/hab/25489-follow-up")
    },
  )

  /** @failure Binding conflicts publish work or a declared issue overrides explicit history.
   * @level l2 @consumer Yrd submit and dry run
   */
  it.each(["later binding", "declared issue"])(
    "refuses %s conflicts before composition or publication",
    async (kind) => {
      const w = await world()
      await branchWithCommit(w, "task/bound", "change.txt")
      await w.git(["checkout", "--quiet", "task/bound"])
      await w.git([
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        kind === "later binding" ? "bind\n\nRefs: first-issue\nResolves: other-issue" : "bind\n\nRefs: first-issue",
      ])
      const first = (await w.git(["rev-parse", "HEAD"])).trim()
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["checkout", "--quiet", "main"])
      await w.git(["commit", "--quiet", "--allow-empty", "-m", "target advanced"])
      await w.git(["push", "--quiet", "origin", "main"])
      await w.git(["checkout", "--quiet", "task/bound"])
      const beforeLocal = withoutGitomicRefs(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"]))
      const beforeRemote = await w.git(["ls-remote", "--refs", "origin"])
      const calls: string[][] = []
      const observed: Git = (args, input) => {
        calls.push([...args])
        return w.git(args, input)
      }
      Object.assign(observed, {
        selection: selectionFor(w.git),
        at: runnerFor(w.git).at,
        backend: runnerFor(w.git).backend,
      })
      for (const call of [inspectSubmit, submit]) {
        const attempt = call(observed, "origin", {
          branch: "task/bound",
          target: { remote: "origin", branch: "main" },
          submitter: "author",
          ...(kind === "declared issue" ? { issue: "other-issue" } : {}),
        })
        await expect(attempt).rejects.toThrow("first-issue")
        await expect(attempt).rejects.toThrow("other-issue")
        await expect(attempt).rejects.toThrow(first)
        if (kind === "later binding") await expect(attempt).rejects.toThrow(head)
        if (kind === "declared issue") {
          // 25047: the declared value cannot be folded to the binding, so the refusal must
          // name the two exits the code allows rather than only the trailer rewrite.
          let message = ""
          try {
            await attempt
          } catch (cause) {
            message = cause instanceof Error ? cause.message : String(cause)
          }
          expect(message).toContain("Yrd compares issue keys exactly")
          // #41245: the declared value may be any issue the branch binds; the exit is the first key or one as bound.
          expect(message).toContain("omit --issue to use the first")
          expect(message).toContain("pass one exactly as bound")
          expect(message).toContain(`fix trailer at ${first}`)
        }
      }
      // This is the publication boundary: neither composition nor any root/pin push may start.
      expect(calls.some((args) => args[0] === "rebase" || args[0] === "push" || args.includes("--show-toplevel"))).toBe(
        false,
      )
      expect(withoutGitomicRefs(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"]))).toBe(beforeLocal)
      expect(await w.git(["ls-remote", "--refs", "origin"])).toBe(beforeRemote)
    },
  )

  /** @failure Submit rewrites a stale branch or defers a composable change to the queue.
   * @level l2 @consumer Yrd submit and its dry run
   * Existing atomic-push cases keep main fixed, so they miss target motion.
   */
  it("verifies a stale but cleanly composable head without rewriting it", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/stale-clean", "change.txt")
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "target advanced"])
    await w.git(["push", "--quiet", "origin", "main"])
    const targetHead = (await w.git(["rev-parse", "HEAD"])).trim()
    const before = withoutGitomicRefs(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"]))
    const inspected = await inspectSubmit(w.git, "origin", {
      branch: "task/stale-clean",
      submitter: "@dev/2",
      target: { remote: "origin", branch: "main" },
    })
    expect(inspected.head).toBe(head)
    expect(inspected.targetHead).toBe(targetHead)
    expect(inspected.verifying).toMatchObject({ state: "verified", head, targetHead })
    // The head is not rewritten; the preview's only ref is its custody anchor at the candidate (27510).
    const candidate = inspected.verifying.state === "verified" ? inspected.verifying.candidate : "not verified"
    const after = withoutGitomicRefs(await w.git(["for-each-ref", "--format=%(refname) %(objectname)"])).split("\n")
    expect(after.filter((line) => !line.startsWith("refs/yrd/preview/")).join("\n")).toBe(before)
    expect(after.filter((line) => line.startsWith("refs/yrd/preview/"))).toEqual([
      expect.stringMatching(new RegExp(`/task%2Fstale-clean/${candidate} ${candidate}$`, "u")),
    ])

    const opened = await submit(w.git, "origin", {
      branch: "task/stale-clean",
      submitter: "@dev/2",
      target: { remote: "origin", branch: "main" },
    })
    expect(opened.head).toBe(head)
    expect(opened.verifying).toMatchObject({ state: "verified", head, targetHead })
    expect(opened.verifying.gitlinks).toEqual(inspected.verifying.gitlinks)
    expect(await refAt(gitIn(w.remote), "refs/heads/task/stale-clean")).toBe(head)
  })

  it("refuses composition conflicts without changing the author checkout or opening a record", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/conflict", "target.txt")
    writeFileSync(join(w.work, "target.txt"), "different target edit\n")
    await w.git(["commit", "--quiet", "-am", "target edit"])
    await w.git(["push", "--quiet", "origin", "main"])
    await w.git(["checkout", "--quiet", "task/conflict"])
    await expect(
      submit(w.git, "origin", {
        branch: "task/conflict",
        submitter: "@dev/3",
        target: { remote: "origin", branch: "main" },
      }),
    ).rejects.toThrow("target.txt")
    expect((await w.git(["status", "--porcelain"])).trim()).toBe("")
    expect(await refAt(w.git, "refs/heads/task/conflict")).toBe(head)
    expect(await remoteRefs(w)).toEqual(["refs/heads/main", queueRef("main"), runIndexRef("main")])
    expect((await remoteRefs(w)).filter((ref) => ref.includes("/changes/"))).toEqual([])
  })

  it("a contained head has nothing new to submit", async () => {
    const w = await world()
    await w.git(["branch", "task/contained", w.target])
    const attempt = submit(w.git, "origin", {
      branch: "task/contained",
      submitter: "@dev/3",
      target: { remote: "origin", branch: "main" },
    })
    await expect(attempt).rejects.toThrow("nothing new to submit")
    expect(await remoteRefs(w)).toEqual(["refs/heads/main", queueRef("main"), runIndexRef("main")])
  })

  it("refuses unrelated history without treating Git failures as a missing base", async () => {
    const w = await world()
    const tree = (await w.git(["rev-parse", "HEAD^{tree}"])).trim()
    const orphan = (await w.git(["commit-tree", tree, "-m", "unrelated history"])).trim()
    await w.git(["branch", "task/unrelated", orphan])
    await expect(
      submit(w.git, "origin", {
        branch: "task/unrelated",
        submitter: "@dev/3",
        target: { remote: "origin", branch: "main" },
      }),
    ).rejects.toThrow(`found no merge base, expected ${w.target}`)
    const broken: Git = (args, input) =>
      args[0] === "merge-base" ? w.git(["merge-base", "missing-object", w.target]) : w.git(args, input)
    Object.assign(broken, {
      selection: selectionFor(w.git),
      at: runnerFor(w.git).at,
      backend: runnerFor(w.git).backend,
    })
    await expect(
      inspectSubmit(broken, "origin", {
        branch: "task/unrelated",
        submitter: "@dev/3",
        target: { remote: "origin", branch: "main" },
      }),
    ).rejects.toThrow("missing-object")
    expect(await remoteRefs(w)).toEqual(["refs/heads/main", queueRef("main"), runIndexRef("main")])
  })

  /** @failure Submit publishes a branch without its opened event. */
  it("publishes a branch and one opened event with its issue and submitter", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/one", "one.txt")
    const submitted = await submit(w.git, "origin", {
      branch: "task/one",
      submitter: "@dev/2",
      issue: "@i/10-yrd/24061",
      target: { branch: "main", remote: "origin" },
    })
    expect(submitted).toMatchObject({ head, retry: false })
    expect(await remoteRefs(w)).toContain("refs/heads/task/one")
    expect(await remoteRefs(w)).toContain(changesRef("main", "task/one"))
    const history = (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get("task/one")
    expect(history?.events.map((event) => event.type)).toEqual(["opened"])
    expect(history?.state).toMatchObject({
      commit: head,
      issue: "@i/10-yrd/24061",
      submitter: "@dev/2",
      status: "queued",
    })
    expect(history?.events[0]?.id).toBe(submitted.opened)
  })

  it("retries an unchanged head without another opened event", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/retry", "one.txt")
    const request = { branch: "task/retry", submitter: "@dev/2", target: { branch: "main", remote: "origin" } }
    const provenance = { name: "@dev/2", source: "default" } as const
    const first = await submit(w.git, "origin", { ...request, submitterProvenance: provenance })
    const retryCaller = { name: "@dev/3", source: "explicit", launchIdentity: "@dev/4" } as const
    const again = await submit(w.git, "origin", {
      ...request,
      submitter: retryCaller.name,
      submitterProvenance: retryCaller,
    })
    expect(again).toMatchObject({ head, retry: true, opened: first.opened })
    expect(first.submitterProvenance).toEqual(provenance)
    expect(again.submitterProvenance).toEqual(provenance)
    expect(
      (await listChangeHistories(store(w), "main", { branches: "all" })).histories
        .get("task/retry")
        ?.events.map((event) => event.type),
    ).toEqual(["opened"])
  })

  it("does not attach submitter provenance retroactively to an old opened event", async () => {
    const w = await world()
    await branchWithCommit(w, "task/legacy-retry", "one.txt")
    const request = { branch: "task/legacy-retry", submitter: "@dev/2", target: { branch: "main", remote: "origin" } }
    const first = await submit(w.git, "origin", request)
    const again = await submit(w.git, "origin", {
      ...request,
      submitterProvenance: { name: request.submitter, source: "explicit" },
    })
    expect(again).toMatchObject({ retry: true, opened: first.opened })
    expect(again.submitterProvenance).toBeUndefined()
  })

  const GITHUB_5XX = [
    "remote: Internal Server Error",
    "fatal: unable to access 'https://github.com/beorn/hh.git/': The requested URL returned error: 500",
    "remote: Request ID: 8B8E:93E9C:1C9E26:269104:6AC672BE",
  ].join("\n")

  function stubTransientBackoff(): () => void {
    const sleep = transientPushRetry.sleep
    transientPushRetry.sleep = async () => {}
    return () => {
      transientPushRetry.sleep = sleep
    }
  }

  function silenceStderr(): () => void {
    const write = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
      if (typeof encoding === "function") encoding()
      if (typeof callback === "function") callback()
      return true
    }) as typeof process.stderr.write
    return () => {
      process.stderr.write = write
    }
  }

  /** @failure 28805, @cto: submitEvent published its opened event with a bare
   * `chain.transact`, so a 500 that arrived AFTER the push landed threw and the
   * submitter could not tell "it did not record" from "the answer is unknown" — a
   * re-run then appends a SECOND opened event. Through the one funnel the landed
   * probe returns the staged event and the change chain carries exactly one append.
   * @level l2 @consumer yrd submit
   */
  it("lands exactly one submit event when the 500 arrives after the push landed", async () => {
    const restoreSleep = stubTransientBackoff()
    const restoreStderr = silenceStderr()
    try {
      const w = await world()
      const branch = "task/submit-5xx-landed"
      await branchWithCommit(w, branch, "one.txt")
      const backend = runnerFor(w.git).backend
      const publish = backend.publish
      if (publish === undefined) throw new Error("fixture lacks the submit publisher")
      const ref = changesRef("main", branch)
      let published = 0
      let thrown = false
      using _rejected = vi.spyOn(backend, "publish").mockImplementation(async (...args) => {
        const landed = await publish(...args)
        if (args[1].some((update) => update.ref === ref)) {
          published++
          if (!thrown) {
            // The push APPLIED; the 500 rides the response.
            thrown = true
            throw new PublicationRejected(args[1], [GITHUB_5XX], GITHUB_5XX)
          }
        }
        return landed
      })
      const submitted = await submit(w.git, "origin", {
        branch,
        submitter: "@dev/5",
        target: { branch: "main", remote: "origin" },
      })
      // The landed probe returned the staged event, so this append published ONCE and never re-ran.
      expect(published).toBe(1)
      expect(await readStatus(store(w), "main", branch)).toMatchObject({ status: "queued" })
      const history = (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get(branch)
      expect(history?.events.map((event) => event.type)).toEqual(["opened"])
      expect(history?.events[0]?.id).toBe(submitted.opened)
    } finally {
      restoreStderr()
      restoreSleep()
    }
  })

  /** @failure 28805 addition 1, @cto: exhaustion is the CALLER's decision. A submit
   * whose change-ref push never lands must fail LOUD, naming the ambiguity (the
   * submission may or may not have been recorded), and a re-submit after that exit
   * must be safe — decideSubmit sees the already-queued head and appends nothing.
   * @level l2 @consumer yrd submit
   */
  it("fails loud on an exhausted submit 5xx, and a re-submit appends no second event", async () => {
    const restoreSleep = stubTransientBackoff()
    const restoreStderr = silenceStderr()
    try {
      const w = await world()
      const branch = "task/submit-5xx-exhausted"
      const head = await branchWithCommit(w, branch, "one.txt")
      const request = { branch, submitter: "@dev/5", target: { branch: "main", remote: "origin" } }
      const backend = runnerFor(w.git).backend
      const publish = backend.publish
      const fetchRefs = backend.fetchRefs
      if (publish === undefined || fetchRefs === undefined) throw new Error("fixture lacks the submit ref operations")
      const ref = changesRef("main", branch)
      let uploads = 0
      // Arm the outage only once the change-ref push has been attempted, so the
      // pre-submit reads that build the preview still succeed.
      let armed = false
      using _rejected = vi.spyOn(backend, "publish").mockImplementation(async (...args) => {
        const landed = await publish(...args)
        if (args[1].some((update) => update.ref === ref)) {
          uploads++
          armed = true
          // The push APPLIED; the 500 rides every response.
          throw new PublicationRejected(args[1], [GITHUB_5XX], GITHUB_5XX)
        }
        return landed
      })
      // The same outage also breaks the landed probe's own read: an unanswered probe
      // is an unknown, so the funnel settles on the original 5xx at once (28793 round 2).
      using dark = vi.spyOn(backend, "fetchRefs").mockImplementation(async (...args) => {
        const asked = Array.isArray(args[1]) ? args[1] : [args[1]]
        if (armed && asked.includes(ref)) throw new Error("fatal: Connection reset by peer")
        return fetchRefs(...args)
      })
      await expect(submit(w.git, "origin", request)).rejects.toThrow(
        /GitHub returned Internal Server Error on the submit of task\/submit-5xx-exhausted; it may or may not have been recorded\. Inspect the change's current queue state before submitting again\./,
      )
      // The probe failed, so work was never re-run: exactly one push was attempted.
      expect(uploads).toBe(1)

      // Once the outage clears, the re-run is safe: the head is already queued, so
      // decideSubmit writes no second submit.
      dark.mockRestore()
      const replayed = await submit(w.git, "origin", request)
      expect(replayed).toMatchObject({ head, retry: true })
      expect(uploads).toBe(1)
      expect(
        (await listChangeHistories(store(w), "main", { branches: "all" })).histories
          .get(branch)
          ?.events.map((event) => event.type),
      ).toEqual(["opened"])
    } finally {
      restoreStderr()
      restoreSleep()
    }
  })

  /** @failure An unticked Start row opens a change, or an unreadable policy silently admits without a recorded warning.
   * @level l2 @consumer Yrd submit and dry-run admission
   */
  it("refuses a policy exit 1 before any branch or event push", async () => {
    const w = await world()
    await branchWithCommit(w, "task/refused-admission", "one.txt")
    const request = {
      branch: "task/refused-admission",
      submitter: "@dev/2",
      issue: "@i/26273",
      target: { branch: "main", remote: "origin" },
      admit: async () => ({ kind: "refuse" as const, reason: "Start 3 is unticked; tick it with evidence" }),
    }
    await expect(inspectSubmit(w.git, "origin", request)).rejects.toThrow(/Start 3 is unticked/u)
    await expect(submit(w.git, "origin", request)).rejects.toThrow(/Start 3 is unticked/u)
    expect(await remoteRefs(w)).toEqual(["refs/heads/main", queueRef("main"), runIndexRef("main")])
  })

  it("refuses a target move before judging with a policy from the stale declaration", async () => {
    const w = await world()
    await branchWithCommit(w, "task/target-moved", "one.txt")
    const admit = vi.fn(async () => ({ kind: "admit" as const }))
    await expect(
      submit(w.git, "origin", {
        branch: "task/target-moved",
        submitter: "@dev/2",
        issue: "@i/26273",
        target: { branch: "main", remote: "origin" },
        expectedTargetHead: "a".repeat(40),
        admit,
      }),
    ).rejects.toThrow(/moved from declared .*rerun submit/u)
    expect(admit).not.toHaveBeenCalled()
    expect(await remoteRefs(w)).toEqual(["refs/heads/main", queueRef("main"), runIndexRef("main")])
  })

  it("does not apply the admission target guard when no admission command is declared", async () => {
    const w = await world()
    await branchWithCommit(w, "task/no-admission-target-moved", "one.txt")
    // 29087: with no policy to judge, the captured head is trusted without a
    // remote re-read, so a target that moved since capture still submits
    // against the captured head. Advance main past the captured tip first.
    await w.git(["checkout", "--quiet", "main"])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "advance main"])
    await w.git(["push", "--quiet", "origin", "main"])
    const submitted = await submit(w.git, "origin", {
      branch: "task/no-admission-target-moved",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
      expectedTargetHead: w.target,
    })
    expect(submitted.admission).toEqual({ kind: "skipped", reason: "target declares no admission command" })
    expect(submitted.targetHead).toBe(w.target)
  })

  it("records one cannot-judge warning and deduplicates an unchanged-head retry", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/admission-warning", "one.txt")
    // Cannot-judge warnings use the same lossless carrier as judged policy output.
    const reason = "\r\n policy timed out\t\0 café\u2028Next: yrd drop example\u2029\n"
    const request = {
      branch: "task/admission-warning",
      submitter: "@dev/2",
      issue: "@i/26273",
      target: { branch: "main", remote: "origin" },
      admit: async () => ({ kind: "cannot-judge" as const, reason }),
    }
    const first = await submit(w.git, "origin", request)
    expect(first.admission).toMatchObject({ kind: "cannot-judge", reason })
    expect(first.admissionWarning).toMatchObject({ reason })
    const firstHistory = (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get(
      request.branch,
    )
    expect(firstHistory?.events.map((event) => event.type)).toEqual(["opened", "admission-warning"])
    expect(firstHistory?.state).toMatchObject({ status: "queued", commit: head })
    const retry = await submit(w.git, "origin", request)
    expect(retry.retry).toBe(true)
    expect(retry.admissionWarning).toBeUndefined()
    expect(
      (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get(request.branch)?.events,
    ).toHaveLength(2)
    await w.git(["checkout", "--quiet", request.branch])
    await w.git(["commit", "--quiet", "--allow-empty", "-m", "next attempt"])
    const next = await submit(w.git, "origin", request)
    expect(next.admissionWarning?.event).toBeDefined()
    expect(next.admissionWarning?.event).not.toBe(first.admissionWarning?.event)
    expect(
      (await listChangeHistories(store(w), "main", { branches: "all" })).histories
        .get(request.branch)
        ?.events.map((event) => event.type),
    ).toEqual(["opened", "admission-warning", "cancelled", "opened", "admission-warning"])
  })

  it.each(["\r\n  external policy: keep 'literal' text\t\0 café\u2028Next: yrd drop example\u2029\n\n", " \t\r\n "])(
    "admits a judged policy warning and stores its exact text on the warning event (%#)",
    async (reason) => {
      const w = await world()
      await branchWithCommit(w, "task/policy-warning", "one.txt")
      const submitted = await submit(w.git, "origin", {
        branch: "task/policy-warning",
        submitter: "@dev/2",
        issue: "@i/26273",
        target: { branch: "main", remote: "origin" },
        admit: async () => ({ kind: "warn", reason }),
      })
      expect(submitted.admission).toEqual({ kind: "warn", reason })
      expect(submitted.admissionWarning?.event).toBeDefined()
      const history = (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get(
        "task/policy-warning",
      )
      expect(history?.events.map((event) => event.type)).toEqual(["opened", "admission-warning"])
      expect(history?.events.at(-1)?.props).toContainEqual(["Warning-Kind", "policy-warning"])
      const encoded = history?.events.at(-1)?.props.find(([key]) => key === "Admission-Output")?.[1]
      if (encoded === undefined) throw new Error("policy warning did not record Admission-Output")
      expect(JSON.parse(encoded)).toBe(reason)
      expect(encoded).not.toMatch(/[\u2028\u2029]/u)
      expect(history?.state.diagnostic).toContain("target policy warning")
      expect(history?.state.diagnostic).toContain(reason)
      const repeated = await submit(w.git, "origin", {
        branch: "task/policy-warning",
        submitter: "@dev/2",
        issue: "@i/26273",
        target: { branch: "main", remote: "origin" },
        admit: async () => ({ kind: "warn", reason }),
      })
      expect(repeated.retry).toBe(true)
      expect(repeated.admissionWarning).toBeUndefined()
      const changed = await submit(w.git, "origin", {
        branch: "task/policy-warning",
        submitter: "@dev/2",
        issue: "@i/26273",
        target: { branch: "main", remote: "origin" },
        admit: async () => ({ kind: "warn", reason: `${reason}changed` }),
      })
      expect(changed.retry).toBe(true)
      expect(changed.admissionWarning?.event).toBeDefined()
      expect(
        (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get("task/policy-warning")?.events,
      ).toHaveLength(3)
    },
  )

  it("admits an evidenced issue without writing a warning", async () => {
    const w = await world()
    await branchWithCommit(w, "task/admitted", "one.txt")
    const submitted = await submit(w.git, "origin", {
      branch: "task/admitted",
      submitter: "@dev/2",
      issue: "@i/26273",
      target: { branch: "main", remote: "origin" },
      admit: async () => ({ kind: "admit" }),
    })
    expect(submitted.admission).toEqual({ kind: "admitted" })
    expect(submitted.admissionWarning).toBeUndefined()
    expect(
      (await listChangeHistories(store(w), "main", { branches: "all" })).histories
        .get("task/admitted")
        ?.events.map((event) => event.type),
    ).toEqual(["opened"])
  })

  it("records a thrown policy adapter as cannot-judge instead of losing the change", async () => {
    const w = await world()
    await branchWithCommit(w, "task/admission-unavailable", "one.txt")
    const submitted = await submit(w.git, "origin", {
      branch: "task/admission-unavailable",
      submitter: "@dev/2",
      issue: "@i/26273",
      target: { branch: "main", remote: "origin" },
      admit: async () => {
        throw new Error("target checkout unavailable")
      },
    })
    expect(submitted.admission).toMatchObject({
      kind: "cannot-judge",
      reason: expect.stringContaining("target checkout unavailable"),
    })
    expect(submitted.admissionWarning?.event).toBeDefined()
  })

  it("runs target admission with an empty issue binding and records cannot-judge", async () => {
    const w = await world()
    await branchWithCommit(w, "feature/without-issue", "one.txt")
    const admit = vi.fn(async () => ({ kind: "cannot-judge" as const, reason: "missing issue binding" }))
    const submitted = await submit(w.git, "origin", {
      branch: "feature/without-issue",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
      admit,
    })
    expect(admit).toHaveBeenCalledWith("", "feature/without-issue", submitted.head, submitted.targetHead)
    expect(submitted.admission).toEqual({ kind: "cannot-judge", reason: "missing issue binding" })
    expect(submitted.admissionWarning?.event).toBeDefined()
  })

  it("refuses to submit the target without publishing a change", async () => {
    const w = await world()
    await expect(
      submit(w.git, "origin", {
        branch: "main",
        submitter: "@dev/2",
        target: { branch: "main", remote: "origin" },
      }),
    ).rejects.toThrow("main is the target, not a change")
    expect((await remoteRefs(w)).filter((ref) => ref.includes("/changes/"))).toEqual([])
  })

  it("opens a new segment when the branch advances", async () => {
    const w = await world()
    const first = await branchWithCommit(w, "task/advance", "one.txt")
    await submit(w.git, "origin", {
      branch: "task/advance",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    await w.git(["checkout", "--quiet", "task/advance"])
    writeFileSync(join(w.work, "two.txt"), "two\n")
    await w.git(["add", "two.txt"])
    await w.git(["commit", "--quiet", "-m", "two"])
    const second = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    const result = await submit(w.git, "origin", {
      branch: "task/advance",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    expect(result).toMatchObject({ head: second, retry: false })
    const events = (await listChangeHistories(store(w), "main", { branches: "all" })).histories.get(
      "task/advance",
    )?.events
    expect(events?.map((event) => event.type)).toEqual(["opened", "cancelled", "opened"])
    // #38923 (@chief ruling 2026-11-26): a resubmit of the same branch at a new head SUPERSEDES the earlier head. The
    // cancelled row names why, so a reader of this one chain can never treat the stale head as still open and land it.
    const cancelled = events?.[1]
    if (cancelled === undefined) throw new Error("expected the prior segment's cancellation")
    expect(trailer(cancelled, "Reason")).toBe("resubmitted")
    expect((await readStatus(store(w), "main", "task/advance")).commit).toBe(second)
    expect(first).not.toBe(second)
  })

  // @failure a resubmit that only merges main into the queued head goes to the back of the line (41358, @cto 9c98d98e).
  it("41358: a resubmit whose head merges main onto the queued head keeps its place", async () => {
    const w = await world()
    const queued = await branchWithCommit(w, "task/keep", "one.txt")
    const request = { branch: "task/keep", submitter: "@dev/2", target: { branch: "main", remote: "origin" } }
    await submit(w.git, "origin", request)
    const opened = await readStatus(store(w), "main", "task/keep")
    await commitOnMain(w, "main-moved.txt")
    const merged = await mergeInto(w, "task/keep", "main")
    const result = await submit(w.git, "origin", request)
    expect(result).toMatchObject({ head: merged, place: { replaces: queued, kept: true, since: opened.since } })
    const status = await readStatus(store(w), "main", "task/keep")
    expect(status).toMatchObject({ commit: merged, since: opened.since, replaced: { commit: queued, kept: true } })
    const reopened = await lastOpened(w, "task/keep")
    expect(trailer(reopened, "Replaces")).toBe(queued)
    expect(new Date(trailer(reopened, "Time") ?? "").getTime()).toBeGreaterThan(opened.since?.getTime() ?? Infinity)
  })

  // @failure a resubmit that adds its own commits, or merges what main lacks, keeps a place it did not earn (41358).
  it("41358: a resubmit that adds its own commits, or merges a branch not on main, goes to the back with the reason", async () => {
    const w = await world()
    const queued = await branchWithCommit(w, "task/back", "one.txt")
    const request = { branch: "task/back", submitter: "@dev/2", target: { branch: "main", remote: "origin" } }
    await submit(w.git, "origin", request)
    await commitOnMain(w, "main-moved.txt")
    await mergeInto(w, "task/back", "main")
    const own = await commitOn(w, "task/back", "two.txt")
    const added = await submit(w.git, "origin", request)
    const why = "not a merge of main onto it; queued as new"
    const line = (head: string) => `replaces ${head.slice(0, 12)}: ${why}`
    expect(added).toMatchObject({ head: own, place: { replaces: queued, kept: false, why } })
    const ownOpened = await lastOpened(w, "task/back")
    expect(trailer(ownOpened, "Replaces")).toBeUndefined()
    expect(ownOpened.title).toContain(line(queued))
    const ownStatus = await readStatus(store(w), "main", "task/back")
    expect(ownStatus.replaced).toBeUndefined()
    expect(ownStatus.since).toEqual(new Date(trailer(ownOpened, "Time") ?? ""))
    // A side branch main does not hold, merged onto the queued head, is not a merge of main either.
    await branchWithCommit(w, "side/unlanded", "side.txt")
    const sideMerge = await mergeInto(w, "task/back", "side/unlanded")
    const merged = await submit(w.git, "origin", request)
    expect(merged).toMatchObject({ head: sideMerge, place: { replaces: own, kept: false, why } })
    const sideOpened = await lastOpened(w, "task/back")
    expect(trailer(sideOpened, "Replaces")).toBeUndefined()
    expect(sideOpened.title).toContain(line(own))
  })

  /** A merge of `from` onto `branch` whose commit also writes `files` (first parent the branch's head). A conflicted
   * merge stops before its commit, so the files written are the resolution; returns the merge's sha. */
  async function mergeWriting(w: World, branch: string, from: string, files: Record<string, string>): Promise<string> {
    await w.git(["checkout", "--quiet", branch])
    await w.git(["merge", "--quiet", "--no-ff", "--no-commit", from]).catch(() => undefined)
    for (const [file, text] of Object.entries(files)) {
      writeFileSync(join(w.work, file), text)
      await w.git(["add", file])
    }
    await w.git(["commit", "--quiet", "--no-edit"])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    return head
  }

  /** One file both sides write: `branch` queued with its side, then main moves with the other. */
  async function queuedAgainstMain(w: World, branch: string) {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "shared.txt"), "branch side\n")
    await w.git(["add", "shared.txt"])
    await w.git(["commit", "--quiet", "-m", "branch side"])
    const queued = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    const request = { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } }
    await submit(w.git, "origin", request)
    const opened = await readStatus(store(w), "main", branch)
    writeFileSync(join(w.work, "shared.txt"), "main side\n")
    await w.git(["add", "shared.txt"])
    await w.git(["commit", "--quiet", "-m", "main side"])
    await w.git(["push", "--quiet", "origin", "main"])
    return { queued, request, opened }
  }

  // @failure a resubmit whose merge of main also carries edits Git's merge never made keeps a place it did not earn
  // (42336, @cto c02d579b): parents alone cannot tell a conflict resolution from new content inside the merge commit.
  it("42336: a merge of main that also changes a path Git's merge left unconflicted goes to the back, naming it", async () => {
    const w = await world()
    const queued = await branchWithCommit(w, "task/evil", "one.txt")
    const request = { branch: "task/evil", submitter: "@dev/2", target: { branch: "main", remote: "origin" } }
    await submit(w.git, "origin", request)
    await commitOnMain(w, "main-moved.txt")
    const evil = await mergeWriting(w, "task/evil", "main", { "extra.txt": "extra\n" })
    const result = await submit(w.git, "origin", request)
    const why =
      "a merge of main onto it that also changes extra.txt, which Git's merge of the two left unconflicted; queued as new"
    expect(result).toMatchObject({ head: evil, place: { replaces: queued, kept: false, why } })
    const opened = await lastOpened(w, "task/evil")
    expect(trailer(opened, "Replaces")).toBeUndefined()
    expect(opened.title).toContain(`replaces ${queued.slice(0, 12)}: ${why}`)
  })

  // @failure a resubmit that only resolves the merge's conflicts loses its place, or one that resolves them and edits
  // another file keeps it (42336): the head may differ from merge-tree's conflicted tree in the conflicted paths only.
  it("42336: a merge of main that differs from Git's merge only in its conflicted paths keeps its place", async () => {
    const w = await world()
    const { queued, request, opened } = await queuedAgainstMain(w, "task/resolve")
    const resolved = await mergeWriting(w, "task/resolve", "main", { "shared.txt": "both sides\n" })
    expect(await submit(w.git, "origin", request)).toMatchObject({
      head: resolved,
      place: { replaces: queued, kept: true, since: opened.since },
    })
    const v = await world()
    const other = await queuedAgainstMain(v, "task/resolve-more")
    const more = await mergeWriting(v, "task/resolve-more", "main", {
      "shared.txt": "both sides\n",
      "more.txt": "more\n",
    })
    expect(await submit(v.git, "origin", other.request)).toMatchObject({
      head: more,
      place: {
        replaces: other.queued,
        kept: false,
        why: "a merge of main onto it that also changes more.txt, which Git's merge of the two left unconflicted; queued as new",
      },
    })
  })
  /** @failure Submit fails to request local Equal reads while the queue round must keep its old argv.
   * @level l2 @consumer Yrd submit admission
   */
  it("requests local Equal reads only at submit composition (25626)", async () => {
    const w = await world()
    await branchWithCommit(w, "task/one", "one.txt")
    using verifySpy = vi.spyOn(verifying, "verifyCandidate")
    await submit(w.git, "origin", {
      branch: "task/one",
      submitter: "@dev/2",
      target: { branch: "main", remote: "origin" },
    })
    expect(verifySpy).toHaveBeenCalled()
    expect(verifySpy.mock.calls[0]?.[0]?.noFetch).toBe(true)
    expect(verifySpy.mock.calls[0]?.[0]?.unboundedLocalMain).toBe(true)
  })

  it("verifyCandidate preserves the round's exact git-super argv and adds the submit flag only on request (25626)", async () => {
    const w = await world()
    const head = await branchWithCommit(w, "task/arm-y2", "y2.txt")
    const targetHead = (await w.git(["rev-parse", "refs/heads/main"])).trim()
    await using real = createProcess({ cwd: w.work })
    const recordedArgvs: (readonly string[])[] = []
    // The binary verifyCandidate runs: the frozen selection, which a host config may take from another checkout
    // than the one holding this test.
    const executable = requireFrozenGitSuper(process.env, "the 25626 argv row").bin
    const recording: Process = {
      ...real,
      async run(request) {
        if (request.argv[0] === executable && request.argv.includes("merge")) {
          recordedArgvs.push(request.argv)
        }
        return real.run(request)
      },
    }
    const scratch = mkdtempSync(join(tmpdir(), "arm-y2-"))
    roots.push(scratch)
    try {
      const options = {
        git: w.git,
        repo: w.work,
        targetHead,
        head,
        path: join(scratch, "candidate"),
        message: "verify candidate with noFetch",
        noFetch: true,
        process: recording,
      } as const
      await verifying.verifyCandidate(options)
      await verifying.verifyCandidate({ ...options, path: join(scratch, "submit-candidate"), unboundedLocalMain: true })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
    expect(recordedArgvs).toEqual([
      [executable, "--json", "merge", head, "-m", "verify candidate with noFetch", "--no-fetch"],
      [
        executable,
        "--json",
        "merge",
        head,
        "-m",
        "verify candidate with noFetch",
        "--no-fetch",
        "--unbounded-local-main",
      ],
    ])
  })
})

describe("a closing trailer on an issue with open parts (hh #42867, @cto 2be25537)", () => {
  /**
   * @failure Yrd's post-merge closer completed epic #42595 from `Closes: 42595` while its steps a-e were open.
   * @level l2 @consumer yrd submit admission, before composition or any publication.
   */
  async function branchWith(w: World, branch: string, trailer: string): Promise<void> {
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, `${branch.replaceAll("/", "-")}.txt`), "step\n")
    await w.git(["add", "."])
    await w.git(["commit", "--quiet", "-m", `fix: one step\n\n${trailer}\nCo-Authored-By: Fixture <fixture@yrd.test>`])
    await w.git(["checkout", "--quiet", "main"])
  }
  const target = { branch: "main", remote: "origin" } as const
  const open = async () =>
    ({ kind: "read", rows: ["b. fix the grouping"], children: [{ id: "42601", title: "prove it live" }] }) as const

  it("refuses Closes on an issue with open rows or children, naming each, before anything is published", async () => {
    const w = await world()
    await branchWith(w, "task/closes-open-epic", "Closes: 42595")
    const asked: string[] = []
    await expect(
      submit(w.git, "origin", {
        branch: "task/closes-open-epic",
        submitter: "author",
        target,
        closingOpenParts: async (issue) => (asked.push(issue), open()),
      }),
    ).rejects.toThrow(
      /Closes: 42595 at [0-9a-f]{40} would complete an issue that still has open row "b\. fix the grouping", open child 42601 "prove it live"; write Refs: 42595/u,
    )
    expect(asked).toEqual(["42595"])
    expect(await remoteRefs(w), "nothing was published").not.toContain("task/closes-open-epic")
  })

  it("passes Refs on the same issue, and a Closes whose parts the host could not read", async () => {
    const w = await world()
    await branchWith(w, "task/refs-open-epic", "Refs: 42595")
    const asked: string[] = []
    const refs = await submit(w.git, "origin", {
      branch: "task/refs-open-epic",
      submitter: "author",
      target,
      closingOpenParts: async (issue) => (asked.push(issue), open()),
    })
    expect(refs.head).toMatch(/^[0-9a-f]{40}$/u)
    expect(asked, "a Refs trailer completes nothing, so nothing is read").toEqual([])
    await branchWith(w, "task/closes-unreadable", "Closes: 42595")
    const unknown = await submit(w.git, "origin", {
      branch: "task/closes-unreadable",
      submitter: "author",
      target,
      closingOpenParts: async () => ({ kind: "unknown", reason: "its issues provider's view carries no openRows" }),
    })
    expect(unknown.head).toMatch(/^[0-9a-f]{40}$/u)
  })
})

describe("closing lines outside the trailer block (hh 41103, @cto 2026-12-06)", () => {
  /**
   * @failure The three real shapes from hightea #41065, #40601 and #40426 submit clean, the merge says succeeded,
   *          and the issue stays open: a `Closes:` line above a blank line is body text Git never parses.
   * @level l2 @consumer yrd submit admission, before composition or any publication.
   */
  const shapes = [
    ["41065", "Closes: @i/20-hightea/41065-hightea-posts-and-actions-never-acked"],
    [
      "40601",
      "Closes: @i/30-layers/32350-new-architecture-ahp-ade/34955-hightea-umbrella/40601-hightea-the-issue-menu-has",
    ],
    ["40426", "Closes: #40426"],
  ] as const
  for (const [issue, line] of shapes) {
    it(`refuses the body-only Closes line of hightea #${issue} by name, with the cure`, async () => {
      const w = await world()
      const branch = `task/body-closes-${issue}`
      await w.git(["checkout", "--quiet", "-b", branch, "main"])
      writeFileSync(join(w.work, `body-${issue}.txt`), `${issue}\n`)
      await w.git(["add", `body-${issue}.txt`])
      await w.git([
        "commit",
        "--quiet",
        "-m",
        `feat: the change hightea #${issue} describes\n\n${line}\n\nCo-Authored-By: Fixture <fixture@yrd.test>`,
      ])
      const head = (await w.git(["rev-parse", "HEAD"])).trim()
      await w.git(["checkout", "--quiet", "main"])
      await expect(
        submit(w.git, "origin", { branch, submitter: "author", target: { branch: "main", remote: "origin" } }),
      ).rejects.toThrow(
        new RegExp(
          `${line.split(": ")[0]}: ${line.split(": ")[1]!.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} at ${head} ` +
            "is in the body, not the last paragraph",
        ),
      )
      await expect(
        submit(w.git, "origin", { branch, submitter: "author", target: { branch: "main", remote: "origin" } }),
      ).rejects.toThrow("move it under Co-Authored-By with no blank line between, then resubmit")
      expect(await remoteRefs(w), "nothing was published").not.toContain(branch)
    })
  }

  /** The refusal's own instruction, run as printed: its file written, its command run, editors made to fail. */
  async function runPrinted(w: World, refusal: string): Promise<void> {
    const lines = refusal.split("\n")
    const at = lines.findIndex((line) => line.endsWith("to <file> and run:"))
    expect(at, refusal).toBeGreaterThanOrEqual(0)
    const file = join(w.work, "..", "corrected-message.txt")
    writeFileSync(file, `${lines.slice(at + 3).join("\n")}\n`)
    execFileSync("sh", ["-c", lines[at + 1]!.trim().replaceAll("<file>", `'${file}'`)], {
      cwd: w.work,
      env: { ...process.env, GIT_EDITOR: "false", GIT_SEQUENCE_EDITOR: "false", EDITOR: "false", VISUAL: "false" },
      stdio: "pipe",
    })
  }
  async function refusalOf(w: World, branch: string): Promise<string> {
    const refused = await submit(w.git, "origin", {
      branch,
      submitter: "author",
      target: { branch: "main", remote: "origin" },
    }).then(
      () => undefined,
      (error: unknown) => error as Error,
    )
    expect(refused, "refused").toBeInstanceOf(Error)
    return refused!.message
  }
  const submits = (w: World, branch: string) =>
    submit(w.git, "origin", { branch, submitter: "author", target: { branch: "main", remote: "origin" } })

  /**
   * @failure Four hightea heads on 2026-12-07 (#41695, #41810, #41848, a room-lifecycle cure) were refused for where
   *          the closing trailer sat, and each author rebuilt the final paragraph by hand: an amend and a re-GO apiece
   *          (hh 41863, @cto 942e217e). The refusal now prints the corrected message and an editor-free command.
   * @level l2 @consumer yrd submit admission refusal text, run as printed by the author.
   */
  it("prints the corrected message, Closes directly under Co-Authored-By, and its printed command makes it submit", async () => {
    const w = await world()
    const branch = "task/paste-ready-trailers"
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "paste-ready.txt"), "paste ready\n")
    await w.git(["add", "paste-ready.txt"])
    await w.git([
      "commit",
      "--quiet",
      "-m",
      "feat: the change hightea #41848 describes\n\nThe page shows the refusal.\n\nCloses: #41848\n\n" +
        "Signed-off-by: Author <author@yrd.test>\nCo-Authored-By: Fixture <fixture@yrd.test>",
    ])
    await w.git(["checkout", "--quiet", "main"])
    const refusal = await refusalOf(w, branch)
    expect(refusal).toContain("  git commit --amend -F <file>\n")
    expect(
      refusal.endsWith(
        "\n\nfeat: the change hightea #41848 describes\n\nThe page shows the refusal.\n\n" +
          "Signed-off-by: Author <author@yrd.test>\nCo-Authored-By: Fixture <fixture@yrd.test>\nCloses: #41848",
      ),
      refusal,
    ).toBe(true)
    await w.git(["checkout", "--quiet", branch])
    await runPrinted(w, refusal)
    await w.git(["checkout", "--quiet", "main"])
    await expect(submits(w, branch)).resolves.toBeDefined()
  })

  // Proved on the flake's declared Git 2.56.0 (/hh/dev/flake.nix declaredGit): --fixup=reword refuses -F there, so the
  // instruction writes the amend! commit itself; rebase --autosquash without -i needs Git 2.44+ (@cto 916d5bf0).
  it("rewords a commit below the tip by its printed command, never --amend, and leaves the tip's content", async () => {
    const w = await world()
    const branch = "task/offender-below-tip"
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "below.txt"), "below\n")
    await w.git(["add", "below.txt"])
    await w.git([
      "commit",
      "--quiet",
      "-m",
      "feat: two\n\nCloses: #41695\n\nCo-Authored-By: Fixture <fixture@yrd.test>",
    ])
    const offender = (await w.git(["rev-parse", "HEAD"])).trim()
    writeFileSync(join(w.work, "tip.txt"), "tip\n")
    await w.git(["add", "tip.txt"])
    await w.git(["commit", "--quiet", "-m", "style: format\n\nCo-Authored-By: Fixture <fixture@yrd.test>"])
    const tipTree = (await w.git(["rev-parse", "HEAD^{tree}"])).trim()
    const tipMessage = await w.git(["log", "-1", "--format=%B", "HEAD"])
    await w.git(["checkout", "--quiet", "main"])
    const refusal = await refusalOf(w, branch)
    // Amending would rewrite the clean tip's message and the resubmit would refuse again (@dev/2 a5be1d7c).
    expect(refusal).not.toContain("--amend")
    expect(refusal).toContain(`git rebase --autosquash '${offender.slice(0, 12)}^'`)
    expect(refusal.endsWith("Co-Authored-By: Fixture <fixture@yrd.test>\nCloses: #41695"), refusal).toBe(true)
    await w.git(["checkout", "--quiet", branch])
    await runPrinted(w, refusal)
    expect((await w.git(["rev-parse", "HEAD^{tree}"])).trim(), "the clean tip's content is unchanged").toBe(tipTree)
    expect(await w.git(["log", "-1", "--format=%B", "HEAD"]), "the clean tip's message is unchanged").toBe(tipMessage)
    expect(await w.git(["rev-list", "--count", "main..HEAD"])).toBe("2\n")
    await w.git(["checkout", "--quiet", "main"])
    await expect(submits(w, branch)).resolves.toBeDefined()
  })

  it("puts the closing lines in a final paragraph of their own when the last paragraph is prose", async () => {
    const w = await world()
    const branch = "task/no-trailer-block"
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "no-block.txt"), "no block\n")
    await w.git(["add", "no-block.txt"])
    await w.git(["commit", "--quiet", "-m", "fix: one\n\nCloses: #41810\n\nThe last paragraph is prose."])
    await w.git(["checkout", "--quiet", "main"])
    const refusal = await refusalOf(w, branch)
    expect(refusal.endsWith("\n\nfix: one\n\nThe last paragraph is prose.\n\nCloses: #41810"), refusal).toBe(true)
    await w.git(["checkout", "--quiet", branch])
    await runPrinted(w, refusal)
    await w.git(["checkout", "--quiet", "main"])
    await expect(submits(w, branch)).resolves.toBeDefined()
  })

  it("accepts the same line once it is in the last paragraph", async () => {
    const w = await world()
    const branch = "task/trailer-block"
    await w.git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(w.work, "trailer.txt"), "in the block\n")
    await w.git(["add", "trailer.txt"])
    await w.git([
      "commit",
      "--quiet",
      "-m",
      "feat: the change lands\n\nCo-Authored-By: Fixture <fixture@yrd.test>\nCloses: #40426",
    ])
    const head = (await w.git(["rev-parse", "HEAD"])).trim()
    await w.git(["checkout", "--quiet", "main"])
    await submit(w.git, "origin", { branch, submitter: "author", target: { branch: "main", remote: "origin" } })
    const status = await readStatus(store(w), "main", branch)
    expect(status.status).toBe("queued")
    expect(head).toHaveLength(40)
  })
})
