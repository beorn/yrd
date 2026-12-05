import { preflightGitAuthentication } from "git-super/process"
import { gitTransportEnvironment, isGitInvocation, type Process, type ProcessRequest } from "@yrd/process"
import type { GitAuthCure } from "./remote.ts"

type PreflightOptions = Readonly<{
  cwd: string
  env: NodeJS.ProcessEnv
  executable?: string
  reportGitAuthCure?: (event: GitAuthCure) => void
}>

/** Internal shared check for Process calls and Gitomic's typed remote operations. */
export function preflightGitRequest(request: ProcessRequest, options: PreflightOptions): Promise<ProcessRequest> {
  return Promise.resolve().then(() => {
    if (!isGitInvocation(request.argv) && request.argv[0] !== options.executable) return request
    const source = request.env ?? options.env
    const cwd = request.cwd ?? options.cwd
    const policy = gitTransportEnvironment(source).GIT_SUPER_AUTH_POLICY
    if (policy === undefined) return request
    const env = preflightGitAuthentication(request.argv.slice(1), {
      cwd,
      env: { ...source, GIT_SUPER_AUTH_POLICY: policy },
      ...(request.argv[0] === undefined ? {} : { executable: request.argv[0] }),
      ...(options.reportGitAuthCure === undefined ? {} : { report: options.reportGitAuthCure }),
    })
    return { ...request, cwd, env }
  })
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
