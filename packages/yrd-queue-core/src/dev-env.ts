/**
 * `dev-env: nix` (queue-30s phase 0(c), @cto 13ab61c1): the target's setup and every check run inside ONE cached
 * Nix dev environment instead of each line starting its own `nix develop` (measured on hab1, 2026-12-06: 1.7 to
 * 2.8 s per `nix develop`, four per Hightea round; sourcing a cached `nix print-dev-env` takes 0.01 s).
 *
 * The wrap is applied where the declaration is read (config.ts), so every runner of a `run:` line — the event
 * queue, `yrd check`, a notify dispatch — gets the same environment with nothing threaded through it.
 *
 * Each wrapped line, in the tree it runs in:
 * - keys the environment by `flake.lock` plus the blob id of every tracked `*.nix` file, so a change to any of
 *   them is a new environment and a later `./import` needs no inputs list;
 * - on a miss, writes `nix print-dev-env`'s output whole or not at all. A failed evaluation exits non-zero with
 *   Nix's own stderr in the line's log, so the setup or check fails loudly and is attributed exactly as any setup
 *   failure is. It never falls back to the bare PATH;
 * - writes it with `--profile <key>.profile`, a Nix garbage-collector root, so a collection never deletes the store
 *   paths the cached script points at. A hit whose profile link no longer resolves is a miss (@cto e75ff022);
 * - marks the entry used, and on a miss removes entries nobody used for 7 days, each script with its profile link;
 * - runs the original line under bash with the entry sourced (its script is bash: `declare`, `${!name}`).
 *
 * The cache lives under `$HOME/.cache/yrd/dev-env`, not a queue workdir: the wrap is made when the declaration is
 * read, where no workdir is known, and one cache serves every runner on the host. HOME is in every check's built
 * environment.
 *
 * Known limit: the key covers `flake.lock` and the tracked `*.nix` files only. A devShell that reads other files
 * from the tree (`src = ./.`) would go stale on a change to them; ours read none.
 */

/** The one value `dev-env:` takes today. */
export type DevEnv = "nix"

/** A POSIX single-quoted literal: the text, exactly, as one shell word. */
function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

/** Read `.yrd.yml`'s `dev-env:`. Absent means today's behaviour; anything but `nix` refuses by name. */
export function readDevEnv(value: unknown): DevEnv | undefined {
  if (value === undefined) return undefined
  if (value === "nix") return "nix"
  throw new Error(`.yrd.yml dev-env: the one supported value is "nix"; received ${JSON.stringify(value)}`)
}

/** One declared `run:` line, wrapped to run inside the cached Nix dev environment of the tree it runs in. */
export function inNixDevEnv(run: string): string {
  return [
    "set -e",
    'dir="${XDG_CACHE_HOME:-$HOME/.cache}/yrd/dev-env"',
    "inputs=$(git ls-files -s -- flake.lock ':(glob)**/*.nix')",
    "printf '%s\\n' \"$inputs\" | grep -qE '[[:space:]]flake\\.nix$' || {",
    '  echo "yrd: dev-env: nix is declared, but this tree tracks no flake.nix" >&2',
    "  exit 2",
    "}",
    "key=$(printf '%s\\n' \"$inputs\" | sha256sum | cut -c1-32)",
    'entry="$dir/$key.sh"',
    'profile="$dir/$key.profile"',
    "build() {",
    '  mkdir -p "$dir"',
    '  partial="$entry.$$.partial"',
    "  trap 'rm -f \"$partial\"' EXIT",
    '  nix print-dev-env --profile "$profile" > "$partial"',
    '  mv "$partial" "$entry"',
    "  trap - EXIT",
    // A profile is a link plus its numbered generation links (`<key>.profile-1-link`); all go with their script.
    "  find \"$dir\" -maxdepth 1 -name '*.sh' -mtime +7 | while IFS= read -r old; do",
    '    rm -f "$old" "${old%.sh}.profile" "${old%.sh}".profile-*-link',
    "  done",
    "}",
    // `-e` follows the link: a profile that is gone, or whose store path a collection removed, makes this a miss.
    'if [ ! -s "$entry" ] || [ ! -e "$profile" ]; then build; fi',
    // `-c` never creates: an entry another process evicted since the check stays absent, and the re-check below
    // rebuilds it rather than sourcing an empty file and running the line on the bare PATH (@dev/5 c15423a2).
    'touch -c "$entry"',
    'if [ ! -s "$entry" ]; then build; fi',
    `exec bash -c '. "$1" && eval "$2"' yrd-dev-env "$entry" ${quote(run)}`,
  ].join("\n")
}
