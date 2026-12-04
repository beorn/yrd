/**
 * @failure  A protected COMPONENT change can never pass the CTO-verdict gate: its GO names the
 *           component commit, which the round's root repository cannot resolve, so the merge is
 *           refused although the reviewer read exactly what would land.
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

/** A sha that is provably not in this repository: the reviewed component commit. */
const COMPONENT = "0123456789abcdef0123456789abcdef01234567"

async function carrierRepo() {
  const root = mkdtempSync(join(tmpdir(), "yrd-publication-verdict-"))
  roots.push(root)
  const git = gitIn(root)
  await git(["init", "--quiet", "--initial-branch=main"])
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  writeFileSync(join(root, "init.txt"), "init\n")
  await git(["add", "init.txt"])
  await git(["commit", "--quiet", "-m", "init"])
  const rootCommit = (await git(["rev-parse", "HEAD"])).trim()
  await git(["update-index", "--add", `--cacheinfo`, `160000,${COMPONENT},vendor/fake`])
  await git(["commit", "--quiet", "-m", "carry the component pin"])
  const carrier = (await git(["rev-parse", "HEAD"])).trim()
  return { git, carrier, rootCommit }
}

describe("proveCommitEquivalence", () => {
  it("accepts a component commit the submitted root head carries as a gitlink", async () => {
    const { git, carrier } = await carrierRepo()
    const prove = proveCommitEquivalence(git, carrier)
    expect(await prove(COMPONENT)).toEqual({ kind: "equivalent", head: COMPONENT })
    expect(await prove(COMPONENT.slice(0, 12))).toEqual({ kind: "equivalent", head: COMPONENT })
  })

  it("refuses a sha that is neither in the root nor carried, and names both forms it tried", async () => {
    const { git, carrier } = await carrierRepo()
    const prove = proveCommitEquivalence(git, carrier)
    const refused = await prove("fedcba9876543210fedcba9876543210fedcba98")
    expect(refused.kind).toBe("refuse")
    expect(refused).toMatchObject({
      reason: expect.stringMatching(/is not in the root repository, and no gitlink of submitted .* names it/u),
    })
  })

  it("keeps the root-commit form: a real commit with a different tree is still refused", async () => {
    const { git, carrier, rootCommit } = await carrierRepo()
    const prove = proveCommitEquivalence(git, carrier)
    expect(await prove(rootCommit)).toMatchObject({ kind: "refuse", reason: expect.stringMatching(/different tree/u) })
  })
})
