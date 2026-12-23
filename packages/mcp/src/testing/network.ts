/**
 * Test helper: a fake Avalanche behind a stubbed global `fetch`.
 *
 * The signing tools are tested against this instead of against mocks of viem,
 * so that everything on this side of the network boundary is the real thing:
 * the real transport, the real fee and gas logic, and above all the real
 * signature. A node here decodes each raw transaction it is sent and recovers
 * who signed it, which is what lets a test assert the properties that matter —
 * which chain id was signed, how much value, from which address — rather than
 * that some function was called.
 *
 * A chain can have more than one RPC endpoint: @avakit/core moves on to the
 * next one when a request fails. Every endpoint of a chain reaches the same
 * node here, so whatever a test makes the node do holds on all of them, as it
 * does when the trouble is the chain's rather than one endpoint's.
 *
 * Nothing leaves the process: a request to any URL that is not an endpoint of
 * the two chains or the faucet is recorded in `strays` and fails. Undo the stub
 * with `vi.unstubAllGlobals()` in an `afterEach`.
 */

import { type AvaChain, cChain, fuji, toViemChain } from "@avakit/core";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  getContractAddress,
  type Hex,
  keccak256,
  numberToHex,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  recoverTypedDataAddress,
  toHex,
} from "viem";
import { vi } from "vitest";
import { DEFAULT_FAUCET_URL } from "../faucet.js";
import { clock } from "../time.js";
import { USDC_EVENTS } from "../x402/settlement.js";
import { type Usdc, usdcOn } from "../x402/usdc.js";

/** A JSON-RPC error a node answers with. */
export interface RpcFailure {
  code: number;
  message: string;
  data?: Hex;
}

/** A transaction a node accepted, decoded, with its recovered signer. */
export interface SentTransaction {
  hash: Hex;
  from: Address;
  /** Null for a contract creation. */
  to: Address | null;
  data: Hex;
  value: bigint;
  chainId: number;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  type: string;
  /** The address the creation produced, when it was one. */
  created: Address | null;
}

type Handler = (params: unknown[]) => unknown;

/** The first parameter of `eth_call` and `eth_estimateGas`, as far as this node reads it. */
interface CallRequest {
  from?: string;
  value?: string;
  gasPrice?: string;
  maxFeePerGas?: string;
}

const key = (address: string) => address.toLowerCase();
const hex = (value: bigint | number) => numberToHex(value);
const ZERO_HASH = `0x${"00".repeat(32)}` as const;

/** Code a successful creation leaves behind: anything that is not empty. */
const RUNTIME_CODE = "0x6080604052" as const;

/** A log in a receipt, as the node answers it. */
export interface RpcLog {
  address: string;
  topics: Hex[];
  data: Hex;
  [field: string]: unknown;
}

/** The filter of an eth_getLogs request, as far as this node reads it. */
interface LogFilter {
  address?: string;
  fromBlock?: string;
  toBlock?: string;
  topics?: (string | string[] | null)[];
}

/** The address a fake facilitator settles payments from. */
export const RELAYER = "0x00000000000000000000000000000000000fac17" as Address;

const USDC_READS = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);

/** The two logs USDC writes when an authorization moves `amount` from `payer` to `payTo`. */
export function usdcLogs(
  token: Address,
  payer: Address,
  payTo: Address,
  amount: bigint,
  nonce: Hex,
): RpcLog[] {
  return [
    {
      address: token,
      topics: encodeEventTopics({
        abi: USDC_EVENTS,
        eventName: "AuthorizationUsed",
        args: { authorizer: payer, nonce },
      }) as Hex[],
      data: "0x",
    },
    {
      address: token,
      topics: encodeEventTopics({
        abi: USDC_EVENTS,
        eventName: "Transfer",
        args: { from: payer, to: payTo },
      }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [amount]),
    },
  ];
}

/**
 * Every URL a client may send the chain's JSON-RPC requests to, as `fetch`
 * sees them: `rpcUrl` first, then the endpoints @avakit/core falls back to,
 * which `toViemChain` lists in the order they are tried.
 */
