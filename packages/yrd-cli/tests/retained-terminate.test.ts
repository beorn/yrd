/**
 * @failure #35047: a TERM to `yrd env retained --retire-expired` killed the CLI but left its GitSuper retire-batch
 *   child (a detached process-group leader) running, so it kept writing evidence after the caller's deadline
 *   (2026-11-19, twice: once under `timeout`, once under a process-group kill of the CLI).
 * @level l2 (a real yrd CLI process, a real child and grandchild tree, real signals)
 * @consumer every caller that bounds a retained-store batch: a seat's `timeout`, a supervisor's stop, Ctrl-C.
 * @testonly none
 * @reach fs-walk <fixture-only: temporary repositories, retained stores and descendant-process evidence>
 */
import { spawn, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, expect, it } from "vitest"
import { runCli as runGitSuper } from "git-super/cli"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const roots: string[] = []
const spawned: number[] = []
afterAll(() => {
  // Positive-control cleanup only: a failing run must not leave its fixture tree behind.
  for (const pid of spawned) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // silent-fallback-allow: ESRCH means cleanup already reached the asserted dead state.
    }
  }
  // raw-delete-allow: only this file's mkdtemp fixture roots, after all spawned children were settled.
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as { code?: string }).code === "ESRCH") return false
    throw error
  }
}

async function until(what: string, ok: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function fixture(): Promise<
  Readonly<{ work: string; retain: string; entry: string; proof: string; pids: string; beat: string }>
> {
  const root = mkdtempSync(join(tmpdir(), "yrd-retained-terminate-"))
  roots.push(root)
  const work = join(root, "work")
  const git = gitIn(root)
  await git(["init", "--quiet", "--initial-branch=main", work])
  const inWork = gitIn(work)
  await inWork(["config", "user.email", "terminate@yrd.test"])
  await inWork(["config", "user.name", "yrd"])
  await inWork(["commit", "--quiet", "--allow-empty", "-m", "initial"])
  const dependency = join(root, "dependency")
  await git(["init", "--quiet", "--initial-branch=main", dependency])
  await gitIn(dependency)([
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@yrd.test",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "dependency",
  ])
  await inWork(["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", dependency, "vendor/dep"])
  await inWork(["commit", "--quiet", "-am", "component"])
  const retain = join(root, "retained-modules")
  const linked = join(root, "linked")
  let diagnostics = ""
  const output = {
    write: (value: string) => {
      diagnostics += value
    },
  }
  expect(await runGitSuper(["--repo", work, "worktree", "add", linked, "HEAD"], output, output), diagnostics).toBe(0)
  expect(
    await runGitSuper(["--repo", work, "worktree", "remove", linked, "--retain", retain], output, output),
    diagnostics,
  ).toBe(0)
  const entries = readdirSync(retain)
  expect(entries).toHaveLength(1)
  const entry = entries[0] as string
  const manifestPath = join(retain, entry, "manifest.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`retained fixture manifest is not an object: ${manifestPath}`)
  }
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, retainUntil: "2020-01-01T00:00:00Z" }))
  for (const store of [join(work, ".git"), join(work, ".git", "modules", "vendor", "dep"), join(dependency, ".git")]) {
    mkdirSync(join(store, "yrd-worktree-mutations"), { recursive: true })
    writeFileSync(join(store, "yrd-worktree-mutations", "writer.lock"), "")
  }
  const pids = join(root, "pids")
  const beat = join(root, "beat")
  // The retained CLI now invokes GitSuper in-process. Its selected Git child reads a real retained store and starts
  // a TERM-ignoring grandchild; only the same Process owner's group settlement can end the whole tree.
  const wrapper = join(root, "git-wrapper.sh")
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      `case " $* " in *${JSON.stringify(retain)}/*)`,
      `  echo "child $$" >> ${JSON.stringify(pids)}`,
      `  sh -c 'trap "" TERM; echo "grandchild $$" >> ${pids}; while :; do echo g >> ${beat}; sleep 0.1; done' &`,
      `  while :; do echo c >> ${JSON.stringify(beat)}; sleep 0.1; done ;;`,
      "esac",
      'exec git "$@"',
      "",
    ].join("\n"),
  )
  chmodSync(wrapper, 0o755)
  await inWork(["config", "--local", "yrd.git", JSON.stringify({ executable: wrapper, contract: "native" })])
  const cliEntry = join(root, "yrd-entry.ts")
  writeFileSync(cliEntry, `import { runYrdExecutable } from ${JSON.stringify(CLI)}\nawait runYrdExecutable({})\n`)
  return { work, retain, entry, proof: join(root, "proof"), pids, beat }
}

function startRetained(w: Awaited<ReturnType<typeof fixture>>): ChildProcess {
  const entry = join(dirname(w.work), "yrd-entry.ts")
  const cli = spawn(
    "bun",
    [
      entry,
      "env",
      "retained",
      "--retire-expired",
      "--retain",
      w.retain,
      "--namespace",
      dirname(w.work),
      "--artifact-dir",
      w.proof,
      "--entry",
      w.entry,
      "--json",
    ],
    { cwd: w.work, stdio: ["ignore", "pipe", "pipe"] },
  )
  if (cli.pid !== undefined) spawned.push(cli.pid)
  return cli
}

function treePids(path: string): Map<string, number> {
  const rows = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []
  return new Map(rows.filter(Boolean).map((row) => [row.split(" ")[0] as string, Number(row.split(" ")[1])]))
}

it("a TERM to the retained CLI settles its retire-batch child and TERM-ignoring grandchild before the CLI dies", async () => {
  const w = await fixture()
  const cli = startRetained(w)
  let stderr = ""
  cli.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    cli.once("exit", (code, signal) => resolve({ code, signal })),
  )

  // Positive control: the whole tree is live and writing before the signal.
  await until("the batch child and grandchild to start", () => treePids(w.pids).size === 2, 30_000)
  const tree = treePids(w.pids)
  const child = tree.get("child") as number
  const grandchild = tree.get("grandchild") as number
  spawned.push(child, grandchild)
  expect(alive(child) && alive(grandchild)).toBe(true)
  const before = statSync(w.beat).size
  await until("evidence to grow", () => statSync(w.beat).size > before, 5_000)

  cli.kill("SIGTERM")
  const { signal } = await exited

  // The CLI died OF the signal, after the owner's settlement: nothing in its tree survives, and the evidence stops.
  expect(signal, stderr).toBe("SIGTERM")
  expect({ child: alive(child), grandchild: alive(grandchild) }).toEqual({ child: false, grandchild: false })
  expect(stderr).toContain("SIGTERM received; settling the GitSuper child before exit")
  const settled = statSync(w.beat).size
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(statSync(w.beat).size).toBe(settled)
}, 60_000)
