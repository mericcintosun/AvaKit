# __PROJECT_NAME__

A paid API on Avalanche, scaffolded with [AvaKit](https://github.com/mericcintosun/AvaKit). Each request to `/api/snapshot` costs $0.001 in USDC, paid with [x402](https://www.x402.org): the client signs a USDC authorization, the route answers, and the payment is settled on chain. Whoever pays needs no account and no API key.

## Getting started

The commands are written for npm; pnpm and bun work as well, and Yarn if you chose it when you
created the app.

```bash
# 1. say who is paid: the address that receives the USDC (an address, not a key)
cp .env.example .env.local
#    → set X402_PAY_TO in .env.local

# 2. run it
npm run dev    # http://localhost:3000
```

The page shows the price, who is paid, who settles the payments, how to pay, and the payments received since the server started. Until `X402_PAY_TO` is set, the paid route answers 503 and the page says what is missing.

This app runs on the chain it was scaffolded for: `__CHAIN_CONST__` from `@avakit/core/chains` (`fuji` is the Avalanche Fuji testnet, `cChain` is the Avalanche C-Chain, where the USDC is real).

## Pay it

- **With an AI agent.** Add AvaKit's MCP server (`claude mcp add avakit -- npx -y @avakit/mcp` for Claude Code) and ask: *"Pay http://localhost:3000/api/snapshot with x402 and show me what it returns."* Its `x402_pay` tool pays within limits the person running it sets, and checks the settlement on chain. It contacts only `localhost:3000` unless its `AVAKIT_PAYMENT_HOSTS` says otherwise: when this app runs on another port or host, add that one there (for example `AVAKIT_PAYMENT_HOSTS=localhost:3001`). On Fuji its temporary test wallet needs test USDC: [faucet.circle.com](https://faucet.circle.com) gives it for free (choose Avalanche Fuji), and the agent's `wallet_status` tool shows the address. On the C-Chain the payment is real money: name the chain in your request (*"… with x402 on the C-Chain …"*), and give the MCP server the key of a wallet of yours that holds USDC there (`AVAKIT_DEPLOYER_KEY`) and `AVAKIT_ALLOW_MAINNET=1`. By default it then asks you to confirm each payment.
- **From the command line.** `curl -i http://localhost:3000/api/snapshot` answers 402, with the price in the `PAYMENT-REQUIRED` header.
- **From code.** `@x402/fetch` pays for you with any wallet that holds USDC (`npm install @x402/fetch @x402/evm viem`); the page shows the snippet.

## Who settles a payment

Settling sends the transaction that moves the USDC, and pays its fee in AVAX. By default PayAI's public facilitator does it, with no account and no key:

- **On Fuji** it is free.
- **On the C-Chain** it is free until the address in `X402_PAY_TO` has used up the free credits PayAI gives it. Then PayAI stops settling for that address: payments fail, and nobody is charged, until you buy credits and send an API key, which this app does not do ([PayAI's pricing](https://docs.payai.network/x402/facilitators/pricing)). Before that happens, pick one of the two below.

`X402_FACILITATOR_URL` names another facilitator; Ultravioleta DAO's and 0xGasless's also settle on Avalanche with no account, but x402.org's does not settle on Avalanche. Or set `X402_SETTLER_KEY` to a private key whose wallet holds AVAX, and this server settles payments itself, with no facilitator. It settles them one at a time, and one running copy of the app needs a key of its own: on a host that runs several copies at once (serverless functions, for example), use a facilitator.

When a payment does not go through:

- **Refused, or not settled:** the client gets a 402 with x402's error code, in the answer's body when the payment is refused and in its `PAYMENT-RESPONSE` header (JSON in base64) when it did not settle. What the facilitator or the chain said is in the server's log. A payment for another price or payee than the current one is refused with "No matching payment requirements", and without a line in the log.
- **`settlement_pending`** is not a refusal: the payment may still go through. The same header names the transaction, so the client can look it up before it pays again.
- **A 502:** the answer says why. The app could not read the chain, or the facilitator gave no answer or does not settle on this app's chain. Once settling has begun, the answer says that the payment may have gone through all the same.
- **A client that stops waiting** after it has sent its payment is charged all the same, if the payment passes the check and the route answers without an error.

On the C-Chain a settlement can cost more than this app's default price of $0.001: set `X402_PRICE` to cover what it costs you.

## Make it your API

Replace `snapshot` in `app/api/snapshot/route.ts` with what your API sells, and set its price with `X402_PRICE`, in dollars but without a `$` sign (`X402_PRICE=0.05`). `withX402` settles a payment only when your handler answers with a status below 400, so a client is not charged for an error. The settings are in `lib/x402.ts`.

## Stack

Next.js 16 · `@x402/next` · `@x402/core` · `@x402/evm` · `@avakit/core` · viem · shadcn/ui · next-themes

## Project layout

- `app/api/snapshot/route.ts` — the paid route
- `app/api/payments/route.ts` — the payments settled since the server started (free)
- `lib/x402.ts` — price, who is paid, who settles, and the x402 server
- `lib/facilitator.ts` — who settles: a facilitator over HTTP, or this server, for `X402_SETTLER_KEY`
- `components/paid-api.tsx` — the page
- `app/globals.css` — shadcn tokens (black & white)

## AI-native

This project ships with `CLAUDE.md`, `llms.txt`, and `.cursor/rules` so Claude Code / Cursor already understand AvaKit, x402 and the project conventions.
