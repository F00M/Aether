// Pools between the tokens every route may use, found by asking the V3 and V2 factories directly:
// the pool feed only lists the V3 and V2 pools created inside its look-back window. The browser
// (pathRouter.js) and the server (lib/pool-snapshot.js) each pass in their own multicall reader.
import { toFunctionSelector } from 'viem'

import { TOKENS } from '../config/tokens'
import { FEE_TIERS, INTERMEDIATE_ADDRESSES, POOL_FACTORY, SEED_BRIDGE_ADDRESSES, V2_FACTORY, WETH } from './quoteConfig'

const V3_GET_POOL = toFunctionSelector('function getPool(address,address,uint24)')
const V2_GET_PAIR = toFunctionSelector('function getPair(address,address)')

const addressWord = address => address.slice(2).toLowerCase().padStart(64, '0')
const uintWord = value => BigInt(value).toString(16).padStart(64, '0')

export const pairKey = (a, b) => [a, b].sort().join('-')

/** The listed tokens (ETH as WETH), the seed bridges and the intermediates, lowercased. */
export function coreTokens() {
  return [...new Set([
    ...TOKENS.map(token => (token.address === 'ETH' ? WETH : token.address).toLowerCase()),
    ...SEED_BRIDGE_ADDRESSES.map(a => a.toLowerCase()),
    ...INTERMEDIATE_ADDRESSES.map(a => a.toLowerCase()),
  ])]
}

/** Every pair among `tokens` (lowercased addresses), as pairKey strings. */
export function pairsAmong(tokens) {
  const pairs = new Set()
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j < tokens.length; j++) pairs.add(pairKey(tokens[i], tokens[j]))
  }
  return pairs
}

/**
 * Asks both factories about each pair. `readCalls` takes [{ target, data }] and answers the return
 * data per call as the multicall codec gives it, or null where the call failed. Returns
 * { pair: { v3: [[fee, pool]], v2: pair | null } } for the pairs whose every call was answered.
 */
export async function lookupPairs(pairs, readCalls) {
  const list = [...pairs]
  const calls = []
  for (const pair of list) {
    const [a, b] = pair.split('-')
    for (const fee of FEE_TIERS) calls.push({ target: POOL_FACTORY, data: `${V3_GET_POOL}${addressWord(a)}${addressWord(b)}${uintWord(fee)}` })
    calls.push({ target: V2_FACTORY, data: `${V2_GET_PAIR}${addressWord(a)}${addressWord(b)}` })
  }
  const answers = await readCalls(calls)
  const address = data => {
    const value = `0x${data.slice(24, 64)}`.toLowerCase()
    return /^0x0{40}$/.test(value) ? null : value
  }
  const perPair = FEE_TIERS.length + 1
  const found = {}
  list.forEach((pair, i) => {
    const slice = answers.slice(i * perPair, (i + 1) * perPair)
    if (slice.some(data => typeof data !== 'string')) return
    found[pair] = {
      v3: FEE_TIERS.map((fee, k) => [fee, address(slice[k])]).filter(([, pool]) => pool),
      v2: address(slice[FEE_TIERS.length]),
    }
  })
  return found
}
