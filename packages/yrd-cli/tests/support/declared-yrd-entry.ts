import { copyFile, cp, mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * Give a synthetic repository the same declared Yrd entry that a real Yrd
 * checkout exposes at `bin/yrd`.
 *
 * Active hosts deliberately refuse repositories without this entry. The
 * source lives inside the fixture so service authority resolves this
 * installation, rather than the checkout executing Vitest. Dependencies use
 * the same link as the existing copied-source queue lifecycle fixtures.
 */
export async function installDeclaredYrdEntry(repo: string): Promise<string> {
  const entry = join(repo, "bin", "yrd")
  const cli = join(repo, "packages", "yrd-cli")
  await cp(join(import.meta.dirname, "../../src"), join(cli, "src"), { recursive: true })
  await copyFile(join(import.meta.dirname, "../../package.json"), join(cli, "package.json"))
  await symlink(join(import.meta.dirname, "../../node_modules"), join(cli, "node_modules"), "dir")
  await mkdir(join(repo, "bin"), { recursive: true })
  await copyFile(join(import.meta.dirname, "../../../../bin/yrd.ts"), join(repo, "bin", "yrd.ts"))
  await writeFile(entry, '#!/usr/bin/env bun\nimport "./yrd.ts"\n', { mode: 0o755 })
  return entry
}
