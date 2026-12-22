/**
 * The decision before an x402 payment is signed: may this server pay this?
 *
 * An x402 payment is not a transaction this server sends. It is a signature,
 * an EIP-3009 authorization that lets whoever holds it move a fixed amount of
 * USDC from the wallet to one address, once, until it expires. The server that
 * was paid sends the transaction that uses it. So the decision is taken on the
 * signature: once it has left this process it is as good as spent.
 *
 * In this order (x402/pay.ts runs them):
 *
 *   1. where: the host (and port, when the entry names one) is one
 *      AVAKIT_PAYMENT_HOSTS allows (port 3000 of this machine while it is not
 *      set), reached over https unless it is this machine. Asked before any
 *      request goes out, by x402_quote too;
 *   2. what: an offer in USDC on the chain the call names, signed as EIP-3009,
 *      usable for at most an hour (pay.ts picks it);
 *   3. how much: the most the agent said it would pay, then
 *      AVAKIT_MAX_USDC_PAYMENT, AVAKIT_MAX_USDC_SESSION and AVAKIT_MAX_USDC_DAY;
 *   4. a person's confirmation above AVAKIT_CONFIRM_USDC_ABOVE (every mainnet
 *      payment while it is not set), refused when the client cannot ask.
 *
 * "Paid" is every authorization signed, settled or not: one a server did not
 * settle at once can still be settled until it expires. Every outcome is
 * written to the audit log, as for transactions. Just before the signature
 * leaves, under the lock every server on the machine shares, the session's and
 * the day's limits are asked again and the "authorized" entry is written; a
 * payment whose entry cannot be written is not made.
 */

import type { AvaChain } from "@avakit/core";
import type { Address, Hex } from "viem";
import { PolicyRefusal } from "../errors.js";
import { clock } from "../time.js";
import { type Usdc, usdc } from "../x402/usdc.js";
import {
  type AuditEntry,
  type AuditFields,
  auditLog,
  otherFiles,
  paid,
  startOfDay,
} from "./audit.js";
import { type Call, note, plain, recordRefusal, underLock } from "./authorize.js";
import { askPerson } from "./confirm.js";
import {
  CONFIRM_USDC_ABOVE_ENV,
  confirmUsdcAbove,
  hostAllowed,
  hostEntryText,
  LOCAL_HOSTS,
  MAX_USDC_DAY_ENV,
  MAX_USDC_PAYMENT_ENV,
  MAX_USDC_SESSION_ENV,
  maxUsdcDay,
  maxUsdcPayment,
  maxUsdcSession,
  PAYMENT_HOSTS_ENV,
  paymentHosts,
} from "./settings.js";

const NOTHING_PAID = "Nothing was signed or paid.";
const ONLY_THE_OPERATOR = "Only the person running the server can change it.";
/** The longest description of a resource shown in a person's question. */
const MAX_DESCRIPTION = 300;

/** A payment as it will be signed, but for its nonce and expiry. */
export interface PaymentProposal {
  /** The tool it came in through. */
  tool: string;
  chain: AvaChain;
  signer: { address: Address; source: "session" | "env" };
  /** What is paid for. */
  url: URL;
  token: Usdc;
  payTo: Address;
  /** Millionths of a USDC. */
  amount: bigint;
  /** How the server describes what it sells, if it does: its words, not ours. */
  description?: string;
  /** The most the agent said it would pay for this call, in millionths of a USDC. */
  agentMax?: bigint;
}

