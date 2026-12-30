// Aether's router: the best split of a trade across paths of up to three pools, priced locally
// from pool state read in bulk (poolState.js + swapMath.js) instead of one quoter call per guess.
//
// Every pool the pool feed knows (plus older V2/V3 pools between well-known tokens) is an edge
// between two tokens; native ETH and WETH are one node, converted for free on the way, and so are
// aUSD and USDC where the diamond can mint and redeem aUSD. A trade of those two for each other
// keeps them apart, with the aUSD contract as one of its paths. Paths are
// grown from the input token one hop at a time, keeping only the best few ways to reach each
// token, so even ETH's thousands of pools cost a few thousand local swaps. The best paths then
// get fresh state and their ticks read, so every number that reaches the screen is exact. Finally
// the trade is handed out in small chunks, each to the path that pays most for it right then, and
// each chunk is applied to the pools it crosses — two paths through one pool see each other.
//
// The execute() simulation in useQuote still measures what the contract pays for the chosen set.
import { AUSD, USDC, isAusd, isAusdInDoubt, isAusdStep, isAusdSwappable, loadAusdSwappable } from './aetherUsd'
import { bridgeTokens } from './autoHubs'
import { coreTokens, lookupPairs, pairKey, pairsAmong } from './corePairs'
import { readCalls } from './multicall3'
import { v4PoolIdOf } from './localQuote'
import { loadPoolFeed } from './poolFeed'
import { knownNeighbors } from './poolIndex'
import { isDeadPool, loadPools, loadStates, loadTicks } from './poolState'
import { primeScreenStates, serverCorePairs } from './poolSnapshot'
import { afterTransfers, contractSellsTaxed, isTaxed, probeTransferTax, transferTax } from './transferTax'
import { ETH_ADDRESS, WETH } from './quoteConfig'
import { findSplitRoutes, routeExecutionKey } from './quoteEngine'
import { MAX_SQRT_RATIO, MIN_SQRT_RATIO, directionFee, spotRate, swapPool } from './swapMath'

const NATIVE = ETH_ADDRESS
const WETH_KEY = WETH.toLowerCase()
const AUSD_KEY = AUSD.address.toLowerCase()
const USDC_KEY = USDC.address.toLowerCase()
const currencyOf = token => (token.address === 'ETH' ? NATIVE : token.address.toLowerCase())
const nodeOf = currency => (currency === NATIVE ? WETH_KEY : currency === AUSD_KEY && isAusdSwappable() ? USDC_KEY : currency)
const tokenNode = token => nodeOf(currencyOf(token))

// Search width. A path is at most four pools; each intermediate token keeps its best few ways in.
const BEAM_PER_TOKEN = 4
const TOP_PATHS = 64
// Each round reads the pools of this many paths, though only the best TOP_PATHS go on to the split.
// Pools with a price nobody can trade at fill the top of the list until they are read: at 64 paths
// a round, six rounds ended before the real ones came up, and 1 LINK → UNI paid 14% less.
const READ_PATHS = 500
// Rounds of reading pools for the first search and for each later one; each is a trip to the RPC,
// and they run one after another. On a slow network six took 11s of a 19s quote, so past
// SEARCH_BUDGET_MS the first search ends after ENOUGH_ROUNDS.
const REFINE_ROUNDS = 6
const ENOUGH_ROUNDS = 3
const SEARCH_BUDGET_MS = 2_000
const MARGIN_ROUNDS = 3
// The search ranks by what a pool seems to pay, and thin pools with a wild price seem to pay most: 50
// USDC → UNI read those for six rounds and never the deepest USDC/WETH pool, 3.5% behind two plain
// swaps. So this many of the deepest pools between the trade's tokens and each core token are always
// priced with the first round.
const DEEP_POOLS_PER_PAIR = 6
// A pool a trade walks far into gets its tick words widened up to this many times the usual.
const MAX_TICK_SPAN = 16
// The rounds end with pools still cut off at the last tick word read, and those can't fill an exact
// amount: 0.05 ETH → USDC left out one that made the split 2.2% better, 0.02 WETH → AETHER 4.5%.
// They are read further in one more trip, unless trips are taking longer than this.
const WIDEN_TRIP_MS = 1_000
// Pauses before pools whose read failed are read again. One call carries the state of every V4 pool
// a round prices, so a single failed one used to empty the whole search: the quoter engine answered
// instead, with 0.00014 UNI for 100 USDC where the router finds 0.0048. Pools that still don't answer
// leave the search incomplete: priced from the rest, 0.1 ETH → USDC came out at 153 instead of 5,059.
const READ_RETRY_MS = [300, 1_000]
// Split granularity and what one transaction may carry.
const SPLIT_CHUNKS = 80
// The last of them are given out in smaller pieces: a pool worth less than a whole slice was left out.
// Measured on six pairs, the same pools pay up to 0.17% more this way, in the same time.
const FINE_CHUNKS = 8
const FINE_PIECES = 6
const MAX_ROUTES = 24
const MAX_POOL_SWAPS = 64
const GAS_BUDGET = 9_000_000
// How much more per pool a slice must earn on a path not used yet, tried in turn while the split
// comes out limited by the lines above.
const OPENING_BPS = [0n, 5n, 15n, 40n, 100n, 250n]
// After a split, paths are searched again on the pools as the split leaves them: what is best for
// the next slice is often a pool the first search ranked low. Up to this many passes, while they
// still gain and the quote hasn't taken too long: 50 USDC → LINK went 0.50, 1.00, 1.09, 2.51 and
// was cut off there, 4% short of the 2.62 one more pass finds.
const MARGIN_PASSES = 8
const MARGIN_BUDGET_MS = 2_500
const MARGIN_MIN_GAIN_BPS = 5n
// A route that fails in execute() order hands its share on up to this many times; past that the
// split is made again without its path, up to SPLIT_RETRIES times.
const REPLAY_REPAIRS = 6
const SPLIT_RETRIES = 3
// Candidates are found on state up to this old; anything priced is re-read first. Not much older:
// with states an hour old the search missed a thin pool that had just gone off its price, and four
// of seven quotes paid 8-59% less.
const SCREEN_MAX_AGE_MS = 5 * 60_000
const FEED_TIMEOUT_MS = 8_000
// A pool list this recent is searched as it is while the blocks since are read: waiting for those
// took 0.9-1.3s of nearly every quote, and they rarely hold a new pool.
const FEED_MAX_AGE_MS = 2 * 60_000
// How long a quote waits for those blocks when the list in hand is older, as the stored one is on
// every page load. On a slow network they took 5s.
const FEED_STALE_WAIT_MS = 1_500
// How long the first search waits for tokens to be checked for a transfer tax.
const TAX_PROBE_TIMEOUT_MS = 2_000
// Above this price impact the output is also priced by selling it back (see the end of
// findLocalRoutes), within this time. The resale is a quick search, without the margin passes, and
// it ends at the first path that returns enough to clear the impact: any resale that executes
// bounds the output's value. Searched to the end it took 1.5-5s of most quotes, and one cut off at
// the limit left a trade that pays 30 times the other venues marked as losing 94.73%.
const RESALE_CHECK_IMPACT = 0.03
const RESALE_CHECK_MS = 5_000

// For how many pairs the last split is remembered (see lastSplits).
const REMEMBERED_PAIRS = 30

// How long a trade of other tokens waits to learn whether aUSD still converts 1:1.
const AUSD_RECHECK_MS = 1_500

