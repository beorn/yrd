/**
 * @reach fs-walk <fixture-only: lists one temporary queue directory the test itself made>
 * @failure hh's cas-rejections reads a durable zero for the merging round because it looks for the round's lease
 *          journal somewhere other than the queue-owned clone the round composes in (hh 25626, @cto 30c9eaaa), or the
 *          lookup asks GitHub for the queue name and so adds to the session count it measures
 * @level   l1
 * @consumer hh tools/cas-rejections.ts (the merging round's journal home)
 * @testonly none
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { listQueueIntents, QUEUE_HEALTH_DOCUMENT, readQueueIntent, type SubmitIntent } from "@yrd/queue-core"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY, markQueueServed } from "./support/yrd-entry.ts"
import { ownedQueueClone, resolveQueueLocation, resolveQueueWorkdir } from "../src/queue-location.ts"
import * as queueLocation from "../src/queue-location.ts"
import type { YrdCliIO } from "../src/types.ts"
import { outsideRepositoryRoot } from "../../../tests/support/outside-repository.ts"

vi.mock("../src/queue-location.ts", async (original) => ({
  ...(await original<typeof import("../src/queue-location.ts")>()),
}))

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

/**
 * The caller's environment with every Git transport refused, so "offline" is proved rather than assumed: a seat's
 * GIT_SSH_COMMAND or a url.insteadOf rewrite could otherwise let a remote read reach GitHub and pass (@dev/review2 on
 * bea4683cef). yrd's gitEnvironment keeps both variables; only its routing variables are dropped.
 */
function offlineEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, GIT_ALLOW_PROTOCOL: "none", GIT_SSH_COMMAND: "false", ...extra }
}

const roots: string[] = []
type SubmitReceipt = SubmitIntent & Readonly<{ requested: true; id: string; file: string }>

async function installedService(service: string): Promise<void> {
  const original = await vi.importActual<typeof import("../src/queue-location.ts")>("../src/queue-location.ts")
  vi.spyOn(queueLocation, "resolveQueueLocation").mockImplementation(
    (cwd, value, env, context, report, _ownLocation, reportAuth) =>
      original.resolveQueueLocation(cwd, value, env, context, report, service, reportAuth),
  )
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A clone whose origin names a GitHub repository, with the real upstream gone: any remote read now fails. */
function offlineClone(): { root: string; clone: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "yrd-owned-queue-clone 'quoted-"))
  roots.push(root)
  const upstream = join(root, "upstream")
  git(root, "init", "-q", "-b", "main", upstream)
  git(upstream, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "--allow-empty", "-m", "c")
  git(root, "clone", "-q", upstream, "clone")
  const clone = join(root, "clone")
  git(clone, "remote", "set-url", "origin", "git@github.com:beorn/hh-dev.git")
  renameSync(upstream, join(root, "gone"))
  return { root, clone, state: join(root, "state") }
}

/** @failure A seat submit publishes or reads a remote, claims admission, or writes during dry-run.
 * @level l2 @consumer yrd submit and yrd queue submit callers without queue credentials
 * Existing offline lookup cases never execute the submit command or inspect its durable request.
 */
