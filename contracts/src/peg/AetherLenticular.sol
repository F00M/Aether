pragma solidity ^0.8.24;

import { LibAetherUsd } from "../diamond/libraries/LibAetherUsd.sol";
import { IERC20V2, IWETH9V2, SafeTransferV2 } from "../diamond/libraries/LibAsset.sol";
import { IPoolManagerV4, LibPoolSwap } from "../diamond/libraries/LibPoolSwap.sol";

interface IAether {
    function feeRecipient() external view returns (address);
    function weth() external view returns (address);
}

interface IUniswapV3PoolPrice {
    function slot0() external view returns (uint160 sqrtPriceX96);
}

contract AetherLenticular {
    using SafeTransferV2 for IERC20V2;

    enum Version {
        V2,
        V3,
        V4
    }

    struct Hop {
        Version version;
        address tokenIn;
        address tokenOut;
        uint24 fee;
        int24 tickSpacing;
    }

    uint256 public constant MAX_HOPS = 2;
    uint256 public constant LAST_SHARE = 100;
    uint256 public constant LAST_MOST = 1e6;

    IERC20V2 private constant USDC = IERC20V2(LibAetherUsd.USDC);
    address private constant AUSD = LibAetherUsd.AUSD;
    IPoolManagerV4 private constant POOL_MANAGER = IPoolManagerV4(LibPoolSwap.POOL_MANAGER);
    uint160 private constant ONE_FOR_ONE = 1 << 96;

    IAether public immutable aether;
    IWETH9V2 public immutable weth;

    event Restored(address indexed caller, bool indexed minted, uint256 amount, uint256 gain);

    error InvalidAddress();
    error InvalidPath();
    error InvalidAmount();
    error NotPoolManager();
    error PastPeg();
    error TooLittleGained(uint256 gain);

    constructor(address aether_) {
        if (aether_.code.length == 0) revert InvalidAddress();
        aether = IAether(aether_);
        weth = IWETH9V2(IAether(aether_).weth());
        if (address(weth).code.length == 0) revert InvalidAddress();
    }

    receive() external payable {}

    function restore(Hop[] calldata path, uint256 amount, uint256 least) external returns (uint256 gain) {
        if (path.length == 0 || path.length > MAX_HOPS) revert InvalidPath();
        bool minted = path[0].tokenIn == AUSD;
        if (!minted && path[0].tokenIn != address(USDC)) revert InvalidPath();
        if (path[path.length - 1].tokenOut != (minted ? address(USDC) : AUSD)) revert InvalidPath();
        if (amount < LAST_SHARE || amount > uint128(type(int128).max)) revert InvalidAmount();

        gain = abi.decode(POOL_MANAGER.unlock(abi.encode(path, amount)), (uint256));
        if (gain < least) revert TooLittleGained(gain);

        emit Restored(msg.sender, minted, amount, gain);
        USDC.safeTransfer(aether.feeRecipient(), USDC.balanceOf(address(this)));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert NotPoolManager();
        (Hop[] memory path, uint256 amount) = abi.decode(data, (Hop[], uint256));

        POOL_MANAGER.take(address(USDC), address(this), amount);
        uint256 last = amount / LAST_SHARE;
        if (last > LAST_MOST) last = LAST_MOST;
        uint256 back = _roundTrip(path, amount - last);
        uint256 lastBack = _roundTrip(path, last);
        if (lastBack < last) revert PastPeg();
        _settle(address(USDC), amount);

        return abi.encode(back + lastBack - amount);
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        LibPoolSwap.payV3Callback(amount0Delta, amount1Delta, data);
    }

    function _roundTrip(Hop[] memory path, uint256 amount) private returns (uint256) {
        address held = path[0].tokenIn;
        if (held == AUSD) LibAetherUsd.convert(address(USDC), AUSD, amount);
        for (uint256 i; i < path.length; i++) {
            if (held != path[i].tokenIn) _wrap(held, path[i].tokenIn, amount);
            amount = _swap(path[i], amount, path.length == 1);
            held = path[i].tokenOut;
        }
        if (held == AUSD) LibAetherUsd.convert(AUSD, address(USDC), amount);
        return amount;
    }

    function _wrap(address from, address to, uint256 amount) private {
        if (from == address(0) && to == address(weth)) weth.deposit{ value: amount }();
        else if (from == address(weth) && to == address(0)) weth.withdraw(amount);
        else revert InvalidPath();
    }

    function _swap(Hop memory hop, uint256 amount, bool direct) private returns (uint256) {
        if (hop.version == Version.V4) return _swapV4(hop, amount, direct);
        if (hop.version == Version.V2) {
            return LibPoolSwap.swapV2(hop.tokenIn, hop.tokenOut, amount, address(this), address(0));
        }
        uint256 left = IERC20V2(hop.tokenIn).balanceOf(address(this)) - amount;
        uint256 amountOut = LibPoolSwap.swapV3(hop.tokenIn, hop.tokenOut, hop.fee, amount, address(this));
        if (IERC20V2(hop.tokenIn).balanceOf(address(this)) != left) revert LibPoolSwap.InsufficientLiquidity();
        if (direct) {
            uint160 price = IUniswapV3PoolPrice(LibPoolSwap.poolV3(hop.tokenIn, hop.tokenOut, hop.fee)).slot0();
            if (hop.tokenIn < hop.tokenOut ? price < ONE_FOR_ONE : price > ONE_FOR_ONE) revert PastPeg();
        }
        return amountOut;
    }

    function _swapV4(Hop memory hop, uint256 amount, bool direct) private returns (uint256) {
        bool zeroForOne = hop.tokenIn < hop.tokenOut;
        int256 delta = POOL_MANAGER.swap(
            IPoolManagerV4.PoolKey({
                currency0: zeroForOne ? hop.tokenIn : hop.tokenOut,
                currency1: zeroForOne ? hop.tokenOut : hop.tokenIn,
                fee: hop.fee,
                tickSpacing: hop.tickSpacing,
                hooks: address(0)
            }),
            IPoolManagerV4.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amount),
                sqrtPriceLimitX96: direct
                    ? ONE_FOR_ONE
                    : zeroForOne ? LibPoolSwap.MIN_SQRT_RATIO_PLUS_ONE : LibPoolSwap.MAX_SQRT_RATIO_MINUS_ONE
            }),
            ""
        );
        int256 amount0 = delta >> 128;
        int256 amount1 = int128(delta);
        (int256 paid, int256 gained) = zeroForOne ? (-amount0, amount1) : (-amount1, amount0);
        if (direct && paid != int256(amount)) revert PastPeg();
        if (paid != int256(amount) || gained <= 0) revert LibPoolSwap.InsufficientLiquidity();

        _settle(hop.tokenIn, amount);
        POOL_MANAGER.take(hop.tokenOut, address(this), uint256(gained));
        return uint256(gained);
    }

    function _settle(address currency, uint256 amount) private {
        POOL_MANAGER.sync(currency);
        if (currency == address(0)) {
            POOL_MANAGER.settle{ value: amount }();
        } else {
            IERC20V2(currency).safeTransfer(address(POOL_MANAGER), amount);
            POOL_MANAGER.settle();
        }
    }
}
