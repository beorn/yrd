import { cleanGitEnvironment, gitFailure } from "@yrd/process"
import type { ReadConfigOptions } from "@yrd/queue-core"
import { accessSync, constants, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import pkg from "../package.json" with { type: "json" }
import type { YrdCliIO } from "./types.ts"

const GIT_TIMEOUT_MS = 5_000
const DISTRIBUTION_PACKAGE_NAME = "git-yrd"

export function yrdSourceRoot(start = import.meta.dirname): string | undefined {
  let directory = start
  for (;;) {
    try {
      const candidate = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { name?: unknown }
      if (candidate.name === DISTRIBUTION_PACKAGE_NAME) return directory
    } catch {
      // silent-fallback-allow: version diagnostics walk through directories
      // that normally have no package.json. Failure to find the owning package
      // returns `unknown`; it must never fall through to a parent Git repo.
    }
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

export function readDistributionVersion(sourceRoot = yrdSourceRoot()): string {
  if (sourceRoot !== undefined) {
    try {
      const candidate = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8")) as { version?: unknown }
      if (typeof candidate.version === "string") return candidate.version
    } catch {
      // silent-fallback-allow: malformed or unreadable distribution package.json
      // falls back to the embedded package version.
    }
  }
  return pkg.version
}

/** The git-yrd distribution version, read from the distribution package.json or embedded package fallback. */
export const YRD_VERSION = readDistributionVersion()

function sourceGit(args: readonly string[]): { status: number; stdout: string } {
  // `git yrd` may inherit GIT_DIR/GIT_WORK_TREE/GIT_PREFIX from its caller.
  // Those describe the operated-on repository, not the Yrd code that is
  // running. Scrub the whole Git environment and anchor both cwd and -C to the
  // loaded Yrd checkout so the reported identity cannot cross repositories.
  const root = yrdSourceRoot()
  if (root === undefined) return { status: 1, stdout: "" }
  try {
    accessSync(join(root, ".git"), constants.F_OK)
  } catch {
    // An installed package nested under a consumer repository must never
    // inherit the consumer's HEAD as Yrd's runtime identity.
    return { status: 1, stdout: "" }
  }
  const [verb, ...rest] = args
  if (verb !== "rev-parse" && verb !== "status") throw new Error(`yrd: unsupported source Git read '${verb ?? ""}'`)
  const spawned = Bun.spawnSync(["git", "-C", root, verb, ...rest], {
    // Let `git -C` report a missing/non-repository target as a normal Git exit.
    // Anchoring the OS spawn there turns that domain result into an unrelated
    // ENOENT before Git can run.
    cwd: process.cwd(),
    env: { ...cleanGitEnvironment(process.env), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", TZ: "UTC" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: GIT_TIMEOUT_MS,
  })
  const decode = (output: Uint8Array | undefined): string =>
    output === undefined ? "" : new TextDecoder().decode(output)
  const signal = spawned.signalCode == null ? null : String(spawned.signalCode)
  const timedOut = spawned.exitedDueToTimeout === true
  const failure = timedOut
    ? "source git read timed out"
    : signal === null
      ? undefined
      : `source git read ended on ${signal}`
  const result = {
    code: typeof spawned.exitCode === "number" ? spawned.exitCode : 1,
    stdout: decode(spawned.stdout),
    stderr: decode(spawned.stderr),
    signal,
    timedOut,
    ...(failure === undefined ? {} : { failure }),
  }
  if (failure !== undefined) {
    throw new Error(`yrd: git ${args.join(" ")} ${gitFailure(result, GIT_TIMEOUT_MS)}`)
  }
  return { status: result.code, stdout: result.stdout }
}

/** Runtime identity for every Yrd CLI projection, anchored to Yrd source. */
export function formatYrdRuntimeVersion(git: typeof sourceGit = sourceGit): string {
  const head = git(["rev-parse", "--short=10", "--verify", "HEAD"])
  const status = git(["status", "--porcelain=v1"])
  const sha = head.stdout.trim()
  if (head.status !== 0 || !/^[0-9a-f]{10}$/iu.test(sha) || status.status !== 0) {
    return `yrd ${YRD_VERSION}+unknown`
  }
  const dirty = status.stdout.trim() !== ""
  return `yrd ${YRD_VERSION}+${sha}${dirty ? "-dirty" : ""}`
}

/**
 * A command that needs only part of a declaration goes on without a top-level key or a notify event this Yrd does
 * not know, and says each such name: it is newer than this Yrd, or gone from it since (26121, 27796, 28619, 47630).
 * A round and `check` pass nothing here, so they refuse: running a declaration they cannot read in full is the
 * silent error.
 */
export function saysUnknownNames(at: string, command: string, io: Pick<YrdCliIO, "stderr">): ReadConfigOptions {
  const sayNames = (what: string, names: readonly string[]): void => {
    const one = names.length === 1
    io.stderr(
      `yrd: the declaration at ${at} has ${one ? `a ${what}` : `${what}s`} this environment's Yrd does not know: ` +
        `${names.join(", ")} (${formatYrdRuntimeVersion()}). ${command} goes on without ${one ? "it" : "them"}; ` +
        "the queue applies the names its own Yrd knows.\n",
    )
  }
  return {
    newerKeys: (keys) =>
      sayNames(
        "key",
        keys.map((key) => `${key}:`),
      ),
    unknownNotifyEvents: (unknown) =>
      sayNames(
        "notify event",
        unknown.map(({ entry, event }) => `${entry}: ${event}`),
      ),
  }
}

/**
 * A read that only ADDRESSES the queue — `submit` and the other queue-addressing
 * verbs — downgrades an unknown TOP-level declaration key to a warning (27187,
 * 27796). A newer value inside a key this Yrd DOES know still refuses, because it
 * cannot be skipped without changing what the command means. The SAME refusal fires for a declaration that is simply
 * malformed, so this names the MECHANISM, never a guessed cause: the reader's own
 * identity, the skew cure to try first, and how to tell skew from a bad
 * declaration (a current build refuses it too).
 */
export function formatDeclarationSkewCure(at: string, command: string): string {
  return (
    ` This environment's Yrd (${formatYrdRuntimeVersion()}) cannot read it. If ${at}'s declaration is newer than ` +
    `this Yrd, use a current build of Yrd for ${command}; if that build refuses it too, the declaration ` +
    `itself is malformed.`
  )
}
