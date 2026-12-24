import { parseAbi, parseSignature } from "viem";

import { client } from "./quoteProviders";

/**
 * EIP-2612: a token whose allowance can be granted with a signature, which costs nothing and lands
 * in the same transaction that uses it.
 */
const SEPOLIA_ID = 11155111;

const PERMIT_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function nonces(address owner) view returns (uint256)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
]);

export type Permit = { token: `0x${string}`; owner: `0x${string}`; spender: `0x${string}`; value: bigint; nonce: bigint; deadline: bigint };
export type SignedPermit = { v: number; r: `0x${string}`; s: `0x${string}` };
export type PermitWithDeadline = SignedPermit & { deadline: bigint };
/** A token and who is to take it. `domain` is what the token builds its own signature domain from. */
export type PermitTerms = { token: `0x${string}`; symbol: string; spender: `0x${string}`; domain: { name: string; version: string } };

/** What the wallet has to sign so that `spender` can take `value`, or null when it may already. */
export async function permitFor(wanted: Omit<Permit, "nonce">): Promise<Permit | null> {
  const [allowed, nonce] = await client.multicall({
    allowFailure: false,
    contracts: [
      { address: wanted.token, abi: PERMIT_ABI, functionName: "allowance", args: [wanted.owner, wanted.spender] },
      { address: wanted.token, abi: PERMIT_ABI, functionName: "nonces", args: [wanted.owner] },
    ],
  });
  return allowed >= wanted.value ? null : { ...wanted, nonce };
}

/** `name` and `version` are the ones the token builds its own signature domain from. */
export const permitTypedData = (domain: { name: string; version: string }, { token, ...message }: Permit) =>
  ({
    domain: { ...domain, chainId: SEPOLIA_ID, verifyingContract: token },
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    message,
  }) as const;

/** The signature in the parts the token takes, or null when it refuses it: not every token can check one from a contract wallet. */
export async function checkPermit({ token, owner, spender, value, deadline }: Permit, signature: `0x${string}`): Promise<SignedPermit | null> {
  try {
    const { r, s, yParity } = parseSignature(signature);
    const v = 27 + yParity;
    await client.simulateContract({ address: token, abi: PERMIT_ABI, functionName: "permit", args: [owner, spender, value, deadline, v, r, s] });
    return { v, r, s };
  } catch {
    return null;
  }
}
