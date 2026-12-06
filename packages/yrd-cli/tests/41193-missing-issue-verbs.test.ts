/**
 * @failure  Two repositories' issues.yml files omitted a verb Yrd calls, and the only trace was a per-event diagnostic:
 *           every merged event on one queue was skipped and lost, and nothing said so once (hh 41193, @cto 6f03b379).
 * @level    l1 (pure grouping of a declaration read)
 * @consumer the queue service log, the health document's missingIssueVerbs fact
 * @testonly none
 * @reach fs-walk <fixture-only: a fake GitRunner answers ls-tree; no real tree is read (41273)>
 */
import { describe, expect, it } from "vitest"
import { roundHealthDocument, withMissingIssueVerbs } from "@yrd/queue-core"
import type { GitRunner } from "@yrd/queue-core"
import { declarationGap, missingIssueVerbs, missingIssueVerbsLine } from "../src/post-merge.ts"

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

  /**
   * @failure An issues.yml that exists but does not parse logs one line and leaves health as it was, so nobody can
   *          tell whether `event` is declared and the line looks healthy while its writes are lost (hh 41193,
   *          @cto 50acc379).
   * @level l1
   * @consumer the queue service log, the health document's missingIssueVerbs fact
   */
  it("reads an unreadable declaration as a losing gap that names its target and degrades the line", async () => {
    const target = "111ec21bbd25f48dc4fb628009c18cf7aa6e3ed6"
    const git = ((args: readonly string[]) =>
      Promise.resolve(args[0] === "ls-tree" ? "abc123\n" : "event: [raw,\n")) as unknown as GitRunner
    const missing = await declarationGap(git, target, REPO, NOW)
    expect(missing).toEqual({
      at: NOW.toISOString(),
      causes: [
        {
          verb: "issues.yml",
          repository: REPO,
          cause: expect.stringContaining(`issues.yml at ${target} is unreadable:`),
          cure: "fix the declaration",
          losesEvents: true,
        },
      ],
    })
    const line = missingIssueVerbsLine(missing!)
    expect(line.split("\n")).toHaveLength(1)
    expect(line).toContain(`issues.yml at ${target} is unreadable:`)
    expect(line).toContain("cure: fix the declaration")
    const document = withMissingIssueVerbs(roundHealthDocument("yrd", undefined, 5_000, NOW), missing)
    expect(document.state).toBe("unhealthy")
    expect(document.error?.cause).toContain(`issues.yml at ${target} is unreadable:`)
    expect(document.error?.cause).not.toContain("issues.yml in /hh/hightea")
    expect(document.error?.resolution).toContain("fix the declaration")
  })
})
