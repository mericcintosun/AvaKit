/**
 * The paid API's x402 setup, on the server only.
 *
 * x402 is HTTP's 402 Payment Required put to use. A request to the paid route
 * without a payment is answered 402, with what it costs: an amount of USDC on
 * this app's chain, paid to X402_PAY_TO. The client (an AI agent, a script, a
 * browser) signs a USDC authorization and sends the request again; the route
 * then runs, and once it has answered, the payment is settled on chain.
 *
 * Settling means sending the transaction that uses the authorization, and
 * paying its fee. A facilitator does that: by default PayAI's public one (no
 * account, no key), or this server itself when X402_SETTLER_KEY is set.
 *
 * Everything is read from the environment when it is first needed, never at
 * import, so that `next build` works with nothing set. Nothing here sends a
 * key anywhere or returns one: the page shows the settling wallet's address, or
 * the facilitator's host without the rest of its URL.
 */

import { type AvaChain, getRpcTransport, toViemChain } from "@avakit/core";
import { __CHAIN_CONST__ } from "@avakit/core/chains";
import { type FacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
  type Address,
  createPublicClient,
  getAddress,
  type Hex,
  http,
  isAddress,
  type LocalAccount,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { httpFacilitator, ownFacilitator } from "./facilitator";

/** The chain this app was scaffolded for: Fuji, or the C-Chain (real money). */
export const CHAIN: AvaChain = __CHAIN_CONST__;
/** The chain as x402 names it (CAIP-2). */
export const NETWORK = `eip155:${CHAIN.id}` as const;
/** The paid route. */
export const PAID_PATH = "/api/snapshot";
export const DEFAULT_PRICE = "$0.001";
export const DEFAULT_FACILITATOR_URL = "https://facilitator.payai.network";
/** How long a client's payment signature may stay usable, in seconds. */
export const MAX_TIMEOUT_SECONDS = 300;

/** Who settles. The host or address is null when its setting cannot be used. */
export type Settlement =
  | { kind: "facilitator"; host: string | null }
  | { kind: "self"; address: Address | null };

/** What the paid route runs with, as the page may show it: no key in it. */
export interface Settings {
  chain: { id: number; name: string; explorerUrl: string; testnet: boolean };
  network: string;
  path: string;
  /** Who is paid, or null while X402_PAY_TO is not set. */
  payTo: Address | null;
  /** The price of one request, as x402 reads it: "$0.001". */
  price: string;
  settlement: Settlement;
  /** What keeps the paid route from serving, in words. Empty when it serves. */
  problems: string[];
}

const PRICE = /^\$?(\d{1,6}(\.\d{1,6})?)$/;
const KEY = /^(0x)?[0-9a-fA-F]{64}$/;

function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

/** The host of an http(s) URL, or null when it is not one. */
function hostOf(url: string): string | null {
  try {
    const { protocol, host } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? host : null;
  } catch {
    return null;
  }
}

function facilitatorUrl(): string {
  return env("X402_FACILITATOR_URL") || DEFAULT_FACILITATOR_URL;
}

/** The wallet X402_SETTLER_KEY is the key of, or null when it is not a key. */
function settlerAccount(): LocalAccount | null {
  const key = env("X402_SETTLER_KEY");
  if (!KEY.test(key)) return null;
  try {
    return privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);
  } catch {
    return null; // The right shape, but no key: all zeros, for example.
  }
}

