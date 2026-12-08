/**
 * @failure `yrd drop` of a branch that was never submitted writes its own opening, naming the issue but with no
 *           `Base:`; startup recovery held five such openings as "opening did not retain the provider's target pin",
 *           a cause the held table cannot name, so yrd-hightea read unhealthy after every pass that reached them.
 * @level    l1 (pure reading of one retained segment)
 * @consumer recovery's decision to owe no submitted issue event (post-merge startup pass)
 * @testonly none
 */
import { describe, expect, it } from "vitest"
import { openingWrittenByDrop } from "../src/post-merge.ts"

const sha = (c: string): string => c.repeat(40)
const HEAD = sha("a")
const event = (id: string, type: string, props: Record<string, string>) => ({
  id,
  type,
  props: Object.entries(props),
})

describe("an opening yrd drop wrote for a never-submitted branch (hh 41999)", () => {
  it("is drop's own, so recovery owes no submitted event", () => {
    const segment = {
      opened: "o1",
      events: [
        event("o1", "opened", { Commit: HEAD, Issue: "41487", By: "@design/builder3" }),
        event("d1", "cancelled", { Commit: HEAD, Reason: "dropped", By: "@design/builder3" }),
      ],
    }
    expect(openingWrittenByDrop(segment)).toBe(true)
  })

  it("is not a submitted opening that lost its Base, which stays held", () => {
    const segment = {
      opened: "o1",
      events: [
        event("o1", "opened", { Commit: HEAD, Issue: "41487", By: "@dev/3" }),
        event("v1", "verifying", { Commit: HEAD, By: "@dev/3" }),
        event("d1", "cancelled", { Commit: HEAD, Reason: "dropped", By: "@dev/3" }),
      ],
    }
    expect(openingWrittenByDrop(segment)).toBe(false)
  })

  it("is not a dropped cancelled ending someone else wrote about another commit", () => {
    const segment = {
      opened: "o1",
      events: [
        event("o1", "opened", { Commit: HEAD, Issue: "41487", By: "@dev/3" }),
        event("d1", "cancelled", { Commit: sha("b"), Reason: "dropped", By: "@dev/3" }),
      ],
    }
    expect(openingWrittenByDrop(segment)).toBe(false)
  })

  it("is not an opening that names a Base, whatever follows it", () => {
    const segment = {
      opened: "o1",
      events: [
        event("o1", "opened", { Commit: HEAD, Issue: "41487", By: "@dev/3", Base: sha("c") }),
        event("d1", "cancelled", { Commit: HEAD, Reason: "dropped", By: "@dev/3" }),
      ],
    }
    expect(openingWrittenByDrop(segment)).toBe(false)
  })

  it("is not a cancelled ending that is not a drop", () => {
    const segment = {
      opened: "o1",
      events: [
        event("o1", "opened", { Commit: HEAD, Issue: "41487", By: "@dev/3" }),
        event("d1", "cancelled", { Commit: HEAD, Reason: "superseded", By: "@dev/3" }),
      ],
    }
    expect(openingWrittenByDrop(segment)).toBe(false)
  })
})
