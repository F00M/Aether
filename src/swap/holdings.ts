import { erc20Abi, parseAbi } from "viem";

import { TOKENS } from "../config/tokens";
import { isNative } from "./liquidity";
import { MULTICALL3 } from "./multicall3Codec";
import { client } from "./quoteProviders";
import type { Token } from "./types";

const ETH_BALANCE_ABI = parseAbi(["function getEthBalance(address account) view returns (uint256)"]);

export type Holding = { token: Token; amount: bigint };

/** What a wallet holds of the tokens on Aether's list, ETH included, all as of the same block. */
export async function loadHoldings(account: `0x${string}`): Promise<Holding[]> {
  const tokens = TOKENS as Token[];
  const amounts = (await client.multicall({
    allowFailure: false,
    contracts: tokens.map((token) =>
      isNative(token)
        ? { address: MULTICALL3 as `0x${string}`, abi: ETH_BALANCE_ABI, functionName: "getEthBalance", args: [account] }
        : { address: token.address as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [account] },
    ),
  })) as bigint[];
  return tokens.map((token, index) => ({ token, amount: amounts[index] }));
}
