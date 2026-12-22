// Pool-creation logs as compact rows, and the stored shape of a whole feed. Shared by the browser
// feed (poolFeed.js) and the server snapshot (src/lib/pool-snapshot.js), so both read and write
// exactly the same thing.
import { toEventSelector } from 'viem'

import { ETH_ADDRESS } from './quoteConfig'

// V4 is scanned from the PoolManager's deployment (tx 0xdb2321e6…, 2024-12-11), so EVERY no-hook
// pool ever initialized is known whatever its fee — the 1.2M-block window used elsewhere turned
// out to be younger than V4 itself (the standard ETH/USDC pools predate it). A V2/V3 scan of our own
// covers the recent window only; the older pools come with the shipped list, which reads both
// factories in full (scripts/build-pool-feed.mjs).
export const V4_DEPLOY_BLOCK = 7_258_946n
export const FEED_LOOKBACK = 1_200_000n

const V4_INITIALIZE_EVENT = {
  type: 'event', name: 'Initialize',
  inputs: [
    { name: 'id', type: 'bytes32', indexed: true },
    { name: 'currency0', type: 'address', indexed: true },
    { name: 'currency1', type: 'address', indexed: true },
    { name: 'fee', type: 'uint24', indexed: false },
    { name: 'tickSpacing', type: 'int24', indexed: false },
    { name: 'hooks', type: 'address', indexed: false },
    { name: 'sqrtPriceX96', type: 'uint160', indexed: false },
    { name: 'tick', type: 'int24', indexed: false },
  ],
}
const V3_POOL_CREATED_EVENT = {
  type: 'event', name: 'PoolCreated',
  inputs: [
    { name: 'token0', type: 'address', indexed: true },
    { name: 'token1', type: 'address', indexed: true },
    { name: 'fee', type: 'uint24', indexed: true },
    { name: 'tickSpacing', type: 'int24', indexed: false },
    { name: 'pool', type: 'address', indexed: false },
  ],
}
const V2_PAIR_CREATED_EVENT = {
  type: 'event', name: 'PairCreated',
  inputs: [
    { name: 'token0', type: 'address', indexed: true },
    { name: 'token1', type: 'address', indexed: true },
    { name: 'pair', type: 'address', indexed: false },
    { name: 'allPairsLength', type: 'uint256', indexed: false },
  ],
}

// In memory, rows are compact arrays of lowercase addresses:
//   v4: [currency0, currency1, fee, tickSpacing, block]   (no-hook pools only)
//   v3: [token0, token1, fee, pool, block]
//   v2: [token0, token1, pair, block]
// On disk the token columns point into one shared address table — ~17k pools over a few thousand
// tokens, so this keeps the stored copy near a megabyte instead of ~2MB of repeated addresses.
// The server snapshot sends the same shape. `full` says the rows include the V2/V3 pools older than
// the recent window, i.e. that they started from the shipped list.
export function emptyRaw() {
  return { to: 0, full: false, v4: [], v3: [], v2: [] }
}

/** The stored shape ({ to, full, t, v4, v3, v2 } with table indexes) → rows, or null if it isn't one. */
export function decodeStored(stored) {
  const table = stored?.t
  if (!Array.isArray(table) || !Array.isArray(stored.v4) || !Array.isArray(stored.v3) || !Array.isArray(stored.v2)) {
    return null
  }
  return {
    to: Number(stored.to) || 0,
    full: stored.full === true,
    v4: stored.v4.map(([a, b, fee, ts, block]) => [table[a], table[b], fee, ts, block]),
    v3: stored.v3.map(([a, b, fee, pool, block]) => [table[a], table[b], fee, pool, block]),
    v2: stored.v2.map(([a, b, pair, block]) => [table[a], table[b], pair, block]),
  }
}

export function encodeStored(raw) {
  const table = []
  const index = new Map()
  const ref = address => {
    let i = index.get(address)
    if (i === undefined) {
      i = table.length
      table.push(address)
      index.set(address, i)
    }
    return i
  }
  return {
    to: raw.to,
    full: raw.full,
    v4: raw.v4.map(([a, b, fee, ts, block]) => [ref(a), ref(b), fee, ts, block]),
    v3: raw.v3.map(([a, b, fee, pool, block]) => [ref(a), ref(b), fee, pool, block]),
    v2: raw.v2.map(([a, b, pair, block]) => [ref(a), ref(b), pair, block]),
    t: table,
  }
}

// One key per pool, so a range read twice adds nothing twice.
export const rowKey = {
  v4: row => `${row[0]}-${row[1]}-${row[2]}-${row[3]}`,
  v3: row => row[3],
  v2: row => row[2],
}

/** Adds the rows of `from` that `into` lacks; returns how many were added. */
export function mergeRows(into, from) {
  let added = 0
  for (const kind of ['v4', 'v3', 'v2']) {
    const known = new Set(into[kind].map(rowKey[kind]))
    for (const row of from[kind]) {
      const key = rowKey[kind](row)
      if (known.has(key)) continue
      known.add(key)
      into[kind].push(row)
      added++
    }
  }
  return added
}

// The logs are read as raw hex (see fetchRawLogs for why): an indexed address is the low 20 bytes
// of its topic, and each non-indexed field is one 32-byte word of `data`. A log of the wrong shape
// yields null and is skipped, exactly as a failed decode was.
export const TOPIC_V4_INITIALIZE = toEventSelector(V4_INITIALIZE_EVENT)
export const TOPIC_V3_POOL_CREATED = toEventSelector(V3_POOL_CREATED_EVENT)
export const TOPIC_V2_PAIR_CREATED = toEventSelector(V2_PAIR_CREATED_EVENT)

const WORD = 64
const topicAddress = topic => `0x${topic.slice(26)}`.toLowerCase()
const dataWord = (data, index) => data.slice(2 + index * WORD, 2 + (index + 1) * WORD)
const wordAddress = word => `0x${word.slice(24)}`.toLowerCase()
// uint24 / int24 both fit the low four bytes; `| 0` restores the sign of a sign-extended int24.
const wordUint = word => parseInt(word.slice(-8), 16)
const wordInt = word => parseInt(word.slice(-8), 16) | 0
const blockOf = log => parseInt(log.blockNumber ?? '0x0', 16)
const shaped = (log, topics, words) => log?.topics?.length === topics && log.data?.length >= 2 + words * WORD

export function v4Row(log) {
  if (!shaped(log, 4, 5)) return null
  // Only no-hook pools: the swap path settles with hookData '0x' and can't drive arbitrary hooks.
  if (wordAddress(dataWord(log.data, 2)) !== ETH_ADDRESS) return null
  return [topicAddress(log.topics[2]), topicAddress(log.topics[3]), wordUint(dataWord(log.data, 0)), wordInt(dataWord(log.data, 1)), blockOf(log)]
}

export function v3Row(log) {
  if (!shaped(log, 4, 2)) return null
  return [topicAddress(log.topics[1]), topicAddress(log.topics[2]), wordUint(log.topics[3]), wordAddress(dataWord(log.data, 1)), blockOf(log)]
}

export function v2Row(log) {
  if (!shaped(log, 3, 2)) return null
  return [topicAddress(log.topics[1]), topicAddress(log.topics[2]), wordAddress(dataWord(log.data, 0)), blockOf(log)]
}
