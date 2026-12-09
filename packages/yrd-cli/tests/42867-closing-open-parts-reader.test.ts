/**
 * @failure  a host whose issues `view` carries no openRows/openChildren, or cannot answer, silently passes every
 *           Closes trailer, so nobody learns the submit check never ran (hh #42867, @cto 2be25537).
 * @level    l0 — the pure reading of one `view` answer.
 * @consumer yrd submit's closing open-parts check
 * @testonly none
 */
import { expect, it } from "vitest"
import { closingOpenPartsFrom } from "../src/issue-resolver.ts"

it("reads open rows and children, and says on stderr when it has to skip", () => {
  const said: string[] = []
  const say = (text: string) => void said.push(text)
  expect(
    closingOpenPartsFrom(
      "42595",
      { available: true, data: [{ openRows: ["b. fix"], openChildren: [{ id: "42601", title: "prove it" }] }] },
      say,
    ),
  ).toEqual({ kind: "read", rows: ["b. fix"], children: [{ id: "42601", title: "prove it" }] })
  expect(said).toEqual([])

  expect(closingOpenPartsFrom("42595", { available: true, data: { id: "42595", status: "todo" } }, say)).toMatchObject({
    kind: "unknown",
  })
  expect(
    closingOpenPartsFrom("42595", { available: false, reason: "issue info unavailable: km timed out" }, say),
  ).toMatchObject({ kind: "unknown", reason: "issue info unavailable: km timed out" })
  expect(said).toEqual([
    "yrd: a closing trailer on 42595 was not checked for open task rows or children (#42867): its issues provider's view carries no openRows and openChildren\n",
    "yrd: a closing trailer on 42595 was not checked for open task rows or children (#42867): issue info unavailable: km timed out\n",
  ])
})
