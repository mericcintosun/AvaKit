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
 * doing the protocol and this server doing the signing: the client is left
 * with exactly the one offer that was approved, and gets a signer that signs
 * exactly that authorization, once, through `Signer.signPayment` (wallet.ts),
 * which checks it again. Only one kind of offer is ever paid: the "exact"
 * scheme, in USDC on Avalanche Fuji or the C-Chain, as an EIP-3009
 * transferWithAuthorization (never Permit2, which needs an approval
 * transaction), usable for at most an hour.
 *
 * Whether a payment settled is read from the chain, never taken from the
 * server: the transaction it names is checked, and when it names none, or one
 * that does not hold, USDC's own log of the authorization is looked for.
 *
 * What a server answers is returned only after it was paid, in
 * `response.body`, as data from that server and not instructions. Everything
 * else a server says that reaches a result or the audit log (a transaction
 * hash, an error code, its description of what it sells) is checked for shape,
 * cut short and marked as the server's. A server that does not ask for payment
 * gets nothing returned at all, not even its status: these are payment tools,
 * not a way to read, or probe, whatever the host list allows.
 */

import type { AvaChain } from "@avakit/core";
import { cChain, fuji, getPublicClient, isMainnet } from "@avakit/core";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { ExactEvmSchemeV1 } from "@x402/evm/exact/v1/client";
import { type Address, getAddress, type Hex, isAddress, isHash, parseAbi } from "viem";
import { z } from "zod";
import { PolicyRefusal, reasonOf, ToolError } from "../errors.js";
import { ALLOW_MAINNET_ENV, mainnetOpenedByOperator } from "../guards.js";
import { AUDIT_DIR_ENV, type AuditEntry, auditLog } from "../policy/audit.js";
import { type Call, note, recordRefusal, unheard } from "../policy/authorize.js";
import {
  amountIn,
  assertPayableUrl,
  assertPaymentNotCancelled,
  assertWithinLimits,
  confirmPayment,
  describedPayment,
  NOT_SENT,
  NOT_TOLD,
  type PaymentProposal,
  recordAuthorized,
  refuseOpenPayment,
  refuseSettledSince,
  settledPayments,
  shownUrl,
  stillUsable,
  unsettledPayments,
} from "../policy/payments.js";
import {
  confirmUsdcAbove,
  hostAllowed,
  MAX_USDC_PAYMENT_ENV,
  maxUsdcPayment,
  paymentHosts,
} from "../policy/settings.js";
import { VERSION } from "../version.js";
import { type PaymentAuthorization, SESSION_NOTE, type Signer, whyNoWallet } from "../wallet.js";
import { authorizationUsed, type Claim, type Outcome, settlementOf } from "./settlement.js";
import {
  chainIdOfNetwork,
  MAX_AUTHORIZATION_SECONDS,
  networkName,
  type Usdc,
  usdc,
  usdcOn,
} from "./usdc.js";

/** How long a request that is not paid yet may take. */
export const QUOTE_TIMEOUT_MS = 15_000;
/**
 * How long the paid request may take: the server settles on chain before it
 * answers. With the first request and the receipt, a call stays near the 60
 * seconds an MCP client waits for a tool by default.
 */
export const PAID_TIMEOUT_MS = 40_000;
/** How `send` ends its error when no connection was made: nothing of the request left this machine. */
const REFUSED_CONNECTION = "(ECONNREFUSED)";
/** The most of a server's answer that is read. */
export const MAX_RESPONSE_BYTES = 1_000_000;
/** The most of a paid answer that is returned to the agent. */
export const MAX_RETURNED_CHARS = 20_000;
/** The most offers of one server that are looked at. */
const MAX_OFFERS = 20;
/** An x402 error reason is a code such as insufficient_funds; anything else is not repeated. */
const ERROR_CODE = /^[a-z0-9_]{1,64}$/i;
/** A media type, and its charset; the rest of a Content-Type header is not repeated. */
const MEDIA_TYPE =
  /^\s*([\w.+-]{1,60}\/[\w.+-]{1,60})\s*(?:;\s*charset="?([\w-]{1,40})"?\s*)?(?:;|$)/i;

const NOTHING_PAID = "Nothing was signed or paid.";

