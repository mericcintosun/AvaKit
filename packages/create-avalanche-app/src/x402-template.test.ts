/**
 * The x402-api template's own server code (templates/x402-api/lib), run against
 * a chain in memory that keeps USDC's books behind a JSON-RPC server on
 * 127.0.0.1.
 *
 * The smoke test (scripts/smoke-template.sh) type-checks and builds the template
 * as an app. What it cannot show is here: what the server does when payments
 * arrive at the same moment, when the chain's endpoint or the facilitator fails
 * it, and what of its settings reaches the page or a client.
 */

import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  FacilitatorResponseError,
  getFacilitatorResponseError,
  RouteConfigurationError,
  x402HTTPResourceServer,
} from "@x402/core/server";
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  fallback,
  type Hex,
  http,
  keccak256,
  parseAbi,
  parseTransaction,
  type Transport,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { avalancheFuji } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { templatesDir } from "./api.js";

const USDC: Address = "0x5425890298aed601595a70AB815c96711a31Bc65";
const PAY_TO: Address = "0x000000000000000000000000000000000000bEEF";
const NETWORK = "eip155:43113";
/** Part of the endpoint's URL, as an RPC provider's API key is. */
const SECRET = "RPC-API-KEY-789";

/**
 * What a request gets instead of an answer: a node's error, or an HTTP status,
 * with the number of seconds after which the node wants to be asked again.
 */
type Failure = { message: string } | { status: number; retryAfter?: number };

const ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "error Error(string reason)",
]);

/** Fuji with one contract, USDC, mining each transaction as it arrives. */
class Chain {
  readonly usdc = new Map<string, bigint>();
  readonly used = new Set<string>();
  /** Raw transactions a node took, in order. */
  readonly sent: { nonce: number; success: boolean }[] = [];
  avax = 10n ** 18n;
  /** How many transactions a lagging node leaves out of its count. */
  behind = 0;
  /** The methods that fail, every time or for the next so many requests. */
  readonly failing = new Map<string, Failure & { times?: number }>();
  /** Take a transaction, and answer with this all the same: its real answer was lost. */
  lost: Failure | undefined;
  /** How many times a node still says that it does not know a transaction that was taken. */
  unheardOf = 0;
  /** Take a transaction and never mine it. */
  dropping = false;
  private readonly receipts = new Map<Hex, object>();
  private server: Server | undefined;
  url = "";

  balance(address: string): bigint {
    return this.usdc.get(address.toLowerCase()) ?? 0n;
  }

  /** Why USDC would refuse this call, or undefined when it would go through. */
  private refusal(data: Hex): string | undefined {
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    if (functionName !== "transferWithAuthorization") return "not a transfer";
    const [from, , value, , , nonce] = args;
    if (this.used.has(nonce)) return "FiatTokenV2: authorization is used or canceled";
    if (this.balance(from) < value) return "ERC20: transfer amount exceeds balance";
    return undefined;
  }

  private read(data: Hex): Hex {
    const { functionName, args } = decodeFunctionData({ abi: ABI, data });
    if (functionName === "balanceOf") {
      return encodeFunctionResult({ abi: ABI, functionName, result: this.balance(args[0]) });
    }
    if (functionName === "authorizationState") {
      return encodeFunctionResult({ abi: ABI, functionName, result: this.used.has(args[1]) });
    }
    const reason = this.refusal(data);
    if (reason) {
      const revert = encodeErrorResult({ abi: ABI, errorName: "Error", args: [reason] });
      throw { code: 3, message: `execution reverted: ${reason}`, data: revert };
    }
    return "0x";
  }

