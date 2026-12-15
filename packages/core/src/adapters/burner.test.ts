import type { EIP1193Provider, Hex } from "viem";
import {
  numberToHex,
  parseTransaction,
  recoverTransactionAddress,
  verifyMessage,
  verifyTypedData,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AvaChain, cChain, defineChain, fuji, rpcEndpoints } from "../chains.js";
import { getWalletClient } from "../clients.js";
import { WalletConnectionError } from "../errors.js";
import { ensureChain } from "../network.js";
import { RpcEndpointsError } from "../rpc-failover.js";
import { cutOff, endpoint, type RpcCall, type RpcHandlers, stubRpc } from "../testing/rpc.js";
import { burnerAdapter, clearBurner } from "./burner.js";

// A well-known throwaway test key (Hardhat/anvil account #0). Never real funds.
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const TEST_ADDRESS = privateKeyToAccount(TEST_KEY).address;

// A second testnet, so chain-switch tests never touch mainnet (the burner is
// testnet-only and refuses mainnet — see the enforcement tests below).
const otherTestnet = defineChain({
  id: 43113001,
  name: "Other Testnet",
  rpcUrl: "https://rpc.other-testnet.example",
  explorerUrl: "https://explorer.other-testnet.example",
  nativeCurrency: { name: "Test", symbol: "TST", decimals: 18 },
  testnet: true,
});

// Fuji with its primary RPC URL only, the way every chain with a single
// endpoint is defined. The tests that use it hold the burner to what it does
// with one endpoint, which is what it did before chains had fallbacks.
const fujiOneRpc = defineChain({ ...fuji, rpcUrls: [fuji.rpcUrl] });

// Fuji's own endpoints: Ava Labs' API first, then PublicNode.
const [FUJI_PRIMARY = "", FUJI_FALLBACK = ""] = rpcEndpoints(fuji).map(endpoint);

