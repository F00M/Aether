pragma solidity ^0.8.24;

import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { ConfigFacet } from "../src/diamond/facets/ConfigFacet.sol";
import { DexManagerFacet } from "../src/diamond/facets/DexManagerFacet.sol";
import { FeeDiscountFacet } from "../src/diamond/facets/FeeDiscountFacet.sol";
import { PoolCallbackFacet } from "../src/diamond/facets/PoolCallbackFacet.sol";
import { IDiamondCut, IERC173 } from "../src/diamond/interfaces/IDiamond.sol";
import { IERC20V2, IWETH9V2 } from "../src/diamond/libraries/LibAsset.sol";
import { LibPoolSwap } from "../src/diamond/libraries/LibPoolSwap.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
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

contract SepoliaForkTest is SwapTest {
    address private constant DIAMOND = 0xD21D6bCF47e8b7a0611C0d1d2f718c94B0aC3334;
    address private constant UNIVERSAL_ROUTER = 0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b;
    address private constant V2_ROUTER = 0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3;
    address private constant POOL_MANAGER = 0xE03A1074c86CFeDd5C142C4F04F1a1536e203543;
    address private constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    IWETH9V2 private constant WETH = IWETH9V2(0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14);
    IERC20V2 private constant USDC = IERC20V2(0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238);
    IERC20V2 private constant SAM = IERC20V2(0x7A16eDeeadA346928C9Bcf616DDFd75777D2Fc6B);
    IERC20V2 private constant LINK = IERC20V2(0x779877A7B0D9E8603169DdbD7836e478b4624789);
    IERC20V2 private constant AETHER = IERC20V2(0xF3B4326b6Ca2E50C5eE7c82F3aEA3A357aAe262A);
    address private constant AETHER_HOLDER = 0xC0ffe8d7A16051eEf120C0A0D610b66e51bedd48;
    uint256 private constant AMOUNT = 0.001 ether;

    AetherSwapFacet private constant aether = AetherSwapFacet(DIAMOND);
    DexManagerFacet private constant dex = DexManagerFacet(DIAMOND);
    AetherLock private vault;

    function setUp() public {
        forkSepolia();
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](3);
        cut[0] = IDiamondCut.FacetCut(
            address(new AetherSwapFacet()), IDiamondCut.FacetCutAction.Replace, swapSelectors()
        );
        cut[1] = IDiamondCut.FacetCut(
            address(new FeeDiscountFacet()), IDiamondCut.FacetCutAction.Replace, discountSelectors()
        );
        cut[2] = IDiamondCut.FacetCut(
            address(new PoolCallbackFacet()), IDiamondCut.FacetCutAction.Replace, callbackSelectors()
        );
        vault = new AetherLock(address(AETHER));
        vm.startPrank(IERC173(DIAMOND).owner());
        IDiamondCut(DIAMOND).diamondCut(cut, address(0), "");
        FeeDiscountFacet(DIAMOND).setFeeDiscount(address(vault), discountTiers());
        vm.stopPrank();

        vm.deal(alice, 10 ether);
        vm.startPrank(alice);
        WETH.deposit{ value: 5 ether }();
        WETH.approve(DIAMOND, type(uint256).max);
        vm.stopPrank();
    }

    function test_upgradeKeepsConfiguration() public view {
        require(keccak256(bytes(aether.VERSION())) == keccak256("3.7.0"), "version");
        require(dex.weth() == address(WETH), "weth");
        require(dex.permit2() == PERMIT2, "permit2");
        require(dex.universalRouter() == UNIVERSAL_ROUTER, "router");
        require(dex.allowedExternalTarget(UNIVERSAL_ROUTER), "router target");
        require(dex.allowedExternalTarget(V2_ROUTER), "v2 target");
        require(dex.allowedExternalTarget(POOL_MANAGER), "v4 target");
    }

    function test_lockedAetherLowersTheFee() public {
        uint256 before = vm.snapshotState();
        uint256 full = _wethToUsdc();
        vm.revertToState(before);

        vm.prank(AETHER_HOLDER);
        AETHER.transfer(alice, 100_000 ether);
        vm.startPrank(alice);
        AETHER.approve(address(vault), 100_000 ether);
        vault.lock(100_000 ether);
        vm.stopPrank();
        uint256 discounted = _wethToUsdc();

        uint256 gross = (full * 10000 + 9969) / 9970;
        uint256 expected = gross - gross * 21 / 10000;
        require(discounted + 2 >= expected && discounted <= expected + 2, "discounted output");

        vm.prank(alice);
        vault.requestUnlock(100_000 ether);
        eq(FeeDiscountFacet(DIAMOND).feeDiscountBpsOf(alice), 0, "gone at once");
        vm.warp(block.timestamp + 7 days);
        vm.prank(alice);
        vault.withdraw();
        eq(AETHER.balanceOf(alice), 100_000 ether, "all back");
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

    function test_strictListCoversEveryV4Pool() public {
        ConfigFacet config = ConfigFacet(DIAMOND);
        address owner = IERC173(DIAMOND).owner();
        vm.startPrank(owner);
        config.setAllowedToken(address(WETH), true);
        config.setAllowedToken(address(USDC), true);
        config.setStrictTokenList(true);
        vm.stopPrank();
        LibPoolSwap.V4Hop[] memory hops = new LibPoolSwap.V4Hop[](3);
        hops[0] = v4Hop(address(LINK), 3000, 60);
        hops[1] = v4Hop(address(0), 100, 1);
        hops[2] = v4Hop(address(USDC), 100, 1);
        AetherSwapFacet.Leg[] memory route = legs(v4Leg(address(WETH), hops));

        vm.expectRevert(abi.encodeWithSelector(AetherSwapFacet.TokenNotAllowed.selector, address(LINK)));
        vm.prank(alice);
        aether.execute(swap(address(WETH), address(USDC), AMOUNT, route, dust(), alice));

        vm.prank(owner);
        config.setAllowedToken(address(LINK), true);
        _swapAndCheck(route, USDC, dust(address(LINK)));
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

    function test_taxedTokenIsBoughtAndSold() public {
        uint256 stray = SAM.balanceOf(DIAMOND);
        AetherSwapFacet.Leg memory leg = poolLeg(address(WETH), address(SAM), 0);
        leg.legType = AetherSwapFacet.LegType.V2_PAIR;
        vm.prank(alice);
        uint256 bought = aether.execute(swap(address(WETH), address(SAM), AMOUNT, legs(leg), dust(), alice));
        eq(SAM.balanceOf(alice), bought, "bought");

        (leg.tokenIn, leg.tokenOut) = (leg.tokenOut, leg.tokenIn);
        uint256 before = WETH.balanceOf(alice);
        vm.startPrank(alice);
        SAM.approve(DIAMOND, bought);
        uint256 returned = aether.execute(swap(address(SAM), address(WETH), bought, legs(leg), dust(), alice));
        vm.stopPrank();
        eq(WETH.balanceOf(alice) - before, returned, "received");
        require(returned > AMOUNT * 70 / 100 && returned < AMOUNT, "price");
        eq(SAM.balanceOf(alice), 0, "sold");
        eq(SAM.balanceOf(DIAMOND), stray, "left");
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

    function _wethToUsdc() private returns (uint256) {
        AetherSwapFacet.SwapParams memory params = swap(
            address(WETH), address(USDC), AMOUNT, legs(poolLeg(address(WETH), address(USDC), 0)), dust(), alice
        );
        vm.prank(alice);
        return aether.execute(params);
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
