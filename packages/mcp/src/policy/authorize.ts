/**
 * The decision before a signature: may this transaction be signed?
 *
 * send.ts asks once the transaction is fully known (gas, fee, value, contract,
 * function) and before the faucet or the signer is asked anything, so a refused
 * transaction costs nothing and leaves nothing behind but its audit entry. In
 * this order:
 *
 *   1. the floor of limits.ts: the contract a call goes to, the AVAX it sends;
 *   2. the function, for a contract call: AVAKIT_METHOD_ALLOWLIST;
 *   3. the most it may pay in network fees: AVAKIT_MAX_FEE;
 *   4. what this server process has spent on the chain, with it: AVAKIT_MAX_SPEND_SESSION;
 *   5. what the wallet has spent on the chain today (UTC), with it: AVAKIT_MAX_SPEND_DAY;
 *   6. a person's confirmation above AVAKIT_CONFIRM_ABOVE (every mainnet
 *      transaction while it is not set), refused when the client cannot ask.
 *
 * "Spent" is the AVAX a transaction sends plus its fee: the fee it paid once
 * mined, the most it could pay before that. Every outcome is written to the
 * audit log: a refusal with the rule that made it, a person's yes or no.
 *
 * Two things can change while a person reads the question or the faucet funds
 * the wallet, and both are looked at again just before the transaction goes
 * out: whether the client still waits for the tool call (a client that gave up
 * would never hear the result, and its agent would ask again), and, under a
 * lock every server process on the machine shares, what the wallet has spent
 * today, since another process may have spent from it in the meantime.
 *
 * The checks that need no memory (the floor, the function and the fee) are
 * asked again by the signer at the moment of signing (wallet.ts), so a path
 * that skipped this still gets no signature for them.
 */

import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { AvaChain } from "@avakit/core";
import {
  type Abi,
  type Address,
  decodeFunctionData,
  formatEther,
  getAddress,
  type Hex,
  parseAbiItem,
} from "viem";
import { PolicyRefusal, ToolError } from "../errors.js";
import { assertCallAllowed, assertValueAllowed } from "../limits.js";
import { log } from "../log.js";
import { clock } from "../time.js";
import {
  type AuditEntry,
  type AuditFields,
  auditLog,
  otherFiles,
  spent,
  startOfDay,
} from "./audit.js";
import { askPerson } from "./confirm.js";
import {
  CONFIRM_ABOVE_ENV,
  confirmAbove,
  MAX_FEE_ENV,
  MAX_SPEND_DAY_ENV,
  MAX_SPEND_SESSION_ENV,
  METHOD_ALLOWLIST_ENV,
  maxFee,
  maxSpendDay,
  maxSpendSession,
  methodAllowlist,
} from "./settings.js";

const NOTHING_SENT = "Nothing was signed or sent.";
const ONLY_THE_OPERATOR = "Only the person running the server can change it.";

/** How long the audit folder's lock is waited for before the transaction is refused. */
export const LOCK_WAIT_MS = 10_000;
/** A lock this old was left behind by a process that stopped while holding it. */
export const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 50;
/** The longest the arguments of a call are shown in a person's question. */
const MAX_ARGUMENTS = 600;

/** A transaction as it will be signed, but for its nonce. */
export interface Proposal {
  /** The tool it came in through. */
  tool: string;
  kind: "deployment" | "transaction";
  chain: AvaChain;
  signer: { address: Address; source: "session" | "env" };
  /** Absent for a deployment. */
  to?: Address;
  data: Hex;
  /** The function's signature as the caller's ABI names it, e.g. `mint()`, or `deployment`. */
  method: string;
  value: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
}

/** The tool call a proposal came from, as far as a decision needs it. */
export interface Call {
  /** Aborted when the client stops waiting for the tool call, or the connection ends. */
  signal?: AbortSignal;
  /** The tool call's request id, which a question is sent along with. */
  requestId?: string | number;
}

/**
 * Whether it may be that nobody hears what `call` answers: its client stopped
 * waiting for it, or closed this process's standard input, which is how an MCP
 * client ends a session over stdio (a script that pipes its requests in does the
 * same, and may still read). The SDK's transport does not pass that second one
 * on. A client that gives up without a word cannot be told from one that reads.
 */
export function unheard(call: Call): boolean {
  return call.signal?.aborted === true || process.stdin.readableEnded;
}

/** The 4-byte selector at the start of a call's data, lowercase. */
function selectorOf(data: Hex): Hex {
  return data.slice(0, 10).toLowerCase() as Hex;
}

