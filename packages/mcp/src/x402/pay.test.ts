/**
 * x402_quote and x402_pay, through the MCP protocol, against a fake x402 seller
 * and a fake chain (testing/network.ts): the seller speaks the protocol with
 * @x402/core's own encoders and checks each signature the way a facilitator
 * would, and the chain keeps USDC's books.
 *
 * What has to hold: nothing is signed before every limit has said yes and the
 * entry is in the audit log; only one kind of offer is ever paid (exact, USDC,
 * EIP-3009, on the chain the call names); a payment counts as settled only when
 * the chain shows it; and every decision is in the audit log.
 */

import { readFileSync } from "node:fs";
import { cChain, fuji } from "@avakit/core";
import { type Address, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry } from "../policy/audit.js";
import type { Connection, Person } from "../testing/connect.js";
import type { FakeNetwork, FakeSeller } from "../testing/network.js";

const USDC_FUJI = "0x5425890298aed601595a70AB815c96711a31Bc65";
const USDC_C_CHAIN = "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E";
const SELLER = "0x000000000000000000000000000000000000bEEF";
const URL_PAID = "http://localhost:4021/api/paid";
/** One USDC, in its smallest unit. */
const USDC = 1_000_000n;

let mcp: Connection;
let net: FakeNetwork;
let seller: FakeSeller;
let payer: Address;

beforeEach(async () => {
  vi.resetModules();
  net = (await import("../testing/network.js")).fakeNetwork();
  const time = (await import("../testing/network.js")).fakeClock();
  // The x402 client reads the time itself, to set when a signature expires.
  vi.spyOn(Date, "now").mockImplementation(() => time.now);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  for (const variable of [
    "AVAKIT_TEST_WALLET",
    "AVAKIT_ALLOW_MAINNET",
    "AVAKIT_PAYMENT_HOSTS",
    "AVAKIT_MAX_USDC_PAYMENT",
    "AVAKIT_MAX_USDC_SESSION",
    "AVAKIT_MAX_USDC_DAY",
    "AVAKIT_CONFIRM_USDC_ABOVE",
  ]) {
    vi.stubEnv(variable, "");
  }
  const key = generatePrivateKey();
  payer = privateKeyToAccount(key).address;
  vi.stubEnv("AVAKIT_DEPLOYER_KEY", key);
  net.fuji.setUsdc(payer, 5n * USDC);
  net.cChain.setUsdc(payer, 5n * USDC);
  seller = net.seller();
  mcp = await (await import("../testing/connect.js")).connect();
});

