/**
 * The audit log's file format and its chain of hashes, and the settings of
 * policy/settings.ts as the server reads them from its environment.
 */

import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cChain, fuji } from "@avakit/core";
import { parseEther, toFunctionSelector } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  AuditLog,
  auditDir,
  auditLog,
  GENESIS,
  hashOf,
  otherFiles,
  spent,
  startOfDay,
  verifyAudit,
} from "./audit.js";
import { askPerson, setAsker } from "./confirm.js";
import { confirmAbove, maxFee, maxSpendDay, maxSpendSession, methodAllowlist } from "./settings.js";

const SIGNER = "0x00000000000000000000000000000000000000a1";

/** A log in this test's folder with three entries, and its text. */
function written(): { log: AuditLog; text: string } {
  const log = new AuditLog(process.env.AVAKIT_AUDIT_DIR as string);
  const base = { chainId: fuji.id, chain: fuji.name, signer: SIGNER, txHash: "0xaa" };
  log.record({ event: "signed", ...base, value: "1", maxFee: "10" });
  log.record({ event: "mined", ...base, fee: "4", status: "success" });
  log.record({
    event: "refused",
    chainId: fuji.id,
    chain: fuji.name,
    rule: "max_fee",
    reason: "a\n  b",
  });
  return { log, text: readFileSync(log.file, "utf8") };
}

