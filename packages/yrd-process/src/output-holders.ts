import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs"
import { basename, resolve } from "node:path"

/**
 * Where a command's output goes, as /proc names it. Read right after the start: the command's own entry goes with its
 * exit. Empty where there is no /proc, or the command has already gone.
 */
export function outputsOf(pid: number): readonly string[] {
  return ["1", "2"].map((fd) => link(`/proc/${String(pid)}/fd/${fd}`)).filter((target) => target !== "")
}

/**
 * Every other process that still has one of these outputs open, in the command's group or not, by number, program and
 * script. Its other arguments stay out: they can hold a secret, and these lines go into notices.
 */
export function outputHolders(outputs: readonly string[]): readonly string[] {
  return read(() => readdirSync("/proc"), [])
    .filter((pid) => /^\d+$/u.test(pid) && Number(pid) !== process.pid)
    .filter((pid) => {
      const open = read(() => readdirSync(`/proc/${pid}/fd`), [])
      return open.some((fd) => outputs.includes(link(`/proc/${pid}/fd/${fd}`)))
    })
    .map((pid) => {
      const [program = "", ...rest] = read(() => readFileSync(`/proc/${pid}/cmdline`, "utf8"), "").split("\0")
      const script = rest.find((word) => word !== "" && existsSync(resolve(`/proc/${pid}/cwd`, word)))
      return `pid ${pid} ${basename(program) || "(ended)"}${script === undefined ? "" : ` ${script}`}`
    })
}

function link(path: string): string {
  return read(() => readlinkSync(path), "")
}

function read<T>(from: () => T, none: T): T {
  try {
    return from()
  } catch {
    // silent-fallback-allow: a process that ends between two reads, or that this user can't read, can't be named
    return none
  }
}
