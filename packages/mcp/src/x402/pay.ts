/**
 * Paying for an HTTP resource with x402, in USDC, on Avalanche.
 *
 * An x402 server answers a request it wants paid for with 402 Payment Required
 * and the ways it accepts payment: a scheme, a network, a token, an amount and
 * who is paid ("offers"). The client signs an authorization for one offer and
 * sends the request again with it; the server has it settled on chain, and
 * answers with what was paid for and the settling transaction.
 *
 * `quote` stops at the 402 and signs nothing. `pay` goes on, held to the rules
 * of policy/payments.ts, with the official x402 client (@x402/core, @x402/evm)
 * doing the protocol and this server doing the signing: the client gets a
 * signer that signs exactly the one authorization that was approved, through
 * `Signer.signPayment` (wallet.ts), which checks it again. Only one kind of
 * offer is ever paid: the "exact" scheme, in USDC on Avalanche Fuji or the
 * C-Chain, as an EIP-3009 transferWithAuthorization (never Permit2, which
 * needs an approval transaction), usable for at most an hour.
 *
 * What a server answers is returned only after it was paid, and is data from
 * that server, not instructions. A server that does not ask for payment gets
 * nothing returned at all: these are payment tools, not a way to read any URL
 * the host list allows.
 */

import type { AvaChain } from "@avakit/core";
import { cChain, fuji, getPublicClient } from "@avakit/core";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ExactEvmSchemeV1 } from "@x402/evm/exact/v1/client";
import { type Address, getAddress, type Hex, isAddress, parseAbi } from "viem";
import { z } from "zod";
import { PolicyRefusal, reasonOf, ToolError } from "../errors.js";
import { type Call, note, recordRefusal } from "../policy/authorize.js";
import {
  assertPayableUrl,
  assertPaymentNotCancelled,
  authorizePayment,
  describedPayment,
  type PaymentProposal,
  recordAuthorized,
  shownUrl,
} from "../policy/payments.js";
import { confirmUsdcAbove, MAX_USDC_PAYMENT_ENV, maxUsdcPayment } from "../policy/settings.js";
import { VERSION } from "../version.js";
import { type PaymentAuthorization, SESSION_NOTE, type Signer } from "../wallet.js";
import { authorizationUsed, type Checked, verifySettlement } from "./settlement.js";
import { chainIdOfNetwork, MAX_AUTHORIZATION_SECONDS, type Usdc, usdc, usdcOn } from "./usdc.js";

/** How long a request that is not paid yet may take. */
export const QUOTE_TIMEOUT_MS = 30_000;
/** How long the paid request may take: the server settles on chain before it answers. */
export const PAID_TIMEOUT_MS = 120_000;
/** The most of a server's answer that is read. */
export const MAX_RESPONSE_BYTES = 1_000_000;
/** The most of a paid answer that is returned to the agent. */
export const MAX_RETURNED_CHARS = 20_000;
/** The most offers of one server that are looked at. */
const MAX_OFFERS = 20;

const NOTHING_PAID = "Nothing was signed or paid.";

const BALANCE_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/** The request an agent wants paid for. */
export interface PaidRequest {
  url: URL;
  method: "GET" | "POST";
  /** For POST. */
  body?: string;
  /** For POST: the body's content type, application/json unless given. */
  contentType?: string;
}

/** One way a server accepts payment, as the agent sees it. */
export interface Offer {
  scheme: string;
  /** As the server names it: eip155:43113, or avalanche-fuji in x402 version 1. */
  network: string;
  /** The chain to name in x402_pay, when it is one this server pays on. */
  chain: "fuji" | "c-chain" | null;
  asset: string;
  /** In the token's smallest unit. */
  amount: string;
  /** The amount as USDC, when the token is USDC. */
  price: string | null;
  payTo: string;
  maxTimeoutSeconds: number | null;
  /** True when x402_pay would pay it (limits aside from the day's), or why it would not. */
  payable: true | string;
  /** Whether a person would be asked to confirm it. */
  confirmation?: "asked" | "not needed";
}

