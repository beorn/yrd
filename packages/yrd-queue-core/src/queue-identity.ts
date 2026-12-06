/**
 * THE QUEUE COMMITS AS ITS DECLARED ACTOR (hh #40878, @cto GO 5e313b8c, @chief e75df07f).
 *
 * The credential policy hands every queue git child a rebuilt environment: inherited GIT_* keys are dropped and
 * global and system config are cut, so neither a supervisor's GIT_AUTHOR_* nor a host's ~/.gitconfig reaches a
 * commit. Every queue commit — the derive carrier, the merge, a composition — therefore takes its identity from
 * the queue-owned store's local config, which every queue worktree shares. This is the one place that config is
 * written, from the one declaration: `.yrd.yml` `event-actor`, with `<event-actor>@<host>` as the address. It runs
 * on every round, so a hand-set value never survives a round; a declaration without `event-actor` refuses by name.
 */
import type { Git } from "./git.ts"

export type QueueIdentity = Readonly<{ name: string; email: string }>

/** The identity a declaration names: the event actor, addressed at this host. Refuses when it names none. */
export function declaredQueueIdentity(eventActor: string | undefined, host: string): QueueIdentity {
  if (eventActor === undefined || eventActor.trim() === "") {
    throw new Error(
      "queue identity: .yrd.yml declares no event-actor, so queue commits have no declared author; " +
        "declare `event-actor: <name>` in the target's committed .yrd.yml",
    )
  }
  if (host.trim() === "") throw new Error("queue identity: this host has no hostname to address the event actor at")
  return { name: eventActor, email: `${eventActor}@${host}` }
}

// `config --local --list` exits 0 whatever is set, so an unset key reads as absent and any failure throws to the
// round. A value may itself contain "=", so each line splits at its first one.
const localValues = async (git: Git): Promise<ReadonlyMap<string, string>> =>
  new Map(
    (await git(["config", "--local", "--list"]))
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const),
  )

/**
 * Write the declared identity into the store's local config where it differs, and say what changed.
 * `git` runs in the queue-owned store.
 */
export async function applyQueueIdentity(
  git: Git,
  identity: QueueIdentity,
): Promise<Readonly<{ identity: QueueIdentity; corrected: readonly ("user.name" | "user.email")[] }>> {
  const corrected: ("user.name" | "user.email")[] = []
  const current = await localValues(git)
  for (const [key, value] of [
    ["user.name", identity.name],
    ["user.email", identity.email],
  ] as const) {
    if (current.get(key) === value) continue
    await git(["config", "--local", key, value])
    corrected.push(key)
  }
  return { identity, corrected }
}
