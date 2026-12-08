/**
 * @failure  Two glyph tables drifted apart, a home path printed expanded
 *           where the operator asked for `~`, a run's random hex tail read
 *           as a commit beside real shas, and a long command pushed the run
 *           list off a narrow pane (the 2026-08-13 regression the bounded
 *           wrap replaced).
 * @level    l1 (pure functions)
 * @consumer the operator reading `yrd watch` and `yrd queue list`
 */

import { describe, expect, it } from "vitest"
import { runId, type Row } from "@yrd/queue-core"
import { listLayout } from "../src/watch-list.tsx"
import {
  boundedHangingLines,
  clock,
  diagnosticLines,
  friendlyPath,
  mediaDuration,
  runIdentifier,
  runShortName,
  stateGlyph,
  stateWord,
  withoutGitConflictsBlock,
  ageRunText,
  replacedLine,
} from "../src/watch-format.ts"
import { queueLs } from "../src/queue-ls.ts"
import { journalRun } from "../../../tests/support/journal-run.ts"

describe("the compose revert finding’s one line (28195)", () => {
  it("states counts by kind, the verdict and the event, and says when a row has no counts", () => {
    const counted = {
      branch: "task/x",
      head: "abc1234567",
      revertWarning: {
        event: "e".repeat(40),
        notice: {
          counts: { reverted: 1, swallowed: 0, gaps: 684, unjudged: 684, bounded: 0 },
          coverage: "incomplete" as const,
          gapsStored: 32,
          truncated: true,
        },
      },
    }
    const line = diagnosticLines(counted).join("\n")
    expect(line).toContain(
      "task/x@abc1234567: ⚠ reverted paths: 1 reverted, 0 swallowed, 684 gap(s) (684 unjudged, 0 bounded)",
    )
    expect(line).toContain("coverage incomplete")
    expect(line).toContain("diagnostic " + "e".repeat(40))

    // A row written before the counts were recorded: no number is invented from the gap prose, and
    // the stored total is named as the capped list it is.
    const older = {
      ...counted,
      revertWarning: {
        event: "f".repeat(40),
        notice: { coverage: "incomplete" as const, gapsStored: 32, truncated: true },
      },
    }
    const olderLine = diagnosticLines(older).join("\n")
    expect(olderLine).toContain("counts not recorded (the row predates count recording)")
    expect(olderLine).toContain("32+ gap(s) stored, truncated")
    expect(olderLine).not.toContain("684")

    // A reason this reader cannot read as a payload at all is never filled in with numbers.
    const unreadable = { ...counted, revertWarning: { event: "f".repeat(40) } }
    const unreadableLine = diagnosticLines(unreadable).join("\n")
    expect(unreadableLine).toContain("the stored reason carries no readable counts payload")
    expect(unreadableLine).toContain("diagnostic " + "f".repeat(40))
  })
})