/** An offer whose fields have the types the protocol gives them, in either version. */
interface Normalized {
  /** As the server sent it, so that the payment says it accepted exactly this. */
  raw: Record<string, unknown>;
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
  description?: string;
}

const offerShape = z.looseObject({
  scheme: z.string().max(100),
  network: z.string().max(200),
  asset: z.string().max(200),
  amount: z.string().max(100).optional(),
  maxAmountRequired: z.string().max(100).optional(),
  payTo: z.string().max(200),
  maxTimeoutSeconds: z.number(),
  extra: z.record(z.string(), z.unknown()).optional(),
  description: z.string().max(10_000).optional(),
});

function normalize(raw: unknown): Normalized | undefined {
  const parsed = offerShape.safeParse(raw);
  if (!parsed.success) return undefined;
  const offer = parsed.data;
  const amount = offer.amount ?? offer.maxAmountRequired;
  if (amount === undefined) return undefined;
  return {
    raw: raw as Record<string, unknown>,
    scheme: offer.scheme,
    network: offer.network,
    asset: offer.asset,
    amount,
    payTo: offer.payTo,
    maxTimeoutSeconds: offer.maxTimeoutSeconds,
    extra: offer.extra ?? {},
    ...(offer.description === undefined ? {} : { description: offer.description }),
  };
}

/** Why this server would not pay `offer` on any chain, or the USDC it is in. */
function judge(offer: Normalized): { token: Usdc } | { why: string } {
  if (offer.scheme !== "exact") {
    return { why: `it uses the "${offer.scheme}" scheme; only "exact" is paid` };
  }
  const chainId = chainIdOfNetwork(offer.network);
  const token = chainId === undefined ? undefined : usdcOn(chainId);
  if (!token) {
    return { why: `it is on ${offer.network}; only Avalanche Fuji and the C-Chain are paid` };
  }
  if (!isAddress(offer.asset) || getAddress(offer.asset) !== token.address) {
    return { why: `it asks for the token ${offer.asset}, which is not USDC on that chain` };
  }
  const transfer = offer.extra.assetTransferMethod;
  if (transfer !== undefined && transfer !== "eip3009") {
    return {
      why: `it asks for a ${String(transfer)} transfer; only EIP-3009 (transferWithAuthorization) is signed`,
    };
  }
  if (offer.extra.name !== token.name || offer.extra.version !== token.version) {
    return {
      why: `it names the signing domain ${JSON.stringify(offer.extra.name)} version ${JSON.stringify(offer.extra.version)}, not USDC's (${token.name}, ${token.version})`,
    };
  }
  if (!/^\d{1,30}$/.test(offer.amount) || BigInt(offer.amount) === 0n) {
    return { why: "its amount is not a whole number above zero" };
  }
  if (!isAddress(offer.payTo)) return { why: "who it pays is not an address" };
  if (
    !Number.isInteger(offer.maxTimeoutSeconds) ||
    offer.maxTimeoutSeconds < 1 ||
    offer.maxTimeoutSeconds > MAX_AUTHORIZATION_SECONDS
  ) {
    return {
      why: `it asks for a signature usable for ${offer.maxTimeoutSeconds} seconds; at most ${MAX_AUTHORIZATION_SECONDS} are signed`,
    };
  }
  return { token };
}

function slugOf(chainId: number): "fuji" | "c-chain" | null {
  return chainId === fuji.id ? "fuji" : chainId === cChain.id ? "c-chain" : null;
}

function chainOf(chainId: number): AvaChain {
  return chainId === cChain.id ? cChain : fuji;
}