const V3_SPACING = { 100: 1, 500: 10, 3000: 60, 10000: 200 }

const debug = (...args) => { if (globalThis.__AETHER_DEBUG) console.log('[router]', ...args) }

function withDeadline(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise(resolve => setTimeout(() => resolve(fallback), ms)),
  ])
}

// ------------------------------------------------------------------ pool universe

function describe(kind, fields) {
  const token0 = fields.token0.toLowerCase()
  const token1 = fields.token1.toLowerCase()
  return { ...fields, kind, token0, token1, node0: nodeOf(token0), node1: nodeOf(token1) }
}

/** The pool with aUSD as a node of its own, whether or not it converts. */
function ausdApart(desc) {
  if (desc.token0 !== AUSD_KEY && desc.token1 !== AUSD_KEY) return desc
  return { ...desc, node0: desc.token0 === AUSD_KEY ? AUSD_KEY : desc.node0, node1: desc.token1 === AUSD_KEY ? AUSD_KEY : desc.node1 }
}

// Every pool in one feed snapshot, worked out once per snapshot (it is replaced when pools are added)
// and again when aUSD starts or stops being the same node as USDC.
const feedUniverses = new WeakMap()
function feedUniverse(feed) {
  const swappable = isAusdSwappable()
  const known = feedUniverses.get(feed)
  if (known?.swappable === swappable) return known.pools
  const pools = new Map()
  const seen = new Set()
  for (const list of feed.v4ByCurrency.values()) {
    for (const pool of list) {
      if (seen.has(pool)) continue
      seen.add(pool)
      if (Number(pool.fee) >= 1_000_000) continue
      const id = v4PoolIdOf(pool)
      pools.set(`v4:${id}`, describe('v4', {
        key: `v4:${id}`, id, token0: pool.currency0, token1: pool.currency1,
        fee: Number(pool.fee), tickSpacing: Number(pool.tickSpacing), hooks: ETH_ADDRESS,
      }))
    }
  }
  for (const [pair, rows] of feed.v3ByPair) {
    const [token0, token1] = pair.split('-')
    for (const row of rows) {
      const tickSpacing = V3_SPACING[row.fee]
      if (!tickSpacing) continue
      const key = `v3:${row.pool.toLowerCase()}`
      pools.set(key, describe('v3', { key, address: row.pool, token0, token1, fee: Number(row.fee), tickSpacing }))
    }
  }
  for (const [pair, row] of feed.v2ByPair) {
    const [token0, token1] = pair.split('-')
    const key = `v2:${row.pair.toLowerCase()}`
    pools.set(key, describe('v2', { key, address: row.pair, token0, token1, fee: 3000 }))
  }
  feedUniverses.set(feed, { swappable, pools })
  return pools
}

// V2/V3 pools between well-known tokens and the trade's own tokens, whether or not the feed has them.
// Addresses never change, so lookups are kept for good (a missing pool is asked again after a day).
const CORE_STORE_KEY = 'aether_core_pools_v1'
const CORE_MISS_TTL_MS = 24 * 60 * 60_000
let coreStore = null

function loadCoreStore() {
  if (coreStore) return coreStore
  try {
    coreStore = JSON.parse(globalThis.localStorage?.getItem(CORE_STORE_KEY) ?? 'null') ?? {}
  } catch {
    coreStore = {}
  }
  return coreStore
}

function persistCoreStore() {
  try {
    globalThis.localStorage?.setItem(CORE_STORE_KEY, JSON.stringify(coreStore))
  } catch { /* quota: kept in memory */ }
}

// A visitor types an amount a few seconds after the page opens at the earliest: the pool list and
// the server's screening states load in that time, not after the first keystroke.
if (typeof window !== 'undefined') {
  const warm = () => {
    primeScreenStates()
    if (!Object.keys(loadCoreStore()).length) serverCorePairs()
    loadAusdSwappable().catch(() => {})
    try { loadPoolFeed({ timeoutMs: 0 }).catch(() => {}) } catch { /* storage unavailable — the first quote retries */ }
  }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(warm, { timeout: 2_000 })
  else setTimeout(warm, 1_000)
}

// Answers in the shape corePairs.lookupPairs expects: return data per call, null where it failed.
const readCallData = calls => readCalls(calls).then(answers => answers.map(answer => (answer?.success ? answer.data : null)))

async function corePools(endpoints, missed) {
  const store = loadCoreStore()
  const tokens = [...new Set([
    ...coreTokens(),
    ...bridgeTokens().map(a => a.toLowerCase()),
    ...endpoints,
  ])]

  const coreStartedAt = Date.now()
  // The trade's own tokens also pair with whatever they were ever pooled with (poolIndex keeps
  // that history across sessions).
  const pairs = pairsAmong(tokens)
  for (const endpoint of endpoints) {
    if (endpoint === WETH_KEY) continue
    const ranked = Object.entries(knownNeighbors(endpoint) ?? {})
      .sort((a, b) => (b[1][0] + b[1][1]) - (a[1][0] + a[1][1]))
      .slice(0, 40)
    for (const [neighbor] of ranked) if (neighbor !== endpoint) pairs.add(pairKey(endpoint, neighbor))
  }

  const now = Date.now()
  const missing = [...pairs].filter(pair => {
    const entry = store[pair]
    if (!entry) return true
    const empty = !entry.v2 && !entry.v3?.length
    return empty && now - entry.at > CORE_MISS_TTL_MS
  })
  let served = 0
  if (missing.length) {
    // The server answers the pairs among the listed tokens from its own cache; the rest (the trade's
    // neighbours, hubs found since) are asked of the factories here.
    const known = await serverCorePairs()
    const unread = []
    for (const pair of missing) {
      if (known[pair]) {
        store[pair] = { at: now, ...known[pair] }
        served++
      } else {
        unread.push(pair)
      }
    }
    if (unread.length) {
      const found = await lookupPairs(unread, readCallData)
      for (const [pair, entry] of Object.entries(found)) store[pair] = { at: now, ...entry }
      missed.push(...unread.filter(pair => !found[pair]))
    }
    persistCoreStore()
  }
  debug(`core pools: ${missing.length}/${pairs.size} pairs missing, ${served} from the server, done in ${Date.now() - coreStartedAt}ms`)

  const pools = []
  for (const pair of pairs) {
    const entry = store[pair]
    if (!entry) continue
    const [token0, token1] = pair.split('-')
    for (const [fee, address] of entry.v3 ?? []) {
      if (V3_SPACING[fee]) pools.push(describe('v3', { key: `v3:${address}`, address, token0, token1, fee, tickSpacing: V3_SPACING[fee] }))
    }
    if (entry.v2) pools.push(describe('v2', { key: `v2:${entry.v2}`, address: entry.v2, token0, token1, fee: 3000 }))
  }
  return pools
}

// ------------------------------------------------------------------ graph

// An edge carries the pool's description, its latest state and (once read) its ticks; `full` is
// what swapMath prices against.
function makeEdge(desc, state) {
  return { desc, state, ticks: null, full: { ...desc, ...state } }
}

function setState(edge, state) {
  edge.state = state
  edge.full = { ...edge.desc, ...state, ticks: edge.ticks ?? undefined }
}

function setTicks(edge, ticks) {
  edge.ticks = ticks
  edge.full = { ...edge.desc, ...edge.state, ticks }
}

