// Tokens that keep part of every transfer. The pool after one is paid less than it was quoted for,
// so no path passes through one, and a trade that starts or ends with one is priced on what arrives.
// Each token is checked once: an eth_call runs the runtime code of
// contracts/src/probe/TransferTaxProbe.sol at an address that holds the token (the pool itself, or
// the V4 PoolManager), sends 1/10000 of that balance to a fresh address and compares what arrived.
// Never fewer than 10,000 units, or half of a smaller balance: a pool with 15,000 units of a token
// with 3 decimals sent one, and its 20% cut rounded to nothing.

import { client } from './quoteProviders'
import { AETHER_AGGREGATOR, POOL_MANAGER } from './quoteConfig'

const PROBE_CODE = '0x608060405234801561000f575f80fd5b5060043610610029575f3560e01c8063280820481461002d575b5f80fd5b61004061003b3660046102f3565b610059565b6040805192835260208301919091520160405180910390f35b6040516370a0823160e01b81523060048201525f90819081906001600160a01b038616906370a0823190602401602060405180830381865afa1580156100a1573d5f803e3d5ffd5b505050506040513d601f19601f820116820180604052508101906100c59190610324565b90506100d36127108261033b565b9250612710831015610108576127106100ed60028361033b565b106100fa57612710610105565b61010560028261033b565b92505b6040516370a0823160e01b81526001600160a01b0385811660048301525f91908716906370a0823190602401602060405180830381865afa15801561014f573d5f803e3d5ffd5b505050506040513d601f19601f820116820180604052508101906101739190610324565b90505f80876001600160a01b031663a9059cbb88886040516024016101ad9291906001600160a01b03929092168252602082015260400190565b6040516020818303038152906040529060e01b6020820180516001600160e01b0383818316178352505050506040516101e6919061035a565b5f604051808303815f865af19150503d805f811461021f576040519150601f19603f3d011682016040523d82523d5f602084013e610224565b606091505b509150915081801561024e57508051158061024e57508080602001905181019061024e9190610370565b610256575f80fd5b6040516370a0823160e01b81526001600160a01b0388811660048301528491908a16906370a0823190602401602060405180830381865afa15801561029d573d5f803e3d5ffd5b505050506040513d601f19601f820116820180604052508101906102c19190610324565b6102cb9190610396565b9450505050509250929050565b80356001600160a01b03811681146102ee575f80fd5b919050565b5f8060408385031215610304575f80fd5b61030d836102d8565b915061031b602084016102d8565b90509250929050565b5f60208284031215610334575f80fd5b5051919050565b5f8261035557634e487b7160e01b5f52601260045260245ffd5b500490565b5f82518060208501845e5f920191825250919050565b5f60208284031215610380575f80fd5b8151801515811461038f575f80fd5b9392505050565b818103818111156103b557634e487b7160e01b5f52601160045260245ffd5b9291505056fea2646970667358221220afed741dccfc2c0f50cd1993185d8cb3e06abac2e0a11ce258e316224ddfb17f64736f6c634300081a0033'
const PROBE_SELECTOR = '0x28082048' // probe(address,address)
const MIN_SAMPLE = 1_000n // units sent before "nothing missing" is taken as an answer
const PROBE_RECIPIENT = '0x1000000000000000000000000000000000000001'
const STORAGE_KEY = 'aether:transfer-tax:v2'
const VERDICT_TTL_MS = 24 * 60 * 60_000
// What arrives of a transfer, per million sent.
const WHOLE = 1_000_000
// Measured on Sepolia from its Transfer events and the probe: SAM keeps 5% of each transfer. Kept
// here so it is known even when the RPC can't run the probe.
const KNOWN_TAXED = new Map([['0x7a16edeeada346928c9bcf616ddfd75777d2fc6b', 950_000]])
const VERSION_SELECTOR = '0xffa1ad74' // VERSION()
const VERSION_TTL_MS = 60_000

const verdicts = new Map() // token -> { arrives, at }; `arrives` is 0 when the transfer itself fails
const inFlight = new Map() // token -> Promise
let loaded = false

const word = address => address.toLowerCase().replace('0x', '').padStart(64, '0')

