/**
 * @failure  Startup recovery held 214 issue events in one day on one queue. Each was excluded from the failure
 *           count on purpose and reached a reader only as one joined stderr line, so nobody knew.
 * @level    l1 (pure grouping of recovery actions)
 * @consumer the queue service log, the health document's heldIssueEvents fact
 * @testonly none
 */
import { describe, expect, it } from "vitest"
import { conflictingSubmittedHeads, heldIssueEvents, heldIssueEventsLine } from "../src/post-merge.ts"

const NOW = new Date("2026-12-06T10:24:07.000Z")
const sha = (c: string): string => c.repeat(40)
const held = (providerId: string, rest: string) => ({
  verb: "event",
  recovery: true,
  status: "unavailable",
  providerId,
  diagnostic: `${providerId}: ${rest}`,
})

describe("held issue events, by cause (hh 41164)", () => {
  it("groups by cause, names each cure, and leaves out what recovery settled", () => {
    const actions = [
      held(
        `yrd-submitted-${sha("a")}`,
        "yrd-issues-verb-unsupported: receipt: receipt is not declared in /q/issues.yml (unsupported); evidence /q/e1",
      ),
      held(
        `yrd-merged-${sha("b")}`,
        "yrd-issues-verb-unsupported: receipt: receipt is not declared in /q/issues.yml (unsupported); no local writer lock at /q/l",
      ),
      held(
        `yrd-submitted-${sha("c")}`,
        "retained openings describe different requests for this original operation key",
      ),
      { verb: "event", recovery: true, status: "recorded", providerId: "x" },
      {
        verb: "event",
        status: "unavailable",
        providerId: "y",
        diagnostic: "a first write that failed is not a recovery",
      },
    ]
    const result = heldIssueEvents(actions, NOW)
    expect(result).toEqual({
      count: 3,
      at: NOW.toISOString(),
      causes: [
        { cause: "the issues provider declares no receipt verb", count: 2, cure: expect.stringContaining("hh 41167") },
        {
          cause: "one head was submitted twice for a different issue or by a different author",
          count: 1,
          cure: expect.stringContaining("hh 41168"),
        },
      ],
    })
    const line = heldIssueEventsLine(result!)
    expect(line).toContain("3 event(s) held")
    expect(line).toContain("2 because the issues provider declares no receipt verb (cure: hh 41167")
    expect(line.split("\n")).toHaveLength(1)
  })

  it("keeps an unknown cause in its own words, with no cure, as one row for every event that shares it", () => {
    const result = heldIssueEvents(
      [
        held(`yrd-merged-${sha("d")}`, `provider answered nonsense for ${sha("d")}; evidence /q/e4`),
        held(`yrd-merged-${sha("e")}`, `provider answered nonsense for ${sha("e")}; evidence /q/e5`),
      ],
      NOW,
    )
    expect(result?.causes).toEqual([{ cause: "provider answered nonsense for <commit>", count: 2 }])
    expect(heldIssueEventsLine(result!)).toContain("NO CURE NAMED")
  })

  // @failure hh 41167: an answer that is only not provable yet reads as a cause with no cure, and the queue turns unhealthy.
  it("names a not-yet-provable answer as curing itself at the next recovery", () => {
    const result = heldIssueEvents(
      [
        held(
          `yrd-merged-${sha("d")}`,
          "not yet provable: the original write's attempt window ends at 2026-12-06T13:00:00.000Z; the receipt is asked after it, at the next recovery; evidence /q/l",
        ),
        held(
          `yrd-merged-${sha("e")}`,
          "provider refused the receipt: fold has not crossed 2026-12-06T13:00:00.000Z; evidence /q/l",
        ),
      ],
      NOW,
    )
    expect(result?.causes.map((row) => row.cure)).toEqual([
      expect.stringContaining("none needed: the next recovery asks once"),
      expect.stringContaining("none needed: the next recovery asks again"),
    ])
  })

  it("answers undefined when recovery held nothing", () => {
    expect(heldIssueEvents([{ verb: "event", recovery: true, status: "recorded" }], NOW)).toBeUndefined()
  })
})

// hh 41168: 12 heads on one queue were each held twice because a bounced change was submitted again at the same
// head after the target moved; only Base differed.
describe("a head submitted twice (hh 41168)", () => {
  const head = sha("f")
  const opening = (props: Record<string, string>) => ({
    head,
    events: [{ type: "opened", props: Object.entries({ Commit: head, ...props }) }],
  })
  const retained = (...segments: ReturnType<typeof opening>[]) => new Map([["task/one", segments]])

  it("is the same request when only the target moved between the two submits", () => {
    const again = retained(
      opening({ Issue: "41078", By: "@dev/fixer", Base: sha("1") }),
      opening({ Issue: "41078", By: "@dev/fixer", Base: sha("2") }),
    )
    expect([...conflictingSubmittedHeads(again)]).toEqual([])
  })

  it.each([
    ["Issue", { Issue: "41079", By: "@dev/fixer" }],
    ["By", { Issue: "41078", By: "@dev/1" }],
  ])("is still held when the second submit names another %s", (_field, second) => {
    const other = retained(
      opening({ Issue: "41078", By: "@dev/fixer", Base: sha("1") }),
      opening({ ...second, Base: sha("1") }),
    )
    expect([...conflictingSubmittedHeads(other)]).toEqual([head])
  })
})
