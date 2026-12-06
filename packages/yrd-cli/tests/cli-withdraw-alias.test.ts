/**
 * @failure  `yrd withdraw` is the verb beside `yrd submit` and `yrd merge`
 *           (24824, absorbing design 3b § 1). Without the top-level spelling the
 *           prompt answers "unknown command 'withdraw'" for the one ending an
 *           operator writes by hand, and an alias that is a second
 *           implementation drifts from `yrd queue withdraw` the first time
 *           either spelling grows a flag.
 * @consumer the operator ending a change at the prompt · the stuck record's
 *           cures, which name withdraw first · the /yrd skill, which keeps
 *           `yrd queue withdraw` working
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { settleQueueIntent, stageQueueIntent, submit } from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { birthEventQueue } from "./support/event-queue-birth.ts"
import { runYrdProcess } from "../src/cli.ts"
import { YRD_ENTRY } from "./support/yrd-entry.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

const roots: string[] = []

afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string; report: string }>

/** The CLI as the shell runs it: argv in, exit code and both streams out. */
async function yrd(cwd: string, ...args: string[]): Promise<Ran> {
  return yrdServedBy(undefined, cwd, ...args)
}

/** The same CLI, shipped from `ownLocation`: the repository whose `yrd.workdir` is the installed service's. */
async function yrdServedBy(ownLocation: string | undefined, cwd: string, ...args: string[]): Promise<Ran> {
  let stdout = ""
  let stderr = ""
  const io: YrdCliIO = {
    ...(ownLocation === undefined ? {} : { ownLocation }),
    localBranchProtections: null,
    color: false,
    cwd,
    stderr(text) {
      stderr += text
    },
    stdout(text) {
      stdout += text
    },
  }
  const exitCode = await runYrdProcess([process.execPath, YRD_ENTRY, ...args], io)
  return {
    exitCode,
    report: `yrd ${args.join(" ")} exited ${String(exitCode)}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
    stderr,
    stdout,
  }
}

/** A bare remote whose `main` declares the queue, a clone of it, and one change per named branch. */
async function queueWithChanges(...branches: readonly string[]): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "yrd-cli-withdraw-alias-"))
  roots.push(root)
  const seed = gitIn(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), "checks:\n  - verify:\n      run: test -f pass.txt\n")
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main declares the queue"])
  await git(["push", "--quiet", "origin", "main"])
  await birthEventQueue(work, "main", { localStore: false })
  for (const branch of branches) {
    await git(["checkout", "--quiet", "-b", branch, "main"])
    writeFileSync(join(work, "pass.txt"), `${branch}\n`)
    await git(["add", "."])
    await git(["commit", "--quiet", "-m", `${branch} does its work`])
    await git(["checkout", "--quiet", "main"])
    await submit(git, "origin", { branch, submitter: "@dev/10", target: { branch: "main", remote: "origin" } })
  }
  mkdirSync(join(root, "queue"), { recursive: true })
  return work
}

/** One withdrawal's reading with the branch it names and every sha replaced, so two branches' readings compare. */
function shapeOf(text: string, branch: string): string {
  return text.replaceAll(branch, "<branch>").replaceAll(/[0-9a-f]{7,40}/gu, "<sha>")
}

/** The state `yrd list --json` reads for one branch. */
async function stateOf(work: string, branch: string): Promise<string | undefined> {
  const listed = await yrd(work, "list", "--json", "--fresh")
  expect(listed.exitCode, listed.report).toBe(0)
  const rows = (JSON.parse(listed.stdout) as { published: { changes: readonly { branch: string; state: string }[] } })
    .published.changes
  return rows.find((row) => row.branch === branch)?.state
}

describe("`yrd withdraw` is `yrd queue withdraw`", () => {
  it("ends the change the same way, with the same reading and the same exit code", async () => {
    const work = await queueWithChanges("task/one", "task/two")

    const canonical = await yrd(work, "queue", "withdraw", "task/one", "--json", "--reason", "the operator said so")
    const alias = await yrd(work, "withdraw", "task/two", "--json", "--reason", "the operator said so")

    expect(canonical.exitCode, canonical.report).toBe(0)
    expect(alias.exitCode, alias.report).toBe(canonical.exitCode)
    expect(shapeOf(alias.stdout, "task/two")).toBe(shapeOf(canonical.stdout, "task/one"))
    // The ending is real on both, and it is the branch each command named.
    expect(await stateOf(work, "task/one")).toBe("cancelled")
    expect(await stateOf(work, "task/two")).toBe("cancelled")
  })

  it("prints the same line without --json, and refuses the same way when nothing is in line", async () => {
    const work = await queueWithChanges("task/one", "task/two")

    const canonical = await yrd(work, "queue", "withdraw", "task/one")
    const alias = await yrd(work, "withdraw", "task/two")
    expect(alias.exitCode, alias.report).toBe(canonical.exitCode)
    expect(shapeOf(alias.stdout, "task/two")).toBe(shapeOf(canonical.stdout, "task/one"))

    // Nothing left to end: the same refusal, byte for byte, on the same branch.
    const refusedCanonical = await yrd(work, "queue", "withdraw", "task/one")
    const refusedAlias = await yrd(work, "withdraw", "task/one")
    expect(refusedCanonical.exitCode, refusedCanonical.report).toBe(1)
    expect(refusedAlias.exitCode, refusedAlias.report).toBe(1)
    expect(refusedAlias.stderr).toBe(refusedCanonical.stderr)
    // 29387: the refusal names its cure, because an ended change is retired by drop, never by withdraw.
    expect(refusedCanonical.stderr, refusedCanonical.report).toContain("already ended cancelled")
    expect(refusedCanonical.stderr, refusedCanonical.report).toContain(
      "yrd 'drop' 'task/one' '--retire' '--tip' '<observed-full-oid>' '--reason' '<why>'",
    )
  })

  it("takes the same flags and teaches the alias in help", async () => {
    const work = await queueWithChanges("task/one")

    const flagsOf = (help: string): string[] =>
      [...help.matchAll(/^\s+(--[a-z-]+)/gmu)].map((match) => match[1] ?? "").sort()
    const canonicalHelp = await yrd(work, "queue", "withdraw", "--help")
    const aliasHelp = await yrd(work, "withdraw", "--help")
    expect(canonicalHelp.exitCode, canonicalHelp.report).toBe(0)
    expect(aliasHelp.exitCode, aliasHelp.report).toBe(0)
    expect(flagsOf(aliasHelp.stdout)).toEqual(["--head", "--json", "--notify", "--queue", "--reason", "--submitter"])
    expect(flagsOf(aliasHelp.stdout)).toEqual(flagsOf(canonicalHelp.stdout))
    // One explanation, on both spellings.
    for (const help of [canonicalHelp, aliasHelp]) {
      expect(help.stdout, help.report).toContain("On withdraw:")
      expect(help.stdout.replace(/\s+/gu, " "), help.report).toContain("resubmitting the branch re-opens it")
      // 27262: the actor and the coordination recipient are separate fields on
      // withdraw/drop. --submitter sets only By:; --notify sets Recipient.
      const submitterHelp = help.stdout.split("\n").find((line) => line.includes("--submitter")) ?? ""
      expect(submitterHelp, help.report).toMatch(/actor/iu)
      expect(submitterHelp, help.report).not.toMatch(/result recipient/iu)
    }

    const help = await yrd(work, "--help")
    expect(help.exitCode, help.report).toBe(0)
    const aliases = help.stdout.slice(help.stdout.indexOf("Aliases:"), help.stdout.indexOf("Examples:"))
    expect(aliases).toMatch(/yrd withdraw\s+yrd queue withdraw/u)
  })
})

/**
 * hh 41034 (@cto b9d987b0): a withdraw addressed to the installed service's own queue is a request the queue round
 * runs under its own credential, as a local submit is, so a seat with no GitHub credential can end a change. A
 * caller-selected root keeps the direct withdraw every test above exercises.
 */
describe("`yrd withdraw` on a queue the installed service runs", () => {
  /** A service repository declaring the same state root the work clone reads. */
  async function servedQueue(...branches: readonly string[]) {
    const work = await queueWithChanges(...branches)
    // The root this queue resolves to, as birthEventQueue declares it.
    const declared = process.env.YRD_WORKDIR ?? join(dirname(work), "queue")
    // A real clone records origin/HEAD; this one was cut from an empty remote, so name it as clone would have.
    await gitIn(work)(["remote", "set-head", "origin", "main"])
    const service = join(dirname(work), "service")
    mkdirSync(service)
    const git = gitIn(service)
    await git(["init", "--quiet", "--initial-branch=main"])
    await git(["config", "--local", "yrd.workdir", declared])
    return { work, service }
  }

  it("files a request and says so, with the remote unreachable", async () => {
    const { work, service } = await servedQueue("task/one", "task/two")
    renameSync(join(dirname(work), "remote.git"), join(dirname(work), "remote.git.gone"))

    const filed = await yrdServedBy(
      service,
      work,
      "withdraw",
      "task/one",
      "--submitter",
      "@dev/10",
      "--json",
      "--reason",
      "superseded",
    )
    expect(filed.exitCode, filed.report).toBe(0)
    const reply = JSON.parse(filed.stdout) as {
      state: string
      id: string
      file: string
      branch: string
      requester: string
      reason: string
      show: string
    }
    expect(reply).toMatchObject({
      state: "requested",
      branch: "task/one",
      requester: "@dev/10",
      reason: "superseded",
      show: "yrd queue show task/one",
    })
    // The named command is one the CLI runs (it once named `yrd show`, which does not exist).
    const shown = await yrdServedBy(service, work, ...reply.show.split(" ").slice(1))
    expect(shown.stderr, shown.report).not.toMatch(/unknown command/u)
    expect(JSON.parse(readFileSync(reply.file, "utf8"))).toMatchObject({
      intent: "withdraw",
      branch: "task/one",
      requester: "@dev/10",
    })
    expect(reply.file).toContain(`withdraw-requests/${reply.id}.json`)

    const said = await yrdServedBy(service, work, "withdraw", "task/two", "--submitter", "@dev/10")
    expect(said.exitCode, said.report).toBe(0)
    expect(said.stdout, said.report).toMatch(
      /^withdraw requested locally \(request [^)]+\); not withdrawn yet: .* See: yrd queue show task\/two\n$/u,
    )
  })

  it("shows the request and then its outcome to a seat that cannot fetch (@cto 10aa3c46)", async () => {
    const { work, service } = await servedQueue("task/one")
    const filed = await yrdServedBy(service, work, "withdraw", "task/one", "--submitter", "@dev/10", "--json")
    expect(filed.exitCode, filed.report).toBe(0)
    const { file, id } = JSON.parse(filed.stdout) as { file: string; id: string }
    // The host holds the service's store, read once (<queue root>/repo); from here on it cannot fetch.
    const queueRoot = dirname(dirname(dirname(dirname(file))))
    await gitIn(dirname(work))([
      "clone",
      "--quiet",
      "--mirror",
      join(dirname(work), "remote.git"),
      join(queueRoot, "repo"),
    ])
    renameSync(join(dirname(work), "remote.git"), join(dirname(work), "remote.git.gone"))

    const pending = await yrdServedBy(service, work, "queue", "show", "task/one")
    expect(pending.exitCode, pending.report).toBe(0)
    expect(pending.stdout, pending.report).toContain(`task/one: withdraw requested at `)
    expect(pending.stdout, pending.report).toContain(`(request ${id})`)

    // The round settles it as the service would: staged, then settled with its outcome, on this host.
    const staged = stageQueueIntent(file)
    settleQueueIntent(staged, {
      kind: "withdrawn",
      head: "0".repeat(40),
      remoteRemoved: true,
      at: "2026-12-06T07:03:30.337Z",
    })

    const settled = await yrdServedBy(service, work, "queue", "show", "task/one")
    expect(settled.exitCode, settled.report).toBe(0)
    expect(settled.stdout, settled.report).toContain(
      `task/one: withdrawn at 2026-12-06T07:03:30.337Z by the queue service (request ${id}); the remote branch was removed`,
    )
    expect(settled.stdout, settled.report).not.toContain("no change for")
    const json = await yrdServedBy(service, work, "queue", "show", "task/one", "--json")
    expect(JSON.parse(json.stdout), json.report).toMatchObject({
      withdrawRequest: { value: { id, outcome: { kind: "withdrawn" } } },
    })

    // The live seat's case: its stale store holds no row for the branch at all, which used to read "no change".
    const ghost = await yrdServedBy(service, work, "withdraw", "task/unseen", "--submitter", "@dev/10")
    expect(ghost.exitCode, ghost.report).toBe(0)
    const unseen = await yrdServedBy(service, work, "queue", "show", "task/unseen")
    expect(unseen.exitCode, unseen.report).toBe(0)
    expect(unseen.stdout, unseen.report).toMatch(/^task\/unseen: withdraw requested at /mu)
    expect(unseen.stdout, unseen.report).not.toContain("no change for")
  })

  it("carries --head into the request, and refuses it where nothing would carry it (@cto 3ba4ca3a)", async () => {
    const { work, service } = await servedQueue("task/one")
    const head = (await gitIn(work)(["rev-parse", "task/one"])).trim()

    const prefix = await yrdServedBy(service, work, "withdraw", "task/one", "--head", head.slice(0, 12))
    expect(prefix.exitCode, prefix.report).not.toBe(0)
    expect(prefix.stderr, prefix.report).toContain("is not a full commit id")

    const filed = await yrdServedBy(service, work, "withdraw", "task/one", "--head", head, "--submitter", "@dev/10", "--json")
    expect(filed.exitCode, filed.report).toBe(0)
    const reply = JSON.parse(filed.stdout) as { head: string; file: string }
    expect(reply.head).toBe(head)
    expect(JSON.parse(readFileSync(reply.file, "utf8"))).toMatchObject({ intent: "withdraw", branch: "task/one", head })

    // No installed service runs this queue: a direct withdraw has no request to carry the head, so it refuses.
    const direct = await yrd(work, "withdraw", "task/one", "--head", head)
    expect(direct.exitCode, direct.report).not.toBe(0)
    expect(direct.stderr, direct.report).toContain("this queue is withdrawn directly")
  })

  it("names why the request rule did not apply when the queue cannot be named offline (@cto 54a950bb)", async () => {
    const { work, service } = await servedQueue("task/one")
    // No recorded origin/HEAD and no --queue: the queue is not nameable offline, so the direct path runs and fails.
    await gitIn(work)(["remote", "set-head", "origin", "--delete"])
    renameSync(join(dirname(work), "remote.git"), join(dirname(work), "remote.git.gone"))
    const failed = await yrdServedBy(service, work, "withdraw", "task/one", "--submitter", "@dev/10")
    expect(failed.exitCode, failed.report).not.toBe(0)
    expect(failed.stderr, failed.report).toContain("so the service request rule did not apply; pass --queue <address>")
    expect(failed.stderr, failed.report).toContain("the queue could not be named offline (")
  })

  it("refuses by name when the service's intake cannot be written, and withdraws nothing", async () => {
    const { work, service } = await servedQueue("task/one", "task/two")
    const first = await yrdServedBy(service, work, "withdraw", "task/two", "--submitter", "@dev/10", "--json")
    expect(first.exitCode, first.report).toBe(0)
    const intake = dirname((JSON.parse(first.stdout) as { file: string }).file)
    chmodSync(intake, 0o500)
    try {
      const refused = await yrdServedBy(service, work, "withdraw", "task/one", "--submitter", "@dev/10")
      expect(refused.exitCode, refused.report).not.toBe(0)
      expect(refused.stderr, refused.report).toContain(`the queue service's intake`)
      expect(refused.stderr, refused.report).toContain("nothing was withdrawn and no direct withdraw was tried")
    } finally {
      chmodSync(intake, 0o700)
    }
    expect(existsSync(join(intake, "task%2Fone.json"))).toBe(false)
    expect(await stateOf(work, "task/one")).not.toBe("cancelled")
  })
})