/** A URL as the audit log and a person see it: scheme, host and path, never the query. */
export function shownUrl(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Whether `url` points at this machine, which needs no TLS to be reached safely. */
export function isLocal(url: URL): boolean {
  return LOCAL_HOSTS.includes(url.hostname.toLowerCase());
}

/**
 * Refuse a URL the x402 tools may not contact: not http(s), with a user name or
 * password in it, on a host AVAKIT_PAYMENT_HOSTS does not list, or over plain
 * http to a host that is not this machine (whoever sits on the path could
 * change who is paid). Asked before any request goes out.
 */
export function assertPayableUrl(url: URL, env: NodeJS.ProcessEnv = process.env): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PolicyRefusal(
      `Refusing ${url.protocol} URLs: the x402 tools speak http and https only. ${NOTHING_PAID}`,
      "payment_url",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new PolicyRefusal(
      `Refusing a URL with a user name or password in it: it would be sent to the server and kept ` +
        `in the audit log. ${NOTHING_PAID}`,
      "payment_url",
    );
  }
  const allowed = paymentHosts(env);
  if (!hostAllowed(allowed, url)) {
    const listed = allowed.any ? "any host" : allowed.hosts.map(hostEntryText).join(", ");
    const source = env[PAYMENT_HOSTS_ENV]?.trim()
      ? `${PAYMENT_HOSTS_ENV} in the server environment allows`
      : `while ${PAYMENT_HOSTS_ENV} is not set in the server environment, the x402 tools contact only port 3000 of this machine, where the x402-api template serves:`;
    throw new PolicyRefusal(
      `Refusing to contact ${url.host}: ${source} ${listed}. ${ONLY_THE_OPERATOR} ${NOTHING_PAID}`,
      "payment_hosts",
    );
  }
  if (url.protocol === "http:" && !isLocal(url)) {
    throw new PolicyRefusal(
      `Refusing to pay ${url.hostname} over plain http: whoever is on the network path could change ` +
        `who is paid. Use its https URL. ${NOTHING_PAID}`,
      "payment_insecure",
    );
  }
}

/** The audit fields that describe a proposal, without the event. */
export function describedPayment(proposal: PaymentProposal): Omit<AuditFields, "event"> {
  return {
    tool: proposal.tool,
    chainId: proposal.chain.id,
    chain: proposal.chain.name,
    signer: proposal.signer.address,
    source: proposal.signer.source,
    url: shownUrl(proposal.url),
    payTo: proposal.payTo,
    asset: proposal.token.address,
    amount: proposal.amount.toString(),
  };
}

/** What `signer` has paid in USDC on `chain` in this process, and today (UTC) on this machine. */
export function paymentSpending(
  chain: AvaChain,
  signer: string,
  token: Usdc,
): { session: bigint; today: bigint } {
  const log = auditLog();
  const since = startOfDay();
  const own = log.entries();
  let today = paid(own, chain.id, signer, token.address, since);
  for (const file of otherFiles(log.dir, log.file)) {
    today += paid(
      file.entries,
      chain.id,
      signer,
      token.address,
      since,
      `file ${file.name} in ${log.dir}`,
    );
  }
  return { session: paid(own, chain.id, signer, token.address), today };
}

function assertWithinAgentMax(proposal: PaymentProposal): void {
  if (proposal.agentMax === undefined || proposal.amount <= proposal.agentMax) return;
  throw new PolicyRefusal(
    `Refusing to pay ${usdc(proposal.amount)} for ${shownUrl(proposal.url)}: this call said to pay ` +
      `at most ${usdc(proposal.agentMax)}. ${NOTHING_PAID}`,
    "max_amount",
  );
}

function assertWithinPayment(proposal: PaymentProposal): void {
  const limit = maxUsdcPayment();
  if (proposal.amount <= limit) return;
  const source = process.env[MAX_USDC_PAYMENT_ENV]?.trim()
    ? `${MAX_USDC_PAYMENT_ENV} in the server environment allows`
    : `the default while ${MAX_USDC_PAYMENT_ENV} is not set in the server environment is`;
  throw new PolicyRefusal(
    `Refusing to pay ${usdc(proposal.amount)} for ${shownUrl(proposal.url)}: ${source} at most ` +
      `${usdc(limit)} a payment. ${ONLY_THE_OPERATOR} ${NOTHING_PAID}`,
    "max_usdc_payment",
  );
}

function assertWithinSession(proposal: PaymentProposal, sofar: bigint): void {
  const session = maxUsdcSession();
  if (session === undefined || sofar + proposal.amount <= session) return;
  throw new PolicyRefusal(
    `Refusing to pay ${usdc(proposal.amount)}: with it, this server would have paid ` +
      `${usdc(sofar + proposal.amount)} on ${proposal.chain.name} since it started, and ` +
      `${MAX_USDC_SESSION_ENV} in the server environment allows ${usdc(session)}. ` +
      `${ONLY_THE_OPERATOR} ${NOTHING_PAID}`,
    "max_usdc_session",
  );
}

