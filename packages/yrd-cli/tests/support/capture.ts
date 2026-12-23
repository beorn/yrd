/** Runs a command without a terminal: the `io` to hand it, and what it wrote. */
import type { YrdCliIO } from "../../src/types.ts"

export type Capture = Readonly<{ io: YrdCliIO; stdout(): string; stderr(): string }>

export function capture(cwd: string): Capture {
  let stdout = ""
  let stderr = ""
  return {
    io: {
      localBranchProtections: null,
      color: false,
      cwd,
      stdout: (text) => void (stdout += text),
      stderr: (text) => void (stderr += text),
    },
    stdout: () => stdout,
    stderr: () => stderr,
  }
}
