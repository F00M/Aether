// The pool snapshot a browser starts from (src/app/api/pool-snapshot): the pool feed — every pool
// created on V2, V3 and V4, the same one the router keeps in the browser — and the state of each
// pool in it.
//
// Why on the server: building the feed is eth_getLogs over five million blocks, which most RPC
// plans refuse (they allow 10 to 50,000 blocks per call), and screening reads ~17k pools. A new
// browser did both through the proxy: 40s or more, often never finishing. Here the feed starts from
// a copy shipped with the app (src/data/pool-feed.json) and only the blocks since are read, with
// each endpoint's range limit learned from its own error; states take ~60 large calls. The routes
// put both behind the CDN, and this module keeps them in memory between requests.
//
// Server-only: it calls the RPC upstreams directly, with their keys.
import baseFeed from '../data/pool-feed.json'
import { decodeStored, emptyRaw, encodeStored, mergeRows, TOPIC_V2_PAIR_CREATED, TOPIC_V3_POOL_CREATED, TOPIC_V4_INITIALIZE, v2Row, v3Row, v4Row } from '../swap/poolFeedRows'
import { coreTokens, lookupPairs, pairsAmong } from '../swap/corePairs'
import { firstAnswer } from '../swap/firstAnswer'
import { readPools } from '../swap/poolReader'
import { encodeState, readCalls, readPoolStates, shortKey, v4PoolId } from '../swap/poolReads'
import { POOL_FACTORY, POOL_MANAGER, V2_FACTORY } from '../swap/quoteConfig'
import { encodeV4Pools, listedV4Keys, readV4Pools } from '../swap/v4Pools'
import { serverRpcUrls } from './rpc-upstreams'

const CALL_TIMEOUT_MS = 12_000
// One that hasn't answered by now gets company (see swap/firstAnswer.js).
const HEDGE_MS = 1_000
// An endpoint that failed sits out this long, unless nothing else is left.
const COOLDOWN_MS = 60_000
// The feed is caught up at most this often; Sepolia makes a block every ~12s.
const FEED_REFRESH_MS = 15_000
// States are re-read at most this often per server instance (the CDN holds them a little longer),
// and a read up to STATES_STALE_MS old is still served while the next one runs. The browser
// screens with state up to five minutes old and prices with its own fresh reads.
const STATES_REFRESH_MS = 10_000
const STATES_STALE_MS = 240_000
// A range is split into at most this many calls for one endpoint; one that needs more (a 10-block
// plan against a week of blocks) is skipped for another.
const MAX_LOG_PARTS = 40
const LOG_CONCURRENCY = 4
// A wide window that comes back this full may have been cut short by the endpoint: split it.
const SUSPECT_LOGS = 5_000
const MIN_SPLIT_SPAN = 10_000n

// ------------------------------------------------------------------ RPC

const cooldown = new Map()   // url -> time it may be used again
let rotation = 0

function endpoints() {
  const urls = serverRpcUrls(process.env)
  const now = Date.now()
  const start = rotation++ % urls.length
  const ordered = urls.map((_, i) => urls[(start + i) % urls.length])
  return [...ordered.filter(url => (cooldown.get(url) ?? 0) <= now), ...ordered.filter(url => (cooldown.get(url) ?? 0) > now)]
}

class RpcError extends Error {}

async function post(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  })
  if (!response.ok) {
    // Some endpoints refuse a wide log range with an HTTP error rather than a JSON-RPC one.
    const text = await response.text().catch(() => '')
    throw declaredLimit(text) !== null ? new RpcError(text) : new Error(`HTTP ${response.status}`)
  }
  const body = await response.json()
  if (body?.error) throw new RpcError(String(body.error.message ?? 'rpc error'))
  return body?.result
}

/** One call, tried on each endpoint in turn until one answers. */
export const rpc = (method, params) => firstAnswer(endpoints(), async url => {
  try {
    return await post(url, method, params)
  } catch (error) {
    cooldown.set(url, Date.now() + COOLDOWN_MS)
    throw error
  }
}, { hedgeMs: HEDGE_MS })

const ethCall = (to, data) => rpc('eth_call', [{ to, data }, 'latest'])

// ------------------------------------------------------------------ logs

const logLimit = new Map()   // url -> widest range (blocks) it has said it serves
const logServed = new Map()  // url -> widest range it has served without naming a limit

// Range refusals name the limit as their last number: "up to a 10 block range", "maximum allowed is
// 500 blocks", "range 199999 exceeds limit of 10000", "maximum block range: 50000".
function declaredLimit(message) {
  if (!/block|range/i.test(message)) return null
  const numbers = message.match(/\d[\d,]*/g)
  if (!numbers) return null
  const limit = BigInt(numbers[numbers.length - 1].replace(/,/g, ''))
  return limit > 0n ? limit : null
}

