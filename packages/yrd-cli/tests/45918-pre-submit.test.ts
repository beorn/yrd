/**
 * @level unit
 * @consumer packages/yrd-cli/src/pre-submit.ts, the checks `yrd submit` runs on the submitted head before a change opens.
 * Requirement: the target's own `checks:` entries refuse a submit while the author still holds the branch, and every
 *   judgement the runner did not make — another HEAD, a dirty tree, a missing tool, a timeout, a spent budget — is
 *   named instead of read as a pass.
 * @failure a bounced check is only found after a place in line is lost, or a check that never ran reads as green.
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CheckSpec } from "@yrd/queue-core"
import { safeRemoveSync } from "removely"
import { afterAll, expect, test } from "vitest"
import { runPreSubmit } from "../src/pre-submit.ts"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

const check = (name: string, run: string): CheckSpec => ({ name, run })

async function repoAtHead(): Promise<{ root: string; head: string }> {
  const root = mkdtempSync(join(tmpdir(), "yrd-presubmit-"))
  roots.push(root)
  const git = gitIn(root)
  await git(["init", "--quiet"])
  await git(["config", "user.email", "test@example.invalid"])
  await git(["config", "user.name", "yrd test"])
  writeFileSync(join(root, "one.txt"), "one\n")
  await git(["add", "one.txt"])
  await git(["commit", "--quiet", "-m", "one"])
  return { root, head: (await git(["rev-parse", "HEAD"])).trim() }
}

const budget = { perCheckMs: 5_000, totalMs: 15_000 }

test("a clean checkout at the submitted head passes, and exit 1 refuses with the check's own lines", async () => {
  const clean = await repoAtHead()
  expect(await runPreSubmit(gitIn(clean.root), clean.root, [check("lint", "true")], ["lint"],
    { branch: "b", head: clean.head }, process.env, budget)).toEqual({ kind: "pass" })
  const { root, head } = await repoAtHead()
  const verdict = await runPreSubmit(gitIn(root), root,
    [check("lint-ratchet", "printf 'lint-ratchet: 2 issue numbers added\\n' >&2; exit 1")], ["lint-ratchet"],
    { branch: "b", head }, process.env, budget)
  expect(verdict.kind).toBe("refuse")
  const reason = verdict.kind === "refuse" ? verdict.reason : ""
  expect(reason).toContain("lint-ratchet exited 1")
  expect(reason).toContain("lint-ratchet: 2 issue numbers added")
  expect(reason).toContain("run it again")
  expect(reason, "nothing was cut").not.toContain("the last 20 of")
  const long = async (run: string) => {
    const said = await runPreSubmit(gitIn(root), root, [check("lint", run)], ["lint"],
      { branch: "b", head }, process.env, budget)
    return said.kind === "refuse" ? said.reason : ""
  }
  expect(await long("seq 1 25; exit 1"), "a cut list says so (47386)").toContain(
    ":\n(the last 20 of 25 lines; the command below shows them all)\n6\n7\n",
  )
  expect(await long("seq 1 20 >&2; exit 1"), "and a whole one doesn't").toContain(":\n1\n2\n")
  expect(await long("seq 1 15; seq 16 21 >&2; exit 1"), "both streams count").toContain("(the last 20 of 21 lines;")
})

test.each([
  [
    "another HEAD",
    async () => {
      const { root } = await repoAtHead()
      return { root, head: "ffffffffffffffffffffffffffffffffffffffff", run: "true" }
    },
    /is at .*, the submitted head is ffff/iu,
  ],
  [
    "a dirty tree",
    async () => {
      const { root, head } = await repoAtHead()
      writeFileSync(join(root, "one.txt"), "changed\n")
      return { root, head, run: "true" }
    },
    /uncommitted changes \(one\.txt\)/iu,
  ],
  [
    "a missing tool",
    async () => {
      const { root, head } = await repoAtHead()
      return { root, head, run: "yrd-test-tool-that-is-not-installed --check" }
    },
    /lint: its tool is missing/iu,
  ],
  [
    "a timeout",
    async () => {
      const { root, head } = await repoAtHead()
      return { root, head, run: "exec sleep 5" }
    },
    /lint: not judged — over \d+ ms/iu,
  ],
  [
    "a spent total budget",
    async () => {
      const { root, head } = await repoAtHead()
      return { root, head, run: "exec sleep 5", checks: [check("lint", "exec sleep 5"), check("later", "true")], named: ["lint", "later"], budget: { perCheckMs: 50, totalMs: 50 } }
    },
    /later: not run — the 0\.05 s submit-time budget was spent; run it by hand: true/iu,
  ],
])("cannot-judge: %s", async (_name, arrange, expected) => {
  const laid = await arrange() as { root: string; head: string; run: string; checks?: CheckSpec[]; named?: string[]; budget?: { perCheckMs: number; totalMs: number } }
  const { root, head, run, checks, named, budget: own } = laid
  const verdict = await runPreSubmit(
    gitIn(root),
    root,
    checks ?? [check("lint", run)],
    named ?? ["lint"],
    { branch: "b", head },
    process.env,
    own ?? { perCheckMs: 300, totalMs: 2_000 },
  )
  expect(verdict.kind).toBe("cannot-judge")
  expect(verdict.kind === "cannot-judge" ? verdict.reason : "").toMatch(expected)
})