describe("local submit request (hh 40878)", () => {
  async function fixture() {
    const w = offlineClone()
    // Even pre-fix admission cannot contact a real host: this origin no longer exists.
    const missing = join(w.root, "missing-upstream")
    git(w.clone, "remote", "set-url", "origin", missing)
    git(w.clone, "checkout", "-q", "-b", "task/local-submit")
    vi.stubEnv("YRD_WORKDIR", join(w.state, "yrd"))
    vi.stubEnv("YRD_DEFAULT_SUBMITTER", "@dev/2")
    const service = join(w.root, "installed-service")
    git(w.root, "init", "-q", "-b", "main", service)
    git(service, "config", "yrd.workdir", join(w.state, "yrd"))
    await installedService(service)
    const { workdir } = await resolveQueueWorkdir(w.clone, undefined, process.env)
    let reader: NonNullable<YrdCliIO["readPublicationVerdict"]> = async (_id, head) => ({
      kind: "go",
      journalPath: "/test/tribe.db",
      approvedHead: head,
    })
    const useReader = (next: typeof reader): void => {
      reader = next
    }
    const run = async (...args: string[]) => {
      let stdout = ""
      let stderr = ""
      const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], {
        localBranchProtections: null,
        // hh 42762: the merge gate's own verdict reader, standing in (a GO for the head unless a test swaps it).
        readPublicationVerdict: (...args) => reader(...args),
        color: false,
        cwd: w.clone,
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        },
      })
      return { exitCode, stdout, stderr }
    }
    return { ...w, workdir, run, useReader, queue: "main", head: git(w.clone, "rev-parse", "HEAD") }
  }

  // hh 42525 (@cto f3060f89): the author's main predates a parent that landed minutes ago, so the gate pre-check
  // charged the head with that parent's protected file. This host's queue clone saw the merge; it is asked, read-only.
  it("counts neither the protected file nor the issue of an already-landed parent as the head's, per this host's queue clone", async () => {
    const w = await fixture()
    markQueueServed(w.workdir)
    const commit = (path: string, body: string, message = path): string => {
      writeFileSync(join(w.clone, path), body)
      git(w.clone, "add", path)
      git(w.clone, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", message)
      return git(w.clone, "rev-parse", "HEAD")
    }
    // The declared target, as the author last saw it: the gate list, and nothing since.
    const declared = commit(".yrd.yml", "publication-review-paths: ['gated.ts']\n")
    git(w.clone, "update-ref", "refs/heads/main", declared)
    git(w.clone, "update-ref", "refs/remotes/origin/main", declared)
    const parent = commit("gated.ts", "landed parent\n", "gated.ts\n\nRefs: 42001")
    const head = commit("own.ts", "the head's own change\n")

    const issue = ["--issue", "42002"]
    const uncertain = `the queue may refuse the issue line: declared issue 42002 conflicts with 42001 bound at ${parent}`
    const refused = await w.run("submit", "task/local-submit", ...issue)
    expect(refused.exitCode, refused.stderr).not.toBe(0)
    expect(refused.stderr).toContain(uncertain)
    expect(refused.stderr).toContain("submit goes on, because this host has no queue clone")
    expect(refused.stderr).toContain("gated.ts needs a GO for this exact head")
    expect(refused.stderr).toContain(`this host has no queue clone at ${join(w.workdir, "repo")}`)

    // The queue's own clone, whose origin/main already carries the parent (its store, not the author's).
    git(w.root, "clone", "-q", "--no-local", w.clone, join(w.workdir, "repo"))
    git(join(w.workdir, "repo"), "update-ref", "refs/remotes/origin/main", parent)
    const requested = await w.run("submit", "task/local-submit", "--json", ...issue)
    expect(requested.exitCode, requested.stderr).toBe(0)
    expect(requested.stderr).not.toContain("may refuse the issue line")
    expect(requested.stderr).toContain(
      `publication paths from ${parent.slice(0, 12)} (already landed per the queue clone), not the local target ${declared.slice(0, 12)}`,
    )
    expect(JSON.parse(requested.stdout)).toMatchObject({ requested: true, head })

    git(w.clone, "checkout", "-q", "main")
    const newerMainWithoutTheParent = commit("newer.ts", "main went on\n")
    git(w.clone, "update-ref", "refs/remotes/origin/main", newerMainWithoutTheParent)
    git(w.clone, "checkout", "-q", "task/local-submit")
    git(w.clone, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "merge", "-q", "--no-edit", "main")
    const merged = await w.run("submit", "task/local-submit", "--dry-run", ...issue)
    expect(merged.exitCode, merged.stderr).toBe(0)
    expect(merged.stderr).toContain(uncertain)
    expect(merged.stderr).toContain(`submit goes on, because commit ${parent.slice(0, 12)} has already landed`)
  })

  /** hh 42762 (@cto 7be111d9): submit asks the merge gate's own judge, so what merge would refuse refuses here. */
  describe("a --cto-verdict on a gated change is judged by the merge gate's own reader (hh 42762)", () => {
    async function gated() {
      const w = await fixture()
      markQueueServed(w.workdir)
      const commit = (path: string, body: string): string => {
        writeFileSync(join(w.clone, path), body)
        git(w.clone, "add", path)
        git(w.clone, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", path)
        return git(w.clone, "rev-parse", "HEAD")
      }
      const declared = commit(".yrd.yml", "publication-review-paths: ['gated.ts']\n")
      git(w.clone, "update-ref", "refs/heads/main", declared)
      git(w.clone, "update-ref", "refs/remotes/origin/main", declared)
      const head = commit("gated.ts", "the reviewed change\n")
      return { ...w, declared, head }
    }
    const review = "bb555e0c-1111-2222-3333-444444444444"

    it("reads a --cto-verdict on a change that touches no gated path too (hh 45064)", async () => {
      const w = await fixture()
      markQueueServed(w.workdir)
      writeFileSync(join(w.clone, ".yrd.yml"), "publication-review-paths: ['gated.ts']\n")
      git(w.clone, "add", ".yrd.yml")
      git(w.clone, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "gate list")
      const declared = git(w.clone, "rev-parse", "HEAD")
      git(w.clone, "update-ref", "refs/heads/main", declared)
      git(w.clone, "update-ref", "refs/remotes/origin/main", declared)
      writeFileSync(join(w.clone, "own.ts"), "an ungated change\n")
      git(w.clone, "add", "own.ts")
      git(w.clone, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "own")
      const head = git(w.clone, "rev-parse", "HEAD")
      const asked: string[] = []
      w.useReader(async (id) => {
        asked.push(id)
        return { kind: "go", journalPath: "/test/tribe.db", approvedHead: head }
      })
      const filed = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(filed.exitCode, filed.stderr).toBe(0)
      expect(filed.stderr).toContain(`--cto-verdict ${review} is a GO for ${head.slice(0, 12)}, checked at submit`)
      expect(asked).toEqual([review])

      w.useReader(async (id) => ({ kind: "refuse", reason: `Tribe verdict ${id} is an answer, not a GO` }))
      const refused = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(refused.exitCode, refused.stderr).not.toBe(0)
      expect(refused.stderr).toContain(`Tribe verdict ${review} is an answer, not a GO`)
      expect(refused.stderr).toContain("nothing was submitted")
    })

    it("refuses before filing when the gate's reader refuses, naming its reason", async () => {
      const w = await gated()
      w.useReader(async (id) => ({ kind: "refuse", reason: `Tribe verdict ${id} is NO-GO or lacks a GO summary` }))
      const refused = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(refused.exitCode, refused.stderr).toBe(2)
      expect(refused.stderr).toContain(`gated.ts: Tribe verdict ${review} is NO-GO or lacks a GO summary`)
      expect(refused.stderr).toContain("nothing was submitted")
      expect(listQueueIntents(w.workdir)).toEqual([])
    })

    it("hands the reader the head landed onto the local target, writing no ref", async () => {
      const w = await gated()
      const refs = git(w.clone, "for-each-ref", "--format=%(refname) %(objectname)")
      const asked: { id: string; head: string; equivalence: Readonly<Record<string, string>> }[] = []
      w.useReader(async (id, head, _prove, _readAuthorship, equivalence) => {
        asked.push({ id, head, equivalence })
        return { kind: "go", journalPath: "/test/tribe.db", approvedHead: head }
      })
      const filed = await w.run("submit", "task/local-submit", "--cto-verdict", review, "--json")
      expect(filed.exitCode, filed.stderr).toBe(0)
      expect(JSON.parse(filed.stdout)).toMatchObject({ requested: true, head: w.head, review })
      expect(asked).toHaveLength(1)
      const [one] = asked
      expect(one).toMatchObject({ id: review, head: w.head })
      expect(one?.equivalence).toMatchObject({ submitted: w.head, base: w.declared })
      const candidate = one?.equivalence["candidate"] ?? ""
      expect(git(w.clone, "rev-parse", `${candidate}^{tree}`)).toBe(
        git(w.clone, "merge-tree", "--write-tree", w.declared, w.head),
      )
      expect(git(w.clone, "rev-list", "--parents", "-n", "1", candidate)).toBe(`${candidate} ${w.declared} ${w.head}`)
      expect(git(w.clone, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs)
    })

    it("files a carry the judge proves, saying the merge judges it again", async () => {
      const w = await gated()
      w.useReader(async () => ({ kind: "go", journalPath: "/test/tribe.db", approvedHead: w.declared }))
      const filed = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(filed.exitCode, filed.stderr).toBe(0)
      expect(filed.stderr).toContain(`GO'd ${w.declared}`)
      expect(filed.stderr).toContain("judged again at merge")
      expect(listQueueIntents(w.workdir)).toHaveLength(1)
    })

    it("refuses a carry of a root commit off the head's history that this host's queue clone cannot read", async () => {
      const w = await gated()
      git(w.clone, "checkout", "-q", "-b", "side", w.declared)
      writeFileSync(join(w.clone, "gated.ts"), "the reviewed change\n")
      git(w.clone, "add", "gated.ts")
      git(w.clone, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "side")
      const side = git(w.clone, "rev-parse", "HEAD")
      git(w.clone, "checkout", "-q", "task/local-submit")
      w.useReader(async () => ({ kind: "go", journalPath: "/test/tribe.db", approvedHead: side }))

      const refused = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(refused.exitCode, refused.stderr).toBe(2)
      expect(refused.stderr).toContain(`approved ${side}, which is not in ${w.head}'s history`)
      expect(refused.stderr).toContain(`no queue clone at ${join(w.workdir, "repo")}`)
      expect(listQueueIntents(w.workdir)).toEqual([])

      const queueClone = join(w.workdir, "repo")
      git(w.root, "clone", "-q", "--no-local", "--single-branch", "--branch", "main", w.clone, queueClone)
      const unreadable = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(unreadable.exitCode, unreadable.stderr).toBe(2)
      expect(unreadable.stderr).toContain(`not readable in this host's queue clone ${queueClone}`)
      expect(unreadable.stderr).toContain(`git cat-file -e ${side}^{commit}`)
      expect(listQueueIntents(w.workdir)).toEqual([])

      git(queueClone, "fetch", "-q", w.clone, "side")
      const filed = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(filed.exitCode, filed.stderr).toBe(0)
      expect(filed.stderr).toContain("judged again at merge")
    })

    it("leaves a change that does not merge cleanly onto the local target to the merge gate", async () => {
      const w = await gated()
      git(w.clone, "checkout", "-q", "-b", "moved", w.declared)
      writeFileSync(join(w.clone, "gated.ts"), "the target's own edit\n")
      git(w.clone, "add", "gated.ts")
      git(w.clone, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "-m", "moved")
      const moved = git(w.clone, "rev-parse", "HEAD")
      git(w.clone, "checkout", "-q", "task/local-submit")
      git(w.clone, "update-ref", "refs/remotes/origin/main", moved)
      git(w.clone, "update-ref", "refs/heads/main", moved)
      let asked = 0
      w.useReader(async (_id, head) => {
        asked++
        return { kind: "go", journalPath: "/test/tribe.db", approvedHead: head }
      })
      const filed = await w.run("submit", "task/local-submit", "--cto-verdict", review)
      expect(filed.exitCode, filed.stderr).toBe(0)
      expect(filed.stderr).toContain(`does not merge cleanly onto ${moved.slice(0, 12)}`)
      expect(asked).toBe(0)
    })
  })

  it("previews without writes, then records the local head and truthful request receipt without contacting origin", async () => {
    const w = await fixture()
    markQueueServed(w.workdir)
    const refs = git(w.clone, "for-each-ref", "--format=%(refname) %(objectname)")
    const preview = await w.run("submit", "--dry-run")
    expect(preview.exitCode, preview.stderr).toBe(0)
    expect(preview.stdout).toContain("would request locally")
    expect(preview.stdout).not.toContain("queued")
    const previewJson = await w.run("submit", "task/local-submit", "--dry-run", "--json")
    expect(previewJson.exitCode, previewJson.stderr).toBe(0)
    expect(JSON.parse(previewJson.stdout)).toMatchObject({
      requested: false,
      dryRun: true,
      head: w.head,
      authorPath: w.clone,
    })
    expect(readdirSync(w.workdir)).toEqual([QUEUE_HEALTH_DOCUMENT])

    const review = "aa555e0c-1111-2222-3333-444444444444"
    const requested = await w.run(
      "queue",
      "submit",
      "task/local-submit",
      "--issue",
      "40878",
      "--cto-verdict",
      review,
      "--json",
    )
    expect(requested.exitCode, requested.stderr).toBe(0)
    const receipt = JSON.parse(requested.stdout) as SubmitReceipt
    expect(receipt).toMatchObject({
      requested: true,
      queue: w.queue,
      branch: "task/local-submit",
      head: w.head,
      authorPath: w.clone,
    })
    const files = listQueueIntents(w.workdir)
    expect(files).toEqual([receipt.file])
    expect(receipt.id).toBe(basename(receipt.file, ".json"))
    expect(readQueueIntent(receipt.file)).toMatchObject({
      intent: "submit",
      queue: w.queue,
      branch: "task/local-submit",
      head: w.head,
      authorPath: w.clone,
      submitter: "@dev/2",
      issue: "40878",
      review,
      uid: process.getuid!(),
    })
    const retry = await w.run("submit", "--issue", "40878", "--cto-verdict", review)
    expect(retry.exitCode, retry.stderr).toBe(0)
    // A re-file of the standing request is not a second request: it says what stands, never "requested locally".
    expect(retry.stdout).toBe(
      `submit request ${receipt.id} already stands for task/local-submit at ${w.head} (filed ${readQueueIntent(receipt.file)?.at}); nothing new was written; the queue's next round reads it\n`,
    )
    expect(listQueueIntents(w.workdir)).toEqual(files)
    expect(existsSync(join(w.workdir, "repo"))).toBe(false)
    expect(git(w.clone, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs)
  })

  /** @failure A submit with no result recipient writes a receipt that cannot deliver its later refusal.
   * @level l2 @consumer local submit callers; successful receipt cases always name a submitter.
   */
  it.each([
    { args: ["submit"], defaultSubmitter: undefined },
    { args: ["queue", "submit"], defaultSubmitter: "  " },
    { args: ["submit", "--submitter", "unknown"], defaultSubmitter: "@dev/2" },
  ])("refuses an unknown submitter before receipt or transport: $args", async ({ args, defaultSubmitter }) => {
    const w = await fixture()
    vi.stubEnv("YRD_DEFAULT_SUBMITTER", defaultSubmitter)
    vi.stubEnv("TRIBE_SESSION_NAME", undefined)
    const trace = join(w.root, "submit-git.trace")
    vi.stubEnv("GIT_TRACE", trace)
    vi.mocked(queueLocation.resolveQueueLocation).mockClear()

    const result = await w.run(...args, "--json")

    expect(result.exitCode, result.stderr).toBe(2)
    expect(result.stderr).toContain("submitter resolves to unknown")
    expect(result.stderr).toContain("--submitter")
    expect(result.stderr).toContain("YRD_DEFAULT_SUBMITTER")
    expect(result.stderr).toContain("TRIBE_SESSION_NAME")
    expect(result.stdout).toBe("")
    expect(listQueueIntents(w.workdir)).toEqual([])
    expect(existsSync(w.state)).toBe(false)
    expect(queueLocation.resolveQueueLocation).not.toHaveBeenCalled()
    expect(existsSync(trace)).toBe(false)
  })

  it("refuses removed preparation flags before resolving a queue or writing a request", async () => {
    const w = await fixture()
    git(w.clone, "remote", "set-head", "origin", "-d")
    for (const flags of [["--prepare"], ["--gitlink", `vendor/child=${w.head}`]]) {
      const result = await w.run("submit", ...flags)
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain(
        "--prepare/--gitlink are gone: commit the gitlink locally (git super), then yrd submit <branch>; the queue publishes the child commits.",
      )
      expect(result.stdout).toBe("")
    }
    expect(existsSync(w.state)).toBe(false)
  })

  it("refuses missing local heads, invalid names, the target branch and unresolved target without remote fallback", async () => {
    const w = await fixture()
    markQueueServed(w.workdir)
    for (const branch of ["task/missing", "bad..branch", "main"]) {
      const result = await w.run("submit", branch, "--dry-run")
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain(branch)
      expect(result.stdout).toBe("")
    }
    const invalidTarget = await w.run("submit", "--queue", "bad..target", "--dry-run")
    expect(invalidTarget.exitCode).toBe(2)
    expect(invalidTarget.stderr).toContain("bad..target")
    const invalidReview = await w.run("submit", "--cto-verdict", "short", "--dry-run")
    expect(invalidReview.exitCode).toBe(2)
    expect(invalidReview.stderr).toContain("--cto-verdict requires a full Tribe message ID")
    git(w.clone, "remote", "set-head", "origin", "-d")
    const missingTarget = await w.run("submit", "--dry-run")
    expect(missingTarget.exitCode).toBe(2)
    expect(missingTarget.stderr).toContain("no refs/remotes/origin/HEAD")
    expect(missingTarget.stderr).toContain("--queue")
    const explicit = await w.run("submit", "--queue", "main", "--dry-run")
    expect(explicit.exitCode, explicit.stderr).toBe(0)
    git(w.clone, "checkout", "-q", "--detach")
    const detached = await w.run("submit", "--queue", "main", "--dry-run")
    expect(detached.exitCode).toBe(2)
    expect(detached.stderr).toContain("branch")
    expect(readdirSync(w.workdir)).toEqual([QUEUE_HEALTH_DOCUMENT])
  })
})

describe("ownedQueueClone (hh 25626)", () => {
  it("names the queue-owned clone from local records alone, as the queue resolves it", async () => {
    const { clone, state } = offlineClone()
    const env = offlineEnv({ YRD_WORKDIR: join(state, "yrd") })

    const owned = await ownedQueueClone(clone, env)

    expect(owned).toBe(join(state, "yrd", "github.com", "beorn", "hh-dev~main", "repo"))
    // The same address and workdir the queue's own resolver answers (its reader path clones nothing).
    const location = await resolveQueueLocation(clone, undefined, env, "reader")
    expect(owned).toBe(join(location.workdir, "repo"))
  })

  it("follows the repository's yrd.workdir, as the live service does", async () => {
    const { root, clone } = offlineClone()
    const workdir = join(root, "declared-workdir")
    git(clone, "config", "yrd.workdir", workdir)
    // The test pin's YRD_WORKDIR outranks the declaration this row is about.
    const env = offlineEnv()
    delete env.YRD_WORKDIR

    await expect(ownedQueueClone(clone, env)).resolves.toBe(join(workdir, "github.com", "beorn", "hh-dev~main", "repo"))
  })

  it("fails loud, naming the fix, when the clone records no origin/HEAD, rather than asking GitHub", async () => {
    const { root, clone, state } = offlineClone()
    git(clone, "remote", "set-head", "origin", "-d")
    const refusal = await ownedQueueClone(clone, offlineEnv({ YRD_WORKDIR: join(state, "yrd") })).catch(
      (error: unknown) => error,
    )
    expect(refusal).toBeInstanceOf(Error)
    expect(String(refusal)).toContain("records no refs/remotes/origin/HEAD")
    const command = /run `([^`]+)`/u.exec(String(refusal))?.[1]
    if (command === undefined) throw new Error("origin/HEAD refusal supplied no repair command")
    git(clone, "config", `url.${join(root, "gone")}.insteadOf`, "git@github.com:beorn/hh-dev.git")
    const outside = outsideRepositoryRoot()
    roots.push(outside)
    const repaired = spawnSync("/bin/sh", ["-c", command], {
      cwd: outside,
      encoding: "utf8",
      env: offlineEnv({ GIT_ALLOW_PROTOCOL: "file" }),
    })
    expect(repaired.status, repaired.stderr).toBe(0)
    expect(git(clone, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/main")
    await expect(ownedQueueClone(clone, offlineEnv({ YRD_WORKDIR: join(state, "yrd") }))).resolves.toBe(
      join(state, "yrd", "github.com", "beorn", "hh-dev~main", "repo"),
    )
  })
})

/** @failure A local submit or daemon selects caller-specific state that the other process never reads.
 * @level l2 @consumer local submit intake and queue daemon startup
 * Existing workdir tests prove precedence, not that both producers and consumers obey the installed service declaration.
 */
describe("service-bound submit and runner workdir", () => {
  function fixture() {
    const w = offlineClone()
    const service = join(w.root, "service")
    git(w.root, "init", "-q", "-b", "main", service)
    const state = join(w.root, "service-state")
    git(service, "config", "yrd.workdir", state)
    const env = offlineEnv({ XDG_STATE_HOME: join(w.root, "caller-state") })
    delete env.YRD_WORKDIR
    return { ...w, service, state, env }
  }

  it("submits to the installed service declaration even when the caller home would select another state root", async () => {
    const w = fixture()
    const location = await resolveQueueLocation(w.clone, "main", w.env, "submit", undefined, w.service)
    expect(location.workdir).toBe(join(w.state, "github.com", "beorn", "hh-dev~main"))
    expect(existsSync(w.state)).toBe(false)
  })

  it("refuses submitter overrides before a clone or request is written", async () => {
    const w = fixture()
    const wrong = join(w.root, "wrong-state")
    await expect(
      resolveQueueLocation(w.clone, "main", { ...w.env, YRD_WORKDIR: wrong }, "submit", undefined, w.service),
    ).rejects.toThrow(`YRD_WORKDIR selects ${wrong}, but the service declares ${w.state}`)
    git(w.clone, "config", "yrd.workdir", wrong)
    await expect(resolveQueueLocation(w.clone, "main", w.env, "submit", undefined, w.service)).rejects.toThrow(
      `yrd.workdir at ${w.clone} selects ${wrong}, but the service declares ${w.state}`,
    )
    expect(existsSync(wrong)).toBe(false)
    expect(existsSync(w.state)).toBe(false)
  })

  it.each(["run", "up"])(
    "refuses queue %s when the daemon environment selects a different workdir",
    async (command) => {
      const w = fixture()
      const wrong = join(w.root, "daemon-state")
      await installedService(w.service)
      vi.stubEnv("YRD_WORKDIR", wrong)
      let stdout = ""
      let stderr = ""
      const exit = await runYrdProcess([process.execPath, YRD_ENTRY, "queue", command, "--queue", "main"], {
        cwd: w.clone,
        color: false,
        localBranchProtections: null,
        stdout: (text) => {
          stdout += text
        },
        stderr: (text) => {
          stderr += text
        },
      })
      expect(exit).toBe(2)
      expect(stderr).toContain(`YRD_WORKDIR selects ${wrong}, but the service declares ${w.state}`)
      expect(stdout).toBe("")
      expect(existsSync(wrong)).toBe(false)
      expect(existsSync(w.state)).toBe(false)
    },
  )

  it("names the service setup command when its local declaration is absent", async () => {
    const w = fixture()
    git(w.service, "config", "--unset", "yrd.workdir")
    await expect(resolveQueueLocation(w.clone, "main", w.env, "submit", undefined, w.service)).rejects.toThrow(
      "config --local yrd.workdir",
    )
    expect(existsSync(w.state)).toBe(false)
  })
})

describe("container repository with nested checkout (hh 30719)", () => {
  it("refuses unaddressed yrd commands in the container root before cloning or reporting ENOENT health", async () => {
    const root = mkdtempSync(join(tmpdir(), "yrd-container-root-"))
    roots.push(root)
    const state = join(root, "xdg-state")
    const containerUpstream = join(root, "container-upstream")
    git(root, "init", "-q", "-b", "main", containerUpstream)
    git(
      containerUpstream,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "state",
    )
    const container = join(root, "hh")
    git(root, "clone", "-q", containerUpstream, container)
    mkdirSync(join(container, "pm"), { recursive: true })

    const devUpstream = join(root, "dev-upstream")
    git(root, "init", "-q", "-b", "main", devUpstream)
    git(devUpstream, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "commit", "-q", "--allow-empty", "-m", "code")
    const dev = join(container, "dev")
    git(root, "clone", "-q", devUpstream, dev)
    git(dev, "remote", "set-url", "origin", "git@github.com:beorn/hh-dev.git")
    writeFileSync(join(dev, ".yrd.yml"), "target:\n  branch: main\n")

    const previousState = process.env.XDG_STATE_HOME
    const previousWorkdir = process.env.YRD_WORKDIR
    process.env.XDG_STATE_HOME = state
    process.env.YRD_WORKDIR = join(state, "yrd")
    try {
      for (const cwd of [container, join(container, "pm")]) {
        await expect(
          resolveQueueLocation(cwd, undefined, offlineEnv({ YRD_WORKDIR: join(state, "yrd") })),
        ).rejects.toThrow(
          new RegExp(
            `is inside container repository .* \\(no \\.yrd\\.yml\\), not the nested checkout .*; run from .*, or address the queue with --queue <repo>#<branch>`,
            "u",
          ),
        )
        await expect(ownedQueueClone(cwd, offlineEnv({ YRD_WORKDIR: join(state, "yrd") }))).rejects.toThrow(
          /run from .*, or address the queue with --queue <repo>#<branch>/u,
        )

        for (const argv of [
          ["queue", "health"],
          ["queue", "list", "--json"],
          ["env", "list", "--json"],
          ["issues", "view", "30719"],
        ]) {
          let stdout = ""
          let stderr = ""
          const io: YrdCliIO = {
            localBranchProtections: null,
            color: false,
            cwd,
            stdout(text) {
              stdout += text
            },
            stderr(text) {
              stderr += text
            },
          }
          const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...argv], io)
          expect(exitCode, argv.join(" ")).toBe(2)
          expect(stdout, argv.join(" ")).toBe("")
          expect(stderr, argv.join(" ")).toContain(`not the nested checkout ${dev}`)
          expect(stderr, argv.join(" ")).toContain(`run from ${dev}, or address the queue with --queue <repo>#<branch>`)
        }
      }
      // Proves ensureOwnedClone never ran against the container repo's origin.
      expect(existsSync(state)).toBe(false)
      // And from the nested dev checkout itself, resolution succeeds.
      await expect(ownedQueueClone(dev, offlineEnv({ YRD_WORKDIR: join(state, "yrd") }))).resolves.toBe(
        join(state, "yrd", "github.com", "beorn", "hh-dev~main", "repo"),
      )
    } finally {
      if (previousState === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = previousState
      if (previousWorkdir === undefined) delete process.env.YRD_WORKDIR
      else process.env.YRD_WORKDIR = previousWorkdir
    }
  })

  it("discovers any immediate child checkout with .git and .yrd.yml without hardcoding dev", async () => {
    const root = mkdtempSync(join(tmpdir(), "yrd-container-generic-"))
    roots.push(root)
    const state = join(root, "xdg-state")
    const container = join(root, "workspace")
    git(root, "init", "-q", "-b", "main", container)

    const nested = join(container, "code-repo")
    git(root, "init", "-q", "-b", "main", nested)
    writeFileSync(join(nested, ".yrd.yml"), "target:\n  branch: main\n")

    await expect(
      resolveQueueLocation(container, undefined, offlineEnv({ YRD_WORKDIR: join(state, "yrd") })),
    ).rejects.toThrow(
      `${container} is inside container repository ${container} (no .yrd.yml), not the nested checkout ${nested}; run from ${nested}, or address the queue with --queue <repo>#<branch>`,
    )
    expect(existsSync(state)).toBe(false)
  })
})
