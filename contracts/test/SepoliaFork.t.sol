pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { DexManagerFacet } from "../src/diamond/facets/DexManagerFacet.sol";
import { PoolCallbackFacet } from "../src/diamond/facets/PoolCallbackFacet.sol";
import { IDiamondCut, IDiamondLoupe, IERC173 } from "../src/diamond/interfaces/IDiamond.sol";
import { IERC20V2, IWETH9V2 } from "../src/diamond/libraries/LibAsset.sol";
import { LibPoolSwap } from "../src/diamond/libraries/LibPoolSwap.sol";
import { PoolReader } from "../src/probe/PoolReader.sol";
import { SwapTest } from "./utils/SwapTest.sol";

interface IPools {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
    function getPair(address tokenA, address tokenB) external view returns (address);
    function getReserves() external view returns (uint256 reserve0, uint256 reserve1, uint256 updatedAt);
    function slot0() external view returns (uint256 sqrtPriceX96, int256 tick);
    function liquidity() external view returns (uint256);
    function tickBitmap(int16 position) external view returns (uint256);
    function ticks(int24 tick) external view returns (uint256 liquidityGross, int256 liquidityNet);
    function extsload(bytes32 slot) external view returns (uint256);
}

interface IPermit2Allowance {
    function allowance(address owner, address token, address spender)
        external
        view
        returns (uint160 amount, uint48 expiration, uint48 nonce);
}

struct PathKey {
    address intermediateCurrency;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
    bytes hookData;
}

struct ExactInput {
    address currencyIn;
    PathKey[] path;
    uint128 amountIn;
    uint128 amountOutMinimum;
}

