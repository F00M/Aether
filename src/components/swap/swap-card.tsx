"use client";

import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { encodeFunctionData, formatUnits, parseUnits } from "viem";
import {
  useAccount,
  useBalance,
  usePublicClient,
  useReadContract,
  useSwitchChain,
  useWaitForTransactionReceipt,
  useWriteContract,
} from "wagmi";

import { useAusdTransaction, type AusdMode } from "@/components/ausd/ausd-transaction";
import { describeError } from "@/components/pools/tx-state";
import { ExecutionSteps, type ExecStep } from "@/components/swap/execution-steps";
import { RoutesPanel } from "@/components/swap/routes-panel";
import { TokenSelector } from "@/components/swap/token-selector";
import { PageTitle } from "@/components/page";
import { notify } from "@/components/ui/toaster";
import { TokenIcon } from "@/components/ui/token-icon";
import { TOKENS } from "@/config/tokens";
import {
  useQuote,
  UNISWAP_API_ROUTER,
  isEthWethPair,
  invalidateQuoteCache,
  deadPoolIds,
  rememberRouteFailures,
  withDeadRouteKeys,
} from "@/hooks/useQuote";
import { useSendTransaction } from "@/hooks/useSendTransaction";
import {
  AETHER_AGGREGATOR,
  TX_GAS_CAP,
  WETH_ADDRESS,
  MAX_UINT256,
  ERC20_ABI,
  WETH_ABI,
  AETHER_AGGREGATOR_ABI,
  findExecutableAetherParams,
  classifyFailingRoutes,
} from "@/swap/aetherBuilder";
import { sanitizeAmount } from "@/lib/amount-input";
import { formatAmount, formatFee } from "@/lib/format";
import { withRoom } from "@/lib/gas";
import { ausdSwappableQuery } from "@/lib/queries";
import { autoVenue, worthItsApproval, type VenueExtraTxs } from "@/lib/venue";
import { RefreshButton } from "@/components/ui/refresh-button";
import { isAusd, isAusdStep, recheckAusdSwappable } from "@/swap/aetherUsd";
import { fetchLifiQuote, LIFI_DIAMOND } from "@/swap/lifi";
import { findRoutes, resaleLoss } from "@/swap/pathRouter";
import { invalidatePoolStates } from "@/swap/poolState";
import { fetchUniswapApiQuote, fetchUniswapApiSwap } from "@/swap/quoteEngine";
import type { LifiQuote, Quote, Route, Token, Venue } from "@/swap/types";

const SEPOLIA_ID = 11155111;
const NATIVE = "0x0000000000000000000000000000000000000000";
// Shares of the balance offered under the amount field; 100 is "Max".
const BALANCE_SHARES = [25, 50, 100] as const;
// Kept back when a share of an ETH balance is filled in: the swap's own gas still has to be paid.
const ETH_GAS_RESERVE = 5_000_000_000_000_000n; // 0.005 ETH
// Price impact, in percent, from which a swap is flagged, and from which it needs an explicit yes.
const HIGH_IMPACT_PCT = 3;
const SEVERE_IMPACT_PCT = 15;
// Fly (LI.FI's Sepolia swap tool) only accepts calldata its backend signed recently. When a wrap
// or approval ran first, the quote is re-fetched if it's older than this before the swap is sent.
const LIFI_CALLDATA_MAX_AGE_MS = 25_000;
// Pause before a LI.FI quote that fell short at click time is asked for again.
const LIFI_RETRY_MS = 1_000;
// A refresh stops waiting for the wallet's reads after this long; they still land when they answer.
const REFRESH_WAIT_MS = 10_000;
// Re-reads of the allowance after the last approval confirmed, 1.5 s apart, before "Approve & Swap"
// stops waiting for it.
const MAX_ALLOWANCE_RECHECKS = 4;
// How long the swap button waits for Uniswap and LI.FI once Aether's full scan is in. LI.FI gives
// up on its own after 12 s per attempt; this keeps a venue that never answers from holding the
// swap forever.
const VENUE_WAIT_MS = 15_000;
// The From balance is re-read about once per Sepolia block, so a change made elsewhere (another
// tab, a wallet) or a read that hit a node a block behind corrects itself.
const BALANCE_REFRESH_MS = 12_000;
const NO_GRANTS = { missing: false, unknown: false };
/** What a trade is called, and the button while it is on its way. */
const PROGRESS = { Swap: "Swapping…", Wrap: "Wrapping…", Unwrap: "Unwrapping…" } as const;
type Action = keyof typeof PROGRESS;

/** What the aUSD contract does for a swap of USDC and aUSD, one for one; null for any other pair. */
function ausdModeOf(tokenIn: Token, tokenOut: Token): AusdMode | null {
  if (!isAusdStep(tokenIn.address, tokenOut.address)) return null;
  return isAusd(tokenOut) ? "mint" : "redeem";
}

/** ETH and WETH change into each other one for one, which is no swap: no route, no fee, no minimum. */
function actionOf(tokenIn: Token, tokenOut: Token): Action {
  if (isEthWethPair(tokenIn, tokenOut)) return tokenIn.address === "ETH" ? "Wrap" : "Unwrap";
  return "Swap";
}

function isUserRejection(error: unknown): boolean {
  const e = error as { name?: string; shortMessage?: string; message?: string };
  return (
    e?.name === "UserRejectedRequestError" ||
    /user rejected|user denied|rejected the request/i.test(`${e?.shortMessage ?? ""} ${e?.message ?? ""}`)
  );
}

const AMOUNT_MAX_PX = 30;
const AMOUNT_MIN_PX = 16;
// Advance width of the mono face as a fraction of its font size; tabular-nums makes it uniform,
// so the width of an amount is exactly chars * ratio * fontSize.
const MONO_CHAR_RATIO = 0.6;

// The measurement needs a layout, which the server render doesn't have; useLayoutEffect would only
// warn there.
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * The amount fields keep full precision, which on a phone is wider than the field. Shrinking the
 * digits to fit keeps every one of them readable instead of clipping the tail. The element's own
 * width comes from flex-1, not from its text, so resizing the text can't feed back into it.
 */
