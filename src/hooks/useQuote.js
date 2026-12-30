'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { usePublicClient } from 'wagmi'
import { formatUnits, parseUnits } from 'viem'
import {
  AETHER_AGGREGATOR,
  AETHER_AGGREGATOR_ABI,
  AETHER_GAS_BUDGET,
  ERC20_ABI,
  buildAetherParams,
  classifyFailingRoutes,
  quoteCanUseAether,
} from '../swap/aetherBuilder'
import { aetherFeeBps, aetherFeeDiscountBps, loadAetherFee, netOfAetherFee } from '../swap/aetherFee'
import { ausdRoute, isAusdStep, loadAusdSwappable, recheckAusdSwappable } from '../swap/aetherUsd'
import { calibrateLocal, invalidateLocalState, localEstimate } from '../swap/localQuote'
import { fetchLifiQuote } from '../swap/lifi'
import { findLocalRoutes, taxedTradeError, tradesTaxedToken } from '../swap/pathRouter'
import { invalidatePoolStates } from '../swap/poolState'
import {
  API_QUOTE_REFRESH_AGE_MS,
  API_SANITY_MAX_LOCAL_BPS,
  fetchUniswapApiQuote,
  findSplitRoutes,
  invalidateQuoteCache,
  isEthWethPair,
  routeExecutionKey,
  tokenByAddress,
} from '../swap/quoteEngine'

const API_SANITY_MIN_LOCAL_BPS = 9950n
// LI.FI is rate-limited without an API key, so it's re-asked less eagerly than the Uniswap API:
// once per run, plus one refresh when the full scan lands if the number in hand is older than this.
const LIFI_REFRESH_AGE_MS = 15_000
// A route search this fresh answers another run for the same trade.
const SEARCH_SHARE_MS = 5_000
// Pauses before the router is asked again when pools didn't answer it (the last one repeats). After
// this many repeats the quote says so and the other venues can be used meanwhile.
const UNREAD_RETRY_MS = [1_500, 3_000, 5_000, 10_000]
const UNREAD_TELL_AFTER = 1
// USDC and aUSD change into each other one for one at the aUSD contract, free and at any size. Pools
// take the trade only when they pay more than this on top after Aether's fee, and get this long to say so.
const PAR_MIN_GAIN_BPS = 10n
const PAR_SEARCH_MS = 8_000

const nullAfter = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(resolve, ms, null))])

// Tags a LI.FI quote with how it compares to the Aether total on screen. Unavailable results pass
// through untouched so the routes panel can say LI.FI had nothing.
function compareLifi(lifiQuote, totalAmountOut, tokenOut) {
  if (!lifiQuote || lifiQuote.unavailable || totalAmountOut == null) return lifiQuote ?? null
  const delta = BigInt(lifiQuote.amountOut) - BigInt(totalAmountOut)
  return {
    ...lifiQuote,
    isBetter: delta > 0n,
    deltaFormatted: (Number(delta) / 10 ** tokenOut.decimals).toFixed(6),
  }
}

function attachLifiQuote(current, lifiQuote, tokenOut) {
  if (!current || current.isConversion) return current
  return { ...current, lifiQuote: compareLifi(lifiQuote, current.totalAmountOut, tokenOut) }
}

export {
  POSITION_MANAGER,
  UNISWAP_API_ROUTER,
  UNIVERSAL_ROUTER,
  invalidateQuoteCache,
  isEthWethPair,
  routeExecutionKey,
  resolveAddress,
  resolveCurrency,
} from '../swap/quoteEngine'

// The minimum the swap accepts, from the raw total. Rounding the output to 6 decimals first cost a
// small output its digits (0.000103 ETH left a 1% margin instead of 0.5%) and floored a tiny one to 0.
// `floor` is what the trade gets elsewhere whatever the pools do: no minimum goes under it.
function minOutFormatted(totalAmountOut, slippage, tokenOut, floor = 0n) {
  const bps = BigInt(Math.round(Number.parseFloat(slippage) * 100))
  const min = (BigInt(totalAmountOut) * (10000n - bps)) / 10000n
  return formatUnits(min > floor ? min : floor, tokenOut.decimals)
}

// Instant, locally-computed stand-in shown while the real scan runs. Carries
// `provisional` so the UI can mark it as an estimate, and `routes: []` so the
// routes panel keeps showing its "finding…" state instead of inventing a split.
function buildLocalQuote({ local, tokenIn, tokenOut, amountIn, slippage }) {
  const amountOutNum = Number(local.amountOut) / 10 ** tokenOut.decimals
  const slip = parseFloat(slippage) / 100

  return {
    routes: [],
    totalAmountOut: local.amountOut.toString(),
    amountOutFormatted: amountOutNum.toFixed(6),
    minOutFormatted: minOutFormatted(local.amountOut, slippage, tokenOut),
    rate: (amountOutNum / parseFloat(amountIn)).toFixed(6),
    amountIn,
    fee: local.fee ?? 0,
    priceImpact: 0,
    priceImpactPct: '0.00',
    slippageUsed: (slip * 100).toFixed(2),
    isSplit: false,
    hasV4: local.kind === 2,
    apiQuote: null,
    provisional: true,
    approx: local.approx,
  }
}