contract SepoliaForkTest is SwapTest {
    address private constant DIAMOND = 0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334;
    address private constant UNIVERSAL_ROUTER = 0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b;
    address private constant V2_ROUTER = 0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3;
    address private constant POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
    address private constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    IWETH9V2 private constant WETH = IWETH9V2(0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14);
    IERC20V2 private constant USDC = IERC20V2(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    IERC20V2 private constant LINK = IERC20V2(0x779877A7B0D9E8603169DdbD7836e478b4624789);
    uint256 private constant AMOUNT = 0.001 ether;
    uint256 private constant BLOCKS_BEHIND = 10;

    AetherSwapFacet private constant aether = AetherSwapFacet(DIAMOND);
    DexManagerFacet private constant dex = DexManagerFacet(DIAMOND);

    function setUp() public {
        string memory url = vm.envOr("SEPOLIA_RPC_URL", string("https://ethereum-sepolia-rpc.publicnode.com"));
        vm.createSelectFork(url, _latestBlock(url) - BLOCKS_BEHIND);
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](4);
        cut[0] = IDiamondCut.FacetCut(
            address(new AetherSwapFacet()), IDiamondCut.FacetCutAction.Replace, swapSelectors()
        );
        cut[1] = IDiamondCut.FacetCut(address(new DexManagerFacet()), IDiamondCut.FacetCutAction.Replace, dexSelectors());
        address callbacks = address(new PoolCallbackFacet());
        bytes4[] memory selectors = new bytes4[](1);
        selectors[0] = PoolCallbackFacet.uniswapV3SwapCallback.selector;
        cut[2] = IDiamondCut.FacetCut(callbacks, IDiamondCut.FacetCutAction.Replace, selectors);
        selectors = new bytes4[](1);
        selectors[0] = PoolCallbackFacet.unlockCallback.selector;
        bool live = IDiamondLoupe(DIAMOND).facetAddress(selectors[0]) != address(0);
        cut[3] = IDiamondCut.FacetCut(
            callbacks, live ? IDiamondCut.FacetCutAction.Replace : IDiamondCut.FacetCutAction.Add, selectors
        );
        vm.prank(IERC173(DIAMOND).owner());
        IDiamondCut(DIAMOND).diamondCut(cut, address(0), "");

        vm.deal(alice, 10 ether);
        vm.startPrank(alice);
        WETH.deposit{ value: 5 ether }();
        WETH.approve(DIAMOND, type(uint256).max);
        vm.stopPrank();
    }

    function test_upgradeKeepsConfiguration() public view {
        require(keccak256(bytes(aether.VERSION())) == keccak256("3.4.0"), "version");
        require(dex.weth() == address(WETH), "weth");
        require(dex.permit2() == PERMIT2, "permit2");
        require(dex.universalRouter() == UNIVERSAL_ROUTER, "router");
        require(dex.allowedExternalTarget(UNIVERSAL_ROUTER), "router target");
        require(dex.allowedExternalTarget(V2_ROUTER), "v2 target");
        require(dex.allowedExternalTarget(POOL_MANAGER), "v4 target");
    }

    function test_directPools() public {
        AetherSwapFacet.LegType[2] memory types =
            [AetherSwapFacet.LegType.V3_POOL, AetherSwapFacet.LegType.V2_PAIR];
        for (uint256 i; i < types.length; i++) {
            AetherSwapFacet.Leg memory leg = poolLeg(address(WETH), address(USDC), 0);
            leg.legType = types[i];
            _swapAndCheck(leg);
        }
    }

    function test_v4WethPool() public {
        _swapAndCheck(legs(v4Leg(address(WETH), v4Hop(address(LINK), 3000, 60))), LINK, dust());
    }

    function test_v4EtherPoolFromWeth() public {
        _swapAndCheck(
            legs(unwrapLeg(address(WETH)), v4Leg(address(0), v4Hop(address(USDC), 100, 1))), USDC, dust()
        );
    }

    function test_v4SeveralPoolsInOneUnlock() public {
        LibPoolSwap.V4Hop[] memory hops = new LibPoolSwap.V4Hop[](3);
        hops[0] = v4Hop(address(LINK), 3000, 60);
        hops[1] = v4Hop(address(0), 100, 1);
        hops[2] = v4Hop(address(USDC), 100, 1);
        _swapAndCheck(legs(v4Leg(address(WETH), hops)), USDC, dust(address(LINK)));
    }

    function test_v2PoolBeforeV4Pools() public {
        AetherSwapFacet.Leg memory v2 = poolLeg(address(WETH), address(USDC), 0);
        v2.legType = AetherSwapFacet.LegType.V2_PAIR;
        _swapAndCheck(
            legs(v2, v4Leg(address(USDC), v4Hop(address(0), 100, 1), v4Hop(address(LINK), 3000, 60))),
            LINK,
            dust(address(USDC))
        );
    }

    function test_v4EtherInAndOut() public {
        uint256 nativeStray = DIAMOND.balance;
        uint256 usdcBefore = USDC.balanceOf(alice);
        AetherSwapFacet.Leg memory leg = v4Leg(address(0), v4Hop(address(USDC), 100, 1));
        vm.prank(alice);
        uint256 bought =
            aether.execute{ value: AMOUNT }(swap(address(0), address(USDC), AMOUNT, legs(leg), dust(), alice));
        eq(USDC.balanceOf(alice) - usdcBefore, bought, "usdc received");

        leg = v4Leg(address(USDC), v4Hop(address(0), 100, 1));
        uint256 nativeBefore = alice.balance;
        vm.startPrank(alice);
        USDC.approve(DIAMOND, bought);
        uint256 returned = aether.execute(swap(address(USDC), address(0), bought, legs(leg), dust(), alice));
        vm.stopPrank();
        eq(alice.balance - nativeBefore, returned, "ether received");
        require(returned > AMOUNT * 95 / 100 && returned < AMOUNT, "price");
        eq(DIAMOND.balance, nativeStray, "native stray");
    }

    function test_v4PaysWhatTheUniversalRouterPays() public {
        uint256 state = vm.snapshotState();
        uint256 direct = _swapAndCheck(legs(v4Leg(address(WETH), v4Hop(address(LINK), 3000, 60))), LINK, dust());
        vm.revertToState(state);

        LibPoolSwap.V4Hop[] memory hops = new LibPoolSwap.V4Hop[](1);
        hops[0] = v4Hop(address(LINK), 3000, 60);
        uint256 routed = _swapAndCheck(legs(_routerV4Leg(address(WETH), hops)), LINK, dust());
        eq(direct, routed, "same output");
    }

    function test_poolReaderSaysWhatThePoolsSay() public {
        bytes32 v3 = bytes32(uint256(uint160(
            IPools(LibPoolSwap.V3_FACTORY).getPool(address(WETH), address(LINK), 3000)
        )));
        bytes32 v2 = bytes32(uint256(uint160(IPools(LibPoolSwap.V2_FACTORY).getPair(address(WETH), address(USDC)))));
        bytes32 v4 = keccak256(abi.encode(address(0), address(USDC), uint24(500), int24(10), address(0)));
        bytes32 missing = keccak256("no such pool");
        bytes memory question = abi.encodePacked(
            uint256(uint160(POOL_MANAGER)), _entry(3, 2, 60, v3), _entry(2, 0xff, 0, v2), _entry(4, 2, 10, v4)
        );
        question = abi.encodePacked(question, _entry(4, 1, 1, missing), _entry(3, 0xff, 60, v3));
        bytes memory expected = abi.encodePacked(_v3Words(v3, 60, 2), _v2Words(v2), _v4Words(v4, 10, 2));
        expected = abi.encodePacked(expected, uint256(0), uint256(0), _v3Words(v3, 60, -1));

        (bool ok, bytes memory answer) = address(new PoolReader()).staticcall(question);
        require(ok, "read");
        require(keccak256(answer) == keccak256(expected), "same words");
    }

    function test_poolManagerIsNotAnExternalTarget() public {
        AetherSwapFacet.Leg memory leg = callLeg(
            AetherSwapFacet.LegType.EXTERNAL_CALL,
            POOL_MANAGER,
            address(WETH),
            address(USDC),
            0,
            abi.encodeWithSignature("sync(address)", address(WETH))
        );
        vm.prank(alice);
        vm.expectRevert(AetherSwapFacet.InvalidTarget.selector);
        aether.execute(swap(address(WETH), address(USDC), AMOUNT, legs(leg), dust(), alice));
    }

    function test_universalRouter() public {
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(address(WETH), UNIVERSAL_ROUTER, uint160(AMOUNT));
        inputs[1] = abi.encode(
            DIAMOND, uint256(1) << 255, uint256(0), abi.encodePacked(address(WETH), uint24(3000), address(USDC)), false
        );
        _swapAndCheck(
            callLeg(
                AetherSwapFacet.LegType.UNIVERSAL_ROUTER,
                UNIVERSAL_ROUTER,
                address(WETH),
                address(USDC),
                0,
                abi.encodeWithSignature("execute(bytes,bytes[],uint256)", hex"0200", inputs, block.timestamp)
            )
        );
        (uint160 left, , ) = IPermit2Allowance(PERMIT2).allowance(DIAMOND, address(WETH), UNIVERSAL_ROUTER);
        eq(left, 0, "permit2 allowance");
    }

    function test_v2Router() public {
        address[] memory path = new address[](2);
        path[0] = address(WETH);
        path[1] = address(USDC);
        _swapAndCheck(
            callLeg(
                AetherSwapFacet.LegType.EXTERNAL_CALL,
                V2_ROUTER,
                address(WETH),
                address(USDC),
                0,
                abi.encodeWithSignature(
                    "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",
                    AMOUNT,
                    0,
                    path,
                    DIAMOND,
                    block.timestamp
                )
            )
        );
        eq(WETH.allowance(DIAMOND, V2_ROUTER), 0, "direct allowance");
    }

    function test_targetsInUsePassAndTokensDoNot() public {
        address owner = IERC173(DIAMOND).owner();
        address[3] memory used = [UNIVERSAL_ROUTER, V2_ROUTER, POOL_MANAGER];
        address[3] memory refused = [address(WETH), address(USDC), PERMIT2];
        vm.startPrank(owner);
        for (uint256 i; i < used.length; i++) dex.setExternalTarget(used[i], true);
        for (uint256 i; i < refused.length; i++) {
            vm.expectRevert(DexManagerFacet.InvalidTarget.selector);
            dex.setExternalTarget(refused[i], true);
        }
        vm.stopPrank();
    }

    function _latestBlock(string memory url) private returns (uint256 number) {
        bytes memory answer = vm.rpc(url, "eth_blockNumber", "[]");
        for (uint256 i; i < answer.length; i++) number = number << 8 | uint8(answer[i]);
    }

    function _routerV4Leg(address tokenIn, LibPoolSwap.V4Hop[] memory hops)
        private
        view
        returns (AetherSwapFacet.Leg memory)
    {
        address tokenOut = hops[hops.length - 1].currencyOut;
        PathKey[] memory path = new PathKey[](hops.length);
        for (uint256 i; i < hops.length; i++) {
            path[i] = PathKey(hops[i].currencyOut, hops[i].fee, hops[i].tickSpacing, hops[i].hooks, "");
        }
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(tokenIn, uint256(1) << 255, false);
        params[1] = abi.encode(ExactInput(tokenIn, path, 0, 0));
        params[2] = abi.encode(tokenOut, DIAMOND, 0);
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(tokenIn, UNIVERSAL_ROUTER, uint160(AMOUNT));
        inputs[1] = abi.encode(hex"0b070e", params);
        return callLeg(
            AetherSwapFacet.LegType.UNIVERSAL_ROUTER,
            UNIVERSAL_ROUTER,
            tokenIn,
            tokenOut,
            0,
            abi.encodeWithSignature("execute(bytes,bytes[],uint256)", hex"0210", inputs, block.timestamp)
        );
    }

    function _entry(uint8 kind, uint8 reach, uint16 spacing, bytes32 id) private pure returns (bytes memory) {
        return abi.encodePacked(kind, reach, spacing, id);
    }

    function _v2Words(bytes32 id) private view returns (bytes memory) {
        (uint256 reserve0, uint256 reserve1, ) = IPools(address(uint160(uint256(id)))).getReserves();
        require(reserve0 > 0 && reserve1 > 0, "v2 pool in use");
        return abi.encode(reserve0, reserve1);
    }

    function _v3Words(bytes32 id, int256 spacing, int256 reach) private view returns (bytes memory) {
        IPools pool = IPools(address(uint160(uint256(id))));
        (uint256 price, int256 tick) = pool.slot0();
        uint256 active = pool.liquidity();
        require(active > 0, "v3 pool in use");
        return abi.encodePacked(price, tick, active, _ticks(pool, bytes32(0), tick, spacing, reach));
    }

    function _v4Words(bytes32 id, int256 spacing, int256 reach) private view returns (bytes memory) {
        IPools manager = IPools(POOL_MANAGER);
        uint256 base = uint256(keccak256(abi.encode(id, uint256(6))));
        uint256 slot0 = manager.extsload(bytes32(base));
        uint256 active = manager.extsload(bytes32(base + 3));
        require(active > 0, "v4 pool in use");
        return abi.encodePacked(slot0, active, _ticks(manager, id, int24(uint24(slot0 >> 160)), spacing, reach));
    }

    function _ticks(IPools source, bytes32 id, int256 tick, int256 spacing, int256 reach)
        private
        view
        returns (bytes memory)
    {
        uint256 base = uint256(keccak256(abi.encode(id, uint256(6))));
        int256 centre = tick / spacing;
        if (tick < 0 && tick % spacing != 0) centre--;
        bytes memory words;
        bytes memory nets;
        for (int256 w = (centre >> 8) - reach; w <= (centre >> 8) + reach; w++) {
            uint256 bits = id == 0
                ? source.tickBitmap(int16(w))
                : source.extsload(keccak256(abi.encode(w, base + 5)));
            words = abi.encodePacked(words, bits);
            for (uint256 b; b < 256; b++) {
                if ((bits >> b) & 1 == 0) continue;
                int256 at = (w * 256 + int256(b)) * spacing;
                if (id == 0) {
                    (, int256 net) = source.ticks(int24(at));
                    nets = abi.encodePacked(nets, net);
                } else {
                    nets = abi.encodePacked(nets, source.extsload(keccak256(abi.encode(at, base + 4))));
                }
            }
        }
        require(reach < 0 || nets.length > 0, "ticks in reach");
        return abi.encodePacked(words, nets);
    }

    function _swapAndCheck(AetherSwapFacet.Leg memory leg) private {
        _swapAndCheck(legs(leg), USDC, dust(address(WETH)));
    }

    function _swapAndCheck(AetherSwapFacet.Leg[] memory routeLegs, IERC20V2 tokenOut, address[] memory dustTokens)
        private
        returns (uint256 amountOut)
    {
        vm.deal(DIAMOND, DIAMOND.balance + 1 ether);
        vm.prank(alice);
        WETH.transfer(DIAMOND, 1 ether);
        uint256 wethStray = WETH.balanceOf(DIAMOND);
        uint256 outStray = tokenOut.balanceOf(DIAMOND);
        uint256 nativeStray = DIAMOND.balance;
        uint256 wethBefore = WETH.balanceOf(alice);
        uint256 outBefore = tokenOut.balanceOf(alice);

        vm.recordLogs();
        vm.prank(alice);
        amountOut = aether.execute(swap(address(WETH), address(tokenOut), AMOUNT, routeLegs, dustTokens, alice));
        (uint256 amountIn, uint256 eventOut, uint256 feeAmount) = lastSwap();

        require(amountOut > 0, "nothing received");
        eq(wethBefore - WETH.balanceOf(alice), AMOUNT, "spent");
        eq(tokenOut.balanceOf(alice) - outBefore, amountOut, "received");
        eq(amountIn, AMOUNT, "event amountIn");
        eq(eventOut, amountOut, "event amountOut");
        eq(feeAmount, (amountOut + feeAmount) * 30 / 10000, "fee");
        eq(WETH.balanceOf(DIAMOND), wethStray, "weth stray");
        eq(tokenOut.balanceOf(DIAMOND), outStray, "output stray");
        eq(DIAMOND.balance, nativeStray, "native stray");
    }
}
