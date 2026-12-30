// Finds the Uniswap pools that price aUSD off the one USDC it is minted and redeemed for, and the
// trade that brings each of them back: aUSD that is cheap in a pool is bought there and redeemed,
// aUSD that is dear is minted and sold there. A pool of aUSD and another token has no dollar price of
// its own, so that token is traded on through one of its pools with USDC.
//
// Only finds them. contracts/src/peg/AetherLenticular.sol makes the trade, and refuses one that
// loses or that goes past the peg.
import { erc20Abi } from 'viem'

import { AUSD, TOKENS } from '../config/tokens'
import { v4PoolIdOf } from './localQuote'
import { loadPools } from './poolState'
import { ETH_ADDRESS, POOL_MANAGER, USDC_ADDRESS, WETH } from './quoteConfig'
import { client } from './quoteProviders'
import { feeFraction, spotRate, swapPool } from './swapMath'

const USDC_KEY = USDC_ADDRESS.toLowerCase()
const AUSD_KEY = AUSD.address.toLowerCase()
const WETH_KEY = WETH.toLowerCase()
const V3_SPACING = { 100: 1, 500: 10, 3000: 60, 10000: 200 }
// The order of the contract's Version.
const VERSION = { v2: 0, v3: 1, v4: 2 }

const ONE = 1_000_000n
// Anyone can open a pool of USDC and the token in between at any price. One counts if it takes this much
// USDC for at most this much less than its price, fee included, and if that price is near the middle one.
const PROBE = 1_000n * ONE
const MOST_IMPACT = 0.05
const NEAR = 0.02
// Few tokens have enough pools with USDC for the middle one to be a real one whatever is put beside it. So a
// pool is also held against what the token was worth before (see findRestores), and is out if it is this far off.
const FAR = 0.1
// A trade goes this far towards the best amount. The contract refuses one that goes past it, which the
// best amount itself would do as soon as the price moves a little before it lands.
const PART_OF_BEST = 97n
// Ticks are read this many times as far out as for a quote: a pool can be a long way off.
const TICK_SPAN = 3

// Native ETH and WETH are one token here: the contract wraps on the way.
const nodeOf = token => (token === ETH_ADDRESS ? WETH_KEY : token)
// Anyone can open a pool of aUSD and a token of their own, whose transfers can do as they like. Only listed tokens are
// traded through.
const LISTED = new Map(TOKENS.map(token => [nodeOf(token.address.toLowerCase()), token]))
const otherNode = (pool, node) => (nodeOf(pool.token0) === node ? nodeOf(pool.token1) : nodeOf(pool.token0))

/** The feed's rows (see poolFeedRows.js) of the pools between `node` and any token `wanted` says yes to. */
function poolsOf(rows, node, wanted) {
  const pools = []
  const take = (row, make) => {
    const [a, b] = [nodeOf(row[0]), nodeOf(row[1])]
    if ((a === node && wanted(b)) || (b === node && wanted(a))) pools.push({ token0: row[0], token1: row[1], ...make(row) })
  }
  for (const row of rows.v4) {
    take(row, ([currency0, currency1, fee, tickSpacing]) => {
      const id = v4PoolIdOf({ currency0, currency1, fee, tickSpacing, hooks: ETH_ADDRESS })
      return { kind: 'v4', key: `v4:${id}`, id, fee, tickSpacing }
    })
  }
  for (const row of rows.v3) take(row, ([, , fee, address]) => ({ kind: 'v3', key: `v3:${address}`, address, fee, tickSpacing: V3_SPACING[fee] }))
  // Those with a fifth column are another exchange's, which the contract does not trade through.
  for (const row of rows.v2) if (!row[4]) take(row, ([, , address]) => ({ kind: 'v2', key: `v2:${address}`, address, fee: 3000, tickSpacing: 0 }))
  return pools.filter(({ kind, fee, tickSpacing }) => (kind === 'v4' ? fee < 1_000_000 : tickSpacing !== undefined))
}

/** The pools of USDC and one other token whose price can be gone by. `was` is what they gave for one USDC before. */
function trusted(pools, was) {
  const priced = pools.flatMap(pool => {
    const zeroForOne = pool.token0 === USDC_KEY
    const price = spotRate(pool, zeroForOne)
    // Not so for a token without a price from before: then none of its pools counts.
    if (!(Math.abs(price / was - 1) <= FAR)) return []
    const { amountOut, remaining } = swapPool(pool, PROBE, zeroForOne)
    return remaining === 0n && Number(amountOut) >= Number(PROBE) * price * (1 - MOST_IMPACT) ? [{ pool, price }] : []
  })
  const middle = priced.map(({ price }) => price).sort((a, b) => a - b)[priced.length >> 1]
  return priced.filter(({ price }) => Math.abs(price / middle - 1) <= NEAR).map(({ pool }) => pool)
}

