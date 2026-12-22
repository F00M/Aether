pragma solidity ^0.8.24;

import { IERC20V2, IPermit2V2, IV3SwapRouterV2, IWETH9V2, SafeTransferV2 } from "../libraries/LibAsset.sol";
import { LibAether } from "../libraries/LibAether.sol";
import { LibPoolSwap } from "../libraries/LibPoolSwap.sol";

contract AetherSwapFacet {
    using SafeTransferV2 for IERC20V2;

    string public constant VERSION = "3.4.0";

    enum LegType {
        V3_SINGLE,
        V3_PATH,
        UNIVERSAL_ROUTER,
        EXTERNAL_CALL,
        WRAP_ETH,
        UNWRAP_WETH,
        V3_POOL,
        V2_PAIR,
        V4_POOL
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

    event UniversalRouterCall(address indexed target, address indexed tokenIn, uint256 amountIn, uint256 value);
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
    error InvalidTarget();
    error TokenNotAllowed(address token);
    error InsufficientOutput();
    error NativeTransferFailed();
    error ExternalCallFailed(bytes reason);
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
        if (params.tokenIn == address(0)) {
            if (msg.value != params.amountIn) revert InvalidAmount();
        } else {
            if (msg.value != 0) revert InvalidAmount();
            IERC20V2(inputToken).safeTransferFrom(msg.sender, address(this), params.amountIn);
        }

        _runRoutes(params, start.output);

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

    function _runRoutes(SwapParams calldata params, uint256 outputBalance) internal {
        uint256 inputLeft = params.amountIn;

        for (uint256 i = 0; i < params.routes.length; i++) {
            Route calldata route = params.routes[i];
            if (route.amountIn == 0 || route.legs.length == 0) revert InvalidRoute();
            if (route.amountIn > inputLeft) revert InvalidAmount();
            inputLeft -= route.amountIn;

            _runLegs(i, route, params.tokenIn, params.tokenOut);

            uint256 outputAfter = _balanceOfAsset(params.tokenOut);
            if (outputAfter < outputBalance) revert InsufficientOutput();
            uint256 routeAmountOut = outputAfter - outputBalance;
            if (routeAmountOut < route.minAmountOut) revert InsufficientOutput();
            outputBalance = outputAfter;
            emit RouteExecuted(i, route.amountIn, routeAmountOut);
        }
    }

    function _runLegs(uint256 routeIndex, Route calldata route, address tokenIn, address tokenOut) internal {
        address held = _normalizeToken(tokenIn);
        uint256 available = route.amountIn;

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

        if (leg.legType == LegType.V3_SINGLE) {
            address v3Router = LibAether.store().v3Router;
            IERC20V2(tokenIn).forceApprove(v3Router, amountIn);
            IV3SwapRouterV2(v3Router).exactInputSingle(
                IV3SwapRouterV2.ExactInputSingleParams({
                    tokenIn: tokenIn,
                    tokenOut: tokenOut,
                    fee: leg.v3Single.fee,
                    recipient: address(this),
                    amountIn: amountIn,
                    amountOutMinimum: leg.minAmountOut,
                    sqrtPriceLimitX96: leg.v3Single.sqrtPriceLimitX96
                })
            );
        } else if (leg.legType == LegType.V3_PATH) {
            if (leg.path.length < 43 || address(bytes20(leg.path[:20])) != tokenIn) revert InvalidRoute();
            address v3Router = LibAether.store().v3Router;
            IERC20V2(tokenIn).forceApprove(v3Router, amountIn);
            IV3SwapRouterV2(v3Router).exactInput(
                IV3SwapRouterV2.ExactInputParams({
                    path: leg.path,
                    recipient: address(this),
                    amountIn: amountIn,
                    amountOutMinimum: leg.minAmountOut
                })
            );
        } else if (leg.legType == LegType.V3_POOL) {
            LibPoolSwap.swapV3(tokenIn, tokenOut, leg.v3Single.fee, amountIn, address(this));
        } else if (leg.legType == LegType.V2_PAIR) {
            LibPoolSwap.swapV2(tokenIn, tokenOut, amountIn, address(this));
        } else if (leg.legType == LegType.V4_POOL) {
            LibPoolSwap.swapV4(leg.tokenIn, leg.tokenOut, amountIn, leg.callData);
        } else if (leg.legType == LegType.UNIVERSAL_ROUTER) {
            _executeUniversalRouter(leg, tokenIn, amountIn);
        } else if (leg.legType == LegType.EXTERNAL_CALL) {
            _executeExternal(leg, tokenIn, amountIn, leg.target);
        } else {
            revert InvalidRoute();
        }

        amountOut = _balanceOfAsset(leg.tokenOut) - beforeOut;
        if (amountOut < leg.minAmountOut) revert InsufficientOutput();
    }

    function _executeUniversalRouter(Leg calldata leg, address tokenIn, uint256 amountIn) internal {
        address universalRouter = LibAether.store().universalRouter;
        if (leg.target != address(0) && leg.target != universalRouter) revert InvalidTarget();
        _executeExternal(leg, tokenIn, amountIn, universalRouter);
        emit UniversalRouterCall(universalRouter, tokenIn, amountIn, leg.value);
    }

    function _executeExternal(Leg calldata leg, address tokenIn, uint256 amountIn, address target) internal {
        LibAether.Storage storage s = LibAether.store();
        if (!s.allowedExternalTarget[target] || target == LibPoolSwap.POOL_MANAGER) revert InvalidTarget();

        uint256 tokenAmount = amountIn;
        if (leg.tokenIn == address(0)) {
            if (leg.value != amountIn) revert InvalidAmount();
            tokenAmount = 0;
        } else if (leg.value > 0) {
            if (tokenIn != s.weth || leg.value > amountIn) revert InvalidAmount();
            IWETH9V2(s.weth).withdraw(leg.value);
            tokenAmount = amountIn - leg.value;
        }

        bool viaPermit2 = target == s.universalRouter;
        if (tokenAmount > 0) {
            if (viaPermit2) {
                if (tokenAmount > type(uint160).max) revert InvalidAmount();
                IERC20V2(tokenIn).ensureAllowance(s.permit2, tokenAmount);
                IPermit2V2(s.permit2).approve(tokenIn, target, uint160(tokenAmount), 0);
            } else {
                IERC20V2(tokenIn).forceApprove(target, tokenAmount);
            }
        }

        (bool ok, bytes memory reason) = target.call{ value: leg.value }(leg.callData);
        if (!ok) revert ExternalCallFailed(reason);

        if (tokenAmount > 0) {
            if (viaPermit2) {
                IPermit2V2(s.permit2).approve(tokenIn, target, 0, 0);
            } else {
                IERC20V2(tokenIn).clearAllowance(target);
            }
        }
    }

    function _takeFee(address asset, uint256 amount) internal returns (uint256 feeAmount) {
        LibAether.Storage storage s = LibAether.store();
        feeAmount = amount * s.feeBps / 10000;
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
