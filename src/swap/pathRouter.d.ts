import type { SplitResult } from "./quoteEngine";
import type { Token } from "./types";

/** Hand-written types for the local router (plain JS). */

export function findLocalRoutes(
  tokenIn: Token,
  tokenOut: Token,
  amountRaw: string,
  options?: { blockedRouteKeys?: string[]; blockedPools?: string[]; resaleCheck?: boolean; quick?: boolean; enough?: bigint; valueOnly?: boolean; wanted?: () => boolean },
): Promise<SplitResult | null>;

export function tradesTaxedToken(tokenIn: Token, tokenOut: Token): boolean;
export function taxedTradeError(tokenIn: Token, tokenOut: Token): Error;

/** The local router, falling back to the quoter-based engine when it has no answer. */
export function findRoutes(
  tokenIn: Token,
  tokenOut: Token,
  amountRaw: string,
  options?: { fast?: boolean; blockedRouteKeys?: string[]; blockedPools?: string[]; enableMixed?: boolean; resaleCheck?: boolean },
): Promise<SplitResult | null>;
