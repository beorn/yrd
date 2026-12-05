import { join } from "node:path"
import { mkdirSync } from "node:fs"
import { afterEach, beforeEach, vi } from "vitest"
import { findGitProjectRoot } from "removely"
import * as queueLocation from "../../src/queue-location.ts"
import { testGitIn } from "../../../../tests/support/test-git-in.ts"

/**
 * This checkout's declared Yrd entry, the same `bin/yrd` a real installation
 * exposes. Tests spawn it directly: a host install path does not exist on every
 * machine and, where it does, runs a version other than the one under test.
 */
export const YRD_ENTRY = join(import.meta.dirname, "../../../../bin/yrd.ts")

/**
 * Existing CLI journeys run a service installed in their disposable repository.
 * Declare its state root before using the existing ownLocation seam; production
 * resolution, including refusal of conflicting caller configuration, stays real.
 * Authority/mismatch tests supply their own service and do not opt in here.
 */
export function useFixtureService(): void {
  let restore: (() => void) | undefined
  beforeEach(async () => {
    const original = await vi.importActual<typeof import("../../src/queue-location.ts")>("../../src/queue-location.ts")
    const spy = vi
      .spyOn(queueLocation, "resolveQueueLocation")
      .mockImplementation(async (cwd, value, env, context, report, ownLocation, reportAuth) => {
        if (ownLocation !== undefined || (context !== "submit" && context !== "runner")) {
          return original.resolveQueueLocation(cwd, value, env, context, report, ownLocation, reportAuth)
        }
        const repository = findGitProjectRoot(cwd)
        const service = repository === null ? join(cwd, "fixture-service") : original.outermostRepository(cwd)
        if (repository === null) {
          mkdirSync(service, { recursive: true })
          await testGitIn(service)(["init", "--quiet", "--initial-branch=main"])
        }
        const git = testGitIn(service)
        const declared = (await git(["config", "--local", "--default=", "--get", "yrd.workdir"])).trim()
        if (declared === "") {
          const host = await original.hostWorkdirHere(cwd, env, service)
          await git(["config", "--local", "yrd.workdir", host])
        }
        return original.resolveQueueLocation(cwd, value, env, context, report, service, reportAuth)
      })
    restore = () => spy.mockRestore()
  })
  afterEach(() => restore?.())
}