async function inBatches(items, size, run) {
  const out = []
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(run)))
  return out
}

async function logsOn(url, filter, from, to) {
  const span = to - from + 1n
  const limit = logLimit.get(url)
  if (limit !== undefined && span > limit) {
    const parts = (span + limit - 1n) / limit
    if (parts > BigInt(MAX_LOG_PARTS)) throw new Error('range too wide for this endpoint')
    const ranges = []
    for (let start = from; start <= to; start += limit) ranges.push([start, start + limit - 1n < to ? start + limit - 1n : to])
    return (await inBatches(ranges, LOG_CONCURRENCY, ([a, b]) => logsOn(url, filter, a, b))).flat()
  }
  let logs
  try {
    logs = await post(url, 'eth_getLogs', [{ ...filter, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }])
  } catch (error) {
    const declared = error instanceof RpcError ? declaredLimit(error.message) : null
    if (declared !== null && declared < span) {
      logLimit.set(url, declared)
      return logsOn(url, filter, from, to)
    }
    throw error
  }
  if (!Array.isArray(logs)) throw new Error('getLogs answered no list')
  if (span > (logServed.get(url) ?? 0n)) logServed.set(url, span)
  if (logs.length >= SUSPECT_LOGS && span > MIN_SPLIT_SPAN) {
    const mid = from + span / 2n
    return [...await logsOn(url, filter, from, mid), ...await logsOn(url, filter, mid + 1n, to)]
  }
  return logs
}

