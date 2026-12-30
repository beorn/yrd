# Running the queue

How the queue behaves while it runs: rounds, stops, stalls, health, where it keeps things, and its history. The [README](../README.md) has the overview.

## One round at a time

Every round in a queue's work directory takes that directory's round lock first, whether it comes from the service, `yrd queue run` or `yrd merge`.

An automatic round selects up to the configured `train` width (four by default, with no smaller ceiling). It composes changes in queue order, keeps individual submit checks, and runs merge checks once on the combined tip. A green batch advances the target and publishes all its change receipts in one leased write under the existing round lock. Each change keeps its own merge commit and notification. If a merge check fails on the combined tip, the change that breaks it lands or fails by itself, after the others; [config.md](config.md) says how under `train`.

Where changes are judged one by one, a later one is recomposed on the latest passing target after an earlier failure. A pause or a stale publication lease leaves the checked batch unlanded. Changes under the protected publication scope and changes carrying a CTO verdict run alone.

- A second round waits for the first to end and names the process it waits on. Past ten minutes, a foreground command says so once more.
- The service stays healthy while it waits; its health document names the holder and when the wait began.
- The lock is a kernel `flock` on `round.lock`. Nothing takes it over: it passes when its holder releases it or exits.

## How a failure is judged

- A check that exits non-zero fails the change. It is the submitter's to fix and submit again.
- If the queue moved a gitlink while preparing the merge, it also runs that phase's checks on the queue branch with the same gitlink moves but without the change's own content. If that base passes, the failure is the change's. If it fails or cannot be judged, the change is stuck.
- Crashes, missing scripts, timeouts, a check that exits 2, and unreachable submodule remotes also make a change stuck.
- A stuck caused by the remote (a setup that could not fetch, a submodule remote that did not answer) is retried once inside the round before it is recorded. Its record then carries `Retried: 1`.
- A merge commit carries `Change: <branch>@<sha>`, `Merged-By: yrd queue main [<run id>]` and, when the change recorded one, `Submitter: <seat>`; it is authored and committed as `yrd` (never the host unit the queue process runs under).

## Setup once, not every pass

Status: built (yrd `3217af855`, hardened by `42b91709d` and `8ec76c0cc`, 2026-12-06).

- A pooled check tree keeps its `node_modules`. The install runs only when the change's own install inputs moved (`bun.lock` or a `package.json`), read from the same "installs changed" diff the submit phase uses.
- A target that declares `dev-env: nix` gets one Nix dev environment for its setup and every check, instead of one `nix develop` per line. `nix print-dev-env` is cached under a key of `flake.lock` plus every tracked `*.nix` file, written whole or not at all, and rooted against Nix garbage collection. The cache is `$HOME/.cache/yrd/dev-env`; an entry unused for 7 days is removed.
- A failed evaluation is never cached and never falls back to the bare PATH: the line exits non-zero with Nix's own error in its log.
- Known limit: a devShell that reads other files from the tree would go stale on a change to them.

## A fix for a broken main goes first

Status: the mark and its place in a round's order are built (yrd `a42ae1491`, hardened by `fb16bb622` and `59a03a27f`, 2026-12-06). Its place at the head of a predicted main is target, phase 1, not yet built.

