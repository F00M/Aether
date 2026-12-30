pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../../src/diamond/facets/AetherSwapFacet.sol";
import { DexManagerFacet } from "../../src/diamond/facets/DexManagerFacet.sol";
import { FeeDiscountFacet } from "../../src/diamond/facets/FeeDiscountFacet.sol";
import { PoolCallbackFacet } from "../../src/diamond/facets/PoolCallbackFacet.sol";
import { LibAetherUsd } from "../../src/diamond/libraries/LibAetherUsd.sol";
import { LibFeeDiscount } from "../../src/diamond/libraries/LibFeeDiscount.sol";
import { LibPoolSwap } from "../../src/diamond/libraries/LibPoolSwap.sol";
import { AetherUSD } from "../../src/usd/AetherUSD.sol";

interface Vm {
    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function addr(uint256 privateKey) external pure returns (address);
    function chainId(uint256 id) external;
    function createSelectFork(string calldata url, uint256 blockNumber) external returns (uint256);
    function deal(address account, uint256 amount) external;
    function envOr(string calldata name, string calldata fallback_) external view returns (string memory);
    function etch(address target, bytes calldata code) external;
    function expectEmit(address emitter) external;
    function expectRevert() external;
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata data) external;
    function getRecordedLogs() external returns (Log[] memory);
    function load(address target, bytes32 slot) external view returns (bytes32);
    function mockCall(address target, bytes calldata data, bytes calldata returned) external;
    function prank(address sender) external;
    function recordLogs() external;
    function revertToState(uint256 id) external returns (bool);
    function rpc(string calldata url, string calldata method, string calldata params) external returns (bytes memory);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function snapshotState() external returns (uint256);
    function startPrank(address sender) external;
    function store(address target, bytes32 slot, bytes32 value) external;
    function stopPrank() external;
    function warp(uint256 timestamp) external;
}

