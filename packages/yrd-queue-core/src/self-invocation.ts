/**
 * How this process was started, rebuilt as argv that re-enters it (#41244).
 *
 * A runtime script keeps its program name — `bun tools/yrd-runtime.mjs yrd …` reads `process.argv[2]` as its mode,
 * so a detached child that dropped the `yrd` word would start the launcher as if "queue" were the mode. A binary is
 * one argv, and an entry script is `[executable, script]`.
 */
import { basename } from "node:path"
import { isAbsolute } from "node:path"

export function selfInvocation(named?: readonly string[]): string[] {
  if (named !== undefined) return [...named]
  const [executable, script] = process.argv
  if (executable === undefined) throw new Error("this process has no executable to re-enter")
  if (script === undefined || script === executable || !isAbsolute(script)) return [executable]
  const entry = basename(script)
  if (entry === "yrd-runtime.mjs") return [executable, script, "yrd"]
  if (entry === "yrd" || entry === "git-yrd" || /\.[cm]?[jt]s$/u.test(entry)) return [executable, script]
  return [executable]
}
