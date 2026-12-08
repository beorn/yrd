/**
 * @failure An adapted Git process hides a truncated capture, so a consumer parses a hole in the output as a
 *          complete read (one oversized file bounces the queue with no machine-readable cause).
 * @level l1
 * @consumer @yrd/process
 * @reach fs-walk <fixture-only: one temporary repository this test creates and reads>
 */
import { describe, expect, test } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync, realpathSync, readFileSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLogger } from "loggily"
import { safeRemoveSync } from "removely"
import { shellQuote } from "git-super/shell-command"
import { selectedCustodyAdapters } from "git-super/worktree"
import { adaptProcessGit, gitTransportEnvironment } from "../src/git-super.ts"
import { createProcess } from "../src/index.ts"

const silentLog = createLogger("test", [{ level: "silent" }])

describe("adaptProcessGit", () => {
  /** @failure Local submit loses its no-lazy-fetch restriction when queue helper policy is rebuilt.
   * @level l1 @consumer native and supervised Git reads in a partial clone
   * Existing transport cases supply the restriction only in the per-call overlay, never caller defaults.
   */
  test("preserves only the literal read-only lazy-fetch restriction through policy rebuilding", async () => {
    const observed: {
      source: string | undefined
      overlay: string | undefined
      native: string | undefined
      adapted: string | undefined
    }[] = []
    for (const [sourceFlag, overlayFlag] of [
      ["1", undefined],
      ["1", "0"],
      ["0", "1"],
      ["0", "0"],
      ["true", "true"],
    ]) {
      const source = { YRD_GITHUB_CREDENTIAL_HELPER: "!queue-test-helper", GIT_NO_LAZY_FETCH: sourceFlag }
      const native = gitTransportEnvironment(source).GIT_NO_LAZY_FETCH
      let adapted: string | undefined
      const git = adaptProcessGit(
        {
          async run(request) {
            adapted = request.env?.GIT_NO_LAZY_FETCH
            return { exitCode: 0, signal: null, stdout: "", stderr: "", durationMs: 1, timedOut: false }
          },
        },
        { env: source },
      )
      await git.run({ repo: "/repo", args: ["rev-parse", "HEAD"], env: { GIT_NO_LAZY_FETCH: overlayFlag } })
      observed.push({ source: sourceFlag, overlay: overlayFlag, native, adapted })
    }
    expect(observed).toEqual([
      { source: "1", overlay: undefined, native: "1", adapted: "1" },
      { source: "1", overlay: "0", native: "1", adapted: "1" },
      { source: "0", overlay: "1", native: undefined, adapted: "1" },
      { source: "0", overlay: "0", native: undefined, adapted: undefined },
      { source: "true", overlay: "true", native: undefined, adapted: undefined },
    ])
    const ordinary = {
      GIT_NO_LAZY_FETCH: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "ordinary-helper",
    }
    expect(gitTransportEnvironment(ordinary)).toEqual(ordinary)
  })

  test("raises stdout capture only for complete worktree index and tree reads", async () => {
    const oid = "a".repeat(40)
    const fullReads = [
      ["ls-files", "--stage", "-z"],
      ["ls-tree", "-r", "-z", "HEAD"],
      ["ls-tree", "-r", "-z", "--full-tree", "HEAD"],
      ["ls-tree", "-r", "-z", "--full-tree", oid],
      ["-c", "core.hooksPath=/dev/null", "ls-tree", "-r", "-t", "-z", "--full-tree", oid],
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "protocol.allow=never",
        "ls-tree",
        "-r",
        "-t",
        "-z",
        "--full-tree",
        oid,
      ],
    ]
    const otherReads = [
      ["ls-files", "--stage", "-z", "--", "vendor"],
      ["ls-tree", "-r", "-z", "--full-tree", oid, "--", "vendor"],
      ["ls-tree", "-r", "-z", "--full-tree", "other-branch"],
      ["status", "--porcelain"],
    ]
    const limits: (number | undefined)[] = []
    const git = adaptProcessGit({
      async run(request) {
        limits.push(request.maxStdoutBytes)
        return { exitCode: 0, signal: null, stdout: "", stderr: "", durationMs: 1, timedOut: false }
      },
    })
    for (const args of [...fullReads, ...otherReads]) await git.run({ repo: "/repo", args })
    expect(limits).toEqual([...fullReads.map(() => 128 * 1024 * 1024), ...otherReads.map(() => undefined)])
  })

  test.each(["run", "stream"] as const)(
    "%s hands Process a whole-ms timeout when git-super's deadline leaves a fraction (#41781)",
    async (mode) => {
      const timeouts: (number | undefined)[] = []
      const git = adaptProcessGit({
        async run(request) {
          timeouts.push(request.timeoutMs)
          // Process's own check, as yrd-process/src/index.ts enforces it.
          if (request.timeoutMs !== undefined && (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1)) {
            throw new RangeError("yrd: Process timeoutMs must be a positive integer")
          }
          return { exitCode: 0, signal: null, stdout: "", stderr: "", durationMs: 1, timedOut: false }
        },
      })
      const request = { repo: "/repo", args: ["for-each-ref"], timeoutMs: 1234.56 }
      if (mode === "run") {
        await expect(git.run(request)).resolves.toMatchObject({ code: 0 })
      } else {
        if (git.stream === undefined) throw new Error("adaptProcessGit must provide streamed Git reads")
        const stream = git.stream(request)
        for await (const _line of stream.lines) {
          /* drain before settlement */
        }
        expect(await stream.outcome).toMatchObject({ code: 0 })
      }
      expect(timeouts).toEqual([1235])
    },
  )

  /**
   * #41781 (@cto edcbfc6d, @dev/fixer e3d200b9): the custody gate one step past gate 4 reads through git-super's
   * selectedCustodyAdapters (componentHeads' own run), whose budget is a deadline minus a clock. A fractional deadline
   * there reached the real Process as a fraction and died "must be a positive integer"; through this door it runs.
   */
  test("a custody read through selectedCustodyAdapters with a fractional deadline runs under the real Process (#41781)", async () => {
    const root = await mkdtemp(join(tmpdir(), "yrd-41781-custody-"))
    try {
      execFileSync("git", ["-C", root, "init", "-q"], { stdio: "pipe" })
      execFileSync(
        "git",
        ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c"],
        { stdio: "pipe" },
      )
      const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
      await using child = createProcess({ inject: { log: silentLog } })
      const adapters = selectedCustodyAdapters(
        adaptProcessGit(child),
        root,
        process.env,
        undefined,
        Date.now() + 60_000.7,
      )
      const read = await adapters.run(["rev-parse", "HEAD"], { timeoutMs: 30_000.25 })
      expect(read.stderr).not.toContain("must be a positive integer")
      expect(read.code, read.stderr).toBe(0)
      expect(read.stdout.trim()).toBe(head)
    } finally {
      safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
    }
  })

  test.each([0, -5, Number.POSITIVE_INFINITY, Number.NaN])(
    "a spent or unbounded timeout (%s ms) is refused by name and starts no process, for run and stream (#41781)",
    async (timeoutMs) => {
      let started = 0
      const git = adaptProcessGit({
        async run() {
          started += 1
          return { exitCode: 0, signal: null, stdout: "", stderr: "", durationMs: 1, timedOut: false }
        },
      })
      const request = { repo: "/repo", args: ["for-each-ref"], timeoutMs }
      await expect(git.run(request)).rejects.toThrow(/a spent or unbounded deadline is refused before the call/u)
      if (git.stream === undefined) throw new Error("adaptProcessGit must provide streamed Git reads")
      const stream = git.stream
      expect(() => stream(request)).toThrow(/a spent or unbounded deadline is refused before the call/u)
      expect(started).toBe(0)
    },
  )

  test.each(["run", "stream"] as const)(
    "%s preserves the selected executable and transport policy while scrubbing repository routing",
    async (mode) => {
      const asyncRequests: unknown[] = []
      const transport = {
        GIT_SSH_COMMAND: "false",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: "",
        GIT_CONFIG_KEY_1: "credential.helper",
        GIT_CONFIG_VALUE_1: "!queue-test-helper",
      }
      const git = adaptProcessGit(
        {
          async run(request) {
            asyncRequests.push(request)
            return { exitCode: 0, signal: null, stdout: "async\n", stderr: "", durationMs: 1, timedOut: false }
          },
        },
        {
          executable: "/selected/git",
          env: {
            GIT_DIR: "/wrong",
            GIT_WORK_TREE: "/wrong",
            KEEP: "yes",
            YRD_GITHUB_CREDENTIAL_HELPER: "!queue-test-helper",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "credential.helper",
            GIT_CONFIG_VALUE_0: "!inherited-helper",
            SSH_AUTH_SOCK: "/inherited/agent",
            GH_TOKEN: "synthetic-inherited-token",
          },
          timeoutMs: 321,
        },
      )

      const request = {
        repo: "/repo",
        args: ["status"],
        env: { EXTRA: "async", GIT_INDEX_FILE: "/owned/index", GIT_NO_LAZY_FETCH: "1" },
      }
      if (mode === "run") {
        await expect(git.run(request)).resolves.toMatchObject({ code: 0, stdout: "async\n" })
      } else {
        if (git.stream === undefined) throw new Error("adaptProcessGit must provide streamed Git reads")
        const stream = git.stream(request)
        for await (const _line of stream.lines) {
          /* drain before settlement */
        }
        expect(await stream.outcome).toMatchObject({ code: 0 })
      }

      expect(asyncRequests).toEqual([
        expect.objectContaining({
          argv: ["/selected/git", "-C", "/repo", "status"],
          cwd: "/repo",
          timeoutMs: 321,
          env: expect.objectContaining({
            ...transport,
            KEEP: "yes",
            EXTRA: "async",
            GIT_INDEX_FILE: "/owned/index",
            GIT_NO_LAZY_FETCH: "1",
            GIT_TERMINAL_PROMPT: "0",
            LC_ALL: "C",
            TZ: "UTC",
          }),
        }),
      ])
      expect(asyncRequests).not.toEqual([
        expect.objectContaining({ env: expect.objectContaining({ GIT_DIR: "/wrong" }) }),
      ])
      for (const key of ["GIT_WORK_TREE", "SSH_AUTH_SOCK", "GH_TOKEN"]) {
        expect(asyncRequests).not.toEqual([
          expect.objectContaining({ env: expect.objectContaining({ [key]: expect.any(String) }) }),
        ])
      }
    },
  )

  test("real Git uses only the declared helper and refuses without inherited auth when it fails", async () => {
    const root = realpathSync(await mkdtemp(join(tmpdir(), "yrd-credential-")))
    const trap = join(root, "inherited-helper-ran")
    const requests = join(root, "requests")
    const helper = `!f() { test -z "$SSH_AUTH_SOCK$GH_TOKEN$GITHUB_TOKEN" || exit 97; cat >> ${shellQuote(requests)}; printf 'username=x-access-token\\npassword=queue-fixture\\n'; }; f`
    const inherited = `!f() { touch ${shellQuote(trap)}; printf 'username=operator\\npassword=inherited-fixture\\n'; }; f`
    const cli = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" })
    try {
      cli("init", "--quiet")
      cli("config", "credential.helper", inherited)
      cli("config", "credential.https://github.com/beorn/root.git.helper", inherited)
      cli("config", "core.sshCommand", `touch ${shellQuote(trap)}`)
      cli(
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@invalid.test",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "seed",
      )
      await writeFile(join(root, "global-config"), `[credential]\n\thelper = ${inherited}\n`)
      const source = {
        ...process.env,
        HOME: root,
        GIT_CONFIG_GLOBAL: join(root, "global-config"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: inherited,
        SSH_AUTH_SOCK: "/synthetic/operator-agent",
        GH_TOKEN: "synthetic-gh-token",
        GITHUB_TOKEN: "synthetic-github-token",
        YRD_GITHUB_CREDENTIAL_HELPER: helper,
      }
      await using child = createProcess({ inject: { log: silentLog } })
      const request = {
        repo: root,
        args: ["credential", "fill"],
        stdin: "protocol=https\nhost=github.com\npath=beorn/root.git\n\n",
      }
      const answered = await adaptProcessGit(child, { env: source }).run(request)
      expect(answered.code).toBe(0)
      expect(answered.stdout).toContain("password=queue-fixture\n")
      expect(readFileSync(requests, "utf8")).toContain("path=beorn/root.git\n")
      expect(existsSync(trap)).toBe(false)

      const ssh = await adaptProcessGit(child, { env: source }).run({
        repo: root,
        args: ["ls-remote", "ssh://unreachable.invalid/repo"],
      })
      expect(ssh.code).not.toBe(0)
      expect(ssh.stderr).toContain("transport 'ssh' not allowed")
      expect(existsSync(trap)).toBe(false)

      const refused = await adaptProcessGit(child, {
        env: { ...source, YRD_GITHUB_CREDENTIAL_HELPER: "!exit 1" },
      }).run(request)
      expect(refused.code).not.toBe(0)
      expect(refused.stdout).not.toContain("password=")
      expect(refused.stderr).toContain("terminal prompts disabled")
      expect(existsSync(trap)).toBe(false)

      // A credential query alone does not prove a push will fail before it can
      // prompt. This loopback server challenges the real Git HTTP transport.
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response("authentication required", {
            status: 401,
            headers: { "WWW-Authenticate": 'Basic realm="yrd-fixture"' },
          }),
      })
      try {
        for (const [command, diagnostic] of [
          [join(root, "missing-helper"), "missing-helper"],
          ["!printf 'quit=1\\n'; exit 1", "told us to quit"],
        ]) {
          const failedPush = await adaptProcessGit(child, {
            env: { ...source, YRD_GITHUB_CREDENTIAL_HELPER: command },
            timeoutMs: 5000,
          }).run({
            repo: root,
            args: ["push", "--dry-run", `http://127.0.0.1:${server.port}/beorn/root.git`, "HEAD:refs/heads/test"],
          })
          expect(failedPush.code).not.toBe(0)
          expect(failedPush.timedOut).not.toBe(true)
          expect(failedPush.stderr).toContain(diagnostic)
          expect(existsSync(trap)).toBe(false)
        }
      } finally {
        await server.stop(true)
      }
    } finally {
      safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
    }
  })

  /** @failure A public remote answers anonymously before the selected queue helper is consulted.
   * @level l1 @consumer queue reads of public repositories
   * The existing HTTP fixture challenges with 401, so it cannot prove credentials accompany the first request.
   */
  test("authenticates the first HTTP request even when the remote never challenges", async () => {
    const root = realpathSync(await mkdtemp(join(tmpdir(), "yrd-proactive-auth-")))
    const helperCalls = join(root, "helper-calls")
    const received: { path: string; authorization: string | null; helperCalled: boolean }[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        received.push({
          path,
          authorization: request.headers.get("Authorization"),
          helperCalled: existsSync(helperCalls),
        })
        // A public dumb-HTTP repository: both reads succeed without an auth challenge.
        return new Response(path.endsWith("/HEAD") ? "ref: refs/heads/main\n" : "", {
          headers: { "Content-Type": "text/plain" },
        })
      },
    })
    try {
      execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "pipe" })
      execFileSync("git", ["-C", root, "config", "http.emptyAuth", "true"], { stdio: "pipe" })
      const helper = `!f() { printf 'operation=%s\\n' "$1" >> ${shellQuote(helperCalls)}; cat >> ${shellQuote(helperCalls)}; if test "$1" = get; then printf 'username=x-access-token\\npassword=public-fixture\\n'; fi; }; f`
      await using child = createProcess({ inject: { log: silentLog } })
      const source = { ...process.env, YRD_GITHUB_CREDENTIAL_HELPER: helper }
      const request = {
        repo: root,
        args: ["ls-remote", `http://127.0.0.1:${server.port}/beorn/public.git`],
      }
      const result = await adaptProcessGit(child, { env: source, timeoutMs: 5000 }).run(request)
      expect(result.code, result.stderr).toBe(0)
      expect(received.length).toBeGreaterThan(0)
      expect(received[0]).toEqual({
        path: "/beorn/public.git/info/refs",
        authorization: `Basic ${Buffer.from("x-access-token:public-fixture").toString("base64")}`,
        helperCalled: true,
      })
      expect(readFileSync(helperCalls, "utf8")).toContain("operation=get\n")
      expect(readFileSync(helperCalls, "utf8")).toContain("path=beorn/public.git\n")

      received.length = 0
      const refused = await adaptProcessGit(child, {
        env: { ...source, YRD_GITHUB_CREDENTIAL_HELPER: "!printf 'quit=1\\n'; exit 1" },
        timeoutMs: 5000,
      }).run(request)
      expect(refused.code).not.toBe(0)
      expect(refused.stderr).toContain("told us to quit")
      expect(received).toEqual([])
    } finally {
      await server.stop(true)
      safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
    }
  })

  // 24669: past maxOutputBytes the capture keeps a head and a tail and lets the child exit 0, so the
  // adapter must hand its consumer a failure it already reads. A consumer that checks only the text
  // notice still parses a hole in the middle of stdout as a complete read.
  test("reports a truncated capture as a failure naming the command and the cap (24669)", async () => {
    const root = await mkdtemp(join(tmpdir(), "adapt-truncation-"))
    const cli = (...args: readonly string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" })
    try {
      cli("init", "--quiet")
      for (let index = 0; index < 80; index += 1) {
        await writeFile(join(root, `file-${String(index)}-${"x".repeat(40)}`), "x\n")
      }
      cli("add", "-A")
      cli("-c", "user.email=test@main.hh.invalid", "-c", "user.name=test", "commit", "--quiet", "-m", "seed")
      const args = ["ls-tree", "-r", "-z", "HEAD", "--", "."]
      const written = execFileSync("git", ["-C", root, ...args], { stdio: "pipe" }).byteLength
      const limit = 1024
      expect(written, "the fixture must write past the cap for the row to mean anything").toBeGreaterThan(limit)

      // The truncation warn is this fixture's own, so it owns the logger that emits it
      // instead of leaking a WARN into the run.
      await using process = createProcess({ maxOutputBytes: limit, inject: { log: silentLog } })
      const result = await adaptProcessGit(process).run({ repo: root, args })

      expect(result.code).toBe(0)
      expect(result.failure, "a truncated capture must never read as a complete one").toBeDefined()
      expect(result.failure).toContain("truncated")
      expect(result.failure).toContain(String(limit))
      expect(result.failure).toContain("ls-tree")
    } finally {
      safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
    }
  })
})
