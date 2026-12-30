# Aether

Aggregator on Sepolia: [aether-testnet.vercel.app](https://aether-testnet.vercel.app)

## Concept

The same two tokens trade in many pools, each with its own price and depth. A swap sent through
one pool pays that pool's price, and the larger the swap, the further it pushes that price against
itself.

Aether treats the pools as one market. It searches them together, divides a swap between them, and
settles the result in one transaction.

## Routing

Tokens are points and pools are the lines between them. Uniswap V2, V3 and V4 pools share one map,
with ETH and WETH as the same point. A route can run straight from one token to the other or pass
through others on the way.

Prices are worked out from each pool's state on chain, with the pool's own maths. The swap is then
handed out in small portions. Each portion goes to the route that pays the most for it at that
moment and changes the pools for the portions after it, so two routes that share a pool take each
other into account.

## Venues

Aether's route is compared with LI.FI and Uniswap for the same swap. The highest output is
selected, after an allowance for the extra transactions a venue needs, such as an approval. Any of
the three can be picked by hand.

## Settlement

A contract carries out every part of an Aether route in one transaction. If one part fails, the
whole swap is reverted.

- Results are measured as changes in balance, so a token that keeps a share of each transfer is
  counted by what arrives.
- The minimum is checked against what the recipient receives, after the fee.
- Unspent input and leftovers from a route go back to the sender in the same transaction. The
  contract keeps no user funds between swaps.

The fee is 0.30% of the output, taken only on routes Aether settles itself.

The contract is an EIP-2535 diamond: one address, with its functions split into parts that the
owner can replace.

## Liquidity

Liquidity is provided to Uniswap V2, V3 and V4 pools directly. A position belongs to the wallet that
opened it and does not pass through Aether's contract.

## aUSD

aUSD is minted and redeemed one for one with USDC by its own contract, whatever a pool says it is
worth. Its price in a pool can be moved within a single transaction, so no contract should read it
from there.

## Statistics

Swap counts, volume and fees are read from the events the contract emits. There is no separate
database behind them.

## Status

Testnet only. Not audited.

Contract: [`0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334`](https://eth-sepolia.blockscout.com/address/0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334).
The address of each part is in [`contracts/deployments/sepolia.json`](contracts/deployments/sepolia.json).
