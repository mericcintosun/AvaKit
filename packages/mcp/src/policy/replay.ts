/**
 * `avakit-mcp audit <file>`: check an audit log against the chain.
 *
 * The chain of hashes (audit.ts) shows that a file is the record one process
 * wrote, in its order. It cannot show that the record is true: someone who can
 * write files can write a whole new log whose hashes hold. So this reads every
 * transaction the log names back from the chain it names, and compares:
 *
 *   • a signed transaction is on the chain, from the signer the log names, to
 *     the contract it names (none for a deployment), with its nonce, its value
 *     and, for a call, the function selector its data starts with;
 *   • a mined one has the status, block and fee the log gives it;
 *   • one the node rejected is not on the chain;
 *   • a settled x402 payment's transaction succeeded in the block the log
 *     gives, used the authorization the log names (its nonce, from the signer)
 *     and moved exactly the amount, in USDC, to the address that was paid;
 *     A `settled` line must say what its `authorized` line signed (the token,
 *     who is paid, the amount, the URL), and a nonce appears once;
 *   • for a payment the log does not call settled, USDC's contract is asked
 *     whether its authorization was used; when it was, the settling
 *     transaction is found by its AuthorizationUsed log, from the block the
 *     `authorized` line records, and checked like a named one.
 *
 * Refusals, a person's answers and transactions still unconfirmed name nothing
 * on a chain to compare with; they are counted. Only Fuji and the C-Chain are
 * read, at the RPC endpoints @avakit/core knows. Nothing is signed or sent.
 */

