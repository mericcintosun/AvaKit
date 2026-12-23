# @avakit/mcp

## 0.5.0

### Minor Changes

- cfc5d25: Pay x402 APIs in USDC: `x402_quote` asks what a resource costs and signs nothing, and `x402_pay` signs one EIP-3009 authorization in USDC on Fuji or the C-Chain and checks the settling transaction on chain before it reports the payment as settled. It does not pay again from the same wallet on the same chain for the same URL and payee while an earlier payment for them can still be settled, says so once when one from the last 24 hours settled without its call saying so, and says in its answer how many others for them settled in that time, as far as this machine's audit logs show. Payments are held to new limits from the server's environment: `AVAKIT_PAYMENT_HOSTS` (port 3000 of this machine only while it is not set), `AVAKIT_MAX_USDC_PAYMENT` (0.1 by default), `AVAKIT_MAX_USDC_SESSION`, `AVAKIT_MAX_USDC_DAY` (1 by default) and `AVAKIT_CONFIRM_USDC_ABOVE` (every mainnet payment while it is not set). They go into the same audit log, which `avakit-mcp audit` now also checks for payments, and `wallet_status` shows the USDC balance. `scaffold_app` can create the new `x402-api` template, an API to try this on, and its next steps say what to set before it can be paid.
  
  The audit log of another server on the machine that is there and cannot be read now stops the signing tools, instead of being left out of the day's limit, and a full disk no longer leaves half a line in a log. `avakit-mcp audit` says that it cannot show what is left out of a file.

### Patch Changes

- Updated dependencies [b0cf90f]
- Updated dependencies [1eb559a]
  - create-avalanche-app@0.6.0

## 0.4.0

### Minor Changes

- 599740e: Spending limits, a person's confirmation and an audit log for `deploy_contract` and `write_contract`.
  
  - **Limits from the server's environment**, checked once a transaction's gas and fee are known and before the faucet is asked or anything is signed: `AVAKIT_METHOD_ALLOWLIST` (the functions `write_contract` may call, as signatures such as `mint()`), `AVAKIT_MAX_FEE` (the most one transaction may pay in fees, 0.1 AVAX by default), `AVAKIT_MAX_SPEND_SESSION` (what this server may spend on a chain while it runs) and `AVAKIT_MAX_SPEND_DAY` (what one wallet may spend on a chain in a UTC day, 1 AVAX by default). The function and the fee are checked again by the signer.
  - **A person's confirmation**: above `AVAKIT_CONFIRM_ABOVE` AVAX the server asks the person at the MCP client to approve the transaction, through MCP elicitation, before it signs. While it is not set, every mainnet transaction is confirmed and no Fuji one is. A client that cannot ask gets a refusal. The question shows the function's selector and the call's arguments, and says whether the function's name is the agent's or the allowlist's. The threshold counts AVAX only: set it to `0` to confirm token transfers too.
  - **Nothing is sent for a tool call the client gave up on**: when the client stops waiting (its timeout, or a cancel), an open question is withdrawn and the transaction is not signed. While a question is open, which can be up to five minutes, the other signing calls wait behind it.
  - **An audit log**: every decision (refused, declined, confirmed, signed, mined, rejected, unconfirmed) is written to `~/.avakit/audit`, or `AVAKIT_AUDIT_DIR`, one file per server process, each line chained to the one before by its SHA-256 hash. A transaction whose entry cannot be written is not sent. The new `agent_activity` tool shows the latest entries, whether the file still checks out, what each wallet has spent and the limits in force.
  - **`avakit-mcp audit <file>`** checks an audit file against Fuji and the C-Chain: every transaction it names is read back and compared, so a log rewritten with fresh hashes is caught too. It exits with 0 when everything matches.
  
  Also: a JSON ABI whose function, event or error name is not a Solidity identifier is refused, and a broadcast answered "already known" counts as sent, and one answered "nonce too low" as not certain, rather than as rejected.
  
  What changes for you: a mainnet transaction now needs a client that can ask you (or `AVAKIT_CONFIRM_ABOVE` set), and a wallet that spends more than 1 AVAX on a chain in a day needs `AVAKIT_MAX_SPEND_DAY` raised.

