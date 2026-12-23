/**
 * hh #43252 (@cto a6352573): the one store of queue-level page keys. A page is keyed by its kind plus its cause, goes
 * out once, and may go out again only after its cause clears (the clearing edge the caller observes). The store is
 * append-only JSONL beside the queue's other state; its last row per key wins, so a crash between writes leaves a
 * readable state. Only `receipt-refused` writes it today; the `workflow-*` kinds stay so rows written before hh #42032
 * still read.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

export type PageKind = "receipt-refused" | "workflow-page" | "workflow-emit-refused"

type PageRow = Readonly<{ key: string; state: "paged" | "cleared"; at: string }>

export function queuePagesPath(workdir: string): string {
  return join(workdir, "state", "yrd", "queue-pages.jsonl")
}

/** A page's identity: its kind, then its cause, so two kinds never share a key whatever their causes say. */
export function pageKey(kind: PageKind, cause: string): string {
  return `${kind}:${cause}`
}

function latestPages(workdir: string): Map<string, PageRow> {
  let text: string
  try {
    text = readFileSync(queuePagesPath(workdir), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map()
    throw error
  }
  const latest = new Map<string, PageRow>()
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    const row = JSON.parse(line) as PageRow
    latest.set(row.key, row)
  }
  return latest
}

function appendPage(workdir: string, key: string, state: PageRow["state"]): void {
  const path = queuePagesPath(workdir)
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify({ key, state, at: new Date().toISOString() } satisfies PageRow)}\n`)
}

/** One sighting of a cause. `fresh` is true only on the first sighting since the key last cleared: page then. */
export function notePage(workdir: string, kind: PageKind, cause: string): Readonly<{ key: string; fresh: boolean }> {
  const key = pageKey(kind, cause)
  const prior = latestPages(workdir).get(key)
  const fresh = prior === undefined || prior.state === "cleared"
  if (fresh) appendPage(workdir, key, "paged")
  return { key, fresh }
}

/** The clearing edge: every paged key of this kind may page again. Writes nothing when none is paged. */
export function clearPages(workdir: string, kind: PageKind): void {
  for (const [key, row] of latestPages(workdir)) {
    if (row.state === "paged" && key.startsWith(`${kind}:`)) appendPage(workdir, key, "cleared")
  }
}

/** A page that could not be handed over is not out: clear its key so the next sighting pages again. */
export function unnotePage(workdir: string, key: string): void {
  appendPage(workdir, key, "cleared")
}