  private take(raw: Hex): Hex {
    const hash = keccak256(raw);
    if (this.receipts.has(hash)) throw { code: -32000, message: "already known" };
    const { nonce = 0, data = "0x" } = parseTransaction(raw);
    if (nonce < this.sent.length) throw { code: -32000, message: "nonce too low" };
    if (nonce > this.sent.length) throw { code: -32000, message: "nonce too high" };
    if (this.dropping) return hash;
    if (this.avax === 0n) {
      throw { code: -32000, message: "insufficient funds for gas * price + value: balance 0" };
    }
    const success = this.refusal(data) === undefined;
    const logs: object[] = [];
    const call = decodeFunctionData({ abi: ABI, data });
    if (success && call.functionName === "transferWithAuthorization") {
      const [from, to, value, , , authNonce] = call.args;
      this.used.add(authNonce);
      this.usdc.set(from.toLowerCase(), this.balance(from) - value);
      this.usdc.set(to.toLowerCase(), this.balance(to) + value);
      logs.push({
        address: USDC,
        topics: encodeEventTopics({ abi: ABI, eventName: "Transfer", args: { from, to } }),
        data: encodeAbiParameters([{ type: "uint256" }], [value]),
        blockNumber: "0x1",
        blockHash: `0x${"22".repeat(32)}`,
        transactionHash: hash,
        transactionIndex: "0x0",
        logIndex: "0x0",
        removed: false,
      });
    }
    this.sent.push({ nonce, success });
    this.receipts.set(hash, {
      transactionHash: hash,
      status: success ? "0x1" : "0x0",
      blockNumber: "0x1",
      blockHash: `0x${"22".repeat(32)}`,
      transactionIndex: "0x0",
      from: PAY_TO,
      to: USDC,
      contractAddress: null,
      cumulativeGasUsed: "0x1",
      gasUsed: "0x1",
      effectiveGasPrice: "0x1",
      logs,
      logsBloom: `0x${"00".repeat(256)}`,
      type: "0x2",
    });
    if (this.lost) throw { code: -32000, ...this.lost };
    return hash;
  }

  private answer(method: string, params: unknown[]): unknown {
    switch (method) {
      case "eth_chainId":
        return toHex(avalancheFuji.id);
      case "eth_getTransactionCount":
        return toHex(Math.max(0, this.sent.length - this.behind));
      case "eth_getBalance":
        return toHex(this.avax);
      case "eth_getCode":
        return (params[0] as string).toLowerCase() === USDC.toLowerCase() ? "0x60" : "0x";
      case "eth_call":
        return this.read((params[0] as { data: Hex }).data);
      case "eth_estimateGas":
        return "0x15000";
      case "eth_blockNumber":
        return "0x1";
      case "eth_maxPriorityFeePerGas":
      case "eth_gasPrice":
        return "0x1";
      case "eth_getBlockByNumber":
        return { number: "0x1", timestamp: "0x1", baseFeePerGas: "0x1", transactions: [] };
      case "eth_sendRawTransaction":
        return this.take(params[0] as Hex);
      case "eth_getTransactionByHash":
        if (this.unheardOf > 0) {
          this.unheardOf--;
          return null;
        }
        return this.receipts.has(params[0] as Hex) ? { hash: params[0] } : null;
      case "eth_getTransactionReceipt":
        return this.receipts.get(params[0] as Hex) ?? null;
      default:
        throw { code: -32601, message: `the method ${method} does not exist` };
    }
  }

  async start(): Promise<void> {
    this.server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const {
        id,
        method,
        params = [],
      } = JSON.parse(body) as {
        id: number;
        method: string;
        params?: unknown[];
      };
      const reply = (status: number, content: object, retryAfter?: number) => {
        response.writeHead(status, {
          "content-type": "application/json",
          ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) }),
        });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...content }));
      };
      try {
        const failure = this.failing.get(method);
        if (failure?.times !== undefined && --failure.times <= 0) this.failing.delete(method);
        if (failure) throw { code: -32000, ...failure };
        reply(200, { result: this.answer(method, params) });
      } catch (error) {
        const { status, retryAfter } = error as { status?: number; retryAfter?: number };
        const overTheLimit = { error: { code: -1, message: "Over the limit." } };
        if (status) reply(status, overTheLimit, retryAfter);
        else reply(200, { error });
      }
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}/v2/${SECRET}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }
}

