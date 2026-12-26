/**
 * @reach fs-walk <fixture-only: a temporary bare remote and a real author clone with an issues.yml>
 * @failure A `Closes:` trailer closes its issue although the commit carrying it was undone again inside the same
 *          landing (the cdde7969 shape: hh's hab1 firewall was false-closed), and no merged event names the trailer
 *          commit or the commit that took its change back.
 * @level l2 (the real `yrd queue up` service against a bare remote and an issues.yml provider)
 * @consumer Yrd post-merge closer deciding whether a closing trailer survived its own landing (hh 38978)
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { safeRemoveSync } from "removely"
import { coreQueueCommand } from "../src/queue-core-commands.ts"
import { createPostMerge, readPostMergeIssueDiagnostics } from "../src/post-merge.ts"
import type { IssueEventLaunch, IssueEventLaunchInput } from "../src/issue-event-edge.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { openEvents } from "../../yrd-queue-core/src/git.ts"
import {
  changeInput,
  changesRef,
  createEventStore,
  createEventQueue,
  readConfig,
  readStatus,
  submit,
  trailerEffectId,
} from "@yrd/queue-core"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

const fakeProvider = join(import.meta.dirname, "support", "fake-issues-provider.ts")

/** One queue on a bare remote, an author clone, and a provider that logs each close key. */
const world = async (declaration: Record<string, unknown> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "yrd-38978-"))
  roots.push(root)
  const remote = join(root, "remote.git")
  const repo = join(root, "author")
  const workdir = join(root, "queue")
  mkdirSync(workdir)
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, repo])
  const git = gitIn(repo)
  const closeCalls = join(root, "close-calls.jsonl")
  await git(["config", "user.email", "provider@yrd.test"])
  await git(["config", "user.name", "fixture"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(repo, ".yrd.yml"), JSON.stringify(declaration))
  writeFileSync(
    join(repo, "issues.yml"),
    JSON.stringify({
      resolve: [process.execPath, fakeProvider, "resolve", "<raw>"],
      // The placeholders a write verb carries: <key> <reason> <id>; the call log is the test's evidence.
      close: [
        "sh",
        "-c",
        'printf "%s\\t%s\\t%s\\t%s\\n" "$1" "$3" "$GIT_AUTHOR_NAME" "$BD_ACTOR" >> "$4"; printf \'{"applied":true}\\n\'',
        "close",
        "<key>",
        "<reason>",
        "<id>",
        closeCalls,
      ],
      // Declared so a merged event is writable at all; the launcher below is what records it here.
      event: ["sh", "-c", "exit 0", "event", "<kind>", "<raw>", "<source>", "<text>", "<id>"],
    }),
  )
  await git(["add", "."])
  await git(["commit", "--quiet", "-m", "queue"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { remote: "origin", branch: "main" })
  if (config === undefined) throw new Error("fixture queue lost config")
  const store = createEventStore(repo, "origin", git.selection)
  const queueTip = await createEventQueue(store, "main", target, config, new Date())
  const queue = async (branch: string) => {
    await git(["checkout", "--quiet", "-b", branch, "origin/main"])
    return branch
  }
  return { root, repo, workdir, git, closeCalls, queue, store, target, queueTip }
}

const closedKeys = (path: string): string[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\t")[0] as string)
    : []

/**
 * @cto ea5c5f52: a path with a glob character is a literal path here. Without `--literal-pathspecs` the trailer
 * commit's `rules[1].txt` would read as a glob matching the surviving `rules1.txt`, the net diff would look non-empty
 * and the reverted change would close an issue it never delivered.
 */
it("reads a path with a glob character as a literal path", async () => {
  const { repo, workdir, git, closeCalls, queue } = await world()
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  await queue("task/glob")
  writeFileSync(join(repo, "rules[1].txt"), "the change that is later taken back\n")
  await git(["add", "rules[1].txt"])
  await git(["commit", "--quiet", "-m", "feat: a ruleset with a bracketed name\n\nCloses: issue-glob"])
  const trailerCommit = (await git(["rev-parse", "HEAD"])).trim()
  await git(["rm", "--quiet", "rules[1].txt"])
  await git(["commit", "--quiet", "-m", "fix: take the bracketed ruleset out\n\nRefs: issue-glob"])
  const superseding = (await git(["rev-parse", "HEAD"])).trim()
  // The decoy: a surviving file the glob would match if the path were not literal.
  writeFileSync(join(repo, "rules1.txt"), "survives\n")
  await git(["add", "rules1.txt"])
  await git(["commit", "--quiet", "-m", "docs: the surviving sibling"])
  await submit(git, "origin", {
    branch: "task/glob",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (!merged.includes("task/glob")) return
            await vi.waitFor(() => expect(launches.some((launch) => launch.opId.includes("superseded"))).toBe(true), {
              timeout: 20000,
            })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  expect(closedKeys(closeCalls), "the glob-matching sibling does not keep a reverted change alive").toEqual([])
  const refused = launches.find((launch) => launch.issue === "issue-glob" && launch.opId.includes("superseded"))
  expect(refused).toBeDefined()
  expect(refused?.text).toContain(trailerCommit.slice(0, 12))
  expect(refused?.text).toContain(superseding.slice(0, 12))
}, 180_000)

/**
 * AC2: a branch or env issue link records a merged event at most. It is never closing intent, whatever the merge
 * commit's own `Issue:` header says.
 */
it("records a bound issue as a merged event and never closes it", async () => {
  const { repo, workdir, git, closeCalls, queue } = await world()
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  await queue("task/bound")
  writeFileSync(join(repo, "bound.txt"), "work with no closing trailer\n")
  await git(["add", "bound.txt"])
  await git(["commit", "--quiet", "-m", "docs: work bound to an issue, and no trailer"])
  await submit(git, "origin", {
    branch: "task/bound",
    submitter: "fixture",
    issue: "issue-bound",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (!merged.includes("task/bound")) return
            await vi.waitFor(() => expect(launches.length).toBeGreaterThan(0), { timeout: 20000 })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  expect(closedKeys(closeCalls), "a binding never closes").toEqual([])
  expect(launches.map((launch) => launch.issue)).toContain("issue-bound")
  expect(launches.every((launch) => launch.opId.includes("superseded") === false)).toBe(true)
}, 180_000)

/**
 * hh #39506: a queue that declares `event-actor` writes its merged event under that name, so "who wrote this" names
 * the queue and not the supervisor that launched it.
 */
it("stamps the declared event actor on the merged event the round launches", async () => {
  const { repo, workdir, git, queue } = await world({ "event-actor": "yrd" })
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  await queue("task/actor")
  writeFileSync(join(repo, "actor.txt"), "a change whose merge event names the queue\n")
  await git(["add", "actor.txt"])
  await git(["commit", "--quiet", "-m", "docs: work bound to an issue, and no trailer"])
  await submit(git, "origin", {
    branch: "task/actor",
    submitter: "fixture",
    issue: "issue-actor",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (!merged.includes("task/actor")) return
            await vi.waitFor(() => expect(launches.length).toBeGreaterThan(0), { timeout: 20000 })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  const mergedEvent = launches.find((launch) => launch.kind === "merged" && launch.issue === "issue-actor")
  expect(mergedEvent, launches.map((launch) => `${launch.kind} ${launch.issue}`).join("; ")).toBeDefined()
  expect(mergedEvent?.actor).toBe("yrd")
}, 180_000)

it("closes a Closes: issue under the declared event actor", async () => {
  const { repo, workdir, git, closeCalls, queue } = await world({ "event-actor": "yrd" })
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => ({
    launched: true,
    log: `${input.workdir}/logs/issue-events/${input.opId}.log`,
  })
  await queue("task/actor-close")
  writeFileSync(join(repo, "actor-close.txt"), "a change whose merge closes its issue as the queue\n")
  await git(["add", "actor-close.txt"])
  await git(["commit", "--quiet", "-m", "docs: finished work\n\nCloses: issue-actor-close"])
  await submit(git, "origin", {
    branch: "task/actor-close",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async () => {
            await vi.waitFor(() => expect(closedKeys(closeCalls)).toContain("issue-actor-close"), { timeout: 20000 })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  const rows = readFileSync(closeCalls, "utf8")
    .split("\n")
    .filter((line) => line !== "")
  expect(
    rows.map((line) => line.split("\t").slice(2).join(" ")),
    diagnostics.join(" "),
  ).toEqual(["yrd yrd"])
}, 180_000)

/**
 * hh #39534: the key is read per round, not once when the service starts. A queue that came up before `event-actor`
 * was declared names itself on the first merge that carries the declaration — the shape seen live, where both queues
 * started before the key merged and every merged event kept the supervisor's name until a restart.
 */
it("names the queue when the declaration gains event-actor under a running queue", async () => {
  const { repo, workdir, git, queue } = await world() // no event-actor at start
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  await queue("task/actor-late")
  writeFileSync(join(repo, "late.txt"), "a change merged after the declaration gained the key\n")
  await git(["add", "late.txt"])
  await git(["commit", "--quiet", "-m", "docs: work bound to an issue, and no trailer"])
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  let declared = false
  let submitted = false
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            // The service is up and has judged a round: only now does the declaration gain the key.
            if (!declared) {
              declared = true
              writeFileSync(join(repo, ".yrd.yml"), JSON.stringify({ "event-actor": "yrd" }))
              await git(["add", ".yrd.yml"])
              await git(["commit", "--quiet", "-m", "queue: declare event-actor while the service runs"])
              await git(["push", "--quiet", "origin", "main"])
              return
            }
            // The branch exists only after the key is on main, so the merge cannot precede the declaration.
            if (!submitted) {
              submitted = true
              await submit(git, "origin", {
                branch: "task/actor-late",
                submitter: "fixture",
                issue: "issue-actor-late",
                target: { remote: "origin", branch: "main" },
              })
              return
            }
            if (!merged.includes("task/actor-late")) return
            await vi.waitFor(() => expect(launches.length).toBeGreaterThan(0), { timeout: 20000 })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  const mergedEvent = launches.find((launch) => launch.kind === "merged" && launch.issue === "issue-actor-late")
  expect(mergedEvent, launches.map((launch) => `${launch.kind} ${launch.issue}`).join("; ")).toBeDefined()
  expect(mergedEvent?.actor, "the round's declaration is what names the write").toBe("yrd")
  // The change shows in the service log, not only in the event's actor (@cto 65fb5cca).
  expect(diagnostics.join(" ")).toContain(
    'post-merge: this round\'s declaration names event-actor "yrd"; the queue started with none',
  )
}, 180_000)

/**
 * hh #39534 (@cto 50197689): a round whose declaration lost the key carries the writer's default actor again — the
 * withdrawn key takes effect on the next merge — and the service log says so, since the actor alone never explains a
 * config move.
 */
it("withdraws the queue's event-actor when the declaration drops the key under a running queue", async () => {
  const { repo, workdir, git, queue } = await world({ "event-actor": "yrd" })
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  await queue("task/actor-kept")
  writeFileSync(join(repo, "kept.txt"), "a change whose round declares no actor\n")
  await git(["add", "kept.txt"])
  await git(["commit", "--quiet", "-m", "docs: work bound to an issue, and no trailer"])
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  let undeclared = false
  let submitted = false
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (!undeclared) {
              undeclared = true
              writeFileSync(join(repo, ".yrd.yml"), JSON.stringify({}))
              await git(["add", ".yrd.yml"])
              await git(["commit", "--quiet", "-m", "queue: withdraw event-actor while the service runs"])
              await git(["push", "--quiet", "origin", "main"])
              return
            }
            if (!submitted) {
              submitted = true
              await submit(git, "origin", {
                branch: "task/actor-kept",
                submitter: "fixture",
                issue: "issue-actor-kept",
                target: { remote: "origin", branch: "main" },
              })
              return
            }
            if (!merged.includes("task/actor-kept")) return
            await vi.waitFor(() => expect(launches.length).toBeGreaterThan(0), { timeout: 20000 })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  const mergedEvent = launches.find((launch) => launch.kind === "merged" && launch.issue === "issue-actor-kept")
  expect(mergedEvent, launches.map((launch) => `${launch.kind} ${launch.issue}`).join("; ")).toBeDefined()
  expect(mergedEvent?.actor, "the withdrawn declaration writes under the default actor").toBeUndefined()
  expect(diagnostics.join(" ")).toContain(
    'post-merge: this round\'s declaration has no event-actor; the queue started with "yrd"',
  )
}, 180_000)

/**
 * hh #39534 (@cto 50197689): the other absence — a nudge that read no declaration at all, the startup-recovery shape
 * — keeps the queue's start-time actor. `null` says the round's declaration named no key; only `undefined` falls back.
 */
it("keeps the queue's starting event-actor for a nudge that read no declaration", async () => {
  const { repo, workdir, git, queue, store } = await world({ "event-actor": "yrd" })
  await queue("task/actor-recover")
  writeFileSync(join(repo, "recover.txt"), "a change whose nudge carries no declaration of its own\n")
  await git(["add", "recover.txt"])
  await git(["commit", "--quiet", "-m", "docs: work bound to an issue, and no trailer"])
  await submit(git, "origin", {
    branch: "task/actor-recover",
    submitter: "fixture",
    issue: "issue-actor-recover",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])
  const launches: IssueEventLaunchInput[] = []
  // The round merges the change but its event child is never started, so the branch stays owed with a merged history:
  // the startup-recovery shape, a nudge whose round read no declaration of its own.
  const refusing = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: false, why: "fixture: the event child was not started" }
  }
  const stop = new AbortController()
  const bases: string[] = []
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            if (!outcome.merged.includes("task/actor-recover")) return
            bases.push(outcome.base)
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: refusing, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }
  expect((await readStatus(store, "main", "task/actor-recover")).merge).toBeDefined()
  launches.length = 0
  diagnostics.length = 0
  await git(["fetch", "--quiet", "origin"])
  const mergeSha = (await git(["rev-parse", "origin/main"])).trim()
  const runner = createPostMerge({
    workdir,
    cwd: repo,
    git,
    store,
    // The queue started with this key declared: it is what a round that read no declaration falls back to.
    eventActor: "yrd",
    launchEvent: (input) => {
      launches.push(input)
      return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
    },
    cleanup: async () => {},
    report: (message) => diagnostics.push(message),
  })
  runner.nudge({
    code: "code-oid",
    config: "config-oid",
    repo,
    queue: "origin#main",
    target: mergeSha,
    base: bases[0] ?? mergeSha,
    merged: ["task/actor-recover"],
    projectRoot: repo,
    queueBranch: "main",
    remote: "origin",
  })
  await runner[Symbol.asyncDispose]()
  const mergedEvent = launches.find((launch) => launch.kind === "merged" && launch.issue === "issue-actor-recover")
  expect(
    mergedEvent,
    launches.map((launch) => `${launch.kind} ${launch.issue}`).join("; ") + " | " + diagnostics.join(" "),
  ).toBeDefined()
  expect(mergedEvent?.actor, "a round that read no declaration keeps the queue's own").toBe("yrd")
  expect(diagnostics.join(" "), "no declaration to differ from: nothing to report").not.toContain("event-actor")
}, 180_000)

/**
 * @cto 5db8edbf: an empty trailer commit carries no paths of its own, so the whole landing's net diff decides —
 * non-empty closes, empty does not.
 */
it("decides an empty trailer commit by the whole landing's net diff", async () => {
  const { repo, workdir, git, closeCalls, queue } = await world()
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  // A landing with a real change: the empty commit's trailer closes.
  await queue("task/empty-ok")
  await git(["commit", "--quiet", "--allow-empty", "-m", "hold nothing but the trailer\n\nCloses: issue-empty-ok"])
  writeFileSync(join(repo, "real-change.txt"), "real\n")
  await git(["add", "real-change.txt"])
  await git(["commit", "--quiet", "-m", "docs: the real change this landing carries"])
  await submit(git, "origin", {
    branch: "task/empty-ok",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])
  // A landing that changes nothing: the same shape, and the trailer closes nothing.
  await queue("task/empty-bare")
  await git(["commit", "--quiet", "--allow-empty", "-m", "hold nothing at all\n\nCloses: issue-empty-bare"])
  await submit(git, "origin", {
    branch: "task/empty-bare",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (!merged.includes("task/empty-ok") || !merged.includes("task/empty-bare")) return
            await vi.waitFor(() => expect(closedKeys(closeCalls)).toContain("issue-empty-ok"), { timeout: 20000 })
            await vi.waitFor(() => expect(launches.some((launch) => launch.opId.includes("superseded"))).toBe(true), {
              timeout: 20000,
            })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  expect(closedKeys(closeCalls), "a landing with a real change still closes").toEqual(["issue-empty-ok"])
  const refused = launches.find((launch) => launch.issue === "issue-empty-bare" && launch.opId.includes("superseded"))
  expect(refused, "the empty landing still leaves one named event").toBeDefined()
  expect(refused?.text).toContain("the landing itself changed nothing")
}, 180_000)

it("leaves an issue open when its closing trailer's change did not survive the landing", async () => {
  const { repo, workdir, git, closeCalls, queue } = await world()
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  // The cdde7969 shape: a binding commit names the issue, the next commit adds the work with `Closes:`, an unrelated
  // commit after it deletes that work again, and a final commit carries the branch's real change.
  await queue("task/superseded")
  writeFileSync(join(repo, "seed.txt"), "seed\n")
  await git(["add", "seed.txt"])
  await git(["commit", "--quiet", "-m", "Bind work to issue-super\n\nRefs: issue-super"])
  writeFileSync(join(repo, "firewall.rules"), "open ssh to the world\n")
  await git(["add", "firewall.rules"])
  await git(["commit", "--quiet", "-m", "feat: the firewall, first attempt\n\nCloses: issue-super"])
  const trailerCommit = (await git(["rev-parse", "HEAD"])).trim()
  await git(["rm", "--quiet", "firewall.rules"])
  await git(["commit", "--quiet", "-m", "fix: the firewall is Rig's, take the first attempt out\n\nRefs: issue-super"])
  const superseding = (await git(["rev-parse", "HEAD"])).trim()
  writeFileSync(join(repo, "inventory.md"), "the tools inventory catches up\n")
  await git(["add", "inventory.md"])
  await git(["commit", "--quiet", "-m", "docs: the inventory catches up"])
  await submit(git, "origin", {
    branch: "task/superseded",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  // The control: the same trailer on a commit whose change IS the landing.
  await queue("task/control")
  writeFileSync(join(repo, "kept.txt"), "kept\n")
  await git(["add", "kept.txt"])
  await git(["commit", "--quiet", "-m", "feat: work that lands and stays\n\nCloses: issue-control"])
  await submit(git, "origin", {
    branch: "task/control",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (!merged.includes("task/superseded") || !merged.includes("task/control")) return
            await vi.waitFor(
              () => {
                expect(closedKeys(closeCalls), diagnostics.join(" ")).toEqual(["issue-control"])
              },
              { timeout: 20000 },
            )
            // The superseded trailer's own event is launched by the closer; the control's merged event is separate.
            await vi.waitFor(() => expect(launches.some((launch) => launch.issue === "issue-super")).toBe(true), {
              timeout: 20000,
            })
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  expect(closedKeys(closeCalls), "only the surviving trailer closes").toEqual(["issue-control"])
  const supersededEvent = launches.find(
    (launch) => launch.issue === "issue-super" && launch.opId.includes("superseded"),
  )
  expect(supersededEvent, "the superseded trailer still leaves one merged event").toBeDefined()
  expect(supersededEvent?.kind).toBe("merged")
  expect(supersededEvent?.opId).toContain("superseded")
  expect(supersededEvent?.text, "the event names the trailer commit").toContain(trailerCommit.slice(0, 12))
  expect(supersededEvent?.text, "the event names the commit that took it back").toContain(superseding.slice(0, 12))
  expect(supersededEvent?.text).toContain("did not survive this landing")
  expect(diagnostics.join(" ")).toContain("did not survive this landing")
  expect(merged).toEqual(expect.arrayContaining(["task/superseded", "task/control"]))
}, 180_000)

/**
 * hh 39213: a branch that merges main in before submit carries main's later landings in its range. Its `Closes:` on
 * that merge commit closes the issue: the merge's own change is the branch's work, read against the parent the landing
 * already holds, never the landings it pulled in from main (task/39204 was left open with seven of them named as
 * "took its change back", although every file it changed landed unchanged).
 */
it("closes an issue whose closing trailer sits on the branch's merge of main", async () => {
  const { repo, workdir, git, closeCalls, queue } = await world()
  const launches: IssueEventLaunchInput[] = []
  const capture = (input: IssueEventLaunchInput): IssueEventLaunch => {
    launches.push(input)
    return { launched: true, log: `${input.workdir}/logs/issue-events/${input.opId}.log` }
  }
  await queue("task/merged-main")
  writeFileSync(join(repo, "guard.ts"), "export const faster = true\n")
  await git(["add", "guard.ts"])
  await git(["commit", "--quiet", "-m", "perf: the guard is faster\n\nRefs: issue-merged"])
  // Another change lands on main meanwhile; the branch then merges main in and puts its closing trailer there.
  await git(["checkout", "--quiet", "-b", "elsewhere", "origin/main"])
  writeFileSync(join(repo, "inventory.md"), "someone else's landing\n")
  await git(["add", "inventory.md"])
  await git(["commit", "--quiet", "-m", "docs: someone else's landing"])
  await git(["push", "--quiet", "origin", "HEAD:main"])
  await git(["checkout", "--quiet", "task/merged-main"])
  await git(["fetch", "--quiet", "origin"])
  await git(["merge", "--quiet", "--no-ff", "-m", "Merge origin/main\n\nCloses: issue-merged", "origin/main"])
  await submit(git, "origin", {
    branch: "task/merged-main",
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
  })
  await git(["checkout", "--quiet", "main"])

  const stop = new AbortController()
  const merged: string[] = []
  const diagnostics: string[] = []
  try {
    expect(
      await coreQueueCommand(
        repo,
        {
          cwd: repo,
          stdout: (line) => diagnostics.push(line),
          stderr: (line) => diagnostics.push(line),
          localBranchProtections: async () => ({ protections: ["fixture hold"], evidence: [] }),
        },
        {
          command: "up",
          intervalSeconds: 0,
          stop: stop.signal,
          afterRound: async (outcome) => {
            merged.push(...outcome.merged)
            if (!merged.includes("task/merged-main")) return
            await vi.waitFor(
              () => {
                expect(closedKeys(closeCalls), diagnostics.join(" ")).toEqual(["issue-merged"])
              },
              { timeout: 20000 },
            )
            stop.abort()
          },
        },
        { workdir, json: true, launchEvent: capture, projectRoot: repo },
      ),
      diagnostics.join(" "),
    ).toBe(0)
  } finally {
    stop.abort()
  }

  expect(closedKeys(closeCalls), diagnostics.join(" ")).toEqual(["issue-merged"])
  expect(diagnostics.join(" ")).not.toContain("did not survive this landing")
  expect(launches.some((launch) => launch.opId.includes("superseded"))).toBe(false)
}, 180_000)

async function checkPinReplay(scenario: string) {
  const { git, queue, repo, store, queueTip, workdir, closeCalls } = await world()
  const branch = "task/duplicate"
  const pin = (sha: string) => git(["update-index", "--add", "--cacheinfo", `160000,${sha},vendor/tribe`])
  const head = async () => (await git(["rev-parse", "HEAD"])).trim()
  const storePath = scenario === "same" ? "source-only" : "vendor/tribe"
  await git(["init", "-q", storePath])
  const tribe = gitIn(join(repo, storePath))
  await tribe(["config", "user.email", "tribe@yrd.test"])
  await tribe(["config", "user.name", "fixture"])
  const tree = (await tribe(["write-tree"])).trim()
  const component = async (name: string, ...parents: string[]) =>
    (await tribe(["commit-tree", tree, "-m", name, ...parents.flatMap((parent) => ["-p", parent])])).trim()
  const a = await component("A")
  const b = await component("B", a)
  const c = await component("C", b, await component("topic", a))
  await pin(a)
  await git(["commit", "-qm", "old pin"])
  await git(["push", "-q", "origin", "main"])
  const next = await head()
  await queue(branch)
  const missing = scenario === "unavailable"
  if (missing) {
    await pin(next)
    await git(["commit", "-qm", "pin outside the component store\n\nCloses: issue-original"])
  }
  await pin(c)
  await git(["commit", "-qm", "pin tribe\n\nCloses: issue-pin"])
  const addRule = async (message: string) => {
    writeFileSync(join(repo, "rule[1]"), "rule\n")
    await git(["add", "--", "rule[1]"])
    await git(["commit", "-qm", message])
  }
  await addRule("temporary rule\n\nCloses: issue-reverted")
  await git(["revert", "--no-edit", "HEAD"])
  await git(["commit", "--allow-empty", "-qm", "empty\n\nCloses: issue-empty"])
  if (scenario === "withdrawn") {
    await pin(a)
    await git(["commit", "-qm", "withdraw on branch"])
  }
  if (missing) {
    writeFileSync(join(repo, "later"), "independent\n")
    await git(["add", "later"])
    await git(["commit", "-qm", "later file\n\nCloses: issue-later"])
  }
  const submitted = await head()
  await git(["checkout", "-q", "main"])
  if (scenario !== "same") {
    await pin(b)
    await git(["commit", "-qm", "main advances first"])
    await git(["push", "-q", "origin", "main"])
  }
  await queue("task/earlier")
  await pin(c)
  await git(["commit", "-qm", "independent pin"])
  await addRule("independent rule")
  await git(["checkout", "-q", "main"])
  await git(["merge", "--quiet", "--no-ff", "-m", "deliver the pin", "task/earlier"])
  const delivery = await head()
  const movedAway = scenario === "back" || scenario === "sideways"
  if (movedAway || scenario === "advanced") {
    await pin(scenario === "back" ? b : await component(scenario, movedAway ? b : c))
    await git(["commit", "-qm", scenario])
  }
  const lastMove = scenario === "withdrawn" ? submitted : await head()
  writeFileSync(join(repo, "other"), "unrelated\n")
  await git(["add", "other"])
  await git(["commit", "-qm", "unrelated change"])
  const base = await head()
  const strategy = scenario === "same" || scenario === "different" || missing ? [] : ["-s", "ours"]
  await git(["merge", "--quiet", "--no-ff", ...strategy, "-m", "closing merge", branch])
  const merge = await head()
  expect(await git(["diff", "--name-only", "HEAD^1", "HEAD"])).toBe(missing ? "later\n" : "")
  await git(["push", "-q", "origin", "main", branch])
  const events = await openEvents({ ...store, ref: changesRef("main", branch) })
  const event = { queueTip, at: new Date(), commit: merge }
  await events.append(
    [
      changeInput("opened", { ...event, commit: submitted, by: "fixture", base: next }),
      changeInput("verifying", event),
      changeInput("checking", { queueTip, at: event.at }),
      changeInput("merging", { ...event, base }),
      changeInput("merged", event),
    ],
    { expect: null },
  )
  const reports: string[] = []
  const id = trailerEffectId(merge, "close", "completed", "issue-original")
  const independent = ["issue-empty", "issue-later", "issue-pin"]
  const start = () =>
    createPostMerge({
      workdir,
      cwd: repo,
      git,
      store,
      cleanup: async () => {},
      report: (message) => reports.push(message),
      launchEvent: () => ({ launched: true, log: join(workdir, "event.log") }),
    })
  for (const code of missing ? ["initial", "replay", "recovered"] : ["initial", "replay"]) {
    await using runner = start()
    const staleCloses = runner.recover()
    if (missing && code !== "initial") {
      expect(staleCloses).toEqual([expect.objectContaining({ branch, providerId: id, resume: true })])
    }
    if (code === "recovered") {
      expect(closedKeys(closeCalls).sort(), reports.join(" ")).toEqual(independent)
      const failure = readPostMergeIssueDiagnostics(workdir).find((action) => action.providerId === id)
      expect(failure?.diagnostic).toContain("issue-original")
      expect(failure?.diagnostic).toContain(next)
      await tribe(["fetch", "--quiet", "--no-recurse-submodules", repo, next])
    }
    runner.nudge({
      code,
      staleCloses,
      config: "fixture",
      repo,
      queue: "origin#main",
      target: merge,
      base,
      merged: [branch],
      projectRoot: repo,
      queueBranch: "main",
      remote: "origin",
    })
  }
  if (missing) {
    await using restart = start()
    expect(restart.recover()).toEqual([])
    expect(closedKeys(closeCalls).sort(), reports.join(" ")).toEqual(independent)
    const remaining = readPostMergeIssueDiagnostics(workdir)
    expect(remaining.some((action) => action.providerId === id)).toBe(false)
    expect(remaining.some((action) => action.providerId === `${id}-superseded`)).toBe(true)
    return
  }
  const delivered = !movedAway && scenario !== "withdrawn"
  expect(closedKeys(closeCalls), reports.join(" ")).toEqual(delivered ? ["issue-pin"] : [])
  if (!delivered) {
    expect(reports.find((line) => line.includes("issue-pin"))).toContain(
      `— ${lastMove.slice(0, 12)} took its change back`,
    )
  } else {
    expect(reports.filter((line) => line.includes(`already on main since ${delivery}`))).toHaveLength(1)
  }
  expect(reports.some((line) => line.includes("issue-reverted") && line.includes("left open"))).toBe(true)
  expect(reports.join(" ")).toContain("the landing itself changed nothing")
}

const pinCases = ["same", "different", "advanced", "back", "sideways", "withdrawn", "unavailable"]
it.each(pinCases)("credits the first delivery or names the withdrawal on replay (%s)", checkPinReplay, 180_000)
