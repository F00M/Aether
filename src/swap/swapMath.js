// Exact Uniswap swap math on BigInt, so a swap simulated here pays what the pool itself pays.
//
// V3 and V4 share one algorithm: SqrtPriceMath, SwapMath.computeSwapStep and the tick-by-tick loop
// of Pool.swap, with the contracts' own rounding. A pool's state is plain data
// ({ sqrtPriceX96, tick, liquidity, fee, tickSpacing, ticks }) and every function here is pure:
// applying a swap returns a new state instead of changing the old one, which is what lets the
// router try a chunk on every path and keep only the one it picks.
//
// Tick data is optional. With it (`ticks`: the bitmap words and liquidityNet values that were
// read), crossings are exact; past the last word that was read the swap stops and reports what is
// left, because liquidity there is unknown. Without it the swap stays inside the current range,
// which is exact only while the trade is small next to the pool — the router uses that to rank
// candidates, never to price a route.
import { sqrtRatioAtTick, MIN_TICK, MAX_TICK } from './v3Math'

const Q96 = 1n << 96n
const MAX_UINT160 = (1n << 160n) - 1n
const MAX_UINT256 = (1n << 256n) - 1n
const PIPS = 1_000_000n

export const MIN_SQRT_RATIO = 4295128739n
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n

const mulDiv = (a, b, d) => (a * b) / d
const mulDivUp = (a, b, d) => {
  const product = a * b
  const q = product / d
  return product % d === 0n ? q : q + 1n
}
const divUp = (a, d) => (a % d === 0n ? a / d : a / d + 1n)

// ------------------------------------------------------------------ SqrtPriceMath

function nextSqrtFromAmount0Up(sqrtP, liquidity, amount, add) {
  if (amount === 0n) return sqrtP
  const numerator1 = liquidity << 96n
  if (add) {
    const product = amount * sqrtP
    if (product <= MAX_UINT256) {
      const denominator = numerator1 + product
      if (denominator >= numerator1) return mulDivUp(numerator1, sqrtP, denominator)
    }
    return divUp(numerator1, numerator1 / sqrtP + amount)
  }
  const product = amount * sqrtP
  if (numerator1 <= product) throw new Error('price out of range')
  return mulDivUp(numerator1, sqrtP, numerator1 - product)
}

function nextSqrtFromAmount1Down(sqrtP, liquidity, amount, add) {
  if (add) {
    const quotient = amount <= MAX_UINT160 ? (amount << 96n) / liquidity : mulDiv(amount, Q96, liquidity)
    return sqrtP + quotient
  }
  const quotient = amount <= MAX_UINT160 ? divUp(amount << 96n, liquidity) : mulDivUp(amount, Q96, liquidity)
  if (sqrtP <= quotient) throw new Error('price out of range')
  return sqrtP - quotient
}

function nextSqrtFromInput(sqrtP, liquidity, amountIn, zeroForOne) {
  return zeroForOne
    ? nextSqrtFromAmount0Up(sqrtP, liquidity, amountIn, true)
    : nextSqrtFromAmount1Down(sqrtP, liquidity, amountIn, true)
}

function amount0Delta(sqrtA, sqrtB, liquidity, roundUp) {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA]
  const numerator1 = liquidity << 96n
  const numerator2 = sqrtB - sqrtA
  return roundUp
    ? divUp(mulDivUp(numerator1, numerator2, sqrtB), sqrtA)
    : mulDiv(numerator1, numerator2, sqrtB) / sqrtA
}

function amount1Delta(sqrtA, sqrtB, liquidity, roundUp) {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA]
  return roundUp ? mulDivUp(liquidity, sqrtB - sqrtA, Q96) : mulDiv(liquidity, sqrtB - sqrtA, Q96)
}

// ------------------------------------------------------------------ SwapMath (exact input)

