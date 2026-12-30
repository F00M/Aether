"use client";

import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { erc20Abi, formatUnits, parseUnits } from "viem";
import { useAccount, useBalance, useGasPrice, usePublicClient, useReadContracts, useSignTypedData, useSwitchChain } from "wagmi";

import { LiquidityRange } from "@/components/pools/liquidity-range";
import {
  ETH,
  FAR_OFF,
  currentPrice,
  formatPriceValue,
  formatTokenAmount,
  fromMarket,
  isFullRange,
  orientationOf,
  shareLabel,
  shownPriceAtTick,
  shownRange,
  tickAtShownPrice,
} from "@/components/pools/pool-format";
import { MissingNote, OffMarketWarning } from "@/components/pools/pool-parts";
import { TxNotice, describeError, type TxState } from "@/components/pools/tx-state";
import { useApproval } from "@/components/pools/use-approval";
import { useUsdcPriceReads } from "@/components/pools/use-usdc-prices";
import { Segmented } from "@/components/ui/segmented";
import { notify } from "@/components/ui/toaster";
import { TokenIcon } from "@/components/ui/token-icon";
import { useSendTransaction } from "@/hooks/useSendTransaction";
import { sanitizeAmount, trimDecimals } from "@/lib/amount-input";
import { gasToSend } from "@/lib/gas";
import { refreshAfterLiquidity } from "@/lib/queries";
import { buildMintCall, deadlineIn, isNative, isWeth, planDeposit, wethPayableInEth, withHeadroom, withTolerance, type Pool } from "@/swap/liquidity";
import { V2_SPENDER, buildV2AddCall, planV2Deposit } from "@/swap/liquidityV2";
import { PERMIT2, buildV4MintCall, permitFor, permitTypedData } from "@/swap/liquidityV4";
import { openedPool } from "@/swap/newPool";
import { liquidityAt, type LiquidityProfile } from "@/swap/poolData";
import { marketPrice } from "@/swap/poolPrices";
import { V3_POSITION_MANAGER, WETH } from "@/swap/quoteConfig";
import type { Token } from "@/swap/types";
import { fullRangeTicks, nearestUsableTick, rangeSides, tickAtPrice } from "@/swap/v3Math";

const SEPOLIA_ID = 11155111;
// Who the tokens are approved to: V2's router and V3's position manager take them themselves, V4's
// position manager through Permit2.
const SPENDER = { v2: V2_SPENDER, v3: V3_POSITION_MANAGER as `0x${string}`, v4: PERMIT2 };
// How far the price may move between signing and landing before the deposit reverts instead.
const TOLERANCE_BPS = 100n;
// A pool this far from the market takes an explicit yes, as a swap with a severe price impact does.
const SEVERELY_OFF = 0.15;
const DEADLINE_SECONDS = 1200;
// Kept back when ETH pays for a deposit: the transaction's own gas.
const ETH_GAS_RESERVE = 5_000_000_000_000_000n;
// The gas limit of making a pool. A V2 or V3 pool is a contract of its own, and deploying it takes most of this.
const NEW_POOL_GAS = { v2: 27_000_000n, v3: 47_000_000n, v4: 2_500_000n };
const PRESETS = [
  { id: "full", label: "Full", spread: null },
  { id: "50", label: "±50%", spread: 0.5 },
  { id: "25", label: "±25%", spread: 0.25 },
  { id: "10", label: "±10%", spread: 0.1 },
  { id: "5", label: "±5%", spread: 0.05 },
] as const;
type PresetId = (typeof PRESETS)[number]["id"];
type Side = 0 | 1;
type Edge = "low" | "high";

/** What the form says at each step: a deposit, or the first one, which makes the pool. */
const DEPOSIT = {
  action: "add liquidity",
  checking: "Checking the deposit…",
  refusal: "This deposit would fail right now — the pool price has just moved. Try again.",
  confirm: "Confirm the deposit in your wallet…",
  sent: "Adding liquidity…",
  submitted: "Deposit submitted",
  failed: "Deposit failed",
  reverted: "The deposit reverted on-chain",
  unsent: "The deposit could not be sent.",
};
const CREATION: typeof DEPOSIT = {
  action: "create pool",
  checking: "Checking the new pool…",
  refusal: "This pool cannot be created right now. Someone may have just made it, or one of its tokens does not allow this deposit.",
  confirm: "Confirm the new pool in your wallet…",
  sent: "Creating the pool…",
  submitted: "New pool submitted",
  failed: "The pool was not created",
  reverted: "The transaction reverted on-chain, so the pool was not created",
  unsent: "The pool could not be created.",
};
const capitalized = (text: string) => text[0].toUpperCase() + text.slice(1);