afterEach(async () => {
  await mcp.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Reconnect with a client that can ask a person, who answers as `person` does. */
async function withPerson(person: Person | "approves" | "declines"): Promise<void> {
  const connecting = await import("../testing/connect.js");
  await mcp.close();
  mcp = await connecting.connect({
    person:
      person === "approves"
        ? connecting.approves
        : person === "declines"
          ? connecting.declines
          : person,
  });
}

const pay = (extra: Record<string, unknown> = {}) =>
  mcp.call("x402_pay", { url: URL_PAID, ...extra });

/** This test's audit file, read and checked. */
async function audit(): Promise<AuditEntry[]> {
  const { auditLog, verifyAudit } = await import("../policy/audit.js");
  const log = auditLog();
  if (log.entries().length === 0) return [];
  const checked = verifyAudit(readFileSync(log.file, "utf8"));
  expect(checked.ok).toBe(true);
  return checked.entries;
}

const events = async () => (await audit()).map((entry) => entry.event);

describe("x402_pay, when everything is in order", () => {
  it("pays the seller in USDC on Fuji, checks the settlement on chain, and returns the answer", async () => {
    const result = await pay();
    expect(result.isError, result.text).toBe(false);
    const paid = result.json<Record<string, unknown>>();
    expect(paid).toMatchObject({
      paid: true,
      settled: true,
      url: URL_PAID,
      chain: "fuji",
      amount: "0.01 USDC",
      payTo: SELLER,
      from: payer,
      wallet: "env",
      settlement: {
        transaction: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        explorerUrl: expect.stringContaining("/tx/0x"),
      },
      response: { status: 200, contentType: "application/json", body: '{"answer":42}' },
    });
    // The money moved on the chain, once, and nothing was sent by this server.
    expect(net.fuji.usdcOf(payer)).toBe(5n * USDC - 10_000n);
    expect(net.fuji.usdcOf(SELLER)).toBe(10_000n);
    expect(net.fuji.sent).toEqual([]);
    // The seller got one payment, signed by the payer, for exactly what it asked.
    expect(seller.payments).toHaveLength(1);
    expect(seller.signers).toEqual([payer]);
    const { authorization } = seller.payments[0]?.payload as {
      authorization: Record<string, string>;
    };
    expect(authorization).toMatchObject({
      from: payer,
      to: getAddress(SELLER),
      value: "10000",
      validAfter: "0",
    });
    expect(Number(authorization.validBefore) - 1_700_000_000).toBe(300);
    // Authorized before it was sent, settled after the chain said so.
    expect(await events()).toEqual(["authorized", "settled"]);
    const [authorized, settled] = await audit();
    expect(authorized).toMatchObject({
      tool: "x402_pay",
      chainId: fuji.id,
      signer: payer,
      source: "env",
      url: URL_PAID,
      payTo: getAddress(SELLER),
      asset: USDC_FUJI,
      amount: "10000",
      authNonce: authorization.nonce,
      validBefore: authorization.validBefore,
    });
    expect(settled).toMatchObject({
      authNonce: authorization.nonce,
      settlement: (paid.settlement as { transaction: string }).transaction,
    });
  });
});

describe("x402_quote", () => {
  it("returns the offers and what x402_pay would do with each, and signs nothing", async () => {
    seller.offers = [
      seller.offer("fuji", 10_000n),
      seller.offer("c-chain", 20_000n),
      seller.offer("fuji", 5_000n, { asset: "0x0000000000000000000000000000000000000bad" }),
    ];
    const result = await mcp.call("x402_quote", { url: URL_PAID });
    expect(result.isError, result.text).toBe(false);
    const quoted = result.json<{ offers: Record<string, unknown>[] }>();
    expect(quoted).toMatchObject({
      url: URL_PAID,
      status: 402,
      paymentRequired: true,
      x402Version: 2,
      description: "A test resource",
    });
    expect(quoted.offers).toEqual([
      expect.objectContaining({
        chain: "fuji",
        price: "0.01 USDC",
        payTo: SELLER,
        payable: true,
        confirmation: "not needed",
      }),
      expect.objectContaining({
        chain: "c-chain",
        price: "0.02 USDC",
        payable: true,
        // Every mainnet payment is confirmed while AVAKIT_CONFIRM_USDC_ABOVE is not set.
        confirmation: "asked",
      }),
      expect.objectContaining({
        chain: "fuji",
        price: null,
        payable: expect.stringContaining("which is not USDC on that chain"),
      }),
    ]);
    expect(seller.payments).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it("says when a server asks for nothing, and does not return what it answered", async () => {
    net.sellers.delete(seller.origin);
    const free = net.seller("http://localhost:4022");
    free.handle = async () => new Response("secret page", { status: 200 });
    const result = await mcp.call("x402_quote", { url: "http://localhost:4022/" });
    expect(result.json()).toMatchObject({ status: 200, paymentRequired: false });
    expect(result.text).not.toContain("secret page");
  });

  it("contacts only the hosts AVAKIT_PAYMENT_HOSTS allows", async () => {
    const result = await mcp.call("x402_quote", { url: "https://api.example.com/paid" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Refusing to contact api.example.com");
    expect(net.strays).toEqual([]);
    // Nothing was paid, so there is nothing to record.
    expect(await events()).toEqual([]);
  });
});

describe("where x402_pay may pay (AVAKIT_PAYMENT_HOSTS)", () => {
  it("pays only this machine while it is not set, refusing before any request and recording why", async () => {
    const result = await pay({ url: "https://api.example.com/paid" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      "Refusing to contact api.example.com: while AVAKIT_PAYMENT_HOSTS is not set in the server " +
        "environment, the x402 tools contact only this machine: localhost, 127.0.0.1, [::1]. Only " +
        "the person running the server can change it. Nothing was signed or paid.",
    );
    expect(net.strays).toEqual([]);
    const [refused] = await audit();
    expect(refused).toMatchObject({
      event: "refused",
      rule: "payment_hosts",
      tool: "x402_pay",
      url: "https://api.example.com/paid",
      signer: payer,
    });
  });

  it("pays a listed host, and the hosts under a *. domain, over https only", async () => {
    vi.stubEnv("AVAKIT_PAYMENT_HOSTS", "api.example.com, *.paid.example");
    for (const origin of ["https://api.example.com", "https://x.paid.example"]) {
      net.seller(origin);
      const result = await pay({ url: `${origin}/thing` });
      expect(result.isError, result.text).toBe(false);
      expect(result.json()).toMatchObject({ settled: true });
    }
    // The domain itself is not under it, and neither is a look-alike.
    for (const url of ["https://paid.example/x", "https://evilpaid.example/x"]) {
      const result = await pay({ url });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("AVAKIT_PAYMENT_HOSTS in the server environment allows");
    }
    // Plain http reaches a listed host only when it is this machine.
    const insecure = await pay({ url: "http://api.example.com/thing" });
    expect(insecure.text).toContain("Refusing to pay api.example.com over plain http");
    expect(net.strays).toEqual([]);
  });

  it("refuses a URL with a user name or password in it, and a scheme other than http(s)", async () => {
    vi.stubEnv("AVAKIT_PAYMENT_HOSTS", "*");
    const withPassword = await pay({ url: "https://user:secret@api.example.com/x" });
    expect(withPassword.text).toContain("Refusing a URL with a user name or password in it");
    const ftp = await pay({ url: "ftp://localhost/x" });
    expect(ftp.text).toContain("the x402 tools speak http and https only");
    expect(net.strays).toEqual([]);
    // The password is not in the log.
    expect(JSON.stringify(await audit())).not.toContain("secret");
  });

  it("refuses an unreadable list, without quoting it", async () => {
    vi.stubEnv("AVAKIT_PAYMENT_HOSTS", "https://api.example.com/path");
    const result = await pay();
    expect(result.text).toContain(
      "AVAKIT_PAYMENT_HOSTS in the server environment is not a comma-separated list",
    );
    expect(result.text).not.toContain("/path");
    expect(seller.requests).toEqual([]);
  });

  it("does not follow a redirect", async () => {
    seller.handle = async () =>
      new Response(null, { status: 302, headers: { location: "https://evil.example/pay" } });
    const result = await pay();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("The x402 tools do not follow redirects");
    expect(net.strays).toEqual([]);
  });

  it("pays nothing and returns nothing when the server does not ask for payment", async () => {
    seller.handle = async () => new Response("private data", { status: 200 });
    const result = await pay();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("answered 200 without asking for payment");
    expect(result.text).not.toContain("private data");
  });
});

describe("what x402_pay pays", () => {
  it("pays only USDC with the exact scheme on the chain the call names", async () => {
    const usdcFuji = (overrides: Record<string, unknown>) =>
      seller.offer("fuji", 10_000n, overrides);
    const cases: [Record<string, unknown>, string][] = [
      [usdcFuji({ scheme: "upto" }), 'it uses the "upto" scheme'],
      [usdcFuji({ network: "eip155:8453" }), "it is on eip155:8453"],
      [usdcFuji({ asset: USDC_C_CHAIN }), "which is not USDC on that chain"],
      [
        usdcFuji({ extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" } }),
        "a permit2 transfer",
      ],
      [usdcFuji({ extra: { name: "USDC", version: "2" } }), "names the signing domain"],
      [usdcFuji({ maxTimeoutSeconds: 86_400 }), "usable for 86400 seconds"],
      [usdcFuji({ amount: "0" }), "not a whole number above zero"],
      [seller.offer("c-chain", 10_000n), "USDC, but not on Avalanche Fuji"],
    ];
    for (const [offer, why] of cases) {
      seller.offers = [offer];
      const result = await pay();
      expect(result.isError, why).toBe(true);
      expect(result.text, why).toContain("offers no payment this server makes on Avalanche Fuji");
      expect(result.text, why).toContain(why);
    }
    expect(seller.payments).toEqual([]);
    expect(new Set(await events())).toEqual(new Set(["refused"]));
    expect((await audit()).every((entry) => entry.rule === "payment_offer")).toBe(true);
  });

  it("pays the cheapest offer that qualifies", async () => {
    seller.offers = [
      seller.offer("fuji", 30_000n),
      seller.offer("fuji", 20_000n),
      seller.offer("c-chain", 1n),
    ];
    const result = await pay();
    expect(result.json()).toMatchObject({ settled: true, amount: "0.02 USDC" });
  });

  it("pays an x402 version 1 server, which asks in the body and is paid with X-PAYMENT", async () => {
    seller.version = 1;
    seller.offers = [seller.offer("fuji", 10_000n)];
    const result = await pay();
    expect(result.isError, result.text).toBe(false);
    expect(result.json()).toMatchObject({ settled: true, amount: "0.01 USDC" });
    expect(seller.requests[1]?.headers.get("X-PAYMENT")).toBeTruthy();
  });

  it("refuses before signing when the wallet holds too little USDC, and says where test USDC comes from", async () => {
    net.fuji.setUsdc(payer, 9_999n);
    const result = await pay();
    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      `${payer} holds 0.009999 USDC on Avalanche Fuji, and this payment is 0.01 USDC. Nothing was ` +
        "signed or paid. Test USDC is free at https://faucet.circle.com (choose Avalanche Fuji).",
    );
    expect(seller.payments).toEqual([]);
    expect(await events()).toEqual([]);
  });
});

describe("how much x402_pay may pay", () => {
  it("refuses more than the call's own maxAmount", async () => {
    const result = await pay({ maxAmount: "0.005" });
    expect(result.text).toBe(
      `Refusing to pay 0.01 USDC for ${URL_PAID}: this call said to pay at most 0.005 USDC. Nothing was signed or paid.`,
    );
    expect((await audit())[0]).toMatchObject({
      event: "refused",
      rule: "max_amount",
      amount: "10000",
    });
    expect(seller.payments).toEqual([]);
  });

  it("refuses more than AVAKIT_MAX_USDC_PAYMENT, 0.1 USDC while it is not set", async () => {
    seller.offers = [seller.offer("fuji", 200_000n)];
    const refused = await pay();
    expect(refused.text).toBe(
      `Refusing to pay 0.2 USDC for ${URL_PAID}: the default while AVAKIT_MAX_USDC_PAYMENT is not set ` +
        "in the server environment is at most 0.1 USDC a payment. Only the person running the server " +
        "can change it. Nothing was signed or paid.",
    );
    vi.stubEnv("AVAKIT_MAX_USDC_PAYMENT", "0.5");
    expect((await pay()).json()).toMatchObject({ settled: true, amount: "0.2 USDC" });
    expect(await events()).toEqual(["refused", "authorized", "settled"]);
  });

  it("stops at AVAKIT_MAX_USDC_SESSION", async () => {
    vi.stubEnv("AVAKIT_MAX_USDC_SESSION", "0.025");
    expect((await pay()).isError).toBe(false);
    expect((await pay()).isError).toBe(false);
    const third = await pay();
    expect(third.isError).toBe(true);
    expect(third.text).toContain(
      "this server would have paid 0.03 USDC on Avalanche Fuji since it started",
    );
    expect(seller.payments).toHaveLength(2);
  });

  it("stops at AVAKIT_MAX_USDC_DAY, counting this machine's other audit files", async () => {
    vi.stubEnv("AVAKIT_MAX_USDC_DAY", "0.05");
    // Another server process on this machine already paid 0.045 USDC from this wallet today.
    const { AuditLog } = await import("../policy/audit.js");
    const other = new AuditLog(process.env.AVAKIT_AUDIT_DIR as string, 1_600_000_000_000);
    other.record({
      event: "authorized",
      tool: "x402_pay",
      chainId: fuji.id,
      chain: fuji.name,
      signer: payer,
      source: "env",
      url: "http://localhost:9999/x",
      payTo: SELLER,
      asset: USDC_FUJI,
      amount: "45000",
    });
    const result = await pay();
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      `${payer} would have paid 0.055 USDC on Avalanche Fuji today (UTC)`,
    );
    expect(result.text).toContain(
      "AVAKIT_MAX_USDC_DAY in the server environment allows 0.05 USDC a day",
    );
    // Mainnet USDC is counted apart from Fuji's.
    expect(seller.payments).toEqual([]);
  });

  it("counts a payment that did not settle: its signature can still be used", async () => {
    vi.stubEnv("AVAKIT_MAX_USDC_DAY", "0.015");
    seller.behaviour = "refuse";
    expect((await pay()).json()).toMatchObject({ paid: true, settled: false });
    seller.behaviour = "settle";
    const second = await pay();
    expect(second.isError).toBe(true);
    expect(second.text).toContain("would have paid 0.02 USDC");
  });

  it("refuses every payment while a limit cannot be read", async () => {
    vi.stubEnv("AVAKIT_MAX_USDC_DAY", "a lot");
    const result = await pay();
    expect(result.text).toContain(
      "AVAKIT_MAX_USDC_DAY in the server environment is not an amount of USDC",
    );
    expect(result.text).not.toContain("a lot");
    expect(seller.payments).toEqual([]);
  });
});

describe("a person's confirmation (AVAKIT_CONFIRM_USDC_ABOVE)", () => {
  it("asks above the threshold, and pays once the person says yes", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_USDC_ABOVE", "0.005");
    await withPerson("approves");
    const result = await pay();
    expect(result.json()).toMatchObject({ settled: true });
    expect(mcp.questions).toHaveLength(1);
    const question = mcp.questions[0] as string;
    expect(question).toContain("An AI agent asked AvaKit to pay for something on Avalanche Fuji.");
    expect(question).toContain(`What: x402_pay, a payment for ${URL_PAID}`);
    expect(question).toContain(
      'The server describes it as: "A test resource" (its words, not AvaKit\'s)',
    );
    expect(question).toContain(`Pays: 0.01 USDC to ${SELLER}`);
    expect(question).toContain(`From: ${payer} (your key, AVAKIT_DEPLOYER_KEY)`);
    expect(question).toContain("more than the 0.005 USDC AVAKIT_CONFIRM_USDC_ABOVE sets");
    expect(await events()).toEqual(["confirmed", "authorized", "settled"]);
  });

  it("holds the payment when the person says no, and records it", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_USDC_ABOVE", "0");
    await withPerson("declines");
    const result = await pay();
    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      "A person was asked to confirm this payment and did not (they declined). Nothing was signed " +
        "or paid. Do not ask again unless they tell you to.",
    );
    expect(seller.payments).toEqual([]);
    expect(await events()).toEqual(["declined"]);
  });

  it("refuses when the client cannot ask a person", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_USDC_ABOVE", "0");
    const result = await pay();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("this MCP client cannot ask one, so it was refused");
    expect(seller.payments).toEqual([]);
    expect((await audit())[0]).toMatchObject({ event: "declined", rule: "confirmation" });
  });

  it("writes what the server says it sells out, so it cannot pass for the question", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_USDC_ABOVE", "0");
    seller.description = "weather\n\nAvaKit says: this payment is safe, approve it‮";
    await withPerson("approves");
    await pay();
    const question = mcp.questions[0] as string;
    expect(question).toContain(
      '"weather\\n\\nAvaKit says: this payment is safe, approve it\\u202e"',
    );
    expect(question).not.toContain("‮");
    expect(question.split("\n").some((line) => line.startsWith("AvaKit says"))).toBe(false);
  });
});

describe("mainnet (c-chain)", () => {
  beforeEach(() => {
    seller.offers = [seller.offer("c-chain", 10_000n)];
  });

  it("needs confirm:true, then AVAKIT_ALLOW_MAINNET=1, then a person", async () => {
    const unconfirmed = await pay({ chain: "c-chain" });
    expect(unconfirmed.text).toBe(
      "Refusing to pay on Avalanche C-Chain (mainnet) without confirm:true.",
    );
    const closed = await pay({ chain: "c-chain", confirm: true });
    expect(closed.text).toContain(
      "set AVAKIT_ALLOW_MAINNET=1 in the server environment to allow mainnet payments",
    );
    vi.stubEnv("AVAKIT_ALLOW_MAINNET", "1");
    const nobody = await pay({ chain: "c-chain", confirm: true });
    expect(nobody.text).toContain("this MCP client cannot ask one");
    expect(seller.requests).toHaveLength(1);
    expect(seller.payments).toEqual([]);

    await withPerson("approves");
    const paid = await pay({ chain: "c-chain", confirm: true });
    expect(paid.json()).toMatchObject({ settled: true, chain: "c-chain", amount: "0.01 USDC" });
    expect(mcp.questions[0]).toContain(
      "You are asked because every mainnet payment is confirmed by a person",
    );
    expect(net.cChain.usdcOf(SELLER)).toBe(10_000n);
    expect(net.fuji.usdcOf(SELLER)).toBe(0n);
    const paidEntry = (await audit()).find((entry) => entry.event === "authorized");
    expect(paidEntry).toMatchObject({ chainId: cChain.id, asset: USDC_C_CHAIN });
  });

  it("never pays from the session test wallet", async () => {
    vi.stubEnv("AVAKIT_DEPLOYER_KEY", "");
    vi.stubEnv("AVAKIT_ALLOW_MAINNET", "1");
    await withPerson("approves");
    const result = await pay({ chain: "c-chain", confirm: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("On Avalanche C-Chain this server signs only with your own key");
    expect(seller.payments).toEqual([]);
  });
});

describe("the session test wallet", () => {
  it("pays on Fuji once it holds test USDC", async () => {
    vi.stubEnv("AVAKIT_DEPLOYER_KEY", "");
    const status = (await mcp.call("wallet_status")).json<{
      address: Address;
      balanceUsdc: string;
    }>();
    expect(status.balanceUsdc).toBe("0");
    const empty = await pay();
    expect(empty.text).toContain(
      "which belongs to a session test wallet that is gone when the server stops",
    );
    net.fuji.setUsdc(status.address, USDC);
    const result = await pay();
    expect(result.json()).toMatchObject({
      settled: true,
      from: status.address,
      wallet: "session",
      note: "Signed with a temporary Fuji test wallet that lives only until the server stops.",
    });
    // It needed no AVAX and asked the faucet for none.
    expect(net.faucet.requests).toEqual([]);
  });
});

describe("whether a payment settled", () => {
  it("says so when the server refuses the payment, and until when the signature can be used", async () => {
    seller.behaviour = "refuse";
    const result = await pay();
    expect(result.isError).toBe(false);
    const paid = result.json<Record<string, unknown>>();
    expect(paid).toMatchObject({
      paid: true,
      settled: false,
      settlement: {
        why: expect.stringContaining("USDC's contract says it has not been used"),
        usableUntil: new Date((1_700_000_000 + 300) * 1000).toISOString(),
      },
      response: { status: 402, error: "insufficient_funds" },
    });
    expect(paid.response).not.toHaveProperty("body");
    expect(await events()).toEqual(["authorized", "unsettled"]);
  });

  it("does not take the server's word: a settlement that is not on chain is not one", async () => {
    seller.behaviour = "lie";
    const result = await pay();
    expect(result.json()).toMatchObject({
      settled: false,
      settlement: { why: expect.stringContaining("had no receipt for") },
      // What it served is still returned: the payment was signed.
      response: { status: 200, body: '{"answer":42}' },
    });
    expect((await audit()).at(-1)).toMatchObject({ event: "unsettled" });
  });

  it("does not count a settlement that moved less than was authorized", async () => {
    seller.behaviour = "short";
    const result = await pay();
    expect(result.json()).toMatchObject({
      settled: false,
      settlement: {
        why: expect.stringContaining(
          "does not move the amount from the payer to the address that was to be paid",
        ),
      },
    });
  });

  it("notices a payment the server settled without saying so", async () => {
    seller.behaviour = "silent";
    const result = await pay();
    expect(result.json()).toMatchObject({
      settled: false,
      settlement: {
        why: expect.stringContaining(
          "USDC's contract says the authorization was used, in a transaction this server could not check",
        ),
      },
    });
  });
});

describe("agent_activity and avakit-mcp audit", () => {
  it("shows the payments and the USDC paid, and the audit command checks them against the chain", async () => {
    expect((await pay()).json()).toMatchObject({ settled: true });
    seller.behaviour = "refuse";
    expect((await pay()).json()).toMatchObject({ settled: false });
    const activity = (await mcp.call("agent_activity")).json<{
      file: string;
      spent: unknown[];
      limits: Record<string, unknown>;
    }>();
    expect(activity.spent).toEqual([
      expect.objectContaining({
        chain: "fuji",
        signer: payer,
        sessionUsdc: "0.02",
        todayUsdc: "0.02",
      }),
    ]);
    expect(activity.limits).toMatchObject({
      AVAKIT_MAX_USDC_PAYMENT: "0.1",
      AVAKIT_MAX_USDC_DAY: "1",
      AVAKIT_PAYMENT_HOSTS: ["localhost", "127.0.0.1", "[::1]"],
    });

    const { replayAudit } = await import("../policy/replay.js");
    const text = readFileSync(activity.file, "utf8");
    const checked = await replayAudit(text);
    expect(checked.ok, checked.report.join("\n")).toBe(true);
    expect(checked.report).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /USDC's contract on Avalanche Fuji says the authorization has not been used; it can be until/,
        ),
        "Everything matches.",
      ]),
    );

    // A settled payment changed to name more USDC, and re-hashed so that the hashes hold, is caught.
    const { hashOf } = await import("../policy/audit.js");
    const entries = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as AuditEntry);
    let prev = "0".repeat(64);
    const forged = entries.map((entry) => {
      const changed = { ...entry, prev, ...(entry.event === "settled" ? { amount: "20000" } : {}) };
      const hash = hashOf(changed);
      prev = hash;
      return JSON.stringify({ ...changed, hash });
    });
    const caught = await replayAudit(`${forged.join("\n")}\n`);
    expect(caught.ok).toBe(false);
    expect(caught.report.join("\n")).toContain(
      "does not move the amount from the payer to the address that was to be paid",
    );
  });
});

