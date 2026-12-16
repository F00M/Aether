// Multicall3 for large, uniform reads, with the ABI work done by hand.
//
// The corridor screen re-reads the state of ~600 pools every time it goes stale (each block), and
// the generic encoder paid for that per call: it re-derives the function selector — a keccak — and
// walks the ABI for every one of ~1,200 calls, then decodes every result through a cursor. That
// held the main thread for 75-170ms a time in the browser. These calls are all "selector plus a
// few 32-byte words" and the answers are read as words, so both directions are string slicing.
import { client } from './quoteProviders'
import { MULTICALL3, decodeAggregate3, encodeAggregate3 } from './multicall3Codec'

export { addressWord, decodeAggregate3, encodeAggregate3, resultWord, selector, uintWord } from './multicall3Codec'

// Raw calldata per eth_call, the same budget the screen used with the generic client: about 450
// state reads, well inside what the endpoints accept.
const CHUNK_BYTES = 16_384

/**
 * Reads `calls` ({ target, data }) through Multicall3. One entry per call, in order:
 * { success, data } — or null when that call's chunk could not be read at all, which is a
 * transport problem and not an answer.
 */
export async function readCalls(calls) {
  const chunks = []
  let size = 0
  for (const call of calls) {
    const bytes = (call.data.length - 2) / 2
    if (!chunks.length || size + bytes > CHUNK_BYTES) {
      chunks.push([])
      size = 0
    }
    chunks[chunks.length - 1].push(call)
    size += bytes
  }
  const answers = await Promise.all(chunks.map(chunk =>
    client.request({ method: 'eth_call', params: [{ to: MULTICALL3, data: encodeAggregate3(chunk) }, 'latest'] })
      .then(hex => decodeAggregate3(hex, chunk.length))
      .catch(() => null)))
  return chunks.flatMap((chunk, i) => answers[i] ?? chunk.map(() => null))
}
