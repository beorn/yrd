/** Yrd's one policy for reading Gitomic event chains. */
import type { Process, ProcessResult } from "@yrd/process"
import {
  chainsUnder,
  Conflict,
  gitEnvironment,
  invokeGit,
  listRefs,
  type Event,
  type Git,
  type GitomicBackend,
  type GitSelection,
  type Oid,
  openEvents,
  parseCommit,
  readRawCommits,
  type CommitMeta,
  type ReadRawCommitsOptions,
} from "./git.ts"

/** The wave size a complete read pages at, one git process per wave. */
export const EVENT_READ_LIMIT = 1024

/**
 * A selected change ref moved between this read's advertisement and its fetch.
 * It is the ONE conflict a listing re-inventories instead of reporting (28941):
 * a fresh inventory is its stated cure, and the moved refs ride the error so a
 * caller names them from the field, never by parsing the message.
 */
export class EventRefsMoved extends Conflict {
  constructor(
    readonly movedRefs: readonly string[],
    message = `event refs moved after the selected inventory; retry the reading: ${movedRefs.join(", ")}`,
  ) {
    super(message, {
      refs: movedRefs,
    })
  }
}

/** How many fresh inventories the multi-prefix reader takes before it gives up (29386). */
const EVENT_REFS_ACQUIRE_ATTEMPTS = 8

/**
 * The selected refs moved inside EVERY advertisement-to-fetch window, so the fresh re-inventory gave
 * up (28941's listing cure, moved down to the one reader both the listing and the run call — 29386).
 * It extends Error, NOT Conflict, on purpose: a Conflict-retrying caller cannot re-run the exhaustion
 * and nest a loop. The attempts and the last moved refs ride the error.
 */
export class EventRefsAcquireExhausted extends Error {
  override readonly name = "EventRefsAcquireExhausted"

  constructor(
    readonly attempts: number,
    readonly refs: readonly string[],
  ) {
    super(
      `event refs moved after the selected inventory ${String(attempts)} times in a row; giving up: ${refs.join(", ")}`,
    )
  }
}

type Chain = Awaited<ReturnType<typeof openEvents>>
type ChainStore = Omit<Parameters<typeof chainsUnder>[1], "limit" | "complete">
export type RecentEventReadOptions = Parameters<typeof readEventCommitMetadata>[2] & { since: number }

/** Narrow an advertised local inventory using only first-parent links and native Git Issue trailers. */
export async function selectCurrentChangeRefs(
  refs: ReadonlyMap<string, Oid>,
  archivePrefix: string,
  openIssues: ReadonlySet<string> | ((archivedIssueIds: ReadonlySet<string>) => Promise<ReadonlySet<string>>),
  git: Git,
): Promise<{ refs: ReadonlyMap<string, Oid>; openIssueCount: number; archivedChainCount: number }> {
  const archived = [...refs].filter(([ref]) => ref.startsWith(archivePrefix))
  const selected = new Map([...refs].filter(([ref]) => !ref.startsWith(archivePrefix)))
  if (archived.length === 0 || (typeof openIssues !== "function" && openIssues.size === 0)) {
    const ids = typeof openIssues === "function" ? await openIssues(new Set()) : openIssues
    return { refs: selected, openIssueCount: ids.size, archivedChainCount: 0 }
  }

  const input = [...new Set(archived.map(([, tip]) => tip))].join("\n") + "\n"
  const [graph, metadata] = await Promise.all([
    git(["rev-list", "--first-parent", "--parents", "--stdin"], input),
    git(
      [
        "log",
        "--first-parent",
        "--stdin",
        "--grep=^Issue:",
        "--format=%H%x00%(trailers:key=Issue,valueonly,separator=%x1f)%x00",
      ],
      input,
    ),
  ])
  const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
  const parents = new Map<Oid, Oid | undefined>()
  for (const line of graph.trimEnd().split("\n")) {
    const [id, parent] = line.split(" ")
    if (id === undefined || !oidPattern.test(id) || (parent !== undefined && !oidPattern.test(parent))) {
      throw new Error(`current delivery archive has a malformed first-parent record: ${JSON.stringify(line)}`)
    }
    parents.set(id, parent)
  }

  const fields = metadata.split("\0")
  if ((fields.length - 1) % 2 !== 0 || fields.at(-1)?.trim()) {
    throw new Error("current delivery archive returned malformed Git issue records")
  }
  const issuesByEvent = new Map<Oid, readonly string[]>()
  const archivedIssueIds = new Set<string>()
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const id = fields[index]?.trim() ?? ""
    if (!parents.has(id)) throw new Error(`current delivery archive has issue metadata for unadvertised event ${id}`)
    const issues = (fields[index + 1] ?? "")
      .split("\x1f")
      .map((issue) => issue.trim())
      .filter(Boolean)
    for (const issue of issues) archivedIssueIds.add(issue)
    issuesByEvent.set(id, issues)
  }
  const openIssueIds = typeof openIssues === "function" ? await openIssues(archivedIssueIds) : openIssues
  const relevant = new Set<Oid>()
  for (const [id, issues] of issuesByEvent) {
    // An Issue line Git cannot interpret as a trailer still merits the ordinary validated chain read.
    if (issues.length === 0 || issues.some((issue) => openIssueIds.has(issue))) relevant.add(id)
  }

  for (const [ref, tip] of archived) {
    const seen = new Set<Oid>()
    let id: Oid | undefined = tip
    while (id !== undefined) {
      if (seen.has(id) || !parents.has(id)) throw new Error(`current delivery archive cannot walk ${ref} at ${id}`)
      seen.add(id)
      if (relevant.has(id)) selected.set(ref, tip)
      id = parents.get(id)
    }
  }
  return {
    refs: selected,
    openIssueCount: openIssueIds.size,
    archivedChainCount: selected.size - refs.size + archived.length,
  }
}