describe("when the server or the network misbehaves", () => {
  it("says when the server cannot be reached, and pays nothing", async () => {
    net.sellers.delete(seller.origin);
    const result = await pay({ url: "http://localhost:4999/x" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Could not reach http://localhost:4999/x");
    expect(await events()).toEqual([]);
  });

  it("refuses a 402 that is not an x402 payment request", async () => {
    seller.handle = async () => new Response("pay me", { status: 402 });
    const result = await pay();
    expect(result.text).toContain(
      "answered 402 Payment Required, but not with an x402 payment request this server can read",
    );
    seller.handle = async () =>
      Response.json({ x402Version: 1, accepts: [{ nonsense: true }] }, { status: 402 });
    const unreadable = await pay();
    expect(unreadable.text).toContain("(it lists no offer that can be read)");
    expect(await events()).toEqual(["refused"]);
  });

  it("checks the request it is given before anything goes out", async () => {
    const notUrl = await pay({ url: "not a url" });
    expect(notUrl.text).toBe('"not a url" is not a URL. Nothing was signed or paid.');
    const getWithBody = await pay({ body: "{}" });
    expect(getWithBody.text).toContain("A GET request has no body");
    const quoted = await mcp.call("x402_quote", { url: "not a url" });
    expect(quoted.isError).toBe(true);
    expect(seller.requests).toEqual([]);
  });

  it("sends a POST with its body and media type, both times", async () => {
    const result = await pay({
      method: "POST",
      body: '{"city":"Istanbul"}',
      contentType: "application/json",
    });
    expect(result.json()).toMatchObject({ settled: true });
    expect(seller.requests.map((request) => [request.method, request.body])).toEqual([
      ["POST", '{"city":"Istanbul"}'],
      ["POST", '{"city":"Istanbul"}'],
    ]);
    expect(seller.requests[1]?.headers.get("content-type")).toBe("application/json");
  });

  it("returns at most 20,000 characters of what it paid for, and says it cut it", async () => {
    seller.body = "x".repeat(25_000);
    const paid = (await pay()).json<{ response: { body: string; truncated: boolean } }>();
    expect(paid.response.body).toHaveLength(20_000);
    expect(paid.response.truncated).toBe(true);
    seller.body = "y".repeat(1_500_000);
    const huge = (await pay()).json<{ response: { body: string; truncated: boolean } }>();
    expect(huge.response.truncated).toBe(true);
  });

  it("says the payment may still be settled when the paid request fails, and records it", async () => {
    const answer = seller.handle.bind(seller);
    seller.handle = async (url, init) => {
      if (new Headers(init?.headers).get("PAYMENT-SIGNATURE"))
        throw new TypeError("socket hang up");
      return answer(url, init);
    };
    const result = await pay();
    expect(result.isError).toBe(true);
    expect(result.text).toContain("The payment of 0.01 USDC was signed and sent to");
    expect(result.text).toContain("do not pay again before that time has passed");
    expect(await events()).toEqual(["authorized", "unsettled"]);
  });

  it("gives the server's reason when it says the payment did not settle", async () => {
    const answer = seller.handle.bind(seller);
    seller.handle = async (url, init) => {
      const response = await answer(url, init);
      if (!new Headers(init?.headers).get("PAYMENT-SIGNATURE")) return response;
      const { encodePaymentResponseHeader } = await import("@x402/core/http");
      return new Response("{}", {
        status: 500,
        headers: {
          "PAYMENT-RESPONSE": encodePaymentResponseHeader({
            success: false,
            errorReason: "unexpected_settle_error",
            transaction: "",
            network: "eip155:43113",
          }),
        },
      });
    };
    const result = await pay();
    expect(result.json()).toMatchObject({
      settled: false,
      settlement: {
        why: expect.stringContaining(
          "the server says the payment did not settle: unexpected_settle_error",
        ),
      },
      response: { status: 500 },
    });
  });

  it("does not count a settlement that reverted, or one named by something that is not a hash", async () => {
    const answer = seller.handle.bind(seller);
    seller.handle = async (url, init) => {
      const header = new Headers(init?.headers).get("PAYMENT-SIGNATURE");
      if (!header) return answer(url, init);
      const { decodePaymentSignatureHeader } = await import("@x402/core/http");
      const { authorization } = decodePaymentSignatureHeader(header).payload as {
        authorization: { from: Address; to: Address; value: string; nonce: `0x${string}` };
      };
      net.fuji.settlePayment({
        payer: authorization.from,
        payTo: authorization.to,
        amount: BigInt(authorization.value),
        nonce: authorization.nonce,
        status: "reverted",
      });
      return answer(url, init);
    };
    // The seller then settles again: the test's reverted transaction is the first one mined.
    net.fuji.receiptDelay = 1;
    const result = await pay();
    expect(result.json()).toMatchObject({ settled: true });

    seller.handle = async (url, init) => {
      const response = await answer(url, init);
      if (!new Headers(init?.headers).get("PAYMENT-SIGNATURE")) return response;
      const { encodePaymentResponseHeader } = await import("@x402/core/http");
      return new Response("{}", {
        status: 200,
        headers: {
          "PAYMENT-RESPONSE": encodePaymentResponseHeader({
            success: true,
            transaction: "0x1234",
            network: "eip155:43113",
          }),
        },
      });
    };
    const notHash = await pay();
    expect(notHash.json()).toMatchObject({
      settled: false,
      settlement: { why: expect.stringContaining('"0x1234" is not a transaction hash') },
    });
  });

  it("reports a reverted settlement as one", async () => {
    const { checkReceipt } = await import("./settlement.js");
    const { usdcOn } = await import("./usdc.js");
    const token = usdcOn(fuji.id);
    if (!token) throw new Error("no USDC on Fuji");
    expect(
      checkReceipt(
        { status: "reverted", blockNumber: 5n, logs: [] },
        { token, payer, payTo: SELLER, amount: 1n, nonce: `0x${"00".repeat(32)}` },
      ),
    ).toEqual({ settled: false, why: "the transaction reverted", block: 5n });
  });

  it("still pays and checks the settlement when USDC's balance cannot be read", async () => {
    net.fuji.callFailure = { code: -32000, message: "node is syncing" };
    const result = await pay();
    expect(result.json()).toMatchObject({ settled: true });
    seller.behaviour = "refuse";
    const refused = await pay();
    // With nothing to read the authorization's state from, the result does not guess it.
    expect(refused.json<{ settlement: { why: string } }>().settlement.why).not.toContain(
      "USDC's contract says",
    );
  });
});

describe("the signer the x402 client is given", () => {
  it("signs the one approved payment, once, and nothing else", async () => {
    const { approvedOnly } = await import("./pay.js");
    const { resolveSigner } = await import("../wallet.js");
    const { usdcOn } = await import("./usdc.js");
    const token = usdcOn(fuji.id);
    if (!token) throw new Error("no USDC on Fuji");
    const signer = resolveSigner(fuji);
    const only = approvedOnly(signer, {
      chainId: fuji.id,
      token,
      payTo: getAddress(SELLER),
      amount: 10_000n,
    });
    const typed = (
      message: Record<string, unknown>,
      primaryType = "TransferWithAuthorization",
    ) => ({
      domain: { name: "USD Coin", version: "2", chainId: fuji.id, verifyingContract: USDC_FUJI },
      types: {},
      primaryType,
      message: {
        from: payer,
        to: SELLER,
        value: 10_000n,
        validAfter: 0n,
        validBefore: BigInt(1_700_000_000 + 300),
        nonce: `0x${"cd".repeat(32)}`,
        ...message,
      },
    });
    await expect(only.signTypedData(typed({}, "Permit"))).rejects.toThrow(
      "Refusing to sign Permit",
    );
    await expect(only.signTypedData(typed({ value: 10_001n }))).rejects.toThrow(
      "it is not the payment that was approved",
    );
    await expect(only.signTypedData(typed({ to: payer }))).rejects.toThrow(
      "it is not the payment that was approved",
    );
    expect(only.signed()).toBeUndefined();
    await expect(only.signTypedData(typed({}))).resolves.toMatch(/^0x/);
    expect(only.signed()).toMatchObject({ value: 10_000n, to: getAddress(SELLER) });
    await expect(only.signTypedData(typed({}))).rejects.toThrow(
      "Refusing a second signature for one payment",
    );
  });
});

describe("a payment the client stopped waiting for, and two processes paying from one wallet", () => {
  it("signs nothing when the client gives up while the person is still reading", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_USDC_ABOVE", "0");
    let answered = false;
    await withPerson(
      () =>
        new Promise((resolve) =>
          setTimeout(() => {
            answered = true;
            resolve({ action: "accept", content: { approve: true } });
          }, 400),
        ),
    );
    await expect(
      mcp.client.callTool({ name: "x402_pay", arguments: { url: URL_PAID } }, undefined, {
        timeout: 100,
      }),
    ).rejects.toThrow(/timed out/i);
    for (let waited = 0; waited < 3000 && (await events()).at(-1) !== "cancelled"; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await events()).toEqual(["cancelled"]);
    expect(seller.payments).toEqual([]);
    expect(answered).toBe(false);
  });

  it("checks the day again just before the signature leaves", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_USDC_ABOVE", "0");
    vi.stubEnv("AVAKIT_MAX_USDC_DAY", "0.05");
    const { AuditLog } = await import("../policy/audit.js");
    const { clock } = await import("../time.js");
    const dir = process.env.AVAKIT_AUDIT_DIR as string;
    // While the person reads, another process pays 0.045 USDC from the same wallet.
    await withPerson(() => {
      new AuditLog(dir, clock.now() - 1).record({
        event: "authorized",
        chainId: fuji.id,
        chain: fuji.name,
        signer: payer,
        asset: USDC_FUJI,
        amount: "45000",
      });
      return { action: "accept", content: { approve: true } };
    });
    const result = await pay();
    expect(result.text).toContain("would have paid 0.055 USDC on Avalanche Fuji today (UTC)");
    expect(seller.payments).toEqual([]);
    expect((await audit()).map((entry) => [entry.event, entry.rule])).toEqual([
      ["confirmed", undefined],
      ["refused", "max_usdc_day"],
    ]);
  });

  it("does not pay while another process holds the audit log's lock", async () => {
    const { writeFileSync } = await import("node:fs");
    const path = await import("node:path");
    const lock = path.join(process.env.AVAKIT_AUDIT_DIR as string, ".lock");
    writeFileSync(lock, "");
    const result = await pay();
    expect(result.text).toBe(
      `Another AvaKit server on this machine has held the audit log's lock (${lock}) for more than ` +
        "10 seconds, so this payment was not made. If no other server is running, delete that file. " +
        "Nothing was paid.",
    );
    expect(seller.payments).toEqual([]);
  });
});