describe("ref-write diagnostic lines", () => {
  it("names an absent decision only when the run journal was actually read", () => {
    const diagnostic = {
      kind: "change" as const,
      run: "q-one",
      at: "2026-09-06T04:00:00Z",
      reason: "change-ref-contended",
      text: "ref write failed",
      inspect: "git show the-ref",
    }
    const row = { branch: "task/one", head: "abcd", diagnostics: [diagnostic] }
    const journal = journalRun({
      id: "q-one",
      branch: row.branch,
      head: row.head,
      startedAt: new Date(diagnostic.at),
      at: new Date(diagnostic.at),
      checks: [],
      diagnostics: row.diagnostics,
    })
    expect(diagnosticLines(row).join("\n")).not.toContain("no run decision recorded")
    expect(diagnosticLines(row, journal).join("\n")).toContain("no run decision recorded")
    expect(diagnosticLines(row, { ...journal, decision: "merged" }).join("\n")).not.toContain(
      "no run decision recorded",
    )
  })

  /**
   * @failure Sparse or whitespace-only legacy warnings become raw JSON or hide
   *          missing evidence; recorded explanations and inspection fields disappear.
   * @level l0 (diagnosticLines called directly with records, no rendering or I/O)
   * @consumer the operator reading ref-write warnings in list, show and watch details
   */
  it("keeps full text and differing inspection fields, and names missing evidence", () => {
    // 24202: raw retention alone cannot prove that the human sees the recorded facts.
    const diagnostic = {
      kind: "change" as const,
      run: "q-one",
      at: "2026-09-06T04:00:00Z",
      reason: "change-ref-taken",
      ref: "refs/changes/task/one",
      text: "ref moved; " + "evidence ".repeat(200),
      next: "git show old-ref",
      inspect: "git show new-ref",
    }
    const row = { branch: "task/one", head: "abcd", diagnostics: [diagnostic] }
    const lines = diagnosticLines(row).join("\n")
    expect(lines).toContain("recorded guidance:")
    expect(lines).toContain(diagnostic.ref)
    expect(lines).toContain(diagnostic.text)
    expect(lines).toContain("next: git show old-ref")
    expect(lines).toContain("inspect: git show new-ref")
    const embedded = diagnosticLines({
      ...row,
      diagnostics: [{ ...diagnostic, text: "Inspect git show old-ref", inspect: undefined }],
    }).join("\n")
    expect(embedded.match(/git show old-ref/gu)).toHaveLength(1)
    // Older ref-write records stored the warning identity, but no explanation or command.
    for (const text of [undefined, " "]) {
      const legacy = {
        kind: "change" as const,
        run: "q-old",
        at: "2026-09-05T04:00:00Z",
        decision: "sent",
        reason: "change-ref-taken",
        remote: "origin",
        text,
      }
      const degraded = diagnosticLines({ ...row, diagnostics: [legacy] })
      expect(degraded).toHaveLength(2)
      expect(degraded[0]).toContain("task/one@abcd run q-old")
      expect(degraded[0]).toContain("ref-write warning (change-ref-taken)")
      expect(degraded[1]).toContain("The record has no explanation or inspection command (remote: origin)")
      expect(degraded[1]).not.toContain("yrd list --json")
      expect(degraded.join("\n")).not.toContain(JSON.stringify(legacy))
    }
    const withoutCommand = diagnosticLines({
      ...row,
      diagnostics: [{ ...diagnostic, next: undefined, inspect: undefined }],
    }).join("\n")
    expect(withoutCommand).toContain(diagnostic.text)
    expect(withoutCommand).toContain("The record has no inspection command.")
    expect(withoutCommand).not.toContain("no explanation")
  })
})

describe("the one glyph table", () => {
  // 25041: a queue is its events, so no row carries a legacy word (`submitted`) or a legacy state (`deferred` is
  // an event type; a deferred change stays `checking`, events.ts). Their rows went with the legacy reader.
  it("shows event statuses literally", () => {
    expect(stateWord({ state: "queued", format: "event" })).toBe("queued")
    expect(stateWord({ state: "verifying", format: "event" })).toBe("verifying")
    expect(stateWord({ state: "cancelled", format: "event" })).toBe("cancelled")
    expect(stateGlyph({ state: "verifying", format: "event" })).toBe("◉")
  })

  // 24735, @cto a04a006b: the marker is INSEPARABLE from the folded word, so a
  // row this reader could not fully read never reads like a clean row.
  it("wears the reader's skew inside the status word, so clean and skewed rows never read the same", () => {
    const clean = { state: "merged" as const }
    const skewed = { ...clean, unknownKinds: ["a-kind-from-a-newer-writer"] }
    expect(stateWord(clean)).toBe("merged")
    expect(stateWord(skewed)).toBe("merged · reader skew")
    expect(stateWord(clean)).not.toBe(stateWord(skewed))
  })

  it("overlays the working glyph on any state while a check runs, and keeps the state's glyph otherwise", () => {
    expect(stateGlyph({ state: "queued" })).toBe("○")
    expect(stateGlyph({ state: "failed" })).toBe("×")
    expect(
      stateGlyph({ live: { check: "typecheck", phase: "submit", run: "q-x", since: new Date() }, state: "queued" }),
    ).toBe("◉")
  })
})

describe("friendlyPath (items 30a, 33)", () => {
  it("prints a repository under $HOME with ~, the way a shell prompt would", () => {
    expect(friendlyPath("/home/op/repo", "/home/op")).toBe("~/repo")
    expect(friendlyPath("/home/op", "/home/op")).toBe("~")
  })

  it("leaves a path outside $HOME alone, so /hh stays /hh", () => {
    expect(friendlyPath("/hh", "/home/op")).toBe("/hh")
    expect(friendlyPath("/home/operator/x", "/home/op")).toBe("/home/operator/x")
  })
})