function endpointsOf(chain: AvaChain): string[] {
  const listed = [chain.rpcUrl, ...toViemChain(chain).rpcUrls.default.http];
  return [...new Set(listed.map((url) => new URL(url).href))];
}

export class FakeNode {
  /** The chain's primary RPC URL as `fetch` sees it: the one a request tries first. */
  readonly url: string;
  /** Every endpoint of the chain, `url` first. Each of them reaches this node. */
  readonly urls: readonly string[];
  /** What `eth_chainId` answers. */
  chainId: number;

  /** Every JSON-RPC call received, in order, with the endpoint it came in at. */
  readonly calls: { method: string; params: unknown[]; url: string }[] = [];
  /** Every transaction accepted, in order. */
  readonly sent: SentTransaction[] = [];

  // ── Knobs: how this node behaves ──────────────────────────────────────────
  gasEstimate = 120_000n;
  baseFee = 1_000_000_000n;
  priorityFee = 500_000_000n;
  /** `eth_estimateGas` answers with this error. */
  estimateFailure: RpcFailure | undefined;
  /** `eth_call` answers with this error instead of `callResult`. */
  callFailure: RpcFailure | undefined;
  callResult: Hex = "0x";
  /** The status transactions are mined with. */
  status: "success" | "reverted" = "success";
  /** Leave `contractAddress` out of a creation's receipt. */
  omitContractAddress = false;
  /** Creations succeed but leave no code behind. */
  emptyCreations = false;
  /** `eth_getTransactionReceipt` answers "not yet" this many times per transaction. */
  receiptDelay = 0;
  /** Never hand out a receipt: the transaction stays pending. */
  neverMine = false;
  /** `eth_getCode` answers "0x" this many times for a contract that was just created. */
  codeDelay = 0;
  /** `eth_getTransactionCount` keeps answering the old count this many times after a transaction. */
  nonceLag = 0;
  /** USDC's `authorizationState` answers "not used" this many more times once it is: a node that is behind. */
  authorizationLag = 0;
  /** `eth_getLogs` finds nothing this many times: a node that is behind the one that wrote the logs. */
  logLag = 0;
  /** How far the newest block's time is behind this machine's clock, in milliseconds. */
  blockAge = 0;
  /** The whole node is unreachable: every request fails at the network. */
  down = false;
  /** The node is up but answers every request with this HTTP status. */
  httpStatus: number | undefined;
  /** Take the next request for this method, then lose the answer on the way back. */
  loseAnswerTo: string | undefined;

  private readonly overrides = new Map<string, Handler>();
  private readonly balances = new Map<string, bigint>();
  private readonly nonces = new Map<string, number>();
  private readonly code = new Map<string, { code: Hex; hidden: number }>();
  private readonly mined = new Map<
    Hex,
    { transaction: SentTransaction; polls: number; block: bigint; logs?: RpcLog[] }
  >();
  /** USDC on this chain, which `eth_call` answers balanceOf and authorizationState for. */
  readonly usdc: Usdc | undefined;
  private readonly usdcBalances = new Map<string, bigint>();
  private readonly usedAuthorizations = new Set<string>();
  private readonly arriving: { address: string; wei: bigint; reads: number }[] = [];
  private staleNonce: { address: string; count: number; reads: number } | undefined;
  private block = 1_000n;

  constructor(chain: AvaChain) {
    this.url = new URL(chain.rpcUrl).href;
    this.urls = endpointsOf(chain);
    this.chainId = chain.id;
    this.usdc = usdcOn(chain.id);
  }

  usdcOf(address: string): bigint {
    return this.usdcBalances.get(key(address)) ?? 0n;
  }

  setUsdc(address: string, amount: bigint): void {
    this.usdcBalances.set(key(address), amount);
  }

  /** Whether USDC's contract would say the authorization was used. */
  authorizationUsed(payer: string, nonce: string): boolean {
    return this.usedAuthorizations.has(`${key(payer)}:${nonce.toLowerCase()}`);
  }

