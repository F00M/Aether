import { keeperRoute } from "@/lib/keeper-route";
import { restorePeg } from "@/lib/peg-keeper";

/**
 * GET /api/peg/restore — brings the pools that price aUSD off one USDC back to it. Called every 15
 * minutes, the most often the host allows.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = keeperRoute("peg/restore", restorePeg);
