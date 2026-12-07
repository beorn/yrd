/**
 * @failure 29772 (@cto c8d7113d ruling 2): a release request and a close request share one store, so a file
 *   whose key and intent disagree must be refused loud as malformed, a close file written before intents
 *   existed must still read as a close, and the two intents for one path must never take each other's slot.
 * @level   l1 (real request files in a temp workdir)
 * @consumer the queue round's request consumer, which dispatches on the intent this reader returns
 * @reach   fs-walk <fixture-only: the request store this test makes under the OS temp root>
 * @testonly none
 */
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import {
  closeRequestFile,
  closeRequestsDirectory,
  readCloseRequest,
  releaseRequestFile,
  writeCloseRequest,
  writeReleaseRequest,
  type EnvCloseRequest,
  type EnvReleaseRequest,
} from "../src/env-close-requests.ts"

const path = "/hh/var/wt/29772-fixture"
const uid = 3001

function release(tip: string): EnvReleaseRequest {
  return {
    intent: "release-checkout",
    name: "29772-fixture",
    path,
    requester: "@dev/luna5",
    uid,
    at: "2026-10-28T18:00:00.000Z",
    predicate: "direct-admission",
    release: {
      branch: "task/29772-fixture",
      tip,
      issue: "29772",
      reason: "retain checkout",
      by: "@dev/luna5",
      submodules: false,
    },
  }
}

function store(): string {
  const workdir = mkdtempSync(join(tmpdir(), "yrd-29772-intent-"))
  mkdirSync(closeRequestsDirectory(workdir), { recursive: true })
  return workdir
}

// 34317: `ending` is optional on both sides of the conflict message, so the refusal must name the
// absence instead of interpolating JSON.stringify(undefined), which prints the word "undefined".
it("34317: names an absent optional ending in the conflict refusal instead of printing undefined", () => {
  const workdir = store()
  const standing: EnvCloseRequest = {
    intent: "close",
    name: "34317-fixture",
    path,
    requester: "@dev/luna3",
    uid,
    at: "2026-11-14T20:00:00.000Z",
    predicate: "direct-admission",
    options: {},
    head: "a".repeat(40),
  }
  writeCloseRequest(workdir, standing)
  let message = ""
  try {
    writeCloseRequest(workdir, { ...standing, options: { noRehome: true } })
  } catch (error) {
    message = error instanceof Error ? error.message : String(error)
  }
  expect(message).toContain("already stands")
  expect(message).not.toContain("undefined")
  expect(message.match(/ending \(none\)/gu)).toHaveLength(2)
})

it("keys a release apart from a close for the same path, and re-filing the same release matches it", () => {
  const workdir = store()
  const closed = writeCloseRequest(workdir, {
    intent: "close",
    name: "29772-fixture",
    path,
    requester: "@dev/luna5",
    uid,
    at: "2026-10-28T18:00:00.000Z",
    predicate: "direct-admission",
    options: {},
    head: "a".repeat(40),
  })
  const first = writeReleaseRequest(workdir, release("b".repeat(40)))
  const again = writeReleaseRequest(workdir, release("b".repeat(40)))
  expect(first.file).toBe(releaseRequestFile(workdir, path, "task/29772-fixture"))
  expect(first.file).not.toBe(closed.file)
  expect(again).toEqual({ file: first.file, alreadyStood: true })
  expect(readdirSync(closeRequestsDirectory(workdir)).sort()).toHaveLength(2)
  expect(readCloseRequest(closed.file)?.intent).toBe("close")
  expect(readCloseRequest(first.file)?.intent).toBe("release-checkout")
  expect(() => writeReleaseRequest(workdir, release("c".repeat(40)))).toThrow(/already stands/u)
})

