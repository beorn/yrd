import type { SameIssue } from "@yrd/queue-core"
import { ISSUE_DISPLAY_TIMEOUT_MS } from "./issue-resolver.ts"
import { ISSUES_CODES } from "./issues/declaration.ts"
import { runIssuesVerb } from "./issues/run.ts"
import { outermostRepository } from "./queue-location.ts"

export const ISSUE_BATCH_TIMEOUT_MS = 180_000

type Resolution = Readonly<
  { key: string } | { why: string; absent?: true; unanswered?: true; relatedKeys?: readonly string[] }
>

const ISSUE_NOT_FOUND = "issue not found in saved state"
/** km's answer when it read a raw as one term and found no such item: the whole raw, or its project word. */
const NO_ITEM_MATCHES = "no item matches"
const KM_STORE_REVISION_NOTICE =
  /^km: answered from store revision [0-9a-f]{7,64}(?:, [1-9]\d* commits? behind refs\/\S+ \(at [0-9a-f]{7,64}\)|; refs\/\S+ is at [0-9a-f]{7,64}), so this answer may predate it\.$/u

export type IssueComparerInput = Readonly<{
  /** The project whose `issues.yml` declares `resolve`. */
  projectRoot: string
  /** Where the provider runs. */
  cwd: string
  env?: NodeJS.ProcessEnv
  /** Where the provider's stderr passes through. */
  stderr?: (text: string) => void
  timeoutMs?: number
  batchTimeoutMs?: number
}>

/**
 * One command's issue comparer (31060). Byte-equal keys are one issue with no provider call. Differing keys ask
 * the project's declared `resolve` verb once per distinct raw key, memoized for this invocation only. Two keys
 * are one issue only when each resolves to exactly one key and those keys are equal. Any other outcome is no
 * answer: the caller compares exactly and names what resolve returned. A raw key stays opaque: `/` is not issue
 * structure. When the provider says that raw is missing from saved state, the comparer asks once more for the
 * text after the last `/`, as its own opaque raw key, through this same memo. It names that one key, or the
 * lookup's own failure. That ask never makes the two spellings one issue.
 *
 * One leading `#` is how a reference is written, never what it names (38903): `34127` and `#34127` are one issue
 * before the provider is asked, so a provider that is down, silent or absent cannot split one issue into two
 * bindings over punctuation. km resolves and shows both with one key; GitHub spells the same issue `#N`.
 *
 * #44529: an issue raw may also name its project before the key, as hh's trailers write it (`Refs: hh #42797`).
 * A component checkout that declares no issues.yml of its own answers from its superproject's declaration,
 * because the recorded binding names the root (hh) store, not the component's. The project word is spelling only
 * on positive evidence: the store's provider rejected the qualified spelling (`no item matches`), and the bare key
 * then resolves into that same project's own scope (@hh/…). An explicit "issue not found in saved state" stands at
 * root and component (#44749), as do another project's word and an unavailable or malformed provider (#44742):
 * each refuses with its cause and never retries the bare number, so a qualifier can never alias the local store.
 *
 * When the provider answers that a raw names no issue at all, that raw is listed in `absent` (38941): the pair is
 * still not one issue, but the listed raw is not a conflicting binding either, so a retirement may stand a present
 * issue in for it and record the rebinding. Only that exact answer counts. A provider that never answered, or one
 * whose raw had a `/` leaf that did resolve, is silence or a stale path and contributes nothing to `absent`.
 *
 * `unanswered` says whether the store left any question of this invocation open: it was away, slow or broken, so the
 * same question may get an answer a moment later. "No item matches" is an answer (hh 47868).
 */
