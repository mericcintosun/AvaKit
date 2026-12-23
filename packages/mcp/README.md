# @avakit/mcp

The [AvaKit](https://github.com/mericcintosun/AvaKit) MCP server — scaffold, deploy, mint, pay x402 APIs in USDC, and read Avalanche from Claude Code / Cursor over the [Model Context Protocol](https://modelcontextprotocol.io).

Avalanche's official MCP server is read-only: it looks things up and never signs. This one also performs **write actions** — it creates a dapp, deploys a contract and sends contract calls — on a testnet, behind explicit gates: a wallet that can only sign for Fuji, three separate requirements before anything touches mainnet and, from 0.3.0, contract calls only to the contracts it deployed itself or that you list and a limit on the AVAX one call can send. (0.2.1 and earlier call any contract and, with your own key on Fuji, send any value.)

Listed in the official [MCP Registry](https://registry.modelcontextprotocol.io) as **`dev.avakit/avalanche`**.

## Add to your MCP client

Claude Code:

```bash
claude mcp add avakit -- npx -y @avakit/mcp
```

Cursor, Claude Desktop and other clients that read a JSON config:

```json
{
  "mcpServers": {
    "avakit": {
      "command": "npx",
      "args": ["-y", "@avakit/mcp"]
    }
  }
}
```

## First start

A client only waits so long for a server to connect — 30 seconds in Claude Code — and the first `npx -y @avakit/mcp` on a machine has to download the server before it can start it. To keep that download small, the server is published as one file with its libraries (the MCP SDK, viem, zod and `@avakit/core`) inside it, and has a single dependency: `create-avalanche-app`, which holds the templates.

- **The first start** on an empty npm cache downloads 43 packages, 28 MB on disk — the server, `create-avalanche-app`, and what its interactive wizard needs. On a fast connection that took 2 to 4 seconds, and the server answered a client 0.1 to 0.2 seconds after it was started. The repository's `scripts/smoke-mcp.sh` measures this, on a real install with an empty cache, in every CI run. Up to 0.1.27 a first start downloaded about 150 packages, 122 MB, and was measured at 34 seconds on a busy machine: longer than a client waits.
- **Every later start** downloads nothing: `npx` finds the server in npm's cache.
- **On a slow network**, download the server before you add it to a client. In a terminal, run

  ```bash
  npx -y @avakit/mcp --version
  ```

  It downloads the same files, prints the version and exits; the client then starts the server from the cache. Do the same if a client reports that the server timed out while connecting, then reconnect it.

`npx -y @avakit/mcp --help` prints a short description of the server, its tools and its environment variables. With any other argument, or none, it starts the server on standard input and output, which is what a client does.

## Zero setup on Fuji

With the server added, paste this to your agent in an empty folder:

> Create an NFT app called my-first-dapp with AvaKit, deploy its contract to Fuji and mint the first NFT. Give me the explorer links.

That is three tool calls, and the agent does not read or copy a single file:

1. `scaffold_app({ name: "my-first-dapp", template: "nft-mint" })` creates the project and returns `artifacts: ["my-first-dapp/lib/nft-artifact.ts"]`.
2. `deploy_contract({ artifactPath: "my-first-dapp/lib/nft-artifact.ts" })` returns the contract's `address` and its explorer link.
3. `write_contract({ address, artifactPath: "my-first-dapp/lib/nft-artifact.ts", functionName: "mint" })` returns the mint transaction's explorer link. The server calls that contract because it deployed it itself, in this session: see [Write limits](#write-limits).

You created no key, funded no wallet and set no environment variable. This is what happened instead.

### The session test wallet

When `AVAKIT_DEPLOYER_KEY` is not set, `deploy_contract`, `write_contract` and `x402_pay` sign on Fuji with a wallet the server makes for itself the first time it needs one. It is deliberately the weakest wallet that can do that job:

- **Memory only.** The key is generated inside the server process. It is never written to disk, never logged, never returned by a tool and never part of an error message — only the address is shown. When the server stops the wallet is gone, along with whatever test AVAX or test USDC was left in it.
- **Fuji only.** It refuses to sign for any other chain. Mainnet never uses it: see [Mainnet](#mainnet).
- **No AVAX to anyone.** It never sends AVAX with a transaction, so it cannot be used to move the faucet's money somewhere else. Besides gas it pays for one thing: [x402 payments](#paying-x402-apis-in-usdc), in test USDC that somebody sent to it.

Every result of a signing tool says who signed — `signer: { address, source }`, with `source` `"session"` for this wallet and `"env"` for your own key — and adds a one-line `note` when it was the session wallet. `wallet_status` shows the wallet and its balance without sending anything.

### The faucet, and its limits

A new wallet is empty. Before it sends, if the session wallet cannot pay for the transaction, the server asks the AvaKit faucet (`https://avakit-faucet.avakit.workers.dev/fund`) for one drip of test AVAX and waits up to about 30 seconds for it to arrive. The faucet's limits are enforced on its side; at the time of writing:

- one drip per wallet per 24 hours, of 0.02 AVAX — enough for the deploy and the mint above at Fuji's usual fees, and not enough when fees are many times higher;
- 20 drips per hour from one network address, shared by everyone behind it;
- a daily drip budget shared by every caller;
- it can run empty, and its operator can pause it.

The daily budget and the pause have refusals of their own: `429 daily_limited` (the day's budget is spent, until 00:00 UTC) and `503 faucet_paused` (its operator has switched it off). The server names both from 0.3.0; 0.2.1 and earlier go by their HTTP status and report them as a rate limit and as an empty faucet.

When the faucet says no, **nothing is sent**, and the tool returns the faucet's reason and the two ways forward:

1. set `AVAKIT_DEPLOYER_KEY` to your own funded Fuji key, or
2. get test AVAX from the official faucet at <https://build.avax.network/console/primary-network/faucet> (it needs a free Builder Hub sign-in) for the session wallet's address, and call the tool again while the server is still running.

The request is `requestFaucet` from `@avakit/core`, and it is repeated only when the answer could be different:

- **Asked again:** no answer arrived (a network error, or nothing within ten seconds), or the faucet failed on its side — a 500, 502 or 504, a 503 in which the faucet says it is busy, or a 503 that an outage in front of the faucet answered.
- **Not asked again:** a refusal. A 429 (this wallet was funded in the last 24 hours, the limit for your network was reached, or the faucet's daily limit for all callers is spent), the faucet's own 503 for "empty" or "paused", and every 4xx are answers, and repeating the question would only use up the allowance faster. From 0.3.0, a daily limit is reported with the time until it resets, and a pause as a pause, not as an empty faucet.

That is three attempts at most, ten seconds each, with a randomised pause between them that doubles its range each time. When an attempt got no answer, the server looks at the wallet's balance for another ten seconds before giving up, because the request may have been served all the same.

### Turning it off, or using your own key

- `AVAKIT_TEST_WALLET=0` in the server's environment turns the session wallet off. The signing tools then ask for `AVAKIT_DEPLOYER_KEY`, as they did before it existed.
- `AVAKIT_DEPLOYER_KEY` is used instead of the session wallet whenever it is set: see [Your own key](#your-own-key). The faucet is never asked to fund a key of yours.

## Tools

| Tool | Description |
| --- | --- |
| `scaffold_app` | Create an Avalanche dapp from any of the 9 templates (`list_templates` returns the current set). The result lists `artifacts`, the paths of the project's compiled contracts |
| `list_templates` | List available templates, with the chains each one supports |
| `read_chain` | Read a balance, a transaction receipt, or a contract view function, given as `artifactPath` or as `abi` like `write_contract` |
| `deploy_contract` | Deploy a compiled contract, given as `artifactPath` or as `abi` + `bytecode`. No key needed on Fuji; mainnet needs your own key, `confirm: true` **and** `AVAKIT_ALLOW_MAINNET=1` in the server's environment |
| `write_contract` | Send a state-changing contract call — mint, transfer, approve — after simulating it, to a contract the server deployed in this session or one you list in `AVAKIT_WRITE_ALLOWLIST`. Signs the way `deploy_contract` does |
| `x402_quote` | Ask what an [x402](#paying-x402-apis-in-usdc) resource costs, with a GET and without paying: the server's offers, and for each whether `x402_pay` can pay it and whether a person would be asked. Signs nothing |
| `x402_pay` | Pay for an x402 resource in USDC on Fuji or the C-Chain, within the [payment limits](#paying-x402-apis-in-usdc), check the settlement on chain, and return what the server answered |
| `wallet_status` | Show which wallet would sign on a chain, where it comes from, and its balance in AVAX and USDC. Sends nothing |
| `agent_activity` | Show what `deploy_contract`, `write_contract` and `x402_pay` did in this session, from the [audit log](#the-audit-log): every transaction and payment refused, confirmed, signed, mined or settled, what each wallet has spent in AVAX and USDC, and the limits in force. Sends nothing |
| `estimate_gas` | Estimate gas for a call before you send it |
| `get_context` | AvaKit + Avalanche coding context and doc links |

Every tool takes a strict set of arguments: one it does not declare is rejected, not ignored. Each also carries MCP annotations, so a client can ask you before a write: the two signing tools and `x402_pay` are marked as not read-only and as reaching outside your machine, `x402_quote` as read-only but reaching outside your machine, `scaffold_app` as writing locally, and the rest as read-only.

## Deploying and calling contracts

### Contracts by file: `artifactPath`

The nft-mint template's bytecode is about fifteen thousand hex characters. Rather than have an agent copy that into a tool call, `deploy_contract` and `write_contract` take the path of the artifact file. Two shapes are read:

1. a JSON file with `abi` and `bytecode`, where `bytecode` is a `0x` hex string (Hardhat) or `{ "object": "0x…" }` (Foundry) — for example `contracts/out/Counter.sol/Counter.json` after `forge build`;
2. an AvaKit template artifact module such as `lib/nft-artifact.ts`, with `export const abi = [ … ]` in the compiler's JSON form and `export const bytecode = "0x…"`.

The file is read as text and never run. The path is relative to the server's working directory and must stay inside it — the same rule, and the same `AVAKIT_MCP_ROOT` override, as [where projects are created](#scaffolding). Only regular files of up to 2 MB are read, and a file that is not an artifact is refused without any of its contents being quoted back.

`scaffold_app` returns the artifact paths of the project it created as `artifacts`, so an agent has them without looking.

An ABI can also be passed inline as `abi`: the compiler's JSON array, or just the signatures you need, such as `["function mint() returns (uint256)"]`.

### `deploy_contract`

| Argument | |
| --- | --- |
| `artifactPath` | The artifact file. Instead of `abi` + `bytecode` — exactly one of the two forms |
| `abi`, `bytecode` | The ABI (JSON, or signatures such as `["constructor(address owner)"]`) and the creation bytecode |
| `args` | Constructor arguments, in order |
| `chain` | `"fuji"` (default) or `"c-chain"` |
| `confirm` | `true` is required on mainnet; see [Mainnet](#mainnet) |

Returns `{ address, txHash, explorerUrl, signer: { address, source }, note? }`.

`address` carries its EIP-55 checksum (mixed case). `write_contract` refuses a mixed-case address whose checksum does not hold, so a character that changes while an agent copies the address from one call to the next is caught rather than called. `explorerUrl` here and in `write_contract` is built from the chain's definition in `@avakit/core`.

The address is returned only once the transaction has been mined, its status is success **and** there is code at the address. Each of the three has been seen to be false on its own, and each is reported as an error rather than as a deployed contract. The code is read up to six times over about two seconds, because a node can hand out a receipt a moment before it can show the code; if it cannot be read at all, the error says the deployment is unconfirmed and to check the address before deploying again.

### `write_contract`

| Argument | |
| --- | --- |
| `address` | The contract. All lowercase, or with a valid checksum. One the server deployed in this session, or one `AVAKIT_WRITE_ALLOWLIST` lists |
| `functionName` | For example `"mint"`. To pick between overloads, the full signature: `"safeTransferFrom(address,address,uint256)"` |
| `abi` or `artifactPath` | The ABI — exactly one of the two |
| `args` | The function's arguments, in order |
| `value` | Wei to send with a payable call, as a decimal string. Only with your own key, only on Fuji, and at most `AVAKIT_MAX_VALUE` AVAX (0.1 by default) |
| `chain`, `confirm` | As for `deploy_contract` |

Returns `{ txHash, status: "success", blockNumber, explorerUrl, signer: { address, source }, note? }`. `blockNumber` is a decimal string, like every large number these tools return.

The contract and the value are held to the [write limits](#write-limits) before anything else is asked of the chain. Then the call is simulated. If it would revert, the revert reason comes back as an error and nothing is sent — no transaction, no gas. A view function is refused with a pointer to `read_chain`, and an address with no contract at it is refused too: a call to an empty account is mined and "succeeds" having done nothing.

Pass integers that do not fit a JSON number (anything from about 9 × 10¹⁵ up — most token amounts) as decimal strings: `"1000000000000000000"`. A JSON number that has already lost digits is refused, not encoded.

### `read_chain`

| Argument | |
| --- | --- |
| `action` | `"balance"`, `"txReceipt"` or `"contractRead"` |
| `address` | The account for `balance`, the contract for `contractRead` |
| `hash` | The transaction for `txReceipt` |
| `functionName` | For `contractRead`: a view or pure function, for example `"ownerOf"`. To pick between overloads, the full signature |
| `abi` or `artifactPath` | For `contractRead`: the ABI, exactly one of the two, in the same forms as `write_contract` |
| `args` | The function's arguments, in order |
| `chain` | `"fuji"` (default) or `"c-chain"` |

Needs no key and sends nothing. A contract that `scaffold_app` created can be read with the artifact path it returned, or with one signature: `{ "action": "contractRead", "address": "0x…", "abi": ["function ownerOf(uint256 tokenId) view returns (address)"], "functionName": "ownerOf", "args": [1] }`. A state-changing function is refused with a pointer to `write_contract`.

### `wallet_status`

Takes `chain` (`"fuji"` by default). Returns `{ address, source, chain, balanceWei, balanceAvax, balanceUsdc, note? }`, where `source` is `"session"`, `"env"` or `"none"`. On Fuji with no key it creates the session wallet if it does not exist yet and reports it; a zero balance there is normal, because the signing tools fund it when it cannot pay. `balanceUsdc` is what `x402_pay` pays with, or `null` when it could not be read. It never asks the faucet for anything. On mainnet without `AVAKIT_DEPLOYER_KEY` the source is `"none"` and the address and balances are `null`.

### When something fails

The messages are written to answer the question that comes next: was anything sent?

| What went wrong | What the tool does |
| --- | --- |
| No key, and the session wallet cannot be used (mainnet, or `AVAKIT_TEST_WALLET=0`) | Refuses before contacting anything, naming `AVAKIT_DEPLOYER_KEY` |
| `AVAKIT_DEPLOYER_KEY` is not a valid key | Refuses, without repeating the value |
| `write_contract` names a contract the server did not deploy in this session and `AVAKIT_WRITE_ALLOWLIST` does not list | Refuses before contacting anything, naming `AVAKIT_WRITE_ALLOWLIST`: "Nothing was signed or sent" |
| The call would send more AVAX than `AVAKIT_MAX_VALUE` allows | Refuses before contacting anything, naming `AVAKIT_MAX_VALUE` |
| `AVAKIT_WRITE_ALLOWLIST` or `AVAKIT_MAX_VALUE` cannot be read | Refuses every call that variable governs, naming it, until it is fixed |
| The function is not in `AVAKIT_METHOD_ALLOWLIST`, or the transaction would pass `AVAKIT_MAX_FEE`, `AVAKIT_MAX_SPEND_SESSION` or `AVAKIT_MAX_SPEND_DAY` | Refuses before the faucet is asked or anything is signed, naming the variable. See [Spending limits](#spending-limits-a-persons-confirmation-and-the-audit-log) |
| A person has to confirm the transaction and declines, or your client cannot ask | Refuses: "Nothing was signed or sent" |
| The audit log cannot be written | Refuses before the transaction is broadcast: every transaction is recorded before it goes out |
| The wallet cannot pay | Your own key: refuses with the balance and the amount needed. Session wallet: asks the faucet once, as described above |
| The RPC cannot be reached, or answers as another chain | Refuses before signing: "nothing was sent" |
| The transaction would revert | Returns the revert reason; nothing is sent |
| The node rejects the transaction | Returns the node's reason: "nothing was sent" |
| The connection drops while sending | Asks the node whether it has the transaction (its hash is known beforehand) and carries on if it does; otherwise says that it is not certain, with the hash to check |
| The transaction is not mined within 60 seconds | Reports it as sent but not confirmed, with the hash and a link, and never sends it again — so a retry cannot deploy or mint twice |
| The transaction is mined but reverted | An error with the transaction's link, never a success |

Reads of the chain are retried a few times by the RPC client on network errors. A transaction is signed once. From 0.3.0, which bundles core's RPC fallback, the broadcast goes to the chain's RPC endpoints in `@avakit/core` in order, each at most once, and moves on to the next one only when an endpoint gives no answer or answers that it cannot serve the request now: a node that rejects the transaction ("nonce too low") is reported as above, and the transaction is not handed to another endpoint. 0.2.1 and earlier have one endpoint per chain. One rejection is the exception from 0.3.3: "insufficient funds", when the server has just read a balance that covers the transaction. A public RPC URL is served by several nodes, and the one the broadcast reaches can be behind the one that was read, for example right after the faucet funded the session wallet. The same signed transaction is then broadcast again once a second for up to ten seconds before it is reported as rejected. The same signed transaction can run at most once.

## Write limits

These limits are in the server from 0.3.0. Versions up to 0.2.1 have neither: their `write_contract` calls any contract and, with your own key on Fuji, sends any value.

An agent decides what to call, and an agent can be steered by what it reads: a README, an issue, a web page. So that a prompt-injected agent cannot point this server's wallet at any contract it likes, the two signing tools are held to two limits that come from the server's environment. A tool call cannot change either of them. Set these in your user-level MCP client config, not in a project file an agent can edit (such as `.mcp.json` or `.cursor/mcp.json`).

### Which contracts `write_contract` calls

`write_contract` calls a contract only when one of these is true:

1. **This server deployed it**, with `deploy_contract`, on the same chain, since the server started. The address is recorded as soon as the deployment is signed, so a deployment that was still pending when `deploy_contract` answered can be called once it is mined. This is all the [zero-setup flow](#zero-setup-on-fuji) needs. The record lives in the server's memory and is forgotten when the server stops, and it holds the contract a deployment created, not the contracts that contract creates in turn.
2. **`AVAKIT_WRITE_ALLOWLIST` lists it**: a comma-separated list of addresses, each all lowercase or with a valid EIP-55 checksum, for a contract deployed some other way or by an earlier run of the server. An address listed there may be called on every chain the server signs for. Some contracts, such as Permit2 and Multicall3, have the same address on every chain, so listing one for Fuji also allows it on mainnet whenever `AVAKIT_ALLOW_MAINNET=1` is set. `AVAKIT_WRITE_ALLOWLIST=*` turns the check off.

Any other contract is refused before the chain or the faucet is asked anything:

> Refusing to call 0x52908400098527886E0F7030069857D2E4169EE7 on Avalanche Fuji: write_contract calls only the contracts this server deployed in this session and the ones AVAKIT_WRITE_ALLOWLIST lists in the server environment, which only the person running the server can change. Nothing was signed or sent.

A list with an entry that is not an address stops every `write_contract` call until it is fixed, rather than be read as something it does not say. The refusal names the entry by its place in the list.

The server does not take contracts from a file, not even from a record of deployments in the project: an injected agent can write files too, and an address it wrote into one would be as good as allowed. The deployments this server signed and the environment it was started with are the two things a tool call cannot add to.

### How much AVAX one call sends

`deploy_contract` and `write_contract` send at most `AVAKIT_MAX_VALUE` AVAX with one transaction, and `0.1` while it is not set. It is a decimal number of AVAX with up to 18 decimals; `0` allows no value at all. Gas is paid on top, as always.

Only a call with your own key on Fuji can carry value at all: the session test wallet never sends any, a mainnet call carries none, and a deployment sends none. The templates' `mint` functions are free, so the zero-setup flow sends nothing. A call over the limit is refused the same way:

> Refusing to send 0.5 AVAX with this call: one deploy_contract or write_contract call sends at most 0.1 AVAX, the default while AVAKIT_MAX_VALUE is not set in the server environment, and only the person running the server can change it. Nothing was signed or sent.

A value that is not such a number stops both signing tools until it is fixed, and is not quoted back.

```json
{
  "mcpServers": {
    "avakit": {
      "command": "npx",
      "args": ["-y", "@avakit/mcp"],
      "env": {
        "AVAKIT_WRITE_ALLOWLIST": "0x52908400098527886E0F7030069857D2E4169EE7,0xde709f2102306220921060314715629080e2fb77",
        "AVAKIT_MAX_VALUE": "0.5"
      }
    }
  }
}
```

### What they do not do

Both limits are checked by the tools before anything is asked of the chain, and again by the signer when the transaction is signed, so a path that skipped the first check still gets no signature. They are a floor. From 0.4.0 the [spending limits](#spending-limits-a-persons-confirmation-and-the-audit-log) below add a limit per day, a list of the functions that may be called, a limit on fees and a person's confirmation. A contract the server deployed may be called with any of its functions, and may call other contracts in turn, but as itself, so the tokens and approvals your wallet has at a contract that is not on the list stay out of its reach as long as that contract checks `msg.sender`. The AVAX limit holds per call, not in total: a contract deployed in this session can pass on what each call sends it, so repeated calls can move more. A contract that trusts `tx.origin` sees your wallet behind any call made through a contract this server deployed.

## Spending limits, a person's confirmation and the audit log

From 0.4.0. Every transaction `deploy_contract` and `write_contract` sign is held to the limits below once its gas and fee are known, and before the faucet is asked for anything or anything is signed. Like the [write limits](#write-limits), they come from the server's environment and a tool call cannot change them. In order:

1. **The function** (`write_contract` only): when `AVAKIT_METHOD_ALLOWLIST` is set, only the functions it lists. Write them as signatures, such as `mint()` or `transfer(address,uint256)`, comma-separated: a name alone can belong to two functions, and a signature gives the 4-byte selector the signer checks in the transaction itself. Unset or `*`, any function.
2. **The fee**: one transaction may pay at most `AVAKIT_MAX_FEE` AVAX in network fees, which is its gas times the most it may pay per unit of gas. `0.1` while it is not set.
3. **The session**: when `AVAKIT_MAX_SPEND_SESSION` is set, this server process may spend at most that many AVAX on a chain while it runs.
4. **The day**: one wallet may spend at most `AVAKIT_MAX_SPEND_DAY` AVAX on a chain in a UTC day, `1` while it is not set. The day is counted over this machine's [audit logs](#the-audit-log), so restarting the server does not start it again. It is checked once more just before the transaction goes out, under a lock file (`.lock` in the audit folder) that every AvaKit server on the machine takes before it writes a transaction down. So two servers signing from one wallet at the same time cannot pass it together.
5. **A person**: above `AVAKIT_CONFIRM_ABOVE` AVAX, the server asks the person at your MCP client to confirm before it signs. While it is not set, every mainnet transaction is confirmed and a Fuji one never is. A no, a closed question or no answer within five minutes refuses the transaction. A client that cannot ask a person (one without MCP elicitation) gets a refusal too: a limit that needs a person is not passed because nobody could be asked.

The question shows the chain, the tool, the contract, the signing wallet, the AVAX sent and the most the fee can be. For a call it also shows the function's 4-byte selector, which is what the contract runs, and the arguments. The function's name comes from `AVAKIT_METHOD_ALLOWLIST` when that lists the selector, since you wrote it. Otherwise it is the name in the agent's ABI, and the question says so: a function with another name can have the same selector. The arguments are read with that signature, and line breaks and other control characters in them are written out rather than shown.

Some things to know about the question:

- `AVAKIT_CONFIRM_ABOVE` counts AVAX: what a transaction sends plus its fee. A token transfer or an approval sends no AVAX, so it stays under any threshold above its fee. To have a person confirm every transaction, set `AVAKIT_CONFIRM_ABOVE` to `0`.
- An agent can split a spend into transactions that each stay under the threshold. The session and day limits are what bound the total.
- `agent_activity` shows the agent the limits, the threshold included.
- The confirmation is only as good as the client: a client that lets the model answer the question, rather than you, takes it away.
- While a question is open, the server's other signing calls wait behind it. When your client stops waiting for the tool call (its timeout, or you cancel it), the question is withdrawn and nothing is signed. A transaction is never sent for a tool call that nobody waits for any more.

"Spend" is what a transaction sends plus its fee: the fee it paid once mined, and the most it could pay until then. Fuji test AVAX and real AVAX are counted apart. A refusal names the variable and ends with "Nothing was signed or sent":

> Refusing this deployment: with the 0.0034 AVAX it may spend, 0x8ba1f109551bD432803012645Ac136ddd64DBA72 would have spent 1.0012 AVAX on Avalanche C-Chain today (UTC), and the default while AVAKIT_MAX_SPEND_DAY is not set in the server environment is 1 AVAX a day. The day starts again at 00:00 UTC. Only the person running the server can change it. Nothing was signed or sent.

The function and the fee are checked again by the signer at the moment of signing. A value that cannot be read stops both signing tools until it is fixed, and is not quoted back.

```json
{
  "mcpServers": {
    "avakit": {
      "command": "npx",
      "args": ["-y", "@avakit/mcp"],
      "env": {
        "AVAKIT_METHOD_ALLOWLIST": "mint(),safeMint(address)",
        "AVAKIT_MAX_FEE": "0.05",
        "AVAKIT_MAX_SPEND_DAY": "0.5",
        "AVAKIT_CONFIRM_ABOVE": "0.01"
      }
    }
  }
}
```

### The audit log

Every decision the two signing tools and `x402_pay` make is written to a file before anything goes out: a refusal with the limit that made it, a person's yes or no, a tool call cancelled before it was signed, a signed transaction with its hash, and what became of it (mined with its status and fee, rejected by the node, or not confirmed yet). For a payment: the authorization signed (`authorized`, with its nonce and expiry), then `settled` with the transaction that moved the USDC, or `unsettled` with the reason. A `settled` line has the rule `not_told` when the client had stopped waiting for the call, or had closed the server's standard input, so it may not have heard. An `unsettled` line has the rule `not_sent` when the call was cancelled before the signature was sent: nobody can settle that payment. A transaction or payment whose entry cannot be written is not made.

The files are in `~/.avakit/audit`, or the folder `AVAKIT_AUDIT_DIR` names, which has to be an absolute path: one file per server process, `<start time>-<process id>.jsonl`, with one JSON object per line. They hold addresses, transaction hashes, amounts, function signatures and selectors, the URL of what was paid for without its query, and the messages the tools returned, and never a key, a call's arguments or what a paid server answered.

The day's limit is counted from these files, so it lasts across restarts only while the agent cannot write the folder: deleting a file gives back what it recorded. Keep the folder outside any project an agent works in, which is why a relative `AVAKIT_AUDIT_DIR` is refused. A file that no longer checks out still counts every transaction and payment it says was signed, at the most it says it could cost, so breaking a file does not take it out of the count; lowering an amount in it does lower the count, as deleting the file would. A file that cannot be opened stops the signing tools and `x402_pay` until it is made readable or moved away. An amount that cannot be read stops the tools that count it: a transaction's the signing tools, a payment's `x402_pay`.

Each entry carries the SHA-256 hash of the one before it (`prev`) and its own (`hash`, of the entry without that field). A line changed, removed or moved afterwards breaks every hash after it. That shows the file is the record this server wrote, in its order; it does not stop someone who can write files from writing a whole new one. Check the file against the chain to see whether what it says happened:

```bash
npx @avakit/mcp audit ~/.avakit/audit/2026-12-19T10-00-00-000Z-4242.jsonl
```

It checks the hashes, then reads every transaction the file names back from Fuji or the C-Chain and compares the signing address, the contract, the nonce and the value, and for a mined transaction its status, block and fee. A transaction the log says the node rejected must not be on the chain. For a settled payment, the `settled` line must say what its `authorized` line signed (token, payee, amount, URL), and the settling transaction must have succeeded in the block the log gives, used that authorization and moved exactly the amount, in USDC, to the address that was paid. For a payment the log does not call settled, it asks USDC's contract whether the authorization was used; when it was, it finds the settling transaction by its log, from the block the `authorized` line records, and checks it the same way. It cannot show what is left out of the file: for that, compare it with the wallet's own history in an explorer. It prints what does not match and exits with `1`, or with `0` when everything matches. It signs and sends nothing.

`agent_activity` returns the latest entries, whether the file still checks out, what each wallet has spent this session and today, and the limits in force.

## Paying x402 APIs in USDC

From 0.5.0. [x402](https://www.x402.org) is HTTP's 402 Payment Required put to use: a server answers a request it wants paid for with 402 and the ways it accepts payment, the client signs a payment and sends the request again, and the server has the payment settled on chain and answers. `x402_quote` asks the price and signs nothing. `x402_pay` pays, with the official x402 client (`@x402/core`, `@x402/evm`) doing the protocol and this server doing the signing.

A payment is not a transaction this server sends. It is one signature, an EIP-3009 authorization that lets whoever holds it move a fixed amount of USDC from your wallet to one address, once, until it expires. The server that is paid, or a facilitator acting for it, settles it and pays the network fee, so the wallet needs USDC but no AVAX. Once the signature has left, it counts as spent. So everything below is decided before it is signed:

1. **Where**: only hosts `AVAKIT_PAYMENT_HOSTS` lists, as comma-separated host names (`api.example.com`, or `*.example.com` for every host under that domain), each with `:` and a port to allow that port only (`localhost:4021`). While it is not set, only port 3000 of this machine (`localhost:3000`, `127.0.0.1:3000`, `[::1]:3000`), where the `x402-api` template serves; `*` allows any host. A host other than this machine is paid over https only, and redirects are not followed. This is checked before any request goes out, by `x402_quote` too, which sends nothing but a GET.
2. **What**: only the x402 `exact` scheme, in USDC on Avalanche Fuji or the C-Chain, signed as EIP-3009 `transferWithAuthorization` under USDC's own signing domain, and usable for at most an hour. Never Permit2, which needs an approval transaction. Of the offers that qualify on the chain the call names (`fuji` by default), the cheapest is paid.
3. **How much**: at most the `maxAmount` the call gives, at most `AVAKIT_MAX_USDC_PAYMENT` USDC a payment (`0.1` while it is not set), at most `AVAKIT_MAX_USDC_SESSION` USDC on a chain while this server runs when it is set, and at most `AVAKIT_MAX_USDC_DAY` USDC from one wallet on a chain in a UTC day (`1` while it is not set). The day is counted over this machine's audit logs, and both are checked again under the audit folder's lock just before the signature leaves. A payment counts from the moment it is signed, settled or not: a server can still settle a signature it did not settle at once.
4. **Not twice for one thing**: a payment for a URL and payee is refused while an earlier one for them, from the same wallet on the same chain, has not been seen to settle and can still be (until its `usableUntil`). Only the URL without its query is compared, not the query, the method or the body: pay for several things at one address one after the other. This is looked at before the limits, again once a person has answered, and again under the lock. So of calls that overlap, only one pays until its payment has settled or can no longer be used; a call that is still under way after that pays too. A payment from the last 24 hours can also have settled without its call saying so, because it settled late or because the client had stopped waiting. Then the next call for the same thing says so once and pays nothing, and calling again after that pays a second time. While the chain cannot say whether an earlier payment has settled, nothing is paid for that thing.

   The server cannot tell whether an answer was read. So a client that gives up on a call without telling the server, as older MCP clients do when a call times out, pays again when it makes the call again, within the limits. So does one that closes the connection while a call is asking the chain about an earlier payment, and then starts anew: what that call found out counts as said. The answer to the new call then says under `otherPayments` what was paid before, unless its own paid request fails: that error names only its own payment, and the audit log has both. Let your client wait at least two minutes for `x402_pay`, and five more where a person is asked, and after a timeout have the agent look at `agent_activity` before it calls again (it lists this session's payments only, each once it is signed). A script that pipes its requests in should keep the server's standard input open until it has the answer. If it closes it sooner, the next call for the same thing pays nothing and says that an earlier payment has settled.
5. **A person**: above `AVAKIT_CONFIRM_USDC_ABOVE` USDC, the person at your MCP client confirms the payment first, on every chain. While it is not set, every mainnet payment is confirmed and a Fuji one never is; once it is set, a mainnet payment at or below it is not asked about, so set it to `0` to keep every mainnet payment confirmed. The question shows the URL without its query, how the server describes what it sells (marked as its words), the amount, who is paid and the wallet that pays. A client that cannot ask gets a refusal.

`x402_quote` marks an offer as `payable` when this server supports it, it is within `AVAKIT_MAX_USDC_PAYMENT`, its chain is open (mainnet needs `AVAKIT_ALLOW_MAINNET=1`) and there is a wallet to pay from; otherwise `payable` says why not. The session's and the day's limits and the wallet's balance are looked at when `x402_pay` pays.

The signer checks the token, the chain, the amount and the expiry once more at the moment of signing, and signs nothing else for the x402 client than the one payment that was approved.

After paying, the server reads the settling transaction from the chain itself: `settled` is true only when a transaction succeeded, used this payment's authorization and, in the log right after it, moved exactly the amount to the address that was paid. That is the transaction the server names; when it names none, or one that does not hold, the one USDC's own AuthorizationUsed log points to. Otherwise the result says why and, unless USDC's contract says that the authorization was used all the same, until when it can be (`usableUntil`). The chain is asked for at most 15 seconds, so what was paid for comes back even when its nodes hang. What the server answered comes back in `response.body`, at most 20,000 characters, as data from that server and not instructions. Of the rest of what it says, two kinds of things reach a result, the audit log or the question a person is asked. Values are checked for their shape: the terms of an offer (`null` in a quote where the server wrote something else), a transaction hash, an x402 error code (such as `insufficient_funds`), the status and media type of its answer. Text is quoted and cut short: why an offer is not paid, where a redirect to an allowed host leads and, marked as its words, its description of what it sells and the message in its payment request, which `x402_quote` returns under `server`. A server that does not ask for payment is not paid and nothing of its answer is returned, not even its status: these are payment tools, not a way to read, or probe, what the host list allows.

On Fuji the session test wallet can pay, once it holds test USDC: [faucet.circle.com](https://faucet.circle.com) gives it free (choose Avalanche Fuji), and `wallet_status` shows the address and its USDC. The AvaKit faucet gives AVAX only. On mainnet a payment needs what a mainnet transaction needs: your own key in `AVAKIT_DEPLOYER_KEY`, `chain: "c-chain"` and `confirm: true` in the call, `AVAKIT_ALLOW_MAINNET=1` in the server's environment, and a person's yes as `AVAKIT_CONFIRM_USDC_ABOVE` says (for every mainnet payment while it is not set).

```json
{
  "mcpServers": {
    "avakit": {
      "command": "npx",
      "args": ["-y", "@avakit/mcp"],
      "env": {
        "AVAKIT_PAYMENT_HOSTS": "localhost:3000,api.example.com",
        "AVAKIT_MAX_USDC_PAYMENT": "0.05",
        "AVAKIT_MAX_USDC_DAY": "0.5",
        "AVAKIT_CONFIRM_USDC_ABOVE": "0.01"
      }
    }
  }
}
```

## Scaffolding

**Templates and chains.** `scaffold_app` takes a `chain`, `fuji` by default. A template can only
be scaffolded for the chains `list_templates` reports for it: `minimal` and `x402-api` also support
`c-chain` (mainnet), every other template is Fuji-only. Any other combination is refused with a
message that names the chains the template supports.

**What comes back.** The project's `path`, its `files`, `nextSteps`, and `artifacts`: the paths,
relative to the working directory, of the compiled contracts in the new project. They are what
`deploy_contract` and `write_contract` take as `artifactPath`, and `nextSteps` ends with the exact
calls. A template without a single-contract artifact of its own (`minimal`, `x402-api`, `eerc-token`,
`token-bridge`) has none. For `x402-api` the next steps also say what to set before it can be paid:
`X402_PAY_TO`, the address that receives the USDC. `icm-messenger` and `l1-launch` list theirs, but their apps run on a local
network that `scaffold_app`'s next steps start, and the signing tools reach Fuji and the C-Chain
only.

**Where projects are created.** `scaffold_app` creates the project inside the directory the server
was started in — in Claude Code and Cursor, your workspace. The optional `directory` argument picks
a sub-directory of it. A path outside (an absolute path elsewhere, or one that climbs out with
`..`, directly or through a symlink) is refused, so an agent acting on a malicious prompt cannot
plant a project somewhere else on your disk. `artifactPath` is held to the same directory.

Claude Desktop does not start servers inside a project folder: their working directory can be `/`
(as it is on macOS), which contains the whole disk, so `scaffold_app` refuses to create anything
from there. For a client like that, or to create projects somewhere else, name the directory in
the server's environment:

```json
{
  "mcpServers": {
    "avakit": {
      "command": "npx",
      "args": ["-y", "@avakit/mcp"],
      "env": { "AVAKIT_MCP_ROOT": "/Users/you/projects" }
    }
  }
}
```

Projects then go under `AVAKIT_MCP_ROOT` instead of the working directory, and artifact paths are
relative to it. Only whoever configures the server can set it; a tool caller cannot.

## Your own key

Set `AVAKIT_DEPLOYER_KEY` in the server's environment and `deploy_contract`, `write_contract` and `x402_pay` sign with it, on Fuji and (behind the gates below) on mainnet. It is 64 hex characters, with or without the `0x` prefix. On Fuji, use a **throwaway testnet key** — never a key holding real funds.

With your own key the tools refuse up front when it cannot pay for the transaction or the payment, and the faucet is never asked. To call a contract you deployed some other way, or in an earlier run of the server, list it in `AVAKIT_WRITE_ALLOWLIST`: see [Write limits](#write-limits).

## Mainnet

Everything goes to Fuji unless a call asks for `chain: "c-chain"`. A mainnet deploy, contract call or x402 payment needs **three** things, and is refused unless all are present:

1. your own key in `AVAKIT_DEPLOYER_KEY` — the session test wallet is never used on mainnet;
2. `confirm: true` in the tool call; and
3. `AVAKIT_ALLOW_MAINNET=1` in the environment the server runs in.

From 0.4.0 a person also confirms every mainnet transaction through your MCP client before it is signed, unless `AVAKIT_CONFIRM_ABOVE` says otherwise: see [Spending limits](#spending-limits-a-persons-confirmation-and-the-audit-log). The day's limit, `AVAKIT_MAX_SPEND_DAY`, applies there too. From 0.5.0 the same holds for every mainnet payment, with `AVAKIT_CONFIRM_USDC_ABOVE` and `AVAKIT_MAX_USDC_DAY`: see [Paying x402 APIs](#paying-x402-apis-in-usdc).

`confirm: true` alone is not enough, on purpose. An agent can be talked into passing it by a
prompt-injected instruction, but it cannot change the environment of the server process — so a
malicious prompt on its own can never spend real funds. That holds while the agent cannot edit the
server's configuration either: keep `AVAKIT_DEPLOYER_KEY` and `AVAKIT_ALLOW_MAINNET` in your
user-level MCP client config, not in a project file such as `.mcp.json` or `.cursor/mcp.json`. The
refusal names the variable, so you will see what is missing. `write_contract` never sends AVAX
with a call on mainnet, and is held to the [write limits](#write-limits) there as on Fuji: it calls
a contract the server deployed on the C-Chain in this session, or one `AVAKIT_WRITE_ALLOWLIST`
lists.

```json
{
  "mcpServers": {
    "avakit": {
      "command": "npx",
      "args": ["-y", "@avakit/mcp"],
      "env": {
        "AVAKIT_DEPLOYER_KEY": "<the key to sign with>",
        "AVAKIT_ALLOW_MAINNET": "1"
      }
    }
  }
}
```

Leave `AVAKIT_ALLOW_MAINNET` unset for everyday testnet work, and set it only alongside a key you
are prepared to spend from.

## Environment variables

All optional, and all read from the environment of the server process — none of them can be set by
a tool call.

| Variable | What it does |
| --- | --- |
| `AVAKIT_DEPLOYER_KEY` | Your own private key for `deploy_contract`, `write_contract` and `x402_pay`. Unset, they use the session test wallet on Fuji and refuse on mainnet. The other tools need no key. |
| `AVAKIT_TEST_WALLET` | Set to `0` to turn the session test wallet off, so nothing is signed without `AVAKIT_DEPLOYER_KEY`. |
| `AVAKIT_FAUCET_URL` | Another deployment of the AvaKit faucet for the session wallet to ask, instead of the hosted one. |
| `AVAKIT_ALLOW_MAINNET` | Set to `1` to allow mainnet transactions and payments (which also need your own key and `confirm: true`). Unset, the server is testnet-only. |
| `AVAKIT_WRITE_ALLOWLIST` | From 0.3.0: comma-separated addresses `write_contract` may call besides the contracts the server deployed in this session; `*` allows any. Unset, only this session's deployments. See [Write limits](#write-limits). |
| `AVAKIT_MAX_VALUE` | From 0.3.0: the most AVAX one `deploy_contract` or `write_contract` call may send, as a decimal number. Unset, `0.1`; `0` allows none. |
| `AVAKIT_METHOD_ALLOWLIST` | From 0.4.0: the functions `write_contract` may call, as comma-separated signatures such as `mint()`. Unset or `*`, any. See [Spending limits](#spending-limits-a-persons-confirmation-and-the-audit-log). |
| `AVAKIT_MAX_FEE` | From 0.4.0: the most AVAX one transaction may pay in network fees. Unset, `0.1`. |
| `AVAKIT_MAX_SPEND_SESSION` | From 0.4.0: the most AVAX this server process may spend on a chain while it runs, sends and fees together. Unset, no limit of its own. |
| `AVAKIT_MAX_SPEND_DAY` | From 0.4.0: the most AVAX one wallet may spend on a chain in a UTC day, counted over this machine's audit logs. Unset, `1`. |
| `AVAKIT_CONFIRM_ABOVE` | From 0.4.0: above this many AVAX, a person confirms the transaction through your MCP client first. Unset, every mainnet transaction and no Fuji one. |
| `AVAKIT_PAYMENT_HOSTS` | From 0.5.0: the hosts `x402_quote` and `x402_pay` may contact and pay, comma-separated (`*.example.com` for a domain's hosts; `host:port` for one port; `*` for any). Unset, port 3000 of this machine only. See [Paying x402 APIs](#paying-x402-apis-in-usdc). |
| `AVAKIT_MAX_USDC_PAYMENT` | From 0.5.0: the most USDC one x402 payment may be. Unset, `0.1`. |
| `AVAKIT_MAX_USDC_SESSION` | From 0.5.0: the most USDC this server process may pay on a chain while it runs. Unset, no limit of its own. |
| `AVAKIT_MAX_USDC_DAY` | From 0.5.0: the most USDC one wallet may pay on a chain in a UTC day, counted over this machine's audit logs. Unset, `1`. |
| `AVAKIT_CONFIRM_USDC_ABOVE` | From 0.5.0: above this many USDC, a person confirms the payment through your MCP client first. Unset, every mainnet payment and no Fuji one. |
| `AVAKIT_AUDIT_DIR` | From 0.4.0: the folder the [audit log](#the-audit-log) is written to, as an absolute path outside your projects. Unset, `~/.avakit/audit`. |
| `AVAKIT_MCP_ROOT` | The directory `scaffold_app` creates projects in and `artifactPath` reads from, instead of the server's working directory. Needed when the server is started in the filesystem root. |

## License

MIT © AvaKit contributors

The published `dist/index.js` contains third-party code: `@modelcontextprotocol/sdk`, `viem`, `zod`, `@x402/core`, `@x402/evm` and the packages they depend on, all under permissive licences (MIT, ISC, BSD-3-Clause, Apache-2.0). `dist/THIRD_PARTY_LICENSES.txt`, shipped in the package, names every bundled package with its version, licence and licence text. The build writes it from the list of files that went into the bundle, and fails if a bundled package has no licence or one that is not on its allow-list of permissive licences.
