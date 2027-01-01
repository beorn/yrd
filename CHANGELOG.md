# yrd Changelog

## Unreleased

- `yrd env close --dry-run` runs git-super's own dry run for an environment with components, so it refuses where the real
  close would, a `yrd` started without its launcher included. Before, it said yes and the close then refused (hh #47740).

- Yrd no longer counts SSH sessions (hh #49288): Git goes over HTTPS, and no round measured in December had any. In a round's `remote-calls` row
  `ssh_children` and the `refresh_*`, `derive_*`, `beyond_refresh_*`, `capture_*`, `ssh_split*` and `excluded_calls` fields are gone; remote calls by verb
  and by seam, their time and `unreadable` stay. Unreadable lines are counted there and no longer replace the row with a warning.
  `yrd submit` prints one line on its remote calls instead of two, and says "unknown" when nothing was recorded.

- A folder resting after a refused close stays at rest when a branch it wasn't opened for merges. Before, each start of the
  queue forgot that rest and tried the folder again (hh #49288).

- `yrd uri` keeps only `view`, which `km view yrd://…` runs (hh #35016). `resolve`, `read`, `list`, `watch` and `submit`
  are gone, no caller was found: use `yrd list`, `yrd watch` and `yrd submit` (hh #49288).

- `yrd drop --issue <id>` without a branch, `--local --release-checkout`, and the no-op flags `--apply` and `--submodules`
  are gone (hh #49313). `yrd drop <branch> --local --tip <commit>` drops one branch. For a branch a folder still has
  checked out, run `git switch --detach` in that folder first; unsaved files or a lock there still hold the branch. `--issue` beside a branch still names the issue the caller
  reviewed. The queue's round no longer serves release requests; a leftover request file is reported and left in place.
  `yrd drop <branch> --issue <id> --dry-run` is now refused: it passed the check before, and then really dropped.

- `yrd submit --verdict <message-id>` is the name of the option that names the reader's GO; `--cto-verdict` keeps working
  (hh #49313).

- A submit refused for an issue line that isn't one issue now names the commit that carries that line, also when an
  earlier commit names a good one (hh #49313).

- Closing an environment keeps its unused branch when the removal's certificate names no component store at all: in a
  repository with components, an empty list no longer counts as "everything compared" (hh #49313).

- A round must be handed the target's lists of protected paths, `publication-review-paths` and `verdict-paths`. Code that
  leaves one out no longer passes the type check; "the target declares none" is said with `undefined` (hh #49313).

- Git no longer deletes objects by itself in the stores the queue makes for itself (hh #48698). Its clean-up drops
  what no ref names after two weeks. The queue's clone, its status store and each component store are now cloned with
  `gc.pruneExpire=never`: Git still packs there, but keeps every object. A store made before doesn't get the setting by
  itself: set it there by hand, once.

- A target may let several readers approve its protected paths (hh #49313). The refusal of a change without a verdict no
  longer names the CTO but the readers the target's settings name. The host's verdict reader now gets the head's author
  also at a submit that touches no protected path, so it can refuse a GO from the change's own author there too. The
  unused "delegated" verdict is gone from the reader's answer and from the merge log.

- Yrd no longer asks a folder again and again to close when its own content refused it, and closing loses no commit
  (hh #49288). A folder kept for an ignored file or for unsaved changes was asked again at every start of the queue's
  service. Now the queue leaves it alone until its commit or branch changes, its branch ends or the queue's `derivable:`
  changes, at most for a day; an owner's own close always runs at once. A component that can't be read, or isn't on its
  main yet, never starts such a rest. The round's last line says how many rest and why, and each folder's line says until when. A
  process list that can't be read no longer uses up the three tries that count refused closes.
  A detached environment in a repository without `origin/main` closed even when its commit was on no branch, tag or
  archive name. Now it stays, and the refusal names the commit and the command that gives it a branch.
  A branch whose changes are on main under other commit numbers now also goes at an owner's close. In every route its own
  commit first keeps a name, `refs/yrd-local/<queue>/dropped/<branch>`, read back before the branch goes. If that name
  can't be written, the branch stays and the line says why. `yrd env close --dry-run` says the same as the real close.

- Closing an environment that nobody used takes its branch along (hh #31855). `yrd env open --issue` puts one empty
  commit on a new branch, which ties it to its issue, and that commit is never on main, so every such branch stayed for
  good. Now it goes when its own log shows nothing but that commit on top of a commit main has, the environment made no
  other commit, no component had one that nothing else holds, and no other checkout or hold has the branch. If any of that
  isn't so or can't be read, the branch stays. `yrd env close --dry-run` says which, and the close names the commit it
  removed.

- A withdrawal after the merge names the commit on main, and `yrd watch` knows a submit before the queue shows it
  (hh #49129). `yrd withdraw` used to name an event, which reads like a commit. Now it names the merge commit and says to
  submit a revert of it. When something else writes to the change in the same moment, it says so and asks to be run again.
  Right after a submit `yrd watch <branch>` said that nothing matched, or ended with the branch's earlier result, because
  the queue's own copy shows a change only after the round that took it in. Now `yrd watch` and `yrd list <branch>` print
  the request, its refusal too. A refusal stands until something newer is submitted, also when an older commit of the
  branch merges later. A watch whose filter matches nothing always exits 2, never 0.

- A submit or retire request that a dead round left behind no longer stops the queue when the same branch was asked for
  again (hh #48754). The older request ends as refused, replaced by the newer one; the log names both, and the round
  goes on.

- `yrd list` and `yrd watch` no longer read every archived change in full (hh #30637). A listing shows open changes and
  the endings of the last 24 hours, and chooses them by each history's last event. An archive entry didn't count as an
  ending there, so every archived history was read each time, up to 18,000 of them. Now the ending and its time come from
  the archive entry itself. When an entry lacks either, or gives it in any form but the archiver's own, the history is
  still read in full. `--all` reads everything, as before.

- A bare `yrd` that needs its host's launcher says what to run instead (hh #48129). Where a seat's own Git may not reach
  GitHub, or git-super is missing, every command ends with the same call through `tools/yrd-runtime.mjs`, its folder and
  arguments quoted, ready to paste. A refused read also names its remote, refs and folder, never the sign-in in an
  address. The advice that only `drop` had is gone. Where Yrd ships in a repository without that launcher, nothing is
  added.

- The issue store finds an issue whose file has moved, so Yrd asks it once (hh #47990). A comparison, a batch and a
  merge's closing trailer no longer ask again for the last part of a path. The store has to answer the path an issue
  left, as km does. A raw counts as naming no issue only when the store says `no item matches` for every word of it that
  can be an issue's name. With the new export `@yrd/cli/issue-sameness` a project can hold its own issue tool's words
  against this.

- A change found mid-merge is published only when this queue's own journal shows that it already tried to publish exactly
  that record (hh #48733). Otherwise it goes back to `verifying`, says why, and is composed and checked again: after a
  killed round, when the journal is gone or cannot be read, and when `yrd merge` names it. The queue used to decide by
  whether the process that wrote the round's journal was still there. New in
  [operations.md](docs/operations.md#where-things-are): who may write `refs/yrd/`.

- A finished issue gives its environment back (hh #33167, @cto 2026-12-23). The cleanup waited for the word `closed`, and
  km says `done`, so no finished km issue ever released one. On a branch, a commit that keeps its parent's files needs no
  publication any more: `yrd env open --issue` makes such a commit itself, and nobody pushes it. Without a branch
  everything stays as it was. Three new reasons keep an environment: its commits name another issue that isn't finished,
  they name none and the branch isn't the one it was opened with, or its change is still open in the queue. With the new
  export `@yrd/cli/env-issue-state` a project can hold its own issue tool's words against this.

- A declaration can name a `key-check:`, one command that looks for keys in every submit before the queue pushes anything
  of it (hh #48128). `pre-submit:` can't promise that: it runs with the author and is skipped when the submit is typed
  somewhere else or files are open. An older queue refuses the new word, so a queue switches first and the declaration
  follows.

- A component store the queue doesn't have yet is always cloned from the component's own remote (hh #48128). It used to be
  cloned from the author's checkout when that had the commit, and then the author's own main stood in the store as the
  remote's.

- `yrd issues state` can end an issue, only with `--reason=<text>` (hh #45602). `issues.yml` names, under
  `state.endings`, the command that ends an issue in each closing state; it must take `<reason>`. Without `endings`
  nothing changes.

- When a component's own queue merges while a round publishes, the change goes back and is judged again, also when the
  component's commit has no retention ref on its remote yet (hh #48045). The line used to stop there until a person
  resumed it, because git-super sends that ref in the branch's atomic push and Yrd took its refusal for a second fault.

- Eleven settings that no queue used are gone (hh #47872): `admission`, `environments`, `teardown`, `ignore`,
  `archive-after` and `revert-guard`; in a check `scripts`, `programRoot`, `long` and `omitCheckoutDirectories`; in a
  notice `tree`. A round and `yrd check` refuse a declaration that still has one. Commands that only address a queue
  (`submit`, `list`, `env open`, `env close`) name a leftover top-level key, `scripts` or `omitCheckoutDirectories` and go
  on, so an older branch can still be submitted. What is different now:
  - A check runs the change's own copy of its script. Only `.yrd.yml` itself comes from the queue branch
    (@cto 2026-12-23, hh #23183). Nothing sets `YRD_PROGRAM_ROOT` or `YRD_ADMISSION_*` any more.
  - `yrd env close` runs nothing of the project's before it removes an environment, and `yrd env open --full` is gone:
    every environment is a full checkout.
  - The search for reverted paths still runs and still warns. It can no longer refuse a change.
  - In `--json`, `yrd submit` has no `admission`, `yrd check` no `materializations` and `yrd env close` no `teardown`; its
    stage `teardown` is now `recheck`.
  - `@yrd/queue-core` no longer exports `programRootCheck`, `holdQueueNotifyTree`, `assertPlainEventQueueConfig`,
    `resolveRemote`, `AdmissionOutcome` and `AdmissionVerdict`.

- A merge whose issues Yrd can never close, because its closing line has no colon or names no issue the store knows, is no
  longer tried again at every start of the queue once Yrd has given up on it (hh #48160). `yrd queue list` goes on naming
  it. A close that failed for a cause that can pass, such as a stopped km or an issue that moved meanwhile, is tried again
  at a start as before.

- When git-super can't make a worktree, `yrd check` and the queue show git-super's own reason and remedy (hh #47804).
  They used to show its last progress line, such as a wait for a lock, and to advise putting git-super on PATH, where Yrd
  never looks. Only when another operation held the writer lock for the whole wait do they say to run the same command
  again. `gitSuperRefusal` reads that reason for this message and for `yrd env close`.

- `yrd submit` and its `--dry-run` refuse an issue line that the queue would refuse (hh #47868, @cto 2026-12-23): two
  issues in one commit, more than one id in a trailer, or an `--issue` that no commit names. They used to say
  "requested", and the queue refused seconds later, 46 times in 17 days; each cost a new head and with it a new review.
  The check is the queue's own function, so the words are the same. Without a local queue branch submit says that it did
  not check. Where the queue may know better, submit prints the refusal as a warning and goes on: this host has no queue
  clone, one of the commits it judged has already landed, or the issue store gives no answer.

- `yrd env open` asks for less and says more (hh #47386). Its commit may be shortened to seven digits or more, if only one
  commit here begins with them. A commit without `--expires` is refused by the name of that one flag, and a commit beside
  `--issue` by the two calls that work. A branch pushed here from another repository, which shares no commit with main, no
  longer stops the opens of all the issues its history names: it is passed over by name. Only an open that would take its
  very name is refused, or one for an issue it names while it hides another branch that origin holds under that name.

- The first line of `yrd queue show <branch>` says where the branch stands (hh #47386): merged, failed, checking, or a
  submit that waits. How old this computer's copy is, and the submit request, come after it. The request stands first only
  while the newest change in that copy doesn't show it yet.

- A submit refused by one of its checks says when it shows only the end of the check's output (hh #47386): "the last 20 of
  68 lines; the command below shows them all". It used to begin in the middle, and an author repaired two findings of nine.

- An environment whose folder is gone loses only its own registration (hh #24504). The queue's cleanup used to run
  `git worktree prune`, which drops every registration in the repository whose folder is missing, also of one that was
  only moved, and deletes the submodule stores inside them with commits that were never pushed. It now copies the one
  environment's stores to `retained-modules` first and touches nothing else. `yrd env close` on such a path does the
  same instead of refusing with the advice to run that command.

- A submit no longer saves its trial merge (hh #47650, @cto 2026-12-22). It used to keep the merge it tried, and every
  component merge inside it, under `refs/yrd/preview/*` in the author's and the components' stores until a later submit
  or `yrd env close` swept them; no command read them again. The trial merge now leaves no ref and an environment's close
  has nothing to sweep. In `yrd submit --json` a component merge that only the trial made says
  `composed-not-retained`: the queue makes its own when it lands the change. Old refs stay where they are, harmless, until
  someone deletes them.

- `yrd watch` no longer opens a full-screen view (hh #47823). In a terminal it redraws the list every 5 seconds, and with
  a filter it still ends with that change's result: 0 merged, 1 failed, 2 stuck. Gone with the view: its keys, the
  opened change with its tabs, diff and command output, the STATS box, several queues on one screen, and the options
  `interactive` and `watchSource` of `coreQueueCommand`. One change's events and checks are in
  `yrd queue show <branch>` (`--json` adds every step a run took), the numbers in `yrd queue stats`.

- An environment keeps no refs of its own any more (hh #47649, @cto 2026-12-22). `yrd env open` used to write one ref per
  commit it stands on into every component store (`refs/yrd/env/*`), and a close moved them to
  `refs/yrd/retained-custody/*`; every open and close walked all of them. They guarded only against Git pruning, so
  `env open` now switches that off instead: it sets `gc.pruneExpire=never` in the Git config of each store it borrows
  from, once and for good, and says so. Whoever turns pruning on there must first count who borrows from the store. Gone with the refs: the sweep, a close
  that stopped with `custody-not-moved`, the ORPHAN lines of `env retained`, the package export
  `@yrd/cli/env-custody-ref`, and the automatic repair of a half-removed environment. The sweep caused the ones we saw;
  Git stopping partway could still leave one, and `env close` then says what is left and how to finish. When `env open`
  reuses a branch it now names the newest commit of the branch's own, with its author and date. Old refs stay where they
  are, harmless, until someone deletes them.

- A `yrd issues view` asks its one question again, and only that (@cto 2026-12-20): its answer carried the computed
  `in_progress` columns although no caller printed them, so each view also read the whole environment inventory (a
  walk of every worktree) and ran the project's `list-page-serve` provider (km's whole list and activity), then waited
  for both — on the live service 2.2-3.3 s, once 5.2 s, where `bd show` needs 0.3 s. The columns stay on `list` and
  `list-page`, which show them; a view starts exactly one provider process and no worktree walk.

- A queue round can land a checked train of up to four changes by default (hh #39636). Each passing change keeps its own merge commit, lease and receipt. The first failure gets its own result and the suffix keeps its position. In the hh-dev baseline, merging rounds averaged 1.01 changes and submit-to-merge took 12.7 minutes at p50 and 41.5 minutes at p95.

- A `#` before an issue key is notation, not a different issue (hh 38903): `yrd submit` answered `34127` and
  `#34127` as two conflicting bindings whenever the project's declared `resolve` verb did not answer, so a provider
  that was down, slow or absent refused a branch over punctuation. One leading `#` on an otherwise byte-equal key is
  now the same issue before `resolve` is asked; `##34127`, `hh#34127` and every other differing spelling still go to
  the provider exactly as before (@cto 2026-11-27 refines ruling 26852baa).

- A captured git invocation keeps its raw output files only when they can be needed (hh 38654, @cto 2026-11-25): a
  cleanly finished plumbing query (`rev-parse`, `ls-tree`, `ls-files`, `cat-file`, `config`, `merge-base`, ref and
  diff listings) writes no `*.stdout.bin`/`*.stderr.bin` at all, and its journal row carries the argv, exit, duration
  and byte count instead. `yrd runs` says "output not kept (succeeded, plumbing)" rather than showing an empty pane.
  Failures, non-plumbing commands (push, fetch, merge, commit, worktree, clean, or anything unrecognised) and any
  truncated or unsettled invocation keep every byte, exactly as before, so older captures still open unchanged.

- Round-output retention (the raw `logs/q-*` trees) windows at two days, down from seven (hh 38654,
  @cto 2026-11-25): the measured hh-dev stream is 27-45 GiB a day, so seven days held 113 GiB of raw output whose
  panel nobody reads after a merge. Journals are still never removed, and now gzip at seven days independently of
  the round window, so "why did this merge?" stays readable.

- Round-output retention (the raw `logs/q-*` trees) windows at seven days again, down from fourteen (hh 34127,
  @chief 2026-11-23). Journals stay compressed, never removed, at the same seven days.

- `yrd queue list`, `yrd watch`, `yrd queue show` and `yrd queue stats` emit `schemaVersion: 2`. Published
  queue facts move under `published` (`changes`, `stopped`, `pause`, `overrides`, `runner`), while this
  machine's own journal read and runner read become `Local<T>` values — `execution` and `localRunner` — that
  answer `local: false` with a reason instead of an empty row set or a zero count. Published change rows drop
  the journal-only fields (`result`, `log`, `incident`, `diagnostics`, `malformed`, `base`, `live`), and stats
  move `total`/`groups` under a required root `executionStats: Local<...>`. The root `changes`, `journal`,
  `runner`, `total` and `groups` slots are gone with no alias, so a reader that still expects them fails by
  name instead of rendering absence as zero. `yrd-queue-core` exports the contract as `SCHEMA_VERSION`,
  `PublishedChange`, `Execution`, `executionOf` and `executionAnswer`; the shared queue reader and the PM
  metrics parser refuse a `schemaVersion: 1` document (28522, ADR-0033).

- Explicit `yrd drop --retire` can retire a merged branch's unkept exact head when its
  generated origin archive already exists for the same actor and UTC date. A `retained`
  event keeps that commit before branch removal, preserving the original merged ending
  even if deletion fails. Hot and cold histories use the same operation; retry reuses
  retained custody. Clients must support the `retained` event before using this writer
  (30432).

- `Incident` keeps required `code` and `subject`, makes `via`, `evidence` and `next`
  optional, and removes diagnostic `owner`. Existing renderers put the subject first.
  New `incidentIn` decodes stored rows as `none`, `incident` or `malformed`; both
  journal and run-summary readers use it. Historical owner fields remain readable
  without rewriting records; actor routing and health documents are unchanged.

- `YrdCliIO.localBranchProtections` is now required and accepts a reader or explicit `null` for a standalone repository. Omitted wiring fails with a named error; ordinary standalone cleanup retains its previous behavior, while retained-checkout release requires the reader. `runYrdExecutable` also requires an explicit host argument; shipped standalone bins pass `localBranchProtections: null` (29648).

- `QueueRunOutcome` loses its `checkedWaiting` field and the two readers that consulted it
  (`sleepAfter` and environment cleanup). The field was hardcoded `0` — a round returns on its
  first merge, so no checked change can wait behind it — so the sleep test's impossible
  "checked changes wait" case and the README's pre-migration walk wording go with it (28943).

- The revert guard's S2 reverted-path walk is bounded at the change's divergence base: a branch that
  deletes lines an earlier merged change added, with no target advance on that path since the base,
  is its own deliberate change and no longer raises a reverted-paths warning. A candidate pin that
  already contains the target pin keeps the complete history, so a real revert of a target advance after
  the base still warns (28557). The default reads complete raw first-parent history with no commit window;
  explicitly bounded diagnostic reads still report any unread history as incomplete (30438).

- Queue environment cleanup files a close request when a bound change merges, then consumes it in the same
  round (`direct-admission`, ancestry not required). Dropped issues join closed ones as sweep-ended; unique
  HEAD still keeps the environment. Incomplete-census consume still refuses and retires (21122).

- `yrd env open` pins the caller's declared seat identity into every submodule it materialized, not only the
  environment root. A submodule is its own repository, so the root's `config.worktree` never reached it and a
  commit there fell through to the shared `~/.gitconfig` identity — this fleet's operator — attributing the
  seat's own commits to the operator (27403).

- Dead declaration readers `hintsIn`, `parseTarget`, and `declarationHere` are removed; `.yrd.yml` `target:` key is refused with remedy pointing to `--queue` or the origin head (26256).

- Queue-authored missing-branch cancellations now send a `cancelled` notice with a durable receipt. `cancelled` is a supported notify ending and joins the defaults; explicit drop and withdraw stay silent (25541).
- Queue runs confirm an apparently deleted submitted branch with an exact remote ref read after fetching the queue. An incomplete broad listing no longer withdraws a live legacy change or cancels a live event change. Failed confirmation and a just-opened absent branch leave the change open, skip its work, and appear in the round journal (25541).
- `yrd-queue-core` reads a validated event queue and its change histories concurrently for listings, retaining the separate ref scopes and complete chain folds (25203).
- `yrd-cli` uses the combined queue/change read for `yrd list`, while keeping its fresh ref fence before rendering (25203).

- Queue-run failure exit 1 is exported as `QUEUE_RUN_FAILED_EXIT` and used by the failure paths.

- `hab.projects.ts` no longer declares `TRIBE_NAME` for the `yrd` service: hab scrubs every caller identity name
  at launch, a declared one included, so it never reached the process. The queue's notices speak as the service's
  name through the root's `tools/yrd-notify.ts`, which registers its own service launch under `HAB_SERVICE_NAME`
  (25478).
- `yrd queue up` answers its termination signal with one last health document: `absent`/`stopped`, no deadline,
  and `facts.serviceStopped: {by, reason, since}` read from the supervisor's intent file (`HAB_UNIT_INTENT_FILE`,
  verb `stop` only), then dies of the signal as before. The watch reads it as "stopped by X since T: reason"; a
  document left by a SIGKILL or a crash reads "stopped outside a graceful stop since T; hab ps <unit> has the
  supervisor's record". Every running document carries `facts.serviceStarted`, from a `start` intent or the
  default reason "started" (25430).
- `readUnitIntent("stop")` accepts a stop intent only when its `at` is at or after the reader's own process start
  (`writer.startedAt`), protecting against reading a previous stop's record left by a reasonless start. A missing,
  unparseable, or stale `at` records "no stop reason was recorded" without falling back to `now` (@cto 16ab7d00,
  25430 fix-forward).
- `readUnitIntent("start")` checks the start intent against the process start time (`writer.startedAt`) and its
  stated freshness bound (`record.freshnessSeconds`, default 60s); a respawn without a fresh intent reads as no
  intent, attributing the runner to plain "started" (@cto 186400e1, 25502).