/** Eligibility needs scalar metadata only; complete selected chains still belong to Gitomic. */
async function recentEventRefs(
  refs: ReadonlyMap<string, Oid>,
  repo: string,
  options: RecentEventReadOptions,
): Promise<Map<string, Oid>> {
  if (!Number.isFinite(options.since)) {
    throw new TypeError("recent event reading requires a finite recorded-time cutoff")
  }
  type Ending = { kind: string | undefined; time: string | undefined; for: string | undefined }
  const metadata = new Map<Oid, Ending>()
  const unique = (commit: CommitMeta, key: string): string | undefined => {
    const values = commit.trailers.filter(([name]) => name === key)
    return values.length === 1 ? values[0]?.[1] : undefined
  }
  // An archive entry names the ending it moved. In any form but the archiver's own it says nothing, so all is read.
  const archivedEnding = (commit: CommitMeta): Ending | undefined => {
    const [kind, time] = [unique(commit, "Archive-State"), unique(commit, "Archive-EndedAt")]
    const at = Date.parse(time ?? "")
    const readable = Number.isFinite(at) && new Date(at).toISOString() === time
    return readable && (kind === "merged" || kind === "cancelled") ? { kind, time, for: undefined } : undefined
  }
  // One read per population: Gitomic plans the native batches, so 9,215 tips cost two git processes, not 72 (28925).
  const read = async (ids: readonly Oid[]): Promise<void> => {
    if (ids.length === 0) return
    for (const [id, commit] of await readEventCommitMetadata(repo, ids, options)) {
      const own = { kind: unique(commit, "Event"), time: unique(commit, "Time"), for: unique(commit, "For") }
      metadata.set(id, own.kind === "archived" ? (archivedEnding(commit) ?? own) : own)
    }
  }
  await read([...new Set(refs.values())])
  const verdicts = new Set<Oid>()
  for (const ending of metadata.values()) {
    if (ending.kind === "notified" && ending.for !== undefined && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(ending.for)) {
      if (!metadata.has(ending.for)) verdicts.add(ending.for)
    }
  }
  await read([...verdicts])
  const selected = new Map<string, Oid>()
  for (const [ref, tip] of refs) {
    const ending = metadata.get(tip)
    if (ending === undefined) throw new Error(`event metadata in ${repo}: advertised tip ${tip} for ${ref} is absent`)
    const current = ending.kind === "notified" && ending.for !== undefined ? metadata.get(ending.for) : ending
    const time = Date.parse(current?.time ?? "")
    // Unknown, state-neutral and nonterminal tips require their complete history.
    if (
      current === undefined ||
      !Number.isFinite(time) ||
      !["merged", "failed", "cancelled"].includes(current.kind ?? "") ||
      time >= options.since
    ) {
      selected.set(ref, tip)
    }
  }
  return selected
}