## 0.3.3

### Patch Changes

- 3b73963: The first deployment from the temporary test wallet no longer fails with "insufficient funds" right after the faucet funded it. A public RPC URL is served by several nodes, and the transaction could reach one that had not seen the funds yet. When a node refuses a transaction for insufficient funds although the server has just read a balance that covers it, the server now sends the same signed transaction again, once a second, for up to ten seconds. It is the same transaction every time, so nothing can be sent twice. Every other refusal is reported at once, as before.

## 0.3.2

### Patch Changes

- Updated dependencies [5a9f6d7]
  - create-avalanche-app@0.5.1

## 0.3.1

### Patch Changes

- f8d2259: Released with the `@avakit/core` it bundles, whose temporary (burner) wallet now signs EIP-712 typed data only for the chain it is on. The server does not contain that wallet, and its tools work as before.

## 0.3.0

### Minor Changes

- 08c3bea: `write_contract` now calls only the contracts the server deployed in the same session and the ones listed in `AVAKIT_WRITE_ALLOWLIST` (`*` allows any), and one `deploy_contract` or `write_contract` call sends at most `AVAKIT_MAX_VALUE` AVAX (0.1 by default). A refusal names the variable to change and says that nothing was signed or sent. The limits apply to each call: repeated calls are not capped, and a contract the server deployed can pass on the calls and AVAX it receives. If you call a contract deployed outside the current server session, list its address in `AVAKIT_WRITE_ALLOWLIST`.

### Patch Changes

- 2398655: The eerc-token template is pinned to the 2026-08-31 security fixes of `ava-labs/EncryptedERC`, so `npm run deploy:eerc`, which at the old pin stopped at its compile step on a clean machine and would otherwise have deployed verifiers that reject every proof the app makes and accept forged ones, now deploys an instance the app can register, mint, transfer and burn on, and new apps start on a shared Fuji instance deployed the same way (`@avakit/mcp` is released with it because the server pins the scaffolder it ships).
- 0dad431: The three templates that need Avalanche CLI (`icm-messenger`, `l1-launch` and `token-bridge`) are now marked experimental in their manifests: the wizard labels them in the list and warns once one is chosen, a non-interactive `--template` run prints the same warning before it scaffolds, `--help` names them, `listTemplates()` reports every template's `status`, and the MCP server's `list_templates` shows it too, because the server ships this scaffolder.
- b6294bc: When the AvaKit faucet does not fund the session test wallet, the server now gives a reason of its own for every code the faucet can answer with: a paused faucet is reported as paused until further notice rather than "out of test AVAX", a spent daily limit as the daily limit for all callers being reached, with the time until it resets, and the limit for your network no longer calls itself hourly, because the faucet gives the same answer after ten failed attempts in five minutes; a rejected address, a chain the faucet does not serve, a contract recipient and a URL that is not the faucet's `/fund` endpoint each get their own reason, and a failure on the faucet's side names what it reported. Neither new refusal is asked again. `@avakit/mcp` is also released for the `@avakit/core` it bundles, which now reads a pause as `"paused"`.
- 763ddf0: `@avakit/mcp` now declares Node.js 22 or newer in `engines.node`, which the scaffolder it installs (`create-avalanche-app`) already required; Node.js 20 reached end of life in April 2026.
- d2df8f4: When a chain's RPC endpoint fails a request (it cannot be reached, gives no answer within 10 seconds, answers with an HTTP error, or answers that it is busy, behind, over a limit or without the method), `getPublicClient`, the new `getRpcTransport(chain)` and the temporary (burner) wallet move on to the chain's next endpoint: Fuji and C-Chain try Allnodes' PublicNode after Ava Labs' public API, and a custom chain can list its own in the new optional `rpcUrls`, read through `rpcEndpoints(chain)`. A node's answer about the request itself, such as a revert, "nonce too low" or "insufficient funds", is returned as that node gave it and never sent on to another endpoint, and a call that fails at every endpoint rejects with the new `RpcEndpointsError`, which names each endpoint by its origin (never a password or API key from the URL), says how each failed and keeps viem's error for the last one as its `cause`. `toViemChain(chain).rpcUrls.default.http` and the `wallet_addEthereumChain` request that `ensureChain` makes now list every endpoint, primary first; the burner sends each transaction through one endpoint whose node has confirmed the chain, and the reads it forwards now have the same 10-second limit and keep the node's JSON-RPC error code and data, so a revert no longer reaches the app as "An unknown RPC error occurred.". A call that gets no answer at any endpoint can now take up to four attempts × the number of endpoints × 10 seconds (80 seconds on Fuji and C-Chain, against 40 before), and `@avakit/mcp` is released with this change because it bundles `@avakit/core`.
- 5657374: The token-bridge template's bridge contracts (`ERC20TokenHome`, `ERC20TokenRemote` and `TeleporterRegistry` in `lib/ictt-artifacts.json`) are now the build of `ava-labs/icm-contracts` v1.0.9 that the AvaKit repository repeats and compares byte for byte on every change, with the same code and ABI as before and only the metadata hash at the end of each bytecode changed; `@avakit/mcp` is released with it because the server pins the scaffolder it ships.
- Updated dependencies [2398655]
- Updated dependencies [0dad431]
- Updated dependencies [485ca7b]
- Updated dependencies [5657374]
  - create-avalanche-app@0.5.0

