/**
 * @reach fs-walk <fixture-only: scans temporary local repositories>
 * @failure Readers answer from the queue-owned store and never fetch (@cto b9269c70), so the queue's own
 *          tick is the one thing that keeps that store true. Without it the readers' "as of" freezes.
 * @level   l2 (real repositories, real fetch and the existing mirror lock)
 * @consumer the service round's refreshStatusStore and every `yrd queue list|show|ls`
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { testGitIn as gitIn } from "../../../tests/support/test-git-in.ts"
import {
  invalidateMirrorStamp,
  MIRROR_REFRESHED_AT,
  mirrorReadInstant,
  MirrorUnavailable,
  queueStatusRefspecs,
  refreshQueueStatusStore,
} from "../src/mirror.ts"
import { changesRef } from "../src/events.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { force: true, recursive: true })
})

const author = ["-c", "user.email=store@yrd.test", "-c", "user.name=yrd"] as const

/** An upstream whose `main` carries a submitted change ref, and a store path that does not exist yet. */
async function world(): Promise<Readonly<{ url: string; queue: string; store: string; branch: string }>> {
  const root = mkdtempSync(join(tmpdir(), "yrd-status-store-"))
  roots.push(root)
  const upstream = join(root, "upstream.git")
  const work = join(root, "work")
  mkdirSync(work, { recursive: true })
  const seed = gitIn(root)
  await seed(["init", "--quiet", "--bare", "--initial-branch=main", upstream])
  await seed(["clone", "--quiet", upstream, work])
  const git = gitIn(work)
  await git([...author, "checkout", "--quiet", "-b", "main"])
  writeFileSync(join(work, ".yrd.yml"), "checks:\n  - verify: {run: 'true'}\n")
  await git(["add", ".yrd.yml"])
  await git([...author, "commit", "--quiet", "-m", "main declares the queue"])
  const target = (await git(["rev-parse", "HEAD"])).trim()
  const branch = "task/one"
  await git(["update-ref", changesRef("main", branch), target])
  await git(["push", "--quiet", "origin", "main", changesRef("main", branch)])
  return { url: upstream, queue: "main", store: join(root, "queue", "repo"), branch }
}

/** Counts the fetches a git binding runs, so "fresh costs no fetch" is a fact, not an inference. */
function countingGit(
  repo: string,
): Readonly<{ gitIn: (cwd: string) => ReturnType<typeof gitIn>; fetches: () => number }> {
  let fetches = 0
  return {
    gitIn: (cwd: string) => {
      const bound = gitIn(cwd)
      const counting = (async (args: readonly string[], input?: string) => {
        if (args[0] === "fetch" || args[0] === "clone") fetches += 1
        return bound(args as never, input as never)
      }) as unknown as ReturnType<typeof gitIn>
      return Object.assign(counting, bound) as ReturnType<typeof gitIn>
    },
    fetches: () => fetches,
  }
}

describe("the queue-owned status store is refreshed by the queue's tick", () => {
  it("bootstraps a cold store: creates it, copies the change refs, and stamps the acquisition instant", async () => {
    const { url, queue, store, branch } = await world()
    expect(existsSync(store)).toBe(false)
    const result = await refreshQueueStatusStore({ storePath: store, url, queue, gitIn: (cwd) => gitIn(cwd) })
    // The helper clones the store it finds absent and then refreshes it, so the tick's first call is a fetch.
    expect(["created", "fetched"]).toContain(result.outcome)
    const refs = await gitIn(store)(["for-each-ref", "--format=%(refname)"])
    expect(refs).toContain(changesRef(queue, branch))
    const stamp = JSON.parse(readFileSync(join(store, MIRROR_REFRESHED_AT), "utf8")) as {
      at: string
      asOf: string
      remote: string
      refspecs: string[]
    }
    expect(stamp.remote).toBe("origin")
    expect(stamp.refspecs).toEqual([...queueStatusRefspecs(queue)])
    expect(Number.isNaN(Date.parse(stamp.asOf))).toBe(false)
  })

  it("costs no fetch while the store is younger than the window", async () => {
    const { url, queue, store } = await world()
    const counted = countingGit(store)
    await refreshQueueStatusStore({ storePath: store, url, queue, gitIn: counted.gitIn, maxAgeMs: 60_000 })
    const afterFirst = counted.fetches()
    expect(afterFirst).toBeGreaterThan(0)
    const again = await refreshQueueStatusStore({
      storePath: store,
      url,
      queue,
      gitIn: counted.gitIn,
      maxAgeMs: 60_000,
    })
    expect(again.outcome).toBe("fresh")
    expect(counted.fetches()).toBe(afterFirst)
  })

  it("keeps the time after a writer published, and fetches at the next tick whatever its age", async () => {
    const { url, queue, store } = await world()
    const refresh = () =>
      refreshQueueStatusStore({ storePath: store, url, queue, gitIn: (cwd) => gitIn(cwd), maxAgeMs: 60_000 })
    const { asOf } = await refresh()
    await invalidateMirrorStamp(store, url)
    expect(mirrorReadInstant(store)).toEqual(asOf)
    expect((await refresh()).outcome).toBe("fetched")
    expect((await refresh()).outcome).toBe("fresh")
  })

  it("refuses a store whose stamp names another remote instead of overwriting it", async () => {
    const { url, queue, store } = await world()
    await refreshQueueStatusStore({ storePath: store, url, queue, gitIn: (cwd) => gitIn(cwd) })
    const stampPath = join(store, MIRROR_REFRESHED_AT)
    const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as Record<string, unknown>
    writeFileSync(stampPath, `${JSON.stringify({ ...stamp, remote: "git@github.com:other/repo.git" })}\n`)
    await expect(
      refreshQueueStatusStore({ storePath: store, url, queue, gitIn: (cwd) => gitIn(cwd), maxAgeMs: 60_000 }),
    ).rejects.toBeInstanceOf(MirrorUnavailable)
  })
})
