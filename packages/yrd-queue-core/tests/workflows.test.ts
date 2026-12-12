// hh #42032 (@cto e31b58f6 / 76b51267 / 7e1b8acc): Yrd workflows, a command the queue runs on a merge as its own
// supervised child. Real `sh` children throughout: the scripted Process resolves at once and cannot model a run that
// is still going when the next merge arrives, which is the case latest-wins exists for.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterAll, describe, expect, it, vi } from "vitest"
import { tryAcquireFlock } from "@bearly/flock"
import { parseConfig, type Workflow } from "../src/config.ts"
import { assertPlainEventQueueConfig } from "../src/event-config.ts"
import {
  clearWorkflowHold,
  createWorkflows,
  queueWorkflowMerge,
  readWorkflowState,
  runWorkflowByHand,
  runWorkflowPending,
  runWorkflowsPending,
  workflowLockPath,
  type EmitOutcome,
  type WorkflowEmitRefusal,
  type WorkflowJournalRow,
  type WorkflowMerge,
  type WorkflowPage,
} from "../src/workflows.ts"

const SOURCE = { at: "captured-target-A", blob: "b".repeat(40), target: { branch: "main", remote: "origin" } } as const

const roots: string[] = []
afterAll(() => {
  // raw-delete-allow: the temporary workdirs these tests made under the system temp root, and nothing else.
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function workdir(): string {
  const root = mkdtempSync(join(tmpdir(), "yrd-workflows-"))
  roots.push(root)
  return root
}

const merge = (n: number): WorkflowMerge => ({
  repo: "beorn/hightea",
  mergeSha: String(n).repeat(40).slice(0, 40),
  mergedAt: `2026-12-08T05:0${String(n)}:00.000Z`,
})

/** A workflow whose run appends the merge it got to `ran`, then follows `script`. */
function workflow(root: string, script: string, timeoutMs = 10_000, name = "release"): Workflow {
  const body = join(root, `${name}.sh`)
  writeFileSync(body, `read -r line\nprintf '%s\\n' "$line" >> '${join(root, "ran")}'\n${script}\n`)
  return { name, on: ["merged"], run: `sh '${body}'`, timeoutMs }
}

type HarnessOverrides = Readonly<{
  emit?: (merge: WorkflowMerge, eventId?: string) => EmitOutcome
  wake?: (refusal: WorkflowEmitRefusal) => Promise<boolean>
}>

function harness(root: string, workflows: readonly Workflow[], overrides: HarnessOverrides = {}) {
  const journal: WorkflowJournalRow[] = []
  const pages: WorkflowPage[] = []
  const reports: string[] = []
  const emits: WorkflowMerge[] = []
  const emitIds: (string | undefined)[] = []
  const wakes: WorkflowEmitRefusal[] = []
  const emit =
    overrides.emit ??
    ((merge: WorkflowMerge, eventId?: string): EmitOutcome => {
      emits.push(merge)
      emitIds.push(eventId)
      return { ok: true }
    })
  const wake =
    overrides.wake ??
    (async (refusal: WorkflowEmitRefusal): Promise<boolean> => {
      wakes.push(refusal)
      return true
    })
  const options = {
    workdir: root,
    cwd: root,
    journal: (row: WorkflowJournalRow) => journal.push(row),
    page: async (page: WorkflowPage) => {
      pages.push(page)
    },
    report: (message: string) => reports.push(message),
    lockPollMs: 20,
    emit,
    wake,
  }
  return {
    journal,
    pages,
    reports,
    emits,
    emitIds,
    wakes,
    options,
    runner: createWorkflows({ ...options, workflows: () => workflows }),
    /** The habitat occurrence's fire (hh #43303): the run is this call's child, never the queue service's. */
    pump: (workflow: Workflow) => runWorkflowPending(options, workflow),
  }
}

function ran(root: string): string[] {
  if (!existsSync(join(root, "ran"))) return []
  return readFileSync(join(root, "ran"), "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as WorkflowMerge).mergeSha)
}

describe("workflows: in .yrd.yml", () => {
  it("reads a workflow with its trigger and timeout", () => {
    const config = parseConfig(
      "workflows:\n  - release:\n      on: [merged]\n      run: bash deploy/release.sh\n      timeout: 30m\n",
      SOURCE,
    )
    expect(config.workflows).toEqual([
      { name: "release", on: ["merged"], run: "bash deploy/release.sh", timeoutMs: 1_800_000 },
    ])
    // Absent when the declaration names none, as every other optional key is.
    expect(parseConfig("{}\n", SOURCE).workflows).toBeUndefined()
  })

  /** @failure A queue that declares a workflow refuses every round, submit and create, so nothing merges at all. */
  it("is admitted on an event queue: the up service runs it, never the round", () => {
    const config = parseConfig(
      "workflows:\n  - release:\n      on: [merged]\n      run: bash deploy/release.sh\n      timeout: 30m\n",
      SOURCE,
    )
    for (const action of ["create", "run", "submit"] as const) {
      expect(() => assertPlainEventQueueConfig(config, action)).not.toThrow()
    }
  })

  it.each([
    ["no timeout", "      on: [merged]\n      run: x\n", "timeout: is required"],
    [
      "a malformed timeout",
      "      on: [merged]\n      run: x\n      timeout: soon\n",
      'timeout: "soon" is not a duration',
    ],
    ["no trigger", "      run: x\n      timeout: 1m\n", "needs on: merged"],
    ["another trigger", "      on: [failed]\n      run: x\n      timeout: 1m\n", "on: must be merged"],
    ["an unknown key", "      on: [merged]\n      run: x\n      timeout: 1m\n      page: me\n", "page"],
  ])("refuses a workflow with %s", (_case, body, refusal) => {
    expect(() => parseConfig(`workflows:\n  - release:\n${body}`, SOURCE)).toThrow(refusal)
  })

  /** @failure A workflow name with `/` or `..` reads or writes a .json outside <workdir>/workflows (@cto cd5f9efe). */
  it.each(["../x", "a/b", "..", "Release", "-lead", "rel ease"])("refuses the workflow name %j, naming it", (name) => {
    const body = "      on: [merged]\n      run: x\n      timeout: 1m\n"
    expect(() => parseConfig(`workflows:\n  - ${JSON.stringify(name)}:\n${body}`, SOURCE)).toThrow(
      `workflow name ${JSON.stringify(name)} is not a slug`,
    )
  })

  it("refuses two workflows of one name", () => {
    const entry = "  - release:\n      on: [merged]\n      run: x\n      timeout: 1m\n"
    expect(() => parseConfig(`workflows:\n${entry}${entry}`, SOURCE)).toThrow("is declared twice")
  })
})

describe("a workflow run", () => {
  it("is latest-wins: a running run finishes, the newest pending merge runs next, a replaced one never runs", async () => {
    const root = workdir()
    const release = workflow(root, "sleep 0.4")
    const { runner, journal, pump } = harness(root, [release])
    runner.nudge(merge(1))
    const first = pump(release)
    await sleep(100)
    runner.nudge(merge(2))
    runner.nudge(merge(3))
    await first
    // The merge(3) event fires the occurrence once more; merge(2) was replaced while merge(1) ran.
    await pump(release)
    expect(ran(root)).toEqual([merge(1).mergeSha, merge(3).mergeSha])
    expect(journal.filter((row) => row.kind === "workflow-superseded")).toEqual([
      {
        kind: "workflow-superseded",
        workflow: "release",
        repo: "beorn/hightea",
        mergeSha: merge(2).mergeSha,
        by: merge(3).mergeSha,
      },
    ])
    const exits = journal.filter((row) => row.kind === "workflow-exit")
    expect(exits.map((row) => row.kind === "workflow-exit" && [row.mergeSha, row.outcome, row.by])).toEqual([
      [merge(1).mergeSha, "done", "merge"],
      [merge(3).mergeSha, "done", "merge"],
    ])
    const started = journal.find((row) => row.kind === "workflow-started")
    expect(started).toMatchObject({ repo: "beorn/hightea", mergeSha: merge(1).mergeSha, mergedAt: merge(1).mergedAt })
    expect(started?.kind === "workflow-started" && typeof started.lockWaitMs).toBe("number")
    expect(readWorkflowState(root, "release")).toEqual({})
    await runner[Symbol.asyncDispose]()
  })

  it("exit 4 pages and carries on: the next merge still runs", async () => {
    const root = workdir()
    const release = workflow(root, "echo 'deployed, but the smoke page was slow'; exit 4")
    const { runner, pages, pump } = harness(root, [release])
    runner.nudge(merge(1))
    await pump(release)
    runner.nudge(merge(2))
    await pump(release)
    expect(ran(root)).toEqual([merge(1).mergeSha, merge(2).mergeSha])
    expect(pages.map((page) => [page.outcome, page.reason, page.mergeSha])).toEqual([
      ["page", "deployed, but the smoke page was slow", merge(1).mergeSha],
      ["page", "deployed, but the smoke page was slow", merge(2).mergeSha],
    ])
    expect(readWorkflowState(root, "release").hold).toBeUndefined()
    await runner[Symbol.asyncDispose]()
  })

  it("exit 5 holds with the product's reason, pages once, and a later merge waits behind the hold", async () => {
    const root = workdir()
    const release = workflow(root, "echo 'migration half-applied'; exit 5")
    const { runner, pages, journal, pump } = harness(root, [release])
    runner.nudge(merge(1))
    await pump(release)
    runner.nudge(merge(2))
    await pump(release)
    expect(ran(root)).toEqual([merge(1).mergeSha])
    const state = readWorkflowState(root, "release")
    expect(state.hold).toMatchObject({ reason: "migration half-applied", mergeSha: merge(1).mergeSha, exit: 5 })
    expect(state.pending?.mergeSha).toBe(merge(2).mergeSha)
    expect(pages).toEqual([
      expect.objectContaining({
        outcome: "hold",
        reason: "migration half-applied",
        mergeSha: merge(1).mergeSha,
        workflow: "release",
      }),
    ])
    expect(journal.filter((row) => row.kind === "workflow-held")).toHaveLength(1)
    await runner[Symbol.asyncDispose]()
  })

  it("a crash (exit 1) pages and holds: fail closed, never carry on by accident", async () => {
    const root = workdir()
    const release = workflow(root, "echo 'half way'; echo 'boom' >&2; exit 1")
    const { runner, pages, pump } = harness(root, [release])
    runner.nudge(merge(1))
    await pump(release)
    expect(readWorkflowState(root, "release").hold).toMatchObject({
      exit: 1,
      reason: "exited 1: half way (stderr: boom)",
    })
    expect(pages.map((page) => page.outcome)).toEqual(["hold"])
    await runner[Symbol.asyncDispose]()
  })

  it("a run past its timeout is killed, pages and holds", async () => {
    const root = workdir()
    const release = workflow(root, "sleep 10", 300)
    const { runner, pages, pump } = harness(root, [release])
    runner.nudge(merge(1))
    await pump(release)
    expect(readWorkflowState(root, "release").hold).toMatchObject({
      timedOut: true,
      reason: "ran past its 300ms timeout and was killed",
    })
    expect(pages).toEqual([expect.objectContaining({ outcome: "hold", timedOut: true })])
    await runner[Symbol.asyncDispose]()
  })

  it("a killed run releases the repository lock and leaves a hold", async () => {
    // #42032 follow-up (@dev/fixer 2026-12-11): the SIGKILL reaches only the direct child, so the `sleep` it left
    // keeps the pipe open and the runner says so. That warning is this test's verdict: captured and asserted, never
    // printed — the root `--project vendor` guard fails any test that writes to the console.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const root = workdir()
      const release = workflow(root, "sleep 30")
      const { runner, journal, pump } = harness(root, [release])
      runner.nudge(merge(1))
      const running = pump(release)
      let pid: number | undefined
      for (let wait = 0; wait < 100 && pid === undefined; wait++) {
        const started = journal.find((row) => row.kind === "workflow-started")
        pid = started?.kind === "workflow-started" ? started.pid : undefined
        await sleep(20)
      }
      expect(pid).toBeTypeOf("number")
      process.kill(pid as number, "SIGKILL")
      await running
      expect(readWorkflowState(root, "release").hold?.reason).toMatch(/^exited \d+/u)
      expect(warn.mock.calls.map((args) => args.map(String).join(" ")).join("\n")).toContain(
        "exited, but a child process kept its output open",
      )
      const lock = tryAcquireFlock(workflowLockPath(root), { createParent: true })
      expect(lock).not.toBeNull()
      lock?.release()
      await runner[Symbol.asyncDispose]()
    } finally {
      warn.mockRestore()
    }
  })

  it("a hold clears only by clear-hold, which journals who; the merge waiting behind it then runs", async () => {
    const root = workdir()
    const failing = workflow(root, "exit 5")
    const first = harness(root, [failing])
    first.runner.nudge(merge(1))
    await first.pump(failing)
    first.runner.nudge(merge(2))
    await first.pump(failing)
    await first.runner[Symbol.asyncDispose]()
    expect(ran(root)).toEqual([merge(1).mergeSha])

    // A new occurrence fire finds the hold and leaves the pending merge waiting behind it.
    const passing = workflow(root, "exit 0")
    const second = harness(root, [passing])
    await second.runner.recover()
    await second.pump(passing)
    expect(ran(root)).toEqual([merge(1).mergeSha])

    const cleared = clearWorkflowHold(root, "release", "@cto/hightea", (row) => second.journal.push(row))
    expect(cleared.mergeSha).toBe(merge(1).mergeSha)
    expect(second.journal).toContainEqual(
      expect.objectContaining({
        kind: "workflow-hold-cleared",
        workflow: "release",
        by: "@cto/hightea",
        mergeSha: merge(1).mergeSha,
      }),
    )
    await second.pump(passing)
    expect(ran(root)).toEqual([merge(1).mergeSha, merge(2).mergeSha])
    expect(() => clearWorkflowHold(root, "release", "@cto/hightea", () => undefined)).toThrow("is not held")
    await second.runner[Symbol.asyncDispose]()
  })

  /** @failure `yrd workflow clear-hold ../x` reads and rewrites <workdir>/x.json, outside the workflows dir. */
  it("refuses a state read or clear for a name that is not a slug, and touches no file outside the dir", () => {
    const root = workdir()
    // A hold-shaped file where `../x` would point: a path-joining clear would find it held and rewrite it.
    const outside = join(root, "x.json")
    const held = `${JSON.stringify({ hold: { ...merge(1), since: "2026-12-08T05:01:01.000Z", reason: "decoy" } })}\n`
    writeFileSync(outside, held)
    expect(() => clearWorkflowHold(root, "../x", "@cto/hightea", () => undefined)).toThrow(
      'workflow name "../x" is not a slug',
    )
    expect(() => readWorkflowState(root, "../x")).toThrow('workflow name "../x" is not a slug')
    expect(() => queueWorkflowMerge(root, [{ ...workflow(root, "exit 0"), name: "../x" }], merge(1), () => {})).toThrow(
      'workflow name "../x" is not a slug',
    )
    expect(readFileSync(outside, "utf8")).toBe(held)
  })

  /** @failure (#43303) A queue restart reads the occurrence's live run as a silent death and holds the repository. */
  it("does not hold a running row a queue restart finds: the occurrence carries the run (#43303)", async () => {
    const root = workdir()
    const { runner, pages } = harness(root, [workflow(root, "exit 0")])
    mkdirSync(join(root, "workflows"))
    writeFileSync(
      join(root, "workflows", "release.json"),
      `${JSON.stringify({ running: { ...merge(1), startedAt: "2026-12-08T05:01:01.000Z", by: "merge" } })}\n`,
    )
    await runner.recover()
    await runner.drain()
    // The run belongs to the occurrence now, so a queue start is not evidence that it died: no hold, no page,
    // and the row is left for its owner.
    expect(readWorkflowState(root, "release").hold).toBeUndefined()
    expect(pages).toEqual([])
    expect(readWorkflowState(root, "release").running).toMatchObject({ mergeSha: merge(1).mergeSha })
    expect(ran(root)).toEqual([])
    await runner[Symbol.asyncDispose]()
  })

  /** @failure (#43303) The queue starts the run in its own process group, so a relaunch kills it and holds the repo. */
  it("queues a merge without running it: Yrd only emits the event (#43303)", async () => {
    const root = workdir()
    const { runner, journal } = harness(root, [workflow(root, "exit 0")])
    runner.nudge(merge(1))
    await sleep(200)
    expect(ran(root)).toEqual([])
    expect(readWorkflowState(root, "release").pending).toMatchObject({ mergeSha: merge(1).mergeSha })
    expect(journal.filter((row) => row.kind === "workflow-started")).toEqual([])
    await runner[Symbol.asyncDispose]()
  })

  /**
   * @failure (#43303) A cleared hold strands its pending merge until the next merge brings a new event, maybe hours.
   */
  it("emits for a pending merge behind a cleared hold on the next pass, and runs none in the service (#43303)", async () => {
    const root = workdir()
    const { runner, emits, emitIds } = harness(root, [workflow(root, "exit 0")])
    mkdirSync(join(root, "workflows"), { recursive: true })
    writeFileSync(
      join(root, "workflows", "release.json"),
      `${JSON.stringify({
        hold: { since: "2026-12-08T05:01:01.000Z", reason: "manual", mergeSha: merge(1).mergeSha },
        pending: { ...merge(2), queuedAt: "2026-12-08T05:02:00.000Z" },
      })}\n`,
    )
    clearWorkflowHold(root, "release", "@cto/hightea", () => undefined)
    await runner.recover()
    // One emit on the pass; the run is the occurrence's, so nothing ran in the service's process.
    expect(emits.map((each) => each.mergeSha)).toEqual([merge(2).mergeSha])
    expect(emitIds[0]?.startsWith(`${merge(2).mergeSha}-resume-`)).toBe(true)
    expect(ran(root)).toEqual([])
    expect(readWorkflowState(root, "release").pending).toMatchObject({ mergeSha: merge(2).mergeSha })
    // The next pass emits again with the same clear's id, so `hab inbox append` stores the first and calls the second
    // a duplicate: one fire per clear. hab proves that edge in ag/packages/hab-cli/tests/hab-inbox-append.test.ts.
    await runner.recover()
    expect(emits.map((each) => each.mergeSha)).toEqual([merge(2).mergeSha, merge(2).mergeSha])
    expect(emitIds).toEqual([emitIds[0], emitIds[0]])
    await runner[Symbol.asyncDispose]()
  })

  /**
   * @failure (#43303) A second hold-and-clear of the same pending merge reuses the first clear's event id, so
   * `hab inbox append` calls its resume a duplicate and the merge never runs (the hole one level below the merge sha).
   */
  it("names each clear's resume with that clear's own id, so a second clear fires again with no new merge (#43303)", async () => {
    const root = workdir()
    const release = workflow(root, "exit 0")
    const { runner, emitIds, pump } = harness(root, [release])
    mkdirSync(join(root, "workflows"), { recursive: true })
    const statePath = join(root, "workflows", "release.json")
    writeFileSync(
      statePath,
      `${JSON.stringify({
        hold: { since: "2026-12-08T05:01:01.000Z", reason: "manual", mergeSha: merge(1).mergeSha },
        pending: { ...merge(2), queuedAt: "2026-12-08T05:02:00.000Z" },
      })}\n`,
    )
    const journal: WorkflowJournalRow[] = []
    clearWorkflowHold(
      root,
      "release",
      "@cto/hightea",
      (row) => journal.push(row),
      () => new Date("2026-12-08T05:10:00.000Z"),
    )
    await runner.recover()
    await runner.recover()
    const first = `${merge(2).mergeSha}-resume-20261208T051000000Z`
    expect(emitIds).toEqual([first, first])
    // Held again with the same pending merge and no new merge; the second clear names its own event.
    const stored = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>
    writeFileSync(
      statePath,
      `${JSON.stringify({
        ...stored,
        hold: { since: "2026-12-08T05:20:00.000Z", reason: "manual again", mergeSha: merge(1).mergeSha },
      })}\n`,
    )
    clearWorkflowHold(
      root,
      "release",
      "@cto/hightea",
      (row) => journal.push(row),
      () => new Date("2026-12-08T05:30:00.000Z"),
    )
    await runner.recover()
    const second = `${merge(2).mergeSha}-resume-20261208T053000000Z`
    expect(emitIds).toEqual([first, first, second])
    // The occurrence's fire runs the merge that has waited through both clears; no new merge arrived.
    expect(await pump(release)).toBe("done")
    expect(ran(root)).toEqual([merge(2).mergeSha])
    expect(journal.filter((row) => row.kind === "workflow-hold-cleared")).toHaveLength(2)
    await runner[Symbol.asyncDispose]()
  })

  /**
   * @failure (#43303) A refused emit prints stderr only: nothing journals it, and the supervisor is never woken.
   */
  it("journals a refused emit and wakes the supervisor once per cause, naming the workflow and merge sha (#43303)", async () => {
    const root = workdir()
    const wakes: WorkflowEmitRefusal[] = []
    let refuse: EmitOutcome = {
      ok: false,
      cause: "habitat-root-unset",
      reason: "HAB_SESSION_HABITAT_ROOT is unset",
    }
    const { runner, journal } = harness(root, [workflow(root, "exit 0")], {
      emit: () => refuse,
      wake: async (refusal) => {
        wakes.push(refusal)
        return true
      },
    })
    mkdirSync(join(root, "workflows"), { recursive: true })
    writeFileSync(
      join(root, "workflows", "release.json"),
      `${JSON.stringify({ pending: { ...merge(1), queuedAt: "2026-12-08T05:01:00.000Z" } })}\n`,
    )
    await runner.recover()
    await runner.recover()
    // Every attempt is journaled; the page goes out once for the cause, naming the workflow and merge sha.
    expect(journal.filter((row) => row.kind === "workflow-emit-refused")).toHaveLength(2)
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({ workflows: ["release"], mergeSha: merge(1).mergeSha, cause: "habitat-root-unset" })
    // An emit that succeeds clears the cause, so a later refusal pages again.
    refuse = { ok: true }
    await runner.recover()
    refuse = { ok: false, cause: "habitat-root-unset", reason: "HAB_SESSION_HABITAT_ROOT is unset" }
    await runner.recover()
    expect(wakes).toHaveLength(2)
    await runner[Symbol.asyncDispose]()
  })

  /**
   * @failure (#43303) An occurrence fired by an event that names no workflow runs nothing, so the route is inert.
   */
  it("runs every declared workflow's pending merge in declaration order when no name is given (#43303)", async () => {
    const root = workdir()
    const release = workflow(root, "exit 0", 10_000, "release")
    const canary = workflow(root, "exit 0", 10_000, "canary")
    const { options, runner } = harness(root, [release, canary])
    queueWorkflowMerge(root, [release, canary], merge(1), () => undefined)
    const outcomes = await runWorkflowsPending(options, [release, canary])
    expect(outcomes).toEqual([
      { name: "release", outcome: "done" },
      { name: "canary", outcome: "done" },
    ])
    // Both ran, in declaration order: each appends the merge it got to the shared `ran` file.
    expect(ran(root)).toEqual([merge(1).mergeSha, merge(1).mergeSha])
    expect(readWorkflowState(root, "release").pending).toBeUndefined()
    expect(readWorkflowState(root, "canary").pending).toBeUndefined()
    await runner[Symbol.asyncDispose]()
  })
})

describe("the hand route", () => {
  it("waits on the repository lock, then runs and journals by: hand", async () => {
    const root = workdir()
    const { options, journal } = harness(root, [])
    const holder = tryAcquireFlock(workflowLockPath(root), { createParent: true })
    expect(holder).not.toBeNull()
    const running = runWorkflowByHand(options, workflow(root, "exit 0"), merge(7), "@dev/7")
    await sleep(250)
    expect(ran(root)).toEqual([])
    holder?.release()
    expect(await running).toBe("done")
    expect(ran(root)).toEqual([merge(7).mergeSha])
    const started = journal.find((row) => row.kind === "workflow-started")
    expect(started).toMatchObject({ by: "hand", mergeSha: merge(7).mergeSha })
    expect(started?.kind === "workflow-started" ? started.lockWaitMs : 0).toBeGreaterThanOrEqual(200)
  })

  it("is refused while the workflow is held, naming clear-hold", async () => {
    const root = workdir()
    const { options } = harness(root, [])
    const failing = workflow(root, "exit 5")
    expect(await runWorkflowByHand(options, failing, merge(1), "@dev/7")).toBe("hold")
    await expect(runWorkflowByHand(options, failing, merge(2), "@dev/7")).rejects.toThrow(
      /held since .*; run yrd workflow clear-hold release first/u,
    )
  })

  // @cto 5678640d: a hand run names its authenticated starting seat to the run; a merge run names none.
  const seatScript = (root: string) =>
    `printf '%s\\n' "\${YRD_WORKFLOW_STARTED_BY-unset}" >> '${join(root, "started-by")}'`
  const stdinLines = (root: string) =>
    readFileSync(join(root, "ran"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)

  it("passes the starting seat as YRD_WORKFLOW_STARTED_BY and startedBy on stdin; a merge run passes neither", async () => {
    const root = workdir()
    const release = workflow(root, seatScript(root))
    const { options, runner, pump } = harness(root, [release])
    expect(await runWorkflowByHand(options, release, merge(1), "@dev/7")).toBe("done")
    runner.nudge(merge(2))
    await pump(release)
    expect(readFileSync(join(root, "started-by"), "utf8")).toBe("@dev/7\nunset\n")
    expect(stdinLines(root).map((line) => [line.by, line.startedBy])).toEqual([
      ["hand", "@dev/7"],
      ["merge", undefined],
    ])
    await runner[Symbol.asyncDispose]()
  })

  it("refuses a hand run with no authenticated actor, by name, before taking the lock or running", async () => {
    const root = workdir()
    const { options, journal } = harness(root, [])
    await expect(runWorkflowByHand(options, workflow(root, "exit 0"), merge(1), " ")).rejects.toThrow(
      "workflow release: a hand run needs an authenticated actor, and none was found",
    )
    expect(ran(root)).toEqual([])
    expect(journal).toEqual([])
  })

  it("journals the starting seat with the lock wait on the hand run's started and exit rows", async () => {
    const root = workdir()
    const { options, journal } = harness(root, [])
    expect(await runWorkflowByHand(options, workflow(root, "exit 0"), merge(3), "@dev/7")).toBe("done")
    const started = journal.find((row) => row.kind === "workflow-started")
    expect(started).toMatchObject({ by: "hand", startedBy: "@dev/7", mergeSha: merge(3).mergeSha })
    expect(started?.kind === "workflow-started" && typeof started.lockWaitMs).toBe("number")
    expect(journal.find((row) => row.kind === "workflow-exit")).toMatchObject({ by: "hand", startedBy: "@dev/7" })
  })
})