## 0.2.1

### Patch Changes

- 8e2ed22: Scaffolded apps now install with npm 10, the npm that ships with Node.js 22. The social login SDK they all include (`@web3auth/modal`) lists vitest among its runtime dependencies, and the peer dependencies that brings in made npm 10 stop with "Cannot read properties of null (reading 'edgesOut')". Every app now has an `.npmrc` with `legacy-peer-deps=true`; it lists every peer it needs as a dependency of its own, so nothing is lost. `@avakit/mcp` is released with it, because the server pins the scaffolder it ships.
- Updated dependencies [8e2ed22]
  - create-avalanche-app@0.4.3

## 0.2.0

### Minor Changes

- d963a43: An agent can now go from a prompt to a minted NFT on Fuji with no key to create: `deploy_contract` and the new `write_contract` sign with a session test wallet that lives only in the server's memory, works on Fuji only and is funded by the AvaKit faucet, contracts are passed by file with `artifactPath` (the paths `scaffold_app` now returns as `artifacts`), and the new `wallet_status` shows which wallet signs and what it holds.
  Mainnet still needs your own `AVAKIT_DEPLOYER_KEY`, `confirm: true` and `AVAKIT_ALLOW_MAINNET=1`, and `AVAKIT_TEST_WALLET=0` turns the session wallet off.
  `deploy_contract` now returns an address only once there is code at it, with its EIP-55 checksum, and every tool is annotated as read-only or not so a client can ask before a write.

### Patch Changes

- 431c3c9: `deploy_contract` now reports a deployment whose transaction reverted as an error
  instead of returning the address of a contract that was never created, and
  `scaffold_app` only creates projects inside the server's working directory (or
  `AVAKIT_MCP_ROOT`) and refuses a chain the template does not support. A server started
  in the filesystem root, as Claude Desktop does on macOS, has no project folder, so
  there `scaffold_app` needs `AVAKIT_MCP_ROOT` to name one. The mainnet gate
  `AVAKIT_ALLOW_MAINNET=1` is now documented in the README and in the tool description,
  and the registry listing no longer advertises minting.