/** The audit fields that describe a proposal, without the event. */
export function described(proposal: Proposal): Omit<AuditFields, "event"> {
  return {
    tool: proposal.tool,
    chainId: proposal.chain.id,
    chain: proposal.chain.name,
    signer: proposal.signer.address,
    source: proposal.signer.source,
    to: proposal.to ?? null,
    method: proposal.method,
    ...(proposal.to === undefined ? {} : { selector: selectorOf(proposal.data) }),
    value: proposal.value.toString(),
    maxFee: (proposal.gas * proposal.maxFeePerGas).toString(),
  };
}

/**
 * Write an entry, or say on the server's log that it could not be. For what
 * happens after a transaction went out, which a failed write cannot undo; the
 * entry before a signature is written by `recordSigned`, which throws.
 */
export function note(fields: AuditFields): AuditEntry | undefined {
  try {
    return auditLog().record(fields);
  } catch (error) {
    log(
      `could not write to the audit log: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** Record a refusal once, whichever check made it. */
export function recordRefusal(error: PolicyRefusal, fields: Omit<AuditFields, "event">): void {
  if (error.recorded) return;
  note({ ...fields, event: "refused", rule: error.rule, reason: error.message });
  error.recorded = true;
}

function avax(wei: bigint, chain: AvaChain): string {
  return `${formatEther(wei)} ${chain.nativeCurrency.symbol}`;
}

/**
 * Refuse a contract call whose function AVAKIT_METHOD_ALLOWLIST does not list.
 * `method` names it in the message when the caller knows its signature.
 */
export function assertMethodAllowed(
  chain: AvaChain,
  to: Address,
  data: Hex,
  method?: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const allowlist = methodAllowlist(env);
  if (allowlist.any || allowlist.selectors.has(selectorOf(data))) return;
  const listed = [...allowlist.selectors.values()].join(", ");
  throw new PolicyRefusal(
    `Refusing to call ${method ?? `the function with selector ${selectorOf(data)}`} on ` +
      `${getAddress(to)} on ${chain.name}: ${METHOD_ALLOWLIST_ENV} in the server environment lets ` +
      `write_contract call only ${listed}. ${ONLY_THE_OPERATOR} ${NOTHING_SENT}`,
    "method_allowlist",
  );
}

/** Refuse a transaction that may pay more in network fees than one transaction may. */
export function assertFeeAllowed(
  chain: AvaChain,
  gas: bigint,
  maxFeePerGas: bigint,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const limit = maxFee(env);
  const fee = gas * maxFeePerGas;
  if (fee <= limit) return;
  const source = env[MAX_FEE_ENV]?.trim()
    ? `which ${MAX_FEE_ENV} sets in the server environment`
    : `the default while ${MAX_FEE_ENV} is not set in the server environment`;
  throw new PolicyRefusal(
    `Refusing this transaction: at the current gas price it may pay up to ${avax(fee, chain)} in ` +
      `network fees on ${chain.name}, and one transaction may pay at most ${avax(limit, chain)}, ` +
      `${source}. ${ONLY_THE_OPERATOR} ${NOTHING_SENT}`,
    "max_fee",
  );
}

/** What `signer` has spent on `chain` in this process, and today (UTC) on this machine. */
export function spending(chain: AvaChain, signer: string): { session: bigint; today: bigint } {
  const log = auditLog();
  const since = startOfDay();
  const own = log.entries();
  // This process's own entries come from memory, so deleting its file does
  // not give the day back while it runs. Each other file is counted on its
  // own: one file's entries never lower what another file spent.
  let today = spent(own, chain.id, signer, since);
  for (const file of otherFiles(log.dir, log.file)) {
    today += spent(file.entries, chain.id, signer, since, `file ${file.name} in ${log.dir}`);
  }
  return { session: spent(own, chain.id, signer), today };
}

function assertWithinSession(proposal: Proposal, cost: bigint, sofar: bigint): void {
  const session = maxSpendSession();
  if (session === undefined || sofar + cost <= session) return;
  const { chain } = proposal;
  throw new PolicyRefusal(
    `Refusing this ${proposal.kind}: with the ${avax(cost, chain)} it may spend, this server would ` +
      `have spent ${avax(sofar + cost, chain)} on ${chain.name} since it started, and ` +
      `${MAX_SPEND_SESSION_ENV} in the server environment allows ${avax(session, chain)}. ` +
      `${ONLY_THE_OPERATOR} ${NOTHING_SENT}`,
    "max_spend_session",
  );
}

function assertWithinDay(proposal: Proposal, cost: bigint, sofar: bigint): void {
  const day = maxSpendDay();
  if (sofar + cost <= day) return;
  const { chain, signer } = proposal;
  const source = process.env[MAX_SPEND_DAY_ENV]?.trim()
    ? `${MAX_SPEND_DAY_ENV} in the server environment allows`
    : `the default while ${MAX_SPEND_DAY_ENV} is not set in the server environment is`;
  throw new PolicyRefusal(
    `Refusing this ${proposal.kind}: with the ${avax(cost, chain)} it may spend, ` +
      `${signer.address} would have spent ${avax(sofar + cost, chain)} on ${chain.name} ` +
      `today (UTC), and ${source} ${avax(day, chain)} a day. The day starts again at 00:00 UTC. ` +
      `${ONLY_THE_OPERATOR} ${NOTHING_SENT}`,
    "max_spend_day",
  );
}

/**
 * Text that came from the agent or a paid server, made safe to put in front of a
 * person: line breaks (Unicode's own two among them), other control characters
 * and the characters that reverse the direction of text are written out as \u
 * escapes.
 */
export function plain(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this escapes
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** One decoded argument, as a person reads it. */
function shown(value: unknown): string {
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "string")
    return /^0x[0-9a-fA-F]*$/.test(value) ? value : JSON.stringify(value);
  return (
    JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item)) ??
    String(value)
  );
}

/**
 * The function and the arguments of a call, for the question. The function is
 * shown by its selector, which is what the contract runs, and by a signature:
 * the one AVAKIT_METHOD_ALLOWLIST lists for that selector when it is set, since
 * the person running the server wrote it; otherwise the one the agent's ABI
 * gave, said to be the agent's, because a function with another name can have
 * the same selector. The arguments are read with that signature.
 */
function callLines(proposal: Proposal): string[] {
  const selector = selectorOf(proposal.data);
  let signature = proposal.method;
  let whose = "a name the agent gave: another function can have the same selector";
  try {
    const listed = methodAllowlist();
    const named = listed.any ? undefined : listed.selectors.get(selector);
    if (named) {
      signature = named;
      whose = `as ${METHOD_ALLOWLIST_ENV} names it`;
    }
  } catch {
    // Unreadable: the transaction was refused before a person was asked.
  }
  let args: string;
  try {
    const { args: decoded = [] } = decodeFunctionData({
      abi: [parseAbiItem(`function ${signature}`)] as Abi,
      data: proposal.data,
    });
    args = decoded.length === 0 ? "none" : decoded.map(shown).join(", ");
  } catch {
    args = `they cannot be read with that signature (${(proposal.data.length - 2) / 2} bytes of call data)`;
  }
  if (args.length > MAX_ARGUMENTS) args = `${args.slice(0, MAX_ARGUMENTS)}…`;
  return [
    `Function: ${plain(signature)}, selector ${selector} (${whose})`,
    `Arguments: ${plain(args)}`,
  ];
}

/** The question a person sees. Written for them, not for the agent. */
function question(proposal: Proposal, fee: bigint, why: string): string {
  const { chain, signer } = proposal;
  const what =
    proposal.to === undefined
      ? [
          `What: ${proposal.tool}, deploy a new contract (${(proposal.data.length - 2) / 2} bytes of code and constructor arguments)`,
        ]
      : [
          `What: ${proposal.tool}, a call to the contract ${getAddress(proposal.to)}`,
          ...callLines(proposal),
        ];
  const from =
    signer.source === "env"
      ? `${signer.address} (your key, AVAKIT_DEPLOYER_KEY)`
      : `${signer.address} (the temporary Fuji test wallet)`;
  return [
    `An AI agent asked AvaKit to sign a transaction on ${chain.name}. Approve it only if you expect it.`,
    "",
    ...what,
    `From: ${from}`,
    `Sends: ${avax(proposal.value, chain)}`,
    `Network fee: at most ${avax(fee, chain)}`,
    "",
    why,
  ].join("\n");
}

/**
 * Refuse, and record it, once the client has stopped waiting for the tool
 * call: its agent would never hear what became of the transaction, and would
 * likely ask for it again.
 */
export function assertNotCancelled(proposal: Proposal, signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const refusal = new PolicyRefusal(
    `The tool call was cancelled (the client stopped waiting for it) before this ${proposal.kind} ` +
      `was signed. ${NOTHING_SENT}`,
    "cancelled",
  );
  note({ ...described(proposal), event: "cancelled", rule: refusal.rule, reason: refusal.message });
  refusal.recorded = true;
  throw refusal;
}

/**
 * Decide whether `proposal` may be signed. Returns when it may; throws a
 * `PolicyRefusal`, already in the audit log, when it may not.
 */
export async function authorize(proposal: Proposal, call: Call = {}): Promise<void> {
  const { chain } = proposal;
  const fields = described(proposal);
  const fee = proposal.gas * proposal.maxFeePerGas;
  const cost = proposal.value + fee;
  let threshold: bigint | undefined;
  try {
    if (proposal.to !== undefined) {
      assertCallAllowed(chain, proposal.to);
      assertMethodAllowed(chain, proposal.to, proposal.data, proposal.method);
    }
    assertValueAllowed(chain, proposal.value);
    assertFeeAllowed(chain, proposal.gas, proposal.maxFeePerGas);
    const sofar = spending(chain, proposal.signer.address);
    assertWithinSession(proposal, cost, sofar.session);
    assertWithinDay(proposal, cost, sofar.today);
    threshold = confirmAbove(chain);
  } catch (error) {
    if (error instanceof PolicyRefusal) recordRefusal(error, fields);
    throw error;
  }
  if (threshold === undefined || cost <= threshold) return;

  const why = process.env[CONFIRM_ABOVE_ENV]?.trim()
    ? `You are asked because it may spend ${avax(cost, chain)}, more than the ${avax(threshold, chain)} ` +
      `${CONFIRM_ABOVE_ENV} sets.`
    : `You are asked because every mainnet transaction is confirmed by a person while ${CONFIRM_ABOVE_ENV} is not set.`;
  const reply = await askPerson(question(proposal, fee, why), {
    ...(call.signal ? { signal: call.signal } : {}),
    ...(call.requestId === undefined ? {} : { relatedRequestId: call.requestId }),
  });
  // A client that stopped waiting withdrew the question with it: whatever came
  // back is not an answer to a call it still waits for.
  assertNotCancelled(proposal, call.signal);
  if (reply.answer === "yes") {
    note({ ...fields, event: "confirmed", reason: "a person confirmed it" });
    return;
  }
  const refusal =
    reply.answer === "cannot"
      ? new PolicyRefusal(
          `This ${proposal.kind} needs a person's confirmation (it may spend ${avax(cost, chain)} on ` +
            `${chain.name}), and this MCP client cannot ask one, so it was refused. ${NOTHING_SENT} ` +
            "The person running the server can use a client that supports MCP elicitation, or " +
            `change ${CONFIRM_ABOVE_ENV} in the server environment.`,
          "confirmation",
        )
      : new PolicyRefusal(
          `A person was asked to confirm this ${proposal.kind} and did not (${reply.why}). ` +
            `${NOTHING_SENT} Do not ask again unless they tell you to.`,
          "confirmation",
        );
  note({ ...fields, event: "declined", rule: refusal.rule, reason: refusal.message });
  refusal.recorded = true;
  throw refusal;
}

/**
 * Run `write` holding the audit folder's lock: a file every AvaKit server on
 * this machine creates, and only one can, before it writes a "signed" or an
 * "authorized" entry.
 * A lock older than LOCK_STALE_MS was left by a process that stopped, and is
 * taken over. One held longer than LOCK_WAIT_MS by a live process refuses.
 */
export async function underLock<T>(
  dir: string,
  write: () => T,
  what: "transaction" | "payment" = "transaction",
): Promise<T> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, ".lock");
  const started = clock.now();
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let age: number;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      continue; // Released between the two calls.
    }
    if (age > LOCK_STALE_MS) {
      rmSync(lock, { force: true });
      continue;
    }
    if (clock.now() - started >= LOCK_WAIT_MS) {
      throw new ToolError(
        `Another AvaKit server on this machine has held the audit log's lock (${lock}) for more ` +
          `than ${LOCK_WAIT_MS / 1000} seconds, so this ${what} was not ${what === "payment" ? "made" : "sent"}. ` +
          `If no other server is running, delete that file. Nothing was ${what === "payment" ? "paid" : "sent"}.`,
      );
    }
    await clock.sleep(LOCK_POLL_MS);
  }
  try {
    return write();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Write the "signed" entry of a transaction that is signed and not yet sent,
 * after the day's limit has been checked once more under the audit folder's
 * lock. Throws a `PolicyRefusal` (recorded) when the day no longer has room,
 * and any error the file system gives when the entry cannot be written; the
 * transaction must not be sent in either case.
 */
export async function recordSigned(
  proposal: Proposal,
  hash: Hex,
  nonce: number,
): Promise<AuditEntry> {
  const log = auditLog();
  const fields = described(proposal);
  return underLock(log.dir, () => {
    try {
      const cost = proposal.value + proposal.gas * proposal.maxFeePerGas;
      assertWithinDay(proposal, cost, spending(proposal.chain, proposal.signer.address).today);
    } catch (error) {
      if (error instanceof PolicyRefusal) recordRefusal(error, fields);
      throw error;
    }
    return log.record({ ...fields, event: "signed", txHash: hash, nonce });
  });
}
