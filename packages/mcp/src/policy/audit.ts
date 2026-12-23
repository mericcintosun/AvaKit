/**
 * The audit log: every transaction the signing tools decided about, in the
 * order they decided, in a file a person can read and a program can check.
 *
 * One file per server process, `<start time>-<pid>.jsonl` in AVAKIT_AUDIT_DIR
 * (`~/.avakit/audit` while it is not set; it has to be an absolute path, not
 * one inside the project an agent works in), one JSON object per line. A file
 * per process because two servers can run at once (two clients, two windows)
 * and a chain of hashes cannot be shared between two writers without a lock.
 *
 * Each entry carries the hash of the one before it (`prev`, sixty-four zeros
 * for the first) and its own `hash`: SHA-256 of the entry's JSON without the
 * `hash` field. An entry changed, removed or put in another place breaks every
 * hash after it, which `verifyAudit` finds. That proves the file is the order
 * of events this process wrote; it does not stop someone who can write the
 * file from writing a whole new one. What each entry claims about the chain
 * is checked against the chain itself by `avakit-mcp audit` (replay.ts).
 *
 * What goes in: what was decided and why, the chain, the signing address, the
 * contract and function, the AVAX the transaction sends and the most it may pay
 * in fees, and the transaction's hash and outcome. For an x402 payment: the
 * address of what was paid for without its query, who was paid, the token and
 * the amount, the authorization's nonce and expiry, and the transaction that
 * settled it. Never a key, never an argument's value beyond the function's
 * signature, never what a paid server answered.
 *
 * A transaction is not sent unless its entry was written first (send.ts): a
 * log that cannot be written refuses the transaction rather than leave a gap.
 *
 * The day's limit is counted over every file in the folder (authorize.ts), so
 * it holds across restarts only while the agent cannot write the folder:
 * deleting a file gives its spending back. A file that no longer checks out
 * still counts every transaction and payment it says was signed, at the most it
 * says it could cost, so breaking a file does not take it out of the count.
 * Lowering an amount in it does lower the count, as deleting the file would.
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PolicyRefusal } from "../errors.js";
import { clock } from "../time.js";

/** Where the audit files go instead of ~/.avakit/audit. */
export const AUDIT_DIR_ENV = "AVAKIT_AUDIT_DIR";
/** The `prev` of a file's first entry. */
export const GENESIS = "0".repeat(64);
/** Longest reason kept in an entry. */
const MAX_REASON = 400;

/**
 * What happened, one word:
 *   • refused: a limit said no, before anything was signed (`rule` says which);
 *   • declined: a person was asked and said no, or could not be asked;
 *   • confirmed: a person was asked and said yes;
 *   • signed: signed and about to be broadcast (its hash is known already);
 *   • mined: in a block, with `status` and the fee it paid;
 *   • rejected: the node refused it, so it was not sent;
 *   • unconfirmed: sent, or possibly sent, with no receipt yet;
 *   • cancelled: the client stopped waiting for the tool call before it was signed;
 *
 * and for an x402 payment, which is a signed authorization rather than a
 * transaction (the server that is paid sends the transaction):
 *
 *   • authorized: the authorization is signed and about to be sent to the server;
 *   • settled: the transaction that moved the money is on chain, and was checked
 *     (`rule` is `not_told` when the client had stopped waiting for the call, or had
 *     closed the server's standard input, by then: it may not have heard);
 *   • unsettled: no such transaction could be found or checked (`reason` says
 *     why). The authorization can still be used until `validBefore`, unless
 *     `rule` is `not_sent`: then its signature never left this process.
 */
export type AuditEvent =
  | "refused"
  | "declined"
  | "confirmed"
  | "signed"
  | "mined"
  | "rejected"
  | "unconfirmed"
  | "cancelled"
  | "authorized"
  | "settled"
  | "unsettled";