/** The ERC-20 to read a balance and allowance from. Native ETH has neither: that side reads WETH's and ignores them. */
const erc20Of = (token: Token) => (isNative(token) ? WETH : token.address) as `0x${string}`;

const SHOWN_DECIMALS = 8;
/** The amount that follows from the one typed in, to the nearest decimal shown: 0.625, not 0.62499999. */
const derivedText = (amount: bigint, decimals: number) =>
  trimDecimals(formatUnits(decimals > SHOWN_DECIMALS ? amount + 5n * 10n ** BigInt(decimals - SHOWN_DECIMALS - 1) : amount, decimals), SHOWN_DECIMALS);

/** Ticks for a band of ±spread around the current price, snapped to the pool's spacing. */
function ticksAround(pool: Pool, spread: number): [number, number] {
  const orientation = orientationOf(pool);
  const price = currentPrice(pool, orientation);
  const a = nearestUsableTick(tickAtShownPrice(pool, orientation, price * (1 - spread)), pool.tickSpacing);
  const b = nearestUsableTick(tickAtShownPrice(pool, orientation, price * (1 + spread)), pool.tickSpacing);
  const [lower, upper] = a < b ? [a, b] : [b, a];
  return upper > lower ? [lower, upper] : [lower, lower + pool.tickSpacing];
}

const presetTicks = (pool: Pool, spread: number | null) => (spread === null ? fullRangeTicks(pool.tickSpacing) : ticksAround(pool, spread));

/** The liquidity curve is kept by tick; the plot asks for it by shown price. */
function curveLookup(profile: LiquidityProfile, pool: Pool) {
  const { inverted } = orientationOf(pool);
  return (shown: number) => Number(liquidityAt(profile, tickAtPrice(inverted ? 1 / shown : shown, pool.token0.decimals, pool.token1.decimals)));
}

/**
 * Adds liquidity to `pool`: fix the amount of one token, and the other follows. On V3 and V4 that
 * opens a position in a range picked on the pool's liquidity curve; on V2 it is a share of the pool,
 * spread over every price. A pool that does not exist yet is made with its first deposit: `pool` is
 * then what it will be (see swap/newPool.ts), and `onCreated` gets it as it came out.
 */
