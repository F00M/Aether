// Pure swap-encoding logic for the Aether aggregator. Every route goes out as the contract's own
// pool legs: it swaps with the V2, V3 and V4 pools themselves, never through a router.
// Extracted from SwapCard.jsx so the component holds only UI/state. No React here.
import { encodeAbiParameters } from 'viem'
import { resolveAddress, routeExecutionKey } from './quoteEngine'
import { AETHER_AGGREGATOR } from './quoteConfig'
import { netOfAetherFee } from './aetherFee'
import { TOKENS, getToken } from '../config/tokens'

const SLIPPAGE_OPTIONS   = ['0.1', '0.5', '1.0']
const PERMIT2            = '0x000000000022D473030F116dDEE9F6B43aC78BA3'
const WETH_ADDRESS      = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14'
const ETH_ADDRESS        = '0x0000000000000000000000000000000000000000'
const MAX_UINT256        = '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
const MAX_UINT160        = BigInt('0xffffffffffffffffffffffffffffffffffffffff')
const PERMIT2_EXPIRATION = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365
const AETHER_PREFLIGHT_TIMEOUT_MS = 9000
// Real on-chain gas limits for a swap. Preflight runs through eth_call, which nodes allow ~50M gas,
// so without a limit it "passes" swaps no transaction can carry: Sepolia caps a transaction at
// 16,777,216 gas (EIP-7825), and tx 0x0b111e4d… (2026-09-22) preflighted fine, needed ~24.6M, and
// reverted out of gas when the wallet — unable to estimate it — fell back to 2M. Preflight now
// simulates within AETHER_GAS_BUDGET, so a set that only works with more gas fails HERE and the
// swap card rebuilds the split without it; the send uses our own estimate, padded, under the cap.
const AETHER_GAS_BUDGET = 12_000_000n
const TX_GAS_CAP = 16_777_216n
// Auto-slippage (mirrors Uniswap's "Auto"): preflight tries the user's min-out first, then
// progressively looser levels, executing at the FIRST that actually simulates. A swap that is
// executable at a higher tolerance (high price impact, thin/imbalanced pools, tiny rounding-
// fragile amounts) goes through instead of failing at a tight default. Trades that simulate at
// the user's slippage on the first try (extraBps = 0) are never widened, so best price is kept.
const AUTO_SLIPPAGE_EXTRA_BPS = [0n, 75n, 200n, 400n, 700n]

const ERC20_ABI = [
  { name: 'approve',   type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }],
    outputs: [{ name: '', type: 'bool' }] },
  { name: 'allowance', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }] },
  { name: 'balanceOf', type: 'function', stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }] },
]

const WETH_ABI = [
  { name: 'deposit', type: 'function', stateMutability: 'payable', inputs: [], outputs: [] },
  { name: 'withdraw', type: 'function', stateMutability: 'nonpayable',
    inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] },
]