const otherNode = (desc, node) => (desc.node0 === node ? desc.node1 : desc.node0)

function buildGraph(pools, states) {
  const adjacency = new Map()
  const edges = new Map()
  for (const desc of pools) {
    const state = states.get(desc.key)
    if (!state || desc.node0 === desc.node1) continue
    const edge = makeEdge(desc, state)
    edges.set(desc.key, edge)
    for (const node of [desc.node0, desc.node1]) {
      const list = adjacency.get(node)
      if (list) list.push(edge)
      else adjacency.set(node, [edge])
    }
  }
  return { adjacency, edges }
}

// ------------------------------------------------------------------ paths

const pathKey = path => path.hops.map(hop => `${hop.edge.desc.key}${hop.zeroForOne ? '+' : '-'}`).join('>')

// Every round of a search prices thousands of the same swaps again, on pools that haven't changed
// since. A changed pool is a new state object, so an answer lives as long as the state it is from.
const swapped = new WeakMap()   // pool state -> Map(signed amount -> result)
function swapOnce(state, amount, zeroForOne) {
  let known = swapped.get(state)
  if (!known) swapped.set(state, (known = new Map()))
  const key = zeroForOne ? amount : -amount
  let result = known.get(key)
  if (!result) {
    result = swapPool(state, amount, zeroForOne)
    result.zeroForOne = zeroForOne
    known.set(key, result)
  }
  return result
}

// One pool of a path. A swap that walks past the tick words read so far gives too little; while
// searching (`partial`) it still counts, as a lower bound, and the pool is flagged so the next
// round reads further. Exact simulation refuses it.
function hopSwap(edge, fromNode, amount, stateOf, partial = false) {
  if (edge.dead) return null
  const zeroForOne = edge.desc.node0 === fromNode
  const result = swapOnce(stateOf ? stateOf(edge) : edge.full, amount, zeroForOne)
  if (result.amountOut <= 0n) return null
  if (result.remaining > 0n) {
    const sqrtP = result.state.sqrtPriceX96
    const drained = zeroForOne ? sqrtP <= MIN_SQRT_RATIO + 1n : sqrtP >= MAX_SQRT_RATIO - 1n
    if (!partial || drained || !edge.ticks || (edge.span ?? 1) >= MAX_TICK_SPAN) return null
    edge.short = true
  }
  return result
}

// The best few paths to a token, best first. `make` builds the path only once it has a place: most
// don't, and a search looks at tens of thousands.
function keepBest(map, node, out, make) {
  let list = map.get(node)
  if (!list) map.set(node, (list = []))
  let at = list.length
  while (at > 0 && list[at - 1].out < out) at--
  if (at >= BEAM_PER_TOKEN) return
  list.splice(at, 0, make())
  if (list.length > BEAM_PER_TOKEN) list.length = BEAM_PER_TOKEN
}

/**
 * Best paths (up to four pools, no token twice) from inNode to outNode for `amountIn`, best first.
 * `stateOf` prices pools as a split has left them; without it, as they stand. `filling` keeps to
 * pools already priced and to paths that take the whole amount. Pools in `skip` are passed over.
 */
function enumeratePaths(graph, inNode, outNode, amountIn, limit, { stateOf = null, filling = false, skip = null } = {}) {
  const { adjacency } = graph
  // Edges that finish the trade, by the token they start from.
  const finishing = new Map()
  for (const edge of adjacency.get(outNode) ?? []) {
    const from = otherNode(edge.desc, outNode)
    const list = finishing.get(from)
    if (list) list.push(edge)
    else finishing.set(from, [edge])
  }
  // Tokens one pool before a finishing token: the third token of a four-pool path.
  const near = new Set()
  for (const from of finishing.keys()) {
    for (const edge of adjacency.get(from) ?? []) near.add(otherNode(edge.desc, from))
  }

  const results = []
  const extend = (prefix, edge, to, step) => ({
    hops: [...prefix.hops, { edge, zeroForOne: step.zeroForOne }],
    nodes: [...prefix.nodes, to],
    out: step.amountOut,
    exact: prefix.exact && step.exact,
  })
  // One more pool from every path in `layer`; `keep` says where a path that doesn't finish may go.
  const grow = (layer, edgesFrom, keep) => {
    const next = new Map()
    for (const [mid, prefixes] of layer) {
      for (const edge of edgesFrom(mid)) {
        const to = otherNode(edge.desc, mid)
        if (to !== outNode && (!keep(to) || isTaxed(to))) continue
        if ((filling && !edge.priced) || skip?.has(edge)) continue
        for (const prefix of prefixes) {
          if (prefix.nodes.includes(to)) continue
          const step = hopSwap(edge, mid, prefix.out, stateOf, !filling)
          if (!step || (filling && !step.exact)) continue
          if (to === outNode) results.push({ prefix, edge, step, out: step.amountOut })
          else keepBest(next, to, step.amountOut, () => extend(prefix, edge, to, step))
        }
      }
    }
    return next
  }

  const root = { hops: [], nodes: [inNode], out: amountIn, exact: true }
  const all = node => adjacency.get(node) ?? []
  const layer1 = grow(new Map([[inNode, [root]]]), all, to => adjacency.has(to))
  const layer2 = grow(layer1, all, to => finishing.has(to) || near.has(to))
  // Third pool: straight into a finishing token, or one that has its own finishing pool.
  const layer3 = grow(layer2, all, to => finishing.has(to))
  grow(layer3, mid => finishing.get(mid) ?? [], () => false)

  results.sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))
  return results.slice(0, limit).map(({ prefix, edge, step }) => extend(prefix, edge, outNode, step))
}

// Liquidity is the root of the reserves' product, so pools of every kind compare within a pair.
function depthOf({ desc, state }) {
  return desc.kind === 'v2' ? Math.sqrt(Number(state.reserve0) * Number(state.reserve1)) : Number(state.liquidity)
}

/** The deepest pools joining either token of the trade to the other or to a core token. */
function deepPools(graph, inNode, outNode) {
  const hubs = new Set(coreTokens())
  const byPair = new Map()
  for (const node of [inNode, outNode]) {
    for (const edge of graph.adjacency.get(node) ?? []) {
      const other = otherNode(edge.desc, node)
      if (other !== inNode && other !== outNode && !hubs.has(other)) continue
      const depth = depthOf(edge)
      const pair = pairKey(node, other)
      const list = byPair.get(pair)
      if (list) list.set(edge, depth)
      else byPair.set(pair, new Map([[edge, depth]]))
    }
  }
  return [...byPair.values()].flatMap(list =>
    [...list].sort((a, b) => b[1] - a[1]).slice(0, DEEP_POOLS_PER_PAIR).map(([edge]) => edge))
}

/** Runs `amountIn` through a path against `stateOf` (pool states as the split has left them). */
function simulatePath(path, amountIn, stateOf) {
  let amount = amountIn
  let steps = 0
  const next = []
  let node = path.nodes[0]
  for (const [i, hop] of path.hops.entries()) {
    const step = hopSwap(hop.edge, node, amount, stateOf)
    if (!step || !step.exact || step.remaining > 0n) return null
    next.push([hop.edge, step.state])
    amount = step.amountOut
    steps += step.steps
    node = path.nodes[i + 1]
  }
  return { amountOut: amount, next, steps }
}

