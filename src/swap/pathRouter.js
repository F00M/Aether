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
import { isDeadPool, loadStates, loadTicks } from './poolState'
import { primeScreenStates, serverCorePairs } from './poolSnapshot'
import { isTaxed, probeTransferTax } from './transferTax'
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
// Pauses before pools whose read failed are read again. One call carries the state of every V4 pool
// a round prices, so a single failed one used to empty the whole search: the quoter engine answered
// instead, with 0.00014 UNI for 100 USDC where the router finds 0.0048.
const READ_RETRY_MS = [300, 1_000]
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
// A route that fails in execute() order hands its share on up to this many times; past that the
// split is made again without its path, up to SPLIT_RETRIES times.
const REPLAY_REPAIRS = 6
const SPLIT_RETRIES = 3
// Candidates are found on state up to this old; anything priced is re-read first.
const SCREEN_MAX_AGE_MS = 5 * 60_000
const FEED_TIMEOUT_MS = 8_000
// How long the first search waits for transit tokens to be checked for a transfer tax.
const TAX_PROBE_TIMEOUT_MS = 2_000
// Above this price impact the output is also priced by selling it back (see the end of
// findLocalRoutes), within this time. The resale is a quick search, without the margin passes, and
// it ends at the first path that returns enough to clear the impact: any resale that executes
// bounds the output's value. Searched to the end it took 1.5-5s of most quotes, and one cut off at
// the limit left a trade that pays 30 times the other venues marked as losing 94.73%.
const RESALE_CHECK_IMPACT = 0.03
const RESALE_CHECK_MS = 5_000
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
    if (!partial || drained || !edge.ticks || (edge.span ?? 1) >= MAX_TICK_SPAN) return null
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
 * `stateOf` prices pools as a split has left them; without it, as they stand. `filling` keeps to
 * pools already priced and to paths that take the whole amount.
 */
