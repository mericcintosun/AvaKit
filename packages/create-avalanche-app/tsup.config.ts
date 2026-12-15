import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Plugin } from "esbuild";
import { defineConfig } from "tsup";
import {
  bundledPackages,
  licenseProblems,
  NOTICES_FILE,
  renderNotices,
} from "../mcp/scripts/bundle-audit.mjs";

// Bake @avakit/core and @avakit/react's real versions into the bundle, so the
// scaffolder pins each scaffolded app to exactly what shipped without anyone
// hand-maintaining a version constant (see api.ts). Read from the sibling
// package.jsons — the published dist never needs them again.
const version = (pkg: string): string =>
  (
    JSON.parse(readFileSync(new URL(`../${pkg}/package.json`, import.meta.url), "utf8")) as {
      version: string;
    }
  ).version;

/**
 * The licence notices of the code bundled below, in `dist/THIRD_PARTY_LICENSES.txt`.
 * A bundled package without a permissive licence fails the build.
 */
const licenceNotices: Plugin = {
  name: "avakit-licence-notices",
  setup(build) {
    build.initialOptions.metafile = true;
    build.onEnd((result) => {
      if (result.errors.length > 0 || !result.metafile) return;
      const self = "create-avalanche-app";
      const packages = bundledPackages(result.metafile, { cwd: process.cwd(), self });
      const problems = licenseProblems(packages);
      if (problems.length > 0) return { errors: problems.map((text) => ({ text })) };
      mkdirSync("dist", { recursive: true });
      writeFileSync(`dist/${NOTICES_FILE}`, renderNotices(packages, self));
    });
  },
};

export default defineConfig({
  entry: ["src/index.ts", "src/api.ts"],
  format: ["esm"],
  dts: { entry: ["src/api.ts"] },
  clean: true,
  sourcemap: true,
  target: "node20",
  banner: { js: "#!/usr/bin/env node" },
  define: {
    __AVAKIT_CORE_VERSION__: JSON.stringify(version("core")),
    __AVAKIT_REACT_VERSION__: JSON.stringify(version("react")),
  },
  // Keep the interactive UI stack (Ink + React) external — it installs alongside
  // the bin, so the published bundle stays small.
  external: ["picocolors", "ink", "react", "react/jsx-runtime"],
  // The wizard's components are bundled, with the four small packages they use.
  // @inkjs/ui imports React without declaring it. Yarn 3 and newer run `yarn create`
  // under Plug'n'Play, which refuses such an import, so the wizard stopped before its
  // first question. Inside our own file the import is ours, and we declare React.
  noExternal: ["@inkjs/ui"],
  esbuildPlugins: [licenceNotices],
  esbuildOptions(options) {
    options.jsx = "automatic";
  },
});