const PERMIT2_ABI = [
  { name: 'approve', type: 'function', stateMutability: 'nonpayable',
    inputs: [
      { name: 'token',      type: 'address' },
      { name: 'spender',    type: 'address' },
      { name: 'amount',     type: 'uint160' },
      { name: 'expiration', type: 'uint48'  },
    ],
    outputs: [] },
  { name: 'allowance', type: 'function', stateMutability: 'view',
    inputs: [
      { name: 'owner',   type: 'address' },
      { name: 'token',   type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [
      { name: 'amount',     type: 'uint160' },
      { name: 'expiration', type: 'uint48'  },
      { name: 'nonce',      type: 'uint48'  },
    ] },
]

// A V4_POOL leg's callData: the pools to go through, each by what it pays out and its key.
const V4_HOPS = [{
  type: 'tuple[]',
  components: [
    { name: 'currencyOut', type: 'address' },
    { name: 'fee', type: 'uint24' },
    { name: 'tickSpacing', type: 'int24' },
    { name: 'hooks', type: 'address' },
  ],
}]

const AETHER_EXECUTE_PARAMS = {
  name: 'params',
  type: 'tuple',
  components: [
    { name: 'tokenIn',      type: 'address' },
    { name: 'tokenOut',     type: 'address' },
    { name: 'amountIn',     type: 'uint256' },
    { name: 'minAmountOut', type: 'uint256' },
    { name: 'recipient',    type: 'address' },
    { name: 'unwrapWeth',   type: 'bool' },
    { name: 'deadline',     type: 'uint256' },
    {
      name: 'routes',
      type: 'tuple[]',
      components: [
        { name: 'amountIn',     type: 'uint256' },
        { name: 'minAmountOut', type: 'uint256' },
        {
          name: 'legs',
          type: 'tuple[]',
          components: [
            { name: 'legType',      type: 'uint8' },
            { name: 'tokenIn',      type: 'address' },
            { name: 'tokenOut',     type: 'address' },
            { name: 'amountIn',     type: 'uint256' },
            { name: 'minAmountOut', type: 'uint256' },
            { name: 'target',       type: 'address' },
            { name: 'path',         type: 'bytes' },
            {
              name: 'v3Single',
              type: 'tuple',
              components: [
                { name: 'tokenIn',           type: 'address' },
                { name: 'tokenOut',          type: 'address' },
                { name: 'fee',               type: 'uint24' },
                { name: 'sqrtPriceLimitX96', type: 'uint160' },
              ],
            },
            { name: 'callData', type: 'bytes' },
            { name: 'value',    type: 'uint256' },
          ],
        },
      ],
    },
    { name: 'dustTokens', type: 'address[]' },
  ],
}

const AETHER_AGGREGATOR_ABI = [
  {
    name: 'execute', type: 'function', stateMutability: 'payable',
    inputs: [AETHER_EXECUTE_PARAMS],
    outputs: [{ name: 'amountOut', type: 'uint256' }],
  },
  { name: 'v3Router', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { name: 'permit2', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { name: 'universalRouter', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { name: 'weth', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  // Every custom error the diamond's facets can revert with, so viem decodes reverts by name.
  { name: 'ApproveFailed', type: 'error', inputs: [] },
  { name: 'DeadlineExpired', type: 'error', inputs: [] },
  { name: 'ExternalCallFailed', type: 'error', inputs: [{ name: 'reason', type: 'bytes' }] },
  { name: 'InsufficientOutput', type: 'error', inputs: [] },
  { name: 'InvalidAmount', type: 'error', inputs: [] },
  { name: 'InvalidRecipient', type: 'error', inputs: [] },
  { name: 'InvalidRoute', type: 'error', inputs: [] },
  { name: 'InvalidTarget', type: 'error', inputs: [] },
  { name: 'NativeTransferFailed', type: 'error', inputs: [] },
  { name: 'NotOwner', type: 'error', inputs: [] },
  { name: 'Paused', type: 'error', inputs: [] },
  { name: 'Reentered', type: 'error', inputs: [] },
  { name: 'TokenNotAllowed', type: 'error', inputs: [{ name: 'token', type: 'address' }] },
  { name: 'TransferFailed', type: 'error', inputs: [] },
  { name: 'UnexpectedNativeTransfer', type: 'error', inputs: [] },
  { name: "PoolSwapUnauthorized", type: 'error', inputs: [] },
  { name: "PoolSwapNothingOwed", type: 'error', inputs: [] },
  { name: "PoolSwapOverpay", type: 'error', inputs: [] },
  { name: "PoolDoesNotExist", type: 'error', inputs: [] },
  { name: "InsufficientLiquidity", type: 'error', inputs: [] },
]

function routeTokenAddress(token) {
  return token.address === 'ETH' ? ETH_ADDRESS : token.address
}

function emptyV3Single() {
  return {
    tokenIn: ETH_ADDRESS,
    tokenOut: ETH_ADDRESS,
    fee: 0,
    sqrtPriceLimitX96: 0n,
  }
}

// Whether the contract can execute this route: any shape the engine or the local router produces,
// as long as it says which pools it goes through.
function routeCanUseAether(route) {
  if (
    route.type === 'direct' ||
    route.type === 'multihop' ||
    route.type === 'v2_direct' ||
    route.type === 'v2_multihop' ||
    route.type === 'v4_direct' ||
    route.type === 'v4_multihop'
  ) return true

  // A path from the local router carries its pools as legs.
  if (route.type === 'path') return Boolean(route.legs?.length)

  // A mixed route is only encodable when both of its legs are present.
  if (route.type?.startsWith('mixed')) {
    const [firstLeg, secondLeg] = route.legs ?? []
    return Boolean(firstLeg && secondLeg)
  }

  return false
}

function quoteCanUseAether(quote) {
  if (!quote?.routes?.length) return false
  return quote.routes.every(route => routeCanUseAether(route))
}

function tokenForRouteAddress(address, fallbackSymbol = 'TOKEN') {
  if (!address || address === ETH_ADDRESS || address === 'ETH') return TOKENS.find(token => token.address === 'ETH')
  const token = getToken(address)
  return token ?? {
    symbol: fallbackSymbol,
    name: fallbackSymbol,
    address,
    decimals: 18,
    chainId: 11155111,
    color: '#7d8bff',
  }
}

// The hops of a path as the aggregator's own pool legs. Consecutive V4 pools share one V4_POOL leg
// (legType 8), so the tokens between them never leave the PoolManager. A V4 pool holds either native
// ETH or WETH, so a wrap or unwrap leg goes in where the next pool needs the other one. The first
// leg takes the exact input; each later one spends what the previous produced (amountIn 0).
function buildPoolLegs({ hops, tokenIn, amountIn, outputAddress, amountOutMin }) {
  const weth = WETH_ADDRESS.toLowerCase()
  const legs = []
  let held = tokenIn.address === 'ETH' ? ETH_ADDRESS : tokenIn.address.toLowerCase()
  const push = (legType, currencyOut, fields) => {
    legs.push({
      legType,
      tokenIn: held,
      tokenOut: currencyOut,
      amountIn: legs.length ? 0n : amountIn,
      minAmountOut: 0n,
      target: ETH_ADDRESS,
      path: '0x',
      v3Single: emptyV3Single(),
      callData: '0x',
      value: 0n,
      ...fields,
    })
    held = currencyOut
  }
  const convertTo = need => {
    if (held === ETH_ADDRESS && need === weth) push(4, weth)
    else if (held === weth && need === ETH_ADDRESS) push(5, ETH_ADDRESS)
    if (held !== need) throw new Error('Invalid Aether path route')
  }

  for (let i = 0; i < hops.length;) {
    const hop = hops[i]
    convertTo(hop.currencyIn)
    if (hop.protocol === 'v4') {
      let end = i + 1
      while (end < hops.length && hops[end].protocol === 'v4' && hops[end].currencyIn === hops[end - 1].currencyOut) end++
      const group = hops.slice(i, end)
      push(8, group[group.length - 1].currencyOut, { callData: encodeAbiParameters(V4_HOPS, [group.map(v4 => ({
        currencyOut: v4.currencyOut,
        fee: v4.fee,
        tickSpacing: v4.tickSpacing,
        hooks: v4.hooks ?? ETH_ADDRESS,
      }))]) })
      i = end
      continue
    }
    if (hop.protocol === 'v3') {
      push(6, hop.currencyOut, { v3Single: { tokenIn: hop.currencyIn, tokenOut: hop.currencyOut, fee: hop.fee, sqrtPriceLimitX96: 0n } })
    } else {
      push(7, hop.currencyOut)
    }
    i++
  }
  convertTo(outputAddress)
  legs[legs.length - 1].minAmountOut = BigInt(amountOutMin)
  return legs
}

// The pools of a route from the quoter engine, in order, as path hops. A V4 leg names its pool's
// currencies; a V2 or V3 one does not, so those are the route's own tokens.
function engineRouteHops(route, tokenIn, tokenOut) {
  const lower = value => value.toLowerCase()
  const hopsOf = (leg, from, to) => {
    if (leg.type === 'v4_multihop') {
      const via = lower(leg.via)
      return [
        { protocol: 'v4', currencyIn: lower(leg.currencyIn), currencyOut: via, fee: leg.fee, tickSpacing: leg.tickSpacing, hooks: leg.hooks },
        { protocol: 'v4', currencyIn: via, currencyOut: lower(leg.currencyOut), fee: leg.fee2, tickSpacing: leg.tickSpacing2, hooks: leg.hooks2 },
      ]
    }
    if (leg.type === 'v4_direct') {
      return [{ protocol: 'v4', currencyIn: lower(leg.currencyIn), currencyOut: lower(leg.currencyOut), fee: leg.fee, tickSpacing: leg.tickSpacing, hooks: leg.hooks }]
    }
    const protocol = leg.protocol ?? (leg.type.startsWith('v2') ? 'v2' : 'v3')
    if (leg.type === 'multihop' || leg.type === 'v2_multihop') {
      const via = lower(resolveAddress({ address: leg.via }))
      return [
        { protocol, currencyIn: from, currencyOut: via, fee: leg.fee },
        { protocol, currencyIn: via, currencyOut: to, fee: leg.fee2 },
      ]
    }
    return [{ protocol, currencyIn: from, currencyOut: to, fee: leg.fee }]
  }
  const from = lower(resolveAddress(tokenIn))
  const to = lower(resolveAddress(tokenOut))
  if (!route.type.startsWith('mixed')) return hopsOf(route, from, to)
  const via = lower(resolveAddress({ address: route.via }))
  return [...hopsOf(route.legs[0], from, via), ...hopsOf(route.legs[1], via, to)]
}

function buildAetherRoute({ route, tokenIn, tokenOut, amountOutMin }) {
  if (!routeCanUseAether(route)) throw new Error('Unsupported Aether route')
  // A path from the local router already lists its pools.
  const hops = route.type === 'path' ? route.legs : engineRouteHops(route, tokenIn, tokenOut)
  const amountIn = BigInt(route.amountIn)
  const outputAddress = resolveAddress(tokenOut).toLowerCase()
  return { amountIn, minAmountOut: BigInt(amountOutMin), legs: buildPoolLegs({ hops, tokenIn, amountIn, outputAddress, amountOutMin }) }
}

function buildAetherParams({ routes, tokenIn, tokenOut, totalAmountIn, totalAmountOutMin, recipient, deadline }) {
  const executableAmountIn = routes.reduce((sum, route) => sum + BigInt(route.amountIn), 0n)
  // Always collect every route's output as WETH (one consistent output asset) and unwrap
  // once at the end. Mixing native-ETH (V4) and WETH (V2/V3) outputs in a single execute
  // leaves part of the proceeds unaccounted and reverts with InsufficientOutput.
  const useContractFinalUnwrap = tokenOut.address === 'ETH'
  const outputToken = useContractFinalUnwrap ? { ...tokenOut, address: WETH_ADDRESS } : tokenOut
  return {
    tokenIn: routeTokenAddress(tokenIn),
    tokenOut: routeTokenAddress(outputToken),
    amountIn: executableAmountIn > 0n ? executableAmountIn : totalAmountIn,
    minAmountOut: totalAmountOutMin,
    recipient,
    unwrapWeth: useContractFinalUnwrap,
    deadline,
    routes: routes.map(route => {
      // Multi-route splits are protected by the TOTAL minAmountOut only. Routes in one
      // execute() move each other's pools (many share a hop), so later routes land under their
      // own quote even when the TOTAL is fine — per-route minimums then revert whale splits
      // ("Too little received") that the user would happily take. Value only shifts BETWEEN
      // routes; the total check (ladder-controlled) is what the displayed number promises.
      const amountOutMin = routes.length === 1 ? totalAmountOutMin : 0n
      return buildAetherRoute({ route, tokenIn, tokenOut: outputToken, amountOutMin })
    }),
    dustTokens: collectDustTokens(routes, tokenIn, tokenOut),
  }
}

function slippageBps(slippageValue) {
  const parsed = Number.parseFloat(slippageValue)
  if (!Number.isFinite(parsed) || parsed < 0) return 50n
  return BigInt(Math.round(parsed * 100))
}

function subsetMinOut(routes, tokenOut, slippageValue) {
  // The contract checks the minimum against what the recipient gets, after the protocol fee.
  const totalOut = netOfAetherFee(routes.reduce((sum, route) => sum + BigInt(route.amountOut ?? 0), 0n))
  const bps = slippageBps(slippageValue)
  return totalOut * (10000n - bps) / 10000n
}

function routeDebugLabel(route) {
  if (route.type === 'path') return `path ${route.label ?? ''}`.trim()
  if (route.type?.startsWith('mixed')) {
    const via = tokenForRouteAddress(route.via, 'BRIDGE')?.symbol ?? 'BRIDGE'
    return `${route.type} via ${via}`
  }
  return route.label || route.type || 'route'
}

function withPreflightTimeout(promise, label = 'Preflight timed out') {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(label)), AETHER_PREFLIGHT_TIMEOUT_MS)
    }),
  ])
}

