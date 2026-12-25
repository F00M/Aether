import { useMutation } from "@tanstack/react-query";
import { sendTransaction } from "viem/actions";
import { useConfig, type Config } from "wagmi";
import { getConnectorClient } from "wagmi/actions";

type Transaction = { to: `0x${string}`; data?: `0x${string}`; value?: bigint; gas?: bigint };
type WalletRequest = { method: string; params?: unknown };

/** The connections, by wagmi's id, whose wallet knows the gas limit as `gasLimit` only. */
const namesItGasLimit = new Set<string>();
const refusesGas = (error: unknown) => /invalid transaction key: gas\b/i.test((error as Error)?.message ?? "");

/**
 * Hands a transaction to the connected wallet, with the gas worked out here (see lib/gas).
 *
 * JSON-RPC calls that field `gas`. A wallet that passes the request to ethers 5 as it came refuses the
 * whole transaction over it, before anything is signed: ethers has the field as `gasLimit`. Such a
 * wallet is asked again with that name, and with that name first from then on.
 */
async function sendFromWallet(config: Config, transaction: Transaction): Promise<`0x${string}`> {
  const client = await getConnectorClient(config, { assertChainId: false });
  const connection = config.state.current ?? "";
  const ask = client.request as (request: WalletRequest, options?: unknown) => Promise<unknown>;

  const request = async (asked: WalletRequest, options?: unknown) => {
    if (asked.method !== "eth_sendTransaction") return ask(asked, options);
    const askWithGasLimit = () => {
      const [{ gas, ...rest }] = asked.params as [Record<string, unknown>];
      return ask({ ...asked, params: [gas === undefined ? rest : { ...rest, gasLimit: gas }] }, options);
    };
    if (namesItGasLimit.has(connection)) return askWithGasLimit();
    try {
      return await ask(asked, options);
    } catch (error) {
      if (!refusesGas(error)) throw error;
      namesItGasLimit.add(connection);
      return askWithGasLimit();
    }
  };

  return sendTransaction({ ...client, request: request as typeof client.request }, { ...transaction, chain: null });
}

/** wagmi's hook of the same name, for wallets of either kind. */
export function useSendTransaction() {
  const config = useConfig();
  const { mutateAsync, ...result } = useMutation({
    mutationKey: ["sendTransaction"],
    mutationFn: (transaction: Transaction) => sendFromWallet(config, transaction),
  });
  return { ...result, sendTransactionAsync: mutateAsync };
}
