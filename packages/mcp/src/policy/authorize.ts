/**
 * The decision before a signature: may this transaction be signed?
 *
 * send.ts asks once the transaction is fully known (gas, fee, value, contract,
 * function) and before the faucet or the signer is asked anything, so a refused
 * transaction costs nothing and leaves nothing behind but its audit entry. In
 * this order:
 *
 *   1. the function, for a contract call: AVAKIT_METHOD_ALLOWLIST;
 *   2. the most it may pay in network fees: AVAKIT_MAX_FEE;
 *   3. what this server process has spent on the chain, with it: AVAKIT_MAX_SPEND_SESSION;
 *   4. what the wallet has spent on the chain today (UTC), with it: AVAKIT_MAX_SPEND_DAY;
 *   5. a person's confirmation above AVAKIT_CONFIRM_ABOVE (every mainnet
 *      transaction while it is not set), refused when the client cannot ask.
 *
 * "Spent" is the AVAX a transaction sends plus its fee: the fee it paid once
 * mined, the most it could pay before that. Every outcome is written to the
 * audit log: a refusal with the rule that made it, a person's yes or no.
 *
 * The contracts a call may go to and the AVAX one call may send are the older
 * floor in limits.ts, checked before this. The checks that need no memory (the
 * function and the fee) are asked again by the signer at the moment of signing
 * (wallet.ts), so a path that skipped this still gets no signature for them.
 */

import type { AvaChain } from "@avakit/core";
import { type Address, formatEther, getAddress, type Hex } from "viem";
import { PolicyRefusal } from "../errors.js";
import { assertCallAllowed, assertValueAllowed } from "../limits.js";
import { log } from "../log.js";
import {
  type AuditEntry,
  type AuditFields,
  auditLog,
  otherEntries,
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
  /** The function's signature, e.g. `mint()`, or `deployment`. */
  method: string;
  value: bigint;
  gas: bigint;
  maxFeePerGas: bigint;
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
    value: proposal.value.toString(),
    maxFee: (proposal.gas * proposal.maxFeePerGas).toString(),
  };
}

/**
 * Write an entry, or say on the server's log that it could not be. For what
 * happens after a transaction went out, which a failed write cannot undo; the
 * entry before a signature is written with `auditLog().record`, which throws.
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

/** The 4-byte selector at the start of a call's data, lowercase. */
function selectorOf(data: Hex): Hex {
  return data.slice(0, 10).toLowerCase() as Hex;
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
  return {
    session: spent(own, chain.id, signer),
    // This process's own entries come from memory, so deleting its file does
    // not give the day back while it runs.
    today:
      spent(own, chain.id, signer, since) +
      spent(otherEntries(log.dir, log.file), chain.id, signer, since),
  };
}

function assertWithinBudget(proposal: Proposal, cost: bigint): void {
  const { chain, signer } = proposal;
  const sofar = spending(chain, signer.address);
  const session = maxSpendSession();
  if (session !== undefined && sofar.session + cost > session) {
    throw new PolicyRefusal(
      `Refusing this ${proposal.kind}: with the ${avax(cost, chain)} it may spend, this server would ` +
        `have spent ${avax(sofar.session + cost, chain)} on ${chain.name} since it started, and ` +
        `${MAX_SPEND_SESSION_ENV} in the server environment allows ${avax(session, chain)}. ` +
        `${ONLY_THE_OPERATOR} ${NOTHING_SENT}`,
      "max_spend_session",
    );
  }
  const day = maxSpendDay();
  if (sofar.today + cost > day) {
    const source = process.env[MAX_SPEND_DAY_ENV]?.trim()
      ? `${MAX_SPEND_DAY_ENV} in the server environment allows`
      : `the default while ${MAX_SPEND_DAY_ENV} is not set in the server environment is`;
    throw new PolicyRefusal(
      `Refusing this ${proposal.kind}: with the ${avax(cost, chain)} it may spend, ` +
        `${signer.address} would have spent ${avax(sofar.today + cost, chain)} on ${chain.name} ` +
        `today (UTC), and ${source} ${avax(day, chain)} a day. The day starts again at 00:00 UTC. ` +
        `${ONLY_THE_OPERATOR} ${NOTHING_SENT}`,
      "max_spend_day",
    );
  }
}

/** The question a person sees. Written for them, not for the agent. */
function question(proposal: Proposal, fee: bigint, why: string): string {
  const { chain, signer } = proposal;
  const what =
    proposal.kind === "deployment"
      ? "deploy a new contract"
      : `call ${proposal.method} on ${proposal.to}`;
  const from =
    signer.source === "env"
      ? `${signer.address} (your key, AVAKIT_DEPLOYER_KEY)`
      : `${signer.address} (the temporary Fuji test wallet)`;
  return [
    `An AI agent asked AvaKit to sign a transaction on ${chain.name}. Approve it only if you expect it.`,
    "",
    `What: ${proposal.tool}, ${what}`,
    `From: ${from}`,
    `Sends: ${avax(proposal.value, chain)}`,
    `Network fee: at most ${avax(fee, chain)}`,
    "",
    why,
  ].join("\n");
}

/**
 * Decide whether `proposal` may be signed. Returns when it may; throws a
 * `PolicyRefusal`, already in the audit log, when it may not.
 */
export async function authorize(proposal: Proposal): Promise<void> {
  const { chain } = proposal;
  const fields = described(proposal);
  const fee = proposal.gas * proposal.maxFeePerGas;
  const cost = proposal.value + fee;
  let threshold: bigint | undefined;
  try {
    // The floor first (limits.ts), for a path that did not check it already.
    if (proposal.to !== undefined) {
      assertCallAllowed(chain, proposal.to);
      assertMethodAllowed(chain, proposal.to, proposal.data, proposal.method);
    }
    assertValueAllowed(chain, proposal.value);
    assertFeeAllowed(chain, proposal.gas, proposal.maxFeePerGas);
    assertWithinBudget(proposal, cost);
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
  const reply = await askPerson(question(proposal, fee, why));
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
