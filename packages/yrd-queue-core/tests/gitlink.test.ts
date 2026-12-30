/**
 * @reach fs-walk <fixture-only: gitlink cases use temporary repos and a named git-super binary>
 * Settling at submit and merge: git-super refreshes moved and non-Equal pins,
 * reusing untouched Equal observations for at most ten minutes. An authored gitlink main does not carry waits without
 * ending the change or blocking the next entry; an object no remote can supply
 * is the submitter's failed change, never a queue-owned stuck.
 *
 * Measured 2026-09-02 on the old core: a root gitlink pointed at a branch
 * commit forked on the gitlink, and every later change was judged against a
 * submodule state no main had ever carried. Measured the same day on this
 * core before E4: asking every submodule of the root's tree cost 15 fetches
 * and 13.7 s per judged change.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterAll, beforeEach, expect, it, vi } from "vitest"
import { createProcess } from "@yrd/process"
import type { Process } from "@yrd/process"
import { encodePushIntent } from "git-super/push-intent"
import { readFrozenPushIntent } from "git-super/push-intent"
import { createLocalGitProcess } from "git-super/process"
import * as gitomic from "gitomic"
import type { RefUpdate } from "gitomic"
import {
  createEventQueue,
  collectMovedGitlinks,
  createEventStore,
  drop,
  queueRun,
  readChangeEvents,
  readConfig,
  readStatus,
  setBranchIgnored,
  submit,
} from "../src/index.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import type { Git, QueueRunOptions } from "../src/index.ts"
import { appendChangeEvent } from "../src/events.ts"
import { mergeBases } from "../src/git.ts"
import { readRunLog } from "../src/log.ts"
import { publishMovedGitlinks } from "../src/submit.ts"
import { publishCheckedChildren } from "../src/publication.ts"
import { reviewPublication } from "../src/publication-review.ts"
import { transientPushRetry } from "../src/transient-push.ts"
import { gitSuperBin, siblingGitSuperBin, superprojectRoot } from "../../../tests/support/git-super-bin.ts"

// The root Vitest project seals PATH in its setup beforeEach. Reassert this
// test's checked-out GitSuper after that hook so both test runners use it.
beforeEach(() => {
  process.env.PATH = `${gitSuperBin}:${process.env.PATH ?? ""}`
})

/** The frozen git-super runs DIRECTLY (27098): its request carries no `super`
 *  token, so a git-super child is the executable ending in `git-super`, never a
 *  native `git` re-resolving one on PATH. */
const isGitSuper = (argv: readonly string[], command: string): boolean =>
  argv[0]?.endsWith("git-super") === true && argv.includes(command)

const roots: string[] = []

/** Intercept the real Gitomic publication seam while retaining its shell backend. */
function beforeGitomicPublish(
  before: (repo: string, updates: readonly RefUpdate[], remote?: string) => Promise<void>,
): ReturnType<typeof vi.spyOn> {
  const createBackend = gitomic.createShellBackend
  return vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
    const backend = createBackend(options)
    const publish = backend.publish
    if (publish === undefined) throw new Error("Gitomic shell backend has no publish capability")
    return {
      ...backend,
      publish: async (repo, updates, remote) => {
        await before(repo, updates, remote)
        return publish(repo, updates, remote)
      },
    }
  })
}

afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

type World = Readonly<{
  git: Git
  work: string
  /** A commit the submodule's main carries (behind its tip). */
  onMain: string
  /** A commit on a branch of the submodule that its main does not carry. */
  offMain: string
  /** The newest commit on the submodule's main when the fixture was made. */
  main: string
  options(check?: Readonly<{ run: string; on: readonly ("submit" | "merge")[] }>): Promise<QueueRunOptions>
}>

/**
 * A submodule whose main is `one` then `three`, with a branch `feature` at
 * `two` off `one`; a root whose main records the submodule at `three`.
 */
async function world(plan: Readonly<{ notifyNames?: readonly string[] }> = {}): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-core-gitlink-"))
  roots.push(root)
  // A submodule at a local path: git refuses file transport for submodule
  // clones unless every git in the chain is told. Every git runner below and
  // the queue's own git children read this process's environment when they
  // are made, so it is said here, first.
  process.env.GIT_CONFIG_COUNT = "3"
  // Ownership uses hosted identities; Git itself routes fixture transport locally,
  // including child checkouts created later by the real queue materializer.
  process.env.GIT_CONFIG_KEY_1 = `url.${join(root, "submodule.git")}.insteadOf`
  process.env.GIT_CONFIG_VALUE_1 = "https://git-super.test/owned/submodule.git"
  process.env.GIT_CONFIG_KEY_2 = `url.${join(root, "remote.git")}.insteadOf`
  process.env.GIT_CONFIG_VALUE_2 = "https://git-super.test/owned/root.git"
  process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
  process.env.GIT_CONFIG_VALUE_0 = "always"
  const seed = gitIn(root)
  const identity = async (git: Git): Promise<void> => {
    await git(["config", "user.email", "queue@yrd.test"])
    await git(["config", "user.name", "yrd"])
  }

  const submodule = join(root, "submodule.git")
  const submoduleWork = join(root, "submodule-work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", submodule])
  await seed(["clone", "--quiet", submodule, submoduleWork])
  const cg = gitIn(submoduleWork)
  await identity(cg)
  await cg(["remote", "set-url", "origin", "https://git-super.test/owned/submodule.git"])
  await cg(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(submoduleWork, "lib.txt"), "one\n")
  await cg(["add", "lib.txt"])
  await cg(["commit", "--quiet", "-m", "one"])
  const onMain = (await cg(["rev-parse", "HEAD"])).trim()
  await cg(["checkout", "--quiet", "-b", "feature"])
  writeFileSync(join(submoduleWork, "lib.txt"), "two\n")
  await cg(["commit", "--quiet", "-am", "two, not on main"])
  const offMain = (await cg(["rev-parse", "HEAD"])).trim()
  await cg(["checkout", "--quiet", "main"])
  writeFileSync(join(submoduleWork, "lib.txt"), "three\n")
  await cg(["commit", "--quiet", "-am", "three"])
  const main = (await cg(["rev-parse", "HEAD"])).trim()
  await cg(["push", "--quiet", "origin", "main", "feature"])

  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await identity(git)
  await git(["remote", "set-url", "origin", "https://git-super.test/owned/root.git"])
  await git(["checkout", "--quiet", "-b", "main"])
  // Declare the notify names the case will run: 27198's first-snapshot guard
  // compares a run's declared names with the queue's creation declaration.
  const named = (plan.notifyNames ?? []).map((name) => `  - ${name}:\n      run: "true"\n`).join("")
  writeFileSync(join(work, ".yrd.yml"), named === "" ? "{}\n" : `notify:\n${named}`)
  await git(["submodule", "add", "--quiet", "https://git-super.test/owned/submodule.git", "submodule"])
  await git(["add", ".yrd.yml", ".gitmodules", "submodule"])
  await git(["commit", "--quiet", "-m", "base, with the submodule at its main"])
  await git(["push", "--quiet", "origin", "main"])
  const workdir = join(root, "queue")
  mkdirSync(workdir, { recursive: true })
  return {
    git,
    main,
    offMain,
    onMain,
    options: async (check) => {
      return {
        checks: check === undefined ? [] : [{ name: "submodule-check", on: check.on, run: check.run }],
        configBlob: "test-config",
        publicationReviewPaths: undefined,
        verdictPaths: undefined,
        env: { ...process.env, PATH: `${gitSuperBin}:${process.env.PATH ?? ""}` },
        repo: work,
        target: { branch: "main", remote: "origin" },
        targetSha: await remoteTip(git, "refs/heads/main"),
        tempRoot: join(workdir, "tmp"),
        workdir,
      }
    },
    work,
  }
}

/** A change that moves the submodule's gitlink to `sha`, submitted. */
async function submitGitlink(w: World, branch: string, sha: string): Promise<string> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  const sub = gitIn(join(w.work, "submodule"))
  await sub(["fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*"])
  await sub(["checkout", "--quiet", sha])
  await w.git(["add", "submodule"])
  // The branch is in the message, so two branches recording the same commit in
  // the same second are two heads, not one head under two names.
  await w.git(["commit", "--quiet", "-m", `${branch}: move the submodule gitlink to ${sha.slice(0, 12)}`])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
  return head
}

/** A change that takes the submodule's gitlink OUT of the tree, submitted. */
async function removeGitlink(w: World, branch: string): Promise<string> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  await w.git(["rm", "--quiet", "-r", "--cached", "submodule"])
  await w.git(["config", "-f", ".gitmodules", "--remove-section", "submodule.submodule"])
  await w.git(["add", ".gitmodules"])
  await w.git(["commit", "--quiet", "-m", `${branch}: remove the submodule gitlink`])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
  return head
}

/** A change that touches a file and no gitlink, submitted. */
async function submitFile(w: World, branch: string): Promise<string> {
  await w.git(["checkout", "--quiet", "-b", branch, "main"])
  writeFileSync(join(w.work, `${branch.replace(/\//gu, "-")}.txt`), `${branch}\n`)
  const file = `${branch.replace(/\//gu, "-")}.txt`
  await w.git(["add", file])
  await w.git(["commit", "--quiet", "-m", `${branch}: a file, no gitlink`])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await submit(w.git, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
  return head
}

async function remoteTip(git: Git, ref: string): Promise<string> {
  const tip = (await git(["ls-remote", "--refs", "origin", ref])).trim().split(/\s+/u)[0]
  if (tip === undefined || tip === "") throw new Error(`the remote ref ${ref} is absent`)
  return tip
}

/** Declare an event queue over this fixture's gitlink-bearing main. */
async function createWorldEventQueue(w: World): Promise<void> {
  const target = await remoteTip(w.git, "refs/heads/main")
  const config = await readConfig(w.git, target, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error(`fixture target ${target} lost .yrd.yml`)
  await createEventQueue(eventStore(w), "main", target, config, new Date())
}

function eventStore(w: World): ReturnType<typeof createEventStore> {
  return createEventStore(w.work, "origin", gitIn(w.work).selection)
}

it("resolves the candidate workspace's git-super bin relative to this test file", async () => {
  if (superprojectRoot !== "") {
    expect(gitSuperBin).toBe(siblingGitSuperBin)
    expect(gitSuperBin).toContain("/vendor/git-super/bin")
  } else {
    expect(gitSuperBin).toContain("/node_modules/git-super/bin")
  }
  expect(existsSync(join(gitSuperBin, "git-super"))).toBe(true)
  const w = await world()
  const options = await w.options()
  expect(options.env?.PATH?.split(":")[0]).toBe(gitSuperBin)
})

/** @failure An event queue rejected a gitlink-bearing target before verifying its candidate.
 * @level l3 @consumer queue operator and submitter
 * The flat event-run tests cannot expose the component publication refusal.
 */
it("runs a gitlink-bearing event change through the checked candidate", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const head = await submitFile(w, "task/event-gitlink")

  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [] })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/event-gitlink"] })
  const state = await readStatus(eventStore(w), "main", "task/event-gitlink")
  expect(state).toMatchObject({ status: "merged", commit: head })
  expect(state.candidate).toBe(await remoteTip(w.git, "refs/heads/main"))
})

/** @failure #40044: the publication review misses a protected file inside a changed gitlink.
 * @level l3 @consumer queue publication of root and component targets.
 */
it("refuses a protected component change before publishing any target ref", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const branch = "task/cto-component-publication"
  const ahead = await aheadOfSubmodule(w, "cto-component")
  await submitGitlink(w, branch, ahead)
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  const childBefore = await submoduleMain(w)
  const outcome = await queueRun({
    ...(await w.options()),
    publicationReviewPaths: ["submodule/lib.txt"],
    notify: [],
  })
  expect(outcome).toMatchObject({ exitCode: 1, merged: [], failed: [branch] })
  expect((await readStatus(eventStore(w), "main", branch)).reason).toContain(
    "@gate/yrd-cto-verdict submodule/lib.txt needs a GO for this exact head",
  )
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(childBefore)
})

/** @failure A missing component diff is taken for an unrelated change.
 * @level l2 @consumer the queue's decision to allow or refuse publication.
 */
it("refuses an unreadable component diff without looking up the CTO receipt", async () => {
  const git: Git = async (args) =>
    args[0] === "merge-base"
      ? "a".repeat(40)
      : JSON.stringify({ paths: [], notCompared: [{ path: "submodule", reason: "missing commit" }] })
  const readPublicationVerdict = vi.fn()
  const refusal = await reviewPublication(
    git,
    { publicationReviewPaths: ["submodule/lib.txt"], readPublicationVerdict },
    { head: "b".repeat(40), candidate: "c".repeat(40), targetParent: "a".repeat(40), receipt: "fixture" },
  )
  expect(refusal).toMatchObject({ kind: "refuse", reason: expect.stringMatching(/unread component.*submodule/u) })
  expect(readPublicationVerdict).not.toHaveBeenCalled()
})

/** @failure The host can mistake a component author's change for an independent review. */
it("provides the original root and component commit authors to publication review", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const child = await aheadOfSubmodule(w, "review-authorship")
  const head = await submitGitlink(w, "task/review-authorship", child)
  const target = await remoteTip(w.git, "refs/heads/main")
  const result = await reviewPublication(
    w.git,
    {
      publicationReviewPaths: ["submodule/lib.txt"],
      readPublicationVerdict: async (_receipt, approvedHead, _equivalence, readAuthorship) => {
        const commits = await readAuthorship()
        expect(commits).toEqual([
          expect.objectContaining({ repository: ".", commit: head }),
          expect.objectContaining({ repository: "submodule", commit: child, actorSessions: [] }),
        ])
        return { kind: "go", approvedHead, journalPath: "fixture" }
      },
    },
    { head, candidate: head, targetParent: target, receipt: "fixture" },
  )
  expect(result).toMatchObject({ kind: "go", approvedHead: head })
})