// Rough gas of one route as the contract runs it (measured on seven full swaps of 3 to 20 routes):
// pool swaps grow with the tick ranges they walk, and each run of V4 pools is one PoolManager call.
const POOL_GAS = { v2: 85_000, v3: 95_000, v4: 70_000 }
const AUSD_STEP_GAS = 45_000
function routeGas(path, steps) {
  const kinds = path.hops.map(hop => hop.edge.desc.kind)
  const pools = kinds.reduce((sum, kind) => sum + POOL_GAS[kind], 0)
  const v4Runs = kinds.filter((kind, i) => kind === 'v4' && kinds[i - 1] !== 'v4').length
  return 30_000 + pools + v4Runs * 50_000 + Math.max(0, steps - path.hops.length) * 20_000 + (path.ausdSteps ?? 0) * AUSD_STEP_GAS
}

// Two searches of one pair don't end alike: which pools come up depends on what was read before, and
// more paths to choose from can make a poorer split. At one block 2 USDC → ETH came out up to 3%
// apart, so asking again could show less than the quote just before it. The pair's last split is
// therefore tried again on the pools as they are now, and only a better one takes its place. Each
// pool's reach of tick words comes along: read at the usual width again, some could no longer fill.
const lastSplits = new Map()   // "in>out" -> { amountIn, routes: [{ nodes, hops: [{ key, zeroForOne, span }], amountIn }] }

function rememberSplit(pair, amountIn, routes) {
  lastSplits.delete(pair)
  lastSplits.set(pair, {
    amountIn,
    routes: routes.map(({ path, amountIn: share }) => ({
      nodes: path.nodes,
      hops: path.hops.map(({ edge, zeroForOne }) => ({ key: edge.desc.key, zeroForOne, span: edge.span ?? 1 })),
      amountIn: share,
    })),
  })
  if (lastSplits.size > REMEMBERED_PAIRS) lastSplits.delete(lastSplits.keys().next().value)
}

/** The pair's last split on this search's pools, its shares scaled to `amountIn`; [] when a pool is gone. */
function recallSplit(graph, pair, amountIn) {
  const last = lastSplits.get(pair)
  if (!last) return []
  let left = amountIn
  const entries = last.routes.map(({ nodes, hops, amountIn: share }, i) => {
    const amount = i === last.routes.length - 1 ? left : (share * amountIn) / last.amountIn
    left -= amount
    return { path: { nodes, hops: hops.map(({ key, zeroForOne }) => ({ edge: graph.edges.get(key), zeroForOne })) }, amountIn: amount }
  })
  // Its pools have to be here and still join up: a path across aUSD breaks once that no longer converts.
  const joins = ({ nodes, hops }) => hops.every(({ edge, zeroForOne }, i) =>
    edge && (zeroForOne ? edge.desc.node0 : edge.desc.node1) === nodes[i] && otherNode(edge.desc, nodes[i]) === nodes[i + 1])
  if (!entries.every(entry => entry.amountIn > 0n && joins(entry.path))) return []
  for (const { hops } of last.routes) {
    for (const { key, span } of hops) {
      const edge = graph.edges.get(key)
      edge.span = Math.max(edge.span ?? 1, span)
    }
  }
  return entries
}

// ------------------------------------------------------------------ split

function slicesOf(amountIn) {
  const chunk = amountIn / BigInt(SPLIT_CHUNKS)
  const piece = chunk / BigInt(FINE_PIECES)
  if (!piece) return [amountIn]
  const slices = [...new Array(SPLIT_CHUNKS - FINE_CHUNKS).fill(chunk), ...new Array(FINE_CHUNKS * FINE_PIECES).fill(piece)]
  // What the divisions left over goes with the first slice.
  slices[0] += amountIn - slices.reduce((sum, slice) => sum + slice, 0n)
  return slices
}

/**
 * Gives `amountIn` out in slices, each to the path that pays most for it. A path not used yet has to
 * pay `openingBps` more per pool than the ones already open. `limited` tells whether a path was
 * turned away because the transaction was full.
 */
function allocate(paths, amountIn, openingBps) {
  const moved = new Map()   // edge -> state after the chunks given so far
  const stateOf = edge => moved.get(edge) ?? edge.full
  const allocation = paths.map(() => 0n)
  const slices = slicesOf(amountIn)
  // What a slice pays on each path, kept until one of the path's pools moves.
  const paid = new Array(paths.length)
  const users = new Map()
  paths.forEach((path, k) => path.hops.forEach(({ edge }) => {
    const list = users.get(edge)
    if (list) list.push(k)
    else users.set(edge, [k])
  }))
  let routes = 0
  let swaps = 0
  let limited = false
  for (const [i, size] of slices.entries()) {
    if (size !== slices[i - 1]) paid.fill(undefined)
    let best = null
    paths.forEach((path, k) => {
      const opening = allocation[k] === 0n
      if (opening && (routes >= MAX_ROUTES || swaps + path.hops.length > MAX_POOL_SWAPS)) {
        limited = true
        return
      }
      if (paid[k] === undefined) paid[k] = simulatePath(path, size, stateOf)
      const sim = paid[k]
      if (!sim) return
      const score = opening ? sim.amountOut * (10_000n - openingBps * BigInt(path.hops.length)) : sim.amountOut * 10_000n
      if (!best || score > best.score) best = { k, sim, score }
    })
    if (!best) return null
    for (const [edge, state] of best.sim.next) {
      moved.set(edge, state)
      for (const k of users.get(edge)) paid[k] = undefined
    }
    if (allocation[best.k] === 0n) {
      routes++
      swaps += paths[best.k].hops.length
    }
    allocation[best.k] += size
  }
  return { allocation, limited }
}

const byAmountIn = (a, b) => (b.amountIn > a.amountIn ? 1 : b.amountIn < a.amountIn ? -1 : 0)
const totalOut = routes => routes.reduce((sum, r) => sum + r.amountOut, 0n)

/** Runs a set in order on fresh state, as execute() will: its routes, or the first that can't fill. */
function runInOrder(entries) {
  const moved = new Map()
  const stateOf = edge => moved.get(edge) ?? edge.full
  const routes = []
  for (const [i, { path, amountIn }] of entries.entries()) {
    const sim = simulatePath(path, amountIn, stateOf)
    if (!sim) return { failed: i }
    for (const [edge, state] of sim.next) moved.set(edge, state)
    routes.push({ path, amountIn, amountOut: sim.amountOut, steps: sim.steps })
  }
  routes.after = moved
  return { routes }
}

/**
 * The set without the entry at `index`, its share added to each other entry in turn: the merged set
 * that fills completely and pays most, else the one that fills the most routes before one fails.
 */
function mergeShare(entries, index) {
  const moving = entries[index]
  let best = null
  for (const recipient of entries) {
    if (recipient === moving) continue
    const merged = entries
      .filter(entry => entry !== moving)
      .map(entry => (entry === recipient ? { ...entry, amountIn: entry.amountIn + moving.amountIn } : entry))
      .sort(byAmountIn)
    const run = runInOrder(merged)
    const better = !best || (run.routes
      ? !best.run.routes || totalOut(run.routes) > totalOut(best.run.routes)
      : !best.run.routes && run.failed > best.run.failed)
    if (better) best = { entries: merged, run }
  }
  return best
}

/**
 * Executes a split in order, as execute() will. The split places chunks one at a time, so a route
 * can fail here though each of its chunks filled: run after the larger routes, it reaches a pool
 * they filled to the end of its read ticks with more than its chunks carried. 0.5 and 1.25 USDC →
 * ETH lost their whole split that way and fell back to one path. A route that fails gives its share
 * to the route that pays most with it, as often as it takes. Returns the routes, or the path that
 * still can't fill.
 */