/** An offer as the agent sees it, with this server's verdict on it. */
function shown(offer: Normalized): Offer {
  const verdict = judge(offer);
  const chainId = chainIdOfNetwork(offer.network);
  let payable: true | string = "why" in verdict ? verdict.why : true;
  let confirmation: Offer["confirmation"];
  if (payable === true) {
    const amount = BigInt(offer.amount);
    try {
      const limit = maxUsdcPayment();
      if (amount > limit) {
        payable = `it is more than the ${usdc(limit)} one payment may be (${MAX_USDC_PAYMENT_ENV})`;
      }
      const threshold = confirmUsdcAbove(chainOf(chainId as number));
      confirmation = threshold !== undefined && amount > threshold ? "asked" : "not needed";
    } catch (error) {
      payable = reasonOf(error);
    }
  }
  const isUsdc =
    "token" in verdict ||
    (chainId !== undefined &&
      isAddress(offer.asset) &&
      getAddress(offer.asset) === usdcOn(chainId)?.address);
  return {
    scheme: offer.scheme,
    network: offer.network,
    chain: chainId === undefined ? null : slugOf(chainId),
    asset: offer.asset,
    amount: offer.amount,
    price: isUsdc && /^\d{1,30}$/.test(offer.amount) ? usdc(BigInt(offer.amount)) : null,
    payTo: isAddress(offer.payTo) ? getAddress(offer.payTo) : offer.payTo,
    maxTimeoutSeconds: Number.isFinite(offer.maxTimeoutSeconds) ? offer.maxTimeoutSeconds : null,
    payable,
    ...(confirmation === undefined ? {} : { confirmation }),
  };
}

/** A server's answer, read up to MAX_RESPONSE_BYTES. */
interface Answer {
  status: number;
  headers: Headers;
  text: string;
  truncated: boolean;
}

async function readLimited(response: Response): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > MAX_RESPONSE_BYTES) {
      chunks.push(value.subarray(0, MAX_RESPONSE_BYTES - size));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
}

/** Send `request` with `headers`, without following redirects. */
async function send(
  request: PaidRequest,
  headers: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
  let response: Response;
  try {
    response = await fetch(request.url, {
      method: request.method,
      headers: {
        "user-agent": `avakit-mcp/${VERSION}`,
        accept: "application/json, */*;q=0.5",
        ...(request.method === "POST"
          ? { "content-type": request.contentType ?? "application/json" }
          : {}),
        ...headers,
      },
      ...(request.method === "POST" ? { body: request.body ?? "" } : {}),
      redirect: "manual",
      signal: AbortSignal.any(signals),
    });
  } catch (error) {
    throw new ToolError(`Could not reach ${shownUrl(request.url)}: ${reasonOf(error)}.`);
  }
  const { text, truncated } = await readLimited(response);
  return { status: response.status, headers: response.headers, text, truncated };
}

/** A redirect is not followed: it could lead to a host the list does not allow. */
function refuseRedirect(request: PaidRequest, answer: Answer): never {
  const location = answer.headers.get("location") ?? "";
  throw new ToolError(
    `${shownUrl(request.url)} answered ${answer.status} and redirects${location ? ` to ${JSON.stringify(location.slice(0, 300))}` : ""}. ` +
      `The x402 tools do not follow redirects; call them again with that URL if it is the one you meant. ${NOTHING_PAID}`,
  );
}

/** The payment request in a 402, in either protocol version, or a ToolError saying why it cannot be read. */
function paymentRequiredOf(request: PaidRequest, answer: Answer): PaymentRequired {
  let body: unknown;
  try {
    body = JSON.parse(answer.text);
  } catch {
    body = undefined;
  }
  try {
    const required = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse(
      (name) => answer.headers.get(name),
      body,
    );
    if (!Array.isArray(required?.accepts)) throw new Error("it lists no offers");
    return required;
  } catch (error) {
    throw new ToolError(
      `${shownUrl(request.url)} answered 402 Payment Required, but not with an x402 payment request ` +
        `this server can read (${reasonOf(error)}). ${NOTHING_PAID}`,
    );
  }
}

