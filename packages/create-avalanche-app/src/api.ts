/**
 * Programmatic API for the scaffolder — used by the CLI (src/index.ts) and by
 * @avakit/mcp's `scaffold_app` tool. Keeps template resolution and placeholder
 * replacement in one place.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PackageManager } from "./pm.js";
import { scaffold } from "./scaffold.js";
import { writeYarnFiles } from "./yarn.js";

/** Web3Auth Modal SDK version, added to the apps that wire the social login
 * adapter (see scaffoldApp). */
const WEB3AUTH_MODAL_VERSION = "11.4.3";

/**
 * The `@avakit/core` and `@avakit/react` versions stamped into a scaffolded app's
 * package.json (as `^x.y.z`) when not linking locally.
 *
 * Derived per package, never hand-written. Changesets does not link core and
 * react, so they version independently — and one shared number cannot pin two
 * independent packages: pin `@avakit/react@^0.3.0` while react is still 0.2.0 and
 * every scaffold fails at `pnpm install`. The build (tsup) reads each package's
 * real version and substitutes the `__AVAKIT_*_VERSION__` literals below, so the
 * pin is always exactly what shipped.
 *
 * Running from source (tests, `--local`) the literals are undefined, and we read
 * the sibling package.json instead — which only exists inside this monorepo,
 * which is the only place that fallback ever runs.
 */
declare const __AVAKIT_CORE_VERSION__: string;
declare const __AVAKIT_REACT_VERSION__: string;

function siblingVersion(pkg: "core" | "react"): string {
  const p = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    pkg,
    "package.json",
  );
  return (JSON.parse(readFileSync(p, "utf8")) as { version: string }).version;
}

export const AVAKIT_CORE_VERSION =
  typeof __AVAKIT_CORE_VERSION__ === "string" ? __AVAKIT_CORE_VERSION__ : siblingVersion("core");
export const AVAKIT_REACT_VERSION =
  typeof __AVAKIT_REACT_VERSION__ === "string" ? __AVAKIT_REACT_VERSION__ : siblingVersion("react");

export const templatesDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "templates",
);

/** The chains a template can be scaffolded for. */
export const CHAIN_IDS = ["fuji", "c-chain"] as const;
export type ChainId = (typeof CHAIN_IDS)[number];

export function isChainId(value: unknown): value is ChainId {
  return typeof value === "string" && (CHAIN_IDS as readonly string[]).includes(value);
}

/** The `@avakit/core/chains` export each chain id stands for in a template's source. */
const CHAIN_CONST: Record<ChainId, string> = { fuji: "fuji", "c-chain": "cChain" };

/**
 * How far a template can be relied on. `experimental`: it ships and builds, but
 * something it depends on is not supported the way the rest of AvaKit is (the
 * three local-devnet templates drive Avalanche CLI, which is in maintenance
 * mode), so choosing it comes with a warning.
 */
export const TEMPLATE_STATUSES = ["stable", "experimental"] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

export interface TemplateInfo {
  id: string;
  title: string;
  description: string;
  contracts: boolean;
  /** One-time setup command to run before `dev` (e.g. `npm run devnet`), if any. */
  setup?: string;
  /**
   * What the app needs set before it does its job, in one sentence, if anything:
   * a next step that is not a command (`x402-api` has to know who is paid).
   */
  configure?: string;
  /**
   * The chains this template can be scaffolded for, from `chains` in its
   * manifest. AvaKit is testnet-first, so a manifest that does not say is
   * Fuji-only: a template has to opt in to mainnet, not out of it.
   */
  chains: ChainId[];
  /**
   * From `status` in the manifest. A manifest that does not say is `stable`;
   * one that says anything other than `stable` is `experimental`, so that a
   * misspelt status still warns instead of quietly passing as stable.
   */
  status: TemplateStatus;
  /** Why the template is experimental, in one sentence. Only on an experimental template. */
  statusReason?: string;
}

