// Bulk pool-state reads, shared by the browser router (poolState.js) and the server snapshot
// (src/lib/pool-snapshot.js). Nothing here knows about a transport: callers pass their own
// `ethCall(to, data)`, so both sides encode and decode exactly the same way.
//
// V4 state lives in the PoolManager's storage, which `extsload` returns for any list of slots in
// one call. V3 and V2 pools answer through Multicall3.
import { keccak256, toFunctionSelector } from 'viem'

import { MULTICALL3, decodeAggregate3, encodeAggregate3 } from './multicall3Codec'
import { ETH_ADDRESS, POOL_MANAGER } from './quoteConfig'

const EXTSLOAD = toFunctionSelector('function extsload(bytes32[] slots)')
export const SLOT0 = toFunctionSelector('function slot0()')
export const LIQUIDITY = toFunctionSelector('function liquidity()')
export const GET_RESERVES = toFunctionSelector('function getReserves()')
// The browser transport posts up to 8 requests at once and the RPC proxy takes 1 MB per post, so
// one request stays under ~80 KB of hex calldata: 1,200 slots, or 200 Multicall3 calls (~190
// bytes each).
const SLOTS_PER_CALL = 1_200
const CALLS_PER_MULTICALL = 200

const WORD = 64
export const word = value => BigInt.asUintN(256, BigInt(value)).toString(16).padStart(WORD, '0')
export const wordAt = (hex, index) => BigInt(`0x${hex.slice(index * WORD, (index + 1) * WORD) || '0'}`)
export const signed = (value, bits) => BigInt.asIntN(bits, value)

/** V4 pools are addressed by keccak(PoolKey), not by a contract address. */
export function v4PoolId({ currency0, currency1, fee, tickSpacing, hooks }) {
  // abi.encode(PoolKey) is five 32-byte words; laid out by hand because a screen works out
  // thousands of ids in one go and the generic encoder was half of that time.
  return keccak256(
    `0x${addressWord(currency0)}${addressWord(currency1)}${word(Number(fee))}${word(Number(tickSpacing))}${addressWord(hooks ?? ETH_ADDRESS)}`,
  )
}
const addressWord = address => address.slice(2).toLowerCase().padStart(WORD, '0')

/** Router pool keys ('v4:<id>', 'v3:<address>', 'v2:<address>') shortened to kind + 14 hex digits. */
export const shortKey = key => `${key[1]}${key.slice(5, 19)}`

// V4 Pool.State sits at keccak(poolId . 6); liquidity, ticks and the bitmap at fixed offsets from it.
const stateSlots = new Map()
export function v4StateSlot(id) {
  let slot = stateSlots.get(id)
  if (slot === undefined) stateSlots.set(id, (slot = BigInt(keccak256(`${id}${word(6)}`))))
  return slot
}

/** PoolManager storage slots → their values (bigint), or null per slot whose chunk failed. */
export async function readSlots(slots, ethCall) {
  const chunks = []
  for (let i = 0; i < slots.length; i += SLOTS_PER_CALL) chunks.push(slots.slice(i, i + SLOTS_PER_CALL))
  const answers = await Promise.all(chunks.map(async chunk => {
    try {
      const data = `${EXTSLOAD}${word(0x20)}${word(chunk.length)}${chunk.map(word).join('')}`
      const hex = (await ethCall(POOL_MANAGER, data)).slice(2)
      if (Number(wordAt(hex, 1)) !== chunk.length) return null
      return chunk.map((_, i) => wordAt(hex, 2 + i))
    } catch {
      return null
    }
  }))
  return chunks.flatMap((chunk, i) => answers[i] ?? chunk.map(() => null))
}

/**
 * Multicall3 reads ({ target, data }) → hex return data per call, null where the call reverted, or
 * undefined where its chunk got no answer.
 */
export async function readCalls(calls, ethCall) {
  const chunks = []
  for (let i = 0; i < calls.length; i += CALLS_PER_MULTICALL) chunks.push(calls.slice(i, i + CALLS_PER_MULTICALL))
  const answers = await Promise.all(chunks.map(async chunk => {
    try {
      const results = decodeAggregate3(await ethCall(MULTICALL3, encodeAggregate3(chunk)), chunk.length)
      return results.map(result => (result.success ? result.data : null))
    } catch {
      return null
    }
  }))
  return chunks.flatMap((chunk, i) => answers[i] ?? chunk.map(() => undefined))
}

