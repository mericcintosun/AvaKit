---
"@avakit/mcp": patch
---

The first deployment from the temporary test wallet no longer fails with "insufficient funds" right after the faucet funded it. A public RPC URL is served by several nodes, and the transaction could reach one that had not seen the funds yet. When a node refuses a transaction for insufficient funds although the server has just read a balance that covers it, the server now sends the same signed transaction again, once a second, for up to ten seconds. It is the same transaction every time, so nothing can be sent twice. Every other refusal is reported at once, as before.
