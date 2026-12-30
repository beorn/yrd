# Commands in detail

The [README](../README.md) lists the commands. This page has the options and the rules behind them. `yrd <command> --help` prints the options of any command.

## Every command and its options

```
yrd submit [branch] [--submitter <name>] [--issue <id>] [--dry-run]
    verify and push the unchanged branch head (the current branch when none is named); the same head again is a retry
yrd submit [branch] --prepare [--submitter <name>] [--issue <id>]
    publish moved submodule commits before lockfile regeneration; opens no change
yrd submit --gitlink <path>=<full-sha> [--gitlink ...] --issue <id> [--submitter <name>] [--dry-run]
    build and submit a commit that only moves gitlinks to submodule commits already on their remotes
yrd merge <branch> [--submitter <name>] [--issue <id>]
    merge the branch now, ahead of the line and on a stopped line too
yrd queue run                                       one round; a round already running finishes first
yrd queue up [--interval <seconds>]                 a round every 15 seconds by default
yrd queue pause --reason <text> [--notify <name>]   stop checking and merging; submits are still accepted
yrd queue pause --maintenance <reason> [--notify <name>]
    stop checking, merging and submit intake, for a migration
yrd queue resume [--reason <text>] [--notify <name>]
    lift a pause or a stuck stop; work resumes on the next round
yrd queue withdraw <branch> [--reason <text>] [--notify <name>]
    end the open change, keep its commit in the ending event, then delete the unchanged remote branch
yrd queue list [filter...] [--latest] [--watch]     the line, once; plain text when piped; also `yrd list`
yrd watch [filter...]                               the same list, printed again every 5 seconds; with a filter it ends with that change: exit 0 merged, 1 failed, refused or withdrawn, 2 stuck or nothing matches. It follows a submit from its request on this host, before the list shows the change
yrd queue stats [--since 3h|<time>|<sha>] [--by submitter|branch]
    merged, failed, same-head retries, re-pushed branches, drafts, submit-to-merge latency
yrd queue show <branch>                             where that branch stands, in the first line; then its changes, newest first, each with its events and ending
yrd queue show --all --json                         every branch's changes in one document
yrd queue show --all --json --compact               the same segments, event IDs and queue stop, with no check views or journals
yrd queue show --all --json --compact --no-annotations  also skip display subjects and local post-merge issue-attempt diagnostics. The JSON declares these in omitted. Structural invalid-chain diagnostics are retained.
yrd queue archive ...                               move old ended histories to cold storage; see operations.md
yrd check <name...>                                 run the named checks here, now, in a fresh checkout of HEAD
yrd env open (<commit> --expires <time> | --issue <ref> [--bay <name>] | --bay <name> --expires <time>) [--hold [reason]]
    keep a commit checked out, or open a task branch; prints the path
yrd env list                                        this repository's environments
yrd env retained [--retain <directory>]              count retained stores by their recorded deadlines
yrd env retained --retire-expired --namespace <root> --artifact-dir <directory> [--limit 20] [--entry <name>...] [--apply]
    plan a retirement batch; --apply re-verifies and deletes the selected entries
yrd env close <path> [--retain <directory>] [--preserve] [--dry-run]  close an environment or preview its admission
yrd drop ...                                        retire branches whose tips main or an event keeps; see below
```

Every command takes `--json`. `yrd submit` refuses the queue branch itself, since it is not a change. `yrd check` checks out HEAD afresh, so it does not see uncommitted changes. `--notify` on `submit` is a deprecated alias for `--submitter` and prints a warning.

## Choosing a queue

Queue commands and `yrd submit` take `--queue <value>`, never a positional queue.

- Inside a clone, a branch name selects that queue at `origin`. Leaving it out reads the remote's `HEAD`.
- A portable address such as `example/app@main` selects a repository and a queue together.
- Escape special characters in the branch part: `%23` for `#`, `%40` for `@`, `%25` for `%`. So `example/app@release%232026` is the branch `release#2026`. The older form `example/app#main` still works for branches without `#`.
- `queue run`, `up`, `pause` and `resume` accept an address outside a clone and always work in a clone the queue owns.
- `submit`, `list`, `show` and `watch` need a clone. An addressed submit keeps your checkout and sends to the selected repository.
- `yrd merge` runs its round in the queue's own clone. Outside a clone it can only merge a change already in line.

## Submit

**Using the queue.** Commit on your own branch, then do one of three things with it:

1. **Submit** it to wait its turn: `yrd submit fix-login --submitter alice`. Submit accepts an older head when the merge composes cleanly, and never rewrites your head. A push alone leaves the branch outside the queue, as a draft. After a fix, commit and submit again: the same head is a retry, a new head is a new change.
2. **Merge** it now: `yrd merge fix-login` checks and merges that branch in this process, ahead of the line and even while the line is stopped. It reuses the branch's change if one is already in line, and submits it first if not. Every check still runs, and a fail goes back to its submitter. It exits 0 merged, 1 failed or withdrawn, 2 stuck or still in line. This is how a repair for a stuck line merges.
3. **Withdraw** it: see [Withdraw](#withdraw).

A failed check's log is on the machine running the queue.

**What submit does, in order:**

1. Refuses the queue branch, reads your branch head, then fetches the queue branch's current commit (without merging it into your branch). Operator and stuck stops accept the submit; a maintenance stop refuses it.
2. Checks shared history, and refuses a head the queue branch already contains.
3. Resolves the issue, if any.
4. Runs the declaration's `key-check:`, if it has one: anything but exit 0 within a minute refuses, and nothing was pushed. Then publishes each moved submodule commit to its remote under `refs/git-super/pins/<sha>`. A pin ref already at that commit is a retry; one at another commit refuses and never moves. `--prepare` stops here.
5. Composes your commit onto the queue branch and settles gitlinks. A conflict refuses before any change opens. Your commit is never changed.
6. Pushes the branch head and the change's first record in one atomic push, with leases against the values just read. A concurrent maintenance stop refuses the whole push.
7. Returns the change. The queue checks and merges it later, against the queue branch as it is then. A successful submit means queued, not merged.

`--dry-run` does the same verification without pushing or opening a change. Submit reads the queue branch at one instant; it does not reserve it.

**Before lockfile regeneration.** If your dependency installer needs an unpublished submodule commit, run `yrd submit fix-login --prepare` first, then regenerate lockfiles, commit them, and run a normal `yrd submit`. `--prepare` validates the branch and issue, publishes each moved submodule commit, and prints the permanent refs. It does not open a change or run checks, and it cannot be combined with `--dry-run` or `--gitlink`.

**Submitting submodule commits only (`--gitlink`).** This builds one commit on top of the current queue branch that only moves the named gitlinks, and submits it. It needs existing gitlink paths, full commit SHAs that the submodule remotes hold, and `--issue`.

- One pin is named `pin/<path-with-dashes>/<sha12>`; several are `pin/<paths-joined-by-+>/<digest12>`, whatever the option order.
- The commit carries `Refs: <issue>`.
- A branch operand, a malformed or duplicate pin, an unknown SHA, an already-open identical pin set, or a taken name refuses with a reason.
- A name whose change already ended is recut as `-r2`, then `-r3`. If the queue branch moves, the queue composes the queued commit itself; you do not resubmit.

## Issue bindings

A change can name an issue, from `--issue` or from a trailer in the branch's commits.

- Submit scans the branch's own history back to its merge base with the queue branch. The first `Closes:`, `Fixes:`, `Resolves:` or `Refs:` trailer wins.
- The binding survives later commits and branch renames. Two different bindings in one commit refuse and name both; each commit may name its own issue. `--issue` must match an existing binding.
- Submit and its `--dry-run` ask this in your own checkout before a request is written, with the queue's own words: two issues in one commit, more than one id in a trailer, an `--issue` that no commit names. Without a local queue branch they say that they did not check, and the queue still does. Where the queue may know better, they print the refusal as a warning and go on: this host has no queue clone, one of the commits they judged has already landed, or the issue store gives no answer.
- `yrd queue show <branch> --project-root <root>` shows up to four of the newest issues through the project's `issues.yml` `view` command, after the queue result. Each read has a 10-second limit, and a failed read names its issue without hiding the others. Issue keys are opaque, and these reads never decide anything. `show --all` makes no issue reads.

## Withdraw

`yrd queue withdraw fix-login --reason <text>` ends the open change and takes it out of the line.

- The ending event keeps the submitted commit as a Git parent before the unchanged remote branch is deleted. Withdrawal writes no `refs/archive/*` ref.
- For unmerged work, the command prints a recovery command that fetches the event chain and restores the branch. Submitting it again re-opens the change.
- If retirement fails after the ending event is published, the withdrawal still stands and the error is named.
- A change that merged first stays on the queue branch. The command names its merge commit; to take it back out, submit a revert. It exits 1, or 0 if it also took back a submit that still waited.
- A withdrawal sends no cancellation notice. `--notify <name>` only records a recipient on the cancellation.

## Cleaning up branches: `yrd drop`

Cleanup deletes a branch name only when its tip is provably kept by the published queue branch or a queue event. It writes no `refs/archive/*` ref. Existing archive refs remain readable. Protected branches and unproven tips stay; an owner can explicitly abandon an advanced local branch as described below.

- `yrd drop --issue <id> --dry-run --json` previews cleanup for one issue, in the root repository and in each submodule checkout the issue names. Leave out `--dry-run` to apply.
- Selection uses recorded issue bindings, or a branch-to-issue mapping supplied by a program that embeds Yrd. Retained-component selection may decode the exact pinned commit with the existing issue-binding decoder; it never searches earlier history or asks an issue tracker.
- A submodule branch qualifies when its exact head is already contained in the submodule's freshly fetched default branch. Child branches go first; a child that is held or fails keeps the root branch for a retry. Submodules with their own queue keep their branches.
- Reports name the repositories inspected, what was excluded, what was selected, and any store that could not be read. An unreadable store stops retirement.
- For an already-ended change: `yrd drop fix-login --retire --tip <full-sha> --reason <why>`. It keeps the ending and exact remote head before deleting the name. If a merged change's head is not already kept, Yrd appends a `retained` event and reads back its kept commit first. The merged ending stays unchanged; this does not claim the extra work was integrated. A failed deletion leaves that commit available for retry. No archive ref is required. It also accepts a never-submitted draft whose tip is already on the remote's `main`, or whose merge into `main` would change nothing.
- Add `--dry-run --json` to preview that exact retirement, including component `--discard`. It runs the existing custody, tip, issue-binding and protection checks and reports eligibility without an applied event. It writes no retirement journal, changes no branch, queue, candidate or tracking ref, and publishes no lease. Ordinary Gitomic reads can refresh `refs/gitomic/fetched/*` to the origin values read; their temporary `refs/gitomic/fetch/*` refs are removed. Plain branch `drop --dry-run` and `withdraw --dry-run` remain argument errors; local cleanup retains its existing preview rules.
- From a submodule checkout with no queue of its own, `yrd drop fix-login --retire --tip <full-sha> --reason <why>` removes the branch only when the submodule's freshly fetched default branch contains its exact head. Equal content alone does not qualify. Unmerged component branches stay and are reported unless `--discard` is passed; a root event cannot keep a commit in another repository. Passing `--queue <superproject>#<branch>` from a component checkout still routes component cleanup (`--local`, `--retire`, `--release-checkout`) to the component store.
- For deliberate local or origin loss in a component with no queue: `yrd drop fix-login --local --discard --tip <full-sha> --issue <canonical-issue> --submitter <actor> --reason <why>` or `yrd drop fix-login --retire --discard --tip <full-sha> --issue <canonical-issue> --submitter <actor> --reason <why>`. The exact-tip issue binding must equal the supplied issue; omit `--issue` only for an unbound branch. The owner or Chief makes the value call procedurally (the existing vault drop with its reason when bound), and the cleanup report lists every decision with actor and issue. Yrd does not interpret issue-provider display data or authenticate an owner. A contained tip takes ordinary merged retirement; without explicit discard intent an unmerged component stays kept/reported.
- Discard writes one decision (`intent: "local-discard"` or `intent: "origin-discard"`) to the existing declared-owner JSONL log and fsyncs that file before removal. Inside the removal sequence, protections are rechecked and the exact row is read back before the exact-tip CAS (local ref removal or remote ref deletion leased against the component's freshly fetched default branch). Missing, changed or unreadable decision evidence keeps the branch and names the log. The log records authorization only: it keeps no Git object and promises no recovery. No component event chain, archive ref, root-pin custody, gc or prune is added. Live checkouts, holds, leases and moved tips stay protected.
- From a component checkout or standalone linked component worktree with no queue of its own, `yrd drop fix-login --local --release-checkout --tip <full-sha> --issue <canonical-issue> --submitter <actor> --reason <why>` detaches `HEAD` at the exact tip and removes the local branch only when the component's freshly fetched default branch contains that tip; unmerged component tips stay `unreached` and no component event is written.
- To abandon unmerged local work: `yrd drop fix-login --local --tip <full-sha> --reason <why>`. Its event keeps the tip before the local name goes; a never-submitted branch gets a new event chain. The remote branch stays. Plain `--local` has no preview. The printed recovery command fetches the chain and restores the local branch.
- To retire an owner-discarded unmerged component branch while retaining its checkout, add `--discard` to the component's `--local --release-checkout` command above. Preview changes no refs and records no discard decision; `--apply` records the existing durable local-discard decision before deleting only the exact named local ref. Omit `--submodules`; this combination selects one component with no queue of its own, including when `--queue` names its parent. Checkout bytes, index, lease and locks stay. A refused deletion restores symbolic `HEAD` with an old-tip check; if another writer changed `HEAD`, its state stays and both errors are reported. The existing same-OID symbolic-reference race remains. Deferred release requests preserve explicit discard intent; an ordinary standing request cannot be upgraded in place. No push, archive, component event, object-recovery promise or live hold release is implied.
- A local-drop preview names materialized components holding a branch absent here and prints their scoped apply commands. It preserves the expected tip and flags; it never selects a match silently.
- If the local tip advanced past a cancelled change, the change's submitter or ending actor, or the declared queue owner, can drop it with a nonempty reason. The event keeps both commits and records the dropped tip, the number of commits missing from the target, and the target ref and commit. A different actor, a missing reason or unreadable ancestry leaves the branch in place. This applies to `--local` and local branches selected by `--issue`; the remote branch stays. Open changes must be withdrawn first.
- `--apply` and `--submodules` are still accepted and change nothing.

## Environments: `yrd env`

An environment is a separate Git worktree for one branch or commit.

- `yrd env open <commit> --expires <time>` needs a commit already present locally: its full ID, or its first seven or more digits if only one commit here begins with them. It refuses `--issue`.
- `--bay <name>` opens or adopts exactly `task/<name>`. `--issue <ref>` uses `task/<last segment of the ref>`, or an existing `task/<full ref>` if there is one. Two issues with the same last segment cannot share a branch; the refusal suggests `--bay <name> --issue <ref>`.
- With `--issue`, a first commit with a `Refs:` trailer records the binding before setup. A matching binding adds nothing; a conflicting one refuses.
- `--hold [reason]` locks the worktree before setup, so a later failure leaves it locked. The reason defaults to `manual`. `env list --json` reports it as `hold` (`null` when unlocked). It is free text, not proof of ownership. `git worktree unlock <path>` clears it.
- `yrd env close` removes a clean environment. It refuses a held, dirty, locked, unregistered or out-of-root path. Submodule stores are kept. When the folder is already gone, it drops only that environment's registration.
- After close, one line counts retained directories and names `yrd env retained` for the full census. The census reads manifests without a size walk and reports live, expired, legacy, missing-`notCompared`, malformed and manifest-less stores. It names missing fields and absent roots explicitly.
- `retained --retire-expired` defaults to a dry run of at most 20 selected expired entries. Supply every managed estate root with repeated `--namespace`, and an external evidence directory with `--artifact-dir`. Legacy, missing-`notCompared`, malformed and manifest-less stores stay outside automatic selection; other entries still need every git-super retirement gate.
- Repeat `--borrower-namespace <path>` with `--retire-expired` to include additional borrower roots in both proofs. `.retired` ageing stays within the managed `--namespace` roots.
- Review the dry-run list before `--apply`; apply requires repeated `--entry <name>` options naming those exact direct children. An explicit list larger than `--limit` is refused in either mode, never shortened. Output preserves git-super's per-entry outcomes and reasons, scan and lease timings, and any completed deletions before a stop. A partial or timed-out operation exits nonzero; inspect evidence before retrying. Bulk deletion removes the manifest first, so an interrupted remainder appears as manifest-less and stays outside automatic selection. The batch call alone has a 1,200-second outer bound; other Git calls retain their ordinary bound.
- `close --dry-run` reads those admission checks and reports `admitted`, `checked` and `notChecked` (`--json` gives the machine view). It changes no refs or files and files no close request. Component custody, retention and the remote re-read remain unproved until the real close. With `--preserve`, it reports dirty entries without saving them.
- `close` also refuses while a submodule marked `private = true` in `.gitmodules` is checked out in the environment.
- In a superproject, `git super status`, `git super diff` and `git super push` work across submodule boundaries.
