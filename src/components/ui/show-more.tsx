/** Opens the rest of a list that shows its first rows only, and closes it again. */
export function ShowMore({ expanded, title, onToggle }: { expanded: boolean; title: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      aria-label={`${expanded ? "Show less" : "Show more"}: ${title}`}
      onClick={onToggle}
      className="mt-1 flex h-10 w-full items-center justify-center gap-1.5 rounded-lg text-[13px] font-medium text-ink-2 transition-colors hover:bg-inset hover:text-ink"
    >
      {expanded ? "Show less" : "Show more"}
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" className={`transition-transform ${expanded ? "rotate-180" : ""}`}>
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}
