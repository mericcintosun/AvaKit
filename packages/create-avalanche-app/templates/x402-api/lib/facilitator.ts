/**
 * Who checks payments and settles them: a facilitator over HTTP, or, with
 * X402_SETTLER_KEY, this server. Either way, what the facilitator or the chain
 * says about a payment that fails is written to this server's log. A payment for
 * another price or payee than the current one never gets here: x402 refuses it
 * by itself, and only the client is told.
 *
 * Settling here is x402's own facilitator, run in this process with that key's
 * wallet. The wallet sends the transaction that moves the USDC and pays its fee
 * in AVAX. What a server that settles for itself has to take care of:
 *
 * - One payment at a time. A wallet numbers its transactions, and two sent at
 *   once would take the same number: one client would be turned away for
 *   nothing. The line is this process's, so run one instance of the app per key.
 * - No fee for a payment that cannot settle. Each is tried against the chain
 *   again right before it is sent, so one that was used in the meantime, or
 *   whose USDC is gone, is refused without a transaction.
 * - No "it failed" about a payment that went through. A node can take the
 *   transaction and its answer be lost on the way, so the chain is asked before
 *   the client is told anything.
 * - No request without an end. A node that is asked too often can say "again in
 *   five minutes", and viem waits for as long as it says: one such answer would
 *   hold up every payment in the line.
 * - Nothing private in an answer. A failed request to the chain says which URL
 *   it went to, and that URL may hold an API key; x402 passes the text on in
 *   the PAYMENT-RESPONSE header. Here the client gets x402's error code, and
 *   the text goes to this server's log, with every URL cut down to its host.
 */

import { x402Facilitator } from "@x402/core/facilitator";
import {
  type FacilitatorClient,
  FacilitatorResponseError,
  HTTPFacilitatorClient,
} from "@x402/core/server";
import {
  type Network,
  SettleError,
  type SettleResponse,
  type SupportedResponse,
  VerifyError,
} from "@x402/core/types";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/facilitator";
import {
  type Chain,
  concatHex,
  createWalletClient,
  encodeFunctionData,
  formatEther,
  type Hash,
  type Hex,
  keccak256,
  type LocalAccount,
  publicActions,
  TransactionNotFoundError,
  type Transport,
} from "viem";

/**
 * What an error says, for the log. Every URL is cut down to its host: it may
 * hold an API key. A client's own words can be in it, so control characters are
 * left out and further lines are indented: none passes for a line of this server's.
 */