function useAmountFontSize<T extends HTMLElement>(text: string) {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState(AMOUNT_MAX_PX);

  useIsomorphicLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const fit = () => {
      const available = element.clientWidth;
      if (!available) return;
      const ideal = available / (Math.max(text.length, 1) * MONO_CHAR_RATIO);
      setSize(Math.max(AMOUNT_MIN_PX, Math.min(AMOUNT_MAX_PX, Math.floor(ideal))));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  return [ref, size] as const;
}

export function SwapCard() {
  const { address, isConnected, isReconnecting, chain } = useAccount();
  const publicClient = usePublicClient();
  const { openConnectModal } = useConnectModal();

  const [tokenIn, setTokenIn] = useState<Token>(() => (TOKENS as Token[])[0]);
  const [tokenOut, setTokenOut] = useState<Token>(() => (TOKENS as Token[])[1]);
  const [amountIn, setAmountIn] = useState("");
  const [selectorFor, setSelectorFor] = useState<"in" | "out" | null>(null);
  const [approvalStep, setApprovalStep] = useState<
    "idle" | "erc20"
  >("idle");
  // Set by a click on "Approve & Swap": once the grants are on chain and read back, the swap is
  // sent without a second click. Cleared when it is sent, given up, or the form changes.
  const [swapAfterApproval, setSwapAfterApproval] = useState(false);
  // The swap that click was for, and whether it goes to the aUSD contract, which has an approval of its own.
  const pressedSwap = useRef({ key: "", mint: false });
  // Re-reads of the allowance after the last grant confirmed, while the node still shows the old one.
  const [allowanceRechecks, setAllowanceRechecks] = useState(0);
  // The quote run whose wait for the outside venues ran out (VENUE_WAIT_MS).
  const [venueWaitOverRun, setVenueWaitOverRun] = useState<number | null>(null);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [venueNote, setVenueNote] = useState<string | null>(null);
  // Set when a swap click discovers the displayed quote is a stale pool snapshot (price moved
  // down). Kept in its own state so the auto-clear on quote change doesn't wipe it before the
  // user can read why their swap did not execute.
  const [priceMovedNote, setPriceMovedNote] = useState<string | null>(null);
  const [isPreflighting, setIsPreflighting] = useState(false);
  const [blockedRouteKeys, setBlockedRouteKeys] = useState<string[]>([]);
  // Set when the execute-via-API path errored (endpoint down / calldata rejected): execution and
  // approvals fall back to the aggregator for this pair+amount instead of failing the same way
  // on every click. Reset on token/amount change like the other per-quote state.
  const [apiExecBroken, setApiExecBroken] = useState(false);
  // Same idea for LI.FI: its execution failed (or it stopped quoting at click time) for this
  // pair+amount, so the selection falls back to the next best venue.
  const [lifiExecBroken, setLifiExecBroken] = useState(false);
  // The user's explicit route pick from the routes panel; null = follow the best route.
  const [pinnedVenue, setPinnedVenue] = useState<Venue | null>(null);
  /** Up from the click until that approval and swap are over: a late Aether price waits for it. */
  const holdQuoteRef = useRef(false);
  const [execSteps, setExecSteps] = useState<ExecStep[] | null>(null);
  const keepFinishedSteps = useRef(false);
  const [isExecutingLifi, setIsExecutingLifi] = useState(false);
  // The user's explicit yes to a swap whose price impact is severe. Per pair+amount, like the rest.
  const [impactAccepted, setImpactAccepted] = useState(false);
  // A press on refresh is still re-reading the balance and allowances.
  const [refreshing, setRefreshing] = useState(false);
  // The user's tap on the rate, which shows it the other way round.
  const [rateTapped, setRateTapped] = useState(false);

  // Percent. No swap is ever sent with a minimum below the one this puts on screen.
  const activeSlippage = "0.5";
  const {
    quote: found,
    loading: quoteLoading,
    error: quoteError,
    refresh,
  } = useQuote({
    tokenIn,
    tokenOut,
    amountIn,
    slippage: activeSlippage,
    swapper: address,
    blockedRouteKeys,
    holdRef: holdQuoteRef,
  });

  const {
    sendTransactionAsync,
    data: txHash,
    error: swapSendError,
    isPending: swapAwaitingWallet,
  } = useSendTransaction();
  // A second sender for LI.FI's side steps (wrap / approve / unwrap), so the notice and the
  // post-swap refresh keep tracking only the swap itself.
  const { sendTransactionAsync: sendStepTransaction } = useSendTransaction();
  const { status: receiptStatus } = useWaitForTransactionReceipt({ hash: txHash });
  // A swap click is being handled: checks, gas estimate and wallet prompt. The ref stops a second
  // click in the same instant; the state keeps the button busy until the wallet hands back a hash.
  const swapLock = useRef(false);
  const [swapStarting, setSwapStarting] = useState(false);
  // The swap the wallet sent last, followed to its receipt. Set in the same update that ends
  // `swapStarting`, so the button never shows "Swap" between the two.
  const [sentSwapHash, setSentSwapHash] = useState<`0x${string}`>();
  const { status: sentSwapStatus } = useWaitForTransactionReceipt({ hash: sentSwapHash });
  // aUSD and USDC are swapped at the aUSD contract, as on its page. USDC is approved once here, like
  // every token on this card, where that page has each amount signed for.
  const ausd = useAusdTransaction();
  // Read ahead of the token list, which names aUSD only while it can be swapped.
  useQuery(ausdSwappableQuery());
  // From the click until the receipt the swap button is busy, so the same swap can't go out twice.
  const swapInFlight =
    swapStarting ||
    ausd.busy ||
    swapAwaitingWallet ||
    (Boolean(sentSwapHash) && sentSwapStatus === "pending") ||
    (Boolean(txHash) && receiptStatus === "pending");
  useEffect(() => {
    holdQuoteRef.current = swapAfterApproval || swapInFlight;
  }, [swapAfterApproval, swapInFlight]);

  const { writeContract, data: pendingTxHash, error: approveSendError } = useWriteContract();
  const { status: pendingStatus } = useWaitForTransactionReceipt({ hash: pendingTxHash });

  const isETH = tokenIn.address === "ETH";
  const action = actionOf(tokenIn, tokenOut);
  const isWrap = action !== "Swap";
  const ausdPair = ausdModeOf(tokenIn, tokenOut);
  const tokenAddress = (isETH ? WETH_ADDRESS : tokenIn.address) as `0x${string}`;

  // What the click asked for. The form can show another pair by the time the swap confirms, so the
  // notice and the busy button name the swap that was sent, not the one on screen.
  const [started, setStarted] = useState<{ action: Action; detail: string }>({ action: "Swap", detail: "" });
  const sentNotice = useRef<{ hash: string; action: string; detail: string } | null>(null);
  // One small notice per transaction, in the corner: sent, then confirmed or failed.
  useEffect(() => {
    if (!txHash) return;
    if (sentNotice.current?.hash !== txHash) sentNotice.current = { hash: txHash, ...started };
    const { action, detail } = sentNotice.current;
    notify({
      id: txHash,
      hash: txHash,
      status: receiptStatus === "success" ? "success" : receiptStatus === "error" ? "error" : "pending",
      title: `${action} ${receiptStatus === "success" ? "confirmed" : receiptStatus === "error" ? "failed" : "submitted"}`,
      detail,
    });
  }, [txHash, receiptStatus, started]);
  useEffect(() => {
    if (!pendingTxHash) return;
    notify({
      id: pendingTxHash,
      hash: pendingTxHash,
      status: pendingStatus === "success" ? "success" : pendingStatus === "error" ? "error" : "pending",
      title: `Approval ${pendingStatus === "success" ? "confirmed" : pendingStatus === "error" ? "failed" : "submitted"}`,
      // The form can show another token by the time it confirms: the notice then keeps the first.
      detail: pendingStatus === "pending" ? tokenIn.symbol : undefined,
    });
  }, [pendingTxHash, pendingStatus, tokenIn.symbol]);

  // Allowances every venue's swap pulls through, read for all of them so the auto-pick can count
  // the approvals each one still needs (lib/venue.ts) before it decides which one executes:
  // - Aether's diamond takes a direct ERC-20 allowance. Every route the router builds runs through
  //   it, V4 hops included (the diamond calls the Universal Router itself).
  // - The Uniswap API is called with Permit2 disabled, so its /swap always targets the API's proxy
  //   router, which pulls with a plain transferFrom and needs only a direct allowance.
  const allowanceReadsOn = Boolean(address) && !isETH && !isWrap;
  const {
    data: aetherAllowance,
    isError: aetherAllowanceFailed,
    refetch: refetchAetherAllowance,
  } = useReadContract({
    address: isETH ? undefined : (tokenIn.address as `0x${string}`),
    abi: ERC20_ABI,
    functionName: "allowance",
    args: isETH ? undefined : [address, AETHER_AGGREGATOR],
    query: { enabled: allowanceReadsOn },
  });
  const {
    data: apiRouterAllowance,
    isError: apiRouterAllowanceFailed,
    refetch: refetchApiRouterAllowance,
  } = useReadContract({
    address: isETH ? undefined : (tokenIn.address as `0x${string}`),
    abi: ERC20_ABI,
    functionName: "allowance",
    args: isETH ? undefined : [address, UNISWAP_API_ROUTER],
    query: { enabled: allowanceReadsOn },
  });
  // The aUSD contract takes USDC itself.
  const mintReadOn = allowanceReadsOn && ausdPair === "mint";
  const {
    data: mintAllowance,
    isError: mintAllowanceFailed,
    refetch: refetchMintAllowance,
  } = useReadContract({
    address: tokenIn.address as `0x${string}`,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [address, tokenOut.address],
    query: { enabled: mintReadOn },
  });
  // Re-reads the allowances the venues pull through, after an approval or a swap moved them.
  const refetchAllowances = useEffectEvent(() => {
    if (!allowanceReadsOn) return;
    refetchApiRouterAllowance();
    refetchAetherAllowance();
    if (mintReadOn) refetchMintAllowance();
  });

  /**
   * Grants still missing per venue, as separate flags so the button and the approve handler agree
   * on what to do next instead of re-deriving it. `unknown` = an allowance is still being read:
   * neither "approve" nor "swap" is offered until it is known. A read that failed counts as
   * missing, so the user can still grant it.
   */
  const venueGrants = useMemo(() => {
    const none = { aether: NO_GRANTS, api: NO_GRANTS, mint: NO_GRANTS };
    if (!allowanceReadsOn || !amountIn) return none;
    let amountInWei: bigint;
    try {
      amountInWei = parseUnits(amountIn, tokenIn.decimals);
    } catch {
      return none;
    }
    const below = (allowance: unknown, failed: boolean) =>
      allowance === undefined
        ? { missing: failed, unknown: !failed }
        : { missing: BigInt(allowance as bigint) < amountInWei, unknown: false };

    return {
      aether: below(aetherAllowance, aetherAllowanceFailed),
      api: below(apiRouterAllowance, apiRouterAllowanceFailed),
      mint: mintReadOn ? below(mintAllowance, mintAllowanceFailed) : NO_GRANTS,
    };
  }, [
    allowanceReadsOn,
    amountIn,
    tokenIn.decimals,
    aetherAllowance,
    aetherAllowanceFailed,
    apiRouterAllowance,
    apiRouterAllowanceFailed,
    mintReadOn,
    mintAllowance,
    mintAllowanceFailed,
  ]);
  // Approvals each venue still needs before its swap, for the auto-pick and the routes panel.
  const approvalTxs = useMemo<VenueExtraTxs>(
    () => ({
      aether: Number(venueGrants.aether.missing),
      api: Number(venueGrants.api.missing),
    }),
    [venueGrants],
  );
  const mintApprovalTxs = Number(venueGrants.mint.missing);
  const quote = worthItsApproval(found, approvalTxs, mintApprovalTxs);
  // One for one, sent to the contract that does it: always for ETH and WETH, and for USDC and aUSD
  // unless the pools have been found to pay more.
  const isConversion = isWrap || (ausdPair !== null && (!quote || Boolean(quote.isConversion)));
  const ausdMode = isConversion ? ausdPair : null;

  // Honest best price = winner takes execution. Every venue that can execute this trade right now
  // is compared on what the wallet receives: Aether's split, the Uniswap Trading API (its own
  // calldata → Universal Router) and LI.FI (its calldata → the Diamond, output already net of
  // LI.FI's fee). The best one executes unless the user pinned another in the routes panel.
  // Approvals must follow the winner.
  const lifiQuote = quote?.lifiQuote && !quote.lifiQuote.unavailable ? quote.lifiQuote : null;
  const venueOuts = useMemo(() => {
    const outs: Partial<Record<Venue, bigint>> = {};
    if (!quote || quote.provisional || isWrap) return outs;
    if (!quote.incomplete) outs.aether = BigInt(quote.totalAmountOut);
    if (!apiExecBroken && quote.apiQuote?.raw) outs.api = BigInt(quote.apiQuote.amountOut);
    if (!lifiExecBroken && lifiQuote) outs.lifi = BigInt(lifiQuote.amountOut);
    return outs;
  }, [quote, isWrap, apiExecBroken, lifiExecBroken, lifiQuote]);
  const executableVenues = (Object.keys(venueOuts) as Venue[]);
  // Auto-pick waits for Aether's full scan and handicaps extra transactions (see lib/venue.ts).
  const bestVenue = autoVenue(quote, venueOuts, approvalTxs);
  // A venue's allowance is still being read: its approval count, and so the pick, may change.
  const grantsPending = venueGrants.aether.unknown || (venueOuts.api !== undefined && venueGrants.api.unknown);
  const activeVenue: Venue = pinnedVenue && venueOuts[pinnedVenue] !== undefined ? pinnedVenue : bestVenue;
  // Fast first paint is on screen and the full scan is still running.
  const refining = Boolean(quote && !quote.final && !quote.provisional);
  // Aether's full scan is in, but Uniswap or LI.FI hasn't answered yet, so the best venue may still
  // change. A venue the user picked by hand needs no wait.
  const pinnedReady = pinnedVenue !== null && venueOuts[pinnedVenue] !== undefined;
  const venuesAnswering = Boolean(
    quote?.final &&
      !quote.provisional &&
      !isWrap &&
      ausdPair === null &&
      !pinnedReady &&
      ((!apiExecBroken && !quote.apiQuote?.amountOut && !quote.apiUnavailable) || (!lifiExecBroken && quote.lifiQuote == null)),
  );
  const quoteRun = quote?.runId ?? -1;
  useEffect(() => {
    if (!venuesAnswering) return;
    const timer = setTimeout(() => setVenueWaitOverRun(quoteRun), VENUE_WAIT_MS);
    return () => clearTimeout(timer);
  }, [venuesAnswering, quoteRun]);
  // The quote on screen answers an earlier amount: the field changed and the new quote is still in
  // the typing debounce or on its way. Its routes carry the old amount, so it is shown but never sent.
  const quoteForOtherAmount = Boolean(quote?.amountIn !== undefined && amountIn && quote.amountIn !== amountIn);
  // An amount below the token's last decimal is 0 on chain, so no quote is coming for it.
  const amountTooSmall = Number.parseFloat(amountIn) > 0 && parseUnits(amountIn, tokenIn.decimals) === 0n;
  // Aether is still waiting for pools to answer and no other venue has a price: nothing to show yet.
  const unpriced = Boolean(quote?.incomplete && activeVenue === "aether");
  // An amount with no quote yet is one on its way, from the first render on: the loading flag only
  // turns on once the quote hook's effect has run, 300 ms after the last keystroke.
  const awaitingQuote =
    quoteLoading ||
    unpriced ||
    (!amountTooSmall && (quoteForOtherAmount || (!quote && !quoteError && Number.parseFloat(amountIn) > 0)));
  const lifiActive = activeVenue === "lifi";
  const apiWins = activeVenue === "api";

  // What the wallet receives on the venue that will execute — the output field, rate and minimum
  // follow the selection so the number on screen is never another venue's. Amounts come from the
  // raw totals: the 6-decimal strings dropped digits from small outputs. `exact` is every digit of
  // it, for the switch button: 0.000000458 UNI became "0.000000" there.
  const activeOut = useMemo(() => {
    if (!quote || unpriced) return null;
    // The quote's own amount: while a new amount is being quoted, the previous quote is still on
    // screen, and dividing its output by the new input showed a rate that never existed.
    const amountInNum = parseFloat(quote.amountIn ?? amountIn);
    const exactOf = (raw: string) => formatUnits(BigInt(raw), tokenOut.decimals);
    const fromRaw = (raw: string) => Number(exactOf(raw));
    const rateOf = (out: number) => (amountInNum > 0 ? out / amountInNum : 0);
    if (lifiActive && lifiQuote) {
      const out = fromRaw(lifiQuote.amountOut);
      return { exact: exactOf(lifiQuote.amountOut), out, min: fromRaw(lifiQuote.amountOutMin), rate: rateOf(out), via: "LI.FI" };
    }
    if (apiWins && quote.apiQuote) {
      const out = fromRaw(quote.apiQuote.amountOut);
      return { exact: exactOf(quote.apiQuote.amountOut), out, min: out * (1 - parseFloat(activeSlippage) / 100), rate: rateOf(out), via: "Uniswap" };
    }
    const out = fromRaw(quote.totalAmountOut);
    return { exact: exactOf(quote.totalAmountOut), out, min: parseFloat(quote.minOutFormatted), rate: rateOf(out), via: isWrap ? null : "Aether" };
  }, [quote, unpriced, lifiActive, lifiQuote, apiWins, amountIn, tokenOut.decimals, isWrap]);

  // What LI.FI or the Uniswap API pays, raw, when it is the one that executes. LI.FI's own fee is
  // shown on its own row, so it is no part of the price impact.
  const externalPaid = useMemo(() => {
    if (lifiActive && lifiQuote) return (BigInt(lifiQuote.amountOut) * 1_000_000n) / BigInt(Math.round((1 - lifiQuote.feePct) * 1_000_000));
    return apiWins && quote?.apiQuote ? BigInt(quote.apiQuote.amountOut) : null;
  }, [quote, lifiActive, lifiQuote, apiWins]);
  // Price impact of the venue that executes, as a fraction; null when there is no figure for it.
  // Aether measures its own routes against their pools' current price, bounded by what the output
  // sells back for. LI.FI and the Uniswap API report none, so theirs is read against the same
  // reference: what Aether's routes would pay with no impact. One that pays at least that has none.
  const quotedImpact = useMemo(() => {
    if (!quote || quote.provisional || isConversion || !activeOut) return null;
    if (activeVenue === "aether") return quote.impactMeasured || quote.priceImpact > 0 ? quote.priceImpact : null;
    if (!quote.spotAmountOut || externalPaid === null) return null;
    return Math.max(0, 1 - Number(formatUnits(externalPaid, tokenOut.decimals)) / quote.spotAmountOut);
  }, [quote, isConversion, activeOut, activeVenue, externalPaid, tokenOut.decimals]);
  // Aether checks that reference only where its own impact is high, so a thin pool on its routes can
  // still put it above the price everywhere else: 1,000 AETHER sold through LI.FI read 3.99% while the
  // USDC bought 99.5% of the AETHER back. A high figure of another venue gets the same check here.
  const checksResale = externalPaid !== null && quotedImpact !== null && quotedImpact * 100 > HIGH_IMPACT_PCT;
  const resale = useQuery({
    queryKey: ["aether-resale", tokenIn.address, tokenOut.address, quote?.runId, quote?.amountIn, externalPaid?.toString()],
    queryFn: ({ signal }) =>
      resaleLoss(tokenIn, tokenOut, parseUnits(quote?.amountIn ?? amountIn, tokenIn.decimals), externalPaid ?? 0n, {
        wanted: () => !signal.aborted,
      }),
    enabled: checksResale,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const impactChecking = checksResale && resale.isPending;
  const priceImpact =
    quotedImpact === null || impactChecking ? null : checksResale ? Math.min(quotedImpact, resale.data ?? 1) : quotedImpact;
  const impactPct = priceImpact === null ? 0 : priceImpact * 100;
  // With no reference to read it against (pools that don't answer), a bad price would go by unsaid.
  const impactUnknown =
    externalPaid !== null && quotedImpact === null && Boolean(quote?.final) && !quoteForOtherAmount && !isConversion;
  const impactText = priceImpact === null ? null : impactPct < 0.01 ? "<0.01%" : `-${impactPct.toFixed(2)}%`;
  // The route the button would send is not settled yet: the swap waits for the final answer
  // instead of going out on a number that is about to change venue or amount, or before its price
  // impact is known.
  const settling = refining || (venuesAnswering && venueWaitOverRun !== quoteRun) || impactChecking;
  const erc20ApprovalSpender = ausdMode ? tokenOut.address : apiWins ? UNISWAP_API_ROUTER : AETHER_AGGREGATOR;

  const { data: tokenBalance } = useReadContract({
    address: tokenAddress,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [address ?? "0x0000000000000000000000000000000000000000"],
    query: { enabled: Boolean(address) && !isETH, refetchInterval: BALANCE_REFRESH_MS },
  });
  const { data: nativeBalance } = useBalance({
    address,
    query: { enabled: Boolean(address) && isETH, refetchInterval: BALANCE_REFRESH_MS },
  });

  // Re-reads every balance held for the wallet, not only the From one. A swap also changes the
  // token received, whose read was last taken before the swap; without this, flipping within the
  // 30 s stale time showed that old number (0 for a token the wallet didn't hold yet). Balances not
  // on screen are dropped rather than kept, so one that comes back shows "…" while it loads
  // instead of the number from before the swap.
  const queryClient = useQueryClient();
  const refetchBalances = useCallback(() => {
    const predicate = ({ queryKey }: { queryKey: readonly unknown[] }) =>
      queryKey[0] === "balance" ||
      queryKey[0] === "aether-holdings" ||
      (queryKey[0] === "readContract" && (queryKey[1] as { functionName?: string } | undefined)?.functionName === "balanceOf");
    queryClient.removeQueries({ predicate, type: "inactive" });
    return queryClient.invalidateQueries({ predicate });
  }, [queryClient]);

  const wrongNetwork = isConnected && chain?.id !== SEPOLIA_ID;
  const { switchChain, isPending: switchingNetwork, error: switchError } = useSwitchChain();

  // Grants the venue that executes still needs. LI.FI grants its own exact-amount allowance to
  // its Diamond as one of its steps.
  const grant = isConversion ? venueGrants.mint : lifiActive ? NO_GRANTS : apiWins ? venueGrants.api : venueGrants.aether;
  const needsApproval = grant.missing;
  const allowanceUnknown = grant.unknown || (!isConversion && grantsPending);

  const forgetAusdError = useEffectEvent(() => ausd.reset());
  useEffect(() => {
    setPreflightError(null);
    setVenueNote(null);
  }, [quote?.totalAmountOut, quote?.routes?.length]);

  useEffect(() => {
    setBlockedRouteKeys([]);
    setPriceMovedNote(null);
    setApiExecBroken(false);
    setLifiExecBroken(false);
    setPinnedVenue(null);
    // A finished step list stays when the form empties itself after the swap, as a record of it:
    // taking it away then moved everything under it with nothing pressed (a layout shift). It goes
    // with the next amount or token the user picks.
    if (keepFinishedSteps.current) keepFinishedSteps.current = false;
    else setExecSteps(null);
    setImpactAccepted(false);
    setSwapAfterApproval(false);
    forgetAusdError();
  }, [tokenIn.address, tokenOut.address, amountIn]);

  // A wallet that refuses (or fails to send) an approval or a swap leaves no hash to wait on, so
  // without this the button stayed on "Approving…" and a refused swap said nothing.
  useEffect(() => {
    if (!approveSendError) return;
    setApprovalStep("idle");
    setSwapAfterApproval(false);
    setPreflightError(
      isUserRejection(approveSendError) ? "Approval rejected in the wallet." : "The approval could not be sent.",
    );
  }, [approveSendError]);
  useEffect(() => {
    if (!swapSendError) return;
    setPreflightError(
      isUserRejection(swapSendError)
        ? "Rejected in the wallet."
        : `The swap could not be sent: ${describeError(swapSendError, "unknown error")}`,
    );
  }, [swapSendError]);

  // A tap on the rate was about the pair it was made on.
  useEffect(() => {
    setRateTapped(false);
  }, [tokenIn.address, tokenOut.address]);

  useEffect(() => {
    if (receiptStatus !== "success") return;
    invalidateQuoteCache();
    // Refresh balances + allowance the moment the swap confirms so the displayed balance updates
    // without a manual refresh. Repeat once after a short delay in case the RPC node lags a block.
    refetchBalances();
    refetchAllowances();
    const timer = setTimeout(() => {
      refresh();
      refetchBalances();
    }, 1200);
    return () => clearTimeout(timer);
  }, [receiptStatus, refresh, refetchBalances]);

  // After a confirmed swap the form starts empty again, as on Uniswap, so the next click can't
  // resend the same amount by accident. It waits for LI.FI's last step (the unwrap) to finish,
  // leaves the form alone when a step failed so the error stays readable, and keeps an amount
  // typed while the swap was pending.
  const sentAmount = useRef<{ hash: string; amount: string; cleared: boolean } | null>(null);
  useEffect(() => {
    if (txHash && sentAmount.current?.hash !== txHash) sentAmount.current = { hash: txHash, amount: amountIn, cleared: false };
  }, [txHash, amountIn]);
  useEffect(() => {
    const sent = sentAmount.current;
    if (receiptStatus !== "success" || !sent || sent.hash !== txHash || sent.cleared) return;
    if (execSteps?.some((step) => step.status !== "done")) return;
    sent.cleared = true;
    if (amountIn !== sent.amount) return;
    keepFinishedSteps.current = true;
    setAmountIn("");
  }, [receiptStatus, txHash, execSteps, amountIn]);

  useEffect(() => {
    if (pendingStatus === "success") {
      if (approvalStep === "idle") return;
      setApprovalStep("idle");
      setTimeout(() => refetchAllowances(), 1000);
    } else if (pendingStatus === "error") {
      setApprovalStep("idle");
      setSwapAfterApproval(false);
    }
  }, [pendingStatus, approvalStep]);

  const handleFlip = () => {
    setTokenIn(tokenOut);
    setTokenOut(tokenIn);
    setAmountIn(activeOut?.exact ?? "");
    setApprovalStep("idle");
    setSwapAfterApproval(false);
    setBlockedRouteKeys([]);
  };

  /** What the diamond may pull of the sold token, asked of the chain; null when it didn't answer. */
  const readAetherAllowance = async (): Promise<bigint | null> => {
    if (!publicClient || !address) return null;
    try {
      const allowance = await publicClient.readContract({
        address: tokenIn.address as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "allowance",
        args: [address, AETHER_AGGREGATOR],
      });
      return allowance as bigint;
    } catch {
      return null;
    }
  };

  /** Grants the allowance the swap pulls through: the diamond's, the API proxy's or the aUSD contract's. */
  const handleApprove = () => {
    if (isETH || !grant.missing) return;
    setApprovalStep("erc20");
    writeContract({
      address: tokenIn.address as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "approve",
      args: [erc20ApprovalSpender, BigInt(MAX_UINT256)],
    });
  };

  /**
   * Gas for the swap we're about to send, from OUR estimate (with room, capped at the per-transaction
   * limit) instead of the wallet's. When a wallet can't estimate a transaction it falls back to a
   * fixed default — tx 0x0b111e4d… got 2,000,000 for a swap that needed ~24.6M and reverted out of
   * gas. null = not sendable at any gas a transaction may carry.
   */
  const estimateSwapGas = async (tx: { to: `0x${string}`; data: `0x${string}`; value: bigint }) => {
    if (!publicClient || !address) return null;
    try {
      const estimate = await publicClient.estimateGas({ account: address, ...tx });
      if (estimate > TX_GAS_CAP) return null;
      const padded = withRoom(estimate);
      return padded > TX_GAS_CAP ? TX_GAS_CAP : padded;
    } catch {
      return null;
    }
  };

  // Hands one swap to the wallet and keeps its hash; a rejection or failure is reported by the
  // swapSendError effect.
  const sendSwapTx = async (request: Parameters<typeof sendTransactionAsync>[0]) => {
    try {
      setSentSwapHash(await sendTransactionAsync(request));
    } catch {
      // Shown through swapSendError.
    }
  };

  // Runs a swap click to its end (sent, rejected or stopped by a check), one at a time.
  const startSwap = async (run: () => Promise<void>) => {
    if (swapLock.current) return;
    swapLock.current = true;
    setStarted({
      action,
      detail: `${amountIn} ${tokenIn.symbol} → ${tokenOut.symbol}`,
    });
    setSwapStarting(true);
    try {
      await run();
    } finally {
      swapLock.current = false;
      setSwapStarting(false);
    }
  };

  const outText = (raw: string) => `${formatAmount(Number(formatUnits(BigInt(raw), tokenOut.decimals)))} ${tokenOut.symbol}`;

  const handleSwap = async () => {
    if (!quote || !address) return;
    setPreflightError(null);
    setVenueNote(null);
    setPriceMovedNote(null);
    const totalAmountIn = parseUnits(amountIn, tokenIn.decimals);

    if (isWrap) {
      const wrapping = action === "Wrap";
      const data = encodeFunctionData({
        abi: WETH_ABI,
        functionName: wrapping ? "deposit" : "withdraw",
        args: wrapping ? [] : [totalAmountIn],
      });
      try {
        setIsPreflighting(true);
        await publicClient?.call({
          account: address,
          to: WETH_ADDRESS,
          value: wrapping ? totalAmountIn : 0n,
          data,
        });
      } catch {
        setPreflightError("Preflight failed: the route or token state changed");
        return;
      } finally {
        setIsPreflighting(false);
      }
      await sendSwapTx({ to: WETH_ADDRESS, value: wrapping ? totalAmountIn : 0n, data });
      return;
    }

    const deadline = BigInt(Math.floor(Date.now() / 1000) + 1800);
    const totalAmountOutMin = parseUnits(quote.minOutFormatted, tokenOut.decimals);

    // Winner takes execution. The displayed comparison says the API pays more — verify it
    // same-instant at click time (one fresh /quote), and only if it STILL beats our split, send
    // the API's own calldata (/swap → Universal Router).
    if (apiWins) {
      let apiTx = null;
      try {
        setIsPreflighting(true);
        const fetchApiQuote = (slippage: string) =>
          fetchUniswapApiQuote({ tokenIn, tokenOut, amountRaw: totalAmountIn.toString(), slippage, swapper: address });
        const freshApi = await fetchApiQuote(activeSlippage);
        if (!freshApi) throw new Error("Uniswap API quote unavailable at click time");
        // It goes out while it still pays the minimum that was on screen, even if Aether's quote has
        // edged ahead since: switching asked for a second click over a difference smaller than the
        // slippage already accepted.
        const minAt = (out: string, slippage: string) =>
          (BigInt(out) * (10_000n - BigInt(Math.round(parseFloat(slippage) * 100)))) / 10_000n;
        const shownMin = quote.apiQuote ? minAt(quote.apiQuote.amountOut, activeSlippage) : 0n;
        let held: typeof freshApi | null = freshApi;
        if (minAt(freshApi.amountOut, activeSlippage) < shownMin) {
          // Asked again with the slippage that brings its minimum back up to the one shown.
          const out = Number(freshApi.amountOut);
          const tighter = (Math.floor(((out - Number(shownMin)) / out) * 1e4) / 100).toFixed(2);
          held = Number(tighter) > 0 ? await fetchApiQuote(tighter) : null;
          if (held && minAt(held.amountOut, tighter) < shownMin) held = null;
        }
        if (held) {
          const apiPaysMore = BigInt(held.amountOut) > BigInt(quote.totalAmountOut);
          apiTx = await fetchUniswapApiSwap(held.raw);
          // Real preflight from the user's account — reverts surface here instead of on-chain.
          await publicClient?.call({
            account: address,
            to: apiTx.to,
            data: apiTx.data,
            value: apiTx.value,
          });
          setVenueNote(
            apiPaysMore
              ? `The Uniswap API route pays more right now (${outText(held.amountOut)}), so the swap was sent through it.`
              : `Sent through the Uniswap API${pinnedVenue === "api" ? " as selected" : ""} (${outText(held.amountOut)}).`,
          );
        } else {
          setPriceMovedNote(
            `Uniswap's price moved below the minimum shown (now about ${outText(freshApi.amountOut)}). The quote was updated — check the new price, then press Swap again.`,
          );
          refresh({ keepCache: true });
          return;
        }
      } catch (error) {
        console.warn("API execution path failed, falling back to aggregator:", error);
        setApiExecBroken(true);
        if (!isETH) {
          // The API path's approval went to its proxy router; the aggregator needs its own
          // allowance. If it's missing, the approve button (now targeting Aether) must run first.
          if (((await readAetherAllowance()) ?? 0n) < totalAmountIn) {
            setPreflightError(
              "The API route could not execute, so it switched to the aggregator. Approve first (the aggregator needs its own allowance), then Swap.",
            );
            return;
          }
        }
        apiTx = null;
      } finally {
        setIsPreflighting(false);
      }
      if (apiTx) {
        const gas = await estimateSwapGas(apiTx);
        if (gas) {
          await sendSwapTx({ to: apiTx.to, value: apiTx.value, data: apiTx.data, gas });
          return;
        }
        // The API's calldata simulated but can't be estimated within a transaction's gas limit —
        // don't hand the wallet a transaction that will revert. The selection moves off the API;
        // the aggregator may need its own approval first, so let the next click take that path.
        setApiExecBroken(true);
        setPriceMovedNote("Gas for the Uniswap API route cannot be estimated right now. Switching to the next route — press Swap again.");
        return;
      }
      // fall through: execute via the aggregator path below
    }

    // Another venue was tried and failed; Aether has no routes to take over with yet.
    if (quote.incomplete) {
      setPreflightError("That route could not execute, so nothing was sent. Aether's price is still loading.");
      return;
    }

    let executable;

    // Preflights the full route set with this minimum.
    const preflight = (routesQuote: Quote | { routes: Route[] }, minOut: bigint) =>
      findExecutableAetherParams({
        publicClient,
        account: address,
        quote: routesQuote,
        tokenIn,
        tokenOut,
        totalAmountIn,
        totalAmountOutMin: minOut,
        recipient: address,
        deadline,
      });

    try {
      setIsPreflighting(true);

      // Pass 1 — the displayed split, at the minimum on screen.
      try {
        executable = await preflight(quote, totalAmountOutMin);
      } catch {
        // An approval taken back in another tab or app fails here too, and no other route helps.
        const allowed = isETH ? null : await readAetherAllowance();
        if (allowed !== null && allowed < totalAmountIn) {
          void refetchAetherAllowance();
          setPreflightError(`Aether is no longer approved to spend your ${tokenIn.symbol}. Approve it again to swap.`);
          return;
        }
        // It no longer pays that minimum. On Sepolia that usually means the quote is a STALE pool
        // snapshot, not that the routes are bad. Re-quote fresh.
        invalidateQuoteCache();
        invalidatePoolStates();
        recheckAusdSwappable();
        let fresh = null;
        try {
          const stableIn = tokenIn.symbol === "USDC" || tokenIn.symbol === "MUSD";
          const stableOut = tokenOut.symbol === "USDC" || tokenOut.symbol === "MUSD";
          const tradeValueUsd = stableIn
            ? parseFloat(amountIn)
            : stableOut
              ? parseFloat(quote.amountOutFormatted)
              : 0;
          const enableMixed =
            (quote.priceImpact ?? 0) > 0.02 ||
            tradeValueUsd >= 50000 ||
            quote.routes.some((route) => route.type?.startsWith("mixed"));
          fresh = await findRoutes(tokenIn, tokenOut, totalAmountIn.toString(), {
            blockedRouteKeys: withDeadRouteKeys(tokenIn, tokenOut, blockedRouteKeys),
            blockedPools: deadPoolIds(tokenIn, tokenOut),
            enableMixed,
            // Only the amounts count here; the price impact shown stays the quote's.
            resaleCheck: false,
          });
        } catch {
          fresh = null;
        }

        if (!fresh?.routes?.length) {
          // Never execute a reduced subset of the displayed split — re-sync and let the user
          // click again on an honest number.
          setPriceMovedNote(
            "The quote could not be rebuilt (the RPC is slow right now). It has been refreshed — press Swap again in a moment.",
          );
          refresh({ keepCache: true });
          return;
        }

        const displayedTotal = BigInt(quote.totalAmountOut);
        const freshQuote = { routes: fresh.routes };
        // Measure what the fresh set ACTUALLY pays (min = 1): routes execute sequentially and
        // move each other's pools, so the engine's summed total overshoots at whale size.
        let measured;
        try {
          measured = await preflight(freshQuote, 1n);
        } catch (freshError) {
          // Even the CURRENT pool state can't execute this full split — some route is dead.
          // Identify the dead ones, BLOCK them, and rebuild so the WHOLE input is reallocated.
          let failing: { key: string; label?: string; reason?: string }[] = [];
          try {
            failing = await classifyFailingRoutes({
              publicClient,
              account: address,
              quote: freshQuote,
              tokenIn,
              tokenOut,
              totalAmountIn,
              recipient: address,
              deadline,
            });
          } catch {
            failing = [];
          }
          // Which routes, and why: a re-click asked for here is the one thing this flow tries to avoid.
          if (failing.length) console.warn("Routes that cannot execute at click time:", failing);
          if (failing.length && failing.length < fresh.routes.length) {
            // The pools only the dead routes used go too, or the rebuilt quote finds another path
            // through the same pool.
            rememberRouteFailures(tokenIn, tokenOut, fresh.routes, failing.map((f) => f.key));
            setBlockedRouteKeys((prev) => [...new Set([...prev, ...failing.map((f) => f.key)])]);
            setPriceMovedNote(
              `${failing.length === 1 ? "1 route" : `${failing.length} routes`} cannot execute in the current pool state. The quote was rebuilt without ${failing.length === 1 ? "it" : "them"} and your full ${tokenIn.symbol} is still allocated across the routes that work. Check the new number, then press Swap again.`,
            );
            return;
          }
          throw freshError;
        }

        const honestFresh = BigInt(measured.result ?? 0n);
        if (honestFresh < totalAmountOutMin) {
          // The real payout moved below the minimum on screen — never execute silently worse.
          const shown = formatAmount(Number(formatUnits(displayedTotal, tokenOut.decimals)));
          const atPar = BigInt(quote.atPar?.totalAmountOut ?? 0);
          const now = formatAmount(Number(formatUnits(honestFresh > atPar ? honestFresh : atPar, tokenOut.decimals)));
          setPriceMovedNote(
            `Pool prices moved: ${shown} ${tokenOut.symbol} is no longer available (now about ${now}). The quote was updated — check the new price, then press Swap again.`,
          );
          refresh({ keepCache: true });
          return;
        }
        // It still pays the minimum on screen: send it in this same click, with the minimum taken
        // from the measured payout when that is higher.
        const measuredMin =
          (honestFresh * (10000n - BigInt(Math.round(parseFloat(activeSlippage) * 100)))) / 10000n;
        executable = await preflight(freshQuote, measuredMin > totalAmountOutMin ? measuredMin : totalAmountOutMin);
      }
    } catch (error) {
      console.error("Aether preflight failed:", error);
      invalidateQuoteCache();
      refresh();
      const err = error as { shortMessage?: string; details?: string; message?: string };
      const raw = err?.shortMessage || err?.details || err?.message || "";
      setPreflightError(
        /reverted|InsufficientOutput|CurrencyNotSettled|InvalidAmount/i.test(raw)
          ? "The swap cannot execute in the current pool state. Try again shortly — prices may have just moved."
          : /HTTP request failed|HTTP \d{3}|failed to fetch|timed out/i.test(raw)
            ? "The network didn't answer, so nothing was sent. Try again in a moment."
            : raw || "Aether preflight failed",
      );
      return;
    } finally {
      setIsPreflighting(false);
    }

    const params = executable.params;
    const data = encodeFunctionData({
      abi: AETHER_AGGREGATOR_ABI,
      functionName: "execute",
      args: [params],
    });

    const value = tokenIn.address === "ETH" ? params.amountIn : 0n;
    const gas = await estimateSwapGas({ to: AETHER_AGGREGATOR, data, value });
    if (!gas) {
      // Preflight passed within the gas budget, but the node won't estimate it now — the pools
      // moved in between. Never send it on the wallet's fallback gas; re-quote instead.
      invalidateQuoteCache();
      refresh();
      setPreflightError("The route changed just before sending (gas estimation failed). The quote was updated — press Swap again.");
      return;
    }
    await sendSwapTx({ to: AETHER_AGGREGATOR, value, data, gas });
  };

  /**
   * LI.FI execution, run as explicit steps the tracker shows one by one:
   *   wrap (native ETH in) → approve the Diamond (exact amount) → swap → unwrap (native ETH out).
   * The calldata is always fetched for THIS wallet at click time — the displayed quote may have
   * been built for the placeholder address and would pay out there.
   */
  const handleLifiSwap = async () => {
    if (!quote || !address || !publicClient) return;
    setPreflightError(null);
    setVenueNote(null);
    setPriceMovedNote(null);

    const amountInWei = parseUnits(amountIn, tokenIn.decimals);
    let steps: ExecStep[] = [];
    const planSteps = (route: Extract<LifiQuote, { amountOut: string }>, needsApprove: boolean): ExecStep[] => {
      const spendSymbol = route.wrapInput ? "WETH" : tokenIn.symbol;
      return [
        ...(route.wrapInput
          ? [{ id: "wrap" as const, label: `Wrap ${amountIn} ETH → WETH`, status: "pending" as const }]
          : []),
        ...(needsApprove
          ? [{ id: "approve" as const, label: `Approve ${amountIn} ${spendSymbol} for LI.FI`, status: "pending" as const }]
          : []),
        { id: "swap", label: `Swap ${spendSymbol} → ${route.unwrapOutput ? "WETH" : tokenOut.symbol} via LI.FI · ${route.tool}`, status: "pending" },
        ...(route.unwrapOutput
          ? [{ id: "unwrap" as const, label: "Unwrap WETH → ETH", status: "pending" as const }]
          : []),
      ];
    };
    // The list is up with the click, from the quote on screen (its approval read as needed: LI.FI
    // is approved the exact amount each time). Set when the fresh quote landed, 1–2s later, it moved
    // everything under it then; now the fresh quote and the allowance only correct it.
    const stopBeforeSending = () => setExecSteps(null);
    if (lifiQuote) {
      steps = planSteps(lifiQuote, lifiQuote.fromToken.toLowerCase() !== NATIVE);
      setExecSteps(steps);
    }
    const setStep = (id: ExecStep["id"], patch: Partial<ExecStep>) => {
      steps = steps.map((step) => (step.id === id ? { ...step, ...patch } : step));
      setExecSteps(steps);
    };
    const waitOk = async (hash: `0x${string}`, what: string) => {
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`${what} reverted on-chain`);
    };
    let wrapped = false;
    const fetchFresh = (slippage: string) =>
      fetchLifiQuote({ tokenIn, tokenOut, amountRaw: amountInWei.toString(), slippage, fromAddress: address });
    // The minimum on screen when Swap was pressed. LI.FI's calldata carries its own minimum, from
    // whatever it quotes at click time, and one below this let a swap pay out under the "Min
    // received" the user saw. A fresh quote with a lower minimum is asked again with the slippage
    // that brings it back up, as long as LI.FI still pays above it; null when it doesn't.
    const shownMin = lifiQuote ? BigInt(lifiQuote.amountOutMin) : 0n;
    const holdShownMin = async (candidate: Extract<LifiQuote, { amountOut: string }>) => {
      if (BigInt(candidate.amountOutMin) >= shownMin) return candidate;
      const out = BigInt(candidate.amountOut);
      if (out <= shownMin) return null;
      // Rounded down, so LI.FI's own rounding can't land a unit under the minimum.
      const slippagePct = Math.floor((Number(out - shownMin) / Number(out)) * 1e6) / 1e4;
      const tighter = await fetchFresh(String(slippagePct));
      return !tighter.unavailable && BigInt(tighter.amountOutMin) >= shownMin ? tighter : null;
    };
    // LI.FI's answers move between two requests a second apart (0.1173 and 0.1407 LINK for the same
    // trade), so one that falls short is asked for once more before the click is given up.
    const quoteAtShownMin = async () => {
      const ask = async () => {
        const latest = await fetchFresh(activeSlippage);
        return { latest, held: latest.unavailable ? null : await holdShownMin(latest) };
      };
      const first = await ask();
      if (first.held) return first;
      await new Promise((resolve) => setTimeout(resolve, LIFI_RETRY_MS));
      const second = await ask();
      // An answer that came once is worth more than none the second time.
      return second.latest.unavailable ? first : second;
    };

    setIsExecutingLifi(true);
    try {
      // "Checking route…" stays up until the step list is set: between the two, the button showed
      // "Swapping…" for a moment before anything was sent.
      setIsPreflighting(true);
      // As on the Uniswap path: it goes out while it still pays the minimum that was on screen.
      const { latest, held } = await quoteAtShownMin();
      if (latest.unavailable) {
        stopBeforeSending();
        setLifiExecBroken(true);
        setPriceMovedNote(`LI.FI no longer has a route for this trade (${latest.reason}). The next best route is selected — press Swap again.`);
        return;
      }
      if (!held) {
        stopBeforeSending();
        setPriceMovedNote(
          `LI.FI's price moved below the minimum shown (now about ${outText(latest.amountOut)}). The quote was updated — check the new price, then press Swap again.`,
        );
        refresh({ keepCache: true });
        return;
      }
      let fresh = held;

      const fromToken = fresh.fromToken as `0x${string}`;
      let needsApprove = false;
      if (fromToken.toLowerCase() !== NATIVE) {
        const allowance = (await publicClient.readContract({
          address: fromToken,
          abi: ERC20_ABI,
          functionName: "allowance",
          args: [address, LIFI_DIAMOND],
        })) as bigint;
        // A wrap is about to create the balance, so allowance is the only thing to check here.
        needsApprove = allowance < amountInWei;
      }
      steps = planSteps(fresh, needsApprove);
      setExecSteps(steps);
      setIsPreflighting(false);

      if (fresh.wrapInput) {
        setStep("wrap", { status: "active" });
        const hash = await sendStepTransaction({
          to: WETH_ADDRESS,
          value: amountInWei,
          data: encodeFunctionData({ abi: WETH_ABI, functionName: "deposit", args: [] }),
        });
        setStep("wrap", { hash });
        await waitOk(hash, "Wrap");
        wrapped = true;
        setStep("wrap", { status: "done" });
      }

      if (needsApprove) {
        setStep("approve", { status: "active" });
        const hash = await sendStepTransaction({
          to: fromToken,
          data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [LIFI_DIAMOND, amountInWei] }),
        });
        setStep("approve", { hash });
        await waitOk(hash, "Approve");
        setStep("approve", { status: "done" });
      }

      setStep("swap", { status: "active" });
      if (Date.now() - fresh.at > LIFI_CALLDATA_MAX_AGE_MS) {
        const { latest: again, held: heldAgain } = await quoteAtShownMin();
        if (again.unavailable) throw new Error(`LI.FI stopped quoting (${again.reason})`);
        if (!heldAgain) {
          // What ran first (wrap, approval) is done and stays done; only the swap was held back.
          setExecSteps(null);
          setPriceMovedNote(
            `LI.FI's price moved below the minimum shown (now about ${outText(again.amountOut)}), so the swap was not sent.${
              wrapped
                ? " Your ETH is now WETH: swap WETH → ETH to unwrap it."
                : " The quote was updated — check the new price, then press Swap again."
            }`,
          );
          refresh({ keepCache: true });
          return;
        }
        fresh = heldAgain;
      }
      const tx = fresh.transactionRequest;
      const readWeth = () =>
        publicClient.readContract({
          address: WETH_ADDRESS,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [address],
        }) as Promise<bigint>;
      const wethBefore = fresh.unwrapOutput ? await readWeth() : 0n;
      // Real preflight from the user's account — reverts surface here instead of on-chain.
      try {
        await publicClient.call({ account: address, to: tx.to, data: tx.data, value: tx.value });
      } catch {
        throw new Error("LI.FI preflight failed — the route changed since the quote");
      }
      const swapHash = await sendTransactionAsync({ to: tx.to, data: tx.data, value: tx.value, gas: tx.gasLimit });
      setStep("swap", { hash: swapHash });
      await waitOk(swapHash, "Swap");
      setStep("swap", { status: "done" });

      if (fresh.unwrapOutput) {
        setStep("unwrap", { status: "active" });
        const received = (await readWeth()) - wethBefore;
        if (received > 0n) {
          const hash = await sendStepTransaction({
            to: WETH_ADDRESS,
            data: encodeFunctionData({ abi: WETH_ABI, functionName: "withdraw", args: [received] }),
          });
          setStep("unwrap", { hash });
          await waitOk(hash, "Unwrap");
        }
        setStep("unwrap", { status: "done" });
      }
    } catch (error) {
      const active = steps.find((step) => step.status === "active");
      const wrappedNote = wrapped ? " Your ETH is now WETH: swap WETH → ETH to unwrap it." : "";
      if (isUserRejection(error) && !steps.some((step) => step.status === "done")) {
        // Nothing reached the chain: one line says so, and there is no step list to show.
        setExecSteps(null);
        setPreflightError(`Rejected in the wallet.${wrappedNote}`);
      } else {
        if (active) setStep(active.id, { status: "error" });
        // Failed before any step began: the list set at the click goes, and the notice tells it.
        else if (!steps.some((step) => step.status === "done")) setExecSteps(null);
        const reason = isUserRejection(error) ? "Rejected in the wallet" : describeError(error, "The swap failed");
        setPreflightError(`${reason.replace(/\.$/, "")}.${wrappedNote}`);
      }
      if (!isUserRejection(error)) setLifiExecBroken(true);
    } finally {
      setIsPreflighting(false);
      setIsExecutingLifi(false);
      refetchBalances();
    }
  };

  const swapAusd = async (mode: AusdMode) => {
    const notice = { submitted: "Swap submitted", confirmed: "Swap confirmed", failed: "Swap failed", detail: `${amountIn} ${tokenIn.symbol} → ${tokenOut.symbol}` };
    if (await ausd.send(mode, parseUnits(amountIn, tokenIn.decimals), notice, true)) setAmountIn((current) => (current === amountIn ? "" : current));
  };

  const swapKey = [address, tokenIn.address, tokenOut.address, amountIn].join();
  const handleSwapOrApprove = () => {
    if (!address || !quote || swapLock.current || awaitingQuote) return;
    if (needsApproval) {
      setSwapAfterApproval(true);
      pressedSwap.current = { key: swapKey, mint: ausdMode !== null };
      setAllowanceRechecks(0);
      handleApprove();
    } else if (ausdMode) void swapAusd(ausdMode);
    else void startSwap(lifiActive ? handleLifiSwap : handleSwap);
  };

  const isApproving = approvalStep !== "idle";
  // The grants are done and the swap is about to go out on its own.
  const startingSwap = swapAfterApproval && !isApproving;

  const quotePending = awaitingQuote || settling;
  const canRefresh =
    (Boolean(address) || Number.parseFloat(amountIn) > 0) &&
    !(isApproving || startingSwap || swapInFlight || isPreflighting || isExecutingLifi);
  // A new quote for the amount on screen, and the balance and allowances it is checked against.
  // What the last quote left behind goes with it: its notices, the yes to its price impact, and the
  // venues set aside because they failed on it. A route the user picked by hand stays picked.
  const handleRefresh = async () => {
    setPreflightError(null);
    setPriceMovedNote(null);
    setVenueNote(null);
    setApiExecBroken(false);
    setLifiExecBroken(false);
    setImpactAccepted(false);
    ausd.reset();
    if (execSteps?.some((step) => step.status === "error")) setExecSteps(null);
    setRefreshing(true);
    refresh();
    await Promise.race([
      Promise.allSettled([
        refetchBalances(),
        ...(allowanceReadsOn ? [refetchAetherAllowance(), refetchApiRouterAllowance()] : []),
        ...(mintReadOn ? [refetchMintAllowance()] : []),
      ]),
      new Promise((resolve) => setTimeout(resolve, REFRESH_WAIT_MS)),
    ]);
    setRefreshing(false);
  };


  const balanceFormatted = useMemo(() => {
    if (!address) return null;
    if (isETH) {
      if (nativeBalance?.value === undefined) return null;
      return formatUnits(nativeBalance.value, tokenIn.decimals || 18);
    }
    if (tokenBalance === undefined) return null;
    return formatUnits(tokenBalance as bigint, tokenIn.decimals || 18);
  }, [tokenBalance, nativeBalance?.value, tokenIn.decimals, address, isETH]);

  // What a balance share is taken from: the whole token balance, or the ETH balance minus the gas
  // reserve. Null until the balance is known.
  const spendable = useMemo(() => {
    if (!address) return null;
    const balance = isETH ? nativeBalance?.value : (tokenBalance as bigint | undefined);
    if (balance === undefined) return null;
    if (!isETH) return balance;
    return balance > ETH_GAS_RESERVE ? balance - ETH_GAS_RESERVE : 0n;
  }, [address, isETH, nativeBalance?.value, tokenBalance]);

  const fillBalanceShare = (share: number) => {
    if (!spendable) return;
    // A token's Max is exact so no dust stays behind. ETH keeps a gas reserve anyway, so its Max,
    // like any partial share, is cut to six decimals instead of filling the field with eighteen.
    const exact = formatUnits(share === 100 ? spendable : (spendable * BigInt(share)) / 100n, tokenIn.decimals || 18);
    const [whole, fraction = ""] = exact.split(".");
    const kept = share === 100 && !isETH ? fraction : fraction.slice(0, 6).replace(/0+$/, "");
    setAmountIn(kept ? `${whole}.${kept}` : whole);
  };

  const balanceLabel = useMemo(() => {
    if (balanceFormatted === null) return "…";
    const val = parseFloat(balanceFormatted);
    // Never more than is held: the figure typed back in has to be one that can be swapped.
    return Number.isNaN(val) ? "0" : formatAmount(val, { roundDown: true });
  }, [balanceFormatted]);

  const approvalLabel = useMemo(() => {
    if (isETH || isConversion) return null;
    const label = (amount: bigint) => {
      const val = Number(amount) / 10 ** tokenIn.decimals;
      return val > 1_000_000 ? "Unlimited" : `${val.toFixed(2)} ${tokenIn.symbol}`;
    };
    if (apiWins) return apiRouterAllowance === undefined ? null : label(apiRouterAllowance as bigint);
    return aetherAllowance === undefined ? null : label(aetherAllowance as bigint);
  }, [aetherAllowance, apiRouterAllowance, apiWins, isETH, isConversion, tokenIn]);

  const insufficientBalance = useMemo(() => {
    if (!isConnected || !amountIn || balanceFormatted === null) return false;
    const amt = parseFloat(amountIn);
    const bal = parseFloat(balanceFormatted);
    if (!Number.isFinite(amt) || !Number.isFinite(bal)) return false;
    return amt > bal;
  }, [isConnected, amountIn, balanceFormatted]);

  const buttonLabel = () => {
    if (!isConnected) return "Connect wallet";
    if (wrongNetwork) return switchingNetwork ? "Switch to Sepolia in your wallet…" : "Switch to Sepolia";
    if (!(Number.parseFloat(amountIn) > 0)) return "Enter an amount";
    if (amountTooSmall) return "Amount too small";
    if (ausd.tx.kind === "working") return ausd.tx.label;
    if (insufficientBalance) return `Insufficient ${tokenIn.symbol}`;
    if (isExecutingLifi) {
      const index = (execSteps ?? []).findIndex((step) => step.status === "active");
      if (index >= 0 && execSteps) return `Step ${index + 1}/${execSteps.length}: ${execSteps[index].label}…`;
    }
    if (isPreflighting) return "Checking route…";
    if (swapInFlight) return PROGRESS[started.action];
    if (awaitingQuote || settling) return "Fetching best price…";
    if (needsImpactConsent && !impactAccepted) return "Confirm the price impact first";
    if (isApproving) return "Step 1/2: Approving…";
    if (startingSwap) return "Step 2/2: Swapping…";
    if (lifiActive) return lifiQuote?.wrapInput || lifiQuote?.unwrapOutput ? "Swap via LI.FI (multi-step)" : "Swap via LI.FI";
    if (allowanceUnknown) return "Checking allowance…";
    if (needsApproval) return "Approve & Swap";
    if (isConversion) return action;
    if (apiWins) return "Swap via Uniswap";
    return "Swap";
  };

  // The figure is the executing venue's own (see priceImpact), so the gate follows the selection.
  const needsImpactConsent = Boolean(quote) && !quote?.provisional && !isConversion && impactPct > SEVERE_IMPACT_PCT;

  const isDisabled = wrongNetwork
    ? switchingNetwork
    : isConnected &&
      (!quote ||
        // A provisional quote has no route set — nothing to encode, so never swappable.
        quote.provisional ||
        !amountIn ||
        isApproving ||
        startingSwap ||
        swapInFlight ||
        // A new quote is on its way; the one still on screen is about to be replaced.
        awaitingQuote ||
        settling ||
        allowanceUnknown ||
        isPreflighting ||
        isExecutingLifi ||
        insufficientBalance ||
        (needsImpactConsent && !impactAccepted));

  // "Approve & Swap" is one click: once the last grant is confirmed and the allowance reads back
  // as enough, the swap goes out on its own. The node can lag a block behind the receipt, so the
  // allowance is re-read a few times before giving up.
  const recheckAllowances = useEffectEvent(() => {
    refetchAllowances();
    setAllowanceRechecks((count) => count + 1);
  });
  const sendSwapAfterApproval = useEffectEvent(() => {
    if (ausdMode) void swapAusd(ausdMode);
    else void startSwap(lifiActive ? handleLifiSwap : handleSwap);
  });
  useEffect(() => {
    if (!swapAfterApproval || isApproving) return;
    // An amount, token or account changed while the approval confirmed is another swap, not pressed yet.
    if (pressedSwap.current.key !== swapKey || insufficientBalance || wrongNetwork || (needsImpactConsent && !impactAccepted)) {
      setSwapAfterApproval(false);
      return;
    }
    if (allowanceUnknown) return;
    // By now the quote may go to the pools instead of the aUSD contract, or the other way around: that
    // is not the one pressed, and it needs an approval of its own.
    if (ausdPair !== null && !quote) return;
    if (ausdPair !== null && (ausdMode !== null) !== pressedSwap.current.mint) {
      setSwapAfterApproval(false);
      setPriceMovedNote(
        `The pools ${ausdMode ? "no longer" : "now"} pay more than one for one. The quote was updated — check the new price, then press Swap.`,
      );
      return;
    }
    if (needsApproval) {
      if (allowanceRechecks >= MAX_ALLOWANCE_RECHECKS) {
        setSwapAfterApproval(false);
        setPreflightError("The allowance does not cover this swap yet. Press Approve & Swap to continue.");
        return;
      }
      const timer = setTimeout(recheckAllowances, 1500);
      return () => clearTimeout(timer);
    }
    if (!quote || quote.provisional || quoteLoading || unpriced || settling || isPreflighting || isExecutingLifi) return;
    setSwapAfterApproval(false);
    sendSwapAfterApproval();
  }, [
    swapAfterApproval,
    isApproving,
    swapKey,
    insufficientBalance,
    wrongNetwork,
    needsImpactConsent,
    impactAccepted,
    ausdPair,
    ausdMode,
    allowanceUnknown,
    needsApproval,
    allowanceRechecks,
    quote,
    quoteLoading,
    unpriced,
    settling,
    isPreflighting,
    isExecutingLifi,
  ]);

  // What Aether keeps from this swap, in the output token. Only when Aether executes it: the
  // Uniswap API path doesn't go through the diamond, and LI.FI has its own row.
  const aetherFee = useMemo(() => {
    const bps = quote?.aetherFeeBps ?? 0;
    if (!quote || !bps || isConversion || lifiActive || apiWins) return null;
    // The total on screen is already net (gross − gross × bps / 10000), so this recovers the fee.
    // A discount can leave part of a basis point, hence the finer unit.
    const share = BigInt(Math.round(bps * 10000));
    const taken = (BigInt(quote.totalAmountOut) * share) / (100_000_000n - share);
    const discount = quote.aetherFeeDiscountBps ?? 0;
    return {
      label: discount ? `Fee (${formatFee(bps)}, ${discount / 100}% off)` : `Fee (${formatFee(bps)})`,
      amount: formatAmount(Number(formatUnits(taken, tokenOut.decimals))),
    };
  }, [quote, isConversion, lifiActive, apiWins, tokenOut.decimals]);

  // Tokens that keep part of every transfer, on either side of the trade.
  const taxedEnds = [
    { symbol: tokenIn.symbol, tax: quote?.tokenTax?.in ?? 0 },
    { symbol: tokenOut.symbol, tax: quote?.tokenTax?.out ?? 0 },
  ]
    .filter(({ tax }) => tax > 0 && !quoteForOtherAmount)
    .map(({ symbol, tax }) => ({ symbol, kept: Number((tax * 100).toFixed(2)) }));

  // What a details row shows while there is no quote: a pulse while one is on its way, a dash otherwise.
  const loadingValue = <span className="skeleton inline-block h-3 w-24 rounded align-middle" aria-label="Loading" />;
  const pendingValue = awaitingQuote ? loadingValue : <span className="text-ink-3">—</span>;

  // A quote for an earlier amount is not shown as this amount's answer: its figures wait for the new one.
  const outPending = quoteForOtherAmount || unpriced || (awaitingQuote && !quote);
  const amountOutText = outPending ? "" : activeOut ? formatAmount(activeOut.out) : "0";
  const [amountInRef, amountInFitSize] = useAmountFontSize<HTMLInputElement>(amountIn || "0.0");
  const [amountOutRef, amountOutFitSize] = useAmountFontSize<HTMLSpanElement>(amountOutText);
  // Both fields at one size: a smaller output read as a smaller number.
  const amountFontSize = Math.min(amountInFitSize, amountOutFitSize);
  // The rate reads in whichever direction gives a number above zero point something; a tap flips it.
  const rateInverse = activeOut && activeOut.rate > 0 ? 1 / activeOut.rate : 0;
  const rateFlipped = (activeOut ? activeOut.rate < 0.01 : false) !== rateTapped;
  const rateText = !activeOut
    ? ""
    : rateFlipped
      ? `1 ${tokenOut.symbol} = ${formatAmount(rateInverse)} ${tokenIn.symbol}`
      : `1 ${tokenIn.symbol} = ${formatAmount(activeOut.rate)} ${tokenOut.symbol}`;

  return (
    // One column is centred, as on other DEXs; beside the routes the card starts at the page's own edge.
    <div className="mx-auto w-full min-w-0 max-w-[480px] lg:max-w-none">
      <PageTitle title="Swap">
        <RefreshButton
          busy={refreshing || quotePending}
          disabled={!canRefresh}
          label="Refresh price and balance"
          onClick={() => void handleRefresh()}
        />
        {wrongNetwork ? (
          <span className="ml-auto rounded-md border border-neg/25 bg-neg/8 px-2 py-1 text-[12px] font-medium text-neg">
            Wrong network
          </span>
        ) : null}
      </PageTitle>

      <div className="grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)]">
        <section className="min-w-0 rounded-card border border-line bg-surface p-4 shadow-card">
          {/* From */}
          <div className="rounded-field border border-line bg-inset px-4 pb-3.5 pt-3 focus-within:border-accent/60">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="amount-in" className="text-[13px] font-medium text-ink-2">
                From
              </label>
              <div className="flex items-center gap-2">
                {approvalLabel && !isETH ? (
                  <span className="nums text-[12px] font-medium text-accent">{approvalLabel}</span>
                ) : null}
                {/* No wallet has no balance to state; "0" would be a claim about one. */}
                {address || isReconnecting ? (
                  <button
                    type="button"
                    onClick={() => fillBalanceShare(100)}
                    // The padding is tap area only; the negative margin keeps the row's height.
                    className="nums -my-2.5 whitespace-nowrap py-2.5 text-[13px] text-ink-2 transition-colors hover:text-accent"
                  >
                    Balance: {balanceLabel}
                    {/* On a phone a long balance and its symbol broke the row in two; the token is named below it. */}
                    {balanceFormatted !== null ? <span className="max-sm:hidden"> {tokenIn.symbol}</span> : null}
                  </button>
                ) : null}
              </div>
            </div>

            {/* The amount shrinks its font to fit. The row keeps the height of the largest size, so the
                box around it doesn't shrink with it. */}
            <div className="mt-1 flex h-[45px] items-center gap-3">
              <input
                id="amount-in"
                value={amountIn}
                onChange={(e) => {
                  const next = sanitizeAmount(e.target.value);
                  if (next !== null) setAmountIn(next);
                }}
                placeholder="0.0"
                inputMode="decimal"
                autoComplete="off"
                ref={amountInRef}
                style={{ fontSize: amountFontSize }}
                // The field's box already shows focus; a ring around the digits as well was one too many.
                className="amount-input min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-3 focus-visible:outline-none"
              />
              <TokenButton token={tokenIn} onClick={() => setSelectorFor("in")} />
            </div>

            {/* Present whenever a wallet is connected, disabled until there is something to spend:
                the row arriving with the balance used to push everything below it down. It is also
                there while the last wallet reconnects after a page load: arriving with the address
                a moment after the page, it moved everything below 40px. */}
            {address || isReconnecting ? (
              <div className="mt-2 flex items-center gap-2" role="group" aria-label="Use a share of the balance">
                {BALANCE_SHARES.map((share) => (
                  <button
                    key={share}
                    type="button"
                    disabled={!spendable}
                    onClick={() => fillBalanceShare(share)}
                    title={
                      isETH
                        ? `${share === 100 ? "All" : `${share}%`} of the balance, after keeping ${formatUnits(ETH_GAS_RESERVE, 18)} ETH for gas`
                        : undefined
                    }
                    className="h-8 min-w-12 rounded-lg border border-line bg-surface px-3 text-[13px] font-medium text-ink-2 transition-colors hover:border-line-2 hover:text-ink disabled:cursor-not-allowed disabled:text-ink-3 disabled:hover:border-line disabled:hover:text-ink-3"
                  >
                    {share === 100 ? "Max" : `${share}%`}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {/* Flip */}
          <div className="relative z-10 -my-2.5 flex justify-center">
            <button
              type="button"
              onClick={handleFlip}
              aria-label="Switch tokens"
              className="group flex size-9 items-center justify-center rounded-xl border border-line bg-surface text-ink-2 shadow-sm transition-colors hover:border-line-2 hover:text-ink"
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
                className="transition-transform duration-200 group-hover:rotate-180"
              >
                <path
                  d="M8 2v12M5 10l3 3 3-3M5 6l3-3 3 3"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>

          {/* To */}
          <div className="rounded-field border border-line bg-inset px-4 pb-3.5 pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-ink-2">To</span>
              {!quote || quoteForOtherAmount || unpriced ? null : quote.provisional ? (
                <span className="text-[13px] text-ink-2">Estimate</span>
              ) : refining && !pinnedVenue ? (
                <span className="text-[13px] text-ink-2">Searching more routes…</span>
              ) : activeOut?.via ? (
                <span className="text-[13px] text-ink-2">via {activeOut.via}</span>
              ) : null}
            </div>

            <div className="mt-1 flex h-[45px] items-center gap-3">
              <span
                ref={amountOutRef}
                style={{ fontSize: amountFontSize }}
                className={`amount-input min-w-0 flex-1 truncate transition-colors ${
                  quote?.provisional ? "text-ink-3" : ""
                }`}
              >
                {outPending ? (
                  <span className="skeleton skeleton-text align-middle" />
                ) : (
                  amountOutText
                )}
              </span>
              <TokenButton token={tokenOut} onClick={() => setSelectorFor("out")} />
            </div>
          </div>

          {/* Details */}
          <div className="mt-3 rounded-field border border-line bg-surface px-3.5 py-3">
            {!isWrap ? (
              <div className="mb-2.5 flex items-center justify-between">
                <span className="text-[13px] text-ink-2">Slippage</span>
                {quote?.isConversion ? (
                  <span className="text-[13px] text-ink-2">None</span>
                ) : (
                  <span
                    title={
                      ausdPair
                        ? "The swap fails rather than pay less than the minimum shown, which is never under one for one"
                        : `The swap fails rather than pay less than the minimum shown, ${activeSlippage}% below the quote`
                    }
                    className="flex items-center gap-1.5 text-[13px] font-medium text-accent"
                  >
                    <span className="size-1.5 rounded-full bg-accent" />
                    Auto
                  </span>
                )}
              </div>
            ) : null}

            {/* The rows are the same before, during and after a quote — only their values change.
                They used to appear with the quote, and the Swap button jumped 69px each time. */}
            <dl className="space-y-1.5 text-[13px]">
              <div className={DETAIL_ROW}>
                <dt className="shrink-0 text-ink-2">Rate</dt>
                <dd className="min-w-0">
                  {quote && activeOut && !quoteForOtherAmount ? (
                    <button
                      type="button"
                      onClick={() => setRateTapped((value) => !value)}
                      title="Show the rate the other way round"
                      // The tap area reaches past the text through ::after. Padding with a negative
                      // margin made the row's box 16px taller whenever a rate replaced the dash.
                      className="nums relative block max-w-full text-right after:absolute after:inset-x-0 after:-inset-y-2 after:content-[''] hover:text-accent"
                    >
                      <span className="block truncate">{rateText}</span>
                    </button>
                  ) : (
                    pendingValue
                  )}
                </dd>
              </div>
              <div className={DETAIL_ROW}>
                <dt className="shrink-0 text-ink-2">
                  {isWrap ? (
                    "You receive"
                  ) : (
                    <>
                      Min received
                    </>
                  )}
                </dt>
                <dd className="nums min-w-0 truncate text-right">
                  {quote && activeOut && !quoteForOtherAmount ? `${formatAmount(activeOut.min, { roundDown: true })} ${tokenOut.symbol}` : pendingValue}
                </dd>
              </div>
              {isWrap ? null : (
                <div className={DETAIL_ROW}>
                  <dt className="shrink-0 text-ink-2">
                    {lifiActive && lifiQuote ? `Fee (${(lifiQuote.feePct * 100).toFixed(2)}%)` : aetherFee ? aetherFee.label : "Fee"}
                  </dt>
                  {!quote || quote.provisional || quoteForOtherAmount || unpriced ? (
                    <dd className="nums text-right text-ink-2">{pendingValue}</dd>
                  ) : lifiActive && lifiQuote ? (
                    <dd className="nums min-w-0 truncate text-right text-ink-2">
                      {formatAmount((activeOut?.out ?? 0) * (lifiQuote.feePct / (1 - lifiQuote.feePct)))} {tokenOut.symbol}
                    </dd>
                  ) : aetherFee ? (
                    <dd
                      title="Taken from the output. The amount above is what you receive."
                      className="nums min-w-0 truncate text-right text-ink-2"
                    >
                      {aetherFee.amount} {tokenOut.symbol}
                    </dd>
                  ) : (
                    <dd className="min-w-0 truncate text-right text-ink-2">None</dd>
                  )}
                </div>
              )}
              {taxedEnds.map(({ symbol, kept }) => (
                <div key={symbol} className={DETAIL_ROW} title={`${symbol} takes this from every transfer. The amounts shown already count it.`}>
                  <dt className="shrink-0 text-ink-2">{symbol} transfer fee</dt>
                  <dd className="nums min-w-0 truncate text-right">{kept}%</dd>
                </div>
              ))}
              <div className={DETAIL_ROW}>
                <dt className="shrink-0 text-ink-2">Price impact</dt>
                {isConversion ? (
                  <dd className="nums text-accent">0.00%</dd>
                ) : !quote || quote.provisional || quoteForOtherAmount || unpriced ? (
                  <dd className="nums text-ink-2">{pendingValue}</dd>
                ) : impactChecking ? (
                  <dd className="nums text-ink-2">{loadingValue}</dd>
                ) : impactText ? (
                  <dd className={`nums ${impactPct > HIGH_IMPACT_PCT ? "text-neg" : impactPct > 0.1 ? "text-warn" : "text-ink-2"}`}>
                    {impactText}
                  </dd>
                ) : (
                  <dd className="nums text-ink-2">
                    —
                  </dd>
                )}
              </div>
            </dl>
          </div>

          <button
            type="button"
            onClick={!isConnected ? () => openConnectModal?.() : wrongNetwork ? () => switchChain({ chainId: SEPOLIA_ID }) : handleSwapOrApprove}
            disabled={isDisabled}
            className={`mt-3 h-[52px] w-full rounded-field text-[15px] font-medium transition-colors ${
              isDisabled
                ? "cursor-not-allowed bg-inset-2 text-ink-3"
                : "bg-ink text-on-fill hover:bg-ink/88"
            }`}
          >
            {buttonLabel()}
          </button>

          {/* Warnings and notes sit under the button, as on Uniswap: they arrive with a quote or after
              a click, and above it they pushed the button down just as it was about to be pressed. */}
          {quoteError ? <Notice tone="neg">{quoteError}</Notice> : null}

          {wrongNetwork && switchError ? <Notice tone="warn">{describeError(switchError, "The wallet could not switch to Sepolia.")}</Notice> : null}

          {quote?.incomplete && !quoteForOtherAmount ? (
            <Notice tone="warn">Some pools aren&apos;t answering, so Aether has no reliable price yet. Trying again…</Notice>
          ) : null}

          {!isConversion && quote && impactPct > HIGH_IMPACT_PCT ? (
            <Notice tone="neg">High price impact: you receive about {impactPct.toFixed(2)}% less than the current rate.</Notice>
          ) : null}

          {impactUnknown ? (
            <Notice tone="warn">The price impact through {activeOut?.via} can&apos;t be checked right now. Compare the rate before you swap.</Notice>
          ) : null}

          {needsImpactConsent && quote ? (
            <label className="mt-2.5 flex min-h-11 cursor-pointer items-center gap-3 rounded-field border border-neg/22 bg-neg/8 px-3.5 py-2.5 text-[13px] leading-relaxed text-neg">
              <input
                type="checkbox"
                checked={impactAccepted}
                onChange={(event) => setImpactAccepted(event.target.checked)}
                className="size-5 shrink-0 accent-neg"
              />
              <span>Swap anyway, losing about {impactPct.toFixed(2)}%</span>
            </label>
          ) : null}

          {/* While the step list is up, a failure is told inside it rather than a second time here. */}
          {preflightError && !execSteps?.some((step) => step.status === "error") ? <Notice tone="warn">{preflightError}</Notice> : null}
          {ausd.tx.kind === "error" ? <Notice tone="warn">{ausd.tx.message}</Notice> : null}
          {priceMovedNote ? <Notice tone="warn">{priceMovedNote}</Notice> : null}

          {venueNote ? (
            <p className="mt-2.5 text-[12px] leading-relaxed text-ink-2">{venueNote}</p>
          ) : null}

          <ExecutionSteps steps={execSteps} error={preflightError} />
        </section>

        {!isWrap ? (
          <RoutesPanel
            quote={quoteForOtherAmount ? null : quote}
            tokenIn={tokenIn}
            tokenOut={tokenOut}
            quoteLoading={awaitingQuote || refining || Boolean(quote?.incomplete)}
            // "0", or less than the token can carry, gets no routes: its placeholders never filled in.
            amountIn={Number.parseFloat(amountIn) > 0 && !amountTooSmall ? amountIn : ""}
            activeVenue={activeVenue}
            autoVenue={bestVenue}
            pinnedVenue={pinnedVenue && venueOuts[pinnedVenue] !== undefined ? pinnedVenue : null}
            executableVenues={executableVenues}
            approvalTxs={isConversion ? { aether: mintApprovalTxs } : approvalTxs}
            failed={Boolean(quoteError) && !quote && !quoteLoading}
            onSelectVenue={(venue) => {
              setPinnedVenue(venue);
              setPreflightError(null);
              setPriceMovedNote(null);
            }}
          />
        ) : null}
      </div>

      {selectorFor ? (
        <TokenSelector
          selected={selectorFor === "in" ? tokenIn : tokenOut}
          onSelect={(t) => {
            const other = selectorFor === "in" ? tokenOut : tokenIn;
            const same = (a: Token, b: Token) => a.address.toLowerCase() === b.address.toLowerCase();
            if (same(t, other)) handleFlip();
            else if (selectorFor === "in") setTokenIn(t);
            else setTokenOut(t);
            setApprovalStep("idle");
          }}
          onClose={() => setSelectorFor(null)}
        />
      ) : null}
    </div>
  );
}

// One line, always: a row that wrapped on a narrow screen made the card taller only once a quote
// with a long number arrived.
const DETAIL_ROW = "flex h-[19px] items-center justify-between gap-3";

function TokenButton({ token, onClick }: { token: Token; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-10 shrink-0 items-center gap-2 rounded-full border border-line bg-surface pl-1.5 pr-3 text-[15px] font-medium transition-colors hover:border-line-2"
    >
      <TokenIcon token={token} size="lg" />
      {token.symbol}
      <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <path
          d="M2.5 4 5 6.5 7.5 4"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

function Notice({ tone, children }: { tone: "neg" | "warn"; children: React.ReactNode }) {
  const cls =
    tone === "neg"
      ? "border-neg/22 bg-neg/8 text-neg"
      : "border-warn/25 bg-warn/8 text-warn";
  return (
    <p className={`animate-fade mt-2.5 rounded-field border px-3.5 py-2.5 text-[13px] leading-relaxed ${cls}`}>
      {children}
    </p>
  );
}
