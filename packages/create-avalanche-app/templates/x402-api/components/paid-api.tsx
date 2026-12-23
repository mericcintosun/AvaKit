"use client";

import { Button, shortenAddress } from "@avakit/react";
import { Check, Copy, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { type ReactNode, useEffect, useState } from "react";
import { formatUnits } from "viem";
import type { Payment, Settings } from "@/lib/x402";

function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  return (
    <Button
      variant="outline"
      size="icon"
      aria-label="Toggle theme"
      onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
    >
      <Sun className="hidden size-4 dark:block" />
      <Moon className="block size-4 dark:hidden" />
    </Button>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
    </Button>
  );
}

/** A block of text to copy: a prompt or a command wraps, code scrolls sideways. */
function Snippet({ text, label, code }: { text: string; label: string; code?: boolean }) {
  return (
    <div className="bg-muted/50 flex items-start justify-between gap-2 rounded-lg border p-3">
      <pre
        className={
          code
            ? "min-w-0 overflow-x-auto font-mono text-xs leading-relaxed whitespace-pre"
            : "min-w-0 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words"
        }
      >
        {text}
      </pre>
      <CopyButton text={text} label={label} />
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="text-muted-foreground shrink-0 text-sm">{label}</span>
      <span className="min-w-0 text-right font-mono text-sm break-all">{children}</span>
    </div>
  );
}