/** @failure A component main moves after the candidate is checked but before the leased child push.
 * @level l3 @consumer queue operator and component author
 * Earlier races cover movement before compose or a root lease after the child push.
 */
it.each(["forward", "forward-unretained", "divergent", "partial", "partial-then-failing", "unmoved"] as const)(
  "handles a %s component main move at publication",
  async (movement) => {
    let w = await world()
    const other = movement.startsWith("partial") ? await addSecondChild(w) : undefined
    if (other !== undefined) w = { ...w, git: gitIn(w.work) }
    await createWorldEventQueue(w)
    const branch = `task/${movement}-component-lease`
    const ahead = await aheadOfSubmodule(w, `authored-${movement}`)
    if (other === undefined) await submitGitlink(w, branch, ahead)
    else await submitTwoChildren(w, branch, other.ahead, ahead)
    const rootBefore = await remoteTip(w.git, "refs/heads/main")
    const component = gitIn(join(dirname(w.work), "submodule-work"))
    let nextMain = w.main
    if (movement === "divergent") nextMain = w.offMain
    else if (movement !== "unmoved") {
      nextMain = (
        await component(["commit-tree", `${w.main}^{tree}`, "-p", w.main, "-m", "external component advance"])
      ).trim()
    }

    await using real = createProcess({ cwd: w.work })
    let moved = false
    const process: Process = {
      ...real,
      async run(request) {
        if (!moved && isGitSuper(request.argv, "push")) {
          moved = true
          if (movement === "forward-unretained") {
            await gitIn(join(dirname(w.work), "submodule.git"))(["update-ref", "-d", `refs/git-super/pins/${ahead}`])
          }
          if (movement === "unmoved") {
            const hook = join(dirname(w.work), "submodule.git", "hooks", "pre-receive")
            writeFileSync(
              hook,
              '#!/bin/sh\nwhile read old new ref; do\n  test "$ref" != refs/heads/main || exit 1\ndone\n',
              {
                mode: 0o755,
              },
            )
          } else {
            await component([
              "push",
              "--quiet",
              `--force-with-lease=refs/heads/main:${w.main}`,
              "origin",
              `${nextMain}:refs/heads/main`,
            ])
          }
        }
        return real.run(request)
      },
    }
    const check = { run: "git rev-parse HEAD", on: ["merge"] as const }
    const first = await queueRun({ ...(await w.options(check)), notify: [], process })
    expect(moved).toBe(true)
    expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
    expect(await submoduleMain(w)).toBe(nextMain)

    if (other !== undefined) {
      expect((await gitIn(other.remote)(["rev-parse", "refs/heads/main"])).trim()).toBe(other.ahead)
    }
    if (movement === "divergent" || movement === "unmoved") {
      expect(first).toMatchObject({ exitCode: 2, merged: [], stuck: [branch] })
      const status = await readStatus(eventStore(w), "main", branch)
      expect(status.reason).toContain("frozen component publication")
      expect(status.reason).toContain("destination-changed (leased-child-push)")
      return
    }

    expect(first).toMatchObject({ exitCode: 0, deferred: [branch], merged: [], stuck: [] })
    const deferred = await readStatus(eventStore(w), "main", branch)
    expect(deferred).toMatchObject({ status: "verifying", reason: expect.stringContaining(nextMain) })
    if (movement === "partial-then-failing") {
      const rejects = { run: "! grep -q authored submodule/lib.txt", on: ["merge"] as const }
      const stopped = await queueRun({ ...(await w.options(rejects)), notify: [] })
      expect(stopped).toMatchObject({ exitCode: 2, merged: [], stuck: [branch] })
      expect((await readStatus(eventStore(w), "main", branch)).reason).toContain(other?.ahead.slice(0, 12))
      return
    }
    const second = await queueRun({ ...(await w.options(check)), notify: [] })
    expect(second).toMatchObject({ exitCode: 0, merged: [branch], stuck: [] })
    const rootAfter = await remoteTip(w.git, "refs/heads/main")
    const merged = await readStatus(eventStore(w), "main", branch)
    if (merged.tip === undefined) throw new Error("merged fixture has no event-chain tip")
    const events = await readChangeEvents(eventStore(w), "main", branch, merged.tip)
    const checked = events.filter((event) => event.type === "merging")
    expect(checked).toHaveLength(2)
    expect(rootAfter).not.toBe(deferred.candidate)
    for (const candidate of [deferred.candidate, rootAfter]) {
      expect(checked).toContainEqual(
        expect.objectContaining({
          props: expect.arrayContaining([
            ["Commit", candidate],
            ["Reason", expect.stringContaining("merge checks passed (submodule-check)")],
          ]),
        }),
      )
    }

    const landed = (await w.git(["rev-parse", `${rootAfter}:submodule`])).trim()
    expect(landed).toBe(await submoduleMain(w))
    const checkParent = async (parent: string) =>
      expect((await component(["merge-base", parent, landed])).trim()).toBe(parent)
    await component(["fetch", "--quiet", "origin", "main"])
    await checkParent(nextMain)
    await checkParent(ahead)
  },
  120_000,
)

/** @failure Repeated forward component updates can keep one checked change rejudging indefinitely.
 * @level l3 @consumer queue operator
 * Each round uses the persisted event chain and actual GitSuper publication against local remotes.
 */
it("stops on the fourth forward component move and reports all four moves", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const branch = "task/forward-component-limit"
  await submitGitlink(w, branch, await aheadOfSubmodule(w, "authored"))
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  const component = gitIn(join(dirname(w.work), "submodule-work"))
  const advances: string[] = []
  await using real = createProcess({ cwd: w.work })

  for (const attempt of [1, 2, 3, 4]) {
    const process: Process = {
      ...real,
      async run(request) {
        if (isGitSuper(request.argv, "push") && advances.length < attempt) {
          const before = advances.at(-1) ?? w.main
          const after = (
            await component([
              "commit-tree",
              `${before}^{tree}`,
              "-p",
              before,
              "-m",
              `external component move ${attempt}`,
            ])
          ).trim()
          await component(["push", "--quiet", "origin", `${after}:refs/heads/main`])
          advances.push(after)
        }
        return real.run(request)
      },
    }
    const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [], process })
    expect(advances).toHaveLength(attempt)
    expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
    expect(await submoduleMain(w)).toBe(advances.at(-1))
    if (attempt < 4) {
      expect(outcome).toMatchObject({ exitCode: 0, deferred: [branch], stuck: [], merged: [] })
    } else {
      expect(outcome).toMatchObject({ exitCode: 2, deferred: [], stuck: [branch], merged: [] })
    }
  }

  const state = await readStatus(eventStore(w), "main", branch)
  expect(state.status).toBe("stuck")
  expect(state.reason).toContain("component recomposition limit")
  for (const advance of advances) expect(state.reason).toContain(advance)
}, 120_000)

/** @failure An HTTP 503 while proving a child advance can be mistaken for a failed push.
 * @level l3 @consumer queue operator
 * A real atomic stale lease must stop the line when the independent Gitomic proof fetch fails.
 */
it("stops when the child ancestry proof fetch returns 503 after an atomic stale lease", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const branch = "task/proof-fetch-503"
  await submitGitlink(w, branch, await aheadOfSubmodule(w, "authored"))
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  const component = gitIn(join(dirname(w.work), "submodule-work"))
  const advance = (await component(["commit-tree", `${w.main}^{tree}`, "-p", w.main, "-m", "external advance"])).trim()
  const fixtureGit = join(dirname(w.work), "git-proof-503")
  writeFileSync(
    fixtureGit,
    [
      "#!/bin/sh",
      "for arg do",
      '  if [ "$arg" = fetch ]; then',
      "    echo 'fatal: unable to access https://git-super.test/owned/submodule.git/: The requested URL returned error: 503' >&2",
      "    exit 128",
      "  fi",
      "done",
      'exec git "$@"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  )

  const createBackend = gitomic.createShellBackend
  const proofFetch = createBackend({ gitExecutable: fixtureGit }).fetchRefs
  if (proofFetch === undefined) throw new Error("fixture Gitomic backend lacks fetchRefs")
  let publishAttempts = 0
  let proofError: string | undefined
  using sleep = vi.spyOn(transientPushRetry, "sleep").mockResolvedValue(undefined)
  using _backend = vi.spyOn(gitomic, "createShellBackend").mockImplementation((options) => {
    const backend = createBackend(options)
    const fetchRefs = backend.fetchRefs
    if (fetchRefs === undefined) throw new Error("Gitomic backend lacks fetchRefs")
    return {
      ...backend,
      async fetchRefs(repo, refs, remote, opts) {
        if (publishAttempts === 0 || refs !== "refs/heads/main") return fetchRefs(repo, refs, remote, opts)
        try {
          return await proofFetch(repo, refs, remote, opts)
        } catch (error) {
          proofError = String(error)
          throw error
        }
      },
    }
  })

  await using real = createProcess({ cwd: w.work })
  const process: Process = {
    ...real,
    async run(request) {
      if (!isGitSuper(request.argv, "push")) return real.run(request)
      publishAttempts++
      if (publishAttempts === 1) await component(["push", "--quiet", "origin", `${advance}:refs/heads/main`])
      const refused = await real.run(request)
      expect(refused.exitCode).toBe(2)
      return refused
    },
  }
  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [], process })
  const status = await readStatus(eventStore(w), "main", branch)

  expect(proofError).toMatch(/git fetch failed \(128\).*returned error: 503/su)
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(advance)
  expect(outcome).toMatchObject({ exitCode: 2, merged: [], stuck: [branch] })
  expect(status).toMatchObject({
    status: "stuck",
    reason: expect.stringContaining("could not verify the component advance"),
  })
  expect(publishAttempts).toBe(1)
  expect(sleep).not.toHaveBeenCalled()
}, 120_000)

/** @failure A child publication transport failure could lose its retry when proof failures stop the line.
 * @level l3 @consumer queue operator
 * Inject the existing GitSuper push-rejected result and let the retry publish the checked candidate normally.
 */
it("retries a 503 from the leased child push itself", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const branch = "task/child-push-503"
  const ahead = await aheadOfSubmodule(w, "authored")
  await submitGitlink(w, branch, ahead)
  let attempts = 0
  using sleep = vi.spyOn(transientPushRetry, "sleep").mockResolvedValue(undefined)
  using stderr = vi.spyOn(globalThis.process.stderr, "write").mockReturnValue(true)
  await using real = createProcess({ cwd: w.work })
  const process: Process = {
    ...real,
    async run(request) {
      if (!isGitSuper(request.argv, "push")) return real.run(request)
      attempts++
      if (attempts !== 1) return real.run(request)
      return {
        exitCode: 2,
        signal: null,
        stderr: "",
        durationMs: 1,
        timedOut: false,
        stdout: JSON.stringify({
          state: "failed",
          partial: false,
          repositories: [],
          detail: {
            code: "push-rejected",
            phase: "leased-child-push",
            message: "git push failed (exit 128)\nfatal: The requested URL returned error: 503",
          },
        }),
      }
    },
  }
  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [], process })

  expect(outcome).toMatchObject({ exitCode: 0, merged: [branch], stuck: [] })
  expect(attempts).toBe(2)
  expect(sleep).toHaveBeenCalledOnce()
  expect(stderr.mock.calls).toEqual([[expect.stringMatching(/transient 5xx push attempt 1\/3 .*returned error: 503/u)]])
  expect(await submoduleMain(w)).toBe(ahead)
  expect(await gitlinkAt(w, await remoteTip(w.git, "refs/heads/main"))).toBe(ahead)
}, 120_000)

/** @failure A well-formed git-super success with an empty repository list records
 * published while no child ref moved — git-super's JSON is taken as the proof of
 * its own push (27098 step 4).
 * @level l3 @consumer queue operator and every component author
 * The frozen push intent, not the JSON, must name the expected child refs.
 */
it("refuses a forged git-super success with an empty repository list (27098)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "forged-empty")
  await submitGitlink(w, "task/forged-empty", ahead)
  const realBin = join(gitSuperBin, "git-super")
  const stub = join(dirname(w.work), "forging-git-super")
  const stubBody = [
    "#!/usr/bin/env bun",
    'import { spawnSync } from "node:child_process"',
    'if (process.argv.includes("push")) {',
    '  process.stdout.write(JSON.stringify({ state: "updated", partial: false, repositories: [] }))',
    "  process.exit(0)",
    "}",
    `const real = spawnSync(${JSON.stringify(realBin)}, process.argv.slice(2), { stdio: "inherit" })`,
    "process.exit(real.status ?? 1)",
    "",
  ].join("\n")
  writeFileSync(stub, stubBody, { mode: 0o755 })
  chmodSync(stub, 0o755)
  const priorBin = process.env.YRD_GIT_SUPER_BIN
  const priorSha = process.env.YRD_GIT_SUPER_SHA
  process.env.YRD_GIT_SUPER_BIN = stub
  try {
    const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [] })
    expect(outcome.merged).toEqual([])
    expect(outcome.exitCode).toBe(2)
    expect(outcome.stuck).toEqual(["task/forged-empty"])
    expect(await submoduleMain(w)).not.toBe(ahead)
  } finally {
    if (priorBin === undefined) delete process.env.YRD_GIT_SUPER_BIN
    else process.env.YRD_GIT_SUPER_BIN = priorBin
    if (priorSha === undefined) delete process.env.YRD_GIT_SUPER_SHA
    else process.env.YRD_GIT_SUPER_SHA = priorSha
  }
}, 120_000)

/** @failure The independent publication proof demands a frozen push intent row for every gitlink the
 * candidate changed, so a change that REMOVES a submodule can never satisfy it: nothing is pushed
 * for a gitlink the candidate takes out, and the queue reports a false "no frozen push intent row".
 * @level l3 @consumer queue operator and every component author
 * A removal is not a move. The proof must require intent only for a gitlink the candidate still
 * declares, exactly as pin-carrier.ts already filters its own rows.
 */