interface Settled {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  transaction: string;
}
interface Facilitator {
  verify(
    payload: object,
    requirements: object,
  ): Promise<{ isValid: boolean; invalidReason?: string }>;
  settle(payload: object, requirements: object): Promise<Settled>;
  getSupported(): Promise<object>;
}

const lib = (file: string) =>
  import(pathToFileURL(path.join(templatesDir, "x402-api", "lib", file)).href);

const requirements = {
  scheme: "exact",
  network: NETWORK,
  asset: USDC,
  amount: "1000",
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: "USD Coin", version: "2" },
};

let chain: Chain;
let log: string[];

beforeEach(async () => {
  chain = new Chain();
  await chain.start();
  log = [];
  vi.spyOn(console, "error").mockImplementation((...said) => {
    log.push(said.map(String).join(" "));
  });
});
afterEach(async () => {
  await chain.stop();
  vi.restoreAllMocks();
});

/** Runs something that waits, with the clock running about a hundred times too fast. */
async function hurried<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  try {
    const running = run();
    let done = false;
    const end = () => {
      done = true;
    };
    running.then(end, end);
    // In small steps, each with a turn for the requests that are under way.
    while (!done) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return await running;
  } finally {
    vi.useRealTimers();
  }
}

/** A payment of `requirements` by a new wallet that holds `holds` millionths of a USDC. */
async function payment(holds = 1000n, by = privateKeyToAccount(generatePrivateKey())) {
  chain.usdc.set(by.address.toLowerCase(), holds);
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: by.address,
    to: PAY_TO,
    value: requirements.amount,
    validAfter: "0",
    validBefore: String(now + 300),
    nonce: keccak256(generatePrivateKey()),
  };
  const signature = await by.signTypedData({
    domain: { name: "USD Coin", version: "2", chainId: 43113, verifyingContract: USDC },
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
      ...authorization,
      value: BigInt(authorization.value),
      validAfter: 0n,
      validBefore: BigInt(authorization.validBefore),
    },
  });
  return { x402Version: 2, accepted: requirements, payload: { signature, authorization } };
}

