pragma solidity ^0.8.24;

import { Aether } from "../src/diamond/Aether.sol";
import { AetherSwapFacet } from "../src/diamond/facets/AetherSwapFacet.sol";
import { ConfigFacet } from "../src/diamond/facets/ConfigFacet.sol";
import { DexManagerFacet } from "../src/diamond/facets/DexManagerFacet.sol";
import { DiamondCutFacet } from "../src/diamond/facets/DiamondCutFacet.sol";
import { EmergencyPauseFacet } from "../src/diamond/facets/EmergencyPauseFacet.sol";
import { FeeDiscountFacet } from "../src/diamond/facets/FeeDiscountFacet.sol";
import { PoolCallbackFacet } from "../src/diamond/facets/PoolCallbackFacet.sol";
import { AetherInit } from "../src/diamond/init/AetherInit.sol";
import { IDiamondCut } from "../src/diamond/interfaces/IDiamond.sol";
import { LibDiamond } from "../src/diamond/libraries/LibDiamond.sol";
import { LibFeeDiscount } from "../src/diamond/libraries/LibFeeDiscount.sol";
import { LibPoolSwap } from "../src/diamond/libraries/LibPoolSwap.sol";
import { AetherLock } from "../src/lock/AetherLock.sol";
import { TransferTaxProbe } from "../src/probe/TransferTaxProbe.sol";
import {
    GasBurner,
    MockContract,
    MockPoolManager,
    MockToken,
    MockV2Pair,
    MockV3Pool,
    MockWeth,
    ReentrantToken
} from "./utils/Mocks.sol";
import { SwapTest } from "./utils/SwapTest.sol";