/** Every log of `filter` in [from, to], from the first endpoint that can serve the whole range. */
export async function getLogs(filter, from, to) {
  // Endpoints known to serve the widest ranges first, then the unknown ones.
  const urls = endpoints().sort((a, b) => {
    const la = logLimit.get(a) ?? logServed.get(a) ?? 0n
    const lb = logLimit.get(b) ?? logServed.get(b) ?? 0n
    return la === lb ? 0 : la > lb ? -1 : 1
  })
  let lastError = new Error('no endpoint')
  for (const url of urls) {
    try {
      return await logsOn(url, filter, from, to)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

// ------------------------------------------------------------------ feed

const SOURCES = [
  { kind: 'v4', filter: { address: POOL_MANAGER, topics: [TOPIC_V4_INITIALIZE] }, toRow: v4Row },
  { kind: 'v3', filter: { address: POOL_FACTORY, topics: [TOPIC_V3_POOL_CREATED] }, toRow: v3Row },
  { kind: 'v2', filter: { address: V2_FACTORY, topics: [TOPIC_V2_PAIR_CREATED] }, toRow: v2Row },
]

let feed = null          // rows, complete up to feed.to
let feedCheckedAt = 0
let feedInflight = null

async function catchUpFeed() {
  feed ??= decodeStored(baseFeed) ?? emptyRaw()
  let latest
  try {
    latest = BigInt(await rpc('eth_blockNumber', []))
  } catch {
    feedCheckedAt = Date.now()
    return feed                     // no endpoint answered: the copy so far still serves
  }
  const from = BigInt(feed.to) + 1n
  if (from <= latest) {
    const results = await Promise.all(SOURCES.map(source =>
      getLogs(source.filter, from, latest).then(logs => ({ source, logs })).catch(() => null)))
    const delta = emptyRaw()
    for (const result of results) {
      if (!result) continue
      for (const log of result.logs) {
        const row = result.source.toRow(log)
        if (row) delta[result.source.kind].push(row)
      }
    }
    mergeRows(feed, delta)
    // Only a complete read moves the watermark: a source that failed is read again next time,
    // and a range read twice adds nothing twice.
    if (results.every(Boolean)) feed.to = Number(latest)
  }
  feedCheckedAt = Date.now()
  return feed
}

/** The feed, caught up to the chain at most every FEED_REFRESH_MS. */
export async function poolFeed() {
  if (feed && Date.now() - feedCheckedAt < FEED_REFRESH_MS) return feed
  feedInflight ??= catchUpFeed().finally(() => { feedInflight = null })
  return feedInflight
}

/** The feed in the stored shape the browser keeps (see poolFeedRows.js). */
export async function poolFeedPayload() {
  return encodeStored(await poolFeed())
}

// ------------------------------------------------------------------ states

let states = null          // the last complete read
let statesReadAt = 0       // when it finished
let statesInflight = null

// The pools of the feed the router can price: { key, kind, id | address }, worked out once per row
// (a V4 id is a hash, and there are thousands).
const poolOfRow = new WeakMap()
function feedPools(rows) {
  const once = (row, make) => {
    let pool = poolOfRow.get(row)
    if (!pool) poolOfRow.set(row, (pool = make(row)))
    return pool
  }
  return [
    // Fees of 100% and up are dynamic-fee flags, which the router never prices.
    ...rows.v4.filter(row => row[2] < 1_000_000).map(row => once(row, ([currency0, currency1, fee, tickSpacing]) => {
      const id = v4PoolId({ currency0, currency1, fee, tickSpacing })
      return { key: `v4:${id}`, kind: 'v4', id, tickSpacing }
    })),
    ...rows.v3.map(row => once(row, ([, , , pool]) => ({ key: `v3:${pool.toLowerCase()}`, kind: 'v3', address: pool }))),
    ...rows.v2.map(row => once(row, ([, , pair]) => ({ key: `v2:${pair.toLowerCase()}`, kind: 'v2', address: pair }))),
  ]
}

/** [pool, state] of each pool: null for one that cannot trade, undefined where the read failed. */
async function readStates(pools) {
  const answers = await readPools(pools.map(pool => ({ pool })), ({ method, params }) => rpc(method, params))
  const states = new Map(pools.map((pool, i) => [pool, answers[i]?.state]))
  // The longer way for whatever that could not answer.
  const missed = pools.filter((_, i) => !answers[i])
  if (missed.length) {
    const byKind = { v4: [], v3: [], v2: [] }
    for (const pool of missed) byKind[pool.kind].push(pool)
    const read = await readPoolStates(byKind, ethCall)
    for (const kind of ['v4', 'v3', 'v2']) byKind[kind].forEach((pool, i) => states.set(pool, read[kind][i]))
  }
  return [...states]
}

async function readAllStates() {
  const at = Date.now()
  // The pools already listed are read while the feed catches up; the ones that adds come after.
  feed ??= decodeStored(baseFeed) ?? emptyRaw()
  const listed = feedPools(feed)
  const [states, rows] = await Promise.all([readStates(listed), poolFeed()])
  const known = new Set(listed)
  const added = feedPools(rows).filter(pool => !known.has(pool))
  if (added.length) states.push(...await readStates(added))

  const live = []
  const dead = []
  let unread = 0
  for (const [pool, state] of states) {
    if (state === undefined) unread++
    else if (state) live.push(encodeState(pool.key, state))
    else dead.push(shortKey(pool.key))
  }
  return { v: 1, at, block: rows.to, live, dead: dead.join(','), unread }
}

/**
 * Every pool's state (live ones in full, dead ones by short key). A read takes several seconds, so
 * while the last one is under STATES_STALE_MS old it is answered at once and the next read runs
 * behind it: `pending` is that read, for the route to keep alive past the response.
 */
export async function poolStatesPayload() {
  const age = Date.now() - statesReadAt
  if (states && age < STATES_REFRESH_MS) return { payload: states, pending: null }
  statesInflight ??= readAllStates()
    .then(result => {
      // A read where nothing answered is not kept: the next request tries again.
      if (result.live.length) {
        states = result
        statesReadAt = Date.now()
      }
      return result
    })
    .finally(() => { statesInflight = null })
  if (states && age < STATES_STALE_MS) return { payload: states, pending: statesInflight.catch(() => null) }
  return { payload: await statesInflight, pending: null }
}

// ------------------------------------------------------------------ core pairs

// Pools between the listed tokens rarely change, and new ones reach the feed anyway.
const CORE_REFRESH_MS = 60 * 60_000
let core = null
let coreReadAt = 0
let coreInflight = null

/** Factory lookups for every pair among the listed tokens (see swap/corePairs.js), re-read hourly. */
export async function corePairsPayload() {
  if (core && Date.now() - coreReadAt < CORE_REFRESH_MS) return core
  coreInflight ??= lookupPairs(pairsAmong(coreTokens()), calls => readCalls(calls, ethCall))
    .then(pairs => {
      const payload = { v: 1, at: Date.now(), pairs }
      if (Object.keys(pairs).length) {
        core = payload
        coreReadAt = Date.now()
      }
      return payload
    })
    .finally(() => { coreInflight = null })
  return coreInflight
}

// ------------------------------------------------------------------ V4 pools between listed tokens

const V4_POOLS_REFRESH_MS = 30_000
let v4Pools = null
let v4PoolsReadAt = 0
let v4PoolsInflight = null

/**
 * The V4 pools the Pools page lists, with what each holds (see swap/v4Pools.ts). Working that out
 * reads every tick of every pool, far more than a browser should send for one list.
 */
export async function v4PoolsPayload() {
  if (v4Pools && Date.now() - v4PoolsReadAt < V4_POOLS_REFRESH_MS) return v4Pools
  v4PoolsInflight ??= (async () => {
    const at = Date.now()
    const rows = await poolFeed()
    v4Pools = encodeV4Pools(await readV4Pools(listedV4Keys(rows.v4), ethCall), at)
    v4PoolsReadAt = Date.now()
    return v4Pools
  })().finally(() => { v4PoolsInflight = null })
  return v4PoolsInflight
}
