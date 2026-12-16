// Aether's router: the best split of a trade across paths of up to three pools, priced locally
// from pool state read in bulk (poolState.js + swapMath.js) instead of one quoter call per guess.
//
// Every pool the pool feed knows (plus older V2/V3 pools between well-known tokens) is an edge
// between two tokens; native ETH and WETH are one node, converted for free on the way. Paths are
// grown from the input token one hop at a time, keeping only the best few ways to reach each
// token, so even ETH's thousands of pools cost a few thousand local swaps. The best paths then
// get fresh state and their ticks read, so every number that reaches the screen is exact. Finally
// the trade is handed out in small chunks, each to the path that pays most for it right then, and
// each chunk is applied to the pools it crosses — two paths through one pool see each other.
//
// The execute() simulation in useQuote still measures what the contract pays for the chosen set.
import { bridgeTokens } from './autoHubs'
import { coreTokens, lookupPairs, pairKey, pairsAmong } from './corePairs'
import { readCalls } from './multicall3'
import { v4PoolIdOf } from './localQuote'
import { loadPoolFeed } from './poolFeed'
import { getTokenNeighbors, hasNeighborHistory } from './poolIndex'
import { loadStates, loadTicks } from './poolState'
import { primeScreenStates, serverCorePairs } from './poolSnapshot'
import { ETH_ADDRESS, WETH } from './quoteConfig'
import { findSplitRoutes, routeExecutionKey } from './quoteEngine'
import { MAX_SQRT_RATIO, MIN_SQRT_RATIO, directionFee, spotRate, swapPool } from './swapMath'

const NATIVE = ETH_ADDRESS
const WETH_KEY = WETH.toLowerCase()
const nodeOf = currency => (currency === NATIVE ? WETH_KEY : currency)
const tokenNode = token => (token.address === 'ETH' ? WETH_KEY : token.address.toLowerCase())

// Search width. A path is at most four pools; each intermediate token keeps its best few ways in.
const BEAM_PER_TOKEN = 4
const TOP_PATHS = 64
// Rounds of reading pools for the first search and for each later one; each is a trip to the RPC.
const REFINE_ROUNDS = 6
const MARGIN_ROUNDS = 3
// A pool a trade walks far into gets its tick words widened up to this many times the usual.
const MAX_TICK_SPAN = 16
// Split granularity and what one transaction may carry.
const SPLIT_CHUNKS = 80
const MAX_ROUTES = 24
const MAX_POOL_SWAPS = 64
const GAS_BUDGET = 9_000_000
// After a split, paths are searched again on the pools as the split leaves them: what is best for
// the next slice is often a pool the first search ranked low. Up to this many passes, while they
// still gain and the quote hasn't taken too long.
const MARGIN_PASSES = 3
const MARGIN_BUDGET_MS = 2_500
const MARGIN_MIN_GAIN_BPS = 5n
// Candidates are found on state up to this old; anything priced is re-read first.
const SCREEN_MAX_AGE_MS = 5 * 60_000
const FEED_TIMEOUT_MS = 8_000
const NEIGHBOR_TIMEOUT_MS = 2_500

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

// Every pool in one feed snapshot, worked out once per snapshot (it is replaced when pools are added).
const feedUniverses = new WeakMap()
function feedUniverse(feed) {
  let pools = feedUniverses.get(feed)
  if (pools) return pools
  pools = new Map()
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
  feedUniverses.set(feed, pools)
  return pools
}

// V2/V3 pools older than the feed's window, between well-known tokens and the trade's own tokens.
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
    try { loadPoolFeed({ timeoutMs: 0 }).catch(() => {}) } catch { /* storage unavailable — the first quote retries */ }
  }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(warm, { timeout: 2_000 })
  else setTimeout(warm, 1_000)
}

// Answers in the shape corePairs.lookupPairs expects: return data per call, null where it failed.
const readCallData = calls => readCalls(calls).then(answers => answers.map(answer => (answer?.success ? answer.data : null)))

async function corePools(endpoints) {
  const store = loadCoreStore()
  const tokens = [...new Set([
    ...coreTokens(),
    ...bridgeTokens().map(a => a.toLowerCase()),
    ...endpoints,
  ])]

  const coreStartedAt = Date.now()
  // The trade's own tokens also pair with whatever they were ever pooled with (poolIndex keeps
  // that history across sessions); the scan is skipped if it isn't ready in time. A token with no
  // history yet is scanned from block 0, which never finishes in time: that scan runs on for the
  // next quote and this one does not wait for it.
  const scans = endpoints.filter(a => a !== WETH_KEY).map(a => {
    const scan = getTokenNeighbors(a).then(r => [a, r.neighbors])
    if (hasNeighborHistory(a)) return scan
    scan.catch(() => {})
    return null
  }).filter(Boolean)
  const neighborLists = scans.length ? await withDeadline(Promise.all(scans), NEIGHBOR_TIMEOUT_MS, []) : []

  const pairs = pairsAmong(tokens)
  for (const [endpoint, neighbors] of neighborLists) {
    const ranked = Object.entries(neighbors ?? {})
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
  const neighborsAt = Date.now()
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
    }
    persistCoreStore()
  }
  debug(`core pools: neighbors ${neighborsAt - coreStartedAt}ms (${neighborLists.length} lists), ` +
    `${missing.length}/${pairs.size} pairs missing, ${served} from the server, done in ${Date.now() - neighborsAt}ms`)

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