// Execute exactly what is displayed: the FULL route set simulates or this throws. There is no
// route-drop fallback — executing a silently reduced subset (part of the input left in the
// wallet, output below the number on screen) burned the owner's trust; the caller re-quotes and
// asks for a re-click on an honest number instead.
async function findExecutableAetherParams({
  publicClient,
  account,
  quote,
  tokenIn,
  tokenOut,
  totalAmountIn,
  totalAmountOutMin,
  recipient,
  deadline,
}) {
  const params = buildAetherParams({
    routes: quote.routes,
    tokenIn,
    tokenOut,
    totalAmountIn,
    totalAmountOutMin,
    recipient,
    deadline,
  })
  if (!publicClient) throw new Error('Public client unavailable')
  const { result } = await withPreflightTimeout(publicClient.simulateContract({
    account,
    address: AETHER_AGGREGATOR,
    abi: AETHER_AGGREGATOR_ABI,
    functionName: 'execute',
    args: [params],
    value: tokenIn.address === 'ETH' ? params.amountIn : 0n,
    gas: AETHER_GAS_BUDGET,
  }))
  // result = the contract's actual amountOut for this exact set at current pool state — the
  // honest number a min=1 measurement call reads.
  return { params, result }
}

// Solo-simulate every route of a quote in parallel and report the ones that revert on their own.
// Used when the full set can't execute even fresh: the caller blocks these keys and re-quotes so
// the WHOLE input is reallocated across live routes — never a reduced-subset execution. Call with
// a loose slippage (ladder max) so only genuinely dead routes get blocked, not tight-min-out ones.
async function classifyFailingRoutes({
  publicClient,
  account,
  quote,
  tokenIn,
  tokenOut,
  totalAmountIn,
  recipient,
  deadline,
  slippage,
}) {
  if (!publicClient) throw new Error('Public client unavailable')
  const soloSimulate = async route => {
    const params = buildAetherParams({
      routes: [route],
      tokenIn,
      tokenOut,
      totalAmountIn,
      totalAmountOutMin: subsetMinOut([route], tokenOut, slippage),
      recipient,
      deadline,
    })
    await withPreflightTimeout(publicClient.simulateContract({
      account,
      address: AETHER_AGGREGATOR,
      abi: AETHER_AGGREGATOR_ABI,
      functionName: 'execute',
      args: [params],
      value: tokenIn.address === 'ETH' ? params.amountIn : 0n,
      gas: AETHER_GAS_BUDGET,
    }))
  }
  const results = await Promise.allSettled(quote.routes.map(soloSimulate))
  return quote.routes
    .map((route, index) => ({ route, result: results[index] }))
    .filter(({ result }) => result.status === 'rejected')
    .map(({ route, result }) => ({
      key: routeExecutionKey(route),
      label: routeDebugLabel(route),
      reason: result.reason?.shortMessage ?? result.reason?.message ?? String(result.reason),
    }))
}

