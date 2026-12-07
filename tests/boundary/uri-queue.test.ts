/**
 * @failure A host-started queue accepts a URI but borrows the caller's checkout,
 * creates a clone at a non-canonical path, or cannot merge from its owned clone.
 * @level l3 (real CLI process, bare remote, submit, clone and merge)
 * @consumer Hab starting a queue service on a machine with no checkout.
 * @reach fs-walk <fixture-only: real Git commands traverse temporary repositories and workdir>
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { parseQueueAddress, queueDirectory } from "../../packages/yrd-cli/src/address.ts"
import { git } from "./fixture.ts"
import { markQueueServed } from "../../packages/yrd-cli/tests/support/yrd-entry.ts"
import { resolveQueueWorkdir } from "../../packages/yrd-cli/src/queue-location.ts"
import { installSelectedGit } from "../../packages/yrd-cli/tests/support/selected-git.ts"
import { birthEventQueue } from "../../packages/yrd-cli/tests/support/event-queue-birth.ts"
import { resolveGitSelection } from "../../packages/yrd-queue-core/src/git.ts"
import { testGitIn as gitIn } from "../support/test-git-in.ts"
import { publishMovedGitlinks } from "../../packages/yrd-queue-core/src/submit.ts"
import { runYrdProcess } from "../../packages/yrd-cli/src/cli.ts"

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..")
const roots: string[] = []
const gitSuperBin = resolve(Bun.resolveSync("git-super", import.meta.dirname), "../../bin")

/**
 * An author-side Yrd call, in process, with the author as the service Yrd ships from (hh 41009, @cto 1ec38cb8). A
 * subprocess names its service from its own install, which is never this row's throwaway repository, so local intake
 * there rightly refuses the row's workdir. `ownLocation` is the existing in-process seam; the env it needs is set for
 * the call alone and restored after.
 */
