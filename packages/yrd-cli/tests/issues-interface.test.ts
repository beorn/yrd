/**
 * @failure  `yrd issues <verb>` is the one reader of a project's issues declaration (bead 29644 slice R1; design
 *           issues-interface rev 6 § 4–§ 6, @cto ruling 0e9e794e). If it read the working tree, a seat's
 *           uncommitted edit would change what every caller runs; if it ignored a local origin, a worktree would
 *           run its own stale copy; if it shell-parsed a value, an issue title starting with `-` would become a
 *           provider option; and a misspelled verb or a write verb with no replay key would pass silently until
 *           the first caller needed it.
 * @level    l2 (temporary real Git repositories and a real provider process)
 * @testonly none
 * @consumer Yrd's issue reads (slice Y1, in-process) · Tent, staffing and tools through the CLI
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { safeRemoveSync } from "removely"
import { afterAll, describe, expect, it } from "vitest"
import { outsideRepositoryRoot } from "../../../tests/support/outside-repository.ts"
import { runYrdProcess } from "../src/cli.ts"
import {
  ISSUE_EVENT_WRITE_TIMEOUT_MS,
  issueEventReceiptAskKey,
  issueEventReceiptWindow,
  readIssueEventReceipt,
  readIssueEventReceipts,
  recoverIssueEvent,
} from "../src/issue-event-edge.ts"
import { tryAcquireFlock } from "@bearly/flock"
import { heldIssueEvents } from "../src/post-merge.ts"
import { YRD_ENTRY } from "./support/yrd-entry.ts"
import { notJsonEvidence, runIssuesVerb } from "../src/issues/run.ts"
import type { YrdCliExitCode, YrdCliIO } from "../src/types.ts"

const PROVIDER = resolve(import.meta.dirname, "support/fake-issues-provider.ts")
const BUN = process.execPath
const TMP = realpathSync(tmpdir())
const roots: string[] = []
const outsideRoots: string[] = []

afterAll(() => {
  for (const root of roots) safeRemoveSync(root, { within: TMP, allowedRoots: [TMP], allowMissing: true })
  for (const root of outsideRoots) {
    const base = resolve(dirname(root))
    safeRemoveSync(root, { within: base, allowedRoots: [base], allowMissing: true })
  }
})

const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} in ${cwd}: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}

function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-issues-")))
  roots.push(root)
  return root
}

/** YAML for a declaration: each verb maps to `bun <fake provider> <mode> ...rest`. JSON flow is valid YAML. */
function declare(verbs: Readonly<Record<string, unknown>>): string {
  return Object.entries(verbs)
    .map(([verb, argv]) => `${verb}: ${JSON.stringify(argv)}`)
    .join("\n")
    .concat("\n")
}

const provider = (mode: string, ...rest: string[]): string[] => [BUN, PROVIDER, mode, ...rest]

/** A one-repository project whose `main` commits the given files. */
function project(files: Readonly<Record<string, string>>, dir = join(scratch(), "project")): string {
  mkdirSync(dir, { recursive: true })
  git(dir, "init", "--quiet", "--initial-branch=main")
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text)
  git(dir, "add", "-A")
  git(dir, "commit", "--quiet", "-m", "seed")
  return dir
}

type Ran = Readonly<{ exitCode: YrdCliExitCode; stdout: string; stderr: string }>

type Envelope = Readonly<{
  declaration: Readonly<{ repository: string; commit: string; path: string }>
  verb: string
  result: unknown
}>

const envelopeOf = (ran: Ran): Envelope => JSON.parse(ran.stdout) as Envelope

async function yrd(cwd: string, ...args: string[]): Promise<Ran> {
  let stdout = ""
  let stderr = ""
  const io: YrdCliIO = {
    color: false,
    localBranchProtections: null,
    cwd,
    stderr(text) {
      stderr += text
    },
    stdout(text) {
      stdout += text
    },
  }
  const exitCode = await runYrdProcess([BUN, YRD_ENTRY, ...args], io)
  return { exitCode, stdout, stderr }
}

/** An event whose write's attempt window (hh #37333: ISSUE_EVENT_WRITE_TIMEOUT_MS) ended 60 s ago. */
const EVENT_AGE_PAST_WINDOW_MS = ISSUE_EVENT_WRITE_TIMEOUT_MS + 60_000

const ALL_READS = { view: provider("json", "<key>"), list: provider("json") }

