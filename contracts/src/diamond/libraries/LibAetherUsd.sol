pragma solidity ^0.8.24;

import { IERC20V2 } from "./LibAsset.sol";

interface IAetherUsd {
    function mint(address to, uint256 amount) external;
    function redeem(address to, uint256 amount) external;
}

library LibAetherUsd {
    address internal constant USDC = 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238;
    address internal constant AUSD = 0x32b7C60Bf4E933eAbb8A92DE745cfE02b98E3d5F;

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