const BALANCE_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/** Text a server sent, as AvaKit repeats it: quoted, without line breaks, and cut short. */
function quoted(text: unknown, max = 80): string {
  const flat = String(text).replace(/\s+/g, " ");
  return JSON.stringify(flat.length > max ? `${flat.slice(0, max)}…` : flat);
}

/** The media type a Content-Type header names, or null when it names none. */
function mediaTypeOf(header: string | null): string | null {
  const [, type, charset] = MEDIA_TYPE.exec(header ?? "") ?? [];
  if (!type) return null;
  return charset ? `${type}; charset=${charset}` : type;
}

/** A term of an offer: one word, such as exact, eip155:43113, an amount or an address on any chain. */
const TERM = /^[\w.:/+=-]{1,100}$/;

/** A term of an offer as a quote shows it, or null when what the server wrote there is not one. */
function term(text: string): string | null {
  return TERM.test(text) ? text : null;
}

/** The request an agent wants paid for. */
export interface PaidRequest {
  url: URL;
  method: "GET" | "POST";
  /** For POST. */
  body?: string;
  /** For POST: the body's content type, application/json unless given. */
  contentType?: string;
}

/**
 * One way a server accepts payment, as the agent sees it. A term is null when
 * the server wrote something that is not one, and `payable` then says why the
 * offer is not paid.
 */
export interface Offer {
  scheme: string | null;
  /** As the server names it: eip155:43113, or avalanche-fuji in x402 version 1. */
  network: string | null;
  /** The chain to name in x402_pay, when it is one this server pays on. */
  chain: "fuji" | "c-chain" | null;
  asset: string | null;
  /** In the token's smallest unit. */
  amount: string | null;
  /** The amount as USDC, when the token is USDC. */
  price: string | null;
  payTo: string | null;
  maxTimeoutSeconds: number | null;
  /** True when x402_pay could pay it, or why not. The session, the day and the balance are not looked at. */
  payable: true | string;
  /** Whether a person would be asked to confirm it. */
  confirmation?: "asked" | "not needed";
}

