/**
 * @failure A rebuilt landing keeps its branch forever because reachability ignores equivalent patches, or a
 * merge, empty or squashed landing retires on a per-commit patch match that never covered it (34265).
 * @level l2 (real Git; temporary roots under the OS temp dir)
 * @consumer Yrd post-merge local and root retirement
 * @reach fs-walk <fixture-only: temporary native Git repositories>
 * @testonly none
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { onlyBoundTo, patchEquivalentOffTarget } from "@yrd/queue-core"

describe("patch equivalence off the target", () => {
  // @failure A parentless graph-only root is admitted when a missing tree reply is read as an object id.
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps a parentless empty root matched by an unrelated empty target root", async () => {
    const { git } = await equivalenceFixture("patch-equivalent-empty-roots")
    await git(["commit", "--quiet", "--allow-empty", "-m", "target graph-only root"])
    const tree = (await git(["rev-parse", "HEAD^{tree}"])).trim()
    const tip = (await git(["commit-tree", tree, "-m", "branch graph-only root"])).trim()
    expect((await git(["cherry", "main", tip])).trim()).toBe(`- ${tip}`)
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure An unreadable tree is mistaken for a nonempty commit and reaches patch comparison.
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps an off-target commit whose tree cannot be read", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-missing-tree")
    const base = await commitFiles(root, git, { "r.txt": "root\n" }, "root")
    const author = (await git(["var", "GIT_AUTHOR_IDENT"])).trim()
    const tip = (
      await git(
        ["hash-object", "-t", "commit", "-w", "--stdin"],
        `tree ${"1".repeat(40)}\nparent ${base}\nauthor ${author}\ncommitter ${author}\n\nunavailable tree\n`,
      )
    ).trim()
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure A rebuilt landing keeps its branch forever because reachability ignores equivalent patches (34265).
  // @level l2; @consumer branch retirement; @testonly none
  it("accepts a landing re-landed as its own commits without ancestry", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-rebuilt")
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "a.txt": "1\n" }, "main a")
    await commitFiles(root, git, { "b.txt": "2\n" }, "main b")
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { "a.txt": "1\n" }, "branch a")
    await commitFiles(root, git, { "b.txt": "2\n" }, "branch b")
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(true)
  })

  // @failure git cherry's patch-id ignores whitespace, so a branch adding "NewYork" reads as landed beside a
  // target commit adding "New York", and retirement deletes the only copy of a different program (44682).
  // @level l2; @consumer branch retirement, shared-main ref-delete drain; @testonly none
  it("keeps a branch whose only target match differs by a space inside a string literal", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-whitespace")
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "city.ts": 'export const city="New York"\n' }, "main city")
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { "city.ts": 'export const city="NewYork"\n' }, "branch city")
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    expect((await git(["cherry", "main", tip])).trim()).toBe(`- ${tip}`)
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure An exact comparison that kept hunk line numbers or blob ids would keep a branch rebuilt onto a target
  // that had moved the same file, which is the rebuilt landing 34265 retires (44682).
  // @level l2; @consumer branch retirement; @testonly none
  it("accepts a rebuild whose hunk the target moved further down the same file", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-moved-hunk")
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`)
    const changed = lines.map((line, index) => (index === 15 ? "line 15 changed" : line))
    const base = await commitFiles(root, git, { "f.txt": `${lines.join("\n")}\n` }, "root")
    await commitFiles(root, git, { "f.txt": `top\n${lines.join("\n")}\n` }, "main prepends")
    await commitFiles(root, git, { "f.txt": `top\n${changed.join("\n")}\n` }, "main rebuilt change")
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { "f.txt": `${changed.join("\n")}\n` }, "branch change")
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(true)
  })

  // @failure A merge's own content is invisible to `git cherry`, so every listed commit matches and the
  // retirement deletes a branch whose unique merge content the target never received (@cto, 34265).
  // @level l2; @consumer branch retirement; @testonly none
  it("refuses a tip whose off-target range holds a merge, even when every listed commit matches", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-merge")
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "x.txt": "1\n" }, "main x")
    await commitFiles(root, git, { "y.txt": "2\n" }, "main y")
    await git(["checkout", "--quiet", base])
    const first = await commitFiles(root, git, { "x.txt": "1\n" }, "branch x")
    await git(["checkout", "--quiet", "-b", "side"])
    const second = await commitFiles(root, git, { "y.txt": "2\n" }, "branch y")
    await git(["checkout", "--quiet", first])
    await git(["merge", "--quiet", "--no-commit", "--no-ff", second])
    writeFileSync(join(root, "h.txt"), "unique merge content\n")
    await git(["add", "-A"])
    await git(["commit", "--quiet", "-m", "merge carrying its own content"])
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    const listed = (await git(["cherry", "main", tip])).trim().split("\n")
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.every((line) => line.startsWith("- "))).toBe(true)
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure A target that replays two branch commits as one squash is read as the same content (34265).
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps a multi-commit squash the target replays as one commit", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-squash")
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "a.txt": "1\n", "b.txt": "2\n" }, "main both")
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { "a.txt": "1\n" }, "branch a")
    await commitFiles(root, git, { "b.txt": "2\n" }, "branch b")
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure A graph-only empty commit has no patch to match and is read as landed, discarding branch history.
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps a graph-only empty commit", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-empty")
    await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "a.txt": "1\n" }, "main a")
    await git(["commit", "--quiet", "--allow-empty", "-m", "graph only"])
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure A nonempty match earlier in the range is read as covering a later empty commit, so the branch's
  // graph-only commit — which no target commit can match — is dropped with it (34265, @cto claim check).
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps an empty commit that follows a matching commit", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-matched-then-empty")
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "a.txt": "1\n" }, "main a")
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { "a.txt": "1\n" }, "branch a")
    await git(["commit", "--quiet", "--allow-empty", "-m", "graph only after a match"])
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    const listed = (await git(["cherry", "main", tip])).trim().split("\n")
    expect(listed).toHaveLength(2)
    expect(listed.filter((line) => line.startsWith("- "))).toHaveLength(1)
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure A tip with one commit the target never received is read as fully landed (34265).
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps a tip with an unmatched commit", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-partial")
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "a.txt": "1\n" }, "main a")
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { "a.txt": "1\n" }, "branch a")
    await commitFiles(root, git, { "b.txt": "2\n" }, "branch b")
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure Two commits with no patch share git's empty patch-id, so an unrelated empty commit in the target
  // makes the branch's graph-only commit read as landed and the branch is deleted with its own history
  // (@dev/4 real-Git counterexample, 34265).
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps a graph-only commit even when the target also has one", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-empty-both-sides")
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { "a.txt": "1\n" }, "main a")
    await git(["commit", "--quiet", "--allow-empty", "-m", "target graph only"])
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { "a.txt": "1\n" }, "branch a")
    await git(["commit", "--quiet", "--allow-empty", "-m", "branch graph only"])
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    const listed = (await git(["cherry", "main", tip])).trim().split("\n")
    expect(listed).toHaveLength(2)
    expect(listed.every((line) => line.startsWith("- "))).toBe(true)
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })

  // @failure The emptiness check parses a path listing, and a file named like a commit id passes for a commit
  // line, so the branch's graph-only commit goes undetected and the branch is deleted with its history
  // (@dev/4 second counterexample, 34265).
  // @level l2; @consumer branch retirement; @testonly none
  it("keeps a graph-only commit beside a file named like a commit id", async () => {
    const { root, git } = await equivalenceFixture("patch-equivalent-hash-name")
    const hashName = "0123456789abcdef0123456789abcdef01234567"
    const base = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
    await commitFiles(root, git, { [hashName]: "target\n" }, "main hash-named")
    await git(["commit", "--quiet", "--allow-empty", "-m", "target graph only"])
    await git(["checkout", "--quiet", base])
    await commitFiles(root, git, { [hashName]: "target\n" }, "branch hash-named")
    await git(["commit", "--quiet", "--allow-empty", "-m", "branch graph only"])
    const tip = (await git(["rev-parse", "HEAD"])).trim()
    await git(["checkout", "--quiet", "main"])
    const listed = (await git(["cherry", "main", tip])).trim().split("\n")
    expect(listed.every((line) => line.startsWith("- "))).toBe(true)
    await expect(patchEquivalentOffTarget(git, "main", tip)).resolves.toBe(false)
  })
})

it.each([
  ["nothing but its binding", "31855"],
  ["a commit that was reset away", undefined],
  ["a commit by hand with the binding's words", undefined],
  ["a binding whose commit names another issue", undefined],
  ["a binding that changes a file", undefined],
  ["a binding on another commit than its first", undefined],
  ["a first commit the target lacks", undefined],
  ["another tip than the one asked about", undefined],
  ["no log", undefined],
] as const)("a branch with %s was only bound to: %s (31855)", async (held, issue) => {
  const { root, git } = await equivalenceFixture("only-bound")
  const main = await commitFiles(root, git, { "r.txt": "r\n" }, "root")
  const named = held === "a binding whose commit names another issue" ? "31856" : "31855"
  const commit = async (files: string, parent: string) =>
    (await git(["commit-tree", files, "-p", parent, "-m", `Bind work to ${named}\n\nRefs: ${named}`])).trim()
  const other = await commit(`${main}^{tree}`, main)
  const first = held === "a first commit the target lacks" ? other : main
  await git(["branch", "unused", first])
  if (held === "a commit that was reset away") {
    await git(["update-ref", "refs/heads/unused", other])
    await git(["update-ref", "refs/heads/unused", first])
  }
  const files = held === "a binding that changes a file" ? (await git(["mktree"], "")).trim() : `${first}^{tree}`
  const tip = await commit(files, held === "a binding on another commit than its first" ? other : first)
  const said = held === "a commit by hand with the binding's words" ? "commit: Bind work to" : "yrd env open: bind"
  await git(["update-ref", "-m", `${said} 31855`, "refs/heads/unused", tip])
  if (held === "no log") rmSync(join(root, ".git/logs/refs/heads/unused"))
  const asked = held === "another tip than the one asked about" ? first : tip
  await expect(onlyBoundTo(git, "main", "unused", asked)).resolves.toBe(issue)
})

async function equivalenceFixture(name: string): Promise<{ root: string; git: ReturnType<typeof gitIn> }> {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `yrd-retirement-proof-${name}-`))
  const git = gitIn(root)
  await git(["init", "--quiet", "--initial-branch=main"])
  await git(["config", "user.name", "fixture"])
  await git(["config", "user.email", "fixture@yrd.test"])
  return { root, git }
}

async function commitFiles(
  root: string,
  git: ReturnType<typeof gitIn>,
  files: Record<string, string>,
  message: string,
): Promise<string> {
  for (const [file, content] of Object.entries(files)) writeFileSync(join(root, file), content)
  await git(["add", "-A"])
  await git(["commit", "--quiet", "-m", message])
  return (await git(["rev-parse", "HEAD"])).trim()
}