function assertWithinDay(proposal: PaymentProposal, sofar: bigint): void {
  const day = maxUsdcDay();
  if (sofar + proposal.amount <= day) return;
  const source = process.env[MAX_USDC_DAY_ENV]?.trim()
    ? `${MAX_USDC_DAY_ENV} in the server environment allows`
    : `the default while ${MAX_USDC_DAY_ENV} is not set in the server environment is`;
  throw new PolicyRefusal(
    `Refusing to pay ${usdc(proposal.amount)}: with it, ${proposal.signer.address} would have paid ` +
      `${usdc(sofar + proposal.amount)} on ${proposal.chain.name} today (UTC), and ${source} ` +
      `${usdc(day)} a day. The day starts again at 00:00 UTC. ${ONLY_THE_OPERATOR} ${NOTHING_PAID}`,
    "max_usdc_day",
  );
}

/** The question a person sees. Written for them, not for the agent. */
function question(proposal: PaymentProposal, why: string): string {
  const { chain, signer } = proposal;
  const from =
    signer.source === "env"
      ? `${signer.address} (your key, AVAKIT_DEPLOYER_KEY)`
      : `${signer.address} (the temporary Fuji test wallet)`;
  let described = proposal.description?.trim() ?? "";
  if (described.length > MAX_DESCRIPTION) described = `${described.slice(0, MAX_DESCRIPTION)}…`;
  return [
    `An AI agent asked AvaKit to pay for something on ${chain.name}. Approve it only if you expect it.`,
    "",
    `What: ${proposal.tool}, a payment for ${plain(shownUrl(proposal.url))}`,
    ...(described
      ? [
          `The server describes it as: ${plain(JSON.stringify(described))} (its words, not AvaKit's)`,
        ]
      : []),
    `Pays: ${usdc(proposal.amount)} to ${proposal.payTo}`,
    `From: ${from}`,
    "Network fee: none from this wallet; whoever settles the payment for the server pays it.",
    "",
    why,
  ].join("\n");
}

/**
 * Refuse, and record it, once the client has stopped waiting for the tool call:
 * its agent would never hear what became of the payment, and would likely ask
 * for it again.
 */
export function assertPaymentNotCancelled(
  proposal: PaymentProposal,
  signal: AbortSignal | undefined,
): void {
  if (!signal?.aborted) return;
  const refusal = new PolicyRefusal(
    `The tool call was cancelled (the client stopped waiting for it) before this payment was ` +
      `signed. ${NOTHING_PAID}`,
    "cancelled",
  );
  note({
    ...describedPayment(proposal),
    event: "cancelled",
    rule: refusal.rule,
    reason: refusal.message,
  });
  refusal.recorded = true;
  throw refusal;
}

/**
 * Decide whether `proposal` may be signed. Returns when it may; throws a
 * `PolicyRefusal`, already in the audit log, when it may not.
 */
export async function authorizePayment(proposal: PaymentProposal, call: Call = {}): Promise<void> {
  const { chain } = proposal;
  const fields = describedPayment(proposal);
  let threshold: bigint | undefined;
  try {
    assertWithinAgentMax(proposal);
    assertWithinPayment(proposal);
    const sofar = paymentSpending(chain, proposal.signer.address, proposal.token);
    assertWithinSession(proposal, sofar.session);
    assertWithinDay(proposal, sofar.today);
    threshold = confirmUsdcAbove(chain);
  } catch (error) {
    if (error instanceof PolicyRefusal) recordRefusal(error, fields);
    throw error;
  }
  if (threshold === undefined || proposal.amount <= threshold) return;

  const why = process.env[CONFIRM_USDC_ABOVE_ENV]?.trim()
    ? `You are asked because it pays ${usdc(proposal.amount)}, more than the ${usdc(threshold)} ` +
      `${CONFIRM_USDC_ABOVE_ENV} sets.`
    : `You are asked because every mainnet payment is confirmed by a person while ${CONFIRM_USDC_ABOVE_ENV} is not set.`;
  const reply = await askPerson(question(proposal, why), {
    what: "payment",
    ...(call.signal ? { signal: call.signal } : {}),
    ...(call.requestId === undefined ? {} : { relatedRequestId: call.requestId }),
  });
  // A client that stopped waiting withdrew the question with it.
  assertPaymentNotCancelled(proposal, call.signal);
  if (reply.answer === "yes") {
    note({ ...fields, event: "confirmed", reason: "a person confirmed it" });
    return;
  }
  const refusal =
    reply.answer === "cannot"
      ? new PolicyRefusal(
          `This payment needs a person's confirmation (${usdc(proposal.amount)} on ${chain.name}), ` +
            `and this MCP client cannot ask one, so it was refused. ${NOTHING_PAID} The person ` +
            "running the server can use a client that supports MCP elicitation, or change " +
            `${CONFIRM_USDC_ABOVE_ENV} in the server environment.`,
          "confirmation",
        )
      : new PolicyRefusal(
          `A person was asked to confirm this payment and did not (${reply.why}). ${NOTHING_PAID} ` +
            "Do not ask again unless they tell you to.",
          "confirmation",
        );
  note({ ...fields, event: "declined", rule: refusal.rule, reason: refusal.message });
  refusal.recorded = true;
  throw refusal;
}