export function issueComparer(input: IssueComparerInput): SameIssue & {
  forBranchOpen: SameIssue
  prime: (raws: readonly string[]) => Promise<void>
  unanswered: () => Promise<boolean>
} {
  const resolutions = new Map<string, Promise<Resolution>>()
  function resolveOnce(raw: string): Promise<Resolution> {
    const existing = resolutions.get(raw)
    if (existing !== undefined) return existing
    const reading = resolveRaw(input, raw, resolveOnce)
    resolutions.set(raw, reading)
    return reading
  }
  async function compare(a: string, b: string, forBranchOpen: boolean): ReturnType<SameIssue> {
    if (a === b || sigilSpelling(a) === sigilSpelling(b)) return { same: true }
    const [left, right] = await Promise.all([resolveOnce(a), resolveOnce(b)])
    if ("key" in left && "key" in right) {
      return left.key === right.key ? { same: true } : { same: false, resolved: true }
    }
    // A stale path or a multi-key reference does not bind a branch. It can still rule out this request when
    // the provider supplied concrete keys and none is the requested issue. Never use this as a positive match.
    if (forBranchOpen && "key" in left && "why" in right && right.relatedKeys?.includes(left.key) === false) {
      return { same: false, resolved: true }
    }
    const why = [left, right].flatMap((resolution) => ("why" in resolution ? [resolution.why] : []))
    const absent = [a, b].filter((raw, index) => "absent" in (index === 0 ? left : right)).map((raw) => raw.trim())
    const names = [left, right].flatMap((resolution) =>
      "why" in resolution && resolution.relatedKeys !== undefined ? [...resolution.relatedKeys] : [],
    )
    return {
      same: false,
      resolved: false,
      why: why.join("; "),
      ...(absent.length === 0 ? {} : { absent }),
      ...(names.length === 0 ? {} : { names }),
    }
  }
  /**
   * #42729 (@cto e72713ca): read many raws through ONE `resolve-each` child and keep each answer in this invocation's
   * memo, so the comparisons that follow ask no provider at all. Each answer means exactly what a single `resolve` of
   * that raw means, the not-found leaf read included (one more batch for the leaves). A project that does not declare
   * `resolve-each` keeps the per-raw reads; a batch that fails says so on stderr and leaves the per-raw reads to run.
   */
  async function prime(raws: readonly string[]): Promise<void> {
    // #44529: a project-qualified raw is asked as its key by the per-raw read, which also owns the superproject
    // fallback; keep it out of this one batch rather than teach the provider a spelling rule.
    const todo = [...new Set(raws)].filter(
      (raw) =>
        raw.trim() !== "" && !/[\r\n]/u.test(raw) && !resolutions.has(raw) && qualifiedIssueKey(raw) === undefined,
    )
    if (todo.length === 0) return
    const outcome = await runIssuesVerb({
      verb: "resolve-each",
      args: [todo.join("\n")],
      projectRoot: input.projectRoot,
      cwd: input.cwd,
      ...(input.env === undefined ? {} : { env: input.env }),
      timeoutMs: input.batchTimeoutMs ?? ISSUE_BATCH_TIMEOUT_MS,
      stderr: (text) => input.stderr?.(text),
    })
    if (!outcome.ok) {
      if (outcome.code === ISSUES_CODES.declarationMissing || outcome.code === ISSUES_CODES.unsupported) return
      input.stderr?.(
        `yrd: one batched read of ${todo.length} issue keys failed (${outcome.message}); comparing them one by one\n`,
      )
      return
    }
    const entries = (
      outcome.envelope.result as {
        entries: readonly ({ raw: string; keys: readonly string[] } | { raw: string; error: string })[]
      }
    ).entries
    const leaves = entries.flatMap((entry) => {
      if (!("error" in entry) || !entry.error.includes(ISSUE_NOT_FOUND)) return []
      const leaf = leafOf(entry.raw)
      return leaf === undefined || leaf === entry.raw ? [] : [leaf]
    })
    await prime(leaves.filter((leaf) => !todo.includes(leaf)))
    for (const entry of entries) {
      if (resolutions.has(entry.raw)) continue
      if ("keys" in entry) {
        resolutions.set(entry.raw, Promise.resolve(keysResolution(entry.raw, entry.keys)))
        continue
      }
      const line = entry.error
        .split(/\r?\n/u)
        .map((text) => text.trim())
        .filter((text) => text !== "")
        .at(-1)
      resolutions.set(
        entry.raw,
        line?.includes(ISSUE_NOT_FOUND)
          ? notFoundResolution(entry.raw, line, resolveOnce)
          : Promise.resolve({ why: `resolve ${entry.raw}: the provider said: ${line ?? entry.error}` }),
      )
    }
  }
  const sameIssue: SameIssue = (a, b) => compare(a, b, false)
  return Object.assign(sameIssue, {
    forBranchOpen: (a: string, b: string) => compare(a, b, true),
    prime,
    unanswered: async () => (await Promise.all(resolutions.values())).some((each) => "unanswered" in each),
  })
}

/** The last non-empty `/` segment of a raw: the one more key a stale path is asked as (31060). */
function leafOf(raw: string): string | undefined {
  return raw
    .split("/")
    .filter((part) => part !== "")
    .at(-1)
}

/**
 * #44529: the project word and store key a project-qualified raw names (`hh #42797` → hh, #42797), or undefined
 * when the raw is not that shape. Only one bare project word and a numbered key qualify; `/`, `@` and prose stay
 * opaque raw keys.
 */
function qualifiedIssue(raw: string): { word: string; key: string } | undefined {
  const match = /^([A-Za-z][A-Za-z0-9_.-]*)[ \t]*#(\d+)$/u.exec(raw.trim())
  if (match?.[1] === undefined || match[2] === undefined) return undefined
  return { word: match[1], key: `#${match[2]}` }
}

