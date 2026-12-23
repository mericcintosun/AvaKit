---
"@avakit/mcp": minor
---

Pay x402 APIs in USDC: `x402_quote` asks what a resource costs and signs nothing, and `x402_pay` signs one EIP-3009 authorization in USDC on Fuji or the C-Chain and checks the settling transaction on chain before it reports the payment as settled. It does not pay again for the same URL and payee while an earlier payment for them can still be settled, and says so once when one settled without its call saying so. Payments are held to new limits from the server's environment: `AVAKIT_PAYMENT_HOSTS` (port 3000 of this machine only while it is not set), `AVAKIT_MAX_USDC_PAYMENT` (0.1 by default), `AVAKIT_MAX_USDC_SESSION`, `AVAKIT_MAX_USDC_DAY` (1 by default) and `AVAKIT_CONFIRM_USDC_ABOVE` (every mainnet payment while it is not set). They go into the same audit log, which `avakit-mcp audit` now also checks for payments, and `wallet_status` shows the USDC balance. `scaffold_app` can create the new `x402-api` template, an API to try this on, and its next steps say what to set before it can be paid.

The audit log of another server on the machine that is there and cannot be read now stops the signing tools, instead of being left out of the day's limit, and a full disk no longer leaves half a line in a log. `avakit-mcp audit` says that it cannot show what is left out of a file.