it("merges a change that removes a submodule gitlink, which publishes nothing (28734)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const head = await removeGitlink(w, "task/remove-submodule")

  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [] })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/remove-submodule"] })
  const state = await readStatus(eventStore(w), "main", "task/remove-submodule")
  expect(state).toMatchObject({ status: "merged", commit: head })
}, 120_000)

/** @failure The publication proof read the candidate's frozen push intent only AFTER git-super had
 * already pushed every child branch, so a candidate that failed the LOCAL half of the proof left its
 * component published ahead of the root merge the queue then refused (28734: a withdrawn landing
 * pushed km before the proof refused, main going red on a component no root merge carries).
 * @level l3 @consumer queue operator and every component author
 * The local half of the proof — every gitlink the candidate still declares must be named by its own
 * frozen push intent — reads only the candidate commit, so it runs BEFORE the component push and a
 * refusal moves nothing.
 */
it("refuses a changed gitlink with no frozen intent row before pushing any child (28734)", async () => {
  const root = mkdtempSync(join(tmpdir(), "yrd-core-preplan-"))
  roots.push(root)
  const git = gitIn(root)
  await git(["init", "--quiet", "--initial-branch=main"])
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  // A gitlink needs no checked-out submodule for a tree diff: two real commits name the pins.
  const submodule = join(root, "submodule")
  mkdirSync(submodule)
  const sg = gitIn(submodule)
  await sg(["init", "--quiet", "--initial-branch=main"])
  await sg(["config", "user.email", "queue@yrd.test"])
  await sg(["config", "user.name", "yrd"])
  writeFileSync(join(submodule, "one.txt"), "one\n")
  await sg(["add", "--all"])
  await sg(["commit", "--quiet", "-m", "one"])
  const pin = (await sg(["rev-parse", "HEAD"])).trim()
  writeFileSync(join(submodule, "two.txt"), "two\n")
  await sg(["add", "--all"])
  await sg(["commit", "--quiet", "-m", "two"])
  const moved = (await sg(["rev-parse", "HEAD"])).trim()

  writeFileSync(join(root, "root.txt"), "root\n")
  await git(["add", "--all"])
  await git(["commit", "--quiet", "-m", "root"])
  await git(["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/dep`])
  await git(["commit", "--quiet", "-m", "declare vendor/dep"])
  // The candidate CHANGES the declared gitlink while carrying no frozen push intent at all.
  await git(["update-index", "--add", "--cacheinfo", `160000,${moved},vendor/dep`])
  await git(["commit", "--quiet", "-m", "move vendor/dep"])
  const candidate = (await git(["rev-parse", "HEAD"])).trim()
  writeFileSync(join(root, "marker.txt"), "marker\n")
  await git(["add", "--all"])
  await git(["commit", "--quiet", "-m", "publication marker"])
  const markerTip = (await git(["rev-parse", "HEAD"])).trim()
  const remote = join(root, "origin.git")
  await gitIn(root)(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await git(["remote", "add", "origin", remote])
  const markerRef = "refs/yrd/main/changes/task/landing"
  await git(["push", "--quiet", "origin", `${markerTip}:${markerRef}`])

  // A frozen git-super that RECORDS being asked to push: the ordering claim is precisely that a
  // refusal of the local half never reaches this binary.
  const sentinel = join(root, "pushed")
  const stub = join(root, "sentinel-git-super")
  writeFileSync(
    stub,
    [
      "#!/usr/bin/env bun",
      'import { writeFileSync } from "node:fs"',
      'if (process.argv.includes("push")) {',
      `  writeFileSync(${JSON.stringify(sentinel)}, "pushed\\n")`,
      '  process.stdout.write(JSON.stringify({ state: "updated", partial: false, repositories: [] }))',
      "  process.exit(0)",
      "}",
      "process.exit(1)",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  chmodSync(stub, 0o755)
  const priorBin = process.env.YRD_GIT_SUPER_BIN
  const priorSha = process.env.YRD_GIT_SUPER_SHA
  process.env.YRD_GIT_SUPER_BIN = stub
  process.env.YRD_GIT_SUPER_SHA = "0".repeat(40)
  try {
    const published = await publishCheckedChildren({
      git,
      cwd: root,
      candidate,
      remote: "origin",
      branch: "main",
      marker: { ref: markerRef, tip: markerTip },
    })

    expect(published.state).toBe("refused")
    expect(published.evidence).toContain("no frozen push intent row")
    expect(published.moved).toEqual([])
    expect(existsSync(sentinel)).toBe(false)
  } finally {
    if (priorBin === undefined) delete process.env.YRD_GIT_SUPER_BIN
    else process.env.YRD_GIT_SUPER_BIN = priorBin
    if (priorSha === undefined) delete process.env.YRD_GIT_SUPER_SHA
    else process.env.YRD_GIT_SUPER_SHA = priorSha
  }
}, 60_000)

/** @failure The remote half of the publication proof read every child the frozen intent names, moved or not
 * (30645): 17 serial ssh reads per merge that moved one component, and an unchanged child's remote could refuse a
 * merge that never touched it.
 * @level l2 (`publishCheckedChildren` against real bare child remotes; git-super stubbed)
 * @consumer queue publication proof and G1i, git time per merge
 * A child is read when its own or an ancestor root gitlink changed against the first parent, so nested
 * km/apps/maddoc is read with km. A remote that must not be read points at a missing repository: reading it refuses.
 */
/** Frozen remote addresses are immutable and must never replay embedded credentials. */
it.each(["root", "child"])("refuses %s credentials in a frozen publication before child transport", async (where) => {
  const root = mkdtempSync(join(tmpdir(), "yrd-frozen-auth-"))
  roots.push(root)
  const git = gitIn(root)
  await git(["init", "--quiet", "--initial-branch=main"])
  await git(["config", "user.name", "yrd fixture"])
  await git(["config", "user.email", "fixture@yrd.test"])
  const tree = (await git(["mktree"], "")).trim()
  const base = (await git(["commit-tree", tree, "-m", "base"])).trim()
  const side = (await git(["commit-tree", tree, "-p", base, "-m", "side"])).trim()
  const remote = "https://github.com/yrd-test/root.git"
  const secret = "https://person:fixture-secret@github.com/yrd-test/child.git"
  const intent = Buffer.from(
    JSON.stringify({
      version: 1,
      rootRemote: where === "root" ? secret : remote,
      children: [{ path: "vendor/child", remote: where === "child" ? secret : remote, pin: base }],
    }),
  ).toString("base64")
  const candidate = (
    await git(["commit-tree", tree, "-p", base, "-p", side, "-m", `merge\n\nGit-Super-Push: ${intent}`])
  ).trim()
  const marker = (await git(["commit-tree", tree, "-p", candidate, "-m", "marker"])).trim()
  await git(["update-ref", "refs/heads/main", base])
  const origin = join(root, "origin.git")
  await git(["init", "--quiet", "--bare", origin])
  await git(["remote", "add", "origin", origin])
  const ref = "refs/yrd/main/changes/task/fixture"
  await git(["push", "--quiet", "origin", `${marker}:${ref}`])
  const published = publishCheckedChildren({
    git,
    cwd: root,
    candidate,
    remote: "origin",
    branch: "main",
    marker: { ref, tip: marker },
    env: { ...process.env, YRD_GITHUB_CREDENTIAL_HELPER: "!printf 'quit=1\\n'; exit 1" },
  })
  await expect(published).rejects.toMatchObject({
    message: "Invalid frozen Git Super push intent: remote URLs must not contain credentials, a query or a fragment",
  })
})

it.each([
  { name: "km and nested maddoc moved: both are read, never the unmoved child", change: "km", maddoc: "agrees" },
  { name: "km and nested maddoc moved: a disagreeing maddoc refuses", change: "km", maddoc: "disagrees" },
  { name: "km unmoved reads neither km nor maddoc", change: "other", maddoc: "unread" },
  { name: "a removal expects nothing", change: "remove-other", maddoc: "unread" },
] as const)(
  "publication proof: $name (30645)",
  async ({ change, maddoc }) => {
    const root = mkdtempSync(join(tmpdir(), "yrd-core-moved-proof-"))
    roots.push(root)
    const git = gitIn(root)
    await git(["init", "--quiet", "--initial-branch=main"])
    await git(["config", "user.email", "queue@yrd.test"])
    await git(["config", "user.name", "yrd"])
    // Each child is a real bare remote with two commits; its main is set per case below.
    const child = async (name: string) => {
      const work = join(root, `${name}-work`)
      const bare = join(root, `${name}.git`)
      await git(["init", "--quiet", "--initial-branch=main", work])
      await git(["init", "--quiet", "--bare", "--initial-branch=main", bare])
      const cg = gitIn(work)
      await cg(["config", "user.email", "queue@yrd.test"])
      await cg(["config", "user.name", "yrd"])
      const tips: string[] = []
      for (const file of ["one", "two"]) {
        writeFileSync(join(work, `${file}.txt`), `${file}\n`)
        await cg(["add", "--all"])
        await cg(["commit", "--quiet", "-m", file])
        tips.push((await cg(["rev-parse", "HEAD"])).trim())
      }
      await cg(["push", "--quiet", bare, "main"])
      const remote = `git@github.com:yrd-test/${name}.git`
      return { bare, remote, before: tips[0]!, after: tips[1]! }
    }
    const km = await child("km")
    const nested = await child("maddoc")
    const other = await child("other")
    const read = async (row: { bare: string; remote: string }, main: string | "unread") => {
      if (main === "unread") {
        await git(["config", `url.${join(root, "missing", basename(row.bare))}.insteadOf`, row.remote])
        return
      }
      await git(["config", `url.${row.bare}.insteadOf`, row.remote])
      await gitIn(row.bare)(["update-ref", "refs/heads/main", main])
    }

    writeFileSync(join(root, "root.txt"), "root\n")
    await git(["add", "--all"])
    await git(["commit", "--quiet", "-m", "root"])
    await git(["update-index", "--add", "--cacheinfo", `160000,${km.before},km`])
    await git(["update-index", "--add", "--cacheinfo", `160000,${other.before},other`])
    await git(["commit", "--quiet", "-m", "declare km and other"])
    const base = (await git(["rev-parse", "HEAD"])).trim()
    const side = (await git(["commit-tree", `${base}^{tree}`, "-p", base, "-m", "side"])).trim()
    if (change === "km") await git(["update-index", "--cacheinfo", `160000,${km.after},km`])
    if (change === "other") await git(["update-index", "--cacheinfo", `160000,${other.after},other`])
    if (change === "remove-other") await git(["update-index", "--force-remove", "other"])
    const tree = (await git(["write-tree"])).trim()
    const kmPin = change === "km" ? km.after : km.before
    // When km moves, its nested maddoc pin moves with it; the root diff sees only km.
    const nestedPin = change === "km" ? nested.after : nested.before
    const otherPin = change === "other" ? other.after : other.before
    const row = (path: string, remote: string, pin: string, expected: string) => ({
      path,
      remote,
      pin,
      publication: {
        destination: "refs/heads/main",
        source: pin,
        expectedDestination: { state: "oid" as const, oid: expected },
      },
    })
    // The frozen trailer is the merge's snapshot: a row for every hosted child, nested first, moved or not.
    const intent = encodePushIntent({
      version: 1,
      rootRemote: "git@github.com:yrd-test/root.git",
      children: [
        row("km/apps/maddoc", nested.remote, nestedPin, nested.before),
        row("km", km.remote, kmPin, km.before),
        ...(change === "remove-other" ? [] : [row("other", other.remote, otherPin, other.before)]),
      ],
    })
    const candidate = (
      await git(["commit-tree", tree, "-p", base, "-p", side, "-m", `merge\n\nGit-Super-Push: ${intent}`])
    ).trim()
    const markerTip = (await git(["commit-tree", tree, "-p", candidate, "-m", "publication marker"])).trim()
    const origin = join(root, "origin.git")
    await git(["init", "--quiet", "--bare", "--initial-branch=main", origin])
    await git(["remote", "add", "origin", origin])
    const markerRef = "refs/yrd/main/changes/task/landing"
    await git(["push", "--quiet", "origin", `${markerTip}:${markerRef}`])

    // Remotes: what the proof must read holds its frozen source; what it must not read is missing.
    await read(km, change === "km" ? km.after : "unread")
    await read(nested, maddoc === "agrees" ? nested.after : maddoc === "disagrees" ? nested.before : "unread")
    await read(other, change === "other" ? other.after : "unread")

    const stub = join(root, "updated-git-super")
    writeFileSync(
      stub,
      [
        "#!/usr/bin/env bun",
        'if (process.argv.includes("push")) {',
        '  process.stdout.write(JSON.stringify({ state: "updated", partial: false, repositories: [] }))',
        "  process.exit(0)",
        "}",
        "process.exit(1)",
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
    chmodSync(stub, 0o755)
    const priorBin = process.env.YRD_GIT_SUPER_BIN
    const priorSha = process.env.YRD_GIT_SUPER_SHA
    process.env.YRD_GIT_SUPER_BIN = stub
    process.env.YRD_GIT_SUPER_SHA = "0".repeat(40)
    try {
      const published = await publishCheckedChildren({
        git,
        cwd: root,
        candidate,
        remote: "origin",
        branch: "main",
        marker: { ref: markerRef, tip: markerTip },
      })

      if (maddoc === "disagrees") {
        expect(published.state, published.evidence).toBe("refused")
        expect(published.evidence).toContain(
          `km/apps/maddoc refs/heads/main: expected ${nested.after.slice(0, 12)}, found ${nested.before.slice(0, 12)}`,
        )
      } else expect(published.state, published.evidence).toBe("published")
    } finally {
      if (priorBin === undefined) delete process.env.YRD_GIT_SUPER_BIN
      else process.env.YRD_GIT_SUPER_BIN = priorBin
      if (priorSha === undefined) delete process.env.YRD_GIT_SUPER_SHA
      else process.env.YRD_GIT_SUPER_SHA = priorSha
    }
  },
  60_000,
)

/** @failure A queue round omits bounded reuse and refreshes every component despite a warm Equal observation (26263).
 * @level l3 @consumer queue operator's component refresh budget
 * @testonly none
 * Core tests cannot catch the round caller omitting the existing option.
 */
it("refreshes only the moved component in a round with an untouched warm Equal component", async () => {
  let w = await world()
  await addSecondChild(w)
  w = { ...w, git: gitIn(w.work) }
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "one-moved-component")
  await submitGitlink(w, "task/one-moved-component", ahead)
  // Submit's unbounded local Equal read writes no refresh stamp. Give the
  // unchanged child a real remote observation so this remains a warm-round test.
  const other = gitIn(join(w.work, "other"))
  await other(["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"])
  const otherMain = (await other(["rev-parse", "refs/remotes/origin/main"])).trim()
  const otherOrigin = (await other(["config", "--get", "remote.origin.url"])).trim()
  await other([
    "reflog",
    "write",
    "refs/remotes/origin/main",
    otherMain,
    otherMain,
    `git-super component-main refresh ${otherOrigin}`,
  ])
  const trace = join(dirname(w.work), "round-compose-trace.jsonl")
  await using real = createProcess({ cwd: w.work })
  let compositions = 0
  const recording: Process = {
    ...real,
    async run(request) {
      if (isGitSuper(request.argv, "merge")) {
        compositions++
        return real.run({
          ...request,
          env: { ...request.env, GIT_TRACE2_EVENT: trace, GIT_TRACE2_ENV_VARS: "GIT_SUPER_PHASE" },
        })
      }
      return real.run(request)
    },
  }
  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [], process: recording })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/one-moved-component"] })
  expect(compositions).toBe(1)
  const rows = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { event: string; sid: string; param?: string; value?: string; argv?: string[] })
  const refreshProcesses = new Set(
    rows
      .filter((row) => row.event === "def_param" && row.param === "GIT_SUPER_PHASE" && row.value === "refresh")
      .map((row) => row.sid),
  )
  // Transport descendants inherit the tag; count the fetch itself once.
  const refreshes = rows.filter(
    (row) =>
      row.event === "start" &&
      refreshProcesses.has(row.sid) &&
      row.argv?.includes("fetch") &&
      row.argv.includes("--no-tags"),
  )
  expect(refreshes).toHaveLength(1)
  expect(await submoduleMain(w)).toBe(ahead)
})

/** A refresh stamp on the second child's local main, ageMinutes old, as git-super's own refresh writes it. */
async function stampOtherRefresh(w: World, ageMinutes: number): Promise<void> {
  const other = gitIn(join(w.work, "other"))
  await other(["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"])
  const oid = (await other(["rev-parse", "refs/remotes/origin/main"])).trim()
  const origin = (await other(["config", "--get", "remote.origin.url"])).trim()
  const dated = gitIn(join(w.work, "other"), undefined, undefined, {
    env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() - ageMinutes * 60_000).toISOString() },
  })
  await dated(["reflog", "write", "refs/remotes/origin/main", oid, oid, `git-super component-main refresh ${origin}`])
}

/** The fetches git-super ran in its component-main refresh phase, read from the round's Trace2 file. */
function refreshFetches(trace: string): number {
  const rows = readFileSync(trace, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { event: string; sid: string; param?: string; value?: string; argv?: string[] })
  const refreshProcesses = new Set(
    rows
      .filter((row) => row.event === "def_param" && row.param === "GIT_SUPER_PHASE" && row.value === "refresh")
      .map((row) => row.sid),
  )
  // Transport descendants inherit the tag; count the fetch itself once.
  return rows.filter(
    (row) =>
      row.event === "start" &&
      refreshProcesses.has(row.sid) &&
      row.argv?.includes("fetch") &&
      row.argv.includes("--no-tags"),
  ).length
}

/** @failure A queue round refetches every untouched Equal component main whose 10-minute refresh expired between
 * rounds: 13 of a round's 14 compose fetches (#43222, @cto 896b6d32).
 * @level l3 @consumer queue operator's component refresh budget
 * @testonly none
 * The warm-stamp test above cannot catch it: its stamp is seconds old, under every age bound.
 */
it("reuses an untouched Equal component main refreshed 30 minutes ago and refreshes only the moved one", async () => {
  let w = await world()
  await addSecondChild(w)
  w = { ...w, git: gitIn(w.work) }
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "half-hour-equal-component")
  await submitGitlink(w, "task/half-hour-equal-component", ahead)
  await stampOtherRefresh(w, 30)
  const trace = join(dirname(w.work), "round-half-hour-trace.jsonl")
  await using real = createProcess({ cwd: w.work })
  const mergeOutputs: string[] = []
  const recording: Process = {
    ...real,
    async run(request) {
      if (!isGitSuper(request.argv, "merge")) return real.run(request)
      const result = await real.run({
        ...request,
        env: { ...request.env, GIT_TRACE2_EVENT: trace, GIT_TRACE2_ENV_VARS: "GIT_SUPER_PHASE" },
      })
      mergeOutputs.push(result.stdout)
      return result
    },
  }
  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [], process: recording })
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/half-hour-equal-component"] })
  expect(refreshFetches(trace)).toBe(1)
  expect(await submoduleMain(w)).toBe(ahead)
  // The round's own merge record names the reuse and its age, so a reader sees which main no remote confirmed.
  const reused = mergeOutputs.flatMap((out) => (JSON.parse(out) as { reusedMains?: unknown[] }).reusedMains ?? [])
  expect(reused).toEqual([expect.objectContaining({ path: "other" })])
  const [{ ageSeconds }] = reused as [{ ageSeconds: number }]
  expect(ageSeconds).toBeGreaterThanOrEqual(30 * 60)
  expect(ageSeconds).toBeLessThan(31 * 60)
})

