/**
 * @failure  A protected COMPONENT change can never pass the CTO-verdict gate: its GO names the
 *           component commit, which the round's root repository cannot resolve. The first cure —
 *           "any gitlink of the head equals the sha" — was itself a bypass: a stale pin still in
 *           the tree let a root edit ride an old verdict, and so did a carrier that also moved a
 *           second component or touched a protected root file.
 * @level    l2 (hermetic git repositories)
 * @consumer queue operator, CTO review seam, every component change under a protected path
 * @testonly none
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { proveCommitEquivalence } from "../src/publication-review.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

/** The reviewed component commit: provably not an object of the root repository. */
const COMPONENT = "0123456789abcdef0123456789abcdef01234567"
const OLD_PIN = "1111111111111111111111111111111111111111"
const OTHER_PIN = "2222222222222222222222222222222222222222"

async function carrierRepo(pins: Readonly<{ path: string; sha: string }[]>) {
  const root = mkdtempSync(join(tmpdir(), "yrd-publication-verdict-"))
  roots.push(root)
  const git = gitIn(root)
  await git(["init", "--quiet", "--initial-branch=main"])
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  writeFileSync(join(root, "init.txt"), "init\n")
  await git(["add", "init.txt"])
  for (const pin of pins) await git(["update-index", "--add", "--cacheinfo", `160000,${pin.sha},${pin.path}`])
  await git(["commit", "--quiet", "-m", "base with pins"])
  const base = (await git(["rev-parse", "HEAD"])).trim()
  return { git, root, base }
}

async function commit(git: ReturnType<typeof gitIn>, root: string, message: string): Promise<string> {
  writeFileSync(join(root, `${message.replaceAll(/\W+/gu, "-")}.txt`), `${message}\n`)
  await git(["add", "-A"])
  await git(["commit", "--quiet", "-m", message])
  return (await git(["rev-parse", "HEAD"])).trim()
}

async function movePin(git: ReturnType<typeof gitIn>, path: string, sha: string): Promise<void> {
  await git(["update-index", "--add", "--cacheinfo", `160000,${sha},${path}`])
}

/** A commit carrying only what is already staged: the pin move and nothing else. */
async function commitStaged(git: ReturnType<typeof gitIn>, message: string): Promise<string> {
  await git(["commit", "--quiet", "-m", message])
  return (await git(["rev-parse", "HEAD"])).trim()
}

describe("proveCommitEquivalence", () => {
  it("accepts a change whose whole diff is one gitlink moved to the reviewed sha", async () => {
    const { git, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    await movePin(git, "vendor/fake", COMPONENT)
    const head = await commitStaged(git, "move the pin")
    const prove = proveCommitEquivalence(git, head, base)
    expect(await prove(COMPONENT)).toEqual({ kind: "equivalent", head: COMPONENT })
    expect(await prove(COMPONENT.slice(0, 12))).toEqual({ kind: "equivalent", head: COMPONENT })
  })

  it("refuses a stale pin still in the tree beside a root edit", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: COMPONENT }])
    const head = await commit(git, root, "edit a protected root file")
    const refused = await proveCommitEquivalence(git, head, base)(COMPONENT)
    expect(refused).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/component verdict covers only a change that moves one gitlink to it/u),
    })
    expect(refused).toMatchObject({ reason: expect.stringMatching(/edit-a-protected-root-file\.txt/u) })
  })

  it("refuses a carrier that moves the gitlink and also touches a root file", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    await movePin(git, "vendor/fake", COMPONENT)
    const head = await commit(git, root, "rider on a root file")
    const refused = await proveCommitEquivalence(git, head, base)(COMPONENT)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({ reason: expect.stringMatching(/rider-on-a-root-file\.txt/u) })
  })

  it("refuses a carrier that moves two gitlinks", async () => {
    const { git, base } = await carrierRepo([
      { path: "vendor/fake", sha: OLD_PIN },
      { path: "vendor/other", sha: OTHER_PIN },
    ])
    await movePin(git, "vendor/fake", COMPONENT)
    await movePin(git, "vendor/other", OLD_PIN)
    const head = await commitStaged(git, "two components")
    const refused = await proveCommitEquivalence(git, head, base)(COMPONENT)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({
      reason: expect.stringMatching(/component verdict covers only a change that moves one gitlink/u),
    })
  })

  it("keeps the root-commit form: a real commit with a different tree is still refused", async () => {
    const { git, root, base } = await carrierRepo([])
    const head = await commit(git, root, "later")
    expect(await proveCommitEquivalence(git, head, base)(base)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/different tree/u),
    })
  })

  it("refuses a two-commit change whose first commit edits a root file and whose second moves the gitlink", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    await commit(git, root, "first commit edits a root file")
    await movePin(git, "vendor/fake", COMPONENT)
    const head = await commitStaged(git, "second commit moves the pin")
    const refused = await proveCommitEquivalence(git, head, base)(COMPONENT)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({ reason: expect.stringMatching(/first-commit-edits-a-root-file\.txt/u) })
  })
})
