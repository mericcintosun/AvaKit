# create-avalanche-app

Scaffold a batteries-included [AvaKit](https://github.com/mericcintosun/AvaKit) Avalanche dapp: social-login onboarding, deploy-ready, and AI-native.

## Usage

```bash
npm create avalanche-app@latest
# or
npm create avalanche-app@latest my-app -- --template nft-mint --yes
```

Use the package manager you prefer (`pnpm create`, `yarn create`, and `bun create` work the same
way): the CLI installs the dependencies with the one you launched it with, or with the one you
name with `--pm`.

It then prints the exact next steps for your choices (they vary by template). With npm, typically:

```bash
cd my-app
# Optional: social login works on http://localhost:3000 via a bundled demo key. Only your own
# deployment needs a client id — then copy .env.example and add it:
cp .env.example .env.local
# devnet templates only — start the local Avalanche network first:
npm run devnet               # icm-messenger   (or: npm run l1 / npm run bridge)
npm run dev                  # http://localhost:3000
```

## Requirements

Node.js **22, 24 or 26**, and a package manager: npm ships with Node.js and is all you need.

| Node.js | What the CLI does |
| --- | --- |
| 22 or newer | Runs. 22, 24 and 26 are the release lines AvaKit is tested on. |
| older than 22 | Stops with one line that names the version it found and the one it needs, creates nothing, and exits with status 1. |

The check is the first thing the CLI does, before it reads its arguments, so an unsupported
Node.js gets that one line instead of a stack trace from the middle of a scaffold. The floor is
this package's `engines.node` (`>=22`). Node.js 20 reached end of life in April 2026 (Node.js 21
a long time before), and the library that draws the interactive wizard, `ink`, requires Node.js
22, as do several of the packages it uses. On Node.js 20 or 21, npm therefore prints
`EBADENGINE` warnings while it fetches the CLI, and an installer that enforces engines (npm with
`engine-strict`, Yarn 1) refuses to install it. Install Node.js 22, 24 or 26 from
[nodejs.org](https://nodejs.org) instead.

"Tested on" means the
[end-to-end workflow](https://github.com/mericcintosun/AvaKit/actions/workflows/e2e-fuji.yml):
every day, on fresh machines with nothing but Node.js and npm (Linux with Node.js 22, 24 and 26,
macOS and Windows with Node.js 24), it takes the published packages from npm, scaffolds
`nft-mint` (through `@avakit/mcp`, which uses this package's scaffolder), installs and builds the
app, and on one machine deploys the contract to Fuji and mints. To repeat it on your own machine,
clone the repository and run `node scripts/e2e-fuji.mjs --source npm` (add `--skip-chain` to stop
after the build, without touching the testnet or its faucet).

## Templates

| Template | What you get |
| --- | --- |
| `minimal` | A wallet (burner + social login + injected), balance, and a first transaction |
| `nft-mint` | Deploy an ERC-721 from the browser, then mint |
| `token-gated-app` | Unlock content for holders of an access-pass NFT |
| `erc20-token` | Deploy an ERC-20, mint supply, and transfer |
| `icm-messenger` | Send a message between two Avalanche L1s over Interchain Messaging, on a one-command local devnet |
| `eerc-token` | Register, mint, and privately transfer tokens with hidden balances (Encrypted ERC) |
| `l1-launch` | Launch your own Avalanche L1 with one command, then explore it in a built-in dashboard |
| `token-bridge` | Bridge an ERC-20 between two Avalanche L1s with Interchain Token Transfer (ICTT) |
| `x402-api` | An API that AI agents pay per request in USDC with x402, settled on Avalanche (from 0.6.0) |

Every generated app ships **shadcn/ui** (neutral/grayscale with dark/light from day one) and AI context files (`CLAUDE.md`, `llms.txt`, `.cursor/rules`) so Claude Code / Cursor understand the project out of the box. The eight dapp templates add a wallet chooser via `@avakit/react` (a zero-setup burner up front and Core/MetaMask, plus social login in the five Fuji dapps). `x402-api` sells an API rather than signing anything, so it connects no wallet: whoever pays brings their own, and the USDC goes to the address you set.

The `icm-messenger`, `l1-launch`, and `token-bridge` templates are experimental: they run a local devnet via `avalanche-cli`, which has been in maintenance mode since December 2025, and they were last proven end to end in July 2026. The CLI labels them and warns when one is chosen (from 0.5.0). They need a Unix-like shell (macOS, Linux, or **WSL2** on Windows). The other six run on Fuji (two of them on the C-Chain too) and need no Unix shell. On native Windows, only `nft-mint` is scaffolded and built in CI (the Windows leg of the end-to-end workflow), and nobody has reported using AvaKit there yet.

## Networks

`--chain` (the "Network" step in the wizard) picks the chain the generated app is wired to. Each
template lists the chains it supports in its `manifest.json`:

| Template | `fuji` (default) | `c-chain` (mainnet) |
| --- | :---: | :---: |
| `minimal` | yes | yes |
| `nft-mint` | yes | no |
| `token-gated-app` | yes | no |
| `erc20-token` | yes | no |
| `eerc-token` | yes | no |
| `icm-messenger` | yes — runs on a local devnet | no |
| `l1-launch` | yes — runs on a local devnet | no |
| `token-bridge` | yes — runs on a local devnet | no |
| `x402-api` | yes | yes |

Asking for a chain a template does not list is refused — by the CLI, by the wizard (which only
offers the supported networks), and by the programmatic API that `@avakit/mcp`'s `scaffold_app`
uses — with a message naming the chains the template does support. A template whose manifest has
no `chains` entry is Fuji-only.

AvaKit is testnet-first, so mainnet is something you opt into deliberately:

- `minimal` and `x402-api` are the templates that can be scaffolded straight onto C-Chain. An
  `x402-api` app on the C-Chain is paid in real USDC.
- The templates that deploy a contract from the browser (`nft-mint`, `token-gated-app`,
  `erc20-token`) are Fuji-only because a mainnet deploy needs an explicit confirmation that the
  generated apps do not ask for. Build and test on Fuji; to go to mainnet, change the chain in
  `app/providers.tsx` and pass `{ confirmMainnet: true }` as the third argument of `deploy()` once
  you have added your own confirmation step.
- `eerc-token` talks to an Encrypted ERC instance that exists on Fuji only.
- `icm-messenger`, `l1-launch`, and `token-bridge` run against the local devnet their setup script
  starts and never read `--chain`; the default (`fuji`) is the only value they accept.

## Options

```
-t, --template <id>     minimal | nft-mint | token-gated-app | erc20-token |
                        x402-api | icm-messenger | eerc-token | l1-launch |
                        token-bridge
-c, --chain <id>        fuji | c-chain           (default: fuji)
                        c-chain (mainnet) only with: minimal, x402-api
    --pm <manager>      pnpm | npm | yarn | bun
                        (default: the one you ran this with, else npm)
-y, --yes               skip prompts (non-interactive)
    --no-install        do not install dependencies
    --no-telemetry      opt out of anonymous usage counting (persisted)
    --telemetry         opt back in (persisted)
```

Anything the CLI does not recognise — a mistyped flag, an unknown template, chain or package
manager, an unsafe project name — is an error that lists the valid values and exits with status 1.
It is never replaced with a default.

## Telemetry

This CLI counts scaffolds anonymously so we can show the Avalanche ecosystem that
it gets used. It's on by default, it tells you on the first run, and it's one env
var to turn off:

```bash
export AVAKIT_TELEMETRY_DISABLED=1   # or DO_NOT_TRACK=1, or --no-telemetry
```

`--no-telemetry` is remembered: it writes `{"enabled": false}` to `~/.config/avakit/config.json`
(`%APPDATA%\avakit\config.json` on Windows). Writing that file yourself — from a provisioning
script, say — opts out just the same.

**Sent:** which template, chain, and package manager you picked, the CLI
version, your OS and Node major, whether the scaffold succeeded, and a random id
generated on your machine (so we can tell ten people apart from ten runs).

**Never sent:** your project name, any file path, any code, any environment
variable, or the text of an error. No IP is stored by the collector.

It's off automatically in CI, and it can never fail or slow down a scaffold —
worst case it gives up after 1.5s. The collector is
[open source](https://github.com/mericcintosun/AvaKit/tree/main/services/telemetry)
and what it counts is public at [avakit.dev/stats](https://avakit.dev/stats).
Full details: [avakit.dev/docs/telemetry](https://avakit.dev/docs/telemetry).

## Notes

- **Package manager.** Without `--pm`, the CLI uses the package manager you launched it with
  (`npm create` → npm, `pnpm create` → pnpm, `yarn create` → yarn, `bun create` → bun) and falls
  back to npm when it cannot tell. It runs that manager from your `PATH` — nothing is bundled — so
  the lockfile is whatever your installed version writes. To control the install yourself, pass
  `--no-install`.
- **A failed install is an error.** If the package manager is missing or the install fails, the
  project is still created, but the CLI says what went wrong, prints the commands to run by hand,
  and exits with a non-zero status, so a script never carries on with a half-set-up app.
- Each template ships a `pnpm-workspace.yaml` that pre-approves native builds (e.g. `sharp`) and
  exempts `@avakit/*` from pnpm's supply-chain age gate, so `pnpm install` is clean out of the box.
  Other package managers ignore that file.
- **Yarn.** From 0.5.1, `yarn create avalanche-app` and the apps work with Yarn 1, 3 and 4 (not with
  Yarn 2, which cannot install TypeScript 6). An app made for Yarn gets two settings files that the
  others do not. `.yarnrc.yml` makes Yarn 3 and newer create a `node_modules` folder: by default they
  do not, and Turbopack, which builds the app, cannot find Next.js without one. `.yarnrc` stops Yarn 1
  from refusing a package that asks for a newer Node.js than yours, which npm only warns about. Inside
  another project's folder the app also gets a `yarn.lock` of its own, which keeps the two apart;
  delete it if the app is to be a workspace of a Yarn monorepo.

  To switch an app to Yarn later, or to repair one created with 0.5.0 or older, add a `.yarnrc.yml`
  with the line `nodeLinker: node-modules` (Yarn 3 or newer) or a `.yarnrc` with the line
  `ignore-engines true` (Yarn 1), and run `yarn install` again.

  Yarn 4.15 and newer refuse a version published less than a day ago, so on the day of an AvaKit
  release they still run the release before it.

MIT © AvaKit contributors
