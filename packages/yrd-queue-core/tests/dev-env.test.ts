/**
 * `dev-env: nix` (queue-30s phase 0(c), @cto 13ab61c1): setup and every check run inside one cached Nix dev
 * environment. These cases run the real wrapped line under `sh` in a real git tree, with a stand-in `nix` on PATH
 * that records each evaluation, so what they prove is the cache key, the miss and hit, and the loud failure.
 *
 * @failure  a queue declaring dev-env: nix runs a check outside the flake's environment, reuses a stale env after
 *           flake.lock or a .nix file moved, or falls back to the bare PATH when evaluation fails
 * @level    l2
 * @consumer queue-30s phase 0(c) (@cto 13ab61c1): Hightea's setup and checks share one cached Nix env
 * @reach    fs-walk <fixture-only: mkdtempSync trees and cache directories this file creates and reads>
 * @testonly none
 */

import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { safeRemoveSync } from "removely"
import { afterAll, describe, expect, it } from "vitest"
import { parseConfig } from "../src/config.ts"
import { inNixDevEnv } from "../src/dev-env.ts"

const scratch: string[] = []
afterAll(() => {
  for (const dir of scratch) safeRemoveSync(dir, { within: realpathSync(tmpdir()), allowMissing: true })
})

/** A git tree with a flake, a cache home, and a stand-in `nix` that logs each evaluation and prints a tiny env. */
function fixture(nixBody?: string): {
  tree: string
  cache: string
  evaluations: () => number
  commit: (path: string, body: string) => void
  run: (line: string) => { status: number | null; stdout: string; stderr: string }
} {
  const root = mkdtempSync(join(tmpdir(), "yrd-dev-env-"))
  scratch.push(root)
  const tree = join(root, "tree")
  const bin = join(root, "bin")
  const cache = join(root, "cache")
  const calls = join(root, "nix-calls")
  mkdirSync(tree)
  mkdirSync(bin)
  writeFileSync(
    join(bin, "nix"),
    nixBody ??
      [
        "#!/bin/sh",
        `echo "$*" >> ${JSON.stringify(calls)}`,
        '[ "$1" = print-dev-env ] && [ "$2" = --profile ] || { echo "unexpected nix $*" >&2; exit 9; }',
        // As the real `--profile` does: a link to the built environment, the root a garbage collection keeps.
        `ln -sfn ${JSON.stringify(root)} "$3"`,
        // A bash-only line, as the real script has, so a run that skipped bash would fail here.
        "echo 'declare -x YRD_FAKE_ENV=\"from-$(cat flake.lock)\"'",
      ].join("\n"),
  )
  chmodSync(join(bin, "nix"), 0o755)
  const git = (...args: string[]) => execFileSync("git", ["-C", tree, ...args], { stdio: "pipe" })
  git("init", "--quiet", "--initial-branch=main")
  git("config", "user.email", "dev-env@yrd.test")
  git("config", "user.name", "dev-env-fixture")
  const commit = (path: string, body: string): void => {
    mkdirSync(join(tree, path, ".."), { recursive: true })
    writeFileSync(join(tree, path), body)
    git("add", path)
    git("commit", "--quiet", "-m", `change ${path}`)
  }
  commit("flake.nix", "{ outputs = _: { }; }\n")
  commit("flake.lock", "lock-1\n")
  return {
    tree,
    cache,
    commit,
    evaluations: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0),
    run: (line) => {
      const ran = spawnSync("sh", ["-c", inNixDevEnv(line)], {
        cwd: tree,
        encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: root, XDG_CACHE_HOME: cache },
      })
      return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr }
    },
  }
}

const entries = (cache: string): string[] =>
  existsSync(join(cache, "yrd", "dev-env"))
    ? readdirSync(join(cache, "yrd", "dev-env"))
        .filter((name) => name.endsWith(".sh"))
        .sort()
    : []

const profiles = (cache: string): string[] =>
  existsSync(join(cache, "yrd", "dev-env"))
    ? readdirSync(join(cache, "yrd", "dev-env")).filter((name) => name.endsWith(".profile"))
    : []