/** The settings, read from the environment now. */
export function settings(): Settings {
  const problems: string[] = [];

  const payToSetting = env("X402_PAY_TO");
  let payTo: Address | null = null;
  if (!payToSetting) {
    problems.push(
      "X402_PAY_TO is not set: put the address that should receive the USDC in .env.local, then restart the server.",
    );
  } else if (!isAddress(payToSetting)) {
    problems.push(
      isAddress(payToSetting, { strict: false })
        ? "X402_PAY_TO has a letter in the wrong case, so it may be mistyped: copy the address from your wallet again."
        : "X402_PAY_TO is not an address (0x followed by 40 hex characters).",
    );
  } else {
    payTo = getAddress(payToSetting);
  }

  // Set but empty is not the default: it is what an .env file leaves of "$12".
  const priceSetting = process.env.X402_PRICE?.trim() ?? DEFAULT_PRICE;
  const amount = PRICE.exec(priceSetting)?.[1];
  let price = DEFAULT_PRICE;
  if (!amount || Number(amount) <= 0) {
    problems.push(
      "X402_PRICE is not a price in US dollars. Write the number alone, such as 0.001: in an .env file a $ starts a variable's name, so $5 is read as nothing.",
    );
  } else {
    price = `$${amount}`;
  }

  let settlement: Settlement;
  if (env("X402_SETTLER_KEY")) {
    settlement = { kind: "self", address: settlerAccount()?.address ?? null };
    if (!settlement.address) {
      // Never quoted back: it may be a real key with a typo in it.
      problems.push("X402_SETTLER_KEY is not a private key (64 hex characters). Its value is not shown.");
    }
  } else {
    settlement = { kind: "facilitator", host: hostOf(facilitatorUrl()) };
    if (!settlement.host) problems.push("X402_FACILITATOR_URL is not an http(s) URL.");
  }

  const rpc = env("X402_RPC_URL");
  if (rpc && !hostOf(rpc)) problems.push("X402_RPC_URL is not an http(s) URL.");

  return {
    chain: {
      id: CHAIN.id,
      name: CHAIN.name,
      explorerUrl: CHAIN.explorerUrl,
      testnet: CHAIN.testnet,
    },
    network: NETWORK,
    path: PAID_PATH,
    payTo,
    price,
    settlement,
    problems,
  };
}

/** How the server reaches the chain: X402_RPC_URL, or AvaKit's public endpoints. */
function transport(): Transport {
  const rpc = env("X402_RPC_URL");
  // In its usual spelling: an error quotes it, and forLog() goes by the "//" to cut it down.
  return rpc ? http(new URL(rpc).href) : getRpcTransport(CHAIN);
}

/** A client that reads this app's chain. */
export function publicClient() {
  return createPublicClient({ chain: toViemChain(CHAIN), transport: transport() });
}

/** Who verifies and settles payments: PayAI's facilitator, another one, or this server. */
function facilitator(): FacilitatorClient {
  const account = settlerAccount();
  if (!account) return httpFacilitator(facilitatorUrl(), NETWORK);
  return ownFacilitator({
    account,
    chain: toViemChain(CHAIN),
    network: NETWORK,
    transport: transport(),
  });
}

/** One settled payment, as the page lists it. */
export interface Payment {
  transaction: string;
  payer: string;
  /** In USDC's smallest unit: millionths of a dollar. */
  amount: string;
  /** ISO 8601. */
  at: string;
}

// Kept on globalThis so that the route modules, which Next.js may load more
// than once in development, share one server and one list.
const shared = globalThis as typeof globalThis & {
  __x402Server?: { server: x402ResourceServer; madeFrom: string };
  __x402Payments?: Payment[];
};

/** The most recent payments, newest first, since the server started. */
export function recentPayments(): Payment[] {
  return shared.__x402Payments ?? [];
}

function recordPayment(payment: Payment): void {
  const list = (shared.__x402Payments ??= []);
  list.unshift(payment);
  list.length = Math.min(list.length, 50);
}

/**
 * The x402 resource server, one for all paid routes. It is made on first use, and
 * again when who settles or how the chain is reached has changed: `next dev`
 * reads .env.local again without a restart.
 */
export function resourceServer(): x402ResourceServer {
  const madeFrom = [settlerAccount()?.address ?? facilitatorUrl(), env("X402_RPC_URL")].join(" ");
  if (shared.__x402Server?.madeFrom === madeFrom) return shared.__x402Server.server;
  const server = new x402ResourceServer(facilitator()).register(NETWORK, new ExactEvmScheme());
  server.onAfterSettle(async ({ result, requirements }) => {
    if (!result.success) return;
    recordPayment({
      transaction: result.transaction,
      payer: result.payer ?? "",
      amount: requirements.amount,
      at: new Date().toISOString(),
    });
  });
  shared.__x402Server = { server, madeFrom };
  return server;
}