- 34ff1b4: Scaffolded apps start on current dependency versions: every template now pins Next.js 16.4.6, React 19.3.1, viem 2.58.0, Tailwind CSS 4.3.5, lucide-react 1.74.0 and `@web3auth/modal` 11.4.3, all within the major versions they were already on. The packages' own dependencies move to the same versions: `@avakit/core` depends on viem 2.58.0, `@avakit/react` on `@radix-ui/react-dialog` 1.3.1, lucide-react 1.74.0 and tailwind-merge 3.7.0, `@avakit/mcp` and `@avakit/studio` on `@modelcontextprotocol/sdk` 1.32.2, zod 4.6.7 and viem 2.58.0, and the scaffolder itself on Ink 7.1.1 and React 19.3.1.
- 2ae6fbb: A file under the 2 MB artifact limit built to make the parser backtrack could keep the server busy for minutes, during which no tool answered; reading an artifact now takes time in proportion to its size. When `scaffold_app` creates a project in a sub-directory (`directory`), its first next step now changes into that path from where the agent stands, instead of into the project's name.
- cdfe3b1: The first `npx -y @avakit/mcp` on a machine is now a small download, so an MCP client no longer times out waiting for the server to connect: the server ships as one file with the MCP SDK, viem, zod and `@avakit/core` bundled into it (their licences are in `dist/THIRD_PARTY_LICENSES.txt`), and installs 48 packages instead of about 150.
  `avakit-mcp --version` prints the version and `avakit-mcp --help` a short usage text; on a slow network, run `npx -y @avakit/mcp --version` once before adding the server to a client.
- 2ee2ec4: `scaffold_app` now gives its next steps with npm (`npm install`, `npm run dev`). They used to say `pnpm install`, which fails on a machine that has only Node.js, and an agent follows those lines literally. `read_chain` takes a contract's ABI the way `write_contract` does: as `artifactPath` (one of the files `scaffold_app` returned) or as `abi`, which can be just the signature of the function. It picks overloads by full signature, refuses a state-changing function with a pointer to `write_contract`, and reports a failed read in one line.
- Updated dependencies [431c3c9]
- Updated dependencies [7eb0ec4]
- Updated dependencies [34ff1b4]
- Updated dependencies [40c8fc5]
- Updated dependencies [f71bacd]
- Updated dependencies [d8cdb7e]
- Updated dependencies [742c047]
- Updated dependencies [290b9d2]
- Updated dependencies [d13b8b8]
  - create-avalanche-app@0.4.2

## 0.1.27

### Patch Changes

- c61a23d: Harden the MCP tools. `scaffold_app` now validates the project name, so a
  prompt-injected agent can't write files outside the target directory.
  `deploy_contract` gates mainnet behind an `AVAKIT_ALLOW_MAINNET` server env
  opt-in (not just the caller-set `confirm`) and checks the deployer balance up
  front. `read_chain` and `deploy_contract` now bound their array/bytecode inputs.
- Updated dependencies [c61a23d]
- Updated dependencies [c61a23d]
  - create-avalanche-app@0.4.1
  - @avakit/core@0.2.1

## 0.1.26

### Patch Changes

- 018ebea: Remove the `--wallet` flag, and derive the scaffolded `@avakit/*` version pins per package.

  Every scaffold already ships all three wallets (a zero-setup burner, social login, and Core/MetaMask), so `--wallet` chose nothing — it's gone from the CLI, the wizard, the `scaffoldApp` API, the MCP `scaffold_app` tool, and telemetry. An old `-w <value>` invocation is consumed and ignored so it can't be mistaken for the project name.

  The `@avakit/core` and `@avakit/react` versions stamped into a scaffolded app are now derived per package at build time, instead of a single hand-maintained constant. The two packages version independently, and a single shared number could pin `@avakit/react@^0.3.0` while react was still 0.2.0 — breaking every `pnpm install`. Each app now pins exactly what shipped, even when the versions diverge.

- Updated dependencies [018ebea]
  - create-avalanche-app@0.4.0

## 0.1.25

### Patch Changes

- ba846e6: Rename the registry listing to `dev.avakit/avalanche`.

  The official MCP Registry's search matches server names, not descriptions — measured: a word that appears only in our description returns zero results. Under the previous name the server was invisible to the one query that matters, `avalanche`, where the only hit is a community docs-only wrapper. No runtime change; the npm package, tools, and config are untouched.

## 0.1.24

### Patch Changes

- 6476590: Claim the server's identity in the MCP Registry.

  Adds `mcpName: dev.avakit/avafox`, which the registry matches against the published package to verify we own it. No runtime change. The listing itself lives in `packages/mcp/server.json`; ownership of the `dev.avakit` namespace is proven by `/.well-known/mcp-registry-auth` on avakit.dev.

