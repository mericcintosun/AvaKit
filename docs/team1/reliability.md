# Signer, retry and dependency failures

How AvaKit fails, in the versions on npm today. Each row is tested in the repository. Last updated 2026-12-19.

## On npm today

@avakit/core 0.2.4, @avakit/react 0.2.4, @avakit/studio 0.1.16 and create-avalanche-app 0.5.1, released on 2026-12-15, and @avakit/mcp 0.4.0, released on 2026-12-19.

### Signer

| Failure | What happens |
|---|---|
| No signer on the agent path | On Fuji the MCP server creates a test wallet in memory. It is never on disk and never shown to the model. The server funds it from the faucet only when it cannot pay, and names it in every result. Any other chain is refused. `AVAKIT_TEST_WALLET=0` turns it off. |
| Mainnet requested | Refused unless three things hold: the call passes `confirm: true`, the server was started with `AVAKIT_ALLOW_MAINNET=1`, and the user supplied their own key. The variable is read from the server's own environment, so no tool call can set it. From @avakit/mcp 0.4.0 a person also confirms every mainnet transaction through the MCP client, and a client that cannot ask gets a refusal. |
| The browser's temporary wallet meets the wrong network | It refuses every chain not marked as a testnet, and C-Chain (43114) whatever the label says. It also checks before the first transaction on a chain: it asks the node which chain it serves. Every transaction it signs is bound to the definition's chain id, and so is every EIP-712 signature, such as a token allowance or a payment (from `@avakit/core` 0.2.4). A definition whose id and RPC disagree, such as Fuji's with a mainnet RPC, therefore gets a refusal, not a mainnet transaction. One that has another mainnet's own id and RPC and still says it is a testnet is taken at its word. |
| An agent is steered to another contract, or to send AVAX | The MCP server's `write_contract` calls only the contracts the server deployed in its session or that `AVAKIT_WRITE_ALLOWLIST` lists. One call sends at most `AVAKIT_MAX_VALUE` AVAX (0.1 by default). Both come from the server's environment and are checked again when the transaction is signed. @avakit/mcp 0.2.1 and earlier have neither limit. |
| An agent spends more than it should | From @avakit/mcp 0.4.0 every transaction is held, before the faucet is asked or anything is signed, to the functions `AVAKIT_METHOD_ALLOWLIST` lists, a fee cap (`AVAKIT_MAX_FEE`, 0.1 AVAX by default), a session cap and a cap per wallet per UTC day (`AVAKIT_MAX_SPEND_DAY`, 1 AVAX by default). The day is checked again just before broadcast, under a lock every server process on the machine shares. Above `AVAKIT_CONFIRM_ABOVE` a person confirms, shown the function's selector and the call's arguments. A tool call the client stopped waiting for sends nothing. The caps count AVAX only. |
| Nobody can tell afterwards what the agent did | From @avakit/mcp 0.4.0 every decision (refused, confirmed, declined, cancelled, signed, mined, rejected) is written to a SHA-256-chained audit log in `~/.avakit/audit` before anything goes out, and a transaction whose entry cannot be written is not sent. The `agent_activity` tool shows it. `npx @avakit/mcp audit <file>` reads every transaction in a log back from Fuji or the C-Chain and compares it, so a log rewritten with fresh hashes is caught too. Proven on Fuji on 2026-12-19. |
| Studio signs on the local devnet | Studio signs its Interchain transactions in its own process, with the public EWOQ devnet key, only for an RPC on this machine that answers for the L1's recorded chain ID. The key is on no command line. Stopping Studio stops the avalanche-cli command it started. Studio 0.1.14 and earlier passed the key to Foundry's `cast` on the command line. |
| The wallet changes account or network, or rejects | Apps follow the wallet's events. In all eight templates, raw errors become one plain sentence. |

### Retry

| Failure | What happens |
|---|---|
| A deployment reverts | Before @avakit/core 0.2.2 this was reported as success. Now a deployment counts only with a successful receipt and code at the address. |
| A call would revert | On the agent path, every call and deployment is simulated first: the revert reason comes back and nothing is sent. In apps, the wallet's gas estimate does that job, and a transaction that reverts on chain is reported as an error. |
| A transaction is slow, or its answer is lost (agent path) | Each wallet sends one transaction at a time, with the right next nonce even when the node lags. A lost answer is looked up by hash, and a node that answers "already known" holds it. A transaction not mined within 60 seconds is reported as pending, with its hash and the contract's future address. Nothing is sent twice. |
| The node that gets the broadcast has not seen the faucet's drip yet (agent path) | Behind one public RPC URL are several nodes, and the daily clean-machine run of 5 December failed when the first deployment reached one that had not seen the drip. From @avakit/mcp 0.3.3 the same signed transaction is sent again once a second for up to ten seconds, which cannot send it twice. |
| The faucet refuses, is empty or does not answer | The error is typed. Only retryable cases are retried, at most three attempts with backoff. Then the reason appears on screen with a retry button and the official faucet link. There is never a silent wait. |
| Ava Labs' public RPC stops answering | @avakit/core moves on to the chain's next endpoint at once, but only when an endpoint fails the request: no answer, no answer in time, an HTTP error, or a node that says it cannot serve it now. Fuji and C-Chain fall back to PublicNode, and a custom chain can list its own endpoints in `rpcUrls`. Every request still gives up after 10 seconds, and the whole list is retried three times with backoff. A node's answer about the request itself, such as a revert or "nonce too low", comes back as the node gave it and is never sent elsewhere. When every endpoint fails, the call rejects with `RpcEndpointsError`, which names each endpoint by its origin and says how it failed. The MCP server bundles core, so it gets this too, and so does avakit.dev/new. Before @avakit/core 0.2.3 each chain had one endpoint. |
| The temporary wallet's node stops answering | The wallet sends each transaction through one endpoint whose node has confirmed the chain. A send never moves to another node halfway and is never sent twice; the next send moves on to the next endpoint. A fallback node that names another chain is refused like the first one. A refusal names an endpoint by its origin, never a password or API key in its URL. |

