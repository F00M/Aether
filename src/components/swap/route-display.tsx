"use client";

import { useId, useLayoutEffect, useRef, useState, type PointerEvent, type MouseEvent } from "react";
import { erc20Abi } from "viem";
import { useReadContracts } from "wagmi";

import { TokenIcon, type TokenLike } from "@/components/ui/token-icon";
import { TOKENS } from "@/config/tokens";
import type { Protocol, Quote, Route, Token } from "@/swap/types";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const SEPOLIA_CHAIN_ID = 11155111;

function tokenByAddress(address?: string): Token | undefined {
  if (!address) return undefined;
  const normalized = address.toLowerCase();
  return (TOKENS as Token[]).find(
    (token) => (token.address === "ETH" ? ZERO_ADDRESS : token.address.toLowerCase()) === normalized,
  );
}

/** A steady colour for a token with no listed colour, picked from its address. */
function colorFromAddress(address: string): string {
  let hash = 0;
  for (const char of address.toLowerCase()) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 45% 42%)`;
}

/**
 * A token's colour in the diagram. A near-black brand colour (ZRO) is drawn in a grey taken from
 * the theme instead, so its bar and bands don't vanish into the dark page.
 */
function flowColor(color: string): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
  if (!hex) return color;
  const channels = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
  return Math.max(...channels) < 48 ? "var(--color-ink-2)" : color;
}

type Hop = { node: string; protocol: Protocol; fee: number };

const protocolOf = (value?: string): Protocol => (value === "v2" || value === "v4" || value === "ausd" ? value : "v3");

/** A route's hops in order. The older engine's route shapes carry at most two. */
function hopsOf(route: Route): Hop[] {
  if (route.type === "path" && route.legs?.length) {
    return route.legs.map((leg) => ({
      node: (leg.node ?? leg.currencyOut ?? "").toLowerCase(),
      protocol: protocolOf(leg.protocol),
      fee: leg.fee ?? 0,
    }));
  }
  const kind: Protocol = route.type?.startsWith("v2") ? "v2" : route.type?.startsWith("v4") ? "v4" : "v3";
  const legProtocol = (i: number) => (route.type?.startsWith("mixed") ? protocolOf(route.legs?.[i]?.protocol) : kind);
  if ((route.hops ?? 1) > 1 && route.via) {
    return [
      { node: route.via.toLowerCase(), protocol: legProtocol(0), fee: route.fee },
      { node: "", protocol: legProtocol(1), fee: route.fee2 ?? 0 },
    ];
  }
  return [{ node: "", protocol: legProtocol(0), fee: route.fee }];
}

type PoolShare = { protocol: Protocol; fee: number; share: number };

export type PathRow = {
  key: string;
  /** Percent of the trade's input sent down this path. */
  share: number;
  /** The tokens between input and output, in order. */
  vias: string[];
  /** Per hop, the pools it used and the percent of this path's input each took. */
  hops: PoolShare[][];
};

/** The quote's routes as paths through tokens: routes through the same tokens are one path. */
export function pathRows(routes: Route[]): PathRow[] {
  const byAmount = routes.every((route) => route.amountIn);
  const weights = routes.map((route) => (byAmount ? Number(route.amountIn) : route.percent));
  const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;

  const groups = new Map<string, { weight: number; vias: string[]; hops: Map<string, PoolShare>[] }>();
  routes.forEach((route, i) => {
    const hops = hopsOf(route);
    const vias = hops.slice(0, -1).map((hop) => hop.node);
    const key = vias.join(">");
    const group = groups.get(key) ?? { weight: 0, vias, hops: hops.map(() => new Map<string, PoolShare>()) };
    groups.set(key, group);
    group.weight += weights[i];
    hops.forEach((hop, h) => {
      const poolKey = `${hop.protocol}:${hop.fee}`;
      const pool = group.hops[h].get(poolKey) ?? { protocol: hop.protocol, fee: hop.fee, share: 0 };
      pool.share += weights[i];
      group.hops[h].set(poolKey, pool);
    });
  });

  return [...groups.entries()]
    .map(([key, group]) => ({
      key,
      share: (group.weight / total) * 100,
      vias: group.vias,
      hops: group.hops.map((pools) =>
        [...pools.values()]
          .map((pool) => ({ ...pool, share: group.weight ? (pool.share / group.weight) * 100 : 0 }))
          .sort((a, b) => b.share - a.share),
      ),
    }))
    .sort((a, b) => b.share - a.share);
}

const percentLabel = (value: number) =>
  value >= 99.95 ? "100%" : value < 0.1 ? "<0.1%" : value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;

function poolLabel({ protocol, fee }: { protocol: Protocol; fee: number }) {
  if (protocol === "ausd") return "aUSD contract · 1:1";
  return protocol === "v2" ? "Uniswap V2 · 0.3%" : `Uniswap ${protocol.toUpperCase()} · ${fee / 10000}%`;
}

// ---------------------------------------------------------------------------------------------
// Flow diagram, after the Uniswap app's route view: a bar per token, a band per pool whose
// thickness is its share of the trade, details on hover or tap.

const BAR_PX = 8;
const PAD_X = 10;
const PAD_Y = 10;
const PX_PER_PERCENT = 1.6;
/** Space between bars, wider beside a bar that carries an icon. */
const NODE_GAP_PX = 8;
const SMALL_GAP_PX = 3;
/** Bars shorter than this carry no icon; the tooltip still names the token. */
const ICON_MIN_PX = 12;
const TIP_WIDTH_PX = 184;

type FlowNode = {
  key: string;
  depth: number;
  token: TokenLike;
  value: number;
  x: number;
  y: number;
  h: number;
  outs: FlowLink[];
  ins: FlowLink[];
};

type FlowLink = {
  key: string;
  from: FlowNode;
  to: FlowNode;
  /** Percent of the trade crossing this link. */
  share: number;
  pools: Map<string, PoolShare>;
  y0: number;
  y1: number;
};

type FlowBand = { key: string; d: string; link: FlowLink; pool: PoolShare };

function layoutFlow(rows: PathRow[], tokenIn: TokenLike, tokenOut: TokenLike, tokenAt: (address: string) => TokenLike, width: number) {
  const depthMax = Math.max(1, ...rows.map((row) => row.hops.length));
  const nodes = new Map<string, FlowNode>();
  const columns: FlowNode[][] = Array.from({ length: depthMax + 1 }, () => []);
  const nodeAt = (depth: number, token: TokenLike) => {
    const key = `${depth}:${token.address.toLowerCase()}`;
    let node = nodes.get(key);
    if (!node) {
      node = { key, depth, token, value: 0, x: 0, y: 0, h: 0, outs: [], ins: [] };
      nodes.set(key, node);
      columns[depth].push(node);
    }
    return node;
  };

  const links = new Map<string, FlowLink>();
  rows.forEach((row) => {
    const chain = [nodeAt(0, tokenIn), ...row.vias.map((via, i) => nodeAt(i + 1, tokenAt(via))), nodeAt(depthMax, tokenOut)];
    chain.forEach((node) => (node.value += row.share));
    chain.slice(0, -1).forEach((from, h) => {
      const to = chain[h + 1];
      const key = `${from.key}>${to.key}`;
      let link = links.get(key);
      if (!link) {
        link = { key, from, to, share: 0, pools: new Map(), y0: 0, y1: 0 };
        links.set(key, link);
        from.outs.push(link);
        to.ins.push(link);
      }
      link.share += row.share;
      row.hops[h].forEach((pool) => {
        const poolKey = `${pool.protocol}:${pool.fee}`;
        const entry = link.pools.get(poolKey) ?? { protocol: pool.protocol, fee: pool.fee, share: 0 };
        entry.share += (row.share * pool.share) / 100;
        link.pools.set(poolKey, entry);
      });
    });
  });

  const gapAfter = (column: FlowNode[], i: number) => {
    const next = column[i + 1];
    if (!next) return 0;
    const iconBeside = column[i].value * PX_PER_PERCENT >= ICON_MIN_PX || next.value * PX_PER_PERCENT >= ICON_MIN_PX;
    return iconBeside ? NODE_GAP_PX : SMALL_GAP_PX;
  };
  const columnHeight = (column: FlowNode[]) =>
    column.reduce((sum, node, i) => sum + node.value * PX_PER_PERCENT + gapAfter(column, i), 0);
  const height = Math.round(Math.max(...columns.map(columnHeight)) + 2 * PAD_Y);
  const step = (width - 2 * PAD_X - BAR_PX) / depthMax;
  columns.forEach((column, depth) => {
    let y = (height - columnHeight(column)) / 2;
    column.forEach((node, i) => {
      node.x = PAD_X + depth * step;
      node.y = y;
      node.h = node.value * PX_PER_PERCENT;
      y += node.h + gapAfter(column, i);
    });
  });

  // Bands leave and enter each bar in the order of the bars at their other end, so they cross
  // as little as they can.
  nodes.forEach((node) => {
    let y = node.y;
    [...node.outs].sort((a, b) => a.to.y - b.to.y).forEach((link) => {
      link.y0 = y;
      y += link.share * PX_PER_PERCENT;
    });
    y = node.y;
    [...node.ins].sort((a, b) => a.from.y - b.from.y).forEach((link) => {
      link.y1 = y;
      y += link.share * PX_PER_PERCENT;
    });
  });

  const bands: FlowBand[] = [...links.values()].flatMap((link) => {
    const x0 = link.from.x + BAR_PX;
    const x1 = link.to.x;
    const xm = (x0 + x1) / 2;
    let offset = 0;
    return [...link.pools.values()]
      .sort((a, b) => b.share - a.share)
      .map((pool) => {
        const t = pool.share * PX_PER_PERCENT;
        const a = link.y0 + offset;
        const b = link.y1 + offset;
        offset += t;
        return {
          key: `${link.key}|${pool.protocol}:${pool.fee}`,
          link,
          pool,
          d: `M${x0},${a}C${xm},${a} ${xm},${b} ${x1},${b}L${x1},${b + t}C${xm},${b + t} ${xm},${a + t} ${x0},${a + t}Z`,
        };
      });
  });

  return { height, depthMax, nodes: [...nodes.values()], links: [...links.values()], bands };
}

function RouteFlow({
  rows,
  tokenIn,
  tokenOut,
  tokenAt,
}: {
  rows: PathRow[];
  tokenIn: TokenLike;
  tokenOut: TokenLike;
  tokenAt: (address: string) => TokenLike;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [tip, setTip] = useState<{ band: string; x: number; y: number } | null>(null);
  const uid = useId().replace(/[^\w-]/g, "");

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    setWidth(frame.clientWidth);
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  const flow = width > 0 ? layoutFlow(rows, tokenIn, tokenOut, tokenAt, width) : null;
  const active = flow && tip ? flow.bands.find((band) => band.key === tip.band) : undefined;

  const show = (band: string, event: PointerEvent<SVGPathElement> | MouseEvent<SVGPathElement>) => {
    const box = frameRef.current?.getBoundingClientRect();
    if (!box) return;
    setTip({ band, x: event.clientX - box.left, y: event.clientY - box.top });
  };

  return (
    <div ref={frameRef} className="relative">
      {flow ? (
        <>
          <svg
            width={width}
            height={flow.height}
            viewBox={`0 0 ${width} ${flow.height}`}
            className="block"
            aria-hidden="true"
            onClick={(event) => {
              if (event.target === event.currentTarget) setTip(null);
            }}
          >
            <defs>
              {flow.links.map((link) => (
                <linearGradient
                  key={link.key}
                  id={`${uid}-${link.from.key}-${link.to.key}`.replace(/[^\w-]/g, "")}
                  gradientUnits="userSpaceOnUse"
                  x1={link.from.x + BAR_PX}
                  x2={link.to.x}
                  y1="0"
                  y2="0"
                >
                  <stop offset="0" stopColor={flowColor(link.from.token.color)} />
                  <stop offset="1" stopColor={flowColor(link.to.token.color)} />
                </linearGradient>
              ))}
            </defs>
            {flow.bands.map((band) => (
              <path
                key={band.key}
                d={band.d}
                fill={`url(#${`${uid}-${band.link.from.key}-${band.link.to.key}`.replace(/[^\w-]/g, "")})`}
                fillOpacity={active ? (active.key === band.key ? 0.8 : 0.2) : 0.45}
                className="cursor-pointer transition-[fill-opacity] duration-150"
                onPointerMove={(event) => event.pointerType === "mouse" && show(band.key, event)}
                onPointerLeave={(event) => event.pointerType === "mouse" && setTip(null)}
                onClick={(event) => show(band.key, event)}
              />
            ))}
            {flow.nodes.map((node) => (
              <rect key={node.key} x={node.x} y={node.y} width={BAR_PX} height={Math.max(node.h, 2)} rx={2} fill={flowColor(node.token.color)} />
            ))}
          </svg>

          {flow.nodes
            .filter((node) => node.depth === 0 || node.depth === flow.depthMax || node.h >= ICON_MIN_PX)
            .map((node) => (
              <span
                key={node.key}
                aria-hidden="true"
                className="pointer-events-none absolute flex -translate-x-1/2 -translate-y-1/2 rounded-full bg-surface ring-2 ring-surface"
                style={{ left: node.x + BAR_PX / 2, top: node.y + node.h / 2 }}
              >
                <TokenIcon token={node.token} size="xs" />
              </span>
            ))}

          {active && tip ? (
            <div
              className="pointer-events-none absolute z-10 rounded-field border border-line bg-surface px-3 py-2 shadow-card"
              style={{
                width: TIP_WIDTH_PX,
                left: Math.max(0, Math.min(tip.x - TIP_WIDTH_PX / 2, width - TIP_WIDTH_PX)),
                ...(tip.y < flow.height / 2 ? { top: tip.y + 14 } : { bottom: flow.height - tip.y + 14 }),
              }}
            >
              <p className="flex items-center gap-1.5 text-[13px] font-semibold">
                <span className="flex">
                  <TokenIcon token={active.link.from.token} size="xs" />
                  <TokenIcon token={active.link.to.token} size="xs" className="-ml-1.5 rounded-full ring-2 ring-surface" />
                </span>
                {active.link.from.token.symbol} → {active.link.to.token.symbol}
              </p>
              <p className="mt-1 text-[12px] text-ink-2">{poolLabel(active.pool)}</p>
              <p className="text-[12px] text-ink-2">{percentLabel(active.pool.share)} of the trade</p>
            </div>
          ) : null}
        </>
      ) : (
        <div className="h-[180px]" />
      )}
    </div>
  );
}