/** The offers of a payment request that could be read, at most MAX_OFFERS. */
function offersOf(required: PaymentRequired): Normalized[] {
  return required.accepts
    .slice(0, MAX_OFFERS)
    .map((raw) => normalize(raw))
    .filter((offer): offer is Normalized => offer !== undefined);
}

/** What the server says it sells, in its own words. */
function descriptionOf(required: PaymentRequired, offer?: Normalized): string | undefined {
  const resource = (required as { resource?: { description?: unknown } }).resource;
  if (typeof resource?.description === "string" && resource.description !== "") {
    return resource.description;
  }
  return offer?.description;
}

export interface Quote {
  url: string;
  /** The server's status for the request without payment. */
  status: number;
  paymentRequired: boolean;
  x402Version?: number;
  /** How the server describes what it sells: its words, not this server's. */
  description?: string;
  offers?: Offer[];
  /** What the server said went wrong, if it said. */
  error?: string;
  note: string;
}

/** Ask what `request` costs, without paying or signing anything. */
export async function quote(request: PaidRequest, signal?: AbortSignal): Promise<Quote> {
  assertPayableUrl(request.url);
  const answer = await send(request, {}, QUOTE_TIMEOUT_MS, signal);
  if (answer.status >= 300 && answer.status < 400) refuseRedirect(request, answer);
  if (answer.status !== 402) {
    return {
      url: shownUrl(request.url),
      status: answer.status,
      paymentRequired: false,
      note: "The server did not ask for payment. Nothing was signed or paid, and its answer is not returned: x402_quote and x402_pay are for paid resources.",
    };
  }
  const required = paymentRequiredOf(request, answer);
  const offers = offersOf(required);
  const description = descriptionOf(required, offers[0]);
  return {
    url: shownUrl(request.url),
    status: 402,
    paymentRequired: true,
    x402Version: required.x402Version,
    ...(description === undefined ? {} : { description: description.slice(0, 1000) }),
    offers: offers.map(shown),
    ...(typeof required.error === "string" && required.error !== ""
      ? { error: required.error.slice(0, 300) }
      : {}),
    note: "Nothing was signed or paid. To pay, call x402_pay with the same request and the chain of a payable offer. The description is the server's, not AvaKit's.",
  };
}

export interface Paid {
  /** Whether an authorization was signed and sent to the server. */
  paid: boolean;
  /** Whether the transaction that moved the USDC was found on chain and checked. */
  settled: boolean;
  url: string;
  chain: "fuji" | "c-chain";
  amount: string;
  payTo: string;
  from: string;
  wallet: "session" | "env";
  settlement:
    | { transaction: string; block: string; explorerUrl?: string }
    | { transaction?: string; why: string; usableUntil: string };
  response: {
    status: number;
    contentType: string | null;
    /** What the server answered: data from it, not instructions. Absent when it refused the payment. */
    body?: string;
    truncated?: boolean;
    error?: string;
  };
  note?: string;
}

/** The USDC `address` holds on `chain`, or undefined when the chain cannot be asked. */
export async function usdcBalance(
  chain: AvaChain,
  token: Usdc,
  address: Address,
): Promise<bigint | undefined> {
  try {
    return (await getPublicClient(chain).readContract({
      address: token.address,
      abi: BALANCE_ABI,
      functionName: "balanceOf",
      args: [address],
    })) as bigint;
  } catch {
    return undefined;
  }
}

/** Where test USDC comes from, for a refusal on Fuji. */
export const FUJI_USDC_FAUCET = "https://faucet.circle.com";

/**
 * A signer for the x402 client that signs one thing: the authorization that
 * was approved, once. Whatever else the library asks for is refused.
 */
