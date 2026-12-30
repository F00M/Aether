/**
 * Keeps aUSD at one USDC in the pools as well, not only at its own contract. A swap elsewhere can leave
 * a pool with aUSD at another price; contracts/src/peg/AetherLenticular.sol then buys what is cheap there and
 * redeems it, or mints and sells where it is dear. It borrows the USDC within the transaction, and
 * what it gains goes where the swap fees go: half to those who lock AETHER.
 *
 * Anyone may have it do that, and it refuses a trade that would lose. The key used here only pays for gas.
 *
 * Server-only.
 */
import "./server-engine";

import { encodeFunctionData, parseAbi, parseEther } from "viem";

import { loadPools } from "../swap/liquidity";
import { invalidatePoolStates } from "../swap/poolState";
import { findRestores } from "../swap/pegRoutes";
import { client } from "../swap/quoteProviders";
import { reasonOf, type Keeper } from "./keeper";
import { pastPrices } from "./past-prices";
import { poolFeed } from "./pool-snapshot";

// Like aUSD's own, this address follows from the contract's code.
const PEG_ADDRESS = "0x2541AEb094dEF3323caE3ea655945e62126b3ABb" as const;
const PEG_ABI = parseAbi([
  "struct Hop { uint8 version; address tokenIn; address tokenOut; uint24 fee; int24 tickSpacing; }",
  "function restore(Hop[] path, uint256 amount, uint256 least) returns (uint256 gain)",
  "error InvalidPath()",
  "error InvalidAmount()",
  "error PastPeg()",
  "error TooLittleGained(uint256 gain)",
  "error InsufficientLiquidity()",
  "error PoolDoesNotExist()",
  "error PriceLimitAlreadyExceeded(uint160 sqrtPriceCurrentX96, uint160 sqrtPriceLimitX96)",
  "error TransferFailed()",
]);

// In USDC: a pool that would give less than this is close enough.
const LEAST_GAIN = 1_000_000n;
// What a trade must gain of what it gained when simulated. The rest is for the price to move until it lands.
const LEAST_BPS = 9_000n;
// A price that is no older than the last run of the schedule could have been made for this one.
const LAST_RUN = 75n;
// The same wallet pays for the dividends, so this much is left for them.
const LEFT_FOR_DIVIDENDS = parseEther("0.01");

export async function restorePeg({ run, account, hasTime, send, landed }: Keeper): Promise<void> {
  if (!(await client.getCode({ address: PEG_ADDRESS }))) {
    run.status = "not deployed";
    return;
  }
  // Without them only the pool of aUSD and USDC can be brought back: it needs no other price.
  const before = await loadPools()
    .then((pools) => pastPrices(pools, LAST_RUN))
    .catch(() => new Map<string, number>());
  const leave = new Set<string>();
  // One at a time: the pools share the ones they are traded on through, so each changes what the next one takes.
  while (hasTime()) {
    invalidatePoolStates();
    const found = await findRestores(await poolFeed(), LEAST_GAIN, before, run.skipped);
    if (!found) {
      run.skipped.pools = "not read in time";
      return;
    }
    const next = found.find(({ pool }) => !leave.has(pool));
    if (!next) return;
    try {
      const restore = (least: bigint) => ({ address: PEG_ADDRESS, abi: PEG_ABI, functionName: "restore", args: [next.path as never, next.amount, least] }) as const;
      const { result: gain } = await client.simulateContract({ ...restore(LEAST_GAIN), account });
      if ((await client.getBalance({ address: account })) < LEFT_FOR_DIVIDENDS) {
        run.skipped[next.pool] = "the ETH left is for the dividends";
        return;
      }
      const before = run.sent.length;
      if (!(await send(next.pool, PEG_ADDRESS, encodeFunctionData(restore((gain * LEAST_BPS) / 10_000n))))) return;
      if (run.sent.length === before) {
        leave.add(next.pool);
        continue;
      }
      await landed();
      // What failed after it worked when simulated costs gas each time: the rest waits for the next run.
      if (run.sent.at(-1)?.status !== "confirmed") return;
    } catch (error) {
      run.skipped[next.pool] = reasonOf(error, PEG_ABI);
      leave.add(next.pool);
    }
  }
  run.skipped.pools = "no time left";
}
