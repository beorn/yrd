/**
 * @failure hh 47653: RUN repeated AGE on every ended row, so a change that waited an hour for a 22-minute run said
 *          "1h13m / 1h13m"; the queue's name carried github.com/ wherever the page wrote it; and one long title
 *          left an empty middle in every other row. A failed issue note then took the title's place in its row.
 * @level   l1 (one cell's words, one name and one page's width)
 * @consumer `yrd queue list` and `yrd watch`, as people read them
 * @testonly none
 */
import { expect, it } from "vitest"
import type { Row } from "@yrd/queue-core"
import { shownQueueAddress } from "../src/address.ts"
import { ageRunText } from "../src/watch-format.ts"
import { printListing } from "../src/watch-print.tsx"

it("RUN is the run's own time, never the age again, and empty when the row names no run", () => {
  const endedAt = new Date("2026-12-23T02:05:00Z")
  const unnamed: Row = {
    branch: "refactor/42552-store-adapter-out",
    head: "6d73081200000000000000000000000000000000",
    state: "merged",
    since: new Date("2026-12-23T00:52:00Z"),
    endedAt,
  }
  expect(ageRunText({ ...unnamed, run: "q-20261223T014231000Z-6d730812" }, endedAt)).toBe("1h13m / 22:29")
  expect(ageRunText(unnamed, endedAt)).toBe("1h13m / —")
})

it("names a GitHub repository without its host, and any other address in full", () => {
  expect(shownQueueAddress("github.com/beorn/hh-dev#main")).toBe("beorn/hh-dev#main")
  expect(shownQueueAddress("git.example.org/team/repo#main")).toBe("git.example.org/team/repo#main")
})

it("one long title in ten rows is cut, the other nine set the width, and a warning leaves its row's title", async () => {
  const at = new Date("2026-12-23T02:05:00Z")
  const rows = Array.from({ length: 10 }, (_, n) => ({
    row: {
      branch: `task/${n}`,
      head: String(n).repeat(40),
      state: "merged",
      since: at,
      endedAt: at,
      subject: n === 4 ? "long ".repeat(40) : "a short title",
      ...(n === 5 ? { diagnostic: "issuesProvider call failed ".repeat(9) } : {}),
    } satisfies Row,
  }))
  const queue = "github.com/beorn/hh-dev#main"
  const page = await printListing({ at, queue, branch: "main", rows, unfiltered: rows }, { color: false, columns: 300 })
  expect(Math.max(...page.split("\n").map((line) => line.length))).toBe(120)
  expect(page.match(/a short title task\/\d/gu)).toHaveLength(9)
  expect(page).toContain("\u26A0\uFE0E a short title task/5")
})