/** @failure Census row 326 deleted the refresh age bound: an untouched component main moved outside the queue after
 * this queue last saw it is reused at any age, and the raise of that move waits for the next real refresh.
 * @level l3 @consumer every writer of a component main outside the queue
 * @testonly none
 */
it("an untouched component main moved outside the queue is reused at any age, naming its age", async () => {
  const age = 90
  let w = await world()
  const second = await addSecondChild(w)
  w = { ...w, git: gitIn(w.work) }
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, `moved-outside-${String(age)}`)
  await submitGitlink(w, `task/moved-outside-${String(age)}`, ahead)
  await stampOtherRefresh(w, age)
  // Someone else advances the untouched component's main after this queue last saw it.
  await gitIn(second.remote)(["update-ref", "refs/heads/main", second.ahead, second.main])
  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [] })
  expect(outcome).toMatchObject({ exitCode: 0, merged: [`task/moved-outside-${String(age)}`] })
  expect(await submoduleMain(w)).toBe(ahead)
  // Never overwritten: nothing this round pushed rewound the outside move.
  expect((await gitIn(second.remote)(["rev-parse", "refs/heads/main"])).trim()).toBe(second.ahead)
  await w.git(["fetch", "--quiet", "origin", "main"])
  const pinned = (await w.git(["ls-tree", "FETCH_HEAD", "other"])).trim().split(/\s+/u)[2]
  expect(pinned).toBe(second.main)
})

/** @failure A stale file-only branch spent remote calls retaining old component pins it never changed (26231).
 * @level l1 @consumer Yrd submit's per-operation SSH budget
 */
it("does not publish a stale target's component pins for a file-only branch", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await w.git(["checkout", "--quiet", "-b", "task/stale-file", "main"])
  writeFileSync(join(w.work, "change.txt"), "file-only work\n")
  await w.git(["add", "change.txt"])
  await w.git(["commit", "--quiet", "-m", "file-only work"])
  await w.git(["checkout", "--quiet", "main"])

  const newer = await advanceSubmodule(w, "new main component pin")
  const sub = gitIn(join(w.work, "submodule"))
  await sub(["fetch", "--quiet", "origin", "main"])
  await sub(["checkout", "--quiet", newer])
  await w.git(["add", "submodule"])
  await w.git(["commit", "--quiet", "-m", "advance component on main"])
  await w.git(["push", "--quiet", "origin", "main"])
  // The persistent store looks Ahead of its stale tracking ref. Submit must
  // observe the already published main before deciding, despite noFetch.
  await sub(["update-ref", "refs/remotes/origin/main", w.main])

  const result = await submit(w.git, "origin", {
    branch: "task/stale-file",
    submitter: "@dev/11",
    target: { branch: "main", remote: "origin" },
  })
  expect(result.verifying.state).toBe("verified")
  expect(result.published).toEqual([])
  expect((await sub(["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(newer)
})

it("publishes exactly the component pin a branch authored", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "authored-pin")
  await w.git(["checkout", "--quiet", "-b", "task/authored-pin", "main"])
  const sub = gitIn(join(w.work, "submodule"))
  await sub(["fetch", "--quiet", "origin", "ahead-authored-pin"])
  await sub(["checkout", "--quiet", ahead])
  await w.git(["add", "submodule"])
  await w.git(["commit", "--quiet", "-m", "author component pin"])
  await w.git(["checkout", "--quiet", "main"])

  const result = await submit(w.git, "origin", {
    branch: "task/authored-pin",
    submitter: "@dev/11",
    target: { branch: "main", remote: "origin" },
  })
  expect(result.published.map(({ path, sha }) => ({ path, sha }))).toEqual([{ path: "submodule", sha: ahead }])
})

it("does not publish a pin unchanged at one of several criss-cross merge bases", async () => {
  const w = await world()
  await w.git(["checkout", "--quiet", "-b", "left", "main"])
  writeFileSync(join(w.work, "left.txt"), "left\n")
  await w.git(["add", "left.txt"])
  await w.git(["commit", "--quiet", "-m", "left work"])
  const left = (await w.git(["rev-parse", "HEAD"])).trim()

  await w.git(["checkout", "--quiet", "-b", "right", "main"])
  const newer = await advanceSubmodule(w, "right pin")
  const sub = gitIn(join(w.work, "submodule"))
  await sub(["fetch", "--quiet", "origin", "main"])
  await sub(["checkout", "--quiet", newer])
  await w.git(["add", "submodule"])
  await w.git(["commit", "--quiet", "-m", "right pin"])
  const right = (await w.git(["rev-parse", "HEAD"])).trim()

  await w.git(["checkout", "--quiet", "left"])
  await w.git(["merge", "--quiet", "--no-ff", right, "-m", "left merges right"])
  const leftMerge = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "right"])
  await w.git(["merge", "--quiet", "--no-ff", left, "-m", "right merges left"])
  const rightMerge = (await w.git(["rev-parse", "HEAD"])).trim()

  const bases = await mergeBases(w.git, leftMerge, rightMerge)
  expect(new Set(bases)).toEqual(new Set([left, right]))
  expect(await collectMovedGitlinks(w.git, w.work, bases, leftMerge)).toEqual([])
  expect(await publishMovedGitlinks(w.git, w.work, bases, leftMerge)).toEqual([])
})

/** @failure A gitlink compose or publication refusal loses its submitter notice or remedy (25741, 29650).
 * @level l3 @consumer the submitter of a change with a diverged component pin
 */
