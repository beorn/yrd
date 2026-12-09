/**
 * @reach fs-walk <fixture-only: temporary superproject with two components and a named git-super binary>
 * @failure Submit compose checks out a declared omitCheckoutDirectories path (hh #40861: about 3.3 GB of Terminfo
 *          artifacts per submit) although the candidate leaves that component's effective pin unchanged and no submit
 *          step reads it; or it omits the path when the pin changed, a declared submit check reads it, the pin cannot
 *          be proven, the path is in no proven component, or the pin is refreshed. Each case names its reason.
 * @level   l2 (real repositories, real submodules, real git super worktree, a real queue run)
 * @consumer every queue run's submit compose (Terminfo omission in the hh-dev .yrd.yml)
 * @testonly none
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { gitSuperBin } from "../../../tests/support/git-super-bin.ts"
import { createEventQueue, createEventStore, queueRun, readConfig } from "../src/index.ts"
import { populateReferenceStores } from "../src/reference.ts"
import { inspectSubmit, submit, type SubmitRequest, type SubmitVerification } from "../src/submit.ts"
import * as verifying from "../src/verifying.ts"
import { freshWorktree, registeredWorktrees } from "../src/worktree.ts"

process.env.GIT_CONFIG_COUNT = "1"
process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow"
process.env.GIT_CONFIG_VALUE_0 = "always"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

const author = ["-c", "user.email=exclusion@yrd.test", "-c", "user.name=yrd"] as const
/** A second hosted name for vendor/b's repository, so a branch can change vendor/b's url and still resolve it. */
const HOSTED_B2 = "https://github.com/beorn/yrd-exclusion-b2-fixture.git"
/** The git-super this repository pins, never the host's PATH one. */
const superEnv = { ...process.env, PATH: `${gitSuperBin}:${process.env.PATH ?? ""}` }

async function repository(path: string, file: string, extraFile?: string): Promise<string> {
  mkdirSync(path, { recursive: true })
  const git = gitIn(path)
  await git(["init", "--quiet", "--initial-branch=main"])
  writeFileSync(join(path, file), `${file}\n`)
  if (extraFile !== undefined) {
    const extra = join(path, extraFile)
    mkdirSync(dirname(extra), { recursive: true })
    writeFileSync(extra, `${extraFile}\n`)
  }
  await git(["add", "--all"])
  await git([...author, "commit", "--quiet", "--message", `add ${file}`])
  return (await git(["rev-parse", "HEAD"])).trim()
}

async function commitIn(path: string, file: string, branch?: string): Promise<string> {
  const git = gitIn(path)
  if (branch !== undefined) await git(["checkout", "--quiet", "-b", branch])
  writeFileSync(join(path, file), `${file}\n`)
  await git(["add", "--all"])
  await git([...author, "commit", "--quiet", "--message", `add ${file}`])
  const sha = (await git(["rev-parse", "HEAD"])).trim()
  if (branch !== undefined) await git(["checkout", "--quiet", "main"])
  return sha
}

type World = Readonly<{
  root: string
  /** Hosted remote names rewritten to the fixture's local repositories: a frozen push intent needs a hosted identity. */
  env: NodeJS.ProcessEnv
  a: string
  b: string
  product: string
  repo: string
  a0: string
  b0: string
  /** vendor/a's pin a candidate branch moves to; held on vendor/a's `side` branch. */
  a1: string
}>

