/**
 * The limits the person running the server sets on every transaction the
 * signing tools send, read from the server's environment.
 *
 * The environment, because a tool call cannot change it (limits.ts explains
 * why a file the agent can write is no place for a limit). Each value is read
 * when it is needed, so the one in force is the one the server was started
 * with. A value that cannot be read refuses every transaction it governs
 * rather than guess what was meant, and is never repeated in the message.
 *
 * The two older limits, the contracts write_contract may call and the AVAX one
 * call may send, are in limits.ts.
 */

import { type AvaChain, isMainnet } from "@avakit/core";
import {
  type AbiFunction,
  type Hex,
  parseAbiItem,
  parseEther,
  parseUnits,
  toFunctionSelector,
  toFunctionSignature,
} from "viem";
import { PolicyRefusal } from "../errors.js";

/** The most AVAX one transaction may pay in network fees: gas × max fee per gas. */
export const MAX_FEE_ENV = "AVAKIT_MAX_FEE";
export const DEFAULT_MAX_FEE = "0.1";
/** The most AVAX this server process may spend on one chain, sends and fees together. */
export const MAX_SPEND_SESSION_ENV = "AVAKIT_MAX_SPEND_SESSION";
/** The most AVAX one wallet may spend on one chain in a UTC day, counted over this machine's audit logs. */
export const MAX_SPEND_DAY_ENV = "AVAKIT_MAX_SPEND_DAY";
export const DEFAULT_MAX_SPEND_DAY = "1";
/** The functions write_contract may call, as signatures such as `mint()`. Unset or `*`: any. */
export const METHOD_ALLOWLIST_ENV = "AVAKIT_METHOD_ALLOWLIST";
/** Above this many AVAX (sends and the most in fees), a person confirms the transaction first. */
export const CONFIRM_ABOVE_ENV = "AVAKIT_CONFIRM_ABOVE";

// ── x402 payments, in USDC ───────────────────────────────────────────────────
/** The most USDC one x402 payment may be. */
export const MAX_USDC_PAYMENT_ENV = "AVAKIT_MAX_USDC_PAYMENT";
export const DEFAULT_MAX_USDC_PAYMENT = "0.1";
/** The most USDC this server process may pay on one chain. */
export const MAX_USDC_SESSION_ENV = "AVAKIT_MAX_USDC_SESSION";
/** The most USDC one wallet may pay on one chain in a UTC day, counted over this machine's audit logs. */
export const MAX_USDC_DAY_ENV = "AVAKIT_MAX_USDC_DAY";
export const DEFAULT_MAX_USDC_DAY = "1";
/** Above this many USDC, a person confirms the payment first. */
export const CONFIRM_USDC_ABOVE_ENV = "AVAKIT_CONFIRM_USDC_ABOVE";
/** The hosts the x402 tools may contact and pay. Unset: port 3000 of this machine only. `*`: any. */
export const PAYMENT_HOSTS_ENV = "AVAKIT_PAYMENT_HOSTS";
/** USDC's decimals on both chains: an amount is counted in millionths. */
export const USDC_DECIMALS = 6;

const NOTHING_SENT = "Nothing was signed or sent.";
const NOTHING_PAID = "Nothing was signed or paid.";

/** A whole number of AVAX, or one with up to 18 decimals: what a wei amount can say exactly. */
const AVAX_AMOUNT = /^\d{1,30}(\.\d{1,18})?$/;

/** An amount of AVAX from the environment in wei, `fallback` while unset, undefined for none. */
function amount(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string | undefined,
): bigint | undefined {
  const configured = env[name]?.trim() ?? "";
  if (configured === "") return fallback === undefined ? undefined : parseEther(fallback);
  if (!AVAX_AMOUNT.test(configured)) {
    throw new PolicyRefusal(
      `${name} in the server environment is not an amount of AVAX such as 0.5, so the signing ` +
        "tools sign nothing until the person running the server fixes it" +
        `${fallback === undefined ? " or removes it" : `, or removes it for the default of ${fallback} AVAX`}. ` +
        NOTHING_SENT,
      "misconfigured",
    );
  }
  return parseEther(configured);
}

/** AVAKIT_MAX_FEE in wei, 0.1 AVAX while unset. */
export function maxFee(env: NodeJS.ProcessEnv = process.env): bigint {
  return amount(env, MAX_FEE_ENV, DEFAULT_MAX_FEE) as bigint;
}

/** AVAKIT_MAX_SPEND_SESSION in wei, or undefined: no limit per session of its own while unset. */
export function maxSpendSession(env: NodeJS.ProcessEnv = process.env): bigint | undefined {
  return amount(env, MAX_SPEND_SESSION_ENV, undefined);
}