// A V2 pool can't come before a V4 pool in a path: hops up to the last V4 pool run inside the
// Universal Router, and Sepolia's router can't swap V2 (simulated: it reverts with no reason).
const executable = (prefix, edge) => edge.desc.kind !== 'v4' || !prefix.hops.some(hop => hop.edge.desc.kind === 'v2')

// One pool of a path. A swap that walks past the tick words read so far gives too little; while
// searching (`partial`) it still counts, as a lower bound, and the pool is flagged so the next
// round reads further. Exact simulation refuses it.
function hopSwap(edge, fromNode, amount, stateOf, partial = false) {
  if (edge.dead) return null
  const zeroForOne = edge.desc.node0 === fromNode
  const result = swapPool(stateOf ? stateOf(edge) : edge.full, amount, zeroForOne)
  if (result.amountOut <= 0n) return null
  if (result.remaining > 0n) {
    const sqrtP = result.state.sqrtPriceX96
    const drained = zeroForOne ? sqrtP <= MIN_SQRT_RATIO + 1n : sqrtP >= MAX_SQRT_RATIO - 1n
    if (!partial || drained || !edge.ticks) return null
    edge.short = true
  }
  return { ...result, zeroForOne }
}

function keepBest(map, node, path) {
  const list = map.get(node)
  if (!list) return void map.set(node, [path])
  list.push(path)
  list.sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))
  if (list.length > BEAM_PER_TOKEN) list.length = BEAM_PER_TOKEN
}

/**
 * Best paths (up to four pools, no token twice) from inNode to outNode for `amountIn`, best first.
 * `stateOf` prices pools as a split has left them; without it, as they stand.
 */