function buildConversionQuote({ tokenOut, amountRaw, amountIn, routes }) {
  const amountOut = formatUnits(BigInt(amountRaw), tokenOut.decimals)

  return {
    routes,
    totalAmountOut: amountRaw,
    amountOutFormatted: amountOut,
    minOutFormatted: amountOut,
    rate: '1.000000',
    amountIn,
    fee: 0,
    priceImpact: 0,
    priceImpactPct: '0.00',
    slippageUsed: '0.00',
    isSplit: false,
    hasV4: false,
    isConversion: true,
    final: true,
    apiQuote: null,
  }
}

function buildRouteQuote({ split, apiQuote, lifiQuote, tokenIn, tokenOut, amountIn, slippage, atPar }) {
  const apiAmountOut = apiQuote?.amountOut ? BigInt(apiQuote.amountOut) : null
  const apiSanityWarning = !!apiAmountOut &&
    split.totalAmountOut > (apiAmountOut * API_SANITY_MAX_LOCAL_BPS / 10000n)
  const apiBetterTooMuch = !!apiAmountOut &&
    split.totalAmountOut * 10000n < apiAmountOut * API_SANITY_MIN_LOCAL_BPS
  const apiDelta = apiAmountOut != null ? apiAmountOut - split.totalAmountOut : null
  const apiDeltaNum = apiDelta != null ? Number(apiDelta) / 10 ** tokenOut.decimals : null
  const amountOutNum = Number(split.totalAmountOut) / 10 ** tokenOut.decimals
  const slip = parseFloat(slippage) / 100
  const priceImpact = split.priceImpact ?? 0
  // The local router measures every route against its pools' current prices (bounded by what the
  // output sells back for), so its impact is a real figure even when it rounds to 0. The quoter
  // engine leaves some routes at 0 for "unknown".
  const impactMeasured = split.splitMode === 'local' && !split.impactPending
  // What the routes would pay with no price impact, pool fees still taken: the reference the other
  // venues' payouts are read against for their own price impact. From the engine's own total, which
  // its impact describes, not the simulated one.
  const engineOutNum = Number(split.engineAmountOut ?? split.totalAmountOut) / 10 ** tokenOut.decimals
  const referenceOutNum = split.referenceAmountOut > 0
    ? split.referenceAmountOut / 10 ** tokenOut.decimals
    : priceImpact < 1 ? engineOutNum / (1 - priceImpact) : null
  // A mixed route or path counts only when one of its pools is V4: a V3→V3 bridge is pure V3.
  const hasV4 = split.routes.some(route =>
    route.type === 'v4_direct' ||
    route.type === 'v4_multihop' ||
    ((route.type?.startsWith('mixed') || route.type === 'path') && route.legs?.some(leg => leg.protocol === 'v4'))
  )

  return {
    routes: split.routes,
    totalAmountOut: split.totalAmountOut.toString(),
    amountOutFormatted: amountOutNum.toFixed(6),
    minOutFormatted: minOutFormatted(split.totalAmountOut, slippage, tokenOut, BigInt(atPar?.totalAmountOut ?? 0)),
    ...(atPar ? { atPar } : {}),
    rate: (amountOutNum / parseFloat(amountIn)).toFixed(6),
    amountIn,
    fee: split.routes.length > 0
      ? split.routes.reduce((best, route) => route.percent > best.percent ? route : best, split.routes[0]).fee
      : 0,
    priceImpact,
    priceImpactPct: (priceImpact * 100).toFixed(2),
    impactMeasured,
    spotAmountOut: impactMeasured ? referenceOutNum : null,
    slippageUsed: (slip * 100).toFixed(2),
    isSplit: split.routes.length > 1,
    hasV4,
    splitMode: split.splitMode,
    isBalanced: split.splitMode === 'balanced',
    balancedRejected: split.balancedRejected,
    apiSanityWarning,
    apiBetterTooMuch,
    apiQuote: apiQuote ? {
      ...apiQuote,
      isBetter: apiAmountOut > split.totalAmountOut,
      deltaFormatted: apiDeltaNum != null ? apiDeltaNum.toFixed(6) : null,
    } : null,
    lifiQuote: compareLifi(lifiQuote, split.totalAmountOut, tokenOut),
    sharedPoolsMerged: split.sharedPoolsMerged ?? 0,
    aetherFeeBps: split.aetherFeeBps ?? 0,
    aetherFeeDiscountBps: split.aetherFeeDiscountBps ?? 0,
    tokenTax: split.tokenTax ?? null,
  }
}

