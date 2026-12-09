/**
 * #42237 (queue-30s phase 0(d2)): the round's closing row. On both live queues the counted `remote-calls` row read
 * processes 0, ssh_children 0 and remote_ms 0 (294/294 Hightea rounds, 230/231 hh-dev, 2026-12-08) while the same
 * rounds' `remote` rows summed 49-55 s. The capture was empty, and its zeros read as "no remote time". Design §7:
 * missing timing is a named gap, never a zero.
 * @level l2 @consumer queue operator reading a round's remote time
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { BEYOND_REFRESH_LIMIT, remoteCallsClosingRecord, traceRemoteCalls } from "../src/remote-calls.ts"

const made: string[] = []
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true })
})

function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), "yrd-remote-closing-"))
  made.push(path)
  return path
}

describe("the round's closing remote-calls row (#42237)", () => {
  it("names an empty trace2 capture as a gap instead of writing zeros", () => {
    const directory = join(scratch(), "trace2")
    const traced = traceRemoteCalls(directory, { refresh: true, seams: true })
    // No git process ran with the capture's environment: the live queues' case.

    const record = remoteCallsClosingRecord(traced.end(), directory, BEYOND_REFRESH_LIMIT)

    expect(record).toEqual({
      kind: "warning",
      subject: "remote-calls",
      gap: "empty-trace2-capture",
      reason: expect.stringContaining(`the round's trace2 capture at ${directory} recorded no git process`),
    })
    expect(record).not.toHaveProperty("processes")
    expect(record).not.toHaveProperty("remote_ms")
  })

  it("counts a capture that recorded git, as the remote-calls row", () => {
    const directory = join(scratch(), "trace2")
    const traced = traceRemoteCalls(directory, { refresh: true, seams: true })
    const ran = spawnSync("git", ["--version"], { env: { ...process.env, ...traced.env }, encoding: "utf8" })
    expect(ran.status, ran.stderr).toBe(0)

    const record = remoteCallsClosingRecord(traced.end(), directory, BEYOND_REFRESH_LIMIT)

    expect(record).toMatchObject({ kind: "remote-calls", processes: 1, remote_ms: 0, unreadable: 0 })
  })
})
