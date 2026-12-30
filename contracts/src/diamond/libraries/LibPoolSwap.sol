pragma solidity ^0.8.24;

import { Network } from "networks/sepolia/Network.sol";
import { LibAether } from "./LibAether.sol";
import { IERC20V2, SafeTransferV2 } from "./LibAsset.sol";

interface IUniswapV3PoolSwap {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

interface IUniswapV2PairSwap {
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IPoolManagerV4 {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 delta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

library LibPoolSwap {
    using SafeTransferV2 for IERC20V2;

    address internal constant V3_FACTORY = Network.V3_FACTORY;
    bytes32 internal constant V3_INIT_CODE_HASH =
        0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54;
    address internal constant V2_FACTORY = Network.V2_FACTORY;
    bytes32 internal constant V2_INIT_CODE_HASH =
        0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f;
    uint256 internal constant V2_FEE_BPS = 30;

    address internal constant POOL_MANAGER = Network.POOL_MANAGER;

    struct V4Hop {
        address currencyOut;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    uint160 internal constant MIN_SQRT_RATIO_PLUS_ONE = 4295128740;
    uint160 internal constant MAX_SQRT_RATIO_MINUS_ONE =
        1461446703485210103287273052203988822378723970341;

    bytes32 internal constant EXPECTED_POOL_SLOT = keccak256("aether.poolswap.expected.pool");
    bytes32 internal constant EXPECTED_TOKEN_SLOT = keccak256("aether.poolswap.expected.token");
    bytes32 internal constant MAX_PAY_SLOT = keccak256("aether.poolswap.max.pay");

    error PoolSwapUnauthorized();
    error PoolSwapNothingOwed();
    error PoolSwapOverpay();
    error PoolDoesNotExist();
    error InsufficientLiquidity();
    error InvalidRoute();
    error TokenNotAllowed(address token);

    function poolV3(address tokenA, address tokenB, uint24 fee) internal pure returns (address pool) {
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        pool = address(uint160(uint256(keccak256(abi.encodePacked(
            hex"ff",
            V3_FACTORY,
            keccak256(abi.encode(token0, token1, fee)),
            V3_INIT_CODE_HASH
        )))));
    }

    function pairV2(address tokenA, address tokenB) internal pure returns (address pair) {
        pair = _pairOf(tokenA, tokenB, V2_FACTORY, V2_INIT_CODE_HASH);
    }

    function _pairWithFee(
        address tokenA,
        address tokenB,
        address fork
    ) private pure returns (address pair, uint256 feeBps) {
        if (fork == address(0)) return (pairV2(tokenA, tokenB), V2_FEE_BPS);
        bytes32 initCodeHash;
        (initCodeHash, feeBps) = Network.v2Fork(fork);
        if (initCodeHash == 0) revert InvalidRoute();
        pair = _pairOf(tokenA, tokenB, fork, initCodeHash);
    }

    function _pairOf(
        address tokenA,
        address tokenB,
        address factory,
        bytes32 initCodeHash
    ) private pure returns (address pair) {
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        pair = address(uint160(uint256(keccak256(abi.encodePacked(
            hex"ff",
            factory,
            keccak256(abi.encodePacked(token0, token1)),
            initCodeHash
        )))));
    }

    function swapV3(
        address tokenIn,
        address tokenOut,
        uint24 fee,
        uint256 amountIn,
        address recipient
    ) internal returns (uint256 amountOut) {
        address pool = poolV3(tokenIn, tokenOut, fee);
        if (pool.code.length == 0) revert PoolDoesNotExist();
        bool zeroForOne = tokenIn < tokenOut;

        _armCallback(pool, tokenIn, amountIn);
        (int256 amount0, int256 amount1) = IUniswapV3PoolSwap(pool).swap(
            recipient,
            zeroForOne,
            int256(amountIn),
            zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE,
            abi.encode(tokenIn)
        );
        _disarmCallback();

        int256 received = zeroForOne ? -amount1 : -amount0;
        amountOut = received > 0 ? uint256(received) : 0;
    }

    function swapV2(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        address recipient,
        address fork
    ) internal returns (uint256 amountOut) {
        (address pair, uint256 feeBps) = _pairWithFee(tokenIn, tokenOut, fork);
        if (pair.code.length == 0) revert PoolDoesNotExist();
        bool zeroForOne = tokenIn < tokenOut;

        (uint112 reserve0, uint112 reserve1, ) = IUniswapV2PairSwap(pair).getReserves();
        (uint256 reserveIn, uint256 reserveOut) = zeroForOne
            ? (uint256(reserve0), uint256(reserve1))
            : (uint256(reserve1), uint256(reserve0));
        if (reserveIn == 0 || reserveOut == 0) revert InsufficientLiquidity();

        IERC20V2(tokenIn).safeTransfer(pair, amountIn);
        uint256 amountInWithFee = (IERC20V2(tokenIn).balanceOf(pair) - reserveIn) * (10_000 - feeBps);
        amountOut = (amountInWithFee * reserveOut) / (reserveIn * 10_000 + amountInWithFee);
        if (amountOut == 0) revert InsufficientLiquidity();

        IUniswapV2PairSwap(pair).swap(
            zeroForOne ? 0 : amountOut,
            zeroForOne ? amountOut : 0,
            recipient,
            ""
        );
    }

    function swapV4(address currencyIn, address currencyOut, uint256 amountIn, bytes calldata hops) internal {
        _armCallback(POOL_MANAGER, currencyIn, amountIn);
        IPoolManagerV4(POOL_MANAGER).unlock(abi.encode(currencyIn, currencyOut, amountIn, hops));
        _disarmCallback();
    }

    function runV4Callback(bytes calldata data) internal {
        if (msg.sender != POOL_MANAGER || _load(EXPECTED_POOL_SLOT) != POOL_MANAGER) revert PoolSwapUnauthorized();
        (address currencyIn, address currencyOut, uint256 amountIn, bytes memory path) =
            abi.decode(data, (address, address, uint256, bytes));
        if (currencyIn != _load(EXPECTED_TOKEN_SLOT)) revert PoolSwapUnauthorized();
        if (amountIn > _loadUint(MAX_PAY_SLOT)) revert PoolSwapOverpay();
        V4Hop[] memory hops = abi.decode(path, (V4Hop[]));
        if (hops.length == 0 || hops[hops.length - 1].currencyOut != currencyOut) revert InvalidRoute();
        _checkHopsAllowed(hops);

        address held = currencyIn;
        uint256 amount = _settleV4(currencyIn, amountIn);
        for (uint256 i = 0; i < hops.length; i++) {
            (uint256 spent, uint256 received) = _swapV4Hop(held, hops[i], amount);
            if (spent > amount) revert PoolSwapOverpay();
            if (spent < amount) {
                if (i > 0) revert InsufficientLiquidity();
                IPoolManagerV4(POOL_MANAGER).take(held, address(this), amount - spent);
            }
            held = hops[i].currencyOut;
            amount = received;
        }
        IPoolManagerV4(POOL_MANAGER).take(held, address(this), amount);
    }

    function _checkHopsAllowed(V4Hop[] memory hops) private view {
        LibAether.Storage storage s = LibAether.store();
        if (!s.strictTokenList) return;
        for (uint256 i = 0; i < hops.length; i++) {
            address token = hops[i].currencyOut == address(0) ? s.weth : hops[i].currencyOut;
            if (!s.allowedToken[token]) revert TokenNotAllowed(token);
        }
    }

    function _settleV4(address currency, uint256 amount) private returns (uint256 paid) {
        IPoolManagerV4(POOL_MANAGER).sync(currency);
        if (currency == address(0)) return IPoolManagerV4(POOL_MANAGER).settle{ value: amount }();
        IERC20V2(currency).safeTransfer(POOL_MANAGER, amount);
        return IPoolManagerV4(POOL_MANAGER).settle();
    }

    function _swapV4Hop(
        address currencyIn,
        V4Hop memory hop,
        uint256 amountIn
    ) private returns (uint256 spent, uint256 received) {
        bool zeroForOne = currencyIn < hop.currencyOut;
        int256 delta = IPoolManagerV4(POOL_MANAGER).swap(
            IPoolManagerV4.PoolKey({
                currency0: zeroForOne ? currencyIn : hop.currencyOut,
                currency1: zeroForOne ? hop.currencyOut : currencyIn,
                fee: hop.fee,
                tickSpacing: hop.tickSpacing,
                hooks: hop.hooks
            }),
            IPoolManagerV4.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE
            }),
            ""
        );
        int256 amount0 = delta >> 128;
        int256 amount1 = int128(delta);
        (int256 paid, int256 gained) = zeroForOne ? (-amount0, amount1) : (-amount1, amount0);
        if (paid <= 0) revert PoolSwapNothingOwed();
        if (gained <= 0) revert InsufficientLiquidity();
        return (uint256(paid), uint256(gained));
    }

    function payV3Callback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) internal {
        address expectedPool = _load(EXPECTED_POOL_SLOT);
        if (expectedPool == address(0) || msg.sender != expectedPool) revert PoolSwapUnauthorized();

        address tokenIn = abi.decode(data, (address));
        if (tokenIn != _load(EXPECTED_TOKEN_SLOT)) revert PoolSwapUnauthorized();

        uint256 amountToPay = amount0Delta > 0
            ? uint256(amount0Delta)
            : (amount1Delta > 0 ? uint256(amount1Delta) : 0);
        if (amountToPay == 0) revert PoolSwapNothingOwed();
        if (amountToPay > _loadUint(MAX_PAY_SLOT)) revert PoolSwapOverpay();

        IERC20V2(tokenIn).safeTransfer(msg.sender, amountToPay);
    }

    function _armCallback(address pool, address tokenIn, uint256 maxPay) private {
        _store(EXPECTED_POOL_SLOT, pool);
        _store(EXPECTED_TOKEN_SLOT, tokenIn);
        _storeUint(MAX_PAY_SLOT, maxPay);
    }

    function _disarmCallback() private {
        _store(EXPECTED_POOL_SLOT, address(0));
        _store(EXPECTED_TOKEN_SLOT, address(0));
        _storeUint(MAX_PAY_SLOT, 0);
    }

    function _store(bytes32 slot, address value) private {
        assembly {
            tstore(slot, value)
        }
    }

    function _storeUint(bytes32 slot, uint256 value) private {
        assembly {
            tstore(slot, value)
        }
    }

    function _load(bytes32 slot) private view returns (address value) {
        assembly {
            value := tload(slot)
        }
    }

    function _loadUint(bytes32 slot) private view returns (uint256 value) {
        assembly {
            value := tload(slot)
        }
    }
}
