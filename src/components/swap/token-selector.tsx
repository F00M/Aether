"use client";

import { useEffect, useMemo, useState } from "react";
import { formatUnits } from "viem";
import { useQuery } from "@tanstack/react-query";
import { useAccount, usePublicClient } from "wagmi";

import { Modal } from "@/components/ui/modal";
import { TokenIcon } from "@/components/ui/token-icon";
import { TOKENS } from "@/config/tokens";
import { formatAmount, shortenAddress } from "@/lib/format";
import { ausdSwappableQuery } from "@/lib/queries";
import { isAusd } from "@/swap/aetherUsd";
import type { Token } from "@/swap/types";

const ERC20_ABI = [
  { name: "symbol", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { name: "name", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { name: "decimals", type: "function", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

const CORE_TOKENS = new Set(["ETH", "AETHER", "WETH", "USDC", "aUSD", "UNI", "LINK", "Sepolia", "IDRX", "ZRO", "PEPE"]);

function tokenCategory(token: Token) {
  return CORE_TOKENS.has(token.symbol) ? "Core" : "Test tokens";
}

/**
 * Every listed token, the one on the other side of the swap included: picking that one swaps the
 * two sides, as it does on other DEXs, instead of the token being missing from the list.
 */
export function TokenSelector({
  selected,
  onSelect,
  onClose,
}: {
  selected: Token | null;
  onSelect: (token: Token) => void;
  onClose: () => void;
}) {
  const client = usePublicClient();
  const { address } = useAccount();
  const [search, setSearch] = useState("");
  const [customToken, setCustomToken] = useState<Token | null>(null);
  const [fetchingToken, setFetchingToken] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [balances, setBalances] = useState<Record<string, string>>({});
  // A token found by address waits here for an explicit "Import" before it is used.
  const [importing, setImporting] = useState<Token | null>(null);
  const { data: ausdSwappable = false } = useQuery(ausdSwappableQuery());
  const listed = useMemo(() => (TOKENS as Token[]).filter((token) => ausdSwappable || !isAusd(token)), [ausdSwappable]);

  // Balances for every listed token, in parallel.
  useEffect(() => {
    if (!address || !client) return;
    let cancelled = false;

    const fetchAll = async () => {
      const results: Record<string, string> = {};
      await Promise.allSettled(
        listed.map(async (t) => {
          try {
            if (t.address === "ETH") {
              const native = await client.getBalance({ address });
              results[t.address] = formatUnits(native, t.decimals);
              return;
            }
            const bal = await client.readContract({
              address: t.address as `0x${string}`,
              abi: ERC20_ABI,
              functionName: "balanceOf",
              args: [address],
            });
            results[t.address] = formatUnits(bal as bigint, t.decimals);
          } catch {
            // A read that failed shows no balance rather than a 0 the wallet may not have.
          }
        }),
      );
      if (!cancelled) setBalances(results);
    };

    fetchAll();
    return () => {
      cancelled = true;
    };
  }, [address, client, listed]);

  // Paste any ERC-20 address to add it ad hoc.
  useEffect(() => {
    const isAddress = /^0x[0-9a-fA-F]{40}$/.test(search);
    if (!isAddress || !client) {
      setCustomToken(null);
      setFetchError(null);
      return;
    }
    const known = listed.find(
      (t) => t.address.toLowerCase() === search.toLowerCase(),
    );
    if (known) return;

    setFetchingToken(true);
    setFetchError(null);
    setCustomToken(null);

    Promise.all([
      client.readContract({ address: search as `0x${string}`, abi: ERC20_ABI, functionName: "symbol" }),
      client.readContract({ address: search as `0x${string}`, abi: ERC20_ABI, functionName: "name" }),
      client.readContract({ address: search as `0x${string}`, abi: ERC20_ABI, functionName: "decimals" }),
    ])
      .then(([symbol, name, decimals]) => {
        setCustomToken({
          symbol: symbol as string,
          name: name as string,
          decimals: Number(decimals),
          address: search,
          chainId: 11155111,
          color: `#${search.slice(2, 8)}`,
        });
      })
      .catch(() => setFetchError("Contract not found or not an ERC20"))
      .finally(() => setFetchingToken(false));
  }, [search, client, listed]);

  const term = search.trim().toLowerCase();
  const filtered = listed.filter(
    (t) => t.symbol.toLowerCase().includes(term) || t.name.toLowerCase().includes(term) || t.address.toLowerCase() === term,
  );

  const grouped = ["Core", "Test tokens"]
    .map((category) => ({
      category,
      tokens: filtered.filter((token) => tokenCategory(token) === category),
    }))
    .filter((group) => group.tokens.length > 0);

  const pick = (token: Token) => {
    onSelect(token);
    onClose();
  };

  if (importing) {
    return (
      <Modal open onClose={onClose} title="Import token">
        <div className="px-5 py-5">
          <div className="flex items-center gap-3">
            <TokenIcon token={importing} size="lg" />
            <div className="min-w-0">
              <p className="text-[15px] font-semibold">{importing.symbol}</p>
              <p className="truncate text-[13px] text-ink-2">{importing.name}</p>
            </div>
          </div>
          <a
            href={`https://sepolia.etherscan.io/token/${importing.address}`}
            target="_blank"
            rel="noreferrer"
            className="nums mt-4 inline-flex text-[13px] text-ink-2 underline decoration-line-2 underline-offset-2 hover:text-ink"
          >
            {shortenAddress(importing.address, 6)} ↗
          </a>
          <p className="mt-4 rounded-field border border-warn/25 bg-warn/8 px-3.5 py-2.5 text-[13px] leading-relaxed text-warn">
            Not on Aether&apos;s token list. Anyone can create a token with this name: check the contract before you trade it.
          </p>
          <div className="mt-5 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setImporting(null)}
              className="h-11 rounded-field border border-line bg-surface text-[14px] font-medium text-ink hover:bg-inset"
            >
              Back
            </button>
            <button type="button" onClick={() => pick(importing)} className="h-11 rounded-field bg-ink text-[14px] font-medium text-on-fill hover:bg-ink/88">
              Import
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={onClose} title="Select token" fixedHeight>
      <div className="border-b border-line px-5 pb-4 pt-4">
        <div className="flex items-center gap-2.5 rounded-field border border-line bg-inset px-3.5 py-2.5 focus-within:border-accent focus-within:bg-surface">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="7" cy="7" r="4.6" stroke="var(--color-ink-3)" strokeWidth="1.5" />
            <path
              d="M10.5 10.5 14 14"
              stroke="var(--color-ink-3)"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <input
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name or paste address"
            aria-label="Search tokens"
            autoComplete="off"
            // 16px on a phone: iOS Safari zooms the page into any field with smaller text.
            className="w-full bg-transparent text-[16px] outline-none placeholder:text-ink-3 sm:text-[14px]"
          />
        </div>
      </div>

      <div>
        {fetchingToken ? (
          <p className="px-5 py-5 text-center text-[13px] text-ink-2">Fetching token info…</p>
        ) : null}

        {fetchError ? (
          <p className="border-b border-line bg-neg/8 px-5 py-3 text-[13px] text-neg">
            {fetchError}
          </p>
        ) : null}

        {customToken ? (
          <TokenRow
            token={customToken}
            selected={selected}
            balances={balances}
            onPick={setImporting}
          />
        ) : null}

        {grouped.map((group) => (
          <div key={group.category}>
            {/* A lone header over the whole list is noise — it earns its place
                only once the list actually splits into groups. */}
            {grouped.length > 1 ? (
              <p className="bg-inset px-5 py-1.5 text-[12px] font-semibold uppercase tracking-[0.08em] text-ink-3">
                {group.category}
              </p>
            ) : null}
            {group.tokens.map((token) => (
              <TokenRow
                key={token.address}
                token={token}
                selected={selected}
                balances={balances}
                onPick={pick}
              />
            ))}
          </div>
        ))}

        {!fetchingToken && !customToken && filtered.length === 0 ? (
          <p className="px-5 py-10 text-center text-[13px] text-ink-2">No token matches &ldquo;{search.trim()}&rdquo;</p>
        ) : null}
      </div>
    </Modal>
  );
}

function TokenRow({
  token,
  selected,
  balances,
  onPick,
}: {
  token: Token;
  selected: Token | null;
  balances: Record<string, string>;
  onPick: (token: Token) => void;
}) {
  const isSelected = selected?.address.toLowerCase() === token.address.toLowerCase();
  const bal = balances[token.address];
  const balFormatted = bal ? formatAmount(parseFloat(bal), { roundDown: true }) : "";

  return (
    <button
      type="button"
      onClick={() => onPick(token)}
      className={`flex w-full items-center gap-3 border-b border-line px-5 py-3 text-left transition-colors last:border-0 ${
        isSelected ? "bg-accent-wash" : "hover:bg-inset"
      }`}
    >
      <TokenIcon token={token} size="lg" />

      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-medium">{token.symbol}</span>
        <span className="block truncate text-[13px] text-ink-2">{token.name}</span>
      </span>

      <span className="flex items-center gap-2">
        <span className="nums text-[14px]">{balFormatted}</span>
        {isSelected ? (
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M3 8l4 4 6-7"
              stroke="var(--color-accent)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : null}
      </span>
    </button>
  );
}
