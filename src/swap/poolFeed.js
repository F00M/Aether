// Global pool feed — every V4 pool, every V2 and V3 pool created inside the lookback window, and the
// older V2 and V3 pools a route can cross, in one index shared by every token and every quote.
//
// Why this exists next to poolIndex's per-token scans: those can't see the ETH/WETH side. WETH
// pairs with nearly everything, so its per-token scan is thousands of logs and was skipped — which
// meant transit ranking never knew whether a USDC neighbour could actually reach ETH, and a V4 pool
// with an unusual fee (86%, 11%, 0.9%…) was only visible when its OTHER token happened to be an
// endpoint. Measured live: the ETH/zkLTC 86% pool that paid 16,361 USDC for 0.001 WETH was
// invisible to WETH→USDC for exactly these reasons. One UNFILTERED list answers both: the
// server hands it over whole, and it is then kept current with one getLogs per protocol per refresh.
//
// Same contract as poolIndex: the feed only NOMINATES pools and corridors. Every price still comes
// from the quoter / execute() simulation, so a stale feed can hide a route but never
// invent one. An empty or partial one hides nearly all of them, so it is never handed out.
import { ETH_ADDRESS, POOL_FACTORY, POOL_MANAGER, V2_FACTORY, WETH } from './quoteConfig'
import { fetchRawLogs, getLatestBlockNumber } from './quoteProviders'
import {
  TOPIC_V2_PAIR_CREATED, TOPIC_V3_POOL_CREATED, TOPIC_V4_INITIALIZE,
  decodeStored, emptyRaw, encodeStored, mergeRows, rowKey, v2Row, v3Row, v4Row,
} from './poolFeedRows'
import { fetchServerFeed } from './poolSnapshot'

const FEED_STORE_KEY = 'aether_pool_feed_v1'
// An endpoint that serves wide getLogs ranges can SILENTLY truncate a response once it
// would exceed ~10k logs — a full-history V4 scan came back with 8 logs instead of 8k+, no error.
// 200k blocks is ~1.7k V4 logs today, far from that cliff; a window that still comes back large is
// split again rather than trusted.
const FEED_WINDOW = 200_000n
const FEED_SUSPECT_LOGS = 5_000
const FEED_MIN_WINDOW = 10_000n
// Sepolia makes a block every ~12s; refreshing faster only re-asks for blocks that don't exist.
const FEED_REFRESH_MS = 15_000
// With no list at all there is nothing to search, so the server is asked again sooner than that.
const FEED_RETRY_MS = 3_000
// How far (in blocks, ~1h) the stored copy may trail the in-memory one before it is rewritten when
// no pool was added in between.
const FEED_PERSIST_GAP = 300
// A stored copy further behind than this (~17h) is not caught up block by block: many endpoints
// only serve narrow log ranges, so a long gap could take minutes or never finish. The server's copy
// (src/app/api/pool-snapshot/feed) is taken instead and only the last few blocks are read here. A
// browser with no copy at all waits for the server's: reading five million blocks itself took 3,200
// calls that nearly every endpoint refused, and the empty list it was left with priced 10 USDC at
// 0.0002 ETH instead of 0.0079.
const SERVER_FEED_GAP = 5_000n
// "Recent" = created inside roughly the last week. Fresh pools are where Sepolia mispricing lives
// (nobody has arbitraged them yet), so transit ranking reserves room for them.
export const FEED_RECENT_BLOCKS = 50_000n

const lower = address => address.toLowerCase()
// V4 pools are ETH-native; V2/V3 pair against WETH. One graph node for both.
const graphNode = address => (lower(address) === ETH_ADDRESS ? lower(WETH) : lower(address))

// ------------------------------------------------------------------ persistence

// In memory, rows are compact arrays of lowercase addresses (see poolFeedRows.js); the stored
// copy uses the shared address table.
function loadRaw() {
  try {
    const text = globalThis.localStorage?.getItem(FEED_STORE_KEY)
    return (text && decodeStored(JSON.parse(text))) || emptyRaw()
  } catch {
    return emptyRaw()
  }
}