export function AddLiquidityForm({
  pool,
  profile,
  owned,
  startInEth = true,
  onWorking,
  onCreated,
}: {
  pool: Pool;
  /** The pool's liquidity across prices, once it is read. V2 has none. */
  profile: LiquidityProfile | undefined;
  /** The liquidity the wallet already has in the pool. */
  owned: bigint;
  /** Whether a WETH side is paid in ETH until the box says otherwise. */
  startInEth?: boolean;
  /** Told when a deposit gets under way, and when it is over. */
  onWorking?: (working: boolean) => void;
  onCreated?: (pool: Pool) => void;
}) {
  const { address, chain } = useAccount();
  const publicClient = usePublicClient();
  const queryClient = useQueryClient();
  const { openConnectModal } = useConnectModal();
  const { switchChainAsync } = useSwitchChain();
  const { sendTransactionAsync } = useSendTransaction();
  const { signTypedDataAsync } = useSignTypedData();
  const isV2 = pool.version === "v2";
  const isV4 = pool.version === "v4";
  const spender = SPENDER[pool.version];
  const creates = Boolean(onCreated);
  const says = creates ? CREATION : DEPOSIT;

  const orientation = orientationOf(pool);
  const price = currentPrice(pool, orientation);
  const tokens: [Token, Token] = [pool.token0, pool.token1];
  // The base token is entered first: that is the one the price is quoted for.
  const order: [Side, Side] = orientation.inverted ? [1, 0] : [0, 1];

  // Whoever opens a pool is all the liquidity it has: over every price, it goes on trading wherever that goes.
  const [preset, setPreset] = useState<PresetId | null>(creates ? "full" : "10");
  const [ticks, setTicks] = useState<[number, number]>(() => ticksAround(pool, 0.1));
  // While a new pool's price is still being set, a preset keeps to it.
  const following = creates ? PRESETS.find((entry) => entry.id === preset) : undefined;
  const [tickLower, tickUpper] = following ? presetTicks(pool, following.spread) : ticks;
  const [fixed, setFixed] = useState<{ side: Side; text: string }>({ side: order[0], text: "" });
  const [payWithEth, setPayWithEth] = useState(startInEth);
  const [tx, setTx] = useState<TxState>({ kind: "idle" });
  const approve = useApproval(setTx);

  // Anyone can push a pool's price, wait for a deposit at it and trade it back. A pool being made is
  // left out: its price is its maker's own, and is checked where it is typed (see create-pool-view.tsx).
  const { prices, incomplete, retry: retryPrices } = useUsdcPriceReads({ refresh: !creates, without: pool.id });
  const market = prices && !creates ? marketPrice(prices, orientation.base, orientation.quote) : null;
  const ofMarket = market ? price / market : 1;
  const away = ofMarket - 1;
  const [acceptedAt, setAcceptedAt] = useState<number | null>(null);
  // The yes was to the price as it stood: one that has moved on since is asked about again.
  const accepted = acceptedAt !== null && Math.abs(ofMarket / acceptedAt - 1) <= FAR_OFF;
  const needsConsent = Math.abs(away) > SEVERELY_OFF;
  const checkingPrice = !creates && !prices;

  const usesEth = payWithEth && wethPayableInEth(pool);
  const paysEth = (side: Side) => isNative(tokens[side]) || (usesEth && isWeth(tokens[side]));

  const native = useBalance({ address, query: { enabled: Boolean(address) } });
  const gasPrice = useGasPrice({ query: { enabled: creates } });
  const account = address ?? "0x0000000000000000000000000000000000000000";
  const reads = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: erc20Of(pool.token0), abi: erc20Abi, functionName: "balanceOf", args: [account] },
      { address: erc20Of(pool.token1), abi: erc20Abi, functionName: "balanceOf", args: [account] },
      { address: erc20Of(pool.token0), abi: erc20Abi, functionName: "allowance", args: [account, spender] },
      { address: erc20Of(pool.token1), abi: erc20Abi, functionName: "allowance", args: [account, spender] },
    ],
    query: { enabled: Boolean(address) },
  });
  const balanceOf = (side: Side): bigint | null => {
    if (!address) return null;
    if (paysEth(side)) {
      if (native.data?.value === undefined) return null;
      // Twice the price of now, which is about what wallets offer.
      const kept = ETH_GAS_RESERVE + (creates ? NEW_POOL_GAS[pool.version] * 2n * (gasPrice.data ?? 0n) : 0n);
      return native.data.value > kept ? native.data.value - kept : 0n;
    }
    return reads.data ? (reads.data[side] as bigint) : null;
  };
  const allowanceOf = (side: Side): bigint => (reads.data ? (reads.data[2 + side] as bigint) : 0n);

  const { needs0, needs1 } = isV2 ? { needs0: true, needs1: true } : rangeSides(pool.tick, tickLower, tickUpper);
  const needs = [needs0, needs1] as const;
  let fixedAmount = 0n;
  try {
    fixedAmount = fixed.text ? parseUnits(fixed.text, tokens[fixed.side].decimals) : 0n;
  } catch {
    // More decimals than the token has: treated as no amount until it is corrected.
  }
  const plan =
    pool.version === "v2"
      ? planV2Deposit({ pool, amount: fixedAmount, side: fixed.side })
      : planDeposit({ pool, tickLower, tickUpper, amount: fixedAmount, side: fixed.side });
  const amounts: [bigint, bigint] = [plan.amount0, plan.amount1];
  // V2 and V3 are told the amounts and take no more than them. V4 is told the liquidity, and what
  // that costs follows the price until the deposit lands, so it is allowed a little above them.
  const mostTaken = (side: Side) => (isV4 ? withHeadroom(amounts[side], TOLERANCE_BPS) : amounts[side]);
  const shownAmount = (side: Side) =>
    fixed.side === side ? fixed.text : amounts[side] > 0n ? derivedText(amounts[side], tokens[side].decimals) : "";

  const [low, high] = shownRange(pool, orientation, tickLower, tickUpper);
  const fullRange = isFullRange(pool, tickLower, tickUpper);
  const unit = `${orientation.quote.symbol} per ${orientation.base.symbol}`;

  /** Moves one edge of the range to a tick, keeping the range at least one spacing wide. */
  const setEdge = (edge: Edge, tick: number) => {
    // On an inverted pool the lower shown price is the upper tick.
    const isLowerTick = (edge === "low") !== orientation.inverted;
    const snapped = nearestUsableTick(tick, pool.tickSpacing);
    setPreset(null);
    setTicks(isLowerTick ? [Math.min(snapped, tickUpper - pool.tickSpacing), tickUpper] : [tickLower, Math.max(snapped, tickLower + pool.tickSpacing)]);
  };
  const edgeTick = (edge: Edge) => ((edge === "low") !== orientation.inverted ? tickLower : tickUpper);
  /** One spacing step in the direction that raises (+1) or lowers (−1) the shown price. */
  const nudge = (edge: Edge, direction: 1 | -1) => setEdge(edge, edgeTick(edge) + direction * (orientation.inverted ? -1 : 1) * pool.tickSpacing);

  const choosePreset = (id: PresetId) => {
    const chosen = PRESETS.find((entry) => entry.id === id)!;
    setPreset(id);
    setTicks(presetTicks(pool, chosen.spread));
  };

  const liquidityAtPrice = useMemo(() => {
    // A new pool has the liquidity of its first deposit and no other.
    if (creates) return (shown: number) => (fullRange || (shown >= low && shown <= high) ? 1 : 0);
    return profile ? curveLookup(profile, pool) : undefined;
  }, [creates, fullRange, low, high, profile, pool]);

  const wrongNetwork = Boolean(address) && chain?.id !== SEPOLIA_ID;
  const short = ([0, 1] as const).find((side) => {
    const balance = balanceOf(side);
    return amounts[side] > 0n && balance !== null && amounts[side] > balance;
  });
  const needsApproval = (side: Side) => amounts[side] > 0n && !paysEth(side) && allowanceOf(side) < mostTaken(side);
  const busy = tx.kind === "working";

  /** V2 and V3 take the two amounts, or as much of them as fits the price when the deposit lands. */
  const directCall = (recipient: `0x${string}`) => {
    const [amount0, amount1] = amounts;
    const terms = {
      amount0Min: withTolerance(amount0, TOLERANCE_BPS),
      amount1Min: withTolerance(amount1, TOLERANCE_BPS),
      recipient,
      deadline: deadlineIn(DEADLINE_SECONDS),
      payWithEth: usesEth,
    };
    // V2's router makes the pool by itself when there is none.
    return pool.version === "v2"
      ? buildV2AddCall({ pool, amount0, amount1, ...terms })
      : buildMintCall({ pool, tickLower, tickUpper, amount0Desired: amount0, amount1Desired: amount1, ...terms, create: creates });
  };

  /** Permit2 passes the tokens on only with a signed permission; the wallet is asked for it here. */
  const v4Call = async (recipient: `0x${string}`) => {
    const deadline = deadlineIn(DEADLINE_SECONDS);
    const sides = ([0, 1] as const).filter((side) => amounts[side] > 0n);
    const permit = await permitFor(
      recipient,
      sides.filter((side) => !paysEth(side)).map((side) => ({ token: tokens[side].address as `0x${string}`, amount: mostTaken(side) })),
      deadline,
    );
    let signature: `0x${string}` | null = null;
    if (permit) {
      setTx({ kind: "working", label: "Sign the token permission in your wallet…" });
      signature = await signTypedDataAsync(permitTypedData(permit));
    }
    const ethSide = sides.find(paysEth);
    const most = ethSide === undefined ? 0n : mostTaken(ethSide);
    const spendable = ethSide === undefined ? null : balanceOf(ethSide);
    return buildV4MintCall({
      pool,
      tickLower,
      tickUpper,
      liquidity: plan.liquidity,
      amount0Max: mostTaken(0),
      amount1Max: mostTaken(1),
      // The headroom comes back, but it has to be there to be sent.
      value: spendable !== null && spendable < most ? spendable : most,
      recipient,
      deadline,
      payWithEth: usesEth,
      permit: permit && signature ? { data: permit, signature } : null,
      create: creates,
    });
  };

  const submit = async () => {
    if (!address) return openConnectModal?.();
    if (!publicClient) return;
    onWorking?.(true);
    try {
      if (wrongNetwork) {
        setTx({ kind: "working", label: "Switch to Sepolia in your wallet…" });
        await switchChainAsync({ chainId: SEPOLIA_ID });
        setTx({ kind: "idle" });
        return;
      }

      setTx({ kind: "working", label: says.checking });
      // Asked of the chain, not of the last read: an approval given in an attempt that was then
      // called off still stands, and must not be paid for twice.
      const spent = ([0, 1] as const).filter((side) => amounts[side] > 0n && !paysEth(side));
      const granted = await Promise.all(
        spent.map((side) => publicClient.readContract({ address: tokens[side].address as `0x${string}`, abi: erc20Abi, functionName: "allowance", args: [address, spender] })),
      );
      const missing = spent.filter((side, index) => granted[index] < mostTaken(side));
      for (const side of missing) {
        await approve({ token: tokens[side].address as `0x${string}`, symbol: tokens[side].symbol, spender, amount: mostTaken(side) });
        void reads.refetch();
      }

      setTx({ kind: "working", label: says.checking });
      const call = isV4 ? await v4Call(address) : directCall(address);
      setTx({ kind: "working", label: says.checking });
      // A deposit that would revert is caught here, not on-chain.
      const gas = await gasToSend(
        publicClient,
        { account: address, ...call },
        { afterApproval: missing.length > 0, refusal: says.refusal },
      );

      setTx({ kind: "working", label: says.confirm });
      const hash = await sendTransactionAsync({ ...call, gas });
      setTx({ kind: "working", label: says.sent });
      const pair = `${orientation.base.symbol} / ${orientation.quote.symbol}`;
      notify({ id: hash, hash, status: "pending", title: says.submitted, detail: pair });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      const added = creates ? "Pool created" : isV2 ? "Liquidity added" : "Position opened";
      notify({ id: hash, hash, status: receipt.status === "success" ? "success" : "error", title: receipt.status === "success" ? added : says.failed });
      if (receipt.status !== "success") throw new Error(says.reverted);
      if (onCreated) {
        setTx({ kind: "done", hash, label: added });
        onCreated(openedPool(pool, { ...plan, inRange: needs0 && needs1 }, receipt.logs));
      } else {
        setTx({ kind: "idle" });
        setFixed((current) => ({ ...current, text: "" }));
        setAcceptedAt(null);
      }
      refreshAfterLiquidity(queryClient);
    } catch (error) {
      void reads.refetch();
      if (creates) void queryClient.invalidateQueries({ queryKey: ["aether-pools-of"] });
      setTx({ kind: "error", message: describeError(error, says.unsent) });
    } finally {
      onWorking?.(false);
    }
  };

  const actionLabel = () => {
    if (!address) return "Connect wallet";
    if (wrongNetwork) return "Switch to Sepolia";
    if (plan.liquidity === 0n) return needs[fixed.side] ? (fixedAmount > 0n ? "Amount too small" : "Enter an amount") : `Enter a ${tokens[fixed.side === 0 ? 1 : 0].symbol} amount`;
    // Not while a deposit is on its way: the balances can already be without what it took.
    if (short !== undefined && !busy) return `Insufficient ${paysEth(short) ? "ETH" : tokens[short].symbol}`;
    if (checkingPrice) return "Checking the price…";
    const approvals = ([0, 1] as const).filter(needsApproval);
    return approvals.length ? `Approve ${approvals.map((side) => tokens[side].symbol).join(" + ")} & ${says.action}` : capitalized(says.action);
  };
  const disabled = busy || tx.kind === "done" || (Boolean(address) && !wrongNetwork && (plan.liquidity === 0n || short !== undefined || checkingPrice || (needsConsent && !accepted)));

  return (
    <div className="space-y-5">
      {creates && isV2 ? null : (
        <section>
          {creates ? null : (
            <dl className="space-y-2 rounded-field border border-line px-3.5 py-2.5 text-[13px]">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-ink-2">Current price</dt>
                <dd className="nums text-ink">
                  1 {orientation.base.symbol} = {formatPriceValue(price)} {orientation.quote.symbol}
                </dd>
              </div>
              {pool.version === "v2" ? (
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-ink-2">Your share of the pool</dt>
                  <dd className="nums text-ink">{shareLabel(owned + plan.liquidity, pool.supply + plan.liquidity)}</dd>
                </div>
              ) : null}
            </dl>
          )}
          {market && Math.abs(away) > FAR_OFF ? (
            <OffMarketWarning away={away} market={market} quote={orientation.quote} />
          ) : !creates && incomplete ? (
            <div className="mt-2">
              <MissingNote what="Some of the pools this price is checked against" onRetry={retryPrices} />
            </div>
          ) : !creates && prices && !market ? (
            <p className="mt-2 text-[13px] leading-relaxed text-ink-2">No other pool in the list says what this pair is worth, so this price could not be checked.</p>
          ) : null}

          {isV2 ? null : (
            <>
              <div className={creates ? "" : "mt-3"}>
                <LiquidityRange
                  low={low}
                  high={high}
                  price={price}
                  fullRange={fullRange}
                  inRange={needs0 && needs1}
                  liquidityAtPrice={liquidityAtPrice}
                  // One deposit is one flat block, which needs no more than half the height.
                  tallest={creates ? 0.5 : 1}
                  onChange={(edge, value) => setEdge(edge, tickAtShownPrice(pool, orientation, value))}
                  onNudge={nudge}
                />
              </div>

              <Segmented label="Range presets" size="sm" className="mt-3" value={preset} onChange={choosePreset} options={PRESETS.map((entry) => ({ value: entry.id, label: entry.label }))} />

              <div className="mt-3 grid grid-cols-2 gap-3">
                {(["low", "high"] as const).map((edge) => (
                  <PriceField
                    key={edge}
                    label={edge === "low" ? "Min price" : "Max price"}
                    unit={unit}
                    value={edge === "low" ? low : high}
                    current={price}
                    unbounded={fullRange}
                    onCommit={(value) => setEdge(edge, tickAtShownPrice(pool, orientation, value))}
                    onNudge={(direction) => nudge(edge, direction)}
                  />
                ))}
              </div>
            </>
          )}

          {needs0 && needs1 ? null : (
            <p className="mt-2.5 rounded-field border border-warn/25 bg-warn/8 px-3 py-2 text-[12px] leading-relaxed text-warn">
              The price is {shownPriceAtTick(pool, orientation, pool.tick) < low ? "below" : "above"} this range: the position takes only {tokens[needs0 ? 0 : 1].symbol} and earns nothing until the
              price enters it.
            </p>
          )}
        </section>
      )}

      <section>
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-[13px] font-medium text-ink-2">Deposit</h3>
          {wethPayableInEth(pool) ? (
            <label className="-my-2 flex min-h-10 cursor-pointer items-center gap-2.5 text-[13px] text-ink-2">
              <input type="checkbox" checked={payWithEth} onChange={(event) => setPayWithEth(event.target.checked)} className="size-[18px] accent-accent" />
              Pay with ETH
            </label>
          ) : null}
        </div>
        <div className="mt-2 space-y-2">
          {order.map((side) => {
            const token = tokens[side];
            const balance = balanceOf(side);
            const symbol = paysEth(side) ? "ETH" : token.symbol;
            return (
              <div key={side} className={`rounded-field border border-line bg-inset px-3.5 py-2.5 ${needs[side] ? "focus-within:border-accent/60" : "opacity-60"}`}>
                <div className="flex items-center justify-between gap-2 text-[13px] text-ink-2">
                  <span>{needs[side] ? symbol : `${symbol} — not needed in this range`}</span>
                  {balance !== null ? (
                    <button
                      type="button"
                      disabled={!needs[side] || balance === 0n}
                      onClick={() => setFixed({ side, text: formatUnits(balance, token.decimals) })}
                      // The padding is tap area only; the negative margin keeps the row's height.
                      className="nums -my-2.5 py-2.5 pl-3 transition-colors hover:text-accent disabled:hover:text-ink-2"
                    >
                      Balance: {formatTokenAmount(balance, token.decimals)}
                    </button>
                  ) : null}
                </div>
                <div className="mt-1 flex items-center gap-3">
                  <input
                    aria-label={`${symbol} amount`}
                    value={needs[side] ? shownAmount(side) : ""}
                    onChange={(event) => {
                      const text = sanitizeAmount(event.target.value);
                      if (text !== null) setFixed({ side, text });
                    }}
                    disabled={!needs[side]}
                    placeholder="0.0"
                    inputMode="decimal"
                    autoComplete="off"
                    className="amount-input min-w-0 flex-1 bg-transparent text-[22px] outline-none placeholder:text-ink-3 disabled:cursor-not-allowed"
                  />
                  <span className="flex shrink-0 items-center gap-1.5 text-[14px] font-medium">
                    <TokenIcon token={paysEth(side) ? ETH : token} size="sm" />
                    {symbol}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <div className="space-y-2.5">
        <TxNotice state={tx} />
        {needsConsent ? (
          <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-field border border-neg/22 bg-neg/8 px-3.5 py-2.5 text-[13px] leading-relaxed text-neg">
            <input type="checkbox" checked={accepted} disabled={busy} onChange={(event) => setAcceptedAt(event.target.checked ? ofMarket : null)} className="size-5 shrink-0 accent-neg" />
            <span>Deposit anyway, at {fromMarket(away)} the market price</span>
          </label>
        ) : null}
        <button
          type="button"
          onClick={submit}
          disabled={disabled}
          className={`h-[50px] w-full rounded-field text-[15px] font-medium transition-colors ${disabled ? "cursor-not-allowed bg-inset-2 text-ink-3" : "bg-ink text-on-fill hover:bg-ink/88"}`}
        >
          {actionLabel()}
        </button>
      </div>
    </div>
  );
}

/** A price that can be typed or stepped by one tick spacing; commits on blur or Enter. */
function PriceField({
  label,
  unit,
  value,
  current,
  unbounded,
  onCommit,
  onNudge,
}: {
  label: string;
  unit: string;
  value: number;
  /** The pool's price now: the field says how far from it this edge sits. */
  current: number;
  unbounded: boolean;
  onCommit: (value: number) => void;
  onNudge: (direction: 1 | -1) => void;
}) {
  // While the field is being edited its text is the user's; otherwise it shows the snapped price.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = unbounded ? (label === "Min price" ? "0" : "∞") : formatPriceValue(value);
  const commit = () => {
    const parsed = Number(draft);
    if (draft !== null && Number.isFinite(parsed) && parsed > 0) onCommit(parsed);
    setDraft(null);
  };
  const away = current > 0 ? (value / current - 1) * 100 : 0;
  // Finger-sized on a phone, compact with a pointer.
  const step = "flex h-9 flex-1 items-center justify-center rounded-lg border border-line bg-surface text-[15px] leading-none text-ink-2 transition-colors hover:border-line-2 hover:text-ink sm:size-7 sm:flex-none";

  return (
    <div className="rounded-field border border-line bg-inset px-3 py-2.5 focus-within:border-accent/60">
      <label className="block text-[12px] text-ink-2">
        <span className="flex items-center justify-between gap-2">
          {label}
          {unbounded || !Number.isFinite(away) ? null : (
            <span className="nums text-[12px] text-ink-3">
              {away >= 0 ? "+" : "−"}
              {Math.abs(away) >= 1000 ? Math.round(Math.abs(away)).toLocaleString("en-US") : Math.abs(away).toFixed(1)}%
            </span>
          )}
        </span>
        <input
          value={draft ?? shown}
          onFocus={() => setDraft(unbounded ? "" : String(Number(value.toPrecision(8))))}
          onChange={(event) => {
            const text = sanitizeAmount(event.target.value);
            if (text !== null) setDraft(text);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          inputMode="decimal"
          autoComplete="off"
          className="amount-input mt-1 block w-full min-w-0 bg-transparent text-[18px] text-ink outline-none"
        />
      </label>
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <span className="text-[12px] leading-tight text-ink-3">{unit}</span>
        <span className="flex w-full gap-1 sm:ml-auto sm:w-auto">
          <button type="button" aria-label={`Lower the ${label.toLowerCase()}`} onClick={() => onNudge(-1)} className={step}>
            −
          </button>
          <button type="button" aria-label={`Raise the ${label.toLowerCase()}`} onClick={() => onNudge(1)} className={step}>
            +
          </button>
        </span>
      </div>
    </div>
  );
}