// 31936: delegation must preserve explicit loss intent and refuse an intent
// change at the standing key; existing release tests contain no discard field.
it("round-trips explicit discard and keeps legacy release intent ordinary", () => {
  const workdir = store()
  const ordinary = release("b".repeat(40))
  const destructive = { ...ordinary, release: { ...ordinary.release, discard: true } }
  const first = writeReleaseRequest(workdir, ordinary)
  expect(readCloseRequest(first.file)).toMatchObject({ release: { branch: ordinary.release.branch } })
  expect(() => writeReleaseRequest(workdir, destructive)).toThrow(/already stands/u)
  expect(
    writeReleaseRequest(workdir, { ...ordinary, release: { ...ordinary.release, discard: false } }).alreadyStood,
  ).toBe(true)
  const other = store()
  const written = writeReleaseRequest(other, destructive)
  expect(readCloseRequest(written.file)).toMatchObject({ release: { discard: true } })
  expect(writeReleaseRequest(other, destructive).alreadyStood).toBe(true)
  expect(() => writeReleaseRequest(other, ordinary)).toThrow(/already stands/u)
  writeFileSync(written.file, JSON.stringify({ ...destructive, release: { ...destructive.release, discard: "true" } }))
  expect(() => readCloseRequest(written.file)).toThrow(/discard.*boolean/u)
})

it("reads a close file written before intents existed as a legacy close", () => {
  const workdir = store()
  const file = closeRequestFile(workdir, path)
  const { intent: _intent, ...legacy } = {
    intent: "close",
    name: "29772-fixture",
    path,
    requester: "@dev/luna2",
    uid,
    at: "2026-10-20T18:00:00.000Z",
    predicate: "direct-admission",
    options: { noRehome: true },
    head: "a".repeat(40),
  }
  writeFileSync(file, `${JSON.stringify(legacy)}\n`)
  expect(readCloseRequest(file)).toMatchObject({ intent: "close", path, options: { noRehome: true } })
})

it("refuses loud a file whose key and intent disagree", () => {
  const workdir = store()
  const releaseFile = releaseRequestFile(workdir, path, "task/29772-fixture")
  const { intent: _intent, ...unnamed } = release("b".repeat(40))
  writeFileSync(releaseFile, `${JSON.stringify(unnamed)}\n`)
  expect(() => readCloseRequest(releaseFile)).toThrow(
    /malformed: a release-keyed file must carry intent "release-checkout"/u,
  )
  const closeFile = closeRequestFile(workdir, path)
  writeFileSync(closeFile, `${JSON.stringify(release("b".repeat(40)))}\n`)
  expect(() => readCloseRequest(closeFile)).toThrow(/malformed: a close-keyed file carries intent "close" or none/u)
})

// #41802 (@cto 90e2578f): every cleanup round re-files a close for each ended environment, about 50 a round. The file
// is keyed on the environment's path alone, so a re-file finds the standing request and never adds a second one.
it("keeps one close request per environment however many rounds re-file it", () => {
  const workdir = store()
  const ending = { remote: "origin", queue: "main", branch: "task/41802-fixture", event: "e".repeat(40) }
  const refile = (at: string): EnvCloseRequest => ({
    intent: "close",
    name: "41802-fixture",
    path,
    requester: "yrd",
    uid,
    at,
    predicate: "direct-admission",
    options: { noRehome: true },
    head: "a".repeat(40),
    ending,
  })
  const first = writeCloseRequest(workdir, refile("2026-12-07T08:00:00.000Z"))
  const second = writeCloseRequest(workdir, refile("2026-12-07T08:20:00.000Z"))
  const third = writeCloseRequest(workdir, refile("2026-12-07T08:40:00.000Z"))
  expect(first.alreadyStood).toBe(false)
  expect([second.alreadyStood, third.alreadyStood]).toEqual([true, true])
  expect([second.file, third.file]).toEqual([first.file, first.file])
  expect(readdirSync(closeRequestsDirectory(workdir))).toHaveLength(1)
  expect(readCloseRequest(first.file)?.at, "the standing request keeps its first filing").toBe(
    "2026-12-07T08:00:00.000Z",
  )
  // A re-file naming another ending is refused by name, never stored beside the standing one.
  expect(() =>
    writeCloseRequest(workdir, { ...refile("2026-12-07T09:00:00.000Z"), ending: { ...ending, event: "f".repeat(40) } }),
  ).toThrow("already stands")
  expect(readdirSync(closeRequestsDirectory(workdir))).toHaveLength(1)
})
