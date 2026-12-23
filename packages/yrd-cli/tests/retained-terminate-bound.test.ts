/**
 * @failure #42248: `yrd env retained --retire-expired` TERMed with no live GitSuper child logged
 *   `settling the GitSuper child before exit` and stayed alive past its settle bound until a second SIGTERM,
 *   without bounding `process.close()` or saying what it waited for.
 * @level l2 (real Bun subprocess + real SIGTERM for retainedEnvironments; bounded-settle contract for wedged close)
 * @consumer every caller that bounds a retained-store batch: `timeout`, Hab timers, Ctrl-C
 * @testonly none
 * @reach fs-walk <fixture-only: one temporary repository and retained store this test creates>
 */
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, expect, it } from "vitest"
import { safeRemoveSync } from "removely"
import { bindRetainedTermination } from "../src/env-commands.ts"

const ENV_COMMANDS = fileURLToPath(new URL("../src/env-commands.ts", import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: realpathSync(tmpdir()), allowMissing: true })
})

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "terminate test",
  GIT_AUTHOR_EMAIL: "terminate@yrd.test",
  GIT_COMMITTER_NAME: "terminate test",
  GIT_COMMITTER_EMAIL: "terminate@yrd.test",
  GIT_TERMINAL_PROMPT: "0",
}

function git(repo: string, ...args: readonly string[]): void {
  execFileSync("git", ["-C", repo, ...args], { env: GIT_ENV, stdio: "ignore" })
}

it("a retained batch TERMed with no live child exits on SIGTERM within its settle bound and names what it waited for", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-42248-")))
  roots.push(root)
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  git(work, "init", "--quiet", "--initial-branch=main")
  git(work, "config", "user.email", "terminate@yrd.test")
  git(work, "config", "user.name", "yrd")
  git(work, "commit", "--quiet", "--allow-empty", "-m", "initial")

  const retain = join(root, "retained-modules")
  mkdirSync(join(retain, "old"), { recursive: true })
  writeFileSync(
    join(retain, "old", "manifest.json"),
    JSON.stringify({ retainUntil: "2020-01-01T00:00:00Z", writerLocks: [], notCompared: [] }),
  )
  const artifacts = join(root, "proof")
  // Deterministic driver: the command reads `chunkSize` just before it starts the batch, when no child process is live,
  // and that read raises a real SIGTERM.
  const driver = join(root, "driver.ts")
  writeFileSync(
    driver,
    [
      `import { retainedEnvironments } from ${JSON.stringify(ENV_COMMANDS)}`,
      "let sent = false",
      "const code = await retainedEnvironments(",
      "  {",
      "    retireExpired: true,",
      `    retain: ${JSON.stringify(retain)},`,
      `    namespace: [${JSON.stringify(work)}],`,
      `    artifactDir: ${JSON.stringify(artifacts)},`,
      '    entry: ["old"],',
      "    json: true,",
      "    get chunkSize() {",
      "      if (!sent) process.kill(process.pid, 'SIGTERM')",
      "      sent = true",
      "      return undefined",
      "    },",
      "  },",
      "  {",
      `    cwd: ${JSON.stringify(work)},`,
      "    color: false,",
      "    localBranchProtections: null,",
      "    stdout: (text) => { process.stdout.write(text) },",
      "    stderr: (text) => { process.stderr.write(text) },",
      "  },",
      ")",
      "process.exit(code)",
      "",
    ].join("\n"),
  )

  const startedAt = Date.now()
  const cli = spawn("bun", [driver], { cwd: work, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] })
  let stderr = ""
  cli.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    cli.once("exit", (code, signal) => resolve({ code, signal })),
  )
  const elapsedMs = Date.now() - startedAt

  expect(result.signal, stderr).toBe("SIGTERM")
  expect(elapsedMs, stderr).toBeLessThan(10_000)
  expect(stderr).toContain("SIGTERM received; settling no live child process")
  expect(stderr).toContain("bound 20000 ms")
}, 20_000)

it("bounds the settle wait when process.close() hangs and names what it waited for", async () => {
  let handler: ((signal?: NodeJS.Signals) => void) | undefined
  const reraised: Array<NodeJS.Signals | undefined> = []
  let stderr = ""
  const off = bindRetainedTermination({
    retentionRoot: "/tmp/retained-modules",
    terminate: {
      on: (fn) => {
        handler = fn
        return () => {
          handler = undefined
        }
      },
      reraise: (signal) => {
        reraised.push(signal)
      },
    },
    close: () => new Promise<void>(() => {}),
    describeWaiting: () => "1 child process(es): pid 4242 (git -C /repo cat-file)",
    stderr: (text) => {
      stderr += text
    },
    settleBoundMs: 60,
  })
  try {
    const startedAt = Date.now()
    handler?.("SIGTERM")
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`reraise did not fire; stderr=${stderr}`)), 1_000)
      const poll = setInterval(() => {
        if (reraised.length > 0) {
          clearTimeout(deadline)
          clearInterval(poll)
          resolve()
        }
      }, 10)
    })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(reraised).toEqual(["SIGTERM"])
    expect(stderr).toContain("settling 1 child process(es): pid 4242 (git -C /repo cat-file) (bound 60 ms) before exit")
    expect(stderr).toContain(
      "settle bound (60 ms) expired waiting for 1 child process(es): pid 4242 (git -C /repo cat-file); re-raising SIGTERM",
    )
  } finally {
    off()
  }
})

it("clears the settle bound when process.close() finishes in time", async () => {
  let handler: ((signal?: NodeJS.Signals) => void) | undefined
  const reraised: Array<NodeJS.Signals | undefined> = []
  let stderr = ""
  const off = bindRetainedTermination({
    retentionRoot: "/tmp/retained-modules",
    terminate: {
      on: (fn) => {
        handler = fn
        return () => {
          handler = undefined
        }
      },
      reraise: (signal) => {
        reraised.push(signal)
      },
    },
    close: () => Promise.resolve(),
    describeWaiting: () => "no live child process (process owner close)",
    stderr: (text) => {
      stderr += text
    },
    settleBoundMs: 80,
  })
  try {
    handler?.("SIGTERM")
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(reraised).toEqual(["SIGTERM"])
    expect(stderr).toContain("settling no live child process (process owner close) (bound 80 ms) before exit")
    expect(stderr).not.toContain("settle bound (80 ms) expired")
  } finally {
    off()
  }
})