function replay(entries) {
  let current = entries
  for (let repair = 0; ; repair++) {
    const run = runInOrder(current)
    if (run.routes) return run
    if (repair === REPLAY_REPAIRS || current.length < 2) return { failedPath: current[run.failed].path }
    const merged = mergeShare(current, run.failed)
    debug(`replay: route ${run.failed + 1}/${current.length} can't fill in order, its share moved${merged.run.routes ? `, out ${totalOut(merged.run.routes)}` : ''}`)
    if (merged.run.routes) return merged.run
    current = merged.entries
  }
}

const splitGas = routes => routes.reduce((sum, r) => sum + routeGas(r.path, r.steps), 150_000)

function splitOver(paths, amountIn, openingBps) {
  let pool = paths
  let dropped = 0
  let limited = false
  for (;;) {
    const given = allocate(pool, amountIn, openingBps)
    if (!given) return null
    limited ||= given.limited
    let entries = pool
      .map((path, k) => ({ path, amountIn: given.allocation[k] }))
      .filter(entry => entry.amountIn > 0n)
      .sort(byAmountIn)
    let leaveOut = null
    while (!leaveOut) {
      const replayed = replay(entries)
      if (!replayed.routes) {
        // Still a route that can't fill: split again without its path.
        if (++dropped > SPLIT_RETRIES) return null
        leaveOut = replayed.failedPath
        break
      }
      const { routes } = replayed
      const gas = splitGas(routes)
      if (gas <= GAS_BUDGET || routes.length <= 1) {
        return { routes, gas, after: routes.after, out: totalOut(routes), limited }
      }
      limited = true
      // Too heavy for one transaction: the smallest route's share goes to the route that pays most
      // with it, or the split is made again without that route.
      const merged = mergeShare(routes, routes.length - 1)
      if (merged.run.routes) entries = merged.entries
      else leaveOut = routes[routes.length - 1].path
    }
    pool = pool.filter(path => path !== leaveOut)
  }
}

/**
 * The best split over `paths`. Slice by slice, every new path that pays a little more is opened, and
 * a transaction that fills up with long ones that way pays less than a shorter list: 0.01 ETH → LINK
 * lost 4% when 62 more paths were added to choose from. So a split that hit a limit is made again
 * with new paths having to pay clearly more, and the one that pays most is kept.
 */
function bestSplit(paths, amountIn) {
  let best = null
  for (const openingBps of OPENING_BPS) {
    const split = splitOver(paths, amountIn, openingBps)
    if (split && (!best || split.out > best.out)) best = split
    if (split && !split.limited) break
  }
  return best
}

// ------------------------------------------------------------------ route objects

const PROTOCOL_LABEL = { v2: 'V2', v3: 'V3', v4: 'V4' }

function legLabel({ protocol, fee }) {
  if (protocol === 'ausd') return 'aUSD 1:1'
  return protocol === 'v2' ? 'V2 0.3%' : `${PROTOCOL_LABEL[protocol]} ${fee / 10000}%`
}

const AUSD_STEP = { kind: 'ausd', address: AUSD_KEY, token0: AUSD_KEY, token1: USDC_KEY, fee: 0 }

/**
 * The pools of a path in order, each with the currency it takes and the one it pays, and a mint or a
 * redemption of aUSD wherever one side holds aUSD and the other USDC. ETH and WETH need no step here:
 * the builder changes them.
 */
function stepsOf(path, tokenIn, tokenOut) {
  const steps = []
  let held = currencyOf(tokenIn)
  const hold = currency => {
    if (isAusdStep(held, currency)) steps.push({ desc: AUSD_STEP, zeroForOne: held === AUSD_KEY, currencyIn: held, currencyOut: currency })
    held = currency
  }
  for (const { edge: { desc }, zeroForOne } of path.hops) {
    const [currencyIn, currencyOut] = zeroForOne ? [desc.token0, desc.token1] : [desc.token1, desc.token0]
    hold(currencyIn)
    steps.push({ desc, zeroForOne, currencyIn, currencyOut })
    held = currencyOut
  }
  hold(currencyOf(tokenOut))
  return steps
}

function toRoute({ path, amountIn, amountOut }, totalIn, tokenIn, tokenOut) {
  const legs = stepsOf(path, tokenIn, tokenOut).map(({ desc, zeroForOne, currencyIn, currencyOut }) => ({
    type: 'hop',
    protocol: desc.kind,
    poolId: desc.id ?? desc.address.toLowerCase(),
    address: desc.address,
    fee: desc.fee,
    tickSpacing: desc.tickSpacing,
    hooks: desc.hooks,
    currency0: desc.token0,
    currency1: desc.token1,
    currencyIn,
    currencyOut,
    tokenIn: currencyIn,
    tokenOut: currencyOut,
    zeroForOne,
    node: currencyOut === NATIVE ? WETH_KEY : currencyOut,
  }))
  // Price impact against the route's own pools as they stand, fees left out.
  let spot = Number(amountIn)
  path.hops.forEach(hop => {
    spot *= spotRate(hop.edge.full, hop.zeroForOne) * (1 - directionFee(hop.edge.full, hop.zeroForOne) / 1e6)
  })
  const priceImpact = spot > 0 ? Math.max(0, 1 - Number(amountOut) / spot) : 0
  return {
    type: 'path',
    hops: legs.length,
    legs,
    via: legs.length > 1 ? legs[0].node : undefined,
    fee: legs[0].fee,
    fee2: legs[1]?.fee,
    label: legs.map(legLabel).join(' → '),
    amountIn: amountIn.toString(),
    amountOut,
    amountOutNum: Number(amountOut) / 10 ** tokenOut.decimals,
    percent: Number((amountIn * 100n) / totalIn),
    priceImpact,
    spotOut: spot,
  }
}

// ------------------------------------------------------------------ entry points

/**
 * Reads fresh state and ticks for the pools of `paths` not yet priced, and wider tick words for
 * priced pools a path walked past the end of; `extra` pools are priced too. Returns how many of each
 * it did, and how many got no answer however often they were asked.
 */
async function pricePaths(paths, extra = []) {
  const unpriced = new Map(extra.filter(edge => !edge.priced).map(edge => [edge.desc.key, edge]))
  const narrow = new Map()
  for (const path of paths) {
    for (const { edge } of path.hops) {
      if (!edge.priced) unpriced.set(edge.desc.key, edge)
      else if (edge.short && (edge.span ?? 1) < MAX_TICK_SPAN) narrow.set(edge.desc.key, edge)
    }
  }

  // New pools, and four times as many tick words either side for the ones a candidate walks past the
  // end of, in one trip.
  const wide = [...narrow.values()]
  for (const edge of wide) edge.span = (edge.span ?? 1) * 4
  const entries = [...unpriced.values(), ...wide]
  const read = entries.length
    ? await loadPools(entries.map(edge => ({ pool: edge.desc, span: edge.span ?? 1 })))
    : new Map()
  let unread = []
  for (const edge of entries) {
    const answer = read.get(edge.desc.key)
    if (!answer) {
      unread.push(edge)
      continue
    }
    if (answer.state) {
      setState(edge, answer.state)
      if (answer.ticks) setTicks(edge, answer.ticks)
      edge.priced = true
    } else {
      edge.dead = true
    }
  }
  for (const edge of wide) edge.short = false

  // Whatever that read could not answer is read the longer way.
  for (let attempt = 0; unread.length; attempt++) {
    unread = await priceEdges(unread)
    if (!unread.length) break
    debug(`${unread.length} pools could not be read (attempt ${attempt + 1})`)
    if (attempt === READ_RETRY_MS.length) {
      for (const edge of unread) if (!edge.priced) edge.dead = true
      break
    }
    await new Promise(resolve => setTimeout(resolve, READ_RETRY_MS[attempt]))
  }
  return { priced: unpriced.size, widened: narrow.size, unread: unread.length }
}

