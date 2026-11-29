/**
 * ADR-0036 `yrd://` URI resource verbs (`yrd uri resolve|read|list|watch|submit|view`).
 *
 * Parses every URI through `@yrd/queue-core`'s single `parseYrdUri` parser (no second
 * parser) and reuses Yrd's own queue/run readers, live watch pane, and `yrd submit` checks.
 */

import { createHash } from "node:crypto"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { Command as CliCommand } from "@silvery/commander"
import {
  createEventStore,
  formatQueueAddress,
  formatYrdUri,
  lookupRunIndex,
  parseYrdUri,
  readRunLog,
  runIndexPath,
  runIndexRef,
  RUN_INDEX_CODES,
  type YrdRunUri,
} from "@yrd/queue-core"
import type { YrdCliExitCode, YrdCliIO } from "./types.ts"
import type { QueueLocation } from "./queue-location.ts"

export interface YrdUriResourceMetadata {
  readonly uri: string
  readonly type: "file" | "directory"
  readonly size?: number
  readonly mtime?: string
  readonly etag: string
}

export interface YrdUriResourceRead {
  readonly uri: string
  readonly data: string
  readonly encoding: "utf-8"
  readonly contentType: "application/json"
  readonly etag: string
}

export interface YrdUriResourceEntry {
  readonly name: string
  readonly type: "file" | "directory"
}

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
  readonly captureListJson: (location: QueueLocation) => Promise<string>
  readonly captureShowJson: (location: QueueLocation, branch: string) => Promise<string>
  readonly runQueueSubmit: (
    branch: string | undefined,
    options: {
      readonly queue: string
      readonly submitter?: string
      readonly issue?: string
      readonly dryRun?: boolean
      readonly json?: boolean
    },
  ) => Promise<void>
  readonly runQueueView: (
    filters: readonly string[],
    options: {
      readonly queue: string
      readonly watch: boolean
      readonly interval?: number
    },
  ) => Promise<void>
  readonly setExit: (code: YrdCliExitCode) => void
}

