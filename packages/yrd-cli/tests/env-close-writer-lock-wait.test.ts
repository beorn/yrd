/**
 * @failure 37624: `yrd env close` exited 2 saying it could not close after a writer-lock wait that
 *          ran out while another writer had removed the worktree, its registration and the ref — and a
 *          retry then refused "not registered at an existing path". A close that removed nothing must
 *          still fail, so the two halves are driven through the real close against a wrapper git.
 *          Author authentication config must also refuse direct close before a module remote read,
 *          including a header introduced after status inspection but before retained native removal.
 * @level l2 (a real repository, a real worktree registration, and git-super's own busy refusal text)
 * @consumer an author or queue round closing an environment while a second writer holds the lock
 * @reach fs-walk <fixture-only: temporary repositories and one removed environment>
 * @testonly none
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, afterEach, expect, it, vi } from "vitest"
import { BUSY_PREFIX } from "git-super/exclusive"
import type { GitProcess } from "git-super/process"
import { inspectProcessCensus, type ProcessCensus } from "removely"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import { closeEnvironment, gitSuperRefusalDetail, isWriterLockWaitFailure } from "../src/env-commands.ts"
import { admitEnvironmentClose } from "../src/env-close-holders.ts"
import type { GitAuthCure } from "@yrd/queue-core"
import { capture } from "./support/capture.ts"

// The real remover still runs. This seam inserts author config only after the
// CLI's status admission, so an earlier one-time preflight cannot satisfy it.
const nativeBoundary = vi.hoisted(() => ({
  beforeRemove: undefined as ((path: string, git: GitProcess) => Promise<void>) | undefined,
}))
vi.mock("git-super/worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("git-super/worktree")>()
  return {
    ...actual,
    createGitWorktreeStore: (...args: Parameters<typeof actual.createGitWorktreeStore>) => {
      const store = actual.createGitWorktreeStore(...args)
      if (nativeBoundary.beforeRemove === undefined) return store
      return {
        ...store,
        async remove(...removeArgs: Parameters<typeof store.remove>) {
          await nativeBoundary.beforeRemove?.(removeArgs[0], args[0].gitProcess)
          return store.remove(...removeArgs)
        },
      }
    },
  }
})

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})
afterEach(() => {
  nativeBoundary.beforeRemove = undefined
})

type World = Readonly<{ git: ReturnType<typeof gitIn>; work: string }>

async function world(): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-close-lock-wait-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "close-lock-wait@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), 'setup: ":"\n')
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "declare no setup work"])
  await git(["push", "--quiet", "origin", "main"])
  return { git, work }
}

/** The environment must declare a submodule: an ordinary close would otherwise take the plain-git route. */
async function addMaterializedDependency(w: World): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "yrd-close-lock-wait-submodule-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "close-lock-wait@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, "READY"), "materialized\n")
  await git(["add", "READY"])
  await git(["commit", "--quiet", "-m", "seed materialized dependency"])
  await git(["push", "--quiet", "origin", "main"])
  await w.git(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", remote, "vendor/dependency"])
  await w.git(["commit", "--quiet", "-m", "add materialized dependency"])
  await w.git(["push", "--quiet", "origin", "main"])
}

async function openEnvironment(cwd: string, commit: string): Promise<Readonly<{ path: string; head: string }>> {
  const run = capture(cwd)
  expect(
    await runYrdProcess(["bun", "yrd", "env", "open", commit, "--json", "--expires", "1d"], run.io),
    run.stderr(),
  ).toBe(0)
  return JSON.parse(run.stdout()) as { path: string; head: string }
}

/**
 * A `yrd.git` executable that answers the git-super removal with the refusal git-super itself prints when its
 * 4-minute writer-lock wait runs out.
 *
 * `gone` is the reported race's end state: the other writer finished, so the wrapper removes the worktree the
 * way `git worktree remove --force --force` does and writes no retained copy. `present` leaves everything in
 * place — the close that removed nothing must still fail. `progress` carries only the contention line the
 * waiter prints while it waits, which is not a refusal and must never settle a close.
 */