/** Exact immutable event metadata through the caller's selected Git and captured environment. */
export async function readEventCommitMetadata(
  repo: string,
  ids: readonly Oid[],
  options: Omit<ReadRawCommitsOptions, "run"> & {
    process: Pick<Process, "run">
    selection: GitSelection
    env: NodeJS.ProcessEnv
  },
): Promise<ReadonlyMap<Oid, CommitMeta>> {
  const env = gitEnvironment(options.env)
  const bytes = (result: ProcessResult, stream: "stdout" | "stderr"): Buffer => {
    const output = result.rawOutput?.[stream]
    if (output === undefined || output.head.length + output.tail.length !== output.totalBytes) {
      throw new Error(`event metadata in ${repo}: raw Git ${stream} capture is missing or incomplete`)
    }
    return Buffer.concat([output.head, output.tail])
  }
  const raw = await readRawCommits(repo, ids, {
    maxBytes: options.maxBytes,
    timeoutMs: options.timeoutMs,
    run: async (args, request) => {
      const input = request?.input
      if (input !== undefined && typeof input !== "string") {
        throw new TypeError(`event metadata in ${repo}: raw commit requests require textual Git object ids`)
      }
      const invocation = await invokeGit(
        options.process,
        { args, cwd: repo, selection: options.selection },
        { timeoutMs: request?.timeoutMs },
        env,
        input,
      )
      if (
        invocation.failure !== undefined ||
        invocation.protocol?.refusal !== undefined ||
        invocation.result === undefined
      ) {
        throw new Error(
          `event metadata in ${repo}: selected Git invocation failed: ${invocation.failure ?? invocation.protocol?.refusal?.message ?? "missing result"}`,
        )
      }
      return {
        code: invocation.result.exitCode,
        stdout: bytes(invocation.result, "stdout"),
        stderr: bytes(invocation.result, "stderr"),
      }
    },
  })
  return new Map([...raw].map(([id, buffer]) => [id, parseCommit(id, buffer)]))
}

/** Read one fixed tip completely, or one bounded window plus its overflow event. */
export async function readEventChain(chain: Chain, acquiredTip?: Oid, maxEvents?: number): Promise<Event[]> {
  const tip = acquiredTip ?? (await chain.head())
  if (tip === null) return []
  const events = await chain.events(
    maxEvents === undefined ? { at: tip, limit: EVENT_READ_LIMIT, complete: true } : { at: tip, limit: maxEvents + 1 },
  )
  if (events.length === 0 || events.at(-1)?.id !== tip) {
    throw new Error(`event chain at ${tip}: tip was not readable`)
  }
  return events
}

/**
 * #41727 (@cto c87c2223): the events above `from`, newest first, at most `limit`: the bounded window an idle round's
 * receipt walk reads, never the whole chain. The caller checks the window reaches `from`.
 */
export async function readEventsAbove(chain: Chain, from: Oid, limit: number): Promise<Event[]> {
  return chain.events({ from, limit, order: "newest-first" })
}

/**
 * Decode already-retained immutable parents, in the order named, in one exact read (#43200): a queue read used to
 * spend one chain read per anchor, 427 git processes on 2026-12-09. Each comes back equal to readRetainedEvent's.
 */
export async function readRetainedEvents(chain: Chain, ids: readonly Oid[]): Promise<Event[]> {
  const events = await chain.eventsExact(ids)
  events.forEach((event, index) => {
    if (event.id !== ids[index]) throw new Error(`retained event ${String(ids[index])}: exact event was not readable`)
  })
  return events
}

/** Decode one already-retained immutable parent without walking its branch chain. */
export async function readRetainedEvent(chain: Chain, id: Oid): Promise<Event> {
  const [event] = await chain.events({ at: id, limit: 1 })
  if (event?.id !== id) throw new Error(`retained event ${id}: exact event was not readable`)
  return event
}

/**
 * Refs an exact remote read of named chains fetches in the same round trip, outside its chain selection: each one's
 * advertised id, or null when absent, lands in `seen` (28867 B3).
 */
export type AlsoRead = Readonly<{ refs: readonly string[]; seen: Map<string, Oid | null> }>

/**
 * Every chain under a prefix, each read to its root in the one shared complete walk. A multi-prefix read may take
 * `listed`, the caller's own `refs/` listing of the same store, as its advertisement instead of listing again. On a
 * remote store the fetch that follows still fences it: a selected ref whose fetched tip differs from the listing
 * raises EventRefsMoved, and the retry lists afresh, so a stale listing costs a retry and never a wrong selection.
 */
