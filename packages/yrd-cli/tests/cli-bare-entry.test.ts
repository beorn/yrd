/**
 * @failure A seat runs the bare `yrd` on its PATH instead of the host's launcher. The command ends on refused GitHub
 * access or on the missing git-super and doesn't say what to run, or names a form that refuses again (48129).
 * @level l2 (`runYrdProcess` against a real checkout and the queue's own copy; a real shell runs the printed command)
 * @consumer every seat in a folder whose own Git may not reach GitHub
 * @reach fs-walk <fixture-only: a checkout, a queue's copy and a host with a launcher, under a temporary root>
 * @testonly none
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { runYrdProcess } from "../src/cli.ts"
import type { YrdCliIO } from "../src/types.ts"
import { capture } from "./support/capture.ts"
import { markQueueServed } from "./support/yrd-entry.ts"

const roots: string[] = []
beforeEach(() => {
  for (const name of ["YRD_GIT_SUPER_BIN", "YRD_GIT_SUPER_SHA", "YRD_WORKDIR"]) vi.stubEnv(name, undefined)
})
afterEach(() => vi.unstubAllEnvs())
afterAll(() => {
  // raw-delete-allow: this file's own mkdtemp fixture roots, as cli-drop-standalone-checkout.test.ts cleans its own
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const ORIGIN = "https://github.com/example/checkout.git"
const REFUSING = '[url "github-refused-use-yrd-or-hallo-app://"]\n\tinsteadOf = https://github.com/\n'
const REASON = 'it\'s $HOME, "quoted"\nand `a second line`'

/** A checkout and its queue's copy, a seat's Git that may not reach GitHub, and a host whose launcher says what it got. */
async function world(launcher: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-bare-entry-")))
  roots.push(root)
  const host = join(root, "host")
  const checkout = join(root, "it's a checkout")
  const queue = join(root, "queues/github.com/example/checkout~main")
  for (const repo of [host, checkout]) await gitIn(root)(["init", "--quiet", "--initial-branch=main", repo])
  await gitIn(host)(["config", "--local", "yrd.workdir", join(root, "queues")])
  mkdirSync(join(host, "tools"))
  if (launcher) {
    const says = "{ cwd: process.cwd(), workdir: process.env.YRD_WORKDIR, argv: process.argv.slice(2) }"
    writeFileSync(join(host, "tools", "yrd-runtime.mjs"), `console.log(JSON.stringify(${says}))\n`)
  }
  writeFileSync(join(root, "seat.gitconfig"), REFUSING)
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "seat.gitconfig"))
  const git = gitIn(checkout)
  await git(["config", "user.name", "yrd test"])
  await git(["config", "user.email", "yrd@test.invalid"])
  writeFileSync(join(checkout, ".yrd.yml"), 'verdict-paths: ["deploy/**"]\n')
  await git(["add", ".yrd.yml"])
  await git(["commit", "--quiet", "-m", "main"])
  markQueueServed(queue)
  await gitIn(root)(["clone", "--quiet", checkout, join(queue, "repo")])
  await git(["switch", "--quiet", "-c", "task/change"])
  await git(["commit", "--quiet", "--allow-empty", "-m", "a change"])
  await git(["remote", "add", "origin", ORIGIN])
  await git(["update-ref", "refs/remotes/origin/main", "main"])
  await git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
  await gitIn(join(queue, "repo"))(["remote", "set-url", "origin", ORIGIN])
  const tip = (await git(["rev-parse", "HEAD"])).trim()
  const run = async (argv: readonly string[], io: Partial<YrdCliIO> = {}) => {
    const observed = capture(checkout)
    const code = await runYrdProcess(["bun", "yrd", ...argv], { ...observed.io, ownLocation: host, ...io })
    return { code, said: observed.stderr() + observed.stdout() }
  }
  return { root, checkout, tip, run }
}

const SIGN_IN = "person:fixture-secret@"
const withdraw = ["withdraw", "task/change", "--submitter", "fixture", "--reason", REASON]

it.each(["withdraw", "drop", "submit"] as const)(
  "a bare %s that only the launcher can do prints the call that works, and a shell runs it as printed",
  async (command) => {
    const { root, checkout, tip, run } = await world(true)
    const workdir = command === "drop" ? join(root, "queues") : undefined
    vi.stubEnv("YRD_WORKDIR", workdir)
    const argv = {
      withdraw: [...withdraw, "--queue", `https://${SIGN_IN}github.com/example/checkout.git#main`],
      drop: ["drop", "task/change", "--local", "--tip", tip, "--submitter", "fixture", "--reason", REASON],
      submit: ["submit", "task/change", "--submitter", "fixture", "--dry-run"],
    }[command]
    const { code, said } = await run(argv)
    expect(code, said).toBe(2)
    expect(said).toMatch(
      command === "submit"
        ? /no frozen git-super selection/u
        : /refused: git fetch origin \["refs\/heads\/main".+ in .+/u,
    )
    const printed = said.split("The same call with the launcher:\n")[1] ?? "exit 9"
    vi.stubEnv("YRD_WORKDIR", undefined)
    const shell = spawnSync("sh", ["-c", printed], { cwd: root, encoding: "utf8", env: process.env })
    expect(shell.status, said + shell.stderr).toBe(0)
    const without = argv.map((part) => part.replace(SIGN_IN, ""))
    expect(JSON.parse(shell.stdout)).toEqual({ cwd: checkout, workdir, argv: ["yrd", ...without] })
    expect(said).not.toContain(SIGN_IN)
  },
)

it("adds nothing when the launcher started it, when there is no launcher, or when the failure is another one", async () => {
  const { run } = await world(true)
  const launched = await run(withdraw, { formatYrdCommand: () => "the launcher's own" })
  const alone = await (await world(false)).run(withdraw)
  const other = await run(["submit", "main", "--submitter", "fixture"])
  for (const { code, said } of [launched, alone, other]) {
    expect(code, said).toBe(2)
    expect(said).not.toContain("with the launcher")
  }
  expect(launched.said).toContain("refused: git fetch origin")
  expect(alone.said).toContain("refused: git fetch origin")
  expect(other.said).not.toContain("refused: git")
})