function busyGit(root: string, mode: "gone" | "present" | "progress"): string {
  const wrapper = join(root, `git-busy-${mode}.sh`)
  const busy = join(root, `busy-${mode}.txt`)
  writeFileSync(
    busy,
    mode === "progress"
      ? "git-super worktree: waiting for writer lock held by live holder: locks: writer.lock 4242 FLOCK WRITE 0-EOF; recorded note, not authority: git super worktree remove (pid:4242, age 240s)\ngit-super worktree: removal refused: component custody blocked at vendor/dependency\n"
      : `${BUSY_PREFIX}240000ms (timeout=240000ms; live holder: pid 4242 FLOCK WRITE 0-EOF; recorded note, not authority: holder=worktree remove; age=240s; owner=pid:4242; contender=pid:5252); <repo>/.git/yrd-worktree-mutations/writer.lock\n`,
  )
  const removeWorktree =
    mode === "gone"
      ? [
          'prev=""',
          'target=""',
          'for arg in "$@"; do',
          '  if [ "$prev" = "remove" ]; then target="$arg"; fi',
          '  prev="$arg"',
          "done",
          'git worktree remove --force --force "$target" >/dev/null 2>&1 || true',
          "git worktree prune >/dev/null 2>&1 || true",
        ]
      : []
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      'case " $* " in',
      '  *" super "*" worktree remove "*)',
      ...removeWorktree,
      `    cat ${JSON.stringify(busy)} >&2`,
      "    exit 2 ;;",
      "esac",
      'exec git "$@"',
      "",
    ].join("\n"),
  )
  chmodSync(wrapper, 0o755)
  return wrapper
}

/**
 * One constant, two shapes: the in-process removal throws git-super's own Error, and the CLI route leaves the
 * same text in a GitExit. The contention line a waiting close prints is progress, and settling on it would let a
 * close that is still waiting claim an outcome it has not seen.
 */
it.each([
  { shape: "isExclusiveBusy Error", error: new Error(`${BUSY_PREFIX}240000ms (timeout=240000ms)`) },
  {
    shape: "GitExit message carrying the prefix",
    error: new Error(
      `git super --json worktree remove /env in /repo exited 2: ${BUSY_PREFIX}240000ms (timeout=240000ms)`,
      { cause: new Error("outer") },
    ),
  },
  {
    shape: "wrapped busy error",
    error: new Error("environment /env could not close through git super worktree remove", {
      cause: new Error(`${BUSY_PREFIX}240000ms (timeout=240000ms)`),
    }),
  },
] as const)("recognizes a writer-lock wait refusal: $shape (37624)", ({ error }) => {
  expect(isWriterLockWaitFailure(error)).toBe(true)
})

it.each([
  {
    shape: "the contention progress line",
    error: new Error(
      "git-super worktree: waiting for writer lock held by live holder: locks: writer.lock 4242 FLOCK WRITE 0-EOF; recorded note, not authority: git super worktree remove (pid:4242, age 240s)",
    ),
  },
  { shape: "an unrelated failure", error: new Error("worktree removal refused: component custody blocked") },
  { shape: "a non-Error", error: "busy" },
] as const)("does not settle a close on $shape (37624)", ({ error }) => {
  expect(isWriterLockWaitFailure(error)).toBe(false)
})

/** An idle same-UID host: the real census shape with no rows and complete coverage. */
async function idleCensus(): Promise<ProcessCensus<"same-uid">> {
  const observed = await inspectProcessCensus({ scope: "same-uid", sources: ["cwd", "fd"], deadlineMs: 2_000 })
  return { ...observed, rows: [], coverage: { ...observed.coverage, complete: true, unreadable: [] } }
}