type Manifest = Partial<Omit<TemplateInfo, "id" | "chains" | "status" | "statusReason">> & {
  chains?: unknown;
  status?: unknown;
  statusReason?: unknown;
};

/**
 * @param dir The directory holding one folder per template. Defaults to the
 *   templates shipped with this package; a parameter so it can be tested.
 */
export function listTemplates(dir: string = templatesDir): TemplateInfo[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const manifestPath = path.join(dir, e.name, "manifest.json");
      const manifest: Manifest = existsSync(manifestPath)
        ? (JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest)
        : {};
      // Keep only chains we know, in our order. Nothing usable listed — the key
      // is missing, empty, or misspelt — means Fuji only: the safe direction.
      const listed: unknown[] = Array.isArray(manifest.chains) ? manifest.chains : [];
      const chains = CHAIN_IDS.filter((id) => listed.includes(id));
      // Missing means stable; anything but "stable" means experimental: the
      // direction that shows a warning rather than hiding one.
      const status: TemplateStatus =
        manifest.status === undefined || manifest.status === "stable" ? "stable" : "experimental";
      const reason = typeof manifest.statusReason === "string" ? manifest.statusReason.trim() : "";
      return {
        id: e.name,
        title: manifest.title ?? e.name,
        description: manifest.description ?? "",
        contracts: manifest.contracts ?? false,
        ...(manifest.setup ? { setup: manifest.setup } : {}),
        ...(manifest.configure ? { configure: manifest.configure } : {}),
        chains: chains.length > 0 ? chains : ["fuji"],
        status,
        ...(status === "experimental" && reason ? { statusReason: reason } : {}),
      };
    });
}

/**
 * The one-line warning to show when an experimental template is chosen, or
 * null for a stable one. The CLI prints it and the wizard shows it, so the
 * wording lives here, next to the manifest field it comes from.
 */
export function experimentalWarning(
  template: Pick<TemplateInfo, "id" | "status" | "statusReason">,
): string | null {
  if (template.status !== "experimental") return null;
  const reason = template.statusReason ? ` ${template.statusReason}` : "";
  return `Template "${template.id}" is experimental.${reason}`;
}

/**
 * Refuse a chain the template does not list. Without this, asking for C-Chain
 * with a template built for Fuji produced an app that could never work: its
 * Deploy button always refused (no mainnet confirmation is wired), and
 * `eerc-token` pointed a Fuji-only contract address at mainnet.
 */
export function assertChainSupported(
  template: Pick<TemplateInfo, "id" | "chains">,
  chain: string,
): asserts chain is ChainId {
  if (!(template.chains as readonly string[]).includes(chain)) {
    throw new Error(
      `Template "${template.id}" cannot be scaffolded for chain "${chain}". ` +
        `It supports: ${template.chains.join(", ")}.`,
    );
  }
}

export interface ScaffoldAppOptions {
  projectName: string;
  /** Absolute target directory. */
  targetDir: string;
  template: string;
  /** Default "fuji". Must be one of the template's `chains`, or scaffolding is refused. */
  chain?: ChainId;
  /** Link @avakit/* via workspace instead of npm versions (repo dev only). */
  local?: boolean;
  /**
   * The package manager the app is going to be installed with, when that is
   * known. Only `yarn` changes what is written: it needs a few files of its own.
   */
  packageManager?: PackageManager;
}

export interface ScaffoldAppResult {
  targetDir: string;
  files: string[];
}

/**
 * A project name becomes a directory name and is interpolated into the target
 * path, so it must be a single safe path segment. Without this, a value like
 * `../../evil` or an absolute path lets a caller — e.g. an AI agent driving
 * @avakit/mcp under a prompt-injected instruction — write files outside the
 * intended directory. Allow letters, digits, and `. _ -`, start and end
 * alphanumeric; that rejects `..`, leading dots, path separators, and drive
 * prefixes while still permitting names like `my-avax-app` or `app.v2`.
 */
const SAFE_PROJECT_NAME = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;

