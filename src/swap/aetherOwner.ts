import { parseAbi } from "viem";

import { AETHER_AGGREGATOR } from "./quoteConfig";
import { client } from "./quoteProviders";

/** The wallet that runs Aether, as its contract has it. */
export const loadOwner = (): Promise<`0x${string}`> =>
  client.readContract({ address: AETHER_AGGREGATOR as `0x${string}`, abi: parseAbi(["function owner() view returns (address)"]), functionName: "owner" });