describe("the audit file", () => {
  it("is one JSON line per entry, numbered and chained from sixty-four zeros", () => {
    const { log, text } = written();
    const lines = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.seq)).toEqual([1, 2, 3]);
    expect(lines[0].prev).toBe(GENESIS);
    expect(lines[1].prev).toBe(lines[0].hash);
    expect(lines[2].prev).toBe(lines[1].hash);
    for (const line of lines) expect(line.hash).toBe(hashOf(line));
    // Keys in the order written, the hash last; a reason on one line.
    expect(Object.keys(lines[0])[0]).toBe("seq");
    expect(Object.keys(lines[0]).at(-1)).toBe("hash");
    expect(lines[2].reason).toBe("a b");
    expect(log.entries()).toEqual(lines);
    expect(path.basename(log.file)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d+\.jsonl$/,
    );
    // Readable by its owner only.
    if (process.platform !== "win32") expect(statSync(log.file).mode & 0o777).toBe(0o600);
  });

  it("checks out as written, and not once a line is changed, removed, moved or not an entry", () => {
    const { text } = written();
    expect(verifyAudit(text)).toMatchObject({ ok: true, entries: { length: 3 } });
    expect(verifyAudit("")).toEqual({ ok: true, entries: [] });
    const lines = text.trimEnd().split("\n");
    const cases: [string[], number, string][] = [
      [
        [
          lines[0] as string,
          (lines[1] as string).replace('"fee":"4"', '"fee":"1"'),
          lines[2] as string,
        ],
        2,
        "its hash does not match its contents: it was changed",
      ],
      [[lines[0] as string, lines[2] as string], 2, "its seq is 3, not 2"],
      [[lines[1] as string], 1, "its seq is 2, not 1"],
      [["{", lines[1] as string], 1, "it is not JSON"],
      [["[1]"], 1, "it is not an entry"],
      [["null"], 1, "it is not an entry"],
    ];
    for (const [file, line, why] of cases) {
      expect(verifyAudit(file.join("\n")), why).toMatchObject({ ok: false, line, why });
    }
    // A line renumbered to fit after one was removed still does not chain.
    const second = JSON.parse(lines[2] as string);
    second.seq = 2;
    second.hash = hashOf(second);
    expect(verifyAudit([lines[0], JSON.stringify(second)].join("\n"))).toMatchObject({
      ok: false,
      line: 2,
      why: "its prev is not the hash of the line before it: a line was changed, removed or moved",
    });
  });

  it("is in ~/.avakit/audit unless AVAKIT_AUDIT_DIR names another folder", () => {
    expect(auditDir({})).toBe(path.join(os.homedir(), ".avakit", "audit"));
    expect(auditDir({ AVAKIT_AUDIT_DIR: "  " })).toBe(path.join(os.homedir(), ".avakit", "audit"));
    const elsewhere = path.join(os.tmpdir(), "elsewhere");
    expect(auditDir({ AVAKIT_AUDIT_DIR: ` ${elsewhere} ` })).toBe(elsewhere);
    // Not a relative path: it would land in the project the agent works in.
    for (const relative of ["logs", "./audit", "~/audit"]) {
      expect(() => auditDir({ AVAKIT_AUDIT_DIR: relative }), relative).toThrow(
        "AVAKIT_AUDIT_DIR in the server environment is not an absolute path (a ~ is not expanded)",
      );
    }
    // One log per folder: the same one while the folder stays the same.
    expect(auditLog()).toBe(auditLog());
    expect(auditLog({ AVAKIT_AUDIT_DIR: elsewhere }).dir).toBe(elsewhere);
  });

  it("leaves no half line behind when the disk is full, so the next entry is still read", async () => {
    vi.resetModules();
    let full = false;
    vi.doMock("node:fs", async (original) => {
      const fs = await original<typeof import("node:fs")>();
      const appendFileSync: typeof fs.appendFileSync = (file, data, options) => {
        if (!full) return fs.appendFileSync(file, data, options);
        fs.appendFileSync(file, String(data).slice(0, 40), options);
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      };
      return { ...fs, appendFileSync };
    });
    try {
      const { AuditLog } = await import("./audit.js");
      const log = new AuditLog(process.env.AVAKIT_AUDIT_DIR as string);
      const entry = { event: "refused", chainId: 43113, chain: "Avalanche Fuji" } as const;
      for (const isFull of [true, false, true, false]) {
        full = isFull;
        if (isFull) expect(() => log.record(entry)).toThrow("ENOSPC");
        else log.record(entry);
      }
      const checked = verifyAudit(readFileSync(log.file, "utf8"));
      expect(checked).toEqual({ ok: true, entries: log.entries() });
      expect(checked.entries).toHaveLength(2);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("reads other processes' files, skipping its own and what is not a log", () => {
    const { log } = written();
    expect(otherFiles(log.dir, log.file)).toEqual([]);
    expect(otherFiles(log.dir, "none")).toEqual([
      { name: path.basename(log.file), entries: log.entries() },
    ]);
    expect(otherFiles(path.join(log.dir, "missing"), "none")).toEqual([]);
  });
});

describe("what was spent", () => {
  it("is the value plus the fee paid, or the most it could pay, and nothing for a rejection", () => {
    const at = (time: string, fields: Record<string, unknown>) =>
      ({
        seq: 1,
        time,
        prev: GENESIS,
        hash: "",
        chainId: fuji.id,
        chain: fuji.name,
        signer: SIGNER,
        ...fields,
      }) as never;
    const today = "2026-12-19T10:00:00.000Z";
    const entries = [
      at(today, { event: "signed", txHash: "0x1", value: "100", maxFee: "10" }),
      at(today, { event: "mined", txHash: "0x1", fee: "4" }),
      at(today, { event: "signed", txHash: "0x2", value: "0", maxFee: "10" }),
      at(today, { event: "signed", txHash: "0x3", value: "50", maxFee: "10" }),
      at(today, { event: "rejected", txHash: "0x3" }),
      at(today, { event: "signed", txHash: "0x4", value: "7", maxFee: "1", chainId: cChain.id }),
      at(today, { event: "signed", txHash: "0x5", value: "7", maxFee: "1", signer: "0xother" }),
      at("2026-12-18T23:59:59.999Z", { event: "signed", txHash: "0x6", value: "1000" }),
      at(today, { event: "signed", txHash: "0x7" }),
      at(today, { event: "mined", txHash: "0x7" }),
    ];
    expect(spent(entries, fuji.id, SIGNER.toUpperCase().replace("0X", "0x"))).toBe(1114n);
    // A call that reverted sent nothing, and paid its fee.
    const reverted = [
      at(today, { event: "signed", txHash: "0x8", value: "900", maxFee: "10" }),
      at(today, { event: "mined", txHash: "0x8", fee: "3", status: "reverted" }),
    ];
    expect(spent(reverted, fuji.id, SIGNER)).toBe(3n);
    // An amount that is not a number of wei stops the count, saying where.
    expect(() =>
      spent(
        [at(today, { event: "signed", txHash: "0x9", value: "1e3" })],
        fuji.id,
        SIGNER,
        undefined,
        "file x",
      ),
    ).toThrow("The audit log file x has an entry (seq 1) whose amount cannot be read");
    expect(spent(entries, fuji.id, SIGNER, "2026-12-19T00:00:00.000Z")).toBe(114n);
    expect(spent(entries, cChain.id, SIGNER)).toBe(8n);
    expect(startOfDay(Date.parse("2026-12-19T15:30:00Z"))).toBe("2026-12-19T00:00:00.000Z");
  });
});

describe("the limits, as the server reads them", () => {
  const refused = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  };

  it("has a fee limit of 0.1 AVAX and a day's limit of 1 AVAX by default, and no session limit", () => {
    expect(maxFee({})).toBe(parseEther("0.1"));
    expect(maxSpendDay({ AVAKIT_MAX_SPEND_DAY: " " })).toBe(parseEther("1"));
    expect(maxSpendSession({})).toBeUndefined();
    expect(maxFee({ AVAKIT_MAX_FEE: "0.05" })).toBe(parseEther("0.05"));
    expect(maxSpendSession({ AVAKIT_MAX_SPEND_SESSION: "2" })).toBe(parseEther("2"));
    expect(maxSpendDay({ AVAKIT_MAX_SPEND_DAY: "0" })).toBe(0n);
  });

  it("refuses an amount it cannot read, saying what to do and not what it was", () => {
    expect(refused(() => maxFee({ AVAKIT_MAX_FEE: "1e18" }))).toBe(
      "AVAKIT_MAX_FEE in the server environment is not an amount of AVAX such as 0.5, so the " +
        "signing tools sign nothing until the person running the server fixes it, or removes it " +
        "for the default of 0.1 AVAX. Nothing was signed or sent.",
    );
    expect(refused(() => maxSpendSession({ AVAKIT_MAX_SPEND_SESSION: "-1" }))).toBe(
      "AVAKIT_MAX_SPEND_SESSION in the server environment is not an amount of AVAX such as 0.5, so " +
        "the signing tools sign nothing until the person running the server fixes it or removes it. " +
        "Nothing was signed or sent.",
    );
  });

  it("asks a person for every mainnet transaction and no testnet one, until a threshold is set", () => {
    expect(confirmAbove(cChain, {})).toBe(0n);
    expect(confirmAbove(fuji, {})).toBeUndefined();
    expect(confirmAbove(fuji, { AVAKIT_CONFIRM_ABOVE: "0.5" })).toBe(parseEther("0.5"));
    expect(confirmAbove(cChain, { AVAKIT_CONFIRM_ABOVE: "0.5" })).toBe(parseEther("0.5"));
  });

  it("reads the functions as signatures, split at commas outside parentheses", () => {
    for (const value of [undefined, "", " * ", "mint(),*"]) {
      expect(methodAllowlist({ AVAKIT_METHOD_ALLOWLIST: value }), String(value)).toEqual({
        any: true,
      });
    }
    // A short type name is read as Solidity reads it.
    expect(methodAllowlist({ AVAKIT_METHOD_ALLOWLIST: "mint(uint)" })).toEqual({
      any: false,
      selectors: new Map([[toFunctionSelector("mint(uint256)"), "mint(uint256)"]]),
    });
    const list = methodAllowlist({
      AVAKIT_METHOD_ALLOWLIST:
        " mint() , transfer(address, uint256),,swap((uint256,address)[],bytes)",
    });
    expect(list).toEqual({
      any: false,
      selectors: new Map([
        [toFunctionSelector("mint()"), "mint()"],
        [toFunctionSelector("transfer(address,uint256)"), "transfer(address,uint256)"],
        [toFunctionSelector("swap((uint256,address)[],bytes)"), "swap((uint256,address)[],bytes)"],
      ]),
    });
    for (const [value, entry] of [
      ["mint", 1],
      ["mint(),transfer(address uint256)", 2],
      ["transfer(address to,uint256)", 1],
      ["mint(),pay(byte,int[])", 2],
      ["event Mint()", 1],
      ["1mint()", 1],
      ["mint()x", 1],
    ] as const) {
      expect(
        refused(() => methodAllowlist({ AVAKIT_METHOD_ALLOWLIST: value })),
        value,
      ).toContain(`(entry ${entry} is not one)`);
    }
  });
});

describe("asking a person", () => {
  it("asks nobody until the server installs an asker, and turns a failure into a no", async () => {
    setAsker();
    expect(await askPerson("?")).toEqual({ answer: "cannot" });
    setAsker(async () => {
      throw new Error("gone");
    });
    expect(await askPerson("?")).toEqual({ answer: "no", why: "the question could not be asked" });
    setAsker(async () => ({ answer: "yes" }));
    expect(await askPerson("?")).toEqual({ answer: "yes" });
    setAsker();
  });
});
