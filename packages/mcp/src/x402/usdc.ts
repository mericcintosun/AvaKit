/**
 * The one token the x402 tools pay with: Circle's USDC, on Avalanche Fuji and
 * the Avalanche C-Chain.
 *
 * Written out here rather than taken from what a server asks for, because a
 * server names the token it wants paid in and the EIP-712 domain to sign it
 * under, and either could be anything. A payment is only signed for a token
 * in this table, under the domain in this table. The values were read from the
 * contracts themselves (name(), version(), decimals()) and agree with the
 * default assets of the x402 SDK, which a test checks.
 */

import { cChain, fuji } from "@avakit/core";
import { type Address, formatUnits, getAddress } from "viem";
import { USDC_DECIMALS } from "../policy/settings.js";

/**
 * The longest a payment's signature may stay usable. A server names the time
 * (its `maxTimeoutSeconds`), and until then anyone holding the signature can
 * settle it, so one that asks for longer than an hour is not paid.
 */
export const MAX_AUTHORIZATION_SECONDS = 3600;

export interface Usdc {
  chainId: number;
  /** The token contract: what the authorization's EIP-712 domain names as verifying contract. */
  address: Address;
  /** The EIP-712 domain's name and version, as the contract has them. */
  name: string;
  version: string;
  /** The network as x402 version 2 names it (CAIP-2). */
  network: `eip155:${number}`;
  /** The network as x402 version 1 named it. */
  v1Network: string;
}

export const USDC: Readonly<Record<number, Usdc>> = {
  [fuji.id]: {
    chainId: fuji.id,
    address: getAddress("0x5425890298aed601595a70AB815c96711a31Bc65"),
    name: "USD Coin",
    version: "2",
    network: `eip155:${fuji.id}`,
    v1Network: "avalanche-fuji",
  },
  [cChain.id]: {
    chainId: cChain.id,
    address: getAddress("0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"),
    name: "USD Coin",
    version: "2",
    network: `eip155:${cChain.id}`,
    v1Network: "avalanche",
  },
};

/** USDC on `chainId`, or undefined where the tools do not pay. */
export function usdcOn(chainId: number): Usdc | undefined {
  return USDC[chainId];
}

/** What version `version` of x402 calls the network of `usdc`. */
export function networkName(usdc: Usdc, version: 1 | 2): string {
  return version === 2 ? usdc.network : usdc.v1Network;
}

/**
 * The chain id an x402 network name stands for, if it is one of ours. Only the
 * name the protocol version of the offer uses counts: the x402 client pays no other.
 */
export function chainIdOfNetwork(network: string, version: 1 | 2): number | undefined {
  return Object.values(USDC).find((usdc) => network === networkName(usdc, version))?.chainId;
}

/** Millionths of a USDC as a person reads them: "0.01 USDC". */
export function usdc(amount: bigint): string {
  return `${formatUnits(amount, USDC_DECIMALS)} USDC`;
}
