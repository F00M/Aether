/**
 * Sends what a schedule has to send, from the keeper's own wallet: simulated first, paid for with a gas
 * limit of its own, and counted in one report. Server-only.
 */
import { BaseError, ContractFunctionRevertedError, decodeErrorResult, ExecutionRevertedError, isHex, keccak256, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";

// First of the engine: without it the client below settles for the public endpoint, for every route
// that shares this process.
import "./server-engine";
import { TX_GAS_CAP } from "../swap/aetherBuilder";
import { client } from "../swap/quoteProviders";
import { withRoom } from "./gas";

// A run has to end inside the route's maxDuration: no new sale after this, then a wait for receipts.
const START_UNTIL_MS = 30_000;
const RECEIPTS_UNTIL_MS = 52_000;
const RECEIPT_POLL_MS = 2_000;

type Sent = { what: string; hash: Hex; status: "confirmed" | "failed" | "waiting" };
export type KeeperRun = { status: "done" | "not deployed" | "not the operator"; sent: Sent[]; skipped: Record<string, string> };

/** Why a call was not sent. `abi` names what a contract refused with once its gas was estimated. */
// Never the message itself: a client's error can quote the endpoint it asked, key included.
export function reasonOf(error: unknown, abi: Abi = []): string {
  const causeThat = (is: (cause: unknown) => boolean) => (error instanceof BaseError ? error.walk(is) : null);
  const simulated = causeThat((cause) => cause instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  if (simulated) return simulated.data?.errorName ?? "reverted";
  if (!causeThat((cause) => cause instanceof ExecutionRevertedError)) return "no answer from the network";
  const answer = causeThat((cause) => isHex((cause as { data?: unknown }).data)) as { data?: Hex } | null;
  try {
    return decodeErrorResult({ abi, data: answer?.data ?? "0x" }).errorName;
  } catch {
    return "reverted";
  }
}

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
    for (let attempt = 0; ; attempt++) {
      const raw = await signer.signTransaction({ chainId: sepolia.id, type: "eip1559", to, data, gas, ...start });
      const hash = keccak256(raw);
      try {
        await client.sendRawTransaction({ serializedTransaction: raw });
      } catch (error) {
        const { message } = error as Error;
        // A slow endpoint has a second one asked beside it, which may say it has the transaction already, or
        // that its nonce is used once it is in a block.
        const taken = /nonce too low|oldnonce|replacement/i.test(message);
        const known = taken ? await client.getTransaction({ hash }).catch(() => null) : /already|\bknown/i.test(message);
        if (taken && !known && attempt === 0) {
          // Another schedule's run sent with that nonce first: they share this wallet.
          const pending = await client.getTransactionCount({ address: signer.address, blockTag: "pending" });
          start.nonce = Math.max(pending, start.nonce + 1);
          continue;
        }
        if (!known) {
          run.skipped[what] = /insufficient funds/i.test(message) ? "no ETH left for gas" : "could not be sent";
          return false;
        }
      }
      start.nonce++;
      run.sent.push({ what, hash, status: "waiting" });
      return true;
    }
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
