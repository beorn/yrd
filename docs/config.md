# The config, `.yrd.yml`, in detail

The config is a file on the queue branch. Each round captures one commit of the queue branch and uses it for both the config and the base, so a later change to the file takes effect on the next round. The config never comes from the change, so a branch cannot change the checks that judge it.

## Every key

```yml
train: 4 # maximum changes an automatic round can judge
setup: bun install --frozen-lockfile # runs once in every fresh checkout the queue makes, before any check
admission: # optional pre-submit command, run in a clean checkout of the queue branch
  run: bun tools/admission.ts
  timeoutMs: 15000 # required; covers the command itself, not preparing the checkout
checks:
  - typecheck: # each check is one mapping of its name to its settings
      run: bun "$YRD_PROGRAM_ROOT/tools/typecheck.ts"
      on: [submit, merge] # submit: the change alone; merge: its merge with the queue branch; default: merge
      timeoutMs: 1800000 # default: 30 minutes
      scripts: [tools/typecheck.ts] # must exist in the queue branch's copy; the change's copy is left alone
      environmentPassthrough: [GITHUB_TOKEN]
      programRoot: true # also give the check the queue branch's program at $YRD_PROGRAM_ROOT
notify: # the same shape as checks: a name, when it runs, what runs
  - submitter:
      on: [merged, failed, cancelled] # default: merged, failed, stuck, merged-direct, cancelled
      run: bun tools/notify.ts # gets the record as one JSON object on stdin
  - supervisor:
      on: [stuck, merged-direct]
      run: bun tools/notify.ts --to ops
  - admission-supervisor:
      on: admission-warning
      run: bun tools/notify.ts --to ops
workflows: # commands the `yrd queue up` service runs on a merge, outside every round; see Workflows below
  - release:
      on: [merged] # the only trigger
      run: bash deploy/release.sh
      timeout: 30m # required
health:
  stallAfter: 45m # waiting changes with none judged for this long is a stalled line; at least 10m
event-actor: yrd # the name the queue's own km events (merged, and a superseded trailer's) are written under
```

Rules about the file itself:

- Running the queue refuses a top-level key it does not read. Read-only tools (addressing, history) can opt into a `newerKeys` callback that reports unknown top-level keys and skips them. Retired keys and unknown nested fields still refuse.
- `target:` and `remote:` are refused: the queue is the branch that carries the file, chosen with `--queue`.
- The machine's storage path is Git configuration (`yrd.workdir`), not part of this file. See [operations.md](operations.md#where-things-are).
- `github-credential-helper` is an optional non-empty argv list of single-line strings, beginning with an absolute executable path. It is retained as `QueueConfig.githubCredentialHelper` for a host launcher to consume from its installed landing's committed declaration. The hh launcher checks executable/file operands and rejects mismatched environment overrides before loading the CLI; the generic queue parser does not execute the helper or change authentication by itself.
- `train` is a positive integer and defaults to four. A round composes up to that many waiting changes in queue order, capped at four. It checks the combined tip once and falls back to individual checking if the combined check fails. Changes to migrations, queue or daemon code, guards and hooks, and changes submitted with a CTO verdict run alone. Set `train: 1` for one change per round. `yrd merge <change>` always selects one change.
  - Singleton selection includes the queue's declared publication-review paths. Built-in scope covers Yrd queue, bay, and process code, Hightea's `yrd-scope` check selector, `habd` and daemon source, and Git or agent hook files and registrations. The built-in guard match uses the file name.
