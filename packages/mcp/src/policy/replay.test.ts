/**
 * `avakit-mcp audit <file>` (replay.ts): an audit log made by the real tools on
 * the fake network, read back against that network. A log that was changed and
 * re-hashed, so that its chain of hashes holds, still has to be caught: that is
 * what reading the chain is for.
 */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fuji } from "@avakit/core";
import { type Address, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../testing/connect.js";
import type { FakeNetwork } from "../testing/network.js";
import type { AuditEntry } from "./audit.js";

const CONTRACT = "0x00000000000000000000000000000000000000c1";
const MINT = ["function mint() returns (uint256)"];

let mcp: Connection;
let net: FakeNetwork;
let deployer: Address;

beforeEach(async () => {
  vi.resetModules();
  net = (await import("../testing/network.js")).fakeNetwork();
  (await import("../testing/network.js")).fakeClock();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  for (const variable of ["AVAKIT_ALLOW_MAINNET", "AVAKIT_MAX_VALUE", "AVAKIT_CONFIRM_ABOVE"]) {
    vi.stubEnv(variable, "");
  }
  const key = generatePrivateKey();
  deployer = privateKeyToAccount(key).address;
  vi.stubEnv("AVAKIT_DEPLOYER_KEY", key);
  vi.stubEnv("AVAKIT_WRITE_ALLOWLIST", CONTRACT);
  net.fuji.setBalance(deployer, 10n ** 18n);
  net.fuji.setCode(CONTRACT);
  mcp = await (await import("../testing/connect.js")).connect();
});

afterEach(async () => {
  await mcp.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A deployment, a mint, a mint the node rejects and a refusal, as the server logs them. */
async function session(): Promise<{ file: string; text: string }> {
  expect((await mcp.call("deploy_contract", { abi: [], bytecode: "0x6080" })).isError).toBe(false);
  const mint = () =>
    mcp.call("write_contract", { address: CONTRACT, abi: MINT, functionName: "mint" });
  expect((await mint()).isError).toBe(false);
  net.fuji.override("eth_sendRawTransaction", () => {
    throw { code: -32000, message: "transaction underpriced" };
  });
  expect((await mint()).isError).toBe(true);
  expect(
    (await mcp.call("deploy_contract", { abi: [], bytecode: "0x6080", chain: "c-chain" })).isError,
  ).toBe(true);
  const { auditLog } = await import("./audit.js");
  const file = auditLog().file;
  return { file, text: readFileSync(file, "utf8") };
}

/** The file with `change` made to its entries and every hash computed again, as a forger would. */
async function forged(text: string, change: (entries: AuditEntry[]) => void): Promise<string> {
  const { GENESIS, hashOf, verifyAudit } = await import("./audit.js");
  const entries = verifyAudit(text).entries.map((entry) => ({ ...entry }));
  change(entries);
  let prev = GENESIS;
  const lines = entries.map((entry) => {
    const { hash: _hash, ...rest } = { ...entry, prev };
    const hash = hashOf(rest);
    prev = hash;
    return JSON.stringify({ ...rest, hash });
  });
  return `${lines.join("\n")}\n`;
}

const replay = async (text: string) => (await import("./replay.js")).replayAudit(text);

describe("avakit-mcp audit", () => {
  it("finds that a session's log matches the chain", async () => {
    const { text } = await session();
    const { ok, report } = await replay(text);
    expect(report).toEqual([
      "The chain of hashes holds for all 7 entries.",
      "5 entries compared with the chain, 2 with nothing on a chain to compare (refusals, a person's answers, rejections, unconfirmed transactions and unsettled payments).",
      "This compares what the file says. A transaction or a payment left out of it does not show here.",
      "Everything matches.",
    ]);
    expect(ok).toBe(true);
  });

  it("catches a log that was changed and hashed again", async () => {
    const { text } = await session();
    const sent = net.fuji.sent;
    const changed = await forged(text, (entries) => {
      const [deploy, deployMined, mint] = entries as [AuditEntry, AuditEntry, AuditEntry];
      deploy.signer = "0x00000000000000000000000000000000000000ee";
      deploy.nonce = 7;
      deployMined.fee = "1";
      deployMined.status = "reverted";
      mint.to = null;
      mint.value = "5";
      mint.selector = "0xdeadbeef";
    });
    const { ok, report } = await replay(changed);
    expect(ok).toBe(false);
    expect(report[0]).toBe("The chain of hashes holds for all 7 entries.");
    expect(report).toContain(
      `Line 1 (signed ${sent[0]?.hash}): on Avalanche Fuji it is from ${deployer}, not 0x00000000000000000000000000000000000000ee, nonce 0, not 7.`,
    );
    expect(report).toContain(
      `Line 2 (mined ${sent[0]?.hash}): on Avalanche Fuji it is status success, not reverted, fee 180000000000000 wei, not 1.`,
    );
    expect(report).toContain(
      `Line 3 (signed ${sent[1]?.hash}): on Avalanche Fuji it is to ${getAddress(CONTRACT)}, not nothing (a deployment), value 0 wei, not 5, a call to 0x1249c58b, not 0xdeadbeef.`,
    );
    expect(report.at(-1)).toBe("Not everything matches: see above.");
  });

  it("catches transactions the chain does not have, and one the log says was rejected that it has", async () => {
    const { text } = await session();
    const changed = await forged(text, (entries) => {
      const fake = `0x${"ab".repeat(32)}`;
      (entries[2] as AuditEntry).txHash = fake;
      (entries[3] as AuditEntry).txHash = fake;
      // The rejected one now names the deployment, which is on the chain.
      (entries[5] as AuditEntry).txHash = entries[0]?.txHash;
      (entries[6] as AuditEntry).chainId = 1;
      (entries[6] as AuditEntry).txHash = fake;
      (entries[6] as AuditEntry).event = "signed";
    });
    const { report } = await replay(changed);
    expect(report).toContain(
      `Line 3 (signed 0x${"ab".repeat(32)}): Avalanche Fuji has no such transaction.`,
    );
    expect(report).toContain(
      `Line 4 (mined 0x${"ab".repeat(32)}): Avalanche Fuji has no receipt for it.`,
    );
    expect(report).toContain(
      `Line 1 (signed ${net.fuji.sent[0]?.hash}): the log says the node rejected it, and Avalanche Fuji has it.`,
    );
    expect(report).toContain(
      `Line 7 (signed 0x${"ab".repeat(32)}): chain 1 is not one this server signs for, so it cannot be checked.`,
    );
  });

  it("says where the chain of hashes breaks, and checks the entries before it", async () => {
    const { text } = await session();
    const lines = text.split("\n");
    lines[2] = (lines[2] as string).replace('"value":"0"', '"value":"9"');
    const { ok, report } = await replay(lines.join("\n"));
    expect(ok).toBe(false);
    expect(report[0]).toBe(
      "Line 3 breaks the chain of hashes: its hash does not match its contents: it was changed. The 2 entries before it are checked below; the rest are not.",
    );
    expect(report[1]).toMatch(/^2 entries compared with the chain/);
  });

  it("says when a chain cannot be asked", async () => {
    const { text } = await session();
    const { replayAudit } = await import("./replay.js");
    const down = async () => {
      throw new Error("the RPC could not be reached");
    };
    const { ok, report } = await replayAudit(text, () => ({
      transaction: down,
      receipt: down,
      authorizationUsed: down,
      findAuthorizationUse: down,
    }));
    expect(ok).toBe(false);
    expect(report[1]).toMatch(
      /^Line 1 \(signed 0x[0-9a-f]{64}\): Avalanche Fuji could not be asked \(/,
    );
  });

  it("runs from the command line: 0 when it matches, 1 when not, 2 without a file", async () => {
    const { auditCommand, AUDIT_USAGE } = await import("./replay.js");
    const { file, text } = await session();
    expect(await auditCommand([file])).toMatchObject({ code: 0 });
    const changed = path.join(path.dirname(file), "changed.jsonl");
    writeFileSync(changed, text.replace('"value":"0"', '"value":"9"'));
    expect((await auditCommand([changed])).code).toBe(1);
    expect(await auditCommand([])).toEqual({ code: 2, text: AUDIT_USAGE });
    expect(await auditCommand(["--help"])).toEqual({ code: 2, text: AUDIT_USAGE });
    expect(await auditCommand([file, "extra"])).toEqual({ code: 2, text: AUDIT_USAGE });
    const missing = await auditCommand([path.join(path.dirname(file), "none.jsonl")]);
    expect(missing.code).toBe(2);
    expect(missing.text).toMatch(/^Could not read .*none\.jsonl: /);
    expect(fuji.id).toBe(43113);
  });
});