function attachApiQuote(current, apiQuote, tokenOut) {
  if (!current || !apiQuote?.amountOut) return current
  const apiAmountOut = BigInt(apiQuote.amountOut)
  const currentAmountOut = BigInt(current.totalAmountOut)
  const apiDelta = apiAmountOut - currentAmountOut
  const apiDeltaNum = Number(apiDelta) / 10 ** tokenOut.decimals

  return {
    ...current,
    apiSanityWarning: currentAmountOut > (apiAmountOut * API_SANITY_MAX_LOCAL_BPS / 10000n),
    apiBetterTooMuch: currentAmountOut * 10000n < apiAmountOut * API_SANITY_MIN_LOCAL_BPS,
    apiQuote: {
      ...apiQuote,
      isBetter: apiAmountOut > currentAmountOut,
      deltaFormatted: apiDeltaNum.toFixed(6),
    },
  }
}

// Multi-route splits: the engine quotes each route against a FRESH pool, but the routes execute
// sequentially in one execute() and move each other's pools — at whale size the summed total
// overshoots what the contract actually pays by several percent, so an honest preflight could
// never pass. One real execute() simulation (min = 1) returns the contract's true amountOut for
// the exact displayed set; that number goes on screen, so display = what the wallet receives.
// Needs the connected wallet's real balance + allowance — when unavailable (not connected, not
// yet approved, balance short) it returns null and the engine total stays (the click-time
// preflight re-measures and re-syncs honestly).
const splitAmountIn = split =>
  BigInt(split.totalAmountIn ?? 0) || split.routes.reduce((sum, route) => sum + BigInt(route.amountIn), 0n)

// The engine's total is what the pools pay out; execute() keeps the protocol fee before paying the
// recipient, so the number that goes on screen is net of it. A set Aether can't run is left as it
// is: the swap card only sends through the diamond, and its preflight reports such a set as failing.
const aetherFeeNow = () => ({ aetherFeeBps: aetherFeeBps(), aetherFeeDiscountBps: aetherFeeDiscountBps() })
function netSplit(split) {
  if (!split?.routes?.length || !quoteCanUseAether({ routes: split.routes })) return split
  return { ...split, totalAmountOut: netOfAetherFee(split.totalAmountOut), ...aetherFeeNow() }
}

// A revert that says "this wallet can't fund the swap yet" (no approval, balance short) rather than
// "a route in this set is dead". The click flow handles funding; screening routes for it is waste.
// A token that refuses a transfer halfway down a route reverts the same way as an unfunded wallet,
// so the wallet's own balance and allowance tell them apart. Taken for funding, that route stayed in
// the quote: the output counted what it could never pay, and Swap needed a second click.
async function isFundingRevert(error, { publicClient, swapper, tokenIn, amountIn }) {
  const message = error?.shortMessage ?? error?.message ?? ''
  // The second wording is viem's own for a wallet with less ETH than the call sends.
  if (/insufficient funds|exceeds the balance/i.test(message)) return true
  const reverted = error?.walk?.(e => e?.data?.errorName)
  if (reverted?.data?.errorName !== 'TransferFailed' && !/exceeds balance|exceeds allowance/i.test(message)) return false
  if (tokenIn.address === 'ETH') return false
  const read = (functionName, args) => publicClient.readContract({ address: tokenIn.address, abi: ERC20_ABI, functionName, args })
  try {
    const [balance, allowance] = await Promise.all([
      read('balanceOf', [swapper]),
      read('allowance', [swapper, AETHER_AGGREGATOR]),
    ])
    return balance < amountIn || allowance < amountIn
  } catch {
    return true
  }
}

