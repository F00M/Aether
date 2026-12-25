/**
 * Sends what a schedule has to send, from the keeper's own wallet: simulated first, paid for with a gas
 * limit of its own, and counted in one report. Server-only.
 */
import { BaseError, ContractFunctionRevertedError, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

import { TX_GAS_CAP } from "../swap/aetherBuilder";
import { client } from "../swap/quoteProviders";
import { withRoom } from "./gas";

// A run has to end inside the route's maxDuration: no new sale after this, then a wait for receipts.
const START_UNTIL_MS = 30_000;
const RECEIPTS_UNTIL_MS = 52_000;
const RECEIPT_POLL_MS = 2_000;

type Sent = { what: string; hash: Hex; status: "confirmed" | "failed" | "waiting" };
export type KeeperRun = { status: "done" | "not deployed" | "not the operator"; sent: Sent[]; skipped: Record<string, string> };

// Never the message itself: a client's error can quote the endpoint it asked, key included.
export const reasonOf = (error: unknown): string => {
  const revert = error instanceof BaseError ? error.walk((cause) => cause instanceof ContractFunctionRevertedError) : null;
  if (revert instanceof ContractFunctionRevertedError) return revert.data?.errorName ?? "reverted";
  return "no answer from the network";
};

export type Keeper = ReturnType<typeof startRun>;

export function startRun(key: Hex) {
  const startedAt = Date.now();
  const signer = privateKeyToAccount(key);
  const run: KeeperRun = { status: "done", sent: [], skipped: {} };
  let start: { nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | null = null;

  /** Sends a call that has just been simulated. False when no more can be sent after it. */
  async function send(what: string, to: Hex, data: Hex): Promise<boolean> {
    if (!start) {
      const [nonce, price] = await Promise.all([client.getTransactionCount({ address: signer.address, blockTag: "pending" }), client.estimateFeesPerGas()]);
      // Room for the base fee to double before it lands.
      start = { nonce, maxFeePerGas: price.maxFeePerGas * 2n, maxPriorityFeePerGas: price.maxPriorityFeePerGas };
    }
    const estimate = await client.estimateGas({ account: signer.address, to, data });
    if (estimate > TX_GAS_CAP) {
      run.skipped[what] = "needs too much gas";
      return true;
    }
    const gas = withRoom(estimate) < TX_GAS_CAP ? withRoom(estimate) : TX_GAS_CAP;
    const raw = await signer.signTransaction({ chainId: sepolia.id, type: "eip1559", to, data, gas, ...start });
    try {
      await client.sendRawTransaction({ serializedTransaction: raw });
    } catch (error) {
      // A slow endpoint has a second one asked beside it, which may say it has the transaction already.
      if (!/already|known/i.test((error as Error).message)) {
        run.skipped[what] = /insufficient funds/i.test((error as Error).message) ? "no ETH left for gas" : "could not be sent";
        return false;
      }
    }
    start.nonce++;
    run.sent.push({ what, hash: keccak256(raw), status: "waiting" });
    return true;
  }

  /** Waits for what was sent to be in a block, as long as the run has time for it. */
  async function landed(): Promise<void> {
    while (run.sent.some((sent) => sent.status === "waiting") && Date.now() - startedAt < RECEIPTS_UNTIL_MS) {
      await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_MS));
      await Promise.all(
        run.sent.map(async (sent) => {
          if (sent.status !== "waiting") return;
          const receipt = await client.getTransactionReceipt({ hash: sent.hash }).catch(() => null);
          if (receipt) sent.status = receipt.status === "success" ? "confirmed" : "failed";
        }),
      );
    }
  }

  return { run, account: signer.address, send, landed, /** Whether there is time to start on something more. */ hasTime: () => Date.now() - startedAt < START_UNTIL_MS };
}
