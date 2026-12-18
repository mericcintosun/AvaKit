/**
 * The limits of policy/ and the person's confirmation, through the tools on the
 * fake network: the functions a call may use, the fee one transaction may pay,
 * what a session and a day may spend, and the question a person is asked. Each
 * refusal has to come before the faucet is asked or anything is signed, and
 * each decision has to be in the audit log.
 *
 * Every test starts a fresh server and has an audit folder of its own
 * (testing/setup.ts).
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cChain, fuji } from "@avakit/core";
import { type Address, parseEther, toFunctionSelector } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection, Person } from "../testing/connect.js";
import type { FakeNetwork } from "../testing/network.js";
import type { AuditEntry } from "./audit.js";

const CONTRACT = "0x00000000000000000000000000000000000000c1";
const ABI = ["function mint() returns (uint256)", "function burn(uint256)"];
const DEPLOY = { abi: [], bytecode: "0x6080" };
const AVAX = 10n ** 18n;
/** gas 120,000 × (1.2 × 1 nAVAX base fee + 0.5 nAVAX tip): the most a default call may pay. */
const MAX_FEE = 120_000n * 1_700_000_000n;
/** gas 120,000 × 1.5 nAVAX: what it pays once mined. */
const FEE = 120_000n * 1_500_000_000n;

let mcp: Connection;
let net: FakeNetwork;
let stderr: string[];
let deployer: Address;