abstract contract SwapTest {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    bytes32 private constant SWAP_EXECUTED =
        keccak256("SwapExecuted(address,address,address,address,uint256,uint256,uint256)");

    uint256 private constant BLOCKS_BEHIND = 10;

    address private constant CREATE2_FACTORY = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes private constant CREATE2_FACTORY_CODE =
        hex"7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";

    address internal alice = address(0xA11CE);
    address internal mallory = address(0xBAD);

    function eq(uint256 actual, uint256 expected, string memory what) internal pure {
        require(actual == expected, what);
    }

    function forkSepolia() internal {
        string memory url = vm.envOr("SEPOLIA_RPC_URL", string("https://ethereum-sepolia-rpc.publicnode.com"));
        bytes memory answer = vm.rpc(url, "eth_blockNumber", "[]");
        uint256 latest;
        for (uint256 i; i < answer.length; i++) latest = latest << 8 | uint8(answer[i]);
        vm.createSelectFork(url, latest - BLOCKS_BEHIND);
    }

    function deployAetherUsd() internal {
        if (CREATE2_FACTORY.code.length == 0) vm.etch(CREATE2_FACTORY, CREATE2_FACTORY_CODE);
        if (LibAetherUsd.AUSD.code.length > 0) return;
        bytes memory code = abi.encodePacked(type(AetherUSD).creationCode, abi.encode(LibAetherUsd.USDC));
        (bool ok, ) = CREATE2_FACTORY.call(abi.encodePacked(bytes32(0), code));
        require(ok && LibAetherUsd.AUSD.code.length > 0, "aUSD is not at the address the swap facet uses");
    }

    function swapSelectors() internal pure returns (bytes4[] memory selectors) {
        selectors = new bytes4[](2);
        selectors[0] = AetherSwapFacet.execute.selector;
        selectors[1] = bytes4(keccak256("VERSION()"));
    }

    function dexSelectors() internal pure returns (bytes4[] memory selectors) {
        selectors = new bytes4[](7);
        selectors[0] = DexManagerFacet.setExternalTarget.selector;
        selectors[1] = DexManagerFacet.setRouter.selector;
        selectors[2] = DexManagerFacet.allowedExternalTarget.selector;
        selectors[3] = DexManagerFacet.weth.selector;
        selectors[4] = DexManagerFacet.v3Router.selector;
        selectors[5] = DexManagerFacet.permit2.selector;
        selectors[6] = DexManagerFacet.universalRouter.selector;
    }

    function callbackSelectors() internal pure returns (bytes4[] memory selectors) {
        selectors = new bytes4[](2);
        selectors[0] = PoolCallbackFacet.uniswapV3SwapCallback.selector;
        selectors[1] = PoolCallbackFacet.unlockCallback.selector;
    }

    function discountSelectors() internal pure returns (bytes4[] memory selectors) {
        selectors = new bytes4[](3);
        selectors[0] = FeeDiscountFacet.setFeeDiscount.selector;
        selectors[1] = FeeDiscountFacet.feeDiscount.selector;
        selectors[2] = FeeDiscountFacet.feeDiscountBpsOf.selector;
    }

    function discountTiers() internal pure returns (LibFeeDiscount.Tier[] memory tiers) {
        tiers = new LibFeeDiscount.Tier[](3);
        tiers[0] = LibFeeDiscount.Tier(10_000 ether, 1000);
        tiers[1] = LibFeeDiscount.Tier(100_000 ether, 3000);
        tiers[2] = LibFeeDiscount.Tier(1_000_000 ether, 5000);
    }

    function v4Hop(address currencyOut, uint24 fee, int24 tickSpacing)
        internal
        pure
        returns (LibPoolSwap.V4Hop memory)
    {
        return LibPoolSwap.V4Hop(currencyOut, fee, tickSpacing, address(0));
    }

    function v4Leg(address tokenIn, LibPoolSwap.V4Hop memory a) internal pure returns (AetherSwapFacet.Leg memory) {
        LibPoolSwap.V4Hop[] memory hops = new LibPoolSwap.V4Hop[](1);
        hops[0] = a;
        return v4Leg(tokenIn, hops);
    }

    function v4Leg(address tokenIn, LibPoolSwap.V4Hop memory a, LibPoolSwap.V4Hop memory b)
        internal
        pure
        returns (AetherSwapFacet.Leg memory)
    {
        LibPoolSwap.V4Hop[] memory hops = new LibPoolSwap.V4Hop[](2);
        hops[0] = a;
        hops[1] = b;
        return v4Leg(tokenIn, hops);
    }

    function v4Leg(address tokenIn, LibPoolSwap.V4Hop[] memory hops)
        internal
        pure
        returns (AetherSwapFacet.Leg memory leg)
    {
        leg.legType = AetherSwapFacet.LegType.V4_POOL;
        leg.tokenIn = tokenIn;
        leg.tokenOut = hops[hops.length - 1].currencyOut;
        leg.callData = abi.encode(hops);
    }

    function wrapLeg(address weth) internal pure returns (AetherSwapFacet.Leg memory leg) {
        leg.legType = AetherSwapFacet.LegType.WRAP_ETH;
        leg.tokenOut = weth;
    }

    function unwrapLeg(address weth) internal pure returns (AetherSwapFacet.Leg memory leg) {
        leg.legType = AetherSwapFacet.LegType.UNWRAP_WETH;
        leg.tokenIn = weth;
    }

    function ausdLeg(address tokenIn, address tokenOut) internal pure returns (AetherSwapFacet.Leg memory leg) {
        leg.legType = AetherSwapFacet.LegType.AETHER_USD;
        leg.tokenIn = tokenIn;
        leg.tokenOut = tokenOut;
    }

    function poolLeg(address tokenIn, address tokenOut, uint256 amountIn)
        internal
        pure
        returns (AetherSwapFacet.Leg memory leg)
    {
        leg.legType = AetherSwapFacet.LegType.V3_POOL;
        leg.tokenIn = tokenIn;
        leg.tokenOut = tokenOut;
        leg.amountIn = amountIn;
        leg.v3Single.tokenIn = tokenIn;
        leg.v3Single.tokenOut = tokenOut;
        leg.v3Single.fee = 3000;
    }

    function legs(AetherSwapFacet.Leg memory a) internal pure returns (AetherSwapFacet.Leg[] memory list) {
        list = new AetherSwapFacet.Leg[](1);
        list[0] = a;
    }

    function legs(AetherSwapFacet.Leg memory a, AetherSwapFacet.Leg memory b)
        internal
        pure
        returns (AetherSwapFacet.Leg[] memory list)
    {
        list = new AetherSwapFacet.Leg[](2);
        list[0] = a;
        list[1] = b;
    }

    function legs(AetherSwapFacet.Leg memory a, AetherSwapFacet.Leg memory b, AetherSwapFacet.Leg memory c)
        internal
        pure
        returns (AetherSwapFacet.Leg[] memory list)
    {
        list = new AetherSwapFacet.Leg[](3);
        list[0] = a;
        list[1] = b;
        list[2] = c;
    }

    function dust() internal pure returns (address[] memory list) {
        list = new address[](0);
    }

    function dust(address a) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = a;
    }

    function swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        AetherSwapFacet.Leg[] memory routeLegs,
        address[] memory dustTokens,
        address recipient
    ) internal view returns (AetherSwapFacet.SwapParams memory params) {
        params.tokenIn = tokenIn;
        params.tokenOut = tokenOut;
        params.amountIn = amountIn;
        params.recipient = recipient;
        params.deadline = block.timestamp + 60;
        params.routes = new AetherSwapFacet.Route[](1);
        params.routes[0].amountIn = amountIn;
        params.routes[0].legs = routeLegs;
        params.dustTokens = dustTokens;
    }

    function lastSwap() internal returns (uint256 amountIn, uint256 amountOut, uint256 feeAmount) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; i--) {
            if (logs[i - 1].topics[0] != SWAP_EXECUTED) continue;
            (, amountIn, amountOut, feeAmount) = abi.decode(logs[i - 1].data, (address, uint256, uint256, uint256));
            return (amountIn, amountOut, feeAmount);
        }
        revert("no SwapExecuted");
    }
}