it.each(["compose", "capture"] as const)("sends one failed notice for a gitlink refusal (%s)", async (phase) => {
  const w = await world({ notifyNames: ["submitter"] })
  await createWorldEventQueue(w)
  let ahead: string
  let futureMain: string | undefined
  if (phase === "compose") {
    ahead = await aheadOfSubmodule(w, "submitted-feature")
  } else {
    // Composition refusals do not exercise a frozen-publication capture failure (29650).
    // This branch contains main as parent two, so ordinary ancestry permits the unsafe fast-forward.
    const subRoot = join(w.work, "..", "submodule-work")
    const sub = gitIn(subRoot)
    await sub(["checkout", "--quiet", "-b", "future-main", "main"])
    writeFileSync(join(subRoot, "main-only.txt"), "main advances after submission\n")
    await sub(["add", "main-only.txt"])
    await sub(["commit", "--quiet", "-m", "future component main"])
    futureMain = (await sub(["rev-parse", "HEAD"])).trim()
    await sub(["checkout", "--quiet", "main"])
    await aheadOfSubmodule(w, "submitted-feature")
    await sub(["checkout", "--quiet", "ahead-submitted-feature"])
    await sub(["merge", "--quiet", "--no-ff", "future-main", "-m", "merge main into component task"])
    ahead = (await sub(["rev-parse", "HEAD"])).trim()
    expect((await sub(["rev-parse", `${ahead}^2`])).trim()).toBe(futureMain)
    await sub(["push", "--quiet", "origin", "ahead-submitted-feature"])
  }
  const head = await submitGitlink(w, "task/diverged-pin", ahead)
  if (phase === "compose") await advanceSubmodule(w, "main changed after submit")
  else await gitIn(join(w.work, "..", "submodule-work"))(["push", "--quiet", "origin", "future-main:main"])
  const noticeLog = join(dirname(w.work), "compose-refusal-notice.jsonl")
  const options: QueueRunOptions = {
    ...(await w.options()),
    checks: [],
    notify: [{ name: "submitter", on: ["failed"], run: `cat >> ${noticeLog}` }],
  }

  const outcome = await queueRun(options)
  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/diverged-pin"], merged: [] })
  const status = await readStatus(eventStore(w), "main", "task/diverged-pin")
  expect(status).toMatchObject({ status: "failed", commit: head })
  // A pre-check failure still ran inside a queue round. Without its Run link,
  // the history reader cannot attribute the real journal (34258).
  if (status.tip === undefined) throw new Error("failed fixture has no event-chain tip")
  const events = await readChangeEvents(eventStore(w), "main", "task/diverged-pin", status.tip)
  const failure = events.find((event) => event.type === "failed")
  expect(failure?.props).toContainEqual(["Run", expect.stringMatching(/^q-\S+$/u)])
  expect(status.reason).toContain(phase === "compose" ? "gitlink-compose-refused" : "from its first-parent chain")
  if (phase === "capture") {
    expect(status.reason).toContain("Start a new branch from submodule's current main at the moment you act")
    expect(status.reason).toContain(`this refusal names ${futureMain}, which may have moved`)
    expect(status.reason).toContain("merge the preserved tip into it so current main stays the first parent")
    expect(status.reason).toContain("re-record the gitlink at the merge commit, and retry the normal root compose")
    expect(status.reason).toContain("no force, no rebase, no write to submodule's main, nothing deleted")
    expect(status.reason).toContain("It needs no separate approval")
    expect(status.reason).toContain("If any of those properties does not hold, ask for approval before you act")
  }
  expect(status.reason).toContain("submodule")
  expect(Object.values(status.notices ?? {})).toMatchObject([{ result: "delivered", to: "submitter" }])
  const notices = readFileSync(noticeLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(notices).toMatchObject([
    { record: "failed", change: `task/diverged-pin@${head}`, submitter: "@dev/2", failures: 1 },
  ])

  await queueRun(options)
  expect(readFileSync(noticeLog, "utf8").trim().split("\n")).toHaveLength(1)
})

/** @failure A carrier whose component pin an unrelated landing turned into a SIBLING of component main is bounced for a manual re-cut instead of landing composed (28360).
 * @level l3 @consumer every component author, and the reviewer who re-reads a carrier after component main moves
 * git-super's merge suite composes a diverged gitlink in isolation (merge.test.ts:3333, :3375); no QUEUE round landed one, so nothing proved component main's own commits survive the composition.
 */
it("lands a carrier whose pin became a sibling of component main, composing both sides and keeping main's commits (28360)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const sub = gitIn(join(w.work, "submodule"))
  // The carrier pins a commit off the OLD component main, and an unrelated landing then moves main on the same file:
  // two-sided, neither side contains the other, which is exactly the 28278 shape.
  const pin = await siblingOfSubmodule(w, "carrier")
  await submitGitlink(w, "task/sibling-pin", pin)
  const advanced = await advanceSubmodule(w, "unrelated landing")
  // `advanced` was pushed from the fixture's own component worktree; the queue's checkout needs it before
  // this test can state the divergence it is about.
  await sub(["fetch", "--quiet", "origin", "main"])
  const base = (await sub(["merge-base", pin, advanced])).trim()
  expect(base).not.toBe(pin)
  expect(base).not.toBe(advanced)

  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [] })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/sibling-pin"], failed: [], stuck: [] })
  const target = await remoteTip(w.git, "refs/heads/main")
  const landed = await gitlinkAt(w, target)
  // The landed gitlink is a commit NEITHER side had: the two-parent merge the queue composed, no re-cut by hand.
  expect(landed).not.toBe(pin)
  expect(landed).not.toBe(advanced)
  expect(await submoduleMain(w)).toBe(landed)
  await sub(["fetch", "--quiet", "origin", "main"])
  const parents = (await sub(["rev-list", "--parents", "-n", "1", landed])).trim().split(/\s+/u).slice(1)
  expect(new Set(parents)).toEqual(new Set([pin, advanced]))
  // Component main's own landing is KEPT, and the carrier's work survives beside it.
  expect((await sub(["show", `${landed}:lib.txt`])).trim()).toBe("unrelated landing")
  expect((await sub(["show", `${landed}:sibling.txt`])).trim()).toBe("carrier")
})

/** @failure A carrier whose pin diverged from component main on the SAME file refused without naming the merge the author must run (28360).
 * @level l3 @consumer the component author who has to re-cut
 * The 25741 case lands this shape and asserts the failed notice; it never pins the refusal's own words, so a refusal that stopped naming the re-cut would pass.
 */
it("refuses a carrier whose pin conflicts with component main inside the component, naming the re-cut (28360)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  // `offMain` is off the old main and changes lib.txt; main changed lib.txt too, so the component's OWN merge conflicts.
  const before = await remoteTip(w.git, "refs/heads/main")
  const refusal = await submitGitlink(w, "task/sibling-conflict", w.offMain).then(
    () => undefined,
    (error: unknown) => String(error),
  )

  expect(refusal).toBeDefined()
  expect(refusal).toContain("gitlink-compose-refused")
  expect(refusal).toContain("diverged submodule could not be merged")
  // The exact merge the author must run, and the remedy that says what to do with it.
  expect(refusal).toContain("merge-tree --write-tree")
  // The re-cut names component main as the base and the pin as what merges into it — the direction the
  // publication guard accepts (31558) — and carries the command that performs it.
  expect(refusal).toContain(`next: Re-cut onto ${w.main}`)
  expect(refusal).toContain(`merge --no-ff ${w.offMain}`)
  expect(refusal).toContain("re-record the gitlink, and submit again")
  // Nothing moved: neither the root's gitlink nor the component's main.
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(before)
  expect(await submoduleMain(w)).toBe(w.main)
})

/** @failure A sibling conflict that appears only when main moves under an already-submitted carrier refused quietly, or refused without the re-cut it wants (28360).
 * @level l3 @consumer the component author whose carrier went stale after submit
 * 25741 asserts the failed notice for this shape; nothing pinned the refusal's own words, so a silent or wordless refusal would pass.
 */
it("refuses the same sibling conflict at land, naming the re-cut, when main moves under a submitted carrier (28360)", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  // The pin is a CHILD of main, so the carrier composes cleanly at submit; main then moves on the same file,
  // which is what turns it into a conflicted sibling by the time the round runs.
  const ahead = await aheadOfSubmodule(w, "late-sibling-conflict")
  const head = await submitGitlink(w, "task/late-sibling-conflict", ahead)
  const before = await remoteTip(w.git, "refs/heads/main")
  await advanceSubmodule(w, "unrelated landing")

  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [] })

  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/late-sibling-conflict"], merged: [] })
  const status = await readStatus(eventStore(w), "main", "task/late-sibling-conflict")
  expect(status).toMatchObject({ status: "failed", commit: head })
  expect(status.reason).toContain("gitlink-compose-refused")
  expect(status.reason).toContain("diverged submodule could not be merged")
  expect(status.reason).toContain("merge-tree --write-tree")
  expect(status.reason).toContain(`next: Re-cut onto ${await submoduleMain(w)}`)
  expect(status.reason).toContain(`merge --no-ff ${ahead}`)
  expect(status.reason).toContain("re-record the gitlink, and submit again")
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(before)
})

/** @failure A green root could become visible before its component main carried the checked pin.
 * @level l3 @consumer queue operator and anyone cloning root main
 * The legacy child-first cases do not exercise the event marker and root CAS.
 */
it("publishes the exact checked event component before root main and merged status", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-ahead")
  const head = await submitGitlink(w, "task/event-ahead", ahead)
  const before = await remoteTip(w.git, "refs/heads/main")
  expect(await submoduleMain(w)).toBe(w.main)

  const outcome = await queueRun({
    ...(await w.options({ run: `test "$(git -C submodule rev-parse HEAD)" = '${ahead}'`, on: ["merge"] })),
    notify: [],
  })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/event-ahead"] })
  const target = await remoteTip(w.git, "refs/heads/main")
  expect(target).not.toBe(before)
  expect(await gitlinkAt(w, target)).toBe(ahead)
  expect(await submoduleMain(w)).toBe(ahead)
  const state = await readStatus(eventStore(w), "main", "task/event-ahead")
  expect(state).toMatchObject({ status: "merged", commit: head, candidate: target })
  expect(await w.git(["ls-remote", "--refs", "origin", "refs/yrd/main/candidates/*"])).toBe("")
})

/** @failure #39636: two train slots that move one component can compose against different child histories.
 * @level l3 — real root and component remotes, merge checks and child-first leased publication
 * @consumer queue operator and component authors
 */
it("checks one combined tip and publishes adjacent train slots that advance the same component", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const base = await remoteTip(w.git, "refs/heads/main")
  const firstPin = await aheadOfSubmodule(w, "train-first")
  const secondPin = await siblingOfSubmodule(w, "train-second")
  const firstHead = await submitGitlink(w, "task/train-first-component", firstPin)
  const secondHead = await submitGitlink(w, "task/train-second-component", secondPin)
  expect(await submoduleMain(w)).toBe(w.main)

  const outcome = await queueRun({
    ...(await w.options({
      run: `test "$YRD_BASE_SHA" = '${base}' && test "$(cat submodule/lib.txt)" = train-first && test "$(cat submodule/sibling.txt)" = train-second`,
      on: ["merge"],
    })),
    notify: [],
    train: 4,
  })

  const store = eventStore(w)
  const first = await readStatus(store, "main", "task/train-first-component")
  const second = await readStatus(store, "main", "task/train-second-component")
  const warnings = readRunLog(dirname(outcome.log), outcome.run).filter((line) => line.kind === "warning")
  expect(outcome, JSON.stringify({ warnings, second: { status: second.status, reason: second.reason } })).toMatchObject(
    {
      exitCode: 0,
      merged: ["task/train-first-component", "task/train-second-component"],
    },
  )
  expect(first).toMatchObject({ status: "merged", commit: firstHead })
  expect(second).toMatchObject({ status: "merged", commit: secondHead, candidate: outcome.target })
  expect(second.reason).toContain(`combined merge checks passed at ${outcome.target} from ${base}`)
  expect(await gitlinkAt(w, first.candidate!)).toBe(firstPin)
  const finalPin = await gitlinkAt(w, outcome.target)
  expect(await submoduleMain(w)).toBe(finalPin)
  const lease = await readFrozenPushIntent(createLocalGitProcess(), w.work, outcome.target)
  expect(lease?.children.find((entry) => entry.path === "submodule")?.publication).toMatchObject({
    predecessor: first.candidate,
    expectedDestination: { state: "oid", oid: firstPin },
    source: finalPin,
  })
  expect(readRunLog(dirname(outcome.log), outcome.run)).toContainEqual(
    expect.objectContaining({
      subject: "train-predecessor",
      branch: "task/train-second-component",
      base: first.candidate,
    }),
  )
  const child = gitIn(join(dirname(w.work), "submodule-work"))
  await child(["fetch", "--quiet", "origin", "main"])
  expect((await child(["show", `${finalPin}:lib.txt`])).trim()).toBe("train-first")
  expect((await child(["show", `${finalPin}:sibling.txt`])).trim()).toBe("train-second")
}, 60_000)

/** @failure #39636: deriving on a successor can lose its authored tree or freeze a lease against its provisional child.
 * @level l3 — real derive, merge checks and both leased publications
 * @consumer queue operator and component authors
 */
it("derives the final train successor against the checked predecessor", async () => {
  const w = await world()
  writeFileSync(join(w.work, "generated.marker"), "base\n")
  await w.git(["add", "generated.marker"])
  await w.git(["commit", "--quiet", "-m", "seed the tracked derive output"])
  await w.git(["push", "--quiet", "origin", "main"])
  await createWorldEventQueue(w)
  const firstPin = await aheadOfSubmodule(w, "train-first")
  const first = "task/train-derive-first"
  const second = "task/train-derive-second"
  await submitGitlink(w, first, firstPin)
  const secondHead = await submitGitlink(w, second, await siblingOfSubmodule(w, "train-second"))
  const outcome = await queueRun({
    ...(await w.options({
      run: 'test "$(cat submodule/generated.txt)" = train-second && test "$(cat generated.marker)" = derived',
      on: ["merge"],
    })),
    derive:
      "if test -e submodule/sibling.txt; then cp submodule/sibling.txt submodule/generated.txt && printf 'derived\\n' > generated.marker; fi",
    deriveRootPaths: ["generated.marker"],
    notify: [],
    populateReference: true,
    train: 4,
  })

  const store = eventStore(w)
  const firstStatus = await readStatus(store, "main", first)
  const secondStatus = await readStatus(store, "main", second)
  expect(outcome, secondStatus.reason).toMatchObject({ exitCode: 0, merged: [first, second] })
  expect((await w.git(["rev-list", "--parents", "-n", "1", outcome.target])).trim().split(/\s+/u)).toEqual([
    outcome.target,
    firstStatus.candidate,
    secondHead,
  ])
  expect((await w.git(["show", `${outcome.target}:generated.marker`])).trim()).toBe("derived")
  const finalPin = await gitlinkAt(w, outcome.target)
  expect(await submoduleMain(w)).toBe(finalPin)
  const lease = await readFrozenPushIntent(createLocalGitProcess(), w.work, outcome.target)
  expect(lease?.children.find((entry) => entry.path === "submodule")?.publication).toMatchObject({
    predecessor: firstStatus.candidate,
    expectedDestination: { state: "oid", oid: firstPin },
    source: finalPin,
  })
  const child = gitIn(join(dirname(w.work), "submodule-work"))
  await child(["fetch", "--quiet", "origin", "main"])
  expect((await child(["show", `${finalPin}:lib.txt`])).trim()).toBe("train-first")
  expect((await child(["show", `${finalPin}:sibling.txt`])).trim()).toBe("train-second")
  expect((await child(["show", `${finalPin}:generated.txt`])).trim()).toBe("train-second")
}, 60_000)

/** @failure #39636: a checked successor might publish when its predecessor's child lease fails.
 * @level l3 — real child CAS refusal after both candidates checked
 * @consumer queue operator and component authors
 */