beforeEach(async () => {
  vi.resetModules();
  net = (await import("../testing/network.js")).fakeNetwork();
  (await import("../testing/network.js")).fakeClock();
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  for (const variable of [
    "AVAKIT_TEST_WALLET",
    "AVAKIT_ALLOW_MAINNET",
    "AVAKIT_FAUCET_URL",
    "AVAKIT_MCP_ROOT",
    "AVAKIT_WRITE_ALLOWLIST",
    "AVAKIT_MAX_VALUE",
    "AVAKIT_MAX_FEE",
    "AVAKIT_MAX_SPEND_SESSION",
    "AVAKIT_MAX_SPEND_DAY",
    "AVAKIT_METHOD_ALLOWLIST",
    "AVAKIT_CONFIRM_ABOVE",
  ]) {
    vi.stubEnv(variable, "");
  }
  const key = generatePrivateKey();
  deployer = privateKeyToAccount(key).address;
  vi.stubEnv("AVAKIT_DEPLOYER_KEY", key);
  for (const node of [net.fuji, net.cChain]) node.setBalance(deployer, 10n * AVAX);
  net.fuji.setCode(CONTRACT);
  net.cChain.setCode(CONTRACT);
  vi.stubEnv("AVAKIT_WRITE_ALLOWLIST", CONTRACT);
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

const call = (functionName: string, extra: Record<string, unknown> = {}) =>
  mcp.call("write_contract", {
    address: CONTRACT,
    abi: ABI,
    functionName,
    ...(functionName === "burn" ? { args: ["1"] } : {}),
    ...extra,
  });

/** This test's audit file, read and checked. */
async function audit(): Promise<AuditEntry[]> {
  const { auditLog, verifyAudit } = await import("./audit.js");
  const log = auditLog();
  if (log.entries().length === 0) return [];
  const checked = verifyAudit(readFileSync(log.file, "utf8"));
  expect(checked.ok).toBe(true);
  return checked.entries;
}

const events = async () => (await audit()).map((entry) => entry.event);

describe("the functions write_contract may call (AVAKIT_METHOD_ALLOWLIST)", () => {
  it("calls any function while it is not set", async () => {
    expect((await call("burn")).isError).toBe(false);
    expect((await call("mint")).isError).toBe(false);
  });

  it("refuses an unlisted function before the chain is asked anything, and records why", async () => {
    vi.stubEnv("AVAKIT_METHOD_ALLOWLIST", "mint()");
    const refused = await call("burn");
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe(
      `Refusing to call burn(uint256) on ${CONTRACT.replace("c1", "C1")} on Avalanche Fuji: ` +
        "AVAKIT_METHOD_ALLOWLIST in the server environment lets write_contract call only mint(). " +
        "Only the person running the server can change it. Nothing was signed or sent.",
    );
    expect(net.fuji.calls).toEqual([]);

    expect((await call("mint")).isError).toBe(false);
    expect(net.fuji.sent).toHaveLength(1);
    const entries = await audit();
    expect(entries[0]).toMatchObject({
      event: "refused",
      tool: "write_contract",
      chain: "Avalanche Fuji",
      rule: "method_allowlist",
    });
    expect(entries.slice(1).map((entry) => entry.event)).toEqual(["signed", "mined"]);
    expect(entries[1]).toMatchObject({ method: "mint()", to: CONTRACT });
  });

  it("is checked again by the signer, in the transaction's own selector", async () => {
    vi.stubEnv("AVAKIT_METHOD_ALLOWLIST", "mint()");
    const { resolveSigner } = await import("../wallet.js");
    const signer = resolveSigner(fuji);
    const transaction = {
      chainId: fuji.id,
      nonce: 0,
      gas: 100_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1n,
      to: CONTRACT as Address,
      value: 0n,
    };
    await expect(
      signer.signTransaction({ ...transaction, data: toFunctionSelector("burn(uint256)") }),
    ).rejects.toThrow(/^Refusing to call the function with selector 0x42966c68 on/);
    await expect(
      signer.signTransaction({ ...transaction, data: toFunctionSelector("mint()") }),
    ).resolves.toMatch(/^0x02/);
  });

  it("refuses everything while the list cannot be read, without repeating it", async () => {
    vi.stubEnv("AVAKIT_METHOD_ALLOWLIST", "mint(),burn");
    const refused = await call("mint");
    expect(refused.text).toBe(
      "AVAKIT_METHOD_ALLOWLIST in the server environment is not a comma-separated list of function " +
        "signatures such as mint() or transfer(address,uint256), with full type names and no " +
        "parameter names (entry 2 is not one), so write_contract calls nothing until the person " +
        "running the server fixes it. Nothing was signed or sent.",
    );
    expect(net.fuji.calls).toEqual([]);
    expect((await audit())[0]).toMatchObject({ event: "refused", rule: "misconfigured" });
  });
});

describe("the fee one transaction may pay (AVAKIT_MAX_FEE)", () => {
  it("refuses a transaction that may pay more, before the faucet or the signer is asked", async () => {
    // The session test wallet, empty: getting as far as funding it would ask the faucet.
    vi.stubEnv("AVAKIT_DEPLOYER_KEY", "");
    net.fuji.gasEstimate = 60_000_000n; // 0.102 AVAX at 1.7 nAVAX
    const refused = await mcp.call("deploy_contract", DEPLOY);
    expect(refused.text).toBe(
      "Refusing this transaction: at the current gas price it may pay up to 0.102 AVAX in network " +
        "fees on Avalanche Fuji, and one transaction may pay at most 0.1 AVAX, the default while " +
        "AVAKIT_MAX_FEE is not set in the server environment. Only the person running the server " +
        "can change it. Nothing was signed or sent.",
    );
    expect(net.faucet.requests).toEqual([]);
    expect(net.fuji.sent).toEqual([]);
    expect(await events()).toEqual(["refused"]);

    vi.stubEnv("AVAKIT_MAX_FEE", "0.2");
    vi.stubEnv("AVAKIT_DEPLOYER_KEY", generatePrivateKey());
    net.fuji.setBalance(
      privateKeyToAccount(process.env.AVAKIT_DEPLOYER_KEY as `0x${string}`).address,
      AVAX,
    );
    expect((await mcp.call("deploy_contract", DEPLOY)).isError).toBe(false);
  });

  it("is checked again by the signer", async () => {
    vi.stubEnv("AVAKIT_MAX_FEE", "0.001");
    const { resolveSigner } = await import("../wallet.js");
    await expect(
      resolveSigner(fuji).signTransaction({
        chainId: fuji.id,
        nonce: 0,
        gas: 1_000_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1n,
        data: "0x6080",
        value: 0n,
      }),
    ).rejects.toThrow(/may pay up to 0\.002 AVAX in network fees/);
  });
});

describe("what a session and a day may spend", () => {
  it("refuses the transaction that would pass AVAKIT_MAX_SPEND_SESSION, counting mined fees as paid", async () => {
    // Two calls fit: the first is counted at what it paid, the second at the most it may pay.
    vi.stubEnv("AVAKIT_MAX_SPEND_SESSION", "0.0004");
    expect((await call("mint")).isError).toBe(false);
    expect((await call("mint")).isError).toBe(false);
    const third = await call("mint");
    expect(third.text).toBe(
      "Refusing this transaction: with the 0.000204 AVAX it may spend, this server would have spent " +
        "0.000564 AVAX on Avalanche Fuji since it started, and AVAKIT_MAX_SPEND_SESSION in the server " +
        "environment allows 0.0004 AVAX. Only the person running the server can change it. Nothing " +
        "was signed or sent.",
    );
    expect(net.fuji.sent).toHaveLength(2);
    expect((await audit()).at(-1)).toMatchObject({ event: "refused", rule: "max_spend_session" });
  });

  it("refuses the transaction that would pass the day's 1 AVAX by default, sends and fees together", async () => {
    vi.stubEnv("AVAKIT_MAX_VALUE", "1");
    const buy = (wei: bigint) =>
      mcp.call("write_contract", {
        address: CONTRACT,
        abi: ["function buy() payable"],
        functionName: "buy",
        value: wei.toString(),
      });
    expect((await buy(parseEther("0.9"))).isError).toBe(false);
    const over = await buy(parseEther("0.1"));
    expect(over.text).toBe(
      `Refusing this transaction: with the 0.100204 AVAX it may spend, ${deployer} would have ` +
        "spent 1.000384 AVAX on Avalanche Fuji today (UTC), and the default while " +
        "AVAKIT_MAX_SPEND_DAY is not set in the server environment is 1 AVAX a day. The day starts " +
        "again at 00:00 UTC. Only the person running the server can change it. Nothing was signed " +
        "or sent.",
    );
    expect(net.fuji.sent).toHaveLength(1);
    // Mainnet is another currency, and another count.
    vi.stubEnv("AVAKIT_ALLOW_MAINNET", "1");
    vi.stubEnv("AVAKIT_CONFIRM_ABOVE", "100");
    expect((await call("mint", { chain: "c-chain", confirm: true })).isError).toBe(false);
  });

  it("counts what other server processes on this machine spent today, and not yesterday", async () => {
    vi.stubEnv("AVAKIT_MAX_SPEND_DAY", "0.5");
    const { AuditLog, GENESIS, hashOf } = await import("./audit.js");
    const { clock } = await import("../time.js");
    const dir = process.env.AVAKIT_AUDIT_DIR as string;
    const earlier = new AuditLog(dir, clock.now() - 1000);
    const spend = (wei: bigint, hash: string) => ({
      chainId: fuji.id,
      chain: fuji.name,
      signer: deployer,
      value: wei.toString(),
      maxFee: "0",
      txHash: hash,
    });
    earlier.record({ event: "signed", ...spend(parseEther("0.3"), "0x01") });
    // Rejected by the node: nothing was spent.
    earlier.record({ event: "signed", ...spend(parseEther("0.3"), "0x02") });
    earlier.record({ event: "rejected", ...spend(0n, "0x02") });
    // Yesterday's, written by hand with a time a day back.
    const old = {
      seq: 1,
      time: new Date(clock.now() - 86_400_000).toISOString(),
      event: "signed" as const,
      ...spend(parseEther("5"), "0x03"),
      prev: GENESIS,
    };
    writeFileSync(
      path.join(dir, "yesterday.jsonl"),
      `${JSON.stringify({ ...old, hash: hashOf(old) })}\n`,
    );
    // A file that is not an audit log is skipped.
    writeFileSync(path.join(dir, "broken.jsonl"), "not json\n");

    vi.stubEnv("AVAKIT_MAX_VALUE", "1");
    const buy = (wei: bigint) =>
      mcp.call("write_contract", {
        address: CONTRACT,
        abi: ["function buy() payable"],
        functionName: "buy",
        value: wei.toString(),
      });
    expect((await buy(parseEther("0.19"))).isError).toBe(false);
    const over = await buy(parseEther("0.01"));
    expect(over.text).toContain("would have spent 0.500384 AVAX on Avalanche Fuji today (UTC)");
    expect(over.text).toContain(
      "AVAKIT_MAX_SPEND_DAY in the server environment allows 0.5 AVAX a day",
    );
  });

  it("refuses everything while a limit cannot be read, without repeating it", async () => {
    for (const variable of ["AVAKIT_MAX_FEE", "AVAKIT_MAX_SPEND_SESSION", "AVAKIT_MAX_SPEND_DAY"]) {
      vi.stubEnv(variable, "lots");
      const refused = await call("mint");
      expect(refused.text, variable).toMatch(
        new RegExp(`^${variable} in the server environment is not an amount of AVAX such as 0\\.5`),
      );
      expect(refused.text).not.toContain("lots");
      vi.stubEnv(variable, "");
    }
    expect(net.fuji.sent).toEqual([]);
  });
});

describe("a person's confirmation (AVAKIT_CONFIRM_ABOVE)", () => {
  it("is not asked on Fuji while it is not set", async () => {
    await withPerson("declines");
    expect((await call("mint")).isError).toBe(false);
    expect(mcp.questions).toEqual([]);
  });

  it("asks above the threshold, shows what is signed, and sends once the person approves", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_ABOVE", "0.0001");
    await withPerson("approves");
    const result = await call("mint");
    expect(result.isError).toBe(false);
    expect(mcp.questions).toHaveLength(1);
    const [question] = mcp.questions;
    expect(question).toContain("An AI agent asked AvaKit to sign a transaction on Avalanche Fuji.");
    expect(question).toContain(`What: write_contract, call mint() on ${CONTRACT}`);
    expect(question).toContain(`From: ${deployer} (your key, AVAKIT_DEPLOYER_KEY)`);
    expect(question).toContain("Sends: 0 AVAX");
    expect(question).toContain("Network fee: at most 0.000204 AVAX");
    expect(question).toContain(
      "You are asked because it may spend 0.000204 AVAX, more than the 0.0001 AVAX AVAKIT_CONFIRM_ABOVE sets.",
    );
    expect(await events()).toEqual(["confirmed", "signed", "mined"]);
  });

  it("does not ask at or below the threshold", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_ABOVE", "0.000204");
    await withPerson("declines");
    expect((await call("mint")).isError).toBe(false);
    expect(mcp.questions).toEqual([]);
  });

  it("refuses when the person declines, closes the question or does not tick approve", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_ABOVE", "0");
    const answers: [Person, string][] = [
      [() => ({ action: "decline" }), "they declined"],
      [() => ({ action: "cancel" }), "they closed the question"],
      [() => ({ action: "accept", content: { approve: false } }), "they did not tick approve"],
    ];
    for (const [person, why] of answers) {
      await withPerson(person);
      const refused = await call("mint");
      expect(refused.text).toBe(
        `A person was asked to confirm this transaction and did not (${why}). Nothing was signed ` +
          "or sent. Do not ask again unless they tell you to.",
      );
    }
    expect(net.fuji.sent).toEqual([]);
    expect(await events()).toEqual(["declined", "declined", "declined"]);
  });

  it("refuses when the question cannot be asked, and when the client cannot ask at all", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_ABOVE", "0");
    await withPerson(() => {
      throw new Error("the client broke");
    });
    expect((await call("mint")).text).toContain("and did not (the question could not be asked)");

    const connecting = await import("../testing/connect.js");
    await mcp.close();
    mcp = await connecting.connect();
    const refused = await call("mint");
    expect(refused.text).toBe(
      "This transaction needs a person's confirmation (it may spend 0.000204 AVAX on Avalanche " +
        "Fuji), and this MCP client cannot ask one, so it was refused. Nothing was signed or sent. " +
        "The person running the server can use a client that supports MCP elicitation, or change " +
        "AVAKIT_CONFIRM_ABOVE in the server environment.",
    );
    expect(net.fuji.sent).toEqual([]);
    expect((await audit()).at(-1)).toMatchObject({ event: "declined", rule: "confirmation" });
  });

  it("is asked for every mainnet transaction while it is not set", async () => {
    vi.stubEnv("AVAKIT_ALLOW_MAINNET", "1");
    await withPerson("approves");
    expect((await call("mint", { chain: "c-chain", confirm: true })).isError).toBe(false);
    expect(mcp.questions[0]).toContain(
      "You are asked because every mainnet transaction is confirmed by a person while AVAKIT_CONFIRM_ABOVE is not set.",
    );
    expect(mcp.questions[0]).toContain("on Avalanche C-Chain");
    expect(net.cChain.sent).toHaveLength(1);
  });

  it("refuses everything while the threshold cannot be read", async () => {
    vi.stubEnv("AVAKIT_CONFIRM_ABOVE", "-1");
    expect((await call("mint")).text).toMatch(/^AVAKIT_CONFIRM_ABOVE in the server environment/);
    expect(net.fuji.sent).toEqual([]);
  });
});

