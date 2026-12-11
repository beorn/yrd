import { isAbsolute, join, normalize, sep } from "node:path"
import { normalizedRemote } from "./config.ts"
import { formatQueueKey, parseQueueKey } from "./queue-key.ts"
import { encodeQueueComponent } from "./refs.ts"

/** git's scp-like `[user@]host:path`: a colon before any slash, e.g. `git@github.com:beorn/x.git`. */
export const SCP_LIKE = /^(?:[^@/:\s]+@)?[^@/:\s]+:/u

export type RemoteQueueAddress = Readonly<{
  kind: "remote"
  canonical: string
  host: string
  path: string
  queue: string
  transport: string
}>

export type LocalQueueAddress = Readonly<{
  kind: "local"
  canonical: string
  queue: string
  repository: string
  transport: string
}>

export type QueueAddress = RemoteQueueAddress | LocalQueueAddress
export type RunAddress = Readonly<{ canonical: string; number: number; queue: RemoteQueueAddress }>

export type YrdQueueUri = Readonly<{
  kind: "queue"
  canonical: string
  queue: RemoteQueueAddress
}>

export type YrdRunUri = Readonly<{
  kind: "run"
  canonical: string
  queue: RemoteQueueAddress
  number: number
}>

export type YrdChangeUri = Readonly<{
  kind: "change"
  canonical: string
  queue: RemoteQueueAddress
  branch: string
  head: string | null
}>

/** Canonical `yrd://` machine URI (ADR-0036): queue, run (`?run=N`), or change (`?change=<branch>[&head=<40-hex>]`). */
export type YrdUri = YrdQueueUri | YrdRunUri | YrdChangeUri

export type YrdCopyLink = Readonly<{
  reference: string
  uri: string
  permalink: string | null
  markdown: string
}>

const COMMIT_HEX_40 = /^[0-9a-f]{40}$/u
const POSITIVE_DECIMAL = /^[1-9]\d*$/u

function refusal(operand: string, why: string): Error {
  return new Error(
    `queue address '${operand}' must be <repo>@<branch> (legacy <repo>#<queue>), for example beorn/hh@main; ${why}`,
  )
}

function uriRefusal(input: string, why: string): Error {
  return new Error(
    `yrd URI '${input}' must be yrd://<host>/<repo>@<branch>[?run=<N>|change=<branch>[&head=<40-hex>]]; ${why}`,
  )
}

function decodeHumanPart(value: string, operand: string, part: string): string {
  if (/%(?!40|23|25)/u.test(value)) {
    throw refusal(operand, `${part} has an invalid escape; use uppercase %40, %23 or %25`)
  }
  return value.replace(/%(40|23|25)/gu, (_, escape: string) => {
    if (escape === "40") return "@"
    if (escape === "23") return "#"
    return "%"
  })
}

function encodeHumanPart(value: string): string {
  return value.replace(/[%@#]/gu, (character) => {
    if (character === "%") return "%25"
    if (character === "@") return "%40"
    return "%23"
  })
}

function encodeRfc3986QueryValue(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  )
}

function decodeRfc3986QueryValue(raw: string, input: string, key: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw uriRefusal(input, `query parameter '${key}' has a malformed percent-encoding`)
  }
}

function humanQueueBranchSeparator(value: string): number {
  const scheme = value.indexOf("://")
  const pathStart = scheme < 0 ? value.indexOf("/") : value.indexOf("/", scheme + 3)
  let from = Math.max(0, pathStart + 1)
  while (from < value.length) {
    const at = value.indexOf("@", from)
    if (at < 0) return -1
    // A `@` immediately after `/` starts a path segment (e.g. `/hh/var/@dev/...` or `/@team/repo`),
    // never the `<repo>@<branch>` delimiter (#43501).
    if (value[at - 1] !== "/") return at
    from = at + 1
  }
  return -1
}

