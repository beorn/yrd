/**
 * @failure A page a detached worker could not send (its inherited identity retired under it) waits in its outbox until
 *          the next merge, or forever with no merge: the queue declares no way to hand an outbox to the entry that
 *          owns it, a missing directory reads as an error, an unreadable one reads as empty, or a full one floods its
 *          reader every tick (hh #40243, @cto 0fbb9b46).
 * @level l1 (declaration parsing, the due rule, and a real dispatch over one prepared notify worktree)
 * @consumer `yrd queue up`'s per-round outbox look and any `notify:` entry declaring `outbox:`.
 * @testonly none
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { parseConfig, type Notifier } from "../src/config.ts"
import { notifyOutbox, outboxesDue, outboxHolds, OUTBOX_EVERY_MS, type OutboxNotice } from "../src/with-notify.ts"
import { testGitIn } from "../../../tests/support/test-git-in.ts"

const SOURCE = { at: "captured-target-A", blob: "b".repeat(40), target: { branch: "main", remote: "origin" } } as const

const roots: string[] = []
afterAll(() => {
  // raw-delete-allow: this file's own mkdtemp roots under the OS temp dir, as with-notify.test.ts cleans its fixtures.
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "yrd-outbox-")))
  roots.push(root)
  return root
}

describe("an outbox in the notify declaration", () => {
  it("reads an entry that declares its directory with the outbox event", () => {
    const config = parseConfig(
      "notify:\n  - pager:\n      on: [outbox]\n      outbox: /var/pages/outbox\n      run: bun page.ts\n",
      SOURCE,
    )
    expect(config.notify).toEqual([{ name: "pager", on: ["outbox"], run: "bun page.ts", outbox: "/var/pages/outbox" }])
  })

  it.each([
    ["the event without a directory", "on: [outbox]", /on: outbox needs outbox: <absolute directory>/u],
    [
      "a directory without the event",
      "on: [merged]\n      outbox: /var/pages/outbox",
      /outbox: is declared only with outbox in on:/u,
    ],
    ["a relative directory", "on: [outbox]\n      outbox: pages/outbox", /outbox: must be an absolute directory/u],
  ])("refuses %s by name", (_case, body, refusal) => {
    expect(() => parseConfig(`notify:\n  - pager:\n      ${body}\n      run: bun page.ts\n`, SOURCE)).toThrow(refusal)
  })

  it("never hands the occasion to an entry that does not name it", () => {
    const config = parseConfig("notify:\n  - submitter:\n      run: bun tools/yrd-notify.ts\n", SOURCE)
    expect(config.notify[0]?.on).not.toContain("outbox")
  })
})

describe("when an outbox is owed a look", () => {
  const pager = (outbox: string): Notifier => ({ name: "pager", on: ["outbox"], run: "true", outbox })

  it("holds nothing while the directory is absent or holds only a writer's dot-named temporary", () => {
    const root = scratch()
    const outbox = join(root, "outbox")
    expect(outboxHolds(outbox)).toBe(false)
    mkdirSync(outbox)
    writeFileSync(join(outbox, ".page.json.tmp"), "{}")
    expect(outboxHolds(outbox)).toBe(false)
    writeFileSync(join(outbox, "page.json"), "{}")
    expect(outboxHolds(outbox)).toBe(true)
  })

  it("tells a holding outbox at the first look, then at most once a minute, so a page lands inside two minutes", () => {
    const root = scratch()
    const outbox = join(root, "outbox")
    mkdirSync(outbox)
    writeFileSync(join(outbox, "page.json"), "{}")
    const told = new Map<string, number>()
    const t0 = 1_000_000
    expect(outboxesDue([pager(outbox)], told, t0).due.map((each) => each.name)).toEqual(["pager"])
    expect(outboxesDue([pager(outbox)], told, t0 + 10_000).due).toEqual([])
    expect(outboxesDue([pager(outbox)], told, t0 + OUTBOX_EVERY_MS - 1).due).toEqual([])
    expect(outboxesDue([pager(outbox)], told, t0 + OUTBOX_EVERY_MS).due.map((each) => each.outbox)).toEqual([outbox])
    expect(OUTBOX_EVERY_MS).toBeLessThanOrEqual(60_000)
  })

  it("names an outbox it cannot read instead of taking it for empty", () => {
    const { due, unreadable } = outboxesDue([pager("/x/outbox")], new Map(), 0, () => {
      throw new Error("EACCES: permission denied")
    })
    expect(due).toEqual([])
    expect(unreadable).toEqual([{ entry: "pager", outbox: "/x/outbox", error: "EACCES: permission denied" }])
  })
})

describe("handing an outbox to its entry", () => {
  it("runs only the declaring entry, with the record on stdin and the service's own environment", async () => {
    const root = scratch()
    const repo = join(root, "repo")
    await testGitIn(root)(["init", "--quiet", "--initial-branch=main", repo])
    const git = testGitIn(repo)
    await git(["config", "user.email", "notify@yrd.test"])
    await git(["config", "user.name", "yrd"])
    writeFileSync(join(repo, "file.txt"), "x\n")
    await git(["add", "file.txt"])
    await git(["commit", "--quiet", "-m", "one commit"])
    const targetSha = (await git(["rev-parse", "HEAD"])).trim()
    const records = join(root, "records.jsonl")
    const identity = join(root, "live-identity")
    writeFileSync(identity, "dummy\n")
    const outbox = join(root, "outbox")
    const entry: Notifier = {
      name: "pager",
      on: ["outbox"],
      outbox,
      run: `cat >> ${records}; printf '%s\\n' "$HAB_ID_TOKEN_FILE" >> ${records}`,
    }
    const notice: OutboxNotice = {
      record: "outbox",
      outbox,
      endingId: "outbox:pager:2026-12-03T05:25:16.000Z",
      endedAt: "2026-12-03T05:25:16.000Z",
    }
    const handed = await notifyOutbox(
      {
        git,
        repo,
        targetSha,
        workdir: join(root, "workdir"),
        tempRoot: join(root, "tmp"),
        notify: [entry, { name: "submitter", on: ["merged", "outbox"], run: `echo wrong >> ${records}` }],
        setup: "true",
        env: { ...process.env, HAB_ID_TOKEN_FILE: identity },
      },
      entry,
      notice,
    )
    expect(handed.map((each) => [each.name, each.delivery])).toEqual([["pager", "sent"]])
    const [record, path, ...rest] = readFileSync(records, "utf8").trim().split("\n")
    expect(JSON.parse(record ?? "")).toEqual(notice)
    expect(path).toBe(identity)
    expect(rest).toEqual([])
  })
})
