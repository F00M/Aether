pragma solidity ^0.8.24;

import { Network } from "networks/sepolia/Network.sol";
import { IERC20V2 } from "./LibAsset.sol";

interface IAetherUsd {
    function mint(address to, uint256 amount) external;
    function redeem(address to, uint256 amount) external;
}

library LibAetherUsd {
    address internal constant USDC = Network.USDC;
    address internal constant AUSD = Network.AUSD;

    error InvalidRoute();

    function convert(address tokenIn, address tokenOut, uint256 amount) internal {
        if (tokenIn == USDC && tokenOut == AUSD) {
            IERC20V2(USDC).approve(AUSD, amount);
            IAetherUsd(AUSD).mint(address(this), amount);
        } else if (tokenIn == AUSD && tokenOut == USDC) {
            IAetherUsd(AUSD).redeem(address(this), amount);
        } else {
            revert InvalidRoute();
        }
    }
}
