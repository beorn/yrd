/**
 * @failure hh #42881 (2026-12-09): `yrd queue list` kept showing ~500 "activity is not a verb" warnings for held issue
 *          events after the declaration was cured, because a later pass that did not reach an event (recovery budget
 *          spent) wrote its row under a different identity, so the older failure stayed the event's shown result.
 * @ruling  @cto 071ffd35 (4): the listing's diagnostic join takes only an event's newest pass result.
 * @level   l1 (the post-merge attempt reader the listing joins)
 * @consumer queue-core-commands.ts withPostMergeIssueDiagnostics (yrd queue list)
 * @testonly none
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, describe, expect, it } from "vitest"
import { ISSUE_EVENT_RECOVERY_BUDGET_SPENT } from "../src/issue-event-edge.ts"
import { readPostMergeIssueDiagnostics } from "../src/post-merge.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: tmpdir(), allowMissing: true })
})

const merged = { branch: "task/a", mergedEvent: "e1", mergeSha: "a".repeat(40), providerId: "yrd-merged-aaa-e1" }
const submitted = {
  branch: "task/b",
  mergedEvent: "",
  mergeSha: "",
  providerId: "yrd-submitted-bbb",
  submitted: { event: "o1", head: "b".repeat(40) },
}
const notAVerb = 'yrd-issues-declaration-invalid: issues.yml: key "activity" is not a verb'
const spent = `${ISSUE_EVENT_RECOVERY_BUDGET_SPENT}120 s of receipt reads in this pass; the next pass continues`

function workdirWith(...passes: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>): string {
  const workdir = mkdtempSync(join(tmpdir(), "yrd-42881-"))
  roots.push(workdir)
  mkdirSync(join(workdir, "post-merge"))
  for (const [index, actions] of passes.entries()) {
    const name = `2026-12-09T12-0${String(index)}-00.000Z-pass${String(index)}.json`
    writeFileSync(join(workdir, "post-merge", name), JSON.stringify({ status: "done", issueActions: actions }))
  }
  return workdir
}

describe("hh #42881: the listing shows only an event's newest pass result", () => {
  it("an older failure is shown while no newer pass has a result for its event", () => {
    const workdir = workdirWith([
      { ...merged, status: "unavailable", recovery: true, diagnostic: notAVerb },
      { ...submitted, status: "unavailable", recovery: true, diagnostic: notAVerb },
    ])
    expect(readPostMergeIssueDiagnostics(workdir).map(({ providerId }) => providerId)).toEqual([
      merged.providerId,
      submitted.providerId,
    ])
  })

  it("a newer pass whose budget did not reach the event retires the older failure and adds none", () => {
    const workdir = workdirWith(
      [
        { ...merged, status: "unavailable", recovery: true, diagnostic: notAVerb },
        { ...submitted, status: "unavailable", recovery: true, diagnostic: notAVerb },
      ],
      [
        { ...merged, status: "unavailable", recovery: true, diagnostic: spent },
        { ...submitted, status: "unavailable", recovery: true, diagnostic: spent },
      ],
    )
    expect(readPostMergeIssueDiagnostics(workdir)).toEqual([])
  })

  it("a failure newer than the budget row is shown again", () => {
    const later = "receipt read timed out after 60 s (km slow)"
    const workdir = workdirWith(
      [{ ...merged, status: "unavailable", recovery: true, diagnostic: notAVerb }],
      [{ ...merged, status: "unavailable", recovery: true, diagnostic: spent }],
      [{ ...merged, status: "unavailable", recovery: true, diagnostic: later }],
    )
    expect(readPostMergeIssueDiagnostics(workdir).map(({ diagnostic }) => diagnostic)).toEqual([later])
  })
})