function enumeratePaths(graph, inNode, outNode, amountIn, limit, stateOf = null) {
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
        if (to !== outNode && !keep(to)) continue
        for (const prefix of prefixes) {
          if (prefix.nodes.includes(to) || !executable(prefix, edge)) continue
          const step = hopSwap(edge, mid, prefix.out, stateOf, true)
          if (!step) continue
          const path = extend(prefix, edge, to, step)
          if (to === outNode) results.push(path)
          else keepBest(next, to, path)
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
  return results.slice(0, limit)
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

// Rough gas of one route as the contract runs it: pool swaps grow with the tick ranges they walk,
// and a route with a V4 pool runs inside one Universal Router call.
function routeGas(path, steps) {
  const usesV4 = path.hops.some(hop => hop.edge.desc.kind === 'v4')
  const perHop = path.hops.reduce((sum, hop) => sum + (hop.edge.desc.kind === 'v2' ? 75_000 : 95_000), 0)
  return (usesV4 ? 110_000 : 30_000) + perHop + Math.max(0, steps - path.hops.length) * 20_000
}

// ------------------------------------------------------------------ split

function allocate(paths, amountIn) {
  const moved = new Map()   // edge -> state after the chunks given so far
  const stateOf = edge => moved.get(edge) ?? edge.full
  const allocation = paths.map(() => 0n)
  const chunks = amountIn >= BigInt(SPLIT_CHUNKS) ? SPLIT_CHUNKS : 1
  const chunk = amountIn / BigInt(chunks)
  let routes = 0
  let swaps = 0
  for (let i = 0; i < chunks; i++) {
    const size = i === chunks - 1 ? amountIn - chunk * BigInt(chunks - 1) : chunk
    let best = null
    paths.forEach((path, k) => {
      if (allocation[k] === 0n && (routes >= MAX_ROUTES || swaps + path.hops.length > MAX_POOL_SWAPS)) return
      const sim = simulatePath(path, size, stateOf)
      if (sim && (!best || sim.amountOut > best.sim.amountOut)) best = { k, sim }
    })
    if (!best) return null
    for (const [edge, state] of best.sim.next) moved.set(edge, state)
    if (allocation[best.k] === 0n) {
      routes++
      swaps += paths[best.k].hops.length
    }
    allocation[best.k] += size
  }
  return allocation
}

/** Executes a set in order on fresh state, as execute() will; null if any route can't fill. */
function replay(entries) {
  const moved = new Map()
  const stateOf = edge => moved.get(edge) ?? edge.full
  const out = []
  for (const { path, amountIn } of entries) {
    const sim = simulatePath(path, amountIn, stateOf)
    if (!sim) return null
    for (const [edge, state] of sim.next) moved.set(edge, state)
    out.push({ path, amountIn, amountOut: sim.amountOut, steps: sim.steps })
  }
  out.after = moved
  return out
}

function bestSplit(paths, amountIn) {
  let pool = paths
  for (;;) {
    const allocation = allocate(pool, amountIn)
    if (!allocation) return null
    const entries = pool
      .map((path, k) => ({ path, amountIn: allocation[k] }))
      .filter(entry => entry.amountIn > 0n)
      .sort((a, b) => (b.amountIn > a.amountIn ? 1 : -1))
    const replayed = replay(entries)
    if (!replayed) return null
    const gas = replayed.reduce((sum, r) => sum + routeGas(r.path, r.steps), 150_000)
    if (gas <= GAS_BUDGET || replayed.length <= 1) {
      return { routes: replayed, gas, after: replayed.after, out: replayed.reduce((sum, r) => sum + r.amountOut, 0n) }
    }
    // Too heavy for one transaction: give up the smallest route and split again without it.
    const smallest = replayed[replayed.length - 1].path
    pool = pool.filter(path => path !== smallest)
  }
}

// ------------------------------------------------------------------ route objects

const PROTOCOL_LABEL = { v2: 'V2', v3: 'V3', v4: 'V4' }

function hopLabel(desc) {
  return desc.kind === 'v2' ? 'V2 0.3%' : `${PROTOCOL_LABEL[desc.kind]} ${desc.fee / 10000}%`
}

function toRoute({ path, amountIn, amountOut }, totalIn, tokenOut) {
  const legs = path.hops.map((hop, i) => {
    const { desc } = hop.edge
    const [currencyIn, currencyOut] = hop.zeroForOne ? [desc.token0, desc.token1] : [desc.token1, desc.token0]
    return {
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
      zeroForOne: hop.zeroForOne,
      node: path.nodes[i + 1],
    }
  })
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
    label: path.hops.map(hop => hopLabel(hop.edge.desc)).join(' → '),
    amountIn: amountIn.toString(),
    amountOut,
    amountOutNum: Number(amountOut) / 10 ** tokenOut.decimals,
    percent: Number((amountIn * 100n) / totalIn),
    priceImpact,
  }
}

// ------------------------------------------------------------------ entry points

/**
 * Best split for tokenIn → tokenOut, priced locally. Returns the same shape as the engine's
 * findSplitRoutes ({ routes, totalAmountOut, priceImpact, splitMode }), or null when no path
 * could be priced (no feed yet, no liquidity) so the caller can fall back.
 */
/**
 * Reads fresh state and ticks for the pools of `paths` not yet priced, and wider tick words for
 * priced pools a path walked past the end of. Returns how many of each it did.
 */
async function pricePaths(paths) {
  const unpriced = new Map()
  const narrow = new Map()
  for (const path of paths) {
    for (const { edge } of path.hops) {
      if (!edge.priced) unpriced.set(edge.desc.key, edge)
      else if (edge.short && (edge.span ?? 1) < MAX_TICK_SPAN) narrow.set(edge.desc.key, edge)
    }
  }

  // Pools a candidate walks past the end of: read four times as many words either side.
  if (narrow.size) {
    const wide = [...narrow.values()]
    for (const edge of wide) edge.span = (edge.span ?? 1) * 4
    const ticks = await loadTicks(wide.map(edge => ({ pool: edge.desc, state: edge.state, span: edge.span })))
    for (const edge of wide) {
      edge.short = false
      const t = ticks.get(edge.desc.key)
      if (t) setTicks(edge, t)
    }
  }

  if (unpriced.size) {
    const edges = [...unpriced.values()]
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
        edge.dead = true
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
          edge.dead = true
          continue
        }
        setTicks(edge, t)
      }
      edge.priced = true
    }
  }
  return { priced: unpriced.size, widened: narrow.size }
}

