/**
 * @failure  A protected COMPONENT change can never pass the CTO-verdict gate: its GO names the
 *           component commit, which the round's root repository cannot resolve. The first cure —
 *           "any gitlink of the head equals the sha" — was itself a bypass: a stale pin still in
 *           the tree let a root edit ride an old verdict, and so did a carrier that also moved a
 *           second component or touched a protected root file.
 * @level    l2 (hermetic git repositories)
 * @consumer queue operator, CTO review seam, every component change under a protected path
 * @testonly none
 * @reach    fs-walk <fixture-only: every git call reads a mkdtemp fixture repository, never the real tree>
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
    const prove = proveCommitEquivalence(git, head, base, head)
    expect(await prove(COMPONENT)).toEqual({ kind: "equivalent", head: COMPONENT })
    expect(await prove(COMPONENT.slice(0, 12))).toEqual({ kind: "equivalent", head: COMPONENT })
  })

  it("refuses a stale pin still in the tree beside a root edit", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: COMPONENT }])
    const head = await commit(git, root, "edit a protected root file")
    const refused = await proveCommitEquivalence(git, head, base, head)(COMPONENT)
    expect(refused).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/is not readable here/u),
    })
    expect(refused).toMatchObject({ reason: expect.stringMatching(/edit-a-protected-root-file\.txt/u) })
  })

  it("refuses a carrier that moves the gitlink and also touches a root file", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    await movePin(git, "vendor/fake", COMPONENT)
    const head = await commit(git, root, "rider on a root file")
    const refused = await proveCommitEquivalence(git, head, base, head)(COMPONENT)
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
    const refused = await proveCommitEquivalence(git, head, base, head)(COMPONENT)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({
      reason: expect.stringMatching(/this change also touches/u),
    })
  })

  // @chief 0e2c0bde (@dev/fixer e8065357): the change's own diff is merge-base(target, head)..head. Reading
  // target..head listed the TARGET's own later commits as paths "this change also touches" — it made a stale-base
  // diagnosis look real. A target that moved on its own must name no path here.
  it("names the change's own rider, never a path only the target moved", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    await git(["switch", "--quiet", "-c", "task"])
    await movePin(git, "vendor/fake", COMPONENT)
    const head = await commit(git, root, "rider on a root file")
    await git(["switch", "--quiet", "main"])
    await commit(git, root, "main moved on")
    const target = (await git(["rev-parse", "HEAD"])).trim()
    expect(target).not.toBe(base)
    const refused = await proveCommitEquivalence(git, head, target, target)(COMPONENT)
    expect(refused).toMatchObject({ kind: "refuse" })
    // The rider is the change's own; the target's own later commit is not this change's business.
    expect(JSON.stringify(refused)).toContain("rider-on-a-root-file.txt")
    expect(JSON.stringify(refused)).not.toContain("main-moved-on.txt")
  })

  // The ANDON shape (@chief d2a617d6, task/dev10-gitomic-readme@291d279b): one gitlink moved to a component commit
  // the queue root cannot read, while the target moved on. Reading target..head made this look like an 18-path rider
  // and refused it; the change's own diff is the one pin move, so the component carrier stands.
  it("carries an unreadable component pin when the change's own diff is that one move", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    await git(["switch", "--quiet", "-c", "task"])
    await movePin(git, "vendor/fake", COMPONENT)
    const head = await commitStaged(git, "move the pin")
    await git(["switch", "--quiet", "main"])
    await commit(git, root, "main moved on")
    const target = (await git(["rev-parse", "HEAD"])).trim()
    expect(target).not.toBe(base)
    expect(await proveCommitEquivalence(git, head, target, head)(COMPONENT)).toEqual({
      kind: "equivalent",
      head: COMPONENT,
    })
  })

  it("keeps the root-commit form: a real commit with a different tree is still refused", async () => {
    const { git, root, base } = await carrierRepo([])
    const head = await commit(git, root, "later")
    expect(await proveCommitEquivalence(git, head, base, head)(base)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/different tree/u),
    })
  })

  it("refuses a two-commit change whose first commit edits a root file and whose second moves the gitlink", async () => {
    const { git, root, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    await commit(git, root, "first commit edits a root file")
    await movePin(git, "vendor/fake", COMPONENT)
    const head = await commitStaged(git, "second commit moves the pin")
    const refused = await proveCommitEquivalence(git, head, base, head)(COMPONENT)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({ reason: expect.stringMatching(/first-commit-edits-a-root-file\.txt/u) })
  })

  it("carries an approval across a re-cut whose files are identical (40998)", async () => {
    const { git, root } = await carrierRepo([])
    const approved = await commit(git, root, "reviewed")
    const tree = `${approved}^{tree}`
    // The target moves under the change; the re-cut keeps every file and gains one parent.
    const moved = await commit(git, root, "target moved")
    const recut = (await git(["commit-tree", tree, "-p", moved, "-m", "recut"])).trim()
    expect(await proveCommitEquivalence(git, recut, moved, recut)(approved)).toEqual({
      kind: "equivalent",
      head: approved,
    })
  })

  it("refuses the same re-cut when a single file differs (40998)", async () => {
    const { git, root } = await carrierRepo([])
    const approved = await commit(git, root, "reviewed")
    const moved = await commit(git, root, "target moved")
    const other = await commit(git, root, "different files")
    const recut = (await git(["commit-tree", `${other}^{tree}`, "-p", moved, "-m", "recut"])).trim()
    expect(await proveCommitEquivalence(git, recut, moved, recut)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/different tree/u),
    })
  })

  it("carries a component approval across the queue's re-cut of an identical component tree (40998)", async () => {
    const { git, base } = await carrierRepo([
      { path: "vendor/fake", sha: OLD_PIN },
      { path: "vendor/other", sha: OTHER_PIN },
    ])
    // Two component commits with the same tree, one parent apart: exactly the 24977 re-cut shape,
    // and both readable here because the queue's own clone is handed every submodule store.
    const componentTree = (await git(["rev-parse", `${base}^{tree}`])).trim()
    const reviewed = (await git(["commit-tree", componentTree, "-p", base, "-m", "component reviewed"])).trim()
    const main = (await git(["commit-tree", componentTree, "-p", base, "-m", "component main moved"])).trim()
    const recut = (
      await git(["commit-tree", componentTree, "-p", reviewed, "-p", main, "-m", "component recut"])
    ).trim()
    await movePin(git, "vendor/fake", recut)
    const head = await commitStaged(git, "carry the re-cut pin")
    expect(await proveCommitEquivalence(git, head, base, head)(reviewed)).toEqual({
      kind: "equivalent",
      head: recut,
    })
    expect(await proveCommitEquivalence(git, head, base, head)(reviewed.slice(0, 12))).toEqual({
      kind: "equivalent",
      head: recut,
    })
  })

  /** A target with its own commit beside an approved change, both cut from one base (41053). */
  async function divergedRepo() {
    const { git, root, base } = await carrierRepo([])
    writeFileSync(join(root, "shared.txt"), "one\n")
    await git(["add", "shared.txt"])
    await git(["commit", "--quiet", "-m", "shared"])
    const cut = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "-b", "feature", cut])
    writeFileSync(join(root, "feature.txt"), "reviewed\n")
    const approved = await commit(git, root, "reviewed change")
    await git(["checkout", "--quiet", "main"])
    return { git, root, base, cut, approved }
  }

  /** The target's tree with the named paths taken from `from`: the candidate a round composes. */
  async function land(git: ReturnType<typeof gitIn>, target: string, from: string, paths: readonly string[]) {
    await git(["read-tree", target])
    for (const path of paths) {
      const [mode, , sha] = (await git(["ls-tree", from, "--", path])).trim().split(/\s+/u)
      await git(["update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`])
    }
    const tree = (await git(["write-tree"])).trim()
    await git(["read-tree", "HEAD"])
    return (await git(["commit-tree", tree, "-p", target, "-m", "candidate"])).trim()
  }

  it("carries an approval across a rebase onto a target that moved other files (41053)", async () => {
    const { git, root, approved } = await divergedRepo()
    const target = await commit(git, root, "target moved elsewhere")
    const candidate = await land(git, target, approved, ["reviewed-change.txt", "feature.txt"])
    expect(await proveCommitEquivalence(git, candidate, target, candidate)(approved)).toEqual({
      kind: "equivalent",
      head: approved,
    })
  })

  it("carries an approval across a merge of main into the approved branch (41053)", async () => {
    const { git, root, approved } = await divergedRepo()
    const target = await commit(git, root, "target moved elsewhere")
    await git(["checkout", "--quiet", "feature"])
    await git(["merge", "--quiet", "--no-edit", "main"])
    const merged = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    const candidate = await land(git, target, merged, ["reviewed-change.txt", "feature.txt"])
    expect(await proveCommitEquivalence(git, merged, target, candidate)(approved)).toEqual({
      kind: "equivalent",
      head: approved,
    })
  })

  it("refuses the carry when the target itself changed a file the approved change touches (41053)", async () => {
    const { git, root, approved } = await divergedRepo()
    writeFileSync(join(root, "feature.txt"), "the target's own version\n")
    const target = await commit(git, root, "target edits feature")
    const candidate = await land(git, target, approved, ["reviewed-change.txt", "feature.txt"])
    expect(await proveCommitEquivalence(git, candidate, target, candidate)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/the target itself changed feature\.txt since the approved base/u),
    })
  })

  it("refuses the carry when the rebased change adds a rider file (41053)", async () => {
    const { git, root, approved } = await divergedRepo()
    await commit(git, root, "target moved elsewhere")
    const rider = await commit(git, root, "rider")
    const target = (await git(["rev-parse", "HEAD~1"])).trim()
    const candidate = await land(git, target, approved, ["reviewed-change.txt", "feature.txt"])
    const withRider = await land(git, candidate, rider, ["rider.txt"])
    expect(await proveCommitEquivalence(git, withRider, target, withRider)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/the landing also changes rider\.txt/u),
    })
  })
})
