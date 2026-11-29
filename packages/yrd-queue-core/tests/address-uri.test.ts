/**
 * @failure  yrd:// URIs drift from ADR-0028/ADR-0036 or break on slash-branches, escaped delimiters, or WHATWG URL parsing.
 * @level    l0
 * @consumer @yrd/queue-core parseYrdUri, formatYrdUri, formatYrdCopyLink (#35016 AC2)
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import { formatYrdCopyLink, formatYrdUri, parseYrdUri } from "../src/address.ts"

const SHA = "0123456789abcdef0123456789abcdef01234567"

describe("ADR-0036 yrd:// URI parser and formatter", () => {
  test.each([
    "yrd://github.com/beorn/hh-dev@main",
    "yrd://github.com/beorn/hh-dev@feature/runs/5?run=2342",
    `yrd://github.com/beorn/hh-dev@release%402026?change=task%2F35016&head=${SHA}`,
    "yrd://gitlab.co/org/team/repo@release%231.0?change=fix%2Bplus",
  ])("round-trips canonical URI %s and agrees with WHATWG URL", (canonical) => {
    const parsed = parseYrdUri(canonical)
    expect(parsed.canonical).toBe(canonical)
    expect(formatYrdUri(parsed)).toBe(canonical)
    const whatwg = new URL(canonical)
    expect(whatwg.protocol).toBe("yrd:")
    expect(whatwg.host).toBe(parsed.queue.host)
  })

  test("distinguishes branch feature/runs/5 from ?run=2342 without collision", () => {
    const uri = parseYrdUri("yrd://github.com/beorn/hh-dev@feature/runs/5?run=2342")
    expect(uri.kind).toBe("run")
    if (uri.kind !== "run") throw new Error("expected run")
    expect(uri.queue.queue).toBe("feature/runs/5")
    expect(uri.number).toBe(2342)
  })

  test("preserves literal + in change branch names (RFC 3986, never space)", () => {
    const uri = parseYrdUri("yrd://github.com/beorn/hh-dev@main?change=feat%2Ffoo%2Bbar")
    expect(uri.kind).toBe("change")
    if (uri.kind !== "change") throw new Error("expected change")
    expect(uri.branch).toBe("feat/foo+bar")
    expect(uri.head).toBeNull()
    expect(formatYrdUri(uri)).toBe("yrd://github.com/beorn/hh-dev@main?change=feat%2Ffoo%2Bbar")
  })

  test("Copy Link matrix matches ADR-0036 for queue, run, and change", () => {
    const queue = formatYrdCopyLink(parseYrdUri("yrd://github.com/beorn/hh-dev@main"))
    expect(queue).toEqual({
      reference: "github.com/beorn/hh-dev@main",
      uri: "yrd://github.com/beorn/hh-dev@main",
      permalink: null,
      markdown: "[hh-dev@main](yrd://github.com/beorn/hh-dev@main)",
    })

    const run = formatYrdCopyLink(parseYrdUri("yrd://github.com/beorn/hh-dev@main?run=2342"))
    expect(run).toEqual({
      reference: "github.com/beorn/hh-dev@main#2342",
      uri: "yrd://github.com/beorn/hh-dev@main?run=2342",
      permalink: "yrd://github.com/beorn/hh-dev@main?run=2342",
      markdown: "[hh-dev@main#2342](yrd://github.com/beorn/hh-dev@main?run=2342)",
    })

    const change = formatYrdCopyLink(parseYrdUri(`yrd://github.com/beorn/hh-dev@main?change=task%2F35016&head=${SHA}`))
    expect(change).toEqual({
      reference: "task/35016 on github.com/beorn/hh-dev@main",
      uri: `yrd://github.com/beorn/hh-dev@main?change=task%2F35016&head=${SHA}`,
      permalink: `yrd://github.com/beorn/hh-dev@main?change=task%2F35016&head=${SHA}`,
      markdown: `[task/35016](yrd://github.com/beorn/hh-dev@main?change=task%2F35016&head=${SHA})`,
    })
  })

  test.each([
    ["missing scheme", "github.com/beorn/hh-dev@main", /must begin with yrd:\/\//u],
    ["fragment run rejected", "yrd://github.com/beorn/hh-dev@main#2342", /fragments/u],
    ["implicit owner/repo without host", "yrd://beorn/hh-dev@main", /explicit host required/u],
    ["empty query", "yrd://github.com/beorn/hh-dev@main?", /empty query/u],
    ["unknown query param", "yrd://github.com/beorn/hh-dev@main?foo=bar", /unknown query parameter/u],
    ["run and change together", "yrd://github.com/beorn/hh-dev@main?run=1&change=task%2F1", /mutually exclusive/u],
    ["head without change", `yrd://github.com/beorn/hh-dev@main?head=${SHA}`, /requires 'change'/u],
    ["head with run", `yrd://github.com/beorn/hh-dev@main?run=1&head=${SHA}`, /only valid with 'change'/u],
    ["leading-zero run", "yrd://github.com/beorn/hh-dev@main?run=01", /invalid run number/u],
    ["short head commit", "yrd://github.com/beorn/hh-dev@main?change=task%2F1&head=deadbeef", /40 lowercase hex/u],
    ["raw @ in branch", "yrd://github.com/beorn/hh-dev@release@2026", /raw @ or #/u],
  ])("refuses %s (%s)", (_label, input, pattern) => {
    expect(() => parseYrdUri(input)).toThrow(pattern)
  })
})