/** Gives each edge its pool's state and ticks as they are now; returns those whose read failed. */
async function priceEdges(edges) {
  const unread = []
  // Fresh state and the tick words around the screened price in one go; a pool whose price has
  // since left those words has its ticks read again.
  const tickEntry = edge => ({ pool: edge.desc, state: edge.state, span: edge.span ?? 1 })
  const [freshStates] = await Promise.all([
    loadStates(edges.map(edge => edge.desc)),
    loadTicks(edges.filter(edge => edge.desc.kind !== 'v2').map(tickEntry)),
  ])
  const live = edges.filter(edge => {
    const state = freshStates.get(edge.desc.key)
    if (!state) {
      if (isDeadPool(edge.desc.key)) edge.dead = true
      else unread.push(edge)
      return false
    }
    setState(edge, state)
    return true
  })
  // Mostly answered from the read above, through the tick cache.
  const ticks = await loadTicks(live.map(tickEntry))
  for (const edge of live) {
    if (edge.desc.kind !== 'v2') {
      const t = ticks.get(edge.desc.key)
      if (!t) {
        unread.push(edge)
        continue
      }
      setTicks(edge, t)
    }
    edge.priced = true
  }
  return unread
}

/**
 * Whether the trade is one the quoter engine would price wrong: it knows nothing of a token that
 * keeps part of its transfers.
 */
export const tradesTaxedToken = (tokenIn, tokenOut) =>
  transferTax(tokenNode(tokenIn)) > 0 || transferTax(tokenNode(tokenOut)) > 0

export function taxedTradeError(tokenIn, tokenOut) {
  const token = transferTax(tokenNode(tokenIn)) > 0 ? tokenIn : tokenOut
  const kept = Number((transferTax(tokenNode(token)) * 100).toFixed(2))
  return new Error(`${token.symbol} keeps ${kept}% of every transfer, and no route can ${token === tokenIn ? 'sell' : 'buy'} it right now`)
}

/**
 * What `amountOut` of tokenOut sells back for in tokenIn, both raw, looking no further than a path
 * that returns `paidIn`; 0 without an answer in time. What the tokens keep of their transfers, on the
 * way there and back, is no price impact, so it is added back.
 */
async function resaleOf(tokenIn, tokenOut, paidIn, amountOut, wanted) {
  const resale = await withDeadline(
    findLocalRoutes(tokenOut, tokenIn, amountOut.toString(), {
      resaleCheck: false,
      quick: true,
      enough: paidIn,
      valueOnly: true,
      wanted,
    }), RESALE_CHECK_MS, null)
  const kept = ((1 - transferTax(tokenNode(tokenIn))) * (1 - transferTax(tokenNode(tokenOut)))) ** 4
  return resale ? Number(resale.totalAmountOut) / kept : 0
}

/**
 * The share of `paidIn` that a trade of it for `amountOut` loses when the output is sold back, 0 to 1:
 * the most its price impact can be, whoever makes the trade. Null when there is no telling.
 */
export async function resaleLoss(tokenIn, tokenOut, paidIn, amountOut, { wanted } = {}) {
  const back = await resaleOf(tokenIn, tokenOut, paidIn, amountOut, wanted)
  return back > 0 ? Math.max(0, 1 - back / Number(paidIn)) : null
}

/**
 * Best split for tokenIn → tokenOut, priced locally. Returns the same shape as the engine's
 * findSplitRoutes ({ routes, totalAmountOut, priceImpact, splitMode }), or null when no path
 * could be priced (no feed yet, no liquidity) so the caller can fall back. With `enough`, the
 * search stops at the first path that pays that much instead of looking for the best. A high price
 * impact comes with `impactCheck`, a promise of the checked { priceImpact, referenceAmountOut }.
 * `valueOnly` asks what the pools would pay, whether or not the contract could make the trade.
 * `wanted` says whether anyone still waits for the answer: once it is false the search stops where it
 * is and returns null.
 *
 * When pools don't answer, what is left can pay a fraction of the real price and still look like an
 * answer. The result is then `incomplete`, without routes: ask again. Only `valueOnly` prices the rest.
 */