function collectDustTokens(routes, tokenIn, tokenOut) {
  const skip = new Set([
    routeTokenAddress(tokenIn).toLowerCase(),
    routeTokenAddress(tokenOut).toLowerCase(),
    WETH_ADDRESS.toLowerCase(),
    ETH_ADDRESS.toLowerCase(),
  ])
  const tokens = new Set()
  const add = value => {
    if (!value || value === 'ETH') return
    const address = value.toLowerCase()
    if (!skip.has(address)) tokens.add(value)
  }

  for (const route of routes) {
    add(route.via)
    add(route.currencyIn)
    add(route.currencyOut)
    for (const leg of route.legs ?? []) {
      add(leg.via)
      add(leg.tokenIn)
      add(leg.tokenOut)
      add(leg.currencyIn)
      add(leg.currencyOut)
    }
  }

  return [...tokens]
}

export {
  SLIPPAGE_OPTIONS,
  PERMIT2,
  AETHER_AGGREGATOR,
  AETHER_GAS_BUDGET,
  TX_GAS_CAP,
  WETH_ADDRESS,
  MAX_UINT256,
  MAX_UINT160,
  PERMIT2_EXPIRATION,
  AUTO_SLIPPAGE_EXTRA_BPS,
  ERC20_ABI,
  PERMIT2_ABI,
  WETH_ABI,
  AETHER_AGGREGATOR_ABI,
  quoteCanUseAether,
  buildAetherParams,
  findExecutableAetherParams,
  classifyFailingRoutes,
}
