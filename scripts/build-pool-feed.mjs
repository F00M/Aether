#!/usr/bin/env node
// Rebuilds src/data/pool-feed.json, the pool list every browser starts from — `npm run pools:feed`.
//
// The app only reads the blocks since this file (src/lib/pool-snapshot.js, src/swap/poolFeed.js),
// so a pool missing here stays unknown for good. V3 and V2 used to be listed for the last 1.2M
// blocks only: the older pools LI.FI routes through were absent, and 5 USDC → ETH paid a fifth of
// what it could. Both factories are now read from their deployment.
//
// Most old V3 and V2 pools are abandoned test pools, and all of them together would not fit in the
// browser's storage. Outside the recent window a pool is listed only while it holds liquidity and
// leads on from both of its tokens, so a route can cross it. The factories are read in full each
// run, so an old pool that is funded again returns on the next one.
//
// Endpoints come from .env.local, as in rpc-health.mjs, and are never printed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The app's modules import each other without extensions, which its bundler resolves and Node
// does not.
registerHooks({
  resolve(specifier, context, next) {
    if (/^\.{1,2}\//.test(specifier) && !/\.\w+$/.test(specifier)) {
      for (const extension of ['.js', '.ts']) {
        const url = new URL(specifier + extension, context.parentURL)
        if (existsSync(fileURLToPath(url))) return next(url.href, context)
      }
    }
    return next(specifier, context)
  },
})

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FEED_PATH = join(ROOT, 'src', 'data', 'pool-feed.json')

const { serverRpcUrls } = await import('../src/lib/rpc-upstreams.js')
const { PUBLIC_FALLBACKS } = await import('../src/swap/rpcEndpoints.js')
const { ETH_ADDRESS, POOL_FACTORY, POOL_MANAGER, V2_FACTORY, WETH } = await import('../src/swap/quoteConfig.js')
const { readPoolStates } = await import('../src/swap/poolReads.js')
const {
  FEED_LOOKBACK, TOPIC_V2_PAIR_CREATED, TOPIC_V3_POOL_CREATED, TOPIC_V4_INITIALIZE, V4_DEPLOY_BLOCK,
  decodeStored, emptyRaw, encodeStored, mergeRows, v2Row, v3Row, v4Row,
} = await import('../src/swap/poolFeedRows.js')

// The blocks the factories were deployed in.
const V3_DEPLOY_BLOCK = 3_518_270n
const V2_DEPLOY_BLOCK = 6_918_791n
// Blocks this close to the head can still be replaced; the app reads them itself.
const CONFIRMATIONS = 64n
const WINDOW = 200_000n
const MIN_WINDOW = 10_000n
// A window that comes back this full may have been cut short by the endpoint: it is split.
const SUSPECT_LOGS = 5_000
const CONCURRENCY = 6
const TIMEOUT_MS = 15_000
const STATE_ROUNDS = 4
const ATTEMPTS = 10

function readEnv() {
  const env = {}
  for (const file of ['.env', '.env.local']) {
    const path = join(ROOT, file)
    if (!existsSync(path)) continue
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
  }
  return env
}

const urls = [...new Set([...serverRpcUrls(readEnv()), ...PUBLIC_FALLBACKS])]
let turn = 0

async function ask(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const body = await response.json()
  if (body?.result === undefined || body.result === null) throw new Error(String(body?.error?.code ?? `HTTP ${response.status}`))
  return body.result
}

/** One call, tried across `endpoints` with a growing pause between rounds. */
async function rpc(method, params, endpoints = urls) {
  let reason = 'no endpoint'
  for (let i = 0; i < Math.max(ATTEMPTS, endpoints.length); i++) {
    if (i && i % endpoints.length === 0) await new Promise(resolve => setTimeout(resolve, 400 * (i / endpoints.length)))
    try {
      return await ask(endpoints[turn++ % endpoints.length], method, params)
    } catch (error) {
      reason = /^(-?\d+|HTTP \d+)$/.test(error.message) ? error.message : error.name
    }
  }
  throw new Error(`${method} failed on every endpoint (last: ${reason})`)
}

const hex = value => `0x${value.toString(16)}`

async function pooled(items, run) {
  const queue = items.map((item, i) => [item, i])
  const out = new Array(items.length)
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) out[next[1]] = await run(next[0])
  }))
  return out
}

// Most plans refuse a wide log range: the endpoints that serve one are found once, then shared.
let wideEndpoints = null
async function findWideEndpoints(to) {
  const params = [{ address: POOL_FACTORY, topics: [TOPIC_V3_POOL_CREATED], fromBlock: hex(to - WINDOW), toBlock: hex(to) }]
  const answers = await Promise.all(urls.map(url => ask(url, 'eth_getLogs', params).then(() => url, () => null)))
  const found = answers.filter(Boolean)
  if (!found.length) throw new Error('no endpoint serves a wide eth_getLogs range right now')
  return found
}

