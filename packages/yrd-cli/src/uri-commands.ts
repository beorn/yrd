/** `yrd uri view <yrd-uri>` (ADR-0036): `km view yrd://…` runs it. */

import { join } from "node:path"
import type { Command as CliCommand } from "@silvery/commander"
import {
  createEventStore,
  formatQueueAddress,
  lookupRunIndex,
  parseYrdUri,
  readRunLog,
  runIndexPath,
  runIndexRef,
  RUN_INDEX_CODES,
  type YrdRunUri,
} from "@yrd/queue-core"
import type { YrdCliIO } from "./types.ts"
import type { QueueLocation } from "./queue-location.ts"

export interface YrdUriCommandDeps {
  readonly io: YrdCliIO
  readonly env: NodeJS.ProcessEnv
  readonly cwd: () => string
  readonly resolveQueueLocation: (
    from: string,
    queue: string | undefined,
    env: NodeJS.ProcessEnv,
    role?: "reader" | "submit",
  ) => Promise<QueueLocation>
  readonly runQueueView: (
    filters: readonly string[],
    options: {
      readonly queue: string
      readonly watch: boolean
      readonly interval?: number
    },
  ) => Promise<void>
}

async function readRunPayload(location: QueueLocation, parsed: YrdRunUri): Promise<string> {
  const lookup = await lookupRunIndex(
    createEventStore(location.repo, "origin", location.selection),
    parsed.queue.queue,
    parsed.number,
  )
  if (lookup.kind === "unknown") {
    throw new Error(
      `${RUN_INDEX_CODES.unknown}: parsed ${parsed.canonical}; ${runIndexRef(parsed.queue.queue)}:${runIndexPath(parsed.number)} on ${parsed.queue.transport} has no entry; indexed range is ${lookup.knownThrough === 0 ? "empty" : `1..${lookup.knownThrough} (may have gaps)`}`,
    )
  }
  const journal = join(location.workdir, "logs", `${lookup.record.id}.jsonl`)
  let detail:
    | Readonly<{ status: "available"; records: ReturnType<typeof readRunLog> }>
    | Readonly<{ status: "unavailable"; reason: string }>
  try {
    const records = readRunLog(join(location.workdir, "logs"), lookup.record.id)
    detail = { status: "available", records }
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error
    detail = {
      status: "unavailable",
      reason: `${journal} and ${journal}.gz are absent on this host; the index record remains authoritative`,
    }
  }
  return JSON.stringify({
    uri: parsed.canonical,
    queue: formatQueueAddress(parsed.queue),
    number: lookup.number,
    record: lookup.record,
    detail,
  })
}

export function registerUriCommands(program: CliCommand, deps: YrdUriCommandDeps): void {
  const uri = program.command("uri").description("view a yrd:// address")
  uri.helpCommand(false)

  uri
    .command("view <yrd-uri>")
    .description("print a yrd:// queue or change and refresh it; print a run once")
    .option("--no-interactive", "print it once and exit")
    .option("--interval <seconds>", "refresh interval in seconds")
    .action(async (rawUri: string, options: { interactive?: boolean; interval?: string }) => {
      const parsed = parseYrdUri(rawUri)
      const queueAddr = formatQueueAddress(parsed.queue)
      if (parsed.kind === "run") {
        const location = await deps.resolveQueueLocation(deps.cwd(), queueAddr, deps.env, "reader")
        deps.io.stdout(`${await readRunPayload(location, parsed)}\n`)
        return
      }
      const filters = parsed.kind === "change" ? [parsed.branch] : []
      const interval = options.interval !== undefined ? Number.parseInt(options.interval, 10) : undefined
      await deps.runQueueView(filters, {
        queue: queueAddr,
        watch: options.interactive !== false,
        ...(interval !== undefined && Number.isFinite(interval) && interval > 0 ? { interval } : {}),
      })
    })
}
