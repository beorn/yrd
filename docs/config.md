# The config, `.yrd.yml`, in detail

The config is a file on the queue branch. Each round captures one commit of the queue branch and uses it for both the config and the base, so a later change to the file takes effect on the next round. The config never comes from the change, so a branch cannot choose which checks judge it. The script a check runs does come from the change: a branch that edits one is judged by its own edit, so review it.

## Every key

```yml
train: 4 # maximum changes an automatic round can judge; the default when the key is absent
setup: bun install --frozen-lockfile # runs once in every fresh checkout the queue makes, before any check
key-check: bun /opt/tools/keys.ts # looks for keys in every submit before the queue pushes anything of it
checks:
  - typecheck: # each check is one mapping of its name to its settings
      run: bun tools/typecheck.ts
      on: [submit, merge] # submit: the change alone; merge: its merge with the queue branch; default: merge
      timeoutMs: 1800000 # default: 30 minutes
      environmentPassthrough: [GITHUB_TOKEN]
notify: # the same shape as checks: a name, when it runs, what runs
  - submitter:
      on: [merged, failed, cancelled] # default: merged, failed, stuck, merged-direct, cancelled
      run: bun tools/notify.ts # gets the record as one JSON object on stdin
  - supervisor:
      on: [stuck, merged-direct]
      run: bun tools/notify.ts --to ops
health:
  stallAfter: 45m # waiting changes with none judged for this long is a stalled line; at least 10m
event-actor: yrd # the name the queue's own km events (merged, and a superseded trailer's) are written under
```

Rules about the file itself:

- Running the queue refuses a top-level key it does not read. Read-only tools (addressing, history) can opt into a `newerKeys` callback that reports unknown top-level keys and skips them. Retired keys and unknown nested fields still refuse, except `scripts` and `omitCheckoutDirectories` in a check: Yrd no longer reads them, and such a tool names and skips them.
- `target:` and `remote:` are refused: the queue is the branch that carries the file, chosen with `--queue`.
- The machine's storage path is Git configuration (`yrd.workdir`), not part of this file. See [operations.md](operations.md#where-things-are).
- `github-credential-helper` is an optional non-empty argv list of single-line strings, beginning with an absolute executable path. It is retained as `QueueConfig.githubCredentialHelper` for a host launcher to consume from its installed landing's committed declaration. The hh launcher checks executable/file operands and rejects mismatched environment overrides before loading the CLI; the generic queue parser does not execute the helper or change authentication by itself.
- `train` is a positive integer and defaults to four. A round composes up to that many waiting changes in queue order; the declared width is the whole cap, and no smaller ceiling is applied. It checks the combined tip once. If a check fails there, the round finds the first change the train fails it with, by running that check alone on shorter trains. The others are composed, checked and landed together without that change, and then it is judged by itself on the new tip. With two changes, or when the check gave no verdict, each is judged by itself. Changes to migrations, queue or daemon code, guards and hooks, and changes submitted with a CTO verdict run alone. Set `train: 1` for one change per round. `yrd merge <change>` always selects one change.
  - Singleton selection includes the queue's declared publication-review paths. Built-in scope covers Yrd queue, bay, and process code, Hightea's `yrd-scope` check selector, `habd` and daemon source, and Git or agent hook files and registrations. The built-in guard match uses the file name.
