/**
 * Pays the dividends' half of the swap fees to those who lock AETHER. Fees arrive in whatever token a
 * swap paid out, and the contract that holds them (contracts/src/fees/AetherCirrus.sol) pays in aUSD:
 * USDC and aUSD go straight in, the rest is swapped first, on the route the app itself would quote.
 *
 * The key used here pays for gas and picks the route. The contract lets it do nothing else: what is
 * swapped can only come back as aUSD and go to the dividends.
 *
 * Server-only.
 */
import "./server-engine";

import { BaseError, ContractFunctionRevertedError, encodeFunctionData, keccak256, parseAbi, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

import { AUSD, TOKENS } from "../config/tokens";
import { AETHER_AGGREGATOR_ABI, TX_GAS_CAP, buildAetherParams, quoteCanUseAether } from "../swap/aetherBuilder";
import { FEE_SHARE_ADDRESS } from "../swap/aetherDividends";
import { notDeployed } from "../swap/notDeployed";
import { findRoutes } from "../swap/pathRouter";
import { USDC_ADDRESS } from "../swap/quoteConfig";
import { client } from "../swap/quoteProviders";
import type { Token } from "../swap/types";
import { withRoom } from "./gas";

const FEES_ABI = [
  ...parseAbi([
    "function operator() view returns (address)",
    "function waiting(address token) view returns (uint256 forDividends, uint256 forTreasury)",
    "function pay() returns (uint256)",
    "error InvalidSwap()",
    "error NotOperator()",
    "error NothingToPay()",
    "error NothingLocked()",
  ]),
  // A sale is described the way a swap is.
  ...AETHER_AGGREGATOR_ABI.flatMap((entry) => (entry.type === "function" && entry.name === "execute" ? [{ ...entry, name: "convert", stateMutability: "nonpayable" }] : [])),
  ...AETHER_AGGREGATOR_ABI.filter((entry) => entry.type === "error"),
] as Abi;
const fees = { address: FEE_SHARE_ADDRESS, abi: FEES_ABI } as const;

// Every payment is one more for a claim to go through, so less than this waits for the next fees.
const LEAST_AUSD = 1_000_000n;
// A sale that would move the price more than this is tried again with a part of the amount. The rest
// goes with the next fees in that token.
const MAX_IMPACT = 0.05;
const PARTS = [1n, 4n, 16n];
// What a sale must bring of what it brought when simulated: 0.3% is the swap fee, which comes back to
// the contract after the check, and the rest is for the price to move until it lands.
const LEAST_BPS = 9_850n;
const DEADLINE_S = 600n;
// A run has to end inside the route's maxDuration: no new sale after this, then a wait for receipts.
const SELL_UNTIL_MS = 30_000;
const RECEIPTS_UNTIL_MS = 52_000;
const RECEIPT_POLL_MS = 2_000;

type Sent = { what: string; hash: Hex; status: "confirmed" | "failed" | "waiting" };
export type KeeperRun = { status: "done" | "not deployed" | "not the operator"; sent: Sent[]; skipped: Record<string, string> };

type Fees = { token: Token; forDividends: bigint; isNew: boolean };
type Keeper = {
  run: KeeperRun;
  account: Hex;
  waiting: Fees[];
  /** Whether there is time for another sale. */
  hasTime: () => boolean;
  /** Sends a call that has just been simulated. False when no more can be sent after it. */
  send: (what: string, functionName: string, args: unknown[]) => Promise<boolean>;
  /** Waits for what was sent to be in a block, as long as the run has time for it. */
  landed: () => Promise<void>;
};

// Never the message itself: a client's error can quote the endpoint it asked, key included.
const reasonOf = (error: unknown): string => {
  const revert = error instanceof BaseError ? error.walk((cause) => cause instanceof ContractFunctionRevertedError) : null;
  if (revert instanceof ContractFunctionRevertedError) return revert.data?.errorName ?? "reverted";
  return "no answer from the network";
};

const isDollar = (token: Token) => [USDC_ADDRESS, AUSD.address].some((address) => address.toLowerCase() === token.address.toLowerCase());

/** Reads what waits in `tokens` and hands `work` the means to pay it out, if the key may do that. */
async function asKeeper(key: Hex, tokens: Token[], work: (keeper: Keeper) => Promise<void>): Promise<KeeperRun> {
  const startedAt = Date.now();
  const signer = privateKeyToAccount(key);
  const run: KeeperRun = { status: "done", sent: [], skipped: {} };

  const [named, ...answers] = await client.multicall({
    contracts: [{ ...fees, functionName: "operator", args: [] as string[] }, ...tokens.map((token) => ({ ...fees, functionName: "waiting", args: [token.address] }))],
  });
  if (named.status !== "success") {
    if (notDeployed(named.error)) return { ...run, status: "not deployed" };
    throw named.error;
  }
  const operator = named.result as string;
  const waiting = answers.flatMap((answer, index): Fees[] => {
    if (answer.status !== "success") return [];
    const [forDividends, forTreasury] = answer.result as [bigint, bigint];
    return [{ token: tokens[index], forDividends, isNew: forTreasury > 0n }];
  });
  if (operator.toLowerCase() !== signer.address.toLowerCase()) return { ...run, status: "not the operator" };

  let start: { nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | null = null;

  async function send(what: string, functionName: string, args: unknown[]): Promise<boolean> {
    if (!start) {
      const [nonce, price] = await Promise.all([client.getTransactionCount({ address: signer.address, blockTag: "pending" }), client.estimateFeesPerGas()]);
      // Room for the base fee to double before it lands.
      start = { nonce, maxFeePerGas: price.maxFeePerGas * 2n, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
    }
    const data = encodeFunctionData({ ...fees, functionName, args });
    const estimate = await client.estimateGas({ account: signer.address, to: fees.address, data });
    if (estimate > TX_GAS_CAP) {
      run.skipped[what] = "needs too much gas";
      return true;
    }
    const gas = withRoom(estimate) < TX_GAS_CAP ? withRoom(estimate) : TX_GAS_CAP;
    const raw = await signer.signTransaction({ chainId: sepolia.id, type: "eip1559", to: fees.address, data, gas, ...start });
    try {
      await client.sendRawTransaction({ serializedTransaction: raw });
    } catch (error) {
      // A slow endpoint has a second one asked beside it, which may say it has the transaction already.
      if (!/already|known/i.test((error as Error).message)) {
        run.skipped[what] = /insufficient funds/i.test((error as Error).message) ? "no ETH left for gas" : "could not be sent";
        return false;
      }
    }
    start.nonce++;
    run.sent.push({ what, hash: keccak256(raw), status: "waiting" });
    return true;
  }

  async function landed(): Promise<void> {
    while (run.sent.some((sent) => sent.status === "waiting") && Date.now() - startedAt < RECEIPTS_UNTIL_MS) {
      await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_MS));
      await Promise.all(
        run.sent.map(async (sent) => {
          if (sent.status !== "waiting") return;
          const receipt = await client.getTransactionReceipt({ hash: sent.hash }).catch(() => null);
          if (receipt) sent.status = receipt.status === "success" ? "confirmed" : "failed";
        }),
      );
    }
  }

  await work({ run, account: signer.address, waiting, send, landed, hasTime: () => Date.now() - startedAt < SELL_UNTIL_MS });
  await landed();
  return run;
}

/** Pays in the fees that came in USDC and aUSD. */
export const payDividends = (key: Hex): Promise<KeeperRun> =>
  asKeeper(key, (TOKENS as Token[]).filter(isDollar), async ({ run, account, waiting, send }) => {
    if (waiting.reduce((sum, { forDividends }) => sum + forDividends, 0n) < LEAST_AUSD) return;
    try {
      await client.simulateContract({ ...fees, account, functionName: "pay" });
      await send("USDC and aUSD", "pay", []);
    } catch (error) {
      run.skipped["USDC and aUSD"] = reasonOf(error);
    }
  });

/**
 * Swaps the fees that came in any other token to aUSD and pays them in. Working out a route reads
 * every pool: some 7 seconds of CPU for the first and one to four for each after it.
 */
export const sellFees = (key: Hex): Promise<KeeperRun> =>
  asKeeper(key, (TOKENS as Token[]).filter((token) => token.address !== "ETH" && !isDollar(token)), async ({ run, account, waiting, hasTime, send, landed }) => {
    /** One sale of a token, as much of it at once as the price allows. */
    async function sell(token: Token, available: bigint): Promise<boolean> {
      for (const part of PARTS) {
        const amount = available / part;
        const quote = amount > 0n ? await findRoutes(token, AUSD, amount.toString()) : null;
        if (!quote || !quoteCanUseAether(quote)) {
          run.skipped[token.symbol] = "no route";
          return true;
        }
        if (quote.totalAmountOut < LEAST_AUSD) {
          run.skipped[token.symbol] = "too little yet";
          return true;
        }
        const impact = (await quote.impactCheck)?.priceImpact ?? quote.priceImpact ?? 0;
        if (impact > MAX_IMPACT) continue;

        const deadline = BigInt(Math.floor(Date.now() / 1000)) + DEADLINE_S;
        const saleFor = (least: bigint) =>
          buildAetherParams({ routes: quote.routes, tokenIn: token, tokenOut: AUSD, totalAmountIn: amount, totalAmountOutMin: least, recipient: fees.address, deadline });
        const { result } = await client.simulateContract({ ...fees, account, functionName: "convert", args: [saleFor(1n)] });
        const going = await send(token.symbol, "convert", [saleFor(((result as bigint) * LEAST_BPS) / 10_000n)]);
        // Sales in different tokens end in the same few pools, thin ones among them: worked out before
        // this one has landed, the next was seen to bring 43% less than simulated.
        await landed();
        return going;
      }
      run.skipped[token.symbol] = "would move the price too much";
      return true;
    }

    // Without new fees there is nothing in a token but what an earlier sale left for the price's sake.
    const toSell = waiting.filter(({ forDividends, isNew }) => isNew && forDividends > 0n);
    // A run has time for a few sales. Starting anywhere in the list, none is always the one left out.
    const first = Math.floor(Math.random() * toSell.length);
    let going = true;
    for (const { token, forDividends } of [...toSell.slice(first), ...toSell.slice(0, first)]) {
      if (!going) break;
      if (!hasTime()) {
        run.skipped[token.symbol] = "no time left";
        continue;
      }
      try {
        going = await sell(token, forDividends);
      } catch (error) {
        run.skipped[token.symbol] = reasonOf(error);
      }
    }
  });
