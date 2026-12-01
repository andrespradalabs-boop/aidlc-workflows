// One digest of the installed Loop Mode tools: what `arm` records and what the
// runner re-checks before every session, so a tool file edited after arming (or
// during the night) is noticed. It covers every `.ts` file of this folder.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The folder this module is installed in, `tools/aidlc-loop`. */
export function loopToolsDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** SHA-256 over the sorted names and content digests of the folder's `.ts` files. */
export function loopToolsSha256(dir: string = loopToolsDir()): string {
  const names = readdirSync(dir).filter((name) => name.endsWith(".ts")).sort();
  if (names.length === 0) throw new Error(`no Loop Mode tools found in ${dir}.`);
  const outer = createHash("sha256");
  for (const name of names) {
    outer.update(`${name}\0${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")}\n`);
  }
  return outer.digest("hex");
}