/**
 * Write the "authorized" entry of a payment that is signed and not yet sent to
 * the server, after the session's and the day's limits have been asked once
 * more under the audit folder's lock. Throws a `PolicyRefusal` (recorded) when
 * either no longer has room, and any error the file system gives when the entry
 * cannot be written; the signature must not be sent in either case.
 */
export async function recordAuthorized(
  proposal: PaymentProposal,
  authorization: { nonce: Hex; validBefore: bigint; block?: bigint },
): Promise<AuditEntry> {
  const log = auditLog();
  const fields = describedPayment(proposal);
  return underLock(
    log.dir,
    () => {
      try {
        // Both again: another payment of this process, or another process,
        // may have been signed while this one waited for a person.
        const sofar = paymentSpending(proposal.chain, proposal.signer.address, proposal.token);
        assertWithinSession(proposal, sofar.session);
        assertWithinDay(proposal, sofar.today);
      } catch (error) {
        if (error instanceof PolicyRefusal) recordRefusal(error, fields);
        throw error;
      }
      return log.record({
        ...fields,
        event: "authorized",
        authNonce: authorization.nonce,
        validBefore: authorization.validBefore.toString(),
        // The latest block when it was signed: where a search for its
        // settlement starts (replay.ts).
        ...(authorization.block === undefined ? {} : { block: authorization.block.toString() }),
      });
    },
    "payment",
  );
}

/**
 * The payments of this wallet for the same resource and payee that a server
 * may still settle: signed on this machine (this process or another), not yet
 * expired, and with no settlement in the log. Paying again while one of these
 * is open could pay twice for one thing; pay.ts asks the chain about each
 * before it refuses.
 */
export function openPayments(proposal: PaymentProposal): AuditEntry[] {
  const log = auditLog();
  const entries = [
    ...log.entries(),
    ...otherFiles(log.dir, log.file).flatMap((file) => file.entries),
  ];
  const settled = new Set(
    entries
      .filter((entry) => entry.event === "settled" && entry.authNonce)
      .map((entry) => (entry.authNonce as string).toLowerCase()),
  );
  const now = BigInt(Math.floor(clock.now() / 1000));
  const who = proposal.signer.address.toLowerCase();
  const payTo = proposal.payTo.toLowerCase();
  const url = shownUrl(proposal.url);
  return entries.filter(
    (entry) =>
      entry.event === "authorized" &&
      entry.chainId === proposal.chain.id &&
      entry.signer?.toLowerCase() === who &&
      entry.payTo?.toLowerCase() === payTo &&
      entry.url === url &&
      typeof entry.authNonce === "string" &&
      !settled.has(entry.authNonce.toLowerCase()) &&
      typeof entry.validBefore === "string" &&
      /^\d{1,20}$/.test(entry.validBefore) &&
      BigInt(entry.validBefore) > now,
  );
}

/** Refuse, and record it, a payment while an earlier one for the same thing may still settle. */
export function refuseOpenPayment(proposal: PaymentProposal, open: AuditEntry): never {
  const until = new Date(Number(open.validBefore) * 1000).toISOString();
  const refusal = new PolicyRefusal(
    `Refusing to pay ${shownUrl(proposal.url)} again: a payment of ${usdc(BigInt(open.amount ?? "0"))} ` +
      `to ${proposal.payTo} signed at ${open.time} has not been seen to settle, and the server can ` +
      `still use it until ${until}. Paying again now could pay twice for one thing. Check ` +
      `agent_activity, and pay again after ${until} if the resource was not served. ${NOTHING_PAID}`,
    "open_payment",
  );
  recordRefusal(refusal, describedPayment(proposal));
  throw refusal;
}