describe("runShortName (ADR-0028)", () => {
  it("uses the durable number after publication and the opaque id before publication", () => {
    const startedAt = new Date(2026, 8, 4, 17, 4, 6)
    const id = runId(startedAt)
    expect(runShortName("main", id, 7)).toBe("main#7")
    expect(runShortName("main", id)).toBe(`main [${id}]`)
  })

  it("does not print an unknown id as a run number", () => {
    expect(runShortName("main", "garage-7")).toBe("main [garage-7]")
  })
})

describe("clock", () => {
  it("prints local wall-clock time with and without seconds", () => {
    const at = new Date(2026, 8, 4, 9, 5, 7)
    expect(clock(at)).toBe("09:05")
    expect(clock(at, { seconds: true })).toBe("09:05:07")
  })
})

describe("boundedHangingLines (item 29)", () => {
  it("wraps whole words to the width and elides past the cap", () => {
    expect(boundedHangingLines("bun yrd queue run --interval 120", 12)).toEqual(["bun yrd", "queue run", "--interval…"])
    expect(boundedHangingLines("bun yrd queue run", 12)).toEqual(["bun yrd", "queue run"])
  })

  it("caps the height and elides, so the run list under it always survives", () => {
    const rows = boundedHangingLines("one two three four five six seven eight nine ten", 9, 2)
    expect(rows).toHaveLength(2)
    expect(rows[1]?.endsWith("…")).toBe(true)
  })

  it("hard-breaks a single word longer than the row", () => {
    expect(boundedHangingLines("abcdefghij", 4, 5)).toEqual(["abcd", "efgh", "ij"])
  })

  it("returns nothing for nothing", () => {
    expect(boundedHangingLines("   ", 10)).toEqual([])
  })
})

describe("mediaDuration (item 1's `34:23`)", () => {
  it("counts like a media player and steps up past six cells", () => {
    expect(mediaDuration(10_000)).toBe("0:10")
    expect(mediaDuration(34 * 60_000 + 23_000)).toBe("34:23")
    expect(mediaDuration(59 * 60_000 + 59_000)).toBe("59:59")
    // Seven cells no longer fit the column the retired pane sized for six, so an hour steps to `Hh MMm`.
    expect(mediaDuration(3_600_000 + 15 * 60_000)).toBe("1h15m")
    expect(mediaDuration(12 * 3_600_000 + 5 * 60_000)).toBe("12h05m")
    expect(mediaDuration(5 * 86_400_000 + 3 * 3_600_000)).toBe("5d03h")
    expect(mediaDuration(-5)).toBe("0:00")
  })
})

describe("the conflicts block git appends to a conflicted merge's message (25423)", () => {
  it("drops the block and the blank line before it, and leaves the text above unchanged", () => {
    const body = "Change-Id: I4fdda57e4395107dcc6187508411dc6aa0f39e11\n\n# Conflicts:\n#\tvendor/yrd\n"
    expect(withoutGitConflictsBlock(body)).toBe("Change-Id: I4fdda57e4395107dcc6187508411dc6aa0f39e11\n")
  })

  it("keeps an author's own `#` line: only the conflicts block is git's", () => {
    const body = "#123 keep me\n\nRefs: @i/10-yrd/25423"
    expect(withoutGitConflictsBlock(body)).toBe(body)
  })

  it("stops at the first line after the block that is not `#<TAB><path>`", () => {
    const body = "above\n\n# Conflicts:\n#\ta\n#\tb\nnot a path"
    expect(withoutGitConflictsBlock(body)).toBe("above\nnot a path")
  })
})

describe("the RUN time in the AGE / RUN cell (25421)", () => {
  const now = new Date("2026-09-23T20:00:00Z")
  const ended = (runMs: number): Row => ({
    at: new Date(now.getTime() - runMs),
    branch: "task/one",
    endedAt: now,
    head: "a".repeat(40),
    since: new Date(now.getTime() - 3_600_000),
    startedAt: new Date(now.getTime() - runMs),
    state: "merged",
  })

  it("uses the unified duration form for the run time (26243)", () => {
    expect(ageRunText(ended(182_000), now)).toBe("1h00m / 3:02")
    expect(ageRunText(ended(3_723_000), now)).toBe("1h00m / 1h02m")
  })

  it("keeps the column wide enough for mm:ss before any run time is on screen", () => {
    const waiting: Row = { branch: "task/two", head: "b".repeat(40), since: now, state: "queued" }
    const layout = listLayout([{ row: waiting }], 200, now, undefined, { digit: 1, label: "main" })
    expect(layout.ageRunWidth).toBeGreaterThanOrEqual("00:00 / 00:00".length)
  })
})

