import { join } from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"
import { QUEUE_HEALTH_DOCUMENT } from "@yrd/queue-core"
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
/** Leave the health document a service round writes, so the queue directory reads as served. */
export function markQueueServed(workdir: string): void {
  mkdirSync(workdir, { recursive: true })
  writeFileSync(join(workdir, QUEUE_HEALTH_DOCUMENT), "{}\n")
}

export function useFixtureService(options: Readonly<{ served?: boolean }> = {}): void {
  let restore: (() => void) | undefined
  beforeEach(async () => {
    const original = await vi.importActual<typeof import("../../src/queue-location.ts")>("../../src/queue-location.ts")
    const spy = vi
      .spyOn(queueLocation, "resolveQueueLocation")
      .mockImplementation(async (cwd, value, env, context, report, ownLocation, reportAuth) => {
        if (ownLocation !== undefined || (context !== "submit" && context !== "runner")) {
          const named = await original.resolveQueueLocation(cwd, value, env, context, report, ownLocation, reportAuth)
          if (context === "submit" && options.served !== false) markQueueServed(named.workdir)
          return named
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
        const location = await original.resolveQueueLocation(cwd, value, env, context, report, service, reportAuth)
        // The fixture's service has run: submit refuses a queue directory with no health document (41167).
        if (context === "submit" && options.served !== false) markQueueServed(location.workdir)
        return location
      })
    restore = () => spy.mockRestore()
  })
  afterEach(() => restore?.())
}
