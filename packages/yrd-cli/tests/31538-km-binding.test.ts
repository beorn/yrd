/**
 * @failure  31538: after km renames an issue and appends its old path as an alias, a branch carries one Refs trailer
 *           spelling the old key and one spelling the renamed key. Submit must ask the declared `resolve` verb whether
 *           they name one issue and bind exactly one; a commit naming a key that resolves to nothing must still refuse
 *           by name, saying that key no longer resolves and what the provider said.
 * @level    l2 (temporary real Git repositories, a real event queue and a real provider process)
 * @testonly none: the provider is a stub that answers as km bd resolve does, behind km's own issues.yml shape
 * @consumer yrd submit's issue binding (queue-core submit with the CLI's issue comparer)
 *
 * The km half (the alias append that makes the old key resolve to the renamed issue) is proved in km's own tests;
 * this file proves Yrd's half with no path into km (@cto 0d4b56a8). It calls submit() in-process, as the CLI does after
 * intake, because `yrd submit --dry-run` does not run the binding check yet.
 */
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterAll, describe, expect, it } from "vitest"
import {
  createEventQueue,
  createEventStore,
  readConfig,
  selectionFor,
  submit,
  type Git,
  type Submitted,
} from "@yrd/queue-core"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { issueComparer } from "../src/issue-sameness.ts"

const TMP = realpathSync(tmpdir())
const roots: string[] = []
afterAll(() => {
  for (const root of roots) safeRemoveSync(root, { within: TMP, allowedRoots: [TMP], allowMissing: true })
})

const OLD_KEY = "@km/work/alias-pilot"
const RENAMED_KEY = "@km/work/renamed-alias-pilot"
const UNKNOWN_KEY = "@km/work/never-authored-pilot"
const KM_BINARY = "/hh/dev/node_modules/.bin/km"

/**
 * km's declaration, verbatim but for the binary, which becomes a stub answering `bd resolve` as km does once the
 * alias append has landed: the old key and the renamed key are one issue; anything else is not in saved state.
 */
function kmDeclaration(root: string): string {
  const stub = join(root, "km-resolve-stub.sh")
  writeFileSync(
    stub,
    [
      "#!/bin/sh",
      'raw=""; previous=""',
      'for arg in "$@"; do if [ "$previous" = resolve ]; then raw="$arg"; fi; previous="$arg"; done',
      'case "$raw" in',
      `  ${OLD_KEY}|${RENAMED_KEY}) printf '{"keys":["k-31538"]}\\n' ;;`,
      `  *) printf '"%s": issue not found in saved state\\n' "$raw" >&2; exit 1 ;;`,
      "esac",
      "",
    ].join("\n"),
  )
  chmodSync(stub, 0o755)
  const declared = readFileSync(join(import.meta.dirname, "fixtures", "31538-km-issues.yml"), "utf8")
  if (!declared.includes(`resolve: [${KM_BINARY}, `)) {
    throw new Error(`the 31538 fixture no longer declares resolve through ${KM_BINARY}; refresh the copy`)
  }
  return declared.replaceAll(KM_BINARY, stub)
}

type World = Readonly<{ git: Git; work: string }>

/** A code repository whose main carries km's issues.yml, pushed to a bare remote with an event queue. */
async function world(): Promise<World> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-31538-")))
  roots.push(root)
  const remote = join(root, "remote.git")
  const work = join(root, "work")
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", remote])
  await seed(["clone", "--quiet", remote, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), "{}\n")
  writeFileSync(join(work, "issues.yml"), kmDeclaration(root))
  await git(["add", ".yrd.yml", "issues.yml"])
  await git(["commit", "--quiet", "-m", "base"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const config = await readConfig(git, target, { branch: "main", remote: "origin" })
  if (config === undefined) throw new Error(`fixture target ${target} lost .yrd.yml`)
  await createEventQueue(createEventStore(work, "origin", selectionFor(git)), "main", target, config, new Date())
  return { git, work }
}

async function branch(w: World, name: string, messages: readonly string[]): Promise<void> {
  await w.git(["checkout", "--quiet", "-b", name, "main"])
  for (const message of messages) await w.git(["commit", "--quiet", "--allow-empty", "-m", message])
  await w.git(["checkout", "--quiet", "main"])
}

function submitted(w: World, name: string): Promise<Submitted> {
  return submit(w.git, "origin", {
    branch: name,
    submitter: "fixture",
    target: { remote: "origin", branch: "main" },
    sameIssue: issueComparer({ projectRoot: w.work, cwd: w.work, stderr: () => {} }),
  })
}

describe("31538: a renamed issue's two spellings bind one issue at submit", () => {
  it("a trailer with the old key and one with the renamed key bind exactly one issue", async () => {
    const w = await world()
    await branch(w, "task/renamed-issue", [
      `legacy bind\n\nRefs: ${OLD_KEY}`,
      `work after rename\n\nRefs: ${RENAMED_KEY}`,
    ])
    const result = await submitted(w, "task/renamed-issue")
    expect(result).toMatchObject({ branch: "task/renamed-issue", issue: { source: "binding" } })
    // A pair the comparer could not join would stack as two issues (#41245); one issue is the binding agreeing.
    expect(result.issue?.issues).toEqual([OLD_KEY])
  })

  it("one commit naming a key that resolves to nothing is refused by name", async () => {
    const w = await world()
    await branch(w, "task/unknown-issue", [`unknown bind\n\nRefs: ${RENAMED_KEY}\nRefs: ${UNKNOWN_KEY}`])
    const said = await submitted(w, "task/unknown-issue").then(
      (result) => `submitted: ${JSON.stringify(result)}`,
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    )
    expect(said).toContain("conflicting issue bindings")
    expect(said).toContain(`${UNKNOWN_KEY} no longer resolves`)
    expect(said).toContain("issue not found in saved state")
  })
})
