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

/** A USDC event in a log, or undefined for any other log. */
function usdcEvent(
  log: SettlementReceipt["logs"][number],
  token: Usdc,
): ReturnType<typeof decodeEventLog<typeof USDC_EVENTS>> | undefined {
  if (getAddress(log.address) !== token.address) return undefined;
  try {
    return decodeEventLog({
      abi: USDC_EVENTS,
      data: log.data,
      topics: log.topics as [Hex, ...Hex[]],
    });
  } catch {
    return undefined; // Another of the token's events.
  }
}

/**
 * Check `receipt` against `expected`. USDC's transferWithAuthorization logs
 * AuthorizationUsed and then, as the very next log, the Transfer it makes; so
 * the Transfer that counts is the one right after this authorization's
 * AuthorizationUsed, not any Transfer of the same parties elsewhere in the
 * transaction (a settlement can carry several payments).
 */
export function checkReceipt(receipt: SettlementReceipt, expected: Expected): Checked {
  const block = receipt.blockNumber;
  if (receipt.status !== "success") {
    return { settled: false, why: "the transaction reverted", block };
  }
  const at = receipt.logs.findIndex((log) => {
    const event = usdcEvent(log, expected.token);
    return (
      event?.eventName === "AuthorizationUsed" &&
      getAddress(event.args.authorizer) === expected.payer &&
      event.args.nonce.toLowerCase() === expected.nonce.toLowerCase()
    );
  });
  if (at === -1) {
    return {
      settled: false,
      why: "the transaction does not use this payment's authorization (no AuthorizationUsed for its nonce)",
      block,
    };
  }
  const next = receipt.logs[at + 1];
  const transfer = next ? usdcEvent(next, expected.token) : undefined;
  if (
    transfer?.eventName !== "Transfer" ||
    getAddress(transfer.args.from) !== expected.payer ||
    getAddress(transfer.args.to) !== expected.payTo ||
    transfer.args.value !== expected.amount
  ) {
    return {
      settled: false,
      why: "the transaction does not move the amount from the payer to the address that was to be paid",
      block,
    };
  }
  return { settled: true, block };
}

/** How long a settlement's receipt is waited for: the server said it was sent, so it should be quick. */
export const SETTLEMENT_RECEIPT_TIMEOUT_MS = 10_000;