function persistRaw(raw) {
  try {
    globalThis.localStorage?.setItem(FEED_STORE_KEY, JSON.stringify(encodeStored(raw)))
  } catch { /* quota/unavailable — the in-memory copy still serves this session */ }
}

// ------------------------------------------------------------------ indexes

// Indexing ~17k pools and merging as many logs is done a slice at a time, with the browser free to
// paint in between. A slice is a stretch of time, not a row count: a slow phone gets more pauses.
// The clock is looked at every STEP_ROWS rows.
const SLICE_MS = 8
const STEP_ROWS = 256

// The index is built by a generator that steps out every STEP_ROWS rows; whoever drives it decides
// when to pause.
function* indexRows(raw) {
  let indexed = 0
  const v4ByCurrency = new Map()   // currency (0x0 kept as ETH) -> V4 pool objects
  const edges = new Map()          // graph node -> Map(neighbor -> { v2, v3, v4, last })
  const v3ByPair = new Map()       // 'a-b' (sorted) -> [{ fee, pool, block }]
  const v2ByPair = new Map()       // 'a-b' (sorted) -> { pair, block }

  const addEdge = (a, b, slot, block) => {
    const na = graphNode(a)
    const nb = graphNode(b)
    if (na === nb) return
    for (const [from, to] of [[na, nb], [nb, na]]) {
      let map = edges.get(from)
      if (!map) edges.set(from, (map = new Map()))
      const entry = map.get(to) ?? { v2: 0, v3: 0, v4: 0, last: 0 }
      entry[slot] += 1
      if (block > entry.last) entry.last = block
      map.set(to, entry)
    }
  }

  for (const [c0, c1, fee, tickSpacing, block] of raw.v4) {
    const pool = {
      // Same id shape as event discovery in quoteProviders, so both sources dedupe to one pool.
      id: `evt_${c0}_${c1}_${fee}_${tickSpacing}`,
      currency0: c0,
      currency1: c1,
      fee,
      tickSpacing,
      hooks: ETH_ADDRESS,
      token0IsEth: c0 === ETH_ADDRESS,
      createdAt: block,
    }
    for (const currency of [c0, c1]) {
      const list = v4ByCurrency.get(currency)
      if (list) list.push(pool)
      else v4ByCurrency.set(currency, [pool])
    }
    addEdge(c0, c1, 'v4', block)
    if (++indexed % STEP_ROWS === 0) yield
  }

  for (const [t0, t1, fee, pool, block] of raw.v3) {
    const key = pairKey(t0, t1)
    const list = v3ByPair.get(key)
    const row = { fee, pool, block }
    if (list) list.push(row)
    else v3ByPair.set(key, [row])
    addEdge(t0, t1, 'v3', block)
    if (++indexed % STEP_ROWS === 0) yield
  }

  for (const [t0, t1, pair, block] of raw.v2) {
    v2ByPair.set(pairKey(t0, t1), { pair, block })
    addEdge(t0, t1, 'v2', block)
    if (++indexed % STEP_ROWS === 0) yield
  }

  return {
    toBlock: raw.to,
    counts: { v4: raw.v4.length, v3: raw.v3.length, v2: raw.v2.length },
    v4ByCurrency,
    edges,
    v3ByPair,
    v2ByPair,
  }
}

async function buildSnapshotInSlices(raw) {
  const steps = indexRows(raw)
  let since = performance.now()
  let step = steps.next()
  while (!step.done) {
    if (performance.now() - since >= SLICE_MS) {
      await breathe()
      since = performance.now()
    }
    step = steps.next()
  }
  return step.value
}

const pairKey = (a, b) => {
  const [x, y] = [graphNode(a), graphNode(b)].sort()
  return `${x}-${y}`
}

// ------------------------------------------------------------------ scanning

