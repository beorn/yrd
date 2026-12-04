/**
 * Fill one checkout's queue-owned status store the way the queue's own tick does.
 *
 * A read never fetches (@cto b9269c70): list/show/ls answer from `<workdir>/repo` and describe it by
 * its refresh record. Fixtures that used to rely on a read fetching on demand call this after their
 * last submit instead, so the read under test is the local one.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { archivedChangesPrefix, MIRROR_REFRESHED_AT, queueRefPrefix } from "@yrd/queue-core"
import { testGitIn } from "../../../../tests/support/test-git-in.ts"
import { resolveQueueLocation } from "../../src/queue-location.ts"

/** The heads namespace the status store keeps for drafts; mirrors the CLI's own constant. */
const MIRROR_HEADS = "refs/yrd-mirror/heads/"

export async function fillStatusStore(
  repo: string,
  queue = "main",
  remote = "origin",
  address?: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const location = await resolveQueueLocation(repo, address, environment, "reader")
  const store = join(location.workdir, "repo")
  const refspecs = [
    `+refs/heads/${queue}:refs/heads/${queue}`,
    `+${queueRefPrefix(queue)}/*:${queueRefPrefix(queue)}/*`,
    `+${archivedChangesPrefix(queue)}*:${archivedChangesPrefix(queue)}*`,
    `+refs/heads/*:${MIRROR_HEADS}*`,
  ]
  const gitIn = (cwd: string) => testGitIn(cwd, undefined, undefined, { env: environment })
  const url = (await gitIn(repo)(["config", "--get", `remote.${remote}.url`])).trim()
  if (url === "") throw new Error(`${repo} declares no remote.${remote}.url`)
  if (!existsSync(store)) {
    mkdirSync(dirname(store), { recursive: true })
    await gitIn(dirname(store))(["clone", "--quiet", "--no-checkout", "--origin", remote, url, store])
  }
  await gitIn(store)(["fetch", "--prune", "--quiet", "--update-head-ok", "--no-tags", url, ...refspecs])
  const at = new Date()
  writeFileSync(
    join(store, MIRROR_REFRESHED_AT),
    `${JSON.stringify({ at: at.toISOString(), asOf: at.toISOString(), remote, refspecs })}\n`,
  )
}