describe("dev-env: nix", () => {
  it("evaluates once per key, runs the line inside the env, and keys a changed flake.lock as a new env", () => {
    const f = fixture()
    const first = f.run('echo "$YRD_FAKE_ENV"')
    expect(first).toMatchObject({ status: 0, stdout: "from-lock-1\n" })
    expect(f.evaluations()).toBe(1)

    // A hit: same flake inputs, no evaluation, same env.
    expect(f.run('echo "$YRD_FAKE_ENV"')).toMatchObject({ status: 0, stdout: "from-lock-1\n" })
    expect(f.evaluations()).toBe(1)
    expect(entries(f.cache)).toHaveLength(1)

    f.commit("flake.lock", "lock-2\n")
    expect(f.run('echo "$YRD_FAKE_ENV"')).toMatchObject({ status: 0, stdout: "from-lock-2\n" })
    expect(f.evaluations()).toBe(2)
    expect(entries(f.cache)).toHaveLength(2)
  })

  it("roots each entry against garbage collection, and rebuilds an entry whose root is gone", () => {
    const f = fixture()
    expect(f.run('echo "$YRD_FAKE_ENV"')).toMatchObject({ status: 0, stdout: "from-lock-1\n" })
    const [profile] = profiles(f.cache)
    expect(profile).toBeDefined()
    expect(lstatSync(join(f.cache, "yrd", "dev-env", String(profile))).isSymbolicLink()).toBe(true)
    expect(f.evaluations()).toBe(1)

    // A collection that took the store path leaves the script but no live root: the same key must rebuild,
    // never run the line against a script whose tools are gone.
    unlinkSync(join(f.cache, "yrd", "dev-env", String(profile)))
    expect(f.run('echo "$YRD_FAKE_ENV"')).toMatchObject({ status: 0, stdout: "from-lock-1\n" })
    expect(f.evaluations()).toBe(2)
    expect(profiles(f.cache)).toEqual([profile])
  })

  it("evicts an entry unused for 7 days with its root, on the next miss", () => {
    const f = fixture()
    expect(f.run("true").status).toBe(0)
    const [old] = entries(f.cache)
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000)
    utimesSync(join(f.cache, "yrd", "dev-env", String(old)), eightDaysAgo, eightDaysAgo)
    f.commit("flake.lock", "lock-2\n")
    expect(f.run("true").status).toBe(0)
    expect(entries(f.cache)).toHaveLength(1)
    expect(entries(f.cache)).not.toContain(old)
    // Only the live entry's root remains: the evicted script took its profile link with it.
    expect(profiles(f.cache)).toEqual(entries(f.cache).map((name) => name.replace(/\.sh$/u, ".profile")))
  })

  it("keys a changed second .nix file as a new env", () => {
    const f = fixture()
    expect(f.run("true").status).toBe(0)
    f.commit("nix/tools.nix", "{ }\n")
    expect(f.run("true").status).toBe(0)
    expect(f.evaluations()).toBe(2)
    f.commit("nix/tools.nix", "{ extra = 1; }\n")
    expect(f.run("true").status).toBe(0)
    expect(f.evaluations()).toBe(3)
    expect(entries(f.cache)).toHaveLength(3)
  })

  it("refuses a failed evaluation with nix's own stderr, and leaves no entry behind", () => {
    const f = fixture(["#!/bin/sh", "echo \"error: flake.nix:3: undefined variable 'pkgz'\" >&2", "exit 1"].join("\n"))
    const ran = f.run("echo should-not-run")
    expect(ran.status).not.toBe(0)
    expect(ran.stdout).not.toContain("should-not-run")
    expect(ran.stderr).toContain("error: flake.nix:3: undefined variable 'pkgz'")
    expect(entries(f.cache)).toEqual([])
  })

  it("refuses a tree with no flake.nix by name", () => {
    const f = fixture()
    execFileSync("git", ["-C", f.tree, "rm", "--quiet", "flake.nix"])
    const ran = f.run("true")
    expect(ran.status).toBe(2)
    expect(ran.stderr).toContain("dev-env: nix is declared, but this tree tracks no flake.nix")
    expect(f.evaluations()).toBe(0)
  })

  it("passes a line with quotes through exactly", () => {
    const f = fixture()
    expect(f.run(`printf '%s|' "it's" 'a "line"'`)).toMatchObject({ status: 0, stdout: `it's|a "line"|` })
  })
})

describe("dev-env in .yrd.yml", () => {
  const SOURCE = { at: "main", blob: "0".repeat(40), target: { remote: "origin", branch: "main" } } as const
  const declaration = [
    "dev-env: nix",
    "setup: bun install --frozen-lockfile",
    "checks:",
    "  - typecheck:",
    "      run: bun run typecheck",
    "  - off:",
    '      run: "true"',
    "",
  ].join("\n")

  it("wraps setup and every check, and leaves a declared-off check bare", () => {
    const config = parseConfig(declaration, SOURCE)
    expect(config.devEnv).toBe("nix")
    expect(config.setup).toBe(inNixDevEnv("bun install --frozen-lockfile"))
    expect(config.checks.find((check) => check.name === "typecheck")?.run).toBe(inNixDevEnv("bun run typecheck"))
    expect(config.checks.find((check) => check.name === "off")?.run).toBe("true")
  })

  it("leaves every line as declared when dev-env is absent, and refuses any other value by name", () => {
    const plain = parseConfig(declaration.replace("dev-env: nix\n", ""), SOURCE)
    expect(plain.devEnv).toBeUndefined()
    expect(plain.setup).toBe("bun install --frozen-lockfile")
    expect(() => parseConfig(declaration.replace("dev-env: nix", "dev-env: docker"), SOURCE)).toThrow(
      '.yrd.yml dev-env: the one supported value is "nix"; received "docker"',
    )
  })
})