// `total` is the contract's real payout for the set (null when it couldn't be measured).
// `routeRevert` marks a set that reverted for a reason other than funding: some route in it is
// likely dead, which is worth screening before the quote goes final.
async function simulateExecutedTotal({ publicClient, swapper, split, tokenIn, tokenOut }) {
  if (!publicClient || !swapper) return { total: null }
  // One route has nothing to move its pools before it: its own figure is exact, unless the token
  // keeps part of its transfers, which only the contract's own run settles.
  const taxed = split?.tokenTax?.in > 0 || split?.tokenTax?.out > 0
  if (!split?.routes?.length || (split.routes.length === 1 && !taxed)) return { total: null }
  if (!quoteCanUseAether({ routes: split.routes })) return { total: null }
  try {
    const params = buildAetherParams({
      routes: split.routes,
      tokenIn,
      tokenOut,
      totalAmountIn: splitAmountIn(split),
      totalAmountOutMin: 1n,
      recipient: swapper,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 1800),
    })
    const { result } = await publicClient.simulateContract({
      account: swapper,
      address: AETHER_AGGREGATOR,
      abi: AETHER_AGGREGATOR_ABI,
      functionName: 'execute',
      args: [params],
      value: tokenIn.address === 'ETH' ? params.amountIn : 0n,
      // Same real-world gas budget as the click-time preflight, so the number on screen is one a
      // transaction can actually deliver.
      gas: AETHER_GAS_BUDGET,
    })
    return { total: result != null && BigInt(result) > 0n ? BigInt(result) : null }
  } catch (error) {
    const funding = await isFundingRevert(error, { publicClient, swapper, tokenIn, amountIn: splitAmountIn(split) })
    return { total: null, routeRevert: !funding }
  }
}

// Routes that failed a solo simulation, remembered per pair so every keystroke's re-quote skips
// them without re-screening. Expire: a pool that was drained can be refilled.
const DEAD_ROUTE_TTL_MS = 10 * 60_000
const DEAD_ROUTE_SCREEN_ROUNDS = 3
const deadRoutesByPair = new Map()
// Pools only the failing routes used, per pair, kept the same way. Blocking just the route let the
// re-quote take another path through the same pool and fail again: a token that arrives short
// (one taxed on transfer) made a V2 pair revert with "K" on path after path.
const deadPoolsByPair = new Map()

const pairKey = (tokenIn, tokenOut) => `${tokenIn.address}>${tokenOut.address}`.toLowerCase()

function liveKeys(byPair, tokenIn, tokenOut) {
  const entry = byPair.get(pairKey(tokenIn, tokenOut))
  if (!entry) return []
  const now = Date.now()
  for (const [key, at] of entry) if (now - at > DEAD_ROUTE_TTL_MS) entry.delete(key)
  return [...entry.keys()]
}

function rememberKeys(byPair, tokenIn, tokenOut, keys) {
  const key = pairKey(tokenIn, tokenOut)
  const entry = byPair.get(key) ?? new Map()
  for (const value of keys) entry.set(value, Date.now())
  byPair.set(key, entry)
}

const deadRouteKeys = (tokenIn, tokenOut) => liveKeys(deadRoutesByPair, tokenIn, tokenOut)

export const deadPoolIds = (tokenIn, tokenOut) => liveKeys(deadPoolsByPair, tokenIn, tokenOut)

const routePools = route =>
  (route.legs?.length ? route.legs.map(leg => leg.poolId ?? leg.address) : [route.poolId ?? route.address])
    .filter(Boolean)
    .map(id => String(id).toLowerCase())

// For re-quotes outside the hook (the click-time fresh scan): the caller's blocks plus this pair's
// known-dead routes, so it never rebuilds a set the hook already screened out.
export function withDeadRouteKeys(tokenIn, tokenOut, keys = []) {
  return [...new Set([...keys, ...deadRouteKeys(tokenIn, tokenOut)])]
}

// Remembers routes of `routes` that failed on their own (`failingKeys`), and the pools that only
// those used: a pool a working route also went through is not the cause.
export function rememberRouteFailures(tokenIn, tokenOut, routes, failingKeys) {
  const failing = new Set(failingKeys)
  const failed = routes.filter(route => failing.has(routeExecutionKey(route)))
  const working = new Set(routes.filter(route => !failing.has(routeExecutionKey(route))).flatMap(routePools))
  rememberKeys(deadRoutesByPair, tokenIn, tokenOut, failingKeys)
  rememberKeys(deadPoolsByPair, tokenIn, tokenOut, failed.flatMap(routePools).filter(id => !working.has(id)))
}

// Solo-simulates each route of a set that reverted as a whole. Returns the keys of the routes that
// fail on their own — only when SOME do: all failing means the wallet (not the routes) is the
// problem, and blocking everything would leave nothing to quote.
async function screenDeadRoutes({ publicClient, swapper, split, tokenIn, tokenOut }) {
  try {
    const failing = await classifyFailingRoutes({
      publicClient,
      account: swapper,
      quote: split,
      tokenIn,
      tokenOut,
      totalAmountIn: splitAmountIn(split),
      recipient: swapper,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 1800),
    })
    return failing.length > 0 && failing.length < split.routes.length ? failing.map(route => route.key) : []
  } catch {
    return []
  }
}

