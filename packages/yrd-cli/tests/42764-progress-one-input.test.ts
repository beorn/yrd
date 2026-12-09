/**
 * @failure #42764 (2026-12-09): the one-shot `list-page --progress` read `km journal writes` (write-log commits, whole
 *          seconds) while the resident reader folded the provider's journal frames (milliseconds, another write set).
 *          0 of 259 in-progress reasons matched, and Hightea rewrote ~370 rows each time it switched routes, ~740
 *          writes a burst. Both routes now read the provider's journal frames through one walk and one fold.
 * @level   l2 (a real provider process speaking the page-serve journal frames)
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { progressOf } from "../src/issues/in-progress.ts"
import { ProgressServeRefusal, readServedActivity, serveProgressReader } from "../src/issues/progress-serve.ts"

const NOW = 1_796_800_000_000
const HOUR = 3_600_000
const provider = join(import.meta.dirname, "support/fake-journal-provider.ts")

function fixture(): string {
  const directory = mkdtempSync(join(tmpdir(), "yrd-42764-"))
  const file = join(directory, "journal.json")
  const line = (seq: number, path: string, actor: string, ts: number) => ({ seq, path, actor, ts })
  writeFileSync(
    file,
    JSON.stringify([
      line(1, "@i/a/101-old.md", "@dev/1", NOW - 30 * HOUR), // outside the 24 h window
      { seq: 2, path: null, actor: "@dev/9", ts: NOW - 3 * HOUR }, // a vault-level write: names no issue
      line(3, "@i/a/102-two.md", "@dev/2", NOW - 5 * HOUR),
      line(4, "@i/a/102-two.md", "@dev/2", NOW - 2 * HOUR + 417), // a millisecond time the write log cannot carry
      line(5, "@i/a/103-three.md", "@dev/3", NOW - HOUR),
      line(6, "@i/a/103-three.md", "@chief", NOW - 10 * 60_000),
    ]),
  )
  return file
}

async function readerFrame(argv: string[]) {
  const written: string[] = []
  await serveProgressReader({
    argv,
    cwd: process.cwd(),
    env: process.env,
    readHolds: async () => [],
    log: () => {},
    now: () => NOW,
    input: (async function* () {
      yield `${JSON.stringify({ seq: 1, request: { progress: true } })}\n`
    })(),
    output: { write: (text: string) => written.push(text) },
  })
  const answer = JSON.parse(written.join("").trim()) as { progress: Record<string, unknown> }
  const { seq: _seq, lagSeq: _lag, asOf: _asOf, ...progress } = answer.progress
  return progress
}

describe("#42764: the one-shot and the resident reader read one activity input", () => {
  test("a frame from either route over the same journal at the same instant is equal", async () => {
    const argv = [process.execPath, provider, fixture()]
    const reader = await readerFrame(argv)
    const events = await readServedActivity({ argv, cwd: process.cwd(), env: process.env, now: NOW })
    const oneShot = progressOf([], NOW, { events })
    expect(oneShot.ok).toBe(true)
    expect(oneShot.ok && oneShot.progress).toEqual(reader)
    expect(reader).toMatchObject({ source: "ok" })
    // The window walk read every batch: the millisecond write is the one the reason names.
    expect(JSON.stringify(reader)).toContain(new Date(NOW - 2 * HOUR + 417).toISOString())
    expect(JSON.stringify(reader)).not.toContain("101-old")
  })

  test("a provider that refuses the journal refuses the one-shot read by name; nothing else answers it", async () => {
    const argv = [process.execPath, provider, fixture(), "refuse"]
    const read = readServedActivity({ argv, cwd: process.cwd(), env: process.env, now: NOW })
    await expect(read).rejects.toBeInstanceOf(ProgressServeRefusal)
    await expect(read).rejects.toThrow("this fake answers journal frames only")
  })

  test("a provider that answers full records to an activity request is refused by name, never read without km's path rule", async () => {
    const argv = [process.execPath, provider, fixture(), "full"]
    await expect(readServedActivity({ argv, cwd: process.cwd(), env: process.env, now: NOW })).rejects.toThrow(
      'predates fields:"activity"',
    )
  })
})

/**
 * @failure @cto 134107e4: readServedActivity awaited each answer with no deadline and no stop signal, so a provider
 *          that never answered (a loaded km daemon) held list-page --progress past its --timeout-ms, and a stop never
 *          killed the km child.
 * @level   l2 (a real child process that reads its request and never prints)
 */
describe("#42764 (@cto 134107e4): the served activity read runs under the caller's limits", () => {
  function silentProvider(): string[] {
    const file = join(mkdtempSync(join(tmpdir(), "yrd-42764-silent-")), "silent.ts")
    writeFileSync(file, "process.stdin.resume()\nsetInterval(() => {}, 1_000)\n")
    return [process.execPath, file]
  }

  test("a provider that never answers ends the read at the caller's timeout, by name, and is killed", async () => {
    const started = performance.now()
    const read = readServedActivity({
      argv: silentProvider(),
      cwd: process.cwd(),
      env: process.env,
      now: NOW,
      timeoutMs: 300,
    })
    await expect(read).rejects.toThrow(
      /page-serve-timeout: journal request yrd-journal-1: no answer within the read's 300 ms/,
    )
    // Killed at once: a provider let go gracefully would have held the read 2 s more.
    expect(performance.now() - started).toBeLessThan(1_800)
  })

  test("no answer within the per-answer bound ends the read by name", async () => {
    const read = readServedActivity({
      argv: silentProvider(),
      cwd: process.cwd(),
      env: process.env,
      now: NOW,
      noProgressTimeoutMs: 200,
    })
    await expect(read).rejects.toThrow(/page-serve-no-progress: journal request yrd-journal-1: no answer for 200 ms/)
  })

  test("a stop ends the read by name and kills the provider", async () => {
    const stop = new AbortController()
    const started = performance.now()
    const read = readServedActivity({
      argv: silentProvider(),
      cwd: process.cwd(),
      env: process.env,
      now: NOW,
      signal: stop.signal,
    })
    setTimeout(() => stop.abort("operator stop"), 150)
    await expect(read).rejects.toThrow(/page-serve-stopped: journal request yrd-journal-1: stopped: operator stop/)
    expect(performance.now() - started).toBeLessThan(1_800)
  })
})
