import { readFileSync } from "node:fs"
import { runCheck } from "./check.ts"

const KEY_CHECK = "key-check"
const BOUND_MS = 60_000
const TAIL_LINES = 20
const TAIL_CHARS = 2_000

/** The target's `key-check:`, with the places its one run needs. */
export type KeyCheck = Readonly<{ run: string; logDir: string; tmpdir: string }>

/**
 * Look for keys in one submit, in the queue's own clone, before anything of it leaves this machine: a key that reached
 * the remote has to be replaced, even when the merge then refuses it. Only a clean exit 0 within the bound lets the
 * submit on, so a command that can't judge refuses it too, and so does one that was killed after its log said "pass".
 */
export async function refuseKeys(
  repo: string,
  change: Readonly<{ branch: string; base: string; head: string }>,
  keyCheck: KeyCheck,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const result = await runCheck({
    cwd: repo,
    env,
    logDir: keyCheck.logDir,
    queueRun: true,
    spec: { name: KEY_CHECK, run: keyCheck.run, timeoutMs: BOUND_MS },
    tmpdir: keyCheck.tmpdir,
    tree: { base: change.base, candidate: change.head },
  })
  const late = result.durationMs >= BOUND_MS
  if (result.result === "pass" && !late) return
  const why = result.why ?? (late ? "it ran past its minute" : `exit ${String(result.exit)}`)
  const verdict = result.result === "fail" ? "refused" : `could not judge (${why})`
  const said = readFileSync(result.log, "utf8").trimEnd().split("\n").slice(-TAIL_LINES).join("\n").slice(-TAIL_CHARS)
  throw new Error(
    `${KEY_CHECK} ${verdict} ${change.branch}@${change.head}; this submit pushed nothing (log ${result.log}):\n${said}`,
  )
}
