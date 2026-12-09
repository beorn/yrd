/**
 * #42288: a startup pass captured component authors for every merged environment branch (232 in one lifetime), and
 * each capture ran its own full `git worktree list`: most of the 7.5 minutes before the pass reached a single
 * environment close. The pass now reads git's registry once and hands that read to every capture.
 *
 * @failure A round or startup cleanup runs `git worktree list` once per merged branch again, and a large catch-up spends
 *   minutes before it closes any environment (#42288).
 * @level l1
 * @consumer Yrd's round cleanup (cleanupAfterRound) capturing component authors before environments close.
 * @testonly none
 */
import { expect, it } from "vitest"
import { captureMergedComponentAuthors } from "../src/branch-retirement.ts"

it("captures from the pass's registry read and runs no worktree list of its own", async () => {
  const gitCalls: string[][] = []
  const git = Object.assign(
    async (args: readonly string[]) => {
      gitCalls.push([...args])
      throw new Error(`capture ran git ${args.join(" ")}`)
    },
    { selection: undefined },
  )
  const rows: Record<string, unknown>[] = []
  let registryReads = 0
  const captured = await captureMergedComponentAuthors({
    repo: "/fixture/product",
    git: git as never,
    selection: undefined as never,
    branch: "task/42288-fixture",
    change: {
      commit: "a".repeat(40),
      componentAuthors: [{ path: "vendor/yrd", branch: "task/42288-fixture", tip: "b".repeat(40) }],
    } as never,
    base: "c".repeat(40),
    target: "d".repeat(40),
    log: { write: (row: Record<string, unknown>) => rows.push(row) } as never,
    readRegistry: async () => {
      registryReads += 1
      return []
    },
  })
  expect(captured).toEqual([])
  expect(registryReads).toBe(1)
  expect(gitCalls).toEqual([])
  expect(rows).toContainEqual(
    expect.objectContaining({ reason: expect.stringContaining("has 0 native author checkout matches") }),
  )
})