/** An offer whose fields have the types the protocol gives them. */
interface Normalized {
  /** The object the server sent: the payment says it accepted exactly this one. */
  raw: object;
  /** The version of the protocol it is written in. */
  version: 1 | 2;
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

/**
 * An offer as `version` of the protocol writes it: the amount is `amount` in
 * version 2 and `maxAmountRequired` in version 1, and only that field is read.
 */
function normalize(raw: unknown, version: 1 | 2): Normalized | undefined {
  const parsed = offerShape.safeParse(raw);
  if (!parsed.success) return undefined;
  const offer = parsed.data;
  const amount = version === 2 ? offer.amount : offer.maxAmountRequired;
  if (amount === undefined) return undefined;
  return {
    raw: raw as object,
    version,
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
    return { why: `it uses the scheme ${quoted(offer.scheme)}; only "exact" is paid` };
  }
  const chainId = chainIdOfNetwork(offer.network, offer.version);
  const token = chainId === undefined ? undefined : usdcOn(chainId);
  if (!token) {
    const names = [fuji.id, cChain.id].map((id) => networkName(usdcOn(id) as Usdc, offer.version));
    return {
      why:
        `it is on the network ${quoted(offer.network)}; only Avalanche Fuji and the C-Chain are ` +
        `paid (${names.join(" and ")} in x402 version ${offer.version})`,
    };
  }
  if (!isAddress(offer.asset) || getAddress(offer.asset) !== token.address) {
    return { why: `it asks for the token ${quoted(offer.asset)}, which is not USDC on that chain` };
  }
  const transfer = offer.extra.assetTransferMethod;
  if (transfer !== undefined && transfer !== "eip3009") {
    return {
      why: `it asks for a ${quoted(transfer)} transfer; only EIP-3009 (transferWithAuthorization) is signed`,
    };
  }
  if (offer.extra.name !== token.name || offer.extra.version !== token.version) {
    return {
      why: `it names the signing domain ${quoted(offer.extra.name)} version ${quoted(offer.extra.version)}, not USDC's (${token.name}, ${token.version})`,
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
      // A number (the offer's shape says so), so nothing of the server's to quote.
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
  const chainId = chainIdOfNetwork(offer.network, offer.version);
  let payable: true | string = "why" in verdict ? verdict.why : true;
  let confirmation: Offer["confirmation"];
  if (payable === true) {
    const amount = BigInt(offer.amount);
    const chain = chainOf(chainId as number);
    if (isMainnet(chain) && !mainnetOpenedByOperator()) {
      payable = `it is on mainnet, and ${ALLOW_MAINNET_ENV}=1 is not set in the server environment`;
    } else {
      payable = whyNoWallet(chain) ?? true;
    }
    try {
      const limit = maxUsdcPayment();
      if (amount > limit) {
        payable = `it is more than the ${usdc(limit)} one payment may be (${MAX_USDC_PAYMENT_ENV})`;
      }
      const threshold = confirmUsdcAbove(chain);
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
    scheme: term(offer.scheme),
    network: term(offer.network),
    chain: chainId === undefined ? null : slugOf(chainId),
    asset: term(offer.asset),
    amount: term(offer.amount),
    price: isUsdc && /^\d{1,30}$/.test(offer.amount) ? usdc(BigInt(offer.amount)) : null,
    payTo: isAddress(offer.payTo) ? getAddress(offer.payTo) : term(offer.payTo),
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
    // Node says only "fetch failed"; the code of its cause says how.
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    const how = typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : "";
    throw new ToolError(`Could not reach ${shownUrl(request.url)}: ${reasonOf(error)}${how}`);
  }
  const { text, truncated } = await readLimited(response);
  return { status: response.status, headers: response.headers, text, truncated };
}

/**
 * A redirect is not followed: it could lead to a host the list does not allow.
 * Where it leads is named only when the list allows that host, and then quoted,
 * cut short, and without its query, which can carry a code or a token.
 */
function refuseRedirect(request: PaidRequest, answer: Answer): never {
  let target = "";
  try {
    const location = new URL(answer.headers.get("location") ?? "", request.url);
    target = hostAllowed(paymentHosts(), location)
      ? ` to ${quoted(shownUrl(location), 200)}`
      : " to a host the x402 tools may not contact";
  } catch {
    // No location, or not a URL: said as a redirect with no target.
  }
  throw new ToolError(
    `${shownUrl(request.url)} answered with a redirect${target}. The x402 tools do not follow ` +
      `redirects; call them again with the URL you meant. ${NOTHING_PAID}`,
  );
}

/** The first request, which asks for the price: nothing is signed yet, and a failure says so. */
async function ask(request: PaidRequest, signal: AbortSignal | undefined): Promise<Answer> {
  let answer: Answer;
  try {
    answer = await send(request, {}, QUOTE_TIMEOUT_MS, signal);
  } catch (error) {
    const why = reasonOf(error);
    const hint = why.endsWith(REFUSED_CONNECTION) ? " Nothing answers there: is it running?" : "";
    throw new ToolError(`${why}.${hint} ${NOTHING_PAID}`);
  }
  if (answer.status >= 300 && answer.status < 400) refuseRedirect(request, answer);
  return answer;
}

/**
 * The payment request in a 402, in either protocol version, or a ToolError
 * saying why it cannot be read.
 */
function paymentRequiredOf(request: PaidRequest, answer: Answer): PaymentRequired {
  let body: unknown;
  try {
    body = JSON.parse(answer.text);
  } catch {
    body = undefined;
  }
  const unreadable = (why: string): never => {
    throw new ToolError(
      `${shownUrl(request.url)} answered 402 Payment Required, but not with an x402 payment request ` +
        `this server can read (${why}). ${NOTHING_PAID}`,
    );
  };
  let required: PaymentRequired;
  try {
    required = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse(
      (name) => answer.headers.get(name),
      body,
    );
  } catch {
    return unreadable("no PAYMENT-REQUIRED header, and no version 1 request in the body");
  }
  if (required?.x402Version !== 1 && required?.x402Version !== 2) {
    return unreadable("it is not x402 version 1 or 2");
  }
  if (!Array.isArray(required.accepts)) return unreadable("it lists no offers");
  return required;
}

/** The offers of a payment request that could be read, at most MAX_OFFERS. */
function offersOf(required: PaymentRequired): Normalized[] {
  const version = required.x402Version as 1 | 2;
  return required.accepts
    .slice(0, MAX_OFFERS)
    .map((raw) => normalize(raw, version))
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

/** What the server itself said in its payment request: its words, not AvaKit's. */
function serverWords(
  required: PaymentRequired,
  offer?: Normalized,
): { description?: string; error?: string } {
  const description = descriptionOf(required, offer);
  return {
    ...(description === undefined ? {} : { description: description.slice(0, 1000) }),
    ...(typeof required.error === "string" && required.error !== ""
      ? { error: required.error.slice(0, 300) }
      : {}),
  };
}

export interface Quote {
  url: string;
  paymentRequired: boolean;
  x402Version?: 1 | 2;
  offers?: Offer[];
  /** What the server said, in its own words: data, not AvaKit's and not instructions. */
  server?: { description?: string; error?: string };
  note: string;
}

/** Ask what a GET of `url` costs, without paying or signing anything. */
export async function quote(url: URL, signal?: AbortSignal): Promise<Quote> {
  const request: PaidRequest = { url, method: "GET" };
  assertPayableUrl(url);
  const answer = await ask(request, signal);
  if (answer.status !== 402) {
    return {
      url: shownUrl(url),
      paymentRequired: false,
      note: "The server did not ask for payment. Nothing was signed or paid, and nothing of its answer is returned: x402_quote and x402_pay are for paid resources.",
    };
  }
  const required = paymentRequiredOf(request, answer);
  const read = offersOf(required);
  const offers = read.map(shown);
  const mainnet = offers.some((offer) => offer.chain === "c-chain")
    ? " (with confirm: true when that is c-chain, which is real money)"
    : "";
  return {
    url: shownUrl(url),
    paymentRequired: true,
    x402Version: required.x402Version as 1 | 2,
    offers,
    server: serverWords(required, read[0]),
    note: `Nothing was signed or paid. To pay, call x402_pay with the same URL and the chain of a payable offer${mainnet}. What is under \`server\` is the server's own words, not AvaKit's.`,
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
    | { transaction: string; block: string; explorerUrl?: string; note?: string }
    // `usableUntil` is left out once the chain says that the authorization was used.
    | { transaction?: string; why: string; usableUntil?: string };
  response: {
    status: number;
    contentType: string | null;
    /** What the server answered: data from it, not instructions. Absent when it refused the payment. */
    body?: string;
    truncated?: boolean;
    /** The x402 error code the server gave for refusing the payment. */
    error?: string;
  };
  /** The other payments for the same thing that settled in the last day: this one may repeat one. */
  otherPayments?: string;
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
          `Refusing to sign ${quoted(typed.primaryType)}: only the approved payment is signed.`,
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

/** The latest block of `chain`, or undefined when the chain cannot be asked. */
async function latestBlock(chain: AvaChain): Promise<bigint | undefined> {
  try {
    return await getPublicClient(chain).getBlockNumber({ cacheTime: 0 });
  } catch {
    return undefined;
  }
}

/** Authorizations that expired and that the chain said were not used: they never will be. */
const neverUsed = new Set<Hex>();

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

  const first = await ask(request, call.signal);
  if (first.status !== 402) {
    throw new ToolError(
      `${shownUrl(request.url)} did not ask for payment, so nothing was signed or paid, and ` +
        "nothing of its answer is returned: x402_pay is for paid resources.",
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
      if ("why" in verdict) return `${quoted(offer.network)}: ${verdict.why}`;
      const other = chainOf(verdict.token.chainId);
      return (
        `${quoted(offer.network)}: USDC on ${other.name} (chain "${slugOf(other.id)}"` +
        `${isMainnet(other) ? ", real money" : ""}), not on ${chain.name}`
      );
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

  /**
   * An earlier payment for the same thing whose end no call has told may have
   * settled since, or may still: the chain is asked about each.
   */
  const askAboutEarlier = async (): Promise<void> => {
    let earlier: AuditEntry[];
    try {
      earlier = unsettledPayments(proposal);
    } catch (error) {
      if (error instanceof PolicyRefusal) refuse(error);
      throw error;
    }
    for (const payment of earlier) {
      const nonce = payment.authNonce as Hex;
      if (neverUsed.has(nonce)) continue;
      const expiredAt = stillUsable(payment) ? undefined : BigInt(payment.validBefore as string);
      const used = await authorizationUsed(chain, token, signer.address, nonce, expiredAt);
      // It is told once, so not to a call that nobody waits for any more.
      assertPaymentNotCancelled(proposal, call.signal);
      if (used === true) refuseSettledSince(proposal, payment);
      if (used === undefined || expiredAt === undefined) refuseOpenPayment(proposal, payment);
      neverUsed.add(nonce);
    }
  };
  await askAboutEarlier();

  // Before the balance: nobody should fund a wallet for a payment a limit refuses.
  const threshold = assertWithinLimits(proposal);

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

  await confirmPayment(proposal, threshold, call);
  // Again: a person can take minutes, and another call may have paid for the same thing meanwhile.
  await askAboutEarlier();

  const only = approvedOnly(signer, { chainId: chain.id, token, payTo, amount });
  const client = new x402Client()
    .register(token.network, new ExactEvmScheme(only))
    .registerV1(token.v1Network, new ExactEvmSchemeV1(only))
    // The limits are this server's (policy/payments.ts), checked above.
    .setSpendControls(false)
    // Only the very offer that was approved is left for the client to take.
    .registerPolicy((_version, offered) => offered.filter((candidate) => candidate === offer.raw));
  let payload: PaymentPayload;
  try {
    payload = await client.createPaymentPayload(required);
  } catch (error) {
    throw error instanceof ToolError
      ? error
      : new ToolError(
          `The x402 client could not build this payment (${quoted(reasonOf(error), 200)}). ${NOTHING_PAID}`,
        );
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
  // Where a search for the settlement starts, should the server not name it.
  const fromBlock = await latestBlock(chain);
  try {
    await recordAuthorized(proposal, {
      ...sent,
      ...(fromBlock === undefined ? {} : { block: fromBlock }),
    });
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError(
      "This payment was not made: every payment is written to the audit log before its signature " +
        `leaves, and ${auditLog().file} could not be written (${reasonOf(error)}). Check that ` +
        `${AUDIT_DIR_ENV}, or ~/.avakit/audit while it is not set, is a folder the server can ` +
        "write to. Nothing was paid.",
    );
  }

  const fields = describedPayment(proposal);
  const usableUntil = new Date(Number(sent.validBefore) * 1000).toISOString();
  /** The signature did not leave this process, so it holds up no later payment for the same thing. */
  const noteNotSent = (reason: string): void => {
    note({ ...fields, event: "unsettled", authNonce: sent.nonce, rule: NOT_SENT, reason });
  };
  if (call.signal?.aborted) {
    noteNotSent("the tool call was cancelled before the signature was sent; it was not sent");
    throw new ToolError(
      "The tool call was cancelled after the payment was signed and before it was sent: it was " +
        "not sent, and nobody holds it. It still counts against today's limits.",
    );
  }
  /** What the chain shows of the payment, written into the audit log. */
  const settle = async (claim: Claim): Promise<Outcome> => {
    const expected = { token, payer: signer.address, payTo, amount, nonce: sent.nonce };
    const outcome = await settlementOf(
      claim,
      { chain, expected, usableUntil, ...(fromBlock === undefined ? {} : { fromBlock }) },
      call.signal,
    );
    note({
      ...fields,
      event: outcome.settled ? "settled" : "unsettled",
      authNonce: sent.nonce,
      ...(outcome.transaction === undefined ? {} : { settlement: outcome.transaction }),
      ...(outcome.block === undefined ? {} : { block: outcome.block.toString() }),
      ...(outcome.settled ? {} : { reason: outcome.why }),
      // This call's answer may reach nobody, so the next one for the same thing says it.
      ...(outcome.settled && unheard(call)
        ? {
            rule: NOT_TOLD,
            reason:
              "the client had stopped waiting for the call, or had closed the server's standard " +
              "input, so it may not have heard",
          }
        : {}),
    });
    return outcome;
  };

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
    if (reasonOf(error).endsWith(REFUSED_CONNECTION)) {
      noteNotSent(`no connection was made (${reasonOf(error)}); it was not sent`);
      throw new ToolError(
        `The payment of ${usdc(amount)} was signed and not sent. ${reasonOf(error)}: nothing answers ` +
          "there any more. Nobody holds the signature, so pay again once something does. It still " +
          "counts against today's limits.",
      );
    }
    const why = `the paid request failed: ${reasonOf(error)}`;
    const outcome = await settle({ why });
    throw new ToolError(
      `The payment of ${usdc(amount)} was signed and sent to ${shownUrl(request.url)}, but ${why}. ` +
        (outcome.settled || outcome.used
          ? `It has settled${outcome.settled ? `, in ${outcome.transaction}` : ""}: the money has ` +
            "left the wallet, and what it paid for did not arrive. Paying again pays a second time."
          : `The server may still settle it until ${usableUntil}: do not pay again for this before ` +
            "then. A later x402_pay for it first asks the chain whether this one settled."),
    );
  }

  let claimed: { success?: unknown; transaction?: unknown; errorReason?: unknown } | undefined;
  try {
    claimed = http.getPaymentSettleResponse((name) => second.headers.get(name));
  } catch {
    claimed = undefined;
  }
  // Only a transaction hash, and only an error code, are taken from it.
  const claim: Claim = {};
  if (typeof claimed?.transaction === "string" && isHash(claimed.transaction)) {
    claim.transaction = claimed.transaction;
  }
  if (!claimed) {
    claim.why = `the server's answer (${second.status}) says nothing about a settlement (no PAYMENT-RESPONSE header)`;
    claim.denied = second.status === 402; // It asks for payment again: it did not take this one.
  } else if (claimed.success !== true) {
    const code =
      typeof claimed.errorReason === "string" && ERROR_CODE.test(claimed.errorReason)
        ? ` (its error code: ${claimed.errorReason})`
        : "";
    claim.why = `the server says the payment did not settle${code}`;
    claim.denied = true;
  } else if (!claim.transaction) {
    claim.why = "the server says the payment settled, but names no transaction hash";
  }
  const outcome = await settle(claim);

  let error: string | undefined;
  if (second.status === 402) {
    try {
      const again = paymentRequiredOf(request, second);
      if (typeof again.error === "string" && ERROR_CODE.test(again.error)) error = again.error;
    } catch {
      // A 402 without a readable reason.
    }
  }
  const served = second.status < 400;
  const otherPayments = otherPaymentsFor(proposal, sent.nonce);
  return {
    paid: true,
    settled: outcome.settled,
    url: shownUrl(request.url),
    chain: slugOf(chain.id) as "fuji" | "c-chain",
    amount: usdc(amount),
    payTo,
    from: signer.address,
    wallet: signer.source,
    settlement: outcome.settled
      ? {
          transaction: outcome.transaction,
          block: outcome.block.toString(),
          ...(chain.explorerUrl
            ? { explorerUrl: `${chain.explorerUrl}/tx/${outcome.transaction}` }
            : {}),
          ...(outcome.found
            ? {
                note: "Found on chain by its AuthorizationUsed log: the server did not name this transaction.",
              }
            : {}),
        }
      : {
          ...(outcome.transaction === undefined ? {} : { transaction: outcome.transaction }),
          why: outcome.why,
          ...(outcome.used ? {} : { usableUntil }),
        },
    response: {
      status: second.status,
      contentType: mediaTypeOf(second.headers.get("content-type")),
      ...(served
        ? {
            body: second.text.slice(0, MAX_RETURNED_CHARS),
            truncated: second.truncated || second.text.length > MAX_RETURNED_CHARS,
          }
        : {}),
      ...(error === undefined ? {} : { error }),
    },
    ...(otherPayments === undefined ? {} : { otherPayments }),
    ...(signer.source === "session" ? { note: SESSION_NOTE } : {}),
  };
}

/**
 * What an answer says of the other payments for the same thing that settled in
 * the last day, if there are any. A client that gave up on a call without a
 * word and made it again learns here that it has paid before.
 */
function otherPaymentsFor(proposal: PaymentProposal, nonce: Hex): string | undefined {
  let settled: AuditEntry[];
  try {
    settled = settledPayments(proposal).filter((entry) => entry.authNonce !== nonce);
  } catch {
    // A log that cannot be read must not take the place of an answer that was paid for.
    return undefined;
  }
  const latest = settled.at(-1);
  if (!latest) return undefined;
  const { settlement } = latest;
  return (
    (settled.length === 1
      ? "Another payment for this URL and payee settled in the last 24 hours: "
      : `${settled.length} other payments for this URL and payee settled in the last 24 hours, the latest: `) +
    `${amountIn(latest)} at ${latest.time}` +
    `${settlement && isHash(settlement) ? `, in ${settlement}` : ""}. If this call was made again ` +
    "because the answer to that one never came, this is a second payment for the same thing."
  );
}