it.runIf(process.platform === "linux").each([false, true])(
  "keeps a visible file beside a denied descriptor (#49198, another handle closed = %s)",
  async (closed) => {
    const path = mkdtempSync(join(tmpdir(), "yrd-partial-fd-"))
    roots.push(path)
    const target = join(path, "open.txt")
    writeFileSync(target, "held")
    const pid = 9_000_005
    const issues = [
      { source: "fd", resource: "/fixture/fd/3", reason: "denied", code: "EACCES" } as const,
      ...(closed ? [{ source: "fd", resource: "/fixture/fd/4", reason: "missing", code: "ENOENT" } as const] : []),
    ]
    const owner = { pid, uid: process.getuid!(), comm: "sshd-session", issues }
    const noGaps = { denied: 0, missing: 0, unanswered: 0, ambiguous: 0, exited: 0 }
    const admission = admitEnvironmentClose(path, capture(path).io, async () => ({
      rows: [{ ...owner, sources: { fd: { availability: "denied", value: [{ name: "5", target }], issues } } }],
      coverage: {
        platform: "linux",
        scope: "same-uid",
        procRoot: "/fixture",
        complete: false,
        unreadable: [{ ...owner, denied: ["fd"] }],
        processes: {
          enumerated: 1,
          sameUid: 1,
          otherUid: 0,
          admitted: 1,
          inspected: 1,
          excluded: 0,
          zombie: 0,
          sourceDenied: 1,
          sourceMissing: Number(closed),
          sourceUnanswered: 0,
          sourceAmbiguous: 0,
          unavailable: noGaps,
        },
        sources: { fd: { readable: 0, notApplicable: 0, unavailable: { ...noGaps, denied: 1 } } },
      },
    }))
    await expect(admission).rejects.toThrow(`process ${pid} holds ${target} open`)
  },
)

// Existing writer-lock cases have no selected credential policy and cannot
// detect either a synchronous status bypass or a once-only auth preflight.
it("direct close refuses a declared-empty component's scoped header before its remote status proof", async () => {
  const w = await world()
  await addMaterializedDependency(w)
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const { path } = await openEnvironment(w.work, head)
  const tree = gitIn(path)
  await tree(["-c", "protocol.file.allow=always", "submodule", "update", "--init", "vendor/dependency"])
  const component = join(path, "vendor/dependency")
  const child = gitIn(component)
  const store = (await child(["rev-parse", "--absolute-git-dir"])).trim()
  await child(["config", "http.https://github.com/.extraHeader", "Authorization: fixture-close-secret"])
  await tree(["submodule", "deinit", "-f", "vendor/dependency"])
  const before = readFileSync(join(store, "config"), "utf8")
  const reports: GitAuthCure[] = []
  const run = capture(w.work)
  const io = {
    ...run.io,
    commandEnv: {
      ...process.env,
      YRD_GITHUB_CREDENTIAL_HELPER: undefined,
      GIT_SUPER_AUTH_POLICY: JSON.stringify({ version: 1, helper: "!printf 'quit=1\\n'; exit 1", mode: "refuse" }),
    },
    reportGitAuthCure: (event: GitAuthCure) => reports.push(event),
  }
  const failure = await closeEnvironment(path, { json: true }, io, idleCensus).then(
    () => "",
    (error: unknown) => String(error),
  )
  expect(failure, run.stdout() + run.stderr()).toContain("auth-config-refused")
  expect(reports).toContainEqual({
    repo: store,
    key: "http.<url>.extraheader",
    outcome: "refused",
    reason: "author-config",
  })
  expect(failure + run.stdout() + run.stderr() + JSON.stringify(reports)).not.toContain("fixture-close-secret")
  expect(readFileSync(join(store, "config"), "utf8")).toBe(before)
  expect(existsSync(path)).toBe(true)
  expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
  expect(run.stdout()).toBe("")
})