  /**
   * Settle an x402 payment as a facilitator would: a transaction from
   * `RELAYER` to USDC that uses the authorization (AuthorizationUsed) and moves
   * the amount (Transfer), mined at once. `logs` replaces what it logs, for a
   * settlement that is not what it claims. Returns its hash.
   */
  settlePayment(payment: {
    payer: Address;
    payTo: Address;
    amount: bigint;
    nonce: Hex;
    status?: "success" | "reverted";
    logs?: RpcLog[];
  }): Hex {
    const token = this.usdc;
    if (!token) throw new Error(`no USDC on chain ${this.chainId}`);
    this.block += 1n;
    const hash = keccak256(toHex(`settlement:${payment.nonce}:${this.block}`));
    const logs =
      payment.logs ??
      usdcLogs(token.address, payment.payer, payment.payTo, payment.amount, payment.nonce);
    const transaction: SentTransaction = {
      hash,
      from: RELAYER,
      to: token.address,
      data: "0x",
      value: 0n,
      chainId: this.chainId,
      nonce: 0,
      gas: 90_000n,
      maxFeePerGas: this.baseFee + this.priorityFee,
      maxPriorityFeePerGas: this.priorityFee,
      type: "eip1559",
      created: null,
    };
    this.mined.set(hash, {
      transaction,
      polls: 0,
      block: this.block,
      logs: logs.map((log, index) => ({
        ...log,
        blockNumber: hex(this.block),
        blockHash: ZERO_HASH,
        transactionHash: hash,
        transactionIndex: "0x0",
        logIndex: hex(index),
        removed: false,
      })),
    });
    if (payment.status !== "reverted") {
      this.usedAuthorizations.add(`${key(payment.payer)}:${payment.nonce.toLowerCase()}`);
      this.setUsdc(payment.payer, this.usdcOf(payment.payer) - payment.amount);
      this.setUsdc(payment.payTo, this.usdcOf(payment.payTo) + payment.amount);
    } else {
      this.revertedSettlements.add(hash);
    }
    return hash;
  }

  /** Mine `count` empty blocks. */
  mine(count: number): void {
    this.block += BigInt(count);
  }

  private readonly revertedSettlements = new Set<Hex>();

  /** Answer `method` with this handler: return the result, or throw an `RpcFailure`. */
  override(method: string, handler: Handler): void {
    this.overrides.set(method, handler);
  }

  balanceOf(address: string): bigint {
    return this.balances.get(key(address)) ?? 0n;
  }

  setBalance(address: string, wei: bigint): void {
    this.balances.set(key(address), wei);
  }

  /** Credit `wei` once the balance has been read `reads` more times. */
  creditLater(address: string, wei: bigint, reads: number): void {
    if (reads <= 0) this.setBalance(address, this.balanceOf(address) + wei);
    else this.arriving.push({ address: key(address), wei, reads });
  }

  /** Put code at an address, as if a contract had been deployed there earlier. */
  setCode(address: string, code: Hex = RUNTIME_CODE): void {
    this.code.set(key(address), { code, hidden: 0 });
  }

  /**
   * The parameters of the calls made to one method, at every endpoint or only
   * at the one given. A request tries the first endpoint first, so the calls at
   * `url` count the times something was asked, however many endpoints a failed
   * request then went on to.
   */
  callsTo(method: string, at?: string): unknown[][] {
    return this.calls
      .filter((call) => call.method === method && (at === undefined || call.url === at))
      .map((call) => call.params);
  }