export async function readEventChains(
  prefix: string | readonly string[],
  store: ChainStore,
  recent?: RecentEventReadOptions,
  also?: AlsoRead,
  listed?: ReadonlyMap<string, Oid>,
  maxEvents?: number,
): Promise<ReadonlyMap<string, Event[]>> {
  if (maxEvents !== undefined && (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents >= EVENT_READ_LIMIT)) {
    throw new RangeError(
      `maxEvents must be a positive safe integer no greater than ${EVENT_READ_LIMIT - 1}; got ${maxEvents}`,
    )
  }
  // One lookahead event distinguishes a complete short chain from a clipped long one.
  // Omission preserves the existing complete walk, including its page size and calls.
  const checked = (chains: ReadonlyMap<string, Event[]>): ReadonlyMap<string, Event[]> => {
    if (maxEvents !== undefined) {
      for (const [ref, events] of chains) {
        if (events.length > maxEvents) throw new RangeError(`${ref}: event history exceeds maxEvents=${maxEvents}`)
      }
    }
    return chains
  }
  if (listed !== undefined && typeof prefix === "string") {
    throw new TypeError("a shared refs/ listing serves only a multi-prefix event read")
  }
  if (typeof prefix === "string") {
    if (also !== undefined) throw new TypeError("refs read alongside event chains need named chain refs, not a prefix")
    if (maxEvents === undefined) return chainsUnder(prefix, { ...store, limit: EVENT_READ_LIMIT, complete: true })
    return checked(await readMultiPrefixInventory([prefix], store, recent, also, listed, maxEvents))
  }
  // The multi-prefix reader is the ONE place two inventories can disagree: between this read's
  // advertisement and its fetch an ordinary queue move lands, and mixing the two would return a
  // selection that never existed. A fresh inventory is the stated cure (28941), so the whole
  // advertise/select/fetch/walk re-runs on that typed conflict, bounded; a queue still moving after
  // the bound gives up in a typed exhaustion instead of spinning. The CLI listing and the queue
  // run's listChangeHistories both call this one reader, so the policy lives here once (29386).
  for (let attempt = 1; ; attempt++) {
    try {
      // A retry is after a move, so only the first attempt may use the caller's listing.
      return checked(
        await readMultiPrefixInventory(prefix, store, recent, also, attempt === 1 ? listed : undefined, maxEvents),
      )
    } catch (error) {
      if (!(error instanceof EventRefsMoved)) throw error
      if (attempt >= EVENT_REFS_ACQUIRE_ATTEMPTS) throw new EventRefsAcquireExhausted(attempt, error.movedRefs)
    }
  }
}

