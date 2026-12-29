import { shellQuote } from "git-super/shell-command"
import { publicText, REFUSED_TRANSPORT } from "@yrd/queue-core"
import { hostLauncher } from "./queue-location.ts"
import type { YrdCliIO } from "./types.ts"

/** Render a copied POSIX recipe; other shells are outside this contract. */
export function formatYrdCommand(io: YrdCliIO, argv: readonly string[], cwd: string): string {
  return io.formatYrdCommand?.(argv, cwd) ?? `cd ${shellQuote(cwd)} && yrd ${argv.map(shellQuote).join(" ")}`
}

/**
 * What a bare `yrd` adds to a failure that only its host's launcher cures (48129): the same call through it, from the
 * same folder and with the same YRD_WORKDIR, which may stand only in front of the call. A sign-in typed into an address
 * is left out, since the launcher brings its own access. The bare entry never starts the launcher itself (@cto
 * da5d69c7). Undefined for any other failure, when the launcher started this process, and where the repository Yrd
 * ships in has none.
 */
export function launcherCure(said: string, io: YrdCliIO, argv: readonly string[]): string | undefined {
  if (io.formatYrdCommand !== undefined) return undefined
  if (!REFUSED_TRANSPORT.test(said) && !said.includes("no frozen git-super selection")) return undefined
  const launcher = hostLauncher(io.ownLocation)
  if (launcher === undefined) return undefined
  const call = argv.map((part) => shellQuote(publicText(part))).join(" ")
  const { YRD_WORKDIR } = process.env
  const setting = YRD_WORKDIR === undefined ? "" : `YRD_WORKDIR=${shellQuote(YRD_WORKDIR)} `
  return (
    "This yrd was started without its launcher, which gives it GitHub and git-super. The same call with the launcher:\n" +
    `  cd ${shellQuote(io.cwd)} && ${setting}bun ${shellQuote(launcher)} yrd ${call}`
  )
}