async function authorYrd(
  author: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const saved = Object.entries(env).map(([name]) => [name, process.env[name]] as const)
  Object.assign(process.env, env)
  let stdout = ""
  let stderr = ""
  try {
    const code = await runYrdProcess([process.execPath, join(REPO_ROOT, "bin/yrd.ts"), ...args], {
      localBranchProtections: null,
      cwd,
      ownLocation: author,
      color: false,
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    })
    return { code, stdout, stderr }
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function gitSubcommand(args: readonly string[]): Readonly<{ name: string; tail: readonly string[] }> | undefined {
  const withValue = new Set(["--git-dir", "--work-tree", "--namespace", "--config-env", "-C", "-c"])
  const alone = new Set([
    "--bare",
    "--no-pager",
    "--paginate",
    "--literal-pathspecs",
    "--glob-pathspecs",
    "--noglob-pathspecs",
    "--icase-pathspecs",
    "--no-replace-objects",
    "--no-lazy-fetch",
  ])
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (withValue.has(arg)) {
      index++
      continue
    }
    if (alone.has(arg) || /^(?:--git-dir|--work-tree|--namespace|--config-env)=/u.test(arg)) continue
    if (arg.startsWith("-")) return undefined
    return { name: arg, tail: args.slice(index + 1) }
  }
  return undefined
}

afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

describe("a queue started by address on a host with no checkout", () => {
  it("run owns its canonical clone and merges an admitted change", async () => {
    const root = mkdtempSync(join(tmpdir(), "yrd-uri-queue-"))
    roots.push(root)
    const remote = join(root, "remote.git")
    const author = join(root, "author")
    const outside = join(root, "outside")
    const workdir = join(root, "state", "yrd")
    mkdirSync(outside)

    await git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote)
    await git(root, "clone", "--quiet", remote, author)
    await git(author, "config", "user.name", "queue author")
    await git(author, "config", "user.email", "author@example.invalid")
    await git(author, "checkout", "--quiet", "-b", "main")
    const delivered = join(root, "delivered.jsonl")
    // Both entries read notify.sh and the setup's .ready from the target checkout, so they declare tree: true (#41244).
    writeFileSync(join(author, "notify.sh"), `test -f .ready || exit 41\ncat >> '${delivered}'\n`)
    writeFileSync(
      join(author, ".yrd.yml"),
      'setup: "printf ready > .ready"\nnotify: [{first: {on: [merged], run: "sh notify.sh", tree: true}}, {second: {on: [merged], run: "sh notify.sh", tree: true}}]\n',
    )
    await git(author, "add", ".yrd.yml", "notify.sh")
    await git(author, "commit", "--quiet", "-m", "declare main queue")
    await git(author, "push", "--quiet", "origin", "main")
    await birthEventQueue(author, "main", { localStore: false })
    await git(author, "checkout", "--quiet", "-b", "task/uri")
    writeFileSync(join(author, "change.txt"), "from uri\n")
    writeFileSync(join(author, "notify.sh"), "exit 42\n")
    await git(author, "add", "change.txt", "notify.sh")
    await git(author, "commit", "--quiet", "-m", "change from uri")

    // T1: the selected executable must own URI resolution and clone creation,
    // before the queue core runs. Native-only outcomes missed that early escape.
    const selected = await installSelectedGit(author)
    const selectionConfig = join(root, "selected.gitconfig")
    await git(
      root,
      "config",
      "--file",
      selectionConfig,
      "yrd.git",
      JSON.stringify({ executable: selected.executable, contract: "native" }),
    )

    await git(root, "config", "--file", selectionConfig, "user.name", "URI Queue Test")
    await git(root, "config", "--file", selectionConfig, "user.email", "uri-queue@example.invalid")

    // 25196: env list is an owning-repository read. A native Git fallback
    // returns plausible rows, so only the selected executable's call log
    // distinguishes the correct path from the unselected one.
    const beforeEnvList = selected.readCalls().length
    const envList = Bun.spawn(["bun", join(REPO_ROOT, "bin/yrd.ts"), "env", "list", "--json"], {
      cwd: author,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: selectionConfig,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "yrd.workdir",
        GIT_CONFIG_VALUE_0: workdir,
        // The same root through YRD_WORKDIR, which outranks git config and which the test pin sets (hh 38659).
        YRD_WORKDIR: workdir,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [envListOut, envListErr, envListExit] = await Promise.all([
      new Response(envList.stdout).text(),
      new Response(envList.stderr).text(),
      envList.exited,
    ])
    expect(envListExit, `${envListErr}\n${envListOut}`).toBe(0)
    expect(
      selected
        .readCalls()
        .slice(beforeEnvList)
        .some(({ cwd, args }) => cwd === author && args[0] === "worktree"),
    ).toBe(true)

    // Mirror refresh has a separate CLI entry and injects runners for each
    // repository it visits. Its owning-repo reads use the chosen executable.
    await git(author, "config", "yrd.mirror", join(root, "mirrors"))
    const beforeMirror = selected.readCalls().length
    const mirror = Bun.spawn(["bun", join(REPO_ROOT, "bin/yrd.ts"), "mirror", "refresh", "--json"], {
      cwd: author,
      env: { ...process.env, GIT_CONFIG_GLOBAL: selectionConfig },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [mirrorOut, mirrorErr, mirrorExit] = await Promise.all([
      new Response(mirror.stdout).text(),
      new Response(mirror.stderr).text(),
      mirror.exited,
    ])
    expect(mirrorExit, `${mirrorErr}\n${mirrorOut}`).toBe(0)
    expect(
      selected
        .readCalls()
        .slice(beforeMirror)
        .some(({ cwd, args }) => cwd === author && args[0] === "config"),
    ).toBe(true)
    expect(
      selected
        .readCalls()
        .slice(beforeMirror)
        .some(({ cwd, args }) => cwd === author && args[0] === "ls-tree"),
    ).toBe(true)

    // Since local intake (468ffe134) submit files a request in the author's service; the round below admits it.
    await git(author, "config", "--local", "yrd.workdir", workdir)
    // The round that admits it runs below; a queue no round has ever run in refuses the submit (41167).
    markQueueServed(
      (await resolveQueueWorkdir(author, "main", { ...process.env, YRD_WORKDIR: workdir }, author)).workdir,
    )
    const submit = await authorYrd(
      author,
      author,
      { YRD_WORKDIR: workdir },
      "submit",
      "task/uri",
      "--queue",
      "main",
      "--submitter",
      "@dev/3",
      "--json",
    )
    expect(submit.code, `${submit.stderr}\n${submit.stdout}`).toBe(0)
    expect(JSON.parse(submit.stdout)).toMatchObject({ requested: true, branch: "task/uri" })
    expect(await git(remote, "for-each-ref", "--format=%(refname)", "refs/yrd/main/changes/")).toBe("")

    const address = `${remote}#main`
    for (const verb of ["pause", "resume"]) {
      const transition = Bun.spawn(
        [
          "bun",
          join(REPO_ROOT, "bin/yrd.ts"),
          "queue",
          verb,
          "--queue",
          address,
          ...(verb === "pause" ? ["--reason", "inspect admitted change"] : []),
          "--json",
        ],
        {
          cwd: outside,
          env: {
            ...process.env,
            PATH: `${gitSuperBin}:${process.env.PATH ?? ""}`,
            GIT_CONFIG_GLOBAL: selectionConfig,
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "yrd.workdir",
            GIT_CONFIG_VALUE_0: workdir,
            // The same root through YRD_WORKDIR, which outranks git config and which the test pin sets (hh 38659).
            YRD_WORKDIR: workdir,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [stdout, stderr, code] = await Promise.all([
        new Response(transition.stdout).text(),
        new Response(transition.stderr).text(),
        transition.exited,
      ])
      expect(code, stderr).toBe(0)
      expect(JSON.parse(stdout)).toMatchObject({ kind: verb === "pause" ? "paused" : "resumed" })
    }
    // The round runs in process from outside any checkout, under the author's service, which its intake must match.
    const {
      stdout,
      stderr,
      code: exitCode,
    } = await authorYrd(
      author,
      outside,
      {
        PATH: `${gitSuperBin}:${process.env.PATH ?? ""}`,
        GIT_CONFIG_GLOBAL: selectionConfig,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "yrd.workdir",
        GIT_CONFIG_VALUE_0: workdir,
        // The same root through YRD_WORKDIR, which outranks git config and which the test pin sets (hh 38659).
        YRD_WORKDIR: workdir,
      },
      "queue",
      "run",
      "--queue",
      address,
      "--json",
    )
    expect(stdout.trim(), `${exitCode}\n${stderr}`).not.toBe("")
    const result = JSON.parse(stdout) as { exitCode: number; merged: string[]; log: string }
    expect(exitCode, `${stderr}\n${stdout}\n${readFileSync(result.log, "utf8")}`).toBe(0)
    const owned = queueDirectory(workdir, parseQueueAddress(address))
    expect(existsSync(owned)).toBe(true)
    const selectedCalls = selected.readCalls()
    expect(selectedCalls.some(({ cwd, args }) => cwd === dirname(owned) && args[0] === "clone")).toBe(true)
    expect(selectedCalls.some(({ cwd, args }) => cwd === owned && args[0] === "remote")).toBe(true)
    // Since local intake (468ffe134) the author never publishes: the queue clone reads the author's head and makes the
    // one atomic, leased event push itself (@cto 1ec38cb8). A bare-store command (`--git-dir`) runs inside the store
    // (gitomic a63a093, hh 37460), so clone-side calls report `owned` or `owned/.git`.
    const ownedStore = (await git(owned, "rev-parse", "--absolute-git-dir")).trim()
    const atOwned = (cwd: string): boolean => cwd === owned || cwd === ownedStore
    const head = (await git(author, "rev-parse", "refs/heads/task/uri")).trim()
    expect(
      selectedCalls.some(
        ({ cwd, args }) =>
          atOwned(cwd) &&
          gitSubcommand(args)?.name === "fetch" &&
          args.includes(author) &&
          args.some((arg) => arg.startsWith(`${head}:`)),
      ),
      "the queue clone did not read the author's head with selected Git",
    ).toBe(true)
    // Gitomic places global options before the subcommand. The admission is the push that publishes the task branch.
    const admission = selectedCalls
      .filter(({ cwd }) => atOwned(cwd))
      .map(({ args }) => gitSubcommand(args))
      .find((call) => call?.name === "push" && call.tail.includes(`${head}:refs/heads/task/uri`))
    expect(admission, "selected Git saw no admission push from the queue clone").toBeDefined()
    expect(admission?.tail).toContain("--atomic")
    // Three leases in one atomic event push: task branch, change chain, and
    // queue tip. The queue tip fences intake against a racing maintenance event.
    const leases = admission?.tail.filter((arg) => arg.startsWith("--force-with-lease=")) ?? []
    expect(leases).toHaveLength(3)
    expect(leases.some((arg) => arg.startsWith("--force-with-lease=refs/yrd/main/queue:"))).toBe(true)
    expect(leases.some((arg) => arg.startsWith("--force-with-lease=refs/heads/task/uri:"))).toBe(true)
    expect(leases.some((arg) => arg.startsWith("--force-with-lease=refs/yrd/main/changes/task/uri:"))).toBe(true)
    expect(result, `${stderr}\n${readFileSync(result.log, "utf8")}`).toMatchObject({
      exitCode: 0,
      merged: ["task/uri"],
    })
    // Since #41244 the round returns before its merged notices are delivered: it journals them and starts a detached
    // drain by re-entering its own process. In this file the round runs inside the test worker, which is not a yrd
    // entry to re-enter, so the drain is run here by its own verb, as the detached child would.
    const drained = await authorYrd(
      author,
      outside,
      {
        PATH: `${gitSuperBin}:${process.env.PATH ?? ""}`,
        GIT_CONFIG_GLOBAL: selectionConfig,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "yrd.workdir",
        GIT_CONFIG_VALUE_0: workdir,
        YRD_WORKDIR: workdir,
      },
      "queue",
      "drain-notify",
      "--queue",
      address,
    )
    expect(drained.code, `${drained.stderr}\n${drained.stdout}`).toBe(0)
    const receipts = (existsSync(delivered) ? readFileSync(delivered, "utf8").trim().split("\n") : []).map((line) =>
      JSON.parse(line),
    )
    expect(receipts, `${drained.stderr}\n${drained.stdout}`).toHaveLength(2)
    for (const receipt of receipts) expect(receipt).toMatchObject({ record: "merged" })
    expect(existsSync(join(owned, "notify.sh"))).toBe(false)
    // #28503: the pooled check tree is the one registered worktree a round keeps; since 34755 the outside-round
    // notifications borrow one pooled tree too, so the canonical clone keeps exactly those two beside itself.
    const registered = (await git(owned, "worktree", "list", "--porcelain"))
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
    expect(registered, registered.join("\n")).toHaveLength(3)
    expect(registered.filter((line) => line.includes(join("pool", "main", "candidate")))).toHaveLength(1)
    expect(registered.filter((line) => line.includes(join("pool", "outside-round", "notify")))).toHaveLength(1)
    const target = await git(remote, "rev-parse", "refs/heads/main")
    expect((await git(remote, "rev-list", "--parents", "-n", "1", target)).split(" ")).toHaveLength(3)

    // An event queue read with --fresh (the one read that fetches since 06c39fc06) must use the selected executable for its remote
    // fetch after the target moves.
    await git(author, "checkout", "--quiet", "main")
    await git(author, "pull", "--quiet", "--ff-only", "origin", "main")
    // A one-change train, so the terminal rows below can leave a change admitted but queued behind a merging lead.
    writeFileSync(join(author, ".yrd.yml"), "train: 1\n")
    await git(author, "add", ".yrd.yml")
    await git(author, "commit", "--quiet", "-m", "declare event queue")
    await git(author, "push", "--quiet", "origin", "main")
    const beforeEventRead = selected.readCalls().length
    const listing = Bun.spawn(
      ["bun", join(REPO_ROOT, "bin/yrd.ts"), "queue", "list", "--fresh", "--queue", address, "--json"],
      {
        cwd: owned,
        timeout: 15_000,
        env: {
          ...process.env,
          PATH: `${gitSuperBin}:${process.env.PATH ?? ""}`,
          GIT_CONFIG_GLOBAL: selectionConfig,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "yrd.workdir",
          GIT_CONFIG_VALUE_0: workdir,
          // The same root through YRD_WORKDIR, which outranks git config and which the test pin sets (hh 38659).
          YRD_WORKDIR: workdir,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [listOut, listErr, listExit] = await Promise.all([
      new Response(listing.stdout).text(),
      new Response(listing.stderr).text(),
      listing.exited,
    ])
    expect(listExit, `${listErr}\n${listOut}`).toBe(0)
    const eventReads = selected.readCalls().slice(beforeEventRead)
    expect(
      eventReads.some(
        ({ cwd, args }) =>
          // Gitomic fetches the queue's refs by name from the store (`--git-dir`), no longer one refs/yrd/main/* glob.
          atOwned(cwd) &&
          gitSubcommand(args)?.name === "fetch" &&
          args.some((arg) => arg.startsWith("+refs/yrd/main/queue")),
      ),
      JSON.stringify(eventReads.filter(({ args }) => gitSubcommand(args)?.name === "fetch").map(({ args }) => args)),
    ).toBe(true)

    // Both terminal verbs inspect candidate refs after writing their event.
    // Those reads create a second runner from the event store's repository.
    const authorEnv = {
      GIT_CONFIG_GLOBAL: selectionConfig,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "yrd.workdir",
      GIT_CONFIG_VALUE_0: workdir,
      // The same root through YRD_WORKDIR, which outranks git config and which the test pin sets (hh 38659).
      YRD_WORKDIR: workdir,
    }
    for (const terminal of ["withdraw", "drop"] as const) {
      const branch = `task/${terminal}`
      // A terminal verb acts on an admitted change, and since local intake only a round admits. The lead sorts first
      // (intake admits in file-name order, #41030), heads the one-change train and merges alone, so one round leaves
      // the subject admitted and queued.
      const lead = `task/0-${terminal}-lead`
      for (const name of [lead, branch]) {
        await git(author, "checkout", "--quiet", "main")
        await git(author, "checkout", "--quiet", "-b", name)
        writeFileSync(join(author, `${name.slice("task/".length)}.txt`), `${name}\n`)
        await git(author, "add", `${name.slice("task/".length)}.txt`)
        await git(author, "commit", "--quiet", "-m", `${name} candidate`)
        const filed = await authorYrd(
          author,
          author,
          authorEnv,
          "submit",
          name,
          "--queue",
          "main",
          "--submitter",
          "@dev/3",
          "--json",
        )
        expect(filed.code, `submit ${name}: ${filed.stderr}\n${filed.stdout}`).toBe(0)
      }
      const round = await authorYrd(
        author,
        outside,
        { ...authorEnv, PATH: `${gitSuperBin}:${process.env.PATH ?? ""}` },
        "queue",
        "run",
        "--queue",
        address,
        "--json",
      )
      expect(round.code, `${round.stderr}\n${round.stdout}`).toBe(0)
      expect(JSON.parse(round.stdout)).toMatchObject({ merged: [lead] })
      const before = selected.readCalls().length
      const ended = await authorYrd(author, author, authorEnv, terminal, branch, "--queue", "main", "--json")
      expect(ended.code, `${terminal} ${branch}: ${ended.stderr}\n${ended.stdout}`).toBe(0)
      // Since 2ad1c95f4 (hh 41034) a withdraw addressed to the author service's own queue files an intent and answers
      // "requested"; the next round consumes it, so that round is where the candidate refs are read.
      if ((JSON.parse(ended.stdout) as { state?: string }).state === "requested") {
        const consumed = await authorYrd(
          author,
          outside,
          { ...authorEnv, PATH: `${gitSuperBin}:${process.env.PATH ?? ""}` },
          "queue",
          "run",
          "--queue",
          address,
          "--json",
        )
        expect(consumed.code, `${terminal} round: ${consumed.stderr}\n${consumed.stdout}`).toBe(0)
      }
      expect(
        selected
          .readCalls()
          .slice(before)
          .some(
            ({ cwd, args }) =>
              atOwned(cwd) &&
              gitSubcommand(args)?.name === "ls-remote" &&
              args.some((arg) => arg.startsWith("refs/yrd/candidates/")),
          ),
        `${terminal} did not inspect candidate refs with selected Git`,
      ).toBe(true)
    }
  }, 120_000)
})

describe("a changed gitlink published by the submitter", () => {
  it("uses the root's selected Git executable in the child checkout", async () => {
    const root = mkdtempSync(join(tmpdir(), "yrd-selected-gitlink-"))
    roots.push(root)
    const childRemote = join(root, "child.git")
    const childSeed = join(root, "child-seed")
    const superproject = join(root, "super")
    await git(root, "init", "--quiet", "--bare", "--initial-branch=main", childRemote)
    await git(root, "clone", "--quiet", childRemote, childSeed)
    await git(childSeed, "config", "user.name", "Selected Git Test")
    await git(childSeed, "config", "user.email", "selected-git@example.invalid")
    await git(childSeed, "checkout", "--quiet", "-b", "main")
    writeFileSync(join(childSeed, "child.txt"), "base\n")
    await git(childSeed, "add", "child.txt")
    await git(childSeed, "commit", "--quiet", "-m", "child base")
    await git(childSeed, "push", "--quiet", "origin", "main")

    await git(root, "init", "--quiet", "--initial-branch=main", superproject)
    await git(superproject, "config", "user.name", "Selected Git Test")
    await git(superproject, "config", "user.email", "selected-git@example.invalid")
    await git(superproject, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", childRemote, "child")
    await git(superproject, "commit", "--quiet", "-am", "root base")
    const base = (await git(superproject, "rev-parse", "HEAD")).trim()
    const child = join(superproject, "child")
    await git(child, "config", "user.name", "Selected Git Test")
    await git(child, "config", "user.email", "selected-git@example.invalid")
    writeFileSync(join(child, "child.txt"), "changed\n")
    await git(child, "commit", "--quiet", "-am", "child change")
    const pin = (await git(child, "rev-parse", "HEAD")).trim()
    await git(superproject, "add", "child")
    await git(superproject, "commit", "--quiet", "-m", "move child pin")
    const head = (await git(superproject, "rev-parse", "HEAD")).trim()

    const selected = await installSelectedGit(superproject)
    const rootGit = gitIn(superproject, undefined, await resolveGitSelection(superproject))
    const published = await publishMovedGitlinks(rootGit, superproject, base, head)
    expect(published).toMatchObject([{ path: "child", sha: pin, state: "published" }])
    expect(selected.readCalls().some(({ cwd, args }) => cwd === child && args[0] === "remote")).toBe(true)
    expect(
      selected.readCalls().some(({ cwd, args }) => cwd === child && args[0] === "push" && args.includes("origin")),
    ).toBe(true)
  }, 30_000)
})
