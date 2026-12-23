// Pool state for the local router: price, liquidity and (for the pools a route may use) the ticks
// around the price, read in a few large batches and kept between quotes.
//
// Reads are shaped for volume. V4 state lives in the PoolManager's storage, which `extsload`
// returns for any list of slots in one call, so ~12k pools cost a handful of requests. V3 and V2
// pools answer through Multicall3. A pool with no liquidity in range is remembered as dead for a
// few hours (and across reloads), so after the first visit a quote re-reads only the pools that
// can trade — a few hundred, one or two requests.
import { keccak256, toFunctionSelector } from 'viem'

import { client } from './quoteProviders'
import { readPools } from './poolReader'
import { decodeState, readCalls as readCallsWith, readPoolStates, readSlots as readSlotsWith, shortKey, signed, v4StateSlot, word, wordAt } from './poolReads'

const TICK_BITMAP = toFunctionSelector('function tickBitmap(int16)')
const TICKS = toFunctionSelector('function ticks(int24)')

// One block. A quote never prices against state older than this.
const STATE_TTL_MS = 12_000
// Ticks only change when liquidity is added or removed, so they outlive the price by far.
const TICKS_TTL_MS = 120_000
// A dead pool is looked at again after this long; a pool nobody can trade in rarely comes back.
const DEAD_TTL_MS = 6 * 60 * 60_000
const DEAD_STORE_KEY = 'aether_dead_pools_v1'

// ------------------------------------------------------------------ dead pools

// Stored compactly: thousands of pools are found dead in the same minute, so they are kept as
// minute -> comma-joined short keys (kind digit + 14 hex digits of the id or address).
let dead = null   // short key -> time it was found dead

function deadPools() {
  if (dead) return dead
  dead = new Map()
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(DEAD_STORE_KEY) ?? 'null')
    const now = Date.now()
    if (stored && typeof stored === 'object') {
      for (const [minute, keys] of Object.entries(stored)) {
        const at = Number(minute) * 60_000
        if (now - at < DEAD_TTL_MS && typeof keys === 'string') for (const key of keys.split(',')) dead.set(key, at)
      }
    }
  } catch { /* storage unavailable: start empty */ }
  return dead
}

let persistTimer = null
function persistDead() {
  if (persistTimer || !globalThis.localStorage) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    const byMinute = {}
    const now = Date.now()
    for (const [key, at] of deadPools()) {
      if (now - at >= DEAD_TTL_MS) continue
      const minute = Math.floor(at / 60_000)
      byMinute[minute] = byMinute[minute] ? `${byMinute[minute]},${key}` : key
    }
    try {
      globalThis.localStorage.setItem(DEAD_STORE_KEY, JSON.stringify(byMinute))
    } catch { /* quota: the in-memory copy still serves this session */ }
  }, 2_000)
}

export function isDeadPool(key) {
  const at = deadPools().get(shortKey(key))
  return at !== undefined && Date.now() - at < DEAD_TTL_MS
}

// ------------------------------------------------------------------ low-level reads

const ethCall = (to, data) => client.request({ method: 'eth_call', params: [{ to, data }, 'latest'] })
const readSlots = slots => readSlotsWith(slots, ethCall)
const readCalls = calls => readCallsWith(calls, ethCall)
const mappingSlot = (key, base) => BigInt(keccak256(`0x${word(key)}${word(base)}`))

// ------------------------------------------------------------------ state

const states = new Map()   // key -> { at, state | null }
// States the server snapshot read for every pool in its feed, by short key (see seedStates).
const seeded = new Map()   // short key -> { at, state }
let pricesFrom = 0         // nothing read before this is priced with (see invalidatePoolStates)

function fresh(key, maxAge) {
  // Finding candidates takes older state than pricing them does, so only pricing starts over.
  const since = maxAge > STATE_TTL_MS ? 0 : pricesFrom
  const usable = entry => entry && entry.at >= since && Date.now() - entry.at < maxAge
  const hit = states.get(key)
  // Never a price from the server's copy: on a device whose clock runs behind, it always looks new.
  const seed = maxAge > STATE_TTL_MS ? seeded.get(shortKey(key)) : null
  const newest = !hit || seed?.at > hit.at ? seed : hit
  return usable(newest) ? newest : null
}

/**
 * Takes in the server snapshot (src/app/api/pool-snapshot/states): the state of every live pool
 * and the short keys of the dead ones, all read at `at`. Screening then starts from it instead of
 * reading ~17k pools; pricing still reads its own pools fresh, as seeds are never a block young.
 */