async function windowLogs(filter, from, to) {
  const logs = await rpc('eth_getLogs', [{ ...filter, fromBlock: hex(from), toBlock: hex(to) }], wideEndpoints)
  if (logs.length < SUSPECT_LOGS || to - from <= MIN_WINDOW) return logs
  const mid = from + (to - from) / 2n
  return [...await windowLogs(filter, from, mid), ...await windowLogs(filter, mid + 1n, to)]
}

async function rowsSince(address, topic, toRow, from, to) {
  const windows = []
  for (let start = from; start <= to; start += WINDOW) windows.push([start, start + WINDOW - 1n < to ? start + WINDOW - 1n : to])
  const parts = await pooled(windows, ([a, b]) => windowLogs({ address, topics: [topic] }, a, b))
  return parts.flat().map(toRow).filter(Boolean)
}

/** The rows of `kind` whose pool can trade now. A pool that could not be read ends the run. */
async function funded(kind, rows, addressAt) {
  const live = new Set()
  let todo = rows
  for (let round = 0; todo.length && round < STATE_ROUNDS; round++) {
    const batches = []
    for (let i = 0; i < todo.length; i += 1_000) batches.push(todo.slice(i, i + 1_000))
    const unread = []
    await pooled(batches, async batch => {
      const states = await readPoolStates(
        { [kind]: batch.map(row => ({ address: row[addressAt] })) },
        (to, data) => rpc('eth_call', [{ to, data }, 'latest']),
      )
      states[kind].forEach((state, i) => {
        if (state === undefined) unread.push(batch[i])
        else if (state) live.add(batch[i])
      })
    })
    todo = unread
  }
  if (todo.length) throw new Error(`${todo.length} ${kind} pools could not be read; run it again`)
  return rows.filter(row => live.has(row))
}

const node = address => (address === ETH_ADDRESS ? WETH.toLowerCase() : address)

/**
 * The old pools a route can cross: each of their tokens also pairs with another token, in `listed`
 * or among the old pools themselves. Dropping one can strand the next, so it repeats until none is.
 */
function crossable({ v3, v2 }, listed) {
  for (;;) {
    const partners = new Map()
    const pair = (a, b) => partners.set(a, (partners.get(a) ?? new Set()).add(b))
    for (const row of [...listed, ...v3, ...v2]) {
      const [a, b] = [node(row[0]), node(row[1])]
      if (a === b) continue
      pair(a, b)
      pair(b, a)
    }
    const leadsOn = row => [row[0], row[1]].every(token => (partners.get(node(token))?.size ?? 0) > 1)
    const kept = { v3: v3.filter(leadsOn), v2: v2.filter(leadsOn) }
    if (kept.v3.length === v3.length && kept.v2.length === v2.length) return kept
    ;({ v3, v2 } = kept)
  }
}

const before = decodeStored(JSON.parse(readFileSync(FEED_PATH, 'utf8'))) ?? emptyRaw()
const to = BigInt(await rpc('eth_blockNumber', [])) - CONFIRMATIONS
const recent = Number(to - FEED_LOOKBACK)

wideEndpoints = await findWideEndpoints(to)
const [v4, v3, v2] = await Promise.all([
  rowsSince(POOL_MANAGER, TOPIC_V4_INITIALIZE, v4Row, before.to ? BigInt(before.to) + 1n : V4_DEPLOY_BLOCK, to),
  rowsSince(POOL_FACTORY, TOPIC_V3_POOL_CREATED, v3Row, V3_DEPLOY_BLOCK, to),
  rowsSince(V2_FACTORY, TOPIC_V2_PAIR_CREATED, v2Row, V2_DEPLOY_BLOCK, to),
])
const [oldV3, oldV2] = await Promise.all([
  funded('v3', v3.filter(row => row[4] < recent), 3),
  funded('v2', v2.filter(row => row[3] < recent), 2),
])

const feed = { ...emptyRaw(), to: Number(to), full: true }
mergeRows(feed, {
  v4: [...before.v4, ...v4],
  v3: v3.filter(row => row[4] >= recent),
  v2: v2.filter(row => row[3] >= recent),
})
const crossed = crossable({ v3: oldV3, v2: oldV2 }, [...feed.v4, ...feed.v3, ...feed.v2])
mergeRows(feed, { v4: [], ...crossed })
const text = JSON.stringify(encodeStored(feed))
writeFileSync(FEED_PATH, text)

const old = (rows, blockAt) => rows.filter(row => row[blockAt] < recent).length
console.log(`v4: ${before.v4.length} -> ${feed.v4.length} pools`)
console.log(`v3: ${before.v3.length} -> ${feed.v3.length} pools; before block ${recent}: ${old(v3, 4)} created, ${oldV3.length} funded, ${crossed.v3.length} listed`)
console.log(`v2: ${before.v2.length} -> ${feed.v2.length} pools; before block ${recent}: ${old(v2, 3)} created, ${oldV2.length} funded, ${crossed.v2.length} listed`)
console.log(`up to block ${feed.to}, ${(text.length / 1e6).toFixed(2)} MB`)
