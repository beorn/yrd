/**
 * `derive:` (27176): the queue's compose regenerates a file whose inputs are the merged gitlinks, inside the merge,
 * and the candidate that leaves is still one two-parent merge whose submodule pin is the derived commit.
 *
 * @failure An author regenerates a derived file against gitlinks the merge has not decided, and two honest changes
 * conflict on it; or the queue's regeneration leaves the candidate without a frozen publication intent.
 * @level l2
 * @consumer the event queue's compose step (event-run.ts) through verifyCandidate
 * @testonly none
 * @reach fs-walk <fixture-only: every git listing reads a mkdtemp fixture repository, never the real tree>
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { createProcess, type Process } from "@yrd/process"
import { nativeGitExecutable } from "git-super/process"
import { gitSuperBin } from "../../../tests/support/git-super-bin.ts"
import { testGitIn as rawGitIn } from "../../../tests/support/test-git-in.ts"
import { DeriveFailed, deriveInWorktree } from "../src/derive.ts"
import { verifyCandidate } from "../src/verifying.ts"
import { createEventQueue, createEventStore, queueRun, readConfig, submit } from "../src/index.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true })
  }
})

type World = Readonly<{
  root: string
  work: string
  git: ReturnType<typeof rawGitIn>
  childRemote: string
  target: string
  head: string
  env: NodeJS.ProcessEnv
}>

const ROOT_URL = "https://github.com/example/derive-root.git"
const LIB_URL = "https://github.com/example/derive-lib.git"

/** git-super freezes a push intent only for hosted remotes: the fixture names GitHub-shaped URLs and rewrites them to the local bare repositories. */
function hostedEnv(rootRemote: string, childRemote: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${gitSuperBin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "protocol.file.allow",
    GIT_CONFIG_VALUE_0: "always",
    GIT_CONFIG_KEY_1: `url.${rootRemote}.insteadOf`,
    GIT_CONFIG_VALUE_1: ROOT_URL,
    GIT_CONFIG_KEY_2: `url.${childRemote}.insteadOf`,
    GIT_CONFIG_VALUE_2: LIB_URL,
  }
}

/**
 * A root with one submodule `lib`, both with bare remotes; `main` pins lib at L1 and the change `task/bump` pins it
 * at L2 (a commit on lib's main). `lib/derived.txt` is the file a derive regenerates from the pin.
 */
/**
 * `componentMain`: the change and the target pin lib EQUALLY (at L2, so the compose never examines lib) while lib's
 * main stands elsewhere — `descends`: at L3, a child of L2 that rewrote derived.txt, the shape a deferred round's
 * publication leaves (27170, 2026-10-02 18:02 PDT); `forks`: at L3', a child of L1 that rewrote derived.txt, so no
 * derived commit on L2 can fast-forward it; `published`: at L3 holding EXACTLY the derivation this change produces,
 * the shape a deferred round's publication leaves on retry (27170 round 2; dev11 run e1975a26).
 */