function sha256Etag(data: string): string {
  return `sha256:${createHash("sha256").update(data, "utf8").digest("hex")}`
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

export async function readYrdUriResource(
  rawUri: string,
  deps: Pick<YrdUriCommandDeps, "cwd" | "env" | "resolveQueueLocation" | "captureListJson" | "captureShowJson">,
): Promise<YrdUriResourceRead> {
  const parsed = parseYrdUri(rawUri)
  const queueAddr = formatQueueAddress(parsed.queue)
  const location = await deps.resolveQueueLocation(deps.cwd(), queueAddr, deps.env, "reader")

  let data: string
  if (parsed.kind === "queue") {
    data = await deps.captureListJson(location)
  } else if (parsed.kind === "run") {
    data = await readRunPayload(location, parsed)
  } else {
    const raw = await deps.captureShowJson(location, parsed.branch)
    if (parsed.head !== null && !raw.includes(parsed.head)) {
      throw new Error(
        `yrd uri read: change ${parsed.branch} on ${queueAddr} has no recorded head matching ${parsed.head}`,
      )
    }
    data = raw
  }

  return {
    uri: parsed.canonical,
    data,
    encoding: "utf-8",
    contentType: "application/json",
    etag: sha256Etag(data),
  }
}

export async function resolveYrdUriResource(
  rawUri: string,
  deps: Pick<YrdUriCommandDeps, "cwd" | "env" | "resolveQueueLocation" | "captureListJson" | "captureShowJson">,
): Promise<YrdUriResourceMetadata> {
  const parsed = parseYrdUri(rawUri)
  const read = await readYrdUriResource(rawUri, deps)
  return {
    uri: parsed.canonical,
    type: parsed.kind === "queue" ? "directory" : "file",
    size: Buffer.byteLength(read.data, "utf8"),
    mtime: new Date().toISOString(),
    etag: read.etag,
  }
}

export async function listYrdUriResource(
  rawUri: string,
  deps: Pick<YrdUriCommandDeps, "cwd" | "env" | "resolveQueueLocation" | "captureListJson" | "captureShowJson">,
): Promise<YrdUriResourceEntry[]> {
  const parsed = parseYrdUri(rawUri)
  if (parsed.kind !== "queue") {
    throw new Error(`yrd uri list: ${parsed.canonical} is a ${parsed.kind}, not a queue directory`)
  }
  const read = await readYrdUriResource(rawUri, deps)
  const payload = JSON.parse(read.data) as {
    rows?: Array<{ branch?: string; run?: string | number | null }>
    changes?: Array<{ branch?: string; run?: string | number | null }>
  }
  const rows = payload.rows ?? payload.changes ?? []
  const seen = new Set<string>()
  const entries: YrdUriResourceEntry[] = []
  for (const row of rows) {
    if (typeof row.branch === "string" && row.branch.length > 0) {
      const changeUri = formatYrdUri({
        kind: "change",
        canonical: "",
        queue: parsed.queue,
        branch: row.branch,
        head: null,
      })
      const name = changeUri.slice(parsed.canonical.length)
      if (!seen.has(name)) {
        seen.add(name)
        entries.push({ name, type: "file" })
      }
    }
    if (typeof row.run === "number" && Number.isInteger(row.run) && row.run > 0) {
      const name = `?run=${row.run}`
      if (!seen.has(name)) {
        seen.add(name)
        entries.push({ name, type: "file" })
      }
    }
  }
  return entries
}

export async function submitYrdUriResource(
  rawUri: string,
  options: {
    readonly branch?: string
    readonly submitter?: string
    readonly head?: string
    readonly issue?: string
    readonly dryRun?: boolean
    readonly json?: boolean
  },
  deps: Pick<YrdUriCommandDeps, "runQueueSubmit">,
): Promise<void> {
  const parsed = parseYrdUri(rawUri)
  if (parsed.kind === "run") {
    throw new Error(`yrd uri submit: cannot submit to an immutable run URI ${parsed.canonical}`)
  }
  let branch = options.branch
  if (parsed.kind === "change") {
    if (branch !== undefined && branch !== parsed.branch) {
      throw new Error(
        `yrd uri submit: --branch ${branch} disagrees with URI change ${parsed.branch} in ${parsed.canonical}`,
      )
    }
    branch = parsed.branch
    if (parsed.head !== null && options.head !== undefined && options.head !== parsed.head) {
      throw new Error(
        `yrd uri submit: --head ${options.head} disagrees with URI head ${parsed.head} in ${parsed.canonical}`,
      )
    }
  }
  await deps.runQueueSubmit(branch, {
    queue: formatQueueAddress(parsed.queue),
    ...(options.submitter !== undefined ? { submitter: options.submitter } : {}),
    ...(options.issue !== undefined ? { issue: options.issue } : {}),
    ...(options.dryRun === true ? { dryRun: true } : {}),
    ...(options.json === true ? { json: true } : {}),
  })
}

export function registerUriCommands(program: CliCommand, deps: YrdUriCommandDeps): void {
  const uri = program
    .command("uri")
    .description("ADR-0036 yrd:// resource verbs (resolve, read, list, watch, submit, view)")
  uri.helpCommand(false)

  uri
    .command("resolve <yrd-uri>")
    .description("resolve a yrd:// URI into canonical metadata and etag")
    .option("--json", "emit stable JSON")
    .action(async (rawUri: string) => {
      const meta = await resolveYrdUriResource(rawUri, deps)
      deps.io.stdout(`${JSON.stringify(meta)}\n`)
    })

  uri
    .command("read <yrd-uri>")
    .description("read a yrd:// queue, run, or change as JSON with etag")
    .option("--json", "emit stable JSON")
    .action(async (rawUri: string) => {
      const result = await readYrdUriResource(rawUri, deps)
      deps.io.stdout(`${JSON.stringify(result)}\n`)
    })

  uri
    .command("list <yrd-uri>")
    .description("list changes and runs under a yrd:// queue URI")
    .option("--json", "emit stable JSON")
    .action(async (rawUri: string) => {
      const entries = await listYrdUriResource(rawUri, deps)
      deps.io.stdout(`${JSON.stringify(entries)}\n`)
    })

  uri
    .command("watch <yrd-uri>")
    .description("watch a yrd:// queue or run and emit NDJSON change batches when its etag moves")
    .option("--interval <ms>", "poll interval in milliseconds (default 2000, min 250)")
    .option("--once", "emit initial snapshot change and exit (for tests)")
    .action(async (rawUri: string, options: { interval?: string; once?: boolean }) => {
      const parsed = parseYrdUri(rawUri)
      const intervalMs = Math.max(250, Number.parseInt(options.interval ?? "2000", 10) || 2000)
      const ac = new AbortController()
      const onStop = () => ac.abort()
      process.once("SIGINT", onStop)
      process.once("SIGTERM", onStop)
      try {
        let lastEtag: string | null = null
        while (!ac.signal.aborted) {
          const read = await readYrdUriResource(parsed.canonical, deps)
          if (read.etag !== lastEtag) {
            lastEtag = read.etag
            deps.io.stdout(
              `${JSON.stringify({
                changes: [{ uri: parsed.canonical, type: "updated" }],
                etag: read.etag,
                ts: new Date().toISOString(),
              })}\n`,
            )
          }
          if (options.once === true) break
          await delay(intervalMs, undefined, { signal: ac.signal }).catch(() => undefined)
        }
      } finally {
        process.off("SIGINT", onStop)
        process.off("SIGTERM", onStop)
      }
    })

  uri
    .command("submit <yrd-uri>")
    .description("submit a branch to the queue named by a yrd:// URI under yrd submit's checks")
    .option("--branch <name>", "branch to submit (defaults to URI ?change= or current branch)")
    .option("--submitter <seat>", "submitter seat identity")
    .option("--head <sha>", "expected 40-hex commit head")
    .option("--issue <id>", "issue binding")
    .option("--dry-run", "preview admission without pushing")
    .option("--json", "emit stable JSON")
    .action(async (rawUri: string, options: Record<string, unknown>) => {
      await submitYrdUriResource(
        rawUri,
        {
          ...(typeof options.branch === "string" ? { branch: options.branch } : {}),
          ...(typeof options.submitter === "string" ? { submitter: options.submitter } : {}),
          ...(typeof options.head === "string" ? { head: options.head } : {}),
          ...(typeof options.issue === "string" ? { issue: options.issue } : {}),
          ...(options.dryRun === true ? { dryRun: true } : {}),
          ...(options.json === true ? { json: true } : {}),
        },
        deps,
      )
    })

  uri
    .command("view <yrd-uri>")
    .description("open a live terminal view of a yrd:// queue, change, or run")
    .option("--no-interactive", "render one snapshot and exit")
    .option("--interval <seconds>", "refresh interval in seconds")
    .action(async (rawUri: string, options: { interactive?: boolean; interval?: string }) => {
      const parsed = parseYrdUri(rawUri)
      const queueAddr = formatQueueAddress(parsed.queue)
      if (parsed.kind === "run") {
        const read = await readYrdUriResource(parsed.canonical, deps)
        deps.io.stdout(`${read.data}\n`)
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
