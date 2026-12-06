/**
 * @reach fs-walk <fixture-only: a temporary local repository whose commits are built with plumbing>
 * @failure 2026-12-06 (hh #41283 queue-30s phase 0(k), @dev/5 2d75b1c7 points 1 and 6, @cto 50db367b): a plain merge-tree
 *          called two heads that moved one vendor pin apart a conflict, so most hh-dev submitters would have been told
 *          their round will fail when git-super composes it fine; and names read line by line split a path that holds a
 *          newline or a quote.
 * @level   l1 (real git merge-tree over real commits; no queue)
 * @consumer the after-round conflict notice, which tells a submitter only about real files
 * @testonly none
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import { conflictingFiles, conflictPassLine, findConflicts, noticeConflicts, readTold } from "../src/conflict-notice.ts"
import type { OutsideRound } from "../src/with-notify.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

/** A repository where commits are built from explicit trees: `commit(parent, entries)` returns the commit oid. */
async function repo() {
  const root = mkdtempSync(join(tmpdir(), "yrd-conflict-files-"))
  roots.push(root)
  const git = gitIn(root)
  await git(["init", "--quiet", "--initial-branch=main", root])
  await git(["config", "user.email", "conflict@yrd.test"])
  await git(["config", "user.name", "yrd"])
  const blob = async (text: string): Promise<string> => (await git(["hash-object", "-w", "--stdin"], text)).trim()
  // Commits the gitlinks point at: any commit oid will do, since merge-tree never opens a component.
  const pins: string[] = []
  for (const n of [0, 1, 2]) {
    const tree = (await git(["mktree"], "")).trim()
    pins.push((await git(["commit-tree", tree, "-m", `pin ${String(n)}`])).trim())
  }
  const commit = async (
    parent: string | undefined,
    entries: readonly (readonly [mode: string, path: string, content: string])[],
  ): Promise<string> => {
    const lines: string[] = []
    for (const [mode, path, content] of entries) {
      const oid = mode === "160000" ? content : await blob(content)
      lines.push(`${mode} ${mode === "160000" ? "commit" : "blob"} ${oid}\t${path}`)
    }
    const tree = (await git(["mktree", "-z"], lines.map((line) => `${line}\0`).join(""))).trim()
    return (await git(["commit-tree", tree, ...(parent === undefined ? [] : ["-p", parent]), "-m", "c"])).trim()
  }
  return { git, pins, commit }
}

describe("conflictingFiles names only real files", () => {
  it("counts two heads that moved one gitlink apart as a gitlink, never a file", async () => {
    const { git, pins, commit } = await repo()
    const [p0, p1, p2] = pins as [string, string, string]
    const base = await commit(undefined, [
      ["100644", "a.txt", "base\n"],
      ["160000", "pinned", p0],
    ])
    const main = await commit(base, [
      ["100644", "a.txt", "base\n"],
      ["160000", "pinned", p1],
    ])
    const head = await commit(base, [
      ["100644", "a.txt", "base\n"],
      ["160000", "pinned", p2],
    ])
    expect(await conflictingFiles(git, main, head)).toEqual({ files: [], gitlinks: ["pinned"] })
    const told = await findConflicts(git, main, ["task/first"], [{ branch: "task/pin", head, submitter: "@dev/3" }])
    expect(told).toEqual({ notices: [], gitlinkOnly: 1, failures: [] })
  })

  it("names the real file beside a gitlink conflict, and keeps a path with a quote and a newline whole", async () => {
    const { git, pins, commit } = await repo()
    const [p0, p1, p2] = pins as [string, string, string]
    const odd = 'say "hi"\nthere.txt'
    const base = await commit(undefined, [
      ["100644", odd, "base\n"],
      ["100644", "same.txt", "same\n"],
      ["160000", "pinned", p0],
    ])
    const main = await commit(base, [
      ["100644", odd, "main\n"],
      ["100644", "same.txt", "same\n"],
      ["160000", "pinned", p1],
    ])
    const head = await commit(base, [
      ["100644", odd, "head\n"],
      ["100644", "same.txt", "same\n"],
      ["160000", "pinned", p2],
    ])
    expect(await conflictingFiles(git, main, head)).toEqual({ files: [odd], gitlinks: ["pinned"] })
    const told = await findConflicts(git, main, ["task/first"], [{ branch: "task/odd", head, submitter: "@dev/3" }])
    expect(told.notices.map((notice) => notice.files)).toEqual([[odd]])
    expect(told.gitlinkOnly).toBe(0)
  })

  it("answers nothing for a head that merges cleanly", async () => {
    const { git, commit } = await repo()
    const base = await commit(undefined, [["100644", "a.txt", "base\n"]])
    const main = await commit(base, [
      ["100644", "a.txt", "base\n"],
      ["100644", "m.txt", "main\n"],
    ])
    const head = await commit(base, [
      ["100644", "a.txt", "base\n"],
      ["100644", "h.txt", "head\n"],
    ])
    expect(await conflictingFiles(git, main, head)).toEqual({ files: [], gitlinks: [] })
  })
})