function computeSwapStep(sqrtCurrent, sqrtTarget, liquidity, amountRemaining, feePips) {
  const zeroForOne = sqrtCurrent >= sqrtTarget
  const lessFee = mulDiv(amountRemaining, PIPS - feePips, PIPS)
  let amountIn = zeroForOne
    ? amount0Delta(sqrtTarget, sqrtCurrent, liquidity, true)
    : amount1Delta(sqrtCurrent, sqrtTarget, liquidity, true)
  const sqrtNext = lessFee >= amountIn ? sqrtTarget : nextSqrtFromInput(sqrtCurrent, liquidity, lessFee, zeroForOne)
  const reached = sqrtNext === sqrtTarget
  let amountOut
  if (zeroForOne) {
    if (!reached) amountIn = amount0Delta(sqrtNext, sqrtCurrent, liquidity, true)
    amountOut = amount1Delta(sqrtNext, sqrtCurrent, liquidity, false)
  } else {
    if (!reached) amountIn = amount1Delta(sqrtCurrent, sqrtNext, liquidity, true)
    amountOut = amount0Delta(sqrtCurrent, sqrtNext, liquidity, false)
  }
  const feeAmount = reached ? mulDivUp(amountIn, feePips, PIPS - feePips) : amountRemaining - amountIn
  return { sqrtNext, amountIn, amountOut, feeAmount }
}

// ------------------------------------------------------------------ ticks

// Largest tick whose sqrt ratio is at or below `sqrtP` (TickMath.getTickAtSqrtRatio). A float log
// lands within a tick or two; the exact ratio settles it.
export function tickAtSqrtRatio(sqrtP) {
  const ratio = Number(sqrtP) / 2 ** 96
  let tick = Math.floor(Math.log(ratio * ratio) / Math.log(1.0001))
  tick = Math.min(MAX_TICK, Math.max(MIN_TICK, Number.isFinite(tick) ? tick : 0))
  while (tick > MIN_TICK && sqrtRatioAtTick(tick) > sqrtP) tick--
  while (tick < MAX_TICK && sqrtRatioAtTick(tick + 1) <= sqrtP) tick++
  return tick
}

const msb = x => x.toString(2).length - 1
const lsb = x => msb(x & -x)

// TickBitmap.nextInitializedTickWithinOneWord over the words that were read. Returns null when the
// word it needs was not read: liquidity past that point is unknown.
function nextInitializedTick(ticks, tick, spacing, lte) {
  let compressed = Math.trunc(tick / spacing)
  if (tick < 0 && tick % spacing !== 0) compressed--
  if (lte) {
    const word = compressed >> 8
    const bit = compressed & 255
    const bitmap = ticks.words.get(word)
    if (bitmap === undefined) return null
    const masked = bitmap & ((1n << BigInt(bit)) - 1n + (1n << BigInt(bit)))
    return masked !== 0n
      ? { tick: (compressed - (bit - msb(masked))) * spacing, initialized: true }
      : { tick: (compressed - bit) * spacing, initialized: false }
  }
  const next = compressed + 1
  const word = next >> 8
  const bit = next & 255
  const bitmap = ticks.words.get(word)
  if (bitmap === undefined) return null
  const masked = bitmap & ~((1n << BigInt(bit)) - 1n)
  return masked !== 0n
    ? { tick: (next + (lsb(masked) - bit)) * spacing, initialized: true }
    : { tick: (next + (255 - bit)) * spacing, initialized: false }
}

// ------------------------------------------------------------------ swaps