// Windowed scan that refuses to trust a suspiciously full window (see FEED_SUSPECT_LOGS).
async function scanRange(address, topic0, fromBlock, toBlock) {
  if (fromBlock > toBlock) return { logs: [], complete: true }
  const windows = []
  for (let from = fromBlock; from <= toBlock; from += FEED_WINDOW) {
    const to = from + FEED_WINDOW - 1n < toBlock ? from + FEED_WINDOW - 1n : toBlock
    windows.push([from, to])
  }
  const parts = await Promise.all(windows.map(([from, to]) => scanWindow(address, topic0, from, to)))
  return { logs: parts.flatMap(p => p.logs), complete: parts.every(p => p.complete) }
}

async function scanWindow(address, topic0, fromBlock, toBlock) {
  const result = await fetchRawLogs({ address, topic0, fromBlock, toBlock })
  const span = toBlock - fromBlock
  if (result.logs.length < FEED_SUSPECT_LOGS || span <= FEED_MIN_WINDOW) return result
  const mid = fromBlock + span / 2n
  const [left, right] = await Promise.all([
    scanWindow(address, topic0, fromBlock, mid),
    scanWindow(address, topic0, mid + 1n, toBlock),
  ])
  return { logs: [...left.logs, ...right.logs], complete: left.complete && right.complete }
}

// What is already in the feed, so a re-scanned range adds nothing twice. Built once from the stored
// rows and then kept in step — rebuilding three sets over ~17k rows on every 15s refresh was part
// of a main-thread hitch that came back with each quote.
let seen = null

function seenRows() {
  if (!seen) {
    seen = {
      v4: new Set(raw.v4.map(rowKey.v4)),
      v3: new Set(raw.v3.map(row => row[3])),
      v2: new Set(raw.v2.map(row => row[2])),
    }
  }
  return seen
}

/**
 * Adds the pools these logs announce that the feed doesn't have yet; resolves to how many were new.
 * A long gap can bring thousands of logs, so it pauses between slices like the index build does.
 */
async function mergeLogs({ v4Logs, v3Logs, v2Logs }) {
  const known = seenRows()
  let added = 0
  let read = 0
  let since = performance.now()
  const take = async (logs, toRow, keyOf, rows, set) => {
    for (const log of logs) {
      if (++read % STEP_ROWS === 0 && performance.now() - since >= SLICE_MS) {
        await breathe()
        since = performance.now()
      }
      const row = toRow(log)
      if (!row) continue
      const key = keyOf(row)
      if (set.has(key)) continue
      set.add(key)
      rows.push(row)
      added++
    }
  }
  await take(v4Logs, v4Row, rowKey.v4, raw.v4, known.v4)
  await take(v3Logs, v3Row, row => row[3], raw.v3, known.v3)
  await take(v2Logs, v2Row, row => row[2], raw.v2, known.v2)
  return added
}

// ------------------------------------------------------------------ state

// The stored copy is ~1.4MB of JSON holding ~17k pools. It is read once the page has settled (see
// the end of this file) or on first use, whichever comes first, and indexed in slices: done in one
// go on the first quote, it held the page for ~80ms right as the user started typing.
let raw = null
let snapshot = null
let indexing = null   // the stored copy being indexed; null once `snapshot` holds it
let persistedTo = 0
let inflight = null
let lastRefreshAt = 0
let caughtUpAt = 0   // when the feed was last known to reach the newest block
let askedForOld = false   // the server's feed was asked for on this page

function ensureLoaded() {
  if (raw) return
  raw = loadRaw()
  persistedTo = raw.to
  if (raw.to > 0) {
    indexing = buildSnapshotInSlices(raw)
      .then(built => { snapshot = built })
      .finally(() => { indexing = null })
  }
}

// Lets the browser paint and take input between the heavy steps of a refresh.
const breathe = () => new Promise(resolve => setTimeout(resolve, 0))

/**
 * Resolves once the stored copy, if there is one, can be read through poolFeedSnapshot(). A
 * fraction of a second at most — unlike loadPoolFeed, this never waits on the network.
 */
export function poolFeedReady() {
  ensureLoaded()
  return indexing ?? Promise.resolve()
}

