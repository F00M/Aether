import { AETHER_AGGREGATOR } from './quoteConfig'

// The diamond's protocol fee (ConfigFacet.feeBps, capped at 100 = 1%). execute() keeps it from the
// output before paying the recipient, and since AetherSwapFacet 3.2.0 both its minAmountOut check
// and its return value are net of it. So every Aether amount that is shown, compared against
// another venue or sent as a minimum must be net as well. Read from the chain rather than
// configured, so the owner switching the fee on or off needs no frontend release.
//
// Since 3.6.0 a wallet that locks AETHER pays a share less (FeeDiscountFacet), decided by who sends
// the swap: the fee held here is always that of the wallet it was last loaded for.
const FEE_ABI = [
  { name: 'feeBps', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint16' }] },
  { name: 'feeDiscountBpsOf', type: 'function', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] },
]
const BPS = 10000n
const FEE_TTL_MS = 60_000

let feeBps = 0n
let discountBps = 0n
let loadedFor = ''
let loadedAt = 0
let inFlight = null

/** What this wallet pays, in bps, its discount taken off. */
export function aetherFeeBps() {
  return Number(feeBps * (BPS - discountBps)) / Number(BPS)
}

/** The share of the fee this wallet is let off, in bps of the fee itself. */
export function aetherFeeDiscountBps() {
  return Number(discountBps)
}

// Same rounding as the contract: the fee is floored, the recipient gets the rest.
export function netOfAetherFee(amount) {
  const gross = BigInt(amount)
  return gross - (gross * feeBps * (BPS - discountBps)) / (BPS * BPS)
}

/** The next load reads the chain again: what the wallet has locked just changed. */
export function forgetAetherFee() {
  loadedAt = 0
  inFlight = null
}

// A diamond without the discount facet, or a lock that doesn't answer, means the full fee. Anything
// else that stops the read is the network's doing and must not be taken for an answer.
const isRefusal = error =>
  Boolean(error?.walk?.(cause => /^ContractFunction(Reverted|ZeroData)Error$/.test(cause?.name ?? '')))

// Resolves once the fee is current. A failed read keeps the last known value and is retried on the
// next call, so a flaky RPC never blocks a quote.
export function loadAetherFee(publicClient, account) {
  const key = account?.toLowerCase() ?? ''
  if (key !== loadedFor) {
    // Another wallet's discount must never price this one's swap.
    discountBps = 0n
    loadedFor = key
    forgetAetherFee()
  }
  if (!publicClient || Date.now() - loadedAt < FEE_TTL_MS) return Promise.resolve(aetherFeeBps())
  if (inFlight) return inFlight

  const read = (functionName, args) => publicClient.readContract({ address: AETHER_AGGREGATOR, abi: FEE_ABI, functionName, args })
  const load = Promise.all([
    read('feeBps'),
    key ? read('feeDiscountBpsOf', [account]).catch(error => (isRefusal(error) ? 0n : Promise.reject(error))) : 0n,
  ])
    .then(([fee, discount]) => {
      // Overtaken by another wallet, or by a change in what this one has locked.
      if (inFlight !== load) return
      feeBps = BigInt(fee)
      discountBps = BigInt(discount)
      loadedAt = Date.now()
    })
    .catch(() => {})
    .then(() => {
      if (inFlight === load) inFlight = null
      return aetherFeeBps()
    })
  inFlight = load
  return load
}