it("recomposes a checked train when the first child lease refuses", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const store = eventStore(w)
  const base = await remoteTip(w.git, "refs/heads/main")
  const first = "task/train-first-component"
  const second = "task/train-second-component"
  await submitGitlink(w, first, await aheadOfSubmodule(w, "train-first"))
  await submitGitlink(w, second, await siblingOfSubmodule(w, "train-second"))
  const component = gitIn(join(dirname(w.work), "submodule-work"))
  const intervening = (
    await component(["commit-tree", `${w.main}^{tree}`, "-p", w.main, "-m", "intervening component commit"])
  ).trim()
  await using real = createProcess({ cwd: w.work })
  let moved = false
  const process: Process = {
    ...real,
    async run(request) {
      if (!moved && isGitSuper(request.argv, "push") && request.argv.includes("--recurse-submodules=only")) {
        expect((await readStatus(store, "main", second)).status).toBe("checking")
        await component(["push", "--quiet", "origin", `${intervening}:refs/heads/main`])
        moved = true
      }
      return real.run(request)
    },
  }
  const check = { run: "test -e submodule/lib.txt", on: ["merge"] as const }

  const refused = await queueRun({ ...(await w.options(check)), notify: [], process, train: 4 })

  expect(moved).toBe(true)
  expect(refused).toMatchObject({ merged: [], deferred: [first, second], target: base })
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(base)
  expect(await submoduleMain(w)).toBe(intervening)
  expect((await readStatus(store, "main", first)).reason).toContain("destination-changed (leased-child-push)")

  const resumed = await queueRun({ ...(await w.options(check)), notify: [], train: 4 })

  expect(resumed).toMatchObject({ exitCode: 0, merged: [first, second] })
  const landed = await readStatus(store, "main", first)
  const pin = await gitlinkAt(w, landed.candidate!)
  const finalLease = await readFrozenPushIntent(createLocalGitProcess(), w.work, resumed.target)
  expect(finalLease?.children.find((entry) => entry.path === "submodule")?.publication).toMatchObject({
    expectedDestination: { state: "oid", oid: pin },
    predecessor: landed.candidate,
  })
}, 60_000)

/** @failure A failed merge check could leave a component main ahead of the root target.
 * @level l3 @consumer queue operator and submitter
 * This uses a real child pin, which flat event-check tests do not have.
 */
it("keeps both event root and child mains still when the candidate check fails", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-rejected")
  await submitGitlink(w, "task/event-rejected", ahead)
  const before = await remoteTip(w.git, "refs/heads/main")

  const outcome = await queueRun({ ...(await w.options({ run: "exit 1", on: ["merge"] })), notify: [] })

  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/event-rejected"], merged: [] })
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(before)
  expect(await submoduleMain(w)).toBe(w.main)
  const state = await readStatus(eventStore(w), "main", "task/event-rejected")
  expect(state).toMatchObject({ status: "failed" })
  expect(state.candidate).toBeDefined()
})

/** @failure A raised component regression was charged to a candidate whose authored file was absent from the failing base.
 * @level l3 @consumer queue operator and submitter
 * The existing failed-check fixture moves an authored gitlink, so it never exercises a queue-raised pin.
 */
it.each([
  { cause: "candidate", command: "test ! -e task-raised-check.txt", status: "failed", exitCode: 1 },
  { cause: "raised pin", command: 'test "$(cat submodule/lib.txt)" = three', status: "stuck", exitCode: 2 },
])("attributes a failed check on a raised gitlink to $cause", async ({ cause, command, status, exitCode }) => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitFile(w, "task/raised-check")
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  const childBefore = await advanceSubmodule(w, "four")
  await expireComponentObservation(w)

  const options = { ...(await w.options({ run: command, on: ["merge"] })), notify: [] }
  const outcome = await queueRun(options)

  expect(outcome.exitCode).toBe(exitCode)
  expect(existsSync(join(options.workdir, "worktrees", outcome.run))).toBe(false)
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(childBefore)
  const state = await readStatus(eventStore(w), "main", "task/raised-check")
  expect(state.status).toBe(status)
  if (cause === "raised pin") expect(state.reason).toContain("settled base submodule-check fail")
})

/** @failure Rechecking only the failed check misses an earlier phase check that prepared or validated its ground.
 * @level l3 @consumer queue operator attributing raised-pin failures
 */
it("runs the declared base phase in order through the failed check", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitFile(w, "task/prefix-check")
  await advanceSubmodule(w, "four")
  await expireComponentObservation(w)
  const rows: Array<{ kind: string; phase?: string; name?: string; result?: string; whose?: string }> = []
  const outcome = await queueRun({
    ...(await w.options()),
    checks: [
      { name: "prefix", on: ["merge"], run: "test -e task-prefix-check.txt" },
      { name: "failed", on: ["merge"], run: "exit 1" },
    ],
    notify: [],
    render: (row) => rows.push(row),
  })

  expect(outcome).toMatchObject({ exitCode: 2, stuck: ["task/prefix-check"] })
  const baseChecks = rows.filter((row) => row.kind === "result" && row.phase === "base")
  expect(baseChecks.map((row) => row.name)).toEqual(["prefix"])
  expect(baseChecks[0]).toMatchObject({ result: "fail", whose: "queue" })
})

/** @failure A base cleanup error replaces an already measured attribution verdict or hides its check log.
 * @level l3 @consumer queue operator and submitter reading a terminal change
 */
it.each([
  { cause: "candidate", command: "test ! -e task-cleanup-check.txt", status: "failed", exitCode: 1 },
  { cause: "base", command: "exit 1", status: "stuck", exitCode: 2 },
])("retains the $cause verdict when settled-base cleanup fails", async ({ command, status, exitCode }) => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitFile(w, "task/cleanup-check")
  await advanceSubmodule(w, "four")
  await expireComponentObservation(w)
  await using real = createProcess({ cwd: w.work })
  let baseCheckRan = false
  let cleanupRejected = false
  const process: Process = {
    ...real,
    run(request) {
      if (request.env?.YRD_CHECK_SCOPE === "settled-base-attribution") baseCheckRan = true
      // #28503: the settled-base tree is returned to the pool, not removed, so
      // the cleanup a verdict must survive is the return's own `clean`.
      if (baseCheckRan && !cleanupRejected && request.argv.includes("clean")) {
        cleanupRejected = true
        throw new Error("fixture settled-base cleanup failed")
      }
      return real.run(request)
    },
  }
  const rows: Array<{ kind: string; reason?: string }> = []

  const outcome = await queueRun({
    ...(await w.options({ run: command, on: ["merge"] })),
    notify: [],
    process,
    render: (row) => rows.push(row),
  })

  expect(baseCheckRan).toBe(true)
  expect(cleanupRejected).toBe(true)
  expect(outcome.exitCode).toBe(exitCode)
  const state = await readStatus(eventStore(w), "main", "task/cleanup-check")
  expect(state.status).toBe(status)
  if (status === "stuck") expect(state.reason).toContain("submodule-check")
  expect(rows.some((row) => row.kind === "warning" && row.reason?.includes("settled-base cleanup"))).toBe(true)
})

/** @failure A final check offer could be lost or a malformed later offer could be silently treated as absent.
 * @level l3 @consumer queue operator reading the base check journal
 */
it.each([
  {
    offer: "usable",
    candidate: 'printf \'YRD-BASE-NARROWING {"env":{"YRD_SETTLED_BASE_AFFECTED_IDS":"one"}}\\n\'; exit 1',
    base: 'test "$YRD_SETTLED_BASE_AFFECTED_IDS" = one',
    scope: "narrowed",
    refused: false,
  },
  {
    offer: "malformed last",
    candidate:
      'printf \'YRD-BASE-NARROWING {"env":{"YRD_SETTLED_BASE_AFFECTED_IDS":"one"}}\\nYRD-BASE-NARROWING not-json\\n\'; exit 1',
    base: 'test -z "$YRD_SETTLED_BASE_AFFECTED_IDS"',
    scope: "full",
    refused: true,
  },
])("journals the $offer offer and base scope", async ({ candidate, base, scope, refused }) => {
  const w = await world()
  await createWorldEventQueue(w)
  await submitFile(w, "task/marker-check")
  await advanceSubmodule(w, "four")
  await expireComponentObservation(w)
  const rows: Array<{ kind: string; phase?: string; scope?: string }> = []
  const run = `if [ "$YRD_CHECK_SCOPE" = settled-base-attribution ]; then ${base}; else ${candidate}; fi`

  const outcome = await queueRun({
    ...(await w.options({ run, on: ["merge"] })),
    notify: [],
    render: (row) => rows.push(row),
  })

  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/marker-check"] })
  expect(rows.some((row) => row.kind === "check" && row.phase === "base" && row.scope === scope)).toBe(true)
  expect(rows.some((row) => row.kind === "narrowing")).toBe(refused)
})

/** @failure A forward move could replace the checked candidate without recording a new judgment.
 * @level l3 @consumer queue operator
 * The frozen source stays visible when the queue records that its publication lease was lost.
 */
it("keeps the checked event candidate visible when a forward component move defers publication", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-third")
  await submitGitlink(w, "task/event-third", ahead)
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  await using real = createProcess({ cwd: w.work })
  let checkedCandidate: string | undefined
  let advancedMain: string | undefined
  const racing: Process = {
    ...real,
    async run(request) {
      if (isGitSuper(request.argv, "push") && checkedCandidate === undefined) {
        const marker = await readStatus(eventStore(w), "main", "task/event-third")
        expect(marker).toMatchObject({ status: "merging" })
        if (marker.candidate === undefined) throw new Error("merging event lost its checked candidate")
        checkedCandidate = marker.candidate
        advancedMain = await advanceSubmodule(w, "a third main value")
      }
      return real.run(request)
    },
  }

  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [], process: racing })

  expect(checkedCandidate).toBeDefined()
  if (advancedMain === undefined) throw new Error("component main did not advance during publication")
  expect(outcome).toMatchObject({ exitCode: 0, deferred: ["task/event-third"], stuck: [], merged: [] })
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(advancedMain)
  const state = await readStatus(eventStore(w), "main", "task/event-third")
  expect(state).toMatchObject({ status: "verifying", candidate: checkedCandidate })
  expect(state.reason).toContain(advancedMain)
})

/** @failure A root lease loss after child publication could strand the event as merging.
 * @level l3 @consumer queue operator
 * The next candidate must be checked against the new root while child main stays at its frozen source.
 */
it("re-verifies an event after a root race and finishes without another child update", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-root-race")
  await submitGitlink(w, "task/event-root-race", ahead)
  let movedAround = ""
  let rootPushesSeen = 0
  using _publication = beforeGitomicPublish(async (_repo, updates, remote) => {
    if (remote === undefined || !updates.some((update) => update.ref === "refs/heads/main")) return
    if (rootPushesSeen++ > 0) return
    expect(await submoduleMain(w)).toBe(ahead)
    await w.git(["checkout", "--quiet", "main"])
    writeFileSync(join(w.work, "around-event.txt"), "around the queue\n")
    await w.git(["add", "around-event.txt"])
    await w.git(["commit", "--quiet", "-m", "root raced after event child publication"])
    await w.git(["push", "--quiet", "origin", "main"])
    movedAround = (await w.git(["rev-parse", "HEAD"])).trim()
  })

  const first = await queueRun({ ...(await w.options()), checks: [], notify: [] })
  expect(first).toMatchObject({ exitCode: 0, deferred: ["task/event-root-race"], merged: [], stuck: [] })
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(movedAround)
  expect(await submoduleMain(w)).toBe(ahead)
  const raced = await readStatus(eventStore(w), "main", "task/event-root-race")
  expect(raced.status).toBe("verifying")
  expect(raced.reason).toContain("lease lost on refs/heads/main")

  await using real = createProcess({ cwd: w.work })
  const childUpdates: string[] = []
  const observed: Process = {
    ...real,
    async run(request) {
      const execution = await real.run(request)
      if (isGitSuper(request.argv, "push")) {
        const parsed = JSON.parse(execution.stdout) as { repositories?: { refs?: { state: string }[] }[] }
        for (const repository of parsed.repositories ?? []) {
          for (const ref of repository.refs ?? []) if (ref.state === "updated") childUpdates.push(ref.state)
        }
      }
      return execution
    },
  }
  const second = await queueRun({ ...(await w.options()), checks: [], notify: [], process: observed })
  expect(second).toMatchObject({ exitCode: 0, merged: ["task/event-root-race"], stuck: [] })
  expect(childUpdates).toEqual([])
  expect(await submoduleMain(w)).toBe(ahead)
})

/** @failure A runner killed after child one could leave child two behind.
 * @level l3 @consumer queue operator
 * A fresh clone has no journal of its own: it composes the change anew, with child one's source already on its main.
 */