### Dependencies

| Failure | What happens |
|---|---|
| pnpm missing, or the install fails | The CLI uses the package manager that launched it, npm by default, and checks every command. A failure exits non-zero with the manual steps. Before create-avalanche-app 0.4.2 it printed "Done" and exited 0 with nothing installed. |
| The app is made with Yarn | `yarn create avalanche-app` and the apps work with Yarn 1, 3 and 4. CI installs and builds one with the newest Yarn 1 and the newest Yarn 4 on every change. Up to create-avalanche-app 0.5.0 no test covered Yarn, and it did not work: under Yarn 3 and 4 the wizard stopped before its first question and an app did not build, and since a Web3Auth release of 2026-12-03 Yarn 1 refused to install an app on a Node.js older than 24.22. All three were found and fixed on 2026-12-15. |
| Old Node.js | The scaffolder needs Node.js 22 or newer. On an older one it stops with one line before creating anything. Every package declares Node.js 22 or newer (the four libraries since the release of 2026-11-22), and CI checks that this is the oldest Node.js it tests on. Node.js 22, 24 and 26 are tested. |
| First start of the MCP server | The server is published as one bundled file whose only dependency is the scaffolder. A first start installs 43 packages instead of about 150, and takes about 5 seconds instead of 34 on an empty npm cache. Claude Code waits 30 seconds. CI and the release job install the packed server on an empty cache before anything is published. |
| Dependencies drift | Templates pin their direct dependencies, and CI fails when two templates disagree. The clean-machine run (`e2e-fuji.yml`, started by hand on 19 November, the day before its daily schedule began) caught one case: the social login SDK pulls in vitest, whose peer dependencies crashed npm 10, the npm that ships with Node.js 22. Apps now ship a one-line `.npmrc` that avoids it. The fix was released the same day, and the run is green on Node.js 22, 24 and 26. |
| The eERC template's upstream changes | It is pinned to upstream's security fixes of 2026-08-31, so `npm run deploy:eerc` deploys verifiers that match the circuits the app proves with. At the old pin, which create-avalanche-app 0.4.3 and earlier scaffold, that script failed on a clean machine, or would have deployed verifiers that reject every real proof. CI checks the pin. |
| A template needs Avalanche CLI | `icm-messenger`, `l1-launch` and `token-bridge` are marked experimental. The wizard, a non-interactive run, `--help` and the MCP server's `list_templates` say so. Studio labels its Avalanche CLI views the same way. |

The faucet Worker is deployed apart from npm. Since its deploy of 2026-11-22, the hosted faucet has a daily drip budget and a kill switch, with two refusals of its own: `429 daily_limited` and `503 faucet_paused`. From 0.2.3, @avakit/core retries neither, and reports a pause as `code: "paused"`, not as an empty faucet. From 0.3.0, @avakit/mcp says either that the faucet is paused or that its daily limit is reached and when it resets. Older versions read both by their status alone, as a rate limit and as an empty faucet.

## Still open

See [KNOWN-GAPS.md](../KNOWN-GAPS.md):

- The `eerc-token` template's wagmi transport still uses one RPC endpoint.
- The MCP server's spending caps count AVAX only: there are no token (USDC) caps and no allowlist of payment hosts yet. They come with the payment tools of deliverable D2 of [milestone.md](milestone.md). The caps per day, the allowlist of methods, a person's confirmation and the audit log shipped in @avakit/mcp 0.4.0.
- The three Avalanche CLI templates were last proven end to end in July.
- Browser tests now drive avakit.dev/new and a scaffolded `nft-mint` app on every pull request ([`apps/web/e2e`](../../apps/web/e2e), run by [`e2e-browser.yml`](../../.github/workflows/e2e-browser.yml)). No test signs in with Google, and the other templates are built in CI but not clicked through.
- Turnstile is off on the hosted faucet, so every drip draws on the budget for requests without a token, which one script can spend for the day. Turning it on needs a widget on avakit.dev/new first.