/** A product with vendor/a and vendor/b, and the queue's own --no-checkout clone with populated stores. */
async function world(declaration = "{}\n", artifact?: string): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-submit-exclusion-"))
  roots.push(root)
  const a = join(root, "comp-a")
  const b = join(root, "comp-b")
  const product = join(root, "product")
  const a0 = await repository(a, "a.txt")
  const b0 = await repository(b, "b.txt", artifact)
  await repository(product, "product.txt")
  const productGit = gitIn(product)
  await productGit(["submodule", "add", "--quiet", "-b", "main", a, "vendor/a"])
  await productGit(["submodule", "add", "--quiet", "-b", "main", b, "vendor/b"])
  const hostedA = "https://github.com/beorn/yrd-exclusion-a-fixture.git"
  const hostedB = "https://github.com/beorn/yrd-exclusion-b-fixture.git"
  const hostedOrigin = "https://github.com/beorn/yrd-exclusion-fixture.git"
  await productGit(["config", "-f", ".gitmodules", "submodule.vendor/a.url", hostedA])
  await productGit(["config", "-f", ".gitmodules", "submodule.vendor/b.url", hostedB])
  writeFileSync(join(product, ".yrd.yml"), declaration)
  await productGit(["add", "--all"])
  await productGit([...author, "commit", "--quiet", "--message", "add vendor/a and vendor/b"])
  const a1 = await commitIn(a, "a-side.txt", "side")
  const env = {
    ...superEnv,
    GIT_CONFIG_COUNT: "5",
    GIT_CONFIG_KEY_0: "protocol.file.allow",
    GIT_CONFIG_VALUE_0: "always",
    GIT_CONFIG_KEY_1: `url.${a}.insteadOf`,
    GIT_CONFIG_VALUE_1: hostedA,
    GIT_CONFIG_KEY_2: `url.${b}.insteadOf`,
    GIT_CONFIG_VALUE_2: hostedB,
    GIT_CONFIG_KEY_3: `url.${product}.insteadOf`,
    GIT_CONFIG_VALUE_3: hostedOrigin,
    GIT_CONFIG_KEY_4: `url.${b}.insteadOf`,
    GIT_CONFIG_VALUE_4: HOSTED_B2,
  }
  const repo = join(root, "queue-clone")
  await gitIn(root)(["clone", "--quiet", "--no-checkout", "--origin", "origin", product, repo])
  await gitIn(repo)(["remote", "set-url", "origin", hostedOrigin])
  await populateReferenceStores({ gitIn: (cwd) => gitIn(cwd, undefined, undefined, { env }), repo })
  await gitIn(join(repo, "vendor/a"), undefined, undefined, { env })(["fetch", "--quiet", "origin", "side"])
  return { root, env, a, b, product, repo, a0, b0, a1 }
}

/** A Git in the queue clone (or below it) that resolves the hosted names. */
function queueGit(w: World, path = ""): ReturnType<typeof gitIn> {
  return gitIn(path === "" ? w.repo : join(w.repo, path), undefined, undefined, { env: w.env })
}

/** A product branch from `from` that moves vendor/a to a1, fetched into the queue clone as `branch`. */
async function candidateBranch(
  w: World,
  branch: string,
  from = "main",
  changes?: { bPin?: string; declareBAlias?: boolean },
): Promise<void> {
  const productGit = gitIn(w.product)
  await productGit(["checkout", "--quiet", "-b", branch, from])
  await productGit(["update-index", "--cacheinfo", `160000,${w.a1},vendor/a`])
  if (changes?.bPin !== undefined) {
    await productGit(["update-index", "--cacheinfo", `160000,${changes.bPin},vendor/b`])
  }
  if (changes?.declareBAlias === true) {
    await productGit(["config", "-f", ".gitmodules", "submodule.vendor/b.url", HOSTED_B2])
    await productGit(["add", ".gitmodules"])
  }
  await productGit([...author, "commit", "--quiet", "--message", "move vendor/a"])
  await productGit(["checkout", "--quiet", "main"])
  await queueGit(w)(["fetch", "--quiet", "origin", `${branch}:${branch}`, "main:refs/remotes/origin/main"])
}

function requestFor(branch: string): SubmitRequest {
  return { branch, submitter: "@dev/8", target: { remote: "origin", branch: "main" } }
}

type Seen = Readonly<{ excluded: readonly string[] | undefined; aMaterialized: boolean; bEntries: number }>

/** Pass through to the real compose, recording what the candidate holds when git-super is about to merge. */
function watchCandidate(): Readonly<{ seen: Seen[]; restore: () => void }> {
  const seen: Seen[] = []
  const actual = verifying.verifyCandidate
  const spy = vi.spyOn(verifying, "verifyCandidate").mockImplementation(async (options) => {
    const before = options.beforeMerge
    return actual({
      ...options,
      beforeMerge: async (candidate) => {
        seen.push({
          excluded: options.worktree?.excludedSubmodules,
          aMaterialized: existsSync(join(candidate, "vendor/a/a.txt")),
          bEntries: readdirSync(join(candidate, "vendor/b")).length,
        })
        await before?.(candidate)
      },
    })
  })
  return { seen, restore: () => spy.mockRestore() }
}

