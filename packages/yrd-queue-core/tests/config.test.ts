/**
 * @failure A declaration is accepted with ignored or misread fields, or a
 *          retired spelling loses the remedy that tells the operator where
 *          its meaning moved; queue URLs name the same queue differently.
 * @level l0 (pure declaration parsing and queue-name normalization)
 * @consumer Queue runners and operators authoring or identifying `.yrd.yml`.
 */

import { describe, expect, it, vi } from "vitest"
import { onceEachHistoricalKey, parseConfig, queueName } from "../src/config.ts"

const TARGET = { branch: "release/1.x", remote: "yrd" } as const
const SOURCE = { at: "captured-target-A", blob: "b".repeat(40), target: TARGET } as const

describe("the queue declaration grammar", () => {
  // CTO 85121c16: one committed argv supplies the host helper; the existing
  // grammar tests did not exercise this authentication declaration.
  it("reads a declared GitHub helper argv without interpreting it as shell", () => {
    const helper = ["/bin/bun", "--no-env-file", "/owned/app/run.ts", "github-queue-credential"]
    const config = parseConfig(`github-credential-helper: ${JSON.stringify(helper)}\n`, SOURCE)
    expect(config.githubCredentialHelper).toEqual(helper)
    expect(parseConfig("{}\n", SOURCE).githubCredentialHelper).toBeUndefined()
  })

  it.each(["[]", "null", "'!gh auth git-credential'", "['bun']", "['/bin/bun', 1]", "['/bin/bun', '']"])(
    "refuses malformed GitHub helper argv %s without echoing it",
    (value) => {
      expect(() => parseConfig(`github-credential-helper: ${value}\n`, SOURCE)).toThrow(
        ".yrd.yml github-credential-helper: must be a non-empty argv of single-line strings with an absolute executable; value withheld",
      )
    },
  )

  it("defaults a merge train to four places and accepts an explicit width of one or eight", () => {
    expect(parseConfig("{}\n", SOURCE).train).toBe(4)
    expect(parseConfig("train: 1\n", SOURCE).train).toBe(1)
    expect(parseConfig("train: 8\n", SOURCE).train).toBe(8)
  })

  it.each(["0", "-1", "1.5", "9007199254740992", '"4"', "true", "null"])(
    "refuses an invalid train width %s",
    (width) => {
      expect(() => parseConfig(`train: ${width}\n`, SOURCE)).toThrow(/\.yrd\.yml train: expected a positive integer/u)
    },
  )

  // hh #39506: the name the queue's own km events are written under, declared once and read by the round that runs it.
  it("reads the identity its own events carry, and leaves it absent when the declaration names none", () => {
    expect(parseConfig("event-actor: yrd\n", SOURCE).eventActor).toBe("yrd")
    expect(parseConfig("{}\n", SOURCE).eventActor).toBeUndefined()
  })

  it("reads verdict-paths beside publication-review-paths, and refuses a value that is no path list (hh 41357)", () => {
    const config = parseConfig("publication-review-paths: ['db/migrations/**']\nverdict-paths: ['**']\n", SOURCE)
    expect(config.publicationReviewPaths).toEqual(["db/migrations/**"])
    expect(config.verdictPaths).toEqual(["**"])
    expect(parseConfig("checks: []\n", SOURCE).verdictPaths).toBeUndefined()
    expect(() => parseConfig("verdict-paths: []\n", SOURCE)).toThrow(
      ".yrd.yml verdict-paths: expected a non-empty list of root-relative glob patterns",
    )
    expect(() => parseConfig("verdict-paths: ['/abs']\n", SOURCE)).toThrow(".yrd.yml verdict-paths:")
  })

  it("reads verdict-seat as one seat name and refuses anything else by name (@cto d22c6eab)", () => {
    expect(parseConfig('verdict-seat: "@cto/hightea"\n', SOURCE).verdictSeat).toBe("@cto/hightea")
    expect(parseConfig("checks: []\n", SOURCE).verdictSeat).toBeUndefined()
    for (const value of ['"cto"', '""', '["@cto/hightea"]', '"@cto hightea"', "7"]) {
      expect(() => parseConfig(`verdict-seat: ${value}\n`, SOURCE)).toThrow(
        '.yrd.yml verdict-seat: expected one seat name such as "@cto/hightea"',
      )
    }
  })

  it("reads pre-submit as the checks: entry names submit runs first", () => {
    expect(
      parseConfig(
        "pre-submit: [lint-ratchet]\nchecks:\n  - lint-ratchet:\n      run: bun tools/lint-ratchet.ts\n",
        SOURCE,
      ).preSubmit,
    ).toEqual(["lint-ratchet"])
    expect(parseConfig("checks:\n  - lint-ratchet:\n      run: 'true'\n", SOURCE).preSubmit).toBeUndefined()
  })
  it("refuses a pre-submit name no checks: entry answers, a repeat, a non-list and a declaration with no checks", () => {
    expect(() => parseConfig("pre-submit: [lint-ratchet]\nchecks:\n  - typecheck:\n      run: 'true'\n", SOURCE))
      .toThrow(/names no checks: entry; this declaration lists typecheck/u)
    expect(() => parseConfig("pre-submit: [lint, lint]\nchecks:\n  - lint:\n      run: 'true'\n", SOURCE)).toThrow(/named twice/u)
    expect(() => parseConfig("pre-submit: lint\nchecks:\n  - lint:\n      run: 'true'\n", SOURCE)).toThrow(/must be a list/u)
    expect(() => parseConfig("pre-submit: [lint]\n", SOURCE)).toThrow(/lists no checks/u)
  })
  // 29630 (@cto 5a66fb46 Q1, b59e0e09): issuesProvider left the parser but never refuses, because live paths read past
  // declarations that carry it; the declaration in force hears its cure through historicalKeys.
  it.each([
    ["strict", {}],
    ["addressing", { newerKeys: () => {} }],
  ])(
    "reads a %s declaration still carrying the retired issuesProvider key with it ignored and named",
    (_mode, options) => {
      const cures: string[] = []
      const config = parseConfig('issuesProvider: {read: [other, show, "<key>"], update: [other, 42]}\n', {
        ...SOURCE,
        ...options,
        historicalKeys: (heard) => cures.push(...heard),
      })
      expect(config).not.toHaveProperty("issuesProvider")
      expect(cures).toEqual([
        expect.stringMatching(
          /^issuesProvider: retired in #29630 and ignored; delete this key\. Yrd's post-merge closer/u,
        ),
      ])
      expect(parseConfig("issuesProvider: {update: [other]}\n", SOURCE)).not.toHaveProperty("issuesProvider")
    },
  )
  // @cto 19089cc0 addition 2: a past declaration is read in silence; the declaration in force says the cure once per
  // process however often it is read (the service re-reads it every round).
  it("reads a past declaration carrying issuesProvider in silence, and tells the in-force cure once across two reads", () => {
    const past = 'issuesProvider: {update: [km, rules, run, merge-close]}\nchecks:\n  - unit:\n      run: "true"\n'
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      expect(parseConfig(past, SOURCE).checks.map((check) => check.name)).toEqual(["unit"])
      expect(stderr).not.toHaveBeenCalled()
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      stderr.mockRestore()
      consoleError.mockRestore()
    }
    const lines: string[] = []
    const historicalKeys = onceEachHistoricalKey((cure) => lines.push(cure))
    parseConfig(past, { ...SOURCE, historicalKeys })
    parseConfig(past, { ...SOURCE, historicalKeys })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^issuesProvider: retired in #29630 and ignored; delete this key\./u)
  })

  // #43911 row 51 regression: Hightea main and open worktrees still declare fixes-main-markers; treating it as
  // HISTORICAL (matching issuesProvider per @cto 5a66fb46 / 19089cc0) keeps submits and queue reads working while
  // keeping the retired allowlist removed and emitting the cure once per process.
  it.each([
    [
      "fixes-main-markers",
      'fixes-main-markers: ["@chief", "@dev/fixer"]\n',
      "fixesMainMarkers",
      /^fixes-main-markers: retired in #43911 \(row 51\) and ignored \(transitional compat\); delete this key\./u,
    ],
    [
      "queue-root",
      "queue-root: tilde\n",
      "queueRoot",
      /^queue-root: retired in #47803 and ignored; delete this key\./u,
    ],
  ])("reads a declaration still carrying the retired %s key with it ignored and named", (_key, text, name, cure) => {
    for (const options of [{}, { newerKeys: () => {} }]) {
      const cures: string[] = []
      const config = parseConfig(text, { ...SOURCE, ...options, historicalKeys: (heard) => cures.push(...heard) })
      expect(config).not.toHaveProperty(name)
      expect(cures).toEqual([expect.stringMatching(cure)])
    }
  })

  it("reads derivable: and refuses a malformed one", () => {
    expect(parseConfig("derivable:\n  segments: [node_modules]\n", SOURCE).derivable).toEqual({ segments: ["node_modules"] })
    expect(parseConfig("{}\n", SOURCE).derivable).toBeUndefined()
    for (const value of ["{}", "{ paths: [/abs] }", "{ segments: [a/b] }"]) {
      expect(() => parseConfig(`derivable: ${value}\n`, SOURCE)).toThrow(/derivable/u)
    }
  })

  it("reads every supported field and supplies only the declared defaults", () => {
    const config = parseConfig(
      [
        "setup: bun install --frozen-lockfile",
        "derive: bun tools/derive.ts",
        "checks:",
        "  - verify:",
        "      run: bun run verify",
        "      on: [submit, merge]",
        "      timeoutMs: 1234",
        "      scripts: [tools/verify.ts, config/schema.json]",
        "      environmentPassthrough: [CI, VERIFY_TOKEN]",
        "      programRoot: true",
        "  - merge-only:",
        "      run: bun run integration",
        "notify:",
        "  - submitter:",
        "      on: [merged, failed, cancelled]",
        "      run: bun tools/notify.ts --to submitter",
        "  - supervisor:",
        "      on: stuck",
        "      run: bun tools/notify.ts --to supervisor",
        "  - observer:",
        "      on: observed",
        "      run: bun tools/observe.ts",
        "  - everyone:",
        "      run: bun tools/notify.ts --to everyone",
        "health:",
        "  stallAfter: 1h",
        "",
      ].join("\n"),
      SOURCE,
    )

    expect(config).toEqual({
      blob: SOURCE.blob,
      checks: [
        {
          environmentPassthrough: ["CI", "VERIFY_TOKEN"],
          name: "verify",
          on: ["submit", "merge"],
          programRoot: true,
          run: "bun run verify",
          scripts: ["tools/verify.ts", "config/schema.json"],
          timeoutMs: 1234,
        },
        {
          environmentPassthrough: undefined,
          name: "merge-only",
          on: undefined,
          run: "bun run integration",
          scripts: undefined,
          timeoutMs: undefined,
        },
      ],
      health: { declared: true, stallAfterMs: 60 * 60_000 },
      notify: [
        { name: "submitter", on: ["merged", "failed", "cancelled"], run: "bun tools/notify.ts --to submitter" },
        { name: "supervisor", on: ["stuck"], run: "bun tools/notify.ts --to supervisor" },
        { name: "observer", on: ["observed"], run: "bun tools/observe.ts" },
        {
          name: "everyone",
          on: ["merged", "failed", "stuck", "merged-direct", "cancelled"],
          run: "bun tools/notify.ts --to everyone",
        },
      ],
      setup: "bun install --frozen-lockfile",
      derive: "bun tools/derive.ts",
      target: TARGET,
      train: 4,
    })
    expect(parseConfig("{}\n", SOURCE)).toEqual({
      blob: SOURCE.blob,
      checks: [],
      health: { declared: false, stallAfterMs: 45 * 60_000 },
      notify: [],
      setup: undefined,
      target: TARGET,
      train: 4,
    })
  })

  it.each([
    // 25669 (@cto fa6f3457 rider 2): the stall threshold is validated like every other key, never defaulted over.
    ["a scalar health", "health: 45m\n", /yrd-health-invalid: \.yrd\.yml health: must be a mapping/u],
    ["an unknown health key", "health:\n  stall: 45m\n", /\.yrd\.yml health: unknown key stall \(known: stallAfter\)/u],
    [
      "a malformed stallAfter",
      "health:\n  stallAfter: soon\n",
      /yrd-health-stall-after-invalid: \.yrd\.yml health\.stallAfter: "soon" is not a duration/u,
    ],
    [
      "a numeric stallAfter",
      "health:\n  stallAfter: 45\n",
      /yrd-health-stall-after-invalid: \.yrd\.yml health\.stallAfter: 45 is not a duration/u,
    ],
    [
      "a stallAfter below the round budget",
      "health:\n  stallAfter: 5m\n",
      /yrd-health-stall-after-below-floor: \.yrd\.yml health\.stallAfter 5m is below the round budget of 10m/u,
    ],
  ] as const)("refuses %s", (_name, text, problem) => {
    expect(() => parseConfig(text, SOURCE)).toThrow(problem)
  })

  // 27187: a read that never RUNS the declaration (submit, list) hears the names of
  // top-level keys newer than its parser and reads the rest; a read that runs it
  // (the queue's round, check) still refuses, as do retired keys and nested fields.
  describe("a top-level key newer than this parser", () => {
    const text = "later: bun tools/later.ts\nsetup: bun install\n"
    it("refuses in a strict read, as the queue's round reads it", () => {
      expect(() => parseConfig(text, SOURCE)).toThrow(/\.yrd\.yml: unknown key later \(known:/u)
    })
    it("is named to the handler and left out of a tolerant read", () => {
      const heard: string[][] = []
      const config = parseConfig(text, { ...SOURCE, newerKeys: (keys) => heard.push([...keys]) })
      expect(heard).toEqual([["later"]])
      expect(config.setup).toBe("bun install")
      expect("later" in config).toBe(false)
    })
    it("leaves the handler silent when every key is known", () => {
      const heard: string[][] = []
      parseConfig("setup: bun install\n", { ...SOURCE, newerKeys: (keys) => heard.push([...keys]) })
      expect(heard).toEqual([])
    })
    it("names the former check field and skips it, where a strict read refuses", () => {
      const former = "checks:\n  - verify:\n      run: bun run verify\n      omitCheckoutDirectories: [old]\n"
      expect(() => parseConfig(former, SOURCE)).toThrow(/checks\[0\] verify: unknown key omitCheckoutDirectories/u)
      const heard: string[][] = []
      const config = parseConfig(former, { ...SOURCE, newerKeys: (keys) => heard.push([...keys]) })
      expect(heard).toEqual([["omitCheckoutDirectories"]])
      expect(config.checks[0]).not.toHaveProperty("omitCheckoutDirectories")
    })
    it.each([
      ["a retired key", "workdir: /var/tmp/yrd\n", /unknown key workdir .*git config yrd\.workdir/u],
      [
        "Gitomic's legacy landing: declaration",
        "landing: none\n",
        /unknown key landing .*protected-branch declaration.*checks:/u,
      ],
      [
        "an unknown field inside checks:",
        "checks:\n  - verify:\n      run: bun run verify\n      later: true\n",
        /checks\[0\] verify: unknown key later/u,
      ],
    ] as const)("still refuses %s in a tolerant read", (_name, declaration, problem) => {
      expect(() => parseConfig(declaration, { ...SOURCE, newerKeys: () => undefined })).toThrow(problem)
    })
  })

  // 28619: an ADDRESSING read — submit, env open/close, and the queue verbs (27187) — downgrades a
  // notify event this older parser does not know to a warning and keeps reading, skipping an
  // all-unknown entry; a read that RUNS the declaration still refuses it, because the queue is the
  // reader that must be able to fire every event it reads.
  describe("a notify event newer than this parser", () => {
    const mixed =
      "notify:\n  - submitter:\n      on: [merged, retired-root-quarantined]\n" +
      "      run: bun tools/notify.ts --to submitter\n"

    it("refuses in a strict read, as the queue's round reads it", () => {
      expect(() => parseConfig(mixed, SOURCE)).toThrow(
        /on: must be submit-refused or merged or failed or stuck or merged-direct/u,
      )
    })

    it("accepts env-retired as a known occasion an entry may name (29720)", () => {
      const config = parseConfig(
        "notify:\n  - submitter:\n      on: [merged, env-retired]\n      run: bun tools/notify.ts --to submitter\n",
        SOURCE,
      )
      expect(config.notify).toEqual([
        { name: "submitter", on: ["merged", "env-retired"], run: "bun tools/notify.ts --to submitter" },
      ])
    })

    it("warns once, naming the entry and the event, and keeps the events it knows", () => {
      const heard: Array<Readonly<{ entry: string; event: string }>[]> = []
      const config = parseConfig(mixed, {
        ...SOURCE,
        unknownNotifyEvents: (unknown) => heard.push(unknown.map((entry) => ({ ...entry }))),
      })
      expect(heard).toEqual([[{ entry: "submitter", event: "retired-root-quarantined" }]])
      expect(config.notify).toEqual([{ name: "submitter", on: ["merged"], run: "bun tools/notify.ts --to submitter" }])
    })

    it("skips an entry whose events are all unknown, warning about it and keeping the rest", () => {
      const heard: Array<Readonly<{ entry: string; event: string }>[]> = []
      const config = parseConfig(
        "notify:\n  - orphan:\n      on: [retired-root-quarantined]\n      run: bun tools/notify.ts\n" +
          "  - keeper:\n      on: [merged]\n      run: bun tools/notify.ts --to keeper\n",
        { ...SOURCE, unknownNotifyEvents: (unknown) => heard.push(unknown.map((entry) => ({ ...entry }))) },
      )
      expect(heard).toEqual([[{ entry: "orphan", event: "retired-root-quarantined" }]])
      expect(config.notify).toEqual([{ name: "keeper", on: ["merged"], run: "bun tools/notify.ts --to keeper" }])
    })

    it("keeps an explicitly empty on: list as declared, never skipping it as all-unknown", () => {
      const config = parseConfig("notify:\n  - quiet:\n      on: []\n      run: bun tools/notify.ts\n", {
        ...SOURCE,
        unknownNotifyEvents: () => undefined,
      })
      expect(config.notify).toEqual([{ name: "quiet", on: [], run: "bun tools/notify.ts" }])
    })

    it.each([
      ["a scalar number", "notify:\n  - everyone:\n      on: 12\n      run: bun x\n"],
      ["a list with a number", "notify:\n  - everyone:\n      on: [merged, 7]\n      run: bun x\n"],
      ["a mapping", "notify:\n  - everyone:\n      on: {merged: true}\n      run: bun x\n"],
    ] as const)("still refuses %s in a tolerant read", (_name, declaration) => {
      expect(() => parseConfig(declaration, { ...SOURCE, unknownNotifyEvents: () => undefined })).toThrow(
        /on: must be/u,
      )
    })
  })

  it.each([
    ["unknown top-level key", "setupp: bun install\n", /unknown key setupp .*known:/u],
    ["an event-actor with a second word", "event-actor: 'yrd queue'\n", /event-actor: must be one identity name/u],
    ["an empty event-actor", "event-actor: ''\n", /event-actor: must be one identity name/u],
    ["a number event-actor", "event-actor: 7\n", /event-actor: must be one identity name/u],
    ["empty setup", "setup: ''\n", /setup: must be a non-empty string/u],
    ["retired workdir", "workdir: /var/tmp/yrd\n", /unknown key workdir .*git config yrd\.workdir/u],
    ["retired scratch", "scratch: /var/tmp/yrd\n", /unknown key scratch .*git config yrd\.workdir/u],
    ["retired owner", "owner: '@cto'\n", /unknown key owner .*the queue addresses nobody.*notify:/u],
    [
      "retired target",
      "target: origin#develop\n",
      /unknown key target.*target: is not read; submit resolves the queue from --queue or the origin head/u,
    ],
    ["retired remote", "remote: origin#develop\n", /unknown key remote .*--queue <branch>/u],
    [
      "false program-root opt-in",
      "checks:\n  - verify:\n      run: bun run verify\n      programRoot: false\n",
      /programRoot: must be true when present/u,
    ],
    [
      "null program-root opt-in",
      "checks:\n  - verify:\n      run: bun run verify\n      programRoot: null\n",
      /programRoot: must be true when present/u,
    ],
    [
      "string program-root opt-in",
      "checks:\n  - verify:\n      run: bun run verify\n      programRoot: 'true'\n",
      /programRoot: must be true when present/u,
    ],
    [
      "numeric program-root opt-in",
      "checks:\n  - verify:\n      run: bun run verify\n      programRoot: 1\n",
      /programRoot: must be true when present/u,
    ],
    [
      "list program-root opt-in",
      "checks:\n  - verify:\n      run: bun run verify\n      programRoot: []\n",
      /programRoot: must be true when present/u,
    ],
    ["scalar notify", "notify: bun tools/notify.ts\n", /notify: must be a list of/u],
    [
      "unknown ending",
      "notify:\n  - everyone:\n      on: landed\n      run: bun x\n",
      /on: must be submit-refused or merged or failed or stuck or merged-direct/u,
    ],
    [
      "check-only notify key",
      "notify:\n  - everyone:\n      run: bun x\n      timeoutMs: 1000\n",
      /unknown key timeoutMs/u,
    ],
    ["retired batch", "batch: 1\nchecks:\n  - verify:\n      run: bun run test\n", /unknown key batch/u],
    [
      "unknown check phase",
      "checks:\n  - verify:\n      on: sometimes\n      run: bun run test\n",
      /on: must be submit or merge/u,
    ],
  ] as const)("refuses %s with its useful remedy", (_name, text, problem) => {
    expect(() => parseConfig(text, SOURCE)).toThrow(problem)
  })
})

describe("a queue's stable name", () => {
  it.each([
    ["main", "git@github.com:beorn/hh.git", "github.com/beorn/hh#main"],
    ["main", "https://github.com/beorn/hh.git", "github.com/beorn/hh#main"],
    ["main", "/srv/git/hh.git", "/srv/git/hh.git#main"],
    ["develop", "ssh://git@example.invalid:22/x/y/", "example.invalid:22/x/y#develop"],
  ])("normalizes %s at %s", (branch, remote, expected) => {
    expect(queueName({ branch, remote: "unused" }, remote)).toBe(expected)
  })

  it("writes a v2 key only for a # branch, including Unicode byte escapes (26201)", () => {
    expect(queueName({ branch: "release#é", remote: "origin" }, "https://github.com/beorn/hh.git")).toBe(
      "v2#github.com%2Fbeorn%2Fhh#release%23%C3%A9",
    )
  })
})
