// The server's copy of the pool feed and of every pool's state (src/app/api/pool-snapshot). A
// browser with nothing stored starts from these instead of reading five million blocks of logs and
// ~17k pools itself, which took 40s or more and often never finished. The states are optional: when
// the server can't answer, the router reads the chain directly. The feed is not, on a first visit.
import { seedStates } from './poolState'
import { serverSource } from './serverSource'

// ~750 KB compressed, over 4s on a slow line. No quote waits this long for it (see loadPoolFeed).
const FEED_FETCH_TIMEOUT_MS = 45_000
// A server that has just started reads every pool before its first answer (~6-8s, longer when its
// upstreams are slow); after that it answers at once. Screening waits up to STATES_WAIT_MS for it:
// reading ~17k pools here instead costs ~1,200 RPC calls and longer still. The fetch itself runs
// on to STATES_FETCH_TIMEOUT_MS, so a late answer still seeds the next quote.
const STATES_WAIT_MS = 20_000
const STATES_FETCH_TIMEOUT_MS = 45_000
// The server re-reads states every few seconds behind a short CDN cache; screening accepts state
// up to five minutes old, so once a minute is plenty.
const STATES_REFRESH_MS = 60_000
// After a failed fetch, wait this long before asking again (reads go to the chain meanwhile).
const STATES_RETRY_MS = 15_000

// Same-origin paths; outside a browser there is no origin, and no snapshot but the server's own.
async function getJson(path, timeoutMs) {
  const server = serverSource()
  if (server) return server.snapshot(path).catch(() => null)
  const origin = globalThis.location?.origin
  if (typeof origin !== 'string') return null
  try {
    const response = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
    return response.ok ? await response.json() : null
  } catch {
    return null
  }
}

// Raised when the list holds pools an earlier one did not: the answer may be served from a cache for
// a day (stale-while-revalidate), and a browser that had the shorter list was handed it again.
const FEED_VERSION = 2

/** The server's pool feed in its stored shape (see poolFeedRows.js), or null. */
export function fetchServerFeed() {
  return getJson(`/api/pool-snapshot/feed?v=${FEED_VERSION}`, FEED_FETCH_TIMEOUT_MS)
}

const V4_POOLS_FETCH_TIMEOUT_MS = 12_000

/** The V4 pools between listed tokens as the server last read them (see v4Pools.ts), or null. */
export function fetchServerV4Pools() {
  return getJson('/api/pool-snapshot/v4', V4_POOLS_FETCH_TIMEOUT_MS)
}

const HISTORY_FETCH_TIMEOUT_MS = 12_000

/**
 * A pool's trades over the last HISTORY_DAYS as the server holds them (see lib/pool-history.js), or null.
 * @returns {Promise<{ from: number, to: number, fromTime: number, toTime: number, rows: import('./swapEvents').SwapRow[] } | null>}
 */
export async function fetchServerPoolHistory(id) {
  const body = await getJson(`/api/pool-history/${id.toLowerCase()}`, HISTORY_FETCH_TIMEOUT_MS)
  return body?.v === 1 && Array.isArray(body.rows) ? body : null
}

const CORE_FETCH_TIMEOUT_MS = 5_000
let coreRequest = null

/**
 * The server's factory lookups for the pairs among the listed tokens (see corePairs.js):
 * { pair: { v3, v2 } }, or {} when it can't answer. Asked once per page load.
 */
export function serverCorePairs() {
  coreRequest ??= getJson('/api/pool-snapshot/core', CORE_FETCH_TIMEOUT_MS)
    .then(body => (body?.v === 1 && body.pairs && typeof body.pairs === 'object' ? body.pairs : {}))
  return coreRequest
}

let statesFetchedAt = 0
let statesInflight = null

// While the states in hand are younger than this, a quote doesn't wait for newer ones.
const STATES_SERVE_MS = 4.5 * 60_000
let seededAt = 0   // when the states in hand were read

/**
 * Seeds the screen with the server's states when the last ones are over a minute old. Resolves at
 * once if those in hand still serve; else when the new ones are in or `timeoutMs` has passed,
 * whichever is first (a late answer still lands).
 */
export function primeScreenStates({ timeoutMs = STATES_WAIT_MS } = {}) {
  if (Date.now() - statesFetchedAt < STATES_REFRESH_MS) return Promise.resolve()
  if (!statesInflight) {
    statesInflight = getJson('/api/pool-snapshot/states', STATES_FETCH_TIMEOUT_MS)
      .then(snapshot => {
        if (snapshot?.v === 1) {
          // Never newer than now: a server clock ahead of this one must not make old state look fresh.
          seededAt = Math.min(Number(snapshot.at), Date.now())
          seedStates({ ...snapshot, at: seededAt })
          statesFetchedAt = Date.now()
        } else {
          statesFetchedAt = Date.now() - STATES_REFRESH_MS + STATES_RETRY_MS
        }
      })
      .catch(() => { statesFetchedAt = Date.now() - STATES_REFRESH_MS + STATES_RETRY_MS })
      .finally(() => { statesInflight = null })
  }
  if (Date.now() - seededAt < STATES_SERVE_MS) return Promise.resolve()
  return Promise.race([statesInflight, new Promise(resolve => setTimeout(resolve, timeoutMs))])
}