export interface AuditFields {
  event: AuditEvent;
  /** The tool the call came in through. */
  tool?: string;
  chainId: number;
  chain: string;
  /** The address that signs, or would have signed. */
  signer?: string;
  source?: "session" | "env";
  /** The contract called. Null for a deployment. */
  to?: string | null;
  /** The function's signature, e.g. `mint()`, or `deployment`, as the caller's ABI names it. */
  method?: string;
  /** The 4-byte selector the call's data starts with: what the contract runs, whatever its name. */
  selector?: string;
  /** Wei sent with the transaction. */
  value?: string;
  /** The most wei the transaction may pay in fees: gas × max fee per gas. */
  maxFee?: string;
  /** The wei it did pay, once mined. */
  fee?: string;
  txHash?: string;
  nonce?: number;
  status?: "success" | "reverted";
  block?: string;
  /** The limit that refused it. On a payment's outcome: `not_told` or `not_sent`. */
  rule?: string;
  /** What the caller was told, in one line. */
  reason?: string;
  // ── An x402 payment ────────────────────────────────────────────────────────
  /** The resource paid for: scheme, host and path, never the query. */
  url?: string;
  /** Who is paid. */
  payTo?: string;
  /** The token contract, USDC on the chain. */
  asset?: string;
  /** In the token's smallest unit (USDC has 6 decimals). */
  amount?: string;
  /** The authorization's nonce: what the token contract marks as used once it is settled. */
  authNonce?: string;
  /** Unix seconds: the authorization cannot be used from then on. */
  validBefore?: string;
  /** The transaction that settled the payment, as the server named it. */
  settlement?: string;
}

export interface AuditEntry extends AuditFields {
  /** Position in the file, from 1. */
  seq: number;
  /** ISO 8601, UTC. */
  time: string;
  prev: string;
  hash: string;
}

/**
 * The directory AVAKIT_AUDIT_DIR names, or ~/.avakit/audit. A relative path is
 * refused rather than resolved: it would land in the working directory, which
 * is the project the agent writes in.
 */
export function auditDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[AUDIT_DIR_ENV]?.trim();
  if (!configured) return path.join(os.homedir(), ".avakit", "audit");
  if (!path.isAbsolute(configured)) {
    throw new PolicyRefusal(
      `${AUDIT_DIR_ENV} in the server environment is not an absolute path (a ~ is not expanded), ` +
        "so the signing tools sign nothing until the person running the server fixes it. Use a " +
        "folder outside the project, such as /Users/you/avakit-audit. Nothing was signed or sent.",
      "misconfigured",
    );
  }
  return path.resolve(configured);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The hash an entry should have: of its JSON, `hash` left out, keys in the order written. */
export function hashOf(entry: Omit<AuditEntry, "hash"> & { hash?: string }): string {
  const { hash: _hash, ...rest } = entry;
  return sha256(JSON.stringify(rest));
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_REASON ? `${flat.slice(0, MAX_REASON)}…` : flat;
}

/** This process's log. Started on the first entry, in the directory the environment named then. */
export class AuditLog {
  readonly dir: string;
  readonly file: string;
  private readonly written: AuditEntry[] = [];

  constructor(dir: string, startedAt: number = clock.now()) {
    this.dir = dir;
    const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
    this.file = path.join(dir, `${stamp}-${process.pid}.jsonl`);
  }

  /** Every entry this process wrote, oldest first. */
  entries(): readonly AuditEntry[] {
    return this.written;
  }