describe("the audit log", () => {
  it("chains a deployment's entries and records a node's rejection", async () => {
    expect((await mcp.call("deploy_contract", DEPLOY)).isError).toBe(false);
    net.fuji.override("eth_sendRawTransaction", () => {
      throw { code: -32000, message: "transaction underpriced" };
    });
    expect((await call("mint")).isError).toBe(true);
    const entries = await audit();
    expect(entries.map((entry) => entry.event)).toEqual(["signed", "mined", "signed", "rejected"]);
    const [signed, mined] = entries;
    expect(signed).toMatchObject({
      seq: 1,
      tool: "deploy_contract",
      chainId: fuji.id,
      signer: deployer,
      source: "env",
      to: null,
      method: "deployment",
      value: "0",
      maxFee: MAX_FEE.toString(),
      nonce: 0,
    });
    expect(mined).toMatchObject({
      txHash: signed?.txHash,
      status: "success",
      fee: FEE.toString(),
    });
    expect(entries[3]).toMatchObject({ reason: "transaction underpriced" });
  });

  it("records a transaction with no receipt yet as unconfirmed", async () => {
    net.fuji.neverMine = true;
    const result = await call("mint");
    expect(result.text).toContain("had not confirmed it after 60 seconds");
    expect(await events()).toEqual(["signed", "unconfirmed"]);
  });

  it("records the refusals made before a transaction exists: the mainnet gates and the floor", async () => {
    expect((await call("mint", { chain: "c-chain" })).isError).toBe(true);
    vi.stubEnv("AVAKIT_WRITE_ALLOWLIST", "");
    expect((await call("mint")).isError).toBe(true);
    expect((await audit()).map((entry) => entry.rule)).toEqual([
      "mainnet_confirm",
      "contract_allowlist",
    ]);
  });

  it("refuses to send a transaction it cannot record", async () => {
    const blocked = path.join(process.env.AVAKIT_AUDIT_DIR as string, "a-file");
    writeFileSync(blocked, "");
    vi.stubEnv("AVAKIT_AUDIT_DIR", blocked);
    const result = await call("mint");
    expect(result.text).toMatch(
      /^This transaction was not sent: every transaction is written to the audit log before it goes out/,
    );
    expect(net.fuji.callsTo("eth_sendRawTransaction")).toEqual([]);
  });

  it("is shown by agent_activity, with the spending and the limits in force", async () => {
    vi.stubEnv("AVAKIT_METHOD_ALLOWLIST", "mint(), transfer(address, uint256)");
    expect((await call("mint")).isError).toBe(false);
    const activity = (await mcp.call("agent_activity", { last: 1 })).json<{
      file: string;
      intact: unknown;
      entries: AuditEntry[];
      total: number;
      spent: unknown[];
      limits: Record<string, unknown>;
    }>();
    expect(activity.intact).toBe(true);
    expect(activity.total).toBe(2);
    expect(activity.entries).toHaveLength(1);
    expect(activity.entries[0]).toMatchObject({ event: "mined", seq: 2 });
    expect(activity.entries[0]).not.toHaveProperty("prev");
    expect(activity.spent).toEqual([
      { chain: "fuji", signer: deployer, sessionAvax: "0.00018", todayAvax: "0.00018" },
    ]);
    expect(activity.limits).toEqual({
      AVAKIT_MAX_VALUE: "0.1",
      AVAKIT_MAX_FEE: "0.1",
      AVAKIT_MAX_SPEND_SESSION: null,
      AVAKIT_MAX_SPEND_DAY: "1",
      AVAKIT_CONFIRM_ABOVE: { fuji: "never asks", "c-chain": "0" },
      AVAKIT_METHOD_ALLOWLIST: ["mint()", "transfer(address,uint256)"],
      AVAKIT_WRITE_ALLOWLIST: { deployedInThisSession: true, listed: [CONTRACT] },
    });

    // A line changed afterwards breaks the chain.
    const lines = readFileSync(activity.file, "utf8").split("\n");
    lines[0] = (lines[0] as string).replace('"value":"0"', '"value":"1"');
    writeFileSync(activity.file, lines.join("\n"));
    const after = (await mcp.call("agent_activity")).json<{ intact: unknown }>();
    expect(after.intact).toBe("line 1: its hash does not match its contents: it was changed");
  });

  it("reports an empty session, an unreadable limit and a missing file", async () => {
    vi.stubEnv("AVAKIT_MAX_FEE", "much");
    vi.stubEnv("AVAKIT_WRITE_ALLOWLIST", "*");
    const empty = (await mcp.call("agent_activity")).json<{
      file: null;
      intact: unknown;
      entries: unknown[];
      limits: Record<string, unknown>;
    }>();
    expect(empty).toMatchObject({ file: null, intact: true, entries: [] });
    expect(empty.limits.AVAKIT_MAX_FEE).toMatch(/^misconfigured: AVAKIT_MAX_FEE in the server/);
    expect(empty.limits.AVAKIT_WRITE_ALLOWLIST).toBe("any");
    expect(empty.limits.AVAKIT_METHOD_ALLOWLIST).toBe("any");

    vi.stubEnv("AVAKIT_MAX_FEE", "");
    expect((await call("mint")).isError).toBe(false);
    const { auditLog } = await import("./audit.js");
    const file = auditLog().file;
    writeFileSync(file, readFileSync(file, "utf8").split("\n")[0] as string);
    expect((await mcp.call("agent_activity")).json<{ intact: unknown }>().intact).toBe(
      "the file holds 1 entries and this server wrote 2",
    );
    const { rmSync } = await import("node:fs");
    rmSync(file);
    expect((await mcp.call("agent_activity")).json<{ intact: string }>().intact).toMatch(
      /^the file could not be read: /,
    );
  });

  it("logs, and carries on, when an entry after the broadcast cannot be written", async () => {
    const { note } = await import("./authorize.js");
    const blocked = path.join(process.env.AVAKIT_AUDIT_DIR as string, "a-file");
    writeFileSync(blocked, "");
    vi.stubEnv("AVAKIT_AUDIT_DIR", blocked);
    expect(note({ event: "mined", chainId: fuji.id, chain: fuji.name })).toBeUndefined();
    expect(stderr.join("")).toContain("avakit-mcp: could not write to the audit log:");
  });
});

describe("the session wallet", () => {
  it("is held to the same limits", async () => {
    vi.stubEnv("AVAKIT_DEPLOYER_KEY", "");
    vi.stubEnv("AVAKIT_CONFIRM_ABOVE", "0");
    const refused = await mcp.call("deploy_contract", DEPLOY);
    expect(refused.text).toContain("this MCP client cannot ask one");
    expect(net.faucet.requests).toEqual([]);
    expect((await audit())[0]).toMatchObject({ source: "session", event: "declined" });
  });

  it("never pairs with mainnet, whatever a caller passes", async () => {
    vi.stubEnv("AVAKIT_DEPLOYER_KEY", "");
    const { resolveSigner } = await import("../wallet.js");
    const { send } = await import("../send.js");
    await expect(
      send(cChain, resolveSigner(fuji), {
        kind: "transaction",
        tool: "write_contract",
        method: "mint()",
        to: CONTRACT,
        data: "0x1249c58b",
      }),
    ).rejects.toThrow("not on Avalanche C-Chain");
    expect(net.cChain.calls).toEqual([]);
  });
});