export function assertSafeProjectName(name: string): void {
  if (name.length > 64 || !SAFE_PROJECT_NAME.test(name)) {
    throw new Error(
      `Invalid project name "${name}". Use 1–64 characters: letters, digits, ` +
        `and . _ - (must start and end alphanumeric). No path separators or "..".`,
    );
  }
}

export async function scaffoldApp(opts: ScaffoldAppOptions): Promise<ScaffoldAppResult> {
  // Everything is checked before the first file is written.
  assertSafeProjectName(opts.projectName);
  // Matched against the template list rather than joined into a path, so a
  // value such as "../dist" can never select a directory outside templates/.
  const templates = listTemplates();
  const template = templates.find((t) => t.id === opts.template);
  if (!template) {
    throw new Error(
      `Unknown template "${opts.template}". Available: ${templates.map((t) => t.id).join(", ")}`,
    );
  }
  const chain: string = opts.chain ?? "fuji";
  assertChainSupported(template, chain);
  const templateDir = path.join(templatesDir, template.id);

  const local = opts.local ?? false;
  const replacements: Record<string, string> = {
    __PROJECT_NAME__: opts.projectName,
    __CHAIN_CONST__: CHAIN_CONST[chain],
    __AVAKIT_CORE_DEP__: local ? "workspace:*" : `^${AVAKIT_CORE_VERSION}`,
    __AVAKIT_REACT_DEP__: local ? "workspace:*" : `^${AVAKIT_REACT_VERSION}`,
  };

  // A scaffold that fails part-way (a full disk, a permission error) must not
  // leave a half-written project behind: the retry would find the directory
  // "not empty" and be refused. So what this call wrote is taken away again —
  // the directory itself when this call created it, only its contents when it
  // was already there and empty. One that already held files is left alone:
  // nothing tells theirs from ours.
  const before = targetState(opts.targetDir);
  try {
    const files = await scaffold({ templateDir, targetDir: opts.targetDir, replacements });

    // Install what the code imports. An app that wires the social login adapter
    // needs @web3auth/modal, an optional peer of @avakit/core that the adapter
    // imports on click: its button is enabled whether the SDK is there or not. The
    // SDK is large, so an app that does not wire the adapter does not get it.
    if (wiresSocialLogin(opts.targetDir)) {
      addDependency(
        path.join(opts.targetDir, "package.json"),
        "@web3auth/modal",
        WEB3AUTH_MODAL_VERSION,
      );
    }

    if (opts.packageManager === "yarn") files.push(...writeYarnFiles(opts.targetDir));

    return { targetDir: opts.targetDir, files };
  } catch (error) {
    try {
      if (before === "missing") {
        rmSync(opts.targetDir, { recursive: true, force: true });
      } else if (before === "empty") {
        for (const entry of readdirSync(opts.targetDir)) {
          rmSync(path.join(opts.targetDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // Tidying up failed too. The error worth reporting is still the first one.
    }
    throw error;
  }
}

/** What is at `target` before anything is written: nothing, an empty directory, or more. */
function targetState(target: string): "missing" | "empty" | "occupied" {
  try {
    // lstat, so that a symlink pointing nowhere counts as something being there.
    lstatSync(target);
  } catch {
    return "missing";
  }
  try {
    return readdirSync(target).length === 0 ? "empty" : "occupied";
  } catch {
    // Not a directory, or not one we can read: nothing of ours to tidy up later.
    return "occupied";
  }
}

/** Whether the app registers the Web3Auth adapter, which every template would do in this file. */
function wiresSocialLogin(appDir: string): boolean {
  const providers = path.join(appDir, "app", "providers.tsx");
  return existsSync(providers) && readFileSync(providers, "utf8").includes("@avakit/core/web3auth");
}

function addDependency(pkgPath: string, name: string, version: string): void {
  if (!existsSync(pkgPath)) return;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  pkg.dependencies = Object.fromEntries(
    Object.entries({ ...pkg.dependencies, [name]: version }).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
}