  async handle(init: RequestInit | undefined, url: string = this.url): Promise<Response> {
    if (this.down) throw new TypeError("fetch failed");
    if (this.httpStatus) return new Response("upstream error", { status: this.httpStatus });
    const request = JSON.parse(String(init?.body)) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    const params = request.params ?? [];
    this.calls.push({ method: request.method, params, url });

    let payload: object;
    try {
      const handler = this.overrides.get(request.method) ?? this.defaults[request.method];
      if (!handler) throw { code: -32601, message: `fake node: no handler for ${request.method}` };
      payload = { jsonrpc: "2.0", id: request.id, result: await handler(params) };
    } catch (error) {
      if (error instanceof Error) throw error;
      payload = { jsonrpc: "2.0", id: request.id, error };
    }
    if (this.loseAnswerTo === request.method) {
      this.loseAnswerTo = undefined;
      throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  private readonly defaults: Record<string, Handler> = {
    eth_chainId: () => hex(this.chainId),
    eth_blockNumber: () => hex(this.block),
    eth_getLogs: ([filter]) => this.logsMatching(filter as LogFilter),
    eth_gasPrice: () => hex(this.baseFee + this.priorityFee),
    eth_maxPriorityFeePerGas: () => hex(this.priorityFee),
    eth_getBlockByNumber: () => ({
      number: hex(this.block),
      hash: ZERO_HASH,
      parentHash: ZERO_HASH,
      timestamp: hex(Math.floor((clock.now() - this.blockAge) / 1000)),
      baseFeePerGas: hex(this.baseFee),
      gasLimit: hex(15_000_000),
      gasUsed: hex(0),
      transactions: [],
    }),
    eth_getBalance: ([address]) => {
      for (const credit of this.arriving) {
        if (credit.address !== key(String(address)) || credit.reads <= 0) continue;
        credit.reads -= 1;
        if (credit.reads === 0) {
          this.setBalance(credit.address, this.balanceOf(credit.address) + credit.wei);
        }
      }
      return hex(this.balanceOf(String(address)));
    },
    eth_getTransactionCount: ([address]) => {
      const who = key(String(address));
      if (this.staleNonce?.address === who && this.staleNonce.reads > 0) {
        this.staleNonce.reads -= 1;
        return hex(this.staleNonce.count);
      }
      return hex(this.nonces.get(who) ?? 0);
    },
    eth_getCode: ([address]) => {
      const entry = this.code.get(key(String(address)));
      if (!entry) return "0x";
      if (entry.hidden > 0) {
        entry.hidden -= 1;
        return "0x";
      }
      return entry.code;
    },
    eth_estimateGas: ([request]) => {
      if (this.estimateFailure) throw this.estimateFailure;
      this.requireFunds(request as CallRequest);
      return hex(this.gasEstimate);
    },
    eth_call: ([request]) => {
      if (this.callFailure) throw this.callFailure;
      const call = request as CallRequest & { to?: string; data?: Hex; input?: Hex };
      if (this.usdc && call.to && key(call.to) === key(this.usdc.address)) {
        return this.usdcCall(call.data ?? call.input ?? "0x");
      }
      this.requireFunds(call);
      return this.callResult;
    },
    eth_sendRawTransaction: async ([raw]) => this.accept(raw as Hex),
    eth_getTransactionByHash: ([hash]) => {
      const entry = this.mined.get(hash as Hex);
      if (!entry) return null;
      const { transaction } = entry;
      return {
        hash: transaction.hash,
        from: transaction.from,
        to: transaction.to,
        nonce: hex(transaction.nonce),
        input: transaction.data,
        value: hex(transaction.value),
      };
    },
    eth_getTransactionReceipt: ([hash]) => {
      const entry = this.mined.get(hash as Hex);
      if (!entry || this.neverMine) return null;
      if (entry.polls < this.receiptDelay) {
        entry.polls += 1;
        return null;
      }
      const { transaction } = entry;
      return {
        transactionHash: transaction.hash,
        transactionIndex: "0x0",
        blockHash: ZERO_HASH,
        blockNumber: hex(entry.block),
        from: transaction.from,
        to: transaction.to,
        contractAddress: this.omitContractAddress ? null : transaction.created,
        cumulativeGasUsed: hex(transaction.gas),
        gasUsed: hex(transaction.gas),
        effectiveGasPrice: hex(this.baseFee + this.priorityFee),
        logs: entry.logs ?? [],
        logsBloom: `0x${"00".repeat(256)}`,
        status:
          this.revertedSettlements.has(transaction.hash) ||
          (entry.logs === undefined && this.status !== "success")
            ? "0x0"
            : "0x1",
        type: "0x2",
      };
    },
  };

  /** The logs of mined transactions that `filter` selects, as eth_getLogs answers. */
  private logsMatching(filter: LogFilter): RpcLog[] {
    const from = filter.fromBlock ? BigInt(filter.fromBlock) : 0n;
    const to = filter.toBlock && filter.toBlock !== "latest" ? BigInt(filter.toBlock) : this.block;
    // What api.avax-test.network and api.avax.network answer to more than 100 blocks.
    if (to - from >= 100n) {
      throw {
        code: -32602,
        message:
          "block range too large: total block range in this request exceeds the maximum of 100 blocks",
      };
    }
    if (this.logLag > 0) {
      this.logLag -= 1;
      return [];
    }
    const found: RpcLog[] = [];
    for (const entry of this.mined.values()) {
      if (!entry.logs || entry.block < from || entry.block > to) continue;
      if (this.revertedSettlements.has(entry.transaction.hash)) continue;
      for (const log of entry.logs) {
        if (filter.address && key(log.address) !== key(filter.address)) continue;
        const wanted = filter.topics ?? [];
        const matches = wanted.every(
          (topic, index) =>
            topic === null ||
            topic === undefined ||
            (Array.isArray(topic)
              ? topic.some((one) => one.toLowerCase() === log.topics[index]?.toLowerCase())
              : topic.toLowerCase() === log.topics[index]?.toLowerCase()),
        );
        if (matches) found.push(log);
      }
    }
    return found;
  }

  /** USDC's two read functions the x402 tools use, answered from this node's books. */
  private usdcCall(data: Hex): Hex {
    const { functionName, args } = decodeFunctionData({ abi: USDC_READS, data });
    if (functionName === "balanceOf") {
      return encodeAbiParameters([{ type: "uint256" }], [this.usdcOf(args[0])]);
    }
    let used = this.authorizationUsed(args[0], args[1]);
    if (used && this.authorizationLag > 0) {
      this.authorizationLag -= 1;
      used = false;
    }
    return encodeAbiParameters([{ type: "bool" }], [used]);
  }

  /**
   * What a node does with a call or an estimate that names a price: it refuses
   * when the sender could not pay that price, or could not send that value. A
   * request with no price in it is not held to the sender's balance — which is
   * what lets an empty wallet be given an estimate at all.
   */
  private requireFunds(request: CallRequest): void {
    const price = request.maxFeePerGas ?? request.gasPrice;
    const value = BigInt(request.value ?? 0);
    const needed = (price ? this.gasEstimate * BigInt(price) : 0n) + value;
    const balance = this.balanceOf(request.from ?? "");
    if (needed > balance) {
      throw {
        code: -32000,
        message: `insufficient funds for gas * price + value: address ${request.from} have ${balance} want ${needed}`,
      };
    }
  }

  /**
   * What a node does with a raw transaction: check it the way a node would, then
   * mine it. Public so that a test's own handler can take one and then misbehave.
   */
  async accept(raw: Hex): Promise<Hex> {
    const hash = keccak256(raw);
    if (this.mined.has(hash)) throw { code: -32000, message: "already known" };

    const parsed = parseTransaction(raw);
    const from = await recoverTransactionAddress({ serializedTransaction: raw as never });
    if (parsed.chainId !== this.chainId) {
      throw {
        code: -32000,
        message: `invalid chain id for signer: have ${parsed.chainId} want ${this.chainId}`,
      };
    }
    const expected = this.nonces.get(key(from)) ?? 0;
    const nonce = parsed.nonce ?? 0;
    if (nonce < expected) throw { code: -32000, message: "nonce too low" };
    if (nonce > expected) throw { code: -32000, message: "nonce too high" };

    const gas = parsed.gas ?? 0n;
    const value = parsed.value ?? 0n;
    const upfront = gas * (parsed.maxFeePerGas ?? 0n) + value;
    if (this.balanceOf(from) < upfront) {
      throw {
        code: -32000,
        message: `insufficient funds for gas * price + value: address ${from} have ${this.balanceOf(from)} want ${upfront}`,
      };
    }

    const created = parsed.to
      ? null
      : (getContractAddress({ from, nonce: BigInt(nonce) }).toLowerCase() as Address);
    const transaction: SentTransaction = {
      hash,
      from,
      to: parsed.to ?? null,
      data: parsed.data ?? "0x",
      value,
      chainId: parsed.chainId,
      nonce,
      gas,
      maxFeePerGas: parsed.maxFeePerGas ?? 0n,
      maxPriorityFeePerGas: parsed.maxPriorityFeePerGas ?? 0n,
      type: parsed.type ?? "",
      created,
    };

    this.block += 1n;
    this.sent.push(transaction);
    this.mined.set(hash, { transaction, polls: 0, block: this.block });
    this.staleNonce = { address: key(from), count: expected, reads: this.nonceLag };
    this.nonces.set(key(from), expected + 1);
    this.setBalance(from, this.balanceOf(from) - gas * (this.baseFee + this.priorityFee) - value);
    if (created && this.status === "success" && !this.emptyCreations) {
      this.code.set(key(created), { code: RUNTIME_CODE, hidden: this.codeDelay });
    }
    return hash;
  }
}

/** One scripted answer of the faucet. */
export type FaucetAnswer =
  /** Fund the address and answer 200. */
  | "fund"
  /** Fail at the network, as an unreachable host does. */
  | "network"
  /** Fail the way a request that ran out of time does. */
  | "timeout"
  /** Fund the address, then lose the answer: the caller sees a network failure. */
  | "fund-then-drop"
  | { status: number; body?: unknown; headers?: Record<string, string> };

export class FakeFaucet {
  /** Where it listens: the hosted faucet's address, unless a test moves it. */
  url = new URL(DEFAULT_FAUCET_URL).href;
  /** The parsed bodies of the requests received, in order. */
  readonly requests: { address?: string; chainId?: number }[] = [];
  /** The `init` each request was made with: method, headers, signal. */
  readonly inits: RequestInit[] = [];
  /** What one drip is worth: 0.02 AVAX, as the hosted faucet's. */
  dripWei = 20_000_000_000_000_000n;
  /** Answers given in order; once they run out, every request is funded. */
  script: FaucetAnswer[] = [];
  /** How many balance reads pass before a drip shows up in the wallet. */
  arrivalDelay = 0;

  constructor(private readonly node: FakeNode) {}

  async handle(init: RequestInit | undefined): Promise<Response> {
    const body = JSON.parse(String(init?.body)) as { address?: string; chainId?: number };
    this.requests.push(body);
    this.inits.push(init ?? {});
    const answer = this.script.shift() ?? "fund";

    if (answer === "network") {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }
    if (answer === "timeout") {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    if (answer === "fund" || answer === "fund-then-drop") {
      this.node.creditLater(String(body.address), this.dripWei, this.arrivalDelay);
      if (answer === "fund-then-drop") throw new TypeError("fetch failed");
      return Response.json({ txHash: `0x${"fa".repeat(32)}`, amount: "0.02", chainId: 43113 });
    }
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json", ...answer.headers },
    });
  }
}

/** The address a fake x402 seller is paid at. */
export const SELLER = "0x000000000000000000000000000000000000beef" as Address;

/** How a fake seller treats a payment it is sent. */
export type SellerBehaviour =
  /** Has the chain settle it, serves the resource and names the settlement. */
  | "settle"
  /** Answers 402 again, with `refusal` as the reason, and settles nothing. */
  | "refuse"
  /** Settles it and serves the resource, but says nothing about the settlement. */
  | "silent"
  /** Serves the resource and names a settlement that does not exist. */
  | "lie"
  /** Settles less than was authorized, and names that transaction. */
  | "short";

/**
 * An x402 seller at `origin`, as the protocol's server side would be: it asks
 * for payment with a 402, checks the signature it is sent the way a
 * facilitator would, and has the fake chain settle it. The headers are made
 * and read with @x402/core's own encoders.
 */
export class FakeSeller {
  readonly origin: string;
  /** What it asks for; `offer()` makes one. */
  offers: Record<string, unknown>[];
  /** Protocol version: 2 puts the offers in a PAYMENT-REQUIRED header, 1 in the body. */
  version: 1 | 2 = 2;
  description = "A test resource";
  body = '{"answer":42}';
  contentType = "application/json";
  behaviour: SellerBehaviour = "settle";
  /** The reason a "refuse" seller gives. */
  refusal = "insufficient_funds";
  /** Every request it received. */
  readonly requests: { url: string; method: string; headers: Headers; body: string }[] = [];
  /** Every payment it was sent, decoded. */
  readonly payments: PaymentPayload[] = [];
  /** The signer each payment's signature recovers to. */
  readonly signers: Address[] = [];

