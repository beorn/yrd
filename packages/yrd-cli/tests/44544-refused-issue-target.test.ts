/**
 * @failure A submitted or merged issue event whose provider proved its target names nothing (retryable:false) was
 *          held forever: every recovery pass asked again, and the queue health counted it as held with no cure.
 * @level    l1 (pure classification of one recovery outcome)
 * @consumer the queue service log and the health document's heldIssueEvents fact
 * @testonly none
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { endRefusedIssueTarget } from "../src/post-merge.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workdirWithLog(opId: string, refusal: string): string {
  const root = mkdtempSync(join(tmpdir(), "yrd-44544-"))
  roots.push(root)
  mkdirSync(join(root, "logs", "issue-events"), { recursive: true })
  writeFileSync(join(root, "logs", "issue-events", `${opId}.log`), JSON.stringify({ refusal: { reason: refusal, retryable: false } }) + "\n")
  return root
}

const failed = { status: "failed" as const, diagnostic: "yrd-submitted-abc: refused" }

describe("a provider-refused issue target ends its event (hh 44544)", () => {
  it("ends a failed event whose child log proves the target names nothing, by name", () => {
    const opId = "yrd-submitted-abc"
    const workdir = workdirWithLog(opId, "State rail target not found: pill team")
    const ended = endRefusedIssueTarget(failed, { kind: "submitted", opId, issue: "pill team", workdir })
    expect(ended.status).toBe("ended")
    expect(ended).toMatchObject({ outcome: "refused" })
    expect(ended.status === "ended" ? ended.note : "").toContain('its target "pill team" names nothing')
  })

  it("leaves every other outcome alone: a retryable refusal, an absent log, and a settled event", () => {
    const opId = "yrd-merged-abc"
    const workdir = workdirWithLog(opId, "State rail target not found: other")
    expect(endRefusedIssueTarget(failed, { kind: "merged", opId, issue: "#1", workdir })).toBe(failed)
    expect(endRefusedIssueTarget(failed, { kind: "merged", opId, issue: "#1", workdir: join(workdir, "absent") })).toBe(failed)
    const fulfilled = { status: "fulfilled" as const }
    expect(endRefusedIssueTarget(fulfilled, { kind: "merged", opId, issue: "other", workdir })).toBe(fulfilled)
  })
})
