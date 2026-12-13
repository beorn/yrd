/**
 * @failure  Startup recovery held 214 issue events in one day on one queue. Each was excluded from the failure
 *           count on purpose and reached a reader only as one joined stderr line, so nobody knew.
 * @level    l1 (pure grouping of recovery actions)
 * @consumer the queue service log, the health document's heldIssueEvents fact
 * @testonly none
 */
import { describe, expect, it } from "vitest"
import {
  conflictingSubmittedHeads,
  heldIssueEvents,
  heldIssueEventsLine,
  ISSUE_PROVIDER_OUTAGE_PAGES_AFTER_MS,
  stampProviderOutage,
} from "../src/post-merge.ts"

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

  // hh 42551: an undefined answer here left the health fact out, and a reader of an absent field reads zero held.
  it("a recovery that held nothing answers count 0, not nothing", () => {
    const settled = [{ verb: "event", recovery: true, status: "recorded", providerId: "x" }]
    expect(heldIssueEvents(settled, NOW)).toEqual({ count: 0, at: NOW.toISOString(), causes: [] })
    expect(heldIssueEvents([], NOW)).toEqual({ count: 0, at: NOW.toISOString(), causes: [] })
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

  // hh 41283 (@dev/5 05:21): a merged event whose writer lock is gone has no custody to replay it. The receipt read
  // answers whether the dead writer delivered it, so it is a holds-only cause and the queue stays up. Every other
  // custody loss keeps its own words and stays loud.
  it("names an unrecorded-custody hold as cured by the receipt read, and only that exact cause", () => {
    const result = heldIssueEvents(
      [
        held(
          `yrd-merged-${sha("f")}`,
          "no local writer lock at /q/logs/issue-events/yrd-merged-a.lock; prior writer custody was not recorded here; evidence /q/e",
        ),
        held(`yrd-merged-${sha("a")}`, "writer custody could not be established at /q/l: EACCES; evidence /q/e"),
      ],
      NOW,
    )
    const custody = result?.causes.find((row) => row.cause.includes("prior writer custody cannot be proven"))
    expect(custody).toEqual({
      cause: "the event's writer lock is gone, so its prior writer custody cannot be proven",
      count: 1,
      cure: "hh 41167: a declared receipt read answers whether the dead writer delivered this event; an answer of applied settles it, and a certified absence redelivers it under a fresh lock",
    })
    const other = result?.causes.find((row) => row.cause.includes("could not be established"))
    expect(other?.cure).toBeUndefined()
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

  /**
   * @failure km was down for one recovery pass, six receipt reads ended "provider failed" with no cure, queue health
   *          turned unhealthy and the Trial host restarted a serving queue (hh 41283, 2026-12-06 10:22 PST).
   */
  it("holds a provider outage under a named cure for 30 minutes, then pages, and forgets it when km answers", () => {
    const key = `yrd-merged-${sha("c")}`
    const down = held(
      key,
      "yrd-issues-provider-failed: receipt /bin/km --repo /pm receipt <key>: provider ended with exit 1: error: the daemon is not running; evidence /q/e3",
    )
    const since = new Map<string, number>()
    const first = stampProviderOutage(since, key, down, NOW.getTime())
    expect(first.heldSince).toBe(NOW.toISOString())
    // One pass with km down: a named cure, so health stays healthy.
    expect(heldIssueEvents([first], NOW)?.causes).toEqual([
      {
        cause: "the issues provider was unreachable for the receipt read",
        count: 1,
        cure: "none needed: the next pass asks again; held this way for 30 minutes, it pages",
      },
    ])
    // Still down later: the first instant is kept, and past the limit the cure is gone and the provider is named.
    const later = new Date(NOW.getTime() + ISSUE_PROVIDER_OUTAGE_PAGES_AFTER_MS)
    const again = stampProviderOutage(since, key, down, later.getTime())
    expect(again.heldSince).toBe(NOW.toISOString())
    expect(heldIssueEvents([again], new Date(later.getTime() - 1))?.causes[0]?.cure).toBeDefined()
    expect(heldIssueEvents([again, { ...again, providerId: "other" }], later)?.causes).toEqual([
      { cause: "the issues provider /bin/km has been unreachable for over 30 minutes", count: 2 },
    ])
    // km is back: any other answer forgets the instant, and a fulfilled row is not held at all.
    const back = stampProviderOutage(since, key, { status: "fulfilled" }, later.getTime())
    expect(back).toEqual({ status: "fulfilled" })
    expect(since.has(key)).toBe(false)
    expect(heldIssueEvents([{ recovery: true, providerId: key, ...back }], later)?.count).toBe(0)
    // A different hold (the verb is missing) is never stamped.
    expect(
      stampProviderOutage(since, key, held(key, "yrd-issues-verb-unsupported: receipt: x"), 1).heldSince,
    ).toBeUndefined()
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

  // hh 44099: duplicate openings whose segments have ALL ended (both cancelled, or withdrawn + merged) cannot be
  // withdrawn or resubmitted, so they leave the live conflict set while genuinely live conflicts stay held.
  it("does not hold a conflicting pair whose openings are all terminal, while keeping live conflicts held (hh 44099)", () => {
    const cancelledPair = new Map([
      [
        "feat/43878-f6-seams",
        [
          {
            head,
            events: [
              {
                type: "opened",
                props: Object.entries({ Commit: head, Issue: "#43878", By: "@dev/1", Base: sha("1") }),
              },
              { type: "cancelled", props: Object.entries({ Reason: "withdrawn" }) },
            ],
          },
        ],
      ],
      [
        "feat/43878-f6-seams-2",
        [
          {
            head,
            events: [
              {
                type: "opened",
                props: Object.entries({ Commit: head, Issue: "#43878", By: "@dev/1", Base: sha("1") }),
              },
              { type: "cancelled", props: Object.entries({ Reason: "resubmitted" }) },
            ],
          },
          {
            head: sha("a"),
            events: [
              {
                type: "opened",
                props: Object.entries({ Commit: sha("a"), Issue: "#43878", By: "@dev/1", Base: sha("2") }),
              },
            ],
          },
        ],
      ],
    ])
    expect([...conflictingSubmittedHeads(cancelledPair)]).toEqual([])

    const withdrawnThenMerged = new Map([
      [
        "fix/44658-undo-total",
        [
          {
            head,
            events: [
              {
                type: "opened",
                props: Object.entries({ Commit: head, Issue: "#44658", By: "@dev/20", Base: sha("1") }),
              },
              { type: "cancelled", props: Object.entries({ Reason: "withdrawn" }) },
            ],
          },
          {
            head,
            events: [
              {
                type: "opened",
                props: Object.entries({ Commit: head, Issue: "#44658", By: "@chief", Base: sha("2") }),
              },
              { type: "merged", props: Object.entries({ Merge: sha("3") }) },
            ],
          },
        ],
      ],
    ])
    expect([...conflictingSubmittedHeads(withdrawnThenMerged)]).toEqual([])

    // Genuine live conflict: one opening is cancelled, the other is still open -> still held.
    const oneStillOpen = new Map([
      [
        "feat/43878-f6-seams",
        [
          {
            head,
            events: [
              {
                type: "opened",
                props: Object.entries({ Commit: head, Issue: "#43878", By: "@dev/1", Base: sha("1") }),
              },
              { type: "cancelled", props: Object.entries({ Reason: "withdrawn" }) },
            ],
          },
        ],
      ],
      [
        "feat/43878-f6-seams-2",
        [
          {
            head,
            events: [
              {
                type: "opened",
                props: Object.entries({ Commit: head, Issue: "#43878", By: "@dev/1", Base: sha("1") }),
              },
            ],
          },
        ],
      ],
    ])
    expect([...conflictingSubmittedHeads(oneStillOpen)]).toEqual([head])
  })
})
