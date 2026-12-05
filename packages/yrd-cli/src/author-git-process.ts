import { isGitInvocation, type Process } from "@yrd/process"
import { preflightQueueGitConfig, type GitAuthCure } from "@yrd/queue-core"

/** Inspect author-owned config immediately before each remote operation, without curing it. */
export function authorGitProcess(
  inner: Process,
  options: Readonly<{
    cwd: string
    env: NodeJS.ProcessEnv
    reportGitAuthCure?: (event: GitAuthCure) => void
  }>,
): Process {
  return {
    ...inner,
    async run(request) {
      if (!isGitInvocation(request.argv)) return inner.run(request)
      const cwd = request.cwd ?? options.cwd
      const env = { ...(request.env ?? options.env), GIT_NO_LAZY_FETCH: "1" }
      let commandIndex = 1
      while (request.argv[commandIndex]?.startsWith("-")) {
        const argument = request.argv[commandIndex]
        commandIndex += ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(argument ?? "")
          ? 2
          : 1
      }
      if (["fetch", "push", "ls-remote", "clone"].includes(request.argv[commandIndex] ?? "")) {
        await preflightQueueGitConfig(cwd, env, options.reportGitAuthCure, "author")
      }
      return inner.run({ ...request, cwd, env })
    },
  }
}
