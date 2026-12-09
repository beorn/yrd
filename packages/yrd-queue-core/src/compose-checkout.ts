import { join, resolve } from "node:path"
import { readCommitPath, readCommitSubmodules, type CommitSubmodule } from "git-super/commit-graph"
import { mergeBases, runnerFor, seamProcess, type Git } from "./git.ts"
import { gitlinksAt, unmovedGitlinks } from "./reference.ts"
import type { QueueRunOptions } from "./run.ts"

type DirectoryPin = Readonly<{ directory: string; component: string; sha: string }>

export async function composeCheckout(
  git: Git,
  options: Pick<QueueRunOptions, "repo" | "environments" | "checks">,
  target: string,
  head: string,
  note: (reason: string) => void,
) {
  const directories = options.environments?.omitCheckoutDirectories ?? []
  if (directories.length === 0) return undefined

  const { repo } = options
  const targets: DirectoryPin[] = []
  const process = seamProcess(git, repo, { at: (cwd) => runnerFor(git).at(cwd) })
  const full = (directory: string, reason: string) => note(`compose: ${directory} materialized: ${reason}`)
  for (const directory of directories) {
    // Merge checks receive their own full prepared tree. A submit check that has not declared this omission
    // makes the compose conservative as well. The environment declaration covers the compose's derive.
    const reader = options.checks.find(
      (check) =>
        check.run !== "true" &&
        check.on?.includes("submit") &&
        (check.programRoot === true || !check.omitCheckoutDirectories?.includes(directory)),
    )
    if (reader !== undefined) {
      full(directory, `submit check ${reader.name} requires a full checkout`)
      continue
    }
    try {
      let targetPin: DirectoryPin | undefined
      const entry = await readCommitPath(process, repo, target, directory, (component, _checkout, sha) => {
        targetPin = { directory, component, sha }
      })
      if (entry?.type === "tree" && targetPin !== undefined) targets.push(targetPin)
      else full(directory, "no directory in a proven component")
    } catch (error) {
      full(directory, `could not read the target pin: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (targets.length === 0) return undefined

  const components = new Set(targets.map(({ component }) => component))
  let proof: Awaited<ReturnType<typeof unmovedGitlinks>>
  let candidate: Awaited<ReturnType<typeof gitlinksAt>>
  try {
    const [unmoved, authored] = await Promise.all([
      mergeBases(git, target, head).then((bases) => unmovedGitlinks(git, repo, target, head, bases, components)),
      gitlinksAt(git, head, [...components]),
    ])
    proof = unmoved
    candidate = authored
  } catch (error) {
    for (const { directory } of targets) {
      full(directory, `could not prove an unchanged pin: ${error instanceof Error ? error.message : String(error)}`)
    }
    // silent-fallback-allow: the queue journal names the full checkout and proof failure for every directory.
    return undefined
  }

  const omitted = targets.filter(({ directory, component, sha }) => {
    if (proof.excluded.some((row) => row.path === component && row.sha === sha)) return true
    const authoredPin = candidate.find((row) => row.path === component)?.sha
    const kept = proof.kept.find((row) => row.path === component)
    if (authoredPin !== undefined && authoredPin !== sha) {
      full(directory, `${component} pin changed from ${sha} to ${authoredPin}`)
    } else {
      full(directory, kept?.reason ?? `could not prove ${component} unchanged at ${sha}`)
    }
    return false
  })
  if (omitted.length === 0) return undefined

  const expanded = new Set<string>()
  const recorded = new Set<string>()
  return {
    directories: omitted.map(({ directory }) => directory),
    async afterMerge(worktree: string, commit: string): Promise<void> {
      // A refresh during GitSuper merge can advance a component after the local proof. Restore the full
      // component in that same checkout before any declared program reads it.
      let landed: readonly CommitSubmodule[] = []
      let unreadable: string | undefined
      try {
        landed = await readCommitSubmodules(
          seamProcess(git, worktree, { at: (cwd) => runnerFor(git).at(cwd) }),
          worktree,
          commit,
        )
      } catch (error) {
        unreadable = error instanceof Error ? error.message : String(error)
      }
      for (const { directory, component, sha } of omitted) {
        if (expanded.has(component)) continue
        const pin = landed.find((row) => row.path === component)?.target
        if (pin === sha) {
          if (!recorded.has(directory)) note(`compose: ${directory} omitted, pin unchanged ${sha}`)
          recorded.add(directory)
          continue
        }
        const checkout = join(worktree, component)
        const child = runnerFor(git).at(checkout)
        if (resolve((await child(["rev-parse", "--show-toplevel"])).trim()) !== resolve(checkout)) {
          throw new Error(`compose: cannot materialize ${directory}: ${checkout} is not its own checkout`)
        }
        await child(["sparse-checkout", "disable"])
        expanded.add(component)
        for (const entry of omitted.filter((entry) => entry.component === component)) {
          const reason =
            pin === undefined
              ? `effective pin unavailable${unreadable === undefined ? "" : `: ${unreadable}`}`
              : `effective pin changed to ${pin}`
          full(entry.directory, reason)
        }
      }
    },
  }
}