// What a swap gave. The pool after it is only built when it is first asked for: a search tries tens
// of thousands of swaps and goes on from few of them.
class Swapped {
  #build
  #state
  constructor(amountOut, remaining, exact, steps, build) {
    this.amountOut = amountOut
    this.remaining = remaining
    this.exact = exact
    this.steps = steps
    this.#build = build
  }
  get state() {
    return (this.#state ??= this.#build())
  }
}

/** Constant product with the 0.30% pair fee — the V2 pair's own formula. */
export function v2AmountOut(amountIn, reserveIn, reserveOut) {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n
  const inWithFee = amountIn * 997n
  return (inWithFee * reserveOut) / (reserveIn * 1000n + inWithFee)
}

/**
 * Exact-input swap through a concentrated-liquidity pool (V3 or V4).
 *
 * Returns { amountOut, remaining, state, exact, steps }: `remaining` is input the pool could not
 * take inside the range that is known (0n for a complete fill), `state` the pool after the swap,
 * `exact` false when no tick data was available and the swap was kept inside the current range, and
 * `steps` how many tick ranges the swap walked (what its gas grows with).
 */
export function clSwap(pool, amountIn, zeroForOne) {
  const fee = BigInt(directionFee(pool, zeroForOne))
  if (amountIn <= 0n || pool.liquidity <= 0n || fee >= PIPS) return new Swapped(0n, amountIn, true, 0, () => pool)
  const limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n
  let sqrtP = pool.sqrtPriceX96
  let tick = pool.tick
  let liquidity = pool.liquidity
  let remaining = amountIn
  let amountOut = 0n

  if (!pool.ticks) {
    // Inside the current range only, however far that is.
    if (liquidity > 0n) {
      const step = computeSwapStep(sqrtP, limit, liquidity, remaining, fee)
      remaining -= step.amountIn + step.feeAmount
      amountOut = step.amountOut
      sqrtP = step.sqrtNext
    }
    return new Swapped(amountOut, remaining, false, 1, () => ({ ...pool, sqrtPriceX96: sqrtP, tick: tickAtSqrtRatio(sqrtP) }))
  }

  const spacing = pool.tickSpacing
  let steps = 0
  while (remaining > 0n && sqrtP !== limit) {
    steps++
    const next = nextInitializedTick(pool.ticks, tick, spacing, zeroForOne)
    if (!next) break
    const tickNext = Math.min(MAX_TICK, Math.max(MIN_TICK, next.tick))
    const sqrtNextTick = sqrtRatioAtTick(tickNext)
    const target = zeroForOne ? (sqrtNextTick < limit ? limit : sqrtNextTick) : (sqrtNextTick > limit ? limit : sqrtNextTick)
    if (liquidity > 0n) {
      const step = computeSwapStep(sqrtP, target, liquidity, remaining, fee)
      remaining -= step.amountIn + step.feeAmount
      amountOut += step.amountOut
      sqrtP = step.sqrtNext
    } else {
      // An empty stretch: the price moves to the next tick for free.
      sqrtP = target
    }
    if (sqrtP === sqrtNextTick) {
      if (next.initialized) {
        const net = pool.ticks.net.get(tickNext)
        if (net === undefined) break
        liquidity += zeroForOne ? -net : net
        if (liquidity < 0n) liquidity = 0n
      }
      tick = zeroForOne ? tickNext - 1 : tickNext
    } else {
      // The input ran out, or the price limit was reached, between two ticks: the walk ends here.
      return new Swapped(amountOut, remaining, true, steps, () => ({ ...pool, sqrtPriceX96: sqrtP, tick: tickAtSqrtRatio(sqrtP), liquidity }))
    }
  }
  return new Swapped(amountOut, remaining, true, steps, () => ({ ...pool, sqrtPriceX96: sqrtP, tick, liquidity }))
}

/**
 * One hop through any pool. `pool.kind` is 'v2' (state: reserve0/reserve1) or 'v3'/'v4' (state as
 * clSwap). Returns { amountOut, remaining, state, exact } with the same meaning as clSwap.
 */
export function swapPool(pool, amountIn, zeroForOne) {
  if (pool.kind === 'v2') {
    const [reserveIn, reserveOut] = zeroForOne ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0]
    const amountOut = v2AmountOut(amountIn, reserveIn, reserveOut)
    return new Swapped(amountOut, 0n, true, 1, () => (zeroForOne
      ? { ...pool, reserve0: pool.reserve0 + amountIn, reserve1: pool.reserve1 - amountOut }
      : { ...pool, reserve1: pool.reserve1 + amountIn, reserve0: pool.reserve0 - amountOut }))
  }
  return clSwap(pool, amountIn, zeroForOne)
}

/**
 * The fee a swap in this direction pays, in pips. V4 adds the protocol fee (one per direction)
 * on top of the LP fee; V3's protocol fee is a share of the LP fee and changes nothing for the
 * trader.
 */
export function directionFee(pool, zeroForOne) {
  if (pool.kind === 'v2') return 3000
  const lpFee = pool.lpFee ?? pool.fee
  const protocolFee = pool.kind === 'v4' ? (zeroForOne ? (pool.protocolFee ?? 0) & 0xfff : (pool.protocolFee ?? 0) >> 12) : 0
  return protocolFee === 0 ? lpFee : protocolFee + lpFee - Math.floor((protocolFee * lpFee) / 1e6)
}

/** Output per unit of input at the pool's current price, fees excluded, as a float. */
export function spotRate(pool, zeroForOne) {
  if (pool.kind === 'v2') {
    const [reserveIn, reserveOut] = zeroForOne ? [pool.reserve0, pool.reserve1] : [pool.reserve1, pool.reserve0]
    return Number(reserveOut) / Number(reserveIn)
  }
  const price = (Number(pool.sqrtPriceX96) / 2 ** 96) ** 2
  return zeroForOne ? price : 1 / price
}

/** Fee of a swap in this direction as a fraction (0.003 for 0.30%). */
export function feeFraction(pool, zeroForOne) {
  return directionFee(pool, zeroForOne) / 1e6
}
