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

const NOTHING_SENT = "Nothing was signed or sent.";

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