/** The store key a project-qualified raw names, or undefined when the raw is not that shape. */
export function qualifiedIssueKey(raw: string): string | undefined {
  return qualifiedIssue(raw)?.key
}

/** The project scope a store key carries, as km writes it: `@hh/tooling/42797-…` names project `hh`. */
function keyScope(key: string): string | undefined {
  return /^@([A-Za-z][A-Za-z0-9_.-]*)\//u.exec(key)?.[1]
}

/** A provider's keys for one raw: one issue only when it answered exactly one key. */
function keysResolution(raw: string, keys: readonly string[]): Resolution {
  const [key] = keys
  if (keys.length !== 1 || key === undefined) {
    return { why: `resolve ${raw} returned ${keys.length} keys (${keys.join(", ")}), not one issue`, relatedKeys: keys }
  }
  return { key }
}

/** The provider said this raw is missing: ask once for its leaf, and name what that leaf is (31060, 38941, #42029). */
async function notFoundResolution(
  raw: string,
  line: string,
  resolveOnce: (raw: string) => Promise<Resolution>,
): Promise<Resolution> {
  const leaf = leafOf(raw)
  const found = leaf !== undefined && leaf !== raw ? await resolveOnce(leaf) : undefined
  const hint = found === undefined ? "" : "key" in found ? `; the current issue is ${found.key}` : `; ${found.why}`
  // The raw itself names no issue: it is not a stale path whose leaf still resolves.
  const absent = found === undefined || "absent" in found
  // Whatever the leaf's own answer named stays named here: an answer of several concrete keys is the
  // difference between "this record may be the requested issue" and silence (#42029).
  const relatedKeys = found === undefined ? undefined : "key" in found ? [found.key] : found.relatedKeys
  return {
    why: `${raw} no longer resolves${hint}; the provider said: ${line}`,
    ...(absent ? { absent: true as const } : {}),
    ...(relatedKeys === undefined ? {} : { relatedKeys }),
  }
}

/** The key a reference names, without the one `#` a reference may be written with. Never more than one. */
export function sigilSpelling(raw: string): string {
  return raw.length > 1 && raw.startsWith("#") ? raw.slice(1) : raw
}

/**
 * #42029 (@cto 029f8059): whether a recorded key NAMES the requested issue in its own text — the same issue number
 * written with or without one leading `#`, read from the key's last `/` segment, or the same bead path or slug.
 * Text never resolves a reference: this only keeps a record that names this issue refusing by name when the store
 * cannot answer for it, instead of being skipped, so a stalled provider cannot switch the duplicate guard off
 * fleet-wide. A prose key with no leading number ("approve-run G4 8f2c…") names no issue and stays skippable.
 */
export function namesIssueInText(raw: string, requested: string): boolean {
  const recorded = sigilSpelling(raw.trim())
  const wanted = sigilSpelling(requested.trim())
  if (recorded === wanted) return true
  const recordedLeaf = recorded.split("/").pop() ?? ""
  const wantedLeaf = wanted.split("/").pop() ?? ""
  if (recordedLeaf === wantedLeaf) return true
  const recordedNumber = /^\d+/u.exec(recordedLeaf)?.[0]
  return recordedNumber !== undefined && recordedNumber === /^\d+/u.exec(wantedLeaf)?.[0]
}

/** Appended to a mismatch receipt: what the comparer said beyond the two spellings it names. */
export function samenessDetail(a: string, b: string, judged: Awaited<ReturnType<SameIssue>>): string {
  if (judged.same) return ""
  return judged.resolved ? `; ${a} and ${b} resolve to different issues` : `; ${judged.why}`
}

/**
 * 38941: the provider answered that this raw names no issue at all. Never true for silence, for a provider that was
 * not declared, or for a stale path whose leaf still resolves, so it can never stand in for a real binding.
 */
export function namesNoBead(judged: Awaited<ReturnType<SameIssue>>, raw: string): boolean {
  return judged.same === false && "absent" in judged && judged.absent?.includes(raw.trim()) === true
}