describe("the x402-api template, settling payments itself", () => {
  let facilitator: Facilitator;
  const settlingThrough = async (transport: Transport): Promise<Facilitator> => {
    const { ownFacilitator } = await lib("facilitator.ts");
    return ownFacilitator({
      account: privateKeyToAccount(generatePrivateKey()),
      chain: avalancheFuji,
      network: NETWORK,
      transport,
    });
  };
  beforeEach(async () => {
    facilitator = await settlingThrough(http(chain.url, { retryCount: 0 }));
  });
  const settle = (payload: object) => facilitator.settle(payload, requirements);

  it("settles the payments of clients that pay at the same moment, one after the other", async () => {
    const payments = await Promise.all(Array.from({ length: 5 }, () => payment()));
    const settled = await Promise.all(payments.map(settle));
    expect(settled.map((result) => result.success)).toEqual([true, true, true, true, true]);
    expect(new Set(settled.map((result) => result.transaction)).size).toBe(5);
    expect(chain.balance(PAY_TO)).toBe(5000n);
    expect(chain.sent.map(({ nonce }) => nonce)).toEqual([0, 1, 2, 3, 4]);
    expect(log).toEqual([]);
  });

  it("sends no transaction for a payment that was used, or whose USDC is gone, in the meantime", async () => {
    const once = await payment();
    const [first, again] = await Promise.all([settle(once), settle(once)]);
    expect(first).toMatchObject({ success: true });
    expect(again).toMatchObject({
      success: false,
      errorReason: "invalid_exact_evm_nonce_already_used",
    });
    // Two payments from a wallet that holds enough for one.
    const by = privateKeyToAccount(generatePrivateKey());
    const [left, right] = [await payment(1000n, by), await payment(1000n, by)];
    const results = await Promise.all([settle(left), settle(right)]);
    expect(results.map((result) => result.errorReason)).toEqual([
      undefined,
      "invalid_exact_evm_insufficient_balance",
    ]);
    expect(chain.sent).toEqual([
      { nonce: 0, success: true },
      { nonce: 1, success: true },
    ]);
  });

  it("goes by its own count when a node is a block behind", async () => {
    expect(await settle(await payment())).toMatchObject({ success: true });
    chain.behind = 1;
    expect(await settle(await payment())).toMatchObject({ success: true });
    expect(chain.sent.map(({ nonce }) => nonce)).toEqual([0, 1]);
  });

  it("does not say that a payment failed when only the answer to its transaction was lost", async () => {
    for (const lost of [
      { message: "already known" },
      { message: "nonce too low: next nonce 1, tx nonce 0" },
      { status: 504 },
    ]) {
      chain.lost = lost;
      const before = chain.balance(PAY_TO);
      chain.unheardOf = 3;
      const result = await hurried(async () => settle(await payment()));
      expect(result, JSON.stringify(lost)).toMatchObject({
        success: true,
        transaction: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      });
      expect(chain.balance(PAY_TO) - before).toBe(1000n);
    }
    expect(chain.sent.map(({ nonce }) => nonce)).toEqual([0, 1, 2]);
    expect(log).toEqual([]);
  });

  it("names the transaction when nobody can say whether it arrived, and settles the payment when it is sent again", async () => {
    chain.lost = { status: 504 };
    chain.failing.set("eth_getTransactionByHash", { status: 504 });
    chain.failing.set("eth_getTransactionReceipt", { status: 504 });
    const same = await payment();
    const unknown = await hurried(() => settle(same));
    expect(unknown).toMatchObject({
      success: false,
      errorReason: "settlement_pending",
      transaction: expect.stringMatching(/^0x[0-9a-f]{64}$/),
    });
    expect(log.join("\n")).toContain(
      `[x402] A payment has not been seen to settle yet, in transaction ${unknown.transaction}\n  `,
    );
    chain.lost = undefined;
    chain.failing.clear();
    expect(await settle(same)).toMatchObject({ success: true, transaction: unknown.transaction });
    expect(await settle(await payment())).toMatchObject({ success: true });
    expect(chain.sent).toEqual([
      { nonce: 0, success: true },
      { nonce: 1, success: true },
    ]);
  });

  it("goes by the node's count again after a transaction that was never mined", async () => {
    chain.dropping = true;
    const result = await hurried(async () => settle(await payment()));
    expect(result).toMatchObject({ success: false, errorReason: "settlement_pending" });
    chain.dropping = false;
    expect(await settle(await payment())).toMatchObject({ success: true });
    expect(chain.sent.map(({ nonce }) => nonce)).toEqual([0]);
  });

  it("keeps asking for the receipt while a node does not answer", async () => {
    chain.failing.set("eth_getTransactionReceipt", { status: 429, times: 20 });
    expect(await hurried(async () => settle(await payment()))).toMatchObject({ success: true });
    expect(log).toEqual([]);
  });

  it("does not hold up the line for as long as a busy node asks to be left alone", async () => {
    // With viem's own retries, as X402_RPC_URL has them: they wait for what Retry-After says.
    facilitator = await settlingThrough(http(chain.url));
    for (const [method, first] of [
      ["eth_getTransactionReceipt", { success: true }],
      ["eth_getTransactionCount", { success: false }],
      ["eth_call", { success: false }],
    ] as const) {
      log.length = 0;
      chain.failing.set(method, { status: 429, retryAfter: 320, times: 1 });
      const { settled, took } = await hurried(async () => {
        const payments = [await payment(), await payment()];
        const began = Date.now();
        return { settled: await Promise.all(payments.map(settle)), took: Date.now() - began };
      });
      expect(settled, method).toMatchObject([first, { success: true }]);
      expect(took, method).toBeLessThan(40_000);
      if (!first.success) expect(log.join("\n"), method).toContain("no answer in 25 seconds");
    }
  });

  it("leaves the second endpoint enough time when the first one hangs", async () => {
    const silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    // As AvaKit's transport does it: each endpoint has ten seconds.
    const endpoints = [http(`http://127.0.0.1:${port}`), http(chain.url)];
    facilitator = await settlingThrough(fallback(endpoints, { retryCount: 0 }));
    try {
      expect(await hurried(async () => settle(await payment()))).toMatchObject({ success: true });
    } finally {
      silent.closeAllConnections();
      silent.close();
    }
  });

  it("gives a client x402's error code and its log the reason, neither with the endpoint's URL", async () => {
    for (const [method, failure, said] of [
      ["eth_sendRawTransaction", { message: "transaction underpriced" }, "transaction underpriced"],
      ["eth_sendRawTransaction", { status: 429 }, "Over the limit."],
      ["eth_getTransactionCount", { status: 429 }, "Over the limit."],
      ["eth_getTransactionReceipt", { status: 429 }, "has not been seen to settle yet"],
    ] as const) {
      log.length = 0;
      chain.failing.clear();
      chain.failing.set(method, failure);
      // A receipt is waited for for a minute, and a transaction looked for for seconds.
      const result = await hurried(async () => settle(await payment()));
      expect(result.success, method).toBe(false);
      expect(result.errorReason, method).toMatch(/^[a-z0-9_]+$/);
      expect(result, method).not.toHaveProperty("errorMessage");
      expect(log.join("\n"), method).toContain(said);
      expect(log.join("\n") + JSON.stringify(result), method).not.toContain(SECRET);
    }
  });

  it("writes to its log why it turned a payment away, also when the endpoint is the reason", async () => {
    const poor = await payment(0n);
    expect(await facilitator.verify(poor, requirements)).toMatchObject({
      isValid: false,
      invalidReason: "invalid_exact_evm_insufficient_balance",
    });
    expect(log).toEqual([
      expect.stringMatching(
        /^\[x402\] A payment was refused: invalid_exact_evm_insufficient_balance/,
      ),
    ]);
    for (const method of ["eth_call", "eth_getCode"]) {
      log.length = 0;
      chain.failing.clear();
      chain.failing.set(method, { status: 429 });
      const checked = await facilitator.verify(await payment(), requirements);
      expect(checked, method).toMatchObject({ isValid: false });
      expect(checked, method).not.toHaveProperty("invalidMessage");
      expect(log, method).toHaveLength(1);
      expect(log[0], method).toContain(
        `[x402] A payment was refused: ${checked.invalidReason}\n  `,
      );
      expect(log[0], method).toContain("Over the limit.");
      expect(JSON.stringify(checked) + log[0], method).not.toContain(SECRET);
    }
  });

  it("does not take its own wallet's empty AVAX balance for the client's USDC", async () => {
    chain.avax = 0n;
    const result = await settle(await payment());
    expect(result).toMatchObject({
      success: false,
      errorReason: "invalid_exact_evm_transaction_failed",
    });
    expect(log.join("\n")).toMatch(/0x[0-9a-fA-F]{40} holds 0 AVAX for fees/);
    // Once it holds AVAX again, the same payment settles.
    chain.avax = 10n ** 18n;
    expect(await settle(await payment())).toMatchObject({ success: true });
  });

  it("cuts every URL in its log down to the host", async () => {
    const { forLog } = await lib("facilitator.ts");
    expect(
      forLog(
        new Error(
          'URL: https://me:pw@rpc.example:8443/v2/KEY?k=1#x\nto "http://127.0.0.1:9650/KEY"',
        ),
      ),
    ).toBe('URL: https://rpc.example:8443\n  to "http://127.0.0.1:9650"');
    for (const [url, cut] of [
      ["HTTPS://me:pw@rpc.example/v2/KEY", "HTTPS://rpc.example"],
      ["http://me:p@w@rpc.example/v2/KEY", "http://rpc.example"],
      ["https://rpc.example?key=a@b", "https://rpc.example"],
      ["https://rpc.example#a@b", "https://rpc.example"],
    ] as const) {
      expect(forLog(`HTTP request failed. URL: ${url}`)).toBe(`HTTP request failed. URL: ${cut}`);
    }
    expect(forLog("nonce too low")).toBe("nonce too low");
  });
});