it("finishes a two-child event from a cold clone after the runner dies between child pushes", async () => {
  let w = await world()
  const other = await addSecondChild(w)
  w = { ...w, git: gitIn(w.work) }
  await createWorldEventQueue(w)
  const subAhead = await aheadOfSubmodule(w, "event-two-child")
  await submitTwoChildren(w, "task/event-two-child", other.ahead, subAhead)
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  const root = dirname(w.work)
  const gate = join(root, "first-child-finished")
  const hooks = [join(root, "submodule.git/hooks/pre-receive"), join(other.remote, "hooks/pre-receive")]
  for (const hook of hooks) {
    writeFileSync(
      hook,
      `#!/bin/sh
trap 'exit 1' TERM INT HUP
target_main=0
while read old new ref; do
  if test "$ref" = refs/heads/main; then target_main=1; fi
done
if test "$target_main" -eq 1; then
  if ( set -C; : > '${gate}.lock' ) 2>/dev/null; then
    mkdir -p '${gate}'
    exit 0
  else
    i=0
    while test ! -e '${gate}/first-written' && test "$i" -lt 1200; do sleep 0.05; i=$((i+1)); done
    sleep 30 &
    wait $!
    exit 1
  fi
fi
exit 0
`,
    )
    chmodSync(hook, 0o755)
    const after = hook.replace("pre-receive", "post-receive")
    writeFileSync(
      after,
      `#!/bin/sh
while read old new ref; do
  if test "$ref" = refs/heads/main; then
    : > '${gate}/first-written'
  fi
done
exit 0
`,
    )
    chmodSync(after, 0o755)
  }
  const otherMain = async (): Promise<string> => {
    const row = (await gitIn(w.work)(["ls-remote", "--refs", other.remote, "refs/heads/main"])).trim().split(/\s+/u)[0]
    if (row === undefined || row === "") throw new Error("other main disappeared")
    return row
  }
  await using real = createProcess({ cwd: w.work })
  let killed = false
  const interrupting: Process = {
    ...real,
    async run(request) {
      if (!isGitSuper(request.argv, "push")) return real.run(request)
      const controller = new AbortController()
      let finished = false
      const pending = real.run({ ...request, signal: controller.signal }).finally(() => {
        finished = true
      })
      while (!finished) {
        // post-receive runs after the first ref is visible. The other child's
        // pre-receive hook waits, so this is the exact one-child crash window.
        if (existsSync(join(gate, "first-written"))) {
          killed = true
          controller.abort()
          break
        }
        await new Promise((done) => setTimeout(done, 10))
      }
      return pending
    },
  }

  await expect(queueRun({ ...(await w.options()), checks: [], notify: [], process: interrupting })).rejects.toThrow()
  expect(killed).toBe(true)
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
  const marker = await readStatus(eventStore(w), "main", "task/event-two-child")
  expect(marker).toMatchObject({ status: "merging" })
  expect(marker.candidate).toBeDefined()
  expect(
    [await submoduleMain(w), await otherMain()].filter((tip) => tip === subAhead || tip === other.ahead),
  ).toHaveLength(1)

  for (const hook of hooks) {
    writeFileSync(hook, "#!/bin/sh\nexit 0\n")
    writeFileSync(hook.replace("pre-receive", "post-receive"), "#!/bin/sh\nexit 0\n")
  }
  const cold = join(root, "cold-queue")
  await w.git(["clone", "--quiet", join(root, "remote.git"), cold])
  const coldGit = gitIn(cold)
  await coldGit(["remote", "set-url", "origin", "https://git-super.test/owned/root.git"])
  await coldGit(["config", "user.email", "queue@yrd.test"])
  await coldGit(["config", "user.name", "yrd"])
  const resumed = await queueRun({
    ...(await w.options()),
    repo: cold,
    workdir: join(root, "cold-workdir"),
    populateReference: true,
    checks: [],
    notify: [],
  })
  expect(resumed).toMatchObject({ exitCode: 0, merged: ["task/event-two-child"], stuck: [] })
  expect(resumed.target, "composed anew, not the dead round's candidate").not.toBe(marker.candidate)
  expect(await submoduleMain(w)).toBe(subAhead)
  expect(await otherMain()).toBe(other.ahead)
  expect(await remoteTip(w.git, "refs/heads/main")).not.toBe(rootBefore)
})

/** @failure A warm queue store could hide that no remote can supply the change's source.
 * @level l3 @consumer queue operator
 * Restarting from a cold clone must end the change before moving any child branch and name the missing object.
 */
it("fails a change found mid-merge from a cold clone when its child source has vanished", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-vanished")
  await submitGitlink(w, "task/event-vanished", ahead)
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  await using real = createProcess({ cwd: w.work })
  const interrupted: Process = {
    ...real,
    run(request) {
      if (isGitSuper(request.argv, "push")) {
        throw new Error("fixture killed the runner after its durable marker")
      }
      return real.run(request)
    },
  }
  await expect(queueRun({ ...(await w.options()), checks: [], notify: [], process: interrupted })).rejects.toThrow(
    /fixture killed/u,
  )
  const marker = await readStatus(eventStore(w), "main", "task/event-vanished")
  expect(marker).toMatchObject({ status: "merging" })
  expect(await submoduleMain(w)).toBe(w.main)

  const root = dirname(w.work)
  const bare = gitIn(join(root, "submodule.git"))
  await bare(["update-ref", "-d", `refs/git-super/pins/${ahead}`])
  await bare(["update-ref", "-d", "refs/heads/ahead-event-vanished"])
  await bare(["gc", "--prune=now"])
  const cold = join(root, "cold-unfetchable")
  await w.git(["clone", "--quiet", join(root, "remote.git"), cold])
  const coldGit = gitIn(cold)
  await coldGit(["remote", "set-url", "origin", "https://git-super.test/owned/root.git"])
  await coldGit(["config", "user.email", "queue@yrd.test"])
  await coldGit(["config", "user.name", "yrd"])

  const outcome = await queueRun({
    ...(await w.options()),
    repo: cold,
    workdir: join(root, "cold-unfetchable-workdir"),
    populateReference: true,
    checks: [],
    notify: [],
  })
  expect(outcome).toMatchObject({ exitCode: 1, failed: ["task/event-vanished"], stuck: [], merged: [] })
  expect(await remoteTip(w.git, "refs/heads/main")).toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(w.main)
  const state = await readStatus(eventStore(w), "main", "task/event-vanished")
  expect(state).toMatchObject({ status: "failed" })
  expect(state.reason).toContain(ahead)
})

/** @failure A cancellation after the marker could cause this run to write a child for a lost row.
 * @level l3 @consumer queue operator
 * A marked landing must refuse cancellation from the marker append on: the hook fires on the
 * first `rev-parse --absolute-git-dir` once the row is merging: the marker read-back
 * itself (its readRemoteCommit resolves the store through this git) or earlier, never a child write.
 */
it("refuses cancellation after the marker before child publication", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-rival")
  await submitGitlink(w, "task/event-rival", ahead)
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  await using real = createProcess({ cwd: w.work })
  let refused = false
  const interleaved: Process = {
    ...real,
    async run(request) {
      if (!refused && request.argv.includes("rev-parse") && request.argv.includes("--absolute-git-dir")) {
        const state = await readStatus(eventStore(w), "main", "task/event-rival")
        if (state.status === "merging" && state.tip !== undefined) {
          await expect(
            appendChangeEvent(eventStore(w), "main", "task/event-rival", state.tip, {
              type: "cancelled",
              at: new Date(),
              reason: "resubmitted",
            }),
          ).rejects.toThrow(/landing in progress/u)
          await expect(
            drop(eventStore(w), { queue: "main", branch: "task/event-rival", by: "@dev/2" }),
          ).rejects.toThrow(/landing in progress/u)
          refused = true
        }
      }
      return real.run(request)
    },
  }

  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [], process: interleaved })

  expect(refused).toBe(true)
  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/event-rival"], stuck: [] })
  expect(await remoteTip(w.git, "refs/heads/main")).not.toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(ahead)
  // Since 26420 the runner deletes the merged origin branch on landing.
  expect(outcome.branches).toEqual(expect.arrayContaining([expect.stringMatching(/^deleted task\/event-rival at /u)]))
  await expect(remoteTip(w.git, "refs/heads/task/event-rival")).rejects.toThrow(/is absent/u)
  // Calling drop on an already-merged change whose branch was already deleted throws (no branch to drop).
  await expect(drop(eventStore(w), { queue: "main", branch: "task/event-rival", by: "@dev/2" })).rejects.toThrow(
    /is absent; its change already ended merged at .*; there is no branch to drop/u,
  )
  expect((await readStatus(eventStore(w), "main", "task/event-rival")).status).toBe("merged")
})

/** @failure Marker read-back can become stale before Git-super starts its child write.
 * @level l3 @consumer queue operator
 * A resubmit after read-back must wait for the marked landing to settle.
 */
it("refuses resubmit between marker read-back and child push, then admits it after landing", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-rival-after-readback")
  await submitGitlink(w, "task/event-rival-after-readback", ahead)
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  await w.git(["checkout", "--quiet", "task/event-rival-after-readback"])
  writeFileSync(join(w.work, "resubmitted-after-marker.txt"), "new head\n")
  await w.git(["add", "resubmitted-after-marker.txt"])
  await w.git(["commit", "--quiet", "-m", "resubmit after marker"])
  const newHead = (await w.git(["rev-parse", "HEAD"])).trim()
  await w.git(["checkout", "--quiet", "main"])
  await using real = createProcess({ cwd: w.work })
  let refusal: unknown
  let attempted = false
  let childBeforeAttempt = ""
  let childAfterAttempt = ""
  const interleaved: Process = {
    ...real,
    async run(request) {
      if (!attempted && isGitSuper(request.argv, "push")) {
        attempted = true
        const state = await readStatus(eventStore(w), "main", "task/event-rival-after-readback")
        expect(state).toMatchObject({ status: "merging" })
        childBeforeAttempt = await submoduleMain(w)
        try {
          await submit(w.git, "origin", {
            branch: "task/event-rival-after-readback",
            submitter: "@dev/2",
            target: { branch: "main", remote: "origin" },
          })
        } catch (error) {
          refusal = error
        }
        childAfterAttempt = await submoduleMain(w)
      }
      return real.run(request)
    },
  }

  const landed = await queueRun({ ...(await w.options()), checks: [], notify: [], process: interleaved })

  expect(attempted).toBe(true)
  expect(String(refusal)).toMatch(/landing in progress.*resubmit after.*merged.*failed.*stuck.*resume/u)
  expect(childBeforeAttempt).toBe(w.main)
  expect(childAfterAttempt).toBe(w.main)
  expect(landed).toMatchObject({ exitCode: 0, merged: ["task/event-rival-after-readback"] })
  expect(await remoteTip(w.git, "refs/heads/main")).not.toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(ahead)
  expect((await readStatus(eventStore(w), "main", "task/event-rival-after-readback")).status).toBe("merged")
  const resubmitted = await submit(w.git, "origin", {
    branch: "task/event-rival-after-readback",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
  })
  expect(resubmitted).toMatchObject({ head: newHead, retry: false })
  expect((await readStatus(eventStore(w), "main", "task/event-rival-after-readback")).status).toBe("queued")
})

/** @failure Ignoring a merging row could move its tip after marker read-back and strand a child write.
 * @level l3 @consumer queue operator
 * Ignore must wait for settlement just like a resubmit, then be admitted.
 */
it("refuses ignore between marker read-back and child push, then admits it after landing", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-ignore-after-readback")
  await submitGitlink(w, "task/event-ignore-after-readback", ahead)
  await w.git(["checkout", "--quiet", "task/event-ignore-after-readback"])
  writeFileSync(join(w.work, "ignored-after-marker.txt"), "new head\n")
  await w.git(["add", "ignored-after-marker.txt"])
  await w.git(["commit", "--quiet", "-m", "resubmit after ignore landing"])
  await w.git(["checkout", "--quiet", "main"])
  await using real = createProcess({ cwd: w.work })
  let refusal: unknown
  let attempted = false
  let childBeforeAttempt = ""
  let childAfterAttempt = ""
  const interleaved: Process = {
    ...real,
    async run(request) {
      if (!attempted && isGitSuper(request.argv, "push")) {
        attempted = true
        expect(await readStatus(eventStore(w), "main", "task/event-ignore-after-readback")).toMatchObject({
          status: "merging",
        })
        childBeforeAttempt = await submoduleMain(w)
        try {
          await setBranchIgnored(eventStore(w), {
            queue: "main",
            branch: "task/event-ignore-after-readback",
            by: "@dev/2",
            ignored: true,
            reason: "operator hold",
          })
        } catch (error) {
          refusal = error
        }
        childAfterAttempt = await submoduleMain(w)
      }
      return real.run(request)
    },
  }

  const landed = await queueRun({ ...(await w.options()), checks: [], notify: [], process: interleaved })

  expect(attempted).toBe(true)
  expect(String(refusal)).toMatch(/yrd-ignore-change-landing/u)
  expect(childBeforeAttempt).toBe(w.main)
  expect(childAfterAttempt).toBe(w.main)
  expect(landed).toMatchObject({ exitCode: 0, merged: ["task/event-ignore-after-readback"], stuck: [] })
  expect(await submoduleMain(w)).toBe(ahead)
  expect((await readStatus(eventStore(w), "main", "task/event-ignore-after-readback")).status).toBe("merged")
  await submit(w.git, "origin", {
    branch: "task/event-ignore-after-readback",
    submitter: "@dev/2",
    target: { branch: "main", remote: "origin" },
  })
  expect((await readStatus(eventStore(w), "main", "task/event-ignore-after-readback")).status).toBe("queued")
  await setBranchIgnored(eventStore(w), {
    queue: "main",
    branch: "task/event-ignore-after-readback",
    by: "@dev/2",
    ignored: true,
    reason: "operator hold",
  })
  expect((await readStatus(eventStore(w), "main", "task/event-ignore-after-readback")).ignored).toEqual({
    reason: "operator hold",
    by: "@dev/2",
  })
})

/** @failure A resumed marked landing could be cancelled by the deleted-branch prepass.
 * @level l3 @consumer queue operator
 * A missing branch name must wait while the frozen candidate settles.
 */
it("finishes a marked event after its branch is deleted before resume", async () => {
  const w = await world()
  await createWorldEventQueue(w)
  const ahead = await aheadOfSubmodule(w, "event-deleted-during-landing")
  await submitGitlink(w, "task/event-deleted-during-landing", ahead)
  const rootBefore = await remoteTip(w.git, "refs/heads/main")
  await using real = createProcess({ cwd: w.work })
  const interrupted: Process = {
    ...real,
    run(request) {
      if (isGitSuper(request.argv, "push")) {
        throw new Error("fixture stops after merging marker")
      }
      return real.run(request)
    },
  }
  await expect(queueRun({ ...(await w.options()), checks: [], notify: [], process: interrupted })).rejects.toThrow(
    /fixture stops after merging marker/u,
  )
  expect((await readStatus(eventStore(w), "main", "task/event-deleted-during-landing")).status).toBe("merging")
  await w.git(["push", "--quiet", "origin", ":refs/heads/task/event-deleted-during-landing"])

  const resumed = await queueRun({ ...(await w.options()), checks: [], notify: [] })

  expect(resumed).toMatchObject({ exitCode: 0, merged: ["task/event-deleted-during-landing"], stuck: [] })
  expect(await remoteTip(w.git, "refs/heads/main")).not.toBe(rootBefore)
  expect(await submoduleMain(w)).toBe(ahead)
  expect((await readStatus(eventStore(w), "main", "task/event-deleted-during-landing")).status).toBe("merged")
})