- `event-actor:` names the queue itself on the events its own work writes. Yrd writes them through `km`, which takes an event's actor from the git author of the writing process; a launcher that hands the queue its supervisor's identity (ahpd's process-compose hands `ahpd-codex-trial-services`) would otherwise make every merged event read "who wrote this" as the supervisor. Declared, the queue's own event children carry this name with the launcher's habitat domain kept, and submit-time events still name the seat that submitted.
- `issuesProvider` (both `read` and `update`) was retired in #29630. A declaration that still carries it is read with the key ignored, so past declarations stay readable, and the declaration in force says so on stderr. Issue display reads `issues.yml`'s `view`, and Yrd's post-merge closer closes the issues a merge's `Closes:`/`Fixes:`/`Resolves:` trailers name through `issues.yml` at `--project-root`.

An `event` entry in `issues.yml` can include `<submitter>` as one argv element. The value is JSON. On submit it carries the selected `name` and a `source` of `explicit` or `default`. When an explicit name differs from the configured default, `launchIdentity` carries the default name. An event without submitter provenance supplies `null`. The tracker controls what its declared command does with that data.

## The check environment

A check's environment is built, not inherited. It gets:

- `YRD_CANDIDATE_SHA`: the exact commit being judged. That is the change's head on submit, the prospective merge commit on merge, or the queue branch for a check of the queue branch itself.
- `YRD_BASE_SHA`: the target used for the check. A combined merge check gets the target before the batch and `YRD_CANDIDATE_SHA` names the last merge commit. A path-based check can take the union of first-parent diffs between those two commits, so a path changed and restored by different changes is still in scope.
- `YRD_REPO`: the path of the fresh checkout.
- `PATH`, `HOME`, `SHELL`, `LANG`, `USER`, `LOGNAME`, `LC_*`, and a `TMPDIR` under the queue's work directory.
- The variables named in `environmentPassthrough`.

`programRoot: true` gives a check the queue branch's own program as well as the fresh checkout. The check names `$YRD_PROGRAM_ROOT` in its command, and the queue sets it last, so no passed-through value can replace it. Without `programRoot`, a check gets no `YRD_PROGRAM_ROOT`; the name is reserved either way. This limits what the queue supplies, not what an arbitrary shell command can read.

`omitCheckoutDirectories` is an optional list of literal repository-relative directories that both setup and the named check can run without. A fresh manual `yrd check` checkout omits a directory only when every selected check declares that same directory. Omit the field or give an empty list for a full checkout. Program-root checks and queue runs use full checkouts. Each declared directory must resolve at the candidate commit, and setup must leave omitted directories absent. The check receipt records the checkout mode, omitted paths, omitted tracked-file count, and measured allocation.

## Admission

`admission` runs at submit time, before anything is pushed, in a clean checkout of the queue branch. It runs the queue branch's copy even if the submitted branch edits the script, and it runs without `setup:`.

- It receives `YRD_ADMISSION_ISSUE`, `YRD_ADMISSION_BRANCH` and `YRD_ADMISSION_HEAD`.
- Exit 0 admits. Exit 1 refuses, and its stdout is shown as the cure. Exit 3 warns with its stdout and still admits.
- Any other exit, a signal, a timeout or a failure to run is "cannot judge". The submit goes ahead and records an `admission-warning` event, once per change and reason. A new warning runs the `notify` entry for `admission-warning` once; a missing entry or failed delivery is reported on stderr.
- `--dry-run` runs admission and reports its verdict without publishing.
- Stdout is read as text: whitespace and line breaks are kept, invalid UTF-8 becomes replacement characters, and empty output gets an explicit message.
- If the queue branch moves between reading `.yrd.yml` and running admission, submit refuses and asks for a retry, so a newer policy never runs with an older config.
- Changes with no issue skip admission and say so.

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
- `admission-warning`: see [Admission](#admission).
- `observed` (opt in with `on: [observed]`): a notice from the submodule tool about the child repositories, as `{ "record": "observed", "notice": { "id": "…", "text": "…" } }`. It can repeat on later rounds.
- `retired-root-written`: the service found a new file under an old, retired queue directory spelling (`<root>/<host>/<path>%23<queue>`). It carries `root`, `address`, `path`, `writtenAt`, `cutover` (when the old spelling was retired), `branches` and `active`; `active: false` clears it once the newest write is a day old. The service only reads that directory, never deletes it.
- `workflow-page`: a `workflows:` run paged or set a hold (see [Workflows](#workflows)). It names no change: it carries `workflow`, `repo`, `mergeSha`, `mergedAt`, `outcome` (`page` or `hold`), `reason`, `endingId` and `endedAt`, and `exit` or `timedOut` when they apply. With no submitter, the entry that hears it must name its own recipient.

## Workflows

A `workflows:` entry is a command Yrd runs on a merge, as its own supervised child, outside every round. A slow deploy never holds the line, and a failed one never reverts the merge.

- **Its name** is a slug: lowercase letters, digits and dashes, starting with a letter or digit. It names the file `<workdir>/workflows/<name>.json`, so `.yrd.yml` and both verbs refuse any other name.
- **When.** The `yrd queue up` service runs it after a round merges into the queue branch. The newest merge wins: a merge that arrives while a run is going waits, and a newer one replaces it (the journal says `workflow-superseded`). Workflows of one repository share one lock, `<workdir>/workflows/repository.lock`, so two never run at once. A round that merges several changes hands over one merge, its newest main, so it starts at most one run.
- **What it gets.** The repository checkout as its working directory, and `YRD_WORKFLOW`, `YRD_WORKFLOW_REPO`, `YRD_WORKFLOW_MERGE_SHA` and `YRD_WORKFLOW_BY` in its environment, plus the same facts as one JSON line on stdin. A hand run adds `YRD_WORKFLOW_STARTED_BY` (and `startedBy` on stdin): the seat that ran it. Rounds keep moving that checkout while a run goes (a run never holds the round lock), so a workflow that reads files should first check out `$YRD_WORKFLOW_MERGE_SHA` into a tree it owns.
- **How it ends.** Exit 0 is done. Exit 4 pages and carries on. Exit 5 sets a hold, with the reason on the last line of stdout. Any other exit, a run past `timeout:`, or a run the service stopped under pages and sets a hold. A page and a hold reach the `notify` entries that list `workflow-page`, once.
- **A hold.** Later merges keep queueing behind it, and none runs over it. Only `yrd workflow clear-hold <name>` ends it; the service's next pass then runs the newest merge waiting.
- **By hand.** `yrd workflow show` lists each workflow's hold, run and waiting merge, holds first. `yrd workflow run <name> [--merge-sha <sha>]` runs one now under the same lock, for the queue branch's head by default, and is refused while the workflow is held. Both `run` and `clear-hold` record who did it from the launcher's identity (`YRD_DEFAULT_SUBMITTER`), never from an argument, and refuse without one.
- **The record.** Every step writes a row to `<workdir>/logs/workflows`: `workflow-queued`, `workflow-superseded`, `workflow-started`, `workflow-exit`, `workflow-held`, `workflow-hold-cleared` and `workflow-page-failed`.
