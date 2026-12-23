/**
 * What Yarn needs that the other package managers do not.
 *
 * The files are written only into an app that will be installed with Yarn,
 * because hosts tell an app's package manager by its files: Railway's builder
 * takes a `.yarnrc.yml` for Yarn even next to a package-lock.json, and would
 * stop building the app of someone who chose npm.
 */

import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PackageManager } from "./pm.js";

const YARNRC_YML = `# Settings for Yarn 3 and newer.
# nodeLinker: by default Yarn installs without a node_modules folder (Plug'n'Play), and
#   Turbopack, which runs and builds this app, cannot find Next.js without one.
nodeLinker: node-modules
# Yarn 4.15 and newer also refuse a version published less than a day ago. If an install
# says that an @avakit version is quarantined, wait a day or uncomment the next two
# lines. They are off because an older Yarn stops at a setting it does not know.
#npmPreapprovedPackages:
#  - "@avakit/*"
`;

const YARNRC = `# Settings for Yarn 1.
# ignore-engines: Yarn 1 stops at a package that asks for a newer Node.js than yours, where
#   the other package managers print a warning at most. In an app with social login,
#   packages behind its SDK ask for Node.js 24.22 or newer, although the app builds and
#   runs on Node.js 22.
ignore-engines true
`;

/** Whether a directory above the app belongs to another project. */
function insideAnotherProject(appDir: string): boolean {
  for (let dir = path.dirname(appDir); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "package.json")) || existsSync(path.join(dir, "yarn.lock"))) {
      return true;
    }
    if (dir === path.dirname(dir)) return false;
  }
}

/** Write Yarn's files into a new app and return their names. */
export function writeYarnFiles(appDir: string): string[] {
  const files: Record<string, string> = { ".yarnrc.yml": YARNRC_YML, ".yarnrc": YARNRC };
  // Yarn 2 and newer look for the app's project in the directories above it as
  // well, and then stop with "doesn't seem to be part of the project declared
  // in …". A stray package.json in the home directory is enough. An empty
  // lockfile, the way out that message names, makes the app its own project.
  if (insideAnotherProject(path.resolve(appDir))) files["yarn.lock"] = "";
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(appDir, name), content);
  }
  return Object.keys(files);
}

/**
 * The environment for the first install of a new app.
 *
 * With `CI` set, Yarn 3 and newer refuse an install that would change the
 * lockfile, and the first install of an app always does: it writes it. So that
 * rule is off for this one command. It is not switched off in the app itself,
 * whose own CI should keep it. Yarn 1 does not know the setting and ignores it.
 */
export function firstInstallEnv(pm: PackageManager, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return pm === "yarn" ? { ...env, YARN_ENABLE_IMMUTABLE_INSTALLS: "false" } : env;
}

const PNP_HOOK =
  /(?:^|\s+)--(?:require|experimental-loader)[\s=](?:"[^"]*\.pnp\.(?:c?js|loader\.mjs)"|\S*\.pnp\.(?:c?js|loader\.mjs))(?=\s|$)/g;

/**
 * The environment without the Plug'n'Play hook of the Yarn that started us.
 *
 * Yarn 2 and newer run `yarn create` in a throwaway project and load its module
 * resolver into every Node.js process below it, through NODE_OPTIONS. The new
 * app is not part of that project, and its dev server crashes under the hook.
 */
export function withoutPnpHook(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const options = env.NODE_OPTIONS;
  const rest = options?.replace(PNP_HOOK, "").trim();
  if (rest === options) return env;
  const { NODE_OPTIONS: _, ...others } = env;
  return rest ? { ...others, NODE_OPTIONS: rest } : others;
}