/** In-memory localStorage mock for the persistence tests. */
function mockStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
    _store: store,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("burnerAdapter", () => {
  it("is always available (no keys or extension needed)", () => {
    expect(burnerAdapter({ persist: false }).isAvailable()).toBe(true);
  });

  it("connects with a supplied key and exposes that account", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false });
    const { address, provider } = await adapter.connect();
    expect(address).toBe(TEST_ADDRESS);
    const accounts = await provider.request({ method: "eth_accounts" });
    expect(accounts).toEqual([TEST_ADDRESS]);
    expect(adapter.getProvider()).toBe(provider);
  });

  it("reports the initial chain id and follows switchChain", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
    const { provider } = await adapter.connect();
    expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));

    await adapter.switchChain?.(otherTestnet);
    expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(otherTestnet.id));
  });

  it("signs messages locally with the burner key", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false });
    const { provider } = await adapter.connect();
    const sig = (await provider.request({
      method: "personal_sign",
      params: ["0xdeadbeef", TEST_ADDRESS],
    })) as string;
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
  });

  // The route an app takes through viem: the wallet client serialises the
  // request and asks the wallet for personal_sign / eth_signTypedData_v4.
  it("signs messages and EIP-712 typed data that verify against the burner address", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false });
    const { address, provider } = await adapter.connect();
    const wallet = getWalletClient(fuji, provider);
    const typedData = {
      domain: { name: "AvaKit", version: "1", chainId: fuji.id },
      types: {
        Greeting: [
          { name: "text", type: "string" },
          { name: "nonce", type: "uint256" },
        ],
      },
      primaryType: "Greeting",
      message: { text: "gm", nonce: 7n },
    } as const;

    const messageSignature = await wallet.signMessage({ account: address, message: "gm" });
    const typedSignature = await wallet.signTypedData({ account: address, ...typedData });

    expect(await verifyMessage({ address, message: "gm", signature: messageSignature })).toBe(true);
    expect(await verifyTypedData({ address, ...typedData, signature: typedSignature })).toBe(true);
  });

  it("emits chainChanged to EIP-1193 listeners on switch", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false });
    const { provider } = await adapter.connect();
    const seen: unknown[] = [];
    (provider as EIP1193Provider).on("chainChanged", (id) => seen.push(id));
    await adapter.switchChain?.(otherTestnet);
    expect(seen).toEqual([numberToHex(otherTestnet.id)]);
  });

  it("announces the chain it is on to every listener, whatever one does to the definition", async () => {
    const definition = { ...otherTestnet };
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
    const { provider } = await adapter.connect();
    const heard: unknown[] = [];
    (provider as EIP1193Provider).on("chainChanged", () => Object.assign(definition, fuji));
    (provider as EIP1193Provider).on("chainChanged", (id) => heard.push(id));

    await adapter.switchChain?.(definition);

    expect(heard).toEqual([numberToHex(otherTestnet.id)]);
    expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(otherTestnet.id));
  });

  it("refuses to connect on mainnet (testnet-only key)", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: cChain });
    await expect(adapter.connect()).rejects.toThrow(/testnet-only/);
  });

  // `{ ...fuji }` brings `testnet: true` along, and an id from the environment is
  // a string.
  it("refuses C-Chain when its id is a string and the definition says testnet: true", async () => {
    const chain = { ...fuji, id: "43114" as unknown as number, rpcUrl: cChain.rpcUrl };
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain });
    // The name is still Fuji's, so the refusal has to name the id as well.
    await expect(adapter.connect()).rejects.toThrow(
      "The temporary (burner) wallet is testnet-only and cannot connect on Avalanche Fuji " +
        "(chain 43114). Connect a real wallet (injected / social) to use mainnet.",
    );
    await expect(adapter.switchChain?.(chain)).rejects.toThrow(
      /testnet-only and cannot switch to Avalanche Fuji \(chain 43114\)/,
    );
  });

  it("refuses to switch to mainnet", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
    await adapter.connect();
    await expect(adapter.switchChain?.(cChain)).rejects.toThrow(/testnet-only/);
  });

  // A definition from plain JavaScript or JSON can leave `testnet` out. The
  // burner must read that as a mainnet, not as permission.
  it("refuses a chain whose definition never says testnet: true", async () => {
    const { testnet: _omitted, ...withoutFlag } = otherTestnet;
    const unflagged = withoutFlag as AvaChain;

    const created = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: unflagged });
    await expect(created.connect()).rejects.toThrow(/testnet-only/);
    await expect(created.connect()).rejects.toThrow(/no boolean `testnet` flag/);

    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
    const { provider } = await adapter.connect();
    await expect(adapter.switchChain?.(unflagged)).rejects.toThrow(/testnet-only/);
    await expect(ensureChain(provider, unflagged)).rejects.toThrow(/testnet-only/);
    expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));
  });

  it("stays quiet when asked to switch to the chain it is already on", async () => {
    const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
    const { provider } = await adapter.connect();
    const seen: unknown[] = [];
    (provider as EIP1193Provider).on("chainChanged", (id) => seen.push(id));

    await adapter.switchChain?.(fuji);
    await ensureChain(provider, fuji);

    expect(seen).toEqual([]);
    expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));
  });

  // Templates that work across two chains do exactly this: await ensureChain()
  // for the second chain, then send on it straight away. EIP-3326's switch
  // request carries only a chain id, which the burner cannot act on, so
  // ensureChain has to reach the burner's real switch.
  describe("ensureChain", () => {
    it("moves the burner, so a transaction sent right after lands on the second chain", async () => {
      const txHash = `0x${"ab".repeat(32)}` as const;
      const secondChainRpc = endpoint(otherTestnet.rpcUrl);
      const calls = stubRpc({
        eth_chainId: (_params, url) =>
          numberToHex(url === secondChainRpc ? otherTestnet.id : fuji.id),
        eth_getTransactionCount: () => "0x0",
        eth_estimateGas: () => "0x5208",
        eth_getBlockByNumber: () => ({ number: "0x10", baseFeePerGas: "0x3b9aca00" }),
        eth_maxPriorityFeePerGas: () => "0x1",
        eth_gasPrice: () => "0x3b9aca00",
        eth_sendRawTransaction: () => txHash,
      });
      const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
      const { address, provider } = await adapter.connect();

      await ensureChain(provider, otherTestnet);

      expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(otherTestnet.id));
      // The wallet client checks the wallet's chain before sending, so this
      // threw a chain-mismatch error while ensureChain was a no-op for the burner.
      const wallet = getWalletClient(otherTestnet, provider);
      const sent = await wallet.sendTransaction({
        account: address,
        to: address,
        value: 0n,
      } as Parameters<typeof wallet.sendTransaction>[0]);

      expect(sent).toBe(txHash);
      const broadcast = calls.filter((call) => call.method === "eth_sendRawTransaction");
      expect(broadcast).toHaveLength(1);
      expect(broadcast[0]?.url).toBe(secondChainRpc);
      // Signed by the burner for the second chain, and nothing went to Fuji.
      const raw = broadcast[0]?.params[0] as Hex;
      expect(parseTransaction(raw).chainId).toBe(otherTestnet.id);
      expect(
        await recoverTransactionAddress({
          serializedTransaction: raw as Parameters<
            typeof recoverTransactionAddress
          >[0]["serializedTransaction"],
        }),
      ).toBe(TEST_ADDRESS);
      expect(calls.every((call) => call.url === secondChainRpc)).toBe(true);
    });

    it("tells chainChanged listeners about the switch", async () => {
      const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
      const { provider } = await adapter.connect();
      const seen: unknown[] = [];
      (provider as EIP1193Provider).on("chainChanged", (id) => seen.push(id));

      await ensureChain(provider, otherTestnet);

      expect(seen).toEqual([numberToHex(otherTestnet.id)]);
    });

    it("refuses to move the burner to a mainnet", async () => {
      const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
      const { provider } = await adapter.connect();
      const customMainnet = defineChain({
        id: 43113002,
        name: "Some L1 Mainnet",
        rpcUrl: "https://rpc.some-l1.example",
        explorerUrl: "https://explorer.some-l1.example",
        nativeCurrency: { name: "Some", symbol: "SOME", decimals: 18 },
        testnet: false,
      });

      await expect(ensureChain(provider, cChain)).rejects.toThrow(/testnet-only/);
      await expect(ensureChain(provider, customMainnet)).rejects.toThrow(/testnet-only/);

      // Still on the testnet it was created with.
      expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));
    });
  });

  // The id and the testnet flag are what a definition says about itself; the
  // RPC URL decides where a transaction really goes. A definition labelled Fuji
  // that points at a mainnet node must not get the burner to transact there.
  describe("signs transactions only for the chain its definition names", () => {
    const txHash = `0x${"ab".repeat(32)}` as const;

    /** What a plain transfer asks of a node, with `eth_chainId` answered as given. */
    function node(chainId: (url: string) => unknown, overrides: RpcHandlers = {}): RpcHandlers {
      return {
        eth_chainId: (_params, url) => chainId(url),
        eth_getTransactionCount: () => "0x0",
        eth_estimateGas: () => "0x5208",
        eth_getBlockByNumber: () => ({ number: "0x10", baseFeePerGas: "0x3b9aca00" }),
        eth_maxPriorityFeePerGas: () => "0x1",
        eth_gasPrice: () => "0x3b9aca00",
        eth_sendRawTransaction: () => txHash,
        ...overrides,
      };
    }

    async function connectOn(chain: AvaChain) {
      const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain });
      const { provider } = await adapter.connect();
      const send = () =>
        provider.request({
          method: "eth_sendTransaction",
          params: [{ from: TEST_ADDRESS, to: TEST_ADDRESS, value: "0x0" }],
        });
      return { adapter, provider, send };
    }

    const methods = (calls: RpcCall[]) => calls.map((call) => call.method);
    const count = (calls: RpcCall[], method: string) =>
      calls.filter((call) => call.method === method).length;

    it("refuses when the node behind a Fuji-labelled definition is the C-Chain mainnet", async () => {
      const calls = stubRpc(node(() => numberToHex(cChain.id)));
      const { provider, send } = await connectOn(fuji);

      const sent = send();

      await expect(sent).rejects.toBeInstanceOf(WalletConnectionError);
      await expect(sent).rejects.toThrow(
        "Nothing was signed or sent: Avalanche Fuji is defined as chain 43113, but the node at " +
          "its rpcUrl reports chain 43114, which is a mainnet. The temporary (burner) wallet is " +
          "testnet-only. Point the definition's rpcUrl at a chain 43113 node, or connect a real " +
          "wallet (injected / social) to use mainnet.",
      );
      // The node was asked which chain it is, and for nothing else.
      expect(methods(calls)).toEqual(["eth_chainId"]);
      // The wallet still says where its definition puts it.
      expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));
    });

    it("refuses a node on another chain and names both ids", async () => {
      const calls = stubRpc(node(() => numberToHex(otherTestnet.id)));
      const { send } = await connectOn(fuji);

      const sent = send();

      await expect(sent).rejects.toBeInstanceOf(WalletConnectionError);
      await expect(sent).rejects.toThrow(
        "Nothing was signed or sent: Avalanche Fuji is defined as chain 43113, but the node at " +
          "its rpcUrl reports chain 43113001. The temporary (burner) wallet signs only for the " +
          "chain its definition names. Make the definition's id and rpcUrl describe the same " +
          "chain, then try again.",
      );
      await expect(sent).rejects.not.toThrow(/mainnet/);
      expect(methods(calls)).toEqual(["eth_chainId"]);
    });

    it("refuses when the node cannot be asked, and asks again on the next send", async () => {
      let answer: () => unknown = () => {
        throw { code: -32601, message: "the method eth_chainId does not exist" };
      };
      const calls = stubRpc(node(() => answer()));
      const { send } = await connectOn(fujiOneRpc);

      const first = send();
      await expect(first).rejects.toBeInstanceOf(WalletConnectionError);
      await expect(first).rejects.toThrow(
        /^Nothing was signed or sent: the temporary \(burner\) wallet could not confirm that the node at Avalanche Fuji's rpcUrl serves chain 43113\. Its eth_chainId request failed: .+ Check the RPC and try again\.$/,
      );
      await expect(send()).rejects.toThrow(/could not confirm/);

      // Nothing was remembered: each send asked, and neither got any further.
      expect(methods(calls)).toEqual(["eth_chainId", "eth_chainId"]);

      // Once the node answers, the same wallet sends.
      answer = () => numberToHex(fuji.id);
      expect(await send()).toBe(txHash);
      expect(count(calls, "eth_chainId")).toBe(3);
      expect(count(calls, "eth_sendRawTransaction")).toBe(1);
    });

    it.each([
      ["null", null],
      ["a decimal string", "43113"],
      ["an empty quantity", "0x"],
      ["a number", fuji.id],
      ["an object", { chainId: numberToHex(fuji.id) }],
    ])("treats %s as no answer, and never as a match", async (_label, malformed) => {
      const calls = stubRpc(node(() => malformed));
      const { send } = await connectOn(fujiOneRpc);

      const first = send();
      await expect(first).rejects.toBeInstanceOf(WalletConnectionError);
      await expect(first).rejects.toThrow(/could not confirm .+ which is not a chain id\./);
      await expect(send()).rejects.toThrow(/could not confirm/);

      expect(methods(calls)).toEqual(["eth_chainId", "eth_chainId"]);
    });

    it("sends on a matching node, signed for the definition's id, and asks only once", async () => {
      const calls = stubRpc(node(() => numberToHex(fuji.id)));
      const { send } = await connectOn(fuji);

      expect(await send()).toBe(txHash);
      expect(await send()).toBe(txHash);

      const broadcast = calls.filter((call) => call.method === "eth_sendRawTransaction");
      expect(broadcast).toHaveLength(2);
      for (const call of broadcast) {
        const raw = call.params[0] as Hex;
        expect(parseTransaction(raw).chainId).toBe(fuji.id);
        expect(
          await recoverTransactionAddress({
            serializedTransaction: raw as Parameters<
              typeof recoverTransactionAddress
            >[0]["serializedTransaction"],
          }),
        ).toBe(TEST_ADDRESS);
      }
      // One question for the chain, not one per transaction, and it came first.
      expect(count(calls, "eth_chainId")).toBe(1);
      expect(calls[0]?.method).toBe("eth_chainId");
    });

    it("asks once for two sends started together", async () => {
      const calls = stubRpc(node(() => numberToHex(fuji.id)));
      const { send } = await connectOn(fuji);

      expect(await Promise.all([send(), send()])).toEqual([txHash, txHash]);

      expect(count(calls, "eth_chainId")).toBe(1);
      expect(count(calls, "eth_sendRawTransaction")).toBe(2);
    });

    it("checks again for the chain it is switched to", async () => {
      const calls = stubRpc(
        node((url) =>
          numberToHex(url === endpoint(otherTestnet.rpcUrl) ? otherTestnet.id : fuji.id),
        ),
      );
      const { provider, send } = await connectOn(fuji);
      const asked = (chain: AvaChain) =>
        calls.filter((call) => call.method === "eth_chainId" && call.url === endpoint(chain.rpcUrl))
          .length;

      await send();
      expect([asked(fuji), asked(otherTestnet)]).toEqual([1, 0]);

      await ensureChain(provider, otherTestnet);
      await send();
      await send();
      expect([asked(fuji), asked(otherTestnet)]).toEqual([1, 1]);

      // Back on the first chain the earlier answer is gone: it is asked again.
      await ensureChain(provider, fuji);
      await send();
      expect([asked(fuji), asked(otherTestnet)]).toEqual([2, 1]);

      // Asking for the chain the wallet is already on (apps call ensureChain
      // before every send) keeps the answer.
      await ensureChain(provider, fuji);
      await send();
      expect([asked(fuji), asked(otherTestnet)]).toEqual([2, 1]);

      // A switch forgets the answer even when nothing was sent in between.
      await ensureChain(provider, otherTestnet);
      await ensureChain(provider, fuji);
      await send();
      expect([asked(fuji), asked(otherTestnet)]).toEqual([3, 1]);
    });

    it("refuses on a chain it was switched to when that chain's node is a mainnet", async () => {
      const mislabelled = defineChain({ ...otherTestnet, name: "Mislabelled L1" });
      const calls = stubRpc(
        node((url) => numberToHex(url === endpoint(fuji.rpcUrl) ? fuji.id : cChain.id)),
      );
      const { provider, send } = await connectOn(fuji);
      await send();

      await ensureChain(provider, mislabelled);

      await expect(send()).rejects.toThrow(
        /Mislabelled L1 is defined as chain 43113001, but the node at its rpcUrl reports chain 43114, which is a mainnet/,
      );
      const broadcast = calls.filter((call) => call.method === "eth_sendRawTransaction");
      expect(broadcast.map((call) => call.url)).toEqual([endpoint(fuji.rpcUrl)]);
    });

    it("asks again when the same chain id moves to another RPC URL", async () => {
      const moved = defineChain({ ...fuji, rpcUrl: "https://rpc.fuji-mirror.example" });
      const calls = stubRpc(
        node((url) => numberToHex(url === endpoint(moved.rpcUrl) ? cChain.id : fuji.id)),
      );
      const { provider, send } = await connectOn(fuji);
      await send();

      await ensureChain(provider, moved);

      await expect(send()).rejects.toThrow(/reports chain 43114, which is a mainnet/);
      expect(count(calls, "eth_chainId")).toBe(2);
      expect(count(calls, "eth_sendRawTransaction")).toBe(1);
    });

    it("asks again when another chain id keeps the RPC URL", async () => {
      const renumbered = defineChain({ ...fuji, id: otherTestnet.id, name: "Renumbered L1" });
      const calls = stubRpc(node(() => numberToHex(fuji.id)));
      const { provider, send } = await connectOn(fuji);
      await send();

      await ensureChain(provider, renumbered);

      await expect(send()).rejects.toThrow(
        /Renumbered L1 is defined as chain 43113001, but .* reports chain 43113\./,
      );
      expect(count(calls, "eth_chainId")).toBe(2);
      expect(count(calls, "eth_sendRawTransaction")).toBe(1);
    });

    // A switch in the middle of a send must not carry the transaction over to
    // the new chain, nor let the old chain's answer count for the new one.
    it("keeps a send on the chain it was requested on when the wallet is switched meanwhile", async () => {
      const calls = stubRpc(
        node((url) =>
          numberToHex(url === endpoint(otherTestnet.rpcUrl) ? otherTestnet.id : fuji.id),
        ),
      );
      const { provider, send } = await connectOn(fuji);

      const onFuji = send();
      await ensureChain(provider, otherTestnet);
      await onFuji;
      await send();

      const broadcast = calls.filter((call) => call.method === "eth_sendRawTransaction");
      expect(
        broadcast.map((call) => [call.url, parseTransaction(call.params[0] as Hex).chainId]),
      ).toEqual([
        [endpoint(fuji.rpcUrl), fuji.id],
        [endpoint(otherTestnet.rpcUrl), otherTestnet.id],
      ]);
      expect(count(calls, "eth_chainId")).toBe(2);
    });

    // A check that fails late, for a chain the wallet has already left, must
    // not throw away the answer of the chain it is on now.
    it("keeps the current chain's answer when an earlier chain's check fails after a switch", async () => {
      const calls = stubRpc(
        node((url) => {
          if (url === endpoint(fuji.rpcUrl)) {
            throw { code: -32000, message: "node unavailable" };
          }
          return numberToHex(otherTestnet.id);
        }),
      );
      // Hold Fuji's answer back until the other chain's check has passed.
      const answer = globalThis.fetch;
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
        if (endpoint(url) === endpoint(fuji.rpcUrl)) {
          await held;
        }
        return answer(input, init);
      });
      const { provider, send } = await connectOn(fujiOneRpc);

      const onFuji = send();
      await ensureChain(provider, otherTestnet);
      expect(await send()).toBe(txHash);
      release();
      await expect(onFuji).rejects.toThrow(/could not confirm/);
      expect(await send()).toBe(txHash);

      const asked = calls.filter(
        (call) => call.method === "eth_chainId" && call.url === endpoint(otherTestnet.rpcUrl),
      );
      expect(asked).toHaveLength(1);
    });

    // Fuji lists two RPC URLs. A send goes through one of them, and only after
    // that URL's own node has confirmed the chain: the node that answered the
    // question is the node that gets the transaction.
    describe("on a chain with several RPC URLs", () => {
      const broadcastTo = (calls: RpcCall[]) =>
        calls.filter((call) => call.method === "eth_sendRawTransaction").map((call) => call.url);

      afterEach(() => {
        vi.useRealTimers();
      });

      it("asks the next URL when the first cannot be reached, and sends through it alone", async () => {
        const calls = stubRpc(node(() => numberToHex(fuji.id)));
        const { attempts } = cutOff([FUJI_PRIMARY]);
        const { send } = await connectOn(fuji);

        expect(await send()).toBe(txHash);

        // One question went to the first URL, unanswered. Everything else,
        // the question that was answered first, went to the second.
        expect(attempts[0]).toBe(FUJI_PRIMARY);
        expect(attempts.filter((url) => url === FUJI_PRIMARY)).toHaveLength(1);
        expect(calls[0]).toMatchObject({ method: "eth_chainId", url: FUJI_FALLBACK });
        expect(calls.every((call) => call.url === FUJI_FALLBACK)).toBe(true);
        const [raw] = calls.filter((call) => call.method === "eth_sendRawTransaction");
        expect(parseTransaction(raw?.params[0] as Hex).chainId).toBe(fuji.id);
      });

      it("keeps to the URL that answered, without asking the first again", async () => {
        const calls = stubRpc(node(() => numberToHex(fuji.id)));
        const { down, attempts } = cutOff([FUJI_PRIMARY]);
        const { send } = await connectOn(fuji);

        await send();
        // The first URL is back, and the wallet stays where it is sending.
        down.clear();
        await send();
        await send();

        expect(attempts.filter((url) => url === FUJI_PRIMARY)).toHaveLength(1);
        expect(count(calls, "eth_chainId")).toBe(1);
        expect(broadcastTo(calls)).toEqual([FUJI_FALLBACK, FUJI_FALLBACK, FUJI_FALLBACK]);
      });

      it("refuses before signing when a fallback URL's node is a mainnet", async () => {
        const calls = stubRpc(
          node((url) => numberToHex(url === FUJI_FALLBACK ? cChain.id : fuji.id)),
        );
        cutOff([FUJI_PRIMARY]);
        const { send } = await connectOn(fuji);

        const sent = send();

        await expect(sent).rejects.toBeInstanceOf(WalletConnectionError);
        await expect(sent).rejects.toThrow(
          "Nothing was signed or sent: Avalanche Fuji is defined as chain 43113, but the node at " +
            "rpcUrls[1] (https://avalanche-fuji-c-chain-rpc.publicnode.com) reports chain 43114, " +
            "which is a mainnet. The temporary (burner) wallet is testnet-only. Point every URL in " +
            "the definition's rpcUrls at a chain 43113 node, or connect a real wallet (injected / " +
            "social) to use mainnet.",
        );
        // The fallback was asked which chain it is, and for nothing else.
        expect(methods(calls)).toEqual(["eth_chainId"]);
      });

      it("refuses a fallback URL's node on another testnet, naming the list to fix", async () => {
        const calls = stubRpc(
          node((url) => numberToHex(url === FUJI_FALLBACK ? otherTestnet.id : fuji.id)),
        );
        cutOff([FUJI_PRIMARY]);
        const { send } = await connectOn(fuji);

        await expect(send()).rejects.toThrow(
          "Nothing was signed or sent: Avalanche Fuji is defined as chain 43113, but the node at " +
            "rpcUrls[1] (https://avalanche-fuji-c-chain-rpc.publicnode.com) reports chain " +
            "43113001. The temporary (burner) wallet signs only for the chain its definition " +
            "names. Make the definition's id and rpcUrls describe the same chain, then try again.",
        );
        expect(broadcastTo(calls)).toEqual([]);
      });

      // The first URL answering for another chain is the definition's own
      // contradiction: refused at once, and the fallback is never consulted.
      it("refuses outright when the first URL's node names another chain", async () => {
        const calls = stubRpc(
          node((url) => numberToHex(url === FUJI_PRIMARY ? cChain.id : fuji.id)),
        );
        const { send } = await connectOn(fuji);

        await expect(send()).rejects.toThrow(/its rpcUrl reports chain 43114, which is a mainnet/);
        expect(calls.map((call) => [call.method, call.url])).toEqual([
          ["eth_chainId", FUJI_PRIMARY],
        ]);
      });

      it("names every URL when none of them can say which chain it serves", async () => {
        const calls = stubRpc(node(() => null));
        cutOff([FUJI_PRIMARY]);
        const { send } = await connectOn(fuji);

        const sent = send();

        await expect(sent).rejects.toBeInstanceOf(WalletConnectionError);
        await expect(sent).rejects.toThrow(
          "Nothing was signed or sent: the temporary (burner) wallet could not confirm that any " +
            "of Avalanche Fuji's 2 RPC URLs serves chain 43113. At rpcUrls[0] " +
            "(https://api.avax-test.network), its eth_chainId request failed: HTTP request " +
            "failed. At rpcUrls[1] (https://avalanche-fuji-c-chain-rpc.publicnode.com), it " +
            "answered eth_chainId with null, which is not a chain id. Check the RPCs and try again.",
        );
        expect(broadcastTo(calls)).toEqual([]);
      });

      // The refusal reaches the user as it stands (humanizeError passes it
      // on) and goes into logs, while an RPC URL can hold a password or an
      // API key. It names the rpcUrls entry and the origin, nothing more.
      describe("with a password and API keys in an RPC URL", () => {
        const keyedUrl = "https://user:s3cret@rpc.example.com/v3/APIKEY123?key=QUERYKEY";
        const keyed = defineChain({ ...fuji, rpcUrls: [fuji.rpcUrl, keyedUrl] });
        // What fetch is given: viem moves the user part into a header.
        const fetched = endpoint("https://rpc.example.com/v3/APIKEY123?key=QUERYKEY");
        const secrets = ["user", "s3cret", "APIKEY123", "QUERYKEY", "/v3/"];

        it("leaves them out when that URL's node names another chain", async () => {
          stubRpc(node((url) => numberToHex(url === fetched ? cChain.id : fuji.id)));
          cutOff([FUJI_PRIMARY]);
          const { send } = await connectOn(keyed);

          const error = (await send().catch((caught: unknown) => caught)) as Error;

          expect(error).toBeInstanceOf(WalletConnectionError);
          expect(error.message).toContain(
            "but the node at rpcUrls[1] (https://rpc.example.com) reports chain 43114",
          );
          for (const secret of secrets) {
            expect(error.message).not.toContain(secret);
          }
        });

        it("leaves them out when no URL can say which chain it serves", async () => {
          stubRpc(node(() => null));
          cutOff([FUJI_PRIMARY]);
          const { send } = await connectOn(keyed);

          const error = (await send().catch((caught: unknown) => caught)) as Error;

          expect(error).toBeInstanceOf(WalletConnectionError);
          expect(error.message).toContain(
            "At rpcUrls[1] (https://rpc.example.com), it answered eth_chainId with null",
          );
          for (const secret of secrets) {
            expect(error.message).not.toContain(secret);
          }
        });
      });

      it("moves on once the URL it sends through stops answering, and resends nothing", async () => {
        vi.useFakeTimers();
        const calls = stubRpc(node(() => numberToHex(fuji.id)));
        const { down } = cutOff();
        const { send } = await connectOn(fuji);
        expect(await send()).toBe(txHash);

        down.add(FUJI_PRIMARY);
        const failed = send().then(
          () => null,
          (error: unknown) => error,
        );
        // The send keeps to its URL, retried with backoff (150, 300, 600 ms).
        await vi.advanceTimersByTimeAsync(2_000);
        const error = await failed;
        // viem's account of the node, not a refusal, and the fallback was not
        // handed the send behind the wallet's back.
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(WalletConnectionError);
        expect(calls.some((call) => call.url === FUJI_FALLBACK)).toBe(false);

        // The next send asks the first URL again, finds it gone, and moves on.
        expect(await send()).toBe(txHash);
        expect(broadcastTo(calls)).toEqual([FUJI_PRIMARY, FUJI_FALLBACK]);
        expect(
          calls.filter((call) => call.method === "eth_chainId").map((call) => call.url),
        ).toEqual([FUJI_PRIMARY, FUJI_FALLBACK]);
      });

      // With nowhere else to go, a failed send leaves the node's answer as it
      // was, exactly as before chains had fallbacks.
      it("keeps the answer of a chain's only URL after a send fails there", async () => {
        vi.useFakeTimers();
        const calls = stubRpc(node(() => numberToHex(fuji.id)));
        const { down } = cutOff();
        const { send } = await connectOn(fujiOneRpc);
        await send();

        down.add(FUJI_PRIMARY);
        const failed = send().catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await failed).not.toBeInstanceOf(WalletConnectionError);
        down.clear();

        expect(await send()).toBe(txHash);
        expect(count(calls, "eth_chainId")).toBe(1);
      });
    });

    // connect() must keep working offline and with a slow RPC, and a message
    // signature is not bound to the node's chain.
    it("asks the node nothing to connect, report its chain or sign a message", async () => {
      const calls = stubRpc(node(() => numberToHex(cChain.id)));
      const { adapter, provider } = await connectOn(fuji);

      expect(await provider.request({ method: "eth_chainId" })).toBe(numberToHex(fuji.id));
      const signature = (await provider.request({
        method: "personal_sign",
        params: ["0xdeadbeef", TEST_ADDRESS],
      })) as Hex;
      await adapter.switchChain?.(otherTestnet);

      expect(
        await verifyMessage({
          address: TEST_ADDRESS,
          message: { raw: "0xdeadbeef" },
          signature,
        }),
      ).toBe(true);
      expect(calls).toEqual([]);
    });
  });

  // Everything the burner does not answer itself (balances, calls, receipts) it
  // forwards to the chain's RPC, the way a wallet's own provider would.
  describe("reads it forwards", () => {
    async function connectFuji() {
      return (await burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji }).connect())
        .provider;
    }

    it("go to the chain's next RPC URL when the first cannot be reached", async () => {
      const calls = stubRpc({ eth_blockNumber: () => "0x10" });
      const { attempts } = cutOff([FUJI_PRIMARY]);
      const provider = await connectFuji();

      expect(await provider.request({ method: "eth_blockNumber" })).toBe("0x10");

      expect(attempts).toEqual([FUJI_PRIMARY, FUJI_FALLBACK]);
      // A read is not a transaction: no node check comes before it.
      expect(calls.map((call) => call.method)).toEqual(["eth_blockNumber"]);
    });

    // The app's own client (viem's custom transport over this provider)
    // retries what fails, so the burner adds no retries of its own on top.
    it("are tried once on every URL, and fail naming each one", async () => {
      stubRpc({});
      const { attempts } = cutOff([FUJI_PRIMARY, FUJI_FALLBACK]);
      const provider = await connectFuji();

      const error = await provider.request({ method: "eth_blockNumber" }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(RpcEndpointsError);
      expect((error as RpcEndpointsError).shortMessage).toBe(
        "Every RPC endpoint of Avalanche Fuji failed: https://api.avax-test.network could not be " +
          "reached; https://avalanche-fuji-c-chain-rpc.publicnode.com could not be reached.",
      );
      expect(attempts).toEqual([FUJI_PRIMARY, FUJI_FALLBACK]);
    });

    // Not a failure of the endpoint: the chain's answer, kept with its code
    // for the app's client to read, and not put to the next URL.
    it("keep a node's refusal of the request itself, and do not ask the next URL", async () => {
      const calls = stubRpc({
        eth_estimateGas: () => {
          throw { code: -32000, message: "insufficient funds for gas * price + value" };
        },
      });
      const provider = await connectFuji();

      await expect(
        provider.request({
          method: "eth_estimateGas",
          params: [{ from: TEST_ADDRESS, to: TEST_ADDRESS, value: "0x1" }],
        }),
      ).rejects.toMatchObject({ code: -32000, details: expect.stringMatching(/insufficient/) });
      expect(calls.map((call) => call.url)).toEqual([FUJI_PRIMARY]);
    });

    // A forwarded error used to reach the app as a bare message, so viem read a
    // revert as "An unknown RPC error occurred." and lost its data.
    it("keep the node's JSON-RPC error code and data, and a revert is not asked elsewhere", async () => {
      const revert = { code: 3, message: "execution reverted: sold out", data: "0x08c379a0" };
      const calls = stubRpc({
        eth_call: () => {
          throw revert;
        },
      });
      const provider = await connectFuji();

      await expect(
        provider.request({
          method: "eth_call",
          params: [{ to: TEST_ADDRESS, data: "0x" }, "latest"],
        }),
      ).rejects.toMatchObject({ code: 3, data: "0x08c379a0" });
      expect(calls.map((call) => call.url)).toEqual([FUJI_PRIMARY]);
    });

    it("follow the wallet to the chain it switched to", async () => {
      const calls = stubRpc({ eth_blockNumber: () => "0x10" });
      const adapter = burnerAdapter({ privateKey: TEST_KEY, persist: false, chain: fuji });
      const { provider } = await adapter.connect();

      await adapter.switchChain?.(otherTestnet);
      await provider.request({ method: "eth_blockNumber" });

      expect(calls.map((call) => call.url)).toEqual([endpoint(otherTestnet.rpcUrl)]);
    });
  });

  it("persists the key so reconnecting restores the same address", async () => {
    vi.stubGlobal("localStorage", mockStorage());
    const first = await burnerAdapter({}).connect();
    const second = await burnerAdapter({}).connect();
    expect(second.address).toBe(first.address);
  });

  it("clearBurner forgets the persisted key", async () => {
    const ls = mockStorage();
    vi.stubGlobal("localStorage", ls);
    await burnerAdapter({ storageKey: "avakit.burner.pk" }).connect();
    expect(ls._store.size).toBe(1);
    clearBurner("avakit.burner.pk");
    expect(ls._store.size).toBe(0);
  });

  it("does not persist when persist is false", async () => {
    const ls = mockStorage();
    vi.stubGlobal("localStorage", ls);
    await burnerAdapter({ persist: false }).connect();
    expect(ls._store.size).toBe(0);
  });

  // "In memory only" still has to mean one wallet per adapter. Each connect()
  // used to generate a new key, so a reconnect (the React provider drops the
  // burner on a mainnet, for one) stranded the faucet drip on the old address.
  it("keeps one wallet across reconnects when persist is false, in memory only", async () => {
    const ls = mockStorage();
    vi.stubGlobal("localStorage", ls);
    const adapter = burnerAdapter({ persist: false });

    const first = await adapter.connect();
    await adapter.disconnect();
    const second = await adapter.connect();

    expect(second.address).toBe(first.address);
    expect(ls._store.size).toBe(0);

    // Another adapter, as after a reload, starts a fresh wallet.
    const other = await burnerAdapter({ persist: false }).connect();
    expect(other.address).not.toBe(first.address);
  });

  it("generates a fresh wallet on the next connect after clearBurner", async () => {
    vi.stubGlobal("localStorage", mockStorage());
    const adapter = burnerAdapter({});

    const first = await adapter.connect();
    await adapter.disconnect();
    clearBurner();
    const second = await adapter.connect();

    expect(second.address).not.toBe(first.address);
  });
});