/** @failure A nested pin behind its own main could be treated as a publication target.
 * @level l3 @consumer queue operator
 * A file-only event merge must leave both component branches at their observed mains.
 */
it("keeps a nested behind-main event pin without publishing either child", async () => {
  let w = await world()
  const nested = await addNestedSubmodule(w)
  w = { ...w, git: gitIn(w.work) }
  await createWorldEventQueue(w)
  await submitFile(w, "task/event-nested-behind")

  const outcome = await queueRun({ ...(await w.options()), checks: [], notify: [] })

  expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/event-nested-behind"], stuck: [] })
  expect(await submoduleMain(w)).toBe(nested.submoduleMain)
  const leaf = (
    await gitIn(w.work)(["ls-remote", "--refs", "https://git-super.test/owned/leaf.git", "refs/heads/main"])
  )
    .trim()
    .split(/\s+/u)[0]
  expect(leaf).toBe(nested.leafMain)
  expect(nested.leafRecorded).not.toBe(nested.leafMain)
})

/** @failure Bundle construction and publication select different branch-authored nested pins (27143).
 * @level l2 @consumer contained submit client and credentialed publisher
 * @testonly none
 * Existing publication assertions cannot observe the shared plan or prove collection makes no retention writes.
 */
it("collects and publishes the same nested pins that the branch authored", async () => {
  let w = await world()
  await addNestedSubmodule(w)
  w = { ...w, git: gitIn(w.work) }
  await createWorldEventQueue(w)
  const root = dirname(w.work)
  const leafWork = gitIn(join(root, "leaf-work"))
  await leafWork(["checkout", "--quiet", "-b", "nested-feature", "main"])
  writeFileSync(join(root, "leaf-work", "leaf.txt"), "authored leaf\n")
  await leafWork(["commit", "--quiet", "-am", "author nested leaf"])
  const leafAhead = (await leafWork(["rev-parse", "HEAD"])).trim()
  await leafWork(["push", "--quiet", "origin", "nested-feature"])

  const subWork = gitIn(join(root, "submodule-work"))
  await subWork(["checkout", "--quiet", "-b", "nested-feature", "main"])
  const leaf = gitIn(join(root, "submodule-work", "apps", "leaf"))
  await leaf(["fetch", "--quiet", "origin", "nested-feature"])
  await leaf(["checkout", "--quiet", leafAhead])
  await subWork(["add", "apps/leaf"])
  await subWork(["commit", "--quiet", "-m", "author nested pin"])
  const subAhead = (await subWork(["rev-parse", "HEAD"])).trim()
  await subWork(["push", "--quiet", "origin", "nested-feature"])

  await w.git(["checkout", "--quiet", "-b", "task/nested-pin", "main"])
  const base = (await w.git(["rev-parse", "main"])).trim()
  const subBase = (await w.git(["rev-parse", `${base}:submodule`])).trim()
  const sub = gitIn(join(w.work, "submodule"))
  await sub(["fetch", "--quiet", "origin", "nested-feature"])
  await sub(["checkout", "--quiet", subAhead])
  await sub(["submodule", "update", "--init", "--recursive"])
  await w.git(["add", "submodule"])
  await w.git(["commit", "--quiet", "-m", "carry nested pin"])
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const leafBase = (await sub(["rev-parse", `${subBase}:apps/leaf`])).trim()
  const pins = await collectMovedGitlinks(w.git, w.work, [base], head)
  const expected = [
    { path: "submodule", sha: subAhead, bases: [subBase] },
    { path: "submodule/apps/leaf", sha: leafAhead, bases: [leafBase] },
  ]
  expect(pins.map(({ path, sha, bases }) => ({ path, sha, bases }))).toEqual(expected)
  for (const pin of pins) {
    expect((await pin.child(["ls-remote", "--refs", "origin", pin.ref])).trim()).toBe("")
  }
  await w.git(["checkout", "--quiet", "main"])

  const result = await submit(w.git, "origin", {
    branch: "task/nested-pin",
    submitter: "@dev/11",
    target: { branch: "main", remote: "origin" },
  })
  expect(result.published.map(({ path, sha }) => ({ path, sha }))).toEqual(
    expected.map(({ path, sha }) => ({ path, sha })),
  )
})

async function gitlinkAt(w: World, commit: string): Promise<string> {
  const row = (await w.git(["ls-tree", commit, "--", "submodule"])).trim().split(/\s+/u)
  return row[2] ?? ""
}

/** Attribution fixtures require the queue to discover a newer child main: write the stamp under another message, so
 * it is not a refresh this queue can reuse (a refresh stamp itself no longer has an age bound, row 326). */
async function expireComponentObservation(w: World): Promise<void> {
  const sub = gitIn(join(w.work, "submodule"))
  const oid = (await sub(["rev-parse", "refs/remotes/origin/main"])).trim()
  await sub(["reflog", "write", "refs/remotes/origin/main", oid, oid, "git-super fixture: not a refresh"])
}

async function advanceSubmodule(w: World, contents: string): Promise<string> {
  const submoduleWork = join(w.work, "..", "submodule-work")
  const submodule = gitIn(submoduleWork)
  await submodule(["checkout", "--quiet", "main"])
  writeFileSync(join(submoduleWork, "lib.txt"), `${contents}\n`)
  await submodule(["commit", "--quiet", "-am", contents])
  await submodule(["push", "--quiet", "origin", "main"])
  return (await submodule(["rev-parse", "HEAD"])).trim()
}

/**
 * A commit on top of the submodule's main that main does not carry yet, pushed
 * under a branch so the queue can fetch it: the shape 24454 lands through the
 * root queue, with nobody fast-forwarding the submodule by hand.
 */
async function aheadOfSubmodule(w: World, contents: string): Promise<string> {
  const submoduleWork = join(w.work, "..", "submodule-work")
  const submodule = gitIn(submoduleWork)
  await submodule(["checkout", "--quiet", "-b", `ahead-${contents}`, "main"])
  writeFileSync(join(submoduleWork, "lib.txt"), `${contents}\n`)
  await submodule(["commit", "--quiet", "-am", `${contents}, ahead of main`])
  await submodule(["push", "--quiet", "origin", `ahead-${contents}`])
  await submodule(["checkout", "--quiet", "main"])
  return (await submodule(["rev-parse", `ahead-${contents}`])).trim()
}

/**
 * A commit off the component's OLD main that the NEW main does not carry: the
 * shape a carrier's pin takes when an unrelated landing moves component main
 * under it (28360). The pushed branch is what makes it fetchable.
 */
async function siblingOfSubmodule(w: World, contents: string): Promise<string> {
  const submoduleWork = join(w.work, "..", "submodule-work")
  const submodule = gitIn(submoduleWork)
  await submodule(["checkout", "--quiet", "-b", `sibling-${contents}`, w.onMain])
  writeFileSync(join(submoduleWork, "sibling.txt"), `${contents}\n`)
  await submodule(["add", "sibling.txt"])
  await submodule(["commit", "--quiet", "-m", `${contents}, off the old main`])
  await submodule(["push", "--quiet", "origin", `sibling-${contents}`])
  await submodule(["checkout", "--quiet", "main"])
  return (await submodule(["rev-parse", `sibling-${contents}`])).trim()
}

async function submoduleMain(w: World): Promise<string> {
  const tip = (await w.git(["ls-remote", "--refs", "https://git-super.test/owned/submodule.git", "refs/heads/main"]))
    .trim()
    .split(/\s+/u)[0]
  if (tip === undefined || tip === "") throw new Error("the submodule remote has no main")
  return tip
}

/** A second owned child remote, with an unpublished commit ahead of its main. */
async function addSecondChild(w: World): Promise<Readonly<{ main: string; ahead: string; remote: string }>> {
  const root = dirname(w.work)
  const remote = join(root, "other.git")
  const work = join(root, "other-work")
  process.env.GIT_CONFIG_COUNT = "4"
  process.env.GIT_CONFIG_KEY_3 = `url.${remote}.insteadOf`
  process.env.GIT_CONFIG_VALUE_3 = "https://git-super.test/owned/other.git"
  const rootGit = gitIn(w.work)
  await rootGit(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await rootGit(["clone", "--quiet", remote, work])
  const other = gitIn(work)
  await other(["config", "user.email", "queue@yrd.test"])
  await other(["config", "user.name", "yrd"])
  await other(["remote", "set-url", "origin", "https://git-super.test/owned/other.git"])
  await other(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, "other.txt"), "base\n")
  await other(["add", "other.txt"])
  await other(["commit", "--quiet", "-m", "other base"])
  const main = (await other(["rev-parse", "HEAD"])).trim()
  await other(["push", "--quiet", "origin", "main"])
  await other(["checkout", "--quiet", "-b", "ahead", "main"])
  writeFileSync(join(work, "other.txt"), "ahead\n")
  await other(["commit", "--quiet", "-am", "other ahead"])
  const ahead = (await other(["rev-parse", "HEAD"])).trim()
  await other(["push", "--quiet", "origin", "ahead"])
  await other(["checkout", "--quiet", "main"])
  await rootGit(["checkout", "--quiet", "main"])
  await rootGit(["submodule", "add", "--quiet", "https://git-super.test/owned/other.git", "other"])
  await rootGit(["add", ".gitmodules", "other"])
  await rootGit(["commit", "--quiet", "-m", "add second owned component"])
  await rootGit(["push", "--quiet", "origin", "main"])
  return { main, ahead, remote }
}

async function submitTwoChildren(w: World, branch: string, otherAhead: string, subAhead: string): Promise<void> {
  const rootGit = gitIn(w.work)
  await rootGit(["checkout", "--quiet", "-b", branch, "main"])
  for (const [path, sha] of [
    ["other", otherAhead],
    ["submodule", subAhead],
  ] as const) {
    const child = gitIn(join(w.work, path))
    await child(["fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*"])
    await child(["checkout", "--quiet", sha])
  }
  await rootGit(["add", "other", "submodule"])
  await rootGit(["commit", "--quiet", "-m", `${branch}: advance both components`])
  await rootGit(["checkout", "--quiet", "main"])
  await submit(rootGit, "origin", { branch, submitter: "@dev/2", target: { branch: "main", remote: "origin" } })
}

/**
 * One level deeper than `world()`: `apps/leaf` inside the submodule, which is
 * the shape `km/apps/maddoc` has in production.
 *
 * The leaf's own main is then moved ON, so the pin the submodule records for it
 * is BEHIND. That is the ordinary resting state of a nested pin -- the leaf's
 * main moves independently of the parent that records it -- and it is what
 * makes `kept-behind` the common case rather than an exotic one.
 */
async function addNestedSubmodule(
  w: World,
): Promise<Readonly<{ leafRecorded: string; leafMain: string; submoduleMain: string }>> {
  const root = join(w.work, "..")
  const seed = gitIn(root)
  // A fourth transport rewrite, beside the three `world()` declared. Ownership
  // is decided on the hosted identity, so the leaf needs one of its own or
  // git-super records it `as-written` and never asks its main anything.
  process.env.GIT_CONFIG_COUNT = "4"
  process.env.GIT_CONFIG_KEY_3 = `url.${join(root, "leaf.git")}.insteadOf`
  process.env.GIT_CONFIG_VALUE_3 = "https://git-super.test/owned/leaf.git"

  const leaf = join(root, "leaf.git")
  const leafWork = join(root, "leaf-work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", leaf])
  await seed(["clone", "--quiet", leaf, leafWork])
  const lg = gitIn(leafWork)
  await lg(["config", "user.email", "queue@yrd.test"])
  await lg(["config", "user.name", "yrd"])
  await lg(["remote", "set-url", "origin", "https://git-super.test/owned/leaf.git"])
  await lg(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(leafWork, "leaf.txt"), "leaf one\n")
  await lg(["add", "leaf.txt"])
  await lg(["commit", "--quiet", "-m", "leaf one"])
  await lg(["push", "--quiet", "origin", "main"])
  const leafRecorded = (await lg(["rev-parse", "HEAD"])).trim()

  const submoduleWork = join(root, "submodule-work")
  const sg = gitIn(submoduleWork)
  await sg(["checkout", "--quiet", "main"])
  await sg(["submodule", "add", "--quiet", "https://git-super.test/owned/leaf.git", "apps/leaf"])
  await sg(["add", ".gitmodules", "apps/leaf"])
  await sg(["commit", "--quiet", "-m", "the submodule gains a nested app"])
  await sg(["push", "--quiet", "origin", "main"])
  const submoduleMain = (await sg(["rev-parse", "HEAD"])).trim()

  // The leaf's main moves on AFTER the submodule pinned it, so the recorded
  // nested pin is behind its own main without anybody doing anything wrong.
  writeFileSync(join(leafWork, "leaf.txt"), "leaf two\n")
  await lg(["commit", "--quiet", "-am", "leaf two"])
  await lg(["push", "--quiet", "origin", "main"])
  const leafMain = (await lg(["rev-parse", "HEAD"])).trim()

  const sub = gitIn(join(w.work, "submodule"))
  await w.git(["checkout", "--quiet", "main"])
  await sub(["fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*"])
  await sub(["checkout", "--quiet", submoduleMain])
  // The queue BORROWS from this checkout as its reference, and git-super
  // refuses to borrow from a reference that carries no store for a gitlink --
  // at any depth. Without this the run ends stuck on "the reference holds no
  // object store for apps/leaf", which is the materializer doing its job and
  // says nothing about the state under test.
  await sub(["submodule", "update", "--init", "--recursive"])
  await w.git(["add", "submodule"])
  await w.git(["commit", "--quiet", "-m", "root records the submodule that carries the nested app"])
  await w.git(["push", "--quiet", "origin", "main"])
  return { leafMain, leafRecorded, submoduleMain }
}
