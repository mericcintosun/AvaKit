/**
 * Whether an x402 payment was settled: read from the chain, not from the server.
 *
 * A server that was paid says which transaction settled the payment. That is a
 * claim. It is checked here against the transaction's receipt: the transaction
 * succeeded, and USDC's own contract logged that it used this authorization
 * (AuthorizationUsed, with the payer and the nonce that was signed) and moved
 * exactly the amount from the payer to the address that was to be paid
 * (Transfer). Only then does a payment count as settled.
 */

import { type AvaChain, getPublicClient } from "@avakit/core";
import {
  type Address,
  decodeEventLog,
  getAddress,
  type Hex,
  isHash,
  parseAbi,
  TransactionReceiptNotFoundError,
} from "viem";
import { reasonOf } from "../errors.js";
import { clock } from "../time.js";
import type { Usdc } from "./usdc.js";

export const USDC_EVENTS = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
]);

export const AUTHORIZATION_STATE_ABI = parseAbi([
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);

/** What a settlement has to show. */
export interface Expected {
  token: Usdc;
  payer: Address;
  payTo: Address;
  /** Millionths of a USDC. */
  amount: bigint;
  nonce: Hex;
}

export type Checked =
  | { settled: true; block: bigint }
  | { settled: false; why: string; block?: bigint };

/** A receipt, as far as a settlement is read from one. */
export interface SettlementReceipt {
  status: "success" | "reverted";
  blockNumber: bigint;
  logs: readonly { address: string; data: Hex; topics: readonly Hex[] }[];
}

/** Check `receipt` against `expected`. */
export function checkReceipt(receipt: SettlementReceipt, expected: Expected): Checked {
  const block = receipt.blockNumber;
  if (receipt.status !== "success") {
    return { settled: false, why: "the transaction reverted", block };
  }
  let used = false;
  let moved = false;
  for (const entry of receipt.logs) {
    if (getAddress(entry.address) !== expected.token.address) continue;
    let event: ReturnType<typeof decodeEventLog<typeof USDC_EVENTS>>;
    try {
      event = decodeEventLog({
        abi: USDC_EVENTS,
        data: entry.data,
        topics: entry.topics as [Hex, ...Hex[]],
      });
    } catch {
      continue; // Another of the token's events.
    }
    if (
      event.eventName === "AuthorizationUsed" &&
      getAddress(event.args.authorizer) === expected.payer &&
      event.args.nonce.toLowerCase() === expected.nonce.toLowerCase()
    ) {
      used = true;
    }
    if (
      event.eventName === "Transfer" &&
      getAddress(event.args.from) === expected.payer &&
      getAddress(event.args.to) === expected.payTo &&
      event.args.value === expected.amount
    ) {
      moved = true;
    }
  }
  if (!used) {
    return {
      settled: false,
      why: "the transaction does not use this payment's authorization (no AuthorizationUsed for its nonce)",
      block,
    };
  }
  if (!moved) {
    return {
      settled: false,
      why: "the transaction does not move the amount from the payer to the address that was to be paid",
      block,
    };
  }
  return { settled: true, block };
}

/** How long a settlement's receipt is waited for: the server said it was sent, so it should be quick. */
export const SETTLEMENT_RECEIPT_TIMEOUT_MS = 60_000;

/** Read the receipt of `hash` on `chain` and check it. Never throws. */
export async function verifySettlement(
  chain: AvaChain,
  hash: string,
  expected: Expected,
): Promise<Checked> {
  if (!isHash(hash))
    return { settled: false, why: `${JSON.stringify(hash)} is not a transaction hash` };
  const client = getPublicClient(chain);
  const started = clock.now();
  let trouble = "";
  for (;;) {
    try {
      return checkReceipt(await client.getTransactionReceipt({ hash }), expected);
    } catch (error) {
      // No receipt yet is the normal answer at first; anything else is worth saying.
      trouble = error instanceof TransactionReceiptNotFoundError ? "" : reasonOf(error);
    }
    const waited = clock.now() - started;
    if (waited >= SETTLEMENT_RECEIPT_TIMEOUT_MS) {
      return {
        settled: false,
        why:
          `${chain.name} had no receipt for ${hash} after ${SETTLEMENT_RECEIPT_TIMEOUT_MS / 1000} ` +
          `seconds${trouble ? ` (the node's last answer: ${trouble})` : ""}`,
      };
    }
    await clock.sleep(waited < 5_000 ? 500 : 1_000);
  }
}

/**
 * Whether USDC's contract says the authorization with `nonce` from `payer` was
 * used (settled, by whichever transaction), or undefined when the chain could
 * not be asked.
 */
export async function authorizationUsed(
  chain: AvaChain,
  token: Usdc,
  payer: Address,
  nonce: Hex,
): Promise<boolean | undefined> {
  try {
    return (await getPublicClient(chain).readContract({
      address: token.address,
      abi: AUTHORIZATION_STATE_ABI,
      functionName: "authorizationState",
      args: [payer, nonce],
    })) as boolean;
  } catch {
    return undefined;
  }
}