describe("done changes freeze their clocks (25630)", () => {
  const T0 = new Date("2026-09-24T12:00:00Z") // opened
  const T1 = new Date("2026-09-24T12:01:00Z") // started
  const T2 = new Date("2026-09-24T12:03:00Z") // ended
  const T3 = new Date("2026-09-24T13:03:00Z") // 1 hour later

  it("three clocks per change: opened, started and ended with done row clocks frozen", () => {
    const merged: Row = {
      branch: "task/done",
      head: "a".repeat(40),
      state: "merged",
      since: T0,
      startedAt: T1,
      endedAt: T2,
    }
    // At T2 (ended instant): age is T2 - T0 = 3m, run is T2 - T1 = 2m
    expect(ageRunText(merged, T2)).toBe("3:00 / 2:00")
    // At T3 (1 hour later): age and run are frozen at T2!
    expect(ageRunText(merged, T3)).toBe("3:00 / 2:00")
  })

  it("queued and running tick while done stays frozen", () => {
    const queued: Row = {
      branch: "task/q",
      head: "b".repeat(40),
      state: "queued",
      since: T0,
    }
    const running: Row = {
      branch: "task/r",
      head: "c".repeat(40),
      state: "queued",
      since: T0,
      startedAt: T1,
      live: { check: "test", phase: "submit", run: "r1", since: T1 },
    }
    const merged: Row = {
      branch: "task/m",
      head: "d".repeat(40),
      state: "merged",
      since: T0,
      startedAt: T1,
      endedAt: T2,
    }

    // At T2:
    expect(ageRunText(queued, T2)).toBe("3:00 / —")
    expect(ageRunText(running, T2)).toBe("3:00 / 2:00")
    expect(ageRunText(merged, T2)).toBe("3:00 / 2:00")

    // At T3 (1 hour later):
    expect(ageRunText(queued, T3)).toBe("1h03m / —")
    expect(ageRunText(running, T3)).toBe("1h03m / 1h02m")
    expect(ageRunText(merged, T3)).toBe("3:00 / 2:00")
  })
})

describe("runIdentifier and runShortName format (round 2)", () => {
  it("shows #seq for numbered runs", () => {
    expect(runIdentifier("q-20260903T115800000Z-0badf00d", 42)).toBe("#42")
    expect(runShortName("main", "q-20260903T115800000Z-0badf00d", 42)).toBe("main#42")
  })

  it("shows short hex tail for unnumbered runs in RUN column, never full id", () => {
    expect(runIdentifier("q-20260903T115800000Z-0badf00d")).toBe("0badf00d")
    expect(runShortName("main", "q-20260903T115800000Z-0badf00d")).toBe("main [q-20260903T115800000Z-0badf00d]")
  })

  it("returns dash for undefined id", () => {
    expect(runIdentifier(undefined)).toBe("—")
  })
})

describe("replacedLine (41358, @cto 9c98d98e)", () => {
  // @failure a change that kept a replaced head's place shows no trace of it in yrd ls, so nobody can tell why it
  // sits ahead of changes opened before its own head.
  it("names the replaced head and its kept place in yrd ls, or why the place was not kept", () => {
    const since = new Date("2026-12-08T14:00:00.000Z")
    const kept: Row = {
      branch: "task/keep",
      head: "b".repeat(40),
      state: "queued",
      format: "event",
      position: 1,
      since,
      replaces: { commit: "a".repeat(40), kept: true },
    }
    const line = "replaces aaaaaaaaaaaa (kept place since 2026-12-08T14:00:00.000Z)"
    expect(replacedLine(kept)).toBe(line)
    const listed = queueLs([{ row: kept }], { queueName: "main", now: since })
    expect(listed.groups.find((group) => group.status === "waiting")?.changes[0]?.detail).toBe(`1 in line, ${line}`)
    const ignored: Row = {
      ...kept,
      replaces: { commit: "a".repeat(40), kept: false, why: "not the queued head; queued as new" },
    }
    expect(replacedLine(ignored)).toBe("replaces aaaaaaaaaaaa: not the queued head; queued as new")
    expect(replacedLine({ ...kept, replaces: undefined })).toBeUndefined()
    expect(() => replacedLine({ ...kept, since: undefined })).toThrow(/kept the place of aaaaaaaaaaaa/u)
  })
})