export async function findLocalRoutes(tokenIn, tokenOut, amountRaw, { blockedRouteKeys = [] } = {}) {
  const startedAt = Date.now()
  const amountIn = BigInt(amountRaw)
  const inNode = tokenNode(tokenIn)
  const outNode = tokenNode(tokenOut)
  if (amountIn <= 0n || inNode === outNode) return null

  // The pool list, the factory lookups and the server's screening states load side by side.
  const primed = primeScreenStates()
  const core = corePools([inNode, outNode])
  core.catch(() => {})
  const feed = await loadPoolFeed({ timeoutMs: FEED_TIMEOUT_MS })
  if (!feed) return null
  const feedAt = Date.now()
  const universe = feedUniverse(feed)
  const extra = await core
  const pools = [...universe.values(), ...extra.filter(desc => !universe.has(desc.key))]
  const coreAt = Date.now()

  await primed
  const primedAt = Date.now()
  const states = await loadStates(pools, { maxAge: SCREEN_MAX_AGE_MS })
  const statesAt = Date.now()
  const graph = buildGraph(pools, states)
  const blocked = new Set(blockedRouteKeys)
  debug(`universe ${pools.length}, live ${graph.edges.size} (${Date.now() - startedAt}ms: feed ${feedAt - startedAt}, ` +
    `core ${coreAt - feedAt} more, snapshot ${primedAt - coreAt} more, screen reads ${statesAt - primedAt}, graph ${Date.now() - statesAt})`)

  // Find candidates, then read fresh state and ticks for every pool they use; repeat until the
  // best candidates are all priced exactly (a pool that only looked good inside its current
  // range drops out on the next round).
  const search = async (probes, label, rounds, stateOf = null) => {
    let found = []
    for (let round = 0; round < rounds; round++) {
      const byKey = new Map()
      const t0 = Date.now()
      for (const amount of probes) {
        for (const path of enumeratePaths(graph, inNode, outNode, amount, TOP_PATHS, stateOf)) byKey.set(pathKey(path), path)
      }
      found = [...byKey.values()]
      const t1 = Date.now()
      const work = await pricePaths(found)
      debug(`${label} round ${round}: ${found.length} candidates (${t1 - t0}ms), ${work.priced} pools to price, ${work.widened} to widen (${Date.now() - t1}ms)`)
      if (!work.priced && !work.widened) break
    }
    return found
  }
  // Only exactly priced paths that aren't blocked go on to the split.
  const usable = path => path.hops.every(hop => hop.edge.priced && !hop.edge.dead) &&
    !blocked.has(routeExecutionKey(toRoute({ path, amountIn, amountOut: 1n }, amountIn, tokenOut)))

  const exact = new Map()
  for (const path of await search([amountIn, amountIn / 8n].filter(amount => amount > 0n), 'first', REFINE_ROUNDS)) {
    if (usable(path)) exact.set(pathKey(path), path)
  }
  if (!exact.size) {
    debug('no exactly priced path')
    return null
  }

  const splitAt = Date.now()
  let split = bestSplit([...exact.values()], amountIn)
  debug(`first split over ${exact.size} paths: ${split?.routes.length ?? 0} routes (${Date.now() - splitAt}ms)`)
  // Search again on the pools as the split leaves them, for the slices still to place.
  // The budget also bounds a pass still waiting on the RPC: the split so far is kept, and the
  // reads it started finish into the caches for the next quote.
  const slice = amountIn / BigInt(SPLIT_CHUNKS)
  const marginEnd = splitAt + MARGIN_BUDGET_MS
  for (let pass = 0; split && slice > 0n && pass < MARGIN_PASSES; pass++) {
    const left = marginEnd - Date.now()
    if (left <= 0) break
    const after = split.after
    const searching = search([slice * 2n], `margin ${pass}`, MARGIN_ROUNDS, edge => after.get(edge) ?? edge.full)
    searching.catch(() => {})
    const searched = await withDeadline(searching, left, null)
    if (!searched) {
      debug(`margin ${pass}: out of time`)
      break
    }
    const fresh = searched.filter(path => !exact.has(pathKey(path)) && usable(path))
    if (!fresh.length) break
    for (const path of fresh) exact.set(pathKey(path), path)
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

  const routes = chosen.map(entry => toRoute(entry, amountIn, tokenOut))
  const sumPercent = routes.reduce((sum, route) => sum + route.percent, 0)
  if (sumPercent !== 100) routes[0].percent += 100 - sumPercent
  const totalAmountOut = chosen.reduce((sum, r) => sum + r.amountOut, 0n)
  const priceImpact = routes.reduce((sum, route) => sum + (route.priceImpact * Number(route.amountIn)) / Number(amountIn), 0)
  debug(`${routes.length} routes, out ${totalAmountOut} (${Date.now() - startedAt}ms)`, routes.map(r => `${r.percent}% ${r.label}`).join(' | '))
  return { routes, totalAmountOut, totalAmountIn: amountIn.toString(), priceImpact, splitMode: 'local' }
}

/**
 * The quote the app uses: the local router, falling back to the quoter-based engine when it has
 * nothing (no pool feed yet on a first visit, or no priceable path).
 */
export async function findRoutes(tokenIn, tokenOut, amountRaw, options = {}) {
  try {
    const local = await findLocalRoutes(tokenIn, tokenOut, amountRaw, options)
    if (local?.routes?.length) return local
  } catch (error) {
    debug('local router failed', error)
  }
  return findSplitRoutes(tokenIn, tokenOut, amountRaw, options)
}
