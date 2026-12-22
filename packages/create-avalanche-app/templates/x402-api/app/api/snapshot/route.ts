/**
 * The paid route: a snapshot of the chain's latest block, for $0.001 in USDC
 * (X402_PRICE). Replace `snapshot` with what your API sells; keep the rest.
 *
 * `withX402` answers a request without a payment with 402 and the price, and
 * one with a payment by running `snapshot` and then settling the payment, only
 * when `snapshot` answered with a status below 400: a client is not charged for
 * an error.
 */

import { withX402 } from "@x402/next";
import { type NextRequest, NextResponse } from "next/server";
import { formatGwei } from "viem";
import { withoutUrls } from "@/lib/facilitator";
import {
  CHAIN,
  MAX_TIMEOUT_SECONDS,
  NETWORK,
  publicClient,
  resourceServer,
  settings,
} from "@/lib/x402";

export const dynamic = "force-dynamic";

/** What a paying client gets, or an error status, for which it is not charged. */
async function snapshot(_request: NextRequest): Promise<NextResponse> {
  try {
    const client = publicClient();
    const [chainId, block] = await Promise.all([client.getChainId(), client.getBlock()]);
    if (chainId !== CHAIN.id) {
      throw new Error(`X402_RPC_URL serves chain ${chainId}, not ${CHAIN.name} (${CHAIN.id}).`);
    }
    return NextResponse.json({
      chain: CHAIN.name,
      chainId: CHAIN.id,
      block: block.number.toString(),
      time: new Date(Number(block.timestamp) * 1000).toISOString(),
      baseFeeGwei: block.baseFeePerGas === null ? null : formatGwei(block.baseFeePerGas),
      transactions: block.transactions.length,
    });
  } catch (error) {
    console.error(`[x402] The chain could not be read, and nobody was charged.\n${withoutUrls(error)}`);
    return NextResponse.json(
      { error: "The chain could not be read. This request was not charged." },
      { status: 502 },
    );
  }
}

let paid: ((request: NextRequest) => Promise<NextResponse>) | undefined;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const current = settings();
  if (current.problems.length > 0 || !current.payTo) {
    return NextResponse.json(
      { error: "This paid API is not set up yet.", problems: current.problems },
      { status: 503 },
    );
  }
  paid ??= withX402(
    snapshot,
    {
      accepts: {
        scheme: "exact",
        price: current.price,
        network: NETWORK,
        payTo: current.payTo,
        maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
      },
      description: `The latest block on ${CHAIN.name}: its number, time, base fee and transaction count.`,
      mimeType: "application/json",
    },
    resourceServer(),
  );
  return paid(request);
}