describe("yrd issues", () => {
  /**
   * @failure An absence that ends before the original write's attempt window authorizes replay of a write that might still have landed.
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("holds a certified absence that ends before the write's attempt window", async () => {
    const key = `yrd-merged-${"c".repeat(40)}`
    // The event's write window ended 60 s ago; this absence stops 30 s short of that.
    const asOf = new Date(Date.now() - 90_000).toISOString()
    const root = project({
      "issues.yml": declare({ receipt: provider("reply", JSON.stringify({ key, status: "absent", asOf }), "<key>") }),
    })
    const workdir = scratch()
    const previous = tryAcquireFlock(join(workdir, "logs", "issue-events", `${key}.lock`))
    if (previous === null) throw new Error("fixture writer lock was already held")
    previous.release()
    const launches: string[] = []
    const outcome = await recoverIssueEvent(
      {
        kind: "merged",
        issue: "issue-held",
        source: "repo@head",
        text: "original merge",
        opId: key,
        projectRoot: root,
        cwd: root,
        env: GIT_ENV,
        workdir,
      },
      new Date(Date.now() - EVENT_AGE_PAST_WINDOW_MS),
      (input) => {
        launches.push(input.opId)
        return { launched: true, log: "fixture", exited: Promise.resolve(0) }
      },
    )
    expect(outcome).toMatchObject({
      status: "unavailable",
      diagnostic: expect.stringContaining("or an absence through "),
    })
    expect(launches).toEqual([])
  })

  /** A provider that answers as km does: it names the window it was asked for, and records each ask. */
  const windowed = (calls: string, status: "absent" | "applied" | "refused" | "ended") => [
    BUN,
    "-e",
    'const [calls,status,key,since,through]=process.argv.slice(-5); require("node:fs").appendFileSync(calls, [key,since,through].join(" ")+"\\n"); console.log(JSON.stringify(status==="applied"?{key,status,at:since}:status==="absent"?{key,status,asOf:through,since,through}:status==="ended"?{key,status,outcome:"conflict",reason:"the write recorded under this id ended as conflict"}:{key,status,reason:"daemon could not be asked within 2000 ms"}))',
    calls,
    status,
    "<key>",
    "<since>",
    "<through>",
  ]
  const recovering = (root: string, workdir: string, key: string) => ({
    kind: "merged" as const,
    issue: "issue-held",
    source: "repo@head",
    text: "original merge",
    opId: key,
    projectRoot: root,
    cwd: root,
    env: GIT_ENV,
    workdir,
  })
  const stoppedWriter = (workdir: string, key: string): void => {
    const previous = tryAcquireFlock(join(workdir, "logs", "issue-events", `${key}.lock`))
    if (previous === null) throw new Error("fixture writer lock was already held")
    previous.release()
  }

  /**
   * @failure Yrd asks while the original write can still land, takes the provider's "nothing yet" as absence and writes the event twice (hh 41167).
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("never asks for a receipt before the write's attempt window has ended", async () => {
    const key = `yrd-merged-${"d".repeat(40)}`
    const calls = join(scratch(), "calls")
    const root = project({ "issues.yml": declare({ receipt: windowed(calls, "absent") }) })
    const workdir = scratch()
    stoppedWriter(workdir, key)
    const launches: string[] = []
    const since = new Date("2026-12-04T16:05:04.000Z")
    const through = since.getTime() + ISSUE_EVENT_WRITE_TIMEOUT_MS
    const launch = (input: { opId: string }) => {
      launches.push(input.opId)
      return { launched: true as const, log: "fixture", exited: Promise.resolve(0) }
    }
    const early = await recoverIssueEvent(recovering(root, workdir, key), since, launch, undefined, {
      now: () => through - 1,
    })
    expect(early).toMatchObject({
      status: "unavailable",
      diagnostic: expect.stringContaining(
        "not yet provable: the original write's attempt window ends at 2026-12-04T16:08:04.000Z",
      ),
    })
    expect(existsSync(calls)).toBe(false)
    expect(launches).toEqual([])
    // At the window's end the same event is asked, with its own time and that end, and the proven absence replays it.
    const due = await recoverIssueEvent(recovering(root, workdir, key), since, launch, undefined, {
      now: () => through,
    })
    expect(due).toEqual({ status: "fulfilled" })
    expect(readFileSync(calls, "utf8")).toBe(`${key} 2026-12-04T16:05:04.000Z 2026-12-04T16:08:04.000Z\n`)
    expect(launches).toEqual([key])
  })

  /**
   * @failure hh #37333: the write ran under the project's declared event-timeout-ms, but recovery proved an absence
   * over Yrd's shorter default, while km could still answer, and recorded a landed write as missing.
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("proves an absence only over the declared event-timeout-ms, the bound the write ran under (hh #37333)", async () => {
    const key = `yrd-merged-${"f".repeat(40)}`
    const calls = join(scratch(), "calls")
    const root = project({
      "issues.yml": declare({ receipt: windowed(calls, "absent"), "event-timeout-ms": 780_000 }),
    })
    const workdir = scratch()
    stoppedWriter(workdir, key)
    const launches: string[] = []
    const since = new Date("2026-12-04T16:05:04.000Z")
    const launch = (input: { opId: string }) => {
      launches.push(input.opId)
      return { launched: true as const, log: "fixture", exited: Promise.resolve(0) }
    }
    // Past Yrd's default window, still inside the declared one: held, nothing asked.
    const early = await recoverIssueEvent(recovering(root, workdir, key), since, launch, undefined, {
      now: () => since.getTime() + ISSUE_EVENT_WRITE_TIMEOUT_MS + 1,
    })
    expect(early).toMatchObject({
      status: "unavailable",
      diagnostic: expect.stringContaining("attempt window ends at 2026-12-04T16:18:04.000Z"),
    })
    expect(existsSync(calls)).toBe(false)
    const due = await recoverIssueEvent(recovering(root, workdir, key), since, launch, undefined, {
      now: () => since.getTime() + 780_000,
    })
    expect(due).toEqual({ status: "fulfilled" })
    expect(readFileSync(calls, "utf8")).toBe(`${key} 2026-12-04T16:05:04.000Z 2026-12-04T16:18:04.000Z\n`)
    expect(launches).toEqual([key])
  })

  /**
   * @failure A provider that cannot yet prove its bounds is read as absent (a second write) or as a failure (an alarm for a state that cures itself).
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it.each([
    ["refused", "unavailable", 0],
    ["ended", "ended", 0],
    ["applied", "fulfilled", 0],
    ["absent", "fulfilled", 1],
  ] as const)("a %s answer ends %s after %i redispatch(es)", async (answer, status, redispatches) => {
    const key = `yrd-merged-${"e".repeat(40)}`
    const calls = join(scratch(), "calls")
    const root = project({ "issues.yml": declare({ receipt: windowed(calls, answer) }) })
    const workdir = scratch()
    stoppedWriter(workdir, key)
    const launches: string[] = []
    const outcome = await recoverIssueEvent(
      recovering(root, workdir, key),
      new Date(Date.now() - EVENT_AGE_PAST_WINDOW_MS),
      (input) => {
        launches.push(input.opId)
        return { launched: true, log: "fixture", exited: Promise.resolve(0) }
      },
    )
    expect(outcome.status).toBe(status)
    if (answer === "refused") {
      expect(outcome).toMatchObject({
        diagnostic: expect.stringContaining("provider refused the receipt: daemon could not be asked within 2000 ms"),
      })
    }
    const held = heldIssueEvents([{ recovery: true, providerId: key, ...outcome }])
    if (answer === "refused") {
      // Transient: the cause names a cure (the next recovery asks again), so the queue stays healthy.
      expect(held.causes).toEqual([expect.objectContaining({ count: 1, cure: expect.stringContaining("asks again") })])
    }
    if (answer === "ended") {
      // hh 41283: settled, not a fault. It names the event, the issue and the outcome, and is never counted as held,
      // so health stays healthy; a second service lifetime reads the same answer and counts it zero times again.
      expect(outcome).toMatchObject({
        outcome: "conflict",
        note: expect.stringContaining(
          `the merged event ${key} for issue issue-held ended as conflict at the provider; nothing to close`,
        ),
      })
      expect(held.count, "hh 42551: never counted as held is count 0").toBe(0)
      const again = await recoverIssueEvent(
        recovering(root, workdir, key),
        new Date(Date.now() - EVENT_AGE_PAST_WINDOW_MS),
        () => {
          throw new Error("an ended event is never replayed")
        },
      )
      expect(again.status).toBe("ended")
      expect(
        heldIssueEvents([
          { recovery: true, providerId: key, ...outcome },
          { recovery: true, providerId: key, ...again },
        ]).count,
      ).toBe(0)
    }
    expect(launches).toHaveLength(redispatches)
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(answer === "ended" ? 2 : 1)
  })

  /**
   * @failure A certified absence for an event whose writer lock file is gone (retained before locks, or its log dir
   *          cleaned) is held as "no local writer lock" on every pass forever: nothing redelivers it and nothing pages
   *          (hh 41167, found curing 41283).
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("redelivers a certified absence under a fresh writer lock when no lock file is left", async () => {
    const key = `yrd-merged-${"9".repeat(40)}`
    const calls = join(scratch(), "calls")
    const root = project({ "issues.yml": declare({ receipt: windowed(calls, "absent") }) })
    const workdir = scratch()
    const lock = join(workdir, "logs", "issue-events", `${key}.lock`)
    expect(existsSync(lock)).toBe(false)
    const launches: string[] = []
    const outcome = await recoverIssueEvent(
      recovering(root, workdir, key),
      new Date(Date.now() - EVENT_AGE_PAST_WINDOW_MS),
      (input) => {
        launches.push(input.opId)
        return { launched: true, log: "fixture", exited: Promise.resolve(0) }
      },
    )
    expect(outcome.status).toBe("fulfilled")
    expect(launches).toEqual([key])
    expect(existsSync(lock)).toBe(true)
  })

  /**
   * @failure A fresh lock is taken while another writer still holds the existing one, so the same event is written by two processes.
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("still holds a certified absence while another writer holds the lock", async () => {
    const key = `yrd-merged-${"8".repeat(40)}`
    const calls = join(scratch(), "calls")
    const root = project({ "issues.yml": declare({ receipt: windowed(calls, "absent") }) })
    const workdir = scratch()
    const holder = tryAcquireFlock(join(workdir, "logs", "issue-events", `${key}.lock`))
    if (holder === null) throw new Error("fixture writer lock was already held")
    using _holder = holder
    const outcome = await recoverIssueEvent(
      recovering(root, workdir, key),
      new Date(Date.now() - EVENT_AGE_PAST_WINDOW_MS),
      () => {
        throw new Error("a held lock is never redispatched")
      },
    )
    expect(outcome).toMatchObject({
      status: "unavailable",
      diagnostic: expect.stringContaining("a writer still holds"),
    })
  })

  /**
   * @failure A receipt read the runner killed at its bound is held under the runner's kill text, which matches no cause, so health shows a held event with no cure named (hh 41249: km reads took 40 to 60 s).
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  // hh #41262 row 3 (@cto ed826353): the live km answered this exact mix on 2026-12-17 (applied with a day-precision
  // `at`, absent with `asOf`, a refusal, and a per-line refusal for an ask it could not parse); the fake replays it.
  const mixedEach = [
    BUN,
    "-e",
    'const asks=process.argv.at(-1).split("\\n").filter(l=>l.trim()!=="").map(l=>l.trim().split(/\\s+/)); const drop=process.env.DROP_LAST==="1"; const entries=asks.map(([key,since,through])=>key.endsWith("-applied")?{key,status:"applied",at:since.slice(0,10)+"T00:00:00.000Z",atPrecision:"day"}:key.endsWith("-absent")?{key,status:"absent",asOf:through}:key.endsWith("-unparseable")?{key,status:"refused",reason:"km-receipt-batch-read-failed: needs --since and --through times"}:{key,status:"refused",reason:"coverage UNKNOWN; do not replay"}); console.log(JSON.stringify({entries:drop?entries.slice(0,-1):entries}))',
    "<asks>",
  ]
  const asksFor = (root: string, keys: readonly string[], env: NodeJS.ProcessEnv = GIT_ENV) => {
    const window = issueEventReceiptWindow(new Date(Date.now() - EVENT_AGE_PAST_WINDOW_MS))
    return keys.map((opId) => ({ input: { opId, projectRoot: root, cwd: root, env }, window }))
  }

  /**
   * @failure One batched read answers several events and Yrd files an answer under the wrong event, or reads a refusal as absent and re-applies a write that may have happened.
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("classifies a mixed receipt-each batch per entry: applied, absent, refused and unparseable", async () => {
    const root = project({ "issues.yml": declare({ "receipt-each": mixedEach }) })
    const keys = ["ev-applied", "ev-absent", "ev-refused", "ev-unparseable"]
    const asks = asksFor(root, keys)
    const read = await readIssueEventReceipts(asks, undefined, 10_000)
    expect(read.failure).toBeUndefined()
    expect(read.unsupported).toBeUndefined()
    const got = (key: string) => read.receipts.get(issueEventReceiptAskKey(key, asks[0]!.window))
    expect(got("ev-applied")).toMatchObject({ status: "applied" })
    expect(got("ev-absent")).toMatchObject({ status: "absent" })
    expect(got("ev-refused")).toMatchObject({
      status: "held",
      reason: expect.stringContaining("ev-refused: provider refused"),
    })
    expect(got("ev-unparseable")).toMatchObject({
      status: "held",
      reason: expect.stringContaining("ev-unparseable: provider refused"),
    })
  })

  /**
   * @failure A batch answer short by one entry leaves the missing event read as absent, so recovery re-applies a write that may have happened.
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("fails the whole receipt-each batch when an ask has no entry, answering none of it", async () => {
    const root = project({ "issues.yml": declare({ "receipt-each": mixedEach }) })
    const asks = asksFor(root, ["ev-applied", "ev-absent"], { ...GIT_ENV, DROP_LAST: "1" })
    const read = await readIssueEventReceipts(asks, undefined, 10_000)
    expect(read.failure).toContain("one receipt object per line of <asks>")
    expect(read.receipts.size).toBe(0)
  })

  it("names a receipt read that timed out as its own held cause, asked again next pass", async () => {
    const key = `yrd-merged-${"f".repeat(40)}`
    const root = project({ "issues.yml": declare({ receipt: ["sh", "-c", "sleep 20", "receipt", "<key>"] }) })
    const window = issueEventReceiptWindow(new Date(Date.now() - EVENT_AGE_PAST_WINDOW_MS))
    const got = await readIssueEventReceipt(
      { opId: key, projectRoot: root, cwd: root, env: GIT_ENV },
      window,
      undefined,
      300,
    )
    expect(got).toMatchObject({
      status: "held",
      reason: expect.stringContaining("receipt read timed out after 0.3 s (km slow)"),
    })
    const held = heldIssueEvents([
      { recovery: true, status: "unavailable", providerId: key, diagnostic: (got as { reason: string }).reason },
    ])
    expect(held.causes).toEqual([
      {
        cause: "receipt read timed out after 60 s (km slow)",
        count: 1,
        cure: expect.stringContaining("the next pass asks again"),
      },
    ])
  })

  /**
   * @failure An event retained before the project declared `receipt` can never be confirmed, so every such event stays held forever (hh 41164: 182 on hh-dev).
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it("reads the receipt from the current target when the event's own declaration predates the verb", async () => {
    const key = `yrd-submitted-${"f".repeat(40)}`
    const calls = join(scratch(), "calls")
    const root = project({ "issues.yml": declare(ALL_READS) })
    const before = git(root, "rev-parse", "HEAD")
    writeFileSync(join(root, "issues.yml"), declare({ ...ALL_READS, receipt: windowed(calls, "applied") }))
    git(root, "commit", "--quiet", "-am", "declare receipt")
    const target = git(root, "rev-parse", "HEAD")
    const window = issueEventReceiptWindow(new Date("2026-12-04T16:05:04Z"))
    const ask = (commit: string) =>
      readIssueEventReceipt(
        { opId: key, projectRoot: root, cwd: root, env: GIT_ENV, declaration: { repository: root, commit, target } },
        window,
      )
    expect(await ask(before)).toEqual({ status: "applied", declaredAt: target })
    // hh 41249: a held or ended answer names the declaration that gave it too.
    for (const [answer, status] of [
      ["refused", "held"],
      ["ended", "ended"],
    ] as const) {
      writeFileSync(join(root, "issues.yml"), declare({ ...ALL_READS, receipt: windowed(calls, answer) }))
      git(root, "commit", "--quiet", "-am", `receipt answers ${answer}`)
      const tip = git(root, "rev-parse", "HEAD")
      const got = await readIssueEventReceipt(
        {
          opId: key,
          projectRoot: root,
          cwd: root,
          env: GIT_ENV,
          declaration: { repository: root, commit: before, target: tip },
        },
        window,
      )
      expect(got).toMatchObject({ status, declaredAt: tip })
    }
    // An event whose own declaration has the verb is answered there, and names no other commit.
    expect(await ask(target)).toEqual({ status: "applied" })
  })

  /**
   * @failure An unavailable or mismatched receipt can be treated as proof that replay is safe.
   * @level l2
   * @consumer Yrd startup issue-event recovery
   */
  it.each([
    ["applied", { status: "applied", at: "2026-12-04T16:05:05Z" }, "applied"],
    ["absent", { status: "absent", asOf: "2026-12-04T16:08:04Z" }, "absent"],
    ["wrong key", { status: "absent", key: "other", asOf: "2026-12-04T16:08:04Z" }, "held"],
    ["absence short of the window", { status: "absent", asOf: "2026-12-04T16:08:03Z" }, "held"],
    ["missing timestamp", { status: "absent" }, "held"],
    ["conflict", { status: "refused", reason: "conflicting answers" }, "held"],
    ["busy", { status: "refused", reason: "provider busy" }, "held"],
  ] as const)("checks the original operation's receipt when the provider answers %s", async (_name, reply, status) => {
    const key = `yrd-submitted-${"a".repeat(40)}`
    const root = project({
      "issues.yml": declare({ receipt: provider("reply", JSON.stringify({ key, ...reply }), "<key>") }),
    })
    const window = issueEventReceiptWindow(new Date("2026-12-04T16:05:04Z"))
    const receipt = await readIssueEventReceipt({ opId: key, projectRoot: root, cwd: root, env: GIT_ENV }, window)
    expect(receipt.status).toBe(status)
    if (receipt.status === "held") {
      expect(receipt.reason).toContain(key)
      if ("reason" in reply) expect(receipt.reason).toContain(reply.reason)
    }
  })

  it("holds issue-event recovery when the optional receipt command is undeclared or its output is unreadable", async () => {
    const key = `yrd-merged-${"b".repeat(40)}`
    for (const [declaration, expected] of [
      [ALL_READS, "receipt is not declared"],
      [{ receipt: provider("text", "<key>") }, "stdout is not JSON"],
    ] as const) {
      const root = project({ "issues.yml": declare(declaration) })
      const receipt = await readIssueEventReceipt(
        { opId: key, projectRoot: root, cwd: root, env: GIT_ENV },
        issueEventReceiptWindow(new Date()),
      )
      expect(receipt).toMatchObject({ status: "held", reason: expect.stringContaining(expected) })
    }
  })

  // @failure Optional create values disappear or become provider options outside the declared pairs.
  // @level l2 @consumer #40255 Board Create through a KM source.
  it("inserts the declared create fields in declaration order before the literal title", async () => {
    const argv = provider("json", "--operation-id", "<id>", "-d", "<body>", "--", "<title>")
    const root = project({
      "issues.yml": declare({
        create: {
          argv,
          optional: {
            parent: ["--parent", "{parent}"],
            status: ["--status", "{status}"],
            assignee: ["--assignee", "{assignee}"],
          },
        },
      }),
    })
    const args = ["issues", "create", "--id", "write-1"]
    const ran = await yrd(
      root,
      ...args,
      "--status",
      "wip",
      "--assignee",
      "@dev/21",
      "--parent",
      "@i/42-project",
      "--",
      "--title",
      "--",
    )
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran).result).toEqual({
      argv: [
        "--operation-id",
        "write-1",
        "-d",
        "--",
        "--parent",
        "@i/42-project",
        "--status",
        "wip",
        "--assignee",
        "@dev/21",
        "--",
        "--title",
      ],
    })
    const omitted = await yrd(root, ...args, "--", "--title", "--")
    expect(omitted.exitCode, omitted.stderr).toBe(0)
    expect(envelopeOf(omitted).result).toEqual({ argv: ["--operation-id", "write-1", "-d", "--", "--", "--title"] })
  })

  it("refuses unsupported and invalid create fields before running a provider", async () => {
    const argv = provider("json", "<id>", "<body>", "--", "<title>")
    const legacy = project({ "issues.yml": declare({ create: argv }) })
    const args = ["issues", "create", "--id", "write-1"]
    const base = await yrd(legacy, ...args, "--", "title", "body")
    expect(base.exitCode, base.stderr).toBe(0)
    const unsupported = await yrd(legacy, ...args, "--status", "todo", "--", "title", "body")
    expect(unsupported.exitCode, unsupported.stderr).toBe(1)
    expect(unsupported.stderr).toContain("yrd-issues-verb-unsupported")
    expect(unsupported.stderr).toContain("--status")
    expect(unsupported.stderr).not.toContain("fake provider: applied")

    const optedIn = project({
      "issues.yml": declare({ create: { argv, optional: { parent: ["--parent", "{parent}"] } } }),
    })
    const invalid = await yrd(optedIn, ...args, "--parent=--outside", "--", "title", "body")
    expect(invalid.exitCode).toBe(2)
    expect(invalid.stderr).toContain("--parent")
    expect(invalid.stderr).not.toContain("fake provider: applied")

    const malformed = project({
      "issues.yml": declare({ create: { argv, optional: { parent: ["--repo", "{parent}"] } } }),
    })
    const badDeclaration = await yrd(malformed, ...args, "--", "title", "body")
    expect(badDeclaration.exitCode).toBe(1)
    expect(badDeclaration.stderr).toContain("yrd-issues-declaration-invalid")
    expect(badDeclaration.stderr).toContain("parent")
    expect(badDeclaration.stderr).not.toContain("fake provider: applied")
  })

  it("passes a declared create requester beside the title, leaves it out when absent, and refuses an undeclared one", async () => {
    const argv = provider("json", "--operation-id", "<id>", "-d", "<body>", "--", "<title>")
    const requester = '{"authority":"hightea:ws_a","subject":"mem_1"}'
    const root = project({
      "issues.yml": declare({ create: { argv, optional: { requester: ["--requested-by", "{requester}"] } } }),
    })
    const args = ["issues", "create", "--id", "write-1"]
    const ran = await yrd(root, ...args, "--requested-by", requester, "--", "t", "b")
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran).result).toEqual({
      argv: ["--operation-id", "write-1", "-d", "b", "--requested-by", requester, "--", "t"],
    })
    const omitted = await yrd(root, ...args, "--", "t", "b")
    expect(omitted.exitCode, omitted.stderr).toBe(0)
    expect(envelopeOf(omitted).result).toEqual({ argv: ["--operation-id", "write-1", "-d", "b", "--", "t"] })
    const legacy = project({ "issues.yml": declare({ create: argv }) })
    const unsupported = await yrd(legacy, ...args, "--requested-by", requester, "--", "t", "b")
    expect(unsupported.exitCode, unsupported.stderr).toBe(1)
    expect(unsupported.stderr).toContain("yrd-issues-verb-unsupported")
    expect(unsupported.stderr).toContain("--requested-by")
    expect(unsupported.stderr).not.toContain("fake provider: applied")
    const malformed = project({
      "issues.yml": declare({ create: { argv, optional: { requester: ["--requester", "{requester}"] } } }),
    })
    const badDeclaration = await yrd(malformed, ...args, "--", "t", "b")
    expect(badDeclaration.exitCode).toBe(1)
    expect(badDeclaration.stderr).toContain("yrd-issues-declaration-invalid")
    expect(badDeclaration.stderr).toContain("requester")
    expect(badDeclaration.stderr).not.toContain("fake provider: applied")
  })

  // @failure A page request is silently replaced by the flat list or dropped by the declaration.
  // @level l2 @consumer 35144 finite provider paging; existing flat list accepts no operands.
  it("runs one finite page through a declared read while preserving the flat list", async () => {
    const request = JSON.stringify({
      binding: "workspace-a/native",
      population: "all-beads",
      generation: "first",
      limit: 2,
    })
    const root = project({
      "issues.yml": declare({ ...ALL_READS, "list-page": provider("json", "<page>") }),
    })
    const page = await yrd(root, "issues", "list-page", request)
    expect(page.exitCode, page.stderr).toBe(0)
    expect(envelopeOf(page)).toMatchObject({ verb: "list-page", result: { argv: [request] } })
    const flat = await yrd(root, "issues", "list")
    expect(flat.exitCode, flat.stderr).toBe(0)
    expect(envelopeOf(flat)).toMatchObject({ verb: "list", result: { argv: [] } })
    const legacy = project({ "issues.yml": declare(ALL_READS) })
    const unsupported = await yrd(legacy, "issues", "list-page", request)
    expect(unsupported.exitCode).toBe(1)
    expect(unsupported.stderr).toContain("yrd-issues-verb-unsupported")
    const invalid = await yrd(root, "issues", "list-page", "[]")
    expect(invalid.exitCode).toBe(2)
    expect(invalid.stderr).toContain("<page>")
    const missingOperand = project({ "issues.yml": declare({ "list-page": provider("json") }) })
    const missing = await yrd(missingOperand, "issues", "list-page", request)
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain("lacks <page>")
  })

  // @failure A guarded assignment write drops the expectation or requester, or an unassign targets a different seat.
  // @level l2 @consumer Hightea records assign; existing write tests only carry the replay id.
  it.each(["assign", "unassign"] as const)(
    "forwards guarded %s only to a provider declaring both placeholders",
    async (verb) => {
      const root = project({
        "issues.yml": declare({
          [verb]: provider("json", "<key>", "<seat>", "<expected-owner>", "<requester>", "<id>"),
        }),
      })
      const requester = JSON.stringify({ authority: "hightea:workspace-a", subject: "member-a" })
      const args = ["issues", verb, "key", "@dev/4", "--id", "intent"]
      const expectedOwners = verb === "assign" ? ["null", JSON.stringify("@dev/3")] : [JSON.stringify("@dev/4")]
      for (const expectedOwner of expectedOwners) {
        const ran = await yrd(root, ...args, "--expected-owner", expectedOwner, "--requested-by", requester)
        expect(ran.exitCode, ran.stderr).toBe(0)
        expect(envelopeOf(ran).result).toEqual({ argv: ["key", "@dev/4", expectedOwner, requester, "intent"] })
      }
      const missing = await yrd(root, ...args)
      expect(missing.exitCode).toBe(2)
      expect(missing.stderr).toContain("<expected-owner>")
      const malformed = await yrd(root, ...args, "--expected-owner", "false", "--requested-by", requester)
      expect(malformed.exitCode).toBe(2)
      expect(malformed.stderr).toContain("--expected-owner")
      if (verb === "unassign") {
        const differentSeat = await yrd(
          root,
          ...args,
          "--expected-owner",
          JSON.stringify("@dev/3"),
          "--requested-by",
          requester,
        )
        expect(differentSeat.exitCode).toBe(2)
        expect(differentSeat.stderr).toContain("must name the seat being unassigned")
      }
      const legacy = project({ "issues.yml": declare({ [verb]: provider("json", "<key>", "<seat>", "<id>") }) })
      const unused = await yrd(legacy, ...args, "--expected-owner", expectedOwners[0]!)
      expect(unused.exitCode).toBe(1)
      expect(unused.stderr).toContain("yrd-issues-verb-unsupported")
      const unguarded = await yrd(legacy, ...args)
      expect(unguarded.exitCode, unguarded.stderr).toBe(0)
      expect(envelopeOf(unguarded).result).toEqual({ argv: ["key", "@dev/4", "intent"] })
    },
  )

  // @failure A board move drops the state its caller saw or who asked, so it overwrites a newer move unaudited; or a
  //          move sets a state the project keeps out of moves (done, dropped), which needs evidence on its own page.
  // @level l2 @consumer Hightea's Issues board drop (hh #43347, @cto 435ad658); the assign test above never runs state.
  it("forwards a guarded state move and refuses a state its declaration keeps out of moves", async () => {
    const guarded = provider("json", "<key>", "<state>", "<expected-state>", "<requester>", "<id>")
    const root = project({ "issues.yml": declare({ state: { argv: guarded, states: ["todo", "wip", "blocked"] } }) })
    const requester = JSON.stringify({ authority: "hightea:workspace-a", subject: "member-a" })
    const move = (state: string, ...extra: string[]) =>
      yrd(root, "issues", "state", "key", state, "--id", "intent", ...extra)
    const ran = await move("wip", "--expected-state", JSON.stringify("todo"), "--requested-by", requester)
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran).result, "the plain state, as the provider's flag takes it").toEqual({
      argv: ["key", "wip", "todo", requester, "intent"],
    })
    const closing = await move("done", "--expected-state", JSON.stringify("wip"), "--requested-by", requester)
    expect(closing.exitCode).toBe(1)
    expect(closing.stderr).toContain('does not let a move set state "done"; it declares todo, wip, blocked')
    const missing = await move("wip")
    expect(missing.exitCode).toBe(2)
    expect(missing.stderr).toContain("<expected-state>")
    const malformed = await move("wip", "--expected-state", "null", "--requested-by", requester)
    expect(malformed.exitCode).toBe(2)
    expect(malformed.stderr).toContain("--expected-state requires a JSON string")
    const wrongVerb = await yrd(
      root,
      "issues",
      "assign",
      "key",
      "@dev/4",
      "--id",
      "intent",
      "--expected-state",
      '"todo"',
    )
    expect(wrongVerb.exitCode).not.toBe(0)

    // A declaration of argv alone takes any state and no guard, as before; asked for a guard it can't carry, it says so.
    const legacy = project({ "issues.yml": declare({ state: provider("json", "<key>", "<state>", "<id>") }) })
    const unguarded = await yrd(legacy, "issues", "state", "key", "done", "--id", "intent")
    expect(unguarded.exitCode, unguarded.stderr).toBe(0)
    expect(envelopeOf(unguarded).result).toEqual({ argv: ["key", "done", "intent"] })
    const unused = await yrd(legacy, "issues", "state", "key", "wip", "--id", "intent", "--expected-state", '"todo"')
    expect(unused.exitCode).toBe(1)
    expect(unused.stderr).toContain("yrd-issues-verb-unsupported")

    const badStates = project({ "issues.yml": declare({ state: { argv: guarded, states: [] } }) })
    const refused = await yrd(badStates, "issues", "state", "key", "wip", "--id", "intent")
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stderr).toContain("state.states must be a non-empty list of distinct state names")
  })

  // CTO 6ef56c77: the provider owns key grammar; both input and returned identities stay opaque here.
  it("resolve preserves the raw operand and opaque provider keys without a replay id", async () => {
    const raw = " -one.md, two / 三\nnext "
    const root = project({ "issues.yml": declare({ resolve: provider("resolve", "<raw>", "key, with space", "四") }) })
    const ran = await yrd(root, "issues", "resolve", "--", raw)
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran)).toEqual({
      declaration: { repository: root, commit: git(root, "rev-parse", "main"), path: "issues.yml" },
      verb: "resolve",
      result: { keys: [raw, "key, with space", "四"] },
    })
    expect((await yrd(root, "issues", "resolve", "--id", "event", "raw")).exitCode).toBe(2)
  })

  it("resolve fails loudly on non-JSON, malformed, empty or duplicate provider keys", async () => {
    const root = project({ "issues.yml": declare({ resolve: provider("reply", "<raw>") }) })
    for (const result of [
      null,
      [],
      {},
      { keys: "one" },
      { keys: [] },
      { keys: [""] },
      { keys: [1] },
      { keys: ["one", "one"] },
    ]) {
      const ran = await yrd(root, "issues", "resolve", JSON.stringify(result))
      expect(ran.exitCode, JSON.stringify({ result, ran })).toBe(1)
      expect(ran.stdout).toBe("")
      expect(ran.stderr).toContain("yrd-issues-provider-invalid-result: resolve")
    }
    const nonJson = await yrd(root, "issues", "resolve", "not JSON")
    expect(nonJson.exitCode).toBe(1)
    expect(nonJson.stdout).toBe("")
    expect(nonJson.stderr).toContain("yrd-issues-provider-not-json: resolve")
  })

  it("view prints one envelope naming the root and main's commit (rules: discovery, envelope)", async () => {
    const root = project({ "issues.yml": declare(ALL_READS) })
    const ran = await yrd(root, "issues", "view", "29644")
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(ran.stdout.endsWith("\n")).toBe(true)
    expect(ran.stdout.trimEnd().split("\n")).toHaveLength(1)
    expect(envelopeOf(ran)).toEqual({
      declaration: { repository: root, commit: git(root, "rev-parse", "main"), path: "issues.yml" },
      verb: "view",
      result: { argv: ["29644"] },
    })
    // The provider's stderr passes through; stdout carries only the envelope.
    expect(ran.stderr).toContain("fake provider: applied")
  })

  it("a view asks its own question only: one provider process, and no page-serve for columns nobody reads", async () => {
    const directory = scratch()
    const viewCalls = join(directory, "view.calls")
    const serveCalls = join(directory, "serve.calls")
    const root = project({
      "issues.yml": declare({
        view: provider("count", viewCalls, '{"id":"k","status":"todo","owner":""}'),
        "list-page-serve": provider("count", serveCalls, "{}"),
      }),
    })
    const ran = await yrd(root, "issues", "view", "k")
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(readFileSync(viewCalls, "utf8").trim().split("\n"), "the view's own question runs once").toHaveLength(1)
    expect(existsSync(serveCalls), "no page-serve starts beside a view").toBe(false)
  })

  it("reads the committed declaration, never the working tree (rule: commit read, no working-tree read)", async () => {
    const root = project({ "issues.yml": declare(ALL_READS) })
    writeFileSync(join(root, "issues.yml"), declare({ view: provider("text", "<key>") }))
    const ran = await yrd(root, "issues", "view", "k")
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran).result).toEqual({ argv: ["k"] })
  })

  it("pins a main ancestor declaration and refuses a non-ancestor without starting its provider", async () => {
    const root = project({ "issues.yml": declare({ view: provider("json", "old", "<key>") }) })
    const pin = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--quiet", "-b", "unmerged")
    writeFileSync(join(root, "issues.yml"), declare({ view: provider("json", "unmerged", "<key>") }))
    git(root, "add", "issues.yml")
    git(root, "commit", "--quiet", "-m", "unmerged declaration")
    const unmerged = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--quiet", "main")
    writeFileSync(join(root, "issues.yml"), declare({ view: provider("json", "new", "<key>") }))
    git(root, "add", "issues.yml")
    git(root, "commit", "--quiet", "-m", "advance main declaration")
    const pinned = await runIssuesVerb({
      verb: "view",
      args: ["key"],
      cwd: root,
      declarationCommit: pin,
      stderr: () => {},
    })
    expect(pinned).toMatchObject({
      ok: true,
      envelope: { declaration: { commit: pin }, result: { argv: ["old", "key"] } },
    })
    let providerOutput = ""
    const refused = await runIssuesVerb({
      verb: "view",
      args: ["key"],
      cwd: root,
      declarationCommit: unmerged,
      stderr: (text) => {
        providerOutput += text
      },
    })
    expect(refused).toMatchObject({ ok: false, code: "yrd-issues-no-main" })
    expect(providerOutput).toBe("")
  })

  it.each([
    ["an absolute path", (path: string) => path],
    ["a file:// URL", (path: string) => pathToFileURL(path).href],
  ])("reads a local origin named by %s, and names it (rule: origin-local resolution)", async (_label, spell) => {
    const base = scratch()
    const seed = project(
      { "issues.yml": declare({ view: provider("json", "from-origin", "<key>") }) },
      join(base, "seed"),
    )
    const bare = join(base, "origin.git")
    git(base, "clone", "--quiet", "--bare", seed, bare)
    const root = project(
      { "issues.yml": declare({ view: provider("json", "from-root", "<key>") }) },
      join(base, "root"),
    )
    git(root, "remote", "add", "origin", spell(bare))
    const ran = await yrd(root, "issues", "view", "k")
    expect(ran.exitCode, ran.stderr).toBe(0)
    const envelope = envelopeOf(ran)
    expect(envelope.declaration).toEqual({
      repository: bare,
      commit: git(bare, "rev-parse", "main"),
      path: "issues.yml",
    })
    expect(envelope.result).toEqual({ argv: ["from-origin", "k"] })
  })

  it("reads issues progress when the local origin path contains /@<seat>/ (#43501)", async () => {
    const base = scratch()
    const seed = project({ "issues.yml": declare({ "list-page": provider("json", "<page>") }) }, join(base, "seed"))
    const bareDir = join(base, "@dev", "stage-issues")
    mkdirSync(bareDir, { recursive: true })
    const bare = join(bareDir, "code-origin.git")
    git(base, "clone", "--quiet", "--bare", seed, bare)
    const root = join(base, "work")
    git(base, "clone", "--quiet", bare, root)
    const ran = await yrd(root, "issues", "list-page", JSON.stringify({ limit: 1, progress: true }))
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran)).toMatchObject({
      declaration: { repository: bare, path: "issues.yml" },
      verb: "list-page",
    })
  })

  it("reads the declaration from origin/main when the checkout has no local main (rule: #38562)", async () => {
    const root = project({ "issues.yml": declare({ view: provider("json", "component", "<key>") }) })
    const tip = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--quiet", "--detach", tip)
    git(root, "branch", "--quiet", "-D", "main")
    git(root, "update-ref", "refs/remotes/origin/main", tip)
    const read = await runIssuesVerb({ verb: "view", args: ["key"], cwd: root, stderr: () => {} })
    expect(read).toMatchObject({
      ok: true,
      envelope: { declaration: { commit: tip }, result: { argv: ["component", "key"] } },
    })
  })

  it("refuses by name, naming every ref it tried, when neither main nor origin/main resolves (#38562)", async () => {
    const root = project({ "issues.yml": declare({ view: provider("json", "none", "<key>") }) })
    const tip = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--quiet", "--detach", tip)
    git(root, "branch", "--quiet", "-D", "main")
    const refused = await runIssuesVerb({ verb: "view", args: ["key"], cwd: root, stderr: () => {} })
    expect(refused).toMatchObject({
      ok: false,
      code: "yrd-issues-no-main",
      message: expect.stringContaining("main, origin/main"),
    })
  })

  it.each(["git@github.com:beorn/hh.git", "https://github.com/beorn/hh.git", "ssh://git@host/x.git"])(
    "reads the root when origin %s is remote by positive match (rule: remote classification)",
    async (url) => {
      const root = project({ "issues.yml": declare(ALL_READS) })
      git(root, "remote", "add", "origin", url)
      const ran = await yrd(root, "issues", "view", "k")
      expect(ran.exitCode, ran.stderr).toBe(0)
      expect(envelopeOf(ran).declaration.repository).toBe(root)
    },
  )

  it.each(["../hh.git", "./state.git"])(
    "refuses origin %s by name, never resolving it as git would (rule: unsupported origin spelling)",
    async (url) => {
      const root = project({ "issues.yml": declare(ALL_READS) })
      git(root, "remote", "add", "origin", url)
      const ran = await yrd(root, "issues", "view", "k")
      expect(ran.exitCode).toBe(1)
      expect(ran.stdout).toBe("")
      expect(ran.stderr).toContain(`yrd-issues-origin-unsupported: ${root}: origin ${JSON.stringify(url)}`)
    },
  )

  it.each([
    ["exists but is not a repository", (base: string) => mkdtempSync(join(base, "plain-"))],
    ["does not exist", (base: string) => join(base, "missing.git")],
  ])("refuses a local origin path that %s (rule: local origin must be a repository)", async (_label, origin) => {
    const base = scratch()
    const root = project({ "issues.yml": declare(ALL_READS) }, join(base, "root"))
    const path = origin(base)
    git(root, "remote", "add", "origin", path)
    const ran = await yrd(root, "issues", "view", "k")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(
      `yrd-issues-origin-not-a-repository: ${root}: origin ${JSON.stringify(path)} names a local path`,
    )
  })

  it("refuses an unknown top-level key by name, listing the verbs (rule: keys are verbs)", async () => {
    const root = project({ "issues.yml": declare({ ...ALL_READS, veiw: provider("json") }) })
    const ran = await yrd(root, "issues", "view", "k")
    expect(ran.exitCode).toBe(1)
    expect(ran.stdout).toBe("")
    expect(ran.stderr).toContain("yrd-issues-declaration-invalid")
    expect(ran.stderr).toContain('"veiw"')
    expect(ran.stderr).toContain("view, list, create, comment, close, reopen, assign, unassign")
  })

  it("refuses a write verb without <id>, even when another verb is called (rule: writes carry <id>)", async () => {
    const root = project({ "issues.yml": declare({ ...ALL_READS, comment: provider("json", "<key>", "<text>") }) })
    const ran = await yrd(root, "issues", "view", "k")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain("write verb comment lacks <id>; add <id> where the provider takes its replay key")
  })

  it("refuses a placeholder the verb does not take, and one embedded in an element (rule: whole-element placeholders)", async () => {
    const wrong = project({ "issues.yml": declare({ view: provider("json", "<key>", "<seat>") }) })
    const wrongRan = await yrd(wrong, "issues", "view", "k")
    expect(wrongRan.exitCode).toBe(1)
    expect(wrongRan.stderr).toContain("view carries placeholder <seat>, which view does not take")
    const embedded = project({ "issues.yml": declare({ reopen: provider("json", "<key>", "--id=<id>") }) })
    const embeddedRan = await yrd(embedded, "issues", "view", "k")
    expect(embeddedRan.exitCode).toBe(1)
    expect(embeddedRan.stderr).toContain('reopen element "--id=<id>" embeds <id>')
  })

  // #37445 (@cto 37a8972c): a provider that does not declare `state` refuses it by this same named rule, so a
  // board move km cannot serve is never a silent no-op. (`state` ships a replay key, hence --id.)
  it.each([
    ["list", []],
    ["resolve", ["raw"]],
    ["state", ["k", "open", "--id", "intent"]],
  ] as const)("fails loudly for undeclared %s (rule: absent verb is unsupported)", async (verb, argv) => {
    const root = project({ "issues.yml": declare({ view: provider("json", "<key>") }) })
    const ran = await yrd(root, "issues", verb, ...argv)
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(
      `${verb} is not declared in ${root}@${git(root, "rev-parse", "main")}:issues.yml (unsupported)`,
    )
  })

  it("names <repository>@<commit>:issues.yml when the file is absent (rule: missing declaration)", async () => {
    const root = project({ "README.md": "no declaration\n" })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(`yrd-issues-declaration-missing: ${root}@${git(root, "rev-parse", "main")}:issues.yml`)
  })

  it("refuses outside a repository naming the cwd, and honours --project-root from there (rule: discovery)", async () => {
    const outside = outsideRepositoryRoot("yrd-issues-outside-")
    outsideRoots.push(outside)
    const refused = await yrd(outside, "issues", "list")
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr).toContain(`yrd-issues-not-a-repository: ${outside}`)
    const root = project({ "issues.yml": declare(ALL_READS) })
    const ran = await yrd(outside, "issues", "list", "--project-root", root)
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran).declaration.repository).toBe(root)
  })

  it("names the command when the provider is not installed (rule: ENOENT)", async () => {
    const root = project({ "issues.yml": declare({ list: ["yrd-issues-no-such-provider", "list"] }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain("yrd-issues-provider-missing: list yrd-issues-no-such-provider list")
  })

  it("fails naming verb, command and exit code when stdout is not JSON (rule: stdout is JSON)", async () => {
    const root = project({ "issues.yml": declare({ list: provider("text") }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stdout).toBe("")
    expect(ran.stderr).toContain(`yrd-issues-provider-not-json: list ${BUN} ${PROVIDER} text: exit 0`)
    // #40120: the refusal keeps what the provider printed, so the bytes that broke the contract are never lost.
    expect(ran.stderr).toContain(`exit 0 but stdout is not JSON (17 bytes: "this is not json\\n")`)
  })

  it("streams list-page traversal past the 16 MiB stdout capture cap without truncating or warning", async () => {
    const root = project({
      "issues.yml": declare({ "list-page": provider("big-stream", "18", "1000000", "<page>") }),
    })
    const request = JSON.stringify({
      binding: "src_km",
      population: "all-issues",
      generation: "gen-big",
      limit: 1000,
      traverse: true,
    })
    const ran = await yrd(root, "issues", "list-page", request)
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(Buffer.byteLength(ran.stdout)).toBeGreaterThan(16 * 1024 * 1024)
    const lines = ran.stdout.trim().split("\n")
    expect(lines).toHaveLength(18)
    const first = JSON.parse(lines[0]!) as { result: { rows: { id: string }[] } }
    const last = JSON.parse(lines[17]!) as { result: { complete: boolean } }
    expect(first.result.rows[0]?.id).toBe("row-1")
    expect(last.result.complete).toBe(true)
    expect(ran.stderr).not.toContain("middle of the stream was dropped")
    expect(ran.stderr).not.toContain("overflowed its capture")
  }, 30_000)

  it("reports a buffered stdout capture overflow as provider-failed, never provider-not-json", async () => {
    const root = project({
      "issues.yml": declare({ view: provider("big-json", String(17 * 1024 * 1024)) }),
    })
    const ran = await yrd(root, "issues", "view", "key-1")
    expect(ran.exitCode).toBe(1)
    expect(ran.stdout).toBe("")
    expect(ran.stderr).toContain("yrd-issues-provider-failed")
    expect(ran.stderr).toContain("overflowed its 16777216-byte capture")
    expect(ran.stderr).not.toContain("yrd-issues-provider-not-json")
  }, 30_000)

  it("quotes both ends of a long not-JSON stdout, bounded, so a stray line before or after the JSON shows (#40120)", () => {
    const stdout = `notice before the document\n${JSON.stringify({ applied: [{ ref: "x".repeat(400) }] })}\nnotice after\n`
    const evidence = notJsonEvidence(stdout)
    expect(evidence).toContain(`${Buffer.byteLength(stdout)} bytes, starting "notice before the document\\n`)
    expect(evidence).toContain(`ending "`)
    expect(evidence).toContain(`notice after\\n"`)
    expect(evidence.length).toBeLessThan(400)
    expect(notJsonEvidence("  \n")).toBe("3 bytes, whitespace only")
  })

  it("names an EMPTY stdout as empty, with its byte count (#40120)", async () => {
    const root = project({ "issues.yml": declare({ list: provider("empty") }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(
      `yrd-issues-provider-not-json: list ${BUN} ${PROVIDER} empty: exit 0 but stdout is not JSON (0 bytes, empty)`,
    )
  })

  it("fails naming verb, command and exit code when the provider exits non-zero (rule: provider failure)", async () => {
    const root = project({ "issues.yml": declare({ list: provider("exit3") }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain("fake provider refused")
    expect(ran.stderr).toContain(
      `yrd-issues-provider-failed: list ${BUN} ${PROVIDER} exit3: provider ended with exit 3: fake provider refused`,
    )
  })

  it("keeps a provider's named cause in the failure, not just in raw stderr (rule: provider failure names why)", async () => {
    const root = project({
      "issues.yml": declare({
        list: provider("raised", "cursor 42 is ahead of this journal's head 7; do a full read"),
      }),
    })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(
      "provider ended with exit 1: TypeError: cursor 42 is ahead of this journal's head 7; do a full read",
    )
    // The code frame is the provider's first line; the machine-readable failure must carry its named refusal instead.
    expect(ran.stderr).not.toContain("provider ended with exit 1: 427 |")
  })

  it("names a refusal that follows km's lookup counters, never the counters (#38952)", async () => {
    const refusal =
      'State operation id "ev1" already belongs to another request (different fingerprint: recorded a, requested b)'
    const root = project({ "issues.yml": declare({ list: provider("rail-telemetry", refusal) }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(`provider ended with exit 1: ${refusal}`)
    expect(ran.stderr).not.toContain("provider ended with exit 1: lookup-substeps")
  })

  it("names a contradicted caller identity with the shared stale code when the provider prints only its sentence (#39358)", async () => {
    // km's Tent resolver refuses a dead child token in prose - "identity token contradicted (instance-is-live)" - and
    // the sentence sits in the middle of a refusal longer than the 300-character bound. Callers key on the shared
    // code, so the diagnostic must carry it even though the provider never printed it.
    const refusal =
      'error: /hh/pm: state-mutation-direct-unavailable operation=close targets="01M8KPDH0XQ04SJF9DG8NMQ0KK" ' +
      "route=implicit-host:server: the containing project requires its state server; km: REFUSED — preauthored managed " +
      "bead and Tent state refuses a contradicted caller identity; caller=(contradicted) (identity token contradicted " +
      "(instance-is-live): yrd launch c5d5202445e031b8028a84004a0cac1797f91f31b3936dacc90a60750c58f9c8 generation 0 " +
      "is not the live instance; service launch proof: service-no-instance: no session or run of yrd is " +
      "c5d5202445e031b8028a84004a0cac1797f91f31b3936dacc90a60750c58f9c8@0); rule=AGENTS.md § Tooling categories " +
      "(#gate:cat1-cwd-preflight); retry the operation while the service or timer run is active so its identity token " +
      "names the live instance; no changes made; working tree untouched"
    const root = project({ "issues.yml": declare({ list: provider("rail-telemetry", refusal) }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(
      "provider ended with exit 1: HOST_IDENTITY_STALE: error: /hh/pm: state-mutation-direct-unavailable",
    )
    // The middle of the refusal is what the bound cuts; the code the caller classifies on is kept.
    expect(ran.stderr).toContain("…")
  })

  it("reads a --json provider's refusal from skipped[].reason, past a 300-character text cut (#38952)", async () => {
    const reason =
      "Recorded state mutation ev1 already belongs to another request (different fingerprint: recorded a, requested b)"
    const root = project({ "issues.yml": declare({ list: provider("rail-telemetry-envelope", reason) }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(`provider ended with exit 1: ${reason}`)
    expect(ran.stderr).not.toContain("provider ended with exit 1: lookup-substeps")
  })

  it("reads km's refused envelope's refusal.reason past the operation id a text cut stops at (#38952)", async () => {
    const reason = 'State operation id "yrd1-0" already belongs to another request (different fingerprint: a, b)'
    const root = project({ "issues.yml": declare({ list: provider("rail-refusal-envelope", reason) }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(`provider ended with exit 1: ${reason}`)
    expect(ran.stderr).not.toContain("provider ended with exit 1: lookup-substeps")
  })

  it("keeps the deciding tail of a provider refusal longer than 300 characters (#39306)", async () => {
    const head = "identity token contradicted for caller dev-7@main.hh.invalid"
    const tail = "service child launch proof: nonce-check: replay window closed"
    const root = project({ "issues.yml": declare({ list: provider("raised", `${head} ${"x".repeat(400)} ${tail}`) }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    const marker = "provider ended with exit 1: "
    const line = ran.stderr.split("\n").find((row) => row.includes(marker)) ?? ""
    const diagnostic = line.slice(line.indexOf(marker) + marker.length)
    expect(diagnostic).toContain(tail)
    expect(diagnostic).toContain(head)
    // Bounded AND both-ended: the middle is what the one line gives up, the tail is not.
    expect(diagnostic.length).toBeLessThan(320)
    expect(diagnostic).not.toContain("x".repeat(200))
  })

  it("reads km's refused envelope from stderr, after the counters, past the 300-character cut (#38952)", async () => {
    const reason = 'State operation id "yrd1-0" already belongs to another request (different fingerprint: a, b)'
    const root = project({ "issues.yml": declare({ list: provider("rail-refusal-envelope-stderr", reason) }) })
    const ran = await yrd(root, "issues", "list")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(`provider ended with exit 1: ${reason}`)
    expect(ran.stderr).not.toContain('provider ended with exit 1: {"kmOutcome"')
  })

  it("refuses a close reason outside completed|not-planned with exit 2 (rule: bad arguments)", async () => {
    const root = project({ "issues.yml": declare({ close: provider("json", "<key>", "<reason>", "<id>") }) })
    const ran = await yrd(root, "issues", "close", "k", "drop", "--id", "ev1")
    expect(ran.exitCode).toBe(2)
    expect(ran.stderr).toContain("reason must be completed or not-planned")
  })

  // #31194, @cto 721b42d7: Yrd's merged item event. The provider resolves <raw>; `closed` stays the close path's.
  it("passes event's four operands and <id> whole, and refuses a kind outside submitted|merged|failed|withdrawn|maintenance (rule: event kinds)", async () => {
    const root = project({
      "issues.yml": declare({ event: provider("json", "<raw>", "<kind>", "<source>", "<text>", "<id>") }),
    })
    const source = "github.com/beorn/hh-dev@0123456789abcdef0123456789abcdef01234567"
    const ran = await yrd(root, "issues", "event", "--id", "yrd-merged-0123", "--", "-31194", "merged", source, "a b")
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran).result).toEqual({ argv: ["-31194", "merged", source, "a b", "yrd-merged-0123"] })
    for (const kind of ["closed", "opened", ""]) {
      const refused = await yrd(root, "issues", "event", "--id", "i", "raw", kind, source, "text")
      expect(refused.exitCode, kind).toBe(2)
      expect(refused.stderr).toContain("kind must be submitted, merged, failed, withdrawn, maintenance")
    }
    // hh #38766 (@cto e0638180): `submitted` is the timeline's other end of a change and is accepted as its own kind.
    const submitted = await yrd(
      root,
      "issues",
      "event",
      "--id",
      "yrd-submitted-0123",
      "--",
      "-38766",
      "submitted",
      source,
      "task/38766 submitted",
    )
    expect(submitted.exitCode, submitted.stderr).toBe(0)
    expect(envelopeOf(submitted).result).toEqual({
      argv: ["-38766", "submitted", source, "task/38766 submitted", "yrd-submitted-0123"],
    })
    expect((await yrd(root, "issues", "event", "raw", "merged", source, "text")).stderr).toContain(
      "--id <id> is required",
    )
  })

  it("passes submitter provenance only to event declarations that request it", async () => {
    const operands = ["<raw>", "<kind>", "<source>", "<text>", "<id>"]
    const optedIn = project({ "issues.yml": declare({ event: provider("json", ...operands, "<submitter>") }) })
    const historyOnly = project({ "issues.yml": declare({ event: provider("json", ...operands) }) })
    const provenance = JSON.stringify({ name: "@josé/team", source: "explicit", launchIdentity: "@runner" })
    const event = ["opaque issue", "submitted", "repository@head", "change submitted"]
    const submitted = ["issues", "event", ...event, "--id", "submission", "--submitter", provenance]
    const claimed = await yrd(optedIn, ...submitted)
    expect(claimed.exitCode, claimed.stderr).toBe(0)
    expect(envelopeOf(claimed).result).toEqual({ argv: [...event, "submission", provenance] })
    const legacy = await yrd(historyOnly, ...submitted)
    expect(legacy.exitCode, legacy.stderr).toBe(0)
    expect(envelopeOf(legacy).result).toEqual({ argv: [...event, "submission"] })
    const merged = await yrd(
      optedIn,
      "issues",
      "event",
      "opaque issue",
      "merged",
      "repository@merge",
      "merged",
      "--id",
      "merge",
    )
    expect(merged.exitCode, merged.stderr).toBe(0)
    expect(envelopeOf(merged).result).toEqual({
      argv: ["opaque issue", "merged", "repository@merge", "merged", "merge", "null"],
    })
    const invalid = await yrd(optedIn, "issues", "event", ...event, "--id", "invalid", "--submitter", "not JSON")
    expect(invalid.exitCode).toBe(2)
    expect(invalid.stderr).toContain("--submitter requires submitter provenance as JSON")
  })

  // hh #38766 (@cto 15f0394a): a launch may be detached, so the child that saw the failure is the only one left to say so.
  it("writes the caller's fallback event when the declared write cannot land, and nothing extra when it lands", async () => {
    const calls = join(scratch(), "event-calls.txt")
    const script =
      'k=$1; printf "%s\\t%s\\n" "$1" "$2" >> "$3"; ' +
      'if [ "$k" = merged ]; then echo "km lane held" >&2; exit 3; fi; printf \'{"applied":true}\\n\''
    const root = project({
      "issues.yml": declare({ event: ["sh", "-c", script, "sh", "<kind>", "<id>", calls] }),
    })
    const source = "github.com/beorn/hh-dev@0123456789abcdef0123456789abcdef01234567"
    const held = await yrd(
      root,
      "issues",
      "event",
      "--id",
      "yrd-merged-abc",
      "raw",
      "merged",
      source,
      "task/x merged",
      "--on-failure-kind",
      "failed",
      "--on-failure-text",
      "task/x merged event did not land",
    )
    expect(held.exitCode, held.stderr).toBe(1)
    expect(held.stderr).toContain("wrote the failed fallback event")
    // The replay key is the failed write's own, so a retry of the launch never doubles the mark.
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "merged\tyrd-merged-abc",
      "failed\tyrd-merged-abc-failed",
    ])

    // A write that lands leaves exactly one row: the fallback is a failure's record, never a second copy.
    const landed = await yrd(
      root,
      "issues",
      "event",
      "--id",
      "yrd-submitted-abc",
      "raw",
      "submitted",
      source,
      "task/x submitted",
      "--on-failure-kind",
      "failed",
    )
    expect(landed.exitCode, landed.stderr).toBe(0)
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "merged\tyrd-merged-abc",
      "failed\tyrd-merged-abc-failed",
      "submitted\tyrd-submitted-abc",
    ])

    const badKind = await yrd(
      root,
      "issues",
      "event",
      "--id",
      "i",
      "raw",
      "merged",
      source,
      "t",
      "--on-failure-kind",
      "closed",
    )
    expect(badKind.exitCode).toBe(2)
    expect(badKind.stderr).toContain("--on-failure-kind must be one of")
  })

  // hh #40485 (@cto e51bd987): the merge-close refusal is the machine's own note, so post-merge asks for the reserved
  // `maintenance` kind; the child must accept it and write it under the same text and `-failed` replay key.
  it("writes a maintenance fallback event under the failed write's own -failed replay key", async () => {
    const calls = join(scratch(), "event-calls.txt")
    const script =
      'log=$1; kind=$3; printf "%s\\t%s\\t%s\\t%s\\n" "$2" "$3" "$4" "$5" >> "$log"; ' +
      'if [ "$kind" = merged ]; then echo "km lane held" >&2; exit 3; fi; printf \'{"applied":true}\\n\''
    const root = project({
      "issues.yml": declare({ event: ["sh", "-c", script, "sh", calls, "<raw>", "<kind>", "<text>", "<id>"] }),
    })
    const source = "github.com/beorn/hh-dev@0123456789abcdef0123456789abcdef01234567"
    const held = await yrd(
      root,
      "issues",
      "event",
      "--id",
      "yrd-merged-abc",
      "raw",
      "merged",
      source,
      "task/x merged",
      "--on-failure-kind",
      "maintenance",
      "--on-failure-text",
      "task/x merged event did not land",
    )
    expect(held.exitCode, held.stderr).toBe(1)
    expect(held.stderr).toContain("wrote the maintenance fallback event")
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "raw\tmerged\ttask/x merged\tyrd-merged-abc",
      "raw\tmaintenance\ttask/x merged event did not land\tyrd-merged-abc-failed",
    ])
  })

  // hh #38766 (@cto e72bc1a0 REVISE 1): a merge before the declaration exists is a skip, not a failure. The
  // in-process path called it "skipped", and a fallback written under the same missing declaration could only fail in
  // turn — so no provider is asked and the skip is said out loud.
  it("writes no fallback when the merge declares no event, and names the skip instead", async () => {
    const source = "github.com/beorn/hh-dev@0123456789abcdef0123456789abcdef01234567"
    const undeclaredVerb = project({ "issues.yml": declare({ view: provider("json", "x", "<key>") }) })
    const noVerb = await yrd(
      undeclaredVerb,
      "issues",
      "event",
      "--id",
      "yrd-merged-nv",
      "raw",
      "merged",
      source,
      "task/x merged",
      "--on-failure-kind",
      "failed",
      "--on-failure-text",
      "task/x merged event did not land",
    )
    expect(noVerb.exitCode, noVerb.stderr).toBe(1)
    expect(noVerb.stderr).toContain("yrd-issues-verb-unsupported")
    expect(noVerb.stderr).toContain("not yet declared at that merge: no provider was asked")
    expect(noVerb.stderr).toContain("no failed fallback written")

    const noDeclaration = project({ "README.md": "no declaration here\n" })
    const missing = await yrd(
      noDeclaration,
      "issues",
      "event",
      "--id",
      "yrd-merged-md",
      "raw",
      "merged",
      source,
      "task/x merged",
      "--on-failure-kind",
      "failed",
    )
    expect(missing.exitCode, missing.stderr).toBe(1)
    expect(missing.stderr).toContain("yrd-issues-declaration-missing")
    expect(missing.stderr).toContain("no failed fallback written")
  })

  // hh #38766 (@cto e72bc1a0 REVISE 2): a timed-out write may have landed. The branch's record says the outcome is
  // unknown and carries the replay key, so a later read settles it instead of a second, contradicting event.
  it("names a timed-out write as an outcome unknown, keeping its replay key", async () => {
    const calls = join(scratch(), "event-calls.txt")
    const script =
      'log=$1; kind=$3; printf "%s\\t%s\\t%s\\t%s\\n" "$2" "$3" "$4" "$5" >> "$log"; ' +
      'if [ "$kind" = merged ]; then sleep 10; fi; printf \'{"applied":true}\\n\''
    const root = project({
      "issues.yml": declare({
        event: ["sh", "-c", script, "sh", calls, "<raw>", "<kind>", "<text>", "<id>"],
      }),
    })
    const source = "github.com/beorn/hh-dev@0123456789abcdef0123456789abcdef01234567"
    const slow = await yrd(
      root,
      "issues",
      "event",
      "--id",
      "yrd-merged-slow",
      "--timeout-ms",
      "2000",
      "raw",
      "merged",
      source,
      "task/x merged",
      "--on-failure-kind",
      "failed",
      "--on-failure-text",
      "task/x merged event did not land",
    )
    expect(slow.exitCode, slow.stderr).toBe(1)
    expect(slow.stderr).toContain("wrote the failed fallback event")
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "raw\tmerged\ttask/x merged\tyrd-merged-slow",
      "raw\tfailed\toutcome unknown: timed out after 2 s; replay key yrd-merged-slow\tyrd-merged-slow-failed",
    ])
  })

  // #31194: a clone's main can lag the merge Yrd just published by seconds (2-44 s measured on /hh/dev).
  it("proves a declaration commit against targetCommit while main lags, and still refuses one outside it (rule: target ancestry)", async () => {
    const root = project({ "issues.yml": declare({ view: provider("json", "lagging", "<key>") }) })
    const lagging = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--quiet", "-b", "published")
    writeFileSync(join(root, "issues.yml"), declare({ view: provider("json", "delivered", "<key>") }))
    git(root, "add", "issues.yml")
    git(root, "commit", "--quiet", "-m", "the delivered merge")
    const merge = git(root, "rev-parse", "HEAD")
    writeFileSync(join(root, "later.txt"), "later")
    git(root, "add", "later.txt")
    git(root, "commit", "--quiet", "-m", "the target after the round")
    const target = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--quiet", "-b", "side", lagging)
    writeFileSync(join(root, "issues.yml"), declare({ view: provider("json", "side", "<key>") }))
    git(root, "add", "issues.yml")
    git(root, "commit", "--quiet", "-m", "never delivered")
    const side = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "--quiet", "main")
    expect(git(root, "rev-parse", "main")).toBe(lagging)
    const read = (declarationCommit?: string, targetCommit?: string, stderr: (text: string) => void = () => {}) =>
      runIssuesVerb({
        verb: "view",
        args: ["key"],
        cwd: root,
        ...(declarationCommit === undefined ? {} : { declarationCommit }),
        ...(targetCommit === undefined ? {} : { targetCommit }),
        stderr,
      })
    expect(await read(merge)).toMatchObject({ ok: false, code: "yrd-issues-no-main" })
    expect(await read(merge, target)).toMatchObject({
      ok: true,
      envelope: { declaration: { commit: merge }, result: { argv: ["delivered", "key"] } },
    })
    let providerOutput = ""
    expect(
      await read(side, target, (text) => {
        providerOutput += text
      }),
    ).toMatchObject({
      ok: false,
      code: "yrd-issues-no-main",
      message: expect.stringContaining(`is not an ancestor of target ${target}`),
    })
    expect(providerOutput).toBe("")
    expect(await read(undefined, target)).toMatchObject({ ok: false, exitCode: 2, code: "yrd-issues-bad-arguments" })
  })

  it("refuses a write verb without --id with exit 2, naming it (rule: bad arguments)", async () => {
    const root = project({ "issues.yml": declare({ reopen: provider("json", "<key>", "<id>") }) })
    const ran = await yrd(root, "issues", "reopen", "k")
    expect(ran.exitCode).toBe(2)
    expect(ran.stderr).toContain("--id <id> is required")
  })

  it("refuses a missing operand and --id on a read with exit 2 (rule: bad arguments)", async () => {
    const root = project({ "issues.yml": declare(ALL_READS) })
    expect((await yrd(root, "issues", "view")).exitCode).toBe(2)
    expect((await yrd(root, "issues", "view", "k", "--id", "x")).exitCode).toBe(2)
  })

  it("keeps a value with spaces and a leading - as one argv element (rule: one placeholder, one element)", async () => {
    const root = project({ "issues.yml": declare({ comment: provider("json", "<key>", "--text", "<text>", "<id>") }) })
    const ran = await yrd(root, "issues", "comment", "--id", "ev 1", "k", "--", "-rf $HOME; echo hi")
    expect(ran.exitCode, ran.stderr).toBe(0)
    expect(envelopeOf(ran).result).toEqual({ argv: ["k", "--text", "-rf $HOME; echo hi", "ev 1"] })
  })

  /**
   * @failure hh #37333: Yrd killed its km event write at a fixed 60 s, under km's own deadline, so writes that landed
   * were recorded "outcome unknown"; the kill must use the project's declared bound and say where it came from.
   * @level l2
   * @consumer Yrd's detached issue-event child
   */
  it("bounds an event write by the declared event-timeout-ms, says where the bound came from, and lets a caller's bound win (hh #37333)", async () => {
    const event = provider("sleep", "<raw>", "<kind>", "<source>", "<text>", "<id>")
    const root = project({ "issues.yml": declare({ event, "event-timeout-ms": 1000 }) })
    const args = ["raw", "merged", "repo@head", "text"]
    const lines: string[] = []
    const stderr = (text: string) => void lines.push(text)
    const declared = await runIssuesVerb({
      verb: "event",
      args,
      id: "ev-declared",
      cwd: root,
      defaultEventTimeoutMs: 60_000,
      stderr,
    })
    expect(declared).toMatchObject({ ok: false, code: "yrd-issues-provider-timed-out" })
    expect(declared.ok ? "" : declared.message).toMatch(/killed after 1000 ms/u)
    expect(lines.join("")).toMatch(/yrd issues: event bound 1000 ms \(declared event-timeout-ms in .+:issues\.yml\)/u)
    lines.length = 0
    const named = await runIssuesVerb({ verb: "event", args, id: "ev-named", cwd: root, timeoutMs: 300, stderr })
    expect(named.ok ? "" : named.message).toMatch(/killed after 300 ms/u)
    expect(lines.join("")).toContain("yrd issues: event bound 300 ms (the caller's --timeout-ms)")
  })

  it("bounds an event write by the caller's default when the declaration names none, and says so (hh #37333)", async () => {
    const event = provider("sleep", "<raw>", "<kind>", "<source>", "<text>", "<id>")
    const root = project({ "issues.yml": declare({ event }) })
    const lines: string[] = []
    const outcome = await runIssuesVerb({
      verb: "event",
      args: ["raw", "merged", "repo@head", "text"],
      id: "ev-default",
      cwd: root,
      defaultEventTimeoutMs: 300,
      stderr: (text) => void lines.push(text),
    })
    expect(outcome.ok ? "" : outcome.message).toMatch(/killed after 300 ms/u)
    expect(lines.join("")).toMatch(
      /yrd issues: event bound 300 ms \(Yrd's default; .+:issues\.yml declares no event-timeout-ms\)/u,
    )
  })

  it("refuses an event-timeout-ms that is not a whole number of milliseconds of at least 1000, naming the file (hh #37333)", async () => {
    const event = provider("json", "<raw>", "<kind>", "<source>", "<text>", "<id>")
    for (const bad of ['"780000"', "0", "999", "1.5", "-5"]) {
      const root = project({ "issues.yml": `event: ${JSON.stringify(event)}\nevent-timeout-ms: ${bad}\n` })
      const outcome = await runIssuesVerb({
        verb: "event",
        args: ["raw", "merged", "repo@head", "text"],
        id: "ev",
        cwd: root,
        stderr: () => {},
      })
      expect(outcome, bad).toMatchObject({ ok: false, code: "yrd-issues-declaration-invalid" })
      expect(outcome.ok ? "" : outcome.message).toMatch(
        /issues\.yml: event-timeout-ms must be a whole number of milliseconds, at least 1000/u,
      )
    }
  })

  it("kills a provider past the in-process timeout and names it (rule: bounded in-process call)", async () => {
    const root = project({ "issues.yml": declare({ list: provider("sleep") }) })
    const outcome = await runIssuesVerb({ verb: "list", args: [], cwd: root, timeoutMs: 300, stderr: () => {} })
    expect(outcome).toMatchObject({ ok: false, exitCode: 1, code: "yrd-issues-provider-timed-out" })
    // A load-slowed provider is diagnosed from the refusal alone: it names the budget AND the time it really ran.
    expect(outcome.ok ? "" : outcome.message).toMatch(/killed after 300 ms \(measured \d+ ms\)/u)
  })

  it("reaps a stopped write provider and names the owner stop rather than a provider fault", async () => {
    const root = project({ "issues.yml": declare({ close: provider("stall", "<key>", "<reason>", "<id>") }) })
    const stop = new AbortController()
    let pid: number | undefined
    const outcome = await runIssuesVerb({
      verb: "close",
      args: ["opaque-key", "completed"],
      id: "owner-stop",
      cwd: root,
      signal: stop.signal,
      timeoutMs: 1000,
      stderr: (text) => {
        const match = /started pid=(\d+)/u.exec(text)
        if (match !== null) {
          pid = Number(match[1])
          stop.abort("queue shutdown fixture")
        }
      },
    })
    expect(pid).toBeGreaterThan(0)
    let reaped = false
    try {
      process.kill(pid!, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
      reaped = true
    }
    expect(reaped).toBe(true)
    expect(outcome).toMatchObject({
      ok: false,
      exitCode: 1,
      code: "yrd-issues-provider-failed",
      message: expect.stringContaining("stopped: queue shutdown fixture"),
    })
  })

  it("passes --timeout-ms to the provider bound, and refuses a non-positive one with exit 2 (rule: CLI timeout)", async () => {
    const root = project({ "issues.yml": declare({ list: provider("sleep") }) })
    const ran = await yrd(root, "issues", "list", "--timeout-ms", "300")
    expect(ran.exitCode).toBe(1)
    expect(ran.stderr).toContain(`yrd-issues-provider-timed-out: list ${BUN} ${PROVIDER} sleep: killed after 300 ms`)
    expect((await yrd(root, "issues", "list", "--timeout-ms", "0")).exitCode).toBe(2)
  })

  it("names a stalled provider as its own cause, not an exit code (rule: stalled is distinct)", async () => {
    const root = project({ "issues.yml": declare({ list: provider("stall") }) })
    const outcome = await runIssuesVerb({
      verb: "list",
      args: [],
      cwd: root,
      noProgressTimeoutMs: 300,
      stderr: () => {},
    })
    expect(outcome).toMatchObject({
      ok: false,
      exitCode: 1,
      code: "yrd-issues-provider-stalled",
      message: expect.stringContaining("no output for 300 ms after "),
    })
  })

  it("maps branch names to issue ids across all 7 semantic disagreement and negative fixtures (#37174)", async () => {
    const { branchIssueId } = await import("../src/issues/index.ts")
    const fixtures = [
      ["task/9000-work", "9000"],
      ["task/29673-probe", "29673"],
      ["task/dev6-26488-context", "26488"],
      ["task/dev6-26488-main-merge-1004", "26488"],
      ["task/dead12345beef-fix", undefined],
      ["task/2026-11-19-fix", undefined],
      ["task/main-merge-1004", undefined],
    ] as const
    for (const [branch, expected] of fixtures) {
      expect(branchIssueId(branch), branch).toBe(expected)
    }
  })
})