/** AVAKIT_MAX_SPEND_DAY in wei, 1 AVAX while unset. */
export function maxSpendDay(env: NodeJS.ProcessEnv = process.env): bigint {
  return amount(env, MAX_SPEND_DAY_ENV, DEFAULT_MAX_SPEND_DAY) as bigint;
}

/**
 * Above how many wei a transaction on `chain` needs a person's confirmation:
 * AVAKIT_CONFIRM_ABOVE on every chain once it is set. While it is not set,
 * every mainnet transaction is confirmed (0) and a testnet one never is.
 */
export function confirmAbove(
  chain: AvaChain,
  env: NodeJS.ProcessEnv = process.env,
): bigint | undefined {
  const configured = amount(env, CONFIRM_ABOVE_ENV, undefined);
  if (configured !== undefined) return configured;
  return isMainnet(chain) ? 0n : undefined;
}

/** The functions AVAKIT_METHOD_ALLOWLIST lets a transaction call: any, or these, by selector. */
export type MethodAllowlist = { any: true } | { any: false; selectors: ReadonlyMap<Hex, string> };

/** The canonical signature of an entry such as `transfer(address, uint256)`, or undefined. */
function signatureOf(entry: string): string | undefined {
  let item: AbiFunction | undefined;
  try {
    const parsed = parseAbiItem(`function ${entry}`);
    if (parsed.type === "function") item = parsed;
  } catch {
    return undefined;
  }
  // Types only: in "transfer(address to)" the parser takes "to" for a name,
  // and in "transfer(address uint256)" it would take "uint256" for one.
  if (!item || item.inputs.some((input) => input.name)) return undefined;
  // Canonical: spaces gone, and short type names (uint) in full (uint256),
  // which is what the selector is taken from.
  return toFunctionSignature(item);
}

/**
 * AVAKIT_METHOD_ALLOWLIST, read: unset, empty or `*` allows any function, and
 * otherwise each comma-separated entry is a signature such as `mint()` or
 * `transfer(address,uint256)`. Signatures and not names, because a name can
 * belong to two functions (overloads), and because the 4-byte selector a
 * signature gives is what the signer can check in the transaction itself.
 * The list is split at commas outside parentheses.
 */
export function methodAllowlist(env: NodeJS.ProcessEnv = process.env): MethodAllowlist {
  const configured = env[METHOD_ALLOWLIST_ENV]?.trim() ?? "";
  if (configured === "" || configured === "*") return { any: true };
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at <= configured.length; at++) {
    const char = configured[at];
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (at === configured.length || (char === "," && depth === 0)) {
      entries.push(configured.slice(start, at).trim());
      start = at + 1;
    }
  }
  const selectors = new Map<Hex, string>();
  for (const [index, entry] of entries.entries()) {
    if (entry === "") continue;
    if (entry === "*") return { any: true };
    const signature = signatureOf(entry);
    if (!signature) {
      throw new PolicyRefusal(
        `${METHOD_ALLOWLIST_ENV} in the server environment is not a comma-separated list of ` +
          `function signatures such as mint() or transfer(address,uint256), with full type names ` +
          `and no parameter names (entry ${index + 1} is not one), so write_contract calls nothing ` +
          `until the person running the server fixes it. ${NOTHING_SENT}`,
        "misconfigured",
      );
    }
    selectors.set(toFunctionSelector(signature), signature);
  }
  return { any: false, selectors };
}

/** A whole number of USDC, or one with up to 6 decimals: what USDC can pay exactly. */
const USDC_AMOUNT = /^\d{1,15}(\.\d{1,6})?$/;

/** An amount of USDC from the environment in millionths, `fallback` while unset, undefined for none. */
function usdcAmount(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: string | undefined,
): bigint | undefined {
  const configured = env[name]?.trim() ?? "";
  if (configured === "") {
    return fallback === undefined ? undefined : parseUnits(fallback, USDC_DECIMALS);
  }
  if (!USDC_AMOUNT.test(configured)) {
    throw new PolicyRefusal(
      `${name} in the server environment is not an amount of USDC such as 0.5, so the x402 tools ` +
        "pay nothing until the person running the server fixes it" +
        `${fallback === undefined ? " or removes it" : `, or removes it for the default of ${fallback} USDC`}. ` +
        NOTHING_PAID,
      "misconfigured",
    );
  }
  return parseUnits(configured, USDC_DECIMALS);
}

/** AVAKIT_MAX_USDC_PAYMENT in millionths of a USDC, 0.1 USDC while unset. */
export function maxUsdcPayment(env: NodeJS.ProcessEnv = process.env): bigint {
  return usdcAmount(env, MAX_USDC_PAYMENT_ENV, DEFAULT_MAX_USDC_PAYMENT) as bigint;
}