  constructor(
    origin: string,
    private readonly nodes: { fuji: FakeNode; cChain: FakeNode },
  ) {
    this.origin = origin;
    this.offers = [this.offer("fuji", 10_000n)];
  }

  /** An "exact" offer in USDC on `chain`, which `overrides` can change. */
  offer(
    chain: "fuji" | "c-chain",
    amount: bigint,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const token = usdcOn(chain === "fuji" ? fuji.id : cChain.id) as Usdc;
    return {
      scheme: "exact",
      network: this.version === 1 ? token.v1Network : token.network,
      asset: token.address,
      ...(this.version === 1
        ? {
            maxAmountRequired: amount.toString(),
            resource: `${this.origin}/`,
            description: this.description,
            mimeType: this.contentType,
          }
        : { amount: amount.toString() }),
      payTo: SELLER,
      maxTimeoutSeconds: 300,
      extra: { name: token.name, version: token.version },
      ...overrides,
    };
  }

  private required(url: string, error?: string): Response {
    if (this.version === 1) {
      return Response.json(
        { x402Version: 1, error: error ?? "X-PAYMENT header is required", accepts: this.offers },
        { status: 402 },
      );
    }
    const required = {
      x402Version: 2,
      ...(error ? { error } : {}),
      resource: { url, description: this.description, mimeType: this.contentType },
      accepts: this.offers,
    } as unknown as PaymentRequired;
    return new Response("{}", {
      status: 402,
      headers: {
        "content-type": "application/json",
        "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required),
      },
    });
  }

