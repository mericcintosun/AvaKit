import type { EIP1193Provider, Hex } from "viem";
import { numberToHex, verifyMessage, verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AvaChain, cChain, defineChain, fuji } from "../chains.js";
import { getWalletClient } from "../clients.js";
import { WalletConnectionError } from "../errors.js";
import { stubRpc } from "../testing/rpc.js";
import { burnerAdapter } from "./burner.js";

// EIP-712 typed data is how an app asks for a token allowance or a payment
// without a transaction. The signature works for whoever holds it, on the chain
// its domain names, and on every chain when the domain names none. So the
// burner holds typed data to the rule its transactions follow: it signs for the
// chain the wallet is on, or not at all.

// A well-known throwaway test key (Hardhat/anvil account #0). Never real funds.
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const TEST_ADDRESS = privateKeyToAccount(TEST_KEY).address;

const otherTestnet = defineChain({
  id: 43113001,
  name: "Other Testnet",
  rpcUrl: "https://rpc.other-testnet.example",
  explorerUrl: "https://explorer.other-testnet.example",
  nativeCurrency: { name: "Test", symbol: "TST", decimals: 18 },
  testnet: true,
});

const DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

/** What a USDC payment asks a wallet to sign (EIP-3009), with `chainId` as the app wrote it. */
function payment(chainId: unknown) {
  return {
    domain: {
      name: "USD Coin",
      version: "2",
      chainId,
      verifyingContract: "0x00000000000000000000000000000000000c0fee",
    },
    types: {
      EIP712Domain: DOMAIN_TYPE,
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: TEST_ADDRESS,
      to: "0x000000000000000000000000000000000000dEaD",
      value: "1000000",
      validAfter: "0",
      validBefore: "1900000000",
      nonce: `0x${"11".repeat(32)}`,
    },
  };
}

async function connect(chain: AvaChain = fuji) {
  const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain });
  const { provider } = await adapter.connect();
  return { adapter, provider };
}

function sign(provider: EIP1193Provider, typedData: unknown, method = "eth_signTypedData_v4") {
  return provider.request({
    method,
    params: [TEST_ADDRESS, JSON.stringify(typedData)],
  } as never) as Promise<Hex>;
}