/** The payments the server settled, refreshed every few seconds. */
function usePayments(): Payment[] | null {
  const [payments, setPayments] = useState<Payment[] | null>(null);
  useEffect(() => {
    let stopped = false;
    async function load() {
      try {
        const response = await fetch("/api/payments", { cache: "no-store" });
        const body = (await response.json()) as { payments: Payment[] };
        if (!stopped) setPayments(body.payments);
      } catch {
        // The next round tries again.
      }
    }
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
  return payments;
}

export function PaidApi({ settings }: { settings: Settings }) {
  const { chain, price, payTo, settlement, problems, network, path } = settings;
  const [origin, setOrigin] = useState("http://localhost:3000");
  useEffect(() => setOrigin(window.location.origin), []);
  const url = `${origin}${path}`;
  const payments = usePayments();
  const explorer = (kind: "tx" | "address", value: string) =>
    chain.explorerUrl ? `${chain.explorerUrl}/${kind}/${value}` : undefined;

  const prompt =
    `Pay ${url} with x402 on ${chain.testnet ? "Fuji" : "the C-Chain"} and show me what it returns.`;
  const code = [
    "// npm install @x402/fetch @x402/evm viem",
    'import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";',
    'import { ExactEvmScheme } from "@x402/evm";',
    'import { privateKeyToAccount } from "viem/accounts";',
    "",
    "const account = privateKeyToAccount(process.env.PAYER_KEY as `0x${string}`);",
    "const fetchWithPayment = wrapFetchWithPaymentFromConfig(fetch, {",
    `  schemes: [{ network: "${network}", client: new ExactEvmScheme(account) }],`,
    "});",
    `const response = await fetchWithPayment("${url}");`,
    "console.log(await response.json());",
  ].join("\n");

  return (
    <div className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-8 px-6 py-16">
      <header className="flex items-center justify-between">
        <span className="font-mono text-sm font-semibold">__PROJECT_NAME__</span>
        <ThemeToggle />
      </header>

      <div className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">A paid API on Avalanche</h1>
        <p className="text-muted-foreground text-sm">
          Each request to <span className="font-mono">{path}</span> costs {price} in USDC on{" "}
          {chain.name}. AI agents and scripts pay it with x402, per request, with no account and no
          API key.
        </p>
        {chain.testnet ? null : (
          <p className="text-sm font-medium">
            This app runs on the Avalanche C-Chain: the payments it receives are real USDC.
          </p>
        )}
      </div>

      {problems.length > 0 ? (
        <div className="flex flex-col gap-2 rounded-xl border border-dashed p-6">
          <p className="text-sm font-medium">Not serving yet</p>
          <ul className="text-muted-foreground flex list-disc flex-col gap-1 pl-5 text-sm">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
          <p className="text-muted-foreground text-sm">
            The variables are described in <span className="font-mono">.env.example</span>.
          </p>
        </div>
      ) : null}

      <div className="flex flex-col gap-4 rounded-xl border p-6">
        <Row label="Endpoint">GET {path}</Row>
        <Row label="Price">{price} in USDC</Row>
        <Row label="Network">
          {chain.name} ({network})
        </Row>
        <Row label="Pays to">
          {payTo ? (
            <a
              href={explorer("address", payTo)}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-4"
            >
              {shortenAddress(payTo, 6)}
            </a>
          ) : (
            "not set (X402_PAY_TO)"
          )}
        </Row>
        <Row label="Settled by">
          {settlement.kind === "facilitator"
            ? (settlement.host ?? "not set right (X402_FACILITATOR_URL)")
            : settlement.address
              ? `this server, ${shortenAddress(settlement.address, 4)} (X402_SETTLER_KEY)`
              : "not set right (X402_SETTLER_KEY)"}
        </Row>
      </div>

      <section className="flex flex-col gap-4">
        <h2 className="text-lg font-semibold tracking-tight">Pay it</h2>
        <div className="flex flex-col gap-2">
          <p className="text-sm">
            <span className="font-medium">With an AI agent.</span>{" "}
            <span className="text-muted-foreground">
              Add AvaKit&apos;s MCP server to it once (for Claude Code:{" "}
              <span className="font-mono">claude mcp add avakit -- npx -y @avakit/mcp</span>), then
              ask:
            </span>
          </p>
          <Snippet text={prompt} label="Copy the prompt" />
          {chain.testnet ? (
            <p className="text-muted-foreground text-sm">
              Its test wallet pays in test USDC, which{" "}
              <a
                href="https://faucet.circle.com"
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-4"
              >
                faucet.circle.com
              </a>{" "}
              gives for free (choose Avalanche Fuji). The agent&apos;s{" "}
              <span className="font-mono">wallet_status</span> tool shows the address to send it to.
            </p>
          ) : (
            <p className="text-muted-foreground text-sm">
              This is real money. The MCP server needs the key of a wallet that holds USDC on the
              C-Chain (<span className="font-mono">AVAKIT_DEPLOYER_KEY</span>) and{" "}
              <span className="font-mono">AVAKIT_ALLOW_MAINNET=1</span> in its environment, and by
              default it asks you to confirm each payment.
            </p>
          )}
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-sm">
            <span className="font-medium">From the command line.</span>{" "}
            <span className="text-muted-foreground">
              Without a payment, the route answers 402 with the price in its PAYMENT-REQUIRED
              header.
            </span>
          </p>
          <Snippet text={`curl -i ${url}`} label="Copy the command" />
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-sm">
            <span className="font-medium">From code,</span>{" "}
            <span className="text-muted-foreground">
              with <span className="font-mono">@x402/fetch</span> and a wallet that holds USDC:
            </span>
          </p>
          <Snippet text={code} label="Copy the code" code />
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold tracking-tight">Payments received</h2>
        {payments === null ? (
          <p className="text-muted-foreground text-sm">…</p>
        ) : payments.length === 0 ? (
          <p className="text-muted-foreground rounded-xl border border-dashed p-6 text-center text-sm">
            None since the server started.
          </p>
        ) : (
          <ul className="flex flex-col divide-y rounded-xl border">
            {payments.map((payment) => (
              <li key={payment.transaction} className="flex items-center justify-between gap-4 p-4">
                <div className="flex flex-col gap-1">
                  <span className="font-mono text-sm">
                    {formatUnits(BigInt(payment.amount), 6)} USDC
                  </span>
                  <span className="text-muted-foreground text-xs">
                    from {payment.payer ? shortenAddress(payment.payer, 4) : "unknown"} ·{" "}
                    {new Date(payment.at).toLocaleTimeString()}
                  </span>
                </div>
                <a
                  href={explorer("tx", payment.transaction)}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-xs underline underline-offset-4"
                >
                  {shortenAddress(payment.transaction, 6)}
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
