// The trades behind a pool's price chart, held on the server (src/app/api/pool-history).
//
// Why on the server: a month of one pool's events spans 216,000 blocks, and hardly any RPC plan serves
// even a quarter of that in one call. A browser that asked for itself went from endpoint to endpoint
// until one did. Here a pool is read once, in pieces as wide as an endpoint allows (see
// getLogs), and from then on only the blocks since.
//
// Server-only: it calls the RPC upstreams directly, with their keys.
import { POOL_MANAGER } from '../swap/quoteConfig'
import { BLOCKS_PER_DAY, HISTORY_DAYS, SWAP_TOPIC, swapRows, V2_SYNC_TOPIC } from '../swap/swapEvents'
import { getLogs, rpc } from './pool-snapshot'

const REACH = BigInt(HISTORY_DAYS) * BLOCKS_PER_DAY
const REFRESH_MS = 10_000
// Read again every time: an endpoint a few blocks behind leaves out what it has not seen yet.
const OVERLAP = 6n
// The busiest pool has some seven thousand trades in a month.
const MAX_POOLS = 60

const hex = value => `0x${value.toString(16)}`
const max = (a, b) => (a > b ? a : b)

async function timeAt(block) {
  const found = await rpc('eth_getBlockByNumber', [hex(block), false])
  if (!found?.timestamp) throw new Error('no such block')
  return parseInt(found.timestamp, 16)
}

const filterOf = id =>
  id.length === 66
    ? { address: POOL_MANAGER, topics: [SWAP_TOPIC.v4, id] }
    : { address: id, topics: [[SWAP_TOPIC.v2, V2_SYNC_TOPIC, SWAP_TOPIC.v3]] }

const held = new Map()       // pool id -> { from, to, fromTime, toTime, rows, readAt }, least recently used first
const inflight = new Map()   // pool id -> the read that is running

async function readOn(id) {
  const known = held.get(id)
  const head = BigInt(await rpc('eth_blockNumber', []))
  const filter = filterOf(id)
  if (!known) {
    const first = max(head - REACH, 0n)
    const [logs, fromTime, toTime] = await Promise.all([getLogs(filter, first, head), timeAt(first), timeAt(head)])
    return { from: first, to: head, fromTime, toTime, rows: swapRows(logs), readAt: Date.now() }
  }
  if (head <= known.to) return { ...known, readAt: Date.now() }
  const [logs, toTime] = await Promise.all([getLogs(filter, max(known.to - OVERLAP + 1n, known.from), head), timeAt(head)])
  const rows = new Map([...known.rows, ...swapRows(logs)].map(row => [`${row[0]}-${row[1]}`, row]))
  return cutTo({ ...known, to: head, toTime, rows: [...rows.values()], readAt: Date.now() }, max(head - REACH, 0n))
}

/** What is known from block `first` on. Blocks come evenly enough to place the first one in time. */
function cutTo(entry, first) {
  if (first <= entry.from) return entry
  const share = Number(first - entry.from) / Number(entry.to - entry.from)
  return { ...entry, from: first, fromTime: Math.round(entry.fromTime + (entry.toTime - entry.fromTime) * share), rows: entry.rows.filter(row => row[0] >= first) }
}

/** A pool's trades over the last HISTORY_DAYS, at most REFRESH_MS old: { v, from, to, fromTime, toTime, rows }. */
export async function poolHistoryPayload(id) {
  let entry = held.get(id)
  if (!entry || Date.now() - entry.readAt >= REFRESH_MS) {
    // One read of a pool at a time.
    if (!inflight.has(id)) {
      const read = readOn(id)
        .then(found => {
          held.delete(id)
          held.set(id, found)
          while (held.size > MAX_POOLS) held.delete(held.keys().next().value)
          return found
        })
        .finally(() => inflight.delete(id))
      inflight.set(id, read)
    }
    entry = await inflight.get(id)
  }
  const { from, to, fromTime, toTime, rows } = entry
  return { v: 1, from: Number(from), to: Number(to), fromTime, toTime, rows: [...rows].sort((a, b) => a[0] - b[0] || a[1] - b[1]) }
}