/** Whether `signature` is the burner's, over the payment on chain `chainId` and no other. */
function isPaymentOn(chainId: number, signature: Hex) {
  return verifyTypedData({ address: TEST_ADDRESS, ...payment(chainId), signature } as never);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("burner typed data", () => {
  // viem sends a number, ethers v5 a decimal string and ethers v6 a hex string.
  it.each([
    ["a number", fuji.id],
    ["a decimal string", "43113"],
    ["a hex string", "0xa869"],
  ])("signs for the chain it is on when the app writes the id as %s", async (_form, chainId) => {
    const { provider } = await connect();

    for (const method of ["eth_signTypedData_v4", "eth_signTypedData"]) {
      const signature = await sign(provider, payment(chainId), method);
      expect(await isPaymentOn(fuji.id, signature)).toBe(true);
      expect(await isPaymentOn(cChain.id, signature)).toBe(false);
    }
  });

  // Before viem 2.57.20 a chainId written as a string was left out of what is
  // signed here, so the signature would have held on every chain.
  it.each([
    ["a number", fuji.id],
    ["a decimal string", "43113"],
    ["a hex string", "0xa869"],
  ])("signs data that lists no EIP712Domain type, with the id as %s", async (_form, chainId) => {
    const { provider } = await connect();
    const data = payment(chainId);
    const { EIP712Domain: _implied, ...types } = data.types;

    expect(await isPaymentOn(fuji.id, await sign(provider, { ...data, types }))).toBe(true);
  });

  it.each([
    ["a number", cChain.id],
    ["a decimal string", "43114"],
    ["a hex string", "0xa86a"],
  ])("refuses a mainnet payment when the app writes the id as %s", async (_form, chainId) => {
    const { provider } = await connect();

    for (const method of ["eth_signTypedData_v4", "eth_signTypedData"]) {
      const signed = sign(provider, payment(chainId), method);

      await expect(signed).rejects.toBeInstanceOf(WalletConnectionError);
      await expect(signed).rejects.toThrow(
        "Nothing was signed or sent: the typed data to sign is for chain 43114, which is a " +
          "mainnet. The temporary (burner) wallet is testnet-only. Connect a real wallet " +
          "(injected / social) to use mainnet.",
      );
    }
  });

  // Only C-Chain's id is known to be a mainnet's, so for any other chain the
  // refusal has to be right whichever it is. 8453 is Base, a mainnet.
  it.each([
    otherTestnet.id,
    8453,
  ])("refuses data for chain %i and names both chains", async (id) => {
    const { provider } = await connect();

    const signed = sign(provider, payment(id));

    await expect(signed).rejects.toBeInstanceOf(WalletConnectionError);
    await expect(signed).rejects.toThrow(
      `Nothing was signed or sent: the typed data to sign is for chain ${id}, but the temporary ` +
        "(burner) wallet is on Avalanche Fuji (chain 43113) and signs only for the chain it is " +
        `on. If chain ${id} is a testnet, move the wallet to it with ensureChain(provider, chain) ` +
        "first; for a mainnet, connect a real wallet (injected / social). If your app makes this " +
        "data and means Avalanche Fuji, set the domain's chainId to 43113.",
    );
  });

  it("follows the wallet to the chain it switched to", async () => {
    const { adapter, provider } = await connect();

    await adapter.switchChain?.(otherTestnet);

    const signature = await sign(provider, payment(otherTestnet.id));
    expect(await isPaymentOn(otherTestnet.id, signature)).toBe(true);
    await expect(sign(provider, payment(fuji.id))).rejects.toThrow(
      /is for chain 43113, but .* is on Other Testnet \(chain 43113001\)/,
    );
  });

  // A store that merges updates in place (Solid's setStore, Pinia's $patch)
  // writes the new chain into the very object the wallet was given. That is not
  // a switch: the wallet stays on the chain it took, which passed its check.
  describe("when the app changes its chain definition in place", () => {
    it("stays on the chain it connected on", async () => {
      const definition = { ...fuji };
      const { provider } = await connect(definition);

      Object.assign(definition, cChain);

      expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));
      await expect(sign(provider, payment(cChain.id))).rejects.toThrow(/which is a mainnet/);
      expect(await isPaymentOn(fuji.id, await sign(provider, payment(fuji.id)))).toBe(true);
    });

    it("stays on the chain it switched to", async () => {
      const definition = { ...otherTestnet };
      const { adapter, provider } = await connect();
      await adapter.switchChain?.(definition);

      Object.assign(definition, cChain);

      expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(otherTestnet.id));
      await expect(sign(provider, payment(cChain.id))).rejects.toThrow(/which is a mainnet/);
      const signature = await sign(provider, payment(otherTestnet.id));
      expect(await isPaymentOn(otherTestnet.id, signature)).toBe(true);
    });
  });

  // The copy is taken before the testnet check, so what was checked is what the
  // wallet keeps, also when the definition answers differently the next time.
  describe("when the definition's id is not a plain number", () => {
    async function staysOnFuji(provider: EIP1193Provider) {
      expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));
      await expect(sign(provider, payment(cChain.id))).rejects.toThrow(/which is a mainnet/);
      expect(await isPaymentOn(fuji.id, await sign(provider, payment(fuji.id)))).toBe(true);
    }

    it("keeps the id that passed the check when a getter then gives another", async () => {
      let reads = 0;
      const definition: AvaChain = {
        ...fuji,
        get id() {
          reads += 1;
          return reads === 1 ? fuji.id : cChain.id;
        },
      };

      await staysOnFuji((await connect(definition)).provider);
    });

    it("keeps the id a live value had when the wallet took it", async () => {
      let current = fuji.id;
      const live = { valueOf: () => current } as unknown as number;
      const { provider } = await connect({ ...fuji, id: live });

      current = cChain.id;

      await staysOnFuji(provider);
    });
  });

  // The wallet keeps a copy of its definition. A copy of an object's own fields
  // alone would lose the id here, where it comes from a getter or a prototype.
  it.each([
    [
      "a class instance",
      new (class {
        get id() {
          return fuji.id;
        }
        name = fuji.name;
        rpcUrl = fuji.rpcUrl;
        explorerUrl = fuji.explorerUrl;
        nativeCurrency = fuji.nativeCurrency;
        testnet = fuji.testnet;
      })(),
    ],
    ["built on another definition", Object.create(fuji, { name: { value: "Mine" } }) as AvaChain],
  ])("signs on a definition that is %s", async (_kind, definition) => {
    const { provider } = await connect(definition);

    expect(await isPaymentOn(fuji.id, await sign(provider, payment(fuji.id)))).toBe(true);
  });

  // Each of these would hold on every chain, or on none that can be told from
  // the request, whatever the rest of the domain says.
  describe("refuses data whose signature would cover no chain id", () => {
    const fujiPayment = payment(fuji.id);
    const { chainId: _chainId, ...domainWithoutChain } = fujiPayment.domain;
    const withDomain = (domain: unknown) => ({ ...fujiPayment, domain });
    const withDomainType = (EIP712Domain: unknown) => ({
      ...fujiPayment,
      types: { ...fujiPayment.types, EIP712Domain },
    });

    it.each<[string, unknown]>([
      ["the domain leaves chainId out", withDomain(domainWithoutChain)],
      [
        "neither the domain nor its type has chainId, as viem and ethers send it",
        {
          ...withDomainType(DOMAIN_TYPE.filter((field) => field.name !== "chainId")),
          domain: domainWithoutChain,
        },
      ],
      [
        "the domain leaves chainId out and no EIP712Domain type is listed",
        { ...withDomainType(undefined), domain: domainWithoutChain },
      ],
      ["there is no domain", withDomain(undefined)],
      ["the domain is null", withDomain(null)],
      ["chainId is null", payment(null)],
      ["chainId is not a number", payment("fuji")],
      ["chainId is not a whole number", payment(43113.5)],
      [
        "the EIP712Domain type leaves chainId out, though the domain has it",
        withDomainType(DOMAIN_TYPE.filter((field) => field.name !== "chainId")),
      ],
      [
        "the EIP712Domain type makes chainId something other than a uint256",
        withDomainType(
          DOMAIN_TYPE.map((field) =>
            field.name === "chainId" ? { ...field, type: "string" } : field,
          ),
        ),
      ],
      ["the EIP712Domain type is empty", withDomainType([])],
      ["the EIP712Domain type is null", withDomainType(null)],
      ["the request is not an object", null],
    ])("%s", async (_why, data) => {
      const { provider } = await connect();

      const signed = sign(provider, data);

      await expect(signed).rejects.toBeInstanceOf(WalletConnectionError);
      await expect(signed).rejects.toThrow(
        "Nothing was signed or sent: the typed data to sign names no chain, so its signature " +
          "would be valid on every chain, mainnets included. Connect a real wallet (injected / " +
          "social) to sign it as it is. If your app makes this data, the temporary (burner) " +
          "wallet signs it for Avalanche Fuji once its domain has chainId 43113, listed as a " +
          "uint256 in the EIP712Domain type if the data has that type.",
      );
    });
  });

  // An app signs through a viem wallet client, which wraps what a wallet throws.
  // `humanizeError` (@avakit/react) looks for the refusal in the cause chain.
  it("leaves the refusal in the error an app gets from viem", async () => {
    const { provider } = await connect();
    const wallet = getWalletClient(fuji, provider);

    const error = await wallet
      .signTypedData({ account: TEST_ADDRESS, ...payment(cChain.id) } as never)
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );

    const causes: unknown[] = [];
    for (let link = error; link instanceof Error && causes.length < 10; link = link.cause) {
      causes.push(link.name);
    }
    expect(causes).toContain("WalletConnectionError");
  });

  it("asks no node, and still signs a plain message, which names no chain", async () => {
    const calls = stubRpc({});
    const { provider } = await connect();

    await sign(provider, payment(fuji.id));
    await expect(sign(provider, payment(cChain.id))).rejects.toThrow(/which is a mainnet/);
    const signature = (await provider.request({
      method: "personal_sign",
      params: ["0xdeadbeef", TEST_ADDRESS],
    })) as Hex;

    expect(
      await verifyMessage({ address: TEST_ADDRESS, message: { raw: "0xdeadbeef" }, signature }),
    ).toBe(true);
    expect(calls).toEqual([]);
  });
});
