/**
 * Settling payments on this server, for X402_SETTLER_KEY: x402's own
 * facilitator, run in this process with that key's wallet. The wallet sends the
 * transaction that moves the USDC and pays its fee in AVAX.
 *
 * What a server that settles for itself has to take care of:
 *
 * - One payment at a time. A wallet numbers its transactions, and two sent at
 *   once would take the same number: one client would be turned away for
 *   nothing. The line is this process's, so run one instance of the app per key.
 * - No fee for a payment that cannot settle. Each is tried against the chain
 *   again right before it is sent, so one that was used in the meantime, or
 *   whose USDC is gone, is refused without a transaction.
 * - Nothing private in an answer. A failed request to the chain says which URL
 *   it went to, and that URL may hold an API key; x402 passes the text on in
 *   the PAYMENT-RESPONSE header. Here the client gets x402's error code, and
 *   the text goes to this server's log, with every URL cut down to its host.
 */

import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import type { Network, SupportedResponse } from "@x402/core/types";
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
  type Transport,
} from "viem";

/** What an error says, with every URL in it cut down to its host. */
export function withoutUrls(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/(https?:\/\/)(?:[^\s/@]*@)?([^\s/?#"']+)[^\s"']*/g, "$1$2");
}

export function ownFacilitator(options: {
  account: LocalAccount;
  chain: Chain;
  network: Network;
  transport: Transport;
}): FacilitatorClient {
  const { account, chain, network, transport } = options;
  const client = createWalletClient({
    account,
    chain,
    transport,
    // Avalanche makes a block every second or two; look for a receipt that often.
    pollingInterval: 1_000,
  }).extend(publicActions);

  /** The number after that of the last transaction a node took. */
  let next = 0;

  /**
   * Sends one transaction and returns its hash. It is signed before it is sent,
   * so the hash is known even when a node's answer is lost and the next try is
   * told that the transaction is already known.
   */
  async function send(to: Hex, data: Hex): Promise<Hash> {
    try {
      const { address } = account;
      const counted = await client.getTransactionCount({ address, blockTag: "pending" });
      // A node that is a block behind still counts without the last one.
      const nonce = Math.max(counted, next);
      const request = await client.prepareTransactionRequest({ account, chain, to, data, nonce });
      const serializedTransaction = await account.signTransaction(request as never);
      try {
        await client.sendRawTransaction({ serializedTransaction });
      } catch (error) {
        if (!/already known|already imported/i.test(String(error))) throw error;
      }
      next = nonce + 1;
      return keccak256(serializedTransaction);
    } catch (error) {
      const avax = await client
        .getBalance({ address: account.address })
        .then(formatEther, () => "an unknown amount of");
      console.error(
        `[x402] The settling transaction was not sent. ${account.address} holds ${avax} AVAX for fees.\n${withoutUrls(error)}`,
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
    waitForTransactionReceipt: async ({ hash }) => {
      try {
        return await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
      } catch (error) {
        next = 0; // It may have been dropped: go by the node's count again.
        throw error;
      }
    },
  });
  const local = new x402Facilitator();
  registerExactEvmScheme(local, { signer, networks: network, simulateInSettle: true });

  /** The payment that is being settled, and those that wait for it. */
  let line: Promise<unknown> = Promise.resolve();

  return {
    async verify(payload, requirements) {
      try {
        const { invalidMessage, ...result } = await local.verify(payload, requirements);
        return result;
      } catch (error) {
        console.error(`[x402] A payment could not be checked.\n${withoutUrls(error)}`);
        return { isValid: false, invalidReason: "unexpected_verify_error" };
      }
    },
    settle(payload, requirements) {
      const settled = line.then(async () => {
        try {
          const { errorMessage, ...result } = await local.settle(payload, requirements);
          if (!result.success) {
            console.error(
              `[x402] A payment did not settle: ${result.errorReason}\n${withoutUrls(errorMessage ?? "")}`,
            );
          }
          return result;
        } catch (error) {
          console.error(`[x402] A payment did not settle.\n${withoutUrls(error)}`);
          return { success: false, errorReason: "unexpected_settle_error", transaction: "", network };
        }
      });
      line = settled;
      return settled;
    },
    getSupported: async () => local.getSupported() as SupportedResponse,
  };
}