/**
 * Aether's split of the trade: a toggle naming how many paths it takes, opening the flow diagram.
 */
export function RouteDisplay({
  quote,
  tokenIn,
  tokenOut,
  defaultOpen = false,
}: {
  quote: Quote | null;
  tokenIn: Token;
  tokenOut: Token;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const rows = quote?.routes?.length ? pathRows(quote.routes) : [];

  // Tokens found in the pool graph may not be on the token list: read their ERC-20 symbol so the
  // diagram names the token rather than its address.
  const unknown = [...new Set(rows.flatMap((row) => row.vias))].filter((via) => via && !tokenByAddress(via));
  const { data: symbolReads } = useReadContracts({
    contracts: unknown.map((address) => ({
      address: address as `0x${string}`,
      abi: erc20Abi,
      functionName: "symbol" as const,
    })),
    query: { enabled: unknown.length > 0, staleTime: Infinity },
  });

  if (rows.length === 0) return null;

  const tokenAt = (address: string): TokenLike => {
    const listed = tokenByAddress(address);
    if (listed) return listed;
    const read = symbolReads?.[unknown.indexOf(address)];
    const named = read?.status === "success" && typeof read.result === "string" ? read.result : "";
    const short = `${address.slice(0, 6)}…`;
    // Anyone can call a token USDC: one that shares a listed token's symbol shows its address too.
    const symbol = !named ? short : (TOKENS as Token[]).some((token) => token.symbol === named) ? `${named} ${short}` : named;
    return { symbol, name: symbol, address, decimals: 18, chainId: SEPOLIA_CHAIN_ID, color: colorFromAddress(address) };
  };

  return (
    <div className="mt-2.5 rounded-field border border-line bg-surface">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left text-[13px]"
      >
        <span className="font-medium">Route</span>
        <span className="text-ink-2">{rows.length === 1 ? "1 path" : `${rows.length} paths`}</span>
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
          className={`ml-auto shrink-0 text-ink-3 transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open ? (
        <div className="animate-fade border-t border-line px-3 pb-3 pt-2">
          <RouteFlow rows={rows} tokenIn={tokenIn} tokenOut={tokenOut} tokenAt={tokenAt} />
          <ul className="sr-only">
            {rows.map((row) => (
              <li key={row.key}>
                {percentLabel(row.share)}: {[tokenIn.symbol, ...row.vias.map((via) => tokenAt(via).symbol), tokenOut.symbol].join(" → ")}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