async function refreshFeed() {
  ensureLoaded()
  // New rows are merged into the same arrays the index is being built from: let it finish first.
  if (indexing) await indexing
  const startedAt = Date.now()
  const first = raw.to === 0
  if (first) {
    askedForOld = true
    await adoptServerFeed()
    if (raw.to === 0) {
      lastRefreshAt = Date.now() - FEED_REFRESH_MS + FEED_RETRY_MS
      return null
    }
  }
  const latest = await getLatestBlockNumber()
  if (latest === 0n) return snapshot
  // A copy without the older V2/V3 pools (stored before the server listed them) takes the server's
  // too, asked for once per page.
  const missingOld = !raw.full && !askedForOld
  if (!first && (missingOld || latest - BigInt(raw.to) > SERVER_FEED_GAP)) {
    askedForOld = true
    await adoptServerFeed()
  }
  const fromBlock = BigInt(raw.to) + 1n
  if (fromBlock > latest) {
    caughtUpAt = startedAt
    return snapshot
  }

  const [v4, v3, v2] = await Promise.all([
    scanRange(POOL_MANAGER, TOPIC_V4_INITIALIZE, fromBlock, latest),
    scanRange(POOL_FACTORY, TOPIC_V3_POOL_CREATED, fromBlock, latest),
    scanRange(V2_FACTORY, TOPIC_V2_PAIR_CREATED, fromBlock, latest),
  ])

  // Partial logs are still merged (dedupe makes a later re-scan of the same range harmless), but
  // the watermark only advances on a COMPLETE scan so a dropped window is re-read next refresh
  // instead of becoming a permanent hole.
  const added = await mergeLogs({ v4Logs: v4.logs, v3Logs: v3.logs, v2Logs: v2.logs })
  const complete = v4.complete && v3.complete && v2.complete
  if (complete) {
    raw.to = Number(latest)
    caughtUpAt = startedAt
  }

  // Nearly every refresh finds no new pool. Re-indexing ~17k pools and rewriting the stored copy
  // for those was a 100ms+ hitch every 15s while a quote was on screen; now the watermark just
  // moves, and the stored copy follows only once it has fallen far enough behind to matter (a
  // reload re-reads the gap in a single small getLogs).
  if (added > 0 || !snapshot) {
    await breathe()
    snapshot = await buildSnapshotInSlices(raw)
  } else if (snapshot.toBlock !== raw.to) {
    snapshot = { ...snapshot, toBlock: raw.to }
  }
  if (complete && (added > 0 || raw.to - persistedTo >= FEED_PERSIST_GAP)) {
    await breathe()
    persistRaw(raw)
    persistedTo = raw.to
  }

  if (globalThis.__AETHER_DEBUG) {
    console.log(`[dbg] pool feed: ${v4.logs.length} v4 / ${v3.logs.length} v3 / ${v2.logs.length} v2 logs, +${added} pools`,
      `from ${fromBlock} → ${latest}`, complete ? 'complete' : 'PARTIAL', snapshot.counts)
  }
  return snapshot
}

/** Takes the server's copy when it is ahead or has older pools, keeping any pool only this copy has. */
async function adoptServerFeed() {
  const served = decodeStored(await fetchServerFeed())
  if (!served || (served.to <= raw.to && (raw.full || !served.full))) return
  mergeRows(served, raw)
  // Each copy is complete up to its own block, so together they are up to the later one.
  served.to = Math.max(served.to, raw.to)
  raw = served
  seen = null
  snapshot = await buildSnapshotInSlices(raw)
  persistRaw(raw)
  persistedTo = raw.to
}

// The fallback is read when the deadline passes, so a snapshot that landed in the meantime (the
// server's copy, before the last blocks are read) is what comes back.
function withDeadline(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(fallback),
    new Promise(resolve => setTimeout(() => resolve(fallback()), ms)),
  ])
}

