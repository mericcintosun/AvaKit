---
"create-avalanche-app": minor
---

A ninth template, `x402-api`: an API that AI agents pay per request in USDC with x402, built on the official x402 v2 packages (`@x402/next`, `@x402/core`, `@x402/evm`). Its paid route answers 402 with the price, runs once a payment is attached, and has the payment settled on Avalanche by PayAI's public facilitator (no account) or, with `X402_SETTLER_KEY`, by the app's own server. The page shows the price, who is paid, how to pay from an agent, the command line or code, and the payments received. It scaffolds for Fuji and for the C-Chain.
