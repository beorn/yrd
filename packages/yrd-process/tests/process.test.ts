/**
 * @failure Child processes can outlive their Scope, buffer unbounded output, or report incomplete termination evidence.
 * @level l1
 * @consumer @yrd/process
 */
import { describe, expect, it, vi } from "vitest"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { fstatSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLogger, type Event as LogEvent } from "loggily"
import { createProcess, failureEvent, shellCommand, type Spawn } from "@yrd/process"

const silentLog = createLogger("test", [{ level: "silent" }])

function bytes(value: string): ReadableStream<Uint8Array> {
  return new Blob([value]).stream()
}

describe("Process", () => {
  // A shared close cutoff forbids new children. Existing cancellation tests only stop children after spawn.
  it.each(["before run", "during preparation"])(
    "refuses a request aborted %s before native spawn and permits a later live request",
    async (when) => {
      using spawn = vi.spyOn(Bun, "spawn")
      const abort = new AbortController()
      const cutoff = () => abort.abort(new Error("close work cutoff reached"))
      await using runner = createProcess({
        inject: {
          log: silentLog,
          ...(when === "during preparation"
            ? {
                now: () => {
                  cutoff()
                  return performance.now()
                },
              }
            : {}),
        },
      })
      if (when === "before run") cutoff()
      const error = await runner
        .run({
          argv: [process.execPath, "-e", 'process.stdout.write("must not start")'],
          signal: abort.signal,
          timeoutMs: 1_000,
        })
        .then(
          () => undefined,
          (cause: unknown) => cause,
        )
      expect(spawn).not.toHaveBeenCalled()
      expect(failureEvent(error)).toMatchObject({ kind: "refusal", code: "process-aborted" })
      await expect(
        runner.run({
          argv: [process.execPath, "-e", 'process.stdout.write("next")'],
          timeoutMs: 1_000,
        }),
      ).resolves.toMatchObject({ exitCode: 0, stdout: "next" })
      expect(spawn).toHaveBeenCalledTimes(1)
    },
  )

  // An invalid control frame aborts the same Process signal. Its descriptor
  // cleanup must never reach a reused descriptor in the next actual child.
  it("settles an aborted extra descriptor before later real commands reuse its resources", async () => {
    using files = vi.spyOn(Bun, "file")
    await using runner = createProcess({ killGraceMs: 20, postKillReapGraceMs: 100, inject: { log: silentLog } })
    for (let turn = 0; turn < 4; turn += 1) {
      const firstFileCall = files.mock.calls.length
      const abort = new AbortController()
      const result = await runner.run({
        argv: [
          process.execPath,
          "-e",
          `import { writeSync } from "node:fs";
          const reader = Bun.file(3).stream().getReader();
          const input = await reader.read();
          if (input.done || input.value[0] !== 1) throw new Error("missing greeting");
          reader.releaseLock();
          writeSync(3, new Uint8Array([255, 10]));
          await Bun.sleep(5000);`,
        ],
        timeoutMs: 1_000,
        signal: abort.signal,
        extraStdio: { input: new Uint8Array([1]), maxBytes: 4, onData: () => abort.abort() },
      })
      expect(result.extraStdio, `aborted invocation ${turn}`).toMatchObject({
        bytes: new Uint8Array([255, 10]),
        totalBytes: 2,
        eof: true,
        inputBytesWritten: 1,
      })
      expect(result.extraStdio?.failure, `aborted invocation ${turn}`).toBeUndefined()
      const descriptors = files.mock.calls
        .slice(firstFileCall)
        .map(([fd]) => fd)
        .filter((fd) => typeof fd === "number")
      expect(descriptors, `owned endpoint for invocation ${turn}`).toHaveLength(1)
      expect(() => fstatSync(descriptors[0]!), `endpoint closed before GC for invocation ${turn}`).toThrowError(
        expect.objectContaining({ code: "EBADF" }),
      )
      const next = await runner.run({
        argv: [process.execPath, "-e", 'process.stdout.write("next"); process.stderr.write("diagnostic")'],
        timeoutMs: 1_000,
        postExitDrainGraceMs: 100,
        // Collect the prior native subprocess while descriptors are live again.
        onStart: () => Bun.gc(true),
      })
      expect(next, `following invocation ${turn}`).toMatchObject({
        exitCode: 0,
        stdout: "next",
        stderr: "diagnostic",
        timedOut: false,
        stalled: false,
      })
    }
  })

  // Refusal must happen before native spawn without disabling ordinary calls.
  // Bun.version is immutable; the real older-runtime probe is separate.
  it("refuses unsupported extra stdio before spawning", async () => {
    using requirement = vi.spyOn(Bun.semver, "satisfies").mockReturnValue(false)
    using spawn = vi.spyOn(Bun, "spawn")
    await using runner = createProcess({ inject: { log: silentLog } })
    const argv = [process.execPath, "-e", 'process.stdout.write("ordinary")']
    await expect(
      runner.run({ argv, timeoutMs: 1_000, extraStdio: { input: new Uint8Array(), maxBytes: 4 } }),
    ).rejects.toMatchObject({
      failure: {
        kind: "infrastructure",
        code: "extra-stdio-runtime-unsupported",
        message: expect.stringContaining(`requires Bun >=1.4.2; running ${Bun.version}`),
      },
    })
    expect(spawn).not.toHaveBeenCalled()
    expect(requirement).toHaveBeenCalledWith(Bun.version, ">=1.4.2")
    await expect(runner.run({ argv, timeoutMs: 1_000 })).resolves.toMatchObject({ exitCode: 0, stdout: "ordinary" })
    expect(requirement).toHaveBeenCalledTimes(1)
  })

  // Raw evidence must survive invalid UTF-8 and retain exact offsets under the
  // existing capture budget; decoded text and observer-only tests cannot prove it.
  it.each([4, 16])("retains requested raw stream segments under a %i-byte budget", async (limit) => {
    const stdout = new Uint8Array([97, 255, 0, 254, 98, 10])
    const stderr = new Uint8Array([99, 128, 100, 10])
    await using runner = createProcess({ maxOutputBytes: limit, inject: { log: silentLog } })
    const result = await runner.run({
      argv: [
        process.execPath,
        "-e",
        "import { writeSync } from 'node:fs'; writeSync(1, new Uint8Array([97,255,0,254,98,10])); writeSync(2, new Uint8Array([99,128,100,10])); process.exitCode = 7",
      ],
      timeoutMs: 2_000,
      captureRawOutput: true,
    })
    expect(result).toMatchObject({ exitCode: 7, timedOut: false, stalled: false })
    for (const [stream, original] of [
      ["stdout", stdout],
      ["stderr", stderr],
    ] as const) {
      const raw = result.rawOutput?.[stream]
      expect(raw).toBeDefined()
      expect(raw?.totalBytes).toBe(original.byteLength)
      const headSize = Math.min(original.byteLength, limit / 2)
      const tailSize = Math.min(original.byteLength - headSize, limit / 2)
      expect(Array.from(raw?.head ?? [])).toEqual(Array.from(original.subarray(0, headSize)))
      expect(Array.from(raw?.tail ?? [])).toEqual(Array.from(original.subarray(original.byteLength - tailSize)))
      expect((raw?.totalBytes ?? 0) - (raw?.head.byteLength ?? 0) - (raw?.tail.byteLength ?? 0)).toBe(
        Math.max(0, original.byteLength - limit),
      )
    }
    expect(result.stderr).toContain("\uFFFD")
  })

  // Ordinary output tests never exercise the separately owned duplex descriptor.
  it.each([0, 30])("keeps extra stdio bytes separate through EOF and a %ims later exit", async (delay) => {
    const observed = { stdout: [] as Uint8Array[], stderr: [] as Uint8Array[], extra: [] as Uint8Array[] }
    await using runner = createProcess({ inject: { log: silentLog } })
    const result = await runner.run({
      argv: [
        process.execPath,
        "-e",
        `
        import { closeSync, writeSync } from 'node:fs'
        if (Buffer.from(await Bun.stdin.bytes()).toString('hex') !== '0700fc') throw new Error('changed ordinary stdin')
        const reader = Bun.file(3).stream().getReader()
        const chunks = []
        let length = 0
        while (length < 4) {
          const next = await reader.read()
          if (next.done) throw new Error('incomplete greeting')
          chunks.push(next.value); length += next.value.byteLength
        }
        reader.releaseLock()
        if (Buffer.concat(chunks).toString('hex') !== '0100ff0a') throw new Error('changed greeting')
        writeSync(1, new Uint8Array([111, 0, 255]))
        writeSync(2, new Uint8Array([101, 0, 254]))
        writeSync(3, new Uint8Array([9, 0]))
        writeSync(3, new Uint8Array([254, 10]))
        closeSync(3)
        await Bun.sleep(${delay})
        writeSync(1, new Uint8Array([10]))
        process.exitCode = 7
      `,
      ],
      timeoutMs: 2_000,
      stdin: new Uint8Array([7, 0, 252]),
      onOutput: ({ stream, chunk }) => {
        observed[stream].push(chunk.slice())
      },
      extraStdio: {
        input: new Uint8Array([1, 0, 255, 10]),
        maxBytes: 4,
        onData: (chunk) => observed.extra.push(chunk.slice()),
      },
    })
    expect(result).toMatchObject({ exitCode: 7, timedOut: false, stalled: false, lastProgressBytes: 7 })
    expect(result.extraStdio).toEqual({
      bytes: new Uint8Array([9, 0, 254, 10]),
      totalBytes: 4,
      eof: true,
      inputBytesWritten: 4,
    })
    expect(Buffer.concat(observed.stdout).toString("hex")).toBe("6f00ff0a")
    expect(Buffer.concat(observed.stderr).toString("hex")).toBe("6500fe")
    expect(Buffer.concat(observed.extra).toString("hex")).toBe("0900fe0a")
  })

  it.each(["missing", "short-write", "read-error", "overflow", "write-pending"] as const)(
    "settles extra stdio %s without losing its available evidence",
    async (fault) => {
      const exited = Promise.withResolvers<number>()
      const kills: NodeJS.Signals[] = []
      const close = vi.fn()
      let reads = 0
      const spawn: Spawn = () => ({
        pid: 4242,
        stdout: bytes("ordinary"),
        stderr: bytes("diagnostic"),
        exited: fault === "write-pending" ? Promise.resolve(0) : exited.promise,
        signalCode: null,
        kill(signal = "SIGTERM") {
          kills.push(signal as NodeJS.Signals)
          exited.resolve(143)
        },
        ...(fault === "missing"
          ? {}
          : {
              extraStdio: {
                readable: () =>
                  new ReadableStream<Uint8Array>({
                    pull(controller) {
                      if (reads++ === 0) {
                        controller.enqueue(new Uint8Array(fault === "overflow" ? [1, 2, 3, 4, 5] : [1, 2]))
                      } else if (fault === "read-error") controller.error(new Error("descriptor read failed"))
                      else controller.close()
                    },
                  }),
                write: async (input: Uint8Array) =>
                  fault === "write-pending"
                    ? new Promise<number>(() => {})
                    : fault === "short-write"
                      ? 1
                      : input.byteLength,
                close,
              },
            }),
      })
      await using runner = createProcess({ inject: { spawn, log: silentLog }, killGraceMs: 10 })
      const result = await runner.run({
        argv: ["worker"],
        timeoutMs: 100,
        postExitDrainGraceMs: 10,
        extraStdio: { input: new Uint8Array([1, 2]), maxBytes: 4 },
      })
      expect(kills).toEqual([fault === "write-pending" ? "SIGKILL" : "SIGTERM"])
      expect(result).toMatchObject({ stdout: "ordinary", stderr: "diagnostic", timedOut: false })
      expect(result.extraStdio?.failure).toMatch(
        {
          missing: /requested.*descriptor 3.*missing/u,
          "short-write": /wrote 1 of 2/u,
          "read-error": /descriptor read failed/u,
          overflow: /exceeded.*4/u,
          "write-pending": /input write.*abandoned/u,
        }[fault],
      )
      if (fault === "overflow") {
        expect(result.extraStdio).toMatchObject({ bytes: new Uint8Array([1, 2, 3, 4]), totalBytes: 5 })
      }
      if (fault === "read-error") {
        expect(result.extraStdio).toMatchObject({ bytes: new Uint8Array([1, 2]), totalBytes: 2, eof: false })
      }
      if (fault === "short-write") expect(result.extraStdio?.inputBytesWritten).toBe(1)
      expect(close).toHaveBeenCalledTimes(fault === "missing" ? 0 : 1)
    },
  )

  it("resolves bare executables from the environment supplied to the child", async () => {
    const bin = await mkdtemp(join(tmpdir(), "yrd-process-path-"))
    try {
      const executable = join(bin, "fixture-command")
      await writeFile(executable, "#!/bin/sh\nprintf fixture-path")
      await chmod(executable, 0o755)
      await using process = createProcess({ env: { PATH: bin } })

      await expect(process.run({ argv: ["fixture-command"] })).resolves.toMatchObject({
        exitCode: 0,
        stdout: "fixture-path",
      })
    } finally {
      await rm(bin, { recursive: true, force: true })
    }
  })

  it("closes each process span with terminal outcome and measured duration", async () => {
    const entries: LogEvent[] = []
    const log = createLogger("yrd", [{ level: "trace" }, { write: (entry: LogEvent) => entries.push(entry) }])
    await using process = createProcess({
      env: { PATH: Bun.env.PATH },
      inject: { log },
    })

    await expect(process.run({ argv: ["printf", "ok"] })).resolves.toMatchObject({ exitCode: 0 })

    expect(entries).toContainEqual(
      expect.objectContaining({
        kind: "span",
        namespace: "yrd:process:run",
        props: expect.objectContaining({ outcome: "succeeded", durationMs: expect.any(Number) }),
      }),
    )
    log.end()
  })

  it("names the command, its exit code and its duration in the finished message", async () => {
    // Negative control: this line read exactly "Command finished." for every
    // process Yrd ran — a thousand identical rows whose subject, outcome and
    // cost lived only in the JSON payload. The message assertion below fails
    // against that rendering; the payload assertion holds under both, because
    // promoting a field into the headline must never move it out of `props`.
    const entries: LogEvent[] = []
    const log = createLogger("yrd", [{ level: "trace" }, { write: (entry: LogEvent) => entries.push(entry) }])
    await using process = createProcess({ env: { PATH: Bun.env.PATH }, inject: { log } })

    await expect(process.run({ argv: ["printf", "%s", "one two"] })).resolves.toMatchObject({ exitCode: 0 })

    const finished = entries.find(
      (entry): entry is Extract<LogEvent, { kind: "log" }> =>
        entry.kind === "log" && entry.namespace === "yrd:process" && entry.message.startsWith("Command finished"),
    )
    // `<duration>ms [<exit>] <command>`, with the word that needs quoting
    // quoted, so the row can be read back as the command that ran.
    expect(finished?.message).toMatch(/^Command finished \d+ms \[0\] printf %s "one two"$/u)
    expect(finished?.props).toEqual(
      expect.objectContaining({ argv: ["printf", "%s", "one two"], exitCode: 0, durationMs: expect.any(Number) }),
    )
    log.end()
  })

  it("runs argv directly and makes shell parsing explicit", async () => {
    await using process = createProcess({ env: { PATH: Bun.env.PATH, GIT_DIR: "leak", YRD_JOB: "leak" } })
    const direct = await process.run({ argv: ["printf", "%s", "$GIT_DIR;$(not-expanded)"] })
    const result = await process.run({
      argv: shellCommand('printf "%s:%s" "$GIT_DIR" "$YRD_JOB"; printf error >&2'),
    })
    const isolated = await process.run({
      argv: shellCommand('printf "%s:%s" "$GIT_DIR" "$YRD_JOB"'),
      env: { PATH: Bun.env.PATH, YRD_JOB: "job-1" },
    })

    expect(direct.stdout).toBe("$GIT_DIR;$(not-expanded)")
    expect(result).toMatchObject({ exitCode: 0, stdout: "leak:leak", stderr: "error", timedOut: false })
    expect(isolated.stdout).toBe(":job-1")
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    await expect(process.run({ argv: "printf unsafe" as never })).rejects.toThrow("argv")
    await expect(process.run({ argv: ["printf", "<%s>", ""] })).rejects.toThrow("non-empty")
    await expect(process.run({ argv: [""], emptyArguments: true })).rejects.toThrow("non-empty")
    expect((await process.run({ argv: ["printf", "<%s>", "", "b"], emptyArguments: true })).stdout).toBe("<><b>")
  })

  it("reports the spawned child PID before awaiting its exit", async () => {
    const exited = Promise.withResolvers<number>()
    const entries: string[] = []
    const spawn: Spawn = () => {
      entries.push("spawn")
      return {
        pid: 4242,
        stdout: bytes(""),
        stderr: bytes(""),
        exited: exited.promise,
        signalCode: null,
        kill() {},
      }
    }
    await using process = createProcess({ inject: { spawn } })

    const running = process.run({
      argv: ["worker"],
      onStart(pid) {
        entries.push(`start:${pid}`)
      },
    })
    try {
      await vi.waitFor(() => expect(entries).toEqual(["spawn", "start:4242"]))
    } finally {
      exited.resolve(0)
    }

    await expect(running).resolves.toMatchObject({ exitCode: 0 })
  })

  it("settles the child before propagating an onStart observer failure", async () => {
    const exited = Promise.withResolvers<number>()
    const kills: NodeJS.Signals[] = []
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes(""),
      stderr: bytes(""),
      exited: exited.promise,
      signalCode: "SIGTERM",
      kill(signal = "SIGTERM") {
        kills.push(signal as NodeJS.Signals)
        exited.resolve(143)
      },
    })
    await using process = createProcess({ inject: { spawn } })

    await expect(
      process.run({
        argv: ["worker"],
        onStart() {
          throw new Error("observer failed")
        },
      }),
    ).rejects.toThrow("observer failed")
    expect(kills).toEqual(["SIGTERM"])
  })

  it("owns timeout and cancellation through its Scope", async () => {
    await using process = createProcess({ env: { PATH: Bun.env.PATH } })
    const result = await process.run({ argv: shellCommand("sleep 10"), timeoutMs: 10 })

    expect(result.timedOut).toBe(true)
    expect(result.signal).not.toBeNull()
  })

  it("links an external cancellation signal to the child process", async () => {
    await using process = createProcess({ env: { PATH: Bun.env.PATH } })
    const controller = new AbortController()
    const running = process.run({ argv: shellCommand("sleep 10"), signal: controller.signal })
    controller.abort()

    const result = await running
    expect(result).toMatchObject({ timedOut: false })
    expect(result.signal).not.toBeNull()
  })

  it("settles active runs, including SIGKILL escalation, before close resolves", async () => {
    const kills: NodeJS.Signals[] = []
    const exited = Promise.withResolvers<number>()
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes(""),
      stderr: bytes(""),
      exited: exited.promise,
      signalCode: "SIGKILL",
      kill(signal = "SIGTERM") {
        kills.push(signal as NodeJS.Signals)
      },
    })
    const process = createProcess({ killGraceMs: 1, inject: { spawn } })
    const running = process.run({ argv: ["stubborn"] })
    let closed = false
    const close = process.close().then(() => {
      closed = true
    })
    try {
      await vi.waitFor(() => expect(kills).toEqual(["SIGTERM", "SIGKILL"]))
      expect(closed).toBe(false)
    } finally {
      exited.resolve(137)
    }

    await close
    expect(closed).toBe(true)
    await expect(running).resolves.toMatchObject({ exitCode: 137 })
  })

  it("refuses new work with a typed, classifiable failure once closed", async () => {
    const process = createProcess({ env: { PATH: Bun.env.PATH } })
    await process.close()

    const error = await process.run({ argv: ["printf", "ok"] }).then(
      () => undefined,
      (cause: unknown) => cause,
    )

    // Typed, not a bare Error: a caller racing this pool's own shutdown — the
    // habitant runner's mid-cycle recovery classifier chief among them — must
    // be able to recognize "the pool already closed" and stop cleanly instead
    // of treating an expected refusal as an unclassified, fatal fault
    // (2026-08-31 SIGINT teardown race, operator terminal).
    expect(failureEvent(error)).toMatchObject({ kind: "infrastructure", code: "process-closed" })
    expect((error as Error).message).toBe("yrd: Process is closed")
  })

  // Output VOLUME is not a correctness signal. This cap used to THROW, which
  // propagated out of run() and killed the long-lived queue runner: restarts 257
  // through 261 on 2026-08-28, four of them exit code 3, each losing whatever
  // check was in flight (`job-lost`). One verbose Vitest run took the merge queue
  // down for every seat. The cap now truncates and the command still finishes.
  it("truncates a flooding stream instead of killing the child, and keeps its real exit status", async () => {
    const killed: NodeJS.Signals[] = []
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("HEAD-abcdefghijklmnopqrstuvwxyz-TAIL"),
      stderr: bytes(""),
      exited: Promise.resolve(7),
      signalCode: null,
      kill(signal = "SIGTERM") {
        killed.push(signal as NodeJS.Signals)
      },
    })
    await using process = createProcess({ maxOutputBytes: 12, inject: { spawn, log: silentLog } })

    const result = await process.run({ argv: ["noisy"] })

    expect(result.exitCode).toBe(7)
    expect(killed).toEqual([])
    expect(result.stdout).toContain("HEAD-a")
    expect(result.stdout).toContain("z-TAIL")
    expect(result.stdout).not.toContain("jklmnopq")
  })

  it("states the dropped byte count in the output a reader sees", async () => {
    const output = "x".repeat(1000)
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes(output),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 100, inject: { spawn, log: silentLog } })

    const { stdout } = await process.run({ argv: ["noisy"] })

    expect(stdout).toContain("when an output observer is configured")
    expect(stdout).toContain("only if the caller saved and completed a raw-output sink")
    expect(stdout).not.toContain("artievent")

    // The arithmetic is checked against the bytes actually returned, not against
    // a number the notice asserts about itself: a drop notice that can disagree
    // with its own text is the silent truncation this whole change exists to
    // prevent (docs/principles.md § Fail Loud, Fail Now).
    const notice =
      /\n\n\[yrd: stdout truncated — (\d+) bytes dropped here\. The command wrote (\d+) bytes, past the (\d+)-byte capture limit, so only (\d+) bytes are kept[^\]]*\]\n\n/.exec(
        stdout,
      )
    expect(notice).not.toBeNull()
    const [, dropped, total, limit, kept] = notice as RegExpExecArray
    expect(Number(total)).toBe(1000)
    expect(Number(limit)).toBe(100)
    expect(Number(kept)).toBe(100)
    expect(Number(dropped)).toBe(900)
    expect(Number(dropped) + Number(kept)).toBe(Number(total))
    // Stripping the whole notice, blank lines included, must leave exactly the
    // retained bytes and nothing else.
    expect(stdout.replace(notice?.[0] as string, "")).toHaveLength(100)
  })

  it("reports the truncation as a structured log entry as well as in the text", async () => {
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("y".repeat(500)),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 40, inject: { spawn, log: silentLog } })

    const result = await process.run({ argv: ["noisy"] })

    expect(result.outputTruncation).toEqual([
      { stream: "stdout", totalBytes: 500, keptBytes: 40, droppedBytes: 460, limitBytes: 40 },
    ])
  })

  it("gives stdout and stderr independent budgets and reports each one", async () => {
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("o".repeat(300)),
      stderr: bytes("e".repeat(200)),
      exited: Promise.resolve(1),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 50, inject: { spawn, log: silentLog } })

    const result = await process.run({ argv: ["noisy"] })

    // Independent, not shared: a chatty stdout must not shrink the stderr
    // budget, because stderr is where the failure a reader needs usually is.
    expect(result.outputTruncation).toEqual([
      { stream: "stdout", totalBytes: 300, keptBytes: 50, droppedBytes: 250, limitBytes: 50 },
      { stream: "stderr", totalBytes: 200, keptBytes: 50, droppedBytes: 150, limitBytes: 50 },
    ])
    expect(result.stdout).toContain("stdout truncated")
    expect(result.stderr).toContain("stderr truncated")
  })

  it("leaves output at or under the limit byte-identical and unannotated", async () => {
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("exactly-32-bytes-of-plain-output"),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 32, inject: { spawn } })

    const result = await process.run({ argv: ["quiet"] })

    expect(result.stdout).toBe("exactly-32-bytes-of-plain-output")
    expect(result.outputTruncation).toBeUndefined()
    expect(result).not.toHaveProperty("rawOutput")
  })

  it("materializes wholly retained raw output only once while preserving decoded text", async () => {
    const original = new Uint8Array([97, 226, 134, 146, 255, 0, 98])
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(original.subarray(0, 3))
          controller.enqueue(original.subarray(3))
          controller.close()
        },
      }),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 64, inject: { spawn, log: silentLog } })
    const concat = Buffer.concat
    let materializedBytes = 0
    using copies = vi.spyOn(Buffer, "concat").mockImplementation((...args) => {
      const result = Reflect.apply(concat, Buffer, args)
      materializedBytes += result.byteLength
      return result
    })

    const result = await process.run({ argv: ["raw"], captureRawOutput: true })

    expect(result.stdout).toBe("a→\uFFFD\0b")
    expect(result.outputTruncation).toBeUndefined()
    expect(Array.from(result.rawOutput?.stdout.head ?? [])).toEqual(Array.from(original))
    expect(result.rawOutput?.stdout.tail.byteLength).toBe(0)
    expect(result.rawOutput?.stdout.totalBytes).toBe(original.byteLength)
    // The raw snapshot owns one copy; text decoding needs no second byte buffer.
    expect(materializedBytes).toBeLessThanOrEqual(original.byteLength)
  })

  it("hands every dropped byte to the output observer so the full stream survives elsewhere", async () => {
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("z".repeat(400)),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 20, inject: { spawn, log: silentLog } })

    let observed = 0
    const result = await process.run({
      argv: ["noisy"],
      onOutput: ({ chunk }) => {
        observed += chunk.byteLength
      },
    })

    // Callback delivery is measured here. Persistence belongs to the caller
    // and is not proved by merely supplying an observer.
    expect(observed).toBe(400)
    expect(result.outputTruncation?.[0]?.droppedBytes).toBe(380)
  })

  it("does not split a multi-byte code point across the truncation seam", async () => {
    // 3 bytes per arrow, and a 40-byte budget splits 20/20 — a boundary that
    // lands mid-character. A decoder handed half a code point emits U+FFFD,
    // which reads like corrupted program output rather than like a truncation.
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("→".repeat(100)),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 40, inject: { spawn, log: silentLog } })

    const result = await process.run({ argv: ["unicode"], captureRawOutput: true })

    expect(result.stdout).not.toContain("\uFFFD")
    const truncation = result.outputTruncation?.[0]
    expect(truncation?.totalBytes).toBe(300)
    // Surrendering the partial code points is itself counted as dropped, so the
    // arithmetic still closes exactly.
    expect((truncation?.keptBytes as number) + (truncation?.droppedBytes as number)).toBe(300)
    expect(truncation?.keptBytes).toBeLessThan(40)
    const original = new TextEncoder().encode("→".repeat(100))
    expect(Array.from(result.rawOutput?.stdout.head ?? [])).toEqual(Array.from(original.subarray(0, 20)))
    expect(Array.from(result.rawOutput?.stdout.tail ?? [])).toEqual(Array.from(original.subarray(280)))
    expect(result.rawOutput?.stdout.totalBytes).toBe(300)
  })

  it("escalates timed-out children from SIGTERM to SIGKILL after the grace period", async () => {
    const killed: NodeJS.Signals[] = []
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes(""),
      stderr: bytes(""),
      exited: new Promise((resolve) => setTimeout(() => resolve(137), 25)),
      signalCode: "SIGKILL",
      kill(signal = "SIGTERM") {
        killed.push(signal as NodeJS.Signals)
      },
    })
    await using process = createProcess({ killGraceMs: 1, inject: { spawn } })

    const result = await process.run({ argv: ["stubborn"], timeoutMs: 1 })

    expect(result.timedOut).toBe(true)
    expect(killed).toEqual(["SIGTERM", "SIGKILL"])
  })

  it("lets a real flooding child run to completion and reports its own exit code", async () => {
    await using process = createProcess({
      env: { PATH: Bun.env.PATH },
      maxOutputBytes: 2_000,
      inject: { log: silentLog },
    })

    const result = await process.run({
      argv: shellCommand("yes FLOODLINE | head -n 20000; exit 3"),
      timeoutMs: 30_000,
    })

    // Exit 3 is the code the queue runner itself died with while this cap threw.
    expect(result.exitCode).toBe(3)
    expect(result.timedOut).toBe(false)
    expect(result.stalled).not.toBe(true)
    expect(result.stdout).toContain("FLOODLINE")
    expect(result.stdout).toContain("bytes dropped here")
    const truncation = result.outputTruncation?.[0]
    expect(truncation?.stream).toBe("stdout")
    expect(truncation?.totalBytes).toBe(200_000)
    expect(truncation?.droppedBytes).toBeGreaterThan(190_000)
  })

  it("counts dropped bytes as progress so the stall detector cannot kill a flooding child", async () => {
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("f".repeat(5_000)),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 100, inject: { spawn, log: silentLog } })

    const result = await process.run({ argv: ["noisy"], noProgressTimeoutMs: 500 })

    // A flooding child is the MOST active kind there is. If the no-progress
    // lease were renewed only by bytes the window keeps, the stall detector
    // would terminate exactly the process this truncation exists to let finish —
    // the same outage wearing a different costume. The lease must see all 5000.
    expect(result.lastProgressBytes).toBe(5_000)
    expect(result.stalled).not.toBe(true)
    expect(result.verdict).toBe("EXITED")
  })

  it("streams stdout through onOutput without capture truncation when maxStdoutBytes is 0", async () => {
    const warnings: string[] = []
    const warnLog = {
      child: () => warnLog,
      warn: (message: string) => warnings.push(message),
    } as unknown as typeof silentLog
    const spawn: Spawn = () => ({
      pid: 4242,
      stdout: bytes("s".repeat(5_000)),
      stderr: bytes(""),
      exited: Promise.resolve(0),
      signalCode: null,
      kill() {},
    })
    await using process = createProcess({ maxOutputBytes: 100, inject: { spawn, log: warnLog } })

    let seen = 0
    const result = await process.run({
      argv: ["streamed"],
      maxStdoutBytes: 0,
      onOutput: ({ stream, chunk }) => {
        if (stream === "stdout") seen += chunk.byteLength
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("")
    expect(result.outputTruncation).toBeUndefined()
    expect(seen).toBe(5_000)
    expect(result.lastProgressBytes).toBe(5_000)
    expect(warnings).toEqual([])
    await expect(process.run({ argv: ["streamed"], maxStdoutBytes: 0 })).rejects.toThrow("maxStdoutBytes")
  })

  it("refuses work after close", async () => {
    const process = createProcess()
    await process.close()
    await expect(process.run({ argv: ["printf", "never"] })).rejects.toThrow("closed")
  })
})
