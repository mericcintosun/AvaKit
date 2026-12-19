---
"@avakit/mcp": minor
---

Spending limits, a person's confirmation and an audit log for `deploy_contract` and `write_contract`.

- **Limits from the server's environment**, checked once a transaction's gas and fee are known and before the faucet is asked or anything is signed: `AVAKIT_METHOD_ALLOWLIST` (the functions `write_contract` may call, as signatures such as `mint()`), `AVAKIT_MAX_FEE` (the most one transaction may pay in fees, 0.1 AVAX by default), `AVAKIT_MAX_SPEND_SESSION` (what this server may spend on a chain while it runs) and `AVAKIT_MAX_SPEND_DAY` (what one wallet may spend on a chain in a UTC day, 1 AVAX by default). The function and the fee are checked again by the signer.
- **A person's confirmation**: above `AVAKIT_CONFIRM_ABOVE` AVAX the server asks the person at the MCP client to approve the transaction, through MCP elicitation, before it signs. While it is not set, every mainnet transaction is confirmed and no Fuji one is. A client that cannot ask gets a refusal. The question shows the function's selector and the call's arguments, and says whether the function's name is the agent's or the allowlist's. The threshold counts AVAX only: set it to `0` to confirm token transfers too.
- **Nothing is sent for a tool call the client gave up on**: when the client stops waiting (its timeout, or a cancel), an open question is withdrawn and the transaction is not signed. While a question is open, which can be up to five minutes, the other signing calls wait behind it.
- **An audit log**: every decision (refused, declined, confirmed, signed, mined, rejected, unconfirmed) is written to `~/.avakit/audit`, or `AVAKIT_AUDIT_DIR`, one file per server process, each line chained to the one before by its SHA-256 hash. A transaction whose entry cannot be written is not sent. The new `agent_activity` tool shows the latest entries, whether the file still checks out, what each wallet has spent and the limits in force.
- **`avakit-mcp audit <file>`** checks an audit file against Fuji and the C-Chain: every transaction it names is read back and compared, so a log rewritten with fresh hashes is caught too. It exits with 0 when everything matches.

Also: a JSON ABI whose function, event or error name is not a Solidity identifier is refused, and a broadcast answered "already known" counts as sent, and one answered "nonce too low" as not certain, rather than as rejected.

What changes for you: a mainnet transaction now needs a client that can ask you (or `AVAKIT_CONFIRM_ABOVE` set), and a wallet that spends more than 1 AVAX on a chain in a day needs `AVAKIT_MAX_SPEND_DAY` raised.
