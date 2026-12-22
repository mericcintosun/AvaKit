/**
 * The x402-api template's own server code (templates/x402-api/lib), run against
 * a chain in memory that keeps USDC's books behind a JSON-RPC server on
 * 127.0.0.1.
 *
 * The smoke test (scripts/smoke-template.sh) type-checks and builds the template
 * as an app. What it cannot show is here: what the server does when payments
 * arrive at the same moment, when the chain's endpoint refuses, and what of its
 * settings reaches the page or a client.
 */

import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  encodeFunctionResult,
  type Hex,
  http,
  keccak256,
  parseAbi,
  parseTransaction,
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
  /** Answers a method with an error instead, or with an HTTP status. */
  readonly failing = new Map<string, { message: string } | { status: number }>();
  /** Take a transaction, and then lose the answer: the next try is told it is known. */
  loseAnswer = false;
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
    if (this.loseAnswer) throw { code: -32000, message: "already known" };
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
      const failure = this.failing.get(method);
      const reply = (status: number, content: object) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...content }));
      };
      if (failure && "status" in failure) {
        reply(failure.status, { error: { code: -1, message: "Over the limit." } });
        return;
      }
      try {
        if (failure) throw { code: -32000, message: failure.message };
        reply(200, { result: this.answer(method, params) });
      } catch (error) {
        reply(200, { error });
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
  beforeEach(async () => {
    const { ownFacilitator } = await lib("facilitator.ts");
    facilitator = ownFacilitator({
      account: privateKeyToAccount(generatePrivateKey()),
      chain: avalancheFuji,
      network: NETWORK,
      transport: http(chain.url, { retryCount: 0 }),
    });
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

  it("counts a transaction a node already knows as sent: its first answer was lost", async () => {
    chain.loseAnswer = true;
    expect(await settle(await payment())).toMatchObject({ success: true });
    expect(await settle(await payment())).toMatchObject({ success: true });
    expect(chain.balance(PAY_TO)).toBe(2000n);
  });

  it("gives a client x402's error code and its log the reason, neither with the endpoint's URL", async () => {
    for (const [method, failure, said] of [
      ["eth_sendRawTransaction", { message: "transaction underpriced" }, "transaction underpriced"],
      ["eth_sendRawTransaction", { status: 429 }, "Over the limit."],
      ["eth_getTransactionCount", { status: 429 }, "Over the limit."],
      ["eth_getTransactionReceipt", { status: 429 }, "settlement_pending"],
    ] as const) {
      log.length = 0;
      chain.failing.clear();
      chain.failing.set(method, failure);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const settling = settle(await payment());
      let done = false;
      void settling.then(() => {
        done = true;
      });
      // A receipt is waited for for a minute.
      while (!done) await vi.advanceTimersByTimeAsync(1_000);
      vi.useRealTimers();
      const result = await settling;
      expect(result.success, method).toBe(false);
      expect(result.errorReason, method).toMatch(/^[a-z0-9_]+$/);
      expect(result, method).not.toHaveProperty("errorMessage");
      expect(log.join("\n"), method).toContain(said);
      expect(log.join("\n") + JSON.stringify(result), method).not.toContain(SECRET);
    }
    chain.failing.clear();
    chain.failing.set("eth_call", { status: 429 });
    const checked = await facilitator.verify(await payment(), requirements);
    expect(checked).toMatchObject({ isValid: false });
    expect(JSON.stringify(checked) + log.join("\n")).not.toContain(SECRET);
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

  it("cuts every URL in a text down to its host", async () => {
    const { withoutUrls } = await lib("facilitator.ts");
    expect(
      withoutUrls(
        new Error(
          'URL: https://me:pw@rpc.example:8443/v2/KEY?k=1#x\nto "http://127.0.0.1:9650/KEY"',
        ),
      ),
    ).toBe('URL: https://rpc.example:8443\nto "http://127.0.0.1:9650"');
    expect(withoutUrls("nonce too low")).toBe("nonce too low");
  });
});

describe("the x402-api template's settings", () => {
  interface X402 {
    settings(): { settlement: Record<string, unknown>; problems: string[] };
    resourceServer(): object;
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
});
