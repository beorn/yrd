/**
 * #43145 (@cto 4b135650): the retained rank walk measures a window of the expired stores, oldest retainUntil first,
 * and each night's window begins after the store the previous one ended at. Before this, every expired store was
 * walked (14,339 on 2026-12-09, about 34 minutes) and a deadline cut always measured the same lexical name prefix.
 * The SuperRun below stands in for GitSuper's rank: it measures the first two stores it is handed, as a deadline would.
 *
 * @failure  The nightly rank re-measures the same expired stores every night (a lexical prefix or the same first window), so the cleanup never reaches the rest of the 14,339; or a bad cursor file is silently ignored.
 * @level    l1 (one injected boundary: a fake SuperRun; a temp artifact dir)
 * @consumer host-store-cleanup retained stage, #43145
 * @testonly none
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { safeRemoveSync } from "removely"
import { censusRetainedStores } from "../src/retained-census.ts"
import { planLargestExpired, retainedRankCursorFile } from "../src/env-commands.ts"
import type { SuperRun } from "../src/retained-discard.ts"
import type { YrdCliIO } from "../src/types.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

// Names run against expiry order, so a lexical walk and an oldest-first walk measure different stores.
const STORES = [
  ["z-oldest", "2020-01-01T00:00:00Z"],
  ["y-second", "2020-02-01T00:00:00Z"],
  ["x-third", "2020-03-01T00:00:00Z"],
  ["w-fourth", "2020-04-01T00:00:00Z"],
  ["v-fifth", "2020-05-01T00:00:00Z"],
  ["a-newest", "2020-06-01T00:00:00Z"],
] as const

function estate(): { retain: string; artifacts: string } {
  const root = mkdtempSync(join(tmpdir(), "yrd-43145-"))
  roots.push(root)
  const retain = join(root, "retained-modules")
  for (const [name, retainUntil] of STORES) {
    mkdirSync(join(retain, name), { recursive: true })
    writeFileSync(
      join(retain, name, "manifest.json"),
      JSON.stringify({ retainUntil, writerLocks: [], notCompared: [] }),
    )
  }
  return { retain, artifacts: join(root, "proof") }
}

async function night(
  retain: string,
  artifacts: string,
): Promise<{ handed: string[]; window: string[]; stderr: string }> {
  const census = censusRetainedStores(retain, Date.parse("2026-12-09T00:00:00Z"))
  if (census.state !== "read") throw new Error("census unread")
  let handed: string[] = []
  const rank: SuperRun = async (args) => {
    handed = args.filter((arg) => arg.startsWith(`${retain}/`)).map((path) => basename(path))
    const measured = handed.slice(0, 2)
    return {
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        ranked: measured.map((name, i) => ({
          entry: join(retain, name),
          bytes: 100 - i,
          sharedBytes: 0,
          unreadable: 0,
        })),
        unmeasured: handed.slice(2).map((name) => ({ entry: join(retain, name), reason: "deadline" })),
        measuredBytes: 199,
        partial: true,
        deadlineHit: true,
        ms: 5,
      }),
    }
  }
  let stderr = ""
  const io: Pick<YrdCliIO, "stdout" | "stderr"> = {
    stdout: () => {},
    stderr: (text: string) => {
      stderr += text
    },
  }
  const planned = await planLargestExpired(
    rank,
    Date.now() + 7_200_000,
    [],
    retain,
    census.expiredEntries,
    census.expiredUntil,
    4,
    artifacts,
    io,
  )
  expect(planned?.ms).toBe(5)
  return { handed, window: handed.slice(0, 2), stderr }
}

/**
 * @failure Every night handed GitSuper the expired stores in lexical order from the top, so a capped walk measured the
 *   same names each night and the oldest stores were never ranked.
 */
it("two nights measure two different windows, oldest retainUntil first, the second after the first's last store", async () => {
  const { retain, artifacts } = estate()
  const first = await night(retain, artifacts)
  expect(first.window).toEqual(["z-oldest", "y-second"])
  expect(first.stderr).toContain(
    "rank window: retainUntil 2020-01-01T00:00:00Z to 2020-02-01T00:00:00Z, ending at y-second",
  )
  expect(JSON.parse(readFileSync(retainedRankCursorFile(artifacts), "utf8"))).toEqual({
    retainUntil: "2020-02-01T00:00:00Z",
    name: "y-second",
  })
  const second = await night(retain, artifacts)
  expect(second.window).toEqual(["x-third", "w-fourth"])
  // The order wraps, so every store is still handed over and a short night is never a silent drop.
  expect(second.handed).toEqual(["x-third", "w-fourth", "v-fifth", "a-newest", "z-oldest", "y-second"])
})

it("a window whose last store was retired still advances, and the order wraps after the newest", async () => {
  const { retain, artifacts } = estate()
  await night(retain, artifacts)
  await night(retain, artifacts)
  // w-fourth, where the second window ended, is gone before the third night: the cursor is a position, not a store.
  safeRemoveSync(join(retain, "w-fourth"), { within: retain })
  const third = await night(retain, artifacts)
  expect(third.window).toEqual(["v-fifth", "a-newest"])
  const fourth = await night(retain, artifacts)
  expect(fourth.window).toEqual(["z-oldest", "y-second"])
})

it("says so when it measured fewer stores than the limit, and refuses an unreadable cursor by name", async () => {
  const { retain, artifacts } = estate()
  const first = await night(retain, artifacts)
  expect(first.stderr).toContain("measured 2 store(s), fewer than --limit 4: the plan below is short")
  writeFileSync(retainedRankCursorFile(artifacts), "{ not json")
  await expect(night(retain, artifacts)).rejects.toThrow(
    `retained rank cursor ${retainedRankCursorFile(artifacts)} is not JSON`,
  )
})
