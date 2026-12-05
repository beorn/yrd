import { resolve } from "node:path"
import { isGitInvocation, type Process, type ProcessRequest } from "@yrd/process"
import { preflightQueueGitConfig, type GitAuthCure } from "./remote.ts"

type PreflightOptions = Readonly<{
  cwd: string
  env: NodeJS.ProcessEnv
  executable?: string
  reportGitAuthCure?: (event: GitAuthCure) => void
}>

/** One parser for native Git routing; a relative --git-dir follows the final -C directory. */
function gitTarget(argv: readonly string[], initialCwd: string) {
  let cwd = resolve(initialCwd)
  let gitDir: string | undefined
  let index = 1
  while (argv[index]?.startsWith("-")) {
    const argument = argv[index] as string
    const separated = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(argument)
    const value = separated ? argv[index + 1] : undefined
    if (separated && value === undefined)
      throw new Error(`yrd: Git ${argument} requires a value before config preflight`)
    if (argument === "-C" && value !== "") cwd = resolve(cwd, value as string)
    else if (argument.startsWith("-C") && argument.length > 2) cwd = resolve(cwd, argument.slice(2))
    else if (argument === "--git-dir") gitDir = value
    else if (argument.startsWith("--git-dir=")) gitDir = argument.slice("--git-dir=".length)
    else if (argument === "--bare") gitDir = "."
    index += separated ? 2 : 1
  }
  const command = argv[index]
  const subcommand = argv.slice(index + 1).find((argument) => !argument.startsWith("-"))
  return {
    repo: gitDir === undefined ? cwd : resolve(cwd, gitDir),
    remote:
      ["fetch", "push", "ls-remote", "clone"].includes(command ?? "") ||
      (command === "remote" && subcommand === "update"),
  }
}

/** Internal shared check for Process calls and Gitomic's typed remote operations. */
export async function preflightGitRequest(request: ProcessRequest, options: PreflightOptions): Promise<ProcessRequest> {
  if (!isGitInvocation(request.argv) && request.argv[0] !== options.executable) return request
  const source = request.env ?? options.env
  if (source.YRD_GITHUB_CREDENTIAL_HELPER === undefined) return request
  const cwd = request.cwd ?? options.cwd
  const env = { ...source, GIT_NO_LAZY_FETCH: "1" }
  const target = gitTarget(request.argv, cwd)
  if (target.remote) {
    await preflightQueueGitConfig(target.repo, env, options.reportGitAuthCure, "author", request.argv[0])
  }
  return { ...request, cwd, env }
}

/** Inspect repository config immediately before each remote operation, without curing it. */
export function preflightGitProcess<T extends Pick<Process, "run">>(inner: T, options: PreflightOptions): T {
  return {
    ...inner,
    async run(request) {
      return inner.run(await preflightGitRequest(request, options))
    },
  }
}
