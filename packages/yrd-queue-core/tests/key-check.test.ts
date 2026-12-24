/**
 * @failure A look for keys that never finished lets a submit go to the remote, or its refusal is cut before the log's path.
 * @level l1
 * @consumer importSubmitIntent, right before the queue's first push (48128)
 * @testonly none
 */

import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterEach, expect, it, vi } from "vitest"
import { refuseKeys } from "../src/key-check.ts"

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) safeRemoveSync(root, { within: realpathSync(tmpdir()) })
})

const look = async (run: string): Promise<string> => {
  const root = mkdtempSync(join(tmpdir(), "yrd-key-check-"))
  roots.push(root)
  const change = { base: "a".repeat(40), branch: "task/x", head: "b".repeat(40) }
  const places = { run, logDir: join(root, "log"), tmpdir: join(root, "tmp") }
  return refuseKeys(root, change, places, process.env).then(
    () => "let on",
    (error: Error) => error.message,
  )
}

it("lets a submit on only when the look ended with 0 within its minute", async () => {
  expect(await look("exit 0")).toBe("let on")
  expect(await look('echo "$YRD_CHECK_TIMEOUT_MS"; exit 2')).toMatch(
    /^key-check did not pass \S+ \(the check said it could not judge\)[^]*\n60000$/u,
  )
  const start = Date.now()
  let looks = 0
  vi.spyOn(Date, "now").mockImplementation(() => start + 60_000 * looks++)
  expect(await look("exit 0")).toContain("(it ran past its minute)")
})

it("names the log first and quotes little enough for one message", async () => {
  const said = await look("for i in $(seq 40); do printf 'a.ts:%s %0200d\\n' $i 0; done; echo last; exit 1")
  expect(said).toMatch(/^key-check did not pass task\/x@b{40} \(exit 1\); this submit pushed nothing \(log \S+\):\n/u)
  expect(said).toMatch(/\nlast$/u)
  expect(said.length).toBeLessThan(2_500)
})