- Updated dependencies [fb9f7ca]
  - create-avalanche-app@0.3.1

## 0.1.23

### Patch Changes

- Updated dependencies [5ed124c]
  - create-avalanche-app@0.3.0

## 0.1.22

### Patch Changes

- 6e14b14: Zero-config onboarding: kill the wallet + funding barriers on first run.

  - **@avakit/core:** new `burnerAdapter()` / `clearBurner()` — a zero-config, in-browser temporary wallet (persisted to localStorage) exposed as a standard EIP-1193 provider, so a new user can transact with no extension, dashboard, or client ID. New `@avakit/core/coinbase` subpath with `coinbaseAdapter()` (Coinbase Smart Wallet passkey / ERC-4337, no dashboard). New `requestFaucet()` helper to auto-fund an address from an AvaKit-hosted faucet.
  - **@avakit/react:** `ConnectAvalanche` now leads with a "start instantly" temporary wallet and offers real wallets as the "already have a wallet?" upgrade. New `useFaucet()` hook, an optional `faucetUrl` on `AvaKitProvider` that auto-funds a burner on connect, and an optional `autoConnect="burner"` that connects a temporary wallet when no injected wallet is present.
  - **create-avalanche-app:** every template wires the burner wallet by default. `AVAKIT_DEP_VERSION` now lives in `./api` as a single source of truth shared by the CLI and `@avakit/mcp`, so both scaffolding paths pin the same `@avakit/*` version (fixes MCP-scaffolded apps getting `^0.1.0`).
  - **@avakit/mcp:** inherits the shared dep-version pin via the scaffolder default.

- Updated dependencies [6e14b14]
  - @avakit/core@0.2.0
  - create-avalanche-app@0.2.0

## 0.1.21

### Patch Changes

- 59c28ee: `create-avalanche-app`: the Ink wizard now shows a review/confirm step before
  scaffolding (Enter to accept); the `erc20-token` template waits for the tx receipt
  before re-reading balances (so mint/transfer results show reliably); and scaffolded
  apps now pin `@avakit/*` at `^0.1.6`, so the `web3authAdapter({ chains })` option
  always resolves (older resolutions could fail to typecheck).

  `@avakit/mcp`: new `estimate_gas` tool — estimate the gas a transaction would use,
  plus the current gas price and a rough AVAX cost, over RPC (no key needed).

- Updated dependencies [59c28ee]
  - create-avalanche-app@0.1.21

## 0.1.20

### Patch Changes

- Updated dependencies [bbc240a]
  - create-avalanche-app@0.1.20

## 0.1.19

### Patch Changes

- Updated dependencies [e2d9841]
  - create-avalanche-app@0.1.19

## 0.1.18

### Patch Changes

- Updated dependencies [747ece8]
  - create-avalanche-app@0.1.18

## 0.1.17

### Patch Changes

- 7d493d9: Add an AvaKit brand banner to every terminal session — an ASCII mountain (snow
  cap) above a block-letter AVAKIT wordmark in an Ember Crimson gradient. Printed on
  startup by `create-avalanche-app`, `@avakit/mcp`, and `@avakit/studio`. It's raw
  ANSI with no dependencies; color auto-disables on a non-TTY / when `NO_COLOR` is
  set, and the MCP servers write it to stderr so the JSON-RPC channel stays clean.
  `@avakit/studio`'s dashboard also gains a one-time terminal-style boot splash.
- Updated dependencies [7d493d9]
  - create-avalanche-app@0.1.17

## 0.1.16

### Patch Changes

- Updated dependencies [a9a6bef]
  - @avakit/core@0.1.6
  - create-avalanche-app@0.1.16

## 0.1.15

### Patch Changes

- Updated dependencies [bf9f5ce]
  - create-avalanche-app@0.1.15

## 0.1.14

### Patch Changes