- `key-check:` is one command that looks for keys. The round runs it for every submit, right after it fetched the commits into the queue's own clone and before it pushes anything of them, with `YRD_CANDIDATE_SHA`, `YRD_BASE_SHA` (here the merge base with the queue branch) and `YRD_REPO` (here that clone). The clone has no checked-out files: the command reads commits, and names its script by an absolute path; `dev-env:` doesn't wrap it. Only exit 0 within a minute lets the submit on. Anything else refuses it with the last lines the command printed, because a key that reached the remote has to be replaced. Try the line by hand in the queue's clone before it lands, with both ids set to a range that holds a made-up key: it must end with 1. On the queue branch a wrong line refuses its own repair too, and only a push by hand takes it out. Take the word out before you go back to an older Yrd, which refuses it, or to an older script, which may pass everything because it doesn't know what it is asked. It covers submits only: `yrd drop` and `yrd env close --preserve` can push a branch without it. For anything else there is `checks:`.
- `event-actor:` names the queue itself on the events its own work writes. Yrd writes them through `km`, which takes an event's actor from the git author of the writing process; a launcher that hands the queue its supervisor's identity (ahpd's process-compose hands `ahpd-codex-trial-services`) would otherwise make every merged event read "who wrote this" as the supervisor. Declared, the queue's own event children carry this name with the launcher's habitat domain kept, and submit-time events still name the seat that submitted.
- `issuesProvider` (both `read` and `update`) was retired in #29630. A declaration that still carries it is read with the key ignored, so past declarations stay readable, and the declaration in force says so on stderr. Issue display reads `issues.yml`'s `view`, and Yrd's post-merge closer closes the issues a merge's `Closes:`/`Fixes:`/`Resolves:` trailers name through `issues.yml` at `--project-root`.

An `event` entry in `issues.yml` can include `<submitter>` as one argv element. The value is JSON. On submit it carries the selected `name` and a `source` of `explicit` or `default`. When an explicit name differs from the configured default, `launchIdentity` carries the default name. An event without submitter provenance supplies `null`. The tracker controls what its declared command does with that data.

A `state` entry in `issues.yml` lists the states a move may set. Under `endings` it can also name the command that ends an issue in each closing state. That command must hold `<reason>`, and it runs only when the caller gives `--reason=<text>`; the text reaches the tracker as written. A state can be in one of the two lists, never in both. Without `endings`, `yrd issues state` can't end an issue.

```yaml
state:
  argv: [tracker, issue, update, <key>, --status, <state>, --expect-status, <expected-state>, --once, <id>]
  states: [todo, wip, blocked]
  endings:
    done: [tracker, issue, close, <key>, --message, <reason>, --expect-status, <expected-state>, --once, <id>]
    dropped: [tracker, issue, drop, <key>, --message, <reason>, --expect-status, <expected-state>, --once, <id>]
```

## The check environment

A check's environment is built, not inherited. It gets:

- `YRD_CANDIDATE_SHA`: the exact commit being judged. That is the change's head on submit, the prospective merge commit on merge, or the queue branch for a check of the queue branch itself.
- `YRD_BASE_SHA`: the target used for the check. A combined merge check gets the target before the batch and `YRD_CANDIDATE_SHA` names the last merge commit. A path-based check can take the union of first-parent diffs between those two commits, so a path changed and restored by different changes is still in scope.
- `YRD_REPO`: the path of the fresh checkout.
- `PATH`, `HOME`, `SHELL`, `LANG`, `USER`, `LOGNAME`, `LC_*`, and a `TMPDIR` under the queue's work directory.
- The variables named in `environmentPassthrough`.

## Notifications

Every ending runs the `notify` entries whose `on:` lists it. The command gets the record as one JSON object on stdin, and chooses its own recipients and text.

**The record.**

- `record` names the ending: `merged`, `failed`, `stuck`, `merged-direct` or `cancelled`.
- `endingId` identifies this ending: its event ID (or, in an older queue, the ID of its ending record).
- `endedAt` is that ending's ISO time with a zone. Records written before this field existed use their commit time.
- `change`, `submitter` and `issue` appear when known. A failed record adds `reason`, `log` and the branch's `failures` count; a merged record adds `merge`.

**Delivery.**

- Exit 0 means delivered.
- Exit 4 means the transport answered and refused, with the reason on the last line of stdout. The record says `Not-Told: <name> refused=<reason>`, and that name is never sent for this ending again.
- Any other exit, a timeout, or a command that could not run gets one more try on the next round. If that fails too, the record says `Not-Told: <name> undelivered=<why>`, and `yrd list` names the queue operator as the next step.
- Delivery is at least once. A crash can hide a result and cause a retry, so every `notify` command must accept a repeat for the same change and ending. A retry carries the same `endingId`.
- Removing an entry stops it; a newly added entry is still told. An ending with no matching entries records `none` once.

**Other records.**

- `cancelled` is sent when the queue itself cancels a change because its remote branch is gone. An explicit `yrd drop` or `yrd queue withdraw` sends nothing.
- `observed` (opt in with `on: [observed]`): a notice from the submodule tool about the child repositories, as `{ "record": "observed", "notice": { "id": "…", "text": "…" } }`. It can repeat on later rounds.
