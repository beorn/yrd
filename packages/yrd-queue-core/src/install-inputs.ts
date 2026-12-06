/**
 * Whether a candidate changes anything the target's one-line `setup:` reads —
 * the lockfile, every `package.json`, and the gitlinks — read by NAME from one
 * two-tree diff, never by hashing blobs and never by checking a tree out
 * (#28503, ruling 2026-10-10). yrd cannot read a target's `setup:`, so the list
 * is a deliberate superset: a change that touches none of it leaves provisioning
 * exactly as the target's own install proved it, which is what lets a phase with
 * no check of its own materialize nothing.
 */

import { treeDiffRows, type Git } from "./git.ts"

/**
 * The lockfiles a package manager writes. `bun.lock` is the one hh uses; the
 * rest are here so a target on another manager is never skipped by mistake,
 * since a name yrd does not know is a name it cannot judge.
 */
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
])

/**
 * Every file name `setup:` may read: the lockfiles and the manifests, and the Nix flake files a setup that runs in a
 * dev environment reads through it (`nix develop --command …` or `dev-env: nix`). A flake change can change the
 * tools an install runs with, so it is an install input too (queue-30s phase 0(c), @cto 13ab61c1).
 */
const INSTALL_INPUT_NAMES: ReadonlySet<string> = new Set([
  ...LOCKFILE_NAMES,
  "package.json",
  "flake.lock",
  // The installer's own settings: registry, scopes, hoisting, lifecycle scripts.
  "bunfig.toml",
  ".npmrc",
])

/**
 * The endings an install input may have by kind rather than by name. A lockfile records a patched dependency's PATH,
 * not the patch's content, so a change to the patch alone moves no other input (@dev/5 c15423a2).
 */
const INSTALL_INPUT_ENDINGS: readonly string[] = [".nix", ".patch"]

/** Whether one repository path is an install input: a lockfile, a manifest, installer settings, a flake or a patch. */
function isInstallInput(path: string): boolean {
  const name = nameOf(path)
  return INSTALL_INPUT_NAMES.has(name) || INSTALL_INPUT_ENDINGS.some((ending) => name.endsWith(ending))
}

/** The last segment of one slash-separated repository path. */
function nameOf(path: string): string {
  const cut = path.lastIndexOf("/")
  return cut === -1 ? path : path.slice(cut + 1)
}

/**
 * The paths in `from..to` that a `setup:` may read, in git's order: a gitlink moving on either side, or a path named like a lockfile or a manifest.
 * Empty when the candidate changed none of them.
 */
export async function installInputPaths(git: Git, from: string, to: string): Promise<readonly string[]> {
  return (await treeDiffRows(git, from, to))
    .filter((row) => row.oldMode === "160000" || row.newMode === "160000" || isInstallInput(row.path))
    .map((row) => row.path)
}

/** Whether a candidate's install inputs differ from its target's (#28503 slice 1). */
export async function installInputsChanged(git: Git, target: string, candidate: string): Promise<boolean> {
  return (await installInputPaths(git, target, candidate)).length > 0
}