/** One fresh inventory for a multi-prefix read; its advertise, select, fetch and walk never reuse a refusal. */
async function readMultiPrefixInventory(
  prefix: readonly string[],
  store: ChainStore,
  recent: RecentEventReadOptions | undefined,
  also: AlsoRead | undefined,
  listed: ReadonlyMap<string, Oid> | undefined,
  maxEvents: number | undefined,
): Promise<ReadonlyMap<string, Event[]>> {
  // One advertisement is the selection boundary. Listing hot and cold separately can miss a chain that
  // atomically moves between them. Fetch only selected event refs, never all advertised branch objects.
  const backend = store.backend
  if (backend?.listRefs === undefined) throw new TypeError("multi-prefix event reading requires a ref-capable backend")
  // #42230 (@cto 223156a7): a selection made from a refs/ listing hands that listing on, so a large fetch observes
  // from it instead of listing the remote again; the fetch still confirms what it skips with a listing of its own.
  let listing: ReadonlyMap<string, Oid> | undefined
  const fetch = async (repo: string, refs: readonly string[], remote: string): Promise<ReadonlyMap<string, Oid>> => {
    if (backend.fetchRefs === undefined) throw new TypeError("remote event reading requires a fetch-capable backend")
    try {
      return await backend.fetchRefs(repo, refs, remote, {
        absent: "omit",
        ...(listing === undefined ? {} : { listed: listing }),
      })
    } catch (error) {
      // Acquisition can itself exhaust its observation window before returning
      // tips. Only that fetch's named conflict joins the existing inventory retry.
      if (error instanceof Conflict && error.refs.length > 0) throw new EventRefsMoved(error.refs, error.message)
      throw error
    }
  }
  const exact = prefix.every((part) => !part.endsWith("/"))
  // A detail read already names both possible refs: one named fetch supplies their coherent inventory
  // and objects without advertising every other branch. A listing selects its two prefixes first.
  let acquiredExact = false
  let advertised: ReadonlyMap<string, Oid>
  // #42230: a listed multi-prefix read on a remote may carry refs too (the round open's queue and pause refs), so
  // the round's two remote reads are one fetch. A recent or bounded read keeps the exact-read rule.
  if (
    also !== undefined &&
    !(store.remote !== undefined && (exact || (recent === undefined && maxEvents === undefined)))
  ) {
    throw new TypeError(
      "refs read alongside event chains need a remote read of named chain refs or a full multi-prefix read",
    )
  }
  if (exact && store.remote !== undefined) {
    advertised = await fetch(store.repo, [...prefix, ...(also?.refs ?? [])], store.remote)
    acquiredExact = true
    for (const ref of also?.refs ?? []) also?.seen.set(ref, advertised.get(ref) ?? null)
  } else {
    advertised = listed ?? (await listRefs("refs/", store))
    if (store.remote !== undefined) listing = advertised
  }
  let selected = new Map(
    [...advertised].filter(([ref]) =>
      prefix.some((part) => ref === part || (part.endsWith("/") && ref.startsWith(part))),
    ),
  )
  if (also !== undefined && !acquiredExact) {
    // #42230: the selected chains and the named refs in one call. Each named ref is fenced against the same
    // advertisement as the chains, so a queue write between the listing and this fetch is a moved ref and the read
    // lists afresh, never a mix of two inventories.
    const acquired = await fetch(store.repo, [...selected.keys(), ...also.refs], store.remote as string)
    const moved = [...selected].filter(([ref, oid]) => acquired.get(ref) !== oid).map(([ref]) => ref)
    for (const ref of also.refs) {
      if ((acquired.get(ref) ?? null) !== (advertised.get(ref) ?? null)) moved.push(ref)
    }
    if (moved.length > 0) throw new EventRefsMoved(moved)
    for (const ref of also.refs) also.seen.set(ref, acquired.get(ref) ?? null)
    acquiredExact = true
  }
  if (selected.size === 0) return new Map()
  if (recent !== undefined && !exact) {
    if (store.remote !== undefined && !acquiredExact) {
      const acquired = await fetch(store.repo, [...selected.keys()], store.remote)
      const moved = [...selected].filter(([ref, oid]) => acquired.get(ref) !== oid).map(([ref]) => ref)
      if (moved.length > 0) throw new EventRefsMoved(moved)
      acquiredExact = true
    }
    selected = await recentEventRefs(selected, store.repo, recent)
    if (selected.size === 0) return new Map()
  }
  const captured: GitomicBackend = {
    ...backend,
    listRefs: (_repo, requested) =>
      Promise.resolve(
        new Map(
          [...selected].filter(([ref]) =>
            typeof requested === "string" ? ref.startsWith(requested) : requested.includes(ref),
          ),
        ),
      ),
    fetchRefs: async (repo, _refs, remote) => {
      if (acquiredExact) return selected
      const acquired = await fetch(repo, [...selected.keys()], remote)
      const moved = [...selected].filter(([ref, oid]) => acquired.get(ref) !== oid).map(([ref]) => ref)
      if (moved.length > 0) throw new EventRefsMoved(moved)
      return selected
    },
  }
  // chainsUnder requires reaching the root even without complete, so it cannot
  // return a long-chain overflow witness. Reuse the existing fixed-tip reader's
  // Gitomic events window instead; acquisition and its retry remain shared.
  if (maxEvents !== undefined) {
    return new Map(
      await Promise.all(
        [...selected].map(async ([ref, tip]): Promise<[string, Event[]]> => {
          const chain = await openEvents({ ...store, remote: undefined, backend: captured, ref })
          return [ref, await readEventChain(chain, tip, maxEvents)]
        }),
      ),
    )
  }
  // Gitomic still owns the one complete, batched event walk and immutable-tip decoding.
  if (recent !== undefined && !exact) {
    const names = [...selected.keys()]
    const complete = new Map<string, Event[]>()
    for (let offset = 0; offset < names.length; offset += 64) {
      const cohort = await chainsUnder("refs/", {
        ...store,
        remote: undefined,
        backend: captured,
        refs: names.slice(offset, offset + 64),
        limit: EVENT_READ_LIMIT,
        complete: true,
      })
      for (const [ref, events] of cohort) complete.set(ref, events)
    }
    return complete
  }
  return chainsUnder("refs/", { ...store, backend: captured, limit: EVENT_READ_LIMIT, complete: true })
}