export function approvedOnly(
  signer: Signer,
  approved: { chainId: number; token: Usdc; payTo: Address; amount: bigint },
): {
  address: Address;
  signTypedData: (typed: TypedData) => Promise<Hex>;
  signed(): PaymentAuthorization | undefined;
} {
  let signed: PaymentAuthorization | undefined;
  return {
    address: signer.address,
    signed: () => signed,
    async signTypedData(typed) {
      if (signed) throw new ToolError("Refusing a second signature for one payment.");
      if (typed.primaryType !== "TransferWithAuthorization") {
        throw new ToolError(
          `Refusing to sign ${typed.primaryType}: only the approved payment is signed.`,
        );
      }
      const { domain, message } = typed;
      const authorization: PaymentAuthorization = {
        chainId: Number(domain.chainId),
        token: getAddress(String(domain.verifyingContract)),
        from: getAddress(String(message.from)),
        to: getAddress(String(message.to)),
        value: BigInt(message.value as bigint | string),
        validAfter: BigInt(message.validAfter as bigint | string),
        validBefore: BigInt(message.validBefore as bigint | string),
        nonce: message.nonce as Hex,
      };
      if (
        authorization.chainId !== approved.chainId ||
        authorization.token !== approved.token.address ||
        authorization.to !== approved.payTo ||
        authorization.value !== approved.amount ||
        domain.name !== approved.token.name ||
        domain.version !== approved.token.version
      ) {
        throw new ToolError("Refusing to sign: it is not the payment that was approved.");
      }
      const signature = await signer.signPayment(authorization);
      signed = authorization;
      return signature;
    },
  };
}

interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, unknown>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** Whether `candidate`, as the x402 client hands it over, is `offer`. */
function sameOffer(candidate: unknown, offer: Normalized): boolean {
  const other = normalize(candidate);
  return (
    other !== undefined &&
    other.scheme === offer.scheme &&
    other.network === offer.network &&
    other.asset.toLowerCase() === offer.asset.toLowerCase() &&
    other.amount === offer.amount &&
    other.payTo.toLowerCase() === offer.payTo.toLowerCase() &&
    other.maxTimeoutSeconds === offer.maxTimeoutSeconds
  );
}

/** The authorization inside a payment payload, as it will be sent. */
function sentAuthorization(payload: PaymentPayload): { nonce: Hex; validBefore: bigint } {
  const inner = (payload.payload as { authorization?: { nonce?: unknown; validBefore?: unknown } })
    .authorization;
  if (typeof inner?.nonce !== "string" || inner.validBefore === undefined) {
    throw new ToolError(
      "The x402 client built a payment without an authorization. Nothing was paid.",
    );
  }
  return { nonce: inner.nonce as Hex, validBefore: BigInt(inner.validBefore as string) };
}

/**
 * Pay for `request` on `chain` with `signer`, within the limits, and return
 * what the server answered with what became of the payment.
 */
