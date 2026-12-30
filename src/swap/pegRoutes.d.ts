/** Hand-written types for the search for pools that are off aUSD's peg (plain JS). */

export type PegHop = { version: number; tokenIn: string; tokenOut: string; fee: number; tickSpacing: number };
export type Restore = {
  /** The pool that is off, by its version and address (V4: its id). */
  pool: string;
  path: PegHop[];
  /** USDC to trade with, and what comes back beyond it. */
  amount: bigint;
  gain: bigint;
};

/**
 * `rows` is the pool feed as poolFeedRows.js keeps it. `skipped` gets the reason, by symbol, for each token whose
 * pools were left alone. null while prices could not be read.
 */
export function findRestores(
  rows: unknown,
  least: bigint,
  before: ReadonlyMap<string, number>,
  skipped?: Record<string, string>,
): Promise<Restore[] | null>;
