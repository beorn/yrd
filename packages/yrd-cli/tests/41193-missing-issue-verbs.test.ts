/**
 * @failure  Two repositories' issues.yml files omitted a verb Yrd calls, and the only trace was a per-event diagnostic:
 *           every merged event on one queue was skipped and lost, and nothing said so once (hh 41193, @cto 6f03b379).
 * @level    l1 (pure grouping of a declaration read)
 * @consumer the queue service log, the health document's missingIssueVerbs fact
 * @testonly none
 */
import { describe, expect, it } from "vitest"
import { missingIssueVerbs, missingIssueVerbsLine } from "../src/post-merge.ts"

const NOW = new Date("2026-12-06T13:19:18.000Z")
const REPO = "/hh/hightea"
const ALL = new Set(["resolve", "view", "close", "event", "receipt"])

describe("verbs a declaration omits (hh 41193)", () => {
  it("names a missing event as losing events and a missing receipt as holding only", () => {
    expect(missingIssueVerbs(new Set(["resolve", "view", "close"]), REPO, NOW)).toEqual({
      at: NOW.toISOString(),
      causes: [
        {
          verb: "event",
          repository: REPO,
          cause: expect.stringContaining("merged and submitted events"),
          cure: expect.stringContaining("declare event"),
          losesEvents: true,
        },
        {
          verb: "receipt",
          repository: REPO,
          cause: expect.stringContaining("holds events"),
          cure: expect.stringContaining("41167"),
          losesEvents: false,
        },
      ],
    })
  })

  it("names only the verb that is missing", () => {
    const missing = missingIssueVerbs(new Set(["resolve", "view", "close", "event"]), REPO, NOW)
    expect(missing?.causes.map((row) => [row.verb, row.losesEvents])).toEqual([["receipt", false]])
  })

  it("answers undefined when every called verb is declared, extra verbs or not", () => {
    expect(missingIssueVerbs(ALL, REPO, NOW)).toBeUndefined()
    expect(missingIssueVerbs(new Set([...ALL, "comment", "create"]), REPO, NOW)).toBeUndefined()
  })

  it("states each missing verb, its repository and its cure on one line", () => {
    const line = missingIssueVerbsLine(missingIssueVerbs(new Set(), REPO, NOW)!)
    expect(line.split("\n")).toHaveLength(1)
    expect(line).toContain("event in /hh/hightea")
    expect(line).toContain("receipt in /hh/hightea")
    expect(line).toContain("cure: hh 41167")
    expect(line).toContain("holds events only")
  })
})
