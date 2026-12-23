/**
 * @failure hh 47653: RUN repeated AGE on every ended row, so a change that waited an hour for a 22-minute run said
 *          "1h13m / 1h13m"; and the queue's name carried github.com/ wherever the page wrote it.
 * @level   l1 (one cell's words and one name)
 * @consumer `yrd queue list` and `yrd watch`, as people read them
 * @testonly none
 */
import { expect, it } from "vitest"
import type { Row } from "@yrd/queue-core"
import { shownQueueAddress } from "../src/address.ts"
import { ageRunText } from "../src/watch-format.ts"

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
