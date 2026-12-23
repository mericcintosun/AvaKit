# __PROJECT_NAME__ — a paid API on Avalanche (scaffolded with AvaKit)

Operational guide for AI agents (Claude Code / Cursor) working in this project.

## What it is

An HTTP API whose route `GET /api/snapshot` costs a price in USDC per request, paid with x402
(HTTP 402 Payment Required). A request without a payment gets 402 and the price; the client signs
an EIP-3009 USDC authorization and sends the request again; the route answers and the payment is
settled on chain. This app sells; it connects no wallet and holds no money. The USDC goes to
`X402_PAY_TO`.

## Stack

Next.js 16 (App Router) · `@x402/next` · `@x402/core` · `@x402/evm` (the official x402 packages,
version 2) · `@avakit/core` · viem · shadcn/ui · next-themes

## Architecture

- `lib/x402.ts` — server only. `settings()` reads the environment (price, who is paid, who
  settles) and lists what is missing. `resourceServer()` makes the one x402 resource server, with
  `httpFacilitator` or `ownFacilitator`. Its `onAfterSettle` hook records each payment in memory.
- `lib/facilitator.ts` — server only. `httpFacilitator()`: a facilitator over HTTP; when it gives
  no answer, or does not settle on this chain, the client gets a 502 that says so (x402 itself
  ends the whole server over the second). `ownFacilitator()`: an in-process
  `x402Facilitator` that settles with `X402_SETTLER_KEY`. It settles one payment at a time, tries
  each against the chain before it sends it, ends every request to the chain after 25 seconds, and
  looks a transaction up by its hash before it says that sending failed. With both, what the
  facilitator or the chain says about a payment that fails goes to the log (`report()`), with each
  URL cut down to its host, because it may hold a key; the client gets x402's error code. A payment
  for another price or payee than the current one is refused by x402 itself, with nothing in the log.
- `app/api/snapshot/route.ts` — the paid route: `withX402(handler, routeConfig, resourceServer())`.
  It answers 503 with the problems while the settings are incomplete.
- `app/api/payments/route.ts` — the payments settled since the server started. Free.
- `app/page.tsx` + `components/paid-api.tsx` — the page: settings, how to pay, payments received.
- `app/providers.tsx` — `ThemeProvider` only.

## The chain

This app runs on `__CHAIN_CONST__` from `@avakit/core/chains` (`fuji` = Avalanche Fuji testnet,
`cChain` = Avalanche C-Chain mainnet). The x402 network is `eip155:<chain id>`, and the price is in
USDC, which `@x402/evm` knows on both chains (Fuji `0x5425890298aed601595a70AB815c96711a31Bc65`,
C-Chain `0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E`). On the C-Chain the payments are real money.

## Environment (`.env.local`, see `.env.example`)

- `X402_PAY_TO` — required: the address that receives the USDC. An address, never a key.
- `X402_PRICE` — the price per request in US dollars, written without a `$`: Next.js takes `$12` in
  an `.env` file for a variable and leaves nothing of it. `$0.001` when it is not set.
- `X402_FACILITATOR_URL` — who settles, when `X402_SETTLER_KEY` is not set. Empty = PayAI's public
  facilitator (`https://facilitator.payai.network`, no account). It is free on Fuji. On the C-Chain
  it stops settling for `X402_PAY_TO` once that address has used up its free credits, until credits
  are bought and an API key is sent, which this app does not do. Others with no account:
  `https://facilitator.ultravioletadao.xyz`, `https://x402.0xgasless.com`. Not x402.org's: it
  does not settle on Avalanche.
- `X402_SETTLER_KEY` — settle on this server instead, with this key's wallet paying the fees in
  AVAX. Run one instance of the app per key: each instance numbers the wallet's transactions by
  itself. A secret: `.env.local` only, never in code, logs, the page or a commit.
- `X402_RPC_URL` — the JSON-RPC endpoint to read and settle through; AvaKit's public ones when empty.

## Common tasks

- **Sell something else:** replace `snapshot` in `app/api/snapshot/route.ts`. Keep `withX402`:
  it settles only when the handler answers below 400, so a client is not charged for an error.
  Answer with an error status, and never with an error's own text: it may hold a URL with a key.
- **Another paid route:** add `app/api/<name>/route.ts` like the snapshot route, with its own
  `withX402` config (price, description, mimeType) and the same `resourceServer()`.
- **Change the price:** `X402_PRICE`, or the `price` in a route's config.
- **Pay it from an agent:** the AvaKit MCP server's `x402_quote` (price, signs nothing) and
  `x402_pay` (pays within the operator's limits and checks the settlement on chain). On Fuji its
  session test wallet needs test USDC from https://faucet.circle.com. It contacts only
  `localhost:3000` unless the person running it sets `AVAKIT_PAYMENT_HOSTS` (for example
  `localhost:3001` when this app runs on another port). A payment on the C-Chain is real money: it
  also needs `chain: "c-chain"` and `confirm: true` in the call, and `AVAKIT_DEPLOYER_KEY` and
  `AVAKIT_ALLOW_MAINNET=1`, which only the person running the server can set.

## Conventions

- UI: **shadcn/ui only**, black & white, dark/light via `next-themes`. Animations: Framer Motion or
  GSAP only.
- Secrets in `.env.local` only. The page shows the settling wallet's address, never its key.
- Fuji by default; the C-Chain is an explicit choice, and its payments are real USDC.
- Commands for the person are written for npm (`npm run dev`).

## Docs

- x402: https://www.x402.org · https://github.com/x402-foundation/x402
- Avalanche Builder Hub: https://build.avax.network/llms.txt
