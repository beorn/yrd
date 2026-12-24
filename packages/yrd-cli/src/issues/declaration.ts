/**
 * The issues declaration: `issues.yml` at a project's root, whose top-level keys ARE the verbs and whose values
 * are argv lists, beside one setting, `event-timeout-ms` (hh #37333). Create can additionally declare its optional flag pairs (#40255). This module only reads the text
 * into a validated table; it never runs anything and never decides from issue state.
 *
 * The verb vocabulary and the argv rules are not owned here: they live in `@yrd/issues`, which Hightea's cloud
 * provider imports too, and are re-exported below so this stays the one import path for the runner (@cto 37a8972c).
 */

import { checkIssuesArgv, ISSUES_VERB_NAMES, isIssuesVerb, type IssuesVerb } from "@yrd/issues"

/** The stable codes `yrd issues` refuses or fails with. The subject follows the code. */
export const ISSUES_CODES = {
  badArguments: "yrd-issues-bad-arguments",
  notARepository: "yrd-issues-not-a-repository",
  originNotARepository: "yrd-issues-origin-not-a-repository",
  originUnsupported: "yrd-issues-origin-unsupported",
  noMain: "yrd-issues-no-main",
  declarationMissing: "yrd-issues-declaration-missing",
  declarationInvalid: "yrd-issues-declaration-invalid",
  unsupported: "yrd-issues-verb-unsupported",
  providerMissing: "yrd-issues-provider-missing",
  providerFailed: "yrd-issues-provider-failed",
  providerNotJson: "yrd-issues-provider-not-json",
  providerInvalidResult: "yrd-issues-provider-invalid-result",
  providerTimedOut: "yrd-issues-provider-timed-out",
  providerStalled: "yrd-issues-provider-stalled",
  environmentUnreadable: "yrd-issues-environment-unreadable",
  // #37838 (@cto e1873f39): ONE list-page entry may read the provider's bounded pages (`traverse:true` in its own
  // <page> request), so the read must refuse a set that changed under it and never pass a partial set off as
  // complete.
  pageSourceMoved: "yrd-issues-page-source-moved",
  pageBound: "yrd-issues-page-bound",
} as const

export type IssuesCode = (typeof ISSUES_CODES)[keyof typeof ISSUES_CODES]

export {
  ISSUES_VERBS,
  ISSUES_VERB_NAMES,
  ISSUES_WRITE_VERBS,
  ISSUES_CLOSE_REASONS,
  ISSUES_EVENT_KINDS,
  isIssuesVerb,
  allowedPlaceholders,
} from "@yrd/issues"
export type { IssuesVerb } from "@yrd/issues"

export const ISSUES_DECLARATION_PATH = "issues.yml"