function load() {
  if (loaded) return
  loaded = true
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}')
    for (const [token, verdict] of Object.entries(saved)) {
      if (Date.now() - verdict.at < VERDICT_TTL_MS) verdicts.set(token, verdict)
    }
  } catch {
    // Unreadable storage: probe again.
  }
}

function remember(token, arrives) {
  verdicts.set(token, { arrives, at: Date.now() })
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(verdicts)))
  } catch {
    // Full or blocked storage: the verdict still holds for this page.
  }
}

function freshVerdict(token) {
  load()
  const verdict = verdicts.get(token)
  return verdict && Date.now() - verdict.at < VERDICT_TTL_MS ? verdict : null
}

const arrivesOf = token => KNOWN_TAXED.get(token) ?? freshVerdict(token)?.arrives ?? WHOLE

/** True when a transfer of `token` (lowercased address) is known to arrive short. */
export function isTaxed(token) {
  return arrivesOf(token) < WHOLE
}

/**
 * The share of a transfer `token` keeps for itself, 0 to 1. A token the probe could not move at all
 * counts as 0: its holders may still be able to, and the swap's own simulation is what decides.
 */
export function transferTax(token) {
  const arrives = arrivesOf(token)
  return arrives === 0 ? 0 : 1 - arrives / WHOLE
}

/**
 * What is left of `amount` after the two transfers either end of a swap takes: wallet to contract to
 * pool on the way in, pool to contract to wallet on the way out.
 */
export function afterTransfers(amount, token) {
  const arrives = BigInt(arrivesOf(token) || WHOLE)
  const whole = BigInt(WHOLE)
  return ((amount * arrives) / whole * arrives) / whole
}

let versionRead = null // { at, sells }
/** Whether the contract carries on with what arrived of its input, as it does since 3.5.0. */
export async function contractSellsTaxed() {
  if (versionRead && (versionRead.sells || Date.now() - versionRead.at < VERSION_TTL_MS)) return versionRead.sells
  try {
    const { data } = await client.call({ to: AETHER_AGGREGATOR, data: VERSION_SELECTOR })
    const length = Number(BigInt('0x' + data.slice(66, 130)))
    const version = Array.from({ length }, (_, i) => String.fromCharCode(parseInt(data.substr(130 + i * 2, 2), 16))).join('')
    const [major, minor] = version.split('.').map(Number)
    versionRead = { at: Date.now(), sells: major > 3 || (major === 3 && minor >= 5) }
  } catch {
    return false
  }
  return versionRead.sells
}

async function probeOne(token, holder) {
  try {
    const { data } = await client.call({
      to: holder,
      data: PROBE_SELECTOR + word(token) + word(PROBE_RECIPIENT),
      stateOverride: [{ address: holder, code: PROBE_CODE }],
    })
    if (!data || data.length < 130) return
    const sent = BigInt('0x' + data.slice(2, 66))
    const received = BigInt('0x' + data.slice(66, 130))
    // A holder with almost nothing can't tell a cut from rounding; another path's pool will ask.
    if (received === sent && sent < MIN_SAMPLE) return
    remember(token, Number((received * BigInt(WHOLE) + sent / 2n) / sent))
  } catch (error) {
    // A revert means the transfer itself fails: no path can pass through the token. An RPC that
    // refuses the override, or doesn't answer, says nothing about it.
    if (/revert/i.test(error?.shortMessage ?? error?.message ?? '')) remember(token, 0)
  } finally {
    inFlight.delete(token)
  }
}

/**
 * Checks the tokens not checked yet, each from one address that holds it, and resolves once all
 * have answered or `timeoutMs` has passed (tokens still unanswered are then left unknown).
 * @param {{ token: string, holder: string, v4?: boolean }[]} entries lowercased addresses
 */
export async function probeTransferTax(entries, timeoutMs) {
  const waiting = []
  for (const { token, holder, v4 } of entries) {
    if (KNOWN_TAXED.has(token) || freshVerdict(token)) continue
    if (!inFlight.has(token)) inFlight.set(token, probeOne(token, v4 ? POOL_MANAGER : holder))
    waiting.push(inFlight.get(token))
  }
  if (!waiting.length) return
  await Promise.race([Promise.all(waiting), new Promise(resolve => setTimeout(resolve, timeoutMs))])
}
