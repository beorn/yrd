/**
 * The issues interface's verb vocabulary: the twelve original verbs (design `issues-interface` rev 6 § 4, @cto ruling
 * 0e9e794e) plus the phase-3 verb `state` (@cto 37a8972c, hh #37445).
 *
 * `watch` is deliberately absent (@cto 8dfe1bd3): a verb with no caller is a guess. Hightea reads host items as an AHP
 * records channel over `km://` (030acd32 A) and takes GitHub changes from its webhook plus the timed re-list, so no
 * Hightea caller needs `watch` today. It returns with the first argv caller that does, taking `<since>` as the
 * provider store's own position (km's journal seq, Hightea's row seq), never a per-watch counter.
 *
 * This module is pure: no IO, no argv runner, no YAML reader, no decision made from issue state. Both consumers import
 * it — Yrd's argv runner (`packages/yrd-cli/src/issues/declaration.ts`) and Hightea's cloud provider — so the two
 * providers can never disagree about what a verb is or which verbs carry a replay key.
 */

/** Each verb's positional operands, in order. `<id>` is the write verbs' replay key and comes from `--id`. */
export const ISSUES_VERBS = {
  resolve: ["raw"],
  // #42729 (@cto e72713ca): optional batch form of `resolve`. <raws> is one raw per line; the provider answers
  // {entries: [{raw, keys} | {raw, error}]}, one per line in order, and one raw it cannot resolve never fails the call.
  // A comparer reads many keys through one child instead of one child per key. A project that declares only
  // `resolve` keeps the per-key reads.
  "resolve-each": ["raws"],
  view: ["key"],
  list: [],
  create: ["title", "body"],
  comment: ["key", "text"],
  close: ["key", "reason"],
  reopen: ["key"],
  assign: ["key", "seat"],
  unassign: ["key", "seat"],
  // One item event on the issue a change names (@cto 721b42d7, #31194): <raw> is the change's issue value exactly as
  // Yrd holds it, resolved by the provider; <source> is `<repository>@<sha>`; <text> is the same on every replay.
  event: ["raw", "kind", "source", "text"],
  // Optional startup recovery read for the same event key. It is never a provider write. hh 41167 (@cto 3f599708):
  // <since> is the retained event's own time and <through> the end of its write's attempt budget, both ISO 8601. The
  // provider answers {key, status: "applied", at}, {key, status: "absent", asOf: <through>, since, through} once it
  // has proven no write under this key in that window, {key, status: "refused", reason} naming each bound it could
  // not prove yet (transient: asked again), or {key, status: "ended", outcome, reason} for a write that ended without
  // landing (terminal: never replayed, never asked again; @cto a375be70).
  receipt: ["key", "since", "through"],
  // hh #42881 (@cto 071ffd35): optional batch form of `receipt`. <asks> is one `<key> <since> <through>` per line; the
  // provider answers {entries: [...]}, one receipt (the `receipt` envelope above) per line in order, and a key it
  // cannot answer is a refused receipt by name, never a missing entry. Recovery reads a pass's held events through one
  // child instead of one child per event. A project that declares only `receipt` keeps the per-event reads.
  "receipt-each": ["asks"],
  "list-page": ["page"],
  // 38182 (@cto 17:49Z): the long-lived form of `list-page`. It takes no operand — the frames carry their own
  // page requests — and a project opts in by declaring its argv. Yrd runs it once and hands its stdio unchanged.
  "list-page-serve": [],
  // #37445 (@cto 37a8972c): move one issue between the board's states. A WRITE, so it carries <id> and a replay is a
  // no-op at the provider; the provider refuses, by name, a state its tracker does not declare and an unknown key.
  state: ["key", "state"],
} as const satisfies Record<string, readonly string[]>

export type IssuesVerb = keyof typeof ISSUES_VERBS

export const ISSUES_VERB_NAMES = Object.keys(ISSUES_VERBS) as IssuesVerb[]

/** The verbs that change the store; each must carry `<id>` so a replay is a no-op at the provider. */
export const ISSUES_WRITE_VERBS: ReadonlySet<IssuesVerb> = new Set<IssuesVerb>([
  "create",
  "comment",
  "close",
  "reopen",
  "assign",
  "unassign",
  "event",
  "state",
])

/** GitHub's pair (`gh issue close --reason`). */
export const ISSUES_CLOSE_REASONS = ["completed", "not-planned"] as const

/**
 * The change transitions an `event` records; never `closed`, whose one writer is the close path (#29630).
 * `submitted` joined them for hh #38766 (@cto e0638180): the timeline needs both ends of a change's life, and an
 * untyped `comment` is not queryable by kind.
 * `maintenance` joined them for hh #40485 (@cto e51bd987): the one reserved kind a machine producer writes for its own
 * note (post-merge's merge-close refusal), which an issue's last-change reader skips. It is km's `MAINTENANCE_EVENT_KIND`
 * (km-markdown `src/item-event.ts`), spelled here because Yrd does not depend on km.
 */
export const ISSUES_EVENT_KINDS = ["submitted", "merged", "failed", "withdrawn", "maintenance"] as const

export function isIssuesVerb(value: string): value is IssuesVerb {
  return Object.hasOwn(ISSUES_VERBS, value)
}

/** The placeholders a verb's argv may carry: its operands, plus `<id>` on a write verb. */
export function allowedPlaceholders(verb: IssuesVerb): readonly string[] {
  if (verb === "assign" || verb === "unassign") return [...ISSUES_VERBS[verb], "id", "expected-owner", "requester"]
  if (verb === "event") return [...ISSUES_VERBS.event, "id", "submitter"]
  // hh #43347 (@cto 435ad658): a board move is guarded like an assign, by the state its caller saw, and audited.
  if (verb === "state") return [...ISSUES_VERBS.state, "id", "expected-state", "requester"]
  return ISSUES_WRITE_VERBS.has(verb) ? [...ISSUES_VERBS[verb], "id"] : ISSUES_VERBS[verb]
}
