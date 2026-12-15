import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Yarn 3 and newer run `yarn create avalanche-app` under Plug'n'Play, which
 * refuses an import of a package that the importing package does not declare.
 * npm and pnpm let it pass, so nothing else here notices: `@inkjs/ui` never
 * declared React, and until 0.5.0 the wizard could not start under those Yarns.
 * (It is bundled now; see tsup.config.ts.)
 */

const root = fileURLToPath(new URL("..", import.meta.url));
interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}
const manifest = (dir: string) =>
  JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as Manifest;

/** The packages a package's published JavaScript imports, without Node.js's own. */
function importedBy(dir: string): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!/\.[cm]?js$/.test(file) || file.split(path.sep).includes("node_modules")) continue;
    const code = readFileSync(path.join(dir, file), "utf8");
    for (const [, name] of code.matchAll(
      /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*["']((?:@[\w.-]+\/)?[\w][\w.-]*)(?:\/[^"']*)?["']/g,
    )) {
      if (name && !isBuiltin(name)) names.add(name);
    }
  }
  return [...names].sort();
}

describe("the packages the CLI installs", () => {
  for (const name of Object.keys(manifest(root).dependencies ?? {})) {
    it(`${name} declares every package it imports`, () => {
      const dir = realpathSync(path.join(root, "node_modules", name));
      const { name: self, dependencies, peerDependencies } = manifest(dir);
      const declared = Object.keys({ ...dependencies, ...peerDependencies });
      expect(importedBy(dir).filter((used) => used !== self && !declared.includes(used))).toEqual(
        [],
      );
    });
  }
});