async function withSuperPath<T>(w: World, work: () => Promise<T>): Promise<T> {
  for (const [key, value] of Object.entries(w.env)) {
    if ((key === "PATH" || key.startsWith("GIT_CONFIG_")) && value !== undefined) vi.stubEnv(key, value)
  }
  try {
    return await work()
  } finally {
    vi.unstubAllEnvs()
  }
}

/** Drive the real compose (including derive) and its separate full merge check. */
it.each([
  { scenario: "unmoved", reason: "omitted, pin unchanged" },
  { scenario: "changed pin", reason: "vendor/b pin changed from" },
  { scenario: "declared reader", reason: "submit check submit-artifacts requires a full checkout" },
  { scenario: "unproven pin", reason: "could not prove vendor/b unchanged" },
  { scenario: "unresolved path", reason: "no directory in a proven component" },
  { scenario: "refreshed pin", reason: "effective pin changed to" },
])("queue compose artifact checkout considers $scenario", async ({ scenario, reason }) => {
  const artifact = "vendor/b/artifacts/witness.txt"
  const omission = scenario === "unresolved path" ? "vendor/b/unknown" : "vendor/b/artifacts"
  const derive = scenario === "unmoved" ? `test ! -e ${artifact}` : `test -f ${artifact}`
  const w = await world(
    [
      "environments:",
      `  omitCheckoutDirectories: [${omission}]`,
      `derive: test -f vendor/b/b.txt && ${derive}`,
      "checks:",
      "  - merge-artifacts:",
      `      run: test -f ${artifact}`,
      ...(scenario === "declared reader"
        ? ["  - submit-artifacts:", "      on: [submit]", `      run: test -f ${artifact}`]
        : []),
      "",
    ].join("\n"),
    "artifacts/witness.txt",
  )
  const branch = "task/other-component"
  const changed = scenario === "changed pin" ? await commitIn(w.b, "b-change.txt") : undefined
  await candidateBranch(w, branch, "main", {
    ...(changed === undefined ? {} : { bPin: changed }),
    declareBAlias: scenario === "unproven pin",
  })
  if (changed !== undefined) await queueGit(w, "vendor/b")(["fetch", "--quiet", "origin", "main"])
  const git = queueGit(w)
  const target = { remote: "origin", branch: "main" }
  const targetSha = (await git(["rev-parse", "refs/remotes/origin/main"])).trim()
  const config = await readConfig(git, targetSha, target)
  if (config === undefined) throw new Error("fixture lost its queue declaration")
  await gitIn(w.product)(["checkout", "--quiet", "--detach"])
  await gitIn(w.a)(["checkout", "--quiet", "--detach"])

  const reasons: string[] = []
  let expectedPin = changed ?? w.b0
  const outcome = await withSuperPath(w, async () => {
    await createEventQueue(createEventStore(w.repo, "origin", git.selection), "main", targetSha, config, new Date())
    await submit(git, "origin", requestFor(branch))
    if (scenario === "refreshed pin") expectedPin = await commitIn(w.b, "b-refresh.txt")
    await gitIn(w.b)(["checkout", "--quiet", "--detach"])
    return queueRun({
      ...config,
      repo: w.repo,
      target,
      targetSha,
      configBlob: config.blob,
      workdir: join(w.root, "queue"),
      tempRoot: join(w.root, "queue", "tmp"),
      git,
      env: w.env,
      populateReference: true,
      render: (record) => {
        if ("reason" in record && typeof record.reason === "string") reasons.push(record.reason)
      },
    })
  })
  expect(outcome, reasons.join("\n")).toMatchObject({ exitCode: 0, merged: [branch] })
  expect(reasons.join("\n")).toContain(reason)
  expect((await gitIn(w.product)(["rev-parse", "main:vendor/b"])).trim()).toBe(expectedPin)
})