async function world(
  options: Readonly<{
    componentMain?: "descends" | "forks" | "published"
    removesChild?: boolean
  }> = {},
): Promise<World> {
  const root = mkdtempSync(join(tmpdir(), "yrd-derive-"))
  roots.push(root)
  const rootRemote = join(root, "root.git")
  const childRemote = join(root, "lib.git")
  const env = hostedEnv(rootRemote, childRemote)
  const gitIn = (cwd: string) => rawGitIn(cwd, undefined, undefined, { env })
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", rootRemote])
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", childRemote])
  const libWork = join(root, "lib-work")
  await seed(["clone", "--quiet", LIB_URL, libWork])
  const lib = gitIn(libWork)
  await lib(["config", "user.email", "lib@yrd.test"])
  await lib(["config", "user.name", "lib"])
  await lib(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(libWork, "lib.txt"), "one\n")
  writeFileSync(join(libWork, "derived.txt"), "derived-from: (none)\n")
  await lib(["add", "-A"])
  await lib(["commit", "--quiet", "-m", "lib one"])
  await lib(["push", "--quiet", "origin", "main"])
  const l1 = (await lib(["rev-parse", "HEAD"])).trim()

  const work = join(root, "work")
  await seed(["clone", "--quiet", ROOT_URL, work])
  const git = gitIn(work)
  await git(["config", "user.email", "queue@yrd.test"])
  await git(["config", "user.name", "yrd"])
  await git(["checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, "target.txt"), "base\n")
  writeFileSync(join(work, ".yrd.yml"), "{}\n")
  await git(["submodule", "add", "--quiet", LIB_URL, "lib"])
  if (options.removesChild === true) {
    // The removed submodule is NESTED at vendor/<name> - the brain8 shape - so the fixture exercises the RECURSIVE
    // base-gitlink read; a top-level path passes even with a non-recursive `git ls-tree`. The second submodule also
    // keeps `.gitmodules` non-empty when its own section goes: emptying it trips the declared-submodule reader
    // (`git config --get-regexp` exits 1 with no match), which no real repo does.
    await git(["submodule", "add", "--quiet", LIB_URL, "vendor/nested"])
  }
  await git(["add", "-A"])
  await git(["commit", "--quiet", "-m", "base"])
  await git(["push", "--quiet", "origin", "main"])
  const target = (await git(["rev-parse", "HEAD"])).trim()

  // lib moves on its main; the change records the new pin.
  writeFileSync(join(libWork, "lib.txt"), "two\n")
  await lib(["commit", "--quiet", "-am", "lib two"])
  await lib(["push", "--quiet", "origin", "main"])
  const l2 = (await lib(["rev-parse", "HEAD"])).trim()
  expect(l2).not.toBe(l1)
  await git(["checkout", "--quiet", "-b", "task/bump", "main"])
  await gitIn(join(work, "lib"))(["fetch", "--quiet", "origin"])
  await gitIn(join(work, "lib"))(["checkout", "--quiet", l2])
  await git(["add", "lib"])
  await git(["commit", "--quiet", "-m", "bump lib"])
  await git(["push", "--quiet", "origin", "task/bump"])
  if (options.removesChild === true) {
    // 28734: the change REMOVES the submodule. `git rm --cached` drops the gitlink from the index while the populated
    // working tree stays on disk, which is exactly the leftover the compose's own checkout leaves when a candidate
    // deletes a gitlink (the worktree is created at the target, so the submodule is materialized first).
    await git(["rm", "--quiet", "--cached", "vendor/nested"])
    await git(["config", "--file", ".gitmodules", "--remove-section", "submodule.vendor/nested"])
    await git(["add", ".gitmodules"])
    await git(["commit", "--quiet", "-m", "remove vendor/nested"])
    await git(["push", "--quiet", "origin", "task/bump"])
  }
  const head = (await git(["rev-parse", "HEAD"])).trim()
  await git(["checkout", "--quiet", "main"])
  if (options.componentMain === undefined) {
    return { root, work, git, childRemote, target, head, env }
  }

  // Equal pins: the target takes the bump too, and the change moves only a root file on top of it.
  await git(["merge", "--quiet", "--ff-only", "task/bump"])
  await git(["push", "--quiet", "origin", "main"])
  const equalTarget = (await git(["rev-parse", "HEAD"])).trim()
  await git(["checkout", "--quiet", "-B", "task/bump", "main"])
  writeFileSync(join(work, "target.txt"), "changed\n")
  await git(["commit", "--quiet", "-am", "a root-only change over the equal pin"])
  await git(["push", "--quiet", "--force", "origin", "task/bump"])
  const equalHead = (await git(["rev-parse", "HEAD"])).trim()
  await git(["checkout", "--quiet", "main"])
  // lib's main moves past (or beside) the pin, rewriting the derived file as a published derivation would.
  if (options.componentMain === "forks") {
    await lib(["checkout", "--quiet", l1])
  }
  writeFileSync(
    join(libWork, "derived.txt"),
    options.componentMain === "published" ? "derived-from: two\n" : "derived-from: a published derivation\n",
  )
  await lib(["commit", "--quiet", "-am", "chore(lib): derived.txt follows lib (published by an earlier round)"])
  await lib(["push", "--quiet", "--force", "origin", "HEAD:main"])
  // The queue clone's store still holds the main it last observed (L2 = the pin) under a FRESH git-super refresh
  // stamp, as the round that stopped the line did: its compose trusted that observation, derived on the pin, and the
  // recompose's own fresh read met the fork.
  await gitIn(join(work, "lib"))([
    "update-ref",
    "-m",
    `git-super component-main refresh ${LIB_URL}`,
    "refs/remotes/origin/main",
    l2,
  ])
  return { root, work, git, childRemote, target: equalTarget, head: equalHead, env }
}

/**
 * A derive that writes lib/derived.txt from lib's CONTENT (lib.txt at the settled pin) and prints its subject. It is
 * a function of the merged gitlinks: run again on the derived candidate it writes the same bytes. (A derive that
 * copied the pin of the submodule it writes into would never be — the compose's second run catches that.)
 */
function deriveScript(
  root: string,
  variant: "ok" | "root" | "fail" | "quiet" | "perfile" | "staged" | "declared" | "dirty" = "ok",
): string {
  const script = join(root, `derive-${variant}.sh`)
  const touchesLib =
    variant === "ok" || variant === "root" || variant === "fail" || variant === "declared" || variant === "dirty"
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      "set -e",
      touchesLib ? 'pin=$(git -C "$YRD_REPO/lib" show HEAD:lib.txt)' : "",
      variant === "fail" ? 'echo "derive broke on purpose" >&2; exit 7' : "",
      touchesLib ? 'printf "derived-from: %s\\n" "$pin" > "$YRD_REPO/lib/derived.txt"' : "",
      // Keyed on lib's commit COUNT, not its content: the second run on the derived candidate sees one more commit and
      // writes different bytes, so this derive is not a function of the merged gitlinks.
      variant === "dirty"
        ? 'printf "derived-from: %s commits\\n" "$(git -C "$YRD_REPO/lib" rev-list --count HEAD)" > "$YRD_REPO/lib/derived.txt"'
        : "",
      variant === "root" ? 'printf "root\\n" > "$YRD_REPO/root-derived.txt"' : "",
      variant === "declared" ? 'printf "declared\\n" > "$YRD_REPO/target.txt"' : "",
      variant === "quiet" ? 'echo "chore: nothing to derive"' : "",
      // The leftover is reported as every file under the removed path once the directory no longer holds a `.git`
      // file, so this variant reaches git's per-file form of the same leftover (the collapsed `vendor/nested/`
      // entry is the other form, which `quiet` reaches).
      variant === "perfile" ? 'rm -f "$YRD_REPO/vendor/nested/.git"\necho "chore: nothing to derive"' : "",
      variant === "staged"
        ? 'blob=$(printf "edited\\n" | git -C "$YRD_REPO" hash-object -w --stdin)\ngit -C "$YRD_REPO" update-index --add --cacheinfo 100644,$blob,vendor/nested/keep.txt\necho "chore: staged a tracked change under the removed submodule"'
        : "",
      touchesLib ? 'echo "chore(lib): derived.txt follows lib ${pin}"' : "",
      variant === "declared" ? 'echo "chore(lock): root file follows the merged pins"' : "",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  return script
}

async function compose(
  w: World,
  run: string | undefined,
  path: string,
  process?: Process,
  deriveRootPaths?: readonly string[],
) {
  const logDir = join(w.root, "logs", path)
  mkdirSync(logDir, { recursive: true })
  return verifyCandidate({
    git: w.git,
    env: w.env,
    ...(process === undefined ? {} : { process }),
    repo: w.work,
    targetHead: w.target,
    head: w.head,
    path: join(w.root, "candidates", path),
    message: `merge task/bump@${w.head.slice(0, 12)} into main\n\nChange: task/bump\nMerged-By: yrd`,
    noFetch: true,
    // As the queue runs it: the derived child objects are adopted into the queue clone's stores before the
    // worktree goes, which is where publication reads them.
    worktree: { env: w.env, populateReference: true },
    ...(run === undefined
      ? {}
      : {
          derive: {
            run,
            logDir,
            tmpdir: join(w.root, "tmp"),
            ...(deriveRootPaths === undefined ? {} : { rootPaths: deriveRootPaths }),
          },
        }),
  })
}

/**
 * Put the fixture's URL rewrites in the process environment for one test. Readers that run Git outside the injected
 * transport see only the ambient environment: Submit's verifier, Gitomic's event backend, and git-super's
 * synchronous module-store reads when a worktree that held a submodule is removed (30580).
 */
function ambientTransport(w: World): Disposable {
  for (const [key, value] of Object.entries(w.env)) {
    if (key.startsWith("GIT_CONFIG_")) {
      vi.stubEnv(key, value)
    }
  }
  return {
    [Symbol.dispose]() {
      vi.unstubAllEnvs()
    },
  }
}

describe("derive: the compose regenerates what the merged gitlinks decide", () => {
  /** @failure The carrier's native child loses options.env-selected Git policy or its explicit object/index context.
   * @level l2 @consumer queue derive with a launcher-selected helper and queue-owned object store
   * Existing compose cases use ambient URL rewrites, so cannot detect a native constructor ignoring caller env.
   */
  it.each([false, true])(
    "carries selected policy into native carrier Git (private objects: %s)",
    async (privateObjects) => {
      const w = await world()
      await w.git(["submodule", "update", "--init"])
      const bin = join(w.root, "observe-native")
      mkdirSync(bin)
      const observed = join(w.root, "carrier-git.jsonl")
      const realGit = nativeGitExecutable(w.env.PATH)
      writeFileSync(
        join(bin, "git"),
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs"',
          'import { spawnSync } from "node:child_process"',
          `const realGit = ${JSON.stringify(realGit)}`,
          "const args = process.argv.slice(2)",
          'if (process.env.GIT_INDEX_FILE?.includes("git-super-carrier-")) {',
          '  const helpers = spawnSync(realGit, ["config", "--get-all", "credential.helper"], { encoding: "utf8" })',
          '  const ssh = spawnSync(realGit, ["config", "--get", "protocol.ssh.allow"], { encoding: "utf8" })',
          "  if (helpers.error) throw helpers.error",
          "  if (ssh.error) throw ssh.error",
          `  appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ args, helpers: helpers.stdout.trimEnd().split("\\n"), ssh: ssh.stdout.trim(), index: process.env.GIT_INDEX_FILE, objects: process.env.GIT_OBJECT_DIRECTORY, prompt: process.env.GIT_TERMINAL_PROMPT, inheritedToken: process.env.GH_TOKEN !== undefined }) + "\\n")`,
          "}",
          'const ran = spawnSync(realGit, args, { stdio: "inherit" })',
          "if (ran.error) throw ran.error",
          "process.exit(ran.status ?? 2)",
          "",
        ].join("\n"),
        { mode: 0o755 },
      )
      const objects = privateObjects
        ? { directory: join(w.root, "derived-objects"), alternates: [join(w.work, ".git", "objects")] }
        : undefined
      if (objects !== undefined) {
        mkdirSync(objects.directory)
      }
      const env = {
        ...w.env,
        PATH: `${bin}:${w.env.PATH}`,
        YRD_GITHUB_CREDENTIAL_HELPER: "!false",
        GH_TOKEN: "fixture-not-a-secret",
      }
      const beforeIndex = (await w.git(["write-tree"])).trim()
      const derived = await deriveInWorktree({
        cwd: w.work,
        repo: w.work,
        candidate: w.target,
        targetHead: w.target,
        env,
        selection: w.git.selection,
        ...(objects === undefined ? {} : { gitOptions: { objects } }),
        derive: {
          run: 'printf "derived root\\n" > "$YRD_REPO/target.txt"; echo "derive root"',
          rootPaths: ["target.txt"],
          logDir: join(w.root, "derive-logs"),
          tmpdir: join(w.root, "derive-tmp"),
        },
      })
      if (derived === undefined) {
        throw new Error("fixture derive produced no carrier")
      }
      expect(existsSync(observed), "options.env must select the actual private-index carrier child").toBe(true)
      const rows = readFileSync(observed, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              args: string[]
              helpers: string[]
              ssh: string
              index: string
              objects?: string
              prompt: string
              inheritedToken: boolean
            },
        )
      expect(rows.some((row) => row.args.includes("commit-tree"))).toBe(true)
      for (const row of rows) {
        expect(row).toMatchObject({ helpers: ["", "!false"], ssh: "never", prompt: "0", inheritedToken: false })
        expect(row.index).not.toBe(join(w.work, ".git", "index"))
        if (objects !== undefined) {
          expect(row.objects).toBe(objects.directory)
        }
      }
      const selected = rawGitIn(w.work, undefined, undefined, {
        env: w.env,
        ...(objects === undefined ? {} : { objects }),
      })
      expect(await selected(["show", `${derived.carrier}:target.txt`])).toBe("derived root\n")
      expect((await w.git(["write-tree"])).trim()).toBe(beforeIndex)
      expect(readFileSync(join(w.work, "target.txt"), "utf8")).toBe("base\n")
      if (objects !== undefined) {
        await expect(w.git(["cat-file", "-e", `${derived.carrier}^{commit}`])).rejects.toThrow()
      }
    },
  )

  /** @failure 27176 AC1: child publication can precede verification or publish a different derived candidate.
   * @level l2 @consumer the real event queue's check and child-publication path
   */
  it("verifies the derived tree before publishing that exact candidate", async () => {
    const w = await world()
    // Submit's verifier and Gitomic's event backend read the ambient transport environment.
    using _fixtureEnvironment = ambientTransport(w)
    const target = { branch: "main", remote: "origin" }
    const config = await readConfig(w.git, w.target, target)
    if (config === undefined) {
      throw new Error("fixture target lost its declaration")
    }
    await createEventQueue(createEventStore(w.work, "origin", w.git.selection), "main", w.target, config, new Date())
    await submit(w.git, "origin", { branch: "task/bump", target, submitter: "fixture", issue: "@i/10-yrd/1" })
    const checked = join(w.root, "checked-candidate.txt")
    const check = join(w.root, "verify-derived.sh")
    writeFileSync(
      check,
      [
        "#!/bin/sh",
        "set -e",
        'test "$(cat lib/derived.txt)" = "derived-from: two"',
        `printf '%s\\n' "$YRD_CANDIDATE_SHA" > "${checked}"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    )
    const published: string[] = []
    await using real = createProcess({ cwd: w.work, env: w.env })
    const recording: Process = {
      ...real,
      async run(request) {
        if (request.argv.includes("--recurse-submodules=only")) {
          const refspec = request.argv.find((arg) => arg.endsWith(":refs/heads/main"))
          if (refspec === undefined) {
            throw new Error("child publication omitted its candidate")
          }
          const candidate = refspec.split(":")[0]!
          // This receipt exists only after the real merge check has inspected the derived file.
          expect(readFileSync(checked, "utf8").trim()).toBe(candidate)
          expect((await w.git(["ls-remote", "origin", "refs/heads/main"])).split("\t")[0]).toBe(w.target)
          published.push(candidate)
        }
        return real.run(request)
      },
    }
    const outcome = await queueRun({
      repo: w.work,
      target,
      targetSha: w.target,
      configBlob: config.blob,
      publicationReviewPaths: config.publicationReviewPaths,
      verdictPaths: config.verdictPaths,
      workdir: join(w.root, "queue"),
      tempRoot: join(w.root, "queue", "tmp"),
      git: w.git,
      env: w.env,
      process: recording,
      populateReference: true,
      derive: deriveScript(w.root),
      checks: [{ name: "verified-derived", run: check }],
      notify: [],
    })
    expect(outcome).toMatchObject({ exitCode: 0, merged: ["task/bump"] })
    const landed = (await w.git(["ls-remote", "origin", "refs/heads/main"])).split("\t")[0]!
    expect(published).toEqual([landed])
    expect(readFileSync(checked, "utf8").trim()).toBe(landed)
    const pin = (await w.git(["rev-parse", `${landed}:lib`])).trim()
    const lib = rawGitIn(join(w.work, "lib"), undefined, undefined, { env: w.env })
    expect((await lib(["ls-remote", "origin", "refs/heads/main"])).split("\t")[0]).toBe(pin)
    expect((await lib(["show", `${pin}:derived.txt`])).trim()).toBe("derived-from: two")
  })

  it("commits the regenerated file on the settled pin and composes it in as a two-parent merge", async () => {
    const w = await world()
    const verified = await compose(w, deriveScript(w.root), "ok")
    if (verified.state !== "verified") {
      throw new Error(`compose failed: ${verified.verifying.detail.message}`)
    }
    const { candidate, derived } = verified.verifying
    expect(derived).toBeDefined()
    if (derived === undefined) {
      throw new Error("no derivation recorded")
    }
    // The land compares-and-swaps the target onto the candidate's FIRST parent, so a derived candidate's parents
    // are the target and the change head — exactly a plain compose's — while its tree carries the derived pin.
    const parents = (await w.git(["show", "-s", "--format=%P", candidate])).trim().split(" ")
    expect(parents).toEqual([w.target, w.head])
    expect(derived.composed).not.toBe(candidate)
    // The re-parent composes nothing (@cto ec79133a): the candidate carries the recompose's tree unchanged, and only
    // its parents differ from the recompose's [composed, carrier].
    expect(derived.recomposed).not.toBe(candidate)
    expect((await w.git(["rev-parse", `${candidate}^{tree}`])).trim()).toBe(
      (await w.git(["rev-parse", `${derived.recomposed}^{tree}`])).trim(),
    )
    expect((await w.git(["show", "-s", "--format=%P", derived.recomposed])).trim().split(" ")).toEqual([
      derived.composed,
      derived.carrier,
    ])
    expect((await w.git(["rev-parse", `${derived.carrier}:lib`])).trim()).toBe(
      (await w.git(["rev-parse", `${candidate}:lib`])).trim(),
    )
    const pin = (await w.git(["rev-parse", `${candidate}:lib`])).trim()
    expect(derived.submodules).toEqual([{ path: "lib", from: expect.any(String), to: pin }])
    const l2 = (await w.git(["rev-parse", `${w.head}:lib`])).trim()
    expect(derived.submodules[0]?.from).toBe(l2)
    const lib = rawGitIn(join(w.work, "lib"), undefined, undefined, { env: w.env })
    expect((await lib(["show", "-s", "--format=%s", pin])).trim()).toBe("chore(lib): derived.txt follows lib two")
    expect(derived.subject).toBe("chore(lib): derived.txt follows lib two")
    expect((await lib(["show", `${pin}:derived.txt`])).trim()).toBe("derived-from: two")
    expect((await lib(["show", "-s", "--format=%P", pin])).trim()).toBe(l2)
    // Landing readers use one canonical subject; derivation details stay in the body (27205).
    const message = await w.git(["show", "-s", "--format=%B", candidate])
    expect(message.split("\n")[0]).toBe(`merge task/bump@${w.head.slice(0, 12)} into main`)
    expect(message).toContain("derived into")
    expect(message).toContain("Change: task/bump")
    expect(message).toMatch(/Git-Super-Push:/u)
    // The pin is reachable from the queue clone, where publication reads it.
    await lib(["cat-file", "-e", `${pin}^{commit}`])
  })

  it("leaves the plain merge alone when the command changes nothing", async () => {
    const w = await world()
    const noop = join(w.root, "noop.sh")
    writeFileSync(noop, "#!/bin/sh\necho nothing to derive\n", { mode: 0o755 })
    const verified = await compose(w, noop, "noop")
    if (verified.state !== "verified") {
      throw new Error(`compose failed: ${verified.verifying.detail.message}`)
    }
    expect(verified.verifying.derived).toBeUndefined()
    const parents = (await w.git(["show", "-s", "--format=%P", verified.verifying.candidate])).trim().split(" ")
    expect(parents).toEqual([w.target, w.head])
    const plain = await compose(w, undefined, "plain")
    if (plain.state !== "verified") {
      throw new Error("plain compose failed")
    }
    expect((await w.git(["rev-parse", `${plain.verifying.candidate}:lib`])).trim()).toBe(
      (await w.git(["rev-parse", `${verified.verifying.candidate}:lib`])).trim(),
    )
  })

  it("builds the derived commit on the component's main when main already descends from the merged pin", async () => {
    // Run the derive step itself on the queue clone standing at the change (lib at the pin, as a compose that
    // trusted its cached main observation leaves it): git-super raises an equal pin only when it reads main afresh.
    const w = await world({ componentMain: "descends" })
    const lib = rawGitIn(join(w.work, "lib"), undefined, undefined, { env: w.env })
    const pin = (await w.git(["rev-parse", `${w.head}:lib`])).trim()
    const main = (await lib(["ls-remote", "origin", "refs/heads/main"])).split("\t")[0]?.trim()
    if (main === undefined) {
      throw new Error("lib has no main at its remote")
    }
    expect(main).not.toBe(pin)
    expect((await lib(["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(pin)
    await w.git(["checkout", "--quiet", "task/bump"])
    await w.git(["submodule", "--quiet", "update", "--init", "lib"])
    expect((await lib(["rev-parse", "HEAD"])).trim()).toBe(pin)
    const logDir = join(w.root, "logs", "on-main")
    mkdirSync(logDir, { recursive: true })
    const derived = await deriveInWorktree({
      cwd: w.work,
      repo: w.work,
      candidate: w.head,
      targetHead: w.target,
      derive: { run: deriveScript(w.root), logDir, tmpdir: join(w.root, "tmp") },
      env: w.env,
    })
    if (derived === undefined) {
      throw new Error("no derivation recorded")
    }
    const to = derived.submodules[0]?.to
    expect(derived.submodules).toEqual([{ path: "lib", from: pin, to }])
    // main's child, so publication fast-forwards main; the content is the derive's, not the stale publication's.
    expect((await lib(["show", "-s", "--format=%P", to as string])).trim()).toBe(main)
    expect((await lib(["show", `${to}:derived.txt`])).trim()).toBe("derived-from: two")
    expect(readFileSync(join(logDir, "derive-base.log"), "utf8")).toContain("built on main")
    expect((await w.git(["rev-parse", `${derived.carrier}:lib`])).trim()).toBe(to)
  })

  it("reuses the derivation the component's main already holds: the pin is main and no sibling commit is written", async () => {
    const w = await world({ componentMain: "published" })
    const lib = rawGitIn(join(w.work, "lib"), undefined, undefined, { env: w.env })
    const pin = (await w.git(["rev-parse", `${w.head}:lib`])).trim()
    const main = (await lib(["ls-remote", "origin", "refs/heads/main"])).split("\t")[0]?.trim()
    if (main === undefined) {
      throw new Error("lib has no main at its remote")
    }
    await w.git(["checkout", "--quiet", "task/bump"])
    await w.git(["submodule", "--quiet", "update", "--init", "lib"])
    const logDir = join(w.root, "logs", "published")
    mkdirSync(logDir, { recursive: true })
    const derived = await deriveInWorktree({
      cwd: w.work,
      repo: w.work,
      candidate: w.head,
      targetHead: w.target,
      derive: { run: deriveScript(w.root), logDir, tmpdir: join(w.root, "tmp") },
      env: w.env,
    })
    if (derived === undefined) {
      throw new Error("no derivation recorded")
    }
    expect(derived.submodules).toEqual([{ path: "lib", from: pin, to: main }])
    expect((await lib(["rev-parse", "HEAD"])).trim()).toBe(main)
    expect((await w.git(["rev-parse", `${derived.carrier}:lib`])).trim()).toBe(main)
    expect(readFileSync(join(logDir, "derive-base.log"), "utf8")).toContain("reuses it, no commit written")
  })

  it("a failed component-main refresh refuses the derivation by name instead of reading the stored ref", async () => {
    // 29750 (@cto ruling: refuse by name, never prove-and-continue). Before this, a failed refresh was recorded in
    // derive-base.log and the derive then read the STORED refs/remotes/origin/main and built on it - the 27176 fork
    // reached through a failed refresh. The stored ref here is a real, readable main at the merged pin, so a derive
    // that reads it succeeds quietly; this row can only pass if the reader refuses.
    const w = await world({ componentMain: "descends" })
    const lib = rawGitIn(join(w.work, "lib"), undefined, undefined, { env: w.env })
    const pin = (await w.git(["rev-parse", `${w.head}:lib`])).trim()
    expect((await lib(["rev-parse", "refs/remotes/origin/main"])).trim()).toBe(pin)
    await w.git(["checkout", "--quiet", "task/bump"])
    await w.git(["submodule", "--quiet", "update", "--init", "lib"])
    // The refresh cannot succeed: the store's remote is gone. The stored ref stays readable, which is the trap.
    await lib(["remote", "set-url", "origin", join(w.root, "no-such-remote.git")])
    const logDir = join(w.root, "logs", "stale")
    mkdirSync(logDir, { recursive: true })
    const failure = await deriveInWorktree({
      cwd: w.work,
      repo: w.work,
      candidate: w.head,
      targetHead: w.target,
      derive: { run: deriveScript(w.root), logDir, tmpdir: join(w.root, "tmp") },
      env: w.env,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DeriveFailed)
    if (!(failure instanceof DeriveFailed)) {
      throw new Error("expected DeriveFailed")
    }
    expect(failure.message).toMatch(/refreshing refs\/remotes\/origin\/main in .* failed/u)
    expect(failure.message).toMatch(/refuses rather than reading a stored ref it cannot prove current/u)
    const log = readFileSync(join(logDir, "derive-base.log"), "utf8")
    expect(log).toContain("the derivation refuses")
    // Nothing was derived on the stored ref: no commit was built on main, and the change keeps its pin.
    expect(log).not.toContain("built on main")
    expect((await lib(["rev-parse", "HEAD"])).trim()).toBe(pin)
  })

  it("a recompose the component refuses sticks the change by name, never the run", async () => {
    const w = await world({ componentMain: "forks" })
    const failure = await compose(w, deriveScript(w.root), "forked").catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DeriveFailed)
    if (!(failure instanceof DeriveFailed)) {
      throw new Error("expected DeriveFailed")
    }
    expect(failure.message).toMatch(/composing the carrier \S+ into \S+ returned failed/u)
    expect(failure.message).toMatch(/derived\.txt/u)
    expect(readFileSync(join(w.root, "logs", "forked", "derive-base.log"), "utf8")).toContain("does not descend")
  })

  it("a root change the target did not declare stops the compose by name", async () => {
    const w = await world()
    await expect(compose(w, deriveScript(w.root, "root"), "root")).rejects.toThrow(
      /root-derived\.txt outside every submodule; a derive may only regenerate files inside a submodule and the root paths the target declares/u,
    )
  })

  /** @cto ad64e4ba condition 2: the derive-again proof holds only while it runs, so the compose proves it on the final
   * candidate — a derive that writes different bytes on the second run is not a function of the merged gitlinks, and
   * the change is stuck by name before any candidate exists to publish. Remove the derive-again block in
   * verifying.ts and this row fails: the compose returns a candidate instead of refusing.
   */
  it("a derive that changes again on the derived candidate stops the compose by name, before any candidate", async () => {
    const w = await world()
    const failure = await compose(w, deriveScript(w.root, "dirty"), "dirty").catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DeriveFailed)
    if (!(failure instanceof DeriveFailed)) {
      throw new Error("expected DeriveFailed")
    }
    expect(failure.message).toMatch(
      /a second run on the derived candidate changed lib again; derive must be a function of the merged gitlinks/u,
    )
    // The compose discarded its worktree instead of returning a candidate: nothing publishable was left behind.
    expect(existsSync(join(w.root, "candidates", "dirty"))).toBe(false)
  })

  /** hh #38155, @cto dcf4a12e condition 1: the target names exactly one root path, and the file the derive regenerates
   * there rides the same carrier as the pins — so the composed tree never pairs a raised pin with a stale root file.
   */
  it("a declared root file rides the carrier beside the derived pin, in one commit on the target", async () => {
    const w = await world()
    const verified = await compose(w, deriveScript(w.root, "declared"), "declared", undefined, ["target.txt"])
    expect(verified.state).toBe("verified")
    if (verified.state !== "verified") {
      throw new Error("declared root file refused")
    }
    const derived = verified.verifying.derived
    expect(derived?.files.map((file) => file.path)).toEqual(["target.txt"])
    expect(derived?.submodules.map((entry) => entry.path)).toEqual(["lib"])
    const carrier = derived?.carrier as string
    expect((await w.git(["rev-list", "--parents", "-n", "1", carrier])).trim()).toMatch(
      new RegExp(`^${carrier} ${w.target}$`, "u"),
    )
    expect((await w.git(["show", `${carrier}:target.txt`])).trim()).toBe("declared")
    expect((await w.git(["ls-tree", "--object-only", carrier, "lib"])).trim()).toBe(
      derived?.submodules.find((entry) => entry.path === "lib")?.to,
    )
  })

  it("a failing command stops the compose with its exit and log, never a candidate", async () => {
    const w = await world()
    const failure = await compose(w, deriveScript(w.root, "fail"), "fail").catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DeriveFailed)
    if (!(failure instanceof DeriveFailed)) {
      throw new Error("expected DeriveFailed")
    }
    expect(failure.message).toMatch(/exit 7/u)
    expect(failure.message).toMatch(/log /u)
    const log = /log (\S+)/u.exec(failure.message)?.[1]
    expect(log).toBeDefined()
    expect(readFileSync(log as string, "utf8")).toContain("derive broke on purpose")
  })

  /** @failure 28734: a candidate that REMOVES a submodule leaves the submodule's populated working tree behind, the
   * compose reports it as one untracked `lib/` entry, and the guard blamed the derive for a change the CHECKOUT made —
   * so no submodule removal could land through the queue.
   * @level l2 @consumer the event queue's compose step (event-run.ts) through verifyCandidate and deriveInWorktree
   */
  it("admits the leftover of a submodule the candidate removes, and a run that only reconciled it derives nothing", async () => {
    const w = await world({ removesChild: true })
    using _fixtureEnvironment = ambientTransport(w)
    const verified = await compose(w, deriveScript(w.root, "quiet"), "removed")
    expect(verified.state).toBe("verified")
    expect(verified.verifying.state).toBe("verified")
    const candidate = (verified.verifying as Readonly<{ candidate: string }>).candidate
    // The landed candidate is the plain compose: the REMOVED submodule is gone and nothing was derived on a carrier.
    expect((await w.git(["ls-tree", candidate, "vendor/nested"])).trim()).toBe("")
    expect(verified.verifying.gitlinks.some((row) => row.path === "vendor/nested")).toBe(false)
  })

  /** @failure 28734: git reports the removed submodule's leftover in two shapes - the collapsed `vendor/nested/`
   * entry (the directory still holds a `.git` file) and one entry per file under it. Both are the checkout's, so
   * both must be admitted; a fix that only matched the collapsed entry would still refuse the real case.
   * @level l2 @consumer the event queue's compose step (event-run.ts) through verifyCandidate and deriveInWorktree
   */
  it("admits the per-file form of the removed submodule's leftover", async () => {
    const w = await world({ removesChild: true })
    using _fixtureEnvironment = ambientTransport(w)
    const verified = await compose(w, deriveScript(w.root, "perfile"), "perfile")
    expect(verified.state).toBe("verified")
    const candidate = (verified.verifying as Readonly<{ candidate: string }>).candidate
    expect((await w.git(["ls-tree", candidate, "vendor/nested"])).trim()).toBe("")
  })

  /** @failure 28734: the exception for a removed submodule admits only untracked content under it. A TRACKED change
   * under the removed path is a real root change and must keep refusing, or the guard would swallow any write that
   * happened to land under a path a candidate deleted.
   * @level l2 @consumer the event queue's compose step (event-run.ts) through verifyCandidate and deriveInWorktree
   */
  it("still refuses a tracked change under the path of a submodule the candidate removes", async () => {
    const w = await world({ removesChild: true })
    using _fixtureEnvironment = ambientTransport(w)
    await expect(compose(w, deriveScript(w.root, "staged"), "staged")).rejects.toThrow(
      /vendor\/nested\/keep\.txt.*outside every submodule; a derive may only regenerate files inside a submodule and the root paths the target declares/u,
    )
  })
})
