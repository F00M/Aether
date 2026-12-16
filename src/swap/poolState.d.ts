/** Hand-written types for the pool state reader (plain JS); only what TSX callers use. */

/** Forgets every price read, so the next quote re-reads them. */
export function invalidatePoolStates(): void;