export function seedStates({ at, live, dead }) {
  if (!Number.isFinite(at) || !Array.isArray(live) || typeof dead !== 'string') return
  const known = deadPools()
  let changed = false
  for (const entry of live) {
    const short = entry[0]
    if ((known.get(short) ?? 0) >= at) continue     // found dead here since the snapshot was read
    seeded.set(short, { at, state: decodeState(entry) })
    if (known.delete(short)) changed = true
  }
  for (const short of dead.split(',')) {
    if (!short || (known.get(short) ?? 0) >= at) continue
    known.set(short, at)
    changed = true
  }
  if (changed) persistDead()
}

/**
 * Current state of `pools` (descriptors from the router: { key, kind, id | address, ... }).
 * Returns Map(key -> state) holding only pools that can trade; the rest are remembered as dead.
 * A state read less than `maxAge` ago is reused (the default is one block, for pricing; finding
 * candidates can live with older ones). Pools already known dead are skipped unless `includeDead`.
 * Pools whose read got no answer are in neither: they are added to `missed`.
 */
export async function loadStates(pools, { includeDead = false, maxAge = STATE_TTL_MS, missed = [] } = {}) {
  const out = new Map()
  const todo = { v4: [], v3: [], v2: [] }
  for (const pool of pools) {
    const hit = fresh(pool.key, maxAge)
    if (hit) {
      if (hit.state) out.set(pool.key, hit.state)
      continue
    }
    if (!includeDead && isDeadPool(pool.key)) continue
    todo[pool.kind === 'v4' || pool.kind === 'v3' ? pool.kind : 'v2'].push(pool)
  }
  if (!todo.v4.length && !todo.v3.length && !todo.v2.length) return out

  const now = Date.now()
  const read = await readPoolStates(todo, ethCall)
  for (const kind of ['v4', 'v3', 'v2']) {
    todo[kind].forEach((pool, i) => {
      const state = read[kind][i]
      if (state === undefined) return void missed.push(pool)
      keepState(pool, state, now)
      if (state) out.set(pool.key, state)
    })
  }
  return out
}

function keepState(pool, state, now) {
  states.set(pool.key, { at: now, state })
  if (!state) deadPools().set(shortKey(pool.key), now)
  else if (!deadPools().delete(shortKey(pool.key))) return
  persistDead()
}

// ------------------------------------------------------------------ ticks

const tickCache = new Map()   // key -> { at, span, words: Map(word -> bitmap), net: Map(tick -> liquidityNet) }

// Bitmap words read either side of the price: a word holds 256 tick spacings, so a pool with a
// spacing of 1 needs several to see a few percent of price; wide spacings need one.
function wordSpan(tickSpacing) {
  if (tickSpacing <= 1) return 4
  if (tickSpacing <= 10) return 2
  return 1
}

const compress = (tick, spacing) => {
  let compressed = Math.trunc(tick / spacing)
  if (tick < 0 && tick % spacing !== 0) compressed--
  return compressed
}

const centreWord = (tick, spacing) => compress(tick, spacing) >> 8

function cachedTicks(pool, state, span) {
  const hit = tickCache.get(pool.key)
  if (!hit || Date.now() - hit.at > TICKS_TTL_MS || hit.span < span) return null
  // Still useful only while the price sits inside the words that were read.
  const centre = centreWord(state.tick, pool.tickSpacing)
  return hit.words.has(centre) ? hit : null
}

/**
 * Tick data for concentrated-liquidity pools (V2 pools need none). Returns Map(key -> ticks) in
 * the shape swapMath expects; a pool whose ticks could not be read is left out. An entry's `span`
 * multiplies how many words are read either side, for a trade that walks past the usual ones.
 */