- be5129e: Fix the mint flow in the nft-mint and token-gated-app templates so a successful
  mint reliably reflects in the UI. Previously `contract.write("mint", [])`
  returned the tx hash as soon as it was broadcast, and the app re-read
  `totalSupply`/`balanceOf` before the tx was mined — so the counts stayed at their
  old values and the mint looked like it did nothing. The templates now wait for
  the transaction receipt (and surface an on-chain revert) before refreshing state.
  Shipped through both the CLI (`create-avalanche-app`) and the MCP scaffold path
  (`@avakit/mcp`).
- Updated dependencies [c2b044b]
- Updated dependencies [be5129e]
  - @avakit/core@0.1.5
  - create-avalanche-app@0.1.14

## 0.1.9

### Patch Changes

- Updated dependencies
  - create-avalanche-app@0.1.9

## 0.1.8

### Patch Changes

- b78857d: Security & repo-hygiene pass:

  - create-avalanche-app: stop shipping stray Foundry build artifacts (contracts/out, cache, build-info) that had leaked into the icm-messenger template tarball; add an `.npmignore` guard so they can never ship again.
  - @avakit/studio: validate the L1 name before it reaches the Fuji key-balance filesystem path (defence-in-depth); rename the `DataView` UI component so it no longer shadows the JS global.
  - All packages: derive the reported version from package.json (single source of truth) instead of a hardcoded constant. Fixes the MCP handshake reporting a stale `0.1.0` for both `@avakit/mcp` and `@avakit/studio`.

- Updated dependencies [b78857d]
  - create-avalanche-app@0.1.8

## 0.1.7

### Patch Changes

- Updated dependencies
  - create-avalanche-app@0.1.7

## 0.1.6

### Patch Changes

- Add the `token-bridge` template — bridge an ERC-20 between two Avalanche L1s with Interchain Token Transfer (ICTT), over a one-command local devnet (`pnpm bridge` spins up two L1s + a relayer and deploys a demo token + ERC20TokenHome + ERC20TokenRemote, registered over ICM). The bridge UI locks tokens on the home chain and mints the bridged token on the remote chain (and back). Contracts are compiled from `ava-labs/icm-contracts` with the optimizer and bundled as bytecode, so the bridge deploys with no Solidity toolchain on the user's machine. The MCP `scaffold_app` tool lists `token-bridge`.
- Updated dependencies
  - create-avalanche-app@0.1.6

## 0.1.5

### Patch Changes

- Add the `l1-launch` template — launch your own Avalanche L1 with one command (`pnpm l1`), then explore it in a built-in dashboard: live blocks and transactions, your balance, and a browser contract deploy, all read straight from the chain's RPC with viem (no Docker, no third-party indexer). Ships a config-decision explainer (VM, consensus/sovereignty, chain ID, token, EWOQ warning) and an advanced `pnpm l1:fuji` path to graduate the chain to the Fuji testnet. AvaKit Studio gains a matching "Launch your own L1" panel (create + deploy a single custom Subnet-EVM chain, with strict input validation) and a `devnet_launch_l1` MCP tool. The MCP `scaffold_app` tool lists `l1-launch`.
- Updated dependencies
  - create-avalanche-app@0.1.5

## 0.1.4

### Patch Changes

- Updated dependencies
  - create-avalanche-app@0.1.4

## 0.1.3

### Patch Changes

- Add the `eerc-token` template — a confidential-token dapp built on Avalanche's Encrypted ERC (eERC) standard (register, private mint, confidential transfer, private burn with hidden balances), proven live on Fuji. Also fix `pnpm dev` on freshly scaffolded apps under pnpm by shipping a `pnpm-workspace.yaml` that pre-approves native build scripts (`sharp`), so the dev server starts without an `ERR_PNPM_IGNORED_BUILDS` failure. The MCP `scaffold_app` tool now lists `eerc-token` (and backfills `icm-messenger`).
- Updated dependencies
  - create-avalanche-app@0.1.3

## 0.1.2

### Patch Changes

- Updated dependencies
- Updated dependencies
  - create-avalanche-app@0.1.2
  - @avakit/core@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [4f80b58]
- Updated dependencies [f9c9040]
  - @avakit/core@0.1.1
  - create-avalanche-app@0.1.1