/** AVAKIT_MAX_USDC_SESSION in millionths of a USDC, or undefined: no limit per session while unset. */
export function maxUsdcSession(env: NodeJS.ProcessEnv = process.env): bigint | undefined {
  return usdcAmount(env, MAX_USDC_SESSION_ENV, undefined);
}

/** AVAKIT_MAX_USDC_DAY in millionths of a USDC, 1 USDC while unset. */
export function maxUsdcDay(env: NodeJS.ProcessEnv = process.env): bigint {
  return usdcAmount(env, MAX_USDC_DAY_ENV, DEFAULT_MAX_USDC_DAY) as bigint;
}

/**
 * Above how many millionths of a USDC a payment on `chain` needs a person's
 * confirmation: AVAKIT_CONFIRM_USDC_ABOVE on every chain once it is set. While
 * it is not set, every mainnet payment is confirmed (0) and a testnet one never is.
 */
export function confirmUsdcAbove(
  chain: AvaChain,
  env: NodeJS.ProcessEnv = process.env,
): bigint | undefined {
  const configured = usdcAmount(env, CONFIRM_USDC_ABOVE_ENV, undefined);
  if (configured !== undefined) return configured;
  return isMainnet(chain) ? 0n : undefined;
}

/** The hosts that count as this machine, which the x402 tools may reach over plain http. */
export const LOCAL_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/** One entry of the host list: a host (or `*.` and a domain), and a port when the entry names one. */
export interface HostEntry {
  host: string;
  port?: string;
}

/**
 * Where the x402-api template serves (`npm run dev`, port 3000): what the x402
 * tools may contact while AVAKIT_PAYMENT_HOSTS is not set. A port of its own,
 * so that a default does not reach every service this machine runs.
 */
export const DEFAULT_PAYMENT_HOSTS: readonly HostEntry[] = LOCAL_HOSTS.map((host) => ({
  host,
  port: "3000",
}));

/**
 * The hosts AVAKIT_PAYMENT_HOSTS lets the x402 tools contact and pay: any, or
 * these. An entry is a host name as a URL has it (`api.example.com`,
 * `127.0.0.1`, `[::1]`), or `*.` and a domain for every host under it, never
 * the domain itself, with `:` and a port to allow that port only. No scheme
 * or path.
 */
export type PaymentHosts = { any: true } | { any: false; hosts: readonly HostEntry[] };

/** A host name, or `*.` and a domain, then an optional port. */
const NAME_ENTRY =
  /^((?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)(?::(\d{1,5}))?$/;
/** An IPv6 address in brackets, then an optional port. */
const IPV6_ENTRY = /^(\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/;

/** An entry as the list writes it: `host` or `host:port`. */
export function hostEntryText(entry: HostEntry): string {
  return entry.port === undefined ? entry.host : `${entry.host}:${entry.port}`;
}

/** AVAKIT_PAYMENT_HOSTS, read: unset or empty is port 3000 of this machine, `*` is any host. */
export function paymentHosts(env: NodeJS.ProcessEnv = process.env): PaymentHosts {
  const configured = env[PAYMENT_HOSTS_ENV]?.trim() ?? "";
  if (configured === "") return { any: false, hosts: DEFAULT_PAYMENT_HOSTS };
  const hosts: HostEntry[] = [];
  for (const [index, raw] of configured.split(",").entries()) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (entry === "*") return { any: true };
    const match = NAME_ENTRY.exec(entry) ?? IPV6_ENTRY.exec(entry);
    const port = match?.[2];
    if (!match?.[1] || (port !== undefined && (Number(port) < 1 || Number(port) > 65_535))) {
      throw new PolicyRefusal(
        `${PAYMENT_HOSTS_ENV} in the server environment is not a comma-separated list of host ` +
          `names such as api.example.com, *.example.com or localhost:3000, without a scheme or ` +
          `path (entry ${index + 1} is not one), so the x402 tools pay nothing until the person ` +
          `running the server fixes it. ${NOTHING_PAID}`,
        "misconfigured",
      );
    }
    hosts.push(
      port === undefined ? { host: match[1] } : { host: match[1], port: String(Number(port)) },
    );
  }
  return { any: false, hosts };
}

/** Whether `allowed` lets the x402 tools reach `url`: its host, and its port when the entry names one. */
export function hostAllowed(allowed: PaymentHosts, url: URL): boolean {
  if (allowed.any) return true;
  const name = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return allowed.hosts.some(
    (entry) =>
      (entry.host.startsWith("*.") ? name.endsWith(entry.host.slice(1)) : name === entry.host) &&
      (entry.port === undefined || entry.port === port),
  );
}