export async function loadTicks(entries) {
  const out = new Map()
  const todo = []
  for (const { pool, state, span = 1 } of entries) {
    if (pool.kind === 'v2') continue
    const hit = cachedTicks(pool, state, span)
    if (hit) out.set(pool.key, hit)
    else todo.push({ pool, state, span })
  }
  if (!todo.length) return out

  // Round one: bitmap words around the price.
  const wordPlan = todo.map(({ pool, state, span }) => {
    const centre = centreWord(state.tick, pool.tickSpacing)
    const reach = wordSpan(pool.tickSpacing) * span
    const words = []
    for (let w = centre - reach; w <= centre + reach; w++) words.push(w)
    return words
  })
  const bitmaps = await readByKind(todo, wordPlan, (pool, w) =>
    pool.kind === 'v4'
      ? { slot: mappingSlot(w, v4StateSlot(pool.id) + 5n) }
      : { call: { target: pool.address, data: `${TICK_BITMAP}${word(w)}` } })

  // Round two: liquidityNet of every initialized tick inside those words.
  const tickPlan = todo.map(({ pool }, i) => {
    const ticks = []
    wordPlan[i].forEach((w, j) => {
      const bitmap = bitmaps[i][j]
      if (!bitmap) return
      for (let bit = 0; bit < 256; bit++) {
        if ((bitmap >> BigInt(bit)) & 1n) ticks.push((w * 256 + bit) * pool.tickSpacing)
      }
    })
    return ticks
  })
  const nets = await readByKind(todo, tickPlan, (pool, tick) =>
    pool.kind === 'v4'
      ? { slot: mappingSlot(tick, v4StateSlot(pool.id) + 4n) }
      : { call: { target: pool.address, data: `${TICKS}${word(tick)}` } })

  const now = Date.now()
  todo.forEach(({ pool, span }, i) => {
    if (bitmaps[i].some(value => value === null) || nets[i].some(value => value === null)) return
    const words = new Map(wordPlan[i].map((w, j) => [w, bitmaps[i][j]]))
    const net = new Map(tickPlan[i].map((tick, j) => [
      tick,
      // V4 packs liquidityGross (low 128 bits) and liquidityNet (high 128) into one slot; V3's
      // ticks() returns liquidityNet as its second word.
      pool.kind === 'v4' ? signed(nets[i][j] >> 128n, 128) : nets[i][j],
    ]))
    const ticks = { at: now, span, words, net }
    tickCache.set(pool.key, ticks)
    out.set(pool.key, ticks)
  })
  return out
}

// Reads one value per (pool, item) through extsload (V4) or Multicall3 (V3), keeping the shape of
// `plan`. V3 answers come back as the decoded word the caller needs.
async function readByKind(todo, plan, describe) {
  const slots = []
  const calls = []
  const where = todo.map((entry, i) => plan[i].map(item => {
    const target = describe(entry.pool, item)
    if (target.slot !== undefined) return { v4: slots.push(target.slot) - 1 }
    return { v3: calls.push(target.call) - 1, ticks: target.call.data.startsWith(TICKS) }
  }))
  const [slotValues, callValues] = await Promise.all([
    slots.length ? readSlots(slots) : [],
    calls.length ? readCalls(calls) : [],
  ])
  return where.map(items => items.map(item => {
    if (item.v4 !== undefined) return slotValues[item.v4]
    const data = callValues[item.v3]
    if (data === null || data === undefined) return null
    return item.ticks ? signed(wordAt(data, 1), 256) : wordAt(data, 0)
  }))
}

/**
 * State and ticks of `entries` ({ pool, span }) as they are now, in one trip to the RPC: see
 * poolReader.js. Returns Map(key -> { state, ticks }), with a null state for a pool that cannot
 * trade; a pool whose read failed is left out. What loadStates or loadTicks would answer from
 * their caches is not read again.
 */
export async function loadPools(entries) {
  const out = new Map()
  const todo = []
  for (const { pool, span = 1 } of entries) {
    const held = fresh(pool.key, STATE_TTL_MS)
    if (isDeadPool(pool.key) || (held && !held.state)) {
      out.set(pool.key, { state: null })
      continue
    }
    const last = held ?? states.get(pool.key) ?? seeded.get(shortKey(pool.key))
    const ticks = pool.kind !== 'v2' && last?.state ? cachedTicks(pool, last.state, span) : null
    if (held && (ticks || pool.kind === 'v2')) {
      out.set(pool.key, { state: held.state, ticks })
      continue
    }
    const reach = pool.kind === 'v2' || ticks ? undefined : wordSpan(pool.tickSpacing) * span
    todo.push({ pool, span, reach })
  }
  if (!todo.length) return out

  const now = Date.now()
  const answers = await readPools(todo, request => client.request(request), centreWord)
  todo.forEach(({ pool, span, reach }, i) => {
    const answer = answers[i]
    if (!answer) return
    keepState(pool, answer.state, now)
    if (!answer.state) return void out.set(pool.key, { state: null })
    if (reach !== undefined) tickCache.set(pool.key, { at: now, span, words: answer.words, net: answer.net })
    // The price may have left the words read earlier: then its ticks are still to be read.
    const ticks = pool.kind === 'v2' ? null : cachedTicks(pool, answer.state, span)
    if (ticks || pool.kind === 'v2') out.set(pool.key, { state: answer.state, ticks })
  })
  return out
}

/** When the state of `key` was read (ms epoch), or 0 if it never was. */
export function stateReadAt(key) {
  return states.get(key)?.at ?? 0
}

/**
 * The next quote reads the price and ticks of every pool it prices again (after a swap, on a
 * refresh). What it finds candidates with is kept: dropping that too read all ~16k live pools
 * again, over two seconds of every refresh.
 */
export function invalidatePoolStates() {
  pricesFrom = Date.now()
  tickCache.clear()
}