import { readFileSync } from "node:fs";
import { type AvaChain, cChain, fuji, getPublicClient } from "@avakit/core";
import {
  type Address,
  getAddress,
  type Hex,
  isAddress,
  isHash,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import { reasonOf } from "../errors.js";
import {
  AUTHORIZATION_STATE_ABI,
  checkReceipt,
  findSettlement,
  type SettlementReceipt,
} from "../x402/settlement.js";
import { usdcOn } from "../x402/usdc.js";
import { type AuditEntry, verifyAudit } from "./audit.js";

/** What a chain is asked: a transaction and its receipt by hash, or null when it has none. */
export interface ChainReader {
  transaction(hash: Hex): Promise<{
    from: Address;
    to: Address | null;
    nonce: number;
    value: bigint;
    input: Hex;
  } | null>;
  receipt(hash: Hex): Promise<
    | (SettlementReceipt & {
        gasUsed: bigint;
        effectiveGasPrice: bigint;
      })
    | null
  >;
  /** Whether USDC's contract `token` says `payer`'s authorization with `nonce` was used. */
  authorizationUsed(token: Address, payer: Address, nonce: Hex): Promise<boolean>;
  /** The transaction whose AuthorizationUsed log names `payer` and `nonce`, between two blocks, or null. */
  findAuthorizationUse(
    token: Address,
    payer: Address,
    nonce: Hex,
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<Hex | null>;
}

/**
 * How far past the block an authorization was signed at its settlement is
 * looked for: an authorization is usable for at most an hour, in which the
 * C-Chain can make more than 4,000 blocks.
 */
export const SETTLEMENT_SEARCH_BLOCKS = 8_000n;

/** The chains a log can name, by id. */
const CHAINS: ReadonlyMap<number, AvaChain> = new Map([
  [fuji.id, fuji],
  [cChain.id, cChain],
]);

/** A reader for `chain` through @avakit/core's public client. */
export function chainReader(chain: AvaChain): ChainReader {
  const client = getPublicClient(chain);
  return {
    async transaction(hash) {
      try {
        const found = await client.getTransaction({ hash });
        return {
          from: found.from,
          to: found.to ?? null,
          nonce: found.nonce,
          value: found.value,
          input: found.input,
        };
      } catch (error) {
        if (error instanceof TransactionNotFoundError) return null;
        throw error;
      }
    },
    async receipt(hash) {
      try {
        return await client.getTransactionReceipt({ hash });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    },
    async authorizationUsed(token, payer, nonce) {
      return (await client.readContract({
        address: token,
        abi: AUTHORIZATION_STATE_ABI,
        functionName: "authorizationState",
        args: [payer, nonce],
      })) as boolean;
    },
    async findAuthorizationUse(token, payer, nonce, fromBlock, toBlock) {
      const latest = await client.getBlockNumber({ cacheTime: 0 });
      const usdc = usdcOn(chain.id);
      if (!usdc || getAddress(token) !== usdc.address) return null;
      return (
        (await findSettlement(
          chain,
          usdc,
          payer,
          nonce,
          fromBlock,
          toBlock < latest ? toBlock : latest,
        )) ?? null
      );
    },
  };
}

/** The payment fields an entry must carry to be checked, or the first one it lacks. */
function paymentOf(
  entry: AuditEntry,
): { payer: Address; payTo: Address; amount: bigint; nonce: Hex } | string {
  if (!entry.signer || !isAddress(entry.signer)) return "it names no signer";
  if (!entry.payTo || !isAddress(entry.payTo)) return "it names no address that was paid";
  if (!entry.amount || !/^\d{1,78}$/.test(entry.amount)) return "it names no amount";
  if (!entry.authNonce || !/^0x[0-9a-fA-F]{64}$/.test(entry.authNonce)) {
    return "it names no authorization nonce";
  }
  return {
    payer: getAddress(entry.signer),
    payTo: getAddress(entry.payTo),
    amount: BigInt(entry.amount),
    nonce: entry.authNonce as Hex,
  };
}

export interface Replayed {
  /** True when the hashes hold and every transaction matches the chain. */
  ok: boolean;
  /** What was found, one line each, for a person to read. */
  report: string[];
}

const same = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/** The differences between a signed entry and the transaction on the chain, in words. */
function differences(
  entry: AuditEntry,
  found: NonNullable<Awaited<ReturnType<ChainReader["transaction"]>>>,
): string[] {
  const said: string[] = [];
  // An address a forged file wrote is shown as written, not checksummed.
  const named = (address: string | null | undefined) =>
    address ? (isAddress(address) ? getAddress(address) : address) : "nothing (a deployment)";
  if (!same(entry.signer, found.from)) said.push(`from ${named(found.from)}, not ${entry.signer}`);
  if (!same(entry.to ?? null, found.to)) said.push(`to ${named(found.to)}, not ${named(entry.to)}`);
  if (entry.nonce !== undefined && entry.nonce !== found.nonce)
    said.push(`nonce ${found.nonce}, not ${entry.nonce}`);
  if (entry.value !== undefined && entry.value !== found.value.toString())
    said.push(`value ${found.value} wei, not ${entry.value}`);
  if (entry.selector !== undefined && !same(entry.selector, found.input.slice(0, 10))) {
    said.push(`a call to ${found.input.slice(0, 10)}, not ${entry.selector}`);
  }
  return said;
}

/**
 * Check `text`, an audit file's contents, against the chains its entries name.
 * `reader` is how a chain is asked; tests pass their own.
 */
export async function replayAudit(
  text: string,
  reader: (chain: AvaChain) => ChainReader = chainReader,
): Promise<Replayed> {
  const report: string[] = [];
  const verified = verifyAudit(text);
  const { entries } = verified;
  let ok = verified.ok;
  report.push(
    verified.ok
      ? `The chain of hashes holds for all ${entries.length} entries.`
      : `Line ${verified.line} breaks the chain of hashes: ${verified.why}. The ${entries.length} entries before it are checked below; the rest are not.`,
  );

  const rejected = new Set(
    entries.filter((entry) => entry.event === "rejected").map((entry) => entry.txHash),
  );
  const readers = new Map<number, ChainReader>();
  const readerFor = (chain: AvaChain): ChainReader => {
    let read = readers.get(chain.id);
    if (!read) {
      read = reader(chain);
      readers.set(chain.id, read);
    }
    return read;
  };
  // A payment is one `authorized` entry, and at most one `settled` entry for
  // the same chain, signer and nonce, which must say the same about it.
  const paymentKey = (entry: AuditEntry) =>
    `${entry.chainId}:${(entry.signer ?? "").toLowerCase()}:${(entry.authNonce ?? "").toLowerCase()}`;
  const authorizedAt = new Map<string, AuditEntry>();
  const settledAt = new Map<string, AuditEntry>();
  const repeated = new Set<AuditEntry>();
  // The transaction a server named for a payment that could not be checked then.
  const namedFor = new Map<string, Hex>();
  for (const entry of entries) {
    if (entry.event === "unsettled" && isHash(entry.settlement ?? "")) {
      namedFor.set(paymentKey(entry), entry.settlement as Hex);
    }
    const into =
      entry.event === "authorized"
        ? authorizedAt
        : entry.event === "settled"
          ? settledAt
          : undefined;
    if (!into) continue;
    if (into.has(paymentKey(entry))) repeated.add(entry);
    else into.set(paymentKey(entry), entry);
  }
  let compared = 0;
  let other = 0;
  for (const entry of entries) {
    if (entry.event === "authorized" || entry.event === "settled") {
      const at = `Line ${entry.seq} (${entry.event} payment${entry.authNonce ? ` ${entry.authNonce}` : ""})`;
      const chain = CHAINS.get(entry.chainId);
      const token = chain ? usdcOn(chain.id) : undefined;
      if (!chain || !token) {
        ok = false;
        report.push(
          `${at}: chain ${entry.chainId} is not one this server pays on, so it cannot be checked.`,
        );
        continue;
      }
      if (!same(entry.asset, token.address)) {
        ok = false;
        report.push(
          `${at}: it names the token ${entry.asset ?? "nothing"}, which is not USDC on ${chain.name}.`,
        );
        continue;
      }
      const payment = paymentOf(entry);
      if (typeof payment === "string") {
        ok = false;
        report.push(`${at}: ${payment}, so it cannot be checked.`);
        continue;
      }
      if (repeated.has(entry)) {
        ok = false;
        report.push(`${at}: an earlier line already has this ${entry.event} payment's nonce.`);
        continue;
      }
      const authorized = authorizedAt.get(paymentKey(entry));
      if (entry.event === "settled") {
        // Checked against what was signed, which is what the limits count.
        if (!authorized) {
          ok = false;
          report.push(`${at}: no line says this payment was authorized.`);
          continue;
        }
        const said: string[] = [];
        if (!same(authorized.asset, entry.asset)) said.push("the token");
        if (!same(authorized.payTo, entry.payTo)) said.push("who is paid");
        if (authorized.amount !== entry.amount) said.push("the amount");
        if (authorized.url !== entry.url) said.push("the URL");
        if (said.length > 0) {
          ok = false;
          report.push(
            `${at}: it does not say what line ${authorized.seq} authorized (${said.join(", ")}).`,
          );
          continue;
        }
      } else if (settledAt.has(paymentKey(entry))) {
        // Compared with the chain at its `settled` line.
        continue;
      }
      compared += 1;
      const read = readerFor(chain);
      try {
        if (entry.event === "settled") {
          const settlement = entry.settlement as Hex | undefined;
          if (!settlement) {
            ok = false;
            report.push(`${at}: it names no settling transaction.`);
            continue;
          }
          const found = await read.receipt(settlement);
          if (!found) {
            ok = false;
            report.push(`${at}: ${chain.name} has no receipt for its settlement ${settlement}.`);
            continue;
          }
          const checked = checkReceipt(found, { token, ...payment });
          if (!checked.settled) {
            ok = false;
            report.push(`${at}: on ${chain.name}, ${checked.why} (${settlement}).`);
          } else if (entry.block !== undefined && entry.block !== found.blockNumber.toString()) {
            ok = false;
            report.push(
              `${at}: on ${chain.name} it settled in block ${found.blockNumber}, not ${entry.block}.`,
            );
          }
          continue;
        }
        // An authorization the log does not call settled: what does the chain say?
        const until = entry.validBefore
          ? new Date(Number(entry.validBefore) * 1000).toISOString()
          : undefined;
        if (!(await read.authorizationUsed(token.address, payment.payer, payment.nonce))) {
          report.push(
            `${at}: USDC's contract on ${chain.name} says the authorization has not been used${until ? `; it can be until ${until}` : ""}.`,
          );
          continue;
        }
        // Used, so a transaction moved the money: find it, and check that it
        // moved what this line says was signed.
        const named = namedFor.get(paymentKey(entry));
        const receipt = named ? await read.receipt(named) : null;
        if (receipt && checkReceipt(receipt, { token, ...payment }).settled) {
          report.push(
            `${at}: the log does not call it settled, and ${chain.name} shows it settled as signed, in ${named} (block ${receipt.blockNumber}).`,
          );
          continue;
        }
        if (entry.block === undefined || !/^\d{1,20}$/.test(entry.block)) {
          ok = false;
          report.push(
            `${at}: USDC's contract says the authorization was used, and the line gives no block to look for its settlement from, so what it moved cannot be checked.`,
          );
          continue;
        }
        const from = BigInt(entry.block);
        const hash = await read.findAuthorizationUse(
          token.address,
          payment.payer,
          payment.nonce,
          from,
          from + SETTLEMENT_SEARCH_BLOCKS,
        );
        const found = hash ? await read.receipt(hash) : null;
        if (!hash || !found) {
          ok = false;
          report.push(
            `${at}: USDC's contract says the authorization was used, but ${chain.name} shows no AuthorizationUsed log for it in the ${SETTLEMENT_SEARCH_BLOCKS} blocks after block ${from}.`,
          );
          continue;
        }
        const checked = checkReceipt(found, { token, ...payment });
        if (!checked.settled) {
          ok = false;
          report.push(`${at}: it was settled in ${hash} on ${chain.name}, but ${checked.why}.`);
          continue;
        }
        report.push(
          `${at}: the log names no settlement, and ${chain.name} shows it settled as signed, in ${hash} (block ${found.blockNumber}).`,
        );
      } catch (error) {
        ok = false;
        report.push(`${at}: ${chain.name} could not be asked (${reasonOf(error)}).`);
      }
      continue;
    }
    const hash = entry.txHash as Hex | undefined;
    if (!hash || !["signed", "mined"].includes(entry.event)) {
      other += 1;
      continue;
    }
    const at = `Line ${entry.seq} (${entry.event} ${hash})`;
    const chain = CHAINS.get(entry.chainId);
    if (!chain) {
      ok = false;
      report.push(
        `${at}: chain ${entry.chainId} is not one this server signs for, so it cannot be checked.`,
      );
      continue;
    }
    const read = readerFor(chain);
    compared += 1;
    try {
      if (entry.event === "signed") {
        const found = await read.transaction(hash);
        if (!found) {
          if (rejected.has(hash)) continue;
          ok = false;
          report.push(`${at}: ${chain.name} has no such transaction.`);
          continue;
        }
        if (rejected.has(hash)) {
          ok = false;
          report.push(`${at}: the log says the node rejected it, and ${chain.name} has it.`);
          continue;
        }
        const said = differences(entry, found);
        if (said.length > 0) {
          ok = false;
          report.push(`${at}: on ${chain.name} it is ${said.join(", ")}.`);
        }
      } else {
        const found = await read.receipt(hash);
        if (!found) {
          ok = false;
          report.push(`${at}: ${chain.name} has no receipt for it.`);
          continue;
        }
        const said: string[] = [];
        if (entry.status !== undefined && entry.status !== found.status)
          said.push(`status ${found.status}, not ${entry.status}`);
        if (entry.block !== undefined && entry.block !== found.blockNumber.toString())
          said.push(`block ${found.blockNumber}, not ${entry.block}`);
        const fee = found.gasUsed * found.effectiveGasPrice;
        if (entry.fee !== undefined && entry.fee !== fee.toString())
          said.push(`fee ${fee} wei, not ${entry.fee}`);
        if (said.length > 0) {
          ok = false;
          report.push(`${at}: on ${chain.name} it is ${said.join(", ")}.`);
        }
      }
    } catch (error) {
      ok = false;
      report.push(`${at}: ${chain.name} could not be asked (${reasonOf(error)}).`);
    }
  }
  report.push(
    `${compared} ${compared === 1 ? "entry" : "entries"} compared with the chain, ${other} with nothing on a chain to compare (refusals, a person's answers, rejections, unconfirmed transactions and unsettled payments).`,
  );
  report.push(
    "This compares what the file says. A transaction or a payment left out of it does not show here.",
  );
  report.push(ok ? "Everything matches." : "Not everything matches: see above.");
  return { ok, report };
}

/** The usage line `avakit-mcp audit` prints when it is not given one file. */
export const AUDIT_USAGE =
  "Usage: avakit-mcp audit <file>\n\nChecks an audit log file (~/.avakit/audit/*.jsonl) against Avalanche Fuji and the C-Chain.\n";

/**
 * Run `avakit-mcp audit <args>`: the exit code and the text to print. 0 when
 * everything matches, 1 when something does not, 2 when there is no file to read.
 */
export async function auditCommand(
  args: readonly string[],
  reader?: (chain: AvaChain) => ChainReader,
): Promise<{ code: number; text: string }> {
  const [file, ...rest] = args;
  if (!file || rest.length > 0 || file.startsWith("-")) return { code: 2, text: AUDIT_USAGE };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { code: 2, text: `Could not read ${file}: ${reasonOf(error)}\n` };
  }
  const { ok, report } = await replayAudit(text, reader);
  return { code: ok ? 0 : 1, text: `${report.join("\n")}\n` };
}
