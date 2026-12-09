/**
 * @failure hh 42518: a submit on a branch whose earlier head was withdrawn was refused with "a withdrawal already
 *          stands; this local submit will not reopen it" and no way forward. Twice on 2026-12-08 (@dev/3 hightea
 *          task/41517-feed-time-stop, @design/builder2 task/page-ask-not-a-room) a seat spent ~15 min finding the cure:
 *          submit the head under a new branch name.
 * @level   l1 (the refusal the round settles a withdrawn branch's submit with)
 * @consumer seats resubmitting on a withdrawn branch name
 * @testonly none
 */
import { expect, it } from "vitest"
import { withdrawnSubmitRefusal } from "../src/queue-core-commands.ts"

const OLD = "25d1cd63".padEnd(40, "0")
const NEW = "6d886a55".padEnd(40, "0")

it("refuses the withdrawn head itself and names the new-branch cure", () => {
  const refusal = withdrawnSubmitRefusal("task/41517-feed-time-stop", OLD, OLD, "@dev/3")
  expect(refusal).toContain("task/41517-feed-time-stop: a withdrawal of 25d1cd630000 already stands")
  expect(refusal).toContain("25d1cd630000 is the head that was withdrawn")
  expect(refusal).toContain(
    `submit it under a new one: git branch task/41517-feed-time-stop-2 ${OLD} && yrd submit task/41517-feed-time-stop-2 --submitter @dev/3`,
  )
})

it("refuses another head on the withdrawn name and names the same cure for that head", () => {
  const refusal = withdrawnSubmitRefusal("task/41517-feed-time-stop", NEW, OLD, "@design/builder2")
  expect(refusal).toContain("a withdrawal of 25d1cd630000 already stands; this local submit will not reopen it")
  expect(refusal).toContain("6d886a550000 is another head on the withdrawn name")
  expect(refusal).toContain(
    `git branch task/41517-feed-time-stop-2 ${NEW} && yrd submit task/41517-feed-time-stop-2 --submitter @design/builder2`,
  )
})

it("a withdrawal with no recorded head, and a request with no submitter, still print a runnable cure", () => {
  const refusal = withdrawnSubmitRefusal("task/page-ask-not-a-room", NEW, undefined, undefined)
  expect(refusal).toContain("task/page-ask-not-a-room: a withdrawal already stands")
  expect(refusal).toContain("yrd submit task/page-ask-not-a-room-2 --submitter <your seat>")
})
