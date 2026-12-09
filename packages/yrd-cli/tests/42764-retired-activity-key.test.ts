/**
 * @failure hh #42764 retired the `activity:` verb and the parser then refused it, so recovery could not re-read the
 * issues.yml of any event committed before the retirement: 637 issue events were held and Yrd read unhealthy.
 * @level l1 @consumer issue-event recovery re-reading historical declarations
 */
import { describe, expect, it } from "vitest"
import { parseIssuesDeclaration } from "../src/issues/declaration.ts"

const BEFORE_42764 = [
  "list: [km, bd, list, --json]",
  "activity: [km, journal, writes, --since, '{since}']",
  "event-timeout-ms: 780000",
].join("\n")

describe("hh #42764: a retired issues.yml key", () => {
  it("still reads a declaration written before activity was retired, and ignores the key", () => {
    const declaration = parseIssuesDeclaration(BEFORE_42764, "dev@2b8c41e1:issues.yml")
    expect(declaration.eventTimeoutMs).toBe(780_000)
    expect(Object.keys(declaration)).not.toContain("activity")
  })

  it("still refuses a key that was never a verb", () => {
    expect(() => parseIssuesDeclaration("list: [km]\nactivty: [km]", "dev@x:issues.yml")).toThrow(
      /yrd-issues-declaration-invalid: dev@x:issues.yml: key "activty" is not a verb/,
    )
  })
})