export function useQuote({ tokenIn, tokenOut, amountIn, slippage, swapper, blockedRouteKeys = [], holdRef }) {
  const [quote, setQuote] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const publicClient = usePublicClient()
  const cancelRef = useRef(false)
  const runRef = useRef(null)
  const runSeqRef = useRef(0)
  const blockedRouteSignature = blockedRouteKeys.join('|')
  const pairRef = useRef(null)
  // The trade being quoted and its route searches. Routes don't depend on the wallet, but connecting
  // one starts a new run: it takes over the search under way instead of doing it all again beside it,
  // which on a slow network made that first quote take 19s. A search for a trade no longer asked
  // about stops.
  const tradeRef = useRef(null)

  useEffect(() => () => { tradeRef.current = null }, [])

  useEffect(() => {
    // A new amount keeps the previous quote on screen until the new one lands; a new pair (a flip,
    // another token) must not: its numbers would sit under the other pair's symbols.
    const pair = tokenIn && tokenOut ? pairKey(tokenIn, tokenOut) : null
    if (pair !== pairRef.current) {
      pairRef.current = pair
      setQuote(null)
    }

    // "0", "0.", "0.00" while typing are all zero: quoting them fired a full scan plus LI.FI and
    // Uniswap requests for nothing and surfaced "No liquidity pool found".
    // So is an amount smaller than the token's last decimal.
    if (!tokenIn || !tokenOut || !amountIn || !(Number.parseFloat(amountIn) > 0) || parseUnits(amountIn, tokenIn.decimals) === 0n) {
      // Nothing to quote, so nothing for refresh() to re-run: the previous run still held the old
      // pair and amount, and refreshing after a swap cleared the form put that quote back on screen.
      runRef.current = null
      tradeRef.current = null
      setQuote(null)
      setError(null)
      // A run cut short by this change leaves the flag up, as it no longer reports its end.
      setLoading(false)
      return
    }
    const tradeKey = `${pair}|${amountIn}`
    if (tradeRef.current?.key !== tradeKey) tradeRef.current = { key: tradeKey, searches: new Map() }

    // An error answers the input that produced it; through the typing debounce the new input is
    // "on its way", not failed.
    setError(null)

    const run = async () => {
      const runSeq = ++runSeqRef.current
      const isCurrentRun = () => !cancelRef.current && runSeq === runSeqRef.current
      cancelRef.current = false
      setLoading(true)
      setError(null)
      let hadDisplay = false
      // What the aUSD contract pays for a trade of USDC and aUSD; null for any other pair.
      let atPar = null

      try {
        const amountRaw = parseUnits(amountIn, tokenIn.decimals).toString()

        if (isEthWethPair(tokenIn, tokenOut)) {
          setQuote(buildConversionQuote({ tokenOut, amountRaw, amountIn, routes: [] }))
          return
        }
        if (isAusdStep(tokenIn.address, tokenOut.address)) {
          if (!(await loadAusdSwappable())) throw new Error('aUSD and USDC cannot be swapped right now')
          if (!isCurrentRun()) return
          atPar = { ...buildConversionQuote({ tokenOut, amountRaw, amountIn, routes: [ausdRoute(tokenOut.address, amountRaw)] }), runId: runSeq }
          // On screen at once, unless this amount already has a quote: a refresh replaces that when it is done.
          setQuote(current => (current?.amountIn === amountIn ? current : { ...atPar, final: false }))
        }

        // Paint a locally-computed number immediately so a keystroke never waits on
        // the network. Pool STATE is cached, so once a pair has been quoted this
        // resolves with zero RPC. It only ever fills the gap before the first real
        // split lands — `hadDisplay` keeps it from overwriting an authoritative one.
        if (!atPar) localEstimate({ tokenIn, tokenOut, amountIn: BigInt(amountRaw) })
          .then(local => {
            // `calibrated` gates the display: an unlearned direction is ~17% off,
            // and a number that visibly jumps on every scan is worse than a spinner.
            if (!local?.calibrated || !isCurrentRun() || hadDisplay) return
            setQuote({ ...buildLocalQuote({ local, tokenIn, tokenOut, amountIn, slippage }), runId: runSeq })
          })
          .catch(() => {})

        // The API reference attaches WHENEVER it lands — never discarded on a timer. (The old
        // 1.5s race threw away every response slower than that, so the panel stayed empty for
        // the whole run: the "API syncs forever" complaint.) It must also be comparable
        // same-instant with OUR number — Sepolia pools drift in minutes — so when the full scan
        // lands and the reference in hand is older than API_QUOTE_REFRESH_AGE_MS, it is
        // re-fetched once; the winner check (and the execute-via-API path) reads a fresh number.
        let latestApiQuote = null
        let apiInFlight = false
        // Set once the API has answered with no quote (or failed), so the panel can say so.
        let apiUnavailable = false
        let displayedQuote = null
        const requestApiQuote = () => {
          apiInFlight = true
          fetchUniswapApiQuote({ tokenIn, tokenOut, amountRaw, slippage, swapper })
            .then(apiQuote => {
              apiInFlight = false
              if (!isCurrentRun()) return
              if (!apiQuote) {
                apiUnavailable = true
                setQuote(current => (current?.runId === runSeq && !current.apiQuote ? { ...current, apiUnavailable: true } : current))
                return
              }
              latestApiQuote = apiQuote
              setQuote(current => {
                if (!current || current.totalAmountOut !== displayedQuote?.totalAmountOut) return current
                return attachApiQuote(current, apiQuote, tokenOut)
              })
            })
            .catch(() => {
              apiInFlight = false
              if (!isCurrentRun()) return
              apiUnavailable = true
              setQuote(current => (current?.runId === runSeq && !current.apiQuote ? { ...current, apiUnavailable: true } : current))
            })
        }
        // Another venue could pay less than the aUSD contract's one for one by the time it is sent.
        if (!atPar) requestApiQuote()

        // LI.FI runs alongside, attaches whenever it lands, and is compared against the Aether
        // number this run has on screen at that moment (and again when each new split lands). It
        // never joins the previous amount's quote, which stays up until this run's first split:
        // an answer for the new amount next to the old one's output is a rate that doesn't exist.
        let latestLifiQuote = null
        let lifiInFlight = false
        const requestLifiQuote = () => {
          lifiInFlight = true
          fetchLifiQuote({ tokenIn, tokenOut, amountRaw, slippage, fromAddress: swapper })
            .then(lifiQuote => {
              lifiInFlight = false
              if (!isCurrentRun()) return
              latestLifiQuote = lifiQuote
              setQuote(current => (current?.runId === runSeq ? attachLifiQuote(current, lifiQuote, tokenOut) : current))
            })
            .catch(() => { lifiInFlight = false })
        }
        if (!atPar) requestLifiQuote()

        // `final` marks the full scan's result. The fast first paint is routinely well below the
        // final split, so the swap card only lets another venue win against a final number.
        const showSplit = (split, { final = false, incomplete = false } = {}) => {
          displayedQuote = {
            ...buildRouteQuote({
              split, apiQuote: latestApiQuote, lifiQuote: latestLifiQuote, tokenIn, tokenOut, amountIn, slippage, atPar,
            }),
            ...(apiUnavailable && !latestApiQuote ? { apiUnavailable: true } : {}),
            final,
            ...(incomplete ? { incomplete } : {}),
            runId: runSeq,
          }
          if (isCurrentRun()) {
            hadDisplay = true
            setQuote(displayedQuote)
          }
        }

        const blockedKeys = () => withDeadRouteKeys(tokenIn, tokenOut, blockedRouteKeys)
        const trade = tradeRef.current
        const searchRoutes = () => {
          const blocks = { blockedRouteKeys: blockedKeys(), blockedPools: deadPoolIds(tokenIn, tokenOut) }
          const key = JSON.stringify(blocks)
          const held = trade.searches.get(key)
          if (held && (held.endedAt === null || Date.now() - held.endedAt < SEARCH_SHARE_MS)) return held.routes
          const search = { endedAt: null }
          search.routes = findLocalRoutes(tokenIn, tokenOut, amountRaw, { ...blocks, wanted: () => tradeRef.current === trade })
          trade.searches.set(key, search)
          // One that found nothing, or not every pool, is not worth sharing: asking again may.
          search.routes.then(split => {
            if (split?.routes?.length) search.endedAt = Date.now()
            else trade.searches.delete(key)
          }, () => trade.searches.delete(key))
          return search.routes
        }

        // One cached read, started alongside the scan so it never adds to the wait.
        const feeLoaded = loadAetherFee(publicClient, swapper)

        // The local router answers from pool state read in bulk: one pass, exact numbers. The
        // quoter-based engine below runs only when it has nothing (a first visit before the pool
        // feed exists, or no priceable path).
        const searchOnce = () => searchRoutes().catch(error => {
          console.warn('Local router failed:', error)
          return null
        })
        // Pools that didn't answer (the RPC is refusing or down) leave no price worth showing, and the
        // quoter engine would miss them too: the router is asked until it has them all.
        // Not for USDC and aUSD: the contract's price is there, and pools that don't answer can't beat it.
        const askRouter = async () => {
          let answer = await searchOnce()
          if (atPar) return answer
          for (let attempt = 0; answer?.incomplete && isCurrentRun(); attempt++) {
            if (attempt === UNREAD_TELL_AFTER) {
              showSplit({ routes: [], totalAmountOut: 0n }, { final: true, incomplete: true })
              // Not an answer: an error that ends this run still replaces it.
              hadDisplay = false
              setLoading(false)
            }
            await new Promise(resolve => setTimeout(resolve, UNREAD_RETRY_MS[Math.min(attempt, UNREAD_RETRY_MS.length - 1)]))
            // Another venue's swap may be under way by now: what it was clicked on stays on screen
            // until it is over.
            if (!isCurrentRun() || holdRef?.current) continue
            const next = await searchOnce()
            if (!holdRef?.current) answer = next
          }
          return answer
        }
        const settleAtPar = () => setQuote(atPar)
        let local = await (atPar ? nullAfter(askRouter(), PAR_SEARCH_MS) : askRouter())
        if (!isCurrentRun()) return
        let usedLocal = Boolean(local?.routes?.length)
        if (atPar && !usedLocal) return settleAtPar()
        if (!usedLocal && tradesTaxedToken(tokenIn, tokenOut)) throw taxedTradeError(tokenIn, tokenOut)

        let fastScanImpact = 0
        let fastScanOut = 0
        if (!usedLocal) try {
          const fastSplit = await findSplitRoutes(tokenIn, tokenOut, amountRaw, { fast: true, blockedRouteKeys: blockedKeys() })
          await feeLoaded
          if (!isCurrentRun()) return
          fastScanImpact = fastSplit?.priceImpact ?? 0
          fastScanOut = fastSplit?.totalAmountOut ? Number(fastSplit.totalAmountOut) / 10 ** tokenOut.decimals : 0
          showSplit(netSplit(fastSplit))
          setLoading(false)
        } catch {
          // Fall through to the full router if the fast path has no usable pool.
        }

        // Always refine with the full optimizer scan — the cheap direct-pool greedy gains +0.3-0.6%
        // even on low-impact trades. But the HEAVY part — the cross-token MUSD/tBTC/SOL bridge
        // discovery and its marginal re-quoting — only pays off on large, pool-SATURATING trades; on
        // a small swap it just burned 400+ RPC calls for nothing (the "UI got heavy/laggy" report).
        // So enable mixed bridges only when the trade is big enough to impact the direct pools: high
        // fast-scan price impact, or a large stablecoin input. Bridged-token routing through ETH
        // (V4 multi-hop) is separate and still runs — this only gates the MUSD/tBTC/SOL mixed bridges.
        const amountInNum = Number.parseFloat(amountIn)
        const stableIn = tokenIn.symbol === 'USDC' || tokenIn.symbol === 'MUSD'
        const stableOut = tokenOut.symbol === 'USDC' || tokenOut.symbol === 'MUSD'
        // Approx trade value in USD from whichever side is a stablecoin (input if selling one, else
        // the output if buying one). Robust where price impact is unreliable — V4 routes report 0
        // impact, which is why ETH→USDC (single V4 pool) slipped through and lost -52% to the
        // ETH→MUSD→USDC detour. Now a $150k ETH→USDC counts as "large" and gets the heavy routing.
        const tradeValueUsd = stableIn ? amountInNum : stableOut ? fastScanOut : 0
        const enableMixed = fastScanImpact > 0.02 || tradeValueUsd >= 50000
        const requote = () => (usedLocal
          ? askRouter()
          : findSplitRoutes(tokenIn, tokenOut, amountRaw, { blockedRouteKeys: blockedKeys(), enableMixed }))
        if (!usedLocal) {
          // The quoter engine finds far less than the router does: ask it again before that engine's
          // answer goes final.
          local = await askRouter()
          if (!isCurrentRun()) return
          usedLocal = Boolean(local?.routes?.length)
        }
        let fullSplit = usedLocal ? local : await requote()
        if (!isCurrentRun()) return
        // Honest total for multi-route sets: one real execute() simulation replaces the engine's
        // summed estimate with what the contract actually pays for this exact set right now.
        let executed = await simulateExecutedTotal({ publicClient, swapper, split: fullSplit, tokenIn, tokenOut })
        if (!isCurrentRun()) return
        // The set can't execute: find the dead route(s) now and re-quote without them, so the
        // number that goes final is one Swap can send — instead of the click finding out and
        // asking for a second click. The rebuilt set can hold another dead route, so this repeats
        // a few times rather than letting an unchecked set go final.
        for (let round = 0; executed.routeRevert && round < DEAD_ROUTE_SCREEN_ROUNDS; round++) {
          const dead = await screenDeadRoutes({ publicClient, swapper, split: fullSplit, tokenIn, tokenOut })
          if (!isCurrentRun()) return
          if (!dead.length) break
          rememberRouteFailures(tokenIn, tokenOut, fullSplit.routes, dead)
          fullSplit = (await requote()) ?? fullSplit
          if (!isCurrentRun()) return
          executed = await simulateExecutedTotal({ publicClient, swapper, split: fullSplit, tokenIn, tokenOut })
          if (!isCurrentRun()) return
        }
        await feeLoaded
        if (!isCurrentRun()) return
        const executedTotal = executed.total
        // execute() returns what the recipient gets, so a simulated total is already net of the fee.
        const engineAmountOut = fullSplit.totalAmountOut
        let finalSplit = executedTotal
          ? { ...fullSplit, engineAmountOut, totalAmountOut: executedTotal, executedTotalSimulated: true, ...aetherFeeNow() }
          : netSplit({ ...fullSplit, engineAmountOut })
        if (atPar && BigInt(finalSplit.totalAmountOut) * 10_000n <= BigInt(amountRaw) * (10_000n + PAR_MIN_GAIN_BPS)) return settleAtPar()
        // The output is settled; only a high price impact is still being checked, which takes 1-2s.
        // The output goes on screen meanwhile, with no impact figure and Swap still waiting.
        if (fullSplit.impactCheck) {
          showSplit({ ...finalSplit, priceImpact: 0, referenceAmountOut: 0, impactPending: true })
          finalSplit = { ...finalSplit, ...(await fullSplit.impactCheck) }
          if (!isCurrentRun()) return
        }
        showSplit(finalSplit, { final: true })
        if (atPar) return
        // Teach the local estimator what this direction actually pays, so the next
        // keystroke can be answered instantly instead of waiting for another scan.
        calibrateLocal({
          tokenIn, tokenOut,
          amountIn: BigInt(amountRaw),
          engineOut: BigInt(finalSplit.totalAmountOut ?? 0n),
        })
        // Same-instant winner check: our final number just landed — refresh the API reference
        // if the one in hand predates it by more than the freshness window (an in-flight fetch
        // will attach on its own).
        if (!apiInFlight && Date.now() - (latestApiQuote?.at ?? 0) > API_QUOTE_REFRESH_AGE_MS) {
          requestApiQuote()
        }
        if (!lifiInFlight && Date.now() - (latestLifiQuote?.at ?? 0) > LIFI_REFRESH_AGE_MS) {
          requestLifiQuote()
        }

      } catch (e) {
        console.error('Quote error:', e)
        if (atPar && isCurrentRun()) return setQuote(atPar)
        if (runSeq === runSeqRef.current && !cancelRef.current && !hadDisplay) {
          let message = e.message?.includes('revert') ? 'No liquidity pool for this pair' : e.message
          // Discovery counts a pool it cannot read as no pool, so "no pool" can also mean the RPC is
          // unreachable: one fresh read tells the two apart before blaming the pair.
          if (/no liquidity pool|http request failed|failed to fetch|fetch failed|took too long/i.test(message ?? '')) {
            const reachable = publicClient
              ? await publicClient.getBlockNumber({ cacheTime: 0 }).then(() => true, () => false)
              : true
            if (!reachable) message = "Can't reach the Sepolia network. Check your connection, then try again."
          }
          if (runSeq === runSeqRef.current && !cancelRef.current) {
            setError(message)
            // The quote still up answers the previous amount; next to this error it read as this one's.
            setQuote(null)
          }
        }
        // The full scan failed after the fast one painted: what's on screen is all there will be
        // for this run, so treat it as final rather than leaving the venue choice locked.
        if (hadDisplay && isCurrentRun()) setQuote(current => (current ? { ...current, final: true } : current))
      } finally {
        if (runSeq === runSeqRef.current && !cancelRef.current) setLoading(false)
      }
    }

    runRef.current = run
    const timer = setTimeout(run, 300)
    return () => {
      cancelRef.current = true
      clearTimeout(timer)
    }
  }, [tokenIn, tokenOut, amountIn, slippage, swapper, blockedRouteKeys, blockedRouteSignature, publicClient, holdRef])

  const refresh = useCallback((options = {}) => {
    // keepCache: the caller just ran a fresh scan itself (cache is warm and current, quotes
    // expire via TTL anyway) and only needs the displayed quote re-synced — invalidating here
    // would re-fire the whole RPC burst for nothing.
    if (options.keepCache !== true) { invalidateQuoteCache(); invalidateLocalState(); invalidatePoolStates(); recheckAusdSwappable() }
    // After the caches: a swap empties the form, and the next amount typed must not be priced on
    // the pools as they were before it.
    if (!runRef.current) return
    // A refresh is after prices read now, not the ones an earlier search holds.
    if (tradeRef.current) tradeRef.current = { key: tradeRef.current.key, searches: new Map() }
    cancelRef.current = false
    runRef.current()
  }, [])

  return { quote, loading, error, refresh }
}