  async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const headers = new Headers(init?.headers);
    this.requests.push({
      url,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : "",
    });
    const header = headers.get("PAYMENT-SIGNATURE") ?? headers.get("X-PAYMENT");
    if (!header) return this.required(url);

    const payload = decodePaymentSignatureHeader(header);
    this.payments.push(payload);
    const { authorization, signature } = payload.payload as {
      authorization: {
        from: Address;
        to: Address;
        value: string;
        validAfter: string;
        validBefore: string;
        nonce: Hex;
      };
      signature: Hex;
    };
    const network =
      (payload as { accepted?: { network?: string } }).accepted?.network ??
      (payload as { network?: string }).network ??
      "";
    const node =
      network.endsWith(String(cChain.id)) || network === "avalanche"
        ? this.nodes.cChain
        : this.nodes.fuji;
    const token = node.usdc as Usdc;
    const signer = await recoverTypedDataAddress({
      domain: {
        name: token.name,
        version: token.version,
        chainId: node.chainId,
        verifyingContract: token.address,
      },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: {
        from: authorization.from,
        to: authorization.to,
        value: BigInt(authorization.value),
        validAfter: BigInt(authorization.validAfter),
        validBefore: BigInt(authorization.validBefore),
        nonce: authorization.nonce,
      },
      signature,
    });
    this.signers.push(signer);
    if (getAddress(signer) !== getAddress(authorization.from)) {
      return this.required(url, "invalid_exact_evm_payload_signature");
    }
    if (this.behaviour === "refuse") return this.required(url, this.refusal);

