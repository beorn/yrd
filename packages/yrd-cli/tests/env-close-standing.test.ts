/**
 * @failure hh #42232 (@cto a1aea5c5): the #41727 idle skip counts every standing close request. A request whose
 *   last attempt failed (custody refusal, dirty worktree, held lock) is republished with `triedAt` and never
 *   changes again, so "count > 0" would run full rounds forever with nothing to show. Only an untouched request
 *   is work; a re-request or a file no round can read still runs the round that acts on (or names) it.
 * @level l2 (real close-request files under the OS temp root)
 * @consumer the queue round's idle-skip predicate, and whoever waits for a standing close to be acted on
 * @reach fs-walk <fixture-only: the close-request directory this fixture makes under the OS temp root>
 * @testonly none
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it } from "vitest"
import {
  CLOSE_REQUEST_RETRY_AFTER_MS,
  ENV_CLOSE_PREDICATE,
  closeRequestsDirectory,
  markCloseRequestNamed,
  usableCloseRequests,
  writeCloseRequest,
} from "../src/env-close-requests.ts"
import type { EnvCloseRequest } from "../src/env-close-requests.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

const workdir = (): string => {
  const root = mkdtempSync(join(tmpdir(), "yrd-close-standing-"))
  roots.push(root)
  return root
}

const request: EnvCloseRequest = {
  intent: "close",
  name: "dev3",
  path: "/hh/var/wt/dev3-40970",
  requester: "@dev/3",
  uid: process.getuid?.() ?? 0,
  at: "2026-12-11T15:00:00.000Z",
  predicate: ENV_CLOSE_PREDICATE,
  options: {},
  head: "0123456789abcdef0123456789abcdef01234567",
}

it("an untouched request is work; one its last attempt put back is not, until it is filed again (#42232)", () => {
  const where = workdir()
  const { file } = writeCloseRequest(where, request)
  expect(usableCloseRequests(where)).toEqual([file])
  // The consumer's own republish after a refusal: same intent, `triedAt` added, nothing else changed.
  const keptAt = "2026-12-11T15:01:00.000Z"
  writeFileSync(file, `${JSON.stringify({ ...request, triedAt: keptAt })}\n`)
  // Freshly kept (the retry bound is 30 min, tested below): not work, so the idle skip holds.
  expect(usableCloseRequests(where, Date.parse(keptAt) + 5 * 60_000)).toEqual([])
  // A re-request replaces the file without `triedAt`: it is work again.
  writeFileSync(file, `${JSON.stringify(request)}\n`)
  expect(usableCloseRequests(where)).toEqual([file])
})

/** @failure #42232 stopped a kept request from pinning rounds and #43911 deleted the six-hour page that covered it,
 *          so a close deferred for a temporary reason waited for an unrelated merge however long the queue idled
 *          (@cto post-merge review 2026-12-11, 56987bf2a744 row 300).
 * @level l2 @consumer the queue round's idle-skip predicate, on a queue that went idle after one kept attempt
 */
it("a kept request counts again once its last attempt is older than the retry bound", () => {
  const where = workdir()
  const { file } = writeCloseRequest(where, request)
  const keptAt = "2026-12-11T15:01:00.000Z"
  writeFileSync(file, `${JSON.stringify({ ...request, triedAt: keptAt })}\n`)
  const keptMs = Date.parse(keptAt)
  expect(usableCloseRequests(where, keptMs + 5 * 60_000)).toEqual([])
  expect(usableCloseRequests(where, keptMs + CLOSE_REQUEST_RETRY_AFTER_MS - 1)).toEqual([])
  expect(usableCloseRequests(where, keptMs + CLOSE_REQUEST_RETRY_AFTER_MS)).toEqual([file])
})

it("a request no round can read counts once, until a round names it (#44299)", () => {
  const where = workdir()
  mkdirSync(closeRequestsDirectory(where), { recursive: true })
  const unreadable = join(closeRequestsDirectory(where), "broken-0123abcd.json")
  writeFileSync(unreadable, "not json\n")
  expect(usableCloseRequests(where)).toEqual([unreadable])
  // The round that names it records the naming beside the request, keyed by the file's own mtime.
  markCloseRequestNamed(unreadable)
  expect(usableCloseRequests(where)).toEqual([])
  // An edit by whoever owns it, or a re-request, changes the file and is named again.
  writeFileSync(unreadable, "still not json\n")
  expect(usableCloseRequests(where)).toEqual([unreadable])
  expect(() => JSON.parse(readFileSync(unreadable, "utf8"))).toThrow()
})