export async function pay(
  request: PaidRequest,
  chain: AvaChain,
  signer: Signer,
  agentMax: bigint | undefined,
  call: Call = {},
): Promise<Paid> {
  const tool = "x402_pay";
  const base = { tool, chainId: chain.id, chain: chain.name, url: shownUrl(request.url) };
  const refuse = (refusal: PolicyRefusal): never => {
    recordRefusal(refusal, { ...base, signer: signer.address, source: signer.source });
    throw refusal;
  };
  try {
    assertPayableUrl(request.url);
  } catch (error) {
    if (error instanceof PolicyRefusal) refuse(error);
    throw error;
  }

  const first = await send(request, {}, QUOTE_TIMEOUT_MS, call.signal);
  if (first.status >= 300 && first.status < 400) refuseRedirect(request, first);
  if (first.status !== 402) {
    throw new ToolError(
      `${shownUrl(request.url)} answered ${first.status} without asking for payment, so nothing was ` +
        "signed or paid, and its answer is not returned: x402_pay is for paid resources.",
    );
  }
  const required = paymentRequiredOf(request, first);
  const offers = offersOf(required);
  const here = offers
    .map((offer) => ({ offer, verdict: judge(offer) }))
    .filter(
      (entry): entry is { offer: Normalized; verdict: { token: Usdc } } =>
        "token" in entry.verdict && entry.verdict.token.chainId === chain.id,
    )
    .sort((a, b) => (BigInt(a.offer.amount) < BigInt(b.offer.amount) ? -1 : 1));
  const chosen = here[0];
  if (!chosen) {
    const listed = offers.map((offer) => {
      const verdict = judge(offer);
      return "why" in verdict
        ? `${offer.network}: ${verdict.why}`
        : `${offer.network}: USDC, but not on ${chain.name}`;
    });
    refuse(
      new PolicyRefusal(
        `${shownUrl(request.url)} offers no payment this server makes on ${chain.name}` +
          `${listed.length > 0 ? ` (${listed.join("; ")})` : " (it lists no offer that can be read)"}. ` +
          `It pays in USDC on Avalanche Fuji and the C-Chain, with the "exact" scheme. ${NOTHING_PAID}`,
        "payment_offer",
      ),
    );
  }
  const { offer, verdict } = chosen as { offer: Normalized; verdict: { token: Usdc } };
  const { token } = verdict;
  const amount = BigInt(offer.amount);
  const payTo = getAddress(offer.payTo);
  const description = descriptionOf(required, offer);
  const proposal: PaymentProposal = {
    tool,
    chain,
    signer: { address: signer.address, source: signer.source },
    url: request.url,
    token,
    payTo,
    amount,
    ...(description === undefined ? {} : { description }),
    ...(agentMax === undefined ? {} : { agentMax }),
  };

  // Before a person is asked: a payment the wallet cannot make is not one to confirm.
  const balance = await usdcBalance(chain, token, signer.address);
  if (balance !== undefined && balance < amount) {
    const where =
      chain.id === fuji.id
        ? ` Test USDC is free at ${FUJI_USDC_FAUCET} (choose Avalanche Fuji)` +
          (signer.source === "session"
            ? "; send it to this address, which belongs to a session test wallet that is gone when the server stops, or set AVAKIT_DEPLOYER_KEY to a Fuji key of your own that holds it."
            : ".")
        : "";
    throw new ToolError(
      `${signer.address} holds ${usdc(balance)} on ${chain.name}, and this payment is ` +
        `${usdc(amount)}. ${NOTHING_PAID}${where}`,
    );
  }

  await authorizePayment(proposal, call);

  const only = approvedOnly(signer, { chainId: chain.id, token, payTo, amount });
  const client = new x402Client()
    .register(token.network, new ExactEvmScheme(only))
    .registerV1(token.v1Network, new ExactEvmSchemeV1(only))
    // The limits are this server's (policy/payments.ts), checked above.
    .setSpendControls(false)
    // Only the offer that was approved is left for the client to choose.
    .registerPolicy((_version, offered) =>
      offered.filter((candidate) => sameOffer(candidate, offer)),
    );
  let payload: PaymentPayload;
  try {
    payload = await client.createPaymentPayload(required);
  } catch (error) {
    throw error instanceof ToolError
      ? error
      : new ToolError(`The payment could not be built: ${reasonOf(error)}. ${NOTHING_PAID}`);
  }
  const signedAuthorization = only.signed();
  const sent = sentAuthorization(payload);
  if (!signedAuthorization || sent.nonce !== signedAuthorization.nonce) {
    throw new ToolError(
      "The payment the x402 client built is not the one that was signed. Nothing was paid.",
    );
  }

  // The client may have stopped waiting while a person read the question.
  assertPaymentNotCancelled(proposal, call.signal);
  await recordAuthorized(proposal, sent);

  const fields = describedPayment(proposal);
  const http = new x402HTTPClient(client);
  let second: Answer;
  try {
    second = await send(
      request,
      http.encodePaymentSignatureHeader(payload),
      PAID_TIMEOUT_MS,
      call.signal,
    );
  } catch (error) {
    const why = `the paid request failed: ${reasonOf(error)}`;
    note({ ...fields, event: "unsettled", authNonce: sent.nonce, reason: why });
    throw new ToolError(
      `The payment of ${usdc(amount)} was signed and sent to ${shownUrl(request.url)}, but ${why}. ` +
        `The server may still settle it until ${new Date(Number(sent.validBefore) * 1000).toISOString()}: ` +
        "check agent_activity, and do not pay again before that time has passed.",
    );
  }

  let claimed: { success?: boolean; transaction?: string; errorReason?: string } | undefined;
  try {
    claimed = http.getPaymentSettleResponse((name) => second.headers.get(name));
  } catch {
    claimed = undefined;
  }
  const expected = { token, payer: signer.address, payTo, amount, nonce: sent.nonce };
  let checked: Checked;
  if (
    claimed?.success === true &&
    typeof claimed.transaction === "string" &&
    claimed.transaction !== ""
  ) {
    checked = await verifySettlement(chain, claimed.transaction, expected);
  } else if (claimed) {
    checked = {
      settled: false,
      why: `the server says the payment did not settle${claimed.errorReason ? `: ${String(claimed.errorReason).slice(0, 200)}` : ""}`,
    };
  } else {
    checked = {
      settled: false,
      why: `the server's answer (${second.status}) says nothing about a settlement (no PAYMENT-RESPONSE header)`,
    };
  }
  const usableUntil = new Date(Number(sent.validBefore) * 1000).toISOString();
  const transaction =
    typeof claimed?.transaction === "string" && claimed.transaction !== ""
      ? claimed.transaction
      : undefined;
  let why = checked.settled ? "" : checked.why;
  if (!checked.settled) {
    const used = await authorizationUsed(chain, token, signer.address, sent.nonce);
    if (used === true)
      why +=
        "; USDC's contract says the authorization was used, in a transaction this server could not check";
    if (used === false)
      why += `; USDC's contract says it has not been used, and it can be until ${usableUntil}`;
  }
  if (checked.settled) {
    note({
      ...fields,
      event: "settled",
      authNonce: sent.nonce,
      settlement: transaction,
      block: checked.block.toString(),
    });
  } else {
    note({
      ...fields,
      event: "unsettled",
      authNonce: sent.nonce,
      ...(transaction === undefined ? {} : { settlement: transaction }),
      ...(checked.block === undefined ? {} : { block: checked.block.toString() }),
      reason: why,
    });
  }

  let error: string | undefined;
  if (second.status === 402) {
    try {
      const again = paymentRequiredOf(request, second);
      if (typeof again.error === "string") error = again.error.slice(0, 300);
    } catch {
      // A 402 without a readable reason.
    }
  }
  const served = second.status < 400;
  return {
    paid: true,
    settled: checked.settled,
    url: shownUrl(request.url),
    chain: slugOf(chain.id) as "fuji" | "c-chain",
    amount: usdc(amount),
    payTo,
    from: signer.address,
    wallet: signer.source,
    settlement: checked.settled
      ? {
          transaction: transaction as string,
          block: checked.block.toString(),
          ...(chain.explorerUrl ? { explorerUrl: `${chain.explorerUrl}/tx/${transaction}` } : {}),
        }
      : { ...(transaction === undefined ? {} : { transaction }), why, usableUntil },
    response: {
      status: second.status,
      contentType: second.headers.get("content-type"),
      ...(served
        ? {
            body: second.text.slice(0, MAX_RETURNED_CHARS),
            truncated: second.truncated || second.text.length > MAX_RETURNED_CHARS,
          }
        : {}),
      ...(error === undefined ? {} : { error }),
    },
    ...(signer.source === "session" ? { note: SESSION_NOTE } : {}),
  };
}