/** A promise and the hand that settles it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

describe("the after-round conflict check runs safely beside the service (@dev/5 9efad136)", () => {
  /** @failure Two passes overlapped: the second read the told files before the first wrote them and opened a second ball. */
  it("runs one pass at a time, and a newer pass replaces one still waiting", async () => {
    const line = conflictPassLine()
    const order: string[] = []
    let running = 0
    let most = 0
    const gate = deferred()
    const pass = (name: string, wait?: Promise<void>) => async (): Promise<void> => {
      running += 1
      most = Math.max(most, running)
      order.push(`start ${name}`)
      await wait
      order.push(`end ${name}`)
      running -= 1
    }
    const superseded: string[] = []
    line.start(pass("a", gate.promise), () => superseded.push("a"))
    line.start(pass("b"), () => superseded.push("b"))
    line.start(pass("c"), () => superseded.push("c"))
    gate.resolve()
    await line.drained()
    expect(order).toEqual(["start a", "end a", "start c", "end c"])
    expect(superseded).toEqual(["b"])
    expect(most).toBe(1)
  })

  /** @failure A superseded writer that threw, or a pass that rejected, escaped the line or dropped the pass behind it. */
  it("keeps running passes when a superseded writer throws or a pass rejects, and says each on stderr", async () => {
    const line = conflictPassLine()
    const ran: string[] = []
    const gate = deferred()
    const said: string[] = []
    const write = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string) => {
      said.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      line.start(
        async () => {
          await gate.promise
          ran.push("a")
          throw new Error("pass a broke")
        },
        () => undefined,
      )
      line.start(
        async () => {
          ran.push("b")
        },
        () => {
          throw new Error("the journal refused superseded")
        },
      )
      expect(() =>
        line.start(
          async () => {
            ran.push("c")
          },
          () => undefined,
        ),
      ).not.toThrow()
      gate.resolve()
      await expect(line.drained()).resolves.toBeUndefined()
    } finally {
      process.stderr.write = write
    }
    expect(ran).toEqual(["a", "c"])
    expect(said.join("")).toContain("could not be recorded: the journal refused superseded")
    expect(said.join("")).toContain("failed outside its own journal: pass a broke")
  })

  /** @failure A torn told-file threw on every later pass, so the check and its cleanup never ran again. */
  it("counts an unreadable told-file as not told, naming it with its reason", () => {
    const workdir = mkdtempSync(join(tmpdir(), "yrd-conflict-told-"))
    roots.push(workdir)
    const directory = join(workdir, "state", "yrd", "conflict-notices")
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `${"a".repeat(40)}.json`), '{"endingId":"conflict-a-m"}\n')
    writeFileSync(join(directory, `${"b".repeat(40)}.json`), '{"endingId":"confl')
    const { told, unreadable } = readTold(workdir)
    expect([...told]).toEqual([["a".repeat(40), "conflict-a-m"]])
    expect(unreadable).toEqual([{ head: "b".repeat(40), reason: expect.any(String) }])
  })

  /** @failure "Never throws" was untrue: a journal that refused the failure warning rejected a promise nobody handled. */
  it("never rejects, even when its journal refuses every row", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "yrd-conflict-throw-"))
    roots.push(workdir)
    const outside = {
      git: async () => {
        throw new Error("git is gone")
      },
      repo: workdir,
      targetSha: "m".repeat(40),
      workdir,
      tempRoot: workdir,
      notify: [{ name: "recorder", on: ["conflict"], run: "true" }],
    } as unknown as OutsideRound
    const journal = {
      write: (): never => {
        throw new Error("the journal is full")
      },
    }
    const said: string[] = []
    const write = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string) => {
      said.push(String(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      await expect(
        noticeConflicts(outside, [{ branch: "task/x", head: "h".repeat(40) }], ["task/first"], journal, "q-1"),
      ).resolves.toBeUndefined()
    } finally {
      process.stderr.write = write
    }
    expect(said.join("")).toContain("its journal refused the warning too: the journal is full")
  })
})