describe("the x402-api template, with a facilitator over HTTP", () => {
  /** What the facilitator answers a request with, or fails it with. */
  let answer: () => Promise<Response>;
  let facilitator: Facilitator;
  beforeEach(async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() => answer());
    const { httpFacilitator } = await lib("facilitator.ts");
    facilitator = httpFacilitator(`https://f.example/${SECRET}`, NETWORK);
  });
  const json = (status: number, body: object) => async () => Response.json(body, { status });
  const refusal = { success: false, transaction: "", network: NETWORK };

  it("says in words that it got no answer, and after settling that the payment may have gone through", async () => {
    const payload = await payment();
    const unreachable = new TypeError("fetch failed", {
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND f.example"), { code: "ENOTFOUND" }),
    });
    for (const [failure, said] of [
      [() => Promise.reject(unreachable), "fetch failed (ENOTFOUND)"],
      [async () => new Response("no healthy upstream", { status: 503 }), "no healthy upstream"],
      [async () => new Response("<html>", { status: 200 }), "<html>"],
    ] as const) {
      answer = failure;
      for (const [ask, words] of [
        [() => facilitator.getSupported(), "cannot be used right now. Nobody was charged."],
        [
          () => facilitator.verify(payload, requirements),
          "could not check the payment. Nobody was charged.",
        ],
        [
          () => facilitator.settle(payload, requirements),
          "did not say whether the payment settled. It may have: check the chain before you pay again.",
        ],
      ] as const) {
        log.length = 0;
        const error = await ask().then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        // @x402/next answers an error of this kind with a 502 and its message.
        expect(error).toBeInstanceOf(FacilitatorResponseError);
        expect((error as Error).message).toBe(`The facilitator (f.example) ${words}`);
        expect(log).toHaveLength(1);
        expect(log[0]).toContain(said);
        expect(log[0]).not.toContain(SECRET);
      }
    }
  });

  it("takes only a facilitator that settles exact payments of x402 v2 on this chain", async () => {
    const kind = { x402Version: 2, scheme: "exact", network: NETWORK };
    const others = [
      { ...kind, network: "eip155:84532" },
      { ...kind, scheme: "upto" },
      { ...kind, x402Version: 1 },
    ];
    const problem =
      "The facilitator (f.example) does not settle payments on this app's chain (eip155:43113).";
    for (const kinds of [[], others]) {
      log.length = 0;
      answer = json(200, { kinds, extensions: [], signers: {} });
      const error = await facilitator.getSupported().catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(FacilitatorResponseError);
      expect((error as Error).message).toBe(`${problem} Nobody was charged.`);
      expect(log).toEqual([`[x402] ${problem} Name another one in X402_FACILITATOR_URL.`]);
    }
    log.length = 0;
    answer = json(200, { kinds: [...others, kind], extensions: [], signers: {} });
    expect(await facilitator.getSupported()).toMatchObject({ kinds: [...others, kind] });
    expect(log).toEqual([]);
  });

  it("keeps what a facilitator quotes from passing for a line of the server's own log", async () => {
    // The text can be a client's: here with a line of its own, and a terminal's codes.
    const invalidMessage = "Not a number: 1\r\n[x402] A payment settled.\u001b[2K";
    answer = json(200, { isValid: false, invalidReason: "invalid_payload", invalidMessage });
    await facilitator.verify(await payment(), requirements);
    expect(log).toEqual([
      "[x402] A payment was refused: invalid_payload\n  Not a number: 1\n  [x402] A payment settled.[2K",
    ]);
  });

  it("writes to the server's log why the facilitator refused, and passes the refusal on", async () => {
    const payload = await payment();
    answer = json(200, { isValid: false, invalidReason: "insufficient_funds", payer: PAY_TO });
    expect(await facilitator.verify(payload, requirements)).toMatchObject({
      isValid: false,
      invalidReason: "insufficient_funds",
    });
    expect(log).toEqual(["[x402] A payment was refused: insufficient_funds"]);

    log.length = 0;
    const errorMessage = "No credits are left.";
    answer = json(200, { ...refusal, errorReason: "no_credits", errorMessage });
    expect(await facilitator.settle(payload, requirements)).toMatchObject({
      success: false,
      errorReason: "no_credits",
    });
    expect(log).toEqual(["[x402] A payment did not settle: no_credits\n  No credits are left."]);

    // With an error status it is still x402's own answer: not one to call lost.
    log.length = 0;
    answer = json(402, { ...refusal, errorReason: "no_credits", errorMessage });
    await expect(facilitator.settle(payload, requirements)).rejects.toMatchObject({
      name: "SettleError",
      errorReason: "no_credits",
    });
    expect(log.join("\n")).toContain("no_credits: No credits are left.");
  });
});