// Each decoder answers a state for a pool that can trade, null for one that cannot (no price, no
// liquidity, or a contract that reverts), and undefined when the read got no answer and nothing is
// known.
function decodeV4(slot0, liquidity) {
  if (slot0 === null || liquidity === null) return undefined
  const sqrtPriceX96 = slot0 & ((1n << 160n) - 1n)
  const state = {
    sqrtPriceX96,
    tick: Number(signed((slot0 >> 160n) & 0xffffffn, 24)),
    protocolFee: Number((slot0 >> 184n) & 0xffffffn),
    lpFee: Number((slot0 >> 208n) & 0xffffffn),
    liquidity: liquidity & ((1n << 128n) - 1n),
  }
  return sqrtPriceX96 > 0n && state.liquidity > 0n ? state : null
}

function decodeV3(slot0, liquidity) {
  if (slot0 === undefined || liquidity === undefined) return undefined
  if (slot0 === null || liquidity === null) return null
  const state = {
    sqrtPriceX96: wordAt(slot0, 0),
    tick: Number(signed(wordAt(slot0, 1), 256)),
    liquidity: wordAt(liquidity, 0),
  }
  return state.sqrtPriceX96 > 0n && state.liquidity > 0n ? state : null
}

function decodeV2(reserves) {
  if (reserves === undefined) return undefined
  if (reserves === null) return null
  const reserve0 = wordAt(reserves, 0)
  const reserve1 = wordAt(reserves, 1)
  return reserve0 > 0n && reserve1 > 0n ? { reserve0, reserve1 } : null
}

/**
 * Current state of V4 pools (by `id`) and V3/V2 pools (by `address`), one answer per pool in the
 * order given: a state, null (cannot trade) or undefined (read failed).
 */
export async function readPoolStates({ v4 = [], v3 = [], v2 = [] }, ethCall) {
  const [v4Values, v3Values, v2Values] = await Promise.all([
    v4.length
      ? readSlots(v4.flatMap(pool => { const slot = v4StateSlot(pool.id); return [slot, slot + 3n] }), ethCall)
      : [],
    v3.length
      ? readCalls(v3.flatMap(pool => [{ target: pool.address, data: SLOT0 }, { target: pool.address, data: LIQUIDITY }]), ethCall)
      : [],
    v2.length ? readCalls(v2.map(pool => ({ target: pool.address, data: GET_RESERVES })), ethCall) : [],
  ])
  return {
    v4: v4.map((_, i) => decodeV4(v4Values[2 * i], v4Values[2 * i + 1])),
    v3: v3.map((_, i) => decodeV3(v3Values[2 * i], v3Values[2 * i + 1])),
    v2: v2.map((_, i) => decodeV2(v2Values[i])),
  }
}

// A state travels as a short key and its numbers in hex, the shape the server snapshot sends.
export function encodeState(key, state) {
  const hex = value => value.toString(16)
  if (key[1] === '4') return [shortKey(key), hex(state.sqrtPriceX96), state.tick, state.protocolFee, state.lpFee, hex(state.liquidity)]
  if (key[1] === '3') return [shortKey(key), hex(state.sqrtPriceX96), state.tick, hex(state.liquidity)]
  return [shortKey(key), hex(state.reserve0), hex(state.reserve1)]
}

export function decodeState(entry) {
  const [short] = entry
  const big = value => BigInt(`0x${value}`)
  if (short[0] === '4') {
    const [, sqrtPriceX96, tick, protocolFee, lpFee, liquidity] = entry
    return { sqrtPriceX96: big(sqrtPriceX96), tick, protocolFee, lpFee, liquidity: big(liquidity) }
  }
  if (short[0] === '3') {
    const [, sqrtPriceX96, tick, liquidity] = entry
    return { sqrtPriceX96: big(sqrtPriceX96), tick, liquidity: big(liquidity) }
  }
  const [, reserve0, reserve1] = entry
  return { reserve0: big(reserve0), reserve1: big(reserve1) }
}