function enumeratePaths(graph, inNode, outNode, amountIn, limit, { stateOf = null, filling = false } = {}) {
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
        if (filling && !edge.priced) continue
        for (const prefix of prefixes) {
          if (prefix.nodes.includes(to) || !executable(prefix, edge)) continue
          const step = hopSwap(edge, mid, prefix.out, stateOf, !filling)
          if (!step || (filling && !step.exact)) continue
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

function bestSplit(paths, amountIn) {
  let pool = paths
  let dropped = 0
  for (;;) {
    const allocation = allocate(pool, amountIn)
    if (!allocation) return null
    let entries = pool
      .map((path, k) => ({ path, amountIn: allocation[k] }))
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
      const gas = routes.reduce((sum, r) => sum + routeGas(r.path, r.steps), 150_000)
      if (gas <= GAS_BUDGET || routes.length <= 1) {
        return { routes, gas, after: routes.after, out: totalOut(routes) }
      }
      // Too heavy for one transaction: the smallest route's share goes to the route that pays most
      // with it, or the split is made again without that route.
      const merged = mergeShare(routes, routes.length - 1)
      if (merged.run.routes) entries = merged.entries
      else leaveOut = routes[routes.length - 1].path
    }
    pool = pool.filter(path => path !== leaveOut)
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
    spotOut: spot,
  }
}

// ------------------------------------------------------------------ entry points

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

  let unread = [...unpriced.values()]
  for (let attempt = 0; unread.length; attempt++) {
    unread = await priceEdges(unread)
    if (!unread.length) break
    debug(`${unread.length} pools could not be read (attempt ${attempt + 1})`)
    if (attempt === READ_RETRY_MS.length) {
      for (const edge of unread) edge.dead = true
      break
    }
    await new Promise(resolve => setTimeout(resolve, READ_RETRY_MS[attempt]))
  }
  return { priced: unpriced.size, widened: narrow.size }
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
 * Best split for tokenIn → tokenOut, priced locally. Returns the same shape as the engine's
 * findSplitRoutes ({ routes, totalAmountOut, priceImpact, splitMode }), or null when no path
 * could be priced (no feed yet, no liquidity) so the caller can fall back. With `enough`, the
 * search stops at the first path that pays that much instead of looking for the best.
 */
export async function findLocalRoutes(tokenIn, tokenOut, amountRaw, { blockedRouteKeys = [], blockedPools = [], resaleCheck = true, quick = false, enough = null } = {}) {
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
  const blocked = new Set(blockedRouteKeys)
  const blockedPoolIds = new Set(blockedPools.map(id => String(id).toLowerCase()))
  // Pools that cannot execute are left out of the graph itself, not only filtered from the result:
  // the search keeps a few paths per token, and paths through them would take those places.
  const graph = buildGraph(pools.filter(desc =>
    !blockedPoolIds.has(String(desc.id ?? desc.address).toLowerCase()) &&
    ![desc.node0, desc.node1].some(node => node !== inNode && node !== outNode && isTaxed(node))), states)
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
        for (const path of enumeratePaths(graph, inNode, outNode, amount, TOP_PATHS, { stateOf })) byKey.set(pathKey(path), path)
      }
      found = [...byKey.values()]
      const t1 = Date.now()
      const work = await pricePaths(found)
      debug(`${label} round ${round}: ${found.length} candidates (${t1 - t0}ms), ${work.priced} pools to price, ${work.widened} to widen (${Date.now() - t1}ms)`)
      if (!work.priced && !work.widened) break
      if (enough && found.some(path => usable(path) && simulatePath(path, amountIn, edge => edge.full)?.amountOut >= enough)) break
    }
    return found
  }
  // Only exactly priced paths that aren't blocked go on to the split.
  const usable = path => path.hops.every(hop => hop.edge.priced && !hop.edge.dead &&
      !blockedPoolIds.has(String(hop.edge.desc.id ?? hop.edge.desc.address).toLowerCase())) &&
    !path.nodes.slice(1, -1).some(isTaxed) &&
    !blocked.has(routeExecutionKey(toRoute({ path, amountIn, amountOut: 1n }, amountIn, tokenOut)))
  // Tokens a path only passes through must arrive whole. Ones not checked yet are checked from the
  // pool that hands them on (once per token, then cached); the app's own tokens are not.
  const appTokens = new Set(coreTokens())
  const screenTransit = (paths, timeoutMs) => probeTransferTax(paths.flatMap(path =>
    path.nodes.slice(1, -1).flatMap((node, i) => {
      if (appTokens.has(node)) return []
      const { desc } = path.hops[i].edge
      return [{ token: node, holder: String(desc.address ?? '').toLowerCase(), v4: desc.kind === 'v4' }]
    })), timeoutMs)

  const exact = new Map()
  const firstFound = await search([amountIn, amountIn / 8n].filter(amount => amount > 0n), 'first', REFINE_ROUNDS)
  // The last round may still have turned up pools nobody had read: ranked by their price alone, a
  // nearly empty one looks best until it is read, and on testnet each round can find more of them.
  // USDC → LINK ended with 95 paths that could not fill, the good ones of earlier rounds pushed
  // out, and the quoter engine answered with a third of LI.FI's price. So the pools read so far are
  // searched once more by themselves, down to the size of one slice.
  const fillStart = Date.now()
  const filling = [amountIn, amountIn / 8n, amountIn / BigInt(SPLIT_CHUNKS)].filter(amount => amount > 0n)
    .flatMap(amount => enumeratePaths(graph, inNode, outNode, amount, TOP_PATHS, { filling: true }))
  debug(`filling: ${filling.length} paths (${Date.now() - fillStart}ms)`)
  firstFound.push(...filling)
  await screenTransit(firstFound.filter(usable), TAX_PROBE_TIMEOUT_MS)
  for (const path of firstFound) {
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
  for (let pass = 0; !quick && split && slice > 0n && pass < MARGIN_PASSES; pass++) {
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
    const unseen = searched.filter(path => !exact.has(pathKey(path)) && usable(path))
    await screenTransit(unseen, Math.max(0, marginEnd - Date.now()))
    const fresh = unseen.filter(usable)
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
  debug(`${routes.length} routes, out ${totalAmountOut} (${Date.now() - startedAt}ms)`, routes.map(r => `${r.percent}% ${r.label}`).join(' | '))
  // Price impact is measured against the routes' own pools at their current price, pool fees
  // taken. On testnet a thin pool can be priced far from every other pool: 1 USDC → LINK was shown
  // losing 99.63% against one while paying more than any other route, and selling the LINK back
  // returned 41 USDC. So a high figure is checked against what the output sells back for at the
  // same size: the reference is never more than the output that resale implies. Where pools agree
  // the resale returns less than the input, that bound sits above the pools' price, and the figure
  // stands.
  const spotAmountOut = routes.reduce((sum, route) => sum + route.spotOut, 0)
  let referenceAmountOut = spotAmountOut
  if (resaleCheck && spotAmountOut > 0 && 1 - Number(totalAmountOut) / spotAmountOut > RESALE_CHECK_IMPACT) {
    const resale = await withDeadline(
      findLocalRoutes(tokenOut, tokenIn, totalAmountOut.toString(), {
        resaleCheck: false,
        quick: true,
        enough: amountIn,
      }), RESALE_CHECK_MS, null)
    const back = resale ? Number(resale.totalAmountOut) : 0
    if (back > 0) referenceAmountOut = Math.min(spotAmountOut, (Number(totalAmountOut) * Number(amountIn)) / back)
    debug(`resale: ${totalAmountOut} back to ${back || 'none'} (input ${amountIn}), reference ${spotAmountOut} -> ${referenceAmountOut}`)
  }
  const priceImpact = referenceAmountOut > 0 ? Math.max(0, 1 - Number(totalAmountOut) / referenceAmountOut) : 0
  debug(`impact ${(priceImpact * 100).toFixed(2)}% (pools' price ${(Math.max(0, 1 - Number(totalAmountOut) / spotAmountOut) * 100).toFixed(2)}%)`)
  return { routes, totalAmountOut, totalAmountIn: amountIn.toString(), priceImpact, referenceAmountOut, splitMode: 'local' }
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
