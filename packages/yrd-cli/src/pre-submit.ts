import { createProcess, shellCommand } from "@yrd/process"
import type { CheckSpec, Git, PreSubmitVerdict } from "@yrd/queue-core"

/** One check's bound; a slower check is printed instead of run. */
const PER_CHECK_MS = 20_000
/** Every check together; past this the rest are printed, so no submit waits more than a minute. */
const TOTAL_MS = 60_000
/** How much of a refusing check's own output is carried, by line, so the cure is the check's words and not a paraphrase. */
const TAIL_LINES = 20

/** The last lines a refusing check printed, both streams, and how many were left out — the check's own words are the cure. */
function tailOf(stdout: string, stderr: string): string {
  const streams = [stdout.trimEnd(), stderr.trimEnd()].filter((text) => text !== "")
  const lines = streams.join("\n").split("\n")
  const cut =
    lines.length > TAIL_LINES
      ? [`(the last ${TAIL_LINES} of ${lines.length} lines; the command below shows them all)`]
      : []
  return [...cut, ...lines.slice(-TAIL_LINES)].join("\n")
}

/** The command a reader would retype, for the line that says a check was printed instead of run. */
const retype = (run: string): string => run.trim().replace(/\s+/gu, " ")

/** The target's declared checks, run on the submitted head in the author's own checkout; a verdict, never a guess. */
export async function runPreSubmit(
  git: Git,
  repo: string,
  checks: readonly CheckSpec[],
  names: readonly string[],
  payload: Readonly<{ branch: string; head: string }>,
  env: NodeJS.ProcessEnv = process.env,
  budget: Readonly<{ perCheckMs: number; totalMs: number }> = { perCheckMs: PER_CHECK_MS, totalMs: TOTAL_MS },
): Promise<PreSubmitVerdict> {
  const at = (await git(["rev-parse", "HEAD"])).trim()
  if (at !== payload.head) {
    return {
      kind: "cannot-judge",
      reason:
        `${repo} is at ${at.slice(0, 12)}, the submitted head is ${payload.head.slice(0, 12)}; ` +
        "a clean checkout of another commit would judge the wrong code",
    }
  }
  const changed = (await git(["status", "--porcelain"]))
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter((path) => path !== "")
  if (changed.length > 0) {
    const listed = changed.slice(0, 5).join(", ")
    const more = changed.length > 5 ? `, and ${changed.length - 5} more` : ""
    return {
      kind: "cannot-judge",
      reason: `${repo} has uncommitted changes (${listed}${more}); the checks would judge them, not ${payload.head.slice(0, 12)}`,
    }
  }
  const deadline = Date.now() + budget.totalMs
  const skipped: string[] = []
  await using process = createProcess({ cwd: repo, env })
  for (const name of names) {
    const spec = checks.find((check) => check.name === name)
    if (spec === undefined) {
      skipped.push(`${name}: no checks: entry by that name in the captured declaration`)
      continue
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      skipped.push(
        `${name}: not run — the ${budget.totalMs / 1000} s submit-time budget was spent; run it by hand: ${retype(spec.run)}`,
      )
      continue
    }
    const timeoutMs = Math.min(budget.perCheckMs, remaining)
    const result = await process.run({ argv: shellCommand(spec.run), cwd: repo, env, timeoutMs })
    if (result.timedOut) {
      skipped.push(`${name}: not judged — over ${timeoutMs} ms; run it by hand: ${retype(spec.run)}`)
      continue
    }
    if (result.exitCode === 0 && result.signal === null) continue
    if (result.exitCode === 1) {
      const said = tailOf(result.stdout, result.stderr)
      return {
        kind: "refuse",
        reason:
          `${name} exited 1 on ${payload.head.slice(0, 12)}${said === "" ? "" : `:\n${said}`}` +
          `\nrun it again: ${retype(spec.run)}`,
      }
    }
    // 127 is the shell's own "no such command"; the other spelling is a launcher that could not exec its first word.
    const missing = result.exitCode === 127 || /command not found|No such file or directory/iu.test(result.stderr)
    const tool = spec.run.trim().split(/\s+/u)[0] ?? spec.run.trim()
    skipped.push(
      `${name}: ${missing ? `its tool is missing (${tool})` : `not judged — exit ${result.exitCode}`}` +
        `${result.signal === null ? "" : `, signal ${result.signal}`}; run it by hand: ${retype(spec.run)}`,
    )
  }
  return skipped.length === 0 ? { kind: "pass" } : { kind: "cannot-judge", reason: skipped.join("; ") }
}