/** Read the receipt of `hash` on `chain` and check it. Never throws. Stops waiting once `signal` aborts. */
export async function verifySettlement(
  chain: AvaChain,
  hash: string,
  expected: Expected,
  signal?: AbortSignal,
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
    if (signal?.aborted) {
      return { settled: false, why: "the client stopped waiting before the receipt could be read" };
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
 * used (settled, by whichever transaction), or undefined when the chain cannot
 * say.
 *
 * `expiredAt` is for one that has expired, in Unix seconds. "Not used" is then
 * final, so it is taken only from a block that is not older than that: the node
 * that answers can be behind the chain, and this machine's clock ahead of it.
 */
export async function authorizationUsed(
  chain: AvaChain,
  token: Usdc,
  payer: Address,
  nonce: Hex,
  expiredAt?: bigint,
): Promise<boolean | undefined> {
  const client = getPublicClient(chain);
  try {
    const block = expiredAt === undefined ? undefined : await client.getBlock();
    const used = (await client.readContract({
      address: token.address,
      abi: AUTHORIZATION_STATE_ABI,
      functionName: "authorizationState",
      args: [payer, nonce],
      ...(block ? { blockNumber: block.number } : {}),
    })) as boolean;
    if (!used && block && expiredAt !== undefined && block.timestamp < expiredAt) return undefined;
    return used;
  } catch {
    return undefined;
  }
}

/** The widest block range one eth_getLogs request asks for: Avalanche's public endpoints refuse more. */
export const LOG_RANGE = 100n;

/**
 * The transaction that used `payer`'s authorization with `nonce`, found by
 * USDC's AuthorizationUsed log between `fromBlock` and `toBlock` (the latest
 * block when not given), or undefined when there is none in that range.
 * Throws when the chain cannot be asked.
 */
export async function findSettlement(
  chain: AvaChain,
  token: Usdc,
  payer: Address,
  nonce: Hex,
  fromBlock: bigint,
  toBlock?: bigint,
): Promise<Hex | undefined> {
  const client = getPublicClient(chain);
  const last = toBlock ?? (await client.getBlockNumber({ cacheTime: 0 }));
  const event = USDC_EVENTS.find((item) => item.name === "AuthorizationUsed");
  for (let from = fromBlock; from <= last; from += LOG_RANGE) {
    const to = from + LOG_RANGE - 1n < last ? from + LOG_RANGE - 1n : last;
    const logs = await client.getLogs({
      address: token.address,
      event,
      args: { authorizer: payer, nonce },
      fromBlock: from,
      toBlock: to,
    });
    const found = logs.find((log) => log.transactionHash);
    if (found?.transactionHash) return found.transactionHash;
  }
  return undefined;
}

/** How long the chain is asked about a payment after the server was sent it, in all. */
export const SETTLEMENT_CHECK_TIMEOUT_MS = 15_000;

/**
 * How long a question is asked again while its answer leaves out something that
 * should be there: the node that answers can be a moment behind the one the
 * settlement went through, or behind the one that was asked before.
 */
export const NODE_LAG_MS = 5_000;

/** What a server said about the settlement of a payment it was sent. */
export interface Claim {
  /** The transaction it names, if it names one. */
  transaction?: Hex;
  /** Why it does not say that this transaction settled the payment. Left out when it does. */
  why?: string;
  /** Whether it says that it did not settle the payment, or did not take it. */
  denied?: boolean;
}

/** What became of a payment, as the chain shows it. */
export type Outcome =
  | {
      settled: true;
      transaction: Hex;
      block: bigint;
      /** Whether it was found by its log on chain, because the server did not name it. */
      found: boolean;
    }
  | {
      settled: false;
      /** Whether USDC's contract says it was used all the same: the money has left the wallet. */
      used: boolean;
      transaction?: Hex;
      block?: bigint;
      why: string;
    };

/** Added to why a payment is not reported as settled, when it was used all the same. */
const USED =
  "; USDC's contract says the authorization was used, in a transaction this server could not find or check";

/**
 * Whether a payment the server was sent has settled. The chain may know better
 * than the server: when the transaction it names does not hold, or it names
 * none, USDC's contract is asked whether the authorization was used, and the
 * transaction that used it is looked for from `fromBlock` on.
 *
 * Never throws, and stops after SETTLEMENT_CHECK_TIMEOUT_MS whatever the nodes
 * do: what was paid for should not wait for a node that hangs.
 */
export async function settlementOf(
  claim: Claim,
  payment: { chain: AvaChain; expected: Expected; fromBlock?: bigint; usableUntil: string },
  signal?: AbortSignal,
): Promise<Outcome> {
  const { chain, expected, fromBlock, usableUntil } = payment;
  const { token, payer, nonce } = expected;
  const named = claim.transaction === undefined ? {} : { transaction: claim.transaction };
  const started = clock.now();
  const askAgain = (since: number) => !signal?.aborted && clock.now() - since < NODE_LAG_MS;
  let used: boolean | undefined;

  const ask = async (): Promise<Outcome> => {
    const claimed: Checked =
      claim.why === undefined && claim.transaction
        ? await verifySettlement(chain, claim.transaction, expected, signal)
        : { settled: false, why: claim.why ?? "the server names no transaction" };
    if (claimed.settled) {
      const transaction = claim.transaction as Hex;
      return { settled: true, transaction, block: claimed.block, found: false };
    }
    const unsettled = (more: string): Outcome => ({
      ...claimed,
      ...named,
      used: used === true,
      why: claimed.why + more,
    });
    used = await authorizationUsed(chain, token, payer, nonce);
    // Not waited for when the server says so too.
    while (used === false && !claim.denied && askAgain(started)) {
      await clock.sleep(1_000);
      used = await authorizationUsed(chain, token, payer, nonce);
    }
    if (used === undefined) return unsettled("");
    if (!used) {
      return unsettled(
        `; USDC's contract says it has not been used, and it can be until ${usableUntil}`,
      );
    }
    const search = async (): Promise<Hex | undefined> => {
      if (fromBlock === undefined) return undefined;
      try {
        return await findSettlement(chain, token, payer, nonce, fromBlock);
      } catch {
        return undefined;
      }
    };
    const searching = clock.now();
    let found = await search();
    while (!found && fromBlock !== undefined && askAgain(searching)) {
      await clock.sleep(1_000);
      found = await search();
    }
    // Read the way a named one is: its receipt can be a moment behind its log.
    const checked = found ? await verifySettlement(chain, found, expected, signal) : undefined;
    if (found && checked?.settled) {
      return { settled: true, transaction: found, block: checked.block, found: true };
    }
    return unsettled(USED);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => {
      const why = `${chain.name} did not answer within ${SETTLEMENT_CHECK_TIMEOUT_MS / 1000} seconds`;
      resolve({
        settled: false,
        used: used === true,
        ...named,
        why: `${claim.why ? `${claim.why}; ` : ""}${why}${used ? USED : ""}`,
      });
    }, SETTLEMENT_CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ask(), late]);
  } finally {
    clearTimeout(timer);
  }
}
