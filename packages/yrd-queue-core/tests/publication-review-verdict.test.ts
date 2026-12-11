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

  /**
   * @failure hh #42854 (@cto 7ebcbead): patch identity, not ancestry, decides a carry. A resolution that lands
   *   something other than the approved content must refuse and name the path, or a review would cover code it
   *   never saw.
   * @level l2 (hermetic git repositories)
   */
  it("refuses a landing whose content differs from the approved change (#42854)", async () => {
    const { git, root, approved } = await divergedRepo()
    const target = await commit(git, root, "target moved elsewhere")
    const candidate = await land(git, target, approved, ["reviewed-change.txt", "feature.txt"])
    await git(["checkout", "--quiet", "feature"])
    writeFileSync(join(root, "feature.txt"), "a different resolution\n")
    const other = await commit(git, root, "a different feature")
    await git(["checkout", "--quiet", "main"])
    const resolved = await land(git, candidate, other, ["feature.txt"])
    expect(await proveCommitEquivalence(git, resolved, target, resolved)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/feature\.txt would not land as approved/u),
    })
  })

  /**
   * @failure hh #42854: git's empty patch hashes identically for every empty commit, so an approved commit that
   *   changes nothing must never carry. The prover reads raw diff entries and refuses the empty own diff.
   * @level l2 (hermetic git repositories)
   */
  it("refuses a carry when the approved commit's own diff is empty (#42854)", async () => {
    const { git, root, cut } = await divergedRepo()
    const empty = (await git(["commit-tree", `${cut}^{tree}`, "-p", cut, "-m", "approved with no change"])).trim()
    const target = await commit(git, root, "target moved elsewhere")
    expect(await proveCommitEquivalence(git, target, target, target)(empty)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/changes nothing beyond the target/u),
    })
  })

  /**
   * @failure hh #42854: a round that lands nothing of the approved change is an empty diff and is refused outright,
   *   never carried because the graph is close enough.
   * @level l2 (hermetic git repositories)
   */
  it("refuses a landing that changes nothing of the approved commit (#42854)", async () => {
    const { git, root, approved } = await divergedRepo()
    const target = await commit(git, root, "target moved elsewhere")
    expect(await proveCommitEquivalence(git, target, target, target)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/would not land as approved/u),
    })
  })

  /**
   * @failure hh #42854: a component pin moved to a commit one line off the approved one must refuse by name; only
   *   the approved component tree, or its identical-tree re-cut, carries.
   * @level l2 (hermetic git repositories)
   */
  it("refuses a component pin whose files differ from the approved commit by one line (#42854)", async () => {
    const { git, base } = await carrierRepo([{ path: "vendor/fake", sha: OLD_PIN }])
    const baseTree = (await git(["rev-parse", `${base}^{tree}`])).trim()
    const treeWith = async (content: string): Promise<string> => {
      await git(["read-tree", baseTree])
      const blob = (await git(["hash-object", "-w", "--stdin"], content)).trim()
      await git(["update-index", "--add", "--cacheinfo", `100644,${blob},lib.txt`])
      const tree = (await git(["write-tree"])).trim()
      await git(["read-tree", "HEAD"])
      return tree
    }
    const reviewed = (
      await git(["commit-tree", await treeWith("one\n"), "-p", base, "-m", "component reviewed"])
    ).trim()
    const changed = (
      await git(["commit-tree", await treeWith("two\n"), "-p", base, "-m", "component one line changed"])
    ).trim()
    await movePin(git, "vendor/fake", changed)
    const head = await commitStaged(git, "pin the changed component")
    expect(await proveCommitEquivalence(git, head, base, head)(reviewed)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/whose files are not the approved ones/u),
    })
  })
})