/**
 * Brings the feed up to date (throttled, in-flight deduped) and returns the freshest snapshot the
 * deadline allows. Past the deadline the previous snapshot (or null on a cold first load) comes
 * back while the scan keeps running and lands for the next quote. A caller that can do without the
 * pools of the last `maxAgeMs` gets a feed that recent at once, and the scan runs behind it. An older
 * one comes back after `staleWaitMs`; only a caller with no feed at all waits out `timeoutMs`.
 */
export function loadPoolFeed({ timeoutMs = 8_000, maxAgeMs = 0, staleWaitMs = timeoutMs } = {}) {
  ensureLoaded()
  const now = Date.now()
  if (!inflight && now - lastRefreshAt >= FEED_REFRESH_MS) {
    lastRefreshAt = now
    inflight = refreshFeed()
      .catch(() => snapshot)
      .finally(() => { inflight = null })
  }
  if (snapshot && now - caughtUpAt < maxAgeMs) return Promise.resolve(snapshot)
  if (!inflight) return indexing ? withDeadline(indexing.then(() => snapshot), timeoutMs, () => snapshot) : Promise.resolve(snapshot)
  const scan = inflight
  const wait = Math.min(staleWaitMs, timeoutMs)
  return withDeadline(scan, wait, () => snapshot)
    .then(feed => feed ?? withDeadline(scan, timeoutMs - wait, () => snapshot))
}

/**
 * Latest built snapshot, synchronously — null until the first scan exists or the stored copy is
 * indexed (await poolFeedReady() to be sure of the latter).
 */
export function poolFeedSnapshot() {
  ensureLoaded()
  return snapshot
}

// ------------------------------------------------------------------ queries

const WETH_KEY = lower(WETH)
const wethV4Lists = new WeakMap()   // an index's v4ByCurrency -> WETH's own pools + the native-ETH ones

/** Every no-hook V4 pool touching `currency`; WETH also returns the native-ETH pools it can use. */
export function feedV4PoolsFor(feed, currency) {
  if (!feed) return []
  const key = lower(currency)
  const direct = feed.v4ByCurrency.get(key) ?? []
  if (key !== WETH_KEY) return direct
  // WETH's list is ~10k pools and a screen asks for it once per candidate: joined once per index.
  let joined = wethV4Lists.get(feed.v4ByCurrency)
  if (!joined) wethV4Lists.set(feed.v4ByCurrency, (joined = [...direct, ...(feed.v4ByCurrency.get(ETH_ADDRESS) ?? [])]))
  return joined
}

/**
 * No-hook V4 pools between two EXACT currencies (native ETH and WETH are different V4 currencies,
 * so nothing is folded here). Enumerates from the non-ETH side — ETH touches most V4 pools.
 */
export function feedV4PoolsBetween(feed, currencyA, currencyB) {
  if (!feed) return []
  const a = lower(currencyA)
  const b = lower(currencyB)
  if (a === b) return []
  const list = feed.v4ByCurrency.get(a === ETH_ADDRESS ? b : a) ?? []
  const other = a === ETH_ADDRESS ? a : b
  return list.filter(pool => pool.currency0 === other || pool.currency1 === other)
}

/** Graph neighbours of a token (ETH folded into WETH): Map(neighbor -> { v2, v3, v4, last }). */
export function feedNeighbors(feed, address) {
  if (!feed) return new Map()
  return feed.edges.get(graphNode(address)) ?? new Map()
}

export function feedV3Pools(feed, a, b) {
  return feed?.v3ByPair.get(pairKey(a, b)) ?? []
}

export function feedV2Pair(feed, a, b) {
  return feed?.v2ByPair.get(pairKey(a, b)) ?? null
}

// ------------------------------------------------------------------ warm-up

// A returning visitor's stored pools are read and indexed once the page is idle, so they are
// usually ready before the first amount is typed.
if (typeof window !== 'undefined') {
  const warm = () => { try { ensureLoaded() } catch { /* storage unavailable — first use retries */ } }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(warm, { timeout: 3_000 })
  else setTimeout(warm, 1_500)
}