/** An @ after the repository path starts the new human branch spelling; URL userinfo does not. */
export function hasHumanQueueBranch(value: string): boolean {
  return humanQueueBranchSeparator(value) >= 0
}

/** Parse and canonicalize the address accepted by queue-owner commands. */
export function parseQueueAddress(operand: string): QueueAddress {
  const humanSeparator = humanQueueBranchSeparator(operand)
  const firstHash = operand.indexOf("#")
  const versioned = /^v\d+#/u.test(operand)
  // `formatQueueKey` emits `<abs-path>#<branch>` for local repositories even when `<abs-path>` contains `@`
  // anywhere (e.g. `/hh/var/@dev/...#main` or `/hh/var/user@host/repo.git#main`); parse that single-`#`
  // canonical form back as a legacy/stored key instead of splitting on a path `@` (#43501).
  const localCanonical = isAbsolute(operand) && firstHash > 0 && operand.indexOf("#", firstHash + 1) < 0
  const legacy = versioned || localCanonical || (firstHash >= 0 && (humanSeparator < 0 || firstHash < humanSeparator))
  const first = legacy ? firstHash : humanSeparator
  if (first <= 0) {
    throw refusal(operand, "the repository and queue must be separated by exactly one # or one @")
  }
  let repository: string
  let queue = operand.slice(first + 1)
  if (legacy) {
    try {
      const stored = parseQueueKey(operand)
      repository = stored.left
      queue = stored.branch
    } catch (error) {
      throw refusal(operand, error instanceof Error ? error.message : String(error))
    }
  } else {
    repository = decodeHumanPart(operand.slice(0, first), operand, "repository")
  }
  if (queue === "") throw refusal(operand, `the queue branch after ${legacy ? "#" : "@"} is empty`)
  if (legacy && !versioned && /^\d+$/u.test(queue)) {
    throw refusal(operand, `ambiguous #${queue}: a numeric queue branch or a run without an explicit @branch`)
  }
  if (!legacy && (queue.includes("@") || queue.includes("#"))) {
    throw refusal(operand, "raw @ or # in the branch is ambiguous; encode a literal delimiter")
  }
  if (!legacy) {
    queue = decodeHumanPart(queue, operand, "branch")
  }

  if (isAbsolute(repository)) {
    const path = normalize(repository)
    const canonical = formatQueueKey(path, queue)
    if (versioned && operand !== canonical) throw refusal(operand, `noncanonical v2 queue key; use ${canonical}`)
    return Object.freeze({ canonical, kind: "local", queue, repository: path, transport: path })
  }

  let host: string
  let path: string
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(repository)) {
    if (/[\\\t\r\n]/u.test(repository)) {
      throw refusal(operand, "the repository URL may not contain backslashes, tabs or newlines")
    }
    const authority = repository.slice(repository.indexOf("://") + 3).split("/", 1)[0]
    if (authority === undefined || authority === "") {
      throw refusal(operand, "the repository URL must name its host immediately after ://")
    }
    let url: URL
    try {
      url = new URL(repository)
    } catch {
      throw refusal(operand, "the repository URL is malformed")
    }
    if (url.search !== "" || url.hash !== "") {
      throw refusal(operand, "the repository may not carry a query or fragment")
    }
    // URL removes explicit default ports; the queue address must retain the caller's endpoint.
    const port = /:(\d+)$/u.exec(authority)?.[1]
    host = `${url.hostname.toLowerCase()}${port === undefined ? "" : `:${Number(port)}`}`
    path = url.pathname
  } else if (SCP_LIKE.test(repository)) {
    // git's scp-like `[user@]host:path` is the ssh spelling of the same repository as `https://host/path`: one queue,
    // one workdir. Read through the queue's one remote normalizer, never as `github.com/<user@host:path>` (hh 38659).
    const normalized = normalizedRemote(repository)
    const slash = normalized.indexOf("/")
    host = (slash < 0 ? normalized : normalized.slice(0, slash)).toLowerCase()
    path = slash < 0 ? "" : normalized.slice(slash + 1)
  } else {
    const parts = repository.split("/")
    if (parts.length === 2 && !versioned) {
      host = "github.com"
      path = repository
    } else {
      host = (parts.shift() ?? "").toLowerCase()
      path = parts.join("/")
    }
  }

  path = path
    .replace(/^\/+|\/+$/gu, "")
    .replace(/\.git$/u, "")
    .replace(/\/+$/gu, "")
  if (host === "" || path === "" || path.includes("#")) {
    throw refusal(operand, "the repository must name a host and non-empty path without #")
  }
  const components = path.split("/")
  if (components.some((component) => component === "" || component === "." || component === "..")) {
    throw refusal(operand, "the repository path contains an empty, . or .. component")
  }
  const canonical = formatQueueKey(`${host}/${path}`, queue)
  if (versioned && operand !== canonical) throw refusal(operand, `noncanonical v2 queue key; use ${canonical}`)
  return Object.freeze({ canonical, host, kind: "remote", path, queue, transport: `https://${host}/${path}.git` })
}