  /**
   * Append an entry and return it. Throws when the file cannot be written; the
   * entry then counts as not written, and the next one chains to the last that was.
   */
  record(fields: AuditFields): AuditEntry {
    const last = this.written.at(-1);
    const unhashed = {
      seq: (last?.seq ?? 0) + 1,
      time: new Date(clock.now()).toISOString(),
      ...fields,
      ...(fields.reason === undefined ? {} : { reason: oneLine(fields.reason) }),
      prev: last?.hash ?? GENESIS,
    };
    const entry: AuditEntry = { ...unhashed, hash: hashOf(unhashed) };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const size = statSync(this.file, { throwIfNoEntry: false })?.size ?? 0;
    try {
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch (error) {
      // A full disk can leave half a line, which the next entry would be glued to.
      try {
        truncateSync(this.file, size);
      } catch {
        // Nothing was written.
      }
      throw error;
    }
    this.written.push(entry);
    return entry;
  }
}

let current: AuditLog | undefined;

/**
 * This process's log. A new one starts when AVAKIT_AUDIT_DIR names another
 * directory than the current log's, which only a test does: the server's
 * environment does not change while it runs.
 */
export function auditLog(env: NodeJS.ProcessEnv = process.env): AuditLog {
  const dir = auditDir(env);
  if (current?.dir !== dir) current = new AuditLog(dir);
  return current;
}

export type Verified =
  | { ok: true; entries: AuditEntry[] }
  | { ok: false; line: number; why: string; entries: AuditEntry[] };

/**
 * Check a file's lines: each one an entry, numbered from 1, chained to the one
 * before, and hashed as written. `entries` holds the ones read before the
 * first problem.
 */
export function verifyAudit(text: string): Verified {
  const entries: AuditEntry[] = [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let prev = GENESIS;
  for (const [index, line] of lines.entries()) {
    const at = index + 1;
    let entry: AuditEntry;
    try {
      entry = JSON.parse(line) as AuditEntry;
    } catch {
      return { ok: false, line: at, why: "it is not JSON", entries };
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, line: at, why: "it is not an entry", entries };
    }
    if (entry.seq !== at) {
      return { ok: false, line: at, why: `its seq is ${String(entry.seq)}, not ${at}`, entries };
    }
    if (entry.prev !== prev) {
      return {
        ok: false,
        line: at,
        why: "its prev is not the hash of the line before it: a line was changed, removed or moved",
        entries,
      };
    }
    if (entry.hash !== hashOf(entry)) {
      return {
        ok: false,
        line: at,
        why: "its hash does not match its contents: it was changed",
        entries,
      };
    }
    entries.push(entry);
    prev = entry.hash;
  }
  return { ok: true, entries };
}

/** One audit file of another process, as far as it can be counted. */
export interface OtherFile {
  name: string;
  /**
   * The file's entries when it checks out. When it does not, only the lines
   * that say a transaction or a payment was signed, since such a file is not
   * trusted to say that one was rejected or cost less, and the ones that say
   * what became of a payment, which lower no count.
   */
  entries: AuditEntry[];
}

/** The rule of the refusal that says an earlier payment for the same thing settled after all. */
export const SETTLED_SINCE = "settled_since";

/** What is read as text of the entries of another process: a file this server wrote has nothing else there. */
const TEXT_FIELDS = [
  "time",
  "signer",
  "txHash",
  "url",
  "payTo",
  "asset",
  "authNonce",
  "validBefore",
] as const;

/** Refuse entries of `file` with a field that is not the text this server writes there. */
function assertReadable(entries: readonly AuditEntry[], file: string): void {
  for (const entry of entries) {
    const odd = TEXT_FIELDS.find(
      (field) => entry[field] !== undefined && typeof entry[field] !== "string",
    );
    if (odd === undefined) continue;
    throw new PolicyRefusal(
      `The audit log file ${file} has an entry (seq ${String(entry.seq)}) whose ${odd} cannot be ` +
        "read, so the signing tools cannot tell what was spent today and sign nothing until the " +
        "person running the server moves that file away. Nothing was signed or sent.",
      "audit_unreadable",
    );
  }
}

/** What `read` reads of the audit log, or undefined when it is not there. */
function readIfThere<T>(what: string, read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new PolicyRefusal(
      `The audit log ${what} cannot be read (${code ?? "unknown error"}), so the signing tools ` +
        "cannot tell what was spent today and sign nothing until the person running the server makes " +
        "it readable or moves it away. Nothing was signed or sent.",
      "audit_unreadable",
    );
  }
}

/**
 * The other audit files in `dir` (not `except`). They are other processes'
 * records of what the day's limits count, so one that is there and cannot be
 * read is refused, not skipped.
 */
