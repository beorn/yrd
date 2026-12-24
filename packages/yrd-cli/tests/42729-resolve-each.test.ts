/**
 * @failure  #42729: `yrd env open --issue` compared every recorded branch key with the requested issue through one
 *           `resolve` child per key: about 136 km children at about 2 s each on every first open, most of the km-worker
 *           CPU on hab1 at 99% (@dev/12, #42715). With `resolve-each` declared, those keys are read in one batched
 *           child and every comparison answers exactly as the per-key reads did (@cto e72713ca).
 * @level    l2 (temporary real Git repositories and real provider processes)
 * @testonly none
 * @consumer yrd env open's branch scan (env-commands.ts implicitIssueName), through the issue comparer's prime
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterAll, describe, expect, it } from "vitest"
import { issueComparer, namesNoBead } from "../src/issue-sameness.ts"

const TMP = realpathSync(tmpdir())
const roots: string[] = []

afterAll(() => {
  for (const root of roots) safeRemoveSync(root, { within: TMP, allowedRoots: [TMP], allowMissing: true })
})

const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
}

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: GIT_ENV, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} in ${cwd}: ${result.stderr.toString()}`)
}

/**
 * One provider for both verbs. `26585`, `#26585` and `@hh/tooling/26585-proof` are one issue; any raw containing `gone`
 * fits no item, as km says it; `twice` fits two; everything else is another issue. Each child logs its verb and raws.
 */
const PROVIDER = `
const [verb, operand] = process.argv.slice(2)
const log = process.env.CALLS
const answer = (raw) => {
  if (raw.includes("gone")) return { raw, error: "no item matches path " + JSON.stringify(raw) }
  if (raw === "@hh/inbox/no-number by-hand") return { raw, error: 'no item matches "by-hand"' }
  if (raw === "twice") return { raw, error: 'ambiguous item locator "twice" (2 matches: @a/twice.md, @b/twice.md)' }
  if (raw === "26585" || raw === "#26585" || raw === "@hh/tooling/26585-proof") return { raw, keys: ["k-26585"] }
  return { raw, keys: ["k-" + raw.replace(/[^0-9a-z]/giu, "")] }
}
require("node:fs").appendFileSync(log, verb + "\\t" + operand.split("\\n").length + "\\n")
if (verb === "resolve") {
  const one = answer(operand)
  if ("error" in one) { process.stderr.write(one.error + "\\n"); process.exit(1) }
  process.stdout.write(JSON.stringify({ keys: one.keys }) + "\\n")
} else {
  const delay = Number(process.env.EACH_DELAY_MS)
  if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
  process.stdout.write(JSON.stringify({ entries: operand.split("\\n").filter((l) => l.trim() !== "").map(answer) }) + "\\n")
}
`

function project(declareEach: boolean, eachDelayMs = 0): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-42729-")))
  roots.push(root)
  git(root, "init", "--quiet", "-b", "main")
  const provider = join(root, "provider.cjs")
  writeFileSync(provider, PROVIDER)
  const node = process.execPath
  const verbs: Record<string, string[]> = {
    resolve: ["env", `CALLS=${join(root, ".calls")}`, node, provider, "resolve", "<raw>"],
    ...(declareEach
      ? {
          "resolve-each": [
            "env",
            `CALLS=${join(root, ".calls")}`,
            `EACH_DELAY_MS=${eachDelayMs}`,
            node,
            provider,
            "each",
            "<raws>",
          ],
        }
      : {}),
  }
  writeFileSync(join(root, "issues.yml"), JSON.stringify(verbs))
  git(root, "add", ".")
  git(root, "commit", "--quiet", "-m", "project")
  return root
}

const calls = (root: string): string[] =>
  existsSync(join(root, ".calls")) ? readFileSync(join(root, ".calls"), "utf8").split("\n").filter(Boolean) : []

/**
 * 136 unrelated recorded keys, one alias spelling of the issue, one path that names nothing, one name of two pages,
 * one page without a number beside a word that fits nothing.
 */
const RECORDED = [
  ...Array.from({ length: 136 }, (_, i) => `@hh/x/${40001 + i}-other`),
  "@hh/tooling/26585-proof",
  "@hh/old/gone-path",
  "twice",
  "@hh/inbox/no-number by-hand",
]

/**
 * The per-key reads spawn one provider child per key, about 70 ms each, so the per-key side compares one key of each
 * answer shape (another issue, the issue's alias, a missing path) rather than all 137: two full per-key scans took
 * about 20 s and timed out at 30 s under the 12-09 nightly's load (@dev/fixer 23cdb15e). The batched side keeps all 137.
 */
const SAMPLE = ["@hh/x/40001-other", "@hh/tooling/26585-proof", "@hh/old/gone-path"]

async function scan(root: string, keys: readonly string[] = RECORDED) {
  const comparer = issueComparer({ projectRoot: root, cwd: root, stderr: () => {} })
  // The branch scan's own order: prime when the comparer offers it, then compare every recorded key.
  await comparer.prime?.(["26585", ...keys])
  const answers = new Map<string, Awaited<ReturnType<typeof comparer.forBranchOpen>>>()
  for (const key of keys) answers.set(key, await comparer.forBranchOpen("26585", key))
  return answers
}

describe("#42729: resolve-each reads the recorded keys in one child", () => {
  it("137 recorded keys cost batched children, never one resolve child per key, and answer as the per-key reads do", async () => {
    const root = project(true)
    const answers = await scan(root)
    const verbs = calls(root).map((line) => line.split("\t")[0])
    expect(verbs.filter((verb) => verb === "resolve")).toEqual([])
    // One batch for the issue and every key.
    expect(calls(root)).toEqual(["each\t141"])

    const perKey = await scan(project(false), SAMPLE)
    for (const key of SAMPLE) expect(answers.get(key), key).toEqual(perKey.get(key))
    expect(answers.get("@hh/tooling/26585-proof")).toEqual({ same: true })
    expect(answers.get("@hh/x/40001-other")).toEqual({ same: false, resolved: true })
    const gone = answers.get("@hh/old/gone-path")
    expect(gone?.same).toBe(false)
    expect(gone !== undefined && namesNoBead(gone, "@hh/old/gone-path")).toBe(true)
    expect(answers.get("twice")).not.toHaveProperty("absent")
    expect(answers.get("@hh/inbox/no-number by-hand")).not.toHaveProperty("absent")
  })

  it("#47765: a batch slower than the single-read limit is still read once, within its own budget", async () => {
    const root = project(true, 600)
    const said: string[] = []
    const comparer = issueComparer({
      projectRoot: root,
      cwd: root,
      timeoutMs: 200,
      batchTimeoutMs: 10_000,
      stderr: (text) => said.push(text),
    })
    await comparer.prime?.(["26585", ...SAMPLE])
    expect(said.join("")).not.toContain("comparing them one by one")
    expect(await comparer.forBranchOpen("26585", "@hh/tooling/26585-proof")).toEqual({ same: true })
    expect(calls(root).filter((line) => line.startsWith("resolve\t"))).toEqual([])
  })

  it("a project that declares only resolve keeps the per-key reads", async () => {
    const root = project(false)
    await scan(root, SAMPLE)
    // Each sampled key plus the issue: each once, through the memo.
    expect(calls(root).filter((line) => line.startsWith("resolve\t"))).toHaveLength(SAMPLE.length + 1)
  })
})
