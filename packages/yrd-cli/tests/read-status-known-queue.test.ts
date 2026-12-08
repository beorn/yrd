/**
 * @reach fs-walk <fixture-only: one temporary git repository>
 * @failure A post-merge cleanup pass re-projects the whole event queue once per merged branch, so 197 branches spend 11 minutes before the first environment close (hh 41966).
 * @level l2
 * @consumer Yrd post-merge cleanup prelude
 * @testonly none
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { createEventStore, createLegacyBackend, queueRef, readStatus, type EventQueue } from "@yrd/queue-core"
import { testGitIn } from "../../../tests/support/test-git-in.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const repo = (): string => {
  const root = mkdtempSync(join(tmpdir(), "yrd-known-queue-"))
  roots.push(root)
  execFileSync("git", ["init", "--quiet", root])
  return root
}

/** A store whose backend records every ref head it reads, so one queue read is countable. */
const countingStore = (root: string) => {
  const selection = testGitIn(root).selection
  const base = createLegacyBackend(selection.executable)
  const heads: string[] = []
  const backend = {
    ...base,
    head: async (where: string, ref: string) => {
      heads.push(ref)
      return base.head(where, ref)
    },
  }
  return { store: createEventStore(root, root, selection, backend), heads }
}

it("reads each branch's status without re-reading a queue the caller already read", async () => {
  const root = repo()
  const { store, heads } = countingStore(root)
  const knownQueue = { tip: "0".repeat(40) } as unknown as EventQueue
  await expect(readStatus(store, "main", "task/missing", { knownQueue })).rejects.toThrow(/missing event chain/)
  expect(
    heads.filter((ref) => ref === queueRef("main")),
    "a known queue is never read again",
  ).toEqual([])
})

it("still reads the queue when the caller passes none", async () => {
  const root = repo()
  const { store } = countingStore(root)
  await expect(readStatus(store, "main", "task/missing")).rejects.toThrow(/missing event queue chain/)
})