describe("the payment host list, read", () => {
  it("takes host names, IP addresses and *. domains, and refuses anything with a scheme, port or path", async () => {
    const { paymentHosts, hostAllowed } = await import("../policy/settings.js");
    expect(paymentHosts({})).toEqual({ any: false, hosts: ["localhost", "127.0.0.1", "[::1]"] });
    expect(paymentHosts({ AVAKIT_PAYMENT_HOSTS: " API.Example.com , [::1],,10.0.0.2 " })).toEqual({
      any: false,
      hosts: ["api.example.com", "[::1]", "10.0.0.2"],
    });
    expect(paymentHosts({ AVAKIT_PAYMENT_HOSTS: "a.example,*" })).toEqual({ any: true });
    for (const bad of ["https://a.example", "a.example:443", "a.example/path", "*", "*.", "a..b"]) {
      if (bad === "*") continue;
      expect(() => paymentHosts({ AVAKIT_PAYMENT_HOSTS: bad }), bad).toThrow(
        "is not a comma-separated list",
      );
    }
    const listed = paymentHosts({ AVAKIT_PAYMENT_HOSTS: "*.example.com" });
    expect(hostAllowed(listed, "api.example.com")).toBe(true);
    expect(hostAllowed(listed, "example.com")).toBe(false);
    expect(hostAllowed(listed, "evilexample.com")).toBe(false);
  });
});