/** Print the portable remote queue spelling; a local test repository has no portable address. */
export function formatQueueAddress(address: QueueAddress): string {
  if (address.kind !== "remote") {
    throw new Error(`local queue ${address.canonical} has no portable remote address`)
  }
  const repository = address.path.includes("/")
    ? `${address.host}/${encodeHumanPart(address.path)}`
    : `https://${address.host}/${encodeHumanPart(address.path)}`
  return `${repository}@${encodeHumanPart(address.queue)}`
}

/** Show a stored key as a human address without exposing its v2 wire spelling. */
export function formatStoredQueueAddress(key: string): string {
  if (!/^v\d+#/u.test(key)) return key
  const address = parseQueueAddress(key)
  return address.kind === "remote"
    ? formatQueueAddress(address)
    : `${encodeHumanPart(address.repository)}@${encodeHumanPart(address.queue)}`
}

/** A published queue run is identified by its full remote queue and a positive per-queue number. */
export function parseRunAddress(operand: string): RunAddress {
  const suffix = operand.lastIndexOf("#")
  if (suffix < 0) throw new Error(`run address '${operand}' needs <repo>@<branch>#<positive-number>`)
  const numberText = operand.slice(suffix + 1)
  if (!POSITIVE_DECIMAL.test(numberText) || !Number.isSafeInteger(Number(numberText))) {
    throw new Error(
      `run address '${operand}' has invalid number ${JSON.stringify(numberText)}; expected positive decimal without leading zeros`,
    )
  }
  const queue = parseQueueAddress(operand.slice(0, suffix))
  if (queue.kind !== "remote" || operand.indexOf("@") < 0) {
    throw new Error(
      `run address '${operand}' needs a full remote <repo>@<branch>#<number>, not a local or legacy queue`,
    )
  }
  const number = Number(numberText)
  return Object.freeze({ canonical: `${formatQueueAddress(queue)}#${number}`, number, queue })
}

/**
 * Parse a canonical `yrd://` machine URI (ADR-0036, #35016).
 *
 * Splits scheme, authority+path, query, and fragment on the raw string BEFORE decoding.
 * Delegates the `<host>/<repo>@<branch>` portion to `parseQueueAddress` so Yrd owns one queue parser.
 */
export function parseYrdUri(input: string): YrdUri {
  if (typeof input !== "string" || !input.startsWith("yrd://")) {
    throw uriRefusal(String(input), "URI must begin with yrd://")
  }
  const rest = input.slice("yrd://".length)
  if (rest.includes("#")) {
    throw uriRefusal(input, "fragments (#...) are not part of yrd:// URIs; use ?run=<N> for runs")
  }
  const queryIndex = rest.indexOf("?")
  const rawQueue = queryIndex < 0 ? rest : rest.slice(0, queryIndex)
  const rawQuery = queryIndex < 0 ? null : rest.slice(queryIndex + 1)

  if (rawQueue === "" || !rawQueue.includes("/") || !hasHumanQueueBranch(rawQueue)) {
    throw uriRefusal(input, "queue target must be a full remote <host>/<repo>@<branch>")
  }
  const authority = rawQueue.slice(0, rawQueue.indexOf("/"))
  if (authority === "" || authority.includes("@") || authority.includes("://")) {
    throw uriRefusal(input, "authority must be a host name without userinfo")
  }
  // Require an explicit host segment (not a 2-segment owner/repo shorthand that parseQueueAddress expands to github.com).
  const repoBeforeAt = rawQueue.slice(0, humanQueueBranchSeparator(rawQueue))
  if (repoBeforeAt.split("/").length < 2) {
    throw uriRefusal(input, "queue target must name <host>/<repo>@<branch>")
  }
  let parsedQueue: QueueAddress
  try {
    parsedQueue = parseQueueAddress(rawQueue)
  } catch (error) {
    throw uriRefusal(input, error instanceof Error ? error.message : String(error))
  }
  if (parsedQueue.kind !== "remote") {
    throw uriRefusal(input, "local filesystem queues have no portable yrd:// URI")
  }
  // Reject implicit owner/repo shorthand when authority had no dot/colon/localhost and parseQueueAddress prepended github.com.
  if (authority.toLowerCase() !== parsedQueue.host) {
    throw uriRefusal(input, `explicit host required (did you mean yrd://${formatQueueAddress(parsedQueue)}?)`)
  }

  if (rawQuery === null) {
    const uri: YrdQueueUri = Object.freeze({
      kind: "queue",
      queue: parsedQueue,
      canonical: `yrd://${formatQueueAddress(parsedQueue)}`,
    })
    return uri
  }
  if (rawQuery === "") {
    throw uriRefusal(input, "empty query string '?' is not allowed")
  }

  const params = new Map<string, string>()
  for (const pair of rawQuery.split("&")) {
    if (pair === "") throw uriRefusal(input, "empty query parameter")
    const eq = pair.indexOf("=")
    if (eq <= 0) throw uriRefusal(input, `malformed query parameter '${pair}'`)
    const key = pair.slice(0, eq)
    const rawVal = pair.slice(eq + 1)
    if (key !== "run" && key !== "change" && key !== "head") {
      throw uriRefusal(input, `unknown query parameter '${key}'`)
    }
    if (params.has(key)) {
      throw uriRefusal(input, `duplicate query parameter '${key}'`)
    }
    params.set(key, decodeRfc3986QueryValue(rawVal, input, key))
  }

  const runVal = params.get("run")
  const changeVal = params.get("change")
  const headVal = params.get("head")

  if (runVal !== undefined && changeVal !== undefined) {
    throw uriRefusal(input, "'run' and 'change' are mutually exclusive")
  }
  if (runVal !== undefined) {
    if (headVal !== undefined) throw uriRefusal(input, "'head' is only valid with 'change'")
    if (!POSITIVE_DECIMAL.test(runVal) || !Number.isSafeInteger(Number(runVal))) {
      throw uriRefusal(
        input,
        `invalid run number ${JSON.stringify(runVal)}; expected positive decimal without leading zeros`,
      )
    }
    const number = Number(runVal)
    return Object.freeze({
      kind: "run",
      queue: parsedQueue,
      number,
      canonical: `yrd://${formatQueueAddress(parsedQueue)}?run=${number}`,
    })
  }
  if (changeVal !== undefined) {
    if (changeVal === "") throw uriRefusal(input, "'change' branch must be non-empty")
    if (headVal !== undefined && !COMMIT_HEX_40.test(headVal)) {
      throw uriRefusal(input, `invalid head commit ${JSON.stringify(headVal)}; expected 40 lowercase hex`)
    }
    const head = headVal ?? null
    const canonical =
      `yrd://${formatQueueAddress(parsedQueue)}?change=${encodeRfc3986QueryValue(changeVal)}` +
      (head === null ? "" : `&head=${head}`)
    return Object.freeze({
      kind: "change",
      queue: parsedQueue,
      branch: changeVal,
      head,
      canonical,
    })
  }
  throw uriRefusal(input, "'head' requires 'change'")
}

/** Format a parsed `YrdUri` to its canonical RFC 3986 string (`formatYrdUri(parseYrdUri(u)) === u`). */
export function formatYrdUri(uri: YrdUri): string {
  const base = `yrd://${formatQueueAddress(uri.queue)}`
  switch (uri.kind) {
    case "queue":
      return base
    case "run":
      return `${base}?run=${uri.number}`
    case "change":
      return `${base}?change=${encodeRfc3986QueryValue(uri.branch)}${uri.head === null ? "" : `&head=${uri.head}`}`
  }
}

/** Produce all four ADR-0036 Copy Link outputs for a `yrd://` URI. */
export function formatYrdCopyLink(uri: YrdUri): YrdCopyLink {
  const queueAddr = formatQueueAddress(uri.queue)
  const shortRepo = uri.queue.path.split("/").at(-1) ?? uri.queue.path
  const canonical = formatYrdUri(uri)
  switch (uri.kind) {
    case "queue":
      return Object.freeze({
        reference: queueAddr,
        uri: canonical,
        permalink: null,
        markdown: `[${shortRepo}@${uri.queue.queue}](${canonical})`,
      })
    case "run":
      return Object.freeze({
        reference: `${queueAddr}#${uri.number}`,
        uri: canonical,
        permalink: canonical,
        markdown: `[${shortRepo}@${uri.queue.queue}#${uri.number}](${canonical})`,
      })
    case "change":
      return Object.freeze({
        reference: `${uri.branch} on ${queueAddr}`,
        uri: canonical,
        permalink: uri.head === null ? null : canonical,
        markdown: `[${uri.branch}](${canonical})`,
      })
  }
}

/**
 * The physical path uses a literal tilde as the address separator. A literal hash is a URL fragment, but a
 * percent-escape is DECODED back to that hash by module loaders (Vitest, koffi, isomorphic-git, unstorage),
 * which then cannot resolve the real directory (27065). A tilde is RFC 3986 unreserved, so no URL consumer
 * decodes it, and Git refnames cannot contain it, so a queue component never carries one: the LAST literal
 * tilde in the directory name is always the boundary. The canonical address, the encoded queue component
 * and the Git ref namespace are unchanged.
 */
export function queueRoot(workdir: string, address: QueueAddress): string {
  const queue = encodeQueueComponent(address.queue)
  if (address.kind === "remote") return join(workdir, address.host, `${address.path}~${queue}`)
  const path = address.repository.startsWith(sep) ? address.repository.slice(sep.length) : address.repository
  return join(workdir, "local", `${path}~${queue}`)
}

/** The queue-owned clone. */
export function queueDirectory(workdir: string, address: QueueAddress): string {
  return join(queueRoot(workdir, address), "repo")
}

/**
 * The physical root the pre-27065 builder wrote: the same layout with a percent-escaped hash as the
 * separator. It exists ONLY so the queue can refuse to create a second root beside a legacy one: a
 * percent-escape is decoded back to a hash by URL-based module loaders, so nothing may read or write a
 * queue here after the cutover (@cto 524fdc93, b7bbd050).
 */
export function legacyQueueRoot(workdir: string, address: QueueAddress): string {
  const queue = encodeQueueComponent(address.queue)
  return address.kind === "remote"
    ? join(workdir, address.host, `${address.path}%23${queue}`)
    : join(
        workdir,
        "local",
        `${address.repository.startsWith(sep) ? address.repository.slice(sep.length) : address.repository}%23${queue}`,
      )
}

/** The queue-owned clone the pre-27065 builder wrote. */
export function legacyQueueDirectory(workdir: string, address: QueueAddress): string {
  return join(legacyQueueRoot(workdir, address), "repo")
}
