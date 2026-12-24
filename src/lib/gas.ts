import { BaseError, HttpRequestError, TimeoutError, type PublicClient } from "viem";

type Transaction = { account: `0x${string}`; to: `0x${string}`; data: `0x${string}`; value?: bigint };

const TRIES_AFTER_APPROVAL = 4;
const RETRY_MS = 1_500;
const LATER_WRITES = 300_000n;

const unanswered = (error: unknown) =>
  error instanceof BaseError && Boolean(error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError));

/**
 * The gas to send with an estimate: a quarter more, and room for two storage slots written for the
 * first time. The estimate stands on the last block's clock. Right after a claim there is nothing
 * earned on it yet, and right after a lock no new entry in the history, but both are there to write
 * when the transaction lands: an unstake sent with a quarter more alone ran out of gas.
 */
export const withRoom = (estimate: bigint) => (estimate * 125n) / 100n + LATER_WRITES;

/**
 * Runs a transaction from the wallet's own address without sending it, and answers the gas to send
 * it with. Throws `refusal` when the transaction would revert.
 *
 * A wallet left to estimate for itself asks a node of its own, which can be a block behind: right
 * after an approval it has not seen it, and refuses a transaction that would have gone through. The
 * node asked here can be behind just the same, so after an approval it is given a few tries.
 */
export async function gasToSend(client: PublicClient, transaction: Transaction, { refusal, afterApproval = false }: { refusal: string; afterApproval?: boolean }): Promise<bigint> {
  for (let tries = afterApproval ? TRIES_AFTER_APPROVAL : 1; ; tries--) {
    try {
      return withRoom(await client.estimateGas(transaction));
    } catch (error) {
      if (tries <= 1) throw new Error(unanswered(error) ? "The network did not answer, so nothing was sent. Try again." : refusal);
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}