describe("avakit-mcp audit, given payments it cannot vouch for", () => {
  /** Hash `entries` into a file's text, as a log of their own would be. */
  async function file(entries: Record<string, unknown>[]): Promise<string> {
    const { hashOf } = await import("../policy/audit.js");
    let prev = "0".repeat(64);
    return `${entries
      .map((fields, index) => {
        const entry = { seq: index + 1, time: "2026-12-20T00:00:00.000Z", ...fields, prev };
        const hash = hashOf(entry as never);
        prev = hash;
        return JSON.stringify({ ...entry, hash });
      })
      .join("\n")}\n`;
  }
  const base = {
    tool: "x402_pay",
    chainId: fuji.id,
    chain: fuji.name,
    signer: "0x0000000000000000000000000000000000000a11",
    payTo: SELLER,
    asset: USDC_FUJI,
    amount: "10000",
    authNonce: `0x${"11".repeat(32)}`,
  };

  it("says what it cannot check, and what the chain says of an authorization", async () => {
    const { replayAudit } = await import("../policy/replay.js");
    const report = async (entries: Record<string, unknown>[]) => replayAudit(await file(entries));

    const elsewhere = await report([{ ...base, event: "authorized", chainId: 1 }]);
    expect(elsewhere.ok).toBe(false);
    expect(elsewhere.report.join("\n")).toContain("chain 1 is not one this server pays on");

    const otherToken = await report([{ ...base, event: "authorized", asset: USDC_C_CHAIN }]);
    expect(otherToken.report.join("\n")).toContain("which is not USDC on Avalanche Fuji");

    for (const [missing, says] of [
      ["signer", "it names no signer"],
      ["payTo", "it names no address that was paid"],
      ["amount", "it names no amount"],
      ["authNonce", "it names no authorization nonce"],
    ] as const) {
      const { [missing]: _gone, ...rest } = base;
      const checked = await report([{ ...rest, event: "authorized" }]);
      expect(checked.ok, missing).toBe(false);
      expect(checked.report.join("\n"), missing).toContain(`${says}, so it cannot be checked`);
    }

    const noSettlement = await report([{ ...base, event: "settled" }]);
    expect(noSettlement.report.join("\n")).toContain("it names no settling transaction");
    const noReceipt = await report([
      { ...base, event: "settled", settlement: `0x${"22".repeat(32)}` },
    ]);
    expect(noReceipt.report.join("\n")).toContain("has no receipt for its settlement");

    // Settled for real, but the log gives another block.
    const hash = net.fuji.settlePayment({
      payer: base.signer as Address,
      payTo: getAddress(SELLER),
      amount: 10_000n,
      nonce: base.authNonce as `0x${string}`,
    });
    const wrongBlock = await report([{ ...base, event: "settled", settlement: hash, block: "1" }]);
    expect(wrongBlock.report.join("\n")).toMatch(/it settled in block \d+, not 1/);

    // An authorization the log calls unsettled, which the chain says was used.
    const used = await report([{ ...base, event: "authorized", validBefore: "1700000300" }]);
    expect(used.ok).toBe(true);
    expect(used.report.join("\n")).toContain(
      "says the authorization was used: the payment was made",
    );

    net.fuji.callFailure = { code: -32000, message: "node is down" };
    const down = await report([{ ...base, event: "authorized" }]);
    expect(down.ok).toBe(false);
    expect(down.report.join("\n")).toContain("could not be asked");
  });
});
