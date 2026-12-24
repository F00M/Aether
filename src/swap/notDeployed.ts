import { BaseError, ContractFunctionZeroDataError } from "viem";

/** Whether a read failed because there is no contract at the address, and not because the RPC did. */
export const notDeployed = (error: Error) => error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionZeroDataError) !== null;