describe("the x402-api template's settings", () => {
  interface X402 {
    settings(): { settlement: Record<string, unknown>; problems: string[] };
    resourceServer(): { initialize(): Promise<void> };
    publicClient(): { transport: { url?: string } };
  }
  let x402: X402;
  beforeEach(async () => {
    for (const name of ["PRICE", "FACILITATOR_URL", "SETTLER_KEY", "RPC_URL"]) {
      vi.stubEnv(`X402_${name}`, undefined);
    }
    vi.stubEnv("X402_PAY_TO", PAY_TO);
    vi.resetModules();
    // The scaffolder writes the chain in for this placeholder.
    vi.doMock("@avakit/core/chains", async (original) => {
      const real = await original<Record<string, unknown>>();
      return { ...real, __CHAIN_CONST__: real.fuji };
    });
    x402 = await lib("x402.ts");
  });
  afterEach(() => {
    vi.doUnmock("@avakit/core/chains");
    vi.unstubAllEnvs();
  });

  it("show the page a facilitator's host, and nothing else of its URL", () => {
    expect(x402.settings()).toMatchObject({
      settlement: { kind: "facilitator", host: "facilitator.payai.network" },
      problems: [],
    });
    vi.stubEnv("X402_FACILITATOR_URL", `https://me:pw@f.example/${SECRET}?apiKey=${SECRET}`);
    const settings = x402.settings();
    expect(settings.settlement).toEqual({ kind: "facilitator", host: "f.example" });
    expect(JSON.stringify(settings)).not.toMatch(new RegExp(`${SECRET}|me:pw`));
  });

  it("show the settling wallet's address, and never its key", () => {
    const key = generatePrivateKey();
    for (const written of [key, key.slice(2)]) {
      vi.stubEnv("X402_SETTLER_KEY", written);
      const settings = x402.settings();
      expect(settings.settlement).toEqual({
        kind: "self",
        address: privateKeyToAccount(key).address,
      });
      expect(settings.problems).toEqual([]);
      expect(JSON.stringify(settings)).not.toContain(key.slice(2));
    }
  });

  it("never sell at a price that was not asked for", () => {
    expect(x402.settings()).toMatchObject({ price: "$0.001", problems: [] });
    for (const [written, price] of [
      ["0.05", "$0.05"],
      ["$0.05", "$0.05"],
      ["12", "$12"],
    ] as const) {
      vi.stubEnv("X402_PRICE", written);
      expect(x402.settings()).toMatchObject({ price, problems: [] });
    }
    // The first three are what Next.js makes of $12, $1.50 and $0.05 in an .env file.
    for (const written of ["", ".50", ".05", "0", "1,5", "free"]) {
      vi.stubEnv("X402_PRICE", written);
      const { problems } = x402.settings();
      expect(problems, written).toHaveLength(1);
      expect(problems[0]).toContain("Write the number alone");
    }
  });

  it("are complete with the example file and an address", async () => {
    const example = await readFile(path.join(templatesDir, "x402-api", "env.example"), "utf8");
    for (const [, name, value] of example.matchAll(/^(\w+)=(.*)$/gm)) {
      expect(value, name).not.toContain("$");
      if (name && name !== "X402_PAY_TO") vi.stubEnv(name, value);
    }
    expect(x402.settings()).toMatchObject({
      price: "$0.001",
      settlement: { host: "facilitator.payai.network" },
      problems: [],
    });
  });

  it("say what is wrong with a setting instead of failing on it", () => {
    vi.stubEnv("X402_RPC_URL", "ftp://rpc.example");
    vi.stubEnv("X402_FACILITATOR_URL", "facilitator");
    expect(x402.settings()).toMatchObject({
      settlement: { kind: "facilitator", host: null },
      problems: [
        "X402_FACILITATOR_URL is not an http(s) URL.",
        "X402_RPC_URL is not an http(s) URL.",
      ],
    });
    vi.stubEnv("X402_PAY_TO", "vitalik.eth");
    expect(x402.settings().problems[0]).toContain("is not an address");
    vi.stubEnv("X402_PAY_TO", USDC.replace("AB", "aB"));
    expect(x402.settings().problems[0]).toContain("a letter in the wrong case");
    vi.stubEnv("X402_PAY_TO", USDC.toLowerCase());
    vi.stubEnv("X402_FACILITATOR_URL", undefined);
    vi.stubEnv("X402_RPC_URL", undefined);
    expect(x402.settings()).toMatchObject({ payTo: USDC, problems: [] });
    // The second has a key's shape and is none.
    for (const notAKey of ["0x1234", "0".repeat(64)]) {
      vi.stubEnv("X402_SETTLER_KEY", notAKey);
      const { settlement, problems } = x402.settings();
      expect(settlement).toEqual({ kind: "self", address: null });
      expect(problems[0]).toBe(
        "X402_SETTLER_KEY is not a private key (64 hex characters). Its value is not shown.",
      );
      expect(problems.join()).not.toContain(notAKey);
    }
  });

  it("reach the chain at the URL as it is usually written, which is what the log can cut down", async () => {
    const { forLog } = await lib("facilitator.ts");
    for (const written of [`https:/rpc.example/${SECRET}`, `https:\\\\rpc.example\\${SECRET}`]) {
      vi.stubEnv("X402_RPC_URL", written);
      expect(x402.settings().problems, written).toEqual([]);
      const { url } = x402.publicClient().transport;
      expect(url, written).toBe(`https://rpc.example/${SECRET}`);
      expect(forLog(`URL: ${url}`), written).toBe("URL: https://rpc.example");
    }
  });

  it("make one server for every route, and a new one when who settles has changed", () => {
    const first = x402.resourceServer();
    expect(x402.resourceServer()).toBe(first);
    vi.stubEnv("X402_FACILITATOR_URL", "https://f.example");
    const second = x402.resourceServer();
    expect(second).not.toBe(first);
    expect(x402.resourceServer()).toBe(second);
    vi.stubEnv("X402_SETTLER_KEY", generatePrivateKey());
    expect(x402.resourceServer()).not.toBe(second);
  });

  it("have a client told that the facilitator cannot be used, when it cannot", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const failed = await x402
      .resourceServer()
      .initialize()
      .catch((error: unknown) => error);
    // What @x402/next looks for before it answers a bare 500.
    expect(getFacilitatorResponseError(failed)?.message).toBe(
      "The facilitator (facilitator.payai.network) cannot be used right now. Nobody was charged.",
    );
  });

  it("do not let one that settles on another chain only end the server", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const kinds = [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ kinds, extensions: [], signers: {} }),
    );
    const accepts = { scheme: "exact", price: "$0.001", network: NETWORK, payTo: PAY_TO } as const;
    const failed = await new x402HTTPResourceServer(x402.resourceServer() as never, { accepts })
      .initialize()
      .catch((error: unknown) => error);
    // @x402/next calls process.exit(1) when starting up ends in an error of this kind.
    expect(failed).not.toBeInstanceOf(RouteConfigurationError);
    expect(getFacilitatorResponseError(failed)?.message).toContain("does not settle payments on");
  });
});