it("direct close with policy alone preserves the checkout after a late remote read is refused", async () => {
  const w = await world()
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const { path } = await openEnvironment(w.work, head)
  const config = join(w.work, ".git", "config")
  let before: string | undefined
  let nativeRemovals = 0
  nativeBoundary.beforeRemove = async (target, git) => {
    expect(target).toBe(path)
    nativeRemovals += 1
    await gitIn(path)(["config", "http.https://github.com/.extraHeader", "Authorization: fixture-close-secret"])
    before = readFileSync(config, "utf8")
    await expect(git.run({ repo: target, args: ["ls-remote", "origin", "HEAD"] })).rejects.toThrow(
      "auth-config-refused",
    )
  }
  const run = capture(w.work)
  const io = {
    ...run.io,
    commandEnv: {
      ...process.env,
      YRD_GITHUB_CREDENTIAL_HELPER: undefined,
      GIT_SUPER_AUTH_POLICY: JSON.stringify({ version: 1, helper: "!printf 'quit=1\\n'; exit 1", mode: "refuse" }),
    },
  }
  const failure = await closeEnvironment(path, { json: true }, io, idleCensus).then(
    () => "",
    (error: unknown) => String(error),
  )
  expect(nativeRemovals, failure + run.stdout() + run.stderr()).toBe(1)
  expect(run.stderr()).toContain(`auth-config-refused repo=${JSON.stringify(path)} key=http.<url>.extraheader`)
  expect(failure, run.stdout() + run.stderr()).toContain(`environment ${path} preserved: auth-config-refused`)
  expect(failure + run.stdout() + run.stderr()).not.toContain("fixture-close-secret")
  expect(readFileSync(config, "utf8")).toBe(before)
  expect(existsSync(path)).toBe(true)
  expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
  expect(run.stdout()).toBe("")
})

it("settles a close whose writer-lock wait ran out after another writer removed the environment (37624)", async () => {
  const w = await world()
  await addMaterializedDependency(w)
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const { path } = await openEnvironment(w.work, head)
  await w.git([
    "config",
    "--local",
    "yrd.git",
    JSON.stringify({ executable: busyGit(dirname(w.work), "gone"), contract: "native" }),
  ])
  const run = capture(w.work)
  // This row is about the writer-lock wait, not host process churn: a CI runner denies /proc/<pid> for a sibling
  // bun (EACCES), and the same-UID census then refuses the close before the wait is reached (yrd CI #1011). Inject
  // an idle host through the test-only census seam (28120): no rows, complete coverage.
  const exit = await closeEnvironment(path, { json: true }, run.io, idleCensus)
  expect(existsSync(path), run.stdout() + run.stderr()).toBe(false)
  expect(await w.git(["worktree", "list", "--porcelain"])).not.toContain(path)
  // The other writer's removal is a fact; the retained copy this close never wrote is not, and says so.
  expect(exit, run.stdout() + run.stderr()).toBe(1)
  expect(JSON.parse(run.stdout())).toMatchObject({ closed: path, retention: "unverified", retirement: "incomplete" })
  // The lock is what the refusal proves; who removed it is not established, so it is not claimed.
  expect(run.stderr()).toContain("another writer held the repository mutation lock for the whole wait")
  expect(run.stderr()).toMatch(/was admitted at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/u)
  expect(run.stderr()).not.toContain("another writer removed it")
  expect(run.stderr()).toContain("retained-modules")
})

it("keeps failing a close that removed nothing, even after a writer-lock wait ran out (37624)", async () => {
  const w = await world()
  await addMaterializedDependency(w)
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const { path } = await openEnvironment(w.work, head)
  await w.git([
    "config",
    "--local",
    "yrd.git",
    JSON.stringify({ executable: busyGit(dirname(w.work), "present"), contract: "native" }),
  ])
  const run = capture(w.work)
  // This row is about the writer-lock wait, not host process churn: an incomplete same-UID census (a CI runner denies
  // /proc/<pid> with EACCES) now QUEUES the close before the wait is reached (yrd ci #1022), so the row never saw the
  // wait. Inject an idle host through the test-only census seam (28120), as the row above does.
  const failure = await closeEnvironment(path, { json: true }, run.io, idleCensus).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )
  // The close must be REFUSED by the worktree removal itself, nothing removed.
  expect(failure, run.stdout() + run.stderr()).toContain("could not close through git super worktree remove")
  expect(failure, run.stdout() + run.stderr()).toContain("no plain-git fallback was attempted")
  expect(run.stdout()).toBe("")
  expect(existsSync(path)).toBe(true)
  expect(await w.git(["worktree", "list", "--porcelain"])).toContain(path)
})

