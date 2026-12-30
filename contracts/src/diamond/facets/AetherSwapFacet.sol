pragma solidity ^0.8.24;

import { IERC20V2, IWETH9V2, SafeTransferV2 } from "../libraries/LibAsset.sol";
import { LibAether } from "../libraries/LibAether.sol";
import { LibAetherUsd } from "../libraries/LibAetherUsd.sol";
import { LibFeeDiscount } from "../libraries/LibFeeDiscount.sol";
import { LibPoolSwap } from "../libraries/LibPoolSwap.sol";

contract AetherSwapFacet {
    using SafeTransferV2 for IERC20V2;

    string public constant VERSION = "3.8.0";

    enum LegType {
        RETIRED_0,
        RETIRED_1,
        RETIRED_2,
        RETIRED_3,
        WRAP_ETH,
        UNWRAP_WETH,
        V3_POOL,
        V2_PAIR,
        V4_POOL,
        AETHER_USD
    }

    struct V3SingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    struct Leg {
        LegType legType;
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        address target;
        bytes path;
        V3SingleParams v3Single;
        bytes callData;
        uint256 value;
    }

    struct Route {
        uint256 amountIn;
        uint256 minAmountOut;
        Leg[] legs;
    }

    struct SwapParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint256 minAmountOut;
        address recipient;
        bool unwrapWeth;
        uint256 deadline;
        Route[] routes;
        address[] dustTokens;
    }

    struct Balances {
        uint256 native;
        uint256 weth;
        uint256 input;
        uint256 output;
        uint256[] dust;
    }

    event SwapExecuted(
        address indexed sender,
        address indexed recipient,
        address indexed tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 feeAmount
    );
    event RouteExecuted(uint256 indexed routeIndex, uint256 amountIn, uint256 amountOut);
    event LegExecuted(
        uint256 indexed routeIndex,
        uint256 indexed legIndex,
        LegType legType,
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOut
    );

    error Reentered();
    error Paused();
    error DeadlineExpired();
    error InvalidRecipient();
    error InvalidAmount();
    error InvalidRoute();
    error TokenNotAllowed(address token);
    error InsufficientOutput();
    error NativeTransferFailed();
    error PoolSwapUnauthorized();
    error PoolSwapNothingOwed();
    error PoolSwapOverpay();
    error PoolDoesNotExist();
    error InsufficientLiquidity();

    modifier nonReentrant() {
        LibAether.Storage storage s = LibAether.store();
        if (s.locked) revert Reentered();
        s.locked = true;
        _;
        s.locked = false;
    }

    function execute(SwapParams calldata params) external payable nonReentrant returns (uint256 amountOut) {
        if (LibAether.store().paused) revert Paused();
        if (block.timestamp > params.deadline) revert DeadlineExpired();
        if (params.recipient == address(0) || params.recipient == address(this)) revert InvalidRecipient();
        if (params.amountIn == 0 || params.routes.length == 0) revert InvalidAmount();
        if (params.tokenIn == params.tokenOut) revert InvalidRoute();

        address inputToken = _normalizeToken(params.tokenIn);
        address outputToken = _normalizeToken(params.tokenOut);
        _checkTokenAllowed(inputToken);
        _checkTokenAllowed(outputToken);

        Balances memory start = _balancesBefore(params);
        uint256 received = params.amountIn;
        if (params.tokenIn == address(0)) {
            if (msg.value != params.amountIn) revert InvalidAmount();
        } else {
            if (msg.value != 0) revert InvalidAmount();
            IERC20V2(inputToken).safeTransferFrom(msg.sender, address(this), params.amountIn);
            uint256 arrived = _gained(inputToken, start.input);
            if (arrived < received) received = arrived;
        }

        _runRoutes(params, received, start.output);

        uint256 feeAmount;
        (amountOut, feeAmount) = _payOut(params, start.output);
        uint256 unspent = _refund(params, start, inputToken);
        uint256 spent = unspent < params.amountIn ? params.amountIn - unspent : 0;

        emit SwapExecuted(msg.sender, params.recipient, inputToken, outputToken, spent, amountOut, feeAmount);
    }

    function _balancesBefore(SwapParams calldata params) internal view returns (Balances memory start) {
        start.native = address(this).balance - msg.value;
        start.weth = _balanceOfAsset(LibAether.store().weth);
        start.input = params.tokenIn == address(0) ? start.native : _balanceOfAsset(params.tokenIn);
        start.output = params.tokenOut == address(0) ? start.native : _balanceOfAsset(params.tokenOut);
        start.dust = new uint256[](params.dustTokens.length);
        for (uint256 i = 0; i < params.dustTokens.length; i++) {
            if (params.dustTokens[i] != address(0)) start.dust[i] = _balanceOfAsset(params.dustTokens[i]);
        }
    }

    function _runRoutes(SwapParams calldata params, uint256 received, uint256 outputBalance) internal {
        uint256 inputLeft = params.amountIn;

        for (uint256 i = 0; i < params.routes.length; i++) {
            Route calldata route = params.routes[i];
            if (route.amountIn == 0 || route.legs.length == 0) revert InvalidRoute();
            if (route.amountIn > inputLeft) revert InvalidAmount();
            inputLeft -= route.amountIn;
            uint256 routeAmountIn = received == params.amountIn
                ? route.amountIn
                : route.amountIn * received / params.amountIn;

            _runLegs(i, route, routeAmountIn, params.tokenIn, params.tokenOut);

            uint256 outputAfter = _balanceOfAsset(params.tokenOut);
            if (outputAfter < outputBalance) revert InsufficientOutput();
            uint256 routeAmountOut = outputAfter - outputBalance;
            if (routeAmountOut < route.minAmountOut) revert InsufficientOutput();
            outputBalance = outputAfter;
            emit RouteExecuted(i, routeAmountIn, routeAmountOut);
        }
    }

    function _runLegs(
        uint256 routeIndex,
        Route calldata route,
        uint256 available,
        address tokenIn,
        address tokenOut
    ) internal {
        address held = _normalizeToken(tokenIn);

        for (uint256 j = 0; j < route.legs.length; j++) {
            Leg calldata leg = route.legs[j];
            if (_normalizeToken(leg.tokenIn) != held) revert InvalidRoute();
            uint256 legAmountIn = leg.amountIn == 0 ? available : leg.amountIn;
            if (legAmountIn > available) revert InvalidAmount();

            available = _executeLeg(leg, legAmountIn);
            held = _normalizeToken(leg.tokenOut);
            emit LegExecuted(routeIndex, j, leg.legType, leg.tokenIn, leg.tokenOut, legAmountIn, available);
        }

        if (held != _normalizeToken(tokenOut)) revert InvalidRoute();
    }

    function _payOut(
        SwapParams calldata params,
        uint256 outputBefore
    ) internal returns (uint256 amountOut, uint256 feeAmount) {
        uint256 grossOut = _balanceOfAsset(params.tokenOut) - outputBefore;
        feeAmount = _takeFee(params.tokenOut, grossOut);
        amountOut = grossOut - feeAmount;

        if (params.tokenOut == address(0)) {
            _sendNative(params.recipient, amountOut);
        } else if (params.unwrapWeth) {
            address weth = LibAether.store().weth;
            if (params.tokenOut != weth) revert InvalidRoute();
            IWETH9V2(weth).withdraw(amountOut);
            _sendNative(params.recipient, amountOut);
        } else {
            uint256 recipientBefore = IERC20V2(params.tokenOut).balanceOf(params.recipient);
            IERC20V2(params.tokenOut).safeTransfer(params.recipient, amountOut);
            uint256 received = IERC20V2(params.tokenOut).balanceOf(params.recipient) - recipientBefore;
            if (received < amountOut) amountOut = received;
        }

        if (amountOut == 0 || amountOut < params.minAmountOut) revert InsufficientOutput();
    }

    function _refund(
        SwapParams calldata params,
        Balances memory start,
        address inputToken
    ) internal returns (uint256 unspent) {
        address weth = LibAether.store().weth;
        uint256 nativeLeft = _gained(address(0), start.native);
        uint256 wethLeft = _gained(weth, start.weth);

        if (inputToken == weth) {
            unspent = nativeLeft + wethLeft;
            _sendAsset(address(0), msg.sender, nativeLeft);
            _sendAsset(weth, msg.sender, wethLeft);
        } else {
            unspent = _gained(inputToken, start.input);
            _sendAsset(inputToken, msg.sender, unspent);
            _refundOutput(address(0), nativeLeft);
            _refundOutput(weth, wethLeft);
        }

        for (uint256 i = 0; i < params.dustTokens.length; i++) {
            address token = params.dustTokens[i];
            if (token == address(0) || token == weth || token == inputToken) continue;
            _refundOutput(token, _gained(token, start.dust[i]));
        }
    }

    function _refundOutput(address asset, uint256 amount) internal {
        if (amount == 0) return;
        _sendAsset(asset, msg.sender, amount - _takeFee(asset, amount));
    }

    function _executeLeg(Leg calldata leg, uint256 amountIn) internal returns (uint256 amountOut) {
        if (amountIn == 0) revert InvalidAmount();

        address tokenIn = _normalizeToken(leg.tokenIn);
        address tokenOut = _normalizeToken(leg.tokenOut);
        _checkTokenAllowed(tokenIn);
        _checkTokenAllowed(tokenOut);
        address weth = LibAether.store().weth;

        if (leg.legType == LegType.WRAP_ETH) {
            if (tokenIn != weth || tokenOut != weth) revert InvalidRoute();
            if (address(this).balance < amountIn) revert InvalidAmount();
            uint256 beforeWeth = IERC20V2(weth).balanceOf(address(this));
            IWETH9V2(weth).deposit{ value: amountIn }();
            amountOut = IERC20V2(weth).balanceOf(address(this)) - beforeWeth;
            if (amountOut < leg.minAmountOut) revert InsufficientOutput();
            return amountOut;
        }

        if (leg.legType == LegType.UNWRAP_WETH) {
            if (tokenIn != weth || tokenOut != weth) revert InvalidRoute();
            uint256 beforeNative = address(this).balance;
            IWETH9V2(weth).withdraw(amountIn);
            amountOut = address(this).balance - beforeNative;
            if (amountOut < leg.minAmountOut) revert InsufficientOutput();
            return amountOut;
        }

        uint256 beforeOut = _balanceOfAsset(leg.tokenOut);

        if (leg.legType == LegType.V3_POOL) {
            LibPoolSwap.swapV3(tokenIn, tokenOut, leg.v3Single.fee, amountIn, address(this));
        } else if (leg.legType == LegType.V2_PAIR) {
            LibPoolSwap.swapV2(tokenIn, tokenOut, amountIn, address(this), leg.target);
        } else if (leg.legType == LegType.V4_POOL) {
            LibPoolSwap.swapV4(leg.tokenIn, leg.tokenOut, amountIn, leg.callData);
        } else if (leg.legType == LegType.AETHER_USD) {
            LibAetherUsd.convert(tokenIn, tokenOut, amountIn);
        } else {
            revert InvalidRoute();
        }

        amountOut = _balanceOfAsset(leg.tokenOut) - beforeOut;
        if (amountOut < leg.minAmountOut) revert InsufficientOutput();
    }

    function _takeFee(address asset, uint256 amount) internal returns (uint256 feeAmount) {
        LibAether.Storage storage s = LibAether.store();
        uint256 charged = LibFeeDiscount.BPS - LibFeeDiscount.discountBpsOf(msg.sender);
        feeAmount = amount * s.feeBps * charged / (LibFeeDiscount.BPS * LibFeeDiscount.BPS);
        _sendAsset(asset, s.feeRecipient, feeAmount);
    }

    function _normalizeToken(address token) internal view returns (address) {
        return token == address(0) ? LibAether.store().weth : token;
    }

    function _balanceOfAsset(address token) internal view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20V2(token).balanceOf(address(this));
    }

    function _checkTokenAllowed(address token) internal view {
        LibAether.Storage storage s = LibAether.store();
        if (s.strictTokenList && !s.allowedToken[token]) revert TokenNotAllowed(token);
    }

    function _gained(address asset, uint256 before) internal view returns (uint256) {
        uint256 current = _balanceOfAsset(asset);
        if (current < before) revert InvalidAmount();
        return current - before;
    }

    function _sendAsset(address asset, address to, uint256 amount) internal {
        if (asset == address(0)) {
            _sendNative(to, amount);
        } else {
            IERC20V2(asset).safeTransfer(to, amount);
        }
    }

    function _sendNative(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, ) = to.call{ value: amount }("");
        if (!ok) revert NativeTransferFailed();
    }
}