    const payment = {
      payer: getAddress(authorization.from),
      payTo: getAddress(authorization.to),
      amount: BigInt(authorization.value),
      nonce: authorization.nonce,
    };
    let transaction: Hex | undefined;
    if (this.behaviour === "lie") {
      transaction = keccak256(toHex(`no such settlement:${authorization.nonce}`));
    } else if (this.behaviour === "short") {
      transaction = node.settlePayment({
        ...payment,
        logs: usdcLogs(
          token.address,
          payment.payer,
          payment.payTo,
          payment.amount - 1n,
          payment.nonce,
        ),
      });
    } else {
      transaction = node.settlePayment(payment);
    }
    const responseHeaders: Record<string, string> = { "content-type": this.contentType };
    if (this.behaviour !== "silent") {
      responseHeaders[this.version === 1 ? "X-PAYMENT-RESPONSE" : "PAYMENT-RESPONSE"] =
        encodePaymentResponseHeader({
          success: true,
          transaction,
          network: network as `${string}:${string}`,
          payer: payment.payer,
        });
    }
    return new Response(this.body, { status: 200, headers: responseHeaders });
  }
}

export interface FakeNetwork {
  fuji: FakeNode;
  cChain: FakeNode;
  faucet: FakeFaucet;
  /** x402 sellers by origin; `seller()` adds one. */
  sellers: Map<string, FakeSeller>;
  /** Start a fake x402 seller at `origin` (http://localhost:3000, where the template serves, unless given). */
  seller(origin?: string): FakeSeller;
  /** URLs requested that are neither chain nor the faucet. A test expects none. */
  strays: string[];
}