async function resolveRaw(
  input: IssueComparerInput,
  raw: string,
  resolveOnce: (raw: string) => Promise<Resolution>,
): Promise<Resolution> {
  // #44737: the raw is asked AS WRITTEN. A project word (`hh #42797`) is spelling only when a
  // component's binding recorded for its superproject cannot be read with it; a provider that
  // answers the qualified raw, or that answers its issue is missing, keeps that answer, so
  // another project's `#42797` never aliases the local store.
  let asked = raw
  let said = ""
  const run = (projectRoot: string) =>
    runIssuesVerb({
      verb: "resolve",
      args: [asked],
      projectRoot,
      cwd: input.cwd,
      ...(input.env === undefined ? {} : { env: input.env }),
      timeoutMs: input.timeoutMs ?? ISSUE_DISPLAY_TIMEOUT_MS,
      stderr: (text) => {
        said += text
        input.stderr?.(text)
      },
    })
  // The provider's answer line for the last ask: KM's freshness footer is skipped, and only then.
  const answerLine = (): string | undefined => {
    const lines = said
      .split(/\r?\n/u)
      .map((text) => text.trim())
      .filter((text) => text !== "")
    const last = lines.at(-1)
    const preceding = lines.at(-2)
    // The saved-index diagnostic omits KM's vault prefix and file extension.
    const locator = asked.replace(/^pm\//u, "").replace(/\.md$/u, "")
    // 41563: KM answers a raw of several words by its last word, so "@cto 019ac528" comes back as
    // "019ac528": issue not found. That is still KM's answer about this raw. Without the footer the same line was
    // already read as not found; behind the footer it was dropped, and one such trailer refused every open.
    const lastWord = locator.split(/\s+/u).at(-1)
    const notFound = (name: string): string => `${JSON.stringify(name)}: ${ISSUE_NOT_FOUND}`
    return last !== undefined &&
      KM_STORE_REVISION_NOTICE.test(last) &&
      (preceding === notFound(locator) || (lastWord !== undefined && preceding === notFound(lastWord)))
      ? preceding
      : last
  }
  let declaredAt = input.projectRoot
  let outcome = await run(declaredAt)
  if (!outcome.ok && outcome.code === ISSUES_CODES.declarationMissing) {
    let outer: string
    try {
      outer = outermostRepository(input.projectRoot)
    } catch (error) {
      return {
        why: `resolve ${raw}: cannot find the superproject for ${input.projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
        unanswered: true,
      }
    }
    if (outer !== input.projectRoot) {
      declaredAt = outer
      said = ""
      const outerOutcome = await run(outer)
      outcome = outerOutcome
      // A component declares no issues.yml of its own; its recorded binding names the superproject store
      // (`Refs: hh #42797`). Ask the bare key only after the provider rejected the qualified spelling
      // (`no item matches`), and keep it only when it resolves into that word's own project scope. An explicit
      // saved-state absence stands here too, as does every other failure: each refuses with its cause and no
      // qualifier may alias the local store (#44742, #44749).
      const qualified = qualifiedIssue(raw)
      const line = answerLine()
      const notFoundAnswer =
        !outerOutcome.ok &&
        outerOutcome.code === ISSUES_CODES.providerFailed &&
        line?.startsWith(NO_ITEM_MATCHES) === true
      if (notFoundAnswer && qualified !== undefined) {
        asked = qualified.key
        said = ""
        const bare = await run(outer)
        if (bare.ok) {
          const keys = (bare.envelope.result as { keys?: readonly string[] }).keys ?? []
          const resolution = keysResolution(qualified.key, keys)
          if ("key" in resolution && keyScope(resolution.key)?.toLowerCase() === qualified.word.toLowerCase()) {
            outcome = bare
          } else if ("key" in resolution) {
            return {
              why: `${raw} names no issue in ${qualified.word}: its ${qualified.key} resolves to ${resolution.key} in another project`,
              absent: true,
            }
          } else {
            return resolution
          }
        } else {
          const bareLine = answerLine()
          const stale =
            bare.code === ISSUES_CODES.providerFailed &&
            (bareLine?.includes(ISSUE_NOT_FOUND) === true || bareLine?.startsWith(NO_ITEM_MATCHES) === true)
          if (stale) return { why: `${raw} no longer resolves; the provider said: ${line}`, absent: true }
          return {
            why: `resolve ${raw}: ${line ?? bare.message}; ${qualified.key} could not be checked: ${bare.message}`,
            unanswered: true,
          }
        }
      }
    }
  }
  if (!outcome.ok) {
    if (outcome.code === ISSUES_CODES.declarationMissing || outcome.code === ISSUES_CODES.unsupported) {
      return {
        why: `${raw} was not checked against an issues store, because ${declaredAt} declares none for it: ${outcome.message}`,
      }
    }
    const line = answerLine()
    if (outcome.code === ISSUES_CODES.providerFailed && line?.includes(ISSUE_NOT_FOUND)) {
      return notFoundResolution(raw, line, resolveOnce)
    }
    return {
      why: `resolve ${raw}: ${outcome.message}${line === undefined ? "" : `; the provider said: ${line}`}`,
      ...(line?.startsWith(NO_ITEM_MATCHES) ? {} : { unanswered: true as const }),
    }
  }
  return keysResolution(raw, (outcome.envelope.result as { keys: readonly string[] }).keys)
}