// @cto ad64e4ba (c) and f5b1da79 (v): the round's OWN derive output may ride its landing, but only as facts read
// from the commits the gate holds. The candidate is the recompose [compose, carrier]; the carrier names the compose
// in Derived-From:, is authored yrd, changes only pins and the target's declared derive-root-paths:, and every pin's
// internal commit is yrd-authored and touches only package.json/bun.lock with the manifest difference in overrides.
// derive-again is the content proof and is enforced by the verifier before publish (a dirty second run throws), so
// the gate refuses any carrier whose facts do not line up — it never trusts a stored row or an author string alone.
describe("the derive carrier", () => {
  async function mktree(git: ReturnType<typeof gitIn>, entries: readonly (readonly [string, string, string])[]) {
    return (
      await git(["mktree"], entries.map(([mode, sha, name]) => `${mode} blob ${sha}\t${name}`).join("\n") + "\n")
    ).trim()
  }

  async function blob(git: ReturnType<typeof gitIn>, text: string) {
    return (await git(["hash-object", "-w", "--stdin"], text)).trim()
  }

  async function commitTree(
    git: ReturnType<typeof gitIn>,
    tree: string,
    message: string,
    parents: readonly string[],
    author = "yrd",
  ) {
    const args = ["-c", `user.name=${author}`, "-c", `user.email=${author}@derive.test`, "commit-tree", tree]
    for (const parent of parents) args.push("-p", parent)
    // One `-m` per paragraph: git joins them with a blank line, and a runner that rewrites the argv keeps both.
    for (const paragraph of message.split("\n\n")) args.push("-m", paragraph.replace(/\n+$/u, ""))
    return (await git(args)).trim()
  }

  /** `from`'s tree with the named entries replaced: a gitlink unless the mode says otherwise. */
  async function treeWith(
    git: ReturnType<typeof gitIn>,
    from: string,
    updates: Readonly<Record<string, Readonly<{ sha: string; mode?: string }>>>,
  ) {
    await git(["read-tree", from])
    for (const [path, update] of Object.entries(updates)) {
      await git(["update-index", "--add", "--cacheinfo", `${update.mode ?? "160000"},${update.sha},${path}`])
    }
    const tree = (await git(["write-tree"])).trim()
    await git(["read-tree", "HEAD"])
    return tree
  }

  /** The queue's own round: an approved pin, the derive's carrier on the target, and the recompose the gate sees. */
  async function derivedRound(
    options: Readonly<{
      author?: string
      manifest?: Record<string, unknown>
      extra?: readonly [string, string]
      composeOnDecoy?: boolean
      carrierOnDecoy?: boolean
    }> = {},
  ) {
    const { git, root, base: empty } = await carrierRepo([])
    const componentBase = await commitTree(
      git,
      await mktree(git, [
        ["100644", await blob(git, JSON.stringify({ name: "fake", dependencies: { a: "1.0.0" } })), "package.json"],
        ["100644", await blob(git, "lock\n"), "bun.lock"],
      ]),
      "component main",
      [],
      "someone",
    )
    // The identity travels on the runner: git's environment wins over `-c user.name` in this fixture.
    const derivedGit =
      options.author === undefined
        ? git
        : gitIn(root, undefined, undefined, {
            author: { name: options.author, email: `${options.author}@derive.test` },
          })
    const derived = await commitTree(
      derivedGit,
      await mktree(git, [
        [
          "100644",
          await blob(
            git,
            JSON.stringify(
              options.manifest ?? { name: "fake", dependencies: { a: "1.0.0" }, overrides: { a: "2.0.0" } },
            ),
          ),
          "package.json",
        ],
        ["100644", await blob(git, "lock 2\n"), "bun.lock"],
      ]),
      "chore(deps): overrides follow the pinned component",
      [componentBase],
      "unused",
    )
    const approved = await commitTree(
      git,
      await mktree(git, [["100644", await blob(git, "approved\n"), "file.txt"]]),
      "the reviewed component commit",
      [],
      "author",
    )
    const baseTree = await treeWith(git, empty, {
      "vendor/fake": { sha: OLD_PIN },
      "vendor/yrd": { sha: componentBase },
    })
    const base = await commitTree(git, baseTree, "target with pins", [empty], "yrd")
    // A commit shaped like the target but not this round's target: same tree, one commit on from it. A compose that
    // stands on it lines up with every content read below, so only the round-base assertion can refuse it.
    const targetTree = (await git(["rev-parse", base + "^{tree}"])).trim()
    const targetLike = (message: string) => commitTree(git, targetTree, message, [base], "yrd")
    const composeParent = options.composeOnDecoy === true ? await targetLike("an earlier target with this tree") : base
    const carrierParent = options.carrierOnDecoy === true ? await targetLike("a target the carrier was built on") : base
    const composeTree = await treeWith(git, base, { "vendor/fake": { sha: approved } })
    const compose = await commitTree(git, composeTree, "merge task into target", [composeParent], "yrd")
    const extraEntry =
      options.extra === undefined
        ? {}
        : { [options.extra[0]]: { sha: await blob(git, options.extra[1]), mode: "100644" } }
    const carrierTree = await treeWith(git, base, { "vendor/yrd": { sha: derived }, ...extraEntry })
    const carrierMessage = `chore(deps): overrides follow the pinned component\n\nDerived-From: ${compose}\n`
    const carrier = await commitTree(git, carrierTree, carrierMessage, [carrierParent], "yrd")
    const candidateTree = await treeWith(git, base, {
      "vendor/fake": { sha: approved },
      "vendor/yrd": { sha: derived },
      ...extraEntry,
    })
    const candidate = await commitTree(git, candidateTree, "Derived: overrides", [compose, carrier], "yrd")
    const head = await commitTree(git, composeTree, "move the reviewed pin", [base], "@dev/3")
    return { git, base, head, candidate, approved, compose, carrier }
  }

  it("admits the queue's own derive carrier beside an approved component pin", async () => {
    const { git, base, head, candidate, approved } = await derivedRound()
    expect(await proveCommitEquivalence(git, head, base, candidate)(approved)).toEqual({
      kind: "equivalent",
      head: approved,
    })
  })

  it("refuses a recompose whose compose stands on a commit other than the round's target", async () => {
    // Every content read lines up: same target tree, same approved pin, same carrier. Only the compose's parent is
    // a commit the round did not compose onto, so this answers equivalent until the base is asserted.
    const { git, base, head, candidate, approved } = await derivedRound({ composeOnDecoy: true })
    const refused = await proveCommitEquivalence(git, head, base, candidate)(approved)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({ reason: expect.stringMatching(/not this round's target/u) })
  })

  it("refuses a carrier that stands on a commit other than the round's target", async () => {
    // The carrier's own diff is read from its parent, so a parent the round never composed onto lets that diff claim
    // a pin move the landing never makes. Same tree, so every read lines up until the base is asserted.
    const { git, base, head, candidate, approved } = await derivedRound({ carrierOnDecoy: true })
    const refused = await proveCommitEquivalence(git, head, base, candidate)(approved)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({ reason: expect.stringMatching(/stands on .*, not this round's target/u) })
  })

  it("refuses a carrier that touches a root file the target never declared", async () => {
    const { git, base, carrier, head, candidate, approved } = await derivedRound({
      extra: ["generated.lock", "derived\n"],
    })
    const refused = await proveCommitEquivalence(git, head, base, candidate)(approved)
    expect(refused).toMatchObject({ kind: "refuse" })
    expect(refused).toMatchObject({
      reason: expect.stringMatching(/carrier not reproduced by derive-again: the carrier touches generated\.lock/u),
    })
  })

  it("admits a declared derive-root-paths file and refuses the same carrier when it is not declared", async () => {
    const { git, base, head, candidate, approved } = await derivedRound({ extra: ["generated.lock", "derived\n"] })
    expect(await proveCommitEquivalence(git, head, base, candidate, ["generated.lock"])(approved)).toEqual({
      kind: "equivalent",
      head: approved,
    })
    expect(await proveCommitEquivalence(git, head, base, candidate, [])(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/generated\.lock/u),
    })
  })

  it("refuses a derived commit authored by anyone but yrd", async () => {
    const { git, base, head, candidate, approved } = await derivedRound({ author: "dev/3" })
    expect(await proveCommitEquivalence(git, head, base, candidate)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/the derived commit is authored by dev\/3, not yrd/u),
    })
  })

  it("refuses a carrier whose Derived-From names anything but the composed commit", async () => {
    const { git, base, head, candidate, approved, compose, carrier } = await derivedRound()
    // Same carrier tree, but its trailer points at the target instead of the compose the candidate landed on: the
    // queue's own round names the compose, so a carrier that names anything else is not this round's derivation.
    const tree = (await git(["rev-parse", `${carrier}^{tree}`])).trim()
    const misnamed = await commitTree(
      git,
      tree,
      `chore(deps): overrides follow the pinned component\n\nDerived-From: ${base}\n`,
      [base],
      "yrd",
    )
    const candidateTree = (await git(["rev-parse", `${candidate}^{tree}`])).trim()
    const withMisnamed = await commitTree(git, candidateTree, "Derived: overrides", [compose, misnamed], "yrd")
    // Passed the target it composed onto: when the trailer names something else the gate cannot learn the pre-derive
    // target from the carrier, so it reads the landing diff from the base it was given and the carrier stays a rider.
    expect(await proveCommitEquivalence(git, head, base, withMisnamed)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(
        /carrier not reproduced by derive-again: the carrier's Derived-From is \S+, not the composed \S+/u,
      ),
    })
  })

  it("refuses a submitted head wearing the carrier's shape in a round with no derive", async () => {
    const { git, base, approved } = await derivedRound()
    // No derive ran: the candidate is the plain compose [target, submitted head]. The submitted head is authored
    // by yrd and names the target in Derived-From:, which is exactly the carrier's shape — but it is the
    // submitter's own work, so the author name proves nothing and the round must refuse it.
    const submittedTree = await treeWith(git, base, { "vendor/fake": { sha: approved } })
    const tree = await treeWith(git, base, {
      "vendor/fake": { sha: approved },
      "generated.lock": { sha: await blob(git, "derived\n"), mode: "100644" },
    })
    const submittedHead = await commitTree(
      git,
      submittedTree,
      `move the reviewed pin\n\nDerived-From: ${base}\n`,
      [base],
      "yrd",
    )
    const candidate = await commitTree(git, tree, "merge task into target", [base, submittedHead], "yrd")
    expect(await proveCommitEquivalence(git, submittedHead, base, candidate)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/is the submitted head or one of its ancestors/u),
    })
  })

  it("refuses a derived commit whose package.json changes more than overrides", async () => {
    const { git, base, head, candidate, approved } = await derivedRound({
      manifest: { name: "fake", dependencies: { a: "3.0.0" }, overrides: { a: "2.0.0" } },
    })
    expect(await proveCommitEquivalence(git, head, base, candidate)(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/its package\.json changes more than overrides/u),
    })
  })

  it("reads the derive command the target declares, never the candidate's own .yrd.yml", async () => {
    const { git, base, compose, carrier, head, candidate, approved } = await derivedRound({
      extra: ["generated.lock", "derived\n"],
    })
    // The candidate's tree carries a .yrd.yml that declares generated.lock; that is the candidate changing its own
    // derive command and must not admit its own carrier. Only the declaration handed in (the target's) counts.
    await git(["read-tree", candidate])
    const command = await blob(git, "derive-root-paths:\n  - generated.lock\n")
    await git(["update-index", "--add", "--cacheinfo", `100644,${command},.yrd.yml`])
    const declared = (await git(["write-tree"])).trim()
    await git(["read-tree", "HEAD"])
    const withCommand = await commitTree(git, declared, "Derived: overrides", [compose, carrier], "yrd")
    expect(await proveCommitEquivalence(git, head, base, withCommand, [])(approved)).toMatchObject({
      kind: "refuse",
      reason: expect.stringMatching(/generated\.lock/u),
    })
  })
})
