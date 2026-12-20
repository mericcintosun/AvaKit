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
 * key anywhere or returns one: the page shows the settling wallet's address.
 */

import { type AvaChain, getRpcTransport, toViemChain } from "@avakit/core";
import { __CHAIN_CONST__ } from "@avakit/core/chains";
import { x402Facilitator } from "@x402/core/facilitator";
import { type FacilitatorClient, HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import type { SupportedResponse } from "@x402/core/types";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/facilitator";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isAddress,
  publicActions,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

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

export type Settlement =
  | { kind: "facilitator"; url: string }
  | { kind: "self"; address: Address };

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

/** An http(s) URL from the environment, or the reason it is not one. */
function url(name: string, value: string): { ok: string } | { problem: string } {
  try {
    const { protocol } = new URL(value);
    if (protocol === "https:" || protocol === "http:") return { ok: value };
  } catch {
    // Reported below.
  }
  return { problem: `${name} is not an http(s) URL.` };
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
    problems.push("X402_PAY_TO is not an address (0x followed by 40 hex characters).");
  } else {
    payTo = getAddress(payToSetting);
  }

  const priceSetting = env("X402_PRICE") || DEFAULT_PRICE;
  const amount = PRICE.exec(priceSetting)?.[1];
  let price = DEFAULT_PRICE;
  if (!amount || Number(amount) <= 0) {
    problems.push('X402_PRICE is not a price in US dollars such as "$0.001".');
  } else {
    price = `$${amount}`;
  }

  const settlerKey = env("X402_SETTLER_KEY");
  let settlement: Settlement;
  if (settlerKey) {
    if (KEY.test(settlerKey)) {
      const hex = settlerKey.startsWith("0x") ? settlerKey : `0x${settlerKey}`;
      settlement = { kind: "self", address: privateKeyToAccount(hex as `0x${string}`).address };
    } else {
      // Never quoted back: it may be a real key with a typo in it.
      problems.push("X402_SETTLER_KEY is not a private key (64 hex characters). Its value is not shown.");
      settlement = { kind: "self", address: "0x0000000000000000000000000000000000000000" };
    }
  } else {
    const configured = env("X402_FACILITATOR_URL") || DEFAULT_FACILITATOR_URL;
    const checked = url("X402_FACILITATOR_URL", configured);
    if ("problem" in checked) problems.push(checked.problem);
    settlement = { kind: "facilitator", url: "ok" in checked ? checked.ok : DEFAULT_FACILITATOR_URL };
  }

  const rpc = env("X402_RPC_URL");
  if (rpc) {
    const checked = url("X402_RPC_URL", rpc);
    if ("problem" in checked) problems.push(checked.problem);
  }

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
  return rpc ? http(rpc) : getRpcTransport(CHAIN);
}

/** A client that reads this app's chain. */
export function publicClient() {
  return createPublicClient({ chain: toViemChain(CHAIN), transport: transport() });
}

/** The facilitator that verifies and settles payments: PayAI's, another, or this server. */
function facilitator(current: Settings): FacilitatorClient {
  if (current.settlement.kind === "facilitator") {
    return new HTTPFacilitatorClient({ url: current.settlement.url });
  }
  const key = env("X402_SETTLER_KEY");
  const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`);
  const client = createWalletClient({
    account,
    chain: toViemChain(CHAIN),
    transport: transport(),
  }).extend(publicActions);
  // What the facilitator needs of a wallet: read, check a signature, send, wait.
  const signer = toFacilitatorEvmSigner({
    address: account.address,
    getCode: (args) => client.getCode(args),
    readContract: (args) => client.readContract({ ...args, args: args.args ?? [] } as never),
    verifyTypedData: (args) => client.verifyTypedData(args as never),
    writeContract: (args) => client.writeContract({ ...args, args: args.args ?? [] } as never),
    sendTransaction: (args) => client.sendTransaction(args),
    waitForTransactionReceipt: (args) => client.waitForTransactionReceipt(args),
  });
  const local = new x402Facilitator();
  registerExactEvmScheme(local, { signer, networks: NETWORK });
  return {
    verify: (payload, requirements) => local.verify(payload, requirements),
    settle: (payload, requirements) => local.settle(payload, requirements),
    getSupported: async () => local.getSupported() as SupportedResponse,
  };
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
  __x402Server?: x402ResourceServer;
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

/** The x402 resource server, made on first use with the settings of that moment. */
export function resourceServer(): x402ResourceServer {
  if (shared.__x402Server) return shared.__x402Server;
  const server = new x402ResourceServer(facilitator(settings())).register(
    NETWORK,
    new ExactEvmScheme(),
  );
  server.onAfterSettle(async ({ result, requirements }) => {
    if (!result.success) return;
    recordPayment({
      transaction: result.transaction,
      payer: result.payer ?? "",
      amount: requirements.amount,
      at: new Date().toISOString(),
    });
  });
  shared.__x402Server = server;
  return server;
}