contract AetherSwapTest is SwapTest {
    uint256 private constant ONE = 1 ether;
    uint256 private constant FEE_BPS = 30;

    address private diamond;
    address private feeRecipient = address(0xFEE);
    MockWeth private weth;
    MockToken private usd;
    MockToken private mid;
    MockToken private taxed;
    MockContract private permit2;
    MockContract private router;
    MockContract private other;
    MockPoolManager private manager;

    function setUp() public {
        weth = new MockWeth();
        usd = new MockToken(0);
        mid = new MockToken(0);
        taxed = new MockToken(500);
        permit2 = new MockContract();
        router = new MockContract();
        other = new MockContract();

        diamond = address(new Aether(address(this), address(new DiamondCutFacet())));
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](6);
        cut[0] = _add(address(new AetherSwapFacet()), swapSelectors());
        cut[1] = _add(address(new DexManagerFacet()), dexSelectors());
        cut[2] = _add(address(new PoolCallbackFacet()), callbackSelectors());
        cut[3] = _add(address(new ConfigFacet()), _one(ConfigFacet.setFee.selector));
        cut[4] = _add(address(new EmergencyPauseFacet()), _one(EmergencyPauseFacet.setPaused.selector));
        cut[5] = _add(address(new FeeDiscountFacet()), discountSelectors());
        manager = MockPoolManager(payable(LibPoolSwap.POOL_MANAGER));
        vm.etch(address(manager), address(new MockPoolManager()).code);
        address[] memory targets = new address[](2);
        targets[0] = address(other);
        targets[1] = address(manager);
        IDiamondCut(diamond).diamondCut(
            cut,
            address(new AetherInit()),
            abi.encodeCall(
                AetherInit.init, (address(weth), address(0xDEAD), address(permit2), address(router), targets)
            )
        );
        ConfigFacet(diamond).setFee(feeRecipient, uint16(FEE_BPS));

        _pool(address(weth), address(usd));
        _pool(address(weth), address(mid));
        _pool(address(mid), address(usd));
        _pool(address(weth), address(taxed));
        _pair(address(weth), address(usd));
        _pair(address(taxed), address(usd));
        _pair(address(taxed), address(weth));
        _fund(address(manager));
        _fund(alice);
        _fund(mallory);
    }

    function test_paysNetOfFee() public {
        AetherSwapFacet.SwapParams memory params = _wethToUsd(ONE);
        params.minAmountOut = _net(ONE);
        uint256 before = usd.balanceOf(alice);

        vm.recordLogs();
        vm.prank(alice);
        eq(_execute(params), _net(ONE), "returned");
        (uint256 amountIn, uint256 amountOut, uint256 feeAmount) = lastSwap();

        eq(usd.balanceOf(alice) - before, _net(ONE), "received");
        eq(usd.balanceOf(feeRecipient), _fee(ONE), "fee");
        eq(amountIn, ONE, "event amountIn");
        eq(amountOut, _net(ONE), "event amountOut");
        eq(feeAmount, _fee(ONE), "event fee");
        _assertEmpty();
    }

    function test_minimumAppliesAfterFee() public {
        AetherSwapFacet.SwapParams memory params = _wethToUsd(ONE);
        params.minAmountOut = _net(ONE) + 1;
        _expectRevert(params, 0, AetherSwapFacet.InsufficientOutput.selector);
    }

    function test_minimumAppliesAfterTokenTax() public {
        uint256 arrives = _net(ONE - ONE * 500 / 10000);
        uint256 received = arrives - arrives * 500 / 10000;
        AetherSwapFacet.SwapParams memory params =
            _swap(address(weth), address(taxed), ONE, legs(poolLeg(address(weth), address(taxed), 0)), dust());
        params.minAmountOut = received + 1;
        _expectRevert(params, 0, AetherSwapFacet.InsufficientOutput.selector);

        params.minAmountOut = received;
        uint256 before = taxed.balanceOf(alice);
        vm.recordLogs();
        vm.prank(alice);
        eq(_execute(params), received, "returned");
        (, uint256 amountOut, ) = lastSwap();
        eq(taxed.balanceOf(alice) - before, received, "received");
        eq(amountOut, received, "event amountOut");
    }

    function test_nativeInputAndOutput() public {
        AetherSwapFacet.Leg memory wrap;
        wrap.legType = AetherSwapFacet.LegType.WRAP_ETH;
        wrap.tokenOut = address(weth);
        vm.prank(alice);
        _executeNative(
            _swap(address(0), address(usd), ONE, legs(wrap, poolLeg(address(weth), address(usd), ONE)), dust()), ONE
        );
        _assertEmpty();

        AetherSwapFacet.SwapParams memory back =
            _swap(address(usd), address(weth), ONE, legs(poolLeg(address(usd), address(weth), 0)), dust());
        back.unwrapWeth = true;
        uint256 before = alice.balance;
        vm.prank(alice);
        _execute(back);
        eq(alice.balance - before, _net(ONE), "native received");
        eq(weth.balanceOf(feeRecipient), _fee(ONE), "fee in weth");
        _assertEmpty();
    }

    function test_laterLegSpendsWhatThePreviousOneMade() public {
        AetherSwapFacet.SwapParams memory params = _swap(
            address(weth),
            address(usd),
            ONE,
            legs(poolLeg(address(weth), address(mid), 0), poolLeg(address(mid), address(usd), 0)),
            dust(address(mid))
        );
        mid.mint(diamond, 5 * ONE);
        vm.prank(alice);
        eq(_execute(params), _net(ONE), "returned");
        eq(mid.balanceOf(diamond), 5 * ONE, "stray spent");
    }

    function test_straySentTokensStay() public {
        weth.mint(diamond, ONE);
        usd.mint(diamond, 2 * ONE);
        mid.mint(diamond, 3 * ONE);
        vm.deal(diamond, 4 * ONE);

        AetherSwapFacet.SwapParams memory params = _wethToUsd(ONE);
        params.dustTokens = new address[](5);
        params.dustTokens[0] = address(0);
        params.dustTokens[1] = address(weth);
        params.dustTokens[2] = address(usd);
        params.dustTokens[3] = address(mid);
        params.dustTokens[4] = address(mid);
        uint256 wethBefore = weth.balanceOf(mallory);
        uint256 usdBefore = usd.balanceOf(mallory);
        uint256 midBefore = mid.balanceOf(mallory);
        uint256 nativeBefore = mallory.balance;
        params.recipient = mallory;
        vm.prank(mallory);
        _execute(params);

        eq(wethBefore - weth.balanceOf(mallory), ONE, "weth");
        eq(usd.balanceOf(mallory) - usdBefore, _net(ONE), "usd");
        eq(mid.balanceOf(mallory), midBefore, "mid");
        eq(mallory.balance, nativeBefore, "native");
    }

    function test_strayTokensCannotFundALeg() public {
        mid.mint(diamond, 5 * ONE);
        weth.mint(diamond, 5 * ONE);
        vm.deal(diamond, 5 * ONE);

        _expectRevert(
            _swap(address(weth), address(usd), 1, legs(poolLeg(address(mid), address(usd), 5 * ONE)), dust()),
            0,
            AetherSwapFacet.InvalidRoute.selector
        );
        _expectRevert(
            _swap(address(weth), address(usd), 1, legs(poolLeg(address(weth), address(usd), 5 * ONE)), dust()),
            0,
            AetherSwapFacet.InvalidAmount.selector
        );
        _expectRevert(
            _swap(
                address(weth),
                address(usd),
                ONE,
                legs(poolLeg(address(weth), address(mid), 0), poolLeg(address(mid), address(usd), 5 * ONE)),
                dust()
            ),
            0,
            AetherSwapFacet.InvalidAmount.selector
        );

        AetherSwapFacet.Leg memory wrap;
        wrap.legType = AetherSwapFacet.LegType.WRAP_ETH;
        wrap.tokenOut = address(mid);
        _expectRevert(
            _swap(address(0), address(usd), ONE, legs(wrap, poolLeg(address(mid), address(usd), 0)), dust()),
            ONE,
            AetherSwapFacet.InvalidRoute.selector
        );
    }

    function test_strayEtherCannotStandInForWeth() public {
        weth.mint(diamond, 5 * ONE);
        vm.deal(diamond, 5 * ONE);

        AetherSwapFacet.Leg memory wrap;
        wrap.legType = AetherSwapFacet.LegType.WRAP_ETH;
        wrap.tokenIn = address(weth);
        wrap.tokenOut = address(weth);
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(wrap, poolLeg(address(weth), address(usd), 0)), dust()),
            0,
            AetherSwapFacet.InvalidAmount.selector
        );
        _expectRevert(
            _swap(address(0), address(usd), ONE, legs(poolLeg(address(weth), address(usd), 0)), dust()),
            ONE,
            AetherSwapFacet.InvalidAmount.selector
        );
    }

    function test_partialFillIsRefundedAndNotCounted() public {
        MockV3Pool(LibPoolSwap.poolV3(address(weth), address(usd), 3000)).setMaxIn(ONE / 4);
        uint256 before = weth.balanceOf(alice);

        vm.recordLogs();
        vm.prank(alice);
        _execute(_wethToUsd(ONE));
        (uint256 amountIn, , ) = lastSwap();

        eq(before - weth.balanceOf(alice), ONE / 4, "spent");
        eq(amountIn, ONE / 4, "event amountIn");
        eq(weth.balanceOf(feeRecipient), 0, "fee on refund");
        _assertEmpty();
    }

    function test_inputLeftOutOfRoutesIsNotCounted() public {
        AetherSwapFacet.SwapParams memory params = _wethToUsd(10 * ONE);
        params.routes[0].amountIn = 1;
        vm.recordLogs();
        vm.prank(alice);
        (bool ok, ) = diamond.call(abi.encodeCall(AetherSwapFacet.execute, (params)));
        require(ok, "reverted");
        (uint256 amountIn, , ) = lastSwap();
        eq(amountIn, 1, "event amountIn");
    }

    function test_leftoverOutputTokensInDustPayTheFee() public {
        AetherSwapFacet.SwapParams memory params = _swap(
            address(weth),
            address(mid),
            ONE,
            legs(poolLeg(address(weth), address(usd), 0), poolLeg(address(usd), address(mid), 1000)),
            dust(address(usd))
        );
        uint256 before = usd.balanceOf(alice);
        vm.prank(alice);
        _execute(params);
        eq(usd.balanceOf(alice) - before, _net(ONE - 1000), "dust received");
        eq(usd.balanceOf(feeRecipient), _fee(ONE - 1000), "fee on dust");
        _assertEmpty();
    }

    function test_lockedTokensLowerTheFee() public {
        (AetherLock vault, MockToken aether) = _discounts();
        uint256[4] memory locked = [uint256(9_999 ether), 10_000 ether, 100_000 ether, 1_000_000 ether];
        uint256[4] memory feePerMillion = [uint256(3000), 2700, 2100, 1500];
        uint256 held;
        for (uint256 i; i < locked.length; i++) {
            aether.mint(alice, locked[i] - held);
            vm.startPrank(alice);
            aether.approve(address(vault), type(uint256).max);
            vault.lock(locked[i] - held);
            vm.stopPrank();
            held = locked[i];

            uint256 fee = ONE * feePerMillion[i] / 1_000_000;
            AetherSwapFacet.SwapParams memory params = _wethToUsd(ONE);
            params.minAmountOut = ONE - fee;
            uint256 before = usd.balanceOf(feeRecipient);
            vm.recordLogs();
            vm.prank(alice);
            eq(_execute(params), ONE - fee, "received");
            (, , uint256 feeAmount) = lastSwap();
            eq(feeAmount, fee, "event fee");
            eq(usd.balanceOf(feeRecipient) - before, fee, "fee");
        }

        vm.prank(mallory);
        eq(_execute(_wethToUsd(ONE)), _net(ONE), "others pay the full fee");

        vm.prank(alice);
        vault.requestUnlock(1);
        vm.prank(alice);
        eq(_execute(_wethToUsd(ONE)), ONE - ONE * 2100 / 1_000_000, "unlocking stops counting");
    }

    function test_discountFollowsTheCallerNotTheRecipient() public {
        (AetherLock vault, MockToken aether) = _discounts();
        aether.mint(alice, 1_000_000 ether);
        vm.startPrank(alice);
        aether.approve(address(vault), type(uint256).max);
        vault.lock(1_000_000 ether);
        vm.stopPrank();

        AetherSwapFacet.SwapParams memory params = _wethToUsd(ONE);
        params.recipient = alice;
        vm.prank(mallory);
        eq(_execute(params), _net(ONE), "full fee");
    }

    function test_brokenLockNeverStopsASwap() public {
        address[2] memory broken = [address(other), address(new GasBurner())];
        for (uint256 i; i < broken.length; i++) {
            FeeDiscountFacet(diamond).setFeeDiscount(broken[i], discountTiers());
            eq(FeeDiscountFacet(diamond).feeDiscountBpsOf(alice), 0, "no discount");
            vm.prank(alice);
            eq(_execute(_wethToUsd(ONE)), _net(ONE), "full fee");
        }
    }

    function test_discountSettingsAreChecked() public {
        (AetherLock vault, ) = _discounts();
        FeeDiscountFacet facet = FeeDiscountFacet(diamond);
        LibFeeDiscount.Tier[] memory tiers = discountTiers();

        vm.prank(mallory);
        vm.expectRevert(LibDiamond.NotOwner.selector);
        facet.setFeeDiscount(address(vault), tiers);
        vm.expectRevert(FeeDiscountFacet.InvalidLock.selector);
        facet.setFeeDiscount(address(0xBEEF), tiers);

        tiers[2].discountBps = 5001;
        _expectBadTiers(address(vault), tiers);
        tiers[2].discountBps = 3000;
        _expectBadTiers(address(vault), tiers);
        tiers = discountTiers();
        tiers[1].minLocked = tiers[0].minLocked;
        _expectBadTiers(address(vault), tiers);
        tiers = discountTiers();
        tiers[0].minLocked = 0;
        _expectBadTiers(address(vault), tiers);
        _expectBadTiers(address(vault), new LibFeeDiscount.Tier[](9));

        (address lock, LibFeeDiscount.Tier[] memory kept) = facet.feeDiscount();
        require(lock == address(vault), "lock");
        eq(kept.length, 3, "tiers");
        eq(kept[2].minLocked, 1_000_000 ether, "last tier");
        eq(kept[2].discountBps, 5000, "last discount");

        facet.setFeeDiscount(address(0), new LibFeeDiscount.Tier[](0));
        (lock, kept) = facet.feeDiscount();
        require(lock == address(0) && kept.length == 0, "switched off");
    }

    function test_retiredLegsAreRefused() public {
        AetherSwapFacet.LegType[4] memory types = [
            AetherSwapFacet.LegType.RETIRED_0,
            AetherSwapFacet.LegType.RETIRED_1,
            AetherSwapFacet.LegType.RETIRED_2,
            AetherSwapFacet.LegType.RETIRED_3
        ];
        address[4] memory targets = [address(usd), address(other), address(router), address(manager)];
        for (uint256 i; i < types.length; i++) {
            require(uint8(types[i]) == i, "numbering");
            for (uint256 j; j < targets.length; j++) {
                AetherSwapFacet.Leg memory leg = poolLeg(address(weth), address(usd), 0);
                leg.legType = types[i];
                leg.target = targets[j];
                leg.path = abi.encodePacked(address(weth), uint24(3000), address(usd));
                leg.callData = abi.encodeCall(MockToken.transferFrom, (alice, mallory, ONE));
                _expectRevert(
                    _swap(address(weth), address(usd), ONE, legs(leg), dust()),
                    0,
                    AetherSwapFacet.InvalidRoute.selector
                );
            }
        }
        require(uint8(AetherSwapFacet.LegType.WRAP_ETH) == 4, "wrap");
        require(uint8(AetherSwapFacet.LegType.UNWRAP_WETH) == 5, "unwrap");
        require(uint8(AetherSwapFacet.LegType.V3_POOL) == 6, "v3");
        require(uint8(AetherSwapFacet.LegType.V2_PAIR) == 7, "v2");
        require(uint8(AetherSwapFacet.LegType.V4_POOL) == 8, "v4");
        require(uint8(AetherSwapFacet.LegType.AETHER_USD) == 9, "aUSD");
    }

    function test_v2PairPaysItsFormula() public {
        uint256 state = vm.snapshotState();
        uint256 expected = _net(_v2Out(ONE, 1000 * ONE, 1000 * ONE));
        vm.prank(alice);
        eq(_execute(_swap(address(weth), address(usd), ONE, legs(_v2Leg(address(weth), address(usd))), dust())), expected, "amountOut");
        _assertEmpty();
        vm.revertToState(state);

        weth.mint(LibPoolSwap.pairV2(address(weth), address(usd)), ONE);
        expected = _net(_v2Out(2 * ONE, 1000 * ONE, 1000 * ONE));
        vm.prank(alice);
        eq(_execute(_swap(address(weth), address(usd), ONE, legs(_v2Leg(address(weth), address(usd))), dust())), expected, "with a gift in the pair");
        _assertEmpty();
    }

    function test_taxedTokenSellsThroughV2() public {
        uint256 reaches = ONE * 95 / 100 * 95 / 100;
        uint256 expected = _net(_v2Out(reaches, 1000 * ONE, 1000 * ONE));
        AetherSwapFacet.SwapParams memory params =
            _swap(address(taxed), address(usd), ONE, legs(_v2Leg(address(taxed), address(usd))), dust());
        params.minAmountOut = expected + 1;
        _expectRevert(params, 0, AetherSwapFacet.InsufficientOutput.selector);

        params.minAmountOut = expected;
        uint256 beforeIn = taxed.balanceOf(alice);
        uint256 beforeOut = usd.balanceOf(alice);
        vm.recordLogs();
        vm.prank(alice);
        eq(_execute(params), expected, "returned");
        (uint256 amountIn, uint256 amountOut, ) = lastSwap();
        eq(beforeIn - taxed.balanceOf(alice), ONE, "spent");
        eq(usd.balanceOf(alice) - beforeOut, expected, "received");
        eq(amountIn, ONE, "event amountIn");
        eq(amountOut, expected, "event amountOut");
        eq(taxed.balanceOf(diamond), 0, "taxed left");
        _assertEmpty();
    }

    function test_taxedTokenSellsThroughSeveralRoutes() public {
        taxed.mint(diamond, 5 * ONE);
        AetherSwapFacet.SwapParams memory params =
            _swap(address(taxed), address(usd), ONE, legs(_v2Leg(address(taxed), address(usd))), dust(address(weth)));
        AetherSwapFacet.Route[] memory routes = new AetherSwapFacet.Route[](3);
        routes[0].amountIn = ONE / 2;
        routes[0].legs = params.routes[0].legs;
        routes[1].amountIn = ONE / 4;
        routes[1].legs = legs(v4Leg(address(taxed), _hop(address(usd))));
        routes[2].amountIn = ONE / 4;
        routes[2].legs = legs(_v2Leg(address(taxed), address(weth)), poolLeg(address(weth), address(usd), 0));
        params.routes = routes;

        uint256 half = ONE / 2 * 95 / 100 * 95 / 100;
        uint256 quarter = ONE / 4 * 95 / 100 * 95 / 100;
        uint256 expected = _v2Out(half, 1000 * ONE, 1000 * ONE) + quarter + _v2Out(quarter, 1000 * ONE, 1000 * ONE);
        uint256 before = taxed.balanceOf(alice);
        vm.prank(alice);
        eq(_execute(params), _net(expected), "returned");
        eq(before - taxed.balanceOf(alice), ONE, "spent");
        eq(taxed.balanceOf(diamond), 5 * ONE, "stray");
        _assertEmpty();
    }

    function test_taxedInputCannotSpendMoreThanArrived() public {
        taxed.mint(diamond, 5 * ONE);
        AetherSwapFacet.Leg memory leg = _v2Leg(address(taxed), address(usd));
        leg.amountIn = ONE;
        _expectRevert(
            _swap(address(taxed), address(usd), ONE, legs(leg), dust()), 0, AetherSwapFacet.InvalidAmount.selector
        );
    }

    function testFuzz_taxedSaleOnlyMovesTheCallersFunds(uint96 rawIn, uint96 rawFirst, uint96 stray) public {
        uint256 amountIn = uint256(rawIn) % (100 * ONE) + 10000;
        uint256 first = uint256(rawFirst) % (amountIn - 2000) + 1000;
        taxed.mint(diamond, stray);
        weth.mint(diamond, stray);
        usd.mint(diamond, stray);
        AetherSwapFacet.SwapParams memory params =
            _swap(address(taxed), address(usd), amountIn, legs(_v2Leg(address(taxed), address(usd))), dust());
        AetherSwapFacet.Route[] memory routes = new AetherSwapFacet.Route[](2);
        routes[0].amountIn = first;
        routes[0].legs = params.routes[0].legs;
        routes[1].amountIn = amountIn - first;
        routes[1].legs = legs(v4Leg(address(taxed), _hop(address(usd))));
        params.routes = routes;

        uint256 beforeIn = taxed.balanceOf(alice);
        uint256 beforeOut = usd.balanceOf(alice);
        vm.prank(alice);
        uint256 amountOut = _execute(params);
        eq(usd.balanceOf(alice) - beforeOut, amountOut, "received");
        require(beforeIn - taxed.balanceOf(alice) <= amountIn, "overspent");
        eq(taxed.balanceOf(diamond), stray, "taxed");
        eq(weth.balanceOf(diamond), stray, "weth");
        eq(usd.balanceOf(diamond), stray, "usd");
    }

    function test_routeMustEndInTheOutputToken() public {
        _expectRevert(
            _swap(address(weth), address(mid), ONE, legs(poolLeg(address(weth), address(usd), 0)), dust(address(usd))),
            0,
            AetherSwapFacet.InvalidRoute.selector
        );
        _expectRevert(
            _swap(
                address(weth),
                address(weth),
                ONE,
                legs(poolLeg(address(weth), address(usd), 0), poolLeg(address(usd), address(weth), 0)),
                dust()
            ),
            0,
            AetherSwapFacet.InvalidRoute.selector
        );
    }

    function test_poolCannotChargeMoreThanTheLeg() public {
        weth.mint(diamond, 5 * ONE);
        MockV3Pool(LibPoolSwap.poolV3(address(weth), address(usd), 3000)).setOvercharge(1);
        _expectRevert(_wethToUsd(ONE), 0, AetherSwapFacet.PoolSwapOverpay.selector);
    }

    function test_callbackNeedsASwapInProgress() public {
        vm.prank(mallory);
        vm.expectRevert(PoolCallbackFacet.PoolSwapUnauthorized.selector);
        PoolCallbackFacet(diamond).uniswapV3SwapCallback(1, 0, abi.encode(address(weth)));
    }

    function test_reentryIsRefused() public {
        ReentrantToken evil = new ReentrantToken();
        evil.mint(mallory, ONE);
        evil.arm(diamond, abi.encodeCall(AetherSwapFacet.execute, (_wethToUsd(1))));
        _pool(address(evil), address(usd));
        vm.prank(mallory);
        _execute(
            _swap(address(evil), address(usd), ONE, legs(poolLeg(address(evil), address(usd), 0)), dust())
        );
        require(evil.tried() && !evil.succeeded(), "reentered");
        require(bytes4(evil.answer()) == AetherSwapFacet.Reentered.selector, "reason");
    }

    function test_basicChecks() public {
        AetherSwapFacet.SwapParams memory params = _wethToUsd(ONE);
        _expectRevert(params, 1, AetherSwapFacet.InvalidAmount.selector);
        params.recipient = address(0);
        _expectRevert(params, 0, AetherSwapFacet.InvalidRecipient.selector);
        params.recipient = diamond;
        _expectRevert(params, 0, AetherSwapFacet.InvalidRecipient.selector);
        params = _wethToUsd(ONE);
        params.deadline = block.timestamp - 1;
        _expectRevert(params, 0, AetherSwapFacet.DeadlineExpired.selector);
        params = _wethToUsd(ONE);
        params.routes[0].amountIn = ONE + 1;
        _expectRevert(params, 0, AetherSwapFacet.InvalidAmount.selector);
        EmergencyPauseFacet(diamond).setPaused(true);
        _expectRevert(_wethToUsd(ONE), 0, AetherSwapFacet.Paused.selector);
    }

    function test_targetListRefusesTokens() public {
        address[6] memory refused =
            [address(0), address(weth), address(permit2), address(usd), diamond, address(0x1234)];
        for (uint256 i; i < refused.length; i++) {
            vm.expectRevert(DexManagerFacet.InvalidTarget.selector);
            DexManagerFacet(diamond).setExternalTarget(refused[i], true);
        }
        DexManagerFacet(diamond).setExternalTarget(address(usd), false);

        vm.prank(mallory);
        vm.expectRevert(LibDiamond.NotOwner.selector);
        DexManagerFacet(diamond).setExternalTarget(address(other), true);
    }

    function test_replacedRouterIsNoLongerATarget() public {
        MockContract next = new MockContract();
        DexManagerFacet(diamond).setRouter(keccak256("UNIVERSAL_ROUTER"), address(next));
        require(!DexManagerFacet(diamond).allowedExternalTarget(address(router)), "old still allowed");
        require(DexManagerFacet(diamond).allowedExternalTarget(address(next)), "new not allowed");

        DexManagerFacet(diamond).setRouter(keccak256("UNIVERSAL_ROUTER"), address(next));
        require(DexManagerFacet(diamond).allowedExternalTarget(address(next)), "same router dropped");

        vm.expectRevert(DexManagerFacet.InvalidTarget.selector);
        DexManagerFacet(diamond).setRouter(keccak256("UNIVERSAL_ROUTER"), address(usd));
    }

    function testFuzz_onlyTheCallersFundsMove(uint96 rawIn, uint96 rawFill, uint96 stray, bool native) public {
        uint256 amountIn = uint256(rawIn) % (100 * ONE) + 1000;
        uint256 fill = uint256(rawFill) % amountIn + 1;
        weth.mint(diamond, stray);
        usd.mint(diamond, stray);
        mid.mint(diamond, stray);
        vm.deal(diamond, stray);
        MockV3Pool(LibPoolSwap.poolV3(address(mid), address(usd), 3000)).setMaxIn(fill);

        AetherSwapFacet.Leg memory first = poolLeg(address(weth), address(mid), 0);
        AetherSwapFacet.Leg memory second = poolLeg(address(mid), address(usd), 0);
        AetherSwapFacet.SwapParams memory params =
            _swap(native ? address(0) : address(weth), address(usd), amountIn, legs(first, second), dust(address(mid)));
        if (native) {
            AetherSwapFacet.Leg[] memory list = new AetherSwapFacet.Leg[](3);
            list[0].legType = AetherSwapFacet.LegType.WRAP_ETH;
            list[0].tokenOut = address(weth);
            list[1] = first;
            list[2] = second;
            params.routes[0].legs = list;
        }

        uint256 usdBefore = usd.balanceOf(alice);
        uint256 midBefore = mid.balanceOf(alice);
        vm.prank(alice);
        uint256 amountOut = native ? _executeNative(params, amountIn) : _execute(params);

        eq(amountOut, _net(fill), "amountOut");
        eq(usd.balanceOf(alice) - usdBefore, amountOut, "received");
        eq(mid.balanceOf(alice) - midBefore, _net(amountIn - fill), "dust");
        eq(weth.balanceOf(diamond), stray, "weth");
        eq(usd.balanceOf(diamond), stray, "usd");
        eq(mid.balanceOf(diamond), stray, "mid");
        eq(diamond.balance, stray, "native");
    }

    function test_v4PoolPaysNetOfFee() public {
        uint256 beforeOut = usd.balanceOf(alice);
        vm.prank(alice);
        uint256 amountOut = _execute(
            _swap(address(weth), address(usd), ONE, legs(v4Leg(address(weth), _hop(address(usd)))), dust())
        );
        eq(amountOut, _net(ONE), "amountOut");
        eq(usd.balanceOf(alice) - beforeOut, amountOut, "received");
        _assertEmpty();
    }

    function test_v4PoolsShareOneUnlock() public {
        AetherSwapFacet.Leg memory leg = v4Leg(address(weth), _hop(address(mid)), _hop(address(usd)));
        vm.prank(alice);
        eq(_execute(_swap(address(weth), address(usd), ONE, legs(leg), dust())), _net(ONE), "amountOut");
        eq(manager.unlocks(), 1, "unlocks");
        _assertEmpty();
    }

    function test_v4PoolsTakeAndGiveEther() public {
        uint256 beforeOut = usd.balanceOf(alice);
        vm.prank(alice);
        _executeNative(_swap(address(0), address(usd), ONE, legs(v4Leg(address(0), _hop(address(usd)))), dust()), ONE);
        eq(usd.balanceOf(alice) - beforeOut, _net(ONE), "usd received");

        uint256 beforeNative = alice.balance;
        vm.prank(alice);
        _execute(_swap(address(usd), address(0), ONE, legs(v4Leg(address(usd), _hop(address(0)))), dust()));
        eq(alice.balance - beforeNative, _net(ONE), "ether received");
        _assertEmpty();
    }

    function test_v4PoolFollowsAndPrecedesOtherPools() public {
        AetherSwapFacet.Leg memory v3 = poolLeg(address(weth), address(mid), 0);
        AetherSwapFacet.Leg memory v4 = v4Leg(address(mid), _hop(address(usd)));
        vm.prank(alice);
        eq(_execute(_swap(address(weth), address(usd), ONE, legs(v3, v4), dust(address(mid)))), _net(ONE), "after");

        v3 = poolLeg(address(mid), address(weth), 0);
        v4 = v4Leg(address(usd), _hop(address(mid)));
        vm.prank(alice);
        eq(_execute(_swap(address(usd), address(weth), ONE, legs(v4, v3), dust(address(mid)))), _net(ONE), "before");
        _assertEmpty();
    }

    function test_v4PoolBetweenWethAndEther() public {
        AetherSwapFacet.Leg memory v4 = v4Leg(address(0), _hop(address(usd)));
        vm.prank(alice);
        eq(
            _execute(_swap(address(weth), address(usd), ONE, legs(unwrapLeg(address(weth)), v4), dust())),
            _net(ONE),
            "weth to ether pool"
        );

        v4 = v4Leg(address(usd), _hop(address(0)));
        vm.prank(alice);
        eq(
            _execute(_swap(address(usd), address(weth), ONE, legs(v4, wrapLeg(address(weth))), dust())),
            _net(ONE),
            "ether pool to weth"
        );
        _assertEmpty();
    }

    function test_v4PartialFillIsRefunded() public {
        manager.setMaxIn(address(weth), address(usd), ONE / 4);
        manager.setMaxIn(address(0), address(usd), ONE / 4);
        uint256 beforeWeth = weth.balanceOf(alice);
        vm.recordLogs();
        vm.prank(alice);
        _execute(_swap(address(weth), address(usd), ONE, legs(v4Leg(address(weth), _hop(address(usd)))), dust()));
        (uint256 amountIn, uint256 amountOut, ) = lastSwap();
        eq(beforeWeth - weth.balanceOf(alice), ONE / 4, "weth spent");
        eq(amountIn, ONE / 4, "event amountIn");
        eq(amountOut, _net(ONE / 4), "event amountOut");

        uint256 beforeNative = alice.balance;
        vm.prank(alice);
        _executeNative(_swap(address(0), address(usd), ONE, legs(v4Leg(address(0), _hop(address(usd)))), dust()), ONE);
        eq(beforeNative - alice.balance, ONE / 4, "ether spent");
        _assertEmpty();
    }

    function test_v4LaterPoolMustTakeEverything() public {
        manager.setMaxIn(address(mid), address(usd), ONE / 4);
        AetherSwapFacet.Leg memory leg = v4Leg(address(weth), _hop(address(mid)), _hop(address(usd)));
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(leg), dust()),
            0,
            AetherSwapFacet.InsufficientLiquidity.selector
        );
        manager.setMaxIn(address(mid), address(usd), 0);
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(leg), dust()),
            0,
            AetherSwapFacet.PoolSwapNothingOwed.selector
        );
    }

    function test_taxProbeSeesACutInASmallHolding() public {
        uint256[3] memory held = [uint256(15000), 1000000, ONE];
        for (uint256 i; i < held.length; ++i) {
            TransferTaxProbe probe = new TransferTaxProbe();
            taxed.mint(address(probe), held[i]);
            usd.mint(address(probe), held[i]);
            (uint256 sent, uint256 received) = probe.probe(address(taxed), address(0x1001));
            eq(received, sent - (sent * 500) / 10000, "cut seen");
            require(received < sent, "taxed token looks whole");
            (sent, received) = probe.probe(address(usd), address(0x1001));
            require(sent > 0, "nothing sent");
            eq(received, sent, "plain token looks taxed");
        }
    }

    function test_v4PoolTakesATaxedToken() public {
        AetherSwapFacet.Leg memory v3 = poolLeg(address(weth), address(taxed), 0);
        AetherSwapFacet.Leg memory v4 = v4Leg(address(taxed), _hop(address(usd)));
        vm.prank(alice);
        uint256 amountOut =
            _execute(_swap(address(weth), address(usd), ONE, legs(v3, v4), dust(address(taxed))));
        eq(amountOut, _net(ONE * 95 / 100 * 95 / 100), "amountOut");
        eq(taxed.balanceOf(diamond), 0, "taxed left");
        _assertEmpty();
    }

    function test_v4PoolCannotChargeMoreThanTheLeg() public {
        weth.mint(diamond, 5 * ONE);
        manager.setOvercharge(1);
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(v4Leg(address(weth), _hop(address(usd)))), dust()),
            0,
            AetherSwapFacet.PoolSwapOverpay.selector
        );
    }

    function test_v4StrayFundsStay() public {
        weth.mint(diamond, 5 * ONE);
        usd.mint(diamond, 5 * ONE);
        vm.deal(diamond, 5 * ONE);
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(v4Leg(address(0), _hop(address(usd)))), dust()),
            0,
            AetherSwapFacet.InvalidAmount.selector
        );
        vm.prank(alice);
        _executeNative(_swap(address(0), address(usd), ONE, legs(v4Leg(address(0), _hop(address(usd)))), dust()), ONE);
        eq(weth.balanceOf(diamond), 5 * ONE, "weth stray");
        eq(usd.balanceOf(diamond), 5 * ONE, "usd stray");
        eq(diamond.balance, 5 * ONE, "native stray");
    }

    function test_v4PathMustMatchTheLeg() public {
        AetherSwapFacet.Leg memory leg = v4Leg(address(weth), _hop(address(mid)));
        leg.tokenOut = address(usd);
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(leg), dust(address(mid))),
            0,
            AetherSwapFacet.InvalidRoute.selector
        );
        leg.callData = abi.encode(new LibPoolSwap.V4Hop[](0));
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(leg), dust()), 0, AetherSwapFacet.InvalidRoute.selector
        );
    }

    function test_strictListCoversEveryV4Pool() public {
        bytes4[] memory selectors = new bytes4[](2);
        selectors[0] = ConfigFacet.setStrictTokenList.selector;
        selectors[1] = ConfigFacet.setAllowedToken.selector;
        IDiamondCut.FacetCut[] memory cut = new IDiamondCut.FacetCut[](1);
        cut[0] = _add(address(new ConfigFacet()), selectors);
        IDiamondCut(diamond).diamondCut(cut, address(0), "");
        ConfigFacet config = ConfigFacet(diamond);
        config.setAllowedToken(address(weth), true);
        config.setAllowedToken(address(usd), true);

        AetherSwapFacet.Leg memory leg = v4Leg(address(weth), _hop(address(mid)), _hop(address(usd)));
        AetherSwapFacet.SwapParams memory throughMid = _swap(address(weth), address(usd), ONE, legs(leg), dust());
        leg = v4Leg(address(usd), _hop(address(0)), _hop(address(mid)));
        AetherSwapFacet.SwapParams memory throughEther = _swap(address(usd), address(mid), ONE, legs(leg), dust());
        vm.prank(alice);
        eq(_execute(throughMid), _net(ONE), "the list is off");

        config.setStrictTokenList(true);
        bytes memory refused = abi.encodeWithSelector(AetherSwapFacet.TokenNotAllowed.selector, address(mid));
        vm.expectRevert(refused);
        vm.prank(alice);
        _execute(throughMid);

        config.setAllowedToken(address(mid), true);
        vm.prank(alice);
        eq(_execute(throughMid), _net(ONE), "every token is on the list");
        vm.prank(alice);
        eq(_execute(throughEther), _net(ONE), "Ether counts as WETH");

        config.setAllowedToken(address(weth), false);
        vm.expectRevert(abi.encodeWithSelector(AetherSwapFacet.TokenNotAllowed.selector, address(weth)));
        vm.prank(alice);
        _execute(throughEther);
        _assertEmpty();
    }

    function test_v4MinimumIsChecked() public {
        AetherSwapFacet.Leg memory leg = v4Leg(address(weth), _hop(address(usd)));
        leg.minAmountOut = ONE + 1;
        _expectRevert(
            _swap(address(weth), address(usd), ONE, legs(leg), dust()), 0, AetherSwapFacet.InsufficientOutput.selector
        );
    }

    function test_v4CallbackNeedsASwapInProgress() public {
        weth.mint(diamond, ONE);
        _expectCallbackRefused(_callback(address(weth), ONE));
        _expectCallbackRefused(_callback(address(0), 0));

        vm.prank(alice);
        _execute(_swap(address(weth), address(usd), ONE, legs(v4Leg(address(weth), _hop(address(usd)))), dust()));
        _expectCallbackRefused(_callback(address(weth), ONE));
    }

    function test_v4CallbackCannotBeForgedDuringASwap() public {
        ReentrantToken evil = new ReentrantToken();
        evil.mint(mallory, ONE);
        evil.mint(diamond, ONE);
        evil.armTransfer(diamond, abi.encodeCall(PoolCallbackFacet.unlockCallback, (_callback(address(evil), 1))));
        vm.prank(mallory);
        _execute(_swap(address(evil), address(usd), 1, legs(v4Leg(address(evil), _hop(address(usd)))), dust()));
        require(evil.tried() && !evil.succeeded(), "forged");
        require(bytes4(evil.answer()) == PoolCallbackFacet.PoolSwapUnauthorized.selector, "reason");
        eq(evil.balanceOf(diamond), ONE, "stray");
    }

    function _callback(address tokenIn, uint256 amountIn) private view returns (bytes memory) {
        LibPoolSwap.V4Hop[] memory hops = new LibPoolSwap.V4Hop[](1);
        hops[0] = _hop(address(usd));
        return abi.encode(tokenIn, address(usd), amountIn, abi.encode(hops));
    }

    function _expectCallbackRefused(bytes memory data) private {
        address[2] memory callers = [mallory, address(manager)];
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            vm.expectRevert(PoolCallbackFacet.PoolSwapUnauthorized.selector);
            PoolCallbackFacet(diamond).unlockCallback(data);
        }
    }

    function testFuzz_v4OnlyTheCallersFundsMove(uint96 rawIn, uint96 rawFill, uint96 stray, bool native) public {
        uint256 amountIn = uint256(rawIn) % (100 * ONE) + 1000;
        uint256 fill = uint256(rawFill) % amountIn + 1;
        weth.mint(diamond, stray);
        usd.mint(diamond, stray);
        mid.mint(diamond, stray);
        vm.deal(diamond, stray);
        address tokenIn = native ? address(0) : address(weth);
        manager.setMaxIn(tokenIn, address(mid), fill);
        AetherSwapFacet.SwapParams memory params = _swap(
            tokenIn, address(usd), amountIn, legs(v4Leg(tokenIn, _hop(address(mid)), _hop(address(usd)))), dust()
        );

        uint256 usdBefore = usd.balanceOf(alice);
        uint256 wethBefore = weth.balanceOf(alice);
        uint256 nativeBefore = alice.balance;
        vm.prank(alice);
        uint256 amountOut = native ? _executeNative(params, amountIn) : _execute(params);

        eq(amountOut, _net(fill), "amountOut");
        eq(usd.balanceOf(alice) - usdBefore, amountOut, "received");
        eq(wethBefore - weth.balanceOf(alice), native ? 0 : fill, "weth spent");
        eq(nativeBefore - alice.balance, native ? fill : 0, "ether spent");
        eq(weth.balanceOf(diamond), stray, "weth");
        eq(usd.balanceOf(diamond), stray, "usd");
        eq(mid.balanceOf(diamond), stray, "mid");
        eq(diamond.balance, stray, "native");
    }

    function _hop(address currencyOut) private pure returns (LibPoolSwap.V4Hop memory) {
        return v4Hop(currencyOut, 3000, 60);
    }

    function _execute(AetherSwapFacet.SwapParams memory params) private returns (uint256) {
        return AetherSwapFacet(diamond).execute(params);
    }

    function _executeNative(AetherSwapFacet.SwapParams memory params, uint256 value) private returns (uint256) {
        return AetherSwapFacet(diamond).execute{ value: value }(params);
    }

    function _expectRevert(AetherSwapFacet.SwapParams memory params, uint256 value, bytes4 selector) private {
        vm.prank(alice);
        (bool ok, bytes memory reason) =
            diamond.call{ value: value }(abi.encodeCall(AetherSwapFacet.execute, (params)));
        require(!ok, "went through");
        require(bytes4(reason) == selector, "other reason");
    }

    function _swap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        AetherSwapFacet.Leg[] memory routeLegs,
        address[] memory dustTokens
    ) private view returns (AetherSwapFacet.SwapParams memory) {
        return swap(tokenIn, tokenOut, amountIn, routeLegs, dustTokens, alice);
    }

    function _wethToUsd(uint256 amountIn) private view returns (AetherSwapFacet.SwapParams memory) {
        return _swap(address(weth), address(usd), amountIn, legs(poolLeg(address(weth), address(usd), 0)), dust());
    }

    function _fee(uint256 amount) private pure returns (uint256) {
        return amount * FEE_BPS / 10000;
    }

    function _net(uint256 amount) private pure returns (uint256) {
        return amount - _fee(amount);
    }

    function _assertEmpty() private view {
        eq(weth.balanceOf(diamond), 0, "weth left");
        eq(usd.balanceOf(diamond), 0, "usd left");
        eq(mid.balanceOf(diamond), 0, "mid left");
        eq(diamond.balance, 0, "native left");
    }

    function _v2Leg(address tokenIn, address tokenOut) private pure returns (AetherSwapFacet.Leg memory leg) {
        leg.legType = AetherSwapFacet.LegType.V2_PAIR;
        leg.tokenIn = tokenIn;
        leg.tokenOut = tokenOut;
    }

    function _v2Out(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) private pure returns (uint256) {
        return amountIn * 997 * reserveOut / (reserveIn * 1000 + amountIn * 997);
    }

    function _pair(address tokenA, address tokenB) private {
        address pair = LibPoolSwap.pairV2(tokenA, tokenB);
        vm.etch(pair, address(new MockV2Pair()).code);
        MockToken(tokenA).mint(pair, 1000 * ONE);
        MockToken(tokenB).mint(pair, 1000 * ONE);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        MockV2Pair(pair).setUp(token0, token1);
    }

    function _pool(address tokenA, address tokenB) private {
        address pool = LibPoolSwap.poolV3(tokenA, tokenB, 3000);
        vm.etch(pool, address(new MockV3Pool()).code);
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        MockV3Pool(pool).setUp(token0, token1);
        MockToken(tokenA).mint(pool, 1000 * ONE);
        MockToken(tokenB).mint(pool, 1000 * ONE);
        if (tokenA == address(weth) || tokenB == address(weth)) vm.deal(address(weth), 1_000_000 * ONE);
    }

    function _fund(address account) private {
        vm.deal(account, 1000 * ONE);
        MockToken[4] memory tokens = [MockToken(address(weth)), usd, mid, taxed];
        for (uint256 i; i < tokens.length; i++) {
            tokens[i].mint(account, 1000 * ONE);
            vm.prank(account);
            tokens[i].approve(diamond, type(uint256).max);
        }
    }

    function _discounts() private returns (AetherLock vault, MockToken aether) {
        aether = new MockToken(0);
        vault = new AetherLock(address(aether));
        FeeDiscountFacet(diamond).setFeeDiscount(address(vault), discountTiers());
    }

    function _expectBadTiers(address lock, LibFeeDiscount.Tier[] memory tiers) private {
        vm.expectRevert(FeeDiscountFacet.InvalidTiers.selector);
        FeeDiscountFacet(diamond).setFeeDiscount(lock, tiers);
    }

    function _add(address facet, bytes4[] memory selectors) private pure returns (IDiamondCut.FacetCut memory) {
        return IDiamondCut.FacetCut(facet, IDiamondCut.FacetCutAction.Add, selectors);
    }

    function _one(bytes4 selector) private pure returns (bytes4[] memory selectors) {
        selectors = new bytes4[](1);
        selectors[0] = selector;
    }
}
