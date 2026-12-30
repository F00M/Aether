import { encodeFunctionData, parseAbi } from "viem";

import { AUSD as LISTED, getToken } from "../config/tokens";
import { notDeployed } from "./notDeployed";
import type { PermitTerms, PermitWithDeadline } from "./permit";
import { AETHER_AGGREGATOR } from "./quoteConfig";
import { client } from "./quoteProviders";
import type { Route, Token } from "./types";

/**
 * aUSD, Aether's dollar: minted by paying in USDC and burned to take the USDC out again, one for one
 * and with no fee. The USDC waits in the token's own contract, which has no owner.
 */
export const AUSD = LISTED as Token;
export const USDC = getToken("USDC") as Token;
const AUSD_ADDRESS = AUSD.address as `0x${string}`;
const PAID_IN = USDC.address as `0x${string}`;
/** What the wallet has to sign to mint: USDC names itself this way in its signature domain. */
export const USDC_TERMS: PermitTerms = { token: PAID_IN, symbol: USDC.symbol, spender: AUSD_ADDRESS, domain: { name: "USDC", version: "2" } };

const AUSD_ABI = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function paused() view returns (bool)",
  "function mint(address to, uint256 amount)",
  "function mintWithPermit(address to, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function redeem(address to, uint256 amount)",
]);

/** `paused` while the issuer of USDC has stopped every transfer of it: nothing can be minted or redeemed then. */
export type AusdReserve = { supply: bigint; reserve: bigint; paused: boolean };
export type AusdHoldings = { usdc: bigint; ausd: bigint };

/** null while there is no aUSD contract at its address. */
export async function loadAusdReserve(): Promise<AusdReserve | null> {
  const [supply, reserve, paused] = await client.multicall({
    contracts: [
      { address: AUSD_ADDRESS, abi: AUSD_ABI, functionName: "totalSupply" },
      { address: PAID_IN, abi: AUSD_ABI, functionName: "balanceOf", args: [AUSD_ADDRESS] },
      { address: PAID_IN, abi: AUSD_ABI, functionName: "paused" },
    ],
  });
  if (reserve.status !== "success") throw reserve.error;
  if (supply.status === "success") return { supply: supply.result, reserve: reserve.result, paused: paused.result === true };
  if (notDeployed(supply.error)) return null;
  throw supply.error;
}

const VERSION_ABI = parseAbi(["function VERSION() view returns (string)"]);
/** The diamond mints and redeems aUSD within a swap since this version of AetherSwapFacet. */
const SWAPS_SINCE = [3, 7, 0];
const SWAPPABLE_TTL_MS = 60_000;

const versionReaches = (version: string, wanted: number[]) => {
  const parts = version.split(".").map(Number);
  const at = wanted.findIndex((part, index) => parts[index] !== part);
  return at < 0 || parts[at] > wanted[at];
};

let swappable = false;
let swappableKnown = false;
let swappableReadAt = 0;
let swappableRead: Promise<boolean> | null = null;

async function readSwappable(): Promise<boolean> {
  const [version, reserve] = await Promise.all([
    client.readContract({ address: AETHER_AGGREGATOR as `0x${string}`, abi: VERSION_ABI, functionName: "VERSION" }),
    loadAusdReserve(),
  ]);
  return reserve !== null && !reserve.paused && versionReaches(version, SWAPS_SINCE);
}

/**
 * Whether a swap can go through aUSD right now, read at most once a minute. It then trades as USDC
 * does, mint or redemption included. Rejects only when that has never been read.
 */
export function loadAusdSwappable(): Promise<boolean> {
  if (Date.now() - swappableReadAt < SWAPPABLE_TTL_MS) return Promise.resolve(swappable);
  swappableRead ??= readSwappable()
    .then(
      (answer) => {
        swappable = answer;
        swappableKnown = true;
        swappableReadAt = Date.now();
        return answer;
      },
      (error) => {
        if (!swappableKnown) throw error;
        return swappable;
      },
    )
    .finally(() => {
      swappableRead = null;
    });
  return swappableRead;
}

/** The last answer of `loadAusdSwappable`; false before the first. */
export const isAusdSwappable = () => swappable;

/** Reads it again now: the user asked for fresh prices, or a trade just failed its check. */
export function recheckAusdSwappable() {
  swappableReadAt = 0;
  loadAusdSwappable().catch(() => {});
}

/** True from `recheckAusdSwappable` until its answer: the last one may no longer hold. */
export const isAusdInDoubt = () => swappableKnown && swappableReadAt === 0;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const isAusd = (token: { address: string }) => same(token.address, AUSD_ADDRESS);

/** Whether going from one address to the other is a mint or a redemption of aUSD. */
export const isAusdStep = (from: string, to: string) =>
  (same(from, AUSD_ADDRESS) && same(to, PAID_IN)) || (same(from, PAID_IN) && same(to, AUSD_ADDRESS));

/** Swapping aUSD and USDC for each other as a route: one step, at the aUSD contract. */
export const ausdRoute = (to: string, amount: string): Route => ({
  type: "path",
  percent: 100,
  fee: 0,
  hops: 1,
  legs: [{ protocol: "ausd", fee: 0, node: to.toLowerCase() }],
  amountIn: amount,
  amountOut: amount,
});

export async function loadAusdHoldings(account: `0x${string}`): Promise<AusdHoldings> {
  const [usdc, ausd] = await client.multicall({
    allowFailure: false,
    contracts: [
      { address: PAID_IN, abi: AUSD_ABI, functionName: "balanceOf", args: [account] },
      { address: AUSD_ADDRESS, abi: AUSD_ABI, functionName: "balanceOf", args: [account] },
    ],
  });
  return { usdc, ausd };
}

/** Pays `amount` of USDC in. With a signed permit it needs no approval first. */
export function buildAusdMintCall(account: `0x${string}`, amount: bigint, permit: PermitWithDeadline | null) {
  const data = permit
    ? encodeFunctionData({ abi: AUSD_ABI, functionName: "mintWithPermit", args: [account, amount, permit.deadline, permit.v, permit.r, permit.s] })
    : encodeFunctionData({ abi: AUSD_ABI, functionName: "mint", args: [account, amount] });
  return { to: AUSD_ADDRESS, data };
}

export const buildAusdRedeemCall = (account: `0x${string}`, amount: bigint) => ({
  to: AUSD_ADDRESS,
  data: encodeFunctionData({ abi: AUSD_ABI, functionName: "redeem", args: [account, amount] }),
});