export function forLog(error: unknown): string {
  let text = error instanceof Error ? error.message : String(error);
  // "fetch failed" does not say why. Its cause has a code that does: ENOTFOUND, for example.
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  if (typeof cause?.code === "string") text += ` (${cause.code})`;
  return text
    .replace(/[^\P{Cc}\n]/gu, "")
    .replace(/(https?:\/\/)(?:[^\s/?#]*@)?([^\s/?#"']+)[^\s"']*/gi, "$1$2")
    .replace(/\n/g, "\n  ");
}

/** Writes what went wrong to this server's log, and why. */
export function report(what: string, why?: unknown): void {
  console.error(`[x402] ${[what, why].filter(Boolean).map(forLog).join("\n  ")}`);
}

function reportUnsettled({ errorReason, errorMessage, transaction }: SettleResponse): void {
  const what =
    errorReason === "settlement_pending"
      ? `A payment has not been seen to settle yet, in transaction ${transaction}`
      : `A payment did not settle: ${errorReason}`;
  report(what, errorMessage);
}

/**
 * A facilitator over HTTP. When it gives no answer that can be used, the client
 * gets a 502 with these words (`withX402` makes one of a FacilitatorResponseError)
 * and not a bare 500, or a 402 that reads as a refusal: a payment whose
 * settlement got no answer may have settled all the same.
 */
export function httpFacilitator(url: string, network: Network): FacilitatorClient {
  const client = new HTTPFacilitatorClient({ url });
  const name = `The facilitator (${new URL(url).host})`;

  async function answerTo<T>(request: Promise<T>, without: string): Promise<T> {
    try {
      return await request;
    } catch (error) {
      report(`${name} did not do what it was asked.`, error);
      // These two are answers: it refused, and says why.
      if (error instanceof VerifyError || error instanceof SettleError) throw error;
      throw new FacilitatorResponseError(`${name} ${without}`);
    }
  }

  return {
    async verify(payload, requirements) {
      const result = await answerTo(
        client.verify(payload, requirements),
        "could not check the payment. Nobody was charged.",
      );
      if (!result.isValid) report(`A payment was refused: ${result.invalidReason}`, result.invalidMessage);
      return result;
    },
    async settle(payload, requirements) {
      const result = await answerTo(
        client.settle(payload, requirements),
        "did not say whether the payment settled. It may have: check the chain before you pay again.",
      );
      if (!result.success) reportUnsettled(result);
      return result;
    },
    async getSupported() {
      const supported = await answerTo(
        client.getSupported(),
        "cannot be used right now. Nobody was charged.",
      );
      const settlesHere = supported.kinds.some(
        (kind) => kind.x402Version === 2 && kind.scheme === "exact" && kind.network === network,
      );
      // Said here, because x402 itself ends the whole server over it, free pages included.
      if (!settlesHere) {
        const problem = `${name} does not settle payments on this app's chain (${network}).`;
        report(`${problem} Name another one in X402_FACILITATOR_URL.`);
        throw new FacilitatorResponseError(`${problem} Nobody was charged.`);
      }
      return supported;
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks once a second until there is an answer. When the time is up, the last error stands. */
async function keepAsking<T>(ask: () => Promise<T>, ms: number): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await ask();
    } catch (error) {
      if (Date.now() >= until) throw error;
      await sleep(1_000);
    }
  }
}

/** The most one request to the chain may take: enough to try both of AvaKit's endpoints. */
const REQUEST_MS = 25_000;

/** The transport, with an end to each of its requests, viem's waiting and retrying included. */
function withAnEnd(transport: Transport): Transport {
  return (parameters) => {
    const made = transport(parameters);
    const request = async (...[args, options]: Parameters<typeof made.request>) => {
      const end = new AbortController();
      const late = new Error(`The chain gave no answer in ${REQUEST_MS / 1_000} seconds.`);
      const timer = setTimeout(() => end.abort(late), REQUEST_MS);
      try {
        return await made.request(args, { ...options, signal: end.signal });
      } finally {
        clearTimeout(timer);
      }
    };
    return { ...made, request: request as typeof made.request };
  };
}

export function ownFacilitator(options: {
  account: LocalAccount;
  chain: Chain;
  network: Network;
  transport: Transport;
}): FacilitatorClient {
  const { account, chain, network } = options;
  const transport = withAnEnd(options.transport);
  const client = createWalletClient({ account, chain, transport }).extend(publicActions);

  /** The number after that of the last transaction a node took. */
  let next = 0;

  /**
   * Whether a transaction may be on its way although sending it failed. Only a
   * node can say no, by not knowing it some seconds later: when none answers, it may.
   */
  const mayBeUnderWay = (hash: Hash): Promise<boolean> =>
    keepAsking(() => client.getTransaction({ hash }), 5_000).then(
      () => true,
      (error) => !(error instanceof TransactionNotFoundError),
    );

  /**
   * Sends one transaction and returns its hash. It is signed before it is sent,
   * so the hash is known even when a node takes it and its answer is lost.
   */
  async function send(to: Hex, data: Hex): Promise<Hash> {
    try {
      const { address } = account;
      const counted = await client.getTransactionCount({ address, blockTag: "pending" });
      // A node that is a block behind still counts without the last one.
      const nonce = Math.max(counted, next);
      const request = await client.prepareTransactionRequest({ account, chain, to, data, nonce });
      const serializedTransaction = await account.signTransaction(request as never);
      const hash = keccak256(serializedTransaction);
      try {
        await client.sendRawTransaction({ serializedTransaction });
      } catch (error) {
        // Whatever it says: "nonce too low" is also what a node says to a transaction it has mined.
        const known = /already known|already imported/i.test(String(error));
        if (!known && !(await mayBeUnderWay(hash))) throw error;
      }
      next = nonce + 1;
      return hash;
    } catch (error) {
      const avax = await client
        .getBalance({ address: account.address })
        .then(formatEther, () => "an unknown amount of");
      report(
        `The settling transaction was not sent. ${account.address} holds ${avax} AVAX for fees.`,
        error,
      );
      // Not in the node's words: x402 would take "insufficient funds" for the client's USDC.
      throw new Error("The settling transaction was not sent.");
    }
  }

  // What the facilitator needs of a wallet: read, check a signature, send, wait.
  const signer = toFacilitatorEvmSigner({
    address: account.address,
    getCode: (args) => client.getCode(args),
    readContract: (args) => client.readContract({ ...args, args: args.args ?? [] } as never),
    verifyTypedData: (args) => client.verifyTypedData(args as never),
    writeContract: ({ address, abi, functionName, args, dataSuffix }) => {
      const data = encodeFunctionData({ abi, functionName, args } as never) as Hex;
      return send(address, dataSuffix ? concatHex([data, dataSuffix]) : data);
    },
    sendTransaction: ({ to, data }) => send(to, data),
    // Not viem's own wait: that one ends at the first request a node fails.
    waitForTransactionReceipt: ({ hash }) =>
      keepAsking(() => client.getTransactionReceipt({ hash }), 60_000).catch((error) => {
        next = 0; // It may have been dropped: go by the node's count again.
        throw error;
      }),
  });
  const local = new x402Facilitator();
  registerExactEvmScheme(local, { signer, networks: network, simulateInSettle: true });

  /** The payment that is being settled, and those that wait for it. */
  let line: Promise<unknown> = Promise.resolve();

  return {
    async verify(payload, requirements) {
      try {
        const { invalidMessage, ...result } = await local.verify(payload, requirements);
        if (!result.isValid) report(`A payment was refused: ${result.invalidReason}`, invalidMessage);
        return result;
      } catch (error) {
        report("A payment could not be checked.", error);
        return { isValid: false, invalidReason: "unexpected_verify_error" };
      }
    },
    settle(payload, requirements) {
      const settled = line.then(async () => {
        try {
          const { errorMessage, ...result } = await local.settle(payload, requirements);
          if (!result.success) reportUnsettled({ ...result, errorMessage });
          return result;
        } catch (error) {
          report("A payment did not settle.", error);
          return { success: false, errorReason: "unexpected_settle_error", transaction: "", network };
        }
      });
      line = settled;
      return settled;
    },
    getSupported: async () => local.getSupported() as SupportedResponse,
  };
}