export async function findLocalRoutes(tokenIn, tokenOut, amountRaw, { blockedRouteKeys = [], blockedPools = [], resaleCheck = true, quick = false, enough = null, valueOnly = false, wanted = () => true } = {}) {
  const startedAt = Date.now()
  const incomplete = what => {
    debug(`incomplete: ${what}`)
    return { routes: [], totalAmountOut: 0n, incomplete: true }
  }
  // Only a trade of aUSD waits for this; any other takes the last answer, unless that is in doubt.
  const doubted = isAusdInDoubt()
  const swappable = loadAusdSwappable().then(() => true, () => false)
  if ((isAusd(tokenIn) || isAusd(tokenOut)) && !(await swappable) && !valueOnly) return incomplete('aUSD not read')
  if (doubted) await withDeadline(swappable, AUSD_RECHECK_MS, false)
  const paidIn = BigInt(amountRaw)
  // aUSD and USDC for each other: as one node no pool would lead from one to the other.
  const apart = isAusdStep(currencyOf(tokenIn), currencyOf(tokenOut))
  const inNode = apart ? currencyOf(tokenIn) : tokenNode(tokenIn)
  const outNode = apart ? currencyOf(tokenOut) : tokenNode(tokenOut)
  if (paidIn <= 0n || inNode === outNode) return null

  // The pool list, the factory lookups and the server's screening states load side by side.
  const primed = primeScreenStates()
  const missed = []
  const core = corePools([inNode, outNode], missed)
  core.catch(() => {})
  const feed = await loadPoolFeed({ timeoutMs: FEED_TIMEOUT_MS, maxAgeMs: FEED_MAX_AGE_MS, staleWaitMs: FEED_STALE_WAIT_MS })
  if (!feed) return incomplete('no pool list')
  const feedAt = Date.now()
  const universe = feedUniverse(feed)
  const extra = await core
  const listed = [...universe.values(), ...extra.filter(desc => !universe.has(desc.key))]
  const pools = apart ? listed.map(ausdApart) : listed
  const coreAt = Date.now()

  await primed
  const primedAt = Date.now()
  const states = await loadStates(pools, { maxAge: SCREEN_MAX_AGE_MS, missed })
  if (missed.length && !valueOnly) return incomplete(`${missed.length} screen reads without an answer`)
  const statesAt = Date.now()
  const blocked = new Set(blockedRouteKeys)
  const blockedPoolIds = new Set(blockedPools.map(id => String(id).toLowerCase()))
  // Pools that cannot execute are left out of the graph itself, not only filtered from the result:
  // the search keeps a few paths per token, and paths through them would take those places.
  const graph = buildGraph(pools.filter(desc =>
    !blockedPoolIds.has(String(desc.id ?? desc.address).toLowerCase()) &&
    ![desc.node0, desc.node1].some(node => node !== inNode && node !== outNode && isTaxed(node))), states)
  debug(`universe ${pools.length}, live ${graph.edges.size} (${Date.now() - startedAt}ms: feed ${feedAt - startedAt}, ` +
    `core ${coreAt - feedAt} more, snapshot ${primedAt - coreAt} more, screen reads ${statesAt - primedAt}, graph ${Date.now() - statesAt})`)

  // Tokens must arrive whole where a path passes through them, and where the trade starts or ends its
  // amounts are what arrives. Ones not checked yet are checked from a pool that holds them (once per
  // token, then cached); the app's own tokens are not.
  const appTokens = new Set(coreTokens())
  const heldBy = (token, { desc }) => ({ token, holder: String(desc.address ?? '').toLowerCase(), v4: desc.kind === 'v4' })
  await probeTransferTax([inNode, outNode].filter(node => !appTokens.has(node)).flatMap(node => {
    const deepest = (graph.adjacency.get(node) ?? []).reduce((best, edge) => (!best || depthOf(edge) > depthOf(best) ? edge : best), null)
    return deepest ? [{ ...heldBy(node, deepest), end: true }] : []
  }), TAX_PROBE_TIMEOUT_MS)
  const amountIn = afterTransfers(paidIn, inNode)
  if (amountIn <= 0n) return null
  if (transferTax(inNode) > 0 && !valueOnly) {
    if (!(await contractSellsTaxed())) return null
    // A V3 pool names what it must be paid and reverts when less arrives, so none can come first.
    graph.adjacency.set(inNode, (graph.adjacency.get(inNode) ?? []).filter(edge => edge.desc.kind !== 'v3'))
  }

  // Find candidates, then read fresh state and ticks for every pool they use; repeat until the
  // best candidates are all priced exactly (a pool that only looked good inside its current
  // range drops out on the next round). Each round also reads the pools that come up without the
  // ones it is about to read: many of those turn out nearly empty, and what takes their place would
  // be another trip. Three rounds of that find what six without it did, and at times a better path
  // six never reached (50 AETHER → UNI paid 17% more). `until` is when the caller stops waiting.
  let tripMs = 0
  let unread = 0
  const search = async (probes, label, rounds, { stateOf = null, extra = [], until = Infinity } = {}) => {
    let found = []
    const searchedFrom = Date.now()
    for (let round = 0; round < rounds; round++) {
      if (!wanted()) break
      if (round && Date.now() + tripMs > until) break
      if (round >= ENOUGH_ROUNDS && Date.now() - searchedFrom > SEARCH_BUDGET_MS) break
      const byKey = new Map()
      const reading = []
      const t0 = Date.now()
      for (const amount of probes) {
        const paths = enumeratePaths(graph, inNode, outNode, amount, READ_PATHS, { stateOf })
        reading.push(...paths)
        for (const path of paths.slice(0, TOP_PATHS)) byKey.set(pathKey(path), path)
        const skip = new Set(paths.flatMap(path => path.hops.map(hop => hop.edge)).filter(edge => !edge.priced))
        if (skip.size) reading.push(...enumeratePaths(graph, inNode, outNode, amount, READ_PATHS, { stateOf, skip }))
      }
      found = [...byKey.values()]
      const t1 = Date.now()
      const work = await pricePaths(reading, round ? [] : extra)
      tripMs = Date.now() - t1
      debug(`${label} round ${round}: ${found.length} candidates (${t1 - t0}ms), ${work.priced} pools to price, ${work.widened} to widen (${Date.now() - t1}ms)`)
      if (work.unread) {
        unread += work.unread
        if (!valueOnly) break
      }
      if (!work.priced && !work.widened) break
      if (enough && found.some(path => usable(path) && simulatePath(path, amountIn, edge => edge.full)?.amountOut >= enough)) break
    }
    return found
  }
  // Only exactly priced paths that aren't blocked go on to the split.
  const usable = path => path.hops.every(hop => hop.edge.priced && !hop.edge.dead &&
      !blockedPoolIds.has(String(hop.edge.desc.id ?? hop.edge.desc.address).toLowerCase())) &&
    !path.nodes.slice(1, -1).some(isTaxed) &&
    !blocked.has(routeExecutionKey(toRoute({ path, amountIn, amountOut: 1n }, amountIn, tokenIn, tokenOut)))
  const screenTransit = (paths, timeoutMs) => probeTransferTax(paths.flatMap(path =>
    path.nodes.slice(1, -1).flatMap((node, i) => (appTokens.has(node) ? [] : [heldBy(node, path.hops[i].edge)]))), timeoutMs)

  const exact = new Map()
  const keep = path => {
    path.ausdSteps = stepsOf(path, tokenIn, tokenOut).length - path.hops.length
    exact.set(pathKey(path), path)
  }
  const pair = `${inNode}>${outNode}`
  const earlier = recallSplit(graph, pair, amountIn)
  const firstFound = await search([amountIn, amountIn / 8n].filter(amount => amount > 0n), 'first', REFINE_ROUNDS,
    { extra: [...deepPools(graph, inNode, outNode), ...earlier.flatMap(({ path }) => path.hops.map(({ edge }) => edge))] })
  if (!wanted()) return null
  if (unread && !valueOnly) return incomplete(`${unread} pools without an answer`)
  firstFound.push(...earlier.map(({ path }) => path))
  // The aUSD contract, a path through no pool at all: whatever the pools would pay less than one for
  // one for goes there.
  if (apart && isAusdSwappable()) firstFound.push({ nodes: [inNode, outNode], hops: [] })
  if (!quick && tripMs < WIDEN_TRIP_MS) {
    const short = [...graph.edges.values()].filter(edge => edge.short && edge.priced && !edge.dead && (edge.span ?? 1) < MAX_TICK_SPAN)
    const t0 = Date.now()
    if (short.length) await pricePaths([{ hops: short.map(edge => ({ edge })) }])
    debug(`${short.length} pools read further (${Date.now() - t0}ms)`)
    if (!wanted()) return null
  }
  // The last round may still have turned up pools nobody had read: ranked by their price alone, a
  // nearly empty one looks best until it is read, and on testnet each round can find more of them.
  // USDC → LINK ended with 95 paths that could not fill, the good ones of earlier rounds pushed
  // out, and the quoter engine answered with a third of LI.FI's price. So the pools read so far are
  // searched once more by themselves, down to the size of one slice.
  const fillStart = Date.now()
  const fill = () => [amountIn, amountIn / 8n, amountIn / BigInt(SPLIT_CHUNKS)].filter(amount => amount > 0n)
    .flatMap(amount => enumeratePaths(graph, inNode, outNode, amount, TOP_PATHS, { filling: true }))
  const filling = fill()
  debug(`filling: ${filling.length} paths (${Date.now() - fillStart}ms)`)
  firstFound.push(...filling)
  await screenTransit(firstFound.filter(usable), TAX_PROBE_TIMEOUT_MS)
  // Paths through a token just found to be taxed held places others can take now.
  if (firstFound.some(path => path.nodes.slice(1, -1).some(isTaxed))) {
    firstFound.push(...fill())
    await screenTransit(firstFound.filter(usable), TAX_PROBE_TIMEOUT_MS)
  }
  for (const path of firstFound) {
    if (usable(path)) keep(path)
  }
  if (!exact.size) {
    debug('no exactly priced path')
    return null
  }

  const splitAt = Date.now()
  let split = bestSplit([...exact.values()], amountIn)
  debug(`first split over ${exact.size} paths: ${split?.routes.length ?? 0} routes (${Date.now() - splitAt}ms)`)
  if (earlier.length && earlier.every(({ path }) => usable(path))) {
    const { routes } = runInOrder(earlier)
    if (routes && totalOut(routes) > (split?.out ?? 0n) && splitGas(routes) <= GAS_BUDGET) {
      debug(`the last split still pays more: ${split?.out ?? 'none'} -> ${totalOut(routes)}`)
      split = { routes, gas: splitGas(routes), after: routes.after, out: totalOut(routes), limited: false }
    }
  }
  // Search again on the pools as the split leaves them, for the slices still to place.
  // The budget also bounds a pass still waiting on the RPC: the split so far is kept, and the
  // reads it started finish into the caches for the next quote.
  const slice = amountIn / BigInt(SPLIT_CHUNKS)
  const marginEnd = splitAt + MARGIN_BUDGET_MS
  for (let pass = 0; !quick && split && slice > 0n && pass < MARGIN_PASSES; pass++) {
    const left = marginEnd - Date.now()
    // A pass is a trip or two: with trips this slow it would run out of time and only delay the
    // quote.
    if (left < tripMs * 2 || !wanted()) break
    const after = split.after
    const searching = search([slice * 2n], `margin ${pass}`, MARGIN_ROUNDS, { stateOf: edge => after.get(edge) ?? edge.full, until: marginEnd })
    searching.catch(() => {})
    const searched = await withDeadline(searching, left, null)
    if (!searched) {
      debug(`margin ${pass}: out of time`)
      break
    }
    const unseen = searched.filter(path => !exact.has(pathKey(path)) && usable(path))
    await screenTransit(unseen, Math.max(0, marginEnd - Date.now()))
    const fresh = unseen.filter(usable)
    if (!fresh.length) break
    for (const path of fresh) keep(path)
    const t0 = Date.now()
    const next = bestSplit([...exact.values()], amountIn)
    debug(`margin ${pass}: +${fresh.length} paths, out ${split.out} -> ${next?.out ?? 'none'} (split ${Date.now() - t0}ms)`)
    if (!next || next.out <= split.out) break
    const gained = (next.out - split.out) * 10_000n >= split.out * MARGIN_MIN_GAIN_BPS
    split = next
    if (!gained) break
  }

  const single = [...exact.values()]
    .map(path => ({ path, sim: simulatePath(path, amountIn, edge => edge.full) }))
    .filter(entry => entry.sim)
    .sort((a, b) => (b.sim.amountOut > a.sim.amountOut ? 1 : -1))[0]
  let chosen = split?.routes ?? null
  const splitOut = split?.out ?? 0n
  if (single && single.sim.amountOut >= splitOut) {
    chosen = [{ path: single.path, amountIn, amountOut: single.sim.amountOut, steps: single.sim.steps }]
  }
  if (!chosen?.length) return null
  rememberSplit(pair, amountIn, chosen)

  const routes = chosen.map(entry => toRoute(entry, amountIn, tokenIn, tokenOut))
  const sumPercent = routes.reduce((sum, route) => sum + route.percent, 0)
  if (sumPercent !== 100) routes[0].percent += 100 - sumPercent
  if (amountIn !== paidIn) {
    // Each route's share of what the wallet pays; the contract takes the same share of what arrives.
    let left = paidIn
    routes.forEach((route, i) => {
      const share = i === routes.length - 1 ? left : (BigInt(route.amountIn) * paidIn) / amountIn
      route.amountIn = share.toString()
      left -= share
    })
  }
  if (transferTax(outNode) > 0) {
    // The price impact stays the pools' own: their price is taken after the same transfers.
    for (const route of routes) {
      route.amountOut = afterTransfers(route.amountOut, outNode)
      route.amountOutNum = Number(route.amountOut) / 10 ** tokenOut.decimals
      route.spotOut *= (1 - transferTax(outNode)) ** 2
    }
  }
  const totalAmountOut = routes.reduce((sum, route) => sum + route.amountOut, 0n)
  debug(`${routes.length} routes, out ${totalAmountOut} (${Date.now() - startedAt}ms)`, routes.map(r => `${r.percent}% ${r.label}`).join(' | '))
  // Price impact is measured against the routes' own pools at their current price, pool fees
  // taken. On testnet a thin pool can be priced far from every other pool: 1 USDC → LINK was shown
  // losing 99.63% against one while paying more than any other route, and selling the LINK back
  // returned 41 USDC. So a high figure is checked against what the output sells back for at the
  // same size: the reference is never more than the output that resale implies. Where pools agree
  // the resale returns less than the input, that bound sits above the pools' price, and the figure
  // stands. The routes don't depend on it, so they are returned with the check still running.
  // Between USDC and aUSD that resale needs no search: the contract gives the input back one for one.
  const poolsOut = routes.reduce((sum, route) => sum + route.spotOut, 0)
  const spotAmountOut = apart && isAusdSwappable() ? Math.min(poolsOut, Number(paidIn)) : poolsOut
  const impactAgainst = referenceAmountOut => ({
    referenceAmountOut,
    priceImpact: referenceAmountOut > 0 ? Math.max(0, 1 - Number(totalAmountOut) / referenceAmountOut) : 0,
  })
  const checkImpact = async () => {
    const back = await resaleOf(tokenIn, tokenOut, paidIn, totalAmountOut, wanted)
    const checked = impactAgainst(back > 0 ? Math.min(spotAmountOut, (Number(totalAmountOut) * Number(paidIn)) / back) : spotAmountOut)
    debug(`resale: ${totalAmountOut} back to ${back || 'none'} (input ${paidIn}), reference ${spotAmountOut} -> ${checked.referenceAmountOut}, ` +
      `impact ${(checked.priceImpact * 100).toFixed(2)}%`)
    return checked
  }
  const impact = impactAgainst(spotAmountOut)
  debug(`impact ${(impact.priceImpact * 100).toFixed(2)}% at the pools' price`)
  return {
    routes,
    totalAmountOut,
    totalAmountIn: paidIn.toString(),
    tokenTax: { in: transferTax(inNode), out: transferTax(outNode) },
    ...impact,
    impactCheck: resaleCheck && impact.priceImpact > RESALE_CHECK_IMPACT ? checkImpact() : null,
    splitMode: 'local',
  }
}

/**
 * The quote the app uses: the local router, falling back to the quoter-based engine when it has
 * no priceable path. Null while the router's reads are incomplete: that engine would miss them too.
 */
export async function findRoutes(tokenIn, tokenOut, amountRaw, options = {}) {
  try {
    const local = await findLocalRoutes(tokenIn, tokenOut, amountRaw, options)
    if (local?.routes?.length) return local
    if (local?.incomplete) return null
  } catch (error) {
    debug('local router failed', error)
  }
  if (tradesTaxedToken(tokenIn, tokenOut)) throw taxedTradeError(tokenIn, tokenOut)
  // That engine knows nothing of the aUSD contract, which is there for this pair whatever the pools do.
  if (isAusdStep(currencyOf(tokenIn), currencyOf(tokenOut))) return null
  return findSplitRoutes(tokenIn, tokenOut, amountRaw, options)
}