- `yrd queue mark <branch> --head <sha> --fixes-main "<the red or outage it cures>"` marks one change. The next round takes it first among the waiting changes; a round already running finishes first.
- Any seat may mark. The seat is self-declared (`--submitter` or the launch identity), so the journal line naming it is the audit record, not an access control (#43911 removed the `fixes-main-markers` allowlist, which only ever added a refusal).
- At most one mark stands at a time. A second is refused, naming the first. The mark is bound to the exact head: a new head clears it, and so does withdrawing that head (`yrd withdraw`). A mark whose head never enters the line expires after 2 hours.
- It is not a priority lane. It is only for a main that is broken: a red, a Worker that will not boot, a failed deploy.
- `yrd queue mark` with no branch shows the standing mark; `--clear` withdraws it.

## Paths that need a review verdict

A target can require the host reviewer's verdict before a change is published. Its `.yrd.yml` names the paths in two lists of root-relative glob patterns:

- `publication-review-paths`: a change touching one needs the verdict and lands alone, in a round of its own. Use it for what cannot be undone, such as a migration.
- `verdict-paths`: a change touching one needs the same verdict but may land in a batch with others. Use it when every change needs a verdict (`["**"]`), so the requirement does not cost the batch.

A change that carries a verdict also lands alone, whatever it touches, unless the target declares `verdict-paths`. Where every change needs a verdict, that rule would otherwise undo the batch.

For both, `yrd submit` refuses a change that touches a listed path without `--cto-verdict <message id>`, and files nothing. The round reads the verdict again just before it publishes: the verdict must be a GO naming the submitted head, or a head proven equivalent, and a later NO-GO revokes it. A refused change ends `failed`, with the reason. In a batch, each member's own verdict is read after the checks and before anything is published; if one is refused, the round lands the members ahead of it one at a time, fails that one by name, and leaves the rest for the next round.

## Deferral causes come down to the real ones

Status: target, phase 2, not yet built. Two parts of it already hold (below).

- Today a change that touches a publication-review path, or carries a reader's verdict, takes a round to itself, and the changes behind it wait for the next round. The target is that it still lands alone but no longer stops the changes behind it from being checked.
- Every other deferral is to be either a red or a case a measurement shows is still needed. A reason that never fires is deleted.
- Already built (queue phase 0): a change that cannot be prepared, or that fails a check of its own, leaves the round; the changes before and behind it go on as one batch, never one by one.

## A stopped line

A stopped queue does no automatic checking or merging, and `yrd queue up` stays up. A stop always has a cause, and no timer ever lifts one.

- **Operator stop.** `yrd queue pause --reason <text>`. Only `yrd queue resume` lifts it.
- **Stuck stop.** A stuck change stops the line by itself, naming that change. It lifts when the change leaves the line (withdrawn or merged), or when `yrd queue resume` follows a repair. While it stands, the health probe reports unhealthy, with the stuck record's cures.
- **Maintenance stop.** `yrd queue pause --maintenance <reason>` closes admission. The queue archives a local submit request as refused, naming who stopped admission, why, when, and the instruction to submit after resume. Local `submit --dry-run` does not inspect queue state.
- Operator and stuck stops still accept local requests; the queue admits them and reports the stop while the change waits.
- `yrd queue list --json` carries `stopped: {cause, change, by, since}`, or `null` while the line runs.
- An explicit `yrd queue run` works on a stopped line and leaves the stop in place.
- `yrd merge <branch>` merges on a stopped line too. Once it has merged, the stuck change is judged once more on the new queue branch; if it passes, it merges and the stop lifts.
- A leftover pause ref from an older queue format is refused with its exact ID and the command that deletes it.

## A stalled line

While a round is open, its current step has a deadline: a check's own timeout (30 minutes by default), or 30 minutes for any other step, which is only reported, never cancelled.

- The service and health reader report `queue-line-stalled` only after the deadline plus three beats (the runner's heartbeat interval, below).
- A whole-round deadline also catches a round whose steps are each on time but whose total runs over.
- With no round open, waiting changes that nobody judged for `health.stallAfter` (default 45 minutes) count as stalled. After ten minutes, `slow` is set first. A paused line never pages from this clock.
- `service-health.json` carries the runner claim under `facts.runnerClaim`, the current step under `facts.runnerPhase`, and the deadline, waiting count, oldest waiting change, last judgement and `roundOpen` in `facts.flow`.
- A `stallAfter` that is not a duration, or is under ten minutes, is refused when the config loads.

## Runner health

Every `yrd list --json` document has a top-level `runner: { state, service }`, even when the filter matches no changes.

- `state` is one of `idle`, `provisioning`, `checking`, `merging`, `deprovisioning`, `stuck`, `paused`, `silent`, `stopped` or `unpublished` (status unavailable; the terminal page may draw `?`).
- `service.kind` is `beating`, `absent`, `stopped`, `unknown` or `unreadable`. Every kind except `beating` has a `why`. Use `service.kind` to decide whether a service is running; a hand run can leave `state: "idle"` with no service.
- Renaming one of these words changes the JSON contract.

**The published claim.** The runner also publishes its health as a commit on `refs/yrd/<queue>/runner` at the remote, so any machine can read it. `runner.published` reports it:

- `signal` is `fresh`, `silent`, `absent`, `not-fetched` or `unreadable`; every signal except `fresh` and `silent` has a `why`.
- A readable claim carries the trailers `Runner`, `Started`, `At`, `Beat`, `State`, optional `Holding`, and `Since`. A bounded state adds `Deadline`. A known round plan adds `Due`, `Round` and `Candidates`. Linux runners add `Boot`, `PidNamespace` and `StartTick`.
- Writers only append new trailers at the end. Readers keep unknown trailers they find at the end and list them under `unjudgedTrailers`; they never affect a verdict.
- `phase` and `round` are each `within`, `overdue`, `unavailable`, `unbounded` or `unreadable`. `overdue` means past the deadline (or `Due`) plus three beats.
- `Beat` is the heartbeat interval in milliseconds, at least 30000. A claim is silent after three beats. An `At` more than 30 seconds in the reader's future is unreadable (clock skew).
- The runner writes a new parentless commit at every transition and heartbeat, leasing the old tip. A stopped claim frees the ref. A different live runner stops a new one with `runner-conflict`.
- The published claim only reports; it never changes queue facts or admission.

**Replacing a runner.** On Linux, a new runner takes over at once when it proves the old process is dead: same boot and PID namespace, and the recorded PID is gone or has a different start time. Otherwise it waits until the old claim goes silent, says why, and runs no round until it holds the claim. It refuses to start while the old runner is proven live or has a recent heartbeat on another host. Other platforms always wait.

## Submodule notices

When the submodule tool supports it, every round and every list or watch asks it for the current state of the child repositories. Plain Git reports this as not configured. A changed reading or an unavailable tool defers candidate work; an invalid reading ends the command with exit 2. Notify entries can subscribe with `on: [observed]` ([config.md](config.md#notifications)).

## Direct pushes in detail

Every round walks the queue branch since the queue's first record and reports each commit it did not make as a `merged-direct` record, with every gitlink it moved. The change at the front is checked again on the new base, and a push the queue was about to make onto the old base is refused by its own `--force-with-lease`. A submitted change whose head reaches the queue branch by a direct push still reads as merged, with `Merged-By: direct`.

## Where things are

**In the repository** (on the remote, and in clones that fetch these refs):

- `refs/yrd/<queue>/changes/<branch>`: each branch's history of events.
- `refs/yrd-archive/<queue>/<branch>`: the same, after archiving.
- `refs/yrd/<queue>/queue`: the queue's own record. `refs/yrd/<queue>/pause`: its pause.
- `<queue>` is encoded, so `release/stable` becomes `release%2Fstable`.

**Who may write these.** Everybody who can push to the repository. GitHub's branch protection covers `refs/heads/` only, so it does not guard them. The queue therefore takes a change's history as what somebody asked for, not as proof that it was checked. A change it finds mid-merge is published only when this queue's own journal (on the machine that runs it, see below) shows that it already tried to publish exactly that record. In every other case the change goes back to `verifying` with the reason, and its submitted commit is composed and checked again: after a round that was killed, when the journal is gone or cannot be read, and also when `yrd merge` names the change.

The submitter writes a local request into the queue's request directory, naming its author checkout and exact branch head. The queue must be able to read that checkout and its component stores. Under its round lock it imports those exact objects, runs the declaration's [`key-check:`](config.md) if there is one, publishes the child commits, runs admission, and publishes the change. It then works in fresh checkouts and pushes merges back.

`yrd submit <branch>` says `submit requested locally (request <id>)`; this is not an admission receipt. Keep the author checkout and its heads until the queue consumes the request. Missing objects, deleted paths and changed heads are refused by name. Requests and their outcomes use the existing `state/yrd/withdraw-requests` lifecycle beside withdrawal requests. A refused request emits `submit-refused` to the target's `notify:` entries on `failed` or `submit-refused` (each hears it once; with neither, only the queue's stderr names it), with its submitter, request identity, reason and durable receipt path. A delivery that fails goes into the notify journal, and the next notify drain sends it again. It never emits an admitted change's `failed` ending. A standing withdrawal takes precedence.

Submit refuses a repository whose queue has never run a round: when the queue directory holds neither a round lock nor a service health document, it exits non-zero with `has no queue: no Yrd round has ever run for it`, names both missing files, and writes nothing, the queue directory included. Such a repository does not land through Yrd. When the last round or health write is more than five minutes old, submit accepts the request and says on stderr how long ago that was, because a service that is down still reads the request when it comes back.

`--dry-run` makes the same local checks, the issue line and the has-no-queue check among them, and writes no request. `--prepare` and `--gitlink` are removed: commit the gitlink locally with GitSuper, then submit its branch. The queue imports and publishes unpublished child commits. `yrd merge` requires an admitted change; it no longer submits a local draft.

**Local submit and queue startup** use the local `yrd.workdir` declared by the main checkout of the repository the installed Yrd ships in (the outermost superproject when Yrd is a submodule). Set it explicitly with `git -C <service-repository> config --local yrd.workdir <directory>`. A missing declaration refuses with that setup command. A caller's `YRD_WORKDIR`, `--workdir`, or `yrd.workdir` may match that directory, but a different directory refuses before a request or clone is written. Startup never writes the declaration. This keeps local requests in the directory their consumer reads.

**Other queue readers** retain workdir selection: `YRD_WORKDIR`, else the current repository's `git config yrd.workdir`, else the installed Yrd main checkout's declaration, otherwise `$XDG_STATE_HOME/yrd` (default `~/.local/state/yrd`). An ssh address (`git@host:owner/repo.git`, `ssh://git@host/owner/repo.git`) is the same queue, at the same root, as its `https://host/owner/repo.git` twin. `yrd queue health` computes this path and reads one file there; it never clones, and an absent document names the root and where it came from. Each queue gets `<host>/<repository-path>~<encoded-queue>` under it; a repository on the local disk uses `local/<absolute-path-without-leading-slash>~<encoded-queue>`.

```
~/.local/state/yrd/github.com/example/app~main/
  repo/                                          the queue's own clone; .yrd.yml is read from the queue branch
  worktrees/<run id>/[compose/]<phase>/<sha>/    temporary checkouts for composing and checking
  checks/<change>/<run id>/<phase>/<name>.log    check logs (run id: the round's start time; phase: submit or merge, or intake for a key-check, which has an id of its own)
  logs/<run id>.jsonl                            the round's journal: one line when each check starts and one when it ends
  round.lock                                     the round lock; its body names the holder
  tmp/                                           TMPDIR for checks
```

`yrd check` and `yrd env` use the current repository and `git config yrd.workdir`, otherwise `<git-common-dir>/yrd`. Environments live at `<workdir>/environments/<sha-prefix>-<run id>/`, with setup logs under `<workdir>/logs/environments/<name>/`. Branch environments opened with `--bay` live under `.bays`. Closing an environment also deletes its local branch when main has that exact commit, or when the environment never made a commit but the empty one that `yrd env open --issue` binds its branch with, and no component had a commit that nothing else holds; `yrd env close <path> --dry-run` says which.

## History and archiving

Each branch's history is a chain of events, one commit each, with typed trailers. The queue works out every state from these events; it never stores a status row. List, show and history reads find both live and archived histories; the same history in both places is an error.

Old ended histories can be moved out of the live namespace by hand:

```console
$ yrd queue archive --queue main --min-age 30 --state merged --limit 200 --dry-run --json
$ yrd queue archive --queue main --min-age 30 --state merged --limit 200 --json
```

- Only merged or cancelled histories qualify, at least seven days after they ended. `--min-age` is in whole days, at least seven. `--state` picks merged or cancelled (default both). `--limit` caps the count; without it there is no cap.
- The preview and the real run select the same refs: filter by state and age, oldest ending first, then the limit.
- Each history gets an `archived` event, then one atomic remote update creates the archive ref and deletes the live one. A conflict stops the pass; a remote without atomic push support is refused.
- After each move, the remote is read back. A mismatch stops with `archive-custody-readback` and exit 2; tell the queue owner the error and the ref pair before continuing.
- Archiving keeps history and does not reduce the total number of refs. Each round also archives by itself, as its last step: at most 50 histories that ended at least seven days ago.
- Submitting a new head on an archived branch brings its history back to live. Resubmitting the same merged head is still refused.

## Exit codes in detail

- `yrd queue up` does not exit on a stuck change; it holds the stopped line. It exits 2 only when no round can run: the config is gone or unreadable, Yrd's own gitlink is missing, or a round could not read its queue at all.
- It exits 0 when the gitlink of Yrd itself moved in a superproject that vendors Yrd. A supervisor set to restart it then starts the new version. That is the only way the queue moves to a new Yrd.
- A command that cannot run (no queue here, a config it cannot read) exits 2. A signal, or an error nobody caught, counts as stuck.

## Repository hooks

The queue's own Git operations never run repository hooks; put checks in `.yrd.yml`. The reason is in [development.md](development.md#why-the-queue-skips-repository-hooks).

## GitHub queue credentials

A queue launcher can set `YRD_GITHUB_CREDENTIAL_HELPER` to one standard Git
credential-helper command. The helper receives Git's operation and credential
request, including the exact repository path (`credential.useHttpPath=true`).
The helper owns credential acquisition and repository scope. Yrd reads no token
or key and writes no credential file.

When this setting is present, Yrd rebuilds its Git environment from a fixed
transport policy. It removes inherited Git configuration, GitHub token variables
and SSH agent access, resets credential helpers and HTTP authorization headers,
disables prompts and SSH, and rewrites GitHub SSH URLs to HTTPS. An unavailable
helper fails the Git operation; there is no inherited credential fallback.
An empty or multiline helper setting is refused before spawning Git.

Before using a queue-owned store, Yrd removes inherited local credential and
HTTP-header settings and strips credentials from transport URLs. A failed cure
refuses the operation. Author stores are read-only: unsafe auth configuration
refuses the affected cleanup proof and preserves that branch. Each cure or
refusal reports the repository, a redacted key name and outcome, never the value.
Hosts can route these typed reports through `YrdCliIO.reportGitAuthCure`; without
a host callback, Yrd writes the safe diagnostic to stderr.

Without this setting, Yrd retains its ordinary configured Git transport. The
launcher must set it on a queue that requires this credential boundary. Checks
and submitted changes do not choose the queue's helper.