it("keeps failing a close whose waiter only printed the contention line (37624)", async () => {
  const w = await world()
  await addMaterializedDependency(w)
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const { path } = await openEnvironment(w.work, head)
  await w.git([
    "config",
    "--local",
    "yrd.git",
    JSON.stringify({ executable: busyGit(dirname(w.work), "progress"), contract: "native" }),
  ])
  const run = capture(w.work)
  // This row is about the waiter's contention line, not host process churn. A live same-UID process seen under the
  // environment makes close keep it and resolve 0 ("wait for its owner to leave"), which failed this row about one
  // run in five (yrd CI run 45881168598). Inject the idle host through the test-only census seam (28120), as the
  // settle row does.
  await expect(closeEnvironment(path, { json: true }, run.io, idleCensus)).rejects.toThrow(
    "could not close through git super worktree remove",
  )
  expect(existsSync(path)).toBe(true)
  expect(run.stderr()).not.toContain("another writer held the repository mutation lock")
})

/**
 * #40777, the 40743 receipt's shape: git-super --json exits 2 with its retention proof on stderr and its
 * worktree-remove-failed result on stdout. The refusal must name the stdout message and phase, not only the proof.
 */
function refusingGit(root: string): string {
  const wrapper = join(root, "git-refusing.sh")
  const proof = join(root, "refusing-proof.txt")
  const result = join(root, "refusing-result.json")
  writeFileSync(proof, 'worktree removal proof {"path":"/env","head":"0000000","repositories":["/env"]}\n')
  writeFileSync(
    result,
    `${JSON.stringify({
      state: "unknown",
      partial: false,
      detail: {
        code: "worktree-remove-failed",
        phase: "remove",
        message: "worktree /env could not be removed: writer.lock was recreated during the close",
        remedy: "Resolve the reported condition and inspect git worktree list before retrying.",
      },
      repositories: [],
    })}\n`,
  )
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      'case " $* " in',
      '  *" super "*" worktree remove "*)',
      `    cat ${JSON.stringify(proof)} >&2`,
      `    cat ${JSON.stringify(result)}`,
      "    exit 2 ;;",
      "esac",
      'exec git "$@"',
      "",
    ].join("\n"),
  )
  chmodSync(wrapper, 0o755)
  return wrapper
}

it("names git-super's stdout refusal, not only the retention proof on stderr (40777)", async () => {
  const w = await world()
  await addMaterializedDependency(w)
  const head = (await w.git(["rev-parse", "HEAD"])).trim()
  const { path } = await openEnvironment(w.work, head)
  await w.git([
    "config",
    "--local",
    "yrd.git",
    JSON.stringify({ executable: refusingGit(dirname(w.work)), contract: "native" }),
  ])
  const run = capture(w.work)
  // Census seam as above (28120): this row is about the refusal text, not host process churn.
  const failure = await closeEnvironment(path, { json: true }, run.io, idleCensus).then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )
  expect(failure, run.stdout() + run.stderr()).toContain("could not close through git super worktree remove")
  expect(failure).toContain("worktree removal proof")
  expect(failure).toContain(
    "git super worktree-remove-failed in phase remove: worktree /env could not be removed: writer.lock was recreated during the close",
  )
  expect(failure).toContain("remedy: Resolve the reported condition")
  expect(existsSync(path)).toBe(true)
})

it.each([
  { shape: "no evidence", error: new Error("plain"), expected: "" },
  {
    shape: "empty stdout",
    error: Object.assign(new Error("x"), { evidence: { result: { stdout: "" } } }),
    expected: "",
  },
  {
    shape: "non-JSON stdout",
    error: Object.assign(new Error("x"), { evidence: { result: { stdout: "fatal: not json\n" } } }),
    expected: "; git super printed no JSON result on stdout: fatal: not json",
  },
  {
    shape: "a result without detail",
    error: Object.assign(new Error("x"), { evidence: { result: { stdout: '{"state":"failed"}' } } }),
    expected: `; git super's result names no detail: {"state":"failed"}`,
  },
] as const)("reads git-super's stdout result loudly: $shape (40777)", ({ error, expected }) => {
  expect(gitSuperRefusalDetail(error)).toBe(expected)
})