/**
 * `answer`, or the reason `signal` aborts with as soon as it does: a real fetch
 * rejects then, however long the server still takes.
 */
async function untilAborted(answer: Promise<Response>, signal: AbortSignal | null | undefined) {
  if (!signal) return answer;
  let stop = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([answer, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Replace `fetch` with a network of two fake chains and a fake faucet. */
export function fakeNetwork(): FakeNetwork {
  const fujiNode = new FakeNode(fuji);
  const cChainNode = new FakeNode(cChain);
  const network: FakeNetwork = {
    fuji: fujiNode,
    cChain: cChainNode,
    faucet: new FakeFaucet(fujiNode),
    sellers: new Map(),
    seller(origin = "http://localhost:3000") {
      const seller = new FakeSeller(new URL(origin).origin, { fuji: fujiNode, cChain: cChainNode });
      network.sellers.set(seller.origin, seller);
      return seller;
    },
    strays: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(
        typeof input === "string" || input instanceof URL ? String(input) : input.url,
      ).href;
      if (network.fuji.urls.includes(url)) return network.fuji.handle(init, url);
      if (network.cChain.urls.includes(url)) return network.cChain.handle(init, url);
      if (url === network.faucet.url) return network.faucet.handle(init);
      const seller = network.sellers.get(new URL(url).origin);
      if (seller) return untilAborted(seller.handle(url, init), init?.signal);
      network.strays.push(url);
      throw new TypeError("fetch failed");
    }),
  );
  return network;
}

export interface FakeClock {
  /** The current time, which only `sleep` moves. */
  now: number;
  /** Every wait asked for, in order, in milliseconds. */
  sleeps: number[];
}

/**
 * Replace the package's clock, so that a wait takes no time and a test can see
 * how long the code meant to wait. Undo with `vi.restoreAllMocks()`.
 */
export function fakeClock(): FakeClock {
  const state: FakeClock = { now: 1_700_000_000_000, sleeps: [] };
  vi.spyOn(clock, "now").mockImplementation(() => state.now);
  vi.spyOn(clock, "sleep").mockImplementation(async (ms: number) => {
    state.sleeps.push(ms);
    state.now += ms;
  });
  return state;
}