export const CREATE_FIELDS = {
  status: /^[a-z][a-z0-9_-]{0,63}$/,
  assignee: /^@?[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*$/,
  parent: /^@[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\/[a-zA-Z0-9@_][a-zA-Z0-9@_.-]*)+$/,
} as const
type CreateField = keyof typeof CREATE_FIELDS
export type CreateFields = Readonly<Partial<Record<CreateField, string>>>

export function isCreateField(field: string): field is CreateField {
  return Object.hasOwn(CREATE_FIELDS, field)
}

/** hh #37333 (@cto 49d75c53): the one declared setting beside the verbs: how long the provider may take to answer an event write. */
export const EVENT_TIMEOUT_KEY = "event-timeout-ms"

/**
 * hh #42764: keys a verb once had and no longer has. Recovery re-reads issues.yml at each held event's own commit, so a
 * declaration from before the verb was retired must still read. Such a key is accepted and ignored, and named here with
 * the issue that retired it; any other unknown key is refused.
 */
export const RETIRED_ISSUES_KEYS: Readonly<Record<string, string>> = {
  activity: "hh #42764: both in-progress routes read km journal frames, never a provider activity command",
  receipt: "#47720: a note has landed when its own log says so",
  "receipt-each": "#47720: a note has landed when its own log says so",
}

export type IssuesDeclaration = Readonly<
  Partial<Record<IssuesVerb, readonly string[]>> & {
    createOptional?: readonly CreateField[]
    createRequester?: true
    /**
     * The states a `state` write may set (hh #43347, @cto 435ad658): the project's own move policy, so a state outside
     * it (a closing one, say) is refused by name before any provider runs. Absent, the provider alone decides.
     */
    stateStates?: readonly string[]
    stateEndings?: ReadonlyMap<string, readonly string[]>
    /** The declared `event-timeout-ms`: the bound Yrd gives an event write. */
    eventTimeoutMs?: number
  }
>

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isArgv(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((word) => typeof word === "string")
}

/** A declaration that cannot be used, with the message naming what is wrong. */
export class IssuesDeclarationError extends Error {
  readonly code: IssuesCode = ISSUES_CODES.declarationInvalid
}

/**
 * Parse and validate the whole declaration, every verb, before any one is run: a misspelled verb or a write verb
 * without its replay key is refused when the file is first read, not when a caller first needs that verb.
 * `where` names the file as `<repository>@<commit>:issues.yml` in every refusal.
 */
export function parseIssuesDeclaration(text: string, where: string): IssuesDeclaration {
  const refuse = (detail: string): IssuesDeclarationError =>
    new IssuesDeclarationError(`${ISSUES_CODES.declarationInvalid}: ${where}: ${detail}`)
  let raw: unknown
  try {
    raw = Bun.YAML.parse(text)
  } catch (error) {
    throw refuse(`is not YAML: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isMapping(raw)) {
    throw refuse("the top level must be a mapping whose keys are verbs")
  }
  const declaration: Partial<Record<IssuesVerb, readonly string[]>> & {
    createOptional?: CreateField[]
    createRequester?: true
    stateStates?: string[]
    stateEndings?: ReadonlyMap<string, readonly string[]>
    eventTimeoutMs?: number
  } = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === EVENT_TIMEOUT_KEY) {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1000) {
        throw refuse(
          `${EVENT_TIMEOUT_KEY} must be a whole number of milliseconds, at least 1000; got ${JSON.stringify(value)}`,
        )
      }
      declaration.eventTimeoutMs = value
      continue
    }
    if (Object.hasOwn(RETIRED_ISSUES_KEYS, key)) continue
    if (!isIssuesVerb(key)) {
      throw refuse(`key ${JSON.stringify(key)} is not a verb; the verbs are ${ISSUES_VERB_NAMES.join(", ")}`)
    }
    let args = value
    if (key === "create" && isMapping(value)) {
      if (Object.keys(value).some((name) => name !== "argv" && name !== "optional") || !isMapping(value.optional)) {
        throw refuse("create must declare argv and an optional flag map")
      }
      declaration.createOptional = []
      for (const [field, pair] of Object.entries(value.optional)) {
        if (field === "requester") {
          if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== "--requested-by" || pair[1] !== "{requester}") {
            throw refuse("create.optional.requester must be [--requested-by, {requester}]")
          }
          declaration.createRequester = true
          continue
        }
        if (!isCreateField(field)) throw refuse(`create.optional does not support ${JSON.stringify(field)}`)
        if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== `--${field}` || pair[1] !== `{${field}}`) {
          throw refuse(`create.optional.${field} must be [--${field}, {${field}}]`)
        }
        declaration.createOptional.push(field)
      }
      args = value.argv
    }
    if (key === "state" && isMapping(value)) {
      if (Object.keys(value).some((name) => name !== "argv" && name !== "states" && name !== "endings")) {
        throw refuse("state must declare argv and the states a move may set, and may declare endings")
      }
      const states = value.states
      if (
        !Array.isArray(states) ||
        states.length === 0 ||
        !states.every((state) => typeof state === "string" && state !== "") ||
        new Set(states).size !== states.length
      ) {
        throw refuse("state.states must be a non-empty list of distinct state names")
      }
      declaration.stateStates = states as string[]
      if (value.endings !== undefined) {
        if (!isMapping(value.endings)) throw refuse("state.endings must map each closing state to its argv")
        for (const [state, ending] of Object.entries(value.endings)) {
          const name = `state.endings.${state}`
          if (states.includes(state)) throw refuse(`${name} is a state a move may set; an ending is never a move`)
          if (!isArgv(ending)) throw refuse(`${name} must be a non-empty list of strings (an argv)`)
          const wrong = checkIssuesArgv("state", ending, ["reason"])
          if (wrong !== null) throw refuse(`${name}: ${wrong.message}`)
          if (!ending.includes("<reason>")) {
            throw refuse(`${name} lacks <reason>; add <reason> where the provider takes why the issue ends`)
          }
        }
        declaration.stateEndings = new Map(Object.entries(value.endings as Record<string, string[]>))
      }
      args = value.argv
    }
    if (!isArgv(args)) throw refuse(`${key} must be a non-empty list of strings (an argv)`)
    const argv = args
    const refusal = checkIssuesArgv(key, argv)
    if (refusal !== null) throw refuse(refusal.message)
    if (key === "create" && (declaration.createOptional?.length || declaration.createRequester === true)) {
      const delimiter = argv.indexOf("--")
      if (delimiter === -1 || delimiter !== argv.lastIndexOf("--") || delimiter > argv.indexOf("<title>")) {
        throw refuse("create with optional fields requires one -- delimiter before <title>")
      }
    }
    declaration[key] = argv
  }
  return declaration
}

export { substituteArgv } from "@yrd/issues"