export function otherFiles(dir: string, except: string): OtherFile[] {
  const names = readIfThere(`folder ${dir}`, () => readdirSync(dir)) ?? [];
  const files: OtherFile[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (!name.endsWith(".jsonl") || file === except) continue;
    const text = readIfThere(`file ${file}`, () => readFileSync(file, "utf8"));
    if (text === undefined) continue; // Deleted since the folder was listed.
    const checked = verifyAudit(text);
    const entries = checked.ok ? checked.entries : [];
    for (const line of checked.ok ? [] : text.split("\n")) {
      try {
        const entry = JSON.parse(line) as AuditEntry;
        if (
          (entry?.event === "signed" ||
            entry?.event === "authorized" ||
            entry?.event === "settled" ||
            entry?.rule === SETTLED_SINCE) &&
          typeof entry.time === "string"
        ) {
          entries.push(entry);
        }
      } catch {
        // Not an entry.
      }
    }
    assertReadable(entries, file);
    files.push({ name, entries });
  }
  return files;
}

/** A wei amount from an entry, or a refusal that says which entry could not be read. */
function wei(amount: unknown, entry: AuditEntry, where: string): bigint {
  if (amount === undefined) return 0n;
  if (typeof amount === "string" && /^\d{1,78}$/.test(amount)) return BigInt(amount);
  throw new PolicyRefusal(
    `The audit log ${where} has an entry (seq ${String(entry.seq)}) whose amount cannot be read, so ` +
      "the signing tools cannot tell what was spent today and sign nothing until the person running " +
      "the server moves that file away. Nothing was signed or sent.",
    "audit_unreadable",
  );
}

/**
 * What a set of entries, from one file, spent on one chain from one address,
 * in wei: for each signed transaction, the AVAX it sent plus the fee it paid
 * once mined, or the most it could pay while no receipt says otherwise. One the
 * node rejected spent nothing, and one that reverted sent nothing and paid its
 * fee. `where` names the file in a refusal.
 */
export function spent(
  entries: readonly AuditEntry[],
  chainId: number,
  signer: string,
  since?: string,
  where = "of this server",
): bigint {
  const who = signer.toLowerCase();
  const mine = entries.filter(
    (entry) =>
      entry.chainId === chainId &&
      entry.signer?.toLowerCase() === who &&
      entry.txHash !== undefined &&
      (since === undefined || entry.time >= since),
  );
  const outcome = new Map<string, AuditEntry>();
  for (const entry of mine) {
    if (entry.event === "mined" || entry.event === "rejected")
      outcome.set(entry.txHash as string, entry);
  }
  let total = 0n;
  for (const entry of mine) {
    if (entry.event !== "signed") continue;
    const after = outcome.get(entry.txHash as string);
    if (after?.event === "rejected") continue;
    const mined = after?.event === "mined" && after.fee !== undefined ? after : undefined;
    const fee = mined ? wei(mined.fee, mined, where) : wei(entry.maxFee, entry, where);
    const sent = mined?.status === "reverted" ? 0n : wei(entry.value, entry, where);
    total += sent + fee;
  }
  return total;
}

/**
 * What a set of entries, from one file, paid in one token on one chain from one
 * address, in the token's smallest unit: every payment authorization it signed,
 * whether or not a settlement was seen. A signed authorization can be settled
 * by anyone holding it until it expires, and a server that answered badly can
 * still settle it, so it counts from the moment it is signed.
 */
export function paid(
  entries: readonly AuditEntry[],
  chainId: number,
  signer: string,
  asset: string,
  since?: string,
  where = "of this server",
): bigint {
  const who = signer.toLowerCase();
  const token = asset.toLowerCase();
  let total = 0n;
  for (const entry of entries) {
    if (
      entry.event !== "authorized" ||
      entry.chainId !== chainId ||
      entry.signer?.toLowerCase() !== who ||
      entry.asset?.toLowerCase() !== token ||
      (since !== undefined && entry.time < since)
    ) {
      continue;
    }
    total += wei(entry.amount, entry, where);
  }
  return total;
}

/** Midnight UTC of the day `now` falls in, as the ISO string entries compare against. */
export function startOfDay(now: number = clock.now()): string {
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  return day.toISOString();
}
