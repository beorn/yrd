/**
 * @failure  yrd uri resource verbs stop using @yrd/queue-core parseYrdUri, drop etags, or bypass yrd submit checks.
 * @level    l0
 * @consumer @yrd/cli uri-commands (#35016 AC2/AC4/AC5)
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import {
  listYrdUriResource,
  readYrdUriResource,
  resolveYrdUriResource,
  submitYrdUriResource,
} from "../src/uri-commands.ts"

const SHA = "0123456789abcdef0123456789abcdef01234567"
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98"

function makeDeps(listPayload: unknown, showPayload: unknown = { branch: "task/35016", head: SHA }) {
  const submitted: Array<{ branch: string | undefined; options: unknown }> = []
  return {
    submitted,
    cwd: () => "/hh/dev",
    env: {},
    resolveQueueLocation: async (_from: string, queue: string | undefined) => ({
      repo: "/hh/dev",
      workdir: "/tmp/yrd-test-workdir",
      queue: queue ?? "main",
      owned: false,
      referenceStores: [],
      selection: {} as never,
    }),
    captureListJson: async () => JSON.stringify(listPayload),
    captureShowJson: async () => JSON.stringify(showPayload),
    runQueueSubmit: async (branch: string | undefined, options: unknown) => {
      submitted.push({ branch, options })
    },
  }
}

describe("yrd uri resource commands (#35016 AC4/AC5)", () => {
  test("resolve, read, and list parse via @yrd/queue-core and return deterministic sha256 etags", async () => {
    const deps = makeDeps({
      rows: [
        { branch: "task/35016", run: 42 },
        { branch: "feature/runs/5", run: 43 },
      ],
    })
    const meta = await resolveYrdUriResource("yrd://github.com/beorn/hh@main", deps)
    expect(meta.uri).toBe("yrd://github.com/beorn/hh@main")
    expect(meta.type).toBe("directory")
    expect(meta.etag).toMatch(/^sha256:[0-9a-f]{64}$/u)

    const read = await readYrdUriResource("yrd://github.com/beorn/hh@main", deps)
    expect(read.etag).toBe(meta.etag)
    expect(read.contentType).toBe("application/json")

    const entries = await listYrdUriResource("yrd://github.com/beorn/hh@main", deps)
    expect(entries).toEqual([
      { name: "?change=task%2F35016", type: "file" },
      { name: "?run=42", type: "file" },
      { name: "?change=feature%2Fruns%2F5", type: "file" },
      { name: "?run=43", type: "file" },
    ])
  })

  test("read validates pinned ?head= on ?change= URIs and refuses mismatches", async () => {
    const deps = makeDeps({}, { branch: "task/35016", head: SHA })
    const ok = await readYrdUriResource(`yrd://github.com/beorn/hh@main?change=task%2F35016&head=${SHA}`, deps)
    expect(ok.data).toContain(SHA)

    await expect(
      readYrdUriResource(`yrd://github.com/beorn/hh@main?change=task%2F35016&head=${OTHER_SHA}`, deps),
    ).rejects.toThrow(/has no recorded head matching/u)
  })

  test("submit routes through yrd submit with queue address and refuses run URIs or mismatched branch/head", async () => {
    const deps = makeDeps({})
    await submitYrdUriResource(
      `yrd://github.com/beorn/hh@main?change=task%2F35016&head=${SHA}`,
      { submitter: "@dev/15", head: SHA, json: true },
      deps,
    )
    expect(deps.submitted).toEqual([
      {
        branch: "task/35016",
        options: {
          queue: "github.com/beorn/hh@main",
          submitter: "@dev/15",
          json: true,
        },
      },
    ])

    await expect(
      submitYrdUriResource("yrd://github.com/beorn/hh@main?run=42", { submitter: "@dev/15" }, deps),
    ).rejects.toThrow(/immutable run URI/u)

    await expect(
      submitYrdUriResource(
        `yrd://github.com/beorn/hh@main?change=task%2F35016&head=${SHA}`,
        { branch: "task/other", submitter: "@dev/15" },
        deps,
      ),
    ).rejects.toThrow(/disagrees with URI change/u)

    await expect(
      submitYrdUriResource(
        `yrd://github.com/beorn/hh@main?change=task%2F35016&head=${SHA}`,
        { head: OTHER_SHA, submitter: "@dev/15" },
        deps,
      ),
    ).rejects.toThrow(/disagrees with URI head/u)
  })
})