/** A price in USDC of a whole token as the pools have it: the token's units for one unit of USDC. */
const rawPerUsdc = (node, price) => 10 ** LISTED.get(node).decimals / Number(ONE) / price

/** The path as a list of { pool, zeroForOne }, starting from `from`. */
function walk(pools, from) {
  let node = from
  return pools.map(pool => {
    const zeroForOne = nodeOf(pool.token0) === node
    node = otherNode(pool, node)
    return { pool, zeroForOne }
  })
}

/** USDC back for `amount` of it, or null where a pool cannot take it all. */
function backFor(hops, amount) {
  for (const { pool, zeroForOne } of hops) {
    const swapped = swapPool(pool, amount, zeroForOne)
    if (swapped.remaining > 0n || swapped.amountOut === 0n) return null
    amount = swapped.amountOut
  }
  return amount
}

/** The amount that gains most. The gain only rises up to it and only falls after it. */
function bestAmount(hops, most) {
  const gain = amount => (backFor(hops, amount) ?? 0n) - amount
  let [low, high] = [ONE, most]
  while (high - low > low / 1000n + 1n) {
    const third = (high - low) / 3n
    if (gain(low + third) < gain(high - third)) low += third
    else high -= third
  }
  const amount = (low * PART_OF_BEST) / 100n
  return { amount, gain: gain(amount) }
}

const hopOf = ({ pool, zeroForOne }) => {
  const [tokenIn, tokenOut] = zeroForOne ? [pool.token0, pool.token1] : [pool.token1, pool.token0]
  return { version: VERSION[pool.kind], tokenIn, tokenOut, fee: pool.kind === 'v2' ? 0 : pool.fee, tickSpacing: pool.tickSpacing }
}

/**
 * The trade that gains most for every pool of aUSD that is off the peg by enough to gain `least`,
 * the largest gain first. `rows` is the pool feed as it is stored, `before` the tokens' prices in USDC some
 * time ago (see src/lib/past-prices.ts). A token whose pools of aUSD had to be left alone for want of a price
 * is named in `skipped`. null while prices could not be read.
 */
export async function findRestores(rows, least, before, skipped = {}) {
  const own = poolsOf(rows, AUSD_KEY, node => LISTED.has(node))
  const between = new Set(own.map(pool => otherNode(pool, AUSD_KEY)).filter(node => node !== USDC_KEY))
  const onwards = poolsOf(rows, USDC_KEY, node => between.has(node))

  const [read, held] = await Promise.all([
    loadPools([...own, ...onwards].map(pool => ({ pool, span: TICK_SPAN }))),
    client.readContract({ address: USDC_ADDRESS, abi: erc20Abi, functionName: 'balanceOf', args: [POOL_MANAGER] }),
  ])
  const priced = pools => pools.flatMap(pool => {
    const { state, ticks } = read.get(pool.key) ?? {}
    return state && (pool.kind === 'v2' || ticks) ? [{ ...pool, ...state, ticks }] : []
  })
  const live = priced(own)
  // Every pool that did not answer is missing from `read`: none did when the network is down. A feed that has not
  // got as far as aUSD's pools yet has none to ask for.
  if (!read.size) return null

  const byToken = new Map()
  for (const pool of priced(onwards)) {
    const token = otherNode(pool, USDC_KEY)
    byToken.set(token, [...(byToken.get(token) ?? []), pool])
  }
  for (const token of between) {
    const pools = trusted(byToken.get(token) ?? [], rawPerUsdc(token, before.get(token)))
    byToken.set(token, pools)
    if (!pools.length) skipped[LISTED.get(token).symbol] = 'no price to go by'
  }

  const found = []
  for (const pool of live) {
    const token = otherNode(pool, AUSD_KEY)
    const loops = token === USDC_KEY ? [[pool]] : (byToken.get(token) ?? []).map(onward => [onward, pool])
    let best = null
    for (const loop of loops) {
      for (const hops of [walk(loop, USDC_KEY), walk([...loop].reverse(), AUSD_KEY)]) {
        // At the very price of the pools, fees included: most loops end here.
        const rate = hops.reduce((product, hop) => product * spotRate(hop.pool, hop.zeroForOne) * (1 - feeFraction(hop.pool, hop.zeroForOne)), 1)
        if (rate <= 1) continue
        // What is minted and sold is paid for by the PoolManager twice before any of it comes back: once as
        // the loan and once by the pool.
        const { amount, gain } = bestAmount(hops, held / 2n)
        if (gain >= least && gain > (best?.gain ?? 0n)) best = { pool: pool.key, path: hops.map(hopOf), amount, gain }
      }
    }
    if (best) found.push(best)
  }
  return found.sort((a, b) => (b.gain > a.gain ? 1 : -1))
}
