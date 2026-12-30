/**
 * What the tokens were worth a while ago, for the schedules to hold today's price against. Theirs are the
 * only trades whose time is known beforehand, so a pool can be moved just before one and back right
 * after it. A price from before then has to be held for all that time, against everyone who trades on it.
 *
 * Server-only: not every endpoint keeps old state, and `rpc` asks on until one that does has answered.
 */
import { numberToHex, toFunctionSelector } from "viem";

import type { Pool } from "../swap/liquidity";
import { usdcPrices, type UsdcPrices } from "../swap/poolPrices";
import { readCalls, readPoolStates, word, wordAt } from "../swap/poolReads";
import { rpc } from "./pool-snapshot";

const BALANCE_OF = toFunctionSelector("function balanceOf(address)");

/** The prices `pools` (V3, as `loadPools` lists them) gave `blocks` ago. Throws when they cannot be read. */
export async function pastPrices(pools: Pool[], blocks: bigint): Promise<UsdcPrices> {
  const block = numberToHex(BigInt((await rpc("eth_blockNumber", [])) as string) - blocks);
  const ethCall = (to: string, data: string) => rpc("eth_call", [{ to, data }, block]);
  const [states, balances] = await Promise.all([
    readPoolStates({ v3: pools.map(({ id }) => ({ address: id })) as never[] }, ethCall),
    readCalls(pools.flatMap(({ id, token0, token1 }) => [token0, token1].map(({ address }) => ({ target: address, data: `${BALANCE_OF}${word(id)}` }))), ethCall),
  ]);
  if (states.v3.includes(undefined) || balances.includes(undefined)) throw new Error("past prices not read");
  return usdcPrices(
    pools.flatMap((pool, index) => {
      // A pool that was not there yet, or that nobody could trade in, had no price.
      const state = states.v3[index];
      const [held0, held1] = balances.slice(2 * index, 2 * index + 2);
      return state && held0 && held1 ? [{ ...pool, ...state, balance0: wordAt(held0, 0), balance1: wordAt(held1, 0) } as Pool] : [];
    }),
  );
}
