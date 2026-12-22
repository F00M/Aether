// Everything the router needs to price a pool (price, liquidity, the tick words around the price
// and the ticks inside them) in one eth_call. Read the usual way each of those depends on the one
// before: a search round took up to four trips to the RPC, one after another, and a quote runs up
// to twelve rounds. An eth_call runs the runtime code of contracts/src/probe/PoolReader.sol at an
// unused address instead, and the whole round is one trip.
import { POOL_MANAGER } from './quoteConfig'
import { signed, word, wordAt } from './poolReads'

const READER_CODE = '0x608060405234801561000f575f80fd5b50608060205b368110156102945761ffff813560e01c166004820135600283355f1a036100585761003f8161029e565b5f5184526020516020850152604084019350505061028c565b5f805f85355f1a600481146100a557610070856102cd565b5f5160205194508089528460208a0152610089866102fb565b5f5160408a0181905260609099019815159015151692506100f4565b5f85815260066020526040902091508160448901526003820160648901526100ce885f35610388565b87518060a01c60020b9450602089015160801b15158160601b1515169350506040880197505b5060ff863560011a148215171561010f57505050505061028c565b84830591505f8584071215610125575f19820191505b853560011a8260081d0392506001863560011a60011b0191508686355f1a60048114610179575f5b848110156101735761016181870188610329565b5f51600582901b8b015260010161014d565b506101b5565b5f5b848110156101a8578581015f9081526005850160205260409020600582901b8b016044015260010161017b565b506101b5848a5f356103b9565b508260051b880197505f805b8481101561025d578060051b83015181870160081b5b81156102535761ffff82166101f257601091821c91016101d7565b6001821615610247578a355f1a60048114610222576102138b83028b610359565b6020518560051b8e015261023f565b818b025f908152600488016020526040902060448660051b8f0101525b506001840193505b600191821c91016101d7565b50506001016101c1565b50801561028457600488355f1a0361027b5761027b818a5f356103b9565b8060051b890198505b505050505050505b602401610015565b50607f1981016080f35b630240bc6b60e21b5f525f60045260405f60245f845afa60403d10811517156102c9575f80525f6020525b5050565b633850c7bd60e01b5f525f60045260405f60245f845afa60403d10811517156102c9575f80525f6020525050565b630d34328160e11b5f525f60045260405f60245f845afa60203d10811517156102c9575f80525f6020525050565b63299ce14b60e11b5f528160045260405f60245f845afa60203d1081151715610354575f80525f6020525b505050565b63f30dba9360e01b5f528160045260405f60245f845afa60403d1081151715610354575f80525f602052505050565b63dbd035ff60e01b825260206004830152600260248301525f80608484845afa6103b0575f80fd5b604080833e5050565b63dbd035ff60e01b8252602060048301528260248301528260051b5f808260440185855afa6103e6575f80fd5b806040843e5050505056fea264697066735822122073fc34acd5308fc04a5053d6537be6030028d780f71e622a6913d8c75011c46264736f6c634300081a0033'
const READER = '0x00000000000000000000000000000000000a37e5'
const STATE_ONLY = 0xff
// One request's share, in pools read with their ticks (20k-250k gas each); the state alone is a tenth.
const POOLS_PER_READ = 40
const STATE_WEIGHT = 0.1

const hex = (value, bytes) => value.toString(16).padStart(bytes * 2, '0')
const KIND = { v4: 4, v3: 3, v2: 2 }

function encode(entries) {
  return `0x${word(POOL_MANAGER)}${entries.map(({ pool, reach }) =>
    hex(KIND[pool.kind], 1) + hex(reach ?? STATE_ONLY, 1) + hex(pool.tickSpacing ?? 0, 2) + word(pool.id ?? pool.address)).join('')}`
}

function decode(data, entries, centreOf) {
  let at = 0
  const next = () => wordAt(data, at++)
  const answers = entries.map(({ pool, reach }) => {
    if (pool.kind === 'v2') {
      const reserve0 = next()
      const reserve1 = next()
      return { state: reserve0 > 0n && reserve1 > 0n ? { reserve0, reserve1 } : null }
    }
    let state
    if (pool.kind === 'v4') {
      const slot0 = next()
      state = {
        sqrtPriceX96: slot0 & ((1n << 160n) - 1n),
        tick: Number(signed((slot0 >> 160n) & 0xffffffn, 24)),
        protocolFee: Number((slot0 >> 184n) & 0xffffffn),
        lpFee: Number((slot0 >> 208n) & 0xffffffn),
        liquidity: next() & ((1n << 128n) - 1n),
      }
    } else {
      state = { sqrtPriceX96: next(), tick: Number(signed(next(), 256)), liquidity: next() }
    }
    if (state.sqrtPriceX96 <= 0n || state.liquidity <= 0n) return { state: null }
    if (reach === undefined) return { state }

    const centre = centreOf(state.tick, pool.tickSpacing)
    const words = new Map()
    for (let w = centre - reach; w <= centre + reach; w++) words.set(w, next())
    const net = new Map()
    for (const [w, bitmap] of words) {
      for (let bits = bitmap, bit = 0; bits; bits >>= 1n, bit++) {
        if (!(bits & 1n)) continue
        const value = next()
        // V4 packs liquidityGross (low 128 bits) and liquidityNet (high 128) into one slot.
        net.set((w * 256 + bit) * pool.tickSpacing, pool.kind === 'v4' ? signed(value >> 128n, 128) : signed(value, 256))
      }
    }
    return { state, words, net }
  })
  if (at * 64 !== data.length) throw new Error('pool reader answered another number of words')
  return answers
}

/**
 * Reads `entries` ({ pool, reach }): `reach` is how many bitmap words to take either side of the
 * price, undefined for the state alone. One answer per entry, in order: { state, words, net } (state
 * null for a pool that cannot trade), or null when its request failed.
 */
export async function readPools(entries, request, centreOf) {
  const chunks = []
  let load = POOLS_PER_READ
  for (const entry of entries) {
    if (load >= POOLS_PER_READ) {
      chunks.push([])
      load = 0
    }
    chunks[chunks.length - 1].push(entry)
    load += entry.reach === undefined ? STATE_WEIGHT : 1
  }
  const answers = await Promise.all(chunks.map(async chunk => {
    try {
      const answer = await request({
        method: 'eth_call',
        params: [{ to: READER, data: encode(chunk) }, 'latest', { [READER]: { code: READER_CODE } }],
      })
      return decode(answer.slice(2), chunk, centreOf)
    } catch {
      return chunk.map(() => null)
    }
  }))
  return answers.flat()
}
