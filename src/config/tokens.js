// Tradable token list.
//
// This only controls what the picker offers. Bridge corridors are discovered by
// autoHubs.js from live pools, so a token missing here is still routed through.
//
// Order matters: SwapCard seeds TOKENS[0] -> TOKENS[1] as the default pair, and the picker
// lists tokens in this order. Aether's own token sits right after the native coin, as other
// DEXs place theirs (ETH -> AERO on Aerodrome, BNB -> CAKE on PancakeSwap).
// Aether's dollar, minted one for one with USDC. The address follows from the contract's own code: it
// is deployed through the CREATE2 factory.
export const AUSD = {
  symbol: 'aUSD',
  name: 'Aether USD',
  address: '0x32b7C60Bf4E933eAbb8A92DE745cfE02b98E3d5F',
  decimals: 6,
  chainId: 11155111,
  color: '#14805E',
}

export const TOKENS = [
  {
    symbol: 'ETH',
    name: 'Ether',
    address: 'ETH',
    decimals: 18,
    chainId: 11155111,
    color: '#627EEA',
  },
  {
    symbol: 'AETHER',
    name: 'Aether',
    address: '0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A',
    decimals: 18,
    chainId: 11155111,
    color: '#12120F',
  },
  {
    symbol: 'USDC',
    name: 'USD Coin',
    address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    decimals: 6,
    chainId: 11155111,
    color: '#3E73C4',
  },
  AUSD,
  {
    symbol: 'WETH',
    name: 'Wrapped Ether',
    address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
    decimals: 18,
    chainId: 11155111,
    color: '#FF0080',
  },
  {
    symbol: 'UNI',
    name: 'Uniswap',
    address: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984',
    decimals: 18,
    chainId: 11155111,
    color: '#FF007A',
  },
  {
    symbol: 'LINK',
    name: 'ChainLink Token',
    address: '0x779877A7B0D9E8603169DdbD7836e478b4624789',
    decimals: 18,
    chainId: 11155111,
    color: '#2D4DE0',
  },
  {
    symbol: 'Sepolia',
    name: 'Sepolia',
    address: '0x95c815AD169527CD940E2d2905BC293bc2156fC4',
    decimals: 18,
    chainId: 11155111,
    color: '#54BA77',
  },
  {
    symbol: 'IDRX',
    name: 'IDRX',
    address: '0x20F08bd71d7D346Ff7811EE7dA5404469D7b017e',
    decimals: 6,
    chainId: 11155111,
    color: '#0F56E5',
  },
  {
    symbol: 'ZRO',
    name: 'Layer Zer0',
    address: '0x3367f52b486bE19b6629c9c7e1B7D5B0BCf1267D',
    decimals: 6,
    chainId: 11155111,
    color: '#0A0A0A',
  },
  {
    symbol: 'PEPE',
    name: 'PEPE',
    address: '0x9bc03e9729264e6E93240B6512cC025D70b2e0e3',
    decimals: 18,
    chainId: 11155111,
    color: '#4C9641',
  },
]

export function getToken(symbolOrAddress) {
  return TOKENS.find(
    t => t.symbol === symbolOrAddress || t.address.toLowerCase() === symbolOrAddress.toLowerCase()
  )
}
